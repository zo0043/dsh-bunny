/**
 * Pure path normalization, write-scope overlap/containment checks, tool allowlist
 * sanitization, and subagent naming utilities for `@dsh-bunny/hive`.
 *
 * @module @dsh-bunny/hive/scope-utils
 */

import fs from 'node:fs'
import path from 'node:path'
import type { BunnyGuardService } from '@dsh-bunny/guard'
import type { ContentBlock, ThinkPerspectiveStructuredOutput } from './types.js'

/** Built-in delegation tools always stripped from Hive child seats (depth >= 1). */
export const BUILTIN_DELEGATION_TOOLS: readonly string[] = Object.freeze([
  'subagent',
  'subagent_fork',
  'hive_split_work',
  'hive_think_independently',
])

/** Shell execution tools that can bypass path-based `writeScopes` unless explicitly allowed. */
export const SHELL_EXECUTION_TOOLS: readonly string[] = Object.freeze([
  'bash',
  'pwsh',
  'powershell',
  'shell',
  'sh',
  'exec',
  'run_command',
  'pty',
  'terminal',
])

const SHELL_EXECUTION_TOOL_SET = new Set(SHELL_EXECUTION_TOOLS)

/** File-modifying tool names subject to hard seat write-scope containment checks. */
const FILE_MODIFYING_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'delete',
  'rm',
  'remove',
  'move',
  'rename',
  'mkdir',
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'patch_file',
  'multi_edit',
  'replace_file_content',
  'str_replace_editor',
  'fs_write',
  'fs_edit',
  'fs_delete',
  'fs_patch',
  'fs_move',
  'fs_mkdir',
])

/** Tools forbidden inside `think-independently` seats (writes, shells, messaging, delegation, hive control). */
const THINK_FORBIDDEN_EXACT = new Set([
  ...BUILTIN_DELEGATION_TOOLS,
  ...FILE_MODIFYING_TOOLS,
  ...SHELL_EXECUTION_TOOLS,
  'send_message',
  'message_agent',
  'list_agents',
  'wait_agent',
  'hive_seat_approve',
  'hive_room_status',
  'im_send',
  'im_publish',
  'team_create_task',
  'team_update_task',
  'team_send_message',
])

const THINK_FORBIDDEN_PREFIXES = [
  'hive_',
  'subagent',
  'team_',
  'im_',
  'fs_write',
  'fs_edit',
  'fs_delete',
  'write_',
  'edit_',
  'delete_',
  'patch_',
]

const MAX_SYMLINK_HOPS = 40

/** Resolve a workspace-relative or absolute path into a normalized absolute path without NUL bytes. */
export function normalizeAbsolutePath(inputPath: string, baseCwd: string): string {
  const trimmed = inputPath.trim()
  if (trimmed.length === 0) {
    throw new Error('Path must be a non-empty string')
  }
  if (trimmed.includes('\0')) {
    throw new Error(`Invalid path containing NUL byte: ${JSON.stringify(inputPath)}`)
  }
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(baseCwd, trimmed)
}

/**
 * Resolve symlinks to a physical path using `fs.realpathSync`, walking up to the deepest
 * existing ancestor directory and re-attaching non-existent trailing path segments.
 * Also resolves dangling symlinks whose final target does not yet exist so symlink escapes
 * inside a seat's `writeScope` cannot bypass containment checks.
 */
export function resolveRealPathWithFallback(absPath: string): string {
  const initialResolved = path.resolve(absPath)
  let current = initialResolved
  let hops = 0

  while (hops <= MAX_SYMLINK_HOPS) {
    const trailing: string[] = []
    let cursor = current
    let followedSymlink = false

    while (true) {
      try {
        const real = fs.realpathSync(cursor)
        return trailing.length === 0 ? real : path.resolve(real, ...trailing)
      } catch {
        // Check whether `cursor` itself is a dangling symlink (lstat succeeds even when realpath fails with ENOENT).
        try {
          const stat = fs.lstatSync(cursor)
          if (stat.isSymbolicLink()) {
            const linkTarget = fs.readlinkSync(cursor)
            const resolvedTarget = path.resolve(path.dirname(cursor), linkTarget)
            current = trailing.length === 0 ? resolvedTarget : path.resolve(resolvedTarget, ...trailing)
            hops++
            followedSymlink = true
            break
          }
        } catch {
          // Path segment does not exist on disk yet; walk up to parent.
        }

        const parent = path.dirname(cursor)
        if (parent === cursor) {
          return trailing.length === 0 ? cursor : path.resolve(cursor, ...trailing)
        }
        trailing.unshift(path.basename(cursor))
        cursor = parent
      }
    }

    if (!followedSymlink) {
      return initialResolved
    }
  }

  return initialResolved
}

