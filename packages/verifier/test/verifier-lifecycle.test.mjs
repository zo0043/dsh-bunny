import assert from 'node:assert/strict'
import test from 'node:test'
import * as statePlugin from '@dsh-bunny/state'
import {
  createFullMockHarness,
  createMockAgents,
  createMockContext,
  createMockSessions,
  createMockSystemPrompt,
  createMockTokenMeter,
  createMockLlm,
  createMockToolsService,
  createInMemoryDomainFacility,
  createUserMessage,
  volatile,
} from '@dsh-bunny/test-utils'
import * as verifierPlugin from '../dist/index.js'

function dummyTool(name) {
  return {
    name,
    description: `Mock tool ${name}`,
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    async execute() {
      return { ok: true, tool: name }
    },
  }
}

async function setupHarness(verifierConfig = {}, opts = {}) {
  const harness = createFullMockHarness()
  if (opts.registerStandardTools !== false) {
    for (const toolName of ['read', 'grep', 'glob', 'ls', 'write', 'edit', 'bash', 'subagent', 'subagent_fork']) {
      harness.tools.register(dummyTool(toolName))
    }
  }
  await statePlugin.apply(harness.ctx, {})
  verifierPlugin.apply(harness.ctx, verifierConfig)
  return harness
}

test('pure Q&A turn (no workspace changes) is skipped cleanly in on-workspace-changes mode', async () => {
  const harness = await setupHarness({ mode: 'on-workspace-changes' })
  const mainAgent = harness.agents.createMockAgent({ header: { id: 'sess-qa' } })

  // Execute only a read-only tool
  await harness.tools.executeTool({
    callId: 'call-read-1',
    name: 'read',
    arguments: { path: 'README.md' },
    agent: mainAgent,
    signal: new AbortController().signal,
  })

  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })

  assert.equal(harness.agents.createdHandles.length, 0)
  assert.equal(mainAgent.steeredMessages.length, 0)
  assert.equal(harness.ctx.bunnyState.getLedger('sess-qa'), undefined)

  await harness.ctx.dispose()
})

