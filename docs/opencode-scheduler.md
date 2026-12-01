# OpenCode scheduler vs agent-steward

OpenCode includes an opt-in built-in scheduler, and agent-steward is a separate
plugin with a native-OS execution layer. They overlap on "run this prompt on a
schedule", but they are built for different operating envelopes. This page
compares the two as documented on 2026-12-01 so you can choose the smaller tool
that fits.

## Short answer

- Use the built-in scheduler for a few recurring prompts inside one running
  OpenCode instance.
- Use agent-steward when a job must survive a closed editor, run a DAG or a
  matrix across repositories, gate the result on a command, or keep an
  auditable run history.

## What the built-in scheduler does

OpenCode's scheduling feature is opt-in: it is disabled by default and enabled
with `experimental.schedules` in the configuration where the session runs. The
newer name is `automations`, behind the `automations` flag; the old `schedules`
flag still works.

Once enabled, an automation can run:

- at a specific time;
- on an interval;
- on a cron expression;
- when an MCP server pushes an event.

You manage automations with the `/schedule` command, agent tools, or the SDK
(`client.experimental.schedule.create/list/get/pause/resume/delete`). Enabled
schedules execute under `opencode serve`, and multiple server processes
coordinate so that a schedule fires once.

The important consequence: the schedule lives in the OpenCode process, so that
host must be running for the job to fire.

## What agent-steward adds

agent-steward keeps the prompt-and-model part, but moves durable scheduling to
the operating system and wraps each run in an execution contract.

| Capability | OpenCode built-in scheduler | agent-steward |
| --- | --- | --- |
| Where the schedule lives | OpenCode configuration and process state | SQLite task database plus an OS scheduler entry (Task Scheduler, launchd, crontab) |
| Enabled by default | No - opt-in with `experimental.schedules` (or `automations`) | Installed as a plugin; `cron` and `once` tasks register an OS entry |
| Fires while OpenCode is closed | No - requires the OpenCode host to be running | Yes for `cron` and `once`; `file`, `git`, `mcp-event` and `webhook` triggers need the plugin process |
| Trigger types | Time, interval, cron, pushed MCP event | `cron`, `once`, `file`, `git`, `mcp-event`, `webhook` |
| DAG dependencies | Not documented | `dependsOn` and `nextTaskOnSuccess` |
| Matrix across repositories | Not documented | `matrix.workspaceIds` with parallel or sequential clones |
| Before/after scripts | Not documented as a first-class field | `beforeScript` and `afterScript` |
| Quality gate | Not documented as a first-class field | `qualityGate` command must pass before a run is reported successful |
| Run history | Session transcript; no separate task ledger documented | SQLite ledger with status, duration, tokens, cost, gate result and logs |
| Observability | OpenCode session UI | Dashboard, history tools, metrics, run artifacts and logs |
| Agent/model choice | Session model | Per-task model and runner, including local runners |
| Interfaces | `/schedule`, agent tools, SDK | 34 MCP tools plus `batch_call`, CLI, HTTP API, GUI and OpenCode plugin |
| Data location | OpenCode state | Local SQLite; no telemetry, accounts or cloud |

"Not documented" means the feature is absent from the public documentation we
checked on 2026-12-01. It is not proof that the capability cannot be built on
top of the API.

## Can they run together?

Yes, but do not let both schedulers own the same job. If you enable the built-in
scheduler and also register a task in agent-steward with the same schedule, the
work can run twice. Pick one owner per job, or disable the built-in schedules
while you evaluate agent-steward.

They can also be complementary: the built-in scheduler is convenient for a
quick, session-local reminder, while agent-steward handles long-running,
auditable jobs that must continue when the editor is closed.

## Sources and method

- OpenCode scheduling documentation and release notes, accessed 2026-12-01:
  `experimental.schedules` / `automations`, `/schedule`, the SDK schedule
  methods, and the requirement that a server process is running.
- agent-steward `README.md`, `docs/FEATURES.md`, `docs/NATIVE-SCHEDULER.md` and
  `docs/MIGRATION.md`, same date.
- The table compares documented behavior only. There are no benchmarks here:
  latency, throughput and reliability depend on the host, the model and the
  workload.

## Next steps

- [Migrate from cron, systemd, launchd or Task Scheduler](migrate-from-cron.md)
- [Full feature catalog](FEATURES.md)
- [Frequently asked questions](FAQ.md)
- [Native scheduler integration mode](NATIVE-SCHEDULER.md)
