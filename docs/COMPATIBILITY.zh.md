# OpenCode 版本兼容性

Translations: [English](COMPATIBILITY.md) · [Русский](COMPATIBILITY.ru.md) · [中文](COMPATIBILITY.zh.md) · [Türkçe](COMPATIBILITY.tr.md).

本文档的英文版本位于原始文件 [COMPATIBILITY.md](COMPATIBILITY.md) 中。

OpenCode 版本的统一契约，该包所适配的版本。README、CI 和测试的真理来源：如果此处的数字与代码不一致——在此处修改并同步其余内容。

## 版本矩阵

| 线路 | 最低版本 | 验证版本 | 状态 | 入口点 |
|---|---|---|---|---|
| **V1** (`1.x`) | `1.18.29` | `1.19.6` (`1.19.x` 分支的最新版本；dev 依赖中锁定 `1.19.5`) | 自 `1.5.6` 起支持 | 配置中的 `plugin`，SDK `@opencode-ai/plugin` |
| **V2** (`2.x`) | `2.2.7` | `2.2.7` 和 `2.3.0` (CI 作业 `compat-v2`) | 自 `1.0.0` 起支持 | 配置中的 `plugins`，SDK `@opencode/plugin` |

## V1 / V2 表面矩阵

| 功能 | V1 (`>=1.18.29`) | V2 (`>=2.2.7`) | 注释 |
|---|---|---|---|
| 34 个代理工具 | 是，`tool()`；无 `options.codemode` | 是，`ctx.tool.transform`；`options: { codemode: true }` | 名称、架构和处理程序相同 |
| Code Mode 运行器目录 | 34 中的 8 个工具 | 34 中的 8 个工具 | 桥接器/运行器限制，而非注册表限制：其余 26 个通过名称通过 MCP、CLI 和 HTTP RPC 调用 (QA-D316-19) |
| 钩子 (tool / session / event / config) | 是，`Hooks` 中的字符串键 | 是，类型化的 `ctx.*` 域 | API 存在，但插件**不使用**它 — 参见下文 |
| TUI 面板“调度器” | 是，`src/tui-v1.tsx`；路由 `/scheduler` + 侧边栏快照 | 是，`src/tui.tsx`；响应式存储 | **两条线路**，一个模块 `./tui` |
| GUI 面板 | **无** | 是 | V1 中缺少 subpath `@opencode/plugin/gui` |
| RPC 方法 (`get_platform` 等) | **无** | 是 | V1 中缺少 subpath `@opencode/plugin/rpc` |
| HTTP 仪表板 | 是 | 是 | 不依赖插件 API |
| DAG、matrix、门控、历史记录、通知 | 是 | 是 | 共享内核 |
| SQLite 状态 | 是 | 是 | `<PLUGIN_DIR>/scheduler.db` |
| 配置键 | `plugin` | `plugins` | 各自线路的键；参见“按线路配置” |

**明确：** GUI 和 RPC — 仅限 V2。TUI — 两条线路：`package.json` 声明 `exports["./tui"] = "./src/tui.tsx"` (如 OpenCode 文档中针对插件包所述)，该模块导出 `{ ...v2Tui, tui: tuiV1 }`：V2 读取 `setup`，V1 读取 `tui`。包不承诺在 V1 中提供 GUI/RPC，也不将 TUI 面板替换为存根。

**按线路配置。** 键由 OpenCode 加载器选择，而非插件：包本身不读取 `plugin` 或 `plugins`，因此外部字段不能导致其代码崩溃。V1 使用 `opencode.jsonc` 中的键 `plugin` 连接，V2 使用键 `plugins` 或命令 `opencode plugin add agent-steward`。两个键同时不需要。两条线路的示例 — 在 README (en/ru/zh) 中。

**V1 中的 TUI。** `src/tui-v1.tsx` 实现 `TuiPluginModule` 并与 V2 使用相同数据：`getJobsView`、`groupJobsForDisplay`、`statusIcon`、`formatJobLog`。V1 TUI 功能：

