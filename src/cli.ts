#!/usr/bin/env node
/**
 * CLI.
 *
 * Four commands, each doing one thing:
 *   smoke     — offline end-to-end proof that the machinery works (no API key)
 *   eval      — the ablation matrix against a real model
 *   replay    — re-derive a session from its log
 *   sessions  — list recorded runs
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { readFileSync as readJson } from 'node:fs'

import { deriveConversation } from './core/derive.ts'
import type { SessionEvent } from './core/events.ts'
import { SessionLog, readHeader } from './core/session.ts'
import { deriveMessages } from './core/derive.ts'
import type { Aggregate, TrialOutcome } from './eval/runner.ts'
import { ABLATIONS, aggregate, runMatrix } from './eval/runner.ts'
import { renderChartSvg, renderMarkdown } from './eval/report.ts'
import { TASKS, taskById } from './eval/tasks.ts'
import { compareConfigs, compositionCheck, factorRows, wilson } from './eval/stats.ts'
import { loadDotEnv } from './env.ts'
import { composition, createAgent } from './runtime.ts'
import { RoutedScriptedProvider, ScriptedProvider, modelFromEnv, providerFromEnv } from './llm/provider.ts'
import type { ScriptedTurn } from './llm/provider.ts'

// Loaded before DATA_ROOT is computed, so `.env` can also point WHET_DATA at a
// different volume. Existing environment variables always win — see env.ts.
const dotenv = loadDotEnv()
const DATA_ROOT = resolve(process.env.WHET_DATA ?? join(process.cwd(), 'runs'))

function log(message: string): void {
  process.stdout.write(`${message}\n`)
}

interface Flags {
  command: string
  positional: string[]
  flags: Map<string, string | true>
}

function parseArgs(argv: readonly string[]): Flags {
  const positional: string[] = []
  const flags = new Map<string, string | true>()
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(key, next)
        i += 1
      } else {
        flags.set(key, true)
      }
    } else {
      positional.push(arg)
    }
  }
  return { command: positional[0] ?? 'help', positional: positional.slice(1), flags }
}

function flagString(flags: Flags, key: string): string | undefined {
  const value = flags.flags.get(key)
  return typeof value === 'string' ? value : undefined
}

function flagNumber(flags: Flags, key: string, fallback: number): number {
  const raw = flagString(flags, key)
  if (raw === undefined) return fallback
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

/* ------------------------------------------------------------------ smoke -- */

/** A fixed plan for `bugfix-add`: observe, read, patch, verify. */
const SMOKE_PLAN: ScriptedTurn[] = [
  { kind: 'tools', toolUses: [{ name: 'bash', input: { command: 'node --test 2>&1 || true' } }] },
  { kind: 'tools', toolUses: [{ name: 'read', input: { path: 'math.js' } }] },
  {
    kind: 'tools',
    toolUses: [{ name: 'edit', input: { path: 'math.js', old: 'a - b', new: 'a + b' } }],
  },
  { kind: 'tools', toolUses: [{ name: 'bash', input: { command: 'node --test' } }] },
  { kind: 'text', text: 'The defect was a wrong operator in add(); node --test now passes.' },
]

async function commandSmoke(): Promise<number> {
  const task = taskById('bugfix-add')
  log('whetstone smoke — offline, deterministic, no API key required')
  log(`task: ${task.id} (${task.category})`)
  log('')

  const outcomes = await runMatrix({
    tasks: [task],
    ablations: [ABLATIONS[0]!],
    trials: 1,
    workRoot: join(DATA_ROOT, 'work'),
    sessionRoot: join(DATA_ROOT, 'sessions'),
    model: 'scripted-1',
    providerFactory: () => new ScriptedProvider(SMOKE_PLAN),
    onProgress: (message) => log(message),
  })

  const outcome = outcomes[0]
  if (outcome === undefined) {
    log('smoke failed: no outcome recorded')
    return 1
  }

  log('')
  log(`  steps        ${outcome.steps}`)
  log(`  tool calls   ${outcome.toolCalls}`)
  log(`  stop reason  ${outcome.stopKind}`)
  log(`  verdict      ${outcome.pass ? 'PASS' : 'FAIL'} — ${outcome.detail.split('\n')[0]}`)
  log(`  session      ${outcome.sessionDir}`)
  log('')
  log('The agent observed a failure, read the source, applied a patch, and verified it.')

  if (!outcome.pass) return 1
  log('')
  log(`Next: whet replay ${outcome.sessionDir}`)
  return 0
}

