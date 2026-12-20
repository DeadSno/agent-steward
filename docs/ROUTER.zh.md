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

### 静态规则（层 1）

`STATIC_ROUTE_RULES` 是包含七种已知任务类型的冻结表。
`routeStaticStep()` 会归一化输入（`Run Tests`、`run-tests`、` RUN_TESTS ` →
`run_tests`），因此计划可以以自由形式出现。未知类型返回 `undefined` 并交给层 2 —
路由器从不猜测。

| 任务类型 | 传输方式 | 执行器 | 原因 |
| --- | --- | --- | --- |
| `read_file` | direct | local | 读取文件，无需模型 |
| `write_file` | direct | local | 写入文件，无需模型 |
| `run_tests` | direct | local | 测试作为本地进程运行 |
| `mission` | direct | local | 临时任务通过本地包装器执行，不在 OS 中注册 |
| `apply_diff` | direct | local | 补丁在本地应用，无外部调用 |
| `github_create_pr` | mcp | local | 外部 GitHub 经 MCP，执行器为本地 |
| `jira_update_task` | mcp | cloud | Jira 仅经 MCP 和云端执行器 |

同一张表也镜像在 `docs/ARCHITECTURE.md` → “第一层 — 静态规则”。
规则模块不导入数据库、模型或传输层，因此热路径在物理上不可能消耗 token。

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

## 混合 Pareto 快照（HYB-0.2，2026-12-12）

由 HYB-0.1 基线契约（`scripts/hybrid-bench.mjs`）基于插件包装器的实际尝试生成的快照；每个百分比均标注分母。

| 手臂 | 任务（分母） | 接受 | First-pass | 完整成本（已接受均值） | p50 | p95 | 尝试 |
|------|--------------|------|------------|----------|-----|-----|------|
| always-local（`ollama/mimo-v2.6:9b`） | 尝试 2/6 | 0/2（0%） | 0/2（0%） | —（0 已知 / 0 未知） | — | — | 2（2 infra） |
| always-cloud（`opencode/muse-ember-1.1-free`） | 6 | 3/6（50%） | 2/6（33%） | —（0 已知 / 3 未知） | 114.6 秒 | 399.7 秒 | 9（5 infra、1 tool-invalid） |
| router（派生：local → cloud） | 2 组配对 | 1/2（50%） | 0/2（0%） | —（0 已知 / 1 未知） | 971.8 秒 | 971.8 秒 | 5（3 infra、1 tool-invalid） |

相对 always-cloud 的保持率：构建器给出的 router 值为 33.3%（分母为云端接受的 3 个任务；router 仅对 2 个有本地尝试的任务派生，成对覆盖视图为 1/1，n=1）。完整成本节省为 null（全部未知）。

Kill-gate 评估：标准 1（保持率 ≥95% 且完整成本节省 ≥30%）未证明——节省为 null；标准 2（某类别 local first-pass ≥60% 且完整成本有赢）未证明——local first-pass 为 0/2。**结论：门槛未通过 → 混合模式收缩/暂停；无类别被证明可本地优先，默认路由不变；HYB-4.1/HYB-4.2 在重新运行通过门槛前禁止。** 尝试明细与方法学见 `docs/ROUTER.md` 与 `docs/hybrid-0.2-snapshot.md`（构件：`docs/hybrid-0.2-attempts.jsonl`、`docs/hybrid-0.2-snapshot.json`）。

### 付费重复测量（HYB-0.2，2026-12-20）——现行公开证据

