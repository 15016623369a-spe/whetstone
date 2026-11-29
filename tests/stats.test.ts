import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  compareConfigs,
  compositionCheck,
  fisherExact,
  factorRows,
  mcnemar,
  minimumDetectableEffect,
  pairedBootstrapMean,
  stdev,
  wilson,
} from '../src/eval/stats.ts'
import type { Aggregate, TrialOutcome } from '../src/eval/runner.ts'

/**
 * The statistics decide what the paper is allowed to claim, so they are pinned
 * against values worked out by hand rather than against a snapshot of whatever
 * the code happens to produce.
 */

test('wilson matches the hand-computed interval for 29/30', () => {
  const { p, lo, hi } = wilson(29, 30)
  assert.ok(Math.abs(p - 0.9667) < 1e-4)
  assert.ok(Math.abs(lo - 0.8333) < 1e-3, `lo was ${lo}`)
  assert.ok(Math.abs(hi - 0.9942) < 1e-3, `hi was ${hi}`)
})

test('wilson never claims certainty at the edges', () => {
  const none = wilson(0, 10)
  assert.equal(none.p, 0)
  assert.ok(none.hi > 0.2, 'zero out of ten is not proof of zero')
  assert.deepEqual(wilson(0, 0), { p: 0, lo: 0, hi: 1 })
})

test('mcnemar exact covers the small-n cases', () => {
  // Both directions absent: nothing to test.
  assert.equal(mcnemar(0, 0).p, 1)
  assert.equal(mcnemar(0, 0).test, 'none')
  // 3 vs 0: two-sided exact p = 2 / 2^3.
  assert.ok(Math.abs(mcnemar(3, 0).p - 0.25) < 1e-12)
  // 10 vs 0: 2 / 2^10.
  assert.ok(Math.abs(mcnemar(10, 0).p - 2 / 1024) < 1e-12)
  // Symmetric and never above 1.
  assert.equal(mcnemar(4, 1).p, mcnemar(1, 4).p)
  assert.equal(mcnemar(5, 5).p, 1)
})

test('bootstrap is deterministic and brackets the mean', () => {
  const differences = Array.from({ length: 30 }, (_, i) => 100 + ((i * 37) % 41))
  const first = pairedBootstrapMean(differences)
  const second = pairedBootstrapMean(differences)
  assert.deepEqual(first, second, 'the same data must give the same interval')
  assert.equal(first.n, 30)
  assert.ok(first.lo <= first.mean && first.mean <= first.hi)
  assert.ok(first.lo < first.hi)
})

test('the MDE says what the design could have seen', () => {
  // Zero spread means any difference would have been visible.
  assert.equal(minimumDetectableEffect([5, 5, 5, 5]), 0)
  // A wide spread with few pairs is blind to everything small.
  const noisy = [100, -100, 100, -100]
  assert.ok(minimumDetectableEffect(noisy) > 100, 'a four-pair noisy design detects little')
  assert.ok(Number.isNaN(minimumDetectableEffect([1])))
})

function outcome(partial: Partial<TrialOutcome> & Pick<TrialOutcome, 'ablationId' | 'taskId' | 'trial'>): TrialOutcome {
  return {
    category: 'bugfix',
    tier: 1,
    pass: true,
    tampered: false,
    detail: '',
    steps: 5,
    toolCalls: 5,
    inputTokens: 1_000,
    outputTokens: 10,
    peakContextTokens: 500,
    finalContextTokens: 500,
    compactions: 0,
    contextTrims: 0,
    subagents: 0,
    subagentTokens: 0,
    durationMs: 1,
    stopKind: 'goal',
    sessionDir: '/tmp',
    plugins: [],
    ...partial,
  }
}

test('a run that never reached the model is dropped, not scored as a failure', () => {
  const outcomes: TrialOutcome[] = [
    outcome({ ablationId: 'baseline', taskId: 't1', trial: 0, pass: true, inputTokens: 1_000 }),
    outcome({ ablationId: 'baseline', taskId: 't1', trial: 1, pass: true, inputTokens: 1_000 }),
    // A 429: zero tokens, no result, and the thing that used to look like a saving.
    outcome({
      ablationId: 'compact',
      taskId: 't1',
      trial: 0,
      pass: false,
      inputTokens: 0,
      error: 'http 429',
    }),
    outcome({ ablationId: 'compact', taskId: 't1', trial: 1, pass: true, inputTokens: 900 }),
  ]

  const comparison = compareConfigs(outcomes, 'compact', 'baseline')
  assert.ok(comparison !== undefined)
  assert.equal(comparison.n, 1, 'only the pair that actually ran may be compared')
  assert.equal(comparison.tokenDifference.mean, -100)
})