/* ------------------------------------------------------------------- eval -- */

async function commandEval(flags: Flags): Promise<number> {
  const trials = flagNumber(flags, 'trials', 3)
  const taskFilter = flagString(flags, 'task')
  const configFilter = flagString(flags, 'config')
  const model = flagString(flags, 'model') ?? modelFromEnv()
  // Results are keyed by model: merging two models into one trials.json would
  // silently average a strong model with a weak one and destroy the comparison.
  const modelSlug = model.replace(/[^a-zA-Z0-9.-]/g, '_')
  const outDir = resolve(flagString(flags, 'out') ?? join(DATA_ROOT, 'results', modelSlug))

  const maxStepsRaw = flagString(flags, 'max-steps')
  const maxSteps = maxStepsRaw === undefined ? undefined : Number(maxStepsRaw)
  if (maxSteps !== undefined && (!Number.isInteger(maxSteps) || maxSteps <= 0)) {
    log(`--max-steps must be a positive integer, got '${maxStepsRaw}'`)
    return 1
  }
  const toolCallsRaw = flagString(flags, 'max-tool-calls')
  const maxToolCalls = toolCallsRaw === undefined ? undefined : Number(toolCallsRaw)
  if (maxToolCalls !== undefined && (!Number.isInteger(maxToolCalls) || maxToolCalls <= 0)) {
    log(`--max-tool-calls must be a positive integer, got '${toolCallsRaw}'`)
    return 1
  }

  const includeHard = flags.flags.has('all-tasks')
  const tasks =
    taskFilter === undefined
      ? TASKS.filter((task) => includeHard || task.excludeByDefault !== true)
      : [taskById(taskFilter)]
  const ablations =
    configFilter === undefined ? ABLATIONS : ABLATIONS.filter((a) => a.id === configFilter)
  if (ablations.length === 0) {
    log(`unknown config. available: ${ABLATIONS.map((a) => a.id).join(', ')}`)
    return 1
  }

  const harnessVersion = readPackageVersion()
  const commit = gitCommit()

  // `--provider scripted` runs the whole matrix offline: same runner, same
  // grading, same statistics, no spend. It exists to prove the plumbing before
  // a paid sweep and to let a reviewer reproduce the pipeline without a key.
  // Its numbers are synthetic and must never be quoted as results.
  const providerName = flagString(flags, 'provider') ?? 'openai'
  const scripted = providerName === 'scripted'
  if (providerName !== 'openai' && !scripted) {
    log(`unknown provider '${providerName}'. supported: openai (default), scripted`)
    return 1
  }
  const modelName = scripted ? 'scripted-1' : model
  if (scripted) {
    log('!! --provider scripted: synthetic responses, for plumbing only, never for numbers')
  }

  let provider
  try {
    provider = providerFromEnv()
  } catch (error) {
    if (!scripted) {
      log((error as Error).message)
      // The key can come from two places, and "set HARNESS_API_KEY" does not say
      // where either of them is. Name both, absolutely.
      log(`looked for a key in the environment and in ${join(process.cwd(), '.env')}`)
      return 1
    }
    provider = new ScriptedProvider([{ kind: 'text', text: '(scripted)' }])
  }

  log(`whetstone eval — ${tasks.length} tasks × ${ablations.length} configs × ${trials} trials`)
  log(`harness ${harnessVersion ?? '?'}@${commit ?? '?'}`)
  log(`model: ${modelName}`)
  if (maxSteps !== undefined || maxToolCalls !== undefined) {
    log(
      `budget override: max-steps=${maxSteps ?? 'tier default'} ` +
        `max-tool-calls=${maxToolCalls ?? 'tier default'}`,
    )
  }
  log(`out:   ${outDir}`)
  log('')

  const started = Date.now()
  const outcomes = await runMatrix({
    tasks,
    ablations,
    trials,
    workRoot: join(DATA_ROOT, 'work'),
    sessionRoot: join(DATA_ROOT, 'sessions'),
    model: modelName,
    ...(maxSteps === undefined ? {} : { maxStepsPerTurn: maxSteps }),
    ...(maxToolCalls === undefined ? {} : { toolCalls: maxToolCalls }),
    providerFactory: () =>
      scripted
        ? new ScriptedProvider([{ kind: 'text', text: '(scripted)' }])
        : providerFromEnv({ model }),
    onProgress: (message) => log(message),
  })
  void provider

  mkdirSync(outDir, { recursive: true })
  const trialsPath = join(outDir, 'trials.json')

  // `--append` folds this batch into an existing trials.json, replacing only the
  // (config, task, trial) cells that were just re-run. Re-running one broken
  // configuration should not cost a full 180-run sweep.
  let recorded = outcomes
  if (flags.flags.has('append') && existsSync(trialsPath)) {
    const previous = JSON.parse(readFileSync(trialsPath, 'utf8')) as TrialOutcome[]
    const byCell = new Map(previous.map((o) => [`${o.ablationId}|${o.taskId}|${o.trial}`, o]))
    for (const outcome of outcomes) {
      byCell.set(`${outcome.ablationId}|${outcome.taskId}|${outcome.trial}`, outcome)
    }
    recorded = [...byCell.values()]
    log('')
    log(`merged into ${previous.length} existing trials → ${recorded.length} total`)
  }

  const aggregates = aggregate(recorded, ABLATIONS, trials)
  const stats = buildStats(recorded, aggregates, trials)

  const meta = {
    model: modelName,
    trials,
    tasks: new Set(recorded.map((o) => o.taskId)).size,
    provider: 'openai-compatible',
    generatedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
    harnessVersion,
    commit,
    ...(maxSteps === undefined ? {} : { maxSteps }),
  }

  writeFileSync(trialsPath, `${JSON.stringify(recorded, null, 2)}\n`, 'utf8')
  writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(aggregates, null, 2)}\n`, 'utf8')
  writeFileSync(join(outDir, 'report.md'), renderMarkdown(aggregates, recorded, meta), 'utf8')
  writeFileSync(join(outDir, 'chart.svg'), renderChartSvg(aggregates), 'utf8')
  writeFileSync(join(outDir, 'stats.json'), `${JSON.stringify(stats, null, 2)}\n`, 'utf8')

  log('')
  log(renderSuccessTable(aggregates, trials))
  log('')
  log(renderStats(stats))
  log('')
  log(`wrote ${join(outDir, 'report.md')}`)
  log(`wrote ${join(outDir, 'chart.svg')}`)
  log(`wrote ${join(outDir, 'stats.json')}`)
  log(`elapsed ${((Date.now() - started) / 1000).toFixed(0)}s`)
  return 0
}

function renderSuccessTable(aggregates: readonly Aggregate[], trials: number): string {
  const width = Math.max(18, ...aggregates.map((a) => a.label.length)) + 2
  const rows = aggregates.map(
    (a) =>
      `  ${a.label.padEnd(width)} pass^${trials}: ${(a.passHatK * 100).toFixed(0).padStart(3)}%` +
      `   trials: ${String(a.passes).padStart(2)}/${String(a.validRuns).padEnd(2)}` +
      (a.errorRuns === 0 ? '' : ` (+${a.errorRuns} dropped)`) +
      `   peak ctx: ${Math.round(a.meanPeakContextTokens).toLocaleString().padStart(6)}` +
      `   tools/run: ${a.meanToolCalls.toFixed(1)}`,
  )
  return ['success', ...rows].join('\n')
}

/* -------------------------------------------------------------- statistics -- */

interface StatsReport {
  trials: number
  runs: number
  usable: number
  errors: number
  success: {
    config: string
    label: string
    passRate: number
    wilsonLo: number
    wilsonHi: number
    passHatK: number
    coverage: number
    validRuns: number
    errorRuns: number
  }[]
  pairedVsBaseline: {
    config: string
    label: string
    n: number
    mcnemar: { b: number; c: number; p: number; test: string }
    fisher: number
    tokenDifference: { mean: number; lo: number; hi: number }
    mde: number
  }[]
  factors: ReturnType<typeof factorRows>
  composition: ReturnType<typeof compositionCheck>
}

function buildStats(
  outcomes: readonly TrialOutcome[],
  aggregates: readonly Aggregate[],
  trials: number,
): StatsReport {
  // Configuration minus baseline, so a positive delta reads as "more expensive",
  // which is the direction every claim in the write-up is stated in.
  const paired = ABLATIONS.filter((ablation) => ablation.id !== 'baseline').map((ablation) => {
    const comparison = compareConfigs(outcomes, ablation.id, 'baseline')
    if (comparison === undefined) return undefined
    return { config: ablation.id, label: ablation.label, ...comparison }
  })

  return {
    trials,
    runs: outcomes.length,
    usable: outcomes.filter((outcome) => outcome.error === undefined).length,
    errors: outcomes.filter((outcome) => outcome.error !== undefined).length,
    success: aggregates.map((row) => {
      const interval = wilson(row.passes, row.validRuns)
      return {
        config: row.ablationId,
        label: row.label,
        passRate: interval.p,
        wilsonLo: interval.lo,
        wilsonHi: interval.hi,
        passHatK: row.passHatK,
        coverage: row.coverage,
        validRuns: row.validRuns,
        errorRuns: row.errorRuns,
      }
    }),
    pairedVsBaseline: paired.filter((value): value is NonNullable<typeof value> => value !== undefined),
    factors: factorRows(aggregates),
    composition: compositionCheck(aggregates),
  }
}

function signed(value: number): string {
  // `Math.round(-0.4)` is `-0`, and `(-0).toLocaleString()` prints "-0", which
  // reads like a real decrease of zero. Normalise it before formatting.
  const rounded = Math.round(value)
  const magnitude = Math.abs(Object.is(rounded, -0) ? 0 : rounded).toLocaleString()
  return rounded < 0 ? `-${magnitude}` : `+${magnitude}`
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`
}

