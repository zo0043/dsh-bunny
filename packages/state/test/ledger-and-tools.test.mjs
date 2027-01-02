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
  CONTEXT_ARTIFACTS_DOMAIN_NAME,
  DEFAULT_CONFIG,
  formatWorkLedgerContext,
  inject,
  name,
  readConfig,
  WORK_LEDGER_DOMAIN_NAME,
} from '../dist/index.js'

test('plugin exports metadata, volatile Schemastery Config, and readConfig unwrapping', () => {
  assert.equal(name, 'bunny-state')
  assert.deepEqual([...inject], ['storageDomain', 'sessions', 'systemPrompt', 'tokenMeter', 'llm'])

  // Every field on Config schema must declare `.volatile()` for real DSH `volatileForm(Config)`
  const expectedFields = [
    'enabled',
    'softCompactRatio',
    'softCooldownSteps',
    'autoCaptureEvidence',
    'maxLedgerContextChars',
    'softSummarizeIfPruneInsufficient',
    'minPruneSavingsChars',
    'contextOffloadMaxEntries',
    'personalMemoryEnabled',
    'maxMemoryContextChars',
    'autoConsolidateEpisodes',
    'requireHumanApprovalForMemoryUnquarantine',
    'memoryTtlDays',
    'memoryMaxEntriesPerScope',
    'memoryEmbeddingWeight',
    'memoryConflictStrategy',
  ]
  assert.deepEqual(Object.keys(Config.dict ?? {}), expectedFields)
  for (const field of expectedFields) {
    assert.equal(Config.dict[field].meta.volatile, true, `expected Config.dict.${field}.meta.volatile === true`)
  }

  // Schemastery Config parses {} into per-field Volatile handles with RFC + P1 + v0.2 defaults
  const parsed = Config({})
  assert.equal(typeof parsed.enabled.get, 'function')
  assert.equal(parsed.enabled.get(), true)
  assert.equal(parsed.softCompactRatio.get(), 0.6)
  assert.equal(parsed.softCooldownSteps.get(), 3)
  assert.equal(parsed.autoCaptureEvidence.get(), true)
  assert.equal(parsed.maxLedgerContextChars.get(), 4000)
  assert.equal(parsed.softSummarizeIfPruneInsufficient.get(), false)
  assert.equal(parsed.minPruneSavingsChars.get(), 4000)
  assert.equal(parsed.contextOffloadMaxEntries.get(), 64)
  assert.equal(parsed.personalMemoryEnabled.get(), true)
  assert.equal(parsed.maxMemoryContextChars.get(), 1500)
  assert.equal(parsed.autoConsolidateEpisodes.get(), true)
  assert.equal(parsed.requireHumanApprovalForMemoryUnquarantine.get(), true)
  assert.equal(parsed.memoryTtlDays.get(), 90)
  assert.equal(parsed.memoryMaxEntriesPerScope.get(), 200)
  assert.equal(parsed.memoryEmbeddingWeight.get(), 0.5)
  assert.equal(parsed.memoryConflictStrategy.get(), 'supersede')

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
      minPruneSavingsChars: 2500,
      contextOffloadMaxEntries: 16,
      personalMemoryEnabled: false,
      maxMemoryContextChars: 800,
      autoConsolidateEpisodes: false,
      requireHumanApprovalForMemoryUnquarantine: false,
      memoryTtlDays: 30,
      memoryMaxEntriesPerScope: 50,
      memoryEmbeddingWeight: 0.75,
      memoryConflictStrategy: 'merge',
    }),
    {
      enabled: false,
      softCompactRatio: 0.55,
      softCooldownSteps: 5,
      autoCaptureEvidence: false,
      maxLedgerContextChars: 1200,
      softSummarizeIfPruneInsufficient: true,
      minPruneSavingsChars: 2500,
      contextOffloadMaxEntries: 16,
      personalMemoryEnabled: false,
      maxMemoryContextChars: 800,
      autoConsolidateEpisodes: false,
      requireHumanApprovalForMemoryUnquarantine: false,
      memoryTtlDays: 30,
      memoryMaxEntriesPerScope: 50,
      memoryEmbeddingWeight: 0.75,
      memoryConflictStrategy: 'merge',
    },
  )

  const ratioHandle = volatile(0.5)
  const rootHandle = volatile({ enabled: true, softCooldownSteps: 4, minPruneSavingsChars: 8000 })
  assert.equal(readConfig({ softCompactRatio: ratioHandle }).softCompactRatio, 0.5)
  ratioHandle.set(0.72)
  assert.equal(readConfig({ softCompactRatio: ratioHandle }).softCompactRatio, 0.72)
  assert.equal(readConfig(rootHandle).softCooldownSteps, 4)
  assert.equal(readConfig(rootHandle).minPruneSavingsChars, 8000)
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

  // Valid legacy seeded record (without mutationRevision/verifiedAtRevision) loaded cleanly with backward-compatible defaults
  const seeded = state.getLedger('sess-seeded')
  assert.equal(seeded?.goal, 'Pre-existing goal')
  assert.equal(seeded?.planSteps.length, 1)
  assert.equal(seeded?.planSteps[0].required, true)
  assert.equal(seeded?.mutationRevision, 0)
  assert.equal(seeded?.verifiedAtRevision, -1)
  assert.equal(state.isVerificationCurrent('sess-seeded'), false)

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

  // setVerificationStatus updates status, optional details, and stamps verifiedAtRevision
  const afterVerify = await state.setVerificationStatus('sess-seeded', 'passed', 'All 12 tests green')
  assert.equal(afterVerify.verificationStatus, 'passed')
  assert.equal(afterVerify.verificationDetails, 'All 12 tests green')
  assert.equal(afterVerify.verifiedAtRevision, 0)
  assert.equal(state.isVerificationCurrent('sess-seeded'), true)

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

  // 5. Context disposal unregisters all 9 tools
  await harness.ctx.dispose()
  assert.equal(harness.tools.get('bunny_ledger_update'), undefined)
  assert.equal(harness.tools.get('bunny_ledger_read'), undefined)
  assert.equal(harness.tools.get('bunny_context_offload'), undefined)
  assert.equal(harness.tools.get('bunny_context_recall'), undefined)
  assert.equal(harness.tools.get('bunny_memory_remember'), undefined)
  assert.equal(harness.tools.get('bunny_memory_recall'), undefined)
  assert.equal(harness.tools.get('bunny_memory_forget'), undefined)
  assert.equal(harness.tools.get('bunny_memory_approve_quarantined'), undefined)
  assert.equal(harness.tools.get('bunny_memory_prune'), undefined)
})

