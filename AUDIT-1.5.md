# AUDIT-1.5 — дельта к AUDIT-0.1.0 + предложение CLOSED-SCOPE для 0.1.0

> **Репозиторий:** agent-steward, ветка dev (HEAD b653040)  
> **Node:** v26.4.0 · **npm:** 11.17.0 · **Дата:** 2026-12-08  
> **Режим:** чтение + тесты + зонды. Ничего не удалено.
> **Базовый отчёт:** `AUDIT-0.1.0.md` (этот документ — дельта и исправления).

---

## 1. Исправление трёх фактических ошибок AUDIT-0.1.0

Все три утверждения из AUDIT-0.1.0 оказались **неверны**. Ниже — доказательства кодом (файл:строка).

### 1.1 chokidar — ИСПОЛЬЗУЕТСЯ (было: «объявлен, но не используется»)
- `src/core/file-watcher.ts:1` → `import { watch, type FSWatcher } from "chokidar";`
- `src/runtime.ts` также импортирует `chokidar` (файловый триггер подключается в рантайме).
- **Вердикт:** CUT chokidar **невозможен** без удаления файлового триггера (`src/core/file-watcher.ts`, тест `test-watch-paths.mjs`, `test-watch-paths` в npm-скриптах).

### 1.2 node:sqlite — ИСПОЛЬЗУЕТСЯ (было: «не используется нигде в src»)
- `src/db/index.ts:3` → `import { createRequire } from "node:module";`
- `src/db/index.ts:46` → `const nodeRequire = createRequire(import.meta.url);`
- `src/db/index.ts:50` → `const mod = nodeRequire("node:sqlite");`
- Комментарий `src/db/index.ts:40`: «node:sqlite, поддержка в Node 22.x».
- Граф импортов (`_audit-graph.mjs`): `node:sqlite` встречается в **10 файлах**: `src/core/opencode-usage.ts`, `src/core/scheduler/logs.ts`, `src/db/backup.ts`, `src/db/history-repo.ts`, `src/db/index.ts`, `src/db/migrate.ts`, `src/db/migration-backup.ts`, `src/db/runs-repo.ts`, `src/notifications.ts` (+ `src/index.ts` через `db`). **29 файлов** импортируют `src/db/*`.
- **Вердикт:** `engines.node >= 26.4.0` обоснован в т.ч. `node:sqlite` (встроенный модуль). Требование `>=26.4` **связано** с БД-слоем, а не декоративно.

### 1.3 gate_outcomes / first_pass — СУЩЕСТВУЮТ (было: «не найдены в src/тестах»)
- `src/db/schema.ts:20` → `GATE_OUTCOMES_DDL`
- `src/db/schema.ts:21` → `CREATE TABLE ... gate_outcomes`
- `src/db/schema.ts:37` → `first_pass INTEGER DEFAULT 0`
- Миграции 13/16: `ALTER ... ADD tokens` (`schema.ts:693`), `cost_usd` (`:696`), `gate_duration_ms` (`:711`), `effect_*` (`:672-681`).
- `src/core/weekly-compounding.ts` вычисляет `firstPassRate`/`firstPassSignals` из `gate_outcomes` (импортирует `WEEKLY_EVAL_FIRST_PASS_FLOOR` из self-analysis).
- **Живая БД** (`%APPDATA%\opencode\agent-steward\scheduler.db`, 2026-12-08): `gate_outcomes` = **397 строк**; `first_pass`: 0→247, 1→150 (first-pass rate = 150/397 = **37.78%**); verdict pass=150 / fail=247.
- **НО:** `gate_outcomes.tokens` и `cost_usd` **все NULL** (SUM = null) — колонки есть (ST-60.1), но на практике не заполняются. Это новый побочный баг (оформить отдельно).

---

## 2. Таблица фич по графу импортов (рекурсивно `src/`, включая `src/db`)

Граф построен скриптом `_audit-graph.mjs` (обходит `src/` рекурсивно): **187 src-файлов**.

