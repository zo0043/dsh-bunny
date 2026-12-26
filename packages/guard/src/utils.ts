/**
 * Pure utility functions for `@dsh-bunny/guard`:
 * - Canonical deep-sorted JSON serialization & SHA-256 hashing
 * - Tool schema fingerprinting
 * - Glob pattern matching for idempotency / delegation tool lists
 * - Delegation depth calculation (matching DSH `delegationDepthOf`)
 * - Shell non-idempotent outbound pattern detection
 *
 * @module @dsh-bunny/guard/utils
 */

import { createHash, randomUUID } from 'node:crypto'
import type {
  AgentLike,
  McpToolFingerprint,
  ToolFingerprintInput,
  UserMessage,
} from './types.js'

/**
 * Deterministic canonical JSON serialization with lexicographically sorted object keys.
 * Undefined, function, and symbol properties in objects are omitted (matching `JSON.stringify`);
 * undefined array elements serialize as `null`.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? 'null' : serialized
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalJson(item))).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  const parts: string[] = []
  for (const key of keys) {
    const prop = obj[key]
    if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue
    parts.push(`${JSON.stringify(key)}:${canonicalJson(prop)}`)
  }
  return `{${parts.join(',')}}`
}

/** Compute a lowercase hexadecimal SHA-256 digest of UTF-8 text or bytes. */
export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex')
}

/**
 * Compute deterministic SHA-256 fingerprints over a tool definition's
 * `description`, `parameters`, and `output.schema` (or `outputSchema`).
 */
export function computeToolFingerprint(def: ToolFingerprintInput): McpToolFingerprint {
  const description = typeof def.description === 'string' ? def.description : ''
  const parameters = def.parameters ?? {}
  const outputSchema = def.output?.schema ?? def.outputSchema ?? null

  const parametersHash = sha256Hex(canonicalJson(parameters))
  const outputSchemaHash = sha256Hex(canonicalJson(outputSchema))
  const sha256 = sha256Hex(canonicalJson({
    description,
    parameters,
    outputSchema,
  }))

  return { sha256, parametersHash, outputSchemaHash }
}

