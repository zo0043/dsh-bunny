/**
 * Public TypeScript contracts and structural DSH 0.4.0-alpha.1 types for `@dsh-bunny/guard`.
 *
 * Kept self-contained (without runtime or type imports from unpublished `@deepseek-ai/dsh-*`
 * or dev-only `@dsh-bunny/test-utils`) so downstream plugins such as `@dsh-bunny/hive` and
 * real DSH 0.4.0-alpha.1 hosts consume clean `.d.ts` declarations.
 *
 * @module @dsh-bunny/guard/types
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

export interface MessageSource {
  readonly kind: string
  readonly [key: string]: unknown
}

export interface UserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly ContentBlock[]
  readonly source: MessageSource
}

export interface SessionHeaderLike {
  readonly id: string
  readonly parentSession?: string
  readonly origin?: string
  readonly delegationDepth?: number
  readonly [key: string]: unknown
}

export interface SessionLike {
  readonly id: string
  readonly header: SessionHeaderLike
}

export interface SessionStoreLike {
  get(id: string): SessionLike | undefined
  list(): SessionLike[]
}

export interface AgentOptionsLike {
  readonly subagentDepth?: number
  readonly [key: string]: unknown
}

export interface AgentLike {
  readonly id: string
  readonly options: AgentOptionsLike
  readonly session: SessionLike
  readonly ctx?: GuardContextLike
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

export interface ToolErrorInfo {
  readonly name: string
  readonly code: string
  readonly reason?: string
}

export interface ToolFailure {
  readonly message: string
  readonly info?: ToolErrorInfo
}

export interface ToolExecutionSuccess {
  readonly isError: false
  readonly value: JsonValue
  readonly content: ContentBlock[]
  readonly error?: never
  readonly meta?: JsonValue
  readonly additionalContexts?: UserMessage[]
  readonly concludesTurn?: true
}

export interface ToolExecutionFailure {
  readonly isError: true
  readonly error: ToolFailure
  readonly value?: never
  readonly content: ContentBlock[]
  readonly meta?: JsonValue
  readonly additionalContexts?: UserMessage[]
  readonly concludesTurn?: never
}

export type ToolExecutionResult = ToolExecutionSuccess | ToolExecutionFailure

export interface ToolExecution {
  readonly callId: string
  readonly rootCallId: string
  readonly name: string
  readonly schema?: ToolSchemaLike
  readonly arguments: unknown
  readonly agent?: AgentLike
  readonly signal: AbortSignal
  readonly token: symbol
  readonly definition?: ToolDefinitionLike
}

export interface ToolRunContext extends ToolExecution {
  deferContext(context: UserMessage): void
  concludeTurn(): void
}

export interface ToolDefinitionLike extends ToolSchemaLike {
  readonly output: ToolOutputDefinitionLike
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
  readonly timeoutMs?: number
  readonly host?: 'bound' | 'explicit' | 'independent'
  isConcurrencySafe?(args: unknown): boolean
}

export type PreToolDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string; readonly info?: ToolErrorInfo }
  | { readonly kind: 'cancel' }
  | {
    readonly kind: 'ask'
    readonly reason?: string
    readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  }

export type PostToolDecision =
  | { readonly kind: 'accept'; readonly content?: ContentBlock[]; readonly value?: never; readonly additionalContexts?: UserMessage[] }
  | { readonly kind: 'accept'; readonly value: JsonValue; readonly content?: never; readonly additionalContexts?: UserMessage[] }
  | { readonly kind: 'block'; readonly feedback: ContentBlock[]; readonly info?: ToolErrorInfo; readonly additionalContexts?: UserMessage[] }

export interface ToolRestriction {
  readonly allow?: readonly string[]
  readonly deny?: readonly string[]
}

export interface ToolGuardDenial {
  readonly reason: string
  readonly info?: ToolErrorInfo
}

export type ToolGuard = (execution: Readonly<ToolExecution>) => string | ToolGuardDenial | undefined

export interface ToolsServiceLike {
  register(tool: ToolDefinitionLike): () => void
  restrict(filter: ToolRestriction): () => void
  guard(guard: ToolGuard): () => void
  checkGuards?(exec: ToolExecution): ToolGuardDenial | undefined
  get(name: string, scope?: object): ToolDefinitionLike | undefined
  getAll(scope?: object): readonly ToolDefinitionLike[]
  getRegistration?(name: string, scope?: object): ToolDefinitionLike | undefined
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
  readonly tables: Record<string, DomainTableSpec>
}

export type TableKeyOf<S extends DomainSpec, N extends keyof S['tables']> =
  S['tables'][N] extends DomainTableSpec<infer K> ? K : never

export type TableValueOf<S extends DomainSpec, N extends keyof S['tables']> =
  S['tables'][N] extends DomainTableSpec<string, infer V> ? V : never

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
  table<N extends keyof S['tables'] & string>(name: N): KvTable<TableKeyOf<S, N>, TableValueOf<S, N>>
  close(): Promise<void>
}

export interface DomainFacilityLike {
  open<S extends DomainSpec>(spec: S): Promise<Domain<S>>
}

export interface LlmFailureLike {
  readonly message: string
  readonly code: string
  readonly status?: number
}

export type FinishReasonLike =
  | { readonly kind: 'stop' }
  | { readonly kind: 'tool-calls' }
  | { readonly kind: 'max-tokens' }
  | { readonly kind: 'refusal'; readonly message?: string }
  | { readonly kind: 'error'; readonly failure: LlmFailureLike }
  | { readonly kind: 'aborted'; readonly failure: LlmFailureLike }

export interface RequestFinishPayloadLike {
  readonly agent: AgentLike
  readonly turn: number
  readonly step: number
  readonly attemptId: string
  readonly reason: FinishReasonLike
  readonly signal: AbortSignal
}

export type RequestFinishAction =
  | { readonly kind: 'retry'; readonly beforeResend?: () => Promise<void> }
  | undefined

export interface PreStepPayloadLike {
  readonly agent: AgentLike
  readonly messages: UserMessage[]
  readonly turn: number
  readonly step: number
  readonly signal: AbortSignal
}

export interface LoggerLike {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
  debug(...args: unknown[]): void
  extend?(namespace: string): LoggerLike
}

export interface GuardContextLike {
  readonly tools: ToolsServiceLike
  readonly storageDomain: DomainFacilityLike
  readonly sessions: SessionStoreLike
  readonly logger: LoggerLike
  on(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void
  effect(
    callback: () => void | (() => void | Promise<void>) | Generator<(() => void | Promise<void>) | void, void, unknown>,
    label?: string,
  ): () => void
  provide(name: string, value: unknown, check?: () => boolean): () => void
  get<T = unknown>(service: string): T | undefined
}

// ---------------------------------------------------------------------------
// `@dsh-bunny/guard` Configuration & Domain Types
// ---------------------------------------------------------------------------

export type McpRugPullMode = 'block' | 'ask' | 'warn'

/** Live-resolved plain values of `@dsh-bunny/guard` plugin configuration. */
export interface ResolvedConfig {
  readonly enforceOneLevelDelegation: boolean
  readonly maxDelegationDepth: number
  readonly extraDelegationTools: readonly string[]
  readonly mcpRugPullMode: McpRugPullMode
  readonly mcpPinOnFirstSeen: boolean
  readonly idempotencyTools: readonly string[]
  readonly idempotencyWindowMs: number
  readonly warnShellOutboundPatterns: boolean
}

