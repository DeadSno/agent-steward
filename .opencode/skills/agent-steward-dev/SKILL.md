---
name: Agent Steward Dev
description: Use when changing code in the agent-steward plugin repository — architecture map, build/test commands, module-to-test mapping, worktree lifecycle, durable layer, i18n and release artifacts. Use instead of generic web-search guessing.
project: agent-steward
---

# Agent Steward Dev

Репозиторий: плагин OpenCode для шедулинга и оркестрации (V1 ≥1.18.29 + V2). Стек:
TypeScript strict/ESM, Node ≥22.22 (`engines.node`; `node:sqlite`/WAL and chokidar 6 need 22.22+, `@opentui/core` removed in CUT-1), zod 4, yaml, iconv-lite;
`@opencode/plugin ^2.2.7` + `@opencode/schema` (V2), `@opencode-ai/plugin 1.19.6` (V1-типы);
дашборд — в src/server.ts (удалён в SCOPE-3) (рендереры `gui.tsx`/`tui.tsx` и `@opentui/core` удалены в CUT-1/CUT-2); SQLite `scheduler.db`, `SCHEMA_VERSION=22`;
бэкенды ОС — `schtasks` / `crontab` / `launchd`; локали `locales/{ru,en,zh,tr}.json`.

## Что где лежит

- `src/index.ts` — `Plugin.define`, ~13 agent tools и встроенного скилла (RPC удалён в SCOPE-3).
- `src/core/*` — scheduler (Windows/POSIX/mac, cron↔schtasks, at-fallback), guard, matrix,
  worktree, execution, recovery, router/capability, notifications, triage, secrets.
- `src/core/router/*`, `src/core/model-profile.ts` — гибридный роутинг и локальные модели
  (классы задач, бюджеты контекста, bandit); измеряется bench-скриптами, не мнением.
- `src/invokers/*` — инвокеры харнессов (opencode, ACP, CLI) и обёртки запуска.
- `src/db/*` — схема/миграции, durable runs, DLQ, run journal, step idempotency.
- src/rpc.ts (удалён в SCOPE-3) — `Rpc.define` контракт сервер↔дашборд; src/server.ts (удалён в SCOPE-3) — HTTP + дашборд.
- `src/skill.ts` — загрузчик встроенного скилла из `skills/scheduled-job-best-practices`.

## Команды

`npm run build` (tsc + d.ts) → `npm run lint` (ESLint: `src/`, `test/**/*.mjs`, `scripts/**/*.mjs`; Prettier: `src/`; TI-17) → `npm test` (сюиты `test-*.mjs` против `dist/`; счётчики не хардкодить — единственный источник `node test/unit/test-docs.mjs`, PL-44).
Быстрее: `npm run test:parallel`. Локали: `npm run test:en`, `test:zh`, `test:tr`,
`test:i18n`. Мета-гейты: `node test/unit/test-docs.mjs`, `node test/integration/test-workflows.mjs`,
`node test/integration/test-package-exports.mjs`. Стресс: `npm run test:chaos`, `npm run bench:local`.
Тесты изолированы через `OPENCODE_SCHEDULER_HOME` — не трогают реальные данные ОС.

## Маппинг правка → проверка

| Правка | Обязательные тесты |
|---|---|
| `src/core/scheduler/*`, cron, schtasks, launchd, at | `test:cron-to-schtasks`, `test:schtasks-*`, `test:mac-*`, `test:at-*`, `test:posix-e2e` |
| `src/core/worktree*`, guard, W-1…W-4 | `test:worktree`, `test:guards`, `test:w4` |
| `src/db/*`, SCHEMA_VERSION | `test:run-*`, `test:step-idempotency`, `test:run-dlq`, nightly chaos |
| i18n / locales / строки дашборда | `test:i18n`, `test:en`, `test:zh`, `test:tr` (все четыре локали обязаны совпадать) |
| Дашборд / RPC | `test:dashboard`, `test:dashboard-dag`, `test:dashboard-json`, `test:dashboard-xss`; browser-smoke в CI нет (TI-18) — ручная проверка на dev-сервере |
| permissions / secrets / audit | `test:permissions-policy`, `test:secrets`, `test:audit` |
| docs / README / CHANGELOG | `test:docs`, `test:workflows` |

