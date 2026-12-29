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
  assert.equal(typeof mod.parseDashboardSnapshot, 'function')
  assert.equal(typeof mod.buildCommandLine, 'function')

  // Bilingual dictionary completeness: every key in zh exists in en and vice versa
  const zhKeys = Object.keys(mod.locales.zh).sort()
  const enKeys = Object.keys(mod.locales.en).sort()
  assert.deepEqual(zhKeys, enKeys, 'zh and en locale dictionaries must have identical key sets')
  assert.ok(zhKeys.length >= 40, 'expected rich bilingual locale dictionary')
  for (const key of zhKeys) {
    assert.equal(typeof mod.locales.zh[key], 'string')
    assert.ok(mod.locales.zh[key].trim().length > 0, `zh.${key} must be non-empty`)
    assert.equal(typeof mod.locales.en[key], 'string')
    assert.ok(mod.locales.en[key].trim().length > 0, `en.${key} must be non-empty`)
  }

  // buildCommandLine helper
  assert.equal(mod.buildCommandLine('status'), '/bunny-status --json')
  assert.equal(mod.buildCommandLine('status', { json: false }), '/bunny-status')
  assert.equal(mod.buildCommandLine('approve-mcp', { toolName: 'mcp_foo' }), '/bunny-approve-mcp mcp_foo')
  assert.equal(mod.buildCommandLine('approve-mcp', { toolName: 'mcp_foo', note: 'verified hash' }), '/bunny-approve-mcp mcp_foo verified hash')
  assert.equal(mod.buildCommandLine('approve-memory', { memoryId: 'mem-1' }), '/bunny-approve-memory mem-1')
  assert.equal(mod.buildCommandLine('reconcile', { opKey: 'op-1', resolution: 'committed' }), '/bunny-reconcile op-1 committed')
  assert.equal(mod.buildCommandLine('reconcile', { opKey: 'op-1', resolution: 'reset', note: 'retry' }), '/bunny-reconcile op-1 reset retry')
  assert.equal(mod.buildCommandLine('heartbeat-check'), '/bunny-heartbeat check --json')
  assert.equal(mod.buildCommandLine('heartbeat-flush'), '/bunny-heartbeat flush --json')
  assert.throws(() => mod.buildCommandLine('approve-mcp', { toolName: '  ' }), /toolName is required/)
  assert.throws(() => mod.buildCommandLine('approve-memory', {}), /memoryId is required/)
  assert.throws(() => mod.buildCommandLine('reconcile', { opKey: 'op-1', resolution: 'invalid' }), /invalid reconcile resolution/)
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
  assert.equal(parsed.hive.rooms[0].name, 'Release Audit')
  assert.equal(parsed.hive.rooms[0].seats[0].role, 'architect')
  assert.equal(parsed.hive.rooms[0].seats[0].model, 'deepseek/deepseek-reasoner')
  assert.equal(parsed.heartbeat.pendingDigests.length, 1)

  assert.equal(mod.parseDashboardSnapshot('not json'), null)
  assert.equal(mod.parseDashboardSnapshot(''), null)
  assert.equal(mod.parseDashboardSnapshot('{}'), null)
  assert.equal(mod.parseDashboardSnapshot('[]'), null)
  assert.equal(mod.parseDashboardSnapshot(null), null)
})

