/**
 * Schemastery `.volatile()` configuration schema and live-unwrapping reader
 * for `@dsh-bunny/state`.
 *
 * @module @dsh-bunny/state/config
 */

import z from '@deepseek-ai/schemastery'
import type { Config as BunnyStateConfig, ConfigInput, ResolvedConfig } from './types.js'

/** Live-editable Cordis plugin config interface (co-exported with `Config` schema). */
export type Config = BunnyStateConfig

/** Default configuration values for `@dsh-bunny/state`. */
export const DEFAULT_CONFIG: ResolvedConfig = Object.freeze({
  enabled: true,
  softCompactRatio: 0.6,
  softCooldownSteps: 3,
  autoCaptureEvidence: true,
  maxLedgerContextChars: 4000,
  softSummarizeIfPruneInsufficient: false,
  minPruneSavingsChars: 4000,
  contextOffloadMaxEntries: 64,
  personalMemoryEnabled: true,
  maxMemoryContextChars: 1500,
  autoConsolidateEpisodes: true,
  requireHumanApprovalForMemoryUnquarantine: true,
})

/**
 * Schemastery schema for `@dsh-bunny/state`.
 *
 * Every live-editable field carries `.volatile()` so DeepSeek Harness Settings
 * can edit thresholds and feature toggles at runtime without remounting the plugin.
 */
export const Config = z.object({
  enabled: z.boolean()
    .default(DEFAULT_CONFIG.enabled)
    .description('Enable Work Ledger context injection and 0.6E early soft compaction.')
    .volatile(),
  softCompactRatio: z.number()
    .min(0.2)
    .max(0.78)
    .default(DEFAULT_CONFIG.softCompactRatio)
    .description('Context pressure ratio (0.20–0.78) that triggers early model-free soft pruning before 0.80 hard compaction.')
    .volatile(),
  softCooldownSteps: z.number()
    .step(1)
    .min(1)
    .default(DEFAULT_CONFIG.softCooldownSteps)
    .description('Minimum steps between early soft-pruning passes within the same turn.')
    .volatile(),
  autoCaptureEvidence: z.boolean()
    .default(DEFAULT_CONFIG.autoCaptureEvidence)
    .description('Automatically record file paths from successful write/edit/patch/present tool results into the Work Ledger.')
    .volatile(),
  maxLedgerContextChars: z.number()
    .step(1)
    .min(500)
    .default(DEFAULT_CONFIG.maxLedgerContextChars)
    .description('Maximum character budget for the dynamic Work Ledger prompt context.')
    .volatile(),
  softSummarizeIfPruneInsufficient: z.boolean()
    .default(DEFAULT_CONFIG.softSummarizeIfPruneInsufficient)
    .description('When true, attempt a balanced partial region compaction if model-free pruning leaves context above softCompactRatio.')
    .volatile(),
  minPruneSavingsChars: z.number()
    .step(1)
    .min(0)
    .default(DEFAULT_CONFIG.minPruneSavingsChars)
    .description('Minimum estimated prunable character savings required before running early soft tool-result pruning (protects provider KV prefix cache from tiny prunes).')
    .volatile(),
  contextOffloadMaxEntries: z.number()
    .step(1)
    .min(1)
    .default(DEFAULT_CONFIG.contextOffloadMaxEntries)
    .description('Maximum number of offloaded context artifacts retained per session (FIFO eviction when exceeded).')
    .volatile(),
  personalMemoryEnabled: z.boolean()
    .default(DEFAULT_CONFIG.personalMemoryEnabled)
    .description('Enable Three-Tier Personal Memory storage, recall, and scoped lazy prompt context injection.')
    .volatile(),
  maxMemoryContextChars: z.number()
    .step(1)
    .min(200)
    .default(DEFAULT_CONFIG.maxMemoryContextChars)
    .description('Maximum character budget (>= 200) for the scoped Personal Memory prompt context.')
    .volatile(),
  autoConsolidateEpisodes: z.boolean()
    .default(DEFAULT_CONFIG.autoConsolidateEpisodes)
    .description('Automatically consolidate an episodic memory record when verification settles as passed or failed on a ledger with a non-empty goal.')
    .volatile(),
  requireHumanApprovalForMemoryUnquarantine: z.boolean()
    .default(DEFAULT_CONFIG.requireHumanApprovalForMemoryUnquarantine)
    .description('Require explicit human confirmation before approving or rejecting quarantined memories via bunny_memory_approve_quarantined.')
    .volatile(),
})