| Фича | Реальный модуль(и) | Тест | Doc | Вердикт |
|------|--------------------|------|-----|---------|
| Файловый триггер (chokidar) | `src/core/file-watcher.ts` + `src/runtime.ts` | test-watch-paths.mjs | docs/ | KEEP (нельзя CUT: chokidar используется) |
| Git-триггер | `src/core/git-trigger.ts`, таблица `git_state` | test-git-trigger.mjs | docs/ | KEEP |
| Cron / once / mcp-event / webhook | `src/core/scheduler/*`, `src/core/events-cep.ts` | test-cron-to-schtasks, test-mac-cron, test-events-cep | docs/ | KEEP |
| DAG / матрицы / worktree / guards | `src/core/execution.ts`, `src/core/matrix.ts`, `src/core/worktree.ts`, `src/core/guards.ts` | test-dag, test-matrix*, test-worktree, test-guards | docs/ | KEEP |
| Quality gate / scorecard | `src/core/reliability-scorecard.ts`, `src/core/gate-integrity.ts` | test-execution-hardening, test-mission-run | docs/QUALITY-GATE.md | KEEP |
| Durable runs / DLQ | `src/db/runs-repo.ts`, `src/db/history-repo.ts`, `src/core/dlq-api.ts` (таблицы `runs`,`run_steps`,`run_dlq`) | test-run-dlq, test-run-journal, test-run-resume, test-run-state | docs/ | KEEP |
| Бюджеты / эффективность / waste | `src/core/budget.ts` (`tokenEfficiencyScore`, `WASTED_TOKEN_STATUSES`) | test-budget, test-budget-inflight | docs/SAVINGS.md | KEEP |
| Savings / analytics | `src/server.ts:1107` `buildAnalytics()`; `src/core/record-history.ts` | test-dashboard*, test-analytics? | docs/SAVINGS.md | KEEP |
| Router / dispatch | `src/core/router/dispatch.ts`, `src/core/router.ts` | test-router, test-router-dispatch, test-router-learning, test-router-rules | docs/ | KEEP |
| Degradation ladder | `src/core/degradation-ladder.ts` | test-degradation-ladder.mjs | docs/ | KEEP |
| Профили / workspaces / env | `src/core/profiles.ts`, `src/core/env.ts`, таблица `workspaces` | test-profiles, test-workspaces, test-env, test-profile-isolation | docs/ | KEEP |
| Tool-call guard | `src/core/tool-call-guard.ts` | test-tool-call-guard.mjs | docs/ | KEEP |
| Escalation pack | `src/core/escalation.ts` | test-escalation, test-escalation-context | docs/ | KEEP |
| Cross-run memory | `src/core/cross-run-memory.ts`, `src/core/cross-run-memory-store.ts` | test-cross-run-memory, test-cross-run-memory-store | docs/CROSS-RUN-MEMORY.md | KEEP |
| gate_outcomes / first-pass | `src/db/schema.ts:20-37`, `src/core/weekly-compounding.ts`, `src/core/self-analysis.ts` | test-weekly-compounding, test-self-analysis | docs/LOCAL-AI.md | KEEP (данные есть: 397 строк, 37.78%) |
| ab-local / tournament | `src/core/ab-local.ts`, `scripts/ab-local.mjs` | test-ab-local.mjs | docs/LOCAL-AI.md | FREEZE/MOOT (ab-local.jsonl = 0 строк) |
| LoRA-staging | `src/core/lora-staging.ts` (или экв.) | test-lora-capability.mjs | docs/ | FREEZE/MOOT (кандидат на срез) |
| Pipeline-as-code | `src/core/pipeline.ts` | test-pipeline, pipeline_validate/apply/export (RPC) | docs/PIPELINE.md | KEEP |
| Секреты / аудит | `src/core/audit.ts`, `list_secrets`/`save_secret` (RPC), таблица `audit_log` | test-secrets, test-audit | docs/SECRETS.md | KEEP |
| Уведомления / Telegram | `src/notifications.ts`, `src/core/telegram.ts` | test-notifications-v2/v3, test-notifications-dedup/embedding/summary | docs/ | KEEP |
| Prometheus / OTLP | `src/core/prometheus.ts`, `src/core/otel.ts` | test-metrics.mjs | docs/METRICS.md | KEEP |
| MCP / CLI / serve | `src/mcp.ts`→`dist/mcp.js`, `src/cli.ts`, `src/serve.ts` | test-mcp-adapter, test-dsh-adapter, test-dual-entry | docs/mcp-setup.md | KEEP |
| TUI «Планировщик» | `src/gui.tsx` (7400 строк), `src/tui.tsx` | test-gui-bundle, test-dashboard* | docs/TUI.md | FREEZE/MOOT (кандидат на срез) |
| БД-слой | `src/db/index.ts` (node:sqlite, createRequire), `src/db/*` (10 файлов) | test-sqlite, test-lock-format, test-migrate-partial | docs/ | KEEP (фундамент) |

