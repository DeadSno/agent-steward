# WAVE-2c — отчёт

Дата: 09.12.2026. Ветка: `dev`. Версия: `0.0.13` (без изменения). Тег и `npm publish` не создавались.

## Закрытые задачи

### ST-130.1 / ST-129.10 — единый вердикт `dry_run` и live preflight (P1, R6.3)

Причина: `dry_run` показывал отказ профиля 1.7B только предупреждением и оставлял `success:true`, а live-путь блокировал запуск тем же текстом ST-129.10.

Решение:
- `resolveDryRunLocalVerdict()` в `src/core/dry-run.ts` — общая точка вердикта: класс задачи → tool policy → `preflightLocalContext()` → блокировка.
- `prepareBudgetedLocalPrompt()` принимает явный `taskClass`.
- При `unsupported`/`overflow` dry-run выставляет `invalid:true`, `invalidReason` и `localBlocked:true`; live возвращает тот же текст в `reason`.

Проверки:
- `test/integration/test-dry-run.mjs` — 207/207 (матрица 1.7B и mimo × `triage`/`read-only`/`patch`).
- Живой зонд `W2C1301-LIVE-20261208` (08.12.2026): `created:true`, `drySuccess:false`, `dryInvalid:true`, live `success:false`, `verdictMatch:true`; тексты отказа совпадают.

Коммиты: `e60640f` (process commit), `28d2ecd` (фикс ST-130.1).

### ST-114.1 — единый файловый контракт делегирования (P2, R4)

Причина: результат делегирования проверялся по тексту ответа; субагент, локальная модель и OS runner могли давать разные вердикты, файл-артефакт не был обязательным.

Решение:
- `src/core/delegation-report.ts`: `resolveDelegationReportPath()` (`--file` → `AGENT_STEWARD_DELEGATION_REPORT` → `delegation-report.txt` в cwd), `verifyDelegationReportArtifact()`, `delegationGateCommand()`.
- `src/delegation-gate.ts`: CLI `node dist/delegation-gate.js --file <path>`; печатает `Delegation report gate: PASS|FAIL`, причину и контракт, возвращает 0/1.
- Подсказки синхронизированы в `src/skill.ts`, `skills/scheduled-job-best-practices/SKILL.md`, `.agents/skills/agent-steward/SKILL.md`, `src/core/local-ai.ts`, `src/core/dry-run.ts`.
- `delegationReportHint()` и `delegationGateCommand()` добавлены в `src/delegation-contract.ts`.

### ST-116.1 — silent drop → `partial` + обязательный файл (P2, R4)

Причина: `completed` без текста уже давал `partial` (ST-65.29), но причина не требовала файла и не объясняла следующий шаг.

Решение:
- Причина в `Get-RecordVerdict` (PS) и `resolveWrapperRecordVerdict()` (TS) дополнена: обязательный файл отчёта, не более 20 FINDING по одной строке, автоповтор в основном агенте.
- Файл проверяется тем же гейтом ST-114.1/ST-116.2.

### ST-116.2 — machine-readable отчёт через quality gate (P2, R4)

Причина: форматные зонды проверялись слабой моделью и глазами; qualityGate в планировщике — shell-команда, поэтому машинная проверка не требует изменения схемы задач.

Решение:
- `verifyDelegationReportArtifact()` возвращает коды `artifact-missing|empty-completed|token-truncation|schema|limit|read-missing` и причины с ST-65.32/ST-63.6.
- CLI пригоден как `qualityGate` и как проверка в главном агенте.

### ST-109.1 — лимит после двух continuation (P2, R4)

Причина: после двух обрывов по лимиту вывода субагент продолжал возвращать «Response still truncated…» без отчёта и файла.

Решение:
- `planDelegationFallback()` для `token-truncation`/`empty-completed` возвращает `redo-in-main`: не повторять continuation, переделать работу в основном агенте, оставить файл отчёта.
- Жёсткие лимиты: 20 FINDING, одна finding на строку (≤240 символов), ровно один VERDICT, все READ-пути существуют.
- Константы: `DELEGATION_CONTINUATION_LIMIT=2`, `MAX_DELEGATION_FINDINGS=20`, `MAX_FINDING_LINE_CHARS=240`.

