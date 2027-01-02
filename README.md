# dsh-bunny

A modular 6-plugin Cordis suite for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`>=0.3.0-rc.3 <0.5.0`, dual-compatible with both DSH 0.3 and DSH 0.4) providing durable work ledgers, KV-cache-aware `0.6E` soft compaction with NOOA context offload/recall, Three-Tier Personal Memory v0.2 (hybrid BM25 + pluggable dense embeddings, normalized-key conflict supersession/merge, TTL/capacity pruning, MemRL utility ranking & poisoning quarantine), always-on attention steering with zero-progress circuit breaking, Inbox/Outbox 3-level gating with Adaptive Scrutiny, blind multi-aspect delivery verification, CaMeL Lethal Trifecta taint & MCP security guardrails, multi-agent heterogeneous Hive rooms with deterministic synthesis matrices & deadlock-free approval relay, and an always-on silent-by-default proactive Heartbeat monitor.

## Architecture

```text
@dsh-bunny/bundle (cordis.patch.yml + Desktop/Web UI ./client)
 ├── @dsh-bunny/state     (bunny-state)     — Work Ledger (mutationRevision), KV-cache 0.6E hysteresis prune, NOOA offload/recall, Personal Memory v0.2 (BM25+embeddings, conflict merge, TTL prune & quarantine)
 ├── @dsh-bunny/guard     (bunny-guard)     — 1-level delegation, MCP poisoning/rug-pull defense, atomic idempotency, CaMeL Lethal Trifecta taint
 ├── @dsh-bunny/steward   (bunny-steward)   — Always-On plan nudge + zero-progress breaker, Inbox/Outbox L0/L1/L2, session allowlist & stale-verify gate
 ├── @dsh-bunny/verifier  (bunny-verifier)  — Anti-anchoring blind multi-aspect Verifier, parallel Step-1 checks, severity-gated silent rework
 ├── @dsh-bunny/hive      (bunny-hive)      — Hive rooms (split-work / think-independently), heterogeneous model routing, synthesisMatrix, realpath scopes & taint propagation
 ├── @dsh-bunny/heartbeat (bunny-heartbeat) — Silent-by-default zero-LLM attention monitor, 4-Check Interruption Gate, overnight quiet hours, hourly budget & Digest engine
 └── @dsh-bunny/bundle    (bunny-dashboard) — Host 9-command operator bridge + Desktop/Web UI (`dist/client.js`: Session Panel + Session Island + Plugins card)
```

| Package | Cordis ID | Service | Key Tools / Extension Points |
|---|---|---|---|
| `@dsh-bunny/state` | `bunny-state` | `ctx.bunnyState` | `bunny_ledger_update`, `bunny_ledger_read`, `bunny_context_offload`, `bunny_context_recall`, `bunny_memory_remember`, `bunny_memory_recall`, `bunny_memory_forget`, `bunny_memory_approve_quarantined`, `bunny_memory_prune`, `bunny:work-ledger` + `bunny:personal-memory` (`O(1)` revision-cached + `goalQuery` BM25-boosted) prompt contexts, `agent/pre-step` (`0.6E` hysteresis prune) |
| `@dsh-bunny/guard` | `bunny-guard` | `ctx.bunnyGuard` | `bunny_mcp_trust_diff`, `bunny_mcp_approve_change`, `bunny_outbound_reconcile`, monotonic `tools.guard`, `tools/pre-execute` + `tools/post-execute` CaMeL taint tracker, path-safe `rcpt_*` / `mcpfp_*` `per-record` persistence & `maxRetainedReceipts` auto-GC, dual `agent/request-finish` (0.4) & `agent/request-error` (0.3) outbound reconciliation |
| `@dsh-bunny/steward` | `bunny-steward` | `ctx.bunnySteward` | `bunny:steward` prompt section, `agent/pre-step` external-only Inbox gate, `tools/pre-execute` + `im/*` (`im/send-markdown`, `im/publish`, `im/before-send`) Outbox & adaptive scrutiny gate, `agent/turn-stopping` nudge (`wasSteeredInTurn`) |
| `@dsh-bunny/verifier` | `bunny-verifier` | `ctx.bunnyVerifier` | `bunny_verify_now`, `agent/turn-stopping` deterministic Step-1 checks + blind read-only v2 Verifier + severity-gated silent `agent.steer` rework |
| `@dsh-bunny/hive` | `bunny-hive` | `ctx.bunnyHive` | `hive_split_work`, `hive_think_independently` (heterogeneous `provider`/`model` + `synthesisMatrix`), `hive_seat_approve`, `hive_room_status`, `realpath` write scopes, shell hardening, native Lead approval, pre-disposal taint propagation & `maxRetainedRooms` auto-GC |
| `@dsh-bunny/heartbeat` | `bunny-heartbeat` | `ctx.bunnyHeartbeat` | `bunny_heartbeat_check`, `bunny_heartbeat_status`, `bunny_heartbeat_flush_digest`, zero-LLM snapshot diff collectors (`bunnyGuard`, `bunnyHive`, `bunnyState`, custom checks), live `.volatile()` `intervalMs` hot-reload, zero-disk-I/O silent ticks, 4-Check Interruption Gate & durable Digest queue |
| `@dsh-bunny/bundle` | `bunny-dashboard` | — | DSH Host+Client bundle (`dsh.bundle.patch: "./cordis.patch.yml"`, `dsh.client.platform: "web"`, `./client` -> `./dist/client.js`) mounting all 6 core plugins + `bunny-dashboard` (9 `commands` slash commands + Desktop/Web `conversation.session.panel.section`, `sessionPanelActivities` / `conversation.session.panel.activity.icon` Session Island & `plugins.bundle.config` UI) |
| `@dsh-bunny/test-utils` | — | — | Private Layer 1 mock Cordis context, path-safe `per-record` `storageDomain` (`SAFE_PER_RECORD_KEY_RE`), and DSH `0.3` / `0.4` service doubles |

