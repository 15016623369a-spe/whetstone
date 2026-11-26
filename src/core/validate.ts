/**
 * Conversation well-formedness.
 *
 * There is exactly one rule that matters to a provider: a tool result must be
 * preceded by the assistant turn that asked for it, and every tool call must be
 * answered before the next assistant turn.
 *
 * The harness can violate this by accident — a compactor or a budget trimmer
 * that evicts an assistant message while keeping its results. When that
 * happened in practice the symptom was an opaque `http 400` from the provider,
 * which read like a model failure and sent the investigation in the wrong
 * direction for a while. This validator turns the same mistake into a sentence
 * that names the invariant.
 */

import type { Message } from './types.ts'

export class MalformedConversationError extends Error {
  readonly detail: string

  constructor(detail: string) {
    super(
      `malformed conversation: ${detail}. A tool result must follow the assistant turn ` +
        'that requested it; evict context in whole units, never message by message.',
    )
    this.name = 'MalformedConversationError'
    this.detail = detail
  }
}

/**
 * Throws if any tool result is orphaned, or any tool call is left unanswered.
 * Callers control the message; this only checks structure.
 */
export function validateToolPairing(messages: readonly Message[]): void {
  const pending = new Set<string>()

  for (const [index, message] of messages.entries()) {
    if (message.role === 'tool') {
      for (const block of message.blocks) {
        if (block.type !== 'tool_result') continue
        if (!pending.has(block.toolUseId)) {
          throw new MalformedConversationError(
            `message #${index} answers tool call \`${block.toolUseId}\`, which was not ` +
              'requested by the preceding assistant turn',
          )
        }
        pending.delete(block.toolUseId)
      }
      continue
    }

    if (pending.size > 0) {
      const missing = [...pending].join(', ')
      throw new MalformedConversationError(
        `assistant turn at message #${index} began while tool calls were unanswered: ${missing}`,
      )
    }

    if (message.role === 'assistant') {
      for (const block of message.blocks) {
        if (block.type === 'tool_use') pending.add(block.id)
      }
    }
  }

  if (pending.size > 0) {
    throw new MalformedConversationError(
      `conversation ends with unanswered tool calls: ${[...pending].join(', ')}`,
    )
  }
}

/**
 * Throws if a system message appears after the conversation has started.
 *
 * Not every OpenAI-compatible endpoint enforces this, and the ones that do not
 * hide the mistake — the same projection then fails on a stricter provider with
 * an opaque 400. Catching it here keeps portability failures visible at the
 * point where the projection is built.
 */
export function validateSystemPlacement(messages: readonly Message[]): void {
  let seenNonSystem = false
  for (const [index, message] of messages.entries()) {
    if (message.role === 'system') {
      if (seenNonSystem) {
        throw new MalformedConversationError(
          `system message at #${index} appears after the conversation started; ` +
            'render supplementary context as a user message instead',
        )
      }
      continue
    }
    seenNonSystem = true
  }
}
