# 本地助手（分类）

Translations: [English](LOCAL-AI.md) · [Русский](LOCAL-AI.ru.md) · [中文](LOCAL-AI.zh.md) · [Türkçe](LOCAL-AI.tr.md).

本地助手是一个可选的、完全离线的运行结果分类器。
运行结束后，调度器可以请求本地模型对结果进行分类（质量、超时、权限、网络、未知），
并将结论写入分类审计。它是**可选启用**的：当没有可用模型时，调度器
照常工作，通知也永远不会被阻塞。

分类本身并不是调度器的功能——它只影响通知。它
永远不会改变运行状态、重试、质量门禁、DAG 依赖关系或历史记录。

## 工作原理

```
run finished ──► triage chain ──► notify / skip / log-only (shadow)
                    │
                    ├─ llm   — local model classifies the failure
                    └─ rules - built-in patterns (timeout, permission, network, quality, cost, task)
```

- `off` — 不进行分类；发送所有通知（默认）。
- `rules` — 仅使用内置规则。不调用模型，不发起网络请求。
- `llm` — 仅使用已配置的本地模型。
- `auto` — 先使用模型，再使用规则引擎（推荐）。

规则语义：如果省略 `rules`（`undefined`），则内置规则集处于启用状态。显式空数组（`rules: []`）完全禁用规则引擎。非空自定义数组会替换内置规则集，而不是在其基础上扩展。

### 内置规则

内置规则集根据文本、状态、成本和任务名称对错误进行分类。所有内置规则都只用于通知：它们永远不会抑制通知。

| Rule | Match | Severity |
| --- | --- | --- |
| `error-timeout` | 错误文本中的超时/期限 | high |
| `error-permission` | 权限被拒、访问被拒、forbidden | high |
| `error-network` | 连接被拒/重置、DNS、网络错误 | high |
| `error-quality` | Quality Gate、测试失败、构建失败、lint | high |
| `cost-high` | `costUsd >= 1` | high |
| `task-important` | 任务名称包含 deploy、release、publish、production、backup、restore 或 migration | high |
| `status-error` | 状态为 `error` | high |
| `status-partial` | 状态为 `partial` | medium |
| `status-success` | 状态为 `success` | low |

自定义数组会替换内置规则集。例如，此配置会抑制嘈杂的夜间运行，并将成本达到或超过 $5 的运行标记为 high：

```json
"notifications": {
  "triage": {
    "mode": "rules",
    "rules": [
      { "id": "skip-nightly", "field": "task", "operator": "contains", "value": "nightly", "action": "skip", "priority": 50 },
      { "id": "expensive", "field": "cost", "operator": "gte", "value": 5, "severity": "high", "priority": 90 }
    ]
  }
}
```

结果会针对固定的 JSON schema 进行校验。无效的 JSON、无法访问的端点、超时或置信度低都会回退到规则引擎（fail-open）。当 `fallback: "notify"` 时，调度器会跳过规则步骤并直接发送通知。旧的名称 `"skip"` 仍然被接受，并会被规范化为 `"notify"`。

该模型仅对 run 进行**分类**：有效的判定本身绝不会抑制通知。只有匹配到 `action: "skip"` 的规则才能抑制投递。这是有意为之：不确定的小模型不能掩盖真实故障。

## 交付延迟（异步分诊）

在 `llm` 和 `auto` 模式下，分诊（triage）异步执行。`record-history` 会立即发送通知，并启动一个分离的 worker 来执行模型调用；该 worker 以 `async: true` 将判定结果写入 `audit_log`。配置的 `timeoutMs` 适用于该后台请求，而非投递本身：一个耗时 40 秒的冷启动模型不会延迟 webhook、链式触发或任务锁。

