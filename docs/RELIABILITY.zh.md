# 可靠性评分卡 (S-3)

Translations: [English](RELIABILITY.md) · [Русский](RELIABILITY.ru.md) · [中文](RELIABILITY.zh.md) · [Türkçe](RELIABILITY.tr.md).

本文档的英文版见 [RELIABILITY.md](RELIABILITY.md)。

这是一个公开的、可机器读取的度量，完全**基于可验证的事实**：客观网关的结果和运行历史（令牌和记录成本）。模型自己声称成功永远不会提高分数。

`agent-steward/core` 导出 `buildReliabilityScorecard()`。CLI 提供相同的度量，无需编写代码：

```bash
agent-steward scorecard reliability.json --json
agent-steward scorecard reliability.json
```

输入 JSON 是一个对象：

```json
{
  "runs": [
    { "taskName": "build", "status": "success", "startedAt": "2026-11-24T10:00:00Z", "tokens": 1000, "costUsd": 0 }
  ],
  "gates": [
    { "taskName": "build", "passed": true, "objective": true, "attempts": 1, "source": "test-build.mjs" },
    { "taskName": "review", "passed": true, "objective": true, "escalated": true },
    { "taskName": "review", "passed": true, "objective": false }
  ]
}
```

- `runs` 与储蓄账本 (`SavingsRecord`) 使用相同结构。
- `gates[].objective: true` 表示裁决由代码生成（命令、测试或源码检查）。省略它或设为 `false` 表示自我报告：它们计入 `gates.total` / `gates.subjective`，但不计入分数。
- `attempts` 是可选的；`1`（或缺失）表示第一次通过。
- `escalated` 是可选的 (ST-60.2)。它标记需要升级的客观网关 (`executor: "cloud"` 或 `routeReason` 中的 `escalated-to:`)，与 `src/core/self-analysis.ts` 匹配。它只影响 `escalationRate`，从不影响 `score`。

## 输出

| 字段 | 含义 |
|---|---|
| `kind`, `version`, `format` | `scorecard`, `1.0`, `agent-steward.reliability-scorecard` |
| `gates.objective` / `gates.subjective` | Code-verified outcomes / self-reports |
| `gates.passRate`, `gates.firstPassRate` | `passed / objective`, first-pass successes / `objective` |
| `gates.byTask` | Deterministic per-task breakdown (by objective count, then name) |
| `tokens.counted` / `tokens.saved` / `tokens.paid` | Completed runs with tokens / counterfactual tokens / paid tokens |
| `tokens.savedShare` | `saved / counted` |
| `savings` | [SAVINGS.md](SAVINGS.md) 中的完整估算 (`kind: "estimate"`) |
| `escalationRate` | Escallated objective gates / objective gates (`0` with no gates); not part of `score` |
| `verificationCostUsd` | Cost of unique gate/eval checks, taken from `savings` (dedup by input) |
| `netEconomyUsd` | `savedUsd - totalCostUsd - verificationCostUsd`, taken from `savings` (no second formula) |
| `score` | `0..100` or `null` when there are fewer than 3 objective gates |
| `confidence` | `low` / `medium` / `high` by sample size |
| `sampleSize` | Number of objective gates, savings runs and counted tokens |
| `methodologyUrl` | Link to this section, always present next to the metric |

<a id="methodology"></a>

## 方法论

```
score = round(100 × (0.7 × gatePassRate + 0.3 × savedTokenShare))
```

1. **仅客观网关计入。** `objective` 必须恰好为 `true`。没有代码验证器的网关记录为主观，不能虚增分数。
2. **首次通过会报告，而非隐藏。** 重试后的成功仍算作 `passed`，但会降低 `firstPassRate`；两个数字都会公布。
3. **令牌是估算。** `tokens.saved` 来自 `savings.ts` 中的反事实：有令牌但无记录成本的运行按参考云端费率定价。这不是会计核算——缓存、订阅和折扣不可见。`savings` 部分始终为 `kind: "estimate"` 并链接到 `docs/SAVINGS.md#methodology`。
4. **无样本，无分数。** 少于 `MIN_OBJECTIVE_GATES_FOR_SCORE` (3) 个客观网关时，`score` 为 `null`，`confidence` 为 `low`。通过一两个自我报告网关不是可靠性的证据。
5. **确定性和纯净。** 函数不读取数据库、时钟、操作系统或网络，不突变输入，并产生适合 diff 和 CI 产物的稳定 JSON。
6. **经济保持在一处 (ST-60.2)。** `verificationCostUsd` 和 `netEconomyUsd` 从 `computeSavings()` 复制；评分卡从不重新推导净公式。在选项中传递 `verificationChecks`、`verificationCostPerCheckUsd` 和 `verificationCacheMaxEntries`，以便像 [SAVINGS.md](SAVINGS.md) 一样精确定价唯一检查。
7. **升级报告，不计分 (ST-60.2)。** `escalationRate` 是标记 `escalated` 的客观网关占比；它与分数一起公布，但不改变分数。

该公式由 `test-scorecard.mjs` 在固定数据上验证，包括空输入、样本量阈值和 CLI 契约。

## 为什么这不是模型自我评分

LLM 总是可以说 "tests passed"。评分卡忽略这句话。它需要来自验证器 (`objective: true`) 的网关结果和运行级令牌事实。开放管道规范 ([OPEN-SPEC.md](OPEN-SPEC.md)) 描述了拥有网关的 *意图*；此评分卡报告实际发生的事情。
