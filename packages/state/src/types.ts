/**
 * Public domain types, service interface, and structural DSH 0.4 host contracts
 * for `@dsh-bunny/state`.
 *
 * All DSH host interfaces are declared structurally so `@dsh-bunny/state` builds
 * and runs cleanly without runtime imports from unpublished `@deepseek-ai/dsh-*`
 * packages while remaining 100% compatible with DeepSeek Harness 0.4.0-alpha.1.
 *
 * @module @dsh-bunny/state/types
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { ZodType } from 'zod'

// ---------------------------------------------------------------------------
// Work Ledger Domain Types
// ---------------------------------------------------------------------------

/** Lifecycle state of a single step in a session's Work Ledger plan. */
export type PlanStepStatus = 'pending' | 'in_progress' | 'done' | 'blocked'

/** One structured plan item tracked in the Work Ledger. */
export interface WorkLedgerPlanStep {
  readonly id: string
  readonly title: string
  readonly status: PlanStepStatus
  readonly required?: boolean
}

/** Verification gate status tracked in the Work Ledger. */
export type VerificationStatus = 'unverified' | 'passed' | 'failed'

/** Durable per-session Work Ledger record stored in `bunny_work_ledger`. */
export interface WorkLedger {
  readonly goal: string
  readonly planSteps: readonly WorkLedgerPlanStep[]
  readonly completed: readonly string[]
  readonly blockers: readonly string[]
  readonly evidencePaths: readonly string[]
  readonly verificationStatus: VerificationStatus
  readonly verificationDetails?: string
  /** Monotonic counter incremented on every successful file-mutating tool execution. */
  readonly mutationRevision: number
  /** `mutationRevision` at which verification most recently passed (`-1` if never verified). */
  readonly verifiedAtRevision: number
  readonly notes: string
  readonly updatedAt: number
}

/** Partial patch accepted by `BunnyStateService.upsertLedger`. */
export interface WorkLedgerPatch {
  readonly goal?: string
  readonly planSteps?: readonly WorkLedgerPlanStep[]
  /** When true, replace `planSteps` wholesale instead of merging by step `id`. */
  readonly replacePlanSteps?: boolean
  readonly completed?: readonly string[]
  /** When true, replace `completed` wholesale instead of appending deduplicated entries. */
  readonly replaceCompleted?: boolean
  readonly blockers?: readonly string[]
  readonly evidencePaths?: readonly string[]
  /** When true, replace `evidencePaths` wholesale instead of appending deduplicated entries. */
  readonly replaceEvidencePaths?: boolean
  readonly verificationStatus?: VerificationStatus
  readonly verificationDetails?: string
  /** When true, explicitly clear any persisted `verificationDetails`. */
  readonly clearVerificationDetails?: boolean
  readonly mutationRevision?: number
  readonly verifiedAtRevision?: number
  readonly notes?: string
  readonly updatedAt?: number
}

/** Latest context-pressure measurement recorded during `agent/pre-step`. */
export interface PressureSnapshot {
  readonly totalTokens: number
  readonly contextWindow: number
  readonly effectiveWindow: number
  readonly ratio: number
  readonly softPrunedAtStep?: number
}

// ---------------------------------------------------------------------------
// Context Offload Artifact Types (NOOA Pattern)
// ---------------------------------------------------------------------------

/** Input accepted by `BunnyStateService.offloadArtifact`. */
export interface OffloadArtifactInput {
  readonly title: string
  readonly summary: string
  readonly content: string
  readonly tags?: readonly string[]
}

/** Compact metadata handle returned by `offloadArtifact` and `listArtifacts`. */
export interface ContextArtifactHandle {
  readonly artifactId: string
  readonly title: string
  readonly summary: string
  readonly charsStored: number
  readonly tags: readonly string[]
  readonly createdAt: number
}

/** Full durable offloaded context artifact stored in `bunny_context_artifacts`. */
export interface ContextArtifact extends ContextArtifactHandle {
  readonly sessionId: string
  readonly content: string
}

// ---------------------------------------------------------------------------
// Three-Tier Personal Memory Domain Types (P1-1)
// ---------------------------------------------------------------------------

/** Memory tier / record kind managed in `bunny_personal_memory`. */
export type MemoryKind = 'profile' | 'episode' | 'procedure'

