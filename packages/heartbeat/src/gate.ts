/**
 * Pure deterministic logic for `@dsh-bunny/heartbeat`:
 * - Canonical JSON & SHA-256 snapshot diff hashing
 * - Quiet-hours parsing & evaluation (including overnight wrap-around)
 * - Rolling 60-minute interruption budget accounting
 * - 4-Check Interruption Gate (*Earn the Right to Interrupt*)
 * - Digest & interrupt alert formatting
 *
 * @module @dsh-bunny/heartbeat/gate
 */

import { createHash } from 'node:crypto'
import type {
  HeartbeatDigestEntry,
  HeartbeatEvidenceItem,
  HeartbeatSeverity,
  InterruptionGateResult,
  QuietHoursWindow,
  ResolvedConfig,
} from './types.js'

/** Rolling window duration for hourly interruption budget (60 minutes). */
export const ONE_HOUR_MS = 3_600_000

const QUIET_HOURS_RE = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/

/** Numeric rank for severities (`critical` highest, `low` lowest). */
export function severityRank(severity: HeartbeatSeverity): number {
  switch (severity) {
    case 'critical':
      return 3
    case 'high':
      return 2
    case 'normal':
      return 1
    case 'low':
      return 0
  }
}

/** Return the highest severity present across `items` (defaults to `'low'` if empty). */
export function maxSeverityOf(items: readonly HeartbeatEvidenceItem[]): HeartbeatSeverity {
  let best: HeartbeatSeverity = 'low'
  let bestRank = -1
  for (const item of items) {
    const rank = severityRank(item.severity)
    if (rank > bestRank) {
      best = item.severity
      bestRank = rank
    }
  }
  return best
}

/** Deterministic canonical JSON serialization with deep lexicographically sorted keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? 'null' : serialized
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  const parts: string[] = []
  for (const key of keys) {
    const v = obj[key]
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue
    parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`)
  }
  return `{${parts.join(',')}}`
}

/** Compute lowercase hexadecimal SHA-256 digest of a UTF-8 string. */
export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

/**
 * Derive a deterministic, collision-resistant, path-safe storage key matching
 * DSH `per-record` key constraints (`/^[a-zA-Z0-9_-]+$/`) from a raw digest id.
 */
export function toDigestStorageKey(rawId: string): string {
  return `dig_${sha256Hex(rawId).slice(0, 24)}`
}

/** Normalize an injectable `now` input (epoch ms or `Date`) to epoch milliseconds. */
export function resolveNowMs(now?: number | Date): number {
  if (now instanceof Date) {
    const ms = now.getTime()
    return Number.isFinite(ms) ? ms : Date.now()
  }
  if (typeof now === 'number' && Number.isFinite(now)) {
    return now
  }
  return Date.now()
}

/**
 * Deterministically sort evidence items by `(id, category, severity, summary)`
 * and compute a SHA-256 snapshot hash over those 4 fields.
 */
export function computeSnapshotHash(items: readonly HeartbeatEvidenceItem[]): string {
  const normalized = items
    .map(item => ({
      id: item.id,
      category: item.category,
      severity: item.severity,
      summary: item.summary,
    }))
    .sort((a, b) => (
      a.id.localeCompare(b.id)
      || a.category.localeCompare(b.category)
      || a.severity.localeCompare(b.severity)
      || a.summary.localeCompare(b.summary)
    ))
  return sha256Hex(canonicalJson(normalized))
}

function parseClockMinutes(hourStr: string, minStr: string, allow24End: boolean): number | undefined {
  const hour = Number(hourStr)
  const minute = Number(minStr)
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return undefined
  if (minute < 0 || minute > 59) return undefined
  if (allow24End && hour === 24 && minute === 0) return 24 * 60
  if (hour < 0 || hour > 23) return undefined
  return hour * 60 + minute
}

/**
 * Parse a quiet-hours specification string in `HH:MM-HH:MM` format
 * (e.g. `"22:00-08:00"` supporting overnight wrap-around, or `"13:00-14:30"`).
 * Returns `undefined` if empty, malformed, or zero-duration.
 */
