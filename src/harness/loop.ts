/**
 * The loop — now a *consumer*, not an owner.
 *
 * Everything it used to import directly (provider, tools, environment,
 * compactor, context engine) is now required from the kernel. The loop holds no
 * reference to any concrete implementation, which is what allows it to be
 * swapped for another loop through the same `loop` service it provides.
 *
 * One turn = zero or more steps. One step = one model request plus the tools it
 * asked for. Every exit path writes a `turn/end` with a typed reason: "goal met"
 * and "out of budget" are different states on purpose.
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { deriveConversation } from '../core/derive.ts'
import type { BudgetDim, DraftEvent, SessionEvent, SessionHeader, StopReason } from '../core/events.ts'
import { SessionLog } from '../core/session.ts'
import { EMPTY_USAGE, addUsage, textOf } from '../core/types.ts'
import type { Usage } from '../core/types.ts'
import type { Context } from '../kernel/context.ts'
import type {
  AgentCreateOptions,
  AgentLoop,
  AgentLoopFactory,
  Compactor,
  ContextEngine,
} from '../kernel/services.ts'
import type { LlmProvider } from '../llm/provider.ts'
import { ScriptedExhaustedError } from '../llm/provider.ts'
import { DEFAULT_COMPACTION } from './compact.ts'
import type { CompactionConfig } from './compact.ts'
import type { ContextMode } from './context.ts'
import type { Sandbox } from './sandbox.ts'
import { ToolRegistry, createReadOnlyTools, createSubagentTool } from './tools.ts'
import type { ToolResult } from './tools.ts'

export interface Budget {
  turns: number
  inputTokens: number
  outputTokens: number
  toolCalls: number
  wallClockMs: number
}

export const DEFAULT_BUDGET: Budget = {
  turns: 1,
  inputTokens: 400_000,
  outputTokens: 40_000,
  toolCalls: 60,
  wallClockMs: 300_000,
}

export type ToolSchemaMode = 'eager' | 'lazy'

export interface HarnessConfig {
  model: string
  maxStepsPerTurn: number
  budget: Budget
  compaction: CompactionConfig
  contextMode: ContextMode
  contextBudgetTokens: number
  toolSchemaMode: ToolSchemaMode
  enableSubagent: boolean
  temperature: number
  maxTokens: number
}

export const DEFAULT_CONFIG: HarnessConfig = {
  model: 'unknown',
  maxStepsPerTurn: 24,
  budget: DEFAULT_BUDGET,
  compaction: DEFAULT_COMPACTION,
  contextMode: 'budgeted',
  contextBudgetTokens: 24_000,
  toolSchemaMode: 'eager',
  enableSubagent: false,
  temperature: 0,
  maxTokens: 4_096,
}

export interface RunMetrics {
  reason: StopReason
  steps: number
  toolCalls: number
  usage: Usage
  peakContextTokens: number
  finalContextTokens: number
  contextSeries: number[]
  compactions: number
  /** Steps where the context budget actually dropped messages. */
  contextTrims: number
  /** How many subagents were spawned. */
  subagents: number
  /** Tokens burned inside subagents, accounted separately from the main context. */
  subagentUsage: Usage
  durationMs: number
}

export interface ResumeResult extends RunMetrics {
  /** The turn the process died in, if one was left open. */
  interruptedTurnId?: string
}

export class Harness implements AgentLoop {
  readonly log: SessionLog
  readonly ctx: Context
  readonly sandbox: Sandbox
  readonly config: HarnessConfig
  readonly registry: ToolRegistry

  private readonly provider: LlmProvider
  private readonly compactor: Compactor
  private readonly contextEngine: ContextEngine
  private readonly loadedTools = new Set<string>()
  private readonly onEvent: ((event: SessionEvent) => void) | undefined
  private turnCount = 0
  private currentTurnId = 'turn_0'
  private subagentCount = 0
  private subagentUsage: Usage = EMPTY_USAGE

