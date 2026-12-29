/**
 * Structural TypeScript contracts mirroring DeepSeek Harness 0.4.0-alpha.1.
 *
 * Kept dependency-free of `@deepseek-ai/dsh-*` so Layer 1 tests and standalone
 * builds work cleanly offline/online without requiring unpublished 0.4.0 DSH
 * npm packages, while remaining 100% structurally compatible at runtime inside
 * real DSH 0.4.0-alpha.1.
 *
 * @module @dsh-bunny/test-utils/dsh-types
 */

import type { ZodType } from 'zod'

// ---------------------------------------------------------------------------
// Volatile config
// ---------------------------------------------------------------------------

export type VolatileSnapshot<T> = T extends object
  ? { readonly [K in keyof T]: VolatileSnapshot<T[K]> }
  : T

export interface Volatile<T> {
  get(): VolatileSnapshot<T>
}

export interface VolatileHandle<T> extends Volatile<T> {
  set(next: T): void
}

export type MaybeVolatile<T> = Volatile<T> | T

export type UnwrapVolatile<T> =
  T extends Volatile<infer U>
    ? U
    : T extends readonly (infer Item)[]
      ? UnwrapVolatile<Item>[]
      : T extends object
        ? { [K in keyof T]: UnwrapVolatile<T[K]> }
        : T

// ---------------------------------------------------------------------------
// JSON & Message Vocabulary
// ---------------------------------------------------------------------------

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | JsonArray
export type JsonObject = { [key: string]: JsonValue }
export type JsonArray = JsonValue[]

export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

export interface ReasoningBlock {
  readonly type: 'reasoning'
  readonly text: string
}

export interface ToolCallBlock {
  readonly type: 'tool-call'
  readonly id: string
  readonly name: string
  readonly arguments: string
}

export type ContentBlock =
  | TextBlock
  | ReasoningBlock
  | ToolCallBlock
  | { readonly type: string; readonly [key: string]: unknown }

export interface MessageSource {
  readonly kind: string
  readonly [key: string]: unknown
}

export interface MessageBase {
  readonly id: string
  readonly content: readonly ContentBlock[]
  readonly source: MessageSource
}

export interface UserMessage extends MessageBase {
  readonly role: 'user'
}

export interface SystemMessage extends MessageBase {
  readonly role: 'system'
}

export interface DeveloperMessage extends MessageBase {
  readonly role: 'developer'
}

export interface AssistantMessage extends MessageBase {
  readonly role: 'assistant'
}

export interface ToolResultMessage extends MessageBase {
  readonly role: 'tool'
  readonly toolCallId: string
  readonly isError?: boolean
}

export type Message =
  | SystemMessage
  | DeveloperMessage
  | UserMessage
  | AssistantMessage
  | ToolResultMessage

// ---------------------------------------------------------------------------
// LLM & Model Vocabulary
// ---------------------------------------------------------------------------

export interface LlmFailure {
  readonly message: string
  readonly code: string
  readonly status?: number
  readonly providerRetryAfterMs?: number
  readonly requestId?: string
  readonly traceId?: string
  readonly offloadImages?: number
}

export type FinishReason =
  | { readonly kind: 'stop' }
  | { readonly kind: 'tool-calls' }
  | { readonly kind: 'max-tokens'; readonly maxTokens?: number }
  | { readonly kind: 'refusal'; readonly message?: string }
  | { readonly kind: 'error'; readonly failure: LlmFailure }
  | { readonly kind: 'aborted'; readonly failure: LlmFailure }

export interface TokenUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
}

export interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface LlmCallConfig {
  readonly provider: string
  readonly model: string
  readonly maxTokens?: number
  readonly reasoningEffort?: string
  readonly [key: string]: unknown
}

export interface ResolvedRetryPolicy {
  readonly maxRetries: number
  readonly initialDelayMs: number
  readonly maxDelayMs: number
  readonly [key: string]: unknown
}

export interface LlmModelContext {
  readonly contextWindow: number
}

export interface LlmResolvedModelInfo {
  readonly id: string
  readonly provider?: string
  readonly context?: LlmModelContext
  readonly defaultMaxTokens?: number
  readonly [key: string]: unknown
}

