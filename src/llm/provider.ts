/**
 * Model access.
 *
 * One provider interface, two implementations:
 *
 * - `OpenAiCompatProvider` — any `/chat/completions` endpoint (OpenAI, DeepSeek,
 *   Together, a local vLLM…). Real runs for the results table.
 * - `ScriptedProvider` — a deterministic, offline "model" that replays a fixed
 *   plan. This is what CI uses: it exercises the loop, the log, resume and
 *   compaction without a network call or an API key. An ablation lab whose
 *   mechanics cannot be tested without spending money is not testable.
 */

import type { Message, ToolUse, Usage } from '../core/types.ts'
import { textOf, toolUsesOf } from '../core/types.ts'
import type { ToolSchema } from '../harness/tools.ts'

export interface LlmRequest {
  model: string
  /** Complete conversation, including the system prompt as its first message. */
  messages: Message[]
  tools: ToolSchema[]
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
}

export interface LlmResponse {
  text: string
  toolUses: ToolUse[]
  usage: Usage
  finishReason: string
}

export interface LlmProvider {
  readonly name: string
  complete(request: LlmRequest): Promise<LlmResponse>
}

/** A step in a scripted plan: either text, or a batch of tool calls. */
export type ScriptedTurn =
  | { kind: 'text'; text: string }
  | { kind: 'tools'; toolUses: { name: string; input: Record<string, unknown> }[] }

export class ScriptedExhaustedError extends Error {
  constructor(step: number) {
    super(`scripted provider ran out of plan at step ${step}`)
    this.name = 'ScriptedExhaustedError'
  }
}

/**
 * Replays a plan. Useful both as a test double and as a way to *characterise*
 * the harness: the same plan under two configurations isolates the harness's
 * contribution from the model's.
 */
export class ScriptedProvider implements LlmProvider {
  readonly name = 'scripted'
  private step = 0
  private readonly plan: readonly ScriptedTurn[]
  /** Token accounting is synthetic but deterministic. */
  private readonly inputPerCall: number

  constructor(plan: readonly ScriptedTurn[], options: { inputPerCall?: number } = {}) {
    this.plan = plan
    this.inputPerCall = options.inputPerCall ?? 1_000
  }

  get steps(): number {
    return this.step
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const index = this.step
    this.step += 1
    const turn = this.plan[index]
    if (turn === undefined) throw new ScriptedExhaustedError(index)

    const promptChars = JSON.stringify(request.messages).length
    const usage: Usage = {
      inputTokens: this.inputPerCall + Math.ceil(promptChars / 4),
      outputTokens: 0,
    }

    if (turn.kind === 'text') {
      usage.outputTokens = Math.ceil(turn.text.length / 4)
      return { text: turn.text, toolUses: [], usage, finishReason: 'stop' }
    }

    const toolUses: ToolUse[] = turn.toolUses.map((use, i) => ({
      id: `call_${index}_${i}`,
      name: use.name,
      input: use.input,
    }))
    usage.outputTokens = 40
    return { text: '', toolUses, usage, finishReason: 'tool_calls' }
  }
}

export interface ScriptRoute {
  /** Substring that must appear in the conversation to select this plan. */
  match: string
  plan: readonly ScriptedTurn[]
}

/**
 * Routes a scripted plan by inspecting the conversation.
 *
 * Needed as soon as a run spawns subagents: parent and child share one provider
 * instance but must replay different plans. Routes are checked in order, so put
 * the *parent's* marker first — a parent's history eventually contains the
 * child's prompt (inside the `task` tool call), but never the reverse.
 */
export class RoutedScriptedProvider implements LlmProvider {
  readonly name = 'scripted-routed'
  private readonly routes: { route: ScriptRoute; provider: ScriptedProvider }[]

  constructor(routes: readonly ScriptRoute[]) {
    if (routes.length === 0) throw new Error('at least one scripted route is required')
    this.routes = routes.map((route) => ({ route, provider: new ScriptedProvider(route.plan) }))
  }

  private haystack(request: LlmRequest): string {
    return request.messages
      .map((message) =>
        message.blocks
          .map((block) => {
            if (block.type === 'text') return block.text
            if (block.type === 'tool_result') return block.content
            return ''
          })
          .join(' '),
      )
      .join('\n')
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const text = this.haystack(request)
    const found = this.routes.find((candidate) => text.includes(candidate.route.match))
    if (found === undefined) {
      throw new Error(
        `no scripted route matched; expected one of: ${this.routes.map((r) => r.route.match).join(' | ')}`,
      )
    }
    return await found.provider.complete(request)
  }
}

export class ProviderError extends Error {
  readonly status: number
  readonly body: string

  constructor(message: string, status: number, body: string) {
    super(message)
    this.name = 'ProviderError'
    this.status = status
    this.body = body
  }
}

export interface OpenAiCompatOptions {
  baseUrl: string
  apiKey: string
  /** Extra headers, e.g. for gateways that need them. */
  headers?: Record<string, string>
}

interface OpenAiToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: OpenAiToolCall[]
  tool_call_id?: string
}

