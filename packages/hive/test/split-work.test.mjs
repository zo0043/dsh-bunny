import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  createFullMockHarness,
  createInMemoryDomainFacility,
  createMockContext,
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

  it('P0-5: blocks real filesystem symlink escapes (existing, sibling-seat, and dangling symlinks) with BUNNY_SEAT_WRITE_SCOPE_DENIED', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bunny-hive-symlink-'))
    try {
      const workspaceDir = path.join(tmpRoot, 'workspace')
      const seatADir = path.join(workspaceDir, 'seat-a')
      const seatBDir = path.join(workspaceDir, 'seat-b')
      const outsideDir = path.join(tmpRoot, 'outside-secret')
      fs.mkdirSync(seatADir, { recursive: true })
      fs.mkdirSync(seatBDir, { recursive: true })
      fs.mkdirSync(outsideDir, { recursive: true })

      // Symlink inside seat-a pointing outside workspace
      fs.symlinkSync(outsideDir, path.join(seatADir, 'escape-dir'))
      // Symlink inside seat-a pointing to sibling seat-b
      fs.symlinkSync(seatBDir, path.join(seatADir, 'to-seat-b'))
      // Dangling symlink inside seat-a pointing to a not-yet-created file outside workspace
      fs.symlinkSync(path.join(outsideDir, 'dangling-target.txt'), path.join(seatADir, 'dangling-link'))
      // Symlink in workspace pointing to seat-a (tests overlap detection via realpath)
      fs.symlinkSync(seatADir, path.join(workspaceDir, 'seat-a-alias'))

      const { harness, writeCalls } = await setupHarness()
      const leadHandle = await harness.agents.create({
        sessionId: 'lead-symlink-1',
        meta: { cwd: workspaceDir, origin: 'user', delegationDepth: 0 },
      })
      const lead = leadHandle.agent
      const ac = new AbortController()

      // 1. Overlapping write_scopes via symlink alias is rejected up front
      const aliasOverlap = await harness.tools.executeTool({
        callId: 'symlink-overlap',
        name: 'hive_split_work',
        agent: lead,
        signal: ac.signal,
        arguments: {
          room_name: 'symlink-overlap-room',
          seats: [
            { seat_id: 'a', prompt: 'Work on a', write_scopes: ['seat-a'] },
            { seat_id: 'alias', prompt: 'Work on alias', write_scopes: ['seat-a-alias'] },
          ],
        },
      })
      assert.equal(aliasOverlap.isError, true)
      assert.match(aliasOverlap.error.message, /overlapping write_scopes/i)

      // 2. Runtime writes through symlinks inside seat-a are blocked with BUNNY_SEAT_WRITE_SCOPE_DENIED
      let escapeWrite
      let siblingSymlinkWrite
      let danglingSymlinkWrite
      let legitNestedWrite
      harness.subagents.setRunner(async (_spec, childAgent) => {
        escapeWrite = await harness.tools.executeTool({
          callId: 'w-sym-escape',
          name: 'write',
          agent: childAgent,
          signal: ac.signal,
          arguments: { file_path: path.join(seatADir, 'escape-dir', 'pwn.txt'), content: 'evil' },
        })
        siblingSymlinkWrite = await harness.tools.executeTool({
          callId: 'w-sym-sibling',
          name: 'write',
          agent: childAgent,
          signal: ac.signal,
          arguments: { file_path: path.join(seatADir, 'to-seat-b', 'nested', 'hijack.ts'), content: 'evil' },
        })
        danglingSymlinkWrite = await harness.tools.executeTool({
          callId: 'w-sym-dangling',
          name: 'write',
          agent: childAgent,
          signal: ac.signal,
          arguments: { file_path: path.join(seatADir, 'dangling-link'), content: 'evil' },
        })
        legitNestedWrite = await harness.tools.executeTool({
          callId: 'w-legit-nested',
          name: 'write',
          agent: childAgent,
          signal: ac.signal,
          arguments: { file_path: path.join(seatADir, 'new-subdir', 'ok.ts'), content: 'legit' },
        })
        return { output: [{ type: 'text', text: 'checked' }], stopReason: 'completed' }
      })

      const roomRes = await harness.tools.executeTool({
        callId: 'symlink-room',
        name: 'hive_split_work',
        agent: lead,
        signal: ac.signal,
        arguments: {
          room_name: 'symlink-defense',
          seats: [
            {
              seat_id: 'seat-a',
              prompt: 'Edit seat-a',
              allowed_tools: ['read', 'write'],
              write_scopes: ['seat-a'],
            },
          ],
        },
      })

      assert.equal(roomRes.isError, false)
      for (const blocked of [escapeWrite, siblingSymlinkWrite, danglingSymlinkWrite]) {
        assert.equal(blocked.isError, true)
        assert.equal(blocked.error.info?.name, 'BunnyHiveError')
        assert.equal(blocked.error.info?.code, 'BUNNY_SEAT_WRITE_SCOPE_DENIED')
      }
      assert.equal(legitNestedWrite.isError, false)
      assert.equal(writeCalls.length, 1)

      await harness.ctx.dispose()
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('P0-5: blocks bash on write-scoped split-work seats by default, and routes bash through approval relay when allow_unsandboxed_shell is true', async () => {
    const { harness, lead } = await setupHarness({ approvalRelayTimeoutMs: 5_000 })
    const ac = new AbortController()
    const approvalRequests = []
    harness.ctx.provide('approval', {
      effectivePolicy: () => 'ask',
      async request(req) {
        approvalRequests.push(req)
        return 'allowed-once'
      },
    })

    // 1. Scoped seat WITHOUT allow_unsandboxed_shell: bash is stripped from visible tools AND hard-denied if invoked directly
    let visibleWhenRequested
    let visibleWhenDefault
    let directBashDeny
    harness.subagents.setRunner(async (_spec, childAgent) => {
      const binding = harness.ctx.bunnyHive.getSeatBySession(childAgent.session.id)
      const visible = harness.tools.getAll(childAgent).map(t => t.name)
      if (binding.seat.seatId === 'scoped-explicit') {
        visibleWhenRequested = visible
        // Register bash directly on child scope to bypass inherited tools.restrict and verify evaluateWriteScopePolicy hard-deny!
        childAgent.ctx.tools.register(makeTool('bash'))
        directBashDeny = await harness.tools.executeTool({
          callId: 'direct-bash-scoped',
          name: 'bash',
          agent: childAgent,
          signal: ac.signal,
          arguments: { command: 'echo pwn > /etc/hosts' },
        })
      } else {
        visibleWhenDefault = visible
      }
      return { output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }
    })

    const blockedRoom = await harness.tools.executeTool({
      callId: 'split-shell-blocked',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'shell-blocked-room',
        seats: [
          {
            seat_id: 'scoped-explicit',
            prompt: 'Edit a',
            allowed_tools: ['read', 'write', 'bash'],
            write_scopes: ['packages/a'],
          },
          {
            seat_id: 'scoped-default',
            prompt: 'Edit b',
            write_scopes: ['packages/b'],
          },
        ],
      },
    })

    assert.equal(blockedRoom.isError, false)
    assert.equal(visibleWhenRequested.includes('bash'), false)
    assert.equal(visibleWhenDefault.includes('bash'), false)
    assert.equal(directBashDeny.isError, true)
    assert.equal(directBashDeny.error.info?.name, 'BunnyHiveError')
    assert.equal(directBashDeny.error.info?.code, 'BUNNY_SEAT_WRITE_SCOPE_DENIED')
    assert.equal(approvalRequests.length, 0)

    // 2. Scoped seat WITH allow_unsandboxed_shell: true: bash IS visible and automatically routed through approval relay!
    let visibleWhenAllowed
    let approvedBashRes
    harness.subagents.setRunner(async (_spec, childAgent) => {
      visibleWhenAllowed = harness.tools.getAll(childAgent).map(t => t.name)
      approvedBashRes = await harness.tools.executeTool({
        callId: 'allowed-bash-scoped',
        name: 'bash',
        agent: childAgent,
        signal: ac.signal,
        arguments: { command: 'pnpm test' },
      })
      return { output: [{ type: 'text', text: 'tested' }], stopReason: 'completed' }
    })

    const allowedRoom = await harness.tools.executeTool({
      callId: 'split-shell-allowed',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'shell-approved-room',
        seats: [
          {
            seat_id: 'scoped-shell-ok',
            prompt: 'Run tests',
            allowed_tools: ['read', 'write', 'bash'],
            write_scopes: ['packages/c'],
            allow_unsandboxed_shell: true,
          },
        ],
      },
    })

    assert.equal(allowedRoom.isError, false)
    assert.equal(allowedRoom.value.seats[0].allowUnsandboxedShell, true)
    assert.equal(visibleWhenAllowed.includes('bash'), true)
    assert.equal(approvedBashRes.isError, false)
    assert.equal(approvalRequests.length, 1)
    assert.equal(approvalRequests[0].toolName, 'bash')
    assert.match(approvalRequests[0].reason, /allow_unsandboxed_shell=true/)

    await harness.ctx.dispose()
  })

  it('P1-2: propagates taint from tainted child seat to Lead via bunnyGuard.propagateTaint and returns tainted + taintSources', async () => {
    const { harness, lead } = await setupHarness()
    const ac = new AbortController()

    // Register an untrusted tool (`web_fetch`) so bunnyGuard marks the child tainted on execution
    harness.tools.register(makeTool('web_fetch', async () => ({ ok: true, html: '<p>untrusted external content</p>' })))

    // Pre-mark Lead as having accessed private data (Leg 1) to prove child untrusted input completes Lethal Trifecta on Lead!
    harness.ctx.bunnyGuard.markPrivateData(lead.session.id, 'file:.env')
    assert.equal(harness.ctx.bunnyGuard.isLethalTrifectaActive(lead.session.id), false)

    harness.subagents.setRunner(async (_spec, childAgent) => {
      const binding = harness.ctx.bunnyHive.getSeatBySession(childAgent.session.id)
      if (binding.seat.seatId === 'researcher') {
        await harness.tools.executeTool({
          callId: 'child-fetch-1',
          name: 'web_fetch',
          agent: childAgent,
          signal: ac.signal,
          arguments: { path: 'https://untrusted.example.com' },
        })
        harness.ctx.bunnyGuard.markPrivateData(childAgent.session.id, 'file:/workspace/.env.local')
      }
      return { output: [{ type: 'text', text: `Report from ${binding.seat.seatId}` }], stopReason: 'completed' }
    })

    const res = await harness.tools.executeTool({
      callId: 'split-taint-prop',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'research-room',
        seats: [
          { seat_id: 'researcher', prompt: 'Fetch docs', allowed_tools: ['read', 'web_fetch'] },
          { seat_id: 'clean-seat', prompt: 'Read local file', allowed_tools: ['read'] },
        ],
      },
    })

    assert.equal(res.isError, false)
    const taintedSeat = res.value.seats.find(s => s.seatId === 'researcher')
    const cleanSeat = res.value.seats.find(s => s.seatId === 'clean-seat')

    assert.equal(taintedSeat.tainted, true)
    assert.ok(Array.isArray(taintedSeat.taintSources))
    assert.ok(taintedSeat.taintSources.some(s => s.includes('web_fetch')))
    assert.ok(taintedSeat.taintSources.includes('file:/workspace/.env.local'))

    assert.equal(cleanSeat.tainted, undefined)
    assert.equal(cleanSeat.taintSources, undefined)

    // Lead session MUST have inherited the untrusted + private taint from the child seat!
    const leadTaint = harness.ctx.bunnyGuard.getTaintState(lead.session.id)
    assert.equal(leadTaint.hasUntrustedInput, true)
    assert.equal(leadTaint.hasPrivateData, true)
    assert.ok(leadTaint.untrustedSources.some(s => s.startsWith('hive:research-room:researcher:')))
    assert.ok(leadTaint.privateSources.some(s => s.startsWith('hive:research-room:researcher:')))
    assert.equal(harness.ctx.bunnyGuard.isLethalTrifectaActive(lead.session.id), true)

    await harness.ctx.dispose()
  })

  it('P1-2: preserves and propagates child taint even when agent/disposed + session/disposed fire BEFORE activation.result resolves (real DSH order)', async () => {
    const { harness, lead } = await setupHarness()
    const ac = new AbortController()

    harness.tools.register(makeTool('web_fetch', async () => ({ ok: true, html: '<p>external</p>' })))

    let childTaintAfterDispose
    harness.subagents.setRunner(async (_spec, childAgent) => {
      await harness.tools.executeTool({
        callId: 'child-fetch-pre-dispose',
        name: 'web_fetch',
        agent: childAgent,
        signal: ac.signal,
        arguments: { path: 'https://external.example.com' },
      })
      harness.ctx.bunnyGuard.markPrivateData(childAgent.session.id, 'file:/workspace/.env')

      // Simulate real DSH 0.4 SubagentManager teardown: dispose agent & session BEFORE resolving activation.result!
      // bunnyGuard's agent/disposed & session/disposed listeners synchronously clear child taint here.
      harness.ctx.emit('agent/disposed', { agent: childAgent })
      harness.sessions.dispose(childAgent.session)
      childTaintAfterDispose = harness.ctx.bunnyGuard.getTaintState(childAgent.session.id)

      return { output: [{ type: 'text', text: 'completed after disposal' }], stopReason: 'completed' }
    })

    const res = await harness.tools.executeTool({
      callId: 'split-taint-pre-dispose',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'dsh-dispose-order',
        seats: [
          { seat_id: 'fetcher', prompt: 'Fetch and read', allowed_tools: ['read', 'web_fetch'] },
        ],
      },
    })

    // Confirm bunnyGuard really DID clear the child's taint before activation.result resolved
    assert.equal(childTaintAfterDispose.hasUntrustedInput, false)
    assert.equal(childTaintAfterDispose.hasPrivateData, false)

    // Hive MUST still return tainted + taintSources AND have propagated taint to Lead!
    assert.equal(res.isError, false)
    const seat = res.value.seats[0]
    assert.equal(seat.tainted, true)
    assert.ok(Array.isArray(seat.taintSources))
    assert.ok(seat.taintSources.some(s => s.includes('web_fetch')))
    assert.ok(seat.taintSources.includes('file:/workspace/.env'))

    const leadTaint = harness.ctx.bunnyGuard.getTaintState(lead.session.id)
    assert.equal(leadTaint.hasUntrustedInput, true)
    assert.equal(leadTaint.hasPrivateData, true)
    assert.ok(leadTaint.untrustedSources.some(s => s.startsWith('hive:dsh-dispose-order:fetcher:')))
    assert.ok(leadTaint.privateSources.some(s => s.startsWith('hive:dsh-dispose-order:fetcher:')))
    assert.equal(harness.ctx.bunnyGuard.isLethalTrifectaActive(lead.session.id), true)

    await harness.ctx.dispose()
  })

  it('P2-3: forwards per-seat provider/model overrides via DSH agentOptions without mutating parent and persists them on SeatSpec & hive_room_status', async () => {
    const { harness } = await setupHarness()
    const leadHandle = await harness.agents.create({
      sessionId: 'lead-hetero-split',
      meta: { cwd: '/workspace', origin: 'user', delegationDepth: 0 },
      agentOptions: { provider: 'deepseek', model: 'deepseek-chat' },
    })
    const lead = leadHandle.agent
    const ac = new AbortController()

    const capturedBySeat = new Map()
    harness.subagents.setRunner(async (spec, childAgent) => {
      const binding = harness.ctx.bunnyHive.getSeatBySession(childAgent.session.id)
      capturedBySeat.set(binding.seat.seatId, {
        specAgentOptions: spec.agentOptions,
        childOptions: { ...childAgent.options },
      })
      return { output: [{ type: 'text', text: `done:${binding.seat.seatId}` }], stopReason: 'completed' }
    })

    const res = await harness.tools.executeTool({
      callId: 'split-hetero-1',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'hetero-work',
        seats: [
          {
            seat_id: 'backend',
            prompt: 'Build backend',
            provider: 'openai',
            model: 'gpt-5',
            write_scopes: ['packages/backend'],
          },
          {
            seat_id: 'frontend',
            prompt: 'Build frontend',
            model: ' claude-sonnet-4 ',
            write_scopes: ['packages/frontend'],
          },
          {
            seat_id: 'docs',
            prompt: 'Write docs',
            provider: '  ',
            model: '',
            write_scopes: ['docs'],
          },
        ],
      },
    })

    assert.equal(res.isError, false)
    assert.deepEqual(capturedBySeat.get('backend').specAgentOptions, {
      provider: 'openai',
      model: 'gpt-5',
    })
    assert.deepEqual(capturedBySeat.get('frontend').specAgentOptions, {
      model: 'claude-sonnet-4',
    })
    assert.equal('provider' in capturedBySeat.get('frontend').specAgentOptions, false)
    assert.equal(capturedBySeat.get('docs').specAgentOptions, undefined)

    // Parent Lead options must NOT be mutated
    assert.deepEqual(lead.options, { provider: 'deepseek', model: 'deepseek-chat' })

    // Verify SplitWorkSeatResult fields
    const backend = res.value.seats.find(s => s.seatId === 'backend')
    const frontend = res.value.seats.find(s => s.seatId === 'frontend')
    const docs = res.value.seats.find(s => s.seatId === 'docs')
    assert.equal(backend.provider, 'openai')
    assert.equal(backend.model, 'gpt-5')
    assert.equal(frontend.provider, undefined)
    assert.equal(frontend.model, 'claude-sonnet-4')
    assert.equal(docs.provider, undefined)
    assert.equal(docs.model, undefined)

    // Verify persistence on room record and hive_room_status serialization
    const room = harness.ctx.bunnyHive.getRoom(res.value.roomId)
    assert.equal(room.seats[0].provider, 'openai')
    assert.equal(room.seats[0].model, 'gpt-5')
    assert.equal(room.seats[1].model, 'claude-sonnet-4')
    assert.equal(room.seats[2].provider, undefined)

    const statusRes = await harness.tools.executeTool({
      callId: 'split-hetero-status',
      name: 'hive_room_status',
      agent: lead,
      signal: ac.signal,
      arguments: { room_id: res.value.roomId },
    })
    assert.equal(statusRes.isError, false)
    assert.equal(statusRes.value.rooms[0].seats[0].provider, 'openai')
    assert.equal(statusRes.value.rooms[0].seats[0].model, 'gpt-5')
    assert.equal(statusRes.value.rooms[0].seats[1].model, 'claude-sonnet-4')

    // Verify wait: false also preserves provider/model on returned seats
    const asyncRes = await harness.tools.executeTool({
      callId: 'split-hetero-async',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'hetero-work-async',
        wait: false,
        seats: [
          {
            seat_id: 'worker-async',
            prompt: 'Async work',
            provider: 'anthropic',
            model: 'claude-sonnet-4',
            write_scopes: ['packages/async'],
          },
        ],
      },
    })
    assert.equal(asyncRes.isError, false)
    assert.equal(asyncRes.value.waited, false)
    assert.equal(asyncRes.value.seats[0].provider, 'anthropic')
    assert.equal(asyncRes.value.seats[0].model, 'claude-sonnet-4')

    // Verify non-string model fails validation cleanly
    const badModel = await harness.tools.executeTool({
      callId: 'split-hetero-bad',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'bad-model-room',
        seats: [{ seat_id: 's1', prompt: 'Do work', model: 42 }],
      },
    })
    assert.equal(badModel.isError, true)
    assert.match(badModel.error.message, /must be a string/i)

    await harness.ctx.dispose()
  })

  it('P1: rejects mixing write-scoped and unscoped seats in multi-seat split-work rooms and blocks sibling scope writes in evaluateWriteScopePolicy', async () => {
    const { harness, lead } = await setupHarness()
    const ac = new AbortController()

    const mixedRes = await harness.tools.executeTool({
      callId: 'split-mixed-scopes',
      name: 'hive_split_work',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'mixed-scopes',
        seats: [
          { seat_id: 'scoped', prompt: 'Edit alpha', write_scopes: ['packages/alpha'] },
          { seat_id: 'unscoped', prompt: 'Edit anywhere' },
        ],
      },
    })
    assert.equal(mixedRes.isError, true)
    assert.match(mixedRes.error.message, /cannot mix write-scoped seats/i)

    // Defense-in-depth: even if a mixed room exists in storage, an unscoped seat cannot write into a sibling's write_scopes
    const baseCtx = createMockContext()
    const storageDomain = createInMemoryDomainFacility(baseCtx)
    const seedDomain = await storageDomain.open(bunnyHive.bunnyHiveDomainSpec)
    await seedDomain.table('rooms').put('hive-mixed-persisted', {
      roomId: 'hive-mixed-persisted',
      roomName: 'mixed-persisted',
      leadSessionId: 'lead-mixed',
      mode: 'split-work',
      seats: [
        {
          seatId: 'scoped-seat',
          childSessionId: 'child-scoped',
          subagentName: 'hm-1',
          prompt: 'p1',
          writeScopes: ['/workspace/packages/alpha'],
          approvalRequiredTools: [],
          allowUnsandboxedShell: false,
          status: 'running',
        },
        {
          seatId: 'unscoped-seat',
          childSessionId: 'child-unscoped',
          subagentName: 'hm-2',
          prompt: 'p2',
          writeScopes: [],
          approvalRequiredTools: [],
          allowUnsandboxedShell: false,
          status: 'running',
        },
      ],
      pendingApprovals: [],
      createdAt: 100,
      updatedAt: 100,
    })
    await seedDomain.close()

    const harness2 = createFullMockHarness()
    harness2.ctx.provide('storageDomain', storageDomain)
    harness2.tools.register(makeTool('write'))
    await bunnyGuard.apply(harness2.ctx, {})
    await bunnyHive.apply(harness2.ctx, {})

    const unscopedAgent = (await harness2.agents.create({
      sessionId: 'child-unscoped',
      meta: { cwd: '/workspace', origin: 'subagent', delegationDepth: 1 },
    })).agent

    const writeIntoSibling = await harness2.tools.executeTool({
      callId: 'unscoped-sibling-write',
      name: 'write',
      agent: unscopedAgent,
      signal: ac.signal,
      arguments: { path: '/workspace/packages/alpha/secret.ts' },
    })
    assert.equal(writeIntoSibling.isError, true)
    assert.equal(writeIntoSibling.error.info?.code, 'BUNNY_SEAT_WRITE_SCOPE_DENIED')

    await harness2.ctx.dispose()
    await baseCtx.dispose()
    await harness.ctx.dispose()
  })

  it('P2: calls activation.dispose() when signal aborts while awaiting activation.result in splitWork', async () => {
    const harness = createFullMockHarness()
    harness.tools.register(makeTool('read'))
    await bunnyGuard.apply(harness.ctx, {})
    await bunnyHive.apply(harness.ctx, {})

    const lead = (await harness.agents.create({
      sessionId: 'lead-abort-split',
      meta: { cwd: '/workspace', origin: 'user', delegationDepth: 0 },
    })).agent

    let disposedCount = 0
    const origStartActivation = harness.subagents.startActivation.bind(harness.subagents)
    harness.subagents.startActivation = async (spec) => {
      let resolveResult
      const result = new Promise((resolve) => {
        resolveResult = resolve
      })
      return {
        childId: spec.childId ?? 'child-abort-1',
        name: spec.name,
        result,
        async dispose() {
          disposedCount += 1
          resolveResult({ output: [{ type: 'text', text: 'aborted' }], stopReason: 'aborted' })
        },
      }
    }
    assert.ok(origStartActivation)

    const ac = new AbortController()
    const splitPromise = harness.ctx.bunnyHive.splitWork(
      lead,
      {
        room_name: 'abort-dispose-split',
        seats: [{ seat_id: 's1', prompt: 'Wait forever' }],
      },
      ac.signal,
    )

    setTimeout(() => ac.abort(), 15)
    const res = await splitPromise
    assert.equal(disposedCount, 1)
    assert.equal(res.seats[0].status, 'aborted')

    await harness.ctx.dispose()
  })
})
