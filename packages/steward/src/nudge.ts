/**
 * Always-On Unfinished-Plan Nudge (`agent/turn-stopping` with `{ prepend: true }`).
 *
 * Runs BEFORE `@dsh-bunny/verifier` so unfinished required Work Ledger
 * `planSteps` are nudged into another step via `agent.steer(...)` before
 * delivery verification runs. Bounded by `maxAutoNudgesPerTurn` and a P1-5
 * zero-progress circuit breaker, exposes `wasSteeredInTurn(sessionId, turn)`
 * for P0-6 verifier coordination, skips subagents / aborted turns / ledgers
 * with explicit blockers, and resets when `agent/status` transitions to `'idle'`.
 *
 * @module @dsh-bunny/steward/nudge
 */

import { randomUUID } from 'node:crypto'
import type { WorkLedger, WorkLedgerPlanStep } from '@dsh-bunny/state'
import { isDelegatedSubagent } from './outbox.js'
import type {
  DshAgentDisposedPayload,
  DshAgentStatusPayload,
  DshRuntimeContext,
  DshSession,
  DshTurnStoppingPayload,
  DshUserMessage,
  ResolvedConfig,
  StewardTurnState,
} from './types.js'

/** Source kind stamped on steward auto-nudge messages sent via `agent.steer()`. */
export const NUDGE_SOURCE_KIND = 'bunny-steward-nudge'

interface MutableTurnState {
  turn: number
  nudgesUsed: number
  lastNudgedStepIds: string[]
  lastProgressFingerprint?: string
}

/** Find all required `planSteps` that are still `'pending'` or `'in_progress'`. */
export function findUnfinishedRequiredSteps(
  planSteps: readonly WorkLedgerPlanStep[],
): readonly WorkLedgerPlanStep[] {
  return planSteps.filter(
    step => (step.required ?? true) && (step.status === 'pending' || step.status === 'in_progress'),
  )
}

/**
 * Compute a deterministic progress fingerprint from a Work Ledger's
 * `(planSteps statuses, mutationRevision)` for the P1-5 zero-progress
 * circuit breaker.
 */
export function computeLedgerProgressFingerprint(ledger: WorkLedger): string {
  const stepSignature = ledger.planSteps
    .map(step => `${step.id}:${step.status}:${step.required ?? true}`)
    .join('|')
  const mutationRevision = typeof ledger.mutationRevision === 'number' ? ledger.mutationRevision : 0
  return `rev=${mutationRevision};steps=${stepSignature}`
}

/** Build the steering `UserMessage` listing unfinished required `planSteps`. */
export function buildUnfinishedPlanNudgeMessage(
  unfinishedSteps: readonly WorkLedgerPlanStep[],
  turn: number,
  nudgeNumber: number,
  maxNudges: number,
): DshUserMessage {
  const stepLines = unfinishedSteps.map(
    step => `- [${step.status}] ${step.id}: ${step.title}`,
  )
  const text = [
    `<bunny-steward-nudge turn="${turn}" attempt="${nudgeNumber}/${maxNudges}">`,
    'Always-On Steward detected unfinished required Work Ledger planSteps before turn completion:',
    ...stepLines,
    'Continue working to complete these required steps and update their status via `bunny_ledger_update`, OR explicitly record any genuine external blocker in `blockers` (or mark the step `blocked`) before stopping.',
    '</bunny-steward-nudge>',
  ].join('\n')

  return Object.freeze({
    id: `bunny-steward-nudge-${randomUUID()}`,
    role: 'user' as const,
    content: Object.freeze([Object.freeze({ type: 'text' as const, text })]),
    source: Object.freeze({
      kind: NUDGE_SOURCE_KIND,
      turn,
      nudge: nudgeNumber,
      maxNudges,
      stepIds: Object.freeze(unfinishedSteps.map(s => s.id)),
    }),
  })
}

export interface NudgeController {
  getTurnState(agentId: string): StewardTurnState
  wasSteeredInTurn(sessionId: string, turn: number): boolean
  clearAll(): void
  dispose(): void
}

function extractDisposedSessionId(payload: DshSession | { readonly session?: DshSession; readonly id?: string } | undefined): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  if (typeof payload.id === 'string' && payload.id.length > 0) return payload.id
  if ('session' in payload && typeof payload.session?.id === 'string' && payload.session.id.length > 0) {
    return payload.session.id
  }
  return undefined
}

/**
 * Register the `{ prepend: true }` `agent/turn-stopping` unfinished-plan nudge
 * hook and `agent/status` / `agent/disposed` / `session/disposed` cleanup hooks.
 */
