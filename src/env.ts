/**
 * `.env` loading.
 *
 * A 180-run sweep is usually launched from a second terminal, an editor task, or
 * a `tmux` pane, and re-exporting a key in each one is how a run ends up pointed
 * at the wrong model. This reads `.env` once, at CLI start, and **never
 * overrides a variable that is already set**: a real environment variable is an
 * explicit choice and has to win, or `HARNESS_MODEL=x` on the command line would
 * silently lose to a stale file.
 *
 * The file itself is gitignored. `.env.example` documents the three names and
 * nothing else — a key must never be committed, so the template is the only
 * version of this file that gets history.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface DotEnvResult {
  /** Names that were applied. Never the values — those must not reach a log. */
  applied: string[]
  /** Names that were present in the file but already set in the environment. */
  ignored: string[]
}

function unquote(value: string): string {
  const quoted =
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  return quoted ? value.slice(1, -1) : value
}

export function loadDotEnv(path: string = join(process.cwd(), '.env')): DotEnvResult {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { applied: [], ignored: [] }
  }

  const applied: string[] = []
  const ignored: string[] = []

  for (const raw of text.replace(/^\ufeff/, '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('#')) continue

    const eq = line.indexOf('=')
    if (eq <= 0) continue

    let key = line.slice(0, eq).trim()
    if (key.startsWith('export ')) key = key.slice('export '.length).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue

    const value = unquote(line.slice(eq + 1).trim())
    if (process.env[key] !== undefined) {
      ignored.push(key)
      continue
    }
    process.env[key] = value
    applied.push(key)
  }

  return { applied, ignored }
}
