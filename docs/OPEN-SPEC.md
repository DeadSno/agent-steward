# Open pipeline spec (S-1)

Translations: [English](OPEN-SPEC.md) · [Русский](OPEN-SPEC.ru.md) · [中文](OPEN-SPEC.zh.md) · [Türkçe](OPEN-SPEC.tr.md).

`opencode.pipeline.yaml` is the authoring format. The **open spec** is the
vendor-neutral projection of that file: a description of the DAG, the objective
gates and the budgets, readable without knowing the scheduler internals.

> **Release boundary (0.1.5, pivot 2026-12-22).** The projection and the kept
> target fields (DAG `needs`, `qualityGate`, budgets, tools) stay. `trigger: cron`
> and the human `approval` gate belong to the 0.1.5 OS scheduler / approvals
> periphery removed in SCOPE-3/4; the target entries are ad-hoc calls, DAG steps
> and internal orchestration.

```bash
agent-steward pipeline describe opencode.pipeline.yaml --json
```

The same projection is available programmatically:

```ts
import { parsePipelineYaml } from "agent-steward/core"; // or from dist/core/pipeline-io.js
import { toOpenPipelineSpec } from "agent-steward/core";

const parsed = parsePipelineYaml(source);
if (parsed.ok && parsed.spec) {
  const spec = toOpenPipelineSpec(parsed.spec);
}
```

## Shape

```json
{
  "format": "agent-steward.open-pipeline",
  "version": "1.0",
  "source": { "format": "opencode.pipeline.yaml", "version": 1 },
  "dag": {
    "nodes": [
      {
        "id": "build",
        "taskName": "nightly build",
        "trigger": "cron",
        "needs": [],
        "gates": ["node test-docs.mjs"],
        "budget": { "timeoutSeconds": 300, "retries": 1, "priority": 5, "model": null },
        "tools": { "allowed": ["read", "shell"], "denied": [] },
        "approval": null
      }
    ],
    "edges": [{ "from": "build", "to": "test" }]
  },
  "gates": [{ "stepId": "build", "kind": "qualityGate", "command": "node test-docs.mjs" }],
  "budgets": {
    "steps": 3,
    "maxTimeoutSeconds": 300,
    "totalTimeoutSeconds": 660,
    "maxRetries": 1,
    "gates": 2,
    "approvals": 0
  },
  "methodologyUrl": "..."
}
```

Rules of the projection:

- `nodes` and `edges` come from `id`/`needs` only. Unknown `needs` targets are
  dropped from `edges` (the YAML validator already reports them as errors).
- `budget` resolves step values first, then `defaults`. `timeoutSeconds` and
  `priority` stay `null` when neither level defines them; `retries` defaults to 0.
- `gates` contains one entry per step with a non-empty `qualityGate`. A pipeline
  without gates has `gates: []` and `budgets.gates: 0` — no silent claim of
  objective verification.
- `budgets.totalTimeoutSeconds` sums resolved per-step timeouts; it is a budget
  description, not a guarantee that a run stays inside it.
- `approval` is `null` for ordinary steps and an object for a human-approval
  gate (legacy 0.1.5, removed in SCOPE-3/4): `{ channel: "telegram" | "dashboard",
  timeoutSeconds, onTimeout: "wait" | "reject", includeDiff }`. Step values win
  over `defaults.approval`; the shorthand `approval: telegram` expands to
  `channel: telegram`, `timeoutSeconds: 3600`, `onTimeout: wait`,
  `includeDiff: true`. A timeout of `0` or more than `604800` seconds (one week)
  is rejected. `budgets.approvals` counts nodes that carry an approval gate.
- In 0.1.5, with `channel: telegram`, an enabled Telegram notification channel
  receives the plan, the optional diff and inline **Approve/Reject** buttons
  (`reply_markup`). Only the configured `notifications.telegram.chatId` may
  decide; the decision is written to the audit with source `telegram`, and an
  approve resumes the saved pending plan through `decideApproval` (or reports
  manual restart when the plan cannot be replayed).
- Output is deterministic (YAML step order) and suitable for diffs in PRs.

<a id="methodology"></a>

## Methodology

The open spec describes intent. It is not a quality gate and does not assert
that any gate passed. Actual gate outcomes, first-pass rates and token savings
are reported separately by the reliability scorecard (S-3) — see
[RELIABILITY.md](RELIABILITY.md#methodology) for its own methodology.

Structural conformance of the external contract descriptor that carries this
projection is checked by the [conformance kit](./CONFORMANCE.md)
(`node scripts/conformance-external.mjs --self`); that kit verifies descriptor
shape only, not runtime behavior.
