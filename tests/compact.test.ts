import assert from 'node:assert/strict'
import { test } from 'node:test'

import { deriveConversation } from '../src/core/derive.ts'
import type { SessionEvent } from '../src/core/events.ts'
import { validateSystemPlacement } from '../src/core/validate.ts'
import { assembleContext } from '../src/harness/context.ts'
import { planCompaction, summarizeRange } from '../src/harness/compact.ts'
import type { CompactionConfig } from '../src/harness/compact.ts'

const SEARCH_CONFIG: CompactionConfig = {
  mode: 'threshold',
  thresholdTokens: 100,
  keepRecentEvents: 6,
  minEvents: 4,
}

/**
 * A long single turn: N steps, each one tool call plus its result.
 * This is the shape that broke the first implementation — there is no `turn/end`
 * to cut at, so compaction keyed to turn boundaries never fired at all.
 */
function singleLongTurn(steps: number): SessionEvent[] {
  const events: SessionEvent[] = [
    { seq: 0, at: 0, type: 'system/message', text: 'SYS' },
    { seq: 1, at: 0, type: 'turn/start', turnId: 't1', input: 'do a long thing' },
  ]
  let seq = 2
  for (let i = 0; i < steps; i += 1) {
    const stepId = `s${i}`
    events.push({ seq: seq++, at: 0, type: 'step/start', turnId: 't1', stepId })
    events.push({
      seq: seq++,
      at: 0,
      type: 'request/header',
      turnId: 't1',
      stepId,
      model: 'm',
      toolNames: ['read'],
      injectedToolCount: 1,
      approxPromptTokens: 10,
      contextDigest: 'd',
    })
    events.push({
      seq: seq++,
      at: 0,
      type: 'assistant/message',
      turnId: 't1',
      stepId,
      text: '',
      toolUses: [{ id: `c${i}`, name: 'read', input: { path: `f${i}.js` } }],
      usage: { inputTokens: 5, outputTokens: 1 },
    })
    events.push({
      seq: seq++,
      at: 0,
      type: 'tool/call',
      turnId: 't1',
      stepId,
      callId: `c${i}`,
      name: 'read',
      input: { path: `f${i}.js` },
    })
    events.push({
      seq: seq++,
      at: 0,
      type: 'tool/result',
      turnId: 't1',
      stepId,
      callId: `c${i}`,
      name: 'read',
      ok: true,
      content: `contents of f${i}.js `.repeat(40),
      durationMs: 1,
    })
  }
  return events
}

test('compaction fires inside a single long turn', () => {
  const events = singleLongTurn(8)
  const plan = planCompaction(events, SEARCH_CONFIG, 10_000)
  assert.ok(plan !== undefined, 'a long single turn must be compactable')
  assert.ok(plan.approxTokensBefore > plan.approxTokensAfter)
})

test('the cut never strands a tool result from its call', () => {
  for (const steps of [3, 5, 8, 13]) {
    const events = singleLongTurn(steps)
    const plan = planCompaction(events, SEARCH_CONFIG, 10_000)
    if (plan === undefined) continue

    const last = plan.covers[1]
    const cutEvent = events.find((e) => e.seq === last)
    assert.ok(cutEvent !== undefined)

    // Whatever we cut at, no assistant tool_use may end up inside the hidden
    // range while its result stays visible.
    const hidden = new Set(
      events.filter((e) => e.seq >= plan.covers[0] && e.seq <= last).map((e) => e.seq),
    )
    for (const event of events) {
      if (event.type !== 'tool/result') continue
      if (hidden.has(event.seq)) continue
      const producer = events.find(
        (e) => e.type === 'assistant/message' && e.toolUses.some((u) => u.id === event.callId),
      )
      assert.ok(producer !== undefined)
      assert.ok(
        !hidden.has(producer.seq),
        `result #${event.seq} is visible but its call #${producer.seq} was hidden`,
      )
    }
  }
})

test('a compacted projection has no orphaned tool results', () => {
  const events = singleLongTurn(10)
  const plan = planCompaction(events, SEARCH_CONFIG, 10_000)
  assert.ok(plan !== undefined)
  const compacted: SessionEvent[] = [
    ...events,
    {
      seq: events.length,
      at: 0,
      type: 'compaction/mark',
      covers: plan.covers,
      summary: plan.summary,
      approxTokensBefore: plan.approxTokensBefore,
      approxTokensAfter: plan.approxTokensAfter,
    },
  ]

  const { messages } = deriveConversation(compacted)
  const calls = new Set<string>()
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.type === 'tool_use') calls.add(block.id)
    }
  }
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.type !== 'tool_result') continue
      assert.ok(calls.has(block.toolUseId), `orphaned tool_result for ${block.toolUseId}`)
    }
  }
})