function pValue(value: number): string {
  return value < 0.001 ? '<0.001' : value.toFixed(3)
}

function renderStats(stats: StatsReport): string {
  const lines: string[] = []
  // Labels grew past the hard-coded column width when the trim arms were added.
  const width =
    Math.max(
      18,
      ...stats.success.map((row) => row.label.length),
      ...stats.pairedVsBaseline.map((row) => row.label.length),
      ...stats.factors.map((row) => row.label.length),
    ) + 2
  lines.push(
    `statistics — Wilson 95% CI on success; cost and success paired by task × trial ` +
      `(${stats.usable}/${stats.runs} usable, ${stats.errors} dropped as infrastructure errors)`,
  )
  lines.push('')
  lines.push('  success')
  lines.push('    config            pass%     95% CI            coverage')
  for (const row of stats.success) {
    lines.push(
      `    ${row.label.padEnd(width)}${percent(row.passRate).padStart(6)}   ` +
        `[${percent(row.wilsonLo)}, ${percent(row.wilsonHi)}]`.padEnd(18) +
        `  ${percent(row.coverage)}`,
    )
  }
  lines.push('')
  lines.push('  cost vs baseline (paired by task × trial; positive = more expensive)')
  lines.push('    config             Δ tokens   95% CI                   p(Fisher)   MDE     n')
  for (const row of stats.pairedVsBaseline) {
    const diff = row.tokenDifference
    lines.push(
      `    ${row.label.padEnd(width)}${signed(diff.mean).padStart(9)}   ` +
        `[${signed(diff.lo)}, ${signed(diff.hi)}]`.padEnd(24) +
        `  ${pValue(row.fisher).padStart(10)}` +
        `  ${(Number.isNaN(row.mde) ? '—' : Math.round(row.mde).toLocaleString()).padStart(6)}  ${row.n}`,
    )
  }
  lines.push('')
  lines.push('  factors (input tokens ≈ steps × tokens per step)')
  lines.push('    config              tokens   steps   tok/step')
  for (const row of stats.factors) {
    // A configuration with no usable run has no factors to report. Printing 0
    // would look like a measurement.
    if (row.meanSteps === 0) {
      lines.push(`    ${row.label.padEnd(width)}${'—'.padStart(7)}  (no usable runs)`)
      continue
    }
    lines.push(
      `    ${row.label.padEnd(width)}${Math.round(row.meanTokens).toLocaleString().padStart(7)}` +
        `  ${row.meanSteps.toFixed(2).padStart(6)}` +
        `  ${Math.round(row.tokensPerStep).toLocaleString().padStart(8)}`,
    )
  }
  if (stats.composition !== undefined) {
    const composition = stats.composition
    lines.push('')
    lines.push('  composition')
    lines.push(
      `    additive prediction   ${Math.round(composition.additive).toLocaleString().padStart(7)}   (the parts summed)`,
    )
    lines.push(
      `    multiplicative        ${Math.round(composition.multiplicative).toLocaleString().padStart(7)}   (steps × tokens per step)`,
    )
    lines.push(`    measured              ${Math.round(composition.actual).toLocaleString().padStart(7)}`)
    lines.push(
      `    residual vs additive  ${signed(composition.additiveResidual).padStart(7)}   ` +
        (composition.additiveResidual > 0
          ? 'sub-additive: the parts compose better than the sum'
          : 'super-additive: worse than the sum'),
    )
    lines.push(
      `    multiplicative error  ${percent(composition.multiplicativeError).padStart(7)}   of the measured combination`,
    )
  }
  lines.push('')
  lines.push(
    '  MDE = smallest difference this many pairs could detect at 80% power. ' +
      'An effect below it is not "no effect", it is "not measurable with this design".',
  )
  return lines.join('\n')
}

