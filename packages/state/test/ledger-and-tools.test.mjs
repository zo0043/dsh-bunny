import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createFullMockHarness,
  createMockContext,
  createInMemoryDomainFacility,
  createMockLlm,
  createMockSessions,
  createMockSystemPrompt,
  createMockTokenMeter,
  volatile,
} from '@dsh-bunny/test-utils'
import {
  apply,
  Config,
  DEFAULT_CONFIG,
  inject,
  name,
  readConfig,
  WORK_LEDGER_DOMAIN_NAME,
} from '../dist/index.js'

test('plugin exports metadata, volatile Schemastery Config, and readConfig unwrapping', () => {
  assert.equal(name, 'bunny-state')
  assert.deepEqual([...inject], ['storageDomain', 'sessions', 'systemPrompt', 'tokenMeter', 'llm'])

  // Schemastery Config parses {} into per-field Volatile handles with RFC defaults
  const parsed = Config({})
  assert.equal(typeof parsed.enabled.get, 'function')
  assert.equal(parsed.enabled.get(), true)
  assert.equal(parsed.softCompactRatio.get(), 0.6)
  assert.equal(parsed.softCooldownSteps.get(), 3)
  assert.equal(parsed.autoCaptureEvidence.get(), true)
  assert.equal(parsed.maxLedgerContextChars.get(), 4000)
  assert.equal(parsed.softSummarizeIfPruneInsufficient.get(), false)

  // readConfig unwraps Schemastery volatile handles, test-utils volatile handles, plain objects, and undefined
  assert.deepEqual(readConfig(parsed), DEFAULT_CONFIG)
  assert.deepEqual(readConfig(undefined), DEFAULT_CONFIG)
  assert.deepEqual(
    readConfig({
      enabled: false,
      softCompactRatio: 0.55,
      softCooldownSteps: 5,
      autoCaptureEvidence: false,
      maxLedgerContextChars: 1200,
      softSummarizeIfPruneInsufficient: true,
    }),
    {
      enabled: false,
      softCompactRatio: 0.55,
      softCooldownSteps: 5,
      autoCaptureEvidence: false,
      maxLedgerContextChars: 1200,
      softSummarizeIfPruneInsufficient: true,
    },
  )

  const ratioHandle = volatile(0.5)
  const rootHandle = volatile({ enabled: true, softCooldownSteps: 4 })
  assert.equal(readConfig({ softCompactRatio: ratioHandle }).softCompactRatio, 0.5)
  ratioHandle.set(0.72)
  assert.equal(readConfig({ softCompactRatio: ratioHandle }).softCompactRatio, 0.72)
  assert.equal(readConfig(rootHandle).softCooldownSteps, 4)
})

test('Work Ledger CRUD, merging, verification status, persistence across restart, and backup-and-skip', async () => {
  const harness = createFullMockHarness()

  // Seed one valid ledger and one corrupted ledger before plugin startup
  harness.storageDomain.seed(WORK_LEDGER_DOMAIN_NAME, {
    tables: {
      ledgers: {
        'sess-seeded': {
          goal: 'Pre-existing goal',
          planSteps: [{ id: 'p1', title: 'Initial step', status: 'in_progress', required: true }],
          completed: ['Bootstrapped repo'],
          blockers: ['Waiting on review'],
          evidencePaths: ['/workspace/README.md'],
          verificationStatus: 'unverified',
          notes: 'Seeded note',
          updatedAt: 1000,
        },
        'sess-corrupt': {
          goal: 12345, // invalid type -> should be backed up and skipped
          updatedAt: 'not-a-number',
        },
      },
    },
  })

  await apply(harness.ctx, {})

  const state = harness.ctx.get('bunnyState')
  assert.ok(state, 'bunnyState service should be provided on ctx')
  assert.equal(harness.ctx.bunnyState, state)

  // Corrupted record was backed up and skipped without blocking open()
  assert.equal(harness.storageDomain.backedUpRecords.length, 1)
  assert.equal(harness.storageDomain.backedUpRecords[0].key, 'sess-corrupt')
  assert.equal(state.getLedger('sess-corrupt'), undefined)

  // Valid seeded record loaded cleanly
  const seeded = state.getLedger('sess-seeded')
  assert.equal(seeded?.goal, 'Pre-existing goal')
  assert.equal(seeded?.planSteps.length, 1)
  assert.equal(seeded?.planSteps[0].required, true)

  // Upsert merges planSteps by id, appends deduplicated completed & evidencePaths, replaces blockers
  const updated = await state.upsertLedger('sess-seeded', {
    planSteps: [
      { id: 'p1', title: 'Initial step', status: 'done' },
      { id: 'p2', title: 'Write tests', status: 'in_progress', required: true },
    ],
    completed: ['Bootstrapped repo', 'Implemented core module'],
    blockers: [],
    evidencePaths: ['/workspace/README.md', '/workspace/src/index.ts'],
    notes: 'Updated notes',
  })

  assert.equal(updated.planSteps.length, 2)
  assert.equal(updated.planSteps[0].status, 'done')
  assert.equal(updated.planSteps[0].required, true, 'existing required flag preserved on partial step merge')
  assert.equal(updated.planSteps[1].id, 'p2')
  assert.deepEqual(updated.completed, ['Bootstrapped repo', 'Implemented core module'])
  assert.deepEqual(updated.blockers, [])
  assert.deepEqual(updated.evidencePaths, ['/workspace/README.md', '/workspace/src/index.ts'])
  assert.equal(updated.notes, 'Updated notes')

  // recordEvidence deduplicates and ignores empty strings
  await state.recordEvidence('sess-seeded', '/workspace/src/index.ts')
  await state.recordEvidence('sess-seeded', '   ')
  const afterEvidence = await state.recordEvidence('sess-seeded', '/workspace/test/state.test.mjs')
  assert.deepEqual(afterEvidence.evidencePaths, [
    '/workspace/README.md',
    '/workspace/src/index.ts',
    '/workspace/test/state.test.mjs',
  ])

  // setVerificationStatus updates status and optional details
  const afterVerify = await state.setVerificationStatus('sess-seeded', 'passed', 'All 12 tests green')
  assert.equal(afterVerify.verificationStatus, 'passed')
  assert.equal(afterVerify.verificationDetails, 'All 12 tests green')

  // Dispose plugin cleanly (closes domain) and reopen on a new context sharing the same storage facility
  await harness.ctx.dispose()
  assert.equal(state.getLedger('sess-seeded'), undefined)

  const ctx2 = createMockContext({
    services: {
      storageDomain: harness.storageDomain,
      sessions: createMockSessions(),
      systemPrompt: createMockSystemPrompt(),
      tokenMeter: createMockTokenMeter(),
      llm: createMockLlm(),
    },
  })
  await apply(ctx2, {})
  const reopened = ctx2.bunnyState.getLedger('sess-seeded')
  assert.equal(reopened?.goal, 'Pre-existing goal')
  assert.equal(reopened?.verificationStatus, 'passed')
  assert.equal(reopened?.verificationDetails, 'All 12 tests green')
  assert.deepEqual(reopened?.evidencePaths, [
    '/workspace/README.md',
    '/workspace/src/index.ts',
    '/workspace/test/state.test.mjs',
  ])

  await ctx2.dispose()
})