test('P1-3: NOOA bunny_context_offload & bunny_context_recall support sliced recall, FIFO eviction, isolation, prompt index, and restart persistence', async () => {
  const harness = createFullMockHarness()
  const maxEntries = volatile(3)

  // Seed one corrupt artifact record to verify backup-and-skip on bunny_context_artifacts
  harness.storageDomain.seed(CONTEXT_ARTIFACTS_DOMAIN_NAME, {
    tables: {
      artifacts: {
        'art_corrupt': {
          artifactId: '', // invalid min(1)
          sessionId: 42,
        },
      },
    },
  })

  await apply(harness.ctx, { contextOffloadMaxEntries: maxEntries })

  assert.ok(harness.tools.get('bunny_context_offload'))
  assert.ok(harness.tools.get('bunny_context_recall'))
  assert.equal(harness.storageDomain.backedUpRecords.length, 1)
  assert.equal(harness.storageDomain.backedUpRecords[0].domain, CONTEXT_ARTIFACTS_DOMAIN_NAME)

  const agentA = harness.agents.createMockAgent({ id: 'sess-offload-a' })
  const agentB = harness.agents.createMockAgent({ id: 'sess-offload-b' })
  const signal = new AbortController().signal
  const state = harness.ctx.bunnyState

  // 1. Offload bulky log content via tool
  const bigLog = 'HEADER:' + '0123456789'.repeat(100) + ':😀TAIL'
  const off1 = await harness.tools.executeTool({
    callId: 'o1',
    name: 'bunny_context_offload',
    arguments: {
      title: 'CI build log',
      summary: 'Build failed in tests/foo.spec.ts line 42',
      content: bigLog,
      tags: ['ci', 'logs', 'ci'],
    },
    agent: agentA,
    signal,
  })
  assert.equal(off1.isError, false)
  assert.ok(off1.value.artifactId.startsWith('art_'))
  assert.equal(off1.value.title, 'CI build log')
  assert.equal(off1.value.summary, 'Build failed in tests/foo.spec.ts line 42')
  assert.equal(off1.value.charsStored, bigLog.length)
  assert.deepEqual(off1.value.tags, ['ci', 'logs'])
  assert.doesNotMatch(off1.content[0].text, /01234567890123456789/, 'offload render must stay compact')

  // Prompt context includes compact Offloaded Artifacts index (ID + title only)
  const promptCtx = state.formatLedgerContext(agentA.session.id)
  assert.match(promptCtx, /Offloaded Artifacts/)
  assert.match(promptCtx, new RegExp(`${off1.value.artifactId}: CI build log`))
  assert.doesNotMatch(promptCtx, /0123456789/)

  // 2. Full recall via tool
  const recFull = await harness.tools.executeTool({
    callId: 'r1',
    name: 'bunny_context_recall',
    arguments: { artifactId: off1.value.artifactId },
    agent: agentA,
    signal,
  })
  assert.equal(recFull.isError, false)
  assert.equal(recFull.value.found, true)
  assert.equal(recFull.value.content, bigLog)
  assert.equal(recFull.value.offset, 0)
  assert.equal(recFull.value.returnedChars, bigLog.length)
  assert.equal(recFull.value.totalChars, bigLog.length)
  assert.equal(recFull.value.hasMore, false)

  // 3. Sliced recall (offset + limit) with surrogate-pair safety near emoji 😀
  const recSlice1 = await harness.tools.executeTool({
    callId: 'r2',
    name: 'bunny_context_recall',
    arguments: { artifactId: off1.value.artifactId, offset: 0, limit: 17 },
    agent: agentA,
    signal,
  })
  assert.equal(recSlice1.isError, false)
  assert.equal(recSlice1.value.content, 'HEADER:0123456789')
  assert.equal(recSlice1.value.returnedChars, 17)
  assert.equal(recSlice1.value.hasMore, true)

  // Slice ending right in the middle of the surrogate pair for 😀 (at index bigLog.indexOf('😀') + 1)
  const emojiIdx = bigLog.indexOf('😀')
  const recSurrogate = await harness.tools.executeTool({
    callId: 'r3',
    name: 'bunny_context_recall',
    arguments: { artifactId: off1.value.artifactId, offset: emojiIdx - 1, limit: 2 },
    agent: agentA,
    signal,
  })
  assert.equal(recSurrogate.isError, false)
  assert.equal(recSurrogate.value.content, ':', 'must not split surrogate pair')
  assert.equal(recSurrogate.value.hasMore, true)

  const recTail = await harness.tools.executeTool({
    callId: 'r4',
    name: 'bunny_context_recall',
    arguments: { artifactId: off1.value.artifactId, offset: emojiIdx, limit: 10 },
    agent: agentA,
    signal,
  })
  assert.equal(recTail.isError, false)
  assert.equal(recTail.value.content, '😀TAIL')
  assert.equal(recTail.value.hasMore, false)

  // 4. Cross-session isolation: agentB cannot recall agentA's artifact
  const recCross = await harness.tools.executeTool({
    callId: 'r5',
    name: 'bunny_context_recall',
    arguments: { artifactId: off1.value.artifactId },
    agent: agentB,
    signal,
  })
  assert.equal(recCross.isError, false)
  assert.equal(recCross.value.found, false)

  // 5. Per-session FIFO eviction when contextOffloadMaxEntries=3 is exceeded
  const off2 = await state.offloadArtifact(agentA.session.id, {
    title: 'Artifact 2',
    summary: 'Second',
    content: 'content-2',
  })
  const off3 = await state.offloadArtifact(agentA.session.id, {
    title: 'Artifact 3',
    summary: 'Third',
    content: 'content-3',
  })
  // Still 3 entries -> off1 still exists
  assert.equal(state.listArtifacts(agentA.session.id).length, 3)
  assert.ok(state.recallArtifact(agentA.session.id, off1.value.artifactId))

  // Also offload one in session B to ensure FIFO eviction is per-session!
  const offB1 = await state.offloadArtifact(agentB.session.id, {
    title: 'Session B Artifact',
    summary: 'Isolated',
    content: 'content-b1',
  })

  // 4th offload in session A evicts off1 (oldest FIFO) while preserving off2, off3, off4 and session B!
  const off4 = await state.offloadArtifact(agentA.session.id, {
    title: 'Artifact 4',
    summary: 'Fourth',
    content: 'content-4',
  })
  const remainingA = state.listArtifacts(agentA.session.id)
  assert.deepEqual(
    remainingA.map(a => a.artifactId),
    [off2.artifactId, off3.artifactId, off4.artifactId],
  )
  assert.equal(state.recallArtifact(agentA.session.id, off1.value.artifactId), undefined)
  assert.equal(state.recallArtifact(agentB.session.id, offB1.artifactId)?.content, 'content-b1')

  // Bounded index rendering in formatWorkLedgerContext
  const boundedText = formatWorkLedgerContext(undefined, undefined, {
    maxChars: 4000,
    artifacts: remainingA,
    maxArtifactIndexEntries: 2,
  })
  assert.doesNotMatch(boundedText, new RegExp(off2.artifactId))
  assert.match(boundedText, new RegExp(`${off3.artifactId}: Artifact 3`))
  assert.match(boundedText, new RegExp(`${off4.artifactId}: Artifact 4`))
  assert.match(boundedText, /\+1 earlier offloaded artifacts/)

  // 6. Persistence across plugin dispose and reopen
  await harness.ctx.dispose()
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
  assert.equal(ctx2.bunnyState.recallArtifact(agentA.session.id, off4.artifactId)?.content, 'content-4')
  assert.equal(ctx2.bunnyState.recallArtifact(agentB.session.id, offB1.artifactId)?.content, 'content-b1')
  assert.equal(ctx2.bunnyState.listArtifacts(agentA.session.id).length, 3)

  await ctx2.dispose()
})

