/**
 * Fail-closed JSON verdict parsing and verification/rework prompt builders
 * for `@dsh-bunny/verifier`.
 *
 * @module @dsh-bunny/verifier/verdict
 */

import type {
  DshWorkspaceFileDiff,
  TurnChangeEvidence,
  VerificationVerdict,
} from './types.js'

const INVALID_VERDICT_ISSUE = 'Verifier returned invalid verdict format'
const INVALID_VERDICT_FIX =
  'Ensure deliverables satisfy all requirements and re-verify with a valid structured verdict.'

const FENCED_BLOCK_RE = /```(?:json|JSON)?\s*\r?\n([\s\S]*?)```/g

function sanitizeStringList(value: unknown): string[] | undefined {
  if (value === undefined) return []
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed.length > 0) out.push(trimmed)
  }
  return out
}

function tryNormalizeVerdictObject(
  candidate: unknown,
  rawOutput: string,
): VerificationVerdict | undefined {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return undefined
  }
  const record = candidate as Record<string, unknown>
  if (typeof record.passed !== 'boolean') {
    return undefined
  }

  const issues = sanitizeStringList(record.issues)
  const requiredFixes = sanitizeStringList(record.requiredFixes)
  if (issues === undefined || requiredFixes === undefined) {
    return undefined
  }

  if (record.passed) {
    return {
      passed: true,
      issues,
      requiredFixes,
      rawOutput,
    }
  }

  return {
    passed: false,
    issues: issues.length > 0 ? issues : ['Verification failed without specific issues listed.'],
    requiredFixes: requiredFixes.length > 0
      ? requiredFixes
      : (issues.length > 0 ? [...issues] : ['Address the verification failure and re-verify deliverables.']),
    rawOutput,
  }
}

function tryParseJsonVerdict(jsonText: string, rawOutput: string): VerificationVerdict | undefined {
  const trimmed = jsonText.trim()
  if (trimmed.length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return tryNormalizeVerdictObject(parsed, rawOutput)
  } catch {
    return undefined
  }
}

/**
 * Scan balanced `{ ... }` JSON object candidates in prose text, respecting
 * JSON string literals and escape sequences.
 */
function extractEmbeddedJsonObjects(text: string): string[] {
  const candidates: string[] = []
  let inString = false
  let escaped = false
  let depth = 0
  let start = -1

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      continue
    }

    if (ch === '{') {
      if (depth === 0) start = i
      depth += 1
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1
        if (depth === 0 && start >= 0) {
          candidates.push(text.slice(start, i + 1))
          start = -1
        }
      }
    }
  }

  return candidates
}

/**
 * Parse raw Verifier LLM output into a fail-closed {@link VerificationVerdict}.
 *
 * Accepts:
 * 1. Direct raw JSON (`{ "passed": boolean, "issues": string[], "requiredFixes": string[] }`)
 * 2. Markdown fenced code blocks (```` ```json ... ``` ```` or ```` ``` ... ``` ````)
 * 3. Embedded JSON objects within surrounding prose
 *
 * Any unparseable, empty, or schema-invalid output fails closed (`passed: false`)
 * so malformed responses can never falsely pass verification.
 */
export function parseVerificationVerdict(text: string): VerificationVerdict {
  const raw = typeof text === 'string' ? text : ''
  const trimmed = raw.trim()

  if (trimmed.length === 0) {
    return {
      passed: false,
      issues: [INVALID_VERDICT_ISSUE],
      requiredFixes: [INVALID_VERDICT_FIX],
      rawOutput: raw,
    }
  }

  // 1. Direct raw JSON
  const direct = tryParseJsonVerdict(trimmed, raw)
  if (direct !== undefined) return direct

  // 2. Markdown fenced blocks (prefer the last valid verdict block)
  const fencedMatches: string[] = []
  FENCED_BLOCK_RE.lastIndex = 0
  let match: RegExpExecArray | null = FENCED_BLOCK_RE.exec(raw)
  while (match !== null) {
    if (match[1] !== undefined) fencedMatches.push(match[1])
    match = FENCED_BLOCK_RE.exec(raw)
  }
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    const candidate = fencedMatches[i]
    if (candidate === undefined) continue
    const parsed = tryParseJsonVerdict(candidate, raw)
    if (parsed !== undefined) return parsed
  }

  // 3. Embedded balanced JSON objects in prose (prefer the last valid verdict)
  const embedded = extractEmbeddedJsonObjects(raw)
  for (let i = embedded.length - 1; i >= 0; i -= 1) {
    const candidate = embedded[i]
    if (candidate === undefined) continue
    const parsed = tryParseJsonVerdict(candidate, raw)
    if (parsed !== undefined) return parsed
  }

  // Fail closed on unparseable or invalid format
  return {
    passed: false,
    issues: [INVALID_VERDICT_ISSUE],
    requiredFixes: [INVALID_VERDICT_FIX],
    rawOutput: raw,
  }
}

/** Format a concise single-string summary for `bunnyState.setVerificationStatus`. */
export function formatVerdictSummary(verdict: VerificationVerdict): string {
  if (verdict.passed) {
    return verdict.source ? `Verification passed (${verdict.source}).` : 'Verification passed.'
  }
  const parts: string[] = []
  if (verdict.issues.length > 0) {
    parts.push(`Issues: ${verdict.issues.join('; ')}`)
  }
  if (verdict.requiredFixes.length > 0) {
    parts.push(`Required fixes: ${verdict.requiredFixes.join('; ')}`)
  }
  const joined = parts.join(' | ')
  const prefix = verdict.source ? `[${verdict.source}] ` : ''
  return `${prefix}${joined || 'Verification failed.'}`.slice(0, 1200)
}

