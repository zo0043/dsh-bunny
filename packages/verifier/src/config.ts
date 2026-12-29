/**
 * Schemastery `.volatile()` configuration schema and live-unwrapping reader
 * for `@dsh-bunny/verifier`.
 *
 * @module @dsh-bunny/verifier/config
 */

import z from '@deepseek-ai/schemastery'
import type {
  Config as BunnyVerifierConfig,
  ConfigInput,
  ResolvedConfig,
  ReworkSeverityThreshold,
  VerifierIsolation,
  VerifierMode,
} from './types.js'

/** Live-editable Cordis plugin config interface (co-exported with `Config` schema). */
export type Config = BunnyVerifierConfig

/** Default configuration values for `@dsh-bunny/verifier`. */
export const DEFAULT_CONFIG: ResolvedConfig = Object.freeze({
  enabled: true,
  mode: 'on-workspace-changes',
  isolation: 'ephemeral-agent',
  maxSilentReworks: 2,
  readOnlyTools: Object.freeze(['read', 'grep', 'glob', 'ls']),
  verifierProvider: undefined,
  verifierModel: undefined,
  checkCommands: Object.freeze([]),
  checkTimeoutMs: 30_000,
  blindToAssistantProse: true,
  reworkOnSeverity: 'blocker',
  runChecksInParallel: false,
})

const VALID_MODES = new Set<VerifierMode>(['always', 'on-workspace-changes', 'manual'])
const VALID_ISOLATIONS = new Set<VerifierIsolation>(['ephemeral-agent', 'subagent-caller'])
const VALID_REWORK_SEVERITIES = new Set<ReworkSeverityThreshold>(['blocker', 'warning'])

/**
 * Schemastery schema for `@dsh-bunny/verifier`.
 *
 * Every live-editable field carries `.volatile()` so DeepSeek Harness Settings
 * (`volatileForm(Config)`) can edit verification settings live without remounting.
 */
