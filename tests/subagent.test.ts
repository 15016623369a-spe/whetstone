import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { deriveConversation } from '../src/core/derive.ts'
import type { SessionHeader } from '../src/core/events.ts'
import { SessionLog, newSessionId } from '../src/core/session.ts'
import type { RunMetrics } from '../src/harness/loop.ts'
import { RoutedScriptedProvider } from '../src/llm/provider.ts'
import type { ScriptedTurn } from '../src/llm/provider.ts'
import { composition, createAgent } from '../src/runtime.ts'

const BIG_LINES = 400

function workspaceWithBigFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hlab-sub-'))
  const body = Array.from({ length: BIG_LINES }, (_, i) => `line ${i}: ${'x'.repeat(60)}`).join('\n')
  writeFileSync(join(dir, 'big.txt'), `${body}\n`)
  return dir
}

function header(cwd: string): SessionHeader {
  return {
    id: newSessionId(),
    createdAt: Date.now(),
    task: 'subagent-test',
    cwd,
    config: {},
    harnessVersion: '0.0.0',
    provider: 'scripted',
    model: 'scripted-1',
  }
}

/** Ten reads plus a verdict — the shape of a context-heavy investigation. */
function investigationPlan(verdict: string): ScriptedTurn[] {
  const plan: ScriptedTurn[] = Array.from({ length: 10 }, () => ({
    kind: 'tools' as const,
    toolUses: [{ name: 'read', input: { path: 'big.txt' } }],
  }))
  plan.push({ kind: 'text', text: verdict })
  return plan
}

async function runInline(workspace: string): Promise<RunMetrics> {
  const log = SessionLog.create(join(workspace, 'sessions-inline'), header(workspace))
  const agent = await createAgent({
    log,
    workspace,
    composition: composition({
      provider: new RoutedScriptedProvider([
        { match: 'INLINE-INVESTIGATE', plan: investigationPlan('It has 400 lines.') },
      ]),
    }),
    config: { model: 'scripted-1', maxStepsPerTurn: 30 },
  })
  const metrics = await agent.loop.run('INLINE-INVESTIGATE: read the big file and report its line count')
  await agent.dispose()
  return metrics
}

async function runDelegated(workspace: string): Promise<{ metrics: RunMetrics; logDir: string }> {
  const log = SessionLog.create(join(workspace, 'sessions-delegated'), header(workspace))
  const agent = await createAgent({
    log,
    workspace,
    composition: composition({
      provider: new RoutedScriptedProvider([
        // Parent route first: a parent's history contains the child's prompt
        // (inside the `task` call), so the more specific route must win first.
        {
          match: 'PARENT-INVESTIGATE',
          plan: [
            {
              kind: 'tools',
              toolUses: [{ name: 'task', input: { prompt: 'CHILD-INVESTIGATE: count the lines in big.txt' } }],
            },
            { kind: 'text', text: 'The subagent reported the line count.' },
          ],
        },
        { match: 'CHILD-INVESTIGATE', plan: investigationPlan('It has 400 lines.') },
      ]),
    }),
    config: { model: 'scripted-1', maxStepsPerTurn: 30, enableSubagent: true },
  })

  const metrics = await agent.loop.run('PARENT-INVESTIGATE: delegate the line count')
  await agent.dispose()
  log.close()
  return { metrics, logDir: log.dir }
}

test('a subagent runs in its own session and reports back a summary', async () => {
  const workspace = workspaceWithBigFile()
  const { metrics, logDir } = await runDelegated(workspace)

  assert.equal(metrics.subagents, 1, 'exactly one subagent should have been spawned')
  assert.deepEqual(metrics.reason, { kind: 'goal' })

  const { log } = SessionLog.open(logDir)
  const starts = log.all().filter((e) => e.type === 'subagent/start')
  const ends = log.all().filter((e) => e.type === 'subagent/end')
  assert.equal(starts.length, 1)
  assert.equal(ends.length, 1)

  const end = ends[0]
  assert.ok(end?.type === 'subagent/end')
  assert.equal(end.reason.kind, 'goal')
  assert.ok(end.steps >= 10, `the child should have done the reading, got ${end.steps} steps`)
  assert.ok(existsSync(end.sessionDir), 'the child session log must be persisted')

  // The child's own log is a complete, replayable session.
  const child = SessionLog.open(end.sessionDir)
  assert.ok(child.log.all().length > 10)
  assert.equal(child.log.header.config.parent, log.header.id)

  // The parent sees the summary, not the ten file reads.
  const toolResults = log.all().filter((e) => e.type === 'tool/result')
  const taskResult = toolResults.find((e) => e.type === 'tool/result' && e.name === 'task')
  assert.ok(taskResult?.type === 'tool/result')
  assert.match(taskResult.content, /It has 400 lines/)
  assert.match(taskResult.content, /subagent 1: 11 steps/)
  log.close()
})

