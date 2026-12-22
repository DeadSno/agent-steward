# 功能

翻译：[English](FEATURES.md) · [Русский](FEATURES.ru.md) · [中文](FEATURES.zh.md) · [Türkçe](FEATURES.tr.md)

> 本文随 zh/tr 冻结（2026-12-22）。目标文档语言为英文和俄文；本页只保留与英文版结构对齐的简明摘要。目标功能是经证实的子代理委派（verified subagent delegation）与 Hybrid Gate Router；0.1.5 仍交付广泛遗留表面。详见 [VISION-SCOPE.md](../VISION-SCOPE.md) §11。

## 目标功能（经证实的委派）

主 agent 委派有界任务；编排器选择执行器/模型；隔离尝试由客观 Quality Gate 判定；稳定失败携带产物（diff + gate 日志 + 失败测试，fix-not-redo）升级；重新过门；结论与完整成本进入账本并教给能力地图。OpenCode 只是执行器之一，不是产品之家；MCP 是通用主入口，CLI、`./core` 和薄 OpenCode 适配器共用同一核心。

## 委派与编排

有界委派契约（目标、范围、验收门、预算）、主 agent 直接发起的运行（不依赖 OS 调度器）、DAG / pipeline-as-code、矩阵 fan-out 与 overrides/聚合器、workspace 与隔离 worktree，以及目标中的 `get_run` / `list_runs`（取代遗留 `get_history` / `get_task_logs`）。

## 门、安全与持久执行

客观 Quality Gates（测试、schema、diff、语义检查）；gate integrity 失败关闭，可疑通过标为 `partial`；按 diff、gate 日志和失败测试进行产物升级 fix-not-redo；write-scope guard、worktree 隔离、延迟外部效果、可篡改检测账本；durable 层（日志、lease、幂等、DLQ、崩溃恢复）；SQLite 增量迁移（0.1.5 为 `SCHEMA_VERSION=22`）；密钥只传引用；风险策略先于执行，关键决定留给人。

## 路由、本地 AI 与经济

Hybrid Gate Router：L1 确定性规则 → L2 能力地图 → L3 仅 shadow 建议；Router v2 enforce、flywheel 与 LoRA 已冻结，默认路由不依赖它们；Local Lab 路由保留（probe/setup/status，Ollama/LM Studio），遗留本地 triage 移除；保留执行器：薄 OpenCode、Claude Code、Codex、generic HTTP（DeepSeek/GigaChat/OpenAI 兼容）、本地 Ollama/LM Studio；预算、花费上限、全成本与净节省账本（目标 `get_usage`，`get_metrics` / `get_analytics` 为遗留名）；未知用量不记为零，节省是带方法学的估算。

## 保留 / 冻结 / 移除

保留：委派/编排/DAG/矩阵、worktree + guard + durable、调用器/适配器、客观门与完整性、产物升级、L1/L2/L3 路由（v2 仅 shadow）、预算/账本、Local Lab 路由、MCP 主入口 + CLI + `./core` + 薄 OpenCode 适配器、SQLite 增量迁移、EN+RU 文档、三系统 CI 与 chaos。冻结：Router v2 enforce/flywheel/LoRA、docker/ssh runners、`cursor-cli`/`acp`/`dsh-headless` 适配器、cross-run memory；replay/inspector 仅可选 CLI-lite。SCOPE-2…4 移除：OS 调度器与触发器、dashboard/RPC/i18n/site/listings/posts、通知/审批/分流/配方/verified-chat/scaffold/feedback/profiles/templates/transfer、外围分析；工具 37 → 13–15。目标文档 EN+RU，zh/tr 冻结并在 SCOPE-3 退出强制 locale 门。

## 当前 0.1.5 表面（诚实边界）

0.1.5 仍注册 **37 个工具** 和 **65 个 RPC 方法**，schema 22。当前注册表为：`schedule_task`, `list_tasks`, `update_task`, `schedule_advanced`, `update_advanced`, `delete_task`, `run_task_now`, `pause_task`, `resume_task`, `get_history`, `get_task_logs`, `backup_db`, `restore_db`, `dry_run`, `manage_workspaces`, `matrix_control`, `get_metrics`, `get_analytics`, `self_analysis`, `manage_settings`, `manage_routing`, `list_approvals`, `decide_approval`, `manage_local_ai`, `manage_templates`, `manage_profiles`, `transfer_tasks`, `send_notification`, `report_bug`, `get_dashboard_info`, `cleanup_history`, `manage_secrets`, `get_audit_log`, `pipeline_validate`, `pipeline_apply`, `pipeline_export`, `emit_event`。OS 调度器/触发器、dashboard 与 HTTP RPC、通知/审批/分流、副产品与分析仍在，直至各自阶段移除；逐工具映射见 [TOOLS.md](TOOLS.md)。

## 配置矩阵与限制

配置面包含 `strategy`、`failureMode`、`concurrency`、`overrides`、`createAggregator`、`aggregation`：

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

限制与不做：开放式工作**没有一步到位承诺**（No one-shot 仅适用于有界可验证任务）；门与 workspace 权限 `restrict the agent process`，但不保护宿主 OS；durable/lease 是本地运行时，不是分布式共识；核心不承诺跨宿主进程的 `session continuity`；缺失 usage 保持未知且不计入声明；冻结功能不是默认维护路径。

## 文档与下一步

- [ARCHITECTURE.md](ARCHITECTURE.md) — 目标模块与 0.1.5 边界。
- [TOOLS.md](TOOLS.md) — 37 个当前工具 → 13–15 个目标工具。
- [ROUTER.md](ROUTER.md) · [LOCAL-AI.md](LOCAL-AI.md) · [SAFETY.md](SAFETY.md) · [PIPELINE.md](PIPELINE.md)。
- [ROADMAP.md](../ROADMAP.md) — 开放 SCOPE-2…5 队列；[ROADMAP-STRATEGY.md](../ROADMAP-STRATEGY.md) — KPI 与风险。
