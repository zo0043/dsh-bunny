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
  createMockAgents,
  createUserMessage,
  volatile,
} from '@dsh-bunny/test-utils'
import {
  apply,
  selectBalancedSoftRegion,
  WORK_LEDGER_CONTEXT_NAME,
  WORK_LEDGER_DOMAIN_NAME,
} from '../dist/index.js'

async function dispatchPreStep(ctx, agent, { turn = 1, step = 1, provider = 'deepseek', model = 'deepseek-chat' } = {}) {
  const messages = [createUserMessage('continue')]
  const signal = new AbortController().signal
  return await ctx.waterfall(
    'agent/pre-step',
    {
      agent,
      messages,
      turn,
      step,
      signal,
      modelSelection: { provider, model },
    },
    async () => ({ kind: 'enter', messages }),
  )
}

test('systemPrompt.context registers after SANDBOX_POLICY, refreshes dynamically on same step, and truncates safely', async () => {
  const harness = createFullMockHarness()
  const maxChars = volatile(4000)

  await apply(harness.ctx, { maxLedgerContextChars: maxChars })

  const registered = harness.systemPrompt.getContexts().find(c => c.name === WORK_LEDGER_CONTEXT_NAME)
  assert.ok(registered, 'bunny:work-ledger prompt context should be registered')
  assert.equal(registered.interpolate, false, 'interpolate must be false so {{braces}} in ledger text never crash prompt rendering')
  assert.ok(
    registered.order > harness.systemPrompt.getContextOrder('SANDBOX_POLICY'),
    'work ledger context order must appear after SANDBOX_POLICY',
  )

  const agent = harness.agents.createMockAgent({ id: 'sess-prompt' })

  // Initially empty context
  const assembly = await harness.systemPrompt.assemble({ session: agent.session, agent })
  assert.equal(assembly.contexts.find(c => c.name === WORK_LEDGER_CONTEXT_NAME), undefined)

  // Simulate ReactLoopAgent sequence:
  // 1. assemble() already ran before agent/pre-step
  // 2. agent/pre-step runs (updates ledger + pressure at 0.65)
  // 3. refreshContext() runs before model request -> MUST see updates on the SAME step!
  harness.llm.setDefaultContextWindow(100_000, 0)
  harness.tokenMeter.setTotalTokens(65_000, agent.session.id)
  await harness.ctx.bunnyState.upsertLedger(agent.session.id, {
    goal: 'Refactor {{template}} parser',
    planSteps: [{ id: '1', title: 'Fix edge case', status: 'in_progress', required: true }],
    notes: 'Watch out for {{unescaped}} variables',
  })

  await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 1 })
  await harness.systemPrompt.refreshContext(assembly, { session: agent.session, agent })

  const refreshed = assembly.contexts.find(c => c.name === WORK_LEDGER_CONTEXT_NAME)
  assert.ok(refreshed, 'refreshed assembly must include bunny:work-ledger on the same step')
  assert.match(refreshed.text, /Refactor \{\{template\}\} parser/)
  assert.match(refreshed.text, /65\.0%/)
  assert.match(refreshed.text, /soft-pruned at step 1/)

  // Live volatile truncation budget update
  maxChars.set(90)
  const truncated = harness.ctx.bunnyState.formatLedgerContext(agent.session.id)
  assert.ok(truncated.length <= 90, `expected length <= 90, got ${truncated.length}`)
  assert.match(truncated, /\.\.\.\[truncated\]$/)

  await harness.ctx.dispose()
})

