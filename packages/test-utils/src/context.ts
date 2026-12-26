/**
 * Layer 1 mock Cordis Context with faithful event ordering (`prepend`),
 * `emit` / `serial` / `parallel` / `waterfall`, `effect` lifecycle cleanup,
 * reactive `inject`, `get` / `provide` / direct property mount, structured
 * `logger`, `fiber`, and `scope` helpers.
 *
 * @module @dsh-bunny/test-utils/context
 */

import type { MockContextLike, MockLogger } from './dsh-types.js'

/**
 * Optional hook a mock service can implement so accessing `scopedCtx.<service>`
 * binds the service to the calling scoped context (mirroring Cordis service
 * `this.ctx` binding).
 */
export const MOCK_SERVICE_BIND = Symbol.for('dsh-bunny.test-utils.bindContext')

export interface LogRecord {
  readonly level: 'info' | 'warn' | 'error' | 'debug'
  readonly namespace?: string
  readonly message: string
  readonly args: readonly unknown[]
}

export interface MockContextOptions {
  /** Initial services to mount on the context. */
  readonly services?: Record<string, unknown>
  /** Optional custom logger sink. */
  readonly onLog?: (record: LogRecord) => void
}

interface Hook {
  readonly event: string
  readonly callback: (...args: any[]) => any
  readonly scope: object | undefined
  readonly owner: ContextCore
  removed: boolean
}

interface PendingInject {
  readonly deps: readonly string[]
  readonly callback: (ctx: MockContext) => void | (() => void)
  readonly owner: ContextCore
  invoked: boolean
  disposed: boolean
  cleanup?: () => void
}

export interface MockContext extends MockContextLike {
  /** All captured log records emitted on this context hierarchy. */
  readonly logs: LogRecord[]
  /** Return active listener count for an event (useful for leak assertions). */
  listenerCount(event: string): number
  /** Parent scope target, if this is a nested scope. */
  readonly parentScope?: object
  /** Return the scope chain from nearest scope to root ancestor. */
  scopeChain(): object[]
  /** Override typed return of scope creators. */
  createScope(target: object, parentTarget?: object): MockContext
  forScope(target: object, parentTarget?: object): MockContext
}

/** Shared bus and service registry across root and scoped child contexts. */
interface SharedRoot {
  nextUid: number
  readonly hooks: Map<string, Hook[]>
  readonly services: Map<string, unknown>
  readonly pendingInjects: Set<PendingInject>
  readonly logs: LogRecord[]
  readonly scopeParents: WeakMap<object, object>
  readonly onLog?: (record: LogRecord) => void
}

const UNFILTERED_EVENTS = new Set<string>([
  'tools/change',
  'system-prompt/change',
  'domain/changed',
  'llm/adapters-updated',
  'llm/models-updated',
])

function formatLogMessage(args: readonly unknown[]): string {
  if (args.length === 0) return ''
  const [first, ...rest] = args
  if (typeof first !== 'string') {
    return args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
  }
  let idx = 0
  const formatted = first.replace(/%[sdj%]/g, (token) => {
    if (token === '%%') return '%'
    if (idx >= rest.length) return token
    const val = rest[idx++]
    if (token === '%d') return String(Number(val))
    if (token === '%j') return JSON.stringify(val)
    return String(val)
  })
  if (idx < rest.length) {
    return [formatted, ...rest.slice(idx).map(String)].join(' ')
  }
  return formatted
}

function createLogger(root: SharedRoot, namespace?: string): MockLogger {
  const push = (level: LogRecord['level'], args: unknown[]): void => {
    const record: LogRecord = {
      level,
      ...(namespace === undefined ? {} : { namespace }),
      message: formatLogMessage(args),
      args,
    }
    root.logs.push(record)
    root.onLog?.(record)
  }
  return {
    info: (...args: unknown[]) => push('info', args),
    warn: (...args: unknown[]) => push('warn', args),
    error: (...args: unknown[]) => push('error', args),
    debug: (...args: unknown[]) => push('debug', args),
    extend: (child: string) => createLogger(root, namespace ? `${namespace}:${child}` : child),
  }
}

