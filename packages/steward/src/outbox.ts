/**
 * Outbox 3-Level Gate (`tools/pre-execute` + optional `im/send-markdown` &
 * `im/publish` waterfalls), deliverable verification gate, privileged admin
 * tool protection (P0-1), stale verification invalidation (P0-3), and
 * Adaptive Scrutiny / session allowlist (P1-5).
 *
 * - Exact / `*`-glob matching for `outboxToolOverrides`
 * - Built-in local read/internal tools default to `'L0'`
 * - Privileged admin tools (`bunny_mcp_approve_change`, `bunny_outbound_reconcile`
 *   resolve, `bunny_memory_approve_quarantined`, `bunny_memory_forget`, and
 *   mutating `bunny_memory_prune` when `dry_run !== true`):
 *   hard-denied (`L2`) for delegated subagents, `L1` human confirmation
 *   for top-level sessions (unless overridden in `outboxToolOverrides` for testing)
 * - Deliverable / outbound tools default to `outboxDefaultLevel`
 * - Verification gate blocks deliverable/external publish tools when
 *   `requireVerificationBeforeOutboxDeliverable` is `true` and the session
 *   ledger has `evidencePaths.length > 0` or `mutationRevision > 0` without
 *   current verification (`isVerificationCurrent(sessionId)`)
 * - L1 returns `{ kind: 'ask', reason, displayReason: { en, zh } }` for
 *   top-level sessions (skipping prompt if approved via session allowlist,
 *   EXCEPT when Lethal Trifecta taint is active or the tool is a privileged
 *   admin tool), and delegates via `next()` for delegated subagents so
 *   `@dsh-bunny/hive` approval relay handles child escalation cleanly.
 *
 * @module @dsh-bunny/steward/outbox
 */

import type {
  BunnyGuardLike,
  DshAgent,
  DshImBeforeSendOutgoing,
  DshImPublishContext,
  DshImSendMarkdownContext,
  DshImSendResult,
  DshPreToolDecision,
  DshRuntimeContext,
  DshToolExecution,
  OutboxClassification,
  OutboxClassifyOptions,
  OutboxLevel,
  ResolvedConfig,
} from './types.js'

/** Structured error name used in `ToolErrorInfo` for Steward denials. */
export const BUNNY_STEWARD_ERROR_NAME = 'BunnyStewardError'

/** Error code when an outbound deliverable is denied due to missing or stale verification. */
export const CODE_OUTBOX_UNVERIFIED = 'BUNNY_OUTBOX_UNVERIFIED'

/** Error code when an outbound or privileged tool is denied by L2 policy. */
export const CODE_OUTBOX_L2_DENIED = 'BUNNY_OUTBOX_L2_DENIED'

const ONE_HOUR_MS = 3_600_000

/** Built-in local read/internal tools that default to `'L0'`. */
export const LOCAL_L0_TOOL_PATTERNS: readonly string[] = [
  'read',
  'grep',
  'glob',
  'ls',
  'bunny_ledger_*',
  'bunny_mcp_trust_diff',
  'bunny_context_offload',
  'bunny_context_recall',
  'bunny_memory_recall',
  'bunny_memory_remember',
  'bunny_heartbeat_check',
  'bunny_heartbeat_status',
  'bunny_heartbeat_flush_digest',
  'hive_room_status',
  'bunny_verify_*',
  'list_agents',
  'wait_agent',
  'team_task_*',
  'im_read',
  'im_history',
  'im_members',
  'im_read_image',
  'im_read_file',
]

/** Deliverable / external publish tools subject to the verification gate. */
export const DELIVERABLE_OUTBOX_TOOLS: ReadonlySet<string> = new Set([
  'present',
  'im_send',
  'im_reply',
  'im_publish',
  'im_send_file',
  'im/send-markdown',
  'im/publish',
  'im/before-send',
])