/** Append more steps to an existing log, continuing its seq numbering. */
function extend(events: SessionEvent[], fromStep: number, count: number): SessionEvent[] {
  let seq = (events[events.length - 1]?.seq ?? -1) + 1
  const out = [...events]
  for (let i = 0; i < count; i += 1) {
    const stepId = `x${fromStep + i}`
    out.push({ seq: seq++, at: 0, type: 'step/start', turnId: 't1', stepId })
    out.push({
      seq: seq++,
      at: 0,
      type: 'assistant/message',
      turnId: 't1',
      stepId,
      text: '',
      toolUses: [{ id: `k${fromStep + i}`, name: 'read', input: { path: `g${i}.js` } }],
      usage: { inputTokens: 5, outputTokens: 1 },
    })
    out.push({
      seq: seq++,
      at: 0,
      type: 'tool/result',
      turnId: 't1',
      stepId,
      callId: `k${fromStep + i}`,
      name: 'read',
      ok: true,
      content: `more contents ${i} `.repeat(40),
      durationMs: 1,
    })
  }
  return out
}

test('a second compaction starts after the first, never nesting', () => {
  const first = planCompaction(singleLongTurn(16), SEARCH_CONFIG, 10_000)
  assert.ok(first !== undefined)

  // The loop keeps running: new events land after the mark.
  const grown = extend(singleLongTurn(16), 16, 12)
  const withMark: SessionEvent[] = [
    ...grown,
    {
      seq: grown.length,
      at: 0,
      type: 'compaction/mark',
      covers: first.covers,
      summary: first.summary,
      approxTokensBefore: first.approxTokensBefore,
      approxTokensAfter: first.approxTokensAfter,
    },
    ...extend(grown, 16, 12).slice(grown.length).map((event, index) => ({
      ...event,
      seq: grown.length + 1 + index,
    })),
  ]

  const second = planCompaction(withMark, SEARCH_CONFIG, 10_000)
  assert.ok(second !== undefined, 'a grown log must be compactable again')
  assert.ok(second.covers[0] > first.covers[1], 'second range must start after the first ends')
})

test('the summary records actions, not contents', () => {
  const events = singleLongTurn(3)
  const summary = summarizeRange(events)
  assert.match(summary, /request: do a long thing/)
  assert.match(summary, /tools succeeded: read×3/)
})

/* ---------------------------------------------- parallel tool call regression -- */

/**
 * The bug this guards against shipped once and produced `http 400` in a real
 * ablation run. Parallel calls interleave as assistant -> call -> result ->
 * call -> result, so a cut between two results of the *same* batch looks like a
 * batch boundary to a naive "is the next event a result?" check. The mark then
 * hides the assistant turn and the first two results while leaving the third
 * result visible — an orphan the provider rejects.
 */
function parallelBatchTurn(steps: number, perStep: number): SessionEvent[] {
  const events: SessionEvent[] = [
    { seq: 0, at: 0, type: 'system/message', text: 'SYS' },
    { seq: 1, at: 0, type: 'turn/start', turnId: 't1', input: 'go' },
  ]
  let seq = 2
  for (let s = 0; s < steps; s += 1) {
    const stepId = `s${s}`
    events.push({ seq: seq++, at: 0, type: 'step/start', turnId: 't1', stepId })
    const ids = Array.from({ length: perStep }, (_, k) => `c${s}_${k}`)
    events.push({
      seq: seq++,
      at: 0,
      type: 'assistant/message',
      turnId: 't1',
      stepId,
      text: '',
      toolUses: ids.map((id) => ({ id, name: 'read', input: { path: 'x' } })),
      usage: { inputTokens: 1, outputTokens: 1 },
    })
    for (const id of ids) {
      events.push({ seq: seq++, at: 0, type: 'tool/call', turnId: 't1', stepId, callId: id, name: 'read', input: {} })
      events.push({ seq: seq++, at: 0, type: 'tool/result', turnId: 't1', stepId, callId: id, name: 'read', ok: true, content: 'x'.repeat(400), durationMs: 1 })
    }
  }
  return events
}