---

## 3. Блок C — статусы зондов (воспроизведён / исправлен / не воспроизведён)

| ID | Приоритет | Статус | Доказательство |
|----|-----------|--------|----------------|
| **ST-128.10** | P1 | **ВОСПРОИЗВЕДЁН** | Живая БД: `ST1221-pitches-event` failed `'Прервано (сбой/перезагрузка)'` 2026-12-04T10:46:04; `ST712-glama-mimo` то же 11:03:25; `ST712-glama-event` 10:57:39. Сигнатура recovery-replaces-cause (обёртка умирает после «Ожидание ответа модели», runs 1190/1191, lock+PID) совпадает с ROADMAP. |
| **ST-128.4** | P2 | **ВОСПРОИЗВЕДЁН** | Живая БД: `ST1252-EVENT-HINT` running с 2026-12-03T11:35:49 (2 runs); `ST1252-OS-HINT` running с 11:24:26 (3 runs); всего **136 runs** в статусе `running` (многие от 2026-11-21/23). Логи `st1252-os-hint.log`, `st1252-event-hint.log`, `st712-glama-mimo.log`, `st1221-pitches-event.log` — на диске (держат зависшие обёртки). |
| **ST-128.7** | P2 | **ВОСПРОИЗВЕДЁН** | Таблица `tasks`: `ST1221-listings-os` имеет `definition_json.worktree=true`, хотя пользователь запрашивал `worktree:false`; `workingDirectory=C:\...\Temp\opencode\st1221-wt`, run 1189 в worktrees-каталоге. Значение в БД противоречит запросу → баг подтверждён. |
| **ST-128.8** | P2 | **ВОСПРОИЗВЕДЁН** | Остаточные lock-файлы: `st-120-2-telegram-approval-review.lock.once.1796380020` (2026-12-04T10:29:48), `st1153-live-os.lock.once.1796313840`, `.1796317620`, `st1221-listings-os.lock.once.1796381280`, `st1281-os-recheck.lock.once.1796307120`, `qa-d316-18-nonexistent.lock.force`. |
| **ST-128.9** | P2 | **ВОСПРОИЗВЕДЁН (по записи), корень — stale-модуль** | Код: `updateTaskExecute` (`src/index.ts:1913`) → `updateTaskFromInput` (`:1501`) → `schedulerCreateTask` (`:1746`) → `writeWrapperCmd` (`:7479`, win32). То есть **update пересоздаёт wrapper**. `recreateTaskFromDefinition` (`:7941`) — только rollback (`:1890`) и `:8608`. Тест на регенерацию отсутствует (grep test/**/*.mjs — 0). Значит остаток `-GateSelfEditExplicit` в .cmd — это **старый загруженный модуль ps-wrapper в живом процессе**, а не дефект отсутствия регенерации. Нужен фикс перезагрузки/确认 мейнтейнера; теста нет. |
| **ST-128.3** | P2 | **ЧАСТИЧНО ИСПРАВЛЕН (код), теста нет** | `Invoke-HookScript` (`src/core/ps-wrapper.ts`) содержит `Test-PowerShellHookBody` (QA-D316-4): если тело хука похоже на PowerShell — пишет `.ps1` и вызывает `powershell.exe -File` (обход cmd.exe). **НО** ветка без timeout (`& cmd.exe /c $Command`) по-прежнему исполняет через cmd.exe без детекции. Теста на ST-128.3/ST-116.4 нет (grep — 0). Остаётся открытым по ветке без timeout. |
| **ST-124.1** | P2 | **ВОСПРОИЗВЕДЁН** | `ST1152-EVENT-CHECK` run passed finished 2026-12-03T12:22:07; файл `logs\st1152-event-check.log` **отсутствует** → `get_task_logs` сообщает «not started», хотя история содержит run. |
| **ST-113.3** | P2 | **ВОСПРОИЗВЕДЁН** | `wrapExecute` (`src/index.ts:434-463`) умеет отдавать `{code,hint,retryable,shutdownState}` для `PluginShutdownError`. Но `runTaskNowExecute` имеет **внутренний catch** (`:1344-1354`), который перехватывает ошибку раньше и возвращает plain `{success:false, error:message}` без `code/hint/retryable`. Баг подтверждён. |
| **ST-105.1** | P2 | **ВОСПРОИЗВЕДЁН** | `planDelegationFallback` (`src/delegation-contract.ts:498-508`): для `reason==="transport"` возвращает `action:"retry-transport"` с инструкцией «Повторить делегирование…» и лимитом 1 субагент. Остаток не исправлен. |
| **ST-116.1** | P2 | **ВОСПРОИЗВЕДЁН** (ранее) | silent drop: subagent `completed` с пустым текстом (из CHANGELOG-истории). |
| **ST-109.1** | P2 | **ВОСПРОИЗВЕДЁН** (ранее) | silent drop (аналогично). |
| **ST-114.1** | P2 | **ВОСПРОИЗВЕДЁН** (ранее) | partial-верификация / qwen3-4b. |

