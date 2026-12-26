/**
 * DSH `ToolDefinition` implementations for `bunny_ledger_update` and
 * `bunny_ledger_read`.
 *
 * All parameter and output schemas strictly conform to DSH's supported JSON
 * Schema subset (`type`, `oneOf`, `properties`, `required`,
 * `additionalProperties`, `items`, `enum`, `const`, `description`).
 *
 * @module @dsh-bunny/state/tools
 */

import type {
  BunnyStateService,
  DshContentBlock,
  DshToolDefinition,
  DshToolRunContext,
  JsonValue,
  PlanStepStatus,
  WorkLedger,
  WorkLedgerPatch,
  WorkLedgerPlanStep,
} from './types.js'

const PLAN_STEP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'title', 'status'],
  properties: {
    id: { type: 'string', description: 'Stable identifier for the plan step.' },
    title: { type: 'string', description: 'Concise description of the step.' },
    status: {
      type: 'string',
      enum: ['pending', 'in_progress', 'done', 'blocked'],
      description: 'Lifecycle status of the plan step.',
    },
    required: {
      type: 'boolean',
      description: 'Whether this step must finish before completing the turn.',
    },
  },
}

const WORK_LEDGER_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'goal',
    'planSteps',
    'completed',
    'blockers',
    'evidencePaths',
    'verificationStatus',
    'notes',
    'updatedAt',
  ],
  properties: {
    goal: { type: 'string' },
    planSteps: { type: 'array', items: PLAN_STEP_SCHEMA },
    completed: { type: 'array', items: { type: 'string' } },
    blockers: { type: 'array', items: { type: 'string' } },
    evidencePaths: { type: 'array', items: { type: 'string' } },
    verificationStatus: { type: 'string', enum: ['unverified', 'passed', 'failed'] },
    verificationDetails: { type: 'string' },
    notes: { type: 'string' },
    updatedAt: { type: 'number' },
  },
}

const PRESSURE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['totalTokens', 'contextWindow', 'effectiveWindow', 'ratio'],
  properties: {
    totalTokens: { type: 'number' },
    contextWindow: { type: 'number' },
    effectiveWindow: { type: 'number' },
    ratio: { type: 'number' },
    softPrunedAtStep: { type: 'number' },
  },
}

function createCodedError(message: string, code: string): Error {
  const err = new Error(message) as Error & { code?: string }
  err.code = code
  return err
}

function requireSessionId(toolName: string, exec: DshToolRunContext): string {
  const sessionId = exec.agent?.session?.id
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw createCodedError(`${toolName} requires an active agent session`, 'TOOL_CONTEXT_UNAVAILABLE')
  }
  return sessionId
}

function parseStringArray(raw: unknown, fieldName: string): string[] {
  if (!Array.isArray(raw)) {
    throw createCodedError(`${fieldName} must be an array of strings`, 'INVALID_TOOL_ARGS')
  }
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw createCodedError(`${fieldName} items must be strings`, 'INVALID_TOOL_ARGS')
    }
    out.push(item)
  }
  return out
}

const VALID_PLAN_STATUSES = new Set<PlanStepStatus>(['pending', 'in_progress', 'done', 'blocked'])

function parsePlanSteps(raw: unknown): WorkLedgerPlanStep[] {
  if (!Array.isArray(raw)) {
    throw createCodedError('planSteps must be an array of plan step objects', 'INVALID_TOOL_ARGS')
  }
  const steps: WorkLedgerPlanStep[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw createCodedError('each planSteps entry must be an object', 'INVALID_TOOL_ARGS')
    }
    const obj = item as Record<string, unknown>
    if (typeof obj.id !== 'string' || obj.id.trim().length === 0) {
      throw createCodedError('each planSteps entry requires a non-empty string id', 'INVALID_TOOL_ARGS')
    }
    if (typeof obj.title !== 'string') {
      throw createCodedError(`planSteps entry "${obj.id}" requires a string title`, 'INVALID_TOOL_ARGS')
    }
    if (typeof obj.status !== 'string' || !VALID_PLAN_STATUSES.has(obj.status as PlanStepStatus)) {
      throw createCodedError(
        `planSteps entry "${obj.id}" status must be one of pending, in_progress, done, blocked`,
        'INVALID_TOOL_ARGS',
      )
    }
    if (obj.required !== undefined && typeof obj.required !== 'boolean') {
      throw createCodedError(`planSteps entry "${obj.id}" required must be a boolean`, 'INVALID_TOOL_ARGS')
    }
    steps.push({
      id: obj.id,
      title: obj.title,
      status: obj.status as PlanStepStatus,
      ...(obj.required === undefined ? {} : { required: obj.required }),
    })
  }
  return steps
}