export interface LlmService {
  resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo>
}

// ---------------------------------------------------------------------------
// Session Vocabulary
// ---------------------------------------------------------------------------

export type SessionId = string
export type SessionSeq = number
export type SessionStartSource = 'startup' | 'resume' | 'clear' | 'compact'

export interface SessionHeader {
  readonly id: SessionId
  readonly cwd?: string
  readonly agentPreset?: string
  readonly parentSession?: SessionId
  readonly origin?: 'user' | 'subagent' | string
  readonly delegationDepth?: number
  readonly [key: string]: unknown
}

export interface SessionEvent<T extends string = string, D = Record<string, unknown>> {
  readonly seq: SessionSeq
  readonly type: T
  readonly data: D
  readonly time?: number
  readonly surfaceOp?: 'append' | { readonly op: 'replace'; readonly startSeq: SessionSeq; readonly endSeq: SessionSeq }
  readonly sourceEventSeqs?: readonly SessionSeq[]
}

export interface SessionSurface {
  readonly nodes: readonly SessionSeq[]
}

export interface Session {
  readonly id: SessionId
  readonly header: SessionHeader
  readonly seq: SessionSeq
  readonly surface: SessionSurface
  ownEvents(): readonly SessionEvent[]
  eventAt(seq: SessionSeq): SessionEvent | undefined
  append(
    type: string,
    data: Record<string, unknown>,
    meta?: {
      surfaceOp?: 'append' | { readonly op: 'replace'; readonly startSeq: SessionSeq; readonly endSeq: SessionSeq }
      sourceEventSeqs?: readonly SessionSeq[]
    },
  ): SessionEvent
  deriveEventMessage(event: SessionEvent): Message
  deriveMessages(): readonly Message[]
}

export interface SessionStore {
  get(id: SessionId): Session | undefined
  list(): Session[]
  flush(session: Session): Promise<void>
}

// ---------------------------------------------------------------------------
// Agent Vocabulary
// ---------------------------------------------------------------------------

export type AgentStatus = 'idle' | 'running'
export type InboxTarget = 'next-turn' | 'next-step'
export type AgentCancelCause = string

export interface AgentOptions {
  provider?: string
  model?: string
  reasoningEffort?: string | undefined
  maxTokens?: number
  subagentDepth?: number
  [key: string]: unknown
}

export interface CancelOptions {
  keepInbox?: boolean | undefined
}

export interface AgentModelControl {
  current(): Readonly<ModelSelection> | undefined
  select(selection: Readonly<ModelSelection>): void
}

export interface AgentInbox {
  readonly nextTurn: readonly UserMessage[]
  readonly nextStep: readonly UserMessage[]
  clear(): void
  append(target: InboxTarget, message: UserMessage): void
  prepend(target: InboxTarget, message: UserMessage): void
  replace(messageId: string, newMessage: UserMessage): boolean
  remove(messageId: string): boolean
  splice(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
  ): UserMessage[]
}

export interface Agent {
  readonly id: SessionId
  readonly options: AgentOptions
  readonly session: Session
  readonly model: AgentModelControl
  readonly inbox: AgentInbox
  readonly status: AgentStatus
  readonly ctx: MockContextLike
  cancel(cause: AgentCancelCause, options?: CancelOptions): void
  whenIdle(): Promise<void>
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
  wake(): void
  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void
  followup(message: UserMessage): void
  steer(message: UserMessage): void
  inject(message: UserMessage): void
}

export interface AgentHandle {
  readonly agent: Agent
  dispose(): Promise<void>
}

export interface CreateAgentOptions {
  readonly sessionId?: SessionId
  readonly agentOptions?: AgentOptions
  readonly meta?: Pick<SessionHeader, 'cwd' | 'agentPreset' | 'parentSession' | 'origin' | 'delegationDepth'>
  readonly setup?: (ctx: MockContextLike) => void | Promise<void>
  readonly signal?: AbortSignal
}

export interface AgentRegistry {
  create(options?: CreateAgentOptions): Promise<AgentHandle>
  get(id: SessionId): Agent | undefined
  list(): Agent[]
}

export type PreStepDecision =
  | { readonly kind: 'reject' }
  | {
    readonly kind: 'enter'
    readonly messages: UserMessage[]
    readonly startsRequestSeries?: true
  }