function formatDiffSnippet(diff: DshWorkspaceFileDiff, maxChars: number): string {
  if (diff.kind === 'binary') return `--- ${diff.display} (binary file)`
  if (diff.kind === 'oversized') return `--- ${diff.display} (oversized file)`

  const lines: string[] = [`--- ${diff.display}`]
  let charCount = lines[0]?.length ?? 0
  for (const hunk of diff.hunks) {
    const header = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`
    if (charCount + header.length + 1 > maxChars) {
      lines.push('... (diff truncated)')
      break
    }
    lines.push(header)
    charCount += header.length + 1
    for (const line of hunk.lines) {
      if (charCount + line.length + 1 > maxChars) {
        lines.push('... (diff truncated)')
        return lines.join('\n')
      }
      lines.push(line)
      charCount += line.length + 1
    }
  }
  return lines.join('\n')
}

export interface VerifierPromptInput {
  readonly sessionId: string
  readonly turn: number
  readonly cwd?: string
  readonly ledgerContext: string
  readonly evidence: TurnChangeEvidence
  readonly lastAssistantReply?: string
  readonly readOnlyTools: readonly string[]
}

/**
 * Construct the isolated read-only Verifier prompt containing the Work Ledger
 * snapshot, workspace change summary/diffs, and strict JSON verdict contract.
 */
export function buildVerifierPrompt(input: VerifierPromptInput): string {
  const sections: string[] = [
    'You are an independent, read-only Delivery Verifier.',
    'Your job is to inspect the deliverables from the turn below and verify whether the requested work is accurate, complete, and free of regressions or obvious defects.',
    `Constraints: You may ONLY use read-only inspection tools (${input.readOnlyTools.join(', ') || 'none'}). Do NOT modify files, run mutating operations, or delegate to other agents.`,
  ]

  if (input.cwd) {
    sections.push(`Working Directory: ${input.cwd}`)
  }

  sections.push(
    '## Work Ledger Snapshot',
    input.ledgerContext.trim().length > 0 ? input.ledgerContext.trim() : '(No Work Ledger recorded for this session.)',
  )

  const changeLines: string[] = []
  if (input.evidence.workspaceSummary) {
    const s = input.evidence.workspaceSummary
    changeLines.push(
      `Workspace summary (turn ${s.turn}): ${s.total} file(s), +${s.added}/-${s.deleted} lines.`,
    )
    for (const f of s.files.slice(0, 30)) {
      const tag = f.binary ? ' [binary]' : f.oversized ? ' [oversized]' : ''
      changeLines.push(`- ${f.display} (+${f.added}/-${f.deleted})${tag}`)
    }
  }
  if (input.evidence.modifiedPaths.length > 0) {
    changeLines.push(`Modified paths observed via tool results: ${input.evidence.modifiedPaths.join(', ')}`)
  }
  if (input.evidence.presentedPaths.length > 0) {
    changeLines.push(`Presented deliverables: ${input.evidence.presentedPaths.join(', ')}`)
  }
  if (changeLines.length === 0) {
    changeLines.push('(No workspace file changes recorded; verify against the Work Ledger and final response.)')
  }
  sections.push('## Turn Workspace Changes & Deliverables', changeLines.join('\n'))

  if (input.evidence.diffs.length > 0) {
    const diffBlocks = input.evidence.diffs.map(d => formatDiffSnippet(d, 2000))
    sections.push('## File Diffs (Truncated Preview)', diffBlocks.join('\n\n'))
  }

  if (input.lastAssistantReply && input.lastAssistantReply.trim().length > 0) {
    const trimmed = input.lastAssistantReply.trim()
    const clipped = trimmed.length > 2500 ? `${trimmed.slice(0, 2500)}\n... (truncated)` : trimmed
    sections.push('## Main Agent Proposed Final Response', clipped)
  }

  sections.push(
    '## Required Output Format',
    'Respond with ONLY a single JSON object matching this exact schema (no extra commentary outside JSON):',
    '{"passed": boolean, "issues": string[], "requiredFixes": string[]}',
    '- Set "passed": true ONLY if the deliverables satisfy the Work Ledger and have no blocking defects.',
    '- When "passed": false, list each concrete defect in "issues" and each actionable remediation step in "requiredFixes".',
  )

  return sections.join('\n\n')
}

/**
 * Construct the internal silent-rework steering message injected via
 * `agent.steer(...)` inside `agent/turn-stopping`.
 */
export function buildSilentReworkPrompt(
  verdict: VerificationVerdict,
  attempt: number,
  maxSilentReworks: number,
): string {
  const lines: string[] = [
    `[Internal Delivery Verification Failed — Silent Rework ${attempt}/${maxSilentReworks}]`,
    'Your turn did not pass pre-delivery verification. Do not finish yet; fix the issues below directly and verify your changes before responding to the user.',
  ]

  if (verdict.source) {
    lines.push(`Verification stage: ${verdict.source}`)
  }

  if (verdict.issues.length > 0) {
    lines.push('', 'Issues detected:')
    for (const issue of verdict.issues) {
      lines.push(`- ${issue}`)
    }
  }

  if (verdict.requiredFixes.length > 0) {
    lines.push('', 'Required fixes:')
    for (const fix of verdict.requiredFixes) {
      lines.push(`- ${fix}`)
    }
  }

  return lines.join('\n')
}
