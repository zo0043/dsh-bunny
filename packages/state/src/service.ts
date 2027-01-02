/**
 * Durable Work Ledger, offloaded context artifacts, and context-pressure state
 * service (`ctx.bunnyState`).
 *
 * @module @dsh-bunny/state/service
 */

import { randomBytes } from 'node:crypto'
import { deriveRepoScope, type PersonalMemoryStore } from './memory.js'
import {
  createEmptyWorkLedger,
  dedupeStrings,
  formatWorkLedgerContext,
  mergeWorkLedger,
  toSafeStorageKey,
} from './schema.js'
import type {
  ApproveQuarantinedResult,
  BunnyStateService,
  ContextArtifact,
  ContextArtifactHandle,
  DshKvTable,
  ForgetMemoryOptions,
  ForgetMemoryResult,
  FormatPersonalMemoryOptions,
  ListQuarantinedFilter,
  MemoryEmbedder,
  MemoryEpisode,
  MemoryOutcomeUpdate,
  MemoryPruneOptions,
  MemoryPruneResult,
  MemoryReward,
  MemoryStats,
  MemoryStatsQuery,
  OffloadArtifactInput,
  PressureSnapshot,
  QuarantinedMemoryDecision,
  RecalledMemoryItem,
  RecallMemoryQuery,
  RecordEpisodeInput,
  RememberFactInput,
  RememberFactResult,
  ResolvedConfig,
  UpsertProcedureInput,
  UpsertProcedureResult,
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
  getZeroSavingsSurfaceLength(sessionId: string): number | undefined
  setZeroSavingsSurfaceLength(sessionId: string, surfaceLength: number): void
  clearZeroSavingsSurfaceLength(sessionId: string): void
  observeSessionCwd(sessionId: string, cwd: string | undefined): void
  snapshotLedger(sessionId: string): Promise<void>
  recordEvidenceBatch(sessionId: string, paths: readonly string[]): Promise<WorkLedger | undefined>
  recordMutationFromHook(sessionId: string, paths: readonly string[]): Promise<WorkLedger | undefined>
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
    mutationRevision: ledger.mutationRevision ?? 0,
    verifiedAtRevision: ledger.verifiedAtRevision ?? -1,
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

function toArtifactHandle(artifact: ContextArtifact): ContextArtifactHandle {
  return {
    artifactId: artifact.artifactId,
    title: artifact.title,
    summary: artifact.summary,
    charsStored: artifact.charsStored,
    tags: [...artifact.tags],
    createdAt: artifact.createdAt,
  }
}

function cloneArtifact(artifact: ContextArtifact): ContextArtifact {
  return {
    ...toArtifactHandle(artifact),
    sessionId: artifact.sessionId,
    content: artifact.content,
  }
}

function compareArtifactsFifo(a: ContextArtifact, b: ContextArtifact): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0
}

/**
 * Create the `BunnyStateService` backed by the `bunny_work_ledger` table,
 * optional `bunny_context_artifacts` table, optional `bunny_personal_memory`
 * store, and transient per-session pressure / zero-savings backoff tracking.
 */