2026-12-20 在 8 任务语料上完成三次完整的付费重复测量：云端臂 `deepseek/deepseek-flash`（DeepSeek V4.1 Flash 1214，2026-12-20 报告价 input $0.15/M、output $0.6/M、cache read $0.003/M），本地臂 `ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`，超时 600 秒。逐次结果：always-local 5/8、7/8、5/8；always-cloud 每次 8/8；router 每次 8/8（first-pass 7/8、6/8、5/8）。Pooled（每臂 24 个 task-run）：always-local 17/24，always-cloud 24/24（平均完整成本 $0.017473），router 24/24（first-pass 18/24，平均 $0.006533）；相对 always-cloud 的保持率 100%（24/24），完整成本节省 pooled 62.6%（逐次 76.5% / 65.6% / 46.6%）。Kill-gate 按既定规则**每次均通过**（最差的 46.6% 仍高于 30% 门槛）；三次实验云端总花费 $0.576136，未知成本/ token 均为 0。重要保留：所有本地失败均为 600 秒 infra 超时（质量门失败 0 次），router 的 p95 到接受时间（696.3 秒 pooled）主要来自超时本地腿的双倍墙钟成本；且 gate-pass ≠ 语义正确性——read-only/summary 任务的门根本不读 `BENCH-NOTE.md`，语义检查仍待完成（见 ROADMAP）。构件：`docs/hybrid-0.2-repeat-2026-12-20{,-r2,-r3}.json` 与对应 JSONL。上面 2026-12-12 的快照保留为基线历史。

## Usage/成本归一化 (HYB-0.3, 2026-12-12)

每个调用器结果现在都带一条归一化 usage 记录 (`NormalizedUsage`, `src/core/hybrid-usage.ts`, 由 `BaseInvoker` 附加为 `InvocationResult.usage`): `tokensIn`/`tokensOut`/`tokensTotal` (未报告的一侧为 `null`, 绝不虚构零值), `latencyMs`, `costUsd` (USD 或 `null`, 绝不静默 `$0`), `costSource` (`reported` | `estimated` | `unknown`), `priceAsOf` (仅 `estimated`).

规则: `unknown` 不计入 HYB-3.2 节省, 以显式 unknown 占比显示 (`costUnknownShare`); `estimated` 仅允许来自带日期的价格表 (`ReferencePriceBook`, 每条必须有 `priceAsOf` + `source`)——默认价格表在 HYB-3.5 填充提供者注册表之前为空; 零/空 usage 归一化为 `null`/`unknown`.

Harness usage 矩阵 (`HARNESS_USAGE_MATRIX`, 8 行):

| Harness | Usage 信号 | 成本信号 |
|---|---|---|
| `claude-code` | 结构化 JSON usage | reported |
| `codex` | JSONL `turn.completed` | 无 → unknown |
| `gemini` | JSON stats | 无 → unknown |
| `opencode` | 文本正则回退 | 无 → unknown |
| `cursor-cli` | 无 | unknown |
| `dsh-headless` | 无 | unknown |
| `acp` | 无 | unknown |
| `generic-http` | 待 HYB-3.5 | 待 HYB-3.5 |

注: 调用器之外的历史/分析写入方仍可能为未报告 usage 记录静默 `$0` (离线目录价估算)——见 ROADMAP R5 的 QA-HYB-8. HYB-3.2 应消费上方归一化调用器契约. 完整英文/俄文文本见 [ROUTER.md](ROUTER.md).

## 特征快照 (HYB-1.1 shadow, 2026-12-12)

Router v2 第 2b 层先以纯 shadow 记录器启动: 每次学习结果后, 路由器可选地发出路由时刻的特征快照. 决策不变——`route()` 保持纯函数, 有无 sink 结果一致; `learn()` 在决策后记录, sink 错误被吞没. 20 个字段全部可为 null (未知即 `null`, 绝不猜 `0`): `taskType`、`repoHash` (仓库标识 sha256)、`languages` (按扩展名)、`toolPresetClass`、`budgeterContextTokens`、`gatePresent`、`gateType`、`sensitivity`、`localOnly`、`deadlineMs`、`modelResident`、`freeVramMb`、`probeTtftMs`、`probeTokPerSec`、`harnessId`、`providerId`、`modelId`、`egressAllowed`、`routedToCloud`、`providerCacheMark`; 附带结果 `gatePassed`/`firstPass`/`accepted`/`attempts`/`durationMs`/`escalationReason`. 无 `featureSink` 即 no-op; 不迁移数据库 (持久化归 sink, 如 bench 的 JSONL); 旧行缺字段容忍读取, 未知 `schemaVersion` 拒绝; `hybridFeatureCompleteness()` 可量化覆盖率. bench 每条 attempt 记录 `features` 与 `stdoutTail`/`stderrTail` (QA-HYB-3), 不可测字段保持 `null`. 完整英文/俄文文本见 [ROUTER.md](ROUTER.md).

