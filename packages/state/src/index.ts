/**
 * `@dsh-bunny/state` — Durable Work Ledger, 0.6E Early Soft Compaction, and
 * Dynamic `systemPrompt.context` Injection for DeepSeek Harness.
 *
 * @module @dsh-bunny/state
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerSoftCompactionHook } from './compaction.js'
import { Config, DEFAULT_CONFIG, readConfig } from './config.js'
import { registerEvidenceCaptureHooks } from './evidence.js'
import {
  BUNNY_PERSONAL_MEMORY_DOMAIN_SPEC,
  PERSONAL_MEMORY_CONTEXT_NAME,
  createPersonalMemoryStore,
  registerMemoryApprovalGuards,
} from './memory.js'
import {
  BUNNY_CONTEXT_ARTIFACTS_DOMAIN_SPEC,
  BUNNY_WORK_LEDGER_DOMAIN_SPEC,
} from './schema.js'
import { createBunnyStateController } from './service.js'
import {
  createContextOffloadTool,
  createContextRecallTool,
  createLedgerReadTool,
  createLedgerUpdateTool,
  createMemoryApproveQuarantinedTool,
  createMemoryForgetTool,
  createMemoryPruneTool,
  createMemoryRecallTool,
  createMemoryRememberTool,
} from './tools.js'
import type {
  ConfigInput,
  DshAssembleContext,
  DshBunnyGuardServiceLike,
  DshRuntimeContext,
  DshSession,
  DshSettingsService,
  DshToolsService,
} from './types.js'

/** Stable Cordis plugin identifier. */
export const name = 'bunny-state'

/** Required DSH services injected by Cordis before `apply()` executes. */
export const inject = ['storageDomain', 'sessions', 'systemPrompt', 'tokenMeter', 'llm'] as const