/** Semantic category for a durable `profile_facts` record. */
export type ProfileFactCategory = 'preference' | 'stack' | 'constraint' | 'contact' | 'fact'

/** Origin provenance of a semantic profile fact. */
export type MemoryProvenance = 'user_explicit' | 'inferred'

/** Outcome status of a consolidated episodic memory record. */
export type EpisodeOutcome = 'passed' | 'failed' | 'aborted'

/** Reward signal for lightweight MemRL utility Q-score updates. */
export type MemoryReward = 'positive' | 'negative'

/** Operator decision when reviewing a quarantined memory record. */
export type QuarantinedMemoryDecision = 'approve' | 'reject'

/** Conflict resolution strategy for matching clean memories with the same normalized key. */
export type MemoryConflictStrategy = 'supersede' | 'merge'

/** Reason recorded in a memory record's bounded conflict history. */
export type MemoryConflictReason = 'superseded' | 'merged' | 'unquarantined'

/** Outcome classification returned when persisting a fact or procedural rule. */
export type MemoryConflictResolution =
  | 'created'
  | 'deduplicated'
  | 'superseded'
  | 'merged'
  | 'quarantined_conflict'

/** Single historical replacement entry persisted on a fact or procedure (capped to last 5). */
export interface MemoryConflictHistoryEntry {
  readonly previousValue: string
  readonly replacedAt: number
  readonly reason: MemoryConflictReason
}

/** Optional pluggable embedding provider for hybrid BM25 + dense cosine retrieval. */
export interface MemoryEmbedder {
  embed(text: string): Promise<readonly number[]> | readonly number[]
}

/** Document representation accepted by pure `computeBm25Scores`. */
export interface Bm25Document {
  readonly id: string
  readonly text: string
  readonly primaryText?: string
}

/** Tuning parameters for pure `computeBm25Scores`. */
export interface Bm25Options {
  readonly k1?: number
  readonly b?: number
}

/** Semantic profile fact persisted in `bunny_personal_memory.tables.profile_facts`. */
export interface ProfileFact {
  readonly id: string
  readonly scope: string
  readonly category: ProfileFactCategory
  readonly key: string
  readonly normalizedKey?: string
  readonly value: string
  readonly confidence: number
  readonly provenance: MemoryProvenance
  readonly quarantined: boolean
  readonly taintSources?: readonly string[]
  readonly utilityScore: number
  readonly recallCount: number
  readonly revision?: number
  readonly conflictHistory?: readonly MemoryConflictHistoryEntry[]
  readonly pinned?: boolean
  readonly expiresAt?: number
  readonly embedding?: readonly number[]
  readonly createdAt: number
  readonly updatedAt: number
}

/** Episodic ground-truth record persisted in `bunny_personal_memory.tables.episodes`. */
export interface MemoryEpisode {
  readonly id: string
  readonly sessionId: string
  readonly scope: string
  readonly summary: string
  readonly outcome: EpisodeOutcome
  readonly reworkCount: number
  readonly lessons: readonly string[]
  readonly quarantined: boolean
  readonly taintSources?: readonly string[]
  readonly utilityScore: number
  readonly recallCount: number
  readonly pinned?: boolean
  readonly expiresAt?: number
  readonly embedding?: readonly number[]
  readonly timestamp: number
}

/** Procedural heuristic rule persisted in `bunny_personal_memory.tables.procedures`. */
export interface ProceduralRule {
  readonly id: string
  readonly scope: string
  readonly triggerPattern: string
  readonly normalizedKey?: string
  readonly ruleText: string
  readonly successCount: number
  readonly failureCount: number
  readonly verified: boolean
  readonly quarantined: boolean
  readonly taintSources?: readonly string[]
  readonly utilityScore: number
  readonly revision?: number
  readonly conflictHistory?: readonly MemoryConflictHistoryEntry[]
  readonly pinned?: boolean
  readonly expiresAt?: number
  readonly embedding?: readonly number[]
  readonly createdAt: number
  readonly updatedAt: number
}

/** Result returned by `BunnyStateService.rememberFact` (backward-compatible extension of `ProfileFact`). */
export interface RememberFactResult extends ProfileFact {
  readonly conflictResolution: MemoryConflictResolution
  readonly previousValue?: string
  readonly conflictingRecordId?: string
}