## Router v2 shadow 预测器 (HYB-1.2, 2026-12-12)

纯函数、无模型 (`src/core/hybrid-router-v2.ts`): 基于 HYB-1.1 特征预测 `P(local first-pass)` 与期望全成本, 在 shadow 中与 L2 `task_type` 基线校准; 报告未显示胜出前禁止 enforce (HYB-1.3 还需 HYB-3.1 策略与 HYB-0.2 kill 门在复跑中通过). 类别 лок样本 ≥3 时平滑率 `(k+1)/(n+2)` 才适用, 调整: gate 有 +0.05/无 −0.05、模型未 resident −0.15、probe <5 tok/s −0.10、≥20 +0.05, clamp [0.01,0.99]; 期望全成本 = 本地均值 + (1−p)·云均值, 任一均值未知即 `null` (绝非 $0, HYB-0.3). 评估为 leave-one-out Brier (按类 + ISO 周行), 裁决 `win`/`no-win`/`insufficient-data`. 真实数据 (HYB-0.2 快照): 数据不足——本地样本 2 个 (read-only n=1、triage n=1), 无适用类; 诚实收窄: 候选类 read-only/patch/triage, 待真实 shadow 数据积累. 工件: `docs/hybrid-1.2-shadow-report.{md,json}`. 完整英文/俄文文本见 [ROUTER.md](ROUTER.md).

## 升级包 v2 (HYB-2.1, 2026-12-12)

`buildHybridEscalationBundle()` (`src/core/hybrid-bundle.ts`, 包版本 1) 为失败的 durable 尝试组装交接包；它复用 v1 的 `escalation-context.ts` 辅助函数且不改动 v1（生产切换属于 HYB-2.2）。顺序为 stable-prefix-first：头部（任务/步骤/目标、gate 命令与退出码、包版本）、SCOPE、原始约束、禁止掩码（`gateFiles` 由 gate 命令路径导出，另有 `writeScope` 边界与去重后的 `forbiddenPaths`）、最近 5 次尝试摘要，然后才是易变部分：升级原因、stdout/stderr 尾部、失败测试名、`git diff --stat` 与有界 `git diff`；稳定头部另以 `stablePrefixText` 暴露以利缓存复用。每节预算带显式截断标记，全局字节预算带 v1 风格后缀——预算极紧时先裁易变尾部，稳定头部保留。全文先脱敏（保留 `${secret:NAME}` 引用）；结构化 `audit` 保存已校验的升级原因（未知值归一为 `unknown`）、任务/步骤/目标、gate、版本、节列表、掩码、截断标志与生成时间。完整英文/俄文文本见 [ROUTER.md](ROUTER.md)。

## Fix-not-redo 升级（HYB-2.2，2026-12-12）

执行循环现在在唯一的生产调用点（`src/core/execution.ts` 的 `executeStepWithEscalation`）构建 v2 升级包，替代 v1 打包器。下一（云）层通过现有 recompiled-context 路径在提示中收到该包，并被指示修复本地尝试的现有工件（diff 与 gate 日志都在包内），而不是从零重解任务（稳定前缀中的 `Fix-not-redo` 约束）。步骤先前尝试跨升级累积；`WriteScopePolicy` 的根（`allowedRoot`+`extraRoots`）与 gate 文件成为包内掩码；升级原因由 HYB-0.1 分类器分类并写入包与审计（`bundleVersion`/`escalationReason`/`masks`/`fixNotRedo`）。同一 gate 在云层后复检（e2e 断言 gate 调用=2）。cloud-after-local 与 cloud-from-scratch 的指标通过 HYB-0.1 bench 的 `router` 手臂分别度量。验证：`test/integration/test-escalation-context.mjs`（15 项）。

## 跨 harness bundle 兼容性（HYB-2.4，2026-12-12）

`buildHybridBundleForHarness(bundle, harnessId)` 针对具体执行器渲染 v2 bundle；`bundleVersion: 1` 与 stable-prefix 顺序在所有适配器中相同（详见英文版表格）。模式：`opencode`=full，`claude-code`/`codex`/`gemini`/`cursor-cli`=headless-prompt，`dsh-headless`/`acp`=session，`generic-http`=degrade-to-prompt（HYB-3.5 待定，仅快照）。无工具调用的 plain-HTTP 提供方收到完整 bundle + `PATCH-BEGIN`/`PATCH-END` 指令，由 steward 应用 diff 并重跑同一 gate；降级从不静默：audit 带 `degradeToPrompt` 标记，未知 harness 直接报错。快照：`docs/hybrid-2.4-generic-http-bundle.md`。

