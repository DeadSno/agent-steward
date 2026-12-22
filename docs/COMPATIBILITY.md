# OpenCode Version Compatibility

Translations: [English](COMPATIBILITY.md) · [Русский](COMPATIBILITY.ru.md) · [中文](COMPATIBILITY.zh.md) · [Türkçe](COMPATIBILITY.tr.md).

A single contract across OpenCode versions that the package targets. The source of truth
for README, CI, and tests: if numbers here and in code diverge — fix them here and
sync the rest.

> **Target boundary (pivot 2026-12-22, shipped 0.1.5).** Kept: V1/V2 dual entry
> (`plugin` / `plugins`, SDK pins below), MCP primary + CLI + `./core`, thin OpenCode
> adapter, DAG/matrix/gates/worktree/durable ledger, router/local-lab routing, additive
> SQLite migrations (`SCHEMA_VERSION=22`). Legacy 0.1.5 periphery removed in SCOPE-3/4:
> OS scheduler/triggers, HTTP dashboard and RPC/i18n surface, notifications/approvals/
> triage, automations overlay and elicitation approvals. Until then the pins, state
> invariants and harness matrix below stay authoritative for shipped 0.1.5; the target
> tool surface narrows 37 → 13–15 in SCOPE-4 (see [TOOLS.md](TOOLS.md)).

## Version Matrix

| Line | Minimum | Verified | Status | Entry point |
|---|---|---|---|---|
| **V1** (`1.x`) | `1.18.29` | `1.19.6` (latest in the `1.19.x` branch; `1.19.6` is pinned in dev-dependencies) | supported since `1.5.6` | `plugin` in the config, SDK `@opencode-ai/plugin` |
| **V2** (`2.x`) | `2.2.7` | `2.2.7` and `2.3.0` (CI job `compat-v2`) | supported since `1.0.0` | `plugins` in the config, SDK `@opencode/plugin` |

## V1 / V2 Surface Matrix

| Capability | V1 (`>=1.18.29`) | V2 (`>=2.2.7`) | Comment |
|---|---|---|---|
| 37 agent tools | yes, `tool()`; without `options.codemode` | yes, `ctx.tool.transform`; `options: { codemode: true }` | names, schemas, and handlers match |
| Runner Code Mode catalog | 8 of 37 tools | 8 of 37 tools | a bridge/runner limitation, not a registry one: the other 29 are called by name via MCP, CLI, and HTTP RPC (QA-D316-19) |
| Hooks (tool / session / event / config) | yes, string keys in `Hooks` | yes, typed domains `ctx.*` | the API exists, but the plugin does **not** use it — see below |
| Sidebar TUI/GUI | removed in 0.0.13 (CUT-1) | removed | removed |
| GUI panel | removed in 0.0.13 (CUT-1) | removed | removed |
| RPC methods (`get_platform` and others) | **no** | yes | the `@opencode/plugin/rpc` subpath is absent in V1 |
| HTTP dashboard | yes (0.1.5 legacy) | yes (0.1.5 legacy) | does not depend on the plugin API; removed in SCOPE-3/4 |
| DAG, matrix, gates, history, notifications | yes | yes | shared core; notifications/dashboard/RPC are 0.1.5 legacy removed in SCOPE-3/4 |
| SQLite state | yes | yes | `<PLUGIN_DIR>/scheduler.db` |
| Config key | `plugin` | `plugins` | your line's key; see "Configuration by line" |

**Explicitly:** RPC is V2 only. The sidebar TUI/GUI was removed in 0.0.13 (CUT-1);
there is no `./tui` or `./gui-experimental` export — the only GUI surface is the
local web dashboard (`src/server.ts`). The package does not promise GUI/RPC in V1.

**Configuration by line.** The key selects the OpenCode loader, not the plugin: the
package itself reads neither `plugin` nor `plugins`, so an external field cannot break
its code. V1 connects with the `plugin` key in `opencode.jsonc`, V2 with the `plugins`
key or the `opencode plugin add agent-steward` command. Both keys are not needed
simultaneously. Examples for both lines are in the README (en/ru/zh).

**TUI/GUI removed.** The sidebar panel (`/scheduler` route, `sidebar_content` slot,
palette commands) was removed in 0.0.13 (CUT-1) together with the `@opentui/core`
stack; the only GUI surface is the local web dashboard (`src/server.ts`).

