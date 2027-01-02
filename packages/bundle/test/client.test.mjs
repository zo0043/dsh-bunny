import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { Context as CordisContext } from '@deepseek-ai/cordis'

/**
 * Minimal stateful React test harness supporting createElement, useState,
 * useEffect, useCallback, and useRef so we can render client components and
 * invoke button handlers without external test dependencies.
 */
function createReactHarness() {
  const states = []
  const refs = []
  const effects = []
  let stateIdx = 0
  let refIdx = 0

  const react = {
    createElement(tag, props, ...children) {
      return { tag, props: props || {}, children: children.flat(Infinity) }
    },
    useState(initial) {
      const idx = stateIdx++
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next
      }
      return [states[idx], setState]
    },
    useEffect(effect) {
      effects.push(effect)
    },
    useCallback(fn) {
      return fn
    },
    useRef(initial) {
      const idx = refIdx++
      if (!(idx in refs)) {
        refs[idx] = { current: initial }
      }
      return refs[idx]
    },
  }

  return {
    react,
    reset() {
      states.length = 0
      refs.length = 0
      effects.length = 0
      stateIdx = 0
      refIdx = 0
    },
    render(Component, props) {
      stateIdx = 0
      refIdx = 0
      return Component(props)
    },
    flushEffects() {
      const pending = effects.splice(0)
      const cleanups = []
      for (const fn of pending) {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      }
      return cleanups
    },
  }
}

function loadClientModule(reactOverride) {
  const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  let registration
  const fakeWindow = {
    __ModuleLoader__: {
      load(value) {
        registration = value
      },
    },
  }
  const runner = vm.runInThisContext(`(function (window) {\n${source}\n})`, {
    filename: 'packages/bundle/client/client.js',
  })
  runner(fakeWindow)
  assert.ok(registration, 'client.js must call window.__ModuleLoader__.load(...)')

  const harness = createReactHarness()
  const react = reactOverride || harness.react
  const requiredIds = []
  const mod = registration.factory((id) => {
    requiredIds.push(id)
    if (id === 'react') return react
    throw new Error(`unexpected require: ${id}`)
  })

  return { registration, mod, requiredIds, harness }
}

function collectText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join(' ')
  if (typeof node === 'object') {
    return collectText(node.children)
  }
  return ''
}

function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.children) findNodes(node.children, predicate, out)
  return out
}

/**
 * Simulated browser Cordis host for DSH 0.3, DSH 0.4, and DSH 0.4 P19.
 */
function createClientHost({ mode = '0.4', handleKind = 'function', executeImpl } = {}) {
  const registrations = []
  const calls = []
  const injectedDeps = []
  const effectDisposers = []
  const registeredLocales = []
  let slotDisposeCount = 0

  const supports = (dep) => {
    if (dep === 'slots' || dep === 'locale' || dep === 'remote') return true
    if (mode === '0.3') return dep === 'remote.commands'
    if (mode === '0.4') return dep === 'remote:commands'
    if (mode === '0.4-p19') return dep === 'remote:commands' || dep === 'remote.commands'
    return false
  }

  const defaultExecute = async (...args) => {
    calls.push(args)
    return { ok: true, value: { result: { kind: 'success', text: 'ok' } } }
  }

  const makeScope = () => {
    const scopeDisposers = []
    const scope = {
      locale: {
        bind: (ns) => (key) => `${ns}.${key}`,
        register: (ns, dicts) => {
          registeredLocales.push({ ns, dicts })
          return () => {}
        },
      },
      remote: {
        commands: {
          async execute(...args) {
            if (executeImpl) {
              calls.push(args)
              return executeImpl(...args)
            }
            return defaultExecute(...args)
          },
        },
      },
      slots: {
        inject: (_key, callback) => {
          const remove = callback()
          if (handleKind === 'fiber') {
            return {
              dispose() {
                slotDisposeCount += 1
                remove()
              },
            }
          }
          return () => {
            slotDisposeCount += 1
            remove()
          }
        },
        register: (options, render) => {
          const entry = { ...options, render }
          registrations.push(entry)
          return () => {
            const idx = registrations.indexOf(entry)
            if (idx >= 0) registrations.splice(idx, 1)
          }
        },
      },
      effect: (callback) => {
        const disposer = callback()
        if (typeof disposer === 'function') {
          scopeDisposers.push(disposer)
          effectDisposers.push(disposer)
        }
        return disposer
      },
      inject: (deps, callback) => {
        injectedDeps.push(deps)
        if (Array.isArray(deps) && deps.every(supports)) {
          const child = makeScope()
          callback(child)
          return {
            dispose() {
              for (const fn of child._disposers.splice(0)) fn()
            },
          }
        }
        return { dispose() {} }
      },
      _disposers: scopeDisposers,
    }
    return scope
  }

  return {
    registrations,
    calls,
    injectedDeps,
    registeredLocales,
    makeScope,
    get slotDisposeCount() {
      return slotDisposeCount
    },
    disposeAll() {
      for (const fn of effectDisposers.splice(0)) fn()
    },
  }
}

function makePopulatedSnapshot() {
  return {
    version: 1,
    sessionId: 'sess-alpha',
    generatedAt: 1767000000000,
    plugins: {
      state: true,
      guard: true,
      steward: true,
      verifier: true,
      hive: true,
      heartbeat: true,
    },
    ledger: {
      hasLedger: true,
      goal: 'Ship custom Bunny Dashboard UI for DSH 0.3 and 0.4',
      planSteps: [
        { id: 's1', title: 'Implement Host bridge', status: 'done', required: true },
        { id: 's2', title: 'Implement Client bundle', status: 'in_progress', required: true },
        { id: 's3', title: 'Run E2E verification', status: 'pending', required: true },
      ],
      completed: ['Implement Host bridge'],
      blockers: ['Waiting for MCP tool review'],
      evidenceCount: 2,
      evidencePaths: ['packages/bundle/client/client.js', 'packages/bundle/test/client.test.mjs'],
      verificationStatus: 'passed',
      mutationRevision: 4,
      verifiedAtRevision: 4,
      isVerificationCurrent: true,
      offloadedArtifactCount: 2,
      updatedAt: 1767000000000,
    },
    memory: {
      activeCounts: { facts: 5, episodes: 12, procedures: 3, total: 20 },
      quarantinedCount: 1,
      quarantined: [
        {
          id: 'mem-q-1',
          kind: 'episode',
          scope: 'project',
          summaryText: 'User prefers dark mode and strict verification.',
          taintSources: ['web_fetch'],
          updatedAt: 1766999000000,
        },
      ],
    },
    guard: {
      taint: {
        hasUntrustedInput: true,
        hasPrivateData: true,
        isLethalTrifectaActive: true,
        taintSources: ['web_fetch:example.com', 'read:.env'],
        privateSources: ['read:.env'],
        untrustedSources: ['web_fetch:example.com'],
        lastUpdatedAt: 1767000000000,
      },
      mcpTrust: {
        totalTracked: 6,
        pinnedCount: 4,
        approvedCount: 0,
        changedCount: 1,
        suspectCount: 1,
        changedTools: [
          {
            toolName: 'mcp_github_issue',
            trustState: 'changed',
            changedFields: ['description'],
            poisoningIndicators: [],
            updatedAt: 1767000000000,
          },
        ],
        suspectTools: [
          {
            toolName: 'mcp_mail_send',
            trustState: 'suspect',
            changedFields: ['parameters'],
            poisoningIndicators: ['hidden_instruction'],
            updatedAt: 1767000000000,
          },
        ],
      },
      outbound: {
        totalCount: 2,
        pendingCount: 1,
        unknownCount: 1,
        committedCount: 0,
        failedCount: 0,
        needsReconcile: [
          {
            key: 'op-webhook-42',
            sessionId: 'sess-alpha',
            toolName: 'webhook_notify',
            status: 'unknown',
            errorCode: 'ETIMEDOUT',
            errorMessage: 'Timed out waiting for 200 OK',
            updatedAt: 1767000000000,
          },
        ],
      },
    },
    steward: {
      alwaysOn: true,
      inboxPolicy: 'guarded',
      outboxDefaultLevel: 'L1',
      enableSessionAllowlist: true,
      strictLocked: false,
      sessionApprovedTools: ['read', 'grep'],
    },
    hive: {
      totalRooms: 2,
      activeRooms: 1,
      pendingApprovalsCount: 1,
      pendingApprovalsList: [
        {
          ticketId: 'ticket-hive-1',
          roomId: 'room-1',
          roomName: 'Release Audit',
          seatId: 'seat-a',
          toolName: 'http_post',
          reason: 'Publish release report to webhook',
          requestedAt: 1767000000000,
        },
      ],
      rooms: [
        {
          roomId: 'room-1',
          roomName: 'Release Audit',
          leadSessionId: 'sess-alpha',
          mode: 'think-independently',
          active: true,
          seatCount: 2,
          runningSeats: 2,
          pendingApprovalCount: 1,
          seats: [
            {
              seatId: 'seat-a',
              childSessionId: 'child-1',
              subagentName: 'architect',
              status: 'running',
              provider: 'deepseek',
              model: 'deepseek-reasoner',
              tainted: false,
            },
            {
              seatId: 'seat-b',
              childSessionId: 'child-2',
              subagentName: 'reviewer',
              status: 'running',
              model: 'deepseek-chat',
              tainted: false,
            },
          ],
          updatedAt: 1767000000000,
        },
      ],
    },
    heartbeat: {
      enabled: true,
      quietHours: '23:00-08:00',
      quietHoursActive: true,
      budgetRemaining: 2,
      maxInterruptionsPerHour: 3,
      interruptionsInLastHour: 1,
      lastCheckAt: 1767000000000,
      pendingDigestCount: 1,
      pendingDigests: [
        {
          key: 'outbound:op-webhook-42',
          id: 'dig-1',
          category: 'outbound',
          severity: 'high',
          source: 'bunny-guard',
          summary: '1 outbound webhook receipt needs reconciliation',
          occurrences: 2,
          firstSeenAt: 1766999000000,
          lastSeenAt: 1767000000000,
        },
      ],
    },
  }
}

