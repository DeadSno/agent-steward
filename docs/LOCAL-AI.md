# Local assistant (triage)

Translations: [English](LOCAL-AI.md) · [Русский](LOCAL-AI.ru.md) · [中文](LOCAL-AI.zh.md) · [Türkçe](LOCAL-AI.tr.md).

The local assistant is an optional, fully offline classifier for run outcomes.
After a run finishes, the scheduler can ask a local model to classify the
outcome (quality, timeout, permission, network, unknown) and write the verdict
to the triage audit. It is **opt-in**: when no model is available the scheduler
keeps working exactly as before and notifications are never blocked.

Triage is not a scheduler feature by itself — it only affects notifications. It
never changes run status, retries, Quality Gates, DAG dependencies or history.

## How it works

```
run finished ──► triage chain ──► notify / skip / log-only (shadow)
                    │
                    ├─ llm   — local model classifies the failure
                    └─ rules - built-in patterns (timeout, permission, network, quality, cost, task)
```

- `off` — no triage; every notification is sent (default).
- `rules` — built-in rules only. No model, no network calls.
- `llm` — the configured local model only.
- `auto` — the model first, then the rules engine (recommended).

Rules semantics: if `rules` is omitted (`undefined`), the built-in rule set is
active. An explicit empty array (`rules: []`) disables the rules engine entirely.
A non-empty custom array replaces the built-in set; it does not extend it.

### Built-in rules

The built-in set classifies errors by text, status, cost and task name. All
built-in rules are notify-only: they never suppress a notification.

| Rule | Match | Severity |
| --- | --- | --- |
| `error-timeout` | timeout / deadline in the error text | high |
| `error-permission` | permission denied, access denied, forbidden | high |
| `error-network` | connection refused/reset, DNS, network error | high |
| `error-quality` | Quality Gate, failed tests, failed build, lint | high |
| `cost-high` | `costUsd >= 1` | high |
| `task-important` | task name contains deploy, release, publish, production, backup, restore or migration | high |
| `status-error` | status is `error` | high |
| `status-partial` | status is `partial` | medium |
| `status-success` | status is `success` | low |

A custom array replaces the built-in set. For example, this configuration
suppresses noisy nightly runs and marks runs costing $5 or more as high:

```json
"notifications": {
  "triage": {
    "mode": "rules",
    "rules": [
      { "id": "skip-nightly", "field": "task", "operator": "contains", "value": "nightly", "action": "skip", "priority": 50 },
      { "id": "expensive", "field": "cost", "operator": "gte", "value": 5, "severity": "high", "priority": 90 }
    ]
  }
}
```

The result is validated against a fixed JSON schema. Invalid JSON, an
unreachable endpoint, a timeout or low confidence all fall back to the rules
engine (fail-open). With `fallback: "notify"` the scheduler skips the rules step
and delivers the notification instead. The legacy name `"skip"` is still
accepted and normalized to `"notify"`.

The model only **classifies** a run: a valid verdict never suppresses a
notification on its own. Only a matching rule with `action: "skip"` can
suppress delivery. This is intentional: an uncertain small model must not be
able to hide a real failure.

## Delivery latency (async triage)

In `llm` and `auto` modes triage runs asynchronously. `record-history` delivers
the notification immediately and starts a detached worker for the model call;
the worker writes the verdict to `audit_log` with `async: true`. The configured
`timeoutMs` applies to that background request, not to delivery: a cold model
that takes 40 seconds cannot delay the webhook, chain triggers or the task lock.

Only `rules` mode triages synchronously, because rules are the only thing that
can suppress a notification. In `llm`/`auto` the model and its rules fallback
are advisory: the notification is already sent, so `action: "skip"` in the
audit means “would have been skipped”, not “was suppressed”. Use `rules` mode
if rules must actually suppress delivery. The GUI shows this warning when a
model mode is selected.

In shadow mode the worker records `shadow: true` and `suppressed: false`, so a
shadow report remains a safe preview of triage decisions.

## Requirements