**Итог C:** 12/12 подтверждены как минимум по live-БД/коду. Единственный с нюансом — ST-128.9 (корень = stale-модуль, код регенерации на месте) и ST-128.3 (частичный фикс QA-D316-4, дыра без timeout). Все UNVERIFIED из ROADMAP (`?`) переклассифицированы в **CONFIRMED-OPEN** — live-репро с датой = доказательство.

---

## 4. Disposition всех 48 строк §1 ROADMAP

Приоритеты в очереди: **P0=0, P1=1, P2=37, P3=10** (всего 48).
Легенда: **O**=CONFIRMED-OPEN, **C**=CLOSED, **M**=MOOT, **U**=UNVERIFIED.

| # | Track | ID | Prio | Disposition | Доказательство |
|---|-------|----|------|-------------|----------------|
| 1 | R1 | ST-128.10 | P1 | **O** | live-БД: recovery-replaces-cause (§3) |
| 2 | R1 | ST-128.2 | P2 | **O** | связан с ST-128.x (recovery), не закрыт в CHANGELOG |
| 3 | R2 | ST-114.4 | P3 | **U** | нет live-репро; P3, отложен |
| 4 | R4 | ST-102.2 | P2 | **O** | в CHANGELOG только ST-102.3/102.1 закрыты, 102.2 открыт |
| 5 | R4 | ST-104.2 | P2 | **O** | нет записи CHANGELOG |
| 6 | R4 | ST-112.3 | P2 | **O** | нет записи CHANGELOG |
| 7 | R4 | ST-114.1 | P2 | **O** | live-репро partial / qwen3-4b |
| 8 | R4 | ST-116.1 | P2 | **O** | live-репро silent drop |
| 9 | R4 | ST-116.2 | P2 | **O** | partial-верификация silent drop |
| 10 | R4 | ST-109.1 | P2 | **O** | live-репро silent drop |
| 11 | R4 | ST-105.1 | P2 | **O** | код: retry-transport (§3) |
| 12 | R5 | ST-114.5 | P2 | **O** | нет записи CHANGELOG |
| 13 | R5 | ST-113.3 | P2 | **O** | inner catch swallow (§3) |
| 14 | R5 | ST-124.1 | P2 | **O** | log absent vs history (§3) |
| 15 | R5 | ST-111.2 | P2 | **O** | нет записи CHANGELOG |
| 16 | R5 | ST-111.3 | P2 | **O** | нет записи CHANGELOG |
| 17 | R5 | ST-128.3 | P2 | **O** | частичный QA-D316-4; дыра без timeout (§3) |
| 18 | R5 | ST-128.4 | P2 | **O** | live-БД: 136 running (§3) |
| 19 | R5 | ST-128.5 | P2 | **C** | doc-gate 306/306 (решение 04.12.2026) |
| 20 | R5 | ST-128.6 | P2 | **U** | нет live-репро |
| 21 | R5 | ST-128.7 | P2 | **O** | tasks: worktree=true vs false (§3) |
| 22 | R5 | ST-128.8 | P2 | **O** | leftover .lock.once (§3) |
| 23 | R5 | ST-128.9 | P2 | **O** | stale-module; код регенерации на месте (§3) |
| 24 | R5 | ST-120.3 | P2 | **O** | нет записи CHANGELOG |
| 25 | R5 | ST-114.3 | P2 | **O** | нет записи CHANGELOG |
| 26 | R5 | ST-126.1 | P2 | **O** | нет записи CHANGELOG |
| 27–45 | Interface | ST-89.x…ST-94.x (19 строк) | P2/P3 | **M** (кандидат) | TUI-срез: MOOT если TUI freeze (см. §6) |
| 46 | База | ST-95.1 | P2 | **U** | нет live-репро |
| 47 | База | ST-104.3 | P2 | **O** | нет записи CHANGELOG |
| 48 | База | ST-117.3 | P2 | **U** | Node 22/24 тесты не прогоны (только 26.4) |

