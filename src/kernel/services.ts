/**
 * The seams.
 *
 * Each entry in `ServiceMap` is a capability that a plugin can provide and a
 * consumer can require. The set is deliberately small: these are the six
 * decisions that actually change harness behaviour, so they are the six that
 * deserve to be replaceable.
 *
 * Note the shape of each interface — none of them mention `Harness`, the log,
 * or each other. A replacement only has to satisfy the interface.
 */

import type { SessionEvent } from '../core/events.ts'
import type { SessionLog } from '../core/session.ts'
import type { LlmProvider } from '../llm/provider.ts'
import type { CompactionConfig, CompactionPlan } from '../harness/compact.ts'
import type { AssembleInput, AssembledContext } from '../harness/context.ts'
import type { Sandbox } from '../harness/sandbox.ts'
import type { ToolDef } from '../harness/tools.ts'
import type {
  HarnessConfig,
  ResumeResult,
  RunMetrics,
} from '../harness/loop.ts'
import type { Context } from './context.ts'

/** Supplies the tools visible to an agent. The registry is built from this. */
export interface ToolSource {
  readonly name: string
  tools(): ToolDef[]
}

/** Turns a workspace path into an execution boundary. */
export interface EnvironmentProvider {
  readonly name: string
  create(root: string): Sandbox
}

/**
 * Decides what a long conversation may forget.
 *
 * `thresholdTokens` and context size arrive as arguments rather than being read
 * from config, so a replacement can use completely different criteria.
 */
export interface Compactor {
  readonly name: string
  plan(
    events: readonly SessionEvent[],
    config: CompactionConfig,
    approxContextTokens: number,
  ): CompactionPlan | undefined
}

/** Decides what the model sees this step. */
export interface ContextEngine {
  readonly name: string
  assemble(input: AssembleInput): AssembledContext
}

export interface AgentCreateOptions {
  log: SessionLog
  ctx: Context
  workspace: string
  config: HarnessConfig
  onEvent?: (event: SessionEvent) => void
}

export interface AgentLoop {
  run(input: string, signal?: AbortSignal): Promise<RunMetrics>
  resume(options?: { note?: string; signal?: AbortSignal }): Promise<ResumeResult>
  pendingRecovery(): { interruptedTurnId?: string; steps: number; toolCalls: number }
}

/**
 * The loop is created through this factory rather than imported directly, which
 * is what makes `loop` a peer of `llm` and `tools` instead of the thing
 * everything else hangs off.
 */
export interface AgentLoopFactory {
  readonly name: string
  create(options: AgentCreateOptions): AgentLoop
}

export interface ServiceMap {
  llm: LlmProvider
  tools: ToolSource
  environment: EnvironmentProvider
  compactor: Compactor
  contextEngine: ContextEngine
  loop: AgentLoopFactory
}
