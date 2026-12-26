/**
 * Outbox 3-Level Gate (`tools/pre-execute` + optional `im/send-markdown` &
 * `im/publish` waterfalls) and deliverable verification gate.
 *
 * - Exact / `*`-glob matching for `outboxToolOverrides`
 * - Built-in local read/internal tools default to `'L0'`
 * - Deliverable / outbound tools default to `outboxDefaultLevel`
 * - Verification gate blocks deliverable/external publish tools when
 *   `requireVerificationBeforeOutboxDeliverable` is `true` and the session
 *   ledger has `evidencePaths.length > 0` with `verificationStatus !== 'passed'`
 * - L1 returns `{ kind: 'ask', reason, displayReason: { en, zh } }` for
 *   top-level sessions, and delegates via `next()` for delegated subagents
 *   (`origin === 'subagent'`) so `@dsh-bunny/hive` approval relay handles child
 *   escalation cleanly without hitting DSH's `'never'` wall.
 *
 * @module @dsh-bunny/steward/outbox
 */

import type {
  DshImPublishContext,
  DshImSendMarkdownContext,
  DshImSendResult,
  DshPreToolDecision,
  DshRuntimeContext,
  DshToolExecution,
  OutboxClassification,
  OutboxLevel,
  ResolvedConfig,
} from './types.js'

/** Structured error name used in `ToolErrorInfo` for Steward denials. */
export const BUNNY_STEWARD_ERROR_NAME = 'BunnyStewardError'

/** Error code when an outbound deliverable is denied due to missing verification. */
export const CODE_OUTBOX_UNVERIFIED = 'BUNNY_OUTBOX_UNVERIFIED'

/** Error code when an outbound tool is denied by L2 policy. */
export const CODE_OUTBOX_L2_DENIED = 'BUNNY_OUTBOX_L2_DENIED'

/** Built-in local read/internal tools that default to `'L0'`. */
export const LOCAL_L0_TOOL_PATTERNS: readonly string[] = [
  'read',
  'grep',
  'glob',
  'ls',
  'bunny_ledger_*',
  'bunny_mcp_*',
  'bunny_outbound_reconcile',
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
): OutboxClassification {
  const isDeliverable = isDeliverableOutboxTool(toolName)

  const override = findMatchingOverride(toolName, config.outboxToolOverrides)
  if (override) {
    return {
      level: override.level,
      matchedRule: `override:${override.pattern}`,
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

  const ledger = ctx.bunnyState.getLedger(sessionId)
  if (!ledger) return undefined
  if (ledger.evidencePaths.length > 0 && ledger.verificationStatus !== 'passed') {
    return `Cannot invoke deliverable/publish target "${toolName}" while session "${sessionId}" has ${ledger.evidencePaths.length} evidence path(s) and verificationStatus="${ledger.verificationStatus}" (expected "passed").`
  }
  return undefined
}

function extractImSessionId(imCtx: DshImSendMarkdownContext | DshImPublishContext): string | undefined {
  if (typeof imCtx.options?.session === 'string' && imCtx.options.session.length > 0) {
    return imCtx.options.session
  }
  if (typeof imCtx.session === 'string' && imCtx.session.length > 0) {
    return imCtx.session
  }
  return undefined
}

/**
 * Register the `tools/pre-execute` Outbox 3-level gate and optional `im`
 * (`im/send-markdown`, `im/publish`) waterfall gates.
 */
export function registerOutboxGateHooks(
  ctx: DshRuntimeContext,
  getConfig: () => ResolvedConfig,
): () => void {
  const offPreExecute = ctx.on(
    'tools/pre-execute',
    async (
      exec: DshToolExecution,
      next: () => Promise<DshPreToolDecision>,
    ): Promise<DshPreToolDecision> => {
      const cfg = getConfig()
      const sessionId = exec.agent?.session?.id

      // 1. Deliverable verification gate (blocks even L0/L1 when unverified with evidence)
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

      // 2. Outbox 3-level classification
      const classification = classifyOutboxTool(exec.name, cfg)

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
      if (exec.agent?.session?.header?.origin === 'subagent') {
        return next()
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

  // Optional `im` service integration: gate `im/send-markdown` and `im/publish` waterfalls
  const offImInject = ctx.inject(['im'], (imServiceCtx: DshRuntimeContext) => {
    const gateImTarget = (
      targetName: 'im/send-markdown' | 'im/publish',
      imCtx: DshImSendMarkdownContext | DshImPublishContext,
      next: () => Promise<DshImSendResult>,
    ): Promise<DshImSendResult> => {
      const cfg = getConfig()
      const sessionId = extractImSessionId(imCtx)

      const unverifiedReason = checkUnverifiedDeliverable(ctx, cfg, targetName, sessionId)
      if (unverifiedReason !== undefined) {
        ctx.logger.warn('bunny-steward: dropped %s (%s)', targetName, unverifiedReason)
        return Promise.resolve({
          status: 'failed',
          error: `${CODE_OUTBOX_UNVERIFIED}: ${unverifiedReason}`,
          dropped: true,
        })
      }

      const classification = classifyOutboxTool(targetName, cfg)
      if (classification.level === 'L2') {
        const reason = `Outbox L2 gate blocked "${targetName}" publication (rule: ${classification.matchedRule}).`
        ctx.logger.warn('bunny-steward: %s', reason)
        return Promise.resolve({
          status: 'failed',
          error: `${CODE_OUTBOX_L2_DENIED}: ${reason}`,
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

    return () => {
      offPublish()
      offSendMarkdown()
    }
  })

  return () => {
    if (typeof offImInject === 'function') {
      offImInject()
    } else if (offImInject && typeof offImInject.dispose === 'function') {
      void offImInject.dispose()
    }
    offPreExecute()
  }
}
