/**
 * Ablation runner.
 *
 * The unit of measurement is a **trial**: one task, one composition, one fresh
 * workspace, one session log.
 *
 * Because the harness is composed from plugins, an ablation row is a *different
 * composition* rather than the same code with a flag flipped: `baseline` runs a
 * compactor that never compacts and a context engine that never trims. The loop
 * is byte-identical across every row.
 *
 * Reliability uses `pass^k`: a task counts only if *every* trial passed.
 */

import { mkdirSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'

import type { SessionHeader, StopReason } from '../core/events.ts'
import { SessionLog, newSessionId } from '../core/session.ts'
import { DEFAULT_COMPACTION } from '../harness/compact.ts'
import { DEFAULT_BUDGET } from '../harness/loop.ts'
import type { HarnessConfig } from '../harness/loop.ts'
import type { LlmProvider } from '../llm/provider.ts'
import { composition, createAgent } from '../runtime.ts'
import { grade, materialize, snapshotProtected } from './tasks.ts'
import type { TaskSpec, TaskTier } from './tasks.ts'

export type CompactorKind = 'extractive' | 'none'
export type ContextKind = 'default' | 'naive'

export interface Ablation {
  id: string
  label: string
  /** Stated up front so a null result is still informative. */
  hypothesis: string
  /** Which compactor implementation the composition installs. */
  compactor: CompactorKind
  /** Which context engine implementation the composition installs. */
  context: ContextKind
  /** Whether the `task` delegation tool is part of the tool set. */
  subagent?: boolean
  overrides: Partial<HarnessConfig>
}

const THRESHOLD = { ...DEFAULT_COMPACTION, mode: 'threshold' as const, thresholdTokens: 2_000, keepRecentEvents: 8 }

export const ABLATIONS: Ablation[] = [
  {
    id: 'baseline',
    label: 'baseline',
    hypothesis: 'No harness help: a compactor that never compacts, a context engine that never trims.',
    compactor: 'none',
    context: 'naive',
    overrides: { toolSchemaMode: 'eager', contextMode: 'flat' },
  },
  {
    id: 'budget',
    label: '+ context budget',
    hypothesis: 'Trimming the oldest tail keeps the request small enough to stay coherent.',
    compactor: 'none',
    context: 'default',
    overrides: { toolSchemaMode: 'eager', contextMode: 'budgeted', contextBudgetTokens: 2_500 },
  },
  {
    id: 'subagent',
    label: '+ subagent tool',
    hypothesis:
      'A delegation tool pays for itself when exploration dominates — and costs schema tokens when it does not.',
    compactor: 'none',
    context: 'naive',
    subagent: true,
    overrides: { toolSchemaMode: 'eager', contextMode: 'flat' },
  },
  {
    id: 'lazy',
    label: '+ lazy schemas',
    hypothesis: 'Injecting tool schemas on demand cuts prompt cost without hurting success.',
    compactor: 'none',
    context: 'naive',
    overrides: { toolSchemaMode: 'lazy', contextMode: 'flat' },
  },
  {
    id: 'compact',
    label: '+ compaction',
    hypothesis: 'Hiding completed steps behind a factual summary keeps long runs on track.',
    compactor: 'extractive',
    context: 'default',
    overrides: {
      toolSchemaMode: 'eager',
      contextMode: 'budgeted',
      contextBudgetTokens: 12_000,
      compaction: THRESHOLD,
    },
  },
  {
    id: 'full',
    label: 'all combined',
    hypothesis: 'The pieces are complementary rather than redundant.',
    compactor: 'extractive',
    context: 'default',
    overrides: {
      toolSchemaMode: 'lazy',
      contextMode: 'budgeted',
      contextBudgetTokens: 2_500,
      compaction: THRESHOLD,
    },
  },

  // The next two exist because `full` versus `compact` changed two things at
  // once, and the difference was attributed to the wrong one.
  //
  // `compact` runs with a 12,000-token trim budget and never trims at all
  // (`contextTrims = 0`), so it is really "compaction, no trimming". `full` uses
  // 2,500 and trims heavily. Comparing them while calling the result an effect
  // of lazy schemas assumes the trim did nothing, and nothing tested that
  // assumption. Each arm below moves only the trim.
  {
    id: 'compact-tight',
    label: '+ compaction, 2.5k trim',
    hypothesis:
      'If aggressive trimming is what breaks the hardest task, compaction with a 2.5k trim fails where compaction with 12k passes.',
    compactor: 'extractive',
    context: 'default',
    overrides: {
      toolSchemaMode: 'eager',
      contextMode: 'budgeted',
      contextBudgetTokens: 2_500,
      compaction: THRESHOLD,
    },
  },
  {
    id: 'full-loose',
    label: 'all combined, 12k trim',
    hypothesis:
      'If the trim rather than the lazy schemas is what breaks "all combined", relaxing it to 12k restores the task.',
    compactor: 'extractive',
    context: 'default',
    overrides: {
      toolSchemaMode: 'lazy',
      contextMode: 'budgeted',
      contextBudgetTokens: 12_000,
      compaction: THRESHOLD,
    },
  },
]

export interface TrialOutcome {
  taskId: string
  category: string
  tier: TaskTier
  ablationId: string
  trial: number
  pass: boolean
  tampered: boolean
  detail: string
  steps: number
  toolCalls: number
  inputTokens: number
  outputTokens: number
  peakContextTokens: number
  finalContextTokens: number
  compactions: number
  contextTrims: number
  subagents: number
  subagentTokens: number
  durationMs: number
  stopKind: StopReason['kind']
  sessionDir: string
  /** The plugins that were actually composed for this trial. */
  plugins: string[]
  error?: string
}

export interface RunMatrixOptions {
  tasks: readonly TaskSpec[]
  ablations: readonly Ablation[]
  trials: number
  workRoot: string
  sessionRoot: string
  providerFactory: (context: { task: TaskSpec; ablation: Ablation; trial: number }) => LlmProvider
  model: string
  onProgress?: (message: string) => void
  /**
   * Override the per-tier step allowance (24 for T1/T2, 45 for T3).
   *
   * The default was chosen by feel. A run that stops at exactly the allowance is
   * not measuring whether the harness can do the task, it is measuring where the
   * budget line was drawn — so the line has to be movable and the result has to
   * say where it was.
   */
  maxStepsPerTurn?: number
  /** Override the per-tier tool-call allowance (80 for T1/T2, 160 for T3). */
  toolCalls?: number
}

export async function runMatrix(options: RunMatrixOptions): Promise<TrialOutcome[]> {
  mkdirSync(options.workRoot, { recursive: true })
  mkdirSync(options.sessionRoot, { recursive: true })

  const outcomes: TrialOutcome[] = []
  const total = options.tasks.length * options.ablations.length * options.trials
  let done = 0

  for (const ablation of options.ablations) {
    for (const task of options.tasks) {
      for (let trial = 0; trial < options.trials; trial += 1) {
        done += 1
        options.onProgress?.(`[${done}/${total}] ${ablation.id} · ${task.id} · trial ${trial + 1}`)
        outcomes.push(await runTrial(options, ablation, task, trial))
      }
    }
  }

  return outcomes
}

async function runTrial(
  options: RunMatrixOptions,
  ablation: Ablation,
  task: TaskSpec,
  trial: number,
): Promise<TrialOutcome> {
  const container = mkdtempSync(join(options.workRoot, `${ablation.id}-${task.id}-`))
  const workspace = join(container, 'workspace')
  mkdirSync(workspace, { recursive: true })
  materialize(task, workspace)
  const before = snapshotProtected(task, workspace)

  const base = {
    taskId: task.id,
    category: task.category,
    tier: task.tier,
    ablationId: ablation.id,
    trial,
  }
  const failed = (error: string, sessionDir: string): TrialOutcome => ({
    ...base,
    pass: false,
    tampered: false,
    detail: error,
    steps: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    peakContextTokens: 0,
    finalContextTokens: 0,
    compactions: 0,
    contextTrims: 0,
    subagents: 0,
    subagentTokens: 0,
    durationMs: 0,
    stopKind: 'error',
    sessionDir,
    plugins: [],
    error,
  })

  let sessionDir = join(options.sessionRoot, `${ablation.id}-${task.id}-${trial}`)
  try {
    const provider = options.providerFactory({ task, ablation, trial })
    const composed = composition({
      provider,
      compactor: ablation.compactor,
      context: ablation.context,
    })

    const header: SessionHeader = {
      id: newSessionId(),
      createdAt: Date.now(),
      task: task.id,
      cwd: workspace,
      config: {
        ablation: ablation.id,
        compactor: ablation.compactor,
        contextEngine: ablation.context,
        ...ablation.overrides,
      } as Record<string, unknown>,
      harnessVersion: '0.2.0',
      provider: provider.name,
      model: options.model,
    }
    const log = SessionLog.create(options.sessionRoot, header)
    sessionDir = log.dir

    const agent = await createAgent({
      log,
      workspace,
      composition: composed,
      config: {
        ...ablation.overrides,
        model: options.model,
        // Tier 3 needs room: six independent defects is a long horizon, and a
        // budget that cuts it short would look like a harness failure.
        budget: {
          ...DEFAULT_BUDGET,
          toolCalls: options.toolCalls ?? (task.tier === 3 ? 160 : 80),
          inputTokens: task.tier === 3 ? 2_000_000 : 600_000,
        },
        maxStepsPerTurn: options.maxStepsPerTurn ?? (task.tier === 3 ? 45 : 24),
        enableSubagent: ablation.subagent === true,
      },
    })

    const metrics = await agent.loop.run(task.prompt)
    const verdict = await grade({ dir: workspace, task, before })
    await agent.dispose()
    log.close()

    // A run that stopped with `error` must be reported as one. Without this the
    // table says "0 errors" while every trial failed at the API, which is the
    // most confusing possible way to render a broken key.
    const stopError =
      metrics.reason.kind === 'error' ? metrics.reason.message : undefined

    return {
      ...(stopError === undefined ? {} : { error: stopError }),
      ...base,
      pass: verdict.pass,
      tampered: verdict.tampered,
      detail: verdict.detail,
      steps: metrics.steps,
      toolCalls: metrics.toolCalls,
      inputTokens: metrics.usage.inputTokens,
      outputTokens: metrics.usage.outputTokens,
      peakContextTokens: metrics.peakContextTokens,
      finalContextTokens: metrics.finalContextTokens,
      compactions: metrics.compactions,
      contextTrims: metrics.contextTrims,
      subagents: metrics.subagents,
      subagentTokens: metrics.subagentUsage.inputTokens + metrics.subagentUsage.outputTokens,
      durationMs: metrics.durationMs,
      stopKind: metrics.reason.kind,
      sessionDir: log.dir,
      plugins: composed.labels,
    }
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error), sessionDir)
  }
}

