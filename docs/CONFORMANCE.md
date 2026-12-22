# External conformance kit (OPEN-SPEC / external contract 1.0)

This kit checks whether a descriptor of the `agent-steward.external-contract@1.0`
contract is structurally conformant. It complements the
[open pipeline spec](./OPEN-SPEC.md) (the vendor-neutral projection of
`opencode.pipeline.yaml`) and the versioned external contract implemented in
`src/core/external-contract.ts`: official entries (MCP / API / pipeline /
scheduler), the SQLite ledger, and the single shared execution loop.

> **Release boundary (0.1.5, pivot 2026-12-22).** The descriptor and kit remain
> kept evidence primitives. In the target the primary entry is MCP with CLI and
> `./core`; the `api`/`scheduler` entries and the `approval` invariant describe
> the 0.1.5 legacy surface removed in SCOPE-3/4. The checker stays structural:
> it proves descriptor shape, not runtime behavior.

## Usage

```bash
# Check this repository's own descriptor (built from dist/):
npm run build
node scripts/conformance-external.mjs --self

# Check a descriptor produced by another implementation:
node scripts/conformance-external.mjs --descriptor path/to/descriptor.json
```

Exit code `0` means every check passed; `1` means at least one `FAIL` line or a
bad input (missing file, invalid JSON, stale `dist/`); `2` means wrong usage.
Each check prints one `PASS`/`FAIL` line followed by a summary line.

## What the kit verifies

Structural conformance to contract 1.0:

- `format` is `agent-steward.external-contract` and `version` is `1.0`;
- `pipeline.format` is `opencode.pipeline.yaml` with a positive integer
  `pipeline.version`;
- `ledger.database` is `scheduler.db`, `ledger.schemaVersion` is a positive
  integer, and `ledger.tables` is a nonempty string array containing all
  contract tables (`tasks`, `history`, `runs`, `run_steps`, `run_dlq`,
  `gate_outcomes`, `audit_log`, `settings`);
- every entry has a `channel` in `{mcp, api, pipeline, scheduler}`, a nonempty
  `name` and `trigger`, and the shared `loop` string
  `RunContext -> buildExecutionPlan -> executeExecutionPlan`;
- `preserved` is a nonempty string array (invariants a new channel must not
  lose: ledger, DLQ, budgets, approval, quality gate, local-first);
- `executionLoop` names `RunContext` / `buildExecutionPlan` /
  `executeExecutionPlan` and lists a nonempty `gates` array.

The repository regression (`test/integration/test-external-contract.mjs`) runs
the kit against the live descriptor (`--self`, must exit 0) and against a
deliberately broken descriptor (must exit 1), in addition to the golden
descriptor/hash comparison.

## What the kit does NOT verify

Conformance here is structural, not semantic. The kit does not execute anything
and makes no claim that an implementation:

- actually runs the named entries through the shared execution loop;
- enforces the listed gates, budgets or approval rules at run time;
- writes compatible rows to the ledger tables (column names and types are the
  contract's, but only their presence in `tables` is checked);
- preserves the `preserved` invariants in behavior.

Treat a green run as "this descriptor describes contract 1.0", not as
"this implementation behaves correctly". Behavioral compatibility needs its own
end-to-end evidence and is listed as such below.

## Compatible implementations

Verified means the evidence named in the row was produced on the stated date.
Rows without evidence stay unverified; do not read this table as endorsement.

| Implementation | Surface checked | Status | Evidence |
|---|---|---|---|
| agent-steward (this repo), core API | external contract descriptor | Verified 2026-12-11 | `node scripts/conformance-external.mjs --self` exit 0; golden descriptor/hash in `test-external-contract-golden.json` (`test-external-contract` suite) |
| agent-steward (this repo), `opencode.pipeline.yaml` projection | open pipeline spec | Verified 2026-12-11 | `toOpenPipelineSpec` projection suite (`test-open-spec`); shape in [OPEN-SPEC.md](./OPEN-SPEC.md) |
| Third-party implementations | — | None verified yet | No external descriptor or behavioral evidence has been submitted/checked as of 2026-12-11 |

To claim a row, run the kit against your descriptor, keep the output, and open
a PR adding the row with the command and date — unverified rows are not
upgraded on assertion alone.