test('ephemeral read-only verifier enforces tools.restrict, disposes always, prevents recursion, steers on failure, and passes on rework', async () => {
  const harness = await setupHarness({
    mode: 'on-workspace-changes',
    readOnlyTools: ['read', 'grep', 'glob', 'ls', 'subagent', 'bunny_verify_now'],
    verifierProvider: 'deepseek',
    verifierModel: 'deepseek-reasoner',
    maxSilentReworks: 2,
  })

  const mainAgent = harness.agents.createMockAgent({
    header: { id: 'sess-rework', cwd: '/workspace/app' },
  })
  await harness.ctx.bunnyState.upsertLedger('sess-rework', {
    goal: 'Implement calculator add() function',
    planSteps: [{ id: 's1', title: 'Write add()', status: 'done', required: true }],
  })

  // Record a workspace change via tools/result + workspaceChanges summary/diff
  await harness.tools.executeTool({
    callId: 'call-write-1',
    name: 'write',
    arguments: { path: 'src/calc.ts', content: 'export const add = (a, b) => a - b' },
    agent: mainAgent,
    signal: new AbortController().signal,
  })
  const wcEvent = mainAgent.session.append('workspace/changes', { turn: 1 })
  harness.workspaceChanges.setSummary('sess-rework', wcEvent.seq, {
    turn: 1,
    cwd: '/workspace/app',
    files: [{ path: 'src/calc.ts', display: 'src/calc.ts', added: 1, deleted: 0 }],
    total: 1,
    added: 1,
    deleted: 0,
  })
  harness.workspaceChanges.setDiff('sess-rework', wcEvent.seq, 0, {
    kind: 'text',
    path: 'src/calc.ts',
    display: 'src/calc.ts',
    before: false,
    after: true,
    coarse: false,
    hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+export const add = (a, b) => a - b'] }],
  })

  let verifierCalls = 0
  const observedVerifierPrompts = []
  const observedVerifierRestrictions = []
  const observedVerifierOptions = []
  let writeToolDeniedOnVerifier = false
  let subagentToolDeniedOnVerifier = false
  let readToolAllowedOnVerifier = false

  harness.agents.setMessageHandler(async (agent, message) => {
    if (agent.id === mainAgent.id) return undefined
    verifierCalls += 1
    observedVerifierPrompts.push(message.content[0].text)
    observedVerifierRestrictions.push(harness.tools.getRestrictions(agent))
    observedVerifierOptions.push({ ...agent.options })

    // Verify tool restrictions & guards on the isolated Verifier agent!
    const writeRes = await harness.tools.executeTool({
      callId: `v-write-${verifierCalls}`,
      name: 'write',
      arguments: { path: 'evil.txt' },
      agent,
      signal: new AbortController().signal,
    })
    writeToolDeniedOnVerifier = writeRes.isError

    const subRes = await harness.tools.executeTool({
      callId: `v-sub-${verifierCalls}`,
      name: 'subagent',
      arguments: {},
      agent,
      signal: new AbortController().signal,
    })
    subagentToolDeniedOnVerifier = subRes.isError

    const readRes = await harness.tools.executeTool({
      callId: `v-read-${verifierCalls}`,
      name: 'read',
      arguments: {},
      agent,
      signal: new AbortController().signal,
    })
    readToolAllowedOnVerifier = !readRes.isError

    // Simulate the verifier's own turn-stopping firing: MUST NOT recurse!
    await harness.ctx.serial('agent/turn-stopping', {
      agent,
      turn: 1,
      signal: new AbortController().signal,
    })

    if (verifierCalls === 1) {
      return JSON.stringify({
        passed: false,
        issues: ['add() subtracts instead of adding'],
        requiredFixes: ['Change a - b to a + b in src/calc.ts'],
      })
    }
    return JSON.stringify({ passed: true, issues: [], requiredFixes: [] })
  })

  // Track dispose() calls on created handles
  let disposedCount = 0
  const origCreate = harness.agents.create.bind(harness.agents)
  harness.agents.create = async (opts) => {
    const handle = await origCreate(opts)
    const origDispose = handle.dispose.bind(handle)
    handle.dispose = async () => {
      disposedCount += 1
      await origDispose()
    }
    return handle
  }

  // First turn-stopping: fails verification and silently steers mainAgent
  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })

  assert.equal(verifierCalls, 1, 'Verifier must not recursively verify its own turn-stopping')
  assert.equal(disposedCount, 1, 'Ephemeral verifier handle must be disposed')
  assert.equal(writeToolDeniedOnVerifier, true, 'Write tool must be blocked on verifier')
  assert.equal(subagentToolDeniedOnVerifier, true, 'Delegation tool must be stripped & blocked on verifier')
  assert.equal(readToolAllowedOnVerifier, true, 'Read tool must be allowed on verifier')

  // Restriction allowlist contains only read-only tools (delegation stripped)
  assert.deepEqual(observedVerifierRestrictions[0], [{ allow: ['read', 'grep', 'glob', 'ls'] }])
  assert.equal(observedVerifierOptions[0].provider, 'deepseek')
  assert.equal(observedVerifierOptions[0].model, 'deepseek-reasoner')

  // Prompt included Work Ledger + diff snippet
  assert.match(observedVerifierPrompts[0], /Implement calculator add\(\) function/)
  assert.match(observedVerifierPrompts[0], /\+export const add = \(a, b\) => a - b/)

  // Main agent received silent rework steer and ledger recorded 'failed'
  assert.equal(mainAgent.steeredMessages.length, 1)
  assert.match(mainAgent.steeredMessages[0].content[0].text, /add\(\) subtracts instead of adding/)
  assert.equal(harness.ctx.bunnyState.getLedger('sess-rework')?.verificationStatus, 'failed')
  assert.equal(harness.ctx.bunnyVerifier.getReworkCount('sess-rework'), 1)

  // Second turn-stopping (same turn, after rework): verifier now passes!
  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })

  assert.equal(verifierCalls, 2)
  assert.equal(disposedCount, 2)
  // No additional steer on pass
  assert.equal(mainAgent.steeredMessages.length, 1)
  assert.equal(harness.ctx.bunnyState.getLedger('sess-rework')?.verificationStatus, 'passed')

  // Active verifier sessions cleaned up after disposal
  for (const h of harness.agents.createdHandles) {
    assert.equal(harness.ctx.bunnyVerifier.isVerifierSession(h.agent.session.id), false)
  }

  await harness.ctx.dispose()
})

