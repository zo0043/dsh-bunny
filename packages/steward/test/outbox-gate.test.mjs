import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createFullMockHarness,
  createMockContext,
  createInMemoryDomainFacility,
  createMockToolsService,
  createMockSystemPrompt,
  createMockTokenMeter,
  createMockLlm,
  createMockSessions,
  createMockAgents,
  volatile,
} from '@dsh-bunny/test-utils'
import { apply as applyState } from '@dsh-bunny/state'
import {
  apply,
  BUNNY_STEWARD_ERROR_NAME,
  CODE_OUTBOX_L2_DENIED,
  CODE_OUTBOX_UNVERIFIED,
  isMemoryPruneDryRun,
  isPrivilegedAdminToolCall,
  LOCAL_L0_TOOL_PATTERNS,
  matchesToolGlob,
  PRIVILEGED_ADMIN_TOOLS,
} from '../dist/index.js'

function registerEchoTool(tools, toolName) {
  let invocations = 0
  tools.register({
    name: toolName,
    description: `Mock tool ${toolName}`,
    parameters: { type: 'object', properties: {} },
    async execute(args) {
      invocations += 1
      return { tool: toolName, invocations, args }
    },
  })
  return () => invocations
}

test('Outbox L0 local tools allow, L1 outbound tools ask with localized displayReason, L2 denies with structured error', async () => {
  const harness = createFullMockHarness()
  await applyState(harness.ctx)

  const outboxDefaultLevel = volatile('L1')
  const outboxToolOverrides = volatile({
    'webhook_*': 'L2',
    'mcp__github__*': 'L0',
    'mcp__*': 'L2',
  })
  apply(harness.ctx, { outboxDefaultLevel, outboxToolOverrides })

  const agent = harness.agents.createMockAgent({ id: 'sess-outbox' })
  const controller = new AbortController()

  const readCount = registerEchoTool(harness.tools, 'read')
  const presentCount = registerEchoTool(harness.tools, 'present')
  const webhookCount = registerEchoTool(harness.tools, 'webhook_deploy')
  const ghCount = registerEchoTool(harness.tools, 'mcp__github__list_prs')
  const slackCount = registerEchoTool(harness.tools, 'mcp__slack__post_message')

  // L0 built-in local tools run without approval (including real @dsh-bunny/state's bunny_ledger_read!)
  const readRes = await harness.tools.executeTool({
    callId: 'c-read',
    name: 'read',
    arguments: { path: '/workspace/a.ts' },
    agent,
    signal: controller.signal,
  })
  assert.equal(readRes.isError, false)
  assert.equal(readCount(), 1)

  const ledgerRes = await harness.tools.executeTool({
    callId: 'c-ledger',
    name: 'bunny_ledger_read',
    arguments: {},
    agent,
    signal: controller.signal,
  })
  assert.equal(ledgerRes.isError, false)

  // Specific glob override `mcp__github__*` -> L0 beats broader `mcp__*` -> L2
  const ghRes = await harness.tools.executeTool({
    callId: 'c-gh',
    name: 'mcp__github__list_prs',
    arguments: {},
    agent,
    signal: controller.signal,
  })
  assert.equal(ghRes.isError, false)
  assert.equal(ghCount(), 1)

  // Broader glob override `mcp__*` -> L2 denies with BunnyStewardError / BUNNY_OUTBOX_L2_DENIED
  const slackRes = await harness.tools.executeTool({
    callId: 'c-slack',
    name: 'mcp__slack__post_message',
    arguments: { text: 'hi' },
    agent,
    signal: controller.signal,
  })
  assert.equal(slackRes.isError, true)
  assert.equal(slackRes.error.info.name, BUNNY_STEWARD_ERROR_NAME)
  assert.equal(slackRes.error.info.code, CODE_OUTBOX_L2_DENIED)
  assert.equal(slackCount(), 0)

  // Glob override `webhook_*` -> L2 denies
  const webhookRes = await harness.tools.executeTool({
    callId: 'c-wh',
    name: 'webhook_deploy',
    arguments: {},
    agent,
    signal: controller.signal,
  })
  assert.equal(webhookRes.isError, true)
  assert.equal(webhookRes.error.info.code, CODE_OUTBOX_L2_DENIED)
  assert.equal(webhookCount(), 0)

  // Default L1 on `present` (no evidence recorded yet) returns `ask` with en + zh displayReason
  const capturedAsks = []
  harness.tools.setApprovalHandler((exec, decision) => {
    capturedAsks.push({ tool: exec.name, decision })
    return 'allowed-once'
  })

  const presentRes = await harness.tools.executeTool({
    callId: 'c-present',
    name: 'present',
    arguments: { path: '/workspace/report.md' },
    agent,
    signal: controller.signal,
  })
  assert.equal(presentRes.isError, false)
  assert.equal(presentCount(), 1)
  assert.equal(capturedAsks.length, 1)
  assert.equal(capturedAsks[0].decision.kind, 'ask')
  assert.equal(typeof capturedAsks[0].decision.displayReason.en, 'string')
  assert.equal(typeof capturedAsks[0].decision.displayReason.zh, 'string')

  // Live volatile update: switch `outboxDefaultLevel` to 'L2' -> `present` now denied
  outboxDefaultLevel.set('L2')
  const presentL2 = await harness.tools.executeTool({
    callId: 'c-present-l2',
    name: 'present',
    arguments: { path: '/workspace/report.md' },
    agent,
    signal: controller.signal,
  })
  assert.equal(presentL2.isError, true)
  assert.equal(presentL2.error.info.code, CODE_OUTBOX_L2_DENIED)
  assert.equal(presentCount(), 1)

  // Glob utility sanity
  assert.equal(matchesToolGlob('http_post_json', 'http_post*'), true)
  assert.equal(matchesToolGlob('http_get', 'http_post*'), false)
})

test('Outbox verification gate blocks deliverable tools with evidencePaths until verificationStatus is passed', async () => {
  const harness = createFullMockHarness()
  await applyState(harness.ctx)

  const requireVerification = volatile(true)
  apply(harness.ctx, {
    outboxDefaultLevel: 'L0',
    requireVerificationBeforeOutboxDeliverable: requireVerification,
  })

  const state = harness.ctx.get('bunnyState')
  const agent = harness.agents.createMockAgent({ id: 'sess-verify-gate' })
  const controller = new AbortController()

  const presentCount = registerEchoTool(harness.tools, 'present')
  const imSendCount = registerEchoTool(harness.tools, 'im_send')

  // Record evidence while verificationStatus is still 'unverified'
  await state.recordEvidence(agent.session.id, '/workspace/dist/output.js')

  const deniedPresent = await harness.tools.executeTool({
    callId: 'c-unverified-present',
    name: 'present',
    arguments: { path: '/workspace/dist/output.js' },
    agent,
    signal: controller.signal,
  })
  assert.equal(deniedPresent.isError, true)
  assert.equal(deniedPresent.error.info.name, BUNNY_STEWARD_ERROR_NAME)
  assert.equal(deniedPresent.error.info.code, CODE_OUTBOX_UNVERIFIED)
  assert.equal(presentCount(), 0)

  const deniedImSend = await harness.tools.executeTool({
    callId: 'c-unverified-im',
    name: 'im_send',
    arguments: { text: 'All done!' },
    agent,
    signal: controller.signal,
  })
  assert.equal(deniedImSend.isError, true)
  assert.equal(deniedImSend.error.info.code, CODE_OUTBOX_UNVERIFIED)
  assert.equal(imSendCount(), 0)

  // Still denied when verificationStatus is 'failed'
  await state.setVerificationStatus(agent.session.id, 'failed', 'Lint error')
  const deniedFailed = await harness.tools.executeTool({
    callId: 'c-failed-present',
    name: 'present',
    arguments: { path: '/workspace/dist/output.js' },
    agent,
    signal: controller.signal,
  })
  assert.equal(deniedFailed.isError, true)
  assert.equal(deniedFailed.error.info.code, CODE_OUTBOX_UNVERIFIED)

  // Once verification passes, deliverable tools proceed!
  await state.setVerificationStatus(agent.session.id, 'passed')
  const allowedPresent = await harness.tools.executeTool({
    callId: 'c-passed-present',
    name: 'present',
    arguments: { path: '/workspace/dist/output.js' },
    agent,
    signal: controller.signal,
  })
  assert.equal(allowedPresent.isError, false)
  assert.equal(presentCount(), 1)

  // Reset to unverified, then disable gate via volatile handle -> allowed immediately
  await state.setVerificationStatus(agent.session.id, 'unverified')
  requireVerification.set(false)
  const allowedBypass = await harness.tools.executeTool({
    callId: 'c-bypass-im',
    name: 'im_send',
    arguments: { text: 'Sent with gate disabled' },
    agent,
    signal: controller.signal,
  })
  assert.equal(allowedBypass.isError, false)
  assert.equal(imSendCount(), 1)
})

