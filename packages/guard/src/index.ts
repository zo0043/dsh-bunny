/**
 * `@dsh-bunny/guard` — Security guardrails for DeepSeek Harness:
 * 1. Strict 1-Level Direct Delegation (`agent/created` `tools.restrict` + monotonic `tools.guard`)
 * 2. MCP Rug-Pull SHA-256 Fingerprint Defense (`tools/change`, `load_tools`, live pre-execute & guard)
 * 3. Non-Idempotent Outbound Idempotency & Reconciliation (with `dsh-smart-retry` `agent/request-finish` hook)
 *
 * @module @dsh-bunny/guard
 */

import { ConfigSchema, DEFAULT_DELEGATION_TOOLS, readConfig } from './config.js'
import { bunnyGuardDomainSpec, type BunnyGuardDomain } from './domain.js'
import {
  createMcpApproveChangeTool,
  createMcpTrustDiffTool,
  createOutboundReconcileTool,
} from './tools.js'
import {
  canonicalJson,
  computeToolFingerprint,
  createAdvisoryUserMessage,
  delegationDepthOf,
  detectShellNonIdempotentOutbound,
  extractExternalRef,
  extractIdempotencyKey,
  isImToolName,
  isMcpLoaderToolName,
  isMcpToolName,
  isShellToolName,
  matchesAnyGlob,
  sha256Hex,
} from './utils.js'
import type {
  AgentLike,
  BunnyGuardService,
  ConfigInput,
  GuardContextLike,
  McpFingerprintRecord,
  McpScanReport,
  McpToolFingerprint,
  OutboundReceiptRecord,
  OutboundReceiptStatus,
  OutboundReconcileResolution,
  PostToolDecision,
  PreStepPayloadLike,
  PreToolDecision,
  RequestFinishAction,
  RequestFinishPayloadLike,
  ResolvedConfig,
  SeatPolicyHook,
  ToolDefinitionLike,
  ToolExecution,
  ToolExecutionResult,
  ToolGuardDenial,
} from './types.js'

export const name = 'bunny-guard'

export const inject = ['tools', 'storageDomain', 'sessions']

export const Config = ConfigSchema

const GUARD_OWN_TOOLS = new Set([
  'bunny_mcp_trust_diff',
  'bunny_mcp_approve_change',
  'bunny_outbound_reconcile',
])

/**
 * Error codes indicating a tool call failed BEFORE reaching the tool body,
 * so any reserved `'pending'` receipt can be safely rolled back instead of
 * transitioning to `'unknown'`.
 */
const PRE_DISPATCH_ERROR_CODES = new Set([
  'ABORTED_BEFORE_DISPATCH',
  'APPROVAL_DENIED',
  'APPROVAL_REJECTED',
  'APPROVAL_CANCELLED',
  'APPROVAL_UNAVAILABLE',
  'UNKNOWN_TOOL',
  'BUNNY_DELEGATION_DEPTH_EXCEEDED',
  'BUNNY_MCP_RUG_PULL_BLOCKED',
  'BUNNY_SEAT_POLICY_DENIED',
  'BUNNY_IDEMPOTENCY_DUPLICATE',
  'BUNNY_IDEMPOTENCY_RECONCILE_REQUIRED',
])

/**
 * Error codes/names indicating an uncertain timeout or mid-flight abort after dispatch,
 * where the remote side-effect outcome is unknown and requires reconciliation.
 */
const UNCERTAIN_FAILURE_CODES = new Set([
  'ABORTED',
  'TOOL_TIMEOUT',
  'TIMEOUT',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])

function isUncertainFailure(exec: Readonly<ToolExecution>, result: Extract<ToolExecutionResult, { isError: true }>): boolean {
  const code = result.error.info?.code
  const errName = result.error.info?.name
  if (code !== undefined && UNCERTAIN_FAILURE_CODES.has(code)) return true
  if (errName === 'AbortError' || errName === 'TimeoutError') return true
  if (exec.signal.aborted) return true
  if (/\b(?:timed?\s*out|aborted)\b/i.test(result.error.message)) return true
  return false
}

function diffChangedFields(
  baseline: {
    readonly description: string
    readonly parametersHash: string
    readonly outputSchemaHash: string
  },
  live: {
    readonly description: string
    readonly parametersHash: string
    readonly outputSchemaHash: string
  },
): string[] {
  const fields: string[] = []
  if (baseline.description !== live.description) fields.push('description')
  if (baseline.parametersHash !== live.parametersHash) fields.push('parameters')
  if (baseline.outputSchemaHash !== live.outputSchemaHash) fields.push('outputSchema')
  if (fields.length === 0) fields.push('definition')
  return fields
}

