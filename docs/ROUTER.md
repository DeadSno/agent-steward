# Capability Router (`agent-steward/router`, Деталь 3.19 / S-2)

Translations: [English](ROUTER.md) · [Русский](ROUTER.ru.md) · [中文](ROUTER.zh.md) · [Türkçe](ROUTER.tr.md).

Public subpath with step routing and capability learning. The solution itself
**does not call a model and does not open a database**: it is pure functions over
accumulated gate outcomes, so the routing cost is 0 tokens.

> **Target boundary (pivot 2026-12-22, shipped 0.1.5).** Kept: L1 static rules →
> L2 capability map (durable gate outcomes) → L3 planner decomposition, with
> Router v2 **shadow only** (`HYBRID_ROUTER_V2_CURRENT_GATE.shadowVerdict` stays
> `insufficient-data` until a distinct-task shadow-win, HYB-1.6). Frozen: Router
> v2 enforce, flywheel/LoRA training and canary promotion (`dataset-export.ts`,
> `lora-capability.ts`, `ab-local.ts`, `agents-advanced.ts`,
> `calibration-apply.ts`) — HYB-4.2 stays blocked until proven Pareto (HYB-0.2)
> **and** that distinct-task win. The dated HYB evidence sections below
> (2026-12-12…2026-12-20) are snapshots with denominators, not live claims; the
> public showcase page/posts they mention are 0.1.5 periphery removed in
> SCOPE-3/4.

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

### Static rules (layer 1)

`STATIC_ROUTE_RULES` is a frozen table of seven known task types.
`routeStaticStep()` normalizes the input (`Run Tests`, `run-tests`,
` RUN_TESTS ` → `run_tests`), so a planner may emit types in free form. An
unknown type returns `undefined` and is handed to layer 2 — it is never guessed.

| Task type | Transport | Executor | Why |
| --- | --- | --- | --- |
| `read_file` | direct | local | Filesystem read, no model needed |
| `write_file` | direct | local | Filesystem write, no model needed |
| `run_tests` | direct | local | Tests run as a local process |
| `mission` | direct | local | Ad-hoc mission runs through the local wrapper, no OS registration |
| `apply_diff` | direct | local | Patch applied locally, no external calls |
| `github_create_pr` | mcp | local | External GitHub over MCP, local executor |
| `jira_update_task` | mcp | cloud | Jira only over MCP and a cloud executor |

The same table is mirrored in `docs/ARCHITECTURE.md` → “Layer 1 — static
rules”. The rules module imports neither a database, a model, nor a transport,
so the hot path physically cannot spend tokens.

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

## Hybrid Pareto snapshot (HYB-0.2, 2026-12-12)

Baseline Pareto snapshot produced by the HYB-0.1 bench contract
(`scripts/hybrid-bench.mjs`) from live plugin-wrapper attempts on the fixed
6-task corpus; every percentage carries its denominator.

| Arm | Tasks (denominator) | Accepted | First-pass | Full cost (accepted avg) | p50 to accepted | p95 to accepted | Attempts |
|-----|--------------------|----------|------------|--------------------------|-----------------|-----------------|----------|
| always-local (`ollama/mimo-v2.6:9b`) | 2 of 6 attempted | 0/2 (0%) | 0/2 (0%) | — (0 known / 0 unknown-cost accepted) | — | — | 2 (2 infra) |
| always-cloud (`opencode/muse-ember-1.1-free`) | 6 | 3/6 (50%) | 2/6 (33%) | — (0 known / 3 unknown) | 114.6 s | 399.7 s | 9 (5 infra, 1 tool-invalid) |
| router (derived: local → cloud) | 2 paired | 1/2 (50%) | 0/2 (0%) | — (0 known / 1 unknown) | 971.8 s | 971.8 s | 5 (3 infra, 1 tool-invalid) |

Retention vs always-cloud: builder value for router = 33.3% over the
cloud-accepted denominator 3 (the router arm is derived only for the 2 tasks
with local attempts, so 2 cloud-accepted tasks have no router derivation and
are counted as not retained; paired-covered view = 1/1, n=1). Always-local
retention = 0% (0/3). Full-cost saving = null for every arm (all costs
unknown, see methodology).

Attempt ledger (terminal history records, 2026-12-12 UTC):

| Corpus task | Class / lang | Local (`mimo-v2.6:9b`) | Cloud (`muse-ember-1.1-free`, ≤2 attempts) |
|-------------|--------------|--------------------------|--------------------------------------------|
| ru-docs-drift | docs / ru | not attempted | a1 ERROR PL-138 214246 ms; a2 ERROR PL-138 215020 ms |
| ru-triage-classify | triage / ru | a1 TIMEOUT ST-102.1 900923 ms, tokens 0 (infra) | a1 PARTIAL ST-63.6 content-gate 16354 ms, tokens 507 (tool-invalid); a2 ERROR PL-138 257715 ms |
| ru-patch-i18n | patch / ru | not attempted | a1 ERROR PL-138 214247 ms; a2 PASS 185451 ms, tokens 2526 |
| en-patch-small | patch / en | not attempted | a1 PASS 114555 ms, tokens 1400 |
| en-readonly-search | read-only / en | a1 ERROR PL-138 + ST-141.3 896911 ms, tokens 0 (infra) | a1 PASS 74905 ms, tokens 1094 |
| en-test-weekly | test-fix / en | not attempted | a1 ERROR ST-128.10 7980 ms; a2 launch lost by the scheduler (no record) |

Kill-gate evaluation (rule: no ≥30% full-cost saving at ≥95% retention **and**
no class with local first-pass ≥60% plus a full-cost win → hybrid narrows or
pauses; HYB-4 forbidden until the gate passes):

- Criterion 1 (≥30% saving at ≥95% retention): **not demonstrated**. Saving is
  null — the cloud host model reports no price (history `costUsd` 0 is
  unreported, normalized to unknown per the HYB-0.1 contract; normalization is
  HYB-0.3). Builder retention 33.3% (denominator 3) does not reach 95% either.
- Criterion 2 (a class with local first-pass ≥60% and a full-cost win):
  **not demonstrated**. Local first-pass is 0/2 (0%) and no cost win is
  measurable (null).
- **Decision: gate NOT passed → hybrid narrows/pauses.** On this evidence no
  class is proven for local-first routing, so default routing is unchanged
  (L1 static + L2 learning); local-first expansion needs a future snapshot
  proving a class. HYB-4.1 (flywheel canary) and HYB-4.2 (LoRA promotion)
  remain **forbidden** until a re-run passes this gate. HYB-0.2 is complete as
  "snapshot + decision produced" — that is its acceptance, not a gate pass.

