# Catalog listings

Ready-to-paste texts for MCP catalogs. The copy is deliberately factual: every
claim below is verifiable in `README.md`, `package.json` or the source tree.
Do not add download counts, benchmarks or customer names unless they have a
dated source in the repository.

Re-verified: 11.12.2026 (PROMO-0.1.1: citations synced to the WAVE-3g
artifacts; catalog thresholds rechecked against the live GitHub API on
2026-12-11 — 5 stars, see the catalog sections below). These texts are final for the **0.1.5** release.
The repository reports `0.1.4` (published 2026-12-15 by tag `v0.1.4`) until the maintainer bumps, tags `v0.1.5`
and publishes; submit nothing below until both `npm view agent-steward version`
and the Official MCP Registry report `0.1.5`. No submission was sent from the
repository: every application below is prepared for the maintainer to submit
manually, in the order given in the submission checklist.

## Status

| Catalog | Status | Action |
| --- | --- | --- |
| Official MCP Registry | Listed (`v0.1.4` is latest since 2026-12-15; `0.1.5` replaces it at publish) | Nothing manual; keep the version current |
| Smithery | Submissions closed: `POST /new` returns 404 | Keep the copy ready |
| mcp.so | Open: <https://mcp.so/submit> | Submit the repository URL after the 0.1.5 publish check |
| PulseMCP | Submissions paused since 2026-09-03; imports from the Official MCP Registry | Nothing; verify the auto-import after 0.1.5 lands |
| Glama | Open: <https://glama.ai/mcp/servers> → **Add MCP Server**; `glama.json` is already in the repository root | Claim/submit, then check quality and security grades |
| awesome-mcp-servers | PR-only: <https://github.com/punkpeye/awesome-mcp-servers> | PR package below; prerequisite: claimed Glama listing + Glama backlink in our README |
| openorchestrators.org | PR-only: <https://github.com/Agent-Analytics/awesome-multi-agent-orchestrators> (site <https://openorchestrators.org>) | PR package below, but not submittable yet: needs ≥10 stars and a custom-domain website (see its section) |
| awesome-agent-orchestrators | PR-only: <https://github.com/andyrewlee/awesome-agent-orchestrators> | PR package below; at the 5-star minimum (live API recheck 2026-12-11: 5 stars; recheck at submit time) |

## Common fields

- **Name:** agent-steward
- **Tagline (≤80 characters):** Local-first agent orchestration and Hybrid Gate Router
- **Short description (≤160 characters):** Local-first agent orchestration and Hybrid Gate Router with local models, objective quality gates, spend caps, cron, DAG pipelines and a local web dashboard.
- **Categories:** MCP Servers, Developer Tools
- **Tags:** agent-steward, DeadSno/agent-steward, local-first, Hybrid Gate Router, local models, objective quality gates, spend caps, OpenCode, scheduler, cron, DAG, MCP, MIT
- **License:** MIT
- **Version:** `0.1.5` (target of these texts; submit only once npm and the Official MCP Registry both report it — until then they report `0.1.4`)
- **Install:** `npm i -g agent-steward`
- **Links:**
  - GitHub: <https://github.com/DeadSno/agent-steward>
  - npm: <https://www.npmjs.com/package/agent-steward>
  - Official MCP Registry: <https://registry.modelcontextprotocol.io/v0.1/servers?search=agent-steward>

### Long description (600–1200 characters)

agent-steward is a local-first agent orchestration framework and Hybrid Gate
Router. It ships an MCP stdio server, a CLI and standalone mode, and supports
cron, one-shot runs, DAG pipelines, matrix builds and objective quality gates.
File, git and MCP-event triggers start a run from something that changed. SQLite
keeps run history, metrics can be exported to Prometheus or OTLP, and a local
web dashboard shows what ran.

The product bet is the Hybrid Gate Router: a Capability Map and an objective
gate decide when to stay on a local model and when to escalate to a paid model,
with spend caps and an 80/100% spend alert. Use Ollama or any OpenAI-compatible
local model for triage and routine jobs, and let a hard gate check every run before
it counts; a decision trace is written even when enforcement is off until a
shadow-win on distinct tasks. The project is MIT licensed, local-first, with no
telemetry and no SaaS.

### Measured proof (optional add-on — cite whole or not at all)

