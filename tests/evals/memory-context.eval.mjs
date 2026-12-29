import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  createFullMockHarness,
  createInMemoryDomainFacility,
  createUserMessage,
} from '../../packages/test-utils/dist/index.js'
import * as statePlugin from '../../packages/state/dist/index.js'

/**
 * Memory & Context Engineering Quantitative Benchmark Eval Suite.
 *
 * Benchmarks:
 * 1. Repo-scope isolation: 0% cross-repo leakage across distinct repos while `global` facts are shared.
 * 2. MemRL utility EMA re-ranking: positive vs negative rewards deterministically re-rank procedures.
 * 3. 50-step KV-cache hysteresis benchmark: byte-stable ledger prefix + `minPruneSavingsChars` +
 *    cross-turn zero-savings backoff vs naive per-step pruning.
 * 4. NOOA `bunny_context_offload` / `bunny_context_recall` sliced fidelity & restart persistence.
 */

test('Eval 1 — Repo-scope isolation: 0% cross-repo leakage across distinct repos while global facts are shared', async () => {
  const harness = createFullMockHarness()
  await statePlugin.apply(harness.ctx, statePlugin.Config({}))
  const state = harness.ctx.get('bunnyState')

  try {
    const repos = [
      { id: 'payments', cwd: '/workspace/repo-payments' },
      { id: 'analytics', cwd: '/workspace/repo-analytics' },
      { id: 'mobile', cwd: '/workspace/repo-mobile' },
    ]

    // Verify all derived repo scopes are distinct
    const derivedScopes = new Set(repos.map(r => state.deriveRepoScope(r.cwd)))
    assert.equal(derivedScopes.size, repos.length)

    // Store 3 shared global facts
    const globalTokens = ['GLOBAL_PREF_STRICT_TS', 'GLOBAL_PREF_NO_ANY', 'GLOBAL_PREF_ESM_ONLY']
    for (let i = 0; i < globalTokens.length; i += 1) {
      await state.rememberFact({
        scope: 'global',
        category: 'preference',
        key: `global_pref_${i}`,
        value: globalTokens[i],
      })
    }

    // Store 5 unique facts + 2 unique procedures per repo
    for (const repo of repos) {
      for (let i = 0; i < 5; i += 1) {
        await state.rememberFact({
          cwd: repo.cwd,
          scope: 'repo',
          category: 'fact',
          key: `repo_fact_${i}`,
          value: `SECRET_${repo.id.toUpperCase()}_FACT_${i}`,
        })
      }
      for (let i = 0; i < 2; i += 1) {
        await state.upsertProcedure({
          cwd: repo.cwd,
          scope: 'repo',
          triggerPattern: `deploying ${repo.id} service step ${i}`,
          ruleText: `SECRET_${repo.id.toUpperCase()}_PROC_${i}`,
        })
      }
    }

    // Measure cross-repo leakage & global sharing quantitatively across all repos
    let crossRepoLeaks = 0
    let totalOtherRepoChecks = 0
    let globalHits = 0
    const expectedGlobalHits = repos.length * globalTokens.length

    for (const repo of repos) {
      const recalled = state.recallMemory({ cwd: repo.cwd, limit: 100 })
      const recallCorpus = recalled.map(item => item.summaryText).join('\n')
      const promptCorpus = state.formatPersonalMemoryContext({ cwd: repo.cwd, maxChars: 4000 })

      // Own facts & procedures present
      for (let i = 0; i < 5; i += 1) {
        assert.match(recallCorpus, new RegExp(`SECRET_${repo.id.toUpperCase()}_FACT_${i}`))
      }
      for (let i = 0; i < 2; i += 1) {
        assert.match(recallCorpus, new RegExp(`SECRET_${repo.id.toUpperCase()}_PROC_${i}`))
      }

      // Global facts shared everywhere
      for (const token of globalTokens) {
        if (recallCorpus.includes(token) && promptCorpus.includes(token)) {
          globalHits += 1
        }
      }

      // Check zero leakage from every other repo
      for (const other of repos) {
        if (other.id === repo.id) continue
        totalOtherRepoChecks += 1
        const leakMarker = `SECRET_${other.id.toUpperCase()}_`
        if (recallCorpus.includes(leakMarker) || promptCorpus.includes(leakMarker)) {
          crossRepoLeaks += 1
        }
      }
    }

    const leakageRate = crossRepoLeaks / totalOtherRepoChecks
    assert.equal(crossRepoLeaks, 0, `expected 0 cross-repo leaks, observed ${crossRepoLeaks}`)
    assert.equal(leakageRate, 0)
    assert.equal(globalHits, expectedGlobalHits, 'all global facts must be shared across every repo')
  } finally {
    await harness.ctx.dispose()
  }
})

