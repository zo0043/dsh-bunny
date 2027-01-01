/**
 * Public TypeScript contracts and structural DSH 0.4.0-alpha.1 types for `@dsh-bunny/hive`.
 *
 * Kept self-contained (without runtime or type imports from unpublished `@deepseek-ai/dsh-*`
 * or dev-only `@dsh-bunny/test-utils`) so real DSH 0.4.0-alpha.1 hosts and downstream
 * plugins consume clean `.d.ts` declarations.
 *
 * @module @dsh-bunny/hive/types
 */

import type { Volatile } from '@deepseek-ai/cordis'
import type { BunnyGuardService } from '@dsh-bunny/guard'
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
  readonly cwd?: string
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
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly maxTokens?: number
  readonly subagentDepth?: number
  readonly [key: string]: unknown
}

export interface AgentLike {
  readonly id: string
  readonly options: AgentOptionsLike
  readonly session: SessionLike
  readonly status?: 'idle' | 'running' | string
  readonly ctx?: ScopedToolsContextLike
  steer?(message: UserMessage): void
  followup?(message: UserMessage): void
  inject?(message: UserMessage): void
}

export interface AgentRegistryLike {
  get(id: string): AgentLike | undefined
  list(): AgentLike[]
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
  get(name: string, scope?: object): ToolDefinitionLike | undefined
  getAll(scope?: object): readonly ToolDefinitionLike[]
}