export const Config = z.object({
  enabled: z.boolean()
    .default(DEFAULT_CONFIG.enabled)
    .description('Enable automatic two-step delivery verification on turn-stopping.')
    .volatile(),
  mode: z.union(['always', 'on-workspace-changes', 'manual'] as const)
    .default(DEFAULT_CONFIG.mode)
    .description('When automatic verification triggers: always, only when workspace changes/deliverables occurred, or manual only.')
    .volatile(),
  isolation: z.union(['ephemeral-agent', 'subagent-caller'] as const)
    .default(DEFAULT_CONFIG.isolation)
    .description('Isolation mode for the independent read-only Verifier agent.')
    .volatile(),
  maxSilentReworks: z.number()
    .step(1)
    .min(0)
    .max(5)
    .default(DEFAULT_CONFIG.maxSilentReworks)
    .description('Maximum number of silent agent.steer rework cycles per turn before settling with failed verification.')
    .volatile(),
  readOnlyTools: z.array(z.string())
    .default([...DEFAULT_CONFIG.readOnlyTools])
    .description('Allowlist of read-only tool names available to the isolated Verifier agent.')
    .volatile(),
  verifierProvider: z.string()
    .description('Optional LLM provider override for the isolated Verifier agent.')
    .volatile(),
  verifierModel: z.string()
    .description('Optional LLM model override for the isolated Verifier agent.')
    .volatile(),
  checkCommands: z.array(z.string())
    .default([])
    .description('Optional Step-1 deterministic shell commands run before invoking the LLM Verifier.')
    .volatile(),
  checkTimeoutMs: z.number()
    .step(1)
    .min(1000)
    .default(DEFAULT_CONFIG.checkTimeoutMs)
    .description('Timeout in milliseconds for each Step-1 deterministic check command.')
    .volatile(),
  blindToAssistantProse: z.boolean()
    .default(DEFAULT_CONFIG.blindToAssistantProse)
    .description('Omit the Lead agent\'s last assistant reply prose from the Verifier prompt and anchor on the original user prompt instead to prevent confirmation bias.')
    .volatile(),
  reworkOnSeverity: z.union(['blocker', 'warning'] as const)
    .default(DEFAULT_CONFIG.reworkOnSeverity)
    .description('Minimum finding severity that triggers silent rework when structured findings are returned.')
    .volatile(),
  runChecksInParallel: z.boolean()
    .default(DEFAULT_CONFIG.runChecksInParallel)
    .description('Run Step-1 deterministic checkCommands concurrently via Promise.all instead of sequentially.')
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

function readInteger(
  raw: unknown,
  fallback: number,
  bounds: { min?: number; max?: number } = {},
): number {
  const val = unwrapValue<unknown>(raw)
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
  let num = Math.trunc(val)
  if (bounds.min !== undefined && num < bounds.min) num = bounds.min
  if (bounds.max !== undefined && num > bounds.max) num = bounds.max
  return num
}

function readOptionalString(raw: unknown): string | undefined {
  const val = unwrapValue<unknown>(raw)
  if (typeof val !== 'string') return undefined
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function readStringArray(raw: unknown, fallback: readonly string[]): readonly string[] {
  const val = unwrapValue<unknown>(raw)
  if (!Array.isArray(val)) return [...fallback]
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of val) {
    const unwrapped = unwrapValue<unknown>(item)
    if (typeof unwrapped !== 'string') continue
    const trimmed = unwrapped.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function readMode(raw: unknown): VerifierMode {
  const val = unwrapValue<unknown>(raw)
  return typeof val === 'string' && VALID_MODES.has(val as VerifierMode)
    ? (val as VerifierMode)
    : DEFAULT_CONFIG.mode
}

function readIsolation(raw: unknown): VerifierIsolation {
  const val = unwrapValue<unknown>(raw)
  return typeof val === 'string' && VALID_ISOLATIONS.has(val as VerifierIsolation)
    ? (val as VerifierIsolation)
    : DEFAULT_CONFIG.isolation
}

function readReworkSeverity(raw: unknown): ReworkSeverityThreshold {
  const val = unwrapValue<unknown>(raw)
  return typeof val === 'string' && VALID_REWORK_SEVERITIES.has(val as ReworkSeverityThreshold)
    ? (val as ReworkSeverityThreshold)
    : DEFAULT_CONFIG.reworkOnSeverity
}

/**
 * Resolve a live snapshot of `@dsh-bunny/verifier` configuration.
 *
 * Accepts Cordis per-field `Volatile<T>` objects, a root `Volatile<T>`,
 * a plain partial JS object (e.g. Layer 1 tests), or `undefined`.
 */
export function readConfig(config: ConfigInput): ResolvedConfig {
  const root = unwrapValue<Record<string, unknown>>(config)
  if (root === undefined || root === null || typeof root !== 'object') {
    return {
      ...DEFAULT_CONFIG,
      readOnlyTools: [...DEFAULT_CONFIG.readOnlyTools],
      checkCommands: [...DEFAULT_CONFIG.checkCommands],
    }
  }

  return {
    enabled: readBoolean(root.enabled, DEFAULT_CONFIG.enabled),
    mode: readMode(root.mode),
    isolation: readIsolation(root.isolation),
    maxSilentReworks: readInteger(root.maxSilentReworks, DEFAULT_CONFIG.maxSilentReworks, {
      min: 0,
      max: 5,
    }),
    readOnlyTools: readStringArray(root.readOnlyTools, DEFAULT_CONFIG.readOnlyTools),
    verifierProvider: readOptionalString(root.verifierProvider),
    verifierModel: readOptionalString(root.verifierModel),
    checkCommands: readStringArray(root.checkCommands, DEFAULT_CONFIG.checkCommands),
    checkTimeoutMs: readInteger(root.checkTimeoutMs, DEFAULT_CONFIG.checkTimeoutMs, {
      min: 1000,
    }),
    blindToAssistantProse: readBoolean(
      root.blindToAssistantProse,
      DEFAULT_CONFIG.blindToAssistantProse,
    ),
    reworkOnSeverity: readReworkSeverity(root.reworkOnSeverity),
    runChecksInParallel: readBoolean(
      root.runChecksInParallel,
      DEFAULT_CONFIG.runChecksInParallel,
    ),
  }
}
