# Таблица оценки надёжности (S-3)

Translations: [English](RELIABILITY.md) · [Русский](RELIABILITY.ru.md) · [中文](RELIABILITY.zh.md) · [Türkçe](RELIABILITY.tr.md).

Публичная, машинночитаемая метрика, построенная **только на проверяемых фактах**: результаты объективных гейтов и история запусков (токены и зафиксированная стоимость). Собственное утверждение модели об успехе никогда не повышает оценку.

> **Сохраняемый примитив доказательств (целевой цикл).** Скоркард остаётся в цикле делегированных агентов: он сообщает результаты гейтов, долю прохождения с первой попытки, долю эскалаций и факты журнала стоимости для карты способностей исполнителей/моделей. Потребители-дашборды — legacy 0.1.5 и удаляются в SCOPE-3/4; CLI/библиотечная метрика остаётся.

`agent-steward/core` экспортирует `buildReliabilityScorecard()`. CLI предоставляет ту же метрику без написания кода:

```bash
agent-steward scorecard reliability.json --json
agent-steward scorecard reliability.json
```

Входной JSON — один объект:

```json
{
  "runs": [
    { "taskName": "build", "status": "success", "startedAt": "2026-11-24T10:00:00Z", "tokens": 1000, "costUsd": 0 }
  ],
  "gates": [
    { "taskName": "build", "passed": true, "objective": true, "attempts": 1, "source": "test-build.mjs" },
    { "taskName": "review", "passed": true, "objective": true, "escalated": true },
    { "taskName": "review", "passed": true, "objective": false }
  ]
}
```

- `runs` использует ту же структуру, что и журнал сбережений (`SavingsRecord`).
- `gates[].objective: true` означает, что вердикт был выдан кодом (командой, тестом или проверкой исходника). Опустите его или установите `false` для самоотчётов: они учитываются в `gates.total` / `gates.subjective`, но исключаются из оценки.
- `attempts` является опциональным; `1` (или отсутствие) означает успех с первого раза.
- `escalated` является опциональным (ST-60.2). Он помечает объективный гейт, для которого требовалась эскалация (`executor: "cloud"` или `escalated-to:` в `routeReason`), соответствующее `src/core/self-analysis.ts`. Он влияет только на `escalationRate`, никогда не на `score`.

## Выход

| Поле | Значение |
|---|---|
| `kind`, `version`, `format` | `scorecard`, `1.0`, `agent-steward.reliability-scorecard` |
| `gates.objective` / `gates.subjective` | Code-verified outcomes / self-reports |
| `gates.passRate`, `gates.firstPassRate` | `passed / objective`, first-pass successes / `objective` |
| `gates.byTask` | Deterministic per-task breakdown (by objective count, then name) |
| `tokens.counted` / `tokens.saved` / `tokens.paid` | Completed runs with tokens / counterfactual tokens / paid tokens |
| `tokens.savedShare` | `saved / counted` |
| `savings` | Полная оценка из [SAVINGS.md](SAVINGS.md) (`kind: "estimate"`) |
| `escalationRate` | Escallated objective gates / objective gates (`0` with no gates); not part of `score` |
| `verificationCostUsd` | Cost of unique gate/eval checks, taken from `savings` (dedup by input) |
| `netEconomyUsd` | `savedUsd - totalCostUsd - verificationCostUsd`, taken from `savings` (no second formula) |
| `score` | `0..100` or `null` when there are fewer than 3 objective gates |
| `confidence` | `low` / `medium` / `high` by sample size |
| `sampleSize` | Number of objective gates, savings runs and counted tokens |
| `methodologyUrl` | Link to this section, always present next to the metric |

<a id="methodology"></a>

## Методология

```
score = round(100 × (0.7 × gatePassRate + 0.3 × savedTokenShare))
```

1. **Учитываются только объективные гейты.** `objective` должен быть ровно `true`. Гейт без верификатора кода записывается как субъективный и не может завысить оценку.
2. **Первый проход сообщается, а не скрывается.** Успех после повторов всё ещё считается `passed`, но понижает `firstPassRate`; оба числа публикуются.
3. **Токены — это оценка.** `tokens.saved` берётся из контрфакта в `savings.ts`: запуски с токенами, но без зафиксированной стоимости, оцениваются по справочной облачной ставке. Это не бухгалтерия — кэши, подписки и скидки невидимы. Раздел `savings` всегда имеет `kind: "estimate"` и ссылается на `docs/SAVINGS.md#methodology`.
4. **Нет выборки — нет оценки.** При менее чем `MIN_OBJECTIVE_GATES_FOR_SCORE` (3) объективных гейтах `score` равен `null`, а `confidence` — `low`. Пройденный один или два самоотчётных гейта — не доказательство надёжности.
5. **Детерминизм и чистота.** Функция не читает базу данных, часы, ОС или сеть, не мутирует свои входные данные и выдаёт стабильный JSON, подходящий для сравнения и CI-артефактов.
6. **Экономика остаётся в одном месте (ST-60.2).** `verificationCostUsd` и `netEconomyUsd` копируются из `computeSavings()`; скоркард никогда не перевыводит чистую формулу. Передайте `verificationChecks`, `verificationCostPerCheckUsd` и `verificationCacheMaxEntries` в опциях, чтобы ценить уникальные проверки точно так же, как делает [SAVINGS.md](SAVINGS.md).
7. **Эскалация сообщается, но не оценивается (ST-60.2).** `escalationRate` — это доля объектных гейтов, помеченных `escalated`; она публикуется рядом с оценкой, но не меняет её.

Формула проверяется на фиксированных данных `test-scorecard.mjs`, включая пустой ввод, порог размера выборки и контракт CLI.

## Почему это не самооценка модели

LLM всегда может сказать "тесты пройдены". Скоркард игнорирует эту фразу. Ему нужен результат гейта от верификатора (`objective: true`) и факты токенов на уровне запуска. Открытая спецификация конвейера ([OPEN-SPEC.md](OPEN-SPEC.md)) описывает *намерение* иметь гейты; этот скоркард сообщает, что произошло на самом деле.