/** Outbound / external side-effect tool patterns defaulting to `outboxDefaultLevel`. */
export const OUTBOX_DEFAULT_TOOL_PATTERNS: readonly string[] = [
  'present',
  'im_send',
  'im_reply',
  'im_publish',
  'im_send_file',
  'im/send-markdown',
  'im/publish',
  'im/before-send',
  'webhook_*',
  'http_post*',
  'http_put*',
  'http_patch*',
  'http_delete*',
  'mcp__*',
  'email_*',
  'send_email*',
  'publish_*',
  'notify_*',
  'slack_*',
]

function escapeRegexLiteral(literal: string): string {
  return literal.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Match a tool name against an exact pattern or `*`-glob pattern.
 */
export function matchesToolGlob(toolName: string, pattern: string): boolean {
  if (!pattern.includes('*')) {
    return toolName === pattern
  }
  const regexBody = pattern
    .split('*')
    .map(escapeRegexLiteral)
    .join('.*')
  return new RegExp(`^${regexBody}$`).test(toolName)
}

/**
 * Determine whether `agent` is a delegated subagent (`origin === 'subagent'`
 * or effective `delegationDepth >= 1`).
 */
export function isDelegatedSubagent(agent: DshAgent | undefined): boolean {
  if (!agent) return false
  if (agent.session?.header?.origin === 'subagent') return true
  const persistedDepth = typeof agent.session?.header?.delegationDepth === 'number'
    && Number.isFinite(agent.session.header.delegationDepth)
    ? agent.session.header.delegationDepth
    : 0
  const runtimeDepth = typeof agent.options?.subagentDepth === 'number'
    && Number.isFinite(agent.options.subagentDepth)
    ? agent.options.subagentDepth
    : 0
  return Math.max(persistedDepth, runtimeDepth) >= 1
}

/**
 * Determine whether `bunny_outbound_reconcile` arguments invoke the mutating
 * `'resolve'` action (`args.action === 'resolve'` or `'resolution' in args`
 * with a defined value). Read-only `{ action: 'list' }` returns `false`.
 */
export function isOutboundReconcileResolve(args: unknown): boolean {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return false
  }
  const obj = args as Record<string, unknown>
  return obj.action === 'resolve' || (Object.prototype.hasOwnProperty.call(obj, 'resolution') && obj.resolution !== undefined)
}

/**
 * Determine whether `bunny_memory_prune` arguments invoke the safe read-only
 * dry-run preview (`args.dry_run === true`). Missing, non-boolean, or `false`
 * `dry_run` invokes a mutating prune and returns `false`.
 */
export function isMemoryPruneDryRun(args: unknown): boolean {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return false
  }
  const obj = args as Record<string, unknown>
  return obj.dry_run === true
}

/**
 * Unconditionally privileged admin tools requiring L1 human confirmation for
 * top-level sessions (never bypassing via session allowlist) and L2 hard-deny
 * for delegated subagents.
 */
export const PRIVILEGED_ADMIN_TOOLS: ReadonlySet<string> = new Set([
  'bunny_mcp_approve_change',
  'bunny_memory_approve_quarantined',
  'bunny_memory_forget',
])

/**
 * Check whether `(toolName, args)` is a privileged admin tool invocation that
 * must never be self-approved by subagents and must bypass session allowlists.
 */
export function isPrivilegedAdminToolCall(toolName: string, args?: unknown): boolean {
  if (PRIVILEGED_ADMIN_TOOLS.has(toolName)) return true
  if (toolName === 'bunny_outbound_reconcile') return isOutboundReconcileResolve(args)
  if (toolName === 'bunny_memory_prune') return !isMemoryPruneDryRun(args)
  return false
}

/**
 * Resolve the matching override entry from `outboxToolOverrides`, prioritizing:
 * 1. Exact match
 * 2. Most specific `*`-glob match (longest non-wildcard character count)
 */
