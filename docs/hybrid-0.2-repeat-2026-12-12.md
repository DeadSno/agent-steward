# Hybrid Bench HYB-0.1 (2026-12-12T18:32:21.510Z)

Формат: `agent-steward.report.hybrid-bench` v1.0, schemaVersion 1. Корпус: 6 задач (3 RU), классы: docs, patch, read-only, test-fix, triage.

## Руки на одном корпусе

| Рука | Задач | Принято | Pass rate | First-pass | Сред. полная стоимость принятого, $ | Cost known/unknown accepted | p50 до принятого, ms | p95 до принятого, ms | Попыток |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| always-local | 6 | 5 | 83.3% | 83.3% | 1 | 1/4 | 53955 | 105550 | 6 |
| always-cloud | 6 | 0 | 0% | 0% | — | 0/0 | — | — | 6 |
| router | 6 | 3 | 50% | 50% | — | 0/3 | 59079 | 74028 | 9 |

## Удержание vs always-cloud и экономия полной стоимости

- router: retention —, экономия полной стоимости —
- always-local-fit: retention —, экономия полной стоимости —
- База: always-cloud принято 0/6 задач; парных задач в данных: 6.

## Причины эскалации (попытки без gate-pass)

| Рука | stable-fail | flake | infra | ctx_overflow | tool-invalid | unknown |
|---|---:|---:|---:|---:|---:|---:|
| always-local | 0 | 0 | 1 | 0 | 0 | 0 |
| always-cloud | 0 | 0 | 6 | 0 | 0 | 0 |
| router | 0 | 0 | 6 | 0 | 0 | 0 |

## По классам

| Класс | Рука | Задач | Принято | Pass rate | First-pass |
|---|---|---:|---:|---:|---:|
| docs | always-cloud | 1 | 0 | 0% | 0% |
| docs | always-local | 1 | 1 | 100% | 100% |
| docs | router | 1 | 0 | 0% | 0% |
| patch | always-cloud | 2 | 0 | 0% | 0% |
| patch | always-local | 2 | 2 | 100% | 100% |
| patch | router | 2 | 1 | 50% | 50% |
| read-only | always-cloud | 1 | 0 | 0% | 0% |
| read-only | always-local | 1 | 0 | 0% | 0% |
| read-only | router | 1 | 1 | 100% | 100% |
| test-fix | always-cloud | 1 | 0 | 0% | 0% |
| test-fix | always-local | 1 | 1 | 100% | 100% |
| test-fix | router | 1 | 0 | 0% | 0% |
| triage | always-cloud | 1 | 0 | 0% | 0% |
| triage | always-local | 1 | 1 | 100% | 100% |
| triage | router | 1 | 1 | 100% | 100% |

## Методика

- Принятый артефакт пары (рука, задача) — первая попытка с gatePassed=true; попытки после принятия в стоимость не входят.
- Полная стоимость принятого артефакта суммирует все попытки до принятой включительно (double-pay эскалации включён); любой costUsd=null в цепочке даёт полную стоимость null, известная часть видна отдельно — молчаливое $0 запрещено.
- Retention vs always-cloud — парная: среди задач, принятых always-cloud, доля также принятых сравниваемой рукой; знаменатели печатаются рядом.
- p50/p95 времени до принятого артефакта считаются только по принятым задачам с известной длительностью; пустой агрегат — null, не 0.
- Причины эскалации классифицируются classifyEscalationReason по наблюдаемым сигналам попытки (HYB-0.1); нормализация usage/cost по харнессам — HYB-0.3.