export function registerUnfinishedPlanNudgeHooks(
  ctx: DshRuntimeContext,
  getConfig: () => ResolvedConfig,
  onSessionDisposed?: (sessionId: string) => void,
): NudgeController {
  const turnStates = new Map<string, MutableTurnState>()
  const lastSteeredTurnBySession = new Map<string, number>()

  const keyFor = (agent: { id: string; session?: { id?: string } }): string =>
    agent.session?.id ?? agent.id

  const clearTurnTracking = (key: string, agentId?: string): void => {
    turnStates.delete(key)
    lastSteeredTurnBySession.delete(key)
    if (agentId) {
      turnStates.delete(agentId)
      lastSteeredTurnBySession.delete(agentId)
    }
  }

  const offTurnStopping = ctx.on(
    'agent/turn-stopping',
    async (payload: DshTurnStoppingPayload): Promise<void> => {
      const { agent, turn } = payload
      const sessionId = agent?.session?.id
      if (sessionId) {
        // Clear any steer marker from an earlier stop-check in this turn before
        // deciding whether THIS stop-check steers (so verifier runs once finished).
        lastSteeredTurnBySession.delete(sessionId)
      }

      const cfg = getConfig()
      if (!cfg.alwaysOn) return
      if (payload.signal?.aborted) return
      if (!sessionId) return

      // Delegated subagents are scoped child workers; never auto-nudge them.
      if (isDelegatedSubagent(agent)) return

      let ledger
      try {
        ledger = ctx.bunnyState.getLedger(sessionId)
      } catch (err) {
        ctx.logger.warn(
          'bunny-steward: getLedger(%s) failed during turn-stopping nudge: %s',
          sessionId,
          String(err),
        )
        return
      }
      if (!ledger) return

      // Explicit blockers opt out of auto-nudging so the agent can report back.
      if (ledger.blockers.length > 0) return

      const unfinished = findUnfinishedRequiredSteps(ledger.planSteps)
      if (unfinished.length === 0) return

      const key = keyFor(agent)
      const existing = turnStates.get(key)
      const current: MutableTurnState = existing && existing.turn === turn
        ? existing
        : { turn, nudgesUsed: 0, lastNudgedStepIds: [] }

      // P1-5: Zero-progress circuit breaker — if the previous nudge in this turn
      // resulted in identical planSteps statuses and mutationRevision, stop nudging
      // immediately so the agent can report its blocker instead of burning tokens.
      const progressFingerprint = computeLedgerProgressFingerprint(ledger)
      if (current.nudgesUsed > 0 && current.lastProgressFingerprint === progressFingerprint) {
        ctx.logger.warn(
          'bunny-steward: zero-progress circuit breaker stopped auto-nudge for session "%s" (turn %d, nudgesUsed=%d, fingerprint="%s")',
          key,
          turn,
          current.nudgesUsed,
          progressFingerprint,
        )
        return
      }

      if (current.nudgesUsed >= cfg.maxAutoNudgesPerTurn) {
        ctx.logger.warn(
          'bunny-steward: reached maxAutoNudgesPerTurn (%d) for session "%s" with %d unfinished required step(s)',
          cfg.maxAutoNudgesPerTurn,
          key,
          unfinished.length,
        )
        return
      }

      current.nudgesUsed += 1
      current.lastNudgedStepIds = unfinished.map(s => s.id)
      current.lastProgressFingerprint = progressFingerprint
      turnStates.set(key, current)

      const nudgeMessage = buildUnfinishedPlanNudgeMessage(
        unfinished,
        turn,
        current.nudgesUsed,
        cfg.maxAutoNudgesPerTurn,
      )
      // P0-6: Record only after `await agent.steer(...)` succeeds so downstream
      // `agent/turn-stopping` listeners (e.g. @dsh-bunny/verifier) are not skipped
      // if steering throws or rejects.
      try {
        await agent.steer(nudgeMessage)
        lastSteeredTurnBySession.set(sessionId, turn)
      } catch (err) {
        ctx.logger.warn(
          'bunny-steward: agent.steer failed for session "%s" (turn %d): %s',
          sessionId,
          turn,
          String(err),
        )
      }
    },
    { prepend: true },
  )

  const offAgentStatus = ctx.on('agent/status', (payload: DshAgentStatusPayload): void => {
    if (payload?.status === 'idle' && payload.agent) {
      clearTurnTracking(keyFor(payload.agent), payload.agent.id)
    }
  })

  const offAgentDisposed = ctx.on('agent/disposed', (payload: DshAgentDisposedPayload): void => {
    if (payload?.agent) {
      const key = keyFor(payload.agent)
      clearTurnTracking(key, payload.agent.id)
      onSessionDisposed?.(key)
    }
  })

  const offSessionDisposed = ctx.on(
    'session/disposed',
    (payload: DshSession | { readonly session?: DshSession; readonly id?: string }): void => {
      const sessionId = extractDisposedSessionId(payload)
      if (sessionId) {
        clearTurnTracking(sessionId)
        onSessionDisposed?.(sessionId)
      }
    },
  )

  return {
    getTurnState(agentId: string): StewardTurnState {
      const state = turnStates.get(agentId)
      if (!state) {
        return { nudgesUsed: 0, lastNudgedStepIds: [] }
      }
      return {
        nudgesUsed: state.nudgesUsed,
        lastNudgedStepIds: [...state.lastNudgedStepIds],
      }
    },
    wasSteeredInTurn(sessionId: string, turn: number): boolean {
      return lastSteeredTurnBySession.get(sessionId) === turn
    },
    clearAll(): void {
      turnStates.clear()
      lastSteeredTurnBySession.clear()
    },
    dispose(): void {
      offSessionDisposed()
      offAgentDisposed()
      offAgentStatus()
      offTurnStopping()
      turnStates.clear()
      lastSteeredTurnBySession.clear()
    },
  }
}
