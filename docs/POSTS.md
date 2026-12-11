# Launch posts — final texts for 0.1.1

Publication is a separate manual task by the maintainer (ST-72.3): nothing in
this file has been posted from the repository. These texts are final for the
0.1.1 release. Post only after the release sequence has finished: the
maintainer tags `v0.1.1` and publishes, `npm view agent-steward version` and
the Official MCP Registry both report `0.1.1`, and only then re-check the
facts against the current `README.md` and follow each platform's
self-promotion rules. Every measured number below carries its artifact,
`generatedAt`, window and denominator — copy them together or not at all.

## Positioning

One sentence: **agent-steward is a local-first scheduler for coding agents:
cron, one-shot runs, DAG pipelines and objective quality gates, with an MCP
stdio server, a CLI and a local dashboard.**

The pitch to repeat: **local models + objective gates**. Routine and triage work
can run on Ollama or any OpenAI-compatible local model, and a run only counts
when an objective gate accepts it. No SaaS, no telemetry, no accounts.

Proof points that are safe to use:

- 34 agent tools, an MCP stdio server, a CLI and standalone mode.
- cron, one-shot, DAG pipelines, matrix builds and quality gates.
- Triggers: cron, git commits, file changes, MCP events, incoming webhooks.
- SQLite run history and metrics, JSONL logs, Prometheus `/metrics`, OTLP export.
- Local web dashboard with 14-day analytics and CSV/JSON export.
- Measured net economy (`reports/weekly-compounding.json`, generatedAt `2026-12-10T12:47:22.050Z`, ledger window 2026-10-19…2026-12-14, regenerated WAVE-3b/ST-135 on a DB copy): 54 of 459
  recorded gate outcomes carry cost/token usage; the tracker saved
  $2.9562 against $0.6720 of verification spend (120 hits / 336 misses; net economy $2.2842 = $2.9562 - $0.6720, `netEconomyUsd` in the same artifact).
  Task classes were re-derived from tool-policy/profile instead of task names and `capability_map` was replayed from the immutable ledger under migration 17.
- Routing proof, WAVE-3d/ST-135.3 (`reports/wave3d-routing-lift.json`, generatedAt `2026-12-11T04:50:00.820Z`, ledger window 2026-11-21…2026-12-10, 459 `gate_outcomes` from a DB copy, replay-only, no synthetic rows): weekly first-pass with denominators — W47 6/6 (1.0000), W48 76/192 (0.3958), W49 68/189 (0.3598), W50 35/72 (0.4861).
  By typed class: patch 18/18 (1.0000), read_only 13/17 (0.7647), triage 4/18 (0.2222), mission 0/6 (0.0000); the 400 untyped legacy rows are 150/400 (0.3750).
  Routing A/B (explore budget on vs off, `routeStep` replay): the four capability classes (mission/patch/read_only/triage) keep the same route either way; the explore classes diverge — doc goes `explore/no-data` (off) → `local` greedy (on), build goes `explore/no-data` (off) → `cloud` sample (on), and probe/summary likewise go `explore/no-data` → `local` greedy (on).
  Limits, stated plainly: escalation lift is not measurable on this ledger — 0/459 outcomes have `attemptsToPass > 1` (and 0 `execution.escalation.decision` audit rows in the copy).
  All 459 ledger rows predate the ST-135 `capability_map` rebuild, so a before/after first-pass lift is likewise not measurable yet; the proof is the route replay plus the recorded bandit outcomes (greedy→patch 18/18, sample→read_only 13/17, greedy→triage 4/18), whose effect is confounded with task class. Do not turn any of this into a "routing lift %" claim.
- Windows, macOS and Linux; Node.js >=22.22 (CI matrix: 22.22 / 24 / 26); MIT license.

Do not use download counts, star counts, benchmarks or customer quotes unless a
dated source is added to the repository first.

## Show HN

**Title:** Show HN: agent-steward – local-first scheduler for coding agents

**Body:**

I kept wiring cron jobs, shell scripts and CI steps around coding agents, and
every failure looked the same: the process exited 0, so the job was "green"
even when the report was empty or the tests never ran.

agent-steward is my attempt to make that boring part explicit. It schedules
agent runs (cron, one-shot, DAG, matrix), records them in SQLite, and requires a
quality gate before a run counts as successful. It works as an OpenCode plugin,
an MCP stdio server, a CLI or standalone. Triggers can be cron, a git commit, a
file change, an MCP event or an HMAC-signed webhook.

The part I use most is local models: triage and routine jobs run on Ollama, and
the gate decides whether the output is usable. Everything stays on the machine;
there is no telemetry and no SaaS.

Install: `npm i -g agent-steward`

Repo: https://github.com/DeadSno/agent-steward

I would like feedback on two things: whether the gate model is understandable
from the README, and which failure modes you would want recorded by default.

## r/LocalLLaMA

**Title:** I built a local-first scheduler where a quality gate decides if a local model's run counts

**Body:**

Most of my local-model usage is routine work: summarize a diff, draft a report,
classify a failure. The annoying part was not inference, it was orchestration:
did the run actually produce the file, did it time out, and why did the log stop
in the middle?

