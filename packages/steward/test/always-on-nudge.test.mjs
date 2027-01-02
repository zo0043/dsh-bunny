import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createFullMockHarness,
  volatile,
} from '@dsh-bunny/test-utils'
import { apply as applyState } from '@dsh-bunny/state'
import {
  apply,
  NUDGE_SOURCE_KIND,
} from '../dist/index.js'

test('Always-On turn-stopping nudges unfinished required planSteps via agent.steer before verifier, enforces cap, and resets on idle', async () => {
  const harness = createFullMockHarness()
  await applyState(harness.ctx)

  // Register a downstream listener (simulating @dsh-bunny/verifier) BEFORE steward
  // to confirm steward's `{ prepend: true }` runs first!
  const executionOrder = []
  harness.ctx.on('agent/turn-stopping', ({ agent }) => {
    executionOrder.push(`verifier(steered=${agent.steeredMessages.length})`)
  })

  const maxAutoNudgesPerTurn = volatile(2)
  const alwaysOn = volatile(true)
  apply(harness.ctx, { alwaysOn, maxAutoNudgesPerTurn })

  const state = harness.ctx.get('bunnyState')
  const steward = harness.ctx.get('bunnySteward')
  const agent = harness.agents.createMockAgent({ id: 'sess-nudge' })
  const controller = new AbortController()

  await state.upsertLedger(agent.session.id, {
    goal: 'Ship steward package',
    planSteps: [
      { id: 's1', title: 'Write types', status: 'done', required: true },
      { id: 's2', title: 'Implement outbox gate', status: 'in_progress', required: true },
      { id: 's3', title: 'Write unit tests', status: 'pending' }, // required defaults to true
      { id: 's4', title: 'Optional polish', status: 'pending', required: false },
    ],
  })

  // Turn-stopping #1 -> nudges with s2 and s3 (NOT s1 or optional s4) BEFORE verifier
  await harness.ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: controller.signal })
  assert.equal(agent.steeredMessages.length, 1)
  assert.deepEqual(executionOrder, ['verifier(steered=1)'])
  const nudge1 = agent.steeredMessages[0]
  assert.equal(nudge1.source.kind, NUDGE_SOURCE_KIND)
  assert.match(nudge1.content[0].text, /s2: Implement outbox gate/)
  assert.match(nudge1.content[0].text, /s3: Write unit tests/)
  assert.doesNotMatch(nudge1.content[0].text, /s1:/)
  assert.doesNotMatch(nudge1.content[0].text, /s4:/)
  assert.deepEqual(steward.getTurnState(agent.session.id), {
    nudgesUsed: 1,
    lastNudgedStepIds: ['s2', 's3'],
  })

  // Turn-stopping #2 after real progress (file mutation) -> second nudge allowed (cap = 2)
  await state.recordMutation(agent.session.id, ['/workspace/src/outbox.ts'])
  await harness.ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: controller.signal })
  assert.equal(agent.steeredMessages.length, 2)
  assert.equal(steward.getTurnState(agent.session.id).nudgesUsed, 2)

  // Turn-stopping #3 after further progress -> cap reached, NO third steer, logs warning
  await state.recordMutation(agent.session.id, ['/workspace/src/outbox.ts'])
  const logsBefore = harness.ctx.logs.length
  await harness.ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: controller.signal })
  assert.equal(agent.steeredMessages.length, 2)
  const capWarns = harness.ctx.logs.slice(logsBefore).filter(l => l.level === 'warn')
  assert.ok(capWarns.length >= 1)

  // Volatile cap increase allows another nudge immediately within the same turn (with progress)
  maxAutoNudgesPerTurn.set(3)
  await state.upsertLedger(agent.session.id, {
    planSteps: [{ id: 's2', title: 'Implement outbox gate', status: 'done', required: true }],
  })
  await harness.ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: controller.signal })
  assert.equal(agent.steeredMessages.length, 3)

  // Transition to 'idle' resets per-agent turn nudge counter
  agent.setStatus('running')
  agent.setStatus('idle')
  assert.deepEqual(steward.getTurnState(agent.session.id), {
    nudgesUsed: 0,
    lastNudgedStepIds: [],
  })

  // Next turn gets a fresh nudge budget
  await harness.ctx.serial('agent/turn-stopping', { agent, turn: 2, signal: controller.signal })
  assert.equal(agent.steeredMessages.length, 4)
  assert.equal(steward.getTurnState(agent.session.id).nudgesUsed, 1)

  // Volatile toggle alwaysOn=false immediately suppresses nudging
  alwaysOn.set(false)
  await state.recordMutation(agent.session.id, ['/workspace/src/more.ts'])
  await harness.ctx.serial('agent/turn-stopping', { agent, turn: 2, signal: controller.signal })
  assert.equal(agent.steeredMessages.length, 4)
})

