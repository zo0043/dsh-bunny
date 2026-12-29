/**
 * Guard inspection and reconciliation tools registered on `ctx.tools`:
 * - `bunny_mcp_trust_diff`: inspect changed (or specific) MCP tool fingerprints and diffs
 * - `bunny_mcp_approve_change`: approve a changed MCP tool and re-pin its baseline
 * - `bunny_outbound_reconcile`: list pending/unknown outbound receipts or resolve one
 *
 * Every tool declares DSH-compliant `parameters` and `output: { schema, render }`
 * matching DSH `assertToolDefinition` and `assertSupportedJsonSchema`.
 *
 * @module @dsh-bunny/guard/tools
 */

import type {
  BunnyGuardService,
  ContentBlock,
  JsonObject,
  JsonValue,
  McpFingerprintRecord,
  OutboundReceiptRecord,
  OutboundReconcileResolution,
  ToolDefinitionLike,
} from './types.js'

function renderJson(_args: unknown, value: JsonValue): ContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

function serializeFingerprint(rec: McpFingerprintRecord): JsonObject {
  return {
    toolName: rec.toolName,
    trustState: rec.trustState,
    sha256: rec.sha256,
    description: rec.description,
    parametersHash: rec.parametersHash,
    outputSchemaHash: rec.outputSchemaHash,
    firstSeenAt: rec.firstSeenAt,
    updatedAt: rec.updatedAt,
    ...(rec.previousSha256 === undefined ? {} : { previousSha256: rec.previousSha256 }),
    ...(rec.previousDescription === undefined ? {} : { previousDescription: rec.previousDescription }),
    ...(rec.previousParametersHash === undefined ? {} : { previousParametersHash: rec.previousParametersHash }),
    ...(rec.previousOutputSchemaHash === undefined ? {} : { previousOutputSchemaHash: rec.previousOutputSchemaHash }),
    ...(rec.changedFields === undefined ? {} : { changedFields: [...rec.changedFields] }),
    ...(rec.poisoningIndicators === undefined ? {} : { poisoningIndicators: [...rec.poisoningIndicators] }),
  }
}

function serializeReceipt(rec: OutboundReceiptRecord): JsonObject {
  return {
    key: rec.key,
    sessionId: rec.sessionId,
    toolName: rec.toolName,
    callId: rec.callId,
    canonicalArgsHash: rec.canonicalArgsHash,
    status: rec.status,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    ...(rec.turn === undefined ? {} : { turn: rec.turn }),
    ...(rec.externalRef === undefined ? {} : { externalRef: rec.externalRef }),
    ...(rec.errorCode === undefined ? {} : { errorCode: rec.errorCode }),
    ...(rec.errorMessage === undefined ? {} : { errorMessage: rec.errorMessage }),
  }
}

export function createMcpTrustDiffTool(service: BunnyGuardService): ToolDefinitionLike {
  return {
    name: 'bunny_mcp_trust_diff',
    description: 'Inspect MCP tools whose description, parameters, or output schema changed since pinning (rug-pull diff) or triggered initial tool-poisoning detection (suspect), or inspect a specific tracked MCP tool.',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      type: 'object',
      properties: {
        toolName: {
          type: 'string',
          description: 'Optional MCP tool name (e.g. mcp__server__tool) to inspect specifically. Omit to list all changed or suspect MCP tools.',
        },
        includeAll: {
          type: 'boolean',
          description: 'When true and toolName is omitted, return all tracked MCP fingerprints instead of only changed/suspect ones.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          changedCount: { type: 'integer' },
          tools: { type: 'array', items: { type: 'object' } },
        },
        required: ['changedCount', 'tools'],
      },
      render: renderJson,
    },
    async execute(args, exec): Promise<JsonObject> {
      const input = (args !== null && typeof args === 'object' ? args : {}) as {
        toolName?: unknown
        includeAll?: unknown
      }
      // Refresh visible scope before reporting diffs so live drift is captured.
      await service.scanMcpTools(exec.agent)

      if (typeof input.toolName === 'string' && input.toolName.trim().length > 0) {
        const record = service.getMcpFingerprint(input.toolName.trim())
        const changed = service.listChangedMcpTools()
        return {
          changedCount: changed.length,
          tools: record ? [serializeFingerprint(record)] : [],
        }
      }

      const changed = service.listChangedMcpTools()
      const list = input.includeAll === true ? service.listMcpFingerprints() : changed
      return {
        changedCount: changed.length,
        tools: list.map(serializeFingerprint),
      }
    },
  }
}

