/**
 * `@dsh-bunny/steward` — Always-On Attention Steward, Inbox/Outbox 3-Level
 * Gating, and Unfinished-Plan Auto-Nudge for DeepSeek Harness.
 *
 * @module @dsh-bunny/steward
 */

import type { Context } from '@deepseek-ai/cordis'
import { Config, DEFAULT_CONFIG, readConfig } from './config.js'
import {
  classifyInboxMessages,
  createInboxIsolationAdvisory,
  detectInjectionPatterns,
  extractMessageText,
  INBOX_ADVISORY_SOURCE_KIND,
  INJECTION_RULES,
  isExternalOrUntrustedSourceKind,
  registerInboxGateHook,
} from './inbox.js'
import {
  buildUnfinishedPlanNudgeMessage,
  computeLedgerProgressFingerprint,
  findUnfinishedRequiredSteps,
  NUDGE_SOURCE_KIND,
  registerUnfinishedPlanNudgeHooks,
} from './nudge.js'
import {
  BUNNY_STEWARD_ERROR_NAME,
  classifyOutboxTool,
  CODE_OUTBOX_L2_DENIED,
  CODE_OUTBOX_UNVERIFIED,
  DELIVERABLE_OUTBOX_TOOLS,
  isDelegatedSubagent,
  isDeliverableOutboxTool,
  isMemoryPruneDryRun,
  isOutboundReconcileResolve,
  isPrivilegedAdminToolCall,
  LOCAL_L0_TOOL_PATTERNS,
  matchesToolGlob,
  OUTBOX_DEFAULT_TOOL_PATTERNS,
  PRIVILEGED_ADMIN_TOOLS,
  registerOutboxGateHooks,
} from './outbox.js'
import {
  buildStewardPolicyContextText,
  buildStewardSectionText,
  registerStewardPromptSection,
  STEWARD_POLICY_CONTEXT_NAME,
  STEWARD_SECTION_NAME,
  STEWARD_SECTION_RETIREMENT,
} from './prompt.js'
import type {
  BunnyGuardLike,
  BunnyStewardService,
  Config as BunnyStewardConfig,
  ConfigInput,
  DshRuntimeContext,
  DshSettingsService,
  DshUserMessage,
  InboxClassification,
  InboxLevel,
  InboxPolicy,
  MaybeVolatile,
  OutboxClassification,
  OutboxClassifyOptions,
  OutboxLevel,
  ResolvedConfig,
  StewardTurnState,
} from './types.js'

/** Stable Cordis plugin identifier. */
export const name = 'bunny-steward'

/** Required DSH & bunny services injected by Cordis before `apply()` executes. */
export const inject = ['systemPrompt', 'tools', 'bunnyState'] as const

export { Config, DEFAULT_CONFIG, readConfig }
export {
  buildStewardPolicyContextText,
  buildStewardSectionText,
  STEWARD_POLICY_CONTEXT_NAME,
  STEWARD_SECTION_NAME,
  STEWARD_SECTION_RETIREMENT,
}
export {
  classifyInboxMessages,
  createInboxIsolationAdvisory,
  detectInjectionPatterns,
  extractMessageText,
  INBOX_ADVISORY_SOURCE_KIND,
  INJECTION_RULES,
  isExternalOrUntrustedSourceKind,
}
export {
  BUNNY_STEWARD_ERROR_NAME,
  classifyOutboxTool,
  CODE_OUTBOX_L2_DENIED,
  CODE_OUTBOX_UNVERIFIED,
  DELIVERABLE_OUTBOX_TOOLS,
  isDelegatedSubagent,
  isDeliverableOutboxTool,
  isMemoryPruneDryRun,
  isOutboundReconcileResolve,
  isPrivilegedAdminToolCall,
  LOCAL_L0_TOOL_PATTERNS,
  matchesToolGlob,
  OUTBOX_DEFAULT_TOOL_PATTERNS,
  PRIVILEGED_ADMIN_TOOLS,
}
export {
  buildUnfinishedPlanNudgeMessage,
  computeLedgerProgressFingerprint,
  findUnfinishedRequiredSteps,
  NUDGE_SOURCE_KIND,
}
export type {
  BunnyGuardLike,
  BunnyStewardConfig,
  BunnyStewardService,
  ConfigInput,
  InboxClassification,
  InboxLevel,
  InboxPolicy,
  MaybeVolatile,
  OutboxClassification,
  OutboxClassifyOptions,
  OutboxLevel,
  ResolvedConfig,
  StewardTurnState,
}

