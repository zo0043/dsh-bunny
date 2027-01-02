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

test('P0-6: bunnySteward.wasSteeredInTurn(sessionId, turn) === true skips verification even when agent.inbox is undefined, and idle cleanup works without agent.inbox', async () => {
  const harness = await setupHarness({ mode: 'always', maxSilentReworks: 1 })
  let stewardSteered = true
  const observedCalls = []
  harness.ctx.provide('bunnySteward', {
    wasSteeredInTurn(sessionId, turn) {
      observedCalls.push({ sessionId, turn })
      return stewardSteered
    },
  })

  const rawAgent = harness.agents.createMockAgent({ header: { id: 'sess-p0-6' } })
  // Simulate real DSH ReactLoopAgent where `inbox` is private / inaccessible at runtime
  const agentWithoutInbox = {
    id: rawAgent.id,
    session: rawAgent.session,
    options: rawAgent.options,
    steer: (msg) => rawAgent.steer(msg),
    inbox: undefined,
  }

  harness.agents.setMessageHandler((agent) => {
    if (agent.id === rawAgent.id) return undefined
    return JSON.stringify({
      passed: false,
      aspects: { completeness: false, correctness: true, safety: true },
      findings: [{ severity: 'blocker', issue: 'Missing step', requiredFix: 'Complete step' }],
    })
  })

  // Steward already steered turn 1 -> verifier MUST skip without touching agent.inbox
  await harness.ctx.serial('agent/turn-stopping', {
    agent: agentWithoutInbox,
    turn: 1,
    signal: new AbortController().signal,
  })
  assert.deepEqual(observedCalls, [{ sessionId: 'sess-p0-6', turn: 1 }])
  assert.equal(harness.agents.createdHandles.length, 0)
  assert.equal(rawAgent.steeredMessages.length, 0)

  // Steward did NOT steer turn 2 -> verifier runs and steers on blocker finding
  stewardSteered = false
  await harness.ctx.serial('agent/turn-stopping', {
    agent: agentWithoutInbox,
    turn: 2,
    signal: new AbortController().signal,
  })
  assert.equal(harness.agents.createdHandles.length, 1)
  assert.equal(rawAgent.steeredMessages.length, 1)
  assert.equal(harness.ctx.bunnyVerifier.getReworkCount('sess-p0-6'), 1)

  // agent/status 'idle' preserves reworkBySession when agent.inbox is undefined;
  // session/disposed (or turn change) cleans it up cleanly.
  harness.ctx.emit('agent/status', { agent: agentWithoutInbox, status: 'idle' })
  assert.equal(harness.ctx.bunnyVerifier.getReworkCount('sess-p0-6'), 1)

  harness.ctx.emit('session/disposed', { id: 'sess-p0-6' })
  assert.equal(harness.ctx.bunnyVerifier.getReworkCount('sess-p0-6'), 0)

  await harness.ctx.dispose()
})

