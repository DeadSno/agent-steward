# 迁移指南

Translations: [English](MIGRATION.md) · [Русский](MIGRATION.ru.md) · [中文](MIGRATION.zh.md) · [Türkçe](MIGRATION.tr.md).

本文档的英文版本见 [MIGRATION.md](MIGRATION.md)。

如何将现有的自动化任务从 cron、systemd 定时器、launchd、Windows Task Scheduler 或其他调度器插件迁移到 `agent-steward`（插件 id `opencode-windows-scheduler`）。

- [开始之前](#开始之前)
- [从 cron / crontab 迁移](#从-cron--crontab-迁移)
- [从 systemd 定时器迁移](#从-systemd-定时器迁移)
- [从 launchd 迁移](#从-launchd-迁移)
- [从 Windows Task Scheduler 迁移](#从-windows-task-scheduler-迁移)
- [从其他调度器插件迁移](#从其他调度器插件迁移)
- [批量导入和导出](#批量导入和导出)
- [验证清单](#验证清单)
- [常见陷阱](#常见陷阱)
- [回滚](#回滚)

## 开始之前

1. **安装与构建。**

   ```bash
   npm install -g agent-steward
   ```

   将插件添加到 `opencode.json` 并重新加载 OpenCode（V2 会自动重新加载配置；V1 需要重启 OpenCode）。如果启用了 OpenCode 内置的调度功能，请将其关闭，以免两个调度器执行相同的工作。

2. **检查 Node 版本。** `node --version` 必须为 22.22+（内置 SQLite 驱动自 22.13 起稳定，chokidar 6 需要 22.22+；曾经要求 26.4 的 `@opentui/core` 已在 CUT-1 中移除——见 [COMPATIBILITY.md](COMPATIBILITY.md)）。

3. **盘点旧任务。** 为每个任务记录：名称、调度计划、命令、工作目录、环境变量、超时时间，以及“成功”意味着什么。最后一项将成为你的 Quality Gate。

4. **暂时不要删除旧任务。** 让两个调度器并行运行几天，然后再移除旧条目。

## 从 cron / crontab 迁移

cron 表达式是兼容的（五个字段），区别在于命令的写法。

**之前（crontab）**

```cron
0 2 * * * cd /srv/api && /usr/bin/git pull && /usr/bin/npm test >> /var/log/api.log 2>&1
```

**之后（代理工具或 GUI）**

```json
{
  "name": "api-nightly",
  "schedule": "0 2 * * *",
  "workingDirectory": "/srv/api",
  "beforeScript": "git pull --ff-only",
  "prompt": "Inspect the repository, apply safe dependency updates, and explain every change you made.",
  "qualityGate": "npm test",
  "timeoutSeconds": 1800
}
```

映射表：

| Cron 概念 | 调度器中的等价物 |
| --- | --- |
| `cd /path && command` | `workingDirectory` 或 `workspaceId` |
| `>> file 2>&1` | 日志文件自动写入（`logs/<task>.log`） |
| `&&` 链式命令 | `beforeScript`、`prompt`、`qualityGate`、`afterScript` |
| 检查退出码 | Quality Gate |
| `MAILTO` | webhook 通知 |
| `%` 转义 | 不需要；将提示词写成普通文本即可 |
| `@reboot` | 不支持；请使用文件/MCP 触发器或高频 cron |

注意事项：

- 不支持 `@daily`、`@hourly` 等宏——请写成 `0 0 * * *`、`0 * * * *` 等。
- `@reboot` 和 `@yearly` 没有直接等价物。
- cron 环境非常精简。包装器继承的是操作系统调度器条目中的用户环境，而不是你交互式 shell 的环境。使用绝对路径比依赖 `.bashrc` 中的 `PATH` 更安全。

## 从 systemd 定时器迁移

插件在 Linux 上通过用户 crontab 进行调度，因此迁移时需将 systemd 的 calendar 语法转换为 cron 表达式。

**之前**

```ini
# api-nightly.timer
[Timer]
OnCalendar=*-*-* 02:00:00
Persistent=true
```

```ini
# api-nightly.service
[Service]
WorkingDirectory=/srv/api
ExecStart=/usr/bin/npm run nightly
```

**之后**

```json
{
  "name": "api-nightly",
  "schedule": "0 2 * * *",
  "workingDirectory": "/srv/api",
  "prompt": "Run the nightly routine described in package.json and summarize the result.",
  "qualityGate": "npm test"
}
```

| systemd | 调度器 |
| --- | --- |
| `OnCalendar=*-*-* 02:00` | `0 2 * * *` |
| `OnUnitActiveSec=15min` | `*/15 * * * *` |
| `WorkingDirectory` | `workingDirectory` / `workspaceId` |
| `Environment=` | 在钩子中设置，或在用户环境中设置 |
| `TimeoutStartSec` | `timeoutSeconds` |
| `Persistent=true` | 错过的 cron 时间窗口会在下次启动时补跑（见 `src/core/catch-up.ts`） |
| `Requires=` / `After=` | `dependsOn` |

只有在新的任务至少成功运行一次后，才禁用旧的 unit：`systemctl --user disable --now api-nightly.timer`。

## 从 launchd 迁移

**之前**

```xml
<key>StartCalendarInterval</key>
<dict><key>Hour</key><integer>2</integer></dict>
```

**之后**

```json
{
  "name": "mac-nightly",
  "schedule": "0 2 * * *",
  "workingDirectory": "/Users/me/projects/api",
  "prompt": "Run the nightly maintenance and report anything unusual."
}
```

| launchd | 调度器 |
| --- | --- |
| `StartCalendarInterval` | cron 表达式 |
| `StartInterval`（秒） | `*/N * * * *`（分钟粒度） |
| `WorkingDirectory` | `workingDirectory` |
| `StandardOutPath` / `StandardErrorPath` | 自动生成的日志文件 |
| `RunAtLoad` | 不支持；请手动运行或使用文件触发器 |

## 从 Windows Task Scheduler 迁移

现有任务通常指向 `.bat`/`.ps1` 文件或命令行。

**之后**

```json
{
  "name": "win-nightly",
  "schedule": "0 2 * * *",
  "workingDirectory": "C:\\projects\\api",
  "prompt": "Run the nightly maintenance for this repository.",
  "qualityGate": "npm test"
}
```

| Task Scheduler | 调度器 |
| --- | --- |
| 触发器“每天” | `0 2 * * *` |
| 触发器“登录时” | 使用 `runWhenLoggedOff: false`（默认值）：任务在创建用户的交互式会话中运行 |
| “无论用户是否登录都运行” | `runWhenLoggedOff: true` 通过 `schtasks /ru SYSTEM` 注册任务（会话 0，没有用户配置文件或映射驱动器） |
| “如果任务运行时间超过以下时间则停止” | `timeoutSeconds` |
| “如果任务已在运行” | 使用锁文件，第二次运行会被 `skipped` |
| 操作“启动程序” | 你用提示词描述目标，而不是给出命令 |
| 多个操作 | `beforeScript` + `prompt` + `qualityGate` + `afterScript` |

只有在验证新任务无误后再删除旧任务：`schtasks /delete /tn "<old task>" /f`。

## 从其他调度器插件迁移

没有通用的导入器，因为各插件的定义格式不同。工作流如下：

1. 列出旧任务，复制它们的调度计划、提示词和工作目录。
2. 使用 `schedule_task` 或 GUI 重新创建它们。
3. 如果旧插件可以导出 JSON，请将其转换为下面的导入格式，并使用 `transfer_tasks` 的 `action: "import"`（RPC 层：`import_tasks`）——校验会逐条报告错误。
4. 在第一次任务时间重叠之前禁用旧插件。

## 批量导入和导出

**导出格式**

```json
{
  "version": 1,
  "exportedAt": "2026-01-01T00:00:00.000Z",
  "tasks": [
    {
      "name": "api-nightly",
      "schedule": "0 2 * * *",
      "prompt": "Nightly maintenance.",
      "qualityGate": "npm test",
      "workspaceId": "ws-api"
    }
  ]
}
```

**导入**

从 GUI 使用代理工具 `transfer_tasks`（`action: "import"`），或直接使用 `import_tasks` RPC 方法。规则如下：

- `name` 和 `prompt` 必填。
- `cron` 任务需要调度计划；`file` 任务需要 `watchPath`；`mcp-event` 任务需要 `mcpEvent.event`。
- 矩阵任务不能同时设置 `workspaceId`，且 `matrix.workspaceIds` 不能为空。
- 工作区 id 必须存在于目标安装中，否则该记录会被拒绝。
- 错误按记录逐条报告；有效记录会被导入。

工作区不会作为目录导出——请先用 `manage_workspaces` 重新创建它们，然后手动映射旧路径。

## 验证清单

对每个已迁移的任务：

1. 使用任务名执行 `dry_run`——检查顺序、依赖关系和预估时间。
2. 执行 `run_task_now`——确认日志中显示了预期的工作。
3. 在 `get_history` 中检查 Quality Gate 的结果。
4. 确认下一次计划运行的“next run”时间戳正确。
5. 对于矩阵任务，在仪表板中展开父任务，验证每个克隆的工作区路径都正确。
6. 在删除旧定义之前，至少等待一次自然触发的计划运行。

## 从 `opencode-windows-scheduler` 迁移到 `agent-steward`（包重命名）

npm 包 `opencode-windows-scheduler` 在里程碑 **Д7**（发布 `agent-steward@0.0.2`）重命名为 `agent-steward`。本节仅涵盖重命名这一项迁移——任务定义、调度计划、历史记录和配置**均未改变**。

### 变化内容

| 项目 | 之前（`opencode-windows-scheduler`） | 之后（`agent-steward`） |
|------|--------------------------------------|-------------------------|
| npm 包名 | `opencode-windows-scheduler` | `agent-steward` |
| GitHub 仓库 | `DeadSno/opencode-windows-scheduler` | `DeadSno/agent-steward` |
| 安装命令 | `opencode plugin add opencode-windows-scheduler` | `opencode plugin add agent-steward` |
| V1 配置键 | `"plugin": ["opencode-windows-scheduler"]` | `"plugin": ["agent-steward"]` |
| V2 配置键 | `"plugins": ["opencode-windows-scheduler"]` | `"plugins": ["agent-steward"]` |
| `plugin id` | `opencode-windows-scheduler` | 相同（不变） |
| 状态路径 | `%APPDATA%\opencode\windows-scheduler` / `~/.config/opencode/windows-scheduler` | `%APPDATA%\opencode\agent-steward` / `~/.config/opencode/agent-steward`（自动迁移） |
| Windows 任务文件夹 | `\OpenCode\windows-scheduler\` | `\OpenCode\agent-steward\`（仍识别旧文件夹） |

**改变的是 npm 包名、配置项以及面向用户的数据/任务路径。** 插件 id、SQLite 文件名和日志文件名保持不变。首次启动时，旧状态目录会被复制到新位置，配置中的绝对路径会被重写；现有任务和历史记录会保留下来。

### 迁移步骤

1. **更新 OpenCode 配置**（`opencode.jsonc`）——该值是 npm 包名，因此要改为 `agent-steward`：

   V1：
   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugin": ["agent-steward"]
   }
   ```

   V2：
   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["agent-steward"]
   }
   ```

   插件报告的 `plugin id` 仍然是 `opencode-windows-scheduler`。OpenCode V2 会自动重新加载配置（如有需要可使用 `/reload`）；V1 请在保存后重启 OpenCode。

2. **从新包安装**：

   ```bash
   opencode plugin add agent-steward
   ```

   仍列出 `opencode-windows-scheduler` 的现有安装在精简的再导出包装器被废弃之前仍可正常工作。

3. **旧包（`opencode-windows-scheduler`）**——在一个 major 版本内仍作为围绕 `agent-steward` 的精简再导出包装器发布。它只接收关键补丁。如果你已经安装了该包，无需采取任何操作；该包在 npm 上已被标记为废弃（`Use agent-steward: npm i -g agent-steward`，1.5.8/1.5.9/1.5.10 — 见 `.opencode/skills/dev-to-release/SKILL.md` 中的 X-1/X-2）。

4. **验证**——对任意现有任务运行 `dry_run` 并确认它可执行。通过 `get_history` 检查最近的运行记录。任务行为不应发生变化；首次启动后，你的数据会出现在新的状态目录中。

5. **在目录自动迁移后重新注册操作系统条目（QW-15.1）。** 从 `.../opencode/windows-scheduler` 到 `.../opencode/agent-steward` 的一次性复制会重写被复制的包装器脚本中的绝对路径，但**不会**重新注册 `schtasks` / `crontab` / `launchd` 条目：这些条目仍然指向旧的包装器路径。在重新创建条目之前，计划运行可能会继续把历史记录和日志写入旧状态目录，而插件读取的却是新目录。要完成迁移，请使用 `update_task` 重新保存**每一个**现有任务（它会执行 delete + create 并重新生成操作系统条目），或者删除后重新创建任务。仅执行 `dry_run` 不会更新操作系统注册。如果无法立即重新注册，请保留旧目录不动，并把这次自动复制视为数据备份，而不是完全无缝的迁移。

### 回滚

重命名前后，`plugin id`、SQLite 文件名和日志名称完全相同，因此插件本身无需回滚。如果你更希望使用旧的 npm 包名，可以在精简再导出包装器仍在发布期间把配置项改回 `opencode-windows-scheduler`。请注意，迁移后 `agent-steward` 是权威的状态目录：如果旧包必须读取迁移后的数据，请把它复制回旧路径。

## 本地 AI / 分类迁移

如果你正从一个使用云端 AI 进行轻量级任务分类/triage 的配置迁移，可以把这部分负载转移到本地模型以节省 token：

1. 安装 Ollama：`ollama serve` 和 `ollama pull qwen3:4b`（对于内存受限的机器可选更小的模型——层级推荐见 `docs/LOCAL-AI.md`）。
2. 通过 `manage_local_ai({action: "update", mode: "auto", ...})` 或 GUI 通知面板配置分类。
3. 先用 `shadow` 模式启动，这样决策会被记录但不会生效；当置信度可接受时再切换到 `auto`。
4. Ollama 是可选的——如果它不可用，插件会回退到纯规则模式（fail-open），并且绝不会阻塞通知。

## 常见陷阱

| 现象 | 原因 | 修复方式 |
| --- | --- | --- |
| 历史记录中出现 `skipped` | 上一次运行仍持有锁 | 等待，或降低 `timeoutSeconds` |
| 每次运行都 `timeout` | 代理需要更多时间 | 提高 `timeoutSeconds` |
| Quality Gate 失败但工作看起来正常 | gate 在任务目录而非子目录中运行 | 在命令前加上 `cd subdir && ...` |
| 代理找不到项目 | 没有设置 `workingDirectory`/`workspaceId`，因此它在插件目录中运行 | 设置工作目录 |
| 导入时提示“工作区路径不存在” | 工作区 id 属于另一台机器 | 重新创建工作区并重新映射 id |
| 迁移后同时出现两次运行 | 旧调度器仍然启用 | 禁用旧任务 |
| Cron 被拒绝 | 表达式无法通过 `schtasks` 表达 | 使用受支持的模式（`*/N`、固定分钟/小时、工作日） |
| 提示词在夜间表现不同 | 交互式 shell 环境与调度器环境的差异 | 使用绝对路径，避免依赖 alias 的命令 |
| 本地 AI（Ollama）不可达 | `manage_local_ai` 测试失败或分类回退到规则 | 运行 `ollama serve`、`ollama pull <model>`，检查 `OLLAMA_CONTEXT_LENGTH` |
| 本地 AI 置信度过低 | 规则代替 LLM 触发，token 用量超出预期 | 在 `manage_local_ai` 中提高 `confidenceThreshold`，并在审计中查看规则触发原因 |

## 回滚

如果出现问题：

1. 重新启用旧任务（它们从未被删除）。
2. 对已迁移的任务执行 `pause_task`，或将其删除。
3. 在进行重大更改之前导出插件定义：`transfer_tasks` 的 `action: "export"`（RPC：`export_tasks`）会生成一个 JSON 文件，你可以在任何机器上重新导入。

定义存放在 `scheduler.db` 中；删除插件目录会清除所有状态。如果之后可能还需要这些定义，请先导出。