test('Delegated subagent passes through L1 via next() for hive approval relay, while still enforcing L2 and unverified denials', async () => {
  const harness = createFullMockHarness()
  await applyState(harness.ctx)
  apply(harness.ctx, {
    outboxDefaultLevel: 'L1',
    outboxToolOverrides: { 'webhook_*': 'L2' },
  })

  const state = harness.ctx.get('bunnyState')
  const subagent = harness.agents.createMockAgent({
    id: 'sess-child-1',
    header: { origin: 'subagent', delegationDepth: 1, parentSession: 'sess-root' },
  })
  const controller = new AbortController()

  registerEchoTool(harness.tools, 'http_post')
  registerEchoTool(harness.tools, 'webhook_push')
  registerEchoTool(harness.tools, 'present')

  // Simulate @dsh-bunny/hive downstream approval relay observing the pass-through
  const relayObserved = []
  harness.ctx.on('tools/pre-execute', async (exec, next) => {
    relayObserved.push(exec.name)
    return next()
  })

  // Fail loudly if MockToolsService ever receives `{ kind: 'ask' }` for subagent!
  harness.tools.setApprovalHandler(() => {
    throw new Error('subagent must not receive raw { kind: "ask" } from steward')
  })

  const resL1 = await harness.tools.executeTool({
    callId: 'c-sub-l1',
    name: 'http_post',
    arguments: { url: 'https://example.com' },
    agent: subagent,
    signal: controller.signal,
  })
  assert.equal(resL1.isError, false)
  assert.deepEqual(relayObserved, ['http_post'])

  // L2 still denies subagents
  const resL2 = await harness.tools.executeTool({
    callId: 'c-sub-l2',
    name: 'webhook_push',
    arguments: {},
    agent: subagent,
    signal: controller.signal,
  })
  assert.equal(resL2.isError, true)
  assert.equal(resL2.error.info.code, CODE_OUTBOX_L2_DENIED)

  // Unverified deliverable still denies subagents
  await state.recordEvidence(subagent.session.id, '/workspace/sub.txt')
  const resUnverified = await harness.tools.executeTool({
    callId: 'c-sub-unverified',
    name: 'present',
    arguments: {},
    agent: subagent,
    signal: controller.signal,
  })
  assert.equal(resUnverified.isError, true)
  assert.equal(resUnverified.error.info.code, CODE_OUTBOX_UNVERIFIED)
})

