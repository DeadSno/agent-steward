# Catalog listings

Ready-to-paste texts for MCP catalogs. The copy is deliberately factual: every
claim below is verifiable in `README.md`, `package.json` or the source tree.
Do not add download counts, benchmarks or customer names unless they have a
dated source in the repository.

Last verified: 04.12.2026 (agent-steward 0.0.12).

## Status

| Catalog | Status | Action |
| --- | --- | --- |
| Official MCP Registry | Listed (`v0.0.12`) | Nothing; keep the version current |
| Smithery | Submissions closed: `POST /new` returns 404 | Keep the copy ready |
| mcp.so | Open: <https://mcp.so/submit> | Submit the repository URL |
| PulseMCP | Submissions paused since 2026-09-03; imports from the Official MCP Registry | Nothing; verify the auto-import |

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
servers from the Official MCP Registry, where `agent-steward` `v0.0.12` is
already listed. Do not submit a duplicate; verify that the imported record
points to the GitHub repository and the npm package.

- **Title:** agent-steward — local-first agent orchestration and OpenCode scheduler
- **Short description:** A local-first agent orchestration framework and OpenCode scheduler with cron, DAG pipelines, quality gates and a local web dashboard.
- **Long description:** use the common long description above.
- **Categories:** MCP Servers, Developer Tools
- **Tags:** as in Common fields.
- **Links:** as in Common fields.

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