**Hooks are deliberately not used.** The plugin does not subscribe to `ctx.tool.hook`, `ctx.permission.hook`, and `ctx.event.subscribe` in V2, nor to `Hooks.tool.execute.before/after`, `Hooks.event`, `Hooks.permission.ask` in V1:

- audit — a `withAudit` wrapper around each tool in `createToolSpecs`, so the logging rules are the same in both lines and do not depend on the hook-API;
- permissions — `resolvePermissions`/`buildOpencodeConfig` from `src/core/permissions.ts` in the background-run env, rather than intercepting calls;
- events — the `emit_event` tool, file-watcher, and git-trigger, raised in `createRuntime`.

Implication for D3: the V1 adapter does not need hooks — the common handlers and `createRuntime` suffice. `test-docs` ensures that the shared code does not start referencing V2-only domains without updating this section.

**Unified shutdown.** Both lines use a single `createShutdownHandler(runtime, registrations)`: `shutdownGate.begin()` → releasing the registrations → `runtime.dispose()` → closing the dashboard → waiting for active in-process operations → `closeDb()`. V2 provides this cleanup from `setup(ctx)`, V1 from `server()` (З3.1); the ordering and the `15_000` ms timeout are common.

**Dual export.** In `src/index.ts` the default export spreads the V2 plugin and adds
the V1-compatible `server()` entry, so one package serves both lines:

- `const v2Plugin = Plugin.define({ id, setup });` — V2 calls `setup(ctx)`;
- the same export also provides `async server(input, options?)` — V1 calls `server()`.

**Tools in V1.** `createV1Tools(runtime)` returns all 37 agent tool specifications
`args` is a `z.ZodRawShape` (`z.object(...).shape`), as V1's `tool()` requires;
the schemas are assembled with the root `zod@4.6.7`, while a copy of `zod@4.1.8`
from the V1 SDK validates them — major-version compatibility is checked in
`test-dual-entry.mjs`. V1's `tool()` has no `options` parameter, so
`codemode: true` is not passed to V1: tools are invoked in the ordinary way, not
through code mode. This does not affect behavior — handlers, audit, and results
are shared; the only difference is how the agent invokes them.

## How compatibility is verified

| Check | What it covers |
|---|---|
| `test-dual-entry.mjs` | shape of the default export (`id`, `setup`, `server`), `createV1Hooks` → `tool` + `dispose`, 37 tools, name matching against the V2 registry `createToolHandlers`, cross-version zod |
| `test-v1-integration.mjs` | the real V1 path: `server({ directory })`, isolated `OPENCODE_SCHEDULER_HOME` and dashboard port, three read-only tools, repeated `dispose` |
| `test-docs.mjs` | contract in documentation and code: public `exports`, `plugin`/`plugins` keys, state invariants |
| `test-surface-contract.mjs` | single surface guard: 37 tools and 65 RPCs (name counter + SHA-256), `SCHEMA_VERSION`, external contract and Node/OpenCode V1/V2/MCP versions in `package.json`, this file, and CI; allowlist of OpenCode/MCP subpath imports |
| CI `compat-v1` / `compat-v2` | separate jobs: V1 SDK `1.19.x` and V2 SDK `2.3.0` (installed on top of `2.2.7`); they do not block the three-OS matrix |

A full load through the OpenCode CLI requires a model and working credentials,
so it is not run in CI: `run` with production keys remains a manual check. The
entrypoint level and the real `server()` are proven automatically, including
SQLite, recovery, and tool registration.

## Runner availability

An explicit `docker` or `ssh` is a request for isolation, not a hint. After
ST-118.1/ST-118.2 such a transport works fail-closed: a missing `image` (docker),
`host` (ssh), or the `docker`/`ssh` binary raises `RunnerUnavailableError`
(`code: "RUNNER_UNAVAILABLE"`), the task exits with a non-zero code and **does
not execute its command**. Silent degradation to local is not acceptable. The
only explicit local opt-out is `runner.optOut: true`; if the `runner` field is
not set, the previous implicit local is preserved. Docker/SSH availability
depends on the machine and is not part of the package compatibility matrix —
check it on the target host. hints are built in
`src/shared/runner-form.ts` and reflect the same contract.

## Where versions are pinned