/* ----------------------------------------------------------------- replay -- */

function formatEvent(event: SessionEvent): string {
  const seq = String(event.seq).padStart(3, ' ')
  switch (event.type) {
    case 'session/start':
      return `${seq} session/start  model=${event.model} task=${event.task}`
    case 'system/message':
      return `${seq} system/message (${event.text.length} chars)`
    case 'turn/start':
      return `${seq} turn/start     ${event.turnId}: ${event.input.slice(0, 70)}`
    case 'step/start':
      return `${seq} step/start     ${event.stepId}`
    case 'request/header':
      return `${seq} request/header ${event.injectedToolCount} tools, ~${event.approxPromptTokens} tok, digest ${event.contextDigest}`
    case 'assistant/message': {
      const calls = event.toolUses.map((u) => u.name).join(', ')
      return `${seq} assistant      ${event.toolUses.length === 0 ? `"${event.text.slice(0, 60)}"` : `calls: ${calls}`}`
    }
    case 'tool/call':
      return `${seq} tool/call      ${event.name}(${JSON.stringify(event.input).slice(0, 60)})`
    case 'tool/result':
      return `${seq} tool/result    ${event.name} ok=${event.ok} ${event.durationMs}ms`
    case 'compaction/mark':
      return `${seq} compaction     covers #${event.covers[0]}-#${event.covers[1]} (~${event.approxTokensBefore} → ~${event.approxTokensAfter} tok)`
    case 'turn/end':
      return `${seq} turn/end       ${event.reason.kind}${event.reason.kind === 'budget' ? `:${event.reason.dim}` : ''}`
    default:
      return `${seq} ${(event as SessionEvent).type}`
  }
}