test('0.6E early soft compaction: ordering, threshold 0.59 vs 0.61, pre-prune snapshot, cooldown, and live volatile threshold', async () => {
  const harness = createFullMockHarness()
  const executionOrder = []

  // Register a simulated compaction-basic listener BEFORE @dsh-bunny/state is applied
  harness.ctx.on('agent/pre-step', async (_payload, next) => {
    executionOrder.push('compaction-basic')
    return next()
  })

  const ratioHandle = volatile(0.6)
  const cooldownHandle = volatile(3)
  const enabledHandle = volatile(true)

  await apply(harness.ctx, {
    enabled: enabledHandle,
    softCompactRatio: ratioHandle,
    softCooldownSteps: cooldownHandle,
  })

  const agent = harness.agents.createMockAgent({ id: 'sess-compact' })
  await harness.ctx.bunnyState.upsertLedger(agent.session.id, { goal: 'Long running migration' })

  // Track whether ledger snapshot persists BEFORE pruneSession runs
  harness.ctx.on('domain/changed', (change) => {
    if (change.domain === WORK_LEDGER_DOMAIN_NAME && change.key === agent.session.id) {
      executionOrder.push('ledger-snapshot')
    }
  })

  harness.toolResultPruner.setPruneHandler((session) => {
    executionOrder.push('bunny-soft-prune')
    // Simulate pruning reducing tokens from 61,000 down to 42,000
    harness.tokenMeter.setTotalTokens(42_000, session.id)
    return { pruned: [{ originalSeq: 1, replacementSeq: 2, callId: 't1', charsBefore: 8000, charsAfter: 2000 }], charsRemoved: 6000 }
  })

  harness.llm.setDefaultContextWindow(100_000, 0)

  // Step 1: 0.59 -> must NOT trigger pruneSession
  harness.tokenMeter.setTotalTokens(59_000, agent.session.id)
  const dec1 = await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 1 })
  assert.equal(dec1.kind, 'enter')
  assert.equal(harness.toolResultPruner.calls.length, 0)
  assert.equal(harness.ctx.bunnyState.getPressure(agent.session.id)?.ratio, 0.59)
  assert.equal(harness.ctx.bunnyState.getPressure(agent.session.id)?.softPrunedAtStep, undefined)

  // Step 2: 0.61 -> MUST trigger snapshot + pruneSession BEFORE compaction-basic!
  executionOrder.length = 0
  harness.tokenMeter.setTotalTokens(61_000, agent.session.id)
  const dec2 = await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 2 })
  assert.equal(dec2.kind, 'enter')
  assert.equal(harness.toolResultPruner.calls.length, 1)
  assert.deepEqual(executionOrder, ['ledger-snapshot', 'bunny-soft-prune', 'compaction-basic'])
  // Re-measured ratio after prune should reflect 42,000 / 100,000 = 0.42
  assert.equal(harness.ctx.bunnyState.getPressure(agent.session.id)?.ratio, 0.42)
  assert.equal(harness.ctx.bunnyState.getPressure(agent.session.id)?.softPrunedAtStep, 2)

  // Step 3 & Step 4: back to 0.65, but within softCooldownSteps=3 (3-2=1 < 3, 4-2=2 < 3) -> MUST skip!
  harness.tokenMeter.setTotalTokens(65_000, agent.session.id)
  await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 3 })
  await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 4 })
  assert.equal(harness.toolResultPruner.calls.length, 1)

  // Step 5: 5-2=3 >= 3 -> cooldown expired, MUST trigger again!
  await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 5 })
  assert.equal(harness.toolResultPruner.calls.length, 2)
  assert.equal(harness.ctx.bunnyState.getPressure(agent.session.id)?.softPrunedAtStep, 5)

  // Live .volatile() threshold change: lower threshold to 0.45, advance to step 8 -> triggers at 0.48!
  ratioHandle.set(0.45)
  harness.tokenMeter.setTotalTokens(48_000, agent.session.id)
  await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 8 })
  assert.equal(harness.toolResultPruner.calls.length, 3)

  // Live .volatile() disable toggle: enabled=false skips compaction completely
  enabledHandle.set(false)
  harness.tokenMeter.setTotalTokens(75_000, agent.session.id)
  await dispatchPreStep(harness.ctx, agent, { turn: 2, step: 1 })
  assert.equal(harness.toolResultPruner.calls.length, 3)

  // Session disposal clears transient pressure while keeping durable ledger
  harness.sessions.dispose(agent.session)
  assert.equal(harness.ctx.bunnyState.getPressure(agent.session.id), undefined)
  assert.equal(harness.ctx.bunnyState.getLedger(agent.session.id)?.goal, 'Long running migration')

  await harness.ctx.dispose()
})