export interface PreStepPayload {
  readonly agent: Agent
  readonly messages: UserMessage[]
  readonly turn: number
  readonly step: number
  readonly signal: AbortSignal
  readonly modelSelection: Readonly<ModelSelection>
}

export type RequestFinishAction =
  | { readonly kind: 'retry'; readonly beforeResend?: () => Promise<void> }
  | undefined

export interface RequestFinishPayload {
  readonly agent: Agent
  readonly turn: number
  readonly step: number
  readonly attemptId: string
  readonly config: Readonly<LlmCallConfig>
  readonly reason: FinishReason
  readonly usage?: Readonly<TokenUsage>
  readonly startTime: number
  readonly endTime: number
  readonly retryPolicy: ResolvedRetryPolicy | undefined
  readonly signal: AbortSignal
}

export type RequestErrorAction =
  | { readonly kind: 'retry' }
  | undefined

export interface RequestErrorPayload {
  readonly agent: Agent
  readonly turn: number
  readonly step: number
  readonly provider?: string
  readonly failure?: Partial<LlmFailure>
  readonly error?: Partial<LlmFailure>
  readonly retryPolicy?: ResolvedRetryPolicy | undefined
  readonly signal?: AbortSignal
}

export interface TurnStoppingPayload {
  readonly agent: Agent
  readonly turn: number
  readonly signal: AbortSignal
}

// ---------------------------------------------------------------------------
// Tools Vocabulary
// ---------------------------------------------------------------------------

export interface ToolSchema {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export interface ToolOutputDefinition {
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

export interface ToolExecutionInput {
  readonly callId: string
  readonly rootCallId?: string
  readonly name: string
  readonly schema?: ToolSchema
  readonly arguments: unknown
  readonly agent?: Agent
  readonly parent?: { readonly token: symbol; readonly host?: { readonly id: string; readonly cwd?: string } }
  readonly signal: AbortSignal
}

export interface ToolExecution extends ToolExecutionInput {
  readonly rootCallId: string
  readonly token: symbol
  readonly definition?: ToolDefinition
  readonly host?: { readonly id: string; readonly cwd?: string }
}

export interface ToolDispatchExecution extends Omit<ToolExecution, 'signal'> {
  signal: AbortSignal
}

export interface ToolRunContext extends ToolExecution {
  deferContext(context: UserMessage): void
  concludeTurn(): void
}

export interface ToolDefinition extends ToolSchema {
  readonly output?: ToolOutputDefinition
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

export interface ToolsService {
  register(tool: ToolDefinition): () => void
  restrict(filter: ToolRestriction): () => void
  guard(guard: ToolGuard): () => void
  checkGuards(exec: ToolExecution): ToolGuardDenial | undefined
  get(name: string, scope?: object): ToolDefinition | undefined
  getAll(scope?: object): readonly ToolDefinition[]
  getRegistration(name: string, scope?: object): ToolDefinition | undefined
}

// ---------------------------------------------------------------------------
// SystemPrompt Vocabulary
// ---------------------------------------------------------------------------

export interface AssembleContext {
  readonly session?: Session
  readonly agent?: Agent
  readonly scope?: object
  readonly modelSelection?: Readonly<ModelSelection>
  readonly signal?: AbortSignal
}

export interface PromptSection {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: AssembleContext) => string)
  readonly interpolate?: boolean
  readonly complete?: boolean
  readonly replacement?: string
  readonly retirement?: string
}

export interface PromptContext {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: AssembleContext) => string)
  readonly interpolate?: boolean
  readonly required?: boolean
}

export interface AssembledSection {
  order: number
  name: string
  text: string
  interpolate?: boolean
  complete?: boolean
  replacement?: string
  retire?: boolean
}

export interface AssembledContext {
  name: string
  text: string
  interpolate?: boolean
}

export interface PromptPresentation {
  sections: AssembledSection[]
  contexts: AssembledContext[]
  variables: Record<string, string | undefined>
}

export interface PromptAssembly extends PromptPresentation {
  tools: ToolSchema[]
}