/** Result returned by `BunnyStateService.upsertProcedure` (backward-compatible extension of `ProceduralRule`). */
export interface UpsertProcedureResult extends ProceduralRule {
  readonly conflictResolution: MemoryConflictResolution
  readonly previousValue?: string
  readonly conflictingRecordId?: string
}

/** Input accepted by `BunnyStateService.rememberFact`. */
export interface RememberFactInput {
  readonly id?: string
  /** `'global'`, `'repo'`, `'repo:<sha12>'`, or `'project:<id>'` (defaults to `deriveRepoScope(cwd)`). */
  readonly scope?: string
  readonly cwd?: string
  /** Optional session ID inspected via `bunnyGuard.getTaintState(sessionId)` for poisoning quarantine. */
  readonly sessionId?: string
  readonly category: ProfileFactCategory
  readonly key: string
  readonly value: string
  readonly confidence?: number
  readonly provenance?: MemoryProvenance
  readonly forceQuarantine?: boolean
  readonly taintSources?: readonly string[]
  readonly pinned?: boolean
  readonly ttlDays?: number
  readonly ttl_days?: number
  readonly expiresAt?: number
  readonly embedding?: readonly number[]
}

/** Input accepted by `BunnyStateService.upsertProcedure`. */
export interface UpsertProcedureInput {
  readonly id?: string
  /** `'global'`, `'repo'`, `'repo:<sha12>'`, or `'project:<id>'` (defaults to `deriveRepoScope(cwd)`). */
  readonly scope?: string
  readonly cwd?: string
  /** Optional session ID inspected via `bunnyGuard.getTaintState(sessionId)` for poisoning quarantine. */
  readonly sessionId?: string
  readonly triggerPattern: string
  readonly ruleText: string
  readonly verified?: boolean
  readonly forceQuarantine?: boolean
  readonly taintSources?: readonly string[]
  readonly pinned?: boolean
  readonly ttlDays?: number
  readonly ttl_days?: number
  readonly expiresAt?: number
  readonly embedding?: readonly number[]
}

/** Input accepted by `BunnyStateService.recordEpisode`. */
export interface RecordEpisodeInput {
  readonly id?: string
  readonly sessionId: string
  /** `'global'`, `'repo'`, `'repo:<sha12>'`, or `'project:<id>'` (defaults to `deriveRepoScope(cwd)`). */
  readonly scope?: string
  readonly cwd?: string
  readonly summary: string
  readonly outcome: EpisodeOutcome
  readonly reworkCount?: number
  readonly lessons?: readonly string[]
  readonly forceQuarantine?: boolean
  readonly taintSources?: readonly string[]
  readonly pinned?: boolean
  readonly ttlDays?: number
  readonly ttl_days?: number
  readonly expiresAt?: number
  readonly embedding?: readonly number[]
  readonly timestamp?: number
}

/** Two-phase MemRL retrieval query accepted by `BunnyStateService.recallMemory` / `recallMemoryAsync`. */
export interface RecallMemoryQuery {
  readonly query?: string
  readonly queryEmbedding?: readonly number[]
  readonly cwd?: string
  readonly scope?: string
  readonly projectScopes?: readonly string[]
  readonly kinds?: readonly MemoryKind[]
  readonly limit?: number
  readonly includeQuarantined?: boolean
  readonly sinceTimestamp?: number
  readonly now?: number
}

/** Ranked memory item returned by `recallMemory` and `listQuarantinedMemories`. */
export interface RecalledMemoryItem {
  readonly kind: MemoryKind
  readonly id: string
  readonly scope: string
  readonly score: number
  readonly relevance: number
  readonly recency: number
  readonly utilityScore: number
  readonly quarantined: boolean
  readonly taintSources?: readonly string[]
  readonly timestamp: number
  readonly summaryText: string
  readonly fact?: ProfileFact
  readonly episode?: MemoryEpisode
  readonly procedure?: ProceduralRule
}

/** Filter options accepted by `BunnyStateService.listQuarantinedMemories`. */
export interface ListQuarantinedFilter {
  readonly cwd?: string
  readonly scope?: string
  readonly projectScopes?: readonly string[]
  readonly kinds?: readonly MemoryKind[]
  readonly limit?: number
}

