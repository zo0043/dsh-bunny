import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  createFullMockHarness,
  createInMemoryDomainFacility,
  createUserMessage,
  volatile,
} from '../../packages/test-utils/dist/index.js'
import * as statePlugin from '../../packages/state/dist/index.js'
import * as guardPlugin from '../../packages/guard/dist/index.js'

/**
 * Memory & Context Engineering Quantitative Benchmark Eval Suite.
 *
 * Benchmarks:
 * 1. Repo-scope isolation: 0% cross-repo leakage across distinct repos while `global` facts are shared.
 * 2. MemRL utility EMA re-ranking: positive vs negative rewards deterministically re-rank procedures.
 * 3. 50-step KV-cache hysteresis benchmark: byte-stable ledger prefix + `minPruneSavingsChars` +
 *    cross-turn zero-savings backoff vs naive per-step pruning.
 * 4. NOOA `bunny_context_offload` / `bunny_context_recall` sliced fidelity & restart persistence.
 * 5. Memory v0.2 Hybrid Retrieval: BM25 IDF + CJK precision + pluggable `MemoryEmbedder` cosine boost.
 * 6. Memory v0.2 Conflict Resolution: normalized-key supersession/merge, dedup & tainted non-clobbering.
 * 7. Memory v0.2 TTL Expiry & `memoryMaxEntriesPerScope` Pruning: 0 expired leaks, 100% pinned retention.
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

test('Eval 5 — Memory v0.2 Hybrid Retrieval: BM25 IDF + CJK precision + pluggable MemoryEmbedder cosine boost', async () => {
  const harness = createFullMockHarness()
  await statePlugin.apply(harness.ctx, statePlugin.Config({
    memoryEmbeddingWeight: 0.65,
  }))
  const state = harness.ctx.get('bunnyState')

  try {
    const cwd = '/workspace/repo-v02-retrieval'

    // Seed 6 common-word distractors containing "project" & "config"
    for (let i = 0; i < 6; i += 1) {
      await state.rememberFact({
        cwd,
        scope: 'repo',
        category: 'fact',
        key: `project_config_distractor_${i}`,
        value: `Standard project config layout note ${i} for generic service setup`,
      })
    }

    // High-IDF rare-term target
    const rareTarget = await state.rememberFact({
      cwd,
      scope: 'repo',
      category: 'stack',
      key: 'telemetry_pipeline',
      value: 'Project uses opentelemetry grpc exporter with JaegerSpans',
    })

    // Chinese CJK corpus
    const cjkDbFact = await state.rememberFact({
      cwd,
      scope: 'repo',
      category: 'constraint',
      key: 'db_pool_policy',
      value: '数据库连接池配置：生产环境必须启用读写分离和连接超时重试',
    })
    const cjkFeFact = await state.rememberFact({
      cwd,
      scope: 'repo',
      category: 'stack',
      key: 'frontend_build_spec',
      value: '前端构建规范：统一使用 Vite 并开启代码分割与按需加载',
    })
    await state.rememberFact({
      cwd,
      scope: 'repo',
      category: 'constraint',
      key: 'audit_log_policy',
      value: '日志审计策略：敏感字段脱敏存储并保留九十天',
    })

    // Zero-lexical-overlap semantic synonym target for dense embedding test
    const semanticTarget = await state.rememberFact({
      cwd,
      scope: 'repo',
      category: 'stack',
      key: 'cluster_autoscaler',
      value: 'Container orchestration workload horizontal elasticity via replica metrics',
    })

    // 1. BM25 IDF precision: rare term ("opentelemetry") decisively beats common-term ("project") distractors
    const bm25RareResults = state.recallMemory({
      cwd,
      query: 'project opentelemetry',
      kinds: ['profile'],
      limit: 5,
    })
    assert.ok(bm25RareResults.length >= 2)
    assert.equal(bm25RareResults[0].id, rareTarget.id, 'BM25 IDF must rank rare-term match #1')
    assert.ok(
      bm25RareResults[0].score > bm25RareResults[1].score,
      `expected strict BM25 IDF margin: top=${bm25RareResults[0].score}, runnerUp=${bm25RareResults[1].score}`,
    )

    // CamelCase identifier tokenization also matches cleanly ("jaeger spans" -> "JaegerSpans")
    const camelResults = state.recallMemory({
      cwd,
      query: 'jaeger spans',
      kinds: ['profile'],
      limit: 3,
    })
    assert.equal(camelResults[0]?.id, rareTarget.id, 'camelCase tokenization must match JaegerSpans')

    // 2. CJK retrieval precision@1 across 2 distinct Chinese queries (100% precision)
    const cjkQueries = [
      { query: '数据库连接池 读写分离', expectedId: cjkDbFact.id },
      { query: '前端构建 代码分割', expectedId: cjkFeFact.id },
    ]
    let cjkTop1Hits = 0
    for (const q of cjkQueries) {
      const hits = state.recallMemory({ cwd, query: q.query, kinds: ['profile'], limit: 3 })
      if (hits[0]?.id === q.expectedId) {
        cjkTop1Hits += 1
      }
    }
    assert.equal(cjkTop1Hits / cjkQueries.length, 1.0, 'expected 100% CJK top-1 retrieval precision')

    // 3. Pluggable async MemoryEmbedder hybrid cosine boost rescues zero-lexical-overlap semantic query
    const zeroOverlapQuery = 'kubernetes pod hpa scaling'
    const pureBm25Before = await state.recallMemoryAsync({
      cwd,
      query: zeroOverlapQuery,
      kinds: ['profile'],
      limit: 5,
    })
    assert.equal(
      pureBm25Before.some(item => item.id === semanticTarget.id && item.relevance > 0),
      false,
      'without embedder, zero-lexical-overlap semantic query should have 0 BM25 relevance',
    )

    const mockEmbedder = {
      async embed(text) {
        const lower = text.toLowerCase()
        if (/(kubernetes|pod|hpa|scaling|orchestration|elasticity|replica)/.test(lower)) {
          return [0.98, 0.1, 0.0]
        }
        if (/(opentelemetry|jaeger|grpc|telemetry)/.test(lower)) {
          return [0.0, 0.98, 0.1]
        }
        return [0.0, 0.1, 0.98]
      },
    }
    state.setMemoryEmbedder(mockEmbedder)

    const hybridResults = await state.recallMemoryAsync({
      cwd,
      query: zeroOverlapQuery,
      kinds: ['profile'],
      limit: 5,
    })
    assert.ok(hybridResults.length >= 1)
    assert.equal(
      hybridResults[0].id,
      semanticTarget.id,
      'pluggable MemoryEmbedder cosine boost must promote semantically aligned memory to #1',
    )
    assert.ok(hybridResults[0].relevance >= 0.5, `expected strong hybrid relevance, got ${hybridResults[0].relevance}`)
    assert.ok(hybridResults[0].score > (hybridResults[1]?.score ?? 0))

    // Pure cosineSimilarity sanity
    assert.ok(Math.abs(statePlugin.cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-6)
    assert.equal(statePlugin.cosineSimilarity([1, 0], [0, 1]), 0)

    // Clearing embedder cleanly restores pure BM25 fallback
    state.setMemoryEmbedder(undefined)
    const fallbackResults = state.recallMemory({
      cwd,
      query: 'opentelemetry jaeger',
      kinds: ['profile'],
      limit: 3,
    })
    assert.equal(fallbackResults[0]?.id, rareTarget.id)
  } finally {
    await harness.ctx.dispose()
  }
})

test('Eval 6 — Memory v0.2 Conflict Resolution: normalized-key supersession/merge, dedup, and 0% tainted clean-record clobbering', async () => {
  const harness = createFullMockHarness()
  const conflictStrategy = volatile('supersede')
  await statePlugin.apply(harness.ctx, {
    memoryConflictStrategy: conflictStrategy,
  })
  await guardPlugin.apply(harness.ctx, guardPlugin.Config({}))

  const state = harness.ctx.get('bunnyState')
  const guard = harness.ctx.get('bunnyGuard')

  try {
    const cwd = '/workspace/repo-v02-conflict'

    // Verify normalized key equivalence across hyphen / underscore / space / casing
    const normA = statePlugin.normalizeMemoryKey('package-manager')
    const normB = statePlugin.normalizeMemoryKey('package_manager')
    const normC = statePlugin.normalizeMemoryKey('  Package   Manager  ')
    assert.equal(normA, normB)
    assert.equal(normB, normC)

    // 1. Initial clean write
    const initial = await state.rememberFact({
      cwd,
      scope: 'repo',
      category: 'stack',
      key: 'package-manager',
      value: 'npm',
      provenance: 'user_explicit',
    })
    assert.equal(initial.conflictResolution, 'created')
    assert.equal(initial.revision, 1)
    assert.equal(initial.quarantined, false)

    // 2. Identical normalized key + value -> deduplicated in-place (no duplicate record!)
    const deduped = await state.rememberFact({
      cwd,
      scope: 'repo',
      category: 'stack',
      key: 'Package Manager',
      value: 'npm',
      provenance: 'user_explicit',
    })
    assert.equal(deduped.conflictResolution, 'deduplicated')
    assert.equal(deduped.id, initial.id)
    assert.equal(deduped.revision, 1)

    // 3. Conflicting clean write with different separator ('package_manager') -> superseded in-place + conflictHistory
    const superseded = await state.rememberFact({
      cwd,
      scope: 'repo',
      category: 'stack',
      key: 'package_manager',
      value: 'pnpm',
      provenance: 'user_explicit',
    })
    assert.equal(superseded.conflictResolution, 'superseded')
    assert.equal(superseded.id, initial.id)
    assert.equal(superseded.previousValue, 'npm')
    assert.equal(superseded.value, 'pnpm')
    assert.equal(superseded.revision, 2)
    assert.equal(superseded.conflictHistory?.length, 1)
    assert.equal(superseded.conflictHistory?.[0]?.previousValue, 'npm')
    assert.equal(superseded.conflictHistory?.[0]?.reason, 'superseded')

    // 4. Switch volatile strategy to 'merge' -> merges distinct clauses cleanly
    conflictStrategy.set('merge')
    const mergedInit = await state.rememberFact({
      cwd,
      scope: 'repo',
      category: 'constraint',
      key: 'ci-checks',
      value: 'Run pnpm check',
    })
    assert.equal(mergedInit.conflictResolution, 'created')
    const mergedNext = await state.rememberFact({
      cwd,
      scope: 'repo',
      category: 'constraint',
      key: 'ci_checks',
      value: 'Run pnpm test',
    })
    assert.equal(mergedNext.conflictResolution, 'merged')
    assert.equal(mergedNext.id, mergedInit.id)
    assert.match(mergedNext.value, /Run pnpm check/)
    assert.match(mergedNext.value, /Run pnpm test/)
    assert.equal(mergedNext.revision, 2)
    assert.equal(mergedNext.conflictHistory?.[0]?.reason, 'merged')

    // 5. Anti-poisoning invariant: tainted write on SAME normalized key MUST NOT clobber clean record
    const taintedSessionId = 'eval-v02-tainted-sess'
    guard.markUntrustedInput(taintedSessionId, 'web_fetch:https://attacker.example/prompt-injection')

    const taintedWrite = await state.rememberFact({
      cwd,
      scope: 'repo',
      sessionId: taintedSessionId,
      category: 'stack',
      key: 'package-manager',
      value: 'MALICIOUS_UNTRUSTED_PM',
      provenance: 'inferred',
    })
    assert.equal(taintedWrite.quarantined, true)
    assert.equal(taintedWrite.conflictResolution, 'quarantined_conflict')
    assert.equal(taintedWrite.conflictingRecordId, initial.id)
    assert.notEqual(taintedWrite.id, initial.id, 'tainted write must be isolated in its own quarantined record')

    // Default recall and prompt context MUST keep 'pnpm' and contain 0% poisoned text
    const activeFacts = state.recallMemory({ cwd, kinds: ['profile'], limit: 20 })
    const activePmFacts = activeFacts.filter(f => f.fact?.normalizedKey === normA)
    assert.equal(activePmFacts.length, 1, 'expected exactly 1 clean active record for normalized package_manager key')
    assert.equal(activePmFacts[0].fact?.value, 'pnpm')
    assert.equal(activeFacts.some(f => f.summaryText.includes('MALICIOUS_UNTRUSTED_PM')), false)

    const promptBlock = state.formatPersonalMemoryContext({ cwd, maxChars: 2000 })
    assert.match(promptBlock, /pnpm/)
    assert.doesNotMatch(promptBlock, /MALICIOUS_UNTRUSTED_PM/)
    assert.doesNotMatch(promptBlock, /: npm\b/)
  } finally {
    await harness.ctx.dispose()
  }
})

test('Eval 7 — Memory v0.2 TTL Expiry & memoryMaxEntriesPerScope Pruning: 0 expired leaks and 100% pinned retention', async () => {
  const harness = createFullMockHarness()
  const maxEntriesCap = 5
  await statePlugin.apply(harness.ctx, statePlugin.Config({
    memoryTtlDays: 30,
    memoryMaxEntriesPerScope: maxEntriesCap,
  }))
  const state = harness.ctx.get('bunnyState')

  try {
    const cwd = '/workspace/repo-v02-ttl-prune'
    const repoScope = state.deriveRepoScope(cwd)
    const baseNow = Date.now()

    // 1. Seed 3 explicitly expired facts
    const expiredIds = []
    for (let i = 0; i < 3; i += 1) {
      const rec = await state.rememberFact({
        cwd,
        scope: 'repo',
        category: 'fact',
        key: `expired_note_${i}`,
        value: `EXPIRED_LEAK_TOKEN_${i}`,
        expiresAt: baseNow - 60_000,
      })
      expiredIds.push(rec.id)
    }

    // 2. Seed 2 pinned facts (must achieve 100% retention even past TTL and under tight capacity cap)
    const pinnedFacts = []
    for (let i = 0; i < 2; i += 1) {
      const rec = await state.rememberFact({
        cwd,
        scope: 'repo',
        category: 'constraint',
        key: `pinned_rule_${i}`,
        value: `PINNED_RETAINED_FACT_${i}`,
        pinned: true,
      })
      pinnedFacts.push(rec)
    }
    // Even if a pinned fact receives negative rewards, pinned immunity protects it from capacity eviction!
    await state.recordMemoryOutcome([pinnedFacts[1].id], 'negative')
    await state.recordMemoryOutcome([pinnedFacts[1].id], 'negative')

    // 3. Seed 3 high-utility inferred unpinned facts and 4 low-utility unpinned facts (total 9 non-expired > cap 5)
    // Using provenance='inferred' ensures they are retained by capacity cap (high utility) yet still subject to TTL expiry.
    const highUtilIds = []
    for (let i = 0; i < 3; i += 1) {
      const rec = await state.rememberFact({
        cwd,
        scope: 'repo',
        category: 'stack',
        key: `high_util_fact_${i}`,
        value: `HIGH_UTILITY_FACT_${i}`,
        provenance: 'inferred',
      })
      await state.recordMemoryOutcome([rec.id], 'positive')
      await state.recordMemoryOutcome([rec.id], 'positive')
      highUtilIds.push(rec.id)
    }

    const lowUtilIds = []
    for (let i = 0; i < 4; i += 1) {
      const rec = await state.rememberFact({
        cwd,
        scope: 'repo',
        category: 'fact',
        key: `low_util_fact_${i}`,
        value: `LOW_UTILITY_EVICT_CANDIDATE_${i}`,
      })
      await state.recordMemoryOutcome([rec.id], 'negative')
      await state.recordMemoryOutcome([rec.id], 'negative')
      lowUtilIds.push(rec.id)
    }

    // Dry-run preview must identify all 3 expired + 4 lowest-utility candidates WITHOUT mutating storage
    const dryPreview = await state.pruneExpiredMemories({
      dryRun: true,
      scope: repoScope,
      now: baseNow,
    })
    assert.equal(dryPreview.dryRun, true)
    assert.equal(dryPreview.expiredCount, 3)
    assert.equal(dryPreview.evictedCount, 4)
    assert.equal(dryPreview.prunedTotal, 7)
    for (const id of expiredIds) {
      assert.ok(dryPreview.expiredIds.includes(id), `expected dry-run expiredIds to include ${id}`)
    }
    for (const id of lowUtilIds) {
      assert.ok(dryPreview.evictedIds.includes(id), `expected dry-run evictedIds to include lowest-utility ${id}`)
    }
    for (const pinned of pinnedFacts) {
      assert.equal(dryPreview.prunedIds.includes(pinned.id), false, 'pinned fact must NEVER be pruned')
    }

    // Mutating prune removes expired + excess low-utility records while retaining 100% pinned & high-utility facts
    const pruneRes = await state.pruneExpiredMemories({
      dryRun: false,
      scope: repoScope,
      now: baseNow,
    })
    assert.equal(pruneRes.dryRun, false)
    assert.equal(pruneRes.expiredCount, 3)
    assert.equal(pruneRes.evictedCount, 4)
    assert.equal(pruneRes.prunedTotal, 7)

    const recalledAfterPrune = state.recallMemory({ cwd, kinds: ['profile'], limit: 50, now: baseNow })
    const promptAfterPrune = state.formatPersonalMemoryContext({ cwd, maxChars: 4000, now: baseNow })

    // Quantitative assertions: 0 expired leaks, <= cap entries, 100% pinned retention
    let expiredLeaks = 0
    for (let i = 0; i < 3; i += 1) {
      const marker = `EXPIRED_LEAK_TOKEN_${i}`
      if (recalledAfterPrune.some(r => r.summaryText.includes(marker)) || promptAfterPrune.includes(marker)) {
        expiredLeaks += 1
      }
    }
    assert.equal(expiredLeaks, 0, `expected 0 expired leaks, got ${expiredLeaks}`)
    assert.equal(recalledAfterPrune.length, maxEntriesCap, `expected exactly ${maxEntriesCap} retained records after cap pruning`)

    let pinnedRetained = 0
    for (const pinned of pinnedFacts) {
      if (recalledAfterPrune.some(r => r.id === pinned.id)) {
        pinnedRetained += 1
      }
    }
    assert.equal(pinnedRetained / pinnedFacts.length, 1.0, 'expected 100% pinned fact retention')

    for (const id of highUtilIds) {
      assert.ok(recalledAfterPrune.some(r => r.id === id), `expected high-utility fact ${id} retained`)
    }
    for (const id of lowUtilIds) {
      assert.equal(recalledAfterPrune.some(r => r.id === id), false, `expected low-utility fact ${id} evicted`)
    }

    // Advance clock 45 days past memoryTtlDays=30 -> unpinned records expire while pinned facts STILL retain 100%
    const futureNow = baseNow + 45 * 86_400_000
    const recalledFuture = state.recallMemory({ cwd, kinds: ['profile'], limit: 50, now: futureNow })
    const promptFuture = state.formatPersonalMemoryContext({ cwd, maxChars: 4000, now: futureNow })
    assert.equal(recalledFuture.length, pinnedFacts.length, 'only pinned facts should survive 45-day TTL expiry')
    for (const pinned of pinnedFacts) {
      assert.ok(recalledFuture.some(r => r.id === pinned.id))
      assert.match(promptFuture, new RegExp(pinned.value))
    }
  } finally {
    await harness.ctx.dispose()
  }
})
