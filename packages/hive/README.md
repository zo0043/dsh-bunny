# @dsh-bunny/hive

Multi-agent Hive rooms (`split-work` and `think-independently`) with heterogeneous per-seat `provider`/`model` routing, deterministic `synthesisMatrix` aggregation, `realpath`-hardened write scopes, deadlock-free Lead approval relay, and pre-disposal taint propagation for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

- **Cordis Plugin ID:** `bunny-hive`
- **Provided Service:** `ctx.bunnyHive`
- **DSH Compatibility:** `>=0.3.0-rc.3 <0.5.0` (DSH 0.3 & DSH 0.4)

## Installation

Install the full suite via `@dsh-bunny/bundle` (recommended):

```bash
dsh plugin --profile bunny add @dsh-bunny/bundle
```

Or install this package standalone (requires `@dsh-bunny/guard`):

```bash
dsh plugin --profile bunny add @dsh-bunny/guard @dsh-bunny/hive
```

## Capabilities & Extension Points

- **Durable Storage Domain:** `bunny_hive_rooms`
- **Tools (`host: 'independent'`):**
  - `hive_split_work` — parallel write-scoped worker seats with `realpath` symlink-escape protection, shell smuggling prevention, and native Lead approval relay (`ctx.approval.request`)
  - `hive_think_independently` — isolated read-only panel seats with heterogeneous model routing and structured `synthesisMatrix` output
  - `hive_seat_approve`, `hive_room_status`
- **Live Settings:** Room limits, approval relay timeouts, and seat sandbox controls carry Schemastery `.volatile()` for zero-remount tuning in DSH Settings.

## License

MIT — see [LICENSE](./LICENSE).
