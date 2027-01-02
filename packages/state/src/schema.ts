/**
 * Durable `storageDomain` schema, merge logic, and deterministic context
 * formatter for the `@dsh-bunny/state` Work Ledger.
 *
 * @module @dsh-bunny/state/schema
 */

import { createHash } from 'node:crypto'
import { z as zod } from 'zod'
import type {
  ContextArtifact,
  ContextArtifactHandle,
  DshDomainSpec,
  DshDomainTableSpec,
  PlanStepStatus,
  PressureSnapshot,
  VerificationStatus,
  WorkLedger,
  WorkLedgerPatch,
  WorkLedgerPlanStep,
} from './types.js'

/** Name of the persisted `storageDomain` owned by `@dsh-bunny/state` for Work Ledgers. */
export const WORK_LEDGER_DOMAIN_NAME = 'bunny_work_ledger'

/** Name of the persisted `storageDomain` owned by `@dsh-bunny/state` for offloaded context artifacts. */
export const CONTEXT_ARTIFACTS_DOMAIN_NAME = 'bunny_context_artifacts'

/** Default maximum number of artifact index entries rendered in `formatWorkLedgerContext`. */
export const DEFAULT_MAX_ARTIFACT_INDEX_ENTRIES = 16

/** Strict DSH `per-record` filename key pattern enforced by `storage-json`. */
export const SAFE_PER_RECORD_KEY_RE = /^[a-zA-Z0-9_-]+$/

/** Maximum raw key length preserved verbatim before hashing for `per-record` storage. */
export const MAX_SAFE_STORAGE_KEY_LENGTH = 96

/**
 * Map an arbitrary logical identifier (`sessionId`, `artifactId`, custom memory `id`)
 * to a deterministic path-safe `per-record` storage key matching `/^[a-zA-Z0-9_-]+$/`.
 *
 * Path-safe IDs up to 96 chars that do not collide with the `${prefix}_h_` hash
 * namespace are preserved verbatim for backward compatibility; all other IDs map
 * deterministically to `${prefix}_h_${sha256(logicalId).slice(0, 28)}`.
 */
export function toSafeStorageKey(prefix: string, logicalId: string): string {
  const hashPrefix = `${prefix}_h_`
  if (
    logicalId.length > 0
    && logicalId.length <= MAX_SAFE_STORAGE_KEY_LENGTH
    && SAFE_PER_RECORD_KEY_RE.test(logicalId)
    && !logicalId.startsWith(hashPrefix)
  ) {
    return logicalId
  }
  const digest = createHash('sha256').update(logicalId).digest('hex').slice(0, 28)
  return `${hashPrefix}${digest}`
}

/** Zod schema for a single Work Ledger plan step. */
export const PlanStepStatusSchema = zod.enum(['pending', 'in_progress', 'done', 'blocked'])

/** Zod schema for one structured plan step. */
export const WorkLedgerPlanStepSchema = zod.object({
  id: zod.string().min(1),
  title: zod.string(),
  status: PlanStepStatusSchema,
  required: zod.boolean().optional(),
})

/** Zod schema for the verification status enum. */
export const VerificationStatusSchema = zod.enum(['unverified', 'passed', 'failed'])

/** Zod schema validating each persisted `WorkLedger` record in `tables.ledgers`. */
export const WorkLedgerSchema = zod.object({
  goal: zod.string().default(''),
  planSteps: zod.array(WorkLedgerPlanStepSchema).default([]),
  completed: zod.array(zod.string()).default([]),
  blockers: zod.array(zod.string()).default([]),
  evidencePaths: zod.array(zod.string()).default([]),
  verificationStatus: VerificationStatusSchema.default('unverified'),
  verificationDetails: zod.string().optional(),
  mutationRevision: zod.number().int().nonnegative().default(0),
  verifiedAtRevision: zod.number().int().min(-1).default(-1),
  notes: zod.string().default(''),
  updatedAt: zod.number(),
})

