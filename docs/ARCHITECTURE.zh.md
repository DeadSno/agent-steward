# 架构

Translations: [English](ARCHITECTURE.md) · [Русский](ARCHITECTURE.ru.md) · [中文](ARCHITECTURE.zh.md) · [Türkçe](ARCHITECTURE.tr.md).

本文档说明 `agent-steward`（插件 id 为 `opencode-windows-scheduler`）的构成方式：进程模型、模块、数据模型以及扩展点。

- [设计原则](#design-principles)
- [执行模型](#execution-model)
- [数据流](#data-flow)
- [模块](#modules)
- [调度后端](#scheduling-backends)
- [运行包装器](#run-wrapper)
- [历史、指标与恢复](#history-metrics-and-recovery)
- [成本控制和工具接口](#cost-controls-and-tool-surface)
- [链、重试与 DAG](#chains-retries-and-dag)
- [矩阵构建](#matrix-builds)
- [工作区](#workspaces)
- [触发器](#triggers)
- [存储](#storage)
- [接口](#interfaces)
- [本地化](#localization)
- [安全模型](#security-model)
- [扩展点](#extension-points)

目标执行循环——注册、OS 触发、运行包装器、质量关卡和账本——在 [docs/PIPELINE.md](./PIPELINE.md) 中描述。

## 设计原则

1. **OS 调度器拥有时间。** 插件从不为 cron 任务在内存中保留计时器。每个周期性任务都会变成真实的操作系统条目（Task Scheduler、launchd、crontab），因此任务在重启和编辑器窗口关闭后依然存活。
2. **宿主进程拥有 UI。** Agent 工具、侧边栏 GUI、RPC 层和仪表盘都位于 OpenCode 插件宿主内部。它们是对数据库和 OS 调度器的无状态封装。
3. **运行是独立进程。** 任务通过一个封装器执行 `opencode run`，该封装器强制实施超时、单实例锁、pre/post hooks 和 Quality Gate。封装器将结果回传给数据库，而不是传回插件宿主。
4. **定义的唯一事实来源是 SQLite。** OS 条目是派生产物：它们总可以通过数据库的导出/导入重新创建。
5. **本地优先。** 默认情况下没有网络服务、没有遥测、没有账户。仪表盘只绑定到 localhost。本地 AI 分诊（Ollama）是可选的，仅在通过 `manage_local_ai` 显式启用时才会连接。

## 执行模型

agent-steward 是一个带可选触发器注册的执行引擎——而不是一个附带额外功能的调度器。四种类型的入口汇聚到同一条执行路径，而操作系统调度器只是其中之一（CONCEPT §5、§8）：

| 条目 | 示例 | 是否经过 OS 调度器？ |
| --- | --- | --- |
| 临时（未注册到 OS） | HTTP 仪表板 · CLI · RPC（`run_mission`） | 否 |
| 内部编排（核心驱动，无 OS） | chains · DAG 依赖项 · 重试 · 矩阵续行 · 升级 · 暂停/崩溃后恢复 | 否 |
| 已注册的触发器 | `cron` / `once` | 是 — 已注册到 Task Scheduler / launchd / crontab |
| 已注册的、进程内 | `file` / `git` / `mcp-event` / webhook | 否 — 在插件进程内部监听 |

编排（链、DAG、重试、矩阵、升级）由核心和记录器通过**直接包装器启动**完成，绝不通过操作系统调度器。操作系统调度器仅负责触发已注册的 `cron`/`once` 刻度。

```
┌─────────────────────────────────────────────────────────────────────┐
│ ENTRIES                                                             │
│                                                                     │
│  ad-hoc (no OS registration)                                        │
│    HTTP 仪表板 · CLI · RPC (`run_mission`)                             │
│                                                                     │
│  internal orchestration (core-driven, no OS)                        │
│    chains · DAG dependents · retries · matrix continuation ·        │
│    escalation · resume after pause/crash                            │
│                                                                     │
│  registered triggers                                                │
│    cron / once ────────────────▶ OS scheduler registration          │
│    file / git / mcp-event / webhook ▶ in-process watchers           │
└──────────────┬──────────────────────────────┬───────────────────────┘
               │                              │
               ▼                              ▼
   ┌───────────────────────┐      ┌───────────────────────────────────┐
   │ OS scheduler          │      │ Execution core                    │
   │ optional lane —       │      │ createRun → plan → route →        │
   │ cron/once ticks only  │      │ execute → GATE → ledger           │
   │ schtasks / launchd /  │      │ (today: run journal, resume, DLQ, │
   │ crontab (+ at;        │      │  router; full mission runtime —   │
   │  sleep fallback when  │      │  sprints 32/38)                   │
   │  at is unavailable)   │      └───────┬───────────────┬───────────┘
   └──────────┬────────────┘              │ direct launch │ registered
              │ fires                     │ (bypasses OS) │ tick
              │                           ▼               ▼
              │   ┌──────────────────────────────────────────────────┐
              └──▶│ Run wrapper (.cmd+.ps1 / .sh) — ONE execution    │
                  │ unit for BOTH lanes:                             │
                  │  • schedule-gate (child node process): poll-mode │
                  │    IANA timezone, launch window, defer/force     │
                  │    markers — BEFORE the lock                     │
                  │  • lock (.lock / .lock.d) + timeout watchdog     │
                  │  • env/secrets + permission policy               │
                  │    (OPENCODE_CONFIG_CONTENT)                     │
                  │  • opencode run --auto → Quality Gate →          │
                  │    before/after hooks → one-shot cleanup (POSIX) │
                  └─────────────────────┬────────────────────────────┘
                                        │ --start / --finish
                                        ▼
                  ┌──────────────────────────────────────────────────┐
                  │ recorder process (core/record-history.js)        │
                  │  • history / metrics → SQLite                    │
                  │  • retries ─────────────────┐                    │
                  │  • chains / DAG dependents ─┼─▶ direct wrapper   │
                  │  • matrix aggregation ──────┘   launches (no OS) │
                  │  • session rotation                              │
                  │  • one-shot cleanup (Windows) ─▶ OS scheduler    │
                  │  • notifications: webhook / Telegram / toasts    │
                  │    (+ async triage, optional local model)        │
                  └──────────────────────────────────────────────────┘
```

| 进程 | 生命周期 | 说明 |
| --- | --- | --- |
| Plugin host | OpenCode session | agent tools 和 RPC；dashboard HTTP server（UI、带 origin guard 的 `/api/*`、HMAC 的 `/api/hooks`、`/metrics`）；进程内触发器（chokidar 文件监听器、git 轮询、MCP 事件、webhook 摄取）；durable-run executor（resume / pause / DLQ）；启动恢复 |
| OS scheduler | system service | 仅用于 `cron`/`once` 刻度的可选通道：Task Scheduler（Windows）、launchd（macOS）、crontab + `at`（Linux；`at` 不可用时使用解耦的 `sleep` 回退） |
| Run wrapper | 每次运行一个 | 唯一的执行单元；直接启动和已注册的刻度执行同一个 wrapper，因此直接运行同样经过 gate、锁、超时看门狗、按任务权限策略加载 env/secrets，并通过 recorder 记录历史 |
| schedule-gate | 秒级，wrapper 的子进程 | 独立的 `node` 进程；退出码 3 表示“现在不行”（跳过或推迟）；非法 cron 时 fail-closed |
| recorder | 秒级，每次运行一个 | wrapper 以 `--start` / `--finish` 启动的短生命周期 `node` 进程；独立于 plugin host |

### 为什么直接启动是安全的

一个常见的问题：`run_task_now` / 链式续接是否会跳过安全机制？不会。两条通道都汇聚到同一个 wrapper，因此每次直接运行仍然会经过 schedule gate、获取锁、在超时看门狗下运行、按任务权限策略加载 env/secrets，并通过 recorder 记录历史。唯一的区别是 *谁启动了 wrapper*：OS scheduler 还是 core。

### 统一的执行路径（AC-1）

`src/core/execution.ts` 是已注册任务和临时任务的唯一 core 路径：`createRun → plan → route → execute → GATE → ledger`。origin（`registered` 或 `ad-hoc`）改变的是上下文从哪里来，而不是接下来发生什么。

- **`RunContext`（AC-1.1）** — 入口、触发器、任务名称、mission/prompt、cwd、profile（模型、会话策略、workspace）以及安全契约（权限策略、允许/拒绝的工具）。`createRegisteredRunContext` 从任务定义构建它；`createAdHocRunContext` 从自由格式的 mission 构建，默认 `ad-hoc` / `new` 会话 / `hybrid` 策略。`validateRunContext` 会拒绝空字段、未知策略，以及同时被列为允许和拒绝的工具。
- **Plan 与 dry-run trace（AC-1.3）** — `buildExecutionPlan` 要么使用显式任务类型，要么请启发式 planner 分解 mission，然后将每个步骤通过 capability map 路由。`describeExecutionPlan` 打印有序步骤、它们的本地/cloud/review 目标以及路由来源，而无需创建 run 行，因此可以在执行前检查同一个 plan。
- **Executor abstraction（AC-1.2）** — `StepExecutor` 声明它支持哪些 route，并接收 `{ step, context, plan }`。`createOpenCodeExecutor` 适配 OpenCode CLI，但 core 不再依赖该传输方式：另一个 executor 可以服务于同一个 plan。
- **Execution 与 GATE（AC-1.4）** — `executeExecutionPlan` 创建一个 ledger run，通过 journal 执行步骤（因此重试、lease 和崩溃恢复仍然适用），在每个结果后调用可选的 GATE，并在第一次失败时停止。路由到 review/explore 的步骤以 `skipped` 记录并附带路由原因，而不是被静默丢弃。

测试 `test-execution-pipeline.mjs` 通过同一个 executor 驱动一个已注册任务和一个临时 mission，包括一个拒绝的 GATE 和一个被跳过的 review 步骤。

### 临时 mission 运行时（AB-8）

`src/core/mission.ts` 将一次性请求转换为 `RunContext`，而无需在 OS scheduler 中注册任何东西。RPC 方法 `run_mission`（未注册为 agent tool）、CLI 命令 `agent-steward run` 和 GUI 面板 «Ad-hoc миссия» 都暴露同一个入口。

- **MissionSpec (AB-8.1)** — `prompt` 为必填项；`cwd`、`taskName`、
  `taskType`、`model`、`session`（`new` / `reuse` / `last`）、`sessionId`、
  `timeoutSeconds`（1–86400）、`gate`、`gateTimeoutSeconds`、`policy`
  （`hybrid` / `secure` / `legacy`）、`allowedTools`、`deniedTools` 和 `dryRun`
  为可选。`normalizeMissionSpec` 会修剪 prompt、将 `cwd` 转换为绝对路径，
  并拒绝未知的 policy、timer、session，以及同时被列为 allowed 和 denied 的工具。
  默认 task type 为 `mission`，静态路由至 `local`/`direct`。
- **安全契约** — mission 是一个普通的 `RunContext`，拥有自己的
  permission policy 和工具列表。它不会绕过 GATE、budget、audit 或 ledger；
  wrapper 接收 gate 命令和权限配置，与已注册任务完全相同。
  以解析后的 workspace 为键的进程内锁会拒绝同一目录中的第二个 mission
  （`В workspace … уже выполняется миссия …`）。
- **规划与 dry-run** — `buildExecutionPlan` + `describeExecutionPlan`
  生成与已注册运行相同的 trace。`dryRun: true` 返回 `status: "planned"` 的
  plan，且不创建 ledger 行。
- **执行（AB-8.2/8.3）** — 在没有注入执行器时，mission 会写入 prompt 文件、
  log、lock 和 wrapper（Windows 上调用 `writeWrapperCmd`，POSIX 上调用
  `writeBashWrapper`），以硬超时启动 wrapper，并将其输出送入
  `executeExecutionPlan`；运行结果以 `metadata.adHoc = true` 存储，
  且不会在 Windows Task Scheduler、launchd 或 crontab 中创建任务。
  注入的 `StepExecutor` 由测试和替代传输方式使用。
- **结果** — `MissionResult` 报告 `success`、`dryRun`、`runId`、`status`
  （`planned` / `passed` / `failed`）、`steps`、`error`、`logFile` 以及
  人类可读的 plan 描述。`run_mission` 返回相同数据，但不含原始 step 输出。

测试 `test-mission-run.mjs` 覆盖 dry-run（无 ledger 行）、成功的
ad-hoc 运行、执行器失败、workspace 锁、输入校验，以及 mission 路径
从不导入 OS scheduler 的静态检查。

### 数据：每个 profile 一个 SQLite

每个 profile 拥有自己的插件目录、自己的 SQLite 数据库、自己的 OS-task
命名空间和自己的 dashboard 端口。`default` 保留 3782（回退 4782）；
具名 profile 在创建时从 3783 向上获取第一个空闲端口，记录在其
`profile.json` 中，且永远不会使用 `default` 或其他 profile 已预留的端口。
每个 dashboard 响应都携带 `x-plugin-profile`，因此第二个 profile 既不会
复用其他 profile 的服务器，也不会将其视为 zombie。

`SCHEMA_VERSION` 当前为 **20**；迁移是增量且幂等的，通过打开时
`PRAGMA user_version` 应用。第 11 步为 `getHistory()` 过滤器添加功能索引
`idx_history_task_lower` / `idx_history_status_lower`。

| 表 | 用途 |
| --- | --- |
| `tasks`、`workspaces`、`templates`、`settings` | 定义与配置 |
| `history`、`metrics` | 运行结果、duration / tokens / cost、分析；v8 增加 `owner_pid` / `owner_host` / `owner_started_at`，以便恢复时保留进行中的运行 |
| `audit_log` | 变更日志（谁 / 做了什么 / 何时 / 哪个接口） |
| `git_state` | git-trigger 头部与轮询状态 |
| `notification_dedup`、`notification_embeddings` | 基于规则的与 embedding 去重；tokenizer 会输出重叠的 CJK bigram，使 CJK 消息获得非零向量 |
| `runs`、`run_steps`、`run_dlq`、`run_injections` | 持久化运行：状态机、step 日志、死信队列、暂停期间的上下文注入；v9 为 `run_steps` 增加 `owner_id` / `lease_until` |
| `capability_map` | 路由层 2：task type → model / 成功率 / 成本 / 最近运行；v10 增加 `first_pass_count` |

### 已知限制（执行）

- AD-1.1：scheduler 源可通过 `nativeScheduler.mode`
  （`polling` / `native` / `auto`）在 `settings.json` 中选取。`auto` 仅在
  host 声明该能力（`OPENCODE_NATIVE_SCHEDULER`，caps
  `ledger,dlq,budgets,approval,execution-loop`）时才切换到 host-native
  trigger，否则仍使用 `schtasks`/`cron`/`launchd`。native 后端仅在同一个
  `TaskRegistry` 中注册，并将 trigger 委托给现有的执行循环；ledger、DLQ、
  budgets 和 approval 永远不会在 host 中重新实现。参见
  `src/core/scheduler/native.ts` 和 `test/integration/test-native-scheduler.mjs`。

- AD-1.2: 外部接口以版本 `agent-steward.external-contract@1.0` 记录（pipeline YAML v1 + SQLite `scheduler.db` 模式 20，`SCHEMA_VERSION` 见 `src/db/schema.ts`）。MCP、API、pipeline 和 native-scheduler 条目均解析到同一条 `RunContext -> buildExecutionPlan -> executeExecutionPlan` 路径；不引入第二个引擎。一个 golden fixture 固定了描述符哈希（`1e05a35afdc1feff`），`test-external-contract.mjs` 检查每个条目的计划一致性。参见 `test-external-contract-golden.json` 和 `test/integration/test-external-contract.mjs`。

- 启动恢复（`recoverInterrupted*`）在无存活检查的情况下将未完成的行标记为 `error`，因此在实时运行期间插件重启可能会提前结束它。v8 新增了 `owner_pid` / `owner_host` / `owner_started_at`，且 `recoverStaleRunningOnRecorderStart` 会在录制器启动时清理过期行，FAZA-A 增加了后台 reaper（启动时立即扫描，之后每 30 秒一次），也能回收日志缺失的记录；但仍在写日志的崩溃包装器可能使历史记录保持 `running` 直到任务超时（**PL-124**）。
- 孤儿运行（**PL-138**）现在由后台 reaper 就地回收（`startStaleRunReaper`，30 秒，V2 `setup` 与 V1 `createV1Hooks` 均启动）；`runTaskEntry()` 保留下次启动时的兜底回收。当任务日志在 `AGENT_STEWARD_STALE_RUN_LOG_SEC` 秒（默认 180）内未被修改时，该运行即被视为孤儿；日志缺失时以 `startedAt` 为基准而非跳过记录（FAZA-A）。记录以 `error` 状态关闭，并附带显式重试原因。当实时但空闲的代理保持包装器处于打开状态（**PL-134**）时，Windows 完成监视器会将原因（«агент не отвечает»、空闲窗口以及无日志/CPU 进展）写入标记和 `Write-Log`，同时保持 PL-124 退出兼容性（报告已写入，退出码仍为 0）。
- 持久步骤目前仍通过同一套包装器机制执行。运行器抽象（`runner.ts` / `runner-docker.ts` / `runner-ssh.ts` / `runner-run.ts`，fail-open 到本地）通过 `AgentInvoker` 接缝接入生产路径（P-3.2）：显式调用使用 `resolveRunner(...).runner.execute(...)`。自 EX-1.1 起，运行器可通过声明方式选择——通过任务 schema / RPC `create_task`/`update_task`/`run_mission` 的 `runner` 字段；对于临时运行，通过 `agent-steward run --runner local|docker|ssh`（配合 `--runner-image/--runner-host/--runner-user/--runner-opt-out`）。不存在 `add` CLI 子命令——已注册的任务通过 schema/RPC/GUI 获得运行器。选择被编码为注册到 OS-scheduler 的包装器中的 `runner-run.js` 桥接，因此定时运行与交互式运行使用相同的传输。无效、缺失或不可用的运行器配置会降级为 `local`（fail-open）；`docker`/`ssh` 还额外需要镜像/主机和相应的二进制文件。自 EX-1.2 起，`src/core/agents.ts` 中的角色轮换和事后分析策略已成为执行循环本身的一部分：每个步骤都会通过 `StepExecutionInput.agentRole` 接收 `assignRole(...)`（`worker` → `reviewer`），失败由 `postmortem()` 分类并记录在 `ExecutedStep.postmortem` 中。公开重新导出仍保留以维持 API 兼容性，但已不再是启用这些策略的唯一途径。自我纠正重试通过显式设置 `ExecutePlanOptions.agentPolicies.retry.maxAttempts > 1` 启用；默认只尝试一次，因此现有运行仍保持确定性。密钥、配额和未知原因永远不会重试。`agents-advanced.ts` 中的高级原语仍然是纯辅助函数，不改变循环。EX-1.3 证明了传输独立性：`test-execution-pipeline.mjs` 通过两个具有不同描述符的 `StepExecutor`（直接 `opencode` 和 `mission-wrapper`）运行同一份不可变计划和任务，并断言步骤结果逐字节相同以及每步 trace 一致；只有 `runId` 和传输身份不同。
- `checkBudgetGate` / `checkRunBudgetGate` 在工具/RPC/手动入口点以及注册到 OS-scheduler 的路径（通过包装器的 `--budget-gate` 检查，B-1.1、PL-125）处调用；超限运行会记录为 `skipped` 并附带原因。
- ST-121.1 增加了飞行中检查。PowerShell 进度看门狗每约 30 秒调用 `record-history --inflight-gate <task> <log>`（bash 包装器在后台循环中执行同一检查）。退出码 3 会终止进程树，并向日志/标记写入 `ST-121.1` 原因。进程内的 `executeExecutionPlan` 接受 `inflightBudget` 监视器：一旦某个步骤报告的 `usage.tokens`/`costUsd` 与历史记录合计超过每个任务的 `tokenBudget` 或每日/每周 USD 限额，剩余步骤会被标记为 `skipped`，运行以 `failed` 结束，`notifyInflightBudgetExceeded` 会发送告警。
- 审批 A-1 已关闭，并通过 `approval-api.ts` 运行，但具有延迟效果的 mission 计划在审批后仍需手动重启。
- 分阶段 LoRA（LP-1.1/LP-1.2）不会在本仓库中训练权重。它构建一个带版本号的仅账本数据集，对其进行验证，并用强制评估与验收基线对接外部离线 adapter 制品。存储的 `weightsRef` 是符号链接，在线学习被格式禁止，提升需要评估通过以及显式决策。LP-1.3 增加了发布元数据：影子激活的流量份额为零，金丝雀限制为 5% 且需要影子对比通过，回滚将两个份额归零并恢复基线快照。在实测运行中，没有 adapter 被路由到全流量。ST-51 将该发布连接到持久能力映射：adapter 条目位于 `adapter:<id>`，模型引用为 `offline://adapter/<id>`，评估提升只能通过影子到达路由（base 目标不变，流量份额为 0）。提升到 5% 金丝雀由 `gateLoraCanary`/`advanceLoraRollout` 保护；对比失败会回滚到零份额并保留基线恢复命令。实测基线快照（2026-11-25）：183 行，122 个案例，成功率 0.2593，首次通过率 0.4208，净经济性 2.3389 USD（已包含验证成本 $0.244；ST-60.4）。

## 数据流

**创建任务**

1. Agent 工具 / GUI / 导入调用 `schedulerCreateTask(...)`。
2. 校验定义（cron、工作区路径、矩阵规则），在插件目录下写入提示词文件和包装脚本；如果任务的工作区包含环境变量，则写入 `<PLUGIN_DIR>/env/<sanitized>.env`（POSIX 下模式 `0600`）。
3. 通过平台后端创建 OS 进程条目。
4. 定义存储到 `tasks.definition_json`。

**运行任务**

1. OS 调度器启动包装脚本。
2. 当任务带有调度闸门（轮询模式 cron、外部时区或启动窗口）时，包装脚本首先运行 `node dist/core/schedule-gate.js`：它在任务所在时区重新校验扩展 cron；如果当前时间不在启动窗口内，则等待窗口开启（通过 defer 文件去重，即推迟）或以代码 3 退出，使包装脚本静默跳过。
3. 包装脚本获取锁（`locks/<task>.lock`），写入日志（`logs/<task>.log`），从 `<PLUGIN_DIR>/env/<sanitized>.env` 加载工作区环境变量（Windows 使用 `-EnvFile`，POSIX 使用 `set -a; . "$ENV_FILE"; set +a`），然后使用提示词文件启动 `opencode run`。提示词放在 `--` 之后传入，因此以 `-` 开头的提示词永远不会被解析为选项。输出流式写入日志。
4. 进程结束时，包装脚本强制执行超时结果，运行质量闸门和飞行后钩子。在 Windows 上，看门狗通过 CIM 快照进程树，并回退到 WMI，再回退到 `tasklist`/`Get-Process`；当完全没有树数据时，采用关闭式失败并执行 `taskkill /F /T` 杀掉根进程树。
5. 包装脚本调用 `node dist/core/record-history.js --finish ...`，传入状态、耗时、token 数、成本、模型和钩子结果。
6. 记录器写入 `history` 并更新 `metrics`，然后评估重试、任务链、DAG 依赖项和矩阵续行。

**读取状态**

`collectTasksView()`（工具、RPC 和 GUI 共用）将定义、最新历史记录和指标合并为 `TaskItem`。矩阵父任务的状态由其克隆聚合得出，而不是自身最近一次运行的结果。

## 路由器（三层）

路由器决定每个任务步骤**如何**执行——直接本地调用、MCP 传输，还是云端模型——对于已知步骤类型，无需引入模型参与决策。

### 第一层 — 静态规则（0 token，即时）

任务类型 → 传输方式 + 执行器的映射表。大多数操作可以预先确定；无需模型。

| 任务类型 | 传输方式 | 执行器 |
| --- | --- | --- |
| `read_file` | direct | local |
| `write_file` | direct | local |
| `run_tests` | direct | local |
| `mission` | direct | local |
| `apply_diff` | direct | local |
| `github_create_pr` | mcp | local |
| `jira_update_task` | mcp | cloud |

Agent 想要读取一个文件 → 路由器查看表格 → 看到 `direct + local` → 直接执行，不走 MCP，也不使用模型。

实现（Sprint 36.5.a）：`src/core/router/rules.ts` — 冻结表 `STATIC_ROUTE_RULES`，`routeStaticStep(taskType)`（将 `Run Tests` / `run-tests` 归一化为 `run_tests`），`isStaticTaskType`，`listStaticRouteRules`。该模块既不导入数据库，也不导入模型，也不导入传输层，因此热路径在物理上不可能消耗 token；未知类型返回 `undefined` 并交由第二层处理。覆盖测试 — `test-router-rules.mjs`（22 项检查，包括 1000 次路由在 50 ms 内完成）。

### 第二层 — 能力地图（0 token，快速）

SQLite 表 `task_type → model / success_rate / first_pass_rate / avg_cost / avg_time / last_10_runs`。基于闸门结果训练（CONCEPT §9 学习循环）。

- `effective_success_rate ≥ 0.85` → 路由到本地
- `effective_success_rate ≤ 0.30` → 升级至云端或"需要复核"

`effective_success_rate = 0.7 × decayed_success_rate + 0.3 × first_pass_rate`。
`decayed_success_rate` 在 `last_10_runs` 上计算，半衰期为 8 次结果（最近一次结果权重为 1，每 8 步前一次权重减半），因此最近的失败会迅速压过更早的成功。`first_pass_rate` 是首次尝试（`attempts = 1`）即成功的比例；显式的 `firstPass` 标志允许针对特定结果覆盖该值。

这就是学习循环：路由器从闸门结果中学习，并在决策本身不消耗 token 的情况下变得更加准确。

Implementation（Sprint 36.5.b，B13）：`src/db/capability-repo.ts`，表 `capability_map`（`SCHEMA_VERSION = 17`）。`recordCapabilityOutcome` 更新计数器（`runs_total`、`runs_passed`、`first_pass_count`）、累计 `success_rate` 以及滑动的成本/时间平均值，并存储 `last_10_runs`（JSON，最新项在右侧）。`decideCapabilityRoute` 按规则决策：结果数少于 `MIN_RUNS_FOR_DECISION = 3` → `explore`（由 Layer 3 决策）；`effective_success_rate ≥ 0.85` → `local`；`≤ 0.30` → `cloud`；介于阈值之间 → `review`。阈值以参数形式传入，因此无需数据迁移即可调整策略。在 v9 → v10 迁移中，旧记录会设置 `first_pass_count = runs_passed`（旧的成功记录按首次尝试成功计数）。覆盖测试 — `test-capability-map.mjs`。

ST-121.2：执行链路将账本与学习直接连接起来。标准路径在每个 `gate_outcomes` 写入后调用 `src/db/capability-repo.ts` 中的 `capabilityRouterLearn()`：它基于 `capability_map` 构建快照，应用公开的 `CapabilityRouter.learn(outcome)`，并保存结果。升级分支以 `persist:false` 计算同一决策（写入本身已执行 `recordGateVerdict`），因此结果不会被重复计数。仅在本地模型未出现统计性倾斜（`escalationAllowedByLearning`）时，才允许升级到 `cloud`/`review`；本地模型可靠时则抑制升级，无数据时适用封顶的探索预算。`flake`/`infra_fail` 学习不涉及。

EV-2.3: 若数据量很少且地图返回 `explore`，则启用**受限探索预算**和确定性 bandit，而不是无限研究。`src/core/router/capability-math.ts` 中的 `decideExploreBandit` 是一个纯函数：ε-greedy，基于 `taskType` 的 FNV-1a 哈希（不使用 `Math.random`），奖励相同时优先本地；默认限制为每个 UTC 窗口 `maxRuns=3`、`maxTokens=20000`。硬性边界：当 token 或运行次数耗尽时，路由变为 `review`，原因分别为 `explore-token-budget-exhausted` / `explore-budget-exhausted`；在边界处降级为 `local`（`explore-budget-near-limit`）。使用记录存储在 `settings` 中，键为 `explore_budget_v1`（`src/db/capability-repo.ts` 中的 `getExploreUsage`/`consumeExploreUsage`），在 executor 启动**之前**扣减，无需 schema 迁移。覆盖测试 — `test-router.mjs`、`test-router-dispatch.mjs`、`test-execution-pipeline.mjs`。

Detail 3.19 / S-2：公式与阈值已移至纯模块 `src/core/router/capability-math.ts`（不含数据库，也不含 `@opencode-*`）。SQLite map 与公开子路径 `agent-steward/router` 均使用该模块，它将在内存中存储学习结果，并通过确定性快照（`version: 1`）传递状态。这使得可以在插件进程之外训练路由，并在无需持久化层的情况下检查路由质量。详情 — [docs/ROUTER.md](ROUTER.md)。

### 第 3 层 — 本地模型（仅分解与歧义消解）

模型不会为每一步都做路由。它只做：
1. 将任务分解为带类型的步骤（规划）；
2. 消除歧义（Explore mode，当 Capability Map 中没有数据时）。

随后，每个步骤都会依次经过 Layer 1 和 Layer 2。Layer 3 是**任务分解**，而非步骤路由：它决定*做什么*，但从不选择*在哪里*执行。`src/core/router/dispatch.ts:15` 中的 `RouteSource` 仅接受 `static` 和 `capability`——那里不存在 `model`/`planner` 取值，且 `routeStep` 并未导入 `planner`。

**实现（Sprint 36.5.c）：** `src/core/router/planner.ts`。`planMission(mission, { decomposer, maxSteps })` 每次任务调用一次分解器——一个本地模型——并通过 `normalizeTaskType` 归一化类型；若无分解器，则按关键词运行 `decomposeHeuristically`，无需网络或模型。`planMissionSync` 是同步地点的变体。计划步骤仅包含 `stepName` 和 `taskType`；路由选择仍由第 1–2 层负责；超出静态规则的类型被收集到 `ambiguousTaskTypes`，供 `decideCapabilityRoute` 使用。空任务、空模型计划或损坏的模型计划——都是错误，而非静默计划。覆盖测试—— `test-planner.mjs`。

**Implementation (Sprint 36.5.d):** `escalateAfterGate(current, gate)` 位于 `src/core/router/escalation.ts`，依据单个 `passed` 标志和一张转换表 `local → cloud → review → blocked` 决定某一步的走向。该模块既不导入数据库，也不导入模型，更不导入网络：其中的函数（`nextGateTarget`、`isEscalationExhausted`、`escalationChain`）都是纯函数，因此 1000 次决策只需耗费不到一毫秒。转换到 `blocked` 表示自动层级已用尽，需要人工介入。

第 1–2 层由 `src/core/router/dispatch.ts` 中的 `routeStep(taskType, thresholds, options?)` 组装而成：先是静态规则（0 tokens），然后是 Capability Map。当 `options.exploreBudget.enabled` 已设置且地图决策为 `explore` 时，启用 EV-2.3 中的 bandit：以 bandit 的 reason 路由 `local`/`cloud`/`review`，并附带 `exploreBandit` 字段；若无 options，则行为与之前一致——`explore` 不带 transport 和 executor。对于 `review`，路由同样不返回 transport 和 executor——此时还没有可执行的内容。该模块不导入 `planner`，因此已知的任务类型不可能意外地到达模型；`test-router-dispatch.mjs` 测试锁定了这一点，它还验证静态规则不会在 `capability_map` 中留下记录，并且在数据库初始化之前也能正常工作。

### Escalation

在 gate 失败时，路由器**按规则**升级到 cloud，无需模型参与。

---

## Modules

| 路径 | 角色 |
| --- | --- |
| `src/index.ts` | 插件生命周期、34 个 agent 工具（按工具画像筛选）、63 个 RPC 处理器、任务 CRUD、视图组装；`dry_run`、`compact` 历史以及精简的 core-tool 模式 |
| `src/core/tool-profile.ts` | 工具画像 `core`（11 个读取/控制工具，含 `emit_event` 和 `delete_task`，用于清理过期任务）、`admin`（+9 个高级/管理工具）、`all`（全部 34 个）；`AGENT_STEWARD_TOOL_PROFILE` 选择暴露面 |
| `src/rpc.ts` | 每个 RPC 方法的 JSON-schema 契约 |
| `src/server.ts` | 本地 Web 仪表盘 HTTP 服务器和 HTML 渲染（唯一的 GUI 界面） |
| `src/skill.ts` | 加载并注册内置的 agent skill |
| `src/task-transfer.ts` | 导出/导入、校验、`MatrixConfig` 类型 |
| `src/profiles.ts` | 画像目录解析：每个画像的插件目录（`default` 的基准，具名画像为 `<base>/profiles/<name>`）；画像名称、标记、端口、创建/删除/切换 |
| `src/workspaces.ts` | 工作区注册表与路径校验；环境变量对和 `.env` 文件解析，含密钥遮蔽 |
| `src/templates.ts` | 可复用的任务模板 |
| `src/settings.ts` | 插件设置：通知、历史保留、审计、界面语言（`auto`/`ru`/`en`/`zh`/`tr`）以及已知的最后 UI 语言，本地 AI/分诊 |
| `src/i18n.ts` | 界面语言模式（默认 `auto`，跟随 OpenCode；`ru`/`en`/`zh`/`tr` 显式指定），BCP 47 映射，`locales/` 下的四个 JSON 目录，ICU 子集（`{param}`、`plural`）通过内置 `Intl` 实现，回退目录 `ru` |
| `src/notifications.ts` | 多渠道投递（webhook、Telegram、原生操作系统）含重试/退避、模板、任务筛选、静默时段、矩阵和卡住克隆的通知，每日/每周摘要 |
| `src/core/telegram.ts` | Telegram Bot API `sendMessage`：parse-mode 转义、仪表盘链接、令牌校验与遮蔽 |
| `src/core/native-notify.ts` | 原生操作系统通知：Windows Toast（PowerShell/WinRT）、macOS `osascript`、Linux `notify-send`；无外部依赖 |
| `src/core/secrets.ts` | 加密密钥库（AES-256-GCM，`secrets.key` 0600，`${secret:NAME}` 引用，脱敏） |
| `src/core/audit.ts` | SQLite 审计日志（`audit_log`），脱敏详情，保留期清理 |
| `src/history.ts` | 历史模型与状态类型 |
| `src/version.ts` | 运行时插件版本（读取 package.json） |
| `src/core/retention.ts` | 每日历史清理和增量 vacuum |
| `src/core/analytics.ts` | 纯 14 天分析统计和 CSV 导出 |
| `src/core/savings.ts` | 反事实节省报告（`net_savings_usd`），供分析/CSV 使用 |
| `src/core/reliability-scorecard.ts` | 公开可靠性指标：客观门禁结果、一次通过率以及节省 token 占比，含方法论和样本量（S-3） |
| `src/core/recipes.ts` | 通过门禁的配方库：pipeline YAML 加客观门禁证据，纯 `verifyRecipe()`/`verifyAllRecipes()`（S-4） |
| `src/core/verified-chat.ts` | 已验证聊天：仅在存在客观门禁、来源引用或通过门禁的配方时回答；否则拒绝（S-5） |
| `src/core/scaffold.ts` | 一键脚手架：由通过门禁的配方生成 verified recipe 到 pipeline YAML、README 和门禁脚本（S-6） |
| `src/core/execution.ts` | 执行计划、步骤执行器、质量门禁、账本写入和升级 |
| `src/core/mission.ts` | 临时任务 → `RunContext`，`createRun` 之前的审批和预算门禁 |
| `src/core/scheduler/` | 平台后端、注册表、日志 |
| `src/core/ps-wrapper.ts` | PowerShell 包装器模板和 `.cmd` 生成 |
| `src/core/wrappers/bash.ts` | POSIX 包装器模板 |
| `src/core/record-history.ts` | 记录器：历史、重试、链、DAG、矩阵续传，用量回退到 OpenCode DB 和离线估算 |
| `src/core/opencode-usage.ts` | 只读 OpenCode DB 用量查询（运行前后 ±2 s 窗口） |
| `src/core/usage-surface.ts` | 当服务商用量缺失时的确定性离线 token/成本估算（`estimateRunUsage`） |
| `src/core/budget.ts` | 每日/每周预算报告与 `checkBudgetGate`，14 天 `tokenEfficiencyScore` 供 `get_metrics` 使用 |
| `src/core/approval-api.ts` | 审批队列外观（`list_approvals` / `decide_approval`）以及已批准计划的自动重启 |
| `src/core/agents.ts`、`src/core/agents-advanced.ts` | Agent 执行器抽象和高级路由/执行路径 |
| `src/core/runner.ts`、`src/core/runner-docker.ts`、`src/core/runner-ssh.ts`、`src/core/runner-run.ts` | Runner 抽象与 Docker/SSH 实现（`resolveRunner`，失败时开放到本地；接入 `AgentInvoker.invoke` — P-3.2，并通过 `runner-run.js` 桥接到定时包装器 — EX-1.1） |
| `src/core/environment.ts` | Runner/执行器选择的运行时环境解析器 |
| `src/core/matrix.ts` | 扇出、聚合、同步、取消、孤儿清理 |
| `src/core/dry-run.ts` | Pipeline 模拟（拓扑顺序、命令、cwd、角色和基于近期运行的估算；不执行） |
| `src/core/lock.ts` | 单实例锁管理器 |
| `src/core/file-watcher.ts` | 基于 chokidar 的文件触发器 |
| `src/core/local-ai.ts` | 本地 AI 分诊：LLM 分类器加规则回退，影子模式，失败开放，`manage_local_ai` 支撑 |
| `src/core/cron-to-schtasks.ts` | Cron → Task Scheduler 翻译 |
| `src/core/schedule-v2.ts` | 扩展 cron 解析器/匹配器、时区计算、启动窗口、轮询模式决策 |
| `src/core/schedule-gate.ts` | 包装器侧门禁：cron 重新检查（轮询模式）、窗口推迟、defer 文件 |
| `src/db/` | SQLite 访问：schema、迁移、仓库、恢复；`runs-repo.ts` 保持持久的 `runs`/`run_steps` 状态，`run-journal.ts` 在每个步骤周围写入转换，`run-resume.ts` 继续崩溃的链，`step-idempotency.ts` 按 key 重放步骤，`run-dlq.ts` 将确定性失败的步骤隔离 |
| `src/core/router/rules.ts` | 路由层 1：静态规则将任务类型映射到传输方式 + 执行器，归一化，无导入（0 tokens） |
| `src/db/capability-repo.ts` | 路由层 2：Capability Map — 每种任务类型的门禁结果、累计和衰减的 success_rate、first_pass_rate、移动平均、最近 10 次运行、阈值决策 |
| `src/core/lora-capability.ts` | Capability Map 中的 ST-51 LoRA 适配器：`adapter:<id>` 记录，使用 `offline://adapter/<id>`，eval-lift 计算，仅影子路由（0% 流量），5% 金丝雀门禁和回滚 |
| `src/core/router/planner.ts` | 路由层 3：任务分解（每个任务只建模一次）和启发式回退，步骤只携带类型，路由仍留在层 1-2 |
| `src/core/router/dispatch.ts` | 路由组装：`routeStep` 先

## 调度后端

`scheduler/registry.ts` 保存任务名称与其 OS 条目之间的映射。
`scheduler/index.ts` 根据 `process.platform` 选择后端。

| 平台 | 后端 | 说明 |
| --- | --- | --- |
| Windows | `schtasks.exe` | Cron 被转换为 `MINUTE/HOURLY/DAILY/WEEKLY/MONTHLY` 标志；非 cron 触发器以 **enabled** `ONCE` 条目注册在 `31.12.2099`（状态 `Ready`，不会自行触发） |
| Linux | `crontab` | 带插件标记的任务行通过 `crontab -` 重写 |
| macOS | `launchd` | `StartCalendarInterval` plists |
| POSIX 回退 | `crontab` | 在 launchd 不可用时使用 |

文件和 MCP 触发器不是基于时间的。它们仍然注册为远未来的
一次性条目，以便 `runMatrix`、DAG 依赖和手动运行可以启动它们，
而 OS 不会自行触发它们。文件触发器还由插件宿主内的 chokidar 监视。

## 运行包装器

包装器按任务生成，并且是执行策略被强制执行的唯一位置：

| 关注点 | 实现 |
| --- | --- |
| 工作目录 | 任务的 `workingDirectory`，或工作区路径，或插件目录 |
| Prompt | 写入 prompt 文件，传递给 `opencode run` |
| 超时 | `timeoutSeconds`；到期后停止子进程树并将运行标记为 `timeout`（Windows：CIM → WMI → `tasklist`/`Get-Process`，故障安全树状终止） |
| 工作区环境变量 | 工作区 `.env` 文件中的变量和显式变量对在 `opencode run` 之前注入（包装器 `env:` / `export`）；疑似密钥在日志中脱敏；门控套件必须重置继承的 `AGENT_STEWARD_GATE_ALLOW_PATHS` / `AGENT_STEWARD_CHILD_RUN` 以保持确定性（PL-84） |
| 无重叠 | 每个任务一个锁文件；第二次启动立即退出并记录 `skipped` |
| 起飞前检查 | `beforeScript`；非零退出将 `preFlight` 标记为失败 |
| 质量门 | 成功运行后执行 `qualityGate`；非零退出将运行转为错误 |
| 收机后检查 | `afterScript`；非零退出会被报告，但不会改写成功结果 |
| 日志 | 每个任务在 `logs/` 下追加写入日志 |
| 历史 | 以 `--start` 和 `--finish` 调用记录器 |

**Prompt 编码（PL-139）。** prompt 文件以 UTF-8（Windows 带 BOM，因为 PowerShell 5.1 需要它才能正确解码西里尔字母）写入，并由包装器通过 `Get-Content -Raw -Encoding UTF8` 读取（`core/ps-wrapper.ts`）。在 PowerShell 控制台打印 prompt 或通过 `Win32_Process.CommandLine` 观察到的乱码可能是终端代码页造成的假象，并不意味着文件已损坏——请通过按 UTF-8 读回验证。

**门控输入和工作区快照。** 带 `qualityGate` 的任务在创建时存储门控命令、prompt 和超时的哈希（`core/gate-integrity.ts`，`gate-snapshots/*.json`）；门控运行前，两个包装器都会验证该哈希，不匹配时故障安全关闭（G-1.2）。**PL-25：** 在任务运行期间，并行代理可以编辑 `src/` 而不提交，这曾使启动时的 lint 呈绿色，而收机后的门控因他人未提交的代码而失败。包装器现在还会在任务开始时捕获工作区快照——`HEAD` 加上对守卫路径的 `git status --porcelain --untracked-files=no`——写入同级 `*.worktree.json` 文件，并在门控前立即验证。默认守卫路径为 `src`、`test-*.mjs` 和 `test-docs.mjs`（ST-61.1）：根测试定义了门控本身，因此在 `--start` 之后编辑它们被视为替代门控并故障安全关闭。它们可通过 `AGENT_STEWARD_GATE_GUARD_PATHS`（分隔符 `|` 或 `;`）完全替换，而 `AGENT_STEWARD_GATE_ALLOW_PATHS` 排除任务自己声明的文件。如果运行期间 `HEAD` 或受保护的 working tree 发生变化，门控会被跳过，运行被标记为错误并带有明确消息指明变更的路径（ST-61.2）；非 git 目录不受保护。
这防止绿色门控为另一个任务更改的代码或测试背书。

**统一的 lock-令牌格式（B6）。** Node（`src/core/lock.ts`）、PowerShell
（`src/core/ps-wrapper.ts`）和 bash（`src/core/wrappers/bash.ts`）使用同一套
所有者记录格式：`<pid>-<iso>`（Node 额外添加 `-<uuid>` 以保证令牌唯一性）。
三方均兼容旧格式：`<iso>|<pid>`（legacy PowerShell）、`<pid>-<epoch>-<uuid>`
（legacy Node）以及 bash pid-文件中的裸 `<pid>`。通用解析器——Node 中的
`parseLockToken()`、PS 中的 `Get-LockOwnerPid`、bash 中的 `parse_lock_pid`——
在验证 `<pid>-…` 之前会先解析 legacy `<iso>|<pid>`：此前 ISO 中的年份会被
误当作 PID，导致活着的 lock 被挤出。在 `<lock>.d` 目录之前，bash 会检查
Node/PS 的文件型 lock，若其所有者仍然存活则不启动任务。`test-lock-format.mjs`
用于双向验证解析器及互操作性。

**将 `.lock.d` 目录驱逐（B7）。** 插件启动时，`LockManager.initialize()`
读取 `<task>.lock.d/pid` 中的所有者，使用与 `.lock` 相同的解析器，并且在进程存活期间不触碰该目录——即使它已存在超过 24 小时（`timeoutSeconds: 0` 的任务可以合法地长时间运行）。年龄仅作为回退：缺少 pid 文件的目录或 PID 已死亡的目录，会通过原子的 `rename` 被驱逐到 `.stale-*`。测试为 `test-stale-lock.mjs`（保留存活 PID，死亡和无名 PID 被驱逐）。

Windows 使用 PowerShell 和 `.cmd` 快捷命令；POSIX 使用 bash。两个包装器均由模板生成，因此策略在各平台保持一致。

## 历史、指标与恢复

`history` 为每次运行存储一行：状态（`running`、`success`、`error`、`timeout`、`partial`）、开始/结束时间戳、耗时、错误文本、tokens、cost、model、pre/post-flight 结果、链式下一个任务、workspace 和 tool 限制。
`metrics` 保存每个任务的计数器和总计。

Usage（tokens/cost）解析在两种 recorder 模式下均适用：显式 wrapper 参数优先；当其为 `-` 时，recorder 会解析日志尾部（`parseUsageFromLog`），使用作为最后一个参数传入的日志路径。这适用于 `--finish`（第 12 个参数）以及旧的 `--start` 之前模式（第 11 个参数，B10）；日志缺失或不可读时会降级到下一个数据源，而不是使记录失败。许多 OpenCode 提供商（例如 hy4-flash-free 和本地 Ollama）完全不输出 usage 行，因此仅靠 `parseUsageFromLog` 会使 tokens 保持为零。在这种情况下，`core/opencode-usage.ts` 以只读方式读取 OpenCode 自身的 SQLite 数据库（`~/.local/share/opencode/opencode.db`，可通过 `OPENCODE_USAGE_DB` 覆盖），并在运行前后 ±2 s 窗口内对 `message.data` 中的 assistant-message `tokens`/`cost` 求和，并可按任务工作目录进行限制。`record-history.ts` 仅填充仍然缺失的字段，并发出 `usage.from_opencode_db` 结构化事件；数据库缺失或处于锁定状态时会被忽略。离线工具面测量位于 `core/usage-surface.ts`：它接受注入的 tokenizer（测试使用 `gpt-tokenizer`），因此 34-tool 注册表报告的大小是真实的 token 计数，而非字符启发式估算。当上述所有数据源均未报告 usage 时，`resolveUsageWithOfflineFallback` 会运行 `estimateRunUsage`（prompt + 日志尾部，约每 token 4 个字符），并以 `usage.offline_estimate` 事件记录结果；真实值永远不会被覆盖。

如果主机或机器在运行过程中宕机，该行会停留在 `running` 状态。在下一次插件激活时，`db/recovery.ts` 会将过期的 `running` 行标记为 `error`，因此 UI 永远不会显示永久处于 running 状态的任务。

History 受保留策略约束：`settings.json` 中配置 `history.retentionDays` 和
`history.maxRecords`（默认值 30 / 5000，`0` 表示禁用）。清理每天至多运行一次，
在插件启动时执行（`core/retention.ts`），仅通过 `db/history-repo.ts` 中的
`pruneHistory` 删除已完成的记录，随后由 `PRAGMA incremental_vacuum` 释放空间。
`metrics` 中的聚合数据永不清理。周期分析（按天分桶、成功率、token 数、成本、
矩阵/模型明细）由 `core/analytics.ts` 计算，并以 `get_analytics` /
`GET /api/analytics` 暴露；仪表盘渲染 14 天区块，`GET /api/history/export`
提供 CSV/JSON 导出。

## 成本控制和工具接口

3.10/3.11 的工作在**不改变执行语义**的前提下，降低了 agent 的 token 账单：

- **工具配置档案**（`src/core/tool-profile.ts`）：`core` 暴露 11 个工具
  （`schedule_task`、`update_task`、`list_tasks`、`delete_task`、`run_task_now`、
  `get_history`、`get_task_logs`、`dry_run`、`get_dashboard_info`、`backup_db`、`emit_event`），
  `admin` 增加 9 个高级/管理类工具，`all` 暴露全部 34 个。
  `AGENT_STEWARD_TOOL_PROFILE` 用于选择档案，
  `filterToolSpecsByProfile` 在注册时应用该档案。17 个"厚"schema
  键（`matrix`、`guards`、`dependsOn`、`retry*`、`nextTaskOn*`、
  `watch*`、`git*`、`activeDays`、`windowPolicy`、`runWhenLoggedOff`、
  `sessionMaxRuns`、`workspaceId`）仅在 `schedule_advanced` /
  `update_advanced` 上声明，每个 core-profile 请求可节省约 4.5k tokens。
  - **QA-PORT-4 / PL-129 — core 档案中的事件驱动任务**：`mcpEvent` 是
    `coreScheduleTaskSchema` 的短字段，因此 core 档案中的 `schedule_task` 可以创建
    `triggerType: "mcp-event"` 任务，而 `emit_event` 是 core 工具，可触发其订阅者。
    其余高级字段（`nextTaskOnSuccess` 链、matrix/DAG/重试/窗口策略）仍位于
    `admin` 档案中的 `schedule_advanced` / `update_advanced`（或需要
    `AGENT_STEWARD_TOOL_PROFILE=all`）。`tool.error.mcpEventRequired` 现在仅表示
    事件名称本身被省略。
- **紧凑历史记录**：`get_history` 配合 `compact: true` 将 `error` 截断为 300
  字符，并显式添加 `…[truncated]` 标记。SQLite 行保持不变；
  `get_task_logs` 仍返回完整错误和日志。
- **用量回退**：日志解析 → 只读 OpenCode DB 查询 → 确定性
  `estimateRunUsage`（prompt + 日志尾部，约每 token 4 字符）。离线估算仅在
  没有其他来源提供 tokens 和 cost 时记录为 `usage.offline_estimate`；
  已有值永不被覆盖。
- **Token 效率 KPI**：`src/core/budget.ts` 中的 `tokenEfficiencyScore` 计算
  14 天分数 `(totalTokens − wastedTokens) / totalTokens × 100`，其中 `wasted`
  指 `error`/`aborted` 运行，另有 `scoreByModel`。它通过 `get_metrics`
  （MCP 和 RPC）暴露，并在仪表盘中展示。
- **预检与预算**：`dry_run` 模拟流水线（拓扑顺序、命令、cwd、角色、基于近期运行的
  估算），报告 `preflightSkipRiskWarnings` 和 `recommendModelForTask`，且不执行任何操作；
  `preflightScope` 在 `schedule_task` 之前验证 SCOPE 路径。`checkBudgetGate`
  在手动/工具/RPC 入口点以及 B-1.1（PL-125）之后的 OS-scheduler 包装器路径上
  阻止超额的每日/每周支出和每个任务的 `tokenBudget`。
  ST-121.1 新增 `evaluateInflightBudgetGate`：包装器看门狗和执行循环可以在运行
  中途停止运行并发出告警，而不仅阻止下一次运行。

每次运行的 `tokenBudget` 已在工具/RPC/手动和 OS-scheduler 路径上实现
（`evaluateTaskTokenBudgetGate`）。成本预测（`forecastSpend`，E-4.1）和 Grafana JSON
导出（`buildGrafanaDashboard`，E-4.2）已实现并通过 metrics 暴露。
`tokenEfficiencyScore` KPI（E-3.1）已计算并上报，但将该分数自动执行
为运行门槛仍属设计事项。账本 schema（`SCHEMA_VERSION=22`）在 `history` 和
`gate_outcomes` 的经济列中同时存储 `tokens`/`cost_usd`（ST-60.1）。

## Chains、重试与 DAG

运行结束后，recorder 会评估这三者：

- **Retries** — `retryCount`/`retryDelay` 配合重试状态文件，避免崩溃后无限循环。
  重试在 chains 和依赖项之前尝试。
- **Chains** — `nextTaskOnSuccess` / `nextTaskOnError` 精确启动一个后续任务。
- **DAG** — `dependsOn` 仅在每个依赖项的最新运行都成功时满足。对于 matrix 依赖，
  所有克隆都必须成功；父任务自身的聚合记录并不足够。

`selectDependentsToTrigger(taskName, definitions, history)` 是纯函数，
使规则保持可测试性。

**依赖完成是一个事件，而不是一次性的锁存器（PL-40）。** 每次依赖完成时，都会将其完成结果与依赖的最新记录进行比较。如果所有依赖当前都是成功状态，就会启动依赖任务——即使同一代中更早的一次运行已经启动过它。有两个父任务时，依赖任务可能会在每个父任务完成时各运行一次（例如 `T5` 在 `dependsOn: [T3, T4]` 下，`T3` 完成而 `T4` 仍成功时会运行一次，`T4` 完成时再运行一次）。这也适用于陈旧但成功的记录：旧的 success 仍然满足门槛。依赖任务自身的最新 `startedAt` 只有在新于最新的依赖 `finishedAt` 时才会抑制重新触发。不要跨代去重——`test-dag-latest-history.mjs` 已将其锁定。对于每个触发只严格运行一次的场景，请使用 `nextTaskOnSuccess` 而不是多父任务的 `dependsOn`。

## 矩阵构建

矩阵任务是模板，而不是可运行的任务：

1. `expandMatrixTask(parent)` 为每个工作区生成一个克隆：`<parent>-matrix-<workspace>`，每个克隆都有各自的 `workspaceId`、`matrixParentId`，以及应用了的工作区专属覆盖和文件触发器。
2. `runMatrix(parent)` 根据 `strategy`（`parallel`/`sequential`）和 `concurrency` 启动克隆；额外的克隆会等待在 `matrixQueue` 中，该队列持久化在父任务上。
3. 每次克隆完成后，记录器会调用 `advanceMatrixAfterClone`（排空队列或启动下一个顺序克隆）和 `finalizeMatrixIfComplete`。
4. `aggregateMatrixResults(parent)` 根据克隆历史推导 `success` / `error` / `partial` / `running` / `empty`。
5. `syncMatrixFamily(parent)` 在更新时比较现有克隆与全新展开的差异：缺失的克隆会被创建，变化的克隆会被更新，多余的克隆会被删除。最新运行处于 `running` 状态的克隆永远不会被改动。

父任务仅在操作系统调度器中注册为远未来的单次触发条目，以便通过名称寻址；它本身永远不会自行触发。

## 工作区

工作区是一个具名目录（通常是 git 仓库），具有 id、路径、可选的 remote 和颜色。工作区提供：

- 任务的工作目录（使用 `workspaceId` 而非 `workingDirectory`）；
- 矩阵目标（`matrix.workspaceIds`）；
- 工作区专属覆盖（`matrix.overrides`）；
- 仪表盘分组；
- 环境变量：显式的 `KEY=VALUE` 对，外加可选的 `.env` 文件（先加载，显式对优先），通过 wrapper 注入到任务运行中；看起来像密钥的键在日志中会被掩码。

路径在创建、更新和导入时都会进行校验：工作区必须指向已存在的目录。环境变量键必须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`；最多 100 对。

## 触发器

| 触发器 | 触发方式 |
| --- | --- |
| `cron` | 在转换后的调度表达式上由 OS 调度器触发 |
| `file` | chokidar 监视 `watchPath`；防抖后的变化会启动任务 |
| `git` | 轮询任务工作目录中的 `HEAD`；当新提交匹配分支/路径/忽略过滤器时运行 |
| `mcp-event` | `emit_event` RPC/工具匹配 server + event，并启动订阅者 |

Cron 表达式是标准的 5 字段格式。Windows 后端支持 `schtasks` 能够表达的子集；不支持的形状会在创建时以清晰的错误被拒绝，而不是静默漂移。

## 存储

所有内容都位于插件目录之下：

| 平台 | 路径 |
| --- | --- |
| Windows | `%APPDATA%\opencode\agent-steward`（旧的 `windows-scheduler` 会自动迁移） |
| macOS/Linux | `$XDG_CONFIG_HOME/opencode/agent-steward`（默认 `~/.config/...`） |

```
scheduler.db      SQLite database (WAL; схема версионируется через PRAGMA user_version)
logs/             per-task run logs
locks/            lock files
wrappers/         generated .cmd / .sh wrappers
prompts/          prompt files
env/              per-workspace env files (<task>.env), mode 0600 on POSIX
```

命名配置文件（Sprint 21）各自在
`<base>/profiles/<name>` 下拥有本树的副本（`default` 使用基础目录）。配置文件目录、
数据库、设置、日志、包装器和锁均按配置解析。

使用 `OPENCODE_SCHEDULER_DB` 覆盖数据库位置（测试使用）。使用
`OPENCODE_SCHEDULER_HOME` 在任何平台上覆盖整个插件目录（数据库、日志、锁、包装器、提示）。
配置选择使用 `OPENCODE_SCHEDULER_PROFILE` > `active-profile` 标记 > `default`。

模式演进是增量的：`applySchema` 在每个连接上运行 `CREATE TABLE IF NOT EXISTS`，并在
`PRAGMA table_info` 之后添加缺失的列，因此升级插件永远不需要手动迁移。`SCHEMA_VERSION`
（当前为 `19`）存储在 `PRAGMA user_version` 中；增量步骤位于 `MIGRATIONS`。

### 持久化运行状态（Sprint 36.1）

Sprint 36.1 新增 `runs` 和 `run_steps`，这是可恢复 DAG 执行的持久化层：

| 表 | 用途 |
| --- | --- |
| `runs` | 每次执行一行（`pending → running → passed/failed/cancelled`），包含 `task_name`、`parent_run_id`、`workspace_id`、`started_at`、`finished_at`、`metadata_json` |
| `run_steps` | 每步一行（`pending → running → passed/failed/skipped`），包含 `position`、`attempt`、`idempotency_key`、`started_at`、`finished_at`、`error`、`output_json`；按 `(run_id, step_name)` 唯一，随运行级联删除 |

`src/db/runs-repo.ts` 拥有状态转换并拒绝非法转换（`InvalidTransitionError`）。
失败的步骤可以显式重试（`retryStep`），这会递增 `attempt` 并将其恢复到 `running`。
这些表能够承受进程崩溃和重新连接，这是恢复（36.2）、幂等步骤（36.3）和死信队列（36.4）的前提。

`src/db/run-journal.ts`（Sprint 36.1.b）在执行步骤体之前和之后将每次转换写入磁盘：
`beginStepAttempt` 在步骤体运行前提交 `running` + `started_at`；`recordStepSuccess`/`recordStepFailure`
在步骤体运行后提交 `passed`/`failed`（以及 `finished_at`/`error`/`output_json`）。
高级封装 `runStepStatefully` / `runStepStatefullyAsync` 在这两次提交之间执行 `body`，
并传播其错误，同时仍然记录 `failed`。`recoverInterruptedSteps`
将进程崩溃后遗留的任何 `running` 步骤标记为 `failed`——保留 `attempt`，
因此下一次重试会得到 `attempt + 1`，而不会从 1 重新开始。
SQLite 以 WAL 模式运行，`synchronous = NORMAL`，因此已提交的转换能够承受 `kill -9`
（仅断电时可能丢失最后一个飞行中的提交）。

### 步骤租约（B12）

模式 v9 为 `run_steps` 增加了所有权：`owner_id`（执行进程的 `hostname:pid:startedAt`）
和 `lease_until`。`beginStepAttempt` 在提交 `running` 时写入这两项，租约提前
`STEP_LEASE_MS`（60 s）。`runStepStatefullyAsync` 每三分之一租约时间从 `unref` 定时器
续期租约；同步链在长时间工作前调用 `renewStepLease(runId, stepName)`。
`recoverInterruptedSteps` 仅最终化租约缺失（旧行）或已过期的 `running` 步骤——
活跃租约属于另一个进程，保持运行中。因此 `resumeRunSync` / `resumeRun` 在存在活跃租约时
拒绝继续；`recoverNow` 允许调用者将租约视为已过期（测试和延迟恢复）。
这防止了重启后的插件将活跃工作器的步骤标记为失败，以及重复运行同一步骤。

### 从中途恢复（Sprint 36.2）

`src/db/run-resume.ts` 在崩溃后继续运行。`run_steps.position`
（模式 v3）确定了线性链的顺序——同一事务中插入的步骤的 `created_at` 可能相同，
因此不能用于排序；在现有的 v2 数据库上，迁移会按插入顺序回填 `position`。
`(run_id, position)` 索引在迁移后创建，而不是在 `SCHEMA_SQL` 中：
在旧数据库上该列尚不存在，因此过早的 `CREATE INDEX` 会在 `ALTER TABLE` 步骤之前失败。
`findResumeStep` 返回第一个不是 `passed`/`skipped` 的步骤。
`resumeRunSync` / `resumeRun` 随后：

1. 恢复悬挂的 `running` 步骤（`recoverInterruptedSteps`），使崩溃的受害者以 `attempt + 1` 重试；
2. 跳过已经通过/跳过的步骤，且不调用其处理器；
3. 在产生任何副作用**之前**校验每个剩余步骤都有处理器；
4. 重新打开一个 `failed` 的 run（`reopenRun`，唯一允许的 `failed → running` 转换）；
5. 通过 journal 执行其余步骤，并将 run 最终化为 `passed` 或 `failed`。

结果会报告 `resumedFrom`、`resumedFromAttempt`、`executed`、`skipped`、`failedStep` 和 `error`。当 `stopOnError: false` 时，链在失败后继续执行，但 run 最终仍为 `failed`。这一点由 `test-run-resume.mjs` 覆盖，其中包括四步链中途真实的 `kill -9`。

崩溃路径每晚也由 `test-chaos-dag.mjs` 演练：子进程运行一条四步链，父进程在下一步提交 `running` 之后立即发送 `SIGKILL`，然后测试验证持久状态（`passed` 步骤未被触碰，受害者为 `running` 且 `attempt = 1`，后续步骤为 `pending`）、`PRAGMA integrity_check = ok`、恢复为 `failed` 且 `attempt = 1`，以及一次重试受害者（`attempt = 2`）且从不重新调用已完成步骤处理器的恢复。`.github/workflows/nightly.yml` 在 Windows 和 Ubuntu 上按计划运行它；本地执行 `npm run test:chaos`。

### 幂等步骤（Sprint 36.3）

`run_steps.idempotency_key` 在每个 run 内唯一：schema v4 会去重旧的重复行（保留首行，其余置空），并用部分唯一索引 `idx_run_steps_key_unique (run_id, idempotency_key) WHERE idempotency_key IS NOT NULL` 替换旧的非唯一索引。该索引在迁移中创建，位于去重之后——与 `position` 相同的排序陷阱。

`src/db/step-idempotency.ts` 暴露 `runStepOnce` / `runStepOnceAsync`：

1. 属于同一 run 中另一个步骤的键会被以 `IdempotencyConflictError` 拒绝；
2. 已 `passed`/`skipped` 的步骤会从 `output_json` **重放**——不调用 body，`attempt` 不增长，且副作用不会重复（`replayed: true`，`executed: false`）；
3. `failed` 的步骤会以 `attempt + 1` 重试，因此瞬时错误不会变成永久跳过；
4. `running` 的步骤，或第一个调用仍在 body 内时的同一键的第二次调用，会抛出 `StepInFlightError`——进程内的 `inFlight` 集合覆盖并行异步调用，唯一索引覆盖数据库；
5. 缺失的步骤会连同键一起创建，然后从 36.1.b 通过 journal 执行。

同一键可以在不同 run 中使用；`test-step-idempotency.mjs` 覆盖首次执行、从缓存重放（包括重连之后）、冲突、重试和并行的去重。

### 死信队列（Sprint 36.4）

每次尝试都失败的步骤并非瞬时错误：再次恢复 run 只会白白消耗一次尝试并掩盖真正的问题。schema v5 新增 `run_dlq`，即确定性失败步骤的持久队列：

| Column | Purpose |
| --- | --- |
| `run_id`, `step_name` | 哪个步骤被死信；随 run 级联删除 |
| `status` | `open → retried` 或 `open → discarded` |
| `reason` | `attempts-exhausted`（自动扫描）或 `manual` |
| `error`, `attempts` | 入队时刻失败状态的快照 |
| `resolved_at`, `resolution` | 条目被关闭的时间和方式（`manual-retry`、`discarded`） |

`src/db/run-dlq.ts` 提供：

1. `scanDeadLetters({ runId?, minAttempts = 3, limit })` 选择 `status = failed` 且 `attempt >= threshold` 的步骤，且仅入队新的条目。部分唯一索引 `idx_run_dlq_open_unique (run_id, step_name) WHERE status = 'open'` 使入队具备幂等性，因此重复扫描不会产生重复。
2. `retryDeadLetter(id)` 是手动重试：重新打开失败的 run，调用 `retryStep`（`attempt + 1`，步骤回到 `running`），并将条目以 `retried` 关闭，`resolution = manual-retry`。已关闭的条目不能重试或二次丢弃。
3. `discardDeadLetter(id, resolution = "discarded")` 在不触碰步骤的情况下关闭条目——run 保持 `failed`。
4. `listDeadLetters` / `countDeadLetters` 对仪表板（36.6）和指标过滤 `open` 或 `all`。

`retryDeadLetter` 调用 `reopenRun` 和 `retryStep`，二者各自开启自己的事务。因此 `withTransaction` 在事务已激活时会通过 `SAVEPOINT` 嵌套，从而让整个重试保持原子性，而不是以 `cannot start a transaction within a transaction` 失败。`test-run-dlq.mjs` 覆盖了阈值、幂等扫描、手动重试、丢弃、级联删除、重新连接以及 v4 → v5 迁移。

### GUI 中的死信队列（Sprint 36.6）

侧边面板通过 `src/core/dlq-api.ts` 暴露队列，这是一个细粒度 facade，负责规范化过滤条件（默认为 `open`，另有 `all`/`retried`/`discarded`）并限制上限，然后调用 `listDeadLetters` / `retryDeadLetter` / `discardDeadLetter`。RPC 方法 `list_dlq`、`retry_dlq` 和 `discard_dlq` 在 `src/rpc.ts` 中声明，在 `src/index.ts` 中处理；两个 mutation 分别审计为 `dlq.retry` 和 `dlq.discard`。`retry_dlq` 仅准备该步骤（reopen + `attempt + 1` + 条目关闭）——实际处理由后续 resume 执行，因此面板永远不会声称某步骤已经运行。UI 区块显示 open 计数、状态过滤、创建时间、run/step、原因、attempts、错误以及感知状态的行动；重试和丢弃都会请求确认，并通过同一 facade 刷新列表。`test-dlq-gui.mjs` 检查 RPC/GUI 接线、locale 一致性以及 facade 在临时 SQLite 数据库上的行为。

### 带上下文注入的暂停（Sprint 36.7）

持久化 run 模型新增一张表 `run_injections`（`SCHEMA_VERSION = 7`，迁移步骤 7），包含列 `id`、`run_id`（从 `runs` 级联删除）、`step_name`、`kind`（`comment` / `file` / `artifact`）、`content`、`author`、`metadata_json`、`created_at`、`consumed_at`、`consumed_by_step`、`consumed_attempt`，以及索引 `idx_run_injections_run(run_id, created_at)` 和局部索引 `idx_run_injections_pending(run_id, step_name) WHERE consumed_at IS NULL`。

run 可以在步骤之间暂停：`RunStatus` 新增 `paused`，转换关系为 `pending → running/paused/cancelled`、`running → paused/passed/failed/cancelled`、`paused → running/passed/cancelled`。`pauseRunRecord(id)` 设置 `paused` 但不填充 `finished_at`。位于 `src/db/run-context.ts` 的 `pauseRun(runId, input)` 要求存在且非终态的 run，且当前没有处于 `running` 的步骤，会处理第一个未完成的步骤（或显式指定的 `stepName`），拒绝已完成/缺失的目标，并为每个提供的 payload 存储一条注入（`comment`、带 path/content/title 的 `file`、带 name/content 的 `artifact`）。写入时会对密钥进行脱敏：`redactSecretsInText` 覆盖文本/comment/file 内容，递归的 `redactValue` 配合 `SENSITIVE_KEY_RE` 将敏感 JSON 键（`*TOKEN*`、`*SECRET*`、`*PASSWORD*`、`*API_KEY*`、`*CREDENTIAL*`、`*AUTH*`，...）的整个值掩码为 `***`。单条注入的上限为 `MAX_INJECTION_CONTENT`（100 kB）。

`listRunInjections(runId, { pendingOnly })` 按创建时间返回历史，暴露 author、掩码后的内容和消费状态。`pendingInjectionsForStep(runId, stepName)` 返回尚未被消费的、针对该步骤的注入。

`StepHandler` 现在接收 `(step, context: StepContext)`，其中 `StepContext.injections` 保存该步骤的注入。`resumeRunSync` / `resumeRun` 在执行每个步骤前传递这些注入，并在步骤成功后调用 `consumeInjections(ids, stepName, attempt)` 以恰好消费一次（重试会保留它们供下一次尝试使用）。`finalize` 调用 `consumeOrphanInjections`，使针对已完成步骤的注入在历史中不再显示为 pending，并支持 `paused → passed`（当没有剩余步骤时）。`ResumeResult` 新增 `injected: string[]`。`test-run-context.mjs` 覆盖 schema v7、开始前的暂停 / 步骤之间的暂停 / 显式指定目标、带密钥掩码和 author 可见性的 comment + file + artifact、resume 时的单次消费、重复 resume 不重复投递、无上下文的暂停、验证错误（缺失/已完成/running 目标、终态 run、没有未完成的步骤、空 path、artifact 缺少内容、内容过大）、异步 resume 以及 run 删除时的级联删除。

### GUI 中的暂停与恢复（Sprint 36.8）

`src/core/run-panel-api.ts` 是持久化运行的 GUI 侧门面。`listRunPanel({ filter, limit })`
接受 `active`（pending/running/paused/failed）、`all`，或具体的运行状态，将 limit 归一化为 1..100，
并返回紧凑的 `RunPanelRun` 条目：状态、进度（`doneSteps` / `totalSteps`）、首个未完成的
`currentStep` 及其稳定的 `anchor`、最多 20 条上下文注入（内容预览截断为 500 字符，含作者、
时间戳、消费方）以及待处理注入的数量。`active` 也会用于面板徽标。

`pauseRunPanel(runId, { comment, author, stepName? })` 委托给 `pauseRun`，返回
`{ success: false, error }` 而不是抛出异常，以便 GUI 在按钮旁显示数据库错误。
`resumeRunPanel(runId)` 仅准备运行：它接受 `paused` 或 `failed`，调用 `reopenRun`（状态变为
`running`），并从 `findResumeStep` 返回下一个未完成的步骤。实际的步骤执行仍由 `resumeRun` /
DAG 执行器完成；门面绝不假装某个步骤已执行。

RPC 方法 `list_durable_runs`、`pause_durable_run` 和 `resume_durable_run` 在
`src/rpc.ts` 中声明，在 `src/index.ts` 中实现，并作为 `run.pause` / `run.resume` 接受审计
（目标为运行 ID）。`src/server.ts` 仪表盘中的 «⏯️ Запуски DAG» 区块渲染运行列表，包含状态筛选、
进度、当前步骤锚点链接、评论输入框、带确认的暂停/恢复按钮、当前步骤为 `running` 时的暂停阻塞
加警告，以及含作者和消费方的上下文历史。ru/en/zh/tr 四种语言保持同步。`test-pause-gui.mjs` 验证
RPC 契约、语言一致性、当前步骤/进度输出、带掩码评论和作者的暂停、active/paused 筛选、恢复准备、
重复恢复的拒绝、通过 `resumeRun` 端到端传递评论、正在运行步骤的拒绝、失败运行的恢复以及列表
限制。

## 接口

| 接口 | 受众 | 入口 |
| --- | --- | --- |
| Agent tools | AI agent | 通过 `ctx.tool.transform` 注册的 34 个工具 |
| Agent skill | AI agent | `skills/scheduled-job-best-practices` |
| RPC | 侧边栏 GUI | `src/rpc.ts` 契约，63 个方法 |
| Web 仪表板 | 人类用户 | `src/server.ts` |
| Web dashboard | 人类用户 | `startDashboardServer`（localhost，随机/固定端口） |

## 本地化

用户可见文本位于扁平 JSON 目录中：`locales/ru.json`（回退）、
`locales/en.json`、`locales/zh.json` 和 `locales/tr.json`（A-5.1）。四个目录都包含相同的 941 个
键。键使用点分隔，并按界面分组 —
`gui.*`、`notify.*`、`tool.*`、`dryRun.*`、`matrix.*`、`schedule.*` — 所有目录必须具有相同的
键集且值非空。

`src/i18n.ts` 一次性加载目录并缓存它们。它提供 `t(key, params)`、
`setLocale(locale)`、`messageIn(locale, key)` 和 `hasKey(key, locale)`。查找顺序为
当前语言 → `en` → `ru` → 键本身，因此缺失的翻译永远不会渲染为空字符串。
`locale` 设置（默认 `auto`，跟随 OpenCode 界面语言；`ru`/`en`/`zh`/`tr` 为显式选择）立即生效，
无需重启 OpenCode。
`auto` 在 GUI 中通过 `ctx.locale.locale()` 解析，并使用 BCP 47 前缀映射
（`zh-CN` → `zh`，`en-GB` → `en`）；解析后的值作为 `uiLocale` 发送给服务器，因为服务器进程
无法看到窗口。侧边栏 GUI 在构建时通过 `registerCatalog` 内嵌目录，因为 webview 包在运行时无法
读取包文件。

模板子集刻意保持小巧且无依赖：

- `{name}` — 插值；调用方格式化值（时长、金额、日期）。
- `{count, plural, one {…} few {…} many {…} other {…}}` — 通过
  `Intl.PluralRules` 实现当前语言的复数形式（`ru` 使用 one/few/many，`en` 和 `tr` 使用
  one/other，`zh` 仅使用 `other`）。

规则：

- 用户可见消息是目录中的完整短语，包括标点；永远不要拼接翻译片段；
- 数据库中存储稳定代码，而非本地化文本；在渲染时翻译；
- agent 工具描述、schema 和 API 载荷保持英文；`console.*` 诊断保持俄语；
- 每个新键都要添加到所有目录。`test-docs.mjs` 强制键集一致性和非空值；
  `npm run test:en`、`npm run test:zh` 和 `npm run test:tr` 在 `en`/`zh`/`tr` 下重放所有套件，
  CI 会运行它们。`OPENCODE_SCHEDULER_LOCALE` 仅用于测试和服务的初始语言覆盖 — 它不是面向用户的
  设置。

## 安全模型

- 仪表盘**没有任何身份认证**，且绑定到 localhost。请勿对外暴露。
- **仪表盘源码信任（QW-13）：** 每个 `/api/*` 请求（除 HMAC 认证的 `/api/hooks/*` 外）都必须来自仪表盘本身：浏览器 `Origin` 仅在主机名是 loopback 名称**且**端口等于仪表盘实际监听端口（或服务器启动前插件的标准端口之一）时才被接受。由无关的本地开发服务器（例如 `http://localhost:3000`）提供的页面再也无法读取 `/api/export-db`、历史或设置，也无法触发 `/api/run`。缺少 `Origin` 的请求（curl、进程内 fetch）改用 loopback `Host` 进行检查，这也阻断了 DNS 重绑定。`X-Scheduler-Client` 仅作为补充：伪造的该头部绝不会救回外来的 Origin。`test-dashboard-trust.mjs` 覆盖纯谓词以及真实的 200/403 响应。
- **仪表盘 XSS 加固（B3）：** 所有动态值在到达文本或属性上下文之前都会先经过 `esc()`；它会转义 `&`、`<`、`>`、`"` 和 `'`（旧的 `div.innerHTML` 技巧会保留引号）。`GET /` 还会发送 `Content-Security-Policy: default-src 'none'; script-src 'nonce-…'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'`。两个内联脚本都带有每次响应的 nonce（16 个随机字节，base64）。`test-dashboard-xss.mjs` 从已提供页面中提取随附的 `esc()`，并在文本、`title=` 和 `data-*=` 上下文中检查引号/尖括号载荷，同时检查 nonce/CSP 的一致性。
- 任务定义是**代码**：提示词、hooks、Quality Gates 和 wrappers 都以你的用户权限执行。创建任务应像授予 shell 访问权限一样谨慎。
- `allowedTools` / `deniedTools` 在**运行 wrapper 层面强制执行**（Sprint 29.2）。每次 `opencode run` 之前，wrapper 通过 `OPENCODE_CONFIG_CONTENT` 传递 `permissions` 规则：`deniedTools` 被映射为对应 OpenCode 动作的 `effect: "deny"`（`shell`、`edit`、`glob`、`grep`、`webfetch`、`websearch`、`question`、`subagent`、`skill`），而 `allowedTools`（如果已指定）还会额外拒绝列表中未包含的每个动作。不写入任何配置文件，因此项目级的 `opencode.jsonc` 得以保留，同一 workdir 中的并行任务也不会互相竞争。wrapper 传递 `--auto`，以便非拒绝的权限自动批准。`allowedTools`/`deniedTools` 元数据仍会记录在历史中以供审计。
- **默认策略（`src/core/permissions.ts`）：** 基线是 `permissions.defaultPolicy` —— `hybrid`（默认）拒绝 `shell` 和 `question`，同时允许 read/edit/glob/grep/subagent/skill/webfetch/websearch；`secure` 仅允许 read/glob/grep/skill；`legacy` 允许一切（1.5.x 行为）。任务 `legacyShell` 在 `hybrid` 下重新启用 `shell`；`deniedTools` 仍然优先。策略拒绝会作为 `tool.blocked` 审计，`reason: "default-policy"`，每个 wrapper 在运行前记录 `policy=<name>, denied=<actions>`。
- **被阻止工具的审计（Sprint 29.4）：** 保存任务定义时，`recordTaskToolBlocks()` 会为 `deniedTools` 中的每个条目写入一条 `tool.blocked` 审计事件（`target` = 任务名称，`details.tool` = 工具，以及 `allowedTools`、`deniedTools` 和 `reason`）。在白名单模式下，一条 `tool: "*"` 的事件记录所有未列出的工具都被拒绝。该事件在创建和更新时都会发出，因此修改任务策略也会改变已审计的细节。由于 wrapper 将 `opencode` 作为外部进程运行，插件无法在运行时观察到单个被阻止的尝试；审计反映的是已执行的策略，而不是每次拒绝。
- 任务提示词、hooks 和 Quality Gate 脚本是**纯文本**，以你的用户权限执行；只有 secrets（位于 `secrets.json`，AES-256-GCM）会被加密。Workspace `env` 可以引用 secrets 为 `${secret:NAME}`；值在日志、历史和审计中均会被掩码。创建任务应像授予 shell 访问权限一样谨慎。
- secrets 以加密形式存储在 `<PLUGIN_DIR>/secrets.json`（AES-256-GCM），配有一个 32 字节的密钥文件 `secrets.key`（POSIX 下 mode 0600；Windows 下使用 ACL 移除继承并仅授予当前用户，创建时由 `icacls` 应用，1.5.5 之前创建的密钥在读取时重新应用）。Workspace `env` 可以引用它们为 `${secret:NAME}`；值在运行时替换，并在日志、历史和审计中掩码。
- Workspace 路径会经过验证，但 hooks 不会被沙箱隔离：只从你信任的仓库中调度作业。

### 权限模型

有效策略按以下顺序解析（后者优先）：

1. `permissions.defaultPolicy` — 基线：`hybrid`（默认，无 `shell`/`question`）、`secure`（只读）或 `legacy`（允许一切，1.5.x 行为）。
2. 任务 `legacyShell` — 仅在 `hybrid` 下重新启用 `shell`。
3. 任务 `allowedTools` — 若存在，则未列出的所有操作均被拒绝；显式列出的操作可以覆盖策略拒绝。
4. 任务 `deniedTools` — 始终被拒绝，且优先于 `allowedTools`。
5. 生成的 `OPENCODE_CONFIG_CONTENT` — 通过包装器环境变量传入；不写入任何文件，项目配置保持不变。
6. 项目 `opencode.json(c)` 和系统配置 — 由 OpenCode 合并；更近或系统级的配置可以削弱任务级拒绝（见下方限制）。
7. `--auto` — 自动批准剩余的一切，因此无人值守运行不会被交互式提示阻塞。

当 `allowedTools` 允许清单非空时（例如一个仅 shell 的任务，`allowedTools: ["shell"]`），安全的只读操作 `read`、`glob`、`grep` 和 `skill` 也始终允许 — 即使是在仅 shell 的任务中，子代理也可以读取代码并加载仓库技能；只有显式的 `deniedTools` 条目才能拒绝它们。

两个包装器使用的工具映射：

| 任务工具 | OpenCode 操作 |
| --- | --- |
| `bash`, `shell` | `shell` |
| `write`, `edit`, `apply_patch`, `remove` | `edit` |
| `glob`, `grep`, `webfetch`, `websearch` | 同名 |
| `question`, `subagent`, `skill` | 同名 |

Hooks、Quality Gates 和包装器脚本不属于本模型：它们以用户的权限在代理之前或之后运行，且不受工具策略过滤。

### 权限执行 — 已知限制（spike 29.1 发现）

- `opencode run` CLI（v2.2.3）仅支持 `--auto`（自动批准非拒绝的权限）。**没有** `--allow-tool` / `--deny-tool` CLI 标志，因此无法通过参数传递任务级限制。执行是通过生成任务级配置并经由 `OPENCODE_CONFIG_CONTENT` 传入完成的。
- 任务级配置除 `permissions` 外还包含 OpenCode `policies`（`action: "tool.use"`，`effect: "deny"`，CR-32）作为硬拒绝层：每个被拒绝动作输出一条 `<action>:*`（包括 `subagent:*`）；当 `skill` 被拒绝时，同时输出 `skill.use` 的 `*` 和 `*:*`（MCP 技能 ID 为 `<server>:<skill>`）。OpenCode 在代理/会话权限规则和已保存批准之后应用这些顶层策略，因此代理或项目配置无法重新允许被拒绝的动作——但也不会限制已允许的动作。
- OpenCode 会从当前目录向上合并到文件系统根目录的 `opencode.json(c)`。项目级 `opencode.jsonc` 仍可添加或削弱**已允许**的规则（最后匹配的规则胜出，合并时更近的目录胜出）。系统配置（`/etc/opencode`、`%ProgramData%\opencode`）覆盖项目配置；外部管理的（控制台/系统）策略层不在本插件范围内。
- 嵌套代理调用（子代理）使用其**自身**的权限，而不是父任务的子集。拒绝 `subagent` 的任务会阻止启动子代理（`tool.use subagent:*` 作用于该进程中的任何代理会话），但已启动的子代理不会受父任务其余允许集的限制——子代理权限不与父规则求交。
- Hooks、Quality Gates、包装器脚本和执行器进程命令以宿主机用户权限在工具策略之外运行；包装器不拦截被拒绝的工具调用。**受管系统级 `policies`** 的安装仍属于外部 OpenCode/控制台职责；插件仅通过 `OPENCODE_CONFIG_CONTENT` 提供硬拒绝 `policies`。
- QW-6 辅助函数保持诚实边界：上下文预算/摘要默认是确定性启发式，Tier-0 seam `summarizeContextWithLocalModel` 需要调用方显式注入 `invoke` 并在缺失/出错时确定性回退（没有内置网络/模型）；相似运行/记忆搜索为进程内 TF-IDF cosine（无 sqlite-vec/嵌入）；文件/环境 glob 检查（`checkFilePathPermission`、`checkEnvPermission`）deny 优先并在进程内记录分析；端口/协议检查（`checkPortPermission`、`checkProtocolPermission`）补齐 SE-1.2；`executeInSandbox` 组装加固的 Docker argv，并在 `network=none` 下存在 `allowedDomains` 时抛出错误（egress 代理由外部提供），真实容器 smoke 仍需运行中的 Docker daemon；`injectSecretAtRuntime` 的临时值仅保留在进程内存并带 TTL，不落盘；`resolveSecretFromBackendAsync` 通过调用方注入的 `fetch`/env 实现 Vault KV v2、GCP Secret Manager 与 AWS Secrets Manager（SigV4），同步 `resolveSecretFromBackend` 对云后端仍诚实拒绝；DX-1.1 提供 `generateDebugTrace`/`debugStep`/`replayRun`/`diffReplays`/`startInteractiveDebugger`，DX-1.3 提供 `setupDevEnvironment`/`generateFixtures`/`enableChaosMode`/`startHotReload`，AU-1.1 提供 `prepRelease`/`generatePostDraft`/`submitToListing`/`checkDNSAndIndexing`；实时 DNS/search-console/listing 调用需要注入回调，所有者操作保持手动。
- QW-3 传输与 checkpoint：`createTelegramPollingTransport` 通过调用方注入的 `fetch`/设置执行 `getUpdates`，先推进 `offset` 再交给处理器，且只有显式 `start()` 才开始轮询；`verifyTelegramWebhookSecret` 以常量时间比较 webhook 密钥。公开的 webhook HTTP 路由与真实 Telegram 轮询仍需要外部服务器/令牌。`git-checkpoint` 辅助函数（`createCheckpoint`、`listCheckpoints`、`autoCheckpoint`、`resetToCheckpoint`、`cleanupOldCheckpoints`）位于 `worktree.ts`；`autoCheckpoint` 默认跳过 linked worktree，调度器 cron 的自动 checkpoint 接线尚未接入。

## 扩展点

| 目标 | 从哪里开始 |
| --- | --- |
| 新的 OS 后端 | 在 `src/core/scheduler/` 中实现 `SchedulerBackend`，在 `index.ts` 中注册 |
| 新的触发类型 | 在 `schedulerCreateTask` 和包装器中添加 `triggerType` 分支 |
| 新的代理工具 | 添加 zod schema + execute 函数，在 `ctx.tool.transform` 中注册，添加 RPC 契约 |
| 新的仪表盘面板 | 扩展 `server.ts` 路由和 HTML 模板 |
| 新的矩阵策略 | 扩展 `task-transfer.ts` 中的 `MatrixConfig` 以及 `core/matrix.ts` 中的逻辑 |

## Mission runtime 与混合入口（已实现 ARCH-1.1–1.3）

> 状态：ad-hoc 入口已实现（AB-8）；internal 编排和 `gate_outcomes` 已实现（ARCH-1.1/1.2/1.3，ST-58）。代码中已实现的部分 — [CHANGELOG.md](../CHANGELOG.md)。

系统是混合的：内核（**mission runtime**）不知道 OS 调度器。调度器是入口适配器，注册是可选的。

### 入口类

| 类 | 入口 | 在 OS 中注册 | 实现 |
|---|---|---|---|
| Ad-hoc | `run_mission` / CLI `run` / GUI / RPC | 否 | 有：`core/mission.ts`（AB-8） |
| 内部 | chain / DAG / retry / escalation | 否 | 通过 runtime 实现：`backend.runTask` + 已注册任务的 force 标记，ad-hoc — `createAdHocRunContext`/`executeExecutionPlan`（ARCH-1.1） |
| Registered | cron / once / file / git / mcp-event / webhook | 是（cron/once） | 有：`core/scheduler/*`、`file-watcher`、`git-trigger`、`integrations` |

### 对象

| 对象 | 内容 | 表 |
|---|---|---|
| 任务 | 目标 + scope + gate 规格 + safety + 预算 | `runs` metadata (AB-8)；`missions` 模板 — 计划 38 |
| 子任务 | 任务模板 + 触发器 | `tasks`（已存在） |
| 运行 | durable 执行：步骤、尝试、判定 | `runs` / `run_steps`（已存在，SCHEMA_VERSION 20） |
| 关卡结果 | 判定 + provenance + 经济 | `gate_outcomes` 已实现（ARCH-1.2/1.3，ST-60.1：`tokens`/`cost_usd`） |

### 执行路径（目标）

```
вход → intake (gate + safety → политика + бюджет) → createRun(trigger_kind)
     → planner → [route → context compile → execute → GATE]* → artifact → report
```

现有的调度器路径（`wrapper → opencode run → record-history → history`）
保留以维持向后兼容性，并已接入 runtime：`recordRegisteredRun`
创建 durable-run，而 `writeGateOutcome` 将门禁结果写入 ledger（ARCH-1.1/1.2，ST-58）。

### 可复用部分

- 持久化状态：`db/runs-repo`、`run-journal`、`run-resume`、`step-idempotency`、`run-context`。
- 路由：`core/router/rules|dispatch|escalation|planner`、`db/capability-repo`。
- 权限与密钥：`core/permissions`、`core/secrets`（scoped 注入）。
- 遥测：`core/otel`、`core/prometheus`、`core/structured-log`。
- 带注入的暂停：`db/run-context` + `core/run-panel-api` → approval 门禁的基础。
- Scaffolding 的检索：来自 `notification_embeddings` 的 bag-of-words 方法。
