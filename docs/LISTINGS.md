# Catalog listings

Ready-to-paste texts for MCP catalogs. The copy is deliberately factual: every
claim below is verifiable in `README.md`, `package.json` or the source tree.
Do not add download counts, benchmarks or customer names unless they have a
dated source in the repository.

Last verified: 10.12.2026 (agent-steward 0.1.0, branch `dev`, tag `v0.1.0`). No submission was
sent from the repository: every application below is prepared for the maintainer
to submit manually.

## Status

| Catalog | Status | Action |
| --- | --- | --- |
| Official MCP Registry | Listed (`v0.1.0`, `isLatest` since 2026-12-10) | Nothing; keep the version current |
| Smithery | Submissions closed: `POST /new` returns 404 | Keep the copy ready |
| mcp.so | Open: <https://mcp.so/submit> | Submit the repository URL |
| PulseMCP | Submissions paused since 2026-09-03; imports from the Official MCP Registry | Nothing; verify the auto-import |
| Glama | Open: <https://glama.ai/mcp/servers> → **Add MCP Server**; source repos may already be indexed | Claim/submit, then check quality and security grades |
| awesome-mcp-servers | PR-only: <https://github.com/punkpeye/awesome-mcp-servers> | Prepare the PR; Glama entry with quality A + security A is a merge condition |
| openorchestrators.org | PR-only: <https://github.com/Agent-Analytics/awesome-multi-agent-orchestrators> (site <https://openorchestrators.org>) | Prepare the README entry PR |
| awesome-agent-orchestrators | PR-only: <https://github.com/andyrewlee/awesome-agent-orchestrators> | Prepare one-entry PR |

## Common fields

- **Name:** agent-steward
- **Tagline (≤80 characters):** Local-first agent orchestration and OpenCode scheduler
- **Short description (≤160 characters):** A local-first agent orchestration framework and OpenCode scheduler with cron, DAG pipelines, quality gates and a local web dashboard.
- **Categories:** MCP Servers, Developer Tools
- **Tags:** agent-steward, DeadSno/agent-steward, local-first, OpenCode, scheduler, cron, DAG, quality gates, MIT, local models, MCP
- **License:** MIT
- **Install:** `npm i -g agent-steward`
- **Links:**
  - GitHub: <https://github.com/DeadSno/agent-steward>
  - npm: <https://www.npmjs.com/package/agent-steward>
  - Official MCP Registry: <https://registry.modelcontextprotocol.io/v0.1/servers?search=agent-steward>

### Long description (600–1200 characters)

agent-steward is a local-first agent orchestration framework and OpenCode
scheduler. It ships an MCP stdio server, a CLI and standalone mode, and supports
cron, one-shot runs, DAG pipelines, matrix builds and quality gates. File, git
and MCP-event triggers start a run from something that changed. SQLite keeps run
history, metrics can be exported to Prometheus or OTLP, and a local web
dashboard shows what ran.

The idea is local models plus objective quality gates: use Ollama or any
OpenAI-compatible local model for triage and routine jobs, and let an objective
gate check every run before it counts. The project is MIT licensed, local-first,
with no telemetry and no SaaS.

## Smithery

Status: submissions are unavailable (`POST /new` returns 404; the catalog is
read-only). Keep this copy ready for when submissions reopen.

- **Title:** agent-steward — local-first agent orchestration and OpenCode scheduler
- **Short description:** A local-first agent orchestration framework and OpenCode scheduler with cron, DAG pipelines, quality gates and a local web dashboard.
- **Long description:** use the common long description above.
- **Categories:** MCP Servers, Developer Tools
- **Tags:** as in Common fields.
- **Links:** as in Common fields.

## mcp.so

Status: submit the repository URL at <https://mcp.so/submit> (free review, or
$39 for instant review). Submission is a manual action; no request has been
sent from this repository.

- **Title:** agent-steward — local-first agent orchestration and OpenCode scheduler
- **Short description:** Cron, one-shot runs, DAG pipelines, matrix builds and quality gates for local agents, with an MCP stdio server and a local web dashboard.
- **Long description:** use the common long description above.
- **Categories:** MCP Servers, Developer Tools
- **Tags:** as in Common fields.
- **Links:** as in Common fields.

## PulseMCP