test('Eval 2 — MemRL utility EMA re-ranking deterministically promotes rewarded procedures over penalized ones', async () => {
  const harness = createFullMockHarness()
  await statePlugin.apply(harness.ctx, statePlugin.Config({}))
  const state = harness.ctx.get('bunnyState')

  try {
    const cwd = '/workspace/repo-memrl'
    // Seed 3 distinct procedures with identical relevance to query "database schema migration"
    const procHigh = await state.upsertProcedure({
      cwd,
      scope: 'repo',
      triggerPattern: 'database schema migration strategy alpha',
      ruleText: 'PROC_HIGH_UTILITY: Run dry-run on replica and verify rollback script first',
    })
    const procMid = await state.upsertProcedure({
      cwd,
      scope: 'repo',
      triggerPattern: 'database schema migration strategy beta',
      ruleText: 'PROC_MID_UTILITY: Review migration SQL with peer before applying',
    })
    const procLow = await state.upsertProcedure({
      cwd,
      scope: 'repo',
      triggerPattern: 'database schema migration strategy gamma',
      ruleText: 'PROC_LOW_UTILITY: Apply unverified ALTER TABLE directly during peak traffic',
    })

    // Apply deterministic positive rewards to procHigh and negative rewards to procLow
    let expectedHigh = statePlugin.DEFAULT_UTILITY_SCORE
    let expectedLow = statePlugin.DEFAULT_UTILITY_SCORE
    for (let i = 0; i < 4; i += 1) {
      await state.recordMemoryOutcome([procHigh.id], 'positive')
      await state.recordMemoryOutcome([procLow.id], 'negative')
      expectedHigh = statePlugin.updateUtilityScoreEma(expectedHigh, 'positive')
      expectedLow = statePlugin.updateUtilityScoreEma(expectedLow, 'negative')
    }

    const ranked = state.recallMemory({
      cwd,
      query: 'database schema migration',
      kinds: ['procedure'],
      limit: 10,
    })

    assert.equal(ranked.length, 3)
    assert.equal(ranked[0].id, procHigh.id, 'positively rewarded procedure must rank #1')
    assert.equal(ranked[1].id, procMid.id, 'neutral procedure must rank #2')
    assert.equal(ranked[2].id, procLow.id, 'negatively rewarded procedure must rank #3')

    assert.equal(ranked[0].utilityScore, expectedHigh)
    assert.equal(ranked[1].utilityScore, statePlugin.DEFAULT_UTILITY_SCORE)
    assert.equal(ranked[2].utilityScore, expectedLow)
    assert.ok(ranked[0].score > ranked[1].score && ranked[1].score > ranked[2].score)

    // Reversal check: positively reward procLow repeatedly until it overtakes procMid
    for (let i = 0; i < 8; i += 1) {
      await state.recordMemoryOutcome([procLow.id], 'positive')
    }
    const reranked = state.recallMemory({
      cwd,
      query: 'database schema migration',
      kinds: ['procedure'],
      limit: 10,
    })
    assert.ok(
      reranked.findIndex(r => r.id === procLow.id) < reranked.findIndex(r => r.id === procMid.id),
      'sustained positive rewards must deterministically elevate utility ranking',
    )
  } finally {
    await harness.ctx.dispose()
  }
})

