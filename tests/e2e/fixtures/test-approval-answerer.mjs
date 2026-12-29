/**
 * Reusable zero-dep Cordis approval answerer plugin for Layer 2 E2E testing
 * of real DSH `ctx.approval.request` (`approval/request` waterfall) flows.
 *
 * Environment variables:
 * - `DSH_BUNNY_E2E_APPROVAL_DECISION`:
 *     Single outcome (`allowed-once`, `rejected`, `cancelled`, `unavailable`)
 *     or a comma-separated sequence of outcomes (e.g. `rejected,allowed-once`);
 *     once the sequence is exhausted, the last decision is reused.
 *     When unset or empty, logs the request (if `DSH_BUNNY_E2E_APPROVAL_LOG`
 *     is set) and delegates to `next()` so DSH fails closed (`unavailable`).
 * - `DSH_BUNNY_E2E_APPROVAL_LOG`:
 *     Optional path to a JSONL file where each received `approval/request` is
 *     appended as `{ toolName, callId, sessionId, reason, displayReason, decision }`.
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export const name = 'test-approval-answerer'

const VALID_OUTCOMES = new Set(['allowed-once', 'rejected', 'cancelled', 'unavailable'])

/**
 * Parse `DSH_BUNNY_E2E_APPROVAL_DECISION` into an ordered list of outcomes.
 * @param {string | undefined} raw
 * @returns {string[]}
 */
function parseDecisions(raw) {
  if (!raw || raw.trim() === '') return []
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

/**
 * Append one JSONL approval log record if `logPath` is configured.
 * @param {string | undefined} logPath
 * @param {Record<string, unknown>} record
 */
function appendApprovalLog(logPath, record) {
  if (!logPath || logPath.trim() === '') return
  mkdirSync(dirname(logPath), { recursive: true })
  appendFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf8')
}

/**
 * Cordis plugin entry point.
 * @param {Record<string, any>} ctx
 * @param {Record<string, any>} [config]
 */
export function apply(ctx, config = {}) {
  const rawDecision = process.env.DSH_BUNNY_E2E_APPROVAL_DECISION
    ?? (typeof config.decision === 'string' ? config.decision : undefined)
  const logPath = process.env.DSH_BUNNY_E2E_APPROVAL_LOG
    ?? (typeof config.logPath === 'string' ? config.logPath : undefined)

  const decisions = parseDecisions(rawDecision)
  let requestIndex = 0

  const off = ctx.on('approval/request', async (req, next) => {
    const idx = requestIndex
    requestIndex += 1

    const configured = decisions.length > 0
      ? decisions[Math.min(idx, decisions.length - 1)]
      : undefined
    const decision = configured && VALID_OUTCOMES.has(configured) ? configured : undefined

    appendApprovalLog(logPath, {
      toolName: req?.toolName ?? null,
      callId: req?.callId ?? null,
      sessionId: req?.agent?.session?.id ?? null,
      reason: req?.reason ?? null,
      displayReason: req?.displayReason ?? null,
      decision: decision ?? 'unavailable',
    })

    if (decision !== undefined) {
      return decision
    }
    return next()
  })

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => off, 'test-approval-answerer:listener')
  }
}
