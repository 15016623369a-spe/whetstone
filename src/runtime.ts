/**
 * The composition layer.
 *
 * A harness is not a class with options — it is an **ordered list of plugins**
 * applied to a kernel. This file holds the stock plugins and the named
 * compositions the CLI and the ablation matrix use.
 *
 * The interesting consequence for the lab: an ablation can now *replace an
 * implementation* rather than flip a flag. `baseline` does not run the ordinary
 * compactor with `mode: 'off'`; it composes a compactor that never compacts.
 * The loop cannot tell the difference, which is the whole point.
 */

import { assembleContext } from './harness/context.ts'
import type {
  AgentLoop,
  AgentLoopFactory,
  Compactor,
  ContextEngine,
  EnvironmentProvider,
  ToolSource,
} from './kernel/services.ts'
import { Kernel } from './kernel/context.ts'
import type { Plugin } from './kernel/context.ts'
import { DEFAULT_CONFIG, DEFAULT_BUDGET, harnessLoop } from './harness/loop.ts'
import type { HarnessConfig } from './harness/loop.ts'
import { planCompaction } from './harness/compact.ts'
import { Sandbox } from './harness/sandbox.ts'
import { createBuiltinTools } from './harness/tools.ts'
import type { LlmProvider } from './llm/provider.ts'
import type { SessionLog } from './core/session.ts'

/* ------------------------------------------------------------- provisions -- */

export function llmPlugin(provider: LlmProvider): Plugin<undefined> {
  return {
    name: `llm/${provider.name}`,
    provides: ['llm'],
    apply(ctx) {
      ctx.provide('llm', provider)
    },
  }
}

export function toolsPlugin(source: ToolSource = { name: 'builtin', tools: () => createBuiltinTools() }): Plugin<undefined> {
  return {
    name: `tools/${source.name}`,
    provides: ['tools'],
    apply(ctx) {
      ctx.provide('tools', source)
    },
  }
}

export function environmentPlugin(timeoutMs = 30_000): Plugin<undefined> {
  const provider: EnvironmentProvider = {
    name: 'local',
    create: (root) => new Sandbox(root, { timeoutMs }),
  }
  return {
    name: 'environment/local',
    provides: ['environment'],
    apply(ctx) {
      ctx.provide('environment', provider)
    },
  }
}

export function loopPlugin(factory: AgentLoopFactory = harnessLoop): Plugin<undefined> {
  return {
    name: `loop/${factory.name}`,
    provides: ['loop'],
    apply(ctx) {
      ctx.provide('loop', factory)
    },
  }
}

/* ------------------------------------------------------------ replaceables -- */

/** The real compactor: deterministic, extractive, step-aligned. */
export const extractiveCompactor: Compactor = {
  name: 'extractive',
  plan: (events, config, approxContextTokens) =>
    planCompaction(events, config, approxContextTokens),
}

/**
 * A compactor that never compacts. Used as the baseline so the comparison is
 * "different implementation", not "same implementation, early return".
 */
export const nullCompactor: Compactor = {
  name: 'none',
  plan: () => undefined,
}

export function compactionPlugin(kind: 'extractive' | 'none'): Plugin<undefined> {
  const compactor = kind === 'extractive' ? extractiveCompactor : nullCompactor
  return {
    name: `compaction/${compactor.name}`,
    provides: ['compactor'],
    apply(ctx) {
      ctx.provide('compactor', compactor)
    },
  }
}

/** The real context engine: projects the log, then trims to budget. */
export const defaultContextEngine: ContextEngine = {
  name: 'default',
  assemble: (input) => assembleContext(input),
}

/**
 * A context engine that ignores the budget entirely. Again a real alternative
 * implementation rather than a conditional inside the default one.
 */
export const naiveContextEngine: ContextEngine = {
  name: 'naive',
  assemble: (input) => assembleContext({ ...input, mode: 'flat' }),
}

export function contextPlugin(kind: 'default' | 'naive'): Plugin<undefined> {
  const engine = kind === 'naive' ? naiveContextEngine : defaultContextEngine
  return {
    name: `context/${engine.name}`,
    provides: ['contextEngine'],
    apply(ctx) {
      ctx.provide('contextEngine', engine)
    },
  }
}

/* ------------------------------------------------------------ composition -- */

export interface CompositionOptions {
  provider: LlmProvider
  compactor?: 'extractive' | 'none'
  context?: 'default' | 'naive'
  tools?: ToolSource
  loop?: AgentLoopFactory
  environmentTimeoutMs?: number
}

export interface Composition {
  /** Ordered: later plugins may override earlier ones' services. */
  plugins: Plugin<undefined>[]
  labels: string[]
}

export function composition(options: CompositionOptions): Composition {
  const plugins: Plugin<undefined>[] = [
    llmPlugin(options.provider),
    toolsPlugin(options.tools),
    environmentPlugin(options.environmentTimeoutMs ?? 30_000),
    compactionPlugin(options.compactor ?? 'extractive'),
    contextPlugin(options.context ?? 'default'),
    loopPlugin(options.loop),
  ]
  return { plugins, labels: plugins.map((plugin) => plugin.name) }
}

/* ---------------------------------------------------------------- runtime -- */

export interface CreateAgentOptions {
  /** Where the session log is written. */
  log: SessionLog
  /** The sandbox root for this agent. */
  workspace: string
  composition: Composition
  config?: Partial<HarnessConfig> & { model: string }
  onEvent?: Parameters<AgentLoopFactory['create']>[0]['onEvent']
}

export interface AgentRuntime {
  loop: AgentLoop
  kernel: Kernel
  config: HarnessConfig
  dispose(): Promise<void>
}

/**
 * Compose the plugins, then ask the `loop` service to build the agent.
 *
 * Note that nothing here constructs a `Harness`. The runtime does not know which
 * loop it is running; it asks the kernel.
 */
export async function createAgent(options: CreateAgentOptions): Promise<AgentRuntime> {
  const kernel = new Kernel()
  for (const plugin of options.composition.plugins) {
    await kernel.use(plugin, undefined)
  }

  const config: HarnessConfig = { ...DEFAULT_CONFIG, budget: DEFAULT_BUDGET, ...options.config }
  const loop = kernel.root.require('loop', 'the composition produced no loop').create({
    log: options.log,
    ctx: kernel.root,
    workspace: options.workspace,
    config,
    ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
  })

  return {
    loop,
    kernel,
    config,
    dispose: async () => {
      await kernel.dispose()
    },
  }
}
