# ST-60.3 — проверка формулы net-экономии на реальном корпусе 25.11

## Источник данных

- `reports/acceptance-baseline.json` — снимок, снятый `node scripts/acceptance-gate.mjs --collect` **25.11.2026T10:37:56.608Z** из живого ledger `gate_outcomes` и истории запусков.
- Объём: **183 строки ledger**, **822 записи истории**, **122 кейса** фиксированного набора; `success_rate=0.2593`, `first_pass_rate=0.4208`.
- Никаких новых контрфактических расчётов и второй формулы не вводилось: проверяется уже реализованная в `src/core/savings.ts:244` и `:398` формула
  `netEconomyUsd = roundUsd(savedUsd - totalCostUsd - verificationCostUsd)`.

## Воспроизведение

```bash
npm run build
node test-savings.mjs
node scripts/acceptance-gate.mjs --check
```

Регрессия в `test-savings.mjs` (секция 8) читает закоммиченный снимок, заново строит objective-проверки из его строк (`gateHash` + `promptHash` + `{taskType, executor}`), прогоняет `computeSavings`, `computeVerificationBudget`, `recomputeSavingsFromReceipts` и `computeAcceptanceMetrics` на **том же** замороженном корпусе и сверяет результаты.

## Результаты

| Величина | Значение |
| --- | --- |
| `savedUsd` (токены без записанной цены) | 2.5833 |
| `totalCostUsd` (записанные расходы) | 0.0004 |
| objective-проверок / уникальных | 183 / 122 |
| попаданий в кэш (`hits`) | 61 |
| `verificationCostUsd` (122 × $0.002) | 0.244 |
| `netEconomyUsd` | **2.3389** |
| Формула `2.5833 − 0.0004 − 0.244` | **2.3389** |

Инварианты, подтверждённые на этом корпусе:

1. `computeSavings()` даёт `netEconomyUsd`, точно равный формуле.
2. `recomputeSavingsFromReceipts(computeVerificationBudget(checks).receipts, {savedUsd, totalCostUsd})` глубоко равен `{verificationCostUsd, verificationCache, netEconomyUsd}` из отчёта — стоимость проверок аудируется по чекам, а не пересчитывается второй раз.
3. `computeAcceptanceMetrics()` на строках и истории снимка даёт `honestEconomy.netEconomyUsd = 2.3389`, `verificationCostUsd = 0.244`; эта же формула используется в `src/core/self-analysis.ts:1155-1157`.
4. `node scripts/acceptance-gate.mjs --check` завершается кодом **0**, `reports/acceptance-gate.json` показывает `current.netEconomyUsd = 2.3389`.

## Найденное расхождение (занесено в ROADMAP как ST-60.4, P3)

Сохранённый в снимке `metrics.criteria.honestEconomy.netEconomyUsd = 2.5829` был посчитан **до** SC-1.1: в нём нет полей `verificationCostUsd`/`verificationCache`, а разница с текущим replay равна ровно стоимости проверок (`2.5829 − 2.3389 = 0.244`). Гейт приёмки проходит только потому, что допуск деградации экономии равен $1 (`maxEconomyDegradationUsd`), поэтому расхождение не ломает CI, но делает записанный в снимке net завышенным.

Действие (в ST-60.4): пересобрать `metrics` снимка из уже замороженных `rows`/`history` текущим кодом (не переснимая corp из живой БД) либо явно пометить версию снимка и обновить числа в `docs/ARCHITECTURE.md:302` и `docs/CONCEPT.md:283-284`; исторические записи `CHANGELOG.md` переписывать не нужно.

## Exit-коды

- `npm run build` — 0
- `node test-savings.mjs` — 0 (31/31 проверка)
- `node scripts/acceptance-gate.mjs --check` — 0 (gate PASS)

Параллельные незакоммиченные правки ST-59 в `src/core/execution.ts`, `src/core/reliability-scorecard.ts` и трёх тестах в коммит не включены.
