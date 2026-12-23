# Architecture

Translations: [English](ARCHITECTURE.md) · [Русский](ARCHITECTURE.ru.md) · [中文](ARCHITECTURE.zh.md) · [Türkçe](ARCHITECTURE.tr.md)

This document describes the **target architecture** after the 2026-12-22 scope pivot:
verified subagent delegation on top of the Hybrid Gate Router. It also records the
**current 0.1.5 legacy surface** so the documentation never pretends that the staged
removal has already happened. The broader historical architecture is preserved in git
history and CHANGELOG.

- [Target in one diagram](#target-in-one-diagram)
- [Design principles](#design-principles)
- [Execution model](#execution-model)
- [Delegation cycle](#delegation-cycle)
- [Data flow](#data-flow)
- [Router (3 layers)](#router-3-layers)
- [Modules](#modules)
- [Interfaces and adapters](#interfaces-and-adapters)
- [Storage and durable layer](#storage-and-durable-layer)
- [Security model](#security-model)
- [Current 0.1.5 legacy surface](#current-015-legacy-surface)
- [Extension points](#extension-points)
- [References](#references)

## Target in one diagram

```text
main agent
  └─ bounded task contract
       └─ orchestrator (capability map + budgets)
            ├─ chooses executor/model (local or cloud)
            ├─ isolated worktree + write-scope guard + durable journal
            ├─ objective Quality Gate (tests / schema / diff / semantic)
            └─ pass → verdict + cost ledger
               stable fail → escalate artifact (diff + gate log + failures)
                             → fix-not-redo attempt → re-gate → ledger → learn
```

OpenCode is one executor, not the home. **MCP is the universal primary entry**; the
CLI and `./core` are thin surfaces over the same runtime, plus a thin OpenCode adapter.
The target is documented in [VISION-SCOPE.md](../VISION-SCOPE.md) §11 and staged as
SCOPE-2…SCOPE-5 in [ROADMAP.md](../ROADMAP.md).

## Design principles

1. **Delegation is bounded and verifiable.** Every delegated run has an explicit task
   contract, a writable scope and a machine-readable result.
2. **Gate before trust.** A model's claim is never a verdict; objective gates and
   fail-closed integrity checks are. Gates fail closed on tampered inputs.
3. **Isolation is real.** Attempts run in separate worktrees with write-scope masks and
   durable ownership, never directly in the main checkout.
4. **Failure escalates with evidence, not opinion.** The next attempt receives the diff,
   gate log and failing tests and must fix rather than redo.
5. **Costs are part of the result.** Tokens, money and verification cost are recorded in
   one ledger; savings and routing claims are estimates unless measured.
6. **Local-first, thin outer surfaces.** MCP/CLI/core are first-class; frozen side
   products stay out of the default path.

## Execution model

The target has no OS-owned scheduling. The only legacy path that still exists in the
0.1.5 package is shown for migration accounting:

| Mode | Timing owner | Status after pivot |
| --- | --- | --- |
| ad-hoc (no OS registration) | caller / main agent | target primary path |
| internal orchestration (core-driven, no OS) | core runtime and durable journal | target primary path |
| registered triggers | OS scheduler and trigger watchers | legacy 0.1.5, removed in SCOPE-3/4 |

The runner is a declarative part of the task definition in 0.1.5: `runner is selectable declaratively`
via the task schema and resolved by `src/core/runner-run.ts`. The target keeps the
resolver but narrows the supported set to the kept generic invokers; frozen runners
(docker/ssh) stay documented but are not part of the default profile.

The legacy OS scheduler adapters in 0.1.5 are:

| OS | Backend | Status |
| --- | --- | --- |
| Windows | `schtasks` | legacy, removal SCOPE-3/4 |
| macOS | `launchd` | legacy, removal SCOPE-3/4 |
| Linux | `crontab` | legacy, removal SCOPE-3/4 |

## Delegation cycle

1. The main agent creates a bounded delegation request (goal, scope, gate, budget).
2. The orchestrator consults the capability map and picks executor/model.
3. The core prepares an isolated worktree and journals the attempt durably.
4. The executor attempts the task inside the write scope.
5. The objective gate runs and its integrity is checked.
6. On a pass the verdict and full cost are committed to the ledger; on a stable failure
   the artifact (diff + gate log + failing tests) is attached to the escalation.
7. The next attempt is a fix-not-redo pass, followed by a fresh gate; the capability map
   learns from the outcome.

## Data flow

```text
request ─► orchestrator ─► worktree + guard ─► executor ─► gate ─► ledger
                ▲                                              │
                └──────────── capability map / routing ◄────────┘
```

The target data flow keeps durable state in SQLite (`SCHEMA_VERSION` is currently **22**
and `SCHEMA_VERSION` (currently `22`) is bumped only by additive, idempotent migrations).
The current 0.1.5 runtime also carries scheduler, dashboard and RPC history that are not
part of the target; these are removed stage by stage.

## Router (3 layers)

- **L1** — deterministic rules and budgets (cost caps, local-first constraints).
- **L2** — capability map learned from gate outcomes and ledger history.
- **L3** — shadow-mode Router v2 suggestions; **enforce, flywheel and LoRA are frozen**
  and never affect routing by default.

See [ROUTER.md](ROUTER.md) for the layer contract, metrics, evidence snapshots and
frozen boundaries.

## Modules

Target core modules:

| Area | Main files | Role |
| --- | --- | --- |
| Plugin/interface | `src/index.ts`, `src/mcp.ts`, `src/cli.ts`, `src/core-entry.ts` | thin MCP/CLI/core and plugin entrypoints |
| Orchestration | `src/core/matrix.ts`, `src/core/pipeline*.ts`, `src/core/dag*.ts` | DAG, matrix and pipeline-as-code |
| Isolation | `src/core/worktree*.ts`, guard/write-scope modules | isolated attempt and write scope |
| Durable layer | `src/db/schema.ts`, journal/lease/DLQ/recovery modules | leases, idempotency, recovery |
| Routing | `src/core/router*.ts` | L1/L2/L3 with v2 shadow only |
| Gates and escalation | `src/core/gate*.ts`, integrity, artifact escalation | objective verdicts and fix-not-redo |
| Cost/ledger | ledger, usage, savings modules | full cost and savings estimates |
| Local Lab | `src/core/local-ai.ts`, local routing modules | local model probe/setup/status |
| Runners | `src/core/runner-run.ts`, kept invokers | thin executor adapters |

The 0.1.5 package additionally contains legacy `server.ts`, `src/rpc.ts`, dashboard/i18n
modules, scheduler backends, notifications and analytics; those files are listed in
VISION-SCOPE §11.4 and removed in SCOPE-3/4. Legacy `core/matrix.ts` and
`record-history.ts` remain the historical references for matrix and history/cost
storage until the slim replacement lands.

## Interfaces and adapters

| Interface | Role | Target status |
| --- | --- | --- |
| Plugin host | OpenCode adapter, thin entry | kept as adapter, not the home |
| MCP stdio server | universal primary entry (`src/mcp.ts`) | kept primary |
| CLI | thin commands over core | kept |
| `./core` | programmatic core export | kept |
| recorder | verdict + full-cost ledger | kept and central |
| HTTP/RPC dashboard | 0.1.5 local dashboard surface (`server.ts`) | removed SCOPE-3/4 |

Kept executor adapters: thin OpenCode, Claude Code, Codex, generic HTTP
(DeepSeek/GigaChat/OpenAI-compatible) and local Ollama/LM Studio. Frozen adapters:
`cursor-cli`, `acp`, `dsh-headless`/`dsh.ts`; frozen runners: docker and ssh.

## Storage and durable layer

SQLite remains the single local durable store. The current schema is
`SCHEMA_VERSION` is currently **22**; migrations must be additive and idempotent.
The durable layer owns leases, attempt journal, step idempotency, DLQ, crash recovery
and the cost ledger. Paths follow the host convention: on Windows plugin data lives
under `%APPDATA%`, on Linux/macOS configuration follows `XDG_CONFIG_HOME`. The legacy
database name and compatibility paths remain valid until the staged removal completes.

## Security model

- The target control plane is local-only. The 0.1.5 dashboard listens on localhost with
  **no authentication** and exposes `metadata` and run details; treat its HTTP surface
  as local plain text, not as a remote-secure service.
- Gates fail closed on tampered inputs; a verdict without objective evidence is invalid.
- Write scope is enforced by guards and worktree isolation. A tool allowlist may narrow
  what an executor can call, but only an explicit `deniedTools` entry can deny them.
- Secrets are referenced, never copied into logs or artifacts. See [SAFETY.md](SAFETY.md)
  and [SECURITY.md](../SECURITY.md).

## Current 0.1.5 legacy surface

Honesty boundary for this release:

- **13 agent tools** are registered (`13 tools registered` at runtime); shipped 0.1.5
  registered 37 tools and documented **65 Legacy-RPC methods** (`src/rpc.ts` and
  `server.ts` were removed in SCOPE-3).
- The OS scheduler backends, trigger watchers, dashboard/RPC, notifications, approvals,
  analytics periphery and side-product docs were removed in SCOPE-3/4.
- The target reduction **37 → 13–15 tools** is complete (13); see [TOOLS.md](TOOLS.md)
  for the tool table and the keep/remove mapping.

## Extension points

- Add a worker kind as a thin adapter that returns a structured result; keep gate logic
  in the core.
- Add a gate as an integrity-checked objective check with explicit inputs and verdict.
- Extend routing only through the L1/L2 capability map; never bypass the default shadow
  boundary for Router v2.
- Add migrations additively and keep the schema version documented here and in the docs
  gate.

## References

- [VISION-SCOPE.md](../VISION-SCOPE.md) §11 — keep, freeze, remove and SCOPE-2…SCOPE-5.
- [PIPELINE.md](PIPELINE.md) — delegation pipeline, DAG and matrix contract.
- [ROUTER.md](ROUTER.md) — Hybrid Gate Router and frozen v2 areas.
- [SAFETY.md](SAFETY.md) — safety contract, worktree, gates and skip reasons.
- [COMPATIBILITY.md](COMPATIBILITY.md) — V1/V2 surface, pins and harness matrix.
- [TOOLS.md](TOOLS.md) — current 13 tools and migration map from 37 legacy tools.