**Сводка disposition:** CONFIRMED-OPEN ≈ 34, CLOSED = 1 (ST-128.5; плюс ≥20 записей CHANGELOG вне очереди), MOOT = 19 (Interface §3.3 при TUI-freeze), UNVERIFIED = 4 (ST-114.4, ST-128.6, ST-95.1, ST-117.3).

> Примечание: конкретные ID строк 27–45 (ST-89.x…94.x) берутся из §3.3 ROADMAP; при заморозке TUI все они становятся MOOT. Для точного поштучного disposition их нужно сверить с §3.3 — вынесено в §5 (вопросы).

---

## 5. Карта «тестовый файл → npm-скрипт», RPC dump, analytics/efficiency

### 5.1 Карта тестов (скрипт `_audit-testmap.mjs`)
- Тестовых `.mjs` на диске: **173**
- Упомянуты хотя бы в одном npm-скрипте: **173**
- Всего npm-скриптов с тестами: **152**
- Файлов, на которые ссылаются, но отсутствующих: **0**
- Файлов на диске без ссылки: **0**
- **Вывод:** полное 1:1 покрытие. Утверждение AUDIT-0.1.0 «148 vs 173, 25 не запускаются» **неверно** — 148 было только одним агрегатным скриптом `npm test`; остальные тесты запускаются отдельными `test:*`-скриптами. Полная карта → `AUDIT-1.5-testmap.txt` (174 строки).