function extractDeps(deps: readonly string[] | Record<string, unknown>): readonly string[] {
  if (Array.isArray(deps)) return deps
  const required: string[] = []
  for (const [name, spec] of Object.entries(deps)) {
    if (spec === true) {
      required.push(name)
    } else if (spec !== null && typeof spec === 'object' && (spec as { required?: boolean }).required !== false) {
      required.push(name)
    }
  }
  return required
}

function inferScopeFromArgs(args: readonly unknown[]): object | undefined {
  for (const arg of args) {
    if (arg !== null && typeof arg === 'object') {
      const obj = arg as Record<string, unknown>
      if (obj.agent !== null && typeof obj.agent === 'object') {
        return obj.agent as object
      }
      if (obj.scope !== null && typeof obj.scope === 'object') {
        return obj.scope as object
      }
    }
  }
  return undefined
}

function isGenerator(value: unknown): value is Generator<unknown, unknown, unknown> {
  return value !== null
    && typeof value === 'object'
    && typeof (value as { next?: unknown }).next === 'function'
    && typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function'
}

const RESERVED_PROPS = new Set<string | symbol>([
  'on',
  'once',
  'emit',
  'serial',
  'parallel',
  'waterfall',
  'effect',
  'inject',
  'get',
  'provide',
  'reflect',
  'logger',
  'fiber',
  'scopeTarget',
  'parentScope',
  'scopeChain',
  'createScope',
  'forScope',
  'dispose',
  'logs',
  'listenerCount',
  'then',
  Symbol.toStringTag,
])

class ContextCore {
  readonly root: SharedRoot
  readonly scopeTarget: object | undefined
  readonly parentScope: object | undefined
  readonly logger: MockLogger
  readonly fiber: { uid: number | null; dispose(): Promise<void> }
  private readonly disposers: Array<() => void | Promise<void>> = []
  private readonly children = new Set<ContextCore>()
  private disposed = false
  proxy!: MockContext

  constructor(root: SharedRoot, scopeTarget?: object, parentScope?: object) {
    this.root = root
    this.scopeTarget = scopeTarget
    this.parentScope = parentScope
    if (scopeTarget !== undefined && parentScope !== undefined) {
      root.scopeParents.set(scopeTarget, parentScope)
    }
    this.logger = createLogger(root)
    const uid = root.nextUid++
    this.fiber = {
      uid,
      dispose: () => this.dispose(),
    }
  }

  scopeChain(): object[] {
    const chain: object[] = []
    let cursor = this.scopeTarget
    const seen = new Set<object>()
    while (cursor !== undefined && !seen.has(cursor)) {
      seen.add(cursor)
      chain.push(cursor)
      cursor = this.root.scopeParents.get(cursor)
    }
    return chain
  }

  private scopeChainFor(target: object | undefined): Set<object> {
    const set = new Set<object>()
    let cursor = target
    while (cursor !== undefined && !set.has(cursor)) {
      set.add(cursor)
      cursor = this.root.scopeParents.get(cursor)
    }
    return set
  }

  private resolveHooks(event: string, args: readonly unknown[]): Hook[] {
    const list = this.root.hooks.get(event)
    if (!list || list.length === 0) return []
    const active = list.filter(h => !h.removed)
    if (UNFILTERED_EVENTS.has(event)) return active
    const target = this.scopeTarget ?? inferScopeFromArgs(args)
    if (target === undefined) {
      return active.filter(h => h.scope === undefined)
    }
    const chain = this.scopeChainFor(target)
    return active.filter(h => h.scope === undefined || chain.has(h.scope))
  }