  constructor(options: AgentCreateOptions) {
    this.onEvent = options.onEvent
    this.log = options.log
    this.ctx = options.ctx
    this.config = { ...DEFAULT_CONFIG, ...options.config }

    this.provider = options.ctx.require('llm', 'add llmPlugin to the composition')
    this.compactor = options.ctx.require('compactor', 'add extractiveCompactorPlugin')
    this.contextEngine = options.ctx.require('contextEngine', 'add defaultContextPlugin')
    this.sandbox = options.ctx
      .require('environment', 'add localEnvironmentPlugin')
      .create(options.workspace)
    this.registry = new ToolRegistry(
      options.ctx.require('tools', 'add builtinToolsPlugin').tools(),
    )

    if (this.config.enableSubagent) {
      this.registry.register(createSubagentTool((prompt) => this.runSubagent(prompt)))
    }
    if (this.config.toolSchemaMode === 'lazy') this.installLoadTool()
  }

  /** Append through one funnel so observers see exactly what was recorded. */
  private append(draft: DraftEvent): SessionEvent {
    const stored = this.log.append(draft)
    this.onEvent?.(stored)
    return stored
  }

  /**
   * Delegate to a child agent with its own context window and its own log.
   *
   * This is the whole reason subagents exist: the child can burn twenty tool
   * calls exploring, and the parent only ever sees the summary. The child gets
   * a *child context* that inherits every service from its parent and overrides
   * exactly one — `tools` — so the read-only restriction is structural rather
   * than a sentence in a prompt.
   */
  protected async runSubagent(prompt: string): Promise<ToolResult> {
    const turnId = this.currentTurnId
    this.subagentCount += 1
    const index = this.subagentCount
    const subagentsRoot = join(this.log.dir, 'subagents')
    mkdirSync(subagentsRoot, { recursive: true })

    const toolNames = ['read', 'glob', 'grep']
    const childHeader: SessionHeader = {
      id: String(index),
      createdAt: Date.now(),
      task: `subagent ${index}`,
      cwd: this.sandbox.root,
      config: { parent: this.log.header.id, prompt: prompt.slice(0, 500) },
      harnessVersion: this.log.header.harnessVersion,
      provider: this.provider.name,
      model: this.config.model,
    }
    const childLog = SessionLog.create(subagentsRoot, childHeader)
    const sessionDir = childLog.dir

    // Inherit every service, override only the tool set.
    const childCtx = this.ctx.scope()
    childCtx.provide('tools', { name: 'readonly', tools: () => createReadOnlyTools() })

    this.append({ type: 'subagent/start', turnId, index, prompt, toolNames, sessionDir })

    let steps = 0
    let toolCalls = 0
    let usage: Usage = EMPTY_USAGE
    let reason: StopReason = { kind: 'error', message: 'subagent did not run' }
    let summary = ''

    try {
      const child = this.ctx.require('loop').create({
        log: childLog,
        ctx: childCtx,
        workspace: this.sandbox.root,
        config: {
          ...this.config,
          enableSubagent: false,
          maxStepsPerTurn: 12,
          toolSchemaMode: 'eager',
        },
      })
      const metrics = await child.run(prompt)
      steps = metrics.steps
      toolCalls = metrics.toolCalls
      usage = metrics.usage
      reason = metrics.reason

      for (const message of deriveConversation(childLog.all()).messages) {
        if (message.role !== 'assistant') continue
        const text = textOf(message).trim()
        if (text.length > 0) summary = text
      }
    } finally {
      this.subagentUsage = addUsage(this.subagentUsage, usage)
      childLog.close()
      await childCtx.dispose()
    }

    this.append({
      type: 'subagent/end',
      turnId,
      index,
      sessionDir,
      steps,
      toolCalls,
      usage,
      reason,
    })

    const ok = reason.kind === 'goal' && summary.length > 0
    const footer =
      `\n\n[subagent ${index}: ${steps} steps, ${toolCalls} tool calls, ` +
      `${usage.inputTokens}+${usage.outputTokens} tokens, stopped=${reason.kind}]`
    return {
      ok,
      content:
        summary.length > 0
          ? summary + footer
          : `subagent produced no summary (stopped=${reason.kind})${footer}`,
    }
  }

  private installLoadTool(): void {
    this.registry.register({
      name: 'load_tool',
      alwaysLoaded: true,
      description:
        'Load the full JSON schema for a tool. Call this once before using a tool whose schema is not yet injected.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Tool name from the tool index.' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      summarize: (input) => `load_tool ${String(input.name ?? '')}`,
      execute: async (input) => {
        const name = String(input.name ?? '')
        const tool = this.registry.get(name)
        if (tool === undefined) {
          return {
            ok: false,
            content: `error: unknown tool \`${name}\`. Available: ${this.registry.names().join(', ')}`,
          }
        }
        this.loadedTools.add(name)
        return {
          ok: true,
          content: JSON.stringify(
            { name, description: tool.description, parameters: tool.inputSchema },
            null,
            2,
          ),
        }
      },
    })
  }

