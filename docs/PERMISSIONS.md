# Permissions

Translations: [English](PERMISSIONS.md) · [Русский](PERMISSIONS.ru.md) · [中文](PERMISSIONS.zh.md) · [Türkçe](PERMISSIONS.tr.md).

Scheduled agent runs execute with `opencode run --auto`, so their tool policy must be explicit. This page describes the defaults, how per-task overrides interact with them, and what is outside the policy's scope.

## Baseline policy

The global `permissions.defaultPolicy` setting (GUI → Settings, or `manage_settings`) chooses the baseline for every scheduled agent run:

| Policy | Allowed by default | Denied by default |
|---|---|---|
| `hybrid` (default) | read, edit, glob, grep, subagent, skill, webfetch, websearch | shell, question |
| `secure` | read, glob, grep, skill | edit, shell, question, webfetch, websearch, subagent |
| `legacy` | all ten actions | — |

## Per-task overrides

`deniedTools` always wins. A non-empty `allowedTools` is an allowlist for non-read-only actions: read, glob, grep and skill are added automatically (PL-133), so to forbid them you must list them explicitly in `deniedTools`. It can also explicitly re-enable an action denied by the policy (for example `shell`). `legacyShell: true` re-enables `shell` only under `hybrid`, for tasks migrated from older versions.

## Scope

The table above governs the **scheduled agent run**. The plugin's own tools (`schedule_task`, `run_task_now`, …) are not covered by `defaultPolicy` — `qualityGate`, `beforeScript` and `afterScript` run as shell commands in the wrapper whatever the policy says. A no-shell setup therefore has to restrict the plugin tools themselves through OpenCode tool permissions, not only the policy.

Blocked actions are written to the audit journal as `tool.blocked` with `reason: "default-policy"` and a `hint`, and each run logs the active policy.

## Recommended pattern

Keep `git commit`/`push`, builds and tests outside the agent, in `qualityGate` or `afterScript` (the wrapper runs them with `bash -c`), and leave the agent with `read`/`edit`. Most jobs then need no `shell` at all.

See [SAFETY.md](SAFETY.md) for approval, least-privilege and write-scope diagnostics, and [FEATURES.md](FEATURES.md) for the full execution-policy catalog.