test('Eval 3 — 50-step KV-cache hysteresis benchmark: byte-stable prefix + minPruneSavingsChars + cross-turn zero-savings backoff sharply reduce churn', async () => {
  const harness = createFullMockHarness()
  await statePlugin.apply(harness.ctx, statePlugin.Config({
    softCompactRatio: 0.6,
    softCooldownSteps: 3,
    minPruneSavingsChars: 4000,
    softSummarizeIfPruneInsufficient: false,
  }))
  const state = harness.ctx.get('bunnyState')
  const controller = new AbortController()

  try {
    const agent = harness.agents.createMockAgent({
      id: 'eval-kv-50step',
      header: { cwd: '/workspace/kv-bench', origin: 'user', delegationDepth: 0 },
      agentOptions: { provider: 'mock', model: 'mock', maxTokens: 0 },
    })

    await state.upsertLedger(agent.session.id, {
      goal: 'Benchmark 50-step KV-cache prefix stability',
      planSteps: [{ id: 'p1', title: 'Run 50-step trajectory', status: 'in_progress', required: true }],
    })

    harness.llm.setModelInfo('mock', 'mock', {
      id: 'mock',
      provider: 'mock',
      context: { contextWindow: 100_000 },
    })

    // Track real pruning behavior: when pruneSession runs, it compacts any tool/result > 4000 chars
    // into a short placeholder in our mock map so subsequent calls see 0 remaining savings.
    const prunedSeqs = new Set()
    const origPruneContent = harness.toolResultPruner.pruneContent.bind(harness.toolResultPruner)
    harness.toolResultPruner.pruneContent = (blocks, limits) => {
      const text = blocks.map(b => (b.type === 'text' ? b.text : '')).join('')
      if (text.startsWith('[ALREADY_PRUNED]')) return null
      return origPruneContent(blocks, limits)
    }
    harness.toolResultPruner.setPruneHandler((session) => {
      let charsRemoved = 0
      const pruned = []
      for (const seq of session.surface.nodes) {
        if (prunedSeqs.has(seq)) continue
        const ev = session.eventAt(seq)
        if (!ev || ev.type !== 'tool/result') continue
        const msg = ev.data?.message
        const text = msg?.content?.[0]?.text ?? ''
        if (text.length > 4000) {
          const compact = `[ALREADY_PRUNED] ${text.slice(0, 200)}`
          charsRemoved += text.length - compact.length
          msg.content[0].text = compact
          prunedSeqs.add(seq)
          pruned.push({ seq, charsBefore: text.length, charsAfter: compact.length })
        }
      }
      return { pruned, charsRemoved }
    })

    const ledgerPrefixHashesBelowThreshold = new Set()
    let naivePruneCount = 0

    const runStep = async (turn, step, totalTokens) => {
      harness.tokenMeter.setTotalTokens(totalTokens, agent.session.id)
      if (totalTokens / 100_000 >= 0.6) {
        naivePruneCount += 1
      }
      const res = await harness.ctx.waterfall(
        'agent/pre-step',
        {
          agent,
          messages: [createUserMessage(`Step ${step}`, { kind: 'user' })],
          turn,
          step,
          signal: controller.signal,
          modelSelection: { provider: 'mock', model: 'mock' },
        },
        async () => ({ kind: 'enter', messages: [createUserMessage(`Step ${step}`, { kind: 'user' })] }),
      )
      assert.equal(res.kind, 'enter')
    }

    // Phase A (Steps 1..15, Turn 1): below 0.60 threshold -> 0 prunes & 100% byte-stable ledger prefix
    for (let s = 1; s <= 15; s += 1) {
      await runStep(1, s, 25_000 + s * 2_000) // 27k -> 55k (ratio 0.27 -> 0.55)
      const formatted = state.formatLedgerContext(agent.session.id)
      const hash = createHash('sha256').update(formatted, 'utf8').digest('hex')
      ledgerPrefixHashesBelowThreshold.add(hash)
    }
    assert.equal(harness.toolResultPruner.calls.length, 0, 'zero prunes below 0.60 softCompactRatio')
    assert.equal(ledgerPrefixHashesBelowThreshold.size, 1, 'ledger prefix must stay 100% byte-stable below threshold')

    // Phase B (Steps 16..30, Turn 2): above 0.60 (64k tokens), but only tiny tool outputs (1500 chars)
    // -> below minPruneSavingsChars (4000) -> 0 prunes!
    agent.session.append('tool/result', {
      message: { role: 'tool', toolCallId: 'tc-small', content: [{ type: 'text', text: 'x'.repeat(1500) }] },
    })
    for (let s = 1; s <= 15; s += 1) {
      await runStep(2, s, 64_000)
    }
    assert.equal(harness.toolResultPruner.calls.length, 0, 'minPruneSavingsChars must suppress tiny prunes')

    // Phase C (Steps 31..40, Turn 3): one bulky 12,000-char tool result arrives -> prunes ONCE,
    // then remaining 9 steps stay quiet due to cooldown + zero remaining prunable savings!
    agent.session.append('tool/result', {
      message: { role: 'tool', toolCallId: 'tc-large', content: [{ type: 'text', text: 'L'.repeat(12_000) }] },
    })
    for (let s = 1; s <= 10; s += 1) {
      await runStep(3, s, 68_000)
    }
    assert.equal(harness.toolResultPruner.calls.length, 1, 'bulky output should trigger exactly 1 prune across Turn 3')

    // Phase D (Steps 41..50, Turns 4 & 5): disable pre-estimation (`pruneContent = undefined`) so
    // the pruner runs once and returns charsRemoved: 0 -> cross-turn zero-savings backoff blocks
    // repeated pruneSession calls across Turn 4 and Turn 5 until new surface nodes arrive!
    harness.toolResultPruner.pruneContent = undefined
    for (let s = 1; s <= 5; s += 1) {
      await runStep(4, s, 70_000)
    }
    for (let s = 1; s <= 5; s += 1) {
      await runStep(5, s, 70_000)
    }

    const hysteresisPruneCount = harness.toolResultPruner.calls.length
    assert.equal(hysteresisPruneCount, 2, 'zero-savings backoff must block repeat prunes across Turns 4 & 5')
    assert.equal(naivePruneCount, 35, 'naive per-step baseline would prune on all 35 steps >= 0.60')

    const churnReductionPct = ((naivePruneCount - hysteresisPruneCount) / naivePruneCount) * 100
    assert.ok(
      churnReductionPct >= 90,
      `expected >= 90% KV-cache prune churn reduction, got ${churnReductionPct.toFixed(1)}% (${hysteresisPruneCount} vs ${naivePruneCount})`,
    )
  } finally {
    await harness.ctx.dispose()
  }
})