  private ensureSystemPrompt(): string {
    const existing = this.log.all().find((event) => event.type === 'system/message')
    if (existing !== undefined && existing.type === 'system/message') return existing.text
    const prompt = buildSystemPrompt(this.config, this.registry, this.sandbox)
    this.append({ type: 'system/message', text: prompt })
    return prompt
  }

  private checkBudget(usage: Usage, toolCalls: number, startedAt: number): BudgetDim | undefined {
    const budget = this.config.budget
    if (usage.inputTokens > budget.inputTokens) return 'inputTokens'
    if (usage.outputTokens > budget.outputTokens) return 'outputTokens'
    if (toolCalls >= budget.toolCalls) return 'toolCalls'
    if (Date.now() - startedAt > budget.wallClockMs) return 'wallClockMs'
    return undefined
  }

  async run(input: string, signal?: AbortSignal): Promise<RunMetrics> {
    const startedAt = Date.now()
    this.ensureSystemPrompt()
    this.turnCount += 1
    const turnId = `turn_${this.turnCount}`
    this.currentTurnId = turnId
    this.append({ type: 'turn/start', turnId, input })

    let steps = 0
    let toolCalls = 0
    let usage: Usage = EMPTY_USAGE
    let peakContextTokens = 0
    let finalContextTokens = 0
    let compactions = 0
    let contextTrims = 0
    const contextSeries: number[] = []
    let reason: StopReason = { kind: 'goal' }

    try {
      for (;;) {
        if (signal?.aborted === true) {
          reason = { kind: 'cancelled' }
          break
        }
        const exceeded = this.checkBudget(usage, toolCalls, startedAt)
        if (exceeded !== undefined) {
          reason = { kind: 'budget', dim: exceeded }
          break
        }
        if (steps >= this.config.maxStepsPerTurn) {
          reason = { kind: 'no-progress', detail: `hit maxStepsPerTurn=${this.config.maxStepsPerTurn}` }
          break
        }

        const stepId = `step_${steps}`
        steps += 1
        this.append({ type: 'step/start', turnId, stepId })

        const schemas = this.registry.schemasFor(this.config.toolSchemaMode, this.loadedTools)
        const assembled = this.contextEngine.assemble({
          events: this.log.all(),
          tools: schemas,
          mode: this.config.contextMode,
          budgetTokens: this.config.contextBudgetTokens,
        })
        peakContextTokens = Math.max(peakContextTokens, assembled.approxTokens)
        finalContextTokens = assembled.approxTokens
        contextSeries.push(assembled.approxTokens)
        if (assembled.droppedMessages > 0) contextTrims += 1

        this.append({
          type: 'request/header',
          turnId,
          stepId,
          model: this.config.model,
          toolNames: assembled.toolNames,
          injectedToolCount: schemas.length,
          approxPromptTokens: assembled.approxTokens,
          contextDigest: assembled.digest,
        })

        const response = await this.provider.complete({
          model: this.config.model,
          messages: assembled.messages,
          tools: schemas,
          maxTokens: this.config.maxTokens,
          temperature: this.config.temperature,
          ...(signal === undefined ? {} : { signal }),
        })
        usage = addUsage(usage, response.usage)

        this.append({
          type: 'assistant/message',
          turnId,
          stepId,
          text: response.text,
          toolUses: response.toolUses,
          usage: response.usage,
        })

        if (response.toolUses.length === 0) {
          reason = { kind: 'goal' }
          break
        }

        for (const use of response.toolUses) {
          toolCalls += 1
          this.append({
            type: 'tool/call',
            turnId,
            stepId,
            callId: use.id,
            name: use.name,
            input: use.input,
          })
          const toolStarted = Date.now()
          const result = await this.registry.execute(use.name, use.input, {
            sandbox: this.sandbox,
            ...(signal === undefined ? {} : { signal }),
          })
          this.append({
            type: 'tool/result',
            turnId,
            stepId,
            callId: use.id,
            name: use.name,
            ok: result.ok,
            content: result.content,
            durationMs: Date.now() - toolStarted,
          })
        }

        if (this.maybeCompact(assembled.approxTokens)) compactions += 1
      }
    } catch (error) {
      reason =
        error instanceof ScriptedExhaustedError
          ? { kind: 'error', message: error.message }
          : { kind: 'error', message: error instanceof Error ? error.message : String(error) }
    }

    this.append({ type: 'turn/end', turnId, reason })

    return {
      reason,
      steps,
      toolCalls,
      usage,
      peakContextTokens,
      finalContextTokens,
      contextSeries,
      compactions,
      contextTrims,
      subagents: this.subagentCount,
      subagentUsage: this.subagentUsage,
      durationMs: Date.now() - startedAt,
    }
  }