export function createBunnyStateController(options: {
  readonly table: DshKvTable<string, WorkLedger>
  readonly artifactsTable?: DshKvTable<string, ContextArtifact>
  readonly memoryStore?: PersonalMemoryStore
  readonly resolveSessionCwd?: (sessionId: string) => string | undefined
  readonly getConfig: () => ResolvedConfig
}): BunnyStateController {
  const { table, artifactsTable, memoryStore, resolveSessionCwd, getConfig } = options
  const pressures = new Map<string, PressureSnapshot>()
  const lastPruneTurns = new Map<string, number>()
  const zeroSavingsSurfaceLengths = new Map<string, number>()
  const observedSessionCwds = new Map<string, string>()
  const pendingMutationRevisionBySession = new Map<string, number>()
  const writeQueues = new Map<string, Promise<unknown>>()
  let lastArtifactTimestamp = 0
  let closed = false

  const ledgerStorageKey = (sessionId: string): string => toSafeStorageKey('sess', sessionId)
  const artifactStorageKey = (artifactId: string): string => toSafeStorageKey('art', artifactId)

  const incrementPendingMutation = (sessionId: string): void => {
    pendingMutationRevisionBySession.set(sessionId, (pendingMutationRevisionBySession.get(sessionId) ?? 0) + 1)
  }

  const decrementPendingMutation = (sessionId: string): void => {
    const current = pendingMutationRevisionBySession.get(sessionId) ?? 0
    if (current <= 1) {
      pendingMutationRevisionBySession.delete(sessionId)
    } else {
      pendingMutationRevisionBySession.set(sessionId, current - 1)
    }
  }

  const enqueueSessionWrite = <T>(sessionId: string, task: () => Promise<T>): Promise<T> => {
    const queueKey = ledgerStorageKey(sessionId)
    const prev = writeQueues.get(queueKey) ?? Promise.resolve()
    const next = prev.then(task, task)
    const tail = next.then(
      () => {
        if (writeQueues.get(queueKey) === tail) writeQueues.delete(queueKey)
      },
      () => {
        if (writeQueues.get(queueKey) === tail) writeQueues.delete(queueKey)
      },
    )
    writeQueues.set(queueKey, tail)
    return next
  }

  const safeGet = (sessionId: string): WorkLedger | undefined => {
    if (closed) return undefined
    try {
      const record = table.get(ledgerStorageKey(sessionId))
      const pending = pendingMutationRevisionBySession.get(sessionId) ?? 0
      if (pending > 0) {
        const base = record ? cloneLedger(record) : createEmptyWorkLedger()
        return {
          goal: base.goal,
          planSteps: base.planSteps,
          completed: base.completed,
          blockers: base.blockers,
          evidencePaths: base.evidencePaths,
          verificationStatus: 'unverified',
          mutationRevision: base.mutationRevision + pending,
          verifiedAtRevision: base.verifiedAtRevision,
          notes: base.notes,
          updatedAt: base.updatedAt,
        }
      }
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
      const storageKey = ledgerStorageKey(sessionId)
      const existing = table.get(storageKey)
      const next = mergeWorkLedger(existing, patch)
      await table.put(storageKey, next)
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
      const storageKey = ledgerStorageKey(sessionId)
      const existing = table.get(storageKey)
      const existingSet = new Set(existing?.evidencePaths ?? [])
      const novel = cleaned.filter(p => !existingSet.has(p))
      if (novel.length === 0 && existing !== undefined) {
        return cloneLedger(existing)
      }
      const next = mergeWorkLedger(existing, { evidencePaths: cleaned })
      await table.put(storageKey, next)
      return cloneLedger(next)
    })
  }

  const recordMutation = (
    sessionId: string,
    paths?: readonly string[],
  ): Promise<WorkLedger> => {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      return Promise.reject(new Error('bunnyState.recordMutation requires a non-empty sessionId'))
    }
    const cleaned = paths !== undefined ? dedupeStrings(paths) : []
    incrementPendingMutation(sessionId)
    return enqueueSessionWrite(sessionId, async () => {
      try {
        const storageKey = ledgerStorageKey(sessionId)
        const existing = table.get(storageKey)
        const prevRevision = existing?.mutationRevision ?? 0
        const next = mergeWorkLedger(existing, {
          ...(cleaned.length > 0 ? { evidencePaths: cleaned } : {}),
          mutationRevision: prevRevision + 1,
          verificationStatus: 'unverified',
          clearVerificationDetails: true,
        })
        await table.put(storageKey, next)
        return cloneLedger(next)
      } finally {
        decrementPendingMutation(sessionId)
      }
    })
  }

  const recordMutationFromHook = (
    sessionId: string,
    paths: readonly string[],
  ): Promise<WorkLedger | undefined> => {
    if (closed) return Promise.resolve(undefined)
    const cleaned = dedupeStrings(paths)
    incrementPendingMutation(sessionId)
    return enqueueSessionWrite(sessionId, async () => {
      try {
        if (closed) return undefined
        const storageKey = ledgerStorageKey(sessionId)
        const existing = table.get(storageKey)
        const prevRevision = existing?.mutationRevision ?? 0
        const next = mergeWorkLedger(existing, {
          ...(cleaned.length > 0 ? { evidencePaths: cleaned } : {}),
          mutationRevision: prevRevision + 1,
          verificationStatus: 'unverified',
          clearVerificationDetails: true,
        })
        await table.put(storageKey, next)
        return cloneLedger(next)
      } finally {
        decrementPendingMutation(sessionId)
      }
    })
  }

  const setVerificationStatus = (
    sessionId: string,
    status: VerificationStatus,
    details?: string,
    verifiedRevision?: number,
  ): Promise<WorkLedger> => {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      return Promise.reject(new Error('bunnyState.setVerificationStatus requires a non-empty sessionId'))
    }
    return enqueueSessionWrite(sessionId, async () => {
      const storageKey = ledgerStorageKey(sessionId)
      const existing = table.get(storageKey)
      const currentRevision = existing?.mutationRevision ?? 0
      const hasDetails = typeof details === 'string' && details.trim().length > 0
      const patch: WorkLedgerPatch = {
        verificationStatus: status,
        ...(hasDetails ? { verificationDetails: details } : { clearVerificationDetails: true }),
        ...(status === 'passed'
          ? {
              verifiedAtRevision:
                verifiedRevision !== undefined && Number.isInteger(verifiedRevision) && verifiedRevision >= -1
                  ? verifiedRevision
                  : currentRevision,
            }
          : status === 'unverified'
            ? { verifiedAtRevision: -1 }
            : {}),
      }
      const next = mergeWorkLedger(existing, patch)
      await table.put(storageKey, next)

      // P1-1: Automatic episodic consolidation on verification settlement ('passed' | 'failed')
      if (memoryStore !== undefined && (status === 'passed' || status === 'failed')) {
        const cwd = resolveSessionCwd?.(sessionId) ?? observedSessionCwds.get(sessionId)
        try {
          await memoryStore.consolidateLedgerEpisode(sessionId, next, cwd)
        } catch {
          // Episodic consolidation must never fail or roll back Work Ledger verification updates.
        }
      }

      return cloneLedger(next)
    })
  }

  const isVerificationCurrent = (sessionId: string): boolean => {
    if ((pendingMutationRevisionBySession.get(sessionId) ?? 0) > 0) return false
    const ledger = safeGet(sessionId)
    if (ledger === undefined) return false
    return ledger.verificationStatus === 'passed' && ledger.verifiedAtRevision === ledger.mutationRevision
  }

  const getPressure = (sessionId: string): PressureSnapshot | undefined => {
    const current = pressures.get(sessionId)
    return current ? clonePressure(current) : undefined
  }

  const listArtifactsRaw = (sessionId: string): ContextArtifact[] => {
    if (closed || !artifactsTable) return []
    try {
      const matched: ContextArtifact[] = []
      for (const [, record] of artifactsTable.entries()) {
        if (record.sessionId === sessionId) {
          matched.push(record)
        }
      }
      matched.sort(compareArtifactsFifo)
      return matched
    } catch {
      return []
    }
  }

  const listArtifacts = (sessionId: string): readonly ContextArtifactHandle[] => {
    return listArtifactsRaw(sessionId).map(toArtifactHandle)
  }

  const recallArtifact = (sessionId: string, artifactId: string): ContextArtifact | undefined => {
    if (closed || !artifactsTable) return undefined
    if (typeof artifactId !== 'string' || artifactId.trim().length === 0) return undefined
    try {
      const trimmedId = artifactId.trim()
      const record = artifactsTable.get(artifactStorageKey(trimmedId))
      if (!record || record.sessionId !== sessionId || record.artifactId !== trimmedId) return undefined
      return cloneArtifact(record)
    } catch {
      return undefined
    }
  }

  const offloadArtifact = (
    sessionId: string,
    input: OffloadArtifactInput,
  ): Promise<ContextArtifactHandle> => {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      return Promise.reject(new Error('bunnyState.offloadArtifact requires a non-empty sessionId'))
    }
    if (!artifactsTable || closed) {
      return Promise.reject(new Error('bunnyState context artifact store is unavailable or closed'))
    }
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    if (title.length === 0) {
      return Promise.reject(new Error('bunnyState.offloadArtifact requires a non-empty title'))
    }
    const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
    const content = typeof input.content === 'string' ? input.content : ''
    const tags = input.tags !== undefined ? dedupeStrings(input.tags) : []

    return enqueueSessionWrite(sessionId, async () => {
      if (closed) {
        throw new Error('bunnyState context artifact store is closed')
      }
      let artifactId = `art_${randomBytes(6).toString('hex')}`
      while (artifactsTable.get(artifactStorageKey(artifactId)) !== undefined) {
        artifactId = `art_${randomBytes(6).toString('hex')}`
      }
      const createdAt = Math.max(Date.now(), lastArtifactTimestamp + 1)
      lastArtifactTimestamp = createdAt

      const record: ContextArtifact = {
        artifactId,
        sessionId,
        title,
        summary,
        content,
        charsStored: content.length,
        tags,
        createdAt,
      }
      await artifactsTable.put(artifactStorageKey(artifactId), record)

      const maxEntries = Math.max(1, getConfig().contextOffloadMaxEntries)
      const sessionArtifacts = listArtifactsRaw(sessionId)
      if (sessionArtifacts.length > maxEntries) {
        const overflow = sessionArtifacts.length - maxEntries
        const evictKeys = sessionArtifacts
          .slice(0, overflow)
          .map(entry => artifactStorageKey(entry.artifactId))
        if (evictKeys.length > 0) {
          await artifactsTable.deleteMany(evictKeys)
        }
      }

      return toArtifactHandle(record)
    })
  }

  const formatLedgerContext = (sessionId: string, maxChars?: number): string => {
    const cfg = getConfig()
    const limit = maxChars !== undefined && Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : cfg.maxLedgerContextChars
    return formatWorkLedgerContext(safeGet(sessionId), getPressure(sessionId), {
      maxChars: limit,
      softCompactRatio: cfg.softCompactRatio,
      artifacts: listArtifacts(sessionId),
    })
  }

  const snapshotLedger = (sessionId: string): Promise<void> => {
    if (closed) return Promise.resolve()
    return enqueueSessionWrite(sessionId, async () => {
      if (closed) return
      const storageKey = ledgerStorageKey(sessionId)
      const existing = table.get(storageKey)
      if (existing === undefined) return
      const snapped: WorkLedger = {
        ...cloneLedger(existing),
        updatedAt: Date.now(),
      }
      await table.put(storageKey, snapped)
    })
  }

  const requireMemoryStore = (): PersonalMemoryStore => {
    if (!memoryStore || closed) {
      throw new Error('bunnyState personal memory store is unavailable or closed')
    }
    return memoryStore
  }

  const setMemoryEmbedder = (embedder: MemoryEmbedder | undefined): void => {
    if (!memoryStore || closed) return
    memoryStore.setMemoryEmbedder(embedder)
  }

  const rememberFact = (input: RememberFactInput): Promise<RememberFactResult> => {
    try {
      return requireMemoryStore().rememberFact(input)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  const upsertProcedure = (input: UpsertProcedureInput): Promise<UpsertProcedureResult> => {
    try {
      return requireMemoryStore().upsertProcedure(input)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  const recordEpisode = (input: RecordEpisodeInput): Promise<MemoryEpisode> => {
    try {
      return requireMemoryStore().recordEpisode(input)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  const recallMemory = (query?: RecallMemoryQuery): readonly RecalledMemoryItem[] => {
    if (!memoryStore || closed) return []
    return memoryStore.recallMemory(query)
  }

  const recallMemoryAsync = (query?: RecallMemoryQuery): Promise<readonly RecalledMemoryItem[]> => {
    if (!memoryStore || closed) return Promise.resolve([])
    return memoryStore.recallMemoryAsync(query)
  }

  const forgetMemory = (input: string | ForgetMemoryOptions): Promise<ForgetMemoryResult> => {
    try {
      return requireMemoryStore().forgetMemory(input)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  const pruneExpiredMemories = (opts?: MemoryPruneOptions): Promise<MemoryPruneResult> => {
    try {
      return requireMemoryStore().pruneExpiredMemories(opts)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  const listQuarantinedMemories = (filter?: ListQuarantinedFilter): readonly RecalledMemoryItem[] => {
    if (!memoryStore || closed) return []
    return memoryStore.listQuarantinedMemories(filter)
  }

  const approveQuarantinedMemory = (
    id: string,
    decision: QuarantinedMemoryDecision,
  ): Promise<ApproveQuarantinedResult> => {
    try {
      return requireMemoryStore().approveQuarantinedMemory(id, decision)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  const recordMemoryOutcome = (
    ids: readonly string[],
    reward: MemoryReward,
  ): Promise<readonly MemoryOutcomeUpdate[]> => {
    try {
      return requireMemoryStore().recordMemoryOutcome(ids, reward)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  const formatPersonalMemoryContext = (opts?: FormatPersonalMemoryOptions): string => {
    if (!memoryStore || closed) return ''
    return memoryStore.formatPersonalMemoryContext(opts)
  }

  const getMemoryStats = (query?: MemoryStatsQuery): MemoryStats => {
    if (!memoryStore || closed) {
      return {
        activeCounts: { profile: 0, episode: 0, procedure: 0 },
        quarantinedCount: 0,
      }
    }
    return memoryStore.getMemoryStats(query)
  }

  const service: BunnyStateService = {
    getLedger: safeGet,
    upsertLedger,
    recordEvidence,
    recordMutation,
    setVerificationStatus,
    isVerificationCurrent,
    getPressure,
    formatLedgerContext,
    offloadArtifact,
    recallArtifact,
    listArtifacts,
    deriveRepoScope,
    setMemoryEmbedder,
    rememberFact,
    upsertProcedure,
    recordEpisode,
    recallMemory,
    recallMemoryAsync,
    forgetMemory,
    pruneExpiredMemories,
    listQuarantinedMemories,
    approveQuarantinedMemory,
    recordMemoryOutcome,
    formatPersonalMemoryContext,
    getMemoryStats,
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
    getZeroSavingsSurfaceLength(sessionId: string): number | undefined {
      return zeroSavingsSurfaceLengths.get(sessionId)
    },
    setZeroSavingsSurfaceLength(sessionId: string, surfaceLength: number): void {
      zeroSavingsSurfaceLengths.set(sessionId, surfaceLength)
    },
    clearZeroSavingsSurfaceLength(sessionId: string): void {
      zeroSavingsSurfaceLengths.delete(sessionId)
    },
    observeSessionCwd(sessionId: string, cwd: string | undefined): void {
      if (typeof sessionId === 'string' && sessionId.length > 0 && typeof cwd === 'string' && cwd.trim().length > 0) {
        observedSessionCwds.set(sessionId, cwd.trim())
      }
    },
    snapshotLedger,
    recordEvidenceBatch,
    recordMutationFromHook,
    clearSessionTransientState(sessionId: string): void {
      pressures.delete(sessionId)
      lastPruneTurns.delete(sessionId)
      zeroSavingsSurfaceLengths.delete(sessionId)
      observedSessionCwds.delete(sessionId)
      pendingMutationRevisionBySession.delete(sessionId)
    },
    markClosed(): void {
      closed = true
      memoryStore?.markClosed()
    },
  }
}