只有 `rules` 模式会同步执行分诊，因为规则是唯一能够抑制通知的内容。在 `llm`/`auto` 模式下，模型及其规则回退仅作为建议：通知其实已经发送，因此审计中的 `action: "skip"` 表示“本应被跳过”，而非“已被抑制”。如果规则确实需要抑制投递，请使用 `rules` 模式。当选择模型模式时，GUI 会显示此警告。

在影子模式下，worker 会记录 `shadow: true` 和 `suppressed: false`，因此影子报告仍然是分诊决策的安全预览。

## 需求

- 本地运行 [Ollama](https://ollama.com/)，或任何兼容 OpenAI 的服务器（以 `/v1` 结尾的 `baseUrl` 即切换为 OpenAI 协议）。
- 一个已拉取的模型，例如 `qwen3:4b`。
- 模型下载完成后无需联网。

```bash
ollama serve
ollama pull qwen3:4b
```

## 配置

分级设置位于 `notifications.triage`，可通过 GUI 侧边面板（"本地助手"）或 `manage_local_ai` agent 工具进行编辑。

面板在 **Test connection** 旁边显示持久的连接状态：灰色表示"未检查"，琥珀色表示"检查中"，绿色表示"已连接"，红色表示"无连接"并附带 provider 错误信息。测试会发送一条合成的分类请求（不会保存），并报告模型、协议和延迟。当 `mode`、`baseUrl` 或 `model` 发生变化时状态会重置，因此过期的绿色状态不会掩盖新的端点。红色状态永远不会阻止通知：`llm`/`auto` 分级是异步的，并且采用 fail-open 策略。

| 设置 | 取值 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `mode` | `off` / `rules` / `llm` / `auto` | `off` | 分级策略。 |
| `baseUrl` | URL | `http://127.0.0.1:11434` | Ollama 或 OpenAI 兼容端点。 |
| `model` | string | `""` | 模型 ID，例如 `qwen3:4b`。 |
| `timeoutMs` | 1000..120000 | `60000` | `llm`/`auto` 下后台请求超时；不会延迟投递。 |
| `fallback` | `rules` / `notify` | `rules` | 模型失败或不确定时的行为。 |
| `confidenceThreshold` | 0..1 | `0.6` | 最低模型置信度；低于该值时应用 fallback。 |
| `shadow.enabled` | boolean | `true` | 记录决策但不抑制通知。 |
| `shadow.days` | 1..365 | `14` | 影子观察期长度。 |
| `shadow.startedAt` | ISO string / null | `null` | 影子观察期开始时间；`null` 表示重启该观察期。 |

`fallback: "skip"` 被接受为 `notify` 的遗留别名，并在加载时归一化，因此旧设置无需修改即可继续工作。

## 消息摘要

`notifications.summary` 将通知转换为至多三行简短内容，用于 Telegram 和 OS 通知。使用同一个 Ollama/OpenAI 兼容 provider，但请求独立于分级，并拥有自己的超时设置。

| 设置 | 取值 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `summary.enabled` | boolean | `false` | 使用模型摘要而非模板消息。 |
| `summary.maxLines` | 1..3 | `3` | 最大行数。 |
| `summary.maxCharsPerLine` | 20..500 | `120` | 每行的硬性截断长度。 |
| `summary.timeoutMs` | 1000..120000 | `8000` | 摘要请求超时。 |

模型必须以严格的 JSON `{"lines": ["...", "..."]}` 作答。任何失败——没有 provider、HTTP 错误、超时、无效 JSON 或 schema——都会回退到确定性截断：状态和任务名称，然后是错误文本，最后是运行时、token 和成本。摘要永远不会阻塞或丢弃通知：投递最多等待 `timeoutMs`。

## 通过 agent 管理分级

`manage_local_ai` 工具包含三个操作。

读取当前状态：

```json
{ "action": "get" }
```

更新一个或多个字段（与当前设置合并）：

```json
{
  "action": "update",
  "mode": "auto",
  "baseUrl": "http://127.0.0.1:11434",
  "model": "qwen3:4b",
  "timeoutMs": 60000,
  "fallback": "rules",
  "confidenceThreshold": 0.6,
  "shadow": { "enabled": true, "days": 14 }
}
```

针对已配置的模型（或一个未保存的候选补丁）发送一条分类请求：

```json
{ "action": "test", "model": "qwen3:4b", "timeoutMs": 60000 }
```

`get` 和 `update` 返回一个摘要：`mode`、`baseUrl`、`model`、`timeoutMs`、
`fallback`、`confidenceThreshold`、`rules`（活跃规则数量或 `null`）、
`shadow`、`llmReady`、`shadowActive` 和 `protocol`（`ollama` 或 `openai`）。

## 按内存选择模型

分类器是一个小型、结构化的任务：4B 模型通常就足够了。下面的基准测试会根据当前机器打印一个 tier。

| RAM | Tier | Recommended model | Notes |
| --- | --- | --- | --- |
| < 8 GB | rules-only | `qwen3:0.6b` | 优先使用 `mode: "rules"`；微型模型可能太慢。 |
| 8–15 GB | light | `qwen3:1.7b` | 速度快，准确率较低。 |
| 15–30 GB | balanced | `qwen3:4b` | 推荐默认值。 |
| > 30 GB | max | `qwen3:8b` | 准确率更高，但延迟更大。 |

## 对机器进行基准测试

`scripts/bench-local.mjs` 测量已配置模型的延迟、schema 有效性和吞吐量（tokens/s）。它复用调度器使用的同一套 triage prompt 和 JSON schema。

```bash
npm run bench:local -- --model qwen3:4b --runs 3
npm run bench:local -- --model qwen3:4b --runs 5 --out bench.json
```

Options: `--base-url`, `--model`, `--runs` (1..50), `--timeout` (1000..600000),
`--out`, `--help`.

报告是一个带版本号的 JSON 信封（`schemaVersion: "1"`），适合用于众包结果：

```json
{
  "schemaVersion": "1",
  "generatedAt": "2026-11-15T12:00:00.000Z",
  "available": true,
  "machine": { "platform": "win32", "arch": "x64", "cpu": "…", "cpuCount": 16, "ramGb": 15.9, "nodeVersion": "v24.21.0" },
  "tier": { "id": "balanced", "recommendedModel": "qwen3:4b", "reason": "…" },
  "model": "qwen3:4b",
  "runs": 3,
  "metrics": {
    "schemaValid": 3,
    "schemaValidRate": 1,
    "jsonValid": 3,
    "jsonValidRate": 1,
    "avgLatencyMs": 23785,
    "p95LatencyMs": 26904,
    "avgTokPerSec": 28.7,
    "p95TokPerSec": 28.98
  },
  "results": []
}
```

退出码：当至少 70% 的响应符合 schema 时返回 `0`，否则返回 `1`；当端点或模型不可用时返回 `2`（JSON 报告仍会写入，其中 `available: false`）。

## 稳定性基准（ST-95.1，2026-12-09）

**ID：** W2D-ST95-20261209。**来源：** 实时 `scheduler.db` → `gate_outcomes`，查询时间 2026-12-09T13:30Z；各次运行 ID 见 `reports/waves/WAVE-2d-report.md`。

**模型与窗口：** `ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`，Windows x64 / Node v26.4.0 / 本地 Ollama；实验窗口 2026-12-09T06:47:10.751Z…13:18:55.479Z（UTC）。表中所有数字均来自该窗口；不混入 2026-12-08 审计快照或其他时期的数据。

**方法：** 分母为带显式 `firstPass` 的 gate 行（53/53 新行）；`pass` = `verdict='pass'`；`first_pass` = pass 且 `firstPass=1`、尝试次数为 1。测量脚本关闭了升级与降级，因此每次运行只产生一个客观 gate。token 与 `cost_usd` 来自同一条 ledger 记录（B-1）。

| 任务类别 | Gate 数 | Pass | first_pass_rate | token 数 |
|---|---:|---:|---:|---:|
| triage | 18 | 4 | 22.2% | 82,800 |
| read_only | 17 | 13 | 76.5% | 120,583 |
| patch | 18 | 18 | 100% | 91,880 |
| **合计** | **53** | **35** | **66.0%** | **295,263** |

每项数字：`gate_outcomes` 于上述窗口，读取时间 2026-12-09T13:30Z。实际 `cost_usd` 为 `$0.00`（本地推理）；反事实估算 `tokens/1000 × $0.01` = `$2.95`，依据 [SAVINGS.md](SAVINGS.md#methodology)，**不是**已入账的美元节省。README 中历史 ~397 个 gate 属于另一窗口，此处不作比较。

**限制：** 各类别按不重叠的子区间顺序执行（triage 06:47–06:55Z、read_only 06:57–13:07Z、patch 13:07–13:18Z）。表格仅描述一台机器上的一次会话，不是受控的类别对比；没有跨模型或跨周期结论。下方 A/B 表是 13:19–13:25Z 的独立 gate 延迟检查，不计入上述比率。

## 影子模式

影子模式是评估分诊的安全方式。决策会被写入持久化审计日志（`audit_log`，动作为 `triage.decision`），但不会抑制任何通知。在 `llm`/`auto` 模式下，判定会在投递后异步到达；在 `rules` 模式下，判定在投递前计算完成。切换到 `mode: "auto"` 之前请先检查影子报告：它会显示本应被跳过的通知数量，以及其中是否包含误报。

审计日志在重启后依然保留，并运行在短命的 `record-history` 进程中，这与旧的内存计数器不同。使用 `get_audit_log`（`action: "triage.decision"`）读取单个决策；报告也可以通过 `rpc.get_shadow_report` 获取（包含最近 50 条决策）。报告覆盖配置的影子窗口 `[startedAt, startedAt + days]`；重置只会删除影子行，普通决策历史保持不变。

初始设置使用 `mode: "auto"`、`shadow.enabled: true` 和 `shadow.days: 14`。该时段结束后，先审阅影子报告，然后再关闭影子模式。

## 故障排查

| 症状 | 原因 | 修复 |
| --- | --- | --- |
| `connection refused` / `fetch failed` | Ollama 未运行 | `ollama serve` |
| `model not found` | 模型未拉取 | `ollama pull <model>`，然后检查 `ollama list` |
| 请求超时 | 模型对机器过大或上下文过长 | 降低模型档位，提高 `timeoutMs`，限制上下文长度（见下文） |
| `manage_local_ai` 的 `get` 返回 `llmReady: false` | 端点或模型不可用 | 检查 `baseUrl` 和 `model` |
| 首次响应非常慢 | 模型冷启动 | 运行一次以预热模型；基准测试展示的是稳态数值 |
| 模型返回无效 JSON | 模型过小或提示词漂移 | 使用更大的模型或 `mode: "rules"` |

### OLLAMA_CONTEXT_LENGTH

Ollama 默认分配较大的上下文窗口，这会消耗 RAM 并拖慢 CPU 推理。对于分诊场景，较短的上下文已经足够。在启动服务器之前于环境中设置该变量：

```bash
# Windows (PowerShell)
$env:OLLAMA_CONTEXT_LENGTH = "2048"
ollama serve
```

```bash
# Linux / macOS
OLLAMA_CONTEXT_LENGTH=2048 ollama serve
```

修改变量后请重启 Ollama。如果模型仍然不合适，请选择更小的档位，或使用 `mode: "rules"`。

## 限制

- 分级仅影响通知，绝不会改写运行结果。
- 模型在本地运行；提示词和日志不会发送给第三方。
- 缺少模型绝不会阻塞调度：规则或直接投递会接管。
- 分类器有意采用保守策略。存在疑问时，它会投递通知（fail-open）。
- 基准测试仅测量单台机器；结果不构成对其他硬件的保证。
