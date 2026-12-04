# 功能路由器 (`agent-steward/router`, 详细信息 3.19 / S-2)

Translations: [English](ROUTER.md) · [Русский](ROUTER.ru.md) · [中文](ROUTER.zh.md) · [Türkçe](ROUTER.tr.md).

本文档的英文版见 [ROUTER.md](ROUTER.md)。

这是一个公开的子模式，具有步骤路由和飞轮学习。该解决方案**不调用模型，也不打开数据库**：它是基于累积网关结果的纯函数，因此路由成本为 0 个令牌。

```js
import { createCapabilityRouter } from "agent-steward/router";

const router = createCapabilityRouter();
router.route("run_tests"); // { target: "local", reason: "static-rule", transport: "direct", ... }
router.learn({ taskType: "audit", passed: true, attempts: 1 });
router.route("audit");     // explore → local 在 3 次成功的 first-pass 结果后
const snapshot = router.snapshot();
const restored = createCapabilityRouter({}, snapshot); // 学习继续
```

## 层

| 层 | 作用 | 位置 |
| --- | --- | --- |
| 1. 静态规则 | Known task type → 传输 + 执行者，无数据，无模型 | [`src/core/router/rules.ts`](../src/core/router/rules.ts) |
| 2. 学习 | `first_pass_rate`，衰减的成功率，local/cloud/review 阈值 | [`src/core/router/capability-math.ts`](../src/core/router/capability-math.ts) |
| 3. 模型 | 将任务拆分为带类型的步骤；路由已由层 1/2 选择 | `src/core/router/planner.ts` |

静态规则默认获胜 (`reason: "static-rule"`, `source: "static"`, 字段 `transport`)。为了让学习指标能覆盖它们，构造函数传入 `{ learnedOverridesStatic: true }` — 然后在 `minRuns` 个结果后，决策来自层 2 (`source: "learned"`)。

## 指标和阈值

- `successRate = runsPassed / runsTotal` — 累积成功率。
- `firstPassRate = firstPassCount / runsTotal` — 首次成功的比例。默认 `firstPass = passed && (attempts === undefined || attempts === 1)`；显式 `firstPass: true` 仅允许用于 `passed: true`。
- `decayedSuccessRate` — 最近 `RECENT_RUNS_LIMIT = 10` 个结果的指数加权成功率，`half-life = SUCCESS_HALF_LIFE_RUNS = 8`。
- `effectiveSuccessRate = 0.7 × decayedSuccessRate + 0.3 × firstPassRate` (`DECAY_WEIGHT` / `FIRST_PASS_WEIGHT`) — 正是它与阈值比较。

| 阈值 | 默认值 | 含义 |
| --- | --- | --- |
| `LOCAL_SUCCESS_THRESHOLD` | 0.85 | 越高 — 越可靠，`local` |
| `CLOUD_FAILURE_THRESHOLD` | 0.30 | 越低 — 越不可靠，`cloud` |
| `MIN_RUNS_FOR_DECISION` | 3 | 结果少于此值 — `explore` |
| 阈值之间 | — | 不稳定，`review` |

所有常量和公式都已导出；SQLite 映射 [`src/db/capability-repo.ts`](../src/db/capability-repo.ts) 使用 **相同** 的 `capability-math` 函数，因此离线路由器和持久映射不一致。区别仅在于存储：子模式在内存中保存状态并通过快照传递，映射将数据写入 `capability_map` 表。

## API

- `createCapabilityRouter(options?, initial?)` — 创建路由器；`initial` — 快照。
- `route(taskType)` — 不改变状态的决策。
- `learn(outcome)` — 记录网关结果 (`passed`, `attempts?`, `firstPass?`) 并返回新决策。之前的记录不被改变。
- `get(taskType)` — 累积记录的副本或 `null`。
- `snapshot()` / `restore(snapshot)` — 确定性快照（键已排序），带版本和阈值检查。
- `reset()` — 清除学习统计。

快照具有 `version: 1` (`CAPABILITY_ROUTER_SNAPSHOT_VERSION`)；外部版本或阈值不匹配会被明确错误拒绝。

## capability map 中的适配器 (ST-51)

LoRA 适配器存储在同一张 `capability_map` 表中，键为 `adapter:<adapterId>`，其权重通过符号链接 `offline://adapter/<adapterId>` 寻址。eval 指标分布到映射的现有列：`runs_total = cases`，`runs_passed = round(successRate × cases)`，`first_pass_count = round(firstPassRate × cases)`，因此数据库架构不变。

```js
import {
  decideCapabilityRouteWithLora,
  recordLoraAdapterCapability,
} from "agent-steward/db";

recordLoraAdapterCapability({
  adapterId: "abc123",
  metrics: { successRate: 0.92, firstPassRate: 0.81, netEconomyUsd: 3.5, cases: 40 },
});

const route = decideCapabilityRouteWithLora("run_tests", {
  adapterId: "abc123",
  evalResult, // LoraAdapterEval 来自 core/self-analysis
});
route.base.target;        // 通常的映射决策 — 不变
route.adapter.shadow;     // 仅在 eval-lift 为正时为 true
route.adapter.trafficShare; // shadow 中始终为 0
```

`eval-lift` (`computeLoraEvalLift`) 计算相对于基准的 success rate、first-pass rate 和 net-经济增长。适配器**仅在 shadow 中**接入路由：基础目标 (`local`/`cloud`/`review`/`explore`) 保持不变，流量份额 — 0。拒绝原因在 `route.adapter.reason` 中可见：`no-adapter`、`eval-missing`、`eval-failed`、`adapter-mismatch`、`no-lift`。

从 shadow 退出到 canary 通过 `gateLoraCanary` 和 `advanceLoraRollout`：需要 shadow 流量为 0、正面决策、与 `next: "canary"` 比较以及 `canaryShare: 0.05`。任何失败的检查都不会放行 5% 流量，而 `advanceLoraRollout` 返回回滚 — 份额清零，回退基准的命令被保留。

## 验证

```bash
npm run build
npm run test:router          # 公式、飞轮、快照、静态规则
npm run test:capability-map  # 提取公式后 SQLite 映射的回归
npm run test:lora-capability  # ST-51：适配器、仅 shadow 和 canary 网关
npm run test:docs
```

子模式合同由 `test-router.mjs` 验证：包括导入图中无 `@opencode-*` 和 `src/db`、与 `capability-repo` 的公式一致性以及静态规则优先。