/** Options accepted by `BunnyStateService.forgetMemory` for scoped deletion. */
export interface ForgetMemoryOptions {
  readonly id?: string
  readonly scope?: string
  readonly cwd?: string
  readonly kinds?: readonly MemoryKind[]
  readonly clearScoped?: boolean
}

/** Result returned by `BunnyStateService.forgetMemory`. */
export interface ForgetMemoryResult {
  readonly deleted: boolean
  readonly deletedCount: number
  readonly deletedIds: readonly string[]
}

/** Result returned by `BunnyStateService.approveQuarantinedMemory`. */
export interface ApproveQuarantinedResult {
  readonly found: boolean
  readonly id: string
  readonly decision: QuarantinedMemoryDecision
  readonly status: 'approved' | 'rejected' | 'not_found' | 'already_active' | 'not_quarantined'
  readonly kind?: MemoryKind
  readonly scope?: string
  readonly quarantined?: boolean
  readonly conflictResolution?: MemoryConflictResolution
  readonly mergedIntoId?: string
  readonly previousValue?: string
  readonly fact?: ProfileFact
  readonly episode?: MemoryEpisode
  readonly procedure?: ProceduralRule
}

/** Per-record summary returned by `BunnyStateService.recordMemoryOutcome`. */
export interface MemoryOutcomeUpdate {
  readonly id: string
  readonly kind: MemoryKind
  readonly previousUtilityScore: number
  readonly utilityScore: number
}

/** Options accepted by `BunnyStateService.formatPersonalMemoryContext`. */
export interface FormatPersonalMemoryOptions {
  readonly cwd?: string
  readonly scope?: string
  readonly projectScopes?: readonly string[]
  readonly goalQuery?: string
  readonly maxChars?: number
  readonly maxFacts?: number
  readonly maxProcedures?: number
  readonly maxEpisodes?: number
  readonly now?: number
}

/** Options accepted by `BunnyStateService.pruneExpiredMemories`. */
export interface MemoryPruneOptions {
  readonly now?: number
  readonly dryRun?: boolean
  readonly scope?: string
  readonly cwd?: string
}

/** Structured summary returned by `BunnyStateService.pruneExpiredMemories`. */
export interface MemoryPruneResult {
  readonly dryRun: boolean
  readonly scope?: string
  readonly prunedTotal: number
  readonly expiredCount: number
  readonly evictedCount: number
  readonly byKind: {
    readonly profile: number
    readonly episode: number
    readonly procedure: number
  }
  readonly prunedIds: readonly string[]
  readonly expiredIds: readonly string[]
  readonly evictedIds: readonly string[]
}

/** Scope filter accepted by `BunnyStateService.getMemoryStats`. */
export interface MemoryStatsQuery {
  readonly cwd?: string
  readonly scope?: string
  readonly projectScopes?: readonly string[]
  readonly now?: number
}

/** Lightweight personal memory counts returned by `BunnyStateService.getMemoryStats`. */
export interface MemoryStats {
  readonly activeCounts: {
    readonly profile: number
    readonly episode: number
    readonly procedure: number
  }
  readonly quarantinedCount: number
}

// ---------------------------------------------------------------------------
// Config Types
// ---------------------------------------------------------------------------

/** Live-editable Cordis plugin config schema shape (all fields `.volatile()`). */
export interface Config {
  enabled: Volatile<boolean>
  softCompactRatio: Volatile<number>
  softCooldownSteps: Volatile<number>
  autoCaptureEvidence: Volatile<boolean>
  maxLedgerContextChars: Volatile<number>
  softSummarizeIfPruneInsufficient: Volatile<boolean>
  minPruneSavingsChars: Volatile<number>
  contextOffloadMaxEntries: Volatile<number>
  personalMemoryEnabled: Volatile<boolean>
  maxMemoryContextChars: Volatile<number>
  autoConsolidateEpisodes: Volatile<boolean>
  requireHumanApprovalForMemoryUnquarantine: Volatile<boolean>
  memoryTtlDays: Volatile<number>
  memoryMaxEntriesPerScope: Volatile<number>
  memoryEmbeddingWeight: Volatile<number>
  memoryConflictStrategy: Volatile<MemoryConflictStrategy>
}

