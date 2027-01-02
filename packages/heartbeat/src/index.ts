/**
 * `@dsh-bunny/heartbeat` — Always-On Silent-by-Default Proactive Attention
 * Monitor, 4-Check Interruption Gate, and Digest Engine for DeepSeek Harness.
 *
 * Core principles:
 * 1. **Silent-by-Default & Zero-LLM Diff**: collects deterministic concrete
 *    evidence from mounted Bunny services (`bunnyGuard`, `bunnyHive`,
 *    `bunnyState`) plus custom registered collectors, hashes the canonical
 *    snapshot, and returns `'silent'` with zero notifications or budget spent
 *    when all-clear or unchanged.
 * 2. **4-Check Interruption Gate (*Earn the Right to Interrupt*)**: only
 *    interrupts when all 4 checks pass (`hasConcreteEvidence`,
 *    `worthInterrupting`, `goodTiming`, `withinBudget`); otherwise queues
 *    deduplicated entries into the durable `digests` table.
 * 3. **Safe Lifecycle**: optional `.unref()`'d periodic timer (disabled by
 *    default with `intervalMs: 0`), durable `bunny_heartbeat_state` storage
 *    domain closed cleanly via `ctx.effect`, and Fiber-safe optional `settings`
 *    integration.
 *
 * @module @dsh-bunny/heartbeat
 */

import type { Context } from '@deepseek-ai/cordis'
import { collectAllEvidence } from './collectors.js'
import { ConfigSchema, DEFAULT_CONFIG, readConfig } from './config.js'
import {
  bunnyHeartbeatDomainSpec,
  HEARTBEAT_DOMAIN_NAME,
  heartbeatDigestEntrySchema,
  heartbeatGlobalStateSchema,
  INITIAL_HEARTBEAT_GLOBAL_STATE,
} from './domain.js'
import {
  canonicalJson,
  computeSnapshotHash,
  evaluateInterruptionGate,
  formatDigestSummary,
  formatInterruptAlert,
  isConcreteEvidenceItem,
  isWithinQuietHours,
  maxSeverityOf,
  ONE_HOUR_MS,
  parseQuietHours,
  pruneInterruptionTimestamps,
  resolveNowMs,
  severityRank,
  sha256Hex,
  sortDigestEntries,
  toDigestStorageKey,
} from './gate.js'
import {
  createHeartbeatCheckTool,
  createHeartbeatFlushDigestTool,
  createHeartbeatStatusTool,
} from './tools.js'
import type {
  BunnyHeartbeatService,
  ConfigInput,
  DisposableHandle,
  HeartbeatCheckCollector,
  HeartbeatCheckResult,
  HeartbeatContextLike,
  HeartbeatDigestEntry,
  HeartbeatEvidenceItem,
  HeartbeatFlushDigestResult,
  HeartbeatGlobalState,
  HeartbeatInterruptPayload,
  HeartbeatStatus,
  ImServiceLike,
  ResolvedConfig,
  RunHeartbeatCheckOptions,
  SessionsServiceLike,
  SettingsServiceLike,
} from './types.js'

/** Stable Cordis plugin identifier. */
export const name = 'bunny-heartbeat'

/** Required DSH services injected by Cordis before `apply()` executes. */
export const inject = ['storageDomain', 'tools'] as const

/** Schemastery plugin Config schema (all 6 fields carry `.volatile()`). */
export const Config = ConfigSchema

function disposeHandle(handle: DisposableHandle): void {
  if (!handle) return
  if (typeof handle === 'function') {
    handle()
    return
  }
  if (typeof handle === 'object' && typeof handle.dispose === 'function') {
    handle.dispose()
  }
}

/**
 * Activate `@dsh-bunny/heartbeat` on a Cordis Context.
 *
 * Opens the `bunny_heartbeat_state` storage domain, provides `ctx.bunnyHeartbeat`
 * via 2-argument `ctx.provide('bunnyHeartbeat', service)`, registers
 * `bunny_heartbeat_check`, `bunny_heartbeat_status`, and
 * `bunny_heartbeat_flush_digest` on `ctx.tools`, optionally wires Settings
 * auto-form via Fiber-safe `ctx.inject(['settings'], ...)`, and starts an
 * `.unref()`'d periodic check timer when `intervalMs > 0`.
 */
