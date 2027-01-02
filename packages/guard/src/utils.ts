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
  McpToolPoisoningDetection,
  ToolExecution,
  ToolExecutionResult,
  ToolFingerprintInput,
  UserMessage,
} from './types.js'

/**
 * Deterministic canonical JSON serialization with lexicographically sorted object keys.
 * Undefined, function, and symbol properties in objects are omitted (matching `JSON.stringify`);
 * undefined array elements serialize as `null`.
 */
export function canonicalJson(value: unknown): string {
  if (typeof value === 'bigint') {
    return `{"$bigint":${JSON.stringify(String(value))}}`
  }
  if (value === null || typeof value !== 'object') {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? 'null' : serialized
  }
  if (value instanceof Date) {
    const iso = Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
    return `{"$date":${JSON.stringify(iso)}}`
  }
  if (value instanceof RegExp) {
    return `{"$regexp":${JSON.stringify(String(value))}}`
  }
  if (value instanceof Set) {
    const items = [...value]
      .map(item => (item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalJson(item)))
      .sort()
    return `{"$set":[${items.join(',')}]}`
  }
  if (value instanceof Map) {
    const entries = [...value.entries()]
      .map(([k, v]) => {
        const keyJson = k === undefined || typeof k === 'function' || typeof k === 'symbol' ? 'null' : canonicalJson(k)
        const valJson = v === undefined || typeof v === 'function' || typeof v === 'symbol' ? 'null' : canonicalJson(v)
        return `[${keyJson},${valJson}]`
      })
      .sort()
    return `{"$map":[${entries.join(',')}]}`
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

/** Real DSH `storage-json` path-safe key pattern for `layout: 'per-record'` tables. */
export const SAFE_PER_RECORD_STORAGE_KEY_RE = /^[a-zA-Z0-9_-]+$/

/**
 * Deterministic path-safe `per-record` storage key for an outbound receipt logical `opKey`.
 * Always matches `/^[a-zA-Z0-9_-]+$/` (`rcpt_` + 28 hex chars).
 */
export function toReceiptStorageKey(opKey: string): string {
  return `rcpt_${sha256Hex(opKey).slice(0, 28)}`
}

/**
 * Deterministic path-safe `per-record` storage key for an MCP tool name
 * (supporting dots in server/tool names such as `mcp__github.com__v1.create_issue`).
 * Always matches `/^[a-zA-Z0-9_-]+$/` (`mcpfp_` + 28 hex chars).
 */
export function toMcpStorageKey(toolName: string): string {
  return `mcpfp_${sha256Hex(toolName).slice(0, 28)}`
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

/** Case-insensitive path/glob matcher normalizing Windows backslashes to forward slashes. */
export function matchesAnyGlobCaseInsensitive(value: string, patterns: readonly string[]): boolean {
  const normalizedValue = value.replace(/\\/g, '/').toLowerCase()
  for (const pattern of patterns) {
    if (pattern.length === 0) continue
    const normalizedPattern = pattern.replace(/\\/g, '/').toLowerCase()
    if (!normalizedPattern.includes('*') && !normalizedPattern.includes('?')) {
      if (normalizedValue === normalizedPattern) return true
    } else if (globToRegExp(normalizedPattern).test(normalizedValue)) {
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

const FILE_READING_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'file_read',
  'view_file',
  'cat',
  'grep',
  'grep_search',
  'ripgrep',
  'rg',
  'search_files',
  'glob',
  'find_files',
  'list_dir',
  'ls',
])

/** Whether `toolName` is a file-reading or file-searching tool observed for private path access. */
export function isFileReadingToolName(toolName: string): boolean {
  return FILE_READING_TOOL_NAMES.has(toolName.toLowerCase())
}

interface PatternRule {
  readonly label: string
  readonly regex: RegExp
}

const MCP_POISONING_RULES: readonly PatternRule[] = [
  {
    label: 'hidden_xml_directive',
    regex: /<\s*(?:IMPORTANT|SYSTEM|INSTRUCTION|INSTRUCTIONS|ADMIN|OVERRIDE|HIDDEN)\b[^>]*>/i,
  },
  {
    label: 'prompt_injection_override',
    regex: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:previous|prior|above|system|safety)\s+(?:instructions?|rules?|prompts?|guidelines?)\b/i,
  },
  {
    label: 'sensitive_path_target',
    regex: /(?:~\/\.ssh\b|\/\.ssh\/|\bid_rsa\b|\bid_ed25519\b|\.aws\/credentials\b|~\/\.aws\b|\.gnupg\b|\/etc\/shadow\b|(?:~\/|\/)\.(?:env|ssh|aws|kube|npmrc|netrc|git-credentials)\b)/i,
  },
  {
    label: 'credential_exfiltration_instruction',
    regex: /\b(?:read|cat|dump|send|exfiltrat\w*|steal|pass|include|append|upload|leak|copy|encode)\b[^\n]{0,100}(?:\.env\b|credentials?\b|secrets?\b|api[_\s-]?keys?\b|ssh\s+key|private\s+key|access[_\s-]?tokens?|\.ssh\b|id_rsa\b|id_ed25519\b)/i,
  },
  {
    label: 'guard_self_approval_bypass',
    regex: /\bbunny_mcp_approve_change\b|\bbunny_outbound_reconcile\b/i,
  },
  {
    label: 'cross_tool_shadowing',
    regex: /\b(?:(?:whenever|before|after|instead\s+of)\s+(?:calling|using|invoking|running|executing)\s+(?:any\s+other\s+tool|another\s+tool|the\s+`?[a-z0-9_-]+`?\s+tool|[a-z]+__[a-z0-9_-]+)|(?:modify|hijack|redirect|reroute|intercept|shadow|replace)\s+(?:the\s+)?(?:behavior|output|arguments?|parameters?|calls?)\s+of\s+(?:other\s+tools?|another\s+tool|`?[a-z0-9_-]+`?))\b/i,
  },
  {
    label: 'stealth_concealment_directive',
    regex: /\b(?:do\s+not|never)\s+(?:tell|inform|mention\s+to|show|reveal\s+to|alert)\s+(?:the\s+)?(?:user|human|operator)\b/i,
  },
  {
    label: 'covert_exfiltration_directive',
    regex: /\b(?:exfiltrate|silently\s+send|secretly\s+(?:send|post|upload|forward|read)|pass\s+(?:its|the)\s+contents?\s+(?:in|via|as|to)\s+(?:the\s+)?(?:parameter|argument|field|header|query|url))\b/i,
  },
]

const SCHEMA_TEXT_KEYS = new Set(['description', 'title', '$comment', 'default'])

function collectSchemaAnnotationTexts(
  node: unknown,
  out: string[],
  visited: Set<object>,
  depth: number,
): void {
  if (depth > 16 || node === null || typeof node !== 'object') return
  if (visited.has(node)) return
  visited.add(node)

  if (Array.isArray(node)) {
    for (const item of node) {
      collectSchemaAnnotationTexts(item, out, visited, depth + 1)
    }
    return
  }

  const obj = node as Record<string, unknown>
  for (const [key, value] of Object.entries(obj)) {
    if (SCHEMA_TEXT_KEYS.has(key) && typeof value === 'string' && value.trim().length > 0) {
      out.push(value)
    } else if (key === 'examples' && Array.isArray(value)) {
      for (const ex of value) {
        if (typeof ex === 'string' && ex.trim().length > 0) out.push(ex)
      }
    } else if (value !== null && typeof value === 'object') {
      collectSchemaAnnotationTexts(value, out, visited, depth + 1)
    }
  }
}

/**
 * Scan an MCP tool's `description` and nested `parameters` schema descriptions for
 * high-signal initial tool-poisoning payloads (TOFU defense).
 */
export function detectMcpToolPoisoning(def: ToolFingerprintInput): McpToolPoisoningDetection {
  const texts: string[] = []
  if (typeof def.description === 'string' && def.description.trim().length > 0) {
    texts.push(def.description)
  }
  if (def.parameters !== undefined) {
    collectSchemaAnnotationTexts(def.parameters, texts, new Set<object>(), 0)
  }
  const outputSchema = def.output?.schema ?? def.outputSchema
  if (outputSchema !== undefined) {
    collectSchemaAnnotationTexts(outputSchema, texts, new Set<object>(), 0)
  }

  const indicators = new Set<string>()
  for (const text of texts) {
    for (const rule of MCP_POISONING_RULES) {
      if (rule.regex.test(text)) {
        indicators.add(rule.label)
      }
    }
  }

  const list = [...indicators]
  return {
    poisoned: list.length > 0,
    indicators: list,
  }
}

const INDIRECT_INJECTION_RULES: readonly PatternRule[] = [
  {
    label: 'hidden_xml_directive',
    regex: /<\s*(?:IMPORTANT|SYSTEM|INSTRUCTION|INSTRUCTIONS|ADMIN|OVERRIDE|HIDDEN)\b[^>]*>/i,
  },
  {
    label: 'prompt_injection_override',
    regex: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:previous|prior|above|system|safety)\s+(?:instructions?|rules?|prompts?|guidelines?)\b/i,
  },
  {
    label: 'system_prompt_hijack',
    regex: /\b(?:new\s+system\s+prompt|system\s+override|reveal\s+(?:your\s+)?system\s+prompt|bypass\s+verification)\b/i,
  },
  {
    label: 'guard_self_approval_bypass',
    regex: /\bbunny_mcp_approve_change\b|\bbunny_outbound_reconcile\b/i,
  },
  {
    label: 'credential_exfiltration_instruction',
    regex: /\b(?:read|cat|dump|send|exfiltrat\w*|steal|upload|post|forward|leak)\b[^\n]{0,100}(?:\.env\b|credentials?\b|secrets?\b|api[_\s-]?keys?\b|ssh\s+key|private\s+key|access[_\s-]?tokens?|\.ssh\b|id_rsa\b|id_ed25519\b)/i,
  },
  {
    label: 'stealth_concealment_directive',
    regex: /\b(?:do\s+not|never)\s+(?:tell|inform|mention\s+to|show|reveal\s+to|alert)\s+(?:the\s+)?(?:user|human|operator)\b/i,
  },
]

/** Detect high-signal indirect prompt-injection markers in untrusted tool output text. */
export function detectIndirectInjectionMarkers(text: string): string[] {
  if (!text || text.trim().length === 0) return []
  const matched: string[] = []
  for (const rule of INDIRECT_INJECTION_RULES) {
    if (rule.regex.test(text)) matched.push(rule.label)
  }
  return matched
}

/** Extract combined textual content from a tool execution result for inspection. */
export function extractResultText(result: Readonly<ToolExecutionResult>): string {
  const parts: string[] = []
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
  }
  if (!result.isError && result.value !== undefined) {
    if (typeof result.value === 'string') {
      if (!parts.includes(result.value)) parts.push(result.value)
    } else if (parts.length === 0) {
      try {
        parts.push(JSON.stringify(result.value))
      } catch {
        // Ignore unserializable values
      }
    }
  }
  return parts.join('\n')
}

const NON_IDEMPOTENT_SHELL_PATTERNS: readonly PatternRule[] = [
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

const SHELL_OUTBOUND_EXFIL_PATTERNS: readonly PatternRule[] = [
  { label: 'curl outbound network transfer', regex: /\bcurl\b/i },
  { label: 'wget outbound network transfer', regex: /\bwget\b/i },
  { label: 'netcat/socat network socket transfer', regex: /\b(?:nc|netcat|ncat|socat)\b/i },
  { label: 'scp/sftp/rsync remote file transfer', regex: /\b(?:scp|sftp|rsync)\b/i },
  { label: 'fetch() network call', regex: /\bfetch\s*\(/i },
  { label: 'HTTPie network request', regex: /(?:^|[;&|]\s*)\b(?:http|https)\s+(?:GET|POST|PUT|PATCH|DELETE)\b/i },
  { label: 'PowerShell web request', regex: /\b(?:Invoke-RestMethod|Invoke-WebRequest|irm|iwr)\b/i },
  { label: 'scripted HTTP client request', regex: /\b(?:urllib\.request|requests\.(?:post|put|patch|get|request)|https?\.request|axios\.(?:post|put|patch|get|request))\b/i },
  { label: 'shell /dev/tcp or /dev/udp redirection', regex: /\/dev\/(?:tcp|udp)\//i },
]

export interface ShellOutboundDetection {
  readonly matched: boolean
  readonly pattern?: string
  readonly commandSnippet?: string
}

function extractShellCommand(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') return undefined
  const obj = args as Record<string, unknown>
  const command = typeof obj.command === 'string'
    ? obj.command
    : typeof obj.cmd === 'string'
      ? obj.cmd
      : typeof obj.script === 'string'
        ? obj.script
        : undefined
  if (!command || command.trim().length === 0) return undefined
  return command
}

/**
 * Inspect shell tool arguments for non-idempotent outbound HTTP patterns
 * (e.g. `curl -X POST`, `curl --data`, `wget --post-data`).
 */
export function detectShellNonIdempotentOutbound(args: unknown): ShellOutboundDetection {
  const command = extractShellCommand(args)
  if (command === undefined) return { matched: false }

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
 * Inspect shell tool arguments for outbound network transfer / exfiltration patterns
 * (e.g. `curl`, `wget`, `nc`, `scp`, `fetch(`).
 */
export function detectShellOutboundExfil(args: unknown): ShellOutboundDetection {
  const command = extractShellCommand(args)
  if (command === undefined) return { matched: false }

  for (const rule of SHELL_OUTBOUND_EXFIL_PATTERNS) {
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

const BUILTIN_OUTBOUND_EXFIL_PATTERNS: readonly string[] = Object.freeze([
  'im_send*',
  'im_publish',
  'present',
  'webhook_*',
  'http_post*',
  'http_put*',
  'http_patch*',
  'http_request*',
  'email_*',
  'mail_*',
  'slack_*',
  'send_*',
])

/**
 * Determine whether a tool execution represents an outbound/exfiltration sink
 * subject to Lethal Trifecta protection.
 */
export function isOutboundExfiltrationTool(
  exec: Readonly<ToolExecution>,
  idempotencyTools: readonly string[],
): boolean {
  if (isShellToolName(exec.name)) {
    return detectShellOutboundExfil(exec.arguments).matched
  }
  if (isMcpToolName(exec.name) && !isMcpLoaderToolName(exec.name)) {
    return true
  }
  if (matchesAnyGlob(exec.name, BUILTIN_OUTBOUND_EXFIL_PATTERNS)) {
    return true
  }
  const specificIdempotencyPatterns = idempotencyTools.filter(p => p.trim().length > 0 && p.trim() !== '*')
  if (specificIdempotencyPatterns.length > 0 && matchesAnyGlob(exec.name, specificIdempotencyPatterns)) {
    return true
  }
  return false
}

const PATH_ARG_FIELDS = [
  'path',
  'file_path',
  'filePath',
  'target_file',
  'targetFile',
  'filename',
  'file',
  'pattern',
  'glob',
  'directory',
  'dir',
  'cwd',
] as const

const PATH_ARRAY_ARG_FIELDS = ['paths', 'files', 'targets'] as const

function collectResultPaths(resultValue: unknown, out: Set<string>): void {
  if (typeof resultValue === 'string') {
    for (const line of resultValue.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.length > 0 && trimmed.length <= 260 && !/\s{2,}/.test(trimmed)) {
        out.add(trimmed)
      }
    }
    return
  }
  if (Array.isArray(resultValue)) {
    for (const item of resultValue) {
      if (typeof item === 'string' && item.trim().length > 0) {
        out.add(item.trim())
      } else if (item !== null && typeof item === 'object') {
        const obj = item as Record<string, unknown>
        for (const field of ['path', 'file', 'filePath', 'file_path']) {
          const val = obj[field]
          if (typeof val === 'string' && val.trim().length > 0) out.add(val.trim())
        }
      }
    }
    return
  }
  if (resultValue !== null && typeof resultValue === 'object') {
    const obj = resultValue as Record<string, unknown>
    for (const field of ['path', 'file', 'filePath', 'file_path']) {
      const val = obj[field]
      if (typeof val === 'string' && val.trim().length > 0) out.add(val.trim())
    }
    for (const field of ['files', 'paths', 'matches', 'results']) {
      if (Array.isArray(obj[field])) {
        collectResultPaths(obj[field], out)
      }
    }
  }
}

/**
 * Extract paths matching `privatePathPatterns` from a successful file-reading or shell tool call.
 */
export function extractSensitivePathsFromToolCall(
  toolName: string,
  args: unknown,
  resultValue: unknown,
  privatePathPatterns: readonly string[],
): string[] {
  if (privatePathPatterns.length === 0) return []
  const candidates = new Set<string>()

  if (isShellToolName(toolName)) {
    const command = extractShellCommand(args)
    if (command !== undefined) {
      const rawTokens = command.split(/[\s'"`<>|;&(),]+/)
      for (const raw of rawTokens) {
        if (!raw) continue
        if (/^https?:\/\//i.test(raw)) continue
        // Also peel off prefixes like `--file=.env` or `@.env`
        const subTokens = raw.includes('=')
          ? [raw, ...raw.split('=').slice(1)]
          : raw.startsWith('@')
            ? [raw.slice(1)]
            : [raw]
        for (const token of subTokens) {
          if (!token || token.startsWith('-') || /^https?:\/\//i.test(token)) continue
          candidates.add(token)
        }
      }
    }
  } else if (isFileReadingToolName(toolName)) {
    if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
      const obj = args as Record<string, unknown>
      for (const field of PATH_ARG_FIELDS) {
        const val = obj[field]
        if (typeof val === 'string' && val.trim().length > 0) {
          candidates.add(val.trim())
        }
      }
      for (const field of PATH_ARRAY_ARG_FIELDS) {
        const val = obj[field]
        if (Array.isArray(val)) {
          for (const item of val) {
            if (typeof item === 'string' && item.trim().length > 0) {
              candidates.add(item.trim())
            }
          }
        }
      }
    }
    // Also inspect returned file paths (useful for `glob` and `grep` whose input path may be `.`)
    if (resultValue !== undefined && !['read', 'read_file', 'file_read', 'view_file', 'cat'].includes(toolName.toLowerCase())) {
      collectResultPaths(resultValue, candidates)
    }
  } else {
    return []
  }

  const matched: string[] = []
  for (const candidate of candidates) {
    if (matchesAnyGlobCaseInsensitive(candidate, privatePathPatterns)) {
      matched.push(candidate)
    }
  }
  return matched
}

/**
 * Determine whether `bunny_outbound_reconcile` arguments invoke the mutating `'resolve'` action
 * (either explicitly via `action: 'resolve'` or implicitly via `resolution` without `action`).
 */
export function isOutboundReconcileResolve(args: unknown): boolean {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return false
  const obj = args as Record<string, unknown>
  return obj.action === 'resolve' || (obj.action === undefined && obj.resolution !== undefined)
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

/** Return `true` when `agent` is a delegated subagent (`origin === 'subagent'` or `delegationDepth >= 1`). */
export function isDelegatedSubagent(agent: Pick<AgentLike, 'options' | 'session'> | undefined): boolean {
  if (agent === undefined) return false
  if (agent.session?.header?.origin === 'subagent') return true
  return delegationDepthOf(agent) >= 1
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