Methodology and caveats:

- The corpus is maintenance-shaped: gates pass on a clean tree, so gate-pass
  measures completion without regression, not patch production.
- Launch path: plugin-wrapper worktree runs (npm shim). The direct CLI
  `hybrid-bench run` path is excluded by QA-HYB-3/QA-HYB-4 (V2 binary +
  ollama hangs); the HYB-0.1 CLI timeouts (2×300 s) are not in these
  denominators.
- Cloud retries: at most 2 attempts per task (first batch launched in
  parallel, retries sequential). PL-138 (180 s log silence) killed
  slow-but-alive agents even sequentially (QA-HYB-6); every success finished
  in under 2 minutes.
- Local: 2 of 6 tasks attempted — each mimo probe burned ~15 minutes
  (PL-138 stall / ST-102.1 timeout, QA-HYB-5); the remaining 4 were not
  attempted. The ST-129.10 class guardrail refused qwen3-light / Qwen3-4B
  model swaps for the patch class.
- The router arm is derived from paired local+cloud attempts (documented
  derivation, not independent runs).
- Costs are null/unknown everywhere — never $0. HYB-0.3 adds
  reported/estimated sources.
- Small n throughout: cloud accepted 3/6; local denominator is 2.

Artifacts (regenerable): `docs/hybrid-0.2-attempts.jsonl` (16 records:
11 real attempts + 5 derived router records), `docs/hybrid-0.2-snapshot.json`,
`docs/hybrid-0.2-snapshot.md`. Reproduce with:
`node scripts/hybrid-bench.mjs report --input docs/hybrid-0.2-attempts.jsonl --out docs/hybrid-0.2-snapshot.json --md docs/hybrid-0.2-snapshot.md`.

## Hybrid Pareto paid repeats (HYB-0.2, 2026-12-20)

Three full dated repeats on the 8-task corpus with a **paid** cloud arm —
`deepseek/deepseek-flash` (DeepSeek V4.1 Flash 1214; reported pricing as of
2026-12-20: input $0.15/M, output $0.6/M, cache read $0.003/M tokens) —
local arm `ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`, timeout 600 s, cloud
transport background-service, local standalone. Each repeat: 8 tasks × 3 arms.

| Repeat | always-local | always-cloud | router | Retention (router) | Saving (router) |
|--------|--------------|--------------|--------|--------------------|-----------------|
| run 1 (25 attempts) | 5/8 | 8/8, $0.017454 avg | 8/8, first-pass 7/8, $0.004096 avg | 100% (8/8) | 76.5% |
| r2 (26 attempts) | 7/8 | 8/8, $0.0167 avg | 8/8, first-pass 6/8, $0.005747 avg | 100% (8/8) | 65.6% |
| r3 (27 attempts) | 5/8 | 8/8, $0.018265 avg | 8/8, first-pass 5/8, $0.009755 avg | 100% (8/8) | 46.6% |
| **Pooled (24 task-runs/arm)** | **17/24** | **24/24, $0.017473 avg** | **24/24, first-pass 18/24, $0.006533 avg** | **100% (24/24)** | **62.6%** |

Kill-gate (recorded rule ≥30% full-cost saving at ≥95% retention):
**PASSED in every repeat and pooled** — criterion 1 holds even on the worst
repeat (46.6% > 30%). Total cloud spend of the three experiments $0.576136;
unknown cost/token counts are 0 in all three (every attempt `costSource=reported`).

Reading the variance honestly:

- **Every local failure in all 78 paid attempts is an infra 600 s timeout; there
  are zero quality gate failures.** Which task times out flips between repeats
  (e.g. `ru-patch-i18n` times out in run 1/r2 and passes in r3 in 115.1 s;
  `ru-triage-classify` times out in the router arm of r2/r3 while always-local
  passes it in 180.1/318.4 s in the same runs). The saving spread 76.5% → 46.6%
  is timeout stochasticity, not model-quality variance — repeat until the
  timeout distribution is characterized before tuning thresholds on it.
- **Latency is the weak side, not quality:** router p95 time-to-accepted is
  690.6/781.0/696.3 s per repeat (696.3 s pooled) against always-cloud
  210.8/108.2/138.4 s — a timed-out local leg is paid twice in wall time before
  the cloud leg starts. Any local-first rollout needs a per-class timeout /
  early-abort budget; raising the global 600 s limit blindly is not the fix.
- **Gate-pass ≠ semantic correctness.** Corpus gates are existing regression
  suites: for `en-readonly-search` and `ru-summary-router` they do not read
  `BENCH-NOTE.md` at all, and a patch/build gate passes on a clean tree without
  proving a defect was found or fixed. Retention 100% above is gate-outcome
  retention under this exact corpus — a separate semantic check (kept
  worktrees, rubric/hidden checks) is still an open pull-up item (ROADMAP).
- n = 8 tasks, three repeats on one day/machine/models/transport: cross-day,
  cross-model and cross-transport variance is unmeasured. ST-77.1 (30-day
  re-measure, ~2027-01-09) is the scheduled pull-up.

Artifacts: `docs/hybrid-0.2-repeat-2026-12-20{,-r2,-r3}.json` (+ `.md`) and
`docs/hybrid-0.2-attempts-2026-12-20{,-r2,-r3}.jsonl`. The public showcase
(`reports/hybrid-pareto-0.2.json`, HYB-5.1) pools these repeats task-run-wise
via `node scripts/hybrid-pareto-showcase.mjs`; the 2026-12-12 snapshot above
stays in the repo as dated history of the baseline that motivated the repeats.

## Usage/cost normalization (HYB-0.3, 2026-12-12)

Every invoker result now carries one normalized usage record (`NormalizedUsage`, `src/core/hybrid-usage.ts`, attached as `InvocationResult.usage` by `BaseInvoker`):

| Field | Meaning |
|---|---|
| `tokensIn` / `tokensOut` / `tokensTotal` | Tokens per side; `null` when the harness did not report that side — never invented zeros |
| `latencyMs` | Wall-clock invocation latency (ms) |
| `costUsd` | Full cost in USD, or `null` — never a silent `$0` |
| `costSource` | `reported` (harness reported the price) \| `estimated` (dated reference price book only) \| `unknown` |
| `priceAsOf` | Price-book date (`YYYY-MM-DD`) for `estimated`, else `null` |

Rules:

- `unknown` cost is excluded from HYB-3.2 savings and shown as an explicit unknown share (`costUnknownShare`; bench report `costKnownAccepted`/`costUnknownAccepted`). HYB-0.1 full cost is computed only from normalized fields.
- `estimated` is allowed only from a validated dated price book (`ReferencePriceBook`: every entry needs `priceAsOf` + `source`). The default book is empty until HYB-3.5 populates the provider registry, so today unreported costs stay `unknown`.
- Zero/empty usage fixtures (no usage at all, cost-null parsers, all-zero usage) normalize to `null`/`unknown`, not zeros.

Harness usage matrix (`HARNESS_USAGE_MATRIX`, 8 rows):

| Harness | Usage signal | Cost signal |
|---|---|---|
| `claude-code` | structured JSON usage (`input_tokens`/`output_tokens`/`total_cost_usd`) | reported |
| `codex` | JSONL `turn.completed` usage | none → unknown |
| `gemini` | JSON stats (`stats.models.*.tokens`) | none → unknown |
| `opencode` | `--format json` step_finish tokens (QA-HYB-13); text mode prints no usage → unknown, V1 text-regex fallback kept | reported (`part.cost`) |
| `cursor-cli` | none | unknown |
| `dsh-headless` | none | unknown |
| `acp` | none | unknown |
| `generic-http` | pending HYB-3.5 provider registry | pending HYB-3.5 |

Note: history/analytics writers outside the invoker used to record a silent `$0` for unreported usage (QA-HYB-8, done 2026-12-12: unknown stays null, structural local zero only). The normalized invoker contract above is the source HYB-3.2 must consume.

## Feature snapshot (HYB-1.1 shadow, 2026-12-12)

Router v2 layer 2b starts as a pure **shadow recorder**: on every learning outcome the router optionally emits a feature snapshot of the moment of routing. Decisions do not change — `route()` stays pure and identical with or without a sink; `learn()` records after the decision and swallows sink errors.

Snapshot fields (20, all nullable; unknown = `null`, never a guessed `0`): `taskType`, `repoHash` (sha256 of repo identity, raw path never stored), `languages` (by file extension), `toolPresetClass`, `budgeterContextTokens`, `gatePresent`, `gateType`, `sensitivity`, `localOnly`, `deadlineMs`, `modelResident`, `freeVramMb`, `probeTtftMs`, `probeTokPerSec`, `harnessId`, `providerId`, `modelId`, `egressAllowed`, `routedToCloud`, `providerCacheMark`. Attached outcome: `gatePassed`, `firstPass`, `accepted`, `attempts`, `durationMs`, `escalationReason`.

Guarantees and boundaries:

- **Shadow only.** No `featureSink` → no-op. A throwing sink or a throwing `featureContext` provider never reaches the caller and never changes a decision.
- **No DB migration.** The capability DB is untouched; persistence belongs to the sink (e.g. JSONL append in `scripts/hybrid-bench.mjs`). Old lines without new fields parse tolerantly (missing → `null`); an unknown `schemaVersion` is rejected.
- **Completeness is measurable.** `hybridFeatureCompleteness()` reports present/missing fields, so HYB-1.2 training can require a minimum coverage instead of silently learning from empty features.
- **Bench producer.** `hybrid-bench run` records `features` plus `stdoutTail`/`stderrTail` (last 20 lines, ≤2000 chars) on every attempt (QA-HYB-3); fields the bench cannot measure (budgeter tokens, VRAM, probe, egress) stay honest `null`.

HYB-1.2 will train a shadow predictor `P(local first-pass)` and expected full cost on these snapshots; HYB-1.3 may enforce only after the HYB-0.2 kill-gate passes on a re-run.

## Router v2 shadow predictor (HYB-1.2, 2026-12-12)

Pure function, no model (`src/core/hybrid-router-v2.ts`): predicts `P(local first-pass)` and expected full cost from HYB-1.1 features, calibrated in shadow against the L2 `task_type` baseline. Enforce is forbidden until a report shows a win; HYB-1.3 additionally needs HYB-3.1 policy and a passed HYB-0.2 kill-gate on a re-run.

**Prediction.** Applies only when the class has ≥3 local samples (smoothed rate `(k+1)/(n+2)`). Adjustments to the class rate: gate present +0.05 / absent −0.05; model not resident −0.15; probe <5 tok/s −0.10; probe ≥20 tok/s +0.05; result clamped to [0.01, 0.99]. Expected full cost = local mean + (1−p)·cloud mean; if either mean is unknown the estimate is `null` (never $0, HYB-0.3). Samples are the first local attempt per task (arm `always-local`, fallback `router` attempt 1), so the derived HYB-0.2 router records are not double-counted.

**Shadow evaluation.** Leave-one-out Brier score vs the same smoothed L2 baseline, per class and in weekly ISO rows. Verdicts: `win` / `no-win` / `insufficient-data`.

**Real data (HYB-0.2 snapshot): insufficient data.** 2 local samples (read-only n=1, triage n=1), no applicable class. Honest narrowing: the candidate classes are read-only/patch/triage; the predictor stays shadow-only until real shadow data accumulates. Artifacts: `docs/hybrid-1.2-shadow-report.{md,json}`; reproduce with `node scripts/hybrid-bench.mjs shadow --input docs/hybrid-0.2-attempts.jsonl --out docs/hybrid-1.2-shadow-report.json`. **HYB-1.5 rerun (2026-12-20):** after the sampler fix (samples keyed by task+recordedAt), shadow over the 78 paid attempts gives 24 samples, 24 applicable, verdict `win` (Brier 0.2588 vs 0.2658; build class loses) — on repeats of the same 8 tasks, so enforce stays gated on HYB-1.6. Artifacts: `docs/hybrid-1.5-shadow-2026-12-20.{md,json}`, `docs/hybrid-1.5-calibration-2026-12-20.{md,json}`.

## Escalation bundle v2 (HYB-2.1, 2026-12-12)

`buildHybridEscalationBundle()` (`src/core/hybrid-bundle.ts`, bundle version 1) assembles the handoff package for a failed durable attempt. It reuses the v1 helpers from `escalation-context.ts` (`tailLines`, `extractScope`, `parseFailedTests`, `collectGitContext`) and leaves v1 untouched; switching production escalation to v2 belongs to HYB-2.2.

**Stable-prefix-first.** The bundle starts with the invariant sections — header (task/step/target, gate command and exit code, bundle version), SCOPE, original constraints, forbidden masks, and a prior-attempt summary capped at the last 5 — and only then adds volatile evidence: escalation reason, stdout/stderr tails, failing test names, `git diff --stat`, and a bounded `git diff`. The stable head is also exposed as `stablePrefixText`, so a compatible provider/cache layer can reuse the invariant prefix across attempts while volatile evidence changes below it.