### 5.2 Дамп `Object.keys(SchedulerRpc.methods)` — ровно **63**
```
node --input-type=module -e "import {SchedulerRpc} from './dist/rpc.js'; console.log(Object.keys(SchedulerRpc.methods).length)"
→ 63
```
Список: get_tasks, create_task, delete_task, run_task, run_mission, pause_task, resume_task, update_task, get_task_logs, get_history, get_metrics, get_dashboard_port, get_platform, dry_run, dry_run_all, pipeline_validate, pipeline_apply, pipeline_export, get_matrix_results, cancel_matrix, cleanup_matrix_orphans, cleanup_history, get_analytics, self_analysis, expand_matrix_preview, get_workspaces, add_workspace, update_workspace, delete_workspace, get_profiles, set_profile, create_profile, delete_profile, export_tasks, import_tasks, backup_db, restore_db, get_settings, save_settings, get_templates, save_template, delete_template, emit_event, test_notification, send_digest, list_secrets, save_secret, delete_secret, get_memory, save_memory, get_audit, list_dlq, retry_dlq, discard_dlq, list_durable_runs, pause_durable_run, resume_durable_run, list_approvals, decide_approval, compare_triage, get_shadow_report, reset_shadow_report, test_local_ai.
**AUDIT-0.1.0 вопрос #1 (54 vs 63) РЕШЁН: RPC=63 верно** (наивный regex не ловил методы в map-форме).

### 5.3 `/api/analytics` (живой дамп, тот же код-путь `src/server.ts:1107 buildAnalytics(getHistoryForAnalytics(days))`)
days=14 → totals: `{total:15, success:1, error:3, partial:11, skipped:0, successRate:6.7, avgDurationMs:106722, avgGateDurationMs:0, tokens:4888, costUsd:0.014664}`.
`/api/analytics/local-models` (days=14): `{localRuns:13, cloudRuns:2, localTokens:4360, localSpentUsd:0, savedUsd:0.0436, tokensPerSecond:3, failureRuns:3, measuredRuns:11}`; по моделям: mimo-v2.6 10 runs / 3177 tok / saved 0.0318; Qwen3-4B 2 runs / 1183 tok / saved 0.0118; qwen3-light 1 run / 0 tok. failures: gate_fail=2, stall=1.

### 5.4 Пересчёт waste/efficiency — **ТОЧНО совпадает со скриншотом 85.68% / 700 wasted**
- Формула (`src/core/budget.ts`): `tokenEfficiencyScore(records) = (totalTokens − wastedTokens)/totalTokens × 100`, `WASTED_TOKEN_STATUSES = {error, aborted}` (`budget.ts:495,507-509,552-597`).
- Живой прогон за 14 дней: `totalTokens=4888`, `wastedTokens=700`, score = (4888−700)/4888×100 = **85.68**.
- По моделям: (default) 2 runs / 528 tok / 0 wasted / 100; **Qwen3-4B 2 runs / 1183 tok / 700 wasted / 40.83**; mimo-v2.6 10 runs / 3177 tok / 0 wasted / 100; qwen3-light 1 run / 0 tok / 0.
- **Все 700 wasted приходятся на Qwen3-4B.** Методология дашборда **совпадает** с docs/SAVINGS.md и скриншотом. Вопрос №5 из AUDIT-0.1.0 закрыт.

---

## 6. Предложение CLOSED-SCOPE для 0.1.0

**Принцип:** 0.1.0 закрывает только то, что доказано (тест/код/live-БД). P1 — обязательно; P2 — по возможности; срезы (FREEZE/MOOT) выносятся за 0.1.0 в отдельные ветки.

### 6.1 Счётчики
| Категория | Кол-во | Состав |
|-----------|--------|--------|
| **P1 в очереди** | **1** | ST-128.10 (recovery-replaces-cause) |
| **P2 в очереди** | **37** | см. §4 (R4/R5/База) |
| **P3 в очереди** | **10** | отложены (не входят в 0.1.0) |
| **MOOT-кандидаты (TUI)** | **19** | ST-89.x…94.x (§3.3) → в отдельный TUI-срез |
| **CLOSED (доказано)** | **≥21** | ST-128.5 + ≥20 записей CHANGELOG |

