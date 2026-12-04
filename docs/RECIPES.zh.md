# 通过门禁的配方（S-4）

Translations: [English](RECIPES.md) · [Русский](RECIPES.ru.md) · [中文](RECIPES.zh.md) · [Türkçe](RECIPES.tr.md).

配方不是「因为示例好看」才存在的代码片段。它是流水线 YAML **加上其门禁确实通过的客观证据**。库中只包含经受住 `verifyRecipe()` 的配方：有效的 YAML、某个步骤上声明的 `qualityGate`，以及带有日期和提交的对应 `objective: true` / `passed: true` 记录。

`agent-steward/core` 导出 `listRecipes()`、`getRecipe()`、`verifyRecipe()`、
`verifyRecipeById()` 和 `verifyAllRecipes()`。CLI 提供对同一个库的访问：

```bash
agent-steward recipes list --json
agent-steward recipes list --task-type routing --json
agent-steward recipes verify --json
agent-steward recipes verify open-spec
```

只有在每个声明的门禁都有证据覆盖时，`recipes verify` 才以 0 退出。未知 id、被篡改的门禁或未覆盖的 `qualityGate` 返回 1，错误的 CLI 参数返回 2。

## 库格式

| 字段 | 含义 |
|---|---|
| `kind`, `version`, `format` | `recipe-library`, `1.0`, `agent-steward.gate-passed-recipes` |
| `recipeCount` / `recipes` | 条目数量及条目本身（按 `id` 排序） |
| `recipes[].id`, `title`, `taskType`, `description`, `tags` | 稳定的标识与用途 |
| `recipes[].yaml` | 完整的 `opencode.pipeline.yaml` 文档（由 `parsePipelineYaml` 校验） |
| `recipes[].gates[]` | 每个客观门禁一条记录：`stepId`、`command`、`evidence` |
| `gates[].evidence` | `command`、`passed: true`、`objective: true`、`source`、`recordedAt`、可选的 `commit` |
| `methodologyUrl` | 指向本节的链接，始终与验证结果放在一起 |

## 包含的配方

| id | 任务类型 | 客观门禁 | 证据提交 |
|---|---|---|---|
| `open-spec` | `pipeline-spec` | `node test-open-spec.mjs` | `9db0d75` (S-1) |
| `capability-router` | `routing` | `node test-router.mjs` | `bb9f567` (S-2) |
| `reliability-scorecard` | `metrics` | `node test-scorecard.mjs` | `16e5606` (S-3) |

夜间运行的 `opencode.pipeline.yaml` 示例被有意**排除**在库外：它的 `npm test` 门禁目前因无关的 profile 基线而失败（B-3.1），称其为通过门禁会不诚实。

<a id="methodology"></a>

## 方法

1. **证据先于文字。** 配方只有在门禁通过被记录下来后才会被收录。验证器要求 `passed === true` 和 `objective === true`；模型说「成功了」不算证据。
2. **命令同一性。** `gates[].command` 必须同时等于 YAML 中的 `steps[].qualityGate` 和 `evidence.command`。空白字符会被规范化，语义不会靠猜测。
3. **没有孤立门禁。** YAML 中出现的每个 `qualityGate` 都必须有对应的证据条目。新增门禁却没有证明会使 `verifyRecipe()` 失败。
4. **纯粹且确定。** `verifyRecipe()` 使用共享解析器解析 YAML，除参数外不读取数据库和磁盘，不运行命令，不修改输入，并输出适合 CI 产物的稳定 JSON。
5. **快照，而非实时声明。** 内嵌证据记录的是 24.11.2026 在已知提交上通过的门禁。验证器证明的是*配方与其证据一致*；它不会重新运行命令。在目标项目中信任它之前，请在那里重新运行门禁。`docs/RELIABILITY.md` 报告真实运行中实际发生的情况。

新增配方需带上来自已合并改动的真实门禁结果，并在 `test-recipes.mjs` 中添加同时覆盖正常路径和被篡改副本的测试。`test-docs.mjs` 会让测试套件计数与模块列表保持同步。

## 智能配方 / 自配置流水线（ST-47）

选择与生成是纯操作且需显式启用。不会向调度器、数据库或操作系统写入任何内容：`generateSmartRecipePipeline()` 的结果是由 `planPipelineApply()` 返回的 `PipelineApplyPlan`，因此调用方在决定应用之前，就能确切看到哪些任务**将会**被创建/更新。

- `recipeSelectionCriteria(history)` 仅从带有明确首次尝试信号的运行中推导 `first_pass_rate`（`firstPass`，或 `success` 加上 `attempts`/`retries`）。没有此类数据时，该字段为 `null`（而非零），并由诚实的原因说明回退逻辑。它接受普通数组或 `RunMemory`。
- `smartRecipeConfig(history)` 调整 `RecipeConfig`：首次通过率高（`>= 0.9`，样本 `>= 3`）选择 `fast`，低（`< 0.5`）选择 `thorough`。所选策略驱动 `defaults` 中的超时、重试和优先级。
- `selectSmartRecipe(history, { taskType })` 只考虑通过门禁的配方，并按 id 打破平局，因此结果确定。未知任务类型返回 `ok: false` 及原因，而不是静默地捏造配方。
- `buildPipelineFromRecipe(recipe, config)` 用新的默认值重新序列化配方 YAML，并**保持每个 `qualityGate` 不变**，因此已记录的门禁证据仍然适用。生成的 YAML 在返回前会经过 `parsePipelineYaml()` 往返校验。
- `generateSmartRecipePipeline()` 串联选择 → 构建 → dry_run，并为每个阶段返回 `reasons`。它从不调用 `executePipelineApply()`。

由 `test-recipes.mjs` 验证（60 项检查）：YAML 有效性、门禁/命令同一性、证据字段、不可变性、确定性输出、篡改用例、CLI 契约、首次通过选择和幂等的 dry-run 重放。
