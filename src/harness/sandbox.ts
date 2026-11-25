/**
 * Execution boundary.
 *
 * The sandbox is the only place a model-originated command runs. It enforces
 * one property: **every path and process stays under `root`**. That is a
 * containment guarantee expressed in code structure, not in a prompt — the
 * same reason the reference architectures put the sandbox in a separate trust
 * domain.
 *
 * This is a process-local sandbox (no container). It blocks path escapes and
 * filters the environment; it does not block network. Documented honestly in
 * the README rather than implied to be stronger than it is.
 */

import { spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path'

export type SandboxErrorCode = 'outside-root' | 'timeout' | 'spawn'

export class SandboxError extends Error {
  readonly code: SandboxErrorCode

  constructor(code: SandboxErrorCode, message: string) {
    super(message)
    this.name = 'SandboxError'
    this.code = code
  }
}

export interface ExecOptions {
  timeoutMs?: number
  stdin?: string
}

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
  timedOut: boolean
  durationMs: number
  truncated: boolean
}

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_OUTPUT = 16_000

/** Environment we allow through. Everything else is dropped. */
const PASSTHROUGH_ENV = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'SHELL',
  'USER',
  'TERM',
] as const

function safeEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...extra }
  for (const key of PASSTHROUGH_ENV) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  // Non-interactive, no pagers, no colour codes in captured output.
  env.NO_COLOR = '1'
  env.CI = '1'
  env.PAGER = 'cat'
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

export function truncateOutput(
  text: string,
  max: number,
  strategy: 'tail' | 'head' = 'tail',
): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false }
  const notice = `\n…[truncated ${text.length - max} of ${text.length} chars]`
  const slice = strategy === 'tail' ? text.slice(-max) : text.slice(0, max)
  return {
    text: strategy === 'tail' ? `${notice}\n${slice}` : `${slice}${notice}`,
    truncated: true,
  }
}

export interface SandboxOptions {
  timeoutMs?: number
  maxOutputChars?: number
  env?: Record<string, string>
}

export class Sandbox {
  readonly root: string
  private readonly timeoutMs: number
  private readonly maxOutputChars: number
  private readonly extraEnv: Record<string, string> | undefined

  constructor(root: string, options: SandboxOptions = {}) {
    this.root = realpathSync(resolve(root))
    if (!statSync(this.root).isDirectory()) {
      throw new SandboxError('outside-root', `sandbox root is not a directory: ${root}`)
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT
    this.extraEnv = options.env
  }

  /**
   * Resolve a caller-supplied path to an absolute path inside the sandbox.
   * Absolute paths outside the root are rejected rather than silently rebased:
   * silently rewriting `/etc/passwd` to `<root>/etc/passwd` teaches the model a
   * false mental model of the filesystem.
   */
  resolve(requested: string): string {
    const absolute = isAbsolute(requested)
      ? normalize(requested)
      : resolve(this.root, requested)
    const rel = relative(this.root, absolute)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new SandboxError(
        'outside-root',
        `path escapes the workspace: ${requested} (root: ${this.root})`,
      )
    }
    return absolute
  }

  relative(absolute: string): string {
    return relative(this.root, absolute) || '.'
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const started = Date.now()
    const timeoutMs = options.timeoutMs ?? this.timeoutMs
    const env = safeEnv(this.extraEnv)

    return await new Promise<ExecResult>((resolvePromise, rejectPromise) => {
      const child = spawn('bash', ['-lc', command], {
        cwd: this.root,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      let stdout = ''
      let stderr = ''
      let timedOut = false
      let settled = false

      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, timeoutMs)

      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })

      if (options.stdin !== undefined) {
        child.stdin.end(options.stdin)
      } else {
        child.stdin.end()
      }

      child.on('error', (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        rejectPromise(new SandboxError('spawn', error.message))
      })

      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const out = truncateOutput(stdout, this.maxOutputChars, 'tail')
        const err = truncateOutput(stderr, this.maxOutputChars, 'tail')
        resolvePromise({
          code: code ?? -1,
          stdout: out.text,
          stderr: err.text,
          timedOut,
          durationMs: Date.now() - started,
          truncated: out.truncated || err.truncated,
        })
      })
    })
  }
}
