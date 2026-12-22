# Architecture Decision Records and C4 Model

This document records the load-bearing architectural decisions of `agent-steward`
in ADR form and gives a C4 view (system context and containers) of the target
system. It complements [Architecture](./ARCHITECTURE.md): that document explains
how the code is put together, this one explains *why* the choices were made and
what they cost.

> **Release boundary (0.1.5, pivot 2026-12-22).** The shipped 0.1.5 code still
> contains the OS scheduler, dashboard/RPC, triggers and other periphery listed
> for removal in SCOPE-3/4. The C4 diagrams below describe the **target** after
> that pivot; ADR-001 is superseded for the target and retained as the record of
> the 0.1.5 legacy decision. Code facts not yet migrated are called out in each
> ADR.

## C4 Level 1 — System context

```mermaid
flowchart LR
    User["Main agent / developer<br/>delegates a bounded task via MCP or CLI"]
    Core["agent-steward core<br/>orchestration, router, gates, durable ledger"]
    Worktree["Isolated attempt workspace<br/>git worktree + write-scope guard"]
    Exec["Agent executor / harness<br/>OpenCode, Claude Code, Codex, HTTP APIs"]
    Local["Local model runtime<br/>Ollama / LM Studio"]
    Cloud["Cloud AGENT CLIs / HTTP providers<br/>DeepSeek, GigaChat, OpenAI-compatible"]
    User -->|"run_task_now, dry_run, pipeline_apply, usage"| Core
    Core -->|"creates bounded attempt + durable record"| Worktree
    Core -->|"routes L1/L2/L3 and invokes"| Exec
    Exec -->|"local capability probe/setup"| Local
    Exec -->|"cloud legs"| Cloud
    Worktree -->|"gate command result + diff"| Core
```

The core is an orchestrator, not the agent itself: it owns routing, isolated
attempts, objective gates, artifact escalation and the cost ledger, and delegates
execution to a harness through the `AgentInvoker` seam. The main agent remains the
caller; escalation carries an artifact (diff, gate log, failing tests) back for a
targeted fix, never a blind redo.

## C4 Level 2 — Containers

```mermaid
flowchart TB
    subgraph Host["Host process / CLI / MCP adapter"]
        API["MCP primary surface + CLI + ./core<br/>src/mcp.ts, src/index.ts, src/core/*"]
        Router["Hybrid Gate Router L1/L2/L3<br/>src/core/router*, hybrid-*, local-lab*"]
        Durable["Durable layer<br/>leases, journal, idempotency, DLQ, recovery"]
        DB[("SQLite state<br/>runs, run_steps, run_dlq, gate_outcomes, audit_log")]
    end
    Attempt["Isolated attempt<br/>git worktree + write-scope guard"]
    Wrapper["Run wrapper process<br/>per-attempt PS/bash script"]
    Invokers["AgentInvokers<br/>src/invokers/*"]
    Gate["Objective quality gate<br/>command + gate/worktree integrity"]
    Attempt --> Wrapper
    API --> Router
    API --> Durable
    Durable --> DB
    Router --> Wrapper
    Wrapper --> Invokers
    Wrapper --> Gate
    Gate -->|"passed / failed + evidence"| DB
    Wrapper -->|"diff, gate log, failing tests for escalation"| API
```

Attempts run as isolated wrapper processes, not inside the host event loop: a
hung executor can be timed out and tree-killed without taking the orchestrator
down, and two attempts cannot race on the same worktree.

**Legacy 0.1.5 containers (removed in SCOPE-3/4):** OS scheduler registration
(`schtasks`/`crontab`/`launchd`/`at` fallback), triggers (cron/once/file/git/
github), dashboard HTTP server `src/server.ts`, RPC/i18n surface, notifications/
approvals/triage, and analytics/get_analytics consumers. They are not part of
the target diagram above.

## ADR-001: The OS scheduler owns time for cron/once triggers

- **Status:** Superseded for the target by ADR-004 (2026-12-22); accepted as the
  0.1.5 legacy behavior (recorded 2026-12-11). The code still implements it until
  the scheduler is deleted in SCOPE-3/4.
- **Context (legacy):** Recurring jobs had to survive editor restarts, logoff
  and reboots, so 0.1.5 registered every `cron`/`once` task as a real OS entry
  (`schtasks`, `launchd` plists, `crontab`; non-cron triggers got a placeholder
  `ONCE` entry) instead of keeping in-memory timers.