/** Whether `toolName` is a shell execution tool that can bypass path-based `writeScopes`. */
export function isShellExecutionTool(toolName: string): boolean {
  return SHELL_EXECUTION_TOOL_SET.has(toolName.trim().toLowerCase())
}

/**
 * Boundary-safe containment check: returns true iff `targetAbs` equals `scopeAbs`
 * or resides strictly inside `scopeAbs` (immune to `../` traversal and `/a/b` vs `/a/bc` collisions).
 */
export function isPathWithinScope(targetAbs: string, scopeAbs: string): boolean {
  const resolvedTarget = path.resolve(targetAbs)
  const resolvedScope = path.resolve(scopeAbs)
  const rel = path.relative(resolvedScope, resolvedTarget)
  if (rel === '') return true
  if (rel === '..') return false
  if (rel.startsWith(`..${path.sep}`)) return false
  if (path.isAbsolute(rel)) return false
  return true
}

/** Returns true when two normalized absolute paths overlap (equal or either contains the other). */
export function doPathsOverlap(pathA: string, pathB: string): boolean {
  return isPathWithinScope(pathA, pathB) || isPathWithinScope(pathB, pathA)
}

export interface WriteScopeConflict {
  readonly seatA: string
  readonly scopeA: string
  readonly seatB: string
  readonly scopeB: string
}

/**
 * Detect any overlapping `writeScopes` between distinct seats (exact match or parent/child containment).
 */
export function findOverlappingWriteScopes(
  seats: ReadonlyArray<{ readonly seatId: string; readonly writeScopes: readonly string[] }>,
): WriteScopeConflict[] {
  const conflicts: WriteScopeConflict[] = []
  for (let i = 0; i < seats.length; i++) {
    const a = seats[i]!
    for (let j = i + 1; j < seats.length; j++) {
      const b = seats[j]!
      for (const scopeA of a.writeScopes) {
        for (const scopeB of b.writeScopes) {
          if (doPathsOverlap(scopeA, scopeB)) {
            conflicts.push({
              seatA: a.seatId,
              scopeA,
              seatB: b.seatId,
              scopeB,
            })
          }
        }
      }
    }
  }
  return conflicts
}

/**
 * Convert resolved absolute scopes to workspace-relative POSIX prefixes accepted by
 * DSH `agent-team` `writeScope()` validation (omitting paths outside `baseCwd` or root itself).
 */
export function toWorkspaceRelativeScopes(absScopes: readonly string[], baseCwd: string): string[] {
  const normalizedBase = resolveRealPathWithFallback(baseCwd)
  const result: string[] = []
  for (const abs of absScopes) {
    const resolvedAbs = resolveRealPathWithFallback(abs)
    if (!isPathWithinScope(resolvedAbs, normalizedBase)) continue
    const rel = path.relative(normalizedBase, resolvedAbs).replaceAll('\\', '/').replace(/\/+$/u, '')
    if (rel.length === 0 || rel === '.' || rel.startsWith('/') || rel.split('/').some(s => s === '' || s === '.' || s === '..')) {
      continue
    }
    result.push(rel)
  }
  return [...new Set(result)]
}

/** Whether `toolName` is a file-modifying tool governed by seat `writeScopes`. */
export function isFileModifyingTool(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase()
  if (FILE_MODIFYING_TOOLS.has(lower)) return true
  // Also catch custom namespaced file mutation tools like fs/write or workspace_write
  return /(?:^|[:/_-])(write|edit|apply_patch|delete|remove|rename|move|mkdir)(?:$|_file$)/u.test(lower)
}

