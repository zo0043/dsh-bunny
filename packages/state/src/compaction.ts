/**
 * 0.6E Early Soft Compaction coordinator registered on `agent/pre-step` with
 * `{ prepend: true }` so it executes before DSH's `compaction-basic` (0.80).
 *
 * @module @dsh-bunny/state/compaction
 */

import type { BunnyStateController } from './service.js'
import type {
  DshCompactionService,
  DshContentBlock,
  DshPreStepDecision,
  DshPreStepPayload,
  DshRuntimeContext,
  DshSession,
  DshSessionEvent,
  DshTokenMeasurement,
  DshToolResultPrunerService,
  PressureSnapshot,
  ResolvedConfig,
} from './types.js'

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function resolveReservedCompletionTokens(
  payload: DshPreStepPayload,
  defaultMaxTokens: number | undefined,
): number {
  const headerMax = payload.agent.session.requestHeader?.()?.config?.maxTokens
  if (typeof headerMax === 'number' && Number.isFinite(headerMax) && headerMax >= 0) {
    return headerMax
  }
  const agentMax = payload.agent.options?.maxTokens
  if (typeof agentMax === 'number' && Number.isFinite(agentMax) && agentMax >= 0) {
    return agentMax
  }
  return finiteNonNegative(defaultMaxTokens)
}

function measureContentBlocks(
  blocks: readonly DshContentBlock[],
  pruner: DshToolResultPrunerService,
): number {
  if (typeof pruner.measureContent === 'function') {
    return pruner.measureContent(blocks)
  }
  let chars = 0
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      chars += block.text.length
    }
  }
  return chars
}

function extractToolResultContent(
  session: DshSession,
  event: DshSessionEvent,
): readonly DshContentBlock[] | undefined {
  const derived = session.deriveEventMessage?.(event)
  if (Array.isArray(derived?.content)) return derived.content
  const dataMsg = event.data as { message?: { content?: unknown } }
  if (Array.isArray(dataMsg?.message?.content)) {
    return dataMsg.message.content as readonly DshContentBlock[]
  }
  return undefined
}

/**
 * Estimate total Unicode-character savings that `pruner.pruneSession(session)`
 * would reclaim from current `tool/result` surface nodes without mutating the
 * session. Returns `null` when savings cannot be pre-estimated (e.g. minimal
 * mock pruner lacking `pruneContent` or empty synthetic surface).
 */
export function estimatePrunableSavings(
  session: DshSession,
  pruner: DshToolResultPrunerService,
): number | null {
  if (typeof pruner.pruneContent !== 'function' || typeof session.eventAt !== 'function') {
    return null
  }
  const nodes = session.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return null
  }

  let totalSavings = 0
  for (const seq of nodes) {
    const event = session.eventAt(seq)
    if (!event || event.type !== 'tool/result') continue
    const content = extractToolResultContent(session, event)
    if (!content || content.length === 0) continue
    let pruned: DshContentBlock[] | null
    try {
      pruned = pruner.pruneContent(content)
    } catch {
      return null
    }
    if (pruned === null) continue
    const charsBefore = measureContentBlocks(content, pruner)
    const charsAfter = measureContentBlocks(pruned, pruner)
    if (charsBefore > charsAfter) {
      totalSavings += charsBefore - charsAfter
    }
  }
  return totalSavings
}

function extractToolCallIdsFromEvent(
  session: DshSession,
  event: { readonly type: string; readonly data: Record<string, unknown> },
): string[] {
  const msg = session.deriveEventMessage?.(event as never)
  const content = Array.isArray(msg?.content)
    ? msg.content
    : Array.isArray((event.data as { message?: { content?: unknown } })?.message?.content)
      ? ((event.data as { message: { content: unknown[] } }).message.content)
      : []
  const ids: string[] = []
  for (const block of content) {
    if (block !== null && typeof block === 'object') {
      const b = block as { type?: unknown; id?: unknown }
      if (b.type === 'tool-call' && typeof b.id === 'string' && b.id.length > 0) {
        ids.push(b.id)
      }
    }
  }
  return ids
}