## 用户混合策略（HYB-3.1，2026-12-12）

`src/core/hybrid-policy.ts`：架构（`HYBRID_POLICY_JSON_SCHEMA`）、严格校验器 `validateHybridPolicy` 与纯决策函数 `evaluateHybridPolicy`。决策基于预期总成本与保留约束，而非单一成功率。字段：`retentionTarget`（默认 0.95）、`maxFullCostPerAcceptedUsd`、`localOnlyClasses`（完全禁止云端 egress）、`sensitiveClasses`（仅 allowlist 提供商）、`costTier`（economy/balanced/quality）、`exploreShare`（按 tier：0.02/0.05/0.1）、`providerAllowlist`、`egressAllowlist`（精确或 `*.` 后缀）、`approvalBeforeCloudEscalation`、`referencePriceOverrides`（带日期，复用 HYB-0.3 价格簿）。无效组合被拒绝：local-only 与 sensitive 重叠、sensitive 无 provider allowlist、egress 非空但 provider 为空、价格 override 无日期、未知键。成本未知 + 设了上限 → `ceilingUnverifiable: true`（未知 ≠ $0）。架构与 RPC 镜像 `HybridPolicySchema` 由测试强制一致；CLI：`node scripts/hybrid-bench.mjs policy --input <policy.json>`。GUI 未在此任务变更（模式已就绪）。路由执行（enforce）属于 HYB-1.3，仍受 HYB-1.2/HYB-0.2 门禁约束。详见 [ROUTER.md](./ROUTER.md)。

## Pareto 周报（HYB-3.2，2026-12-12）

`src/core/hybrid-weekly.ts` 基于 HYB-0.1 bench 尝试记录（`HybridAttemptRecord[]`）生成周度 Pareto 报告，按 `recordedAt` 的 ISO 周（UTC）分组；时间戳无效的记录只计入整体切片并累加 `totals.invalidRecordedAt`。每周切片复用 `buildHybridBenchReport`：各臂接受数/总数（带分母）、相对 always-cloud 反事实的配对保留率、总成本节省、到接受工件的 p50/p95、first-pass 率、升级原因分布与按类行。总成本包含 double-pay（router 臂本地失败后云端接受 = 两次尝试费用，HYB-0.1 结果构建器在接受点停止计数）；未知成本不进入平均且保持可见，无已知成本时节省为 `null`、绝非 $0。方法学注记原文置于数字旁：「Контрфактическая оценка ≠ бухгалтерская цифра」（反事实评估 ≠ 会计数字）。CLI：`node scripts/hybrid-bench.mjs weekly --input <attempts.jsonl> [--out <weekly.json>]`。真实数据快照：`docs/hybrid-3.2-weekly-report.{md,json}`（源自 HYB-0.2 数据集：1 周 2026-W50，always-cloud 3/6，节省为 `null`）。详见 [ROUTER.md](./ROUTER.md)。

## 通用提供商注册表与 generic HTTP（HYB-3.5，2026-12-12）

