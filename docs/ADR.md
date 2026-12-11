# Architecture Decision Records and C4 Model

This document records the key architectural decisions of `agent-steward` in
ADR form and gives a C4 view (system context and containers) of the system.
It complements [Architecture](./ARCHITECTURE.md): that document explains how
the code is put together, this one explains *why* the load-bearing choices
were made and what they cost. Decisions are recorded retrospectively from
the code and the audited architecture text (2026-12-11); each ADR names the
evidence a reader can check.

## C4 Level 1 — System context

```mermaid
flowchart LR
    User["Maintainer / OpenCode user<br/>creates tasks, reads dashboard"]
    Plugin["agent-steward plugin<br/>34 MCP tools, RPC, dashboard"]
    OS["OS scheduler<br/>Task Scheduler / launchd / crontab"]
    Local["Local model runtime<br/>Ollama / LM Studio"]
    Cloud["Cloud agent CLIs<br/>opencode, Claude Code, Codex, Gemini CLI"]
    User -->|"schedule_task, emit_event, dashboard HTTP"| Plugin
    Plugin -->|"registers cron/once entries"| OS
    OS -->|"fires wrapper process"| Plugin
    Plugin -->|"local invoker"| Local
    Plugin -->|"cloud invokers"| Cloud
```

The plugin is a supervisor, not the agent itself: it owns schedules,
history, gates and recovery, and delegates execution to a harness binary
(local or cloud) through the `AgentInvoker` seam.

## C4 Level 2 — Containers

```mermaid
flowchart TB
    subgraph Host["OpenCode host process"]
        Tools["MCP tool specs + RPC<br/>src/index.ts, src/rpc.ts"]
        Dash["Dashboard HTTP server<br/>src/server.ts :3782"]
        Scheduler["Scheduler core<br/>src/core/scheduler/*"]
        DB[("SQLite scheduler.db<br/>tasks, runs, DLQ, journal")]
        Invokers["AgentInvokers<br/>src/invokers/*"]
    end
    OSStore["OS scheduler store<br/>schtasks / launchd plists / crontab"]
    Wrapper["Run wrapper process<br/>per-run PS/bash script"]
    Tools --> Scheduler
    Tools --> DB
    Dash --> DB
    Scheduler -->|"cron/once entries"| OSStore
    OSStore -->|"trigger"| Wrapper
    Wrapper --> Invokers
    Wrapper -->|"finishRun, gate outcomes"| DB
```

Runs execute as independent wrapper processes, not inside the host event
loop: a hung agent can be timed out and tree-killed without taking the
dashboard down with it.

## ADR-001: The OS scheduler owns time for cron/once triggers

- **Status:** Accepted (recorded 2026-12-11). Evidence: "The OS scheduler
  owns time" in [Architecture](./ARCHITECTURE.md), scheduling-backends table.
- **Context:** Recurring jobs must survive editor restarts, logoff and
  reboots. An in-memory timer dies with the host process and silently
  misses runs.
- **Decision:** Every `cron`/`once` task is registered as a real OS entry —
  Task Scheduler (`schtasks`, cron translated to
  MINUTE/HOURLY/DAILY/WEEKLY/MONTHLY), `launchd` plists, `crontab` lines;
  non-cron triggers get an enabled placeholder `ONCE` entry
  (`31.12.2099`, never self-firing) so manual/DAG/matrix starts still have
  an OS object. The plugin keeps no in-memory timer for these triggers.
- **Consequences:** Jobs fire while the editor is closed, at reboot-login
  cost of OS semantics (logon-only tasks, missed-run policy differ per OS).
  Cron shapes the OS cannot express are rejected at creation time or fall
  back to a one-minute OS poll with an in-wrapper schedule gate — never to
  silent in-process timers.

## ADR-002: Quality gates fail closed on tampered inputs

- **Status:** Accepted (recorded 2026-12-11). Evidence: gate-snapshot and
  worktree-snapshot checks in [Safety](./SAFETY.md) and
  [Concept](./CONCEPT.md) ("Reward hacking"), `src/core/gate-integrity.ts`.
- **Context:** A scheduled agent that can edit the very test or gate command
  that judges it can turn a red gate green. A gate that "passes anyway"
  when its inputs disagree with creation time certifies nothing.
- **Decision:** At task creation the gate command, prompt and timeout are
  hashed into a snapshot; both wrappers re-verify the hash before running
  the gate. Missing or mismatched snapshot → fail-closed: the gate is not
  executed and the run is recorded as an error. The worktree snapshot
  (`HEAD` + porcelain status over guarded paths) is checked the same way
  before the gate, so a parallel agent's uncommitted edits cannot be
  certified by this run's gate.
- **Consequences:** Legitimate mid-run gate edits require recreating the
  task; the failure is loud (explicit error naming the changed paths)
  instead of a false green. Tamper evidence is not a security boundary —
  the agent runs with user privileges by design.

## ADR-003: Minimum Node.js version is 22.22.0

- **Status:** Accepted (recorded 2026-12-11; supersedes earlier "26.4"
  wording). Evidence: `engines.node` in `package.json`, CUT-2 checks in
  `test/unit/test-docs.mjs`, [Compatibility](./COMPATIBILITY.md).
- **Context:** An earlier floor of 26.4 existed only because
  `@opentui/core` (TUI renderer) required it. CUT-1 removed the TUI/GUI
  renderers and CUT-2 removed `@opentui/core`, leaving `node:sqlite`
  and `chokidar@6` as the binding constraints — both need 22.22+.
- **Decision:** The single floor is 22.22.0 (`engines.node: >=22.22.0`),
  CI-tested on 22.22/24/26. `MIN_NODE_VERSION` in the one-command
  installer matches the floor exactly (ST-142.2 aligned the last 26.4
  remnant).
- **Consequences:** Users on current LTS lines are supported; anything
  below 22.22 fails fast at install with a named minimum instead of a
  cryptic `node:sqlite` error at runtime. Raising the floor again needs a
  named driver constraint, not inertia.