function findMatchingOverride(
  toolName: string,
  overrides: Readonly<Record<string, OutboxLevel>>,
): { readonly pattern: string; readonly level: OutboxLevel } | undefined {
  if (Object.prototype.hasOwnProperty.call(overrides, toolName)) {
    const exact = overrides[toolName]
    if (exact !== undefined) {
      return { pattern: toolName, level: exact }
    }
  }

  let best: { pattern: string; level: OutboxLevel; specificity: number } | undefined
  for (const [pattern, level] of Object.entries(overrides)) {
    if (!pattern.includes('*')) continue
    if (!matchesToolGlob(toolName, pattern)) continue
    const specificity = pattern.replace(/\*/g, '').length
    if (!best || specificity > best.specificity || (specificity === best.specificity && pattern.length > best.pattern.length)) {
      best = { pattern, level, specificity }
    }
  }
  return best ? { pattern: best.pattern, level: best.level } : undefined
}

/** Check whether a tool or IM channel is a deliverable/external publish target. */
export function isDeliverableOutboxTool(toolName: string): boolean {
  return DELIVERABLE_OUTBOX_TOOLS.has(toolName)
}

/**
 * Classify a tool name (or IM publish channel) into L0, L1, or L2.
 */
export function classifyOutboxTool(
  toolName: string,
  config: ResolvedConfig,
  options: OutboxClassifyOptions = {},
): OutboxClassification {
  const isDeliverable = isDeliverableOutboxTool(toolName)

  // P0-1 & Phase 3: Privileged admin tools (MCP approval, outbound reconcile resolve, memory approval/forget)
  if (isPrivilegedAdminToolCall(toolName, options.args)) {
    if (options.isSubagent) {
      return {
        level: 'L2',
        matchedRule: `privileged-admin-subagent:${toolName}`,
        isDeliverable,
      }
    }
    const override = findMatchingOverride(toolName, config.outboxToolOverrides)
    if (override) {
      return {
        level: override.level,
        matchedRule: `override:${override.pattern}`,
        isDeliverable,
      }
    }
    return {
      level: 'L1',
      matchedRule: `privileged-admin:${toolName}`,
      isDeliverable,
    }
  }

  const override = findMatchingOverride(toolName, config.outboxToolOverrides)
  if (override) {
    return {
      level: override.level,
      matchedRule: `override:${override.pattern}`,
      isDeliverable,
    }
  }

  // Read-only `bunny_outbound_reconcile({ action: 'list' })` remains L0
  if (toolName === 'bunny_outbound_reconcile') {
    return {
      level: 'L0',
      matchedRule: 'local-l0:bunny_outbound_reconcile:list',
      isDeliverable,
    }
  }

  // Read-only `bunny_memory_prune({ dry_run: true })` remains L0
  if (toolName === 'bunny_memory_prune') {
    return {
      level: 'L0',
      matchedRule: 'local-l0:bunny_memory_prune:dry_run',
      isDeliverable,
    }
  }

  for (const pattern of LOCAL_L0_TOOL_PATTERNS) {
    if (matchesToolGlob(toolName, pattern)) {
      return {
        level: 'L0',
        matchedRule: `local-l0:${pattern}`,
        isDeliverable,
      }
    }
  }

  for (const pattern of OUTBOX_DEFAULT_TOOL_PATTERNS) {
    if (matchesToolGlob(toolName, pattern)) {
      return {
        level: config.outboxDefaultLevel,
        matchedRule: `outbox-default:${pattern}`,
        isDeliverable,
      }
    }
  }

  return {
    level: 'L0',
    matchedRule: 'implicit-local-l0',
    isDeliverable,
  }
}

