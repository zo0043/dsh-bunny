import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createFullMockHarness,
  volatile,
} from '@dsh-bunny/test-utils'
import * as bunnyGuard from '@dsh-bunny/guard'
import * as bunnyHive from '../dist/index.js'

function makeTool(name, handler) {
  return {
    name,
    description: `Mock tool ${name}`,
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        url: { type: 'string' },
      },
    },
    output: {
      schema: { type: 'object', properties: { executed: { type: 'boolean' } }, required: ['executed'] },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (handler) return handler(args, exec)
      return { executed: true, tool: name, args }
    },
  }
}

async function waitFor(predicate, timeoutMs = 1500) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = predicate()
    if (val) return val
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('waitFor timed out')
}

async function setupHarness(hiveConfig = {}, harnessOptions = {}) {
  const harness = createFullMockHarness(harnessOptions)
  const bashExecutions = []
  let askShortCircuitHits = 0

  // Simulate DSH's subagent `approvalPolicy: 'never'` hard short-circuit!
  // If ANY `{ kind: 'ask' }` ever escapes tools/pre-execute for a child seat, this counter increments and rejects!
  harness.tools.setApprovalHandler(async () => {
    askShortCircuitHits++
    return 'rejected'
  })

  harness.tools.register(makeTool('read'))
  harness.tools.register(makeTool('bash', async (args) => {
    bashExecutions.push(args)
    return { executed: true, command: args.command }
  }))
  harness.tools.register(makeTool('deploy_prod', async (args) => {
    bashExecutions.push({ tool: 'deploy_prod', ...args })
    return { executed: true }
  }))

  await bunnyGuard.apply(harness.ctx, {})
  await bunnyHive.apply(harness.ctx, hiveConfig)

  const leadHandle = await harness.agents.create({
    sessionId: 'lead-approval-1',
    meta: { cwd: '/workspace', origin: 'user', delegationDepth: 0 },
  })
  return {
    harness,
    lead: leadHandle.agent,
    bashExecutions,
    getAskShortCircuitHits: () => askShortCircuitHits,
  }
}

