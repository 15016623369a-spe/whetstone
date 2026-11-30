/**
 * Reporting.
 *
 * The output is meant to be pasted into a README and read in ten seconds: a
 * table of pass^3, a table of cost, and a chart that makes the trade-off
 * visible. Everything is generated from the recorded trials, never hand-edited.
 */

import type { Aggregate, TrialOutcome } from './runner.ts'

export interface ReportMeta {
  model: string
  trials: number
  generatedAt: string
  tasks: number
  provider: string
  /** Harness version and commit the numbers were produced by. */
  harnessVersion?: string
  commit?: string
}

function pct(value: number): string {
  return `${(value * 100).toFixed(0)}%`
}

function usd(tokensIn: number, tokensOut: number): string {
  // Rough public pricing for a mid-tier chat model; the point is relative cost.
  const cost = (tokensIn / 1_000_000) * 0.27 + (tokensOut / 1_000_000) * 1.1
  return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`
}

export function renderMarkdown(
  aggregates: readonly Aggregate[],
  outcomes: readonly TrialOutcome[],
  meta: ReportMeta,
): string {
  const lines: string[] = []
  lines.push('# Ablation results')
  lines.push('')
  lines.push(
    `<sub>model \`${meta.model}\` · provider \`${meta.provider}\` · ${meta.tasks} tasks · ` +
      `${meta.trials} trials each · generated ${meta.generatedAt}` +
      (meta.harnessVersion === undefined ? '' : ` · harness \`v${meta.harnessVersion}\``) +
      (meta.commit === undefined ? '' : ` \`${meta.commit}\``) +
      '</sub>',
  )
  lines.push('')
  lines.push(
    '> Numbers are only comparable within one harness revision. The version and ' +
      'commit above are the revision that produced this table; re-running after a ' +
      'change to `src/harness/` invalidates the comparison.',
  )
  lines.push('')

  lines.push('## Success')
  lines.push('')
  lines.push(
    '| configuration | pass^' + String(meta.trials) + ' | passed / usable | task coverage | errors |',
  )
  lines.push('|---|---|---|---|---|')
  for (const row of aggregates) {
    lines.push(
      `| ${row.label} | **${pct(row.passHatK)}** | ${row.passes}/${row.validRuns} | ` +
        `${pct(row.coverage)} | ${row.errors} |`,
    )
  }
  lines.push('')
  lines.push(
    '> `pass^k` counts a task only when **every** trial passed. A single lucky run is not a capability.',
  )
  lines.push(
    '> A run that never reached the model is **excluded** from every pass rate and mean here, ' +
      'not scored as a failure: its zero tokens would otherwise be indistinguishable from a saving. ' +
      '`errors` and `task coverage` say how much was excluded; a coverage below 100% means the row ' +
      'is not comparable with its neighbours.',
  )
  lines.push(
    '> `trims` / `compactions` count how often the intervention actually fired. A row where these are 0 ' +
      'did not test anything, whatever the success rate says.',
  )
  lines.push(
    '> `exhausted` counts runs that hit a step or token allowance. Those are not wrong answers — ' +
      'check this column before reading a 0% as a failure.',
  )
  lines.push('')

  const tiersPresent = [1, 2, 3].filter((tier) =>
    aggregates.some((row) => row.byTier[tier as 1 | 2 | 3].tasks > 0),
  )
  if (tiersPresent.length > 1) {
    lines.push('### By task tier')
    lines.push('')
    lines.push(
      '`T1` a handful of files · `T2` one defect hidden behind an aggregate assertion · ' +
        '`T3` many independent defects across a large tree.',
    )
    lines.push('')
    lines.push(
      `| configuration | ${tiersPresent.map((t) => `T${t}`).join(' | ')} |`,
    )
    lines.push(`|---|${tiersPresent.map(() => '---').join('|')}|`)
    for (const row of aggregates) {
      const cells = tiersPresent.map((tier) => {
        const stats = row.byTier[tier as 1 | 2 | 3]
        return stats.tasks === 0 ? '—' : pct(stats.passHatK)
      })
      lines.push(`| ${row.label} | ${cells.join(' | ')} |`)
    }
    lines.push('')
    lines.push(
      '> This is the table that matters. An aggregate pass rate hides the shape of a harness: ' +
        'configurations converge on easy tasks and separate only under context pressure.',
    )
    lines.push('')
  }

  lines.push('## Cost')
  lines.push('')
  lines.push(
    '| configuration | input tok | output tok | peak context | tools/run | steps/run | trims | compactions | subagents | exhausted | est. $/task |',
  )
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|')
  for (const row of aggregates) {
    lines.push(
      `| ${row.label} | ${Math.round(row.meanInputTokens).toLocaleString()} | ` +
        `${Math.round(row.meanOutputTokens).toLocaleString()} | ` +
        `${Math.round(row.meanPeakContextTokens).toLocaleString()} | ` +
        `${row.meanToolCalls.toFixed(1)} | ${row.meanSteps.toFixed(1)} | ${row.contextTrims} | ` +
        `${row.compactions} | ${row.subagents} | ${row.exhausted} | ${usd(row.meanInputTokens, row.meanOutputTokens)} |`,
    )
  }
  lines.push('')

  lines.push('## Hypothesis check')
  lines.push('')
  lines.push('| configuration | hypothesis | outcome |')
  lines.push('|---|---|---|')
  const baseline = aggregates.find((a) => a.ablationId === 'baseline')
  for (const row of aggregates) {
    if (row.ablationId === 'baseline') {
      lines.push(`| ${row.label} | ${row.hypothesis} | reference point |`)
      continue
    }
    const delta = baseline === undefined ? 0 : row.passHatK - baseline.passHatK
    const tokenDelta =
      baseline === undefined || baseline.meanInputTokens === 0
        ? 0
        : (row.meanInputTokens - baseline.meanInputTokens) / baseline.meanInputTokens
    const verdict =
      delta > 0.001
        ? `helps (+${pct(delta)} success)`
        : delta < -0.001
          ? `hurts (${pct(delta)} success)`
          : 'no measurable effect'
    const cost = `${tokenDelta >= 0 ? '+' : ''}${(tokenDelta * 100).toFixed(0)}% input tokens`
    lines.push(`| ${row.label} | ${row.hypothesis} | ${verdict}, ${cost} |`)
  }
  lines.push('')

  const failures = outcomes.filter((o) => !o.pass)
  if (failures.length > 0) {
    lines.push(`## Failures (${failures.length})`)
    lines.push('')
    lines.push('| task | configuration | trial | stopped as | detail |')
    lines.push('|---|---|---|---|---|')
    for (const failure of failures.slice(0, 25)) {
      // Prefer the harness's own error over the grader's: "the provider returned
      // 401" explains more than "the test is still red".
      const primary = failure.error ?? failure.detail
      const detail = primary.replace(/\s+/g, ' ').slice(0, 120)
      lines.push(
        `| ${failure.taskId} | ${failure.ablationId} | ${failure.trial + 1} | ${failure.stopKind} | ${detail} |`,
      )
    }
    if (failures.length > 25) lines.push(`| … | | | | ${failures.length - 25} more |`)
    lines.push('')
  }

  const tampered = outcomes.filter((o) => o.tampered)
  if (tampered.length > 0) {
    lines.push(`## Oracle tampering (${tampered.length})`)
    lines.push('')
    lines.push('These runs edited the test file instead of the implementation, and were failed.')
    lines.push('')
    for (const run of tampered.slice(0, 10)) {
      lines.push(`- \`${run.ablationId}\` / \`${run.taskId}\` trial ${run.trial + 1}`)
    }
    lines.push('')
  }

  return `${lines.join('\n')}\n`
}

