# “Saved $” 计数器

Translations: [English](SAVINGS.md) · [Русский](SAVINGS.ru.md) · [中文](SAVINGS.zh.md) · [Türkçe](SAVINGS.tr.md).

仪表板和 `get_analytics` 显示一个 **“Saved”** KPI。它是一项**估算**，
而非会计事实：金额被标注为估算，并链接到本页面。

## 方法论

反事实结果基于持久账本（SQLite 中的 `runs` + `gate_outcomes`）构建；运行历史（`history`）仅用于运行计数和任务名称。

**B-2 — 持久来源（2026-12-09，实时 `agent-steward` 数据库；AUDIT-1.5 快照 2026-12-08）。** 保留策略（`DEFAULT_RETENTION_DAYS = 30`、`DEFAULT_MAX_RECORDS = 5000`，`src/core/retention.ts`）只清理 `history`。2026-12-09 实时数据库为 `history=17`、`runs=559`、`gate_outcomes=402`，因此仅按历史计算并不完整。ANALYTICS、每周汇总和本地模型仪表板卡片中的 `saved$`、`spent$`、`netEconomyUsd` 均来自与 `gate_outcomes`（`tokens`、`cost_usd`、`model_version`、`route_reason`）连接的 `runs`。一次运行对应一条估算记录；其所有门控的 token 与成本相加；`route_reason` 匹配 `/escalat/i` 的门控被排除。旧的无 token/成本记录**不会被编造** —— 它们不参与计算。三个消费者的窗口相同；`sources.ledgerConsistency` 报告该窗口的 `history / runs / gate_outcomes` 计数。

```
ledgerSavingsRecords(runs, gateOutcomes, { days }) → SavingsRecord[]
buildLedgerConsistency({ runs, gateOutcomes, history, days }) → report
```

1. 采用分析窗口内的记录，但不包括未完成的记录（`status = "running"`）。
2. 当一次运行**已消耗 token**（`tokens > 0`）且**没有记录成本**（`costUsd` 为空或 `0`）时，该运行计入估算。通常这是本地模型（Ollama）或已付费的订阅：token 已被消耗，但未产生费用。
3. 对每次此类运行计算假设的云成本：

   ```
   saved = tokens / 1000 × referenceCostPer1kTokensUsd
   ```

4. 总计会在窗口内的每次运行中求和，并按任务拆分（按节省金额排序的前 10 项）。
5. 目标 gate/eval 检查是真实成本。每次检查都以 `gate + prompt + inputs` 的稳定 SHA-256 哈希作为键；相同输入只计费一次，不同输入分别计费。缓存是有界的（256 条记录，按最旧优先淘汰），因此内存不会无限增长。默认估算为每个唯一检查 **$0.002**（`VERIFICATION_COST_PER_CHECK_USD`）。

   ```
   netEconomyUsd = savedUsd - totalCostUsd - verificationCostUsd
   ```

旧的计数器报告的是 `savedUsd - totalCostUsd`，由于忽略了验证开销，因而高估了收益。`netEconomyUsd` 才是诚实的数值：输入完全相同的重复检查不会被重复计费，因此缓存是改善结果，而不是掩盖成本。

默认参考价格为 **每 1k tokens 0.01 美元**（来自中端云服务商的输入与输出混合价格），该常量位于 `src/core/savings.ts` 中的 `CLOUD_REFERENCE_COST_PER_1K_TOKENS_USD`。带有已记录成本的运行不会计入收益：这些运行已经付费，没有可比较的部分。

## 估算未涵盖的内容

- prompt caching、折扣和批量定价；
- 输入 token 与输出 token 价格之间的差异；
- 不含 token 的运行（例如纯 shell 运行）：可能完全没有收益；
- 因记录错误而非因为成本为零而缺少成本记录的运行——这类记录会虚增估算值。

验证成本 **已**计入（第 5 步），包括重复检查的缓存；只有每次检查的单价是估算值。`self_analysis` 中的 `honestEconomy` 与 `report.savings` 使用相同的 `netEconomyUsd` 公式。

因此，计数器回答的是“在参考价格下，这些运行在云端会花费多少”，而不是“有多少钱回到了账户”。

## What-If 模型与价格

仪表盘中的“如果每次运行都使用模型 X”区块不再依赖固定的模型列表。模型列表和价格都来自 OpenCode 本身：

1. **可用模型** — `opencode models`，即本机上确切配置的模型（服务商、密钥、本地 Ollama 模型）。已出现在运行历史中的模型排在最前；其后每个不同的价格档位各有一个模型（最便宜、中间、最贵），总计最多五条。
2. **价格** — OpenCode 缓存在 `<cache>/opencode/models.json` 中的 models.dev 目录（`cost.input` / `cost.output`，每 1M tokens 的美元价格）。运行历史不会将 token 拆分为输入和输出，因此估算使用两个价格的平均值。

价格查找顺序：`OPENCODE_SCHEDULER_MODEL_PRICES`（JSON）→ OpenCode 目录 → 内置表格 → 每 1M tokens 3 美元。本地服务商（Ollama、LM Studio）和 `*-free` 模型价格为零。

| 变量 | 含义 |
| --- | --- |
| `OPENCODE_SCHEDULER_WHAT_IF_MODELS` | 显式 JSON 列表，取代选择 |
| `OPENCODE_SCHEDULER_MODEL_PRICES` | 显式价格，例如 `{"openai/gpt-4o": 2.5}` |
| `OPENCODE_SCHEDULER_MODELS_CACHE` | 指向另一个 `models.json` 的路径 |
| `OPENCODE_SCHEDULER_MODEL_SOURCE=static` | 永不调用 OpenCode，仅使用内置值 |

如果 OpenCode 不可达，该区块会回退到内置的模型列表和价格，仪表盘仍可正常工作。

## API

`get_analytics` 返回 `report.savings`：

| 字段 | 值 |
| --- | --- |
| `kind` | 始终为 `estimate` |
| `savedUsd` | 估算收益，美元 |
| `runs` | 反事实中的运行次数 |
| `tokens` | 这些运行中的 token 数 |
| `actualCostUsd` | 这些运行已记录的成本（通常为 0） |
| `totalCostUsd` | 窗口内所有运行的已记录成本 |
| `verificationCostUsd` | 窗口内唯一 gate/eval 检查的成本 |
| `verificationCache` | `{ checks, unique, hits, misses, evicted, costUsd, receipts, costPerCheckUsd, maxEntries }` |
| `netEconomyUsd` | `savedUsd - totalCostUsd - verificationCostUsd` |

### 可审计的收据（DEEP-1）

每次检查都会生成一条 `VerificationReceipt` 存入 `verificationCache.receipts`：`index`（提交顺序）、`key`（规范 gate/prompt/inputs 的 SHA-256）、`decision`（`hit`、`miss` 或 `evicted`）、`costUsd`（命中时为 0）以及淘汰时的 `evictedKey`。`verificationCache` 和 `netEconomyUsd` 均可通过这些收据由 `recomputeSavingsFromReceipts()` 复现；`test-budget.mjs` 在固定夹具上断言 `recompute(receipts) === report.savings`，并验证篡改收据会破坏该不变量。
| `referenceCostPer1kTokensUsd` | 参考价格 |
| `methodologyUrl` | 指向本页的链接 |
| `byTask` | 明细 `{ taskName, runs, tokens, savedUsd }` |

方法论已在 `test-savings.mjs`（包括验证缓存和净收益回归测试）和 `test-budget.mjs`（ANALYTICS 暴露面及 MCP/RPC 接线）中通过固定数据验证。