/** Cordis schema-resolved Config with `.volatile()` handles on all live-editable fields. */
export interface Config {
  enforceOneLevelDelegation: Volatile<boolean>
  maxDelegationDepth: Volatile<number>
  extraDelegationTools: Volatile<string[]>
  mcpRugPullMode: Volatile<McpRugPullMode>
  mcpPinOnFirstSeen: Volatile<boolean>
  idempotencyTools: Volatile<string[]>
  idempotencyWindowMs: Volatile<number>
  warnShellOutboundPatterns: Volatile<boolean>
}

export type MaybeVolatile<T> = Volatile<T> | T

/** Flexible config input accepted by `apply()` (supports Cordis `Volatile` handles and plain JS objects). */
export type ConfigInput =
  | Config
  | Volatile<Partial<ResolvedConfig>>
  | {
    readonly [K in keyof ResolvedConfig]?: MaybeVolatile<ResolvedConfig[K]>
  }

// ---------------------------------------------------------------------------
// MCP Fingerprint & Rug-Pull Types
// ---------------------------------------------------------------------------

export interface ToolFingerprintInput {
  readonly description?: string
  readonly parameters?: unknown
  readonly output?: { readonly schema?: unknown }
  readonly outputSchema?: unknown
}

export interface McpToolFingerprint {
  readonly sha256: string
  readonly parametersHash: string
  readonly outputSchemaHash: string
}

