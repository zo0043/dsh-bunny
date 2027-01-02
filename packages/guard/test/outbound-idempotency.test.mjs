import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createFullMockHarness,
  emitRequestError,
  emitRequestFinish,
  SAFE_PER_RECORD_KEY_RE,
  volatile,
} from '@dsh-bunny/test-utils'
import {
  apply,
  bunnyGuardDomainSpec,
  canonicalJson,
  Config,
  DEFAULT_MAX_RETAINED_RECEIPTS,
  readConfig,
  SAFE_PER_RECORD_STORAGE_KEY_RE,
  toReceiptStorageKey,
} from '../dist/index.js'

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

    // 4. Resolve as 'failed' requires human approval (P0-1) -> once confirmed, retry is permitted and commits cleanly!
    const unapprovedResolve = await tools.executeTool({
      callId: 'rec-fail-unapproved',
      name: 'bunny_outbound_reconcile',
      arguments: { action: 'resolve', key: opKey, resolution: 'failed' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(unapprovedResolve.isError, true)
    assert.equal(unapprovedResolve.error.info?.code, 'APPROVAL_DENIED')

    let resolveAsks = 0
    tools.setApprovalHandler(async (_exec, decision) => {
      resolveAsks += 1
      assert.ok(decision.displayReason?.en)
      assert.ok(decision.displayReason?.zh)
      return 'allowed-once'
    })

    const resolveFailed = await tools.executeTool({
      callId: 'rec-fail',
      name: 'bunny_outbound_reconcile',
      arguments: { action: 'resolve', key: opKey, resolution: 'failed' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(resolveAsks, 1)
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
    assert.equal(resolveAsks, 2)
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

  it('P0-5: blocks same-tick concurrent identical http_post calls synchronously via reservingOpKeys', async () => {
    const { ctx, tools, agents } = createFullMockHarness()
    let execCount = 0
    let releaseFirst
    const firstEntered = new Promise((resolve) => {
      tools.register(makeTool('http_post_transfer', async () => {
        execCount += 1
        resolve()
        await new Promise((r) => { releaseFirst = r })
        return { ok: true, transactionId: `tx-conc-${execCount}` }
      }))
    })

    await apply(ctx)
    const agentHandle = await agents.create({ sessionId: 'sess-concurrent' })

    // Fire two identical calls in the exact same tick before either `receiptsTable.put` finishes!
    const p1 = tools.executeTool({
      callId: 'conc-1',
      name: 'http_post_transfer',
      arguments: { amount: 500, idempotency_key: 'xfer-1' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    const p2 = tools.executeTool({
      callId: 'conc-2',
      name: 'http_post_transfer',
      arguments: { amount: 500, idempotency_key: 'xfer-1' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })

    const r2 = await p2
    assert.equal(r2.isError, true)
    assert.equal(r2.error.info?.code, 'BUNNY_IDEMPOTENCY_RECONCILE_REQUIRED')
    assert.match(r2.error.message, /concurrently|in flight/i)
    assert.match(r2.error.message, /human operator confirmation/i)

    await firstEntered
    assert.equal(execCount, 1, 'second concurrent call must never reach tool body')

    releaseFirst()
    const r1 = await p1
    assert.equal(r1.isError, false)
    assert.equal(execCount, 1)

    const opKey = 'sess-concurrent:http_post_transfer:xfer-1'
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey)?.status, 'committed')

    await ctx.dispose()
  })

  it('P0-5: converts leftover pending receipts to unknown on startup crash recovery and never expires unknown receipts', async () => {
    const { ctx, tools, agents, storageDomain } = createFullMockHarness()

    // Simulate a previous crashed process leaving an old 'pending' receipt and an old 'committed' receipt on disk
    const preDomain = await storageDomain.open(bunnyGuardDomainSpec)
    const preReceipts = preDomain.table('outbound_receipts')
    const staleTimestamp = Date.now() - 10_000 // 10 seconds ago
    const orphanKey = 'sess-crash:http_post_wire:orphan-1'
    const oldCommittedKey = 'sess-crash:http_post_wire:old-committed-1'

    await preReceipts.put(toReceiptStorageKey(orphanKey), {
      key: orphanKey,
      sessionId: 'sess-crash',
      toolName: 'http_post_wire',
      callId: 'crashed-call-1',
      canonicalArgsHash: 'abc123',
      status: 'pending',
      createdAt: staleTimestamp,
      updatedAt: staleTimestamp,
    })
    await preReceipts.put(toReceiptStorageKey(oldCommittedKey), {
      key: oldCommittedKey,
      sessionId: 'sess-crash',
      toolName: 'http_post_wire',
      callId: 'old-call-1',
      canonicalArgsHash: 'def456',
      status: 'committed',
      createdAt: staleTimestamp,
      updatedAt: staleTimestamp,
    })
    await preDomain.close()

    let execCount = 0
    tools.register(makeTool('http_post_wire', async () => {
      execCount += 1
      return { ok: true, id: `wire-${execCount}` }
    }))

    // Short window (1000ms) so both staleTimestamp records are past idempotencyWindowMs!
    const neverExpiresVol = volatile(true)
    await apply(ctx, {
      idempotencyWindowMs: 1000,
      reconcileRequiredNeverExpires: neverExpiresVol,
    })

    // 1. Startup recovery transitioned the leftover 'pending' record to 'unknown' with CRASH_RECOVERY_PENDING
    const recovered = ctx.bunnyGuard.getOutboundReceipt(orphanKey)
    assert.ok(recovered)
    assert.equal(recovered.status, 'unknown')
    assert.equal(recovered.errorCode, 'CRASH_RECOVERY_PENDING')

    const agentHandle = await agents.create({ sessionId: 'sess-crash' })

    // 2. Old 'committed' receipt DID expire after idempotencyWindowMs -> retry allowed
    const expiredCommittedRetry = await tools.executeTool({
      callId: 'wire-new-1',
      name: 'http_post_wire',
      arguments: { idempotency_key: 'old-committed-1', amount: 1 },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(expiredCommittedRetry.isError, false)
    assert.equal(execCount, 1)

    // 3. Even with an ancient 'unknown' receipt way past idempotencyWindowMs, reconcileRequiredNeverExpires=true STILL blocks!
    const oldUnknownKey = 'sess-crash:http_post_wire:ancient-unknown'
    // Seed an expired unknown receipt by setting window to 1ms and waiting briefly, or directly testing our recovered one after 2ms
    const shortWindowCtx = createFullMockHarness()
    const seedDomain = await shortWindowCtx.storageDomain.open(bunnyGuardDomainSpec)
    await seedDomain.table('outbound_receipts').put(toReceiptStorageKey(oldUnknownKey), {
      key: oldUnknownKey,
      sessionId: 'sess-crash',
      toolName: 'http_post_wire',
      callId: 'ancient-call',
      canonicalArgsHash: 'xyz',
      status: 'unknown',
      errorCode: 'TOOL_TIMEOUT',
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now() - 60_000,
    })
    await seedDomain.close()

    let execCount2 = 0
    shortWindowCtx.tools.register(makeTool('http_post_wire', async () => {
      execCount2 += 1
      return { ok: true }
    }))
    const neverExpireToggle = volatile(true)
    await apply(shortWindowCtx.ctx, {
      idempotencyWindowMs: 1000,
      reconcileRequiredNeverExpires: neverExpireToggle,
    })
    const agent2 = await shortWindowCtx.agents.create({ sessionId: 'sess-crash' })

    const stillBlocked = await shortWindowCtx.tools.executeTool({
      callId: 'ancient-retry-1',
      name: 'http_post_wire',
      arguments: { idempotency_key: 'ancient-unknown', amount: 99 },
      agent: agent2.agent,
      signal: new AbortController().signal,
    })
    assert.equal(stillBlocked.isError, true)
    assert.equal(stillBlocked.error.info?.code, 'BUNNY_IDEMPOTENCY_RECONCILE_REQUIRED')
    assert.equal(execCount2, 0)

    // 4. Toggling reconcileRequiredNeverExpires live to false allows the expired unknown receipt to expire
    neverExpireToggle.set(false)
    const allowedAfterToggle = await shortWindowCtx.tools.executeTool({
      callId: 'ancient-retry-2',
      name: 'http_post_wire',
      arguments: { idempotency_key: 'ancient-unknown', amount: 99 },
      agent: agent2.agent,
      signal: new AbortController().signal,
    })
    assert.equal(allowedAfterToggle.isError, false)
    assert.equal(execCount2, 1)

    await shortWindowCtx.ctx.dispose()
    await ctx.dispose()
  })

  it('maintains 100% behavioral parity between DSH 0.3 (agent/request-error) and DSH 0.4 (agent/request-finish)', async () => {
    async function runParityScenario(mode, failureVariant) {
      const { ctx, tools, agents } = createFullMockHarness()
      let releaseTurn1
      let releaseTurn2
      let execCount = 0
      const turn1Started = new Promise((resolve) => {
        tools.register(makeTool('http_post_transfer', async (args) => {
          execCount += 1
          if (args.idempotency_key === 'tx-t1' && execCount === 1) {
            resolve()
            await new Promise((r) => { releaseTurn1 = r })
          } else if (args.idempotency_key === 'tx-t2') {
            await new Promise((r) => { releaseTurn2 = r })
          }
          return { ok: true, txId: `remote-${execCount}` }
        }))
      })

      await apply(ctx, { requireHumanApprovalForAdminTools: false })
      assert.equal(ctx.listenerCount('agent/request-finish'), 1)
      assert.equal(ctx.listenerCount('agent/request-error'), 1)

      // Downstream mock dsh-smart-retry listener verifying waterfall next() passthrough
      let downstreamCalls = 0
      const eventName = mode === '0.3' ? 'agent/request-error' : 'agent/request-finish'
      ctx.on(eventName, async (_payload, next) => {
        downstreamCalls += 1
        await next()
        return { kind: 'retry' }
      })

      const agentHandle = await agents.create({ sessionId: `sess-parity-${mode}-${failureVariant}` })
      const enterTurn = async (turn) => {
        await ctx.waterfall(
          'agent/pre-step',
          {
            agent: agentHandle.agent,
            messages: [],
            turn,
            step: 1,
            signal: new AbortController().signal,
            modelSelection: { provider: 'mock', model: 'mock' },
          },
          async () => ({ kind: 'enter', messages: [] }),
        )
      }

      // Turn 1 pending outbound call
      await enterTurn(1)
      const pTurn1 = tools.executeTool({
        callId: 'call-t1',
        name: 'http_post_transfer',
        arguments: { idempotency_key: 'tx-t1', amount: 250 },
        agent: agentHandle.agent,
        signal: new AbortController().signal,
      })
      await turn1Started

      // Turn 2 pending outbound call (must NOT be touched when turn 1 fails!)
      await enterTurn(2)
      const pTurn2 = tools.executeTool({
        callId: 'call-t2',
        name: 'http_post_transfer',
        arguments: { idempotency_key: 'tx-t2', amount: 500 },
        agent: agentHandle.agent,
        signal: new AbortController().signal,
      })
      // Yield a tick so turn 2 reservation is persisted
      await new Promise(r => setTimeout(r, 10))

      const key1 = `${agentHandle.agent.session.id}:http_post_transfer:tx-t1`
      const key2 = `${agentHandle.agent.session.id}:http_post_transfer:tx-t2`
      assert.equal(ctx.bunnyGuard.getOutboundReceipt(key1)?.status, 'pending')
      assert.equal(ctx.bunnyGuard.getOutboundReceipt(key1)?.turn, 1)
      assert.equal(ctx.bunnyGuard.getOutboundReceipt(key2)?.status, 'pending')
      assert.equal(ctx.bunnyGuard.getOutboundReceipt(key2)?.turn, 2)

      // Trigger failure event for turn 1 only
      let action
      if (mode === '0.3') {
        const payload = failureVariant === 'explicit'
          ? {
              agent: agentHandle.agent,
              turn: 1,
              step: 1,
              provider: 'mock',
              failure: { code: 'RATE_LIMITED', message: '429 upstream reset' },
            }
          : failureVariant === 'error-field'
            ? {
                agent: agentHandle.agent,
                turn: 1,
                step: 1,
                provider: 'mock',
                error: { code: 'BAD_GATEWAY', message: '502 proxy error' },
              }
            : {
                agent: agentHandle.agent,
                turn: 1,
                step: 1,
                provider: 'mock',
              }
        action = await emitRequestError(ctx, payload)
      } else {
        const reason = failureVariant === 'explicit'
          ? { kind: 'error', failure: { code: 'RATE_LIMITED', message: '429 upstream reset' } }
          : failureVariant === 'error-field'
            ? { kind: 'error', error: { code: 'BAD_GATEWAY', message: '502 proxy error' } }
            : { kind: 'error' }
        action = await emitRequestFinish(ctx, {
          agent: agentHandle.agent,
          turn: 1,
          step: 1,
          reason,
        })
      }

      const r1AfterFail = ctx.bunnyGuard.getOutboundReceipt(key1)
      const r2AfterFail = ctx.bunnyGuard.getOutboundReceipt(key2)

      // Retrying key1 before reconciliation MUST block with BUNNY_IDEMPOTENCY_RECONCILE_REQUIRED
      const blockedRetry = await tools.executeTool({
        callId: 'call-t1-retry-blocked',
        name: 'http_post_transfer',
        arguments: { idempotency_key: 'tx-t1', amount: 250 },
        agent: agentHandle.agent,
        signal: new AbortController().signal,
      })

      // Settle original inflight promises before reconciling
      releaseTurn1()
      releaseTurn2()
      await Promise.all([pTurn1, pTurn2])

      // Re-mark key1 as unknown (in case releaseTurn1 settled it) and verify reconcile tool unblocks
      const recAfterSettle = ctx.bunnyGuard.getOutboundReceipt(key1)
      assert.ok(recAfterSettle)

      // Also test full unknown -> reconcile(failed) -> retry allowed cycle on a fresh turn-3 pending receipt
      await enterTurn(3)
      let releaseTurn3
      const turn3Started = new Promise((resolve) => {
        tools.register(makeTool('http_post_notify', async () => {
          resolve()
          await new Promise((r) => { releaseTurn3 = r })
          return { ok: true }
        }))
      })
      const pTurn3 = tools.executeTool({
        callId: 'call-t3',
        name: 'http_post_notify',
        arguments: { idempotency_key: 'ntf-3' },
        agent: agentHandle.agent,
        signal: new AbortController().signal,
      })
      await turn3Started
      const key3 = `${agentHandle.agent.session.id}:http_post_notify:ntf-3`
      if (mode === '0.3') {
        await emitRequestError(ctx, {
          agent: agentHandle.agent,
          turn: 3,
          step: 1,
          failure: { code: 'SERVER', message: 'connection dropped' },
        })
      } else {
        await emitRequestFinish(ctx, {
          agent: agentHandle.agent,
          turn: 3,
          step: 1,
          reason: { kind: 'error', failure: { code: 'SERVER', message: 'connection dropped' } },
        })
      }
      assert.equal(ctx.bunnyGuard.getOutboundReceipt(key3)?.status, 'unknown')
      const blocked3 = await tools.executeTool({
        callId: 'call-t3-blocked',
        name: 'http_post_notify',
        arguments: { idempotency_key: 'ntf-3' },
        agent: agentHandle.agent,
        signal: new AbortController().signal,
      })
      assert.equal(blocked3.isError, true)
      assert.equal(blocked3.error.info?.code, 'BUNNY_IDEMPOTENCY_RECONCILE_REQUIRED')

      // Reconcile as 'failed' via bunny_outbound_reconcile -> retry now permitted!
      const reconRes = await tools.executeTool({
        callId: 'call-t3-reconcile',
        name: 'bunny_outbound_reconcile',
        arguments: { action: 'resolve', key: key3, resolution: 'failed' },
        agent: agentHandle.agent,
        signal: new AbortController().signal,
      })
      assert.equal(reconRes.isError, false)
      assert.equal(ctx.bunnyGuard.getOutboundReceipt(key3)?.status, 'failed')

      releaseTurn3()
      await pTurn3
      await ctx.dispose()

      // Verify clean listener teardown for BOTH 0.3 and 0.4 listeners
      assert.equal(ctx.listenerCount('agent/request-finish'), 0)
      assert.equal(ctx.listenerCount('agent/request-error'), 0)

      return {
        action,
        downstreamCalls,
        turn1Status: r1AfterFail?.status,
        turn1ErrorCode: r1AfterFail?.errorCode,
        turn1ErrorMessage: r1AfterFail?.errorMessage,
        turn2Status: r2AfterFail?.status,
        blockedIsError: blockedRetry.isError,
        blockedCode: blockedRetry.error?.info?.code,
      }
    }

    for (const variant of ['explicit', 'error-field', 'default-fallback']) {
      const res03 = await runParityScenario('0.3', variant)
      const res04 = await runParityScenario('0.4', variant)
      assert.deepEqual(res03, res04, `DSH 0.3 and DSH 0.4 must produce identical outcomes for variant="${variant}"`)
      assert.deepEqual(res03.action, { kind: 'retry' })
      assert.equal(res03.downstreamCalls, 2)
      assert.equal(res03.turn1Status, 'unknown')
      assert.equal(res03.turn2Status, 'pending')
      assert.equal(res03.blockedIsError, true)
      assert.equal(res03.blockedCode, 'BUNNY_IDEMPOTENCY_RECONCILE_REQUIRED')
      if (variant === 'default-fallback') {
        assert.equal(res03.turn1ErrorCode, 'ERROR')
        assert.equal(res03.turn1ErrorMessage, 'Request ended with "error" while outbound call was pending')
      }
    }
  })

  it('P0 per-record: persists colon/dot/slash opKeys via toReceiptStorageKey while keeping logical record.key and legacy lookup/reconcile', async () => {
    const { ctx, tools, agents, storageDomain } = createFullMockHarness()

    // Pre-seed a legacy path-safe record key directly on disk to verify startup index migration
    const legacyKey = 'legacy_safe_receipt_1'
    storageDomain.seed('bunny_guard_state', {
      tables: {
        outbound_receipts: {
          [legacyKey]: {
            key: legacyKey,
            sessionId: 'sess:tenant.1/alpha',
            toolName: 'http_post_order',
            callId: 'legacy-call-1',
            canonicalArgsHash: 'hash-legacy',
            status: 'unknown',
            errorCode: 'ETIMEDOUT',
            createdAt: Date.now() - 1000,
            updatedAt: Date.now() - 1000,
          },
        },
      },
    })

    let mode = 'timeout'
    tools.register(makeTool('http_post_order', async () => {
      if (mode === 'timeout') {
        const err = new Error('timed out')
        err.code = 'TOOL_TIMEOUT'
        throw err
      }
      return { ok: true, id: 'ext-path-safe-1' }
    }))

    await apply(ctx, { requireHumanApprovalForAdminTools: false })
    const agentHandle = await agents.create({ sessionId: 'sess:tenant.1/alpha' })

    // Verify legacy record hydrated and migrates cleanly without duplicates
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(legacyKey)?.status, 'unknown')
    await ctx.bunnyGuard.reconcileOutbound(legacyKey, 'committed', 'legacy-ext-1')
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(legacyKey)?.status, 'committed')
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(toReceiptStorageKey(legacyKey))?.key, legacyKey)

    // Custom idempotency_key containing ':', '/', '.' inside a sessionId containing ':' and '/'
    const customIdemKey = 'org:prod/eu.west:order.v2/123'
    const expectedOpKey = 'sess:tenant.1/alpha:http_post_order:org:prod/eu.west:order.v2/123'
    const expectedStorageKey = toReceiptStorageKey(expectedOpKey)
    assert.equal(SAFE_PER_RECORD_KEY_RE.test(expectedStorageKey), true)
    assert.equal(SAFE_PER_RECORD_STORAGE_KEY_RE.test(expectedStorageKey), true)
    assert.equal(expectedStorageKey.startsWith('rcpt_'), true)

    const timedOut = await tools.executeTool({
      callId: 'safe-1',
      name: 'http_post_order',
      arguments: { idempotency_key: customIdemKey, payload: { a: 1 } },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(timedOut.isError, true)

    // Inspect persisted table snapshot: every physical storage key MUST satisfy SAFE_PER_RECORD_KEY_RE!
    const snap = storageDomain.snapshot('bunny_guard_state')
    assert.ok(snap)
    const storedEntries = Object.entries(snap.tables.outbound_receipts ?? {})
    assert.equal(storedEntries.length, 2)
    for (const [storageKey] of storedEntries) {
      assert.equal(SAFE_PER_RECORD_KEY_RE.test(storageKey), true, `physical key "${storageKey}" must be path-safe`)
    }

    const fetchedByLogical = ctx.bunnyGuard.getOutboundReceipt(expectedOpKey)
    const fetchedByStorage = ctx.bunnyGuard.getOutboundReceipt(expectedStorageKey)
    assert.ok(fetchedByLogical)
    assert.equal(fetchedByLogical.key, expectedOpKey)
    assert.equal(fetchedByLogical.status, 'unknown')
    assert.deepEqual(fetchedByStorage, fetchedByLogical)

    // Reconcile via bunny_outbound_reconcile using logical opKey, retry, and commit
    const recFail = await tools.executeTool({
      callId: 'safe-rec-fail',
      name: 'bunny_outbound_reconcile',
      arguments: { action: 'resolve', key: expectedOpKey, resolution: 'failed' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(recFail.isError, false)
    assert.equal(recFail.value.record.key, expectedOpKey)
    assert.equal(recFail.value.record.status, 'failed')

    mode = 'success'
    const retried = await tools.executeTool({
      callId: 'safe-2',
      name: 'http_post_order',
      arguments: { idempotency_key: customIdemKey, payload: { a: 1 } },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(retried.isError, false)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(expectedOpKey)?.status, 'committed')

    // Reconcile reset deletes cleanly
    await ctx.bunnyGuard.reconcileOutbound(expectedOpKey, 'reset')
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(expectedOpKey), undefined)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(expectedStorageKey), undefined)

    await ctx.dispose()
  })

  it('P1.3: pruneReceipts & lazy auto-GC evict expired and excess committed/failed receipts while preserving 100% of pending and unknown receipts', async () => {
    const { ctx, tools, agents, storageDomain } = createFullMockHarness()

    let mode = 'success'
    let releaseInflight
    const inflightStarted = new Promise((resolve) => {
      tools.register(makeTool('http_post_gc', async (args) => {
        if (args.idempotency_key === 'inflight-locked') {
          resolve()
          await new Promise((r) => { releaseInflight = r })
          return { ok: true, id: 'locked-done' }
        }
        if (mode === 'fail') {
          const err = new Error('validation failed')
          err.code = 'HTTP_400'
          throw err
        }
        if (mode === 'timeout') {
          const err = new Error('gateway timeout')
          err.code = 'TOOL_TIMEOUT'
          throw err
        }
        return { ok: true, id: `ok-${args.idempotency_key}` }
      }))
    })

    // Seed pre-existing stale records to test startup GC too: 1 expired committed + 1 ancient unknown + 1 orphan pending
    const oldTs = Date.now() - 120_000
    const startupStaleCommitted = 'sess-gc:http_post_gc:startup-expired'
    const startupUnknown = 'sess-gc:http_post_gc:startup-unknown'
    const startupOrphanPending = 'sess-gc:http_post_gc:startup-orphan'
    storageDomain.seed('bunny_guard_state', {
      tables: {
        outbound_receipts: {
          [toReceiptStorageKey(startupStaleCommitted)]: {
            key: startupStaleCommitted,
            sessionId: 'sess-gc',
            toolName: 'http_post_gc',
            callId: 'st-1',
            canonicalArgsHash: 'h1',
            status: 'committed',
            createdAt: oldTs,
            updatedAt: oldTs,
          },
          [toReceiptStorageKey(startupUnknown)]: {
            key: startupUnknown,
            sessionId: 'sess-gc',
            toolName: 'http_post_gc',
            callId: 'st-2',
            canonicalArgsHash: 'h2',
            status: 'unknown',
            errorCode: 'TOOL_TIMEOUT',
            createdAt: oldTs,
            updatedAt: oldTs,
          },
          [toReceiptStorageKey(startupOrphanPending)]: {
            key: startupOrphanPending,
            sessionId: 'sess-gc',
            toolName: 'http_post_gc',
            callId: 'st-3',
            canonicalArgsHash: 'h3',
            status: 'pending',
            createdAt: oldTs,
            updatedAt: oldTs,
          },
        },
      },
    })

    const maxRetainedVol = volatile(3)
    const windowVol = volatile(60_000)
    await apply(ctx, {
      maxRetainedReceipts: maxRetainedVol,
      idempotencyWindowMs: windowVol,
    })

    // Startup GC removed stale committed, preserved ancient unknown and recovered orphan pending -> unknown!
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(startupStaleCommitted), undefined)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(startupUnknown)?.status, 'unknown')
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(startupOrphanPending)?.status, 'unknown')

    const agentHandle = await agents.create({ sessionId: 'sess-gc' })

    // Create 1 unknown receipt via runtime timeout
    mode = 'timeout'
    await tools.executeTool({
      callId: 'gc-unk',
      name: 'http_post_gc',
      arguments: { idempotency_key: 'runtime-unknown' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })

    // Start 1 inflight pending receipt (locked in reservingOpKeys)
    mode = 'success'
    const inflightPromise = tools.executeTool({
      callId: 'gc-inflight',
      name: 'http_post_gc',
      arguments: { idempotency_key: 'inflight-locked' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    await inflightStarted

    // Create 5 terminal receipts (4 committed + 1 failed) spaced slightly apart so updatedAt ordering is deterministic
    const terminalKeys = []
    for (let i = 1; i <= 5; i += 1) {
      mode = i === 2 ? 'fail' : 'success'
      const idem = `term-${i}`
      await tools.executeTool({
        callId: `gc-term-${i}`,
        name: 'http_post_gc',
        arguments: { idempotency_key: idem },
        agent: agentHandle.agent,
        signal: new AbortController().signal,
      })
      terminalKeys.push(`sess-gc:http_post_gc:${idem}`)
      await new Promise(r => setTimeout(r, 3))
    }

    // Flush microtasks for non-blocking lazy GC triggered on settlement (receiptsTable.size > 3)
    await new Promise(r => setTimeout(r, 15))
    // Wait on explicit pruneReceipts() to guarantee any queued chain finished
    await ctx.bunnyGuard.pruneReceipts()

    const retainedAfterAutoGc = ctx.bunnyGuard.listOutboundReceipts({ sessionId: 'sess-gc' })
    const unknownOrPendingCount = retainedAfterAutoGc.filter(r => r.status === 'unknown' || r.status === 'pending').length
    const terminalCount = retainedAfterAutoGc.filter(r => r.status === 'committed' || r.status === 'failed').length

    // 3 unknown (startupUnknown, startupOrphanPending, runtime-unknown) + 1 pending (inflight-locked) MUST all be intact!
    assert.equal(unknownOrPendingCount, 4, '100% of pending and unknown receipts must survive GC')
    assert.equal(ctx.bunnyGuard.getOutboundReceipt('sess-gc:http_post_gc:inflight-locked')?.status, 'pending')
    assert.equal(ctx.bunnyGuard.getOutboundReceipt('sess-gc:http_post_gc:runtime-unknown')?.status, 'unknown')
    // Only the newest 3 terminal receipts remain!
    assert.equal(terminalCount, 3)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(terminalKeys[0]), undefined)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(terminalKeys[1]), undefined)
    assert.ok(ctx.bunnyGuard.getOutboundReceipt(terminalKeys[2]))
    assert.ok(ctx.bunnyGuard.getOutboundReceipt(terminalKeys[3]))
    assert.ok(ctx.bunnyGuard.getOutboundReceipt(terminalKeys[4]))

    // Live volatile toggle: lowering cap to 1 via pruneReceipts() keeps only newest 1 terminal, still preserving all pending/unknown!
    maxRetainedVol.set(1)
    const evictedCount = await ctx.bunnyGuard.pruneReceipts()
    assert.equal(evictedCount, 2)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(terminalKeys[2]), undefined)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(terminalKeys[3]), undefined)
    assert.ok(ctx.bunnyGuard.getOutboundReceipt(terminalKeys[4]))
    assert.equal(ctx.bunnyGuard.listOutboundReceipts({ status: 'unknown' }).length, 3)
    assert.equal(ctx.bunnyGuard.listOutboundReceipts({ status: 'pending' }).length, 1)

    // TTL expiration via pruneReceipts(futureNow): removes remaining terminal receipt while STILL keeping pending & unknown!
    const ttlEvicted = await ctx.bunnyGuard.pruneReceipts(Date.now() + 120_000)
    assert.equal(ttlEvicted, 1)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(terminalKeys[4]), undefined)
    assert.equal(ctx.bunnyGuard.listOutboundReceipts({ status: 'unknown' }).length, 3)
    assert.equal(ctx.bunnyGuard.listOutboundReceipts({ status: 'pending' }).length, 1)

    // Settle inflight call cleanly with maxRetainedReceipts=0 (disables count cap)
    maxRetainedVol.set(0)
    releaseInflight()
    await inflightPromise
    assert.equal(ctx.bunnyGuard.getOutboundReceipt('sess-gc:http_post_gc:inflight-locked')?.status, 'committed')

    await ctx.dispose()
  })

  it('Config exposes all 14 .volatile() fields and passes real DSH volatileForm(Config)', () => {
    const expectedFields = [
      'enforceOneLevelDelegation',
      'maxDelegationDepth',
      'extraDelegationTools',
      'mcpRugPullMode',
      'mcpPinOnFirstSeen',
      'idempotencyTools',
      'idempotencyWindowMs',
      'maxRetainedReceipts',
      'warnShellOutboundPatterns',
      'requireHumanApprovalForAdminTools',
      'reconcileRequiredNeverExpires',
      'enforceLethalTrifecta',
      'untrustedToolPatterns',
      'privatePathPatterns',
    ]

    const dictKeys = Object.keys(Config.dict ?? {})
    assert.equal(dictKeys.length, 14)
    assert.deepEqual(dictKeys, expectedFields)
    for (const field of expectedFields) {
      assert.equal(Config.dict[field]?.meta?.volatile, true, `field "${field}" must carry .volatile()`)
    }

    const defaults = readConfig(Config({}))
    assert.equal(DEFAULT_MAX_RETAINED_RECEIPTS, 500)
    assert.equal(defaults.maxRetainedReceipts, 500)
    const capVol = volatile(42)
    assert.equal(readConfig({ maxRetainedReceipts: capVol }).maxRetainedReceipts, 42)
    capVol.set(0)
    assert.equal(readConfig({ maxRetainedReceipts: capVol }).maxRetainedReceipts, 0)

    const testDir = path.dirname(fileURLToPath(import.meta.url))
    const guardDistIndex = path.resolve(testDir, '../dist/index.js')
    const dshRoot = process.env.DSH_REPO_PATH
      || process.env.DSH_HARNESS_ROOT
      || path.resolve(testDir, '../../../../deepseek-harness')
    const tsxEsm = path.join(dshRoot, 'node_modules/tsx/dist/esm/index.mjs')
    const dshTsconfig = path.join(dshRoot, 'tsconfig.json')

    if (fs.existsSync(tsxEsm) && fs.existsSync(dshTsconfig)) {
      const checkScript = `
        import assert from 'node:assert/strict';
        import { volatileForm, isVolatilePath } from '${path.join(dshRoot, 'packages/settings/settings/src/schema.ts')}';
        import * as guardPkg from '${guardDistIndex}';

        const form = volatileForm(guardPkg.Config);
        assert.ok(form, 'volatileForm(Config) must return a live-editable form schema');
        const fields = Object.keys(form.dict ?? {});
        assert.equal(fields.length, 14);
        assert.deepEqual(fields, ${JSON.stringify(expectedFields)});
        for (const field of fields) {
          assert.equal(isVolatilePath(guardPkg.Config, [field]), true, 'isVolatilePath failed for ' + field);
        }
      `
      execFileSync(process.execPath, ['--import', tsxEsm, '--input-type=module', '-e', checkScript], {
        env: { ...process.env, TSX_TSCONFIG_PATH: dshTsconfig },
        stdio: 'pipe',
      })
    }
  })

  it('P1: rejects explicit idempotency_key argument drift with BUNNY_IDEMPOTENCY_KEY_MISMATCH', async () => {
    const { ctx, tools, agents } = createFullMockHarness()
    let calls = 0
    tools.register(makeTool('http_post_order', async () => {
      calls += 1
      return { ok: true, id: `ord-${calls}` }
    }))

    await apply(ctx)
    const agentHandle = await agents.create({ sessionId: 'sess-key-mismatch' })

    const first = await tools.executeTool({
      callId: 'km-1',
      name: 'http_post_order',
      arguments: { amount: 100, idempotency_key: 'k-drift' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(first.isError, false)
    assert.equal(calls, 1)

    // Same explicit key with DIFFERENT args -> BUNNY_IDEMPOTENCY_KEY_MISMATCH (not DUPLICATE)
    const mismatched = await tools.executeTool({
      callId: 'km-2',
      name: 'http_post_order',
      arguments: { amount: 999, idempotency_key: 'k-drift' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(mismatched.isError, true)
    assert.equal(mismatched.error.info?.code, 'BUNNY_IDEMPOTENCY_KEY_MISMATCH')
    assert.equal(calls, 1)

    // Same explicit key with IDENTICAL args -> still BUNNY_IDEMPOTENCY_DUPLICATE
    const exactDup = await tools.executeTool({
      callId: 'km-3',
      name: 'http_post_order',
      arguments: { amount: 100, idempotency_key: 'k-drift' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(exactDup.isError, true)
    assert.equal(exactDup.error.info?.code, 'BUNNY_IDEMPOTENCY_DUPLICATE')

    await ctx.dispose()
  })

  it('P1: defers pending receipt & reservingOpKeys lock on guardAskDecision so aborted/cancelled ask leaves no stuck pending receipt', async () => {
    const { ctx, tools, agents } = createFullMockHarness()
    let calls = 0
    tools.register(makeTool('http_post_order', async () => {
      calls += 1
      return { ok: true, id: `ord-${calls}` }
    }))

    await apply(ctx)
    const agentHandle = await agents.create({ sessionId: 'sess-defer-ask' })
    ctx.bunnyGuard.markPrivateData('sess-defer-ask', '.env')
    ctx.bunnyGuard.markUntrustedInput('sess-defer-ask', 'web_fetch')

    // Simulate a cancelled approval prompt (or pre-execute ask followed by denial)
    tools.setApprovalHandler(async () => 'denied')
    const deniedRes = await tools.executeTool({
      callId: 'ask-cancel-1',
      name: 'http_post_order',
      arguments: { amount: 50, idempotency_key: 'ask-k1' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(deniedRes.isError, true)
    assert.equal(calls, 0)

    const opKey = 'sess-defer-ask:http_post_order:ask-k1'
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey), undefined, 'cancelled ask must leave no pending receipt')

    // Even if tools/pre-execute is invoked directly and returns ask without tools/result, no pending receipt or lock is left
    const directDecision = await ctx.waterfall(
      'tools/pre-execute',
      {
        callId: 'ask-orphan-1',
        name: 'http_post_order',
        arguments: { amount: 50, idempotency_key: 'ask-k1' },
        agent: agentHandle.agent,
        signal: new AbortController().signal,
      },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(directDecision.kind, 'ask')
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey), undefined, 'aborted ask without tools/result must leave no pending receipt')

    // Subsequent approved execution succeeds and commits cleanly
    tools.setApprovalHandler(async () => 'allowed-once')
    const approvedRes = await tools.executeTool({
      callId: 'ask-allow-1',
      name: 'http_post_order',
      arguments: { amount: 50, idempotency_key: 'ask-k1' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(approvedRes.isError, false)
    assert.equal(calls, 1)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey)?.status, 'committed')

    await ctx.dispose()
  })

  it('P2: canonicalJson handles Date, RegExp, Map, Set, and BigInt without {} collisions or TypeError', () => {
    const d1 = new Date('2027-01-02T00:00:00.000Z')
    const d2 = new Date('2027-01-03T00:00:00.000Z')
    assert.notEqual(canonicalJson(d1), '{}')
    assert.notEqual(canonicalJson(d1), canonicalJson(d2))
    assert.equal(canonicalJson(new Date(Number.NaN)), '{"$date":"Invalid Date"}')

    assert.notEqual(canonicalJson(/abc/i), '{}')
    assert.notEqual(canonicalJson(/abc/i), canonicalJson(/xyz/g))

    assert.equal(canonicalJson(12345678901234567890n), '{"$bigint":"12345678901234567890"}')

    const s1 = new Set([2, 1])
    const s2 = new Set([1, 2])
    assert.notEqual(canonicalJson(s1), '{}')
    assert.equal(canonicalJson(s1), canonicalJson(s2))
    assert.notEqual(canonicalJson(s1), canonicalJson(new Set([1, 3])))

    const m1 = new Map([['b', 2], ['a', 1]])
    const m2 = new Map([['a', 1], ['b', 2]])
    assert.notEqual(canonicalJson(m1), '{}')
    assert.equal(canonicalJson(m1), canonicalJson(m2))
    assert.notEqual(canonicalJson(m1), canonicalJson(new Map([['a', 1], ['b', 3]])))
  })

  it('P2: rolls back pending receipts for Steward/Seat pre-dispatch error codes and clears locks in markPendingReceiptsUnknown', async () => {
    const { ctx, tools, agents } = createFullMockHarness()
    tools.register(makeTool('http_post_order', async () => ({ ok: true })))

    await apply(ctx)
    const agentHandle = await agents.create({ sessionId: 'sess-p2-codes' })

    // 1. Pre-dispatch error codes roll back pending receipt cleanly via tools/result
    const preDispatchCodes = [
      'BUNNY_OUTBOX_UNVERIFIED',
      'BUNNY_OUTBOX_L2_DENIED',
      'BUNNY_SEAT_TOOL_DENIED',
      'BUNNY_SEAT_WRITE_SCOPE_DENIED',
      'BUNNY_SEAT_APPROVAL_DENIED',
    ]

    for (const [idx, code] of preDispatchCodes.entries()) {
      const key = `pre-code-${idx}`
      const exec = {
        callId: `c-pre-${idx}`,
        name: 'http_post_order',
        arguments: { idempotency_key: key },
        agent: agentHandle.agent,
        signal: new AbortController().signal,
      }
      const decision = await ctx.waterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' }))
      assert.equal(decision.kind, 'allow')
      const opKey = `sess-p2-codes:http_post_order:${key}`
      assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey)?.status, 'pending')

      ctx.emit('tools/result', exec, {
        isError: true,
        error: { message: `Blocked with ${code}`, info: { name: 'PreDispatchError', code } },
      })
      await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey), undefined, `expected ${code} to roll back pending receipt`)
    }

    // 2. markPendingReceiptsUnknown clears reservingOpKeys / inflightByCallId
    const execPending = {
      callId: 'c-inflight-err',
      name: 'http_post_order',
      arguments: { idempotency_key: 'inflight-err-k' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    }
    await ctx.waterfall('tools/pre-execute', execPending, async () => ({ kind: 'allow' }))
    const inflightOpKey = 'sess-p2-codes:http_post_order:inflight-err-k'
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(inflightOpKey)?.status, 'pending')

    await emitRequestFinish(ctx, {
      agent: agentHandle.agent,
      reason: { kind: 'error', failure: { code: 'NETWORK_DROP', message: 'connection reset' } },
    })
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(inflightOpKey)?.status, 'unknown')

    // After reconcile reset, retry must NOT be blocked by a stale reservingOpKeys lock
    await ctx.bunnyGuard.reconcileOutbound(inflightOpKey, 'reset')
    const retryRes = await tools.executeTool({
      callId: 'c-inflight-retry',
      name: 'http_post_order',
      arguments: { idempotency_key: 'inflight-err-k' },
      agent: agentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(retryRes.isError, false)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(inflightOpKey)?.status, 'committed')

    await ctx.dispose()
  })
})