test('P0-6: wasSteeredInTurn synchronously reports steward nudge to downstream verifier and resets on idle/disposed/completion', async () => {
  const harness = createFullMockHarness()
  await applyState(harness.ctx)

  // Simulate downstream @dsh-bunny/verifier listener registered BEFORE steward
  const verifierObservations = []
  harness.ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    const s = harness.ctx.get('bunnySteward')
    verifierObservations.push({
      turn,
      wasSteered: s.wasSteeredInTurn(agent.session.id, turn),
    })
  })

  apply(harness.ctx, { alwaysOn: true, maxAutoNudgesPerTurn: 3 })

  const state = harness.ctx.get('bunnyState')
  const steward = harness.ctx.get('bunnySteward')
  const agent = harness.agents.createMockAgent({ id: 'sess-p0-6-steer' })
  const controller = new AbortController()

  assert.equal(steward.wasSteeredInTurn(agent.session.id, 1), false)

  await state.upsertLedger(agent.session.id, {
    goal: 'Finish feature',
    planSteps: [{ id: 's1', title: 'Implement', status: 'in_progress', required: true }],
  })

  // Step 1 stops with unfinished plan -> steward steers synchronously, verifier sees true!
  await harness.ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: controller.signal })
  assert.equal(agent.steeredMessages.length, 1)
  assert.equal(steward.wasSteeredInTurn(agent.session.id, 1), true)
  assert.equal(steward.wasSteeredInTurn(agent.session.id, 2), false)
  assert.equal(steward.wasSteeredInTurn('other-session', 1), false)
  assert.deepEqual(verifierObservations, [{ turn: 1, wasSteered: true }])

  // Agent finishes all steps in the SAME turn 1 -> steward does NOT steer -> verifier sees false and runs!
  await state.upsertLedger(agent.session.id, {
    planSteps: [{ id: 's1', title: 'Implement', status: 'done', required: true }],
  })
  await harness.ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: controller.signal })
  assert.equal(agent.steeredMessages.length, 1)
  assert.equal(steward.wasSteeredInTurn(agent.session.id, 1), false)
  assert.deepEqual(verifierObservations, [
    { turn: 1, wasSteered: true },
    { turn: 1, wasSteered: false },
  ])

  // Trigger another nudge on turn 2, then verify 'idle' resets wasSteeredInTurn
  await state.upsertLedger(agent.session.id, {
    planSteps: [{ id: 's2', title: 'Verify', status: 'pending', required: true }],
  })
  await harness.ctx.serial('agent/turn-stopping', { agent, turn: 2, signal: controller.signal })
  assert.equal(steward.wasSteeredInTurn(agent.session.id, 2), true)

  agent.setStatus('running')
  agent.setStatus('idle')
  assert.equal(steward.wasSteeredInTurn(agent.session.id, 2), false)

  // Trigger another nudge on turn 3, then verify 'agent/disposed' resets it too
  await harness.ctx.serial('agent/turn-stopping', { agent, turn: 3, signal: controller.signal })
  assert.equal(steward.wasSteeredInTurn(agent.session.id, 3), true)
  harness.ctx.emit('agent/disposed', { agent })
  assert.equal(steward.wasSteeredInTurn(agent.session.id, 3), false)
})

