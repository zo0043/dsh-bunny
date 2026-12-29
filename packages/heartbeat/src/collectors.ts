/**
 * Zero-LLM evidence collectors for `@dsh-bunny/heartbeat`.
 *
 * Inspects optionally-mounted `@dsh-bunny/guard`, `@dsh-bunny/hive`,
 * `@dsh-bunny/state`, and user-registered checklist collectors without
 * issuing any LLM calls.
 *
 * @module @dsh-bunny/heartbeat/collectors
 */

import { severityRank } from './gate.js'
import type {
  BunnyGuardLike,
  BunnyHiveLike,
  BunnyStateLike,
  GuardMcpFingerprintLike,
  HeartbeatCheckCollector,
  HeartbeatCheckContext,
  HeartbeatContextLike,
  HeartbeatEvidenceItem,
  HeartbeatSeverity,
  StateQuarantinedMemoryLike,
} from './types.js'

const VALID_SEVERITIES = new Set<HeartbeatSeverity>(['critical', 'high', 'normal', 'low'])

function normalizeSeverity(value: unknown): HeartbeatSeverity {
  if (typeof value === 'string' && VALID_SEVERITIES.has(value as HeartbeatSeverity)) {
    return value as HeartbeatSeverity
  }
  return 'normal'
}

function formatQuarantinedMemorySummary(entry: StateQuarantinedMemoryLike): string {
  const scopePart = entry.scope ? ` [${entry.scope}]` : ''
  const kindPart = entry.kind ?? entry.category ?? 'memory'
  const label = entry.summaryText ?? entry.key ?? entry.summary ?? entry.ruleText ?? entry.value ?? entry.id
  const trimmedLabel = label.length > 100 ? `${label.slice(0, 97)}...` : label
  const taintPart = entry.taintSources && entry.taintSources.length > 0
    ? ` (taint: ${entry.taintSources.join(', ')})`
    : ''
  return `Quarantined ${kindPart}${scopePart} "${trimmedLabel}" awaits review${taintPart}`
}

function collectGuardEvidence(guard: BunnyGuardLike): HeartbeatEvidenceItem[] {
  const items: HeartbeatEvidenceItem[] = []

  // 1. Unknown outbound receipts requiring reconciliation -> critical
  if (typeof guard.listOutboundReceipts === 'function') {
    const receipts = guard.listOutboundReceipts({ status: 'unknown' })
    for (const rec of receipts) {
      if (!rec || rec.status !== 'unknown') continue
      const errSuffix = rec.errorCode
        ? ` (${rec.errorCode}${rec.errorMessage ? `: ${rec.errorMessage}` : ''})`
        : rec.errorMessage
          ? ` (${rec.errorMessage})`
          : ''
      items.push({
        id: `outbound_reconcile:${rec.key}`,
        category: 'outbound_reconcile',
        severity: 'critical',
        source: 'bunnyGuard',
        summary: `Unknown outbound receipt "${rec.key}" for tool "${rec.toolName}" in session "${rec.sessionId}" requires reconciliation${errSuffix}`,
        metadata: {
          key: rec.key,
          sessionId: rec.sessionId,
          toolName: rec.toolName,
          status: rec.status,
        },
      })
    }
  }

  // 2. Changed or suspect MCP tools -> critical (deduped by toolName)
  const mcpByTool = new Map<string, GuardMcpFingerprintLike>()
  if (typeof guard.listChangedMcpTools === 'function') {
    for (const rec of guard.listChangedMcpTools()) {
      if (rec?.toolName) mcpByTool.set(rec.toolName, rec)
    }
  }
  if (typeof guard.listSuspectMcpTools === 'function') {
    for (const rec of guard.listSuspectMcpTools()) {
      if (!rec?.toolName) continue
      const existing = mcpByTool.get(rec.toolName)
      if (!existing || rec.trustState === 'suspect') {
        mcpByTool.set(rec.toolName, rec)
      }
    }
  }

  for (const rec of mcpByTool.values()) {
    const hashPrefix = rec.sha256 ? rec.sha256.slice(0, 12) : 'unknown'
    const reasonDetail = rec.trustState === 'suspect'
      ? (rec.poisoningIndicators && rec.poisoningIndicators.length > 0
        ? `poisoning indicators: ${rec.poisoningIndicators.join(', ')}`
        : 'initial tool poisoning suspected')
      : (rec.changedFields && rec.changedFields.length > 0
        ? `changed fields: ${rec.changedFields.join(', ')}`
        : 'definition mutated since pinning')
    items.push({
      id: `mcp_security:${rec.toolName}:${rec.trustState}:${hashPrefix}`,
      category: 'mcp_security',
      severity: 'critical',
      source: 'bunnyGuard',
      summary: `MCP tool "${rec.toolName}" is ${rec.trustState} (${reasonDetail})`,
      metadata: {
        toolName: rec.toolName,
        trustState: rec.trustState,
        sha256: rec.sha256,
      },
    })
  }

  return items
}