`src/core/hybrid-providers.ts`：注册表（预设 deepseek：openai+anthropic 双模式、gigachat）、严格配置校验（https 强制、metadata/link-local/私有主机拦截、loopback 仅测试显式允许、URL 凭据拒绝、密钥仅 `${secret:NAME}` 引用、全部 fetch 使用 `redirect: 'error'`）、两种兼容模式的请求构建器（输出不含任何密钥）、能力探测 `probeHybridProvider`（模型列表来自响应；`contextTokens`/tools/streaming/structured 诚实为 `null`；`usageReturned` 仅在显式 completion ping 时判定；`isHybridProviderProbeFresh` 默认 TTL 7 天）。`src/invokers/generic-http-invoker.ts` 的 `GenericHttpInvoker`：`providerId` 是独立维度，故意不加入 `HARNESS_VALUES`/`resolveInvoker`（执行回路接线属于 HYB-3.6）；首次请求前先以 `evaluateHybridPolicy` 检查 egress（拒绝/local-only → exit 2 且零请求；`approvalRequired` → 拒绝）；密钥仅经注入的 resolver 按引用名解析，错误中脱敏为 `***`；usage 经 HYB-0.3 `normalizeParsedUsage` 与提供商的带日期价格簿归一化（未知成本保持 `null`，绝非 $0）。预设故意 `referencePrices: []`——不从博客或记忆硬编码价格；带日期条目（`priceAsOf`+`source`）可由提供商添加，`isSecondaryPriceEntry` 标记未经验证的二手来源。两预设 live-smoke 诚实标记 pending-auth（本机无密钥）。CLI：`node scripts/hybrid-bench.mjs providers [--input <provider.json>]`。验收证据：`test/unit/test-hybrid.mjs` fake `node:http` 环回服务器测试（70 项：双模式 invoke+usage 归一化、带日期簿 estimated、probe/新鲜度、egress 拒绝时 hit 计数不变、echo-secret 500 脱敏）。详见 [ROUTER.md](./ROUTER.md)。

HYB-1.3 gated enforce（2026-12-12，2026-12-20 更新）：`decideHybridRouterV2Enforce` 按硬政策→gate（shadow win + kill-gate）→预测器适用性→retention rollback→canary slot（exploreShare）→期望全成本分层决策；当前门记录为 insufficient-data + killGatePassed=true（HYB-0.2 kill-gate 已于 2026-12-20 在付费重复测量中通过，HYB-1.5 已在 78 次付费尝试上重跑 shadow：同 8 个任务的重复样本上为 win（24/24 适用，Brier 0.2588 vs 基线 0.2658），但 enforce 仍需不同任务上的 win（HYB-1.6），故门记录仍为 insufficient-data），enforce 仍关闭、canaryShare 0，生产 router.ts 不变。详见 [ROUTER.md](./ROUTER.md)。

## Router v2 校准与阈值 sweep（HYB-1.4，2026-12-12）

`evaluateHybridRouterV2Calibration`（`src/core/hybrid-router-v2.ts`）在 shadow 样本上评估 HYB-1.2 预测器并 sweep 决策阈值：10 个校准 bin（预测均值/观测率，null 显示为 —、绝不伪装成 0）、整体及按类/按周的 Brier 与 ECE（带分母）。预测为样本内值（类别统计包含样本本身；leave-one-out 见 HYB-1.2 shadow 报告）。阈值网格 [0.3…0.8] 以 always-cloud 接受任务为反事实：retention proxy、期望总成本（未知成本任务排除并计数、绝非 $0）、相对 always-cloud 的节省；推荐阈值在 retention ≥ `retentionTarget`（默认 0.95）约束下最大化节省。Explore 网格 [0, 0.02, 0.05, 0.1, 0.2] 为信息性混合。相邻 ISO 周（各 ≥2 样本）的 taskClass/language/repoHash 分布用 TVD 比较，>0.3 标记。推荐对象恒为 `applied:false, requiresPolicy:true`（置信度按适用样本 <6 insufficient-data / <20 low / 其余 ok；不足时推荐强制 null）；方法学注记：「Контрфактическая оценка ≠ бухгалтерская цифра」。CLI：`node scripts/hybrid-bench.mjs calibrate --input <attempts.jsonl> [--out <calibration.json>]`。快照：`docs/hybrid-1.4-calibration-report.{md,json}`（HYB-0.2 数据：2 样本、0 适用 → insufficient-data）。详见 [ROUTER.md](./ROUTER.md)。

## 逐步 hybrid 预设（HYB-2.3，2026-12-12）