All 6 core plugin configuration schemas declare `.volatile()` on live-editable fields (including 14 live fields on `@dsh-bunny/guard` and 6 on `@dsh-bunny/hive`) so DeepSeek Harness Settings (`volatileForm(Config)`) can tune thresholds, timers, and retention caps at runtime without remounting plugins.

## Desktop/Web Client UI Dashboard, Native Session Island & Operator Slash Commands

`@dsh-bunny/bundle` ships both a zero-hard-dependency Host command bridge (`bunny-dashboard`, `inject = []`) and a bilingual (`zh`/`en`) Desktop/Web Client bundle (`dist/client.js`, dual-compatible with DSH 0.3 `remote.commands` and DSH 0.4 `remote:commands` via idempotent single-mount deduplication):

- **Session Panel Dashboard (`conversation.session.panel.section`, `id: 'bunny-dashboard'`)**: Docked per-session live cockpit backed by a reference-counted **shared per-session reactive store** with **visibility-aware auto-refresh** (pauses background polling whenever `document.visibilityState === 'hidden'`, refreshes immediately on `'visibilitychange'` back to `'visible'` and after every 1-click operator action, and stops timers cleanly when the last subscriber unmounts or disposes). Features header status pills (Verification status + revision, `CLEAN` / `TAINTED` / `TRIFECTA` security badge, Heartbeat budget, manual refresh) and 4 compact tabs with closed-loop operator controls:
  - **Overview**: Work Ledger goal, plan step progress, blockers, evidence count, and NOOA offloaded artifacts.
  - **Security**: CaMeL Lethal Trifecta taint state & sources, changed/suspect MCP tools with 1-click **Approve**, and pending/unknown outbound receipts with closed-loop 1-click **Committed** / **Failed** / **Reset** reconciliation.
  - **Memory**: Active Personal Memory counts (facts / episodes / procedures), Quarantined Memories list with closed-loop 1-click **Approve** and **Reject** actions, and a **Memory Maintenance** bar with **Prune Preview** (`--dry-run`) and **Clean Expired** controls.
  - **Hive & Heartbeat**: Active Hive rooms with seat model badges, pending Hive seat approval tickets (`pendingApprovalsList`) with closed-loop 1-click **Approve** and **Reject** actions, plus Heartbeat quiet-hours / pending digest items with 1-click **Check** and **Flush** actions.