export function createMcpApproveChangeTool(service: BunnyGuardService): ToolDefinitionLike {
  return {
    name: 'bunny_mcp_approve_change',
    description: 'Request human-approved promotion of a changed or suspect MCP tool definition to approved after inspecting its diff via bunny_mcp_trust_diff. Requires explicit human operator confirmation in top-level sessions and is forbidden for subagents.',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        toolName: {
          type: 'string',
          description: 'Full MCP tool name (e.g. mcp__server__tool) whose latest definition should be approved.',
        },
      },
      required: ['toolName'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          approved: { type: 'boolean' },
          record: { type: 'object' },
        },
        required: ['approved', 'record'],
      },
      render: renderJson,
    },
    async execute(args, exec): Promise<JsonObject> {
      const input = (args !== null && typeof args === 'object' ? args : {}) as {
        toolName?: unknown
      }
      if (typeof input.toolName !== 'string' || input.toolName.trim().length === 0) {
        throw new Error('bunny_mcp_approve_change requires a non-empty string "toolName"')
      }
      const record = await service.approveMcpChange(input.toolName.trim(), exec.agent)
      return {
        approved: true,
        record: serializeFingerprint(record),
      }
    },
  }
}

export function createOutboundReconcileTool(service: BunnyGuardService): ToolDefinitionLike {
  return {
    name: 'bunny_outbound_reconcile',
    description: 'Inspect pending/unknown non-idempotent outbound receipts or reconcile a receipt key as committed, failed, or reset after verifying external side-effect state.',
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'resolve'],
          description: '"list" inspects tracked receipts (defaulting to pending/unknown); "resolve" updates or resets a specific receipt key.',
        },
        key: {
          type: 'string',
          description: 'Receipt operation key to inspect or resolve (required when action is "resolve").',
        },
        resolution: {
          type: 'string',
          enum: ['committed', 'failed', 'reset'],
          description: 'Resolution outcome when action is "resolve": "committed" (already applied externally), "failed" (confirmed not applied; retry allowed), or "reset" (delete receipt).',
        },
        externalRef: {
          type: 'string',
          description: 'Optional external receipt/transaction/request ID discovered during verification.',
        },
        statusFilter: {
          type: 'string',
          enum: ['pending', 'committed', 'failed', 'unknown'],
          description: 'Optional status filter when action is "list".',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          receipts: { type: 'array', items: { type: 'object' } },
          resolved: { type: 'boolean' },
          key: { type: 'string' },
          resolution: { type: 'string' },
          record: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        },
        required: ['action'],
      },
      render: renderJson,
    },
    async execute(args, exec): Promise<JsonObject> {
      const input = (args !== null && typeof args === 'object' ? args : {}) as {
        action?: unknown
        key?: unknown
        resolution?: unknown
        externalRef?: unknown
        statusFilter?: unknown
      }

      // Infer "resolve" if resolution is supplied without explicit action
      const action = input.action === 'resolve' || (input.action === undefined && input.resolution !== undefined)
        ? 'resolve'
        : 'list'

      if (action === 'resolve') {
        if (typeof input.key !== 'string' || input.key.trim().length === 0) {
          throw new Error('bunny_outbound_reconcile with action="resolve" requires a non-empty string "key"')
        }
        if (input.resolution !== 'committed' && input.resolution !== 'failed' && input.resolution !== 'reset') {
          throw new Error('bunny_outbound_reconcile with action="resolve" requires resolution "committed", "failed", or "reset"')
        }
        const key = input.key.trim()
        const resolution: OutboundReconcileResolution = input.resolution
        const externalRef = typeof input.externalRef === 'string' && input.externalRef.trim().length > 0
          ? input.externalRef.trim()
          : undefined
        const updated = await service.reconcileOutbound(key, resolution, externalRef)
        return {
          action: 'resolve',
          resolved: true,
          key,
          resolution,
          record: updated ? serializeReceipt(updated) : null,
        }
      }

      const key = typeof input.key === 'string' && input.key.trim().length > 0 ? input.key.trim() : undefined
      if (key !== undefined) {
        const single = service.getOutboundReceipt(key)
        return {
          action: 'list',
          receipts: single ? [serializeReceipt(single)] : [],
        }
      }

      const sessionId = exec.agent?.session?.id
      const statusFilter = (
        input.statusFilter === 'pending'
        || input.statusFilter === 'committed'
        || input.statusFilter === 'failed'
        || input.statusFilter === 'unknown'
      ) ? input.statusFilter : undefined

      let records = service.listOutboundReceipts({
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(statusFilter === undefined ? {} : { status: statusFilter }),
      })
      if (statusFilter === undefined) {
        // Default list highlights receipts needing attention (pending/unknown) first, followed by others
        records = [...records].sort((a, b) => {
          const priority = (s: OutboundReceiptRecord['status']): number =>
            s === 'unknown' ? 0 : s === 'pending' ? 1 : s === 'committed' ? 2 : 3
          return priority(a.status) - priority(b.status) || b.updatedAt - a.updatedAt
        })
      }

      return {
        action: 'list',
        receipts: records.map(serializeReceipt),
      }
    },
  }
}