| What | Where | Value |
|---|---|---|
| V2, build and runtime | `dependencies["@opencode/plugin"]` | `^2.2.7` |
| V2, tool schemas | `dependencies["@opencode/schema"]` | `^2.2.7` |
| V1, adapter types | `devDependencies["@opencode-ai/plugin"]` | `1.19.6` (pinned) |

`peerDependencies` are intentionally not declared: the plugin API is not a runtime dependency of the package — it is provided by OpenCode itself. The V1 pin in `devDependencies` is needed so that the adapter compiles against the types of the real V1 version, not an "approximately similar" one. Changing any of these three values without updating the table breaks `test-docs`.

## Why the minimum V1 is 1.18.29

Double compatibility in a single package is enabled by the object `{ ...Plugin.define({ id, setup }), async server() {...} }`: V2 calls `setup()`, V1 calls `server()`. This approach appeared in OpenCode `1.18.29`. Before it, V1 could only do `server()`, and V2 only `setup()`, so a single default export could not serve both lines. Versions below need a separate legacy entry point; `1.5.6` does not have one.

Verified against the npm registry: version `1.18.29` is published, the latest V1 is `1.19.6` (checked 24.11.2026 via `npm view @opencode-ai/plugin versions`).

## Why the minimum V2 is 2.2.7

Verified against the published types of `@opencode/plugin` (47 versions of the `2.x` line):

| API | Introduced | Comment |
|---|---|---|
| `Plugin.define({ id, setup })` | `2.0.0` | plugin core |
| `ctx.tool.transform(editor => ...)` | `2.0.0` | tool registration |
| `ctx.*` domains (`location`, `storage`, `event`, `tool`, `session`, `permission`, `agent`, `shell`, `skill`, `command`, `mcp`, `worktree`, `rpc`) | `2.0.0` | the set is the same as in `2.2.7` |
| subpath `./gui` | `2.2.0` | absent in `2.1.4` still (`404`) |
| subpath `./tui`, `./rpc` (via `./*`) | `2.0.0` | |

The minimum is set to **2.2.7**, not `2.0.0`, deliberately:

1. RPC is part of the package surface (`exports` contains `./rpc`); the `/gui` subpath was removed in 0.0.13 (CUT-1).
2. The package is built against the types of `2.2.7` and declares the dependency `^2.2.7`. Versions below are not checked, and therefore not supported — we cannot promise them.
3. Between `2.2.7` and `2.3.0` the `Plugin.define` and `ctx.tool.transform` contracts did not change, so `2.3.0` passes as a verification version.

The core (tools, hooks, SQLite, scheduler) technically works on `2.0.0` as well, and there is no GUI/TUI part to load (removed in 0.0.13, CUT-1). Supporting `2.0.0–2.1.x` is a separate decision; `1.5.6` does not have it.

## Minimum Node.js version

The supported minimum is **Node.js 22.22.0**, fixed in `engines.node: ">=22.22.0"`. This is a deliberate threshold chosen for `node:sqlite` (stable since 22.13) and `chokidar@6` (`>=22.22`). After CUT-1 (0.0.13) the TUI/GUI stack (`@opentui/core`, which required 26.4) is no longer part of the package.

After CUT-1 no dependency requires Node 26.4. The remaining floor is set by `node:sqlite` (`>=22.5`) and `chokidar@6` (`>=22.22`).

CI checks the matrix 22.22 / 24 / 26 on Windows, Ubuntu and macOS and installs dependencies via `npm ci --engine-strict`, so a mismatch between `engines.node` and the actual dependency boundary immediately breaks the build.

## V1 Contract

Everything below is from `@opencode-ai/plugin@1.19.6` (the version pinned in `devDependencies`; the last published V1 is `1.19.6`).

**Package exports:** `.`, `./core`, `./router`, `./mcp`, `./dsh`, `./rpc`, `./package.json`. Subpaths `/gui` and `/tui` were removed in 0.0.13 (CUT-1).

**Module type:**

```ts
type PluginInput = {
  client; project; directory; worktree; serverUrl; $
  experimental_workspace: { register(type, adapter): void }
}
type Plugin = (input: PluginInput, options?: Record<string, unknown>) => Promise<Hooks>
type PluginModule = { id?: string; server: Plugin; tui?: never }
```

