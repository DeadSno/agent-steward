# Hybrid Bench HYB-0.1 (2026-12-20T12:57:42.643Z)

Формат: `agent-steward.report.hybrid-bench` v1.0, schemaVersion 1. Корпус: 8 задач (4 RU), классы: build, docs, patch, read-only, summary, test-fix, triage.

## Руки на одном корпусе

| Рука | Задач | Принято | Pass rate | First-pass | Сред. полная стоимость принятого, $ | Cost known/unknown accepted | p50 до принятого, ms | p95 до принятого, ms | Попыток |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| always-local | 8 | 7 | 87.5% | 87.5% | 0 | 7/0 | 139129 | 201344 | 8 |
| always-cloud | 8 | 8 | 100% | 100% | 0.0167 | 8/0 | 56665 | 108182 | 8 |
| router | 8 | 8 | 100% | 75% | 0.005747 | 8/0 | 203157 | 780973 | 10 |

## Удержание vs always-cloud и экономия полной стоимости

- router: retention 100%, экономия полной стоимости 65.6%
- always-local-fit: retention 87.5%, экономия полной стоимости 100%
- База: always-cloud принято 8/8 задач; парных задач в данных: 8.

## Причины эскалации (попытки без gate-pass)

| Рука | stable-fail | flake | infra | ctx_overflow | tool-invalid | token-budget | unknown |
|---|---:|---:|---:|---:|---:|---:|---:|
| always-local | 0 | 0 | 1 | 0 | 0 | 0 | 0 |
| always-cloud | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| router | 0 | 0 | 2 | 0 | 0 | 0 | 0 |

## По классам

| Класс | Рука | Задач | Принято | Pass rate | First-pass |
|---|---|---:|---:|---:|---:|
| build | always-cloud | 1 | 1 | 100% | 100% |
| build | always-local | 1 | 1 | 100% | 100% |
| build | router | 1 | 1 | 100% | 100% |
| docs | always-cloud | 1 | 1 | 100% | 100% |
| docs | always-local | 1 | 1 | 100% | 100% |
| docs | router | 1 | 1 | 100% | 100% |
| patch | always-cloud | 2 | 2 | 100% | 100% |
| patch | always-local | 2 | 1 | 50% | 50% |
| patch | router | 2 | 2 | 100% | 50% |
| read-only | always-cloud | 1 | 1 | 100% | 100% |
| read-only | always-local | 1 | 1 | 100% | 100% |
| read-only | router | 1 | 1 | 100% | 100% |
| summary | always-cloud | 1 | 1 | 100% | 100% |
| summary | always-local | 1 | 1 | 100% | 100% |
| summary | router | 1 | 1 | 100% | 100% |
| test-fix | always-cloud | 1 | 1 | 100% | 100% |
| test-fix | always-local | 1 | 1 | 100% | 100% |
| test-fix | router | 1 | 1 | 100% | 100% |
| triage | always-cloud | 1 | 1 | 100% | 100% |
| triage | always-local | 1 | 1 | 100% | 100% |
| triage | router | 1 | 1 | 100% | 0% |

## Методика

- Принятый артефакт пары (рука, задача) — первая попытка с gatePassed=true; попытки после принятия в стоимость не входят.
- Полная стоимость принятого артефакта суммирует все попытки до принятой включительно (double-pay эскалации включён); любой costUsd=null в цепочке даёт полную стоимость null, известная часть видна отдельно — молчаливое $0 запрещено.
- Retention vs always-cloud — парная: среди задач, принятых always-cloud, доля также принятых сравниваемой рукой; знаменатели печатаются рядом.
- p50/p95 времени до принятого артефакта считаются только по принятым задачам с известной длительностью; пустой агрегат — null, не 0.
- Причины эскалации классифицируются classifyEscalationReason по наблюдаемым сигналам попытки (HYB-0.1); нормализация usage/cost по харнессам — HYB-0.3.