export function parseQuietHours(spec: string): QuietHoursWindow | undefined {
  const trimmed = spec.trim()
  if (trimmed.length === 0) return undefined
  const match = QUIET_HOURS_RE.exec(trimmed)
  if (!match) return undefined
  const [, startH, startM, endH, endM] = match
  if (!startH || !startM || !endH || !endM) return undefined
  const startMinutes = parseClockMinutes(startH, startM, false)
  const endMinutes = parseClockMinutes(endH, endM, true)
  if (startMinutes === undefined || endMinutes === undefined) return undefined
  if (startMinutes === endMinutes) return undefined
  return {
    raw: trimmed,
    startMinutes,
    endMinutes,
    wrapsOvernight: startMinutes > endMinutes,
  }
}

function getWallClockMinutes(date: Date, timeZone?: string): number {
  const trimmedTz = typeof timeZone === 'string' ? timeZone.trim() : ''
  if (trimmedTz.length > 0) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: trimmedTz,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(date)
      const hourStr = parts.find(p => p.type === 'hour')?.value
      const minuteStr = parts.find(p => p.type === 'minute')?.value
      if (hourStr !== undefined && minuteStr !== undefined) {
        const hour = Number(hourStr) % 24
        const minute = Number(minuteStr)
        if (Number.isInteger(hour) && Number.isInteger(minute)) {
          return hour * 60 + minute
        }
      }
    } catch {
      // Fall back to host local wall-clock time on invalid IANA timezone string.
    }
  }
  return date.getHours() * 60 + date.getMinutes()
}

/**
 * Determine whether `now` falls inside `quietHours` (in `timeZone` if provided, or local wall-clock time).
 * Supports both same-day windows (`"13:00-14:30"`) and overnight wrap-around
 * windows (`"22:00-08:00"`).
 */
export function isWithinQuietHours(quietHours: string, now: number | Date, timeZone?: string): boolean {
  const window = parseQuietHours(quietHours)
  if (!window) return false
  const date = now instanceof Date ? now : new Date(resolveNowMs(now))
  const currentMinutes = getWallClockMinutes(date, timeZone)
  if (window.wrapsOvernight) {
    return currentMinutes >= window.startMinutes || currentMinutes < window.endMinutes
  }
  return currentMinutes >= window.startMinutes && currentMinutes < window.endMinutes
}

/** Prune interruption timestamps outside the trailing 60-minute window ending at `now`. */
export function pruneInterruptionTimestamps(
  timestamps: readonly number[],
  nowMs: number,
): number[] {
  const cutoff = nowMs - ONE_HOUR_MS
  return timestamps.filter(ts => Number.isFinite(ts) && ts > cutoff && ts <= nowMs)
}

/** Check whether a single evidence item carries concrete, non-speculative attribution. */
export function isConcreteEvidenceItem(item: HeartbeatEvidenceItem): boolean {
  if (item.concrete === false) return false
  return (
    typeof item.id === 'string' && item.id.trim().length > 0
    && typeof item.source === 'string' && item.source.trim().length > 0
    && typeof item.summary === 'string' && item.summary.trim().length > 0
  )
}

/**
 * Evaluate the 4-Check Interruption Gate (*Earn the Right to Interrupt*):
 * 1. `hasConcreteEvidence`: batch contains concrete attributed evidence items
 * 2. `worthInterrupting`: max concrete severity is `'critical'` or `'high'`
 * 3. `goodTiming`: outside `quietHours` OR (`critical` && `allowCriticalDuringQuietHours`)
 * 4. `withinBudget`: trailing 60-min interruption count `< maxInterruptionsPerHour`
 */
