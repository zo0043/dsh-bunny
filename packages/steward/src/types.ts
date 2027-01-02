/**
 * Public domain types, service interface, and structural DSH 0.4 host contracts
 * for `@dsh-bunny/steward`.
 *
 * All DSH host interfaces are declared structurally so `@dsh-bunny/steward`
 * builds and runs cleanly without runtime imports from unpublished
 * `@deepseek-ai/dsh-*` packages while remaining 100% compatible with
 * DeepSeek Harness 0.4.0-alpha.1.
 *
 * @module @dsh-bunny/steward/types
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { BunnyStateService } from '@dsh-bunny/state'

// ---------------------------------------------------------------------------
// Steward Domain Types
// ---------------------------------------------------------------------------

/** Inbox gating strictness policy. */
export type InboxPolicy = 'permissive' | 'guarded' | 'strict'

/** 3-level Inbox gate classification outcome. */
export type InboxLevel = 'L0_PASS' | 'L1_ANNOTATE' | 'L2_BLOCK'

/** 3-level Outbox gate policy tier. */
export type OutboxLevel = 'L0' | 'L1' | 'L2'

/** Result of classifying an incoming `agent/pre-step` message batch. */
export interface InboxClassification {
  readonly level: InboxLevel
  readonly reason?: string
  readonly matchedPatterns?: readonly string[]
  readonly sources: readonly string[]
}

/** Result of classifying an outbound tool or IM publication target. */
export interface OutboxClassification {
  readonly level: OutboxLevel
  readonly matchedRule: string
  readonly isDeliverable: boolean
}

/** Optional call-context metadata used when classifying Outbox tools. */
export interface OutboxClassifyOptions {
  readonly args?: unknown
  readonly isSubagent?: boolean
}

/** Structural subset of `@dsh-bunny/guard`'s `BunnyGuardService` used for cross-plugin taint coordination. */
export interface BunnyGuardLike {
  markUntrustedInput?(sessionId: string, source: string): void
  isLethalTrifectaActive?(sessionId: string): boolean
}

/** Per-agent turn auto-nudge state tracked by the Always-On Steward. */
export interface StewardTurnState {
  readonly nudgesUsed: number
  readonly lastNudgedStepIds: readonly string[]
}

// ---------------------------------------------------------------------------
// Config Types
// ---------------------------------------------------------------------------

/** Live-editable Cordis plugin config schema shape (all 8 fields `.volatile()`). */
export interface Config {
  alwaysOn: Volatile<boolean>
  maxAutoNudgesPerTurn: Volatile<number>
  inboxPolicy: Volatile<InboxPolicy>
  outboxDefaultLevel: Volatile<OutboxLevel>
  outboxToolOverrides: Volatile<Record<string, OutboxLevel>>
  requireVerificationBeforeOutboxDeliverable: Volatile<boolean>
  enableSessionAllowlist: Volatile<boolean>
  maxInterruptionsPerHour: Volatile<number>
}

/** Resolved plain-value snapshot of `@dsh-bunny/steward` config. */
export interface ResolvedConfig {
  readonly alwaysOn: boolean
  readonly maxAutoNudgesPerTurn: number
  readonly inboxPolicy: InboxPolicy
  readonly outboxDefaultLevel: OutboxLevel
  readonly outboxToolOverrides: Readonly<Record<string, OutboxLevel>>
  readonly requireVerificationBeforeOutboxDeliverable: boolean
  readonly enableSessionAllowlist: boolean
  readonly maxInterruptionsPerHour: number
}

/** Value that may be wrapped in a Cordis `Volatile<T>` handle or supplied directly. */
export type MaybeVolatile<T> = Volatile<T> | T

/**
 * Config input accepted by `apply()` and `readConfig()`: supports Cordis
 * per-field `Volatile<T>` objects, root `Volatile<Partial<ResolvedConfig>>`,
 * or plain partial objects in Layer 1 tests.
 */
