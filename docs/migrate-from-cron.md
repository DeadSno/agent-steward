# Cron, systemd, launchd and Task Scheduler migration

This is the standalone, step-by-step migration page for moving an existing job
to agent-steward. The full reference, including every field and edge case, is in
[MIGRATION.md](MIGRATION.md). This page focuses on the four common sources and on
the checks that prove the new job actually runs.

## Before you start

1. Install the package and add the plugin to `opencode.json`:

   ```bash
   npm install -g agent-steward
   ```

2. Check Node: `node --version` must be 26.4 or newer.
3. Inventory each old job: name, schedule, command, working directory,
   environment variables, timeout, and the definition of success.
4. Keep the old job in place until the new one has passed at least one natural
   run. Two schedulers owning one job is a temporary state, not a destination.
5. If OpenCode's built-in schedules are enabled, disable them for the jobs you
   move, so the work does not run twice.

## Cron and crontab

Cron expressions are compatible: the same five fields work. The command line is
what changes.

Before:

```cron
0 2 * * * cd /srv/api && /usr/bin/git pull && /usr/bin/npm test >> /var/log/api.log 2>&1
```

After (task definition):

```json
{
  "name": "api-nightly",
  "schedule": "0 2 * * *",
  "workingDirectory": "/srv/api",
  "beforeScript": "git pull --ff-only",
  "prompt": "Inspect the repository, apply safe dependency updates, and explain every change you made.",
  "qualityGate": "npm test",
  "timeoutSeconds": 1800
}
```

Mapping:

| Cron concept | agent-steward equivalent |
| --- | --- |
| `cd /path && command` | `workingDirectory` or `workspaceId` |
| `>> file 2>&1` | Automatic per-task log file |
| `&&` chains | `beforeScript`, `prompt`, `qualityGate`, `afterScript` |
| Exit-code check | `qualityGate` |
| `MAILTO` | Webhook or Telegram notifications |
| `%` escapes | Not needed; write the prompt as normal text |

Cron macros such as `@daily` and `@hourly` are not supported - write
`0 0 * * *`, `0 * * * *`, and so on. `@reboot` has no direct equivalent: use a
file or MCP trigger, or a frequent cron with an explicit guard.

## systemd timers

systemd calendar expressions are translated to cron when you migrate. The
service's `WorkingDirectory` and `ExecStart` become `workingDirectory` and
either a `beforeScript` or the prompt's instructions.

Before:

```ini
# api-nightly.timer
[Timer]
OnCalendar=*-*-* 02:00:00
Persistent=true
```

```ini
# api-nightly.service
[Service]
WorkingDirectory=/srv/api
ExecStart=/usr/bin/npm run nightly
```

After:

```json
{
  "name": "api-nightly",
  "schedule": "0 2 * * *",
  "workingDirectory": "/srv/api",
  "prompt": "Run the nightly routine described in package.json and summarize the result.",
  "qualityGate": "npm test"
}
```

`Persistent=true` has no one-to-one flag. If a missed run must be replayed,
schedule a separate catch-up job or trigger the task manually after downtime.

## launchd

`StartCalendarInterval` maps to a cron expression, and `WorkingDirectory`
becomes `workingDirectory`. A launchd agent runs inside a user session, so the
same limitation applies to a user-level cron entry: the job needs the user to be
logged in unless you install it at the system level.

Before:

```xml
<key>StartCalendarInterval</key>
<dict>
  <key>Hour</key><integer>2</integer>
  <key>Minute</key><integer>0</integer>
</dict>
```

After:

```json
{
  "name": "api-nightly",
  "schedule": "0 2 * * *",
  "workingDirectory": "/srv/api",
  "prompt": "Run the nightly routine and report the result.",
  "qualityGate": "npm test"
}
```

## Windows Task Scheduler

Export the trigger and the action from Task Scheduler, then express the trigger
as cron and the action as `workingDirectory`, `beforeScript`, `prompt`,
`qualityGate` and `afterScript`.

| Task Scheduler | agent-steward |
| --- | --- |
| Trigger: Daily at 02:00 | `"schedule": "0 2 * * *"` |
| Action: start a program in a folder | `workingDirectory` plus `beforeScript` |
| "Run whether user is logged on or not" | `runWhenLoggedOff: true` (Windows only) |
| "Run with highest privileges" | Avoid; grant only the rights the job needs |
| History tab | `get_history` and `get_task_logs` |

`runWhenLoggedOff: true` registers the task as `schtasks /ru SYSTEM`. That runs
in session 0 without your profile, mapped drives or saved credentials, so use
absolute paths and explicit environment variables.

## Verify the migration

Run these checks in order and keep the output:

1. `dry_run` on the task - confirms the definition, dependencies and estimated
   order without executing it.
2. `run_task_now` - performs one real run.
3. `get_history` - the run must be present with a status and, when configured, a
   gate result.
4. `get_task_logs` - read the log, not just the status.
5. Check the next run time in the dashboard or with the OS scheduler.
6. For a matrix, confirm that every clone was created and that the failure mode
   matches your intent.
7. Let one natural scheduled run happen before deleting the old job.

## Common pitfalls

- **Minimal environment.** The OS scheduler inherits a smaller environment than
  your interactive shell. Prefer absolute paths; do not rely on `.bashrc`.
- **Duplicate schedules.** Disable the old cron entry or the built-in OpenCode
  schedule before the first natural run, not after it.
- **A gate that never fails.** A `qualityGate` must be able to return a non-zero
  exit code. `true` is not a gate.
- **Secrets in prompts.** Prompts are stored in plain text. Use the secret
  reference syntax instead of pasting tokens.
- **`@reboot` expectations.** There is no boot trigger. Model the desired state
  as a frequent check or an event trigger.

## Rollback

The old job is still the source of truth until verification is complete. To roll
back, delete the agent-steward task, re-enable the old entry, and keep the run
history for the post-mortem. Nothing in the migration deletes the old cron,
systemd, launchd or Task Scheduler definition for you.

## Related pages

- [Full migration reference](MIGRATION.md)
- [OpenCode scheduler vs agent-steward](opencode-scheduler.md)
- [Pipeline as code](PIPELINE.md)
- [Features](FEATURES.md)
