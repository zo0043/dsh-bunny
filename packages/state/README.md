# @dsh-bunny/state

Durable Work Ledger, KV-cache-aware `0.6E` early soft compaction with NOOA context offload/recall, and Three-Tier Personal Memory v0.2 (hybrid BM25 + pluggable dense embeddings, normalized-key conflict supersession/merge, TTL & capacity pruning, MemRL utility ranking, and taint-aware quarantine) for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

- **Cordis Plugin ID:** `bunny-state`
- **Provided Service:** `ctx.bunnyState`
- **DSH Compatibility:** `>=0.3.0-rc.3 <0.5.0` (DSH 0.3 & DSH 0.4)

## Installation

Install the full suite via `@dsh-bunny/bundle` (recommended):

```bash
dsh plugin --profile bunny add @dsh-bunny/bundle
```

Or install this package standalone:

```bash
dsh plugin --profile bunny add @dsh-bunny/state
```

## Capabilities & Extension Points

- **Durable Storage Domains:** `bunny_work_ledger`, `bunny_context_artifacts`, `bunny_personal_memory`
- **Tools (`host: 'independent'`):**
  - `bunny_ledger_update`, `bunny_ledger_read`
  - `bunny_context_offload`, `bunny_context_recall`
  - `bunny_memory_remember`, `bunny_memory_recall`, `bunny_memory_forget`, `bunny_memory_approve_quarantined`, `bunny_memory_prune`
- **Personal Memory v0.2:**
  - **Hybrid BM25 + Pluggable Embeddings:** Zero-dependency BM25 (`k1=1.2`, `b=0.75`, English/camelCase/snake_case + CJK unigrams/bigrams) blended with an optional `MemoryEmbedder` (`setMemoryEmbedder`, `memoryEmbeddingWeight`, `cosineSimilarity`), falling back cleanly to deterministic pure BM25 offline.
  - **Normalized-Key Conflict Resolution:** Deduplicates, supersedes (`memoryConflictStrategy: 'supersede'`), or merges (`'merge'`) clean conflicts across separator variants (e.g. `package-manager` vs `package_manager`) with bounded `conflictHistory` (last 5). Tainted writes NEVER overwrite or supersede clean active records (`conflictResolution: 'quarantined_conflict'`).
  - **TTL Decay & Capacity Pruning:** Enforces explicit `ttl_days`/`expiresAt`, default `memoryTtlDays`, and per-scope `memoryMaxEntriesPerScope` lowest `utility * recency` eviction while preserving `pinned: true` and high-utility `user_explicit` facts; lazily prunes on recall/prompt injection and exposes `bunny_memory_prune` (`dry_run: true` safe L0 preview vs human-confirmed mutating prune, hard-denied for delegated subagents).
- **Prompt Sections & Hooks:** `bunny:work-ledger`, `bunny:personal-memory`, `agent/pre-step` (`0.6E` hysteresis soft compaction), `tools/post-execute` (automatic evidence capture & `mutationRevision` tracking)
- **Live Settings:** All runtime thresholds and toggles (including `memoryTtlDays`, `memoryMaxEntriesPerScope`, `memoryEmbeddingWeight`, and `memoryConflictStrategy`) carry Schemastery `.volatile()` for zero-remount tuning in DSH Settings.

## License

MIT — see [LICENSE](./LICENSE).
