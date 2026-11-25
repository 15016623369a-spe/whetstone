/**
 * Context assembly.
 *
 * Every step assembles from scratch: the conversation is a *projection* of the
 * log, not an array we mutate. Two modes exist so the ablation can compare them:
 *
 * - `flat`     — project everything, no budgeting (the naive baseline).
 * - `budgeted` — project, then trim the oldest tail if over budget, leaving an
 *                explicit marker so the model knows content was dropped rather
 *                than silently vanishing.
 */

import { createHash } from 'node:crypto'

import { deriveConversation } from '../core/derive.ts'
import type { SessionEvent } from '../core/events.ts'
import { estimateTokens } from '../core/tokens.ts'
import type { Message } from '../core/types.ts'
import type { ToolSchema } from '../harness/tools.ts'

export type ContextMode = 'flat' | 'budgeted'

export interface AssembleInput {
  events: readonly SessionEvent[]
  tools: readonly ToolSchema[]
  mode: ContextMode
  budgetTokens: number
}

export interface AssembledContext {
  messages: Message[]
  toolNames: string[]
  approxTokens: number
  digest: string
  droppedMessages: number
}

function messageTokens(message: Message): number {
  const text = message.blocks
    .map((block) => {
      if (block.type === 'text') return block.text
      if (block.type === 'tool_use') return JSON.stringify(block.input)
      return block.content
    })
    .join('\n')
  return estimateTokens(text) + 4
}

const DROP_MARKER: Message = {
  role: 'system',
  blocks: [
    {
      type: 'text',
      text: '[earlier messages were dropped to fit the context budget; re-read files if you need their contents]',
    },
  ],
}

export function assembleContext(input: AssembleInput): AssembledContext {
  const { messages } = deriveConversation(input.events)

  let projected = messages
  let dropped = 0

  if (input.mode === 'budgeted') {
    const toolTokens = input.tools.reduce(
      (sum, tool) => sum + estimateTokens(`${tool.name}${tool.description}`) + 60,
      0,
    )
    const systemTokens = messages
      .filter((m) => m.role === 'system')
      .reduce((sum, m) => sum + messageTokens(m), 0)
    const overhead = systemTokens + toolTokens
    let used = overhead + messages.reduce((sum, m) => sum + messageTokens(m), 0)

    if (used > input.budgetTokens) {
      // Trim from the middle, never from the ends. The first user message is
      // the task statement and the last message is what the model must answer;
      // evicting either produces a model that is busy but no longer knows why.
      const firstUser = messages.findIndex((m) => m.role === 'user')
      const lastIndex = messages.length - 1
      const kept: Message[] = []
      for (let i = 0; i < messages.length; i += 1) {
        const message = messages[i]
        if (message === undefined) continue
        const anchored = i === firstUser || i === lastIndex || message.role === 'system'
        if (!anchored && used > input.budgetTokens) {
          const cost = messageTokens(message)
          // Keep enough headroom that trimming does not immediately retrigger.
          if (used - cost >= input.budgetTokens * 0.6) {
            used -= cost
            dropped += 1
            continue
          }
        }
        kept.push(message)
      }
      projected = dropped > 0 ? [DROP_MARKER, ...kept] : messages
    }
  }

  const toolNames = input.tools.map((tool) => tool.name)
  const digest = createHash('sha256')
    .update(JSON.stringify({ messages: projected, toolNames }))
    .digest('hex')
    .slice(0, 16)

  const approxTokens = projected.reduce((sum, m) => sum + messageTokens(m), 0)

  return {
    messages: projected,
    toolNames,
    approxTokens,
    digest,
    droppedMessages: dropped,
  }
}
