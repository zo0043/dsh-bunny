/**
 * `@dsh-bunny/hive` — Agent Hive Rooms (`split-work` & `think-independently`),
 * Per-Seat Tool / WriteScope / SandboxPolicy Permissions, and Unified Child Approval
 * Relay (overcoming DSH's `approvalPolicy: 'never'` delegation wall).
 *
 * @module @dsh-bunny/hive
 */

import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  ConfigSchema,
  DEFAULT_APPROVAL_RELAY_TIMEOUT_MS,
  DEFAULT_INDEPENDENT_THINK_TOOL_ALLOWLIST,
  DEFAULT_MAX_RETAINED_ROOMS,
  DEFAULT_MAX_SEATS_PER_ROOM,
  readConfig,
} from './config.js'
import { bunnyHiveDomainSpec, type BunnyHiveDomain } from './domain.js'
import {
  BUILTIN_DELEGATION_TOOLS,
  SHELL_EXECUTION_TOOLS,
  doPathsOverlap,
  extractOutputText,
  extractTargetPaths,
  findOverlappingWriteScopes,
  isFileModifyingTool,
  isPathWithinScope,
  isShellExecutionTool,
  matchesAnyToolPattern,
  normalizeAbsolutePath,
  parseThinkStructuredOutput,
  resolveRealPathWithFallback,
  sanitizeIndependentThinkAllowlist,
  sanitizeSplitWorkAllowlist,
  sanitizeSubagentName,
  toWorkspaceRelativeScopes,
  truncateArgumentsPreview,
} from './scope-utils.js'
import {
  buildThinkSynthesisMatrix,
  collectDistinctModels,
} from './synthesis.js'
import {
  createHiveRoomStatusTool,
  createHiveSeatApproveTool,
  createHiveSplitWorkTool,
  createHiveThinkIndependentlyTool,
} from './tools.js'
import type {
  AgentLike,
  AgentOptionsLike,
  AgentRegistryLike,
  ApprovalDecision,
  ApprovalServiceLike,
  ApprovalTicket,
  ApprovalTicketStatus,
  BunnyHiveService,
  ConfigInput,
  HiveContextLike,
  HiveRoomMode,
  HiveRoomRecord,
  HostApprovalPolicy,
  ImServiceLike,
  PreToolDecision,
  ResolvedConfig,
  SeatApproveRequest,
  SeatApproveResponse,
  SeatBinding,
  SeatSpec,
  SeatStatus,
  SessionLike,
  SplitWorkRequest,
  SplitWorkResponse,
  SplitWorkSeatResult,
  SubagentActivationLike,
  SubagentResultLike,
  SubagentRunInfoLike,
  TeamServiceLike,
  ThinkIndependentlyRequest,
  ThinkIndependentlyResponse,
  ThinkPerspectiveResult,
  ThinkSynthesisMeta,
  ToolExecution,
} from './types.js'

export const name = 'bunny-hive'

export const inject = [
  'subagents',
  'tools',
  'sandboxPolicy',
  'sessions',
  'bunnyGuard',
  'storageDomain',
]

export const Config = ConfigSchema

/** Strict DSH `per-record` table key pattern (`SAFE_KEY_RE`). */
export const SAFE_ROOM_KEY_RE = /^[a-zA-Z0-9_-]+$/

/** Check whether `key` is path-safe for DSH `layout: 'per-record'` storage tables. */
export function isSafeRoomKey(key: string): boolean {
  return typeof key === 'string' && key.length > 0 && SAFE_ROOM_KEY_RE.test(key)
}

/**
 * Map a logical `roomId` to a deterministic path-safe `per-record` storage key.
 * Generated Hive room IDs (`hive-<hex12>`) already satisfy `SAFE_ROOM_KEY_RE` and pass through unchanged;
 * arbitrary external or custom room IDs are hashed to `'hroom_' + sha256(roomId).slice(0, 28)`.
 */
export function toRoomStorageKey(roomId: string): string {
  if (isSafeRoomKey(roomId) && roomId.length <= 96 && !roomId.startsWith('hroom_')) {
    return roomId
  }
  const digest = createHash('sha256').update(roomId).digest('hex').slice(0, 28)
  return `hroom_${digest}`
}

interface ApprovalOutcome {
  readonly approved: boolean
  readonly status: Exclude<ApprovalTicketStatus, 'pending'>
  readonly reason?: string
}

interface PendingApprovalEntry {
  readonly ticket: ApprovalTicket
  readonly resolve: (outcome: ApprovalOutcome) => void
  readonly cleanup: () => void
}

function mapStopReasonToSeatStatus(stopReason: string): SeatStatus {
  if (stopReason === 'completed') return 'completed'
  if (stopReason === 'aborted') return 'aborted'
  return 'error'
}

function getLeadEffectiveApprovalPolicy(
  approval: ApprovalServiceLike,
  session: SessionLike,
): HostApprovalPolicy {
  if (typeof approval.effectivePolicy === 'function') {
    try {
      return approval.effectivePolicy(session)
    } catch {
      // Fall through to public overrideOf / config lookup
    }
  }
  if (typeof approval.overrideOf === 'function') {
    try {
      const override = approval.overrideOf(session)
      if (override !== undefined) return override
    } catch {
      // Fall through to default config policy
    }
  }
  return approval.config?.policy ?? 'ask'
}

function buildSplitWorkPrompt(
  roomName: string,
  seatId: string,
  prompt: string,
  writeScopes: readonly string[],
  allowedTools: readonly string[] | undefined,
  approvalRequiredTools: readonly string[],
  allowUnsandboxedShell = false,
): string {
  const lines: string[] = [
    `[Hive split-work room="${roomName}" seat="${seatId}"]`,
    prompt.trim(),
  ]
  if (writeScopes.length > 0) {
    lines.push(`Authorized write_scopes (writes outside these paths are blocked): ${writeScopes.join(', ')}`)
    if (allowUnsandboxedShell) {
      lines.push('Shell execution tools are enabled for this write-scoped seat and require Lead/human approval on every invocation.')
    }
  }
  if (allowedTools !== undefined) {
    lines.push(`Allowed tools for this seat: ${allowedTools.join(', ')}`)
  }
  if (approvalRequiredTools.length > 0) {
    lines.push(`Tools requiring Lead/human approval relay: ${approvalRequiredTools.join(', ')}`)
  }
  return lines.join('\n\n')
}

function buildThinkIndependentlyPrompt(
  roomName: string,
  topic: string,
  seatId: string,
  angle: string,
  extraPrompt: string | undefined,
): string {
  const lines: string[] = [
    `[Hive think-independently room="${roomName}" seat="${seatId}" angle="${angle}"]`,
    `Topic: ${topic}`,
    `Assigned Perspective / Angle: ${angle}`,
    'Instructions: Analyze the topic independently from your assigned angle using read-only tools only. Do not modify files, do not assume or coordinate with other seats, and present your concise independent conclusion and supporting evidence (optionally including a JSON block `{ "stance": "...", "confidence": 0.0-1.0, "keyEvidence": [...], "risks": [...] }` for structured synthesis).',
  ]
  if (extraPrompt && extraPrompt.trim().length > 0) {
    lines.push(`Additional perspective guidance: ${extraPrompt.trim()}`)
  }
  return lines.join('\n\n')
}

