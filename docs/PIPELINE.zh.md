# 流水线即代码

Translations: [English](PIPELINE.md) · [Русский](PIPELINE.ru.md) · [中文](PIPELINE.zh.md) · [Türkçe](PIPELINE.tr.md).

`opencode.pipeline.yaml` 以单个可审查的文件形式描述整个工作流 —— 触发器、DAG 依赖、默认值和矩阵扇出。调度器对其进行验证，将每个步骤转换为任务，并幂等地应用。

- [文件格式](#文件格式)
- [步骤与依赖](#步骤与依赖)
- [产物新鲜度校验](#产物新鲜度校验)
- [触发器](#触发器)
- [默认值](#默认值)
- [矩阵扇出](#矩阵扇出)
- [验证、描述、应用、导出](#验证-描述-应用-导出)
- [应用语义](#应用语义)
- [代理工具](#代理工具)
- [验证规则](#验证规则)
- [限制](#限制)

可直接运行的示例位于 [`opencode.pipeline.yaml`](../opencode.pipeline.yaml)。

本文档的英文版本在 [PIPELINE.md](PIPELINE.md)。

## 文件格式

```yaml
version: 1
name: nightly-release
description: Lint, test and build the repository every night.

defaults:
  timeoutSeconds: 1800
  retryCount: 1
  retryDelay: 120

steps:
  - id: lint
    schedule: "0 2 * * *"
    prompt: Run the linter and fix what it reports.
    qualityGate: npm run lint

  - id: test
    needs: [lint]
    trigger: dag
    prompt: Run the tests and fix failures.
    qualityGate: npm test
```

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `version` | 是 | 格式版本。必须为 `1`。 |
| `name` | 是 | 流水线名称，1–120 个字符：字母、数字、空格、`.`、`_`、`-`。 |
| `description` | 否 | 面向人类的自由格式文本。 |
| `defaults` | 否 | 由每个步骤继承的值（参见 [默认值](#默认值)）。 |
| `steps` | 是 | 1–200 个步骤。 |

每个步骤都会变成一个调度器任务。除非步骤设置了 `name`，否则任务命名为 `<流水线> <步骤 ID>` —— 例如 `nightly-release test`。名称必须通过普通任务名称规则（字母、数字、空格、`.`、`_`、`-`），因此请保持流水线名称和步骤 ID 合理短。

## 步骤与依赖

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `id` | string | 稳定的步骤标识符，1–64 个字符。在流水线内唯一，不区分大小写。 |
| `name` | string | 任务名称覆盖。默认：`<流水线> <id>`。 |
| `prompt` | string | 代理提示词。必填且非空。 |
| `needs` | string[] | 必须先成功完成的步骤 ID。变为 `dependsOn`。 |
| `schedule` | string | 用于 `trigger: cron` 的 cron 表达式。 |
| `trigger` | enum | `cron`（默认）、`once`、`dag`、`file`、`git`、`mcp-event`。 |
| `runAt` | string | 用于 `trigger: once` 的 ISO-8601 开始时间。 |
| `qualityGate` | string | 决定运行是否成功的命令。 |
| `artifacts` | object[] | 可选的产物期望，在 gate 之后校验（参见 [产物新鲜度校验](#产物新鲜度校验)）。 |
| `beforeScript` / `afterScript` | string | 代理运行前后的钩子。 |
| `model` | string | `提供商/模型`（可选 `提供商/模型#变体`）。 |
| `priority` | integer | 0–10，数值越高优先级越高。 |
| `timeoutSeconds` | integer | 硬超时，至少为 1。 |
| `retryCount` / `retryDelay` | integer | 重试次数（≥ 0）及其间延迟。 |
| `workingDirectory` | string | 步骤的运行目录。 |
| `workspaceId` | string | 在 workspace 内运行。不能与 `matrix` 组合使用。 |
| `allowedTools` / `deniedTools` | string[] | 每个步骤的工具策略。非空的 `allowedTools` 是允许列表。 |
| `matrix` | object | 将步骤扇出到各个 workspace（参见 [矩阵扇出](#矩阵扇出)）。 |
| `timezone` | string | IANA 时区，例如 `Europe/Moscow`。 |
| `notBefore` / `notAfter` | string | 启动窗口，格式为 `HH:MM`；`notAfter` 可以更早（跨越午夜）。 |
| `activeDays` | integer[] | 允许的星期几，`0` = 星期日。 |
| `windowPolicy` | enum | 窗口外的 `skip`、`postpone`（默认）或 `run`。 |

依赖是声明式的：列在 `needs` 中的步骤仅在每个依赖的最新运行成功后才会启动。循环、未知 ID 和自引用在创建任何内容前都会被拒绝。

没有自己的触发器的步骤使用 `trigger: dag`：

```yaml
steps:
  - id: lint
    schedule: "0 2 * * *"
    prompt: Lint the repository.

  - id: test
    needs: [lint]
    trigger: dag
    prompt: Run the tests.
```

`dag` 步骤仅作为依赖任务存储（`triggerType: "file"`，空日程），就像矩阵父任务一样：由 DAG 引擎启动，而非操作系统调度器。它们必须有非空的 `needs`；否则永远不会运行。

### 产物新鲜度校验

只检查 `test -f report.md` 的 gate 可能让昨天的文件通过。声明 `artifacts` 后，包装器会在用户 gate **之后**验证报告属于本次运行：

```yaml
steps:
  - id: report
    schedule: "0 8 * * *"
    prompt: 写入 reports/daily.json，包含 runId、period 和结果；runId 取自 AGENT_STEWARD_RUN_ID。
    qualityGate: test -f reports/daily.json
    artifacts:
      - path: reports/daily.json
        format: json
        stampField: runId
        periodField: period
```

包装器向代理和 gate 都导出 `AGENT_STEWARD_RUN_ID` 与 `AGENT_STEWARD_RUN_STARTED_AT`。校验器（`src/core/artifact-freshness.ts`，CLI 为 `src/core/artifact-freshness-cli.ts`）检查文件存在、mtime 不早于运行开始、印记等于当前 runId，以及（若配置）周期匹配。`artifact-ledger/` 中的 SHA-256 账本还会阻止逐字节复制上次运行的产物；合法报告可能完全相同可设 `allowUnchangedHash: true`。退出码 3 = 可疑通过（partial/隔离），退出码 2 = fail closed。未声明字段时行为不变。

## 触发器

| `trigger` | 需要 | 行为 |
| --- | --- | --- |
| `cron`（默认） | 步骤或默认值中的 `schedule` | 在原生操作系统调度器中注册。 |
| `once` | `runAt`（ISO-8601） | 在指定时刻运行一次；`schedule` 被忽略。 |
| `dag` | 非空 `needs` | 在依赖成功后由 DAG 引擎启动；`schedule` 被忽略。 |
| `file`、`git`、`mcp-event` | — | 验证器接受，但参见 [限制](#限制)。 |

cron 表达式使用与普通任务相同的解析器：五个字段、列表、范围、步长、月份和星期几名称、`@every 15m`、`L` 和 `FRI#3`。验证器会调用该解析器，因此无效表达式会在 apply 前报告。

一次性流水线步骤：

```yaml
steps:
  - id: deploy
    trigger: once
    runAt: "2026-11-20T22:40:00+03:00"
    prompt: Deploy the current main branch.
```

## 默认值

`defaults` 被每个未自行设置该字段的步骤继承。支持的键：`schedule`、`trigger`、`model`、`priority`、`timeoutSeconds`、`workingDirectory`、`retryCount`、`retryDelay`、`allowedTools`、`deniedTools`、`timezone`。

默认值不包括 `matrix`、质量门禁、钩子、启动窗口或 `workspaceId` —— 请在步骤级别设置这些项。`defaults` 下的未知键会产生警告，以便拼写错误可见。

## 矩阵扇出

带有 `matrix` 的步骤成为矩阵父任务：每个 workspace 一个克隆，拥有与普通矩阵任务相同的策略、失败模式、并发度和聚合方式。

```yaml
steps:
  - id: deploy
    schedule: "0 3 * * *"
    prompt: Build, test and deploy this repository.
    matrix:
      workspaces: [frontend, backend]
      strategy: parallel
      failureMode: continue
      concurrency: 2
      aggregation: summary
      createAggregator: true
```

| `matrix` 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `workspaces` | 必填 | 工作区名称或 ID；非空且唯一。 |
| `strategy` | `parallel` | `sequential` 在前一个完成后启动下一个克隆。 |
| `failureMode` | `continue` | `stop` 在第一个失败后取消剩余克隆。 |
| `concurrency` | 不限制 | 同时运行的最大克隆数。 |
| `aggregation` | `summary` | `summary` 为父任务写入一条汇总记录。 |
| `createAggregator` | `false` | 另外创建 `<parent>-matrix-complete`。 |

工作区名称在应用文件时解析。未知名称会产生警告，并在 apply 时拒绝步骤，因此请先创建工作区（或使用其 ID）。`matrix` 不能与同一步骤上的 `workspaceId` 组合使用。

## 验证、描述、应用、导出

CLI 随包提供（`agent-steward` 二进制文件）：

```bash
agent-steward pipeline validate opencode.pipeline.yaml
agent-steward pipeline describe opencode.pipeline.yaml --json
agent-steward pipeline apply opencode.pipeline.yaml --dry-run
agent-steward pipeline apply opencode.pipeline.yaml
agent-steward apply -f opencode.pipeline.yaml
agent-steward pipeline export --pipeline nightly-release
agent-steward pipeline export --pipeline nightly-release --out opencode.pipeline.yaml
```

| 命令 | 标志 | 结果 |
| --- | --- | --- |
| `pipeline validate <file>` | `--json` | 解析并验证；从不更改任务。 |
| `pipeline describe <file>` | `--json` | 发布 [开放流水线规范](./OPEN-SPEC.md)：DAG、门禁、预算。 |
| `pipeline apply <file>` | `--dry-run`、`--json` | 创建和更新任务；`--dry-run` 仅打印计划。 |
| `apply -f <file>` | `--dry-run`、`--json` | `pipeline apply` 的 GitOps 别名；也接受 `--file`。 |
| `pipeline export` | `--pipeline <name>`、`--out <file>` | 从任务重建 YAML；除非提供 `--out`，否则输出到 stdout。 |

退出码：`0` 成功，`1` 验证/应用错误（或导出时未知流水线），`2` 参数错误。人类可读的输出为中文；添加 `--json` 以获得稳定的机器输出。

`validate --json` 返回：

```json
{ "ok": true, "errors": [], "warnings": [], "steps": 3 }
```

`apply --json` 返回计划摘要：

```json
{
  "pipeline": "nightly-release",
  "dryRun": false,
  "creates": ["nightly-release build"],
  "updates": ["nightly-release test"],
  "unchanged": ["nightly-release lint"],
  "stale": []
}
```

## 应用语义

Apply 是三向差异比较，而非盲目重写：

1. 此流水线的任务通过存储在其定义中的 `pipelineName` + `pipelineStepId` 标记进行匹配。匹配不区分大小写。
2. 没有匹配任务的步骤会 **被创建**。
3. 显著字段发生变化的步骤会 **被更新**；比较涵盖日程、提示词、触发器、DAG 依赖、模型、矩阵、门禁、钩子、工具策略、启动窗口和流水线标记。
4. 定义相同的步骤会 **保持不变**，不做触碰。
5. 文件中不再包含的同流水线任务会报告为 **stale**。它永远不会自动删除 —— 请手动删除或将步骤返回到文件中。

不带流水线标记的任务从不会被 apply 读取、更新或删除。连续运行两次 `apply` 是安全的：第二次运行会对每个步骤报告 `unchanged`。

重命名 `name` 会开始新的流水线标识。旧任务保留旧标记，因此不会被匹配，不会被报告为 stale，且必须手动删除。

`export` 会反转映射：它从 `dependsOn` 恢复 `needs`，从 `matrix.workspaceIds` 恢复 `matrix.workspaces`，并从 `triggerType` 恢复触发器。没有日程、没有观察路径且带有非空 `dependsOn` 的 `file` 任务会导出为 `trigger: dag`。指向流水线外的依赖会连同警告一起被丢弃，默认名称 `<流水线> <步骤>` 会被省略。

## 代理工具

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `pipeline_validate` | `path?`、`source?` | 验证文件或内联 YAML。返回流水线名称、步骤数、错误和警告。 |
| `pipeline_apply` | `path?`、`source?`、`dryRun?` | 幂等的创建/更新。`dryRun: true` 仅报告差异。 |
| `pipeline_export` | `pipeline` | 以 YAML 形式返回流水线，外加警告。 |

`pipeline_apply` 会写入操作 `pipeline.apply` 的审计记录。传递 `path` 或 `source`；两者都不提供时，工具会返回明确错误。

## 验证规则

验证从不抛出异常：它返回 `{ ok, errors, warnings }`，每个问题都有一个 `path`，例如 `steps[2].schedule`，以及可读的消息。错误会阻止 apply；警告不会。

| 领域 | 规则 |
| --- | --- |
| 格式 | YAML 最大 1 MiB，拒绝重复键，别名限制为 100。 |
| `version` | 必须是 `1`。 |
| `name` | 非空，≤ 120 个字符，无控制字符，字母表受限。 |
| `steps` | 1–200 条目。 |
| 步骤 `id` | 非空，≤ 64 个字符，必须以字母或数字开头，然后是字母、数字、`.`、`_`、`-`；不区分大小写地唯一。 |
| `prompt` | 非空。 |
| 任务名称 | 显式 `name` 必须通过任务名称验证；生成的名称不得不区分大小写地冲突。 |
| `needs` | 无重复，无自引用，每个 ID 必须存在，无循环。 |
| Cron | cron 步骤需要 `schedule`；表达式必须能被共用的 cron 解析器解析。 |
| `once` | `runAt` 必须是有效的 ISO-8601。 |
| `dag` | `needs` 必须非空；`schedule` 被忽略并伴随警告。 |
| 其他触发器 | `file`、`git` 或 `mcp-event` 上的 `schedule` 被忽略并伴随警告。 |
| 数字 | `priority` 0–10；`timeoutSeconds` ≥ 1；`retryCount` 和 `retryDelay` 是非负整数；`concurrency` ≥ 1。 |
| 工具 | `allowedTools` 必须是非空字符串的非空数组；`deniedTools` 必须是字符串数组。 |
| 矩阵 | `workspaces` 非空且唯一；有效的枚举值；同一步骤上没有 `workspaceId`。 |
| 时区 | 有效的 IANA 时区名称。 |
| 窗口 | `notBefore`/`notAfter` 有效的 `HH:MM`；`activeDays` 整数 0–6；`windowPolicy` 是枚举值之一。 |
| 未知键 | 在根级别、在 `defaults` 中、在步骤中和在 `matrix` 中都会作为警告报告。 |

## 限制

- **file、git 和 MCP-event 触发器尚未完全可表达。** 验证器接受触发器名称，但格式没有用于 `watchPath`、globs、git 筛选器或 MCP 事件名称的字段。在 v1 中，请对这些任务使用 `schedule_task` / `update_task`。
- **没有自动删除。** 移除的步骤会作为 stale 任务保留，以防止错误编辑破坏工作正常的日程。请手动清理。
- **格式中尚未包含：** 会话连续性（`session` / `sessionMaxRuns`）、`env` 和密钥、链（`nextTaskOnSuccess` / `nextTaskOnError`）、入站 webhook、`runWhenLoggedOff`、`paused`、以及按 workspace 的矩阵覆盖 `overrides`。请使用 `schedule_task`，或在 apply 后管理它们。
- **一次只有一个配置文件。** Apply 和 export 针对活动配置文件的数据库。
- **流水线由 `name` 标识。** 将名称视为不可更改的键；重命名会留下旧任务组。
