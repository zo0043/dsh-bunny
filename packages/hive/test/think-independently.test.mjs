import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createFullMockHarness,
  defineDomain,
  MOCK_SERVICE_BIND,
  volatile,
} from '@dsh-bunny/test-utils'
import * as bunnyGuard from '@dsh-bunny/guard'
import * as bunnyHive from '../dist/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HIVE_DIST_INDEX = path.resolve(__dirname, '../dist/index.js')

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

  it('P1-2 & structured synthesis: parses optional JSON { stance, confidence, keyEvidence, risks }, preserves conclusion verbatim, propagates child taint, and reports synthesisMeta', async () => {
    const { harness, lead } = await setupHarness()
    const ac = new AbortController()

    const rawJsonConclusion = JSON.stringify({
      stance: 'split-worker',
      confidence: 0.85,
      keyEvidence: ['p99 drops from 180ms to 22ms', 'avoids main event loop stalls'],
      risks: ['eventual consistency lag during failover'],
    })
    const fencedJsonConclusion = [
      'Independent analysis complete.',
      '```json',
      JSON.stringify({
        stance: 'keep-inline',
        confidence: 'medium',
        keyEvidence: ['zero cross-process IPC overhead'],
        risks: ['higher tail latency under burst writes'],
      }, null, 2),
      '```',
    ].join('\n')
    const plainTextConclusion = 'Keep current design until queue depth exceeds 10k/s.'

    harness.subagents.setRunner(async (_spec, childAgent) => {
      const binding = harness.ctx.bunnyHive.getSeatBySession(childAgent.session.id)
      if (binding.seat.seatId === 'perf') {
        return { output: [{ type: 'text', text: rawJsonConclusion }], stopReason: 'completed' }
      }
      if (binding.seat.seatId === 'reliability') {
        // Simulate child reading untrusted external info -> must propagate taint to Lead!
        harness.ctx.bunnyGuard.markUntrustedInput(childAgent.session.id, 'tool:web_fetch')
        return { output: [{ type: 'text', text: fencedJsonConclusion }], stopReason: 'completed' }
      }
      return { output: [{ type: 'text', text: plainTextConclusion }], stopReason: 'completed' }
    })

    const res = await harness.tools.executeTool({
      callId: 'think-structured-taint',
      name: 'hive_think_independently',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'blind-synthesis',
        topic: 'Split cache invalidation worker?',
        perspectives: [
          { seat_id: 'perf', angle: 'latency' },
          { seat_id: 'reliability', angle: 'consistency' },
          { seat_id: 'ops', angle: 'simplicity' },
        ],
      },
    })

    assert.equal(res.isError, false)
    assert.deepEqual(res.value.synthesisMeta, {
      totalSeats: 3,
      completedSeats: 3,
      taintedSeats: 1,
      distinctModels: [],
    })
    assert.equal(res.value.synthesisMatrix.hasDivergentStances, true)
    assert.equal(res.value.synthesisMatrix.disagreementPoints.length, 1)
    assert.equal(res.value.synthesisMatrix.highConfidenceFindings.length, 1)
    assert.equal(res.value.synthesisMatrix.highConfidenceFindings[0].seatId, 'perf')
    assert.deepEqual(res.value.synthesisMatrix.combinedRisks, [
      'eventual consistency lag during failover',
      'higher tail latency under burst writes',
    ])

    const perf = res.value.perspectives.find(p => p.seatId === 'perf')
    const reliability = res.value.perspectives.find(p => p.seatId === 'reliability')
    const ops = res.value.perspectives.find(p => p.seatId === 'ops')

    // Raw JSON perspective: conclusion preserved verbatim + structured parsed
    assert.equal(perf.conclusion, rawJsonConclusion)
    assert.deepEqual(perf.structured, {
      stance: 'split-worker',
      confidence: 0.85,
      keyEvidence: ['p99 drops from 180ms to 22ms', 'avoids main event loop stalls'],
      risks: ['eventual consistency lag during failover'],
    })
    assert.equal(perf.tainted, undefined)

    // Fenced JSON + tainted perspective: conclusion preserved verbatim, structured parsed, taint reported & propagated
    assert.equal(reliability.conclusion, fencedJsonConclusion)
    assert.deepEqual(reliability.structured, {
      stance: 'keep-inline',
      confidence: 'medium',
      keyEvidence: ['zero cross-process IPC overhead'],
      risks: ['higher tail latency under burst writes'],
    })
    assert.equal(reliability.tainted, true)
    assert.deepEqual(reliability.taintSources, ['tool:web_fetch'])

    // Plain-text perspective: conclusion preserved verbatim, structured omitted
    assert.equal(ops.conclusion, plainTextConclusion)
    assert.equal(ops.structured, undefined)
    assert.equal(ops.tainted, undefined)

    // Lead session MUST inherit taint from the tainted perspective seat!
    const leadTaint = harness.ctx.bunnyGuard.getTaintState(lead.session.id)
    assert.equal(leadTaint.hasUntrustedInput, true)
    assert.ok(leadTaint.untrustedSources.some(s => s === 'hive:blind-synthesis:reliability:tool:web_fetch'))

    await harness.ctx.dispose()
  })

  it('P2-3: forwards per-perspective provider/model via DSH agentOptions without mutating parent, tracks distinctModels/modelDiversity, and renders synthesis summary', async () => {
    const { harness } = await setupHarness()
    const leadHandle = await harness.agents.create({
      sessionId: 'lead-hetero-think',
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

      if (binding.seat.seatId === 'openai-seat') {
        return {
          output: [{
            type: 'text',
            text: JSON.stringify({
              stance: 'adopt-queue',
              confidence: 0.9,
              keyEvidence: ['smooths write spikes', 'isolates backpressure'],
              risks: ['extra operational component'],
            }),
          }],
          stopReason: 'completed',
        }
      }
      if (binding.seat.seatId === 'anthropic-seat') {
        return {
          output: [{
            type: 'text',
            text: JSON.stringify({
              stance: 'keep-direct',
              confidence: 'high',
              keyEvidence: ['isolates backpressure', 'simpler debugging'],
              risks: ['Extra operational component.', 'higher p99 under burst'],
            }),
          }],
          stopReason: 'completed',
        }
      }
      if (binding.seat.seatId === 'reasoner-seat') {
        return {
          output: [{
            type: 'text',
            text: JSON.stringify({
              stance: 'Adopt Queue',
              confidence: 0.65,
              keyEvidence: ['bounded retry semantics'],
              risks: ['duplicate delivery requires idempotency'],
            }),
          }],
          stopReason: 'completed',
        }
      }
      return {
        output: [{ type: 'text', text: 'Keep direct until throughput doubles.' }],
        stopReason: 'completed',
      }
    })

    const res = await harness.tools.executeTool({
      callId: 'think-hetero-1',
      name: 'hive_think_independently',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'heterogeneous-panel',
        topic: 'Introduce an async write queue?',
        perspectives: [
          { seat_id: 'openai-seat', angle: 'scalability', provider: 'openai', model: 'gpt-5' },
          { seat_id: 'anthropic-seat', angle: 'maintainability', provider: ' anthropic ', model: ' claude-sonnet-4 ' },
          { seat_id: 'reasoner-seat', angle: 'edge-cases', model: 'deepseek-reasoner' },
          { seat_id: 'inherit-seat', angle: 'baseline', provider: '   ', model: '' },
        ],
      },
    })

    assert.equal(res.isError, false)

    // Verify EXACT DSH SubagentActivationSpec.agentOptions forwarding
    assert.deepEqual(capturedBySeat.get('openai-seat').specAgentOptions, {
      provider: 'openai',
      model: 'gpt-5',
    })
    assert.deepEqual(capturedBySeat.get('anthropic-seat').specAgentOptions, {
      provider: 'anthropic',
      model: 'claude-sonnet-4',
    })
    assert.deepEqual(capturedBySeat.get('reasoner-seat').specAgentOptions, {
      model: 'deepseek-reasoner',
    })
    assert.equal('provider' in capturedBySeat.get('reasoner-seat').specAgentOptions, false)
    assert.equal(capturedBySeat.get('inherit-seat').specAgentOptions, undefined)

    // Parent options MUST remain untouched
    assert.deepEqual(lead.options, { provider: 'deepseek', model: 'deepseek-chat' })

    // Verify per-perspective provider/model & synthesisMeta.distinctModels & synthesisMatrix.modelDiversity
    assert.deepEqual(res.value.synthesisMeta, {
      totalSeats: 4,
      completedSeats: 4,
      taintedSeats: 0,
      distinctModels: ['openai/gpt-5', 'anthropic/claude-sonnet-4', 'deepseek-reasoner'],
    })
    assert.deepEqual(res.value.synthesisMatrix.modelDiversity, [
      'openai/gpt-5',
      'anthropic/claude-sonnet-4',
      'deepseek-reasoner',
    ])

    const openaiPersp = res.value.perspectives.find(p => p.seatId === 'openai-seat')
    const anthropicPersp = res.value.perspectives.find(p => p.seatId === 'anthropic-seat')
    const reasonerPersp = res.value.perspectives.find(p => p.seatId === 'reasoner-seat')
    const inheritPersp = res.value.perspectives.find(p => p.seatId === 'inherit-seat')

    assert.equal(openaiPersp.provider, 'openai')
    assert.equal(openaiPersp.model, 'gpt-5')
    assert.equal(anthropicPersp.provider, 'anthropic')
    assert.equal(anthropicPersp.model, 'claude-sonnet-4')
    assert.equal(reasonerPersp.provider, undefined)
    assert.equal(reasonerPersp.model, 'deepseek-reasoner')
    assert.equal(inheritPersp.provider, undefined)
    assert.equal(inheritPersp.model, undefined)

    // Persisted SeatSpec on room + hive_room_status expose provider/model
    const persistedRoom = harness.ctx.bunnyHive.getRoom(res.value.roomId)
    assert.equal(persistedRoom.seats[0].provider, 'openai')
    assert.equal(persistedRoom.seats[0].model, 'gpt-5')
    assert.equal(persistedRoom.seats[3].provider, undefined)

    // Verify synthesisMatrix captured divergence, partial alignment, shared evidence, high confidence, deduplicated risks
    const matrix = res.value.synthesisMatrix
    assert.equal(matrix.hasDivergentStances, true)
    assert.equal(matrix.disagreementPoints.length, 1)
    assert.equal(matrix.disagreementPoints[0].dimension, 'overall_stance')
    assert.equal(matrix.disagreementPoints[0].positions.length, 4)
    assert.ok(matrix.consensusPoints.some(c => c.includes('Partial alignment (2/4 seats: openai-seat, reasoner-seat)')))
    assert.ok(matrix.consensusPoints.some(c => c.includes('Shared evidence (openai-seat, anthropic-seat): isolates backpressure')))
    assert.deepEqual(
      matrix.highConfidenceFindings.map(f => f.seatId),
      ['openai-seat', 'anthropic-seat'],
    )
    assert.deepEqual(matrix.combinedRisks, [
      'extra operational component',
      'higher p99 under burst',
      'duplicate delivery requires idempotency',
    ])

    // Verify human-readable render() surfaces divergence, consensus, risks, models, and perspectives
    const renderedText = res.content[0].text
    assert.match(renderedText, /DIVERGENT STANCES DETECTED/)
    assert.match(renderedText, /openai\/gpt-5, anthropic\/claude-sonnet-4, deepseek-reasoner/)
    assert.match(renderedText, /Disagreements:/)
    assert.match(renderedText, /Consensus:/)
    assert.match(renderedText, /High-Confidence Findings:/)
    assert.match(renderedText, /Combined Risks:/)
    assert.match(renderedText, /openai-seat.*model=openai\/gpt-5/)

    // Verify wait: false also populates distinctModels, modelDiversity, and valid synthesisMatrix
    const asyncRes = await harness.tools.executeTool({
      callId: 'think-hetero-async',
      name: 'hive_think_independently',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'hetero-async',
        topic: 'Async check',
        wait: false,
        perspectives: [
          { seat_id: 's1', angle: 'a1', provider: 'openai', model: 'gpt-5' },
          { seat_id: 's2', angle: 'a2', provider: 'anthropic', model: 'claude-sonnet-4' },
        ],
      },
    })
    assert.equal(asyncRes.isError, false)
    assert.equal(asyncRes.value.waited, false)
    assert.deepEqual(asyncRes.value.synthesisMeta.distinctModels, ['openai/gpt-5', 'anthropic/claude-sonnet-4'])
    assert.deepEqual(asyncRes.value.synthesisMatrix.modelDiversity, ['openai/gpt-5', 'anthropic/claude-sonnet-4'])
    assert.equal(asyncRes.value.synthesisMatrix.hasDivergentStances, false)

    // Non-string provider/model rejected cleanly
    const badProvider = await harness.tools.executeTool({
      callId: 'think-bad-provider',
      name: 'hive_think_independently',
      agent: lead,
      signal: ac.signal,
      arguments: {
        room_name: 'bad-route',
        topic: 'Validate types',
        perspectives: [{ seat_id: 's1', angle: 'a1', provider: 123 }],
      },
    })
    assert.equal(badProvider.isError, true)
    assert.match(badProvider.error.message, /must be a string/i)

    await harness.ctx.dispose()
  })

  it('P2-3: buildThinkSynthesisMatrix handles aligned stances, conflicting stances, mixed prose/failed seats, and empty input deterministically', () => {
    // 1. Empty input never throws
    const empty = bunnyHive.buildThinkSynthesisMatrix([])
    assert.deepEqual(empty, {
      consensusPoints: [],
      disagreementPoints: [],
      highConfidenceFindings: [],
      combinedRisks: [],
      modelDiversity: [],
      hasDivergentStances: false,
    })

    // 2. Aligned structured stances (case/hyphen normalized) -> populated consensusPoints, hasDivergentStances: false
    const aligned = bunnyHive.buildThinkSynthesisMatrix([
      {
        seatId: 'sec',
        angle: 'security',
        childSessionId: 'c1',
        subagentName: 'h1-sec',
        provider: 'anthropic',
        model: 'claude-sonnet-4',
        status: 'completed',
        conclusion: 'Adopt mTLS',
        structured: {
          stance: 'adopt-mtls',
          confidence: 0.92,
          keyEvidence: ['Prevents lateral movement', 'Zero shared static secrets'],
          risks: ['Certificate rotation complexity'],
        },
      },
      {
        seatId: 'infra',
        angle: 'operations',
        childSessionId: 'c2',
        subagentName: 'h1-infra',
        provider: 'openai',
        model: 'gpt-5',
        status: 'completed',
        conclusion: 'Adopt mTLS',
        structured: {
          stance: 'Adopt mTLS!',
          confidence: 'high',
          keyEvidence: ['prevents lateral movement.', 'Supported natively by service mesh'],
          risks: ['certificate rotation complexity', 'Handshake CPU overhead'],
        },
      },
    ])

    assert.equal(aligned.hasDivergentStances, false)
    assert.deepEqual(aligned.disagreementPoints, [])
    assert.deepEqual(aligned.consensusPoints, [
      'Aligned stance (sec, infra): adopt-mtls',
      'Shared evidence (sec, infra): Prevents lateral movement',
    ])
    assert.deepEqual(aligned.highConfidenceFindings, [
      {
        seatId: 'sec',
        stance: 'adopt-mtls',
        keyEvidence: ['Prevents lateral movement', 'Zero shared static secrets'],
        confidence: 0.92,
      },
      {
        seatId: 'infra',
        stance: 'Adopt mTLS!',
        keyEvidence: ['prevents lateral movement.', 'Supported natively by service mesh'],
        confidence: 'high',
      },
    ])
    assert.deepEqual(aligned.combinedRisks, [
      'Certificate rotation complexity',
      'Handshake CPU overhead',
    ])
    assert.deepEqual(aligned.modelDiversity, ['anthropic/claude-sonnet-4', 'openai/gpt-5'])

    // 3. Conflicting stances + mixed prose + failed/aborted/empty seats -> graceful handling
    const mixed = bunnyHive.buildThinkSynthesisMatrix([
      {
        seatId: 'structured-a',
        angle: 'perf',
        childSessionId: 'c1',
        subagentName: 'h2-a',
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        status: 'completed',
        conclusion: '{"stance":"use-postgres"}',
        structured: {
          stance: 'use-postgres',
          confidence: 0.7,
          keyEvidence: ['ACID transactions'],
          risks: ['Vertical write scaling limit'],
        },
      },
      {
        seatId: 'prose-b',
        angle: 'cost',
        childSessionId: 'c2',
        subagentName: 'h2-b',
        provider: 'openai',
        model: 'gpt-5-mini',
        status: 'completed',
        conclusion: 'Recommendation: use-sqlite\nLower operational overhead for single-node installs.',
      },
      {
        seatId: 'low-conf-c',
        angle: 'ops',
        childSessionId: 'c3',
        subagentName: 'h2-c',
        status: 'completed',
        conclusion: 'uncertain',
        structured: {
          stance: 'use-sqlite',
          confidence: 0.69,
          keyEvidence: ['Zero external daemon'],
          risks: ['vertical write scaling limit.', 'No concurrent remote writers'],
        },
      },
      {
        seatId: 'failed-d',
        angle: 'reliability',
        childSessionId: 'c4',
        subagentName: 'h2-d',
        provider: 'google',
        model: 'gemini-2.5-pro',
        status: 'error',
        diagnostic: 'Provider rate limit',
      },
      {
        seatId: 'empty-e',
        angle: 'extra',
        childSessionId: 'c5',
        subagentName: 'h2-e',
        status: 'completed',
        conclusion: '',
      },
    ])

    assert.equal(mixed.hasDivergentStances, true)
    assert.equal(mixed.disagreementPoints.length, 1)
    assert.equal(mixed.disagreementPoints[0].dimension, 'overall_stance')
    assert.deepEqual(mixed.disagreementPoints[0].positions, [
      { seatId: 'structured-a', stance: 'use-postgres', confidence: 0.7 },
      { seatId: 'prose-b', stance: 'use-sqlite' },
      { seatId: 'low-conf-c', stance: 'use-sqlite', confidence: 0.69 },
    ])
    assert.deepEqual(mixed.consensusPoints, [
      'Partial alignment (2/3 seats: prose-b, low-conf-c): use-sqlite',
    ])
    // 0.7 qualifies, 0.69 does not
    assert.deepEqual(mixed.highConfidenceFindings, [
      {
        seatId: 'structured-a',
        stance: 'use-postgres',
        keyEvidence: ['ACID transactions'],
        confidence: 0.7,
      },
    ])
    assert.deepEqual(mixed.combinedRisks, [
      'Vertical write scaling limit',
      'No concurrent remote writers',
    ])
    assert.deepEqual(mixed.modelDiversity, [
      'deepseek/deepseek-reasoner',
      'openai/gpt-5-mini',
      'google/gemini-2.5-pro',
    ])

    // 4. Unstructured prose seats with matching labeled stances align cleanly
    const proseAligned = bunnyHive.buildThinkSynthesisMatrix([
      {
        seatId: 'p1',
        angle: 'a1',
        childSessionId: 'c1',
        subagentName: 'h3-p1',
        status: 'completed',
        conclusion: 'Stance: Ship Phase 3 now\nAll tests are green.',
      },
      {
        seatId: 'p2',
        angle: 'a2',
        childSessionId: 'c2',
        subagentName: 'h3-p2',
        status: 'completed',
        conclusion: 'Verdict: ship phase 3 now.',
      },
    ])
    assert.equal(proseAligned.hasDivergentStances, false)
    assert.deepEqual(proseAligned.disagreementPoints, [])
    assert.deepEqual(proseAligned.consensusPoints, [
      'Aligned stance (p1, p2): Ship Phase 3 now',
    ])
  })

  it('P2-3: passes real DSH assertToolDefinition, assertObjectJsonSchema, validateJsonSchemaValue, and defineDomain checks', () => {
    // 1. Validate domain spec & backward-compatible seatSpecSchema via test-utils defineDomain
    const defined = defineDomain(bunnyHive.bunnyHiveDomainSpec)
    assert.equal(defined.name, 'bunny_hive_rooms')

    const legacySeat = bunnyHive.seatSpecSchema.parse({
      seatId: 'legacy-1',
      childSessionId: 'sess-legacy-1',
      subagentName: 'h001-legacy',
      prompt: 'Legacy task',
      writeScopes: [],
      approvalRequiredTools: [],
      status: 'completed',
    })
    assert.equal(legacySeat.provider, undefined)
    assert.equal(legacySeat.model, undefined)

    const routedSeat = bunnyHive.seatSpecSchema.parse({
      seatId: 'routed-1',
      childSessionId: 'sess-routed-1',
      subagentName: 'h001-routed',
      prompt: 'Routed task',
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      writeScopes: [],
      approvalRequiredTools: [],
      status: 'running',
    })
    assert.equal(routedSeat.provider, 'anthropic')
    assert.equal(routedSeat.model, 'claude-sonnet-4')

    // 2. Validate against real deepseek-harness validators when present in workspace
    const dshRoot = process.env.DSH_REPO_PATH
      || process.env.DSH_HARNESS_ROOT
      || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../deepseek-harness')
    const tsxEsm = path.join(dshRoot, 'node_modules/tsx/dist/esm/index.mjs')
    const dshTsconfig = path.join(dshRoot, 'tsconfig.json')
    if (fs.existsSync(tsxEsm) && fs.existsSync(dshTsconfig)) {
      const checkScript = `
        import assert from 'node:assert/strict';
        import { assertToolDefinition } from '${path.join(dshRoot, 'packages/core/tools/src/entries.ts')}';
        import { assertObjectJsonSchema, validateJsonSchemaValue } from '${path.join(dshRoot, 'packages/core/tools/src/json-schema.ts')}';
        import { defineDomain } from '${path.join(dshRoot, 'packages/storage/storage-domain/src/spec.ts')}';
        import * as hive from '${HIVE_DIST_INDEX}';

        defineDomain(hive.bunnyHiveDomainSpec);

        const stubService = {};
        const tools = [
          hive.createHiveSplitWorkTool(stubService),
          hive.createHiveThinkIndependentlyTool(stubService),
          hive.createHiveSeatApproveTool(stubService),
          hive.createHiveRoomStatusTool(stubService),
        ];

        for (const tool of tools) {
          assertToolDefinition(tool);
          assertObjectJsonSchema(tool.parameters);
        }

        const thinkTool = tools.find(t => t.name === 'hive_think_independently');
        const sampleThinkOutput = {
          roomId: 'hive-123456',
          roomName: 'panel',
          topic: 'Architecture decision',
          mode: 'think-independently',
          waited: true,
          toolAllowlist: ['read', 'grep'],
          perspectives: [
            {
              seatId: 'a',
              angle: 'perf',
              childSessionId: 's1',
              subagentName: 'h1-a',
              provider: 'openai',
              model: 'gpt-5',
              status: 'completed',
              conclusion: 'split-worker',
              structured: {
                stance: 'split-worker',
                confidence: 0.88,
                keyEvidence: ['lower p99'],
                risks: ['IPC overhead'],
              },
            },
          ],
          synthesisMeta: {
            totalSeats: 1,
            completedSeats: 1,
            taintedSeats: 0,
            distinctModels: ['openai/gpt-5'],
          },
          synthesisMatrix: {
            consensusPoints: [],
            disagreementPoints: [
              {
                dimension: 'overall_stance',
                positions: [{ seatId: 'a', stance: 'split-worker', confidence: 0.88 }],
              },
            ],
            highConfidenceFindings: [
              {
                seatId: 'a',
                stance: 'split-worker',
                keyEvidence: ['lower p99'],
                confidence: 0.88,
              },
            ],
            combinedRisks: ['IPC overhead'],
            modelDiversity: ['openai/gpt-5'],
            hasDivergentStances: false,
          },
        };
        assert.deepEqual(validateJsonSchemaValue(thinkTool.output.schema, sampleThinkOutput), []);

        const splitTool = tools.find(t => t.name === 'hive_split_work');
        const sampleSplitOutput = {
          roomId: 'hive-abcdef',
          roomName: 'work',
          mode: 'split-work',
          waited: true,
          seats: [
            {
              seatId: 'backend',
              childSessionId: 's2',
              subagentName: 'h2-backend',
              provider: 'anthropic',
              model: 'claude-sonnet-4',
              status: 'completed',
              writeScopes: ['/workspace/packages/backend'],
            },
          ],
        };
        assert.deepEqual(validateJsonSchemaValue(splitTool.output.schema, sampleSplitOutput), []);
      `
      execFileSync(process.execPath, ['--import', tsxEsm, '--input-type=module', '-e', checkScript], {
        env: { ...process.env, TSX_TSCONFIG_PATH: dshTsconfig },
        stdio: 'pipe',
      })
    }
  })

  it('P2: extractProseStance skips conversational preambles and normalizeStanceKey strips filler verbs', () => {
    assert.equal(bunnyHive.normalizeStanceKey('Use PostgreSQL'), 'postgresql')
    assert.equal(bunnyHive.normalizeStanceKey('Recommend PostgreSQL'), 'postgresql')
    assert.equal(bunnyHive.normalizeStanceKey('Prefer PostgreSQL'), 'postgresql')
    assert.equal(bunnyHive.normalizeStanceKey('use'), 'use')

    const matrix = bunnyHive.buildThinkSynthesisMatrix([
      {
        seatId: 's1',
        angle: 'db',
        childSessionId: 'c1',
        subagentName: 'h-1',
        status: 'completed',
        conclusion: 'Sure! Here is my analysis.\nI analyzed the workload. Use PostgreSQL for transactions.',
      },
      {
        seatId: 's2',
        angle: 'ops',
        childSessionId: 'c2',
        subagentName: 'h-2',
        status: 'completed',
        conclusion: 'I reviewed the requirements.\nRecommend PostgreSQL for transactions.',
      },
    ])

    assert.equal(matrix.hasDivergentStances, false)
    assert.equal(matrix.consensusPoints.length, 1)
    assert.match(matrix.consensusPoints[0], /Aligned stance \(s1, s2\): Use PostgreSQL for transactions\./)
  })

  it('P2: calls activation.dispose() when signal aborts while awaiting activation.result in thinkIndependently', async () => {
    const harness = createFullMockHarness()
    harness.tools.register(makeTool('read'))
    await bunnyGuard.apply(harness.ctx, {})
    await bunnyHive.apply(harness.ctx, {})

    const lead = (await harness.agents.create({
      sessionId: 'lead-abort-think',
      meta: { cwd: '/workspace', origin: 'user', delegationDepth: 0 },
    })).agent

    let disposedCount = 0
    harness.subagents.startActivation = async (spec) => {
      let resolveResult
      const result = new Promise((resolve) => {
        resolveResult = resolve
      })
      return {
        childId: spec.childId ?? 'child-abort-think-1',
        name: spec.name,
        result,
        async dispose() {
          disposedCount += 1
          resolveResult({ output: [{ type: 'text', text: 'aborted' }], stopReason: 'aborted' })
        },
      }
    }

    const ac = new AbortController()
    const thinkPromise = harness.ctx.bunnyHive.thinkIndependently(
      lead,
      {
        room_name: 'abort-dispose-think',
        topic: 'Test abort',
        perspectives: [{ seat_id: 'p1', angle: 'arch', prompt: 'Wait forever' }],
      },
      ac.signal,
    )

    setTimeout(() => ac.abort(), 15)
    const res = await thinkPromise
    assert.equal(disposedCount, 1)
    assert.equal(res.perspectives[0].status, 'aborted')

    await harness.ctx.dispose()
  })
})
