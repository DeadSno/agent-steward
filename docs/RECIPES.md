# Gate-passed recipes (S-4)

Translations: [English](RECIPES.md) · [Русский](RECIPES.ru.md) · [中文](RECIPES.zh.md) · [Türkçe](RECIPES.tr.md).

A recipe is not a snippet "because examples are nice". It is a pipeline YAML
plus the **objective evidence that its gate actually passed**. The library only
contains recipes that survived `verifyRecipe()`: valid YAML, a declared
`qualityGate` on a step, and a matching `objective: true` / `passed: true`
record with a date and a commit.

`agent-steward/core` exports `listRecipes()`, `getRecipe()`, `verifyRecipe()`,
`verifyRecipeById()` and `verifyAllRecipes()`. The CLI exposes the same library:

```bash
agent-steward recipes list --json
agent-steward recipes list --task-type routing --json
agent-steward recipes verify --json
agent-steward recipes verify open-spec
```

`recipes verify` exits 0 only when every declared gate is covered by evidence.
It exits 1 for an unknown id, a mutated gate or an uncovered `qualityGate`, and
2 for bad CLI arguments.

## Library format

| Field | Meaning |
|---|---|
| `kind`, `version`, `format` | `recipe-library`, `1.0`, `agent-steward.gate-passed-recipes` |
| `recipeCount` / `recipes` | Number of entries and the entries themselves (sorted by `id`) |
| `recipes[].id`, `title`, `taskType`, `description`, `tags` | Stable identity and intent |
| `recipes[].yaml` | A complete `opencode.pipeline.yaml` document (validated by `parsePipelineYaml`) |
| `recipes[].gates[]` | One entry per objective gate: `stepId`, `command`, `evidence` |
| `gates[].evidence` | `command`, `passed: true`, `objective: true`, `source`, `recordedAt`, optional `commit` |
| `methodologyUrl` | Link to this section, always next to the verification result |

## Included recipes

| id | Task type | Objective gate | Evidence commit |
|---|---|---|---|
| `open-spec` | `pipeline-spec` | `node test-open-spec.mjs` | `9db0d75` (S-1) |
| `capability-router` | `routing` | `node test-router.mjs` | `bb9f567` (S-2) |
| `reliability-scorecard` | `metrics` | `node test-scorecard.mjs` | `16e5606` (S-3) |
| `budget-guard-nightly` | `budget-guard` | `node test/integration/test-budget.mjs` | `9ab6cd2` (ST-143.9) |
| `docs-drift-guard` | `docs-guard` | `node test/unit/test-docs.mjs` | `9ab6cd2` (ST-143.9) |
| `external-conformance-kit` | `conformance` | `node scripts/conformance-external.mjs --self` | `9ab6cd2` (ST-143.9) |
| `github-result-sink` | `github-sink` | `node test/unit/test-notifications-dedup.mjs` | `9ab6cd2` (ST-143.9) |
| `hybrid-escalation-mission` | `hybrid-escalation` | `node test/integration/test-mission-run.mjs` | `9ab6cd2` (ST-143.9) |
| `matrix-fanout-update` | `matrix` | `node test/integration/test-matrix.mjs` | `9ab6cd2` (ST-143.9) |
| `hybrid-deepseek-generic-http` | `hybrid-provider` | `node test/unit/test-hybrid.mjs` | `6756090` (HYB-3.5) |
| `hybrid-dsh-conformance` | `hybrid-provider` | `node test/integration/test-invokers.mjs` | `4b2e768` (HYB-3.7) |
| `hybrid-gigachat-generic-http` | `hybrid-provider` | `node test/unit/test-hybrid.mjs` | `6756090` (HYB-3.5) |
| `hybrid-ru-docs-gate` | `hybrid-provider` | `node test/unit/test-docs.mjs` | `af8cece` (HYB-5.1) |

