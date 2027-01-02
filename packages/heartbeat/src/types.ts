/**
 * Public TypeScript contracts and structural DSH 0.4.0-alpha.1 types for
 * `@dsh-bunny/heartbeat`.
 *
 * Kept self-contained (without runtime or type imports from unpublished
 * `@deepseek-ai/dsh-*` or dev-only `@dsh-bunny/test-utils`) so real DSH
 * 0.4.0-alpha.1 hosts and downstream plugins consume clean `.d.ts` declarations.
 *
 * @module @dsh-bunny/heartbeat/types
 */

import type { Volatile } from '@deepseek-ai/cordis'
import type { ZodType } from 'zod'

// ---------------------------------------------------------------------------
// Structural DSH 0.4.0-alpha.1 Host Contracts
// ---------------------------------------------------------------------------

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | JsonArray
export type JsonObject = { [key: string]: JsonValue }
export type JsonArray = JsonValue[]

export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

export type ContentBlock =
  | TextBlock
  | { readonly type: string; readonly [key: string]: unknown }

export interface SessionHeaderLike {
  readonly id: string
  readonly cwd?: string
  readonly [key: string]: unknown
}

export interface SessionLike {
  readonly id: string
  readonly header?: SessionHeaderLike
}

export interface AgentLike {
  readonly id: string
  readonly session?: SessionLike
}

