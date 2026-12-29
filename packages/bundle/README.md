# @dsh-bunny/bundle

Aggregated [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) bundle mounting the full 6-plugin `dsh-bunny` Cordis suite in dependency order via `cordis.patch.yml`.

- **Cordis Bundle ID:** `bunny-bundle`
- **Bundle Patch:** `./cordis.patch.yml` (`dsh.bundle.patch`)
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

1. `@dsh-bunny/state` (`bunny-state`) — Work Ledger, `0.6E` soft compaction, NOOA offload/recall, Three-Tier Personal Memory
2. `@dsh-bunny/guard` (`bunny-guard`) — 1-level delegation, MCP poisoning/rug-pull defense, outbound idempotency, CaMeL Lethal Trifecta taint
3. `@dsh-bunny/steward` (`bunny-steward`) — Always-on nudge, Inbox/Outbox L0/L1/L2 gating, stale-verification gate
4. `@dsh-bunny/verifier` (`bunny-verifier`) — Deterministic checks + anti-anchoring blind read-only Verifier + silent rework
5. `@dsh-bunny/hive` (`bunny-hive`) — Multi-agent Hive rooms, heterogeneous routing, `synthesisMatrix`, write scopes & approval relay
6. `@dsh-bunny/heartbeat` (`bunny-heartbeat`) — Silent-by-default zero-LLM attention monitor, 4-Check Interruption Gate & Digest engine

## License

MIT — see [LICENSE](./LICENSE).
