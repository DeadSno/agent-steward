---
name: Observability Usage
description: Наблюдаемость и учёт agent-steward — история и метрики, аналитика usage/cost, structured log, OTel/Prometheus, аудит-лог как данные, self_analysis и report_bug. Триггеры: observability, metrics, analytics, usage, cost, OTel, Prometheus, self_analysis, report_bug, история.
project: agent-steward
---

# Observability Usage — agent-steward

Данные о работе плагина: что запускалось, сколько стоило, что упало
и почему, и как пользователь сообщает о проблеме. Рендер этих данных
в дашборде — `dashboard-gui`; security-инварианты аудита —
`plugin-security-review`; здесь — корректность самих данных.

## Где что лежит

- История и метрики: `src/db/history-repo.ts`, `src/db/metrics-repo.ts`,
  `src/core/analytics.ts`; запись истории — `src/core/record-history.ts`.
- Наблюдаемость: `src/core/structured-log.ts`, src/core/otel.ts (удалён в SCOPE-3),
  src/core/prometheus.ts (удалён в SCOPE-3) — включаются переменными окружения процесса,
  отдельного MCP-инструмента под них нет.
- Аудит как данные: `src/core/audit.ts`, журнал действий инструментов.
- Обратная связь: src/core/feedback.ts (удалён в SCOPE-3), `report_bug`, `self_analysis`
  в `src/index.ts` — диагностика с приложенными метриками к отчёту.

## Инварианты

1. Unknown ≠ 0: отсутствующий usage или стоимость пишется как
   неизвестное значение; структурный ноль допустим только там, где
   источник его доказал (граница: `token-economy`).
2. Инструменты аналитики зависят от профиля: в стандартном профиле
   часть метрик недоступна — вывод «инструмент сломан» делается только
   после проверки профиля через `get_dashboard_info` (ST-79.1).
3. Запись истории атомарна с итогом запуска: прогон без записи или
   запись без прогона — расхождение счётчиков, повод для проверки
   обёртки и рекордера (`execution-runtime`), а не правка статистики.
4. Экспорт истории (csv/json) не меняет и не усекает источник:
   выгрузка — чтение, retention — отдельная явная операция.
5. `report_bug` прикладывает диагностику, а не сырые логи с секретами:
   состав приложения проверяется перед отправкой (граница:
   `plugin-security-review`, `cyberaudit`).

## Проверка изменений

- `node test/unit/test-metrics.mjs` — метрики и счётчики.
- `node test/integration/test-retention.mjs` — жизненный цикл истории.
- `node test/unit/test-history-load.mjs` — загрузка истории.
- `node test/integration/test-usage-from-log.mjs` — usage из логовых путей.
- `node test/integration/test-audit.mjs`, `node test/integration/test-self-analysis.mjs`.
- `node test/integration/test-feedback.mjs` — отчёт о баге end-to-end.
- Сверка счётчиков дашборда с историей свежим процессом.
