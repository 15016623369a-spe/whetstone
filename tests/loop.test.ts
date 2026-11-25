import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { deriveConversation } from '../src/core/derive.ts'
import type { SessionEvent, SessionHeader } from '../src/core/events.ts'
import { SessionLog, newSessionId } from '../src/core/session.ts'
import type { HarnessConfig, RunMetrics } from '../src/harness/loop.ts'
import { composition, createAgent } from '../src/runtime.ts'
import { ScriptedProvider } from '../src/llm/provider.ts'
import type { ScriptedTurn } from '../src/llm/provider.ts'

const BUGGY = 'export const add = (a, b) => a - b\n'
const TEST_FILE = `import test from 'node:test'
import assert from 'node:assert/strict'
import { add } from './math.js'

test('add', () => {
  assert.equal(add(2, 3), 5)
})
`

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hlab-ws-'))
  writeFileSync(join(dir, 'math.js'), BUGGY)
  writeFileSync(join(dir, 'math.test.js'), TEST_FILE)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2))
  return dir
}

interface Rig {
  log: SessionLog
  metrics: RunMetrics
}

async function runPlan(
  dir: string,
  plan: ScriptedTurn[],
  config: Partial<HarnessConfig> = {},
): Promise<Rig> {
  const root = mkdtempSync(join(tmpdir(), 'hlab-sessions-'))
  const header: SessionHeader = {
    id: newSessionId(),
    createdAt: Date.now(),
    task: 'test',
    cwd: dir,
    config: {},
    harnessVersion: '0.0.0',
    provider: 'scripted',
    model: 'scripted-1',
  }
  const log = SessionLog.create(root, header)
  const agent = await createAgent({
    log,
    workspace: dir,
    composition: composition({ provider: new ScriptedProvider(plan) }),
    config: { model: 'scripted-1', ...config },
  })
  const metrics = await agent.loop.run('fix the failing test')
  await agent.dispose()
  return { log, metrics }
}

test('a scripted turn fixes a bug and verifies it', async () => {
  const dir = workspace()
  const { log, metrics } = await runPlan(dir, [
    { kind: 'tools', toolUses: [{ name: 'read', input: { path: 'math.js' } }] },
    { kind: 'tools', toolUses: [{ name: 'edit', input: { path: 'math.js', old: 'a - b', new: 'a + b' } }] },
    { kind: 'tools', toolUses: [{ name: 'bash', input: { command: 'node --test' } }] },
    { kind: 'text', text: 'Fixed the operator and the tests pass.' },
  ])

  assert.deepEqual(metrics.reason, { kind: 'goal' })
  assert.equal(metrics.steps, 4)
  assert.equal(metrics.toolCalls, 3)
  assert.match(readFileSync(join(dir, 'math.js'), 'utf8'), /a \+ b/)

  const results = log.all().filter((e) => e.type === 'tool/result')
  assert.equal(results.length, 3)
  assert.ok(results.every((e) => e.type === 'tool/result' && e.ok), 'every tool should succeed')

  const projected = deriveConversation(log.all()).messages
  assert.equal(projected[0]?.role, 'system')
  assert.deepEqual(
    projected.filter((m) => m.role === 'user').map((m) => m.blocks[0]?.type),
    ['text'],
  )
})

test('running out of tool budget is reported as a budget stop, not success', async () => {
  const dir = workspace()
  const { metrics } = await runPlan(
    dir,
    [
      { kind: 'tools', toolUses: [{ name: 'read', input: { path: 'math.js' } }] },
      { kind: 'tools', toolUses: [{ name: 'read', input: { path: 'math.test.js' } }] },
      { kind: 'text', text: 'should not reach here' },
    ],
    { budget: { turns: 1, inputTokens: 1e9, outputTokens: 1e9, toolCalls: 1, wallClockMs: 60_000 } },
  )
  assert.deepEqual(metrics.reason, { kind: 'budget', dim: 'toolCalls' })
  assert.equal(metrics.toolCalls, 1)
})

test('lazy tool schemas inject far fewer schemas on the first step', async () => {
  const dir = workspace()
  const eager = await runPlan(dir, [{ kind: 'text', text: 'done' }], { toolSchemaMode: 'eager' })
  const lazy = await runPlan(dir, [{ kind: 'text', text: 'done' }], { toolSchemaMode: 'lazy' })

  const headerOf = (events: readonly SessionEvent[]) =>
    events.find((e) => e.type === 'request/header')

  const eagerHeader = headerOf(eager.log.all())
  const lazyHeader = headerOf(lazy.log.all())
  assert.ok(eagerHeader?.type === 'request/header')
  assert.ok(lazyHeader?.type === 'request/header')
  assert.equal(eagerHeader.injectedToolCount, 6)
  assert.equal(lazyHeader.injectedToolCount, 1)
  assert.equal(lazyHeader.toolNames[0], 'load_tool')
})

test('projection is deterministic for the same log', async () => {
  const dir = workspace()
  const { log } = await runPlan(dir, [
    { kind: 'tools', toolUses: [{ name: 'glob', input: { pattern: '*.js' } }] },
    { kind: 'text', text: 'ok' },
  ])
  const a = JSON.stringify(deriveConversation(log.all()).messages)
  const b = JSON.stringify(deriveConversation([...log.all()]).messages)
  assert.equal(a, b)
})
