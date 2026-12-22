# FAQ

Translations: [English](FAQ.md) · [Русский](FAQ.ru.md) · [中文](FAQ.zh.md) · [Türkçe](FAQ.tr.md)

Short answers aligned with the 2026-12-22 pivot and the shipped 0.1.5 surface. See [VISION-SCOPE.md](../VISION-SCOPE.md) §11 for the authoritative scope.

## What is agent-steward?

A local-first framework for verified subagent delegation and orchestration on top of the Hybrid Gate Router. The main agent hands over a bounded task, the steward routes an isolated attempt, an objective gate judges it, and the outcome teaches the capability map.

## What is verified subagent delegation?

The main agent delegates a bounded task; the orchestrator chooses an executor and model; the attempt runs in an isolated worktree with write-scope guards and a durable journal; an objective Quality Gate decides; a stable failure escalates with the artifact (bounded diff, gate log, failing tests) so the next attempt fixes instead of redoing; the same gate re-verifies; the verdict and full cost enter the ledger.

## Is it a scheduler, dashboard or notification service?

No. Those are legacy 0.1.5 periphery: OS scheduling, triggers, the browser dashboard, HTTP RPC, notifications, approvals and analytics are removed in SCOPE-2…SCOPE-4. The target core is MCP-first delegation, with a thin CLI, `./core` and a thin OpenCode adapter.

## How do gates and escalation work?

Gates are objective and fail-closed: tests, schema checks, diff checks or semantic checks. Gate files and policy snapshots are integrity-checked; a suspicious pass becomes `partial` with quarantine. Only a stable failure escalates, and escalation carries evidence so the next executor fixes the artifact before the gate re-runs.

## Can I use it without OpenCode?

Yes. OpenCode is one kept executor and the current entry point in 0.1.5, not the home. The same core is available through MCP stdio (the primary target entry), CLI, `./core` and standalone mode, plus kept adapters such as Claude Code, Codex, generic HTTP providers and local Ollama/LM Studio.

## What about automations by default?

In 0.1.5 the broad runtime ships legacy automations by default when the plugin is installed; set `"automations": false` in the host config to keep them from registering while evaluating the delegation core. The target removes scheduled triggers and makes explicit delegation the normal path. There is no target opt-in scheduler model; the legacy scheduler is removed in SCOPE-3/4.

## What about costs, secrets and languages?

Costs live in one ledger: tokens, money and verification cost; missing usage stays unknown, not zero, and savings are estimates with a methodology. Secrets are referenced, never copied into logs or artifacts. Target documentation is English + Russian; Chinese and Turkish docs are frozen and leave the mandatory locale gate at SCOPE-3.

## What is the current 0.1.5 state?

Release 0.1.5 registers **37 agent tools** and **65 RPC methods** on schema `SCHEMA_VERSION=22` and still ships the broad legacy surface (`backup_db`, `restore_db`, `report_bug`, dashboard, notifications and scheduler included). The target is **13–15 tools**; nothing is described as removed until its SCOPE stage lands.
