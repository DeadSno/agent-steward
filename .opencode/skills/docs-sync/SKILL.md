---
name: Docs Sync (agent-steward)
description: Синхронизация документации плагина agent-steward — ARCHITECTURE, CONCEPT, FEATURES, PIPELINE, SAFETY, README, CHANGELOG, ROADMAP, локали и счётчики tools/RPC. Проверять после изменений API/поведения.
project: agent-steward
---

# Docs Sync — agent-steward

Локальная версия перекрывает глобальный `docs-sync` сайта brain-25-evidence
(его `CONVENTIONS.md` живёт в том репозитории — здесь не применим; глобальный
каталог скиллов отсоединён, TI-15).

## Что синхронизировать

| Изменение | Документы |
|---|---|
| Новый/удалённый tool или RPC метод | `README.md`, `docs/ARCHITECTURE.md`, `docs/FEATURES.md`, `TEST-PLAN.md` — счётчики сверяет `node test/unit/test-docs.mjs` |
| Схема БД / `SCHEMA_VERSION` | `docs/ARCHITECTURE.md` (текст версии обязателен для `test-docs`) |
| Поведение scheduler / gate / guard / worktree | `docs/PIPELINE.md`, `docs/SAFETY.md` |
| Совместимость V1/V2 | `docs/COMPATIBILITY.md` (разделы «Двойной экспорт» и «Связанные документы») |
| Локали | `locales/{ru,en,zh,tr}.json` — новый ключ во всех четырёх; `docs/README.ru.md`, `docs/README.zh.md`, `docs/README.tr.md` |
| Релиз | `CHANGELOG.md`, `package.json` version, `ROADMAP*.md` |

## Правила

- Приоритет факта: код → тесты → документы. Текст `Known limitations` может отставать от
  закрытых B1.x-фиксов; `docs/FEATURES.md` содержал ложное «Secrets are not encrypted».
- Актуальные счётчики (сверены с кодом 2026-12-21): **13** MCP-инструментов (`src/index.ts`),
  **65** RPC-методов (`SchedulerRpc.methods` в src/rpc.ts (удалён в SCOPE-3)), **133** наборов тестов
  (`npm test`). Числа приведены во всех документах к одним значениям. При сомнении не копировать из соседнего
  файла, а пересчитать по исходникам и прогнать `node test/unit/test-docs.mjs`.
- After правки: `node test/unit/test-docs.mjs`, `npm run test:i18n`, `node test/integration/test-package-exports.mjs`.

## Формат находки

`<файл>: <что расходится с кодом> — <P1|P2>. Действие: <обновить/сверить>`.
