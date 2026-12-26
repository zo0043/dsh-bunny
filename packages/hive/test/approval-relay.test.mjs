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

async function setupHarness(hiveConfig = {}) {
  const harness = createFullMockHarness()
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
})
