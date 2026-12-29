/**
 * DSH-compliant tools registered on `ctx.tools` by `@dsh-bunny/heartbeat`:
 * - `bunny_heartbeat_check`: on-demand zero-LLM silent-by-default check sweep
 * - `bunny_heartbeat_status`: telemetry, rolling hourly budget, quiet-hours & digest queue status
 * - `bunny_heartbeat_flush_digest`: drain (or peek) and format all queued digest entries
 *
 * Strictly conforms to DSH `assertToolDefinition` and `assertObjectJsonSchema`
 * (using only supported JSON Schema keywords: `type`, `properties`, `required`,
 * `additionalProperties`, `items`, `enum`, plus annotations) and declares
 * `host: 'independent'`.
 *
 * @module @dsh-bunny/heartbeat/tools
 */

import type {
  BunnyHeartbeatService,
  ContentBlock,
  HeartbeatDigestEntry,
  HeartbeatEvidenceItem,
  JsonObject,
  JsonValue,
  ToolDefinitionLike,
} from './types.js'

function serializeEvidenceItem(item: HeartbeatEvidenceItem): JsonObject {
  return {
    id: item.id,
    category: item.category,
    severity: item.severity,
    source: item.source,
    summary: item.summary,
    ...(item.details === undefined ? {} : { details: item.details }),
  }
}

function serializeDigestEntry(entry: HeartbeatDigestEntry): JsonObject {
  return {
    key: entry.key,
    id: entry.id,
    category: entry.category,
    severity: entry.severity,
    source: entry.source,
    summary: entry.summary,
    firstSeenAt: entry.firstSeenAt,
    lastSeenAt: entry.lastSeenAt,
    occurrences: entry.occurrences,
    gateReasons: [...entry.gateReasons],
    ...(entry.details === undefined ? {} : { details: entry.details }),
  }
}

const EVIDENCE_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'category', 'severity', 'source', 'summary'],
  properties: {
    id: { type: 'string' },
    category: { type: 'string' },
    severity: { type: 'string', enum: ['critical', 'high', 'normal', 'low'] },
    source: { type: 'string' },
    summary: { type: 'string' },
    details: { type: 'string' },
  },
} as const

const DIGEST_ENTRY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'key',
    'id',
    'category',
    'severity',
    'source',
    'summary',
    'firstSeenAt',
    'lastSeenAt',
    'occurrences',
    'gateReasons',
  ],
  properties: {
    key: { type: 'string' },
    id: { type: 'string' },
    category: { type: 'string' },
    severity: { type: 'string', enum: ['critical', 'high', 'normal', 'low'] },
    source: { type: 'string' },
    summary: { type: 'string' },
    details: { type: 'string' },
    firstSeenAt: { type: 'number' },
    lastSeenAt: { type: 'number' },
    occurrences: { type: 'integer' },
    gateReasons: { type: 'array', items: { type: 'string' } },
  },
} as const

