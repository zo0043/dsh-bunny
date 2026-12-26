/**
 * `@dsh-bunny/verifier` — Two-Step Delivery Acceptance (Deterministic Pre-Check
 * + Independent Read-Only Verifier + Silent Rework Kickback via `agent.steer`
 * inside `agent/turn-stopping`) for DeepSeek Harness.
 *
 * @module @dsh-bunny/verifier
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  createTurnChangeTracker,
  extractChangedPaths,
  MUTATING_TOOLS,
  registerChangeTrackingHooks,
} from './changes.js'
import { runDeterministicChecks } from './checks.js'
import { Config, DEFAULT_CONFIG, readConfig } from './config.js'
import {
  applyReadOnlyRestriction,
  createVerifierUserMessage,
  DELEGATION_DENY_TOOLS,
  extractFinalAssistantText,
  runEphemeralVerifier,
  runSubagentCallerVerifier,
  sanitizeReadOnlyTools,
} from './runner.js'
import { createVerifyNowTool } from './tools.js'
import type {
  BunnyVerifierService,
  ConfigInput,
  DshAgent,
  DshRuntimeContext,
  DshSession,
  DshSettingsService,
  DshToolsService,
  VerificationVerdict,
  VerifyTurnOptions,
} from './types.js'
import {
  buildSilentReworkPrompt,
  buildVerifierPrompt,
  formatVerdictSummary,
  parseVerificationVerdict,
} from './verdict.js'

/** Stable Cordis plugin identifier. */
export const name = 'bunny-verifier'

/** Required DSH services injected by Cordis before `apply()` executes. */
export const inject = ['agents', 'sessions', 'tools', 'bunnyState'] as const

export { Config, DEFAULT_CONFIG, readConfig }
export {
  parseVerificationVerdict,
  buildVerifierPrompt,
  buildSilentReworkPrompt,
  formatVerdictSummary,
}
export { runDeterministicChecks }
export {
  DELEGATION_DENY_TOOLS,
  applyReadOnlyRestriction,
  sanitizeReadOnlyTools,
  extractFinalAssistantText,
}
export { MUTATING_TOOLS, extractChangedPaths }
export { createVerifyNowTool }
export type {
  BunnyVerifierService,
  Config as BunnyVerifierConfig,
  ConfigInput,
  DeterministicCheckResult,
  MaybeVolatile,
  ResolvedConfig,
  TurnChangeEvidence,
  VerificationVerdict,
  VerifierIsolation,
  VerifierMode,
  VerifyTurnOptions,
} from './types.js'

interface ReworkState {
  turn: number
  count: number
  lastSteeredMessageId?: string
}

function isDelegatedOrSubagent(agent: DshAgent): boolean {
  const header = agent.session?.header
  if (header?.origin === 'subagent') return true
  if (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0) return true
  if (typeof agent.options?.subagentDepth === 'number' && agent.options.subagentDepth > 0) return true
  return false
}

function hasExternalPendingSteer(agent: DshAgent): boolean {
  const nextStep = agent.inbox?.nextStep
  if (!Array.isArray(nextStep) || nextStep.length === 0) return false
  return nextStep.some(msg => msg?.source?.kind !== 'bunny-verifier')
}

/**
 * Activate `@dsh-bunny/verifier` on a Cordis Context.
 *
 * Exposes `ctx.bunnyVerifier` via 2-argument `ctx.provide('bunnyVerifier', service)`,
 * registers the `bunny_verify_now` tool, tracks per-turn workspace mutations and
 * deliverables, and hooks `agent/turn-stopping` (serial) to run Step-1 deterministic
 * checks + Step-2 independent read-only Verifier with silent `agent.steer(...)`
 * rework kickback up to `maxSilentReworks`.
 */