**Masks and audit.** `masks.gateFiles` are derived from paths in the gate command unless passed explicitly; `masks.writeScope` records the allowed write boundary; `masks.forbiddenPaths` are cleaned and deduplicated. The structured `audit` object carries the validated escalation reason (an unknown value becomes `unknown`), task/step/target, gate command and exit code, bundle version, section list, masks, truncation flag, and generation time.

**Budgets and redaction.** Per-section caps use explicit in-section truncation markers, and the final global byte budget uses the v1-style truncation suffix. Under a very tight global budget, later volatile sections (and their markers) may be cropped first while the stable head survives. Secrets are redacted across the whole pack before truncation; `${secret:NAME}` references are preserved.

## Fix-not-redo escalation (HYB-2.2, 2026-12-12)

The execution loop now builds escalation bundle v2 at the single production call site (`executeStepWithEscalation` in `src/core/execution.ts`), replacing the v1 pack builder. The next (cloud) rung receives the bundle in its prompt via the existing recompiled-context path and is instructed to fix the existing artifact of the local attempt — diff and gate logs are inside the bundle — rather than re-solve the task from scratch (the `Fix-not-redo` constraint in the stable prefix).

What the switch wires in:

- Prior attempts of the step accumulate across escalations (`попытка N` lines) — the cloud rung sees the failure history of the step, not only the last attempt.
- Write-scope roots extracted from `WriteScopePolicy` (`allowedRoot` + `extraRoots`) become the write-scope mask in the bundle prompt; gate files derived from the gate command are masked too.
- The escalation reason is classified with the HYB-0.1 classifier (`classifyEscalationReason`) from observed signals (agent exit code, stdout/stderr, flake hint) and recorded in the bundle (`Классификация: …`) and in the audit.
- Audit action `execution.escalation.context_pack` now also carries `bundleVersion`, `escalationReason`, `masks`, and `fixNotRedo: true` alongside the existing sections/size/path fields.
- The same gate function re-runs after the cloud rung (the e2e test asserts gate calls = 2: local fail → cloud pass), so the artifact is verified under the original gate before acceptance.

Metrics: cloud-after-local attempts are measured separately from cloud-from-scratch through the HYB-0.1 bench `router` arm (token/cost comparison with and without the bundle uses bench records; no separate metric code added here). The v1 module (`escalation-context.ts`) remains for its own tests and other consumers; only the production call site switched.

Verification: `test/integration/test-escalation-context.mjs` — 15 checks (ST-129.5 pack/recompiled-context flow plus HYB-2.2 prompt markers, audit fields, same-gate rerun).

## Cross-harness bundle compatibility (HYB-2.4, 2026-12-12)

`buildHybridBundleForHarness(bundle, harnessId)` (`src/core/hybrid-bundle.ts`) renders the v2 escalation bundle (HYB-2.1) for a concrete executor. `bundleVersion: 1` and the stable-prefix-first order are identical in every adapter; only the volatile tail may change (degrade-to-prompt instruction, appended after the full bundle text, so `stablePrefixText` is byte-identical across harnesses).

| Harness | Mode | Native tools | Steward applies patch | Live smoke (honest) |
|---|---|---|---|---|
| `opencode` | `full` | yes | no (agent edits directly) | plugin-wrapper works (HYB-0.2); direct exe hangs — QA-HYB-4 |
| `claude-code` | `headless-prompt` | yes | no | pending login on this machine (no silent skip) |
| `codex` | `headless-prompt` | yes | no | not attempted — no keys/binary (no silent skip) |
| `gemini` | `headless-prompt` | yes | no | pending auth (precedent: Gemini pending-auth) |
| `cursor-cli` | `headless-prompt` | yes | no | not attempted (no silent skip) |
| `dsh-headless` | `session` | yes | no | not attempted (no silent skip) |
| `acp` | `session` | yes | no | not attempted (no silent skip) |
| `generic-http` | `degrade-to-prompt` | **no** | **yes** | pending HYB-3.5 — invoker does not exist yet, snapshot only |

Degrade-to-prompt (plain-HTTP providers without tool calls): the provider receives the full bundle plus a `PATCH-BEGIN`/`PATCH-END` instruction; it answers with a unified diff as text, and the steward applies the diff and re-runs the same gate. The degradation is never silent: `buildHybridBundleForHarness(bundle, 'generic-http').audit` carries `{mode: 'degrade-to-prompt', degradeToPrompt: true}`, the execution-loop audit record (`execution.escalation.context_pack`) carries `bundleHarnessId`/`bundleMode`/`degradeToPrompt`, and hybrid-bench attempt records carry `bundleMode`. An unknown harness id throws (`HYB-2.4: неизвестный harness bundle ...`) instead of silently skipping. In the execution loop the adapter is resolved only when the next executor declares `harnessId` and it is a known bundle harness; undeclared executors keep the plain bundle text and no invented mark.

Acceptance evidence: fake-invoker contract tests in `test/unit/test-hybrid.mjs` (all 8 harnesses: header, `Bundle-версия: 1`, SCOPE before `Причина эскалации`, identical `stablePrefixText`); generic-http snapshot `docs/hybrid-2.4-generic-http-bundle.md` (generated by building the fixture bundle and calling `buildHybridBundleForHarness(..., 'generic-http')`); live smokes remain honestly pending per harness as listed above, to be closed when binaries/keys exist or by HYB-3.5 for `generic-http`.

## User hybrid policy (HYB-3.1, 2026-12-12)

`src/core/hybrid-policy.ts` — пользовательская политика гибрида как данные:
схема (`HYBRID_POLICY_JSON_SCHEMA`, `additionalProperties: false`), строгий
валидатор `validateHybridPolicy` и чистая функция решения
`evaluateHybridPolicy`. Решение принимается по ожидаемой полной стоимости
при ограничении удержания и egress-границах, а не по одному successRate.

| Поле | Смысл/дефолт |
|---|---|
| `retentionTarget` | Цель удержания качества; по умолчанию `0.95`, диапазон `(0, 1]` |
| `maxFullCostPerAcceptedUsd` | Потолок полной стоимости за принятый артефакт (`null` — без потолка) |
| `localOnlyClasses` | Классы задач, которым облачный egress запрещён полностью |
| `sensitiveClasses` | Чувствительные классы: облако только к провайдерам из allowlist |
| `costTier` | `economy` \| `balanced` \| `quality` (дефолт `balanced`) |
| `exploreShare` | Доля explore-бюджета; `null` → по tier (`0.02/0.05/0.1`) |
| `providerAllowlist` | `null` — без ограничений; иначе только перечисленные провайдеры |
| `egressAllowlist` | Разрешённые хосты; точное имя или `*.суффикс` |
| `approvalBeforeCloudEscalation` | Требовать approval перед облачной эскалацией (ST-143.3) |
| `referencePriceOverrides` | Датированные override референсных цен (reuse HYB-0.3 книги) |