/** Extract target file paths referenced by a file-modifying tool call's arguments. */
export function extractTargetPaths(toolName: string, args: unknown): string[] {
  if (args === null || typeof args !== 'object') return []
  const obj = args as Record<string, unknown>
  const found: string[] = []

  const directKeys = [
    'file_path',
    'filePath',
    'path',
    'target_path',
    'targetPath',
    'TargetFile',
    'destination',
    'dest',
    'to',
    'source',
    'src',
    'from',
    'old_path',
    'new_path',
  ]
  for (const key of directKeys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      found.push(val.trim())
    }
  }

  // Handle array-shaped path fields (e.g. paths: string[], files: Array<string | { path/file_path }>)
  for (const listKey of ['paths', 'files', 'edits']) {
    const list = obj[listKey]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (typeof item === 'string' && item.trim().length > 0) {
        found.push(item.trim())
      } else if (item !== null && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        for (const k of ['file_path', 'filePath', 'path', 'target_path', 'TargetFile']) {
          const v = rec[k]
          if (typeof v === 'string' && v.trim().length > 0) {
            found.push(v.trim())
          }
        }
      }
    }
  }

  // Handle apply_patch text payload headers (*** Update File: ..., *** Add File: ..., *** Delete File: ..., *** Move to: ...)
  const patchText = typeof obj.patch === 'string'
    ? obj.patch
    : typeof obj.input === 'string' && toolName.toLowerCase().includes('patch')
      ? obj.input
      : typeof obj.diff === 'string' && toolName.toLowerCase().includes('patch')
        ? obj.diff
        : undefined
  if (patchText !== undefined) {
    const patchHeaderRe = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/gmu
    let match: RegExpExecArray | null
    while ((match = patchHeaderRe.exec(patchText)) !== null) {
      const candidate = match[1]?.trim()
      if (candidate && candidate.length > 0) {
        found.push(candidate)
      }
    }
    const unifiedHeaderRe = /^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)$/gmu
    while ((match = unifiedHeaderRe.exec(patchText)) !== null) {
      const candidate = match[1]?.trim()
      if (candidate && candidate !== '/dev/null' && candidate.length > 0) {
        found.push(candidate)
      }
    }
  }

  return [...new Set(found)]
}

/** Check whether a tool name matches a glob pattern (supporting `*` and `?`, case-sensitive). */
export function matchesToolPattern(toolName: string, pattern: string): boolean {
  const trimmed = pattern.trim()
  if (trimmed.length === 0) return false
  if (trimmed === toolName) return true
  if (!trimmed.includes('*') && !trimmed.includes('?')) return false
  const escaped = trimmed.replace(/[.+^${}()|[\]\\]/gu, '\\$&')
  const regexStr = `^${escaped.replaceAll('*', '.*').replaceAll('?', '.')}$`
  return new RegExp(regexStr, 'u').test(toolName)
}

/** Check whether `toolName` matches any entry in `patterns`. */
export function matchesAnyToolPattern(toolName: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => matchesToolPattern(toolName, pattern))
}

/** Strip delegation tools from a seat's explicit tool allowlist. */
export function sanitizeSplitWorkAllowlist(
  requested: readonly string[],
  bunnyGuard: Pick<BunnyGuardService, 'isDelegationTool'>,
): string[] {
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const raw of requested) {
    const tool = raw.trim()
    if (tool.length === 0 || seen.has(tool)) continue
    if (BUILTIN_DELEGATION_TOOLS.includes(tool) || bunnyGuard.isDelegationTool(tool)) continue
    seen.add(tool)
    cleaned.push(tool)
  }
  return cleaned
}

/**
 * Strictly sanitize a `think-independently` allowlist so seats can NEVER mutate files,
 * invoke shell commands, message sibling seats, or delegate subagents.
 */
export function sanitizeIndependentThinkAllowlist(
  configuredAllowlist: readonly string[],
  bunnyGuard: Pick<BunnyGuardService, 'isDelegationTool'>,
): string[] {
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const raw of configuredAllowlist) {
    const tool = raw.trim()
    if (tool.length === 0 || seen.has(tool)) continue
    const lower = tool.toLowerCase()
    if (THINK_FORBIDDEN_EXACT.has(lower)) continue
    if (THINK_FORBIDDEN_PREFIXES.some(prefix => lower.startsWith(prefix))) continue
    if (isFileModifyingTool(tool)) continue
    if (bunnyGuard.isDelegationTool(tool)) continue
    seen.add(tool)
    cleaned.push(tool)
  }
  return cleaned
}