test('the factor split separates steps from tokens per step', () => {
  const aggregate = (id: string, tokens: number, steps: number): Aggregate =>
    ({
      ablationId: id,
      label: id,
      hypothesis: '',
      byTier: {
        1: { tasks: 1, eligible: 1, runs: 3, passes: 3, passHatK: 1 },
        2: { tasks: 0, eligible: 0, runs: 0, passes: 0, passHatK: 0 },
        3: { tasks: 0, eligible: 0, runs: 0, passes: 0, passHatK: 0 },
      },
      runs: 3,
      validRuns: 3,
      errorRuns: 0,
      passes: 3,
      passRate: 1,
      passHatK: 1,
      coverage: 1,
      meanSteps: steps,
      meanToolCalls: steps,
      meanInputTokens: tokens,
      meanOutputTokens: 1,
      meanPeakContextTokens: tokens / steps,
      meanDurationMs: 1,
      compactions: 0,
      contextTrims: 0,
      subagents: 0,
      errors: 0,
      exhausted: 0,
    }) as Aggregate

  const rows = factorRows([aggregate('baseline', 100, 5), aggregate('lazy', 140, 6)])
  assert.equal(rows[0]?.tokensPerStep, 20)
  assert.equal(rows[1]?.tokensPerStep, 140 / 6)

  const check = compositionCheck([
    aggregate('baseline', 100, 5),
    aggregate('lazy', 140, 6),
    aggregate('compact', 80, 4),
    aggregate('full', 100, 6),
  ])
  assert.ok(check !== undefined)
  // Additive: 100 + 40 - 20 = 120. Multiplicative: 6 steps × 20 tok/step = 120.
  assert.equal(check.additive, 120)
  assert.equal(check.multiplicative, 120)
  assert.equal(check.actual, 100)
  assert.equal(check.additiveResidual, 20, 'positive residual means sub-additive')
  assert.ok(Math.abs(check.multiplicativeError - 0.2) < 1e-12)
})

test('stdev is the sample standard deviation', () => {
  assert.ok(Math.abs(stdev([2, 4, 4, 4, 5, 5, 7, 9]) - 2.13809) < 1e-4)
})

test('composition is undefined unless all four configurations really ran', () => {
  const base = (ablationId: string, tokens: number, steps: number): Aggregate =>
    ({
      ablationId,
      label: ablationId,
      hypothesis: '',
      byTier: {
        1: { tasks: 1, eligible: 1, runs: 1, passes: 1, passHatK: 1 },
        2: { tasks: 0, eligible: 0, runs: 0, passes: 0, passHatK: 0 },
        3: { tasks: 0, eligible: 0, runs: 0, passes: 0, passHatK: 0 },
      },
      runs: steps > 0 ? 1 : 0,
      validRuns: steps > 0 ? 1 : 0,
      errorRuns: 0,
      passes: steps > 0 ? 1 : 0,
      passRate: steps > 0 ? 1 : 0,
      passHatK: steps > 0 ? 1 : 0,
      coverage: steps > 0 ? 1 : 0,
      meanSteps: steps,
      meanToolCalls: steps,
      meanInputTokens: tokens,
      meanOutputTokens: 0,
      meanPeakContextTokens: 0,
      meanDurationMs: 0,
      compactions: 0,
      contextTrims: 0,
      subagents: 0,
      errors: 0,
      exhausted: 0,
    }) as Aggregate

  const full = [base('baseline', 100, 5), base('lazy', 140, 6), base('compact', 80, 4), base('full', 100, 6)]
  assert.ok(compositionCheck(full) !== undefined)

  // `--config full` leaves the other three at zero runs; a composition block
  // built from those would be a confident lie.
  const partial = [base('baseline', 0, 0), base('lazy', 0, 0), base('compact', 0, 0), base('full', 100, 6)]
  assert.equal(compositionCheck(partial), undefined)
})

test('fisher exact matches the hand-computed 2x2 p-values', () => {
  // 10/10 against 0/10 is as clean as a 2x2 gets; the two-sided tail is 2/C(20,10).
  assert.ok(fisherExact(10, 0, 0, 10) < 1e-4)
  assert.ok(Math.abs(fisherExact(10, 0, 10, 0) - 1) < 1e-12, 'identical rows carry no signal')
  // 9/10 against 3/10: the value that decides whether lazy schemas matter.
  assert.ok(Math.abs(fisherExact(9, 1, 3, 7) - 0.0198) < 1e-3)
  // 3/10 against 0/10 must not be significant, however tempting the direction.
  assert.ok(fisherExact(3, 7, 0, 10) > 0.1)
})
