# Demo dashboard — recorded run transcript (WAVE-2f, step 4c)

Date: 2026-12-10 · Baseline HEAD: `10e2888` (branch `dev`, version 0.0.13)

> Honest label: this is a **terminal transcript + HTTP probe recording** of a real
> run, not a GIF/video. The demo sequence (install → pipeline → local step → gate →
> escalation → savings) is reproducible locally with the commands below; the
> dashboard is the only GUI surface.

## Command

```bash
node scripts/demo-dashboard.mjs --port 3799
```

The script seeds a **temporary** database (fresh `APPDATA` temp dir: 5 workspaces,
8 task definitions incl. a 3-way matrix `deploy` with clones, a DAG chain
`deploy → smoke-tests`, a file trigger `docs-sync`, and 9 history records with
success/error/partial statuses) and starts the local web dashboard. Real jobs,
history and settings are never touched.

## Recorded output (stdout)

```
[agent-steward] Запуск дашборда: http://localhost:3799
Demo dashboard: http://127.0.0.1:3799
Press Ctrl+C to stop.
```

stderr: empty.

## HTTP probe evidence (same run, before shutdown)

- `GET http://127.0.0.1:3799/` → **200**, 83014 bytes, dashboard HTML
  (`<title>agent-steward by DeadSno …</title>`, ru locale).
- `GET http://127.0.0.1:3799/api/health` → **200**:
  `{"ok":true,"app":"agent-steward","port":3799,"version":"0.0.13",…}`

## Honest limitations of the demo

- Demo actions are intentionally disabled: run/delete/cancel-matrix answer with an
  explicit error («Демо-режим: … Запустите плагин в OpenCode.») instead of faking success.
- `nextRun` fields in the demo view are placeholder strings ("сегодня, 03:00"),
  not computed schedules.
- This transcript proves the dashboard boots and serves seeded demo data; it is
  not a substitute for the live plugin in OpenCode.

Reproduce: `node scripts/demo-dashboard.mjs` (default port 3782), open
<http://localhost:3782>, Ctrl+C to stop.
