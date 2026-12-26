/**
 * Always-On Unfinished-Plan Nudge (`agent/turn-stopping` with `{ prepend: true }`).
 *
 * Runs BEFORE `@dsh-bunny/verifier` so unfinished required Work Ledger
 * `planSteps` are nudged into another step via `agent.steer(...)` before
 * delivery verification runs. Bounded by `maxAutoNudgesPerTurn`, skipped for
 * subagents / aborted turns / ledgers with explicit blockers, and reset when
 * `agent/status` transitions to `'idle'`.
 *
 * @module @dsh-bunny/steward/nudge
 */

import { randomUUID } from 'node:crypto'
import type { WorkLedgerPlanStep } from '@dsh-bunny/state'
import type {
  DshAgentDisposedPayload,
  DshAgentStatusPayload,
  DshRuntimeContext,
  DshTurnStoppingPayload,
  DshUserMessage,
  ResolvedConfig,
  StewardTurnState,
} from './types.js'

/** Source kind stamped on steward auto-nudge messages sent via `agent.steer()`. */
export const NUDGE_SOURCE_KIND = 'bunny-steward-nudge'

interface MutableTurnState {
  nudgesUsed: number
  lastNudgedStepIds: string[]
}

/** Find all required `planSteps` that are still `'pending'` or `'in_progress'`. */
export function findUnfinishedRequiredSteps(
  planSteps: readonly WorkLedgerPlanStep[],
): readonly WorkLedgerPlanStep[] {
  return planSteps.filter(
    step => (step.required ?? true) && (step.status === 'pending' || step.status === 'in_progress'),
  )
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
  clearAll(): void
  dispose(): void
}

/**
 * Register the `{ prepend: true }` `agent/turn-stopping` unfinished-plan nudge
 * hook and `agent/status` / `agent/disposed` counter cleanup hooks.
 */
export function registerUnfinishedPlanNudgeHooks(
  ctx: DshRuntimeContext,
  getConfig: () => ResolvedConfig,
  onAgentDisposed?: (sessionId: string) => void,
): NudgeController {
  const turnStates = new Map<string, MutableTurnState>()

  const keyFor = (agent: { id: string; session?: { id?: string } }): string =>
    agent.session?.id ?? agent.id

  const offTurnStopping = ctx.on(
    'agent/turn-stopping',
    (payload: DshTurnStoppingPayload): void => {
      const cfg = getConfig()
      if (!cfg.alwaysOn) return
      if (payload.signal?.aborted) return

      const { agent, turn } = payload
      if (!agent?.session?.id) return

      // Delegated subagents are scoped child workers; never auto-nudge them.
      if (agent.session.header?.origin === 'subagent') return

      const ledger = ctx.bunnyState.getLedger(agent.session.id)
      if (!ledger) return

      // Explicit blockers opt out of auto-nudging so the agent can report back.
      if (ledger.blockers.length > 0) return

      const unfinished = findUnfinishedRequiredSteps(ledger.planSteps)
      if (unfinished.length === 0) return

      const key = keyFor(agent)
      const current = turnStates.get(key) ?? { nudgesUsed: 0, lastNudgedStepIds: [] }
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
      turnStates.set(key, current)

      const nudgeMessage = buildUnfinishedPlanNudgeMessage(
        unfinished,
        turn,
        current.nudgesUsed,
        cfg.maxAutoNudgesPerTurn,
      )
      agent.steer(nudgeMessage)
    },
    { prepend: true },
  )

  const offAgentStatus = ctx.on('agent/status', (payload: DshAgentStatusPayload): void => {
    if (payload?.status === 'idle' && payload.agent) {
      turnStates.delete(keyFor(payload.agent))
      if (payload.agent.id) {
        turnStates.delete(payload.agent.id)
      }
    }
  })

  const offAgentDisposed = ctx.on('agent/disposed', (payload: DshAgentDisposedPayload): void => {
    if (payload?.agent) {
      const key = keyFor(payload.agent)
      turnStates.delete(key)
      if (payload.agent.id) {
        turnStates.delete(payload.agent.id)
      }
      onAgentDisposed?.(key)
    }
  })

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
    clearAll(): void {
      turnStates.clear()
    },
    dispose(): void {
      offAgentDisposed()
      offAgentStatus()
      offTurnStopping()
      turnStates.clear()
    },
  }
}
