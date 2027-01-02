/**
 * Schemastery `.volatile()` configuration schema and live snapshot reader
 * for `@dsh-bunny/heartbeat`.
 *
 * Every field carries `.volatile()` so DSH Settings (`volatileForm(Config)`)
 * can tune interruption budgets, quiet hours, and timer intervals live without
 * remounting the plugin.
 *
 * @module @dsh-bunny/heartbeat/config
 */

import z from '@deepseek-ai/schemastery'
import type { Config, ConfigInput, ResolvedConfig } from './types.js'

/** Default resolved configuration for `@dsh-bunny/heartbeat`. */
export const DEFAULT_CONFIG: ResolvedConfig = Object.freeze({
  enabled: true,
  intervalMs: 0,
  maxInterruptionsPerHour: 6,
  quietHours: '',
  quietHoursTimezone: '',
  allowCriticalDuringQuietHours: true,
  deliverToIm: false,
  targetSessionId: '',
  targetChatKey: '',
  maxDigestEntries: 100,
  digestTtlMs: 0,
})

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

function clampNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const floored = Math.floor(value)
  return floored < 0 ? 0 : floored
}

export interface RawConfig {
  enabled?: boolean
  intervalMs?: number
  maxInterruptionsPerHour?: number
  quietHours?: string
  quietHoursTimezone?: string
  allowCriticalDuringQuietHours?: boolean
  deliverToIm?: boolean
  targetSessionId?: string
  targetChatKey?: string
  maxDigestEntries?: number
  digestTtlMs?: number
}

/**
 * Schemastery plugin configuration with `.volatile()` on all live-editable fields.
 */
export const ConfigSchema: z<RawConfig, Config> = z.object({
  enabled: z.boolean()
    .default(DEFAULT_CONFIG.enabled)
    .volatile()
    .description('Enable silent-by-default proactive attention monitoring and 4-check interruption gating.'),
  intervalMs: z.number()
    .step(1)
    .min(0)
    .default(DEFAULT_CONFIG.intervalMs)
    .volatile()
    .description('Periodic background check interval in milliseconds. Set to 0 to disable the background timer (on-demand checks only).'),
  maxInterruptionsPerHour: z.number()
    .step(1)
    .min(0)
    .default(DEFAULT_CONFIG.maxInterruptionsPerHour)
    .volatile()
    .description('Maximum proactive interruptions allowed within a rolling 60-minute window. Set to 0 to route all items to Digest.'),
  quietHours: z.string()
    .default(DEFAULT_CONFIG.quietHours)
    .volatile()
    .description('Quiet-hours window in HH:MM-HH:MM format (e.g. "22:00-08:00" with overnight wrap-around). Leave empty to disable quiet hours.'),
  quietHoursTimezone: z.string()
    .default(DEFAULT_CONFIG.quietHoursTimezone)
    .volatile()
    .description('Optional IANA timezone (e.g. "America/Los_Angeles", "Asia/Singapore") for quiet-hours evaluation. Defaults to host local timezone when empty.'),
  allowCriticalDuringQuietHours: z.boolean()
    .default(DEFAULT_CONFIG.allowCriticalDuringQuietHours)
    .volatile()
    .description('Allow critical-severity security or outbound-reconcile alerts to bypass quiet hours.'),
  deliverToIm: z.boolean()
    .default(DEFAULT_CONFIG.deliverToIm)
    .volatile()
    .description('When true and a target chat/session plus IM service are available, deliver passed interruptions via im.sendMarkdown.'),
  targetSessionId: z.string()
    .default(DEFAULT_CONFIG.targetSessionId)
    .volatile()
    .description('Optional target session ID for autonomous periodic Work Ledger checks and IM delivery.'),
  targetChatKey: z.string()
    .default(DEFAULT_CONFIG.targetChatKey)
    .volatile()
    .description('Optional explicit IM chat key for autonomous periodic IM alert delivery when deliverToIm is true.'),
  maxDigestEntries: z.number()
    .step(1)
    .min(0)
    .default(DEFAULT_CONFIG.maxDigestEntries)
    .volatile()
    .description('Maximum number of entries retained in the durable digest queue (oldest/lowest-priority evicted first). Set to 0 for unlimited.'),
  digestTtlMs: z.number()
    .step(1)
    .min(0)
    .default(DEFAULT_CONFIG.digestTtlMs)
    .volatile()
    .description('Optional time-to-live in milliseconds for queued digest entries. Set to 0 to disable TTL eviction.'),
})

