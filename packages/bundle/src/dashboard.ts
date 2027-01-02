/**
 * `@dsh-bunny/bundle/dashboard` — Live Host Dashboard Snapshot Collector,
 * Markdown Formatter, and Human-Direct Operator Slash Command Bridge.
 *
 * Compatible with BOTH DeepSeek Harness 0.3 (`>=0.3.0-rc.3`) and 0.4 (`<0.5.0`).
 * Zero hard Cordis service dependencies (`inject = []`) so headless/minimal
 * profiles never stall when `commands` or optional `@dsh-bunny/*` plugins are absent.
 *
 * @module @dsh-bunny/bundle/dashboard
 */

import type {
  BunnyGuardService,
  McpFingerprintRecord,
  McpTrustState,
  OutboundReceiptRecord,
  OutboundReceiptStatus,
  OutboundReconcileResolution,
} from '@dsh-bunny/guard'
import type {
  BunnyHeartbeatService,
  HeartbeatDigestEntry,
  HeartbeatSeverity,
} from '@dsh-bunny/heartbeat'
import type {
  ApprovalDecision,
  ApprovalTicket,
  BunnyHiveService,
  HiveRoomMode,
  HiveRoomRecord,
  SeatStatus,
} from '@dsh-bunny/hive'
import type {
  BunnyStateService,
  MemoryKind,
  PlanStepStatus,
  QuarantinedMemoryDecision,
  RecalledMemoryItem,
  VerificationStatus,
} from '@dsh-bunny/state'
import type {
  BunnyStewardService,
  InboxPolicy,
  OutboxLevel,
} from '@dsh-bunny/steward'

/** Default maximum number of visible list items per section in a dashboard snapshot. */
export const DEFAULT_MAX_VISIBLE_ITEMS = 20

/** Optional configuration accepted by the `bunny-dashboard` Host plugin. */
export interface BunnyDashboardConfig {
  /** Maximum items returned per capped list in dashboard snapshots (default: 20). */
  readonly maxVisibleItems?: number
}

/** Options accepted by `collectBunnyDashboardSnapshot`. */
export interface CollectDashboardSnapshotOptions {
  /** Optional workspace cwd used for scoped personal memory counts. */
  readonly cwd?: string
  /** Maximum items returned per capped list (default: 20). */
  readonly maxVisibleItems?: number
  /** Injectable epoch timestamp in milliseconds for deterministic snapshots. */
  readonly now?: number
}

// ---------------------------------------------------------------------------
// Structural DSH Host Command & Context Contracts (DSH 0.3 + 0.4)
// ---------------------------------------------------------------------------

export interface DshCommandAgentSessionHeaderLike {
  readonly id?: string
  readonly cwd?: string
  readonly [key: string]: unknown
}

export interface DshCommandAgentSessionLike {
  readonly id: string
  readonly header?: DshCommandAgentSessionHeaderLike
}

export interface DshCommandAgentLike {
  readonly id: string
  readonly session?: DshCommandAgentSessionLike
}

export interface DshCommandInvocation {
  readonly commandId?: string
  readonly agent?: DshCommandAgentLike
  readonly rawInput: string
  readonly attachments?: readonly unknown[]
  readonly signal?: AbortSignal
}

export type DshCommandResult =
  | { readonly kind: 'success'; readonly text: string }
  | { readonly kind: 'error'; readonly text: string }

export interface DshCommandDefinition {
  readonly name: string
  readonly description: string
  readonly input?: { readonly hint: string; readonly attachments?: boolean }
  readonly recordInput?: boolean
  readonly handler: (invocation: DshCommandInvocation) => DshCommandResult | Promise<DshCommandResult>
}

export interface DshCommandsServiceLike {
  register(definition: DshCommandDefinition): () => void
}

export interface DshLoggerLike {
  info?(...args: unknown[]): void
  warn?(...args: unknown[]): void
  error?(...args: unknown[]): void
  debug?(...args: unknown[]): void
}

export interface DshSessionLookupLike {
  get?(id: string): DshCommandAgentSessionLike | undefined
}

export type DisposableHandle = (() => void) | { dispose(): unknown } | void | undefined

/** Minimal structural Cordis context contract (zero runtime dependency on `@deepseek-ai/cordis`). */
export interface BunnyDashboardContextLike {
  readonly logger?: DshLoggerLike
  readonly commands?: DshCommandsServiceLike
  get?<T = unknown>(service: string): T | undefined
  inject?(
    deps: readonly string[],
    callback: (scope: BunnyDashboardContextLike) => void | (() => void),
  ): DisposableHandle
  effect?(
    callback: () => void | (() => void | Promise<void>),
    label?: string,
  ): () => void
}

// ---------------------------------------------------------------------------
// Bunny Dashboard Snapshot Contract (Version 1)
// ---------------------------------------------------------------------------

export interface BunnyDashboardPluginsAvailability {
  readonly state: boolean
  readonly guard: boolean
  readonly steward: boolean
  readonly verifier: boolean
  readonly hive: boolean
  readonly heartbeat: boolean
}

export interface BunnyDashboardPlanStep {
  readonly id: string
  readonly title: string
  readonly status: PlanStepStatus
  readonly required: boolean
}

export interface BunnyDashboardLedgerSnapshot {
  readonly hasLedger: boolean
  readonly goal: string
  readonly planSteps: readonly BunnyDashboardPlanStep[]
  readonly completed: readonly string[]
  readonly blockers: readonly string[]
  readonly evidenceCount: number
  readonly evidencePaths: readonly string[]
  readonly verificationStatus: VerificationStatus
  readonly verificationDetails?: string
  readonly mutationRevision: number
  readonly verifiedAtRevision: number
  readonly isVerificationCurrent: boolean
  readonly offloadedArtifactCount: number
  readonly updatedAt: number
}

export interface BunnyDashboardQuarantinedMemory {
  readonly id: string
  readonly kind: MemoryKind
  readonly scope: string
  readonly summaryText: string
  readonly taintSources: readonly string[]
  readonly updatedAt: number
}

export interface BunnyDashboardMemorySnapshot {
  readonly activeCounts: {
    readonly facts: number
    readonly episodes: number
    readonly procedures: number
    readonly total: number
  }
  readonly quarantinedCount: number
  readonly quarantined: readonly BunnyDashboardQuarantinedMemory[]
}

export interface BunnyDashboardMcpToolItem {
  readonly toolName: string
  readonly trustState: McpTrustState
  readonly changedFields: readonly string[]
  readonly poisoningIndicators: readonly string[]
  readonly updatedAt: number
}

export interface BunnyDashboardOutboundReceiptItem {
  readonly key: string
  readonly sessionId: string
  readonly toolName: string
  readonly status: OutboundReceiptStatus
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly externalRef?: string
  readonly updatedAt: number
}

export interface BunnyDashboardGuardSnapshot {
  readonly taint: {
    readonly hasUntrustedInput: boolean
    readonly hasPrivateData: boolean
    readonly isLethalTrifectaActive: boolean
    readonly taintSources: readonly string[]
    readonly privateSources: readonly string[]
    readonly untrustedSources: readonly string[]
    readonly lastUpdatedAt: number
  }
  readonly mcpTrust: {
    readonly totalTracked: number
    readonly pinnedCount: number
    readonly approvedCount: number
    readonly changedCount: number
    readonly suspectCount: number
    readonly changedTools: readonly BunnyDashboardMcpToolItem[]
    readonly suspectTools: readonly BunnyDashboardMcpToolItem[]
  }
  readonly outbound: {
    readonly totalCount: number
    readonly pendingCount: number
    readonly unknownCount: number
    readonly committedCount: number
    readonly failedCount: number
    readonly needsReconcile: readonly BunnyDashboardOutboundReceiptItem[]
  }
}

export interface BunnyDashboardStewardSnapshot {
  readonly alwaysOn: boolean
  readonly inboxPolicy: InboxPolicy
  readonly outboxDefaultLevel: OutboxLevel
  readonly enableSessionAllowlist: boolean
  readonly strictLocked: boolean
  readonly sessionApprovedTools: readonly string[]
}

export interface BunnyDashboardHiveSeatSummary {
  readonly seatId: string
  readonly childSessionId: string
  readonly subagentName: string
  readonly status: SeatStatus
  readonly provider?: string
  readonly model?: string
  readonly angle?: string
  readonly tainted: boolean
}