`resolveHybridStepPreset`（`src/core/hybrid-presets.ts`）在任务/步骤标志 `hybrid: true`（路由标志，不同于同名的工具权限策略）下按步解析预设，gate 恒为 `objective`：planner/explore（read_file 及 explore/planner 别名）→ `planner-explore-local-readonly`（local、read-only）；edit（write_file/apply_diff/mission/run_tests）→ `edit-local-patch`（local、diff-first/schema-first）；review（review/github_create_pr/jira_update_task）→ `review-policy` 按 HYB-3.1 策略；其余 → `policy-fallback` 按策略。`hybridDegradationEnabled` 让降级阶梯仅在 hybrid 模式默认开启（hybrid 且 escalation 启用），非 hybrid 沿用原显式 opt-in；`hybrid` 非 true 时解析器返回 null，执行路径逐字节不变。标志来源：`TaskDefinition.hybrid`（持久化于整体定义）与 `MissionSpec.hybrid`（转发为 `metadata.hybrid`）。dry_run 预览：定义带 `hybrid: true` 时 `DryRunTaskItem` 增带 `plannedRoute`（preset/target/toolsMode/gate/degradationDefaultOn/taskClass），RPC schema 无 `additionalProperties:false` 故不改 rpc.ts。run-panel 路径本次未接线（调用方直接设 `metadata.hybrid`）。测试：`node test/unit/test-hybrid.mjs`（87/87）。详见 [ROUTER.md](./ROUTER.md)。

## Local Lab doctor（HYB-3.3，2026-12-12）

`runLocalModelDoctor`（`src/core/local-model-probe.ts`）是基于 ST-129.14 probe 的 onboarding 第一屏（对每个候选模型复用 probe，不重复实现）：`agent-steward local-model doctor [--json] [--load] [--tools-smoke]` 报告可达性、VRAM 预算 тиер与逐模型行 {numCtx vs required、GPU%、CPU-spill、ttft（首 token 毫秒）、tok/s（来自 eval_count/eval_duration）、可选 tool-call smoke}。Тиер由 `recommendedTierForVramDoctor` 按 local-vram 策略字节得出（`AGENT_STEWARD_VRAM_BYTES`，默认 8 GiB）：small ≥8 GiB、medium ≥16 GiB、large ≥24 GiB；仅当 probe 本身显示 ok/not_loaded 且无 spill 时才视为确认，外部 benchmark 不算。建议 `num_ctx` = 实测首请求 token + 文档化余量 `LOCAL_MODEL_DOCTOR_CTX_MARGIN_TOKENS`=4096（向上取整到 1024），以 Modelfile 文本呈现；doctor 不创建也不应用任何东西（写 Modelfile 仍只有 `setup --create`）。缺失候选进 `pullList`。退出码：0 任一 ok / 1 可达但无 ok / 2 Ollama 不可达。物理运行（默认 8 GiB、无 `--load`）：small 未确认（qwen3-light ctx_too_small、mimo medium 且未加载），exit 1。测试：`node test/unit/test-local-model-probe.mjs`（21 项，含 fake Ollama）。详见 [ROUTER.md](./ROUTER.md)。

## 提供商 failover 链与 cooldown 账本（HYB-3.6，2026-12-12）

`src/core/hybrid-failover.ts`：`resolveHybridFailoverChain` 按 HYB-3.1 策略解析有序链（注册表预设顺序 [deepseek, gigachat] + 已知 custom，按 `providerAllowlist` 过滤；allowlist 清洗时被排序，故链序为注册表序）。仅传输错误推进链（`classifyHybridTransportFailure`：402/429/5xx、timeout（timedOut/124）、网络错误（exit 1 + ECONN*/ETIMEDOUT 等标记））；每次切换经 `onSwitch` 上报审计（仿 ST-143.4）；gate-`fail` 不进链（调用方关心的裁决，infra ≠ stable-fail）；本地拒绝（exit 2：egress/approval/secret/model）立即停链。全链传输失败 → `infraFail: true`（基础设施失败，非任务失败）。Cooldown：连续 3 次传输错误（`DEFAULT_HYBRID_FAILOVER_THRESHOLD`）后跳过至 `cooldownUntil`（默认 5 分钟 `DEFAULT_HYBRID_FAILOVER_COOLDOWN_MS`，均可由调用方参数覆盖）；状态存 SQLite `provider_cooldown_ledger`（schema to:19，`SCHEMA_VERSION=22`；`src/db/cooldown-ledger.ts`），matrix 克隆共享同一账本、不重复锤打死端点；到期半开试探一次，成功清零、再错从当前时刻重装。时间经 `now` 注入，测试确定性。入口：`invokeWithHybridFailover` 与 `createHybridFailoverExecutor`（仿 ST-143.4 的 StepExecutor 包装，仅传输错误推进）。测试：`node test/unit/test-hybrid.mjs`（93/93）。详见 [ROUTER.md](./ROUTER.md)。

