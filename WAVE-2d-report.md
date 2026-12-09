# WAVE-2d — доказательства и витрина

ID: `W2D-20261209`. Дата: 09.12.2026. Ветка `dev`, версия `0.0.13`, тег и `npm publish` не создаются.

STOP-условия: красный CI на 3 ОС, красный doc-gate, сломанный V1/V2 smoke. Статус проверок — ниже в таблице.

## 0. Сверка и уточнения (процесс-коммит)

- **Очередь §1.** Ожидание: 16 строк, все P2 — ST-128.2, ST-102.2, ST-104.2, ST-112.3, ST-105.1, ST-114.5, ST-113.3, ST-124.1, ST-111.2, ST-111.3, ST-128.3, ST-128.6, ST-120.3, ST-104.3, B-2, ST-95.1. Факт до правки (09.12.2026, `ROADMAP.md`): 15 строк, все P2; отсутствует B-2, лишних нет. Расхождение зафиксировано в `CHANGELOG.md`; в том же коммите добавлена строка 15 (B-2), ST-95.1 стала строкой 16, счётчик 15→16 и карта блоков 14–15→14–16 синхронизированы.
- **ST-121.2.** Пути записи `capability_map`: execution (`src/core/execution.ts` — `capabilityRouterLearn()` 1575/2576/2651, `recordGateVerdict()` 1586 → `src/db/capability-repo.ts:694` → `recordCapabilityOutcome()` 737–747) и зарегистрированный/OS-прогон (`src/core/record-history.ts:481` → тот же `recordGateVerdict()`). Оба проходят `requireTaskType()` (`capability-repo.ts:151–156`, вызовы 243/316/710); legacy `task_type=NULL` идут только в ledger. Выборка live-БД 09.12.2026: `gate_outcomes`=402 (400 `NULL`, 2 `mission`), `capability_map` = 1 строка `('mission','ollama/mimo-v2.6:9b', runs_total=194, runs_passed=61, first_pass_count=61)`. Одна строка не означает «все 400 одной пары» — у 400 нет `task_type`. Решение мейнтейнера: гранулярность `(task_type, model)` оставлена осознанно, код не расширяется молча; расширение до `(task_type, model, trigger_kind, executor)` + миграция схемы — отдельное решение/задача. Профиль `default` и `mimo-v2.6` не тронуты.

## 1–5. Исполнение (заполняется по мере закрытия)

| Шаг | ID | Статус | Доказательство |
|---|---|---|---|
| B-2 методика | B-2 | ✅ | Коммит `2fc9157` (09.12.2026), `docs/SAVINGS.md` + `.ru/.zh/.tr`, `test/unit/test-savings.mjs` 52/52; `saved$` из `runs`+`gate_outcomes`, согласованность history/runs/ledger за одно окно |
| Реальные прогоны | B-1/WAVE | ✅ | `W2D-LIVE-20261209`: 53 новых gate с `tokens`/`cost_usd`/`firstPass` (triage 18, read_only 17, patch 18); `W2D-AB-20261209`: A/B-таблица 6/6 PASS; `W2D-WEEKLY-20261209`: `first_pass_rate` W49 36,17% / W50 51,47%, saved/spent/net + методика |
| Бенчмарки | ST-95.1 | ✅ | `W2D-ST95-20261209`, `docs/LOCAL-AI.md` + `.ru/.zh/.tr`: методика рядом, одно окно 09.12.2026, дата/источник у каждой цифры |
| Витрина | WAVE | ✅ | `README.md` + `docs/README.{ru,zh,tr}.md`, local-first supervisor, engines `>=22.22.0`, один дашборд, демо install→pipeline→local step→gate→escalation→savings; doc-gate 296/296 09.12.2026 |
| Выход | WAVE | ✅ | `npm test` EXIT 0 (172 suites), doc-gate 296/296, `lint:strict` EXIT 0, V1/V2 smoke EXIT 0; CHANGELOG/ROADMAP синхронны, коммит в `dev` и push; тег/`npm publish` не создавались |

## Проверки

Все проверки — 09.12.2026, из корня репозитория `tp-audit-dev`, ветка `dev`, версия `0.0.13`:

| Проверка | Команда | Exit-код / результат |
|---|---|---|
| Сборка | `npm run build` | 0, `dist` атомарно, 567 файлов |
| Строгий линтер | `npm run lint:strict` | 0, ESLint 0 предупреждений, Prettier clean |
| Полный тест | `npm test` | 0, 172 suites; `Docs: 296/296`, `Tool specs: 55/55` (включая ST-88.1 `index.ts` 8981 строка < 9000) |
| Doc-gate | `node test/unit/test-docs.mjs` | 0, `Docs: 296/296 проверок пройдено` |
| V1/V2 smoke | `node test/integration/test-dual-entry.mjs && node test/integration/test-v1-integration.mjs` | 0, обе проверки пройдены |
| Регресс B-2 | `node test/unit/test-savings.mjs` | 0, 52/52 |

ST-88.1: при подготовке волны `src/index.ts` вырос до 9013 строк из-за B-2-логики. Без изменения поведения выделен модуль `src/core/analytics-ledger.ts` (`buildAnalyticsLedger`, `escalatedRunIdsForWindow`); `src/index.ts` — 8981 строка. Исправлено предупреждение ESLint в `src/core/savings-ledger.ts`.

Все зонды и временные БД/скрипты находились в `%TEMP%` и удалены после сбора доказательств; пользовательские untracked-артефакты (`reports/*.db`, `response.txt`, `st1181-os-evidence.txt`, `test/dry-run.mjs`) не трогались.
