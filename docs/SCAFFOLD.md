# Scaffolding from gate-passed recipes (Detail 3.19 / S-6)

Translations: [English](SCAFFOLD.md) · [Русский](SCAFFOLD.ru.md) · [中文](SCAFFOLD.zh.md) · [Türkçe](SCAFFOLD.tr.md).

One team creates a minimal project from a recipe that has already passed the objective gate. The recipe is taken from the [RECIPES.md](RECIPES.md) library; before being recorded it is re-verified with `verifyRecipe()`, so an "example for its own sake" will not make it into a fresh check-out.

<a id="methodology"></a>

## Usage

```sh
agent-steward scaffold open-spec --out ./my-project
agent-steward scaffold capability-router --out ./my-project --json
agent-steward scaffold reliability-scorecard --out ./my-project --force
```

Public API from `agent-steward/core`:

```js
import { scaffoldFromRecipe, scaffoldFromRecipeId } from "agent-steward/core";
const result = scaffoldFromRecipeId("open-spec", "./my-project");
```

CLI exit codes: `0` — project created, `1` — recipe not found / did not pass
validation or files already exist, `2` — invalid arguments (no `--out`).

## Files created

| File | Contents |
|---|---|
| `opencode.pipeline.yaml` | Unmodified recipe Pipeline YAML |
| `README.md` | Recipe description, gate evidence table, verification commands, methodology |
| `verify-gates.mjs` | Autonomous run of gate commands via `child_process` (without DB and plugin) |

`includeGateScript: false` disables creation of `verify-gates.mjs`.

## Security rules

- Before writing, the recipe must pass `verifyRecipe()`: all declared gates have
  `objective/passed` evidence, commands match `qualityGate`, dates are correct, and
  pipeline steps without evidence are rejected.
- Existing files are not overwritten. An explicit `overwrite: true` option or
  `--force` flag is required — otherwise scaffolding would destroy user edits.
- The destination path is created recursively; the result contains the absolute path
  and a sorted list of written files.
- Generated files contain no current time: the same recipe yields a byte-identical
  result (verified by the determinism test).

## Honest limitation

Gate evidence is a snapshot of the objective run at the time the recipe was
published, not a guarantee of functionality on the current machine. `verify-gates.mjs`
re-runs the commands, but without installed dependencies the run may fail: that is a
lack of environment, not a refutation of the recipe. Scaffolding does not copy actual
run results and does not pretend that gates were re-verified.