- 路由 `/scheduler` — 任务完整列表、选择和操作 run / pause / resume / log；每次更新后路由重新注册，因此数据保持新鲜；
- 槽 `sidebar_content` — 注册时刻的列表快照：V1 API 不返回槽的取消订阅函数，因此无法重绘；
- 调色板命令 — 操作、打开面板、刷新、按列表导航 (`Ctrl+Shift+J`、`Ctrl+Shift+↑/↓`、`Ctrl+Shift+Enter`)；
- 选定任务存储在 `api.kv` (`opencode-windows-scheduler.selected`) 中；
- 5 秒定时器和取消订阅在 `api.lifecycle.onDispose` 中移除。

槽限制 — 并非回归，而是 V1 API 的属性；在 V2 中，面板通过响应式存储 `ctx.storage` 更新。

**钩子未被有意使用。** 插件在 V2 中不订阅 `ctx.tool.hook`、`ctx.permission.hook` 和 `ctx.event.subscribe`，在 V1 中不订阅 `Hooks.tool.execute.before/after`、`Hooks.event`、`Hooks.permission.ask`：

- 审计 — `createToolSpecs` 中每个工具周围的 `withAudit` 包装器，因此在两条线路中日志规则相同，不依赖 hook-API；
- 权限 — `src/core/permissions.ts` 中的 `resolvePermissions`/`buildOpencodeConfig` 在后台启动 env 中，而非拦截调用；
- 事件 — `createRuntime` 中提升的工具 `emit_event`、file-watcher 和 git-trigger。

对 D3 的推论：V1 适配器不需要钩子 — 通用处理程序和 `createRuntime` 即可。`test-docs` 监控共享代码是否开始引用 V2 专用域，而未更新本节。

**单一关闭处理程序。** 两条线路使用同一个 `createShutdownHandler(runtime, registrations)`：`shutdownGate.begin()` → 释放注册 → `runtime.dispose()` → 关闭仪表板 → 等待活动的 in-process 操作 → `closeDb()`。V2 从 `setup(ctx)` 返回此清理，V1 — 从 `server()` (З3.1) 返回；顺序和超时 `15_000` ms 相同。

**双重导出。** 在 `src/index.ts` 中：

- `const v2Plugin = Plugin.define({ id, setup })` — V2 入口点；
- `const v1Plugin: V1PluginModule = { id, server }` — V1 入口点，`server()` 调用 `createV1Hooks()`；
- `export default { ...v2Plugin, ...v1Plugin }` — 每条线路读取其自身字段 (`setup` 或 `server`) 并忽略他人的。

`createV1Hooks()` 提升相同内核 (`createRuntime`)，收集相同 `createToolSpecs`，附加相同 `withAudit`，将 `Tool.Result` 转换为 V1 `ToolResult` (`{ output, metadata }`)，并返回带有 `tool` 和 `dispose` 的 `Hooks`。仪表板共享 — `startSchedulerDashboard()`；V1 中不注册 GUI、RPC 和技能，因为该处没有其 API。

**V1 中的工具。** `createV1Tools(runtime)` 返回全部 34 个规范。`args` 是 `z.ZodRawShape` (`z.object(...).shape`)，如 V1 `tool()` 所要求；架构由根 `zod@4.6.7` 构建，由 V1 SDK 中的副本 `zod@4.1.8` 验证 — 主版本兼容性在 `test-dual-entry.mjs` 中检查。V1 `tool()` 没有参数 `options`，因此在 V1 中不传递 `codemode: true`：工具以通常方式调用，而非通过 code mode。这不影响行为 — 处理程序、审计和结果共享；区别仅在于代理调用方式。

## 兼容性如何验证

| 检查 | 覆盖内容 |
|---|---|
| `test-dual-entry.mjs` | default export 形式 (`id`、`setup`、`server`)、`createV1Hooks` → `tool` + `dispose`、34 个工具、与 V2 注册表 `createToolHandlers` 的名称匹配、zod 跨版本 |
| `test-v1-integration.mjs` | 实际 V1 路径：`server({ directory })`、隔离的 `OPENCODE_SCHEDULER_HOME` 和仪表板端口、三个只读工具、重复 `dispose` |
| `test-docs.mjs` | 文档和代码中的契约：`exports["./tui"]`、`sidebar_content`、键 `plugin`/`plugins`、状态不变量 |
| `test-surface-contract.mjs` | 单一表面守卫：34 个工具和 63 个 RPC (计数 + 名称 SHA-256)、`SCHEMA_VERSION`、外部契约和 `package.json`、此文件及 CI 中的 Node/OpenCode V1/V2/MCP 版本；OpenCode/MCP subpath 导入允许列表 |
| CI `compat-v1` / `compat-v2` | 单独作业：V1 SDK `1.19.x` 和 V2 SDK `2.3.0` (安装在 `2.2.7` 之上)，不阻塞三个操作系统的矩阵 |

