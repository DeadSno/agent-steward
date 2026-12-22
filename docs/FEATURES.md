# Features

Translations: [English](FEATURES.md) · [Русский](FEATURES.ru.md) · [中文](FEATURES.zh.md) · [Türkçe](FEATURES.tr.md)

This page separates the **target product** after the 2026-12-22 pivot (verified subagent delegation on the Hybrid Gate Router) from the **current 0.1.5 legacy surface**. See [VISION-SCOPE.md](../VISION-SCOPE.md) §11 and [ROADMAP.md](../ROADMAP.md) §1.5 for the stage plan.

- [Target features (verified delegation)](#target-features-verified-delegation)
- [Delegation and orchestration](#delegation-and-orchestration)
- [Gates, safety and durable execution](#gates-safety-and-durable-execution)
- [Routing, local AI and economics](#routing-local-ai-and-economics)
- [Keep / freeze / remove](#keep-freeze-remove)
- [Current 0.1.5 surface (honesty boundary)](#current-015-surface-honesty-boundary)
- [Config matrix and limits](#config-matrix-and-limits)
- [Documentation and next steps](#documentation-and-next-steps)

## Target features (verified delegation)

The main agent delegates a bounded task; the orchestrator routes it to an executor/model; the attempt runs in isolation; an objective Quality Gate decides; a stable failure escalates with the artifact (diff + gate log + failing tests, fix-not-redo); the same gate re-verifies; verdict and full cost go to the ledger and teach the capability map.

OpenCode is one executor, not the home. MCP is the primary universal entry, with a thin CLI, `./core` and a thin OpenCode adapter over the same core.

## Delegation and orchestration

- Bounded delegation contract with explicit goal, scope, acceptance gate and budget.
- Ad-hoc runs started by the main agent (no OS registration), DAG and pipeline-as-code, matrix fan-out with overrides and aggregator tasks.
- Mission lifecycle and durable run journal, including `get_run` / `list_runs` as the target replacement for the legacy history/log tools.
- Workspaces and isolated worktrees for every attempt.

## Gates, safety and durable execution

- Objective Quality Gates: tests, schema, diff checks, semantic checks; no self-certified success.
- Gate integrity is fail-closed: snapshots and content masks detect tampered gate inputs; a suspicious pass is `partial`, never silently accepted.
- Artifact escalation: the next attempt fixes the bounded diff against the gate log and failing tests.
- Write-scope guards, worktree isolation, deferred external effects, tamper-evident ledger.
- Durable layer: journal, leases, idempotency, DLQ, recovery after crash; SQLite with additive migrations (`SCHEMA_VERSION=22` in 0.1.5).
- Secrets are referenced, never copied into prompts, logs or artifacts.
- Safety rules apply before execution via a risk policy; critical decisions stay with a human.

## Routing, local AI and economics

- Hybrid Gate Router L1 deterministic rules → L2 capability map → L3 shadow-only suggestions.
- Router v2 enforce, flywheel and LoRA training are **frozen**; default routing never depends on them.
- Local Lab routing: probe, setup and status for local models (Ollama/LM Studio), Local Lab experiments and honest latency/economics reporting.
- Kept executors: thin OpenCode, Claude Code, Codex, generic HTTP (DeepSeek/GigaChat/OpenAI-compatible) and local Ollama/LM Studio.
- Budgets, spend caps, full-cost accounting, net savings ledger (`get_usage` in the target; `get_metrics` / `get_analytics` are legacy names).
- Honest numbers: an empty usage field is unknown, not zero; savings are estimates with methodology, never promissory.

## Keep / freeze / remove

- **Keep:** delegation/orchestration/DAG/matrix, worktree + guard + durable layer, invokers/adapters, objective gates + integrity, artifact escalation, L1/L2/L3 router (v2 shadow), budgets/ledger, Local Lab routing, MCP primary + CLI + `./core` + thin OpenCode adapter, SQLite additive migrations, EN+RU docs, 3-OS CI and chaos.
- **Freeze:** Router v2 enforce/flywheel/LoRA (`dataset-export.ts`, `lora-capability.ts`, `ab-local.ts`, `agents-advanced.ts`, `calibration-apply.ts`), docker/ssh runners (`runner-docker.ts`, `runner-ssh.ts`), `cursor-cli` / `acp` / `dsh-headless` adapters, cross-run memory; replay/inspector only as optional CLI-lite.
- **Remove in SCOPE-2…SCOPE-4:** OS scheduler and triggers, dashboard/RPC/i18n/locale UI/site/listings/posts, notifications/approvals/triage/recipes/verified-chat/scaffold/feedback/profiles/templates/transfer, analytics periphery; tool surface 37 → 13–15.
- Target docs are EN+RU; zh/tr are frozen and drop from the mandatory locale gate at SCOPE-3.

## Current 0.1.5 surface (honesty boundary)

Release 0.1.5 still registers **37 agent tools** and **65 RPC methods** on schema 22. The current tool registry is:

`schedule_task`, `list_tasks`, `update_task`, `schedule_advanced`, `update_advanced`, `delete_task`, `run_task_now`, `pause_task`, `resume_task`, `get_history`, `get_task_logs`, `backup_db`, `restore_db`, `dry_run`, `manage_workspaces`, `matrix_control`, `get_metrics`, `get_analytics`, `self_analysis`, `manage_settings`, `manage_routing`, `list_approvals`, `decide_approval`, `manage_local_ai`, `manage_templates`, `manage_profiles`, `transfer_tasks`, `send_notification`, `report_bug`, `get_dashboard_info`, `cleanup_history`, `manage_secrets`, `get_audit_log`, `pipeline_validate`, `pipeline_apply`, `pipeline_export`, `emit_event`.

Legacy surfaces still present until their stage: OS scheduler/triggers, dashboard and HTTP RPC, notifications/approvals/triage, side products (recipes UI, verified chat, scaffold) and analytics. See [TOOLS.md](TOOLS.md) for the per-tool keep/remove map. Local Lab routing and the verified delegation core are kept; legacy local triage is removed.

## Config matrix and limits

The current/kept pipeline configuration surface includes `strategy`, `failureMode`, `concurrency`, `overrides`, `createAggregator` and `aggregation`:

```jsonc
{
  "strategy": "local-first",
  "failureMode": "fail-closed",
  "concurrency": 2,
  "overrides": { "workspace": "repo-b" },
  "createAggregator": true,
  "aggregation": "partial"
}
```

Honest limits and non-goals:

- **No one-shot promise** for open-ended work: delegation is for bounded, verifiable tasks.
- Gates `restrict the agent process` and workspace rights; they do not secure the host OS or prove arbitrary code safe.
- Durability and leases cover the local runtime; they are not a distributed consensus system.
- `session continuity` across separate host processes is not promised by the core; the durable journal is the source of truth for runs.
- A ledger row with missing usage/cost stays unknown and is excluded from claims.
- Frozen features are not maintained as defaults; enabling them requires an explicit experimental path and is outside the target KPI.

## Documentation and next steps

- [ARCHITECTURE.md](ARCHITECTURE.md) — target modules and 0.1.5 boundary.
- [TOOLS.md](TOOLS.md) — 37 current tools → 13–15 target tools.
- [ROUTER.md](ROUTER.md) · [LOCAL-AI.md](LOCAL-AI.md) · [SAFETY.md](SAFETY.md) · [PIPELINE.md](PIPELINE.md).
- [ROADMAP.md](../ROADMAP.md) — open SCOPE-2…SCOPE-5 queue; [ROADMAP-STRATEGY.md](../ROADMAP-STRATEGY.md) — KPIs and risks.