/** Compile a glob wildcard pattern (`*` and `?`) into a full-string RegExp. */
export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  const regexBody = escaped.replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${regexBody}$`)
}

/** Check whether `value` matches any pattern in `patterns` (exact or glob `*`/`?`). */
export function matchesAnyGlob(value: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    if (pattern.length === 0) continue
    if (!pattern.includes('*') && !pattern.includes('?')) {
      if (value === pattern) return true
    } else if (globToRegExp(pattern).test(value)) {
      return true
    }
  }
  return false
}

/** Whether `toolName` belongs to the MCP tool namespace (`mcp__<server>__<tool>`). */
export function isMcpToolName(toolName: string): boolean {
  return toolName.startsWith('mcp__')
}

/**
 * Whether `toolName` is an on-demand MCP server loader tool (`mcp__<server>__load_tools`).
 * Loader tools are excluded from rug-pull baseline tracking and instead trigger a scoped
 * post-load scan when they succeed.
 */
export function isMcpLoaderToolName(toolName: string): boolean {
  return /^mcp__.+__load_tools$/.test(toolName)
}

/** Whether `toolName` is a native DSH IM tool (handled by DSH `im_receipts`). */
export function isImToolName(toolName: string): boolean {
  return toolName.startsWith('im_')
}

const SHELL_TOOL_NAMES = new Set(['bash', 'pwsh', 'powershell', 'shell', 'sh', 'exec'])

/** Whether `toolName` is a shell execution tool subject to outbound pattern advisories. */
export function isShellToolName(toolName: string): boolean {
  return SHELL_TOOL_NAMES.has(toolName.toLowerCase())
}

interface ShellPatternRule {
  readonly label: string
  readonly regex: RegExp
}

const NON_IDEMPOTENT_SHELL_PATTERNS: readonly ShellPatternRule[] = [
  {
    label: 'curl mutating HTTP request (-X/--request POST|PUT|PATCH|DELETE)',
    regex: /\bcurl\b[^\n;|&]*(?:-X|--request)\s+['"]?(?:POST|PUT|PATCH|DELETE)\b/i,
  },
  {
    label: 'curl payload submission (-d/--data/--json/-F/--form)',
    regex: /\bcurl\b[^\n;|&]*(?:\s-(?:d|F)\b|\s--(?:data(?:-[a-z]+)?|json|form(?:-[a-z]+)?)(?:=|\s))/i,
  },
  {
    label: 'wget POST/mutating request (--post-data/--post-file/--method)',
    regex: /\bwget\b[^\n;|&]*(?:--post-(?:data|file)(?:=|\s)|--method(?:=|\s)['"]?(?:POST|PUT|PATCH|DELETE)\b)/i,
  },
  {
    label: 'HTTPie mutating request (http POST|PUT|PATCH|DELETE)',
    regex: /(?:^|[;&|]\s*)\b(?:http|https)\s+(?:POST|PUT|PATCH|DELETE)\s+/i,
  },
  {
    label: 'PowerShell mutating web request (Invoke-RestMethod/Invoke-WebRequest)',
    regex: /\b(?:Invoke-RestMethod|Invoke-WebRequest|irm|iwr)\b[^\n;|&]*-Method\s+['"]?(?:Post|Put|Patch|Delete)\b/i,
  },
]

export interface ShellOutboundDetection {
  readonly matched: boolean
  readonly pattern?: string
  readonly commandSnippet?: string
}

/**
 * Inspect shell tool arguments for non-idempotent outbound HTTP patterns
 * (e.g. `curl -X POST`, `curl --data`, `wget --post-data`).
 */
export function detectShellNonIdempotentOutbound(args: unknown): ShellOutboundDetection {
  if (args === null || typeof args !== 'object') return { matched: false }
  const obj = args as Record<string, unknown>
  const command = typeof obj.command === 'string'
    ? obj.command
    : typeof obj.cmd === 'string'
      ? obj.cmd
      : typeof obj.script === 'string'
        ? obj.script
        : undefined
  if (!command || command.trim().length === 0) return { matched: false }

  for (const rule of NON_IDEMPOTENT_SHELL_PATTERNS) {
    if (rule.regex.test(command)) {
      const normalized = command.replace(/\s+/g, ' ').trim()
      const commandSnippet = normalized.length > 140 ? `${normalized.slice(0, 137)}...` : normalized
      return {
        matched: true,
        pattern: rule.label,
        commandSnippet,
      }
    }
  }
  return { matched: false }
}

/**
 * Read an explicit `idempotency_key` or `idempotencyKey` string from frozen tool arguments
 * without mutating `args`.
 */
export function extractIdempotencyKey(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
  const obj = args as Record<string, unknown>
  const raw = typeof obj.idempotency_key === 'string'
    ? obj.idempotency_key
    : typeof obj.idempotencyKey === 'string'
      ? obj.idempotencyKey
      : undefined
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const EXTERNAL_REF_FIELDS = [
  'externalRef',
  'external_ref',
  'receiptId',
  'receipt_id',
  'transactionId',
  'transaction_id',
  'requestId',
  'request_id',
  'messageId',
  'message_id',
  'id',
] as const

/** Extract a best-effort external reference identifier from a successful tool return value. */
export function extractExternalRef(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const obj = value as Record<string, unknown>
  for (const field of EXTERNAL_REF_FIELDS) {
    const candidate = obj[field]
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim()
    }
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return String(candidate)
    }
  }
  return undefined
}

/**
 * Compute an agent's monotone delegation depth, matching DSH `@deepseek-ai/dsh-subagent`
 * `delegationDepthOf(agent)`.
 */
export function delegationDepthOf(agent: Pick<AgentLike, 'options' | 'session'>): number {
  const runtime = agent.options?.subagentDepth
  if (runtime !== undefined && (!Number.isSafeInteger(runtime) || runtime < 0 || Object.is(runtime, -0))) {
    throw new Error('agent subagentDepth must be a non-negative safe integer')
  }
  const persisted = agent.session?.header?.delegationDepth ?? 0
  return Math.max(persisted, runtime ?? 0)
}

/** Construct a frozen advisory `UserMessage` suitable for `PostToolDecision.additionalContexts`. */
export function createAdvisoryUserMessage(text: string, kind = 'bunny-guard'): UserMessage {
  return Object.freeze({
    id: randomUUID(),
    role: 'user' as const,
    content: Object.freeze([Object.freeze({ type: 'text' as const, text })]),
    source: Object.freeze({ kind }),
  })
}