通过 OpenCode CLI 进行完整加载需要模型和工作凭据，因此 CI 中不启动：`run` 使用实战密钥仍为手动检查。自动证明入口点级别和实际 `server()`，包括 SQLite、恢复和工具注册。

## 运行器可用性

显式 `docker` 或 `ssh` 是隔离请求，而非提示。在 ST-118.1/ST-118.2 之后，此类传输采用 fail-closed 模式：缺少 `image` (docker)、`host` (ssh) 或 `docker`/`ssh` 二进制文件会引发 `RunnerUnavailableError` (`code: "RUNNER_UNAVAILABLE"`)，任务以非零代码完成并**不执行其命令**。不允许静默降级到 local。唯一的显式本地退出 — `runner.optOut: true`；如果未设置 `runner` 字段，则保留之前的隐式 local。Docker/SSH 可用性取决于机器，不在包的兼容性矩阵中 — 在目标主机上检查它。GUI 提示在 `src/shared/runner-form.ts` 中构建，并反映相同的契约。

## 版本记录位置

| 内容 | 位置 | 值 |
|---|---|---|
| V2、构建和 runtime | `dependencies["@opencode/plugin"]` | `^2.2.7` |
| V2、工具架构 | `dependencies["@opencode/schema"]` | `^2.2.7` |
| V1、适配器类型 | `devDependencies["@opencode-ai/plugin"]` | `1.19.5` (pinned) |

`peerDependencies` 故意未声明：插件 API 不是包的 runtime 依赖，由 OpenCode 本身提供。V1 的锁定在 `devDependencies` 中需要，以便适配器针对真实 V1 版本的类型编译，而非“大约相似”的类型。未修改表格即更改这三个值中的任何一个都会导致 `test-docs` 失败。

## 为什么 V1 最低版本为 1.18.29

单个包中的双重兼容性通过对象 `{ ...Plugin.define({ id, setup }), async server() {...} }` 启用：V2 调用 `setup()`，V1 调用 `server()`。此方式出现在 OpenCode `1.18.29` 中。在此之前，V1 仅支持 `server()`，V2 仅支持 `setup()`，因此单个 default export 无法服务两条线路。更低版本需要单独的 legacy-entrypoint；在 `1.5.6` 中没有。

通过 npm 注册表验证：版本 `1.18.29` 已发布，最新 V1 为 `1.19.6` (通过 `npm view @opencode-ai/plugin versions` 在 2026 年 11 月 24 日验证)。

## 为什么 V2 最低版本为 2.2.7

通过 `@opencode/plugin` 发布的类型验证 (47 个 `2.x` 线路版本)：

| API | 出现版本 | 注释 |
|---|---|---|
| `Plugin.define({ id, setup })` | `2.0.0` | 插件内核 |
| `ctx.tool.transform(editor => ...)` | `2.0.0` | 工具注册 |
| `ctx.*` 域 (`location`, `storage`, `event`, `tool`, `session`, `permission`, `agent`, `shell`, `skill`, `command`, `mcp`, `worktree`, `rpc`) | `2.0.0` | 与 `2.2.7` 相同 |
| subpath `./gui` | `2.2.0` | 在 `2.1.4` 中尚不存在 (`404`) |
| subpath `./tui`、`./rpc` (通过 `./*`) | `2.0.0` | |

最低值设为 **2.2.7**，而非 `2.0.0`，这是有意为之：

1. GUI 是包表面的一部分 (`exports` 包含 `./gui-experimental`)，subpath `/gui` 仅在 `2.2.0` 中出现。
2. 包针对 `2.2.7` 类型构建并声明依赖 `^2.2.7`。更低版本未经测试，因此不受支持 — 无法承诺。
3. 在 `2.2.7` 和 `2.3.0` 之间，`Plugin.define` 和 `ctx.tool.transform` 契约未变，因此 `2.3.0` 作为验证版本通过。

