# @dsh-bunny/verifier

Two-step delivery acceptance combining deterministic workspace checks with an anti-anchoring blind read-only Verifier and severity-gated silent rework for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

- **Cordis Plugin ID:** `bunny-verifier`
- **Provided Service:** `ctx.bunnyVerifier`
- **DSH Compatibility:** `>=0.3.0-rc.3 <0.5.0` (DSH 0.3 & DSH 0.4)

## Installation

Install the full suite via `@dsh-bunny/bundle` (recommended):

```bash
dsh plugin --profile bunny add @dsh-bunny/bundle
```

Or install this package standalone (requires `@dsh-bunny/state`):

```bash
dsh plugin --profile bunny add @dsh-bunny/state @dsh-bunny/verifier
```

## Capabilities & Extension Points

- **Tools (`host: 'independent'`):** `bunny_verify_now`
- **Hooks:** `agent/turn-stopping` (runs deterministic Step-1 checks serially or in parallel, spawns an isolated read-only v2 Verifier defaulting to `blindToAssistantProse: true`, evaluates `completeness`/`correctness`/`safety` aspects, updates `bunnyState` verification status at the current `mutationRevision`, and triggers severity-gated silent `agent.steer` rework)
- **Live Settings:** All verification mode, command, isolation, and severity fields carry Schemastery `.volatile()` for zero-remount tuning in DSH Settings.

## License

MIT — see [LICENSE](./LICENSE).
