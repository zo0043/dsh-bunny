/**
 * Persistent storage domain specification (`bunny_heartbeat_state`) for
 * `@dsh-bunny/heartbeat`.
 *
 * Strictly satisfies DSH `UNIT_NAME_RE` (`/^[a-z][a-z0-9_]*$/`) on domain and
 * table names, and guarantees the `global` schema rejects `null` (which DSH
 * storage backends reserve as the "never written" sentinel).
 *
 * @module @dsh-bunny/heartbeat/domain
 */

import { z as zod } from 'zod'
import type {
  Domain,
  DomainGlobalSpec,
  DomainSpec,
  DomainTableSpec,
  HeartbeatDigestEntry,
  HeartbeatGlobalState,
} from './types.js'

/** Durable domain identifier (matches DSH `UNIT_NAME_RE`). */
export const HEARTBEAT_DOMAIN_NAME = 'bunny_heartbeat_state'

/** Initial value for the domain global slot before any check has run. */
export const INITIAL_HEARTBEAT_GLOBAL_STATE: HeartbeatGlobalState = Object.freeze({
  lastSnapshotHash: '',
  lastCheckAt: 0,
  interruptionTimestamps: [],
})

/** Zod v4 schema for the `bunny_heartbeat_state` global slot (rejects `null`). */
export const heartbeatGlobalStateSchema: zod.ZodType<HeartbeatGlobalState> = zod.object({
  lastSnapshotHash: zod.string(),
  lastCheckAt: zod.number(),
  interruptionTimestamps: zod.array(zod.number()),
})

/** Zod v4 schema for queued digest entries in the `digests` table. */
export const heartbeatDigestEntrySchema: zod.ZodType<HeartbeatDigestEntry> = zod.object({
  key: zod.string().min(1),
  id: zod.string().min(1),
  category: zod.string().min(1),
  severity: zod.enum(['critical', 'high', 'normal', 'low']),
  source: zod.string().min(1),
  summary: zod.string().min(1),
  details: zod.string().optional(),
  firstSeenAt: zod.number(),
  lastSeenAt: zod.number(),
  occurrences: zod.number().int().min(1),
  gateReasons: zod.array(zod.string()),
})

function domainTable<K extends string, V>(valueSchema: zod.ZodType<V>): DomainTableSpec<K, V> {
  return { valueSchema }
}

function domainGlobal<G>(schema: zod.ZodType<G>, initial: G): DomainGlobalSpec<G> {
  return { schema, initial }
}

/**
 * Storage domain specification for `ctx.storageDomain.open(...)`.
 * Uses `per-record` layout with `backup-and-skip` so corrupted individual
 * digest records never block plugin startup.
 */
export const bunnyHeartbeatDomainSpec = {
  name: HEARTBEAT_DOMAIN_NAME,
  version: 1,
  layout: 'per-record' as const,
  invalidRecords: 'backup-and-skip' as const,
  global: domainGlobal<HeartbeatGlobalState>(
    heartbeatGlobalStateSchema,
    INITIAL_HEARTBEAT_GLOBAL_STATE,
  ),
  tables: {
    digests: domainTable<string, HeartbeatDigestEntry>(heartbeatDigestEntrySchema),
  },
} satisfies DomainSpec

export type BunnyHeartbeatDomain = Domain<typeof bunnyHeartbeatDomainSpec>