test('0.6E compaction handles reservedCompletionTokens, missing contextWindow/pruner, errors, and optional softSummarizeIfPruneInsufficient', async () => {
  // Case A: Missing toolResultPruner and missing contextWindow -> degrades gracefully
  const ctxA = createMockContext()
  const storageDomain = createInMemoryDomainFacility(ctxA)
  const sessions = createMockSessions(ctxA)
  const systemPrompt = createMockSystemPrompt(ctxA)
  const tokenMeter = createMockTokenMeter()
  const llm = createMockLlm()
  const agents = createMockAgents(ctxA, sessions)

  ctxA.provide('storageDomain', storageDomain)
  ctxA.provide('sessions', sessions)
  ctxA.provide('systemPrompt', systemPrompt)
  ctxA.provide('tokenMeter', tokenMeter)
  ctxA.provide('llm', llm)

  await apply(ctxA, {})
  const agentA = agents.createMockAgent({ id: 'sess-missing' })
  tokenMeter.setTotalTokens(70_000, agentA.session.id)

  // Model without contextWindow
  llm.setModelInfo('custom', 'unknown-window', { context: undefined })
  const resNoWindow = await dispatchPreStep(ctxA, agentA, { provider: 'custom', model: 'unknown-window' })
  assert.equal(resNoWindow.kind, 'enter')
  assert.equal(ctxA.bunnyState.getPressure(agentA.session.id), undefined)

  // Valid contextWindow with reserved defaultMaxTokens=20_000 (effectiveWindow=80_000), but no toolResultPruner mounted
  llm.setDefaultContextWindow(100_000, 20_000)
  tokenMeter.setTotalTokens(48_000, agentA.session.id) // 48_000 / 80_000 = 0.60
  const resNoPruner = await dispatchPreStep(ctxA, agentA, { provider: 'deepseek', model: 'deepseek-chat' })
  assert.equal(resNoPruner.kind, 'enter')
  assert.equal(ctxA.bunnyState.getPressure(agentA.session.id)?.effectiveWindow, 80_000)
  assert.equal(ctxA.bunnyState.getPressure(agentA.session.id)?.ratio, 0.6)
  await ctxA.dispose()

  // Case B: softSummarizeIfPruneInsufficient=true triggers balanced compactRegion & catches errors safely
  const harness = createFullMockHarness()
  await apply(harness.ctx, {
    softCompactRatio: 0.6,
    softSummarizeIfPruneInsufficient: true,
  })

  const agentB = harness.agents.createMockAgent({ id: 'sess-region' })
  // Build a realistic balanced surface:
  // seq 1: system/message
  // seq 2: user/message
  // seq 3: assistant/message with tool-call tc1
  // seq 4: tool/result for tc1  <-- balanced end candidate!
  // seq 5: assistant/message (recent tail)
  // seq 6: user/message (recent tail)
  agentB.session.append('system/message', { message: { id: 'm1', role: 'system', content: [{ type: 'text', text: 'sys' }], source: { kind: 'system' } } })
  agentB.session.append('user/message', createUserMessage('step 1'))
  agentB.session.append('assistant/message', {
    message: {
      id: 'm3',
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'tc1', name: 'read', arguments: '{}' }],
      source: { kind: 'assistant' },
    },
  })
  agentB.session.append('tool/result', {
    message: {
      id: 'm4',
      role: 'tool',
      toolCallId: 'tc1',
      content: [{ type: 'text', text: 'big result' }],
      source: { kind: 'tool' },
    },
  })
  agentB.session.append('assistant/message', {
    message: {
      id: 'm5',
      role: 'assistant',
      content: [{ type: 'text', text: 'recent reply' }],
      source: { kind: 'assistant' },
    },
  })
  agentB.session.append('user/message', createUserMessage('recent question'))

  harness.llm.setDefaultContextWindow(100_000, 0)
  harness.tokenMeter.setMeasurement({
    totalTokens: 70_000,
    surfaceTokens: 70_000,
    nodes: [
      { seq: 1, tokens: 1000, heuristicTokens: 1000 },
      { seq: 2, tokens: 10_000, heuristicTokens: 10_000 },
      { seq: 3, tokens: 15_000, heuristicTokens: 15_000 },
      { seq: 4, tokens: 25_000, heuristicTokens: 25_000 },
      { seq: 5, tokens: 10_000, heuristicTokens: 10_000 },
      { seq: 6, tokens: 9_000, heuristicTokens: 9_000 },
    ],
  }, agentB.session.id)

  // Pruner reduces little (still >= 0.60), so compactRegion MUST run on balanced seq 2..4!
  harness.toolResultPruner.setPruneHandler(() => ({ pruned: [], charsRemoved: 0 }))
  harness.compaction.setCompactRegionHandler((start, end) => {
    harness.tokenMeter.setTotalTokens(35_000, agentB.session.id)
    return { compacted: true, startSeq: start, endSeq: end, summary: 'soft compacted' }
  })

  const decB = await dispatchPreStep(harness.ctx, agentB, { turn: 1, step: 1 })
  assert.equal(decB.kind, 'enter')
  assert.equal(harness.compaction.calls.length, 1)
  assert.deepEqual(harness.compaction.calls[0], {
    method: 'compactRegion',
    sessionId: 'sess-region',
    start: 2,
    end: 4,
  })
  assert.equal(harness.ctx.bunnyState.getPressure(agentB.session.id)?.ratio, 0.35)

  // Even if both pruner and compactRegion throw, pre-step MUST NOT abort the turn!
  harness.toolResultPruner.setPruneHandler(() => { throw new Error('pruner boom') })
  harness.compaction.setCompactRegionHandler(() => { throw new Error('compaction boom') })
  harness.tokenMeter.setTotalTokens(70_000, agentB.session.id)
  const decErr = await dispatchPreStep(harness.ctx, agentB, { turn: 1, step: 5 })
  assert.equal(decErr.kind, 'enter')

  await harness.ctx.dispose()
})