function checkUnverifiedDeliverable(
  ctx: DshRuntimeContext,
  cfg: ResolvedConfig,
  toolName: string,
  sessionId: string | undefined,
): string | undefined {
  if (!cfg.requireVerificationBeforeOutboxDeliverable) return undefined
  if (!isDeliverableOutboxTool(toolName)) return undefined
  if (!sessionId) return undefined

  let ledger
  try {
    ledger = ctx.bunnyState.getLedger(sessionId)
  } catch (err) {
    ctx.logger.warn(
      'bunny-steward: getLedger(%s) failed in checkUnverifiedDeliverable: %s',
      sessionId,
      String(err),
    )
    return undefined
  }
  if (!ledger) return undefined

  const mutationRevision = typeof ledger.mutationRevision === 'number' ? ledger.mutationRevision : 0
  const verifiedAtRevision = typeof ledger.verifiedAtRevision === 'number' ? ledger.verifiedAtRevision : -1
  const hasDeliverableWork = ledger.evidencePaths.length > 0 || mutationRevision > 0
  if (!hasDeliverableWork) return undefined

  // P0-3: Prefer `bunnyState.isVerificationCurrent(sessionId)` so post-verification mutations invalidate approval.
  const verificationCurrent = typeof ctx.bunnyState.isVerificationCurrent === 'function'
    ? ctx.bunnyState.isVerificationCurrent(sessionId)
    : ledger.verificationStatus === 'passed'
      && (typeof ledger.verifiedAtRevision !== 'number' || verifiedAtRevision === mutationRevision)

  if (!verificationCurrent) {
    return `Cannot invoke deliverable/publish target "${toolName}" while session "${sessionId}" has ${ledger.evidencePaths.length} evidence path(s), verificationStatus="${ledger.verificationStatus}", mutationRevision=${mutationRevision}, verifiedAtRevision=${verifiedAtRevision} (expected verificationStatus="passed" at current mutationRevision=${mutationRevision}).`
  }
  return undefined
}

function extractImSessionId(
  imCtx: DshImSendMarkdownContext | DshImPublishContext | DshImBeforeSendOutgoing,
): string | undefined {
  if (typeof imCtx.options?.session === 'string' && imCtx.options.session.length > 0) {
    return imCtx.options.session
  }
  if (typeof imCtx.session === 'string' && imCtx.session.length > 0) {
    return imCtx.session
  }
  return undefined
}

export interface OutboxController {
  approveToolForSession(sessionId: string, toolPattern: string): void
  isApprovedForSession(sessionId: string, toolName: string): boolean
  clearSessionApprovals(sessionId: string): void
  clearSession(sessionId: string): void
  dispose(): void
}

/**
 * Register the `tools/pre-execute` Outbox 3-level gate and optional `im`
 * (`im/send-markdown`, `im/publish`) waterfall gates, returning an
 * `OutboxController` managing per-session L1 approvals and interruption budgets.
 */
