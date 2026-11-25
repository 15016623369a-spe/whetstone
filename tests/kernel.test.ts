import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import type { SessionHeader } from '../src/core/events.ts'
import { SessionLog, newSessionId } from '../src/core/session.ts'
import { Harness } from '../src/harness/loop.ts'
import type { RunMetrics } from '../src/harness/loop.ts'
import type { AgentLoopFactory } from '../src/kernel/services.ts'
import { Kernel } from '../src/kernel/context.ts'
import { ScriptedProvider } from '../src/llm/provider.ts'
import type { ScriptedTurn } from '../src/llm/provider.ts'
import { compactionPlugin, composition, createAgent } from '../src/runtime.ts'

const EMPTY_METRICS: RunMetrics = {
  reason: { kind: 'goal' },
  steps: 0,
  toolCalls: 0,
  usage: { inputTokens: 0, outputTokens: 0 },
  peakContextTokens: 0,
  finalContextTokens: 0,
  contextSeries: [],
  compactions: 0,
  contextTrims: 0,
  subagents: 0,
  subagentUsage: { inputTokens: 0, outputTokens: 0 },
  durationMs: 0,
}

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'hlab-kernel-'))
}

function header(cwd: string): SessionHeader {
  return {
    id: newSessionId(),
    createdAt: Date.now(),
    task: 'kernel-test',
    cwd,
    config: {},
    harnessVersion: '0.0.0',
    provider: 'scripted',
    model: 'scripted-1',
  }
}

test('a plugin registration is reversible and surgical', async () => {
  const kernel = new Kernel()
  await kernel.use(compactionPlugin('extractive'), undefined)
  assert.ok(kernel.root.has('compactor'), 'the plugin should provide the compactor')

  await kernel.unuse('compaction/extractive')
  assert.equal(
    kernel.root.has('compactor'),
    false,
    'removing the plugin must remove exactly its service',
  )
  assert.deepEqual(kernel.describe(), [])
})

test('registering the same service twice is an error, not a silent override', async () => {
  const kernel = new Kernel()
  await kernel.use(compactionPlugin('extractive'), undefined)
  await assert.rejects(() => kernel.use(compactionPlugin('none'), undefined), /already provided/)
})

test('the loop itself is swappable', async () => {
  const workspace = tempRoot()
  const echo: AgentLoopFactory = {
    name: 'echo',
    create: () => ({
      run: async (input: string): Promise<RunMetrics> => ({ ...EMPTY_METRICS, steps: 1, toolCalls: 0 }),
      resume: async () => ({ ...EMPTY_METRICS, steps: 1, toolCalls: 0 }),
      pendingRecovery: () => ({ steps: 0, toolCalls: 0 }),
    }),
  }

  const log = SessionLog.create(join(workspace, 'sessions'), header(workspace))
  const agent = await createAgent({
    log,
    workspace,
    composition: composition({ provider: new ScriptedProvider([{ kind: 'text', text: 'x' }]), loop: echo }),
    config: { model: 'scripted-1' },
  })

  assert.ok(!(agent.loop instanceof Harness), 'the composition should have installed the echo loop')
  const metrics = await agent.loop.run('anything')
  assert.equal(metrics.steps, 1)
  assert.equal(log.all().length, 0, 'a foreign loop need not write session events to satisfy the interface')
  await agent.dispose()
})

test('a composition without a loop fails with an actionable message', async () => {
  const workspace = tempRoot()
  const log = SessionLog.create(join(workspace, 'sessions'), header(workspace))
  const composed = composition({ provider: new ScriptedProvider([]) })
  // Drop the loop plugin: everything else stays valid.
  const withoutLoop = { ...composed, plugins: composed.plugins.filter((p) => p.provides.includes('loop') === false) }
  await assert.rejects(
    () => createAgent({ log, workspace, composition: withoutLoop, config: { model: 'm' } }),
    /composition produced no loop/,
  )
})

/**
 * The point of the plugin refactor, in one test: swapping the compactor changes
 * behaviour while the configuration (and therefore the loop) is identical.
 */
async function runWithCompactor(
  kind: 'extractive' | 'none',
  plan: ScriptedTurn[],
): Promise<{ compactions: number; marks: number }> {
  const workspace = tempRoot()
  writeFileSync(join(workspace, 'big.txt'), Array.from({ length: 400 }, (_, i) => `line ${i} of a large file`).join('\n'))
  const log = SessionLog.create(join(workspace, 'sessions'), header(workspace))

  const agent = await createAgent({
    log,
    workspace,
    composition: composition({ provider: new ScriptedProvider(plan), compactor: kind }),
    config: {
      model: 'scripted-1',
      maxStepsPerTurn: 30,
      compaction: { mode: 'threshold', thresholdTokens: 200, keepRecentEvents: 4, minEvents: 4 },
    },
  })
  const metrics = await agent.loop.run('read the big file repeatedly')
  const marks = log.all().filter((event) => event.type === 'compaction/mark').length
  await agent.dispose()
  return { compactions: metrics.compactions, marks }
}

test('swapping the compactor changes behaviour with identical config', async () => {
  const plan: ScriptedTurn[] = Array.from({ length: 14 }, () => ({
    kind: 'tools',
    toolUses: [{ name: 'read', input: { path: 'big.txt' } }],
  }))
  plan.push({ kind: 'text', text: 'done' })

  const withCompaction = await runWithCompactor('extractive', plan)
  const without = await runWithCompactor('none', plan)

  assert.ok(
    withCompaction.marks > 0,
    'the extractive compactor should have written at least one mark',
  )
  assert.equal(
    without.marks,
    0,
    'the null compactor must not compact even though config.compaction.mode is "threshold"',
  )
})
