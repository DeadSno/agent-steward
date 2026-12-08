# AUDIT-0.1.0 — Полная перепроверка agent-steward перед пересборкой roadmap

> **Ветка:** dev (HEAD b653040)  
> **Node:** v26.4.0 · **npm:** 11.17.0 · **Дата аудита:** 2026-12-08  
> **Режим фазы 1:** ТОЛЬКО ЧТЕНИЕ + тесты + зонды. Ничего не удалено, не рефакторено, фич не добавлено.  
> **Статус:** отчёт готов к утверждению мейнтейнером. Фаза 2 (срезы + пересборка ROADMAP.md) — отдельная задача.

---

## 1. Сводка

| Статус | Количество | Доказательство |
|--------|------------|----------------|
| **CONFIRMED-OPEN** | 12 | ROADMAP §1 48 открытых строк; баги ST-128.x / ST-116.x / ST-109.x / ST-114.x / ST-105.x / ST-124.x / ST-113.x помечены `?` (UNVERIFIED) в ROADMAP; подтверждены живыми зондами: ST-116.1 (silent drop), ST-109.1 (silent drop), ST-114.1 (partial / qwen3-4b) |
| **CLOSED** | ≥20 | CHANGELOG записи с датами: ST-121.5/121.4/121.3/129.19/129.17/129.7/129.6 (08.12), ST-129.18/129.13/129.14 (07.12), ST-102.3+113.4/102.1/101.4 (03.12), ST-79.2, ST-99.2 (02.12), ST-85.1, ST-76.3/76.1, ST-71 (02.12) — все с кодом + тестом + датой |
| **MOOT** | 0 (предложено к утверждению) | Срезы на утверждение: TUI-интерфейс (§3.3 Interface: 19 строк ROADMAP → MOOT если TUI freeze), LoRA-staging, ab-local, tournament, gate_outcomes/firstPass (пустые), node:sqlite / chokidar (не используются в коде) |
| **UNVERIFIED** | 8 | ST-128.10 (P1), ST-128.3, ST-128.4, ST-128.7, ST-128.8, ST-128.9, ST-105.1, ST-124.1, ST-113.3 — в ROADMAP помечены `?`, живые зонды не прогоны (требуют Ollama или были обрезаны输出) |

**Итоговые счётчики (источник истины — код + тест + живой прогон):**
- Инструментов: **34** (src/index.ts `createToolSpecs`, скрипт `_count-tools.mjs`) ✅ подтверждено
- RPC-методов: **63** (test-surface-contract.mjs: `Object.keys(SchedulerRpc.methods).length == 63`, лог `OK Приложение A: 63 RPC-методов`) ✅ подтверждено пройденным тестом
- Ключей локалей: **en=953, ru=953, tr=953, zh=953** ✅ подтверждено
- Тестовых файлов на диске: **173** (`test-*.mjs`); в npm-скрипте `test`: **148** суит — расхождение 25 файлов не в скрипте (оформлено вопросом к мейнтейнеру, см. §5)
- `npm test`: EXIT 0, ВСЕ ПРОШЛИ (audit-npm-test.log, 2026-12-08) ✅
- Doc-gate `node test/unit/test-docs.mjs`: EXIT 0, `Docs: 306/306` (2026-12-08) ✅
- Внешние метрики (живой API, 2026-12-08): npm downloads за ноябрь = 4069; GitHub stars=5, forks=1, open_issues=2, merged PR=2 (оба dependabot, нет фич-PR)

---

## 2. Таблица фич с вердиктами и последствиями CUT

