# Permissions

Translations: [English](PERMISSIONS.md) · [Русский](PERMISSIONS.ru.md) · [中文](PERMISSIONS.zh.md) · [Türkçe](PERMISSIONS.tr.md).

Delegated agent attempts and ad-hoc task runs execute in an agent process with auto-approval enabled, so their tool policy must be explicit. This page describes the defaults, how per-task overrides interact with them, and what is outside the policy's scope.

> **Release boundary (0.1.5).** The same policy applies to scheduled agent runs in 0.1.5. The OS scheduler, GUI Settings and `manage_settings` are legacy periphery removed in SCOPE-3/4; the policy itself stays with every agent execution wrapper.

## Baseline policy

The global `permissions.defaultPolicy` plugin config setting chooses the baseline for every agent execution (`opencode run --auto` and delegating wrappers):

| Policy | Allowed by default | Denied by default |
|---|---|---|
| `hybrid` (default) | read, edit, glob, grep, subagent, skill, webfetch, websearch | shell, question |
| `secure` | read, glob, grep, skill | edit, shell, question, webfetch, websearch, subagent |
| `legacy` | all ten actions | — |

In 0.1.5 the same setting is also editable from GUI → Settings or `manage_settings`; those controls are removed with the GUI/RPC periphery.

## Per-task overrides

`deniedTools` always wins. A non-empty `allowedTools` is an allowlist for non-read-only actions: read, glob, grep and skill are added automatically (PL-133), so to forbid them you must list them explicitly in `deniedTools`. It can also explicitly re-enable an action denied by the policy (for example `shell`). `legacyShell: true` re-enables `shell` only under `hybrid`, for tasks migrated from older versions.

## Scope

The table governs the **agent execution**, not the orchestrator itself. Plugin control tools (`run_task_now`, `dry_run`, `pipeline_validate`, `pipeline_apply`, …) are not covered by `defaultPolicy` — `qualityGate`, `beforeScript` and `afterScript` run as shell commands in the wrapper whatever the policy says. A no-shell setup therefore has to restrict the plugin tools themselves through the host's tool permissions, not only through the policy.

Blocked actions are written to the audit journal as `tool.blocked` with `reason: "default-policy"` and a `hint`, and each run logs the active policy.

## Recommended pattern

Keep `git commit`/`push`, builds and tests outside the agent, in the objective `qualityGate` or `afterScript` (the wrapper runs them with `bash -c`), and leave the agent with `read`/`edit`. Most attempts then need no `shell` at all.

In 0.1.5 the wrapper example still includes scheduled jobs; `schedule_task` is removed with the OS scheduler. See [SAFETY.md](SAFETY.md) for least-privilege, write-scope and gate integrity, and [FEATURES.md](FEATURES.md) for the kept execution-policy catalog.