  /**
   * Continue a session whose process died mid-turn.
   *
   * The open turn is closed with an explicit `interrupted` reason rather than
   * being silently stitched back together: the crash is a fact about the run,
   * and the log should say so.
   */
  async resume(options: { note?: string; signal?: AbortSignal } = {}): Promise<ResumeResult> {
    const open = this.log.openTurn()
    if (open !== undefined) {
      this.append({ type: 'turn/end', turnId: open.turnId, reason: { kind: 'interrupted' } })
    }
    const note =
      options.note ??
      'Your previous turn was interrupted before it finished. It is recorded in this session. ' +
        'Continue from where it stopped; do not repeat work you already completed.'
    const metrics = await this.run(note, options.signal)
    return open === undefined ? metrics : { ...metrics, interruptedTurnId: open.turnId }
  }

  pendingRecovery(): { interruptedTurnId?: string; steps: number; toolCalls: number } {
    const open = this.log.openTurn()
    let steps = 0
    let toolCalls = 0
    for (const event of this.log.all()) {
      if (event.type === 'step/start') steps += 1
      if (event.type === 'tool/call') toolCalls += 1
    }
    return {
      ...(open === undefined ? {} : { interruptedTurnId: open.turnId }),
      steps,
      toolCalls,
    }
  }

  private maybeCompact(approxContextTokens: number): boolean {
    // Whether compaction happens at all is the compactor's decision, not the
    // loop's: that is the difference between a seam and a boolean.
    const plan = this.compactor.plan(
      this.log.all(),
      this.config.compaction,
      approxContextTokens,
    )
    if (plan === undefined) return false
    this.append({
      type: 'compaction/mark',
      covers: plan.covers,
      summary: plan.summary,
      approxTokensBefore: plan.approxTokensBefore,
      approxTokensAfter: plan.approxTokensAfter,
    })
    return true
  }
}

/** The default loop, packaged as a plugin-providable service. */
export const harnessLoop: AgentLoopFactory = {
  name: 'harness',
  create: (options: AgentCreateOptions) => new Harness(options),
}

export function buildSystemPrompt(
  config: HarnessConfig,
  registry: ToolRegistry,
  sandbox: Sandbox,
): string {
  const lines: string[] = [
    'You are a coding agent working inside a sandboxed workspace.',
    '',
    `Workspace root: ${sandbox.root}`,
    '',
    'Rules:',
    '- Use the structured tools (read/write/edit/glob/grep) for file work; use bash for builds and tests.',
    "- Never assume a file's contents — read it first.",
    "- After changing code, verify by running the project's tests.",
    '- Keep working until the task is verifiably complete. Do not claim success without evidence.',
    '- If you are stuck, say so plainly instead of guessing.',
  ]

  if (config.toolSchemaMode === 'lazy') {
    lines.push('', 'Tool index (schemas are not loaded yet):')
    for (const tool of registry.all()) {
      if (tool.name === 'load_tool') continue
      lines.push(`- ${tool.name}: ${tool.description.split('.')[0] ?? tool.description}`)
    }
    lines.push('', 'Call `load_tool` with a name to load its schema before the first use.')
  }

  return lines.join('\n')
}

export function summarizeEvent(event: SessionEvent): string {
  switch (event.type) {
    case 'turn/start':
      return `turn/start ${event.turnId}: ${event.input.slice(0, 60)}`
    case 'assistant/message':
      return `assistant/message (${event.toolUses.length} tool calls)`
    case 'tool/result':
      return `tool/result ${event.name} ok=${event.ok}`
    case 'turn/end':
      return `turn/end ${event.turnId}: ${event.reason.kind}`
    default:
      return event.type
  }
}
