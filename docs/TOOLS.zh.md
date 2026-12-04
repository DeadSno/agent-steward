# 代理工具

Translations: [English](TOOLS.md) · [Русский](TOOLS.ru.md) · [中文](TOOLS.zh.md) · [Türkçe](TOOLS.tr.md).

本文档的英文版本位于 [TOOLS.md](TOOLS.md)。

代理获得完整的功能集——34 个工具，涵盖调度、管道、操作、可观测性和管理。下表是完整的公共协定；相同的名称在 OpenCode 插件、MCP 服务器和 CLI 桥接器中注册。

| 工具 | 参数 | 功能 |
|---|---|---|
| `schedule_task` | `name`, `prompt`, `schedule` 用于 cron 或 `runAt` / `delaySeconds` 用于一次性任务，可选 `session` / `sessionMaxRuns`, `timeoutSeconds`, `model`, `priority`, `beforeScript`, `afterScript`, `qualityGate`, `dependsOn`, `retryCount`, `retryDelay`, `nextTaskOnSuccess`, `nextTaskOnError`, `triggerType` (`cron`/`file`/`git`/`mcp-event`/`once`), `mcpEvent`, `watchPath`, `watchGlobs`, `watchIgnore`, `gitBranch`, `gitPaths`, `gitIgnore`, `gitPollSeconds`, `activeDays`, `windowPolicy` (`skip`/`postpone`/`run`), `workingDirectory`, `workspaceId`, `allowedTools`, `deniedTools`, `legacyShell`, `matrix` | 向 OS 调度器注册作业（cron、一次性、文件、git 或 MCP 事件触发器） |
| `schedule_advanced` | 完整的 `schedule_task` 架构：matrix、DAG、重试、启动窗口和所有触发器类型 | 管理员配置文件中的高级调度 |
| `list_tasks` | — | 返回带有调度、状态、下一次运行、链、工作区和 matrix 摘要的作业 |
| `update_task` | `name` + 要更改的任何字段 | 部分更新；省略的字段保留值，空值清除它们，`matrix: null` 删除 matrix |
| `update_advanced` | 完整的 `update_task` 架构 | 管理员配置文件中的高级任务更新 |
| `delete_task` | `name` | 删除作业（matrix 父级删除克隆和聚合器） |
| `run_task_now` | `name` | 立即运行作业（matrix 父级启动 fan-out） |
| `pause_task` | `name` | 暂停作业（matrix 父级暂停每个克隆） |
| `resume_task` | `name` | 恢复暂停的作业 |
| `get_history` | `taskName?`, `status?`, `limit?` | 最近运行，包括持续时间、令牌、成本、模型、质量闸门和挂钩 |
| `get_task_logs` | `name` 或 `taskName`, `lines?` | 运行日志的尾部 |
| `dry_run` | `name?` | 模拟管道（或每个任务）：顺序、DAG、matrix fan-out、估算 |
| `backup_db` | `file?` | 在线 SQLite 快照到 `<db>.backup`，带 SHA-256 校验和和大小 |
| `restore_db` | `file`, `sha256?` | 在位恢复已验证的快照，不关闭仪表板连接 |
| `manage_workspaces` | `action`, `id?`, `name?`, `path?`, `color?` | 多仓库工作区：列表、添加、更新、删除 |
| `matrix_control` | `action`, `name?` | matrix 结果，取消待处理克隆，清理孤儿，预览克隆 |
| `get_metrics` | — | 聚合运行、成功和失败 |
| `get_analytics` | `days?`, `topLimit?` | 周期报告：数量、成功率、持续时间、令牌、成本、主要任务 |
| `self_analysis` | `days?`, `topLimit?`, `includeAnomalies?` | 周期自我分析报告：健康评分、异常检测、趋势和优化建议 |
| `manage_settings` | `action`, `maxConcurrent?`, `winterMode?`, `notifications?`, `history?` | 读取/更新全局设置（并发、通知、保留） |
| `manage_local_ai` | `action` (`get`/`update`/`test`), `mode?`, `baseUrl?`, `model?`, `timeoutMs?`, `fallback?`, `confidenceThreshold?`, `shadow?` | 读取、更新或测试本地分诊助手；`test` 发送一条合成通知并报告延迟和裁决 |
| `manage_templates` | `action`, 模板字段 | 列表、保存或删除可重用的任务模板 |
| `manage_profiles` | `action`, `name?`, `port?` | 列表、创建、切换或删除隔离的配置文件 |
| `transfer_tasks` | `action`, `data?` | 将所有任务导出为 JSON 或将其导入回来 |
| `send_notification` | `action` (`test`/`digest`), `channel?` (`all`/`webhook`/`telegram`/`native`) | 测试通知通道或发送摘要 |
| `get_dashboard_info` | — | 仪表板端口/URL、平台、标题、活动配置文件 |
| `cleanup_history` | `retentionDays?`, `maxRecords?` | 按年龄和/或记录上限删除旧历史记录 |
| `manage_secrets` | `action`, `name?`, `value?` | 创建、列表或删除用于任务 `env` 的 AES-256-GCM 加密秘密 |
| `get_audit_log` | `action?`, `target?`, `actor?`, `since?`, `until?`, `limit?` | 变更审计日志：谁在何时通过哪个界面更改了什么 |
| `emit_event` | `eventName`, `payload?` | 启动订阅 MCP 事件的任务 |
| `pipeline_validate` | `path?`, `source?` | 验证 `opencode.pipeline.yaml` 而不更改任务 |
| `pipeline_apply` | `path?`, `source?`, `dryRun?` | 幂等地创建或更新管道任务；`dryRun` 仅报告差异 |
| `pipeline_export` | `pipeline` | 将管道任务导出回 YAML |
| `report_bug` | `description`, `taskName?`, `includeLogs?`, `includeAnalytics?`, `channel?` | 报告 agent-steward 问题，附带诊断和可选的复现上下文 |

`schedule_task` 还接受完整的 matrix 配置（`workspaceIds`, `strategy`, `failureMode`, `aggregation`, `concurrency`, `overrides`, `createAggregator`）。

MCP 服务器提供相同的 34 个工具加上 `batch_call` 传输助手。请参阅 [README.md](../README.md) 了解客户端配置和资源/提示协定。

工具描述和 JSON 架构默认保持为英文，即使界面语言为俄语、中文或土耳其语。
