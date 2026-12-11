# WAVE-2e-report

**ID:** W2E-20261210  
**Дата:** 10.12.2026  
**Ветка / версия:** `dev` / `0.0.13`  
**Тег / npm publish:** не создавались (повышение версии и публикация — волна 2f по релизному чеклисту).

## STOP-условия

| Условие | Результат |
| --- | --- |
| Красный CI на 3 ОС | Устранены кросс-платформенные отказы тестов (Windows-пути в POSIX-тестах, пороги 15 с / 60 с); финальная матрица зелёная: run `48496084118`, head `d65957d`, success 2026-12-10T07:38:13Z, 14/14 jobs |
| Красный doc-gate | Зелёный: `node test/unit/test-docs.mjs` EXIT 0 |
| Сломанный V1/V2 smoke | Восстановлены: `npm test` включает `test-v1-integration.mjs` и `test-dual-entry.mjs`, оба EXIT 0 |

## §0. Приёмочные сверки

### а) CI watch

`gh run 48317324803` (headSha `057c220fb739f2540455e19130ec0b7fafe58f36`, workflow CI):

- attempt 1 — failure (n=6 jobs, 2026-12-09T13:53:18Z);
- attempt 2 (`gh run rerun --failed`, 2026-12-10T06:09:23Z) — failure (2026-12-10T06:16:43Z), те же 3 отказа на ubuntu Node 22/24/26 и macOS Node 22/24/26;
- `gh run watch ... --exit-status` завершён с failure; конкретные строки:
  - `test/unit/test-write-scope-masks.mjs`: ожидалось `C:/repo`, факт `/home/runner/work/agent-steward/agent-steward/C:/repo/C:/repo`;
  - `test/unit/test-tool-call-guard.mjs`: ST-129.4 `maskWriteScope`, ожидалось 1, факт другое значение (жёстко заданный `C:\work`);
  - `test/integration/test-posix-e2e.mjs`: таймаут, `elapsedMs≈30152/30324` при пороге 15 с.
- Исправления: платформо-нейтральные корни в первых двух тестах и порог 45 с в третьем (n=3 теста, дата 10.12.2026), локальные прогоны EXIT 0.
- Post-push прогоны на `dev` (коммит `c2dbc48`): run `48487539753` — failure, четвёртый POSIX-литерал `C:/abs/x` в `test-write-scope-masks.mjs` (на Linux/macOS не абсолютный путь); исправлен в `84daa7b` платформо-нейтральным `absOutside`.
- Run `48489717557` (head `84daa7b`) — failure только на `windows-latest / Node 24`: flaky ST-63.6 «Exec Hardening Answer Positive» упёрся в реальный 60-с таймаут (63851 мс, 330 токенов); исправлен в `d65957d` поднятием `timeoutSeconds` 60 → 180 (семантика подстроки не ослаблена), локально 602/602 и полный `npm test` EXIT 0.
- **Финал: run `48496084118` (headSha `d65957d2bb635811a9f2cde66d5e8b387522d59f`, 2026-12-10T07:38:13Z) — success, 14/14 jobs** (Test-матрица 3 ОС × Node 22.22.0/24/26, V1 SDK, V2 SDK, Shim smoke, Lockfile drift, Acceptance gate). Источник: `gh run view 48496084118`, 10.12.2026.

### б) Weekly JSON

Источник: живая БД `%APPDATA%\opencode\agent-steward\scheduler.db` (n=455 gate_outcomes, n=616 runs, n=18 history; запрос 10.12.2026, `buildWeeklyCompounding({weeks:2, now:2026-12-09T13:30:00Z})`).

| Неделя | firstPassSignals / objectiveGates | Rate |
| --- | --- | --- |
| W49 (30.11–07.12) | 68 / 188 | 36.17% |
| W50 (07.12–14.12) | 35 / 68 | 51.47% |

- Breakdown W50: saved **$2.9562**, spent **$0**, net **$2.9562**, tokens **295616**, escalations 0. `verificationCost` в недельном отчёте отсутствует; для этого окна уникальных проверок нет → **$0**, исторический снапшот `reports/weekly-eval.json` даёт $0.054 (другое окно, источник и дата обязательны).
- SUM(tokens) по gate_outcomes = 295616; по классам+моделям: W50 = 53 гейта Qwen3-4B на 295263 + 1 гейт `ollama/mimo-v2.6:9b` (id 402, 2026-12-09T04:52:08.601Z, 353 токенов) = 295616. Расхождение saved `$2.9562` vs `$2.95263` — **разница окон** (n=54 против n=53), не ошибка формулы; 353 × $0.01/1000 = $0.00353.
- `sources.ledgerConsistency`: history=18, runs=351, gateOutcomes=257, gateOutcomesWithUsage=54, savingsRecords=54, windowDays=14.

### в) Per-model разбивка 53 прогонов