export interface ToolSchemaLike {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export interface ToolOutputDefinitionLike {
  readonly schema: Record<string, unknown>
  render(args: unknown, value: JsonValue): ContentBlock[]
  presentationMeta?(args: unknown, value: JsonValue): JsonValue
}

export interface ToolExecution {
  readonly callId: string
  readonly rootCallId?: string
  readonly name: string
  readonly arguments: unknown
  readonly agent?: AgentLike
  readonly signal?: AbortSignal
}

export interface ToolRunContext extends ToolExecution {
  deferContext?(context: unknown): void
  concludeTurn?(): void
}

export interface ToolDefinitionLike extends ToolSchemaLike {
  readonly output: ToolOutputDefinitionLike
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
  readonly timeoutMs?: number
  readonly host?: 'bound' | 'explicit' | 'independent'
  isConcurrencySafe?(args: unknown): boolean
}

export interface ToolsServiceLike {
  register(tool: ToolDefinitionLike): () => void
  get?(name: string, scope?: object): ToolDefinitionLike | undefined
  getAll?(scope?: object): readonly ToolDefinitionLike[]
}

export interface DomainGlobalSpec<G> {
  readonly schema: ZodType<G>
  readonly initial: G
}

export interface DomainTableSpec<K extends string = string, V = unknown> {
  readonly valueSchema: ZodType<V>
  readonly __key?: K
}

export interface DomainSpec {
  readonly name: string
  readonly version: number
  readonly layout?: 'single' | 'per-record'
  readonly compatibleVersions?: readonly number[]
  readonly invalidRecords?: 'backup-and-skip'
  readonly global?: DomainGlobalSpec<unknown>
  readonly tables: Record<string, DomainTableSpec>
}

export type TableKeyOf<S extends DomainSpec, N extends keyof S['tables']> =
  S['tables'][N] extends DomainTableSpec<infer K> ? K : never

export type TableValueOf<S extends DomainSpec, N extends keyof S['tables']> =
  S['tables'][N] extends DomainTableSpec<string, infer V> ? V : never

export type DomainGlobalHandleOf<S extends DomainSpec> =
  S extends { readonly global: DomainGlobalSpec<infer G> } ? DomainGlobal<G> : never

export interface DomainGlobal<G> {
  get(): G
  set(value: G): Promise<void>
}

export interface KvTable<K extends string, V> {
  get(key: K): V | undefined
  entries(): IterableIterator<[K, V]>
  keys(): IterableIterator<K>
  readonly size: number
  put(key: K, value: V): Promise<void>
  delete(key: K): Promise<boolean>
  deleteMany(keys: readonly K[]): Promise<number>
  update(key: K, fn: (current: V) => V): Promise<V>
}

export interface Domain<S extends DomainSpec> {
  readonly name: string
  readonly global: DomainGlobalHandleOf<S>
  table<N extends keyof S['tables'] & string>(name: N): KvTable<TableKeyOf<S, N>, TableValueOf<S, N>>
  close(): Promise<void>
}

export interface DomainFacilityLike {
  open<S extends DomainSpec>(spec: S): Promise<Domain<S>>
}

export interface ImServiceLike {
  sendMarkdown?(
    chatKey: string,
    text: string,
    options?: { session?: string; operationId?: string },
  ): Promise<{ readonly status: string; readonly error?: string }>
  send?(
    chatKey: string,
    content: unknown,
    options?: { session?: string; operationId?: string },
  ): Promise<{ readonly status: string; readonly error?: string }>
}

export interface SettingsServiceLike {
  configure?(presentation: { auto?: boolean }, owner?: unknown): () => void
}

export interface LoggerLike {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
  debug(...args: unknown[]): void
  extend?(namespace: string): LoggerLike
}

/** Disposable return value from Cordis `ctx.inject` (function in mocks, Fiber `{ dispose() }` in Cordis 4.2). */
export type DisposableHandle = (() => void) | { dispose(): unknown } | void | undefined

export interface SessionsServiceLike {
  list?(): readonly SessionLike[]
}

export interface HeartbeatContextLike {
  readonly storageDomain: DomainFacilityLike
  readonly tools: ToolsServiceLike
  readonly logger?: LoggerLike
  readonly fiber?: unknown
  on?(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void
  emit?(event: string, ...args: unknown[]): void
  effect(
    callback: () => void | (() => void | Promise<void>) | Generator<(() => void | Promise<void>) | void, void, unknown>,
    label?: string,
  ): () => void
  inject?(
    deps: readonly string[],
    callback: (ctx: any) => void | (() => void),
  ): DisposableHandle
  provide(name: string, value: unknown): () => void
  get<T = unknown>(service: string): T | undefined
}

// ---------------------------------------------------------------------------
// Optional Peer Plugin Service Contracts (duck-typed for loose coupling)
// ---------------------------------------------------------------------------

export interface GuardOutboundReceiptLike {
  readonly key: string
  readonly sessionId: string
  readonly toolName: string
  readonly status: string
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly updatedAt?: number
}

export interface GuardMcpFingerprintLike {
  readonly toolName: string
  readonly sha256: string
  readonly trustState: string
  readonly changedFields?: readonly string[]
  readonly poisoningIndicators?: readonly string[]
  readonly updatedAt?: number
}

export interface BunnyGuardLike {
  listOutboundReceipts?(filter?: { readonly sessionId?: string; readonly status?: string }): readonly GuardOutboundReceiptLike[]
  listChangedMcpTools?(): readonly GuardMcpFingerprintLike[]
  listSuspectMcpTools?(): readonly GuardMcpFingerprintLike[]
}

export interface HiveApprovalTicketLike {
  readonly ticketId: string
  readonly roomId: string
  readonly seatId: string
  readonly childSessionId?: string
  readonly toolName: string
  readonly argumentsPreview?: string
  readonly status: string
  readonly requestReason?: string
  readonly createdAt?: number
}

export interface BunnyHiveLike {
  listPendingApprovals?(roomId?: string): readonly HiveApprovalTicketLike[]
}

export interface StateWorkLedgerLike {
  readonly goal?: string
  readonly blockers: readonly string[]
  readonly verificationStatus: string
  readonly verificationDetails?: string
  readonly mutationRevision?: number
  readonly verifiedAtRevision?: number
  readonly updatedAt?: number
}

export interface StateQuarantinedMemoryLike {
  readonly id: string
  readonly kind?: string
  readonly scope?: string
  readonly summaryText?: string
  readonly category?: string
  readonly key?: string
  readonly value?: string
  readonly summary?: string
  readonly ruleText?: string
  readonly taintSources?: readonly string[]
}

export interface BunnyStateLike {
  getLedger?(sessionId: string): StateWorkLedgerLike | undefined
  listQuarantinedMemories?(): readonly StateQuarantinedMemoryLike[]
}

// ---------------------------------------------------------------------------
// `@dsh-bunny/heartbeat` Configuration Types
// ---------------------------------------------------------------------------

/** Live-resolved plain values of `@dsh-bunny/heartbeat` configuration. */
export interface ResolvedConfig {
  readonly enabled: boolean
  readonly intervalMs: number
  readonly maxInterruptionsPerHour: number
  readonly quietHours: string
  readonly quietHoursTimezone: string
  readonly allowCriticalDuringQuietHours: boolean
  readonly deliverToIm: boolean
  readonly targetSessionId: string
  readonly targetChatKey: string
  readonly maxDigestEntries: number
  readonly digestTtlMs: number
}

/** Cordis schema-resolved Config with `.volatile()` handles on all live-editable fields. */
export interface Config {
  enabled: Volatile<boolean>
  intervalMs: Volatile<number>
  maxInterruptionsPerHour: Volatile<number>
  quietHours: Volatile<string>
  quietHoursTimezone: Volatile<string>
  allowCriticalDuringQuietHours: Volatile<boolean>
  deliverToIm: Volatile<boolean>
  targetSessionId: Volatile<string>
  targetChatKey: Volatile<string>
  maxDigestEntries: Volatile<number>
  digestTtlMs: Volatile<number>
}

export type MaybeVolatile<T> = Volatile<T> | T

/** Flexible config input accepted by `apply()` (supports Cordis `Volatile` handles and plain JS objects). */
export type ConfigInput =
  | Config
  | Volatile<Partial<ResolvedConfig>>
  | {
    readonly [K in keyof ResolvedConfig]?: MaybeVolatile<ResolvedConfig[K]>
  }
  | undefined

// ---------------------------------------------------------------------------
// Heartbeat Domain, Gate & Digest Types
// ---------------------------------------------------------------------------

export type HeartbeatSeverity = 'critical' | 'high' | 'normal' | 'low'

export type HeartbeatCategory =
  | 'outbound_reconcile'
  | 'mcp_security'
  | 'hive_approval'
  | 'memory_quarantine'
  | 'ledger_attention'
  | (string & {})

export type HeartbeatAction = 'silent' | 'interrupt' | 'digest'

/** Single concrete piece of attention-worthy evidence produced by a zero-LLM collector. */
export interface HeartbeatEvidenceItem {
  readonly id: string
  readonly category: HeartbeatCategory
  readonly severity: HeartbeatSeverity
  readonly source: string
  readonly summary: string
  readonly details?: string
  /** Defaults to `true` when `id`, `source`, and `summary` are non-empty; set `false` for speculative items. */
  readonly concrete?: boolean
  readonly metadata?: JsonObject
}

/** Persisted global state stored in `bunny_heartbeat_state` domain global slot. */
export interface HeartbeatGlobalState {
  readonly lastSnapshotHash: string
  readonly lastCheckAt: number
  readonly interruptionTimestamps: readonly number[]
}

/** Persisted digest queue entry stored in `bunny_heartbeat_state` table `digests`. */
export interface HeartbeatDigestEntry {
  readonly key: string
  readonly id: string
  readonly category: string
  readonly severity: HeartbeatSeverity
  readonly source: string
  readonly summary: string
  readonly details?: string
  readonly firstSeenAt: number
  readonly lastSeenAt: number
  readonly occurrences: number
  readonly gateReasons: readonly string[]
}

export interface QuietHoursWindow {
  readonly raw: string
  readonly startMinutes: number
  readonly endMinutes: number
  readonly wrapsOvernight: boolean
}

export interface InterruptionGateChecks {
  readonly hasConcreteEvidence: boolean
  readonly worthInterrupting: boolean
  readonly goodTiming: boolean
  readonly withinBudget: boolean
}

export interface InterruptionGateResult {
  readonly passed: boolean
  readonly checks: InterruptionGateChecks
  readonly reasons: readonly string[]
  readonly maxSeverity: HeartbeatSeverity
  readonly inQuietHours: boolean
  readonly budgetUsed: number
  readonly budgetLimit: number
  readonly budgetRemaining: number
}

export interface HeartbeatCheckContext {
  readonly now: number
  readonly sessionId?: string
}

export type HeartbeatCheckCollector = (
  context: HeartbeatCheckContext,
) => readonly HeartbeatEvidenceItem[] | Promise<readonly HeartbeatEvidenceItem[]>

export interface RunHeartbeatCheckOptions {
  /** Bypass the unchanged-snapshot silent short-circuit and re-evaluate through the 4-check gate. */
  readonly force?: boolean
  /** Optional session ID whose Work Ledger blockers and verification state will be inspected. */
  readonly sessionId?: string
  /** Optional target session ID for IM delivery when `deliverToIm` is enabled. */
  readonly targetSessionId?: string
  /** Optional explicit IM chat key for IM delivery when `deliverToIm` is enabled. */
  readonly targetChatKey?: string
  /** Injectable current timestamp (epoch ms or Date) for deterministic time & quiet-hours evaluation. */
  readonly now?: number | Date
}

export interface HeartbeatCheckResult {
  readonly action: HeartbeatAction
  readonly reason: string
  readonly snapshotHash: string
  readonly items: readonly HeartbeatEvidenceItem[]
  readonly queuedItems: readonly HeartbeatEvidenceItem[]
  readonly gateReasons: readonly string[]
  readonly interrupted: boolean
  readonly imDelivered: boolean
  readonly queuedDigestCount: number
  readonly budgetRemaining: number
  readonly inQuietHours: boolean
  readonly checkedAt: number
  readonly gate?: InterruptionGateResult
}

export interface HeartbeatStatus {
  readonly enabled: boolean
  readonly intervalMs: number
  readonly timerActive: boolean
  readonly lastCheckAt: number
  readonly lastSnapshotHash: string
  readonly maxInterruptionsPerHour: number
  readonly interruptionsInLastHour: number
  readonly budgetRemaining: number
  readonly quietHours: string
  readonly inQuietHours: boolean
  readonly allowCriticalDuringQuietHours: boolean
  readonly deliverToIm: boolean
  readonly pendingDigestCount: number
  readonly registeredCheckCount: number
}

export interface HeartbeatFlushDigestResult {
  readonly flushedCount: number
  readonly remainingCount: number
  readonly summary: string
  readonly items: readonly HeartbeatDigestEntry[]
}

export interface HeartbeatInterruptPayload {
  readonly snapshotHash: string
  readonly items: readonly HeartbeatEvidenceItem[]
  readonly maxSeverity: HeartbeatSeverity
  readonly checkedAt: number
  readonly budgetRemaining: number
  readonly inQuietHours: boolean
  readonly sessionId?: string
  readonly imDelivered: boolean
}

// ---------------------------------------------------------------------------
// Public Cordis Service Interface
// ---------------------------------------------------------------------------

export interface BunnyHeartbeatService {
  /** Run one zero-LLM silent-by-default check sweep and evaluate the 4-check interruption gate. */
  runCheck(options?: RunHeartbeatCheckOptions): Promise<HeartbeatCheckResult>

