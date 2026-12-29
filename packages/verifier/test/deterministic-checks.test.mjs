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

test('Step 1 passing checkCommands proceeds to Step 2 LLM verifier and passes through check summary evidence', async () => {
  const harness = await mountPlugins({
    mode: 'always',
    checkCommands: [
      'node -e "process.exit(0)"',
      'node -e "console.log(\'typecheck ok\')"',
    ],
    checkTimeoutMs: 5_000,
  })

  const mainAgent = harness.agents.createMockAgent({
    header: { id: 'sess-det-pass', cwd: process.cwd() },
  })

  let observedPrompt = ''
  harness.agents.setMessageHandler((agent, message) => {
    if (agent.id === mainAgent.id) return undefined
    observedPrompt = message.content[0].text
    return JSON.stringify({
      passed: true,
      aspects: { completeness: true, correctness: true, safety: true },
      findings: [],
    })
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

  // Step-1 passed check summary (command + exit 0 + duration) is included in Step-2 prompt
  assert.match(observedPrompt, /## Step-1 Deterministic Checks \(All Passed\)/)
  assert.match(observedPrompt, /node -e "process\.exit\(0\)"` \(exit 0, \d+ms\)/)
  assert.match(observedPrompt, /typecheck ok.*exit 0, \d+ms/)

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

test('Step 1 runChecksInParallel: true executes commands concurrently and aggregates failures cleanly', async () => {
  // 3 commands each sleeping 200ms: sequential would take >= 600ms, parallel completes well under 500ms.
  const commands = [
    'node -e "setTimeout(() => console.log(\'c1\'), 200)"',
    'node -e "setTimeout(() => console.log(\'c2\'), 200)"',
    'node -e "setTimeout(() => console.log(\'c3\'), 200)"',
  ]

  const start = Date.now()
  const outcome = await verifierPlugin.runDeterministicChecks(commands, {
    cwd: process.cwd(),
    timeoutMs: 5_000,
    parallel: true,
  })
  const elapsed = Date.now() - start

  assert.equal(outcome.passed, true)
  assert.equal(outcome.results.length, 3)
  assert.ok(elapsed < 520, `Expected parallel checks to complete concurrently (<520ms), took ${elapsed}ms`)

  // Parallel failure aggregation reports all failing commands
  const failOutcome = await verifierPlugin.runDeterministicChecks(
    [
      'node -e "console.error(\'err-one\'); process.exit(1)"',
      'node -e "process.exit(0)"',
      'node -e "console.error(\'err-three\'); process.exit(3)"',
    ],
    { cwd: process.cwd(), timeoutMs: 5_000, parallel: true },
  )
  assert.equal(failOutcome.passed, false)
  assert.equal(failOutcome.results.length, 3)
  assert.equal(failOutcome.failureVerdict?.issues.length, 2)
  assert.match(failOutcome.failureVerdict?.issues[0] ?? '', /err-one/)
  assert.match(failOutcome.failureVerdict?.issues[1] ?? '', /err-three/)
})

test('Step 1 runChecksInParallel config option flows through turn-stopping and passes all results to Step-2 prompt', async () => {
  const harness = await mountPlugins({
    mode: 'always',
    runChecksInParallel: true,
    checkCommands: [
      'node -e "setTimeout(() => process.exit(0), 150)"',
      'node -e "setTimeout(() => process.exit(0), 150)"',
      'node -e "setTimeout(() => process.exit(0), 150)"',
    ],
    checkTimeoutMs: 5_000,
  })

  const mainAgent = harness.agents.createMockAgent({
    header: { id: 'sess-par-e2e', cwd: process.cwd() },
  })

  let observedPrompt = ''
  harness.agents.setMessageHandler((agent, message) => {
    if (agent.id === mainAgent.id) return undefined
    observedPrompt = message.content[0].text
    return JSON.stringify({ passed: true, issues: [], requiredFixes: [] })
  })

  const start = Date.now()
  await harness.ctx.serial('agent/turn-stopping', {
    agent: mainAgent,
    turn: 1,
    signal: new AbortController().signal,
  })
  const elapsed = Date.now() - start

  assert.ok(elapsed < 420, `Expected parallel turn-stopping checks (<420ms), took ${elapsed}ms`)
  assert.equal(harness.ctx.bunnyState.getLedger('sess-par-e2e')?.verificationStatus, 'passed')
  assert.match(observedPrompt, /## Step-1 Deterministic Checks \(All Passed\)/)

  await harness.ctx.dispose()
})
