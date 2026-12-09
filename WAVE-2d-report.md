# WAVE-2d — доказательства и витрина

ID: `W2D-20261209`. Дата: 09.12.2026. Ветка `dev`, версия `0.0.13`, тег и `npm publish` не создаются.

STOP-условия: красный CI на 3 ОС, красный doc-gate, сломанный V1/V2 smoke. Статус проверок — ниже в таблице.

## 0. Сверка и уточнения (процесс-коммит)

- **Очередь §1.** Ожидание: 16 строк, все P2 — ST-128.2, ST-102.2, ST-104.2, ST-112.3, ST-105.1, ST-114.5, ST-113.3, ST-124.1, ST-111.2, ST-111.3, ST-128.3, ST-128.6, ST-120.3, ST-104.3, B-2, ST-95.1. Факт до правки (09.12.2026, `ROADMAP.md`): 15 строк, все P2; отсутствует B-2, лишних нет. Расхождение зафиксировано в `CHANGELOG.md`; в том же коммите добавлена строка 15 (B-2), ST-95.1 стала строкой 16, счётчик 15→16 и карта блоков 14–15→14–16 синхронизированы.
- **ST-121.2.** Пути записи `capability_map`: execution (`src/core/execution.ts` — `capabilityRouterLearn()` 1575/2576/2651, `recordGateVerdict()` 1586 → `src/db/capability-repo.ts:694` → `recordCapabilityOutcome()` 737–747) и зарегистрированный/OS-прогон (`src/core/record-history.ts:481` → тот же `recordGateVerdict()`). Оба проходят `requireTaskType()` (`capability-repo.ts:151–156`, вызовы 243/316/710); legacy `task_type=NULL` идут только в ledger. Выборка live-БД 09.12.2026: `gate_outcomes`=402 (400 `NULL`, 2 `mission`), `capability_map` = 1 строка `('mission','ollama/mimo-v2.6:9b', runs_total=194, runs_passed=61, first_pass_count=61)`. Одна строка не означает «все 400 одной пары» — у 400 нет `task_type`. Решение мейнтейнера: гранулярность `(task_type, model)` оставлена осознанно, код не расширяется молча; расширение до `(task_type, model, trigger_kind, executor)` + миграция схемы — отдельное решение/задача. Профиль `default` и `mimo-v2.6` не тронуты.

## 1–5. Исполнение (заполняется по мере закрытия)

| Шаг | ID | Статус | Доказательство |
|---|---|---|---|
| B-2 методика | B-2 | ⬜ | `docs/SAVINGS.md`, регресс-тест согласованности history/runs/ledger за одно окно |
| Реальные прогоны | B-1/WAVE | ⬜ | ≥3 класса, ≥50 новых gate outcomes, A/B-таблица, weekly report |
| Бенчмарки | ST-95.1 | ⬜ | методика рядом, совпадающие периоды, дата/источник |
| Витрина | WAVE | ⬜ | README local-first, engines >=22.22, демо-путь |
| Выход | WAVE | ⬜ | `npm test` EXIT 0, doc-gate, CHANGELOG/ROADMAP sync, push |

## Проверки

Заполняется итоговыми протоколами с датой и Exit-кодом. Все зонды — во временных каталогах с cleanup.