test('no cut point in a parallel-call batch can orphan a result', () => {
  let planned = 0
  for (const perStep of [2, 3, 4]) {
    for (const keepRecent of [3, 5, 7, 9, 11, 13]) {
      const events = parallelBatchTurn(6, perStep)
      const plan = planCompaction(
        events,
        { mode: 'threshold', thresholdTokens: 1, keepRecentEvents: keepRecent, minEvents: 2 },
        10_000,
      )
      if (plan === undefined) continue
      planned += 1

      const last = plan.covers[1]
      // Everything the mark hides must be closed: no call may be left open at the cut.
      const hiddenCalls = new Set<string>()
      const hiddenResults = new Set<string>()
      for (const event of events) {
        if (event.seq < plan.covers[0] || event.seq > last) continue
        if (event.type === 'assistant/message') for (const u of event.toolUses) hiddenCalls.add(u.id)
        if (event.type === 'tool/result') hiddenResults.add(event.callId)
      }
      assert.deepEqual(
        [...hiddenCalls].sort(),
        [...hiddenResults].sort(),
        `perStep=${perStep} keepRecent=${keepRecent}: the hidden range must close every call it opens`,
      )
    }
  }
  assert.ok(planned > 0, 'the property test never exercised a real plan')
})

/* ------------------------------------------- the system prompt is not history -- */

/**
 * The bug this guards against shipped once and was invisible in the results.
 *
 * `planCompaction` derived its start from "first event after the last covered
 * seq", which on the first compaction is event 0 — the `system/message`. The
 * projection then replaced the whole covered range with the summary, and
 * `ensureSystemPrompt` returns the existing event instead of re-appending it, so
 * the agent ran the rest of the session with no instructions at all. Every
 * metric in the compaction row was measured against a harness that had silently
 * deleted its own prompt.
 */
function withMark(events: SessionEvent[], plan: NonNullable<ReturnType<typeof planCompaction>>): SessionEvent[] {
  return [
    ...events,
    {
      seq: (events[events.length - 1]?.seq ?? -1) + 1,
      at: 0,
      type: 'compaction/mark',
      covers: plan.covers,
      summary: plan.summary,
      approxTokensBefore: plan.approxTokensBefore,
      approxTokensAfter: plan.approxTokensAfter,
    },
  ]
}

test('compaction never covers the system prompt', () => {
  const events = singleLongTurn(16)
  const plan = planCompaction(events, SEARCH_CONFIG, 10_000)
  assert.ok(plan !== undefined)

  const system = events.find((e) => e.type === 'system/message')
  assert.ok(system !== undefined)
  assert.ok(
    plan.covers[0] > system.seq,
    `the mark starts at #${plan.covers[0]} and would hide the system message at #${system.seq}`,
  )
})

test('a real compaction keeps the system prompt in the assembled request', () => {
  const events = singleLongTurn(16)
  const plan = planCompaction(events, SEARCH_CONFIG, 10_000)
  assert.ok(plan !== undefined)

  const assembled = assembleContext({
    events: withMark(events, plan),
    tools: [],
    mode: 'flat',
    budgetTokens: 1_000_000,
  })

  const text = JSON.stringify(assembled.messages)
  assert.ok(text.includes('[compacted context'), 'compaction should actually have happened')
  assert.ok(text.includes('SYS'), 'the system prompt must survive compaction')
  assert.equal(assembled.messages[0]?.role, 'system')
})

test('a mark that covers the system prompt still projects it', () => {
  // Simulates a mark written before the planner skipped setup, or a third-party
  // `Compactor` returning a wider range. `Compactor` is a pluggable seam, so the
  // projection enforces the invariant itself instead of trusting every planner.
  const events = singleLongTurn(8)
  const system = events.find((e) => e.type === 'system/message')
  const firstResult = events.find((e) => e.type === 'tool/result')
  assert.ok(system !== undefined && firstResult !== undefined)

  const legacy: SessionEvent = {
    seq: events.length,
    at: 0,
    type: 'compaction/mark',
    covers: [system.seq, firstResult.seq],
    summary: 'summary',
    approxTokensBefore: 1,
    approxTokensAfter: 1,
  }

  const { messages } = deriveConversation([...events, legacy])
  const first = messages[0]?.blocks[0]
  assert.equal(messages[0]?.role, 'system', 'setup must be emitted even when covered')
  assert.ok(first?.type === 'text' && first.text === 'SYS')
  assert.equal(messages[1]?.role, 'user', 'the summary follows the prompt it cannot replace')
  validateSystemPlacement(messages)
})