export interface SystemPromptService {
  section(def: PromptSection): () => void
  context(def: PromptContext): () => void
  getSectionOrder(name: string): number
  getContextOrder(name: string): number
  assemble(context?: AssembleContext): Promise<PromptAssembly>
  refreshContext(assembly: PromptAssembly, context?: AssembleContext): Promise<PromptAssembly>
}

// ---------------------------------------------------------------------------
// Storage Domain Vocabulary
// ---------------------------------------------------------------------------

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

export interface DomainChangedBase {
  readonly domain: string
  readonly table: string
  readonly key: string
}

export interface DomainChangedPut extends DomainChangedBase {
  readonly operation: 'put'
  readonly value: unknown
}

export interface DomainChangedDeleted extends DomainChangedBase {
  readonly operation: 'deleted'
  readonly value?: never
}

export type DomainChanged = DomainChangedPut | DomainChangedDeleted

export interface DomainFacility {
  open<S extends DomainSpec>(spec: S): Promise<Domain<S>>
}

// ---------------------------------------------------------------------------
// TokenMeter, ToolResultPruner & Compaction Vocabulary
// ---------------------------------------------------------------------------

export type TokenMeasurementBaseline =
  | { readonly kind: 'none'; readonly tokens: 0 }
  | { readonly kind: 'estimated'; readonly tokens: number }
  | { readonly kind: 'usage'; readonly tokens: number; readonly usage: Readonly<TokenUsage> }

export interface TokenSurfaceNode {
  readonly seq: SessionSeq
  readonly tokens: number
  readonly heuristicTokens: number
}

export interface TokenMeasurement {
  readonly logRevision: number
  readonly baseline: TokenMeasurementBaseline
  readonly surfaceDeltaTokens: number
  readonly totalTokens: number
  readonly surfaceTokens: number
  readonly nodes: readonly TokenSurfaceNode[]
}

export interface TokenMeterService {
  measure(session: Session, requestHeader?: unknown): TokenMeasurement
  contextPressure(session: Session): { readonly pressureTokens?: number; readonly contextWindow?: number }
  estimateMessage(message: Message): number
}

export interface PrunedEntry {
  readonly originalSeq: SessionSeq
  readonly replacementSeq: SessionSeq
  readonly callId: string
  readonly charsBefore: number
  readonly charsAfter: number
}

export interface PruneResult {
  readonly pruned: PrunedEntry[]
  readonly charsRemoved: number
}

export interface ToolResultPrunerService {
  measureContent(blocks: readonly ContentBlock[]): number
  pruneContent(
    blocks: readonly ContentBlock[],
    limits?: { thresholdChars: number; headChars: number; tailChars: number },
  ): ContentBlock[] | null
  pruneSession(session: Session): PruneResult
}

export type CompactionTrigger = 'pressure' | 'context-overflow'

export interface CompactionResult {
  readonly compacted: boolean
  readonly startSeq: SessionSeq
  readonly endSeq: SessionSeq
  readonly summary?: string
  readonly tokensBefore?: number
  readonly tokensAfter?: number
}