export async function apply(ctx: Context, config?: ConfigInput): Promise<void> {
  const runtimeCtx = ctx as unknown as HeartbeatContextLike
  let currentConfig: ConfigInput = config
  const getConfig = (): ResolvedConfig => readConfig(currentConfig)

  let disposed = false
  let closed = false
  runtimeCtx.effect(() => () => {
    disposed = true
  }, 'bunny-heartbeat:disposal-guard')

  const domain = await runtimeCtx.storageDomain.open(bunnyHeartbeatDomainSpec)
  if (disposed) {
    await domain.close()
    return
  }

  const globalHandle = domain.global
  const digestsTable = domain.table('digests')
  const customCollectors = new Map<string, HeartbeatCheckCollector>()

  let inMemoryLastCheckAt = (globalHandle.get() ?? INITIAL_HEARTBEAT_GLOBAL_STATE).lastCheckAt
  let lastInterruptState: HeartbeatInterruptPayload | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let activeTimerIntervalMs = 0
  let tickInFlight = false
  let opChain: Promise<void> = Promise.resolve()
  let service!: BunnyHeartbeatService

  const serializeOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = opChain.then(fn, fn)
    opChain = next.then(() => undefined, () => undefined)
    return next
  }

  const stopTimer = (): void => {
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
    activeTimerIntervalMs = 0
  }

  const resolveTickTargetOptions = (cfg: ResolvedConfig): RunHeartbeatCheckOptions => {
    let resolvedSessionId: string | undefined = cfg.targetSessionId || undefined
    if (!resolvedSessionId) {
      const sessions = runtimeCtx.get<SessionsServiceLike>('sessions')
      if (sessions && typeof sessions.list === 'function') {
        const active = sessions.list()
        const topLevel = active.find(s => (s.header?.delegationDepth ?? 0) === 0) ?? active[0]
        if (topLevel?.id) {
          resolvedSessionId = topLevel.id
        }
      }
    }
    const resolvedChatKey = cfg.targetChatKey || undefined
    return {
      ...(resolvedSessionId ? { sessionId: resolvedSessionId, targetSessionId: resolvedSessionId } : {}),
      ...(resolvedChatKey ? { targetChatKey: resolvedChatKey } : {}),
    }
  }

  const syncTimer = (): void => {
    const cfg = getConfig()
    const desiredIntervalMs = (!disposed && !closed && cfg.enabled && cfg.intervalMs > 0)
      ? cfg.intervalMs
      : 0
    if (desiredIntervalMs === activeTimerIntervalMs) {
      return
    }
    stopTimer()
    if (desiredIntervalMs <= 0) {
      return
    }
    activeTimerIntervalMs = desiredIntervalMs
    timer = setInterval(() => {
      if (disposed || closed) {
        stopTimer()
        return
      }
      syncTimer()
      if (timer === undefined || tickInFlight) return
      const liveCfg = getConfig()
      if (!liveCfg.enabled) return
      tickInFlight = true
      void service.runCheck(resolveTickTargetOptions(liveCfg))
        .catch((error) => {
          runtimeCtx.logger?.warn('bunny-heartbeat: background check failed: %s', String(error))
        })
        .finally(() => {
          tickInFlight = false
          syncTimer()
        })
    }, desiredIntervalMs)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }
  }

  const readGlobalState = (): HeartbeatGlobalState => {
    if (closed) return INITIAL_HEARTBEAT_GLOBAL_STATE
    return globalHandle.get() ?? INITIAL_HEARTBEAT_GLOBAL_STATE
  }

  const listDigests = (): HeartbeatDigestEntry[] => {
    if (closed) return []
    const entries: HeartbeatDigestEntry[] = []
    for (const [, entry] of digestsTable.entries()) {
      entries.push(entry)
    }
    return sortDigestEntries(entries)
  }

  const getStatus = (now?: number | Date): HeartbeatStatus => {
    syncTimer()
    const cfg = getConfig()
    const nowMs = resolveNowMs(now)
    const state = readGlobalState()
    const lastCheckAt = closed ? 0 : Math.max(state.lastCheckAt, inMemoryLastCheckAt)
    const recent = pruneInterruptionTimestamps(state.interruptionTimestamps, nowMs)
    const budgetRemaining = Math.max(0, cfg.maxInterruptionsPerHour - recent.length)
    return {
      enabled: cfg.enabled,
      intervalMs: cfg.intervalMs,
      timerActive: timer !== undefined,
      lastCheckAt,
      lastSnapshotHash: state.lastSnapshotHash,
      maxInterruptionsPerHour: cfg.maxInterruptionsPerHour,
      interruptionsInLastHour: recent.length,
      budgetRemaining,
      quietHours: cfg.quietHours,
      inQuietHours: isWithinQuietHours(cfg.quietHours, nowMs, cfg.quietHoursTimezone),
      allowCriticalDuringQuietHours: cfg.allowCriticalDuringQuietHours,
      deliverToIm: cfg.deliverToIm,
      pendingDigestCount: closed ? 0 : digestsTable.size,
      registeredCheckCount: customCollectors.size,
    }
  }

  const shouldPersistSilentState = (
    prev: HeartbeatGlobalState,
    nextSnapshotHash: string,
    recentTimestamps: readonly number[],
  ): boolean => (
    prev.lastCheckAt === 0
    || prev.lastSnapshotHash !== nextSnapshotHash
    || recentTimestamps.length !== prev.interruptionTimestamps.length
  )

  const runCheckInternal = async (options?: RunHeartbeatCheckOptions): Promise<HeartbeatCheckResult> => {
    try {
      const cfg = getConfig()
      const nowMs = resolveNowMs(options?.now)
      const prev = readGlobalState()
      const recentTimestamps = pruneInterruptionTimestamps(prev.interruptionTimestamps, nowMs)
      const inQuietHours = isWithinQuietHours(cfg.quietHours, nowMs, cfg.quietHoursTimezone)
      const budgetRemaining = Math.max(0, cfg.maxInterruptionsPerHour - recentTimestamps.length)
      const effectiveSessionId = options?.sessionId ?? (cfg.targetSessionId || undefined)

      if (closed) {
        return {
          action: 'silent',
          reason: 'disposed',
          snapshotHash: prev.lastSnapshotHash,
          items: [],
          queuedItems: [],
          gateReasons: [],
          interrupted: false,
          imDelivered: false,
          queuedDigestCount: 0,
          budgetRemaining,
          inQuietHours,
          checkedAt: nowMs,
        }
      }

      if (!cfg.enabled) {
        return {
          action: 'silent',
          reason: 'disabled',
          snapshotHash: prev.lastSnapshotHash,
          items: [],
          queuedItems: [],
          gateReasons: [],
          interrupted: false,
          imDelivered: false,
          queuedDigestCount: digestsTable.size,
          budgetRemaining,
          inQuietHours,
          checkedAt: nowMs,
        }
      }

      const items = await collectAllEvidence(runtimeCtx, customCollectors, {
        now: nowMs,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
      })

      const snapshotHash = computeSnapshotHash(items)

      // Silent-by-Default rule #1: nothing requires attention.
      if (items.length === 0) {
        inMemoryLastCheckAt = nowMs
        if (shouldPersistSilentState(prev, snapshotHash, recentTimestamps)) {
          await globalHandle.set({
            lastSnapshotHash: snapshotHash,
            lastCheckAt: nowMs,
            interruptionTimestamps: recentTimestamps,
          })
        }
        return {
          action: 'silent',
          reason: 'all-clear',
          snapshotHash,
          items: [],
          queuedItems: [],
          gateReasons: [],
          interrupted: false,
          imDelivered: false,
          queuedDigestCount: digestsTable.size,
          budgetRemaining,
          inQuietHours,
          checkedAt: nowMs,
        }
      }

      // Silent-by-Default rule #2: exact same evidence snapshot as last check (and not forced).
      if (snapshotHash === prev.lastSnapshotHash && options?.force !== true) {
        inMemoryLastCheckAt = nowMs
        if (shouldPersistSilentState(prev, prev.lastSnapshotHash, recentTimestamps)) {
          await globalHandle.set({
            lastSnapshotHash: prev.lastSnapshotHash,
            lastCheckAt: nowMs,
            interruptionTimestamps: recentTimestamps,
          })
        }
        return {
          action: 'silent',
          reason: 'unchanged',
          snapshotHash,
          items: [],
          queuedItems: [],
          gateReasons: [],
          interrupted: false,
          imDelivered: false,
          queuedDigestCount: digestsTable.size,
          budgetRemaining,
          inQuietHours,
          checkedAt: nowMs,
        }
      }

      // Evaluate the 4-Check Interruption Gate (*Earn the Right to Interrupt*).
      const gate = evaluateInterruptionGate(items, cfg, recentTimestamps, nowMs)

      if (gate.passed) {
        inMemoryLastCheckAt = nowMs
        const nextTimestamps = [...recentTimestamps, nowMs]
        await globalHandle.set({
          lastSnapshotHash: snapshotHash,
          lastCheckAt: nowMs,
          interruptionTimestamps: nextTimestamps,
        })

      let imDelivered = false
      const targetSessionId = options?.targetSessionId ?? options?.sessionId ?? (cfg.targetSessionId || undefined)
      const targetChatKey = options?.targetChatKey ?? (cfg.targetChatKey || undefined) ?? targetSessionId
      if (cfg.deliverToIm && targetChatKey) {
        const im = runtimeCtx.get<ImServiceLike>('im')
        if (im && (typeof im.sendMarkdown === 'function' || typeof im.send === 'function')) {
          try {
            const alertText = formatInterruptAlert(items, nowMs)
            const sendOptions = {
              ...(targetSessionId ? { session: targetSessionId } : {}),
              operationId: `bunny-heartbeat:${snapshotHash.slice(0, 12)}:${nowMs}`,
            }
            const sendRes = typeof im.sendMarkdown === 'function'
              ? await im.sendMarkdown(targetChatKey, alertText, sendOptions)
              : await im.send!(targetChatKey, alertText, sendOptions)
            imDelivered = sendRes?.status === 'confirmed' || sendRes?.status === 'sent'
          } catch (error) {
            runtimeCtx.logger?.warn('bunny-heartbeat: IM alert delivery failed: %s', String(error))
          }
        }
      }

      const nextBudgetRemaining = Math.max(0, cfg.maxInterruptionsPerHour - nextTimestamps.length)
      const interruptPayload: HeartbeatInterruptPayload = {
        snapshotHash,
        items,
        maxSeverity: gate.maxSeverity,
        checkedAt: nowMs,
        budgetRemaining: nextBudgetRemaining,
        inQuietHours: gate.inQuietHours,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        imDelivered,
      }
      lastInterruptState = interruptPayload

      if (!cfg.deliverToIm) {
        try {
          runtimeCtx.emit?.('bunny-heartbeat/interrupt', interruptPayload)
        } catch (error) {
          runtimeCtx.logger?.warn('bunny-heartbeat: in-app interrupt emit failed: %s', String(error))
        }
      }

      return {
        action: 'interrupt',
        reason: 'gate_passed',
        snapshotHash,
        items,
        queuedItems: [],
        gateReasons: [],
        interrupted: true,
        imDelivered,
        queuedDigestCount: digestsTable.size,
        budgetRemaining: nextBudgetRemaining,
        inQuietHours: gate.inQuietHours,
        checkedAt: nowMs,
        gate,
      }
    }

    // Gate did not pass: enqueue items into durable digests table (deduped by path-safe storage key).
    const queuedItems: HeartbeatEvidenceItem[] = []
    for (const item of items) {
      const rawDigestKey = item.id.trim().length > 0
        ? item.id.trim()
        : `anon:${sha256Hex(canonicalJson({ category: item.category, source: item.source, summary: item.summary })).slice(0, 16)}`
      const storageKey = toDigestStorageKey(rawDigestKey)
      const existing = digestsTable.get(storageKey)
      const entry: HeartbeatDigestEntry = existing
        ? {
            ...existing,
            key: storageKey,
            id: existing.id.length > 0 ? existing.id : rawDigestKey,
            category: item.category,
            severity: item.severity,
            source: item.source,
            summary: item.summary.length > 0 ? item.summary : existing.summary,
            ...(item.details !== undefined
              ? { details: item.details }
              : existing.details !== undefined
                ? { details: existing.details }
                : {}),
            lastSeenAt: nowMs,
            occurrences: existing.occurrences + 1,
            gateReasons: [...gate.reasons],
          }
        : {
            key: storageKey,
            id: rawDigestKey,
            category: item.category,
            severity: item.severity,
            source: item.source,
            summary: item.summary.length > 0 ? item.summary : item.category,
            ...(item.details !== undefined ? { details: item.details } : {}),
            firstSeenAt: nowMs,
            lastSeenAt: nowMs,
            occurrences: 1,
            gateReasons: [...gate.reasons],
          }
      await digestsTable.put(storageKey, entry)
      queuedItems.push(item)
    }

    // Evict expired digest entries by TTL (if configured) and enforce maxDigestEntries cap.
    if (cfg.digestTtlMs > 0) {
      const expiredKeys: string[] = []
      for (const [storageKey, entry] of digestsTable.entries()) {
        if (nowMs - entry.lastSeenAt > cfg.digestTtlMs) {
          expiredKeys.push(storageKey)
        }
      }
      if (expiredKeys.length > 0) {
        await digestsTable.deleteMany(expiredKeys)
      }
    }

    if (cfg.maxDigestEntries > 0 && digestsTable.size > cfg.maxDigestEntries) {
      const allEntries: Array<{ readonly key: string; readonly entry: HeartbeatDigestEntry }> = []
      for (const [storageKey, entry] of digestsTable.entries()) {
        allEntries.push({ key: storageKey, entry })
      }
      // Evict oldest lastSeenAt first, breaking ties by lowest severity then key.
      allEntries.sort((a, b) => (
        a.entry.lastSeenAt - b.entry.lastSeenAt
        || severityRank(a.entry.severity) - severityRank(b.entry.severity)
        || a.key.localeCompare(b.key)
      ))
      const excessCount = digestsTable.size - cfg.maxDigestEntries
      const keysToEvict = allEntries.slice(0, excessCount).map(item => item.key)
      if (keysToEvict.length > 0) {
        await digestsTable.deleteMany(keysToEvict)
      }
    }

      inMemoryLastCheckAt = nowMs
      await globalHandle.set({
        lastSnapshotHash: snapshotHash,
        lastCheckAt: nowMs,
        interruptionTimestamps: recentTimestamps,
      })

      return {
        action: 'digest',
        reason: gate.reasons[0] ?? 'routed_to_digest',
        snapshotHash,
        items,
        queuedItems,
        gateReasons: [...gate.reasons],
        interrupted: false,
        imDelivered: false,
        queuedDigestCount: digestsTable.size,
        budgetRemaining: gate.budgetRemaining,
        inQuietHours: gate.inQuietHours,
        checkedAt: nowMs,
        gate,
      }
    } finally {
      syncTimer()
    }
  }

  const flushDigestInternal = async (
    options?: { readonly peek?: boolean },
  ): Promise<HeartbeatFlushDigestResult> => {
    if (closed) {
      return {
        flushedCount: 0,
        remainingCount: 0,
        summary: formatDigestSummary([]),
        items: [],
      }
    }
    const storageKeys: string[] = []
    const rawEntries: HeartbeatDigestEntry[] = []
    for (const [storageKey, entry] of digestsTable.entries()) {
      storageKeys.push(storageKey)
      rawEntries.push(entry)
    }
    const items = sortDigestEntries(rawEntries)
    const summary = formatDigestSummary(items)
    if (options?.peek === true) {
      return {
        flushedCount: 0,
        remainingCount: items.length,
        summary,
        items,
      }
    }
    if (storageKeys.length > 0) {
      await digestsTable.deleteMany(storageKeys)
    }
    return {
      flushedCount: items.length,
      remainingCount: digestsTable.size,
      summary,
      items,
    }
  }

  const registerCheck = (id: string, collector: HeartbeatCheckCollector): (() => void) => {
    if (closed) {
      return () => {}
    }
    const trimmed = id.trim()
    if (trimmed.length === 0) {
      throw new TypeError('bunny-heartbeat: registerCheck requires a non-empty collector id')
    }
    if (typeof collector !== 'function') {
      throw new TypeError(`bunny-heartbeat: registerCheck("${trimmed}") requires a collector function`)
    }
    customCollectors.set(trimmed, collector)
    return () => {
      if (customCollectors.get(trimmed) === collector) {
        customCollectors.delete(trimmed)
      }
    }
  }

  service = {
    runCheck(options?: RunHeartbeatCheckOptions): Promise<HeartbeatCheckResult> {
      return serializeOp(() => runCheckInternal(options))
    },
    getStatus,
    listDigests,
    flushDigest(options?: { readonly peek?: boolean }): Promise<HeartbeatFlushDigestResult> {
      return serializeOp(() => flushDigestInternal(options))
    },
    registerCheck,
    isTimerActive(): boolean {
      syncTimer()
      return timer !== undefined
    },
    syncTimer,
    getConfig,
    getLastInterrupt(): HeartbeatInterruptPayload | undefined {
      return lastInterruptState
    },
    get lastInterrupt(): HeartbeatInterruptPayload | undefined {
      return lastInterruptState
    },
  }

  // Cleanup domain, timer, and registered collectors on disposal.
  runtimeCtx.effect(() => () => {
    closed = true
    stopTimer()
    customCollectors.clear()
    return domain.close()
  }, 'bunny-heartbeat:lifecycle-cleanup')

  // Cordis 4.2: NEVER pass a 3rd boolean argument to ctx.provide().
  runtimeCtx.provide('bunnyHeartbeat', service)

  // Register DSH-compliant tools (`host: 'independent'`).
  const offCheckTool = runtimeCtx.tools.register(createHeartbeatCheckTool(service))
  const offStatusTool = runtimeCtx.tools.register(createHeartbeatStatusTool(service))
  const offFlushTool = runtimeCtx.tools.register(createHeartbeatFlushDigestTool(service))
  runtimeCtx.effect(() => () => {
    offFlushTool()
    offStatusTool()
    offCheckTool()
  }, 'bunny-heartbeat:tools')

  // Optional Settings integration (Fiber `{ dispose() }` safe `ctx.inject`).
  if (typeof runtimeCtx.inject === 'function') {
    const settingsFork = runtimeCtx.inject(['settings'], (settingsCtx: {
      settings?: SettingsServiceLike
      effect?: (cb: () => void | (() => void)) => () => void
    }) => {
      const configure = settingsCtx.settings?.configure
      if (typeof configure !== 'function') return
      const registerSettings = (): (() => void) | void => {
        try {
          return configure.call(settingsCtx.settings, { auto: true }, runtimeCtx.fiber)
        } catch {
          return undefined
        }
      }
      if (typeof settingsCtx.effect === 'function') {
        settingsCtx.effect(() => registerSettings())
        return
      }
      return registerSettings()
    })
    runtimeCtx.effect(() => () => disposeHandle(settingsFork), 'bunny-heartbeat:settings')
  }

  // Subscribe to live volatile config updates (`internal/update`, `loader/volatile-update`, and reactive handles).
  const CONFIG_KEYS = Object.keys(DEFAULT_CONFIG)
  const isHeartbeatConfigPayload = (value: unknown): value is ConfigInput => {
    if (value === null || typeof value !== 'object') return false
    const record = value as Record<string, unknown>
    if (typeof record.get === 'function') return true
    return CONFIG_KEYS.some(key => key in record)
  }

  const configWatchDisposers: Array<() => void> = []
  if (typeof runtimeCtx.on === 'function') {
    const offInternalUpdate = runtimeCtx.on('internal/update', (updatedConfig?: unknown) => {
      if (isHeartbeatConfigPayload(updatedConfig)) {
        currentConfig = updatedConfig
      }
      syncTimer()
    })
    if (typeof offInternalUpdate === 'function') {
      configWatchDisposers.push(offInternalUpdate)
    }
    const offVolatileUpdate = runtimeCtx.on('loader/volatile-update', () => {
      syncTimer()
    })
    if (typeof offVolatileUpdate === 'function') {
      configWatchDisposers.push(offVolatileUpdate)
    }
  }

  const subscribeIfReactive = (candidate: unknown): void => {
    if (candidate === null || typeof candidate !== 'object') return
    const sub = (candidate as { subscribe?: unknown }).subscribe
    if (typeof sub !== 'function') return
    try {
      const handle = sub.call(candidate, () => {
        syncTimer()
      })
      if (typeof handle === 'function') {
        configWatchDisposers.push(handle as () => void)
      } else if (handle && typeof (handle as { unsubscribe?: unknown }).unsubscribe === 'function') {
        configWatchDisposers.push(() => (handle as { unsubscribe(): void }).unsubscribe())
      } else if (handle && typeof (handle as { dispose?: unknown }).dispose === 'function') {
        configWatchDisposers.push(() => (handle as { dispose(): void }).dispose())
      }
    } catch {
      // Ignore non-standard subscribe signatures
    }
  }

  subscribeIfReactive(config)
  if (config !== null && typeof config === 'object') {
    const record = config as Record<string, unknown>
    subscribeIfReactive(record.intervalMs)
    subscribeIfReactive(record.enabled)
  }

  if (configWatchDisposers.length > 0) {
    runtimeCtx.effect(() => () => {
      while (configWatchDisposers.length > 0) {
        const off = configWatchDisposers.pop()
        off?.()
      }
    }, 'bunny-heartbeat:config-watchers')
  }

  // Start optional background `.unref()`'d periodic check timer when enabled and intervalMs > 0.
  syncTimer()
}

