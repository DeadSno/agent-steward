# 功能特性

Translations: [English](FEATURES.md) · [Русский](FEATURES.ru.md) · [中文](FEATURES.zh.md) · [Türkçe](FEATURES.tr.md).

一份完整的调度器能力清单，包含示例以及实践中真正重要的注意事项。

- [Scheduling](#scheduling)
- [Execution policy](#execution-policy)
- [Orchestration](#orchestration)
- [Multi-repository workspaces](#multi-repository-workspaces)
- [Profiles (multi-project)](#profiles-multi-project-sprint-21)
- [Workspace environment variables](#workspace-environment-variables-sprint-21)
- [Observability](#observability)
- [Management](#management)
- [Agent interface](#agent-interface)
- [Platform support](#platform-support)
- [Limits and non-goals](#limits-and-non-goals)
- [Local models and day-gate](#local-models-and-day-gate)
- [Documentation site (GitHub Pages)](#documentation-site-github-pages)
- [Site deployment: GitHub Pages and custom domain](#site-deployment-github-pages-and-custom-domain)

## 排程

### Cron 排程

五字段 cron：`minute hour day-of-month month day-of-week`。所有字段均支持列表、区间和步进（`0 8-10,18 * * 1-5/2`），支持月份和星期名称（`0 9 * * MON-FRI`），支持 `@every` 简写（`@every 15m`、`@every 2h`、`@every 1d`），`L` 表示月末，`d#n` 表示第 n 个星期几（`0 9 * * FRI#3`）。

| 模式 | 示例 | 含义 |
| --- | --- | --- |
| 每 N 分钟 | `*/15 * * * *` | 每 15 分钟 |
| 固定时间 | `0 9 * * *` | 每天 09:00 |
| 工作日 | `30 8 * * 1-5` | 周一至周五 08:30 |
| 每月 | `0 3 1 * *` | 每月 1 号 03:00 |
| 月末 | `0 3 L * *` | 每月最后一天 03:00 |
| 第 n 个星期几 | `0 9 * * FRI#3` | 每月第三个星期五 09:00 |
| 简写 | `@every 15m` | 每 15 分钟 |

Windows 后端将简单的 cron 表达式转换为系统 Task Scheduler 原生触发器。`schtasks` 无法表达的表达式（`L`、`#`、复杂列表）或时区非系统时区的任务，将注册为轮询模式：操作系统任务每分钟唤醒包装进程，由 `schedule-gate` 决定是否运行 agent。

### 一次性运行

`triggerType: "once"` 会在特定时刻精确运行一次任务。使用 `runAt`（ISO-8601，或本地日期字符串，如 `2026-11-13 22:40`）或 `delaySeconds`（从现在起延迟）：

```json
{
  "name": "deploy-once",
  "triggerType": "once",
  "runAt": "2026-11-13T22:40:00+03:00",
  "prompt": "Deploy the current main branch."
}
```

```json
{ "name": "remind-later", "triggerType": "once", "delaySeconds": 3600, "prompt": "..." }
```

`runAt` 优先于两者同时存在的情况。`schedule` 将被忽略。一次性任务会
以原生方式注册（Windows `schtasks /sc ONCE`、Linux `at`、macOS launchd 清理
代理），在插件重启后不会重复执行，且无法与矩阵结合使用。

> **Windows 区域设置说明。** `schtasks /sd` 仅接受当前 Windows 区域设置格式
> 的日期。插件会从 PowerShell 读取 `(Get-Culture).DateTimeFormat.ShortDatePattern`
> 和 `(Get-Culture).Name`，并使用该区域设置渲染日期（包括 `MMM`/`MMMM` 月份
> 名称）；硬编码的 `DD.MM.YYYY` 仅作为回退方案。

> **秒级精度（QW-14.3）。** `schtasks /st HH:MM` 和 `at -t YYYYMMDDHHMM` 的
> 精度为分钟级，因此 Windows/Linux 上的 `runAt` 若包含非零秒数，可能最多提前
> 59 秒触发。macOS 的 launchd 使用 `StartCalendarInterval.Second` 加纪元守卫，
> 因此会精确遵循指定的秒数。

### 会话连续性

每个计划任务可以启动一个新的 OpenCode 会话（`new`，默认值）、复用存储在该任务
中的持久化会话，或继续最新的会话（`last`，对应 `opencode --continue`）。在任务
中设置 `session`；对于 `reuse`，`sessionId` 会自动生成并随任务定义一起存储——
它绝不会从用户输入中接受，也不会以纯文本形式导出。

```json
{
  "name": "nightly-analyst",
  "schedule": "0 3 * * *",
  "session": "reuse",
  "sessionMaxRuns": 10,
  "prompt": "Refresh the analysis."
}
```

- `session`：`new`（默认）、`reuse`（传入 `--session <id>`）、`last`（传入 `--continue`）。
- `sessionMaxRuns`（仅 `reuse` 可用）：复用会话在被删除（`opencode session delete`）并启动新会话之前还能存活多少个运行次数。未设置/0 表示无限制。
- `sessionId` 按机器/配置文件设置。内部运行计数（`sessionRunCount`）永远不会导出。
- 缺少会话字段的旧导出/导入文件会按 `new` 导入。

### 时区与启动窗口

- `timezone` — 每个任务的 IANA 时区（例如 `Europe/Moscow`）。`nextRun`/`prevRun`、
  试运行的下次运行估算以及 gate 都在该时区中评估 cron；已处理夏令时切换
  （不存在的春季前移时间会被跳过）。
- `notBefore` / `notAfter` — 每日启动窗口，格式为 `HH:MM`（可跨越午夜，
  例如 `22:00`–`06:00`）。在窗口之外触发的运行会被 **推迟**，直到窗口开启
  （通过 defer-file 一次），而不是被跳过。
- `activeDays` — 允许的星期几 `0`=周日 … `6`=周六（Sprint 27）。为空或全部
  七天表示每天。适用于 cron 和事件触发器。
- `windowPolicy` — 窗口之外或在不允许的星期几时的行为（Sprint 27）：
  `postpone`（默认）等待下一次开启（最多 12 小时），`skip` 丢弃该运行，
  `run` 无论如何都会执行。
- `pausedUntil` — 暂停任务直到某个 ISO 时刻。`pause_task` 接受
  `until`；插件会在启动时和 5 分钟计时器上自动重新启用任务，`resume_task`
  可提前恢复。

### 文件触发器

```json
{
  "name": "regen-api-client",
  "triggerType": "file",
  "watchPath": "C:\\projects\\api\\openapi.yaml",
  "prompt": "Regenerate the API client from openapi.yaml and run contract tests."
}
```

该文件在插件宿主中使用 chokidar 进行监听，变更会被去抖。文件触发器会忽略 `schedule`。

#### 文件触发器的 Glob 掩码（Sprint 27）

`watchGlobs` 和 `watchIgnore` 用于限制哪些变更算作触发：

掩码支持 `*`（不跨越 `/`）、`**`（任意层级，包括零个）、`?`（单个字符）、`[abc]` / `[a-z]`（字符类）、`{a,b}`（替代项）以及 `!`（否定）。空的 `watchGlobs` 表示“任何变更”。路径会被规范化为 POSIX 形式（`\` → `/`），在 Windows 上进行不区分大小写的比较。

### Git 触发器（Sprint 27）

```json
{
  "name": "deploy-on-push",
  "triggerType": "git",
  "workingDirectory": "C:\\projects\\api",
  "gitBranch": "main, release/*",
  "gitPaths": ["src/**", "package.json"],
  "gitIgnore": ["**/*.md", "CHANGELOG.md"],
  "gitPollSeconds": 60,
  "prompt": "Deploy the changed services to staging."
}
```

当工作目录中出现新提交时，`triggerType: "git"` 的任务即开始。首次轮询仅记录当前 `HEAD`（基线），不会启动任何任务。后续轮询会对比 `git diff --name-only <last>..HEAD`，并在 masks `gitPaths`（空值表示任意文件）匹配且未被 `gitIgnore` 排除时启动任务。`gitBranch` 过滤器用于限制分支（逗号分隔，支持 `*` 和 `?`）。

轮询周期 `gitPollSeconds` — 最小值 5 秒，默认 60。状态（已处理的最后一个提交）保存在 SQLite 表 `git_state` 中，因此插件重启不会导致重复运行。

### MCP event triggers

```json
{
  "name": "on-pr-opened",
  "triggerType": "mcp-event",
  "mcpEvent": { "server": "github", "event": "pull_request.opened", "filter": "repo=acme/api" },
  "prompt": "Review the newly opened pull request."
}
```

事件通过 `emit_event` RPC 方法发出。被结账锁（`PL-121`）或过期任务守卫（`PL-99`）阻塞的订阅者，会以 `code:"skipped"` 而非 `triggered` 记录在 `skipped` 数组中：锁在运行前同步检查，且直接跳过判定优先于历史记录快照（PL-147）。这也涵盖历史记录中 `startedAt`/`finishedAt` 时间戳倒序的情况。

### 手动运行与暂停

- `run_task_now` 立即启动任务，走同一套包装流程（超时、锁、hooks、Quality Gate）。响应包含新历史记录（ST-65.35）的 `runId`、`status` 和 `startedAt`，因此可以直接针对该次运行调用 `get_history` / `get_task_logs`，而无需按任务名轮询。若包装流程在短暂的等待窗口内尚未写入记录，响应会携带 `runIdDeferred: true` 与 `deferred: true`，以及可读的 `reason`（任务、触发类型、等待窗口、如何验证）和 `nextRun` —— 即 `once` 任务的计划时间或下一次 cron 触发时间（ST-80.3）。这可以区分“已接受但尚未确认”的启动与“已丢失”的启动。
- 当 agent 日志持续无输出时，进度看门狗会终止运行。对于本地模型（`ollama/`、`lmstudio/`、`local/`、`llamacpp/`、`vllm/`），停滞阈值是 90 s 而非 180 s，除非 `AGENT_STEWARD_PROGRESS_STALL_SEC` 覆盖该值（最小 30 s）。停滞会记录为 `partial`，并附带 `ST-82.1` 原因，指明所委托的失败项，并包含最后一条有意义的日志行，以免已收集的输出丢失（ST-82.1）。
- `pause_task` / `resume_task` 会禁用并重新启用 OS 入口。对于矩阵父任务，所有克隆都会被暂停。

### 登录模式（Windows）

默认情况下，任务**仅交互式**运行：任务计划程序仅在创建该任务的用户已登录时运行它。这是安全默认设置 —— 任务可以看到用户配置文件、映射驱动器、项目的 `opencode.json` 以及已保存的凭据。

有些任务需要在非工作时间运行，或在已锁定/已登出的机器上运行。通过 `runWhenLoggedOff: true`（agent 工具 `schedule_task` / `update_task`，或侧边栏）注册任务，将其改为 `schtasks /ru SYSTEM` 运行。此时运行发生在会话 0 中，没有用户配置文件、映射驱动器、网络共享或已保存的凭据。依赖用户环境的任务可能以 `Access is denied` 或文件缺失失败，因此先用 `dry_run` 检查，并优先使用绝对路径。

`runWhenLoggedOff` 仅支持 Windows：Linux crontab 本来就在无登录用户的情况下运行，而 macOS 的 launchd agent 仅在用户会话内运行。`list_tasks` 会同时报告 OS 值（`logonMode`）和插件设置（`runWhenLoggedOff`）；`dry_run` 在任务注册前也会显示这一对值。

### 无窗口任务启动（QA-CONSOLE-1）

在 Windows 上，任务计划程序过去会在 `/tr` 中接收一个裸 `.cmd` 路径，因此每个已注册的运行都会在桌面上闪现一个黑色 `cmd.exe` 窗口。新任务现在使用无窗口 WSH shim 注册：`/tr` 为 `wscript.exe //B //Nologo "<launcher>" "<command>"`，其中 `run-hidden.vbs` 以窗口样式 0 启动包装流程并等待其退出码。当完整启动器路径会超出 261 字符的 `/tr` 限制（长 CI 结账）时，同一 shim 也会以简短的 `h.vbs` 别名写入，`/tr` 切换到该别名；已有任务仍以原名称继续工作。PowerShell 包装流程和 hook shim 同样使用 `-WindowStyle Hidden`。Windows 上会向每个派生的辅助进程传递 `windowsHide: true`；Linux/macOS 没有需要隐藏的窗口，但为保持一致性也会设置该选项。

### DAG 运行面板：仅实时运行为“active”（QA-DAG-1）

“DAG runs”面板由 `list_durable_runs` / `listRunPanel()` 提供数据，读取的是持久化 SQLite 运行记录，而不是 OS 调度器中的任务定义。崩溃或被终止的任务后仍留在 `pending`、`running`、`paused` 或 `failed` 状态的旧运行，过去会被永远计为活跃。现在，只有当运行状态属于这四种状态**且**其 `updatedAt` 不早于 `AGENT_STEWARD_STALE_RUN_MS`（默认 6 小时）时，该运行才被视为活跃；“活跃”计数和 `active` 筛选都使用同一个 `isActiveRun()` 检查。记录本身不会被删除——历史运行记录仍可通过其他筛选条件查看。

此外，运行行中的当前步骤现在是一个按钮，可滚动到步骤锚点，而不是 `href="#..."` 链接：在 OpenCode 渲染器中修改 URL hash 会触发 `Error: Unrecognised route!`。

### 归档运行已从任务列表中隐藏（QA-GHOST-1）

`list_tasks` 和 GUI 任务面板过去会把运行历史中出现、但在定义数据库和 OS 调度器中都不存在的所有任务名，作为 `archived: true` 条目加入。清理后，会产生数十张标有 “无调度器条目” 的空卡片，并带有过期的依赖列表。现在，仅存在于历史中的条目不再包含在默认的 `collectTasksView()` 结果中；它们仍可通过显式请求用于诊断，底层历史数据仍可通过 `get_history` 和 DAG 运行面板获取。

## 执行策略

### 超时与不重叠

每个运行都有 `timeoutSeconds`（默认 3600）。超时后，进程树会被停止，运行记录为 `timeout`。锁文件可防止同一任务的两个运行重叠；第二个启动会立即退出，并记录为 `skipped`。

### 预检、质量门、后检

```json
{
  "name": "nightly-deps",
  "schedule": "0 2 * * *",
  "beforeScript": "git pull --ff-only",
  "prompt": "Update dependencies, fix breaking changes, keep the diff minimal.",
  "qualityGate": "npm test",
  "afterScript": "git push",
  "timeoutSeconds": 2400
}
```

| Hook | 时机 | 非零退出的影响 |
| --- | --- | --- |
| `beforeScript` | agent 启动前 | 取消 run，pre-flight 标记为失败 |
| `qualityGate` | 成功响应之后 | run 被标记为 Quality Gate 失败（error） |
| `afterScript` | run 之后，即使失败 | 记录在 history 中，不会将成功改写为失败 |

Hook 的 stdout 和 stderr 在成功和失败两种情况下都会写入 `logs/<task>.log`（ST-65.36），以及结构化的 `preFlight*`/`postFlight*`/`qualityGate*` history 字段。Hook 输出仅供诊断——它永远不会成为 content gate 所使用的 agent 答案的一部分。

### Retries

`retryCount` 和 `retryDelay`（秒）会重试失败的 run。重试状态会被持久化，因此崩溃不会产生无限重试循环。重试发生在 chains 和 dependents 之前。

### Model and priority

`model` 用于选择 OpenCode 模型（例如 `anthropic/claude-3-5-sonnet`）；省略时采用 OpenCode 默认值。`priority` 的取值范围是 `0..10`，会传递给 scheduler entry。

`schedule_task` 和 `update_task` 会依据 `opencode models`（ST-65.25）检查模型。当 provider 为本地（`ollama`、`lmstudio`、`llamacpp`、`vllm`、`local`）且未安装其任何模型时，调用会以 `code:"MODEL_PROVIDER_UNAVAILABLE"` 加上 `provider`、`fallbackModel`、`availableModels`、`hint` 和 `retryable:true` 失败，而不是创建一个会因 `Model unavailable` 而失败的 task。远程模型缺失不会阻塞调用：它会以 `modelAvailability` 对象（`code:"MODEL_UNAVAILABLE"`）和一个警告返回，并在可能的情况下提供免费的 fallback。空的模型列表（CLI 不可用）会以开放方式失败。`dry_run` 保留较早的 `PL-76` 警告行为。

显式指定非 OS runner（`runner.optOut: true` 或 `runner.kind` 为 `docker`/`ssh`）必须有有效的 `model`（或 `autoSelectModel: true`）：`schedule_task`、`update_task` 以及立即运行的 preflight 会以 `code:"RUNNER_MODEL_REQUIRED"` 和一条 hint 拒绝它，而不是使用 OpenCode `default` 模型启动并在两分钟后因缺少诊断信息而失败（ST-82.2）。

### Tool restrictions

基线来自 `permissions.defaultPolicy`：`hybrid`（默认）允许 read/edit/glob/grep/subagent/skill/webfetch/websearch，并拒绝 `shell` 和 `question`；`secure` 仅允许 read/glob/grep/skill；`legacy` 恢复 1.5.x 允许一切的行为。任务级的 `legacyShell: true` 会在 `hybrid` 下为从旧版本迁移过来的 job 重新启用 `shell`；`legacy` 是更粗暴的替代方案。

> **Autonomous tasks and `tool.blocked`：** 在默认的 `hybrid` 策略下，agent 被拒绝 `shell` 和 `question`，因此无人值守的任务如果尝试运行 `git status`（或提出澄清问题）会记录 `tool.blocked`，无法完成该步骤。这是有意为之——不要仅仅为了抑制它而全局将 `defaultPolicy` 改为 `legacy`。改为向特定任务授予该能力：将该任务的 `allowedTools` 添加 `shell`（如确实需要则添加 `question`），迁移过来的 job 使用 `legacyShell: true`，或将命令移入 `beforeScript` / `qualityGate` / `afterScript`，这些会在你的用户权限下运行，不受 agent 工具限制约束。脚本内部的 `shell` 命令是推荐路径。

`allowedTools` 和 `deniedTools` 对任务 wrapper 启动的 `opencode run` 进程生效。wrapper 通过 `OPENCODE_CONFIG_CONTENT` 将生成的 `permissions` 规则传递给进程，不会向任务 workdir 写入任何文件，因此项目级的 `opencode.jsonc` 永远不会被覆盖。每个 `deniedTools` 条目都会变成匹配 OpenCode action 的 `effect: "deny"` 规则，`allowedTools`（当设置时）会拒绝所有未列出的 action。wrapper 以 `--auto` 运行 `opencode`，因此只有未被拒绝的权限会被自动批准。限制适用于 agent 进程，不适用于 hooks、Quality Gates 或脚本，这些仍会在你的用户权限下运行。有关确切 action 映射和已知限制（项目/系统配置、嵌套 subagent），参见 [ARCHITECTURE.md](ARCHITECTURE.md#permission-enforcement--known-limitations-spike-291-findings)。

### One-off git worktree (W-1)

将 `worktree: true` 设置为 true，可在 `workingDirectory` 的每个独立 `agent-steward/...` 分支上，于全新的 `git worktree` 中运行每个 tick。包装器在调度门之后、`opencode` 之前创建 worktree，通过提示词前缀和 `AGENT_STEWARD_WORKTREE` 将路径传递给 agent；若创建失败（例如目录不是 git 仓库），则关闭本次运行。路径和分支对每次运行都是唯一的，因此矩阵克隆和并行任务可以安全地写入文件，而不会触及主 checkout 或彼此——无需 Docker 即可实现安全的扇出。

Worktrees 位于 `PLUGIN_DIR/worktrees`，并配有 cleanup 使用的 `.json` sidecar。运行结束后，包装器会删除 worktree 及其 `agent-steward/...` 分支，即使任务失败（W-2.1）。崩溃遗留物会在下一次运行中机会式清理：超过 24 小时的 worktree 会被删除，没有 checkout 的 sidecar 会被修剪，`.cleanup-lock` 用于串行化并发清理（W-2.2）。清理只触碰 worktree 根目录下同时具有 sidecar 和 `agent-steward/` 分支的路径，因此外部目录和正在运行的新任务永远不会被删除。Worktree 不会隔离网络、API 或数据库访问，Quality Gates 仍会以你的用户权限运行。

ST-65.19：helper CLI 也可以在不依赖 OpenCode 会话目录的情况下检查仓库——运行
`node dist/core/worktree-run.js list --repo <repo-dir> --json`。
它会返回 `{ ok, repoRoot, worktrees[] }`，其中每个由 `git worktree list --porcelain` 注册的 worktree（包括在 shell 中手动创建的）都包含 `path`、`head`、`branch`、`detached`、`bare`、`locked` 和 `prunable`。`create` 失败时会包含 git stderr 并指向该命令；当 `opencode.worktree_list()` 为空（因为会话项目并非仓库本身）时，这是可靠的替代方案。

### 守卫条件（W-3）

在任务上设置 `guards`，以在运行前要求满足条件：可选的 shell `command`（退出码 0 — пройден，非零 — скип，`timeoutSeconds` 1..3600）和/或 `semantic` 条件——`filesExist` / `filesMissing`（相对路径，在 worktree 或 cwd 内解析）、`branch`（glob）和 `changedPaths`（glob，`changedSince..HEAD` 差异中至少包含一个路径，默认 `HEAD~1`）。所有条件为 AND：当任何检查失败或出错时，运行会被优雅跳过，在历史（`record-history --skip`）和 GUI 中显示可见的 `skipped` 状态，且不产生通知，也不形成成功/错误链。Guards 在 worktree 创建后评估，因此与 `worktree: true` 结合时会在全新的 worktree 内运行；helper `guard-run.js` 位于 `src/core/guard-run.ts`，`src/core/guard.ts` 提供归一化、评估和退出码约定（4 = skip）。

## 编排

### 链

```json
{ "name": "build", "nextTaskOnSuccess": "deploy", "nextTaskOnError": "notify-failure" }
```

每次运行后仅启动一个后续任务。

### DAG 依赖关系

```json
{ "name": "smoke-tests", "dependsOn": ["deploy"], "schedule": "0 * * * *" }
```

依赖项仅在所有依赖项的最新运行均成功时才会启动。如果依赖项是矩阵，则**所有克隆**都必须成功——`partial` 矩阵会阻塞依赖项。

### 矩阵构建（扇出）

一个定义，每个工作区一个克隆：

```json
{
  "name": "deploy",
  "schedule": "0 3 * * *",
  "prompt": "Build, test and deploy this repository. Report what changed.",
  "matrix": {
    "workspaceIds": ["ws-frontend", "ws-backend", "ws-mobile"],
    "strategy": "parallel",
    "failureMode": "continue",
    "concurrency": 2,
    "overrides": {
      "ws-mobile": { "qualityGate": "flutter test", "prompt": "Use the Flutter toolchain." }
    }
  }
}
```

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `strategy` | `parallel` | `sequential` 仅在上一克隆完成后才启动下一个克隆 |
| `failureMode` | `continue` | `stop` 在首次失败后中止剩余克隆 |
| `concurrency` | unlimited | 同时运行的最大克隆数（`sequential` 下忽略） |
| `aggregation` | `summary` | `summary` 为父节点写入一条聚合记录 |
| `createAggregator` | `false` | 根据每个克隆也创建 `<parent>-matrix-complete` |
| `overrides` | none | 每个工作区的 prompt/model/Quality Gate/hooks |

值得注意的行为：

- 克隆命名为 `<parent>-matrix-<workspace>`，继承父节点定义，并拥有自己的工作目录。
- 父节点永远不会自行运行；其状态是聚合结果：`success`、`error`、`partial`（在 `continue` 下部分克隆失败），或 `running`。
- 编辑父节点（工作区、prompt、overrides、concurrency）会**同步**克隆集合：缺失的克隆会被创建，已变更的克隆会被更新，已移除的克隆会被删除。处于运行中任务的克隆永远不会被触碰。
- 取消一个矩阵（`matrix_control` 配合 `action: "cancel"`）会将待处理的克隆标记为已取消并停止正在运行的克隆。删除父节点会删除其整个家族。
- `matrix_control` 配合 `action: "cleanup"` 会移除父节点已不存在的孤儿克隆；插件启动时也会运行同样的清理。

### 流水线即代码

整个 DAG 可以在 `opencode.pipeline.yaml` 中声明，并以代码方式应用：

- `version: 1`、流水线 `name`、可选的 `defaults` 以及 1..200 个 `steps`。
- 每个步骤具有稳定的 `id`、一个 `prompt`，以及可选的 `needs` 列表，后者会转换为 `dependsOn`。
- `trigger: cron`（默认）需要 `schedule`；`trigger: once` 需要 `runAt`；`trigger: dag` 仅在其 `needs` 全部成功后运行。
- `matrix.workspaces` 将步骤扇出到工作区名称或 id。
- `agent-steward pipeline validate|apply|export` 以及 `pipeline_validate`、`pipeline_apply`、`pipeline_export` 工具覆盖整个生命周期；apply 是幂等的，会跳过未变更的步骤，且永远不会删除过期任务。
- 完整格式与限制：[PIPELINE.md](PIPELINE.md)。

### Agent 编排辅助函数

位于 `src/core/agents.ts` 的纯辅助函数（从 `src/core/execution.ts` 重新导出）可以围绕流水线步骤组合使用：

- `buildContextArtifact` 将早期步骤结果中的文本聚合成稳定、去重且限长的上下文；收集前会遮蔽密钥。
- `assignRole` 以确定性方式在 `worker` 和 `reviewer` 之间交替，且不会在没有前置 worker 步骤的情况下分配 reviewer。
- `postmortem` 对失败的步骤进行分类并提出修正建议，而 `retryWithPostmortem` 生成带递增尝试次数和尝试上限的更新版规范；只有可修正的失败才会被重试，输入规范永远不会被修改。
- `fallbackModel` 仅在置信度低于阈值时切换到另一个可用模型，且在没有备用模型时向主模型开放失败。

### 高级编排辅助函数

位于 `src/core/agents-advanced.ts` 的纯辅助函数（同样从 `src/core/execution.ts` 重新导出）扩展了编排原语：

- `tournament` 依据外部提供的评分函数对候选模型或提示词进行排名，并返回获胜者及确定性结果表。
- `runTournamentWithBudget` 以显式的候选、运行、成本和 token 预算执行同样的比较，报告其停止原因（`no-candidates`、`invalid-input`、`budget-exhausted`、`early-lead` 或 `complete`），并为每个候选返回隔离的产物路径。
- `planTournamentArtifacts` 计算确定性的、经过清理的产物布局 `artifacts/tournament/<runId>/<safeCandidateId>/`，并附带清单摘要。
- `shouldPromoteTournamentWinner` 控制提升：仅当获胜者分数高于下限、门禁判定稳定（`pass` 或 `fail`）、能力映射已更新且预算未被耗尽时才返回 `promote`；`flake`/`infra_fail` 永不提升。完整协议见 `docs/TOURNAMENT-AB-PROTOCOL.md`。
- `matchEventPattern` 在内存中匹配事件序列、有界窗口或数值聚合——不使用后台定时器或外部服务。
- `rememberRun` 保留有上限、可衰减的跨运行记忆，内容为匿名标识符和数值指标；自由文本和密钥会被丢弃。
- `suggestRecipe` 依据历史运行指标推导确定性的流水线配置，并在历史为空时回退到均衡默认配置。

### LoRA adapter capability map (ST-51)

`src/core/lora-capability.ts` 与持久化能力映射将分阶段适配器连接到路由，而无需在本仓库中训练权重：

- 适配器条目以 `adapter:<id>` 形式存储，符号权重引用为 `offline://adapter/<id>`；评估指标填充现有能力列，因此数据库 schema 保持不变；
- `computeLoraEvalLift` 针对基线衡量成功率、一次通过率与净经济性收益；`decideCapabilityRouteWithLora` 仅将其作为 `shadow` 元数据暴露，流量为 0%——基础目标保持不变；
- `gateLoraCanary` / `advanceLoraRollout` 在影子比较通过后才允许 5% 金丝雀，并在任何检查失败时回滚至与基线共享为零，使用恢复命令。

有关 API，请参阅 `docs/ROUTER.md`；有关回归套件，请参阅 `npm run test:lora-capability`。

## 多仓库工作区

工作区是一个具名目录：id、name、path、可选的 git remote 和颜色。

```json
{ "id": "ws-api", "name": "API", "path": "C:\\projects\\api", "color": "#3b82f6" }
```

使用 `workspaceId` 而非 `workingDirectory` 在 workspace 中运行任务。路径会在添加/更新/导入时进行校验，仪表盘按 workspace 对任务和运行进行分组。workspace 是 matrix 构建扇出的单元。

## Profiles（多项目，Sprint 21）

Profiles 允许你在单个插件内运行多个独立的调度器安装，每个都拥有自己的 SQLite 数据库、设置、日志、wrapper 和仪表盘端口。这有助于将项目、客户或环境（例如 `default` 和 `work`）彼此隔离，互不看到对方的数据。

- Profile `default` 使用插件的基础目录（无需迁移，行为与 Sprint 21 之前完全一致）。命名 Profile 位于 `<base>/profiles/<name>`。
- Profile 选择顺序：`OPENCODE_SCHEDULER_PROFILE` 环境变量 → 基础目录中的文件 `active-profile` → `default`。切换 Profile 会写入标记，并且由于插件目录在模块加载时解析，需要重启 OpenCode。
- 每个 Profile 的仪表盘端口：`OPENCODE_SCHEDULER_PORT` 环境变量 → `profile.json` 中的端口 → 服务器默认值（3782，随后回退到 4782/5782）。新 Profile 从 3783 开始分配第一个空闲端口，跳过 3782/4782、其他 Profile 的 `profile.json` 中已记录的端口，以及 `OPENCODE_SCHEDULER_PORT`。
- RPC：`get_profiles` 列出包含目录、端口和激活标志的 Profile；`set_profile` 切换激活的 Profile（重启提示）；`create_profile` / `delete_profile` 管理命名 Profile（`default` 无法删除）。

### Workspace 环境变量（Sprint 21）

每个 workspace 都可以携带环境变量，这些变量会被注入该 workspace 中的每次任务运行：

- `env` — 显式的 `KEY=VALUE` 对，以 JSON 形式存储在 SQLite 中；
- `envFile` — 可选的 `.env` 文件路径，其变量会优先加载，随后显式对会覆盖它们；
- 文件格式：`KEY=value` 行、`#` 注释、空行、前导 `export `，匹配引号中的值会被去掉引号；
- 键校验：`^[A-Za-z_][A-Za-z0-9_]*$`，每个 workspace 最多 100 对；
- 交付：在任务创建/更新时，插件会写入 `<PLUGIN_DIR>/env/<sanitized>.env`（使用真实值，POSIX 下模式为 `0600`），并将其传递给 wrapper（Windows：`-EnvFile "<path>"`；POSIX：在 `opencode run` 调用之前执行 `set -a; . "$ENV_FILE"; set +a`）；
- 密钥掩码：匹配 `/(TOKEN|SECRET|PASS|PASSWORD|KEY|CREDENTIAL|AUTH)/i` 的键在日志和掩码 API 响应中显示为 `***` —— 值永远不会泄漏到日志中。
- 注意（PL-84）：这些变量会被注入整个任务进程，包括其 Quality Gate 启动的任何测试套件。特别是，从 workspace 设置 `AGENT_STEWARD_GATE_ALLOW_PATHS` 会改变 `test-execution-pipeline.mjs` 中 PL-25/PL-47 worktree 检查的结果。因此 gate 套件必须显式清除继承的 gate/子变量；不要依赖干净的交互式 shell。

### 环境 Profile 与运行产物

任务和运行规格都带有明确的环境 Profile：`dev`、`staging` 或 `prod`。Profile 是硬隔离的 —— 每个只暴露自身的变量，外加一份跨环境的共享 deny-list（令牌、凭据、数据库 URL）。在没有显式选择时，任务和运行都默认为 `dev`；不匹配会在创建运行之前阻止执行，写入 `execution.environment.mismatch` 审计记录，并返回包含两个 Profile 和原因的 verdict。

运行产物会被注册为报告/覆盖率输出的确定性 `{path, sha256, size}` 条目列表（`reports/`、`coverage/`、`*.lcov`、`*.info`、覆盖率 JSON/XML）。注册是相对于所提供路径和内容的纯函数：条目会被规范化、排序和去重，哈希为 UTF-8 字节的 SHA-256，且不涉及文件系统时钟或文件读取。该列表存储在运行记录元数据中，并返回在执行结果中，因此测试可以在不创建真实文件的情况下对其进行测试。

## Observability

### History

每次运行都会成为一行：状态、开始/结束、耗时、错误、令牌、成本、模型、pre/post-flight 结果、下一个链式任务、workspace 和工具限制。状态：

| Status | Meaning |
| --- | --- |
| `running` | 已开始，尚未完成 |
| `success` | 已完成，无 Quality Gate 失败 |
| `error` | agent 错误、hook 失败或 Quality Gate 失败 |
| `timeout` | 被 timeout 终止 |
| `partial` | matrix 聚合，同时包含成功和失败 |

### Metrics

任务级计数器与总计：runs、successes、errors、tokens、cost。可通过 `get_history`、RPC 层和仪表盘头部获取。14 天分析切片 —— 按天分桶（UTC）、成功率、基于 token 的成本估算、按成本排序的 top tasks、矩阵和模型 breakdown —— 可通过 `get_analytics` / `GET /api/analytics` 以及仪表盘的 **Analytics for the period** 区块获取。数据会自动清理（年龄和大小限制，见 Settings），并可导出为 CSV/JSON（`GET /api/history/export`），或导出为 OTLP/JSON 供 OpenTelemetry 使用（`GET /api/history/export?format=otlp`）。

同一切片还包含一个 **"Saved"** 计数器：消耗了 token 但未记录成本（本地模型、预付费套餐）的 runs，按参考云费率 $0.01 / 1k tokens 计价。该 KPI 被标记为估算值，并链接到 [docs/SAVINGS.md](SAVINGS.md) 查看完整方法论；`report.savings` 暴露 `savedUsd`、`runs`、`tokens` 以及按任务的 breakdown。

每日和每周 **预算**（Economy v2）通过 `manage_settings`（`budgets: { enabled, dailyUsd, weeklyUsd }`，USD；`0` 表示无限制）或 `get_settings`/`save_settings` RPC 方法配置。支出根据当前 UTC 日 / UTC 周（周一开始）的已完成 history 行核算，使用与分析相同的成本规则；未完成的 runs 会被忽略。`get_analytics`（以及 `GET /api/analytics`）暴露 `report.budgets`，包含 `day`/`week` 使用情况（`spentUsd`、`runs`、`limitUsd`、`remainingUsd`、`ratio`、`exceeded`、`disabled`）以及一个合并的 `exceeded` 标志。当限制已启用并达到时，新的 runs 会自动暂停：`run_task`、`run_mission`、`run_task_now` 以及 RPC/GUI、文件触发和 MCP 入口点都会拒绝启动直到下一个周期，并给出人类可读的原因。当 runs 被阻止时会向已配置的通知渠道（webhook/Telegram/native）发送告警；相同原因的重复告警会在 24 小时内被抑制。预算采用 fail-open 策略：禁用的分组和零限制永远不会阻止 runs，且核算始终可见。

### Prometheus

`GET /metrics` 暴露 Prometheus 文本格式（0.0.4）：`opencode_scheduler_info`、`up`、`queue_depth`、`history_records`、`runs_total{task,status}`、`errors_total{task}`、`tokens_total{task}`、`cost_usd_total{task}` 以及 `run_duration_seconds` 直方图（1 s … 3600 s + `+Inf`）。`runs_total` 有独立的 `success`、`error` 和 `partial` 状态；`errors_total` 只统计 errors 和 timeouts，因此 `partial` 永远不会虚增它。数值在 scrape 时从 SQLite 读取，因此不需要额外的 agent 或 exporter 进程。

### Structured logs

每次 run 的启动/完成以及每次 webhook 决策都会追加到 `<PLUGIN_DIR>/logs/runs.jsonl`（每行一个 JSON 对象，10 MiB 轮换到 `runs.jsonl.1`）。`GET /api/logs` 返回最新优先的记录，并支持 `task`、`status`、`event`、`since`、`until`、`limit` 和 `format=jsonl`。数据库 `history` 表仍然是聚合数据的权威来源；JSONL 仅用于日志传输和调试，写入失败时绝不会阻塞 runs。

### Incoming webhooks

`POST /api/hooks/:task?token=…` 可从 GitHub Actions、GitLab CI 或任何外部系统启动任务。请求必须在 `X-Scheduler-Signature: sha256=<hex>` 中携带原始 body 的 HMAC-SHA256（GitHub 的 `X-Hub-Signature-256` 和裸 hex digest 也被接受）。token 也可以来自 `X-Scheduler-Token` 或 `X-Gitlab-Token`。可选的 `X-Scheduler-Timestamp` 会与 `timestampToleranceSeconds` 进行校验。Hooks 默认禁用；使用空凭据启用时会自动生成 token 和 secret。错误：401（token/签名/时间戳无效）、403（渠道禁用或凭据缺失）、404（未知任务）、413（body 超过 `maxBodyBytes`）。仪表盘仍然只绑定到 localhost，因此外部 CI 需要隧道或自托管 runner。

#### Replay protection guidance for senders

两种剩余的认证方式在传输层都可被重放，因此发送方应以此为前提进行选择：

- **使用 `timestampToleranceSeconds = 0`（旧版）签名。** HMAC 仅覆盖 body，因此任何被截获的请求都可以原样无限次重放。设置非零容差并发送 `X-Scheduler-Timestamp`（Unix 秒或毫秒）后，签名将覆盖 `<timestamp>.<body>`，被捕获的请求在时间窗口之外即失效。
- **仅凭 token 的模式。** 查询参数或请求头中的 bearer token 同样可以被重放——调度器无法区分重复请求与重放请求。如果无法切换到带时间戳的 HMAC 签名，则采取缓解措施：将 token 保存在 CI 密钥中（不要写入代码），定期轮换，每个任务使用一个 token，并使目标任务幂等，这样偶发的重放不会造成损害。
- **GitHub Actions。** GitHub 本身不会发送 `X-Scheduler-Timestamp`，因此仅凭 `X-Hub-Signature-256` 会运行在旧版（可重放）模式下。建议使用使用共享密钥对 `<timestamp>.<body>` 签名的 workflow 步骤，或者依赖短期有效的 workflow runs 和幂等任务。
- 调度器本身不提供重放缓存：唯一请求去重（例如事件 ID）由发送方负责。

### OpenTelemetry

历史数据可以导出为 OTLP/JSON：每个 run 对应一个 span，`traceId` 为确定性的 32 位十六进制，`spanId` 为 16 位十六进制，时间戳为纳秒精度，并包含 task/status/duration/tokens/cost/model/error 属性以及 OK/ERROR 状态。输出可以发送到 OpenTelemetry Collector，也可以直接查看。

### Logs

每次 run 都会追加到 `logs/<task>.log`——pre/post hooks、Quality Gate 输出以及 agent 的 stdout/stderr。`get_task_logs` 返回尾部内容（1–1000 行）。最后一行在最终记录判定之后写入，因此其状态与 `get_history` 一致：`error`、`partial`、`timeout` 和 `success` 绝不会被误报为“успешно завершена”。特别是，带有 `code: 126` 的进度/空闲 watchdog 且 Quality Gate 已通过时，会产生一条包含 watchdog 原因（PL-149）的错误行，而不是成功行。如果 run 的日志包含 `completed without a text response` 或 `Response still truncated after two output token limit continuations`，即使 Quality Gate 已通过，也会标记为 `partial` 并附带 `ST-65.29` 原因：未返回任何文本报告的子代理并未完成该委托。

### Dry run

`dry_run` 模拟一个任务或全部任务：执行顺序、DAG 前置条件、矩阵 fan-out 和预估时间。不会执行任何内容，也不会创建任何内容。

成本预估来自同一任务的成功 run，如果没有则来自全局历史（标记为 `PL-123` 警告）。对于本地模型（`ollama/…`）、免费提供商模型（`…-free`）或目录价格为零的模型，预估为 `0 USD`：付费历史不能作为未计费任务的合法价格来源（PL-148, ST-98.1）。警告会指明具体原因——本地模型、免费提供商模型或零目录价格——而不是把所有零成本模型都称为本地模型。时长和 token 预估会保留，原因会添加到警告中。

临时任务 API（`runMission` / `agent-steward run --dry-run`）有自己的 `dryRun` 契约：它会构建步骤计划和描述，但不会获取 `activeWorkspaces` 锁，也不会向账本写入 `runs`/`run_steps`。这是有意为之——同一 `cwd` 下的多个 dry run 可以并行运行，且不会在历史中留下任何痕迹。只有真正的 mission 才会被锁定到某个工作区。

### Dashboard

本地网页仪表板展示任务、矩阵标签页、每个工作区的汇总、DAG 标记、指标、14 天分析区块（KPI、每日柱状图、按成本排序的热门任务、矩阵）、最近 run 以及 CSV/JSON 历史导出。它绑定到 localhost，且没有身份认证——请勿对外暴露。`GET /api/health` 会向外部监控报告插件版本、调度器后端、队列深度和数据库状态。

## Management

### Templates

将定义保存为可复用的模板，然后一键或一次工具调用即可基于它创建任务。

### Export and import

`export_tasks` 生成包含定义的版本化 JSON 文档，包括矩阵配置和 `matrixParentId`。`import_tasks` 会验证每条记录并逐条报告错误，而不是让整个批次失败。未知工作区和无效的矩阵组合会被明确拒绝。

### Notifications

通过三个相互独立的渠道在 run 完成后发送通知——webhook、Telegram 和原生操作系统通知——可在设置中配置，并使用 `test_notification` 进行测试。

- **Webhook 投递：** 通过兼容 Discord/Slack 的 webhook 按任务完成事件（成功/失败/超时）发送（`{ content, text }`）。`webhook.timeoutMs`（默认 10 000）、`webhook.retryCount`（默认 2）和 `webhook.retryDelayMs`（默认 1000）控制请求；网络错误、超时、HTTP 5xx 和 429 会以指数退避重试（上限 30 s），其他 4xx 不重试。
- **Telegram：** 使用 Bot API 的 `sendMessage`，支持 `chat_id`、`parse_mode`（`HTML`、`MarkdownV2`、`Markdown` 或纯文本）、可选的静音模式、论坛主题（`messageThreadId`）以及仪表盘链接（`includeDashboardLink`）。可在 GUI 中配置，或通过 `manage_settings` → `notifications.telegram` 配置。`botToken` 和 `chatId` 也可来自 `OPENCODE_SCHEDULER_TELEGRAM_BOT_TOKEN` 和 `OPENCODE_SCHEDULER_TELEGRAM_CHAT_ID`，因此不会在 `settings.json` 中存储密钥；令牌会在每条错误消息和日志行中打码。
- **原生操作系统通知：** Windows Toast（PowerShell/WinRT）、macOS Notification Center（`osascript`）和 Linux `notify-send`。无需额外依赖：不需要 `node-notifier`。`notifications.native.sound` 用于在支持时切换声音。
- **模板：** `templates.success` 和 `templates.error` 支持占位符 `{task}`、`{status}`、`{duration}`、`{error}`、`{emoji}`、`{cost}` 和 `{tokens}`。当存在 token/成本数据时，消息会追加 ` · 1500 tok · $0.0060` 后缀。
- **过滤器：** `filters.include` / `filters.exclude` 是带 `*` 通配符的任务名模式；include 列表为空表示全部任务，exclude 优先。
- **静默时段：** `quietHours.enabled`，`from`/`to` 使用 `HH:MM`（支持跨夜区间，如 22:00 → 08:00）。在该时段内会抑制 `success` 和 `partial`，而 `error` 和 `timeout` 仍会投递。
- **去重（31.2）：** `notifications.dedup.enabled` 会在 `windowMinutes`（默认 60）内将相同任务 + 状态的通知归为一组。启用 `suppressDuplicates` 后，非重要重复会被抑制；`importantStatuses` 中列出的状态（默认 `error`、`timeout`）始终投递，并附加本地化的重复后缀，例如 `(repeat 3)`。计数器保存在 SQLite 的 `notification_dedup` 表中，因此可以承受短命的 `record-history` 进程，`maxCount` 用于限制计数器。
- **Matrix 通知：** 在家族完成时发送——成功、`partial`（`onPartial`）以及所有克隆失败（`onAllFailed`）。卡死检测器会在每次运行中报告超过 `matrix.stuckAfterMinutes`（默认 60，`0` 表示禁用）的克隆。
- **摘要：** `digest.enabled` 会按每日（`frequency: "daily"`，在 `digest.time`）或每周（周一，之后补发）发送汇总：运行次数、成功率、成本、token 和主要错误，通过所有已启用的频道发送。也可通过 `send_digest` RPC 和 GUI 的 **Send digest now** 按钮发送（手动发送不会移动计划）。
- **测试按钮：** 向 `all`、`webhook`、`telegram` 或 `native` 发送测试消息，并报告每个频道的成功/失败情况。单个频道的失败不会阻塞其他频道，也不会抛入任务运行。

### Telegram 机器人命令

当 `notifications.telegram.enabled` 处于开启状态时，机器人会在聊天中接受暂停/恢复命令。每条命令都会返回一段简短的纯文本回复，其中包含运行 ID 以及最终状态。

| 命令 | 别名 | 操作 |
| --- | --- | --- |
| `/pause [runId]` | `/p`, `/hold` | 暂停给定的 run，或在省略 id 时暂停最新的活跃 run。 |
| `/resume [runId]` | `/r`, `/unpause`, `/continue`, `/play` | 恢复已暂停/失败的 run，或在省略 id 时恢复最新的活跃 run。 |

- 命令不区分大小写，也接受 `/pause@BotName <runId>` 形式。run id 为可选参数，可以是 UUID，且只能包含字母、数字、`_` 或 `-`（最多 128 个字符）；格式错误的 id 会被拒绝。
- 仅被处理的 run 会改变状态，其他 run 保持不变。对已暂停的 run 执行暂停、或对正在运行的 run 执行恢复，均为空操作，并返回确认回复。
- 拒绝情况（Telegram 已禁用、命令未知、run id 未知、没有活跃 run、状态不正确）会返回可读的回复，而不是抛出异常。该处理器不会发起任何 Telegram API 调用，并复用现有的 run-panel 暂停/恢复 API。

### Secrets（第 26 个冲刺）

在 `<PLUGIN_DIR>/secrets.json` 中使用 AES-256-GCM 加密存储机密，并配合 32 字节密钥文件 `secrets.key`（POSIX 下权限为 0600；Windows 下仅授予当前用户 ACL，通过 `icacls` 应用）。`manage_secrets` 工具（以及 **Secrets** GUI 面板）支持 `list`、`set` 和 `delete`。机密名称匹配 `[A-Za-z0-9_.-]`，最长 64 个字符；列表仅显示名称、掩码预览（`••••` + 最后 4 个字符）和更新时间——永不显示值。

在任务工作区 `env` 中，以 `${secret:NAME}` 的形式引用机密。该值在运行时替换（缺失的机密解析为空字符串，并仅输出名称警告）。机密引用会保留掩码——GUI 环境编辑器中逐字显示——而字面的机密类值（`TOKEN=`、`PASSWORD=` 等）在日志、结构化日志、历史记录和审计中掩码为 `***`。

#### 恢复被隔离的机密存储

如果 `secrets.json` 解析失败，它会被隔离而非删除：文件会被重命名为原始文件旁边的 `secrets.json.corrupt-<timestamp>`。这是读取操作的副作用——恢复**按设计为手动**，以免任何自动重写破坏数据：

1. 在插件目录中查找被隔离的文件：`secrets.json.corrupt-*`（Windows：`%APPDATA%\opencode\agent-steward\`，macOS/Linux：`~/.config/opencode/agent-steward/` 或 `$XDG_CONFIG_HOME`）。
2. 检查该文件：损坏通常是截断的 JSON（中断写入）或手动编辑。在文本编辑器中修复 JSON 语法。
3. 将修复后的文件复制回 `secrets.json`（保留 `.corrupt-*` 副本作为备份），并用 `manage_secrets` 验证（`action: "list"`）。
4. 如果文件无法修复，则通过 `manage_secrets` 重新设置机密（`action: "set"`）；使用已丢失的 `secrets.key` 加密的值无法恢复——请重新输入。
5. 在更罕见的情况下，即使重命名也失败了，写入仍会被阻止（设置 `corruptedStore`），直到手动清除 `.corrupt-*` 路径——请自行移走损坏文件，然后重新设置机密。

### 审计日志（Sprint 26）

所有变更——任务创建/更新/删除/运行、设置、模板、配置文件、工作区、机密、导入、历史记录清理——都会记录在 SQLite 的 `audit_log` 表中，包含操作、目标类型/目标、操作者（`mcp`/`gui`/`http`）、来源、脱敏详情和远程地址。`ts` 和 `action` 上有索引；保留期默认为 90 天 / 10 000 条记录，并自动清理。

`get_audit_log` 工具（以及 **Audit log** GUI 面板）可通过 `action`、`target`、`actor`、`since`/`until` 和 `limit` 过滤读取 journal。RPC `get_audit` 和 HTTP `GET /api/audit` 也可用。详情中的机密值会被脱敏；`${secret:NAME}` 引用逐字保留。

### 崩溃恢复

崩溃后仍停留在 `running` 的任务会在下次插件启动时标记为 `error`，因此时间线永远不会说谎。孤立的矩阵克隆也会在启动时清理。

### 设置

全局默认值（超时、并发、通知、历史记录保留期）位于 `settings.json`，可从 GUI/RPC 层编辑。历史记录保留期将原始运行日志限制在范围内：`history.retentionDays`（默认 30）和 `history.maxRecords`（默认 5000）；`0` 表示禁用相应限制。清理在插件启动时最多每天运行一次，记录 `lastCleanupAt` / `lastCleanupDeleted`，也可通过 `cleanup_history` RPC 和 GUI 的 **Clear now** 按钮访问。`metrics.json` 中的聚合不受保留期影响。

## Agent 接口

三十四项工具：`schedule_task`、`list_tasks`、`update_task`、`schedule_advanced`、`update_advanced`、`delete_task`、
`run_task_now`、`pause_task`、`resume_task`、`get_history`、`get_task_logs`、`dry_run`、
`manage_workspaces`、`matrix_control`（results/cancel/cleanup/preview）、`get_metrics`、
`get_analytics`、`self_analysis`（健康分、异常、趋势）、`manage_settings`、
`manage_local_ai`、`manage_templates`、`manage_profiles`、
`transfer_tasks`、`send_notification`、`report_bug`、`get_dashboard_info`、`cleanup_history`、
`manage_secrets`、`get_audit_log`、
`emit_event`、
`pipeline_validate`、`pipeline_apply`、`pipeline_export`、
`backup_db`、`restore_db`（带 SHA-256 的逻辑恢复的在线 SQLite 快照）。

**重建后重启（QA-PORT-16）。** 正在运行的插件进程会在启动时缓存其工具目录和已加载的 `dist/` 模块。在依赖新工具或新 schema 字段之前，请先重启/重载插件。在此之前，会话仍可能提供较旧的工具集——例如，`schedule_task` 可能以 `mcpEvent` 为"excluded from the core profile"为由拒绝 `triggerType: "mcp-event"`，而 `emit_event`、`schedule_advanced`、`get_analytics` 或 `get_metrics` 可能未知。这是进程内状态过期，而非新构建缺少相应能力；重启后请使用 `list_tasks`/`get_dashboard_info` 进行验证。

**检测重建后的 dist（PL-150）。** 同样的限制现在可以被机器读取：`getPluginDiagnostics()` 在模块首次加载时记录 `dist/version.js` 的 `mtime` 和大小，并在每次调用时将其与磁盘上的文件进行比较。`get_dashboard_info().plugin`（以及 `get_platform` RPC 载荷）中的 `distStale: true` 字段表示 `npm run build` 在本进程启动后替换了模块，因此当前会话中的实时检查仍在执行旧代码。在将 `emit_event`/`dry_run` 的结果视为对修复的验证之前，请重启或重载 OpenCode，或者针对同一 workdir 和数据库运行一个独立的 `node --input-type=module` 进程。`distStale` 与 `workspaceVersion`/`reason` 相互独立：版本匹配的 checkout 在内存中仍可能过期。

**运行前的安装警告（DEEP-3）。** 当 `getPluginDiagnostics()` 报告 `plugin.reason: "identity-mismatch"` 或 `plugin.staleInstallation` 时，警告会在下一个任务开始之前呈现：`self_analysis` 返回 `installationWarning` 字段及高优先级建议，`schedule_task`/`run_task_now` 在其响应的 `warnings` 和 `installationWarning` 中包含同一警告，GUI 面板在 backend 指示器下方显示该警告。该警告由共享的纯辅助函数（`src/shared/installation-warning.ts`）根据现有诊断信息生成，`get_platform` RPC 载荷在无需新增 RPC 方法的情况下得到扩展，失败的诊断查询永远不会阻塞调度（fail-open）。对于 checkout 中真实的版本不匹配，验证修复需要重启 OpenCode 以加载该 checkout。

**工作目录与 harness cwd（PL-146）。** `getPluginDiagnostics(workspaceDir?)` 接受任务的 `workingDirectory`；`schedule_task` 和 `run_task_now` 会传递该参数，因此为当前 checkout 创建的任务不会因为 harness `cwd` 位于别处而被视为外来安装。诊断信息暴露 `workspaceIsCheckout` 以区分包清单和真实的插件 checkout，机器可读的 `reason` 值保持不变。当完全没有清单时，`buildInstallationWarning()` 保留 fail-open 警告，但会说明该目录不是 agent-steward checkout，并指向 `workingDirectory`——它不再建议重启 OpenCode，因为那不会改变任何情况。例外（QA-HYB-1）：如果加载的插件来自其自身 checkout（模块旁的清单可读），而工作区是没有清单的 harness 主目录，诊断报告 `staleInstallation: false` / `reason: "no-workspace-manifest"`，而不是 fail-open 的 identity-mismatch——主目录表示“未选择项目”（与 `resolveTaskDefaultDirectory()` 一致），不是外部 checkout；checkout 之外的中性目录仍保留 fail-open 警告。

### Code Mode 目录与 OS 绑定（QA-BRIDGE-1）

上述 34 个工具属于插件自身的注册表。主机侧的 Code Mode 目录是一个独立的、由主机控制的桥接层：它只暴露其中的一部分（文档化配置中的 8 个工具：`schedule_task`、`update_task`、`list_tasks`、`run_task_now`、`get_history`、`get_task_logs`、`dry_run`、`get_dashboard_info`）。这是桥接策略，而非插件回归——所有 34 个工具仍可通过 MCP 工具、CLI 和 HTTP RPC 按名称调用。导出的 `CODE_MODE_BRIDGE_NOTE` 常量记录了相同说明，但故意不附加到工具描述中：在全部 34 个描述中集中附加它会破坏 B-3.1 描述预算与 core 配置文件哈希（QA-D316-25）。因此"不在 Code Mode 目录中"意味着"使用 MCP、CLI 或 RPC"，而不是"工具缺失"。具体子集取决于主机：在一次观察到的会话中，目录未暴露任何插件工具，但 `node dist/cli.js --help` 和已注册工具列表仍然可用。

HTTP 仪表盘（`src/server.ts`，默认端口 3782）在 OS-bound 与非 OS-bound 两种模式下均可工作：`/api/health`、`/api/tasks`、`/api/history` 和 `/api/analytics?days=7` 均会返回响应。非 OS-bound 的 `/api/health` 报告调度器 `agent-steward by DeadSno`，解析模式为 `polling`，且无原生宿主；在 win32 上设置 `OPENCODE_NATIVE_SCHEDULER=1` 并具备完整能力集（`ledger,dlq,budgets,approval,execution-loop`）时，则报告 `native-scheduler`，解析模式为 `native`，合约版本为 1.0。能力集不完整时会以 fail-closed 方式回退到 `polling`。同一开关已通过 `dist/core-entry.js` 在核心 API 层面验证：`resolveSchedulerMode()`、`detectNativeSchedulerHost()`、`externalContractDescriptor()` 和 `buildExternalContractPlan()` 与 HTTP 视图一致。

一个内置技能 `scheduled-job-best-practices` 教会智能体安全默认值：最小权限、Quality Gates、超时、矩阵并发、DAG 规则，以及 create → dry-run → run-now → inspect 循环。该技能由插件自动注册，无需安装步骤。

`manage_local_ai` 工具用于读取、更新和测试本地 triage 设置（`action: "get" | "update" | "test"`）；详见 [LOCAL-AI.md](LOCAL-AI.md)。

QA-SUB-1：当云子代理失败（例如 `Free usage limit reached`）时，插件不会吞掉该失败。`manage_local_ai({action: "test"})` 和 `test_local_ai` 会返回一个 `fallback` 块，包含透明的状态（`verified`、`configured-unreachable` 或 `recommended`）、原因、推荐的本地提供商（`ollama`、`http://127.0.0.1:11434`、模型 `hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`）以及明确的后续步骤。智能体必须将该状态展示给用户，而不是静默放弃任务。切换本地代理属于显式操作；插件绝不会在未获得操作员同意的情况下将工作路由到 Ollama。

## 作者反馈（bug 报告）

`report_bug` 通过一个 **write-only** 接收端（一个创建 GitHub Issue 的 Cloudflare Worker，位于 `DeadSno/agent-steward`）向插件作者发送结构化报告。npm 包中**不含任何 token**：细粒度 PAT（仅 `issues: write`）保存在接收端密钥中。部署方式见 [infra/feedback-worker/README.md](../infra/feedback-worker/README.md)。

参数：`description`（必填）、`destination: "author" | "local" | "both"`（默认 `author`）、`dryRun`（仅预览，不联网）、`includeLogs`（默认 **false**）、`includeAnalytics`（默认 true）、`contactEmail`、`taskName`、`channel`。

载荷中包含的内容（`schemaVersion: 1`）：插件/OS/Node 版本、语言环境、当前 profile、可选的任务名称、描述，以及——仅在显式允许时——脱敏后的日志和聚合指标。默认**不发送**的内容：日志、邮件、原始环境变量。客户端脱敏会移除 `sk-`/`ghp_`/`xox*`/bot token，所有通过 `manage_secrets` 存储的值，以及家庭目录（替换为 `~`）和邮箱地址（替换为 `[EMAIL]`）。`contactEmail` 仅在用户显式提供时才会包含。

隐私控制：`feedback.enabled` 默认为 **false**；`includeLogs` 默认为 **false**；端点必须使用 HTTPS（仅 localhost 允许 HTTP），并在保存时进行校验。发送前可使用 `report_bug` 配合 `dryRun: true` 检查确切载荷——插件会显示 `schemaVersion`、`reportId`、OS、语言环境、profile、描述、联系邮箱、日志和指标（F-3.1）。GUI 设有专门的 **Author feedback** 设置区块。消息本地化为 ru/en/zh。

交付采用 fail-open（F-1.6）：若接收端不可用，报告将保存到本地 `feedback_outbox` 表并在插件启动时重试（最多 5 次）；它绝不会阻塞任务执行。描述哈希、5 分钟窗口和每小时限制（默认 6）可防止垃圾信息；`feedback_spam` 中仅存储哈希，绝不存储报告正文。

## 本地助手（triage）

一个可选的离线模型会对失败和部分的运行进行分类（类别、严重性、置信度、原因）。该模型本身永远不会抑制通知：只有匹配 rules-engine 规则且 `action: "skip"` 才能做到这一点。它是 opt-in 且 fail-open 的：没有模型时由 rules engine 或直接投递接管，通知绝不会因模型不可用而被阻塞。
它绝不会改变运行状态、重试、Quality Gates、DAG 依赖或历史记录。

- `mode`：`off`（默认）、`rules`、`llm` 或 `auto`（先模型，再规则）。
- `fallback`：模型失败或不确定时，默认为 `rules`，或 `notify`。
  旧值 `skip` 作为 `notify` 的别名被接受。
- `confidenceThreshold`：最低模型置信度（0..1）。
- 省略 `rules` 表示使用内置规则；`rules: []` 禁用它们；自定义数组替换内置规则集。
- 内置规则覆盖错误、状态、成本和任务名称（部署/发布/备份/迁移）；全部仅用于通知。示例见 [LOCAL-AI.md](LOCAL-AI.md)。
- GUI 显示彩色连接状态（未检查 / 检查中 / 已连接 / 无连接），并在模式、URL 或模型变化时重置该状态。
- 在 `llm`/`auto` 模式下，分诊是异步的：通知立即送达，由分离的 worker 将判定结果写入审计日志。只有 `rules` 模式在送达前分诊，因为只有规则可以抑制。
- `notifications.embedding` 在精确去重之上增加语义去重：消息转换为归一化的词袋向量并存储在 SQLite 中，与窗口按余弦相似度比较，相似度高于 `threshold`（默认 0.85）时抑制。重要状态永远不会被抑制。无需新增依赖，也不需外部嵌入模型。中文文本（中文、日文、韩文）会被切分为重叠二元组，因此无空格的消息也能产生非零向量并参与去重。
- `notifications.summary` 为 Telegram 和 toast 最多渲染三行简短内容。模型返回严格 JSON `{"lines": [...]}`；任何失败都会回退到确定性截断（状态、错误、运行时/令牌/成本），送达最多等待 `summary.timeoutMs`（默认 8 s）。
- Shadow 模式将判定记录到持久审计日志（`get_audit_log`，动作 `triage.decision`），但不抑制通知，因此可以在强制生效前安全评估分诊，且报告在重启后依然保留。

设置、按内存划分的模型层级、`npm run bench:local` 基准测试、影子工作流以及故障排查（包括 `OLLAMA_CONTEXT_LENGTH`）均记录在 [LOCAL-AI.md](LOCAL-AI.md) 中。

## 平台支持

| 能力 | Windows | Linux | macOS |
| --- | --- | --- | --- |
| Cron 调度 | Task Scheduler | crontab | launchd |
| 回退方案 | — | — | crontab |
| 超时与锁 | PowerShell wrapper | bash wrapper | bash wrapper |
| 文件触发器 | chokidar | chokidar | chokidar |
| 历史、指标、仪表盘 | yes | yes | yes |
| Agent 工具与 skill | yes | yes | yes |
| 无需登录用户即可运行 | opt-in（`runWhenLoggedOff`） | always（crontab） | no（per-user agent） |

### Runner 后端（需手动启用）

任务执行通过一个小型 `Runner` 接口（`name`、`available`、`buildCommand`、`execute`）进行。默认的 `resolveRunner()` 返回 **本地** runner：不需要 Docker 或 SSH 二进制文件，且现有安装可保持不变地继续工作。Docker（`docker run --rm ...`）和 SSH（`ssh -o BatchMode=yes ...`）是按需启用的后端，由配置选择，而非由主机操作系统决定。它们仅在 resolve/dry-run 时构建确定性命令；CLI 仅在显式调用 `execute` 时才被执行。当二进制文件缺失或显式禁用时，工厂会回退到 `local`。同一份规范始终生成相同的命令和判定结果（不涉及时钟或随机性），因此判定结果是字节稳定的。未新增任何工具或 RPC 方法。

QW-12 加固：SSH 目标（主机名和用户）不能以 `-` 开头，否则 `ssh` 无法将其解析为类似 `-oProxyCommand=...` 的选项。
对于 Docker，`--workdir` 仅为容器内路径——挂载仓库时请传入 `volumes`（例如 `/repo:/repo:ro`）。当值为密钥时，请使用 `envFile`（Docker 可读的 `KEY=VALUE` 文件，理想情况下权限为 `0600`）而非 `env`：旧的 `--env K=V` 形式会将它们泄露到 `argv` 和 `docker inspect` 中。`env` 与 `envFile` 互斥。

## 限制与非目标

- **没有 `triggerType: "once"` 时不支持一次性调度。** 一次性运行可通过 `runAt`/`delaySeconds` 实现；立即运行请使用 `run_task_now`。
- **会话连续性仅限于内置的 `session` 模式。** `new`、`reuse` 和 `last` 覆盖了常见场景；不支持按消息的会话分叉/分支。
- **没有沙箱。** Hooks、Quality Gates 和提示词均以你的用户权限运行。
- **仪表板没有身份验证。** 按设计仅支持 localhost。
- **`<PLUGIN_DIR>/secrets.json` 中的机密以 AES-256-GCM 加密存储**（参见 Secrets 章节）。密钥位于 `secrets.key`；丢失后已存储的值无法恢复。对于更高敏感度的值，请使用环境变量或外部密钥管理器。
- **`allowedTools` / `deniedTools` 限制的是 agent 进程，而非整个任务。** Hooks、Quality Gates 和包装脚本仍以你的用户权限运行，项目级或系统级 `opencode.jsonc` 可以削弱任务范围的拒绝策略。参见 ARCHITECTURE.md 中的权限强制限制。
- **Matrix clones 是独立任务。** 它们会出现在任务列表中（归组于父任务），并像其他运行一样消耗全局并发槽位。

## 本地模型与 day-gate

调度器可以仅在本地 Ollama 模型上运行后台任务和触发任务，云模型仅用于交互式使用，并在 Quality Gate 失败后升级使用。这通过每个任务的 `model` 字段配置，并由插件配置档（`AGENT_STEWARD_TOOL_PROFILE=admin` 用于 `manage_*` 工具；RPC 等价配置通过 `get_settings`/`save_settings`/`get_templates`/`save_template`）强制。

### 默认本地模型角色

| Модель | Квант | Роль |
|---|---|---|
| `qwen3-light:latest` | Q8_0 | дедуп / лёгкая классификация (пресет с `num_ctx 2048`, тот же blob, что 1.7B Q8_0) |
| `hf.co/Qwen/Qwen3-1.7B-GGUF:Q8_0` | Q8_0 | дедуп / лёгкая классификация |
| `hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M` | Q4_K_M | triage (`manage_local_ai`), candidate for small code edits |
| `mimo-v2.6:9b` | Q4_K_M (5.8 GB) | фоновые правки кода (day-gate) |

`gpt-oss-20b` 未安装，默认也不会加载。仅在用户离开机器时，通过 llama.cpp/LM Studio 使用 `--n-cpu-moe` 手动启动。参见 `docs/LOCAL-MODELS.md`。

### OpenAI-compatible Ollama provider (`opencode.jsonc`)

```jsonc
"provider": {
  "ollama": {
    "npm": "@ai-sdk/openai-compatible",
    "name": "Ollama (local)",
    "options": { "baseURL": "http://localhost:11434/v1" },
    "models": {
      "mimo-v2.6:9b": { "name": "MiMo-V2.6-Distill-Qwen-9B Q4_K_M (local code edits)" },
      "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M": { "name": "Qwen3-4B Q4_K_M (triage/code)" },
      "hf.co/Qwen/Qwen3-1.7B-GGUF:Q8_0": { "name": "Qwen3-1.7B Q8_0 (dedup/classification)" },
      "qwen3-light:latest": { "name": "qwen3-light (dedup preset, Q8_0)" }
    }
  }
}
```

### Day-gate 周期

`npm run test:daygate` = `test:validation && test:workflows && test:workspaces && test:guards`
（约 8.6 s，远低于 180 s 预算）。背景中从不运行完整的 `npm test`。

| 名称 | 触发器 | 模型 | qualityGate | 链条 |
|---|---|---|---|---|
| `day-gate` | `git`, `gitPollSeconds=60`, `gitPaths=["src/**","locales/**","skills/**"]`, `gitIgnore=["**/*.md"]` | `ollama/mimo-v2.6:9b` | `npm run build && npm run test:daygate` | `nextTaskOnError=day-gate-escalate`, `timeoutSeconds=600`, `retryCount=0` |
| `day-gate-escalate` | `once`（休眠占位符；仅通过链条运行） | `opencode/big-pickle` | `npm run build && npm run test:daygate` | `allowedTools=["read","edit","glob","grep"]`，诊断通过 `get_task_logs` |

设置：`maxConcurrent=2`，启用原生通知，静默时段关闭。本插件版本中的分诊回退仅为 `rules\|notify\|skip` — 无法将云模型设为分诊回退；云模型仅由升级任务使用。

背景任务不使用 OS 调度器：`schedule_task` 为 git 任务创建不活跃的 ONCE 2099 占位符（`nextRun=null`）；git 监视器在 OpenCode 打开时于插件内部运行，或任务通过 `run_task_now` 启动。

### A/B 实验：角色由 gate 决定，而非基准测试

五道真实 backlog 任务以成对方式运行（4B 对 9B，提示词与 qualityGate 完全相同，顺序执行，`maxConcurrent=1`）。结果：**4B 2/5（40%），9B 2/5（40%）** — 两者均未达到 80% 阈值。9B 在文档任务上明显更快（ANNOUNCEMENTS 42 s 对 420 s 超时，README 298 s 对失败），4B 赢得了小型 SECURITY.md 修复（161 s 对失败），而两者在 i18n 和 `src/index.ts` 任务上均失败（4B 破坏了 locale 目录 / 破坏 TS 语法，9B 输出了非法 tool-call JSON / 构建失败）。

发现了三项基础设施原因并予以修复：(1) OpenCode V2 忽略旧的 `provider`/`npm`/`options` 块，需要 `providers` + `package: aisdk:@ai-sdk/openai-compatible` + `settings`，并禁用 Ollama discovery 插件；(2) `num_ctx 8192` 小于 OpenCode 约 10.7k token 的系统提示词，导致 llama-server 以 1 退出 — 在 100% GPU 下提升至 16384；(3) 全局 `model` 和 `agents.build/plan` 仍指向 4B，因此辅助调用与 9B 争夺 8 GB VRAM。PL-134 空闲看门狗同样计入 CPU 时间，而 GPU 推理期间 CPU 处于空闲；已设置 env `AGENT_STEWARD_COMPLETION_IDLE_SEC=600` / `AGENT_STEWARD_PROGRESS_STALL_SEC=600`，并在 OpenCode 重启后生效。

按照规则“通过率 ≥80% 且时间可接受则保留 4B，否则迁移至 9B”：没有类别符合 4B，但 9B 同样不可靠 — 每次本地编辑都必须经过 gate，失败时升级。角色保持不变：分诊 = 4B，后台编辑 = 9B。完整结果、耗时和 token 数：`docs/LOCAL-MODELS.md`。

## 文档站点（GitHub Pages）

`npm run docs:build`（别名：`node scripts/build-site.mjs`）将 `docs/` 树和根目录的 `README*.md` 渲染为不依赖外部工具或 Jekyll 的静态 `site/` 目录。生成器为每个源文件和 locale 生成一个页面，包含唯一的 `<title>` 和 `<meta name="description">`、canonical URL、Open Graph/Twitter cards、已有 ru/zh 对的 `hreflang` alternates、JSON-LD（落地页使用 `SoftwareSourceCode`，一键安装页使用 `SoftwareApplication`），以及 `sitemap.xml`、`robots.txt` 和 `llms.txt`。本地 Markdown 链接在构建期间解析并校验：指向缺失文件的链接会导致构建失败。英语仍是主要源语言；ru/zh 页面仅在存在对应本地化兄弟页面时发布，因此站点永远不会重复内容。

`SITE_BASE` 覆盖默认的 `https://deadsno.github.io/agent-steward/`（可用于自定义域名）。`SITE_CNAME` 将自定义域名写入 `site/CNAME`，来自 gitignored `deploy-verification/` 目录的文件会被复制到站点根目录，用于 Google Search Console、Yandex Webmaster 和 IndexNow 验证。`site/` 是生成输出，不纳入提交。

操作手册：

1. 校验源码并在本地构建站点：

   ```sh
   npm run build
   node test-docs.mjs        # docs/meta-gate: parity, counters, ROADMAP rules, SEO gates
   npm run docs:build        # writes site/ and checks local links
   ```

2. `.github/workflows/pages.yml` 构建 `site/` 并通过 `actions/upload-pages-artifact` + `actions/deploy-pages` 发布站点。在仓库设置中打开 **Settings → Pages → Build and deployment**，将 **Source: GitHub Actions** 设为来源。不要使用 "Deploy from a branch" 配合 `main` + `/docs`：该模式仅支持 `/` 或 `/docs`，而生成的站点位于 `site/`。启用 Pages 本身属于仓库侧操作，无法由 agent 自动化完成。
3. 首次成功运行工作流后，请验证 `https://<owner>.github.io/<repo>/` 以及翻译后的入口页面。向 `main` 和 `dev` 推送会自动重建站点（向 `dev` 推送会将预览部署到同一 URL）。`verify` 任务会冒烟检查 `/`、`sitemap.xml`、`robots.txt` 和 `llms.txt`；仅当需要跳过冒烟检查时，才设置仓库变量 `SITE_SMOKE=false`。
4. 对于自定义域名，设置仓库变量 `SITE_CNAME`（裸主机名）和 `SITE_BASE`（其 `https://` URL），添加 DNS 记录并启用 **Settings → Pages → Custom domain → Enforce HTTPS**。工作流会将这两个变量传递给生成器，因此域名变更时无需修改代码。
5. 将 GSC/Yandex/IndexNow 验证文件放入 `deploy-verification/`（已加入 .gitignore）——生成器会将它们复制到站点根目录。然后在 Google Search Console 和 Yandex Webmaster 中提交 `sitemap.xml`，并请求重新抓取。
