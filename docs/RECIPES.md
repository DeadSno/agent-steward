# Gate-passed recipes (S-4)

Translations: [English](RECIPES.md) · [Русский](RECIPES.ru.md) · [中文](RECIPES.zh.md) · [Türkçe](RECIPES.tr.md).

A recipe is not a snippet "because examples are nice". It is a pipeline YAML
plus the **objective evidence that its gate actually passed**. The library only
contains recipes that survived `verifyRecipe()`: valid YAML, a declared
`qualityGate` on a step, and a matching `objective: true` / `passed: true`
record with a date and a commit.

> **Release boundary (0.1.5).** Gate-passed pipeline recipes and their evidence remain part of the target pipeline-as-code surface. The 0.1.5 build also carries legacy entries tied to removed periphery (budget guard, docs-drift, notifications sink) and ST-47 smart recipe selection/generation; those are staged for removal in SCOPE-3/4. The four `hybrid-*` rows below are the target evidence records for the kept generic-HTTP and conformance adapters.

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

Target evidence recipes (also present in 0.1.5):

| id | Task type | Objective gate | Evidence commit |
|---|---|---|---|
| `hybrid-deepseek-generic-http` | `hybrid-provider` | `node test/unit/test-hybrid.mjs` | `6756090` (HYB-3.5) |
| `hybrid-gigachat-generic-http` | `hybrid-provider` | `node test/unit/test-hybrid.mjs` | `6756090` (HYB-3.5) |
| `hybrid-ru-docs-gate` | `hybrid-provider` | `node test/unit/test-docs.mjs` | `af8cece` (HYB-5.1) |
| `hybrid-dsh-conformance` | `hybrid-provider` | `node test/integration/test-invokers.mjs` | `4b2e768` (HYB-3.7) |

In 0.1.5 the library additionally lists `open-spec`, `capability-router`,
`reliability-scorecard`, `budget-guard-nightly`, `docs-drift-guard`,
`external-conformance-kit`, `github-result-sink`, `hybrid-escalation-mission`
and `matrix-fanout-update`. Entries for removed periphery disappear with it; the
methodology contract below applies to every retained entry.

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

## Legacy 0.1.5 smart recipes (ST-47)

The 0.1.5 build also ships opt-in smart recipe selection/generation
(`recipeSelectionCriteria`, `smartRecipeConfig`, `selectSmartRecipe`,
`buildPipelineFromRecipe`, `generateSmartRecipePipeline`). It is pure and never
writes scheduler/database state: the result is a `PipelineApplyPlan` from
`planPipelineApply()`, and it never calls `executePipelineApply()`. Generated
pipelines preserve every `qualityGate` so recorded evidence remains applicable.
This self-configuring recipe generation is legacy periphery scheduled for
removal with the scheduler in SCOPE-3/4; it is documented here only so the 0.1.5
surface stays honest.