Catalogs ask for a fixed-length description; do not paste numbers into the
fields above. If a catalog or PR body has room for evidence, add exactly this
block, denominators included:

- Net economy (`reports/wave3g-weekly-compounding.json`, generatedAt
  `2026-12-11T11:48:15.856Z`, ledger window 2026-10-19…2026-12-14):
  net $2.2822 = saved $2.9562 − verification $0.6740 (120 hits / 337 misses;
  54 of 462 gate outcomes carry usage).
- Routing proof, WAVE-3g pt3/ST-135.3 (`reports/wave3g-routing-lift.json`,
  generatedAt `2026-12-11T11:48:08.300Z`, window
  2026-11-21T04:34:25.170Z…2026-12-11T11:48:01.160Z,
  462 gate outcomes): weekly first-pass W47 6/6 (1.0000), W48 76/192 (0.3958),
  W49 68/189 (0.3598), W50 37/75 (0.4933); by typed class patch 18/18 (1.0000),
  read_only 13/17 (0.7647), triage 4/18 (0.2222), mission 2/9 (0.2222).
  Escalation lift is **not** claimed: escalation 1/462 by audit decision
  (`attemptsToPass > 1` 0/462), and only 7 rows postdate the capability-map
  rebuild, so no lift percentage exists on this data until lift is remeasured
  on funded cloud. No mission-reliability claim beyond the recorded mission
  denominator above.
- Live mission, WAVE-3g pt2 (`reports/wave3g-stall-cloud-mission.json`, run
  `e3ef6b2a-fe15-4869-bb75-b38b6e775b1e`): a stall→cloud mission on the local 9B
  completed on the cloud step behind a hard gate (passed `node check.mjs` on
  the cloud result). The gate catches cloud bugs: attempts 1–6 in
  `reports/waves/WAVE-3g-report.md` include a mission-path stdin hang found at
  the cloud step (attempt 1) and buggy cloud code rejected by the hard gate
  (attempt 6); attempt 7 then passed with an explicit self-check. The funded
  adapter #1 `pong` is a manual maintainer tail (DeepSeek top-up), not a
  shipped fact.

- Hybrid kill-gate (`reports/hybrid-pareto-0.2.json`, generatedAt
  `2026-12-20T14:37:27.062Z`, 8 tasks × 3 repeats = 24 task-runs per arm):
  always-cloud accepted 24/24 at $0.017473 average full cost; the router
  accepted 24/24 with 18/24 first-pass at $0.006533 average full cost — 62.6%
  pooled full-cost saving (46.6–76.5% per repeat) and $0.576136 total cloud
  spend across the three experiments. This passed the kill-gate on **repeats of
  one corpus**, not a promise for arbitrary tasks: gate-pass is not semantic
  correctness (all local failures were 600 s infra timeouts), and router
  enforcement remains off until a shadow-win on distinct tasks (HYB-1.6).

## Smithery

Status: submissions are unavailable (`POST /new` returns 404; the catalog is
read-only). Keep this copy ready for when submissions reopen.

- **Title:** agent-steward — local-first agent orchestration and Hybrid Gate Router
- **Short description:** A local-first agent orchestration framework and Hybrid Gate Router with local models, objective quality gates, spend caps, cron, DAG pipelines and a local web dashboard.
- **Long description:** use the common long description above.
- **Categories:** MCP Servers, Developer Tools
- **Tags:** as in Common fields.
- **Links:** as in Common fields.

## mcp.so

Status: submit the repository URL at <https://mcp.so/submit> (free review, or
$39 for instant review). Submission is a manual action; no request has been
sent from this repository.

- **Title:** agent-steward — local-first agent orchestration and Hybrid Gate Router
- **Short description:** Hybrid Gate Router with local models, objective quality gates and spend caps, plus cron, DAG pipelines and matrix builds; MCP stdio server and local dashboard.
- **Long description:** use the common long description above.
- **Categories:** MCP Servers, Developer Tools
- **Tags:** as in Common fields.
- **Links:** as in Common fields.

## PulseMCP

Status: submissions and edits are paused since 2026-09-03. PulseMCP imports
servers from the Official MCP Registry, where `agent-steward` is listed
(`v0.1.4` currently; `0.1.5` after the maintainer publishes it). Do not submit
a duplicate; verify that the imported record points to the GitHub repository
and the npm package.

