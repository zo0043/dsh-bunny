# dsh-bunny

A modular Cordis plugin suite for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`>=0.4.0-alpha.1 <0.5.0`) providing durable work ledgers, `0.6E` early soft compaction, always-on attention steering, Inbox/Outbox 3-level gating, two-step delivery verification with silent rework, security guardrails, and multi-agent Hive rooms with unified child approval relay.

## Architecture

```text
@dsh-bunny/bundle (cordis.patch.yml)
 ├── @dsh-bunny/state     (bunny-state)    — Work Ledger (storageDomain) + 0.6E soft compaction (toolResultPruner)
 ├── @dsh-bunny/guard     (bunny-guard)    — 1-level delegation, MCP rug-pull SHA-256 defense, outbound idempotency
 ├── @dsh-bunny/steward   (bunny-steward)  — Always-On plan nudge + Inbox/Outbox L0/L1/L2 & deliverable verification gate
 ├── @dsh-bunny/verifier  (bunny-verifier) — Deterministic check + isolated read-only Verifier + silent rework steer
 └── @dsh-bunny/hive      (bunny-hive)     — Hive rooms (split-work / think-independently), per-seat scopes & child approval relay
```

| Package | Cordis ID | Service | Key Tools / Extension Points |
|---|---|---|---|
| `@dsh-bunny/state` | `bunny-state` | `ctx.bunnyState` | `bunny_ledger_update`, `bunny_ledger_read`, `systemPrompt.context`, `agent/pre-step` (`0.6E`) |
| `@dsh-bunny/guard` | `bunny-guard` | `ctx.bunnyGuard` | `bunny_mcp_trust_diff`, `bunny_mcp_approve_change`, `bunny_outbound_reconcile`, `tools.guard` |
| `@dsh-bunny/steward` | `bunny-steward` | `ctx.bunnySteward` | `bunny:steward` prompt section, `agent/pre-step` Inbox gate, `tools/pre-execute` + `im/*` Outbox gate, `agent/turn-stopping` nudge |
| `@dsh-bunny/verifier` | `bunny-verifier` | `ctx.bunnyVerifier` | `bunny_verify_now`, `agent/turn-stopping` deterministic pre-check + isolated read-only Verifier + silent `agent.steer` rework |
| `@dsh-bunny/hive` | `bunny-hive` | `ctx.bunnyHive` | `hive_split_work`, `hive_think_independently`, `hive_seat_approve`, `hive_room_status`, per-seat `tools.restrict` + `sandboxPolicy` + child approval relay |
| `@dsh-bunny/bundle` | `bunny-bundle` | — | DSH bundle manifest (`dsh.bundle.patch: "./cordis.patch.yml"`) mounting all 5 plugins in dependency order |
| `@dsh-bunny/test-utils` | — | — | Private Layer 1 mock Cordis context, in-memory `storageDomain`, and DSH `0.4.0-alpha.1` service doubles |

All plugin configuration schemas declare `.volatile()` on live-editable fields so DeepSeek Harness Settings (`volatileForm(Config)`) can tune thresholds and policies at runtime without remounting plugins.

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

For response-body-aware transient LLM retries paired with `@dsh-bunny/guard`'s `agent/request-finish` outbound reconciliation hook, install `dsh-smart-retry >=0.5.0` (migrated to DSH `0.4.0-alpha.1`'s `agent/request-finish` waterfall):

```bash
dsh plugin --profile bunny add dsh-smart-retry@^0.5.0
```

> Note: Older `dsh-smart-retry` `v0.4.x` releases subscribed to the removed `agent/request-error` event and targeted `engines.dsh: ^0.3.0-rc.3`; use `v0.5.0+` with DSH `0.4.0-alpha.1`.

## Development & Two-Layer Keyless Testing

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

### Layer 2 — Real `dsh headless --patch` End-to-End Smoke Tests (Zero API Keys)

Drives real DeepSeek Harness `apps/cli` against local scripted mock LLM & MCP fixtures (`tests/e2e/fixtures/`) with isolated temporary `DSH_HOME` / `DSH_AGENTS_HOME`:

```bash
node --test tests/e2e/*.test.mjs
```
