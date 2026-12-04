# 权限

Translations: [English](PERMISSIONS.md) · [Русский](PERMISSIONS.ru.md) · [中文](PERMISSIONS.zh.md) · [Türkçe](PERMISSIONS.tr.md).

计划的 agent 运行使用 `opencode run --auto` 执行，因此其工具策略必须明确。本页描述默认值、按任务的覆盖如何与默认值交互，以及策略范围之外的内容。

## 基线策略

全局 `permissions.defaultPolicy` 设置（GUI → Settings 或 `manage_settings`）为每个计划的 agent 运行选择基线：

| 策略 | 默认允许 | 默认禁止 |
|---|---|---|
| `hybrid`（默认） | read, edit, glob, grep, subagent, skill, webfetch, websearch | shell, question |
| `secure` | read, glob, grep, skill | edit, shell, question, webfetch, websearch, subagent |
| `legacy` | 全部十种操作 | — |

## 按任务覆盖

`deniedTools` 始终优先。非空的 `allowedTools` 是非只读操作的允许列表：read、glob、grep 和 skill 会自动添加（PL-133），因此要禁止它们必须在 `deniedTools` 中显式列出。它也可以显式重新启用被策略禁止的操作（例如 `shell`）。`legacyShell: true` 仅在 `hybrid` 下为从旧版本迁移的任务重新启用 `shell`。

## 范围

上表管理的是**计划的 agent 运行**。插件自身的工具（`schedule_task`、`run_task_now` 等）不受 `defaultPolicy` 覆盖——`qualityGate`、`beforeScript` 和 `afterScript` 作为 shell 命令在包装器中运行，无论策略如何。因此无 shell 的设置必须通过 OpenCode 工具权限限制插件工具本身，而不仅仅是策略。

被阻止的操作会作为 `tool.blocked` 写入审计日志，带有 `reason: "default-policy"` 和 `hint`，并且每次运行都会记录当前活动的策略。

## 推荐模式

将 `git commit`/`push`、构建和测试放在 agent 之外，放在 `qualityGate` 或 `afterScript` 中（包装器用 `bash -c` 运行它们），让 agent 只保留 `read`/`edit`。这样大多数任务根本不需要 `shell`。

关于审批、最小权限和写入范围诊断，请参阅 [SAFETY.md](SAFETY.md)；关于完整的执行策略目录，请参阅 [FEATURES.md](FEATURES.md)。
