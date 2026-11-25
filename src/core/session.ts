/**
 * Append-only session log.
 *
 * The log is the single source of truth. It is written line-by-line, fsynced,
 * and never rewritten. The only mutation permitted on an existing file is
 * truncating a **partial trailing line** left by a crash mid-write; that tail
 * is preserved verbatim in `events.jsonl.corrupt` so nothing is silently lost.
 *
 * Recovery is therefore boring, which is the point: open the file, replay the
 * valid prefix, and continue from `lastSeq + 1`.
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'

import type { DraftEvent, SessionEvent, SessionHeader, TurnStartEvent } from './events.ts'

const EVENTS_FILE = 'events.jsonl'
const HEADER_FILE = 'header.json'
const CORRUPT_FILE = 'events.jsonl.corrupt'

export function newSessionId(now: number = Date.now()): string {
  const stamp = new Date(now).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const tail = Math.floor(Math.random() * 0x10000)
    .toString(16)
    .padStart(4, '0')
  return `${stamp}-${tail}`
}

export interface OpenResult {
  log: SessionLog
  /** Non-zero when a crash left a partial write that had to be truncated. */
  recoveredBytes: number
}

export class SessionLog {
  readonly dir: string
  readonly header: SessionHeader
  private events: SessionEvent[]
  private fd: number
  private nextSeq: number

  private constructor(
    dir: string,
    header: SessionHeader,
    events: SessionEvent[],
    fd: number,
  ) {
    this.dir = dir
    this.header = header
    this.events = events
    this.fd = fd
    const last = events[events.length - 1]
    this.nextSeq = last === undefined ? 0 : last.seq + 1
  }

  get file(): string {
    return join(this.dir, EVENTS_FILE)
  }

  get lastSeq(): number {
    return this.nextSeq - 1
  }

  all(): readonly SessionEvent[] {
    return this.events
  }

  at(seq: number): SessionEvent | undefined {
    return this.events[seq]
  }

  /** Create a fresh session directory and log. */
  static create(root: string, header: SessionHeader): SessionLog {
    const dir = join(root, header.id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, HEADER_FILE), `${JSON.stringify(header, null, 2)}\n`, 'utf8')
    writeFileSync(join(dir, EVENTS_FILE), '', 'utf8')
    const fd = openSync(join(dir, EVENTS_FILE), 'a')
    return new SessionLog(dir, header, [], fd)
  }

  /**
   * Open an existing session, repairing a partial trailing write if present.
   * Throws on structural corruption (bad JSON that is not a torn tail) rather
   * than silently dropping data.
   */
  static open(dir: string): OpenResult {
    const headerPath = join(dir, HEADER_FILE)
    const eventsPath = join(dir, EVENTS_FILE)
    if (!existsSync(headerPath) || !existsSync(eventsPath)) {
      throw new Error(`not a session directory: ${dir}`)
    }
    const header = JSON.parse(readFileSync(headerPath, 'utf8')) as SessionHeader

    const raw = readFileSync(eventsPath)
    const events: SessionEvent[] = []
    let consumed = 0
    let recoveredBytes = 0
    let torn = false

    let start = 0
    for (let i = 0; i < raw.length; i += 1) {
      if (raw[i] !== 0x0a) continue
      const slice = raw.subarray(start, i).toString('utf8')
      start = i + 1
      if (slice.trim().length === 0) {
        consumed = start
        continue
      }
      try {
        const event = JSON.parse(slice) as SessionEvent
        events.push(event)
        consumed = start
      } catch {
        torn = true
        break
      }
    }

    // A trailing line with no newline is a write that never completed.
    if (!torn && start < raw.length) {
      torn = true
    }

    if (torn) {
      const tail = raw.subarray(consumed)
      writeFileSync(join(dir, CORRUPT_FILE), tail)
      truncateSync(eventsPath, consumed)
      recoveredBytes = tail.length
    }

    for (let i = 0; i < events.length; i += 1) {
      const event = events[i]
      if (event === undefined || event.seq !== i) {
        throw new Error(`corrupt session ${dir}: expected seq ${i}, found ${event?.seq}`)
      }
    }

    const fd = openSync(eventsPath, 'a')
    return { log: new SessionLog(dir, header, events, fd), recoveredBytes }
  }

  /** Append one event, assigning `seq` and `at`. Returns the stored event. */
  append(draft: DraftEvent): SessionEvent {
    const stored = { ...draft, seq: this.nextSeq, at: Date.now() } as SessionEvent
    const line = `${JSON.stringify(stored)}\n`
    writeSync(this.fd, line)
    fsyncSync(this.fd)
    this.events.push(stored)
    this.nextSeq += 1
    return stored
  }

  flush(): void {
    fsyncSync(this.fd)
  }

  close(): void {
    try {
      fsyncSync(this.fd)
    } finally {
      closeSync(this.fd)
    }
  }

  /**
   * The turn that opened but never closed — the signature of a crash or a
   * kill -9. Resume uses this to decide whether to reconcile.
   */
  openTurn(): TurnStartEvent | undefined {
    const closed = new Set<string>()
    for (const event of this.events) {
      if (event.type === 'turn/end') closed.add(event.turnId)
    }
    let open: TurnStartEvent | undefined
    for (const event of this.events) {
      if (event.type === 'turn/start' && !closed.has(event.turnId)) open = event
    }
    return open
  }

  static list(root: string): string[] {
    if (!existsSync(root)) return []
    return readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(root, d.name, HEADER_FILE)))
      .map((d) => join(root, d.name))
      .sort()
  }
}

export function readHeader(dir: string): SessionHeader {
  return JSON.parse(readFileSync(join(dir, HEADER_FILE), 'utf8')) as SessionHeader
}
