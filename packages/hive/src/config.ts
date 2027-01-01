/**
 * Schemastery `.volatile()` configuration schema and live snapshot reader
 * for `@dsh-bunny/hive`.
 *
 * @module @dsh-bunny/hive/config
 */

import z from '@deepseek-ai/schemastery'
import type { Config, ConfigInput, ResolvedConfig } from './types.js'

/** Default maximum seats permitted in a single Hive room. */
export const DEFAULT_MAX_SEATS_PER_ROOM = 6

/** Default read-only tool allowlist for `think-independently` seats. */
export const DEFAULT_INDEPENDENT_THINK_TOOL_ALLOWLIST: readonly string[] = Object.freeze([
  'read',
  'grep',
  'glob',
  'ls',
])

/** Default timeout (ms) before a suspended child approval relay ticket auto-denies. */
export const DEFAULT_APPROVAL_RELAY_TIMEOUT_MS = 120_000

/** Default maximum completed Hive rooms retained in durable storage (0 disables cap). */
export const DEFAULT_MAX_RETAINED_ROOMS = 100

const COSMOKIT_VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
const TEST_VOLATILE_TAG = Symbol.for('dsh-bunny.test-utils.volatile')

const VOLATILE_DUCK_KEYS = new Set(['get', 'set', 'subscribe', 'on', 'off'])

function isVolatileLike(value: unknown): value is { get(): unknown } {
  if (value === null || typeof value !== 'object') return false
  if (typeof (value as { get?: unknown }).get !== 'function') return false
  if (COSMOKIT_VOLATILE_WRITE in value || TEST_VOLATILE_TAG in value) {
    return true
  }
  const keys = Object.keys(value)
  return keys.length >= 1 && keys.every(k => VOLATILE_DUCK_KEYS.has(k))
}

function unwrap<T>(value: unknown, fallback: T): T {
  const resolved = isVolatileLike(value) ? value.get() : value
  return resolved === undefined ? fallback : (resolved as T)
}

function unwrapStringArray(value: unknown, fallback: readonly string[]): readonly string[] {
  const resolved = isVolatileLike(value) ? value.get() : value
  if (!Array.isArray(resolved)) return fallback
  return resolved.filter((item): item is string => typeof item === 'string')
}

export interface RawConfig {
  maxSeatsPerRoom?: number
  independentThinkToolAllowlist?: string[]
  approvalRelayTimeoutMs?: number
  enforceSeatWriteScope?: boolean
  escalateChildApprovalsToIm?: boolean
  maxRetainedRooms?: number
}

/**
 * Schemastery plugin configuration with `.volatile()` on all 6 live-editable fields
 * so operators can tune Hive room limits, retention, and approval relay policies in
 * Settings UI without remounting the plugin.
 */
export const ConfigSchema: z<RawConfig, Config> = z.object({
  maxSeatsPerRoom: z.number()
    .step(1)
    .min(2)
    .max(16)
    .default(DEFAULT_MAX_SEATS_PER_ROOM)
    .volatile()
    .description('Maximum number of seats permitted in a single Hive room (2..16).'),
  independentThinkToolAllowlist: z.array(z.string())
    .default([...DEFAULT_INDEPENDENT_THINK_TOOL_ALLOWLIST])
    .volatile()
    .description('Strict read-only tool allowlist granted to think-independently seats.'),
  approvalRelayTimeoutMs: z.number()
    .step(1)
    .min(5000)
    .default(DEFAULT_APPROVAL_RELAY_TIMEOUT_MS)
    .volatile()
    .description('Milliseconds to keep a child seat suspended waiting for hive_seat_approve before timing out and denying.'),
  enforceSeatWriteScope: z.boolean()
    .default(true)
    .volatile()
    .description('Enforce hard pre-execution write-scope containment checks for file-modifying tools run by Hive seats.'),
  escalateChildApprovalsToIm: z.boolean()
    .default(false)
    .volatile()
    .description('Also escalate pending child seat approval tickets via ctx.im when an IM service is mounted.'),
  maxRetainedRooms: z.number()
    .step(1)
    .min(0)
    .default(DEFAULT_MAX_RETAINED_ROOMS)
    .volatile()
    .description('Maximum completed Hive rooms retained in durable storage (set to 0 to disable automatic room pruning).'),
})

/** Read a live snapshot of all Hive configuration fields, unwrapping any `Volatile<T>` handles. */
export function readConfig(raw: ConfigInput | undefined): ResolvedConfig {
  const root = isVolatileLike(raw)
    ? (raw.get() as Record<string, unknown> | undefined)
    : (raw as Record<string, unknown> | undefined)
  const source = root ?? {}

  const rawMaxSeats = unwrap<number>(source.maxSeatsPerRoom, DEFAULT_MAX_SEATS_PER_ROOM)
  const maxSeatsPerRoom = Number.isSafeInteger(rawMaxSeats) && rawMaxSeats >= 2 && rawMaxSeats <= 16
    ? rawMaxSeats
    : DEFAULT_MAX_SEATS_PER_ROOM

  const rawTimeout = unwrap<number>(source.approvalRelayTimeoutMs, DEFAULT_APPROVAL_RELAY_TIMEOUT_MS)
  const approvalRelayTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.floor(rawTimeout)
    : DEFAULT_APPROVAL_RELAY_TIMEOUT_MS

  const rawMaxRetained = unwrap<number>(source.maxRetainedRooms, DEFAULT_MAX_RETAINED_ROOMS)
  const maxRetainedRooms = typeof rawMaxRetained === 'number' && Number.isFinite(rawMaxRetained)
    ? Math.max(0, Math.floor(rawMaxRetained))
    : DEFAULT_MAX_RETAINED_ROOMS

  return {
    maxSeatsPerRoom,
    independentThinkToolAllowlist: unwrapStringArray(
      source.independentThinkToolAllowlist,
      DEFAULT_INDEPENDENT_THINK_TOOL_ALLOWLIST,
    ),
    approvalRelayTimeoutMs,
    enforceSeatWriteScope: Boolean(unwrap<boolean>(source.enforceSeatWriteScope, true)),
    escalateChildApprovalsToIm: Boolean(unwrap<boolean>(source.escalateChildApprovalsToIm, false)),
    maxRetainedRooms,
  }
}