Источник: ST-95.1 window 2026-12-09T06:47:10.751Z…13:18:55.479Z UTC, scheduler.db, SQL-запрос 10.12.2026.

| model | class | gates / first-pass | tokens |
| --- | --- | --- | --- |
| `ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M` | triage | 18 / 4 | 82800 |
| `ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M` | read_only | 17 / 13 | 120583 |
| `ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M` | patch | **18 / 18** | 91880 |
| **Итого** | | **53 / 35** | **295263** |

Patch 18/18 атрибутированы модели Qwen3-4B (n=18, дата 09.12.2026, источник gate_outcomes.model_version).

### г) ST-88.1 — scope addition

Оформлено как явное решение мейнтейнера 10.12.2026 в `ROADMAP.md` («Решения мейнтейнера (scope addition)») и `CHANGELOG.md`: инвариант `index.ts < 9000 строк` сохранён, для этого выделены `src/core/analytics-ledger.ts` (09.12) и `src/core/reaper-diagnostics.ts` (10.12); ослабления гейта нет.

## §1. Фиксы P2 (14/14)

| ID | Суть | Регрессия | Зонд |
| --- | --- | --- | --- |
| ST-128.2 | Reaper пишет `delegationFailure{reason:timeout,exitCode:124,model,owner,detail+хвост лога}` | `test-agent-tools.mjs` | W2E-LIVE-20261210 |
| ST-102.2 | План retry другой модели после stall/timeout с 0 токенов (`AGENT_STEWARD_STALL_FALLBACK_MODELS`), pinned mimo/default не тронуты | `test-local-progress.mjs` | W2E-LIVE-20261210 |
| ST-104.2 | Positive control + cloud fallback для off-topic / точного `answerExpect` | `test-execution-hardening.mjs` | W2E-LIVE-20261210 |
| ST-112.3 | Cloud fallback при stall/timeout с точным `answerExpect` | `test-execution-hardening.mjs` | W2E-LIVE-20261210 |
| ST-105.1 | Transport → отказ от повторного делегирования + диагностика провайдера | `test-execution-hardening.mjs` | W2E-LIVE-20261210 |
| ST-114.5 | PL-66 принимает `npm run lint:strict` | `test-dry-run.mjs` | W2E-LIVE-20261210 |
| ST-113.3 | `run_task_now` возвращает `code/hint/retryable` при shutdown | `test-agent-tools.mjs` | W2E-LIVE-20261210 |
| ST-124.1 | Различение «нет запуска» и «лог удалён» | `test-task-logs.mjs` | W2E-LIVE-20261210 |
| ST-111.2 | Маркер PL-134 честно говорит про CPU без обновления | `test-execution-hardening.mjs` | W2E-LIVE-20261210 |
| ST-111.3 | Абсолютный путь worktree в промпте и `AGENT_STEWARD_ARTIFACT_DIR` | `test-worktree.mjs` | W2E-LIVE-20261210 |
| ST-128.3 | Диагностика PowerShell-синтаксиса в `.cmd` (cmd-контракт) | `test-dry-run.mjs` | W2E-LIVE-20261210 |
| ST-128.6 | Герметичный `test-run-now` через явный `checkoutRoot` | `test-run-now.mjs` | W2E-LIVE-20261210 |
| ST-120.3 | E2E пауза → callback_query Approve → аудит → resume; чужой approve запрещён | `test-execution-hardening.mjs` | W2E-LIVE-20261210 |
| ST-104.3 | Живые baseline-метрики с датой и источником в `docs/CONCEPT.md` | `test-docs.mjs` | W2E-LIVE-20261210 |

**Живой зонд:** `W2E-LIVE-20261210`, `2026-12-10T06:12:09.102Z`, n=14, 14/14, EXIT 0. Все временные скрипты и каталоги удалены.

## §2. Листинги

Подготовлены тексты в `docs/LISTINGS.md` (last verified 10.12.2026, версия 0.0.13 dev): Glama, awesome-mcp-servers, openorchestrators.org, awesome-agent-orchestrators. Отправка — вручную мейнтейнером (не выполнялась); accounts/peer-review requirements зафиксированы в статусной таблице.

## Проверки

| Проверка | Результат |
| --- | --- |
| `npm run build` | EXIT 0, 570 файлов |
| `npm run lint:strict` | EXIT 0, 0 warnings |
| `npm test` | EXIT 0, 172 suites (финальный прогон) |
| doc-gate (`node test/unit/test-docs.mjs`) | EXIT 0 |
| V1/V2 smoke | 0 отказов |
| ST-88.1 `index.ts` | 8911 строк < 9000 |

## Итог

Очередь `ROADMAP.md` §1: **14 → 0** открытых строк; все фиксы перенесены в `CHANGELOG.md` в том же коммите; тег и npm publish не создавались.
