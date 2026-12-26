import assert from 'node:assert/strict'
import test from 'node:test'
import * as statePlugin from '@dsh-bunny/state'
import { createFullMockHarness } from '@dsh-bunny/test-utils'
import * as verifierPlugin from '../dist/index.js'

async function mountPlugins(verifierConfig = {}) {
  const harness = createFullMockHarness()
  await statePlugin.apply(harness.ctx, {})
  verifierPlugin.apply(harness.ctx, verifierConfig)
  return harness
}

test('Step 1 deterministic checkCommands failure triggers silent agent.steer WITHOUT invoking LLM verifier', async () => {
  const harness = await mountPlugins({
    mode: 'always',
    checkCommands: ['node -e "console.error(\'lint failed on line 42\'); process.exit(2)"'],
    checkTimeoutMs: 5_000,
  })

  const mainAgent = harness.agents.createMockAgent({
    header: { id: 'sess-det-fail', cwd: process.cwd() },
  })

  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })

  // Zero ephemeral LLM verifier agents created!
  assert.equal(harness.agents.createdHandles.length, 0)

  // Silent rework steer was sent with deterministic failure details
  assert.equal(mainAgent.steeredMessages.length, 1)
  const steerText = mainAgent.steeredMessages[0].content[0].text
  assert.match(steerText, /Silent Rework 1\/2/)
  assert.match(steerText, /lint failed on line 42/)
  assert.equal(mainAgent.steeredMessages[0].source.kind, 'bunny-verifier')

  // Work Ledger updated to failed
  const ledger = harness.ctx.bunnyState.getLedger('sess-det-fail')
  assert.equal(ledger?.verificationStatus, 'failed')
  assert.match(ledger?.verificationDetails ?? '', /deterministic/i)

  await harness.ctx.dispose()
})

test('Step 1 passing checkCommands proceeds to Step 2 LLM verifier', async () => {
  const harness = await mountPlugins({
    mode: 'always',
    checkCommands: ['node -e "process.exit(0)"'],
    checkTimeoutMs: 5_000,
  })

  const mainAgent = harness.agents.createMockAgent({
    header: { id: 'sess-det-pass', cwd: process.cwd() },
  })

  harness.agents.setMessageHandler((agent) => {
    if (agent.id === mainAgent.id) return undefined
    return JSON.stringify({ passed: true, issues: [], requiredFixes: [] })
  })

  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })

  // Step 2 ephemeral verifier ran after Step 1 passed
  assert.equal(harness.agents.createdHandles.length, 1)
  assert.equal(mainAgent.steeredMessages.length, 0)
  assert.equal(harness.ctx.bunnyState.getLedger('sess-det-pass')?.verificationStatus, 'passed')

  await harness.ctx.dispose()
})

test('Step 1 checkCommands timeout fails deterministically without calling LLM verifier', async () => {
  const outcome = await verifierPlugin.runDeterministicChecks(
    ['node -e "setTimeout(() => {}, 10000)"'],
    { cwd: process.cwd(), timeoutMs: 150 },
  )

  assert.equal(outcome.passed, false)
  assert.equal(outcome.results.length, 1)
  assert.equal(outcome.results[0].timedOut, true)
  assert.equal(outcome.failureVerdict?.passed, false)
  assert.equal(outcome.failureVerdict?.source, 'deterministic')
  assert.match(outcome.failureVerdict?.issues[0] ?? '', /timed out/i)
})

test('Step 1 checkCommands respects AbortSignal cancellation cleanly', async () => {
  const ac = new AbortController()
  setTimeout(() => ac.abort(new Error('user cancelled')), 80)

  await assert.rejects(
    () => verifierPlugin.runDeterministicChecks(
      ['node -e "setTimeout(() => {}, 10000)"'],
      { cwd: process.cwd(), timeoutMs: 5_000, signal: ac.signal },
    ),
    (err) => err instanceof Error && /cancel|abort/i.test(err.message + err.name),
  )
})