Невалидные комбинации отклоняются валидатором: класс одновременно в
`localOnlyClasses` и `sensitiveClasses`; `sensitiveClasses` без явного
`providerAllowlist`; непустой `egressAllowlist` при пустом
`providerAllowlist`; недатированные override цен; неизвестные ключи.

Семантика решения (`evaluateHybridPolicy`):

- local-only класс → `target: local`, egress запрещён полностью;
- sensitive класс → облако только если провайдер в allowlist (отсутствие
  провайдера = отказ, не пропуск);
- потолок задан, а ожидаемая стоимость неизвестна → `ceilingUnverifiable: true`
  (unknown ≠ $0 по HYB-0.3; решение не маскируется под «дёшево»);
- ожидаемая стоимость выше потолка → `target: local` с пометкой превышения;
- `approvalRequired` выставляется только для маршрутов в облако.

Паритет схем: ядро (`HYBRID_POLICY_JSON_SCHEMA`) и зеркало
`HybridPolicySchema` в RPC (`src/rpc.ts`) обязаны быть идентичны — это
проверяется тестом; CLI-режим `node scripts/hybrid-bench.mjs policy
--input <policy.json>` печатает нормализованную политику (exit 1 с
построчными ошибками для невалидного входа). Dashboard/GUI в этой задаче не
менятся: схема готова к потреблению, как только появится policy-поверхность.
Применение политики в маршрутизации (enforce) — HYB-1.3; оно по-прежнему
блокировано гейтом HYB-1.2 (shadow — insufficient-data на старом корпусе;
kill-gate HYB-0.2 пройден 20.12.2026 на платных повторах; перепрогон shadow
по 78 платным попыткам выполнен как HYB-1.5 и дал win на повторах тех же
задач, но enforce требует выигрыша на различных задачах — HYB-1.6), поэтому
здесь политика только описывает и проверяет решение, не включая его.

## Pareto weekly report (HYB-3.2, 2026-12-12)

`src/core/hybrid-weekly.ts` builds a weekly Pareto report over HYB-0.1 bench
attempt records (`HybridAttemptRecord[]`), complementing `weekly-compounding.ts`
(ST-121.4), which aggregates steward history/gate-outcome rows. Records are
grouped by ISO week (UTC) of `recordedAt`; records with an unparseable timestamp
count only in the overall slice and increment `totals.invalidRecordedAt`.

Each week slice reuses `buildHybridBenchReport`: per-arm accepted/tasks with
denominators, paired retention vs the always-cloud counterfactual
(`cloudAccepted`/`cloudTasks`, `pairedTasks`), full-cost saving vs always-cloud,
p50/p95 time-to-accepted, first-pass rates, escalation-reason distribution, and
per-class rows. Full cost includes double-pay: a router-arm task accepted on the
cloud attempt after a local failure is charged the local attempt plus the cloud
attempt (the HYB-0.1 outcome builder stops counting at acceptance). Unknown cost
is excluded from averages and stays visible (`costUnknownAccepted`,
`costUnknownAttempts`); when no known cost exists the saving is `null`, never $0
(HYB-0.3).

The methodology caveat stands next to the numbers verbatim:
«Контрфактическая оценка ≠ бухгалтерская цифра» — always-cloud is a
counterfactual baseline on the same corpus tasks, not an invoice.

CLI: `node scripts/hybrid-bench.mjs weekly --input <attempts.jsonl> [--out <weekly.json>]`
prints the Russian markdown report; exit 1 if the input had parse errors (the
report is still written).

Real-data snapshot: `docs/hybrid-3.2-weekly-report.{md,json}` generated from the
HYB-0.2 dataset (`docs/hybrid-0.2-attempts.jsonl`): 1 week (2026-W50),
always-cloud 3/6 accepted, always-local 0/2, saving `null` (cloud cost
unreported). Aggregation tests: `test/unit/test-hybrid.mjs` (60 checks).

## Universal provider registry and generic HTTP (HYB-3.5, 2026-12-12)

`src/core/hybrid-providers.ts` is the provider registry: presets, strict
config validation, OpenAI/Anthropic-compatible request builders and a
capability probe. `src/invokers/generic-http-invoker.ts` is the generic HTTP
invoker behind it. Two compat modes: `openai` (`/chat/completions`, tools,
structured output; models at `/models`) and `anthropic` (Messages API
`/v1/messages`; models at `/v1/models`). Builders emit url/headers/body only —
no secret anywhere in builder output; auth headers are added at invoke time.

| preset | compat modes | models | auth modes | live smoke |
|---|---|---|---|---|
| `deepseek` | openai `https://api.deepseek.com`, anthropic `https://api.deepseek.com/anthropic` | `deepseek-chat`, `deepseek-reasoner` | bearer, api-key-header | pending-auth (no key on this machine) |
| `gigachat` | openai `https://gigachat.devices.sberbank.ru/api/v1` | `GigaChat-2-Max`, `GigaChat-2-Pro`, `GigaChat-2-Lite` | oauth-token, bearer | pending-auth (no key on this machine) |

Validation (`validateHybridProviderConfig`): `https` required (plain `http`
only for loopback hosts with explicit `allowLoopback`, for tests); metadata and
link-local/private hosts are blocked (`169.254.169.254`,
`metadata.google.internal`, `100.100.100.200`, `169.254/16`); URL credentials
are rejected; every fetch uses `redirect: 'error'` so no redirect can land on a
metadata address; keys exist only as `${secret:NAME}` references — plain-text
keys are rejected, the invoker resolves the value through an injected resolver
and never logs it (errors are redacted to `***`).

Prices: both presets ship `referencePrices: []` deliberately — no prices are
hardcoded from blogs or memory. Dated entries (`priceAsOf` + `source`, HYB-0.3
`ReferencePriceEntry`) can be added per provider; secondary sources are
detected by `isSecondaryPriceEntry` and must be treated as unverified. Until
dated entries exist, the HYB-0.3 default book stays empty and unreported costs
remain `unknown`, never `$0`.