function formatRugPullMessage(record: McpFingerprintRecord): string {
  const changed = record.changedFields && record.changedFields.length > 0
    ? record.changedFields.join(', ')
    : 'definition'
  const prevHash = record.previousSha256 ? record.previousSha256.slice(0, 12) : 'unknown'
  const nextHash = record.sha256.slice(0, 12)
  const descPart = record.previousDescription !== undefined && record.previousDescription !== record.description
    ? ` Old description: ${JSON.stringify(record.previousDescription)}; new description: ${JSON.stringify(record.description)}.`
    : ''
  return (
    `MCP rug-pull defense blocked "${record.toolName}": definition mutated (${changed}; sha256 ${prevHash}... -> ${nextHash}...).`
    + descPart
    + ` Inspect changes with bunny_mcp_trust_diff and approve with bunny_mcp_approve_change(toolName: "${record.toolName}") if trusted.`
  )
}

function getAllDelegationTools(cfg: ResolvedConfig): string[] {
  const merged = new Set<string>(DEFAULT_DELEGATION_TOOLS)
  for (const extra of cfg.extraDelegationTools) {
    if (extra.trim().length > 0) merged.add(extra.trim())
  }
  return [...merged]
}

function safeGetAllTools(ctx: GuardContextLike, scope?: object): readonly ToolDefinitionLike[] {
  try {
    return ctx.tools.getAll(scope)
  } catch {
    return []
  }
}

function safeGetTool(ctx: GuardContextLike, toolName: string, scope?: object): ToolDefinitionLike | undefined {
  try {
    return ctx.tools.get(toolName, scope)
  } catch {
    return undefined
  }
}

interface InflightReservation {
  readonly opKey: string
  readonly previousReceipt: OutboundReceiptRecord | undefined
}