function extractToolResultCallId(
  session: DshSession,
  event: { readonly type: string; readonly data: Record<string, unknown> },
): string | undefined {
  const msg = session.deriveEventMessage?.(event as never)
  if (typeof msg?.toolCallId === 'string' && msg.toolCallId.length > 0) {
    return msg.toolCallId
  }
  const dataMsg = (event.data as { message?: { toolCallId?: unknown; source?: { callId?: unknown } }; callId?: unknown })
  if (typeof dataMsg.message?.toolCallId === 'string' && dataMsg.message.toolCallId.length > 0) {
    return dataMsg.message.toolCallId
  }
  if (typeof dataMsg.message?.source?.callId === 'string' && dataMsg.message.source.callId.length > 0) {
    return dataMsg.message.source.callId
  }
  if (typeof dataMsg.callId === 'string' && dataMsg.callId.length > 0) {
    return dataMsg.callId
  }
  return undefined
}

/**
 * Select an older balanced surface range `[start, end]` suitable for partial
 * `compactRegion` without splitting any assistant tool-call / tool-result pair
 * and while retaining recent dialogue.
 */
export function selectBalancedSoftRegion(
  session: DshSession,
  measurement: DshTokenMeasurement,
): { readonly start: number; readonly end: number } | null {
  const nodes = session.surface.nodes
  if (nodes.length < 3) return null

  const headEvent = session.eventAt(nodes[0]!)
  const firstIdx = headEvent?.type === 'system/message' ? 1 : 0
  // Keep at least the newest 2 surface nodes outside the soft summary span.
  const maxCandidateEndIdx = nodes.length - 3
  if (maxCandidateEndIdx < firstIdx) return null

  // Also aim to keep roughly 35% of surface tokens in the recent tail when node prices exist.
  const tokenBySeq = new Map<number, number>()
  let pricedTotal = 0
  for (const n of measurement.nodes) {
    tokenBySeq.set(n.seq, n.tokens)
    pricedTotal += n.tokens
  }
  const retainTokenBudget = pricedTotal > 0 ? Math.floor(pricedTotal * 0.35) : 0
  let tokenCapEndIdx = maxCandidateEndIdx
  if (retainTokenBudget > 0) {
    let retained = 0
    let idx = nodes.length - 1
    while (idx > firstIdx && retained < retainTokenBudget) {
      retained += tokenBySeq.get(nodes[idx]!) ?? 0
      idx -= 1
    }
    tokenCapEndIdx = Math.min(maxCandidateEndIdx, idx)
  }

  // Pre-scan all surface nodes for tool/result callIds so aborted or unclosed
  // tool-calls (which have no matching tool/result) never permanently disable
  // soft compaction for subsequent turns.
  const resolvedToolCallIds = new Set<string>()
  for (let i = firstIdx; i < nodes.length; i += 1) {
    const seq = nodes[i]!
    const event = session.eventAt(seq)
    if (event?.type === 'tool/result') {
      const callId = extractToolResultCallId(session, event)
      if (callId !== undefined) {
        resolvedToolCallIds.add(callId)
      }
    }
  }

  const openToolCalls = new Set<string>()
  let bestWithinCap = -1
  let firstBalancedFallback = -1

  for (let i = firstIdx; i <= maxCandidateEndIdx; i += 1) {
    const seq = nodes[i]!
    const event = session.eventAt(seq)
    if (!event) continue

    let isBalancedBoundary = false
    if (event.type === 'user/message') {
      openToolCalls.clear()
    } else if (event.type === 'assistant/message') {
      for (const id of extractToolCallIdsFromEvent(session, event)) {
        if (resolvedToolCallIds.has(id)) {
          openToolCalls.add(id)
        }
      }
      isBalancedBoundary = openToolCalls.size === 0
    } else if (event.type === 'tool/result') {
      const callId = extractToolResultCallId(session, event)
      if (callId !== undefined) {
        openToolCalls.delete(callId)
      }
      isBalancedBoundary = openToolCalls.size === 0
    }

    if (isBalancedBoundary) {
      if (i <= tokenCapEndIdx) {
        bestWithinCap = i
      } else if (firstBalancedFallback < 0) {
        firstBalancedFallback = i
      }
    }
  }

  const bestEndIdx = bestWithinCap >= firstIdx ? bestWithinCap : firstBalancedFallback
  if (bestEndIdx < firstIdx) return null
  return {
    start: nodes[firstIdx]!,
    end: nodes[bestEndIdx]!,
  }
}

