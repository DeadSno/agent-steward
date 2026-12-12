# FAQ

Translations: [English](FAQ.md) · [Русский](FAQ.ru.md) · [中文](FAQ.zh.md) · [Türkçe](FAQ.tr.md).

Frequently asked questions and recovery scenarios. The English version of the
secrets section is also in [FEATURES.md](FEATURES.md#recovering-a-quarantined-secrets-store).

## Contents

- [Does it work when OpenCode is closed?](#does-it-work-when-opencode-is-closed)
- [Do jobs run when nobody is logged on?](#do-jobs-run-when-nobody-is-logged-on)
- [Task creation fails with “Access is denied” on Windows?](#task-creation-fails-with-access-is-denied-on-windows)
- [Which platforms are supported?](#which-platforms-are-supported)
- [Where does my data go?](#where-does-my-data-go)
- [How do I get Telegram notifications?](#how-do-i-get-telegram-notifications)
- [Do I need an extra package for desktop notifications?](#do-i-need-an-extra-package-for-desktop-notifications)
- [Can I silence notifications at night?](#can-i-silence-notifications-at-night)
- [How do I store secrets?](#how-do-i-store-secrets)
- [Can I see who changed what?](#can-i-see-who-changed-what)
- [How is this different from `experimental.schedules`?](#how-is-this-different-from-experimentalschedules)
- [Can jobs run in other repositories?](#can-jobs-run-in-other-repositories)
- [Recovering secrets after a `.corrupt-*` quarantine](#recovering-secrets-after-a-corrupt--quarantine)
- [Webhook triggers: can a request be replayed?](#webhook-triggers-can-a-request-be-replayed)

## Does it work when OpenCode is closed?

Yes, for cron and one-shot jobs. They are registered with the native OS scheduler, so they run without an open OpenCode window.

File (`file`), git (`git`) and MCP-event (`mcp-event`) triggers are watched by the plugin process (chokidar / git polling / the MCP event bus), so OpenCode must be running for those triggers to fire.

| Trigger | Runs without OpenCode? | Mechanism |
|---|---|---|
| `cron` | ✅ Yes | Native OS scheduler (Task Scheduler / launchd / crontab) |
| `once` | ✅ Yes | Native OS scheduler, one-shot registration |
| `file` | ❌ No | chokidar watcher inside the plugin process |
| `git` | ❌ No | Git polling inside the plugin process |
| `mcp-event` | ❌ No | MCP event bus inside the plugin process |
| `webhook` (`/api/hooks/:name`) | ❌ No | HTTP server inside the plugin process |

## Do jobs run when nobody is logged on?

On Windows, only if you opt in with `runWhenLoggedOff: true`: the task is then registered as `schtasks /ru SYSTEM` and runs in session 0 without your profile, mapped drives or saved credentials. The default is interactive only — the job runs while the user is logged on. Linux crontab always runs without a login; a macOS launchd agent runs only inside a user session.

## Task creation fails with “Access is denied” on Windows?

Some machines (hardened OEM images, a revoked “Log on as a batch job” right) refuse task registration to a non-elevated process — both `schtasks.exe` and the COM API. The plugin then retries the same command with a Windows elevation prompt: you confirm once per operation, and OpenCode itself keeps running without admin rights. The retry covers only commands that change the scheduler (`/create`, `/delete`, `/change`, `/run`, `/end`), is skipped where no prompt could be shown (services, session 0) and is switched off with `AGENT_STEWARD_NO_UAC=1` (CI, headless). Declining the prompt leaves the original error text untouched. `cmd.exe` is not involved and the prompt is readable: it shows `schtasks.exe` (“Task Scheduler Command Line”) with the full arguments of the operation, so you confirm a specific scheduler change, not an opaque script. The elevated process's text output is not captured (ShellExecute has no pipes); failures are explained from the exit code. If the dialog goes unanswered for 2 minutes the retry gives up; a non-elevated process cannot close an elevated dialog, so dismiss it manually.

## Which platforms are supported?

Windows (Task Scheduler), macOS (launchd) and Linux (crontab). Backend differences are documented in [CROSS_PLATFORM.md](../CROSS_PLATFORM.md).

## Where does my data go?

Nowhere. History, logs, metrics and settings are stored locally in SQLite. No telemetry, no accounts, no cloud.

## How do I get Telegram notifications?

Create a bot with [@BotFather](https://t.me/BotFather), copy the token, send the bot a message and read `chat_id` from `getUpdates` (or use a group/channel ID). Paste both in the sidebar panel or run `manage_settings` with `notifications.telegram` (`enabled`, `botToken`, `chatId`, optional `parseMode`). To keep secrets out of `settings.json`, set `OPENCODE_SCHEDULER_TELEGRAM_BOT_TOKEN` and `OPENCODE_SCHEDULER_TELEGRAM_CHAT_ID` instead — environment values are used when the fields are empty. Use `send_notification` with `channel: "telegram"` to verify.

## Do I need an extra package for desktop notifications?

No. Windows Toast (PowerShell/WinRT), macOS Notification Center (`osascript`) and Linux `notify-send` are called directly, so `node-notifier` is not required. Enable them with `notifications.native.enabled`.

## Can I silence notifications at night?

Yes. Set `notifications.quietHours` (`enabled`, `from`, `to` in `HH:MM`). During the window successful and `partial` runs are suppressed, while failures and timeouts are always delivered.

## How do I store secrets?

Use `manage_secrets` (or the **🔐 Secrets** panel in the sidebar) to create an encrypted secret. Secrets are stored in `<PLUGIN_DIR>/secrets.json` with AES-256-GCM and a key file (`secrets.key`; mode 0600 on POSIX, an ACL granting only the current Windows user on Windows). In task `env`, reference a secret as `${secret:NAME}` — the value is substituted at run time and masked in logs, history and audit. To keep the Telegram token out of `settings.json`, leave `notifications.telegram.botToken` empty and set `OPENCODE_SCHEDULER_TELEGRAM_BOT_TOKEN` (and `OPENCODE_SCHEDULER_TELEGRAM_CHAT_ID`) as environment variables instead — see the Telegram question above.

## Can I see who changed what?

Yes. The audit log (`get_audit_log` tool, **Audit log** panel, `GET /api/audit`) records every mutation — task create/update/delete/run, settings, templates, profiles, workspaces, secrets, import, history cleanup — with actor (mcp/gui/http), source, timestamp and redacted details. Retention defaults to 90 days / 10 000 records.

## How is this different from `experimental.schedules`?

OpenCode 2.4+ enables its built-in automations by default (disable them with the top-level `"automations": false` config key; older `experimental.schedules` keys are legacy and surface a host warning). This plugin registers `cron` and `once` tasks with the native OS scheduler, so they also run when OpenCode is closed, and adds DAG pipelines, matrix builds, quality gates, webhooks and a SQLite run history. See [COMPATIBILITY.md](COMPATIBILITY.md) for the compatibility matrix.

## Can jobs run in other repositories?

Yes. Workspaces point at project paths, and a matrix build runs one template across several workspaces at once.

## Recovering secrets after a `.corrupt-*` quarantine

Quarantine triggers when `secrets.json` cannot be parsed (an interrupted write or
manual editing). The file is **not deleted** — it is renamed to
`secrets.json.corrupt-<timestamp>` next to the original. This is a side effect of a
read operation; recovery is **manual by design** so that no automatic rewrite can
destroy data.

Recovery steps:

1. Find the file in the plugin directory: `%APPDATA%\opencode\agent-steward\`
   (Windows) or `~/.config/opencode/agent-steward/` (macOS/Linux, or
   `$XDG_CONFIG_HOME`).
2. Open it in an editor: it is usually truncated JSON. Fix the syntax.
3. Copy the fixed file back as `secrets.json` (keep the `.corrupt-*` copy as a
   backup) and verify with `manage_secrets` (`action: "list"`).
4. If the file cannot be repaired, re-set the secrets (`manage_secrets`,
   `action: "set"`). Values encrypted with a lost `secrets.key` cannot be recovered
   — re-enter them.
5. Rare case: the rename failed and writes stay blocked ("Writing new secrets is
   blocked"). Move the broken file away manually, then re-set the secrets.

## Webhook triggers: can a request be replayed?

Yes — in both remaining authentication modes requests are replayable, so replay
protection is the sender's responsibility:

- **Signature without `timestampToleranceSeconds` (= 0, legacy).** The HMAC covers
  only the body, so an intercepted request can be replayed forever. Set a non-zero
  tolerance and send `X-Scheduler-Timestamp`: the signature then covers
  `<timestamp>.<body>` and a request outside the window is rejected.
- **Token-only mode.** A token is also replayable — the scheduler cannot tell a
  repeat from an attack. If you cannot switch to signatures: keep the token in CI
  secrets, rotate it regularly, issue one token per task, and make the task
  idempotent.
- **GitHub Actions** does not send `X-Scheduler-Timestamp` itself, so
  `X-Hub-Signature-256` runs in legacy mode. Sign `<timestamp>.<body>` in a separate
  workflow step with the shared secret.
- The scheduler keeps no replay cache — deduplicating unique requests is the
  sender's responsibility.
