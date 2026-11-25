/**
 * Tools.
 *
 * Design rules borrowed from the Agent-Computer Interface literature:
 *
 * - **Few, distinguishable operations.** `bash` plus four structured file
 *   verbs beats six overlapping search functions; every extra tool is another
 *   ambiguous decision point.
 * - **Errors are observations, not exceptions.** A failed tool returns
 *   `ok: false` with something the model can act on ("pattern did not match",
 *   "path escapes the workspace"), never a stack trace.
 * - **Results are high signal.** Truncation always says how much was cut and
 *   how to see more; `read` returns line numbers so `edit` can be targeted.
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { SandboxError, truncateOutput } from './sandbox.ts'
import type { Sandbox } from './sandbox.ts'

export interface JsonSchema {
  type: 'object'
  properties: Record<string, unknown>
  required?: string[]
  additionalProperties?: boolean
}

export interface ToolResult {
  ok: boolean
  content: string
}

export interface ToolContext {
  sandbox: Sandbox
  signal?: AbortSignal
}

export interface ToolDef {
  name: string
  description: string
  inputSchema: JsonSchema
  /** True for meta-tools that must always be visible, even in lazy mode. */
  alwaysLoaded?: boolean
  summarize(input: Record<string, unknown>): string
  execute(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>
}

export interface ToolSchema {
  name: string
  description: string
  inputSchema: JsonSchema
}

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.dsh',
  'dist',
  'build',
  'runs',
  'sessions',
  '.next',
  '__pycache__',
])

const MAX_SCAN_FILES = 5_000
const MAX_GREP_MATCHES = 100
const MAX_FILE_BYTES = 512 * 1024

function ok(content: string): ToolResult {
  return { ok: true, content }
}

function fail(content: string): ToolResult {
  return { ok: false, content }
}

function asString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key]
  return typeof value === 'string' ? value : undefined
}