/** Resolved plain-value snapshot of `@dsh-bunny/state` config. */
export interface ResolvedConfig {
  readonly enabled: boolean
  readonly softCompactRatio: number
  readonly softCooldownSteps: number
  readonly autoCaptureEvidence: boolean
  readonly maxLedgerContextChars: number
  readonly softSummarizeIfPruneInsufficient: boolean
  readonly minPruneSavingsChars: number
  readonly contextOffloadMaxEntries: number
  readonly personalMemoryEnabled: boolean
  readonly maxMemoryContextChars: number
  readonly autoConsolidateEpisodes: boolean
  readonly requireHumanApprovalForMemoryUnquarantine: boolean
  readonly memoryTtlDays: number
  readonly memoryMaxEntriesPerScope: number
  readonly memoryEmbeddingWeight: number
  readonly memoryConflictStrategy: MemoryConflictStrategy
}

/**
 * Config input accepted by `apply()` and `readConfig()`: supports Cordis
 * per-field `Volatile<T>` objects, root `Volatile<Partial<ResolvedConfig>>`,
 * or plain partial objects in unit tests.
 */
export type MaybeVolatile<T> = Volatile<T> | T

export type ConfigInput =
  | Volatile<Partial<ResolvedConfig>>
  | {
    readonly enabled?: MaybeVolatile<boolean>
    readonly softCompactRatio?: MaybeVolatile<number>
    readonly softCooldownSteps?: MaybeVolatile<number>
    readonly autoCaptureEvidence?: MaybeVolatile<boolean>
    readonly maxLedgerContextChars?: MaybeVolatile<number>
    readonly softSummarizeIfPruneInsufficient?: MaybeVolatile<boolean>
    readonly minPruneSavingsChars?: MaybeVolatile<number>
    readonly contextOffloadMaxEntries?: MaybeVolatile<number>
    readonly personalMemoryEnabled?: MaybeVolatile<boolean>
    readonly maxMemoryContextChars?: MaybeVolatile<number>
    readonly autoConsolidateEpisodes?: MaybeVolatile<boolean>
    readonly requireHumanApprovalForMemoryUnquarantine?: MaybeVolatile<boolean>
    readonly memoryTtlDays?: MaybeVolatile<number>
    readonly memoryMaxEntriesPerScope?: MaybeVolatile<number>
    readonly memoryEmbeddingWeight?: MaybeVolatile<number>
    readonly memoryConflictStrategy?: MaybeVolatile<MemoryConflictStrategy>
  }
  | undefined

// ---------------------------------------------------------------------------
// Public Cordis Service Interface
// ---------------------------------------------------------------------------

/**
 * Public Cordis service exposed as `ctx.bunnyState` for `@dsh-bunny/steward`,
 * `@dsh-bunny/verifier`, `@dsh-bunny/hive`, `@dsh-bunny/guard`, and tools.
 */
export interface BunnyStateService {
  /** Synchronously read the durable Work Ledger for a session, if present. */
  getLedger(sessionId: string): WorkLedger | undefined
  /** Merge a patch into the session's Work Ledger and persist it durably. */
  upsertLedger(sessionId: string, patch: WorkLedgerPatch): Promise<WorkLedger>
  /** Append a deduplicated evidence path to the session's Work Ledger. */
  recordEvidence(sessionId: string, evidencePath: string): Promise<WorkLedger>
  /**
   * Record a file mutation: unconditionally increments `mutationRevision`,
   * resets `verificationStatus` to `'unverified'`, clears stale
   * `verificationDetails`, and merges any provided evidence paths.
   */
  recordMutation(sessionId: string, paths?: readonly string[]): Promise<WorkLedger>
  /**
   * Update verification status (and optional details / verified revision) in
   * the Work Ledger. When `status === 'passed'`, stamps `verifiedAtRevision`
   * with `verifiedRevision ?? existing.mutationRevision`.
   * Also automatically consolidates a scoped episode when `autoConsolidateEpisodes`
   * is enabled and the ledger has a non-empty `goal`.
   */
  setVerificationStatus(
    sessionId: string,
    status: VerificationStatus,
    details?: string,
    verifiedRevision?: number,
  ): Promise<WorkLedger>
  /**
   * Return true iff the session's Work Ledger has `verificationStatus === 'passed'`
   * AND `verifiedAtRevision === mutationRevision`.
   */
  isVerificationCurrent(sessionId: string): boolean
  /** Read the latest context-pressure snapshot recorded for a session. */
  getPressure(sessionId: string): PressureSnapshot | undefined
  /** Format a concise, deterministic Work Ledger + pressure context block safely truncated to `maxChars`. */
  formatLedgerContext(sessionId: string, maxChars?: number): string
  /** Persist bulky context off-prompt under `bunny_context_artifacts` with per-session FIFO eviction. */
  offloadArtifact(sessionId: string, input: OffloadArtifactInput): Promise<ContextArtifactHandle>
  /** Synchronously retrieve a stored context artifact belonging to `sessionId`, if present. */
  recallArtifact(sessionId: string, artifactId: string): ContextArtifact | undefined
  /** Synchronously list metadata handles for all stored context artifacts in `sessionId` (oldest first). */
  listArtifacts(sessionId: string): readonly ContextArtifactHandle[]

