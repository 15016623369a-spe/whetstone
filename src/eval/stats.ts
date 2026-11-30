/**
 * Statistics for a small, paired, expensive experiment.
 *
 * The matrix is 10 tasks × 6 configurations × 3 trials on a paid API, so every
 * number here has to survive "how sure are you?". Three decisions:
 *
 * 1. **Wilson, not normal-approximation, intervals.** With n = 30 and rates near
 *    100% the Wald interval collapses to a point and claims certainty it does
 *    not have.
 * 2. **Paired tests.** The same task appears under every configuration, and
 *    between-task variance dwarfs between-configuration variance. Comparing
 *    marginal means throws that structure away and needs far more runs.
 * 3. **A stated minimum detectable effect.** Reporting "±4%, within noise"
 *    without saying what the design *could* have detected is a vibe. The MDE
 *    turns it into a claim.
 *
 * Everything is deterministic: the bootstrap uses a seeded generator so the same
 * `trials.json` always produces the same interval.
 */

import type { Aggregate, TrialOutcome } from './runner.ts'

export interface Interval {
  lo: number
  hi: number
}

/** Wilson score interval for a binomial proportion. */
export function wilson(successes: number, n: number, z = 1.959964): Interval & { p: number } {
  if (n === 0) return { p: 0, lo: 0, hi: 1 }
  const p = successes / n
  const z2 = z * z
  const denominator = 1 + z2 / n
  const centre = (p + z2 / (2 * n)) / denominator
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator
  return { p, lo: Math.max(0, centre - half), hi: Math.min(1, centre + half) }
}

export interface McNemarResult {
  /** Pairs where the first configuration passed and the second did not. */
  b: number
  /** Pairs where the second passed and the first did not. */
  c: number
  p: number
  test: 'exact' | 'none'
}

/**
 * Exact two-sided McNemar test.
 *
 * With 30 pairs the chi-square approximation is unreliable, and the whole point
 * of this experiment is not to overclaim, so the exact binomial is used
 * unconditionally. It is cheap at this n.
 */
export function mcnemar(b: number, c: number): McNemarResult {
  const n = b + c
  if (n === 0) return { b, c, p: 1, test: 'none' }
  const k = Math.min(b, c)
  let tail = 0
  let binom = 1
  for (let i = 0; i <= k; i += 1) {
    if (i > 0) binom = (binom * (n - i + 1)) / i
    tail += binom
  }
  return { b, c, p: Math.min(1, (2 * tail) / 2 ** n), test: 'exact' }
}

/**
 * Fisher's exact test on a 2×2 of successes and failures.
 *
 * This, not McNemar, is the right test when the two configurations were run as
 * independent trials. McNemar needs a meaningful pairing — the same task under
 * both configurations — and pairing run #3 of A with run #3 of B is arbitrary:
 * b and c, and therefore p, depend on an alignment that carries no information.
 *
 * Both tests are reported because the matrix genuinely has a blocking structure
 * (each task appears in every configuration), and a reviewer is entitled to ask
 * for the paired view. But the headline p comes from here.
 */
export function fisherExact(
  passA: number,
  failA: number,
  passB: number,
  failB: number,
): number {
  const rowOne = passA + failA
  const rowTwo = passB + failB
  const columnOne = passA + passB
  const total = rowOne + rowTwo
  if (total === 0 || rowOne === 0 || rowTwo === 0 || columnOne === 0) return 1

  const probability = (x: number): number => {
    const a = x
    const c = columnOne - a
    if (a < 0 || c < 0 || a > rowOne || c > rowTwo) return 0
    const log =
      logFactorial(rowOne) + logFactorial(rowTwo) - logFactorial(a) - logFactorial(rowOne - a) -
      logFactorial(c) - logFactorial(rowTwo - c) - (logFactorial(total) - logFactorial(columnOne) - logFactorial(total - columnOne))
    return Math.exp(log)
  }

  const observed = probability(passA)
  let total2 = 0
  const low = Math.max(0, columnOne - rowTwo)
  const high = Math.min(rowOne, columnOne)
  for (let x = low; x <= high; x += 1) {
    const p = probability(x)
    if (p <= observed * (1 + 1e-12)) total2 += p
  }
  return Math.min(1, total2)
}

