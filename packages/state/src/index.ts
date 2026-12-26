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
import { BUNNY_WORK_LEDGER_DOMAIN_SPEC, WORK_LEDGER_DOMAIN_NAME } from './schema.js'
import { createBunnyStateController } from './service.js'
import { createLedgerReadTool, createLedgerUpdateTool } from './tools.js'
import type {
  ConfigInput,
  DshAssembleContext,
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
  BUNNY_WORK_LEDGER_DOMAIN_SPEC,
  WORK_LEDGER_DOMAIN_NAME,
  PlanStepStatusSchema,
  VerificationStatusSchema,
  WorkLedgerPlanStepSchema,
  WorkLedgerSchema,
  createEmptyWorkLedger,
  dedupeStrings,
  formatWorkLedgerContext,
  mergeWorkLedger,
  truncateSafely,
} from './schema.js'
export { selectBalancedSoftRegion } from './compaction.js'
export { extractEvidencePaths, FILE_MODIFYING_TOOLS } from './evidence.js'
export { createLedgerReadTool, createLedgerUpdateTool } from './tools.js'
export type {
  BunnyStateService,
  Config as BunnyStateConfig,
  ConfigInput,
  MaybeVolatile,
  PlanStepStatus,
  PressureSnapshot,
  ResolvedConfig,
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
 * Opens the `bunny_work_ledger` storage domain, exposes `ctx.bunnyState` via
 * 2-argument `ctx.provide('bunnyState', service)`, registers `bunny_ledger_update`
 * and `bunny_ledger_read` tools when `tools` is available, registers the dynamic
 * `bunny:work-ledger` prompt context, installs the `{ prepend: true }` 0.6E early
 * soft compaction hook, and wires evidence auto-capture.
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

  const ledgersTable = domain.table('ledgers')
  const controller = createBunnyStateController({
    table: ledgersTable,
    getConfig,
  })

  runtimeCtx.effect(() => () => {
    controller.markClosed()
    void domain.close()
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
      return controller.service.formatLedgerContext(sessionId)
    },
  })
  runtimeCtx.effect(() => offPromptContext, 'bunny-state:prompt-context')

  // Register Work Ledger tools whenever the `tools` service is mounted.
  runtimeCtx.inject(['tools'], (toolsCtx: { tools?: DshToolsService }) => {
    const tools = toolsCtx.tools
    if (!tools || typeof tools.register !== 'function') return
    const offUpdate = tools.register(createLedgerUpdateTool(controller.service))
    const offRead = tools.register(createLedgerReadTool(controller.service))
    return () => {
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

  // Auto-capture evidence paths on successful file-modifying tool results and deliverables.
  const offEvidence = registerEvidenceCaptureHooks(runtimeCtx, controller, getConfig)
  runtimeCtx.effect(() => offEvidence, 'bunny-state:evidence-capture')

  // Clean up transient in-memory pressure state when sessions are disposed (durable ledger remains).
  const offSessionDisposed = runtimeCtx.on('session/disposed', (session: DshSession) => {
    if (session?.id) {
      controller.clearSessionTransientState(session.id)
    }
  })
  runtimeCtx.effect(() => offSessionDisposed, 'bunny-state:session-disposed')
}