  // --- Three-Tier Personal Memory (P1-1 + v0.2) ---

  /** Derive a deterministic repository memory scope (`'repo:<sha12>'` or `'global'`). */
  deriveRepoScope(cwd?: string): string
  /** Configure or clear the optional pluggable dense embedding provider for hybrid BM25 + cosine retrieval. */
  setMemoryEmbedder(embedder: MemoryEmbedder | undefined): void
  /** Persist or update a semantic user profile fact (auto-quarantined if session is tainted; deduplicates/supersedes/merges clean conflicts). */
  rememberFact(input: RememberFactInput): Promise<RememberFactResult>
  /** Persist or update a procedural workflow rule (auto-quarantined if session is tainted; deduplicates/supersedes/merges clean conflicts). */
  upsertProcedure(input: UpsertProcedureInput): Promise<UpsertProcedureResult>
  /** Record or update an episodic ground-truth summary (auto-quarantined if session is tainted). */
  recordEpisode(input: RecordEpisodeInput): Promise<MemoryEpisode>
  /** Synchronous two-phase MemRL scoped retrieval ranked by `hybridRelevance * recencyDecay * utilityScore` (supports BM25 + sync embedder / `queryEmbedding`). */
  recallMemory(query?: RecallMemoryQuery): readonly RecalledMemoryItem[]
  /** Asynchronous two-phase MemRL scoped retrieval supporting async pluggable `MemoryEmbedder` with lazy record embedding & hybrid BM25 + cosine blending. */
  recallMemoryAsync(query?: RecallMemoryQuery): Promise<readonly RecalledMemoryItem[]>
  /** Delete a memory record by ID or clear all records matching a scope/kind filter. */
  forgetMemory(input: string | ForgetMemoryOptions): Promise<ForgetMemoryResult>
  /** Prune expired records (explicit `expiresAt` or `memoryTtlDays`) and enforce `memoryMaxEntriesPerScope` capacity caps (supports `dryRun`). */
  pruneExpiredMemories(options?: MemoryPruneOptions): Promise<MemoryPruneResult>
  /** List quarantined memory records awaiting human operator review. */
  listQuarantinedMemories(filter?: ListQuarantinedFilter): readonly RecalledMemoryItem[]
  /** Approve (promote to active memory, applying conflict resolution if a clean match exists) or reject (delete) a quarantined memory record. */
  approveQuarantinedMemory(id: string, decision: QuarantinedMemoryDecision): Promise<ApproveQuarantinedResult>
  /** Update MemRL utility scores and usage counters for recalled memory IDs via bounded EMA. */
  recordMemoryOutcome(ids: readonly string[], reward: MemoryReward): Promise<readonly MemoryOutcomeUpdate[]>
  /** Format a concise, byte-stable, non-quarantined Personal Memory prompt block safely truncated to `maxChars`. */
  formatPersonalMemoryContext(options?: FormatPersonalMemoryOptions): string
  /** Return lightweight active/quarantined memory counts without allocating recall arrays. */
  getMemoryStats(query?: MemoryStatsQuery): MemoryStats
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    bunnyState: BunnyStateService
  }
}

// ---------------------------------------------------------------------------
// Minimal Structural DSH 0.4 Host Contracts
// ---------------------------------------------------------------------------

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | { [key: string]: JsonValue } | JsonValue[]

