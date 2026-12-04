# 基于 gate-passed 食谱的脚手架（详情 3.19 / S-6）

Translations: [English](SCAFFOLD.md) · [Русский](SCAFFOLD.ru.md) · [中文](SCAFFOLD.zh.md) · [Türkçe](SCAFFOLD.tr.md).

本文档的英文版本位于 [SCAFFOLD.md](SCAFFOLD.md)。

一条命令即可从已通过客观质量门控的食谱中创建最小项目。食谱来自 [RECIPES.md](RECIPES.md) 库；在写入前会通过 `verifyRecipe()` 再次检查，因此“为了示例而示例”的内容不会进入全新的检出。

<a id="methodology"></a>

## 使用方法

```sh
agent-steward scaffold open-spec --out ./my-project
agent-steward scaffold capability-router --out ./my-project --json
agent-steward scaffold reliability-scorecard --out ./my-project --force
```

`agent-steward/core` 的公共 API：

```js
import { scaffoldFromRecipe, scaffoldFromRecipeId } from "agent-steward/core";
const result = scaffoldFromRecipeId("open-spec", "./my-project");
```

CLI 退出码：`0` — 项目已创建，`1` — 食谱未找到/未通过检查或文件已存在，`2` — 参数无效（缺少 `--out`）。

## 创建的文件

| 文件 | 内容 |
|---|---|
| `opencode.pipeline.yaml` | 食谱的 Pipeline YAML，未作更改 |
| `README.md` | 食谱说明、质量门控证据表、检查命令、方法论 |
| `verify-gates.mjs` | 通过 `child_process` 独立运行质量门控命令（无数据库和插件） |

`includeGateScript: false` 将禁用 `verify-gates.mjs` 的创建。

## 安全规则

- 写入前，食谱必须通过 `verifyRecipe()`：所有声明的质量门控都有 `objective/passed` 证据，命令与 `qualityGate` 一致，日期正确，且没有证据的 pipeline 步骤会被拒绝。
- 现有文件不会被覆盖。需要显式选项 `overwrite: true` 或标志 `--force` — 这样脚手架就不会破坏用户的修改。
- 目标路径会递归创建；结果包含绝对路径和已写入文件的排序列表。
- 生成的文件中不包含当前时间：相同的食谱会产生字节级相同的结果（通过确定性测试验证）。

## 诚实的局限性

质量门控证据是发布食谱时客观运行的快照，而不是对当前机器可用性的保证。`verify-gates.mjs` 会重新运行命令，但如果没有安装依赖，运行可能会失败：这是缺少环境，而非对食谱的反驳。脚手架不会复制实际的运行结果，也不会假装质量门控已重新检查。
