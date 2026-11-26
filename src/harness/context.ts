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
import { validateSystemPlacement, validateToolPairing } from '../core/validate.ts'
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
      // Trim whole *units*, never individual messages.
      //
      // A unit is an assistant message plus the tool results that answer it.
      // Evicting the assistant while keeping the results produces an orphaned
      // `role: "tool"` message, which every OpenAI-compatible endpoint rejects
      // with a 400 — the harness would look like it was failing the task when
      // it was really sending an invalid request.
      const units: { indices: number[]; tokens: number }[] = []
      let cursor = 0
      while (cursor < messages.length) {
        const message = messages[cursor]
        if (message === undefined) break
        const indices = [cursor]
        let next = cursor + 1
        const opensToolCalls =
          message.role === 'assistant' && message.blocks.some((b) => b.type === 'tool_use')
        if (opensToolCalls) {
          while (next < messages.length && messages[next]?.role === 'tool') {
            indices.push(next)
            next += 1
          }
        }
        units.push({
          indices,
          tokens: indices.reduce((sum, i) => {
            const m = messages[i]
            return sum + (m === undefined ? 0 : messageTokens(m))
          }, 0),
        })
        cursor = next
      }

      // Anchors: the system prompt, the task statement, and the newest unit.
      const firstUserUnit = units.findIndex((unit) =>
        unit.indices.some((i) => messages[i]?.role === 'user'),
      )
      const lastUnit = units.length - 1

      const drop = new Set<number>()
      for (let u = 0; u <= lastUnit && used > input.budgetTokens; u += 1) {
        const unit = units[u]
        if (unit === undefined) continue
        if (u === firstUserUnit || u === lastUnit) continue
        if (unit.indices.some((i) => messages[i]?.role === 'system')) continue
        // Keep enough headroom that trimming does not immediately retrigger.
        if (used - unit.tokens < input.budgetTokens * 0.6) continue
        for (const i of unit.indices) drop.add(i)
        used -= unit.tokens
        dropped += unit.indices.length
      }

      if (drop.size > 0) {
        const kept = messages.filter((_, i) => !drop.has(i))
        projected = [DROP_MARKER, ...kept]
      }
    }
  }

  // Fail loudly here rather than letting the provider answer with a 400 that
  // looks like a model problem.
  validateSystemPlacement(projected)
  validateToolPairing(projected)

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