export interface BunnyDashboardHiveRoomSummary {
  readonly roomId: string
  readonly roomName: string
  readonly leadSessionId: string
  readonly mode: HiveRoomMode
  readonly active: boolean
  readonly seatCount: number
  readonly runningSeats: number
  readonly pendingApprovalCount: number
  readonly seats: readonly BunnyDashboardHiveSeatSummary[]
  readonly updatedAt: number
}

export interface BunnyDashboardHivePendingApproval {
  readonly ticketId: string
  readonly roomId: string
  readonly roomName: string
  readonly seatId: string
  readonly toolName: string
  readonly reason: string
  readonly requestedAt: number
}

export interface BunnyDashboardHiveSnapshot {
  readonly totalRooms: number
  readonly activeRooms: number
  readonly pendingApprovalsCount: number
  readonly pendingApprovalsList: readonly BunnyDashboardHivePendingApproval[]
  readonly rooms: readonly BunnyDashboardHiveRoomSummary[]
}

export interface BunnyDashboardDigestItem {
  readonly key: string
  readonly id: string
  readonly category: string
  readonly severity: HeartbeatSeverity
  readonly source: string
  readonly summary: string
  readonly occurrences: number
  readonly firstSeenAt: number
  readonly lastSeenAt: number
}

export interface BunnyDashboardHeartbeatSnapshot {
  readonly enabled: boolean
  readonly quietHours: string
  readonly quietHoursActive: boolean
  readonly budgetRemaining: number
  readonly maxInterruptionsPerHour: number
  readonly interruptionsInLastHour: number
  readonly lastCheckAt: number
  readonly pendingDigestCount: number
  readonly pendingDigests: readonly BunnyDashboardDigestItem[]
}

export interface BunnyDashboardSnapshot {
  readonly version: 1
  readonly sessionId: string
  readonly generatedAt: number
  readonly plugins: BunnyDashboardPluginsAvailability
  readonly ledger: BunnyDashboardLedgerSnapshot | null
  readonly memory: BunnyDashboardMemorySnapshot | null
  readonly guard: BunnyDashboardGuardSnapshot | null
  readonly steward: BunnyDashboardStewardSnapshot | null
  readonly hive: BunnyDashboardHiveSnapshot | null
  readonly heartbeat: BunnyDashboardHeartbeatSnapshot | null
  readonly warnings?: readonly string[]
}

// ---------------------------------------------------------------------------
// Internal Safe Service Access Helpers
// ---------------------------------------------------------------------------

function normalizeMaxVisible(value: number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.min(Math.floor(value), 200)
  }
  return DEFAULT_MAX_VISIBLE_ITEMS
}

function recordSnapshotWarning(
  label: string,
  err: unknown,
  warnings?: string[],
  logger?: DshLoggerLike,
): void {
  const detail = err instanceof Error && err.message.trim().length > 0
    ? err.message.trim()
    : String(err).trim() || 'unknown error'
  const message = `${label}: ${detail}`
  logger?.debug?.('bunny-dashboard: %s', message)
  if (warnings && !warnings.includes(message)) {
    warnings.push(message)
  }
}

function safeGetService<T>(
  ctx: BunnyDashboardContextLike | null | undefined,
  name: string,
  warnings?: string[],
): T | undefined {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const resolved = ctx.get<T>(name)
      if (resolved !== undefined) return resolved
    }
    const direct = (ctx as Record<string, unknown>)[name]
    return direct as T | undefined
  } catch (err) {
    recordSnapshotWarning(`ctx.get(${name})`, err, warnings, ctx.logger)
    return undefined
  }
}

function safeCall<T>(
  fn: () => T,
  fallback: T,
  label = 'service call',
  warnings?: string[],
  logger?: DshLoggerLike,
): T {
  try {
    return fn()
  } catch (err) {
    recordSnapshotWarning(label, err, warnings, logger)
    return fallback
  }
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of values) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function resolveSessionCwd(
  ctx: BunnyDashboardContextLike | null | undefined,
  sessionId: string,
  explicitCwd?: string,
  warnings?: string[],
): string | undefined {
  if (typeof explicitCwd === 'string' && explicitCwd.trim().length > 0) {
    return explicitCwd.trim()
  }
  const sessions = safeGetService<DshSessionLookupLike>(ctx, 'sessions', warnings)
  if (sessions && typeof sessions.get === 'function') {
    const cwd = safeCall(
      () => sessions.get?.(sessionId)?.header?.cwd,
      undefined,
      'sessions.get',
      warnings,
      ctx?.logger,
    )
    if (typeof cwd === 'string' && cwd.trim().length > 0) {
      return cwd.trim()
    }
  }
  return undefined
}

function toQuarantinedMemoryItem(item: RecalledMemoryItem): BunnyDashboardQuarantinedMemory {
  const updatedAt = item.fact?.updatedAt
    ?? item.procedure?.updatedAt
    ?? item.episode?.timestamp
    ?? item.timestamp
    ?? 0
  return {
    id: item.id,
    kind: item.kind,
    scope: item.scope,
    summaryText: item.summaryText,
    taintSources: [...(item.taintSources ?? [])],
    updatedAt,
  }
}

function toMcpToolItem(record: McpFingerprintRecord): BunnyDashboardMcpToolItem {
  return {
    toolName: record.toolName,
    trustState: record.trustState,
    changedFields: [...(record.changedFields ?? [])],
    poisoningIndicators: [...(record.poisoningIndicators ?? [])],
    updatedAt: record.updatedAt,
  }
}

function toOutboundReceiptItem(record: OutboundReceiptRecord): BunnyDashboardOutboundReceiptItem {
  return {
    key: record.key,
    sessionId: record.sessionId,
    toolName: record.toolName,
    status: record.status,
    ...(record.errorCode === undefined ? {} : { errorCode: record.errorCode }),
    ...(record.errorMessage === undefined ? {} : { errorMessage: record.errorMessage }),
    ...(record.externalRef === undefined ? {} : { externalRef: record.externalRef }),
    updatedAt: record.updatedAt,
  }
}

function isRoomActive(room: HiveRoomRecord): boolean {
  const hasRunningSeat = room.seats.some(seat => seat.status === 'pending' || seat.status === 'running')
  const hasPendingApproval = room.pendingApprovals.some(ticket => ticket.status === 'pending')
  return hasRunningSeat || hasPendingApproval
}

function toHiveRoomSummary(room: HiveRoomRecord): BunnyDashboardHiveRoomSummary {
  const runningSeats = room.seats.filter(seat => seat.status === 'pending' || seat.status === 'running').length
  const pendingApprovalCount = room.pendingApprovals.filter(ticket => ticket.status === 'pending').length
  return {
    roomId: room.roomId,
    roomName: room.roomName,
    leadSessionId: room.leadSessionId,
    mode: room.mode,
    active: runningSeats > 0 || pendingApprovalCount > 0,
    seatCount: room.seats.length,
    runningSeats,
    pendingApprovalCount,
    seats: room.seats.map(seat => ({
      seatId: seat.seatId,
      childSessionId: seat.childSessionId,
      subagentName: seat.subagentName,
      status: seat.status,
      ...(seat.provider === undefined ? {} : { provider: seat.provider }),
      ...(seat.model === undefined ? {} : { model: seat.model }),
      ...(seat.angle === undefined ? {} : { angle: seat.angle }),
      tainted: seat.tainted === true,
    })),
    updatedAt: room.updatedAt,
  }
}

function toDigestItem(entry: HeartbeatDigestEntry): BunnyDashboardDigestItem {
  return {
    key: entry.key,
    id: entry.id,
    category: entry.category,
    severity: entry.severity,
    source: entry.source,
    summary: entry.summary,
    occurrences: entry.occurrences,
    firstSeenAt: entry.firstSeenAt,
    lastSeenAt: entry.lastSeenAt,
  }
}

// ---------------------------------------------------------------------------
// Snapshot Collector
// ---------------------------------------------------------------------------

/**
 * Purely inspect all optional `@dsh-bunny/*` Cordis services on `ctx` and
 * produce a version-1 `BunnyDashboardSnapshot` for `sessionId`.
 *
 * Never throws when any plugin service is absent or partially implemented.
 */
