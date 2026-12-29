/**
 * Persistent storage domain specification (`bunny_hive_rooms`) for `@dsh-bunny/hive`.
 *
 * Uses lowercase snake_case table name `rooms` matching DSH's `UNIT_NAME_RE`
 * (`/^[a-z][a-z0-9_]*$/`), `per-record` layout, and `backup-and-skip` recovery.
 *
 * @module @dsh-bunny/hive/domain
 */

import { z as zod } from 'zod'
import type {
  ApprovalTicket,
  Domain,
  DomainSpec,
  DomainTableSpec,
  HiveRoomRecord,
  SeatSpec,
} from './types.js'

export const seatSpecSchema: zod.ZodType<SeatSpec> = zod.object({
  seatId: zod.string().min(1),
  childSessionId: zod.string().min(1),
  subagentName: zod.string().min(1),
  prompt: zod.string(),
  angle: zod.string().optional(),
  provider: zod.string().optional(),
  model: zod.string().optional(),
  allowedTools: zod.array(zod.string()).optional(),
  writeScopes: zod.array(zod.string()),
  approvalRequiredTools: zod.array(zod.string()),
  allowUnsandboxedShell: zod.boolean().default(false),
  teamTaskId: zod.string().optional(),
  teamTaskRevision: zod.number().int().optional(),
  status: zod.enum(['pending', 'running', 'completed', 'error', 'aborted']),
  stopReason: zod.string().optional(),
  outputText: zod.string().optional(),
  diagnostic: zod.string().optional(),
  tainted: zod.boolean().optional(),
  taintSources: zod.array(zod.string()).optional(),
})

export const approvalTicketSchema: zod.ZodType<ApprovalTicket> = zod.object({
  ticketId: zod.string().min(1),
  roomId: zod.string().min(1),
  seatId: zod.string().min(1),
  childSessionId: zod.string().min(1),
  toolName: zod.string().min(1),
  argumentsPreview: zod.string(),
  status: zod.enum(['pending', 'approved', 'denied', 'timed_out', 'cancelled']),
  createdAt: zod.number(),
  resolvedAt: zod.number().optional(),
  requestReason: zod.string().optional(),
  resolutionReason: zod.string().optional(),
})

export const hiveRoomRecordSchema: zod.ZodType<HiveRoomRecord> = zod.object({
  roomId: zod.string().min(1),
  roomName: zod.string().min(1),
  leadSessionId: zod.string().min(1),
  mode: zod.enum(['split-work', 'think-independently']),
  topic: zod.string().optional(),
  seats: zod.array(seatSpecSchema),
  pendingApprovals: zod.array(approvalTicketSchema),
  createdAt: zod.number(),
  updatedAt: zod.number(),
})

function domainTable<K extends string, V>(valueSchema: zod.ZodType<V>): DomainTableSpec<K, V> {
  return { valueSchema }
}

/**
 * Storage domain specification for `ctx.storageDomain.open(...)`.
 * Persists Hive room topology, seat-to-session bindings, and approval tickets.
 */
export const bunnyHiveDomainSpec = {
  name: 'bunny_hive_rooms',
  version: 1,
  layout: 'per-record' as const,
  invalidRecords: 'backup-and-skip' as const,
  tables: {
    rooms: domainTable<string, HiveRoomRecord>(hiveRoomRecordSchema),
  },
} satisfies DomainSpec

export type BunnyHiveDomain = Domain<typeof bunnyHiveDomainSpec>
