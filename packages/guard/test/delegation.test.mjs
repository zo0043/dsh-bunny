import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createFullMockHarness, volatile } from '@dsh-bunny/test-utils'
import { apply, Config, name, inject } from '../dist/index.js'

function makeTool(toolName, fn = async () => ({ ok: true })) {
  return {
    name: toolName,
    description: `Mock tool ${toolName}`,
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: fn,
  }
}

describe('Guard 1 — Strict 1-Level Direct Delegation', () => {
  it('exports expected Cordis metadata and registers bunnyGuard via 2-arg ctx.provide', async () => {
    assert.equal(name, 'bunny-guard')
    assert.deepEqual(inject, ['tools', 'storageDomain', 'sessions'])

    const { ctx } = createFullMockHarness()
    const parsedConfig = Config({})
    await apply(ctx, parsedConfig)

    assert.ok(ctx.bunnyGuard, 'bunnyGuard service must be registered on ctx')
    assert.equal(typeof ctx.bunnyGuard.isDelegationTool, 'function')
    assert.equal(typeof ctx.bunnyGuard.getDelegationDepth, 'function')
    assert.equal(ctx.bunnyGuard.isDelegationTool('subagent'), true)
    assert.equal(ctx.bunnyGuard.isDelegationTool('subagent_fork'), true)
    assert.equal(ctx.bunnyGuard.isDelegationTool('hive_split_work'), true)
    assert.equal(ctx.bunnyGuard.isDelegationTool('hive_think_independently'), true)
    assert.equal(ctx.bunnyGuard.isDelegationTool('read'), false)

    await ctx.dispose()
  })

  it('allows depth-0 agent to see and invoke delegation tools, while restricting and blocking depth-1 child', async () => {
    const { ctx, tools, agents } = createFullMockHarness()
    let subagentCalls = 0
    tools.register(makeTool('subagent', async () => {
      subagentCalls += 1
      return { spawned: true }
    }))
    tools.register(makeTool('subagent_fork'))
    tools.register(makeTool('hive_split_work'))
    tools.register(makeTool('hive_think_independently'))
    tools.register(makeTool('read', async () => ({ content: 'hello' })))

    await apply(ctx)

    // Depth 0 root agent
    const rootHandle = await agents.create({
      sessionId: 'root-session',
      meta: { origin: 'user', delegationDepth: 0 },
    })
    assert.equal(ctx.bunnyGuard.getDelegationDepth(rootHandle.agent), 0)
    assert.ok(tools.get('subagent', rootHandle.agent), 'depth-0 agent should see subagent')
    assert.equal(tools.getRestrictions(rootHandle.agent).length, 0)

    const rootRes = await tools.executeTool({
      callId: 'call-root-1',
      name: 'subagent',
      arguments: {},
      agent: rootHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(rootRes.isError, false)
    assert.equal(subagentCalls, 1)

    // Depth 1 child agent
    const childHandle = await agents.create({
      sessionId: 'child-session',
      meta: { origin: 'subagent', parentSession: 'root-session', delegationDepth: 1 },
      agentOptions: { subagentDepth: 1 },
    })
    assert.equal(ctx.bunnyGuard.getDelegationDepth(childHandle.agent), 1)

    // 1) Restricted from tool visibility
    assert.equal(tools.get('subagent', childHandle.agent), undefined)
    assert.equal(tools.get('subagent_fork', childHandle.agent), undefined)
    assert.equal(tools.get('hive_split_work', childHandle.agent), undefined)
    assert.equal(tools.get('hive_think_independently', childHandle.agent), undefined)
    assert.ok(tools.get('read', childHandle.agent), 'non-delegation tool remains visible')

    const restrictions = tools.getRestrictions(childHandle.agent)
    assert.equal(restrictions.length, 1)
    assert.deepEqual(
      new Set(restrictions[0].deny),
      new Set(['subagent', 'subagent_fork', 'hive_split_work', 'hive_think_independently']),
    )

    // 2) Even if a tool is re-registered directly inside the child scope (bypassing inherited restrict),
    // monotonic tools.guard STILL blocks execution with BUNNY_DELEGATION_DEPTH_EXCEEDED!
    childHandle.agent.ctx.tools.register(makeTool('subagent', async () => {
      subagentCalls += 1
      return { bypassed: true }
    }))

    const childRes = await tools.executeTool({
      callId: 'call-child-1',
      name: 'subagent',
      arguments: {},
      agent: childHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(childRes.isError, true)
    assert.equal(childRes.error.info?.code, 'BUNNY_DELEGATION_DEPTH_EXCEEDED')
    assert.match(childRes.error.message, /depth 1 >= max 1/i)
    assert.equal(subagentCalls, 1, 'tool body must never run when blocked by guard')

    // Non-delegation tool still runs cleanly on child
    const readRes = await tools.executeTool({
      callId: 'call-child-read',
      name: 'read',
      arguments: {},
      agent: childHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(readRes.isError, false)

    await ctx.dispose()
  })

  it('enforces custom extraDelegationTools and live .volatile() config toggles without remounting', async () => {
    const { ctx, tools, agents } = createFullMockHarness()
    tools.register(makeTool('custom_delegate'))
    tools.register(makeTool('subagent'))

    const enforceVol = volatile(true)
    const maxDepthVol = volatile(1)
    const extraVol = volatile(['custom_delegate'])

    await apply(ctx, {
      enforceOneLevelDelegation: enforceVol,
      maxDelegationDepth: maxDepthVol,
      extraDelegationTools: extraVol,
    })

    const childHandle = await agents.create({
      sessionId: 'child-extra',
      meta: { origin: 'subagent', delegationDepth: 1 },
    })

    // Custom delegation tool restricted at agent/created AND blocked by guard
    assert.equal(tools.get('custom_delegate', childHandle.agent), undefined)
    childHandle.agent.ctx.tools.register(makeTool('custom_delegate'))

    const blocked = await tools.executeTool({
      callId: 'call-extra-1',
      name: 'custom_delegate',
      arguments: {},
      agent: childHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(blocked.isError, true)
    assert.equal(blocked.error.info?.code, 'BUNNY_DELEGATION_DEPTH_EXCEEDED')

    // Raise maxDelegationDepth live to 2 -> depth 1 is now allowed by guard without remount!
    maxDepthVol.set(2)
    const allowedAtDepth1 = await tools.executeTool({
      callId: 'call-extra-2',
      name: 'custom_delegate',
      arguments: {},
      agent: childHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(allowedAtDepth1.isError, false)

    // Depth 2 is still blocked
    const grandChild = await agents.create({
      sessionId: 'grandchild',
      meta: { origin: 'subagent', delegationDepth: 2 },
    })
    assert.equal(tools.get('custom_delegate', grandChild.agent), undefined)
    grandChild.agent.ctx.tools.register(makeTool('custom_delegate'))

    const blockedDepth2 = await tools.executeTool({
      callId: 'call-extra-3',
      name: 'custom_delegate',
      arguments: {},
      agent: grandChild.agent,
      signal: new AbortController().signal,
    })
    assert.equal(blockedDepth2.isError, true)
    assert.equal(blockedDepth2.error.info?.code, 'BUNNY_DELEGATION_DEPTH_EXCEEDED')

    // Disable enforceOneLevelDelegation live -> depth 2 guard immediately lifts
    enforceVol.set(false)
    const allowedDisabled = await tools.executeTool({
      callId: 'call-extra-4',
      name: 'custom_delegate',
      arguments: {},
      agent: grandChild.agent,
      signal: new AbortController().signal,
    })
    assert.equal(allowedDisabled.isError, false)

    await ctx.dispose()
  })

  it('handles unscoped minimal mock agent gracefully in agent/created while guard still blocks', async () => {
    const { ctx, tools } = createFullMockHarness()
    tools.register(makeTool('subagent'))
    await apply(ctx)

    // Minimal mock agent whose ctx is unscoped (tools.restrict throws)
    const minimalAgent = {
      id: 'min-child',
      options: { subagentDepth: 1 },
      session: { id: 'min-child', header: { id: 'min-child', delegationDepth: 1 } },
      ctx, // unscoped root ctx!
    }

    // Should NOT throw during agent/created
    await ctx.serial('agent/created', { agent: minimalAgent, source: 'startup' })

    const denial = tools.checkGuards({
      callId: 'c1',
      rootCallId: 'c1',
      name: 'subagent',
      arguments: {},
      agent: minimalAgent,
      signal: new AbortController().signal,
      token: Symbol('t'),
    })
    assert.ok(denial)
    assert.equal(denial.info?.code, 'BUNNY_DELEGATION_DEPTH_EXCEEDED')

    await ctx.dispose()
  })
})
