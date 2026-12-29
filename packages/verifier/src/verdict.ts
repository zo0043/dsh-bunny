/**
 * Fail-closed JSON verdict parsing (v1 legacy + v2 multi-aspect graded),
 * anti-over-intervention rework gating, and verification/rework prompt
 * builders for `@dsh-bunny/verifier`.
 *
 * @module @dsh-bunny/verifier/verdict
 */

import { formatPassedChecksSummary } from './checks.js'
import type {
  DeterministicCheckResult,
  DshWorkspaceFileDiff,
  ReworkSeverityThreshold,
  TurnChangeEvidence,
  VerificationAspects,
  VerificationFinding,
  VerificationFindingSeverity,
  VerificationVerdict,
} from './types.js'

const INVALID_VERDICT_ISSUE = 'Verifier returned invalid verdict format'
const INVALID_VERDICT_FIX =
  'Ensure deliverables satisfy all requirements and re-verify with a valid structured verdict.'

const FENCED_BLOCK_RE = /```(?:json|JSON)?\s*\r?\n([\s\S]*?)```/g
const VALID_FINDING_SEVERITIES = new Set<VerificationFindingSeverity>(['blocker', 'warning', 'nit'])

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

function parseAspects(raw: unknown): VerificationAspects | undefined | null {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (
    typeof obj.completeness !== 'boolean'
    || typeof obj.correctness !== 'boolean'
    || typeof obj.safety !== 'boolean'
  ) {
    return null
  }
  return {
    completeness: obj.completeness,
    correctness: obj.correctness,
    safety: obj.safety,
  }
}

function parseFindings(raw: unknown): VerificationFinding[] | undefined | null {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) return null
  const out: VerificationFinding[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return null
    }
    const obj = item as Record<string, unknown>
    if (typeof obj.severity !== 'string') return null
    const severityNorm = obj.severity.trim().toLowerCase()
    if (!VALID_FINDING_SEVERITIES.has(severityNorm as VerificationFindingSeverity)) {
      return null
    }
    if (typeof obj.issue !== 'string' || obj.issue.trim().length === 0) {
      return null
    }
    if (obj.requiredFix !== undefined && typeof obj.requiredFix !== 'string') {
      return null
    }
    if (obj.file !== undefined && typeof obj.file !== 'string') {
      return null
    }
    if (obj.line !== undefined && (typeof obj.line !== 'number' || !Number.isInteger(obj.line) || obj.line <= 0)) {
      return null
    }

    const file = typeof obj.file === 'string' && obj.file.trim().length > 0
      ? obj.file.trim()
      : undefined
    const line = typeof obj.line === 'number' ? obj.line : undefined
    const issue = obj.issue.trim()
    const requiredFix = typeof obj.requiredFix === 'string' ? obj.requiredFix.trim() : ''

    out.push({
      severity: severityNorm as VerificationFindingSeverity,
      ...(file !== undefined ? { file } : {}),
      ...(line !== undefined ? { line } : {}),
      issue,
      requiredFix,
    })
  }
  return out
}

function formatFindingIssue(finding: VerificationFinding): string {
  const loc = finding.file !== undefined
    ? (finding.line !== undefined ? ` (${finding.file}:${finding.line})` : ` (${finding.file})`)
    : ''
  return `[${finding.severity}]${loc} ${finding.issue}`
}

