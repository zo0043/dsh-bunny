# @dsh-bunny/bundle

Aggregated [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Host+Client bundle mounting the 6 core `dsh-bunny` Cordis plugins plus the `bunny-dashboard` Host command bridge (`cordis.patch.yml`) and Desktop/Web UI Dashboard (`./client` -> `./dist/client.js`).

- **Cordis Host Plugin ID:** `bunny-dashboard` (`inject = []`)
- **Bundle Patch:** `./cordis.patch.yml` (`dsh.bundle.patch`)
- **Client UI Bundle:** `./dist/client.js` (`dsh.client.platform: "web"`, `exports["./client"]`)
- **DSH Compatibility:** `>=0.3.0-rc.3 <0.5.0` (DSH 0.3 & DSH 0.4)

## Installation

```bash
dsh plugin --profile bunny add @dsh-bunny/bundle
```

For response-body-aware transient LLM retries paired with `@dsh-bunny/guard`'s outbound reconciliation hooks, optionally add the companion plugin:

```bash
dsh plugin --profile bunny add dsh-smart-retry@^0.5.0
```

## Mounted Plugins (Dependency Order)

1. `@dsh-bunny/state` (`bunny-state`) — Work Ledger, `0.6E` soft compaction, NOOA offload/recall, Three-Tier Personal Memory v0.2
2. `@dsh-bunny/guard` (`bunny-guard`) — 1-level delegation, MCP poisoning/rug-pull defense, outbound idempotency, CaMeL Lethal Trifecta taint
3. `@dsh-bunny/steward` (`bunny-steward`) — Always-on nudge, Inbox/Outbox L0/L1/L2 gating, stale-verification gate
4. `@dsh-bunny/verifier` (`bunny-verifier`) — Deterministic checks + anti-anchoring blind read-only Verifier + silent rework
5. `@dsh-bunny/hive` (`bunny-hive`) — Multi-agent Hive rooms, heterogeneous routing, `synthesisMatrix`, write scopes & approval relay
6. `@dsh-bunny/heartbeat` (`bunny-heartbeat`) — Silent-by-default zero-LLM attention monitor, 4-Check Interruption Gate & Digest engine
7. `@dsh-bunny/bundle` (`bunny-dashboard`) — Zero-hard-dependency Host operator slash-command bridge (`commands`) & live Dashboard snapshot aggregator

## Desktop/Web Client UI Dashboard

When installed in DeepSeek Harness Desktop or Web, `@dsh-bunny/bundle` registers three bilingual (`zh` / `en`) UI surfaces backed by a reference-counted, visibility-aware per-session reactive store (dual-compatible with DSH 0.3 `remote.commands` and DSH 0.4 `remote:commands`):

- **`conversation.session.panel.section` (`id: 'bunny-dashboard'`)**: Compact per-session dashboard in the Session Panel with live status pills (Verification badge + revision, `CLEAN` / `TAINTED` / `TRIFECTA` taint state, Heartbeat budget, Refresh), automatic visibility-aware background polling (`visibilityState === 'hidden'` pauses background RPCs and resumes on `'visible'`), and 4 tabs (**Overview**, **Security**, **Memory**, **Hive & Heartbeat**) supporting closed-loop 1-click MCP approval, outbound receipt reconciliation (`Committed` / `Failed` / `Reset`), quarantined memory review (`Approve` / `Reject`), memory maintenance (`Prune Preview` / `Clean Expired`), Hive child-seat ticket resolution (`Approve` / `Reject`), and heartbeat `Check` / `Flush` actions.
- **`sessionPanelActivities` (`id: 'bunny-alerts'`, `order: 155`, `showOnIsland: true`) + `conversation.session.panel.activity.icon` (`key: 'bunny-alerts'`)**: Optional native DSH Session Island integration surfacing live `attention` items (changed/suspect MCP tools, stuck outbound receipts, quarantined memories, pending Hive seat tickets) and `running` items (active Hive rooms) directly in the conversation header toggle, updating in lockstep with 1-click dashboard actions while keeping `dsh.client.inject` minimal so compositions without `ui-session-panel` never stall.
- **`plugins.bundle.config` (`key: '@dsh-bunny/bundle'`)**: Overview card shown on `@dsh-bunny/bundle`'s page in the Plugins view summarizing all mounted plugins, DSH 0.3/0.4 compatibility, and all 7 operator slash commands.

## Operator Slash Commands

All 7 commands are registered with `recordInput: false` via Fiber-safe optional `ctx.inject(['commands'], ...)`:

| Command | Arguments | Action |
|---|---|---|
| `/bunny-status` | `[--json]` | Inspect live Work Ledger, Personal Memory, Guard taint/MCP/outbound, Steward, Hive (including pending seat tickets), and Heartbeat status (JSON or Markdown) |
| `/bunny-approve-mcp` | `<toolName> [note]` | Approve a changed or suspect MCP tool fingerprint (`bunnyGuard.approveMcpChange`) |
| `/bunny-approve-memory` | `<memoryId> [approve\|reject]` | Approve (default) or reject/delete a quarantined memory item (`bunnyState.approveQuarantinedMemory`) |
| `/bunny-reconcile` | `<opKey> <committed\|failed\|reset> [note]` | Reconcile a pending/unknown outbound idempotency receipt (`bunnyGuard.reconcileOutbound`) |
| `/bunny-heartbeat` | `[check\|flush] [--json] [--force] [--peek]` | Run an immediate zero-LLM heartbeat check or flush/peek pending digests |
| `/bunny-approve-seat` | `<ticketId> [approve\|reject] [reason]` | Approve (default) or reject a pending Hive child-seat tool approval ticket (`bunnyHive.resolveApproval`) |
| `/bunny-memory-prune` | `[--dry-run] [--scope <scope>] [--json]` | Preview (`--dry-run`) or prune expired and over-capacity personal memories (`bunnyState.pruneExpiredMemories`) |

## License

MIT — see [LICENSE](./LICENSE).