/** Create the `bunny_heartbeat_check` DSH tool definition. */
export function createHeartbeatCheckTool(service: BunnyHeartbeatService): ToolDefinitionLike {
  return {
    name: 'bunny_heartbeat_check',
    description:
      'Run an on-demand zero-LLM silent-by-default proactive attention check across mounted Bunny services (unknown outbound receipts, changed/suspect MCP tools, pending Hive approvals, quarantined memories, Work Ledger blockers/failures, and custom checks) through the 4-check interruption gate.',
    host: 'independent',
    isConcurrencySafe: () => false,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        force: {
          type: 'boolean',
          description: 'When true, bypass the unchanged-snapshot silent short-circuit and re-evaluate current evidence through the 4-check interruption gate.',
        },
        sessionId: {
          type: 'string',
          description: 'Optional session ID whose Work Ledger blockers and verification status should be inspected (defaults to the active session when omitted).',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: [
          'action',
          'reason',
          'snapshotHash',
          'items',
          'queuedDigestCount',
          'budgetRemaining',
          'interrupted',
          'inQuietHours',
          'gateReasons',
        ],
        properties: {
          action: { type: 'string', enum: ['silent', 'interrupt', 'digest'] },
          reason: { type: 'string' },
          snapshotHash: { type: 'string' },
          items: { type: 'array', items: EVIDENCE_ITEM_SCHEMA },
          queuedDigestCount: { type: 'integer' },
          budgetRemaining: { type: 'integer' },
          interrupted: { type: 'boolean' },
          inQuietHours: { type: 'boolean' },
          gateReasons: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args: unknown, value: JsonValue): ContentBlock[] {
        const obj = value as {
          action?: string
          reason?: string
          items?: Array<{ severity?: string; category?: string; summary?: string }>
          queuedDigestCount?: number
          budgetRemaining?: number
        }
        const items = Array.isArray(obj?.items) ? obj.items : []
        const header = `[bunny_heartbeat_check: ${obj?.action ?? 'silent'}] reason=${obj?.reason ?? 'unknown'} items=${items.length} digestQueue=${obj?.queuedDigestCount ?? 0} budgetRemaining=${obj?.budgetRemaining ?? 0}`
        if (items.length === 0) {
          return [{ type: 'text', text: header }]
        }
        const lines = [
          header,
          ...items.map(i => `- [${String(i.severity ?? 'normal').toUpperCase()}] (${i.category ?? 'check'}) ${i.summary ?? ''}`),
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec): Promise<JsonObject> {
      exec.signal?.throwIfAborted()
      const input = (args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}) as {
        force?: unknown
        sessionId?: unknown
      }
      const force = input.force === true
      const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim().length > 0
        ? input.sessionId.trim()
        : exec.agent?.session?.id

      const result = await service.runCheck({
        force,
        ...(sessionId ? { sessionId, targetSessionId: sessionId } : {}),
      })

      return {
        action: result.action,
        reason: result.reason,
        snapshotHash: result.snapshotHash,
        items: result.items.map(serializeEvidenceItem),
        queuedDigestCount: result.queuedDigestCount,
        budgetRemaining: result.budgetRemaining,
        interrupted: result.interrupted,
        inQuietHours: result.inQuietHours,
        gateReasons: [...result.gateReasons],
      }
    },
  }
}

/** Create the `bunny_heartbeat_status` DSH tool definition. */
export function createHeartbeatStatusTool(service: BunnyHeartbeatService): ToolDefinitionLike {
  return {
    name: 'bunny_heartbeat_status',
    description:
      'Inspect Bunny Heartbeat status: last check timestamp, rolling hourly interruption budget remaining, quiet-hours status, background timer state, and pending digest item count.',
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
        required: [
          'enabled',
          'intervalMs',
          'timerActive',
          'lastCheckAt',
          'lastSnapshotHash',
          'maxInterruptionsPerHour',
          'interruptionsInLastHour',
          'budgetRemaining',
          'quietHours',
          'inQuietHours',
          'allowCriticalDuringQuietHours',
          'deliverToIm',
          'pendingDigestCount',
          'registeredCheckCount',
        ],
        properties: {
          enabled: { type: 'boolean' },
          intervalMs: { type: 'integer' },
          timerActive: { type: 'boolean' },
          lastCheckAt: { type: 'number' },
          lastSnapshotHash: { type: 'string' },
          maxInterruptionsPerHour: { type: 'integer' },
          interruptionsInLastHour: { type: 'integer' },
          budgetRemaining: { type: 'integer' },
          quietHours: { type: 'string' },
          inQuietHours: { type: 'boolean' },
          allowCriticalDuringQuietHours: { type: 'boolean' },
          deliverToIm: { type: 'boolean' },
          pendingDigestCount: { type: 'integer' },
          registeredCheckCount: { type: 'integer' },
        },
      },
      render(_args: unknown, value: JsonValue): ContentBlock[] {
        const s = value as {
          enabled?: boolean
          lastCheckAt?: number
          budgetRemaining?: number
          maxInterruptionsPerHour?: number
          inQuietHours?: boolean
          quietHours?: string
          pendingDigestCount?: number
          timerActive?: boolean
        }
        const lastCheck = typeof s?.lastCheckAt === 'number' && s.lastCheckAt > 0
          ? new Date(s.lastCheckAt).toISOString()
          : 'never'
        const quietDesc = s?.quietHours
          ? `${s.quietHours} (${s.inQuietHours ? 'active' : 'inactive'})`
          : 'none'
        const text = [
          `[bunny_heartbeat_status] enabled=${Boolean(s?.enabled)} timerActive=${Boolean(s?.timerActive)}`,
          `lastCheckAt=${lastCheck}`,
          `budget=${s?.budgetRemaining ?? 0}/${s?.maxInterruptionsPerHour ?? 0} remaining`,
          `quietHours=${quietDesc}`,
          `pendingDigests=${s?.pendingDigestCount ?? 0}`,
        ].join(' | ')
        return [{ type: 'text', text }]
      },
    },
    async execute(_args, exec): Promise<JsonObject> {
      exec.signal?.throwIfAborted()
      const status = service.getStatus()
      return {
        enabled: status.enabled,
        intervalMs: status.intervalMs,
        timerActive: status.timerActive,
        lastCheckAt: status.lastCheckAt,
        lastSnapshotHash: status.lastSnapshotHash,
        maxInterruptionsPerHour: status.maxInterruptionsPerHour,
        interruptionsInLastHour: status.interruptionsInLastHour,
        budgetRemaining: status.budgetRemaining,
        quietHours: status.quietHours,
        inQuietHours: status.inQuietHours,
        allowCriticalDuringQuietHours: status.allowCriticalDuringQuietHours,
        deliverToIm: status.deliverToIm,
        pendingDigestCount: status.pendingDigestCount,
        registeredCheckCount: status.registeredCheckCount,
      }
    },
  }
}

/** Create the `bunny_heartbeat_flush_digest` DSH tool definition. */
export function createHeartbeatFlushDigestTool(service: BunnyHeartbeatService): ToolDefinitionLike {
  return {
    name: 'bunny_heartbeat_flush_digest',
    description:
      'Drain and format all queued Bunny Heartbeat digest items into a concise prioritized summary, clearing flushed entries from the persisted digests table (or peek without clearing when peek=true).',
    host: 'independent',
    isConcurrencySafe: () => false,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        peek: {
          type: 'boolean',
          description: 'When true, format and return queued digest items without clearing them from storage.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['flushedCount', 'remainingCount', 'summary', 'items'],
        properties: {
          flushedCount: { type: 'integer' },
          remainingCount: { type: 'integer' },
          summary: { type: 'string' },
          items: { type: 'array', items: DIGEST_ENTRY_SCHEMA },
        },
      },
      render(_args: unknown, value: JsonValue): ContentBlock[] {
        const obj = value as { summary?: string }
        const text = typeof obj?.summary === 'string' && obj.summary.length > 0
          ? obj.summary
          : 'Heartbeat digest: no pending items.'
        return [{ type: 'text', text }]
      },
    },
    async execute(args, exec): Promise<JsonObject> {
      exec.signal?.throwIfAborted()
      const input = (args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}) as {
        peek?: unknown
      }
      const peek = input.peek === true
      const result = await service.flushDigest({ peek })
      return {
        flushedCount: result.flushedCount,
        remainingCount: result.remainingCount,
        summary: result.summary,
        items: result.items.map(serializeDigestEntry),
      }
    },
  }
}