export function evaluateInterruptionGate(
  items: readonly HeartbeatEvidenceItem[],
  config: ResolvedConfig,
  interruptionTimestamps: readonly number[],
  nowMs: number,
): InterruptionGateResult {
  const concreteItems = items.filter(isConcreteEvidenceItem)
  const hasConcreteEvidence = concreteItems.length > 0
  const maxSeverity = hasConcreteEvidence ? maxSeverityOf(concreteItems) : 'low'
  const worthInterrupting = hasConcreteEvidence && (maxSeverity === 'critical' || maxSeverity === 'high')

  const inQuietHours = isWithinQuietHours(config.quietHours, nowMs, config.quietHoursTimezone)
  const goodTiming = !inQuietHours || (maxSeverity === 'critical' && config.allowCriticalDuringQuietHours)

  const recentTimestamps = pruneInterruptionTimestamps(interruptionTimestamps, nowMs)
  const budgetUsed = recentTimestamps.length
  const budgetLimit = config.maxInterruptionsPerHour
  const budgetRemaining = Math.max(0, budgetLimit - budgetUsed)
  const withinBudget = budgetLimit > 0 && budgetUsed < budgetLimit

  const reasons: string[] = []
  if (!hasConcreteEvidence) reasons.push('no_concrete_evidence')
  if (hasConcreteEvidence && !worthInterrupting) reasons.push('below_interrupt_severity')
  if (!goodTiming) reasons.push('quiet_hours')
  if (!withinBudget) {
    reasons.push(budgetLimit === 0 ? 'interruptions_disabled_by_budget' : 'hourly_budget_exhausted')
  }

  return {
    passed: hasConcreteEvidence && worthInterrupting && goodTiming && withinBudget,
    checks: {
      hasConcreteEvidence,
      worthInterrupting,
      goodTiming,
      withinBudget,
    },
    reasons,
    maxSeverity,
    inQuietHours,
    budgetUsed,
    budgetLimit,
    budgetRemaining,
  }
}

/** Sort digest entries deterministically: severity desc, firstSeenAt asc, key asc. */
export function sortDigestEntries(entries: readonly HeartbeatDigestEntry[]): HeartbeatDigestEntry[] {
  return [...entries].sort((a, b) => (
    severityRank(b.severity) - severityRank(a.severity)
    || a.firstSeenAt - b.firstSeenAt
    || a.key.localeCompare(b.key)
  ))
}

/** Format queued digest entries into a concise markdown summary. */
export function formatDigestSummary(entries: readonly HeartbeatDigestEntry[]): string {
  if (entries.length === 0) {
    return 'Heartbeat digest: no pending items.'
  }
  const sorted = sortDigestEntries(entries)
  const lines: string[] = [
    `Heartbeat digest (${sorted.length} ${sorted.length === 1 ? 'item' : 'items'}):`,
  ]
  for (const entry of sorted) {
    const occSuffix = entry.occurrences > 1 ? ` (x${entry.occurrences})` : ''
    const reasonSuffix = entry.gateReasons.length > 0 ? ` [queued: ${entry.gateReasons.join(', ')}]` : ''
    lines.push(`- [${entry.severity.toUpperCase()}] (${entry.category}) ${entry.summary}${occSuffix}${reasonSuffix}`)
  }
  return lines.join('\n')
}

/** Format an immediate interruption alert for optional IM delivery. */
export function formatInterruptAlert(
  items: readonly HeartbeatEvidenceItem[],
  checkedAt: number,
): string {
  const sorted = [...items].sort((a, b) => (
    severityRank(b.severity) - severityRank(a.severity)
    || a.id.localeCompare(b.id)
  ))
  const topSeverity = maxSeverityOf(sorted).toUpperCase()
  const lines: string[] = [
    `**[Bunny Heartbeat — ${topSeverity}]** ${sorted.length} attention ${sorted.length === 1 ? 'item' : 'items'} detected (${new Date(checkedAt).toISOString()}):`,
  ]
  for (const item of sorted) {
    lines.push(`- **[${item.severity.toUpperCase()}]** \`${item.category}\` (${item.source}): ${item.summary}`)
  }
  return lines.join('\n')
}
