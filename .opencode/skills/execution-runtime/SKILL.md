---
name: Execution Runtime
description: Исполнение задач agent-steward — ps/bash-обёртки, блокировки и сессии, watchdog, инвокеры и резолв бинарей, миссии и делегирование, loop-guards. Триггеры: execution, wrapper, watchdog, invoker, mission, делегирование, loop guard, зависание задачи.
project: agent-steward
---

# Execution Runtime — agent-steward

Механика запуска: как задача становится процессом, как процесс
наблюдается, ограничивается и завершается, и как миссии делегируют
шаги исполнителям. Durable-семантика (журнал, лизы, DLQ) живёт
в `durable-ops`; здесь — процессная механика поверх неё.

## Где что лежит

- Обёртки: `src/core/ps-wrapper.ts` (PowerShell), bash-путь в ядре;
  маркеры сессии и прогресса переживают kill дерева процессов.
- Блокировки и сессии: `src/core/lock.ts`, `src/core/session.ts`,
  `src/core/record-history.ts`.
- Инвокеры: `src/invokers/agent-invoker.ts` (резолв бинарей и префиксов
  команд по харнессам), `generic-http-invoker.ts`, `tool-policy.ts`,
  `usage-parser.ts` (structured usage на входе учёта).
- Миссии: `src/core/mission.ts` — декомпозиция в шаги/роли, передача
  контекста между исполнителями, понижение `success` в `partial`
  при недостающих ожидаемых артефактах.

## Инварианты

1. Убийство по таймауту убивает дерево процессов целиком, а не только
   родителя: осиротевший потомок с живым локом — дефект обёртки.
2. Loop-guard включён по умолчанию на всех путях инвока: invoke без
   явной опции абортит петлю по дефолтному лимиту, а не жжёт бюджет
   до timeout (регрессия CR-18 стережётся сюитой инвокеров).
3. Сторож прогресса отличает медленный живой запуск от мёртвого:
   маркеры прогресса, а не только возраст процесса; ложное убийство
   дорогого запуска хуже ложного ожидания дешёвого.
4. Бинарь и префикс команды резолвятся явно под платформу и версию
   харнесса; автоопределение — fallback с диагностикой, не молчаливый путь.
5. Невалидный JSON аргументов и пустой ответ исполнителя — детектируемые
   исходы с причиной, а не «успех с пустым результатом».

## Проверка изменений

- `node test/integration/test-execution-pipeline.mjs` — конвейер исполнения.
- `node test/integration/test-ps-watchdog.mjs` — сторож и маркеры.
- `node test/integration/test-session-continuity.mjs` — сессии и локали.
- `node test/integration/test-crash-recovery.mjs`, `test-stale-lock`, `test-lock-format`.
- `node test/integration/test-invokers.mjs` — инвокеры и loop-guards.
- `node test/integration/test-mission-run.mjs` — миссии end-to-end.
- Физическая проба свежим процессом: долгоживущий процесс сессии
  держит старый код и доказательством не является.