function commandReplay(positional: readonly string[]): number {
  const target = positional[0]
  if (target === undefined) {
    log('usage: whet replay <session-dir>')
    return 1
  }
  const dir = resolve(target)
  if (!existsSync(join(dir, 'events.jsonl'))) {
    log(`not a session directory: ${dir}`)
    return 1
  }

  const header = readHeader(dir)
  const { log: session, recoveredBytes } = SessionLog.open(dir)
  log(`session ${header.id}`)
  log(`task    ${header.task}`)
  log(`model   ${header.model}`)
  log(`events  ${session.all().length}${recoveredBytes > 0 ? ` (recovered ${recoveredBytes}B from a torn tail)` : ''}`)
  log('')
  for (const event of session.all()) log(formatEvent(event))
  session.close()

  const { messages } = deriveConversation(session.all())
  log('')
  log(`projection: ${messages.length} messages`)
  log(`  roles: ${messages.map((m) => m.role).join(' ')}`)
  const last = messages[messages.length - 1]
  if (last !== undefined) {
    const text = last.blocks
      .map((b) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? b.content : b.type))
      .join(' ')
    log(`  last: ${text.slice(0, 200)}`)
  }
  return 0
}

/* ----------------------------------------------------------------- resume -- */

async function commandResume(positional: readonly string[]): Promise<number> {
  const target = positional[0]
  if (target === undefined) {
    log('usage: whet resume <session-dir>')
    return 1
  }
  const dir = resolve(target)
  if (!existsSync(join(dir, 'events.jsonl'))) {
    log(`not a session directory: ${dir}`)
    return 1
  }

  const header = readHeader(dir)
  if (!existsSync(header.cwd)) {
    log(`the recorded workspace no longer exists: ${header.cwd}`)
    return 1
  }

  const { log: session, recoveredBytes } = SessionLog.open(dir)
  const provider = providerFromEnv()
  const agent = await createAgent({
    log: session,
    workspace: header.cwd,
    composition: composition({ provider }),
    config: { model: header.model },
    onEvent: (event) => log(`  ${formatEvent(event)}`),
  })

  const recovery = agent.loop.pendingRecovery()
  log(`resuming ${header.id}`)
  log(`workspace ${header.cwd}`)
  log(
    recovery.interruptedTurnId === undefined
      ? 'no interrupted turn found; starting a continuation turn'
      : `interrupted turn ${recovery.interruptedTurnId} · ${recovery.steps} steps, ${recovery.toolCalls} tool calls already recorded`,
  )
  if (recoveredBytes > 0) log(`recovered ${recoveredBytes}B from a torn tail`)
  log('')

  const metrics = await agent.loop.resume()
  log('')
  log(
    metrics.interruptedTurnId === undefined
      ? `continued: ${metrics.reason.kind} · ${metrics.steps} steps`
      : `closed ${metrics.interruptedTurnId} as interrupted, then ${metrics.reason.kind} in ${metrics.steps} steps`,
  )
  log(`session: ${dir}`)
  return 0
}