内核 (工具、钩子、SQLite、调度器) 在 `2.0.0` 上技术上可工作，但 GUI 部分无法加载。支持 `2.0.0–2.1.x` — 是单独的决定，在 `1.5.6` 中不存在。

## Node.js 最低版本

支持的最低值 — **Node.js 26.4.0**，固定在 `engines.node: ">=26.4.0"` 中。这是有意的阈值，而非 LTS 线路：包有意要求 26.4.0，不承诺在更旧的 Node.js 分支上运行。

硬阻塞器 — `@opentui/core@0.9.0`，其 `engines.node >=26.4.0` (插件 TUI 堆栈)。其他依赖不要求此阈值：`chokidar@6` 仅要求 `>=22.22`，`node:sqlite` — `>=22.5`。正是 TUI，而非 SQLite 或 file-watcher，设定了下限。

在不替换 TUI 堆栈 (`@opentui/core`) 的情况下，无法将阈值降低到 LTS 线路，因此此类降低**未计划** — 尝试锁定 `>=22.22.0` 已导致 `EBADENGINE`。CI 严格检查 26.4.0 并通过 `npm ci --engine-strict` 安装依赖，因此 `engines.node` 与依赖实际边界的不匹配会立即破坏构建。

## V1 契约

以下内容均来自 `@opencode-ai/plugin@1.19.5` (固定在 `devDependencies` 中；最新发布的 V1 为 `1.19.6`)。

**包导出：** `.`、`./tool`、`./tui`、`./v2/*`。subpath `/gui` 和 `/rpc` 缺失 — V1 中不可用 GUI 面板和 RPC 方法。

**模块类型：**

```ts
type PluginInput = {
  client; project; directory; worktree; serverUrl; $
  experimental_workspace: { register(type, adapter): void }
}
type Plugin = (input: PluginInput, options?: Record<string, unknown>) => Promise<Hooks>
type PluginModule = { id?: string; server: Plugin; tui?: never }
```

**钩子 (`Hooks`)：** `dispose`、`event`、`config`、`tool` (工具映射)、`tool.execute.before`、`tool.execute.after`、`permission.ask`、`chat.message`、`chat.params`、`chat.headers`、`command.execute.before`、`shell.env`、`auth`、`provider`，以及组 `experimental.*`。

**工具：** `tool({ description, args, execute })`，其中 `args` 是 Zod 原始架构对象。`@opencode-ai/plugin@1.19.5` 依赖 `zod@4.1.8`，包依赖 `zod@^4.6.7`：主版本相同，V1 不需要单独的 zod 副本。`execute` 接收 `(args, context)` 并返回 `string` 或 `{ title, output, metadata, attachments }`。

**TUI：** 单独的 subpath `@opencode-ai/plugin/tui`；TUI 模块不通过 `setup(ctx)` 注册，而是通过 TUI-API V1 (`api.slots`、`api.route`、`api.kv`、`api.command`)。在 `1.5.6` 中，这是 `src/tui-v1.tsx`，它从与 V2 模块相同的 `exports["./tui"]` 导出。

## V1 中缺少的内容

| 功能 | 原因 |
|---|---|
| GUI 面板 | 缺少 subpath `@opencode-ai/plugin/gui` |
| RPC 方法 | 缺少 subpath `@opencode-ai/plugin/rpc` |
| `ctx.storage` | V1 上下文不提供存储；状态 — 包的 SQLite |
| 类型化域 (`ctx.tool.hook`、`ctx.event.subscribe`) | 在 V1 中，钩子是 `Hooks` 对象中的字符串键；插件都不使用 |

## 状态不变量

这些值在过渡到 `1.5.6` 中的 dual-support 或 `agent-steward` (Д7) 重命名时均不变更：否则用户将丢失历史记录、任务、设置和已创建的操作系统调度器记录。这些值由 `test-docs` 按源代码检查。