test('P1 ledger truncation: caps evidencePaths to last 12 and reserves budget for Notes, Offloaded Artifacts, and Compaction Notice', () => {
  const manyPaths = Array.from({ length: 16 }, (_, i) => `/workspace/src/file_${i + 1}.ts`)
  const longSteps = Array.from({ length: 20 }, (_, i) => ({
    id: `step-${i + 1}`,
    title: `Implement subsystem component number ${i + 1} with thorough validation`,
    status: 'in_progress',
  }))

  const rendered = formatWorkLedgerContext(
    {
      goal: 'Ship Plan 4 cleanly',
      planSteps: longSteps,
      completed: ['step-0'],
      blockers: [],
      evidencePaths: manyPaths,
      verificationStatus: 'unverified',
      notes: 'CRITICAL_NOTE_KEEP_INTACT',
      updatedAt: Date.now(),
    },
    {
      totalTokens: 70_000,
      contextWindow: 128_000,
      effectiveWindow: 100_000,
      ratio: 0.70,
    },
    {
      maxChars: 1200,
      softCompactRatio: 0.6,
      artifacts: [{ artifactId: 'art_keep', title: 'Important Offloaded Trace' }],
    },
  )

  assert.ok(rendered.length <= 1200, `Expected length <= 1200, got ${rendered.length}`)
  assert.match(rendered, /CRITICAL_NOTE_KEEP_INTACT/)
  assert.match(rendered, /art_keep: Important Offloaded Trace/)
  assert.match(rendered, /Compaction Notice:/)

  // Test evidencePaths cap when body fits
  const capped = formatWorkLedgerContext(
    {
      goal: 'Check evidence cap',
      planSteps: [],
      completed: [],
      blockers: [],
      evidencePaths: manyPaths,
      verificationStatus: 'passed',
      notes: '',
      updatedAt: Date.now(),
    },
    undefined,
    { maxChars: 4000 },
  )
  assert.doesNotMatch(capped, /file_1\.ts/)
  assert.doesNotMatch(capped, /file_4\.ts/)
  assert.match(capped, /file_5\.ts/)
  assert.match(capped, /file_16\.ts/)
  assert.match(capped, /\.\.\. \(\+4 more\)/)
})