test('P0-3: setVerificationStatus receives captured mutationRevision so concurrent mutations cannot be falsely marked verified', async () => {
  const harness = await setupHarness({ mode: 'always' })
  const mainAgent = harness.agents.createMockAgent({ header: { id: 'sess-p0-3' } })

  // Perform 2 mutations -> mutationRevision becomes 2
  await harness.ctx.bunnyState.recordMutation('sess-p0-3', ['src/a.ts'])
  await harness.ctx.bunnyState.recordMutation('sess-p0-3', ['src/b.ts'])
  assert.equal(harness.ctx.bunnyState.getLedger('sess-p0-3')?.mutationRevision, 2)

  // Spy on setVerificationStatus calls while preserving real state behavior
  const statusCalls = []
  const origSetStatus = harness.ctx.bunnyState.setVerificationStatus.bind(harness.ctx.bunnyState)
  harness.ctx.bunnyState.setVerificationStatus = async (sessionId, status, details, verifiedRevision) => {
    statusCalls.push({ sessionId, status, details, verifiedRevision })
    return origSetStatus(sessionId, status, details, verifiedRevision)
  }

  let simulateConcurrentMutation = false
  harness.agents.setMessageHandler(async (agent) => {
    if (agent.id === mainAgent.id) return undefined
    if (simulateConcurrentMutation) {
      // Concurrent mutation occurs AFTER verification started!
      await harness.ctx.bunnyState.recordMutation('sess-p0-3', ['src/c.ts'])
    }
    return JSON.stringify({
      passed: true,
      aspects: { completeness: true, correctness: true, safety: true },
      findings: [],
    })
  })

  // Case 1: No concurrent mutation -> verifiedAtRevision matches mutationRevision (2)
  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })
  assert.equal(statusCalls.length, 1)
  assert.equal(statusCalls[0].status, 'passed')
  assert.equal(statusCalls[0].verifiedRevision, 2)
  assert.equal(harness.ctx.bunnyState.getLedger('sess-p0-3')?.verifiedAtRevision, 2)
  assert.equal(harness.ctx.bunnyState.isVerificationCurrent('sess-p0-3'), true)

  // Case 2: Concurrent mutation during verification (2 -> 3) -> stamps revision 2, NOT 3!
  simulateConcurrentMutation = true
  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 2,
    signal: new AbortController().signal,
  })
  assert.equal(statusCalls.length, 2)
  assert.equal(statusCalls[1].status, 'passed')
  assert.equal(statusCalls[1].verifiedRevision, 2)
  const ledgerAfterConcurrent = harness.ctx.bunnyState.getLedger('sess-p0-3')
  assert.equal(ledgerAfterConcurrent?.mutationRevision, 3)
  assert.equal(ledgerAfterConcurrent?.verifiedAtRevision, 2)
  assert.equal(harness.ctx.bunnyState.isVerificationCurrent('sess-p0-3'), false)

  await harness.ctx.dispose()
})

test('P1-4: blindToAssistantProse defaults to true (omits lastAssistantReply, includes initial user prompt) and retains reply when false', async () => {
  const blindToAssistantProse = volatile(true)
  const harness = await setupHarness({
    mode: 'always',
    blindToAssistantProse,
  })

  const mainAgent = harness.agents.createMockAgent({ header: { id: 'sess-blind' } })
  mainAgent.session.append(
    'user/message',
    createUserMessage('Implement deterministic retry backoff in src/retry.ts', { kind: 'user' }),
  )
  mainAgent.session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'CONFIDENT SELF-ASSERTION: Everything is 100% flawless!' }],
    },
  })

  const observedPrompts = []
  harness.agents.setMessageHandler((agent, message) => {
    if (agent.id === mainAgent.id) return undefined
    observedPrompts.push(message.content[0].text)
    return JSON.stringify({
      passed: true,
      aspects: { completeness: true, correctness: true, safety: true },
      findings: [],
    })
  })

  // Blind mode (default): omits assistant prose, includes original user prompt
  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })
  assert.equal(observedPrompts.length, 1)
  assert.match(observedPrompts[0], /Original User Request \(Ground Truth\)/)
  assert.match(observedPrompts[0], /Implement deterministic retry backoff in src\/retry\.ts/)
  assert.doesNotMatch(observedPrompts[0], /CONFIDENT SELF-ASSERTION/)
  assert.doesNotMatch(observedPrompts[0], /Main Agent Proposed Final Response/)

  // Opt-out (blindToAssistantProse: false): retains lastAssistantReply
  blindToAssistantProse.set(false)
  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 2,
    signal: new AbortController().signal,
  })
  assert.equal(observedPrompts.length, 2)
  assert.match(observedPrompts[1], /Main Agent Proposed Final Response/)
  assert.match(observedPrompts[1], /CONFIDENT SELF-ASSERTION: Everything is 100% flawless!/)

  await harness.ctx.dispose()
})

