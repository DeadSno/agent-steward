# 跨平台：Windows → macOS → Linux

Translations: [English](CROSS_PLATFORM.md) · [Русский](CROSS_PLATFORM.ru.md) · [中文](CROSS_PLATFORM.zh.md) · [Türkçe](CROSS_PLATFORM.tr.md).

该插件不再依赖 `schtasks`。调度器是一个抽象层，包含三种实现，并为目标操作系统生成运行包装器。

## 架构

```
src/
  index.ts                     # tools, RPC, plugin lifecycle
  gui.tsx                      # GUI panel (title comes from RPC)
  server.ts                    # web dashboard (dynamic title)
  core/
    scheduler/
      types.ts                 # SchedulerBackend, CreateTaskOptions, RunTaskResult
      index.ts                 # factory createSchedulerBackend() + getSchedulerTitle()
      windows.ts               # WindowsScheduler  (schtasks)
      linux.ts                 # LinuxScheduler    (crontab)
      mac.ts                   # MacScheduler      (launchd / LaunchAgents)
      posix.ts                 # shared base for Linux/macOS (task registry)
      registry.ts              # persistent task registry for POSIX backends
      logs.ts                  # cross-platform task log reader
    wrappers/
      bash.ts                  # .sh wrapper generator for Linux/macOS
    ps-wrapper.ts              # .ps1/.cmd wrappers for Windows (unchanged)
    record-history.ts          # metrics/history + retry/chains (via backend)
    cron-to-schtasks.ts        # cron → schtasks (Windows only)
```

### 接口

```ts
interface SchedulerBackend {
  readonly platform: NodeJS.Platform;
  readonly title: string;              // "Windows Task Scheduler" / "OpenCode Scheduler"
  createTask(options: CreateTaskOptions): Promise<void>;
  deleteTask(name: string): Promise<void>;
  runTask(name: string): Promise<RunTaskResult>;
  listTasks(): Promise<ScheduledTaskInfo[]>;
  pauseTask(name: string): Promise<void>;
  resumeTask(name: string): Promise<void>;
}
```

工厂从 `process.platform` 中选取实现：
`win32 → WindowsScheduler`、`darwin → MacScheduler`，其余情况 → `LinuxScheduler`。

## 各操作系统如何工作

### Windows
- 任务通过 `schtasks` 注册到 Windows 任务计划程序，位于 `\OpenCode\agent-steward\`（配置文件使用 `\OpenCode\agent-steward-<profile>\`）。旧的 `\OpenCode\windows-scheduler\` 文件夹仍会被读取、重命名，并按需删除。
- 如果操作系统拒绝该操作（`Access is denied`——需要在加固机器上提权才能注册任务的场景），同一命令将通过 Windows 提权提示框（`ShellExecute` 动词 `runas`）重试，因此 OpenCode 本身无需以管理员身份运行。只有会修改计划程序的命令才会请求提权；读取操作从不请求。可通过 `AGENT_STEWARD_NO_UAC=1` 禁用，并在无法显示提示框的场景下跳过（服务、session 0）。
- 包装脚本：`run-task.ps1`，以及位于 `%APPDATA%\opencode\agent-steward\wrapper` 中的每个任务的 `run-<name>.cmd`。旧的 `%APPDATA%\opencode\windows-scheduler` 目录会在首次启动时迁移。
- 日志：`%APPDATA%\opencode\agent-steward\logs\<name>.log`。
- cron 会被转换为 schtasks（`convertCronToSchTasks`）——与之前的模式相同。
- 提示内容在 `--` 之后传递给 `opencode run`，因此以 `-` 开头的提示不会被误认为标志参数。包装脚本会在 `CreateProcess` 之前拒绝超过 30 000 个字符的提示（命令行长度上限为 32 767 个字符）。
- 超时看门狗：使用 `Get-CimInstance` 读取进程树；如果 CIM 失败或返回空结果，包装脚本会回退到 `Get-WmiObject`，然后检查 `tasklist`/`Get-Process`。如果无法获得任何树数据，它会采取关闭策略并运行 `taskkill /F /T /PID <root>`，以免留下仍在运行的孙进程。

### Linux
- 任务位于受管理的 `crontab` 区块中：

  ```
  # >>> opencode-scheduler:agent-steward >>>
  # task: my-task
  */5 * * * * /bin/bash '/…/wrapper/run-my-task.sh' >> '/…/logs/my-task.log' 2>&1
  # <<< opencode-scheduler:agent-steward <<<
  ```

- 缺少 `:<folder>` 后缀的旧版区块仍会被读取并删除。
- 暂停 = 以 `# PAUSED: ` 开头的行（区块将从注册表重建）。
- 带有 `file` 触发器的任务永远不会进入 crontab — 插件的 FileWatchManager 负责启动它们。
- 包装脚本：`~/.config/opencode/agent-steward/wrapper/run-<name>.sh`（chmod 0755）。
- 完整的 cron 语法（不同于 Windows），因为 crontab 原生支持它。
- 一次性任务（`once`）：使用 `at -t`；如果未安装 `at`，插件会回退到独立的 `sleep && command` 进程（注册表中的 `pid:<pid>`）。回退方案无法在重启后存活 — 请安装 `at` 包以支持持久化的一次性运行。`at -t` 的最小时间单位为分钟，因此 `runAt` 中的秒数会被忽略（最多提前 59 秒）；macOS 的 launchd 通过 `StartCalendarInterval.Second` 保留精确秒数。
- 删除/重建只会触碰它自己的区块；其他 `crontab` 行保持不变。
- 未闭合的插件区块（有 begin 标记但没有 end）会按闭合失败处理：插件会报告错误且不重写 crontab，因此标记之后的用户行永远不会丢失。