test('2. plugins.bundle.config registration and BundleOverviewCard rendering (summary & page)', () => {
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

  // Page view: 6 core plugins + bunny-dashboard, compat badge, all 5 commands, how-to-open
  const pageTree = harness.render(bundleSlot.render, { ...injected, t: enT, view: 'page' })
  const text = collectText(pageTree)
  assert.match(text, /DSH 0\.3 \+ 0\.4 Compatible/)
  for (const id of ['bunny-state', 'bunny-guard', 'bunny-steward', 'bunny-verifier', 'bunny-hive', 'bunny-heartbeat', 'bunny-dashboard']) {
    assert.ok(text.includes(id), `BundleOverviewCard must list ${id}`)
  }
  for (const cmd of ['/bunny-status', '/bunny-approve-mcp', '/bunny-approve-memory', '/bunny-reconcile', '/bunny-heartbeat']) {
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

test('4. All 6 injected command actions execute exact slash commands and handle ok/error/malformed responses', async () => {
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

  // 3) approveMemory
  nextResponse = { ok: true, value: { result: { kind: 'success', text: 'Approved mem-q-1' } } }
  const memRes = await actions.approveMemory('mem-q-1')
  assert.equal(memRes.ok, true)
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-approve-memory mem-q-1', []])

  // 4) reconcileOutbound
  nextResponse = { ok: true, value: { result: { kind: 'success', text: 'Reconciled op-webhook-42' } } }
  const recRes = await actions.reconcileOutbound('op-webhook-42', 'committed')
  assert.equal(recRes.ok, true)
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-reconcile op-webhook-42 committed', []])

  // 5) runHeartbeatCheck
  nextResponse = { ok: true, value: { result: { kind: 'success', text: '{"action":"silent","findings":0}' } } }
  const hbCheck = await actions.runHeartbeatCheck()
  assert.equal(hbCheck.ok, true)
  assert.deepEqual(hbCheck.data, { action: 'silent', findings: 0 })
  assert.deepEqual(host.calls.at(-1), ['sess-42', '/bunny-heartbeat check --json', []])

  // 6) flushHeartbeatDigest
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
})

test('5. SessionDashboard renders loading, empty, error, partial, and populated states across all 4 tabs & actions', async () => {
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

  // (d) Populated state across all 4 tabs + 1-click actions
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
    approveMemory: async (memoryId) => {
      actionLog.push(['approveMemory', memoryId])
      return { ok: true, text: `Approved ${memoryId}` }
    },
    reconcileOutbound: async (opKey, resolution) => {
      actionLog.push(['reconcileOutbound', opKey, resolution])
      return { ok: true, text: `Reconciled ${opKey}` }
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

  // Tab 2: Security + 1-click Approve MCP, Committed, Reset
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

  // Re-render after busyKey cleared to test outbound Committed & Reset
  const securityTree2 = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'security' })
  const committedBtn = findNodes(securityTree2, (n) => n.tag === 'button' && collectText(n) === 'Committed')[0]
  assert.ok(committedBtn, 'Security tab must render Committed button for outbound receipts')
  await committedBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'reconcileOutbound' && e[1] === 'op-webhook-42' && e[2] === 'committed'))

  const securityTree3 = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'security' })
  const resetBtn = findNodes(securityTree3, (n) => n.tag === 'button' && collectText(n) === 'Reset')[0]
  assert.ok(resetBtn, 'Security tab must render Reset button for outbound receipts')
  await resetBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'reconcileOutbound' && e[1] === 'op-webhook-42' && e[2] === 'reset'))

  // Tab 3: Memory + 1-click Approve Memory
  harness.reset()
  const memoryTree = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'memory' })
  const memoryText = collectText(memoryTree)
  assert.match(memoryText, /Facts/)
  assert.match(memoryText, /Episodes/)
  assert.match(memoryText, /Procedures/)
  assert.match(memoryText, /User prefers dark mode/)
  const approveMemBtn = findNodes(memoryTree, (n) => n.tag === 'button' && collectText(n) === 'Approve')[0]
  assert.ok(approveMemBtn, 'Memory tab must render Approve button for quarantined memories')
  await approveMemBtn.props.onClick()
  assert.ok(actionLog.some((e) => e[0] === 'approveMemory' && e[1] === 'mem-q-1'))

  // Tab 4: Hive & Heartbeat + 1-click Check & Flush
  harness.reset()
  const hiveTree = harness.render(mod.SessionDashboard, { ...baseProps, initialTab: 'hive' })
  const hiveText = collectText(hiveTree)
  assert.match(hiveText, /Release Audit/)
  assert.match(hiveText, /architect \(deepseek\/deepseek-reasoner\)/)
  assert.match(hiveText, /reviewer \(deepseek-chat\)/)
  assert.match(hiveText, /Quiet hours/)
  assert.match(hiveText, /1 outbound webhook receipt needs reconciliation/)

  const checkBtn = findNodes(hiveTree, (n) => n.tag === 'button' && collectText(n) === 'Check')[0]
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
