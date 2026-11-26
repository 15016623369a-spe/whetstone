/**
 * Conversation projection: session events -> model-visible messages.
 *
 * This is a **pure function**. Given the same events it returns byte-identical
 * messages, which is what makes replay, resume, and cross-config comparison
 * trustworthy. No state is carried anywhere else.
 */

import type { SessionEvent } from './events.ts'
import type { CompactionMarkEvent } from './events.ts'
import type { Message, TextBlock, ToolResultBlock, ToolUseBlock } from './types.ts'

export interface DeriveOptions {
  /**
   * Providers that accept exactly one system message (most OpenAI-compatible
   * endpoints) get consecutive system messages merged. Anthropic-style
   * `system` params set this to false and read `systemText` instead.
   */
  mergeSystem?: boolean
}

export interface DerivedConversation {
  messages: Message[]
  /** All system text joined, for providers with a separate system param. */
  systemText: string
}

const COMPACTED_PREFIX = '[compacted context'

function compactionMessage(mark: CompactionMarkEvent): Message {
  // A `user` message, not `system`. Providers disagree about whether a system
  // message may appear after the conversation has started: DeepSeek tolerates
  // it, Zhipu rejects the whole request with `http 400`. A rolling summary is
  // supplementary information rather than an instruction, so `user` is both
  // more portable and more accurate.
  return {
    role: 'user',
    blocks: [
      {
        type: 'text',
        text: `${COMPACTED_PREFIX} #${mark.covers[0]}-#${mark.covers[1]}]\n${mark.summary}`,
      },
    ],
  }
}

export function deriveConversation(
  events: readonly SessionEvent[],
  options: DeriveOptions = {},
): DerivedConversation {
  const marks = events.filter((e): e is CompactionMarkEvent => e.type === 'compaction/mark')

  // A mark is anchored at its first covered seq. If two marks cover the same
  // head (should not happen, but a resumed run could race), the later wins.
  const markAtHead = new Map<number, CompactionMarkEvent>()
  for (const mark of marks) markAtHead.set(mark.covers[0], mark)

  const insideMark = (seq: number): boolean =>
    marks.some((m) => seq > m.covers[0] && seq <= m.covers[1])

  const messages: Message[] = []
  let i = 0

  while (i < events.length) {
    const event = events[i]
    if (event === undefined) break

    const head = markAtHead.get(event.seq)
    if (head !== undefined) {
      messages.push(compactionMessage(head))
      const end = head.covers[1]
      i += 1
      while (i < events.length) {
        const next = events[i]
        if (next === undefined || next.seq > end) break
        i += 1
      }
      continue
    }

    // Defensive: a covered event whose head was itself covered.
    if (insideMark(event.seq)) {
      i += 1
      continue
    }

    switch (event.type) {
      case 'system/message':
        if (event.text.length > 0) {
          messages.push({ role: 'system', blocks: [{ type: 'text', text: event.text }] })
        }
        break

      case 'turn/start':
        messages.push({ role: 'user', blocks: [{ type: 'text', text: event.input }] })
        break

      case 'assistant/message': {
        const blocks: (TextBlock | ToolUseBlock)[] = []
        if (event.text.length > 0) blocks.push({ type: 'text', text: event.text })
        for (const use of event.toolUses) {
          blocks.push({ type: 'tool_use', id: use.id, name: use.name, input: use.input })
        }
        if (blocks.length === 0) blocks.push({ type: 'text', text: '' })
        messages.push({ role: 'assistant', blocks })
        break
      }

      case 'tool/result': {
        const block: ToolResultBlock = {
          type: 'tool_result',
          toolUseId: event.callId,
          ok: event.ok,
          content: event.content,
        }
        messages.push({ role: 'tool', blocks: [block] })
        break
      }

      default:
        break
    }

    i += 1
  }

  if (options.mergeSystem === true) {
    return { messages: mergeConsecutiveSystem(messages), systemText: systemOf(messages) }
  }
  return { messages, systemText: systemOf(messages) }
}

/** Backwards-compatible shim for callers that only need messages. */
export function deriveMessages(events: readonly SessionEvent[]): Message[] {
  return deriveConversation(events).messages
}

function systemOf(messages: readonly Message[]): string {
  return messages
    .filter((m) => m.role === 'system')
    .map((m) => m.blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n'))
    .join('\n\n')
}

function mergeConsecutiveSystem(messages: readonly Message[]): Message[] {
  const out: Message[] = []
  for (const message of messages) {
    const prev = out[out.length - 1]
    if (message.role === 'system' && prev !== undefined && prev.role === 'system') {
      out[out.length - 1] = { role: 'system', blocks: [...prev.blocks, ...message.blocks] }
      continue
    }
    out.push(message)
  }
  return out
}