/** Table spec typing for `bunny_work_ledger.tables.ledgers`. */
export interface WorkLedgerDomainSpec extends DshDomainSpec {
  readonly name: typeof WORK_LEDGER_DOMAIN_NAME
  readonly version: 1
  readonly layout: 'per-record'
  readonly invalidRecords: 'backup-and-skip'
  readonly tables: {
    readonly ledgers: DshDomainTableSpec<string, WorkLedger>
  }
}

/**
 * StorageDomain specification opened by `@dsh-bunny/state`.
 * Uses `layout: 'per-record'` and `invalidRecords: 'backup-and-skip'` so a
 * single corrupted ledger file never blocks startup.
 */
export const BUNNY_WORK_LEDGER_DOMAIN_SPEC: WorkLedgerDomainSpec = {
  name: WORK_LEDGER_DOMAIN_NAME,
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    ledgers: {
      valueSchema: WorkLedgerSchema,
    },
  },
}

/** Zod schema validating each persisted offloaded context artifact in `tables.artifacts`. */
export const ContextArtifactSchema = zod.object({
  artifactId: zod.string().min(1),
  sessionId: zod.string().min(1),
  title: zod.string().min(1),
  summary: zod.string().default(''),
  content: zod.string(),
  charsStored: zod.number().int().nonnegative(),
  tags: zod.array(zod.string()).default([]),
  createdAt: zod.number(),
})

/** Table spec typing for `bunny_context_artifacts.tables.artifacts`. */
export interface ContextArtifactsDomainSpec extends DshDomainSpec {
  readonly name: typeof CONTEXT_ARTIFACTS_DOMAIN_NAME
  readonly version: 1
  readonly layout: 'per-record'
  readonly invalidRecords: 'backup-and-skip'
  readonly tables: {
    readonly artifacts: DshDomainTableSpec<string, ContextArtifact>
  }
}

/**
 * Separate backward-compatible StorageDomain for model-driven context offload
 * artifacts (`bunny_context_offload` / `bunny_context_recall`).
 */
export const BUNNY_CONTEXT_ARTIFACTS_DOMAIN_SPEC: ContextArtifactsDomainSpec = {
  name: CONTEXT_ARTIFACTS_DOMAIN_NAME,
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    artifacts: {
      valueSchema: ContextArtifactSchema,
    },
  },
}

/** Create an empty baseline ledger object for a new session. */
export function createEmptyWorkLedger(now = Date.now()): WorkLedger {
  return {
    goal: '',
    planSteps: [],
    completed: [],
    blockers: [],
    evidencePaths: [],
    verificationStatus: 'unverified',
    mutationRevision: 0,
    verifiedAtRevision: -1,
    notes: '',
    updatedAt: now,
  }
}

/** Deduplicate and trim a list of non-empty strings while preserving order. */
export function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of items) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function normalizePlanStep(step: WorkLedgerPlanStep): WorkLedgerPlanStep | undefined {
  const id = typeof step.id === 'string' ? step.id.trim() : ''
  if (id.length === 0) return undefined
  const title = typeof step.title === 'string' ? step.title.trim() : ''
  const status: PlanStepStatus =
    step.status === 'pending'
    || step.status === 'in_progress'
    || step.status === 'done'
    || step.status === 'blocked'
      ? step.status
      : 'pending'
  return {
    id,
    title,
    status,
    ...(step.required === undefined ? {} : { required: Boolean(step.required) }),
  }
}