test('P1-3: KV-cache byte-stability below softCompactRatio, minPruneSavingsChars savings gate, and cross-turn zero-savings backoff', async () => {
  const harness = createFullMockHarness()
  const minSavings = volatile(4000)

  await apply(harness.ctx, {
    softCompactRatio: 0.6,
    softCooldownSteps: 2,
    minPruneSavingsChars: minSavings,
  })

  const agent = harness.agents.createMockAgent({ id: 'sess-kv-cache' })
  const state = harness.ctx.bunnyState
  harness.llm.setDefaultContextWindow(100_000, 0)

  await state.upsertLedger(agent.session.id, {
    goal: 'Maintain KV cache prefix stability',
    planSteps: [{ id: 's1', title: 'Audit compaction', status: 'in_progress', required: true }],
  })

  // 1. KV-cache byte-stability: across fluctuating ratios below softCompactRatio (0.15 -> 0.34 -> 0.59),
  //    formatLedgerContext MUST remain byte-identical (no fluctuating live ratio digits)!
  harness.tokenMeter.setTotalTokens(15_000, agent.session.id)
  await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 1 })
  const ctxAt15 = state.formatLedgerContext(agent.session.id)
  assert.doesNotMatch(ctxAt15, /Context Pressure/)

  harness.tokenMeter.setTotalTokens(34_200, agent.session.id)
  await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 2 })
  const ctxAt34 = state.formatLedgerContext(agent.session.id)
  assert.equal(ctxAt34, ctxAt15, 'ledger context must be byte-identical at 15% vs 34.2%')

  harness.tokenMeter.setTotalTokens(59_400, agent.session.id)
  await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 3 })
  const ctxAt59 = state.formatLedgerContext(agent.session.id)
  assert.equal(ctxAt59, ctxAt15, 'ledger context must be byte-identical at 15% vs 59.4%')

  // 2. minPruneSavingsChars savings gate:
  //    Append a tool/result of 5000 chars. Mock toolResultPruner (threshold=4000, head=1000, tail=1000)
  //    would prune it to ~2015 chars -> estimated savings ~2985 chars < minPruneSavingsChars (4000).
  //    Even though ratio is 0.65 >= 0.60, pruneSession MUST be skipped!
  agent.session.append('user/message', createUserMessage('inspect logs'))
  agent.session.append('tool/result', {
    message: {
      id: 'tr-small',
      role: 'tool',
      toolCallId: 'tc-small',
      content: [{ type: 'text', text: 'a'.repeat(5000) }],
      source: { kind: 'tool' },
    },
  })

  harness.toolResultPruner.setPruneHandler(() => ({
    pruned: [{ originalSeq: 2, replacementSeq: 3, callId: 'tc-small', charsBefore: 5000, charsAfter: 2015 }],
    charsRemoved: 2985,
  }))
  harness.tokenMeter.setTotalTokens(65_000, agent.session.id)
  await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 4 })
  assert.equal(harness.toolResultPruner.calls.length, 0, 'tiny estimated savings < 4000 must skip pruneSession')

  // Pressure notice IS shown when ratio >= 0.60
  const ctxAt65 = state.formatLedgerContext(agent.session.id)
  assert.match(ctxAt65, /Context Pressure: 65\.0%/)
  assert.match(ctxAt65, /Compaction Notice/)

  // Now append a huge tool/result (10,000 chars -> estimated savings ~7985 >= 4000).
  // Next pre-step MUST invoke pruneSession!
  agent.session.append('tool/result', {
    message: {
      id: 'tr-huge',
      role: 'tool',
      toolCallId: 'tc-huge',
      content: [{ type: 'text', text: 'b'.repeat(10_000) }],
      source: { kind: 'tool' },
    },
  })
  harness.toolResultPruner.setPruneHandler((session) => {
    harness.tokenMeter.setTotalTokens(42_000, session.id)
    return {
      pruned: [{ originalSeq: 3, replacementSeq: 4, callId: 'tc-huge', charsBefore: 10_000, charsAfter: 2015 }],
      charsRemoved: 7985,
    }
  })

  await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 5 })
  assert.equal(harness.toolResultPruner.calls.length, 1, 'estimated savings >= 4000 must trigger pruneSession')
  assert.equal(state.getPressure(agent.session.id)?.softPrunedAtStep, 5)

  // After pruning lowered ratio below 0.60, subsequent sub-threshold ratio changes (0.42 -> 0.51)
  // MUST remain byte-identical without fluctuating live percentages!
  const ctxPostPrune42 = state.formatLedgerContext(agent.session.id)
  assert.match(ctxPostPrune42, /soft-pruned at step 5/)
  assert.doesNotMatch(ctxPostPrune42, /42\.0%/)

  harness.tokenMeter.setTotalTokens(51_300, agent.session.id)
  await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 6 })
  const ctxPostPrune51 = state.formatLedgerContext(agent.session.id)
  assert.equal(ctxPostPrune51, ctxPostPrune42, 'post-prune sub-threshold context must stay byte-identical')

  // 3. Cross-turn zero-savings backoff:
  //    Lower minPruneSavingsChars to 0 so pruneSession runs and returns charsRemoved: 0.
  minSavings.set(0)
  harness.toolResultPruner.setPruneHandler(() => ({ pruned: [], charsRemoved: 0 }))
  harness.tokenMeter.setTotalTokens(68_000, agent.session.id)

  // Turn 1, step 8 (cooldown expired: 8 - 5 = 3 >= 2) -> runs and gets charsRemoved === 0
  await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 8 })
  assert.equal(harness.toolResultPruner.calls.length, 2)

  // Turn 1, step 12 (cooldown expired again, same surface length) -> MUST back off!
  await dispatchPreStep(harness.ctx, agent, { turn: 1, step: 12 })
  assert.equal(harness.toolResultPruner.calls.length, 2, 'zero-savings backoff must hold within turn')

  // Turn 2, step 1 (NEW TURN, same surface length!) -> MUST STILL back off across turns!
  await dispatchPreStep(harness.ctx, agent, { turn: 2, step: 1 })
  assert.equal(harness.toolResultPruner.calls.length, 2, 'zero-savings backoff must persist across new turns')

  // Append a new surface node so surface.nodes.length > zeroSavingsSurfaceLength -> backoff lifts!
  agent.session.append('tool/result', {
    message: {
      id: 'tr-new',
      role: 'tool',
      toolCallId: 'tc-new',
      content: [{ type: 'text', text: 'c'.repeat(9000) }],
      source: { kind: 'tool' },
    },
  })
  harness.toolResultPruner.setPruneHandler((session) => {
    harness.tokenMeter.setTotalTokens(45_000, session.id)
    return {
      pruned: [{ originalSeq: 4, replacementSeq: 5, callId: 'tc-new', charsBefore: 9000, charsAfter: 2015 }],
      charsRemoved: 6985,
    }
  })

  await dispatchPreStep(harness.ctx, agent, { turn: 2, step: 2 })
  assert.equal(harness.toolResultPruner.calls.length, 3, 'backoff must lift once new surface nodes arrive')

  await harness.ctx.dispose()
})

test('P1 soft compaction: selectBalancedSoftRegion recovers from aborted/unclosed tool-call and does not split paired calls', () => {
  const events = [
    { seq: 1, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
    { seq: 2, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'turn 1' }] } } },
    {
      seq: 3,
      type: 'assistant/message',
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'tc-aborted', name: 'bash', input: {} }],
        },
      },
    },
    // No tool/result for tc-aborted; next user turn starts cleanly
    { seq: 4, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'turn 2' }] } } },
    { seq: 5, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } } },
    { seq: 6, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'turn 3' }] } } },
    { seq: 7, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'recent' }] } } },
  ]

  const session = {
    id: 'sess-unclosed-tc',
    surface: { nodes: events.map(e => e.seq) },
    eventAt: seq => events.find(e => e.seq === seq),
  }

  const measurement = {
    logRevision: 7,
    totalTokens: 70_000,
    surfaceTokens: 70_000,
    nodes: events.map(e => ({ seq: e.seq, tokens: 10_000 })),
  }

  const region = selectBalancedSoftRegion(session, measurement)
  assert.notEqual(region, null, 'aborted/unclosed tool-call must not permanently disable soft compaction')
  assert.equal(region.start, 2)
  assert.ok(region.end >= 2 && region.end <= 5)
})