test('ephemeral verifier works under strictAllowCheck when optional readOnlyTools (e.g. ls) are not registered', async () => {
  const ctx = createMockContext()
  const storageDomain = createInMemoryDomainFacility(ctx)
  const tools = createMockToolsService(ctx, { strictAllowCheck: true })
  const systemPrompt = createMockSystemPrompt(ctx)
  const tokenMeter = createMockTokenMeter()
  const llm = createMockLlm()
  const sessions = createMockSessions(ctx)
  const agents = createMockAgents(ctx, sessions)

  ctx.provide('storageDomain', storageDomain)
  ctx.provide('tools', tools)
  ctx.provide('systemPrompt', systemPrompt)
  ctx.provide('tokenMeter', tokenMeter)
  ctx.provide('llm', llm)
  ctx.provide('sessions', sessions)
  ctx.provide('agents', agents)

  // Only register `read` and `write` (NOT `ls`, `grep`, `glob`)
  tools.register(dummyTool('read'))
  tools.register(dummyTool('write'))

  await statePlugin.apply(ctx, {})
  verifierPlugin.apply(ctx, { mode: 'always', readOnlyTools: ['read', 'grep', 'glob', 'ls'] })

  const mainAgent = agents.createMockAgent({ header: { id: 'sess-strict' } })
  let observedRestrictions
  agents.setMessageHandler((agent) => {
    if (agent.id === mainAgent.id) return undefined
    observedRestrictions = tools.getRestrictions(agent)
    return JSON.stringify({ passed: true, issues: [], requiredFixes: [] })
  })

  await ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })

  assert.deepEqual(observedRestrictions, [{ allow: ['read'] }])
  assert.equal(ctx.bunnyState.getLedger('sess-strict')?.verificationStatus, 'passed')

  await ctx.dispose()
})

test('maxSilentReworks cap stops steering once exhausted and resets when agent/status transitions to idle', async () => {
  const harness = await setupHarness({
    mode: 'on-workspace-changes',
    maxSilentReworks: 2,
  })

  const mainAgent = harness.agents.createMockAgent({ header: { id: 'sess-cap' } })
  mainAgent.setStatus('running')

  // Simulate file edit in turn 1
  await harness.tools.executeTool({
    callId: 'c1',
    name: 'edit',
    arguments: { file_path: 'src/index.ts' },
    agent: mainAgent,
    signal: new AbortController().signal,
  })

  harness.agents.setMessageHandler((agent) => {
    if (agent.id === mainAgent.id) return undefined
    return JSON.stringify({
      passed: false,
      issues: ['Still broken'],
      requiredFixes: ['Fix it properly'],
    })
  })

  // Rework 1/2 -> steers
  await harness.ctx.serial('agent/turn-stopping', { agent: mainAgent, turn: 1, signal: new AbortController().signal })
  assert.equal(mainAgent.steeredMessages.length, 1)
  assert.equal(harness.ctx.bunnyVerifier.getReworkCount('sess-cap'), 1)

  // Rework 2/2 -> steers
  await harness.ctx.serial('agent/turn-stopping', { agent: mainAgent, turn: 1, signal: new AbortController().signal })
  assert.equal(mainAgent.steeredMessages.length, 2)
  assert.equal(harness.ctx.bunnyVerifier.getReworkCount('sess-cap'), 2)

  // Attempt 3 -> cap reached! Must NOT steer again; settles with failed status
  await harness.ctx.serial('agent/turn-stopping', { agent: mainAgent, turn: 1, signal: new AbortController().signal })
  assert.equal(mainAgent.steeredMessages.length, 2, 'Must stop steering once maxSilentReworks is reached')
  assert.equal(harness.ctx.bunnyState.getLedger('sess-cap')?.verificationStatus, 'failed')

  // Transition to idle resets rework counter AND per-turn change tracker
  mainAgent.setStatus('running')
  mainAgent.setStatus('idle')
  assert.equal(harness.ctx.bunnyVerifier.getReworkCount('sess-cap'), 0)

  // Next turn with NO changes should now be skipped cleanly
  const handlesBefore = harness.agents.createdHandles.length
  await harness.ctx.serial('agent/turn-stopping', { agent: mainAgent, turn: 2, signal: new AbortController().signal })
  assert.equal(harness.agents.createdHandles.length, handlesBefore)

  // Next turn WITH a new deliverable gets a fresh rework budget
  mainAgent.session.append('deliverables/presented', {
    turn: 3,
    callId: 'p1',
    files: [{ path: 'report.md' }],
  })
  await harness.ctx.serial('agent/turn-stopping', { agent: mainAgent, turn: 3, signal: new AbortController().signal })
  assert.equal(mainAgent.steeredMessages.length, 3)
  assert.equal(harness.ctx.bunnyVerifier.getReworkCount('sess-cap'), 1)

  await harness.ctx.dispose()
})