function mergePlanSteps(
  existing: readonly WorkLedgerPlanStep[],
  incoming: readonly WorkLedgerPlanStep[],
  replace: boolean,
): WorkLedgerPlanStep[] {
  if (replace) {
    const out: WorkLedgerPlanStep[] = []
    const byId = new Map<string, number>()
    for (const raw of incoming) {
      const normalized = normalizePlanStep(raw)
      if (!normalized) continue
      const idx = byId.get(normalized.id)
      if (idx !== undefined) {
        out[idx] = normalized
      } else {
        byId.set(normalized.id, out.length)
        out.push(normalized)
      }
    }
    return out
  }

  const out: WorkLedgerPlanStep[] = existing.map(step => ({ ...step }))
  const byId = new Map<string, number>()
  for (let i = 0; i < out.length; i += 1) {
    const step = out[i]
    if (step) byId.set(step.id, i)
  }
  for (const raw of incoming) {
    const normalized = normalizePlanStep(raw)
    if (!normalized) continue
    const idx = byId.get(normalized.id)
    if (idx !== undefined) {
      const prev = out[idx]!
      out[idx] = {
        id: normalized.id,
        title: normalized.title.length > 0 ? normalized.title : prev.title,
        status: normalized.status,
        ...(normalized.required !== undefined
          ? { required: normalized.required }
          : prev.required !== undefined
            ? { required: prev.required }
            : {}),
      }
    } else {
      byId.set(normalized.id, out.length)
      out.push(normalized)
    }
  }
  return out
}

/**
 * Pure merge helper combining an existing `WorkLedger` (if any) with a patch.
 */
export function mergeWorkLedger(
  existing: WorkLedger | undefined,
  patch: WorkLedgerPatch,
  now = Date.now(),
): WorkLedger {
  const base = existing ?? createEmptyWorkLedger(now)
  const goal = patch.goal !== undefined ? patch.goal.trim() : base.goal
  const planSteps = patch.planSteps !== undefined
    ? mergePlanSteps(base.planSteps, patch.planSteps, patch.replacePlanSteps === true)
    : base.planSteps.map(step => ({ ...step }))
  const completed = patch.completed !== undefined
    ? dedupeStrings(patch.replaceCompleted === true ? patch.completed : [...base.completed, ...patch.completed])
    : [...base.completed]
  const blockers = patch.blockers !== undefined
    ? dedupeStrings(patch.blockers)
    : [...base.blockers]
  const evidencePaths = patch.evidencePaths !== undefined
    ? dedupeStrings(patch.replaceEvidencePaths === true ? patch.evidencePaths : [...base.evidencePaths, ...patch.evidencePaths])
    : [...base.evidencePaths]
  const verificationStatus: VerificationStatus = patch.verificationStatus ?? base.verificationStatus
  const verificationDetails = patch.clearVerificationDetails === true
    ? undefined
    : patch.verificationDetails !== undefined
      ? patch.verificationDetails.trim()
      : base.verificationDetails
  const mutationRevision =
    patch.mutationRevision !== undefined
    && Number.isInteger(patch.mutationRevision)
    && patch.mutationRevision >= 0
      ? patch.mutationRevision
      : (Number.isInteger(base.mutationRevision) && base.mutationRevision >= 0 ? base.mutationRevision : 0)
  const verifiedAtRevision =
    patch.verifiedAtRevision !== undefined
    && Number.isInteger(patch.verifiedAtRevision)
    && patch.verifiedAtRevision >= -1
      ? patch.verifiedAtRevision
      : (Number.isInteger(base.verifiedAtRevision) && base.verifiedAtRevision >= -1 ? base.verifiedAtRevision : -1)
  const notes = patch.notes !== undefined ? patch.notes.trim() : base.notes
  const updatedAt = patch.updatedAt !== undefined && Number.isFinite(patch.updatedAt)
    ? patch.updatedAt
    : now

  return {
    goal,
    planSteps,
    completed,
    blockers,
    evidencePaths,
    verificationStatus,
    ...(verificationDetails !== undefined && verificationDetails.length > 0
      ? { verificationDetails }
      : {}),
    mutationRevision,
    verifiedAtRevision,
    notes,
    updatedAt,
  }
}

