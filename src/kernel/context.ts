/**
 * A small service kernel.
 *
 * The whole point of this file is one sentence: **every registration is a
 * reversible side effect.** A plugin contributes services and cleanup
 * functions to a scoped context; dropping the scope removes exactly what that
 * plugin added and nothing else.
 *
 * That is what makes "the loop itself is a plugin" true rather than decorative
 * — swapping the loop is not a special case, it is the same mechanism as
 * swapping the tool set.
 *
 * Deliberately not implemented: hot reload, a config-file loader, decorators,
 * dynamic `import()` of third-party plugins. Those are distribution problems;
 * this project is about whether the seams hold.
 */

import type { ServiceMap } from './services.ts'

export type Disposer = () => void | Promise<void>

export type ServiceKey = keyof ServiceMap

export class ServiceMissingError extends Error {
  readonly key: ServiceKey

  constructor(key: ServiceKey, hint: string) {
    super(`service unavailable: \`${String(key)}\`${hint.length > 0 ? ` — ${hint}` : ''}`)
    this.name = 'ServiceMissingError'
    this.key = key
  }
}

export class Context {
  private readonly parent: Context | null
  private readonly services = new Map<ServiceKey, unknown>()
  private readonly children: Context[] = []
  private readonly cleanups: Disposer[] = []
  private disposed = false

  constructor(parent: Context | null = null) {
    this.parent = parent
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  /** Keys provided by this exact context (not inherited). */
  ownKeys(): ServiceKey[] {
    return [...this.services.keys()]
  }

  /**
   * Register a service. Returns the disposer that removes it, which is also
   * registered for scope teardown, so callers never have to remember to call it.
   */
  provide<K extends ServiceKey>(key: K, value: ServiceMap[K]): Disposer {
    if (this.disposed) throw new Error(`cannot provide \`${String(key)}\`: context is disposed`)
    if (this.services.has(key)) throw new Error(`service already provided: \`${String(key)}\``)
    this.services.set(key, value)
    const dispose: Disposer = () => {
      if (this.services.get(key) === value) this.services.delete(key)
    }
    this.cleanups.push(dispose)
    return dispose
  }

  /** Remove a service registered on this context. Used by targeted teardown. */
  unprovide(key: ServiceKey): void {
    this.services.delete(key)
  }

  /** Look the service up here, then in ancestors. */
  require<K extends ServiceKey>(key: K, hint = ''): ServiceMap[K] {
    let node: Context | null = this
    while (node !== null) {
      const found = node.services.get(key)
      if (found !== undefined) return found as ServiceMap[K]
      node = node.parent
    }
    throw new ServiceMissingError(key, hint)
  }

  has(key: ServiceKey): boolean {
    let node: Context | null = this
    while (node !== null) {
      if (node.services.has(key)) return true
      node = node.parent
    }
    return false
  }

  /** Register a cleanup that runs when this scope is disposed. */
  effect(cleanup: Disposer): Disposer {
    if (this.disposed) throw new Error('cannot register an effect on a disposed context')
    this.cleanups.push(cleanup)
    return cleanup
  }

  /** A nested scope whose disposal unwinds only its own registrations. */
  scope(): Context {
    const child = new Context(this)
    this.children.push(child)
    this.cleanups.push(() => child.dispose())
    return child
  }

  /** Unwind children, then this context's own registrations, newest first. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const children = [...this.children].reverse()
    this.children.length = 0
    for (const child of children) await child.dispose()
    const cleanups = [...this.cleanups].reverse()
    this.cleanups.length = 0
    for (const cleanup of cleanups) await cleanup()
    this.services.clear()
  }
}

export type Plugin<Config = undefined> = {
  name: string
  /** One line for `hlab plugins`; describes what this plugin contributes. */
  provides: ServiceKey[]
  apply(ctx: Context, config: Config): void | Disposer | Promise<void | Disposer>
}

export class Kernel {
  readonly root = new Context()
  private readonly loaded: { name: string; provides: ServiceKey[] }[] = []

  /**
   * Apply one plugin to the shared root context.
   *
   * Plugins resolve services *upward*, so they have to share one context tree —
   * a plugin registered in a sibling scope would be invisible to its consumers.
   * What each plugin contributed is recorded by diffing the service keys, which
   * is what makes `unuse` able to undo exactly that plugin's registrations.
   */
  async use<C>(plugin: Plugin<C>, config: C): Promise<void> {
    const before = new Set(this.root.ownKeys())
    const result = await plugin.apply(this.root, config)
    if (typeof result === 'function') this.root.effect(result)
    const added = this.root.ownKeys().filter((key) => !before.has(key))
    this.loaded.push({ name: plugin.name, provides: added })
  }

  /** Undo one plugin's registrations without disturbing the rest. */
  async unuse(name: string): Promise<void> {
    const index = this.loaded.findIndex((entry) => entry.name === name)
    if (index === -1) throw new Error(`plugin not loaded: ${name}`)
    const [entry] = this.loaded.splice(index, 1)
    for (const key of entry?.provides ?? []) this.root.unprovide(key)
  }

  /** The composed tree, in application order. */
  describe(): { name: string; provides: ServiceKey[] }[] {
    return [...this.loaded]
  }

  async dispose(): Promise<void> {
    await this.root.dispose()
  }
}