export { Config, DEFAULT_CONFIG, readConfig }
export {
  BUNNY_CONTEXT_ARTIFACTS_DOMAIN_SPEC,
  BUNNY_WORK_LEDGER_DOMAIN_SPEC,
  CONTEXT_ARTIFACTS_DOMAIN_NAME,
  ContextArtifactSchema,
  DEFAULT_MAX_ARTIFACT_INDEX_ENTRIES,
  MAX_SAFE_STORAGE_KEY_LENGTH,
  SAFE_PER_RECORD_KEY_RE,
  WORK_LEDGER_DOMAIN_NAME,
  PlanStepStatusSchema,
  VerificationStatusSchema,
  WorkLedgerPlanStepSchema,
  WorkLedgerSchema,
  createEmptyWorkLedger,
  dedupeStrings,
  formatWorkLedgerContext,
  mergeWorkLedger,
  toSafeStorageKey,
  truncateSafely,
} from './schema.js'
export {
  BM25_B,
  BM25_K1,
  BM25_TOKEN_CACHE_MAX_ENTRIES,
  BUNNY_PERSONAL_MEMORY_DOMAIN_SPEC,
  DEFAULT_RECALL_LIMIT,
  DEFAULT_UTILITY_SCORE,
  EpisodeOutcomeSchema,
  MAX_CONFLICT_HISTORY_ENTRIES,
  MAX_UTILITY_SCORE,
  MEMORY_APPROVE_TOOL_NAME,
  MEMORY_PRIVILEGED_DENIED_CODE,
  MEMORY_PRUNE_TOOL_NAME,
  MEMORY_UTILITY_EMA_ALPHA,
  MIN_UTILITY_SCORE,
  MemoryConflictHistoryEntrySchema,
  MemoryConflictReasonSchema,
  MemoryEpisodeSchema,
  MemoryProvenanceSchema,
  PERSONAL_MEMORY_CONTEXT_NAME,
  PERSONAL_MEMORY_DOMAIN_NAME,
  ProceduralRuleSchema,
  ProfileFactCategorySchema,
  ProfileFactSchema,
  computeBm25Scores,
  computeMemoryRelevance,
  computeRecencyDecay,
  cosineSimilarity,
  createPersonalMemoryStore,
  delegationDepthOf,
  deriveRepoScope,
  formatPersonalMemoryContextFromRecords,
  isDelegatedSubagent,
  mergeMemoryClauses,
  normalizeMemoryKey,
  registerMemoryApprovalGuards,
  resolveAllowedScopes,
  resolveMemoryScope,
  tokenizeForBm25,
  updateUtilityScoreEma,
} from './memory.js'
export { estimatePrunableSavings, selectBalancedSoftRegion } from './compaction.js'
export {
  DELIVERABLE_TOOLS,
  FILE_MODIFYING_TOOLS,
  FILE_MUTATING_TOOLS,
  extractEvidencePaths,
} from './evidence.js'
export {
  createContextOffloadTool,
  createContextRecallTool,
  createLedgerReadTool,
  createLedgerUpdateTool,
  createMemoryApproveQuarantinedTool,
  createMemoryForgetTool,
  createMemoryPruneTool,
  createMemoryRecallTool,
  createMemoryRememberTool,
} from './tools.js'
export type {
  ApproveQuarantinedResult,
  Bm25Document,
  Bm25Options,
  BunnyStateService,
  Config as BunnyStateConfig,
  ConfigInput,
  ContextArtifact,
  ContextArtifactHandle,
  DshBunnyGuardServiceLike,
  DshBunnyGuardTaintState,
  EpisodeOutcome,
  ForgetMemoryOptions,
  ForgetMemoryResult,
  FormatPersonalMemoryOptions,
  ListQuarantinedFilter,
  MaybeVolatile,
  MemoryConflictHistoryEntry,
  MemoryConflictReason,
  MemoryConflictResolution,
  MemoryConflictStrategy,
  MemoryEmbedder,
  MemoryEpisode,
  MemoryKind,
  MemoryOutcomeUpdate,
  MemoryProvenance,
  MemoryPruneOptions,
  MemoryPruneResult,
  MemoryReward,
  MemoryStats,
  MemoryStatsQuery,
  OffloadArtifactInput,
  PlanStepStatus,
  PressureSnapshot,
  ProceduralRule,
  ProfileFact,
  ProfileFactCategory,
  QuarantinedMemoryDecision,
  RecallMemoryQuery,
  RecalledMemoryItem,
  RecordEpisodeInput,
  RememberFactInput,
  RememberFactResult,
  ResolvedConfig,
  UpsertProcedureInput,
  UpsertProcedureResult,
  VerificationStatus,
  WorkLedger,
  WorkLedgerPatch,
  WorkLedgerPlanStep,
} from './types.js'

/** Prompt context name registered with `ctx.systemPrompt.context()`. */
export const WORK_LEDGER_CONTEXT_NAME = 'bunny:work-ledger'

/**
 * Activate `@dsh-bunny/state` on a Cordis Context.
 *
 * Opens the `bunny_work_ledger`, `bunny_context_artifacts`, and
 * `bunny_personal_memory` storage domains, exposes `ctx.bunnyState` via
 * 2-argument `ctx.provide('bunnyState', service)`, registers Work Ledger,
 * Context Offload, and Personal Memory tools (with anti-self-promotion guards)
 * when `tools` is available, registers the dynamic `bunny:work-ledger` and
 * `bunny:personal-memory` prompt contexts, installs the `{ prepend: true }`
 * 0.6E early soft compaction hook, and wires evidence auto-capture & stale
 * verification invalidation.
 */