## Правила

- Новый модуль в `src/core` → новый `test-*.mjs`. Изменение без теста не принимается.
- Миграции БД аддитивные/идемпотентные; смена `SCHEMA_VERSION` → обновить текст в `docs/ARCHITECTURE.md`
  (проверяет `test-docs`).
- Не ломать dual-export `setup`/`server`; V2-only вызовы в общем коде — только с правкой
  `docs/COMPATIBILITY.md`.
- Не редактировать вручную `dist/`, `gui-experimental.cjs`, `legacy/gui-experimental.cjs`.
- Публикация: только `git tag vX.Y.Z` → `.github/workflows/release.yml`; локально —
  `npm pack --dry-run`. `npm publish` из рабочей машины не делать.
- Git: для agent-steward каноничен shell `git` в `C:\agent-steward`. Глобальный git-MCP
  может быть запинен (`--repository`) на чужой репозиторий (CR-29) — перед доверием
  проверять его repository-адрес (`opencode mcp list` / конфиг сервера); при сомнении
  использовать shell `git`.
- Внешнее тулинг-окружение (TI-16, физическая проверка 2026-12-15): перед доверием к
  внешним инструментам сверять `opencode mcp list` (connected) и запиненные версии в
  `~/.config/opencode/opencode.jsonc`: `@tarquinen/opencode-dcp@3.2.1`,
  `@playwright/mcp@0.0.87`; git-MCP удалён (CR-29), каноничен shell `git`. Context7 —
  удалённый `https://mcp.context7.com/mcp` без версионного пина: это осознанная
  граница (у сервиса нет локального рычага версии), библиотеку фиксировать явно
  через resolve (`/anomalyco/opencode`, `/websites/opencode_ai_plugins`) и не
  считать «latest» стабильным. `@latest` в конфиге не оставлять без причины.
- codebase-memory (граф кода): перед графозависимым аудитом/ревью проверить
  `list_projects` (взять фактическое имя проекта из ответа, не угадывать) и `index_status`;
  проекта нет или статус не `ready` → `index_repository` с `repo_path=C:\agent-steward`,
  `mode=fast` (только отфильтрованное дерево; `moderate` добавляет семантику,
  `full` — всё дерево с семантикой: moderate/full только когда не хватает семантических
  связей графа). После структурных правок (новые/удалённые модули, переименования)
  переиндексировать `fast` до доверия графу. `parse_partial` в статусе — для этих
  файлов/диапазонов предпочитать grep; `not_indexed` по gitignore/skip-листам
  (`dist`, `node_modules`, `.git` и т.п.) — by design, не ошибка. `.cbmignore` в репозитории
  нет (решение 2026-12-14, CR-30): заводить только если проверка покрытия покажет шум
  от деревьев docs/ и locales в графовых запросах.
- Покрытие индекса — best-effort сигнал: `check_index_coverage` с `no_recorded_issue`/
  `not_tracked` НЕ доказывает полноту графа; цитируемые пути перед выводом сверять
  чтением исходника. ADR в проекте не ведётся (`adr_present: false` при индексации);
  источник истины по архитектуре — `docs/ARCHITECTURE.md`, `manage_adr` опционален.
- CI: 3 ОС × Node 22.22/24/26 (ST-142.7: macOS 24/26 возвращены перед v0.1.2; отмены очередью
  раннеров — не падения тестов), lint, en/zh/tr, `compat-v1`, `compat-v2`, `shim-smoke`, `lockfile-drift`.

## Важная оговорка про доки

`Known limitations (execution)` в `docs/ARCHITECTURE.md` может отставать от
закрытых B1.x-фиксов — при ревью проверять фактом по коду, а не верить тексту. Утверждение
«Secrets are not encrypted» в `docs/FEATURES.md` уже исправлено: сейчас там описан
AES-256-GCM (см. CHANGELOG). Актуальные счётчики в скиллы и доки не хардкодить:
единственный источник — `node test/unit/test-docs.mjs` (PL-44 сверяет числа в SKILL.md
с кодом и падает на расхождении).