function normalizeOptionalRouteValue(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Build a fresh DSH `SubagentActivationSpec.agentOptions` override object when a seat
 * declares `provider` and/or `model`. Returns `undefined` when neither is specified so
 * the child inherits the Lead's current model route untouched (never mutating parent options).
 */
function buildSeatAgentOptions(
  provider: string | undefined,
  model: string | undefined,
): AgentOptionsLike | undefined {
  const cleanProvider = normalizeOptionalRouteValue(provider)
  const cleanModel = normalizeOptionalRouteValue(model)
  if (cleanProvider === undefined && cleanModel === undefined) return undefined
  return {
    ...(cleanProvider === undefined ? {} : { provider: cleanProvider }),
    ...(cleanModel === undefined ? {} : { model: cleanModel }),
  }
}

function buildLeadApprovalSteerText(ticket: ApprovalTicket, roomName: string): string {
  const reasonLine = ticket.requestReason ? `\nRequest context: ${ticket.requestReason}` : ''
  return (
    `[Hive Child Approval Required] Room "${roomName}" (${ticket.roomId}), seat "${ticket.seatId}" `
    + `(session ${ticket.childSessionId}) is suspended awaiting approval to call tool "${ticket.toolName}".`
    + `\nTicket ID: ${ticket.ticketId}`
    + `\nArguments preview: ${ticket.argumentsPreview}`
    + reasonLine
    + `\nRespond by calling hive_seat_approve({ ticket_id: "${ticket.ticketId}", decision: "allow-once" | "deny", reason?: "..." }).`
  )
}

function safeResolveCwd(agent: AgentLike | undefined, ctx: HiveContextLike): string {
  const candidate = agent?.session.header.cwd ?? ctx.sandboxPolicy.workspaceRoot
  if (typeof candidate === 'string' && path.isAbsolute(candidate) && !candidate.includes('\0')) {
    return candidate
  }
  return process.cwd()
}

export async function apply(ctx: HiveContextLike, config: ConfigInput = {}): Promise<void> {
  const logger = ctx.logger.extend ? ctx.logger.extend('bunny-hive') : ctx.logger
  const domain: BunnyHiveDomain = await ctx.storageDomain.open(bunnyHiveDomainSpec)
  const roomsTable = domain.table('rooms')

  let closed = false

  /** Fast sessionId -> SeatBinding index (hydrated from persisted rooms and updated live). */
  const seatBySessionId = new Map<string, SeatBinding>()
  /** Live Lead agent refs captured when rooms are created (fallback when `ctx.get('agents')` is absent). */
  const leadAgentBySessionId = new Map<string, AgentLike>()
  /** Active suspended approval relay entries keyed by `ticketId`. */
  const pendingApprovals = new Map<string, PendingApprovalEntry>()
  /** `ticketId -> roomId` index for O(1) lookup across persisted rooms. */
  const ticketRoomIndex = new Map<string, string>()
  /** Per-session disposers for `sandboxPolicy.registerWritableRoot`. */
  const writableRootDisposers = new Map<string, Array<() => void>>()
  /** Track sessions that have already received runtime tool restrictions (idempotent across agent/created & subagent/start). */
  const restrictedSessions = new WeakSet<SessionLike>()
  /** Track sessions that have already received sandbox writable roots (idempotent across agent/created, subagent/start, session/created). */
  const rootedSessions = new WeakSet<SessionLike>()
  /** Refcount of active synchronous `wait: true` calls per Lead session (breaks P0-2 approval relay deadlock). */
  const blockingWaitLeads = new Map<string, number>()
  /**
   * Cache of child seat taint captured BEFORE `guard` clears `taintBySession` on `agent/disposed` /
   * `session/disposed` (in real DSH 0.4, `SubagentManager` disposes child handles before resolving `activation.result`).
   */
  const cachedChildTaint = new Map<string, { readonly tainted: true; readonly taintSources: readonly string[] }>()

  const snapshotAndPropagateChildTaint = (
    childSessionId: string,
    leadSessionId: string,
    roomName: string,
    seatId: string,
  ): void => {
    const taint = ctx.bunnyGuard.getTaintState?.(childSessionId)
    if (!taint || (!taint.hasUntrustedInput && !taint.hasPrivateData)) {
      return
    }
    ctx.bunnyGuard.propagateTaint?.(childSessionId, leadSessionId, `hive:${roomName}:${seatId}`)
    const existing = cachedChildTaint.get(childSessionId)
    const taintSources = [...new Set([
      ...(existing?.taintSources ?? []),
      ...taint.untrustedSources,
      ...taint.privateSources,
    ])]
    cachedChildTaint.set(childSessionId, { tainted: true, taintSources })
  }

  const incrementBlockingWait = (leadSessionId: string): void => {
    blockingWaitLeads.set(leadSessionId, (blockingWaitLeads.get(leadSessionId) ?? 0) + 1)
  }

  const decrementBlockingWait = (leadSessionId: string): void => {
    const next = (blockingWaitLeads.get(leadSessionId) ?? 0) - 1
    if (next <= 0) {
      blockingWaitLeads.delete(leadSessionId)
    } else {
      blockingWaitLeads.set(leadSessionId, next)
    }
  }

  /** Logical `roomId -> path-safe storageKey` index so lookups/mutations never pass unsafe keys to `roomsTable`. */
  const storageKeyByRoomId = new Map<string, string>()
  /** Monotonic modification sequence per `roomId` for deterministic FIFO tie-breaking during same-ms GC. */
  const roomSeqByRoomId = new Map<string, number>()
  let nextRoomSeq = 0
  let pruneChain: Promise<number> = Promise.resolve(0)

  const getCfg = (): ResolvedConfig => readConfig(config)

  // Hydrate indexes from persisted rooms (supports resume/restart) and recover crashed orphans.
  const startupNow = Date.now()
  const orphanedRoomsToPersist: Array<{ readonly storageKey: string; readonly room: HiveRoomRecord }> = []
  for (const [storageKey, rawRoom] of roomsTable.entries()) {
    const safeKey = isSafeRoomKey(storageKey) ? storageKey : toRoomStorageKey(rawRoom.roomId)
    if (isSafeRoomKey(storageKey)) {
      storageKeyByRoomId.set(rawRoom.roomId, storageKey)
    }
    roomSeqByRoomId.set(rawRoom.roomId, ++nextRoomSeq)

    const hasOrphanSeat = rawRoom.seats.some(seat => seat.status === 'running' || seat.status === 'pending')
    const hasOrphanTicket = rawRoom.pendingApprovals.some(ticket => ticket.status === 'pending')
    const room: HiveRoomRecord = (hasOrphanSeat || hasOrphanTicket)
      ? {
          ...rawRoom,
          seats: rawRoom.seats.map(seat => (
            seat.status === 'running' || seat.status === 'pending'
              ? {
                  ...seat,
                  status: 'error' as const,
                  stopReason: seat.stopReason ?? 'error',
                  diagnostic: 'Process restarted',
                }
              : seat
          )),
          pendingApprovals: rawRoom.pendingApprovals.map(ticket => (
            ticket.status === 'pending'
              ? {
                  ...ticket,
                  status: 'cancelled' as const,
                  resolvedAt: startupNow,
                  resolutionReason: 'Process restarted',
                }
              : ticket
          )),
          updatedAt: startupNow,
        }
      : rawRoom

    if (hasOrphanSeat || hasOrphanTicket) {
      orphanedRoomsToPersist.push({ storageKey: safeKey, room })
    }

    for (const seat of room.seats) {
      seatBySessionId.set(seat.childSessionId, {
        roomId: room.roomId,
        roomName: room.roomName,
        leadSessionId: room.leadSessionId,
        mode: room.mode,
        seat,
      })
    }
    for (const ticket of room.pendingApprovals) {
      ticketRoomIndex.set(ticket.ticketId, room.roomId)
    }
  }

  const getRoomStorageKeyForLookup = (roomId: string): string | undefined => {
    if (typeof roomId !== 'string' || roomId.length === 0) return undefined
    const indexed = storageKeyByRoomId.get(roomId)
    if (indexed !== undefined && isSafeRoomKey(indexed)) return indexed
    const candidate = toRoomStorageKey(roomId)
    return isSafeRoomKey(candidate) ? candidate : undefined
  }

  const readRoomByLogicalId = (roomId: string): HiveRoomRecord | undefined => {
    const storageKey = getRoomStorageKeyForLookup(roomId)
    if (storageKey === undefined) return undefined
    const record = roomsTable.get(storageKey)
    if (record !== undefined && record.roomId === roomId) {
      storageKeyByRoomId.set(roomId, storageKey)
      return record
    }
    for (const [rawKey, room] of roomsTable.entries()) {
      if (room.roomId === roomId) {
        if (isSafeRoomKey(rawKey)) {
          storageKeyByRoomId.set(roomId, rawKey)
        }
        return room
      }
    }
    return undefined
  }

  const putRoomRecord = async (roomRecord: HiveRoomRecord): Promise<void> => {
    const storageKey = storageKeyByRoomId.get(roomRecord.roomId) ?? toRoomStorageKey(roomRecord.roomId)
    storageKeyByRoomId.set(roomRecord.roomId, storageKey)
    roomSeqByRoomId.set(roomRecord.roomId, ++nextRoomSeq)
    await roomsTable.put(storageKey, roomRecord)
  }

  const updateRoomRecord = async (
    roomId: string,
    updater: (current: HiveRoomRecord) => HiveRoomRecord,
  ): Promise<void> => {
    if (closed) return
    if (!storageKeyByRoomId.has(roomId)) {
      readRoomByLogicalId(roomId)
    }
    const storageKey = getRoomStorageKeyForLookup(roomId)
    if (storageKey === undefined || roomsTable.get(storageKey) === undefined) return
    roomSeqByRoomId.set(roomId, ++nextRoomSeq)
    await roomsTable.update(storageKey, updater)
  }

  const disposeSessionWritableRoots = (sessionId: string): void => {
    const disposers = writableRootDisposers.get(sessionId)
    if (!disposers) return
    writableRootDisposers.delete(sessionId)
    for (const dispose of disposers) {
      try {
        dispose()
      } catch (err) {
        logger.debug('bunny-hive: writable root disposer failed for session %s: %s', sessionId, String(err))
      }
    }
  }

  const isRoomEligibleForGc = (
    room: HiveRoomRecord,
    livePendingRoomIds: ReadonlySet<string>,
  ): boolean => {
    if (livePendingRoomIds.has(room.roomId)) return false
    if (room.seats.some(seat => seat.status === 'pending' || seat.status === 'running')) {
      return false
    }
    if (room.pendingApprovals.some(ticket => ticket.status === 'pending')) {
      return false
    }
    return true
  }

  const pruneCompletedRoomsInternal = async (): Promise<number> => {
    if (closed) return 0
    const maxRetained = getCfg().maxRetainedRooms
    if (maxRetained <= 0) return 0
    const totalRooms = roomsTable.size
    if (totalRooms <= maxRetained) return 0

    const livePendingRoomIds = new Set<string>()
    for (const entry of pendingApprovals.values()) {
      livePendingRoomIds.add(entry.ticket.roomId)
    }

    const eligible: Array<{
      readonly storageKey: string
      readonly room: HiveRoomRecord
      readonly seq: number
    }> = []

    for (const [storageKey, room] of roomsTable.entries()) {
      if (!isSafeRoomKey(storageKey)) continue
      if (!isRoomEligibleForGc(room, livePendingRoomIds)) continue
      eligible.push({
        storageKey,
        room,
        seq: roomSeqByRoomId.get(room.roomId) ?? 0,
      })
    }

    if (eligible.length === 0) return 0

    eligible.sort((a, b) =>
      a.room.updatedAt - b.room.updatedAt
      || a.room.createdAt - b.room.createdAt
      || a.seq - b.seq
      || a.room.roomId.localeCompare(b.room.roomId),
    )

    const excessCount = totalRooms - maxRetained
    const victims = eligible.slice(0, excessCount)
    if (victims.length === 0) return 0

    const victimStorageKeys = victims.map(v => v.storageKey)
    const deletedCount = await roomsTable.deleteMany(victimStorageKeys)

    for (const { storageKey, room } of victims) {
      if (!closed && roomsTable.get(storageKey) !== undefined) continue
      if (storageKeyByRoomId.get(room.roomId) === storageKey) {
        storageKeyByRoomId.delete(room.roomId)
      }
      roomSeqByRoomId.delete(room.roomId)
      for (const seat of room.seats) {
        const currentBinding = seatBySessionId.get(seat.childSessionId)
        if (!currentBinding || currentBinding.roomId === room.roomId) {
          if (currentBinding) {
            seatBySessionId.delete(seat.childSessionId)
          }
          cachedChildTaint.delete(seat.childSessionId)
          disposeSessionWritableRoots(seat.childSessionId)
        }
      }
      for (const ticket of room.pendingApprovals) {
        if (ticketRoomIndex.get(ticket.ticketId) === room.roomId) {
          ticketRoomIndex.delete(ticket.ticketId)
        }
      }
      for (const [ticketId, mappedRoomId] of [...ticketRoomIndex.entries()]) {
        if (mappedRoomId === room.roomId) {
          ticketRoomIndex.delete(ticketId)
        }
      }
    }

    return deletedCount
  }

  const pruneCompletedRooms = (): Promise<number> => {
    const next = pruneChain.then(
      () => pruneCompletedRoomsInternal(),
      () => pruneCompletedRoomsInternal(),
    )
    pruneChain = next.then(() => 0, () => 0)
    return next
  }

  const maybePruneCompletedRooms = async (): Promise<number> => {
    if (closed) return 0
    const maxRetained = getCfg().maxRetainedRooms
    if (maxRetained <= 0 || roomsTable.size <= maxRetained) return 0
    try {
      return await pruneCompletedRooms()
    } catch (err) {
      logger.warn('bunny-hive: room auto-GC failed: %s', String(err))
      return 0
    }
  }

  for (const { storageKey, room } of orphanedRoomsToPersist) {
    await roomsTable.put(storageKey, room)
  }
  await maybePruneCompletedRooms()

  ctx.effect(() => () => {
    closed = true
    cachedChildTaint.clear()
    storageKeyByRoomId.clear()
    roomSeqByRoomId.clear()
    for (const [ticketId, entry] of [...pendingApprovals.entries()]) {
      pendingApprovals.delete(ticketId)
      entry.cleanup()
      entry.resolve({
        approved: false,
        status: 'cancelled',
        reason: 'Hive plugin disposed while awaiting child seat approval',
      })
    }
    for (const sessionId of [...writableRootDisposers.keys()]) {
      disposeSessionWritableRoots(sessionId)
    }
    return domain.close()
  }, 'bunny-hive:lifecycle')

  // -------------------------------------------------------------------------
  // Seat Lookup & Runtime Permission Binding
  // -------------------------------------------------------------------------

  const findSeatBinding = (sessionId: string): SeatBinding | undefined => {
    const cached = seatBySessionId.get(sessionId)
    if (cached !== undefined) return cached
    for (const [, room] of roomsTable.entries()) {
      const seat = room.seats.find(s => s.childSessionId === sessionId)
      if (seat !== undefined) {
        const binding: SeatBinding = {
          roomId: room.roomId,
          roomName: room.roomName,
          leadSessionId: room.leadSessionId,
          mode: room.mode,
          seat,
        }
        seatBySessionId.set(sessionId, binding)
        return binding
      }
    }
    return undefined
  }

  const registerSeatWritableRoots = (session: SessionLike, binding: SeatBinding): void => {
    if (binding.mode !== 'split-work') return
    if (binding.seat.writeScopes.length === 0) return
    if (rootedSessions.has(session)) return
    rootedSessions.add(session)

    const disposers: Array<() => void> = []
    for (const root of binding.seat.writeScopes) {
      if (!path.isAbsolute(root) || root.includes('\0')) continue
      try {
        const dispose = ctx.sandboxPolicy.registerWritableRoot(session, root)
        disposers.push(dispose)
      } catch (err) {
        logger.warn(
          'bunny-hive: failed to register writable root %s for seat %s (%s): %s',
          root,
          binding.seat.seatId,
          session.id,
          String(err),
        )
      }
    }
    if (disposers.length > 0) {
      const existing = writableRootDisposers.get(session.id) ?? []
      writableRootDisposers.set(session.id, [...existing, ...disposers])
    }
  }

  const getRestrictableToolNames = (agent: AgentLike): Set<string> => {
    const known = new Set<string>()
    try {
      for (const def of ctx.tools.getAll()) known.add(def.name)
    } catch { /* ignore */ }
    try {
      for (const def of ctx.tools.getAll(agent)) known.add(def.name)
    } catch { /* ignore */ }
    known.delete('run_code')
    return known
  }

  const applySeatToolRestriction = (agent: AgentLike, binding: SeatBinding): void => {
    if (restrictedSessions.has(agent.session)) return
    const scopedTools = agent.ctx?.tools
    if (!scopedTools || typeof scopedTools.restrict !== 'function') return
    restrictedSessions.add(agent.session)

    try {
      const restrictable = getRestrictableToolNames(agent)
      const blockShellForScopedSeat = binding.mode === 'split-work'
        && binding.seat.writeScopes.length > 0
        && binding.seat.allowUnsandboxedShell !== true

      if (binding.mode === 'think-independently') {
        const allow = binding.seat.allowedTools ?? sanitizeIndependentThinkAllowlist(
          getCfg().independentThinkToolAllowlist,
          ctx.bunnyGuard,
        )
        const effectiveAllow = allow.filter(toolName => toolName !== 'run_code' && restrictable.has(toolName))
        scopedTools.restrict({ allow: effectiveAllow })
      } else if (binding.seat.allowedTools !== undefined) {
        const allow = sanitizeSplitWorkAllowlist(binding.seat.allowedTools, ctx.bunnyGuard)
          .filter(toolName => !(blockShellForScopedSeat && isShellExecutionTool(toolName)))
        const effectiveAllow = allow.filter(toolName => toolName !== 'run_code' && restrictable.has(toolName))
        scopedTools.restrict({ allow: effectiveAllow })
      } else {
        const denyList = blockShellForScopedSeat
          ? [...BUILTIN_DELEGATION_TOOLS, ...SHELL_EXECUTION_TOOLS]
          : [...BUILTIN_DELEGATION_TOOLS]
        const effectiveDeny = [...new Set(denyList)].filter(toolName => toolName !== 'run_code')
        scopedTools.restrict({ deny: effectiveDeny })
      }
    } catch (err) {
      logger.warn(
        'bunny-hive: failed to restrict tools on seat %s (%s): %s',
        binding.seat.seatId,
        agent.session.id,
        String(err),
      )
    }
  }

  // Monotonic `tools.guard` backstop enforcing per-seat tool allowlists even for tools registered after seat creation.
  const disposeSeatToolGuard = ctx.tools.guard((exec) => {
    const sessionId = exec.agent?.session?.id
    if (!sessionId) return undefined
    const binding = findSeatBinding(sessionId)
    if (!binding) return undefined

    if (binding.mode === 'think-independently') {
      const allowed = binding.seat.allowedTools ?? sanitizeIndependentThinkAllowlist(
        getCfg().independentThinkToolAllowlist,
        ctx.bunnyGuard,
      )
      if (!allowed.includes(exec.name)) {
        return {
          reason: `Hive think-independently seat "${binding.seat.seatId}" in room "${binding.roomId}" is not allowed to invoke tool "${exec.name}" (allowed: [${allowed.join(', ')}]).`,
          info: {
            name: 'BunnyHiveError',
            code: 'BUNNY_SEAT_TOOL_DENIED',
          },
        }
      }
      return undefined
    }

    if (binding.seat.allowedTools !== undefined && !binding.seat.allowedTools.includes(exec.name)) {
      return {
        reason: `Hive split-work seat "${binding.seat.seatId}" in room "${binding.roomId}" is not allowed to invoke tool "${exec.name}" (allowed: [${binding.seat.allowedTools.join(', ')}]).`,
        info: {
          name: 'BunnyHiveError',
          code: 'BUNNY_SEAT_TOOL_DENIED',
        },
      }
    }
    return undefined
  })
  ctx.effect(() => disposeSeatToolGuard, 'bunny-hive:seat-tool-guard')

  const bindSeatToAgent = (agent: AgentLike, binding: SeatBinding): void => {
    applySeatToolRestriction(agent, binding)
    registerSeatWritableRoots(agent.session, binding)
  }

  // Bind permissions as soon as the child agent is created (before its very first step).
  ctx.on('agent/created', (payload: { agent?: AgentLike } | AgentLike) => {
    const agent = payload && 'agent' in payload && payload.agent ? payload.agent : (payload as AgentLike | undefined)
    if (!agent?.session?.id) return
    const binding = findSeatBinding(agent.session.id)
    if (binding === undefined) return
    bindSeatToAgent(agent, binding)
  })

  // Also observe `subagent/start` for backends that bind after agent creation or omit agent/created.
  ctx.on('subagent/start', (info: SubagentRunInfoLike) => {
    if (!info?.id) return
    const binding = findSeatBinding(info.id)
    if (binding === undefined) return
    const agent = ctx.get<AgentRegistryLike>('agents')?.get(info.id)
    if (agent) {
      bindSeatToAgent(agent, binding)
      return
    }
    const session = ctx.sessions.get(info.id)
    if (session) {
      registerSeatWritableRoots(session, binding)
    }
  })

  // Re-bind runtime sandbox writable roots on session resume (`session/created`).
  ctx.on('session/created', (payload: SessionLike | { session?: SessionLike }) => {
    const session = payload && 'session' in payload && payload.session
      ? payload.session
      : (payload as SessionLike | undefined)
    if (!session?.id) return
    const binding = findSeatBinding(session.id)
    if (binding === undefined) return
    registerSeatWritableRoots(session, binding)
  })

  // Capture and propagate child seat taint BEFORE bunnyGuard clears it on disposal (real DSH 0.4
  // SubagentManager disposes child handles before resolving `activation.result`), then clean up roots.
  ctx.on('agent/disposed', (payload: { agent?: AgentLike } | AgentLike) => {
    const agent = payload && 'agent' in payload && payload.agent ? payload.agent : (payload as AgentLike | undefined)
    const id = agent?.session?.id ?? agent?.id
    if (id) {
      const binding = findSeatBinding(id)
      if (binding !== undefined) {
        snapshotAndPropagateChildTaint(id, binding.leadSessionId, binding.roomName, binding.seat.seatId)
      }
      disposeSessionWritableRoots(id)
      leadAgentBySessionId.delete(id)
    }
  }, { prepend: true })

  ctx.on('session/disposed', (payload: SessionLike | { session?: SessionLike }) => {
    const session = payload && 'session' in payload && payload.session
      ? payload.session
      : (payload as SessionLike | undefined)
    if (session?.id) {
      const binding = findSeatBinding(session.id)
      if (binding !== undefined) {
        snapshotAndPropagateChildTaint(session.id, binding.leadSessionId, binding.roomName, binding.seat.seatId)
      }
      disposeSessionWritableRoots(session.id)
      leadAgentBySessionId.delete(session.id)
    }
  }, { prepend: true })

  // -------------------------------------------------------------------------
  // Write-Scope Enforcement Helper (Shared by Pre-Execute & BunnyGuard Hook)
  // -------------------------------------------------------------------------

  const evaluateWriteScopePolicy = (
    exec: Readonly<ToolExecution>,
    binding: SeatBinding,
    cfg: ResolvedConfig,
  ): { readonly reason: string; readonly code: 'BUNNY_SEAT_WRITE_SCOPE_DENIED' } | undefined => {
    if (!cfg.enforceSeatWriteScope) return undefined

    if (binding.mode === 'think-independently') {
      if (isFileModifyingTool(exec.name) || isShellExecutionTool(exec.name)) {
        return {
          reason: `Hive think-independently seat "${binding.seat.seatId}" in room "${binding.roomId}" is strictly read-only and cannot invoke tool "${exec.name}".`,
          code: 'BUNNY_SEAT_WRITE_SCOPE_DENIED',
        }
      }
      return undefined
    }

    // Hard-deny shell execution tools on write-scoped split-work seats unless allow_unsandboxed_shell is explicitly granted.
    if (
      binding.seat.writeScopes.length > 0
      && binding.seat.allowUnsandboxedShell !== true
      && isShellExecutionTool(exec.name)
    ) {
      return {
        reason: `Hive split-work seat "${binding.seat.seatId}" in room "${binding.roomId}" has write_scopes [${binding.seat.writeScopes.join(', ')}] and cannot invoke shell tool "${exec.name}" unless allow_unsandboxed_shell is explicitly enabled.`,
        code: 'BUNNY_SEAT_WRITE_SCOPE_DENIED',
      }
    }

    if (!isFileModifyingTool(exec.name)) return undefined

    if (binding.seat.writeScopes.length === 0) {
      const room = readRoomByLogicalId(binding.roomId)
      const siblingScopes = room
        ? room.seats
            .filter(s => s.seatId !== binding.seat.seatId && s.writeScopes.length > 0)
            .flatMap(s => s.writeScopes.map(scope => resolveRealPathWithFallback(scope)))
        : []
      if (siblingScopes.length === 0) {
        return undefined
      }
      const baseCwd = safeResolveCwd(exec.agent, ctx)
      const rawTargets = extractTargetPaths(exec.name, exec.arguments)
      if (rawTargets.length === 0) {
        return {
          reason: `Hive unscoped seat "${binding.seat.seatId}" in room "${binding.roomId}" cannot invoke "${exec.name}" with unresolved target in a room with write-scoped seats.`,
          code: 'BUNNY_SEAT_WRITE_SCOPE_DENIED',
        }
      }
      for (const rawTarget of rawTargets) {
        if (rawTarget.includes('\0')) {
          return {
            reason: `Hive seat "${binding.seat.seatId}" in room "${binding.roomId}" attempted to modify an invalid path containing NUL bytes.`,
            code: 'BUNNY_SEAT_WRITE_SCOPE_DENIED',
          }
        }
        const normalizedTarget = normalizeAbsolutePath(rawTarget, baseCwd)
        const resolvedTarget = resolveRealPathWithFallback(normalizedTarget)
        const overlapsSibling = siblingScopes.some(scope => doPathsOverlap(resolvedTarget, scope))
        if (overlapsSibling) {
          return {
            reason: `Hive unscoped seat "${binding.seat.seatId}" in room "${binding.roomId}" cannot modify "${resolvedTarget}" via "${exec.name}": path overlaps another seat's exclusive write_scopes.`,
            code: 'BUNNY_SEAT_WRITE_SCOPE_DENIED',
          }
        }
      }
      return undefined
    }

    const baseCwd = safeResolveCwd(exec.agent, ctx)
    const rawTargets = extractTargetPaths(exec.name, exec.arguments)
    const resolvedScopes = binding.seat.writeScopes.map(scope => resolveRealPathWithFallback(scope))
    for (const rawTarget of rawTargets) {
      if (rawTarget.includes('\0')) {
        return {
          reason: `Hive seat "${binding.seat.seatId}" in room "${binding.roomId}" attempted to modify an invalid path containing NUL bytes.`,
          code: 'BUNNY_SEAT_WRITE_SCOPE_DENIED',
        }
      }
      const normalizedTarget = normalizeAbsolutePath(rawTarget, baseCwd)
      const resolvedTarget = resolveRealPathWithFallback(normalizedTarget)
      const allowed = resolvedScopes.some(scope => isPathWithinScope(resolvedTarget, scope))
      if (!allowed) {
        return {
          reason: `Hive seat "${binding.seat.seatId}" in room "${binding.roomId}" cannot modify "${resolvedTarget}" via "${exec.name}": path is outside authorized write_scopes [${binding.seat.writeScopes.join(', ')}].`,
          code: 'BUNNY_SEAT_WRITE_SCOPE_DENIED',
        }
      }
    }
    return undefined
  }

  // Register defense-in-depth seat policy hook on `@dsh-bunny/guard`.
  const disposeGuardSeatHook = ctx.bunnyGuard.registerSeatPolicyHook((exec) => {
    const sessionId = exec.agent?.session?.id
    if (!sessionId) return undefined
    const binding = findSeatBinding(sessionId)
    if (!binding) return undefined
    const violation = evaluateWriteScopePolicy(exec, binding, getCfg())
    if (violation) {
      return {
        kind: 'deny',
        reason: violation.reason,
        code: violation.code,
      }
    }
    return undefined
  })
  ctx.effect(() => disposeGuardSeatHook, 'bunny-hive:guard-seat-hook')

  // -------------------------------------------------------------------------
  // Unified Child Approval Relay (Overcoming DSH `approvalPolicy: 'never'`)
  // -------------------------------------------------------------------------

  const persistApprovalTicket = async (roomId: string, ticket: ApprovalTicket): Promise<void> => {
    if (closed) return
    ticketRoomIndex.set(ticket.ticketId, roomId)
    await updateRoomRecord(roomId, (current) => {
      const idx = current.pendingApprovals.findIndex(t => t.ticketId === ticket.ticketId)
      const nextApprovals = idx >= 0
        ? current.pendingApprovals.map((t, i) => (i === idx ? ticket : t))
        : [...current.pendingApprovals, ticket]
      return {
        ...current,
        pendingApprovals: nextApprovals,
        updatedAt: Date.now(),
      }
    })
  }

  const updateTicketStatus = async (
    roomId: string,
    ticketId: string,
    status: Exclude<ApprovalTicketStatus, 'pending'>,
    reason?: string,
  ): Promise<ApprovalTicket | undefined> => {
    if (closed) return undefined
    const resolvedAt = Date.now()
    let updatedTicket: ApprovalTicket | undefined
    await updateRoomRecord(roomId, (current) => {
      const nextApprovals = current.pendingApprovals.map((ticket) => {
        if (ticket.ticketId !== ticketId) return ticket
        updatedTicket = {
          ...ticket,
          status,
          resolvedAt,
          ...(reason === undefined ? {} : { resolutionReason: reason }),
        }
        return updatedTicket
      })
      return {
        ...current,
        pendingApprovals: nextApprovals,
        updatedAt: resolvedAt,
      }
    })
    return updatedTicket
  }

  const notifyLeadAndIm = async (
    ticket: ApprovalTicket,
    binding: SeatBinding,
    cfg: ResolvedConfig,
  ): Promise<void> => {
    const noticeText = buildLeadApprovalSteerText(ticket, binding.roomName)
    logger.info(
      'bunny-hive: child approval ticket %s pending (room=%s seat=%s tool=%s)',
      ticket.ticketId,
      binding.roomId,
      binding.seat.seatId,
      ticket.toolName,
    )

    const leadAgent = ctx.get<AgentRegistryLike>('agents')?.get(binding.leadSessionId)
      ?? leadAgentBySessionId.get(binding.leadSessionId)
    if (leadAgent && typeof leadAgent.steer === 'function') {
      try {
        leadAgent.steer({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: noticeText }],
          source: {
            kind: 'hive-approval-request',
            ticketId: ticket.ticketId,
            roomId: ticket.roomId,
            seatId: ticket.seatId,
            childSessionId: ticket.childSessionId,
          },
        })
      } catch (err) {
        logger.warn('bunny-hive: failed to steer Lead agent %s for ticket %s: %s', binding.leadSessionId, ticket.ticketId, String(err))
      }
    }

    if (cfg.escalateChildApprovalsToIm) {
      const im = ctx.get<ImServiceLike>('im')
      if (im && (typeof im.sendMarkdown === 'function' || typeof im.send === 'function')) {
        try {
          const sendOptions = {
            session: binding.leadSessionId,
            operationId: `hive-approval:${ticket.ticketId}`,
          }
          if (typeof im.sendMarkdown === 'function') {
            await im.sendMarkdown(binding.leadSessionId, noticeText, sendOptions)
          } else {
            await im.send!(binding.leadSessionId, noticeText, sendOptions)
          }
        } catch (err) {
          logger.warn('bunny-hive: IM approval escalation failed for ticket %s: %s', ticket.ticketId, String(err))
        }
      }
    }
  }

  const tryLeadNativeApproval = async (
    ticket: ApprovalTicket,
    exec: Readonly<ToolExecution>,
    binding: SeatBinding,
    timeoutMs: number,
  ): Promise<ApprovalOutcome | undefined> => {
    if ((blockingWaitLeads.get(binding.leadSessionId) ?? 0) <= 0) {
      return undefined
    }

    const leadAgent = ctx.get<AgentRegistryLike>('agents')?.get(binding.leadSessionId)
      ?? leadAgentBySessionId.get(binding.leadSessionId)
    if (!leadAgent) {
      return undefined
    }

    const approval = ctx.get<ApprovalServiceLike>('approval')
    if (!approval || typeof approval.request !== 'function') {
      return undefined
    }

    if (getLeadEffectiveApprovalPolicy(approval, leadAgent.session) === 'never') {
      return undefined
    }

    const reasonSuffix = ticket.requestReason ? ` — ${ticket.requestReason}` : ''
    const enReason = `[Hive Seat "${binding.seat.seatId}" in room "${binding.roomName}"] requests approval to call "${exec.name}" (args: ${ticket.argumentsPreview})${reasonSuffix}`
    const zhReason = `[Hive 子席位 "${binding.seat.seatId}" · 房间 "${binding.roomName}"] 请求审批调用工具 "${exec.name}" (参数: ${ticket.argumentsPreview})${reasonSuffix}`

    const relayAc = new AbortController()
    let timedOut = false
    const onExecAbort = (): void => {
      relayAc.abort()
    }
    exec.signal.addEventListener('abort', onExecAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      relayAc.abort()
    }, timeoutMs)

    let rawOutcome: string | undefined
    let approvalThrew = false

    try {
      const requestPromise = Promise.resolve().then(() =>
        approval.request({
          agent: leadAgent,
          toolName: exec.name,
          callId: exec.callId,
          reason: enReason,
          displayReason: {
            en: enReason,
            zh: zhReason,
          },
          signal: relayAc.signal,
        }),
      )

      rawOutcome = await new Promise<string>((resolve, reject) => {
        const onRelayAbort = (): void => {
          resolve('cancelled')
        }
        if (relayAc.signal.aborted) {
          resolve('cancelled')
          return
        }
        relayAc.signal.addEventListener('abort', onRelayAbort, { once: true })
        requestPromise.then(
          (value) => {
            relayAc.signal.removeEventListener('abort', onRelayAbort)
            resolve(value)
          },
          (err) => {
            relayAc.signal.removeEventListener('abort', onRelayAbort)
            reject(err)
          },
        )
      })
    } catch (err) {
      approvalThrew = true
      logger.warn(
        'bunny-hive: Lead native approval.request failed for ticket %s (falling back to async relay): %s',
        ticket.ticketId,
        String(err),
      )
    } finally {
      clearTimeout(timer)
      exec.signal.removeEventListener('abort', onExecAbort)
    }

    if (timedOut) {
      const reason = `Child approval ticket "${ticket.ticketId}" timed out after ${timeoutMs}ms waiting for Lead human approval.`
      await updateTicketStatus(binding.roomId, ticket.ticketId, 'timed_out', reason).catch(() => undefined)
      return { approved: false, status: 'timed_out', reason }
    }

    if (exec.signal.aborted) {
      const reason = `Child approval ticket "${ticket.ticketId}" cancelled: execution signal aborted.`
      await updateTicketStatus(binding.roomId, ticket.ticketId, 'cancelled', reason).catch(() => undefined)
      return { approved: false, status: 'cancelled', reason }
    }

    if (approvalThrew) {
      return undefined
    }

    if (rawOutcome === 'allowed-once' || rawOutcome === 'allowed-session') {
      const reason = `Approved via Lead native human approval (${rawOutcome}).`
      await updateTicketStatus(binding.roomId, ticket.ticketId, 'approved', reason).catch(() => undefined)
      return { approved: true, status: 'approved', reason }
    }

    if (rawOutcome === 'rejected') {
      const reason = `Denied via Lead native human approval for seat "${binding.seat.seatId}" calling "${exec.name}".`
      await updateTicketStatus(binding.roomId, ticket.ticketId, 'denied', reason).catch(() => undefined)
      return { approved: false, status: 'denied', reason }
    }

    if (rawOutcome === 'cancelled') {
      const reason = `Child approval ticket "${ticket.ticketId}" cancelled in Lead native human approval.`
      await updateTicketStatus(binding.roomId, ticket.ticketId, 'cancelled', reason).catch(() => undefined)
      return { approved: false, status: 'cancelled', reason }
    }

    if (rawOutcome === 'unavailable') {
      logger.debug(
        'bunny-hive: Lead native approval answerer unavailable for ticket %s; falling back to async steer/IM relay',
        ticket.ticketId,
      )
      return undefined
    }

    const reason = `Denied via Lead native human approval (unexpected outcome "${String(rawOutcome)}").`
    await updateTicketStatus(binding.roomId, ticket.ticketId, 'denied', reason).catch(() => undefined)
    return { approved: false, status: 'denied', reason }
  }

  const runUnifiedApprovalRelay = async (
    exec: Readonly<ToolExecution>,
    binding: SeatBinding,
    cfg: ResolvedConfig,
    requestReason?: string,
  ): Promise<ApprovalOutcome> => {
    const ticketId = `hive-apr-${randomUUID().slice(0, 12)}`
    const ticket: ApprovalTicket = {
      ticketId,
      roomId: binding.roomId,
      seatId: binding.seat.seatId,
      childSessionId: binding.seat.childSessionId,
      toolName: exec.name,
      argumentsPreview: truncateArgumentsPreview(exec.arguments),
      status: 'pending',
      createdAt: Date.now(),
      ...(requestReason === undefined ? {} : { requestReason }),
    }

    if (exec.signal.aborted) {
      const abortedTicket: ApprovalTicket = {
        ...ticket,
        status: 'cancelled',
        resolvedAt: Date.now(),
        resolutionReason: 'Execution signal was already aborted before approval relay started',
      }
      await persistApprovalTicket(binding.roomId, abortedTicket).catch(() => undefined)
      return {
        approved: false,
        status: 'cancelled',
        reason: abortedTicket.resolutionReason,
      }
    }

    // Persist pending ticket BEFORE notifying Lead/IM or prompting native Lead approval UI.
    await persistApprovalTicket(binding.roomId, ticket)

    const timeoutMs = cfg.approvalRelayTimeoutMs

    // P0-2: When Lead is synchronously blocked in `wait: true`, escalate directly to Lead's
    // native DSH human approval UI so the call resolves without deadlocking on `leadAgent.steer()`.
    const nativeOutcome = await tryLeadNativeApproval(ticket, exec, binding, timeoutMs)
    if (nativeOutcome !== undefined) {
      return nativeOutcome
    }

    // Fail fast instead of waiting 120s in a guaranteed deadlock when Lead is blocked in `wait: true`,
    // native approval is unavailable or 'never', and IM escalation is disabled.
    if ((blockingWaitLeads.get(binding.leadSessionId) ?? 0) > 0 && !cfg.escalateChildApprovalsToIm) {
      const reason = `Child approval ticket "${ticketId}" failed fast: Lead session "${binding.leadSessionId}" is blocked in wait:true, native Lead approval is unavailable or 'never', and escalateChildApprovalsToIm is false.`
      await updateTicketStatus(binding.roomId, ticketId, 'denied', reason).catch(() => undefined)
      return { approved: false, status: 'denied', reason }
    }

    const outcome = await new Promise<ApprovalOutcome>((resolve) => {
      let settled = false

      const finish = (result: ApprovalOutcome): void => {
        if (settled) return
        settled = true
        pendingApprovals.delete(ticketId)
        cleanup()
        resolve(result)
      }

      const onAbort = (): void => {
        const reason = `Child approval ticket "${ticketId}" cancelled: execution signal aborted.`
        void updateTicketStatus(binding.roomId, ticketId, 'cancelled', reason)
          .catch(() => undefined)
          .finally(() => finish({ approved: false, status: 'cancelled', reason }))
      }

      const onTimeout = (): void => {
        const reason = `Child approval ticket "${ticketId}" timed out after ${timeoutMs}ms waiting for hive_seat_approve.`
        void updateTicketStatus(binding.roomId, ticketId, 'timed_out', reason)
          .catch(() => undefined)
          .finally(() => finish({ approved: false, status: 'timed_out', reason }))
      }

      const timer = setTimeout(onTimeout, timeoutMs)
      exec.signal.addEventListener('abort', onAbort, { once: true })

      const cleanup = (): void => {
        clearTimeout(timer)
        exec.signal.removeEventListener('abort', onAbort)
      }

      pendingApprovals.set(ticketId, {
        ticket,
        resolve: finish,
        cleanup,
      })

      // Fire notifications after registering the deferred so synchronous steer handlers can approve immediately!
      void notifyLeadAndIm(ticket, binding, cfg)
    })

    return outcome
  }

  // Prepend pre-execute listener so Hive write-scope & unified child approval relay run before DSH ask short-circuit.
  ctx.on('tools/pre-execute', async (
    exec: ToolExecution,
    next: () => Promise<PreToolDecision>,
  ): Promise<PreToolDecision> => {
    const sessionId = exec.agent?.session?.id
    if (!sessionId) return next()

    const binding = findSeatBinding(sessionId)
    if (!binding) return next()

    const cfg = getCfg()

    // 1. Hard write-scope enforcement (blocks out-of-scope, symlink escapes, traversal paths, and unsandboxed shell before approval relay).
    const writeViolation = evaluateWriteScopePolicy(exec, binding, cfg)
    if (writeViolation !== undefined) {
      return {
        kind: 'deny',
        reason: writeViolation.reason,
        info: {
          name: 'BunnyHiveError',
          code: writeViolation.code,
        },
      }
    }

    // 2. Explicit approval-required tools (and unsandboxed shell on write-scoped seats) -> suspend via unified approval relay (NEVER return 'ask').
    const requiresUnsandboxedShellApproval = binding.mode === 'split-work'
      && binding.seat.writeScopes.length > 0
      && binding.seat.allowUnsandboxedShell === true
      && isShellExecutionTool(exec.name)

    const requiresSeatApproval = requiresUnsandboxedShellApproval
      || (binding.seat.approvalRequiredTools.length > 0
        && matchesAnyToolPattern(exec.name, binding.seat.approvalRequiredTools))

    if (requiresSeatApproval) {
      const shellApprovalReason = requiresUnsandboxedShellApproval
        ? `Shell tool "${exec.name}" invoked on write-scoped seat "${binding.seat.seatId}" (allow_unsandboxed_shell=true)`
        : undefined
      const outcome = await runUnifiedApprovalRelay(exec, binding, cfg, shellApprovalReason)
      if (!outcome.approved) {
        return {
          kind: 'deny',
          reason: outcome.reason ?? `Hive approval denied for seat "${binding.seat.seatId}" calling "${exec.name}".`,
          info: {
            name: 'BunnyHiveError',
            code: 'BUNNY_SEAT_APPROVAL_DENIED',
          },
        }
      }

      // Delegate to downstream listeners (e.g. bunny-guard MCP rug-pull block / idempotency);
      // if downstream asks for approval, we already obtained explicit allow-once approval.
      const downstream = await next()
      if (downstream.kind === 'ask') {
        return { kind: 'allow' }
      }
      return downstream
    }

    // 3. Downstream ask-interception: if any downstream policy (e.g. guard/steward) returns `{ kind: 'ask' }`
    // for a Hive child seat, convert it to our unified approval relay so DSH's `approvalPolicy: 'never'` never
    // silently rejects it!
    const downstream = await next()
    if (downstream.kind === 'ask') {
      const outcome = await runUnifiedApprovalRelay(exec, binding, cfg, downstream.reason)
      if (!outcome.approved) {
        return {
          kind: 'deny',
          reason: outcome.reason ?? `Hive approval denied for seat "${binding.seat.seatId}" calling "${exec.name}".`,
          info: {
            name: 'BunnyHiveError',
            code: 'BUNNY_SEAT_APPROVAL_DENIED',
          },
        }
      }
      return { kind: 'allow' }
    }

    return downstream
  }, { prepend: true })

  // -------------------------------------------------------------------------
  // Cross-Agent Taint Propagation Helper (P1-2: Can CaMeLs Talk?)
  // -------------------------------------------------------------------------

  const collectAndPropagateChildTaint = (
    childSessionId: string,
    leadSessionId: string,
    roomName: string,
    seatId: string,
  ): { readonly tainted?: true; readonly taintSources?: readonly string[] } => {
    snapshotAndPropagateChildTaint(childSessionId, leadSessionId, roomName, seatId)
    const cached = cachedChildTaint.get(childSessionId)
    if (cached === undefined) {
      return {}
    }
    cachedChildTaint.delete(childSessionId)
    return cached
  }

  // -------------------------------------------------------------------------
  // Optional Agent Teams Task Sync Helper
  // -------------------------------------------------------------------------

  const completeTeamTaskBestEffort = async (
    leadAgent: AgentLike,
    seat: SeatSpec,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (!seat.teamTaskId) return
    const agentTeams = ctx.get<TeamServiceLike>('agentTeams')
    if (!agentTeams || typeof agentTeams.updateTask !== 'function') return
    try {
      await agentTeams.updateTask(
        leadAgent,
        {
          id: seat.teamTaskId,
          taskId: seat.teamTaskId,
          expectedRevision: seat.teamTaskRevision ?? 1,
          status: 'completed',
          action: 'complete',
        },
        signal,
      )
    } catch (err) {
      logger.debug('bunny-hive: optional team task completion skipped for task %s: %s', seat.teamTaskId, String(err))
    }
  }

  const updateSeatInRoom = async (
    roomId: string,
    seatId: string,
    patch: Partial<SeatSpec>,
  ): Promise<SeatSpec | undefined> => {
    if (closed) return undefined
    let updatedSeat: SeatSpec | undefined
    await updateRoomRecord(roomId, (current) => {
      const nextSeats = current.seats.map((s) => {
        if (s.seatId !== seatId) return s
        updatedSeat = { ...s, ...patch }
        return updatedSeat
      })
      return {
        ...current,
        seats: nextSeats,
        updatedAt: Date.now(),
      }
    })
    if (updatedSeat) {
      const prev = seatBySessionId.get(updatedSeat.childSessionId)
      if (prev) {
        seatBySessionId.set(updatedSeat.childSessionId, { ...prev, seat: updatedSeat })
      }
    }
    return updatedSeat
  }

  // -------------------------------------------------------------------------
  // Public `BunnyHiveService` Implementation
  // -------------------------------------------------------------------------

  const service: BunnyHiveService = {
    getRoom(roomId: string): HiveRoomRecord | undefined {
      return readRoomByLogicalId(roomId)
    },

    listRooms(filter?: { readonly leadSessionId?: string; readonly mode?: HiveRoomMode }): HiveRoomRecord[] {
      const out: HiveRoomRecord[] = []
      for (const [, room] of roomsTable.entries()) {
        if (filter?.leadSessionId !== undefined && room.leadSessionId !== filter.leadSessionId) continue
        if (filter?.mode !== undefined && room.mode !== filter.mode) continue
        out.push(room)
      }
      return out.sort((a, b) => a.createdAt - b.createdAt || a.roomId.localeCompare(b.roomId))
    },

    getSeatBySession(sessionId: string): SeatBinding | undefined {
      return findSeatBinding(sessionId)
    },

    listPendingApprovals(roomId?: string): ApprovalTicket[] {
      const tickets: ApprovalTicket[] = []
      if (roomId !== undefined) {
        const room = readRoomByLogicalId(roomId)
        if (!room) return []
        for (const ticket of room.pendingApprovals) {
          if (ticket.status === 'pending') tickets.push(ticket)
        }
        return tickets.sort((a, b) => a.createdAt - b.createdAt)
      }
      for (const [, room] of roomsTable.entries()) {
        for (const ticket of room.pendingApprovals) {
          if (ticket.status === 'pending') tickets.push(ticket)
        }
      }
      return tickets.sort((a, b) => a.createdAt - b.createdAt)
    },

    getApprovalTicket(ticketId: string): ApprovalTicket | undefined {
      const roomId = ticketRoomIndex.get(ticketId)
      if (roomId !== undefined) {
        return readRoomByLogicalId(roomId)?.pendingApprovals.find(t => t.ticketId === ticketId)
      }
      for (const [, room] of roomsTable.entries()) {
        const found = room.pendingApprovals.find(t => t.ticketId === ticketId)
        if (found) {
          ticketRoomIndex.set(ticketId, room.roomId)
          return found
        }
      }
      return undefined
    },

    async resolveApproval(request: SeatApproveRequest): Promise<SeatApproveResponse> {
      const ticketId = request.ticket_id.trim()
      const decision: ApprovalDecision = request.decision
      const nextStatus: 'approved' | 'denied' = decision === 'allow-once' ? 'approved' : 'denied'
      const defaultReason = decision === 'deny'
        ? `Denied via hive_seat_approve for ticket "${ticketId}"`
        : undefined
      const reason = request.reason?.trim() || defaultReason

      const pending = pendingApprovals.get(ticketId)
      if (pending !== undefined) {
        pendingApprovals.delete(ticketId)
        pending.cleanup()
        const updated = await updateTicketStatus(pending.ticket.roomId, ticketId, nextStatus, reason)
        const resolvedAt = updated?.resolvedAt ?? Date.now()
        pending.resolve({
          approved: decision === 'allow-once',
          status: nextStatus,
          ...(reason === undefined ? {} : { reason }),
        })
        return {
          ticketId,
          roomId: pending.ticket.roomId,
          seatId: pending.ticket.seatId,
          childSessionId: pending.ticket.childSessionId,
          toolName: pending.ticket.toolName,
          decision,
          status: nextStatus,
          resolvedAt,
          ...(reason === undefined ? {} : { reason }),
        }
      }

      const existing = service.getApprovalTicket(ticketId)
      if (!existing) {
        throw new Error(`Unknown Hive approval ticket "${ticketId}"`)
      }
      if (existing.status !== 'pending') {
        throw new Error(
          `Hive approval ticket "${ticketId}" is already resolved with status "${existing.status}"`,
        )
      }

      // Persisted pending ticket without live deferred (e.g. after restart): settle persisted state cleanly.
      const updated = await updateTicketStatus(existing.roomId, ticketId, nextStatus, reason)
      await maybePruneCompletedRooms()
      return {
        ticketId,
        roomId: existing.roomId,
        seatId: existing.seatId,
        childSessionId: existing.childSessionId,
        toolName: existing.toolName,
        decision,
        status: nextStatus,
        resolvedAt: updated?.resolvedAt ?? Date.now(),
        ...(reason === undefined ? {} : { reason }),
      }
    },

    async splitWork(
      leadAgent: AgentLike,
      request: SplitWorkRequest,
      signal: AbortSignal,
    ): Promise<SplitWorkResponse> {
      signal.throwIfAborted()
      if (ctx.bunnyGuard.getDelegationDepth(leadAgent) >= 1) {
        throw new Error('hive_split_work can only be invoked by a top-level Lead agent (delegationDepth === 0)')
      }

      const cfg = getCfg()
      const roomName = request.room_name.trim()
      if (roomName.length === 0) {
        throw new Error('hive_split_work requires a non-empty room_name')
      }
      if (request.seats.length === 0) {
        throw new Error('hive_split_work requires at least one seat')
      }
      if (request.seats.length > cfg.maxSeatsPerRoom) {
        throw new Error(
          `hive_split_work requested ${request.seats.length} seats, exceeding maxSeatsPerRoom (${cfg.maxSeatsPerRoom})`,
        )
      }

      const baseCwd = safeResolveCwd(leadAgent, ctx)
      const seenSeatIds = new Set<string>()
      const normalizedInputs = request.seats.map((seat) => {
        const seatId = seat.seat_id.trim()
        if (seatId.length === 0) throw new Error('Each seat requires a non-empty seat_id')
        if (seenSeatIds.has(seatId)) {
          throw new Error(`Duplicate seat_id "${seatId}" in hive_split_work room "${roomName}"`)
        }
        seenSeatIds.add(seatId)

        const writeScopes = [...new Set(
          (seat.write_scopes ?? []).map(p => resolveRealPathWithFallback(normalizeAbsolutePath(p, baseCwd))),
        )]
        const allowUnsandboxedShell = seat.allow_unsandboxed_shell === true
        const blockShell = writeScopes.length > 0 && !allowUnsandboxedShell
        const allowedTools = seat.allowed_tools !== undefined
          ? sanitizeSplitWorkAllowlist(seat.allowed_tools, ctx.bunnyGuard)
            .filter(toolName => !(blockShell && isShellExecutionTool(toolName)))
          : undefined
        const approvalRequiredTools = [...new Set((seat.approval_required_tools ?? []).map(t => t.trim()).filter(Boolean))]

        const provider = normalizeOptionalRouteValue(seat.provider)
        const model = normalizeOptionalRouteValue(seat.model)

        return {
          seatId,
          prompt: seat.prompt,
          ...(provider === undefined ? {} : { provider }),
          ...(model === undefined ? {} : { model }),
          writeScopes,
          allowedTools,
          approvalRequiredTools,
          allowUnsandboxedShell,
        }
      })

      // Disallow mixing write-scoped and unscoped seats in the same multi-seat room so an
      // unscoped seat cannot silently write into another seat's exclusive write_scopes.
      if (normalizedInputs.length > 1) {
        const scopedSeats = normalizedInputs.filter(s => s.writeScopes.length > 0)
        const unscopedSeats = normalizedInputs.filter(s => s.writeScopes.length === 0)
        if (scopedSeats.length > 0 && unscopedSeats.length > 0) {
          const err = new Error(
            `hive_split_work cannot mix write-scoped seats [${scopedSeats.map(s => s.seatId).join(', ')}] with unscoped seats [${unscopedSeats.map(s => s.seatId).join(', ')}] in room "${roomName}"`,
          ) as Error & { code?: string }
          err.code = 'BUNNY_HIVE_WRITE_SCOPE_CONFLICT'
          throw err
        }
      }

      // Reject overlapping write scopes up front before creating tasks or spawning children.
      const conflicts = findOverlappingWriteScopes(normalizedInputs)
      if (conflicts.length > 0) {
        const summary = conflicts
          .map(c => `${c.seatA} (${c.scopeA}) overlaps ${c.seatB} (${c.scopeB})`)
          .join('; ')
        const err = new Error(
          `hive_split_work rejected overlapping write_scopes in room "${roomName}": ${summary}`,
        ) as Error & { code?: string }
        err.code = 'BUNNY_HIVE_WRITE_SCOPE_CONFLICT'
        throw err
      }

      const roomId = `hive-${randomUUID().slice(0, 12)}`
      if (!isSafeRoomKey(roomId)) {
        throw new Error(`Generated roomId "${roomId}" is not path-safe`)
      }
      const roomTag = roomId.slice(-6)
      const now = Date.now()
      leadAgentBySessionId.set(leadAgent.session.id, leadAgent)

      // Optional Agent Teams integration: enable team board and create a tracked task per seat.
      const agentTeams = ctx.get<TeamServiceLike>('agentTeams')
      const teamTasksBySeat = new Map<string, { id: string; revision: number }>()
      if (agentTeams) {
        if (!agentTeams.isEnabled(leadAgent)) {
          await agentTeams.setEnabled(leadAgent, true, signal)
        }
        for (const item of normalizedInputs) {
          const subject = `[${roomName}] ${item.seatId}`.slice(0, 200)
          const description = (item.prompt.trim() || `Execute seat ${item.seatId}`).slice(0, 16_000)
          const relScopes = toWorkspaceRelativeScopes(item.writeScopes, baseCwd)
          const task = await agentTeams.createTask(
            leadAgent,
            {
              subject,
              description,
              ...(relScopes.length > 0 ? { writeScopes: relScopes } : {}),
            },
            signal,
          )
          teamTasksBySeat.set(item.seatId, { id: task.id, revision: task.revision })
        }
      }

      const seats: SeatSpec[] = normalizedInputs.map((item, idx) => {
        const childSessionId = randomUUID()
        const subagentName = sanitizeSubagentName(roomTag, item.seatId, idx)
        const teamTask = teamTasksBySeat.get(item.seatId)
        return {
          seatId: item.seatId,
          childSessionId,
          subagentName,
          prompt: item.prompt,
          ...(item.provider === undefined ? {} : { provider: item.provider }),
          ...(item.model === undefined ? {} : { model: item.model }),
          ...(item.allowedTools === undefined ? {} : { allowedTools: item.allowedTools }),
          writeScopes: item.writeScopes,
          approvalRequiredTools: item.approvalRequiredTools,
          allowUnsandboxedShell: item.allowUnsandboxedShell,
          ...(teamTask === undefined ? {} : { teamTaskId: teamTask.id, teamTaskRevision: teamTask.revision }),
          status: 'running',
        }
      })

      const roomRecord: HiveRoomRecord = {
        roomId,
        roomName,
        leadSessionId: leadAgent.session.id,
        mode: 'split-work',
        seats,
        pendingApprovals: [],
        createdAt: now,
        updatedAt: now,
      }

      // Register in-memory seat bindings and persist room BEFORE spawning subagents so
      // `agent/created` & `tools/pre-execute` immediately enforce seat permissions.
      for (const seat of seats) {
        seatBySessionId.set(seat.childSessionId, {
          roomId,
          roomName,
          leadSessionId: leadAgent.session.id,
          mode: 'split-work',
          seat,
        })
      }
      await putRoomRecord(roomRecord)

      const wait = request.wait !== false
      if (wait) {
        incrementBlockingWait(leadAgent.session.id)
      }

      try {
        const activations: Array<{ seat: SeatSpec; activation?: SubagentActivationLike; spawnError?: string }> =
          await Promise.all(
            seats.map(async (seat) => {
              try {
                const seatAgentOptions = buildSeatAgentOptions(seat.provider, seat.model)
                const activation = await ctx.subagents.startActivation({
                  provider: 'spawn',
                  label: `[${roomName}] ${seat.seatId}`,
                  name: seat.subagentName,
                  childId: seat.childSessionId,
                  prompt: [{
                    type: 'text',
                    text: buildSplitWorkPrompt(
                      roomName,
                      seat.seatId,
                      seat.prompt,
                      seat.writeScopes,
                      seat.allowedTools,
                      seat.approvalRequiredTools,
                      seat.allowUnsandboxedShell === true,
                    ),
                  }],
                  parent: leadAgent,
                  signal,
                  delivery: 'caller',
                  ...(seatAgentOptions === undefined ? {} : { agentOptions: seatAgentOptions }),
                })

                // Re-index if provider allocated a different childId than requested.
                if (activation.childId !== seat.childSessionId) {
                  seatBySessionId.delete(seat.childSessionId)
                  const reboundSeat: SeatSpec = { ...seat, childSessionId: activation.childId }
                  const binding: SeatBinding = {
                    roomId,
                    roomName,
                    leadSessionId: leadAgent.session.id,
                    mode: 'split-work',
                    seat: reboundSeat,
                  }
                  seatBySessionId.set(activation.childId, binding)
                  await updateSeatInRoom(roomId, seat.seatId, { childSessionId: activation.childId })
                  const childAgent = ctx.get<AgentRegistryLike>('agents')?.get(activation.childId)
                  if (childAgent) bindSeatToAgent(childAgent, binding)
                  return { seat: reboundSeat, activation }
                }

                return { seat, activation }
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err)
                await updateSeatInRoom(roomId, seat.seatId, {
                  status: 'error',
                  stopReason: 'error',
                  diagnostic: message,
                }).catch(() => undefined)
                return { seat: { ...seat, status: 'error' as const, stopReason: 'error', diagnostic: message }, spawnError: message }
              }
            }),
          )

        const settlePromises = activations.map(async ({ seat, activation, spawnError }): Promise<SplitWorkSeatResult> => {
          if (!activation) {
            return {
              seatId: seat.seatId,
              childSessionId: seat.childSessionId,
              subagentName: seat.subagentName,
              ...(seat.provider === undefined ? {} : { provider: seat.provider }),
              ...(seat.model === undefined ? {} : { model: seat.model }),
              status: 'error',
              writeScopes: seat.writeScopes,
              ...(seat.allowedTools === undefined ? {} : { allowedTools: seat.allowedTools }),
              ...(seat.allowUnsandboxedShell ? { allowUnsandboxedShell: true } : {}),
              ...(seat.teamTaskId === undefined ? {} : { teamTaskId: seat.teamTaskId }),
              stopReason: 'error',
              ...(spawnError === undefined ? {} : { diagnostic: spawnError }),
            }
          }

          let subResult: SubagentResultLike
          const onAbort = (): void => {
            void Promise.resolve(activation.dispose?.()).catch(() => undefined)
          }
          if (signal.aborted) {
            onAbort()
          } else {
            signal.addEventListener('abort', onAbort, { once: true })
          }
          try {
            subResult = await activation.result
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            subResult = { output: [], stopReason: 'error', diagnostic: message }
          } finally {
            signal.removeEventListener('abort', onAbort)
          }

          const status = mapStopReasonToSeatStatus(subResult.stopReason)
          const outputText = extractOutputText(subResult.output)
          const taintInfo = collectAndPropagateChildTaint(
            seat.childSessionId,
            leadAgent.session.id,
            roomName,
            seat.seatId,
          )

          await updateSeatInRoom(roomId, seat.seatId, {
            status,
            stopReason: subResult.stopReason,
            outputText,
            ...(subResult.diagnostic === undefined ? {} : { diagnostic: subResult.diagnostic }),
            ...(taintInfo.tainted ? { tainted: true, taintSources: taintInfo.taintSources } : {}),
          }).catch(() => undefined)

          if (status === 'completed') {
            await completeTeamTaskBestEffort(leadAgent, seat)
          }

          return {
            seatId: seat.seatId,
            childSessionId: seat.childSessionId,
            subagentName: seat.subagentName,
            ...(seat.provider === undefined ? {} : { provider: seat.provider }),
            ...(seat.model === undefined ? {} : { model: seat.model }),
            status,
            writeScopes: seat.writeScopes,
            ...(seat.allowedTools === undefined ? {} : { allowedTools: seat.allowedTools }),
            ...(seat.allowUnsandboxedShell ? { allowUnsandboxedShell: true } : {}),
            ...(seat.teamTaskId === undefined ? {} : { teamTaskId: seat.teamTaskId }),
            stopReason: subResult.stopReason,
            outputText,
            ...(subResult.diagnostic === undefined ? {} : { diagnostic: subResult.diagnostic }),
            ...(taintInfo.tainted ? { tainted: true, taintSources: taintInfo.taintSources } : {}),
          }
        })

        if (!wait) {
          // Let background settlement update roomsTable and trigger lazy GC without unhandled rejection.
          void Promise.all(settlePromises)
            .then(() => maybePruneCompletedRooms())
            .catch(() => undefined)
          return {
            roomId,
            roomName,
            mode: 'split-work',
            waited: false,
            seats: activations.map(({ seat, spawnError }) => ({
              seatId: seat.seatId,
              childSessionId: seat.childSessionId,
              subagentName: seat.subagentName,
              ...(seat.provider === undefined ? {} : { provider: seat.provider }),
              ...(seat.model === undefined ? {} : { model: seat.model }),
              status: spawnError ? 'error' : 'running',
              writeScopes: seat.writeScopes,
              ...(seat.allowedTools === undefined ? {} : { allowedTools: seat.allowedTools }),
              ...(seat.allowUnsandboxedShell ? { allowUnsandboxedShell: true } : {}),
              ...(seat.teamTaskId === undefined ? {} : { teamTaskId: seat.teamTaskId }),
              ...(spawnError === undefined ? {} : { stopReason: 'error', diagnostic: spawnError }),
            })),
          }
        }

        const settledSeats = await Promise.all(settlePromises)
        await maybePruneCompletedRooms()
        return {
          roomId,
          roomName,
          mode: 'split-work',
          waited: true,
          seats: settledSeats,
        }
      } finally {
        if (wait) {
          decrementBlockingWait(leadAgent.session.id)
        }
      }
    },

    async thinkIndependently(
      leadAgent: AgentLike,
      request: ThinkIndependentlyRequest,
      signal: AbortSignal,
    ): Promise<ThinkIndependentlyResponse> {
      signal.throwIfAborted()
      if (ctx.bunnyGuard.getDelegationDepth(leadAgent) >= 1) {
        throw new Error('hive_think_independently can only be invoked by a top-level Lead agent (delegationDepth === 0)')
      }

      const cfg = getCfg()
      const roomName = request.room_name.trim()
      const topic = request.topic.trim()
      if (roomName.length === 0) {
        throw new Error('hive_think_independently requires a non-empty room_name')
      }
      if (topic.length === 0) {
        throw new Error('hive_think_independently requires a non-empty topic')
      }
      if (request.perspectives.length === 0) {
        throw new Error('hive_think_independently requires at least one perspective')
      }
      if (request.perspectives.length > cfg.maxSeatsPerRoom) {
        throw new Error(
          `hive_think_independently requested ${request.perspectives.length} perspectives, exceeding maxSeatsPerRoom (${cfg.maxSeatsPerRoom})`,
        )
      }

      const seenSeatIds = new Set<string>()
      for (const p of request.perspectives) {
        const seatId = p.seat_id.trim()
        if (seatId.length === 0) throw new Error('Each perspective requires a non-empty seat_id')
        if (seenSeatIds.has(seatId)) {
          throw new Error(`Duplicate seat_id "${seatId}" in hive_think_independently room "${roomName}"`)
        }
        seenSeatIds.add(seatId)
      }

      // Strictly cap tools to read-only independentThinkToolAllowlist (stripping writes/messaging/delegation).
      const safeToolAllowlist = sanitizeIndependentThinkAllowlist(
        cfg.independentThinkToolAllowlist,
        ctx.bunnyGuard,
      )

      const roomId = `hive-${randomUUID().slice(0, 12)}`
      if (!isSafeRoomKey(roomId)) {
        throw new Error(`Generated roomId "${roomId}" is not path-safe`)
      }
      const roomTag = roomId.slice(-6)
      const now = Date.now()
      leadAgentBySessionId.set(leadAgent.session.id, leadAgent)

      const seats: SeatSpec[] = request.perspectives.map((p, idx) => {
        const seatId = p.seat_id.trim()
        const angle = p.angle.trim()
        const provider = normalizeOptionalRouteValue(p.provider)
        const model = normalizeOptionalRouteValue(p.model)
        const childSessionId = randomUUID()
        const subagentName = sanitizeSubagentName(roomTag, seatId, idx)
        const promptText = buildThinkIndependentlyPrompt(roomName, topic, seatId, angle, p.prompt)
        return {
          seatId,
          childSessionId,
          subagentName,
          prompt: promptText,
          angle,
          ...(provider === undefined ? {} : { provider }),
          ...(model === undefined ? {} : { model }),
          allowedTools: safeToolAllowlist,
          writeScopes: [],
          approvalRequiredTools: [],
          allowUnsandboxedShell: false,
          status: 'running',
        }
      })

      const roomRecord: HiveRoomRecord = {
        roomId,
        roomName,
        leadSessionId: leadAgent.session.id,
        mode: 'think-independently',
        topic,
        seats,
        pendingApprovals: [],
        createdAt: now,
        updatedAt: now,
      }

      for (const seat of seats) {
        seatBySessionId.set(seat.childSessionId, {
          roomId,
          roomName,
          leadSessionId: leadAgent.session.id,
          mode: 'think-independently',
          seat,
        })
      }
      await putRoomRecord(roomRecord)

      const wait = request.wait !== false
      if (wait) {
        incrementBlockingWait(leadAgent.session.id)
      }

      try {
        const activations = await Promise.all(
          seats.map(async (seat) => {
            try {
              const seatAgentOptions = buildSeatAgentOptions(seat.provider, seat.model)
              const activation = await ctx.subagents.startActivation({
                provider: 'spawn',
                label: `[${roomName}] ${seat.seatId}`,
                name: seat.subagentName,
                childId: seat.childSessionId,
                prompt: [{ type: 'text', text: seat.prompt }],
                parent: leadAgent,
                signal,
                delivery: 'caller',
                ...(seatAgentOptions === undefined ? {} : { agentOptions: seatAgentOptions }),
              })

              if (activation.childId !== seat.childSessionId) {
                seatBySessionId.delete(seat.childSessionId)
                const reboundSeat: SeatSpec = { ...seat, childSessionId: activation.childId }
                const binding: SeatBinding = {
                  roomId,
                  roomName,
                  leadSessionId: leadAgent.session.id,
                  mode: 'think-independently',
                  seat: reboundSeat,
                }
                seatBySessionId.set(activation.childId, binding)
                await updateSeatInRoom(roomId, seat.seatId, { childSessionId: activation.childId })
                const childAgent = ctx.get<AgentRegistryLike>('agents')?.get(activation.childId)
                if (childAgent) bindSeatToAgent(childAgent, binding)
                return { seat: reboundSeat, activation }
              }

              return { seat, activation }
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err)
              await updateSeatInRoom(roomId, seat.seatId, {
                status: 'error',
                stopReason: 'error',
                diagnostic: message,
              }).catch(() => undefined)
              return { seat: { ...seat, status: 'error' as const, stopReason: 'error', diagnostic: message }, spawnError: message }
            }
          }),
        )

        const settlePromises = activations.map(async ({ seat, activation, spawnError }): Promise<ThinkPerspectiveResult> => {
          if (!activation) {
            return {
              seatId: seat.seatId,
              angle: seat.angle ?? '',
              childSessionId: seat.childSessionId,
              subagentName: seat.subagentName,
              ...(seat.provider === undefined ? {} : { provider: seat.provider }),
              ...(seat.model === undefined ? {} : { model: seat.model }),
              status: 'error',
              stopReason: 'error',
              ...(spawnError === undefined ? {} : { diagnostic: spawnError }),
            }
          }

          let subResult: SubagentResultLike
          const onAbort = (): void => {
            void Promise.resolve(activation.dispose?.()).catch(() => undefined)
          }
          if (signal.aborted) {
            onAbort()
          } else {
            signal.addEventListener('abort', onAbort, { once: true })
          }
          try {
            subResult = await activation.result
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            subResult = { output: [], stopReason: 'error', diagnostic: message }
          } finally {
            signal.removeEventListener('abort', onAbort)
          }

          const status = mapStopReasonToSeatStatus(subResult.stopReason)
          const conclusion = extractOutputText(subResult.output)
          const structured = parseThinkStructuredOutput(conclusion)
          const taintInfo = collectAndPropagateChildTaint(
            seat.childSessionId,
            leadAgent.session.id,
            roomName,
            seat.seatId,
          )

          await updateSeatInRoom(roomId, seat.seatId, {
            status,
            stopReason: subResult.stopReason,
            outputText: conclusion,
            ...(subResult.diagnostic === undefined ? {} : { diagnostic: subResult.diagnostic }),
            ...(taintInfo.tainted ? { tainted: true, taintSources: taintInfo.taintSources } : {}),
          }).catch(() => undefined)

          return {
            seatId: seat.seatId,
            angle: seat.angle ?? '',
            childSessionId: seat.childSessionId,
            subagentName: seat.subagentName,
            ...(seat.provider === undefined ? {} : { provider: seat.provider }),
            ...(seat.model === undefined ? {} : { model: seat.model }),
            status,
            stopReason: subResult.stopReason,
            conclusion,
            ...(structured === undefined ? {} : { structured }),
            ...(subResult.diagnostic === undefined ? {} : { diagnostic: subResult.diagnostic }),
            ...(taintInfo.tainted ? { tainted: true, taintSources: taintInfo.taintSources } : {}),
          }
        })

        if (!wait) {
          void Promise.all(settlePromises)
            .then(() => maybePruneCompletedRooms())
            .catch(() => undefined)
          const perspectives: ThinkPerspectiveResult[] = activations.map(({ seat, spawnError }) => ({
            seatId: seat.seatId,
            angle: seat.angle ?? '',
            childSessionId: seat.childSessionId,
            subagentName: seat.subagentName,
            ...(seat.provider === undefined ? {} : { provider: seat.provider }),
            ...(seat.model === undefined ? {} : { model: seat.model }),
            status: spawnError ? 'error' : 'running',
            ...(spawnError === undefined ? {} : { stopReason: 'error', diagnostic: spawnError }),
          }))
          const synthesisMeta: ThinkSynthesisMeta = {
            totalSeats: perspectives.length,
            completedSeats: 0,
            taintedSeats: 0,
            distinctModels: collectDistinctModels(perspectives),
          }
          const synthesisMatrix = buildThinkSynthesisMatrix(perspectives)
          return {
            roomId,
            roomName,
            topic,
            mode: 'think-independently',
            waited: false,
            toolAllowlist: safeToolAllowlist,
            perspectives,
            synthesisMeta,
            synthesisMatrix,
          }
        }

        const settled = await Promise.all(settlePromises)
        await maybePruneCompletedRooms()
        const synthesisMeta: ThinkSynthesisMeta = {
          totalSeats: settled.length,
          completedSeats: settled.filter(p => p.status === 'completed').length,
          taintedSeats: settled.filter(p => p.tainted === true).length,
          distinctModels: collectDistinctModels(settled),
        }
        const synthesisMatrix = buildThinkSynthesisMatrix(settled)
        return {
          roomId,
          roomName,
          topic,
          mode: 'think-independently',
          waited: true,
          toolAllowlist: safeToolAllowlist,
          perspectives: settled,
          synthesisMeta,
          synthesisMatrix,
        }
      } finally {
        if (wait) {
          decrementBlockingWait(leadAgent.session.id)
        }
      }
    },

    pruneRooms(): Promise<number> {
      return pruneCompletedRooms()
    },
  }

  // Register tools on `ctx.tools` (auto-disposed via `ctx.effect`).
  const toolDisposers = [
    ctx.tools.register(createHiveSplitWorkTool(service)),
    ctx.tools.register(createHiveThinkIndependentlyTool(service)),
    ctx.tools.register(createHiveSeatApproveTool(service)),
    ctx.tools.register(createHiveRoomStatusTool(service)),
  ]
  ctx.effect(() => () => {
    for (const dispose of toolDisposers) dispose()
  }, 'bunny-hive:tools')

  // Provide `bunnyHive` Cordis service using Cordis 4.2 2-arg signature.
  ctx.provide('bunnyHive', service)
}

