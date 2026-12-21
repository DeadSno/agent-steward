# agent-steward — инструкции для агента

Этот репозиторий — **плагин OpenCode** (V1 ≥1.18.29 и V2), а не сайт. Глобальные скиллы
`~/.config/opencode/skills` заточены под `brain-25-evidence` (pytest, `docs/data.json`, RU/EN
сайта) — не применяйте их проверки здесь. В репозитории есть локальные `.opencode/skills`,
они имеют приоритет над глобальными при совпадении ID.

## Стек и ограничения

- TypeScript, Node16/ESM, Node ≥22.22 (`engines.node`; `node:sqlite`/chokidar 6 need 22.22+, `@opentui/core` removed in CUT-1); `tsc` → `dist/`, GUI → Vite.
- V2: `Plugin.define`, точки входа `.` / `./tui` / `./gui-experimental` / `./rpc`; ключ конфига
  `plugins` (в V1 — `plugin`). Не ломать dual-export `setup`/`server`; V2-only вызовы в общем коде
  недопустимы без правки `docs/COMPATIBILITY.md` (следит `test-docs`).
- **LSP в V2 отсутствует**. Диагностика: `npm run lint`, `npm run build`, тесты. Не ищите
  LSP-инструменты и не добавляйте `lsp` в конфиг.
- Источник правды по API — <https://opencode.ai/docs/> (только V2). V1-доки — лишь для миграции.

## Команды

- `npm run build` — tsc с declaration-файлами; обязателен после правки TypeScript.
- `npm run lint` — eslint по `src/` + `test/**/*.mjs` + `scripts/**/*.mjs` (TI-17; mjs-правила только семантические, предупреждения не блокируют CI) и `prettier --check src` (ST-86.1: ESLint за семантикой, Prettier за форматированием); `npm run format` — `prettier --write src`, `npm run format:check` — только проверка.
- Дашборд собирается обычным `npm run build` (`src/server.ts` → `dist/`); отдельного GUI-бандла нет — CUT-1 удалил GUI-сборку и Vite, не возвращать без правки этого файла, TEST-PLAN и `test/unit/test-docs.mjs`.
- `npm test` — полный прогон (184 сюиты из 196 файлов `test-*.mjs`, 184 npm-скриптов `test*`, тесты идут против `dist/`); `npm run test:parallel` — быстрее; точечно — `npm run test:<name>`.
- `npm run test:en`, `npm run test:zh` — локали; `npm run test:i18n` — паритет ключей ru/en/zh/tr.
- `node test/unit/test-docs.mjs` — мета-гейт: сверка счётчиков tools/RPC, версии схемы, ключей конфига и доков; `node test/integration/test-workflows.mjs` — структура CI-воркфлоу.
- `npm run test:chaos` — nightly-проверки crash/kill-9; `npm pack --dry-run`, `node test/integration/test-package-exports.mjs` — целостность тарбола и `exports`.
- Публикация **только** через `git tag vX.Y.Z` → `.github/workflows/release.yml` (OIDC + provenance). Локальный `npm publish` не делать; `workflow_dispatch` = dry-run `npm pack`.
- Git: для этого репозитория каноничен shell `git` (`C:\agent-steward`). Глобальный git-MCP может быть запинен на чужой репозиторий (`brain-25-evidence`, CR-29) — не полагаться на него без проверки repository-адреса.
- Планирование задач: каноническая поверхность — tools плагина `schedule_task`/`update_task`/`list_tasks`/`run_task_now`; `automation.*` харнесса использовать только для внешних напоминаний и no-OS-фолбэка. В Code Mode мост открывает 8 из ~34 инструментов (ещё `get_history`, `get_task_logs`, `dry_run`, `get_dashboard_info`); профиль `core` скрывает `get_analytics`/`get_metrics`/`self_analysis` — перед диагностикой проверить `get_dashboard_info().toolProfile`; для полного реестра нужен перезапуск с `AGENT_STEWARD_TOOL_PROFILE=all` или MCP-адаптер (`src/mcp.ts` принудительно ставит `all`). `Unknown tool` в `core` — ожидаемое поведение профиля, не поломка (TI-14).

## Карта кода

- `src/index.ts` — `Plugin.define`, ~34 agent tools, регистрация RPC и встроенного скилла.
- `src/core/*` — scheduler (schtasks/cron/launchd), guard, matrix, worktree, execution, recovery.
- `src/db/*` — схема и миграции, durable runs, DLQ, journal; `SCHEMA_VERSION=22`, миграции аддитивные и идемпотентные.
- `src/rpc.ts` — контракт `Rpc.define` между сервером и GUI; `src/server.ts` — HTTP-сервер и рендер веб-дашборда.
- Durable-слой (leases, идемпотентность шагов, recovery, DLQ) — самое хрупкое место: правки требуют `test-run-*`, `test:worktree`, `test:guards`, `test:w4` и nightly chaos.
- `src/skill.ts` — загрузчик встроенного скилла из `skills/scheduled-job-best-practices`.

## Правила правок

- Правка `src/core/scheduler/*` → тесты schtasks / cron / mac / at-fallback.
- Правка `src/core/worktree*` → `npm run test:worktree`, `test:guards`, `test:w4`.
- Правка i18n → `test:i18n`, `test:en`, `test:zh`, `test:tr` (все четыре локали равноправны).
- Правка GUI/RPC → `test:dlq-gui`, `test:pause-gui`, `test:dashboard`, `test:dashboard-dag`, `test:dashboard-json`, `test:dashboard-xss`, `test:dashboard-trust` + ручной smoke в браузере (CI-смоука нет, TI-18).
- Новый модуль в `src/core` → новый `test-*.mjs` в корне.
- Задача в свежем worktree (W-1): сначала подготовить окружение — junction `node_modules` и `dist` из основного чек-аута через `cmd /c mklink /J` либо `npm ci` внутри worktree; иначе `npm run build` и `node test-*.mjs` падают (PL-109). Если `dist/` — junction, self-reference `agent-steward/*` резолвится по реальному пути и не находит зависимости в `node_modules` текущего worktree (QA-PORT-8): тест `test/integration/test-portability-exports.mjs` сам перезапускается с флагом `--preserve-symlinks` (или дайте worktree собственный `dist`). `npm pack` не упаковывает junction `dist/` (QA-PORT-9): публиковать только из чистого чек-аута, состав tarball проверяет CI.
- Не редактировать вручную `dist/`, `gui-experimental.cjs`, `legacy/gui-experimental.cjs` — это артефакты сборки.
- Коммиты: `type(scope): description` латиницей. CHANGELOG/ROADMAP обновлять в той же правке,
  если меняется поведение.
- Находки QA: сначала воспроизвести (мутация / реальный прогон), затем чинить. Формат строки:
  `<что>: <файл и проверка> — <P0|P1|P2>. Действие: <что сделать>`.