export function collectBunnyDashboardSnapshot(
  ctx: BunnyDashboardContextLike | null | undefined,
  sessionId: string,
  options: CollectDashboardSnapshotOptions = {},
): BunnyDashboardSnapshot {
  const normalizedSessionId = typeof sessionId === 'string' && sessionId.trim().length > 0
    ? sessionId.trim()
    : 'unknown'
  const maxVisible = normalizeMaxVisible(options.maxVisibleItems)
  const generatedAt = typeof options.now === 'number' && Number.isFinite(options.now)
    ? options.now
    : Date.now()
  const warnings: string[] = []
  const logger = ctx?.logger
  const cwd = resolveSessionCwd(ctx, normalizedSessionId, options.cwd, warnings)

  const stateService = safeGetService<BunnyStateService>(ctx, 'bunnyState', warnings)
  const guardService = safeGetService<BunnyGuardService>(ctx, 'bunnyGuard', warnings)
  const stewardService = safeGetService<BunnyStewardService>(ctx, 'bunnySteward', warnings)
  const verifierService = safeGetService<unknown>(ctx, 'bunnyVerifier', warnings)
  const hiveService = safeGetService<BunnyHiveService>(ctx, 'bunnyHive', warnings)
  const heartbeatService = safeGetService<BunnyHeartbeatService>(ctx, 'bunnyHeartbeat', warnings)

  const plugins: BunnyDashboardPluginsAvailability = {
    state: stateService !== undefined,
    guard: guardService !== undefined,
    steward: stewardService !== undefined,
    verifier: verifierService !== undefined,
    hive: hiveService !== undefined,
    heartbeat: heartbeatService !== undefined,
  }

  // --- 1. Work Ledger & Personal Memory (`@dsh-bunny/state`) ---
  let ledger: BunnyDashboardLedgerSnapshot | null = null
  let memory: BunnyDashboardMemorySnapshot | null = null

  if (stateService !== undefined) {
    const rawLedger = safeCall(
      () => (typeof stateService.getLedger === 'function' ? stateService.getLedger(normalizedSessionId) : undefined),
      undefined,
      'bunnyState.getLedger',
      warnings,
      logger,
    )
    const artifacts = safeCall(
      () => (typeof stateService.listArtifacts === 'function' ? stateService.listArtifacts(normalizedSessionId) : []),
      [],
      'bunnyState.listArtifacts',
      warnings,
      logger,
    )
    const verificationCurrent = safeCall(
      () => (typeof stateService.isVerificationCurrent === 'function'
        ? stateService.isVerificationCurrent(normalizedSessionId)
        : false),
      false,
      'bunnyState.isVerificationCurrent',
      warnings,
      logger,
    )

    if (rawLedger !== undefined) {
      ledger = {
        hasLedger: true,
        goal: rawLedger.goal ?? '',
        planSteps: (rawLedger.planSteps ?? []).slice(0, maxVisible).map(step => ({
          id: step.id,
          title: step.title,
          status: step.status,
          required: step.required !== false,
        })),
        completed: (rawLedger.completed ?? []).slice(0, maxVisible),
        blockers: (rawLedger.blockers ?? []).slice(0, maxVisible),
        evidenceCount: (rawLedger.evidencePaths ?? []).length,
        evidencePaths: (rawLedger.evidencePaths ?? []).slice(0, maxVisible),
        verificationStatus: rawLedger.verificationStatus ?? 'unverified',
        ...(rawLedger.verificationDetails === undefined ? {} : { verificationDetails: rawLedger.verificationDetails }),
        mutationRevision: rawLedger.mutationRevision ?? 0,
        verifiedAtRevision: rawLedger.verifiedAtRevision ?? -1,
        isVerificationCurrent: verificationCurrent,
        offloadedArtifactCount: artifacts.length,
        updatedAt: rawLedger.updatedAt ?? 0,
      }
    } else {
      ledger = {
        hasLedger: false,
        goal: '',
        planSteps: [],
        completed: [],
        blockers: [],
        evidenceCount: 0,
        evidencePaths: [],
        verificationStatus: 'unverified',
        mutationRevision: 0,
        verifiedAtRevision: -1,
        isVerificationCurrent: false,
        offloadedArtifactCount: artifacts.length,
        updatedAt: 0,
      }
    }

    const scopeQuery = cwd !== undefined ? { cwd } : {}
    const stateExtended = stateService as BunnyStateService & {
      getMemoryStats?: (query?: { cwd?: string; now?: number }) => {
        activeCounts?: { profile?: number; episode?: number; procedure?: number }
        quarantinedCount?: number
      }
    }
    const memoryStats = typeof stateExtended.getMemoryStats === 'function'
      ? safeCall(
        () => stateExtended.getMemoryStats!({ ...scopeQuery, now: generatedAt }),
        undefined,
        'bunnyState.getMemoryStats',
        warnings,
        logger,
      )
      : undefined

    if (memoryStats !== undefined) {
      const factsCount = memoryStats.activeCounts?.profile ?? 0
      const episodesCount = memoryStats.activeCounts?.episode ?? 0
      const proceduresCount = memoryStats.activeCounts?.procedure ?? 0
      const quarantinedCount = memoryStats.quarantinedCount ?? 0
      const visibleQuarantined = quarantinedCount > 0
        ? safeCall(
          () => (typeof stateService.listQuarantinedMemories === 'function'
            ? stateService.listQuarantinedMemories({ limit: maxVisible })
            : []),
          [],
          'bunnyState.listQuarantinedMemories',
          warnings,
          logger,
        )
        : []
      memory = {
        activeCounts: {
          facts: factsCount,
          episodes: episodesCount,
          procedures: proceduresCount,
          total: factsCount + episodesCount + proceduresCount,
        },
        quarantinedCount,
        quarantined: visibleQuarantined.slice(0, maxVisible).map(toQuarantinedMemoryItem),
      }
    } else {
      const factsCount = safeCall(
        () => (typeof stateService.recallMemory === 'function'
          ? stateService.recallMemory({ ...scopeQuery, kinds: ['profile'], limit: 1000 }).length
          : 0),
        0,
        'bunnyState.recallMemory(profile)',
        warnings,
        logger,
      )
      const episodesCount = safeCall(
        () => (typeof stateService.recallMemory === 'function'
          ? stateService.recallMemory({ ...scopeQuery, kinds: ['episode'], limit: 1000 }).length
          : 0),
        0,
        'bunnyState.recallMemory(episode)',
        warnings,
        logger,
      )
      const proceduresCount = safeCall(
        () => (typeof stateService.recallMemory === 'function'
          ? stateService.recallMemory({ ...scopeQuery, kinds: ['procedure'], limit: 1000 }).length
          : 0),
        0,
        'bunnyState.recallMemory(procedure)',
        warnings,
        logger,
      )
      const allQuarantined = safeCall(
        () => (typeof stateService.listQuarantinedMemories === 'function'
          ? stateService.listQuarantinedMemories({ limit: 1000 })
          : []),
        [],
        'bunnyState.listQuarantinedMemories',
        warnings,
        logger,
      )

      memory = {
        activeCounts: {
          facts: factsCount,
          episodes: episodesCount,
          procedures: proceduresCount,
          total: factsCount + episodesCount + proceduresCount,
        },
        quarantinedCount: allQuarantined.length,
        quarantined: allQuarantined.slice(0, maxVisible).map(toQuarantinedMemoryItem),
      }
    }
  }

  // --- 2. Security Guard (`@dsh-bunny/guard`) ---
  let guard: BunnyDashboardGuardSnapshot | null = null
  if (guardService !== undefined) {
    const taintState = safeCall(
      () => (typeof guardService.getTaintState === 'function'
        ? guardService.getTaintState(normalizedSessionId)
        : undefined),
      undefined,
      'bunnyGuard.getTaintState',
      warnings,
      logger,
    )
    const privateSources = [...(taintState?.privateSources ?? [])]
    const untrustedSources = [...(taintState?.untrustedSources ?? [])]
    const hasPrivateData = taintState?.hasPrivateData === true
    const hasUntrustedInput = taintState?.hasUntrustedInput === true
    const trifecta = safeCall(
      () => (typeof guardService.isLethalTrifectaActive === 'function'
        ? guardService.isLethalTrifectaActive(normalizedSessionId)
        : hasPrivateData && hasUntrustedInput),
      hasPrivateData && hasUntrustedInput,
      'bunnyGuard.isLethalTrifectaActive',
      warnings,
      logger,
    )

    const allFingerprints = safeCall(
      () => (typeof guardService.listMcpFingerprints === 'function' ? guardService.listMcpFingerprints() : []),
      [],
      'bunnyGuard.listMcpFingerprints',
      warnings,
      logger,
    )
    let pinnedCount = 0
    let approvedCount = 0
    const changedRecords: McpFingerprintRecord[] = []
    const suspectRecords: McpFingerprintRecord[] = []

    for (const record of allFingerprints) {
      if (record.trustState === 'pinned') {
        pinnedCount += 1
      } else if (record.trustState === 'approved') {
        pinnedCount += 1
        approvedCount += 1
      } else if (record.trustState === 'changed') {
        changedRecords.push(record)
      } else if (record.trustState === 'suspect') {
        suspectRecords.push(record)
      }
    }

    // Fallback when a mock only implements listChangedMcpTools / listSuspectMcpTools
    if (allFingerprints.length === 0) {
      const fallbackChanged = safeCall(
        () => (typeof guardService.listChangedMcpTools === 'function' ? guardService.listChangedMcpTools() : []),
        [],
        'bunnyGuard.listChangedMcpTools',
        warnings,
        logger,
      )
      const fallbackSuspect = safeCall(
        () => (typeof guardService.listSuspectMcpTools === 'function' ? guardService.listSuspectMcpTools() : []),
        [],
        'bunnyGuard.listSuspectMcpTools',
        warnings,
        logger,
      )
      for (const rec of fallbackChanged) {
        if (rec.trustState === 'suspect') suspectRecords.push(rec)
        else changedRecords.push(rec)
      }
      const suspectNames = new Set(suspectRecords.map(r => r.toolName))
      for (const rec of fallbackSuspect) {
        if (!suspectNames.has(rec.toolName)) suspectRecords.push(rec)
      }
    }

    const allReceipts = safeCall(
      () => (typeof guardService.listOutboundReceipts === 'function' ? guardService.listOutboundReceipts() : []),
      [],
      'bunnyGuard.listOutboundReceipts',
      warnings,
      logger,
    )
    let pendingCount = 0
    let unknownCount = 0
    let committedCount = 0
    let failedCount = 0
    const needsReconcileRaw: OutboundReceiptRecord[] = []

    for (const receipt of allReceipts) {
      if (receipt.status === 'pending') {
        pendingCount += 1
        needsReconcileRaw.push(receipt)
      } else if (receipt.status === 'unknown') {
        unknownCount += 1
        needsReconcileRaw.push(receipt)
      } else if (receipt.status === 'committed') {
        committedCount += 1
      } else if (receipt.status === 'failed') {
        failedCount += 1
      }
    }

    // Prioritize current session's stuck receipts first, then newest updatedAt.
    needsReconcileRaw.sort((a, b) => {
      const aMine = a.sessionId === normalizedSessionId ? 1 : 0
      const bMine = b.sessionId === normalizedSessionId ? 1 : 0
      if (aMine !== bMine) return bMine - aMine
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    })

    guard = {
      taint: {
        hasUntrustedInput,
        hasPrivateData,
        isLethalTrifectaActive: trifecta,
        taintSources: dedupeStrings([...privateSources, ...untrustedSources]),
        privateSources,
        untrustedSources,
        lastUpdatedAt: taintState?.lastUpdatedAt ?? 0,
      },
      mcpTrust: {
        totalTracked: allFingerprints.length || (changedRecords.length + suspectRecords.length),
        pinnedCount,
        approvedCount,
        changedCount: changedRecords.length,
        suspectCount: suspectRecords.length,
        changedTools: changedRecords.slice(0, maxVisible).map(toMcpToolItem),
        suspectTools: suspectRecords.slice(0, maxVisible).map(toMcpToolItem),
      },
      outbound: {
        totalCount: allReceipts.length,
        pendingCount,
        unknownCount,
        committedCount,
        failedCount,
        needsReconcile: needsReconcileRaw.slice(0, maxVisible).map(toOutboundReceiptItem),
      },
    }
  }

  // --- 3. Attention Steward (`@dsh-bunny/steward`) ---
  let steward: BunnyDashboardStewardSnapshot | null = null
  if (stewardService !== undefined) {
    const cfg = safeCall(
      () => (typeof stewardService.getConfig === 'function' ? stewardService.getConfig() : undefined),
      undefined,
      'bunnySteward.getConfig',
      warnings,
      logger,
    )
    const strictLocked = safeCall(
      () => (typeof stewardService.isStrictLocked === 'function'
        ? stewardService.isStrictLocked(normalizedSessionId)
        : false),
      false,
      'bunnySteward.isStrictLocked',
      warnings,
      logger,
    )
    // Optional forward-compatible hook if steward exposes session approval listing
    const stewardExtended = stewardService as BunnyStewardService & {
      listSessionApprovals?: (sid: string) => readonly string[]
      getSessionApprovedTools?: (sid: string) => readonly string[]
    }
    const sessionApprovedTools = safeCall(() => {
      if (typeof stewardExtended.listSessionApprovals === 'function') {
        return [...stewardExtended.listSessionApprovals(normalizedSessionId)]
      }
      if (typeof stewardExtended.getSessionApprovedTools === 'function') {
        return [...stewardExtended.getSessionApprovedTools(normalizedSessionId)]
      }
      return []
    }, [] as string[], 'bunnySteward.listSessionApprovals', warnings, logger)

    steward = {
      alwaysOn: cfg?.alwaysOn ?? true,
      inboxPolicy: cfg?.inboxPolicy ?? 'guarded',
      outboxDefaultLevel: cfg?.outboxDefaultLevel ?? 'L1',
      enableSessionAllowlist: cfg?.enableSessionAllowlist ?? true,
      strictLocked,
      sessionApprovedTools: sessionApprovedTools.slice(0, maxVisible),
    }
  }

  // --- 4. Hive Multi-Agent Rooms (`@dsh-bunny/hive`) ---
  let hive: BunnyDashboardHiveSnapshot | null = null
  if (hiveService !== undefined) {
    const allRooms = safeCall(
      () => (typeof hiveService.listRooms === 'function' ? hiveService.listRooms() : []),
      [],
      'bunnyHive.listRooms',
      warnings,
      logger,
    )
    const pendingApprovals = safeCall(
      () => (typeof hiveService.listPendingApprovals === 'function' ? hiveService.listPendingApprovals() : []),
      [],
      'bunnyHive.listPendingApprovals',
      warnings,
      logger,
    )
    const roomNameById = new Map<string, string>()
    for (const room of allRooms) {
      if (room && typeof room.roomId === 'string') {
        roomNameById.set(room.roomId, room.roomName || room.roomId)
      }
    }

    const seenTickets = new Set<string>()
    const collectedPending: BunnyDashboardHivePendingApproval[] = []
    const pushPendingTicket = (ticket: ApprovalTicket, fallbackRoomName?: string): void => {
      if (!ticket || typeof ticket.ticketId !== 'string' || ticket.ticketId.length === 0) return
      if (ticket.status !== undefined && ticket.status !== 'pending') return
      if (seenTickets.has(ticket.ticketId)) return
      seenTickets.add(ticket.ticketId)
      const ticketExt = ticket as ApprovalTicket & {
        readonly roomName?: string
        readonly reason?: string
        readonly requestedAt?: number
      }
      const roomId = typeof ticket.roomId === 'string' ? ticket.roomId : ''
      const roomName = roomNameById.get(roomId)
        ?? fallbackRoomName
        ?? ticketExt.roomName
        ?? roomId
      const reason = ticket.requestReason
        ?? ticketExt.reason
        ?? ticket.argumentsPreview
        ?? ''
      const requestedAt = typeof ticket.createdAt === 'number'
        ? ticket.createdAt
        : typeof ticketExt.requestedAt === 'number'
          ? ticketExt.requestedAt
          : 0
      collectedPending.push({
        ticketId: ticket.ticketId,
        roomId,
        roomName,
        seatId: typeof ticket.seatId === 'string' ? ticket.seatId : '',
        toolName: typeof ticket.toolName === 'string' ? ticket.toolName : '',
        reason,
        requestedAt,
      })
    }

    for (const ticket of pendingApprovals) {
      pushPendingTicket(ticket)
    }
    for (const room of allRooms) {
      if (!room || !Array.isArray(room.pendingApprovals)) continue
      for (const ticket of room.pendingApprovals) {
        if (ticket && ticket.status === 'pending') {
          pushPendingTicket(ticket, room.roomName)
        }
      }
    }
    collectedPending.sort((a, b) => b.requestedAt - a.requestedAt)

    const sortedRooms = [...allRooms].sort((a, b) => {
      const aActive = isRoomActive(a) ? 1 : 0
      const bActive = isRoomActive(b) ? 1 : 0
      if (aActive !== bActive) return bActive - aActive
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    })
    const activeRooms = sortedRooms.filter(isRoomActive).length

    hive = {
      totalRooms: sortedRooms.length,
      activeRooms,
      pendingApprovalsCount: Math.max(pendingApprovals.length, collectedPending.length),
      pendingApprovalsList: collectedPending.slice(0, maxVisible),
      rooms: sortedRooms.slice(0, maxVisible).map(toHiveRoomSummary),
    }
  }

  // --- 5. Proactive Heartbeat (`@dsh-bunny/heartbeat`) ---
  let heartbeat: BunnyDashboardHeartbeatSnapshot | null = null
  if (heartbeatService !== undefined) {
    const status = safeCall(
      () => (typeof heartbeatService.getStatus === 'function' ? heartbeatService.getStatus(generatedAt) : undefined),
      undefined,
      'bunnyHeartbeat.getStatus',
      warnings,
      logger,
    )
    const digests = safeCall(
      () => (typeof heartbeatService.listDigests === 'function' ? heartbeatService.listDigests() : []),
      [],
      'bunnyHeartbeat.listDigests',
      warnings,
      logger,
    )

    heartbeat = {
      enabled: status?.enabled ?? false,
      quietHours: status?.quietHours ?? '',
      quietHoursActive: status?.inQuietHours ?? false,
      budgetRemaining: status?.budgetRemaining ?? 0,
      maxInterruptionsPerHour: status?.maxInterruptionsPerHour ?? 0,
      interruptionsInLastHour: status?.interruptionsInLastHour ?? 0,
      lastCheckAt: status?.lastCheckAt ?? 0,
      pendingDigestCount: status?.pendingDigestCount ?? digests.length,
      pendingDigests: digests.slice(0, maxVisible).map(toDigestItem),
    }
  }

  return {
    version: 1,
    sessionId: normalizedSessionId,
    generatedAt,
    plugins,
    ledger,
    memory,
    guard,
    steward,
    hive,
    heartbeat,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

// ---------------------------------------------------------------------------
// Human-Readable Markdown Formatter
// ---------------------------------------------------------------------------

/**
 * Format a `BunnyDashboardSnapshot` into concise, readable Markdown for
 * interactive `/bunny-status` terminal/chat invocations.
 */
export function formatBunnyDashboardMarkdown(snapshot: BunnyDashboardSnapshot): string {
  const lines: string[] = []
  const mountedNames = (Object.entries(snapshot.plugins) as Array<[string, boolean]>)
    .filter(([, ok]) => ok)
    .map(([key]) => key)

  lines.push(`### dsh-bunny Status (\`${snapshot.sessionId}\`)`)
  lines.push(`Mounted plugins (${mountedNames.length}/6): ${mountedNames.length > 0 ? mountedNames.join(', ') : 'none'}`)

  // Ledger
  if (snapshot.ledger !== null) {
    lines.push('')
    lines.push('#### Work Ledger')
    if (!snapshot.ledger.hasLedger) {
      lines.push(`- No active work ledger for this session (offloaded artifacts: ${snapshot.ledger.offloadedArtifactCount}).`)
    } else {
      const doneSteps = snapshot.ledger.planSteps.filter(s => s.status === 'done').length
      const verifyBadge = `${snapshot.ledger.verificationStatus} (rev ${snapshot.ledger.mutationRevision}, verified@${snapshot.ledger.verifiedAtRevision})`
      lines.push(`- **Goal:** ${snapshot.ledger.goal || '(unset)'}`)
      lines.push(`- **Progress:** ${doneSteps}/${snapshot.ledger.planSteps.length} plan steps done | completed: ${snapshot.ledger.completed.length} | blockers: ${snapshot.ledger.blockers.length}`)
      lines.push(`- **Verification:** ${verifyBadge} | evidence: ${snapshot.ledger.evidenceCount} | offloaded artifacts: ${snapshot.ledger.offloadedArtifactCount}`)
      if (snapshot.ledger.blockers.length > 0) {
        lines.push(`- **Blockers:** ${snapshot.ledger.blockers.join('; ')}`)
      }
    }
  }

  // Guard
  if (snapshot.guard !== null) {
    const { taint, mcpTrust, outbound } = snapshot.guard
    const taintBadge = taint.isLethalTrifectaActive
      ? 'TRIFECTA ACTIVE'
      : (taint.hasUntrustedInput || taint.hasPrivateData ? 'TAINTED' : 'CLEAN')
    lines.push('')
    lines.push('#### Security Guard')
    lines.push(
      `- **Taint:** ${taintBadge} (untrusted=${taint.hasUntrustedInput}, private=${taint.hasPrivateData}`
      + `${taint.taintSources.length > 0 ? `, sources=${taint.taintSources.join(', ')}` : ''})`,
    )
    lines.push(
      `- **MCP Trust:** pinned=${mcpTrust.pinnedCount}, changed=${mcpTrust.changedCount}, suspect=${mcpTrust.suspectCount}`,
    )
    for (const tool of [...mcpTrust.changedTools, ...mcpTrust.suspectTools]) {
      lines.push(`  - \`${tool.toolName}\` [${tool.trustState}] — approve with \`/bunny-approve-mcp ${tool.toolName}\``)
    }
    lines.push(
      `- **Outbound Receipts:** pending=${outbound.pendingCount}, unknown=${outbound.unknownCount}, committed=${outbound.committedCount}, failed=${outbound.failedCount}`,
    )
    for (const receipt of outbound.needsReconcile) {
      lines.push(
        `  - \`${receipt.key}\` (${receipt.toolName}, ${receipt.status}) — resolve with \`/bunny-reconcile ${receipt.key} <committed|failed|reset>\``,
      )
    }
  }

  // Memory
  if (snapshot.memory !== null) {
    const { activeCounts, quarantinedCount, quarantined } = snapshot.memory
    lines.push('')
    lines.push('#### Personal Memory')
    lines.push(
      `- **Active:** ${activeCounts.total} (facts=${activeCounts.facts}, episodes=${activeCounts.episodes}, procedures=${activeCounts.procedures})`,
    )
    lines.push(`- **Quarantined:** ${quarantinedCount}`)
    for (const item of quarantined) {
      lines.push(`  - \`${item.id}\` [${item.kind}/${item.scope}] ${item.summaryText} — \`/bunny-approve-memory ${item.id}\``)
    }
  }

  // Steward
  if (snapshot.steward !== null) {
    lines.push('')
    lines.push('#### Steward')
    lines.push(
      `- **Policy:** alwaysOn=${snapshot.steward.alwaysOn}, inbox=${snapshot.steward.inboxPolicy}, outboxDefault=${snapshot.steward.outboxDefaultLevel}, strictLocked=${snapshot.steward.strictLocked}`,
    )
    if (snapshot.steward.sessionApprovedTools.length > 0) {
      lines.push(`- **Session Approved Tools:** ${snapshot.steward.sessionApprovedTools.join(', ')}`)
    }
  }

  // Hive
  if (snapshot.hive !== null) {
    lines.push('')
    lines.push('#### Hive')
    lines.push(
      `- **Rooms:** ${snapshot.hive.activeRooms} active / ${snapshot.hive.totalRooms} total | pending seat approvals: ${snapshot.hive.pendingApprovalsCount}`,
    )
    for (const room of snapshot.hive.rooms) {
      const seatTags = room.seats
        .map(seat => {
          const modelTag = seat.model ? `${seat.provider ? `${seat.provider}/` : ''}${seat.model}` : 'default'
          return `${seat.seatId}:${seat.status}(${modelTag})`
        })
        .join(', ')
      lines.push(`  - **${room.roomName}** (${room.mode}, ${room.runningSeats}/${room.seatCount} running): ${seatTags || 'no seats'}`)
    }
    for (const ticket of snapshot.hive.pendingApprovalsList ?? []) {
      const reasonPart = ticket.reason ? ` (${ticket.reason})` : ''
      lines.push(
        `  - Pending ticket \`${ticket.ticketId}\` [${ticket.roomName || ticket.roomId} / ${ticket.seatId} -> ${ticket.toolName}]${reasonPart} — approve with \`/bunny-approve-seat ${ticket.ticketId}\``,
      )
    }
  }

  // Heartbeat
  if (snapshot.heartbeat !== null) {
    lines.push('')
    lines.push('#### Heartbeat')
    lines.push(
      `- **Status:** enabled=${snapshot.heartbeat.enabled}, quietHoursActive=${snapshot.heartbeat.quietHoursActive}, budget=${snapshot.heartbeat.budgetRemaining}/${snapshot.heartbeat.maxInterruptionsPerHour}, pendingDigests=${snapshot.heartbeat.pendingDigestCount}`,
    )
    for (const digest of snapshot.heartbeat.pendingDigests) {
      lines.push(`  - [${digest.severity}] ${digest.category}: ${digest.summary} (x${digest.occurrences})`)
    }
  }

  // Warnings
  if (snapshot.warnings && snapshot.warnings.length > 0) {
    lines.push('')
    lines.push('#### Warnings')
    for (const warning of snapshot.warnings) {
      lines.push(`- ${warning}`)
    }
  }

  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Command Argument Parsing Helpers
// ---------------------------------------------------------------------------

function splitFirstTokenAndRest(raw: string): { first: string; rest: string } {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { first: '', rest: '' }
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (!match) return { first: '', rest: '' }
  return {
    first: match[1] ?? '',
    rest: (match[2] ?? '').trim(),
  }
}

interface ParsedSlashArgs {
  readonly flags: ReadonlySet<string>
  readonly values: Readonly<Record<string, string>>
  readonly positionals: readonly string[]
}

function parseSlashCommandArgs(
  rawInput: string,
  spec: {
    readonly flags?: readonly string[]
    readonly valueFlags?: readonly string[]
    readonly maxPositionals?: number
    readonly usage: string
  },
): { readonly ok: true; readonly parsed: ParsedSlashArgs } | { readonly ok: false; readonly error: string } {
  const tokens = rawInput.trim().split(/\s+/).filter(Boolean)
  const allowedFlags = new Set(spec.flags ?? [])
  const allowedValueFlags = new Set(spec.valueFlags ?? [])
  const flags = new Set<string>()
  const values: Record<string, string> = {}
  const positionals: string[] = []

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? ''
    if (allowedFlags.has(token)) {
      flags.add(token)
      continue
    }
    if (allowedValueFlags.has(token)) {
      const next = tokens[i + 1]
      if (!next || next.startsWith('--')) {
        return { ok: false, error: `Missing value for "${token}". Usage: ${spec.usage}` }
      }
      values[token] = next
      i += 1
      continue
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=')
      if (eqIdx > 2) {
        const flagName = token.slice(0, eqIdx)
        const val = token.slice(eqIdx + 1).trim()
        if (allowedValueFlags.has(flagName)) {
          if (!val) {
            return { ok: false, error: `Missing value for "${flagName}". Usage: ${spec.usage}` }
          }
          values[flagName] = val
          continue
        }
      }
      return { ok: false, error: `Unknown argument "${token}". Usage: ${spec.usage}` }
    }
    if (spec.maxPositionals !== undefined && positionals.length >= spec.maxPositionals) {
      return { ok: false, error: `Unknown argument "${token}". Usage: ${spec.usage}` }
    }
    positionals.push(token)
  }

  return { ok: true, parsed: { flags, values, positionals } }
}

function errorTextOf(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message
  }
  const text = String(err).trim()
  return text.length > 0 ? text : 'Unexpected error while executing command.'
}

function resolveInvocationSessionId(invocation: DshCommandInvocation): string {
  const sid = invocation.agent?.session?.id ?? invocation.agent?.id
  return typeof sid === 'string' && sid.trim().length > 0 ? sid.trim() : 'unknown'
}

// ---------------------------------------------------------------------------
// Host Operator Slash Command Registration (Fiber-Safe)
// ---------------------------------------------------------------------------

/**
 * Register the 9 human-direct operator slash commands on `ctx.commands` using
 * Fiber-safe `ctx.inject(['commands'], ...)` so headless/minimal profiles without
 * `commands` never stall and unloading cleanly removes all registrations.
 */
export function registerBunnyDashboardCommands(
  ctx: BunnyDashboardContextLike,
  config?: BunnyDashboardConfig,
): void {
  if (typeof ctx.inject !== 'function') return

  const maxVisibleItems = normalizeMaxVisible(config?.maxVisibleItems)

  ctx.inject(['commands'], (scope) => {
    const commands = scope.commands ?? safeGetService<DshCommandsServiceLike>(scope, 'commands')
    if (!commands || typeof commands.register !== 'function') return

    const disposers: Array<(() => void) | undefined> = []

    // 1. /bunny-status [--json]
    disposers.push(commands.register({
      name: 'bunny-status',
      description: 'Show live dsh-bunny session ledger, guard, memory, steward, hive, and heartbeat status',
      input: { hint: '[--json]' },
      recordInput: false,
      handler: (invocation) => {
        if (invocation.signal?.aborted) {
          return { kind: 'error', text: 'Command aborted.' }
        }
        const argRes = parseSlashCommandArgs(invocation.rawInput, {
          flags: ['--json'],
          maxPositionals: 0,
          usage: '/bunny-status [--json]',
        })
        if (!argRes.ok) {
          return { kind: 'error', text: argRes.error }
        }
        const jsonMode = argRes.parsed.flags.has('--json')
        const sessionId = resolveInvocationSessionId(invocation)
        const cwd = invocation.agent?.session?.header?.cwd
        const snapshot = collectBunnyDashboardSnapshot(ctx, sessionId, {
          ...(cwd === undefined ? {} : { cwd }),
          maxVisibleItems,
        })
        return {
          kind: 'success',
          text: jsonMode ? JSON.stringify(snapshot) : formatBunnyDashboardMarkdown(snapshot),
        }
      },
    }))

    // 2. /bunny-approve-mcp <toolName> [note]
    disposers.push(commands.register({
      name: 'bunny-approve-mcp',
      description: 'Approve a changed or suspect MCP tool definition in @dsh-bunny/guard',
      input: { hint: '<toolName> [note]' },
      recordInput: false,
      handler: async (invocation) => {
        if (invocation.signal?.aborted) {
          return { kind: 'error', text: 'Command aborted.' }
        }
        const { first: toolName, rest: note } = splitFirstTokenAndRest(invocation.rawInput)
        if (!toolName) {
          return { kind: 'error', text: 'Usage: /bunny-approve-mcp <toolName> [note]' }
        }
        const guard = safeGetService<BunnyGuardService>(ctx, 'bunnyGuard')
        if (!guard || typeof guard.approveMcpChange !== 'function') {
          return { kind: 'error', text: '@dsh-bunny/guard service (bunnyGuard) is not mounted.' }
        }
        try {
          const record = await guard.approveMcpChange(toolName, invocation.agent)
          if (note) {
            ctx.logger?.info?.('bunny-dashboard: approved MCP tool "%s" (note: %s)', toolName, note)
          }
          const shortSha = typeof record?.sha256 === 'string' ? record.sha256.slice(0, 12) : 'pinned'
          const noteSuffix = note ? ` — note: ${note}` : ''
          return {
            kind: 'success',
            text: `Approved MCP tool "${toolName}" (trustState=${record?.trustState ?? 'approved'}, sha256=${shortSha})${noteSuffix}`,
          }
        } catch (err) {
          return { kind: 'error', text: errorTextOf(err) }
        }
      },
    }))

    // 3. /bunny-approve-memory <memoryId> [approve|reject]
    disposers.push(commands.register({
      name: 'bunny-approve-memory',
      description: 'Approve or reject a quarantined personal memory record in @dsh-bunny/state',
      input: { hint: '<memoryId> [approve|reject]' },
      recordInput: false,
      handler: async (invocation) => {
        if (invocation.signal?.aborted) {
          return { kind: 'error', text: 'Command aborted.' }
        }
        const tokens = invocation.rawInput.trim().split(/\s+/).filter(Boolean)
        const memoryId = tokens[0] ?? ''
        const decisionRaw = tokens[1]
        if (!memoryId || tokens.length > 2) {
          return { kind: 'error', text: 'Usage: /bunny-approve-memory <memoryId> [approve|reject]' }
        }
        let decision: QuarantinedMemoryDecision = 'approve'
        if (decisionRaw !== undefined) {
          if (decisionRaw !== 'approve' && decisionRaw !== 'reject') {
            return {
              kind: 'error',
              text: `Invalid decision "${decisionRaw}". Expected "approve" or "reject".`,
            }
          }
          decision = decisionRaw
        }
        const state = safeGetService<BunnyStateService>(ctx, 'bunnyState')
        if (!state || typeof state.approveQuarantinedMemory !== 'function') {
          return { kind: 'error', text: '@dsh-bunny/state service (bunnyState) is not mounted.' }
        }
        try {
          const result = await state.approveQuarantinedMemory(memoryId, decision)
          if (!result.found) {
            return { kind: 'error', text: `Quarantined memory "${memoryId}" was not found.` }
          }
          const kindScope = result.kind ? ` (${result.kind}${result.scope ? `/${result.scope}` : ''})` : ''
          return {
            kind: 'success',
            text: `Memory "${result.id}"${kindScope}: ${result.status}.`,
          }
        } catch (err) {
          return { kind: 'error', text: errorTextOf(err) }
        }
      },
    }))

    // 4. /bunny-reconcile <opKey> <committed|failed|reset> [note]
    disposers.push(commands.register({
      name: 'bunny-reconcile',
      description: 'Reconcile a pending or unknown outbound idempotency receipt in @dsh-bunny/guard',
      input: { hint: '<opKey> <committed|failed|reset> [note]' },
      recordInput: false,
      handler: async (invocation) => {
        if (invocation.signal?.aborted) {
          return { kind: 'error', text: 'Command aborted.' }
        }
        const { first: opKey, rest: afterKey } = splitFirstTokenAndRest(invocation.rawInput)
        const { first: resolutionRaw, rest: note } = splitFirstTokenAndRest(afterKey)
        if (!opKey || !resolutionRaw) {
          return {
            kind: 'error',
            text: 'Usage: /bunny-reconcile <opKey> <committed|failed|reset> [note]',
          }
        }
        if (resolutionRaw !== 'committed' && resolutionRaw !== 'failed' && resolutionRaw !== 'reset') {
          return {
            kind: 'error',
            text: `Invalid resolution "${resolutionRaw}". Expected "committed", "failed", or "reset".`,
          }
        }
        const resolution: OutboundReconcileResolution = resolutionRaw
        const guard = safeGetService<BunnyGuardService>(ctx, 'bunnyGuard')
        if (!guard || typeof guard.reconcileOutbound !== 'function') {
          return { kind: 'error', text: '@dsh-bunny/guard service (bunnyGuard) is not mounted.' }
        }
        try {
          const updated = await guard.reconcileOutbound(opKey, resolution, note.length > 0 ? note : undefined)
          const noteSuffix = note.length > 0 ? ` (ref/note: ${note})` : ''
          if (resolution === 'reset') {
            return {
              kind: 'success',
              text: `Reconciled outbound receipt "${opKey}" -> reset (cleared)${noteSuffix}.`,
            }
          }
          return {
            kind: 'success',
            text: `Reconciled outbound receipt "${opKey}" -> ${updated?.status ?? resolution}${noteSuffix}.`,
          }
        } catch (err) {
          return { kind: 'error', text: errorTextOf(err) }
        }
      },
    }))

    // 5. /bunny-heartbeat [check|flush] [--force] [--peek] [--json]
    disposers.push(commands.register({
      name: 'bunny-heartbeat',
      description: 'Run a zero-LLM heartbeat check or flush queued heartbeat digests',
      input: { hint: '[check|flush] [--force] [--peek] [--json]' },
      recordInput: false,
      handler: async (invocation) => {
        if (invocation.signal?.aborted) {
          return { kind: 'error', text: 'Command aborted.' }
        }
        const usage = '/bunny-heartbeat [check|flush] [--force] [--peek] [--json]'
        const argRes = parseSlashCommandArgs(invocation.rawInput, {
          flags: ['--json', '--force', '--peek'],
          maxPositionals: 1,
          usage,
        })
        if (!argRes.ok) {
          return { kind: 'error', text: argRes.error }
        }
        const actionPos = argRes.parsed.positionals[0]
        if (actionPos !== undefined && actionPos !== 'check' && actionPos !== 'flush') {
          return {
            kind: 'error',
            text: `Invalid argument "${actionPos}". Usage: ${usage}`,
          }
        }
        const resolvedAction: 'check' | 'flush' = actionPos ?? 'check'
        const jsonMode = argRes.parsed.flags.has('--json')
        const force = argRes.parsed.flags.has('--force')
        const peek = argRes.parsed.flags.has('--peek')

        const heartbeat = safeGetService<BunnyHeartbeatService>(ctx, 'bunnyHeartbeat')
        if (!heartbeat) {
          return { kind: 'error', text: '@dsh-bunny/heartbeat service (bunnyHeartbeat) is not mounted.' }
        }

        try {
          if (resolvedAction === 'flush') {
            if (typeof heartbeat.flushDigest !== 'function') {
              return { kind: 'error', text: 'bunnyHeartbeat.flushDigest is unavailable.' }
            }
            const res = await heartbeat.flushDigest(peek ? { peek: true } : undefined)
            if (jsonMode) {
              return { kind: 'success', text: JSON.stringify(res) }
            }
            const body = res.summary && res.summary.trim().length > 0
              ? `\n${res.summary}`
              : ''
            return {
              kind: 'success',
              text: peek
                ? `Heartbeat digest peeked: ${res.items.length} queued item(s), ${res.remainingCount} remaining.${body}`
                : `Heartbeat digest flushed: ${res.flushedCount} item(s), ${res.remainingCount} remaining.${body}`,
            }
          }

          if (typeof heartbeat.runCheck !== 'function') {
            return { kind: 'error', text: 'bunnyHeartbeat.runCheck is unavailable.' }
          }
          const sessionId = resolveInvocationSessionId(invocation)
          const res = await heartbeat.runCheck({
            sessionId,
            targetSessionId: sessionId,
            ...(force ? { force: true } : {}),
          })
          if (jsonMode) {
            return { kind: 'success', text: JSON.stringify(res) }
          }
          return {
            kind: 'success',
            text: (
              `Heartbeat check: action=${res.action}, items=${res.items.length}, `
              + `queuedDigests=${res.queuedDigestCount}, budgetRemaining=${res.budgetRemaining}, `
              + `quietHours=${res.inQuietHours} (${res.reason})`
            ),
          }
        } catch (err) {
          return { kind: 'error', text: errorTextOf(err) }
        }
      },
    }))

    // 6. /bunny-approve-seat <ticketId> [approve|reject] [reason]
    disposers.push(commands.register({
      name: 'bunny-approve-seat',
      description: 'Approve or reject a pending Hive child-seat tool approval ticket in @dsh-bunny/hive',
      input: { hint: '<ticketId> [approve|reject] [reason]' },
      recordInput: false,
      handler: async (invocation) => {
        if (invocation.signal?.aborted) {
          return { kind: 'error', text: 'Command aborted.' }
        }
        const { first: ticketId, rest: afterTicket } = splitFirstTokenAndRest(invocation.rawInput)
        if (!ticketId) {
          return {
            kind: 'error',
            text: 'Usage: /bunny-approve-seat <ticketId> [approve|reject] [reason]',
          }
        }
        let decision: 'approve' | 'reject' = 'approve'
        let reason = ''
        if (afterTicket.length > 0) {
          const { first: decisionRaw, rest: reasonRaw } = splitFirstTokenAndRest(afterTicket)
          if (decisionRaw !== 'approve' && decisionRaw !== 'reject') {
            return {
              kind: 'error',
              text: `Invalid decision "${decisionRaw}". Expected "approve" or "reject". Usage: /bunny-approve-seat <ticketId> [approve|reject] [reason]`,
            }
          }
          decision = decisionRaw
          reason = reasonRaw
        }
        const hive = safeGetService<BunnyHiveService>(ctx, 'bunnyHive')
        if (!hive || typeof hive.resolveApproval !== 'function') {
          return { kind: 'error', text: '@dsh-bunny/hive service (bunnyHive) is not mounted.' }
        }
        try {
          const hiveDecision: ApprovalDecision = decision === 'approve' ? 'allow-once' : 'deny'
          const res = await hive.resolveApproval({
            ticket_id: ticketId,
            decision: hiveDecision,
            ...(reason.length > 0 ? { reason } : {}),
          })
          const statusLabel = res?.status ?? (decision === 'approve' ? 'approved' : 'denied')
          const seatTool = res?.seatId && res?.toolName ? ` (${res.seatId} -> ${res.toolName})` : ''
          const reasonSuffix = reason.length > 0 ? ` — reason: ${reason}` : ''
          return {
            kind: 'success',
            text: `Hive seat ticket "${res?.ticketId ?? ticketId}"${seatTool}: ${statusLabel}${reasonSuffix}.`,
          }
        } catch (err) {
          return { kind: 'error', text: errorTextOf(err) }
        }
      },
    }))

    // 7. /bunny-memory-prune [--dry-run] [--scope <scope>] [--json]
    disposers.push(commands.register({
      name: 'bunny-memory-prune',
      description: 'Prune expired or over-capacity personal memory records in @dsh-bunny/state',
      input: { hint: '[--dry-run] [--scope <scope>] [--json]' },
      recordInput: false,
      handler: async (invocation) => {
        if (invocation.signal?.aborted) {
          return { kind: 'error', text: 'Command aborted.' }
        }
        const argRes = parseSlashCommandArgs(invocation.rawInput, {
          flags: ['--dry-run', '--json'],
          valueFlags: ['--scope'],
          maxPositionals: 0,
          usage: '/bunny-memory-prune [--dry-run] [--scope <scope>] [--json]',
        })
        if (!argRes.ok) {
          return { kind: 'error', text: argRes.error }
        }
        const dryRun = argRes.parsed.flags.has('--dry-run')
        const jsonMode = argRes.parsed.flags.has('--json')
        const scopeArg = argRes.parsed.values['--scope']

        const state = safeGetService<BunnyStateService>(ctx, 'bunnyState')
        if (!state || typeof state.pruneExpiredMemories !== 'function') {
          return { kind: 'error', text: '@dsh-bunny/state service (bunnyState) is not mounted.' }
        }
        try {
          const result = await state.pruneExpiredMemories({
            ...(dryRun ? { dryRun: true } : {}),
            ...(scopeArg !== undefined ? { scope: scopeArg } : {}),
          })
          if (jsonMode) {
            return { kind: 'success', text: JSON.stringify(result) }
          }
          const prunedCount = typeof result?.prunedTotal === 'number'
            ? result.prunedTotal
            : ((result as { prunedCount?: number } | undefined)?.prunedCount ?? 0)
          const expiredCount = typeof result?.expiredCount === 'number' ? result.expiredCount : 0
          const evictedCount = typeof result?.evictedCount === 'number' ? result.evictedCount : 0
          const effectiveDryRun = typeof result?.dryRun === 'boolean' ? result.dryRun : dryRun
          const resolvedScope = result?.scope ?? scopeArg
          const scopeSuffix = resolvedScope ? `, scope=${resolvedScope}` : ''
          return {
            kind: 'success',
            text: effectiveDryRun
              ? `Dry-run preview: would prune ${prunedCount} memory record(s) (expired=${expiredCount}, evicted=${evictedCount}${scopeSuffix}).`
              : `Pruned ${prunedCount} memory record(s) (expired=${expiredCount}, evicted=${evictedCount}${scopeSuffix}).`,
          }
        } catch (err) {
          return { kind: 'error', text: errorTextOf(err) }
        }
      },
    }))

    // 8. /bunny-verify [sessionId] [--json]
    disposers.push(commands.register({
      name: 'bunny-verify',
      description: 'Trigger manual session verification or inspect verification diagnostics',
      input: { hint: '[sessionId] [--json]' },
      recordInput: false,
      handler: async (invocation) => {
        if (invocation.signal?.aborted) {
          return { kind: 'error', text: 'Command aborted.' }
        }
        const argRes = parseSlashCommandArgs(invocation.rawInput, {
          flags: ['--json'],
          maxPositionals: 1,
          usage: '/bunny-verify [sessionId] [--json]',
        })
        if (!argRes.ok) {
          return { kind: 'error', text: argRes.error }
        }
        const jsonMode = argRes.parsed.flags.has('--json')
        const targetSessionId = argRes.parsed.positionals[0] ?? resolveInvocationSessionId(invocation)

        const verifier = safeGetService<{
          verifySession?: (
            sessionId: string,
            options?: { signal?: AbortSignal },
          ) => Promise<unknown>
        }>(ctx, 'bunnyVerifier')
        const state = safeGetService<BunnyStateService>(ctx, 'bunnyState')

        if (!verifier && !state) {
          return {
            kind: 'error',
            text: '@dsh-bunny/verifier (bunnyVerifier) and @dsh-bunny/state (bunnyState) are not mounted.',
          }
        }

        try {
          let triggered = false
          let verdict: unknown
          if (verifier && typeof verifier.verifySession === 'function') {
            triggered = true
            verdict = invocation.signal
              ? await verifier.verifySession(targetSessionId, { signal: invocation.signal })
              : await verifier.verifySession(targetSessionId)
          }

          const ledger = state && typeof state.getLedger === 'function'
            ? state.getLedger(targetSessionId)
            : undefined
          const isVerificationCurrent = state && typeof state.isVerificationCurrent === 'function'
            ? state.isVerificationCurrent(targetSessionId)
            : false

          const payload = {
            sessionId: targetSessionId,
            triggered,
            ...(verdict === undefined ? {} : { verdict }),
            verificationStatus: ledger?.verificationStatus ?? 'unverified',
            ...(ledger?.verificationDetails === undefined ? {} : { verificationDetails: ledger.verificationDetails }),
            evidencePaths: [...(ledger?.evidencePaths ?? [])],
            mutationRevision: ledger?.mutationRevision ?? 0,
            verifiedAtRevision: ledger?.verifiedAtRevision ?? -1,
            isVerificationCurrent,
          }

          if (jsonMode) {
            return { kind: 'success', text: JSON.stringify(payload) }
          }

          const lines: string[] = [
            `Verification (${targetSessionId}): status=${payload.verificationStatus}, rev=${payload.mutationRevision}, verified@${payload.verifiedAtRevision}, current=${payload.isVerificationCurrent}${triggered ? ' [triggered]' : ''}`,
          ]
          if (payload.verificationDetails) {
            lines.push(`Details: ${payload.verificationDetails}`)
          }
          if (payload.evidencePaths.length > 0) {
            lines.push(`Evidence (${payload.evidencePaths.length}): ${payload.evidencePaths.slice(0, maxVisibleItems).join(', ')}`)
          } else {
            lines.push('Evidence: none')
          }
          return { kind: 'success', text: lines.join('\n') }
        } catch (err) {
          return { kind: 'error', text: errorTextOf(err) }
        }
      },
    }))

    // 9. /bunny-hive-cancel <roomId> [reason] [--json]
    disposers.push(commands.register({
      name: 'bunny-hive-cancel',
      description: 'Cancel an active Hive room and its running seats in @dsh-bunny/hive',
      input: { hint: '<roomId> [reason] [--json]' },
      recordInput: false,
      handler: async (invocation) => {
        if (invocation.signal?.aborted) {
          return { kind: 'error', text: 'Command aborted.' }
        }
        const argRes = parseSlashCommandArgs(invocation.rawInput, {
          flags: ['--json'],
          usage: '/bunny-hive-cancel <roomId> [reason] [--json]',
        })
        if (!argRes.ok) {
          return { kind: 'error', text: argRes.error }
        }
        const jsonMode = argRes.parsed.flags.has('--json')
        const roomId = argRes.parsed.positionals[0] ?? ''
        const reason = argRes.parsed.positionals.slice(1).join(' ').trim()
        if (!roomId) {
          return { kind: 'error', text: 'Usage: /bunny-hive-cancel <roomId> [reason] [--json]' }
        }

        const hive = safeGetService<BunnyHiveService & {
          cancelRoom?: (
            roomId: string,
            reason?: string,
          ) => Promise<unknown>
        }>(ctx, 'bunnyHive')
        if (!hive) {
          return { kind: 'error', text: '@dsh-bunny/hive service (bunnyHive) is not mounted.' }
        }
        if (typeof hive.cancelRoom !== 'function') {
          return { kind: 'error', text: 'bunnyHive.cancelRoom is unavailable.' }
        }

        try {
          const res = await hive.cancelRoom(roomId, reason.length > 0 ? reason : undefined)
          if (jsonMode) {
            const payload = res && typeof res === 'object'
              ? res
              : { roomId, cancelled: true, ...(reason.length > 0 ? { reason } : {}) }
            return { kind: 'success', text: JSON.stringify(payload) }
          }
          const resObj = res && typeof res === 'object' ? (res as Record<string, unknown>) : undefined
          const statusLabel = typeof resObj?.status === 'string' ? resObj.status : 'cancelled'
          const cancelledSeats = typeof resObj?.cancelledSeats === 'number'
            ? `, cancelledSeats=${resObj.cancelledSeats}`
            : ''
          const reasonSuffix = reason.length > 0 ? ` — reason: ${reason}` : ''
          return {
            kind: 'success',
            text: `Cancelled Hive room "${roomId}" (${statusLabel}${cancelledSeats})${reasonSuffix}.`,
          }
        } catch (err) {
          return { kind: 'error', text: errorTextOf(err) }
        }
      },
    }))

    const disposeAll = (): void => {
      for (let i = disposers.length - 1; i >= 0; i -= 1) {
        const off = disposers[i]
        disposers[i] = undefined
        if (typeof off === 'function') {
          try {
            off()
          } catch {
            // Ignore duplicate/teardown disposal errors
          }
        }
      }
    }

    if (typeof scope.effect === 'function') {
      scope.effect(() => disposeAll, 'bunny-dashboard:commands')
      return
    }
    return disposeAll
  })
}
