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
        file_path: { type: 'string' },
        path: { type: 'string' },
        patch: { type: 'string' },
        content: { type: 'string' },
      },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (handler) return handler(args, exec)
      return { ok: true, tool: name, args }
    },
  }
}

async function setupHarness(hiveConfig = {}) {
  const harness = createFullMockHarness()
  // Register common workspace & delegation tools
  const writeCalls = []
  harness.tools.register(makeTool('read'))
  harness.tools.register(makeTool('grep'))
  harness.tools.register(makeTool('glob'))
  harness.tools.register(makeTool('ls'))
  harness.tools.register(makeTool('write', async (args) => {
    writeCalls.push(args)
    return { ok: true }
  }))
  harness.tools.register(makeTool('edit', async (args) => {
    writeCalls.push(args)
    return { ok: true }
  }))
  harness.tools.register(makeTool('apply_patch', async (args) => {
    writeCalls.push(args)
    return { ok: true }
  }))
  harness.tools.register(makeTool('delete', async (args) => {
    writeCalls.push(args)
    return { ok: true }
  }))
  harness.tools.register(makeTool('bash'))
  harness.tools.register(makeTool('subagent'))

  await bunnyGuard.apply(harness.ctx, {})
  await bunnyHive.apply(harness.ctx, hiveConfig)

  const leadHandle = await harness.agents.create({
    sessionId: 'lead-1',
    meta: { cwd: '/workspace', origin: 'user', delegationDepth: 0 },
  })
  return { harness, lead: leadHandle.agent, leadHandle, writeCalls }
}