/** Read a live snapshot of all heartbeat configuration fields, unwrapping any `Volatile<T>` handles. */
export function readConfig(raw: ConfigInput): ResolvedConfig {
  const root = isVolatileLike(raw)
    ? (raw.get() as Record<string, unknown> | undefined)
    : (raw as Record<string, unknown> | undefined)
  const source = root ?? {}

  const rawEnabled = unwrap<unknown>(source.enabled, DEFAULT_CONFIG.enabled)
  const rawIntervalMs = unwrap<unknown>(source.intervalMs, DEFAULT_CONFIG.intervalMs)
  const rawBudget = unwrap<unknown>(source.maxInterruptionsPerHour, DEFAULT_CONFIG.maxInterruptionsPerHour)
  const rawQuietHours = unwrap<unknown>(source.quietHours, DEFAULT_CONFIG.quietHours)
  const rawQuietHoursTimezone = unwrap<unknown>(source.quietHoursTimezone, DEFAULT_CONFIG.quietHoursTimezone)
  const rawAllowCritical = unwrap<unknown>(
    source.allowCriticalDuringQuietHours,
    DEFAULT_CONFIG.allowCriticalDuringQuietHours,
  )
  const rawDeliverToIm = unwrap<unknown>(source.deliverToIm, DEFAULT_CONFIG.deliverToIm)
  const rawTargetSessionId = unwrap<unknown>(source.targetSessionId, DEFAULT_CONFIG.targetSessionId)
  const rawTargetChatKey = unwrap<unknown>(source.targetChatKey, DEFAULT_CONFIG.targetChatKey)
  const rawMaxDigestEntries = unwrap<unknown>(source.maxDigestEntries, DEFAULT_CONFIG.maxDigestEntries)
  const rawDigestTtlMs = unwrap<unknown>(source.digestTtlMs, DEFAULT_CONFIG.digestTtlMs)

  return {
    enabled: typeof rawEnabled === 'boolean' ? rawEnabled : DEFAULT_CONFIG.enabled,
    intervalMs: clampNonNegativeInt(rawIntervalMs, DEFAULT_CONFIG.intervalMs),
    maxInterruptionsPerHour: clampNonNegativeInt(rawBudget, DEFAULT_CONFIG.maxInterruptionsPerHour),
    quietHours: typeof rawQuietHours === 'string' ? rawQuietHours.trim() : DEFAULT_CONFIG.quietHours,
    quietHoursTimezone: typeof rawQuietHoursTimezone === 'string'
      ? rawQuietHoursTimezone.trim()
      : DEFAULT_CONFIG.quietHoursTimezone,
    allowCriticalDuringQuietHours: typeof rawAllowCritical === 'boolean'
      ? rawAllowCritical
      : DEFAULT_CONFIG.allowCriticalDuringQuietHours,
    deliverToIm: typeof rawDeliverToIm === 'boolean' ? rawDeliverToIm : DEFAULT_CONFIG.deliverToIm,
    targetSessionId: typeof rawTargetSessionId === 'string'
      ? rawTargetSessionId.trim()
      : DEFAULT_CONFIG.targetSessionId,
    targetChatKey: typeof rawTargetChatKey === 'string'
      ? rawTargetChatKey.trim()
      : DEFAULT_CONFIG.targetChatKey,
    maxDigestEntries: clampNonNegativeInt(rawMaxDigestEntries, DEFAULT_CONFIG.maxDigestEntries),
    digestTtlMs: clampNonNegativeInt(rawDigestTtlMs, DEFAULT_CONFIG.digestTtlMs),
  }
}