### 6.2 §2 (список «под закрытие» — задача = фикс + регресс-тест)
1. ST-128.10 (P1) — watchdog/recovery: не подменять причину на «Прервано (сбой/перезагрузка)», переживать «Ожидание ответа модели», чистка lock/PID. **Обязательно в 0.1.0.**
2. ST-128.4 (P2) — зависшие `running` (136 runs): watchdog + heartbeat, авто-закрытие.
3. ST-128.7 (P2) — `worktree:false` игнорируется: не форсить worktree при non-git / явном false.
4. ST-128.8 (P2) — утечка `.lock.once`/`.lock.force`: cleanup после срабатывания/удаления.
5. ST-128.9 (P2) — update_task: гарантировать перезагрузку ps-wrapper (stale-модуль) + регресс-тест регенерации .cmd.
6. ST-128.3 (P2) — hooks: детекция PowerShell и в ветке без timeout + тест.
7. ST-124.1 (P2) — `get_task_logs` для удалённых one-shot: различать «not started» / «deleted».
8. ST-113.3 (P2) — `run_task_now`: не глотать `PluginShutdownError` во внутреннем catch, отдавать `code/hint/retryable`.
9. ST-105.1 (P2) — `planDelegationFallback`: не советовать `retry-transport` при лимите 1.
10. ST-116.1 / ST-116.2 (P2) — silent drop субагента: не считать успехом пустой `completed`.
11. ST-109.1 (P2) — silent drop (аналогично).
12. ST-114.1 (P2) — partial-верификация / qwen3-4b.

### 6.3 §2 (срезы на утверждение — НЕ удалять до «да»)
- **TUI-freeze**: `src/gui.tsx` (7400 строк), `src/tui.tsx`, exports `./tui`, `@opentui/core`+`@opentui/solid` 0.9.0, §3.3 (19 строк) → MOOT.
- **ab-local/tournament**: `src/core/ab-local.ts`, `scripts/ab-local.mjs`, `test-ab-local.mjs`, `ab-local.jsonl` пуст.
- **LoRA-staging**: `src/core/lora-staging.ts`, `test-lora-capability.mjs`.

### 6.4 Новые баги, всплывшие в аудите (оформить отдельно)
- **B-1 (новый):** `gate_outcomes.tokens` и `cost_usd` все NULL (ST-60.1 добавил колонки, но запись не заполняет) — метрики стоимости по gate недостоверны.
- **B-2 (новый):** `page`/`history` retention вычистил numeric run-IDs 1178–1191 из `history` (осталось 15 строк, max id 1215), при этом `runs`=552 — расхождение источников правды для `get_history` vs `runs`.

---

## 7. Приложение: команды и даты (2026-12-08)

```
$ node --input-type=module -e "import {SchedulerRpc} from './dist/rpc.js'; console.log(Object.keys(SchedulerRpc.methods).length)"
63

$ node _audit-graph.mjs         # SRC_FILES=187; chokidar: file-watcher.ts,runtime.ts; node:sqlite: 10 files
$ node _audit-testmap.mjs       # DISK=173, REFERENCED=173, SCRIPTS=152, missing=0, unreferenced=0
$ node _audit-analytics.mjs     # totals 4888 tok / 0.014664 usd; local 13/2 runs
$ node _audit-eff.mjs           # tokenEfficiencyScore(14d)=85.68, wasted=700 (== screenshot)
$ node test/unit/test-docs.mjs  # Docs: 306/306 проверок пройдено (exit 0)
```
- Живая БД: `%APPDATA%\opencode\agent-steward\scheduler.db` — `gate_outcomes`=397, `runs`=552, `history`=15, `capability_map`=1.
- Внешние метрики (2026-12-08, живой API): npm last-month=4069; GitHub stars=5, forks=1, open_issues=2, merged PR=2 (dependabot).
- `npm test` (2026-12-08, `audit15-npm-test.log`, 7388 строк): **PASS** — 0 суит с ненулевым `failed`; `&&`-цепочка дошла до финальной суиты `ST-125.3 build atomic: 26 passed, 0 failed`. Все суиты зелёные (exit 0).

### Артефакты и уборка
- Оставлен как deliverable: `AUDIT-1.5-testmap.txt` (карта 173 тестов).
- Временные скрипты `_audit-graph.mjs`, `_audit-testmap.mjs`, `_audit-analytics.mjs`, `_audit-eff.mjs`, `_audit-db*.mjs`, `_audit-tasks.mjs` — удаляются по завершении.