Probe (`probeHybridProvider`): GETs the models endpoint per compat mode and
returns dated, cacheable facts — `models` from the response, `contextTokens`,
`toolCalling`, `streaming` and `structuredOutput` honestly `null` (models
endpoints do not attest them), `usageReturned` only when an explicit completion
ping is requested. `isHybridProviderProbeFresh` (TTL 7 days by default) marks
staleness for the later HYB-3.7 matrix and HYB-1.1 features.

`GenericHttpInvoker` treats `providerId` as a separate dimension from the
harness enum: it is deliberately NOT added to `HARNESS_VALUES`/`resolveInvoker`
(no tool-schema churn); execution-loop wiring/circuit-breaking is HYB-3.6.
Before the first request it evaluates the HYB-3.1 policy (`evaluateHybridPolicy`)
against the endpoint host: deny or local-only → exit 2 with zero fetches made;
`approvalRequired` → refuse (the invoker cannot approve). Response usage is
normalized through HYB-0.3 (`normalizeParsedUsage`) with the provider's dated
book — estimated only from dated entries, otherwise `unknown`. The HYB-2.4
degrade-to-prompt bundle path for `generic-http` is unchanged and now has a real
invoker behind it.

CLI: `node scripts/hybrid-bench.mjs providers [--input <provider.json>]` lists
presets or validates one config. Acceptance evidence: fake `node:http` loopback
server tests in `test/unit/test-hybrid.mjs` (70 checks — both compat modes
invoke + normalized usage, dated-book estimated cost, probe models/freshness,
egress refusal with unchanged hit count, echo-secret 500 redaction). Live
smokes stay honestly pending-auth for both presets until keys exist.

## Gated Router v2 enforce (HYB-1.3, 2026-12-12)

`decideHybridRouterV2Enforce` (src/core/hybrid-router-v2.ts) combines the HYB-1.2 shadow predictor with HYB-3.1 policy evaluation. It is machinery only: activation is gated, and the current gate is closed.

Decision layers, in order:

1. **Hard policy first.** Local-only classes, egress denial (sensitive class without an allowlisted provider, missing endpoint host, provider not allowlisted), or an exceeded full-cost ceiling force `local` regardless of the gate or the predictor.
2. **Gate.** Enforce requires a recorded gate `{shadowVerdict: 'win', killGatePassed: true}`. The current record `HYBRID_ROUTER_V2_CURRENT_GATE` is `{shadowVerdict: 'insufficient-data', killGatePassed: true}`: the HYB-0.2 kill-gate component now **passes** (three paid repeats on 2026-12-20, pooled retention 24/24 at 62.6% saving — see the paid-repeats section above), but the recorded shadow verdict stays `insufficient-data`: HYB-1.5 (2026-12-20) re-ran shadow/calibration on the 78 paid attempts after the sampler started keying samples by task+recordedAt (corpus repeats count separately) and got a **win** on 24/24 applicable samples (Brier 0.2588 vs L2 baseline 0.2658; `docs/hybrid-1.5-shadow-2026-12-20.*`) — however those samples are repeats of the same 8 tasks with identical feature snapshots, weaker evidence than distinct tasks. The remaining precondition is a shadow-win on distinct tasks/production samples (**HYB-1.6**). With the gate closed every decision is `enforced: false`, `canaryShare: 0`, and routes by policy alone — a passed kill-gate alone does not open enforce.
3. **Predictor applicability.** Below 3 samples per class the predictor does not apply; the decision falls back to policy without pretending a v2 choice was made.
4. **Retention rollback.** When observed retention falls below `policy.retentionTarget` (default 0.95) the decision rolls back to `cloud` with `rolledBack: true` and `canaryShare: 0`.
5. **Canary slot.** Inside the gate the cohort share is `policy.exploreShare` (economy 0.02 / balanced 0.05 / quality 0.1); slots at or above the share fall back to policy.
6. **Expected full cost under the retention constraint.** The cohort routes `local` only when the expected full cost is known and does not exceed the known cloud mean; unknown cost routes `cloud` — cheapness is never assumed from missing data (unknown ≠ $0, HYB-0.3). `approvalRequired` follows policy and applies to cloud targets only.

Production `route()` in src/router.ts is unchanged; the enforce decision is a pure function for callers, and execution wiring stays off until a shadow win is recorded on distinct tasks (HYB-1.6) — the kill-gate half of the conjunction passed on 2026-12-20, and the repeats win (HYB-1.5) does not open it. Tests: `node test/unit/test-hybrid.mjs`, covering the closed current gate (insufficient-data/true), win-without-kill-gate, open-gate local/cloud/unknown-cost choices, rollback, local-only precedence, canary slot, and non-applicable classes.

## Router v2 calibration and threshold sweep (HYB-1.4, 2026-12-12)

`evaluateHybridRouterV2Calibration` (src/core/hybrid-router-v2.ts) scores the HYB-1.2 predictor on shadow samples and sweeps decision thresholds. It only recommends: the recommendation object always carries `applied: false, requiresPolicy: true`, and no threshold or explore share changes without a user policy (HYB-3.1) or the HYB-1.3 canary.

Calibration: 10 bins over predicted P(local first-pass) with per-bin counts, mean predicted and observed rate (nulls rendered as —, never as 0), overall and per-class/per-week Brier and ECE with denominators. Predictions are in-sample (class statistics include the sample itself; the leave-one-out view lives in the HYB-1.2 shadow report), so ECE/Brier here are calibration diagnostics, not out-of-sample guarantees. Counterfactual caveat, verbatim next to the numbers: «контрфактическая оценка ≠ бухгалтерская цифра» — sweep retention/cost are counterfactuals against the always-cloud arm, not accounting figures.

Sweeps: threshold grid [0.3 … 0.8] routes local iff p ≥ t over the always-cloud-accepted tasks, reporting retention proxy, expected full cost (unknown-cost tasks excluded and counted, never $0) and saving vs always-cloud; the recommended threshold maximises saving subject to retention ≥ `retentionTarget` (default 0.95). Explore grid [0, 0.02, 0.05, 0.1, 0.2] blends the all-cloud mean with the routed cost at the recommended threshold; a recommended explore share is emitted only at confidence `ok`.

Drift: consecutive ISO weeks (≥2 samples each) compared by total variation distance over task-class shares, language multi-label shares (approximate TVD), and repo-hash shares; rows with TVD > 0.3 are flagged. Confidence tiers by applicable samples: <6 `insufficient-data` (recommendations forced null), <20 `low`, otherwise `ok`.

