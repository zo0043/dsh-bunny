/**
 * Shared test & config helpers for Layer 1 tests:
 * - `volatile(initial)` with `.get()` / `.set(next)` matching `@deepseek-ai/cosmokit` Volatile semantics
 * - `snapshot(config)` recursive unwrapper for Volatile handles and plain objects
 * - `canonicalJson(value)` deterministic JSON serializer with deep sorted keys
 * - `sha256(input)` SHA-256 hex digest
 * - `deepFreeze(value)` recursive freeze helper
 * - `createUserMessage(input)` frozen DSH UserMessage factory
 * - `delegationDepthOf(agent)` exact DSH delegation depth calculation
 *
 * @module @dsh-bunny/test-utils/helpers
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Agent, ContentBlock, MessageSource, UnwrapVolatile, UserMessage, Volatile, VolatileHandle, VolatileSnapshot } from './dsh-types.js'

/** Shared Cosmokit volatile write symbol so `cosmokit.isVolatile()` recognizes our handle. */
const COSMOKIT_VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** Internal tag for our test-utils volatile handle. */
const TEST_VOLATILE_TAG = Symbol.for('dsh-bunny.test-utils.volatile')

function freezeSnapshot<T>(value: T, ancestors = new Set<object>()): VolatileSnapshot<T> {
  if (typeof value === 'function') {
    throw new TypeError('volatile config cannot contain functions')
  }
  if (value === null || typeof value !== 'object') {
    return value as VolatileSnapshot<T>
  }
  if (ancestors.has(value)) {
    throw new TypeError('volatile config cannot contain cycles')
  }
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      return Object.freeze(value.map(item => freezeSnapshot(item, ancestors))) as VolatileSnapshot<T>
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError('volatile config objects must be plain objects or arrays')
    }
    const entries = Object.entries(value).map(([k, v]) => [k, freezeSnapshot(v, ancestors)] as const)
    return Object.freeze(Object.fromEntries(entries)) as VolatileSnapshot<T>
  } finally {
    ancestors.delete(value)
  }
}

/**
 * Create a mutable test `Volatile<T>` handle matching `@deepseek-ai/cosmokit`
 * Volatile semantics (`get()` returns an immutable snapshot, `set(next)` updates it
 * live, and `cosmokit.isVolatile(handle)` returns `true`).
 */
export function volatile<T>(initial: T): VolatileHandle<T> {
  let current: VolatileSnapshot<T> = freezeSnapshot(initial)
  const handle = {
    get: (): VolatileSnapshot<T> => current,
    set: (next: T): void => {
      current = freezeSnapshot(next)
    },
    [COSMOKIT_VOLATILE_WRITE]: (next: unknown): void => {
      current = freezeSnapshot(next as T)
    },
    [TEST_VOLATILE_TAG]: true,
  }
  return Object.freeze(handle) as VolatileHandle<T>
}

/**
 * Check whether `value` is a Cosmokit `Volatile` handle or a test-utils `volatile()` handle.
 */
export function isVolatileLike(value: unknown): value is Volatile<unknown> {
  if (value === null || typeof value !== 'object') return false
  if (COSMOKIT_VOLATILE_WRITE in value || TEST_VOLATILE_TAG in value) return true
  // Duck-type fallback: an object whose only own enumerable property is `get: Function`
  const keys = Object.keys(value)
  return keys.length === 1 && keys[0] === 'get' && typeof (value as { get?: unknown }).get === 'function'
}

/**
 * Recursively unwrap any `Volatile<T>` handles (either at the root config level
 * or on individual object fields) into plain detached JS values.
 * Plain objects pass through cleanly, matching `dsh-smart-retry` + `dsh-settings`.
 */
export function snapshot<T>(config: T): UnwrapVolatile<T> {
  if (isVolatileLike(config)) {
    return snapshot(config.get()) as UnwrapVolatile<T>
  }
  if (Array.isArray(config)) {
    return config.map(item => snapshot(item)) as UnwrapVolatile<T>
  }
  if (config !== null && typeof config === 'object') {
    const proto = Object.getPrototypeOf(config)
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(config)) {
        out[k] = snapshot(v)
      }
      return out as UnwrapVolatile<T>
    }
  }
  return config as UnwrapVolatile<T>
}

/**
 * Deterministic canonical JSON serialization with lexicographically sorted object keys.
 * Undefined object properties are omitted (matching `JSON.stringify`).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? 'null' : serialized
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  const parts: string[] = []
  for (const key of keys) {
    const v = obj[key]
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue
    parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`)
  }
  return `{${parts.join(',')}}`
}

/**
 * Compute lowercase hexadecimal SHA-256 digest of a UTF-8 string or byte buffer.
 */
export function sha256(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex')
}

/**
 * Deeply freeze an object graph in place.
 */
export function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value as object)) return value
  seen.add(value as object)
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen)
  } else {
    for (const key of Reflect.ownKeys(value as object)) {
      const prop = Reflect.get(value as object, key)
      deepFreeze(prop, seen)
    }
  }
  return Object.freeze(value)
}

/**
 * Create a frozen DSH-compatible `UserMessage`.
 * Accepts either a plain string or `{ content, source?, id? }`.
 */
export function createUserMessage(
  input: string | { readonly content: readonly ContentBlock[]; readonly source?: MessageSource; readonly id?: string },
  source: MessageSource = { kind: 'user' },
): UserMessage {
  if (typeof input === 'string') {
    return deepFreeze({
      id: randomUUID(),
      role: 'user' as const,
      content: [{ type: 'text' as const, text: input }],
      source,
    })
  }
  return deepFreeze({
    id: input.id ?? randomUUID(),
    role: 'user' as const,
    content: structuredClone(input.content) as ContentBlock[],
    source: structuredClone(input.source ?? source),
  })
}

/**
 * Compute an agent's monotone delegation depth, matching DSH
 * `@deepseek-ai/dsh-subagent` `delegationDepthOf(agent)`.
 */
export function delegationDepthOf(agent: Pick<Agent, 'options' | 'session'>): number {
  const runtime = agent.options?.subagentDepth
  if (runtime !== undefined && (!Number.isSafeInteger(runtime) || runtime < 0 || Object.is(runtime, -0))) {
    throw new Error('agent subagentDepth must be a non-negative safe integer')
  }
  return Math.max(agent.session?.header?.delegationDepth ?? 0, runtime ?? 0)
}
