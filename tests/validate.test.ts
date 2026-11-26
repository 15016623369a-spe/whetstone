import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { Message } from '../src/core/types.ts'
import {
  MalformedConversationError,
  validateSystemPlacement,
  validateToolPairing,
} from '../src/core/validate.ts'
import { assembleContext } from '../src/harness/context.ts'
import type { SessionEvent } from '../src/core/events.ts'

const call = (id: string): Message => ({
  role: 'assistant',
  blocks: [{ type: 'tool_use', id, name: 'read', input: { path: 'a.js' } }],
})

const result = (id: string, body = 'contents'): Message => ({
  role: 'tool',
  blocks: [{ type: 'tool_result', toolUseId: id, ok: true, content: body }],
})

const user = (text: string): Message => ({ role: 'user', blocks: [{ type: 'text', text }] })

test('a well-formed exchange passes', () => {
  validateToolPairing([user('go'), call('c1'), result('c1'), call('c2'), result('c2')])
})

test('an orphaned tool result is rejected by name', () => {
  assert.throws(
    () => validateToolPairing([user('go'), result('c1')]),
    (error: unknown) =>
      error instanceof MalformedConversationError && error.detail.includes('c1'),
  )
})

test('an unanswered tool call is rejected', () => {
  assert.throws(() => validateToolPairing([user('go'), call('c1')]), MalformedConversationError)
})

test('a call left open while the next turn starts is rejected', () => {
  assert.throws(
    () => validateToolPairing([call('c1'), user('interrupting')]),
    MalformedConversationError,
  )
})

test('a system message mid-conversation is rejected', () => {
  assert.throws(
    () =>
      validateSystemPlacement([
        { role: 'system', blocks: [{ type: 'text', text: 'SYS' }] },
        user('go'),
        { role: 'system', blocks: [{ type: 'text', text: '[compacted context]' }] },
      ]),
    MalformedConversationError,
  )
})

test('leading system messages are fine', () => {
  validateSystemPlacement([
    { role: 'system', blocks: [{ type: 'text', text: 'DROPPED-NOTICE' }] },
    { role: 'system', blocks: [{ type: 'text', text: 'SYS' }] },
    user('go'),
  ])
})

test('parallel tool calls may be answered in any order', () => {
  validateToolPairing([
    user('go'),
    {
      role: 'assistant',
      blocks: [
        { type: 'tool_use', id: 'a', name: 'read', input: {} },
        { type: 'tool_use', id: 'b', name: 'glob', input: {} },
      ],
    },
    result('b'),
    result('a'),
  ])
})

/* ------------------------------------------------------- the real regression -- */

const BIG = 'x'.repeat(4_000)

/** Assistant + result pairs, big enough that a small budget must evict some. */
function toolHeavySession(steps: number): SessionEvent[] {
  const events: SessionEvent[] = [
    { seq: 0, at: 0, type: 'system/message', text: 'SYSTEM' },
    { seq: 1, at: 0, type: 'turn/start', turnId: 't1', input: 'THE TASK' },
  ]
  let seq = 2
  for (let i = 0; i < steps; i += 1) {
    const stepId = `s${i}`
    events.push({
      seq: seq++,
      at: 0,
      type: 'assistant/message',
      turnId: 't1',
      stepId,
      text: '',
      toolUses: [{ id: `c${i}`, name: 'read', input: { path: `f${i}.js` } }],
      usage: { inputTokens: 1, outputTokens: 1 },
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
      content: `${i}:${BIG}`,
      durationMs: 1,
    })
  }
  return events
}

test('a hard budget trim never strands a tool result from its call', () => {
  for (const budgetTokens of [1_000, 2_000, 3_000, 6_000, 9_000]) {
    const assembled = assembleContext({
      events: toolHeavySession(12),
      tools: [],
      mode: 'budgeted',
      budgetTokens,
    })
    // Validates both invariants that produced `http 400` in production: an
    // orphaned tool result, and a system message placed after the turn began.
    validateSystemPlacement(assembled.messages)
    validateToolPairing(assembled.messages)

    const assistantCalls = assembled.messages.filter(
      (m) => m.role === 'assistant' && m.blocks.some((b) => b.type === 'tool_use'),
    ).length
    const toolResults = assembled.messages.filter((m) => m.role === 'tool').length
    assert.equal(
      assistantCalls,
      toolResults,
      `budget ${budgetTokens}: every surviving call must keep exactly one result`,
    )
  }
})