/**
 * Build a valid DSH subagent name matching `/^[a-z][a-z0-9-]{0,31}$/` and never `'lead'`,
 * scoped with `roomTag` so repeated seat IDs across rooms do not collide in the same Lead session.
 */
export function sanitizeSubagentName(roomTag: string, seatId: string, index: number): string {
  const cleanTag = roomTag.toLowerCase().replace(/[^a-z0-9]+/gu, '').slice(0, 6) || 'r'
  const cleanSeat = seatId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .replace(/-{2,}/gu, '-')
  const suffix = cleanSeat.length > 0 ? cleanSeat : `s${index + 1}`
  const combined = `h${cleanTag}-${suffix}`.slice(0, 32).replace(/-+$/gu, '')
  if (/^[a-z][a-z0-9-]{0,31}$/u.test(combined) && combined !== 'lead') {
    return combined
  }
  return `h${cleanTag}-seat-${index + 1}`.slice(0, 32)
}

/** Produce a bounded preview string of tool arguments for approval tickets and Lead notifications. */
export function truncateArgumentsPreview(args: unknown, maxLen = 500): string {
  let raw: string
  try {
    raw = JSON.stringify(args) ?? String(args)
  } catch {
    raw = String(args)
  }
  if (raw.length <= maxLen) return raw
  return `${raw.slice(0, Math.max(0, maxLen - 3))}...`
}

/** Extract concatenated plain text from a subagent's output ContentBlocks. */
export function extractOutputText(blocks: readonly ContentBlock[] | undefined): string {
  if (!blocks || blocks.length === 0) return ''
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof (block as { text?: unknown }).text === 'string') {
      parts.push((block as { text: string }).text)
    }
  }
  return parts.join('\n').trim()
}

function tryParseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Not valid JSON
  }
  return undefined
}

function normalizeStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out = raw
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(item => item.length > 0)
  return out
}

/**
 * Optionally parse structured blind-synthesis JSON (`{ stance, confidence, keyEvidence, risks }`)
 * from a `think-independently` perspective's text output while leaving the raw `conclusion` intact.
 */
export function parseThinkStructuredOutput(text: string): ThinkPerspectiveStructuredOutput | undefined {
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined

  let candidate: Record<string, unknown> | undefined
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidate = tryParseJsonObject(trimmed)
  }
  if (candidate === undefined) {
    const fencedRe = /```(?:json)?\s*([\s\S]*?)```/giu
    let match: RegExpExecArray | null
    while ((match = fencedRe.exec(trimmed)) !== null) {
      const inner = match[1]?.trim()
      if (!inner || !inner.startsWith('{')) continue
      candidate = tryParseJsonObject(inner)
      if (candidate !== undefined) break
    }
  }
  if (candidate === undefined) return undefined

  const stance = typeof candidate.stance === 'string' && candidate.stance.trim().length > 0
    ? candidate.stance.trim()
    : undefined

  let confidence: number | string | undefined
  if (typeof candidate.confidence === 'number' && Number.isFinite(candidate.confidence)) {
    confidence = Object.is(candidate.confidence, -0) ? 0 : candidate.confidence
  } else if (typeof candidate.confidence === 'string' && candidate.confidence.trim().length > 0) {
    confidence = candidate.confidence.trim()
  }

  const keyEvidence = normalizeStringArray(candidate.keyEvidence ?? candidate.key_evidence)
  const risks = normalizeStringArray(candidate.risks)

  if (stance === undefined && confidence === undefined && keyEvidence === undefined && risks === undefined) {
    return undefined
  }

  return {
    ...(stance === undefined ? {} : { stance }),
    ...(confidence === undefined ? {} : { confidence }),
    ...(keyEvidence === undefined ? {} : { keyEvidence }),
    ...(risks === undefined ? {} : { risks }),
  }
}
