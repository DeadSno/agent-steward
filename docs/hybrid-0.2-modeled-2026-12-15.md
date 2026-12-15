# Hybrid Bench HYB-0.1 (2026-12-15T14:49:56.965Z)

Формат: `agent-steward.report.hybrid-bench` v1.0, schemaVersion 1. Корпус: 8 задач (4 RU), классы: build, docs, patch, read-only, summary, test-fix, triage.

## Руки на одном корпусе

| Рука | Задач | Принято | Pass rate | First-pass | Сред. полная стоимость принятого, $ | Cost known/unknown accepted | p50 до принятого, ms | p95 до принятого, ms | Попыток |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| always-local | 8 | 8 | 100% | 100% | 0 | 8/0 | 131261 | 177763 | 8 |
| always-cloud | 8 | 6 | 75% | 75% | 0.378318 | 6/0 | 62392 | 510569 | 8 |
| router | 8 | 8 | 100% | 75% | 0.07589 | 8/0 | 136107 | 1014598 | 10 |

## Удержание vs always-cloud и экономия полной стоимости

- router: retention 100%, экономия полной стоимости 79.9%
- always-local-fit: retention 100%, экономия полной стоимости 100%
- База: always-cloud принято 6/8 задач; парных задач в данных: 8.

## Причины эскалации (попытки без gate-pass)

| Рука | stable-fail | flake | infra | ctx_overflow | tool-invalid | token-budget | unknown |
|---|---:|---:|---:|---:|---:|---:|---:|
| always-local | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| always-cloud | 0 | 0 | 2 | 0 | 0 | 0 | 0 |
| router | 0 | 0 | 2 | 0 | 0 | 0 | 0 |

## По классам

| Класс | Рука | Задач | Принято | Pass rate | First-pass |
|---|---|---:|---:|---:|---:|
| build | always-cloud | 1 | 1 | 100% | 100% |
| build | always-local | 1 | 1 | 100% | 100% |
| build | router | 1 | 1 | 100% | 0% |
| docs | always-cloud | 1 | 1 | 100% | 100% |
| docs | always-local | 1 | 1 | 100% | 100% |
| docs | router | 1 | 1 | 100% | 100% |
| patch | always-cloud | 2 | 0 | 0% | 0% |
| patch | always-local | 2 | 2 | 100% | 100% |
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
| triage | router | 1 | 1 | 100% | 100% |

## Методика

- Принятый артефакт пары (рука, задача) — первая попытка с gatePassed=true; попытки после принятия в стоимость не входят.
- Полная стоимость принятого артефакта суммирует все попытки до принятой включительно (double-pay эскалации включён); любой costUsd=null в цепочке даёт полную стоимость null, известная часть видна отдельно — молчаливое $0 запрещено.
- Retention vs always-cloud — парная: среди задач, принятых always-cloud, доля также принятых сравниваемой рукой; знаменатели печатаются рядом.
- p50/p95 времени до принятого артефакта считаются только по принятым задачам с известной длительностью; пустой агрегат — null, не 0.
- Причины эскалации классифицируются classifyEscalationReason по наблюдаемым сигналам попытки (HYB-0.1); нормализация usage/cost по харнессам — HYB-0.3.
- HYB-0.2 modeled-прогон: облачная рука оценена по сценарной датированной книге цен (HYB-0.2 modeled scenario price book: paid-tier tariff for muse-ember-1.1-free tokens (fixture tariff, commit c814a7c, test/unit/test-hybrid.mjs); priceAsOf=2026-12-15; input $0.002/1k, output $0.004/1k, cache_read $0.0002/1k). costSource=estimated у облачных попыток с reported $0 — модель платного тарифа той же модели, не фактическое списание free-tier; экономия ниже считается по modeled-ценам единообразно для always-cloud и router-эскалаций.