### macOS
- 任务以 LaunchAgent plist 形式存放在 `~/Library/LaunchAgents/com.opencode.scheduler.<name>.plist`。
- 调度：`* * * * *` 和 `*/N` 使用 `StartInterval`，`M * * * *`、`M H * * *`、`M H * * D` 使用 `StartCalendarInterval`。
- 暂停 = `launchctl unload -w`（旧版）或 `bootout gui/<uid> <plist>` + `launchctl disable gui/<uid>/<label>`（macOS 13+）；恢复 = `launchctl load -w` 或 `enable` + `bootstrap gui/<uid> <plist>`。
- 安装已暂停的任务会写入 plist，但从不调用 `load -w`（否则会清除暂停状态）。在旧版 macOS 上，`unload -w` 会向覆盖数据库写入 `Disabled`，因此下次登录后 agent 仍处于禁用状态；在 macOS 13+ 上，`bootout` 仅卸载 agent，因此插件还会额外调用 `launchctl disable`——否则 launchd 会在下次登录时加载该 plist。
- `launchctl load` 失败不会被忽略：安装/恢复错误会附带命令、退出码和 stderr（例如 plist 损坏时的 `Invalid property list`）。
- 包装脚本与 Linux 相同，为 `.sh`；配置路径：
  `~/.config/opencode/agent-steward/`（或 `$XDG_CONFIG_HOME`）。

### 共享 POSIX 包装脚本（`.sh`）
- 进入工作目录，使用 `opencode run` 运行，提示词从文件读取。
  提示词位于 `--` 之后，因此开头的 `-` 不会被当作选项。
- argv 兜底逻辑会拒绝 `PROMPT_BYTES >= 131072`：Linux 的 `MAX_ARG_STRLEN`
  包含末尾的 NUL，因此最多只能容纳 131 071 个有效载荷字节。
- 日志使用 `>>` 追加写入，并添加时间戳前缀。
- 通过原子 `mkdir` 实现加锁——可防止并行运行。
- 锁所有者由 Node/PS/bash 写入为 `<pid>-<iso>`；旧的 `<iso>|<pid>`（PS）
  和裸 `<pid>` 仍会被读取，因此一个运行中的锁不会被其他运行时驱逐。
- 启动时，插件会读取 `<task>.lock` 和 `<task>.lock.d/pid` 的所有者：
  锁目录仅在 PID 已死或不存在时才被驱逐；过期时间作为兜底。
- 超时：子进程 + 看门狗（先 `TERM`，再 `KILL`）。
- 质量门禁：`bash -lc "<command>"`（Windows 上 `cmd.exe /c` 的等价实现）。
- 指标：`node "<record-history.js>" <task> <status> <started> <duration> <error> "-" "-"` —
  与 PowerShell 包装脚本使用相同的契约，因此历史/指标/重试/链式调用在任意环境均可工作。
- `PATH` 扩展为 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、`~/.bun/bin`。

## 功能矩阵

