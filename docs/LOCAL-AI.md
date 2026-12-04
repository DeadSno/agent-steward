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