**Hooks (`Hooks`):** `dispose`, `event`, `config`, `tool` (tool map),
`tool.execute.before`, `tool.execute.after`, `permission.ask`, `chat.message`,
`chat.params`, `chat.headers`, `command.execute.before`, `shell.env`, `auth`,
`provider`, plus the `experimental.*` group.

**Tools:** `tool({ description, args, execute })`, where `args` is the raw shape
of a Zod object. `@opencode-ai/plugin@1.19.6` depends on `zod@4.1.8`, while the
package depends on `zod@^4.6.7`: the major version matches, so a separate copy of
zod for V1 is not needed. `execute` receives `(args, context)` and returns either
`string` or `{ title, output, metadata, attachments }`.

## What V1 lacks

| Capability | Reason |
|---|---|
| GUI panel | removed in 0.0.13 (CUT-1) |
| RPC methods | no subpath `@opencode-ai/plugin/rpc` |
| `ctx.storage` | the V1 context does not provide storage; state lives in the package's SQLite |
| Typed domains (`ctx.tool.hook`, `ctx.event.subscribe`) | in V1, hooks are string keys in the `Hooks` object; the plugin uses neither |

## State invariants

These values do not change when transitioning to dual-support in `1.5.6`, nor on
the rename to `agent-steward` (Д7): otherwise users lose their history, tasks,
settings, and records already created in the OS scheduler. The values are verified
by `test-docs` against the sources.

| What | Value | Where |
|---|---|---|
| `plugin id` | `opencode-windows-scheduler` | `src/index.ts`, `Plugin.define({ id })` |
| State catalog (default) | Windows: `%APPDATA%\opencode\agent-steward`; macOS/Linux: `$XDG_CONFIG_HOME/opencode/agent-steward` or `~/.config/opencode/agent-steward` | `src/profiles.ts` |
| Non-default profile catalog | `<state catalog>/profiles/<profile>` | `src/profiles.ts` |
| SQLite | `<PLUGIN_DIR>/scheduler.db`; `OPENCODE_SCHEDULER_DB` — for tests only | `src/db/index.ts` |
| Logs, wrappers, locks | `<PLUGIN_DIR>/logs`, `<PLUGIN_DIR>/wrappers`, `<PLUGIN_DIR>/locks` | `src/types.ts` |
| Task prompts and env files | `<PLUGIN_DIR>/prompts`, `<PLUGIN_DIR>/env` | `src/index.ts` |
| Secrets | `<PLUGIN_DIR>/secrets.json`, `<PLUGIN_DIR>/secrets.key` | `src/core/secrets.ts` |
| Windows task prefix | `\OpenCode\agent-steward\` (new, profile: `\OpenCode\agent-steward-<profile>\`); the legacy `\OpenCode\windows-scheduler\` is still recognized (aliasing) | `src/core/scheduler/windows.ts` |
| Crontab block | `# >>> opencode-scheduler:<folder> >>>` … `# <<< opencode-scheduler:<folder> <<<` (the legacy block without the suffix is read) | `src/core/scheduler/linux.ts` |
| launchd label | `com.opencode.scheduler.<name>` | `src/core/scheduler/mac.ts` |

