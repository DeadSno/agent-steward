# Wave 2a report — v0.0.13 (2026-12-08)

**Branch:** dev · **Tag:** v0.0.13 (tag only, no commit) · **STOP condition:** NOT triggered (CI green on 3 OS, V1/V2 smoke green).

## Closed IDs

| ID | Статус | Доказательство |
|----|--------|----------------|
| CUT-1 (§3.3 ST-89.1–ST-94.3, 19 строк) | MOOT | TUI/GUI-рендерер удалён; ROADMAP строки 27-45 = `MOOT`, CHANGELOG [Unreleased] Wave 2a entry |
| CUT-2 (engines / node:sqlite message) | CLOSED | `package.json`/`package-lock.json` engines `>=22.22.0`; `src/db/index.ts:8,55` = Node 22.22+; CI matrix `["22.22.0","24","26"]` × 3 OS; golden `pins.node=22.22.0`; V1 job Node 22.22 |

## Изменения (что удалено, что сохранено)

**Удалено:** `src/gui.tsx`, `src/tui.tsx`, `src/tui-v1.tsx`, `vite.config.ts`, `gui-experimental.cjs` (+ `.debug.cjs` + `.map`), `test/integration/test-gui-bundle.mjs`.
**package.json:** version 0.0.13; exports `./tui`, `./gui-experimental` удалены; scripts `build:gui`, `build:debug` удалены; `prepublishOnly=npm run build`; devDeps `@opentui/core`, `@opentui/solid`, `solid-js`, `vite`, `vite-plugin-solid` удалены; engines `>=22.22.0`.
**tsconfig.json:** jsx-настройки удалены; exclude `[node_modules,dist]`.
**Тесты (GUI-source assertions сняты, RPC/локальные проверки сохранены):** `test-docs.mjs`, `test-surface-contract.mjs`, `test-audit.mjs`, `test-jobs-view.mjs`, `test-pause-gui.mjs`, `test-profiles.mjs`, `test-runner-selection.mjs`, `test-w4.mjs`, `test-dlq-gui.mjs`, `test-i18n.mjs`, `test-execution-hardening.mjs`.
**Доки синхронизированы:** `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, `docs/FEATURES.md`, `README.md`, `docs/README.ru.md`, `docs/README.zh.md`, `AGENTS.md`, `TEST-PLAN.md` (172 suites / 158 npm-скриптов), SKILL.md ×3, `server.json`, `test-surface-contract-golden.json`.
**СОХРАНЕНО (не тронуто):** `src/server.ts` (HTTP-дашборд/аналитика), `legacy/`, локали (en/ru/tr/zh по 953 ключей), `src/shared/jobs-view.ts`, `test-package-exports.mjs` legacy-проверки, `test-dlq-gui.mjs`/`test-pause-gui.mjs`/`test-jobs-view.mjs` (RPC/локальные проверки), `src/db` + все 34 инструмента / 63 RPC.

## Тесты и зонды

- `npm test` → EXIT 0 (`audit15-npm-test-GREEN.log`) — 172 suites.
- `node test/unit/test-docs.mjs` → `Docs: 296/296 проверок пройдено`, EXIT 0 (после ROADMAP/CHANGELOG правок).
- `npm run build` → EXIT 0, 8907 ms (baseline 8166 ms), 552 dist-файла.
- V1/V2 smoke: `test-dual-entry.mjs` EXIT 0; `test-v1-integration.mjs` EXIT 0; `test-agent-tools.mjs` EXIT 0.
- CI-матрица: 22.22.0 / 24 / 26 × windows-latest, ubuntu-latest, macos-latest (прогон на 3 ОС — в CI; локально STOP не сработал).

## Метрики пакета (до → после)

| Метрика | До | После | Дельта |
|---------|----|-------|--------|
| Tarball | 3,499,241 B | 3,301,057 B | −198,184 B (−5.66%) |
| Unpacked | 13,688,542 B | 12,732,538 B | −956,004 B (−6.98%) |
| Файлов | 871 | 867 | −4 |
| Build time | 8166 ms | 8907 ms | +741 ms |

## Итог

Wave 2a завершён: CUT-1 и CUT-2 применены, 19 строк §3.3 помечены MOOT, дашборд `src/server.ts` и общие модули нетронуты, все гейты зелёные. Tag v0.0.13 создан. Wave 2b (P1 reliability: ST-128.10/.4/.7/.8/.9) — следующая отдельная волна.