export function registerOutboxGateHooks(
  ctx: DshRuntimeContext,
  getConfig: () => ResolvedConfig,
): OutboxController {
  const sessionApprovals = new Map<string, Set<string>>()
  const interruptionTimestamps = new Map<string, number[]>()

  const approveToolForSession = (sessionId: string, toolPattern: string): void => {
    const sid = sessionId.trim()
    const pattern = toolPattern.trim()
    if (!sid || !pattern) return
    let patterns = sessionApprovals.get(sid)
    if (!patterns) {
      patterns = new Set<string>()
      sessionApprovals.set(sid, patterns)
    }
    patterns.add(pattern)
  }

  const isApprovedForSession = (sessionId: string, toolName: string): boolean => {
    const patterns = sessionApprovals.get(sessionId)
    if (!patterns || patterns.size === 0) return false
    for (const pattern of patterns) {
      if (matchesToolGlob(toolName, pattern)) {
        return true
      }
    }
    return false
  }

  const clearSessionApprovals = (sessionId: string): void => {
    sessionApprovals.delete(sessionId)
  }

  const clearSession = (sessionId: string): void => {
    sessionApprovals.delete(sessionId)
    interruptionTimestamps.delete(sessionId)
  }

  const recordInterruption = (sessionId: string, cfg: ResolvedConfig, toolName: string): void => {
    const now = Date.now()
    const cutoff = now - ONE_HOUR_MS
    const existing = interruptionTimestamps.get(sessionId) ?? []
    const recent = existing.filter(ts => ts > cutoff)
    recent.push(now)
    interruptionTimestamps.set(sessionId, recent)

    if (cfg.maxInterruptionsPerHour > 0 && recent.length > cfg.maxInterruptionsPerHour) {
      ctx.logger.warn(
        'bunny-steward: session "%s" exceeded maxInterruptionsPerHour (%d/%d) on L1 prompt for "%s" (consider session allowlist for safe recurring tools)',
        sessionId,
        recent.length,
        cfg.maxInterruptionsPerHour,
        toolName,
      )
    }
  }

  const offPreExecute = ctx.on(
    'tools/pre-execute',
    async (
      exec: DshToolExecution,
      next: () => Promise<DshPreToolDecision>,
    ): Promise<DshPreToolDecision> => {
      const cfg = getConfig()
      const sessionId = exec.agent?.session?.id
      const isSubagent = isDelegatedSubagent(exec.agent)

      // 1. Deliverable verification gate (blocks even L0/L1 when unverified or stale)
      const unverifiedReason = checkUnverifiedDeliverable(ctx, cfg, exec.name, sessionId)
      if (unverifiedReason !== undefined) {
        ctx.logger.warn('bunny-steward: %s', unverifiedReason)
        return {
          kind: 'deny',
          reason: unverifiedReason,
          info: {
            name: BUNNY_STEWARD_ERROR_NAME,
            code: CODE_OUTBOX_UNVERIFIED,
            reason: unverifiedReason,
          },
        }
      }

      // 2. Outbox 3-level classification (P0-1 aware of privileged admin tools & subagents)
      const classification = classifyOutboxTool(exec.name, cfg, {
        args: exec.arguments,
        isSubagent,
      })

      if (classification.level === 'L0') {
        return next()
      }

      if (classification.level === 'L2') {
        const reason = `Outbox L2 gate denied tool "${exec.name}" (rule: ${classification.matchedRule}).`
        ctx.logger.warn('bunny-steward: %s', reason)
        return {
          kind: 'deny',
          reason,
          info: {
            name: BUNNY_STEWARD_ERROR_NAME,
            code: CODE_OUTBOX_L2_DENIED,
            reason,
          },
        }
      }

      // classification.level === 'L1'
      // Delegated subagents pass through to `next()` so `@dsh-bunny/hive`'s
      // unified approval relay can handle child escalation without hitting
      // DSH's hardcoded `approvalPolicy: 'never'` rejection wall.
      // (Privileged admin tools were already hard-denied as L2 above for subagents.)
      if (isSubagent) {
        return next()
      }

      // 3. P1-5 Adaptive Scrutiny & Session Allowlist
      const isPrivilegedAdmin = isPrivilegedAdminToolCall(exec.name, exec.arguments)
      const lethalTrifectaActive = sessionId
        ? ctx.get<BunnyGuardLike>('bunnyGuard')?.isLethalTrifectaActive?.(sessionId) === true
        : false

      if (
        cfg.enableSessionAllowlist
        && !isPrivilegedAdmin
        && !lethalTrifectaActive
        && sessionId
        && isApprovedForSession(sessionId, exec.name)
      ) {
        return next()
      }

      const downstream = await next()
      if (downstream?.kind === 'deny' || downstream?.kind === 'cancel') {
        return downstream
      }

      if (sessionId) {
        recordInterruption(sessionId, cfg, exec.name)
      }

      if (isPrivilegedAdmin) {
        const reason = `Outbox L1 human confirmation required for privileged admin tool "${exec.name}".`
        return {
          kind: 'ask',
          reason,
          displayReason: {
            en: `Bunny Steward (Privileged Admin L1): Explicit human confirmation required for "${exec.name}".`,
            zh: `Bunny Steward（特权管理 L1 门控）：必须经人工明确确认才允许执行特权工具 "${exec.name}"。`,
          },
        }
      }

      if (lethalTrifectaActive) {
        const reason = `Outbox L1 confirmation required for "${exec.name}" (Lethal Trifecta active: session allowlist bypassed).`
        return {
          kind: 'ask',
          reason,
          displayReason: {
            en: `Bunny Steward (Adaptive Scrutiny L1): Lethal Trifecta taint active — explicit human confirmation required for "${exec.name}" (session allowlist bypassed).`,
            zh: `Bunny Steward（自适应风控 L1）：当前会话处于 Lethal Trifecta 污点状态，已绕过会话白名单，请人工确认 "${exec.name}"。`,
          },
        }
      }

      const reason = `Outbox L1 confirmation required for external/deliverable tool "${exec.name}".`
      return {
        kind: 'ask',
        reason,
        displayReason: {
          en: `Bunny Steward (Outbox L1): Confirm external/deliverable tool "${exec.name}" before execution.`,
          zh: `Bunny Steward（出站 L1 门控）：请确认是否允许执行外发/交付工具 "${exec.name}"。`,
        },
      }
    },
  )

  // Optional `im` service integration: gate DSH 0.4 (`im/send-markdown`, `im/publish`)
  // and DSH 0.3 (`im/before-send`) waterfalls with identical verification & L2 rules.
  const offImInject = ctx.inject(['im'], (imServiceCtx: DshRuntimeContext) => {
    const evaluateImDropReason = (
      targetName: 'im/send-markdown' | 'im/publish' | 'im/before-send',
      imCtx: DshImSendMarkdownContext | DshImPublishContext | DshImBeforeSendOutgoing,
    ): string | undefined => {
      const cfg = getConfig()
      const sessionId = extractImSessionId(imCtx)

      const unverifiedReason = checkUnverifiedDeliverable(ctx, cfg, targetName, sessionId)
      if (unverifiedReason !== undefined) {
        ctx.logger.warn('bunny-steward: dropped %s (%s)', targetName, unverifiedReason)
        return `${CODE_OUTBOX_UNVERIFIED}: ${unverifiedReason}`
      }

      const classification = classifyOutboxTool(targetName, cfg)
      if (classification.level === 'L2') {
        const reason = `Outbox L2 gate blocked "${targetName}" publication (rule: ${classification.matchedRule}).`
        ctx.logger.warn('bunny-steward: %s', reason)
        return `${CODE_OUTBOX_L2_DENIED}: ${reason}`
      }

      return undefined
    }

    const gateImTarget = (
      targetName: 'im/send-markdown' | 'im/publish',
      imCtx: DshImSendMarkdownContext | DshImPublishContext,
      next: () => Promise<DshImSendResult>,
    ): Promise<DshImSendResult> => {
      const dropError = evaluateImDropReason(targetName, imCtx)
      if (dropError !== undefined) {
        return Promise.resolve({
          status: 'failed',
          error: dropError,
          dropped: true,
        })
      }
      return next()
    }

    const offSendMarkdown = imServiceCtx.on(
      'im/send-markdown',
      (imCtx: DshImSendMarkdownContext, next: () => Promise<DshImSendResult>) =>
        gateImTarget('im/send-markdown', imCtx, next),
    )
    const offPublish = imServiceCtx.on(
      'im/publish',
      (imCtx: DshImPublishContext, next: () => Promise<DshImSendResult>) =>
        gateImTarget('im/publish', imCtx, next),
    )
    // DSH 0.3 (`im/before-send`): set `outgoing.drop` on block; pass through via `next()` otherwise.
    const offBeforeSend = imServiceCtx.on(
      'im/before-send',
      (outgoing: DshImBeforeSendOutgoing, next: () => Promise<void>): Promise<void> => {
        const dropError = evaluateImDropReason('im/before-send', outgoing)
        if (dropError !== undefined) {
          outgoing.drop = dropError
          return Promise.resolve()
        }
        return typeof next === 'function' ? next() : Promise.resolve()
      },
    )

    return () => {
      offBeforeSend()
      offPublish()
      offSendMarkdown()
    }
  })

  return {
    approveToolForSession,
    isApprovedForSession,
    clearSessionApprovals,
    clearSession,
    dispose(): void {
      if (typeof offImInject === 'function') {
        offImInject()
      } else if (offImInject && typeof offImInject.dispose === 'function') {
        void offImInject.dispose()
      }
      offPreExecute()
      sessionApprovals.clear()
      interruptionTimestamps.clear()
    },
  }
}
