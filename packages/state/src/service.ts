/**
 * Durable Work Ledger and context-pressure state service (`ctx.bunnyState`).
 *
 * @module @dsh-bunny/state/service
 */

import {
  createEmptyWorkLedger,
  dedupeStrings,
  formatWorkLedgerContext,
  mergeWorkLedger,
} from './schema.js'
import type {
  BunnyStateService,
  DshKvTable,
  PressureSnapshot,
  ResolvedConfig,
  VerificationStatus,
  WorkLedger,
  WorkLedgerPatch,
} from './types.js'

/** Internal controller paired with the public `BunnyStateService`. */
export interface BunnyStateController {
  readonly service: BunnyStateService
  setPressure(sessionId: string, snapshot: PressureSnapshot): void
  getLastPruneTurn(sessionId: string): number | undefined
  setLastPruneTurn(sessionId: string, turn: number): void
  snapshotLedger(sessionId: string): Promise<void>
  recordEvidenceBatch(sessionId: string, paths: readonly string[]): Promise<WorkLedger | undefined>
  clearSessionTransientState(sessionId: string): void
  markClosed(): void
}

function cloneLedger(ledger: WorkLedger): WorkLedger {
  return {
    goal: ledger.goal,
    planSteps: ledger.planSteps.map(step => ({ ...step })),
    completed: [...ledger.completed],
    blockers: [...ledger.blockers],
    evidencePaths: [...ledger.evidencePaths],
    verificationStatus: ledger.verificationStatus,
    ...(ledger.verificationDetails === undefined ? {} : { verificationDetails: ledger.verificationDetails }),
    notes: ledger.notes,
    updatedAt: ledger.updatedAt,
  }
}

function clonePressure(pressure: PressureSnapshot): PressureSnapshot {
  return {
    totalTokens: pressure.totalTokens,
    contextWindow: pressure.contextWindow,
    effectiveWindow: pressure.effectiveWindow,
    ratio: pressure.ratio,
    ...(pressure.softPrunedAtStep === undefined ? {} : { softPrunedAtStep: pressure.softPrunedAtStep }),
  }
}

/**
 * Create the `BunnyStateService` backed by the `bunny_work_ledger` table and
 * transient per-session pressure tracking.
 */
export function createBunnyStateController(options: {
  readonly table: DshKvTable<string, WorkLedger>
  readonly getConfig: () => ResolvedConfig
}): BunnyStateController {
  const { table, getConfig } = options
  const pressures = new Map<string, PressureSnapshot>()
  const lastPruneTurns = new Map<string, number>()
  const writeQueues = new Map<string, Promise<unknown>>()
  let closed = false

  const enqueueSessionWrite = <T>(sessionId: string, task: () => Promise<T>): Promise<T> => {
    const prev = writeQueues.get(sessionId) ?? Promise.resolve()
    const next = prev.then(task, task)
    const tail = next.then(
      () => {
        if (writeQueues.get(sessionId) === tail) writeQueues.delete(sessionId)
      },
      () => {
        if (writeQueues.get(sessionId) === tail) writeQueues.delete(sessionId)
      },
    )
    writeQueues.set(sessionId, tail)
    return next
  }

  const safeGet = (sessionId: string): WorkLedger | undefined => {
    if (closed) return undefined
    try {
      const record = table.get(sessionId)
      return record ? cloneLedger(record) : undefined
    } catch {
      return undefined
    }
  }

  const upsertLedger = (sessionId: string, patch: WorkLedgerPatch): Promise<WorkLedger> => {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      return Promise.reject(new Error('bunnyState.upsertLedger requires a non-empty sessionId'))
    }
    return enqueueSessionWrite(sessionId, async () => {
      const existing = table.get(sessionId)
      const next = mergeWorkLedger(existing, patch)
      await table.put(sessionId, next)
      return cloneLedger(next)
    })
  }

  const recordEvidence = (sessionId: string, evidencePath: string): Promise<WorkLedger> => {
    const trimmed = typeof evidencePath === 'string' ? evidencePath.trim() : ''
    if (trimmed.length === 0) {
      const existing = safeGet(sessionId)
      return Promise.resolve(existing ?? createEmptyWorkLedger())
    }
    return upsertLedger(sessionId, { evidencePaths: [trimmed] })
  }

  const recordEvidenceBatch = (
    sessionId: string,
    paths: readonly string[],
  ): Promise<WorkLedger | undefined> => {
    if (closed) return Promise.resolve(undefined)
    const cleaned = dedupeStrings(paths)
    if (cleaned.length === 0) return Promise.resolve(safeGet(sessionId))
    return enqueueSessionWrite(sessionId, async () => {
      if (closed) return undefined
      const existing = table.get(sessionId)
      const existingSet = new Set(existing?.evidencePaths ?? [])
      const novel = cleaned.filter(p => !existingSet.has(p))
      if (novel.length === 0 && existing !== undefined) {
        return cloneLedger(existing)
      }
      const next = mergeWorkLedger(existing, { evidencePaths: cleaned })
      await table.put(sessionId, next)
      return cloneLedger(next)
    })
  }

  const setVerificationStatus = (
    sessionId: string,
    status: VerificationStatus,
    details?: string,
  ): Promise<WorkLedger> => {
    return upsertLedger(sessionId, {
      verificationStatus: status,
      ...(details === undefined ? {} : { verificationDetails: details }),
    })
  }

  const getPressure = (sessionId: string): PressureSnapshot | undefined => {
    const current = pressures.get(sessionId)
    return current ? clonePressure(current) : undefined
  }

  const formatLedgerContext = (sessionId: string, maxChars?: number): string => {
    const cfg = getConfig()
    const limit = maxChars !== undefined && Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : cfg.maxLedgerContextChars
    return formatWorkLedgerContext(safeGet(sessionId), getPressure(sessionId), {
      maxChars: limit,
      softCompactRatio: cfg.softCompactRatio,
    })
  }

  const snapshotLedger = (sessionId: string): Promise<void> => {
    if (closed) return Promise.resolve()
    return enqueueSessionWrite(sessionId, async () => {
      if (closed) return
      const existing = table.get(sessionId)
      if (existing === undefined) return
      const snapped: WorkLedger = {
        ...cloneLedger(existing),
        updatedAt: Date.now(),
      }
      await table.put(sessionId, snapped)
    })
  }

  const service: BunnyStateService = {
    getLedger: safeGet,
    upsertLedger,
    recordEvidence,
    setVerificationStatus,
    getPressure,
    formatLedgerContext,
  }

  return {
    service,
    setPressure(sessionId: string, snapshot: PressureSnapshot): void {
      pressures.set(sessionId, clonePressure(snapshot))
    },
    getLastPruneTurn(sessionId: string): number | undefined {
      return lastPruneTurns.get(sessionId)
    },
    setLastPruneTurn(sessionId: string, turn: number): void {
      lastPruneTurns.set(sessionId, turn)
    },
    snapshotLedger,
    recordEvidenceBatch,
    clearSessionTransientState(sessionId: string): void {
      pressures.delete(sessionId)
      lastPruneTurns.delete(sessionId)
    },
    markClosed(): void {
      closed = true
    },
  }
}