export type ConfigInput =
  | Volatile<Partial<ResolvedConfig>>
  | {
    readonly alwaysOn?: MaybeVolatile<boolean>
    readonly maxAutoNudgesPerTurn?: MaybeVolatile<number>
    readonly inboxPolicy?: MaybeVolatile<InboxPolicy>
    readonly outboxDefaultLevel?: MaybeVolatile<OutboxLevel>
    readonly outboxToolOverrides?: MaybeVolatile<Record<string, OutboxLevel>>
    readonly requireVerificationBeforeOutboxDeliverable?: MaybeVolatile<boolean>
    readonly enableSessionAllowlist?: MaybeVolatile<boolean>
    readonly maxInterruptionsPerHour?: MaybeVolatile<number>
  }
  | undefined

// ---------------------------------------------------------------------------
// Public Cordis Service Interface
// ---------------------------------------------------------------------------

/**
 * Public Cordis service exposed as `ctx.bunnySteward` for diagnostics,
 * verifier coordination (strict lock during rework windows and turn-steer sync),
 * adaptive scrutiny session allowlists, and testing.
 */
export interface BunnyStewardService {
  /** Read a live resolved snapshot of the plugin configuration. */
  getConfig(): ResolvedConfig
  /** Classify a proposed `agent/pre-step` message batch under the current inbox policy. */
  classifyInbox(messages: readonly DshUserMessage[], sessionId?: string): InboxClassification
  /** Classify a tool name (or IM publish channel) into L0/L1/L2 under current outbox rules. */
  classifyOutboxTool(toolName: string, options?: OutboxClassifyOptions): OutboxClassification
  /** Read the current turn auto-nudge counter and last nudged step IDs for a session/agent. */
  getTurnState(agentId: string): StewardTurnState
  /**
   * Return `true` if Always-On Steward synchronously steered `sessionId`
   * during the latest `agent/turn-stopping` check for `turn`.
   * Cleared on `agent/status` `'idle'`, `agent/disposed`, and `session/disposed`.
   */
  wasSteeredInTurn(sessionId: string, turn: number): boolean
  /** Explicitly enter or exit a strict inbox lock window (e.g. during silent rework). */
  setStrictLock(sessionId: string, locked: boolean): void
  /** Check whether a session is currently in a strict lock or failed-verification rework window. */
  isStrictLocked(sessionId: string): boolean
  /** Approve a tool name or `*`-glob pattern for the lifetime of `sessionId` (L1 allowlist). */
  approveToolForSession(sessionId: string, toolPattern: string): void
  /** Check whether `toolName` matches any session-scoped approval recorded for `sessionId`. */
  isApprovedForSession(sessionId: string, toolName: string): boolean
  /** Clear all session-scoped tool approvals recorded for `sessionId`. */
  clearSessionApprovals(sessionId: string): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    bunnySteward: BunnyStewardService
  }
}

// ---------------------------------------------------------------------------
// Minimal Structural DSH 0.4 Host Contracts
// ---------------------------------------------------------------------------

export interface DshContentBlock {
  readonly type: string
  readonly text?: string
  readonly [key: string]: unknown
}

export interface DshMessageSource {
  readonly kind: string
  readonly [key: string]: unknown
}

export interface DshUserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly DshContentBlock[]
  readonly source: DshMessageSource
}

export interface DshModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface DshSessionHeader {
  readonly id: string
  readonly cwd?: string
  readonly origin?: 'user' | 'subagent' | string
  readonly parentSession?: string
  readonly delegationDepth?: number
  readonly [key: string]: unknown
}

export interface DshSession {
  readonly id: string
  readonly header?: DshSessionHeader
}

export type DshAgentStatus = 'idle' | 'running'

export interface DshAgentOptions {
  readonly subagentDepth?: number
  readonly [key: string]: unknown
}

export interface DshAgent {
  readonly id: string
  readonly options?: DshAgentOptions
  readonly session: DshSession
  readonly status?: DshAgentStatus
  steer(message: DshUserMessage): void | Promise<void>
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
  readonly modelSelection?: Readonly<DshModelSelection>
}

