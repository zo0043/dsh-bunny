/**
 * Durable `storageDomain` schema, merge logic, and deterministic context
 * formatter for the `@dsh-bunny/state` Work Ledger.
 *
 * @module @dsh-bunny/state/schema
 */

import { z as zod } from 'zod'
import type {
  DshDomainSpec,
  DshDomainTableSpec,
  PlanStepStatus,
  PressureSnapshot,
  VerificationStatus,
  WorkLedger,
  WorkLedgerPatch,
  WorkLedgerPlanStep,
} from './types.js'

/** Name of the persisted `storageDomain` owned by `@dsh-bunny/state`. */
export const WORK_LEDGER_DOMAIN_NAME = 'bunny_work_ledger'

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

/** Create an empty baseline ledger object for a new session. */
export function createEmptyWorkLedger(now = Date.now()): WorkLedger {
  return {
    goal: '',
    planSteps: [],
    completed: [],
    blockers: [],
    evidencePaths: [],
    verificationStatus: 'unverified',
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
  const verificationDetails = patch.verificationDetails !== undefined
    ? patch.verificationDetails.trim()
    : base.verificationDetails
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

/**
 * Format a deterministic, concise Work Ledger + context pressure snapshot for
 * `systemPrompt.context` and `bunny_ledger_read`.
 */
export function formatWorkLedgerContext(
  ledger: WorkLedger | undefined,
  pressure: PressureSnapshot | undefined,
  options: { readonly maxChars: number; readonly softCompactRatio?: number },
): string {
  const lines: string[] = []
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

  const threshold = options.softCompactRatio ?? 0.6
  const showPressureNotice = pressure !== undefined && (
    hasLedgerContent
    || pressure.ratio >= threshold
    || pressure.softPrunedAtStep !== undefined
  )

  if (!hasLedgerContent && !showPressureNotice) {
    return ''
  }

  lines.push('## Work Ledger (Bunny State)')

  if (ledger !== undefined && hasLedgerContent) {
    if (ledger.goal.length > 0) {
      lines.push(`- Goal: ${ledger.goal}`)
    }
    const verifyDetail = ledger.verificationDetails ? ` (${ledger.verificationDetails})` : ''
    lines.push(`- Verification: ${ledger.verificationStatus}${verifyDetail}`)

    if (ledger.planSteps.length > 0) {
      lines.push('- Plan Steps:')
      for (const step of ledger.planSteps) {
        const reqTag = step.required ? ' [required]' : ''
        lines.push(`  - [${step.status}] ${step.id}: ${step.title}${reqTag}`)
      }
    }

    if (ledger.completed.length > 0) {
      lines.push('- Completed:')
      for (const item of ledger.completed) {
        lines.push(`  - ${item}`)
      }
    }

    if (ledger.blockers.length > 0) {
      lines.push('- Blockers:')
      for (const blocker of ledger.blockers) {
        lines.push(`  - ${blocker}`)
      }
    }

    if (ledger.evidencePaths.length > 0) {
      lines.push('- Evidence Paths:')
      for (const p of ledger.evidencePaths) {
        lines.push(`  - ${p}`)
      }
    }

    if (ledger.notes.length > 0) {
      lines.push(`- Notes: ${ledger.notes}`)
    }
  }

  if (showPressureNotice && pressure !== undefined) {
    const pct = (pressure.ratio * 100).toFixed(1)
    const thresholdPct = (threshold * 100).toFixed(0)
    const prunedInfo = pressure.softPrunedAtStep !== undefined
      ? `; soft-pruned at step ${pressure.softPrunedAtStep}`
      : ''
    lines.push(
      `- Context Pressure: ${pct}% (${pressure.totalTokens}/${pressure.effectiveWindow} effective tokens, window ${pressure.contextWindow}, soft threshold ${thresholdPct}%${prunedInfo})`,
    )
    if (pressure.ratio >= threshold) {
      lines.push(
        '- Compaction Notice: Context pressure reached the early soft-compaction threshold. Keep critical progress in the Work Ledger via `bunny_ledger_update` and keep tool outputs concise.',
      )
    }
  }

  return truncateSafely(lines.join('\n'), options.maxChars)
}
