# Event Storming: Mission Lifecycle

An event-storming map of a bounded mission in `agent-steward`, from intake to
the recorded outcome. It complements [Concept](./CONCEPT.md) §7 (architecture
layers) and [ADR](./ADR.md). Event names below are domain events written for
reading; audit-action literals actually persisted by the code are named in
backticks.

> **Release boundary (0.1.5, pivot 2026-12-22).** The target path starts from a
> main-agent delegation via MCP/CLI (`run_task_now`/`run_mission`, ad-hoc or DAG
> step). In 0.1.5 the same runtime is also entered by RPC and OS/file/git/
> github/MCP-event triggers; those entry points are legacy periphery removed in
> SCOPE-3/4. The internal events, objective gates, budget and durable ledger
> remain the target core. Artifact escalation (diff + gate log + failing tests;
> fix-not-redo) and capability-map learning are the target refinements on top of
> the same lifecycle.

## Actors

| Actor | Role in the storm |
|---|---|
| Caller | Main agent (MCP primary), CLI, or in 0.1.5 legacy RPC/trigger (cron/once/file/git/github/mcp-event/DAG) |
| Mission runtime | `runMission` in `src/core/mission.ts`: preflight, plan, single-flight lock, budget monitor |
| Planner / router | `buildExecutionPlan`: decomposes the goal into steps and routes each step local-first |
| Executor (per route) | Wrapper process per step; local executor (mission model) vs cloud executor (`cloudModel`, ST-139.1) |
| Harness | `AgentInvoker` binary actually running the prompt (kept target: OpenCode, Claude Code, Codex, generic HTTP; frozen: dsh-headless/acp/cursor-cli) |
| Quality gate | Hard command inside the wrapper + `agentResultGate` on step results (PL-102), fail-closed on snapshot mismatch |
| Ledger / history | Durable run record, step results, `gate_outcomes`, audit actions |

## Domain events, in order

| # | Event | What happens | Recorded as |
|---|---|---|---|
| 1 | `MissionRequested` | Caller submits `MissionSpec` (prompt, cwd, model, gate, policy, token budget) | `mission.run` audit action |
| 2 | `LocalPreflightBlocked` | Local model cannot take this task class or the prompt overflows its context — blocked *before* planning, dry and live verdicts identical | thrown error from `preflightLocalContext` / `formatCtxBlockReason` |
| 3 | `MissionPlanned` | Execution plan built and described; `dryRun` stops here with status `planned` and no run id | `MissionResult { status: "planned" }` |
| 4 | `WorkspaceBusyRejected` | Another mission already runs in this cwd — single-flight per workspace | thrown error naming the running mission |
| 5 | `StepDispatched` | Step executor (local or cloud wrapper) starts the harness with the compiled prompt, tools policy and timeout | run record + log file |
| 6 | `GateFailed` | Step error / non-zero exit, or the wrapper's own quality-gate command fails | step result `failed`; gate outcome row |
| 7 | `EscalationDecided` | Failed step escalates local → cloud (capability map + reliability), unless blocked; target passes the artifact (diff, gate log, failing tests) for a targeted fix | `execution.escalation.decision` |
| 8 | `EscalationBudgetBlocked` | Token budget already spent — cloud step is refused | `execution.escalation.budget_blocked` |
| 9 | `StepRetried` / `PatchRepaired` | Retry loop, or an automatic patch-repair attempt (PL-93/PL-94 contour) | `execution.patch.repair` |
| 10 | `BudgetKilled` | Inflight budget monitor stops the run between steps | `execution.budget.killed` |
| 11 | `EnvironmentMismatch` | Executor environment disagrees with the plan's expectation | `execution.environment.mismatch` |
| 12 | `MissionPassed` | All steps pass their gates; run marked `passed`/`success`; ledger records cost and gate facts for the capability map | run record + `gate_outcomes` |
| 13 | `MissionFailed` | A step fails terminally (`stopOnError`) or the budget kills the run | run record with the step error |

## Sequence (happy path with one escalation)

```mermaid
sequenceDiagram
    participant C as Caller
    participant M as Mission runtime
    participant P as Planner/router
    participant L as Local executor
    participant G as Quality gate
    participant CL as Cloud executor
    C->>M: MissionRequested (MissionSpec)
    M->>M: local preflight (class + context fit)
    M->>P: buildExecutionPlan
    P-->>M: steps, routes (local-first)
    loop per step
        M->>L: StepDispatched (local)
        L->>G: step result + gate command
        alt gate failed
            G-->>M: GateFailed
            M->>M: EscalationDecided (budget permitting)
            M->>CL: StepDispatched (cloud) with artifact
            CL->>G: step result + gate command
        end
    end
    M-->>C: MissionPassed / MissionFailed (runId, steps, logFile)
```

## Hotspots and policies the storm exposes

- **Preflight is a hard wall, not a warning.** An unsupported task class or
  context overflow aborts before the plan exists — the same verdict in dry and
  live runs, so a dry run is a real predictor (event 2).
- **One mission per workspace.** The single-flight lock (`activeWorkspaces`)
  rejects a second mission in the same cwd instead of racing two agents on one
  tree (event 4); parallel work belongs in separate worktrees/tasks.
- **Escalation is a route change, not a retry with hope.** The cloud step runs
  through a *different executor* with its own model binding, and the token budget
  can veto it (`execution.escalation.budget_blocked`) both inside a step and
  between steps via the inflight monitor (events 7–10). The target hands the
  artifact of the failed gate to the next attempt so it fixes rather than redoes.
- **The gate inside the wrapper is the keystone.** Step success is never the
  agent's self-report: the wrapper's quality-gate command and `agentResultGate`
  decide, and their inputs are hash-snapshotted at creation — see ADR-002 in
  [ADR](./ADR.md).
- **Ad-hoc vs registered is only an entry difference.** A mission without OS
  registration (`run_mission`, metadata `adHoc: true`) walks the same events.
  0.1.5 additionally registers the OS trigger in front of event 1; the target
  removes that registration, leaving ad-hoc callers, DAG steps and internal
  orchestration as the only entry points.