test('1. Module exports, require boundary, bilingual zh/en completeness, and pure helpers', () => {
  const { registration, mod, requiredIds } = loadClientModule()

  assert.equal(registration.id, '@dsh-bunny/bundle')
  assert.deepEqual(requiredIds, ['react'])
  assert.deepEqual(mod.inject, ['slots', 'locale'])
  assert.equal(mod.NS, 'bunny-dashboard')
  assert.equal(typeof mod.apply, 'function')
  assert.equal(typeof mod.SessionDashboard, 'function')
  assert.equal(typeof mod.BundleOverviewCard, 'function')
  assert.equal(typeof mod.BunnyActivityIcon, 'function')
  assert.equal(typeof mod.parseDashboardSnapshot, 'function')
  assert.equal(typeof mod.buildCommandLine, 'function')
  assert.equal(typeof mod.deriveSessionIslandItems, 'function')

  // Bilingual dictionary completeness: every key in zh exists in en and vice versa
  const zhKeys = Object.keys(mod.locales.zh).sort()
  const enKeys = Object.keys(mod.locales.en).sort()
  assert.deepEqual(zhKeys, enKeys, 'zh and en locale dictionaries must have identical key sets')
  assert.ok(zhKeys.length >= 55, 'expected rich bilingual locale dictionary covering Wave 2 controls & island')
  for (const key of zhKeys) {
    assert.equal(typeof mod.locales.zh[key], 'string')
    assert.ok(mod.locales.zh[key].trim().length > 0, `zh.${key} must be non-empty`)
    assert.equal(typeof mod.locales.en[key], 'string')
    assert.ok(mod.locales.en[key].trim().length > 0, `en.${key} must be non-empty`)
  }

  // buildCommandLine helper across all 7 operator slash commands
  assert.equal(mod.buildCommandLine('status'), '/bunny-status --json')
  assert.equal(mod.buildCommandLine('status', { json: false }), '/bunny-status')
  assert.equal(mod.buildCommandLine('approve-mcp', { toolName: 'mcp_foo' }), '/bunny-approve-mcp mcp_foo')
  assert.equal(mod.buildCommandLine('approve-mcp', { toolName: 'mcp_foo', note: 'verified hash' }), '/bunny-approve-mcp mcp_foo verified hash')
  assert.equal(mod.buildCommandLine('approve-memory', { memoryId: 'mem-1' }), '/bunny-approve-memory mem-1')
  assert.equal(mod.buildCommandLine('approve-memory', { memoryId: 'mem-1', decision: 'approve' }), '/bunny-approve-memory mem-1 approve')
  assert.equal(mod.buildCommandLine('approve-memory', { memoryId: 'mem-1', decision: 'reject' }), '/bunny-approve-memory mem-1 reject')
  assert.equal(mod.buildCommandLine('reconcile', { opKey: 'op-1', resolution: 'committed' }), '/bunny-reconcile op-1 committed')
  assert.equal(mod.buildCommandLine('reconcile', { opKey: 'op-1', resolution: 'failed' }), '/bunny-reconcile op-1 failed')
  assert.equal(mod.buildCommandLine('reconcile', { opKey: 'op-1', resolution: 'reset', note: 'retry' }), '/bunny-reconcile op-1 reset retry')
  assert.equal(mod.buildCommandLine('heartbeat-check'), '/bunny-heartbeat check --json')
  assert.equal(mod.buildCommandLine('heartbeat-flush'), '/bunny-heartbeat flush --json')
  assert.equal(mod.buildCommandLine('approve-seat', { ticketId: 't-1' }), '/bunny-approve-seat t-1')
  assert.equal(mod.buildCommandLine('approve-seat', { ticketId: 't-1', decision: 'approve' }), '/bunny-approve-seat t-1 approve')
  assert.equal(mod.buildCommandLine('approve-seat', { ticketId: 't-1', decision: 'reject', reason: 'unsafe url' }), '/bunny-approve-seat t-1 reject unsafe url')
  assert.equal(mod.buildCommandLine('approve-seat', { ticketId: 't-1', reason: 'checked' }), '/bunny-approve-seat t-1 approve checked')
  assert.equal(mod.buildCommandLine('memory-prune'), '/bunny-memory-prune')
  assert.equal(mod.buildCommandLine('memory-prune', { dryRun: true }), '/bunny-memory-prune --dry-run')
  assert.equal(mod.buildCommandLine('memory-prune', { dryRun: true, scope: 'repo:abc123', json: true }), '/bunny-memory-prune --dry-run --scope repo:abc123 --json')
  assert.throws(() => mod.buildCommandLine('approve-mcp', { toolName: '  ' }), /toolName is required/)
  assert.throws(() => mod.buildCommandLine('approve-memory', {}), /memoryId is required/)
  assert.throws(() => mod.buildCommandLine('approve-memory', { memoryId: 'm1', decision: 'bogus' }), /invalid memory decision/)
  assert.throws(() => mod.buildCommandLine('reconcile', { opKey: 'op-1', resolution: 'invalid' }), /invalid reconcile resolution/)
  assert.throws(() => mod.buildCommandLine('approve-seat', {}), /ticketId is required/)
  assert.throws(() => mod.buildCommandLine('approve-seat', { ticketId: 't1', decision: 'maybe' }), /invalid seat approval decision/)
  assert.throws(() => mod.buildCommandLine('memory-prune', { scope: 'bad scope' }), /invalid scope/)
  assert.throws(() => mod.buildCommandLine('unknown-cmd'), /unknown bunny dashboard command/)

  // parseDashboardSnapshot helper (using exact dashboard.ts snapshot shape)
  const validJson = JSON.stringify(makePopulatedSnapshot())
  const parsed = mod.parseDashboardSnapshot(validJson)
  assert.ok(parsed)
  assert.equal(parsed.version, 1)
  assert.equal(parsed.sessionId, 'sess-alpha')
  assert.equal(parsed.ledger.evidenceCount, 2)
  assert.equal(parsed.ledger.verifiedAtRevision, 4)
  assert.equal(parsed.memory.facts, 5)
  assert.equal(parsed.memory.quarantinedCount, 1)
  assert.equal(parsed.guard.taint.isLethalTrifectaActive, true)
  assert.equal(parsed.guard.mcp.pinnedCount, 4)
  assert.equal(parsed.guard.mcp.changedTools[0].toolName, 'mcp_github_issue')
  assert.equal(parsed.guard.outbound.needsReconcile[0].opKey, 'op-webhook-42')
  assert.equal(parsed.hive.activeCount, 1)
  assert.equal(parsed.hive.totalCount, 2)
  assert.equal(parsed.hive.pendingApprovals, 1)
  assert.equal(parsed.hive.pendingApprovalsList.length, 1)
  assert.equal(parsed.hive.pendingApprovalsList[0].ticketId, 'ticket-hive-1')
  assert.equal(parsed.hive.pendingApprovalsList[0].toolName, 'http_post')
  assert.equal(parsed.hive.rooms[0].name, 'Release Audit')
  assert.equal(parsed.hive.rooms[0].seats[0].role, 'architect')
  assert.equal(parsed.hive.rooms[0].seats[0].model, 'deepseek/deepseek-reasoner')
  assert.equal(parsed.heartbeat.pendingDigests.length, 1)

  // Pure deriveSessionIslandItems helper
  const enT = (key) => mod.locales.en[key] || key
  const islandItems = mod.deriveSessionIslandItems(parsed, enT)
  assert.deepEqual(
    islandItems.map((it) => ({ id: it.id, status: it.status })),
    [
      { id: 'mcp:mcp_github_issue', status: 'attention' },
      { id: 'mcp:mcp_mail_send', status: 'attention' },
      { id: 'rcpt:op-webhook-42', status: 'attention' },
      { id: 'mem:mem-q-1', status: 'attention' },
      { id: 'hive-ticket:ticket-hive-1', status: 'attention' },
      { id: 'hive-room:room-1', status: 'running' },
    ],
  )
  assert.deepEqual(mod.deriveSessionIslandItems(null, enT), [])

  assert.equal(mod.parseDashboardSnapshot('not json'), null)
  assert.equal(mod.parseDashboardSnapshot(''), null)
  assert.equal(mod.parseDashboardSnapshot('{}'), null)
  assert.equal(mod.parseDashboardSnapshot('[]'), null)
  assert.equal(mod.parseDashboardSnapshot(null), null)
})

