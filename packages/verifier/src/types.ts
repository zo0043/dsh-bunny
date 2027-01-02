/**
 * Public domain types, service interface, and structural DSH 0.4 host contracts
 * for `@dsh-bunny/verifier`.
 *
 * All DSH host interfaces are declared structurally so `@dsh-bunny/verifier`
 * builds and runs cleanly without runtime imports from unpublished
 * `@deepseek-ai/dsh-*` packages while remaining 100% compatible with
 * DeepSeek Harness 0.4.0-alpha.1.
 *
 * @module @dsh-bunny/verifier/types
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { BunnyStateService } from '@dsh-bunny/state'

// ---------------------------------------------------------------------------
// Verifier Domain Types
// ---------------------------------------------------------------------------

/** Trigger mode for automatic turn-stopping delivery verification. */
export type VerifierMode = 'always' | 'on-workspace-changes' | 'manual'

/** Isolation backend for the independent read-only Verifier agent. */
export type VerifierIsolation = 'ephemeral-agent' | 'subagent-caller'

/** Execution result of a single Step-1 deterministic check command. */
export interface DeterministicCheckResult {
  readonly command: string
  readonly exitCode: number | null
  readonly signal: string | null
  readonly timedOut: boolean
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
}

/** Severity level for a structured Step-2 verification finding. */
export type VerificationFindingSeverity = 'blocker' | 'warning' | 'nit'

/** Minimum finding severity threshold that triggers silent rework. */
export type ReworkSeverityThreshold = 'blocker' | 'warning'

/** Multi-aspect binary checks evaluated by the Step-2 Verifier. */
export interface VerificationAspects {
  readonly completeness: boolean
  readonly correctness: boolean
  readonly safety: boolean
}

/** Single structured finding produced by the Step-2 Verifier. */
export interface VerificationFinding {
  readonly severity: VerificationFindingSeverity
  readonly file?: string
  readonly line?: number
  readonly issue: string
  readonly requiredFix: string
}

/** Structured verdict produced by Step 1 (deterministic) or Step 2 (LLM verifier). */
export interface VerificationVerdict {
  readonly passed: boolean
  readonly issues: readonly string[]
  readonly requiredFixes: readonly string[]
  readonly aspects?: VerificationAspects
  readonly findings?: readonly VerificationFinding[]
  readonly source?: 'deterministic' | 'ephemeral-agent' | 'subagent-caller' | 'skipped'
  readonly rawOutput?: string
  readonly checkResults?: readonly DeterministicCheckResult[]
}

/** Aggregated evidence of workspace mutations and deliverables observed during a turn. */
export interface TurnChangeEvidence {
  readonly hasChanges: boolean
  readonly modifiedPaths: readonly string[]
  readonly presentedPaths: readonly string[]
  readonly workspaceSummary?: DshWorkspaceChangesSummary
  readonly diffs: readonly DshWorkspaceFileDiff[]
}

/** Optional overrides accepted by `BunnyVerifierService.verifyAgentTurn`. */
export interface VerifyTurnOptions {
  /** Pre-collected turn change evidence (avoids duplicate diff lookups). */
  readonly evidence?: TurnChangeEvidence
  /** When true, persist verdict into `ctx.bunnyState.setVerificationStatus`. */
  readonly updateLedger?: boolean
}

// ---------------------------------------------------------------------------
// Config Types
// ---------------------------------------------------------------------------

/** Live-editable Cordis plugin config schema shape (all fields `.volatile()`). */
export interface Config {
  enabled: Volatile<boolean>
  mode: Volatile<VerifierMode>
  isolation: Volatile<VerifierIsolation>
  maxSilentReworks: Volatile<number>
  readOnlyTools: Volatile<string[]>
  verifierProvider: Volatile<string | undefined>
  verifierModel: Volatile<string | undefined>
  checkCommands: Volatile<string[]>
  checkTimeoutMs: Volatile<number>
  blindToAssistantProse: Volatile<boolean>
  reworkOnSeverity: Volatile<ReworkSeverityThreshold>
  runChecksInParallel: Volatile<boolean>
}

/** Resolved plain-value snapshot of `@dsh-bunny/verifier` config. */
export interface ResolvedConfig {
  readonly enabled: boolean
  readonly mode: VerifierMode
  readonly isolation: VerifierIsolation
  readonly maxSilentReworks: number
  readonly readOnlyTools: readonly string[]
  readonly verifierProvider: string | undefined
  readonly verifierModel: string | undefined
  readonly checkCommands: readonly string[]
  readonly checkTimeoutMs: number
  readonly blindToAssistantProse: boolean
  readonly reworkOnSeverity: ReworkSeverityThreshold
  readonly runChecksInParallel: boolean
}

