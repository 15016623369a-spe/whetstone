import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { SessionEvent } from '../src/core/events.ts'
import { assembleContext } from '../src/harness/context.ts'

const BIG = 'x'.repeat(4_000)

function longSession(steps: number): SessionEvent[] {
  const events: SessionEvent[] = [
    { seq: 0, at: 0, type: 'system/message', text: 'SYSTEM PROMPT' },
    { seq: 1, at: 0, type: 'turn/start', turnId: 't1', input: 'THE TASK: fix the failing test' },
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

test('budgeted trimming never evicts the task statement or the latest message', () => {
  const events = longSession(12)
  const assembled = assembleContext({
    events,
    tools: [],
    mode: 'budgeted',
    budgetTokens: 3_000,
  })

  assert.ok(assembled.droppedMessages > 0, 'the budget should have forced some trimming')

  const text = JSON.stringify(assembled.messages)
  assert.ok(
    text.includes('THE TASK: fix the failing test'),
    'the original user request must survive trimming, or the agent forgets its goal',
  )
  assert.ok(text.includes('SYSTEM PROMPT'), 'the system prompt is never droppable')

  // The newest tool result is what the model must reason about next.
  const last = assembled.messages[assembled.messages.length - 1]
  assert.equal(last?.role, 'tool')
  const block = last?.blocks[0]
  assert.ok(block?.type === 'tool_result')
  assert.ok(block.content.includes('11:'), 'the most recent observation must be intact')
})

test('the drop marker makes the loss explicit rather than silent', () => {
  const assembled = assembleContext({
    events: longSession(12),
    tools: [],
    mode: 'budgeted',
    budgetTokens: 3_000,
  })
  assert.equal(assembled.messages[0]?.role, 'system')
  const first = assembled.messages[0]?.blocks[0]
  assert.ok(first?.type === 'text')
  assert.match(first.text, /dropped to fit the context budget/)
})

test('flat mode never trims, whatever the budget', () => {
  const events = longSession(12)
  const assembled = assembleContext({ events, tools: [], mode: 'flat', budgetTokens: 10 })
  assert.equal(assembled.droppedMessages, 0)
  // system + user + 12 assistant + 12 tool results
  assert.equal(assembled.messages.length, 1 + 1 + 12 * 2)
})