/**
 * Activate `@dsh-bunny/steward` on a Cordis Context.
 *
 * Registers:
 * 1. `bunnySteward` Cordis service via 2-arg `ctx.provide('bunnySteward', service)`
 * 2. `bunny:steward` system prompt section via `ctx.systemPrompt.section()`
 * 3. Inbox 3-level gate on `agent/pre-step` (`{ prepend: true }`)
 * 4. Outbox 3-level, privileged admin, stale verification & adaptive scrutiny gate on
 *    `tools/pre-execute` plus optional `im/send-markdown` & `im/publish` waterfalls
 *    via `ctx.inject(['im'], ...)`
 * 5. Always-On unfinished-plan auto-nudge + zero-progress circuit breaker on
 *    `agent/turn-stopping` (`{ prepend: true }`)
 * 6. Optional Settings auto-form integration via `ctx.inject(['settings'], ...)`
 */
export function apply(ctx: Context, config?: ConfigInput): void {
  const runtimeCtx = ctx as unknown as DshRuntimeContext
  const getConfig = (): ResolvedConfig => readConfig(config)
  const strictLockedSessions = new Set<string>()

  const isStrictLocked = (sessionId: string): boolean => {
    if (strictLockedSessions.has(sessionId)) return true
    try {
      const ledger = runtimeCtx.bunnyState.getLedger(sessionId)
      return ledger?.verificationStatus === 'failed'
    } catch (err) {
      runtimeCtx.logger.warn(
        'bunny-steward: getLedger(%s) failed in isStrictLocked: %s',
        sessionId,
        String(err),
      )
      return false
    }
  }

  // 1. System prompt section (`bunny:steward`)
  const offPromptSection = registerStewardPromptSection(runtimeCtx, getConfig)
  runtimeCtx.effect(() => offPromptSection, 'bunny-steward:prompt-section')

  // 2. Inbox 3-level gate (`agent/pre-step`, `{ prepend: true }`)
  const offInboxGate = registerInboxGateHook(runtimeCtx, getConfig, isStrictLocked)
  runtimeCtx.effect(() => offInboxGate, 'bunny-steward:inbox-gate')

  // 3. Outbox 3-level, verification & adaptive scrutiny gate (`tools/pre-execute` + optional `im`)
  const outboxController = registerOutboxGateHooks(runtimeCtx, getConfig)
  runtimeCtx.effect(() => () => {
    outboxController.dispose()
  }, 'bunny-steward:outbox-gate')

  // 4. Always-On unfinished-plan nudge + turn-steer tracking (`agent/turn-stopping`, `{ prepend: true }`)
  const nudgeController = registerUnfinishedPlanNudgeHooks(
    runtimeCtx,
    getConfig,
    (sessionId: string) => {
      strictLockedSessions.delete(sessionId)
      outboxController.clearSession(sessionId)
    },
  )
  runtimeCtx.effect(() => () => {
    nudgeController.dispose()
    strictLockedSessions.clear()
  }, 'bunny-steward:nudge-hooks')

  // 5. Public Cordis service (`ctx.bunnySteward`) via 2-arg `ctx.provide`
  const service: BunnyStewardService = {
    getConfig,
    classifyInbox(messages: readonly DshUserMessage[], sessionId?: string): InboxClassification {
      const cfg = getConfig()
      return classifyInboxMessages(messages, cfg, {
        isStrictLocked: sessionId ? isStrictLocked(sessionId) : false,
      })
    },
    classifyOutboxTool(toolName: string, options?: OutboxClassifyOptions): OutboxClassification {
      return classifyOutboxTool(toolName, getConfig(), options)
    },
    getTurnState(agentId: string): StewardTurnState {
      return nudgeController.getTurnState(agentId)
    },
    wasSteeredInTurn(sessionId: string, turn: number): boolean {
      return nudgeController.wasSteeredInTurn(sessionId, turn)
    },
    setStrictLock(sessionId: string, locked: boolean): void {
      if (locked) {
        strictLockedSessions.add(sessionId)
      } else {
        strictLockedSessions.delete(sessionId)
      }
    },
    isStrictLocked,
    approveToolForSession(sessionId: string, toolPattern: string): void {
      outboxController.approveToolForSession(sessionId, toolPattern)
    },
    isApprovedForSession(sessionId: string, toolName: string): boolean {
      return outboxController.isApprovedForSession(sessionId, toolName)
    },
    clearSessionApprovals(sessionId: string): void {
      outboxController.clearSessionApprovals(sessionId)
    },
  }
  runtimeCtx.provide('bunnySteward', service)

  // 6. Optional settings integration: enable auto-generated volatile Settings form.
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
        return undefined
      }
    }
    if (typeof settingsCtx.effect === 'function') {
      settingsCtx.effect(() => registerSettings())
      return
    }
    return registerSettings()
  })
}
