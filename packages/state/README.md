# @dsh-bunny/state

Durable Work Ledger, KV-cache-aware `0.6E` early soft compaction with NOOA context offload/recall, and Three-Tier Personal Memory with MemRL utility ranking & taint-aware quarantine for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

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
  - `bunny_memory_remember`, `bunny_memory_recall`, `bunny_memory_forget`, `bunny_memory_approve_quarantined`
- **Prompt Sections & Hooks:** `bunny:work-ledger`, `bunny:personal-memory`, `agent/pre-step` (`0.6E` hysteresis soft compaction), `tools/post-execute` (automatic evidence capture & `mutationRevision` tracking)
- **Live Settings:** All runtime thresholds and toggles carry Schemastery `.volatile()` for zero-remount tuning in DSH Settings.

## License

MIT — see [LICENSE](./LICENSE).