function collectHiveEvidence(hive: BunnyHiveLike): HeartbeatEvidenceItem[] {
  const items: HeartbeatEvidenceItem[] = []
  if (typeof hive.listPendingApprovals !== 'function') return items

  const tickets = hive.listPendingApprovals()
  for (const ticket of tickets) {
    if (!ticket || ticket.status !== 'pending') continue
    const reasonSuffix = ticket.requestReason ? ` — ${ticket.requestReason}` : ''
    items.push({
      id: `hive_approval:${ticket.ticketId}`,
      category: 'hive_approval',
      severity: 'high',
      source: 'bunnyHive',
      summary: `Hive approval ticket "${ticket.ticketId}" pending for seat "${ticket.seatId}" in room "${ticket.roomId}" (tool: ${ticket.toolName})${reasonSuffix}`,
      metadata: {
        ticketId: ticket.ticketId,
        roomId: ticket.roomId,
        seatId: ticket.seatId,
        toolName: ticket.toolName,
      },
    })
  }
  return items
}

function collectStateEvidence(
  state: BunnyStateLike,
  context: HeartbeatCheckContext,
): HeartbeatEvidenceItem[] {
  const items: HeartbeatEvidenceItem[] = []

  // 1. Quarantined memories awaiting review -> normal
  if (typeof state.listQuarantinedMemories === 'function') {
    const quarantined = state.listQuarantinedMemories()
    for (const entry of quarantined) {
      if (!entry || typeof entry.id !== 'string' || entry.id.length === 0) continue
      items.push({
        id: `memory_quarantine:${entry.id}`,
        category: 'memory_quarantine',
        severity: 'normal',
        source: 'bunnyState',
        summary: formatQuarantinedMemorySummary(entry),
        metadata: {
          memoryId: entry.id,
          ...(entry.scope ? { scope: entry.scope } : {}),
          ...(entry.kind ? { kind: entry.kind } : {}),
        },
      })
    }
  }

  // 2. Session Work Ledger blockers or failed verification -> normal
  if (context.sessionId && typeof state.getLedger === 'function') {
    const ledger = state.getLedger(context.sessionId)
    if (ledger) {
      const blockers = Array.isArray(ledger.blockers)
        ? ledger.blockers.filter((b): b is string => typeof b === 'string' && b.trim().length > 0)
        : []
      if (blockers.length > 0) {
        const sortedBlockers = [...blockers].sort()
        items.push({
          id: `ledger_attention:${context.sessionId}:blockers`,
          category: 'ledger_attention',
          severity: 'normal',
          source: 'bunnyState',
          summary: `Session "${context.sessionId}" has ${sortedBlockers.length} ledger ${sortedBlockers.length === 1 ? 'blocker' : 'blockers'}: ${sortedBlockers.join('; ')}`,
          metadata: {
            sessionId: context.sessionId,
            blockerCount: sortedBlockers.length,
          },
        })
      }

      if (ledger.verificationStatus === 'failed') {
        const detailPart = ledger.verificationDetails
          ? `: ${ledger.verificationDetails}`
          : ''
        items.push({
          id: `ledger_attention:${context.sessionId}:verification_failed`,
          category: 'ledger_attention',
          severity: 'normal',
          source: 'bunnyState',
          summary: `Session "${context.sessionId}" verification status is failed${detailPart}`,
          metadata: {
            sessionId: context.sessionId,
            verificationStatus: ledger.verificationStatus,
            ...(typeof ledger.mutationRevision === 'number' ? { mutationRevision: ledger.mutationRevision } : {}),
          },
        })
      }
    }
  }

  return items
}

