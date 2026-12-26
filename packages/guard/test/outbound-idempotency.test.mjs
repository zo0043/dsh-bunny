import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createFullMockHarness, volatile } from '@dsh-bunny/test-utils'
import { apply, bunnyGuardDomainSpec } from '../dist/index.js'

function makeTool(toolName, execute) {
  return {
    name: toolName,
    description: `Mock tool ${toolName}`,
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute,
  }
}

describe('Guard 3 — Non-Idempotent Outbound Idempotency, Reconciliation & Retry Coordination', () => {
  it('commits first call, blocks duplicate call without mutating frozen args, and allows distinct keys', async () => {
    const { ctx, tools, agents } = createFullMockHarness()
    let postCount = 0
    tools.register(makeTool('http_post_order', async (args) => {
      assert.equal(Object.isFrozen(args), true, 'exec.arguments must remain frozen and unmutated')
      postCount += 1
      return { ok: true, transactionId: `tx-${postCount}` }
    }))

    await apply(ctx)
    const agentHandle = await agents.create({ sessionId: 'sess-idem-1' })

    // 1. Explicit idempotency_key: first call succeeds & commits
    const first = await tools.executeTool({
      callId: 'out-1',
      name: 'http_post_order',
      arguments: { amount: 42, idempotency_key: 'order-abc' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(first.isError, false)
    assert.equal(postCount, 1)

    const opKey = 'sess-idem-1:http_post_order:order-abc'
    const receipt = ctx.bunnyGuard.getOutboundReceipt(opKey)
    assert.ok(receipt)
    assert.equal(receipt.status, 'committed')
    assert.equal(receipt.callId, 'out-1')
    assert.equal(receipt.externalRef, 'tx-1')

    // 2. Duplicate call with same idempotency_key is blocked with BUNNY_IDEMPOTENCY_DUPLICATE
    const dup = await tools.executeTool({
      callId: 'out-2',
      name: 'http_post_order',
      arguments: { amount: 42, idempotency_key: 'order-abc' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(dup.isError, true)
    assert.equal(dup.error.info?.code, 'BUNNY_IDEMPOTENCY_DUPLICATE')
    assert.match(dup.error.message, /out-1/)
    assert.match(dup.error.message, /tx-1/)
    assert.equal(postCount, 1, 'duplicate call must never invoke tool body again')

    // 3. Canonical args hash dedup when no explicit idempotency_key is supplied (different key order!)
    const hashFirst = await tools.executeTool({
      callId: 'out-3',
      name: 'http_post_order',
      arguments: { item: 'book', qty: 2 },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(hashFirst.isError, false)
    assert.equal(postCount, 2)

    const hashDup = await tools.executeTool({
      callId: 'out-4',
      name: 'http_post_order',
      arguments: { qty: 2, item: 'book' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(hashDup.isError, true)
    assert.equal(hashDup.error.info?.code, 'BUNNY_IDEMPOTENCY_DUPLICATE')
    assert.equal(postCount, 2)

    await ctx.dispose()
  })

  it('transitions timeout/abort failures to unknown and requires bunny_outbound_reconcile before retry', async () => {
    const { ctx, tools, agents } = createFullMockHarness()
    let mode = 'timeout'
    let callCount = 0

    tools.register(makeTool('webhook_notify', async () => {
      callCount += 1
      if (mode === 'timeout') {
        const err = new Error('upstream webhook timed out')
        err.code = 'TOOL_TIMEOUT'
        throw err
      }
      if (mode === 'validation-error') {
        const err = new Error('HTTP 400 invalid payload')
        err.code = 'HTTP_400'
        throw err
      }
      return { ok: true, receiptId: `wh-${callCount}` }
    }))

    await apply(ctx)
    const agentHandle = await agents.create({ sessionId: 'sess-reconcile' })

    // 1. Timeout marks receipt as 'unknown'
    const timedOut = await tools.executeTool({
      callId: 'wh-1',
      name: 'webhook_notify',
      arguments: { url: 'https://hooks.example.com/a', idempotencyKey: 'evt-1' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(timedOut.isError, true)
    assert.equal(callCount, 1)

    const opKey = 'sess-reconcile:webhook_notify:evt-1'
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey)?.status, 'unknown')

    // 2. Blind retry is blocked with BUNNY_IDEMPOTENCY_RECONCILE_REQUIRED
    mode = 'success'
    const blockedRetry = await tools.executeTool({
      callId: 'wh-2',
      name: 'webhook_notify',
      arguments: { url: 'https://hooks.example.com/a', idempotencyKey: 'evt-1' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(blockedRetry.isError, true)
    assert.equal(blockedRetry.error.info?.code, 'BUNNY_IDEMPOTENCY_RECONCILE_REQUIRED')
    assert.match(blockedRetry.error.message, /bunny_outbound_reconcile/)
    assert.equal(callCount, 1)

    // 3. List via bunny_outbound_reconcile tool
    const listRes = await tools.executeTool({
      callId: 'rec-list',
      name: 'bunny_outbound_reconcile',
      arguments: { action: 'list' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(listRes.isError, false)
    assert.equal(listRes.value.receipts.length, 1)
    assert.equal(listRes.value.receipts[0].key, opKey)
    assert.equal(listRes.value.receipts[0].status, 'unknown')

    // 4. Resolve as 'failed' -> retry is now permitted and commits cleanly!
    const resolveFailed = await tools.executeTool({
      callId: 'rec-fail',
      name: 'bunny_outbound_reconcile',
      arguments: { action: 'resolve', key: opKey, resolution: 'failed' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(resolveFailed.isError, false)
    assert.equal(resolveFailed.value.record.status, 'failed')

    const retryOk = await tools.executeTool({
      callId: 'wh-3',
      name: 'webhook_notify',
      arguments: { url: 'https://hooks.example.com/a', idempotencyKey: 'evt-1' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(retryOk.isError, false)
    assert.equal(callCount, 2)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey)?.status, 'committed')
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey)?.externalRef, 'wh-2')

    // 5. Resolve as 'reset' deletes receipt so a deliberate re-send is allowed
    const resetRes = await tools.executeTool({
      callId: 'rec-reset',
      name: 'bunny_outbound_reconcile',
      arguments: { action: 'resolve', key: opKey, resolution: 'reset' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(resetRes.isError, false)
    assert.equal(resetRes.value.record, null)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey), undefined)

    // 6. Deterministic non-timeout error settles to 'failed' and permits retry without reconciliation
    mode = 'validation-error'
    const badReq = await tools.executeTool({
      callId: 'wh-4',
      name: 'webhook_notify',
      arguments: { url: 'https://hooks.example.com/b', idempotencyKey: 'evt-2' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(badReq.isError, true)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt('sess-reconcile:webhook_notify:evt-2')?.status, 'failed')

    mode = 'success'
    const fixedRetry = await tools.executeTool({
      callId: 'wh-5',
      name: 'webhook_notify',
      arguments: { url: 'https://hooks.example.com/b', idempotencyKey: 'evt-2' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(fixedRetry.isError, false)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt('sess-reconcile:webhook_notify:evt-2')?.status, 'committed')

    await ctx.dispose()
  })

  it('passes DSH native im_* tools through without duplicate receipt interception even under wildcard "*"', async () => {
    const { ctx, tools, agents } = createFullMockHarness()
    let imSendCount = 0
    tools.register(makeTool('im_send', async () => {
      imSendCount += 1
      return { status: 'sent', messageIds: [`m-${imSendCount}`] }
    }))

    await apply(ctx, { idempotencyTools: ['*', 'im_*'] })
    const agentHandle = await agents.create({ sessionId: 'sess-im' })

    const r1 = await tools.executeTool({
      callId: 'im-1',
      name: 'im_send',
      arguments: { chat: 'c1', text: 'hello' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    const r2 = await tools.executeTool({
      callId: 'im-2',
      name: 'im_send',
      arguments: { chat: 'c1', text: 'hello' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(r1.isError, false)
    assert.equal(r2.isError, false)
    assert.equal(imSendCount, 2)
    assert.equal(ctx.bunnyGuard.listOutboundReceipts().length, 0)

    await ctx.dispose()
  })

  it('marks inflight pending receipts as unknown on agent/request-finish error while preserving dsh-smart-retry waterfall', async () => {
    const { ctx, tools, agents } = createFullMockHarness()
    let releaseInflight
    const inflightStarted = new Promise((resolve) => {
      tools.register(makeTool('http_post_payment', async () => {
        resolve()
        await new Promise((r) => { releaseInflight = r })
        return { ok: true, id: 'pay-99' }
      }))
    })

    await apply(ctx)

    // Register a mock dsh-smart-retry listener downstream in agent/request-finish
    let smartRetryRan = false
    ctx.on('agent/request-finish', async (payload, next) => {
      if (payload.reason.kind === 'error') {
        smartRetryRan = true
        return { kind: 'retry' }
      }
      return next()
    })

    const agentHandle = await agents.create({ sessionId: 'sess-retry' })

    // Enter turn 1 via agent/pre-step
    await ctx.waterfall(
      'agent/pre-step',
      {
        agent: agentHandle.agent,
        messages: [],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
        modelSelection: { provider: 'mock', model: 'mock' },
      },
      async () => ({ kind: 'enter', messages: [] }),
    )

    // Start an outbound call that remains inflight ('pending')
    const inflightPromise = tools.executeTool({
      callId: 'pay-call-1',
      name: 'http_post_payment',
      arguments: { idempotency_key: 'pay-k1', amount: 100 },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    await inflightStarted

    const opKey = 'sess-retry:http_post_payment:pay-k1'
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey)?.status, 'pending')

    // Request finishes with transient error (dsh-smart-retry will schedule retry!)
    const finishAction = await ctx.waterfall(
      'agent/request-finish',
      {
        agent: agentHandle.agent,
        turn: 1,
        step: 1,
        attemptId: 'att-1',
        reason: { kind: 'error', failure: { code: 'SERVER', message: '503 gateway reset' } },
        signal: new AbortController().signal,
      },
      async () => undefined,
    )

    assert.equal(smartRetryRan, true)
    assert.deepEqual(finishAction, { kind: 'retry' })
    const unknownReceipt = ctx.bunnyGuard.getOutboundReceipt(opKey)
    assert.equal(unknownReceipt?.status, 'unknown')
    assert.equal(unknownReceipt?.errorCode, 'SERVER')
    assert.equal(unknownReceipt?.errorMessage, '503 gateway reset')

    // Retried attempt MUST reconcile before re-sending
    const retriedCall = await tools.executeTool({
      callId: 'pay-call-2',
      name: 'http_post_payment',
      arguments: { idempotency_key: 'pay-k1', amount: 100 },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(retriedCall.isError, true)
    assert.equal(retriedCall.error.info?.code, 'BUNNY_IDEMPOTENCY_RECONCILE_REQUIRED')

    // Cleanly settle the background inflight promise
    releaseInflight()
    await inflightPromise
    await ctx.dispose()
  })

  it('attaches shell outbound advisory for mutating curl/wget/pwsh and respects volatile toggle', async () => {
    const { ctx, tools, agents } = createFullMockHarness()
    tools.register(makeTool('bash', async () => ({ exitCode: 0, stdout: 'ok' })))
    tools.register(makeTool('pwsh', async () => ({ exitCode: 0, stdout: 'ok' })))

    const warnShellVol = volatile(true)
    await apply(ctx, { warnShellOutboundPatterns: warnShellVol })
    const agentHandle = await agents.create({ sessionId: 'sess-shell' })

    // 1. Read-only shell command -> no advisory
    const safeLs = await tools.executeTool({
      callId: 'sh-1',
      name: 'bash',
      arguments: { command: 'ls -la && curl https://example.com/health' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(safeLs.isError, false)
    assert.equal(safeLs.additionalContexts, undefined)

    // 2. curl -X POST -> advisory attached
    const curlPost = await tools.executeTool({
      callId: 'sh-2',
      name: 'bash',
      arguments: { command: 'curl -X POST https://api.example.com/charge -d \'{"amt":10}\'' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(curlPost.isError, false)
    assert.equal(curlPost.additionalContexts?.length, 1)
    assert.match(curlPost.additionalContexts[0].content[0].text, /idempotency key/i)

    // 3. wget --post-data -> advisory attached
    const wgetPost = await tools.executeTool({
      callId: 'sh-3',
      name: 'bash',
      arguments: { command: 'wget --post-data="x=1" https://api.example.com/hook' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(wgetPost.additionalContexts?.length, 1)

    // 4. pwsh Invoke-RestMethod -Method Post -> advisory attached
    const pwshPost = await tools.executeTool({
      callId: 'sh-4',
      name: 'pwsh',
      arguments: { command: 'Invoke-RestMethod -Uri https://api.example.com/hook -Method Post' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(pwshPost.additionalContexts?.length, 1)

    // 5. Live toggle warnShellOutboundPatterns -> false disables advisory without remount
    warnShellVol.set(false)
    const curlMuted = await tools.executeTool({
      callId: 'sh-5',
      name: 'bash',
      arguments: { command: 'curl -X POST https://api.example.com/charge -d "{}"' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(curlMuted.isError, false)
    assert.equal(curlMuted.additionalContexts, undefined)

    await ctx.dispose()
  })

  it('supports Hive registerSeatPolicyHook coordination and cleanly closes storage domain on dispose', async () => {
    const { ctx, tools, agents, storageDomain } = createFullMockHarness()
    tools.register(makeTool('write_file', async () => ({ written: true })))

    await apply(ctx)
    const agentHandle = await agents.create({ sessionId: 'sess-seat' })

    const unregisterHook = ctx.bunnyGuard.registerSeatPolicyHook((exec) => {
      if (exec.name === 'write_file' && exec.arguments?.path?.startsWith('/forbidden')) {
        return { kind: 'deny', reason: 'Outside seat writeScope', code: 'HIVE_WRITE_SCOPE_VIOLATION' }
      }
      return undefined
    })

    const denied = await tools.executeTool({
      callId: 'seat-1',
      name: 'write_file',
      arguments: { path: '/forbidden/file.txt' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(denied.isError, true)
    assert.equal(denied.error.info?.code, 'HIVE_WRITE_SCOPE_VIOLATION')

    unregisterHook()

    const allowed = await tools.executeTool({
      callId: 'seat-2',
      name: 'write_file',
      arguments: { path: '/forbidden/file.txt' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(allowed.isError, false)

    // Disposing ctx closes bunny_guard_state domain cleanly so it can be reopened without 'already-open'
    await ctx.dispose()
    const reopened = await storageDomain.open(bunnyGuardDomainSpec)
    assert.equal(reopened.name, 'bunny_guard_state')
    await reopened.close()
  })
})
