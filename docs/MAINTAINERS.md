# Maintainers and bus-factor plan

This document records **who owns which part of agent-steward**, where the
single-person bottlenecks are, and how the project reduces its bus factor.
It is intentionally honest: the project currently has **one maintainer**, and
the roles below are the target distribution, not a claim that they are staffed.

## Current state

- Maintainer: **DeadSno** (repository owner, release authority).
- Bus factor: **1**. Merge rights, release tags, npm/OIDC publishing and the
  nightly/chaos triage all flow through the same person.
- No external co-maintainers have been confirmed yet. This file is the map used
  to recruit and onboard them (see [Becoming a maintainer](#becoming-a-maintainer)).

## Maintainer roles

| Area | Scope | Key files | Required checks before merge |
|---|---|---|---|
| Scheduler / OS backends | cron, one-shot, file/git/MCP triggers; Windows Task Scheduler, crontab, launchd | `src/core/scheduler/*`, `src/core/git-trigger.ts`, `src/core/watch-paths.ts` | `test-schedule-v2`, `test-posix-cron`, `test-posix-defer`, `test-windows-list-dedup`, `test-at-e2e`, `test-catch-up`, `test-watch-paths`, `test-git-trigger` |
| Durable execution | runs, journal, resume, idempotent steps, DLQ, leases, recovery | `src/db/*`, `src/core/execution.ts`, `src/core/run-context.ts`, `src/core/recovery*` | `test-run-*`, `test-step-idempotency`, `test-crash-recovery`, `test:chaos` (nightly) |
| Harness / runner transport | `opencode` / `dsh-headless` / `acp` / `cursor-cli`, local/docker/ssh runners, PowerShell/bash wrappers | `src/core/ps-wrapper.ts`, `src/core/wrappers/*`, `src/core/runner*.ts`, `src/core/invokers/*` | `test-invokers`, `test-runner-selection`, `test-prompt-argv`, `test-posix-e2e` |
| Plugin surface & contracts | 34 agent tools, 63 RPC methods, MCP/dsh adapters, external contract, schema | `src/index.ts`, `src/rpc.ts`, `src/mcp.ts`, `src/dsh.ts`, `src/core/external-contract.ts`, `src/db/schema.ts` | `test-agent-tools`, `test-mcp-adapter`, `test-external-contract`, `test-docs` |
| GUI, dashboard, i18n | OpenCode panel, local dashboard, RPC wiring, ru/en/zh/tr locales | `src/gui.tsx`, `src/server.ts`, `locales/*.json` | `test-dashboard*`, `test-dlq-gui`, `test-pause-gui`, `test:i18n`, `test:ru`, `test:en`, `test:zh`, `test:tr` |
| Docs, release, CI | README/docs, ROADMAP/CHANGELOG, workflows, packaging, npm provenance | `docs/*`, `ROADMAP*.md`, `CHANGELOG.md`, `.github/workflows/*`, `package.json` | `test-docs`, `test-workflows`, `npm pack --dry-run`, `test-package-exports`, release runbook |
| QA / chaos / flake triage | nightly chaos, crash/kill-9, flaky-test ownership, live plugin probes | `test-chaos-dag.mjs`, `test-crash-recovery.mjs`, `scripts/run-tests.mjs` | `npm run test:parallel` twice, `npm run test:chaos` |

## Recorded bottlenecks

1. **Release authority and credentials.** npm trusted publishing (OIDC +
   provenance), tagging and the release workflow are owned by one person.
   _Mitigation:_ `docs/RELEASE-RUNBOOK.md`, release shadowing, co-maintainer
   with tag rights.
2. **Durable layer is the fragile core.** `AGENTS.md` calls leases,
   idempotency, recovery and DLQ "the most fragile place"; changes require the
   whole `test-run-*` family plus nightly chaos. _Mitigation:_ a named backup
   owner and a written change checklist per durable module.
3. **Manual surface counters.** The 34-tool / 63-RPC numbers and
   `SCHEMA_VERSION` are repeated in README, ARCHITECTURE, FEATURES,
   ROADMAP-STRATEGY and checked by `test-docs.mjs`; drift is easy when one file
   is updated without the others. _Mitigation:_ ST-56.3 surface-contract guard
   and a single source of truth generated from code.
4. **Four-locale parity.** ru/en/zh/tr must stay symmetric; the GUI still has
   Russian-first user strings. _Mitigation:_ i18n owner and mandatory
   `test:i18n` for locale changes.
5. **Platform matrix.** Windows/macOS/Linux scheduler code paths and the CI
   matrix are only exercised together on CI; local development usually covers
   one OS. _Mitigation:_ platform-specific reviewers and `test-posix-e2e`.

## Bus-factor reduction plan

- [ ] Add `.github/CODEOWNERS` mapping the areas above to at least two people.
- [ ] Require two approvals for `src/db/*`, `src/core/ps-wrapper.ts`,
      `src/core/scheduler/*` and `.github/workflows/*`.
- [ ] Recruit and onboard co-maintainers for at least two areas
      (scheduler + docs/release are the best first targets).
- [ ] Shadow one release end-to-end with a second person holding tag rights.
- [ ] Publish a triage rota for issues and nightly chaos failures.
- [ ] Keep per-area "how to verify" checklists next to the role table.
- [ ] Review this document every quarter and after every release.

## Becoming a maintainer

A contributor becomes a co-maintainer for an area after:

1. at least five merged, reviewed changes in that area;
2. one release shadow (build, tag, provenance, rollback);
3. a short written handover of the area's checks and known risks.

Open an issue titled `Maintainer: <area>` to start the handover; the current
maintainer records the outcome here.

## References

- [CONTRIBUTING.md](../CONTRIBUTING.md) — contribution and PR process.
- [AGENTS.md](../AGENTS.md) — repository rules and fragile areas.
- [ROADMAP-STRATEGY.md](../ROADMAP-STRATEGY.md) — risk table and strategy.
- [docs/RELEASE-RUNBOOK.md](RELEASE-RUNBOOK.md) — release procedure.
- [docs/COMPATIBILITY.md](COMPATIBILITY.md) — OpenCode V1/V2 compatibility.