export { ConfigSchema, DEFAULT_CONFIG, readConfig, type RawConfig } from './config.js'
export {
  bunnyHeartbeatDomainSpec,
  HEARTBEAT_DOMAIN_NAME,
  heartbeatDigestEntrySchema,
  heartbeatGlobalStateSchema,
  INITIAL_HEARTBEAT_GLOBAL_STATE,
  type BunnyHeartbeatDomain,
} from './domain.js'
export {
  canonicalJson,
  computeSnapshotHash,
  evaluateInterruptionGate,
  formatDigestSummary,
  formatInterruptAlert,
  isConcreteEvidenceItem,
  isWithinQuietHours,
  maxSeverityOf,
  ONE_HOUR_MS,
  parseQuietHours,
  pruneInterruptionTimestamps,
  resolveNowMs,
  severityRank,
  sha256Hex,
  sortDigestEntries,
  toDigestStorageKey,
} from './gate.js'
export { collectAllEvidence } from './collectors.js'
export {
  createHeartbeatCheckTool,
  createHeartbeatFlushDigestTool,
  createHeartbeatStatusTool,
} from './tools.js'
export type {
  AgentLike,
  BunnyGuardLike,
  BunnyHeartbeatService,
  BunnyHiveLike,
  BunnyStateLike,
  Config as HeartbeatConfig,
  ConfigInput,
  ContentBlock,
  DisposableHandle,
  Domain,
  DomainFacilityLike,
  DomainGlobal,
  DomainGlobalHandleOf,
  DomainGlobalSpec,
  DomainSpec,
  DomainTableSpec,
  GuardMcpFingerprintLike,
  GuardOutboundReceiptLike,
  HeartbeatAction,
  HeartbeatCategory,
  HeartbeatCheckCollector,
  HeartbeatCheckContext,
  HeartbeatCheckResult,
  HeartbeatContextLike,
  HeartbeatDigestEntry,
  HeartbeatEvidenceItem,
  HeartbeatFlushDigestResult,
  HeartbeatGlobalState,
  HeartbeatInterruptPayload,
  HeartbeatSeverity,
  HeartbeatStatus,
  HiveApprovalTicketLike,
  ImServiceLike,
  InterruptionGateChecks,
  InterruptionGateResult,
  JsonArray,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  KvTable,
  LoggerLike,
  MaybeVolatile,
  QuietHoursWindow,
  ResolvedConfig,
  RunHeartbeatCheckOptions,
  SessionHeaderLike,
  SessionLike,
  SessionsServiceLike,
  SettingsServiceLike,
  StateQuarantinedMemoryLike,
  StateWorkLedgerLike,
  TableKeyOf,
  TableValueOf,
  TextBlock,
  ToolDefinitionLike,
  ToolExecution,
  ToolOutputDefinitionLike,
  ToolRunContext,
  ToolSchemaLike,
  ToolsServiceLike,
} from './types.js'