/* --------------------------------------------------------------- sessions -- */

function commandSessions(): number {
  const dirs = SessionLog.list(join(DATA_ROOT, 'sessions'))
  if (dirs.length === 0) {
    log(`no sessions under ${join(DATA_ROOT, 'sessions')}`)
    return 0
  }
  for (const dir of dirs) {
    const header = readHeader(dir)
    log(`${header.id}  ${header.task.padEnd(18)} ${header.model}  ${dir}`)
  }
  return 0
}

function readPackageVersion(): string | undefined {
  try {
    const raw = readJson(join(import.meta.dirname, '..', 'package.json'), 'utf8')
    return (JSON.parse(raw) as { version?: string }).version
  } catch {
    return undefined
  }
}

function gitCommit(): string | undefined {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: join(import.meta.dirname, '..'),
      encoding: 'utf8',
    }).trim()
  } catch {
    return undefined
  }
}

/* --------------------------------------------------------- subagent demo -- */

const DEMO_LINES = 400

function demoWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'whet-subdemo-'))
  const body = Array.from({ length: DEMO_LINES }, (_, i) => `line ${i}: ${'x'.repeat(60)}`).join('\n')
  writeFileSync(join(dir, 'big.txt'), `${body}\n`)
  return dir
}

/** Ten reads plus a verdict: the shape of a context-heavy investigation. */
function investigationPlan(verdict: string): ScriptedTurn[] {
  const plan: ScriptedTurn[] = Array.from({ length: 10 }, () => ({
    kind: 'tools' as const,
    toolUses: [{ name: 'read', input: { path: 'big.txt' } }],
  }))
  plan.push({ kind: 'text', text: verdict })
  return plan
}

async function measureInline(): Promise<{ peak: number; parentTokens: number; childTokens: number; steps: number; subagents: number; verdict: string }> {
  const workspace = demoWorkspace()
  const log = SessionLog.create(join(workspace, 'sessions'), {
    id: 'inline', createdAt: Date.now(), task: 'inline', cwd: workspace,
    config: {}, harnessVersion: '0.2.0', provider: 'scripted', model: 'scripted-1',
  })
  const agent = await createAgent({
    log, workspace,
    composition: composition({
      provider: new RoutedScriptedProvider([
        { match: 'INLINE', plan: investigationPlan('It has 400 lines.') },
      ]),
    }),
    config: { model: 'scripted-1', maxStepsPerTurn: 30 },
  })
  const metrics = await agent.loop.run('INLINE: read big.txt and report its line count')
  await agent.dispose()
  return {
    peak: metrics.peakContextTokens,
    parentTokens: metrics.usage.inputTokens,
    childTokens: 0,
    steps: metrics.steps,
    subagents: 0,
    verdict: 'It has 400 lines.',
  }
}

