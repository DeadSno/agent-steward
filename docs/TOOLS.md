# Agent tools

Translations: [English](TOOLS.md) · [Русский](TOOLS.ru.md) · [中文](TOOLS.zh.md) · [Türkçe](TOOLS.tr.md).

The agent gets the full feature set — 37 tools covering scheduling, pipelines, operations, observability and administration. The table below is the complete public contract; the same names are registered in the OpenCode plugin, the MCP server and the CLI bridge.

| Tool | Arguments | What it does |
|---|---|---|
| `schedule_task` | `name`, `prompt`, `schedule` for cron or `runAt` / `delaySeconds` for one-shot, optional `session` / `sessionMaxRuns`, `timeoutSeconds`, `model`, `priority`, `beforeScript`, `afterScript`, `qualityGate`, `dependsOn`, `retryCount`, `retryDelay`, `nextTaskOnSuccess`, `nextTaskOnError`, `triggerType` (`cron`/`file`/`git`/`mcp-event`/`once`), `mcpEvent`, `watchPath`, `watchGlobs`, `watchIgnore`, `gitBranch`, `gitPaths`, `gitIgnore`, `gitPollSeconds`, `activeDays`, `windowPolicy` (`skip`/`postpone`/`run`), `workingDirectory`, `workspaceId`, `allowedTools`, `deniedTools`, `legacyShell`, `matrix` | Registers a job with the OS scheduler (cron, one-shot, file, git or MCP-event trigger) |
| `schedule_advanced` | full `schedule_task` schema: matrix, DAG, retry, launch windows and all trigger types | Advanced scheduling in the admin profile |
| `list_tasks` | — | Returns jobs with schedule, status, next run, chains, workspace and matrix summary |
| `update_task` | `name` + any field to change | Partial update; omitted fields keep their values, empty values clear them, `matrix: null` removes the matrix |
| `update_advanced` | full `update_task` schema | Advanced task updates in the admin profile |
| `delete_task` | `name` | Deletes a job (a matrix parent deletes clones and aggregator) |
| `run_task_now` | `name` | Runs a job immediately (matrix parent starts the fan-out). Over MCP this tool is task-capable (`execution.taskSupport: "optional"`): clients may pass a `task` creation parameter and poll `tasks/get` / `tasks/result`; pending approvals for the launched run can be answered via elicitation when the client declares `elicitation.form` (default answer `reject`; decline leaves the approval pending) |
| `pause_task` | `name` | Pauses a job (matrix parent pauses every clone) |
| `resume_task` | `name` | Resumes a paused job |
| `get_history` | `taskName?`, `status?`, `limit?` | Recent runs with duration, tokens, cost, model, quality gate and hooks |
| `get_task_logs` | `name` or `taskName`, `lines?` | Tail of the run log |
| `dry_run` | `name?` | Simulates a pipeline (or every task): order, DAG, matrix fan-out, estimates |
| `backup_db` | `file?` | Online SQLite snapshot to `<db>.backup` with SHA-256 checksum and size |
| `restore_db` | `file`, `sha256?` | Restores a verified snapshot in place without closing the dashboard connection |
| `manage_workspaces` | `action`, `id?`, `name?`, `path?`, `color?` | Multi-repo workspaces: list, add, update, delete |
| `matrix_control` | `action`, `name?` | Matrix results, cancel pending clones, clean up orphans, preview clones |
| `get_metrics` | — | Aggregate runs, successes and failures |
| `get_analytics` | `days?`, `topLimit?` | Period report: counts, success rate, duration, tokens, cost, top tasks |
| `self_analysis` | `days?`, `topLimit?`, `includeAnomalies?` | Self-analysis report over a period: health score, anomaly detection, trends and optimisation recommendations |
| `manage_settings` | `action`, `maxConcurrent?`, `winterMode?`, `notifications?`, `history?` | Read/update global settings (concurrency, notifications, retention) |
| `manage_local_ai` | `action` (`get`/`update`/`test`), `mode?`, `baseUrl?`, `model?`, `timeoutMs?`, `fallback?`, `confidenceThreshold?`, `shadow?` | Read, update or test the local triage assistant; `test` sends one synthetic notification and reports latency and verdict |
| `manage_templates` | `action`, template fields | List, save or delete reusable task templates |
| `manage_profiles` | `action`, `name?`, `port?` | List, create, switch or delete isolated profiles |
| `manage_routing` | `action` (`get`/`status`/`update`/`clear`), `exploreBudget?`, `deadlineAware?`, `uncertaintyAbstain?`, `betaCiWidthMax?`, `providerCacheMark?`, `vramProbe?` | Read or update the persisted routing configuration (admin profile); `providerCacheMark` is write-only and never returned; `status` also reports the cloud-spend cap evaluation. Mutations are audited |
| `list_approvals` | `limit?` | Pending approval queue for review (admin profile) |
| `decide_approval` | `requestId`, `decision` (`approve`/`reject`), `decidedBy?` | Approve or reject a pending approval request (admin profile); audited |
| `transfer_tasks` | `action`, `data?` | Export all tasks to JSON or import them back |
| `send_notification` | `action` (`test`/`digest`), `channel?` (`all`/`webhook`/`telegram`/`native`) | Test the notification channels or send the digest |
| `get_dashboard_info` | — | Dashboard port/URL, platform, title, active profile |
| `cleanup_history` | `retentionDays?`, `maxRecords?` | Delete old history by age and/or record cap |
| `manage_secrets` | `action`, `name?`, `value?` | Create, list or delete AES-256-GCM encrypted secrets used in task `env` |
| `get_audit_log` | `action?`, `target?`, `actor?`, `since?`, `until?`, `limit?` | Mutation audit journal: who changed what, when and via which interface |
| `emit_event` | `eventName`, `payload?` | Start tasks subscribed to an MCP event |
| `pipeline_validate` | `path?`, `source?` | Validates `opencode.pipeline.yaml` without changing tasks |
| `pipeline_apply` | `path?`, `source?`, `dryRun?` | Idempotently creates or updates pipeline tasks; `dryRun` only reports the diff |
| `pipeline_export` | `pipeline` | Exports a pipeline's tasks back to YAML |
| `report_bug` | `description`, `taskName?`, `includeLogs?`, `includeAnalytics?`, `channel?` | Reports an agent-steward issue with diagnostics and optional reproduction context |

`schedule_task` also accepts the full matrix configuration (`workspaceIds`, `strategy`, `failureMode`, `aggregation`, `concurrency`, `overrides`, `createAggregator`).

The MCP server exposes the same 37 tools plus the `batch_call` transport helper. See [README.md](../README.md) for client setup and the resource/prompt contract.

PROD-18: over MCP, `run_task_now` additionally supports the experimental MCP Tasks API — with a `task` creation parameter the call returns a task immediately (`tasks/get`, `tasks/result`, `tasks/list`, `tasks/cancel`); without it, the call stays synchronous. Pending approvals of the launched mission can be decided through an elicitation form when the client supports it; the dashboard/Telegram approval channels remain available regardless. See the "MCP Tasks and elicitation" section of [COMPATIBILITY.md](COMPATIBILITY.md).

Tool descriptions and JSON schemas stay English by design, even when the interface locale is Russian, Chinese or Turkish.