export type McpTrustState = 'pinned' | 'changed' | 'approved'

export interface McpFingerprintRecord {
  readonly toolName: string
  readonly sha256: string
  readonly description: string
  readonly parametersHash: string
  readonly outputSchemaHash: string
  readonly trustState: McpTrustState
  readonly firstSeenAt: number
  readonly updatedAt: number
  readonly previousSha256?: string
  readonly previousDescription?: string
  readonly previousParametersHash?: string
  readonly previousOutputSchemaHash?: string
  readonly changedFields?: string[]
}

export interface McpScanReport {
  readonly scanned: number
  readonly pinned: string[]
  readonly changed: string[]
  readonly unchanged: string[]
}

// ---------------------------------------------------------------------------
// Outbound Idempotency & Reconciliation Types
// ---------------------------------------------------------------------------

export type OutboundReceiptStatus = 'pending' | 'committed' | 'failed' | 'unknown'

export type OutboundReconcileResolution = 'committed' | 'failed' | 'reset'

export interface OutboundReceiptRecord {
  readonly key: string
  readonly sessionId: string
  readonly toolName: string
  readonly callId: string
  readonly canonicalArgsHash: string
  readonly status: OutboundReceiptStatus
  readonly turn?: number
  readonly externalRef?: string
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly createdAt: number
  readonly updatedAt: number
}

// ---------------------------------------------------------------------------
// Hive Seat Policy Coordination Types
// ---------------------------------------------------------------------------

export type SeatPolicyDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string; readonly code?: string }
  | undefined

export type SeatPolicyHook = (exec: Readonly<ToolExecution>) => SeatPolicyDecision | Promise<SeatPolicyDecision>

// ---------------------------------------------------------------------------
// Public Cordis Service Interface
// ---------------------------------------------------------------------------

export interface BunnyGuardService {
  /** Compute deterministic SHA-256 fingerprints over a tool definition's description, parameters, and output schema. */
  computeToolFingerprint(def: ToolFingerprintInput): McpToolFingerprint

  /**
   * Scan all visible `mcp__*` tools (excluding `mcp__*__load_tools` on-demand loader tools).
   * Pins unseen tools when `mcpPinOnFirstSeen` is enabled, and flags mutated definitions as `trustState: 'changed'`.
   */
  scanMcpTools(scope?: object): Promise<McpScanReport>

  /** Return the persisted MCP fingerprint record for `toolName`, if tracked. */
  getMcpFingerprint(toolName: string): McpFingerprintRecord | undefined

  /** Return all tracked MCP fingerprint records sorted by `toolName`. */
  listMcpFingerprints(): McpFingerprintRecord[]

  /** Return all MCP tools currently in `trustState: 'changed'`, sorted by `toolName`. */
  listChangedMcpTools(): McpFingerprintRecord[]

  /** Approve a changed MCP tool, pinning its latest observed (or live) definition as `trustState: 'approved'`. */
  approveMcpChange(toolName: string, scope?: object): Promise<McpFingerprintRecord>

  /** Return the persisted outbound receipt for `key`, if any. */
  getOutboundReceipt(key: string): OutboundReceiptRecord | undefined

  /** List persisted outbound receipts with optional session or status filtering. */
  listOutboundReceipts(filter?: { readonly sessionId?: string; readonly status?: OutboundReceiptStatus }): OutboundReceiptRecord[]

  /**
   * Resolve a tracked outbound receipt:
   * - `'committed'`: mark confirmed (optionally recording `externalRef`)
   * - `'failed'`: mark cleanly failed so retries are permitted
   * - `'reset'`: remove receipt entirely so the next invocation starts fresh
   */
  reconcileOutbound(
    key: string,
    resolution: OutboundReconcileResolution,
    externalRef?: string,
  ): Promise<OutboundReceiptRecord | undefined>

  /** Check whether `toolName` is classified as a delegation tool under the live configuration. */
  isDelegationTool(toolName: string): boolean

  /** Compute an agent's monotone delegation depth (matching DSH `delegationDepthOf`). */
  getDelegationDepth(agent: Pick<AgentLike, 'options' | 'session'>): number

  /**
   * Register an additional pre-execution seat policy hook (for `@dsh-bunny/hive` coordination).
   * Returns a disposer function that unregisters the hook.
   */
  registerSeatPolicyHook(hook: SeatPolicyHook): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    bunnyGuard: BunnyGuardService
  }
}