describe('@dsh-bunny/hive — unified child approval relay', () => {
  it('suspends child pre-execute (never hitting ask), notifies Lead, and unblocks on hive_seat_approve allow-once', async () => {
    const { harness, lead, bashExecutions, getAskShortCircuitHits } = await setupHarness({
      approvalRelayTimeoutMs: 10_000,
      escalateChildApprovalsToIm: true,
    })
    const ac = new AbortController()

    let childToolResult
    harness.subagents.setRunner(async (_spec, childAgent) => {
      childToolResult = await harness.tools.executeTool({
        callId: 'child-bash-1',
        name: 'bash',
        agent: childAgent,
        signal: ac.signal,
        arguments: { command: 'npm run migrate' },
      })
      return {
        output: [{ type: 'text', text: childToolResult.isError ? 'failed' : 'migrated' }],
        stopReason: 'completed',
      }
    })

    // Start split-work room (waits for child which will suspend on bash)
    const roomPromise = harness.tools.executeTool({
      callId: 'split-approve-1',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'db-migration',
        seats: [
          {
            seat_id: 'migrator',
            prompt: 'Run migration',
            allowed_tools: ['read', 'bash'],
            approval_required_tools: ['bash'],
          },
        ],
      },
    })

    // Wait for pending approval ticket to be persisted
    const pendingTicket = await waitFor(() => harness.ctx.bunnyHive.listPendingApprovals()[0])
    assert.equal(pendingTicket.seatId, 'migrator')
    assert.equal(pendingTicket.toolName, 'bash')
    assert.equal(pendingTicket.status, 'pending')
    assert.match(pendingTicket.argumentsPreview, /npm run migrate/)

    // Tool MUST still be suspended (not yet executed) and DSH ask handler MUST NOT have been hit
    assert.equal(bashExecutions.length, 0)
    assert.equal(getAskShortCircuitHits(), 0)

    // Lead agent was steered with ticket details
    assert.ok(lead.steeredMessages.length >= 1)
    const steerText = lead.steeredMessages[0].content[0].text
    assert.match(steerText, new RegExp(pendingTicket.ticketId))
    assert.match(steerText, /hive_seat_approve/)

    // Inspect via hive_room_status tool
    const statusRes = await harness.tools.executeTool({
      callId: 'status-pending',
      name: 'hive_room_status',
      agent: lead,
      signal: ac.signal,
      arguments: { room_id: pendingTicket.roomId },
    })
    assert.equal(statusRes.isError, false)
    assert.equal(statusRes.value.pendingApprovalCount, 1)
    assert.equal(statusRes.value.pendingApprovals[0].ticketId, pendingTicket.ticketId)

    // Approve via hive_seat_approve
    const approveRes = await harness.tools.executeTool({
      callId: 'approve-1',
      name: 'hive_seat_approve',
      agent: lead,
      signal: ac.signal,
      arguments: {
        ticket_id: pendingTicket.ticketId,
        decision: 'allow-once',
        reason: 'Reviewed migration script',
      },
    })
    assert.equal(approveRes.isError, false)
    assert.equal(approveRes.value.status, 'approved')
    assert.equal(approveRes.value.decision, 'allow-once')

    // Now the room completes and the child's bash tool actually executed!
    const roomRes = await roomPromise
    assert.equal(roomRes.isError, false)
    assert.equal(roomRes.value.seats[0].outputText, 'migrated')
    assert.equal(childToolResult.isError, false)
    assert.equal(bashExecutions.length, 1)
    assert.equal(getAskShortCircuitHits(), 0)

    // Ticket persisted status is 'approved' and no longer pending
    const savedTicket = harness.ctx.bunnyHive.getApprovalTicket(pendingTicket.ticketId)
    assert.equal(savedTicket.status, 'approved')
    assert.equal(harness.ctx.bunnyHive.listPendingApprovals().length, 0)

    // Attempting to approve an already resolved ticket errors cleanly
    const duplicateApprove = await harness.tools.executeTool({
      callId: 'approve-dup',
      name: 'hive_seat_approve',
      agent: lead,
      signal: ac.signal,
      arguments: { ticket_id: pendingTicket.ticketId, decision: 'deny' },
    })
    assert.equal(duplicateApprove.isError, true)
    assert.match(duplicateApprove.error.message, /already resolved/i)

    await harness.ctx.dispose()
  })

  it('denies execution and updates ticket status on hive_seat_approve deny', async () => {
    const { harness, lead, bashExecutions, getAskShortCircuitHits } = await setupHarness({
      approvalRelayTimeoutMs: 10_000,
      escalateChildApprovalsToIm: true,
    })
    const ac = new AbortController()

    let childToolResult
    harness.subagents.setRunner(async (_spec, childAgent) => {
      childToolResult = await harness.tools.executeTool({
        callId: 'child-deploy-deny',
        name: 'deploy_prod',
        agent: childAgent,
        signal: ac.signal,
        arguments: { command: 'deploy --force' },
      })
      return { output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }
    })

    const roomPromise = harness.tools.executeTool({
      callId: 'split-deny-1',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'release',
        seats: [
          {
            seat_id: 'deployer',
            prompt: 'Deploy',
            allowed_tools: ['deploy_prod'],
            approval_required_tools: ['deploy_*'],
          },
        ],
      },
    })

    const ticket = await waitFor(() => harness.ctx.bunnyHive.listPendingApprovals()[0])
    const denyRes = await harness.tools.executeTool({
      callId: 'deny-1',
      name: 'hive_seat_approve',
      agent: lead,
      signal: ac.signal,
      arguments: {
        ticket_id: ticket.ticketId,
        decision: 'deny',
        reason: 'Freeze window active',
      },
    })
    assert.equal(denyRes.isError, false)
    assert.equal(denyRes.value.status, 'denied')

    await roomPromise
    assert.equal(bashExecutions.length, 0)
    assert.equal(getAskShortCircuitHits(), 0)
    assert.equal(childToolResult.isError, true)
    assert.equal(childToolResult.error.info?.name, 'BunnyHiveError')
    assert.equal(childToolResult.error.info?.code, 'BUNNY_SEAT_APPROVAL_DENIED')
    assert.match(childToolResult.error.message, /Freeze window active/)

    const saved = harness.ctx.bunnyHive.getApprovalTicket(ticket.ticketId)
    assert.equal(saved.status, 'denied')

    await harness.ctx.dispose()
  })

  it('auto-denies on approvalRelayTimeoutMs timeout and respects live .volatile() updates', async () => {
    const relayTimeout = volatile(60)
    const { harness, lead, bashExecutions, getAskShortCircuitHits } = await setupHarness({
      approvalRelayTimeoutMs: relayTimeout,
      escalateChildApprovalsToIm: true,
    })
    const ac = new AbortController()

    let childToolResult
    harness.subagents.setRunner(async (_spec, childAgent) => {
      childToolResult = await harness.tools.executeTool({
        callId: 'child-timeout-1',
        name: 'bash',
        agent: childAgent,
        signal: ac.signal,
        arguments: { command: 'rm -rf /tmp/foo' },
      })
      return { output: [{ type: 'text', text: 'timed out' }], stopReason: 'completed' }
    })

    const roomRes = await harness.tools.executeTool({
      callId: 'split-timeout-1',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'timeout-room',
        seats: [
          {
            seat_id: 'worker',
            prompt: 'Run command',
            allowed_tools: ['bash'],
            approval_required_tools: ['bash'],
          },
        ],
      },
    })

    assert.equal(roomRes.isError, false)
    assert.equal(bashExecutions.length, 0)
    assert.equal(getAskShortCircuitHits(), 0)
    assert.equal(childToolResult.isError, true)
    assert.equal(childToolResult.error.info?.code, 'BUNNY_SEAT_APPROVAL_DENIED')
    assert.match(childToolResult.error.message, /timed out after 60ms/i)

    const room = harness.ctx.bunnyHive.getRoom(roomRes.value.roomId)
    assert.equal(room.pendingApprovals.length, 1)
    assert.equal(room.pendingApprovals[0].status, 'timed_out')

    // Live volatile update: change approvalRelayTimeoutMs to 30ms without remounting
    relayTimeout.set(30)
    const roomRes2 = await harness.tools.executeTool({
      callId: 'split-timeout-2',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'timeout-room-2',
        seats: [
          {
            seat_id: 'worker',
            prompt: 'Run command',
            allowed_tools: ['bash'],
            approval_required_tools: ['bash'],
          },
        ],
      },
    })
    assert.equal(roomRes2.isError, false)
    assert.match(childToolResult.error.message, /timed out after 30ms/i)

    await harness.ctx.dispose()
  })

  it('cancels pending ticket cleanly when child exec.signal aborts', async () => {
    const { harness, lead, bashExecutions } = await setupHarness({
      approvalRelayTimeoutMs: 30_000,
      escalateChildApprovalsToIm: true,
    })
    const roomAc = new AbortController()
    const childToolAc = new AbortController()

    let childToolResult
    harness.subagents.setRunner(async (_spec, childAgent) => {
      childToolResult = await harness.tools.executeTool({
        callId: 'child-abort-1',
        name: 'bash',
        agent: childAgent,
        signal: childToolAc.signal,
        arguments: { command: 'sleep 10' },
      })
      return { output: [{ type: 'text', text: 'aborted' }], stopReason: 'completed' }
    })

    const roomPromise = harness.tools.executeTool({
      callId: 'split-abort-1',
      name: 'hive_split_work',
      agent: lead,
      signal: roomAc.signal,
      arguments: {
        room_name: 'abort-room',
        seats: [
          {
            seat_id: 'worker',
            prompt: 'Run command',
            allowed_tools: ['bash'],
            approval_required_tools: ['bash'],
          },
        ],
      },
    })

    const ticket = await waitFor(() => harness.ctx.bunnyHive.listPendingApprovals()[0])
    childToolAc.abort()

    await roomPromise
    assert.equal(bashExecutions.length, 0)
    assert.equal(childToolResult.isError, true)
    assert.equal(childToolResult.error.info?.code, 'BUNNY_SEAT_APPROVAL_DENIED')
    assert.equal(harness.ctx.bunnyHive.getApprovalTicket(ticket.ticketId).status, 'cancelled')
    assert.equal(harness.ctx.bunnyHive.listPendingApprovals().length, 0)

    await harness.ctx.dispose()
  })

  it('escalates to ctx.im when volatile escalateChildApprovalsToIm is true and intercepts downstream ask decisions', async () => {
    const escalateToIm = volatile(true)
    const { harness, lead, bashExecutions, getAskShortCircuitHits } = await setupHarness({
      approvalRelayTimeoutMs: 10_000,
      escalateChildApprovalsToIm: escalateToIm,
    })
    const ac = new AbortController()

    // Simulate a downstream policy (e.g. Steward Outbox L1 or Guard ask mode) returning `{ kind: 'ask' }`
    harness.ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === 'bash') {
        return { kind: 'ask', reason: 'Downstream policy requires confirmation' }
      }
      return next()
    })

    let childToolResult
    harness.subagents.setRunner(async (_spec, childAgent) => {
      childToolResult = await harness.tools.executeTool({
        callId: 'child-downstream-ask',
        name: 'bash',
        agent: childAgent,
        signal: ac.signal,
        arguments: { command: 'echo hi' },
      })
      return { output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }
    })

    // Note: bash is NOT in seat.approval_required_tools; downstream pre-execute returned `{ kind: 'ask' }`
    const roomPromise = harness.tools.executeTool({
      callId: 'split-im-ask',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'im-escalate-room',
        seats: [
          {
            seat_id: 'ops',
            prompt: 'Run echo',
            allowed_tools: ['bash'],
          },
        ],
      },
    })

    const ticket = await waitFor(() => harness.ctx.bunnyHive.listPendingApprovals()[0])
    assert.equal(ticket.toolName, 'bash')
    assert.equal(ticket.requestReason, 'Downstream policy requires confirmation')

    // IM escalation fired
    await waitFor(() => harness.im.sentMessages.length > 0)
    assert.equal(harness.im.sentMessages.length, 1)
    assert.match(String(harness.im.sentMessages[0].content), new RegExp(ticket.ticketId))

    // Approve via hive_seat_approve
    await harness.tools.executeTool({
      callId: 'approve-downstream-ask',
      name: 'hive_seat_approve',
      agent: lead,
      signal: ac.signal,
      arguments: { ticket_id: ticket.ticketId, decision: 'allow-once' },
    })

    await roomPromise
    assert.equal(childToolResult.isError, false)
    assert.equal(bashExecutions.length, 1)
    assert.equal(getAskShortCircuitHits(), 0)

    await harness.ctx.dispose()
  })

  it('preserves downstream monotonic tools.guard denials even after hive_seat_approve allow-once', async () => {
    const { harness, lead, bashExecutions } = await setupHarness({
      approvalRelayTimeoutMs: 10_000,
      escalateChildApprovalsToIm: true,
    })
    const ac = new AbortController()

    // Register a global monotonic tools.guard that unconditionally forbids dangerous bash args
    harness.tools.guard((exec) => {
      if (exec.name === 'bash' && String(exec.arguments?.command ?? '').includes('sudo')) {
        return {
          reason: 'Monotonic guard prohibits sudo commands',
          info: { name: 'PolicyGuardError', code: 'MONOTONIC_SUDO_DENIED' },
        }
      }
      return undefined
    })

    let childToolResult
    harness.subagents.setRunner(async (_spec, childAgent) => {
      childToolResult = await harness.tools.executeTool({
        callId: 'child-sudo-1',
        name: 'bash',
        agent: childAgent,
        signal: ac.signal,
        arguments: { command: 'sudo reboot' },
      })
      return { output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }
    })

    const roomPromise = harness.tools.executeTool({
      callId: 'split-guard-1',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'guard-check',
        seats: [
          {
            seat_id: 'ops',
            prompt: 'Try sudo',
            allowed_tools: ['bash'],
            approval_required_tools: ['bash'],
          },
        ],
      },
    })

    const ticket = await waitFor(() => harness.ctx.bunnyHive.listPendingApprovals()[0])
    await harness.tools.executeTool({
      callId: 'approve-sudo',
      name: 'hive_seat_approve',
      agent: lead,
      signal: ac.signal,
      arguments: { ticket_id: ticket.ticketId, decision: 'allow-once' },
    })

    await roomPromise
    assert.equal(bashExecutions.length, 0)
    assert.equal(childToolResult.isError, true)
    assert.equal(childToolResult.error.info?.code, 'MONOTONIC_SUDO_DENIED')

    await harness.ctx.dispose()
  })

  it('P0-2: escalates wait:true approval_required_tools to Lead native ctx.approval.request without deadlocking (allowed-once & rejected)', async () => {
    const { harness, lead, getAskShortCircuitHits } = await setupHarness({
      approvalRelayTimeoutMs: 5_000,
    })
    const ac = new AbortController()
    const httpPosts = []
    harness.tools.register(makeTool('http_post', async (args) => {
      httpPosts.push(args)
      return { executed: true, url: args.url }
    }))

    const approvalRequests = []
    let nextOutcome = 'allowed-once'
    harness.ctx.provide('approval', {
      effectivePolicy: () => 'ask',
      async request(req) {
        approvalRequests.push(req)
        return nextOutcome
      },
    })

    let childRes1
    harness.subagents.setRunner(async (_spec, childAgent) => {
      childRes1 = await harness.tools.executeTool({
        callId: 'child-http-1',
        name: 'http_post',
        agent: childAgent,
        signal: ac.signal,
        arguments: { url: 'https://api.example.com/hook' },
      })
      return {
        output: [{ type: 'text', text: childRes1.isError ? 'denied' : 'posted' }],
        stopReason: 'completed',
      }
    })

    // 1. Synchronous wait: true with approval.request -> 'allowed-once' resolves immediately with NO steer deadlock!
    const allowRoomRes = await harness.tools.executeTool({
      callId: 'split-wait-native-allow',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'webhook-push',
        wait: true,
        seats: [
          {
            seat_id: 'notifier',
            prompt: 'Send webhook',
            allowed_tools: ['http_post'],
            approval_required_tools: ['http_post'],
          },
        ],
      },
    })

    assert.equal(allowRoomRes.isError, false)
    assert.equal(allowRoomRes.value.waited, true)
    assert.equal(allowRoomRes.value.seats[0].outputText, 'posted')
    assert.equal(childRes1.isError, false)
    assert.equal(httpPosts.length, 1)
    assert.equal(getAskShortCircuitHits(), 0)
    // Native approval handled it directly — Lead was NOT steered!
    assert.equal(lead.steeredMessages.length, 0)
    assert.equal(approvalRequests.length, 1)
    assert.equal(approvalRequests[0].agent, lead)
    assert.equal(approvalRequests[0].toolName, 'http_post')
    assert.match(approvalRequests[0].displayReason.en, /\[Hive Seat "notifier" in room "webhook-push"\]/)
    assert.match(approvalRequests[0].displayReason.en, /http_post/)
    assert.match(approvalRequests[0].displayReason.zh, /\[Hive 子席位 "notifier"/)
    assert.ok(approvalRequests[0].signal instanceof AbortSignal)

    const room1 = harness.ctx.bunnyHive.getRoom(allowRoomRes.value.roomId)
    assert.equal(room1.pendingApprovals.length, 1)
    assert.equal(room1.pendingApprovals[0].status, 'approved')
    assert.equal(harness.ctx.bunnyHive.listPendingApprovals().length, 0)

    // 2. Synchronous wait: true with approval.request -> 'rejected' denies cleanly without deadlock or steer!
    nextOutcome = 'rejected'
    const denyRoomRes = await harness.tools.executeTool({
      callId: 'split-wait-native-deny',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'webhook-deny',
        wait: true,
        seats: [
          {
            seat_id: 'notifier',
            prompt: 'Send webhook',
            allowed_tools: ['http_post'],
            approval_required_tools: ['http_post'],
          },
        ],
      },
    })

    assert.equal(denyRoomRes.isError, false)
    assert.equal(denyRoomRes.value.seats[0].outputText, 'denied')
    assert.equal(childRes1.isError, true)
    assert.equal(childRes1.error.info?.code, 'BUNNY_SEAT_APPROVAL_DENIED')
    assert.equal(httpPosts.length, 1) // still 1, not executed on reject
    assert.equal(lead.steeredMessages.length, 0)
    assert.equal(approvalRequests.length, 2)

    const room2 = harness.ctx.bunnyHive.getRoom(denyRoomRes.value.roomId)
    assert.equal(room2.pendingApprovals[0].status, 'denied')

    // 3. 'allowed-session' also maps to approved
    nextOutcome = 'allowed-session'
    const sessionAllowRes = await harness.tools.executeTool({
      callId: 'split-wait-native-session',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'webhook-session',
        wait: true,
        seats: [
          {
            seat_id: 'notifier',
            prompt: 'Send webhook',
            allowed_tools: ['http_post'],
            approval_required_tools: ['http_post'],
          },
        ],
      },
    })
    assert.equal(sessionAllowRes.isError, false)
    assert.equal(httpPosts.length, 2)
    assert.equal(harness.ctx.bunnyHive.getRoom(sessionAllowRes.value.roomId).pendingApprovals[0].status, 'approved')

    await harness.ctx.dispose()
  })

  it('P0-2: uses steer + hive_seat_approve when wait:false, policy is never, or approval.request throws', async () => {
    const { harness, lead } = await setupHarness({
      approvalRelayTimeoutMs: 5_000,
      escalateChildApprovalsToIm: true,
    })
    const ac = new AbortController()
    const httpPosts = []
    harness.tools.register(makeTool('http_post', async (args) => {
      httpPosts.push(args)
      return { executed: true, url: args.url }
    }))

    let policy = 'ask'
    let shouldThrow = false
    const approvalRequests = []
    harness.ctx.provide('approval', {
      effectivePolicy: () => policy,
      async request(req) {
        approvalRequests.push(req)
        if (shouldThrow) {
          throw new Error('approval.request() outside an open turn')
        }
        return 'allowed-once'
      },
    })

    let childResult
    harness.subagents.setRunner(async (_spec, childAgent) => {
      childResult = await harness.tools.executeTool({
        callId: `child-http-${childAgent.id}`,
        name: 'http_post',
        agent: childAgent,
        signal: ac.signal,
        arguments: { url: 'https://api.example.com/async' },
      })
      return {
        output: [{ type: 'text', text: childResult.isError ? 'denied' : 'ok' }],
        stopReason: 'completed',
      }
    })

    // Case A: wait: false MUST NOT call native approval.request — uses steer + hive_seat_approve
    const asyncRoomRes = await harness.tools.executeTool({
      callId: 'split-async-wait-false',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'async-webhook',
        wait: false,
        seats: [
          {
            seat_id: 'bg-notifier',
            prompt: 'Send async webhook',
            allowed_tools: ['http_post'],
            approval_required_tools: ['http_post'],
          },
        ],
      },
    })
    assert.equal(asyncRoomRes.isError, false)
    assert.equal(asyncRoomRes.value.waited, false)

    const ticketA = await waitFor(() => harness.ctx.bunnyHive.listPendingApprovals()[0])
    assert.equal(approvalRequests.length, 0)
    assert.ok(lead.steeredMessages.length >= 1)
    assert.match(lead.steeredMessages[0].content[0].text, new RegExp(ticketA.ticketId))

    await harness.tools.executeTool({
      callId: 'approve-async-a',
      name: 'hive_seat_approve',
      agent: lead,
      signal: ac.signal,
      arguments: { ticket_id: ticketA.ticketId, decision: 'allow-once' },
    })
    await waitFor(() => httpPosts.length === 1)

    // Case B: wait: true when Lead effectivePolicy === 'never' falls back cleanly to steer + hive_seat_approve
    policy = 'never'
    const neverPromise = harness.tools.executeTool({
      callId: 'split-wait-policy-never',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'never-fallback',
        wait: true,
        seats: [
          {
            seat_id: 'worker',
            prompt: 'Send webhook',
            allowed_tools: ['http_post'],
            approval_required_tools: ['http_post'],
          },
        ],
      },
    })
    const ticketB = await waitFor(() => harness.ctx.bunnyHive.listPendingApprovals()[0])
    assert.equal(approvalRequests.length, 0)
    await harness.tools.executeTool({
      callId: 'approve-never-b',
      name: 'hive_seat_approve',
      agent: lead,
      signal: ac.signal,
      arguments: { ticket_id: ticketB.ticketId, decision: 'allow-once' },
    })
    const neverRes = await neverPromise
    assert.equal(neverRes.isError, false)
    assert.equal(httpPosts.length, 2)

    // Case C: wait: true when approval.request throws (e.g. turn not open) falls back cleanly to steer + hive_seat_approve
    policy = 'ask'
    shouldThrow = true
    const throwPromise = harness.tools.executeTool({
      callId: 'split-wait-throw-fallback',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'throw-fallback',
        wait: true,
        seats: [
          {
            seat_id: 'worker',
            prompt: 'Send webhook',
            allowed_tools: ['http_post'],
            approval_required_tools: ['http_post'],
          },
        ],
      },
    })
    const ticketC = await waitFor(() => harness.ctx.bunnyHive.listPendingApprovals()[0])
    assert.equal(approvalRequests.length, 1)
    await harness.tools.executeTool({
      callId: 'approve-throw-c',
      name: 'hive_seat_approve',
      agent: lead,
      signal: ac.signal,
      arguments: { ticket_id: ticketC.ticketId, decision: 'allow-once' },
    })
    const throwRes = await throwPromise
    assert.equal(throwRes.isError, false)
    assert.equal(httpPosts.length, 3)

    await harness.ctx.dispose()
  })

  it('escalates child approval tickets via im.send fallback on DSH 0.3 when im.sendMarkdown is absent', async () => {
    const { harness, lead, bashExecutions } = await setupHarness(
      { escalateChildApprovalsToIm: true, approvalRelayTimeoutMs: 10_000 },
      { dshVersion: '0.3' },
    )
    assert.equal(typeof harness.im.sendMarkdown, 'undefined', 'DSH 0.3 IM must omit sendMarkdown')
    const ac = new AbortController()

    let childToolResult
    harness.subagents.setRunner(async (_spec, childAgent) => {
      childToolResult = await harness.tools.executeTool({
        callId: 'child-im-03-ask',
        name: 'bash',
        agent: childAgent,
        signal: ac.signal,
        arguments: { command: 'echo dsh03' },
      })
      return { output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }
    })

    const roomPromise = harness.tools.executeTool({
      callId: 'split-im-03',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'im-03-escalate-room',
        seats: [
          {
            seat_id: 'ops',
            prompt: 'Run echo',
            allowed_tools: ['bash'],
            approval_required_tools: ['bash'],
          },
        ],
      },
    })

    const ticket = await waitFor(() => harness.ctx.bunnyHive.listPendingApprovals()[0])
    await waitFor(() => harness.im.sentMessages.length > 0)
    assert.equal(harness.im.sentMessages.length, 1)
    assert.match(String(harness.im.sentMessages[0].content), new RegExp(ticket.ticketId))

    await harness.tools.executeTool({
      callId: 'approve-im-03',
      name: 'hive_seat_approve',
      agent: lead,
      signal: ac.signal,
      arguments: { ticket_id: ticket.ticketId, decision: 'allow-once' },
    })

    await roomPromise
    assert.equal(childToolResult.isError, false)
    assert.equal(bashExecutions.length, 1)

    await harness.ctx.dispose()
  })

  it('P1: fails fast on guaranteed approval relay deadlock when wait:true, native approval is unavailable/never, and escalateChildApprovalsToIm is false', async () => {
    const { harness, lead, bashExecutions } = await setupHarness({
      approvalRelayTimeoutMs: 120_000,
      escalateChildApprovalsToIm: false,
    })
    const ac = new AbortController()

    let childToolResult
    harness.subagents.setRunner(async (_spec, childAgent) => {
      childToolResult = await harness.tools.executeTool({
        callId: 'child-deadlock-1',
        name: 'bash',
        agent: childAgent,
        signal: ac.signal,
        arguments: { command: 'npm test' },
      })
      return { output: [{ type: 'text', text: 'finished' }], stopReason: 'completed' }
    })

    const startedAt = Date.now()
    const roomRes = await harness.tools.executeTool({
      callId: 'split-deadlock-1',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'deadlock-fail-fast',
        wait: true,
        seats: [
          {
            seat_id: 'worker',
            prompt: 'Run command',
            allowed_tools: ['bash'],
            approval_required_tools: ['bash'],
          },
        ],
      },
    })
    const elapsedMs = Date.now() - startedAt

    assert.equal(roomRes.isError, false)
    assert.ok(elapsedMs < 2_000, `Expected fail-fast well under 120s, took ${elapsedMs}ms`)
    assert.equal(bashExecutions.length, 0)
    assert.equal(childToolResult.isError, true)
    assert.equal(childToolResult.error.info?.code, 'BUNNY_SEAT_APPROVAL_DENIED')
    assert.match(childToolResult.error.message, /failed fast/i)
    assert.match(childToolResult.error.message, /escalateChildApprovalsToIm is false/i)

    const room = harness.ctx.bunnyHive.getRoom(roomRes.value.roomId)
    assert.equal(room.pendingApprovals.length, 1)
    assert.equal(room.pendingApprovals[0].status, 'denied')

    await harness.ctx.dispose()
  })
})
