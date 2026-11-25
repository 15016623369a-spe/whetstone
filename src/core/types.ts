/**
 * Conversation vocabulary.
 *
 * These are the only shapes that cross the model boundary. Anything that
 * reaches a model must first exist as a session event (see `events.ts`), so
 * these types are always the *output* of a projection, never carried state.
 */

export type Role = 'system' | 'user' | 'assistant' | 'tool'

export interface TextBlock {
  type: 'text'
  text: string
}

export interface ToolUse {
  id: string
  name: string
  input: Record<string, unknown>
}

export interface ToolUseBlock extends ToolUse {
  type: 'tool_use'
}

export interface ToolResultBlock {
  type: 'tool_result'
  toolUseId: string
  ok: boolean
  content: string
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock

export interface Message {
  role: Role
  blocks: ContentBlock[]
}

export interface Usage {
  inputTokens: number
  outputTokens: number
}

export const EMPTY_USAGE: Usage = { inputTokens: 0, outputTokens: 0 }

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  }
}

/** Convenience: the flattened text of a message's text blocks. */
export function textOf(message: Message): string {
  return message.blocks
    .filter((b): b is TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
}

export function toolUsesOf(message: Message): ToolUseBlock[] {
  return message.blocks.filter((b): b is ToolUseBlock => b.type === 'tool_use')
}
