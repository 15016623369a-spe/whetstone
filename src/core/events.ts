/**
 * The session event log vocabulary.
 *
 * This file is the contract for the whole project. Two rules follow from it:
 *
 * 1. **Model-visible is recorded.** Every message the model can see must be
 *    derivable from one of these events. If a feature wants to show the model
 *    something new, it has to add an event type — it cannot smuggle text in
 *    through the prompt assembler.
 * 2. **Compaction never rewrites.** `compaction/mark` hides a range of events
 *    from the projection; the underlying events stay on disk forever. That is
 *    what makes the log both the audit trail and the recovery source.
 */

import type { ToolUse, Usage } from './types.ts'

export type Seq = number

export type BudgetDim =
  | 'turns'
  | 'steps'
  | 'inputTokens'
  | 'outputTokens'
  | 'toolCalls'
  | 'wallClockMs'

/**
 * Why a turn closed. Deliberately an enum-like union rather than a boolean:
 * "the budget ran out" and "the goal was met" must never collapse into the
 * same state, or every downstream metric becomes a lie.
 */
export type StopReason =
  | { kind: 'goal' }
  | { kind: 'budget'; dim: BudgetDim }
  | { kind: 'no-progress'; detail: string }
  | { kind: 'error'; message: string }
  | { kind: 'cancelled' }
  /** The process died mid-turn; reconciliation happens on the next open. */
  | { kind: 'interrupted' }

interface EventBase {
  /** Monotonic, gapless, assigned by the log. */
  seq: Seq
  /** Wall-clock milliseconds. */
  at: number
}

export interface SessionStartEvent extends EventBase {
  type: 'session/start'
  task: string
  cwd: string
  /** Harness configuration under test; recorded so a run is reproducible. */
  config: Record<string, unknown>
  harnessVersion: string
  provider: string
  model: string
}

export interface SystemMessageEvent extends EventBase {
  type: 'system/message'
  /** Empty string clears the system prompt. */
  text: string
}

export interface TurnStartEvent extends EventBase {
  type: 'turn/start'
  turnId: string
  input: string
}

export interface StepStartEvent extends EventBase {
  type: 'step/start'
  turnId: string
  stepId: string
}

/**
 * Written immediately before a model call. Combined with the messages derived
 * from everything above it, this makes any request reconstructible offline.
 */
export interface RequestHeaderEvent extends EventBase {
  type: 'request/header'
  turnId: string
  stepId: string
  model: string
  toolNames: string[]
  /** How many tool schemas were actually injected (lazy schemas skip some). */
  injectedToolCount: number
  approxPromptTokens: number
  contextDigest: string
}

export interface AssistantMessageEvent extends EventBase {
  type: 'assistant/message'
  turnId: string
  stepId: string
  text: string
  toolUses: ToolUse[]
  usage: Usage
}

export interface ToolCallEvent extends EventBase {
  type: 'tool/call'
  turnId: string
  stepId: string
  callId: string
  name: string
  input: Record<string, unknown>
}

export interface ToolResultEvent extends EventBase {
  type: 'tool/result'
  turnId: string
  stepId: string
  callId: string
  name: string
  ok: boolean
  content: string
  durationMs: number
}

/**
 * Hides `covers` from the projection and inserts `summary` in its place.
 * Emitted by the compactor, never by the loop.
 */
export interface CompactionMarkEvent extends EventBase {
  type: 'compaction/mark'
  covers: [Seq, Seq]
  summary: string
  approxTokensBefore: number
  approxTokensAfter: number
}

/**
 * A delegated subagent run. These events are deliberately absent from
 * `CONVERSATION_EVENTS`: they exist for the audit trail and for measuring how
 * much work happened off the main context, not to feed the model.
 */
export interface SubagentStartEvent extends EventBase {
  type: 'subagent/start'
  turnId: string
  index: number
  prompt: string
  toolNames: string[]
  /** Where the child session log lives. */
  sessionDir: string
}

export interface SubagentEndEvent extends EventBase {
  type: 'subagent/end'
  turnId: string
  index: number
  sessionDir: string
  steps: number
  toolCalls: number
  usage: Usage
  reason: StopReason
}

export interface TurnEndEvent extends EventBase {
  type: 'turn/end'
  turnId: string
  reason: StopReason
}

export type SessionEvent =
  | SessionStartEvent
  | SystemMessageEvent
  | TurnStartEvent
  | StepStartEvent
  | RequestHeaderEvent
  | AssistantMessageEvent
  | ToolCallEvent
  | ToolResultEvent
  | CompactionMarkEvent
  | SubagentStartEvent
  | SubagentEndEvent
  | TurnEndEvent

export type EventType = SessionEvent['type']

export type EventOf<T extends EventType> = Extract<SessionEvent, { type: T }>

/** `Omit` collapses a union; distribute it so each variant keeps its own fields. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** An event before the log assigns `seq` and `at`. */
export type DraftEvent = DistributiveOmit<SessionEvent, 'seq' | 'at'>

/** Events that the conversation projection consumes. */
export const CONVERSATION_EVENTS = [
  'system/message',
  'turn/start',
  'assistant/message',
  'tool/result',
] as const satisfies readonly EventType[]

export function isConversationEvent(e: SessionEvent): boolean {
  return (CONVERSATION_EVENTS as readonly string[]).includes(e.type)
}

export interface SessionHeader {
  id: string
  createdAt: number
  task: string
  cwd: string
  config: Record<string, unknown>
  harnessVersion: string
  provider: string
  model: string
}
