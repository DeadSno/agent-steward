# Cross-platform: Windows, macOS, Linux

Translations: [English](CROSS_PLATFORM.md) · [Русский](CROSS_PLATFORM.ru.md) · [中文](CROSS_PLATFORM.zh.md) · [Türkçe](CROSS_PLATFORM.tr.md).

The target core is a cross-platform TypeScript/ESM package on **Node.js ≥22.22**
for Windows, macOS and Linux. Windows is the primary downstream environment
(downstream product moat), while CI runs build and tests on all three operating
systems.

> **Release boundary (0.1.5, pivot 2026-12-22).** The shipped 0.1.5 build still
> carries the OS scheduler backends, trigger plumbing and web dashboard described
> under "Legacy 0.1.5" below. The pivot removes them in SCOPE-3/4: the target has
> no OS-owned time, no dashboard and no file/git/github triggers. Kept target
> behavior — worktree isolation, write-scope guard, durable ledger (SQLite),
> objective gates with integrity snapshots, router/local-lab, invokers and the
> additive migration layer — stays platform-neutral.

## Target platform surface

| Capability | Target behavior across OSes |
|---|---|
| Runtime | Node.js ≥22.22 (`node:sqlite`, ESM, TypeScript build to `dist/`) |
| Host entry points | MCP primary, CLI, `./core` library, thin OpenCode adapter |
| Workspace isolation | git worktrees + write-scope guard, path-safe on Windows and POSIX |
| Durable layer | SQLite `runs`, `run_steps`, `run_dlq`, `gate_outcomes`, `audit_log`; additive migrations (`SCHEMA_VERSION=22`) |
| Quality gates | objective command in the wrapper + gate/worktree integrity hashes (fail-closed) |
| Executors | harness-agnostic `AgentInvoker` (OpenCode, Claude Code, Codex, generic HTTP; frozen adapters remain gated) |
| Config/state paths | Windows `%APPDATA%`; POSIX `~/.config/opencode` or `$XDG_CONFIG_HOME` |
| Secrets key | POSIX `0600`; Windows best-effort `icacls` owner-only ACL |
| CI | GitHub Actions matrix on Windows, Ubuntu and macOS; 3-OS tests and nightly chaos |

Platform-specific process control (wrapper `.ps1`/`.cmd` on Windows, `.sh` on
POSIX) is isolated behind the wrapper/runner layer, not spread through the core.
Prompts are passed after `--` (or via a prompt file) and command lines are kept
within OS limits; timeouts kill the process tree on every OS.

## Legacy 0.1.5: OS scheduler backends and dashboard

The 0.1.5 build still includes the abstract scheduler layer with three
implementations:

- **Windows** — `schtasks` under `\OpenCode\agent-steward\` (legacy
  `\OpenCode\windows-scheduler\` read and migrated), UAC elevation retry for
  scheduler changes unless `AGENT_STEWARD_NO_UAC=1`, `.ps1`/`.cmd` wrappers in
  `%APPDATA%\opencode\agent-steward\wrapper`, logs in `%APPDATA%\opencode\agent-steward\logs`,
  process-tree watchdog (`Get-CimInstance` → `Get-WmiObject` → `taskkill /F /T`).
- **Linux** — managed `crontab` block (`# >>> opencode-scheduler:agent-steward >>>`),
  `# PAUSED: ` lines, `.sh` wrappers in `~/.config/opencode/agent-steward/wrapper`,
  `at -t` for one-shot with a detached `sleep` fallback when `at` is absent.
- **macOS** — LaunchAgent plists in `~/Library/LaunchAgents/`, `StartInterval` /
  `StartCalendarInterval`, pause/resume via `launchctl unload/load -w` (legacy)
  or `bootout` + `disable` / `enable` + `bootstrap` (macOS 13+), same `.sh`
  wrapper as Linux.
- **Dashboard** — local HTTP server (`src/server.ts`, loopback only) and RPC
  surface; removed with the legacy periphery, not part of the target.

The POSIX wrapper shares `cd`, prompt-file passing after `--`, an argv byte
backstop, atomic `mkdir` locking with owner verification, `TERM`→`KILL` watchdog,
`bash -lc` quality gates and `PATH` extension (`/opt/homebrew/bin`,
`/usr/local/bin`, `~/.local/bin`, `~/.bun/bin`).

### Legacy OS-scheduler limitations

1. `.sh` wrappers, crontab and launchd were never executed on real Linux/macOS
   hosts at the time of the original port; syntax/escaping are covered by tests
   only.
2. Cron expressions outside each backend's native subset (and non-system IANA
   time zones) use minute-poll plus a schedule gate, costing one short-lived
   wrapper process per task per minute.
3. `M H */N * *` is not converted to `schtasks /sc DAILY /mo N` because cron
   counts from the 1st of the month while `/mo N` counts from task creation.
4. DST uses local wall-clock time: a nonexistent time is skipped, an ambiguous
   time runs at the first occurrence.
5. `*/N * * * *` on Windows is native only when `60 % N = 0` and `N ≤ 1439`.

These limitations disappear for the target when the OS scheduler periphery is
deleted; ad-hoc and DAG execution need no OS registration.

## Build and checks

```bash
npm run build      # tsc into dist/
npm run lint       # eslint + prettier check
npm test           # full suite against dist/
```

No separate GUI bundle exists since CUT-1: `npm run build` produces `dist/` for
the target core/MCP/CLI and, in 0.1.5, the server entry.