/**
 * Register the `{ prepend: true }` `agent/pre-step` early soft-compaction hook.
 */
export function registerSoftCompactionHook(
  ctx: DshRuntimeContext,
  controller: BunnyStateController,
  getConfig: () => ResolvedConfig,
): () => void {
  return ctx.on(
    'agent/pre-step',
    async (
      payload: DshPreStepPayload,
      next: () => Promise<DshPreStepDecision>,
    ): Promise<DshPreStepDecision> => {
      const cfg = getConfig()
      if (!cfg.enabled || payload.signal?.aborted) {
        return next()
      }

      const { agent, step, turn, signal, modelSelection } = payload
      const session = agent.session
      const sessionId = session.id
      controller.observeSessionCwd(sessionId, session.header?.cwd)

      const provider = modelSelection?.provider ?? agent.model?.current()?.provider ?? agent.options?.provider
      const model = modelSelection?.model ?? agent.model?.current()?.model ?? agent.options?.model
      if (!provider || !model) {
        return next()
      }

      let modelInfo: Awaited<ReturnType<typeof ctx.llm.resolveModelInfo>>
      try {
        modelInfo = await ctx.llm.resolveModelInfo(provider, model, signal)
      } catch (error: unknown) {
        if (!signal?.aborted) {
          ctx.logger.warn(
            `bunny-state: resolveModelInfo(${provider}/${model}) failed; skipping early soft compaction: ${String(error)}`,
          )
        }
        return next()
      }

      const contextWindow = modelInfo?.context?.contextWindow
      if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
        return next()
      }

      let measurement: DshTokenMeasurement
      try {
        measurement = ctx.tokenMeter.measure(session)
      } catch (error: unknown) {
        ctx.logger.warn(`bunny-state: tokenMeter.measure failed; skipping early soft compaction: ${String(error)}`)
        return next()
      }

      const reservedTokens = resolveReservedCompletionTokens(payload, modelInfo?.defaultMaxTokens)
      const effectiveWindow = Math.max(1, contextWindow - reservedTokens)
      let ratio = measurement.totalTokens / effectiveWindow

      const prevPressure = controller.service.getPressure(sessionId)
      const prevPruneTurn = controller.getLastPruneTurn(sessionId)
      const prevPruneStep = prevPressure?.softPrunedAtStep

      let nextPressure: PressureSnapshot = {
        totalTokens: measurement.totalTokens,
        contextWindow,
        effectiveWindow,
        ratio,
        ...(prevPruneStep === undefined ? {} : { softPrunedAtStep: prevPruneStep }),
      }
      controller.setPressure(sessionId, nextPressure)

      if (ratio < cfg.softCompactRatio) {
        return next()
      }

      const sameTurn = prevPruneTurn === undefined || prevPruneTurn === turn
      const inCooldown = prevPruneStep !== undefined
        && sameTurn
        && step >= prevPruneStep
        && (step - prevPruneStep) < cfg.softCooldownSteps
      if (inCooldown) {
        return next()
      }

      // Cross-turn zero-savings backoff: if a previous prune removed 0 chars,
      // wait until new surface nodes arrive before retrying pruneSession.
      const currentSurfaceLength = Array.isArray(session.surface?.nodes) ? session.surface.nodes.length : 0
      const zeroSavingsLength = controller.getZeroSavingsSurfaceLength(sessionId)
      let inZeroSavingsBackoff = false
      if (zeroSavingsLength !== undefined) {
        if (currentSurfaceLength < zeroSavingsLength) {
          controller.setZeroSavingsSurfaceLength(sessionId, currentSurfaceLength)
          inZeroSavingsBackoff = true
        } else if (currentSurfaceLength <= zeroSavingsLength) {
          inZeroSavingsBackoff = true
        } else {
          controller.clearZeroSavingsSurfaceLength(sessionId)
        }
      }

      const pruner = ctx.get<DshToolResultPrunerService>('toolResultPruner')
      let shouldRunPruner = false
      if (pruner !== undefined && typeof pruner.pruneSession === 'function' && !inZeroSavingsBackoff) {
        const estimatedSavings = cfg.minPruneSavingsChars > 0
          ? estimatePrunableSavings(session, pruner)
          : null
        if (estimatedSavings !== null && estimatedSavings < cfg.minPruneSavingsChars) {
          ctx.logger.debug(
            `bunny-state: skipping 0.6E soft prune for session ${sessionId} (estimatedSavings=${estimatedSavings} < minPruneSavingsChars=${cfg.minPruneSavingsChars})`,
          )
        } else {
          shouldRunPruner = true
        }
      }

      let snapshotDone = false
      const ensureSnapshot = async (): Promise<void> => {
        if (snapshotDone) return
        snapshotDone = true
        try {
          await controller.snapshotLedger(sessionId)
        } catch (error: unknown) {
          ctx.logger.warn(`bunny-state: ledger pre-compaction snapshot failed: ${String(error)}`)
        }
      }

      // 1 & 2. Snapshot Work Ledger and run zero-LLM model-free tool-result pruning.
      let softCompactionAttempted = false
      if (shouldRunPruner && pruner !== undefined) {
        await ensureSnapshot()
        if (signal?.aborted) {
          return next()
        }
        softCompactionAttempted = true
        try {
          const pruneResult = pruner.pruneSession(session)
          if (pruneResult.charsRemoved === 0) {
            const postSurfaceLength = Array.isArray(session.surface?.nodes) ? session.surface.nodes.length : 0
            controller.setZeroSavingsSurfaceLength(sessionId, postSurfaceLength)
          } else if (pruneResult.charsRemoved > 0) {
            controller.clearZeroSavingsSurfaceLength(sessionId)
          }
          ctx.logger.debug(
            `bunny-state: 0.6E soft prune ran for session ${sessionId} (ratio=${ratio.toFixed(3)}, pruned=${pruneResult.pruned.length}, charsRemoved=${pruneResult.charsRemoved})`,
          )
        } catch (error: unknown) {
          ctx.logger.warn(`bunny-state: toolResultPruner.pruneSession failed; continuing turn: ${String(error)}`)
        }
        try {
          measurement = ctx.tokenMeter.measure(session)
          ratio = measurement.totalTokens / effectiveWindow
        } catch (error: unknown) {
          ctx.logger.warn(`bunny-state: tokenMeter re-measure after prune failed: ${String(error)}`)
        }
      }

      // 3. Optional balanced partial region compaction if pruning alone was insufficient.
      if (cfg.softSummarizeIfPruneInsufficient && ratio >= cfg.softCompactRatio && !signal?.aborted) {
        const compaction = ctx.get<DshCompactionService>('compaction')
        if (compaction !== undefined && typeof compaction.compactRegion === 'function') {
          const region = selectBalancedSoftRegion(session, measurement)
          if (region !== null) {
            await ensureSnapshot()
            if (signal?.aborted) {
              return next()
            }
            softCompactionAttempted = true
            try {
              await compaction.compactRegion(region.start, region.end, agent, signal)
              measurement = ctx.tokenMeter.measure(session)
              ratio = measurement.totalTokens / effectiveWindow
            } catch (error: unknown) {
              if (!signal?.aborted) {
                ctx.logger.warn(
                  `bunny-state: soft compactRegion(${region.start}..${region.end}) failed; continuing turn: ${String(error)}`,
                )
              }
            }
          }
        }
      }

      if (softCompactionAttempted) {
        controller.setLastPruneTurn(sessionId, turn)
        nextPressure = {
          totalTokens: measurement.totalTokens,
          contextWindow,
          effectiveWindow,
          ratio,
          softPrunedAtStep: step,
        }
      } else {
        nextPressure = {
          totalTokens: measurement.totalTokens,
          contextWindow,
          effectiveWindow,
          ratio,
          ...(prevPruneStep === undefined ? {} : { softPrunedAtStep: prevPruneStep }),
        }
      }
      controller.setPressure(sessionId, nextPressure)

      return next()
    },
    { prepend: true },
  )
}
