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
}

/** Resolved plain-value snapshot of `@dsh-bunny/state` config. */
export interface ResolvedConfig {
  readonly enabled: boolean
  readonly softCompactRatio: number
  readonly softCooldownSteps: number
  readonly autoCaptureEvidence: boolean
  readonly maxLedgerContextChars: number
  readonly softSummarizeIfPruneInsufficient: boolean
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
  /** Update verification status (and optional details) in the Work Ledger. */
  setVerificationStatus(
    sessionId: string,
    status: VerificationStatus,
    details?: string,
  ): Promise<WorkLedger>
  /** Read the latest context-pressure snapshot recorded for a session. */
  getPressure(sessionId: string): PressureSnapshot | undefined
  /** Format a concise, deterministic Work Ledger + pressure context block safely truncated to `maxChars`. */
  formatLedgerContext(sessionId: string, maxChars?: number): string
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
    readonly [key: string]: unknown
  }
  readonly surface: {
    readonly nodes: readonly number[]
  }
  eventAt(seq: number): DshSessionEvent | undefined
  deriveEventMessage?(event: DshSessionEvent): DshMessage | null | undefined
  requestHeader?(): { readonly config?: { readonly maxTokens?: number } } | undefined
}

export interface DshAgent {
  readonly id: string
  readonly options?: {
    readonly provider?: string
    readonly model?: string
    readonly maxTokens?: number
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

export interface DshToolsService {
  register(tool: DshToolDefinition): () => void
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
  readonly sessions?: unknown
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