test('2. plugins.bundle.config registration and BundleOverviewCard rendering (summary & page with all 7 commands)', () => {
  const { mod, harness } = loadClientModule()
  const host = createClientHost({ mode: '0.4' })
  mod.apply(host.makeScope())

  assert.equal(host.registeredLocales.length, 1)
  assert.equal(host.registeredLocales[0].ns, 'bunny-dashboard')

  const bundleSlot = host.registrations.find((row) => row.name === 'plugins.bundle.config')
  assert.ok(bundleSlot, 'plugins.bundle.config slot must be registered')
  assert.equal(bundleSlot.key, '@dsh-bunny/bundle')
  assert.equal(bundleSlot.label(), 'bunny-dashboard.bundleTitle')

  const injected = bundleSlot.inject()
  const enT = (key) => mod.locales.en[key] || key

  // Summary view: compact single-line span
  const summaryTree = harness.render(bundleSlot.render, { ...injected, t: enT, view: 'summary' })
  assert.equal(summaryTree.tag, 'span')
  assert.match(collectText(summaryTree), /6 core plugins/)

  // Page view: 6 core plugins + bunny-dashboard, compat badge, all 7 commands, how-to-open
  const pageTree = harness.render(bundleSlot.render, { ...injected, t: enT, view: 'page' })
  const text = collectText(pageTree)
  assert.match(text, /DSH 0\.3 \+ 0\.4 Compatible/)
  for (const id of ['bunny-state', 'bunny-guard', 'bunny-steward', 'bunny-verifier', 'bunny-hive', 'bunny-heartbeat', 'bunny-dashboard']) {
    assert.ok(text.includes(id), `BundleOverviewCard must list ${id}`)
  }
  for (const cmd of [
    '/bunny-status',
    '/bunny-approve-mcp',
    '/bunny-approve-memory',
    '/bunny-reconcile',
    '/bunny-heartbeat',
    '/bunny-approve-seat',
    '/bunny-memory-prune',
  ]) {
    assert.ok(text.includes(cmd), `BundleOverviewCard must document ${cmd}`)
  }
  assert.match(text, /Session Panel/)
})

test('3a. conversation.session.panel.section registers once across DSH 0.3, DSH 0.4, and DSH 0.4 P19 (function & fiber disposers)', () => {
  for (const mode of ['0.3', '0.4', '0.4-p19']) {
    for (const handleKind of ['function', 'fiber']) {
      const { mod } = loadClientModule()
      const host = createClientHost({ mode, handleKind })

      let remoteCallbacks = 0
      const rootScope = host.makeScope()
      const wrapScope = (scope) => {
        const origInject = scope.inject
        scope.inject = (deps, callback) => origInject(deps, (child) => {
          if (Array.isArray(deps) && (deps.includes('remote:commands') || deps.includes('remote.commands'))) {
            remoteCallbacks += 1
          }
          return callback(wrapScope(child))
        })
        return scope
      }
      wrapScope(rootScope)

      mod.apply(rootScope)

      const expectedCallbacks = mode === '0.4-p19' ? 2 : 1
      assert.equal(remoteCallbacks, expectedCallbacks, `mode=${mode} handleKind=${handleKind}`)

      const sections = host.registrations.filter((row) => row.name === 'conversation.session.panel.section')
      assert.equal(sections.length, 1, `bunny-dashboard must register exactly once in mode=${mode} (${handleKind})`)
      assert.equal(sections[0].id, 'bunny-dashboard')
      assert.equal(sections[0].order, 150)
      assert.equal(sections[0].label(), 'bunny-dashboard.panelTitle')

      // Dispose cleans up the slot handle exactly once (idempotent)
      host.disposeAll()
      assert.equal(host.slotDisposeCount, 1, `expected single slot disposal in mode=${mode} (${handleKind})`)
      assert.equal(host.registrations.filter((row) => row.id === 'bunny-dashboard').length, 0)

      host.disposeAll()
      assert.equal(host.slotDisposeCount, 1)
    }
  }
})

test('3b. Real @deepseek-ai/cordis P19 normalizing runtime: 1 slot on mount, 0 after dispose, 1 after remount', async () => {
  const { mod } = loadClientModule()
  const ctx = new CordisContext()

  // Apply DSH 0.4 P19 service-name normalization ('.' -> ':') on real Cordis RegistryService
  const origRegistryInject = ctx.registry.inject
  let p19RemoteCallbackCount = 0
  ctx.registry.inject = function p19Inject(deps, callback) {
    const normalized = Array.isArray(deps)
      ? deps.map((d) => (typeof d === 'string' ? d.replace(/\./g, ':') : d))
      : deps
    const isRemoteCommands = Array.isArray(deps)
      && (deps.includes('remote:commands') || deps.includes('remote.commands'))
    return origRegistryInject.call(this, normalized, (childScope) => {
      if (isRemoteCommands) p19RemoteCallbackCount += 1
      return callback(childScope)
    })
  }

  const registeredSlots = []
  let slotInjectDisposeCount = 0
  ctx.provide('slots')
  ctx.provide('locale')
  ctx.provide('remote')
  ctx.provide('remote:commands')

  ctx.set('slots', {
    inject(_name, cb) {
      const unregister = cb()
      return {
        dispose() {
          slotInjectDisposeCount += 1
          unregister()
        },
      }
    },
    register(options, component) {
      const entry = { ...options, component }
      registeredSlots.push(entry)
      return () => {
        const idx = registeredSlots.indexOf(entry)
        if (idx >= 0) registeredSlots.splice(idx, 1)
      }
    },
  })
  ctx.set('locale', {
    bind: (ns) => (key) => `${ns}:${key}`,
    register: () => () => {},
  })
  ctx.set('remote', {
    commands: {
      execute: async () => ({ ok: true, value: { result: { kind: 'success', text: JSON.stringify(makePopulatedSnapshot()) } } }),
    },
  })
  ctx.set('remote:commands', true)

  const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

  // Mount plugin fiber
  const fiber1 = ctx.plugin({
    name: '@dsh-bunny/bundle-client',
    inject: mod.inject,
    apply: mod.apply,
  })
  await tick()

  assert.equal(p19RemoteCallbackCount, 2, 'real Cordis P19 runtime should fire both remote:commands and remote.commands callbacks')
  assert.equal(
    registeredSlots.filter((s) => s.name === 'conversation.session.panel.section' && s.id === 'bunny-dashboard').length,
    1,
    'bunny-dashboard slot must mount exactly once',
  )

  // Dispose plugin fiber -> 0 slots
  await fiber1.dispose()
  await tick()
  assert.equal(slotInjectDisposeCount, 1)
  assert.equal(
    registeredSlots.filter((s) => s.name === 'conversation.session.panel.section' && s.id === 'bunny-dashboard').length,
    0,
    'bunny-dashboard slot must be removed after dispose',
  )

  // Remount plugin fiber -> 1 slot again
  const fiber2 = ctx.plugin({
    name: '@dsh-bunny/bundle-client',
    inject: mod.inject,
    apply: mod.apply,
  })
  await tick()
  assert.equal(
    registeredSlots.filter((s) => s.name === 'conversation.session.panel.section' && s.id === 'bunny-dashboard').length,
    1,
    'bunny-dashboard slot must remount cleanly once',
  )

  await fiber2.dispose()
})

