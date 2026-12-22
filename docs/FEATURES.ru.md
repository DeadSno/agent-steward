# Возможности

Переводы: [English](FEATURES.md) · [Русский](FEATURES.ru.md) · [中文](FEATURES.zh.md) · [Türkçe](FEATURES.tr.md)

Страница разделяет **целевой продукт** после пивота 22.12.2026 (верифицированное делегирование сабагентам на Hybrid Gate Router) и **текущую легаси-поверхность 0.1.5**. План этапов — [VISION-SCOPE.md](../VISION-SCOPE.md) §11 и [ROADMAP.md](../ROADMAP.md) §1.5.

- [Целевые возможности (верифицированное делегирование)](#целевые-возможности-верифицированное-делегирование)
- [Делегирование и оркестрация](#делегирование-и-оркестрация)
- [Гейты, безопасность и durable-исполнение](#гейты-безопасность-и-durable-исполнение)
- [Роутинг, локальный AI и экономика](#роутинг-локальный-ai-и-экономика)
- [Оставить / заморозить / убрать](#оставить-заморозить-убрать)
- [Текущая поверхность 0.1.5 (граница честности)](#текущая-поверхность-015-граница-честности)
- [Матрица конфига и ограничения](#матрица-конфига-и-ограничения)
- [Документация и следующие шаги](#документация-и-следующие-шаги)

## Целевые возможности (верифицированное делегирование)

Главный агент делегирует ограниченную задачу; оркестратор маршрутизирует её исполнителю/модели; попытка идёт в изоляции; объективный Quality Gate решает; устойчивый провал эскалируется с артефактом (diff + gate-лог + падающие тесты, fix-not-redo); тот же гейт перепроверяет; вердикт и полная стоимость попадают в леджер и учат карту способностей.

OpenCode — один исполнитель, а не дом продукта. MCP — основная универсальная точка входа, с тонкими CLI, `./core` и адаптером OpenCode над тем же ядром.

## Делегирование и оркестрация

- Контракт ограниченного делегирования: цель, область, критерий приёмки, бюджет.
- Ad-hoc запуски от главного агента (без регистрации в ОС), DAG и pipeline-as-code, матричный fan-out с overrides и агрегатором.
- Жизненный цикл миссии и durable-журнал прогонов; в цели `get_run` / `list_runs` заменяют легаси-инструменты истории/логов.
- Workspace и изолированные worktree на каждую попытку.

## Гейты, безопасность и durable-исполнение

- Объективные Quality Gates: тесты, схема, diff-check, семантические проверки; никакого самоподтверждённого успеха.
- Целостность гейта fail-closed: снимки и маски файлов ловят подмену; подозрительный pass помечается `partial` и не принимается молча.
- Эскалация по артефакту: следующая попытка чинит ограниченный diff по gate-логу и падающим тестам.
- Write-scope guard, изоляция worktree, отложенные внешние эффекты, tamper-evident леджер.
- Durable-слой: журнал, лизы, идемпотентность, DLQ, восстановление после падения; SQLite с аддитивными миграциями (`SCHEMA_VERSION=22` в 0.1.5).
- Секреты передаются ссылками и не попадают в промпты, логи и артефакты.
- Правила безопасности применяются до исполнения через политику риска; критичные решения остаются за человеком.

## Роутинг, локальный AI и экономика

- Hybrid Gate Router: L1 детерминированные правила → L2 карта способностей → L3 только shadow-подсказки.
- Router v2 enforce, flywheel и обучение LoRA **заморожены**; роутинг по умолчанию от них не зависит.
- Local Lab routing: probe, setup и status для локальных моделей (Ollama/LM Studio), эксперименты Local Lab и честная отчётность по латентности/экономике.
- Оставленные исполнители: тонкий OpenCode, Claude Code, Codex, generic HTTP (DeepSeek/GigaChat/OpenAI-совместимые) и локальные Ollama/LM Studio.
- Бюджеты, spend caps, учёт полной стоимости, леджер net-экономии (`get_usage` в цели; `get_metrics` / `get_analytics` — легаси-имена).
- Честные числа: пустой usage — неизвестно, а не ноль; экономия — оценка с методикой, а не обещание.

## Оставить / заморозить / убрать

- **Оставить:** делегирование/оркестрация/DAG/матрица, worktree + guard + durable-слой, инвокеры/адаптеры, объективные гейты + integrity, эскалация по артефакту, роутер L1/L2/L3 (v2 только shadow), бюджеты/леджер, Local Lab routing, MCP основной + CLI + `./core` + тонкий адаптер OpenCode, аддитивные миграции SQLite, EN+RU документация, CI на трёх ОС и chaos.
- **Заморозить:** Router v2 enforce/flywheel/LoRA (`dataset-export.ts`, `lora-capability.ts`, `ab-local.ts`, `agents-advanced.ts`, `calibration-apply.ts`), docker/ssh-раннеры (`runner-docker.ts`, `runner-ssh.ts`), адаптеры `cursor-cli` / `acp` / `dsh-headless`, cross-run memory; replay/inspector — только опциональный CLI-lite.
- **Убрать на SCOPE-2…SCOPE-4:** планировщик ОС и триггеры, дашборд/RPC/i18n/UI локалей/сайт/листинги/посты, уведомления/апрувы/триаж/рецепты/verified-chat/scaffold/feedback/профили/шаблоны/перенос, аналитическую периферию; инструменты 37 → 13–15.
- Целевая документация EN+RU; zh/tr заморожены и выходят из обязательного locale-гейта на SCOPE-3.

## Текущая поверхность 0.1.5 (граница честности)

Релиз 0.1.5 пока регистрирует **37 инструментов агента** и **65 RPC-методов** на схеме 22. Текущий реестр:

`schedule_task`, `list_tasks`, `update_task`, `schedule_advanced`, `update_advanced`, `delete_task`, `run_task_now`, `pause_task`, `resume_task`, `get_history`, `get_task_logs`, `backup_db`, `restore_db`, `dry_run`, `manage_workspaces`, `matrix_control`, `get_metrics`, `get_analytics`, `self_analysis`, `manage_settings`, `manage_routing`, `list_approvals`, `decide_approval`, `manage_local_ai`, `manage_templates`, `manage_profiles`, `transfer_tasks`, `send_notification`, `report_bug`, `get_dashboard_info`, `cleanup_history`, `manage_secrets`, `get_audit_log`, `pipeline_validate`, `pipeline_apply`, `pipeline_export`, `emit_event`.

Легаси-поверхности ещё присутствуют до своих этапов: планировщик ОС/триггеры, дашборд и HTTP RPC, уведомления/апрувы/триаж, побочные продукты (UI рецептов, verified chat, scaffold) и аналитика. Карта keep/remove по инструментам — в [TOOLS.md](TOOLS.md). Ядро проверяемого делегирования и Local Lab routing сохраняются; легаси локальный triage удаляется.

## Матрица конфига и ограничения

Поверхность конфигурации pipeline включает `strategy`, `failureMode`, `concurrency`, `overrides`, `createAggregator` и `aggregation`:

```jsonc
{
  "strategy": "local-first",
  "failureMode": "fail-closed",
  "concurrency": 2,
  "overrides": { "workspace": "repo-b" },
  "createAggregator": true,
  "aggregation": "partial"
}
```

Ограничения и не-цели:

- **No one-shot** для открытой работы: делегирование — для ограниченных проверяемых задач.
- Гейты `restrict the agent process` и права workspace; они не защищают ОС хоста и не доказывают безопасность произвольного кода.
- Durable/лизы — локальный runtime, не распределённый консенсус.
- `session continuity` между разными процессами хоста ядром не обещается; источник правды — durable-журнал.
- Строка леджера с отсутствующим usage/стоимостью остаётся неизвестной и исключается из заявлений.
- Замороженные функции не поддерживаются как дефолт; их включение — явный экспериментальный путь вне целевого KPI.

## Документация и следующие шаги

- [ARCHITECTURE.md](ARCHITECTURE.md) — целевые модули и граница 0.1.5.
- [TOOLS.md](TOOLS.md) — 37 текущих инструментов → 13–15 целевых.
- [ROUTER.md](ROUTER.md) · [LOCAL-AI.md](LOCAL-AI.md) · [SAFETY.md](SAFETY.md) · [PIPELINE.md](PIPELINE.md).
- [ROADMAP.md](../ROADMAP.md) — открытая очередь SCOPE-2…SCOPE-5; [ROADMAP-STRATEGY.md](../ROADMAP-STRATEGY.md) — KPI и риски.
