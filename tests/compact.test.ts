import assert from 'node:assert/strict'
import { test } from 'node:test'

import { deriveConversation } from '../src/core/derive.ts'
import type { SessionEvent } from '../src/core/events.ts'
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
