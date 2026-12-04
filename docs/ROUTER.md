# Capability Router (`agent-steward/router`, Деталь 3.19 / S-2)

Translations: [English](ROUTER.md) · [Русский](ROUTER.ru.md) · [中文](ROUTER.zh.md) · [Türkçe](ROUTER.tr.md).

Public subpath with step routing and flywheel learning. The solution itself
**does not call a model and does not open a database**: it is pure functions over
accumulated gate outcomes, so the routing cost is 0 tokens.

```js
import { createCapabilityRouter } from "agent-steward/router";

const router = createCapabilityRouter();
router.route("run_tests"); // { target: "local", reason: "static-rule", transport: "direct", ... }
router.learn({ taskType: "audit", passed: true, attempts: 1 });
router.route("audit");     // explore → local после 3 успешных first-pass исходов
const snapshot = router.snapshot();
const restored = createCapabilityRouter({}, snapshot); // обучение продолжается
```

## Layers

| Layer | What it does | Where |
| --- | --- | --- |
| 1. Static rules | Known task type → transport + executor, without data and without a model | [`src/core/router/rules.ts`](../src/core/router/rules.ts) |
| 2. Learning | `first_pass_rate`, decaying success rate, `local`/`cloud`/`review` thresholds | [`src/core/router/capability-math.ts`](../src/core/router/capability-math.ts) |
| 3. Model | Breaks the mission into steps with types; the route has already been chosen by layers 1/2 | `src/core/router/planner.ts` |

Static rules win by default (`reason: "static-rule"`,
`source: "static"`, `transport` field). To let a learned metric override them, the constructor is passed `{ learnedOverridesStatic: true }` — then after `minRuns` outcomes the decision comes from layer 2 (`source: "learned"`).

## Metrics and thresholds

- `successRate = runsPassed / runsTotal` — cumulative success.
- `firstPassRate = firstPassCount / runsTotal` — share of successes on the first attempt.
  By default `firstPass = passed && (attempts === undefined || attempts === 1)`;
  an explicit `firstPass: true` is allowed only for `passed: true`.
- `decayedSuccessRate` — exponentially weighted success rate of the last
  `RECENT_RUNS_LIMIT = 10` outcomes, `half-life = SUCCESS_HALF_LIFE_RUNS = 8`.
- `effectiveSuccessRate = 0.7 × decayedSuccessRate + 0.3 × firstPassRate`
  (`DECAY_WEIGHT` / `FIRST_PASS_WEIGHT`) — this is what is compared against thresholds.

| Threshold | Default value | Meaning |
| --- | --- | --- |
| `LOCAL_SUCCESS_THRESHOLD` | 0.85 | higher — reliable, `local` |
| `CLOUD_FAILURE_THRESHOLD` | 0.30 | lower — hopeless, `cloud` |
| `MIN_RUNS_FOR_DECISION` | 3 | fewer outcomes — `explore` |
| between thresholds | — | unstable, `review` |

All constants and formulas are exported; the SQLite map
[`src/db/capability-repo.ts`](../src/db/capability-repo.ts) uses **the same**
functions from `capability-math`, so the offline router and the durable map do not diverge. The only difference is storage: the subpath keeps state in memory and passes it as a snapshot, while the map writes to the `capability_map` table.

ST-121.2: `capabilityRouterLearn()` in `src/db/capability-repo.ts` builds a snapshot from the durable map and calls `CapabilityRouter.learn(outcome)` on every gate verdict in `executeExecutionPlan` (with escalation `persist:false`, so as not to duplicate the `recordGateVerdict` record). The learning-layer decision together with `escalationAllowedByLearning()` limits escalation: `local` is not escalated, `cloud`/`review` are escalated, `explore` — only within the budget.

## API

- `createCapabilityRouter(options?, initial?)` — create a router; `initial` — snapshot.
- `route(taskType)` — decision without state mutation.
- `learn(outcome)` — record the gate outcome (`passed`, `attempts?`, `firstPass?`) and return a fresh decision. The previous record is not mutated.
- `get(taskType)` — a copy of the accumulated record or `null`.
- `snapshot()` / `restore(snapshot)` — deterministic snapshot (keys sorted) with version and threshold checks.
- `reset()` — clear the learned statistics.

Snapshot has `version: 1` (`CAPABILITY_ROUTER_SNAPSHOT_VERSION`); a foreign version or threshold mismatch is rejected with an explicit error.

## Adapters in capability map (ST-51)

A LoRA adapter is stored in the same `capability_map` table under the key `adapter:<adapterId>`, and its weights are addressed via a symbolic link `offline://adapter/<adapterId>`. Eval metrics are spread into the existing map columns: `runs_total = cases`, `runs_passed = round(successRate × cases)`, `first_pass_count = round(firstPassRate × cases)`, so the DB schema does not change.

```js
import {
  decideCapabilityRouteWithLora,
  recordLoraAdapterCapability,
} from "agent-steward/db";

recordLoraAdapterCapability({
  adapterId: "abc123",
  metrics: { successRate: 0.92, firstPassRate: 0.81, netEconomyUsd: 3.5, cases: 40 },
});

const route = decideCapabilityRouteWithLora("run_tests", {
  adapterId: "abc123",
  evalResult, // LoraAdapterEval из core/self-analysis
});
route.base.target;        // обычное решение карты — не меняется
route.adapter.shadow;     // true только при положительном eval-lift
route.adapter.trafficShare; // всегда 0 в shadow
```

`eval-lift` (`computeLoraEvalLift`) computes the lift in success rate, first-pass rate
and net savings relative to the baseline. The adapter is connected to routing
**only in shadow**: the base target (`local`/`cloud`/`review`/`explore`) remains
unchanged, and the traffic share is 0. Reasons for rejection are visible in
`route.adapter.reason`: `no-adapter`, `eval-missing`, `eval-failed`,
`adapter-mismatch`, `no-lift`.

Exiting shadow into canary goes through `gateLoraCanary` and
`advanceLoraRollout`: shadow traffic must be failed to zero, the decision must be
positive, comparison with `next: "canary"` and `canaryShare: 0.05` is required. Any
failed check does not let 5% of traffic through, and `advanceLoraRollout` returns a
rollback — shares are zeroed, and the baseline-return command is preserved.

## Check

```bash
npm run build
npm run test:router          # формулы, flywheel, снимки, статические правила
npm run test:capability-map  # регрессия SQLite-карты после выноса формул
npm run test:lora-capability  # ST-51: адаптеры, shadow-only и canary-гейт
npm run test:docs
```

The subpath contract checks `test-router.mjs`: including the absence of `@opencode-*` and `src/db` in the import graph, parity of formulas with `capability-repo` and priority of the static rule.