test('P1-4: nit-only findings pass with notes without silent rework under blocker threshold, while blocker findings and failed safety aspect trigger rework', async () => {
  const reworkOnSeverity = volatile('blocker')
  const harness = await setupHarness({
    mode: 'always',
    maxSilentReworks: 2,
    reworkOnSeverity,
  })

  const mainAgent = harness.agents.createMockAgent({ header: { id: 'sess-severity' } })
  let nextVerdictJson = ''

  harness.agents.setMessageHandler((agent) => {
    if (agent.id === mainAgent.id) return undefined
    return nextVerdictJson
  })

  // 1. Nit-only findings with passed=false and all aspects=true -> NO rework, passed with notes!
  nextVerdictJson = JSON.stringify({
    passed: false,
    aspects: { completeness: true, correctness: true, safety: true },
    findings: [
      {
        severity: 'nit',
        file: 'src/util.ts',
        line: 8,
        issue: 'Prefer const over let for unchanged variable',
        requiredFix: 'Use const',
      },
    ],
  })
  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })
  assert.equal(mainAgent.steeredMessages.length, 0, 'Nit-only findings must not trigger silent rework')
  const nitLedger = harness.ctx.bunnyState.getLedger('sess-severity')
  assert.equal(nitLedger?.verificationStatus, 'passed')
  assert.match(nitLedger?.verificationDetails ?? '', /Prefer const over let/)

  // 2. Warning finding under 'blocker' -> NO rework; under 'warning' -> DOES trigger rework!
  nextVerdictJson = JSON.stringify({
    passed: false,
    aspects: { completeness: true, correctness: true, safety: true },
    findings: [
      {
        severity: 'warning',
        file: 'src/util.ts',
        issue: 'Unhandled NaN input edge case',
        requiredFix: 'Guard against NaN',
      },
    ],
  })
  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 2,
    signal: new AbortController().signal,
  })
  assert.equal(mainAgent.steeredMessages.length, 0, 'Warning must not trigger rework when reworkOnSeverity=blocker')
  assert.equal(harness.ctx.bunnyState.getLedger('sess-severity')?.verificationStatus, 'passed')

  reworkOnSeverity.set('warning')
  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 3,
    signal: new AbortController().signal,
  })
  assert.equal(mainAgent.steeredMessages.length, 1, 'Warning must trigger rework when reworkOnSeverity=warning')
  assert.equal(harness.ctx.bunnyState.getLedger('sess-severity')?.verificationStatus, 'failed')

  // 3. Blocker finding under 'blocker' -> triggers silent rework even if model mistakenly emitted passed=true!
  reworkOnSeverity.set('blocker')
  nextVerdictJson = JSON.stringify({
    passed: true,
    aspects: { completeness: true, correctness: true, safety: true },
    findings: [
      {
        severity: 'blocker',
        file: 'src/db.ts',
        line: 42,
        issue: 'Unescaped SQL interpolation',
        requiredFix: 'Use bound parameters',
      },
    ],
  })
  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 4,
    signal: new AbortController().signal,
  })
  assert.equal(mainAgent.steeredMessages.length, 2, 'Blocker finding must trigger silent rework')
  assert.match(mainAgent.steeredMessages[1].content[0].text, /Unescaped SQL interpolation/)
  assert.equal(harness.ctx.bunnyState.getLedger('sess-severity')?.verificationStatus, 'failed')

  // 4. aspects.safety=false with passed=true -> fail-closed forces passed=false and triggers silent rework!
  nextVerdictJson = JSON.stringify({
    passed: true,
    aspects: { completeness: true, correctness: true, safety: false },
    findings: [],
  })
  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 5,
    signal: new AbortController().signal,
  })
  assert.equal(mainAgent.steeredMessages.length, 3, 'Failed safety aspect must force fail-closed rework')
  assert.match(mainAgent.steeredMessages[2].content[0].text, /Failed aspects: safety/)
  assert.equal(harness.ctx.bunnyState.getLedger('sess-severity')?.verificationStatus, 'failed')

  await harness.ctx.dispose()
})

