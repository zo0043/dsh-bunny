/**
 * DSH `ToolDefinition` for `bunny_verify_now` — allows manual or agent-initiated
 * two-step delivery verification on demand.
 *
 * Strictly conforms to DSH's supported JSON Schema subset (`assertToolDefinition`
 * and `assertObjectJsonSchema`).
 *
 * @module @dsh-bunny/verifier/tools
 */

import type {
  BunnyVerifierService,
  DshContentBlock,
  DshRuntimeContext,
  DshToolDefinition,
  DshToolRunContext,
  JsonValue,
} from './types.js'
import { formatVerdictSummary } from './verdict.js'

function createCodedError(message: string, code: string): Error {
  const err = new Error(message) as Error & { code?: string }
  err.code = code
  return err
}

/** Create the `bunny_verify_now` DSH tool definition. */
export function createVerifyNowTool(
  service: BunnyVerifierService,
  ctx: DshRuntimeContext,
): DshToolDefinition {
  return {
    name: 'bunny_verify_now',
    description:
      'Run two-step delivery verification (deterministic check commands + independent read-only Verifier) on demand for the current session and record the result in the Work Ledger.',
    host: 'independent',
    isConcurrencySafe: () => false,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        turn: {
          type: 'integer',
          description: 'Optional turn number to verify (defaults to the current turn boundary or 0).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['passed', 'issues', 'requiredFixes', 'source', 'summary'],
        properties: {
          passed: { type: 'boolean' },
          issues: { type: 'array', items: { type: 'string' } },
          requiredFixes: { type: 'array', items: { type: 'string' } },
          source: { type: 'string' },
          summary: { type: 'string' },
        },
      },
      render(_args: unknown, value: JsonValue): DshContentBlock[] {
        const obj = value as { passed?: boolean; summary?: string }
        const status = obj?.passed ? 'PASSED' : 'FAILED'
        const summary = typeof obj?.summary === 'string' && obj.summary.length > 0
          ? obj.summary
          : `Verification ${status.toLowerCase()}.`
        return [{ type: 'text', text: `[bunny_verify_now: ${status}] ${summary}` }]
      },
    },
    async execute(args: unknown, exec: DshToolRunContext): Promise<JsonValue> {
      exec.signal?.throwIfAborted()
      const agent = exec.agent
      if (!agent || !agent.session?.id) {
        throw createCodedError('bunny_verify_now requires an active agent session', 'TOOL_CONTEXT_UNAVAILABLE')
      }
      if (service.isVerifierSession(agent.session.id) || service.isVerifierSession(agent.id)) {
        throw createCodedError(
          'bunny_verify_now cannot be invoked recursively from inside a Verifier session',
          'VERIFIER_RECURSION_FORBIDDEN',
        )
      }

      let turn: number | undefined
      if (args !== undefined && args !== null) {
        if (typeof args !== 'object' || Array.isArray(args)) {
          throw createCodedError('bunny_verify_now arguments must be an object', 'INVALID_TOOL_ARGS')
        }
        const rawTurn = (args as Record<string, unknown>).turn
        if (rawTurn !== undefined) {
          if (typeof rawTurn !== 'number' || !Number.isInteger(rawTurn) || rawTurn < 0) {
            throw createCodedError('turn must be a non-negative integer', 'INVALID_TOOL_ARGS')
          }
          turn = rawTurn
        }
      }

      if (turn === undefined) {
        const boundary = ctx.agents?.turnBoundaryOf?.(agent.session)
        turn = typeof boundary?.lastTurn === 'number' ? boundary.lastTurn : 0
      }

      const verdict = await service.verifyAgentTurn(agent, turn, exec.signal, { updateLedger: true })
      const summary = formatVerdictSummary(verdict)

      return {
        passed: verdict.passed,
        issues: [...verdict.issues],
        requiredFixes: [...verdict.requiredFixes],
        source: verdict.source ?? 'ephemeral-agent',
        summary,
      }
    },
  }
}