async function measureDelegated(): Promise<{ peak: number; parentTokens: number; childTokens: number; steps: number; subagents: number; verdict: string }> {
  const workspace = demoWorkspace()
  const log = SessionLog.create(join(workspace, 'sessions'), {
    id: 'delegated', createdAt: Date.now(), task: 'delegated', cwd: workspace,
    config: {}, harnessVersion: '0.2.0', provider: 'scripted', model: 'scripted-1',
  })
  const agent = await createAgent({
    log, workspace,
    composition: composition({
      provider: new RoutedScriptedProvider([
        {
          match: 'PARENT',
          plan: [
            { kind: 'tools', toolUses: [{ name: 'task', input: { prompt: 'CHILD: count the lines in big.txt' } }] },
            { kind: 'text', text: 'The subagent reported the line count.' },
          ],
        },
        { match: 'CHILD', plan: investigationPlan('It has 400 lines.') },
      ]),
    }),
    config: { model: 'scripted-1', maxStepsPerTurn: 30, enableSubagent: true },
  })
  const metrics = await agent.loop.run('PARENT: delegate the line count')
  await agent.dispose()
  return {
    peak: metrics.peakContextTokens,
    parentTokens: metrics.usage.inputTokens,
    childTokens: metrics.subagentUsage.inputTokens + metrics.subagentUsage.outputTokens,
    steps: metrics.steps,
    subagents: metrics.subagents,
    verdict: 'It has 400 lines.',
  }
}

async function commandSubagentDemo(): Promise<number> {
  log('whetstone subagent demo — offline, deterministic, no API key required')
  log('')
  log('  A: one agent reads a 400-line file ten times')
  log('  B: the same work, delegated to a subagent')
  log('')

  const inline = await measureInline()
  const delegated = await measureDelegated()

  const row = (label: string, a: string, b: string): string =>
    `  ${label.padEnd(24)} ${a.padStart(10)} ${b.padStart(12)}`

  log(row('metric', 'inline', 'delegated'))
  log(row('──────', '──────', '─────────'))
  log(row('parent peak context', inline.peak.toLocaleString(), delegated.peak.toLocaleString()))
  log(row('parent input tokens', inline.parentTokens.toLocaleString(), delegated.parentTokens.toLocaleString()))
  log(row('child tokens', '—', delegated.childTokens.toLocaleString()))
  log(row('parent steps', String(inline.steps), String(delegated.steps)))
  log(row('subagents', '—', String(delegated.subagents)))
  log('')
  const ratio = inline.peak / Math.max(1, delegated.peak)
  log(`  the parent context stayed ${ratio.toFixed(1)}× smaller —`)
  log('  the work did not disappear, it moved off the main context.')
  log('')
  log('  That is the whole argument for subagents: not parallelism, but')
  log('  keeping the orchestrating context flat so a long task can continue.')
  return 0
}

/* ---------------------------------------------------------------- plugins -- */

const STUB_PROVIDER = {
  name: 'stub',
  complete: async () => ({
    text: '',
    toolUses: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    finishReason: 'stop',
  }),
}

function commandPlugins(): number {
  log('six seams, six plugins — every composition below runs the same loop:')
  log('')
  for (const ablation of ABLATIONS) {
    const composed = composition({
      provider: STUB_PROVIDER,
      compactor: ablation.compactor,
      context: ablation.context,
    })
    log(`  ${ablation.id}  (${ablation.label})`)
    for (const label of composed.labels) log(`    ├─ ${label}`)
    // `enableSubagent` is a tool-set toggle rather than a plugin; say so rather
    // than letting the tree imply the composition is identical to baseline.
    if (ablation.subagent === true) log('    └─ config: enableSubagent=true (adds the `task` tool)')
    log('')
  }
  log('swapping `compaction/none` for `compaction/extractive` is an implementation')
  log('replacement, not a boolean: the loop cannot tell which one it was given.')
  return 0
}

