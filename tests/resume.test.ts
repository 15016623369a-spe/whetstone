import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { deriveConversation } from '../src/core/derive.ts'
import type { SessionHeader } from '../src/core/events.ts'
import { SessionLog, newSessionId } from '../src/core/session.ts'
import { composition, createAgent } from '../src/runtime.ts'
import { ScriptedProvider } from '../src/llm/provider.ts'
import { grade, materialize, snapshotProtected, taskById } from '../src/eval/tasks.ts'

const header = (id: string, cwd: string, root: string): SessionHeader => ({
  id,
  createdAt: Date.now(),
  task: 'resume-demo',
  cwd,
  config: {},
  harnessVersion: '0.0.0',
  provider: 'scripted',
  model: 'scripted-1',
})

/**
 * Rebuild the exact on-disk state a `kill -9` leaves behind: a turn that opened
 * and never closed. We cannot actually kill the process inside a test, so we
 * write the events the crash would have written — which is the stronger test
 * anyway, because it pins the log format rather than the timing.
 */
function crashedSession(root: string, workspace: string): string {
  const id = newSessionId()
  const log = SessionLog.create(root, header(id, workspace, root))
  log.append({ type: 'system/message', text: 'You are a coding agent.' })
  log.append({ type: 'turn/start', turnId: 'turn_1', input: 'Fix the failing test.' })
  log.append({ type: 'step/start', turnId: 'turn_1', stepId: 'step_0' })
  log.append({
    type: 'request/header',
    turnId: 'turn_1',
    stepId: 'step_0',
    model: 'scripted-1',
    toolNames: ['read'],
    injectedToolCount: 1,
    approxPromptTokens: 120,
    contextDigest: 'deadbeef',
  })
  log.append({
    type: 'assistant/message',
    turnId: 'turn_1',
    stepId: 'step_0',
    text: '',
    toolUses: [{ id: 'c1', name: 'read', input: { path: 'math.js' } }],
    usage: { inputTokens: 100, outputTokens: 10 },
  })
  log.append({
    type: 'tool/call',
    turnId: 'turn_1',
    stepId: 'step_0',
    callId: 'c1',
    name: 'read',
    input: { path: 'math.js' },
  })
  log.append({
    type: 'tool/result',
    turnId: 'turn_1',
    stepId: 'step_0',
    callId: 'c1',
    name: 'read',
    ok: true,
    content: '1\texport const add = (a, b) => a - b',
    durationMs: 1,
  })
  // The process dies here: no turn/end.
  log.close()
  return log.dir
}

test('resuming a crashed session records the interruption and continues', async () => {
  const task = taskById('bugfix-add')
  const root = mkdtempSync(join(tmpdir(), 'hlab-resume-'))
  const workspace = join(root, 'ws')
  materialize(task, workspace)
  const before = snapshotProtected(task, workspace)

  const sessionDir = crashedSession(join(root, 'sessions'), workspace)
  const { log, recoveredBytes } = SessionLog.open(sessionDir)
  assert.equal(recoveredBytes, 0)
  assert.equal(log.openTurn()?.turnId, 'turn_1')

  const agent = await createAgent({
    log,
    workspace,
    composition: composition({
      provider: new ScriptedProvider([
        {
          kind: 'tools',
          toolUses: [{ name: 'edit', input: { path: 'math.js', old: 'a - b', new: 'a + b' } }],
        },
        { kind: 'tools', toolUses: [{ name: 'bash', input: { command: 'node --test' } }] },
        { kind: 'text', text: 'Applied the fix the earlier turn had identified.' },
      ]),
    }),
    config: { model: 'scripted-1' },
  })

  const recovery = agent.loop.pendingRecovery()
  assert.equal(recovery.interruptedTurnId, 'turn_1')
  assert.equal(recovery.steps, 1)
  assert.equal(recovery.toolCalls, 1)

  const metrics = await agent.loop.resume()
  assert.equal(metrics.interruptedTurnId, 'turn_1')
  assert.deepEqual(metrics.reason, { kind: 'goal' })
  assert.equal(log.openTurn(), undefined, 'no turn should be left open after resume')

  // The crash is a recorded fact, not a silent stitch-up.
  const interrupted = log.all().filter((e) => e.type === 'turn/end')
  assert.equal(interrupted.length, 2)
  assert.deepEqual(interrupted[0]?.type === 'turn/end' && interrupted[0].reason, {
    kind: 'interrupted',
  })

  // The continuation can see everything the dead turn had learned.
  const { messages } = deriveConversation(log.all())
  const toolResults = messages.flatMap((m) => m.blocks.filter((b) => b.type === 'tool_result'))
  assert.ok(
    toolResults.some((b) => b.type === 'tool_result' && b.content.includes('a - b')),
    'the earlier read must still be visible to the model',
  )
  assert.ok(
    messages.some(
      (m) =>
        m.role === 'user' &&
        m.blocks.some((b) => b.type === 'text' && b.text.includes('interrupted')),
    ),
  )

  const verdict = await grade({ dir: workspace, task, before })
  assert.ok(verdict.pass, `resumed run should fix the task: ${verdict.detail}`)
  assert.match(readFileSync(join(workspace, 'math.js'), 'utf8'), /a \+ b/)
})

test('resuming a clean session does not invent an interruption', async () => {
  const task = taskById('bugfix-add')
  const root = mkdtempSync(join(tmpdir(), 'hlab-resume2-'))
  const workspace = join(root, 'ws')
  materialize(task, workspace)
  writeFileSync(join(workspace, 'math.js'), 'export const add = (a, b) => a + b\n')

  const sessionDir = join(root, 'sessions')
  const log = SessionLog.create(sessionDir, header(newSessionId(), workspace, sessionDir))
  const agent = await createAgent({
    log,
    workspace,
    composition: composition({
      provider: new ScriptedProvider([{ kind: 'text', text: 'nothing to do' }]),
    }),
    config: { model: 'scripted-1' },
  })
  await agent.loop.run('fix it')
  const metrics = await agent.loop.resume()
  assert.equal(metrics.interruptedTurnId, undefined)
  assert.equal(log.all().filter((e) => e.type === 'turn/end').length, 2)
})
