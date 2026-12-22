# Tools — current surface and target

Translations: [English](TOOLS.md) · [Русский](TOOLS.ru.md) · [中文](TOOLS.zh.md) · [Türkçe](TOOLS.tr.md)

The current **0.1.5** package registers **37 tools covering** the broad legacy product: scheduling, operations, dashboard, notifications and the delegation core. The **2026-12-22 pivot** narrows the target surface to **13–15 focused tools**; the removal is staged in SCOPE-2…SCOPE-4 (see [VISION-SCOPE.md](../VISION-SCOPE.md) §11.4 and [ROADMAP.md](../ROADMAP.md) §1.5). This file is the migration map: nothing below is presented as already removed from 0.1.5.

## Target tool surface (13–15)

| Target tool | Purpose | Replaces / source |
| --- | --- | --- |
| `run_task_now` | start a bounded delegation or kept pipeline immediately, without an OS scheduler | `run_task_now` |
| `get_run` | one run with verdict, gate log, artifact and full cost | `get_history`, `get_task_logs` |
| `list_runs` | filter/list recent runs and outcomes | `get_history` |
| `dry_run` | validate a delegation/pipeline and preview routing without executing | `dry_run` |
| `pipeline_validate` | validate a pipeline-as-code definition | `pipeline_validate` |
| `pipeline_apply` | apply a validated pipeline definition | `pipeline_apply` |
| `matrix_control` | create/control matrix runs | `matrix_control` |
| `manage_workspaces` | isolated worktree/workspace lifecycle | `manage_workspaces` |
| `manage_routing` | inspect capability map and L1/L2/L3 routing | `manage_routing` |
| `manage_local_ai` | probe/setup/status for Local Lab routing | `manage_local_ai` |
| `manage_secrets` | manage secret references safely | `manage_secrets` |
| `get_usage` | token, money, verification and savings ledger | `get_metrics`, `get_analytics` |
| `list_executors` (optional) | list kept executor adapters and availability | new / slimmed |

Removed from the target: `schedule_task`, `list_tasks`, `update_task`, `schedule_advanced`, `update_advanced`, `delete_task`, `pause_task`, `resume_task`, `emit_event`, `list_approvals`, `decide_approval`, `manage_templates`, `manage_profiles`, `transfer_tasks`, `send_notification`, `report_bug`, `manage_settings`, `backup_db`, `restore_db`, `cleanup_history`, `get_dashboard_info`, `get_audit_log`, `self_analysis`, `pipeline_export`.

## Current 0.1.5 tools (37 registered)

Lifecycle/removal status refers to the target plan, not to code that has already changed.

### Scheduling and triggers (legacy; remove SCOPE-3/4)

| Tool | Role |
| --- | --- |
| `schedule_task` | register a scheduled, once, file, git or event task in the legacy OS scheduler |
| `schedule_advanced` | extended legacy scheduling (admin profile) |
| `update_task` | update a legacy task |
| `update_advanced` | extended update |
| `delete_task` | delete a legacy task |
| `pause_task` | pause a legacy task |
| `resume_task` | resume a legacy task |
| `list_tasks` | list legacy tasks |
| `emit_event` | emit an MCP event for legacy triggers |

### Run inspection and operations

| Tool | Role | Target |
| --- | --- | --- |
| `run_task_now` | execute a task/run immediately | keep |
| `get_history` | run history (legacy name) | merge into `get_run` / `list_runs` |
| `get_task_logs` | task logs (legacy name) | merge into `get_run` |
| `dry_run` | preview/validate without running | keep |
| `pipeline_validate` | validate a pipeline | keep |
| `pipeline_apply` | apply a pipeline | keep |
| `pipeline_export` | export a pipeline | remove (target uses pipeline-as-code directly) |
| `matrix_control` | create/control matrix runs | keep |
| `manage_workspaces` | manage isolated workspaces | keep |
| `manage_routing` | inspect/control hybrid routing | keep |
| `manage_local_ai` | Local Lab probe/setup/status and legacy triage controls | keep Local Lab; triage removed |
| `manage_secrets` | manage secrets | keep |

### Notifications, approvals and side products (remove SCOPE-3/4)

| Tool | Role |
| --- | --- |
| `list_approvals` | list approval requests |
| `decide_approval` | approve/reject |
| `send_notification` | send notification via configured channels |
| `manage_templates` | manage task templates |
| `manage_profiles` | manage profiles |
| `transfer_tasks` | export/import task bundles |
| `report_bug` | feedback wrapper |

### Analytics, dashboard, settings and maintenance (remove or merge)

| Tool | Role | Target |
| --- | --- | --- |
| `get_metrics` | metrics snapshot | merge into `get_usage` |
| `get_analytics` | analytics breakdown | merge into `get_usage` |
| `get_usage` (target name) | full cost/usage ledger | replaces both above |
| `self_analysis` | self-analysis report | remove |
| `manage_settings` | settings | remove (core config only) |
| `get_dashboard_info` | dashboard URL/port/title | remove with dashboard |
| `cleanup_history` | prune history | remove / replace by retention policy |
| `get_audit_log` | audit log read | remove from tool surface; ledger remains |
| `backup_db` | full DB backup | remove from tool surface |
| `restore_db` | DB restore | remove from tool surface |

## Notes

- Kept core surfaces are the delegation contract, worktree + guard + durable layer, objective gates, artifact escalation, the L1/L2/L3 router with Router v2 shadow only, budgets/ledger, Local Lab routing, MCP primary entry, thin CLI/`./core` and thin adapters.
- Frozen adapters/runners (`cursor-cli`, `acp`, `dsh-headless`, docker, ssh) and frozen Router v2 enforce/flywheel/LoRA are not part of the target default path.
- The actual table of names is verified against `src/index.ts` by the docs gate until SCOPE-3/4 removes the legacy registrations.