export interface ScopedToolsContextLike {
  readonly tools?: ToolsServiceLike
  on?(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void
}

export type SubagentStopReason = 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal' | (string & {})

export interface SubagentResultLike {
  readonly output: readonly ContentBlock[]
  readonly diagnostic?: string
  readonly stopReason: SubagentStopReason
}

export interface SubagentActivationSpecLike {
  readonly provider: string
  readonly label: string
  readonly name?: string
  readonly childId?: string
  readonly cwd?: string
  readonly agentPreset?: string
  readonly prompt: ContentBlock[]
  readonly parent: AgentLike
  readonly signal: AbortSignal
  readonly delivery: 'parent' | 'caller'
  readonly agentOptions?: AgentOptionsLike
  readonly maxDepth?: number
}

export interface SubagentActivationLike {
  readonly childId: string
  readonly name: string
  readonly messageId?: string
  readonly result: Promise<SubagentResultLike>
  dispose(): Promise<void>
}

export interface SubagentRunInfoLike {
  readonly runId: string
  readonly provider: string
  readonly parentSessionId: string
  readonly id: string
  readonly local: boolean
}

export interface SubagentRunEndInfoLike extends SubagentRunInfoLike {
  readonly stopReason: SubagentStopReason
  readonly lastAssistantMessage?: readonly ContentBlock[]
}

export interface SubagentRuntimeLike {
  readonly maxActiveSubagents?: number
  startActivation(spec: SubagentActivationSpecLike): Promise<SubagentActivationLike>
  sendMessage?(
    sender: AgentLike,
    targetId: string,
    content: ContentBlock[],
    options?: { readonly signal: AbortSignal },
  ): Promise<void>
  listDescendants?(rootSessionId: string, signal?: AbortSignal): Promise<readonly unknown[]>
}

export interface SandboxPolicyLike {
  readonly workspaceRoot?: string
  registerWritableRoot(session: SessionLike, directory: string): () => void
}

export interface TeamTaskViewLike {
  readonly id: string
  readonly revision: number
  readonly subject: string
  readonly description: string
  readonly status: 'pending' | 'in_progress' | 'completed' | 'deleted'
  readonly writeScopes?: readonly string[]
}

export interface TeamServiceLike {
  isEnabled(caller: AgentLike): boolean
  setEnabled(agent: AgentLike, enabled: boolean, signal?: AbortSignal): Promise<void>
  createTask(
    caller: AgentLike,
    request: {
      readonly subject: string
      readonly description: string
      readonly blockedBy?: readonly string[]
      readonly writeScopes?: readonly string[]
    },
    signal?: AbortSignal,
  ): Promise<TeamTaskViewLike>
  updateTask?(
    caller: AgentLike,
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<TeamTaskViewLike>
  listTasks?(caller: AgentLike): TeamTaskViewLike[]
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

export type HostApprovalPolicy = 'ask' | 'never'

export interface HostApprovalRequest {
  readonly agent: AgentLike
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  readonly signal?: AbortSignal
}

/** Structural contract for DSH 0.4 `ApprovalService` (`ctx.get('approval')`). */
export interface ApprovalServiceLike {
  readonly config?: { readonly policy?: HostApprovalPolicy }
  overrideOf?(session: SessionLike): HostApprovalPolicy | undefined
  effectivePolicy?(session: SessionLike): HostApprovalPolicy
  request(req: HostApprovalRequest): Promise<string>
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

export interface LoggerLike {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
  debug(...args: unknown[]): void
  extend?(namespace: string): LoggerLike
}

export interface HiveContextLike {
  readonly subagents: SubagentRuntimeLike
  readonly tools: ToolsServiceLike
  readonly sandboxPolicy: SandboxPolicyLike
  readonly sessions: SessionStoreLike
  readonly bunnyGuard: BunnyGuardService
  readonly storageDomain: DomainFacilityLike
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
// `@dsh-bunny/hive` Configuration Types
// ---------------------------------------------------------------------------

/** Live-resolved plain values of `@dsh-bunny/hive` plugin configuration. */
export interface ResolvedConfig {
  readonly maxSeatsPerRoom: number
  readonly independentThinkToolAllowlist: readonly string[]
  readonly approvalRelayTimeoutMs: number
  readonly enforceSeatWriteScope: boolean
  readonly escalateChildApprovalsToIm: boolean
  readonly maxRetainedRooms: number
}

/** Cordis schema-resolved Config with `.volatile()` handles on all 6 live-editable fields. */
export interface Config {
  maxSeatsPerRoom: Volatile<number>
  independentThinkToolAllowlist: Volatile<string[]>
  approvalRelayTimeoutMs: Volatile<number>
  enforceSeatWriteScope: Volatile<boolean>
  escalateChildApprovalsToIm: Volatile<boolean>
  maxRetainedRooms: Volatile<number>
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
// Hive Room, Seat, and Approval Relay Domain Types
// ---------------------------------------------------------------------------

export type HiveRoomMode = 'split-work' | 'think-independently'

export type SeatStatus = 'pending' | 'running' | 'completed' | 'error' | 'aborted'

export type ApprovalTicketStatus = 'pending' | 'approved' | 'denied' | 'timed_out' | 'cancelled'

export type ApprovalDecision = 'allow-once' | 'deny'

export interface SeatSpec {
  readonly seatId: string
  readonly childSessionId: string
  readonly subagentName: string
  readonly prompt: string
  readonly angle?: string
  /** Optional LLM provider route override forwarded via DSH `agentOptions.provider`. */
  readonly provider?: string
  /** Optional LLM model identifier override forwarded via DSH `agentOptions.model`. */
  readonly model?: string
  /** Resolved allowlist applied to the seat, or omitted when only delegation tools are denied. */
  readonly allowedTools?: readonly string[]
  /** Normalized absolute writable roots enforced for this seat (`[]` for read-only / think-independently). */
  readonly writeScopes: readonly string[]
  /** Tool names (or wildcards) that suspend in `tools/pre-execute` for unified Lead/human approval relay. */
  readonly approvalRequiredTools: readonly string[]
  /** Whether shell execution tools are permitted on a write-scoped seat (auto-routed via approval relay). */
  readonly allowUnsandboxedShell?: boolean
  readonly teamTaskId?: string
  readonly teamTaskRevision?: number
  readonly status: SeatStatus
  readonly stopReason?: string
  readonly outputText?: string
  readonly diagnostic?: string
  readonly tainted?: boolean
  readonly taintSources?: readonly string[]
}

export interface ApprovalTicket {
  readonly ticketId: string
  readonly roomId: string
  readonly seatId: string
  readonly childSessionId: string
  readonly toolName: string
  readonly argumentsPreview: string
  readonly status: ApprovalTicketStatus
  readonly createdAt: number
  readonly resolvedAt?: number
  readonly requestReason?: string
  readonly resolutionReason?: string
}

export interface HiveRoomRecord {
  readonly roomId: string
  readonly roomName: string
  readonly leadSessionId: string
  readonly mode: HiveRoomMode
  readonly topic?: string
  readonly seats: readonly SeatSpec[]
  readonly pendingApprovals: readonly ApprovalTicket[]
  readonly createdAt: number
  readonly updatedAt: number
}

// ---------------------------------------------------------------------------
// Tool & Service Request / Response Contracts
// ---------------------------------------------------------------------------

export interface SplitWorkSeatInput {
  readonly seat_id: string
  readonly prompt: string
  readonly provider?: string
  readonly model?: string
  readonly allowed_tools?: readonly string[]
  readonly write_scopes?: readonly string[]
  readonly approval_required_tools?: readonly string[]
  readonly allow_unsandboxed_shell?: boolean
}

export interface SplitWorkRequest {
  readonly room_name: string
  readonly seats: readonly SplitWorkSeatInput[]
  readonly wait?: boolean
}

export interface SplitWorkSeatResult {
  readonly seatId: string
  readonly childSessionId: string
  readonly subagentName: string
  readonly provider?: string
  readonly model?: string
  readonly status: SeatStatus
  readonly writeScopes: readonly string[]
  readonly allowedTools?: readonly string[]
  readonly allowUnsandboxedShell?: boolean
  readonly teamTaskId?: string
  readonly stopReason?: string
  readonly outputText?: string
  readonly diagnostic?: string
  readonly tainted?: boolean
  readonly taintSources?: readonly string[]
}

export interface SplitWorkResponse {
  readonly roomId: string
  readonly roomName: string
  readonly mode: 'split-work'
  readonly waited: boolean
  readonly seats: readonly SplitWorkSeatResult[]
}

export interface ThinkPerspectiveInput {
  readonly seat_id: string
  readonly angle: string
  readonly prompt?: string
  readonly provider?: string
  readonly model?: string
}

export interface ThinkIndependentlyRequest {
  readonly room_name: string
  readonly topic: string
  readonly perspectives: readonly ThinkPerspectiveInput[]
  readonly wait?: boolean
}

export interface ThinkPerspectiveStructuredOutput {
  readonly stance?: string
  readonly confidence?: number | string
  readonly keyEvidence?: readonly string[]
  readonly risks?: readonly string[]
}

export interface ThinkSynthesisMeta {
  readonly totalSeats: number
  readonly completedSeats: number
  readonly taintedSeats: number
  readonly distinctModels: readonly string[]
}

export interface ThinkSynthesisDisagreementPosition {
  readonly seatId: string
  readonly stance: string
  readonly confidence?: number | string
}

export interface ThinkSynthesisDisagreementPoint {
  readonly dimension: string
  readonly positions: readonly ThinkSynthesisDisagreementPosition[]
}

export interface ThinkSynthesisHighConfidenceFinding {
  readonly seatId: string
  readonly stance: string
  readonly keyEvidence: readonly string[]
  readonly confidence: number | string
}

export interface ThinkSynthesisMatrix {
  readonly consensusPoints: readonly string[]
  readonly disagreementPoints: readonly ThinkSynthesisDisagreementPoint[]
  readonly highConfidenceFindings: readonly ThinkSynthesisHighConfidenceFinding[]
  readonly combinedRisks: readonly string[]
  readonly modelDiversity: readonly string[]
  readonly hasDivergentStances: boolean
}

export interface ThinkPerspectiveResult {
  readonly seatId: string
  readonly angle: string
  readonly childSessionId: string
  readonly subagentName: string
  readonly provider?: string
  readonly model?: string
  readonly status: SeatStatus
  readonly stopReason?: string
  readonly conclusion?: string
  readonly structured?: ThinkPerspectiveStructuredOutput
  readonly diagnostic?: string
  readonly tainted?: boolean
  readonly taintSources?: readonly string[]
}

export interface ThinkIndependentlyResponse {
  readonly roomId: string
  readonly roomName: string
  readonly topic: string
  readonly mode: 'think-independently'
  readonly waited: boolean
  readonly toolAllowlist: readonly string[]
  readonly perspectives: readonly ThinkPerspectiveResult[]
  readonly synthesisMeta: ThinkSynthesisMeta
  readonly synthesisMatrix: ThinkSynthesisMatrix
}

export interface SeatApproveRequest {
  readonly ticket_id: string
  readonly decision: ApprovalDecision
  readonly reason?: string
}

export interface SeatApproveResponse {
  readonly ticketId: string
  readonly roomId: string
  readonly seatId: string
  readonly childSessionId: string
  readonly toolName: string
  readonly decision: ApprovalDecision
  readonly status: 'approved' | 'denied'
  readonly resolvedAt: number
  readonly reason?: string
}

export interface SeatBinding {
  readonly roomId: string
  readonly roomName: string
  readonly leadSessionId: string
  readonly mode: HiveRoomMode
  readonly seat: SeatSpec
}

// ---------------------------------------------------------------------------
// Public Cordis Service Interface
// ---------------------------------------------------------------------------

export interface BunnyHiveService {
  /** Return the persisted Hive room record for `roomId`, if any. */
  getRoom(roomId: string): HiveRoomRecord | undefined

  /** List persisted Hive rooms, optionally filtered by Lead session or room mode. */
  listRooms(filter?: { readonly leadSessionId?: string; readonly mode?: HiveRoomMode }): HiveRoomRecord[]

  /** Look up the Hive seat binding associated with a child session id, if any. */
  getSeatBySession(sessionId: string): SeatBinding | undefined

  /** List pending approval tickets across all rooms or for a single `roomId`. */
  listPendingApprovals(roomId?: string): ApprovalTicket[]

  /** Return a specific approval ticket by `ticketId`, if tracked. */
  getApprovalTicket(ticketId: string): ApprovalTicket | undefined

  /** Resolve a pending child seat approval ticket (`'allow-once' | 'deny'`), unblocking its suspended `tools/pre-execute`. */
  resolveApproval(request: SeatApproveRequest): Promise<SeatApproveResponse>

  /** Launch a `split-work` Hive room with disjoint write scopes and per-seat tool/sandbox boundaries. */
  splitWork(leadAgent: AgentLike, request: SplitWorkRequest, signal: AbortSignal): Promise<SplitWorkResponse>

  /** Launch a `think-independently` Hive room with isolated read-only seats and zero shared history. */
  thinkIndependently(
    leadAgent: AgentLike,
    request: ThinkIndependentlyRequest,
    signal: AbortSignal,
  ): Promise<ThinkIndependentlyResponse>

  /**
   * Prune excess settled Hive rooms exceeding `maxRetainedRooms` (strictly preserving active rooms
   * and rooms with pending approval tickets). Returns the number of evicted rooms.
   */
  pruneRooms(): Promise<number>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    bunnyHive: BunnyHiveService
  }
}
