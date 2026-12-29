/**
 * Schemastery `.volatile()` configuration schema and live-unwrapping reader
 * for `@dsh-bunny/steward`.
 *
 * @module @dsh-bunny/steward/config
 */

import z from '@deepseek-ai/schemastery'
import type {
  Config as BunnyStewardConfig,
  ConfigInput,
  InboxPolicy,
  OutboxLevel,
  ResolvedConfig,
} from './types.js'

/** Live-editable Cordis plugin config interface (co-exported with `Config` schema). */
export type Config = BunnyStewardConfig

const VALID_INBOX_POLICIES: ReadonlySet<string> = new Set(['permissive', 'guarded', 'strict'])
const VALID_OUTBOX_LEVELS: ReadonlySet<string> = new Set(['L0', 'L1', 'L2'])

/** Default configuration values for `@dsh-bunny/steward` matching RFC Section 3.3 + P1-5 Adaptive Scrutiny. */
export const DEFAULT_CONFIG: ResolvedConfig = Object.freeze({
  alwaysOn: true,
  maxAutoNudgesPerTurn: 3,
  inboxPolicy: 'guarded',
  outboxDefaultLevel: 'L1',
  outboxToolOverrides: Object.freeze({}),
  requireVerificationBeforeOutboxDeliverable: true,
  enableSessionAllowlist: true,
  maxInterruptionsPerHour: 20,
})

/**
 * Schemastery schema for `@dsh-bunny/steward`.
 *
 * All 8 live-editable fields carry `.volatile()` so DeepSeek Harness Settings
 * (`volatileForm(Config)`) can edit policies and thresholds at runtime without
 * remounting the plugin.
 */
export const Config: z<Partial<ResolvedConfig>, Config> = z.object({
  alwaysOn: z.boolean()
    .default(DEFAULT_CONFIG.alwaysOn)
    .description('Enable Always-On attention nudging on turn-stopping when required Work Ledger planSteps remain unfinished.')
    .volatile(),
  maxAutoNudgesPerTurn: z.number()
    .step(1)
    .min(0)
    .max(20)
    .default(DEFAULT_CONFIG.maxAutoNudgesPerTurn)
    .description('Maximum automatic unfinished-plan nudges per turn before yielding control to prevent infinite loops.')
    .volatile(),
  inboxPolicy: z.union(['permissive', 'guarded', 'strict'] as const)
    .default(DEFAULT_CONFIG.inboxPolicy)
    .description('Inbox 3-level gating mode: permissive (pass through), guarded (annotate external + block injections), strict (also block external input during rework/strict lock).')
    .volatile(),
  outboxDefaultLevel: z.union(['L0', 'L1', 'L2'] as const)
    .default(DEFAULT_CONFIG.outboxDefaultLevel)
    .description('Default Outbox gating level for deliverable/external tools not explicitly overridden.')
    .volatile(),
  outboxToolOverrides: z.dict(z.union(['L0', 'L1', 'L2'] as const))
    .default({})
    .description('Exact or *-glob per-tool Outbox level overrides (L0 allow, L1 ask/relay, L2 deny).')
    .volatile(),
  requireVerificationBeforeOutboxDeliverable: z.boolean()
    .default(DEFAULT_CONFIG.requireVerificationBeforeOutboxDeliverable)
    .description('Block deliverable/external publish tools when the session ledger has evidencePaths or unverified mutations and verification is not current.')
    .volatile(),
  enableSessionAllowlist: z.boolean()
    .default(DEFAULT_CONFIG.enableSessionAllowlist)
    .description('Allow session-scoped L1 tool approvals to suppress repeated confirmation prompts (always bypassed for privileged admin tools or when Lethal Trifecta taint is active).')
    .volatile(),
  maxInterruptionsPerHour: z.number()
    .step(1)
    .min(0)
    .default(DEFAULT_CONFIG.maxInterruptionsPerHour)
    .description('Maximum hourly non-critical interruption budget per session (0 = unlimited).')
    .volatile(),
}) as unknown as z<Partial<ResolvedConfig>, Config>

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

function readInt(raw: unknown, fallback: number, min: number, max: number): number {
  const val = unwrapValue<unknown>(raw)
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
  const intVal = Math.trunc(val)
  if (intVal < min) return min
  if (intVal > max) return max
  return intVal
}

function readInboxPolicy(raw: unknown, fallback: InboxPolicy): InboxPolicy {
  const val = unwrapValue<unknown>(raw)
  return typeof val === 'string' && VALID_INBOX_POLICIES.has(val)
    ? (val as InboxPolicy)
    : fallback
}

function readOutboxLevel(raw: unknown, fallback: OutboxLevel): OutboxLevel {
  const val = unwrapValue<unknown>(raw)
  return typeof val === 'string' && VALID_OUTBOX_LEVELS.has(val)
    ? (val as OutboxLevel)
    : fallback
}

function readOutboxToolOverrides(raw: unknown): Readonly<Record<string, OutboxLevel>> {
  const val = unwrapValue<unknown>(raw)
  if (val === null || val === undefined || typeof val !== 'object' || Array.isArray(val)) {
    return {}
  }
  const result: Record<string, OutboxLevel> = {}
  for (const [pattern, levelRaw] of Object.entries(val as Record<string, unknown>)) {
    const trimmed = pattern.trim()
    if (!trimmed) continue
    const level = unwrapValue<unknown>(levelRaw)
    if (typeof level === 'string' && VALID_OUTBOX_LEVELS.has(level)) {
      result[trimmed] = level as OutboxLevel
    }
  }
  return result
}

/**
 * Resolve a live snapshot of `@dsh-bunny/steward` configuration.
 *
 * Accepts Cordis per-field `Volatile<T>` config objects, a root `Volatile<T>`,
 * a plain partial JS object (e.g. Layer 1 tests), or `undefined`.
 */
export function readConfig(config: ConfigInput): ResolvedConfig {
  const root = unwrapValue<Record<string, unknown>>(config)
  if (root === undefined || root === null || typeof root !== 'object') {
    return {
      ...DEFAULT_CONFIG,
      outboxToolOverrides: {},
    }
  }
  return {
    alwaysOn: readBoolean(root.alwaysOn, DEFAULT_CONFIG.alwaysOn),
    maxAutoNudgesPerTurn: readInt(root.maxAutoNudgesPerTurn, DEFAULT_CONFIG.maxAutoNudgesPerTurn, 0, 20),
    inboxPolicy: readInboxPolicy(root.inboxPolicy, DEFAULT_CONFIG.inboxPolicy),
    outboxDefaultLevel: readOutboxLevel(root.outboxDefaultLevel, DEFAULT_CONFIG.outboxDefaultLevel),
    outboxToolOverrides: readOutboxToolOverrides(root.outboxToolOverrides),
    requireVerificationBeforeOutboxDeliverable: readBoolean(
      root.requireVerificationBeforeOutboxDeliverable,
      DEFAULT_CONFIG.requireVerificationBeforeOutboxDeliverable,
    ),
    enableSessionAllowlist: readBoolean(
      root.enableSessionAllowlist,
      DEFAULT_CONFIG.enableSessionAllowlist,
    ),
    maxInterruptionsPerHour: readInt(
      root.maxInterruptionsPerHour,
      DEFAULT_CONFIG.maxInterruptionsPerHour,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
  }
}