export async function apply(ctx: Context, config?: ConfigInput): Promise<void> {
  const runtimeCtx = ctx as unknown as DshRuntimeContext
  const getConfig = () => readConfig(config)

  let disposed = false
  runtimeCtx.effect(() => () => {
    disposed = true
  }, 'bunny-state:disposal-guard')

  const domain = await runtimeCtx.storageDomain.open(BUNNY_WORK_LEDGER_DOMAIN_SPEC)
  if (disposed) {
    await domain.close()
    return
  }

  let artifactsDomain: Awaited<
    ReturnType<typeof runtimeCtx.storageDomain.open<typeof BUNNY_CONTEXT_ARTIFACTS_DOMAIN_SPEC>>
  >
  try {
    artifactsDomain = await runtimeCtx.storageDomain.open(BUNNY_CONTEXT_ARTIFACTS_DOMAIN_SPEC)
  } catch (error) {
    await domain.close()
    throw error
  }
  if (disposed) {
    await Promise.allSettled([artifactsDomain.close(), domain.close()])
    return
  }

  let memoryDomain: Awaited<
    ReturnType<typeof runtimeCtx.storageDomain.open<typeof BUNNY_PERSONAL_MEMORY_DOMAIN_SPEC>>
  >
  try {
    memoryDomain = await runtimeCtx.storageDomain.open(BUNNY_PERSONAL_MEMORY_DOMAIN_SPEC)
  } catch (error) {
    await Promise.allSettled([artifactsDomain.close(), domain.close()])
    throw error
  }
  if (disposed) {
    await Promise.allSettled([memoryDomain.close(), artifactsDomain.close(), domain.close()])
    return
  }

  const ledgersTable = domain.table('ledgers')
  const artifactsTable = artifactsDomain.table('artifacts')
  const memoryStore = createPersonalMemoryStore({
    profileFactsTable: memoryDomain.table('profile_facts'),
    episodesTable: memoryDomain.table('episodes'),
    proceduresTable: memoryDomain.table('procedures'),
    getConfig,
    getBunnyGuard: () => runtimeCtx.get<DshBunnyGuardServiceLike>('bunnyGuard'),
  })

  const resolveSessionCwd = (sessionId: string): string | undefined => {
    try {
      const session = typeof runtimeCtx.sessions?.get === 'function'
        ? runtimeCtx.sessions.get(sessionId)
        : undefined
      return typeof session?.header?.cwd === 'string' ? session.header.cwd : undefined
    } catch {
      return undefined
    }
  }

  const controller = createBunnyStateController({
    table: ledgersTable,
    artifactsTable,
    memoryStore,
    resolveSessionCwd,
    getConfig,
  })

  runtimeCtx.effect(() => () => {
    controller.markClosed()
    return Promise.allSettled([domain.close(), artifactsDomain.close(), memoryDomain.close()]).then(() => undefined)
  }, 'bunny-state:domain-close')

  // Cordis 4.2: NEVER pass a 3rd boolean argument to ctx.provide().
  runtimeCtx.provide('bunnyState', controller.service)

  // Dynamic systemPrompt.context: re-evaluated during ReactLoopAgent's
  // refreshContext() after agent/pre-step so ledger and pressure changes
  // take effect on the SAME step.
  const baseOrder = typeof runtimeCtx.systemPrompt.getContextOrder === 'function'
    ? runtimeCtx.systemPrompt.getContextOrder('SANDBOX_POLICY')
    : 110
  const contextOrder = Number.isFinite(baseOrder) ? baseOrder + 25 : 135

  const offPromptContext = runtimeCtx.systemPrompt.context({
    name: WORK_LEDGER_CONTEXT_NAME,
    order: contextOrder,
    interpolate: false,
    text: (assembleCtx: DshAssembleContext): string => {
      if (!getConfig().enabled) return ''
      const sessionId = assembleCtx.session?.id ?? assembleCtx.agent?.session?.id
      if (!sessionId) return ''
      const cwd = assembleCtx.session?.header?.cwd ?? assembleCtx.agent?.session?.header?.cwd
      controller.observeSessionCwd(sessionId, cwd)
      return controller.service.formatLedgerContext(sessionId)
    },
  })
  runtimeCtx.effect(() => offPromptContext, 'bunny-state:prompt-context')

  // Scoped lazy Personal Memory context right after bunny:work-ledger.
  // Injects only non-quarantined global + active-repo memories, byte-stable when unchanged.
  const offMemoryContext = runtimeCtx.systemPrompt.context({
    name: PERSONAL_MEMORY_CONTEXT_NAME,
    order: contextOrder + 1,
    interpolate: false,
    text: (assembleCtx: DshAssembleContext): string => {
      const cfg = getConfig()
      if (!cfg.enabled || !cfg.personalMemoryEnabled) return ''
      const sessionId = assembleCtx.session?.id ?? assembleCtx.agent?.session?.id
      const cwd = assembleCtx.session?.header?.cwd ?? assembleCtx.agent?.session?.header?.cwd
      if (sessionId && cwd) {
        controller.observeSessionCwd(sessionId, cwd)
      }
      const goalQuery = sessionId ? controller.service.getLedger(sessionId)?.goal : undefined
      return controller.service.formatPersonalMemoryContext({
        cwd,
        ...(goalQuery ? { goalQuery } : {}),
      })
    },
  })
  runtimeCtx.effect(() => offMemoryContext, 'bunny-state:personal-memory-context')

  // Register Work Ledger, Context Offload, and Personal Memory tools (+ anti-self-promotion guards)
  // whenever the `tools` service is mounted.
  runtimeCtx.inject(['tools'], (toolsCtx: { tools?: DshToolsService }) => {
    const tools = toolsCtx.tools
    if (!tools || typeof tools.register !== 'function') return
    const offUpdate = tools.register(createLedgerUpdateTool(controller.service))
    const offRead = tools.register(createLedgerReadTool(controller.service))
    const offOffload = tools.register(createContextOffloadTool(controller.service))
    const offRecall = tools.register(createContextRecallTool(controller.service))
    const offMemoryRemember = tools.register(createMemoryRememberTool(controller.service))
    const offMemoryRecall = tools.register(createMemoryRecallTool(controller.service))
    const offMemoryForget = tools.register(createMemoryForgetTool(controller.service))
    const offMemoryApprove = tools.register(createMemoryApproveQuarantinedTool(controller.service))
    const offMemoryPrune = tools.register(createMemoryPruneTool(controller.service))
    const offMemoryGuards = registerMemoryApprovalGuards(runtimeCtx, tools, getConfig)
    return () => {
      offMemoryGuards()
      offMemoryPrune()
      offMemoryApprove()
      offMemoryForget()
      offMemoryRecall()
      offMemoryRemember()
      offRecall()
      offOffload()
      offRead()
      offUpdate()
    }
  })

  // Optional settings integration: enable auto-generated volatile Settings form.
  runtimeCtx.inject(['settings'], (settingsCtx: {
    settings?: DshSettingsService
    effect?: (cb: () => void | (() => void)) => () => void
  }) => {
    const configure = settingsCtx.settings?.configure
    if (typeof configure !== 'function') return
    const registerSettings = (): (() => void) | void => {
      try {
        return configure.call(settingsCtx.settings, { auto: true }, runtimeCtx.fiber)
      } catch {
        // Ignore if host settings already configured or mock fiber shape differs.
        return undefined
      }
    }
    if (typeof settingsCtx.effect === 'function') {
      settingsCtx.effect(() => registerSettings())
      return
    }
    return registerSettings()
  })

  // 0.6E early model-free soft compaction running before compaction-basic (0.80).
  const offCompaction = registerSoftCompactionHook(runtimeCtx, controller, getConfig)
  runtimeCtx.effect(() => offCompaction, 'bunny-state:soft-compaction')

  // Auto-capture evidence paths on successful file-modifying tool results and deliverables,
  // and invalidate stale verification on actual file mutations.
  const offEvidence = registerEvidenceCaptureHooks(runtimeCtx, controller, getConfig)
  runtimeCtx.effect(() => offEvidence, 'bunny-state:evidence-capture')

  // Clean up transient in-memory pressure and backoff state when sessions are disposed (durable ledger remains).
  const offSessionDisposed = runtimeCtx.on('session/disposed', (session: DshSession) => {
    if (session?.id) {
      controller.clearSessionTransientState(session.id)
    }
  })
  runtimeCtx.effect(() => offSessionDisposed, 'bunny-state:session-disposed')
}