- [Ollama](https://ollama.com/) running locally, or any OpenAI-compatible
  server (a `baseUrl` ending with `/v1` switches to the OpenAI protocol).
- One pulled model, for example `qwen3:4b`.
- No internet access is required after the model is downloaded.

```bash
ollama serve
ollama pull qwen3:4b
```

## Configuration

Triage settings live under `notifications.triage` and are edited from the GUI
side panel ("Local assistant") or through the `manage_local_ai` agent tool.

The panel shows a persistent connection status next to **Test connection**:
grey means "not checked", amber "checking", green "connected", red "no
connection" with the provider error. The test sends one synthetic
classification request (it is not saved) and reports the model, protocol and
latency. Status resets when `mode`, `baseUrl` or `model` changes, so a stale
green cannot hide a new endpoint. A red status never blocks notifications:
`llm`/`auto` triage is asynchronous and fail-open.

| Setting | Values | Default | Meaning |
| --- | --- | --- | --- |
| `mode` | `off` / `rules` / `llm` / `auto` | `off` | Triage strategy. |
| `baseUrl` | URL | `http://127.0.0.1:11434` | Ollama or OpenAI-compatible endpoint. |
| `model` | string | `""` | Model id, for example `qwen3:4b`. |
| `timeoutMs` | 1000..120000 | `60000` | Background request timeout in `llm`/`auto`; does not delay delivery. |
| `fallback` | `rules` / `notify` | `rules` | Behaviour when the model fails or is unsure. |
| `confidenceThreshold` | 0..1 | `0.6` | Minimum model confidence; below it the fallback applies. |
| `shadow.enabled` | boolean | `true` | Log decisions without suppressing notifications. |
| `shadow.days` | 1..365 | `14` | Shadow period length. |
| `shadow.startedAt` | ISO string / null | `null` | Start of the shadow period; `null` restarts it. |

`fallback: "skip"` is accepted as a legacy alias for `notify` and is normalized
on load, so old settings keep working without edits.

## Message summaries

`notifications.summary` turns a notification into at most three short lines for
Telegram and OS toasts. The same Ollama/OpenAI-compatible provider is used, but
the request is independent of triage and has its own timeout.

| Setting | Values | Default | Meaning |
| --- | --- | --- | --- |
| `summary.enabled` | boolean | `false` | Use the model summary instead of the template message. |
| `summary.maxLines` | 1..3 | `3` | Maximum number of lines. |
| `summary.maxCharsPerLine` | 20..500 | `120` | Hard cut per line. |
| `summary.timeoutMs` | 1000..120000 | `8000` | Summary request timeout. |

The model must answer with strict JSON `{"lines": ["...", "..."]}`. Any
failure — no provider, HTTP error, timeout, invalid JSON or schema — falls back
to a deterministic truncation: status and task name, the error text, then
runtime, tokens and cost. A summary never blocks or drops the notification:
delivery waits at most `timeoutMs`.

## Managing triage from the agent

The `manage_local_ai` tool has three actions.

Read the current state:

```json
{ "action": "get" }
```

Update one or more fields (merged with the current settings):

```json
{
  "action": "update",
  "mode": "auto",
  "baseUrl": "http://127.0.0.1:11434",
  "model": "qwen3:4b",
  "timeoutMs": 60000,
  "fallback": "rules",
  "confidenceThreshold": 0.6,
  "shadow": { "enabled": true, "days": 14 }
}
```

Send one classification request against the configured model (or a candidate
patch without saving it):

```json
{ "action": "test", "model": "qwen3:4b", "timeoutMs": 60000 }
```

`get` and `update` return a summary: `mode`, `baseUrl`, `model`, `timeoutMs`,
`fallback`, `confidenceThreshold`, `rules` (number of active rules or `null`),
`shadow`, `llmReady`, `shadowActive` and `protocol` (`ollama` or `openai`).

## Picking a model by RAM

The classifier is a small, structured task: a 4B model is usually enough. The
benchmark below prints a tier for the current machine.

| RAM | Tier | Recommended model | Notes |
| --- | --- | --- | --- |
| < 8 GB | rules-only | `qwen3:0.6b` | Prefer `mode: "rules"`; a tiny model may be too slow. |
| 8–15 GB | light | `qwen3:1.7b` | Fast, lower accuracy. |
| 15–30 GB | balanced | `qwen3:4b` | Recommended default. |
| > 30 GB | max | `qwen3:8b` | Better accuracy, more latency. |

## One-command model setup (ST-129.8)

`scripts/local-model-setup.mjs` (also `agent-steward local-model setup`) turns
manual model provisioning into one checked command. It verifies Ollama, pulls
the model with an optional Hugging Face fallback, can create a named variant
with an explicit `num_ctx`, runs a short generation and checks that the model
is fully on the GPU.

```bash
node scripts/local-model-setup.mjs --model mimo-v2.6:9b --ctx 16384
node scripts/local-model-setup.mjs --model qwen3-light --create qwen3-light:4k --from qwen3-light --ctx 4096
node scripts/local-model-setup.mjs --dry-run --json
```

The default model is `mimo-v2.6:9b`; the default `num_ctx` comes from the model
capability profile. Useful flags:

| Flag | Meaning |
| --- | --- |
| `--model <name>` | Model to provision (positional form also works). |
| `--ctx <n>` | `num_ctx` for the check and for `ollama create`. |
| `--fallback <model>` | HF/GGUF model to pull if the primary pull fails. |
| `--create <name>` | Create a separate variant; the source model is kept. |
| `--from <model>` | Base model for `ollama create` (defaults to `--model`). |
| `--skip-pull` | Do not call `ollama pull`. |
| `--dry-run` | Print the plan without network or shell actions. |
| `--base-url <url>` | Ollama endpoint (default `http://127.0.0.1:11434`). |

The setup writes a temporary Modelfile containing `FROM <model>` and
`PARAMETER num_ctx <n>`; it never runs `ollama rm` or another delete command.
The summary table covers `/api/version`, `/api/tags` + pull, `ollama create`,
`/api/show` `num_ctx`, a deterministic short generation, `/api/ps` with
GPU percentage and CPU-offload bytes, and the ST-129.14 canary probe. A non-zero
CPU offload is a warning, not an automatic model change.

If the model reports a smaller `num_ctx` than requested, recreate it as a new
variant instead of modifying the original. This is how `qwen3-light` can be
revisited at `num_ctx 4096` without losing the existing 2048-token model:

```bash
agent-steward local-model setup --model qwen3-light --create qwen3-light:4k --ctx 4096
```

The script also prints server-side environment hints; they belong to the Ollama
service, not to a Modelfile:

| Variable | Suggested value | Why |
| --- | --- | --- |
| `OLLAMA_FLASH_ATTENTION` | `1` | Lower KV-cache pressure. |
| `OLLAMA_KV_CACHE_TYPE` | `q8_0` | Quantized KV-cache when VRAM is tight. |
| `OLLAMA_NUM_PARALLEL` | `1` | Avoid concurrent local requests evicting the working model. |

## Canary probe (ST-129.14)

A cold, broken, or CPU-offloaded model should be discovered before a long gate
run. The canary sends one deterministic no-tool prompt (`Ответь ровно одним
словом: OK`), checks Ollama tags, `/api/show` `num_ctx`, `/api/ps` GPU residency
and the time to the first token.

```bash
agent-steward local-model doctor --model mimo-v2.6:9b
agent-steward local-model probe --model mimo-v2.6:9b --force
agent-steward local-model doctor --model mimo-v2.6:9b --json
```

`doctor` is non-invasive: when the model is installed but not loaded it reports
`not_loaded` and does not spend a generation. `--load` makes it load the model
and verify the first token. `probe` loads on demand (use `--no-load` for the
same check as `doctor`). Both commands cache the result for 10 minutes;
`--force` bypasses the cache.

| Status | Meaning |
| --- | --- |
| `ok` | The model answered, `num_ctx` is sufficient and 100% of the model is in VRAM. |
| `not_loaded` | The model is installed but not resident; it is ready to load. |
| `model_missing` | `ollama pull` / `local-model setup` is required. |
| `cpu_offload` | The model is only partially in VRAM; lower `num_ctx` or free VRAM. |
| `ctx_too_small` | Actual `num_ctx` is below the profile recommendation; recreate a variant with a larger context. |
| `no_first_token` | The model is loaded but returned no token; inspect the Ollama log. |
| `unknown` | Ollama is reachable, but GPU residency could not be confirmed. |

The probe exits with code 0 for `ok` and `not_loaded`, and 1 for the remaining
states. It is not on the gate path, so a failed canary never blocks a task by
itself. `local-model setup` reuses its own generation and GPU measurements for
the same `probe` step instead of generating twice.

## Diff-first patch contract (ST-129.13)

Small local models often produce a correct unified diff but malformed tool
arguments. The diff-first path lets the model return one fenced block instead of
calling `write`/`edit` directly:

- ` ```patch ` or ` ```diff ` — unified diff with `---`/`+++` and `@@` hunks;
- ` ```json ` — `EDIT_OPS` object/array with `create`, `update`, `write`, `delete`
  and `replace` operations (`path`, `content`, `oldText`, `newText`).

The plugin extracts exactly one block, validates every path through the same
write-scope policy as tool calls, and applies all changes in memory first. Files
are written through a temporary file and renamed only after every hunk and edit
op succeeds; any failure rolls the already-written files back. A traversal,
absolute path outside the scope, broken hunk context or a duplicate path leaves
the filesystem untouched.

Malformed output gets one repair attempt by default with the exact parser error
and the original contract. If repair also fails, the step fails with
`partial`/`rejected` rather than silently succeeding. Plain text without a
patch block (`no_patch`) is a no-op, so a model that uses normal tools keeps
working.

The contract is opt-in and local-only:

```json
{
  "patchContract": { "enabled": true, "repairRetry": 1 }
}
```

`repairRetry` accepts 0–3, `maxFiles` defaults to 20 and `maxBytes` to 1 MiB.
`allowOutside` exists for temporary test worktrees and is not recommended for
normal runs. Step history records `patchFormat`, `patchApplied`, `patchStatus`
and `patchErrors`; audit events are `execution.patch.applied`,
`execution.patch.rejected`, `execution.patch.partial` and
`execution.patch.repair`.

## Schema-first structured output (ST-129.18)

Small local models produce malformed JSON often enough that free-form validation is not enough. `src/core/structured-output.ts` keeps the contracts as JSON Schema, so the same definition can be used for Ollama `format`/constrained decoding and for strict post-validation.

- `TOOL_ARG_SCHEMAS` covers every tool in the tool-call contract: required fields, string types, `minLength`, and `additionalProperties: true` for forward-compatible OpenCode arguments.
- `FINDING_SCHEMA`, `VERDICT_SCHEMA`, and `READ_REPORT_SCHEMA` define the shared report format: finding/evidence/files/severity/line, triage verdict, and a read report with files, findings, and verdict.
- `parseToolCall` validates arguments against the tool schema after the ST-129.4 primitive checks. A schema failure keeps the `ST-129.4: некорректный tool-call` prefix, adds `ST-129.18`, and increments `toolCallInvalid`.
- `parseStructuredJson` accepts plain JSON, a fenced `json` block, or the first embedded object/array. `validateReport` returns `{valid, errors, issues, value}` and never writes to the filesystem.
- `buildStructuredRepairPrompt` returns a Russian repair prompt with the validation errors and schema. `ollamaFormatFor(kind)` returns the schema object for Ollama `format` (or `json` when no report schema applies).
- `structuredHistoryFields(result)` exposes `structuredKind`, `structuredFormat`, `structuredValid`, and `structuredErrors` for run history.

Invalid structured output is rejected before any patch or file operation; it can only be retried through the repair prompt.

## Deterministic context cache (ST-129.17)

`src/core/context-cache.ts` hashes the prepared context (system prompt, tools, task, and declared files) with SHA-256 and reuses the compact packet when the hash and TTL are still valid. Repeated triage/summary of the same notification therefore hits the cache instead of rebuilding the prompt; `getContextCacheStats()` reports `hits`, `misses`, `evictions`, and `cacheHitRate`, and is included in `/api/analytics` as `contextCache`.

Files are part of the hash: changing a declared file changes `contentHash`, and `invalidateContextCache(paths)` can evict entries explicitly. The cached packet keeps only file paths/hashes, payload hash, content hash, and token estimate — no notification secrets. `contextCacheHistoryFields(prepared)` adds `contextCacheHit`, `contextCacheHash`, and `contextCacheHitRate` to triage/summary results and run history.

```powershell
npm run test:context-cache
```

## Local model status endpoint (ST-129.9)

`GET /api/local-models` answers "what is loaded right now and how is it doing" without opening a terminal or running `ollama ps` manually. It returns the loaded models, VRAM use, effective `num_ctx`, average tokens/s, pass-rate by task class, and warnings.

`src/core/local-models-status.ts` keeps the status builder pure and testable: `buildLocalModelsStatus({ps, show, history, gateOutcomes, policy})` takes already-fetched data, while `loadLocalModelsStatus()` wraps `/api/ps` + `/api/show` with a timeout and fails open. If Ollama is unreachable the response is `{available:false, models:[], error, warnings}` with HTTP 200 — the dashboard never breaks because the model server is down.

- CPU offload: a model counts as partially on CPU when `sizeVram < size * 0.9`, and a `частично на CPU` warning is added.
- Protected models: names pinned via `AGENT_STEWARD_PROTECTED_MODELS` are flagged and warned about (see ST-129.15).
- VRAM pressure: `evaluateVramPressure()` warnings for the configured budget are appended.
- Pass-rate: `summarizeLocalPassRates()` groups ledger `gate_outcomes` by `taskType` and reports `runs`/`passes`/`passRate`.
- Tokens/s: `estimateLocalTokensPerSecond()` aggregates `tokens / durationMs` from the last 14 days of history.

```powershell
npm run test:local-models-status
curl http://127.0.0.1:PORT/api/local-models
```

`formatLocalModelsStatus()` renders the same data as text for logs and the dashboard card. This endpoint is the data source for the economics dashboard (ST-129.19).

## Local model economics (ST-129.19)

`GET /api/analytics/local-models?days=30` answers "which model handles which task class, and how much does it save" without a terminal. It aggregates history and the gate ledger; nothing is fetched from Ollama, so it works even when the model server is down.

`src/core/local-models-economics.ts` exports a pure `buildLocalModelsEconomics({history, gateOutcomes, days, now, referenceCostPer1kTokensUsd})`:

- Totals and per-model rows: local vs cloud split via `classifyExecutionPlace`, tokens, recorded spend, saved dollars, tokens/s, and pass-rate from `gate_outcomes`.
- Saved dollars: counterfactual `tokens / 1000 × reference` minus the cost actually recorded on the run (default reference `$0.01` per 1k tokens from `savings.ts`). Local runs usually record no cost, so the full counterfactual counts as savings; it is an estimate, not billing.
- Speed: `tokens / (durationMs / 1000)`, only for runs that have both.
- Failure shares: failed local runs are classified with `classifyDegradationTrigger` into `ctx_overflow`, `toolCallInvalid`, `stall`, or `gate_fail`.
- Classes and presets: pass-rate by `taskType` from `gate_outcomes`; presets are inferred from each local run's `allowedTools` via `inferTaskClassFromTools` (`read-only` / `build` / `patch`).
- Windows and trend: 7- and 30-day slices plus a zero-filled daily trend capped at 30 points.

The dashboard renders it as the "🧮 Экономика локальных моделей" card: KPI row (local runs, tokens, tok/s, saved, failures, 7/30-day chips), a savings bar chart, and four tables (models, classes, failure shares, presets).

```powershell
npm run test:local-models-economics
curl "http://127.0.0.1:PORT/api/analytics/local-models?days=30"
```

`formatLocalModelsEconomics()` renders the report as text for logs and contract checks.

## Dataset export for local fine-tuning (ST-121.3)

`agent-steward dataset export` writes gate-passed runs as JSONL for local fine-tuning or evaluation. Each line is one `dataset-sample` with the prompt, the unified diff (when recoverable), and the gate verdict/provenance.

```powershell
agent-steward dataset export --out dataset.jsonl --days 30 --task ST1212-LOCAL-ROUTER --model qwen3:4b
agent-steward dataset export --out dataset.jsonl --strict --json
```

Options: `--out <file>` (default: JSONL to stdout), `--days <n>` (default 30), `--task <name>`, `--model <model>`, `--limit <n>` (latest N), `--strict` (drop samples without a prompt or diff), `--json` (machine-readable summary).

`src/core/dataset-export.ts` is pure and reads three inputs: ledger `gate_outcomes`, task definitions, and an injected evidence reader. It never guesses provenance:

- Only `verdict=pass` rows are exported; `suspicious-pass`, `fail`, `flake` and `infra_fail` are excluded.
- The ledger stores no raw prompt, only `promptHash`. The prompt is included only when SHA-256 of the current task definition equals that hash (`promptStatus=verified`). If a hash exists but no definition matches, the prompt is `null` and status is `missing` — a stale prompt is never attached. Without a hash, a name match is exported as `unverified`.
- Diffs are not stored as a separate artifact. `extractUnifiedDiff()` reads the evidence log and keeps a `diff --git` (or `---`/`+++`) block only when it contains at least one `@@` hunk; otherwise `diff` is `null` and `diffStatus=missing`.
- Prompts and diffs are passed through `redactSecretsInText()`, and `evidencePath` through `maskAcceptanceSecrets()`.
- HYB-4.1: each new ledger row also stores `features_snapshot` — a JSON `HybridFeatureSnapshot` built by `writeGateOutcome` at verdict time (task type, repo hash, gate presence/type, risk class, harness, provider/model, egress and route). It is tamper-evident: `row_hash` includes `featuresSnapshotHash` (SHA-256 of the raw non-empty snapshot or `null`), so tampering or deleting it breaks `verifyGateOutcomeChain`; legacy pre-v21 rows with `features_snapshot IS NULL` still verify via the legacy row hash only as a prefix of the chain (HYB-4.2: once a new-scheme row appears, a downgraded tail row with a legacy hash no longer verifies). The chain proves integrity against partial edits, not authenticity against an actor with DB write access, who can recompute the whole chain; authenticity needs an external anchor (backup/signing). An external local anchor can be written and verified with `agent-steward ledger anchor-write|anchor-verify --path <file>` (`writeGateOutcomeAnchor` / `verifyGateOutcomeAnchor`): it stores the chain length and head hash and detects later divergence, though a writer who controls both DB and anchor file can still forge both — real authenticity still requires an externally protected store or signature. `prompt_snapshot`/`evidence_snapshot` stay outside the chain (CR-33). The exporter validates it via `normalizeHybridFeatureSnapshot` and emits `features`, `featuresStatus` (`verified` / `missing` / `invalid`) and `featuresHash` (SHA-256 of the normalized snapshot); broken or foreign snapshots become `null` with status `invalid`, never a guess.
- Samples are sorted by `createdAt` then `outcomeKey`, deduplicated by `outcomeKey`, and get a deterministic `sampleId` (`ds-` + 12 hex chars).

Deleting a task definition or its evidence log removes recoverable data: the exporter reports `null` instead of fabricating a prompt or diff, so `--strict` may legitimately export fewer rows than the ledger reports.

```powershell
npm run test:dataset-export
node dist/cli.js dataset export --days 3650 --strict --json
```

## Write-scope masks and post-run diff check (ST-121.5)

SC-1.2 checks a write target before a patch; ST-121.5 verifies what actually changed after a passing quality gate. `src/core/write-scope-masks.ts` is pure: it parses `git diff --name-only` paths, keeps everything inside the task write scope, and allows writes outside it only by explicit glob masks from `AGENT_STEWARD_WRITE_SCOPE_MASKS` (separators `|`, `;`, `,`; negation `!` wins). Unmasked outside changes produce a `suspicious-pass` signal, are quarantined, and set task status `partial` — the same handling as ST-119.1 gate-file changes. The wrappers invoke `dist/core/write-scope-masks-cli.js verify --dir <workdir>` after the gate passes; `--scope`, `--mask`, `--diff-file` and `--quarantine-dir` are available for tests and overrides. Masks are relative to the worktree, deny by default, and non-git directories fail open.

```powershell
npm run test:write-scope-masks
AGENT_STEWARD_WRITE_SCOPE_MASKS="docs/**|CHANGELOG.md" agent-steward run <task>
```

## Weekly compounding report (ST-121.4)

`agent-steward report weekly [--weeks <n>] [--out <md>] [--json]` prints a Markdown table with ISO-week time series for local success rate, `first_pass_rate`, escalations, tokens/s, saved/spent/net USD, week-over-week deltas and trend direction. Defaults to 8 weeks; max 52. Data comes from `history` and `gate_outcomes` only — Ollama is not contacted.

`src/core/weekly-compounding.ts` is pure. Following QVER-33-3, `first_pass_rate` is computed only from objective gate outcomes with an explicit `firstPass` signal and is `null` (not 0) when no such signal exists. Escalated runs are excluded from counterfactual savings; the savings reference cost and methodology URL are reported with the table. Warnings cover missing local runs, missing first-pass signals, escalations and weeks below the weekly evaluation floor.

HYB-4.1 adds `canaryGate` (`evaluateWeeklyCanaryGate` over the weekly points): it expands the explore canary from the balanced 5% baseline to 10% only when there are at least two usable weeks and five first-pass signals, the latest objective `first_pass_rate` is at or above `WEEKLY_EVAL_FIRST_PASS_FLOOR` (0.2), and the trend is not falling. It holds at 5% when data is insufficient or the trend declines, and rolls back to 0 when the latest week is below the floor. `flake`/`infra_fail` rows are never first-pass signals (`isObjectiveGateOutcome`).

Disputed classes are explicit: `isDisputedCapabilityClass` (`src/core/router/capability-math.ts`) marks a capability class whose `effectiveSuccessRate` sits strictly between the cloud-failure and local-success thresholds (the same band where `decideCapabilityRoute` returns `review`); `listDisputedCapabilityClasses()` reads them from the capability map. `agent-steward report weekly` passes that list as `disputedClasses`, and the canary gate counts only objective first-pass signals of those classes (an empty list yields zero signals and `hold`; omitting `disputedClasses` keeps the old all-classes behavior for callers and synthetic points). The gate is wired into policy: `applyCanaryGateToPolicy(policy, gate)` returns a validated copy with `exploreShare` set to `recommendedShare` (or 0 on `rollback`) without mutating the input; `buildWeeklyCompounding({ policy })` exposes the result as report `canaryPolicy`. `decideHybridRouterV2Enforce` accepts optional `disputedClass: false` to refuse canary/v2 enforcement for a non-disputed class.

HYB-4.2 closes the remaining wiring: the hybrid policy is persisted (`saveHybridPolicy`/`loadHybridPolicy`/`clearHybridPolicy`, settings key `hybrid.policy`; `agent-steward hybrid-policy show|set --input <file>|clear`), and `report weekly [--policy <file>]` resolves explicit file policy, then persisted, then `DEFAULT_HYBRID_POLICY`, so the CLI report always computes `canaryPolicy`. Runtime disputed resolution is automatic: `isDisputedTaskClass(taskType)` reads the capability map, and `decideHybridRouterV2Enforce` accepts a `capability` snapshot (`resolveDisputedClass`: explicit flag wins, snapshot — including `null`/cold — uses the canonical rule, neither preserves legacy behavior). A missing/invalid `canarySlot` no longer enforces v2 on all traffic: only an explicit slot inside `exploreShare` enters the canary (safe default = policy decision). Cold classes (`listColdCapabilityClasses()`, fewer than `minRuns` runs) are explicitly excluded from canary scope via `coldClasses`. The gate now uses only the last `windowWeeks` (default 4) usable weeks and requires the Wilson 95% lower bound of the weighted first-pass rate to exceed the floor (`wilsonLowerBound`), on top of the existing week/signal/trend checks; per-point and report-level `disputedSegments` break disputed signals down by `taskType × executor × harness` (harness parsed from `featuresSnapshot.harnessId`).

FAZA-A adds a per-step routing trace (QW-1 seam): `buildExecutionPlan` records `routingReason`/`decision_trace` for every step in `run_steps.metadata_json` (schema v22) and in the run-level `metadata.routes[]`; the decision is built by pure `buildDecisionTrace` in `src/core/router/dispatch.ts` (no raw capability objects in the ledger). Production Router v2 enforcement remains OFF: `HYBRID_ROUTER_V2_CURRENT_GATE` is closed (`insufficient-data`, kill-gate false) and `decideHybridRouterV2Enforce` has no effect on the route until a shadow win. The optional caller is gated by the persisted flag `hybrid.routerV2.enforce` (default false); `agent-steward hybrid-policy router-v2 --enable|--disable [--json]` toggles it, and with the flag on the step trace records an honest `routerV2` verdict (`enforced: false`, closed gate) using a deterministic canary slot derived from `taskType/stepName`.

```powershell
agent-steward report weekly --weeks 8
agent-steward report weekly --weeks 12 --out reports/weekly-compounding.md --json
npm run test:weekly-compounding
```

## Gate timings and daygate budget (ST-129.7)

`npm run test:daygate` now runs `scripts/daygate.mjs`, which executes the four suites (`validation`, `workflows`, `workspaces`, `guards`) sequentially, prints per-suite duration, total duration, and the 180 s budget. Override the budget with `--budget <ms>` or `ST1297_DAYGATE_BUDGET_MS`; the run exits 1 if any suite fails or the total exceeds the budget. `npm run test:daygate-unit` checks the budget parsing and report logic without spawning the suites.

```powershell
npm run test:daygate
npm run test:daygate -- --budget 240000 --json
```

The PowerShell and bash run wrappers measure the Quality Gate with `Stopwatch`/`Date.now()` and pass `gateDurationMs` to the run recorder. It is stored in `history.gate_duration_ms` (additive migration to `SCHEMA_VERSION=16`, also added to `gate_outcomes`), exposed through `get_history`, and included in `/api/analytics` as `avgGateDurationMs` plus a `gateDurationMs` CSV column. Structured hook logs carry `qualityGateDurationMs`; DB columns are annotation-only and do not change the gate-outcome hash chain.

## A/B local model matrix (ST-129.6)

`scripts/ab-local.mjs` runs the same prompt and gate against several local models in isolated git worktrees, so a role change is measured rather than guessed.

```powershell
node scripts/ab-local.mjs --models ollama/qwen3:4b,ollama/mimo-v2.6:9b `
  --prompt "Fix the failing test" --gate "npm test -- --filter target" --runs 3
```

- Each model×run gets a temporary worktree from `createRunWorktree()`; `node_modules` and `dist` are linked, not copied. Worktrees are removed in `finally` unless `--keep`.
- The main checkout is snapshotted (`HEAD` + tracked `git status`) before and after the run. If anything outside the worktrees changed, the command exits 1 and does not update the report.
- Results are appended as JSONL (`--out`, default `ab-local.jsonl`). Each line records model, task class, run index, prompt hash, gate verdict, gate duration, `toolCallInvalid`, tokens, cost, and the error text if any.
- The summary table is written between `<!-- ST-129.6:ab-table:start -->` and `<!-- ST-129.6:ab-table:end -->` in `docs/LOCAL-AI.md` (override with `--report`).
- `--json` prints the envelope `{ok, repo, out, report, newRecords, rows, parseErrors}` for automation.

Rebuild the table from an existing JSONL without running models:

```powershell
node scripts/ab-local.mjs report --input ab-local.jsonl --doc docs/LOCAL-AI.md
agent-steward ab report --input ab-local.jsonl --json
```

`gateOutcomesToAbRecords()` also converts `gate_outcomes` rows to the same summary shape, so historical pass rates by task class can be compared with fresh A/B runs. Gate duration is `null` for ledger rows until ST-129.7 stores it.

<!-- ST-129.6:ab-table:start -->
| Модель | Класс задачи | Прогонов | Pass | Fail | Error | Pass rate | Avg gate, ms | P95 gate, ms | toolCallInvalid | Токены | $ |
|---|---|---|---|---|---|---|---|---|---|---|---|
| ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M | patch | 1 | 1 | 0 | 0 | 100% | 66 | 66 | 0 | 0 | 0 |
| ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M | read-only | 1 | 1 | 0 | 0 | 100% | 64 | 64 | 0 | 0 | 0 |
| ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M | triage | 1 | 1 | 0 | 0 | 100% | 68 | 68 | 0 | 0 | 0 |
| ollama/mimo-v2.6:9b | patch | 1 | 1 | 0 | 0 | 100% | 86 | 86 | 0 | 0 | 0 |
| ollama/mimo-v2.6:9b | read-only | 1 | 1 | 0 | 0 | 100% | 72 | 72 | 0 | 0 | 0 |
| ollama/mimo-v2.6:9b | triage | 1 | 1 | 0 | 0 | 100% | 84 | 84 | 0 | 0 | 0 |
<!-- ST-129.6:ab-table:end -->

## Benchmarking a machine

`scripts/bench-local.mjs` measures latency, schema validity and throughput
(tokens/s) for the configured model. It reuses the same triage prompt and JSON
schema as the scheduler.

```bash
npm run bench:local -- --model qwen3:4b --runs 3
npm run bench:local -- --model qwen3:4b --runs 5 --out bench.json
```

Options: `--base-url`, `--model`, `--runs` (1..50), `--timeout` (1000..600000),
`--out`, `--help`.

The report is a versioned JSON envelope (`schemaVersion: "1"`) suitable for
crowdsourcing results:

```json
{
  "schemaVersion": "1",
  "generatedAt": "2026-11-15T12:00:00.000Z",
  "available": true,
  "machine": { "platform": "win32", "arch": "x64", "cpu": "…", "cpuCount": 16, "ramGb": 15.9, "nodeVersion": "v24.21.0" },
  "tier": { "id": "balanced", "recommendedModel": "qwen3:4b", "reason": "…" },
  "model": "qwen3:4b",
  "runs": 3,
  "metrics": {
    "schemaValid": 3,
    "schemaValidRate": 1,
    "jsonValid": 3,
    "jsonValidRate": 1,
    "avgLatencyMs": 23785,
    "p95LatencyMs": 26904,
    "avgTokPerSec": 28.7,
    "p95TokPerSec": 28.98
  },
  "results": []
}
```

Exit codes: `0` when at least 70% of responses are schema-valid, `1` otherwise,
`2` when the endpoint or model is unavailable (the JSON report is still written
with `available: false`).

## Stability benchmark (ST-95.1, 2026-12-09)

**ID:** W2D-ST95-20261209. **Source:** live `scheduler.db` → `gate_outcomes`,
queried 2026-12-09T13:30Z; raw run IDs are listed in `reports/waves/WAVE-2d-report.md`.

**Model and window:** `ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`, Windows x64 /
Node v26.4.0 / local Ollama; experiment window
2026-12-09T06:47:10.751Z…2026-12-09T13:18:55.479Z (UTC). All rows in the
table are drawn from that one window; no figures from the 2026-12-08 audit
snapshot or from other periods are mixed in.

**Method:** denominator = gate rows with an explicit `firstPass` field (53 of
53 new rows); `pass` = `verdict='pass'`; `first_pass` = pass with
`firstPass=1` and attempt 1. Escalation and degradation were disabled in the
measurement harness, so each run contributed one objective gate. Tokens and
`cost_usd` come from the same ledger row (B-1).

| Task class | Gates | Pass | first_pass_rate | Tokens |
|---|---:|---:|---:|---:|
| triage | 18 | 4 | 22.2% | 82,800 |
| read_only | 17 | 13 | 76.5% | 120,583 |
| patch | 18 | 18 | 100% | 91,880 |
| **All** | **53** | **35** | **66.0%** | **295,263** |

Each figure: `gate_outcomes` in the window above, read 2026-12-09T13:30Z.
Observed `cost_usd` is `$0.00` (local inference); the counterfactual
`tokens/1000 × $0.01` is `$2.95` for this sample — an estimate under
[SAVINGS.md](SAVINGS.md#methodology), **not** booked dollar savings. The
historical ~397-gate sample cited in the README is a different window and is
not compared here.

**Limits:** the classes ran sequentially in non-overlapping sub-ranges
(triage 06:47–06:55Z, read_only 06:57–13:07Z, patch 13:07–13:18Z). The table is
descriptive of one session on one machine, not a controlled class comparison;
there is no cross-model or cross-period claim. The A/B matrix below is a
separate 13:19–13:25Z gate-latency check and is not pooled into these rates.

## Shadow mode

Shadow mode is the safe way to evaluate triage. Decisions are written to the
persistent audit journal (`audit_log`, action `triage.decision`), but no
notification is suppressed. In `llm`/`auto` the verdict arrives asynchronously
after delivery; in `rules` mode it is computed before delivery. Check the shadow
report before switching to `mode: "auto"`: it shows how many notifications
would have been skipped and whether any of those were false positives.

The journal survives restarts and runs in the short-lived `record-history`
process, unlike the old in-memory counters. Read individual decisions with
`get_audit_log` (`action: "triage.decision"`); the report is also available as
`rpc.get_shadow_report` (including the last 50 decisions). The report covers
the configured shadow window `[startedAt, startedAt + days]`; resetting it
deletes only shadow rows and keeps ordinary decision history.

Start with `mode: "auto"`, `shadow.enabled: true` and `shadow.days: 14`. After
the period, review the shadow report and only then disable shadow mode.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `connection refused` / `fetch failed` | Ollama is not running | `ollama serve` |
| `model not found` | Model not pulled | `ollama pull <model>`, then check `ollama list` |
| Requests time out | Model too large for the machine or context too long | Lower the model tier, raise `timeoutMs`, cap context (below) |
| `llmReady: false` in `manage_local_ai` `get` | Endpoint or model unavailable | Check `baseUrl` and `model` |
| Very slow first response | Cold model load | Run once to warm the model; the benchmark shows steady-state numbers |
| Invalid JSON from the model | Model too small or prompt drift | Use a larger model or `mode: "rules"` |

### OLLAMA_CONTEXT_LENGTH

Ollama allocates a large context window by default, which costs RAM and slows
CPU inference. For triage, a short context is enough. Set it in the environment
before starting the server:

```bash
# Windows (PowerShell)
$env:OLLAMA_CONTEXT_LENGTH = "2048"
ollama serve
```

```bash
# Linux / macOS
OLLAMA_CONTEXT_LENGTH=2048 ollama serve
```

Restart Ollama after changing the variable. If the model still does not fit,
choose a smaller tier or use `mode: "rules"`.

### Progress watchdog for local models

For local providers (`ollama/`, `lmstudio/`, `local/`, `llamacpp/`, `vllm/`)
the wrapper does not rely on log mtime alone. Every poll it combines the log
stamp with `GET /api/ps` (loaded model, `size_vram`, `expires_at`, context
length), CPU time of `ollama`/`llama` processes and, when available,
`nvidia-smi` GPU utilization. This keeps a run alive while the model is
loading or generating on the GPU, even if the log is quiet.

Tuning knobs:

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENT_STEWARD_PROGRESS_POLL_SEC` | `10` | Poll interval (min 2) |
| `AGENT_STEWARD_PROGRESS_STALL_SEC` | `180` | No-activity budget before kill (min 30) |
| `AGENT_STEWARD_PROGRESS_COLD_START_SEC` | `180` | Grace while the model is not yet in `/api/ps` |
| `AGENT_STEWARD_PROGRESS_FIRST_TOKEN_SEC` | `120` | Grace after load before the first token |
| `AGENT_STEWARD_PROGRESS_CPU_DELTA_SEC` | `0.05` | CPU-time growth treated as activity |
| `AGENT_STEWARD_PROGRESS_GPU_BUSY_PERCENT` | `5` | `nvidia-smi` utilization treated as activity |
| `AGENT_STEWARD_OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama base URL for `/api/ps` |

The kill reason distinguishes `loading`, `waiting_first_token`, `generating`,
`stalled` and `cpu_offload`, and includes `size_vram` plus the log tail.

### Context guard (ctx_overflow)

Before spawning a local agent the wrapper estimates the prompt size and compares
it with the effective `num_ctx` of the model. It reads `num_ctx` from
`POST /api/show` (Modelfile `parameters`) and prefers the actual
`context_length` of the loaded model from `GET /api/ps`. If the prompt plus the
system reserve does not fit, the run is cancelled **before** the agent starts
with reason `ST-129.2: ctx_overflow` and the exact numbers. `dry_run` shows the
same calculation as a warning.

The estimate is deliberately conservative: ASCII costs one unit per character,
non-ASCII (for example Cyrillic) two units, and four units are one token. The
default system reserve is 11,000 tokens because the OpenCode system prompt is
already around 10,700 tokens.

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENT_STEWARD_CTX_GUARD` | `1` | Set to `0`/`false` to disable the preflight |
| `AGENT_STEWARD_CTX_SYSTEM_TOKENS` | `11000` | Reserve for the system prompt |
| `AGENT_STEWARD_CTX_SAFETY_TOKENS` | `512` | Extra safety margin |
| `AGENT_STEWARD_CTX_MIN` | `2048` | Lower bound for a suggested `num_ctx` |
| `AGENT_STEWARD_CTX_MAX` | `131072` | Upper bound for a suggested `num_ctx` |
| `AGENT_STEWARD_CTX_AUTORAISE` | `0` | Best-effort preload with a larger `num_ctx` via `/api/generate` |
| `AGENT_STEWARD_CTX_TIMEOUT_MS` | `1500` | Timeout for `/api/show` and `/api/ps` |
| `AGENT_STEWARD_OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama base URL |
| `AGENT_STEWARD_VRAM_BYTES` | `8589934592` | VRAM budget used by the auto-raise estimate |

If Ollama is unreachable the check fails open: the run continues and the
warning says that the context could not be verified. Auto-raise is also
best-effort; it only runs when the estimated VRAM after raising fits the
budget and the reload is confirmed by `/api/ps`. If the model is not loaded,
there is no `size_vram` sample and the VRAM estimate is unknown.

### Model capability profiles (ST-129.10)

A small local model must not be chosen blindly. `src/core/model-profile.ts`
keeps one profile per model: effective `num_ctx`, a safe prompt budget after the
11,000-token OpenCode system reserve, the task classes the model can handle, a
recommended `num_ctx`/`keep_alive`, and tool-call reliability from the
`toolCallInvalid` history. Built-in profiles were measured on the real Ollama
installation on 2026-12-07:

| Model | `num_ctx` | Safe prompt | Classes | `keep_alive` |
| --- | --- | --- | --- | --- |
| `mimo-v2.6:9b` | 16384 | 4096 | triage, summary, read-only, patch, build | `5m` |
| `qwen3-light:latest` | 2048 | 512 | triage, summary | `0` |
| `hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M` | 40960 | 12000 | triage, summary, read-only | `5m` |
| `hf.co/Qwen/Qwen3-1.7B-GGUF:Q8_0` | 40960 | 3000 | triage, summary | `5m` |

Unknown local models get a conservative profile: 4096 `num_ctx`, 1024 safe
prompt tokens and only `triage`/`summary`, until a `/api/show` measurement and
tool-call history justify more. When `/api/show` reports a different `num_ctx`,
it refines the profile; the safe prompt never grows above the built-in value.

The class is inferred from the task's `allowedTools` (`write`/`edit`/`patch` →
`patch`, `bash` → `build`, read-only tools → `read-only`). If the profile does
not support the class, preflight refuses the run **before** spawning the agent
with `ST-129.10: профиль модели … не поддерживает класс задачи …`. This refusal
also works when Ollama is unreachable, because the profile is local knowledge;
the old `ctx_overflow` and fail-open behaviour is unchanged for callers that do
not pass a class.

Inspect a profile from the CLI (works without a running Ollama):

```bash
agent-steward local-model profile ollama/mimo-v2.6:9b
agent-steward local-model profile ollama/qwen3-light --json
```

The output includes `max_ctx`, `safe_prompt_tokens`, `supported_classes`,
`recommended_num_ctx`, `keep_alive`, `toolCallReliability`, `measured_at`,
`method` and `source` (`builtin`, `measured` or `estimated`).

### Prompt budgeter (ST-129.11)

`src/core/prompt-budget.ts` fits the assembled prompt into the model's safe
prompt budget **before** spawning a local agent. `src/core/prompt-budget-run.ts`
does the file I/O and writes a compacted prompt back to the task's prompt file,
so compaction also happens between steps, not only once at startup.

Sections are split on `## <name>` headers and compacted by priority:

| Section kind | Priority | Behaviour |
| --- | --- | --- |
| `task`, `system`, `scope`, `files`, `gate` | `required` | never removed or shortened |
| `tools` | `high` | compacted only after lower priorities are gone |
| history | `medium` | compacted before tool descriptions |
| examples | `low` | removed first |

Mandatory SCOPE, FILES and GATE sections are preserved verbatim: dropping them
would silently change the task or bypass its quality gate. Removed/compacted
sections are recorded in `compactedSections` (plus per-section token counts in
`compactionDetails`), a `run.prompt_budget` structured log event is written with
`promptTokens`, `promptBudget` and `compactedSections`, and those fields are
available for run history. Compaction inserts a visible
`<!-- ST-129.11: сжата секция … -->` marker instead of silently dropping text.

If even required sections exceed the budget, the run fails fast with a
`ctx_overflow` reason that names the model and recommends a `num_ctx` value
(`поднимите num_ctx до N`). The same reason appears in `dry_run` warnings, so an
operator sees the problem before a live run dies with HTTP 400. Unsupported task
classes from ST-129.10 are still refused before budgeting.

### Protected model pinning (ST-129.15)

`mimo-v2.6:9b` is the active working model, but a VRAM arbiter, cleanup pass or
auxiliary call must never evict it. `src/core/local-vram.ts` keeps a
`protectedModels` list (default `mimo-v2.6:9b`) and enforces it on every
automatic path:

- `unloadModel` refuses a protected model and returns
  `{ ok: false, blocked: true, reason }` without calling Ollama. The attempt is
  written to the structured log as `local_model.protected_eviction_blocked`.
- `buildOllamaKeepAlive` never returns `keep_alive: 0` for a protected model;
  it falls back to `5m` even if the primary/auxiliary policy asks for `0`.
- triage and summary calls for a protected model are inserted before normal
  queued calls (`priority: true` in the single-flight queue).
- `dry_run` prints the protected list, warns when the task uses a protected
  model, and shows the same pin in the VRAM warning.
- The model and its Modelfile are not modified. To remove the pin, set an empty
  value or `none`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENT_STEWARD_PROTECTED_MODELS` | `mimo-v2.6:9b` | Comma-separated models that must not be unloaded; empty/`none` disables pinning |

### Tool safety presets by task class (ST-129.12)

Prompt text alone is not a security boundary: a local model can ignore the tool
contract and call `write` or `bash` anyway. The scheduler now chooses a tool
preset from the task class and the ST-129.10 model profile, and the same policy
is enforced when a tool call is parsed:

| Task class | Preset | Tools |
| --- | --- | --- |
| `triage` / `summary` | `triage` | `read`, `glob`, `grep` |
| `read-only` | `read-only` | `triage` set plus `skill` and read-only `bash` |
| `patch` | `patch` | `read`, `glob`, `grep`, `edit`, `write`, `patch`, `bash` |
| `build` | `full` | unrestricted current tool set |

- A local model profile that does not support the requested class is capped to a
  supported preset (`triage` first, then `summary`) and the cap is reported.
- `secure` global permissions cap any preset above `read-only` down to
  `read-only`.
- `validateToolCallWithPolicy()` rejects a denied/disallowed tool and any
  `write`/`edit`/`patch` path outside the task write scope before execution.
- The effective allowed/denied lists are passed to the OpenCode permission
  config, so the contract is not only in the prompt.
- `dry_run` includes a structured `toolPolicy` per task and prints a warning
  when the preset was capped.

### Degradation ladder (ST-129.16)

A failed local step is not sent straight to the cloud. The execution loop walks a
finite ladder, narrowing the contract before spending cloud tokens:

```text
local-full → local-readonly → local-narrow → cloud
```

| Rung | Contract |
| --- | --- |
| `local-full` | Normal local step, task tool policy unchanged. |
| `local-readonly` | Read-only: no edits, no commands; return `FINDING`/`VERDICT` with file and lines. |
| `local-narrow` | One task, one file; do not expand `SCOPE` or refactor neighbours. |
| `cloud` | Cloud executor receives the ST-129.5 escalation context pack. |

Triggers are explicit: `ctx_overflow`, `toolCallInvalid`, `stall`, `gate_fail`.
`ctx_overflow` from `local-full` or `local-readonly` jumps directly to
`local-narrow`, because removing write rights does not shrink a prompt. Other
triggers move one rung forward. The attempt counter defaults to three; once the
limit is reached, or after `cloud` fails, the ladder stops instead of looping.
Every transition is written to the audit log as
`execution.degradation.retry_local`, `execution.degradation.escalate_cloud`, or
`execution.degradation.stop` with the from/to rung, trigger, action, attempt
number, and reason. The cloud transition still writes the context pack file and
the `execution.escalation.context_pack` audit event.

The ladder is opt-in per execution call (`escalation.degradation.enabled`).
`runMission()` enables it by default; direct `executeExecutionPlan()` callers
keep the legacy `local → cloud` behaviour unless they opt in. `maxAttempts` can
be lowered or raised (1–10) per call.

### VRAM arbiter and single-flight queue

Auxiliary local calls (notification triage and summaries) share one global
FIFO queue: only one call may talk to a local endpoint at a time. A queued call
waits at most `AGENT_STEWARD_LOCAL_QUEUE_TIMEOUT_MS`; on timeout or when
`skipIfBusy` is requested it fails fast with `ST-129.3` instead of starting a
second inference. Cloud endpoints bypass the queue entirely, so the change does
not affect non-local triage/summary providers.

Before an auxiliary call, the plugin reads `GET /api/ps`, sums the resident
models' `size_vram`, and compares the total with
`VRAM_BYTES - VRAM_RESERVE_BYTES`. If another model is already resident, the
summary call is skipped and returns a deterministic fallback rather than
evicting the active session. `dry_run` reports the same pressure as a warning,
and `run_task_now`/triggered runs expose it as a non-blocking `warning` field.

Ollama chat requests now carry `keep_alive`: `AGENT_STEWARD_LOCAL_KEEP_ALIVE`
(`5m` by default) for normal calls and `AGENT_STEWARD_AUX_KEEP_ALIVE` (`0` by
default) for auxiliary-model calls, so a light helper model is unloaded after
use instead of evicting the pinned session model. An explicit unload helper posts
`keep_alive: 0` to `/api/generate`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENT_STEWARD_VRAM_BYTES` | `8589934592` | Total local VRAM budget |
| `AGENT_STEWARD_VRAM_RESERVE_BYTES` | `1073741824` | Headroom kept free for the main session |
| `AGENT_STEWARD_LOCAL_SINGLE_FLIGHT` | `1` | Set to `0` to disable the local queue |
| `AGENT_STEWARD_LOCAL_QUEUE_TIMEOUT_MS` | `120000` | Maximum wait for a queued local call |
| `AGENT_STEWARD_LOCAL_KEEP_ALIVE` | `5m` | Ollama `keep_alive` for primary calls |
| `AGENT_STEWARD_AUX_MODEL` | empty | Light model allowed for auxiliary calls |
| `AGENT_STEWARD_AUX_KEEP_ALIVE` | `0` | Ollama `keep_alive` for auxiliary calls |
| `AGENT_STEWARD_VRAM_TIMEOUT_MS` | `1500` | Timeout for `/api/ps` pressure checks |

The pressure check fails open: an unreachable Ollama produces a warning, not a
blocked run. The queue only serializes plugin-side auxiliary calls; it cannot
control a separate `opencode` process or `agents.build`/`agents.plan` models,
which must be configured with a light model or disabled by the caller.

### Tool-call guard

Small local models frequently emit malformed tool calls: invalid JSON, missing
`path`, or an object where a string is expected. The guard is three-layered:
a class preset narrows the allowed tools before the run, the generated prompt
contains a hard contract with one valid example and the declared `SCOPE` files,
and every parsed call is validated before it reaches the file system.

The preset is derived from the permission policy: `secure` maps to `read-only`,
otherwise `full`. Explicit `allowedTools`/`deniedTools` still win, and an
explicit deny always beats a preset. The write-scope mask resolves each target
before a patch, so traversal outside the task directory is rejected early.

An invalid call increments the `toolCallInvalid` metric (total and per tool),
which is exposed by `get_metrics`, and produces a single repair prompt: the
model gets one retry at temperature 0 with the exact error, without changing
`SCOPE`. The contract is appended to the prompt file, so the model sees it on
the first attempt rather than after a failure.

### Escalation context pack

When a gate rejects a local run, the execution loop builds a compact context
pack before escalating to the next executor. It includes the task `SCOPE`, the
gate command and exit code, the tail of stdout/stderr, failed test names,
`git diff --stat` and a truncated diff. Secrets are masked with the standard
redaction mechanism, and the whole pack is capped at 16 KiB.

The pack is prefixed to the next step's prompt, so the stronger model starts
from the failure facts instead of repeating diagnostics. It is also written to
the run directory (`<evidence dir>` or `<cwd>/.agent-steward/escalation`) for
audit, and each escalation records the section names, byte size and truncation
flag in the audit log under `execution.escalation.context_pack`.

## Limits

- Triage only affects notifications. It never rewrites run results.
- The model runs locally; prompts and logs are not sent to a third party.
- A missing model never blocks scheduling: rules or direct delivery take over.
- The classifier is intentionally conservative. When in doubt it delivers the
  notification (fail-open).
- The benchmark measures a single machine; results are not a guarantee for other
  hardware.