## Harness 能力矩阵与一致性探针（HYB-3.7，2026-12-12）

`src/core/harness-matrix.ts` 从调用方注册表（`HARNESS_VALUES`/`resolveInvoker`）构建能力矩阵：二进制与无头参数取自 `buildCommand({env:{}})`，usage/cost 取自 `HARNESS_USAGE_MATRIX`（HYB-0.3 单一来源）。`node scripts/harness-matrix.mjs` 一条命令再生 `docs/harness-matrix.json` 与 `docs/COMPATIBILITY.md` 中的日期表；`--check` 在注册表漂移时失败。探针运行 `--version` 并解析版本；本机实测（2026-12-12）：opencode 2.2.3、claude-code 2.1.337、gemini 0.73.0 为 `compatible`，codex/dsh-headless/acp/cursor-cli 不在 PATH 中并诚实标记 `missing`。dsh 额外校验 headless shape 并固定在 0.1.x：其他版本或 shape 丢失为 `known-incompatible`，绝不静默误解析。

## 公开 Pareto 展示（HYB-5.1，2026-12-20 更新）

`scripts/hybrid-pareto-showcase.mjs` 从 2026-12-20 的三次付费 HYB-0.2 重复测量（`docs/hybrid-0.2-repeat-2026-12-20{,-r2,-r3}.json`，最新 `generatedAt` 2026-12-20T14:37:27.062Z）按 task-run 汇总派生公开工件 `reports/hybrid-pareto-0.2.json`（8 任务语料 × 3 次重复 = 每臂 24 个 task-run），不重跑 bench。kill-gate 结论按既定规则**计算**得出（保留率 ≥ 95% 且全成本节约 ≥ 30%，或某类任务本地 first-pass ≥ 60% 且全成本获胜）：pooled 计算为 **PASSED**（保持率 24/24 = 100%，节约 62.6%，逐次 46.6–76.5%；未知成本永不显示为 $0——这些重复测量中未知计数为 0）。此前基于 2026-12-12 快照的展示（保持率 33.3%/分母 3、节约 `null`、NOT passed）已被付费重复测量取代为公开证据，快照构件本身不变。证据页（`scripts/build-site.mjs`，ST-122.2）的 `evidence-hybrid-pareto` 章节展示带日期的 pooled 数字与逐次表格（相对 always-cloud 的保留率、节约或 `null` 及原因、按类 first-pass、方法论）；发布帖文本（docs/POSTS.md，§3.5/ST-72.3）承载相同日期数字而非承诺，ST-77.1 的 30 天复测（约 2027-01-09）现包含在另一天测得的新 Pareto 快照。发布本身仍为 §3.5 手动尾项。

## 通用与 RU 证据配方（HYB-5.2，2026-12-12）

在 HYB-5.1 Pareto 展示之上，`docs/RECIPES.md` 新增四条非 OpenCode 混合路径的
gate-passed 配方（`src/core/recipes.ts`，配方库 9 → 13）：DeepSeek direct
generic-http、GigaChat generic-http、俄语场景（gate 检查 RU 文本/本地化）、
`dsh` conformance 场景（pinned 0.1.x + shape 检查，不兼容时诚实地
`known-incompatible`）。只有真实通过的本地腿被记录（`passed: true`）；
DeepSeek/GigaChat 云腿为 pending-auth（dev 机器无密钥，2026-12-12），
`dsh` live 运行 pending（二进制缺失，见 `docs/harness-matrix.json`）。
注册表无 dated reference prices（`referencePrices: []`），配方不作价格主张。

## 验证

```bash
npm run build
npm run test:router          # 公式、飞轮、快照、静态规则
npm run test:capability-map  # 提取公式后 SQLite 映射的回归
npm run test:lora-capability  # ST-51：适配器、仅 shadow 和 canary 网关
npm run test:docs
```

子模式合同由 `test-router.mjs` 验证：包括导入图中无 `@opencode-*` 和 `src/db`、与 `capability-repo` 的公式一致性以及静态规则优先。
