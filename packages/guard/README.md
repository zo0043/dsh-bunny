# @dsh-bunny/guard

One-level delegation enforcement, MCP tool poisoning & SHA-256 rug-pull defense, atomic non-idempotent outbound reconciliation, and lightweight CaMeL Lethal Trifecta taint tracking for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

- **Cordis Plugin ID:** `bunny-guard`
- **Provided Service:** `ctx.bunnyGuard`
- **DSH Compatibility:** `>=0.3.0-rc.3 <0.5.0` (DSH 0.3 & DSH 0.4)

## Installation

Install the full suite via `@dsh-bunny/bundle` (recommended):

```bash
dsh plugin --profile bunny add @dsh-bunny/bundle
```

Or install this package standalone:

```bash
dsh plugin --profile bunny add @dsh-bunny/guard
```

## Capabilities & Extension Points

- **Durable Storage Domain:** `bunny_guard_state` (MCP fingerprints & outbound idempotency receipts)
- **Tools (`host: 'independent'`):**
  - `bunny_mcp_trust_diff`, `bunny_mcp_approve_change`
  - `bunny_outbound_reconcile`
- **Security Hooks:** Monotonic `tools.guard` (1-level delegation depth, privileged admin subagent hard-deny, MCP poisoning/rug-pull gate, Lethal Trifecta outbound confirmation), `tools/pre-execute` & `tools/post-execute` taint + idempotency tracking, dual `agent/request-finish` (DSH 0.4) & `agent/request-error` (DSH 0.3) outbound reconciliation
- **Live Settings:** All security policy controls carry Schemastery `.volatile()` for zero-remount tuning in DSH Settings.

## License

MIT — see [LICENSE](./LICENSE).