- **Title:** agent-steward — local-first agent orchestration and Hybrid Gate Router
- **Short description:** A local-first agent orchestration framework and Hybrid Gate Router with local models, objective quality gates, spend caps, cron, DAG pipelines and a local web dashboard.
- **Long description:** use the common long description above.
- **Categories:** MCP Servers, Developer Tools
- **Tags:** as in Common fields.
- **Links:** as in Common fields.

## Glama

Status: open. Use **Add MCP Server** at <https://glama.ai/mcp/servers>, or wait
for automatic indexing from the public GitHub repository and claim the record.
`glama.json` already sits in the repository root with maintainers `["DeadSno"]`
(`{"$schema":"https://glama.ai/mcp/schemas/server.json","maintainers":["DeadSno"]}`);
Glama indexes the default branch, so the maintainer must confirm the file is on
`main` before claiming. No claim or submission has been sent from this
repository. After the record is public, note its quality/security grades here
and in the WAVE-3f follow-up: the `awesome-mcp-servers` PR (below) additionally
requires a backlink to the Glama listing from our own README or website.

- **Title:** agent-steward — local-first agent orchestration and Hybrid Gate Router
- **Repository URL:** <https://github.com/DeadSno/agent-steward>
- **Description:** A local-first agent orchestration framework and Hybrid Gate Router with local models, objective quality gates, spend caps, cron, one-shot runs, DAG pipelines and matrix builds. Ships an MCP stdio server, a CLI and a local web dashboard. MIT licensed.
- **Categories:** MCP Servers, Developer Tools
- **Tags / license:** as in Common fields.
- **Install:** `npm i -g agent-steward`
- **Links:** as in Common fields.

## awesome-mcp-servers

Status: PR-only at <https://github.com/punkpeye/awesome-mcp-servers>. Rules
re-checked 2026-12-11 against its `CONTRIBUTING.md`. Nothing has been submitted.

PR package (maintainer runs this, in order):

1. **Prerequisites first:** claim the Glama record (above), then add the
   required backlink to that Glama listing from our own `README.md` (a Glama
   section/badge) — the catalog checks backlinks before merging and asks for
   the backlink to be noted in the PR description. Do not open the PR before
   both exist.
2. Fork the repository; branch: `add-agent-steward`
   (`git checkout -b add-agent-steward`).
3. Edit `README.md`: one server per line, alphabetical order inside the
   chosen category, existing format. Commit: `Add agent-steward`.
4. PR title: `Add agent-steward`.
5. PR body:

   ```markdown
   Adds agent-steward (MIT, TypeScript): local-first agent orchestration and
   Hybrid Gate Router — local models, objective quality gates, spend caps,
   cron, one-shot runs, DAG pipelines and matrix builds; MCP stdio server, CLI
   and local web dashboard.
   Glama listing: <recorded Glama URL after claiming>.
   Backlink: Glama section in https://github.com/DeadSno/agent-steward#readme
   (added before this PR).
   npm: https://www.npmjs.com/package/agent-steward — `npm i -g agent-steward`
   ```

Ready-to-paste entry (adjust only the alphabetical position):

```markdown
- [agent-steward](https://github.com/DeadSno/agent-steward) — local-first agent orchestration and Hybrid Gate Router: local models, objective quality gates, spend caps, cron, one-shot runs, DAG pipelines and matrix builds; MCP stdio server, CLI and local web dashboard. TypeScript, MIT, `npm i -g agent-steward`. [npm](https://www.npmjs.com/package/agent-steward)
```

## openorchestrators.org

