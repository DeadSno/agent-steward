# 常见问题

翻译：[English](FAQ.md) · [Русский](FAQ.ru.md) · [中文](FAQ.zh.md) · [Türkçe](FAQ.tr.md)

> 本译文随 zh/tr 冻结（2026-12-22）；权威内容为英文和俄文。以下为与 0.1.5 现状及范围转向对齐的简明摘要。

## 什么是 agent-steward？

本地优先的经证实的子代理委派与编排框架，建立在 Hybrid Gate Router 之上。主 agent 交出有界任务，steward 路由隔离尝试，客观门判定，结果教会能力地图。

## 什么是经证实的子代理委派？

主 agent 委派有界任务；编排器选择执行器与模型；尝试在带 write-scope guard 与 durable 日志的隔离 worktree 中运行；客观 Quality Gate 决定；稳定失败携带产物（有界 diff、gate 日志、失败测试）升级，使下一次修复而非重做；同一门重新校验；结论与完整成本进入账本。

## 它是调度器、仪表盘或通知服务吗？

不是。这些是 0.1.5 遗留外围：OS 调度器、触发器、浏览器仪表盘、HTTP RPC、通知、审批和分析将在 SCOPE-2…SCOPE-4 移除。目标核心是 MCP 优先的委派，配薄 CLI、`./core` 与薄 OpenCode 适配器。

## 门与升级如何工作？

门是客观且 fail-closed 的：测试、schema 检查、diff 检查或语义检查。门文件与策略快照做完整性校验；可疑通过变为 `partial` 并隔离。只有稳定失败才升级，升级携带证据，让下一个执行器先修复产物再重新过门。

## 可以不用 OpenCode 吗？

可以。OpenCode 是保留的执行器之一，也是 0.1.5 的当前入口，而不是产品之家。同一核心可通过 MCP stdio（目标主入口）、CLI、`./core` 与 standalone 使用，并保留 Claude Code、Codex、generic HTTP 与本地 Ollama/LM Studio 等适配器。

## 默认自动化（automations by default）如何处理？

0.1.5 安装插件时，宽 surface 运行时默认启用遗留自动化；评估委派核心时可在宿主配置中设置 `"automations": false` 阻止注册。目标移除定时触发，让显式委派成为正常路径；目标没有可选的调度器模型，遗留调度器在 SCOPE-3/4 移除。

## 成本、密钥与语言呢？

成本记在单一账本：令牌、金额与验证成本；缺失 usage 保持未知而非零，节省是带方法学的估算。密钥只通过引用传递，不复制到日志或产物。目标文档为英文和俄文；中文与土耳其文冻结，并在 SCOPE-3 退出的强制 locale 门。

## 0.1.5 当前状态如何？

0.1.5 在 `SCHEMA_VERSION=22` 上注册 **37 个工具** 和 **65 个 RPC 方法**，仍交付广泛遗留表面（包括 `backup_db`、`restore_db`、`report_bug`、仪表盘、通知与调度器）。目标是 **13–15 个工具**；在对应 SCOPE 阶段落地前，不会把任何东西描述为已移除。