test('4. All 8 injected command actions execute exact slash commands and handle ok/error/malformed responses', async () => {
  const { mod } = loadClientModule()
  const snapshotJson = JSON.stringify(makePopulatedSnapshot())

  let nextResponse = { ok: true, value: { result: { kind: 'success', text: snapshotJson } } }
  const host = createClientHost({
    mode: '0.4',
    executeImpl: async () => nextResponse,
  })
  mod.apply(host.makeScope())

  const section = host.registrations.find((row) => row.id === 'bunny-dashboard')
  assert.ok(section)
  const actions = section.inject('sess-42')

  // 1) fetchStatus ok
  const statusOk = await actions.fetchStatus()
  assert.equal(statusOk.ok, true)
  assert.equal(statusOk.snapshot.sessionId, 'sess-alpha')
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-status --json', []])

  // 2) approveMcp
  nextResponse = { ok: true, value: { result: { kind: 'success', text: 'Approved mcp_github_issue' } } }
  const mcpRes = await actions.approveMcp('mcp_github_issue', 'reviewed')
  assert.equal(mcpRes.ok, true)
  assert.equal(mcpRes.text, 'Approved mcp_github_issue')
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-approve-mcp mcp_github_issue reviewed', []])

  // 3) approveMemory (default & reject)
  nextResponse = { ok: true, value: { result: { kind: 'success', text: 'Approved mem-q-1' } } }
  const memRes = await actions.approveMemory('mem-q-1')
  assert.equal(memRes.ok, true)
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-approve-memory mem-q-1', []])

  nextResponse = { ok: true, value: { result: { kind: 'success', text: 'Rejected mem-q-1' } } }
  const memRejectRes = await actions.approveMemory('mem-q-1', 'reject')
  assert.equal(memRejectRes.ok, true)
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-approve-memory mem-q-1 reject', []])

  // 4) pruneMemories (dryRun & clean)
  nextResponse = { ok: true, value: { result: { kind: 'success', text: 'Dry-run preview: would prune 2 memory record(s).' } } }
  const pruneDryRes = await actions.pruneMemories({ dryRun: true })
  assert.equal(pruneDryRes.ok, true)
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-memory-prune --dry-run', []])

  nextResponse = { ok: true, value: { result: { kind: 'success', text: '{"prunedTotal":2,"dryRun":false}' } } }
  const pruneJsonRes = await actions.pruneMemories({ dryRun: false, scope: 'repo:123', json: true })
  assert.equal(pruneJsonRes.ok, true)
  assert.deepEqual(pruneJsonRes.data, { prunedTotal: 2, dryRun: false })
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-memory-prune --scope repo:123 --json', []])

  // 5) reconcileOutbound (committed & failed)
  nextResponse = { ok: true, value: { result: { kind: 'success', text: 'Reconciled op-webhook-42' } } }
  const recRes = await actions.reconcileOutbound('op-webhook-42', 'committed')
  assert.equal(recRes.ok, true)
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-reconcile op-webhook-42 committed', []])

  nextResponse = { ok: true, value: { result: { kind: 'success', text: 'Marked failed' } } }
  const recFailedRes = await actions.reconcileOutbound('op-webhook-42', 'failed')
  assert.equal(recFailedRes.ok, true)
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-reconcile op-webhook-42 failed', []])

  // 6) approveSeat (approve & reject)
  nextResponse = { ok: true, value: { result: { kind: 'success', text: 'Hive seat ticket approved' } } }
  const seatApproveRes = await actions.approveSeat('ticket-hive-1', 'approve')
  assert.equal(seatApproveRes.ok, true)
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-approve-seat ticket-hive-1 approve', []])

  nextResponse = { ok: true, value: { result: { kind: 'success', text: 'Hive seat ticket denied' } } }
  const seatRejectRes = await actions.approveSeat('ticket-hive-1', 'reject', 'policy block')
  assert.equal(seatRejectRes.ok, true)
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-approve-seat ticket-hive-1 reject policy block', []])

  // 7) runHeartbeatCheck
  nextResponse = { ok: true, value: { result: { kind: 'success', text: '{"action":"silent","findings":0}' } } }
  const hbCheck = await actions.runHeartbeatCheck()
  assert.equal(hbCheck.ok, true)
  assert.deepEqual(hbCheck.data, { action: 'silent', findings: 0 })
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-heartbeat check --json', []])

  // 8) flushHeartbeatDigest
  nextResponse = { ok: true, value: { result: { kind: 'success', text: '{"flushed":1}' } } }
  const hbFlush = await actions.flushHeartbeatDigest()
  assert.equal(hbFlush.ok, true)
  assert.deepEqual(hbFlush.data, { flushed: 1 })
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-heartbeat flush --json', []])

  // Malformed JSON on fetchStatus
  nextResponse = { ok: true, value: { result: { kind: 'success', text: '{broken-json' } } }
  const malformed = await actions.fetchStatus()
  assert.equal(malformed.ok, false)
  assert.equal(malformed.snapshot, null)
  assert.equal(malformed.error, 'bunny-dashboard.malformedSnapshot')

  // Command error kind === 'error'
  nextResponse = { ok: true, value: { result: { kind: 'error', text: 'Tool not found' } } }
  const cmdErr = await actions.approveMcp('missing_tool')
  assert.equal(cmdErr.ok, false)
  assert.equal(cmdErr.error, 'Tool not found')

  // Transport error ok === false
  nextResponse = { ok: false, error: { code: 'FORBIDDEN', message: 'No command access' } }
  const transportErr = await actions.fetchStatus()
  assert.equal(transportErr.ok, false)
  assert.equal(transportErr.error, 'No command access')

  // Unregistered command (value === undefined)
  nextResponse = { ok: true, value: undefined }
  const missingCmd = await actions.fetchStatus()
  assert.equal(missingCmd.ok, false)
  assert.equal(missingCmd.error, 'bunny-dashboard.commandUnavailable')

  host.disposeAll()
})