/** Safely truncate text to at most `maxChars` UTF-16 code units without splitting surrogate pairs. */
export function truncateSafely(text: string, maxChars: number): string {
  const limit = Math.max(0, Math.floor(maxChars))
  if (limit === 0) return ''
  if (text.length <= limit) return text

  const suffix = '\n...[truncated]'
  if (limit <= suffix.length) {
    // Fallback for tiny limits: slice by code points so surrogates stay intact.
    let out = ''
    for (const ch of text) {
      if (out.length + ch.length > limit) break
      out += ch
    }
    return out
  }

  const budget = limit - suffix.length
  let sliceEnd = budget
  // Avoid cutting between a high surrogate (0xD800-0xDBFF) and its trailing low surrogate.
  if (sliceEnd > 0) {
    const code = text.charCodeAt(sliceEnd - 1)
    if (code >= 0xd800 && code <= 0xdbff) {
      sliceEnd -= 1
    }
  }
  return text.slice(0, sliceEnd).trimEnd() + suffix
}

const DEFAULT_MAX_EVIDENCE_PATHS = 12

/**
 * Format a deterministic, concise Work Ledger + context pressure snapshot for
 * `systemPrompt.context` and `bunny_ledger_read`.
 *
 * Designed for provider KV-cache stability: when the ledger and offloaded
 * artifacts have not changed and context pressure is below `softCompactRatio`,
 * fluctuating live token ratios are omitted so the rendered block stays
 * byte-identical across consecutive steps.
 */
