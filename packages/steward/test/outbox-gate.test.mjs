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
  matchesToolGlob,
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
  await fiberHarness.ctx.dispose()
  assert.equal(fiberDisposed, 1)
  assert.equal(fiberHarness.ctx.listenerCount('im/send-markdown'), 0)
  assert.equal(fiberHarness.ctx.listenerCount('im/publish'), 0)
})
