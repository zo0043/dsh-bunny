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

  // Turn-stopping #2 -> second nudge allowed (cap = 2)
  await harness.ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: controller.signal })
  assert.equal(agent.steeredMessages.length, 2)
  assert.equal(steward.getTurnState(agent.session.id).nudgesUsed, 2)

  // Turn-stopping #3 -> cap reached, NO third steer, logs warning
  const logsBefore = harness.ctx.logs.length
  await harness.ctx.serial('agent/turn-stopping', { agent, turn: 1, signal: controller.signal })
  assert.equal(agent.steeredMessages.length, 2)
  const capWarns = harness.ctx.logs.slice(logsBefore).filter(l => l.level === 'warn')
  assert.ok(capWarns.length >= 1)

  // Volatile cap increase allows another nudge immediately within the same turn
  maxAutoNudgesPerTurn.set(3)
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
  await harness.ctx.serial('agent/turn-stopping', { agent, turn: 2, signal: controller.signal })
  assert.equal(agent.steeredMessages.length, 4)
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