test('5. SessionDashboard renders loading, empty, error, partial, and populated states across all 4 tabs & closed-loop actions', async () => {
  const { mod, harness } = loadClientModule()
  const enT = (key) => mod.locales.en[key] || key
  const populated = makePopulatedSnapshot()

  // (a) Loading state
  harness.reset()
  const loadingTree = harness.render(mod.SessionDashboard, {
    t: enT,
    sessionId: 'sess-1',
    fetchStatus: async () => ({ ok: true, snapshot: mod.parseDashboardSnapshot(populated) }),
  })
  assert.match(collectText(loadingTree), /Loading Bunny status/)

  // (b) Empty state (no fetchStatus, no snapshot)
  harness.reset()
  const emptyTree = harness.render(mod.SessionDashboard, {
    t: enT,
    sessionId: 'sess-1',
  })
  assert.match(collectText(emptyTree), /No session snapshot yet/)

  // (c) Error banner with role="alert"
  harness.reset()
  const errTree = harness.render(mod.SessionDashboard, {
    t: enT,
    sessionId: 'sess-1',
    initialError: 'Host command failed',
  })
  const alerts = findNodes(errTree, (n) => n.props?.role === 'alert')
  assert.equal(alerts.length, 1)
  assert.match(collectText(alerts[0]), /Host command failed/)

  // (d) Populated state across all 4 tabs + closed-loop 1-click actions
  const actionLog = []
  const baseProps = {
    t: enT,
    sessionId: 'sess-alpha',
    initialSnapshot: populated,
    fetchStatus: async () => {
      actionLog.push(['refresh'])
      return { ok: true, snapshot: mod.parseDashboardSnapshot(populated) }
    },
    approveMcp: async (toolName) => {
      actionLog.push(['approveMcp', toolName])
      return { ok: true, text: `Approved ${toolName}` }
    },
    approveMemory: async (memoryId, decision = 'approve') => {
      actionLog.push(['approveMemory', memoryId, decision])
      return { ok: true, text: `${decision} ${memoryId}` }
    },
    pruneMemories: async (opts) => {
      actionLog.push(['pruneMemories', Boolean(opts && opts.dryRun)])
      return { ok: true, text: opts && opts.dryRun ? 'Dry-run preview' : 'Pruned expired' }
    },
    reconcileOutbound: async (opKey, resolution) => {
      actionLog.push(['reconcileOutbound', opKey, resolution])
      return { ok: true, text: `Reconciled ${opKey} -> ${resolution}` }
    },
    approveSeat: async (ticketId, decision) => {
      actionLog.push(['approveSeat', ticketId, decision])
      return { ok: true, text: `Seat ${ticketId} ${decision}` }
    },
    runHeartbeatCheck: async () => {
      actionLog.push(['runHeartbeatCheck'])
      return { ok: true, text: 'Checked' }
    },
    flushHeartbeatDigest: async () => {
      actionLog.push(['flushHeartbeatDigest'])
      return { ok: true, text: 'Flushed' }
    },
  }

  // Tab 1: Overview
  harness.reset()
  const overviewTree = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'overview' })
  const overviewText = collectText(overviewTree)
  assert.match(overviewText, /Passed · rev 4/)
  assert.match(overviewText, /TRIFECTA/)
  assert.match(overviewText, /budget 2\/3/)
  assert.match(overviewText, /Ship custom Bunny Dashboard UI/)
  assert.match(overviewText, /Waiting for MCP tool review/)
  assert.match(overviewText, /Evidence: 2/)
  assert.match(overviewText, /Offloaded: 2/)

  // Tab 2: Security + 1-click Approve MCP, Committed, Failed, Reset
  harness.reset()
  const securityTree = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'security' })
  const securityText = collectText(securityTree)
  assert.match(securityText, /web_fetch:example\.com/)
  assert.match(securityText, /mcp_github_issue/)
  assert.match(securityText, /mcp_mail_send/)
  assert.match(securityText, /op-webhook-42/)

  const securityButtons = findNodes(securityTree, (n) => n.tag === 'button')
  const approveMcpBtn = securityButtons.find((b) => collectText(b) === 'Approve')
  assert.ok(approveMcpBtn, 'Security tab must render Approve button for MCP alerts')
  await approveMcpBtn.props.onClick()
  assert.deepEqual(actionLog[0], ['approveMcp', 'mcp_github_issue'])

  const securityTree2 = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'security' })
  const committedBtn = findNodes(securityTree2, (n) => n.tag === 'button' && collectText(n) === 'Committed')[0]
  assert.ok(committedBtn, 'Security tab must render Committed button for outbound receipts')
  await committedBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'reconcileOutbound' && e[1] === 'op-webhook-42' && e[2] === 'committed'))

  const securityTreeFailed = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'security' })
  const failedBtn = findNodes(securityTreeFailed, (n) => n.tag === 'button' && collectText(n) === 'Failed')[0]
  assert.ok(failedBtn, 'Security tab must render Failed button for outbound receipts')
  await failedBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'reconcileOutbound' && e[1] === 'op-webhook-42' && e[2] === 'failed'))

  const securityTree3 = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'security' })
  const resetBtn = findNodes(securityTree3, (n) => n.tag === 'button' && collectText(n) === 'Reset')[0]
  assert.ok(resetBtn, 'Security tab must render Reset button for outbound receipts')
  await resetBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'reconcileOutbound' && e[1] === 'op-webhook-42' && e[2] === 'reset'))

  // Tab 3: Memory + 1-click Approve, Reject, Prune Preview, Clean Expired
  harness.reset()
  const memoryTree = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'memory' })
  const memoryText = collectText(memoryTree)
  assert.match(memoryText, /Facts/)
  assert.match(memoryText, /Episodes/)
  assert.match(memoryText, /Procedures/)
  assert.match(memoryText, /User prefers dark mode/)
  assert.match(memoryText, /Memory Maintenance/)
  const approveMemBtn = findNodes(memoryTree, (n) => n.tag === 'button' && collectText(n) === 'Approve')[0]
  assert.ok(approveMemBtn, 'Memory tab must render Approve button for quarantined memories')
  await approveMemBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'approveMemory' && e[1] === 'mem-q-1' && e[2] === 'approve'))

  const memoryTree2 = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'memory' })
  const rejectMemBtn = findNodes(memoryTree2, (n) => n.tag === 'button' && collectText(n) === 'Reject')[0]
  assert.ok(rejectMemBtn, 'Memory tab must render Reject button next to Approve for quarantined memories')
  await rejectMemBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'approveMemory' && e[1] === 'mem-q-1' && e[2] === 'reject'))

  const memoryTree3 = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'memory' })
  const prunePreviewBtn = findNodes(memoryTree3, (n) => n.tag === 'button' && collectText(n) === 'Prune Preview')[0]
  assert.ok(prunePreviewBtn, 'Memory tab must render Prune Preview button')
  await prunePreviewBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'pruneMemories' && e[1] === true))

  const memoryTree4 = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'memory' })
  const cleanExpiredBtn = findNodes(memoryTree4, (n) => n.tag === 'button' && collectText(n) === 'Clean Expired')[0]
  assert.ok(cleanExpiredBtn, 'Memory tab must render Clean Expired button')
  await cleanExpiredBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'pruneMemories' && e[1] === false))

  // Tab 4: Hive & Heartbeat + 1-click Hive Ticket Approve/Reject & Heartbeat Check/Flush
  harness.reset()
  const hiveTree = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'hive' })
  const hiveText = collectText(hiveTree)
  assert.match(hiveText, /Release Audit/)
  assert.match(hiveText, /Pending Seat Approvals/)
  assert.match(hiveText, /ticket-hive-1/)
  assert.match(hiveText, /Publish release report to webhook/)
  assert.match(hiveText, /architect \(deepseek\/deepseek-reasoner\)/)
  assert.match(hiveText, /reviewer \(deepseek-chat\)/)
  assert.match(hiveText, /Quiet hours/)
  assert.match(hiveText, /1 outbound webhook receipt needs reconciliation/)

  const approveSeatBtn = findNodes(hiveTree, (n) => n.tag === 'button' && collectText(n) === 'Approve')[0]
  assert.ok(approveSeatBtn, 'Hive tab must render Approve button for pending Hive seat tickets')
  await approveSeatBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'approveSeat' && e[1] === 'ticket-hive-1' && e[2] === 'approve'))

  const hiveTreeReject = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'hive' })
  const rejectSeatBtn = findNodes(hiveTreeReject, (n) => n.tag === 'button' && collectText(n) === 'Reject')[0]
  assert.ok(rejectSeatBtn, 'Hive tab must render Reject button for pending Hive seat tickets')
  await rejectSeatBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'approveSeat' && e[1] === 'ticket-hive-1' && e[2] === 'reject'))

  const hiveTreeCheck = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'hive' })
  const checkBtn = findNodes(hiveTreeCheck, (n) => n.tag === 'button' && collectText(n) === 'Check')[0]
  assert.ok(checkBtn, 'Hive & Heartbeat tab must render Check button')
  await checkBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'runHeartbeatCheck'))

  const hiveTree2 = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'hive' })
  const flushBtn = findNodes(hiveTree2, (n) => n.tag === 'button' && collectText(n) === 'Flush')[0]
  assert.ok(flushBtn, 'Hive & Heartbeat tab must render Flush button')
  await flushBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'flushHeartbeatDigest'))

  // (e) Partial/minimal snapshot & unverified ledger (verifiedAtRevision === -1)
  const partialSnapshot = { version: 1, sessionId: 'sess-min', ledger: null, memory: null, guard: null, steward: null, hive: null, heartbeat: null }
  for (const tab of ['overview', 'security', 'memory', 'hive']) {
    harness.reset()
    const tree = harness.render(mod.SessionDashboard, {
      t: enT,
      sessionId: 'sess-min',
      initialSnapshot: partialSnapshot,
      initialTab: tab,
    })
    assert.ok(tree, `tab=${tab} should render cleanly with partial snapshot`)
    assert.match(collectText(tree), /Module not mounted/)
  }

  // (f) Unverified ledger with verifiedAtRevision: -1 hides Verified rev label and renders zh locale cleanly
  const zhT = (key) => mod.locales.zh[key] || key
  harness.reset()
  const unverifiedTree = harness.render(mod.SessionDashboard, {
    t: zhT,
    sessionId: 'sess-zh',
    initialSnapshot: {
      version: 1,
      sessionId: 'sess-zh',
      ledger: {
        hasLedger: false,
        goal: '',
        planSteps: [],
        completed: [],
        blockers: [],
        evidenceCount: 0,
        evidencePaths: [],
        verificationStatus: 'unverified',
        mutationRevision: 0,
        verifiedAtRevision: -1,
        isVerificationCurrent: false,
        offloadedArtifactCount: 0,
        updatedAt: 0,
      },
    },
  })
  const zhText = collectText(unverifiedTree)
  assert.match(zhText, /未验证/)
  assert.match(zhText, /尚未设定当前目标/)
  assert.ok(!zhText.includes('-1'), 'verifiedAtRevision -1 must not be rendered directly')

  // (g) useEffect triggers initial fetchStatus on mount and populates snapshot
  harness.reset()
  let effectFetches = 0
  const fetchStatus = async () => {
    effectFetches += 1
    return { ok: true, snapshot: mod.parseDashboardSnapshot(populated) }
  }
  harness.render(mod.SessionDashboard, { t: enT, sessionId: 'sess-auto', fetchStatus })
  harness.flushEffects()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(effectFetches, 1)
  const afterEffectTree = harness.render(mod.SessionDashboard, { t: enT, sessionId: 'sess-auto', fetchStatus })
  assert.match(collectText(afterEffectTree), /Ship custom Bunny Dashboard UI/)
})