test('subagent-caller isolation dispatches with delivery: caller and restricts child tools', async () => {
  const harness = await setupHarness({
    mode: 'always',
    isolation: 'subagent-caller',
    readOnlyTools: ['read', 'grep'],
  })

  const mainAgent = harness.agents.createMockAgent({
    header: { id: 'sess-sub-mode', cwd: '/workspace/proj' },
  })

  let childToolsRestricted = false
  let childWriteBlocked = false
  harness.subagents.setRunner(async (_spec, childAgent) => {
    const restrictions = harness.tools.getRestrictions(childAgent)
    childToolsRestricted = restrictions.some(r => Array.isArray(r.allow) && r.allow.includes('read') && !r.allow.includes('write'))
    const writeAttempt = await harness.tools.executeTool({
      callId: 'sub-write-1',
      name: 'write',
      arguments: { path: 'bad.ts' },
      agent: childAgent,
      signal: new AbortController().signal,
    })
    childWriteBlocked = writeAttempt.isError
    return {
      output: [{ type: 'text', text: JSON.stringify({ passed: true, issues: [], requiredFixes: [] }) }],
      stopReason: 'completed',
    }
  })

  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })

  assert.equal(harness.subagents.activations.length, 1)
  const activation = harness.subagents.activations[0]
  assert.equal(activation.spec.provider, 'spawn')
  assert.equal(activation.spec.delivery, 'caller')
  assert.equal(activation.spec.maxDepth, 1)
  assert.equal(childToolsRestricted, true)
  assert.equal(childWriteBlocked, true)
  assert.equal(mainAgent.steeredMessages.length, 0)
  assert.equal(harness.ctx.bunnyState.getLedger('sess-sub-mode')?.verificationStatus, 'passed')

  // Subagent's own turn-stopping must never trigger verification
  const activationsBefore = harness.subagents.activations.length
  await harness.ctx.serial('agent/turn-stopping', {
    agent: activation.childAgent,
    turn: 1,
    signal: new AbortController().signal,
  })
  assert.equal(harness.subagents.activations.length, activationsBefore)

  await harness.ctx.dispose()
})

test('subagent-caller falls back cleanly to ephemeral-agent when subagents service is unavailable', async () => {
  const ctx = createMockContext()
  const storageDomain = createInMemoryDomainFacility(ctx)
  const tools = createMockToolsService(ctx)
  const systemPrompt = createMockSystemPrompt(ctx)
  const tokenMeter = createMockTokenMeter()
  const llm = createMockLlm()
  const sessions = createMockSessions(ctx)
  const agents = createMockAgents(ctx, sessions)

  ctx.provide('storageDomain', storageDomain)
  ctx.provide('tools', tools)
  ctx.provide('systemPrompt', systemPrompt)
  ctx.provide('tokenMeter', tokenMeter)
  ctx.provide('llm', llm)
  ctx.provide('sessions', sessions)
  ctx.provide('agents', agents)

  await statePlugin.apply(ctx, {})
  verifierPlugin.apply(ctx, { mode: 'always', isolation: 'subagent-caller' })

  const mainAgent = agents.createMockAgent({ header: { id: 'sess-fallback' } })
  agents.setMessageHandler((agent) => {
    if (agent.id === mainAgent.id) return undefined
    return JSON.stringify({ passed: true, issues: [], requiredFixes: [] })
  })

  await ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })

  assert.equal(agents.createdHandles.length, 1)
  assert.equal(ctx.bunnyState.getLedger('sess-fallback')?.verificationStatus, 'passed')

  await ctx.dispose()
})