test('P1-5: zero-progress nudge circuit breaker stops after 1st fruitless nudge while continuing when progress occurs', async () => {
  const harness = createFullMockHarness()
  await applyState(harness.ctx)
  apply(harness.ctx, { alwaysOn: true, maxAutoNudgesPerTurn: 5 })

  const state = harness.ctx.get('bunnyState')
  const steward = harness.ctx.get('bunnySteward')
  const controller = new AbortController()

  // Part A: Zero progress -> stops immediately on 2nd turn-stopping in same turn
  const stuckAgent = harness.agents.createMockAgent({ id: 'sess-p1-5-stuck' })
  await state.upsertLedger(stuckAgent.session.id, {
    goal: 'Fix flaky test',
    planSteps: [
      { id: 's1', title: 'Reproduce failure', status: 'in_progress', required: true },
      { id: 's2', title: 'Apply fix', status: 'pending', required: true },
    ],
  })

  // 1st turn-stopping -> nudges once and snapshots fingerprint
  await harness.ctx.serial('agent/turn-stopping', { agent: stuckAgent, turn: 1, signal: controller.signal })
  assert.equal(stuckAgent.steeredMessages.length, 1)
  assert.equal(steward.getTurnState(stuckAgent.session.id).nudgesUsed, 1)
  assert.equal(steward.wasSteeredInTurn(stuckAgent.session.id, 1), true)

  // 2nd turn-stopping in SAME turn with ZERO progress (no planSteps change, no mutationRevision change)
  const logsBefore = harness.ctx.logs.length
  await harness.ctx.serial('agent/turn-stopping', { agent: stuckAgent, turn: 1, signal: controller.signal })
  assert.equal(stuckAgent.steeredMessages.length, 1, 'circuit breaker must stop nudging after 1st fruitless nudge')
  assert.equal(steward.getTurnState(stuckAgent.session.id).nudgesUsed, 1)
  assert.equal(steward.wasSteeredInTurn(stuckAgent.session.id, 1), false)
  const breakerWarns = harness.ctx.logs.slice(logsBefore).filter(
    l => l.level === 'warn' && /zero-progress circuit breaker/i.test(String(l.message)),
  )
  assert.ok(breakerWarns.length >= 1, 'expected warning log from zero-progress circuit breaker')

  // Part B: Progress via mutationRevision OR planStep status allows subsequent nudges
  const progressAgent = harness.agents.createMockAgent({ id: 'sess-p1-5-progress' })
  await state.upsertLedger(progressAgent.session.id, {
    goal: 'Build feature',
    planSteps: [
      { id: 'p1', title: 'Write code', status: 'in_progress', required: true },
      { id: 'p2', title: 'Run tests', status: 'pending', required: true },
    ],
  })

  // Nudge #1
  await harness.ctx.serial('agent/turn-stopping', { agent: progressAgent, turn: 1, signal: controller.signal })
  assert.equal(progressAgent.steeredMessages.length, 1)

  // Progress via file mutation -> Nudge #2 allowed
  await state.recordMutation(progressAgent.session.id, ['/workspace/src/feature.ts'])
  await harness.ctx.serial('agent/turn-stopping', { agent: progressAgent, turn: 1, signal: controller.signal })
  assert.equal(progressAgent.steeredMessages.length, 2)

  // Progress via planStep status change -> Nudge #3 allowed
  await state.upsertLedger(progressAgent.session.id, {
    planSteps: [{ id: 'p1', title: 'Write code', status: 'done', required: true }],
  })
  await harness.ctx.serial('agent/turn-stopping', { agent: progressAgent, turn: 1, signal: controller.signal })
  assert.equal(progressAgent.steeredMessages.length, 3)

  // Now stall -> Nudge #4 tripped by circuit breaker
  await harness.ctx.serial('agent/turn-stopping', { agent: progressAgent, turn: 1, signal: controller.signal })
  assert.equal(progressAgent.steeredMessages.length, 3)
})