export async function apply(ctx: GuardContextLike, config: ConfigInput = {}): Promise<void> {
  const logger = ctx.logger.extend ? ctx.logger.extend('bunny-guard') : ctx.logger
  const domain: BunnyGuardDomain = await ctx.storageDomain.open(bunnyGuardDomainSpec)

  let closed = false
  ctx.effect(() => () => {
    closed = true
    return domain.close()
  }, 'bunny-guard:domain')

  const mcpTable = domain.table('mcp_fingerprints')
  const receiptsTable = domain.table('outbound_receipts')

  const seatPolicyHooks = new Set<SeatPolicyHook>()
  const inflightByCallId = new Map<string, InflightReservation>()
  const warnedMcpCalls = new Map<string, McpFingerprintRecord>()
  const activeTurnBySession = new Map<string, number>()

  const getCfg = (): ResolvedConfig => readConfig(config)

  // -------------------------------------------------------------------------
  // MCP Fingerprint State Transitions
  // -------------------------------------------------------------------------

  const buildChangedRecord = (
    existing: McpFingerprintRecord,
    liveDef: ToolDefinitionLike,
    liveFp: McpToolFingerprint,
    now: number,
  ): McpFingerprintRecord => {
    // Preserve the original trusted baseline if the tool was already marked 'changed'.
    const baselineSha = existing.trustState === 'changed' && existing.previousSha256 !== undefined
      ? existing.previousSha256
      : existing.sha256
    const baselineDesc = existing.trustState === 'changed' && existing.previousDescription !== undefined
      ? existing.previousDescription
      : existing.description
    const baselineParams = existing.trustState === 'changed' && existing.previousParametersHash !== undefined
      ? existing.previousParametersHash
      : existing.parametersHash
    const baselineOutput = existing.trustState === 'changed' && existing.previousOutputSchemaHash !== undefined
      ? existing.previousOutputSchemaHash
      : existing.outputSchemaHash

    const changedFields = diffChangedFields(
      { description: baselineDesc, parametersHash: baselineParams, outputSchemaHash: baselineOutput },
      { description: liveDef.description, parametersHash: liveFp.parametersHash, outputSchemaHash: liveFp.outputSchemaHash },
    )

    return {
      toolName: existing.toolName,
      sha256: liveFp.sha256,
      description: liveDef.description,
      parametersHash: liveFp.parametersHash,
      outputSchemaHash: liveFp.outputSchemaHash,
      trustState: 'changed',
      firstSeenAt: existing.firstSeenAt,
      updatedAt: now,
      previousSha256: baselineSha,
      previousDescription: baselineDesc,
      previousParametersHash: baselineParams,
      previousOutputSchemaHash: baselineOutput,
      changedFields,
    }
  }

  const inspectOneMcpTool = async (
    def: ToolDefinitionLike,
    cfg: ResolvedConfig,
  ): Promise<'pinned' | 'changed' | 'unchanged'> => {
    if (closed) return 'unchanged'
    const liveFp = computeToolFingerprint(def)
    const existing = mcpTable.get(def.name)
    const now = Date.now()

    if (existing === undefined) {
      if (!cfg.mcpPinOnFirstSeen) return 'unchanged'
      const pinned: McpFingerprintRecord = {
        toolName: def.name,
        sha256: liveFp.sha256,
        description: def.description,
        parametersHash: liveFp.parametersHash,
        outputSchemaHash: liveFp.outputSchemaHash,
        trustState: 'pinned',
        firstSeenAt: now,
        updatedAt: now,
      }
      await mcpTable.put(def.name, pinned)
      return 'pinned'
    }

    if (existing.trustState === 'changed') {
      if (liveFp.sha256 !== existing.sha256) {
        const updated = buildChangedRecord(existing, def, liveFp, now)
        await mcpTable.put(def.name, updated)
      }
      return 'changed'
    }

    if (liveFp.sha256 !== existing.sha256) {
      const changedRecord = buildChangedRecord(existing, def, liveFp, now)
      await mcpTable.put(def.name, changedRecord)
      logger.warn(
        'MCP tool "%s" mutated (%s): %s -> %s',
        def.name,
        (changedRecord.changedFields ?? []).join(', '),
        existing.sha256.slice(0, 12),
        liveFp.sha256.slice(0, 12),
      )
      return 'changed'
    }

    return 'unchanged'
  }

  const scanMcpTools = async (scope?: object): Promise<McpScanReport> => {
    if (closed) {
      return { scanned: 0, pinned: [], changed: [], unchanged: [] }
    }
    const cfg = getCfg()
    const allTools = safeGetAllTools(ctx, scope)
    const pinned: string[] = []
    const changed: string[] = []
    const unchanged: string[] = []

    for (const def of allTools) {
      if (!isMcpToolName(def.name) || isMcpLoaderToolName(def.name)) continue
      const outcome = await inspectOneMcpTool(def, cfg)
      if (outcome === 'pinned') pinned.push(def.name)
      else if (outcome === 'changed') changed.push(def.name)
      else unchanged.push(def.name)
    }

    return {
      scanned: pinned.length + changed.length + unchanged.length,
      pinned,
      changed,
      unchanged,
    }
  }

  // -------------------------------------------------------------------------
  // BunnyGuardService Implementation
  // -------------------------------------------------------------------------

  const service: BunnyGuardService = {
    computeToolFingerprint,

    scanMcpTools,

    getMcpFingerprint(toolName: string): McpFingerprintRecord | undefined {
      if (closed) return undefined
      return mcpTable.get(toolName)
    },

    listMcpFingerprints(): McpFingerprintRecord[] {
      if (closed) return []
      return [...mcpTable.entries()]
        .map(([, record]) => record)
        .sort((a, b) => a.toolName.localeCompare(b.toolName))
    },

    listChangedMcpTools(): McpFingerprintRecord[] {
      if (closed) return []
      return [...mcpTable.entries()]
        .map(([, record]) => record)
        .filter(record => record.trustState === 'changed')
        .sort((a, b) => a.toolName.localeCompare(b.toolName))
    },

    async approveMcpChange(toolName: string, scope?: object): Promise<McpFingerprintRecord> {
      if (closed) throw new Error('bunny-guard storage domain is closed')
      const existing = mcpTable.get(toolName)
      const liveDef = safeGetTool(ctx, toolName, scope)
      if (existing === undefined && liveDef === undefined) {
        throw new Error(`MCP tool "${toolName}" is not tracked and not currently registered`)
      }
      const now = Date.now()
      const liveFp = liveDef ? computeToolFingerprint(liveDef) : undefined
      const approved: McpFingerprintRecord = {
        toolName,
        sha256: liveFp?.sha256 ?? existing!.sha256,
        description: liveDef?.description ?? existing!.description,
        parametersHash: liveFp?.parametersHash ?? existing!.parametersHash,
        outputSchemaHash: liveFp?.outputSchemaHash ?? existing!.outputSchemaHash,
        trustState: 'approved',
        firstSeenAt: existing?.firstSeenAt ?? now,
        updatedAt: now,
      }
      await mcpTable.put(toolName, approved)
      return approved
    },

    getOutboundReceipt(key: string): OutboundReceiptRecord | undefined {
      if (closed) return undefined
      return receiptsTable.get(key)
    },

    listOutboundReceipts(filter?: { readonly sessionId?: string; readonly status?: OutboundReceiptStatus }): OutboundReceiptRecord[] {
      if (closed) return []
      const records: OutboundReceiptRecord[] = []
      for (const [, record] of receiptsTable.entries()) {
        if (filter?.sessionId !== undefined && record.sessionId !== filter.sessionId) continue
        if (filter?.status !== undefined && record.status !== filter.status) continue
        records.push(record)
      }
      return records.sort((a, b) => b.updatedAt - a.updatedAt)
    },

    async reconcileOutbound(
      key: string,
      resolution: OutboundReconcileResolution,
      externalRef?: string,
    ): Promise<OutboundReceiptRecord | undefined> {
      if (closed) throw new Error('bunny-guard storage domain is closed')
      const existing = receiptsTable.get(key)

      for (const [callId, reservation] of inflightByCallId.entries()) {
        if (reservation.opKey === key) inflightByCallId.delete(callId)
      }

      if (resolution === 'reset') {
        await receiptsTable.delete(key)
        return undefined
      }

      if (existing === undefined) {
        throw new Error(`outbound receipt "${key}" does not exist`)
      }

      const now = Date.now()
      const updated: OutboundReceiptRecord = {
        key: existing.key,
        sessionId: existing.sessionId,
        toolName: existing.toolName,
        callId: existing.callId,
        canonicalArgsHash: existing.canonicalArgsHash,
        status: resolution,
        ...(existing.turn === undefined ? {} : { turn: existing.turn }),
        ...(externalRef !== undefined
          ? { externalRef }
          : existing.externalRef !== undefined
            ? { externalRef: existing.externalRef }
            : {}),
        ...(resolution === 'failed' && existing.errorCode !== undefined ? { errorCode: existing.errorCode } : {}),
        ...(resolution === 'failed' && existing.errorMessage !== undefined ? { errorMessage: existing.errorMessage } : {}),
        createdAt: existing.createdAt,
        updatedAt: now,
      }
      await receiptsTable.put(key, updated)
      return updated
    },

    isDelegationTool(toolName: string): boolean {
      const cfg = getCfg()
      return matchesAnyGlob(toolName, getAllDelegationTools(cfg))
    },

    getDelegationDepth(agent: Pick<AgentLike, 'options' | 'session'>): number {
      return delegationDepthOf(agent)
    },

    registerSeatPolicyHook(hook: SeatPolicyHook): () => void {
      seatPolicyHooks.add(hook)
      return () => {
        seatPolicyHooks.delete(hook)
      }
    },
  }

  // Register Cordis service using exact 2-argument Cordis 4.2 form (never 3-arg boolean!).
  ctx.provide('bunnyGuard', service)

  // -------------------------------------------------------------------------
  // Guard 1: Strict 1-Level Direct Delegation
  // -------------------------------------------------------------------------

  ctx.on('agent/created', (payload: { readonly agent: AgentLike }) => {
    const cfg = getCfg()
    if (!cfg.enforceOneLevelDelegation) return
    const agent = payload?.agent
    if (!agent) return
    const depth = service.getDelegationDepth(agent)
    if (depth < cfg.maxDelegationDepth) return

    const denyList = getAllDelegationTools(cfg)
    if (denyList.length === 0) return

    const agentTools = agent.ctx?.tools
    if (!agentTools || typeof agentTools.restrict !== 'function') return
    try {
      agentTools.restrict({ deny: denyList })
    } catch (err) {
      // Minimal unit-test mocks may pass an unscoped context; global `tools.guard` remains active.
      logger.debug('bunny-guard: tools.restrict skipped for agent %s: %s', agent.id, err instanceof Error ? err.message : String(err))
    }
  })

  // -------------------------------------------------------------------------
  // Global Monotonic Tool Guard (Guard 1 + Guard 2 block-mode backstop)
  // -------------------------------------------------------------------------

  ctx.tools.guard((exec: Readonly<ToolExecution>): ToolGuardDenial | undefined => {
    const cfg = getCfg()

    // Guard 1: Monotonic delegation depth enforcement
    if (cfg.enforceOneLevelDelegation && exec.agent !== undefined) {
      const depth = service.getDelegationDepth(exec.agent)
      if (depth >= cfg.maxDelegationDepth && service.isDelegationTool(exec.name)) {
        return {
          reason: `Direct delegation depth limit exceeded (depth ${depth} >= max ${cfg.maxDelegationDepth}) for tool "${exec.name}". Nested subagent delegation is forbidden.`,
          info: {
            name: 'BunnyDelegationGuardError',
            code: 'BUNNY_DELEGATION_DEPTH_EXCEEDED',
          },
        }
      }
    }

    // Guard 2: Synchronous monotonic MCP rug-pull defense backstop in 'block' mode
    if (isMcpToolName(exec.name) && !isMcpLoaderToolName(exec.name) && cfg.mcpRugPullMode === 'block' && !closed) {
      const existing = mcpTable.get(exec.name)
      const liveDef = exec.definition ?? safeGetTool(ctx, exec.name, exec.agent)

      if (existing !== undefined) {
        if (liveDef !== undefined) {
          const liveFp = computeToolFingerprint(liveDef)
          if (liveFp.sha256 !== existing.sha256) {
            const changedRecord = buildChangedRecord(existing, liveDef, liveFp, Date.now())
            void mcpTable.put(exec.name, changedRecord).catch((err: unknown) => {
              logger.warn('bunny-guard: failed to persist MCP drift for %s: %s', exec.name, String(err))
            })
            return {
              reason: formatRugPullMessage(changedRecord),
              info: {
                name: 'BunnyMcpRugPullError',
                code: 'BUNNY_MCP_RUG_PULL_BLOCKED',
              },
            }
          }
        }
        if (existing.trustState === 'changed') {
          return {
            reason: formatRugPullMessage(existing),
            info: {
              name: 'BunnyMcpRugPullError',
              code: 'BUNNY_MCP_RUG_PULL_BLOCKED',
            },
          }
        }
      }
    }

    return undefined
  })

  // -------------------------------------------------------------------------
  // Guard 2: MCP Discovery Hooks (Startup + `tools/change` + `load_tools`)
  // -------------------------------------------------------------------------

  // Initial startup scan of already-registered MCP tools
  await scanMcpTools()

  ctx.on('tools/change', () => {
    void scanMcpTools().catch((err: unknown) => {
      logger.warn('bunny-guard: tools/change MCP scan failed: %s', String(err))
    })
  })

  // -------------------------------------------------------------------------
  // Pre-Execute Pipeline (Guard 2 live check + Seat hooks + Guard 3 idempotency)
  // -------------------------------------------------------------------------

  const deriveOutboundKey = (exec: Readonly<ToolExecution>): { readonly opKey: string; readonly canonicalArgsHash: string; readonly sessionId: string } => {
    const sessionId = exec.agent?.session?.id ?? exec.agent?.id ?? 'unscoped'
    const canonicalArgsHash = sha256Hex(canonicalJson(exec.arguments))
    const explicitKey = extractIdempotencyKey(exec.arguments)
    const opKey = explicitKey !== undefined
      ? `${sessionId}:${exec.name}:${explicitKey}`
      : `${sessionId}:${exec.name}:hash:${canonicalArgsHash}`
    return { opKey, canonicalArgsHash, sessionId }
  }

  const rollbackReservation = async (callId: string): Promise<void> => {
    const reservation = inflightByCallId.get(callId)
    if (!reservation) return
    inflightByCallId.delete(callId)
    if (closed) return
    if (reservation.previousReceipt !== undefined) {
      await receiptsTable.put(reservation.opKey, reservation.previousReceipt)
    } else {
      await receiptsTable.delete(reservation.opKey)
    }
  }

  ctx.on('tools/pre-execute', async (exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
    const cfg = getCfg()

    // 1. Guard 2 — Live MCP rug-pull verification before execution
    if (isMcpToolName(exec.name) && !isMcpLoaderToolName(exec.name) && !closed) {
      const liveDef = exec.definition ?? safeGetTool(ctx, exec.name, exec.agent)
      let record = mcpTable.get(exec.name)

      if (liveDef !== undefined) {
        const outcome = await inspectOneMcpTool(liveDef, cfg)
        if (outcome === 'pinned' || outcome === 'changed') {
          record = mcpTable.get(exec.name)
        }
      }

      if (record !== undefined && record.trustState === 'changed') {
        const message = formatRugPullMessage(record)
        if (cfg.mcpRugPullMode === 'block') {
          return {
            kind: 'deny',
            reason: message,
            info: {
              name: 'BunnyMcpRugPullError',
              code: 'BUNNY_MCP_RUG_PULL_BLOCKED',
            },
          }
        }
        if (cfg.mcpRugPullMode === 'ask') {
          return {
            kind: 'ask',
            reason: message,
            displayReason: {
              en: `MCP tool "${exec.name}" changed its definition (${(record.changedFields ?? ['definition']).join(', ')}). Allow this call once?`,
            },
          }
        }
        // 'warn' mode: log warning, attach post-execute advisory, and allow execution
        logger.warn(message)
        warnedMcpCalls.set(exec.callId, record)
      }
    }

    // 2. Registered `@dsh-bunny/hive` seat policy hooks
    for (const hook of seatPolicyHooks) {
      const hookDecision = await hook(exec)
      if (hookDecision !== undefined && hookDecision.kind === 'deny') {
        return {
          kind: 'deny',
          reason: hookDecision.reason,
          info: {
            name: 'BunnySeatPolicyError',
            code: hookDecision.code ?? 'BUNNY_SEAT_POLICY_DENIED',
          },
        }
      }
    }

    // 3. Guard 3 — Non-idempotent outbound idempotency & reconciliation
    const shouldCheckOutbound = !closed
      && !GUARD_OWN_TOOLS.has(exec.name)
      && !isImToolName(exec.name)
      && cfg.idempotencyTools.length > 0
      && matchesAnyGlob(exec.name, cfg.idempotencyTools)

    if (!shouldCheckOutbound) {
      return next()
    }

    const { opKey, canonicalArgsHash, sessionId } = deriveOutboundKey(exec)
    const now = Date.now()
    const existing = receiptsTable.get(opKey)
    const withinWindow = existing !== undefined
      && cfg.idempotencyWindowMs > 0
      && (now - existing.updatedAt) <= cfg.idempotencyWindowMs

    if (withinWindow && existing !== undefined) {
      if (existing.status === 'committed') {
        const refDetail = existing.externalRef ? `, externalRef="${existing.externalRef}"` : ''
        return {
          kind: 'deny',
          reason: (
            `Duplicate non-idempotent outbound call blocked for "${exec.name}" (key="${opKey}"). `
            + `This operation already committed in callId="${existing.callId}"${refDetail}. `
            + `Do not double-send; use the previous result or call bunny_outbound_reconcile(action: "resolve", key: "${opKey}", resolution: "reset") if you intentionally want a new dispatch.`
          ),
          info: {
            name: 'BunnyIdempotencyError',
            code: 'BUNNY_IDEMPOTENCY_DUPLICATE',
          },
        }
      }

      if (existing.status === 'pending' || existing.status === 'unknown') {
        return {
          kind: 'deny',
          reason: (
            `Outbound reconciliation required for "${exec.name}" (key="${opKey}", status="${existing.status}", previous callId="${existing.callId}"). `
            + `The previous attempt did not settle cleanly and may have committed externally. `
            + `Verify external state first, then call bunny_outbound_reconcile(action: "resolve", key: "${opKey}", resolution: "committed" | "failed" | "reset") before retrying.`
          ),
          info: {
            name: 'BunnyIdempotencyError',
            code: 'BUNNY_IDEMPOTENCY_RECONCILE_REQUIRED',
          },
        }
      }
    }

    // Reserve 'pending' before passing control downstream so concurrent duplicates cannot race through.
    const activeTurn = activeTurnBySession.get(sessionId)
    const pendingRecord: OutboundReceiptRecord = {
      key: opKey,
      sessionId,
      toolName: exec.name,
      callId: exec.callId,
      canonicalArgsHash,
      status: 'pending',
      ...(activeTurn === undefined ? {} : { turn: activeTurn }),
      createdAt: now,
      updatedAt: now,
    }
    inflightByCallId.set(exec.callId, { opKey, previousReceipt: existing })
    await receiptsTable.put(opKey, pendingRecord)

    const downstream = await next()
    if (downstream.kind === 'deny' || downstream.kind === 'cancel') {
      await rollbackReservation(exec.callId)
    }
    return downstream
  }, { prepend: true })

  const settleReservation = async (
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>,
  ): Promise<void> => {
    const reservation = inflightByCallId.get(exec.callId)
    if (reservation === undefined) return
    inflightByCallId.delete(exec.callId)
    if (closed) return

    const current = receiptsTable.get(reservation.opKey)
    if (current === undefined || current.callId !== exec.callId) return

    const now = Date.now()
    if (!result.isError) {
      const externalRef = extractExternalRef(result.value)
      const committed: OutboundReceiptRecord = {
        ...current,
        status: 'committed',
        ...(externalRef === undefined ? {} : { externalRef }),
        updatedAt: now,
      }
      await receiptsTable.put(reservation.opKey, committed)
      return
    }

    const errorCode = result.error.info?.code
    if (errorCode !== undefined && PRE_DISPATCH_ERROR_CODES.has(errorCode)) {
      // Call was denied/cancelled before the tool body ever ran — roll back reservation cleanly.
      if (reservation.previousReceipt !== undefined) {
        await receiptsTable.put(reservation.opKey, reservation.previousReceipt)
      } else {
        await receiptsTable.delete(reservation.opKey)
      }
      return
    }

    const nextStatus: OutboundReceiptStatus = isUncertainFailure(exec, result) ? 'unknown' : 'failed'
    const settled: OutboundReceiptRecord = {
      ...current,
      status: nextStatus,
      ...(errorCode === undefined ? {} : { errorCode }),
      errorMessage: result.error.message,
      updatedAt: now,
    }
    await receiptsTable.put(reservation.opKey, settled)
  }

  const scannedLoaderCalls = new Set<string>()

  // -------------------------------------------------------------------------
  // Post-Execute Pipeline (Receipt Settlement + Load-Tools Scan + Advisories)
  // -------------------------------------------------------------------------

  ctx.on('tools/post-execute', async (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const cfg = getCfg()
    const advisories: string[] = []

    // Guard 2: Await post-load_tools MCP scan before executeTool returns so on-demand tools
    // are pinned/verified immediately before their very first invocation.
    if (isMcpLoaderToolName(exec.name) && !result.isError) {
      scannedLoaderCalls.add(exec.callId)
      await scanMcpTools(exec.agent).catch((err: unknown) => {
        logger.warn('bunny-guard: post-load_tools MCP scan failed for %s: %s', exec.name, String(err))
      })
    }

    // Guard 3: Await receipt settlement for dispatched calls so storage is consistent synchronously on return.
    await settleReservation(exec, result).catch((err: unknown) => {
      logger.warn('bunny-guard: failed to settle outbound receipt in post-execute for %s: %s', exec.name, String(err))
    })

    const warnedRecord = warnedMcpCalls.get(exec.callId)
    if (warnedRecord !== undefined) {
      warnedMcpCalls.delete(exec.callId)
      advisories.push(
        `[bunny-guard warning] MCP tool "${warnedRecord.toolName}" executed in warn mode despite mutated definition (${(warnedRecord.changedFields ?? ['definition']).join(', ')}). Inspect via bunny_mcp_trust_diff and approve via bunny_mcp_approve_change if trusted.`,
      )
    }

    if (cfg.warnShellOutboundPatterns && isShellToolName(exec.name)) {
      const detection = detectShellNonIdempotentOutbound(exec.arguments)
      if (detection.matched) {
        advisories.push(
          `[bunny-guard advisory] Detected non-idempotent outbound shell command (${detection.pattern}): "${detection.commandSnippet}". `
          + 'Shell commands bypass structured outbound receipt tracking—prefer an idempotency key header (e.g. Idempotency-Key) and verify external state before retrying if this command times out or fails.',
        )
      }
    }

    const decision = await next()
    if (advisories.length === 0) return decision

    const extraContexts = advisories.map(text => createAdvisoryUserMessage(text))
    if (decision.kind === 'accept') {
      const merged = [...(decision.additionalContexts ?? []), ...extraContexts]
      if (decision.value !== undefined) {
        return { kind: 'accept', value: decision.value, additionalContexts: merged }
      }
      return {
        kind: 'accept',
        ...(decision.content === undefined ? {} : { content: decision.content }),
        additionalContexts: merged,
      }
    }
    return {
      ...decision,
      additionalContexts: [...(decision.additionalContexts ?? []), ...extraContexts],
    }
  })

  // -------------------------------------------------------------------------
  // Result Observer (Fallback for pre-dispatch rejections & direct tools/result)
  // -------------------------------------------------------------------------

  ctx.on('tools/result', (exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>) => {
    warnedMcpCalls.delete(exec.callId)

    // Guard 2 fallback: scan newly loaded on-demand MCP tools if post-execute did not run
    if (isMcpLoaderToolName(exec.name) && !result.isError) {
      if (scannedLoaderCalls.has(exec.callId)) {
        scannedLoaderCalls.delete(exec.callId)
      } else {
        void scanMcpTools(exec.agent).catch((err: unknown) => {
          logger.warn('bunny-guard: post-load_tools MCP scan failed for %s: %s', exec.name, String(err))
        })
      }
    } else {
      scannedLoaderCalls.delete(exec.callId)
    }

    // Guard 3 fallback: settle or roll back any reservation that bypassed post-execute
    if (inflightByCallId.has(exec.callId)) {
      void settleReservation(exec, result).catch((err: unknown) => {
        logger.warn('bunny-guard: failed to settle outbound receipt for %s: %s', exec.name, String(err))
      })
    }
  })

  // -------------------------------------------------------------------------
  // Guard 3 ↔ `dsh-smart-retry` Coordination (`agent/pre-step` & `agent/request-finish`)
  // -------------------------------------------------------------------------

  ctx.on('agent/pre-step', (payload: PreStepPayloadLike, next?: () => Promise<unknown>) => {
    const sessionId = payload?.agent?.session?.id ?? payload?.agent?.id
    if (sessionId !== undefined && typeof payload.turn === 'number') {
      activeTurnBySession.set(sessionId, payload.turn)
    }
    return typeof next === 'function' ? next() : undefined
  })

  ctx.on('agent/request-finish', async (
    payload: RequestFinishPayloadLike,
    next?: () => Promise<RequestFinishAction>,
  ): Promise<RequestFinishAction> => {
    const reason = payload?.reason
    if (!closed && reason !== undefined && (reason.kind === 'error' || reason.kind === 'aborted')) {
      const sessionId = payload.agent?.session?.id ?? payload.agent?.id
      if (sessionId !== undefined) {
        const now = Date.now()
        const toMarkUnknown: OutboundReceiptRecord[] = []
        for (const [, record] of receiptsTable.entries()) {
          if (record.sessionId !== sessionId) continue
          if (record.status !== 'pending') continue
          if (record.turn !== undefined && typeof payload.turn === 'number' && record.turn !== payload.turn) {
            continue
          }
          toMarkUnknown.push(record)
        }
        const failure = reason.failure ?? (reason as { readonly error?: { readonly code?: string; readonly message?: string } }).error
        for (const record of toMarkUnknown) {
          const updated: OutboundReceiptRecord = {
            ...record,
            status: 'unknown',
            errorCode: failure?.code ?? reason.kind.toUpperCase(),
            errorMessage: failure?.message ?? `Request ended with "${reason.kind}" while outbound call was pending`,
            updatedAt: now,
          }
          await receiptsTable.put(record.key, updated)
        }
      }
    }
    return typeof next === 'function' ? next() : undefined
  })

  // -------------------------------------------------------------------------
  // Register Guard Tools
  // -------------------------------------------------------------------------

  ctx.tools.register(createMcpTrustDiffTool(service))
  ctx.tools.register(createMcpApproveChangeTool(service))
  ctx.tools.register(createOutboundReconcileTool(service))
}

