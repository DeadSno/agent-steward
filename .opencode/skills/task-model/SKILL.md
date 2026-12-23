---
name: Task Model
description: Модель задач agent-steward — жизненный цикл CRUD, DAG-зависимости, matrix fan-out, триггеры по событиям, профили и workspace, шаблоны и перенос, pipeline-as-code. Триггеры: task lifecycle, DAG, matrix, trigger, профиль, workspace, шаблон, pipeline, dependsOn.
project: agent-steward
---

# Task Model — agent-steward

Семантика задач поверх ОС-бэкендов: создание и жизненный цикл, связи
между задачами, fan-out по workspace, события-триггеры, профили,
шаблоны и декларативный pipeline. Регистрация в ОС — зона
`scheduler-backends`; механика запуска процессов — `execution-runtime`.

## Где что лежит

- Ядро расписаний: `src/core/cron.ts` (чистая cron-математика; перенесено из
  schedule-v2.ts, one-shot.ts и cron-to-schtasks.ts, удалённых в SCOPE-3);
  репозиторий задач `src/db/tasks-repo.ts`.
- DAG: поля `dependsOn`/`nextTaskOnSuccess`/`nextTaskOnError`,
  `src/core/dry-run.ts` — предпроверка без запуска.
- Matrix: `src/core/matrix.ts` — fan-out по workspace, жизненный цикл
  дочерних задач и уборка осиротевших результатов.
- Триггеры: src/core/file-watcher.ts, src/core/git-trigger.ts (удалены в SCOPE-3),
  `src/core/glob.ts`, webhook-хук в src/server.ts (удалён в SCOPE-3), `emit_event`.
- Профили и workspace: `src/profiles.ts`, `src/workspaces.ts` —
  изоляция профилей друг от друга обязательна.
- Шаблоны и перенос: src/templates.ts (удалён в SCOPE-3), `src/task-transfer.ts`.
- Pipeline-as-code: `src/core/pipeline-*.ts` — validate/apply/export,
  конфиг `opencode.pipeline.yaml`, сабпат `./router` для открытого spec.

## Инварианты

1. Имя задачи — ключ поверхности: лимиты и коллизии имён проверяются на
   входе, переименование не должно молча ломать ссылки DAG и триггеров.
2. DAG без циклов: цикл или висячая зависимость отклоняется на
   preflight/dry-run, а не зависает в ожидании несуществующего события.
3. Matrix-дочерние задачи имеют владельца и срок: отмена родителя
   останавливает fan-out, осиротевшие результаты убираются штатно.
4. Триггер по файлу/git не срабатывает от собственных артефактов запуска:
   дедупликация событий обязательна, иначе задача запускает сама себя.
5. Профиль не протекает: задача одного профиля не видит workspace,
   секреты и историю другого (граница: секреты — `plugin-security-review`).
6. Шаблон и перенос не теряют привязки: зависимости DAG, триггеры
   и профиль задачи сохраняются или отклоняются явно при импорте.
7. Pipeline-apply к существующей базе задач идемпотентен в пределах
   заявленной семантики: повторный apply не плодит дубли задач.

## Проверка изменений

- Жизненный цикл: `test-task-status`, `test-task-name-limit`, `test-task-name-collision` (test/integration), `test-validation` (test/unit).
- DAG: `node test/integration/test-dag.mjs`, `test-dag-latest-history`, `test-dry-run`, `test-retry-counter`.
- Matrix: `node test/integration/test-matrix.mjs`, `test-matrix-lifecycle`, `test-matrix-sync`.
- Триггеры: `node test/integration/test-git-trigger.mjs`, `test-watch-paths`, `test-integrations`; `node test/unit/test-glob.mjs`.
- Профили/workspace: `test-profiles`, `test-workspaces`, `test-profile-isolation`, `test-delete-profile`.
- Pipeline: `node test/unit/test-pipeline.mjs`, `test-open-spec`, `test-router` (сабпат `./router`).
