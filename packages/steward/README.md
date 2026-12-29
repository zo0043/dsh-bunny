# @dsh-bunny/steward

Always-on attention steering with zero-progress circuit breaking, external-only Inbox injection gating, and L0/L1/L2 Outbox gating with Adaptive Scrutiny & stale-verification blocking for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

- **Cordis Plugin ID:** `bunny-steward`
- **Provided Service:** `ctx.bunnySteward`
- **DSH Compatibility:** `>=0.3.0-rc.3 <0.5.0` (DSH 0.3 & DSH 0.4)

## Installation

Install the full suite via `@dsh-bunny/bundle` (recommended):

```bash
dsh plugin --profile bunny add @dsh-bunny/bundle
```

Or install this package standalone (requires `@dsh-bunny/state`):

```bash
dsh plugin --profile bunny add @dsh-bunny/state @dsh-bunny/steward
```

## Capabilities & Extension Points

- **Prompt Section:** `bunny:steward` execution discipline & outbox policy guidance
- **Hooks:**
  - `agent/pre-step`: External-only Inbox prompt-injection policy (`permissive` / `guarded` / `strict`), never false-positiving direct user/CLI input
  - `tools/pre-execute` & dual IM hooks (`im/send-markdown`, `im/publish` on DSH 0.4; `im/before-send` on DSH 0.3): L0/L1/L2 Outbox gating, session allowlists (bypassed under Lethal Trifecta taint), hourly interruption budget, and stale-verification blocking (`BUNNY_OUTBOX_UNVERIFIED`)
  - `agent/turn-stopping`: Incomplete-plan auto-nudge with zero-progress circuit breaker and `wasSteeredInTurn` coordination with `@dsh-bunny/verifier`
- **Live Settings:** All policy and budget fields carry Schemastery `.volatile()` for zero-remount tuning in DSH Settings.

## License

MIT — see [LICENSE](./LICENSE).
