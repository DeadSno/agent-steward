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

## Расхождение снимка и его устранение (ST-60.4, P3 — закрыто)

Сохранённый в снимке `metrics.criteria.honestEconomy.netEconomyUsd = 2.5829` был посчитан **до** SC-1.1: в нём не было полей `verificationCostUsd`/`verificationCache`, а разница с replay равнялась ровно стоимости проверок (`2.5829 − 2.3389 = 0.244`). Гейт проходил лишь из-за допуска деградации $1 (`maxEconomyDegradationUsd`), поэтому CI не ловил завышенный net.

Исправление: в `scripts/acceptance-gate.mjs` добавлен режим `--recompute`, который пересобирает `metrics` из уже замороженных `rows`/`history` текущим кодом, сохраняя identity снимка (`format`/`version`/`source`/`generatedAt`) и **не обращаясь к живой БД**. Режим идемпотентен: при неизменных метриках файл не перезаписывается. Corp переснимать не требуется — 183 строки, 822 записи истории, 122 кейса и `generatedAt=2026-11-25T10:37:56.608Z` сохранены.

После `--recompute`: `honestEconomy.netEconomyUsd = 2.3389`, `verificationCostUsd = 0.244`, `verificationCache` содержит 183 проверки / 122 уникальных / 61 hit и чеки; `replay − snapshot = 0`. `node scripts/acceptance-gate.mjs --check` — 0, `reports/acceptance-gate.json` показывает `baseline.netEconomyUsd = current.netEconomyUsd = 2.3389`. Числа в `docs/ARCHITECTURE.md:302` и `docs/CONCEPT.md:283-285` согласованы; исторические записи `CHANGELOG.md` не переписаны. Регрессия в `test-savings.mjs` (секция 8): снимок.deep-равен replay по `honestEconomy`, расхождение 0, `--recompute` повторно запускается без записи файла.

## Exit-коды

- `npm run build` — 0
- `node test-savings.mjs` — 0 (31/31 проверка)
- `node scripts/acceptance-gate.mjs --check` — 0 (gate PASS)

Параллельные незакоммиченные правки ST-59 в `src/core/execution.ts`, `src/core/reliability-scorecard.ts` и трёх тестах в коммит не включены.
