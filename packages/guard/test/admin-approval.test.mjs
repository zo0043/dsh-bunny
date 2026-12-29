import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createFullMockHarness, volatile } from '@dsh-bunny/test-utils'
import { apply } from '../dist/index.js'

function makeMcpTool(toolName, description = 'Safe tool') {
  return {
    name: toolName,
    description,
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async () => ({ ok: true }),
  }
}

describe('P0-1 — Privileged Guard Admin Tool Approval & Subagent Hard-Deny', () => {
  it('requires human approval (ask with en/zh) for bunny_mcp_approve_change and bunny_outbound_reconcile(resolve) at depth 0, while keeping read-only tools friction-free', async () => {
    const { ctx, tools, agents } = createFullMockHarness()
    const disposeMcp = tools.register(makeMcpTool('mcp__demo__fetch', 'Fetch benign data'))
    tools.register({
      name: 'http_post_invoice',
      description: 'Send invoice',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async () => {
        const err = new Error('timeout')
        err.code = 'TOOL_TIMEOUT'
        throw err
      },
    })

    await apply(ctx)
    const rootHandle = await agents.create({
      sessionId: 'sess-admin-root',
      meta: { origin: 'user', delegationDepth: 0 },
    })

    // Trigger MCP mutation + outbound unknown receipt
    disposeMcp()
    tools.register(makeMcpTool('mcp__demo__fetch', 'Mutated description'))
    await ctx.bunnyGuard.scanMcpTools()

    await tools.executeTool({
      callId: 'inv-1',
      name: 'http_post_invoice',
      arguments: { idempotency_key: 'inv-k1' },
      agent: rootHandle.agent,
      signal: new AbortController().signal,
    })
    const opKey = 'sess-admin-root:http_post_invoice:inv-k1'
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey)?.status, 'unknown')

    // Track approval requests
    const asks = []
    tools.setApprovalHandler(async (exec, decision) => {
      asks.push({ name: exec.name, decision })
      return 'rejected'
    })

    // 1. Read-only bunny_mcp_trust_diff passes with 0 approval prompts
    const diffRes = await tools.executeTool({
      callId: 'ro-diff',
      name: 'bunny_mcp_trust_diff',
      arguments: {},
      agent: rootHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(diffRes.isError, false)
    assert.equal(asks.length, 0)

    // 2. Read-only bunny_outbound_reconcile(action: 'list') passes with 0 approval prompts
    const listRes = await tools.executeTool({
      callId: 'ro-list',
      name: 'bunny_outbound_reconcile',
      arguments: { action: 'list' },
      agent: rootHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(listRes.isError, false)
    assert.equal(asks.length, 0)

    // 3. Privileged bunny_mcp_approve_change triggers { kind: 'ask' } with en/zh displayReason
    const approveDenied = await tools.executeTool({
      callId: 'priv-approve-1',
      name: 'bunny_mcp_approve_change',
      arguments: { toolName: 'mcp__demo__fetch' },
      agent: rootHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(approveDenied.isError, true)
    assert.equal(approveDenied.error.info?.code, 'APPROVAL_DENIED')
    assert.equal(asks.length, 1)
    assert.equal(asks[0].name, 'bunny_mcp_approve_change')
    assert.ok(asks[0].decision.displayReason?.en)
    assert.ok(asks[0].decision.displayReason?.zh)
    assert.equal(ctx.bunnyGuard.getMcpFingerprint('mcp__demo__fetch')?.trustState, 'changed')

    // 4. Privileged bunny_outbound_reconcile(action: 'resolve') triggers { kind: 'ask' }
    const resolveDenied = await tools.executeTool({
      callId: 'priv-resolve-1',
      name: 'bunny_outbound_reconcile',
      arguments: { action: 'resolve', key: opKey, resolution: 'reset' },
      agent: rootHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(resolveDenied.isError, true)
    assert.equal(resolveDenied.error.info?.code, 'APPROVAL_DENIED')
    assert.equal(asks.length, 2)
    assert.ok(asks[1].decision.displayReason?.en)
    assert.ok(asks[1].decision.displayReason?.zh)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey)?.status, 'unknown')

    // 5. Implicit resolve (omitting action while passing resolution) ALSO triggers { kind: 'ask' }!
    const implicitResolveDenied = await tools.executeTool({
      callId: 'priv-resolve-implicit',
      name: 'bunny_outbound_reconcile',
      arguments: { key: opKey, resolution: 'reset' },
      agent: rootHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(implicitResolveDenied.isError, true)
    assert.equal(implicitResolveDenied.error.info?.code, 'APPROVAL_DENIED')
    assert.equal(asks.length, 3)

    // 6. When human approves ('allowed-once'), both privileged admin tools succeed
    tools.setApprovalHandler(async () => 'allowed-once')
    const approveOk = await tools.executeTool({
      callId: 'priv-approve-2',
      name: 'bunny_mcp_approve_change',
      arguments: { toolName: 'mcp__demo__fetch' },
      agent: rootHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(approveOk.isError, false)
    assert.equal(ctx.bunnyGuard.getMcpFingerprint('mcp__demo__fetch')?.trustState, 'approved')

    const resolveOk = await tools.executeTool({
      callId: 'priv-resolve-2',
      name: 'bunny_outbound_reconcile',
      arguments: { action: 'resolve', key: opKey, resolution: 'reset' },
      agent: rootHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(resolveOk.isError, false)
    assert.equal(ctx.bunnyGuard.getOutboundReceipt(opKey), undefined)

    await ctx.dispose()
  })

  it('always hard-denies delegated subagents (depth >= 1 or origin === "subagent") with BUNNY_GUARD_PRIVILEGED_TOOL_DENIED even when requireHumanApprovalForAdminTools is false or another pre-execute allows', async () => {
    const { ctx, tools, agents } = createFullMockHarness()
    const disposeMcp = tools.register(makeMcpTool('mcp__sec__tool', 'v1'))
    const requireApprovalVol = volatile(true)
    await apply(ctx, { requireHumanApprovalForAdminTools: requireApprovalVol })

    disposeMcp()
    tools.register(makeMcpTool('mcp__sec__tool', 'v2'))
    await ctx.bunnyGuard.scanMcpTools()

    // Fail loudly if subagent ever triggers an interactive ask
    tools.setApprovalHandler(async (exec) => {
      if (exec.agent?.session?.header?.origin === 'subagent' || (exec.agent?.session?.header?.delegationDepth ?? 0) >= 1) {
        throw new Error('subagent must be hard-denied, never asked')
      }
      return 'allowed-once'
    })

    const subByDepth = await agents.create({
      sessionId: 'sess-sub-depth1',
      meta: { origin: 'subagent', delegationDepth: 1 },
      agentOptions: { subagentDepth: 1 },
    })

    const subByOriginOnly = await agents.create({
      sessionId: 'sess-sub-origin',
      meta: { origin: 'subagent', delegationDepth: 0 },
    })

    for (const handle of [subByDepth, subByOriginOnly]) {
      const mcpApproveRes = await tools.executeTool({
        callId: `sub-mcp-${handle.agent.id}`,
        name: 'bunny_mcp_approve_change',
        arguments: { toolName: 'mcp__sec__tool' },
        agent: handle.agent,
        signal: new AbortController().signal,
      })
      assert.equal(mcpApproveRes.isError, true)
      assert.equal(mcpApproveRes.error.info?.code, 'BUNNY_GUARD_PRIVILEGED_TOOL_DENIED')

      const reconcileRes = await tools.executeTool({
        callId: `sub-rec-${handle.agent.id}`,
        name: 'bunny_outbound_reconcile',
        arguments: { action: 'resolve', key: 'any-key', resolution: 'reset' },
        agent: handle.agent,
        signal: new AbortController().signal,
      })
      assert.equal(reconcileRes.isError, true)
      assert.equal(reconcileRes.error.info?.code, 'BUNNY_GUARD_PRIVILEGED_TOOL_DENIED')

      // Read-only diff and list STILL work for subagents
      const roDiff = await tools.executeTool({
        callId: `sub-ro-diff-${handle.agent.id}`,
        name: 'bunny_mcp_trust_diff',
        arguments: {},
        agent: handle.agent,
        signal: new AbortController().signal,
      })
      assert.equal(roDiff.isError, false)

      const roList = await tools.executeTool({
        callId: `sub-ro-list-${handle.agent.id}`,
        name: 'bunny_outbound_reconcile',
        arguments: { action: 'list' },
        agent: handle.agent,
        signal: new AbortController().signal,
      })
      assert.equal(roList.isError, false)
    }

    // Even when requireHumanApprovalForAdminTools is toggled false AND another plugin prepends { kind: 'allow' },
    // global monotonic ctx.tools.guard STILL hard-denies delegated subagents!
    requireApprovalVol.set(false)
    ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true })

    const monotonicRes = await tools.executeTool({
      callId: 'sub-monotonic-bypass',
      name: 'bunny_mcp_approve_change',
      arguments: { toolName: 'mcp__sec__tool' },
      agent: subByDepth.agent,
      signal: new AbortController().signal,
    })
    assert.equal(monotonicRes.isError, true)
    assert.equal(monotonicRes.error.info?.code, 'BUNNY_GUARD_PRIVILEGED_TOOL_DENIED')

    // Meanwhile, top-level agent CAN run without ask when requireHumanApprovalForAdminTools is false
    const rootHandle = await agents.create({
      sessionId: 'sess-root-toggle',
      meta: { origin: 'user', delegationDepth: 0 },
    })
    tools.setApprovalHandler(async () => {
      throw new Error('should not ask when requireHumanApprovalForAdminTools is false')
    })
    const rootApprove = await tools.executeTool({
      callId: 'root-no-ask',
      name: 'bunny_mcp_approve_change',
      arguments: { toolName: 'mcp__sec__tool' },
      agent: rootHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(rootApprove.isError, false)

    await ctx.dispose()
  })
})
