# agent-steward

> Local-first agent orchestration framework with an OpenCode V1 (≥ 1.18.29)/V2 plugin as its current entry point — cron, one-shot runs, DAG pipelines, matrix builds, quality gates, SQLite history and a local web dashboard. The same core is also available via MCP, CLI and standalone mode. Runs on Windows, macOS and Linux. Free and open source (MIT).

[![CI](https://github.com/DeadSno/agent-steward/actions/workflows/ci.yml/badge.svg)](https://github.com/DeadSno/agent-steward/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/agent-steward.svg)](https://www.npmjs.com/package/agent-steward)
[![npm downloads](https://img.shields.io/npm/dm/agent-steward.svg)](https://www.npmjs.com/package/agent-steward)
[![license](https://img.shields.io/npm/l/agent-steward.svg)](LICENSE)
[![node](https://img.shields.io/node/v/agent-steward.svg)](package.json)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-v0.0.12-blue)](https://registry.modelcontextprotocol.io/v0.1/servers?search=agent-steward)

> Published version: **0.0.12** (npm `latest` and Official MCP Registry `isLatest`, published 02.12.2026 by tag `v0.0.12`). The badge is a static label, not a live registry query; its version is updated by the release checklist.

Translations: [Russian](docs/README.ru.md) · [中文](docs/README.zh.md).

---

![60-second tour of the local dashboard: KPI cards, DAG graph, matrix builds, run history and analytics](docs/dashboard-demo.gif)

## 60-second quickstart

```bash
npx -y agent-steward@latest install
```

Restart OpenCode on V1, or reload the config on V2. Then ask the agent to schedule your first job — one call is enough:

> Schedule a task "morning-report" that runs every day at 09:00 with the prompt: "Summarize yesterday's git commits and write the report to ~/reports/".

Open the dashboard to watch it run: the agent prints the URL when the task is created (default `http://localhost:3782`), or ask for it later with `get_dashboard_info`. Want a preview without installing OpenCode? `node scripts/demo-dashboard.mjs` starts the dashboard with demo data at the same address.

![Local web dashboard: matrix builds, DAG graph, metrics and run history](docs/dashboard.png)

## What you get

| Area | What you get |
|---|---|
| Scheduling | cron expressions, one-shot runs via `runAt` / `delaySeconds`, native OS scheduler (Windows / macOS / Linux), IANA timezones, pause/resume, session continuity (`new` / `reuse` / `last` with `sessionMaxRuns` cleanup) |
| Reliability | lock-file no-overlap protection, timeouts with hard kill, retries with delay, crash recovery |
| Quality | Quality Gate command, before/after hooks, per-task allowed/denied tool lists |
| Orchestration | `dependsOn` DAG, `nextTaskOnSuccess` / `nextTaskOnError` chains, matrix fan-out (parallel/sequential, `continue`/`stop`, concurrency, per-workspace overrides, aggregator task) |
| Triggers | cron, one-shot, git commits, file changes, MCP events, incoming webhooks (`POST /api/hooks/:task` with HMAC) |
| Multi-repo | workspaces with path validation, per-workspace runs, matrix over one parent task |
| Observability | SQLite history, metrics (duration, tokens, cost), JSONL run logs, Prometheus `/metrics`, OTLP export, local dashboard with 14-day analytics and CSV/JSON export |
| Operations | dry-run preview, export/import, templates, notifications (webhook, Telegram, native OS toasts), quiet hours, encrypted secrets, audit log |
| Interfaces | OpenCode GUI panel, web dashboard, 34 agent tools, built-in agent skill |

Everything runs on your machine. No SaaS, no telemetry, no accounts.

### Language

The interface ships in Russian, English, Simplified Chinese and Turkish. By default the language selector is **Auto** and follows the OpenCode interface language; the resolved locale is used by notifications, digests and the dashboard. The switch applies without a restart. Russian and English are fully localized in the dashboard; Chinese and Turkish currently fall back to English for dashboard chrome. Agent tool descriptions and schemas stay English by design.

Catalogs live in `locales/ru.json`, `locales/en.json`, `locales/zh.json` and `locales/tr.json`; every key must exist in all four, otherwise CI fails. Documentation is separate from the interface locale: English docs are the primary source, with Russian (`docs/README.ru.md`) and Simplified Chinese (`docs/README.zh.md`) translations that may lag behind.

## Install

Requires OpenCode V1 ≥ 1.18.29 or V2, and Node.js 26.4+ (the `@opentui/core` 0.9.0 dev dependency requires Node.js 26.4+; `node:sqlite` and chokidar 6 need 22.22+). See [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) for version support and the V1/V2 surface (GUI and RPC are V2-only; TUI works on both).

### One command (recommended)

```bash
npx -y agent-steward@latest install
```

This checks that Node.js is 26.4+, installs the package with `npm install --engine-strict agent-steward` (and `npm_config_engine_strict=true`, so a user `.npmrc` cannot weaken the engine check), and adds `"agent-steward"` to the correct key in `opencode.jsonc` — `plugins` on V2, `plugin` on V1. Comments are preserved and repeated runs do not duplicate the entry. The line is auto-detected from the config or defaults to V2; override it with `--line 1` / `--line 2`, or point to another file with `--config <path>`.

Preview the plan without network calls or writes:

```bash
npx -y agent-steward@latest install --dry-run --json
```

Exit codes: `0` — success, `1` — Node.js below 26.4, npm failure or config error, `2` — invalid arguments. On V2 the config reloads automatically (`/reload` if needed); on V1 restart OpenCode.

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

`experimental.schedules: false` disables the built-in OpenCode scheduler so the agent does not confuse built-in job tools with this plugin's tools. In OpenCode 2.x, config changes reload automatically; use `/reload` if the change is not picked up. On 1.x, restart OpenCode after editing the config. The TUI panel is part of the same package (`exports["./tui"]`), so it is enabled by the same entry on both lines.

### From source

```bash
git clone https://github.com/DeadSno/agent-steward.git
cd agent-steward
npm install
npm run build && npm run build:gui
```

## Other entry points

### MCP server

The same core is a standard MCP server over stdio: `agent-steward mcp` exposes all 34 agent tools plus the `batch_call` transport helper, a scheduling best-practices resource and prompt. OpenCode is not required — any MCP client can use it.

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

See [docs/mcp-setup.md](docs/mcp-setup.md) for VS Code, JetBrains and the resource/prompt contract.

### CLI and standalone

The CLI validates and applies pipelines, manages profiles, runs the dashboard server and exports portable builds. It uses the same SQLite store and task model as the plugin, so you can move between interfaces without migration.

```bash
agent-steward pipeline validate opencode.pipeline.yaml
agent-steward pipeline apply opencode.pipeline.yaml --dry-run
agent-steward serve
```

See [docs/PIPELINE.md](docs/PIPELINE.md), [docs/portability.md](docs/portability.md) and [docs/NATIVE-SCHEDULER.md](docs/NATIVE-SCHEDULER.md) for the full contracts.

## Documentation

**Start here**

- [docs/FEATURES.md](docs/FEATURES.md) — full feature catalog with examples.
- [docs/TOOLS.md](docs/TOOLS.md) — complete table of the 34 agent tools, arguments and effects.
- [docs/PERMISSIONS.md](docs/PERMISSIONS.md) — baseline policies, per-task overrides and scope.
- [docs/FAQ.md](docs/FAQ.md) — closed-OpenCode behavior, logon mode, secrets, notifications and recovery.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — process model, modules, backends, data model.
- [docs/CONCEPT.md](docs/CONCEPT.md) — north-star concept: verifiable local-first orchestration (in Russian).

**Operations**

- [docs/PIPELINE.md](docs/PIPELINE.md) — pipeline-as-code: file format, CLI, idempotent apply.
- [docs/MIGRATION.md](docs/MIGRATION.md) and [docs/migrate-from-cron.md](docs/migrate-from-cron.md) — moving from cron, systemd, launchd or Task Scheduler.
- [docs/opencode-scheduler.md](docs/opencode-scheduler.md) — built-in OpenCode scheduler vs native OS scheduling.
- [CROSS_PLATFORM.md](CROSS_PLATFORM.md), [docs/NATIVE-SCHEDULER.md](docs/NATIVE-SCHEDULER.md), [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) — platform and backend differences.
- [docs/SAFETY.md](docs/SAFETY.md) — safety policies and diagnostics channels.
- [docs/RELIABILITY.md](docs/RELIABILITY.md) and [docs/BASELINE-METRICS.md](docs/BASELINE-METRICS.md) — public scorecard and dated measurement baseline.
- [docs/SAVINGS.md](docs/SAVINGS.md) — how the “Saved $” estimate is calculated.

**Execution and evidence**

- [docs/EXECUTION-LOOP.md](docs/EXECUTION-LOOP.md) — execution loop internals.
- [docs/OPEN-SPEC.md](docs/OPEN-SPEC.md) — open specification of the execution contract.
- [docs/ROUTER.md](docs/ROUTER.md) — routing, escalation and capability map.
- [docs/RECIPES.md](docs/RECIPES.md), [docs/VERIFIED-CHAT.md](docs/VERIFIED-CHAT.md), [docs/SCAFFOLD.md](docs/SCAFFOLD.md) — gate-passed recipes, verified answers and one-command scaffolding.
- [docs/CROSS-RUN-MEMORY.md](docs/CROSS-RUN-MEMORY.md) — durable structured memory with TTL, decay and prompt-injection guards.

**Comparisons and releases**

- [docs/agent-steward-vs-dagu.md](docs/agent-steward-vs-dagu.md) — honest comparison with Dagu, with sources.
- [docs/ANNOUNCEMENTS.md](docs/ANNOUNCEMENTS.md) — release announcement drafts.
- [Documentation site (GitHub Pages runbook)](docs/FEATURES.md#documentation-site-github-pages) — how the docs are built and published.

## Agent tools

The agent gets the full feature set — 34 agent tools covering scheduling, pipelines, operations, observability and administration. The complete table with arguments and effects is in [docs/TOOLS.md](docs/TOOLS.md).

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
- [docs/ANNOUNCEMENTS.md](docs/ANNOUNCEMENTS.md) — release announcement checklist and ready-to-post drafts.

## Development

```bash
npm install
npm run build        # tsc
npm run build:gui    # vite
npm test             # 140 test suites, 600+ checks
npm run test:en      # same suites with the English locale
```

`npm run test:chaos` runs `test/integration/test-chaos-dag.mjs` separately; `test/integration/test-prod-install.mjs` is likewise invoked through its own script. The **140** in `npm test` counts exactly the suites listed in that script; every `test-*.mjs` file on disk is reachable through at least one npm script.

`npm run test:en` sets `OPENCODE_SCHEDULER_LOCALE=en` for every suite; the variable is a service hook, not a user setting. See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

## Roadmap

- [ROADMAP.md](ROADMAP.md) — sprint history and next sprints.
- [ROADMAP-STRATEGY.md](ROADMAP-STRATEGY.md) — positioning and 6-month plan.

## License

[MIT](LICENSE).
