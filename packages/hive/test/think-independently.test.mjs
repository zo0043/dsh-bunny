import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createFullMockHarness,
  MOCK_SERVICE_BIND,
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
        query: { type: 'string' },
      },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (handler) return handler(args, exec)
      return { ok: true, tool: name }
    },
  }
}

async function setupHarness(hiveConfig = {}) {
  const harness = createFullMockHarness()
  for (const name of [
    'read',
    'grep',
    'glob',
    'ls',
    'lsp_hover',
    'write',
    'edit',
    'delete',
    'bash',
    'send_message',
    'subagent',
    'im_send',
  ]) {
    harness.tools.register(makeTool(name))
  }

  await bunnyGuard.apply(harness.ctx, {})
  await bunnyHive.apply(harness.ctx, hiveConfig)

  const leadHandle = await harness.agents.create({
    sessionId: 'lead-think-1',
    meta: { cwd: '/workspace', origin: 'user', delegationDepth: 0 },
  })
  return { harness, lead: leadHandle.agent }
}

describe('@dsh-bunny/hive — hive_think_independently', () => {
  it('spawns isolated read-only seats strictly restricted to independentThinkToolAllowlist and aggregates conclusions', async () => {
    const { harness, lead } = await setupHarness()
    const ac = new AbortController()

    const seatInspections = []
    harness.subagents.setRunner(async (spec, childAgent) => {
      const visible = harness.tools.getAll(childAgent).map(t => t.name).sort()
      const writableRoots = harness.sandboxPolicy.getWritableRoots(childAgent.session)

      // Read tool works
      const readRes = await harness.tools.executeTool({
        callId: `r-${childAgent.id}`,
        name: 'read',
        agent: childAgent,
        signal: ac.signal,
        arguments: { file_path: '/workspace/README.md' },
      })

      // Write, bash, send_message, and subagent are completely hidden/blocked
      const writeRes = await harness.tools.executeTool({
        callId: `w-${childAgent.id}`,
        name: 'write',
        agent: childAgent,
        signal: ac.signal,
        arguments: { file_path: '/workspace/evil.ts' },
      })
      const msgRes = await harness.tools.executeTool({
        callId: `m-${childAgent.id}`,
        name: 'send_message',
        agent: childAgent,
        signal: ac.signal,
        arguments: {},
      })
      const subRes = await harness.tools.executeTool({
        callId: `s-${childAgent.id}`,
        name: 'subagent',
        agent: childAgent,
        signal: ac.signal,
        arguments: {},
      })

      seatInspections.push({
        provider: spec.provider,
        delivery: spec.delivery,
        childSessionId: childAgent.session.id,
        visible,
        writableRoots,
        readRes,
        writeRes,
        msgRes,
        subRes,
      })

      const binding = harness.ctx.bunnyHive.getSeatBySession(childAgent.session.id)
      return {
        output: [{ type: 'text', text: `Independent verdict from ${binding.seat.seatId} (${binding.seat.angle})` }],
        stopReason: 'completed',
      }
    })

    const res = await harness.tools.executeTool({
      callId: 'call-think-1',
      name: 'hive_think_independently',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'architecture-review',
        topic: 'Should we split cache invalidation into a separate worker?',
        perspectives: [
          { seat_id: 'perf', angle: 'latency and throughput' },
          { seat_id: 'reliability', angle: 'failure modes and consistency', prompt: 'Check split-brain risks.' },
          { seat_id: 'simplicity', angle: 'operational complexity' },
        ],
      },
    })

    assert.equal(res.isError, false)
    assert.equal(res.value.mode, 'think-independently')
    assert.equal(res.value.waited, true)
    assert.deepEqual(res.value.toolAllowlist, ['read', 'grep', 'glob', 'ls'])
    assert.equal(res.value.perspectives.length, 3)

    // Verify side-by-side conclusions preserved in perspective order
    assert.equal(res.value.perspectives[0].seatId, 'perf')
    assert.match(res.value.perspectives[0].conclusion, /perf \(latency and throughput\)/)
    assert.equal(res.value.perspectives[1].seatId, 'reliability')
    assert.match(res.value.perspectives[1].conclusion, /reliability \(failure modes and consistency\)/)
    assert.equal(res.value.perspectives[2].seatId, 'simplicity')
    assert.match(res.value.perspectives[2].conclusion, /simplicity \(operational complexity\)/)

    // Verify strict isolation on every seat
    assert.equal(seatInspections.length, 3)
    const uniqueSessions = new Set(seatInspections.map(s => s.childSessionId))
    assert.equal(uniqueSessions.size, 3)
    for (const s of seatInspections) {
      assert.equal(s.provider, 'spawn')
      assert.equal(s.delivery, 'caller')
      assert.deepEqual(s.visible, ['glob', 'grep', 'ls', 'read'])
      assert.deepEqual(s.writableRoots, [])
      assert.equal(s.readRes.isError, false)
      assert.equal(s.writeRes.isError, true)
      assert.equal(s.msgRes.isError, true)
      assert.equal(s.subRes.isError, true)
    }

    await harness.ctx.dispose()
  })

  it('strips mutating/messaging/delegation tools even if placed in volatile independentThinkToolAllowlist', async () => {
    const allowlist = volatile(['read', 'grep', 'write', 'bash', 'send_message', 'subagent', 'im_send', 'lsp_hover'])
    const maxSeats = volatile(2)
    const { harness, lead } = await setupHarness({
      independentThinkToolAllowlist: allowlist,
      maxSeatsPerRoom: maxSeats,
    })
    const ac = new AbortController()

    const visibleSets = []
    harness.subagents.setRunner(async (_spec, childAgent) => {
      visibleSets.push(harness.tools.getAll(childAgent).map(t => t.name).sort())
      return { output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' }
    })

    // Exceeds maxSeatsPerRoom (2)
    const overLimit = await harness.tools.executeTool({
      callId: 'think-over',
      name: 'hive_think_independently',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'too-big',
        topic: 'Test',
        perspectives: [
          { seat_id: 'p1', angle: 'a1' },
          { seat_id: 'p2', angle: 'a2' },
          { seat_id: 'p3', angle: 'a3' },
        ],
      },
    })
    assert.equal(overLimit.isError, true)
    assert.match(overLimit.error.message, /maxSeatsPerRoom \(2\)/)

    // Valid run strips write/bash/send_message/subagent/im_send while keeping read/grep/lsp_hover
    const res1 = await harness.tools.executeTool({
      callId: 'think-sanitized-1',
      name: 'hive_think_independently',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'sanitized',
        topic: 'Test sanitization',
        perspectives: [
          { seat_id: 'p1', angle: 'security' },
          { seat_id: 'p2', angle: 'correctness' },
        ],
      },
    })
    assert.equal(res1.isError, false)
    assert.deepEqual(res1.value.toolAllowlist, ['read', 'grep', 'lsp_hover'])
    assert.deepEqual(visibleSets[0], ['grep', 'lsp_hover', 'read'])

    // Live volatile update narrows allowlist to ['read'] only without remounting
    allowlist.set(['read'])
    const res2 = await harness.tools.executeTool({
      callId: 'think-sanitized-2',
      name: 'hive_think_independently',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'narrowed',
        topic: 'Test live update',
        perspectives: [{ seat_id: 'p1', angle: 'minimal' }],
      },
    })
    assert.equal(res2.isError, false)
    assert.deepEqual(res2.value.toolAllowlist, ['read'])
    assert.deepEqual(visibleSets[2], ['read'])

    await harness.ctx.dispose()
  })

  it('intersects allowlist with inherited tools under strict DSH tools.restrict (no "ls" registered) and enforces monotonic tools.guard backstop', async () => {
    const harness = createFullMockHarness()

    // Wrap tools service so scoped `tools.restrict({ allow })` throws on any unknown inherited tool
    // (mirroring real DSH 0.4.0-alpha.1 packages/core/tools/src/index.ts:290-294).
    const baseTools = harness.tools
    const wrapTools = (view) => ({
      ...view,
      restrict(filter) {
        if (filter.allow) {
          const known = new Set(baseTools.getAll().map(t => t.name))
          const unknown = filter.allow.filter(n => !known.has(n))
          if (unknown.length > 0) {
            throw new Error(`tools.restrict() names unknown inherited tool "${unknown[0]}"`)
          }
        }
        return view.restrict(filter)
      },
      [MOCK_SERVICE_BIND]: (nextCtx) => wrapTools(baseTools[MOCK_SERVICE_BIND](nextCtx)),
    })
    harness.ctx.provide('tools', wrapTools(baseTools))

    // Register read, grep, glob, write, bash — deliberately OMITTING 'ls' (just like real DSH headless!)
    for (const name of ['read', 'grep', 'glob', 'write', 'bash']) {
      baseTools.register(makeTool(name))
    }

    await bunnyGuard.apply(harness.ctx, {})
    await bunnyHive.apply(harness.ctx, {})

    const leadHandle = await harness.agents.create({
      sessionId: 'lead-strict-restrict',
      meta: { cwd: '/workspace', origin: 'user', delegationDepth: 0 },
    })
    const ac = new AbortController()

    let observedVisible = []
    let writeResult
    let lateToolResult
    let readResult
    harness.subagents.setRunner(async (_spec, childAgent) => {
      observedVisible = baseTools.getAll(childAgent).map(t => t.name).sort()
      readResult = await baseTools.executeTool({
        callId: 'strict-read',
        name: 'read',
        agent: childAgent,
        signal: ac.signal,
        arguments: { file_path: '/workspace/README.md' },
      })
      writeResult = await baseTools.executeTool({
        callId: 'strict-write',
        name: 'write',
        agent: childAgent,
        signal: ac.signal,
        arguments: { file_path: '/workspace/nope.ts' },
      })

      // Register a brand-new tool directly on the child scope AFTER creation;
      // the monotonic tools.guard backstop MUST still deny it!
      childAgent.ctx.tools.register(makeTool('late_dynamic_tool'))
      lateToolResult = await baseTools.executeTool({
        callId: 'strict-late-tool',
        name: 'late_dynamic_tool',
        agent: childAgent,
        signal: ac.signal,
        arguments: {},
      })

      return { output: [{ type: 'text', text: 'strict ok' }], stopReason: 'completed' }
    })

    // Default independentThinkToolAllowlist includes 'ls', which is NOT registered!
    const res = await baseTools.executeTool({
      callId: 'think-strict-1',
      name: 'hive_think_independently',
      agent: leadHandle.agent,
      signal: ac.signal,
      arguments: {
        room_name: 'strict-headless',
        topic: 'Verify strict tools.restrict parity',
        perspectives: [{ seat_id: 'auditor', angle: 'security' }],
      },
    })

    assert.equal(res.isError, false)
    assert.deepEqual(observedVisible, ['glob', 'grep', 'read'])
    assert.equal(readResult.isError, false)
    assert.equal(writeResult.isError, true)
    assert.equal(lateToolResult.isError, true)
    assert.equal(lateToolResult.error.info?.name, 'BunnyHiveError')
    assert.equal(lateToolResult.error.info?.code, 'BUNNY_SEAT_TOOL_DENIED')

    // Also verify split-work with an unregistered tool in allowed_tools succeeds without throwing
    let splitVisible = []
    let splitLateResult
    harness.subagents.setRunner(async (_spec, childAgent) => {
      splitVisible = baseTools.getAll(childAgent).map(t => t.name).sort()
      childAgent.ctx.tools.register(makeTool('late_split_tool'))
      splitLateResult = await baseTools.executeTool({
        callId: 'split-late-tool',
        name: 'late_split_tool',
        agent: childAgent,
        signal: ac.signal,
        arguments: {},
      })
      return { output: [{ type: 'text', text: 'split strict ok' }], stopReason: 'completed' }
    })

    const splitRes = await baseTools.executeTool({
      callId: 'split-strict-1',
      name: 'hive_split_work',
      agent: leadHandle.agent,
      signal: ac.signal,
      arguments: {
        room_name: 'strict-split',
        seats: [
          {
            seat_id: 'worker',
            prompt: 'Inspect',
            allowed_tools: ['read', 'nonexistent_tool'],
          },
        ],
      },
    })
    assert.equal(splitRes.isError, false)
    assert.deepEqual(splitVisible, ['read'])
    assert.equal(splitLateResult.isError, true)
    assert.equal(splitLateResult.error.info?.code, 'BUNNY_SEAT_TOOL_DENIED')

    await harness.ctx.dispose()
  })
})
