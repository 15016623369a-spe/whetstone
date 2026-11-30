/**
 * Compaction.
 *
 * Two design decisions worth defending:
 *
 * 1. **Marks, never edits.** Compaction appends a `compaction/mark`; the events
 *    it covers remain on disk. That is what lets the same session be replayed
 *    with compaction off for comparison, and it keeps the audit trail intact.
 *
 * 2. **Deterministic extractive summaries.** A model-written summary would make
 *    the ablation unreadable: you could no longer tell whether a change in
 *    success rate came from *hiding context* or from *summarisation quality*.
 *    The lab summarises mechanically — what was asked, which tools ran, whether
 *    they succeeded — so the only variable is "how much is hidden".
 */

import type { CompactionMarkEvent, SessionEvent } from '../core/events.ts'
import { estimateTokens } from '../core/tokens.ts'

export interface CompactionConfig {
  mode: 'off' | 'threshold'
  /** Compact once the projected context exceeds this many estimated tokens. */
  thresholdTokens: number
  /** Always keep this many trailing events verbatim. */
  keepRecentEvents: number
  /** Do not bother compacting fewer than this many events at once. */
  minEvents: number
}

export const DEFAULT_COMPACTION: CompactionConfig = {
  mode: 'threshold',
  thresholdTokens: 12_000,
  keepRecentEvents: 16,
  minEvents: 8,
}

export interface CompactionPlan {
  covers: [number, number]
  summary: string
  approxTokensBefore: number
  approxTokensAfter: number
}

const MAX_SUMMARY_CHARS = 1_600

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/**
 * Build a compact, factual record of a range of events.
 * Deliberately lossy about content, precise about actions — an agent recovering
 * from compaction mostly needs to know what it already did, not what it read.
 */
export function summarizeRange(events: readonly SessionEvent[]): string {
  const lines: string[] = []
  let pendingUser: string | undefined
  const okByName = new Map<string, number>()
  const failByName = new Map<string, number>()

  const bump = (map: Map<string, number>, key: string): void => {
    map.set(key, (map.get(key) ?? 0) + 1)
  }

  for (const event of events) {
    if (event.type === 'turn/start') {
      pendingUser = clip(event.input, 200)
    } else if (event.type === 'assistant/message') {
      if (pendingUser !== undefined) {
        lines.push(`· request: ${pendingUser}`)
        pendingUser = undefined
      }
      if (event.text.trim().length > 0) lines.push(`· said: ${clip(event.text, 160)}`)
    } else if (event.type === 'tool/result') {
      bump(event.ok ? okByName : failByName, event.name)
    }
  }

  const describe = (map: Map<string, number>, label: string): void => {
    if (map.size === 0) return
    const parts = [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => `${name}×${count}`)
    lines.push(`· ${label}: ${parts.join(', ')}`)
  }
  describe(okByName, 'tools succeeded')
  describe(failByName, 'tools failed')

  if (lines.length === 0) return '(no significant activity)'
  const joined = lines.join('\n')
  return joined.length <= MAX_SUMMARY_CHARS ? joined : `${joined.slice(0, MAX_SUMMARY_CHARS)}\n…`
}

function tokensOfRange(events: readonly SessionEvent[]): number {
  let total = 0
  for (const event of events) {
    if (event.type === 'turn/start') total += estimateTokens(event.input)
    else if (event.type === 'assistant/message') total += estimateTokens(event.text) + 8
    else if (event.type === 'tool/result') total += estimateTokens(event.content) + 8
  }
  return total
}

/**
 * Decide what to hide. Only whole turns are eligible: a mark that split a turn
 * would strand a tool result away from its call, and the projection would
 * produce an orphan message the provider rejects.
 */
export function planCompaction(
  events: readonly SessionEvent[],
  config: CompactionConfig,
  approxContextTokens: number,
): CompactionPlan | undefined {
  if (config.mode === 'off') return undefined
  if (approxContextTokens <= config.thresholdTokens) return undefined

  const marks = events.filter(isCompactionMark)
  const alreadyCovered = marks.reduce((max, mark) => Math.max(max, mark.covers[1]), -1)
  let startIndex = events.findIndex((event) => event.seq > alreadyCovered)
  if (startIndex < 0) return undefined

  // The system prompt is setup, not conversation history.
  //
  // The loop writes it once, at the start of the run, and never rebuilds it
  // (see `ensureSystemPrompt`). A mark that covered it would therefore hide the
  // agent's instructions for the rest of the session — and invisibly, because
  // the projection still looks well-formed and no event records the loss.
  while (startIndex < events.length && events[startIndex]?.type === 'system/message') {
    startIndex += 1
  }

  const cutoff = events.length - config.keepRecentEvents
  if (cutoff <= startIndex) return undefined

  // A cut is safe exactly where no tool call is still awaiting a result.
  //
  // If every call made so far has been answered, hiding the prefix cannot
  // orphan a result — a hidden call's results are necessarily hidden too.
  // Checking the *immediately* next event is not enough: parallel calls
  // interleave as assistant -> call -> result -> call -> result, so a cut
  // between two results of the same batch looks like a batch boundary.
  const settled: boolean[] = []
  {
    const pending = new Set<string>()
    for (const event of events) {
      if (event.type === 'assistant/message') {
        for (const use of event.toolUses) pending.add(use.id)
      } else if (event.type === 'tool/result') {
        pending.delete(event.callId)
      }
      settled.push(pending.size === 0)
    }
  }

  let cutIndex = -1
  for (let i = cutoff; i >= startIndex; i -= 1) {
    if (settled[i] === true && events[i]?.type !== 'turn/start') {
      cutIndex = i
      break
    }
  }
  if (cutIndex < startIndex) return undefined

  const covered = events.slice(startIndex, cutIndex + 1)
  if (covered.length < config.minEvents) return undefined

  const first = covered[0]
  const last = covered[covered.length - 1]
  if (first === undefined || last === undefined) return undefined

  const summary = summarizeRange(covered)
  return {
    covers: [first.seq, last.seq],
    summary,
    approxTokensBefore: tokensOfRange(covered),
    approxTokensAfter: estimateTokens(summary),
  }
}

export function isCompactionMark(event: SessionEvent): event is CompactionMarkEvent {
  return event.type === 'compaction/mark'
}