  on(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void {
    if (this.disposed) {
      throw new Error(`cannot register listener for "${event}" on a disposed context`)
    }
    let list = this.root.hooks.get(event)
    if (!list) {
      list = []
      this.root.hooks.set(event, list)
    }
    const hook: Hook = {
      event,
      callback: listener,
      scope: this.scopeTarget,
      owner: this,
      removed: false,
    }
    if (options?.prepend) {
      list.unshift(hook)
    } else {
      list.push(hook)
    }
    const dispose = (): void => {
      if (hook.removed) return
      hook.removed = true
      const current = this.root.hooks.get(event)
      if (current) {
        const idx = current.indexOf(hook)
        if (idx >= 0) current.splice(idx, 1)
      }
    }
    this.disposers.push(dispose)
    return dispose
  }

  once(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void {
    const dispose = this.on(event, (...args: any[]) => {
      dispose()
      return listener(...args)
    }, options)
    return dispose
  }

  emit(event: string, ...args: any[]): void {
    const hooks = this.resolveHooks(event, args)
    const errors: unknown[] = []
    for (const hook of hooks) {
      if (hook.removed) continue
      try {
        hook.callback.apply(this.proxy, args)
      } catch (err) {
        errors.push(err)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, `multiple listeners failed for "${event}"`)
  }

  async serial(event: string, ...args: any[]): Promise<void> {
    const hooks = this.resolveHooks(event, args)
    for (const hook of hooks) {
      if (hook.removed) continue
      await hook.callback.apply(this.proxy, args)
    }
  }

  async parallel(event: string, ...args: any[]): Promise<void> {
    const hooks = this.resolveHooks(event, args)
    await Promise.all(hooks.map(hook => (hook.removed ? undefined : hook.callback.apply(this.proxy, args))))
  }

  waterfall<R = any>(event: string, ...rawArgs: any[]): R {
    const args = [...rawArgs]
    const last = args[args.length - 1]
    const hasInner = typeof last === 'function'
    const inner: () => any = hasInner ? args.pop() : () => undefined
    const hooks = this.resolveHooks(event, args)
    let index = 0
    const dispatch = (): any => {
      while (index < hooks.length && hooks[index]?.removed) index += 1
      const hook = hooks[index++]
      if (!hook) return inner()
      let called = false
      const next = (): any => {
        if (called) throw new Error('next() called multiple times')
        called = true
        return dispatch()
      }
      return hook.callback.apply(this.proxy, [...args, next])
    }
    return dispatch() as R
  }

  effect(
    callback: () => void | (() => void | Promise<void>) | Generator<(() => void | Promise<void>) | void, void, unknown>,
    _label?: string,
  ): () => void {
    if (this.disposed) {
      throw new Error('cannot register effect on a disposed context')
    }
    const cleanups: Array<() => void | Promise<void>> = []
    const result = callback()
    if (typeof result === 'function') {
      cleanups.push(result)
    } else if (isGenerator(result)) {
      for (const yielded of result) {
        if (typeof yielded === 'function') {
          cleanups.push(yielded)
        }
      }
    }
    let done = false
    const dispose = (): void => {
      if (done) return
      done = true
      for (let i = cleanups.length - 1; i >= 0; i -= 1) {
        const fn = cleanups[i]
        if (fn) void fn()
      }
    }
    this.disposers.push(dispose)
    return dispose
  }

  inject(
    deps: readonly string[] | Record<string, unknown>,
    callback: (ctx: MockContext) => void | (() => void),
  ): () => void {
    if (this.disposed) {
      throw new Error('cannot call inject on a disposed context')
    }
    const required = extractDeps(deps)
    const entry: PendingInject = {
      deps: required,
      callback,
      owner: this,
      invoked: false,
      disposed: false,
    }
    this.root.pendingInjects.add(entry)
    this.tryFlushInject(entry)
    const dispose = (): void => {
      if (entry.disposed) return
      entry.disposed = true
      this.root.pendingInjects.delete(entry)
      entry.cleanup?.()
    }
    this.disposers.push(dispose)
    return dispose
  }

  private tryFlushInject(entry: PendingInject): void {
    if (entry.invoked || entry.disposed || entry.owner.disposed) return
    if (entry.deps.every(name => this.root.services.has(name))) {
      entry.invoked = true
      const cleanup = entry.callback(entry.owner.proxy)
      if (typeof cleanup === 'function') {
        entry.cleanup = cleanup
      }
    }
  }

  private flushAllInjects(): void {
    for (const entry of [...this.root.pendingInjects]) {
      this.tryFlushInject(entry)
    }
  }

  get<T = any>(service: string): T | undefined {
    const raw = this.root.services.get(service)
    if (raw === undefined) return undefined
    return this.bindService(raw) as T
  }

  provide(name: string, value: unknown, check?: () => boolean): () => void {
    if (check !== undefined && typeof check !== 'function') {
      throw new TypeError(
        `ctx.provide(${JSON.stringify(name)}, value, check): Cordis 4.2 expects an optional check function () => boolean (got ${typeof check})`,
      )
    }
    this.root.services.set(name, value)
    if (check === undefined || check()) {
      this.flushAllInjects()
    }
    const dispose = (): void => {
      if (this.root.services.get(name) === value) {
        this.root.services.delete(name)
      }
    }
    this.disposers.push(dispose)
    return dispose
  }

  bindService(raw: unknown): unknown {
    if (raw !== null && typeof raw === 'object' && MOCK_SERVICE_BIND in raw) {
      const binder = (raw as Record<symbol, (ctx: MockContext) => unknown>)[MOCK_SERVICE_BIND]
      if (typeof binder === 'function') {
        return binder(this.proxy)
      }
    }
    return raw
  }

  createScope(target: object, parentTarget?: object): MockContext {
    const parent = parentTarget ?? this.scopeTarget
    const childCore = new ContextCore(this.root, target, parent)
    const childProxy = wrapCore(childCore)
    this.children.add(childCore)
    return childProxy
  }

  listenerCount(event: string): number {
    return (this.root.hooks.get(event) ?? []).filter(h => !h.removed).length
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.fiber.uid = null
    for (const child of [...this.children]) {
      await child.dispose()
    }
    this.children.clear()
    for (let i = this.disposers.length - 1; i >= 0; i -= 1) {
      const fn = this.disposers[i]
      if (fn) await fn()
    }
    this.disposers.length = 0
  }
}

function wrapCore(core: ContextCore): MockContext {
  const api: Record<string, unknown> = {
    on: core.on.bind(core),
    once: core.once.bind(core),
    emit: core.emit.bind(core),
    serial: core.serial.bind(core),
    parallel: core.parallel.bind(core),
    waterfall: core.waterfall.bind(core),
    effect: core.effect.bind(core),
    inject: core.inject.bind(core),
    get: core.get.bind(core),
    provide: core.provide.bind(core),
    reflect: {
      provide: core.provide.bind(core),
    },
    createScope: core.createScope.bind(core),
    forScope: core.createScope.bind(core),
    scopeChain: core.scopeChain.bind(core),
    listenerCount: core.listenerCount.bind(core),
    dispose: core.dispose.bind(core),
    logger: core.logger,
    fiber: core.fiber,
    scopeTarget: core.scopeTarget,
    parentScope: core.parentScope,
    logs: core.root.logs,
  }

  const proxy = new Proxy(api as MockContext, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop in target) {
        return Reflect.get(target, prop, receiver)
      }
      if (typeof prop === 'string' && core.root.services.has(prop)) {
        return core.get(prop)
      }
      return Reflect.get(target, prop, receiver)
    },
    set(target, prop, value) {
      if (typeof prop === 'string' && !RESERVED_PROPS.has(prop)) {
        core.provide(prop, value)
        return true
      }
      Reflect.set(target, prop, value)
      return true
    },
    has(target, prop) {
      if (prop in target) return true
      if (typeof prop === 'string' && core.root.services.has(prop)) return true
      return false
    },
  })

  core.proxy = proxy
  return proxy
}

/**
 * Create a Layer 1 mock Cordis context with full event bus, lifecycle, reactive
 * service injection, scoping, and log capture.
 */
export function createMockContext(options: MockContextOptions = {}): MockContext {
  const root: SharedRoot = {
    nextUid: 1,
    hooks: new Map(),
    services: new Map(),
    pendingInjects: new Set(),
    logs: [],
    scopeParents: new WeakMap(),
    onLog: options.onLog,
  }
  const core = new ContextCore(root)
  const ctx = wrapCore(core)
  if (options.services) {
    for (const [name, svc] of Object.entries(options.services)) {
      ctx.provide(name, svc)
    }
  }
  return ctx
}