export interface DshContentBlock {
  readonly type: string
  readonly text?: string
  readonly id?: string
  readonly [key: string]: unknown
}

export interface DshUserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly DshContentBlock[]
  readonly source: { readonly kind: string; readonly [key: string]: unknown }
}

export interface DshMessage {
  readonly id?: string
  readonly role: string
  readonly content?: readonly DshContentBlock[]
  readonly toolCallId?: string
  readonly [key: string]: unknown
}

export interface DshModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface DshSessionEvent {
  readonly seq: number
  readonly type: string
  readonly data: Record<string, unknown>
  readonly time?: number
}

export interface DshSession {
  readonly id: string
  readonly header?: {
    readonly id: string
    readonly cwd?: string
    readonly origin?: string
    readonly delegationDepth?: number
    readonly [key: string]: unknown
  }
  readonly surface: {
    readonly nodes: readonly number[]
  }
  eventAt(seq: number): DshSessionEvent | undefined
  deriveEventMessage?(event: DshSessionEvent): DshMessage | null | undefined
  requestHeader?(): { readonly config?: { readonly maxTokens?: number } } | undefined
}

export interface DshSessionStoreLike {
  get?(id: string): DshSession | undefined
}

export interface DshAgent {
  readonly id: string
  readonly options?: {
    readonly provider?: string
    readonly model?: string
    readonly maxTokens?: number
    readonly subagentDepth?: number
    readonly [key: string]: unknown
  }
  readonly session: DshSession
  readonly model?: {
    current(): Readonly<DshModelSelection> | undefined
  }
}

export type DshPreStepDecision =
  | { readonly kind: 'reject' }
  | {
    readonly kind: 'enter'
    readonly messages: DshUserMessage[]
    readonly startsRequestSeries?: true
  }

export interface DshPreStepPayload {
  readonly agent: DshAgent
  readonly messages: DshUserMessage[]
  readonly turn: number
  readonly step: number
  readonly signal: AbortSignal
  readonly modelSelection: Readonly<DshModelSelection>
}

export interface DshDomainTableSpec<K extends string = string, V = unknown> {
  readonly valueSchema: ZodType<V>
  readonly __key?: K
}

export interface DshDomainSpec {
  readonly name: string
  readonly version: number
  readonly layout?: 'single' | 'per-record'
  readonly compatibleVersions?: readonly number[]
  readonly invalidRecords?: 'backup-and-skip'
  readonly tables: Record<string, DshDomainTableSpec>
}

export interface DshKvTable<K extends string, V> {
  get(key: K): V | undefined
  entries(): IterableIterator<[K, V]>
  keys(): IterableIterator<K>
  readonly size: number
  put(key: K, value: V): Promise<void>
  delete(key: K): Promise<boolean>
  deleteMany(keys: readonly K[]): Promise<number>
  update(key: K, fn: (current: V) => V): Promise<V>
}

export interface DshDomain<S extends DshDomainSpec> {
  readonly name: string
  table<N extends keyof S['tables'] & string>(
    name: N,
  ): DshKvTable<
    S['tables'][N] extends DshDomainTableSpec<infer K> ? K : string,
    S['tables'][N] extends DshDomainTableSpec<string, infer V> ? V : unknown
  >
  close(): Promise<void>
}

export interface DshDomainFacility {
  open<S extends DshDomainSpec>(spec: S): Promise<DshDomain<S>>
}

export interface DshTokenSurfaceNode {
  readonly seq: number
  readonly tokens: number
  readonly heuristicTokens?: number
}

export interface DshTokenMeasurement {
  readonly logRevision: number
  readonly totalTokens: number
  readonly surfaceTokens: number
  readonly nodes: readonly DshTokenSurfaceNode[]
}

export interface DshTokenMeterService {
  measure(session: DshSession, requestHeader?: unknown): DshTokenMeasurement
}

export interface DshLlmResolvedModelInfo {
  readonly id?: string
  readonly provider?: string
  readonly context?: {
    readonly contextWindow: number
  }
  readonly defaultMaxTokens?: number
}

export interface DshLlmService {
  resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<DshLlmResolvedModelInfo | undefined>
}

export interface DshPruneResult {
  readonly pruned: readonly unknown[]
  readonly charsRemoved: number
}