test('P1 change tracking: shell calls trigger verification when workspaceChanges is absent, and recordExternalMutation marks Lead session dirty', async () => {
  // 1. Without workspaceChanges service: bash tool call triggers verification in on-workspace-changes mode
  const harness = await setupHarness({ mode: 'on-workspace-changes' })
  const origGet = harness.ctx.get.bind(harness.ctx)
  harness.ctx.get = name => (name === 'workspaceChanges' ? undefined : origGet(name))

  const leadAgent = harness.agents.createMockAgent({ header: { id: 'sess-shell-nows' } })

  let verifierCalls = 0
  harness.agents.setMessageHandler((agent) => {
    if (agent.id === leadAgent.id) return undefined
    verifierCalls += 1
    return JSON.stringify({ passed: true, aspects: { completeness: true, correctness: true, safety: true }, findings: [] })
  })

  await harness.tools.executeTool({
    callId: 'b1',
    name: 'bash',
    arguments: { command: 'echo hi > out.txt' },
    agent: leadAgent,
    signal: new AbortController().signal,
  })

  await harness.ctx.serial('agent/turn-stopping', {
    agent: leadAgent,
    turn: 1,
    signal: new AbortController().signal,
  })
  assert.equal(verifierCalls, 1, 'bash call without workspaceChanges must trigger verification')

  // Reset via idle, then test recordExternalMutation onto Lead session
  harness.ctx.emit('agent/status', { agent: leadAgent, status: 'idle' })
  harness.ctx.bunnyVerifier.recordExternalMutation('sess-shell-nows', ['src/child-output.ts'])

  await harness.ctx.serial('agent/turn-stopping', {
    agent: leadAgent,
    turn: 2,
    signal: new AbortController().signal,
  })
  assert.equal(verifierCalls, 2, 'recordExternalMutation must trigger verification on Lead session')

  await harness.ctx.dispose()
})

test('P2 error handling & runner: verifyAgentTurn with updateLedger=true records failed on throw, and waitForAgentIdle guards pre-start idle', async () => {
  const harness = await setupHarness({ mode: 'manual' })
  const mainAgent = harness.agents.createMockAgent({ header: { id: 'sess-p2-err' } })

  // 1. Throw during Step-2 ephemeral agent creation -> updateLedger=true must record 'failed'
  const origCreate = harness.agents.create.bind(harness.agents)
  harness.agents.create = async () => {
    throw new Error('ephemeral creation boom')
  }

  await assert.rejects(
    () => harness.ctx.bunnyVerifier.verifyAgentTurn(mainAgent, 1, undefined, { updateLedger: true }),
    /ephemeral creation boom/,
  )
  const ledger = harness.ctx.bunnyState.getLedger('sess-p2-err')
  assert.equal(ledger?.verificationStatus, 'failed')
  assert.match(ledger?.verificationDetails ?? '', /ephemeral creation boom/)

  // 2. waitForAgentIdle guards against pre-start immediate idle resolution on followup()
  harness.agents.create = async (opts) => {
    const handle = await origCreate(opts)
    const child = handle.agent
    // Remove prompt() so runEphemeralVerifier uses followup() + waitForAgentIdle()
    delete child.prompt
    let preStartIdle = true
    let resolveRun
    const runDone = new Promise((resolve) => {
      resolveRun = resolve
    })
    child.whenIdle = () => (preStartIdle ? Promise.resolve() : runDone)
    child.followup = () => {
      // Agent transitions to running on next microtask, then completes after 10ms
      queueMicrotask(() => {
        preStartIdle = false
        setTimeout(() => {
          child.session.append('assistant/message', {
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: JSON.stringify({ passed: true, aspects: { completeness: true, correctness: true, safety: true }, findings: [] }) }],
            },
          })
          resolveRun()
        }, 10)
      })
    }
    return handle
  }

  const verdict = await harness.ctx.bunnyVerifier.verifyAgentTurn(mainAgent, 2, undefined, { updateLedger: true })
  assert.equal(verdict.passed, true)
  assert.equal(harness.ctx.bunnyState.getLedger('sess-p2-err')?.verificationStatus, 'passed')

  await harness.ctx.dispose()
})