test('Eval 4 — NOOA bunny_context_offload / bunny_context_recall achieves 100% sliced fidelity and survives restart', async () => {
  const sharedStorageDomain = createInMemoryDomainFacility()
  const controller = new AbortController()

  // Construct an 18,000+ character payload containing ASCII, CJK, and emoji surrogate pairs
  const sections = []
  for (let i = 0; i < 120; i += 1) {
    sections.push(`[section-${String(i).padStart(3, '0')}] build-trace 🚀 状态正常 :: ${'abcdefghij'.repeat(12)}`)
  }
  const originalContent = sections.join('\n')
  assert.ok(originalContent.length > 18_000)

  let offloadedArtifactId
  const sessionId = 'eval-nooa-persist-session'

  // Process Run #1: offload artifact & verify incremental sliced recall fidelity
  const harness1 = createFullMockHarness()
  harness1.ctx.provide('storageDomain', sharedStorageDomain)
  await statePlugin.apply(harness1.ctx, statePlugin.Config({}))
  try {
    const agent1 = harness1.agents.createMockAgent({
      id: sessionId,
      header: { cwd: '/workspace/nooa', origin: 'user', delegationDepth: 0 },
    })

    const offloadRes = await harness1.tools.executeTool({
      callId: 'c-nooa-offload',
      name: 'bunny_context_offload',
      arguments: {
        title: 'Full CI Trace',
        summary: '120 build trace sections (0 errors)',
        content: originalContent,
        tags: ['ci', 'trace'],
      },
      agent: agent1,
      signal: controller.signal,
    })
    assert.equal(offloadRes.isError, false)
    offloadedArtifactId = offloadRes.value.artifactId
    assert.equal(offloadRes.value.charsStored, originalContent.length)

    // Reconstruct full content via 4,096-char slices
    let offset = 0
    let reconstructed = ''
    let sliceCount = 0
    while (true) {
      const sliceRes = await harness1.tools.executeTool({
        callId: `c-nooa-slice-${sliceCount}`,
        name: 'bunny_context_recall',
        arguments: { artifactId: offloadedArtifactId, offset, limit: 4096 },
        agent: agent1,
        signal: controller.signal,
      })
      assert.equal(sliceRes.isError, false)
      assert.equal(sliceRes.value.found, true)
      reconstructed += sliceRes.value.content
      sliceCount += 1
      if (!sliceRes.value.hasMore) break
      offset = sliceRes.value.offset + sliceRes.value.returnedChars
      assert.ok(sliceCount < 20, 'slice loop must terminate cleanly')
    }

    assert.ok(sliceCount >= 4, `expected multi-slice recall, got ${sliceCount} slice(s)`)
    assert.equal(reconstructed, originalContent, 'sliced recall must preserve 100% character fidelity')
  } finally {
    await harness1.ctx.dispose()
  }

  // Process Run #2 (simulated restart against the same persisted storageDomain)
  const harness2 = createFullMockHarness()
  harness2.ctx.provide('storageDomain', sharedStorageDomain)
  await statePlugin.apply(harness2.ctx, statePlugin.Config({}))
  try {
    const agent2 = harness2.agents.createMockAgent({
      id: sessionId,
      header: { cwd: '/workspace/nooa', origin: 'user', delegationDepth: 0 },
    })

    const afterRestartRes = await harness2.tools.executeTool({
      callId: 'c-nooa-restart-recall',
      name: 'bunny_context_recall',
      arguments: { artifactId: offloadedArtifactId },
      agent: agent2,
      signal: controller.signal,
    })
    assert.equal(afterRestartRes.isError, false)
    assert.equal(afterRestartRes.value.found, true)
    assert.equal(afterRestartRes.value.totalChars, originalContent.length)
    assert.equal(afterRestartRes.value.content, originalContent, 'offloaded artifact must survive restart with 100% fidelity')
  } finally {
    await harness2.ctx.dispose()
  }
})
