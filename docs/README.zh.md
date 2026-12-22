# agent-steward

[![License: MIT](../LICENSE)](../LICENSE) [![npm](../package.json)](../package.json)

翻译：[English](../README.md) · [Русский](README.ru.md) · [中文](README.zh.md) · [Türkçe](README.tr.md)

> 本地优先的 AI agent 任务编排框架 —— 面向 coding agent 的本地监督器；当前通过 OpenCode 插件（V1 ≥ 1.18.29 与 V2）接入，同一核心也可通过 MCP、CLI 和 standalone 模式使用。**产品押注是 Hybrid Gate Router**，**2026-12-22 的范围转向是经证实的子代理委派（verified subagent delegation）**：主 agent 委派有界任务，编排器选择执行器/模型，隔离尝试由客观质量门检查，稳定失败则携带产物（diff、gate 日志、失败测试，fix-not-redo）升级到账本，进而教会路由。见 [VISION-SCOPE.md](../VISION-SCOPE.md) §11。0.1.5 仍交付较宽的遗留表面（cron/触发器、仪表盘、通知等）；分阶段裁剪见 [ROADMAP.md](../ROADMAP.md) 的 SCOPE-2…SCOPE-5。支持 Windows、macOS 和 Linux，MIT，无遥测。

## 目标产品做什么

目标循环刻意保持短小：主 agent 委派带明确契约的**有界任务**；编排器选择**执行器与模型**（本地或云端）；尝试在**隔离 worktree** 中运行并受 write-scope guard 和 durable 日志保护；**客观门**（测试、schema、diff 检查或语义检查）决定通过/失败；稳定失败**携带证据升级**（diff、gate 日志、失败测试），下一次修复而非重做；结论与完整成本进入**账本**，能力地图从中学习。OpenCode 只是执行器之一，不是产品之家。MCP 是通用主入口；CLI 和 `./core` 是同一核心的薄表面，另加薄 OpenCode 适配器。

## 范围：保留、冻结、移除

- **保留：** 委派契约与编排、DAG/矩阵与 pipeline-as-code、worktree + guard + durable 层（日志、lease、幂等、DLQ、恢复）、调用器/适配器（薄 OpenCode、Claude Code、Codex、面向 DeepSeek/GigaChat/OpenAI 兼容 API 的 generic HTTP、本地 Ollama/LM Studio）、客观门与完整性、产物升级、L1/L2/L3 路由（Router v2 仅 shadow）、预算/经济/节省账本、Local Lab 路由、proof 脚本、MCP/CLI/`./core`、增量 SQLite 迁移、EN+RU 文档、三系统 CI 与 durable chaos。
- **冻结：** Router v2 enforce/flywheel/LoRA（`dataset-export.ts`、`lora-capability.ts`、`ab-local.ts`、`agents-advanced.ts`、`calibration-apply.ts`）、docker/ssh 运行器（`runner-docker.ts`、`runner-ssh.ts`）、`cursor-cli`/`acp`/`dsh-headless` 适配器、cross-run memory；replay/inspector 仅作为可选 CLI-lite。
- **分阶段移除（SCOPE-2…SCOPE-4）：** 操作系统调度器与触发器、仪表盘/RPC 服务器/i18n/站点/列表/帖子、通知/审批/分流/配方/verified-chat/scaffold/feedback/配置档/模板、外围分析（仅保留一个轻量 CLI 报告）。工具从 **37 个工具** 缩减到 **13–15** 个。

## 当前状态（0.1.5）

**0.1.5** 仍然宽而稳定，尚未瘦身。当前包在数据库 schema `SCHEMA_VERSION=22` 上注册 **37 个工具** 和 **65 个 RPC 方法**；其遗留表面包括调度、仪表盘、通知、分析和副产品。文档诚实区分目标与已交付表面。目标文档为**英文 + 俄文**；中文和土耳其文文档已冻结，并计划仅在 SCOPE-3 移出强制 locale 门。运行时消息目录在此之前仍位于 `locales/en.json`、`locales/ru.json`、`locales/zh.json` 和 `locales/tr.json`。

## 快速开始

要求：**Node.js 22.22+** 与 OpenCode 宿主 **1.18.29+**（V1）或 V2 插件线。全局安装或加入宿主配置：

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

`automations: false` 让当前宽表面运行时暂不注册遗留自动化，便于评估委派核心。同一核心也可脱离插件使用：

```bash
agent-steward --help
agent-steward mcp        # 通用 MCP stdio 主入口（目标）
```

## 工具与文档

目标工具面为 13–15 个聚焦工具（`run_task_now`、运行查看、`dry_run`、pipeline 校验/应用、矩阵控制、workspace、路由、本地 AI、密钥与 usage）；当前 37 个工具表及逐项迁移状态见 [docs/TOOLS.md](TOOLS.md)。当前宽列表中仍有 `backup_db`、`restore_db` 和 `report_bug` 等运维组，直至 SCOPE-3/4 移除。从这里开始：

- [VISION-SCOPE.md](../VISION-SCOPE.md) —— 目标范围、保留/冻结/移除与 SCOPE-1…SCOPE-5。
- [ROADMAP-STRATEGY.md](../ROADMAP-STRATEGY.md) 与 [ROADMAP.md](../ROADMAP.md) —— 产品押注、证据基线与开放队列。
- [docs/CONCEPT.md](CONCEPT.md) —— 问题、委派循环与长期概念。
- [docs/ARCHITECTURE.md](ARCHITECTURE.md) —— 目标架构与 0.1.5 的诚实边界。
- [docs/FEATURES.md](FEATURES.md) —— 目标能力、冻结区与当前表面说明。
- [docs/TOOLS.md](TOOLS.md) · [docs/ROUTER.md](ROUTER.md) · [docs/OPEN-SPEC.md](OPEN-SPEC.md) · [docs/SAFETY.md](SAFETY.md) · [docs/LOCAL-AI.md](LOCAL-AI.md) · [docs/COMPATIBILITY.md](COMPATIBILITY.md)
- [TEST-PLAN.md](../TEST-PLAN.md) —— 当前 0.1.5 覆盖图与目标证明计划。

## 开发

```bash
npm ci
npm run build
npm test                 # 175 test suites（含 docs 门）
npm run lint
```

文档门为 `node test/unit/test-docs.mjs`；locale 键一致性为 `npm run test:i18n`。规则见 [CONTRIBUTING.md](../CONTRIBUTING.md) 与 [AGENTS.md](../AGENTS.md)，平台说明见 [CROSS_PLATFORM.md](../CROSS_PLATFORM.md)。本中文文档随 zh/tr 冻结，权威内容以英文和俄文为准。

## 许可证

MIT。无遥测。