CLI: `node scripts/hybrid-bench.mjs calibrate --input <attempts.jsonl> [--out <calibration.json>]`. Physical snapshot: `docs/hybrid-1.4-calibration-report.{md,json}` generated from the HYB-0.2 dataset (2 samples, 0 applicable — confidence `insufficient-data`, both recommendations null). Tests: `node test/unit/test-hybrid.mjs` (81/81), covering bins/ECE, the separable sweep fixture, drift flip detection, policy-unchanged, and the real-data insufficient-data path.

## Per-step hybrid presets (HYB-2.3, 2026-12-12)

`resolveHybridStepPreset` (src/core/hybrid-presets.ts) resolves per-step presets when the task/step flag `hybrid: true` is set — a routing flag distinct from the tool-permission policy also named "hybrid". The gate is always `objective`.

| Step kind | Task types | Preset | Target | Tools mode |
|---|---|---|---|---|
| planner/explore | read_file, explore/planner aliases | planner-explore-local-readonly | local | read-only (rung hint local-readonly) |
| edit | write_file, apply_diff, mission, run_tests | edit-local-patch | local | diff-first/schema-first (rung hint local-full) |
| review | review, github_create_pr, jira_update_task | review-policy | by HYB-3.1 policy | policy |
| other | anything else | policy-fallback | by HYB-3.1 policy | policy |

Degradation ladder: `hybridDegradationEnabled` turns the ladder on by default only in hybrid mode (hybrid + escalation enabled); outside hybrid mode the previous explicit opt-in (`escalation.degradation.enabled`) is unchanged. When `hybrid` is not exactly true the resolver returns null and execution behaves byte-identically to before (the empty instruction is filtered out of the prompt prefix) — non-hybrid regression covered by the existing escalation/dry-run suites.

Flags: `TaskDefinition.hybrid` (scheduled tasks, persisted as part of the whole definition) and `MissionSpec.hybrid` (ad-hoc missions, forwarded as `metadata.hybrid` which execution reads). Dry-run preview: when a task definition carries `hybrid: true`, its `DryRunTaskItem` gains an additive `plannedRoute` {preset, target, toolsMode, gate, degradationDefaultOn, taskClass}; the RPC `DryRunTaskItem` schema has no `additionalProperties: false`, so the extra field passes untouched (rpc.ts unchanged). The run-panel path is not wired this task — callers there may set `metadata.hybrid` directly. Tests: `node test/unit/test-hybrid.mjs` (87/87) — resolver table, degradation table, dry-run `plannedRoute` present/absent.

## Local Lab doctor (HYB-3.3, 2026-12-12)

`runLocalModelDoctor` (src/core/local-model-probe.ts) is the onboarding first screen built on the ST-129.14 probe (reused per candidate, not duplicated): `agent-steward local-model doctor [--json] [--load] [--tools-smoke]` probes every candidate and reports reachability, the VRAM-budget tier, and per-model rows {numCtx vs required, GPU %, CPU-spill, ttft (first-token ms), tok/s from eval_count/eval_duration, optional tool-call smoke}. The tier (`recommendedTierForVramDoctor` over the local-vram policy bytes — `AGENT_STEWARD_VRAM_BYTES`, default 8 GiB) is small ≥8 GiB (triage/read-only/small patch), medium ≥16 GiB (plus patch 9B), large ≥24 GiB (large Q4/MoE candidates); a tier counts as confirmed only when the probe itself shows an ok/not-loaded, spill-free model at or below it — external benchmarks never confirm anything. Suggested `num_ctx` is measured first-request tokens plus the documented margin (`LOCAL_MODEL_DOCTOR_CTX_MARGIN_TOKENS` = 4096, rounded up to 1024), rendered as a Modelfile suggestion; doctor creates and applies nothing (`setup --create` remains the only path that writes a Modelfile). Missing candidates land in `pullList` (`ollama pull …`). Exit codes: 0 = any model ok, 1 = reachable but none ok/degraded, 2 = Ollama unreachable (`doctorExitCode`); text mode is `formatDoctorReport`, JSON mode the raw report. The `probe` subcommand is unchanged.

Physical run on this machine (default 8 GiB policy, no `--load`): reachable, tier `small` not confirmed — qwen3-light reports ctx_too_small (2048 < 4096 required) and mimo-v2.6:9b is medium-tier but not loaded, exit 1; pull list names both large candidates. Tests: `node test/unit/test-local-model-probe.mjs` (21 checks) — tier boundaries, suggestion rounding, fake-Ollama ok/spill/unreachable doctor paths with tool smoke.

## Provider failover chains and cooldown ledger (HYB-3.6, 2026-12-12)

`src/core/hybrid-failover.ts` implements the gateway-style failover lesson at the hybrid step: the step executor receives an ordered provider chain from the HYB-3.1 policy (`resolveHybridFailoverChain` — registry preset order [deepseek, gigachat] plus known custom providers, filtered by `providerAllowlist` when set; the allowlist itself is sorted during policy cleaning, so chain order is deliberately the registry order, not policy text order).

Only **transport** failures advance the chain (`classifyHybridTransportFailure`): HTTP 402 (Insufficient Balance) / 429 / 5xx as the invoker exit code, timeouts (`timedOut` or exit 124), and network errors (exit 1 with ECONN*/ETIMEDOUT/ENOTFOUND/fetch-failed markers). Each switch is reported through the injectable `onSwitch` callback (audit hook, mirroring ST-143.4 `mission.cloud_failover`); a gate-`fail` never reaches the chain — it is a verdict handled by the caller outside invoke (infra ≠ stable-fail, escalation taxonomy preserved), and a local refusal (exit 2: egress/approval/secret/model) stops the chain immediately instead of shopping for a provider that would repeat the same refusal. When every provider fails transport (or the whole chain sits in cooldown) the outcome is `infraFail: true` / `exhausted: true` with the last transport result — an infrastructure failure, not a task failure.

Cooldown ledger: after `DEFAULT_HYBRID_FAILOVER_THRESHOLD` (= 3) consecutive transport errors a provider is skipped until `cooldownUntil` (default `DEFAULT_HYBRID_FAILOVER_COOLDOWN_MS` = 5 minutes; both are caller parameters — the documented defaults). State lives in the SQLite table `provider_cooldown_ledger` (schema step to:19 in `src/db/schema.ts`, `SCHEMA_VERSION=22`; storage in `src/db/cooldown-ledger.ts`), shared by all matrix clones so a dead endpoint is not hammered clone after clone. After expiry the provider is half-open: one trial attempt; success resets the counter and clears `cooldownUntil`, another transport error re-arms cooldown from that moment. Time is injected (`now`), so tests are deterministic. Two entry points: `invokeWithHybridFailover` for plain invoke chains and `createHybridFailoverExecutor` (StepExecutor wrapper mirroring ST-143.4, advancing only on transport-classified errors). Tests: `node test/unit/test-hybrid.mjs` (93/93) — classifier table, chain resolution, pure cooldown transitions, fake 402 → next provider works, all-down → infraFail, gate-fail/local-refusal do not advance, SQLite ledger roundtrip on a temp DB.