export interface DshTurnStoppingPayload {
  readonly agent: DshAgent
  readonly turn: number
  readonly signal: AbortSignal
}

export interface DshAgentStatusPayload {
  readonly agent: DshAgent
  readonly status: DshAgentStatus
}

export interface DshAgentDisposedPayload {
  readonly agent: DshAgent
}

export interface DshToolErrorInfo {
  readonly name: string
  readonly code: string
  readonly reason?: string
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

export interface DshToolExecution {
  readonly callId: string
  readonly rootCallId?: string
  readonly name: string
  readonly arguments: unknown
  readonly agent?: DshAgent
  readonly signal: AbortSignal
}

export interface DshAssembleContext {
  readonly session?: DshSession
  readonly agent?: DshAgent
  readonly scope?: object
  readonly modelSelection?: Readonly<DshModelSelection>
  readonly signal?: AbortSignal
}

export interface DshPromptSection {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: DshAssembleContext) => string)
  readonly interpolate?: boolean
  readonly complete?: boolean
  readonly replacement?: string
  readonly retirement?: string
}

export interface DshPromptContext {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: DshAssembleContext) => string)
  readonly interpolate?: boolean
}

export interface DshSystemPromptService {
  section(def: DshPromptSection): () => void
  context?(def: DshPromptContext): () => void
  getSectionOrder?(name: string): number
  getContextOrder?(name: string): number
}

export interface DshImSendOptions {
  readonly session?: string
  readonly operationId?: string
  readonly [key: string]: unknown
}

/**
 * Structural shape covering BOTH real DSH `ImSendMarkdownContext`
 * (`chat`, `options.session`) and `@dsh-bunny/test-utils` (`chatKey`, `session`).
 */
export interface DshImSendMarkdownContext {
  readonly chat?: string
  readonly chatKey?: string
  readonly original?: string
  text: string
  readonly session?: string
  readonly operationId?: string
  readonly options?: DshImSendOptions
}

/**
 * Structural shape covering BOTH real DSH `ImPublishContext`
 * (`chat`, `options.session`, `final`) and `@dsh-bunny/test-utils` (`chatKey`, `session`).
 */
export interface DshImPublishContext {
  readonly chat?: string
  readonly chatKey?: string
  content: unknown
  readonly session?: string
  readonly operationId?: string
  readonly options?: DshImSendOptions
  readonly final?: boolean
}

/**
 * Structural shape for DSH 0.3 (`>=0.3.0-rc.3`) `im/before-send` mutable outgoing draft.
 */
export interface DshImBeforeSendOutgoing {
  readonly chat?: string
  readonly chatKey?: string
  readonly original?: unknown
  content: unknown
  readonly session?: string
  readonly operationId?: string
  readonly options?: DshImSendOptions
  drop?: string
}

export interface DshImSendResult {
  readonly status: 'confirmed' | 'failed' | 'uncertain' | 'partial' | 'sent' | 'queued' | string
  readonly error?: string
  readonly dropped?: true
  readonly [key: string]: unknown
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

/** Structural runtime view of a Cordis Context with DSH + bunnyState services mounted. */
export interface DshRuntimeContext {
  readonly systemPrompt: DshSystemPromptService
  readonly tools: unknown
  readonly bunnyState: BunnyStateService
  readonly settings?: DshSettingsService
  readonly logger: DshLogger
  readonly fiber?: unknown
  on(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void
  effect(callback: () => void | (() => void | Promise<void>), label?: string): () => void
  inject(
    deps: readonly string[],
    callback: (ctx: any) => void | (() => void),
  ): (() => void) | { readonly dispose?: () => unknown } | void
  get<T = unknown>(service: string): T | undefined
  provide(name: string, value: unknown): () => void
}

/** Helper to bridge typed Cordis `Context` and mock/structural contexts safely. */
export type BunnyStewardPluginContext = Context & DshRuntimeContext
