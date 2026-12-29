# @dsh-bunny/heartbeat

Always-on silent-by-default proactive attention monitor with zero-LLM snapshot diff collectors, the 4-Check Interruption Gate (*Earn the Right to Interrupt*), overnight quiet hours, rolling hourly interruption budgets, and a durable Digest queue for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

- **Cordis Plugin ID:** `bunny-heartbeat`
- **Provided Service:** `ctx.bunnyHeartbeat`
- **DSH Compatibility:** `>=0.3.0-rc.3 <0.5.0` (DSH 0.3 & DSH 0.4)

## Installation

Install the full suite via `@dsh-bunny/bundle` (recommended):

```bash
dsh plugin --profile bunny add @dsh-bunny/bundle
```

Or install this package standalone:

```bash
dsh plugin --profile bunny add @dsh-bunny/heartbeat
```

## Capabilities & Extension Points

- **Durable Storage Domain:** `bunny_heartbeat_state` (global snapshot/budget state + durable `digest` table)
- **Tools (`host: 'independent'`):**
  - `bunny_heartbeat_check` — zero-LLM diff across `bunnyGuard`, `bunnyHive`, `bunnyState`, and registered custom checks
  - `bunny_heartbeat_status` — current gate state, quiet-hours status, hourly budget usage, and pending digest count
  - `bunny_heartbeat_flush_digest` — drains coalesced gated notifications
- **Live Settings:** All cadence, quiet-hours (`HH:MM-HH:MM`), budget, and delivery fields carry Schemastery `.volatile()` for zero-remount tuning in DSH Settings.

## License

MIT — see [LICENSE](./LICENSE).