## Harness capability matrix and conformance probe (HYB-3.7, 2026-12-12)

`src/core/harness-matrix.ts` builds the machine-readable capability matrix **from the invoker registry** (`HARNESS_VALUES`/`resolveInvoker` in `src/invokers/agent-invoker.ts`): binary and headless args come from `buildCommand({env:{}})`, usage/cost from `HARNESS_USAGE_MATRIX` (HYB-0.3 — one source, not duplicated), and the semantic columns (worktree isolation via steward cwd per step, session resume flags, structured output, tool policy) are curated per verified invoker contracts. `node scripts/harness-matrix.mjs` regenerates `docs/harness-matrix.json` and the dated table in `docs/COMPATIBILITY.md` (generated region between the HYB-3.7 markers) in one command; `--check` fails on registry drift.

The conformance probe (`probeHarnessConformance`) runs `--version` (fallback `-v`) and parses the version. Live probe on this machine (2026-12-12): opencode 2.2.3, claude-code 2.1.337 and gemini 0.73.0 are `compatible`; codex, dsh-headless, acp and cursor-cli binaries are absent from PATH here and honestly reported `missing`. For `dsh-headless` the probe additionally verifies the headless shape (`--headless run --help` mentions `headless`): DeepSeek Harness is pinned to **0.1.x** (developer preview with expected breaking changes) — any other version or a lost shape is `known-incompatible`, never a silent misparse. Windows `.cmd` npm shims are resolved via PATH and launched through cmd.exe with constant probe args.

Tests: `test/integration/test-invokers.mjs` (matrix = registry parity, version parsing + dsh pinning table, probe on fake binaries of every harness) and the HYB-3.7 grep-gate in `test-docs`. No new suite: counters unchanged (165/176/161).

## Public Pareto showcase (HYB-5.1, updated 2026-12-20)

`scripts/hybrid-pareto-showcase.mjs` derives the public artifact
`reports/hybrid-pareto-0.2.json` from the three dated paid HYB-0.2 repeats of
2026-12-20 (`docs/hybrid-0.2-repeat-2026-12-20{,-r2,-r3}.json`, latest
`generatedAt` 2026-12-20T14:37:27.062Z) — pooled task-run-wise (8-task corpus
× 3 repeats = 24 task-runs per arm), no bench re-run. The kill-gate verdict is
**computed** from the recorded rule (retention ≥ 95% with ≥ 30% full-cost
saving, or a task class with local first-pass ≥ 60% and a full-cost win), not
pasted: pooled it computes **PASSED** (retention 24/24 = 100%, saving 62.6%,
per-repeat 46.6–76.5% — see the paid-repeats section above; unknown cost is
never shown as $0, and in these repeats unknown counts are 0). The previous
showcase derived from the 2026-12-12 snapshot (retention 33.3% over
denominator 3, saving `null`, NOT passed) is superseded as public evidence by
the paid repeats; the dated snapshot artifacts themselves are unchanged. The
evidence page (`scripts/build-site.mjs`, ST-122.2) renders the dated pooled
numbers plus a per-repeat table — retention vs always-cloud, full-cost saving
or `null` with the reason, first-pass by class, methodology — in an
`evidence-hybrid-pareto` section; launch post texts (docs/POSTS.md, deleted by
the 2026-12-22 pivot) carried the same dated figures instead of promises, and the
ST-77.1 30-day re-measurement (~2027-01-09) now includes a fresh Pareto
snapshot on a new day. Publication itself remains the manual §3.5 tail.

## Universal and RU evidence recipes (HYB-5.2, 2026-12-12)

On top of the HYB-5.1 Pareto showcase, `docs/RECIPES.md` now carries four
gate-passed recipes for non-OpenCode hybrid paths (`src/core/recipes.ts`,
library 9 → 13):

- `hybrid-deepseek-generic-http` — local attempt → objective gate →
  escalation to DeepSeek direct via generic-http (HYB-3.5). Recorded gate:
  `node test/unit/test-hybrid.mjs` at commit `6756090` (HYB-3.5 fake-HTTP
  provider wiring). Cloud leg is **pending-auth**: no key on the dev machine
  (2026-12-12), so no live call is claimed.
- `hybrid-gigachat-generic-http` — same shape for GigaChat (OAuth token via
  `${secret:NAME}` only). Same recorded local-leg gate/commit as above;
  cloud leg **pending-auth**.
- `hybrid-ru-docs-gate` — Russian-language scenario: prompt and artifacts in
  Russian, gate over RU texts/localization (`node test/unit/test-docs.mjs`
  at `af8cece`, HYB-5.1).
- `hybrid-dsh-conformance` — `dsh` executor scenario: the conformance probe
  pins headless interface 0.1.x and checks output shape, honestly failing as
  `known-incompatible` instead of silent misparse (HYB-3.7). Recorded gate:
  `node test/integration/test-invokers.mjs` at `4b2e768` (probe on fake bins).
  The live `dsh` binary is absent on the dev machine (`missing` verdict in
  `docs/harness-matrix.json`).

Honesty contract: the recipes library requires `passed: true` evidence, so
only legs that truly passed are recorded — unexercised legs are documented as
pending in each recipe's YAML prompt, never claimed passed. The provider
registry registers no dated reference prices (`referencePrices: []` by
design), so the recipes make no price claims; when dated prices are
registered they will be quoted from the registry only (HYB-3.5). Review gate:
grep-check in `test/unit/test-docs.mjs` (all four ids + `pending-auth` +
`referencePrices`, no free/cheapest claims) and `test/unit/test-recipes.mjs`
(100 checks, library count 13, balanced pick unchanged).

## Check

```bash
npm run build
npm run test:router          # формулы, flywheel, снимки, статические правила
npm run test:capability-map  # регрессия SQLite-карты после выноса формул
npm run test:lora-capability  # ST-51: адаптеры, shadow-only и canary-гейт
npm run test:docs
```

The subpath contract checks `test-router.mjs`: including the absence of `@opencode-*` and `src/db` in the import graph, parity of formulas with `capability-repo` and priority of the static rule.
