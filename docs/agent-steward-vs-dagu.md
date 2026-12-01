# agent-steward vs Dagu: an honest comparison

Dagu and agent-steward both schedule work and run DAGs, but they are aimed at
different users. This page compares documented behavior as of 2026-12-01. It is
not a benchmark, and it does not claim that one tool is universally better.

## Short answer

- Choose **Dagu** when you need a general-purpose, language-agnostic workflow
  engine with many executors, distributed workers, high availability, backfills
  and a mature web UI.
- Choose **agent-steward** when the unit of work is an OpenCode agent prompt and
  you need native-OS durability, agent quality gates, cross-repository matrix
  runs, local history and an MCP interface.
- Use both when Dagu already orchestrates infrastructure and you want an agent
  step inside one of its DAGs.

## What each tool is

**Dagu** is an open-source workflow engine written in Go. It runs declarative
YAML DAGs from a single binary, keeps state in local files under the XDG
directories, and optionally coordinates distributed workers. It supports cron,
one-off runs, watched folders, time zones, catch-up/backfill, overlap policies,
queues, retries, timeouts, human approval steps, business calendars and
long-running services. Executors include shell, Docker, Kubernetes, SSH, HTTP,
mail, JQ, SQL databases, S3, SFTP, Redis, Git, LLM and MCP.

**agent-steward** is an OpenCode plugin, CLI and MCP server for local-first
agent orchestration. It registers `cron` and `once` tasks with the native OS
scheduler (Task Scheduler, launchd or crontab), watches files, Git and MCP
events in-process, and runs agent prompts through an execution contract with
`beforeScript`, `qualityGate`, `afterScript`, retries and a SQLite run ledger.

## Side by side

| Dimension | Dagu | agent-steward |
| --- | --- | --- |
| Primary unit of work | YAML DAG step | Agent prompt, optionally wrapped in a DAG |
| License | GPLv3 | MIT |
| Runtime | Single Go binary | Node.js 26.4+ package, OpenCode plugin |
| Definition | YAML files | Task definitions (JSON via tools/CLI), pipeline-as-code |
| Scheduling | Cron, aliases, one-off `at`, watched folders, time zones | `cron`, `once`, `file`, `git`, `mcp-event`, `webhook` |
| Durable without the editor | Yes, the daemon/scheduler runs independently | Yes for `cron` and `once` through the OS scheduler |
| DAG dependencies | Core feature | `dependsOn` and `nextTaskOnSuccess` |
| Matrix across repositories | Not the documented model | `matrix.workspaceIds` |
| Executors | Shell, Docker, Kubernetes, SSH, HTTP, SQL, S3, Redis, Git, LLM, MCP and more | Agent prompt plus shell hooks; model runner per task |
| Agent-specific gates | Human tasks and step conditions | `qualityGate` on the agent result, `answerExpect` content checks |
| History and logs | Web UI with run history, logs, retry | SQLite ledger, logs, dashboard, metrics, run artifacts |
| UI | Mature web UI | Dashboard focused on tasks, runs and gates |
| Distributed execution | Coordinator and workers over gRPC with labels and heartbeats | Local-first; one machine per plugin instance |
| High availability | Standby schedulers with directory locks | Not a documented HA mode |
| Interfaces | Web UI, CLI, HTTP API, MCP client | 34 MCP tools plus `batch_call`, CLI, HTTP API, GUI, OpenCode plugin |
| Data and egress | Local files by default; optional Dagu Cloud | Local SQLite; no telemetry, accounts or cloud |

## Where Dagu is stronger

- **Breadth of executors.** A DAG can mix Docker, Kubernetes, SSH, SQL, S3 and
  HTTP steps without writing a wrapper script.
- **Distributed and HA operation.** Workers, labels, heartbeats and standby
  schedulers are first-class, not an afterthought.
- **Workflow ergonomics.** Backfills, catch-up, queues, human approval steps and
  business calendars are built in.
- **Operational UI.** Live status, logs, retry and YAML editing in one web UI.
- **Language-agnostic.** The engine does not care which language your steps use.

## Where agent-steward is stronger

- **OpenCode-native agent steps.** A task is a prompt with a model and a runner,
  not a shell command that happens to call a model.
- **Per-task quality gates for agent output.** `qualityGate` and `answerExpect`
  make "the agent said it worked" a checkable claim.
- **Cross-repository matrix runs.** One template can run across several
  workspaces with a controlled concurrency and failure mode.
- **Local-first by default.** SQLite history, local logs, no accounts and no
  telemetry; MIT license.
- **MCP surface.** The same scheduler is available as 34 MCP tools, so another
  agent can create, inspect and diagnose tasks.
- **Small operational footprint for a single developer.** Install the plugin,
  define a task, keep the history in one local database.

## Where they overlap

Both can run a cron job, retry a failure, keep logs, expose a web UI and execute
an LLM step. For a simple "run this prompt every night on my laptop", either can
work; agent-steward is the smaller conceptual fit inside OpenCode. For a
multi-step infrastructure pipeline with containers, databases and remote hosts,
Dagu is the broader tool.

They can also compose. Dagu documents an MCP client executor, and agent-steward
exposes an MCP server, so a Dagu DAG can call an agent-steward task as one step.
That keeps infrastructure orchestration in Dagu and agent-specific gating in
agent-steward.

## Methodology and sources

This comparison was assembled on 2026-12-01 from the official documentation of
both projects:

- [Dagu documentation](https://docs.dagu.sh/) - workflow definition, executors,
  scheduling, distributed execution, high availability, UI and licensing.
- agent-steward documentation in this repository: `README.md`,
  `docs/FEATURES.md`, `docs/ARCHITECTURE.md`, `docs/MIGRATION.md`,
  `docs/NATIVE-SCHEDULER.md` and `docs/SAFETY.md`.

Rules used for the table:

- A feature is marked as present only when it is documented by the project.
- "Not the documented model" or "not documented" means we did not find it in the
  public documentation; it is not a claim that it is impossible.
- No latency, throughput, cost or reliability benchmark was run. Those numbers
  depend on hardware, workload and configuration, so they are deliberately
  absent.
- Licensing is stated as published: GPLv3 for Dagu, MIT for agent-steward. Check
  the current license before distributing a derivative.

## How to choose

| If your situation is... | Start with |
| --- | --- |
| A single OpenCode user scheduling agent prompts | agent-steward |
| A team running container, SSH and database steps in one DAG | Dagu |
| You need workers on several machines and HA schedulers | Dagu |
| You need a gate on the agent's answer before accepting a run | agent-steward |
| You want one template across many repositories | agent-steward |
| You already run Dagu and want an agent step | Dagu + agent-steward over MCP |
| You need a permissive license for embedding | agent-steward (MIT) |

## Related pages

- [OpenCode scheduler vs agent-steward](opencode-scheduler.md)
- [Migrate from cron, systemd, launchd or Task Scheduler](migrate-from-cron.md)
- [Features](FEATURES.md)
- [Frequently asked questions](FAQ.md)
