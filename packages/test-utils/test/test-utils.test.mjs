import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { z as zod } from 'zod'
import { isVolatile } from '@deepseek-ai/cosmokit'

import {
  createMockContext,
  createInMemoryDomainFacility,
  createMockToolsService,
  createMockSystemPrompt,
  createMockTokenMeter,
  createMockLlm,
  createMockToolResultPruner,
  createMockCompaction,
  createMockSessions,
  createMockAgents,
  createMockSubagents,
  createMockSandboxPolicy,
  createMockWorkspaceChanges,
  createMockIm,
  createMockAgentTeams,
  createFullMockHarness,
  defineDomain,
  domainTable,
  DomainError,
  SAFE_PER_RECORD_KEY_RE,
  assertSafePerRecordKey,
  volatile,
  isVolatileLike,
  snapshot,
  canonicalJson,
  sha256,
  createUserMessage,
  delegationDepthOf,
} from '../dist/index.js'

describe('helpers', () => {
  test('volatile supports get/set, freezes snapshots, and satisfies cosmokit isVolatile', () => {
    const v = volatile({ ratio: 0.6, tags: ['a'] })
    assert.equal(isVolatile(v), true)
    assert.equal(isVolatileLike(v), true)
    assert.deepEqual(v.get(), { ratio: 0.6, tags: ['a'] })
    assert.throws(() => { v.get().ratio = 0.9 }, TypeError)

    v.set({ ratio: 0.7, tags: ['b'] })
    assert.deepEqual(v.get(), { ratio: 0.7, tags: ['b'] })
  })

  test('snapshot recursively unwraps root and field-level volatile handles as well as plain objects', () => {
    const fieldConfig = {
      enabled: volatile(true),
      ratio: volatile(0.6),
      nested: { items: [volatile('x'), 'y'] },
    }
    assert.deepEqual(snapshot(fieldConfig), {
      enabled: true,
      ratio: 0.6,
      nested: { items: ['x', 'y'] },
    })

    const rootConfig = volatile({ enabled: false, maxRetries: 3 })
    assert.deepEqual(snapshot(rootConfig), { enabled: false, maxRetries: 3 })
    assert.deepEqual(snapshot({ plain: 42 }), { plain: 42 })
  })

  test('canonicalJson sorts keys deeply and sha256 produces deterministic hex', () => {
    const a = canonicalJson({ b: 1, a: { z: true, y: [2, { d: 4, c: 3 }] }, ignored: undefined })
    const b = canonicalJson({ a: { y: [2, { c: 3, d: 4 }], z: true }, b: 1 })
    assert.equal(a, '{"a":{"y":[2,{"c":3,"d":4}],"z":true},"b":1}')
    assert.equal(a, b)
    assert.equal(
      sha256('abc'),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })

  test('createUserMessage and delegationDepthOf match DSH contracts', () => {
    const msg = createUserMessage('hello', { kind: 'bunny-steward' })
    assert.equal(msg.role, 'user')
    assert.equal(msg.source.kind, 'bunny-steward')
    assert.deepEqual(msg.content, [{ type: 'text', text: 'hello' }])
    assert.equal(Object.isFrozen(msg), true)

    assert.equal(delegationDepthOf({ options: {}, session: { header: { id: 's1' } } }), 0)
    assert.equal(delegationDepthOf({ options: { subagentDepth: 1 }, session: { header: { id: 's2', delegationDepth: 0 } } }), 1)
    assert.equal(delegationDepthOf({ options: { subagentDepth: 0 }, session: { header: { id: 's3', delegationDepth: 2 } } }), 2)
  })
})

describe('createMockContext', () => {
  test('event ordering respects prepend, waterfall veto, and double-next guard', async () => {
    const ctx = createMockContext()
    const order = []

    ctx.on('demo', async (payload, next) => {
      order.push('second-before')
      const res = await next()
      order.push('second-after')
      return res
    })
    ctx.on('demo', async (payload, next) => {
      order.push('first-before')
      const res = await next()
      order.push('first-after')
      return res
    }, { prepend: true })

    const out = await ctx.waterfall('demo', { x: 1 }, async () => {
      order.push('inner')
      return 'ok'
    })
    assert.equal(out, 'ok')
    assert.deepEqual(order, ['first-before', 'second-before', 'inner', 'second-after', 'first-after'])

    // Vetoing without calling next stops the chain
    const ctx2 = createMockContext()
    let innerCalled = false
    ctx2.on('gate', async () => ({ kind: 'deny', reason: 'nope' }))
    const decision = await ctx2.waterfall('gate', {}, async () => {
      innerCalled = true
      return { kind: 'allow' }
    })
    assert.deepEqual(decision, { kind: 'deny', reason: 'nope' })
    assert.equal(innerCalled, false)

    // Calling next() twice throws
    const ctx3 = createMockContext()
    ctx3.on('bad', async (_p, next) => {
      await next()
      return await next()
    })
    await assert.rejects(() => ctx3.waterfall('bad', {}, async () => 'x'), /next\(\) called multiple times/)
  })

  test('serial, parallel, once, effect, inject, logger, and dispose lifecycle', async () => {
    const ctx = createMockContext()
    const trace = []

    ctx.once('ping', v => trace.push(`once:${v}`))
    ctx.emit('ping', 1)
    ctx.emit('ping', 2)
    assert.deepEqual(trace, ['once:1'])

    ctx.on('step', async v => {
      await new Promise(r => setTimeout(r, 5))
      trace.push(`s1:${v}`)
    })
    ctx.on('step', async v => {
      trace.push(`s2:${v}`)
    })
    await ctx.serial('step', 'a')
    assert.deepEqual(trace.slice(-2), ['s1:a', 's2:a'])

    // Reactive inject fires once dependencies are mounted (via provide or direct property)
    let injectedValue = null
    ctx.inject(['alpha', 'beta'], (c) => {
      injectedValue = `${c.alpha}:${c.get('beta')}`
    })
    assert.equal(injectedValue, null)
    ctx.provide('alpha', 'A')
    assert.equal(injectedValue, null)
    ctx.beta = 'B'
    assert.equal(injectedValue, 'A:B')

    // Cordis 4.2 provide() rejects non-function third arg (e.g., legacy boolean `true`)
    assert.throws(() => ctx.provide('legacy', {}, true), TypeError)
    ctx.reflect.provide('gamma', 'G', () => true)
    assert.equal(ctx.get('gamma'), 'G')

    // Generator effect and LIFO disposal
    const cleaned = []
    ctx.effect(function* () {
      yield () => cleaned.push('first')
      yield () => cleaned.push('second')
    })
    ctx.logger.info('hello %s %d', 'bunny', 42)
    assert.equal(ctx.logs.at(-1)?.message, 'hello bunny 42')
    assert.notEqual(ctx.fiber.uid, null)

    await ctx.dispose()
    assert.equal(ctx.fiber.uid, null)
    assert.deepEqual(cleaned, ['second', 'first'])
    assert.equal(ctx.listenerCount('step'), 0)
  })
})

describe('createInMemoryDomainFacility', () => {
  const spec = defineDomain({
    name: 'bunny_test_domain',
    version: 1,
    layout: 'per-record',
    invalidRecords: 'backup-and-skip',
    global: {
      schema: zod.object({ revision: zod.number() }),
      initial: { revision: 0 },
    },
    tables: {
      items: domainTable(zod.object({ title: zod.string(), count: zod.number() })),
    },
  })

  test('supports sync reads, serialized async writes, zod validation, events, close and reopen', async () => {
    const ctx = createMockContext()
    const changes = []
    ctx.on('domain/changed', c => changes.push(c))

    const facility = createInMemoryDomainFacility(ctx)
    facility.seed('bunny_test_domain', {
      tables: {
        items: {
          good: { title: 'ok', count: 1 },
          corrupt: { title: 123, count: 'bad' },
        },
      },
    })

    const domain = await facility.open(spec)
    // Single-open enforced
    await assert.rejects(() => facility.open(spec), err => err instanceof DomainError && err.code === 'already-open')

    // Corrupt seeded record was backed up and skipped
    assert.equal(facility.backedUpRecords.length, 1)
    assert.equal(facility.backedUpRecords[0].key, 'corrupt')

    const items = domain.table('items')
    assert.deepEqual(items.get('good'), { title: 'ok', count: 1 })
    assert.equal(items.size, 1)
    assert.deepEqual(domain.global.get(), { revision: 0 })

    // Concurrent updates serialize cleanly without lost updates
    await Promise.all([
      items.update('good', cur => ({ ...cur, count: cur.count + 1 })),
      items.update('good', cur => ({ ...cur, count: cur.count + 10 })),
    ])
    assert.deepEqual(items.get('good'), { title: 'ok', count: 12 })

    // Missing key update throws DomainError('missing-key')
    await assert.rejects(
      () => items.update('nope', cur => cur),
      err => err instanceof DomainError && err.code === 'missing-key',
    )

    // Invalid payload fails Zod validation
    await assert.rejects(
      () => items.put('bad', { title: 'x', count: 'not-a-number' }),
      err => err instanceof DomainError && err.code === 'invalid-record',
    )

    await items.put('k2', { title: 'two', count: 2 })
    await items.put('k3', { title: 'three', count: 3 })
    assert.deepEqual([...items.keys()].sort(), ['good', 'k2', 'k3'])

    const deletedCount = await items.deleteMany(['k2', 'k3', 'missing'])
    assert.equal(deletedCount, 2)
    assert.equal(await items.delete('missing'), false)
    assert.equal(items.size, 1)

    await domain.global.set({ revision: 5 })
    assert.deepEqual(domain.global.get(), { revision: 5 })
    assert.ok(changes.some(c => c.table === '' && c.key === '' && c.operation === 'put'))
    assert.ok(changes.some(c => c.table === 'items' && c.key === 'k2' && c.operation === 'deleted'))

    await domain.close()
    assert.throws(() => items.get('good'), err => err instanceof DomainError && err.code === 'closed')
    await assert.rejects(() => items.put('k4', { title: 'four', count: 4 }), err => err instanceof DomainError && err.code === 'closed')

    // Reopen preserves durable state
    const reopened = await facility.open(spec)
    assert.deepEqual(reopened.table('items').get('good'), { title: 'ok', count: 12 })
    assert.deepEqual(reopened.global.get(), { revision: 5 })
    await reopened.close()
  })

  test('enforces SAFE_PER_RECORD_KEY_RE on per-record layout writes while allowing arbitrary keys on single layout', async () => {
    assert.equal(SAFE_PER_RECORD_KEY_RE.test('rcpt_0123456789abcdef_AZ-09'), true)
    assert.equal(SAFE_PER_RECORD_KEY_RE.test('sess:http_post:hash:abc'), false)
    assert.equal(SAFE_PER_RECORD_KEY_RE.test('mcp__srv__v1.search'), false)
    assert.equal(SAFE_PER_RECORD_KEY_RE.test('a/b'), false)
    assert.throws(
      () => assertSafePerRecordKey('bunny_test_domain', 'a/b'),
      /unit 'bunny_test_domain': per-record key 'a\/b' is not path-safe \(must match \/\^\[a-zA-Z0-9_-\]\+\$\/\)/,
    )

    const facility = createInMemoryDomainFacility()
    const perRecordDomain = await facility.open(spec)
    const perRecordItems = perRecordDomain.table('items')
    await perRecordItems.put('valid_key-1', { title: 'safe', count: 1 })

    const unsafeKeys = [
      'sess:http_post:hash:0123456789abcdef',
      'mcp__srv__v1.search',
      'a/b',
    ]
    for (const unsafeKey of unsafeKeys) {
      await assert.rejects(
        () => perRecordItems.put(unsafeKey, { title: 'bad', count: 1 }),
        err => err instanceof Error && err.message === `unit 'bunny_test_domain': per-record key '${unsafeKey}' is not path-safe (must match /^[a-zA-Z0-9_-]+$/)`,
      )
      await assert.rejects(
        () => perRecordItems.update(unsafeKey, cur => cur),
        err => err instanceof Error && err.message === `unit 'bunny_test_domain': per-record key '${unsafeKey}' is not path-safe (must match /^[a-zA-Z0-9_-]+$/)`,
      )
      await assert.rejects(
        () => perRecordItems.delete(unsafeKey),
        err => err instanceof Error && err.message === `unit 'bunny_test_domain': per-record key '${unsafeKey}' is not path-safe (must match /^[a-zA-Z0-9_-]+$/)`,
      )
      await assert.rejects(
        () => perRecordItems.deleteMany(['valid_key-1', unsafeKey]),
        err => err instanceof Error && err.message === `unit 'bunny_test_domain': per-record key '${unsafeKey}' is not path-safe (must match /^[a-zA-Z0-9_-]+$/)`,
      )
    }
    // Atomic rejection in deleteMany left valid_key-1 intact
    assert.deepEqual(perRecordItems.get('valid_key-1'), { title: 'safe', count: 1 })
    await perRecordDomain.close()

    // 'single' layout (and default layout) still permits arbitrary colon/dot/slash keys
    const singleSpec = defineDomain({
      name: 'bunny_single_domain',
      version: 1,
      layout: 'single',
      tables: {
        items: domainTable(zod.object({ title: zod.string(), count: zod.number() })),
      },
    })
    const singleDomain = await facility.open(singleSpec)
    const singleItems = singleDomain.table('items')
    for (const key of unsafeKeys) {
      await singleItems.put(key, { title: key, count: 1 })
      assert.equal(singleItems.get(key)?.count, 1)
      await singleItems.update(key, cur => ({ ...cur, count: 2 }))
      assert.equal(singleItems.get(key)?.count, 2)
    }
    assert.equal(await singleItems.delete(unsafeKeys[0]), true)
    assert.equal(await singleItems.deleteMany(unsafeKeys.slice(1)), 2)
    assert.equal(singleItems.size, 0)
    await singleDomain.close()
  })
})

describe('mock DSH services', () => {
  test('tools service enforces scoping, restrict, monotonic guards, and frozen arguments', async () => {
    const harness = createFullMockHarness()
    const { ctx, tools, agents } = harness
    let changeCount = 0
    ctx.on('tools/change', () => { changeCount += 1 })

    tools.register({
      name: 'read',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      async execute(args) { return { content: `read:${args.path}` } },
    })
    tools.register({
      name: 'write',
      description: 'Write a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      async execute(args) { return { written: args.path } },
    })
    assert.equal(changeCount, 2)

    // Unscoped restrict throws
    assert.throws(() => tools.restrict({ deny: ['write'] }), /requires a scoped context/)

    const child = agents.createMockAgent({ header: { origin: 'subagent', delegationDepth: 1 } })
    child.ctx.tools.restrict({ allow: ['read'] })
    assert.deepEqual(tools.getAll(child).map(t => t.name), ['read'])

    // Hidden tool fails as UNKNOWN_TOOL
    const hiddenRes = await tools.executeTool({
      callId: 'c1',
      name: 'write',
      arguments: { path: '/a' },
      agent: child,
      signal: new AbortController().signal,
    })
    assert.equal(hiddenRes.isError, true)
    assert.equal(hiddenRes.error.info?.code, 'UNKNOWN_TOOL')

    // Pre-execute receives deep-frozen arguments (mutation throws)
    ctx.on('tools/pre-execute', async (exec, next) => {
      assert.throws(() => { exec.arguments.path = '/hacked' }, TypeError)
      return next()
    })

    const okRes = await tools.executeTool({
      callId: 'c2',
      name: 'read',
      arguments: { path: '/a' },
      agent: child,
      signal: new AbortController().signal,
    })
    assert.equal(okRes.isError, false)
    assert.deepEqual(okRes.value, { content: 'read:/a' })

    // Monotonic guard blocks even if pre-execute allows
    const disposeGuard = tools.guard(exec => (exec.name === 'read' ? { reason: 'guarded', info: { name: 'Guard', code: 'GUARDED' } } : undefined))
    const guardedRes = await tools.executeTool({
      callId: 'c3',
      name: 'read',
      arguments: { path: '/a' },
      agent: child,
      signal: new AbortController().signal,
    })
    assert.equal(guardedRes.isError, true)
    assert.equal(guardedRes.error.message, 'guarded')
    disposeGuard()
  })

  test('systemPrompt, tokenMeter, llm, pruner, compaction, subagents, sandboxPolicy, workspaceChanges, im, agentTeams', async () => {
    const h = createFullMockHarness()

    // SystemPrompt assemble vs refreshContext
    let ledgerText = 'v1'
    h.systemPrompt.section({ name: 'sec', order: h.systemPrompt.getSectionOrder('PLAN_POLICY'), text: () => `sec:${ledgerText}` })
    h.systemPrompt.context({ name: 'ctx', order: h.systemPrompt.getContextOrder('SANDBOX_POLICY'), text: () => `ctx:${ledgerText}` })
    const assembly = await h.systemPrompt.assemble()
    assert.equal(assembly.sections[0].text, 'sec:v1')
    assert.equal(assembly.contexts[0].text, 'ctx:v1')
    ledgerText = 'v2'
    await h.systemPrompt.refreshContext(assembly)
    assert.equal(assembly.sections[0].text, 'sec:v1')
    assert.equal(assembly.contexts[0].text, 'ctx:v2')

    // TokenMeter + LLM + ToolResultPruner + Compaction
    const leadHandle = await h.agents.create({ sessionId: 'lead-1', meta: { cwd: '/repo' } })
    const lead = leadHandle.agent
    h.tokenMeter.setTotalTokens(61_000, lead.id)
    h.llm.setDefaultContextWindow(100_000, 0)
    assert.equal(h.tokenMeter.measure(lead.session).totalTokens, 61_000)
    assert.equal((await h.llm.resolveModelInfo('mock', 'mock')).context?.contextWindow, 100_000)
    h.toolResultPruner.pruneSession(lead.session)
    assert.equal(h.toolResultPruner.calls.length, 1)
    await h.compaction.compactRegion(1, 3, lead)
    assert.equal(h.compaction.calls.length, 1)

    // Subagents & depth limit
    const activation = await h.subagents.startActivation({
      provider: 'spawn',
      label: 'seat-a',
      name: 'seat-a',
      prompt: [{ type: 'text', text: 'do task' }],
      parent: lead,
      signal: new AbortController().signal,
      delivery: 'caller',
    })
    const outcome = await activation.result
    assert.equal(outcome.stopReason, 'completed')
    assert.equal((await h.subagents.listDescendants(lead.id)).length, 1)
    const childAgent = h.agents.get(activation.childId)
    assert.equal(delegationDepthOf(childAgent), 1)
    await assert.rejects(() => h.subagents.startActivation({
      provider: 'spawn',
      label: 'grandchild',
      prompt: [{ type: 'text', text: 'illegal depth 2' }],
      parent: childAgent,
      signal: new AbortController().signal,
      delivery: 'caller',
    }), /exceeds maxDepth/)

    // SandboxPolicy per-session writable roots & disposal cleanup
    const disposeRoot = childAgent.ctx.sandboxPolicy.registerWritableRoot(childAgent.session, '/repo/pkg-a')
    assert.deepEqual(h.sandboxPolicy.resolve({ session: childAgent.session }).additionalWritableRoots, ['/repo/pkg-a'])
    disposeRoot()
    assert.equal(h.sandboxPolicy.resolve({ session: childAgent.session }).additionalWritableRoots, undefined)

    // WorkspaceChanges
    h.workspaceChanges.setSummary(lead.id, 1, {
      turn: 1,
      cwd: '/repo',
      files: [{ path: 'a.ts', display: 'a.ts', added: 2, deleted: 0 }],
      total: 1,
      added: 2,
      deleted: 0,
    })
    assert.equal(h.workspaceChanges.summary(lead.id, 1)?.total, 1)

    // IM waterfall interception
    h.ctx.on('im/send-markdown', async (mdCtx, next) => {
      if (mdCtx.text.includes('BLOCK')) return { status: 'dropped', error: 'blocked by gate' }
      return next()
    })
    const blocked = await h.im.sendMarkdown('bot|chat1', 'BLOCK secret')
    assert.equal(blocked.status, 'dropped')
    const sent = await h.im.sendMarkdown('bot|chat1', 'hello world', { operationId: 'op-1' })
    assert.equal(sent.status, 'sent')
    assert.equal(h.im.getReceipt('op-1')?.status, 'confirmed')

    // AgentTeams
    await h.agentTeams.setEnabled(lead, true)
    assert.equal(h.agentTeams.isEnabled(lead), true)
    const task = await h.agentTeams.createTask(lead, { subject: 'Build A', writeScopes: ['packages/a'] })
    assert.equal(task.revision, 1)
    const updated = await h.agentTeams.updateTask(lead, { id: task.id, expectedRevision: 1, status: 'in_progress' })
    assert.equal(updated.revision, 2)
    assert.equal(updated.status, 'in_progress')

    await activation.dispose()
    await leadHandle.dispose()
  })
})