function asNumber(input: Record<string, unknown>, key: string): number | undefined {
  const value = input[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function wrapFsError(error: unknown): ToolResult {
  if (error instanceof SandboxError) return fail(`error: ${error.message}`)
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return fail(`error: no such file or directory`)
    if (code === 'EISDIR') return fail(`error: path is a directory`)
    return fail(`error: ${error.message}`)
  }
  return fail(`error: ${String(error)}`)
}

/**
 * Walk the sandbox tree, collecting relative file paths. Bounded by
 * `MAX_SCAN_FILES` so a stray `npm install` cannot hang the loop.
 */
export function walkFiles(root: string): string[] {
  const out: string[] = []
  const stack: string[] = ['']
  while (stack.length > 0 && out.length < MAX_SCAN_FILES) {
    const rel = stack.pop()
    if (rel === undefined) break
    const abs = rel === '' ? root : join(root, rel)
    let entries: Dirent[]
    try {
      entries = readdirSync(abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(childRel)
      } else if (entry.isFile()) {
        out.push(childRel)
      }
      if (out.length >= MAX_SCAN_FILES) break
    }
  }
  return out.sort()
}

/** Translate a glob into a regex. Supports `**`, `*`, `?`, `{a,b}`. */
export function globToRegExp(pattern: string): RegExp {
  let re = ''
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**/` matches zero or more directories
        if (pattern[i + 2] === '/') {
          re += '(?:[^/]+/)*'
          i += 3
        } else {
          re += '.*'
          i += 2
        }
        continue
      }
      re += '[^/]*'
      i += 1
      continue
    }
    if (ch === '?') {
      re += '[^/]'
      i += 1
      continue
    }
    if (ch === '{') {
      const close = pattern.indexOf('}', i)
      if (close !== -1) {
        const options = pattern
          .slice(i + 1, close)
          .split(',')
          .map((part) => part.replace(/[.+^$(){}\[\]|\\]/g, '\\$&'))
        re += `(?:${options.join('|')})`
        i = close + 1
        continue
      }
    }
    re += ch !== undefined && '.+^$()[]|\\'.includes(ch) ? `\\${ch}` : (ch ?? '')
    i += 1
  }
  return new RegExp(`^${re}$`)
}

function isProbablyBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 4096)
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true
  }
  return false
}

export interface BuiltinToolDeps {
  /**
   * Subagent runner. Present only when the `subagent` ablation is enabled,
   * which is what makes the `task` tool disappear from the schema set rather
   * than merely being unused.
   */
  subagent?: (prompt: string, tools: string[]) => Promise<ToolResult>
}

export function createBuiltinTools(deps: BuiltinToolDeps = {}): ToolDef[] {
  const read: ToolDef = {
    name: 'read',
    description:
      'Read a UTF-8 text file. Returns numbered lines. Use offset/limit for large files.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the workspace root.' },
        offset: { type: 'number', description: '1-based first line to return.' },
        limit: { type: 'number', description: 'Maximum number of lines (default 2000).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    summarize: (input) => `read ${String(input.path ?? '')}`,
    async execute(input, ctx) {
      const path = asString(input, 'path')
      if (path === undefined) return fail('error: `path` is required')
      try {
        const abs = ctx.sandbox.resolve(path)
        const text = readFileSync(abs, 'utf8')
        const offset = Math.max(1, Math.floor(asNumber(input, 'offset') ?? 1))
        const limit = Math.max(1, Math.floor(asNumber(input, 'limit') ?? 2000))
        const all = text.split('\n')
        const slice = all.slice(offset - 1, offset - 1 + limit)
        if (slice.length === 0) {
          return ok(`(no lines in range; file has ${all.length} lines)`)
        }
        const body = slice.map((line, idx) => `${offset + idx}\t${line}`).join('\n')
        const suffix =
          offset - 1 + slice.length < all.length
            ? `\n…[showing lines ${offset}-${offset + slice.length - 1} of ${all.length}]`
            : ''
        return ok(body + suffix)
      } catch (error) {
        return wrapFsError(error)
      }
    },
  }

  const write: ToolDef = {
    name: 'write',
    description: 'Create or overwrite a file with the given content.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    summarize: (input) => `write ${String(input.path ?? '')}`,
    async execute(input, ctx) {
      const path = asString(input, 'path')
      const content = asString(input, 'content')
      if (path === undefined) return fail('error: `path` is required')
      if (content === undefined) return fail('error: `content` is required')
      try {
        const abs = ctx.sandbox.resolve(path)
        mkdirSync(dirname(abs), { recursive: true })
        const existed = existsSync(abs)
        writeFileSync(abs, content, 'utf8')
        const lines = content.split('\n').length
        return ok(`${existed ? 'overwrote' : 'created'} ${ctx.sandbox.relative(abs)} (${lines} lines)`)
      } catch (error) {
        return wrapFsError(error)
      }
    },
  }

  const edit: ToolDef = {
    name: 'edit',
    description:
      'Replace an exact string in a file. `old` must appear verbatim. Fails if it is absent or appears more than once, unless replaceAll is true.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        old: { type: 'string', description: 'Exact text to replace.' },
        new: { type: 'string', description: 'Replacement text.' },
        replaceAll: { type: 'boolean' },
      },
      required: ['path', 'old', 'new'],
      additionalProperties: false,
    },
    summarize: (input) => `edit ${String(input.path ?? '')}`,
    async execute(input, ctx) {
      const path = asString(input, 'path')
      const from = asString(input, 'old')
      const to = asString(input, 'new')
      if (path === undefined) return fail('error: `path` is required')
      if (from === undefined) return fail('error: `old` is required')
      if (to === undefined) return fail('error: `new` is required')
      if (from.length === 0) return fail('error: `old` must not be empty')
      try {
        const abs = ctx.sandbox.resolve(path)
        const text = readFileSync(abs, 'utf8')
        const occurrences = text.split(from).length - 1
        if (occurrences === 0) {
          return fail(
            `error: exact text not found in ${path}. Read the file first; \`old\` must match byte for byte.`,
          )
        }
        const replaceAll = input.replaceAll === true
        if (occurrences > 1 && !replaceAll) {
          return fail(
            `error: \`old\` appears ${occurrences} times in ${path}. Add surrounding context to make it unique, or pass replaceAll: true.`,
          )
        }
        const next = replaceAll ? text.split(from).join(to) : text.replace(from, to)
        writeFileSync(abs, next, 'utf8')
        return ok(`replaced ${replaceAll ? occurrences : 1} occurrence(s) in ${path}`)
      } catch (error) {
        return wrapFsError(error)
      }
    },
  }

  const bash: ToolDef = {
    name: 'bash',
    description:
      'Run a shell command in the workspace root. Returns exit code, stdout and stderr. Prefer structured tools for file edits.',
    inputSchema: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
      additionalProperties: false,
    },
    summarize: (input) => `bash ${String(input.command ?? '').slice(0, 80)}`,
    async execute(input, ctx) {
      const command = asString(input, 'command')
      if (command === undefined || command.trim().length === 0) {
        return fail('error: `command` is required')
      }
      try {
        const result = await ctx.sandbox.exec(command)
        const parts: string[] = [`exit=${result.code}${result.timedOut ? ' (timed out)' : ''}`]
        if (result.stdout.length > 0) parts.push(`stdout:\n${result.stdout}`)
        if (result.stderr.length > 0) parts.push(`stderr:\n${result.stderr}`)
        if (result.stdout.length === 0 && result.stderr.length === 0) parts.push('(no output)')
        return { ok: result.code === 0 && !result.timedOut, content: parts.join('\n') }
      } catch (error) {
        return wrapFsError(error)
      }
    },
  }

  const glob: ToolDef = {
    name: 'glob',
    description: 'List workspace files matching a glob pattern, e.g. `src/**/*.ts`.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    summarize: (input) => `glob ${String(input.pattern ?? '')}`,
    async execute(input, ctx) {
      const pattern = asString(input, 'pattern')
      if (pattern === undefined) return fail('error: `pattern` is required')
      const limit = Math.max(1, Math.floor(asNumber(input, 'limit') ?? 200))
      let regex: RegExp
      try {
        regex = globToRegExp(pattern)
      } catch {
        return fail(`error: invalid glob pattern: ${pattern}`)
      }
      const matches = walkFiles(ctx.sandbox.root).filter((file) => regex.test(file))
      if (matches.length === 0) return ok(`(no files match ${pattern})`)
      const shown = matches.slice(0, limit)
      const suffix =
        matches.length > shown.length ? `\n…[${matches.length - shown.length} more not shown]` : ''
      return ok(shown.join('\n') + suffix)
    },
  }

  const grep: ToolDef = {
    name: 'grep',
    description: 'Search file contents with a regular expression. Returns file:line:text.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JavaScript regular expression.' },
        glob: { type: 'string', description: 'Optional filename filter, e.g. `**/*.ts`.' },
        maxResults: { type: 'number' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    summarize: (input) => `grep ${String(input.pattern ?? '')}`,
    async execute(input, ctx) {
      const pattern = asString(input, 'pattern')
      if (pattern === undefined) return fail('error: `pattern` is required')
      let regex: RegExp
      try {
        regex = new RegExp(pattern)
      } catch (error) {
        return fail(`error: invalid regular expression: ${(error as Error).message}`)
      }
      const maxResults = Math.max(1, Math.floor(asNumber(input, 'maxResults') ?? MAX_GREP_MATCHES))
      const fileFilter = asString(input, 'glob')
      const filterRegex = fileFilter === undefined ? undefined : globToRegExp(fileFilter)

      const hits: string[] = []
      let scanned = 0
      let skippedLarge = 0

      for (const rel of walkFiles(ctx.sandbox.root)) {
        if (filterRegex !== undefined && !filterRegex.test(rel)) continue
        const abs = join(ctx.sandbox.root, rel)
        let stat
        try {
          stat = statSync(abs)
        } catch {
          continue
        }
        if (stat.size > MAX_FILE_BYTES) {
          skippedLarge += 1
          continue
        }
        scanned += 1
        const buf = readFileSync(abs)
        if (isProbablyBinary(buf)) continue
        const lines = buf.toString('utf8').split('\n')
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i]
          if (line === undefined) continue
          if (!regex.test(line)) continue
          hits.push(`${rel}:${i + 1}: ${truncateOutput(line, 300, 'head').text}`)
          if (hits.length >= maxResults) break
        }
        if (hits.length >= maxResults) break
      }

      if (hits.length === 0) {
        const note = skippedLarge > 0 ? ` (skipped ${skippedLarge} files over ${MAX_FILE_BYTES}B)` : ''
        return ok(`(no match for /${pattern}/ across ${scanned} files)${note}`)
      }
      const suffix = hits.length >= maxResults ? `\n…[stopped at ${maxResults} matches]` : ''
      return ok(hits.join('\n') + suffix)
    },
  }

  const tools: ToolDef[] = [read, write, edit, bash, glob, grep]

  return tools
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDef>()

  constructor(tools: readonly ToolDef[] = []) {
    for (const tool of tools) this.register(tool)
  }

  register(tool: ToolDef): void {
    if (this.tools.has(tool.name)) throw new Error(`duplicate tool: ${tool.name}`)
    this.tools.set(tool.name, tool)
  }

  get(name: string): ToolDef | undefined {
    return this.tools.get(name)
  }

  names(): string[] {
    return [...this.tools.keys()].sort()
  }

  all(): ToolDef[] {
    return [...this.tools.values()]
  }

  /**
   * Schemas to inject this step.
   *
   * `eager` sends everything (the naive baseline). `lazy` sends only the tool
   * index plus the schemas the model has explicitly loaded — the progressive
   * disclosure pattern, and the thing the ablation is trying to measure.
   */
  schemasFor(mode: 'eager' | 'lazy', loaded: ReadonlySet<string>): ToolSchema[] {
    const selected =
      mode === 'eager'
        ? this.all()
        : this.all().filter((tool) => tool.alwaysLoaded === true || loaded.has(tool.name))
    return selected.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }))
  }

  async execute(
    name: string,
    input: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const tool = this.tools.get(name)
    if (tool === undefined) {
      return fail(`error: unknown tool \`${name}\`. Available: ${this.names().join(', ')}`)
    }
    return await tool.execute(input, ctx)
  }
}

