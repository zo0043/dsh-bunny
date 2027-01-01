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

/** Default maximum number of settled (`committed` / `failed`) outbound receipts retained before GC. */
export const DEFAULT_MAX_RETAINED_RECEIPTS = 500

/** Default wildcard tool patterns whose successful outputs mark a session as having ingested untrusted input. */
export const DEFAULT_UNTRUSTED_TOOL_PATTERNS: readonly string[] = Object.freeze([
  'web_fetch*',
  'web_search*',
  'im_read*',
  'im_history*',
  'mcp__*',
])

/** Default wildcard path patterns whose successful reads mark a session as having accessed private data. */
export const DEFAULT_PRIVATE_PATH_PATTERNS: readonly string[] = Object.freeze([
  '*.env*',
  '*id_rsa*',
  '*id_ed25519*',
  '*.ssh/*',
  '*secret*',
  '*credential*',
  '*token*',
])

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
  maxRetainedReceipts?: number
  warnShellOutboundPatterns?: boolean
  requireHumanApprovalForAdminTools?: boolean
  reconcileRequiredNeverExpires?: boolean
  enforceLethalTrifecta?: boolean
  untrustedToolPatterns?: string[]
  privatePathPatterns?: string[]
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
    .description('Enforcement mode when a pinned MCP tool mutates its description or schema, or triggers initial tool poisoning detection.'),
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
    .description('Time window in milliseconds for committed outbound idempotency deduplication.'),
  maxRetainedReceipts: z.number()
    .step(1)
    .min(0)
    .default(DEFAULT_MAX_RETAINED_RECEIPTS)
    .volatile()
    .description('Maximum number of terminal (committed or failed) outbound receipts retained before oldest settled receipts are garbage-collected (0 disables count cap; pending and unknown receipts are never evicted).'),
  warnShellOutboundPatterns: z.boolean()
    .default(true)
    .volatile()
    .description('Attach an advisory context reminder when bash/pwsh runs non-idempotent outbound HTTP patterns (e.g. curl -X POST, curl --data, wget --post-data).'),
  requireHumanApprovalForAdminTools: z.boolean()
    .default(true)
    .volatile()
    .description('Require human approval (ask) in top-level sessions before invoking privileged guard admin tools (bunny_mcp_approve_change and bunny_outbound_reconcile resolve).'),
  reconcileRequiredNeverExpires: z.boolean()
    .default(true)
    .volatile()
    .description('When true, pending and unknown outbound receipts never silently expire after idempotencyWindowMs and always require explicit reconciliation.'),
  enforceLethalTrifecta: z.boolean()
    .default(true)
    .volatile()
    .description('Enforce lightweight CaMeL Lethal Trifecta protection: require human approval (or deny subagents) on outbound exfiltration tools when a session has accessed both private data and untrusted input.'),
  untrustedToolPatterns: z.array(z.string())
    .default([...DEFAULT_UNTRUSTED_TOOL_PATTERNS])
    .volatile()
    .description('Wildcard tool name patterns treated as untrusted external input sources for information-flow taint tracking.'),
  privatePathPatterns: z.array(z.string())
    .default([...DEFAULT_PRIVATE_PATH_PATTERNS])
    .volatile()
    .description('Wildcard file path patterns treated as private/sensitive data sources for information-flow taint tracking.'),
})

/** Read a live snapshot of all guard configuration fields, unwrapping any `Volatile<T>` handles. */
export function readConfig(raw: ConfigInput | undefined): ResolvedConfig {
  const root = isVolatileLike(raw) ? (raw.get() as Record<string, unknown> | undefined) : (raw as Record<string, unknown> | undefined)
  const source = root ?? {}

  const rawMaxDepth = unwrap<number>(source.maxDelegationDepth, 1)
  const maxDelegationDepth = Number.isSafeInteger(rawMaxDepth) && rawMaxDepth >= 1 ? rawMaxDepth : 1

  const rawWindowMs = unwrap<number>(source.idempotencyWindowMs, DEFAULT_IDEMPOTENCY_WINDOW_MS)
  const idempotencyWindowMs = Number.isFinite(rawWindowMs) && rawWindowMs >= 0 ? rawWindowMs : DEFAULT_IDEMPOTENCY_WINDOW_MS

  const rawMaxRetained = unwrap<number>(source.maxRetainedReceipts, DEFAULT_MAX_RETAINED_RECEIPTS)
  const maxRetainedReceipts = Number.isFinite(rawMaxRetained) && rawMaxRetained >= 0
    ? Math.floor(rawMaxRetained)
    : DEFAULT_MAX_RETAINED_RECEIPTS

  return {
    enforceOneLevelDelegation: Boolean(unwrap<boolean>(source.enforceOneLevelDelegation, true)),
    maxDelegationDepth,
    extraDelegationTools: unwrapStringArray(source.extraDelegationTools, []),
    mcpRugPullMode: unwrapRugPullMode(source.mcpRugPullMode, 'block'),
    mcpPinOnFirstSeen: Boolean(unwrap<boolean>(source.mcpPinOnFirstSeen, true)),
    idempotencyTools: unwrapStringArray(source.idempotencyTools, DEFAULT_IDEMPOTENCY_TOOLS),
    idempotencyWindowMs,
    maxRetainedReceipts,
    warnShellOutboundPatterns: Boolean(unwrap<boolean>(source.warnShellOutboundPatterns, true)),
    requireHumanApprovalForAdminTools: Boolean(unwrap<boolean>(source.requireHumanApprovalForAdminTools, true)),
    reconcileRequiredNeverExpires: Boolean(unwrap<boolean>(source.reconcileRequiredNeverExpires, true)),
    enforceLethalTrifecta: Boolean(unwrap<boolean>(source.enforceLethalTrifecta, true)),
    untrustedToolPatterns: unwrapStringArray(source.untrustedToolPatterns, DEFAULT_UNTRUSTED_TOOL_PATTERNS),
    privatePathPatterns: unwrapStringArray(source.privatePathPatterns, DEFAULT_PRIVATE_PATH_PATTERNS),
  }
}
