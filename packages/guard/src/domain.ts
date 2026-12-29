/**
 * Persistent storage domain specification (`bunny_guard_state`) for `@dsh-bunny/guard`.
 *
 * NOTE: DSH's `UNIT_NAME_RE` (`/^[a-z][a-z0-9_]*$/`) requires lowercase snake_case
 * table names, so the tables are declared as `mcp_fingerprints` and `outbound_receipts`.
 *
 * @module @dsh-bunny/guard/domain
 */

import { z as zod } from 'zod'
import type {
  Domain,
  DomainSpec,
  DomainTableSpec,
  McpFingerprintRecord,
  OutboundReceiptRecord,
} from './types.js'

export const mcpFingerprintRecordSchema: zod.ZodType<McpFingerprintRecord> = zod.object({
  toolName: zod.string().min(1),
  sha256: zod.string().min(1),
  description: zod.string(),
  parametersHash: zod.string().min(1),
  outputSchemaHash: zod.string().min(1),
  trustState: zod.enum(['pinned', 'changed', 'suspect', 'approved']),
  firstSeenAt: zod.number(),
  updatedAt: zod.number(),
  previousSha256: zod.string().optional(),
  previousDescription: zod.string().optional(),
  previousParametersHash: zod.string().optional(),
  previousOutputSchemaHash: zod.string().optional(),
  changedFields: zod.array(zod.string()).optional(),
  poisoningIndicators: zod.array(zod.string()).optional(),
})

export const outboundReceiptRecordSchema: zod.ZodType<OutboundReceiptRecord> = zod.object({
  key: zod.string().min(1),
  sessionId: zod.string().min(1),
  toolName: zod.string().min(1),
  callId: zod.string().min(1),
  canonicalArgsHash: zod.string().min(1),
  status: zod.enum(['pending', 'committed', 'failed', 'unknown']),
  turn: zod.number().int().optional(),
  externalRef: zod.string().optional(),
  errorCode: zod.string().optional(),
  errorMessage: zod.string().optional(),
  createdAt: zod.number(),
  updatedAt: zod.number(),
})

function domainTable<K extends string, V>(valueSchema: zod.ZodType<V>): DomainTableSpec<K, V> {
  return { valueSchema }
}

/**
 * Storage domain specification for `ctx.storageDomain.open(...)`.
 * Uses `per-record` layout with `backup-and-skip` so corrupted individual records
 * never block plugin startup.
 */
export const bunnyGuardDomainSpec = {
  name: 'bunny_guard_state',
  version: 1,
  layout: 'per-record' as const,
  invalidRecords: 'backup-and-skip' as const,
  tables: {
    mcp_fingerprints: domainTable<string, McpFingerprintRecord>(mcpFingerprintRecordSchema),
    outbound_receipts: domainTable<string, OutboundReceiptRecord>(outboundReceiptRecordSchema),
  },
} satisfies DomainSpec

export type BunnyGuardDomain = Domain<typeof bunnyGuardDomainSpec>
