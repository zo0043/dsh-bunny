/**
 * Schemastery `.volatile()` configuration schema and live snapshot reader
 * for `@dsh-bunny/guard`.
 *
 * @module @dsh-bunny/guard/config
 */

import z from '@deepseek-ai/schemastery'
import type { Config, ConfigInput, McpRugPullMode, ResolvedConfig } from './types.js'

/** Built-in delegation tools blocked when `delegationDepth >= maxDelegationDepth`. */
export const DEFAULT_DELEGATION_TOOLS: readonly string[] = Object.freeze([
  'subagent',
  'subagent_fork',
  'hive_split_work',
  'hive_think_independently',
])

/** Default wildcard tool patterns guarded by outbound idempotency receipts. */
export const DEFAULT_IDEMPOTENCY_TOOLS: readonly string[] = Object.freeze([
  'http_post*',
  'webhook_*',
])

/** Default outbound idempotency deduplication & reconciliation window (1 hour). */
export const DEFAULT_IDEMPOTENCY_WINDOW_MS = 3_600_000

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

function unwrap<T>(value: unknown, fallback: T): T {
  const resolved = isVolatileLike(value) ? value.get() : value
  return resolved === undefined ? fallback : (resolved as T)
}

function unwrapStringArray(value: unknown, fallback: readonly string[]): readonly string[] {
  const resolved = isVolatileLike(value) ? value.get() : value
  if (!Array.isArray(resolved)) return fallback
  return resolved.filter((item): item is string => typeof item === 'string')
}

function unwrapRugPullMode(value: unknown, fallback: McpRugPullMode): McpRugPullMode {
  const resolved = isVolatileLike(value) ? value.get() : value
  if (resolved === 'block' || resolved === 'ask' || resolved === 'warn') return resolved
  return fallback
}

export interface RawConfig {
  enforceOneLevelDelegation?: boolean
  maxDelegationDepth?: number
  extraDelegationTools?: string[]
  mcpRugPullMode?: McpRugPullMode
  mcpPinOnFirstSeen?: boolean
  idempotencyTools?: string[]
  idempotencyWindowMs?: number
  warnShellOutboundPatterns?: boolean
}

/**
 * Schemastery plugin configuration with `.volatile()` on every live-editable field
 * so operators can toggle guard policies in Settings UI without remounting the plugin.
 */
export const ConfigSchema: z<RawConfig, Config> = z.object({
  enforceOneLevelDelegation: z.boolean()
    .default(true)
    .volatile()
    .description('Enforce strict 1-level direct delegation (hide & block delegation tools at depth >= maxDelegationDepth).'),
  maxDelegationDepth: z.number()
    .step(1)
    .min(1)
    .default(1)
    .volatile()
    .description('Maximum allowed delegation depth before delegation tools are hidden and denied.'),
  extraDelegationTools: z.array(z.string())
    .default([])
    .volatile()
    .description('Additional tool names (or glob patterns) treated as delegation tools.'),
  mcpRugPullMode: z.union([z.const('block'), z.const('ask'), z.const('warn')])
    .default('block')
    .volatile()
    .description('Enforcement mode when a pinned MCP tool mutates its description or schema.'),
  mcpPinOnFirstSeen: z.boolean()
    .default(true)
    .volatile()
    .description('Automatically pin newly discovered MCP tools on first observation.'),
  idempotencyTools: z.array(z.string())
    .default([...DEFAULT_IDEMPOTENCY_TOOLS])
    .volatile()
    .description('Wildcard tool name patterns guarded by non-idempotent outbound receipts (DSH native im_* tools are always delegated to im_receipts).'),
  idempotencyWindowMs: z.number()
    .step(1)
    .min(0)
    .default(DEFAULT_IDEMPOTENCY_WINDOW_MS)
    .volatile()
    .description('Time window in milliseconds for outbound idempotency deduplication and reconciliation.'),
  warnShellOutboundPatterns: z.boolean()
    .default(true)
    .volatile()
    .description('Attach an advisory context reminder when bash/pwsh runs non-idempotent outbound HTTP patterns (e.g. curl -X POST, curl --data, wget --post-data).'),
})

/** Read a live snapshot of all guard configuration fields, unwrapping any `Volatile<T>` handles. */
export function readConfig(raw: ConfigInput | undefined): ResolvedConfig {
  const root = isVolatileLike(raw) ? (raw.get() as Record<string, unknown> | undefined) : (raw as Record<string, unknown> | undefined)
  const source = root ?? {}

  const rawMaxDepth = unwrap<number>(source.maxDelegationDepth, 1)
  const maxDelegationDepth = Number.isSafeInteger(rawMaxDepth) && rawMaxDepth >= 1 ? rawMaxDepth : 1

  const rawWindowMs = unwrap<number>(source.idempotencyWindowMs, DEFAULT_IDEMPOTENCY_WINDOW_MS)
  const idempotencyWindowMs = Number.isFinite(rawWindowMs) && rawWindowMs >= 0 ? rawWindowMs : DEFAULT_IDEMPOTENCY_WINDOW_MS

  return {
    enforceOneLevelDelegation: Boolean(unwrap<boolean>(source.enforceOneLevelDelegation, true)),
    maxDelegationDepth,
    extraDelegationTools: unwrapStringArray(source.extraDelegationTools, []),
    mcpRugPullMode: unwrapRugPullMode(source.mcpRugPullMode, 'block'),
    mcpPinOnFirstSeen: Boolean(unwrap<boolean>(source.mcpPinOnFirstSeen, true)),
    idempotencyTools: unwrapStringArray(source.idempotencyTools, DEFAULT_IDEMPOTENCY_TOOLS),
    idempotencyWindowMs,
    warnShellOutboundPatterns: Boolean(unwrap<boolean>(source.warnShellOutboundPatterns, true)),
  }
}
