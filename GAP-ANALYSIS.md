# GAP-ANALYSIS — факт против скоупа VISION-SCOPE

> Дата среза: 2026-12-10. Baseline HEAD: `897c424` (тег `v0.1.0`, WAVE-2g;
> предки `c2dbc48`, `84daa7b`, `d65957d`, `63e2815` подтверждены `git fetch`
> в WAVE-2f п.0).
> WAVE-3a (2026-12-10): очередь 0.1.1 заморожена по таблице скоупа (VISION-SCOPE §8); probe-контракты адаптера #2 и Automations overlay — см. WAVE-3a-report.md.
> Скоуп: [VISION-SCOPE.md](./VISION-SCOPE.md). Тактика и очередь: [ROADMAP.md](./ROADMAP.md).
> North Star: [docs/CONCEPT.md](./docs/CONCEPT.md) §13–14.

Легенда: **есть** — работает и покрыто тестами/CI; **частично** — механизм есть, но
скоуп VISION-SCOPE закрыт не полностью; **нет** — отсутствует или не опубликовано.

| Область (VISION-SCOPE §3) | Факт | Источник / дата | Следствие |
|---------------------------|------|-----------------|-----------|
| OS scheduler (schtasks/cron/launchd/at) | есть | ROADMAP R5 закрыты в WAVE-2e; CI 3 ОС run 48496084118, 2026-12-10 | — |
| Durable DAG: leases, DLQ, recovery, step-idempotency | есть | `src/db/*`, `SCHEMA_VERSION=17`; ночные chaos-прогоны | — |
| Quality Gates + approvals (audit, ADR PL-103) | есть | ST-120.3 закрыт в WAVE-2e (E2E approval) | — |
| Харнесс `opencode` (основной путь) | есть | `src/invokers/agent-invoker.ts` | — |
| Adapter #1 Claude Code (ST-131.1) | есть | ST-131.1–131.3 закрыты в WAVE-2f: `ClaudeCodeInvoker` (`src/invokers/agent-invoker.ts`); живой смоук локального endpoint PASS (usage 13813/263, $0.060512); cloud-mode — контракт-тесты на записанном fixture (`test/integration/test-invokers.mjs`) | Живой облачный смоук — очередь 0.1.1 (ROADMAP §3.7) |
| Остальные адаптеры (ST-122.4/ST-122.5) | Codex (adapter #2) | живые смоуки WAVE-2f/3b, контракт ST-133.1 | Codex реализован (ST-133.2/3, локальный --oss смоук PASS); Goose — резерв по контракту; Gemini отклонён для #2 (cloud-only) |
| Поле `harness` в схеме задачи и transfer | есть | `src/tools/schemas.ts`, `src/task-transfer.ts` (WAVE-2e и раньше) | — |
| Поле `harness` в CLI и RPC | есть | `src/cli.ts`, `src/rpc.ts` — поле `harness` проброшено сквозняком (ST-131.2, WAVE-2f; значение `claude-code`) | — |
| Timeout/kill в `AgentInvoker.invoke` | есть | ST-131.3 (WAVE-2f): SIGTERM→SIGKILL, exit 124; живой смоук — срабатывание за 517 мс | — |
| Feed `capability_map` из OS-прогонов (ST-132.1) | есть | ST-132.1 (WAVE-2f) + ST-135 (WAVE-3b): `recordGateVerdict` идемпотентен по `outcome_key` (+ флаг `ledgerAlreadyWritten`); `taskType` выводится из tool-policy/профиля (ST-135), capability_map пересобран replay-ем из иммутабельного ledger (миграция 17) | — |
| Weekly JSON: `verificationCost` и cache-hits | есть | `verificationCostUsd` проносится в weekly-выдачу; `reports/weekly-compounding.json` перерассчитан WAVE-3b/ST-135 после миграции 17 (2026-12-10: saved $2.9562, verification $0.6720, net $2.2842, hits 120/misses 336; источники history 23/runs 622/gateOutcomes 459/withUsage 54). WAVE-3g pt3: свежий рэген на копии БД после живой stall→cloud миссии — `reports/wave3g-weekly-compounding.json` (generatedAt 2026-12-11T11:48:15.856Z: saved $2.9562, verification $0.6740, net $2.2822, hits 120/misses 337, gateOutcomes 462/withUsage 54); канонический артефакт не тронут до пост-приёмки (промоут цитат — агент #2) | — |
| Per-model таблица 53 гейтов как артефакт в репо | есть | `reports/st95-per-model-53-gates.json` (53 гейта, 35 pass, 295263 токенов, модель Qwen3-4B-GGUF:Q4_K_M; WAVE-2f п.4b) | — |
| Демо связано из README | есть | `reports/demo-dashboard-transcript.md` (WAVE-2f п.4c, связан из README); `scripts/demo-dashboard.mjs` (`npm run demo`) | GIF/видео — ST-72.2 §3.5 |
| Разовая чистка исторических зависших `running` | есть | `scripts/cleanup-stuck-running.mjs` (dry-run по умолчанию, порог 24 ч); живая БД: финализировано 136 runs + 158 steps (WAVE-2f п.4d); повторный dry-run 2026-12-10: staleRuns=0, staleSteps=0 | — |
| Локали ru/en/zh/tr | есть | `locales/`; `npm run test:i18n` в CI | — |
| Документы VISION-SCOPE / GAP-ANALYSIS | нет → есть | Отсутствовали в репозитории до WAVE-2f п.0 (проверено 10.12.2026) | Исправлено этим коммитом |
| Automations-overlay (vision-пакеты поверх ядра) | нет | В коде отсутствует; зафиксировано как очередь 0.1.1 | ROADMAP §3.7 |
| Релиз 0.1.0: тег, CI publish, Registry, листинги, посты | есть (публикация) / ручная подача pending | Тег `v0.1.0` → `897c424` (первая попытка `0b014a6` / run 48511876126 упала на `build:gui`; тег пересоздан по решению мейнтейнера — ничего не было опубликовано); Release run 48513408790 success: verify ubuntu/windows, Publish to npm (OIDC+provenance), Publish to MCP Registry. npm `latest`=0.1.0 с 2026-12-10T09:39:38Z (tarball 3368493 байт, sha1 `016f4b3e…f037fc` совпал); MCP Registry `isLatest` 0.1.0 с 09:39:48Z; GitHub Release опубликован. Смоук из npm: install + MCP handshake (35 tools) + dashboard serve 200 — PASS на Node 26.4.0 и 22.22.0 (2026-12-10). Тексты листингов/постов обновлены ([docs/LISTINGS.md](./docs/LISTINGS.md), [docs/POSTS.md](./docs/POSTS.md)), сабмиты и посты — вручную мейнтейнером | Листинги/посты: подача вручную; очередь 0.1.1 — ROADMAP §3.7 |