| 内容 | 值 | 位置 |
|---|---|---|
| `plugin id` | `opencode-windows-scheduler` | `src/index.ts`，`Plugin.define({ id })` |
| 状态目录 (默认) | Windows: `%APPDATA%\opencode\agent-steward`；macOS/Linux: `$XDG_CONFIG_HOME/opencode/agent-steward` 或 `~/.config/opencode/agent-steward` | `src/profiles.ts` |
| 非标准配置文件目录 | `<状态目录>/profiles/<profile>` | `src/profiles.ts` |
| SQLite | `<PLUGIN_DIR>/scheduler.db`；`OPENCODE_SCHEDULER_DB` — 仅用于测试 | `src/db/index.ts` |
| 日志、包装器、locks | `<PLUGIN_DIR>/logs`、`<PLUGIN_DIR>/wrappers`、`<PLUGIN_DIR>/locks` | `src/types.ts` |
| 提示和任务 env 文件 | `<PLUGIN_DIR>/prompts`、`<PLUGIN_DIR>/env` | `src/index.ts` |
| 密钥 | `<PLUGIN_DIR>/secrets.json`、`<PLUGIN_DIR>/secrets.key` | `src/core/secrets.ts` |
| Windows 任务前缀 | `\OpenCode\agent-steward\` (新，配置文件: `\OpenCode\agent-steward-<profile>\`)；legacy `\OpenCode\windows-scheduler\` 仍被识别 (别名) | `src/core/scheduler/windows.ts` |
| crontab 块 | `# >>> opencode-scheduler:<folder> >>>` … `# <<< opencode-scheduler:<folder> <<<` (legacy 块无后缀也被读取) | `src/core/scheduler/linux.ts` |
| launchd label | `com.opencode.scheduler.<name>` | `src/core/scheduler/mac.ts` |

重命名 (Д7) 更改 npm 包名 (`agent-steward@0.0.2`)、数据目录 (`opencode/agent-steward`；legacy `opencode/windows-scheduler` 在首次启动时复制) 和 Windows 任务文件夹 (`\OpenCode\agent-steward\`；legacy 文件夹被读取并按需删除)。`plugin id`、SQLite/日志文件名和 crontab/launchd 标记保持不变 (П7.2)；TUI 存储键 `opencode-windows-scheduler.*` 也不变更。

## Prompt 缓存和静态工具架构 (T-4)

OpenCode 在提供商侧管理 prompt-cache：在支持此功能的路由上 (例如 Anthropic)，断点会自动放置在**最后一个工具定义、系统提示和最后一条消息**上。插件不应手动将 `cache_control` 插入工具描述中 — 这会重复 OpenCode 的行为，并破坏与自动缓存 (Gemini) 或根本不支持缓存的提供商的兼容性。

插件侧与缓存相近的内容：

1. **架构静态性。** `createToolSpecs()` 在 `src/index.ts` 中为所有运行形成相同的定义集；配置文件在注册阶段通过 `AGENT_STEWARD_TOOL_PROFILE` 选择一次。因此，工具的 description/input 在调用之间稳定并进入 cache，而不会使其失效。动态部分 (任务列表、指标、报告) 保持为工具数据，而非架构。
2. **适配器的统一注册表。** V1 和 V2 适配器使用共同的 `createToolSpecs()`。P-2 和 P-4 添加了 MCP 适配器 (`src/mcp.ts`) 和 dsh 适配器 (`src/dsh.ts`)：两者都重用同一静态注册表，而不是每次调用重新收集架构。
3. **效果测量。** `src/core/opencode-usage.ts` 中的 `collectOpenCodeUsage()` 从 OpenCode 数据库聚合 `cacheReadTokens` 和 `cacheWriteTokens` (原生形式 `tokens.cache.{read,write}` 和归一化的 `usage.cacheReadInputTokens/cacheWriteInputTokens`)。read 与 write 的比率显示缓存是否划算，而无需更改请求本身。

lifetimes 的配置在 OpenCode 配置中进行，而非在插件中：提供商或模型的 `settings.cache.ttl` (例如，Anthropic 的 `1h`)，以及通过 OpenAI 兼容代理的 Claude 的 `compatibility.cacheFormat: "anthropic"`。详细信息：<https://opencode.ai/docs/models.md#prompt-caching>。

## 相关文档

- V1/V2 兼容性最终状态：本文档的“双重导出”部分 (历史工作计划已作为过时内容删除：其中指定了版本 `1.5.6` 和 26 个工具)
- OS 和路径可移植性：`CROSS_PLATFORM.md`
- OpenCode V1 到 V2 的用户迁移：<https://opencode.ai/docs/migrate-v1>