test('malformed verifier JSON fails closed and triggers silent rework steer', async () => {
  const harness = await setupHarness({ mode: 'always', maxSilentReworks: 1 })
  const mainAgent = harness.agents.createMockAgent({ header: { id: 'sess-malformed' } })

  harness.agents.setMessageHandler((agent) => {
    if (agent.id === mainAgent.id) return undefined
    return 'Sure, everything seems okay I guess (no JSON returned!)'
  })

  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })

  assert.equal(mainAgent.steeredMessages.length, 1)
  assert.match(mainAgent.steeredMessages[0].content[0].text, /invalid verdict format/i)
  assert.equal(harness.ctx.bunnyState.getLedger('sess-malformed')?.verificationStatus, 'failed')

  await harness.ctx.dispose()
})

test('volatile live config updates (enabled, mode, maxSilentReworks) take effect immediately', async () => {
  const enabled = volatile(false)
  const mode = volatile('on-workspace-changes')
  const maxSilentReworks = volatile(0)

  const harness = await setupHarness({ enabled, mode, maxSilentReworks })
  const mainAgent = harness.agents.createMockAgent({ header: { id: 'sess-volatile' } })

  harness.agents.setMessageHandler((agent) => {
    if (agent.id === mainAgent.id) return undefined
    return JSON.stringify({ passed: false, issues: ['Needs work'], requiredFixes: ['Fix'] })
  })

  // Disabled -> skipped
  await harness.ctx.serial('agent/turn-stopping', { agent: mainAgent, turn: 1, signal: new AbortController().signal })
  assert.equal(harness.agents.createdHandles.length, 0)

  // Enable + switch to 'always' -> runs verifier, but maxSilentReworks=0 means no steer
  enabled.set(true)
  mode.set('always')
  await harness.ctx.serial('agent/turn-stopping', { agent: mainAgent, turn: 1, signal: new AbortController().signal })
  assert.equal(harness.agents.createdHandles.length, 1)
  assert.equal(mainAgent.steeredMessages.length, 0)

  // Raise maxSilentReworks to 1 live -> now steers!
  maxSilentReworks.set(1)
  await harness.ctx.serial('agent/turn-stopping', { agent: mainAgent, turn: 1, signal: new AbortController().signal })
  assert.equal(harness.agents.createdHandles.length, 2)
  assert.equal(mainAgent.steeredMessages.length, 1)

  // Switch to 'manual' live -> automatic turn-stopping skipped
  mode.set('manual')
  await harness.ctx.serial('agent/turn-stopping', { agent: mainAgent, turn: 2, signal: new AbortController().signal })
  assert.equal(harness.agents.createdHandles.length, 2)

  // Manual tool `bunny_verify_now` still works in manual mode!
  const toolRes = await harness.tools.executeTool({
    callId: 'manual-verify-1',
    name: 'bunny_verify_now',
    arguments: { turn: 2 },
    agent: mainAgent,
    signal: new AbortController().signal,
  })
  assert.equal(toolRes.isError, false)
  assert.equal(toolRes.value.passed, false)
  assert.equal(harness.agents.createdHandles.length, 3)

  await harness.ctx.dispose()
})

test('skips verification in turn-stopping if another listener (e.g. Steward) already steered nextStep', async () => {
  const harness = await setupHarness({ mode: 'always' })
  const mainAgent = harness.agents.createMockAgent({ header: { id: 'sess-steward-first' } })

  // Simulate Steward steering earlier in turn-stopping
  mainAgent.inbox.append('next-step', createUserMessage('Finish remaining plan step', { kind: 'bunny-steward' }))

  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })

  assert.equal(harness.agents.createdHandles.length, 0)
  assert.equal(mainAgent.steeredMessages.length, 0)

  await harness.ctx.dispose()
})

test('ephemeral verifier handle.dispose() is called even when agent execution throws', async () => {
  const harness = await setupHarness({ mode: 'always', maxSilentReworks: 0 })
  const mainAgent = harness.agents.createMockAgent({ header: { id: 'sess-err-dispose' } })

  let disposed = false
  const origCreate = harness.agents.create.bind(harness.agents)
  harness.agents.create = async (opts) => {
    const handle = await origCreate(opts)
    handle.agent.whenIdle = () => Promise.reject(new Error('LLM transport crashed'))
    const origDispose = handle.dispose.bind(handle)
    handle.dispose = async () => {
      disposed = true
      await origDispose()
    }
    return handle
  }

  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })

  assert.equal(disposed, true, 'handle.dispose() must run in finally even on error')
  assert.equal(harness.ctx.bunnyState.getLedger('sess-err-dispose')?.verificationStatus, 'failed')

  await harness.ctx.dispose()
})