Status: PR-only at
<https://github.com/Agent-Analytics/awesome-multi-agent-orchestrators>
(directory: <https://openorchestrators.org>). Rules re-checked 2026-12-11
against its `CONTRIBUTING.md`. **Not submittable yet** — two eligibility
requirements fail today, and the entry text below is ready for when both pass:

- **At least 10 GitHub stars** on the public repository. Live API recheck
  2026-12-11 (PROMO-0.1.1: `GET api.github.com/repos/DeadSno/agent-steward`
  and `gh repo view`): **5 stars**. Recheck at submit time; do not submit below 10.
- **A dedicated project website on its own/custom domain.** A `github.io`
  site explicitly does not qualify, and the site must serve project content,
  not redirect to the repository. Today the docs live at
  `deadsno.github.io/agent-steward` (no custom domain yet — that is the
  manual DNS tail in `.github/SITE-OPS.md`). Submit only after a custom
  domain serves the documentation site.

PR package (maintainer runs this once both prerequisites pass):

1. Star <https://github.com/Agent-Analytics/awesome-multi-agent-orchestrators>
   (required before submitting).
2. Fork the repository; branch: `add-agent-steward`.
3. Edit only its `README.md` (maintainers update `src/data/orchestrators.ts`
   themselves): one bullet in the appropriate category, with both the
   custom-domain website and the GitHub repository, a factual orchestration
   angle and the license. Commit: `Add agent-steward`.
4. PR title: `Add agent-steward`.
5. PR body: explain why the project belongs (job/DAG orchestration of coding
   agents with objective quality gates) and link the public sources used to
   verify the entry — the repository, the custom-domain website and the npm
   package. No unverifiable claims.

Ready-to-paste entry (once the custom domain is live, use it as the website link):

```markdown
- [agent-steward](https://github.com/DeadSno/agent-steward) — local-first agent orchestration and Hybrid Gate Router (MIT, TypeScript): local models, objective quality gates and spend caps; cron, one-shot and MCP-event triggers, DAG pipelines, matrix builds and git worktrees; MCP stdio server, CLI and local web dashboard. Website: <custom-domain docs URL>. Install: `npm i -g agent-steward`.
```

## awesome-agent-orchestrators

Status: PR-only at
<https://github.com/andyrewlee/awesome-agent-orchestrators>. Rules re-checked
2026-12-11 against its `CONTRIBUTING.md`: open-source with a pointable
repository, **at least 5 GitHub stars** (live API recheck 2026-12-11
PROMO-0.1.1: `GET api.github.com/repos/DeadSno/agent-steward` — exactly 5,
at the minimum; recheck at submit time), signs of life, one entry per PR, alphabetical
(case-insensitive) inside the section, entry starts capitalized, ends with a
period, says what it does and which agents it supports; the list is linted
with awesome-lint and must pass. No submission has been sent.

PR package (maintainer runs this):

1. Fork the repository; branch: `add-agent-steward`.
2. Edit `README.md` in the **Autonomous Task Runners** section (unattended
   agents driven by a schedule — the cron-scheduler fit) at the alphabetical
   position of `agent-steward`. Commit: `Add agent-steward to Autonomous Task Runners`.
3. PR title: `Add agent-steward to Autonomous Task Runners`.
4. PR body: exactly one line — the entry line below.

Ready-to-paste entry (repository style: dash, linked name, dash, capitalized sentence):

```markdown
- [agent-steward](https://github.com/DeadSno/agent-steward) - Local-first scheduler for coding agents with cron, one-shot runs, DAG pipelines and objective quality gates, over OpenCode with an MCP stdio server, CLI and local dashboard. MIT.
```

## Submission checklist

1. Confirm the 0.1.5 release: `npm view agent-steward version` and the Official
   MCP Registry record both report `0.1.5`. Nothing below goes out before this.
2. Copy the title, short description and long description from this page
   without edits, so catalogs stay consistent.
3. Submit the repository URL, not a fork or a mirror.
4. Glama first, then the Glama backlink in our README, then the
   `awesome-mcp-servers` PR. `openorchestrators.org` only after the ≥10-star
   and custom-domain prerequisites pass (see its section). Stop at the first
   failing prerequisite instead of submitting anyway.
5. After review, open the public record and check the repository, npm package,
   license and install command.
6. Record the public URL and the review date in this file; only then mark the
   catalog as listed.

## What not to claim

- No download counts, star counts or user numbers without a dated source.
- No "production-ready", "battle-tested" or security certifications.
- No support for platforms or model providers that are not in `README.md`.
- No implication that the project publishes to a catalog automatically.
- No rate without its denominator, no money total without artifact,
  `generatedAt` and window (see Measured proof above).
- No routing-lift or escalation-lift percentage until lift is remeasured on
  funded cloud: on the cited ledger escalation is 1/462 by audit decision
  (`attemptsToPass > 1` 0/462), so no lift is measurable there.
- No mission-reliability claim beyond the recorded mission denominator
  (mission 2/9 in the wave3g routing artifact); one live end-to-end pass is
  not a reliability rate. The funded adapter #1 `pong` is a manual
  maintainer tail (DeepSeek top-up), not a shipped fact.
