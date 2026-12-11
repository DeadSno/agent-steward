# Glama submission package

This page is the checklist for listing agent-steward in the Glama MCP catalog.
Glama requires a signed-in account and a captcha, so the submission itself is a
manual step. Nothing here publishes anything by itself.

Last verified: 04.12.2026.

## Current state

- Public search on 04.12.2026 does not show an `agent-steward` record.
- `glama.json` exists on the `dev` branch but not on `main`.
- Glama indexes the default branch (`main`), so the file is not visible to the
  indexer yet.
- `Add Server` requires a Glama account and a captcha. There are no credentials
  in the repository, and the submission has not been sent.

## Server metadata

Use these values so the Glama record matches the other catalogs.

- **Name:** agent-steward
- **Repository:** <https://github.com/DeadSno/agent-steward>
- **npm package:** <https://www.npmjs.com/package/agent-steward>
- **License:** MIT
- **Transport:** stdio
- **Command:** `npx -y agent-steward mcp`
- **Install:** `npm i -g agent-steward`
- **Runtime:** Node.js 22.22+
- **Categories:** MCP Servers, Developer Tools
- **Short description:** A local-first agent orchestration framework and OpenCode scheduler with cron, DAG pipelines, quality gates and a local web dashboard.
- **Long description:** the common long description in [LISTINGS.md](LISTINGS.md).

Client configuration:

```json
{
  "mcpServers": {
    "agent-steward": {
      "command": "npx",
      "args": ["-y", "agent-steward", "mcp"]
    }
  }
}
```

The server exposes 34 agent tools plus the `batch_call` transport helper, a
scheduling best-practices resource and a prompt. OpenCode is not required.

## `glama.json`

Glama reads a small metadata file from the repository root. The file already
exists on `dev`:

```json
{
  "$schema": "https://glama.ai/mcp/schemas/server.json",
  "maintainers": ["DeadSno"]
}
```

Before submitting, make sure the same file is present on the default branch.
Without it Glama cannot attribute the server to a maintainer.

## Manual submission

1. Sign in to <https://glama.ai> with the `DeadSno` GitHub account.
2. Open `Add Server`.
3. Paste the repository URL and let Glama read `glama.json`.
4. Fill in the name, short description and categories from this page.
5. Use the stdio command `npx -y agent-steward mcp` if the form asks how to
   start the server. No Docker image is required.
6. Complete the captcha and submit.
7. Wait for the review/build to finish. If Glama reports a build error, check
   that the latest npm release starts with `npx -y agent-steward mcp` and that
   the Node.js version is 22.22 or newer.
8. Verify the public record:
   - search for `agent-steward` returns the server;
   - the repository and npm links point to `DeadSno/agent-steward`;
   - the license is MIT;
   - the install command is correct;
   - the tool count is 34.
9. Add the badge to `README.md` only after the record is public.

## Verification commands

Run these before and after submission:

```bash
npm view agent-steward version
npx -y agent-steward --version
npx -y agent-steward mcp --help
```

The Official MCP Registry record should report the same version:

<https://registry.modelcontextprotocol.io/v0.1/servers?search=agent-steward>

## Blockers

- The submission needs a human with access to the `DeadSno` GitHub account.
- The default branch must contain `glama.json`. If it is still missing on
  `main`, merge it there first; otherwise the maintainer field will be empty.
- Glama may rebuild the server from the repository. Keep the npm release and
  the default branch in sync.

## Follow-up

After the Glama record is public, ST-71.3 can open one pull request to
`punkpeye/awesome-mcp-servers`. Do not open that PR before the Glama link works:
the PR template asks for a working catalog entry.
