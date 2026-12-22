# agent-steward

Translations: [English](README.md) · [Русский](docs/README.ru.md) · [中文](docs/README.zh.md) · [Türkçe](docs/README.tr.md)

> Local-first agent orchestration framework — a local-first supervisor for coding agents. The current entry point is an OpenCode plugin (V1 ≥ 1.18.29 and V2), while the same core is available through MCP, CLI and standalone mode. **The product bet is the Hybrid Gate Router**, and the **2026-12-22 scope pivot is verified subagent delegation**: the main agent delegates a bounded task, the orchestrator picks an executor/model, an isolated attempt is checked by an objective quality gate, and a stable failure escalates with the artifact — diff, gate log, failing tests; fix-not-redo — into a ledger that teaches routing. See [VISION-SCOPE.md](VISION-SCOPE.md) §11. Release 0.1.5 still ships the broader legacy surface (cron/triggers, dashboard, notifications and other periphery); the staged cut is tracked as SCOPE-2…SCOPE-5 in [ROADMAP.md](ROADMAP.md). Runs on Windows, macOS and Linux. Free and open source (MIT).

## What the target product does

The core loop is deliberately small:

1. the main agent delegates a **bounded task** with an explicit contract;
2. the orchestrator chooses an **executor and model** (local or cloud);
3. the attempt runs in an **isolated worktree** with write-scope guards and a durable journal;
4. an **objective gate** (tests, schema, diff check or semantic check) decides pass/fail;
5. a stable failure **escalates with evidence** — diff, gate log, failing tests — so the next attempt fixes instead of redoing;
6. the verdict and full cost (tokens, money, verification) go to the **ledger**, and the capability map learns from the outcome.

OpenCode is one executor, not the home. MCP is the universal primary entry; the CLI and `./core` are thin surfaces over the same core, with a thin OpenCode adapter.

## Scope: keep, freeze, remove

- **Keep:** delegation contract and orchestration, DAG/matrix and pipeline-as-code, worktree + guard + durable layer (journal, leases, idempotency, DLQ, recovery), invokers/adapters (thin OpenCode, Claude Code, Codex, generic HTTP for DeepSeek/GigaChat/OpenAI-compatible APIs, local Ollama/LM Studio), objective gates and integrity, artifact escalation, L1/L2/L3 router (Router v2 shadow only), budgets/economics/savings ledger, Local Lab routing, proof scripts, MCP/CLI/`./core`, additive SQLite migrations, EN+RU docs, three-OS CI and durable chaos.
- **Frozen:** Router v2 enforce/flywheel/LoRA (`dataset-export.ts`, `lora-capability.ts`, `ab-local.ts`, `agents-advanced.ts`, `calibration-apply.ts`), docker/ssh runners (`runner-docker.ts`, `runner-ssh.ts`), `cursor-cli`/`acp`/`dsh-headless` adapters, cross-run memory; replay/inspector only as optional CLI-lite.
- **Remove in stages (SCOPE-2…SCOPE-4):** OS scheduler and triggers, dashboard/RPC server/i18n/site/listings/posts, notifications/approvals/triage/recipes/verified-chat/scaffold/feedback/profiles/templates, analytics periphery (one lightweight CLI report remains). Tools go from **37 agent tools** to **13–15**.

## Current state (0.1.5)

Release **0.1.5** is broad and stable, not yet slim. The current package registers **37 agent tools** and **65 RPC methods** on database schema `SCHEMA_VERSION=22`; its legacy surface includes scheduling, dashboard, notifications, analytics and side products. Documentation describes both the target and the shipped surface honestly. The target documentation is **English + Russian**; Chinese and Turkish docs are frozen and are scheduled to leave the mandatory locale gate only at SCOPE-3. Runtime message catalogs still live in `locales/en.json`, `locales/ru.json`, `locales/zh.json` and `locales/tr.json` until then.

## One command (recommended)

```bash
npx -y agent-steward@latest install
```

This checks Node.js 22.22+, runs `npm install --engine-strict agent-steward` and adds `"agent-steward"` to the correct key in `opencode.jsonc` — `plugins` on V2, `plugin` on V1. Preview without network calls or writes with `npx -y agent-steward@latest install --dry-run --json`. Exit codes: `0` success, `1` Node.js below 22.22, npm failure or config error, `2` invalid arguments. On V1 restart OpenCode after editing; V2 reloads automatically.

## Quick start

Requirements: **Node.js 22.22+** and an OpenCode host **1.18.29+** (V1) or the V2 plugin line. Install the package globally or add it to the host configuration:

```jsonc
// V1: opencode.json
{
  "plugin": ["agent-steward"],
  "automations": false
}
```

```jsonc
// V2: opencode.json
{
  "plugins": ["agent-steward"],
  "automations": false
}
```

`automations: false` keeps the current broad runtime from registering its legacy automation surface while you evaluate the delegation core. The same core is also reachable without the plugin:

```bash
agent-steward --help
agent-steward mcp        # universal MCP stdio entry (primary target entry)
```

## Tools and documentation

The target tool surface is 13–15 focused tools (`run_task_now`, run inspection, `dry_run`, pipeline validate/apply, matrix control, workspaces, routing, local AI, secrets and usage); the current 37-tool table and per-tool migration status are in [docs/TOOLS.md](docs/TOOLS.md). The broad current list includes operational groups such as `backup_db`, `restore_db` and `report_bug` until their SCOPE-3/4 removal.

Start with the documents that define the pivot and the core:

- [VISION-SCOPE.md](VISION-SCOPE.md) — target scope, keep/freeze/remove and SCOPE-1…SCOPE-5.
- [ROADMAP-STRATEGY.md](ROADMAP-STRATEGY.md) and [ROADMAP.md](ROADMAP.md) — product bet, evidence baseline, risks and the open queue.
- [docs/CONCEPT.md](docs/CONCEPT.md) — the problem, the delegation loop and the long-term concept.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — target architecture and the honesty boundary with 0.1.5.
- [docs/FEATURES.md](docs/FEATURES.md) — target capabilities, frozen areas and current-surface notes.
- [docs/TOOLS.md](docs/TOOLS.md) · [docs/ROUTER.md](docs/ROUTER.md) · [docs/OPEN-SPEC.md](docs/OPEN-SPEC.md) · [docs/SAFETY.md](docs/SAFETY.md) · [docs/LOCAL-AI.md](docs/LOCAL-AI.md) · [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)
- [docs/PIPELINE.md](docs/PIPELINE.md) · [docs/FAQ.md](docs/FAQ.md) · [docs/SAVINGS.md](docs/SAVINGS.md) · [docs/RELIABILITY.md](docs/RELIABILITY.md) · [docs/RECIPES.md](docs/RECIPES.md) · [docs/ADR.md](docs/ADR.md) · [docs/EVENT-STORMING.md](docs/EVENT-STORMING.md)
- [TEST-PLAN.md](TEST-PLAN.md) — current 0.1.5 test coverage map and target proof plan.

## Development

```bash
npm ci
npm run build
npm test                 # 175 test suites (includes test-docs gate)
npm run lint
```

The docs gate is `node test/unit/test-docs.mjs`; locale key parity is `npm run test:i18n`. See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) for repository rules, and [CROSS_PLATFORM.md](CROSS_PLATFORM.md) for platform notes.

## License

MIT. No telemetry.