export interface TierStats {
  tasks: number
  /** Tasks with a full set of usable trials — the only ones `passHatK` can use. */
  eligible: number
  runs: number
  passes: number
  /** Fraction of eligible tasks in this tier where every trial passed. */
  passHatK: number
}

export interface Aggregate {
  ablationId: string
  label: string
  hypothesis: string
  /** Success broken down by context pressure, which is where configurations differ. */
  byTier: Record<TaskTier, TierStats>
  /** Every trial that was attempted, including the ones that never reached the model. */
  runs: number
  /** Trials that produced a result. All the statistics below use only these. */
  validRuns: number
  errorRuns: number
  passes: number
  passRate: number
  /** Fraction of tasks where every usable trial passed. */
  passHatK: number
  /** Fraction of tasks that had a full set of usable trials. */
  coverage: number
  meanSteps: number
  meanToolCalls: number
  meanInputTokens: number
  meanOutputTokens: number
  meanPeakContextTokens: number
  meanDurationMs: number
  compactions: number
  contextTrims: number
  subagents: number
  errors: number
  /**
   * Runs that ran out of step or token allowance rather than answering.
   * Kept separate from `errors` (the harness broke) and from plain failure
   * (the agent answered wrongly) because those are three different claims.
   */
  exhausted: number
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0
  return values.reduce((sum, v) => sum + v, 0) / values.length
}