/** Accepts either a Cordis `Volatile<T>` handle or a plain value `T`. */
export type MaybeVolatile<T> = Volatile<T> | T

/**
 * Config input accepted by `apply()` and `readConfig()`: supports Cordis
 * per-field `Volatile<T>` objects, root `Volatile<Partial<ResolvedConfig>>`,
 * plain partial objects in Layer 1 tests, or `undefined`.
 */
export type ConfigInput =
  | Volatile<Partial<ResolvedConfig>>
  | {
    readonly enabled?: MaybeVolatile<boolean>
    readonly mode?: MaybeVolatile<VerifierMode>
    readonly isolation?: MaybeVolatile<VerifierIsolation>
    readonly maxSilentReworks?: MaybeVolatile<number>
    readonly readOnlyTools?: MaybeVolatile<readonly string[]>
    readonly verifierProvider?: MaybeVolatile<string | undefined>
    readonly verifierModel?: MaybeVolatile<string | undefined>
    readonly checkCommands?: MaybeVolatile<readonly string[]>
    readonly checkTimeoutMs?: MaybeVolatile<number>
    readonly blindToAssistantProse?: MaybeVolatile<boolean>
    readonly reworkOnSeverity?: MaybeVolatile<ReworkSeverityThreshold>
    readonly runChecksInParallel?: MaybeVolatile<boolean>
  }
  | undefined

// ---------------------------------------------------------------------------
// Public Cordis Service Interface
// ---------------------------------------------------------------------------

/**
 * Public Cordis service exposed as `ctx.bunnyVerifier`.
 */
export interface BunnyVerifierService {
  /**
   * Run two-step delivery verification (Step 1 deterministic commands +
   * Step 2 isolated read-only Verifier) for the given agent and turn.
   */
  verifyAgentTurn(
    agent: DshAgent,
    turn: number,
    signal?: AbortSignal,
    options?: VerifyTurnOptions,
  ): Promise<VerificationVerdict>

  /**
   * Parse raw LLM Verifier output (raw JSON, fenced JSON block, or embedded
   * JSON object) into a fail-closed {@link VerificationVerdict}.
   */
  parseVerificationVerdict(text: string): VerificationVerdict

  /** Whether `sessionId` currently belongs to an active Verifier session. */
  isVerifierSession(sessionId: string): boolean

  /** Current silent rework count recorded for `sessionId` in the open turn. */
  getReworkCount(sessionId: string): number

  /** Record external or child-seat workspace mutations onto a Lead session. */
  recordExternalMutation(sessionId: string, paths?: readonly string[]): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    bunnyVerifier: BunnyVerifierService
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
  readonly [key: string]: unknown
}

export interface DshModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface DshAgentOptions {
  provider?: string
  model?: string
  reasoningEffort?: string | undefined
  maxTokens?: number
  subagentDepth?: number
  [key: string]: unknown
}

export interface DshSessionHeader {
  readonly id: string
  readonly cwd?: string
  readonly agentPreset?: string
  readonly parentSession?: string
  readonly origin?: 'subagent' | 'side' | 'rewind' | string
  readonly delegationDepth?: number
  readonly [key: string]: unknown
}

export interface DshSessionEvent {
  readonly seq: number
  readonly type: string
  readonly data: Record<string, unknown>
  readonly time?: number
}

export interface DshSession {
  readonly id: string
  readonly header?: DshSessionHeader
  readonly seq?: number
  ownEvents?(): readonly DshSessionEvent[]
  eventAt?(seq: number): DshSessionEvent | undefined
  deriveMessages?(): readonly DshMessage[]
}

export interface DshAgentInbox {
  readonly nextTurn?: readonly DshUserMessage[]
  readonly nextStep?: readonly DshUserMessage[]
}

export interface DshAgent {
  readonly id: string
  readonly options?: DshAgentOptions
  readonly session: DshSession
  readonly status?: 'idle' | 'running'
  readonly model?: {
    current(): Readonly<DshModelSelection> | undefined
  }
  readonly inbox?: DshAgentInbox
  readonly ctx?: DshRuntimeContext
  cancel?(cause: string, options?: { keepInbox?: boolean }): void
  whenIdle?(): Promise<void>
  followup?(message: DshUserMessage): void
  steer(message: DshUserMessage): void
  /** Optional convenience method present in some custom test doubles. */
  prompt?(input: string | DshUserMessage, options?: { signal?: AbortSignal }): Promise<unknown>
}

export interface DshAgentHandle {
  readonly agent: DshAgent
  dispose(): Promise<void>
}

export interface DshCreateAgentOptions {
  readonly sessionId?: string
  readonly agentOptions?: DshAgentOptions
  readonly meta?: Pick<DshSessionHeader, 'cwd' | 'agentPreset' | 'parentSession' | 'origin' | 'delegationDepth'>
  readonly setup?: (agentCtx: DshRuntimeContext, agent?: DshAgent) => void | Promise<void>
  readonly signal?: AbortSignal
}