HYB-5.2 honesty notes (recorded 2026-12-12): the four `hybrid-*` rows above
record the **local leg** gate passes — the library requires `passed: true`
evidence, and the cloud legs cannot honestly claim a pass yet. DeepSeek direct
and GigaChat (generic-http, HYB-3.5) are **pending-auth**: no keys/OAuth tokens
on the dev machine, so only fake-HTTP wiring is proven by the suites; the live
call is documented in each recipe's YAML prompt. The `dsh` scenario's live run
is pending for a different reason — the binary is absent on the dev machine
(`missing` verdict in `docs/harness-matrix.json`); its conformance pin (0.1.x,
shape check, honest `known-incompatible`) is proven on fake binaries by
test-invokers. The provider registry (`src/core/hybrid-providers.ts`) registers
**no dated reference prices** (`referencePrices: []` by design), so these
recipes make no price claims at all — when dated prices are registered, they
will be quoted from the registry only.

The nightly `opencode.pipeline.yaml` example is deliberately **not** in the
library: its `npm test` gate currently fails on unrelated profile baselines
(B-3.1), so calling it gate-passed would be dishonest.

<a id="methodology"></a>

## Methodology

1. **Evidence before prose.** A recipe is admitted only with a recorded gate
   pass. The verifier requires `passed === true` and `objective === true`;
   a model saying "it worked" is not evidence.
2. **Command identity.** `gates[].command` must equal both
   `steps[].qualityGate` in the YAML and `evidence.command`. Whitespace is
   normalized, semantics are not guessed.
3. **No orphan gates.** Every `qualityGate` present in the YAML must have a
   matching evidence entry. Adding a new gate without a proof makes
   `verifyRecipe()` fail.
4. **Pure and deterministic.** `verifyRecipe()` parses YAML with the shared
   parser, reads no database and disk beyond its arguments, runs no commands,
   does not mutate inputs, and emits stable JSON suitable for CI artifacts.
5. **Snapshot, not a live claim.** The embedded evidence records a gate that
   passed at a known commit on 24.11.2026. The verifier proves the *recipe and
   its evidence agree*; it does not re-run the command. Re-run the gate in the
   target project before trusting it there. `docs/RELIABILITY.md` reports what
   actually happened in live runs.

New recipes are added with a real gate result from a merged change, plus a test
in `test-recipes.mjs` that exercises both the happy path and a tampered copy.
`test-docs.mjs` keeps the suite counters and module lists in sync.

## Smart recipes / self-configuring pipelines (ST-47)

Selection and generation are pure and opt-in. Nothing is written to the
scheduler, database or OS: the result of `generateSmartRecipePipeline()` is a
`PipelineApplyPlan` from `planPipelineApply()`, so the caller sees exactly which
tasks **would** be created/updated before deciding to apply them.

- `recipeSelectionCriteria(history)` derives `first_pass_rate` only from runs
  with an explicit first-attempt signal (`firstPass`, or `success` plus
  `attempts`/`retries`). With no such data the field is `null` (not zero) and
  honest reasons explain the fallback. It accepts a plain array or `RunMemory`.
- `smartRecipeConfig(history)` adapts `RecipeConfig`: high first-pass rate
  (`>= 0.9`, sample `>= 3`) selects `fast`, low (`< 0.5`) selects `thorough`.
  The chosen strategy drives timeout, retries and priority in `defaults`.
- `selectSmartRecipe(history, { taskType })` considers only gate-passed recipes
  and breaks ties by id, so the result is deterministic. Unknown task types
  return `ok: false` with a reason instead of silently inventing a recipe.
- `buildPipelineFromRecipe(recipe, config)` re-serializes the recipe YAML with
  the new defaults and **keeps every `qualityGate` untouched**, so the recorded
  gate evidence remains applicable. The generated YAML is round-tripped through
  `parsePipelineYaml()` before it is returned.
- `generateSmartRecipePipeline()` chains selection → build → dry_run and
  returns `reasons` for every stage. It never calls `executePipelineApply()`.

Verified by `test-recipes.mjs` (60 checks): YAML validity, gate/command
identity, evidence fields, immutability, deterministic output, tamper cases,
the CLI contract, first-pass selection and idempotent dry-run replay.
