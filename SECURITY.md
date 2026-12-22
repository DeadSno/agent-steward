# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x (current: 0.1.5) | ✅ |
| < 0.1.0 | ❌ |

## Threat model — read this first

`agent-steward` is a **local agent orchestration tool**. In the target loop the
main agent delegates a bounded task; the plugin runs an isolated attempt
(worktree + write-scope guard + durable journal), executes objective Quality
Gates and returns an artifact on stable failure. The shipped 0.1.5 build also
still carries legacy periphery (OS scheduler, triggers, dashboard, RPC,
notifications/approvals) until SCOPE-3/4 removes it. By design the product:

- runs an executor wrapper with `opencode run --auto` (or another configured
  harness) with the compiled prompt and tool policy;
- runs user-provided `beforeScript`, `afterScript` and Quality Gate commands
  through the system shell;
- stores run definitions, durable journal, history, cost ledger and logs on the
  local machine;
- in 0.1.5 registers legacy jobs with the OS scheduler and serves a local
  dashboard/RPC surface.

Therefore:

1. **Task and pipeline definitions are code.** Anyone who can create or edit a task/pipeline can execute arbitrary commands under your user account. Protect the config directory and review imported job files (`.json`, `pipeline.yaml`) before importing.
2. **The control plane is local only.** The 0.1.5 dashboard is bound to loopback and has no authentication layer; do not expose its port to untrusted networks. The target MCP/CLI surface is likewise local-only and relies on host/OS user boundaries, not a network auth layer.
3. **Secrets** (`${secret:NAME}`) are scoped to the fields where they are actually used and masked in logs/outputs. Secret masking is enforced; prefer environment variables managed outside the plugin for additional isolation.
4. **Tool allow/deny lists are enforced** by the runtime wrappers, not just metadata. They do not replace OS-level isolation. Agent executions default to the `hybrid` permission policy: `shell` and `question` are denied unless the task explicitly lists them in `allowedTools` (or sets the transitional `legacyShell: true`). See [`README.md` → Permissions](README.md#permissions) and [`docs/PERMISSIONS.md`](docs/PERMISSIONS.md).
5. **Dashboard mutations (legacy 0.1.5)** (run, delete, cancel-matrix, matrix-cleanup) require a trusted source. The source check is **Origin-first**: a request with an `Origin` header is trusted only when that origin is loopback (`127.0.0.1`, `localhost`, `::1`); a request without `Origin` is trusted only when its `Host` is loopback. The custom `X-Scheduler-Client` header is additional confirmation and **does not bypass** this check — an external or `null` Origin is rejected even when the header is present. The port is bound to loopback only; do not expose it to untrusted networks. The same source check also covers the Prometheus `GET /metrics` endpoint (it discloses scheduler/profile/version and per-task run/token/cost/duration labels, including task names), so scrapers must target the loopback host (`127.0.0.1`/`localhost`).
6. **Encryption keys on Windows.** `secrets.key` gets mode `0600` on POSIX. Windows ignores POSIX modes, so the plugin applies a restrictive ACL with `icacls` (`/inheritance:r` and a single full-control grant for the current user). This is best-effort: if `icacls` fails, a warning is logged and the key remains protected only by the default profile ACL. The same protection is applied to existing keys on first load after an upgrade.
7. **Agent attempts run with `--auto`.** Permission rules are generated per attempt and passed through `OPENCODE_CONFIG_CONTENT`; they are not a sandbox. Treat every task/pipeline definition as code and review imported files.
8. **Explicit `docker`/`ssh` runners are fail-closed.** In 0.1.5, if a task explicitly selects `docker` or `ssh`, a missing `image`/`host` or an unavailable `docker`/`ssh` binary raises `RunnerUnavailableError` and the task does not start; it never silently degrades to local. The only local escape hatch is an explicit `runner.optOut: true` (or an implicit local runner when docker/ssh were not selected). These runners are frozen in the target pivot; see [`docs/COMPATIBILITY.md` → Runner availability](docs/COMPATIBILITY.md#runner-availability).
9. **Objective gates are integrity-checked.** Gate command, prompt and timeout are snapshotted and hash-verified before execution; a mismatch or missing snapshot fails closed. This is tamper evidence, not an OS sandbox — the executor still runs with user privileges.

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

- Use GitHub Security Advisories: <https://github.com/DeadSno/agent-steward/security/advisories/new>
- Include: affected version, OS, reproduction steps, impact and a suggested fix if you have one.

You can expect an acknowledgement within 72 hours and a coordinated disclosure timeline. Reporters will be credited in the release notes unless they prefer otherwise.

## Scope

In scope: command injection through job/pipeline fields, path traversal in export/import, unsafe wrapper generation, credential leakage in logs, privilege issues in OS scheduler integration (0.1.5 legacy), dashboard exposure (0.1.5 legacy), and gate/worktree integrity bypass.

Out of scope: issues that require an already-compromised local account, and the intentional ability to run arbitrary shell commands through task/pipeline definitions.