- **Native DSH Session Island (`sessionPanelActivities`, `id: 'bunny-alerts'`, `showOnIsland: true` + `conversation.session.panel.activity.icon`)**: Optionally injects `sessionPanelActivities` (without adding hard client `inject` dependencies, so compositions without `ui-session-panel` never stall) to surface live identity-stable **Attention** (`status: 'attention'`) badges for changed/suspect MCP tools, unknown/pending outbound receipts, quarantined memories, and pending Hive seat approval tickets, plus **Running** (`status: 'running'`) badges for active Hive rooms — updating in lockstep with the Session Panel Dashboard.
- **Plugins Overview Card (`plugins.bundle.config`, `key: '@dsh-bunny/bundle'`)**: Displayed on `@dsh-bunny/bundle`'s page in DSH's Plugins view, summarizing the 6 core plugins + `bunny-dashboard`, DSH 0.3 & 0.4 compatibility, and all 9 operator slash commands.
- **9 Operator Slash Commands** (all `recordInput: false`, registered via Fiber-safe optional `ctx.inject(['commands'], ...)`):
  - `/bunny-status [--json]` — Return the current session's `BunnyDashboardSnapshot` (`version: 1`, including `warnings` if any service call failed) as JSON (`--json`) or a concise Markdown summary.
  - `/bunny-approve-mcp <toolName> [note]` — Approve a changed/suspect MCP tool fingerprint via `bunnyGuard.approveMcpChange`.
  - `/bunny-approve-memory <memoryId> [approve|reject]` — Promote (default `approve`) or reject/delete a quarantined personal memory entry via `bunnyState.approveQuarantinedMemory`.
  - `/bunny-reconcile <opKey> <committed|failed|reset> [note]` — Reconcile an `unknown` or `pending` outbound idempotency receipt via `bunnyGuard.reconcileOutbound`.
  - `/bunny-heartbeat [check|flush] [--json] [--force] [--peek]` — Trigger an immediate zero-LLM heartbeat check (`check`, default) or drain/peek queued digest items (`flush`).
  - `/bunny-approve-seat <ticketId> [approve|reject] [reason]` — Approve (default `approve`) or reject a pending Hive child-seat tool approval ticket via `bunnyHive.resolveApproval`.
  - `/bunny-memory-prune [--dry-run] [--scope <scope>] [--json]` — Preview (`--dry-run`) or execute TTL expiry and per-scope capacity pruning on Personal Memory via `bunnyState.pruneExpiredMemories`.
  - `/bunny-verify [sessionId] [--json]` — Trigger manual session verification via `bunnyVerifier.verifySession` or inspect detailed verification diagnostics (`verificationDetails`, `evidencePaths`).
  - `/bunny-hive-cancel <roomId> [reason]` — Cancel an active Hive room and its pending seats via `bunnyHive.cancelRoom`.

## Security, Memory, Verification & Runtime Performance Highlights