export interface DshAgentRegistry {
  create(options?: DshCreateAgentOptions): Promise<DshAgentHandle>
  get?(id: string): DshAgent | undefined
  list?(): DshAgent[]
  turnBoundaryOf?(session: DshSession): { readonly lastTurn: number; readonly openTurnStartSeq: number | null }
}

export interface DshSubagentResult {
  readonly output: readonly DshContentBlock[]
  readonly diagnostic?: string
  readonly stopReason: string
}

export interface DshSubagentActivationSpec {
  readonly provider: string
  readonly label: string
  readonly name?: string
  readonly childId?: string
  readonly cwd?: string
  readonly agentPreset?: string
  readonly prompt: DshContentBlock[]
  readonly parent: DshAgent
  readonly signal: AbortSignal
  readonly delivery: 'parent' | 'caller'
  readonly agentOptions?: DshAgentOptions
  readonly maxDepth?: number
}

export interface DshSubagentActivation {
  readonly childId: string
  readonly name: string
  readonly messageId?: string
  readonly result: Promise<DshSubagentResult>
  dispose(): Promise<void>
}

export interface DshSubagentRuntime {
  startActivation(spec: DshSubagentActivationSpec): Promise<DshSubagentActivation>
}

export interface DshWorkspaceChangedFile {
  readonly path: string
  readonly display: string
  readonly added: number
  readonly deleted: number
  readonly binary?: true
  readonly oversized?: true
}

export interface DshWorkspaceChangesSummary {
  readonly turn: number
  readonly cwd: string
  readonly files: readonly DshWorkspaceChangedFile[]
  readonly total: number
  readonly added: number
  readonly deleted: number
}

export interface DshWorkspaceDiffHunk {
  readonly oldStart: number
  readonly oldLines: number
  readonly newStart: number
  readonly newLines: number
  readonly lines: readonly string[]
}

export type DshWorkspaceFileDiff =
  | {
    readonly kind: 'text'
    readonly path: string
    readonly display: string
    readonly before: boolean
    readonly after: boolean
    readonly hunks: readonly DshWorkspaceDiffHunk[]
    readonly coarse: boolean
  }
  | { readonly kind: 'binary'; readonly path: string; readonly display: string }
  | { readonly kind: 'oversized'; readonly path: string; readonly display: string }

export interface DshWorkspaceChangesService {
  summary(sessionId: string, seq: number): DshWorkspaceChangesSummary | undefined
  diff?(sessionId: string, seq: number, index: number, signal: AbortSignal): Promise<DshWorkspaceFileDiff | undefined>
}

export interface DshToolRestriction {
  readonly allow?: readonly string[]
  readonly deny?: readonly string[]
}

export interface DshToolGuardDenial {
  readonly reason: string
  readonly info?: {
    readonly name: string
    readonly code: string
    readonly reason?: string
  }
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

export interface DshToolExecutionResult {
  readonly isError: boolean
  readonly value?: JsonValue
  readonly content: readonly DshContentBlock[]
}

export type DshToolGuard = (execution: Readonly<DshToolExecution>) => string | DshToolGuardDenial | undefined

export interface DshToolOutputDefinition {
  readonly schema: Record<string, unknown>
  render(args: unknown, value: JsonValue): DshContentBlock[]
  presentationMeta?(args: unknown, value: JsonValue): JsonValue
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

export interface DshToolsService {
  register(tool: DshToolDefinition): () => void
  restrict?(filter: DshToolRestriction): () => void
  guard?(guard: DshToolGuard): () => void
  getAll?(scope?: object): readonly DshToolDefinition[]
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

/** Minimal structural view of optional `@dsh-bunny/steward` service (`ctx.get('bunnySteward')`). */
export interface DshBunnyStewardServiceLike {
  wasSteeredInTurn?(sessionId: string, turn: number): boolean
}

/** Structural runtime view of a Cordis Context with DSH services mounted. */
export interface DshRuntimeContext {
  readonly agents: DshAgentRegistry
  readonly sessions?: unknown
  readonly tools: DshToolsService
  readonly bunnyState: BunnyStateService
  readonly settings?: DshSettingsService
  readonly logger: DshLogger
  readonly fiber?: unknown
  on(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void
  effect(callback: () => void | (() => void | Promise<void>), label?: string): () => void
  inject(deps: readonly string[], callback: (ctx: any) => void | (() => void)): (() => void) | { dispose?: () => void } | void
  get<T = unknown>(service: string): T | undefined
  provide(name: string, value: unknown): () => void
}

/** Helper to bridge typed Cordis `Context` and structural mock/host contexts. */
export type BunnyPluginContext = Context & DshRuntimeContext