/**
 * The `task` tool, kept separate so it can be registered by whoever owns the
 * subagent runner (currently the loop) rather than baked into the builtin set.
 */
export function createSubagentTool(
  run: (prompt: string, tools: string[]) => Promise<ToolResult>,
): ToolDef {
  return {
    name: 'task',
    description:
      'Delegate a self-contained, read-heavy investigation to a subagent with its own fresh context window. Returns a summary only. The subagent cannot edit files.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Fully self-contained instructions.' },
        tools: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tool names the subagent may use (default: read, glob, grep).',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    summarize: (input) => `task ${String(input.prompt ?? '').slice(0, 60)}`,
    async execute(input) {
      const prompt = asString(input, 'prompt')
      if (prompt === undefined) return fail('error: `prompt` is required')
      const requested = Array.isArray(input.tools)
        ? input.tools.filter((t): t is string => typeof t === 'string')
        : ['read', 'glob', 'grep']
      return await run(prompt, requested)
    },
  }
}

/**
 * The subset a subagent may use. Enforced at composition time rather than by
 * instruction: the subagent's context simply does not contain `write`, `edit`
 * or `bash`, so there is nothing for it to misuse.
 */
export function createReadOnlyTools(): ToolDef[] {
  const allowed = new Set(['read', 'glob', 'grep'])
  return createBuiltinTools().filter((tool) => allowed.has(tool.name))
}