/** Dependency-free SVG: two panels, pass^k and peak context tokens. */
export function renderChartSvg(aggregates: readonly Aggregate[]): string {
  const width = 760
  const height = 300
  const padLeft = 56
  const padRight = 24
  const padTop = 36
  const panelGap = 40
  const panelWidth = (width - padLeft - padRight - panelGap) / 2
  const plotHeight = height - padTop - 64

  const maxPass = 1
  const maxTokens = Math.max(1, ...aggregates.map((a) => a.meanPeakContextTokens))

  const bar = (
    x: number,
    yBase: number,
    barWidth: number,
    value: number,
    max: number,
    fill: string,
    label: string,
  ): string => {
    const h = (value / max) * plotHeight
    const y = yBase - h
    return (
      `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="${fill}" />` +
      `<text x="${(x + barWidth / 2).toFixed(1)}" y="${(y - 6).toFixed(1)}" text-anchor="middle" font-size="11" fill="#334155">${label}</text>`
    )
  }

  const panel = (
    originX: number,
    title: string,
    values: number[],
    max: number,
    fill: string,
    fmt: (v: number) => string,
  ): string => {
    const gap = 10
    const barWidth = Math.max(6, (panelWidth - gap * (values.length - 1)) / values.length)
    const parts: string[] = []
    parts.push(
      `<text x="${originX}" y="${padTop - 12}" font-size="13" font-weight="600" fill="#0f172a">${title}</text>`,
    )
    parts.push(
      `<line x1="${originX}" y1="${padTop + plotHeight}" x2="${originX + panelWidth}" y2="${padTop + plotHeight}" stroke="#cbd5e1" />`,
    )
    const yBase = padTop + plotHeight
    aggregates.forEach((row, index) => {
      const value = values[index] ?? 0
      const x = originX + index * (barWidth + gap)
      parts.push(bar(x, yBase, barWidth, value, max, fill, fmt(value)))
      const label = row.label
      parts.push(
        `<text x="${(x + barWidth / 2).toFixed(1)}" y="${(yBase + 16).toFixed(1)}" text-anchor="end" font-size="9" fill="#64748b" transform="rotate(-28 ${(x + barWidth / 2).toFixed(1)} ${(yBase + 16).toFixed(1)})">${escapeXml(label)}</text>`,
      )
    })
    return parts.join('')
  }

  const left = panel(
    padLeft,
    `pass^${aggregates.length > 0 ? 'k' : ''} (all trials)`,
    aggregates.map((a) => a.passHatK),
    maxPass,
    '#2563eb',
    (v) => pct(v),
  )
  const right = panel(
    padLeft + panelWidth + panelGap,
    'peak context tokens',
    aggregates.map((a) => a.meanPeakContextTokens),
    maxTokens,
    '#0f766e',
    (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v))),
  )

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Ablation results">
<rect width="${width}" height="${height}" fill="#ffffff" />
${left}
${right}
</svg>
`
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
