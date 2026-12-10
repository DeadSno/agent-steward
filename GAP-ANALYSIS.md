# GAP-ANALYSIS — факт против скоупа VISION-SCOPE

> Дата среза: 2026-12-10. Baseline HEAD: `63e2815` (remote `dev`; предки
> `c2dbc48`, `84daa7b`, `d65957d`, `63e2815` подтверждены `git fetch` в WAVE-2f п.0).
> Скоуп: [VISION-SCOPE.md](./VISION-SCOPE.md). Тактика и очередь: [ROADMAP.md](./ROADMAP.md).
> North Star: [docs/CONCEPT.md](./docs/CONCEPT.md) §13–14.

Легенда: **есть** — работает и покрыто тестами/CI; **частично** — механизм есть, но
скоуп VISION-SCOPE закрыт не полностью; **нет** — отсутствует или не опубликовано.

| Область (VISION-SCOPE §3) | Факт | Источник / дата | Следствие |
|---------------------------|------|-----------------|-----------|
| OS scheduler (schtasks/cron/launchd/at) | есть | ROADMAP R5 закрыты в WAVE-2e; CI 3 ОС run 48496084118, 2026-12-10 | — |
| Durable DAG: leases, DLQ, recovery, step-idempotency | есть | `src/db/*`, `SCHEMA_VERSION=16`; ночные chaos-прогоны | — |
| Quality Gates + approvals (audit, ADR PL-103) | есть | ST-120.3 закрыт в WAVE-2e (E2E approval) | — |
| Харнесс `opencode` (основной путь) | есть | `src/invokers/agent-invoker.ts` | — |
| Adapter #1 Claude Code (ST-131.1) | частично | Probe 10.12.2026: headless Claude Code 2.1.337 vs локальный Ollama Anthropic Messages endpoint — PASSED; адаптера в коде ещё нет; облачный смоук на этой машине невозможен (нет ключей) | ST-131.1–131.3, WAVE-2f |
| Остальные адаптеры Codex/Gemini (ST-122.4) | нет | ROADMAP §3.5, отложено по запросу | После триггера §3.5 |
| Поле `harness` в схеме задачи и transfer | есть | `src/tools/schemas.ts`, `src/task-transfer.ts` (WAVE-2e и раньше) | — |
| Поле `harness` в CLI и RPC | нет | `src/cli.ts`, `src/rpc.ts` — полей нет (проверено grep 10.12.2026) | ST-131.2, WAVE-2f |
| Timeout/kill в `AgentInvoker.invoke` | частично | Таймаута в базовом `invoke` нет; wrapper-путь режется `timeoutSeconds` | ST-131.3, WAVE-2f |
| Feed `capability_map` из OS-прогонов (ST-132.1) | частично | Живая БД 09.12.2026: `capability_map` = 1 строка (`mission`), `gate_outcomes` 400/402 с NULL task_type; повтор `outcome_key` в `recordGateVerdict` увеличивает счётчики повторно | ST-132.1, WAVE-2f |
| Weekly JSON: `verificationCost` и cache-hits | частично | Savings считает верификацию ($0.002/check, кэш 256), но `buildWeeklyCompounding` поле в weekly-выдачу не проносит (WAVE-2e: `verificationCost=$0` в окне) | WAVE-2f п.4 |
| Per-model таблица 53 гейтов как артефакт в репо | нет | Цифры есть только в WAVE-2e-report §0в (53 гейта, 35 pass, 295263 токенов, модель Qwen3-4B-GGUF:Q4_K_M) | WAVE-2f п.4: `reports/st95-per-model-53-gates.json` |
| Демо связано из README | частично | `scripts/demo-dashboard.mjs` (`npm run demo`) есть; GIF/видео (ST-72.2) нет | WAVE-2f п.4 (transcript) + ST-72.2 §3.5 |
| Разовая чистка исторических зависших `running` | частично | `recoverInterrupted` на старте есть (ST-128.10); одноразового скрипта/миграции нет | WAVE-2f п.4 |
| Локали ru/en/zh/tr | есть | `locales/`; `npm run test:i18n` в CI | — |
| Документы VISION-SCOPE / GAP-ANALYSIS | нет → есть | Отсутствовали в репозитории до WAVE-2f п.0 (проверено 10.12.2026) | Исправлено этим коммитом |
| Релиз 0.1.0: тег, CI publish, Registry, листинги, посты | нет | npm `latest`=0.0.12; 0.0.13 только в ветке dev; тексты листингов готовы ([docs/LISTINGS.md](./docs/LISTINGS.md)), сабмиты не отправлены | Волна 2g по VISION-SCOPE §6 |