export interface DshToolResultPrunerService {
  pruneSession(session: DshSession): DshPruneResult
  pruneContent?(
    blocks: readonly DshContentBlock[],
    limits?: { readonly thresholdChars: number; readonly headChars: number; readonly tailChars: number },
  ): DshContentBlock[] | null
  measureContent?(blocks: readonly DshContentBlock[]): number
}

export interface DshCompactionService {
  compactRegion(
    start: number,
    end: number,
    agent: DshAgent,
    signal?: AbortSignal,
  ): Promise<unknown>
}

export interface DshAssembleContext {
  readonly session?: DshSession
  readonly agent?: DshAgent
  readonly scope?: object
  readonly modelSelection?: Readonly<DshModelSelection>
  readonly signal?: AbortSignal
}

export interface DshPromptContext {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: DshAssembleContext) => string)
  readonly interpolate?: boolean
  readonly required?: boolean
}

export interface DshSystemPromptService {
  context(def: DshPromptContext): () => void
  getContextOrder?(name: string): number
}

export interface DshToolOutputDefinition {
  readonly schema: Record<string, unknown>
  render(args: unknown, value: JsonValue): DshContentBlock[]
  presentationMeta?(args: unknown, value: JsonValue): JsonValue
}

export interface DshToolErrorInfo {
  readonly name: string
  readonly code: string
  readonly reason?: string
}

export interface DshToolExecution {
  readonly callId: string
  readonly name: string
  readonly arguments: unknown
  readonly agent?: DshAgent
  readonly signal: AbortSignal
}

export interface DshToolRunContext extends DshToolExecution {
  deferContext?(context: DshUserMessage): void
  concludeTurn?(): void
}

export interface DshToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: DshToolOutputDefinition
  readonly host?: 'bound' | 'explicit' | 'independent'
  readonly timeoutMs?: number
  isConcurrencySafe?(args: unknown): boolean
  execute(args: unknown, exec: DshToolRunContext): Promise<unknown>
}

export interface DshToolExecutionResult {
  readonly isError: boolean
  readonly value?: JsonValue
  readonly content: readonly DshContentBlock[]
}

export type DshPreToolDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string; readonly info?: DshToolErrorInfo }
  | { readonly kind: 'cancel' }
  | {
    readonly kind: 'ask'
    readonly reason?: string
    readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  }

export interface DshToolGuardDenial {
  readonly reason: string
  readonly info?: DshToolErrorInfo
}

export type DshToolGuard = (execution: Readonly<DshToolExecution>) => string | DshToolGuardDenial | undefined

export interface DshToolsService {
  register(tool: DshToolDefinition): () => void
  guard?(guard: DshToolGuard): () => void
}

export interface DshBunnyGuardTaintState {
  readonly hasPrivateData: boolean
  readonly privateSources: readonly string[]
  readonly hasUntrustedInput: boolean
  readonly untrustedSources: readonly string[]
  readonly lastUpdatedAt: number
}

export interface DshBunnyGuardServiceLike {
  getTaintState?(sessionId: string): DshBunnyGuardTaintState
  isLethalTrifectaActive?(sessionId: string): boolean
}

export interface DshSettingsService {
  configure?(presentation: { auto?: boolean }, owner?: unknown): () => void
}

export interface DshLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
  debug(...args: unknown[]): void
}

/** Structural runtime view of a Cordis Context with DSH services mounted. */
export interface DshRuntimeContext {
  readonly storageDomain: DshDomainFacility
  readonly sessions?: DshSessionStoreLike
  readonly systemPrompt: DshSystemPromptService
  readonly tokenMeter: DshTokenMeterService
  readonly llm: DshLlmService
  readonly tools?: DshToolsService
  readonly settings?: DshSettingsService
  readonly logger: DshLogger
  readonly fiber?: unknown
  on(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void
  effect(callback: () => void | (() => void | Promise<void>), label?: string): () => void
  inject(deps: readonly string[], callback: (ctx: any) => void | (() => void)): () => void
  get<T = unknown>(service: string): T | undefined
  provide(name: string, value: unknown): () => void
}

/** Helper to bridge typed Cordis `Context` and mock/structural contexts safely. */
export type BunnyPluginContext = Context & DshRuntimeContext