const LOG_FACTORIAL: number[] = [0]
function logFactorial(n: number): number {
  for (let i = LOG_FACTORIAL.length; i <= n; i += 1) {
    LOG_FACTORIAL[i] = (LOG_FACTORIAL[i - 1] as number) + Math.log(i)
  }
  return LOG_FACTORIAL[n] as number
}

/** mulberry32: small, seeded, good enough for resampling. */
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) return Number.NaN
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

export function stdev(values: readonly number[]): number {
  if (values.length < 2) return Number.NaN
  const m = mean(values)
  const variance =
    values.reduce((sum, value) => sum + (value - m) ** 2, 0) / (values.length - 1)
  return Math.sqrt(variance)
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN
  const position = (sorted.length - 1) * p
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower] as number
  const weight = position - lower
  return (sorted[lower] as number) * (1 - weight) + (sorted[upper] as number) * weight
}

/**
 * Bootstrap CI for the mean of paired differences.
 *
 * Paired and not two-sample: the pairing removes the between-task variance that
 * would otherwise dominate the difference.
 */
export function pairedBootstrapMean(
  differences: readonly number[],
  iterations = 10_000,
  seed = 0x5eed,
): { n: number; mean: number; lo: number; hi: number } {
  const n = differences.length
  if (n === 0) return { n: 0, mean: Number.NaN, lo: Number.NaN, hi: Number.NaN }
  if (n === 1) {
    const only = differences[0] as number
    return { n, mean: only, lo: only, hi: only }
  }

  const random = seeded(seed)
  const means: number[] = new Array(iterations)
  for (let i = 0; i < iterations; i += 1) {
    let sum = 0
    for (let j = 0; j < n; j += 1) {
      sum += differences[Math.floor(random() * n)] as number
    }
    means[i] = sum / n
  }
  means.sort((left, right) => left - right)
  return {
    n,
    mean: mean(differences),
    lo: percentile(means, 0.025),
    hi: percentile(means, 0.975),
  }
}

/**
 * Smallest difference this design could detect at 80% power, two-sided 5%.
 *
 * Reported next to every effect so "no measurable difference" can be read as a
 * bound rather than as equality.
 */
export function minimumDetectableEffect(
  differences: readonly number[],
  alpha = 0.05,
  power = 0.8,
): number {
  const n = differences.length
  if (n < 2) return Number.NaN
  const zAlpha = alpha === 0.05 ? 1.959964 : 1.959964
  const zPower = power === 0.8 ? 0.8416212 : 0.8416212
  return ((zAlpha + zPower) * stdev(differences)) / Math.sqrt(n)
}

function cellKey(outcome: TrialOutcome): string {
  return `${outcome.taskId}|${outcome.trial}`
}

/** A run that never reached the model is infrastructure, not a result. */
function usable(outcome: TrialOutcome): boolean {
  return outcome.error === undefined
}

export interface PairedComparison {
  /** Pairs present in both configurations after error runs are dropped. */
  n: number
  mcnemar: McNemarResult
  /** Fisher exact on the independent success counts — the headline p. */
  fisher: number
  /** Mean tokens of `a` minus mean tokens of `b`, per pair. */
  tokenDifference: { mean: number; lo: number; hi: number }
  /** Smallest token difference this many pairs could detect. */
  mde: number
}