function parseLedgerUpdatePatch(rawArgs: unknown): WorkLedgerPatch {
  if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw createCodedError('bunny_ledger_update arguments must be an object', 'INVALID_TOOL_ARGS')
  }
  const obj = rawArgs as Record<string, unknown>
  const patch: Record<string, unknown> = {}

  if (obj.goal !== undefined) {
    if (typeof obj.goal !== 'string') {
      throw createCodedError('goal must be a string', 'INVALID_TOOL_ARGS')
    }
    patch.goal = obj.goal
  }
  if (obj.planSteps !== undefined) {
    patch.planSteps = parsePlanSteps(obj.planSteps)
  }
  if (obj.replacePlanSteps !== undefined) {
    if (typeof obj.replacePlanSteps !== 'boolean') {
      throw createCodedError('replacePlanSteps must be a boolean', 'INVALID_TOOL_ARGS')
    }
    patch.replacePlanSteps = obj.replacePlanSteps
  }
  if (obj.completed !== undefined) {
    patch.completed = parseStringArray(obj.completed, 'completed')
  }
  if (obj.replaceCompleted !== undefined) {
    if (typeof obj.replaceCompleted !== 'boolean') {
      throw createCodedError('replaceCompleted must be a boolean', 'INVALID_TOOL_ARGS')
    }
    patch.replaceCompleted = obj.replaceCompleted
  }
  if (obj.blockers !== undefined) {
    patch.blockers = parseStringArray(obj.blockers, 'blockers')
  }
  if (obj.evidencePaths !== undefined) {
    patch.evidencePaths = parseStringArray(obj.evidencePaths, 'evidencePaths')
  }
  if (obj.replaceEvidencePaths !== undefined) {
    if (typeof obj.replaceEvidencePaths !== 'boolean') {
      throw createCodedError('replaceEvidencePaths must be a boolean', 'INVALID_TOOL_ARGS')
    }
    patch.replaceEvidencePaths = obj.replaceEvidencePaths
  }
  if (obj.notes !== undefined) {
    if (typeof obj.notes !== 'string') {
      throw createCodedError('notes must be a string', 'INVALID_TOOL_ARGS')
    }
    patch.notes = obj.notes
  }

  return patch as WorkLedgerPatch
}

function ledgerToJson(ledger: WorkLedger): Record<string, JsonValue> {
  return {
    goal: ledger.goal,
    planSteps: ledger.planSteps.map(step => ({
      id: step.id,
      title: step.title,
      status: step.status,
      ...(step.required === undefined ? {} : { required: step.required }),
    })),
    completed: [...ledger.completed],
    blockers: [...ledger.blockers],
    evidencePaths: [...ledger.evidencePaths],
    verificationStatus: ledger.verificationStatus,
    ...(ledger.verificationDetails === undefined ? {} : { verificationDetails: ledger.verificationDetails }),
    notes: ledger.notes,
    updatedAt: ledger.updatedAt,
  }
}