test('6. Shared per-session reactive store + visibility-aware auto-refresh (pauses when hidden, resumes on visible, zero timer leaks on unmount/dispose)', async () => {
  const prevDoc = globalThis.document
  const visibilityListeners = new Set()
  const mockDoc = {
    visibilityState: 'visible',
    addEventListener(type, fn) {
      if (type === 'visibilitychange') visibilityListeners.add(fn)
    },
    removeEventListener(type, fn) {
      if (type === 'visibilitychange') visibilityListeners.delete(fn)
    },
    dispatchVisibility(nextState) {
      this.visibilityState = nextState
      for (const fn of [...visibilityListeners]) fn()
    },
  }
  globalThis.document = mockDoc

  try {
    const { mod, harness } = loadClientModule()
    let revisionCounter = 1
    let statusPolls = 0

    const host = createClientHost({
      mode: '0.4',
      executeImpl: async (_sid, cmd) => {
        if (cmd === '/bunny-status --json') {
          statusPolls += 1
          const snap = makePopulatedSnapshot()
          snap.ledger.mutationRevision = revisionCounter++
          return { ok: true, value: { result: { kind: 'success', text: JSON.stringify(snap) } } }
        }
        return { ok: true, value: { result: { kind: 'success', text: 'ok' } } }
      },
    })

    mod.apply(host.makeScope(), { pollIntervalMs: 30 })

    const section = host.registrations.find((row) => row.id === 'bunny-dashboard')
    assert.ok(section)
    const enT = (key) => mod.locales.en[key] || key
    const props = { ...section.inject('sess-vis-1'), t: enT }

    // 1) Mount SessionDashboard -> subscribes to shared store -> immediate fetch + background poll
    harness.reset()
    harness.render(section.render, props)
    const cleanups = harness.flushEffects()
    assert.equal(visibilityListeners.size, 1, 'visibilitychange listener attached while subscribed')

    // Wait for initial fetch + at least 1 timer tick while visible
    await new Promise((r) => setTimeout(r, 85))
    const pollsWhileVisible = statusPolls
    assert.ok(pollsWhileVisible >= 2, `expected >= 2 polls while visible, got ${pollsWhileVisible}`)

    const renderedLive = harness.render(section.render, props)
    assert.match(collectText(renderedLive), /Passed · rev [2-9]/)

    // 2) Switch document to hidden -> background poll ticks must pause completely
    mockDoc.visibilityState = 'hidden'
    const countAtHide = statusPolls
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(statusPolls, countAtHide, 'polling must pause while document.visibilityState === "hidden"')

    // 3) Switch back to visible & fire visibilitychange -> immediate refresh + resumed polling
    mockDoc.dispatchVisibility('visible')
    await new Promise((r) => setTimeout(r, 50))
    assert.ok(statusPolls > countAtHide, 'visibilitychange back to visible must trigger immediate refresh')

    // 4) Unmount subscriber -> clears timer and removes visibilitychange listener immediately
    for (const off of cleanups) off()
    assert.equal(visibilityListeners.size, 0, 'visibilitychange listener removed when last subscriber unmounts')
    const countAfterUnmount = statusPolls
    await new Promise((r) => setTimeout(r, 95))
    assert.equal(statusPolls, countAfterUnmount, 'zero background polls after last subscriber unmounts')

    // 5) Re-subscribe and dispose plugin -> stops timer immediately as well
    const unsubDirect = props.sessionStore.subscribe('sess-vis-1', () => {})
    assert.equal(visibilityListeners.size, 1)
    host.disposeAll()
    assert.equal(visibilityListeners.size, 0, 'plugin disposal cleans up active store runtime immediately')
    const countAfterDispose = statusPolls
    await new Promise((r) => setTimeout(r, 90))
    assert.equal(statusPolls, countAfterDispose, 'zero polls after plugin disposal')
    unsubDirect()
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  }
})

test('7. Native DSH Session Island integration (sessionPanelActivities + activity.icon): P19 single mount, identity-stable getSnapshot, live decrement to 0 on 1-click approval, and clean disposal', async () => {
  const { mod, harness } = loadClientModule()
  const ctx = new CordisContext()

  // Apply DSH 0.4 P19 service-name normalization ('.' -> ':') on real Cordis RegistryService
  const origRegistryInject = ctx.registry.inject
  ctx.registry.inject = function p19Inject(deps, callback) {
    const normalized = Array.isArray(deps)
      ? deps.map((d) => (typeof d === 'string' ? d.replace(/\./g, ':') : d))
      : deps
    return origRegistryInject.call(this, normalized, callback)
  }

  // Mutable simulated Host state with 1 changed MCP tool and 1 pending Hive seat ticket (no running seats)
  let mcpChanged = true
  let hiveTicketPending = true
  const makeDynamicSnapshot = () => ({
    version: 1,
    sessionId: 'sess-island-1',
    generatedAt: Date.now(),
    plugins: { state: true, guard: true, steward: true, verifier: true, hive: true, heartbeat: true },
    ledger: null,
    memory: { activeCounts: { facts: 1, episodes: 0, procedures: 0, total: 1 }, quarantinedCount: 0, quarantined: [] },
    guard: {
      taint: {
        hasUntrustedInput: false,
        hasPrivateData: false,
        isLethalTrifectaActive: false,
        taintSources: [],
        privateSources: [],
        untrustedSources: [],
        lastUpdatedAt: 0,
      },
      mcpTrust: {
        totalTracked: 1,
        pinnedCount: mcpChanged ? 0 : 1,
        approvedCount: mcpChanged ? 0 : 1,
        changedCount: mcpChanged ? 1 : 0,
        suspectCount: 0,
        changedTools: mcpChanged
          ? [{ toolName: 'mcp_deploy_prod', trustState: 'changed', changedFields: ['description'], poisoningIndicators: [], updatedAt: 1 }]
          : [],
        suspectTools: [],
      },
      outbound: { totalCount: 0, pendingCount: 0, unknownCount: 0, committedCount: 0, failedCount: 0, needsReconcile: [] },
    },
    steward: null,
    hive: {
      totalRooms: 1,
      activeRooms: hiveTicketPending ? 1 : 0,
      pendingApprovalsCount: hiveTicketPending ? 1 : 0,
      pendingApprovalsList: hiveTicketPending
        ? [{
          ticketId: 't-island-99',
          roomId: 'room-settled',
          roomName: 'Deploy Gate',
          seatId: 'deployer',
          toolName: 'http_post',
          reason: 'Confirm prod webhook',
          requestedAt: 1000,
        }]
        : [],
      rooms: [
        {
          roomId: 'room-settled',
          roomName: 'Deploy Gate',
          leadSessionId: 'sess-island-1',
          mode: 'split-work',
          active: hiveTicketPending,
          seatCount: 1,
          runningSeats: 0,
          pendingApprovalCount: hiveTicketPending ? 1 : 0,
          seats: [{ seatId: 'deployer', childSessionId: 'c-1', subagentName: 'deployer', status: 'completed', tainted: false }],
          updatedAt: 1000,
        },
      ],
    },
    heartbeat: null,
  })

  const registeredSlots = []
  const registeredActivities = new Map()

  ctx.provide('slots')
  ctx.provide('locale')
  ctx.provide('remote')
  ctx.provide('remote:commands')
  ctx.provide('sessionPanelActivities')

  ctx.set('slots', {
    inject(_name, cb) {
      const unregister = cb()
      return { dispose() { unregister() } }
    },
    register(options, component) {
      const entry = { ...options, component }
      registeredSlots.push(entry)
      return () => {
        const idx = registeredSlots.indexOf(entry)
        if (idx >= 0) registeredSlots.splice(idx, 1)
      }
    },
  })
  ctx.set('locale', {
    bind: () => (key) => mod.locales.en[key] || key,
    register: () => () => {},
  })
  ctx.set('remote', {
    commands: {
      async execute(_sid, cmd) {
        if (cmd === '/bunny-status --json') {
          return { ok: true, value: { result: { kind: 'success', text: JSON.stringify(makeDynamicSnapshot()) } } }
        }
        if (cmd.startsWith('/bunny-approve-mcp ')) {
          mcpChanged = false
          return { ok: true, value: { result: { kind: 'success', text: 'Approved mcp_deploy_prod' } } }
        }
        if (cmd.startsWith('/bunny-approve-seat ')) {
          hiveTicketPending = false
          return { ok: true, value: { result: { kind: 'success', text: 'Approved t-island-99' } } }
        }
        return { ok: true, value: { result: { kind: 'success', text: 'ok' } } }
      },
    },
  })
  ctx.set('remote:commands', true)
  ctx.set('sessionPanelActivities', {
    register(activity) {
      if (registeredActivities.has(activity.id)) {
        throw new Error(`duplicate activity registration: ${activity.id}`)
      }
      registeredActivities.set(activity.id, activity)
      return () => {
        if (registeredActivities.get(activity.id) === activity) {
          registeredActivities.delete(activity.id)
        }
      }
    },
  })

  const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms))
  const fiber = ctx.plugin({
    name: '@dsh-bunny/bundle-client-island',
    inject: mod.inject,
    apply: (c) => mod.apply(c, { pollIntervalMs: 0 }),
  })
  await tick()

  // 1) Verify activity icon slot & sessionPanelActivities registration
  const iconSlots = registeredSlots.filter(
    (s) => s.name === 'conversation.session.panel.activity.icon' && s.key === 'bunny-alerts',
  )
  assert.equal(iconSlots.length, 1, 'bunny-alerts activity icon must register once')
  const iconNode = harness.render(iconSlots[0].component, {})
  assert.equal(iconNode.tag, 'svg')
  assert.equal(iconNode.props.width, 16)
  assert.equal(iconNode.props.height, 16)

  const activity = registeredActivities.get('bunny-alerts')
  assert.ok(activity, 'bunny-alerts activity must be registered on sessionPanelActivities')
  assert.equal(activity.order, 155)
  assert.equal(activity.showOnIsland, true)
  assert.equal(activity.title(), 'Bunny Alerts & Hive')

  // 2) Subscribe via Session Island observe(sessionId) -> populates 2 attention items
  const observed = activity.observe('sess-island-1')
  let islandNotifies = 0
  const releaseIsland = observed.subscribe(() => {
    islandNotifies += 1
  })
  await tick()

  const snap1 = observed.getSnapshot()
  assert.deepEqual(
    snap1.map((i) => ({ id: i.id, status: i.status })),
    [
      { id: 'mcp:mcp_deploy_prod', status: 'attention' },
      { id: 'hive-ticket:t-island-99', status: 'attention' },
    ],
  )
  assert.equal(islandNotifies, 1)

  // 3) Unchanged background refresh preserves identity-stable getSnapshot() reference and fires 0 extra island notifications
  const section = registeredSlots.find((s) => s.id === 'bunny-dashboard')
  const actions = section.inject('sess-island-1')
  await actions.fetchStatus()
  const snap2 = observed.getSnapshot()
  assert.equal(snap2, snap1, 'unchanged derived items must return identity-stable array reference')
  assert.equal(islandNotifies, 1, 'unchanged poll must not notify SessionPanelActivityHub redundantly')

  // 4) Closed-loop 1-click actions decrement live Session Island items from 2 -> 1 -> 0 in lockstep!
  await actions.approveMcp('mcp_deploy_prod')
  const afterMcp = observed.getSnapshot()
  assert.deepEqual(afterMcp.map((i) => i.id), ['hive-ticket:t-island-99'])

  await actions.approveSeat('t-island-99', 'approve')
  const afterSeat = observed.getSnapshot()
  assert.equal(afterSeat.length, 0, 'Session Island items must decrement to 0 after all alerts are approved')

  // 5) Clean disposal removes activity, icon slot, and dashboard section slot
  releaseIsland()
  await fiber.dispose()
  await tick()
  assert.equal(registeredActivities.size, 0, 'bunny-alerts activity must unregister on dispose')
  assert.equal(
    registeredSlots.filter((s) => s.key === 'bunny-alerts' || s.id === 'bunny-dashboard').length,
    0,
    'icon and section slots must unregister on dispose',
  )
})