const COSMOKIT_VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
const TEST_VOLATILE_TAG = Symbol.for('dsh-bunny.test-utils.volatile')

function isVolatileLike(value: unknown): value is { get(): unknown } {
  if (value === null || typeof value !== 'object') return false
  if (COSMOKIT_VOLATILE_WRITE in value || TEST_VOLATILE_TAG in value) {
    return typeof (value as { get?: unknown }).get === 'function'
  }
  const keys = Object.keys(value)
  return keys.length === 1 && keys[0] === 'get' && typeof (value as { get?: unknown }).get === 'function'
}

function unwrapValue<T>(value: unknown): T | undefined {
  let cursor = value
  let depth = 0
  while (isVolatileLike(cursor) && depth < 4) {
    cursor = cursor.get()
    depth += 1
  }
  return cursor as T | undefined
}

function readBoolean(raw: unknown, fallback: boolean): boolean {
  const val = unwrapValue<unknown>(raw)
  return typeof val === 'boolean' ? val : fallback
}

function readNumber(
  raw: unknown,
  fallback: number,
  bounds: { min?: number; max?: number; integer?: boolean } = {},
): number {
  const val = unwrapValue<unknown>(raw)
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
  let num = bounds.integer ? Math.trunc(val) : val
  if (bounds.min !== undefined && num < bounds.min) num = bounds.min
  if (bounds.max !== undefined && num > bounds.max) num = bounds.max
  return num
}

/**
 * Resolve a live snapshot of `@dsh-bunny/state` configuration.
 *
 * Accepts Cordis per-field `Volatile<T>` config objects, a root `Volatile<T>`,
 * a plain partial JS object (e.g. Layer 1 tests), or `undefined`.
 */
export function readConfig(config: ConfigInput): ResolvedConfig {
  const root = unwrapValue<Record<string, unknown>>(config)
  if (root === undefined || root === null || typeof root !== 'object') {
    return { ...DEFAULT_CONFIG }
  }
  return {
    enabled: readBoolean(root.enabled, DEFAULT_CONFIG.enabled),
    softCompactRatio: readNumber(root.softCompactRatio, DEFAULT_CONFIG.softCompactRatio, {
      min: 0.2,
      max: 0.78,
    }),
    softCooldownSteps: readNumber(root.softCooldownSteps, DEFAULT_CONFIG.softCooldownSteps, {
      min: 1,
      integer: true,
    }),
    autoCaptureEvidence: readBoolean(root.autoCaptureEvidence, DEFAULT_CONFIG.autoCaptureEvidence),
    maxLedgerContextChars: readNumber(root.maxLedgerContextChars, DEFAULT_CONFIG.maxLedgerContextChars, {
      min: 1,
      integer: true,
    }),
    softSummarizeIfPruneInsufficient: readBoolean(
      root.softSummarizeIfPruneInsufficient,
      DEFAULT_CONFIG.softSummarizeIfPruneInsufficient,
    ),
    minPruneSavingsChars: readNumber(root.minPruneSavingsChars, DEFAULT_CONFIG.minPruneSavingsChars, {
      min: 0,
      integer: true,
    }),
    contextOffloadMaxEntries: readNumber(
      root.contextOffloadMaxEntries,
      DEFAULT_CONFIG.contextOffloadMaxEntries,
      {
        min: 1,
        integer: true,
      },
    ),
    personalMemoryEnabled: readBoolean(
      root.personalMemoryEnabled,
      DEFAULT_CONFIG.personalMemoryEnabled,
    ),
    maxMemoryContextChars: readNumber(
      root.maxMemoryContextChars,
      DEFAULT_CONFIG.maxMemoryContextChars,
      {
        min: 200,
        integer: true,
      },
    ),
    autoConsolidateEpisodes: readBoolean(
      root.autoConsolidateEpisodes,
      DEFAULT_CONFIG.autoConsolidateEpisodes,
    ),
    requireHumanApprovalForMemoryUnquarantine: readBoolean(
      root.requireHumanApprovalForMemoryUnquarantine,
      DEFAULT_CONFIG.requireHumanApprovalForMemoryUnquarantine,
    ),
  }
}