/** Create the `bunny_ledger_update` DSH tool definition. */
export function createLedgerUpdateTool(service: BunnyStateService): DshToolDefinition {
  return {
    name: 'bunny_ledger_update',
    description:
      'Persistently update the current session Work Ledger (goal, planSteps, completed items, active blockers, evidencePaths, notes) so progress survives context compaction and long multi-step turns.',
    host: 'independent',
    isConcurrencySafe: () => false,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        goal: {
          type: 'string',
          description: 'High-level goal of the current task.',
        },
        planSteps: {
          type: 'array',
          description: 'Plan steps to add or update (merged by step id unless replacePlanSteps is true).',
          items: PLAN_STEP_SCHEMA,
        },
        replacePlanSteps: {
          type: 'boolean',
          description: 'When true, replace existing planSteps instead of merging by id.',
        },
        completed: {
          type: 'array',
          description: 'Completed milestone descriptions to append (deduplicated).',
          items: { type: 'string' },
        },
        replaceCompleted: {
          type: 'boolean',
          description: 'When true, replace existing completed entries instead of appending.',
        },
        blockers: {
          type: 'array',
          description: 'Current active blockers (replaces the active blocker list; pass [] to clear).',
          items: { type: 'string' },
        },
        evidencePaths: {
          type: 'array',
          description: 'File or artifact paths supporting completed work (deduplicated).',
          items: { type: 'string' },
        },
        replaceEvidencePaths: {
          type: 'boolean',
          description: 'When true, replace existing evidencePaths instead of appending.',
        },
        notes: {
          type: 'string',
          description: 'Concise durable working notes preserved across compaction.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['sessionId', 'ledger', 'formatted'],
        properties: {
          sessionId: { type: 'string' },
          ledger: WORK_LEDGER_OUTPUT_SCHEMA,
          formatted: { type: 'string' },
        },
      },
      render(_args: unknown, value: JsonValue): DshContentBlock[] {
        const obj = value as { formatted?: string; sessionId?: string }
        const text = typeof obj?.formatted === 'string' && obj.formatted.length > 0
          ? `Work Ledger updated for session ${obj.sessionId ?? ''}:\n${obj.formatted}`
          : `Work Ledger updated for session ${obj?.sessionId ?? ''}.`
        return [{ type: 'text', text }]
      },
    },
    async execute(args: unknown, exec: DshToolRunContext): Promise<JsonValue> {
      exec.signal?.throwIfAborted()
      const sessionId = requireSessionId('bunny_ledger_update', exec)
      const patch = parseLedgerUpdatePatch(args)
      const ledger = await service.upsertLedger(sessionId, patch)
      const formatted = service.formatLedgerContext(sessionId)
      return {
        sessionId,
        ledger: ledgerToJson(ledger),
        formatted,
      }
    },
  }
}

/** Create the `bunny_ledger_read` DSH tool definition. */
export function createLedgerReadTool(service: BunnyStateService): DshToolDefinition {
  return {
    name: 'bunny_ledger_read',
    description:
      'Read the durable Work Ledger and latest context-pressure snapshot for the current session.',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['exists', 'sessionId', 'ledger', 'pressure', 'formatted'],
        properties: {
          exists: { type: 'boolean' },
          sessionId: { type: 'string' },
          ledger: {
            oneOf: [
              { type: 'null' },
              WORK_LEDGER_OUTPUT_SCHEMA,
            ],
          },
          pressure: {
            oneOf: [
              { type: 'null' },
              PRESSURE_OUTPUT_SCHEMA,
            ],
          },
          formatted: { type: 'string' },
        },
      },
      render(_args: unknown, value: JsonValue): DshContentBlock[] {
        const obj = value as { exists?: boolean; formatted?: string; sessionId?: string }
        if (!obj?.exists && (!obj?.formatted || obj.formatted.length === 0)) {
          return [{ type: 'text', text: `No Work Ledger recorded yet for session ${obj?.sessionId ?? ''}.` }]
        }
        return [{ type: 'text', text: obj.formatted ?? '' }]
      },
    },
    async execute(_args: unknown, exec: DshToolRunContext): Promise<JsonValue> {
      exec.signal?.throwIfAborted()
      const sessionId = requireSessionId('bunny_ledger_read', exec)
      const ledger = service.getLedger(sessionId)
      const pressure = service.getPressure(sessionId)
      const formatted = service.formatLedgerContext(sessionId)
      return {
        exists: ledger !== undefined,
        sessionId,
        ledger: ledger ? ledgerToJson(ledger) : null,
        pressure: pressure
          ? {
              totalTokens: pressure.totalTokens,
              contextWindow: pressure.contextWindow,
              effectiveWindow: pressure.effectiveWindow,
              ratio: pressure.ratio,
              ...(pressure.softPrunedAtStep === undefined ? {} : { softPrunedAtStep: pressure.softPrunedAtStep }),
            }
          : null,
        formatted,
      }
    },
  }
}