test('bunny_ledger_update and bunny_ledger_read tools work through full DSH tool execution pipeline', async () => {
  const harness = createFullMockHarness()

  // Also test optional settings service integration
  const configuredCalls = []
  harness.ctx.provide('settings', {
    configure(presentation, owner) {
      configuredCalls.push({ presentation, owner })
      return () => {}
    },
  })

  await apply(harness.ctx, {})
  assert.equal(configuredCalls.length, 1)
  assert.deepEqual(configuredCalls[0].presentation, { auto: true })

  assert.ok(harness.tools.get('bunny_ledger_update'))
  assert.ok(harness.tools.get('bunny_ledger_read'))

  const agent = harness.agents.createMockAgent({ id: 'sess-tools' })
  const signal = new AbortController().signal

  // 1. Read before any ledger exists
  const emptyRead = await harness.tools.executeTool({
    callId: 'c1',
    name: 'bunny_ledger_read',
    arguments: {},
    agent,
    signal,
  })
  assert.equal(emptyRead.isError, false)
  assert.equal(emptyRead.value.exists, false)
  assert.equal(emptyRead.value.ledger, null)
  assert.equal(emptyRead.value.sessionId, 'sess-tools')

  // 2. Update ledger via tool
  const updateRes = await harness.tools.executeTool({
    callId: 'c2',
    name: 'bunny_ledger_update',
    arguments: {
      goal: 'Ship @dsh-bunny/state',
      planSteps: [
        { id: 's1', title: 'Implement Work Ledger', status: 'done', required: true },
        { id: 's2', title: 'Implement 0.6E soft compaction', status: 'in_progress', required: true },
      ],
      completed: ['Work Ledger domain'],
      blockers: ['Need unit tests'],
      evidencePaths: ['packages/state/src/index.ts'],
      notes: 'Keep {{literal}} braces safe',
    },
    agent,
    signal,
  })
  assert.equal(updateRes.isError, false)
  assert.equal(updateRes.value.sessionId, 'sess-tools')
  assert.equal(updateRes.value.ledger.goal, 'Ship @dsh-bunny/state')
  assert.equal(updateRes.value.ledger.planSteps.length, 2)
  assert.match(updateRes.content[0].text, /Ship @dsh-bunny\/state/)

  // 3. Read back via tool
  const readRes = await harness.tools.executeTool({
    callId: 'c3',
    name: 'bunny_ledger_read',
    arguments: {},
    agent,
    signal,
  })
  assert.equal(readRes.isError, false)
  assert.equal(readRes.value.exists, true)
  assert.equal(readRes.value.ledger.goal, 'Ship @dsh-bunny/state')
  assert.deepEqual(readRes.value.ledger.blockers, ['Need unit tests'])
  assert.match(readRes.content[0].text, /Implement 0\.6E soft compaction/)

  // 4. Calling without an active agent fails with TOOL_CONTEXT_UNAVAILABLE
  const noAgentRes = await harness.tools.executeTool({
    callId: 'c4',
    name: 'bunny_ledger_read',
    arguments: {},
    signal,
  })
  assert.equal(noAgentRes.isError, true)
  assert.equal(noAgentRes.error.info?.code, 'TOOL_CONTEXT_UNAVAILABLE')

  // 5. Context disposal unregisters tools
  await harness.ctx.dispose()
  assert.equal(harness.tools.get('bunny_ledger_update'), undefined)
  assert.equal(harness.tools.get('bunny_ledger_read'), undefined)
})