export function apply(ctx: Context, config?: ConfigInput): void {
  const runtimeCtx = ctx as unknown as DshRuntimeContext
  const getConfig = () => readConfig(config)

  const activeVerifierSessions = new Set<string>()
  const pendingSubagentRestrictions = new Map<string, readonly string[]>()
  const reworkBySession = new Map<string, ReworkState>()
  const changeTracker = createTurnChangeTracker()

  const isVerifierSession = (sessionId: string): boolean => activeVerifierSessions.has(sessionId)

  const runnerDeps = {
    ctx: runtimeCtx,
    activeVerifierSessions,
    pendingSubagentRestrictions,
  }

  const verifyAgentTurn = async (
    agent: DshAgent,
    turn: number,
    signal?: AbortSignal,
    options?: VerifyTurnOptions,
  ): Promise<VerificationVerdict> => {
    signal?.throwIfAborted()
    const cfg = getConfig()
    const sessionId = agent.session.id

    // Step 1: Deterministic fast checks (zero-LLM)
    if (cfg.checkCommands.length > 0) {
      const cwd = agent.session.header?.cwd ?? process.cwd()
      const checkOutcome = await runDeterministicChecks(cfg.checkCommands, {
        cwd,
        timeoutMs: cfg.checkTimeoutMs,
        ...(signal === undefined ? {} : { signal }),
      })
      if (!checkOutcome.passed && checkOutcome.failureVerdict) {
        if (options?.updateLedger) {
          await runtimeCtx.bunnyState.setVerificationStatus(
            sessionId,
            'failed',
            formatVerdictSummary(checkOutcome.failureVerdict),
          )
        }
        return checkOutcome.failureVerdict
      }
    }

    // Step 2: Independent read-only Verifier isolation
    const evidence = options?.evidence
      ?? await changeTracker.collectEvidence(runtimeCtx, agent, turn, signal)
    const ledgerContext = runtimeCtx.bunnyState.formatLedgerContext(sessionId)
    const lastAssistantReply = extractFinalAssistantText(agent.session)
    const sanitizedReadOnly = sanitizeReadOnlyTools(cfg.readOnlyTools)

    const promptText = buildVerifierPrompt({
      sessionId,
      turn,
      ...(agent.session.header?.cwd === undefined ? {} : { cwd: agent.session.header.cwd }),
      ledgerContext,
      evidence,
      ...(lastAssistantReply.length > 0 ? { lastAssistantReply } : {}),
      readOnlyTools: sanitizedReadOnly,
    })

    const verdict = cfg.isolation === 'subagent-caller'
      ? await runSubagentCallerVerifier(runnerDeps, {
          agent,
          turn,
          promptText,
          config: cfg,
          ...(signal === undefined ? {} : { signal }),
        })
      : await runEphemeralVerifier(runnerDeps, {
          agent,
          turn,
          promptText,
          config: cfg,
          ...(signal === undefined ? {} : { signal }),
        })

    if (options?.updateLedger) {
      await runtimeCtx.bunnyState.setVerificationStatus(
        sessionId,
        verdict.passed ? 'passed' : 'failed',
        verdict.passed ? undefined : formatVerdictSummary(verdict),
      )
    }

    return verdict
  }

  const service: BunnyVerifierService = {
    verifyAgentTurn,
    parseVerificationVerdict,
    isVerifierSession,
    getReworkCount(sessionId: string): number {
      return reworkBySession.get(sessionId)?.count ?? 0
    },
  }

  // Cordis 4.2: NEVER pass a 3rd boolean argument to ctx.provide().
  runtimeCtx.provide('bunnyVerifier', service)

  // Register on-demand `bunny_verify_now` tool whenever `tools` is mounted.
  runtimeCtx.inject(['tools'], (toolsCtx: { tools?: DshToolsService }) => {
    const tools = toolsCtx.tools
    if (!tools || typeof tools.register !== 'function') return
    const offTool = tools.register(createVerifyNowTool(service, runtimeCtx))
    return () => {
      offTool()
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
        return undefined
      }
    }
    if (typeof settingsCtx.effect === 'function') {
      settingsCtx.effect(() => registerSettings())
      return
    }
    return registerSettings()
  })

  // Apply read-only restrictions to `subagent-caller` verifier children on creation.
  const offAgentCreated = runtimeCtx.on('agent/created', (payload: { agent?: DshAgent }) => {
    const created = payload?.agent
    if (!created) return
    const sid = created.session?.id ?? created.id
    if (!sid) return
    const allowed = pendingSubagentRestrictions.get(sid) ?? pendingSubagentRestrictions.get(created.id)
    if (allowed === undefined) return
    pendingSubagentRestrictions.delete(sid)
    pendingSubagentRestrictions.delete(created.id)
    activeVerifierSessions.add(sid)
    if (created.id) activeVerifierSessions.add(created.id)
    applyReadOnlyRestriction(created.ctx, allowed, runtimeCtx.logger)
  })
  runtimeCtx.effect(() => offAgentCreated, 'bunny-verifier:agent-created')

  // Track workspace mutations and presented deliverables in memory per turn.
  const offChanges = registerChangeTrackingHooks(runtimeCtx, changeTracker, isVerifierSession)
  runtimeCtx.effect(() => offChanges, 'bunny-verifier:change-tracking')

  // Core Two-Step Delivery Acceptance gate on `agent/turn-stopping` (serial).
  const offTurnStopping = runtimeCtx.on(
    'agent/turn-stopping',
    async (payload: { agent: DshAgent; turn: number; signal: AbortSignal }) => {
      const { agent, turn, signal } = payload
      if (!agent?.session?.id) return

      const cfg = getConfig()
      if (!cfg.enabled || cfg.mode === 'manual') return
      if (signal?.aborted) return

      const sessionId = agent.session.id
      // Recursion guard: NEVER verify a verifier session or a delegated subagent.
      if (isVerifierSession(sessionId) || isVerifierSession(agent.id) || isDelegatedOrSubagent(agent)) {
        return
      }

      // If another listener (e.g. Steward Always-On) already steered this turn,
      // the turn is continuing; wait until work is actually ready to settle.
      if (hasExternalPendingSteer(agent)) return

      const evidence = await changeTracker.collectEvidence(runtimeCtx, agent, turn, signal)
      if (cfg.mode === 'on-workspace-changes' && !evidence.hasChanges) {
        return
      }

      let verdict: VerificationVerdict
      try {
        verdict = await verifyAgentTurn(agent, turn, signal, { evidence })
      } catch (error: unknown) {
        if (signal?.aborted) return
        runtimeCtx.logger.warn(`bunny-verifier: verification errored for session ${sessionId}: ${String(error)}`)
        verdict = {
          passed: false,
          source: cfg.isolation,
          issues: [`Verification execution failed: ${error instanceof Error ? error.message : String(error)}`],
          requiredFixes: ['Review the workspace deliverables and re-verify before completing.'],
        }
      }

      if (signal?.aborted) return

      let state = reworkBySession.get(sessionId)
      if (!state || state.turn !== turn) {
        state = { turn, count: 0 }
        reworkBySession.set(sessionId, state)
      }

      if (verdict.passed) {
        state.lastSteeredMessageId = undefined
        await runtimeCtx.bunnyState.setVerificationStatus(sessionId, 'passed')
        return
      }

      const summary = formatVerdictSummary(verdict)
      await runtimeCtx.bunnyState.setVerificationStatus(sessionId, 'failed', summary)

      if (state.count < cfg.maxSilentReworks) {
        state.count += 1
        const steerMsg = createVerifierUserMessage(
          buildSilentReworkPrompt(verdict, state.count, cfg.maxSilentReworks),
        )
        state.lastSteeredMessageId = steerMsg.id
        agent.steer(steerMsg)
        return
      }

      // Rework cap reached: let the turn settle cleanly with verificationStatus = 'failed'.
      state.lastSteeredMessageId = undefined
      runtimeCtx.logger.warn(
        `bunny-verifier: maxSilentReworks (${cfg.maxSilentReworks}) reached for session ${sessionId} (turn ${turn}); settling turn with verificationStatus="failed".`,
      )
    },
  )
  runtimeCtx.effect(() => offTurnStopping, 'bunny-verifier:turn-stopping')

  // Reset per-turn rework counter and change tracker once the agent settles to idle.
  const offAgentStatus = runtimeCtx.on(
    'agent/status',
    (payload: { agent?: DshAgent; status?: 'idle' | 'running' }) => {
      if (payload?.status !== 'idle') return
      const agent = payload.agent
      const sessionId = agent?.session?.id
      if (!sessionId || isVerifierSession(sessionId)) return

      const state = reworkBySession.get(sessionId)
      if (state?.lastSteeredMessageId !== undefined) {
        // In real DSH, ReactLoopAgent drains inbox.nextStep (or cancel clears it)
        // before transitioning to 'idle'. If our just-steered message is still
        // unconsumed in nextStep (e.g. a mock agent's steer auto-responder bounce),
        // preserve the turn's rework state until the turn actually settles.
        const stillQueued = agent.inbox?.nextStep?.some(m => m.id === state.lastSteeredMessageId) === true
        if (stillQueued) return
      }

      reworkBySession.delete(sessionId)
      changeTracker.clearSession(sessionId)
    },
  )
  runtimeCtx.effect(() => offAgentStatus, 'bunny-verifier:agent-status')

  // Clean up transient state when agents or sessions are disposed.
  const clearTransientState = (sessionId: string | undefined): void => {
    if (!sessionId) return
    reworkBySession.delete(sessionId)
    changeTracker.clearSession(sessionId)
    pendingSubagentRestrictions.delete(sessionId)
    activeVerifierSessions.delete(sessionId)
  }

  const offAgentDisposed = runtimeCtx.on('agent/disposed', (payload: { agent?: DshAgent }) => {
    clearTransientState(payload?.agent?.session?.id ?? payload?.agent?.id)
  })
  runtimeCtx.effect(() => offAgentDisposed, 'bunny-verifier:agent-disposed')

  const offSessionDisposed = runtimeCtx.on('session/disposed', (session: DshSession) => {
    clearTransientState(session?.id)
  })
  runtimeCtx.effect(() => offSessionDisposed, 'bunny-verifier:session-disposed')
}