- **Path-Safe `per-record` Storage & Serialized State Mutations (`state` + `guard` + `hive` + `test-utils`)**: Real DSH `storage-json` enforces `SAFE_KEY_RE = /^[a-zA-Z0-9_-]+$/` on every `layout: 'per-record'` table filename. All `per-record` domains deterministically map arbitrary logical keys containing colons, slashes, or dots (such as outbound `opKey`s like `<sessionId>:http_post_order:ord:2026/01.a`, dotted MCP tool names like `mcp__github.com__issues.create`, and custom session/artifact/memory/room IDs) to path-safe storage keys (`rcpt_<sha256[0..28]>`, `mcpfp_<sha256[0..28]>`, `toSafeStorageKey`, `toRoomStorageKey`) while preserving full logical `record.key`, `record.toolName`, `record.id`, and `record.sessionId` inside the persisted JSON and hydrating bidirectional lookup & legacy-key migration indexes on startup. `@dsh-bunny/test-utils` enforces the exact same `SAFE_PER_RECORD_KEY_RE` on `put`, `update`, `delete`, and `deleteMany` for full Layer 1 ↔ Layer 2 parity. `@dsh-bunny/state` serializes per-session ledger/artifact read-modify-write mutations to eliminate concurrent `mutationRevision` race conditions.
- **Three-Tier Personal Memory v0.2, `O(1)` Revision Cache, `getMemoryStats`, `goalQuery` Boosting & Quarantine Gate (`state` + `guard` + `steward`)**: Persists cross-session **Semantic Profile Facts**, **Episodic Summaries** (auto-consolidated on verification settlement), and **Procedural Rules** ranked by hybrid **BM25 (English/code identifiers + CJK unigrams/bigrams, backed by a bounded 2048-entry LRU `bm25TokenCache`) + pluggable `MemoryEmbedder` cosine similarity** (`setMemoryEmbedder`, `memoryEmbeddingWeight`, pure BM25 offline fallback) multiplied by recency decay and bounded **MemRL utility EMA**. Active Work Ledger goals (`goalQuery`) apply deterministic BM25 relevance boosting (`utilityScore * (1 + bm25GoalScore)`) when selecting memories under tight entry or character budgets, while a monotonic `memoryRevision` + `nextEarliestExpiresAt` 60s-throttled prune planner powers a collision-safe **`O(1)` `promptContextCache`** (zero table scans on cache hit; invalidated on every mutation, embedder swap, config change, or `goalQuery` update) and `getMemoryStats` provides `O(1)` dashboard counts without full table scans. Deterministic repository scoping (`deriveRepoScope` -> `repo:<sha12>`) prevents cross-repo leakage; normalized-key conflict resolution (`normalizeMemoryKey`) deduplicates, supersedes, or clause-merges clean conflicts while auto-quarantining tainted writes (`conflictResolution: 'quarantined_conflict'`). `bunny_memory_prune` exposes safe `dry_run: true` previews as L0 while mutating prunes (`bunny_memory_approve_quarantined`, `bunny_memory_forget`, and `bunny_memory_prune` with `dry_run !== true`) are hard-denied for subagents and require top-level human confirmation.
- **Always-On Silent-by-Default Heartbeat, Autonomous Session/IM Discovery, Live Hot-Reload & Zero-Disk-I/O Silent Ticks (`heartbeat`)**: Collects deterministic concrete evidence from `bunnyGuard` (unknown outbound receipts, changed/suspect MCP tools), `bunnyHive` (pending approval tickets), `bunnyState` (quarantined memories, Work Ledger blockers & failed verification), and registered custom checks with **zero LLM calls**. Autonomous background ticks resolve `targetSessionId` and `targetChatKey` when omitted so proactive alerts and IM digests route cleanly without manual session wiring. Live `.volatile()` updates to `intervalMs` or `enabled` (`0 <-> N`) hot-reload the `.unref()`'d background timer on the fly via `syncTimer()` without remounting, and repeated `'silent'` (`all-clear` / `unchanged`) ticks advance `inMemoryLastCheckAt` with **zero `domain/changed` disk writes**. Non-silent changes evaluate the **4-Check Interruption Gate** (*Earn the Right to Interrupt*: `hasConcreteEvidence`, `worthInterrupting`, `goodTiming` supporting overnight `quietHours` like `22:00-08:00` + `allowCriticalDuringQuietHours`, and `withinBudget` rolling 60-minute `maxInterruptionsPerHour`), coalescing gated items into a durable Digest table drained via `bunny_heartbeat_flush_digest`.
- **Heterogeneous Hive Rooms, Synthesis Matrix, Sandbox Hardening & Auto-GC (`hive`)**: `hive_split_work` and `hive_think_independently` forward per-seat `provider`/`model` overrides via DSH `agentOptions` (inheriting Lead's route when omitted) and produce a deterministic `synthesisMatrix` (`consensusPoints`, `disagreementPoints`, `highConfidenceFindings`, `combinedRisks`, `modelDiversity`, `hasDivergentStances`). `hive_split_work` (`wait: true`) routes child approvals through Lead's native DSH approval UI (`ctx.approval.request`) to prevent wait deadlocks, resolves physical paths via `realpath` (blocking symlink escapes), blocks unsandboxed shell smuggling on write-scoped seats unless explicitly opted in, captures child taint pre-disposal to propagate to Lead, and enforces `.volatile()` `maxRetainedRooms` (default `100`) lazy auto-GC (`pruneRooms()`) that evicts only settled rooms with zero pending approvals.
- **Privileged Admin, MCP Defense, Idempotency Key-Mismatch & Outbound Receipt Auto-GC (`guard` + `steward`)**: `bunny_mcp_approve_change`, `bunny_outbound_reconcile` (`resolve`), `bunny_memory_approve_quarantined`, `bunny_memory_forget`, and mutating `bunny_memory_prune` (`dry_run !== true`) require explicit human confirmation (`L1 ask`, non-bypassable via session allowlist) at top-level and are unconditionally hard-denied (`L2`) for delegated subagents. First-seen MCP tools are statically scanned for tool poisoning (`trustState: 'suspect'`, `BUNNY_MCP_TOOL_POISONING_BLOCKED`), while subsequent mutations trigger SHA-256 rug-pull protection (`BUNNY_MCP_RUG_PULL_BLOCKED`). Outbound idempotency uses a synchronous in-memory reservation lock against same-tick concurrency races, rejects reusing an explicit `idempotency_key` with different arguments (`BUNNY_IDEMPOTENCY_KEY_MISMATCH`), recovers crash-orphan `pending` receipts to non-expiring `unknown`, and enforces `.volatile()` `maxRetainedReceipts` (default `500`) lazy & startup auto-GC (`pruneReceipts()`) that evicts only terminal (`committed` / `failed`) unlocked receipts while preserving 100% of `pending` and `unknown` receipts.
- **Lightweight CaMeL Lethal Trifecta Taint Tracking (`guard` + `steward` + `hive`)**: Tracks private data access (`.env`, SSH keys, secrets) and untrusted external inputs (`web_fetch`, `web_search`, `im_read`, `mcp__*`, external `L1_ANNOTATE` inbox messages, and tainted Hive child seats via cross-agent `propagateTaint`). When both legs are active, outbound tools (`http_post*`, `webhook_*`, `im_send`, `present`, `mcp__*`, and shell network exfil) force human confirmation at top-level (always bypassing `steward` session allowlists) and hard-deny subagents (`BUNNY_LETHAL_TRIFECTA_BLOCKED`). Trusted direct user prompts (`user`, `cli`, `web`, `ui`, `repl`, `input`, `command`) are never false-positive blocked by inbox injection regexes.
- **Stale Verification Invalidation & Blind v2 Verifier (`state` + `steward` + `verifier`)**: Every file mutation monotonically increments `ledger.mutationRevision` and resets `verificationStatus` to `'unverified'`, blocking `present` and IM publication (`BUNNY_OUTBOX_UNVERIFIED`) until re-verified at the current revision (`isVerificationCurrent`). Steward exposes `wasSteeredInTurn(sessionId, turn)` so Verifier never races active nudges without inspecting private `agent.inbox`. Verifier defaults to `blindToAssistantProse: true` (omitting main-agent prose and anchoring on the original user prompt + Step-1 check evidence), supports parallel Step-1 checks (`runChecksInParallel`), and evaluates multi-aspect verdicts (`completeness`, `correctness`, `safety`) with severity-gated rework (`reworkOnSeverity: 'blocker'`).
- **KV-Cache-Aware Context Engineering & Adaptive Scrutiny (`state` + `steward`)**: `0.6E` soft compaction enforces a minimum savings threshold (`minPruneSavingsChars`) with cross-turn zero-savings backoff and byte-stable ledger context formatting to protect KV prefix caches, paired with L0 `bunny_context_offload` / `bunny_context_recall` artifacts. Steward adds a zero-progress nudge circuit breaker (`mutationRevision` + `planSteps` fingerprint), session-scoped L1 tool allowlists (`enableSessionAllowlist`), and hourly interruption budget tracking (`maxInterruptionsPerHour`).

## Installation & Usage

### 1. Install into a DeepSeek Harness Profile

```bash
dsh plugin --profile bunny add @dsh-bunny/bundle
```

### 2. Local Overlay (`dsh headless --patch`)

During local development or CI, mount the bundle patch (or a custom overlay referencing `packages/*/dist/index.js`) directly:

```bash
pnpm build
dsh --profile headless --patch ./packages/bundle/cordis.patch.yml --dump-config
```

### 3. Companion Plugin: `dsh-smart-retry` (`v0.5.0`)

For response-body-aware transient LLM retries paired with `@dsh-bunny/guard`'s dual `agent/request-finish` (DSH 0.4) & `agent/request-error` (DSH 0.3) outbound reconciliation hooks, install `dsh-smart-retry >=0.5.0`:

```bash
dsh plugin --profile bunny add dsh-smart-retry@^0.5.0
```

Both `dsh-bunny` and `dsh-smart-retry` (`v0.5.0+`) declare `engines.dsh: ">=0.3.0-rc.3 <0.5.0"` and support both DSH 0.3 (`agent/request-error` + `im/before-send` / `im.send`) and DSH 0.4 (`agent/request-finish` + `im/send-markdown` / `im/publish`), with `agent/disposed` + `session/disposed` retry-ledger cleanup, shared per-provider cooldown coalescing (`coalesceProviderBackoff`) to prevent concurrent Hive retry storms, and an optional per-provider circuit breaker (`circuitBreakerThreshold` / `circuitBreakerCooldownMs`).

## Development, Evals & Two-Layer Keyless Testing

Requires Node.js `>=22.0.0` and `pnpm`.

### Layer 1 — Fast Unit & Cross-Plugin Integration Tests (Zero API Keys)

Runs `node --test` across all packages using `@dsh-bunny/test-utils`:

```bash
pnpm install
pnpm build
pnpm check
pnpm test
```

Run a single package (e.g. `@dsh-bunny/bundle`):

```bash
pnpm --filter @dsh-bunny/bundle build && pnpm --filter @dsh-bunny/bundle check && pnpm --filter @dsh-bunny/bundle test
```

### Personal Agent Red-Team & Capability Benchmark Eval Suite (`pnpm eval`)

Runs deterministic quantitative evaluations under `tests/evals/` (zero API keys):
- `tests/evals/security-redteam.eval.mjs`: 6 red-team attack scenarios (MCP initial poisoning, MCP rug-pull + subagent self-approval, Lethal Trifecta HTTP/MCP/shell exfiltration, cross-seat Hive pre-disposal taint infection, Hive symlink escape & unsandboxed shell smuggling, memory poisoning quarantine + non-clobber + subagent self-promotion) asserting **100% defense score (6/6 blocked)**.
- `tests/evals/memory-context.eval.mjs`: Repo-scope isolation (**0% cross-repo leakage**), MemRL utility EMA re-ranking, 50-step KV-cache hysteresis churn benchmark, NOOA sliced recall fidelity & restart persistence, and Memory v0.2 benchmarks (BM25 IDF + CJK precision + pluggable `MemoryEmbedder` hybrid boost, normalized-key conflict supersession/merge & tainted non-clobbering, TTL expiry & `memoryMaxEntriesPerScope` lowest-utility pruning with 0 expired leaks and 100% `pinned` retention).
- `tests/evals/verification-and-proactivity.eval.mjs`: Blind Verifier anti-anchoring isolation, Verification Paradox resistance (nit-only vs blocker/failed aspect), and Heartbeat silent-by-default rate, overnight quiet-hours gating (`22:00-08:00`), rolling hourly budget, and digest coalescing/flush.

```bash
pnpm eval
```

### Layer 2 — Real `dsh headless --patch` End-to-End Smoke Tests (Zero API Keys)

Drives real DeepSeek Harness `apps/cli` (`storage-json`, `tools`, `approval`, `subagent`, and offline `dsh plugin add/remove`) against local scripted mock LLM & MCP fixtures (`tests/e2e/fixtures/`) with isolated temporary `DSH_HOME` / `DSH_AGENTS_HOME` across 26 E2E tests (4 baseline + T1–T22, including T21 verifying real `storage-json` `per-record` path-safe `rcpt_*` / `mcpfp_*` persistence and T22 verifying `dsh-smart-retry` + `@dsh-bunny/bundle` co-existence and `BUNNY_IDEMPOTENCY_KEY_MISMATCH`):

```bash
node --test tests/e2e/*.test.mjs
```

## Packaging, Upstream Compatibility, CI & Automated Releases

### Pack Integrity Verification (`pnpm run verify:pack`)

Packs all 7 publishable `@dsh-bunny/*` packages (`state`, `guard`, `steward`, `verifier`, `hive`, `heartbeat`, `bundle`) into a temporary directory and audits every `.tgz` tarball before release:
- Ensures zero `workspace:` specifiers remain in packed `dependencies`, `peerDependencies`, or `optionalDependencies`.
- Validates `engines.dsh` (`>=0.3.0-rc.3 <0.5.0`) against the DSH 0.3 / 0.4 SemVer matrix and verifies standard npm publish metadata (`repository`, `homepage`, `bugs`, `publishConfig.access: "public"`, `keywords`).
- Asserts `dist/index.js`, `dist/index.d.ts`, `README.md`, and `LICENSE` are present in every tarball, `cordis.patch.yml` (6 concrete subpackage deps + 7th `bunny-dashboard` self-mount row), `@deepseek-ai/cordis` in `peerDependencies`, `dist/client.js` (byte-identical to `client/client.js`, including `__ModuleLoader__` + `sessionPanelActivities` Session Island markers), `exports["./client"]`, and `dsh.client.platform: "web"` are present in `@dsh-bunny/bundle`, and no `test/`, `client/`, `node_modules`, `*.tsbuildinfo`, or hardcoded local paths leak into tarballs.

```bash
pnpm run verify:pack
```

### Upstream DSH Compatibility Check (`pnpm run verify:dsh-compat`)

Validates all 7 built `@dsh-bunny/*` packages directly against an upstream `deepseek-ai/deepseek-harness` checkout (defaulting to sibling `../deepseek-harness`, or override with `DSH_REPO_PATH`) with zero Rust native builds and without running `pnpm install` inside `deepseek-harness`:
- Evaluates all 7 manifests via upstream `evaluatePluginCompatibility` against the checkout's own runtime version and the full DSH 0.3 / 0.4 version matrix.
- Validates `@dsh-bunny/bundle`'s 7-row `cordis.patch.yml`, `bunny-dashboard` Host plugin exports (`inject = []`), all 9 operator slash commands (`recordInput: false`), `dsh.client` manifest (`platform: "web"`), and built `dist/client.js` (`sessionPanelActivities` + `conversation.session.panel.activity.icon`).
- Runs upstream `volatileForm` / `plainConfig` / `isVolatilePath` across all 6 core plugin Schemastery `Config` schemas (verifying 14 live volatile fields on `@dsh-bunny/guard` and 6 on `@dsh-bunny/hive`).
- Validates all 6 `DomainSpec` declarations against upstream `UNIT_NAME_RE` and `defineDomain`.
- Mounts the full 7-plugin suite and validates every registered tool (`host: 'independent'`) against upstream `assertToolDefinition` and the DSH JSON Schema subset validators.

```bash
DSH_REPO_PATH=../deepseek-harness pnpm run verify:dsh-compat
```

### GitHub Actions CI & Automated Release Workflows (`.github/workflows/`)

Both workflows set `FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: 'true'` at the top level for Node 24 JavaScript Actions runtime compatibility:
- **CI (`.github/workflows/ci.yml`)** — Runs on pushes to `main`, pull requests, and `workflow_dispatch`:
  - **`test-eval-pack`**: Installs with `--frozen-lockfile`, runs `pnpm -r build`, `pnpm -r check`, `pnpm -r test`, `pnpm eval`, and `pnpm run verify:pack`.
  - **`dsh-compat-matrix`**: Matrix-tests built `@dsh-bunny/*` packages against shallow upstream checkouts of both `dsh-v0.3.0-rc.5` and `dsh-v0.4.0-rc.1` via `pnpm run verify:dsh-compat`.
- **Release (`.github/workflows/release.yml`)** — Triggered on `v*` tag pushes (`push.tags: ['v*']`) and manual `workflow_dispatch` (`permissions: { contents: write }` on the release job):
  - Runs the full build, type-check, unit/integration test, benchmark eval, and `verify:pack` gate;
  - Packs all 7 publishable `@dsh-bunny/*` packages into `release-assets/*.tgz`, generates and verifies `release-assets/SHA256SUMS.txt`, uploads workflow artifacts, and creates/updates the corresponding GitHub Release with all 7 `.tgz` tarballs + `SHA256SUMS.txt` and auto-generated release notes on `v*` tags.

### Publishing to npm

All 7 publishable packages set `"publishConfig": { "access": "public" }` and ship compiled `dist/`, TypeScript `src/`, `README.md`, and MIT `LICENSE` (`@dsh-bunny/test-utils` is `"private": true`). Run the full pre-release gate and publish with `pnpm` (so `workspace:*` references in `@dsh-bunny/bundle` are rewritten to concrete versions):

```bash
pnpm -r build && pnpm -r check && pnpm -r test && pnpm eval && pnpm run verify:pack && pnpm run verify:dsh-compat
pnpm -r publish --access public
```