export interface CompactionService {
  compactIfNeeded(
    agent: { session: Session; options: { provider?: string; model?: string } },
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null>
  compactNow(
    agent: { session: Session; options: { provider?: string; model?: string }; runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> },
    signal: AbortSignal,
    sourceCommandId?: string,
  ): Promise<CompactionResult | null>
  compactRegion(
    start: SessionSeq,
    end: SessionSeq,
    agent: { session: Session; options: { provider?: string; model?: string } },
    signal?: AbortSignal,
  ): Promise<CompactionResult>
}

// ---------------------------------------------------------------------------
// Subagent Vocabulary
// ---------------------------------------------------------------------------

export type SubagentStopReason = 'completed' | 'aborted' | 'error' | 'max-tokens' | 'refusal' | (string & {})

export interface SubagentResult {
  readonly output: readonly ContentBlock[]
  readonly diagnostic?: string
  readonly stopReason: SubagentStopReason
}

export interface SubagentActivationSpec {
  readonly provider: string
  readonly label: string
  readonly name?: string
  readonly childId?: SessionId
  readonly cwd?: string
  readonly agentPreset?: string
  readonly prompt: ContentBlock[]
  readonly parent: Agent
  readonly signal: AbortSignal
  readonly delivery: 'parent' | 'caller'
  readonly agentOptions?: AgentOptions
  readonly maxDepth?: number
}

export interface SubagentActivation {
  readonly childId: SessionId
  readonly name: string
  readonly messageId?: string
  readonly result: Promise<SubagentResult>
  dispose(): Promise<void>
}

export interface SubagentRunInfo {
  readonly runId: string
  readonly provider: string
  readonly parentSessionId: SessionId
  readonly id: SessionId
  readonly local: boolean
}

export interface SubagentRunEndInfo extends SubagentRunInfo {
  readonly stopReason: SubagentStopReason
  readonly lastAssistantMessage?: readonly ContentBlock[]
}

export interface SubagentDescendantListEntry {
  readonly id: SessionId
  readonly name: string
  readonly parentSessionId: SessionId
  readonly status: 'running' | 'idle' | 'settled'
  readonly depth: number
}

export interface SubagentRuntimeService {
  readonly maxActiveSubagents: number
  resolveMaxDepth(configured?: number | 'provider-managed'): number | undefined
  startActivation(spec: SubagentActivationSpec): Promise<SubagentActivation>
  rootOf(caller: Agent): Agent
  waitForTreeWork(root: Agent): Promise<boolean>
  sendMessage(
    sender: Agent,
    targetId: SessionId,
    content: ContentBlock[],
    options?: { readonly signal: AbortSignal },
  ): Promise<void>
  listDescendants(rootSessionId: SessionId, signal?: AbortSignal): Promise<SubagentDescendantListEntry[]>
}

// ---------------------------------------------------------------------------
// Sandbox Policy Vocabulary
// ---------------------------------------------------------------------------

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export interface SandboxExecutionPolicy {
  readonly mode: SandboxMode
  readonly workspaceRoot: string
  readonly additionalWritableRoots?: readonly string[]
  readonly sessionId?: SessionId
}

export interface SandboxPolicyRequest {
  readonly session?: Session
  readonly mode?: SandboxMode
  readonly parent?: symbol
}

export interface SandboxPolicyService {
  readonly defaultMode: SandboxMode
  readonly workspaceRoot: string
  readonly additionalWritableRoots: readonly string[] | undefined
  registerExecutionMode(token: symbol, mode: SandboxMode): () => void
  registerWritableRoot(session: Session, directory: string): () => void
  resolve(request?: SandboxPolicyRequest): SandboxExecutionPolicy
  overrideOf(session: Session): SandboxMode | undefined
}

// ---------------------------------------------------------------------------
// WorkspaceChanges Vocabulary
// ---------------------------------------------------------------------------

export interface WorkspaceChangedFile {
  readonly path: string
  readonly display: string
  readonly added: number
  readonly deleted: number
  readonly binary?: true
  readonly oversized?: true
}

export interface WorkspaceChangesSummary {
  readonly turn: number
  readonly cwd: string
  readonly files: WorkspaceChangedFile[]
  readonly total: number
  readonly added: number
  readonly deleted: number
  readonly snapshot?: { readonly before: string; readonly after: string }
}

export interface WorkspaceDiffHunk {
  readonly oldStart: number
  readonly oldLines: number
  readonly newStart: number
  readonly newLines: number
  readonly lines: string[]
}

export type WorkspaceFileDiff =
  | {
    readonly kind: 'text'
    readonly path: string
    readonly display: string
    readonly before: boolean
    readonly after: boolean
    readonly hunks: WorkspaceDiffHunk[]
    readonly coarse: boolean
  }
  | { readonly kind: 'binary'; readonly path: string; readonly display: string }
  | { readonly kind: 'oversized'; readonly path: string; readonly display: string }

export interface WorkspaceChangesService {
  summary(sessionId: SessionId, seq: number): WorkspaceChangesSummary | undefined
  diff(sessionId: SessionId, seq: number, index: number, signal: AbortSignal): Promise<WorkspaceFileDiff | undefined>
}

// ---------------------------------------------------------------------------
// IM Vocabulary
// ---------------------------------------------------------------------------

export type ImReceiptStatus = 'pending' | 'confirmed' | 'failed' | 'uncertain' | 'partial'

export interface ImReceiptRecord {
  readonly operationId: string
  readonly status: ImReceiptStatus
  readonly chatKey?: string
  readonly messageIds?: readonly string[]
  readonly error?: string
  readonly updatedAt: number
}

export interface ImSendResult {
  readonly status: 'sent' | 'confirmed' | 'dropped' | 'failed'
  readonly messageIds?: readonly string[]
  readonly error?: string
  readonly dropped?: true
}

export interface ImSendMarkdownContext {
  readonly chatKey: string
  text: string
  readonly session?: SessionId
  readonly operationId?: string
}

export interface ImPublishContext {
  readonly chatKey: string
  readonly content: unknown
  readonly session?: SessionId
  readonly operationId?: string
}

export interface ImBeforeSendOutgoing {
  readonly chat: string
  readonly options: Readonly<{ session?: SessionId; operationId?: string }>
  readonly original: unknown
  content: unknown
  drop?: string
}

export interface ImService {
  send(chatKey: string, content: unknown, options?: { session?: SessionId; operationId?: string }): Promise<ImSendResult>
  sendMarkdown?(chatKey: string, text: string, options?: { session?: SessionId; operationId?: string }): Promise<ImSendResult>
  getReceipt?(operationId: string): ImReceiptRecord | undefined
}

// ---------------------------------------------------------------------------
// Agent Teams Vocabulary
// ---------------------------------------------------------------------------

export interface CreateTeamTaskRequest {
  readonly subject: string
  readonly description?: string
  readonly blockedBy?: readonly string[]
  readonly writeScopes?: readonly string[]
  readonly owner?: string
}

export interface UpdateTeamTaskRequest {
  readonly id: string
  readonly expectedRevision?: number
  readonly status?: 'pending' | 'in_progress' | 'completed' | 'deleted'
  readonly owner?: string
  readonly subject?: string
  readonly description?: string
  readonly writeScopes?: readonly string[]
}

export interface TeamTaskView {
  readonly id: string
  readonly revision: number
  readonly subject: string
  readonly description: string
  readonly status: 'pending' | 'in_progress' | 'completed' | 'deleted'
  readonly owner?: string
  readonly blockedBy: readonly string[]
  readonly writeScopes: readonly string[]
  readonly createdAt: number
  readonly updatedAt: number
}

export interface TeamService {
  isEnabled(caller: Agent): boolean
  setEnabled(agent: Agent, enabled: boolean, signal?: AbortSignal): Promise<void>
  createTask(caller: Agent, request: CreateTeamTaskRequest, signal?: AbortSignal): Promise<TeamTaskView>
  getTask(caller: Agent, id: string): TeamTaskView
  listTasks(caller: Agent): TeamTaskView[]
  updateTask(caller: Agent, request: UpdateTeamTaskRequest, signal?: AbortSignal): Promise<TeamTaskView>
}

// ---------------------------------------------------------------------------
// Settings & Logger & Context Shape
// ---------------------------------------------------------------------------

export interface SettingsService {
  configure?(presentation: { auto?: boolean }, owner?: unknown): () => void
}

export interface MockLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
  debug(...args: unknown[]): void
  extend(namespace: string): MockLogger
}

export interface MockContextLike {
  on(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void
  once(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void
  emit(event: string, ...args: any[]): void
  serial(event: string, ...args: any[]): Promise<void>
  parallel(event: string, ...args: any[]): Promise<void>
  waterfall<R = any>(event: string, ...args: any[]): R
  effect(
    callback: () => void | (() => void | Promise<void>) | Generator<(() => void | Promise<void>) | void, void, unknown>,
    label?: string,
  ): () => void
  inject(deps: readonly string[] | Record<string, unknown>, callback: (ctx: any) => void | (() => void)): () => void
  get<T = any>(service: string): T | undefined
  provide(name: string, value: unknown, check?: () => boolean): () => void
  readonly reflect: { provide(name: string, value: unknown, check?: () => boolean): () => void }
  readonly logger: MockLogger
  readonly fiber: { uid: number | null; dispose(): Promise<void> }
  readonly scopeTarget?: object
  createScope(target: object): MockContextLike
  forScope(target: object): MockContextLike
  dispose(): Promise<void>
  [service: string]: any
}