agent-steward is a scheduler for that loop. It runs agents on cron, one-shot,
DAG or matrix jobs, keeps history in SQLite, and applies an objective quality
gate before marking a run successful. It supports Ollama and any
OpenAI-compatible endpoint. There is a local dashboard, Prometheus metrics and
OTLP export, and no telemetry.

It is MIT licensed and runs on Windows, macOS and Linux:
https://github.com/DeadSno/agent-steward

I am especially interested in how people run small models for triage: do you use
a separate model for classification, or one model for everything? And what do
you check automatically before trusting an agent's output?

## r/ChatGPTCoding

**Title:** I got tired of "exit code 0" meaning success, so I built a scheduler with quality gates for coding agents

**Body:**

A coding agent can exit 0 and still do nothing useful: no file, an empty report,
a skipped test suite. I wanted the scheduler to care about the artifact, not
just the exit code.

agent-steward schedules agent runs (cron, one-shot, DAG, matrix), records them
in SQLite, and applies a quality gate before a run is counted as successful.
Triggers include cron, git commits, file changes, MCP events and signed
webhooks. It works with OpenCode and exposes the same core over MCP, CLI or
standalone mode.

Repo: https://github.com/DeadSno/agent-steward (MIT, no telemetry)

If you already run agents on a schedule, what would you want the gate to check
first: created files, tests, lint, or the model's own summary?

## dev.to

**Title:** Quality gates for coding agents: why exit code 0 is not enough

**Intro:**

A scheduled agent run has three outcomes, not two. It can succeed, it can fail,
or it can exit successfully without doing the work. The third one is the
dangerous case: the dashboard is green, the report is empty, and nobody notices
until the next morning.

This post walks through a small orchestration loop built around that problem:
schedule an agent, record the run, check an objective gate, and only then call
it a success. The examples use agent-steward, an MIT-licensed local-first
scheduler, but the pattern applies to any runner.

**Outline:**

1. The false-success problem, with a concrete empty-report example.
2. What a gate should check: artifacts, tests, lint, exit code and time budget.
3. Recording runs in SQLite and JSONL so failures are explainable.
4. Local models for triage: cheap classification, expensive work only when needed.
5. A minimal cron example and a DAG example.
6. What to log when a run dies before the model answers.

Close with the repository link and an invitation to share gate recipes.

## Habr

**Заголовок:** Планировщик для кодинг-агентов, который не верит коду выхода 0

**Текст:**

Кодинг-агент может завершиться с кодом 0 и не сделать ничего полезного:
файла нет, отчёт пустой, тесты не запускались. В планировщике это выглядит
как зелёный запуск, и ошибку замечают только на следующее утро.

agent-steward — локальный планировщик для таких запусков. Он умеет cron,
одноразовые запуски, DAG-пайплайны и матричные сборки, хранит историю в SQLite
и применяет объективный quality gate до того, как запуск будет признан
успешным. Триггеры: расписание, git-коммит, изменение файла, MCP-событие и
подписанный вебхук. Есть MCP stdio-сервер, CLI, standalone-режим и локальный
дашборд.

Идея простая: локальные модели плюс объективные гейты. Рутинную и
классификационную работу можно отдать Ollama или любому
OpenAI-совместимому эндпоинту, а гейт проверит результат. Без SaaS, без
телеметрии, без аккаунтов. Лицензия MIT, Windows/macOS/Linux, Node.js ≥22.22.

Репозиторий: https://github.com/DeadSno/agent-steward

Интересно, какие проверки вы ставите перед агентом: наличие файлов, тесты,
линт или что-то ещё?

## Telegram

**agent-steward 0.1.1 — локальный планировщик для кодинг-агентов**

Cron, одноразовые запуски, DAG и матрицы. История в SQLite, дашборд,
Prometheus/OTLP. Главное — quality gate: запуск считается успешным только
тогда, когда результат прошёл объективную проверку, а не просто вернул код 0.
Измеренная экономика (`reports/weekly-compounding.json`, generatedAt
2026-12-10T12:47:22.050Z, окно 2026-10-19…2026-12-14): net $2.2842
($2.9562 − $0.6720; 54/459 гейтов с usage; 120 hits / 336 misses).

Локальные модели через Ollama или OpenAI-совместимый API. Без SaaS, без
телеметрии, MIT.

`npm i -g agent-steward`
https://github.com/DeadSno/agent-steward

## Publication rules

- Disclose that you maintain the project.
- Post one platform per day; do not cross-post identical text everywhere.
- Answer technical questions with links to source or docs, not with marketing.
- Never ask for upvotes or coordinate voting.
- If a platform removes the post, record the reason here instead of reposting.

## Pre-post check (maintainer, after the 0.1.1 release lands)

1. `npm view agent-steward version` prints `0.1.1` and the Official MCP
   Registry record shows `0.1.1` as latest; do not post version-specific
   texts before both agree.
2. The cited artifacts exist in the repository at the cited paths:
   `reports/weekly-compounding.json` and `reports/wave3d-routing-lift.json`.
3. Every rate travels with its denominator (`18/18`, `13/17`, `0/459`, …) and
   every money total with its artifact, `generatedAt` and ledger window.
4. No routing-lift percentage and no escalation-lift percentage: on the
   cited ledger both are unmeasurable (0/459 escalations), as stated above.