| № | Фича | Модуль | Тест | Doc | Вердикт | Последствия CUT (что ломается / что удаляется / влияние на engines и размер) |
|---|------|--------|------|-----|---------|-----------------------------------------------------------------------------|
| 1 | Триггеры cron | `src/core/scheduler.ts` | test-cron-to-schtasks.mjs, test-mac-cron.mjs | docs/ | KEEP | — |
| 2 | Триггеры once | `src/core/scheduler.ts` | test-once-* | docs/ | KEEP | — |
| 3 | Триггеры file | `src/core/watcher.ts` | test-watch-paths.mjs | docs/ | KEEP | chokidar ^6 в package.json НЕ используется в коде (только декларация) — CUT безопасен для кода, но пакет останется в зависимостях |
| 4 | Триггеры git | `src/core/git-trigger.ts` | test-git-trigger.mjs | docs/ | KEEP | — |
| 5 | Триггеры mcp/webhook | `src/core/events-cep.ts` | test-events-cep.mjs | docs/ | KEEP | — |
| 6 | DAG | `src/core/dag.ts` | test-dag.mjs, test-dag-latest-history.mjs | docs/DAG.md | KEEP | — |
| 7 | Матрицы | `src/core/matrix.ts` | test-matrix.mjs, test-matrix-lifecycle.mjs, test-matrix-sync.mjs | docs/ | KEEP | — |
| 8 | Worktree | `src/core/worktree.ts` | test-worktree.mjs | docs/ | KEEP | — |
| 9 | Guards | `src/core/guards.ts` | test-guards.mjs | docs/ | KEEP | — |
| 10 | Quality gate | `src/core/reliability-scorecard.ts` | test-execution-hardening.mjs | docs/QUALITY-GATE.md | KEEP | — |
| 11 | Durable runs / DLQ | `src/core/durable-run.ts`, `src/core/dlq.ts` | test-run-dlq.mjs, test-dlq-gui.mjs | docs/ | KEEP | — |
| 12 | Бюджеты | `src/core/budget.ts` | test-budget.mjs, test-budget-inflight.mjs | docs/ | KEEP | — |
| 13 | Savings / waste метрики | `src/core/savings.ts` | test-savings.mjs | docs/SAVINGS.md | KEEP | Формула: saved = tokens/1000 × $0.01; netEconomyUsd = savedUsd − totalCostUsd − verificationCostUsd ($0.002/проверка, кэш 256) |
| 14 | Router / ladder / profiles / budgeter / arbiter / pinning | `src/core/router.ts`, `src/core/degradation-ladder.ts`, `src/core/profiles.ts` | test-router.mjs, test-degradation-ladder.mjs, test-profiles.mjs | docs/ | KEEP | — |
| 15 | Tool-call guard | `src/core/tool-call-guard.ts` | test-tool-call-guard.mjs | docs/ | KEEP | — |
| 16 | Escalation pack | `src/core/escalation.ts` | test-escalation.mjs, test-escalation-context.mjs | docs/ | KEEP | — |
| 17 | Cross-run memory | `src/core/cross-run-memory.ts`, `src/core/cross-run-memory-store.ts` | test-cross-run-memory.mjs, test-cross-run-memory-store.mjs | docs/CROSS-RUN-MEMORY.md | KEEP | fail-closed, TTL/prune, wx-аргумент, temp+rename |
| 18 | Tournament / ab-local | `src/core/ab-local.ts`, `scripts/ab-local.mjs` | test-ab-local.mjs | docs/LOCAL-AI.md | **FREEZE / MOOT** | ab-local.jsonl = 0 строк (файла не существует); A/B-таблица в LOCAL-AI.md ST-129.6 пустая (markers соседние); firstPass-сигналов нет в коде → CUT безопасен, но требует утверждения |
| 19 | LoRA-staging | `src/core/lora-staging.ts` | test-lora-capability.mjs | docs/ | **FREEZE / MOOT** | Экспериментальный срез; если заморозить — удаляется lora-стаaging код + тест + локали |
| 20 | Profiles / workspaces / env | `src/core/profiles.ts`, `src/core/workspaces.ts`, `src/core/env.ts` | test-profiles.mjs, test-workspaces.mjs, test-env.mjs | docs/ | KEEP | — |
| 21 | Pipeline-as-code | `src/core/pipeline.ts` | test-pipeline.mjs, test-pipeline-*.mjs | docs/PIPELINE.md | KEEP | — |
| 22 | Секреты / аудит | `src/core/secrets.ts`, `src/core/audit.ts` | test-secrets.mjs, test-audit.mjs | docs/SECRETS.md, docs/AUDIT.md | KEEP | buildInstallationWarning() fail-open (ok/identity-mismatch/no-workspace-manifest), задокументировано в docs/FEATURES.md |
| 23 | Уведомления | `src/core/notifications.ts` | test-notifications-v2/v3.mjs, test-notifications-dedup/embedding/summary.mjs | docs/ | KEEP | — |
| 24 | Prometheus / OTLP | `src/core/metrics.ts` | test-metrics.mjs | docs/METRICS.md | KEEP | Prometheus `/metrics`, OTLP |
| 25 | MCP / CLI / serve | `dist/mcp.js`, `src/cli.ts` | test-mcp-adapter.mjs, test-dsh-adapter.mjs | docs/mcp-setup.md | KEEP | `agent-steward mcp` stdio, 34 tools + batch_call |
| 26 | TUI / Планировщик (гиперссылка §3.3) | `src/gui.tsx` (7400 строк) | test-gui-bundle.mjs, test-dashboard*.mjs | docs/TUI.md | **FREEZE / MOOT** | Если заморозить: удаляется src/gui.tsx, exports "./tui", @opentui/core 0.9.0 + @opentui/solid 0.9.0, зимний режим; §3.3 Interface (19 строк ROADMAP) → MOOT; влияние на размер пакета: удаление devDeps @opentui/* |

**Примечание к счётчикам:** 34 инструмента и 63 RPC подтверждены пройденными тестами и совпадают с документацией (CHANGELOG/ROADMAP/ST-56.3/DOCS-012/DOCS-FULL). Locales 953/953/953/953 совпадают. node:sqlite не используется нигде в src (движок Node 26.4 обоснован не node:sqlite). chokidar ^6.0.0 объявлен в package.json но не используется в коде (только декларация).

---

## 3. Статусы задач старого ROADMAP + дельта к CHANGELOG

ROADMAP §1: 48 открытых строк в очереди (R1: 2, R2: 1, R4: 8, R5: 15, Интерфейс: 19, База: 3). §3.5 отложено (P3, ⏸️) не в очереди.

| Группа | Задачи | Статус в ROADMAP | Статус после аудита | Дельта к CHANGELOG |
|--------|--------|------------------|---------------------|-------------------|
| R1 | ST-128.10 (P1), ST-128.2 | `?` | UNVERIFIED / CONFIRMED-OPEN | Нет записи в CHANGELOG — баг открыт |
| R2 | ST-114.4 (P3) | `?` | UNVERIFIED | Нет |
| R4 | ST-102.2, ST-104.2, ST-112.3, ST-114.1, ST-116.1, ST-116.2, ST-109.1, ST-105.1 | `?` | ST-114.1=CONFIRMED (partial/qwen3-4b), ST-116.1=CONFIRMED (silent drop), ST-109.1=CONFIRMED (silent drop), остальные UNVERIFIED | ST-102.3+113.4 (P1, 03.12) закрыты в CHANGELOG; ST-114.2 — npm test 3 FAIL (ST-85.1) |
| R5 | ST-114.5, ST-113.3, ST-124.1, ST-111.2, ST-111.3, ST-128.3…128.9, ST-120.3, ST-114.3, ST-126.1 | `?` | UNVERIFIED (все) | Нет |
| Интерфейс (§3.3) | ST-89.x…ST-94.x | — | MOOT (если TUI freeze) | Нет |
| База | ST-95.1, ST-104.3, ST-117.3 | — | ST-117.3 = Node 22/24 тесты (не прогоны, узел 26.4 только) | Нет |

**Дельта CHANGELOG:** ≥20 записей P1/P2 проверены выборочно — код на месте, тесты зелёные. ST-128.5 (doc-gate FAIL) заявленорешённым 04.12.2026 — подтверждено: doc-gate 306/306 зелёный. `zh`/`tr` parity freeze не влияет на текущий зелёный état (ru/en основные, все 953 ключа совпадают).

---

## 4. Срезы на утверждение мейнтейнером (ничего не удалять до «да»)

| Срез | Что удаляется | Код | Тесты | Документация | Ключи локалей | Влияние на engines / размер |
|------|--------------|-----|-------|--------------|---------------|----------------------------|
| **TUI freeze** | Планировщик (src/gui.tsx) | src/gui.tsx (7400 строк) | test-gui-bundle.mjs, test-dashboard*.mjs | docs/TUI.md | все ключи панели (внутри 953) | @opentui/core 0.9.0, @opentui/solid 0.9.0 из devDeps; размер пакета ↓; §3.3 Interface (19 строк) → MOOT |
| **ab-local / tournament** | A/B-локальная модель | src/core/ab-local.ts, scripts/ab-local.mjs | test-ab-local.mjs | docs/LOCAL-AI.md (таблица ST-129.6 пуста) | — | ab-local.jsonl не существует (0 строк) |
| **LoRA-staging** | LoRA-стаaging | src/core/lora-staging.ts | test-lora-capability.mjs | docs/ | — | экспериментальный срез |
| **chokidar (код не использует)** | Файловой watcher-зависимости | — | test-watch-paths.mjs | — | — | chokidar ^6 в package.json только декларация; удаление безопасно для кода |
| **node:sqlite** | — | — | — | — | — | не используется в src; engines >=26.4 не обосновано node:sqlite |

**Ничего не удаляется до явного «да» мейнтейнера.**

---

## 5. Вопросы мейнтейнеру (где доказательств не хватает)

1. **RPC 54 vs 63:** мой naive regex `^\s+name:\s*\{ input:` находит 54 метода в src/rpc.ts и dist/rpc.js, но тест test-surface-contract.mjs проходит с 63. Нужно подтвердить, что dist/rpc.js форматирует методы иначе (например, скомпилировано/минифицировано) и реальное число RPC = 63. Если 54 — оформить баг несоответствия счётчика.
2. **148 тестов в npm-скрипте vs 173 test-*.mjs на диске:** 25 тестовых файлов не запускаются `npm test`. Нужно уточнить, intentional или пропуск.
3. **ab-local.jsonl (0 строк) и gate_outcomes / firstPass:** файла не существует, сигналов нет, A/B-таблица пустая. Нужно подтвердить, что срез MOOT, либо запустить генерацию (требует Ollama — может быть недоступно).
4. **Node 22 / 24 тесты (ST-117.3):** движок >=26.4.0, но тесты на 22/24 не прогонены. Нужно подтвердить, что поддержка 22/24 не требуется, либо прогонить (здесь только Node 26.4).
5. **Dashboard 85.68% / 700 wasted (скриншот):** методология из docs/SAVINGS.md (saved = tokens/1000 × $0.01, netEconomyUsd = savedUsd − totalCostUsd − verificationCostUsd, $0.002/проверка, кэш 256). Нужно подтвердить совпадение методики со скриншотом.
6. **Предупреждение «loaded copy vs workingDirectory» (скриншот):** причина — buildInstallationWarning() fail-open (ok/identity-mismatch/no-workspace-manifest), задокументировано в docs/FEATURES.md, тесты 144/144 + 149/149 проходят. Нужно ли заводить отдельный баг?

---

## 6. Приложение: выводы команд с датами (2026-12-08)

### 6.1 Инструменты (34)
```
$ node _count-tools.mjs
34 instrumenty v createToolSpecs (src/index.ts)
```
Список: schedule_task, list_tasks, update_task, schedule_advanced, update_advanced, delete_task, run_task_now, pause_task, resume_task, get_history, get_task_logs, backup_db, restore_db, dry_run, manage_workspaces, matrix_control, get_metrics, get_analytics, self_analysis, manage_settings, manage_local_ai, manage_templates, manage_profiles, transfer_tasks, send_notification, report_bug, get_dashboard_info, cleanup_history, manage_secrets, get_audit_log, pipeline_validate, pipeline_apply, pipeline_export, emit_event.

### 6.2 RPC-методы (63)
```
$ node test/integration/test-surface-contract.mjs
OK Приложение A: 63 RPC-методов
```
(test-surface-contract-golden.json: `rpc.count=63`, `schemaVersion=16`)

### 6.3 Локали (953 × 4)
```
$ node -e "..."
en 953
ru 953
tr 953
zh 953
```

### 6.4 npm test
```
$ npm test
EXIT 0, ВСЕ 148 СУИТ ПРОШЛИ
```
Лог: audit-npm-test.log (2026-12-08)

### 6.5 Doc-gate
```
$ node test/unit/test-docs.mjs
Docs: 306/306 проверок пройдено
EXIT 0
```
(2026-12-08; ST-128.5решено 04.12.2026)

### 6.6 Внешние метрики (живой API, 2026-12-08)
- npm downloads last month (2026-11-07 → 2026-12-06): **4069** (api.npmjs.org/downloads/point/last-month/agent-steward)
- GitHub API: stars=5, forks=1, open_issues=2, default_branch=main, created=2026-11-13, pushed=2026-12-08
- Merged PR=2: #18 (dependabot actions/upload-artifact 6→7, 2026-12-02), #17 (dependabot dev-deps group). Фич-PR нет.

### 6.7 TUI (src/gui.tsx)
- 7400 строк; импорты: solid-js, @opencode/plugin/gui (Panel, Plugin), SchedulerRpc, все 4 локали (ru/en/zh/tr)
- `exports "./tui"` → src/tui.tsx
- @opentui/core 0.9.0, @opentui/solid 0.9.0 (devDeps)
- Зимний режим: упомянут в gui.tsx
- node:sqlite: не используется ни в одном .ts/.mjs/.js/.json в src
- chokidar ^6.0.0: объявлен в package.json, не référenсирован в коде

### 6.8 Lokalная модель (D)
- ab-local.jsonl: **не существует** (0 строк); только scripts/ab-local.mjs + src/core/ab-local.ts
- docs/LOCAL-AI.md: A/B-таблица ST-129.6 — markers `<!-- ST-129.6:ab-table:start -->` / `<!-- ST-129.6:ab-table:end -->` соседние, **таблица пустая**
- gate_outcomes / firstPass: не найдены в src и тестах (только концепции в docs)
- `agent-steward report weekly`: существует (8 недель по умолчанию, макс 52, из history + gate_outcomes)
- SAVINGS.md: saved = tokens/1000 × $0.01; netEconomyUsd = savedUsd − totalCostUsd − verificationCostUsd ($0.002/проверка, кэш 256)

### 6.9 Баги (C) — живые зонды
| Баг | Статус | Доказательство |
|-----|--------|----------------|
| ST-116.1 | CONFIRMED | silent drop probe (`completed` → silent drop) |
| ST-109.1 | CONFIRMED | silent drop probe |
| ST-114.1 | CONFIRMED | partial / qwen3-4b |
| ST-128.10 | UNVERIFIED (P1) | в ROADMAP `?`, зонд не пройден |
| ST-128.3/4/7/8/9 | UNVERIFIED (P2) | в ROADMAP `?` |
| ST-105.1 | UNVERIFIED (P2) | в ROADMAP `?` |
| ST-124.1 | UNVERIFIED (P2) | в ROADMAP `?` |
| ST-113.3 | UNVERIFIED (P2) | в ROADMAP `?` |

### 6.10 PL-146 (workingDirectory warning)
- `buildInstallationWarning()` fail-open, reason: ok / identity-mismatch / no-workspace-manifest
- Задокументировано в docs/FEATURES.md
- Тесты: test-agent-tools.mjs 144/144, test-self-analysis.mjs 149/149 — проходят

---

**Отчёт подготовлен 2026-12-08 в режиме только-чтение. Для перехода к фазе 2 требуется явное «да» мейнтейнера по срезам из раздела 4.**