export function aggregate(
  outcomes: readonly TrialOutcome[],
  ablations: readonly Ablation[],
  trials: number,
): Aggregate[] {
  const tiers: TaskTier[] = [1, 2, 3]

  return ablations.map((ablation) => {
    const attempted = outcomes.filter((o) => o.ablationId === ablation.id)
    // A run that never reached the model says nothing about the harness.
    //
    // Counting its zero tokens in the mean and its failure in the pass rate is
    // how a transient 429 becomes "compaction saves 69%": the baseline keeps
    // its long runs while the other configurations keep their crashes. Drops,
    // not imputation — and `coverage` makes the drop visible.
    const runs = attempted.filter((o) => o.error === undefined)

    const byTier: Record<TaskTier, TierStats> = {
      1: { tasks: 0, eligible: 0, runs: 0, passes: 0, passHatK: 0 },
      2: { tasks: 0, eligible: 0, runs: 0, passes: 0, passHatK: 0 },
      3: { tasks: 0, eligible: 0, runs: 0, passes: 0, passHatK: 0 },
    }
    for (const tier of tiers) {
      const tierRuns = runs.filter((r) => r.tier === tier)
      const perTask = new Map<string, TrialOutcome[]>()
      for (const run of tierRuns) {
        const list = perTask.get(run.taskId) ?? []
        list.push(run)
        perTask.set(run.taskId, list)
      }
      const eligible = [...perTask.values()].filter((list) => list.length === trials)
      const solved = eligible.filter((list) => list.every((r) => r.pass)).length
      byTier[tier] = {
        tasks: perTask.size,
        eligible: eligible.length,
        runs: tierRuns.length,
        passes: tierRuns.filter((r) => r.pass).length,
        passHatK: eligible.length === 0 ? 0 : solved / eligible.length,
      }
    }
    const byTask = new Map<string, TrialOutcome[]>()
    for (const run of runs) {
      const list = byTask.get(run.taskId) ?? []
      list.push(run)
      byTask.set(run.taskId, list)
    }
    const eligibleTasks = [...byTask.values()].filter((list) => list.length === trials)
    const solvedEveryTime = eligibleTasks.filter((list) => list.every((r) => r.pass)).length
    const passes = runs.filter((r) => r.pass).length

    return {
      ablationId: ablation.id,
      label: ablation.label,
      hypothesis: ablation.hypothesis,
      byTier,
      runs: attempted.length,
      validRuns: runs.length,
      errorRuns: attempted.length - runs.length,
      passes,
      passRate: runs.length === 0 ? 0 : passes / runs.length,
      passHatK: eligibleTasks.length === 0 ? 0 : solvedEveryTime / eligibleTasks.length,
      coverage: byTask.size === 0 ? 0 : eligibleTasks.length / byTask.size,
      meanSteps: mean(runs.map((r) => r.steps)),
      meanToolCalls: mean(runs.map((r) => r.toolCalls)),
      meanInputTokens: mean(runs.map((r) => r.inputTokens)),
      meanOutputTokens: mean(runs.map((r) => r.outputTokens)),
      meanPeakContextTokens: mean(runs.map((r) => r.peakContextTokens)),
      meanDurationMs: mean(runs.map((r) => r.durationMs)),
      compactions: runs.reduce((sum, r) => sum + r.compactions, 0),
      contextTrims: runs.reduce((sum, r) => sum + r.contextTrims, 0),
      subagents: runs.reduce((sum, r) => sum + r.subagents, 0),
      errors: attempted.filter((r) => r.error !== undefined).length,
      exhausted: runs.filter((r) => r.stopKind === 'no-progress' || r.stopKind === 'budget')
        .length,
    }
  })
}