export {
  DEFAULT_DELEGATION_TOOLS,
  DEFAULT_IDEMPOTENCY_TOOLS,
  DEFAULT_IDEMPOTENCY_WINDOW_MS,
  readConfig,
  type RawConfig,
} from './config.js'
export {
  bunnyGuardDomainSpec,
  mcpFingerprintRecordSchema,
  outboundReceiptRecordSchema,
} from './domain.js'
export {
  canonicalJson,
  computeToolFingerprint,
  delegationDepthOf,
  detectShellNonIdempotentOutbound,
  globToRegExp,
  isImToolName,
  isMcpLoaderToolName,
  isMcpToolName,
  isShellToolName,
  matchesAnyGlob,
  sha256Hex,
} from './utils.js'
export type {
  AgentLike,
  AgentOptionsLike,
  BunnyGuardService,
  Config as GuardConfig,
  ConfigInput,
  ContentBlock,
  Domain,
  DomainFacilityLike,
  DomainSpec,
  DomainTableSpec,
  FinishReasonLike,
  GuardContextLike,
  JsonArray,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  KvTable,
  LlmFailureLike,
  LoggerLike,
  MaybeVolatile,
  McpFingerprintRecord,
  McpRugPullMode,
  McpScanReport,
  McpToolFingerprint,
  McpTrustState,
  MessageSource,
  OutboundReceiptRecord,
  OutboundReceiptStatus,
  OutboundReconcileResolution,
  PostToolDecision,
  PreStepPayloadLike,
  PreToolDecision,
  RequestFinishAction,
  RequestFinishPayloadLike,
  ResolvedConfig,
  SeatPolicyDecision,
  SeatPolicyHook,
  SessionHeaderLike,
  SessionLike,
  SessionStoreLike,
  ToolDefinitionLike,
  ToolErrorInfo,
  ToolExecution,
  ToolExecutionFailure,
  ToolExecutionResult,
  ToolExecutionSuccess,
  ToolFailure,
  ToolFingerprintInput,
  ToolGuard,
  ToolGuardDenial,
  ToolOutputDefinitionLike,
  ToolRestriction,
  ToolRunContext,
  ToolSchemaLike,
  ToolsServiceLike,
  UserMessage,
} from './types.js'
