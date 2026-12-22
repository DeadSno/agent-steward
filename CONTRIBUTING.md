# Contributing

Thanks for taking the time to contribute! This project is MIT-licensed and free forever; contributions of code, docs, bug reports and evidence-backed pipelines are welcome.

## Ways to help

- **Bug reports** — open an issue with OS, Node version, plugin version, steps to reproduce and the relevant log excerpt.
- **Feature requests** — describe the workflow you want to automate, not only the feature. See [ROADMAP-STRATEGY.md](ROADMAP-STRATEGY.md) and [VISION-SCOPE.md](VISION-SCOPE.md) for the target direction (verified subagent delegation, 13–15 tools).
- **Docs and recipes** — English docs are primary; Russian docs (`docs/*.ru.md`, `docs/README.ru.md`) must stay in sync. Chinese and Turkish docs are frozen until the pivot's locale-gate stage (SCOPE-3); do not expand them.
- **Code** — see below.

## Maintainers

Ownership and bus-factor bottlenecks are tracked through `Maintainer: <area>`
issues. If you want to become a co-maintainer for a specific area, start with
one of those issues.

## Development setup

```bash
git clone https://github.com/DeadSno/agent-steward.git
cd agent-steward
npm install
npm run build        # tsc into dist/; no separate GUI bundle since CUT-1
npm test             # all test suites
```

Requirements: Node.js >=22.22 (CI matrix: 22.22/24/26), npm 10+.

## Project layout

Target surface (kept and sharpened):

| Path | Purpose |
|---|---|
| `src/index.ts` | plugin lifecycle, 37 agent tools in 0.1.5, RPC registration |
| `src/mcp.ts` | MCP adapter — primary target surface |
| `src/core/*` | orchestration core: worktree, write-scope guard, matrix, execution, recovery, durable layer, router, local-lab, invokers |
| `src/db/` | SQLite schema and additive migrations (`SCHEMA_VERSION=22`): durable runs, DLQ, gate outcomes, audit journal |
| `src/invokers/` | agent invokers (kept: OpenCode, Claude Code, Codex, generic HTTP, local runtimes; frozen adapters remain gated) |
| `src/task-transfer.ts` | export, import, validation of task definitions |

Legacy 0.1.5 periphery, removed in SCOPE-3/4 (still present and tested in 0.1.5):

| Path | Purpose |
|---|---|
| `src/core/scheduler/` | OS scheduler backends (Windows Task Scheduler, Linux crontab, macOS launchd, `at` fallback) |
| `src/server.ts` | local web dashboard HTTP server |
| `src/rpc.ts` | RPC contract between server and legacy GUI |
| `src/core/record-history.ts` | history, retries, chains, matrix continuation |

## Tests

Every change should keep the full suite green:

```bash
npm test
```

Individual suites: `npm run test:sqlite`, `test:crash`, `test:workspaces`, `test:role`, `test:dry-run`, `test:matrix`, `test:matrix-lifecycle`, `test:matrix-sync`, `test:agent`, `test:skill`, `test:docs`.

Tests run against `dist/`, so build first. They point `OPENCODE_SCHEDULER_HOME` (and legacy `APPDATA`) at a temporary directory, so they never touch your real jobs on any platform.

New behavior needs a test. Durable-layer, matrix and worktree logic are the most sensitive areas — cover both the happy path and the "running clone must not be touched" path.

## Code style

- TypeScript strict mode; no `any` unless there is no alternative.
- Keep platform-specific wrapper/scheduler code isolated in its layer — the target core (gates, worktree, durable ledger, router, invokers) must stay cross-platform.
- No new runtime dependencies without an issue and a rationale (the project values a small dependency tree).
- User-facing strings live in `locales/{ru,en,zh,tr}.json` until the pivot removes the locale surface; all four locales must stay in sync while the gate exists. Target docs are English-first with Russian sync; agent-tool descriptions are English-first.
- Follow the existing naming and file structure instead of introducing parallel abstractions.

## Pull requests

1. Fork, create a topic branch (`feat/matrix-retry`, `fix/launchd-weekday`).
2. Make focused commits with clear messages (`feat: ...`, `fix: ...`, `docs: ...`, `test: ...`).
3. Run `npm run build && npm test`.
4. Describe the problem, the solution and how you verified it; include screenshots for UI changes.
5. Update `CHANGELOG.md` (the next release section) and keep English/Russian docs in sync. New UI strings go to both `locales/ru.json` and `locales/en.json`; run `npm run test:en` when touching text.

CI runs build and tests on Windows, Ubuntu and macOS for every pull request.

## Release process

**Do NOT run `npm publish` locally.** Releases are published exclusively by pushing a version tag (for example, `git tag v0.1.5 && git push origin v0.1.5`), which triggers `.github/workflows/release.yml`. The release workflow:

1. Verifies `package.json` version matches the tag.
2. Runs `npm run build` and `npm test`.
3. Publishes to npm via OIDC trusted publishing with `--provenance` (no `NPM_TOKEN` secret required).
4. Creates a GitHub release.

Publishing is gated on two conditions: the event must be a `push` and the ref must be a `v*` tag. A manual `workflow_dispatch` run therefore never publishes: it executes the same verify matrix followed by `npm pack --dry-run` (dry-run job), which checks the manifest and the packaged tarball without touching the registry. Write permissions (`contents: write`, `id-token: write`) are granted only to the publish job; every other job runs with `contents: read`.

Use `npm version patch|minor|major` to bump the version before tagging.

## License

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
