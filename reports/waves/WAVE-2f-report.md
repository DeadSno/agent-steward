# WAVE-2f — восстановление истины scope, кросс-харнес, feed карты, хвосты витрины

Дата: 2026-12-10 · Ветка: `dev` · Версия: 0.0.13 · Baseline: `63e2815` (remote dev до волны)
Коммиты волны: `7f1ee03` (п.0 документы) → `10e2888` (ST-131 + ST-132.1) → `846d2aa` (хвосты п.4) → финальный фикс-коммит (registered-гард, P-1.2 голден, закрытие §1; п.3 и п.5 ниже).
Тег не создавался, `npm publish` не выполнялся (публикация — только волна 2g по DoD [VISION-SCOPE.md](../../VISION-SCOPE.md) §6).

## 0. Истина scope (п.0)

- В §1 возвращены 4 P1 (ST-131.1/131.2/131.3, ST-132.1); ложная запись «Итого в очереди 0 строк» исправлена. **Решение мейнтейнера — вариант B:** один адаптер (#1, Claude Code) и feed `capability_map` — в P1 сейчас; остальные адаптеры (ST-122.4, Codex/Gemini) остаются отложенными по запросу (§3.5). **Коррекция счёта: 18 = 14 P2 + 4 P1**; прежние «19/5» — ошибка спецификации мейнтейнера-ассистента.
- [VISION-SCOPE.md](../../VISION-SCOPE.md) (горизонт 1.0.0, DoD релиза v0.1.0 для волны 2g) и GAP-ANALYSIS.md (дата + HEAD + матрица есть/частично/нет) созданы (файл удалён в v0.1.2-аудите, данные — в CHANGELOG); [ROADMAP-STRATEGY.md](../../ROADMAP-STRATEGY.md) и [docs/CONCEPT.md](../../docs/CONCEPT.md) §13.4 ссылаются на них.
- Рабочий каталог: `git fetch` подтвердил, что remote `dev` содержит `c2dbc48`, `84daa7b`, `d65957d`, `63e2815` (все — предки `63e2815f920f365e7a84d2b1402460b851ba9d5a`). Локальный re-clone в ASCII-путь `C:\agent-steward`; глобальный OpenCode-конфиг переключён с пустого tp-audit-dev (не git, уникального незакоммиченного содержимого не было — проверено) на `file:///C:/agent-steward` (бэкап `opencode.jsonc.bak-wave2f-2026-12-10`). npm `agent-steward@0.0.13` недоступен (latest 0.0.12), публикация в WAVE-2f запрещена — выбран локальный путь.

## 1. Probe-контракт adapter #1 (п.1)

Живой headless Claude Code **2.1.337** против локального Anthropic Messages endpoint Ollama **0.40.21** (`ANTHROPIC_BASE_URL=http://127.0.0.1:11434`, `ANTHROPIC_AUTH_TOKEN=ollama`, модель `hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`):

- stdout — ровно один JSON: `{"type":"result","subtype":"success","is_error":false,"result":"OK131",…,"usage":{"input_tokens":13683,"output_tokens":225,…},"total_cost_usd":0.059232,…}`;
- stderr — одна строка warning `unrecognized_model` (stdout остаётся чистым, парсится одной строкой);
- контракт CLI: `-p/--print`, `--output-format json`, `--model <m>`, сессия `--continue` / `--resume <id>` / `--session-id <uuid>`, промпт — позиционный аргумент (без `--`).

**Облачный смоук на этой машине невозможен** — нет `ANTHROPIC_API_KEY`/подписки; зафиксировано честно. Контракт режимов идентичен (меняется только endpoint/auth из env процесса). Fallback Aider не потребовался: локально доступен Claude Code. STOP не сработал.

## 2. ST-131 — adapter #1, harness, parity (п.2)

- **ST-131.1.** `ClaudeCodeInvoker` (`claude-code`) в `AgentInvoker` ([src/invokers/agent-invoker.ts](../../src/invokers/agent-invoker.ts)): префикс `-p --output-format json --permission-mode bypassPermissions`, модель `--model`, reuse `--resume <id>`, last `--continue`, промпт позиционно; `AGENT_COMMAND_PATH`/`AGENT_ARGS` override как у остальных. Windows npm-установка кладёт только `claude.cmd`-шим, который `spawn(shell:false)` не запускает, — адаптер резолвит настоящий `bin/claude.exe` из пакета `@anthropic-ai/claude-code` по PATH (обе npm-раскладки), откат — голое `"claude"`. Парсер usage понимает Claude JSON (`usage.input_tokens/output_tokens`, `total_cost_usd`).
- **ST-131.2.** Значение `claude-code` в `HARNESS_VALUES` проходит: zod-схемы tools, `MissionSpec.harness` (валидация + metadata + bridge-runner выбирает инвокер спеки), CLI `run ad-hoc --harness`, RPC `create_task`/`update_task` (enum в [src/rpc.ts](../../src/rpc.ts)), task-transfer, core-entry public export.
- **ST-131.3.** Timeout/kill parity во всех инвокерах: `timeoutMs` → SIGTERM → SIGKILL (grace 2 с), `timedOut: true`, `exitCode: 124`. Permissions parity: `claude-code` в `ToolPolicy.restricted` с тем же списком, что `cursor-cli`. Контракт-тесты — [test/integration/test-invokers.mjs](../../test/integration/test-invokers.mjs) (21 проверка: buildCommand probe-контракт, резолв exe, resolveInvoker, схемы, tool-policy, usage JSON, timeout-kill на фейковом процессе, invoke фейкового claude-скрипта). Живой локальный смоук через dist-инвокер: PASS (exitCode 0, usage 13813/263, $0.060512; timeout-смоук 124 за 517 мс). Облако — BLOCKED-no-credentials (п.1).

Известные ограничения (зафиксированы в коде): OS-wrapper путь (bash/ps-шаблоны) дописывает generic-хвост `--session/--model/-- prompt`, невалидный для claude reuse — корректный путь mission/runner invoke; docker/ssh runner по-прежнему ограничивается wrapper `timeoutSeconds` (`RunnerLaunch` не расширялся).

## 3. ST-132.1 — feed capability_map (п.3)

Диагноз: у `TaskDefinition` нет `taskType`, поэтому все OS-прогоны сыпались в единственную строку `('mission', model)`; плюс `recordGateVerdict` инкрементил карту и карантин на каждый повтор того же `outcome_key`.

- Деривация на точке feed: `recordRegisteredRun` выводит `taskType` из имени задачи (`normalizeTaskType`); `"mission"` — только при пустом имени. Контекст исполнения не тронут (planner-bypass по `context.taskType` сохранён).
- Идемпотентность по `outcome_key` в `recordGateVerdict`: повтор — no-op для карты и карантина.
- **Поправка по полному прогону:** registered-путь сначала пишет ledger-строку (`writeGateOutcome` с provenance), затем зовёт `recordGateVerdict` ради карты — гард принимал её за replay, и карта по registered-пути не обновлялась (поймано полным `npm test`, 3 провала ST-58.x в [test-execution-pipeline.mjs](../../test/integration/test-execution-pipeline.mjs); тест обновлён на новую семантику типов). Введён явный контракт `ledgerAlreadyWritten`: флаг ставит только код, сам записавший строку в этом событии; повтор без флага — по-прежнему no-op.
- Регресс [test-capability-map.mjs](../../test/integration/test-capability-map.mjs) §21: две строки после feed разных типов (rows > 1), flip слоя 2 explore→local, replay ×3 без двойного счёта, flake-replay не наращивает счётчик, registered-паттерн обновляет карту ровно один раз. Гранулярность `(task_type, model)` и `SCHEMA_VERSION=16` не менялись; двойной счёт с mission исключён гардом + деривацией.

## 4. Хвосты витрины (п.4)

- **4a weekly verificationCost.** `buildWeeklyCompounding` считает верификацию по objective-гейтам недели (дедупликация SHA256, кэш 256, $0.002/проверку); в точках и totals — `verificationCostUsd`, `verificationCacheHits/Misses/Unique`; `netEconomyUsd` вычитает верификацию. Артефакт [reports/weekly-compounding.json](../../reports/weekly-compounding.json) сгенерирован CLI `report weekly --json` по снимку живой БД 2026-12-10 (8 точек; последняя: $0.112, hits 12 / misses 56 / unique 56). Регресс — [test-weekly-compounding.mjs](../../test/unit/test-weekly-compounding.mjs).
- **4b per-model 53 гейта.** Таблица ST-95 eval как артефакт репозитория: [reports/st95-per-model-53-gates.json](../../reports/st95-per-model-53-gates.json) (модель `ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`; triage 18/4/82800, read_only 17/13/120583, patch 18/18/91880; итого 53/35/295263; источник — WAVE-2e §0в, окно W50).
- **4c демо.** `node scripts/demo-dashboard.mjs` подтверждён живым прогоном 2026-12-10 (HTTP 200, 83014 байт; `/api/health` — version 0.0.13). Запись — [reports/demo-dashboard-transcript.md](../../reports/demo-dashboard-transcript.md) (терминальный транскрипт + HTTP-проба, честно не GIF; демо-действия отключены и честно отвечают ошибкой), ссылка из README §«Honest numbers and demo».
- **4d stuck running.** Runtime-recovery покрывает `history` (в живой БД незавершённых — 0), но durable-слой оказался непокрыт: 136 `runs` и 160 `run_steps` в running (старт 2026-11-21…12-04). Добавлен [scripts/cleanup-stuck-running.mjs](../../scripts/cleanup-stuck-running.mjs) (dry-run по умолчанию, `--apply`, порог 24 ч; штатные `finishRun`/`finishStep`/`recoverInterrupted`). Одноразовая чистка живой БД выполнена после бэкапа `scheduler.db.bak-wave2f-2026-12-10`: финализировано 136 runs и 158 steps (2 свежих сиротских шага моложе порога не тронуты). Регресс — [test-crash-recovery.mjs](../../test/integration/test-crash-recovery.mjs) §11.

## 5. Проверки

- `npm run build` EXIT 0 (570 файлов); `npm run lint:strict` EXIT 0; doc-gate — 297/297.
- `npm test` EXIT 0 (полная цепочка, 172 сюиты; прогоны по пути поймали 3 регрессии ST-58.x от гарда ST-132.1 — исправлено флагом `ledgerAlreadyWritten` и обновлением ожиданий теста на типы из имён задач, см. п.3, — и 4 P-1.2 хэш-снимка в [test-tool-specs.mjs](../../test/integration/test-tool-specs.mjs) от описания `harness` с `claude-code` — голден пересчитан по факту).
- Смоуки: локальный Claude Code adapter — PASS (п.2); timeout — PASS; демо-дашборд — HTTP 200 + health 0.0.13 (п.4). Облачный смоук — BLOCKED-no-credentials.
- §1 = 0 только после пунктов 1–4: строки ST-131.x/ST-132.1 удалены из §1 и реестра §3.6, карта блоков и матрица зависимостей синхронизированы, записи — в [CHANGELOG.md](../../CHANGELOG.md).

Далее: волна **2g** — релиз v0.1.0 по DoD [VISION-SCOPE.md](../../VISION-SCOPE.md) §6 (тег → CI-publish, MCP Registry, сабмиты листингов, посты с цифрами и знаменателями). В WAVE-2f тег не создавался и `npm publish` не выполнялся.