export function compareConfigs(
  outcomes: readonly TrialOutcome[],
  aId: string,
  bId: string,
): PairedComparison | undefined {
  const index = (id: string): Map<string, TrialOutcome> => {
    const map = new Map<string, TrialOutcome>()
    for (const outcome of outcomes) {
      if (outcome.ablationId === id && usable(outcome)) map.set(cellKey(outcome), outcome)
    }
    return map
  }

  const a = index(aId)
  const b = index(bId)
  if (a.size === 0 || b.size === 0) return undefined

  let both = 0
  let aOnly = 0
  let bOnly = 0
  let neither = 0
  const tokenDifferences: number[] = []

  for (const [key, left] of a) {
    const right = b.get(key)
    if (right === undefined) continue
    if (left.pass && right.pass) both += 1
    else if (left.pass) aOnly += 1
    else if (right.pass) bOnly += 1
    else neither += 1
    tokenDifferences.push(left.inputTokens - right.inputTokens)
  }

  const test = mcnemar(aOnly, bOnly)
  const boot = pairedBootstrapMean(tokenDifferences)
  return {
    n: tokenDifferences.length,
    mcnemar: test,
    fisher: fisherExact(both + aOnly, neither + bOnly, both + bOnly, neither + aOnly),
    tokenDifference: { mean: boot.mean, lo: boot.lo, hi: boot.hi },
    mde: minimumDetectableEffect(tokenDifferences),
  }
}

export interface FactorRow {
  id: string
  label: string
  meanTokens: number
  meanSteps: number
  tokensPerStep: number
}

/**
 * Split each configuration's token cost into its two factors.
 *
 * Input tokens ≈ steps × tokens-per-step, and nothing in the harness moves both.
 * A schema loader adds a round trip per tool (steps); a compactor removes
 * context (tokens per step). Adding their costs is therefore a category error,
 * which is why this table, not the raw totals, is the right way to read the
 * matrix.
 */
export function factorRows(aggregates: readonly Aggregate[]): FactorRow[] {
  return aggregates.map((aggregate) => ({
    id: aggregate.ablationId,
    label: aggregate.label,
    meanTokens: aggregate.meanInputTokens,
    meanSteps: aggregate.meanSteps,
    tokensPerStep:
      aggregate.meanSteps === 0 ? Number.NaN : aggregate.meanInputTokens / aggregate.meanSteps,
  }))
}

export interface CompositionCheck {
  baseline: number
  lazy: number
  compact: number
  full: number
  /** What "the parts add up" predicts for the combined configuration. */
  additive: number
  /** steps(lazy) × tokens-per-step(compact): the same parts read multiplicatively. */
  multiplicative: number
  actual: number
  /** additive − actual. Positive means the combination is *better* than the sum. */
  additiveResidual: number
  /** Relative error of the multiplicative model, as a fraction of `actual`. */
  multiplicativeError: number
}

export function compositionCheck(aggregates: readonly Aggregate[]): CompositionCheck | undefined {
  const byId = new Map(aggregates.map((aggregate) => [aggregate.ablationId, aggregate]))
  // A configuration that was filtered out, or whose runs all errored, still has
  // an entry in the aggregate list — with zero runs and a mean of zero. Comparing
  // against those produces a confident, meaningless composition block, which is
  // exactly the failure mode this whole project is about. Require real data.
  const usable = (aggregate: Aggregate | undefined): aggregate is Aggregate =>
    aggregate !== undefined && aggregate.validRuns > 0 && aggregate.meanSteps > 0
  const baseline = byId.get('baseline')
  const lazy = byId.get('lazy')
  const compact = byId.get('compact')
  const full = byId.get('full')
  if (!usable(baseline) || !usable(lazy) || !usable(compact) || !usable(full)) {
    return undefined
  }

  const perStep = (aggregate: Aggregate): number =>
    aggregate.meanSteps === 0 ? Number.NaN : aggregate.meanInputTokens / aggregate.meanSteps

  const additive =
    baseline.meanInputTokens +
    (lazy.meanInputTokens - baseline.meanInputTokens) +
    (compact.meanInputTokens - baseline.meanInputTokens)
  const multiplicative = lazy.meanSteps * perStep(compact)

  return {
    baseline: baseline.meanInputTokens,
    lazy: lazy.meanInputTokens,
    compact: compact.meanInputTokens,
    full: full.meanInputTokens,
    additive,
    multiplicative,
    actual: full.meanInputTokens,
    additiveResidual: additive - full.meanInputTokens,
    multiplicativeError:
      full.meanInputTokens === 0 ? Number.NaN : (multiplicative - full.meanInputTokens) / full.meanInputTokens,
  }
}