Проверки делегирования:
- `test/integration/test-execution-hardening.mjs` — 595/595 (+16 проверок).
- Живой зонд `W2C116-LIVE-20261208` (08.12.2026, временный каталог с cleanup): валидный отчёт → CLI exit 0; отчёт с отсутствующим READ-путём → CLI exit 1 и `read-missing`; fallback для `token-truncation` → `redo-in-main` с требованием файла и команды гейта.

### B-1 — `gate_outcomes.tokens`/`cost_usd` (P1, R6)

Причина: при 400 строках ledger-а `tokens` и `cost_usd` были NULL у всех, хотя колонки и sanitization уже существовали. Экономика терялась в обычном execution-пути, escalation и registered-history.

Решение:
- `src/core/execution.ts`: pass/fail `writeGateOutcome()` получают `runUsage.tokens/costUsd`; `recordCapabilityGateVerdict(..., usage)` пробрасывает экономику в `recordGateVerdict()`.
- `src/db/capability-repo.ts`: `GateVerdictRecord.tokens`, запись `tokens/costUsd` в ledger (вне hash-цепочки).
- `src/core/record-history.ts`: `tokens` в `RecordRegisteredRunOptions`, проброс в `writeGateOutcome()`/`recordGateVerdict()` для `--finish` и legacy-путей.
- `capability_map` не менялся: его гранулярность `(task_type, model)` — открытый вопрос ST-121.2.

Проверки:
- `test/integration/test-execution-pipeline.mjs` — добавлены проверки B-1, весь AC-1 проходит.
- Живой зонд `W2CB1-LIVE-20261209` (09.12.2026, временная БД через `OPENCODE_SCHEDULER_DB`, cleanup): прогон `passed`, `tokens:211`, `cost_usd:0.075`, `SUM(tokens)=211`, `SUM(cost_usd)=0.075`.

## Открытый вопрос ST-121.2

`capability_map` содержит одну строку `('mission','ollama/mimo-v2.6:9b')` при 400 строках `gate_outcomes`. Это следствие агрегации `recordCapabilityOutcome()` по `(task_type, model)`: OS/cron/mcp/file/once-прогоны попадают в одну корзину `mission`.

Решение для мейнтейнера (не менять молча):
1. документировать гранулярность `(task_type, model)` как осознанную; либо
2. добавить измерение `trigger_kind`/`executor` и миграцию `capability_map`.

## Итоговые проверки

| Проверка | Результат |
|---|---|
| `npm run build` | EXIT 0, 561 файл, `.dist-stamp.json` записан |
| `npm run lint` | EXIT 0 (ESLint + Prettier) |
| `npm test` | EXIT 0 |
| `node test/unit/test-docs.mjs` | 296/296, EXIT 0 |
| `test/integration/test-execution-hardening.mjs` | 595/595 |
| `test/integration/test-execution-pipeline.mjs` | AC-1 + B-1, все проверки |
| `test/integration/test-dry-run.mjs` | 207/207 |
| `test/integration/test-agent-tools.mjs` | 253/253 |
| Smoke V1/V2: `test-dual-entry`, `test-v1-integration` | все проверки пройдены |

`SCHEMA_VERSION` остался 16. Новые колонки не добавлялись, hash-цепочка не менялась.

## Очередь

§1: 19 → 15 строк. ST-114.1, ST-116.1, ST-116.2, ST-109.1 закрыты и перенесены в CHANGELOG. ST-129.10/ST-130.1 закрыты ранее. Карта блоков и счётчики синхронизированы.

## Файлы

- `src/core/delegation-report.ts` (новый)
- `src/delegation-gate.ts` (новый)
- `src/delegation-contract.ts`
- `src/core/ps-wrapper.ts`
- `src/core/execution.ts`
- `src/db/capability-repo.ts`
- `src/core/record-history.ts`
- `src/skill.ts`
- `skills/scheduled-job-best-practices/SKILL.md`
- `.agents/skills/agent-steward/SKILL.md`
- `src/core/local-ai.ts`
- `src/core/dry-run.ts`
- `test/integration/test-execution-hardening.mjs`
- `test/integration/test-execution-pipeline.mjs`
- `CHANGELOG.md`
- `ROADMAP.md`
- `WAVE-2c-report.md`