export function formatWorkLedgerContext(
  ledger: WorkLedger | undefined,
  pressure: PressureSnapshot | undefined,
  options: {
    readonly maxChars: number
    readonly softCompactRatio?: number
    readonly artifacts?: readonly Pick<ContextArtifactHandle, 'artifactId' | 'title'>[]
    readonly maxArtifactIndexEntries?: number
  },
): string {
  const hasLedgerContent = ledger !== undefined && (
    ledger.goal.length > 0
    || ledger.planSteps.length > 0
    || ledger.completed.length > 0
    || ledger.blockers.length > 0
    || ledger.evidencePaths.length > 0
    || ledger.verificationStatus !== 'unverified'
    || (ledger.verificationDetails !== undefined && ledger.verificationDetails.length > 0)
    || ledger.notes.length > 0
  )

  const artifacts = options.artifacts ?? []
  const hasArtifacts = artifacts.length > 0

  const threshold = options.softCompactRatio ?? 0.6
  const showPressureNotice = pressure !== undefined && (
    pressure.ratio >= threshold
    || pressure.softPrunedAtStep !== undefined
  )

  if (!hasLedgerContent && !hasArtifacts && !showPressureNotice) {
    return ''
  }

  const headerLine = '## Work Ledger (Bunny State)'
  const bodyLines: string[] = []
  const notesLines: string[] = []
  const tailLines: string[] = []

  if (ledger !== undefined && hasLedgerContent) {
    if (ledger.goal.length > 0) {
      bodyLines.push(`- Goal: ${ledger.goal}`)
    }
    const verifyDetail = ledger.verificationDetails ? ` (${ledger.verificationDetails})` : ''
    bodyLines.push(`- Verification: ${ledger.verificationStatus}${verifyDetail}`)

    if (ledger.planSteps.length > 0) {
      bodyLines.push('- Plan Steps:')
      for (const step of ledger.planSteps) {
        const reqTag = step.required ? ' [required]' : ''
        bodyLines.push(`  - [${step.status}] ${step.id}: ${step.title}${reqTag}`)
      }
    }

    if (ledger.completed.length > 0) {
      bodyLines.push('- Completed:')
      for (const item of ledger.completed) {
        bodyLines.push(`  - ${item}`)
      }
    }

    if (ledger.blockers.length > 0) {
      bodyLines.push('- Blockers:')
      for (const blocker of ledger.blockers) {
        bodyLines.push(`  - ${blocker}`)
      }
    }

    if (ledger.evidencePaths.length > 0) {
      const visiblePaths = ledger.evidencePaths.length > DEFAULT_MAX_EVIDENCE_PATHS
        ? ledger.evidencePaths.slice(ledger.evidencePaths.length - DEFAULT_MAX_EVIDENCE_PATHS)
        : ledger.evidencePaths
      const hiddenPaths = ledger.evidencePaths.length - visiblePaths.length

      bodyLines.push('- Evidence Paths:')
      for (const p of visiblePaths) {
        bodyLines.push(`  - ${p}`)
      }
      if (hiddenPaths > 0) {
        bodyLines.push(`  - ... (+${hiddenPaths} more)`)
      }
    }

    if (ledger.notes.length > 0) {
      notesLines.push(`- Notes: ${ledger.notes}`)
    }
  }

  if (hasArtifacts) {
    const maxEntries =
      options.maxArtifactIndexEntries !== undefined
      && Number.isInteger(options.maxArtifactIndexEntries)
      && options.maxArtifactIndexEntries > 0
        ? options.maxArtifactIndexEntries
        : DEFAULT_MAX_ARTIFACT_INDEX_ENTRIES
    const visible = artifacts.length > maxEntries
      ? artifacts.slice(artifacts.length - maxEntries)
      : artifacts
    const hidden = artifacts.length - visible.length

    tailLines.push('- Offloaded Artifacts (use `bunny_context_recall`):')
    for (const art of visible) {
      tailLines.push(`  - ${art.artifactId}: ${art.title}`)
    }
    if (hidden > 0) {
      tailLines.push(`  - ... (+${hidden} earlier offloaded artifacts)`)
    }
  }

  if (showPressureNotice && pressure !== undefined) {
    const thresholdPct = (threshold * 100).toFixed(0)
    if (pressure.ratio >= threshold) {
      const pct = (pressure.ratio * 100).toFixed(1)
      const prunedInfo = pressure.softPrunedAtStep !== undefined
        ? `; soft-pruned at step ${pressure.softPrunedAtStep}`
        : ''
      tailLines.push(
        `- Context Pressure: ${pct}% (${pressure.totalTokens}/${pressure.effectiveWindow} effective tokens, window ${pressure.contextWindow}, soft threshold ${thresholdPct}%${prunedInfo})`,
      )
      tailLines.push(
        '- Compaction Notice: Context pressure reached the early soft-compaction threshold. Keep critical progress in the Work Ledger via `bunny_ledger_update`, offload bulky raw text via `bunny_context_offload`, and keep tool outputs concise.',
      )
    } else if (pressure.softPrunedAtStep !== undefined) {
      tailLines.push(
        `- Context Pressure: below soft threshold (${thresholdPct}%); soft-pruned at step ${pressure.softPrunedAtStep}`,
      )
    }
  }

  const allLines = [headerLine, ...bodyLines, ...notesLines, ...tailLines]
  const fullText = allLines.join('\n')
  const limit = Math.max(0, Math.floor(options.maxChars))
  if (fullText.length <= limit) {
    return fullText
  }

  // Reserve budget so Notes, Offloaded Artifacts, and Compaction Notice are not
  // silently truncated by a large body (e.g. long planSteps/completed/evidencePaths).
  const tailText = tailLines.join('\n')
  const notesText = notesLines.join('\n')
  const bodyText = bodyLines.join('\n')

  const reservedTailLen = tailText.length > 0 ? tailText.length + 1 : 0
  let remaining = limit - headerLine.length - reservedTailLen

  let keptNotes = ''
  if (notesText.length > 0) {
    if (remaining >= notesText.length + 1) {
      keptNotes = notesText
      remaining -= notesText.length + 1
    } else if (remaining > 1) {
      keptNotes = truncateSafely(notesText, remaining - 1)
      remaining = 0
    }
  }

  let keptBody = ''
  if (bodyText.length > 0 && remaining > 1) {
    const bodyBudget = remaining - 1
    keptBody = truncateSafely(bodyText, bodyBudget)
  }

  const assembled = [headerLine, keptBody, keptNotes, tailText]
    .filter(part => part.length > 0)
    .join('\n')
  return truncateSafely(assembled, limit)
}
