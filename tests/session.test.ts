import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { deriveConversation } from '../src/core/derive.ts'
import { textOf } from '../src/core/types.ts'
import { SessionLog, newSessionId } from '../src/core/session.ts'
import type { SessionEvent, SessionHeader } from '../src/core/events.ts'

const header = (id: string): SessionHeader => ({
  id,
  createdAt: Date.now(),
  task: 'demo',
  cwd: '/tmp',
  config: {},
  harnessVersion: '0.0.0',
  provider: 'mock',
  model: 'mock-1',
})

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'hlab-'))
}

test('append assigns gapless seq and survives reopen', () => {
  const root = tempRoot()
  const id = newSessionId()
  const log = SessionLog.create(root, header(id))
  log.append({ type: 'system/message', text: 'you are a harness' })
  log.append({ type: 'turn/start', turnId: 't1', input: 'hello' })
  log.append({
    type: 'assistant/message',
    turnId: 't1',
    stepId: 's1',
    text: 'hi',
    toolUses: [],
    usage: { inputTokens: 10, outputTokens: 2 },
  })
  log.append({ type: 'turn/end', turnId: 't1', reason: { kind: 'goal' } })
  assert.deepEqual(
    log.all().map((e) => e.seq),
    [0, 1, 2, 3],
  )
  log.close()

  const { log: reopened, recoveredBytes } = SessionLog.open(join(root, id))
  assert.equal(recoveredBytes, 0)
  assert.equal(reopened.all().length, 4)
  assert.equal(reopened.lastSeq, 3)

  const appended = reopened.append({ type: 'turn/start', turnId: 't2', input: 'again' })
  assert.equal(appended.seq, 4)
  reopened.close()
})

test('a torn trailing line is truncated and preserved', () => {
  const root = tempRoot()
  const id = newSessionId()
  const log = SessionLog.create(root, header(id))
  log.append({ type: 'turn/start', turnId: 't1', input: 'hello' })
  log.close()

  const file = join(root, id, 'events.jsonl')
  writeFileSync(file, `${readFileSync(file, 'utf8')}{"type":"assistant/mess`)

  const { log: recovered, recoveredBytes } = SessionLog.open(join(root, id))
  assert.ok(recoveredBytes > 0)
  assert.equal(recovered.all().length, 1)
  assert.equal(recovered.lastSeq, 0)
  assert.equal(readFileSync(join(root, id, 'events.jsonl.corrupt'), 'utf8'), '{"type":"assistant/mess')
  recovered.close()
})

test('projection turns events into messages', () => {
  const events: SessionEvent[] = [
    { seq: 0, at: 0, type: 'system/message', text: 'SYS' },
    { seq: 1, at: 0, type: 'turn/start', turnId: 't1', input: 'do it' },
    {
      seq: 2,
      at: 0,
      type: 'assistant/message',
      turnId: 't1',
      stepId: 's1',
      text: 'calling',
      toolUses: [{ id: 'c1', name: 'bash', input: { command: 'ls' } }],
      usage: { inputTokens: 1, outputTokens: 1 },
    },
    {
      seq: 3,
      at: 0,
      type: 'tool/result',
      turnId: 't1',
      stepId: 's1',
      callId: 'c1',
      name: 'bash',
      ok: true,
      content: 'file.txt',
      durationMs: 5,
    },
    { seq: 4, at: 0, type: 'turn/end', turnId: 't1', reason: { kind: 'goal' } },
  ]

  const { messages, systemText } = deriveConversation([...events])
  assert.equal(systemText, 'SYS')
  assert.deepEqual(
    messages.map((m) => m.role),
    ['system', 'user', 'assistant', 'tool'],
  )
  const tool = messages[3]
  assert.equal(tool?.blocks[0]?.type, 'tool_result')
  assert.equal(tool?.blocks[0]?.type === 'tool_result' && tool.blocks[0].content, 'file.txt')
})

test('compaction hides the covered range and inserts a summary in its place', () => {
  const events: SessionEvent[] = [
    { seq: 0, at: 0, type: 'system/message', text: 'SYS' },
    { seq: 1, at: 0, type: 'turn/start', turnId: 't1', input: 'step one' },
    { seq: 2, at: 0, type: 'assistant/message', turnId: 't1', stepId: 's1', text: 'a', toolUses: [], usage: { inputTokens: 1, outputTokens: 1 } },
    { seq: 3, at: 0, type: 'turn/start', turnId: 't2', input: 'step two' },
    { seq: 4, at: 0, type: 'assistant/message', turnId: 't2', stepId: 's2', text: 'b', toolUses: [], usage: { inputTokens: 1, outputTokens: 1 } },
  ]

  const withMark: SessionEvent[] = [
    ...events,
    {
      seq: 5,
      at: 0,
      type: 'compaction/mark',
      covers: [1, 2],
      summary: 'the agent read step one',
      approxTokensBefore: 100,
      approxTokensAfter: 10,
    },
  ]

  const { messages } = deriveConversation([...withMark])

  assert.equal(messages.length, 4, `unexpected projection: ${JSON.stringify(messages)}`)
  // The covered turn became a single user-role summary at its original position.
  // User, not system: a mid-conversation system message is rejected by some
  // OpenAI-compatible providers (Zhipu answers with http 400).
  assert.equal(messages[1]?.role, 'user')
  assert.match(textOf(messages[1]!), /compacted context #1-#2/)
  assert.match(textOf(messages[1]!), /the agent read step one/)
  // The covered user/assistant messages are gone; the later turn is intact.
  // The summary now travels as a user message, so exclude it when checking that
  // the covered turn's own user message is gone.
  assert.deepEqual(
    messages
      .filter((m) => m.role === 'user')
      .map((m) => textOf(m))
      .filter((text) => !text.startsWith('[compacted context')),
    ['step two'],
  )
  assert.deepEqual(
    messages.filter((m) => m.role === 'assistant').map((m) => textOf(m)),
    ['b'],
  )
})

test('openTurn finds a turn that never closed', () => {
  const root = tempRoot()
  const id = newSessionId()
  const log = SessionLog.create(root, header(id))
  log.append({ type: 'turn/start', turnId: 't1', input: 'a' })
  log.append({ type: 'turn/end', turnId: 't1', reason: { kind: 'goal' } })
  log.append({ type: 'turn/start', turnId: 't2', input: 'b' })
  assert.equal(log.openTurn()?.turnId, 't2')
  log.close()
})