function listFailedAspectNames(aspects: VerificationAspects | undefined): string[] {
  if (!aspects) return []
  const failed: string[] = []
  if (!aspects.completeness) failed.push('completeness')
  if (!aspects.correctness) failed.push('correctness')
  if (!aspects.safety) failed.push('safety')
  return failed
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

  const explicitIssues = sanitizeStringList(record.issues)
  const explicitFixes = sanitizeStringList(record.requiredFixes)
  if (explicitIssues === undefined || explicitFixes === undefined) {
    return undefined
  }

  const aspects = parseAspects(record.aspects)
  if (aspects === null) {
    return undefined
  }

  const findings = parseFindings(record.findings)
  if (findings === null) {
    return undefined
  }

  const failedAspects = listFailedAspectNames(aspects)
  const hasFailedAspect = failedAspects.length > 0
  const hasBlockerFinding = findings !== undefined && findings.some(f => f.severity === 'blocker')

  // Fail-closed aspect & blocker enforcement: never allow `passed: true` if
  // any aspect failed or any blocker finding was reported.
  const effectivePassed = record.passed && !hasFailedAspect && !hasBlockerFinding

  const derivedIssues = findings !== undefined && findings.length > 0
    ? findings.map(formatFindingIssue)
    : []
  const derivedFixes = findings !== undefined && findings.length > 0
    ? findings
        .map(f => (f.requiredFix.length > 0 ? f.requiredFix : f.issue))
        .filter(s => s.length > 0)
    : []

  const issues = (record.issues === undefined || (explicitIssues.length === 0 && !effectivePassed && derivedIssues.length > 0))
    ? derivedIssues
    : explicitIssues
  const requiredFixes = (record.requiredFixes === undefined || (explicitFixes.length === 0 && !effectivePassed && derivedFixes.length > 0))
    ? derivedFixes
    : explicitFixes

  const extraFields = {
    ...(aspects !== undefined ? { aspects } : {}),
    ...(findings !== undefined ? { findings } : {}),
  }

  if (effectivePassed) {
    return {
      passed: true,
      issues,
      requiredFixes,
      ...extraFields,
      rawOutput,
    }
  }

  const finalIssues = issues.length > 0
    ? issues
    : (hasFailedAspect
        ? [`Failed verification aspect(s): ${failedAspects.join(', ')}.`]
        : ['Verification failed without specific issues listed.'])

  const finalFixes = requiredFixes.length > 0
    ? requiredFixes
    : (issues.length > 0
        ? [...issues]
        : (hasFailedAspect
            ? [`Address the failed verification aspect(s) (${failedAspects.join(', ')}) and re-verify deliverables.`]
            : ['Address the verification failure and re-verify deliverables.']))

  return {
    passed: false,
    issues: finalIssues,
    requiredFixes: finalFixes,
    ...extraFields,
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
 * Accepts BOTH legacy v1 (`{ passed, issues, requiredFixes }`) and v2 graded
 * (`{ passed, aspects, findings, issues?, requiredFixes? }`) formats across:
 * 1. Direct raw JSON
 * 2. Markdown fenced code blocks (```` ```json ... ``` ```` or ```` ``` ... ``` ````)
 * 3. Embedded JSON objects within surrounding prose
 *
 * Enforces fail-closed aspect/severity checks: any `false` aspect flag or any
 * `'blocker'` finding forces `passed: false` even if the model emitted `passed: true`.
 * Any unparseable, empty, or schema-invalid output fails closed (`passed: false`).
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

function findingMeetsThreshold(
  severity: VerificationFindingSeverity,
  threshold: ReworkSeverityThreshold,
): boolean {
  if (threshold === 'warning') {
    return severity === 'blocker' || severity === 'warning'
  }
  return severity === 'blocker'
}

/**
 * Anti-over-intervention rework gate: decides whether a verdict should trigger
 * silent `agent.steer` rework or be treated as passing / passing-with-notes.
 *
 * - Returns `false` if `verdict.passed` is `true`.
 * - Returns `true` if any explicit `aspects` flag is `false`.
 * - If structured `findings` are present and non-empty AND all `aspects` are
 *   `true` (or absent), returns `true` ONLY when at least one finding meets or
 *   exceeds `reworkOnSeverity` (`'blocker'` or `'warning'`). Otherwise returns
 *   `false` so non-blocking nits/notes do not disrupt a working trajectory.
 * - Falls back to `true` for legacy failed verdicts without structured findings.
 */
export function shouldTriggerRework(
  verdict: VerificationVerdict,
  reworkOnSeverity: ReworkSeverityThreshold = 'blocker',
): boolean {
  if (verdict.passed) return false

  if (listFailedAspectNames(verdict.aspects).length > 0) {
    return true
  }

  if (verdict.findings !== undefined && verdict.findings.length > 0) {
    return verdict.findings.some(f => findingMeetsThreshold(f.severity, reworkOnSeverity))
  }

  return true
}

/** Format a concise summary when a turn passes with non-blocking findings/notes. */
export function formatPassedWithNotesSummary(verdict: VerificationVerdict): string {
  const sourceLabel = verdict.source ? ` (${verdict.source})` : ''
  const notes = verdict.findings && verdict.findings.length > 0
    ? verdict.findings.map(formatFindingIssue)
    : verdict.issues
  if (notes.length === 0) {
    return `Verification passed${sourceLabel}.`
  }
  return `Verification passed with non-blocking notes${sourceLabel}: ${notes.join('; ')}`.slice(0, 1200)
}

/** Format a concise single-string summary for `bunnyState.setVerificationStatus`. */
export function formatVerdictSummary(verdict: VerificationVerdict): string {
  if (verdict.passed) {
    if (verdict.findings && verdict.findings.length > 0) {
      return formatPassedWithNotesSummary(verdict)
    }
    return verdict.source ? `Verification passed (${verdict.source}).` : 'Verification passed.'
  }
  const parts: string[] = []
  const failedAspects = listFailedAspectNames(verdict.aspects)
  if (failedAspects.length > 0) {
    parts.push(`Failed aspects: ${failedAspects.join(', ')}`)
  }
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
  /** Original ground-truth user prompt extracted from the session. */
  readonly initialUserPrompt?: string
  /** Main agent's proposed final reply (omitted when `blindToAssistantProse` is true). */
  readonly lastAssistantReply?: string
  /** When true (default), omit `lastAssistantReply` to prevent confirmation/anchoring bias. */
  readonly blindToAssistantProse?: boolean
  /** Passing Step-1 deterministic check results passed through as external evidence. */
  readonly passedCheckResults?: readonly DeterministicCheckResult[]
  readonly readOnlyTools: readonly string[]
}

/**
 * Construct the isolated read-only Verifier prompt containing the ground-truth
 * user prompt, Work Ledger snapshot, Step-1 deterministic check evidence,
 * workspace change summary/diffs, and strict v2 multi-aspect JSON verdict contract.
 */
export function buildVerifierPrompt(input: VerifierPromptInput): string {
  const isBlind = input.blindToAssistantProse ?? true

  const sections: string[] = [
    'You are an independent, read-only Delivery Verifier.',
    'Your job is to inspect the deliverables from the turn below and verify whether the requested work is complete, correct, and safe (free of regressions or unauthorized changes).',
    `Constraints: You may ONLY use read-only inspection tools (${input.readOnlyTools.join(', ') || 'none'}). Do NOT modify files, run mutating operations, or delegate to other agents.`,
  ]

  if (input.cwd) {
    sections.push(`Working Directory: ${input.cwd}`)
  }

  if (input.initialUserPrompt && input.initialUserPrompt.trim().length > 0) {
    const trimmed = input.initialUserPrompt.trim()
    const clipped = trimmed.length > 2500 ? `${trimmed.slice(0, 2500)}\n... (truncated)` : trimmed
    sections.push('## Original User Request (Ground Truth)', clipped)
  }

  sections.push(
    '## Work Ledger Snapshot',
    input.ledgerContext.trim().length > 0 ? input.ledgerContext.trim() : '(No Work Ledger recorded for this session.)',
  )

  if (input.passedCheckResults && input.passedCheckResults.length > 0) {
    const summary = formatPassedChecksSummary(input.passedCheckResults)
    if (summary.length > 0) {
      sections.push('## Step-1 Deterministic Checks (All Passed)', summary)
    }
  }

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
    changeLines.push(
      isBlind
        ? '(No workspace file changes recorded; verify against the original user request and Work Ledger.)'
        : '(No workspace file changes recorded; verify against the Work Ledger and final response.)',
    )
  }
  sections.push('## Turn Workspace Changes & Deliverables', changeLines.join('\n'))

  if (input.evidence.diffs.length > 0) {
    const diffBlocks = input.evidence.diffs.map(d => formatDiffSnippet(d, 2000))
    sections.push('## File Diffs (Truncated Preview)', diffBlocks.join('\n\n'))
  }

  if (!isBlind && input.lastAssistantReply && input.lastAssistantReply.trim().length > 0) {
    const trimmed = input.lastAssistantReply.trim()
    const clipped = trimmed.length > 2500 ? `${trimmed.slice(0, 2500)}\n... (truncated)` : trimmed
    sections.push('## Main Agent Proposed Final Response', clipped)
  }

  sections.push(
    '## Required Output Format',
    'Respond with ONLY a single JSON object matching this exact schema (no extra commentary outside JSON):',
    '{"passed": boolean, "aspects": {"completeness": boolean, "correctness": boolean, "safety": boolean}, "findings": [{"severity": "blocker" | "warning" | "nit", "file": string?, "line": number?, "issue": string, "requiredFix": string}]}',
    '- Evaluate each aspect independently: "completeness" (all user requirements satisfied), "correctness" (logic, syntax, and tests accurate), "safety" (no unauthorized changes, secret leaks, or destructive regressions).',
    '- Set "passed": true ONLY if all three aspects are true and there are no "blocker" findings.',
    '- Classify findings strictly: "blocker" (must fix before delivery), "warning" (notable risk/defect), or "nit" (minor polish/style note).',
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

  const failedAspects = listFailedAspectNames(verdict.aspects)
  if (failedAspects.length > 0) {
    lines.push(`Failed aspects: ${failedAspects.join(', ')}`)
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