Rename (Д7) changes the npm package name (`agent-steward@0.0.2`), the data catalog
(`opencode/agent-steward`; the legacy `opencode/windows-scheduler` is copied on first
launch) and the Windows tasks folder (`\OpenCode\agent-steward\`; the legacy folder is
read and removed on demand). `plugin id`, SQLite/log file names and crontab/launchd
markers remain unchanged (П7.2); storage keys of the form `opencode-windows-scheduler.*`
are also unchanged.

## Prompt caching and static tool schemas (T-4)

OpenCode manages prompt-cache on the provider side: on routes where this is supported
(for example, Anthropic), breakpoints are automatically set on the **last tool definition,
system prompt and last message**. The plugin should not manually insert `cache_control`
into tool descriptions — this duplicates OpenCode's behavior and breaks compatibility with
providers that cache automatically (Gemini) or that don't support caching at all.

What is close to caching on the plugin side:

1. **Static schema.** `createToolSpecs()` in `src/index.ts` produces the same set of
   definitions on every launch; the profile is selected once via `AGENT_STEWARD_TOOL_PROFILE`
   at the registration stage. It follows that tool descriptions/inputs are stable between
   calls and land in the cache rather than invalidating it. Dynamic parts (task lists,
   metrics, reports) remain tool data, not schema.
2. **A single registry for adapters.** V1 and V2 adapters use the common
   `createToolSpecs()`. P-2 and P-4 added the MCP adapter (`src/mcp.ts`) and the dsh
   adapter (`src/dsh.ts`, version `dsh-developer-preview-2026-11`): both reuse the same
   static registry instead of rebuilding schemas on each call.
3. **Measuring the effect.** `collectOpenCodeUsage()` from
   `src/core/opencode-usage.ts` aggregates `cacheReadTokens` and `cacheWriteTokens` from the
   OpenCode DB (native form `tokens.cache.{read,write}` and normalized
   `usage.cacheReadInputTokens/cacheWriteInputTokens`). The read-to-write ratio shows
   whether the cache pays off, without changing the requests themselves.

Lifetime configuration is done in OpenCode's configuration, not in the plugin:
`settings.cache.ttl` at the provider or model level (for example, `1h` for Anthropic), and
for Claude behind an OpenAI-compatible proxy — `compatibility.cacheFormat:
"anthropic"`. Details: <https://opencode.ai/docs/models.md#prompt-caching>.

## Host automations overlay (ST-134.4, WAVE-3c; 0.1.5 legacy, removed in SCOPE-3/4)

The optional automations overlay (`src/core/automations-overlay.ts`, binding map in
`steward_automations_overlay`, schema migration 18) reflects steward tasks onto host
automations without widening the plugin API surface:

- The plugin never calls host automation tools itself — they exist only in the host
  session. The plugin builds payloads/plans behind the `HostAutomationPort` interface
  (list/create/pause/resume/delete); the host session executes them. No new agent or RPC
  tools are added, so tool/RPC counts and the V1/V2 contracts are unchanged.
- Modes: `shadow` (default; mirrored host record is created with a harmless code action
  and immediately paused — the host runs no steward missions) and `enforce` (explicit
  allowlist only; the host owns the schedule and launches the mission, steward keeps the
  quality gate and history).
- Ownership: only the creator pauses/resumes its records; manual host-side pauses on
  steward-owned records surface as drift (task paused + alert), never silently restored.
  Deleting a steward task deletes the host record and leaves a tombstone; a vanished host
  record marks the steward task orphaned for a user decision instead of auto-deleting it.
- Safety: secret material in actions/prompts is rejected, shell actions require an exact
  allowlist match, and the shadow code action calls no steward tools.

HYB-3.4 (OpenCode 2.4+ automations): the host's built-in automations are enabled by default in 2.4+ and are disabled with the top-level `"automations": false` config key; older keys (`experimental.schedules` and friends) are legacy and produce a host warning. In host overlay mode the hybrid keeps the steward side — quality gate, ledger/history and routing — while the host owns schedule execution; payloads the plugin hands to the planner never duplicate the schedule (one registration, no double firing). When the built-in automations are disabled, steward-registered `cron`/`once` tasks still run through the native OS scheduler exactly as before.

## MCP Tasks and elicitation (PROD-18, 2026-12-21; elicitation approvals are 0.1.5 legacy, removed in SCOPE-3/4)

Long missions over MCP are presented as tasks, and approvals can be answered
through elicitation. The surface is additive: tool/RPC counts (37/65) and the
V1/V2 contracts are unchanged.

- **Long missions as tasks.** `run_task_now` is registered with
  `execution.taskSupport: "optional"` through the SDK experimental tasks API
  (`server.experimental.tasks.registerToolTask`, `@modelcontextprotocol/sdk`
  1.32.x). A client that sends a `task` creation parameter (`ttl`,
  `pollInterval`) gets an immediate `CreateTaskResult` and polls
  `tasks/get` / `tasks/result`; `tasks/list` and `tasks/cancel` are served
  from the same store. The server declares
  `capabilities.tasks = { list, cancel, requests.tools.call }` at startup.
- **Synchronous fallback.** A client that sends no `task` parameter receives
  an ordinary `CallToolResult` (SDK automatic task polling returns the stored
  result synchronously). The other 36 tools stay plain synchronous tools.
  Clients that declare neither tasks nor elicitation capabilities see no
  behavior change.
- **Approvals via elicitation.** While a mission task is watched, the first
  pending approval for that task/run is offered as an `elicitation/create`
  form (`decision`: `approve`/`reject`, default `reject`) — only when the
  client declared the `elicitation.form` capability. Accept applies the
  decision through the same approval panel the dashboard uses
  (`source: "mcp-elicitation"`, including the saved-plan restart semantics);
  decline/cancel/error leaves the approval pending for the dashboard and
  Telegram channels. Without the capability the task records
  `pending-elicitation-unsupported-client` and decides nothing.
- **Lifetime and limits.** Tasks live in the MCP stdio process memory
  (`InMemoryTaskStore`); restarting the adapter loses task state, while the
  missions themselves (OS-scheduled) are unaffected. No
  `notifications/tasks/status` stream is emitted — clients poll. Tunables:
  `AGENT_STEWARD_MCP_MISSION_WAIT_MS` (watch cap for explicit tasks, default
  30 min), `AGENT_STEWARD_MCP_SYNC_WAIT_MS` (cap for the synchronous
  fallback, default 5 s), `AGENT_STEWARD_MCP_MISSION_POLL_MS` (approval poll
  interval, default 1 s).
- **Deprecated surfaces are not used.** No sampling, roots or logging
  capability is requested or exercised.
- **Experimental API caveat.** The SDK tasks/elicitation surface is
  experimental in 1.32.x. The integration is isolated in
  `src/core/mcp-mission-task.ts` (domain logic) and the registration branch
  in `src/mcp.ts`; if a future SDK removes it, `run_task_now` falls back to
  the plain synchronous registration.

## Harness capability matrix (HYB-3.7, 2026-12-12)

Machine-readable twin: `docs/harness-matrix.json`. Regenerate with `node scripts/harness-matrix.mjs` (add `--probe` to refresh live binary versions; `--check` verifies drift against the registry). The `dsh-headless` row is pinned to the DeepSeek Harness 0.1.x headless interface — any other version or a missing headless shape is reported as `known-incompatible`, never silently misparsed.

<!-- HYB-3.7 harness-matrix:start -->
Generated 2026-12-12 from the invoker registry (`src/core/harness-matrix.ts`, HYB-3.7) — regenerate with `node scripts/harness-matrix.mjs` (add `--probe` to refresh binary versions). Binary/headless columns are derived from `resolveInvoker().buildCommand()`; usage/cost from `HARNESS_USAGE_MATRIX` (HYB-0.3).

| Harness | Binary | Headless invocation | Worktree isolation | Session resume | Structured output | Usage tokens / cost (HYB-0.3) | Tool policy | Binary version (probe) |
|---|---|---|---|---|---|---|---|---|
| opencode | opencode | `run --auto` | steward worktree (cwd per step) | --session <id> / --continue | text (no format flag) | structured-jsonl / reported | --auto (auto-approve) | 2.2.3 (compatible) |
| dsh-headless | dsh | `--headless run` | steward worktree (cwd per step) | --session <id> / --continue | text (no format flag) | none / none | harness defaults (no policy flag) | missing |
| acp | acp | `run --stdio` | steward worktree (cwd per step) | --session <id> / --continue | ACP stdio protocol | none / none | harness defaults (no policy flag) | missing |
| cursor-cli | cursor | `agent --print` | steward worktree (cwd per step) | --session <id> / --continue | text (--print) | none / none | harness defaults (no policy flag) | missing |
| claude-code | claude | `-p --output-format json --permission-mode bypassPermissions` | steward worktree (cwd per step) | --resume <id> / --continue | JSON (one result object) | structured / reported | --permission-mode bypassPermissions | 2.1.337 (compatible) |
| codex | codex | `exec --json --dangerously-bypass-approvals-and-sandbox` | steward worktree; harness sandbox OFF | resume <id> / resume --last | JSONL events (--json) | structured-jsonl / none | --dangerously-bypass-approvals-and-sandbox | missing |
| gemini | gemini | `--output-format json --approval-mode yolo` | steward worktree (cwd per step) | --resume <id> / --resume latest | JSON (response + stats) | structured-json-stats / none | --approval-mode yolo | 0.73.0 (compatible) |
<!-- HYB-3.7 harness-matrix:end -->

## Related documents

- Final state of V1/V2 compatibility: the "Dual export" section of this document
  (the historical work plan was removed as outdated: it specifies version `1.5.6` and 26
  tools)
- OS and path portability: `CROSS_PLATFORM.md`
- Migrating OpenCode V1 → V2 users: <https://opencode.ai/docs/migrate-v1>