Status: submissions and edits are paused since 2026-09-03. PulseMCP imports
servers from the Official MCP Registry, where `agent-steward` `v0.1.0` is
already listed. Do not submit a duplicate; verify that the imported record
points to the GitHub repository and the npm package.

- **Title:** agent-steward — local-first agent orchestration and OpenCode scheduler
- **Short description:** A local-first agent orchestration framework and OpenCode scheduler with cron, DAG pipelines, quality gates and a local web dashboard.
- **Long description:** use the common long description above.
- **Categories:** MCP Servers, Developer Tools
- **Tags:** as in Common fields.
- **Links:** as in Common fields.

## Glama

Status: open. Use **Add MCP Server** at <https://glama.ai/mcp/servers>, or wait
for automatic indexing from the public GitHub repository and claim the record.
The `awesome-mcp-servers` maintainers require the Glama entry to be claimed with
quality **A** and security **A** before they merge a PR. If ownership is claimed
by an organization, add `glama.json` in the repository root:
`{"$schema":"https://glama.ai/mcp/schemas/server.json","maintainers":["DeadSno"]}`.
No file or request has been added from this repository.

- **Title:** agent-steward — local-first agent orchestration and OpenCode scheduler
- **Repository URL:** <https://github.com/DeadSno/agent-steward>
- **Description:** A local-first agent orchestration framework and OpenCode scheduler with cron, one-shot runs, DAG pipelines, matrix builds and objective quality gates. Ships an MCP stdio server, a CLI and a local web dashboard. MIT licensed.
- **Categories:** MCP Servers, Developer Tools
- **Tags / license:** as in Common fields.
- **Install:** `npm i -g agent-steward`
- **Links:** as in Common fields.

## awesome-mcp-servers

Status: PR-only at <https://github.com/punkpeye/awesome-mcp-servers>. Submit one
README bullet in the developer-tools section. The PR must reference the claimed
Glama record with quality A and security A; maintainer review can otherwise
close the PR. Nothing has been submitted.

Ready-to-paste entry:

```markdown
- [agent-steward](https://github.com/DeadSno/agent-steward) — local-first agent orchestration and OpenCode scheduler: cron, one-shot runs, DAG pipelines, matrix builds and objective quality gates; MCP stdio server, CLI and local web dashboard. TypeScript, MIT, `npm i -g agent-steward`. [npm](https://www.npmjs.com/package/agent-steward)
```

## openorchestrators.org

Status: PR-only at
<https://github.com/Agent-Analytics/awesome-multi-agent-orchestrators>
(directory: <https://openorchestrators.org>). The contribution guide asks for
one bullet in the appropriate README category, both the official website and
the GitHub repository, a factual description of the orchestration angle and the
license; starring the directory is a prerequisite. Maintainers update
`src/data/orchestrators.ts` themselves. Nothing has been submitted.

Ready-to-paste entry:

```markdown
- [agent-steward](https://github.com/DeadSno/agent-steward) — local-first agent orchestration and OpenCode scheduler (MIT, TypeScript): cron, one-shot and MCP-event triggers, DAG pipelines, matrix builds, git worktrees and objective quality gates; MCP stdio server, CLI and local web dashboard. Install: `npm i -g agent-steward`.
```

## awesome-agent-orchestrators

Status: PR-only at
<https://github.com/andyrewlee/awesome-agent-orchestrators>. Submit one entry
per PR, placed in the relevant section. Keep the description factual and use
the common short description; no submission has been sent.

Ready-to-paste entry:

```markdown
- [agent-steward](https://github.com/DeadSno/agent-steward) — local-first agent orchestration framework and OpenCode scheduler with cron, DAG pipelines, quality gates and a local web dashboard. MIT, TypeScript, npm: `npm i -g agent-steward`.
```

## Submission checklist

1. Confirm the release: `npm view agent-steward version` and the Official MCP
   Registry record both report the same version.
2. Copy the title, short description and long description from this page
   without edits, so catalogs stay consistent.
3. Submit the repository URL, not a fork or a mirror.
4. After review, open the public record and check the repository, npm package,
   license and install command.
5. Record the public URL and the review date in this file; only then mark the
   catalog as listed.

## What not to claim

- No download counts, star counts or user numbers without a dated source.
- No "production-ready", "battle-tested" or security certifications.
- No support for platforms or model providers that are not in `README.md`.
- No implication that the project publishes to a catalog automatically.