/* ------------------------------------------------------------------ tasks -- */

function commandTasks(): number {
  log(`${TASKS.length} tasks:`)
  for (const task of TASKS) {
    const guarded = task.protectedFiles.join(', ')
    log(`  ${task.id.padEnd(18)} ${task.category.padEnd(8)} protected: ${guarded}`)
  }
  return 0
}

/* ------------------------------------------------------------------- run --- */

async function commandRun(flags: Flags): Promise<number> {
  const taskId = flagString(flags, 'task')
  if (taskId === undefined) {
    log('usage: whet run --task <id> [--die-after N]')
    log(`available: ${TASKS.map((t) => t.id).join(', ')}`)
    return 1
  }
  const task = taskById(taskId)
  const workRoot = join(DATA_ROOT, 'work')
  mkdirSync(workRoot, { recursive: true })
  const workspace = join(workRoot, `run-${task.id}-${Date.now()}`)
  const { materialize } = await import('./eval/tasks.ts')
  materialize(task, workspace)
  const sessionRoot = join(DATA_ROOT, 'sessions')
  mkdirSync(sessionRoot, { recursive: true })

  const provider = providerFromEnv()
  const model = modelFromEnv()
  const session = SessionLog.create(sessionRoot, {
    id: `run-${Date.now()}`,
    createdAt: Date.now(),
    task: task.id,
    cwd: workspace,
    config: {},
    harnessVersion: '0.1.0',
    provider: provider.name,
    model,
  })

  const dieAfter = flagNumber(flags, 'die-after', 0)
  let seen = 0

  const agent = await createAgent({
    log: session,
    workspace,
    composition: composition({ provider, environmentTimeoutMs: 60_000 }),
    config: { model },
    onEvent: (event) => {
      log(`  ${formatEvent(event)}`)
      seen += 1
      if (dieAfter > 0 && seen >= dieAfter) {
        log('')
        log(`[simulated kill after ${seen} events: no turn/end is written]`)
        log(`resume with: whet resume ${session.dir}`)
        process.exit(137)
      }
    },
  })

  log(`workspace: ${workspace}`)
  log(`prompt:    ${task.prompt}`)
  log('')
  const metrics = await agent.loop.run(task.prompt)
  log('')
  log(`stopped: ${metrics.reason.kind} · ${metrics.steps} steps · ${metrics.toolCalls} tools`)
  log(`session: ${session.dir}`)
  log(`replay:  whet replay ${session.dir}`)
  return 0
}

/* ------------------------------------------------------------------- main -- */

async function main(): Promise<number> {
  const flags = parseArgs(process.argv.slice(2))
  switch (flags.command) {
    case 'smoke':
      return await commandSmoke()
    case 'eval':
      return await commandEval(flags)
    case 'replay':
      return commandReplay(flags.positional)
    case 'resume':
      return await commandResume(flags.positional)
    case 'sessions':
      return commandSessions()
    case 'tasks':
      return commandTasks()
    case 'plugins':
      return commandPlugins()
    case 'subagent-demo':
      return await commandSubagentDemo()
    case 'run':
      return await commandRun(flags)
    default:
      log(`whetstone — an ablation lab for agent harness design

whetstone — an ablation lab for agent harness design

usage:
  whet smoke                       offline end-to-end check (no API key)
  whet tasks                       list the task suite
  whet plugins                     show the composed plugin tree per ablation
  whet subagent-demo               show delegation keeping the parent context flat
  whet run --task <id>             run one task against a real model
  whet eval [--trials 3]           run the ablation matrix
            [--task <id>] [--config <id>] [--model <id>]
            [--out <dir>] [--append] [--all-tasks]
  whet resume <session-dir>        continue a session that was killed mid-turn
  whet replay <session-dir>        re-derive a session from its log
  whet sessions                    list recorded sessions

env (a .env file in the working directory is read first; see .env.example):
  HARNESS_API_KEY    API key for the model provider
  HARNESS_BASE_URL   default https://api.deepseek.com/v1
  HARNESS_MODEL      default deepseek-chat (or pass --model)
  WHET_DATA          data root, default ./runs`)
      return flags.command === 'help' ? 0 : 1
  }
}

const code = await main()
process.exit(code)