test('Optional IM waterfall gating blocks im/send-markdown and im/publish on L2 or unverified deliverables, and works when IM is absent', async () => {
  // Part A: with IM mounted
  const harness = createFullMockHarness()
  await applyState(harness.ctx)

  const overrides = volatile({})
  apply(harness.ctx, {
    outboxDefaultLevel: 'L1',
    outboxToolOverrides: overrides,
    requireVerificationBeforeOutboxDeliverable: true,
  })

  const state = harness.ctx.get('bunnyState')
  const sessionId = 'sess-im-gate'

  // Unverified deliverable with evidence -> im.sendMarkdown & im.send dropped
  await state.recordEvidence(sessionId, '/workspace/deliverable.pdf')
  const droppedMd = await harness.im.sendMarkdown('lark|c1', '# Final Report', { session: sessionId })
  assert.equal(droppedMd.status, 'failed')
  assert.equal(droppedMd.dropped, true)
  assert.match(droppedMd.error, /BUNNY_OUTBOX_UNVERIFIED/)
  assert.equal(harness.im.sentMessages.length, 0)

  const droppedPublish = await harness.im.send('lark|c1', 'Final Report', { session: sessionId })
  assert.equal(droppedPublish.status, 'failed')
  assert.equal(droppedPublish.dropped, true)
  assert.match(droppedPublish.error, /BUNNY_OUTBOX_UNVERIFIED/)
  assert.equal(harness.im.sentMessages.length, 0)

  // Verification passes -> allowed!
  await state.setVerificationStatus(sessionId, 'passed')
  const okMd = await harness.im.sendMarkdown('lark|c1', '# Verified Report', { session: sessionId })
  assert.equal(okMd.status, 'sent')
  assert.equal(harness.im.sentMessages.length, 1)

  // Override `im/send-markdown` to L2 -> dropped with BUNNY_OUTBOX_L2_DENIED
  overrides.set({ 'im/send-markdown': 'L2' })
  const l2Md = await harness.im.sendMarkdown('lark|c1', '# Blocked by L2', { session: sessionId })
  assert.equal(l2Md.status, 'failed')
  assert.equal(l2Md.dropped, true)
  assert.match(l2Md.error, /BUNNY_OUTBOX_L2_DENIED/)
  assert.equal(harness.im.sentMessages.length, 1)

  // Real DSH shape (`options: { session }` on waterfall payload) also supported directly
  const realDshShapeRes = await harness.ctx.waterfall(
    'im/publish',
    { chat: 'lark|c1', content: 'hi', options: { session: 'sess-real-dsh' }, final: true },
    async () => ({ status: 'confirmed' }),
  )
  assert.equal(realDshShapeRes.status, 'confirmed')

  await state.recordEvidence('sess-real-dsh', '/workspace/a.md')
  const realDshBlocked = await harness.ctx.waterfall(
    'im/publish',
    { chat: 'lark|c1', content: 'hi', options: { session: 'sess-real-dsh' }, final: true },
    async () => ({ status: 'confirmed' }),
  )
  assert.equal(realDshBlocked.status, 'failed')
  assert.equal(realDshBlocked.dropped, true)
  assert.match(realDshBlocked.error, /BUNNY_OUTBOX_UNVERIFIED/)

  // Part B: without IM service mounted (must activate cleanly without throwing)
  const minCtx = createMockContext()
  minCtx.provide('storageDomain', createInMemoryDomainFacility(minCtx))
  minCtx.provide('tools', createMockToolsService(minCtx))
  minCtx.provide('systemPrompt', createMockSystemPrompt(minCtx))
  minCtx.provide('tokenMeter', createMockTokenMeter())
  minCtx.provide('llm', createMockLlm())
  const sessions = createMockSessions(minCtx)
  minCtx.provide('sessions', sessions)
  minCtx.provide('agents', createMockAgents(minCtx, sessions))
  await applyState(minCtx)
  apply(minCtx)
  assert.equal(minCtx.listenerCount('im/send-markdown'), 0)
  assert.equal(minCtx.listenerCount('im/publish'), 0)

  // Part C: Cordis 4.2 real runtime returns a Fiber object `{ dispose() }` from `ctx.inject()`
  const fiberHarness = createFullMockHarness()
  await applyState(fiberHarness.ctx)
  let fiberDisposed = 0
  const origInject = fiberHarness.ctx.inject.bind(fiberHarness.ctx)
  const fiberCtx = new Proxy(fiberHarness.ctx, {
    get(target, prop, receiver) {
      if (prop === 'inject') {
        return (deps, cb) => {
          const cleanup = origInject(deps, cb)
          return {
            dispose() {
              fiberDisposed += 1
              cleanup()
            },
          }
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  apply(fiberCtx)
  assert.equal(fiberHarness.ctx.listenerCount('im/send-markdown'), 1)
  assert.equal(fiberHarness.ctx.listenerCount('im/before-send'), 1)
  await fiberHarness.ctx.dispose()
  assert.equal(fiberDisposed, 1)
  assert.equal(fiberHarness.ctx.listenerCount('im/send-markdown'), 0)
  assert.equal(fiberHarness.ctx.listenerCount('im/publish'), 0)
  assert.equal(fiberHarness.ctx.listenerCount('im/before-send'), 0)
})

test('DSH 0.3 IM compatibility: im/before-send gates unverified deliverables and L2 overrides identically to DSH 0.4', async () => {
  const harness = createFullMockHarness({ dshVersion: '0.3' })
  assert.equal(typeof harness.im.sendMarkdown, 'undefined', 'DSH 0.3 IM must not expose sendMarkdown')
  await applyState(harness.ctx)

  const overrides = volatile({})
  apply(harness.ctx, {
    outboxDefaultLevel: 'L1',
    outboxToolOverrides: overrides,
    requireVerificationBeforeOutboxDeliverable: true,
  })

  const state = harness.ctx.get('bunnyState')
  const sessionId = 'sess-im-03-gate'

  // Unverified deliverable with evidence -> im.send triggers im/before-send and drops!
  await state.recordEvidence(sessionId, '/workspace/report-03.md')
  const droppedUnverified = await harness.im.send('lark|c1', 'Unverified Report', { session: sessionId })
  assert.equal(droppedUnverified.status, 'failed')
  assert.equal(droppedUnverified.dropped, true)
  assert.match(droppedUnverified.error, /BUNNY_OUTBOX_UNVERIFIED/)
  assert.equal(harness.im.sentMessages.length, 0)

  // Verification passes -> allowed and confirmed!
  await state.setVerificationStatus(sessionId, 'passed')
  const okSend = await harness.im.send('lark|c1', 'Verified Report', { session: sessionId })
  assert.equal(okSend.status, 'confirmed')
  assert.equal(harness.im.sentMessages.length, 1)

  // Override `im/before-send` to L2 -> dropped with BUNNY_OUTBOX_L2_DENIED
  overrides.set({ 'im/before-send': 'L2' })
  const l2Dropped = await harness.im.send('lark|c1', 'Blocked by L2', { session: sessionId })
  assert.equal(l2Dropped.status, 'failed')
  assert.equal(l2Dropped.dropped, true)
  assert.match(l2Dropped.error, /BUNNY_OUTBOX_L2_DENIED/)
  assert.equal(harness.im.sentMessages.length, 1)

  await harness.ctx.dispose()
  assert.equal(harness.ctx.listenerCount('im/before-send'), 0)
})

test('P0-1: privileged admin tools require L1 ask at depth 0 and L2 hard-deny for subagents, while read-only tools stay L0', async () => {
  // Verify LOCAL_L0_TOOL_PATTERNS narrowed away from wildcards
  assert.equal(LOCAL_L0_TOOL_PATTERNS.includes('bunny_mcp_*'), false)
  assert.equal(LOCAL_L0_TOOL_PATTERNS.includes('bunny_outbound_reconcile'), false)
  assert.equal(LOCAL_L0_TOOL_PATTERNS.includes('bunny_mcp_trust_diff'), true)
  assert.equal(LOCAL_L0_TOOL_PATTERNS.includes('bunny_context_offload'), true)
  assert.equal(LOCAL_L0_TOOL_PATTERNS.includes('bunny_context_recall'), true)
  assert.equal(LOCAL_L0_TOOL_PATTERNS.includes('hive_room_status'), true)

  const harness = createFullMockHarness()
  await applyState(harness.ctx)

  const overrides = volatile({})
  // Even when outboxDefaultLevel is L0, privileged admin tools MUST stay L1 at depth 0!
  apply(harness.ctx, {
    outboxDefaultLevel: 'L0',
    outboxToolOverrides: overrides,
  })

  const rootAgent = harness.agents.createMockAgent({ id: 'sess-p0-1-root' })
  const subagentByOrigin = harness.agents.createMockAgent({
    id: 'sess-p0-1-sub-origin',
    header: { origin: 'subagent', delegationDepth: 1, parentSession: 'sess-p0-1-root' },
  })
  const subagentByDepth = harness.agents.createMockAgent({
    id: 'sess-p0-1-sub-depth',
    header: { origin: 'user', delegationDepth: 1, parentSession: 'sess-p0-1-root' },
  })
  const controller = new AbortController()

  const approveCount = registerEchoTool(harness.tools, 'bunny_mcp_approve_change')
  const reconcileCount = registerEchoTool(harness.tools, 'bunny_outbound_reconcile')
  const diffCount = registerEchoTool(harness.tools, 'bunny_mcp_trust_diff')
  const hiveStatusCount = registerEchoTool(harness.tools, 'hive_room_status')

  const capturedAsks = []
  harness.tools.setApprovalHandler((exec, decision) => {
    capturedAsks.push({ tool: exec.name, args: exec.arguments, decision })
    return 'allowed-once'
  })

  // 1. Read-only tools stay L0 (no ask) for both root and subagents
  for (const [name, args] of [
    ['bunny_mcp_trust_diff', {}],
    ['bunny_outbound_reconcile', { action: 'list' }],
    ['bunny_context_offload', { title: 't', summary: 's', content: 'c' }],
    ['bunny_context_recall', { artifactId: 'missing-id' }],
    ['hive_room_status', {}],
  ]) {
    const resRoot = await harness.tools.executeTool({
      callId: `c-ro-root-${name}`,
      name,
      arguments: args,
      agent: rootAgent,
      signal: controller.signal,
    })
    assert.equal(resRoot.isError, false, `expected L0 allow for root ${name}`)

    const resSub = await harness.tools.executeTool({
      callId: `c-ro-sub-${name}`,
      name,
      arguments: args,
      agent: subagentByOrigin,
      signal: controller.signal,
    })
    assert.equal(resSub.isError, false, `expected L0 allow for subagent ${name}`)
  }
  assert.equal(capturedAsks.length, 0)
  assert.equal(diffCount(), 2)
  assert.equal(reconcileCount(), 2)
  assert.equal(hiveStatusCount(), 2)

  // 2. Top-level privileged admin calls require L1 ask
  const approveRoot = await harness.tools.executeTool({
    callId: 'c-approve-root',
    name: 'bunny_mcp_approve_change',
    arguments: { toolName: 'mcp__srv__send' },
    agent: rootAgent,
    signal: controller.signal,
  })
  assert.equal(approveRoot.isError, false)
  assert.equal(approveCount(), 1)
  assert.equal(capturedAsks.length, 1)
  assert.equal(capturedAsks[0].decision.kind, 'ask')

  const resolveExplicitRoot = await harness.tools.executeTool({
    callId: 'c-resolve-explicit-root',
    name: 'bunny_outbound_reconcile',
    arguments: { action: 'resolve', key: 'op-1', resolution: 'reset' },
    agent: rootAgent,
    signal: controller.signal,
  })
  assert.equal(resolveExplicitRoot.isError, false)
  assert.equal(capturedAsks.length, 2)
  assert.equal(capturedAsks[1].decision.kind, 'ask')

  const resolveInferredRoot = await harness.tools.executeTool({
    callId: 'c-resolve-inferred-root',
    name: 'bunny_outbound_reconcile',
    arguments: { key: 'op-2', resolution: 'failed' },
    agent: rootAgent,
    signal: controller.signal,
  })
  assert.equal(resolveInferredRoot.isError, false)
  assert.equal(capturedAsks.length, 3)
  assert.equal(capturedAsks[2].decision.kind, 'ask')

  // 3. Delegated subagents (both origin==='subagent' AND delegationDepth>=1) get L2 HARD DENY
  for (const sub of [subagentByOrigin, subagentByDepth]) {
    const subApprove = await harness.tools.executeTool({
      callId: `c-sub-approve-${sub.id}`,
      name: 'bunny_mcp_approve_change',
      arguments: { toolName: 'mcp__srv__send' },
      agent: sub,
      signal: controller.signal,
    })
    assert.equal(subApprove.isError, true)
    assert.equal(subApprove.error.info.code, CODE_OUTBOX_L2_DENIED)

    const subResolve = await harness.tools.executeTool({
      callId: `c-sub-resolve-${sub.id}`,
      name: 'bunny_outbound_reconcile',
      arguments: { action: 'resolve', key: 'op-1', resolution: 'reset' },
      agent: sub,
      signal: controller.signal,
    })
    assert.equal(subResolve.isError, true)
    assert.equal(subResolve.error.info.code, CODE_OUTBOX_L2_DENIED)

    const subResolveInferred = await harness.tools.executeTool({
      callId: `c-sub-resolve-inf-${sub.id}`,
      name: 'bunny_outbound_reconcile',
      arguments: { key: 'op-1', resolution: 'committed' },
      agent: sub,
      signal: controller.signal,
    })
    assert.equal(subResolveInferred.isError, true)
    assert.equal(subResolveInferred.error.info.code, CODE_OUTBOX_L2_DENIED)
  }
  assert.equal(capturedAsks.length, 3)

  // 4. outboxToolOverrides allows top-level testing override, while subagents remain HARD DENIED
  overrides.set({
    bunny_mcp_approve_change: 'L0',
    bunny_outbound_reconcile: 'L0',
  })
  const overrideRoot = await harness.tools.executeTool({
    callId: 'c-override-root',
    name: 'bunny_mcp_approve_change',
    arguments: { toolName: 'mcp__srv__send' },
    agent: rootAgent,
    signal: controller.signal,
  })
  assert.equal(overrideRoot.isError, false)
  assert.equal(capturedAsks.length, 3, 'override L0 should skip ask for top-level session')

  const overrideSub = await harness.tools.executeTool({
    callId: 'c-override-sub',
    name: 'bunny_mcp_approve_change',
    arguments: { toolName: 'mcp__srv__send' },
    agent: subagentByOrigin,
    signal: controller.signal,
  })
  assert.equal(overrideSub.isError, true)
  assert.equal(overrideSub.error.info.code, CODE_OUTBOX_L2_DENIED)
})

test('P0-3: Turn-2 file edit invalidates prior verificationStatus and blocks present/im via isVerificationCurrent', async () => {
  const harness = createFullMockHarness()
  await applyState(harness.ctx)
  apply(harness.ctx, {
    outboxDefaultLevel: 'L0',
    requireVerificationBeforeOutboxDeliverable: true,
  })

  const state = harness.ctx.get('bunnyState')
  const agent = harness.agents.createMockAgent({ id: 'sess-p0-3-stale' })
  const controller = new AbortController()
  const presentCount = registerEchoTool(harness.tools, 'present')

  // Turn 1: file mutation -> blocked before verification
  await state.recordMutation(agent.session.id, ['/workspace/report.txt'])
  const t1Blocked = await harness.tools.executeTool({
    callId: 'c-t1-blocked',
    name: 'present',
    arguments: { path: '/workspace/report.txt' },
    agent,
    signal: controller.signal,
  })
  assert.equal(t1Blocked.isError, true)
  assert.equal(t1Blocked.error.info.code, CODE_OUTBOX_UNVERIFIED)
  assert.match(t1Blocked.error.message, /mutationRevision=1/)
  assert.match(t1Blocked.error.message, /verifiedAtRevision=-1/)

  // Turn 1: verification passes at revision 1 -> present allowed
  await state.setVerificationStatus(agent.session.id, 'passed')
  assert.equal(state.isVerificationCurrent(agent.session.id), true)
  const t1Allowed = await harness.tools.executeTool({
    callId: 'c-t1-allowed',
    name: 'present',
    arguments: { path: '/workspace/report.txt' },
    agent,
    signal: controller.signal,
  })
  assert.equal(t1Allowed.isError, false)
  assert.equal(presentCount(), 1)

  // Turn 2: edit SAME file again -> mutationRevision increments to 2 -> verification is stale!
  await state.recordMutation(agent.session.id, ['/workspace/report.txt'])
  assert.equal(state.isVerificationCurrent(agent.session.id), false)
  const t2Blocked = await harness.tools.executeTool({
    callId: 'c-t2-blocked',
    name: 'present',
    arguments: { path: '/workspace/report.txt' },
    agent,
    signal: controller.signal,
  })
  assert.equal(t2Blocked.isError, true)
  assert.equal(t2Blocked.error.info.code, CODE_OUTBOX_UNVERIFIED)
  assert.match(t2Blocked.error.message, /mutationRevision=2/)
  assert.equal(presentCount(), 1)

  // IM publish is also blocked until Turn 2 re-verification passes
  const t2ImBlocked = await harness.im.sendMarkdown('lark|c1', 'Turn 2 report', { session: agent.session.id })
  assert.equal(t2ImBlocked.status, 'failed')
  assert.equal(t2ImBlocked.dropped, true)
  assert.match(t2ImBlocked.error, /BUNNY_OUTBOX_UNVERIFIED/)
  assert.match(t2ImBlocked.error, /mutationRevision=2/)

  // Even if verificationStatus were 'passed' at stale revision 1 (verifiedAtRevision=1 vs mutationRevision=2),
  // isVerificationCurrent still blocks present!
  await state.setVerificationStatus(agent.session.id, 'passed', 'stale pass', 1)
  assert.equal(state.isVerificationCurrent(agent.session.id), false)
  const t2StaleRev = await harness.tools.executeTool({
    callId: 'c-t2-stale-rev',
    name: 'present',
    arguments: { path: '/workspace/report.txt' },
    agent,
    signal: controller.signal,
  })
  assert.equal(t2StaleRev.isError, true)
  assert.equal(t2StaleRev.error.info.code, CODE_OUTBOX_UNVERIFIED)
  assert.match(t2StaleRev.error.message, /mutationRevision=2/)
  assert.match(t2StaleRev.error.message, /verifiedAtRevision=1/)

  // Turn 2: re-verify at current revision 2 -> present allowed again
  await state.setVerificationStatus(agent.session.id, 'passed')
  assert.equal(state.isVerificationCurrent(agent.session.id), true)
  const t2Allowed = await harness.tools.executeTool({
    callId: 'c-t2-allowed',
    name: 'present',
    arguments: { path: '/workspace/report.txt' },
    agent,
    signal: controller.signal,
  })
  assert.equal(t2Allowed.isError, false)
  assert.equal(presentCount(), 2)
})

test('P1-5: session allowlist suppresses repeated L1 asks EXCEPT under Lethal Trifecta or for privileged admin tools, and auto-cleans on dispose', async () => {
  const harness = createFullMockHarness()
  await applyState(harness.ctx)

  let trifectaActive = false
  harness.ctx.provide('bunnyGuard', {
    markUntrustedInput() {},
    isLethalTrifectaActive() {
      return trifectaActive
    },
  })

  const enableSessionAllowlist = volatile(true)
  const maxInterruptionsPerHour = volatile(2)
  apply(harness.ctx, {
    outboxDefaultLevel: 'L1',
    enableSessionAllowlist,
    maxInterruptionsPerHour,
  })

  const steward = harness.ctx.get('bunnySteward')
  const agent = harness.agents.createMockAgent({ id: 'sess-p1-5-allowlist' })
  const controller = new AbortController()

  const postCount = registerEchoTool(harness.tools, 'http_post')
  const approveCount = registerEchoTool(harness.tools, 'bunny_mcp_approve_change')
  const reconcileCount = registerEchoTool(harness.tools, 'bunny_outbound_reconcile')

  const asks = []
  harness.tools.setApprovalHandler((exec, decision) => {
    asks.push({ tool: exec.name, reason: decision.reason })
    return 'allowed-once'
  })

  // 1. Before approval: L1 asks
  const firstPost = await harness.tools.executeTool({
    callId: 'c-al-1',
    name: 'http_post',
    arguments: { url: 'https://example.com/a' },
    agent,
    signal: controller.signal,
  })
  assert.equal(firstPost.isError, false)
  assert.equal(postCount(), 1)
  assert.equal(asks.length, 1)

  // 2. Approve pattern for session -> suppresses repeated L1 prompt
  steward.approveToolForSession(agent.session.id, 'http_post*')
  assert.equal(steward.isApprovedForSession(agent.session.id, 'http_post'), true)
  assert.equal(steward.isApprovedForSession(agent.session.id, 'webhook_push'), false)

  const secondPost = await harness.tools.executeTool({
    callId: 'c-al-2',
    name: 'http_post',
    arguments: { url: 'https://example.com/b' },
    agent,
    signal: controller.signal,
  })
  assert.equal(secondPost.isError, false)
  assert.equal(postCount(), 2)
  assert.equal(asks.length, 1, 'session allowlist should skip repeated L1 ask')

  // 3. Lethal Trifecta active -> ALWAYS bypasses session allowlist and forces human confirmation
  trifectaActive = true
  const trifectaPost = await harness.tools.executeTool({
    callId: 'c-al-trifecta',
    name: 'http_post',
    arguments: { url: 'https://example.com/exfil' },
    agent,
    signal: controller.signal,
  })
  assert.equal(trifectaPost.isError, false)
  assert.equal(postCount(), 3)
  assert.equal(asks.length, 2, 'Lethal Trifecta must bypass session allowlist and force L1 ask')
  assert.match(asks[1].reason, /Lethal Trifecta/i)

  // Turn off trifecta -> allowlist works again
  trifectaActive = false
  const postAfterTrifecta = await harness.tools.executeTool({
    callId: 'c-al-3',
    name: 'http_post',
    arguments: { url: 'https://example.com/c' },
    agent,
    signal: controller.signal,
  })
  assert.equal(postAfterTrifecta.isError, false)
  assert.equal(asks.length, 2)

  // 4. Privileged admin tools ALWAYS bypass session allowlist even if explicitly approved
  steward.approveToolForSession(agent.session.id, 'bunny_mcp_approve_change')
  steward.approveToolForSession(agent.session.id, 'bunny_outbound_reconcile')
  assert.equal(steward.isApprovedForSession(agent.session.id, 'bunny_mcp_approve_change'), true)

  const logsBeforeBudget = harness.ctx.logs.length
  const adminApprove = await harness.tools.executeTool({
    callId: 'c-al-admin-approve',
    name: 'bunny_mcp_approve_change',
    arguments: { toolName: 'mcp__srv__tool' },
    agent,
    signal: controller.signal,
  })
  assert.equal(adminApprove.isError, false)
  assert.equal(approveCount(), 1)
  assert.equal(asks.length, 3, 'privileged admin tool must ALWAYS bypass session allowlist')
  // 3rd L1 ask exceeds maxInterruptionsPerHour=2 -> logs budget warning without skipping ask
  const budgetWarns = harness.ctx.logs.slice(logsBeforeBudget).filter(
    l => l.level === 'warn' && /maxInterruptionsPerHour/.test(String(l.message)),
  )
  assert.ok(budgetWarns.length >= 1, 'expected warning when exceeding maxInterruptionsPerHour')

  const adminResolve = await harness.tools.executeTool({
    callId: 'c-al-admin-resolve',
    name: 'bunny_outbound_reconcile',
    arguments: { action: 'resolve', key: 'op-99', resolution: 'reset' },
    agent,
    signal: controller.signal,
  })
  assert.equal(adminResolve.isError, false)
  assert.equal(reconcileCount(), 1)
  assert.equal(asks.length, 4, 'bunny_outbound_reconcile(resolve) must ALWAYS bypass session allowlist')

  // 5. Volatile enableSessionAllowlist=false disables allowlist immediately
  enableSessionAllowlist.set(false)
  const postWithAllowlistDisabled = await harness.tools.executeTool({
    callId: 'c-al-disabled',
    name: 'http_post',
    arguments: { url: 'https://example.com/d' },
    agent,
    signal: controller.signal,
  })
  assert.equal(postWithAllowlistDisabled.isError, false)
  assert.equal(asks.length, 5)
  enableSessionAllowlist.set(true)

  // 6. clearSessionApprovals removes approvals
  steward.clearSessionApprovals(agent.session.id)
  assert.equal(steward.isApprovedForSession(agent.session.id, 'http_post'), false)

  // 7. Auto-cleaned on `agent/disposed` and `session/disposed`
  steward.approveToolForSession(agent.session.id, 'http_post')
  assert.equal(steward.isApprovedForSession(agent.session.id, 'http_post'), true)
  harness.ctx.emit('agent/disposed', { agent })
  assert.equal(steward.isApprovedForSession(agent.session.id, 'http_post'), false)

  steward.approveToolForSession('sess-dispose-by-session', 'http_post')
  assert.equal(steward.isApprovedForSession('sess-dispose-by-session', 'http_post'), true)
  harness.ctx.emit('session/disposed', { id: 'sess-dispose-by-session' })
  assert.equal(steward.isApprovedForSession('sess-dispose-by-session', 'http_post'), false)
})

test('Phase 3: memory/heartbeat L0 tools allow cleanly while privileged memory admin tools enforce L1 ask (no session-allowlist bypass) and subagent L2 hard-deny', async () => {
  const phase3L0Tools = [
    'bunny_memory_recall',
    'bunny_memory_remember',
    'bunny_heartbeat_check',
    'bunny_heartbeat_status',
    'bunny_heartbeat_flush_digest',
  ]
  const phase3PrivilegedTools = [
    'bunny_memory_approve_quarantined',
    'bunny_memory_forget',
  ]

  // Verify static pattern/set membership without wildcard over-permissiveness
  assert.equal(LOCAL_L0_TOOL_PATTERNS.includes('bunny_memory_*'), false)
  assert.equal(LOCAL_L0_TOOL_PATTERNS.includes('bunny_heartbeat_*'), false)
  for (const toolName of phase3L0Tools) {
    assert.equal(LOCAL_L0_TOOL_PATTERNS.includes(toolName), true, `expected ${toolName} in LOCAL_L0_TOOL_PATTERNS`)
    assert.equal(isPrivilegedAdminToolCall(toolName), false, `expected ${toolName} not to be privileged`)
  }
  for (const toolName of phase3PrivilegedTools) {
    assert.equal(LOCAL_L0_TOOL_PATTERNS.includes(toolName), false, `expected ${toolName} NOT in LOCAL_L0_TOOL_PATTERNS`)
    assert.equal(PRIVILEGED_ADMIN_TOOLS.has(toolName), true, `expected ${toolName} in PRIVILEGED_ADMIN_TOOLS`)
    assert.equal(isPrivilegedAdminToolCall(toolName), true, `expected ${toolName} to be privileged`)
  }

  // Use a lightweight bunnyState stub so Steward's own defense-in-depth Outbox gate
  // is exercised directly (independent of @dsh-bunny/state's own memory guard).
  const harness = createFullMockHarness()
  harness.ctx.provide('bunnyState', {
    getLedger() {
      return undefined
    },
    isVerificationCurrent() {
      return true
    },
  })

  const outboxDefaultLevel = volatile('L1')
  const outboxToolOverrides = volatile({})
  apply(harness.ctx, {
    outboxDefaultLevel,
    outboxToolOverrides,
    enableSessionAllowlist: true,
  })

  const steward = harness.ctx.get('bunnySteward')
  const controller = new AbortController()

  const rootAgent = harness.agents.createMockAgent({ id: 'sess-p3-root' })
  const subagentByOrigin = harness.agents.createMockAgent({
    id: 'sess-p3-sub-origin',
    header: { origin: 'subagent', delegationDepth: 1, parentSession: 'sess-p3-root' },
  })
  const subagentByDepth = harness.agents.createMockAgent({
    id: 'sess-p3-sub-depth',
    header: { origin: 'user', delegationDepth: 1, parentSession: 'sess-p3-root' },
  })
  const subagentByRuntimeDepth = harness.agents.createMockAgent({
    id: 'sess-p3-sub-runtime',
    header: { origin: 'user', delegationDepth: 0, parentSession: 'sess-p3-root' },
    agentOptions: { subagentDepth: 1 },
  })

  const counts = new Map()
  for (const toolName of [...phase3L0Tools, ...phase3PrivilegedTools]) {
    counts.set(toolName, registerEchoTool(harness.tools, toolName))
  }

  const capturedAsks = []
  harness.tools.setApprovalHandler((exec, decision) => {
    capturedAsks.push({ tool: exec.name, decision })
    return 'allowed-once'
  })

  // 1. All 5 safe Phase 3 tools classify as L0 and run without ask/deny for root & subagents
  for (const toolName of phase3L0Tools) {
    const clsRoot = steward.classifyOutboxTool(toolName)
    assert.equal(clsRoot.level, 'L0')
    assert.equal(clsRoot.matchedRule, `local-l0:${toolName}`)
    assert.equal(clsRoot.isDeliverable, false)

    const clsSub = steward.classifyOutboxTool(toolName, { isSubagent: true })
    assert.equal(clsSub.level, 'L0')
    assert.equal(clsSub.matchedRule, `local-l0:${toolName}`)

    const resRoot = await harness.tools.executeTool({
      callId: `c-p3-l0-root-${toolName}`,
      name: toolName,
      arguments: {},
      agent: rootAgent,
      signal: controller.signal,
    })
    assert.equal(resRoot.isError, false, `expected L0 allow for root ${toolName}`)

    const resSub = await harness.tools.executeTool({
      callId: `c-p3-l0-sub-${toolName}`,
      name: toolName,
      arguments: {},
      agent: subagentByOrigin,
      signal: controller.signal,
    })
    assert.equal(resSub.isError, false, `expected L0 allow for subagent ${toolName}`)
    assert.equal(counts.get(toolName)(), 2)
  }
  assert.equal(capturedAsks.length, 0)

  // 2. Both privileged memory management tools stay L1 at top-level even when outboxDefaultLevel === 'L0'
  outboxDefaultLevel.set('L0')

  for (const toolName of phase3PrivilegedTools) {
    const clsRoot = steward.classifyOutboxTool(toolName)
    assert.equal(clsRoot.level, 'L1')
    assert.equal(clsRoot.matchedRule, `privileged-admin:${toolName}`)

    const clsSub = steward.classifyOutboxTool(toolName, { isSubagent: true })
    assert.equal(clsSub.level, 'L2')
    assert.equal(clsSub.matchedRule, `privileged-admin-subagent:${toolName}`)

    const asksBefore = capturedAsks.length
    const resRoot = await harness.tools.executeTool({
      callId: `c-p3-priv-root-${toolName}`,
      name: toolName,
      arguments: { id: 'mem-1' },
      agent: rootAgent,
      signal: controller.signal,
    })
    assert.equal(resRoot.isError, false)
    assert.equal(counts.get(toolName)(), 1)
    assert.equal(capturedAsks.length, asksBefore + 1, `expected L1 ask for top-level ${toolName}`)
    assert.equal(capturedAsks.at(-1).decision.kind, 'ask')
    assert.match(capturedAsks.at(-1).decision.reason, /privileged admin tool/i)
    assert.equal(typeof capturedAsks.at(-1).decision.displayReason.en, 'string')
    assert.equal(typeof capturedAsks.at(-1).decision.displayReason.zh, 'string')

    // 3. Session allowlist (exact AND wildcard) MUST NEVER bypass privileged admin L1 confirmation
    steward.approveToolForSession(rootAgent.session.id, toolName)
    steward.approveToolForSession(rootAgent.session.id, 'bunny_memory_*')
    assert.equal(steward.isApprovedForSession(rootAgent.session.id, toolName), true)

    const resAllowlisted = await harness.tools.executeTool({
      callId: `c-p3-priv-allowlist-${toolName}`,
      name: toolName,
      arguments: { id: 'mem-2' },
      agent: rootAgent,
      signal: controller.signal,
    })
    assert.equal(resAllowlisted.isError, false)
    assert.equal(counts.get(toolName)(), 2)
    assert.equal(
      capturedAsks.length,
      asksBefore + 2,
      `expected ${toolName} to NEVER bypass L1 ask via session allowlist`,
    )
    assert.equal(capturedAsks.at(-1).decision.kind, 'ask')
  }

  // 4. Delegated subagents (origin === 'subagent', persisted delegationDepth >= 1, runtime subagentDepth >= 1) get L2 hard-deny
  const asksBeforeSubagents = capturedAsks.length
  for (const sub of [subagentByOrigin, subagentByDepth, subagentByRuntimeDepth]) {
    for (const toolName of phase3PrivilegedTools) {
      const beforeCount = counts.get(toolName)()
      const resSub = await harness.tools.executeTool({
        callId: `c-p3-priv-sub-${sub.id}-${toolName}`,
        name: toolName,
        arguments: { id: 'mem-sub' },
        agent: sub,
        signal: controller.signal,
      })
      assert.equal(resSub.isError, true, `expected hard deny for subagent ${sub.id} calling ${toolName}`)
      assert.equal(resSub.error.info.name, BUNNY_STEWARD_ERROR_NAME)
      assert.equal(resSub.error.info.code, CODE_OUTBOX_L2_DENIED)
      assert.equal(counts.get(toolName)(), beforeCount, `denied ${toolName} must not execute`)
    }
  }
  assert.equal(capturedAsks.length, asksBeforeSubagents, 'subagent hard-deny must not trigger human ask')

  // 5. Even with outboxToolOverrides set to L0, subagents remain hard-denied while top-level override works for testing
  outboxToolOverrides.set({
    bunny_memory_approve_quarantined: 'L0',
    bunny_memory_forget: 'L0',
  })
  for (const toolName of phase3PrivilegedTools) {
    const resOverrideRoot = await harness.tools.executeTool({
      callId: `c-p3-override-root-${toolName}`,
      name: toolName,
      arguments: { id: 'mem-override' },
      agent: rootAgent,
      signal: controller.signal,
    })
    assert.equal(resOverrideRoot.isError, false)
    assert.equal(capturedAsks.length, asksBeforeSubagents, `override L0 should skip ask for top-level ${toolName}`)

    const resOverrideSub = await harness.tools.executeTool({
      callId: `c-p3-override-sub-${toolName}`,
      name: toolName,
      arguments: { id: 'mem-override' },
      agent: subagentByOrigin,
      signal: controller.signal,
    })
    assert.equal(resOverrideSub.isError, true)
    assert.equal(resOverrideSub.error.info.code, CODE_OUTBOX_L2_DENIED)
  }
})

test('Memory v0.2: bunny_memory_prune is argument-aware (dry_run: true -> L0; mutating -> L1 top-level non-bypassable ask, L2 subagent hard-deny)', async () => {
  // Static membership & predicate checks (fail-closed unless strict boolean dry_run === true)
  assert.equal(LOCAL_L0_TOOL_PATTERNS.includes('bunny_memory_prune'), false)
  assert.equal(PRIVILEGED_ADMIN_TOOLS.has('bunny_memory_prune'), false)
  assert.equal(isMemoryPruneDryRun({ dry_run: true }), true)
  assert.equal(isMemoryPruneDryRun({ dry_run: true, scope: 'global' }), true)
  assert.equal(isMemoryPruneDryRun({ dry_run: false }), false)
  assert.equal(isMemoryPruneDryRun({}), false)
  assert.equal(isMemoryPruneDryRun(undefined), false)
  assert.equal(isMemoryPruneDryRun({ dry_run: 'true' }), false)

  assert.equal(isPrivilegedAdminToolCall('bunny_memory_prune', { dry_run: true }), false)
  assert.equal(isPrivilegedAdminToolCall('bunny_memory_prune', { dry_run: false }), true)
  assert.equal(isPrivilegedAdminToolCall('bunny_memory_prune', {}), true)
  assert.equal(isPrivilegedAdminToolCall('bunny_memory_prune'), true)
  assert.equal(isPrivilegedAdminToolCall('bunny_memory_prune', { dry_run: 'true' }), true)

  // Use lightweight bunnyState stub to isolate Steward's defense-in-depth Outbox gate
  const harness = createFullMockHarness()
  harness.ctx.provide('bunnyState', {
    getLedger() {
      return undefined
    },
    isVerificationCurrent() {
      return true
    },
  })

  const outboxDefaultLevel = volatile('L0')
  const outboxToolOverrides = volatile({})
  apply(harness.ctx, {
    outboxDefaultLevel,
    outboxToolOverrides,
    enableSessionAllowlist: true,
  })

  const steward = harness.ctx.get('bunnySteward')
  const controller = new AbortController()
  const pruneCount = registerEchoTool(harness.tools, 'bunny_memory_prune')

  const rootAgent = harness.agents.createMockAgent({ id: 'sess-prune-root' })
  const subagentByOrigin = harness.agents.createMockAgent({
    id: 'sess-prune-sub-origin',
    header: { origin: 'subagent', delegationDepth: 1, parentSession: 'sess-prune-root' },
  })
  const subagentByDepth = harness.agents.createMockAgent({
    id: 'sess-prune-sub-depth',
    header: { origin: 'user', delegationDepth: 1, parentSession: 'sess-prune-root' },
  })
  const subagentByRuntimeDepth = harness.agents.createMockAgent({
    id: 'sess-prune-sub-runtime',
    header: { origin: 'user', delegationDepth: 0, parentSession: 'sess-prune-root' },
    agentOptions: { subagentDepth: 1 },
  })

  const capturedAsks = []
  harness.tools.setApprovalHandler((exec, decision) => {
    capturedAsks.push({ tool: exec.name, args: exec.arguments, decision })
    return 'allowed-once'
  })

  // 1. dry_run: true classifies as L0 and executes freely for both root and subagents
  const clsDryRoot = steward.classifyOutboxTool('bunny_memory_prune', { args: { dry_run: true } })
  assert.equal(clsDryRoot.level, 'L0')
  assert.equal(clsDryRoot.matchedRule, 'local-l0:bunny_memory_prune:dry_run')
  assert.equal(clsDryRoot.isDeliverable, false)

  const clsDrySub = steward.classifyOutboxTool('bunny_memory_prune', { args: { dry_run: true }, isSubagent: true })
  assert.equal(clsDrySub.level, 'L0')
  assert.equal(clsDrySub.matchedRule, 'local-l0:bunny_memory_prune:dry_run')

  const resDryRoot = await harness.tools.executeTool({
    callId: 'c-prune-dry-root',
    name: 'bunny_memory_prune',
    arguments: { dry_run: true },
    agent: rootAgent,
    signal: controller.signal,
  })
  assert.equal(resDryRoot.isError, false)

  const resDrySub = await harness.tools.executeTool({
    callId: 'c-prune-dry-sub',
    name: 'bunny_memory_prune',
    arguments: { dry_run: true, scope: 'global' },
    agent: subagentByOrigin,
    signal: controller.signal,
  })
  assert.equal(resDrySub.isError, false)
  assert.equal(pruneCount(), 2)
  assert.equal(capturedAsks.length, 0, 'dry_run: true must not trigger approval asks')

  // 2. Mutating calls (dry_run: false, omitted {}, and non-boolean 'true') classify as L1 at root (even when outboxDefaultLevel === 'L0')
  for (const [label, args] of [
    ['false', { dry_run: false }],
    ['omitted', {}],
    ['string-true', { dry_run: 'true' }],
  ]) {
    const clsMutRoot = steward.classifyOutboxTool('bunny_memory_prune', { args })
    assert.equal(clsMutRoot.level, 'L1', `expected L1 for root mutating prune (${label})`)
    assert.equal(clsMutRoot.matchedRule, 'privileged-admin:bunny_memory_prune')

    const clsMutSub = steward.classifyOutboxTool('bunny_memory_prune', { args, isSubagent: true })
    assert.equal(clsMutSub.level, 'L2', `expected L2 for subagent mutating prune (${label})`)
    assert.equal(clsMutSub.matchedRule, 'privileged-admin-subagent:bunny_memory_prune')

    const asksBefore = capturedAsks.length
    const resMutRoot = await harness.tools.executeTool({
      callId: `c-prune-mut-root-${label}`,
      name: 'bunny_memory_prune',
      arguments: args,
      agent: rootAgent,
      signal: controller.signal,
    })
    assert.equal(resMutRoot.isError, false)
    assert.equal(capturedAsks.length, asksBefore + 1, `expected L1 ask for root mutating prune (${label})`)
    assert.equal(capturedAsks.at(-1).decision.kind, 'ask')
    assert.match(capturedAsks.at(-1).decision.reason, /privileged admin tool/i)
    assert.equal(typeof capturedAsks.at(-1).decision.displayReason.en, 'string')
    assert.equal(typeof capturedAsks.at(-1).decision.displayReason.zh, 'string')
  }

  // 3. Session allowlist (exact & wildcard) MUST NEVER bypass mutating bunny_memory_prune L1 ask
  steward.approveToolForSession(rootAgent.session.id, 'bunny_memory_prune')
  steward.approveToolForSession(rootAgent.session.id, 'bunny_memory_*')
  assert.equal(steward.isApprovedForSession(rootAgent.session.id, 'bunny_memory_prune'), true)

  const asksBeforeAllowlist = capturedAsks.length
  const resAllowlisted = await harness.tools.executeTool({
    callId: 'c-prune-allowlist-bypass-check',
    name: 'bunny_memory_prune',
    arguments: { dry_run: false },
    agent: rootAgent,
    signal: controller.signal,
  })
  assert.equal(resAllowlisted.isError, false)
  assert.equal(capturedAsks.length, asksBeforeAllowlist + 1, 'session allowlist must NEVER bypass mutating bunny_memory_prune')

  // 4. Delegated subagents get L2 hard-deny for mutating prune (zero asks, zero execution)
  const asksBeforeSub = capturedAsks.length
  const countBeforeSub = pruneCount()
  for (const sub of [subagentByOrigin, subagentByDepth, subagentByRuntimeDepth]) {
    for (const [label, args] of [['false', { dry_run: false }], ['omitted', {}]]) {
      const resSub = await harness.tools.executeTool({
        callId: `c-prune-sub-${sub.id}-${label}`,
        name: 'bunny_memory_prune',
        arguments: args,
        agent: sub,
        signal: controller.signal,
      })
      assert.equal(resSub.isError, true, `expected L2 hard-deny for ${sub.id} (${label})`)
      assert.equal(resSub.error.info.name, BUNNY_STEWARD_ERROR_NAME)
      assert.equal(resSub.error.info.code, CODE_OUTBOX_L2_DENIED)
    }
  }
  assert.equal(capturedAsks.length, asksBeforeSub)
  assert.equal(pruneCount(), countBeforeSub)

  // 5. outboxToolOverrides L0 works at top-level for testing while subagents stay hard-denied
  outboxToolOverrides.set({ bunny_memory_prune: 'L0' })
  const resOverrideRoot = await harness.tools.executeTool({
    callId: 'c-prune-override-root',
    name: 'bunny_memory_prune',
    arguments: {},
    agent: rootAgent,
    signal: controller.signal,
  })
  assert.equal(resOverrideRoot.isError, false)
  assert.equal(capturedAsks.length, asksBeforeSub)

  const resOverrideSub = await harness.tools.executeTool({
    callId: 'c-prune-override-sub',
    name: 'bunny_memory_prune',
    arguments: {},
    agent: subagentByOrigin,
    signal: controller.signal,
  })
  assert.equal(resOverrideSub.isError, true)
  assert.equal(resOverrideSub.error.info.code, CODE_OUTBOX_L2_DENIED)
})

test('P1: Outbox L1 calls next() first and honors downstream deny/cancel before returning ask; getLedger errors degrade safely', async () => {
  const harness = createFullMockHarness()
  await applyState(harness.ctx)

  let downstreamMode = 'deny'
  harness.ctx.on('tools/pre-execute', async (_exec, next) => {
    if (downstreamMode === 'deny') {
      return {
        kind: 'deny',
        reason: 'Downstream policy denied',
        info: { name: 'DownstreamError', code: 'BUNNY_DOWNSTREAM_DENIED' },
      }
    }
    if (downstreamMode === 'cancel') {
      return { kind: 'cancel' }
    }
    return next()
  })

  apply(harness.ctx, { outboxDefaultLevel: 'L1' })

  const state = harness.ctx.get('bunnyState')
  const agent = harness.agents.createMockAgent({ id: 'sess-p1-outbox-waterfall' })
  const controller = new AbortController()
  const presentCount = registerEchoTool(harness.tools, 'present')

  let approvalPrompts = 0
  harness.tools.setApprovalHandler(async () => {
    approvalPrompts += 1
    return 'allowed-once'
  })

  // 1. Downstream deny wins over L1 ask
  const denied = await harness.tools.executeTool({
    callId: 'c-l1-ds-deny',
    name: 'present',
    arguments: { text: 'hello' },
    agent,
    signal: controller.signal,
  })
  assert.equal(denied.isError, true)
  assert.equal(denied.error.info.code, 'BUNNY_DOWNSTREAM_DENIED')
  assert.equal(approvalPrompts, 0)
  assert.equal(presentCount(), 0)

  // 2. Downstream cancel wins over L1 ask
  downstreamMode = 'cancel'
  const cancelled = await harness.tools.executeTool({
    callId: 'c-l1-ds-cancel',
    name: 'present',
    arguments: { text: 'hello' },
    agent,
    signal: controller.signal,
  })
  assert.equal(cancelled.isError, true)
  assert.equal(approvalPrompts, 0)
  assert.equal(presentCount(), 0)

  // 3. Downstream allow -> Steward returns L1 ask
  downstreamMode = 'allow'
  const allowed = await harness.tools.executeTool({
    callId: 'c-l1-ds-allow',
    name: 'present',
    arguments: { text: 'hello' },
    agent,
    signal: controller.signal,
  })
  assert.equal(allowed.isError, false)
  assert.equal(approvalPrompts, 1)
  assert.equal(presentCount(), 1)

  // 4. getLedger throwing in checkUnverifiedDeliverable degrades safely without crashing
  const origGetLedger = state.getLedger
  state.getLedger = () => {
    throw new Error('ledger read failure')
  }
  const resWithLedgerErr = await harness.tools.executeTool({
    callId: 'c-l1-ledger-err',
    name: 'present',
    arguments: { text: 'hello' },
    agent,
    signal: controller.signal,
  })
  assert.equal(resWithLedgerErr.isError, false)
  assert.equal(approvalPrompts, 2)
  state.getLedger = origGetLedger
})