test('Always-On turn-stopping skips when blockers recorded, all required steps done, subagent, or signal aborted', async () => {
  const harness = createFullMockHarness()
  await applyState(harness.ctx)
  apply(harness.ctx)

  const state = harness.ctx.get('bunnyState')
  const controller = new AbortController()

  // 1. Blocker opt-out
  const blockedAgent = harness.agents.createMockAgent({ id: 'sess-blocked' })
  await state.upsertLedger(blockedAgent.session.id, {
    goal: 'Deploy release',
    planSteps: [{ id: 'p1', title: 'Push release', status: 'pending', required: true }],
    blockers: ['Missing NPM_TOKEN credential'],
  })
  await harness.ctx.serial('agent/turn-stopping', { agent: blockedAgent, turn: 1, signal: controller.signal })
  assert.equal(blockedAgent.steeredMessages.length, 0)

  // 2. All required steps done (only optional pending or blocked step remains)
  const doneAgent = harness.agents.createMockAgent({ id: 'sess-done' })
  await state.upsertLedger(doneAgent.session.id, {
    goal: 'Complete task',
    planSteps: [
      { id: 'p1', title: 'Core fix', status: 'done', required: true },
      { id: 'p2', title: 'Blocked external step', status: 'blocked', required: true },
      { id: 'p3', title: 'Nice to have', status: 'pending', required: false },
    ],
  })
  await harness.ctx.serial('agent/turn-stopping', { agent: doneAgent, turn: 1, signal: controller.signal })
  assert.equal(doneAgent.steeredMessages.length, 0)

  // 3. Delegated subagent is skipped even with unfinished required steps
  const subagent = harness.agents.createMockAgent({
    id: 'sess-subagent-nudge',
    header: { origin: 'subagent', delegationDepth: 1, parentSession: 'sess-root' },
  })
  await state.upsertLedger(subagent.session.id, {
    goal: 'Child task',
    planSteps: [{ id: 'c1', title: 'Unfinished child step', status: 'pending', required: true }],
  })
  await harness.ctx.serial('agent/turn-stopping', { agent: subagent, turn: 1, signal: controller.signal })
  assert.equal(subagent.steeredMessages.length, 0)

  // 4. Aborted signal is skipped
  const abortController = new AbortController()
  abortController.abort()
  const abortedAgent = harness.agents.createMockAgent({ id: 'sess-aborted' })
  await state.upsertLedger(abortedAgent.session.id, {
    goal: 'Aborted run',
    planSteps: [{ id: 'a1', title: 'Still pending', status: 'pending', required: true }],
  })
  await harness.ctx.serial('agent/turn-stopping', { agent: abortedAgent, turn: 1, signal: abortController.signal })
  assert.equal(abortedAgent.steeredMessages.length, 0)
})

test('P1: getLedger error safety and lastSteeredTurnBySession recorded only after await agent.steer succeeds', async () => {
  const harness = createFullMockHarness()
  await applyState(harness.ctx)
  apply(harness.ctx, { alwaysOn: true, maxAutoNudgesPerTurn: 3 })

  const state = harness.ctx.get('bunnyState')
  const steward = harness.ctx.get('bunnySteward')
  const controller = new AbortController()

  // 1. Failing agent.steer() must NOT mark wasSteeredInTurn as true
  const failingAgent = harness.agents.createMockAgent({ id: 'sess-steer-fail' })
  await state.upsertLedger(failingAgent.session.id, {
    goal: 'Steer fail test',
    planSteps: [{ id: 's1', title: 'Step 1', status: 'pending', required: true }],
  })
  failingAgent.steer = async () => {
    throw new Error('steer transport failed')
  }
  await harness.ctx.serial('agent/turn-stopping', { agent: failingAgent, turn: 1, signal: controller.signal })
  assert.equal(steward.wasSteeredInTurn(failingAgent.session.id, 1), false)

  // 2. Async agent.steer() sets wasSteeredInTurn after resolving
  const asyncAgent = harness.agents.createMockAgent({ id: 'sess-steer-async' })
  await state.upsertLedger(asyncAgent.session.id, {
    goal: 'Async steer test',
    planSteps: [{ id: 's1', title: 'Step 1', status: 'pending', required: true }],
  })
  let resolved = false
  asyncAgent.steer = async () => {
    await Promise.resolve()
    resolved = true
  }
  await harness.ctx.serial('agent/turn-stopping', { agent: asyncAgent, turn: 2, signal: controller.signal })
  assert.equal(resolved, true)
  assert.equal(steward.wasSteeredInTurn(asyncAgent.session.id, 2), true)

  // 3. Throwing bunnyState.getLedger() degrades safely without throwing
  const origGetLedger = state.getLedger
  state.getLedger = () => {
    throw new Error('ledger store unavailable')
  }
  const safeAgent = harness.agents.createMockAgent({ id: 'sess-ledger-throw' })
  await harness.ctx.serial('agent/turn-stopping', { agent: safeAgent, turn: 1, signal: controller.signal })
  assert.equal(safeAgent.steeredMessages.length, 0)
  assert.equal(steward.isStrictLocked(safeAgent.session.id), false)
  state.getLedger = origGetLedger
})