test('8. Wave 2 Client UI: localized Yes/No, verificationDetails/evidencePaths/lastCheckAt/warnings, Verify Now & Cancel Room, 9 commands, a11y, state sync, and 30s/10s polling', async () => {
  const { mod, harness } = loadClientModule()

  // 1) Localized Yes/No in both zh and en
  assert.equal(mod.locales.zh.yesLabel, '是')
  assert.equal(mod.locales.zh.noLabel, '否')
  assert.equal(mod.locales.en.yesLabel, 'Yes')
  assert.equal(mod.locales.en.noLabel, 'No')

  // buildCommandLine for verify & hive-cancel
  assert.equal(mod.buildCommandLine('verify', { sessionId: 's1', json: true }), '/bunny-verify s1 --json')
  assert.equal(mod.buildCommandLine('hive-cancel', { roomId: 'room-1', reason: 'timeout' }), '/bunny-hive-cancel room-1 timeout')
  assert.throws(() => mod.buildCommandLine('hive-cancel', {}), /roomId is required/)

  // 2) BundleOverviewCard lists all 9 commands including --force/--peek, /bunny-verify, /bunny-hive-cancel
  const overviewTree = harness.render(mod.BundleOverviewCard, {
    view: 'full',
    t: (k) => mod.locales.en[k] || k,
  })
  const overviewText = collectText(overviewTree)
  for (const cmd of [
    '/bunny-status',
    '/bunny-approve-mcp',
    '/bunny-approve-memory',
    '/bunny-reconcile',
    '/bunny-heartbeat [check|flush] [--force] [--peek] [--json]',
    '/bunny-approve-seat',
    '/bunny-memory-prune',
    '/bunny-verify',
    '/bunny-hive-cancel',
  ]) {
    assert.ok(overviewText.includes(cmd), `expected BundleOverviewCard to include "${cmd}"`)
  }

  // 3) Security tab uses localized yesLabel/noLabel (not hardcoded Yes/No)
  harness.reset()
  const zhSnapshot = {
    version: 1,
    sessionId: 'sess-w2',
    plugins: { state: true, guard: true, hive: true, heartbeat: true },
    warnings: ['bunnyGuard.getTaintState: degraded'],
    ledger: {
      goal: 'Ship Wave 2',
      planSteps: [],
      completed: [],
      blockers: [],
      evidenceCount: 2,
      evidencePaths: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'],
      verificationStatus: 'passed',
      verificationDetails: 'All 6 checks green',
      mutationRevision: 4,
      verifiedAtRevision: 4,
      isVerificationCurrent: true,
      offloadedArtifactCount: 0,
    },
    guard: {
      taint: { hasUntrustedInput: true, hasPrivateData: false, isLethalTrifectaActive: false, taintSources: [] },
      mcpTrust: { pinnedCount: 1, changedTools: [], suspectTools: [] },
      outbound: { pendingCount: 0, unknownCount: 0, needsReconcile: [] },
    },
    hive: {
      totalRooms: 1,
      activeRooms: 1,
      pendingApprovalsCount: 0,
      rooms: [
        { roomId: 'room-active-1', roomName: 'Alpha Room', mode: 'split-work', active: true, runningSeats: 1, seats: [] },
      ],
    },
    heartbeat: {
      enabled: true,
      quietHoursActive: false,
      budgetRemaining: 3,
      maxInterruptionsPerHour: 3,
      lastCheckAt: 1700000000000,
      pendingDigests: [],
    },
  }

  const secTree = harness.render(mod.SessionDashboard, {
    sessionId: 'sess-w2',
    initialSnapshot: zhSnapshot,
    initialTab: 'security',
    t: (k) => mod.locales.zh[k] || k,
  })
  const secText = collectText(secTree)
  assert.ok(secText.includes('外部不可信输入: 是'), 'expected localized zh yesLabel')
  assert.ok(secText.includes('私有敏感数据: 否'), 'expected localized zh noLabel')
  assert.ok(!secText.includes(': Yes') && !secText.includes(': No'), 'must not contain hardcoded Yes/No')
  assert.ok(secText.includes('诊断告警 (1)'), 'expected warnings banner')
  assert.ok(secText.includes('bunnyGuard.getTaintState: degraded'))

  // 4) Overview tab renders verificationDetails, capped evidencePaths (5 of 6), and Verify Now button
  let verifiedCalled = []
  harness.reset()
  const ovTree = harness.render(mod.SessionDashboard, {
    sessionId: 'sess-w2',
    initialSnapshot: zhSnapshot,
    initialTab: 'overview',
    t: (k) => mod.locales.en[k] || k,
    verifySession: async (sid) => {
      verifiedCalled.push(sid)
      return { ok: true, text: 'Verified!' }
    },
  })
  const ovText = collectText(ovTree)
  assert.ok(ovText.includes('All 6 checks green'))
  assert.ok(ovText.includes('src/a.ts') && ovText.includes('src/e.ts'))
  assert.ok(!ovText.includes('src/f.ts'), 'evidencePaths should be capped at 5 in UI')
  const verifyBtn = findNodes(ovTree, (n) => n.tag === 'button' && collectText(n).includes('Verify Now'))[0]
  assert.ok(verifyBtn, 'expected Verify Now button')
  await verifyBtn.props.onClick()
  assert.deepEqual(verifiedCalled, ['sess-w2'])

  // 5) Hive & Heartbeat tab renders lastCheckAt and Cancel Room button
  let cancelledRooms = []
  harness.reset()
  const hiveTree = harness.render(mod.SessionDashboard, {
    sessionId: 'sess-w2',
    initialSnapshot: zhSnapshot,
    initialTab: 'hive',
    t: (k) => mod.locales.en[k] || k,
    cancelHiveRoom: async (roomId) => {
      cancelledRooms.push(roomId)
      return { ok: true, text: 'Cancelled!' }
    },
  })
  const hiveText = collectText(hiveTree)
  assert.ok(hiveText.includes('Last check: 2023-11-14T22:13:20.000Z'), 'expected formatted lastCheckAt')
  const cancelBtn = findNodes(hiveTree, (n) => n.tag === 'button' && collectText(n).includes('Cancel Room'))[0]
  assert.ok(cancelBtn, 'expected Cancel Room button')
  await cancelBtn.props.onClick()
  assert.deepEqual(cancelledRooms, ['room-active-1'])

  // 6) Accessibility: tab id + aria-controls, tabpanel aria-labelledby, Arrow/Home/End keys, aria-live="polite" on notice
  const tabButtons = findNodes(hiveTree, (n) => n.tag === 'button' && n.props?.role === 'tab')
  assert.equal(tabButtons.length, 4)
  for (const btn of tabButtons) {
    assert.ok(btn.props.id?.startsWith('bunny-tab-'))
    assert.ok(btn.props['aria-controls']?.startsWith('bunny-tabpanel-'))
  }
  const tabPanel = findNodes(hiveTree, (n) => n.props?.role === 'tabpanel')[0]
  assert.equal(tabPanel.props['aria-labelledby'], 'bunny-tab-hive')
  assert.equal(tabPanel.props.id, 'bunny-tabpanel-hive')

  // Keyboard navigation: End -> hive, Home -> overview, ArrowRight -> security, ArrowLeft -> overview
  tabButtons[0].props.onKeyDown({ key: 'End', preventDefault() {} }, 0)
  let navTree = harness.render(mod.SessionDashboard, { sessionId: 'sess-w2', initialSnapshot: zhSnapshot, t: (k) => mod.locales.en[k] || k })
  assert.equal(findNodes(navTree, (n) => n.props?.role === 'tabpanel')[0].props.id, 'bunny-tabpanel-hive')
  tabButtons[3].props.onKeyDown({ key: 'Home', preventDefault() {} }, 3)
  navTree = harness.render(mod.SessionDashboard, { sessionId: 'sess-w2', initialSnapshot: zhSnapshot, t: (k) => mod.locales.en[k] || k })
  assert.equal(findNodes(navTree, (n) => n.props?.role === 'tabpanel')[0].props.id, 'bunny-tabpanel-overview')
  tabButtons[0].props.onKeyDown({ key: 'ArrowRight', preventDefault() {} }, 0)
  navTree = harness.render(mod.SessionDashboard, { sessionId: 'sess-w2', initialSnapshot: zhSnapshot, t: (k) => mod.locales.en[k] || k })
  assert.equal(findNodes(navTree, (n) => n.props?.role === 'tabpanel')[0].props.id, 'bunny-tabpanel-security')
  tabButtons[1].props.onKeyDown({ key: 'ArrowLeft', preventDefault() {} }, 1)
  navTree = harness.render(mod.SessionDashboard, { sessionId: 'sess-w2', initialSnapshot: zhSnapshot, t: (k) => mod.locales.en[k] || k })
  assert.equal(findNodes(navTree, (n) => n.props?.role === 'tabpanel')[0].props.id, 'bunny-tabpanel-overview')

  // Notice has aria-live="polite" after an action (cancelBtn in step 5 set notice to 'Cancelled!')
  const afterActionTree = harness.render(mod.SessionDashboard, {
    sessionId: 'sess-w2',
    initialSnapshot: zhSnapshot,
    t: (k) => mod.locales.en[k] || k,
  })
  const noticeAfter = findNodes(afterActionTree, (n) => n.props?.role === 'status' && n.props?.['aria-live'] === 'polite' && collectText(n) === 'Cancelled!')
  assert.equal(noticeAfter.length, 1, 'notice must have role="status" and aria-live="polite"')

  // 7) State sync: clearing stale error on store recovery & resetting notice/error on sessionId change
  const parsedZh = mod.parseDashboardSnapshot(zhSnapshot)
  let storeState = { snapshot: parsedZh, error: 'transient failure', loading: false }
  const storeListeners = new Set()
  const mockStore = {
    getState: () => storeState,
    getRevision: () => 1,
    subscribe: (_sid, fn) => {
      storeListeners.add(fn)
      return () => storeListeners.delete(fn)
    },
    refresh: async () => ({ ok: true, snapshot: parsedZh }),
  }
  harness.reset()
  harness.render(mod.SessionDashboard, { sessionId: 's-sync-1', sessionStore: mockStore, t: (k) => mod.locales.en[k] || k })
  const cleanups = harness.flushEffects()
  let syncTree = harness.render(mod.SessionDashboard, { sessionId: 's-sync-1', sessionStore: mockStore, t: (k) => mod.locales.en[k] || k })
  assert.equal(findNodes(syncTree, (n) => n.props?.role === 'alert').length, 1, 'error should show initially')
  // Recover storeState.error -> null and notify
  storeState = { snapshot: parsedZh, error: null, loading: false }
  for (const fn of storeListeners) fn()
  syncTree = harness.render(mod.SessionDashboard, { sessionId: 's-sync-1', sessionStore: mockStore, t: (k) => mod.locales.en[k] || k })
  assert.equal(findNodes(syncTree, (n) => n.props?.role === 'alert').length, 0, 'stale error must clear on recovery')
  for (const c of cleanups) c()

  // 8) Polling optimization: passive-only (30s) vs active SessionDashboard (10s)
  const ctx = new CordisContext()
  ctx.provide('slots')
  ctx.provide('locale')
  ctx.provide('remote')
  ctx.provide('remote:commands')
  ctx.provide('sessionPanelActivities')
  const registeredSlots = []
  const registeredActivities = new Map()
  ctx.slots = {
    inject(_k, cb) { return cb() },
    register(opts, comp) {
      const entry = { ...opts, component: comp }
      registeredSlots.push(entry)
      return () => {}
    },
  }
  ctx.locale = {
    bind: (ns) => (k) => `${ns}.${k}`,
    register: () => () => {},
  }
  ctx.remote = {
    commands: {
      async execute() {
        return { ok: true, value: { result: { kind: 'success', text: JSON.stringify(zhSnapshot) } } }
      },
    },
  }
  ctx.sessionPanelActivities = {
    register(act) {
      registeredActivities.set(act.id, act)
      return () => registeredActivities.delete(act.id)
    },
  }

  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))
  const fiber = ctx.plugin({
    name: '@dsh-bunny/bundle-client-poll-opt',
    inject: mod.inject,
    apply: (c) => mod.apply(c), // default: 10000ms active, 30000ms passive
  })
  await tick()

  const section = registeredSlots.find((s) => s.id === 'bunny-dashboard')
  const injected = section.inject('sess-poll-1')
  const act = registeredActivities.get('bunny-alerts')
  const observed = act.observe('sess-poll-1')

  const unsubPassive = observed.subscribe(() => {})
  assert.equal(injected.sessionStore.getPollInterval('sess-poll-1'), 30000, 'passive-only subscriber must use 30s idle poll')

  const unsubActive = injected.sessionStore.subscribe('sess-poll-1', () => {}, { mode: 'active' })
  assert.equal(injected.sessionStore.getPollInterval('sess-poll-1'), 10000, 'active SessionDashboard subscriber must use 10s poll')

  unsubActive()
  assert.equal(injected.sessionStore.getPollInterval('sess-poll-1'), 30000, 'dropping active subscriber must revert to 30s idle poll')

  unsubPassive()
  assert.equal(injected.sessionStore.getPollInterval('sess-poll-1'), 0, 'all unsubscribed must stop timer')

  await fiber.dispose()
})