export {
  ConfigSchema,
  DEFAULT_APPROVAL_RELAY_TIMEOUT_MS,
  DEFAULT_INDEPENDENT_THINK_TOOL_ALLOWLIST,
  DEFAULT_MAX_RETAINED_ROOMS,
  DEFAULT_MAX_SEATS_PER_ROOM,
  readConfig,
  type RawConfig,
} from './config.js'
export {
  approvalTicketSchema,
  bunnyHiveDomainSpec,
  hiveRoomRecordSchema,
  seatSpecSchema,
  type BunnyHiveDomain,
} from './domain.js'
export {
  BUILTIN_DELEGATION_TOOLS,
  SHELL_EXECUTION_TOOLS,
  doPathsOverlap,
  extractOutputText,
  extractTargetPaths,
  findOverlappingWriteScopes,
  isFileModifyingTool,
  isPathWithinScope,
  isShellExecutionTool,
  matchesAnyToolPattern,
  matchesToolPattern,
  normalizeAbsolutePath,
  parseThinkStructuredOutput,
  resolveRealPathWithFallback,
  sanitizeIndependentThinkAllowlist,
  sanitizeSplitWorkAllowlist,
  sanitizeSubagentName,
  toWorkspaceRelativeScopes,
  truncateArgumentsPreview,
  type WriteScopeConflict,
} from './scope-utils.js'
export {
  buildThinkSynthesisMatrix,
  collectDistinctModels,
  formatSeatModelId,
  isHighConfidence,
  normalizeStanceKey,
} from './synthesis.js'
export {
  createHiveRoomStatusTool,
  createHiveSeatApproveTool,
  createHiveSplitWorkTool,
  createHiveThinkIndependentlyTool,
} from './tools.js'
export type * from './types.js'