describe('@dsh-bunny/hive — hive_split_work & per-seat permissions', () => {
  it('rejects overlapping write_scopes up front (exact, parent/child, relative vs absolute)', async () => {
    const { harness, lead } = await setupHarness()
    const ac = new AbortController()

    // 1. Exact overlap (relative vs absolute)
    const exactRes = await harness.tools.executeTool({
      callId: 'call-overlap-1',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'overlap-exact',
        seats: [
          { seat_id: 'seat-a', prompt: 'Work on A', write_scopes: ['packages/alpha'] },
          { seat_id: 'seat-b', prompt: 'Work on B', write_scopes: ['/workspace/packages/alpha'] },
        ],
      },
    })
    assert.equal(exactRes.isError, true)
    assert.match(exactRes.error.message, /overlapping write_scopes/i)
    assert.equal(harness.subagents.activations.length, 0)

    // 2. Parent/child containment overlap
    const nestedRes = await harness.tools.executeTool({
      callId: 'call-overlap-2',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'overlap-nested',
        seats: [
          { seat_id: 'seat-a', prompt: 'Work on parent', write_scopes: ['/workspace/packages'] },
          { seat_id: 'seat-b', prompt: 'Work on child', write_scopes: ['/workspace/packages/beta/src'] },
        ],
      },
    })
    assert.equal(nestedRes.isError, true)
    assert.match(nestedRes.error.message, /overlapping write_scopes/i)
    assert.equal(harness.subagents.activations.length, 0)

    // 3. Sibling prefix collision (/workspace/pkg-a vs /workspace/pkg-ab) MUST NOT be treated as overlap
    const siblingRes = await harness.tools.executeTool({
      callId: 'call-sibling-ok',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'sibling-disjoint',
        seats: [
          { seat_id: 'seat-a', prompt: 'Work on pkg-a', write_scopes: ['/workspace/pkg-a'] },
          { seat_id: 'seat-b', prompt: 'Work on pkg-ab', write_scopes: ['/workspace/pkg-ab'] },
        ],
      },
    })
    assert.equal(siblingRes.isError, false)
    assert.equal(siblingRes.value.seats.length, 2)
    assert.equal(harness.subagents.activations.length, 2)

    await harness.ctx.dispose()
  })

  it('enforces maxSeatsPerRoom and respects live .volatile() config updates without remounting', async () => {
    const maxSeats = volatile(2)
    const { harness, lead } = await setupHarness({ maxSeatsPerRoom: maxSeats })
    const ac = new AbortController()

    const tooMany = await harness.tools.executeTool({
      callId: 'call-max-1',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'too-many',
        seats: [
          { seat_id: 's1', prompt: 'p1', write_scopes: ['/workspace/s1'] },
          { seat_id: 's2', prompt: 'p2', write_scopes: ['/workspace/s2'] },
          { seat_id: 's3', prompt: 'p3', write_scopes: ['/workspace/s3'] },
        ],
      },
    })
    assert.equal(tooMany.isError, true)
    assert.match(tooMany.error.message, /maxSeatsPerRoom \(2\)/)

    // Raise live volatile limit to 3 without remounting
    maxSeats.set(3)

    const nowAllowed = await harness.tools.executeTool({
      callId: 'call-max-2',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'three-ok',
        seats: [
          { seat_id: 's1', prompt: 'p1', write_scopes: ['/workspace/s1'] },
          { seat_id: 's2', prompt: 'p2', write_scopes: ['/workspace/s2'] },
          { seat_id: 's3', prompt: 'p3', write_scopes: ['/workspace/s3'] },
        ],
      },
    })
    assert.equal(nowAllowed.isError, false)
    assert.equal(nowAllowed.value.seats.length, 3)

    await harness.ctx.dispose()
  })

  it('binds per-seat tools.restrict, sandboxPolicy writable roots, hard write-scope checks (including ../ traversal), and agentTeams tasks', async () => {
    const enforceScope = volatile(true)
    const { harness, lead, writeCalls } = await setupHarness({ enforceSeatWriteScope: enforceScope })
    const ac = new AbortController()

    const observedPerSeat = new Map()
    harness.subagents.setRunner(async (_spec, childAgent) => {
      const binding = harness.ctx.bunnyHive.getSeatBySession(childAgent.session.id)
      assert.ok(binding, 'child session must be bound to Hive seat before runner executes')

      const visibleTools = harness.tools.getAll(childAgent).map(t => t.name).sort()
      const writableRoots = harness.sandboxPolicy.getWritableRoots(childAgent.session)

      // Attempt in-scope write
      const inScopePath = `${binding.seat.writeScopes[0]}/ok.ts`
      const inScopeWrite = await harness.tools.executeTool({
        callId: `w-in-${binding.seat.seatId}`,
        name: 'write',
        agent: childAgent,
        signal: ac.signal,
        arguments: { file_path: inScopePath, content: 'hello' },
      })

      // Attempt direct out-of-scope write
      const outScopeWrite = await harness.tools.executeTool({
        callId: `w-out-${binding.seat.seatId}`,
        name: 'write',
        agent: childAgent,
        signal: ac.signal,
        arguments: { file_path: '/workspace/other/hack.ts', content: 'nope' },
      })

      // Attempt ../ traversal bypass out of scope
      const traversalPath = `${binding.seat.writeScopes[0]}/../secret/pwn.ts`
      const traversalWrite = await harness.tools.executeTool({
        callId: `w-trav-${binding.seat.seatId}`,
        name: 'edit',
        agent: childAgent,
        signal: ac.signal,
        arguments: { path: traversalPath, content: 'nope' },
      })

      // Attempt apply_patch targeting outside scope
      const patchOut = await harness.tools.executeTool({
        callId: `p-out-${binding.seat.seatId}`,
        name: 'apply_patch',
        agent: childAgent,
        signal: ac.signal,
        arguments: { patch: '*** Begin Patch\n*** Update File: /workspace/outside.ts\n@@\n+x\n*** End Patch' },
      })

      // Attempt delegation tool (stripped from allowlist + blocked by guard)
      const delegateAttempt = await harness.tools.executeTool({
        callId: `del-${binding.seat.seatId}`,
        name: 'subagent',
        agent: childAgent,
        signal: ac.signal,
        arguments: {},
      })

      observedPerSeat.set(binding.seat.seatId, {
        childAgent,
        visibleTools,
        writableRoots,
        inScopeWrite,
        outScopeWrite,
        traversalWrite,
        patchOut,
        delegateAttempt,
      })

      return {
        output: [{ type: 'text', text: `Finished ${binding.seat.seatId}` }],
        stopReason: 'completed',
      }
    })

    assert.equal(harness.agentTeams.isEnabled(lead), false)

    const result = await harness.tools.executeTool({
      callId: 'call-split-full',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'feature-x',
        seats: [
          {
            seat_id: 'backend',
            prompt: 'Implement backend',
            // Even if subagent/hive_split_work are requested, they MUST be stripped
            allowed_tools: ['read', 'write', 'edit', 'apply_patch', 'subagent', 'hive_split_work'],
            write_scopes: ['packages/backend'],
          },
          {
            seat_id: 'frontend',
            prompt: 'Implement frontend',
            allowed_tools: ['read', 'write', 'edit', 'apply_patch'],
            write_scopes: ['/workspace/packages/frontend'],
          },
        ],
      },
    })

    assert.equal(result.isError, false)
    assert.equal(result.value.mode, 'split-work')
    assert.equal(result.value.waited, true)
    assert.equal(result.value.seats.length, 2)

    // AgentTeams was auto-enabled and created + completed a task per seat
    assert.equal(harness.agentTeams.isEnabled(lead), true)
    const tasks = harness.agentTeams.listTasks(lead)
    assert.equal(tasks.length, 2)
    assert.ok(tasks.every(t => t.status === 'completed'))
    assert.ok(result.value.seats.every(s => typeof s.teamTaskId === 'string'))

    const backend = observedPerSeat.get('backend')
    const frontend = observedPerSeat.get('frontend')
    assert.ok(backend && frontend)

    // Per-seat tool allowlists stripped delegation tools & hid non-allowed tools like bash
    assert.deepEqual(backend.visibleTools, ['apply_patch', 'edit', 'read', 'write'])
    assert.equal(backend.delegateAttempt.isError, true)

    // Per-seat sandboxPolicy writable roots registered
    assert.deepEqual(backend.writableRoots, ['/workspace/packages/backend'])
    assert.deepEqual(frontend.writableRoots, ['/workspace/packages/frontend'])

    // In-scope writes succeeded; out-of-scope, ../ traversal, and out-of-scope apply_patch were denied
    assert.equal(backend.inScopeWrite.isError, false)
    assert.equal(frontend.inScopeWrite.isError, false)
    assert.equal(writeCalls.length, 2)

    for (const denied of [backend.outScopeWrite, backend.traversalWrite, backend.patchOut]) {
      assert.equal(denied.isError, true)
      assert.equal(denied.error.info?.name, 'BunnyHiveError')
      assert.equal(denied.error.info?.code, 'BUNNY_SEAT_WRITE_SCOPE_DENIED')
    }

    // Live volatile toggle: disabling enforceSeatWriteScope permits out-of-scope write immediately
    enforceScope.set(false)
    const afterToggle = await harness.tools.executeTool({
      callId: 'w-after-toggle',
      name: 'write',
      agent: backend.childAgent,
      signal: ac.signal,
      arguments: { file_path: '/workspace/other/allowed-now.ts', content: 'ok' },
    })
    assert.equal(afterToggle.isError, false)

    // Re-enable enforceSeatWriteScope
    enforceScope.set(true)
    const reblocked = await harness.tools.executeTool({
      callId: 'w-reblocked',
      name: 'write',
      agent: backend.childAgent,
      signal: ac.signal,
      arguments: { file_path: '/workspace/other/blocked-again.ts', content: 'no' },
    })
    assert.equal(reblocked.isError, true)
    assert.equal(reblocked.error.info?.code, 'BUNNY_SEAT_WRITE_SCOPE_DENIED')

    // Disposing child session releases sandbox writable roots, and session/created resume re-registers them
    const childSessionId = backend.childAgent.session.id
    harness.sessions.dispose(backend.childAgent.session)
    assert.deepEqual(harness.sandboxPolicy.getWritableRoots(backend.childAgent.session), [])

    const resumedSession = harness.sessions.create({
      id: childSessionId,
      cwd: '/workspace',
      origin: 'subagent',
      delegationDepth: 1,
    })
    assert.deepEqual(harness.sandboxPolicy.getWritableRoots(resumedSession), ['/workspace/packages/backend'])

    // hive_room_status returns persisted room & seat bindings
    const statusRes = await harness.tools.executeTool({
      callId: 'call-status',
      name: 'hive_room_status',
      agent: lead,
      signal: ac.signal,
      arguments: { room_id: result.value.roomId },
    })
    assert.equal(statusRes.isError, false)
    assert.equal(statusRes.value.roomCount, 1)
    assert.equal(statusRes.value.rooms[0].seats.length, 2)
    assert.equal(statusRes.value.rooms[0].seats[0].status, 'completed')

    await harness.ctx.dispose()
  })
})
