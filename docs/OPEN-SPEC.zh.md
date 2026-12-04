# 开放流水线规范（S-1）

Translations: [English](OPEN-SPEC.md) · [Русский](OPEN-SPEC.ru.md) · [中文](OPEN-SPEC.zh.md) · [Türkçe](OPEN-SPEC.tr.md).

`opencode.pipeline.yaml` 是编写格式。**开放规范**是该文件的厂商中立投影：
对 DAG、客观门禁和预算的描述，无需了解调度器内部即可阅读。

```bash
agent-steward pipeline describe opencode.pipeline.yaml --json
```

同样的投影也可以编程访问：

```ts
import { parsePipelineYaml } from "agent-steward/core"; // 或从 dist/core/pipeline-io.js
import { toOpenPipelineSpec } from "agent-steward/core";

const parsed = parsePipelineYaml(source);
if (parsed.ok && parsed.spec) {
  const spec = toOpenPipelineSpec(parsed.spec);
}
```

## 结构

```json
{
  "format": "agent-steward.open-pipeline",
  "version": "1.0",
  "source": { "format": "opencode.pipeline.yaml", "version": 1 },
  "dag": {
    "nodes": [
      {
        "id": "build",
        "taskName": "nightly build",
        "trigger": "cron",
        "needs": [],
        "gates": ["node test-docs.mjs"],
        "budget": { "timeoutSeconds": 300, "retries": 1, "priority": 5, "model": null },
        "tools": { "allowed": ["read", "shell"], "denied": [] }
      }
    ],
    "edges": [{ "from": "build", "to": "test" }]
  },
  "gates": [{ "stepId": "build", "kind": "qualityGate", "command": "node test-docs.mjs" }],
  "budgets": {
    "steps": 3,
    "maxTimeoutSeconds": 300,
    "totalTimeoutSeconds": 660,
    "maxRetries": 1,
    "gates": 2
  },
  "methodologyUrl": "..."
}
```

投影规则：

- `nodes` 和 `edges` 仅来自 `id`/`needs`。未知的 `needs` 目标会从
  `edges` 中丢弃（YAML 验证器已将其报告为错误）。
- `budget` 先解析步骤值，然后解析 `defaults`。如果两级都未定义，
  `timeoutSeconds` 和 `priority` 保持 `null`；`retries` 默认为 0。
- `gates` 为每个具有非空 `qualityGate` 的步骤包含一个条目。没有门禁的流水线
  具有 `gates: []` 和 `budgets.gates: 0`——不会默默声称进行了客观验证。
- `budgets.totalTimeoutSeconds` 汇总解析后的每步超时；它是预算
  描述，不是运行会保持在其范围内的保证。
- 输出是确定性的（YAML 步骤顺序），适合 PR 中的 diff。

<a id="methodology"></a>

## 方法论

开放规范描述意图。它不是质量门禁，也不声称
任何门禁已通过。实际门禁结果、首次通过率和 token 节省
由可靠性评分卡（S-3）单独报告——其自身方法论见
[RELIABILITY.md](RELIABILITY.md#methodology)。