test('delegation keeps the parent context small while the work still happens', async () => {
  const inlineWorkspace = workspaceWithBigFile()
  const delegatedWorkspace = workspaceWithBigFile()

  const inline = await runInline(inlineWorkspace)
  const delegated = await runDelegated(delegatedWorkspace)

  assert.ok(
    delegated.metrics.peakContextTokens * 3 < inline.peakContextTokens,
    `delegation should keep the parent context far smaller: delegated peak ` +
      `${delegated.metrics.peakContextTokens} vs inline ${inline.peakContextTokens}`,
  )

  // The work was not skipped, it was moved: the child burned the tokens.
  const childTokens = delegated.metrics.subagentUsage.inputTokens
  assert.ok(childTokens > 0, 'the child should have consumed tokens of its own')
  assert.ok(
    inline.usage.inputTokens > delegated.metrics.usage.inputTokens,
    'the parent should have spent fewer tokens when delegating',
  )

  // And the projection the parent actually sent never contained the file body.
  const { log } = SessionLog.open(delegated.logDir)
  const projected = deriveConversation(log.all()).messages
  const text = JSON.stringify(projected)
  assert.ok(!text.includes('x'.repeat(60)), 'the big file body must not reach the parent context')
  log.close()
})

test('a subagent cannot edit: the tools are absent, not forbidden', async () => {
  const workspace = workspaceWithBigFile()
  const log = SessionLog.create(join(workspace, 'sessions-ro'), header(workspace))
  const agent = await createAgent({
    log,
    workspace,
    composition: composition({
      provider: new RoutedScriptedProvider([
        {
          match: 'PARENT-WRITE',
          plan: [
            {
              kind: 'tools',
              toolUses: [{ name: 'task', input: { prompt: 'CHILD-WRITE: overwrite big.txt' } }],
            },
            { kind: 'text', text: 'done' },
          ],
        },
        {
          match: 'CHILD-WRITE',
          plan: [
            { kind: 'tools', toolUses: [{ name: 'write', input: { path: 'big.txt', content: 'clobbered' } }] },
            { kind: 'text', text: 'I could not write.' },
          ],
        },
      ]),
    }),
    config: { model: 'scripted-1', enableSubagent: true },
  })

  const metrics = await agent.loop.run('PARENT-WRITE: have the subagent overwrite the file')
  await agent.dispose()

  const ends = log.all().filter((e) => e.type === 'subagent/end')
  const end = ends[0]
  assert.ok(end?.type === 'subagent/end')

  const child = SessionLog.open(end.sessionDir)
  const attempted = child.log.all().find((e) => e.type === 'tool/result' && e.name === 'write')
  assert.ok(attempted?.type === 'tool/result')
  assert.equal(attempted.ok, false, 'the child must not have a working write tool')
  assert.match(attempted.content, /unknown tool/)
  child.log.close()

  // And the file is untouched.
  assert.ok(readFileSync(join(workspace, 'big.txt'), 'utf8').startsWith('line 0:'))
  assert.equal(metrics.subagents, 1)
})

test('the subagent trace is written under the parent session', async () => {
  const workspace = workspaceWithBigFile()
  const { logDir } = await runDelegated(workspace)
  const subagentsRoot = join(logDir, 'subagents')
  assert.ok(existsSync(subagentsRoot))
  const entries = readdirSync(subagentsRoot)
  assert.deepEqual(entries, ['1'])
  assert.ok(existsSync(join(subagentsRoot, '1', 'events.jsonl')))
})