function toOpenAiMessages(messages: readonly Message[]): OpenAiMessage[] {
  const out: OpenAiMessage[] = []

  for (const message of messages) {
    if (message.role === 'system') {
      const text = textOf(message)
      if (text.trim().length > 0) out.push({ role: 'system', content: text })
      continue
    }
    if (message.role === 'tool') {
      for (const block of message.blocks) {
        if (block.type !== 'tool_result') continue
        out.push({
          role: 'tool',
          tool_call_id: block.toolUseId,
          content: block.ok ? block.content : `ERROR: ${block.content}`,
        })
      }
      continue
    }
    if (message.role === 'assistant') {
      const uses = toolUsesOf(message)
      const text = textOf(message)
      if (uses.length === 0) {
        out.push({ role: 'assistant', content: text })
        continue
      }
      out.push({
        role: 'assistant',
        content: text.length > 0 ? text : null,
        tool_calls: uses.map((use) => ({
          id: use.id,
          type: 'function',
          function: { name: use.name, arguments: JSON.stringify(use.input) },
        })),
      })
      continue
    }
    out.push({ role: 'user', content: textOf(message) })
  }
  return out
}

export class OpenAiCompatProvider implements LlmProvider {
  readonly name: string
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly headers: Record<string, string>

  constructor(options: OpenAiCompatOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.apiKey = options.apiKey
    this.headers = options.headers ?? {}
    this.name = `openai-compat:${new URL(this.baseUrl).host}`
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: toOpenAiMessages(request.messages),
      temperature: request.temperature ?? 0,
      stream: false,
    }
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      }))
      body.tool_choice = 'auto'
    }

    const timeout = AbortSignal.timeout(180_000)
    const signal =
      request.signal === undefined ? timeout : AbortSignal.any([request.signal, timeout])

    let response: Response
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
          ...this.headers,
        },
        body: JSON.stringify(body),
        signal,
      })
    } catch (error) {
      throw new ProviderError(
        `request failed: ${(error as Error).message}`,
        0,
        '',
      )
    }

    const raw = await response.text()
    if (!response.ok) {
      throw new ProviderError(
        `http ${response.status} from ${this.baseUrl}`,
        response.status,
        raw.slice(0, 2_000),
      )
    }

    let parsed: {
      choices?: {
        message?: {
          content?: string | null
          tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[]
        }
        finish_reason?: string
      }[]
      usage?: { prompt_tokens?: number; completion_tokens?: number }
    }
    try {
      parsed = JSON.parse(raw) as typeof parsed
    } catch {
      throw new ProviderError('provider returned non-JSON body', response.status, raw.slice(0, 2_000))
    }

    const choice = parsed.choices?.[0]
    const message = choice?.message
    const toolUses: ToolUse[] = []
    for (const [index, call] of (message?.tool_calls ?? []).entries()) {
      const name = call.function?.name
      if (name === undefined) continue
      let input: Record<string, unknown> = {}
      const args = call.function?.arguments ?? '{}'
      try {
        const decoded = JSON.parse(args) as unknown
        if (decoded !== null && typeof decoded === 'object' && !Array.isArray(decoded)) {
          input = decoded as Record<string, unknown>
        }
      } catch {
        input = { __parseError: args.slice(0, 500) }
      }
      toolUses.push({ id: call.id ?? `call_${index}`, name, input })
    }

    return {
      text: message?.content ?? '',
      toolUses,
      usage: {
        inputTokens: parsed.usage?.prompt_tokens ?? 0,
        outputTokens: parsed.usage?.completion_tokens ?? 0,
      },
      finishReason: choice?.finish_reason ?? 'unknown',
    }
  }
}

export interface ProviderEnv {
  baseUrl?: string
  apiKey?: string
  /** Accepted for symmetry; providers do not need it, the harness passes it per request. */
  model?: string
}

/** Build a provider from environment variables, or explain what is missing. */
export function providerFromEnv(env: ProviderEnv = {}): LlmProvider {
  const baseUrl = env.baseUrl ?? process.env.HARNESS_BASE_URL ?? 'https://api.deepseek.com/v1'
  const apiKey = env.apiKey ?? process.env.HARNESS_API_KEY ?? ''
  if (apiKey.trim().length === 0) {
    throw new Error(
      'no API key. Set HARNESS_API_KEY (and optionally HARNESS_BASE_URL / HARNESS_MODEL), ' +
        'or run with --provider scripted to exercise the harness offline.',
    )
  }
  // `.env.example` is meant to be copied, and a sweep that runs on the
  // placeholder fails 198 times with the same 401 instead of once with a
  // sentence. See docs/rerun.md.
  if (apiKey.trim() === 'sk-replace-me') {
    throw new Error(
      'HARNESS_API_KEY is still the placeholder from .env.example. ' +
        'Put a real key in .env (gitignored) or export HARNESS_API_KEY.',
    )
  }
  return new OpenAiCompatProvider({ baseUrl, apiKey })
}

export function modelFromEnv(fallback = 'deepseek-chat'): string {
  return process.env.HARNESS_MODEL ?? fallback
}
