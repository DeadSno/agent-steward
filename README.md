# agent-steward

Translations: [English](README.md) · [Русский](docs/README.ru.md) · [中文](docs/README.zh.md) · [Türkçe](docs/README.tr.md).

> Local-first agent orchestration framework — a local-first supervisor for coding agents — with an OpenCode V1 (≥ 1.18.29)/V2 plugin as its current entry point. **The product bet is a Hybrid Gate Router**: objective gates, local models and cloud spend caps and token budgets decide when to stay local and when to escalate — cron, one-shot runs, DAG pipelines, matrix builds, SQLite history and one local web dashboard. The same core is also available via MCP, CLI and standalone mode. Runs on Windows, macOS and Linux. Free and open source (MIT).

[![CI](https://github.com/DeadSno/agent-steward/actions/workflows/ci.yml/badge.svg)](https://github.com/DeadSno/agent-steward/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/agent-steward.svg)](https://www.npmjs.com/package/agent-steward)
[![npm downloads](https://img.shields.io/npm/dm/agent-steward.svg)](https://www.npmjs.com/package/agent-steward)
[![license](https://img.shields.io/npm/l/agent-steward.svg)](LICENSE)
[![node](https://img.shields.io/node/v/agent-steward.svg)](package.json)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-v0.1.5-blue)](https://registry.modelcontextprotocol.io/v0.1/servers?search=agent-steward)

> Published version: **0.1.5** (npm `latest` and Official MCP Registry `isLatest`, published 20.12.2026 by tag `v0.1.5`). The previous published version is **0.1.4** (15.12.2026). The badge is a static label, not a live registry query; its version is updated by the release checklist.

**Watch → [Discussions](https://github.com/DeadSno/agent-steward/discussions) → [Issues](https://github.com/DeadSno/agent-steward/issues)** — watch the repo for releases, ask questions in Discussions, and report bugs via Issues.

![Dashboard tour (demo data): stats and DAG, tasks and history, analytics, local-model economics](docs/demo/dashboard-tour.gif)

_Dashboard tour captured 2026-12-11 from `scripts/demo-dashboard.mjs` seeded demo data (no real tasks touched)._

## Try it in your workflow

Three one-prompt starting points — no hand-written config:

1. **Daily report** — “Schedule `morning-report` daily at 09:00: summarize yesterday's git commits and write the report to ~/reports/.” The job registers in the native OS scheduler and runs even with OpenCode closed; watch it on the dashboard timeline.
2. **Gated pipeline** — “Local model fixes the tests, gate `npm test`, escalate to cloud only if the gate fails.” Escalation follows the gate artifact, not the model's opinion; every verdict is recorded in SQLite.
3. **Matrix over repos** — “Run this check across all my workspaces in parallel and stop on the first failure.” One template, per-workspace overrides, an aggregator task with the full matrix verdict.

Prefer bytes to screenshots? The recorded terminal + HTTP demo transcript is in [reports/demo-dashboard-transcript.md](reports/demo-dashboard-transcript.md).

## 60-second quickstart

```bash
npx -y agent-steward@latest install
```

Restart OpenCode on V1, or reload the config on V2. Then ask the agent to schedule your first job — one call is enough:

> Schedule a task "morning-report" that runs every day at 09:00 with the prompt: "Summarize yesterday's git commits and write the report to ~/reports/".

Open the dashboard to watch it run: the agent prints the URL when the task is created (default `http://localhost:3782`), or ask for it later with `get_dashboard_info`. Want a preview without installing OpenCode? `node scripts/demo-dashboard.mjs` starts the dashboard with demo data at the same address.

## What you get

| Area | What you get |
|---|---|
| Scheduling | cron expressions, one-shot runs via `runAt` / `delaySeconds`, native OS scheduler (Windows / macOS / Linux), IANA timezones, pause/resume, session continuity (`new` / `reuse` / `last` with `sessionMaxRuns` cleanup) |
| Reliability | lock-file no-overlap protection, timeouts with hard kill, retries with delay, crash recovery |
| Quality | Quality Gate command, before/after hooks, per-task allowed/denied tool lists |
| Hybrid routing & local models | Capability Map and the hybrid gate router choose local vs cloud vs review on objective gate outcomes; local-model profile/probe, VRAM-aware shadow choice, cloud spend caps and token budgets with 80/100% spend alerts; a decision trace in every run (enforce stays off until a shadow-win on distinct tasks) |
| Orchestration | `dependsOn` DAG, `nextTaskOnSuccess` / `nextTaskOnError` chains, matrix fan-out (parallel/sequential, `continue`/`stop`, concurrency, per-workspace overrides, aggregator task) |
| Triggers | cron, one-shot, git commits, file changes, MCP events, incoming webhooks (`POST /api/hooks/:task` with HMAC) |
| Multi-repo | workspaces with path validation, per-workspace runs, matrix over one parent task |
| Observability | SQLite history, metrics (duration, tokens, cost), JSONL run logs, Prometheus `/metrics`, OTLP export, local dashboard with 14-day analytics and CSV/JSON export |
| Operations | dry-run preview, export/import, templates, notifications (webhook, Telegram, native OS toasts), quiet hours, encrypted secrets, audit log |
| Interfaces | web dashboard, 37 agent tools (MCP server lists 38 = 37 + batch_call), built-in agent skill |

Everything runs on your machine. No SaaS, no telemetry, no accounts. There is exactly one GUI surface: the local web dashboard; CLI, MCP and agent tools are non-GUI entry points.

## Honest numbers and demo (2026-12-09)

Source: local SQLite `gate_outcomes`/`history` snapshot taken 2026-12-09 (audit snapshot 2026-12-08); methodology in [docs/SAVINGS.md](docs/SAVINGS.md#methodology) and [docs/LOCAL-AI.md](docs/LOCAL-AI.md). Requires Node.js ≥ 22.22 (`engines.node >=22.22.0`), because `node:sqlite` and chokidar 6 need it.

| Claim | Honest value | How it is measured |
|---|---|---|
| Objective gates | ~400 | 397 verdicts in the 2026-12-08 ledger snapshot; no model self-report |
| First-pass signal | ≈ 37.8% | 150 pass / 397 verdicts in the same snapshot; older rows have no separate `firstPass`, so this is a pass-rate proxy, not a certified first-pass metric |
| Waste | concentrated in `hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M` | objective gate failures grouped by model in the same window; no extrapolation |
| Saved | cents per window | counterfactual `tokens/1000 × $0.01` reference in [docs/SAVINGS.md](docs/SAVINGS.md#methodology); an estimate, not booked dollars |

We publish the mechanism and the rate, **not** a dollar-savings promise.

**Hybrid proof (2026-12-20):** three paid repeats on the same 8-task corpus (`reports/hybrid-pareto-0.2.json`, generatedAt `2026-12-20T14:37:27.062Z`, 24 task-runs per arm) put always-cloud at 24/24 accepted and the router at 24/24 accepted with 18/24 first-pass and 62.6% lower full cost; total cloud spend of the three experiments was $0.576136. This is a passed kill-gate on repeats, **not** a promise for arbitrary tasks: gate-pass is not semantic correctness, all local failures were 600 s infra timeouts, and Router v2 enforce stays off until a shadow-win on distinct tasks (HYB-1.6). HYB-1.5 later got a shadow win on those repeats (Brier 0.2588 vs 0.2658), which does not open enforce either.

Weekly compounding (2026-12-11 snapshot, reports/wave3g-weekly-compounding.json, generatedAt 2026-12-11T11:48:15.856Z, ledger window 2026-10-19…2026-12-14): net economy **$2.2822** (saved $2.9562 - verification $0.6740; 54 of 462 gate outcomes with usage; 120 hits / 337 misses). This dated snapshot supersedes the cents-per-window estimate above for that window; it is a tracker total, not a promise. The canonical 2026-12-10 artifact (reports/weekly-compounding.json, net $2.2842, 459 outcomes) is left untouched until the post-acceptance citation promotion.

Adapter #1 (Claude Code): the local mode is verified by a live smoke test; the cloud mode is covered by contract tests and a live cloud smoke through the secrets-store (2026-12-11, WAVE-3g: a real-endpoint call completed — rejected only by the account's $0.00 balance, so a funded pong awaits a maintainer top-up: an operator tail, not code); the end-to-end stall→cloud mission on the local 9B model completed on the cloud step behind a hard gate (WAVE-3g pt2, run e3ef6b2a). Task classes are derived from tool-policy/profile (ST-135), not from task names. Adapter #2 (Codex CLI, ST-133.2/3): local `--oss` mode (Ollama/LM Studio) verified by a live smoke test; an explicit model is required in oss mode.

Demo sequence — install → pipeline → local step → gate → escalation → savings — runs without installing OpenCode:

```bash
npx -y agent-steward@latest install --dry-run
node scripts/demo-dashboard.mjs
```

Open `http://localhost:3782` to follow the demo data; the dashboard is the only GUI. The short dashboard GIF tour is embedded above; a recorded run transcript (terminal + HTTP probe) is at [reports/demo-dashboard-transcript.md](reports/demo-dashboard-transcript.md).

### Language

The interface ships in Russian, English, Simplified Chinese and Turkish. By default the language selector is **Auto** and follows the OpenCode interface language; the resolved locale is used by notifications, digests and the dashboard. The switch applies without a restart. All four languages are fully localized in the dashboard chrome (including the Routing & Spend, missions, hardware-fit, budgets and watchdog sections). Agent tool descriptions and schemas stay English by design.

Catalogs live in `locales/ru.json`, `locales/en.json`, `locales/zh.json` and `locales/tr.json`; every key must exist in all four, otherwise CI fails. Documentation is separate from the interface locale: English docs are the primary source, with Russian (`docs/README.ru.md`), Simplified Chinese (`docs/README.zh.md`) and Turkish (`docs/README.tr.md`) translations. The core product documents ship in all four languages; the engineering documents [ADR](docs/ADR.md), [CONFORMANCE](docs/CONFORMANCE.md) and [EVENT-STORMING](docs/EVENT-STORMING.md) are currently English-only.

## Install

Requires OpenCode V1 ≥ 1.18.29 or V2, and Node.js 22.22+ (`node:sqlite` and chokidar 6 need 22.22+). See [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) for version support and the V1/V2 surface (RPC is V2-only).

### One command (recommended)

```bash
npx -y agent-steward@latest install
```

This checks that Node.js is 22.22+, installs the package with `npm install --engine-strict agent-steward` (and `npm_config_engine_strict=true`, so a user `.npmrc` cannot weaken the engine check), and adds `"agent-steward"` to the correct key in `opencode.jsonc` — `plugins` on V2, `plugin` on V1. Comments are preserved and repeated runs do not duplicate the entry. The line is auto-detected from the config or defaults to V2; override it with `--line 1` / `--line 2`, or point to another file with `--config <path>`.

Preview the plan without network calls or writes:

```bash
npx -y agent-steward@latest install --dry-run --json
```

Exit codes: `0` — success, `1` — Node.js below 22.22, npm failure or config error, `2` — invalid arguments. On V2 the config reloads automatically (`/reload` if needed); on V1 restart OpenCode.

### Config key by line

| OpenCode line | Key in `opencode.jsonc` |
|---|---|
| V1 (`1.18.29`–`1.19.x`) | `"plugin": ["agent-steward"]` |
| V2 (`≥ 2.2.7`) | `"plugins": ["agent-steward"]` |

Use the key of your line; there is no need to add both. On V2 the CLI can also do it for you: `opencode plugin add agent-steward`.

V1 — manual config:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["agent-steward"]
}
```

V2 — equivalent manual config:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["agent-steward"],
  "experimental": {
    "schedules": false
  }
}
```

`automations: false` (OpenCode 2.4+; older versions: `experimental.schedules: false`) disables the built-in OpenCode scheduler/automations so the agent does not confuse built-in job tools with this plugin's tools. In OpenCode 2.x, config changes reload automatically; use `/reload` if the change is not picked up. On 1.x, restart OpenCode after editing the config. There is no separate TUI entry point: the plugin exposes one GUI surface, the local web dashboard served by `src/server.ts`.

### From source

```bash
git clone https://github.com/DeadSno/agent-steward.git
cd agent-steward
npm install
npm run build
```

## Other entry points

### MCP server

The same core is a standard MCP server over stdio: `agent-steward mcp` exposes all 37 agent tools plus the `batch_call` transport helper, a scheduling best-practices resource and prompt. OpenCode is not required — any MCP client can use it.

```json
{
  "mcpServers": {
    "agent-steward": {
      "command": "npx",
      "args": ["-y", "agent-steward", "mcp"]
    }
  }
}
```

Any MCP client can use the server; OpenCode is not required.

### CLI and standalone

The CLI validates and applies pipelines, manages profiles, runs the dashboard server and exports portable builds. It uses the same SQLite store and task model as the plugin, so you can move between interfaces without migration.

```bash
agent-steward pipeline validate opencode.pipeline.yaml
agent-steward pipeline apply opencode.pipeline.yaml --dry-run
agent-steward serve
```

See [docs/PIPELINE.md](docs/PIPELINE.md) and [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) for the full contracts.

## Documentation

**Start here**

- [docs/FEATURES.md](docs/FEATURES.md) — full feature catalog with examples.
- [docs/TOOLS.md](docs/TOOLS.md) — complete table of the 37 agent tools, arguments and effects.
- [docs/PERMISSIONS.md](docs/PERMISSIONS.md) — baseline policies, per-task overrides and scope.
- [docs/FAQ.md](docs/FAQ.md) — closed-OpenCode behavior, logon mode, secrets, notifications and recovery.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — process model, modules, backends, data model.
- [docs/CONCEPT.md](docs/CONCEPT.md) — north-star concept: verifiable local-first orchestration.
- [docs/EVENT-STORMING.md](docs/EVENT-STORMING.md) — event storming of the mission lifecycle: actors, domain events, escalation and budget refusals.

**Operations**

- [docs/PIPELINE.md](docs/PIPELINE.md) — pipeline-as-code: file format, CLI, idempotent apply.
- [docs/MIGRATION.md](docs/MIGRATION.md) — moving from cron, systemd, launchd or Task Scheduler.
- [CROSS_PLATFORM.md](CROSS_PLATFORM.md) and [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) — platform and backend differences.
- [docs/SAFETY.md](docs/SAFETY.md) — safety policies and diagnostics channels.
- [docs/RELIABILITY.md](docs/RELIABILITY.md) — public scorecard and quality bars.
- [docs/SAVINGS.md](docs/SAVINGS.md) — how the “Saved $” estimate is calculated.
- [docs/LOCAL-AI.md](docs/LOCAL-AI.md) — local models, routing and the day-gate workflow.

**Execution and evidence**

- [docs/OPEN-SPEC.md](docs/OPEN-SPEC.md) — open specification of the execution contract.
- [docs/CONFORMANCE.md](docs/CONFORMANCE.md) — external-contract 1.0 conformance kit: structural descriptor checks and the compatible-implementations table.
- [docs/ROUTER.md](docs/ROUTER.md) — routing, escalation and capability map.
- [docs/RECIPES.md](docs/RECIPES.md), [docs/VERIFIED-CHAT.md](docs/VERIFIED-CHAT.md), [docs/SCAFFOLD.md](docs/SCAFFOLD.md) — gate-passed recipes, verified answers and one-command scaffolding.
- [docs/CROSS-RUN-MEMORY.md](docs/CROSS-RUN-MEMORY.md) — durable structured memory with TTL, decay and prompt-injection guards.

**Distribution**

- [docs/LISTINGS.md](docs/LISTINGS.md) — ready-to-paste catalog listings and submission status.
- [docs/POSTS.md](docs/POSTS.md) — launch post drafts for Show HN, Reddit, dev.to, Habr and Telegram.
- [docs/GLAMA.md](docs/GLAMA.md) — Glama submission package and verification checklist.

## Agent tools

The agent gets the full feature set — 37 agent tools (38 on the MCP surface: 37 + the batch_call transport helper) covering scheduling, pipelines, operations, observability and administration. The complete table with arguments and effects is in [docs/TOOLS.md](docs/TOOLS.md).

The same registry backs the OpenCode plugin, the MCP server and the CLI bridge. Tool descriptions and schemas stay English by design; the interface locale does not change the tool contract.

## Permissions

Scheduled agent runs execute with `opencode run --auto`, so their tool policy must be explicit. The global `permissions.defaultPolicy` setting chooses the baseline (`hybrid` by default, plus `secure` and `legacy`); `deniedTools` always wins, and a non-empty `allowedTools` is an allowlist for non-read-only actions.

The policy governs the **scheduled agent run** only. The plugin's own tools and the `qualityGate` / `beforeScript` / `afterScript` shell commands are outside it — restrict those through OpenCode tool permissions. See [docs/PERMISSIONS.md](docs/PERMISSIONS.md) for the full table, scope and recommended pattern.

## FAQ

Short answers to the questions that decide whether the plugin fits:

- **Does it work when OpenCode is closed?** Yes for `cron` and `once` (native OS scheduler); `file`, `git`, `mcp-event` and webhook triggers need the plugin process running.
- **Do jobs run when nobody is logged on?** On Windows only with `runWhenLoggedOff: true`; Linux crontab always runs without a login.
- **Where does my data go?** Nowhere: SQLite, logs and settings stay on your machine. No telemetry.

The full list — Windows “Access is denied”, Telegram, desktop notifications, quiet hours, secrets, audit, `experimental.schedules`, other repositories — is in [docs/FAQ.md](docs/FAQ.md).

## Community and discovery

- [npm package](https://www.npmjs.com/package/agent-steward) — releases and install instructions.
- [OpenDock catalog](https://www.opendock.net/plugins/agent-steward/) and [opencode.im listing](https://opencode.im/plugin/agent-steward) — third-party plugin directories.
- [GitHub Issues](https://github.com/DeadSno/agent-steward/issues) — bug reports and feature requests. When talking about the project, use `DeadSno/agent-steward` and the npm link: an unrelated PyPI package shares the name.

## Development

```bash
npm install
npm run build        # tsc
npm test             # 188 test suites, 600+ checks
npm run test:en      # same suites with the English locale
```

`npm run test:chaos` runs `test/integration/test-chaos-dag.mjs` separately; `test/integration/test-prod-install.mjs` is likewise invoked through its own script. The **170** in `npm test` counts exactly the suites listed in that script; every `test-*.mjs` file on disk is reachable through at least one npm script.

`npm run test:en` sets `OPENCODE_SCHEDULER_LOCALE=en` for every suite; the variable is a service hook, not a user setting. See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

## Roadmap

- [ROADMAP.md](ROADMAP.md) — open tasks only; completed work is recorded in [CHANGELOG.md](CHANGELOG.md).
- [ROADMAP-STRATEGY.md](ROADMAP-STRATEGY.md) — positioning and 6-month plan.

## License

[MIT](LICENSE).
