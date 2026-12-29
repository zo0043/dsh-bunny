/**
 * DSH `ToolDefinition` implementations for Work Ledger, Context Offload, and
 * Three-Tier Personal Memory tools in `@dsh-bunny/state`.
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
  MemoryKind,
  MemoryProvenance,
  PlanStepStatus,
  ProfileFactCategory,
  QuarantinedMemoryDecision,
  RecalledMemoryItem,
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
    'mutationRevision',
    'verifiedAtRevision',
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
    mutationRevision: { type: 'integer' },
    verifiedAtRevision: { type: 'integer' },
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
    mutationRevision: ledger.mutationRevision,
    verifiedAtRevision: ledger.verifiedAtRevision,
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

function sliceUtf16Safely(
  text: string,
  offset: number,
  limit: number | undefined,
): { readonly content: string; readonly offset: number; readonly returnedChars: number; readonly totalChars: number; readonly hasMore: boolean } {
  const totalChars = text.length
  let start = Math.min(offset, totalChars)
  // Avoid starting in the middle of a surrogate pair if caller stepped onto a low surrogate.
  if (start > 0 && start < totalChars) {
    const code = text.charCodeAt(start)
    if (code >= 0xdc00 && code <= 0xdfff) {
      const prev = text.charCodeAt(start - 1)
      if (prev >= 0xd800 && prev <= 0xdbff) {
        start -= 1
      }
    }
  }
  let end = limit === undefined ? totalChars : Math.min(totalChars, start + limit)
  if (end > start && end < totalChars) {
    const prev = text.charCodeAt(end - 1)
    const next = text.charCodeAt(end)
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end -= 1
    }
  }
  const content = text.slice(start, end)
  const returnedChars = content.length
  return {
    content,
    offset: start,
    returnedChars,
    totalChars,
    hasMore: start + returnedChars < totalChars,
  }
}

/** Create the `bunny_context_offload` DSH tool definition (NOOA model-driven context offload). */
export function createContextOffloadTool(service: BunnyStateService): DshToolDefinition {
  return {
    name: 'bunny_context_offload',
    description:
      'Store bulky text, logs, or large documents off-context under a durable artifact handle and keep only a compact summary in active context. Use bunny_context_recall later to retrieve full or sliced content.',
    host: 'independent',
    isConcurrencySafe: () => false,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'summary', 'content'],
      properties: {
        title: {
          type: 'string',
          description: 'Short descriptive title for the offloaded artifact.',
        },
        summary: {
          type: 'string',
          description: 'Concise summary of key findings to retain in active context.',
        },
        content: {
          type: 'string',
          description: 'Full bulky text, logs, or raw content to persist off-context.',
        },
        tags: {
          type: 'array',
          description: 'Optional tags categorizing this offloaded artifact.',
          items: { type: 'string' },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['artifactId', 'title', 'summary', 'charsStored'],
        properties: {
          artifactId: { type: 'string' },
          title: { type: 'string' },
          summary: { type: 'string' },
          charsStored: { type: 'integer' },
          tags: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args: unknown, value: JsonValue): DshContentBlock[] {
        const obj = value as {
          artifactId?: string
          title?: string
          summary?: string
          charsStored?: number
        }
        const id = obj?.artifactId ?? ''
        const title = obj?.title ?? ''
        const charsStored = obj?.charsStored ?? 0
        const summary = obj?.summary ?? ''
        const lines = [
          `Offloaded artifact ${id} ("${title}", ${charsStored} chars stored).`,
          ...(summary.length > 0 ? [`Summary: ${summary}`] : []),
          `Recall with bunny_context_recall({ artifactId: "${id}" }).`,
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args: unknown, exec: DshToolRunContext): Promise<JsonValue> {
      exec.signal?.throwIfAborted()
      const sessionId = requireSessionId('bunny_context_offload', exec)
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw createCodedError('bunny_context_offload arguments must be an object', 'INVALID_TOOL_ARGS')
      }
      const obj = args as Record<string, unknown>
      if (typeof obj.title !== 'string' || obj.title.trim().length === 0) {
        throw createCodedError('title must be a non-empty string', 'INVALID_TOOL_ARGS')
      }
      if (typeof obj.summary !== 'string') {
        throw createCodedError('summary must be a string', 'INVALID_TOOL_ARGS')
      }
      if (typeof obj.content !== 'string') {
        throw createCodedError('content must be a string', 'INVALID_TOOL_ARGS')
      }
      const tags = obj.tags !== undefined ? parseStringArray(obj.tags, 'tags') : undefined

      const handle = await service.offloadArtifact(sessionId, {
        title: obj.title,
        summary: obj.summary,
        content: obj.content,
        ...(tags === undefined ? {} : { tags }),
      })

      return {
        artifactId: handle.artifactId,
        title: handle.title,
        summary: handle.summary,
        charsStored: handle.charsStored,
        ...(handle.tags.length > 0 ? { tags: [...handle.tags] } : {}),
      }
    },
  }
}

/** Create the `bunny_context_recall` DSH tool definition (full or character-sliced artifact recall). */
export function createContextRecallTool(service: BunnyStateService): DshToolDefinition {
  return {
    name: 'bunny_context_recall',
    description:
      'Retrieve full or character-sliced content for a previously offloaded context artifact by artifactId. Pass offset and limit to inspect large artifacts incrementally without overflowing context.',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['artifactId'],
      properties: {
        artifactId: {
          type: 'string',
          description: 'Identifier of the offloaded artifact to retrieve.',
        },
        offset: {
          type: 'integer',
          description: 'Optional 0-based character offset into the stored content (defaults to 0).',
        },
        limit: {
          type: 'integer',
          description: 'Optional maximum number of characters to return starting at offset.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: [
          'found',
          'artifactId',
          'title',
          'summary',
          'content',
          'offset',
          'returnedChars',
          'totalChars',
          'hasMore',
        ],
        properties: {
          found: { type: 'boolean' },
          artifactId: { type: 'string' },
          title: { type: 'string' },
          summary: { type: 'string' },
          content: { type: 'string' },
          offset: { type: 'integer' },
          returnedChars: { type: 'integer' },
          totalChars: { type: 'integer' },
          hasMore: { type: 'boolean' },
          tags: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args: unknown, value: JsonValue): DshContentBlock[] {
        const obj = value as {
          found?: boolean
          artifactId?: string
          title?: string
          summary?: string
          content?: string
          offset?: number
          returnedChars?: number
          totalChars?: number
          hasMore?: boolean
        }
        const id = obj?.artifactId ?? ''
        if (!obj?.found) {
          return [{
            type: 'text',
            text: `Artifact "${id}" was not found in this session (it may not exist or may have been evicted).`,
          }]
        }
        const offset = obj.offset ?? 0
        const returnedChars = obj.returnedChars ?? 0
        const totalChars = obj.totalChars ?? 0
        const rangeEnd = offset + returnedChars
        const moreNote = obj.hasMore ? `; more available at offset=${rangeEnd}` : ''
        const lines = [
          `Artifact ${id}: ${obj.title ?? ''} (chars ${offset}..${rangeEnd} of ${totalChars}${moreNote})`,
          ...(obj.summary && obj.summary.length > 0 ? [`Summary: ${obj.summary}`] : []),
          '---',
          obj.content ?? '',
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args: unknown, exec: DshToolRunContext): Promise<JsonValue> {
      exec.signal?.throwIfAborted()
      const sessionId = requireSessionId('bunny_context_recall', exec)
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw createCodedError('bunny_context_recall arguments must be an object', 'INVALID_TOOL_ARGS')
      }
      const obj = args as Record<string, unknown>
      if (typeof obj.artifactId !== 'string' || obj.artifactId.trim().length === 0) {
        throw createCodedError('artifactId must be a non-empty string', 'INVALID_TOOL_ARGS')
      }
      const artifactId = obj.artifactId.trim()

      let offset = 0
      if (obj.offset !== undefined) {
        if (typeof obj.offset !== 'number' || !Number.isInteger(obj.offset) || obj.offset < 0) {
          throw createCodedError('offset must be a non-negative integer', 'INVALID_TOOL_ARGS')
        }
        offset = obj.offset
      }

      let limit: number | undefined
      if (obj.limit !== undefined) {
        if (typeof obj.limit !== 'number' || !Number.isInteger(obj.limit) || obj.limit < 0) {
          throw createCodedError('limit must be a non-negative integer', 'INVALID_TOOL_ARGS')
        }
        limit = obj.limit
      }

      const artifact = service.recallArtifact(sessionId, artifactId)
      if (!artifact) {
        return {
          found: false,
          artifactId,
          title: '',
          summary: '',
          content: '',
          offset: 0,
          returnedChars: 0,
          totalChars: 0,
          hasMore: false,
        }
      }

      const sliced = sliceUtf16Safely(artifact.content, offset, limit)
      return {
        found: true,
        artifactId: artifact.artifactId,
        title: artifact.title,
        summary: artifact.summary,
        content: sliced.content,
        offset: sliced.offset,
        returnedChars: sliced.returnedChars,
        totalChars: sliced.totalChars,
        hasMore: sliced.hasMore,
        ...(artifact.tags.length > 0 ? { tags: [...artifact.tags] } : {}),
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Three-Tier Personal Memory Tools (P1-1)
// ---------------------------------------------------------------------------

const VALID_MEMORY_KINDS = new Set<MemoryKind>(['profile', 'episode', 'procedure'])
const VALID_PROFILE_CATEGORIES = new Set<ProfileFactCategory>([
  'preference',
  'stack',
  'constraint',
  'contact',
  'fact',
])
const VALID_PROVENANCES = new Set<MemoryProvenance>(['user_explicit', 'inferred'])

const MEMORY_ITEM_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'kind', 'scope', 'score', 'utilityScore', 'quarantined', 'timestamp', 'summary'],
  properties: {
    id: { type: 'string' },
    kind: { type: 'string', enum: ['profile', 'episode', 'procedure'] },
    scope: { type: 'string' },
    score: { type: 'number' },
    utilityScore: { type: 'number' },
    quarantined: { type: 'boolean' },
    taintSources: { type: 'array', items: { type: 'string' } },
    timestamp: { type: 'number' },
    summary: { type: 'string' },
    category: { type: 'string', enum: ['preference', 'stack', 'constraint', 'contact', 'fact'] },
    key: { type: 'string' },
    value: { type: 'string' },
    confidence: { type: 'number' },
    provenance: { type: 'string', enum: ['user_explicit', 'inferred'] },
    outcome: { type: 'string', enum: ['passed', 'failed', 'aborted'] },
    reworkCount: { type: 'integer' },
    lessons: { type: 'array', items: { type: 'string' } },
    triggerPattern: { type: 'string' },
    ruleText: { type: 'string' },
    successCount: { type: 'integer' },
    failureCount: { type: 'integer' },
    verified: { type: 'boolean' },
    revision: { type: 'integer' },
    pinned: { type: 'boolean' },
    expiresAt: { type: 'number' },
  },
}

function recalledItemToJson(item: RecalledMemoryItem): Record<string, JsonValue> {
  const base: Record<string, JsonValue> = {
    id: item.id,
    kind: item.kind,
    scope: item.scope,
    score: item.score,
    utilityScore: item.utilityScore,
    quarantined: item.quarantined,
    ...(item.taintSources === undefined ? {} : { taintSources: [...item.taintSources] }),
    timestamp: item.timestamp,
    summary: item.summaryText,
  }
  if (item.fact !== undefined) {
    base.category = item.fact.category
    base.key = item.fact.key
    base.value = item.fact.value
    base.confidence = item.fact.confidence
    base.provenance = item.fact.provenance
    if (item.fact.revision !== undefined) base.revision = item.fact.revision
    if (item.fact.pinned !== undefined) base.pinned = item.fact.pinned
    if (item.fact.expiresAt !== undefined) base.expiresAt = item.fact.expiresAt
  } else if (item.episode !== undefined) {
    base.outcome = item.episode.outcome
    base.reworkCount = item.episode.reworkCount
    base.lessons = [...item.episode.lessons]
    if (item.episode.pinned !== undefined) base.pinned = item.episode.pinned
    if (item.episode.expiresAt !== undefined) base.expiresAt = item.episode.expiresAt
  } else if (item.procedure !== undefined) {
    base.triggerPattern = item.procedure.triggerPattern
    base.ruleText = item.procedure.ruleText
    base.successCount = item.procedure.successCount
    base.failureCount = item.procedure.failureCount
    base.verified = item.procedure.verified
    if (item.procedure.revision !== undefined) base.revision = item.procedure.revision
    if (item.procedure.pinned !== undefined) base.pinned = item.procedure.pinned
    if (item.procedure.expiresAt !== undefined) base.expiresAt = item.procedure.expiresAt
  }
  return base
}

function parseMemoryKinds(raw: unknown): MemoryKind[] {
  if (!Array.isArray(raw)) {
    throw createCodedError('kinds must be an array of memory kinds (profile, episode, procedure)', 'INVALID_TOOL_ARGS')
  }
  const out: MemoryKind[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_MEMORY_KINDS.has(item as MemoryKind)) {
      throw createCodedError(
        `Invalid memory kind "${String(item)}". Expected one of profile, episode, procedure.`,
        'INVALID_TOOL_ARGS',
      )
    }
    out.push(item as MemoryKind)
  }
  return out
}

/** Create the `bunny_memory_remember` DSH tool definition. */
export function createMemoryRememberTool(service: BunnyStateService): DshToolDefinition {
  return {
    name: 'bunny_memory_remember',
    description:
      'Persist a durable semantic profile fact or procedural workflow rule into scoped Personal Memory. Automatically deduplicates, supersedes, or merges clean conflicts on normalized keys, and auto-quarantines memories written during tainted sessions without overwriting clean active records.',
    host: 'independent',
    isConcurrencySafe: () => false,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: {
        kind: {
          type: 'string',
          enum: ['profile', 'procedure'],
          description: "Memory tier to save: 'profile' for user/project facts or 'procedure' for reusable workflow rules.",
        },
        scope: {
          type: 'string',
          description: "Target scope: 'global', 'repo' (current repository), 'repo:<sha12>', or 'project:<id>'. Defaults to current repo scope when cwd is available, otherwise 'global'.",
        },
        category: {
          type: 'string',
          enum: ['preference', 'stack', 'constraint', 'contact', 'fact'],
          description: "Required when kind='profile': semantic category for the fact.",
        },
        key: {
          type: 'string',
          description: "Required when kind='profile': concise key for the fact (normalized across separator variants).",
        },
        value: {
          type: 'string',
          description: "Required when kind='profile': durable fact value to remember.",
        },
        confidence: {
          type: 'number',
          description: "Optional when kind='profile': confidence score between 0 and 1 (defaults to 1.0).",
        },
        provenance: {
          type: 'string',
          enum: ['user_explicit', 'inferred'],
          description: "Optional when kind='profile': whether the fact was stated explicitly by the user or inferred.",
        },
        trigger_pattern: {
          type: 'string',
          description: "Required when kind='procedure': situation or trigger condition when this rule applies.",
        },
        rule_text: {
          type: 'string',
          description: "Required when kind='procedure': actionable procedural rule or heuristic.",
        },
        verified: {
          type: 'boolean',
          description: "Optional when kind='procedure': whether this procedural rule has been verified.",
        },
        pinned: {
          type: 'boolean',
          description: 'Optional: when true, pins this memory so automatic TTL expiry and capacity-capped eviction never remove it.',
        },
        ttl_days: {
          type: 'number',
          description: 'Optional: explicit time-to-live in days (converted to expiresAt; must be >= 0, 0 omits explicit expiry).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'kind', 'scope', 'quarantined'],
        properties: {
          id: { type: 'string' },
          kind: { type: 'string', enum: ['profile', 'procedure'] },
          scope: { type: 'string' },
          quarantined: { type: 'boolean' },
          taintSources: { type: 'array', items: { type: 'string' } },
          conflictResolution: {
            type: 'string',
            enum: ['created', 'deduplicated', 'superseded', 'merged', 'quarantined_conflict'],
          },
          previousValue: { type: 'string' },
          conflictingRecordId: { type: 'string' },
          revision: { type: 'integer' },
          pinned: { type: 'boolean' },
          expiresAt: { type: 'number' },
        },
      },
      render(_args: unknown, value: JsonValue): DshContentBlock[] {
        const obj = value as {
          id?: string
          kind?: string
          scope?: string
          quarantined?: boolean
          taintSources?: string[]
          conflictResolution?: string
          previousValue?: string
          conflictingRecordId?: string
          revision?: number
        }
        if (obj?.quarantined) {
          const sources = Array.isArray(obj.taintSources) && obj.taintSources.length > 0
            ? obj.taintSources.join(', ')
            : 'untrusted_input'
          const conflictNote = obj.conflictingRecordId
            ? ` (active record ${obj.conflictingRecordId} left untouched)`
            : ''
          return [{
            type: 'text',
            text: `Saved ${obj.kind ?? 'memory'} ${obj.id ?? ''} (scope=${obj.scope ?? 'global'}) in QUARANTINED state due to untrusted session input [${sources}]${conflictNote}. It will not be injected or recalled by default until reviewed by a human operator.`,
          }]
        }
        const revTag = obj?.revision !== undefined ? `, rev=${obj.revision}` : ''
        const resTag = obj?.conflictResolution ? `, resolution=${obj.conflictResolution}` : ''
        const prevTag = obj?.previousValue ? ` (previous: "${obj.previousValue}")` : ''
        return [{
          type: 'text',
          text: `Saved active ${obj?.kind ?? 'memory'} ${obj?.id ?? ''} (scope=${obj?.scope ?? 'global'}${revTag}${resTag})${prevTag}.`,
        }]
      },
    },
    async execute(args: unknown, exec: DshToolRunContext): Promise<JsonValue> {
      exec.signal?.throwIfAborted()
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw createCodedError('bunny_memory_remember arguments must be an object', 'INVALID_TOOL_ARGS')
      }
      const obj = args as Record<string, unknown>
      const kind = obj.kind
      if (kind !== 'profile' && kind !== 'procedure') {
        throw createCodedError('kind must be "profile" or "procedure"', 'INVALID_TOOL_ARGS')
      }

      const scope = obj.scope !== undefined
        ? (typeof obj.scope === 'string' ? obj.scope : (() => {
            throw createCodedError('scope must be a string', 'INVALID_TOOL_ARGS')
          })())
        : undefined
      let pinned: boolean | undefined
      if (obj.pinned !== undefined) {
        if (typeof obj.pinned !== 'boolean') {
          throw createCodedError('pinned must be a boolean', 'INVALID_TOOL_ARGS')
        }
        pinned = obj.pinned
      }
      let ttlDays: number | undefined
      if (obj.ttl_days !== undefined) {
        if (typeof obj.ttl_days !== 'number' || !Number.isFinite(obj.ttl_days) || obj.ttl_days < 0) {
          throw createCodedError('ttl_days must be a non-negative finite number', 'INVALID_TOOL_ARGS')
        }
        ttlDays = obj.ttl_days
      }
      const sessionId = exec.agent?.session?.id
      const cwd = exec.agent?.session?.header?.cwd

      if (kind === 'profile') {
        if (typeof obj.category !== 'string' || !VALID_PROFILE_CATEGORIES.has(obj.category as ProfileFactCategory)) {
          throw createCodedError(
            'category must be one of preference, stack, constraint, contact, fact',
            'INVALID_TOOL_ARGS',
          )
        }
        if (typeof obj.key !== 'string' || obj.key.trim().length === 0) {
          throw createCodedError('key must be a non-empty string for kind="profile"', 'INVALID_TOOL_ARGS')
        }
        if (typeof obj.value !== 'string' || obj.value.trim().length === 0) {
          throw createCodedError('value must be a non-empty string for kind="profile"', 'INVALID_TOOL_ARGS')
        }
        let confidence: number | undefined
        if (obj.confidence !== undefined) {
          if (typeof obj.confidence !== 'number' || !Number.isFinite(obj.confidence) || obj.confidence < 0 || obj.confidence > 1) {
            throw createCodedError('confidence must be a finite number between 0 and 1', 'INVALID_TOOL_ARGS')
          }
          confidence = obj.confidence
        }
        let provenance: MemoryProvenance | undefined
        if (obj.provenance !== undefined) {
          if (typeof obj.provenance !== 'string' || !VALID_PROVENANCES.has(obj.provenance as MemoryProvenance)) {
            throw createCodedError('provenance must be "user_explicit" or "inferred"', 'INVALID_TOOL_ARGS')
          }
          provenance = obj.provenance as MemoryProvenance
        }

        try {
          const saved = await service.rememberFact({
            ...(scope === undefined ? {} : { scope }),
            ...(cwd === undefined ? {} : { cwd }),
            ...(sessionId === undefined ? {} : { sessionId }),
            category: obj.category as ProfileFactCategory,
            key: obj.key,
            value: obj.value,
            ...(confidence === undefined ? {} : { confidence }),
            ...(provenance === undefined ? {} : { provenance }),
            ...(pinned === undefined ? {} : { pinned }),
            ...(ttlDays === undefined ? {} : { ttl_days: ttlDays }),
          })
          return {
            id: saved.id,
            kind: 'profile',
            scope: saved.scope,
            quarantined: saved.quarantined,
            ...(saved.taintSources === undefined ? {} : { taintSources: [...saved.taintSources] }),
            conflictResolution: saved.conflictResolution,
            ...(saved.previousValue === undefined ? {} : { previousValue: saved.previousValue }),
            ...(saved.conflictingRecordId === undefined ? {} : { conflictingRecordId: saved.conflictingRecordId }),
            ...(saved.revision === undefined ? {} : { revision: saved.revision }),
            ...(saved.pinned === undefined ? {} : { pinned: saved.pinned }),
            ...(saved.expiresAt === undefined ? {} : { expiresAt: saved.expiresAt }),
          }
        } catch (error) {
          throw createCodedError(
            error instanceof Error ? error.message : String(error),
            'INVALID_TOOL_ARGS',
          )
        }
      }

      if (typeof obj.trigger_pattern !== 'string' || obj.trigger_pattern.trim().length === 0) {
        throw createCodedError('trigger_pattern must be a non-empty string for kind="procedure"', 'INVALID_TOOL_ARGS')
      }
      if (typeof obj.rule_text !== 'string' || obj.rule_text.trim().length === 0) {
        throw createCodedError('rule_text must be a non-empty string for kind="procedure"', 'INVALID_TOOL_ARGS')
      }
      if (obj.verified !== undefined && typeof obj.verified !== 'boolean') {
        throw createCodedError('verified must be a boolean', 'INVALID_TOOL_ARGS')
      }

      try {
        const saved = await service.upsertProcedure({
          ...(scope === undefined ? {} : { scope }),
          ...(cwd === undefined ? {} : { cwd }),
          ...(sessionId === undefined ? {} : { sessionId }),
          triggerPattern: obj.trigger_pattern,
          ruleText: obj.rule_text,
          ...(obj.verified === undefined ? {} : { verified: obj.verified }),
          ...(pinned === undefined ? {} : { pinned }),
          ...(ttlDays === undefined ? {} : { ttl_days: ttlDays }),
        })
        return {
          id: saved.id,
          kind: 'procedure',
          scope: saved.scope,
          quarantined: saved.quarantined,
          ...(saved.taintSources === undefined ? {} : { taintSources: [...saved.taintSources] }),
          conflictResolution: saved.conflictResolution,
          ...(saved.previousValue === undefined ? {} : { previousValue: saved.previousValue }),
          ...(saved.conflictingRecordId === undefined ? {} : { conflictingRecordId: saved.conflictingRecordId }),
          ...(saved.revision === undefined ? {} : { revision: saved.revision }),
          ...(saved.pinned === undefined ? {} : { pinned: saved.pinned }),
          ...(saved.expiresAt === undefined ? {} : { expiresAt: saved.expiresAt }),
        }
      } catch (error) {
        throw createCodedError(
          error instanceof Error ? error.message : String(error),
          'INVALID_TOOL_ARGS',
        )
      }
    },
  }
}

/** Create the `bunny_memory_recall` DSH tool definition. */
export function createMemoryRecallTool(service: BunnyStateService): DshToolDefinition {
  return {
    name: 'bunny_memory_recall',
    description:
      'Query scoped Personal Memory (profile facts, procedural rules, and past episodes) ranked by hybrid BM25 + optional dense embedding relevance, recency, and MemRL utility score. Quarantined memories are excluded by default unless include_quarantined is true.',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description: 'Optional keywords or phrase to search memories.',
        },
        kinds: {
          type: 'array',
          description: 'Optional subset of memory tiers to search (profile, episode, procedure).',
          items: { type: 'string', enum: ['profile', 'episode', 'procedure'] },
        },
        scope: {
          type: 'string',
          description: "Optional scope filter ('global', 'repo', 'repo:<sha12>', or 'project:<id>').",
        },
        project_scopes: {
          type: 'array',
          description: "Optional additional 'project:<id>' scopes to include alongside global and current repo scopes.",
          items: { type: 'string' },
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of memories to return (defaults to 10).',
        },
        include_quarantined: {
          type: 'boolean',
          description: 'When true, include quarantined memories for operator inspection (defaults to false).',
        },
        since_ms: {
          type: 'integer',
          description: 'Optional epoch timestamp in milliseconds; only memories updated/recorded at or after since_ms are returned.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['activeScope', 'total', 'items'],
        properties: {
          activeScope: { type: 'string' },
          total: { type: 'integer' },
          items: { type: 'array', items: MEMORY_ITEM_OUTPUT_SCHEMA },
        },
      },
      render(_args: unknown, value: JsonValue): DshContentBlock[] {
        const obj = value as {
          activeScope?: string
          total?: number
          items?: Array<{ id?: string; kind?: string; scope?: string; quarantined?: boolean; summary?: string }>
        }
        const items = Array.isArray(obj?.items) ? obj.items : []
        if (items.length === 0) {
          return [{
            type: 'text',
            text: `No matching personal memories found for scope ${obj?.activeScope ?? 'global'}.`,
          }]
        }
        const lines = [`Recalled ${items.length} memory item(s) (activeScope=${obj?.activeScope ?? 'global'}):`]
        for (const item of items) {
          const qTag = item.quarantined ? ' [QUARANTINED]' : ''
          lines.push(`- (${item.kind ?? 'memory'}:${item.id ?? ''}, ${item.scope ?? ''}${qTag}) ${item.summary ?? ''}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args: unknown, exec: DshToolRunContext): Promise<JsonValue> {
      exec.signal?.throwIfAborted()
      const obj = args === undefined || args === null
        ? {}
        : (typeof args === 'object' && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : (() => {
                throw createCodedError('bunny_memory_recall arguments must be an object', 'INVALID_TOOL_ARGS')
              })())

      let query: string | undefined
      if (obj.query !== undefined) {
        if (typeof obj.query !== 'string') {
          throw createCodedError('query must be a string', 'INVALID_TOOL_ARGS')
        }
        query = obj.query
      }

      const kinds = obj.kinds !== undefined ? parseMemoryKinds(obj.kinds) : undefined

      let scope: string | undefined
      if (obj.scope !== undefined) {
        if (typeof obj.scope !== 'string') {
          throw createCodedError('scope must be a string', 'INVALID_TOOL_ARGS')
        }
        scope = obj.scope
      }

      const projectScopes = obj.project_scopes !== undefined
        ? parseStringArray(obj.project_scopes, 'project_scopes')
        : undefined

      let limit: number | undefined
      if (obj.limit !== undefined) {
        if (typeof obj.limit !== 'number' || !Number.isInteger(obj.limit) || obj.limit < 1) {
          throw createCodedError('limit must be a positive integer', 'INVALID_TOOL_ARGS')
        }
        limit = obj.limit
      }

      let includeQuarantined = false
      if (obj.include_quarantined !== undefined) {
        if (typeof obj.include_quarantined !== 'boolean') {
          throw createCodedError('include_quarantined must be a boolean', 'INVALID_TOOL_ARGS')
        }
        includeQuarantined = obj.include_quarantined
      }

      let sinceTimestamp: number | undefined
      if (obj.since_ms !== undefined) {
        if (typeof obj.since_ms !== 'number' || !Number.isFinite(obj.since_ms) || obj.since_ms < 0) {
          throw createCodedError('since_ms must be a non-negative integer timestamp', 'INVALID_TOOL_ARGS')
        }
        sinceTimestamp = Math.trunc(obj.since_ms)
      }

      const cwd = exec.agent?.session?.header?.cwd
      const activeScope = service.deriveRepoScope(cwd)

      try {
        const recalled = await service.recallMemoryAsync({
          ...(query === undefined ? {} : { query }),
          ...(cwd === undefined ? {} : { cwd }),
          ...(scope === undefined ? {} : { scope }),
          ...(projectScopes === undefined ? {} : { projectScopes }),
          ...(kinds === undefined ? {} : { kinds }),
          ...(limit === undefined ? {} : { limit }),
          includeQuarantined,
          ...(sinceTimestamp === undefined ? {} : { sinceTimestamp }),
        })

        return {
          activeScope,
          total: recalled.length,
          items: recalled.map(recalledItemToJson),
        }
      } catch (error) {
        throw createCodedError(
          error instanceof Error ? error.message : String(error),
          'INVALID_TOOL_ARGS',
        )
      }
    },
  }
}

/** Create the `bunny_memory_forget` DSH tool definition. */
export function createMemoryForgetTool(service: BunnyStateService): DshToolDefinition {
  return {
    name: 'bunny_memory_forget',
    description:
      'Delete a specific Personal Memory record by id, list scoped records with their IDs, or clear all records in an explicitly targeted scope.',
    host: 'independent',
    isConcurrencySafe: () => false,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: {
          type: 'string',
          description: 'Specific memory record ID to delete.',
        },
        action: {
          type: 'string',
          enum: ['delete', 'list', 'clear_scoped'],
          description: "Operation mode: 'delete' a single record by id (default when id is given), 'list' scoped records, or 'clear_scoped' to delete all matching records in the target scope.",
        },
        scope: {
          type: 'string',
          description: "Target scope ('global', 'repo', 'repo:<sha12>', or 'project:<id>') used with action='list' or action='clear_scoped'.",
        },
        kinds: {
          type: 'array',
          description: 'Optional subset of memory kinds to list or clear.',
          items: { type: 'string', enum: ['profile', 'episode', 'procedure'] },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'deleted', 'deletedCount', 'deletedIds'],
        properties: {
          action: { type: 'string', enum: ['delete', 'list', 'clear_scoped'] },
          deleted: { type: 'boolean' },
          deletedCount: { type: 'integer' },
          deletedIds: { type: 'array', items: { type: 'string' } },
          items: { type: 'array', items: MEMORY_ITEM_OUTPUT_SCHEMA },
        },
      },
      render(_args: unknown, value: JsonValue): DshContentBlock[] {
        const obj = value as {
          action?: string
          deleted?: boolean
          deletedCount?: number
          deletedIds?: string[]
          items?: Array<{ id?: string; kind?: string; scope?: string; summary?: string }>
        }
        if (obj?.action === 'list') {
          const items = Array.isArray(obj.items) ? obj.items : []
          if (items.length === 0) {
            return [{ type: 'text', text: 'No memories found in the requested scope.' }]
          }
          const lines = [`Listed ${items.length} memory record(s):`]
          for (const item of items) {
            lines.push(`- ${item.id ?? ''} [${item.kind ?? ''}, ${item.scope ?? ''}]: ${item.summary ?? ''}`)
          }
          return [{ type: 'text', text: lines.join('\n') }]
        }
        if (obj?.deleted) {
          const ids = Array.isArray(obj.deletedIds) ? obj.deletedIds.join(', ') : ''
          return [{
            type: 'text',
            text: `Deleted ${obj.deletedCount ?? 0} memory record(s): ${ids}.`,
          }]
        }
        return [{ type: 'text', text: 'No matching memory records were deleted.' }]
      },
    },
    async execute(args: unknown, exec: DshToolRunContext): Promise<JsonValue> {
      exec.signal?.throwIfAborted()
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw createCodedError('bunny_memory_forget arguments must be an object', 'INVALID_TOOL_ARGS')
      }
      const obj = args as Record<string, unknown>

      const action = obj.action !== undefined
        ? obj.action
        : (typeof obj.id === 'string' && obj.id.trim().length > 0 ? 'delete' : 'list')

      if (action !== 'delete' && action !== 'list' && action !== 'clear_scoped') {
        throw createCodedError('action must be one of delete, list, clear_scoped', 'INVALID_TOOL_ARGS')
      }

      const kinds = obj.kinds !== undefined ? parseMemoryKinds(obj.kinds) : undefined
      let scope: string | undefined
      if (obj.scope !== undefined) {
        if (typeof obj.scope !== 'string') {
          throw createCodedError('scope must be a string', 'INVALID_TOOL_ARGS')
        }
        scope = obj.scope
      }
      const cwd = exec.agent?.session?.header?.cwd

      if (action === 'list') {
        try {
          const items = service.recallMemory({
            ...(cwd === undefined ? {} : { cwd }),
            ...(scope === undefined ? {} : { scope }),
            ...(kinds === undefined ? {} : { kinds }),
            limit: 50,
            includeQuarantined: true,
          })
          return {
            action: 'list',
            deleted: false,
            deletedCount: 0,
            deletedIds: [],
            items: items.map(recalledItemToJson),
          }
        } catch (error) {
          throw createCodedError(
            error instanceof Error ? error.message : String(error),
            'INVALID_TOOL_ARGS',
          )
        }
      }

      if (action === 'clear_scoped') {
        // Prevent accidentally clearing 'global' when neither explicit scope nor cwd is provided.
        if (scope === undefined && (cwd === undefined || cwd.trim().length === 0)) {
          throw createCodedError(
            'clear_scoped requires an explicit scope (e.g. "global", "repo:<sha12>", or "project:<id>") when session cwd is unavailable',
            'INVALID_TOOL_ARGS',
          )
        }
        try {
          const res = await service.forgetMemory({
            clearScoped: true,
            ...(scope === undefined ? { scope: 'repo' } : { scope }),
            ...(cwd === undefined ? {} : { cwd }),
            ...(kinds === undefined ? {} : { kinds }),
          })
          return {
            action: 'clear_scoped',
            deleted: res.deleted,
            deletedCount: res.deletedCount,
            deletedIds: [...res.deletedIds],
          }
        } catch (error) {
          throw createCodedError(
            error instanceof Error ? error.message : String(error),
            'INVALID_TOOL_ARGS',
          )
        }
      }

      if (typeof obj.id !== 'string' || obj.id.trim().length === 0) {
        throw createCodedError('id must be a non-empty string for action="delete"', 'INVALID_TOOL_ARGS')
      }
      const res = await service.forgetMemory(obj.id.trim())
      return {
        action: 'delete',
        deleted: res.deleted,
        deletedCount: res.deletedCount,
        deletedIds: [...res.deletedIds],
      }
    },
  }
}

/** Create the `bunny_memory_approve_quarantined` DSH tool definition. */
export function createMemoryApproveQuarantinedTool(service: BunnyStateService): DshToolDefinition {
  return {
    name: 'bunny_memory_approve_quarantined',
    description:
      'Approve (promote into active long-term memory, applying conflict resolution if a matching clean key exists) or reject (permanently delete) a quarantined memory record. Requires explicit human operator confirmation and is prohibited for delegated subagents.',
    host: 'independent',
    isConcurrencySafe: () => false,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'decision'],
      properties: {
        id: {
          type: 'string',
          description: 'ID of the quarantined memory record to approve or reject.',
        },
        decision: {
          type: 'string',
          enum: ['approve', 'reject'],
          description: "'approve' to promote the memory into active recall/injection, or 'reject' to permanently delete it.",
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['found', 'id', 'decision', 'status'],
        properties: {
          found: { type: 'boolean' },
          id: { type: 'string' },
          decision: { type: 'string', enum: ['approve', 'reject'] },
          status: {
            type: 'string',
            enum: ['approved', 'rejected', 'not_found', 'already_active', 'not_quarantined'],
          },
          kind: { type: 'string', enum: ['profile', 'episode', 'procedure'] },
          scope: { type: 'string' },
          quarantined: { type: 'boolean' },
          conflictResolution: {
            type: 'string',
            enum: ['created', 'deduplicated', 'superseded', 'merged', 'quarantined_conflict'],
          },
          mergedIntoId: { type: 'string' },
          previousValue: { type: 'string' },
        },
      },
      render(_args: unknown, value: JsonValue): DshContentBlock[] {
        const obj = value as {
          found?: boolean
          id?: string
          decision?: string
          status?: string
          kind?: string
          scope?: string
          conflictResolution?: string
          mergedIntoId?: string
        }
        if (!obj?.found) {
          return [{ type: 'text', text: `Quarantined memory "${obj?.id ?? ''}" was not found.` }]
        }
        if (obj.status === 'approved') {
          const mergeNote = obj.mergedIntoId && obj.conflictResolution
            ? ` (${obj.conflictResolution} into ${obj.mergedIntoId})`
            : ''
          return [{
            type: 'text',
            text: `Approved and promoted ${obj.kind ?? 'memory'} "${obj.id ?? ''}" (scope=${obj.scope ?? 'global'})${mergeNote} into active personal memory.`,
          }]
        }
        if (obj.status === 'rejected') {
          return [{
            type: 'text',
            text: `Rejected and permanently deleted quarantined ${obj.kind ?? 'memory'} "${obj.id ?? ''}".`,
          }]
        }
        return [{
          type: 'text',
          text: `Memory "${obj.id ?? ''}" (${obj.kind ?? 'memory'}) is not quarantined (status=${obj.status ?? 'unknown'}).`,
        }]
      },
    },
    async execute(args: unknown, exec: DshToolRunContext): Promise<JsonValue> {
      exec.signal?.throwIfAborted()
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw createCodedError('bunny_memory_approve_quarantined arguments must be an object', 'INVALID_TOOL_ARGS')
      }
      const obj = args as Record<string, unknown>
      if (typeof obj.id !== 'string' || obj.id.trim().length === 0) {
        throw createCodedError('id must be a non-empty string', 'INVALID_TOOL_ARGS')
      }
      if (obj.decision !== 'approve' && obj.decision !== 'reject') {
        throw createCodedError('decision must be "approve" or "reject"', 'INVALID_TOOL_ARGS')
      }

      const res = await service.approveQuarantinedMemory(obj.id.trim(), obj.decision as QuarantinedMemoryDecision)
      return {
        found: res.found,
        id: res.id,
        decision: res.decision,
        status: res.status,
        ...(res.kind === undefined ? {} : { kind: res.kind }),
        ...(res.scope === undefined ? {} : { scope: res.scope }),
        ...(res.quarantined === undefined ? {} : { quarantined: res.quarantined }),
        ...(res.conflictResolution === undefined ? {} : { conflictResolution: res.conflictResolution }),
        ...(res.mergedIntoId === undefined ? {} : { mergedIntoId: res.mergedIntoId }),
        ...(res.previousValue === undefined ? {} : { previousValue: res.previousValue }),
      }
    },
  }
}

/** Create the `bunny_memory_prune` DSH tool definition. */
export function createMemoryPruneTool(service: BunnyStateService): DshToolDefinition {
  return {
    name: 'bunny_memory_prune',
    description:
      'Prune expired personal memories (past explicit expiresAt or memoryTtlDays) and evict lowest utility*recency unpinned records exceeding memoryMaxEntriesPerScope. Pass dry_run: true to preview candidates safely; mutating prunes require human operator confirmation and are prohibited for delegated subagents.',
    host: 'independent',
    isConcurrencySafe: (args: unknown): boolean => {
      if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
        return (args as Record<string, unknown>).dry_run === true
      }
      return false
    },
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dry_run: {
          type: 'boolean',
          description: 'When true, return exact counts and IDs that would be pruned without modifying storage (defaults to false).',
        },
        scope: {
          type: 'string',
          description: "Optional scope to prune ('global', 'repo', 'repo:<sha12>', or 'project:<id>'). Omit to prune across all scopes.",
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: [
          'dryRun',
          'prunedTotal',
          'expiredCount',
          'evictedCount',
          'byKind',
          'prunedIds',
          'expiredIds',
          'evictedIds',
        ],
        properties: {
          dryRun: { type: 'boolean' },
          scope: { type: 'string' },
          prunedTotal: { type: 'integer' },
          expiredCount: { type: 'integer' },
          evictedCount: { type: 'integer' },
          byKind: {
            type: 'object',
            additionalProperties: false,
            required: ['profile', 'episode', 'procedure'],
            properties: {
              profile: { type: 'integer' },
              episode: { type: 'integer' },
              procedure: { type: 'integer' },
            },
          },
          prunedIds: { type: 'array', items: { type: 'string' } },
          expiredIds: { type: 'array', items: { type: 'string' } },
          evictedIds: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args: unknown, value: JsonValue): DshContentBlock[] {
        const obj = value as {
          dryRun?: boolean
          scope?: string
          prunedTotal?: number
          expiredCount?: number
          evictedCount?: number
          prunedIds?: string[]
        }
        const scopeSuffix = obj?.scope ? ` in scope ${obj.scope}` : ' across all scopes'
        const verb = obj?.dryRun ? 'Dry-run preview: would prune' : 'Pruned'
        const total = obj?.prunedTotal ?? 0
        const expired = obj?.expiredCount ?? 0
        const evicted = obj?.evictedCount ?? 0
        const idList = Array.isArray(obj?.prunedIds) && obj.prunedIds.length > 0
          ? ` [${obj.prunedIds.join(', ')}]`
          : ''
        return [{
          type: 'text',
          text: `${verb} ${total} memory record(s)${scopeSuffix} (expired=${expired}, evicted=${evicted})${idList}.`,
        }]
      },
    },
    async execute(args: unknown, exec: DshToolRunContext): Promise<JsonValue> {
      exec.signal?.throwIfAborted()
      const obj = args === undefined || args === null
        ? {}
        : (typeof args === 'object' && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : (() => {
                throw createCodedError('bunny_memory_prune arguments must be an object', 'INVALID_TOOL_ARGS')
              })())

      let dryRun = false
      if (obj.dry_run !== undefined) {
        if (typeof obj.dry_run !== 'boolean') {
          throw createCodedError('dry_run must be a boolean', 'INVALID_TOOL_ARGS')
        }
        dryRun = obj.dry_run
      }

      let scope: string | undefined
      if (obj.scope !== undefined) {
        if (typeof obj.scope !== 'string') {
          throw createCodedError('scope must be a string', 'INVALID_TOOL_ARGS')
        }
        scope = obj.scope
      }

      const cwd = exec.agent?.session?.header?.cwd

      try {
        const res = await service.pruneExpiredMemories({
          dryRun,
          ...(scope === undefined ? {} : { scope }),
          ...(cwd === undefined ? {} : { cwd }),
        })
        return {
          dryRun: res.dryRun,
          ...(res.scope === undefined ? {} : { scope: res.scope }),
          prunedTotal: res.prunedTotal,
          expiredCount: res.expiredCount,
          evictedCount: res.evictedCount,
          byKind: {
            profile: res.byKind.profile,
            episode: res.byKind.episode,
            procedure: res.byKind.procedure,
          },
          prunedIds: [...res.prunedIds],
          expiredIds: [...res.expiredIds],
          evictedIds: [...res.evictedIds],
        }
      } catch (error) {
        throw createCodedError(
          error instanceof Error ? error.message : String(error),
          'INVALID_TOOL_ARGS',
        )
      }
    },
  }
}