- **Decision (legacy):** OS scheduler registration with per-backend cron/once
  translation and fail-closed rejection of unrepresentable shapes.
- **Consequences (why superseded):** OS-specific entry semantics, escaping and
  missed-run policy were a large maintenance and portability cost for a surface
  the pivot removes. The target owns **no** OS time; orchestration is triggered
  by the caller (MCP/CLI), DAG dependencies or internal orchestration. Ad-hoc
  runs need no OS object at all.

## ADR-002: Quality gates fail closed on tampered inputs

- **Status:** Accepted (recorded 2026-12-11), remains load-bearing in the target
  delegation loop.
- **Context:** An executor that can edit the test or gate command that judges it
  can turn a red gate green. A gate that "passes anyway" when its inputs disagree
  with creation time certifies nothing.
- **Decision:** At attempt creation the gate command, prompt and timeout are
  hashed into a snapshot; the wrapper re-verifies the hash before running the
  gate. Missing or mismatched snapshot → fail-closed: the gate is not executed and
  the attempt is recorded as an error. The worktree snapshot (`HEAD` + porcelain
  status over guarded paths) is checked the same way before the gate, so a
  parallel agent's uncommitted edits cannot be certified by this attempt's gate.
- **Consequences:** Legitimate mid-run gate edits require recreating the attempt;
  the failure is loud (explicit error naming changed paths) instead of a false
  green. Tamper evidence is not a security boundary — the agent runs with user
  privileges by design.

## ADR-003: Minimum Node.js version is 22.22.0

- **Status:** Accepted (recorded 2026-12-11; supersedes earlier "26.4"
  wording). Evidence: `engines.node` in `package.json`, CUT-2 checks in
  `test/unit/test-docs.mjs`, [Compatibility](./COMPATIBILITY.md).
- **Context:** An earlier floor of 26.4 existed only because `@opentui/core`
  (TUI renderer) required it. CUT-1/CUT-2 removed the TUI/GUI renderers, leaving
  `node:sqlite` and `chokidar@6` as the binding constraints — both need 22.22+.
- **Decision:** The single floor is 22.22.0 (`engines.node: >=22.22.0`),
  CI-tested on 22.22/24/26. `MIN_NODE_VERSION` in the one-command installer
  matches the floor exactly (ST-142.2 aligned the last 26.4 remnant).
- **Consequences:** Current LTS lines are supported; anything below 22.22 fails
  fast at install with a named minimum instead of a cryptic `node:sqlite` error
  at runtime. Raising the floor again needs a named driver constraint, not inertia.

## ADR-004: Verified subagent delegation is the core loop (pivot 2026-12-22)

- **Status:** Accepted (2026-12-22). Evidence: [VISION-SCOPE.md](../VISION-SCOPE.md)
  §11, [ROADMAP-STRATEGY.md](../ROADMAP-STRATEGY.md), `ROADMAP.md` §1.5.
- **Context:** Shipped 0.1.5 exposes 37 agent tools, 65 RPC methods and a broad
  side-product surface (OS scheduler, dashboard, notifications, triage, smart
  recipes, analytics). The product's defensible value is narrower: a main agent
  delegating a bounded task, with objective verification and honest cost control.
- **Decision:** Keep and sharpen the delegation loop — orchestrator routes
  executor/model (L1/L2/L3; Router v2 shadow only), runs an isolated attempt
  (worktree, write-scope, durable journal), applies an objective Quality Gate,
  escalates stable failures with an artifact (diff + gate log + failing tests;
  fix-not-redo), re-gates, records a full cost ledger, and feeds the capability
  map. Keep MCP primary + CLI + `./core` + thin OpenCode adapter, additive SQLite
  migrations, EN+RU docs and 3-OS CI/chaos. Freeze Router v2 enforce/flywheel/LoRA,
  docker/ssh runners, unused adapters and cross-run memory.
- **Consequences:** The surface shrinks in stages: SCOPE-2 hides, SCOPE-3/4
  delete the scheduler, triggers, dashboard/RPC/i18n, notifications/approvals/
  triage, site/listings/posts and analytics periphery, targeting 13–15 agent
  tools. The zh/tr docs are frozen; only EN+RU are developed. 0.1.5 remains
  honestly documented as the legacy surface until those stages ship.