| 能力 | Windows | Linux | macOS |
|---|---|---|---|
| 调度器后端 | `schtasks` | `crontab` | `launchd` LaunchAgents |
| 原生 cron 子集 | `* * * * *`、`*/N * * * *`（N ≤ 1439，60 % N = 0）、`M * * * *`、`M H * * *`、`M H * * D` | 完整 cron | 与 Windows 相同的子集 |
| 其他 cron 表达式 | 每分钟轮询 + 调度门控 | 原生 cron | 每分钟轮询 + 调度门控 |
| 月中/周中的 `*/N` | 非原生 → 轮询 | 原生 | 非原生 → 轮询 |
| 暂停 / 恢复 | `schtasks /change /disable` / `/enable` | 管理块中的 `# PAUSED:` 行 | 旧版 `unload -w` / `load -w`；macOS 13+ `bootout` + `disable` / `enable` + `bootstrap` |
| 文件触发器 | 进程内 `FileWatchManager` | 相同 | 相同 |
| 任务包装器 | `.cmd` + `.ps1` | `.sh` | `.sh` |
| 日志 | `%APPDATA%\opencode\agent-steward\logs` | `~/.config/opencode/agent-steward/logs` | 与 Linux 相同 |
| `secrets.key` 保护 | `icacls`（仅所有者）+ `chmod` 回退 | `chmod 0600` | `chmod 0600` |
| 仪表盘 | `127.0.0.1`，动态标题 | 相同 | 相同 |
| DAG / 矩阵 / 质量门控 / 通知 | 插件内，与操作系统无关 | 相同 | 相同 |

### 妥协之处

1. **每分钟轮询。** 原生子集之外的 cron 表达式，以及使用非系统 IANA 时区的任务，均由操作系统调度器每分钟启动；`schedule-gate` 决定是否执行该次运行。代价是每个任务每分钟产生一个短生命周期包装进程。
2. **`M H */N * *` 有意不转换为 `schtasks /sc DAILY /mo N`。**
   cron 从每月 1 日开始计数，并在月末重置；`/mo N` 从任务创建日期开始计数且不会重置。这两种排程并不等价，因此表达式保留在轮询模式下。原生变体需要使用显式的 `/d` 列表配合 `MONTHLY`，而不是 `DAILY /mo N`。
3. **夏令时（DST）。** 门控使用本地墙上时钟时间。不存在的时刻（春季前移）会被跳过；模糊的时刻（秋季后移）在首次出现时运行。
4. **Windows 上的 `*/N * * * *`** 仅在 `60 % N = 0` 且 `N ≤ 1439` 时是原生的。否则任务回退到轮询模式，因为 `schtasks /mo N` 从创建时刻开始计数，而 cron 从小时开始计数。
5. **POSIX 包装器、crontab 和 launchd 从未在真实的 Linux/macOS 主机上执行**（参见 Limitations）；语法和转义仅由测试覆盖。

## GUI 与仪表盘
- 标题是动态的：Windows 上为 "Windows Task Scheduler"，macOS/Linux 上为 "OpenCode Scheduler"。
- 标题来自 `get_platform` RPC 方法 → `{ platform, title }`。
- 标题用于 GUI 面板、错误回退面板以及仪表盘的 `<title>/<h1>`。
- 按钮、状态、表格、DAG 和指标均不依赖操作系统。
- 工具描述（`schedule_task` 等）替换为实际的调度器名称。

## 构建与检查
- `npm run build` — OK，无错误。
- `npm run build:gui` — OK（`gui-experimental.cjs`，约 47.7 kB）。
- 运行时已验证：
  - win32/darwin/linux 的标题；
  - 多个表达式上的 `cronToLaunchdSchedule`；
  - Windows 上的实时 `listTasks()` — 任务以短名称返回（无前缀）；
  - `shellQuote` 转义（引号、空格、西里尔字母）；
  - `dist/index.js` 导入正常，`dist` 不直接引入 `schtasks.js`。

## 限制与需在真实机器上验证的内容
1. `.sh` 包装器和 crontab/launchd **从未执行** — 当前 Windows 机器没有 `bash`/WSL。语法和转义已手工检查；仍需在 Linux 和 macOS 上运行验证。
2. cron → launchd 支持与 Windows 相同的有限模式集合
   （`* * * * *`、`*/N * * * *`、`M * * * *`、`M H * * *`、`M H * * D`）。
   Linux 获得完整 cron。
3. Windows 任务前缀现在是 `\OpenCode\agent-steward\`（旧版 `\OpenCode\windows-scheduler\` 仍被识别）；插件 id 保留以维持向后兼容。
4. `src/schtasks.ts` 仍作为旧脚本（`test-create.cjs`、`test-run.cjs`）的轻量 shim 保留；
   所有逻辑现已位于 `core/scheduler/windows.ts`。