function normalizeCustomItem(
  collectorId: string,
  raw: HeartbeatEvidenceItem,
): HeartbeatEvidenceItem | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const category = typeof raw.category === 'string' && raw.category.trim().length > 0
    ? raw.category.trim()
    : collectorId
  const source = typeof raw.source === 'string' && raw.source.trim().length > 0
    ? raw.source.trim()
    : collectorId
  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : ''

  return {
    id,
    category,
    severity: normalizeSeverity(raw.severity),
    source,
    summary,
    ...(typeof raw.details === 'string' ? { details: raw.details } : {}),
    ...(raw.concrete !== undefined ? { concrete: raw.concrete } : {}),
    ...(raw.metadata !== undefined ? { metadata: raw.metadata } : {}),
  }
}

/**
 * Run all built-in optional peer collectors (`bunnyGuard`, `bunnyHive`, `bunnyState`)
 * plus custom registered collectors, returning deduplicated deterministically sorted
 * evidence items. Never invokes an LLM and isolates collector failures.
 */
export async function collectAllEvidence(
  ctx: HeartbeatContextLike,
  customCollectors: ReadonlyMap<string, HeartbeatCheckCollector>,
  context: HeartbeatCheckContext,
): Promise<HeartbeatEvidenceItem[]> {
  const collected: HeartbeatEvidenceItem[] = []

  const guard = ctx.get<BunnyGuardLike>('bunnyGuard')
  if (guard) {
    try {
      collected.push(...collectGuardEvidence(guard))
    } catch (error) {
      ctx.logger?.warn('bunny-heartbeat: bunnyGuard collector failed: %s', String(error))
    }
  }

  const hive = ctx.get<BunnyHiveLike>('bunnyHive')
  if (hive) {
    try {
      collected.push(...collectHiveEvidence(hive))
    } catch (error) {
      ctx.logger?.warn('bunny-heartbeat: bunnyHive collector failed: %s', String(error))
    }
  }

  const state = ctx.get<BunnyStateLike>('bunnyState')
  if (state) {
    try {
      collected.push(...collectStateEvidence(state, context))
    } catch (error) {
      ctx.logger?.warn('bunny-heartbeat: bunnyState collector failed: %s', String(error))
    }
  }

  const sortedCustomIds = [...customCollectors.keys()].sort()
  for (const id of sortedCustomIds) {
    const collector = customCollectors.get(id)
    if (!collector) continue
    try {
      const results = await collector(context)
      if (!Array.isArray(results)) continue
      for (const raw of results) {
        const normalized = normalizeCustomItem(id, raw)
        if (normalized) collected.push(normalized)
      }
    } catch (error) {
      ctx.logger?.warn('bunny-heartbeat: custom collector "%s" failed: %s', id, String(error))
    }
  }

  // Deduplicate by item id (preserving higher severity if two collectors emit the same id)
  const deduped = new Map<string, HeartbeatEvidenceItem>()
  const anonymous: HeartbeatEvidenceItem[] = []
  for (const item of collected) {
    if (item.id.length === 0) {
      anonymous.push(item)
      continue
    }
    const existing = deduped.get(item.id)
    if (!existing || severityRank(item.severity) > severityRank(existing.severity)) {
      deduped.set(item.id, item)
    }
  }

  return [...deduped.values(), ...anonymous].sort((a, b) => (
    a.id.localeCompare(b.id)
    || a.category.localeCompare(b.category)
    || a.severity.localeCompare(b.severity)
    || a.summary.localeCompare(b.summary)
  ))
}