  /** Return current heartbeat telemetry, rolling hourly budget, quiet-hours status, and digest queue count. */
  getStatus(now?: number | Date): HeartbeatStatus

  /** List all currently queued digest entries sorted by severity (desc) and firstSeenAt (asc). */
  listDigests(): HeartbeatDigestEntry[]

  /** Format and drain (or peek) all queued digest entries into a concise summary. */
  flushDigest(options?: { readonly peek?: boolean }): Promise<HeartbeatFlushDigestResult>

  /**
   * Register a custom zero-LLM evidence collector invoked during every `runCheck()`.
   * Returns a disposer function that unregisters the collector.
   */
  registerCheck(id: string, collector: HeartbeatCheckCollector): () => void

  /** Return whether the background periodic `.unref()`'d timer is currently active. */
  isTimerActive(): boolean

  /** Synchronize the background periodic `.unref()`'d timer with live `.volatile()` `enabled` and `intervalMs` values. */
  syncTimer(): void

  /** Return the live-resolved configuration snapshot. */
  getConfig(): ResolvedConfig

  /** Return the most recent interruption payload emitted by `runCheck()`, if any. */
  getLastInterrupt(): HeartbeatInterruptPayload | undefined

  /** Most recent interruption payload emitted by `runCheck()`, if any. */
  readonly lastInterrupt: HeartbeatInterruptPayload | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    bunnyHeartbeat: BunnyHeartbeatService
  }
}
