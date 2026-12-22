# Маршрутизатор возможностей (`agent-steward/router`, Деталь 3.19 / S-2)

Translations: [English](ROUTER.md) · [Русский](ROUTER.ru.md) · [中文](ROUTER.zh.md) · [Türkçe](ROUTER.tr.md).

Публичный сабпат с маршрутизацией шагов и обучением карты способностей. Само решение **не вызывает модель и не открывает БД**: это чистые функции над accumulated gate-исходами, поэтому cost роутинга равен 0 токенов.

> **Целевая граница (пивот 22.12.2026, поставлен 0.1.5).** Сохраняются: L1-статические правила → L2-карта способностей (durable-исходы гейтов) → L3-декомпозиция планировщиком, при этом Router v2 — **только shadow** (`HYBRID_ROUTER_V2_CURRENT_GATE.shadowVerdict` остаётся `insufficient-data` до distinct-task shadow-win, HYB-1.6). Заморожены: enforce Router v2, flywheel/LoRA-обучение и canary-промоушн (`dataset-export.ts`, `lora-capability.ts`, `ab-local.ts`, `agents-advanced.ts`, `calibration-apply.ts`) — HYB-4.2 заблокирован до доказанного Pareto (HYB-0.2) **и** distinct-task win. Датированные HYB-разделы доказательств ниже (2026-12-12…2026-12-20) — снимки со знаменателями, а не живые утверждения; публичная витрина/посты, которые они упоминают, — периферия 0.1.5, удаляемая в SCOPE-3/4.

```js
import { createCapabilityRouter } from "agent-steward/router";

const router = createCapabilityRouter();
router.route("run_tests"); // { target: "local", reason: "static-rule", transport: "direct", ... }
router.learn({ taskType: "audit", passed: true, attempts: 1 });
router.route("audit");     // explore → local после 3 успешных first-pass исходов
const snapshot = router.snapshot();
const restored = createCapabilityRouter({}, snapshot); // обучение продолжается
```

## Слои

| Слой | Что делает | Где |
| --- | --- | --- |
| 1. Статические правила | Known task type → транспорт + исполнитель, без данных и без модели | [`src/core/router/rules.ts`](../src/core/router/rules.ts) |
| 2. Обучение | `first_pass_rate`, затухающий success rate, пороги local/cloud/review | [`src/core/router/capability-math.ts`](../src/core/router/capability-math.ts) |
| 3. Модель | Разбивает миссию на шаги с типами; маршрут уже выбран слоями 1/2 | `src/core/router/planner.ts` |

Статические правила выигрывают по умолчанию (`reason: "static-rule"`, `source: "static"`, поле `transport`). Чтобы обученная метрика могла их перекрыть, конструктору передаётся `{ learnedOverridesStatic: true }` — тогда после `minRuns` исходов решение приходит из слоя 2 (`source: "learned"`).

### Статические правила (слой 1)

`STATIC_ROUTE_RULES` — замороженная таблица из семи известных типов задач.
`routeStaticStep()` нормализует вход (`Run Tests`, `run-tests`, ` RUN_TESTS ` →
`run_tests`), поэтому план может прийти в свободной форме. Неизвестный тип
возвращает `undefined` и передаётся слою 2 — роутер его не угадывает.

| Тип задачи | Транспорт | Исполнитель | Почему |
| --- | --- | --- | --- |
| `read_file` | direct | local | Чтение файла, модель не нужна |
| `write_file` | direct | local | Запись файла, модель не нужна |
| `run_tests` | direct | local | Тесты запускаются локальным процессом |
| `mission` | direct | local | Ad-hoc миссия исполняется локальной обёрткой без регистрации в ОС |
| `apply_diff` | direct | local | Патч применяется локально, без внешних вызовов |
| `github_create_pr` | mcp | local | Внешний GitHub через MCP, исполнитель локальный |
| `jira_update_task` | mcp | cloud | Jira только через MCP и облачный исполнитель |

Та же таблица продублирована в `docs/ARCHITECTURE.md` → «Слой 1 —
статические правила». Модуль правил не импортирует ни БД, ни модель, ни
транспорт, поэтому горячий путь физически не может тратить токены.

## Метрики и пороги

- `successRate = runsPassed / runsTotal` — кумулятивный успех.
- `firstPassRate = firstPassCount / runsTotal` — доля успехов с первой попытки. По умолчанию `firstPass = passed && (attempts === undefined || attempts === 1)`; явный `firstPass: true` разрешён только для `passed: true`.
- `decayedSuccessRate` — экспоненциально взвешенный success rate последних `RECENT_RUNS_LIMIT = 10` исходов, `half-life = SUCCESS_HALF_LIFE_RUNS = 8`.
- `effectiveSuccessRate = 0.7 × decayedSuccessRate + 0.3 × firstPassRate` (`DECAY_WEIGHT` / `FIRST_PASS_WEIGHT`) — именно он сравнивается с порогами.

| Порог | Значение по умолчанию | Смысл |
| --- | --- | --- |
| `LOCAL_SUCCESS_THRESHOLD` | 0.85 | выше — надёжно, `local` |
| `CLOUD_FAILURE_THRESHOLD` | 0.30 | ниже — безнадёжно, `cloud` |
| `MIN_RUNS_FOR_DECISION` | 3 | меньше исходов — `explore` |
| между порогами | — | нестабильно, `review` |

Все константы и формулы экспортируются; SQLite-карта [`src/db/capability-repo.ts`](../src/db/capability-repo.ts) использует **те же** функции из `capability-math`, поэтому офлайн-роутер и durable-карта не расходятся. Разница лишь в хранении: сабпат держит состояние в памяти и передаёт его снимком, карта пишет в таблицу `capability_map`.

## API

- `createCapabilityRouter(options?, initial?)` — создать роутер; `initial` — снимок.
- `route(taskType)` — решение без мутации состояния.
- `learn(outcome)` — записать исход гейта (`passed`, `attempts?`, `firstPass?`) и вернуть свежее решение. Предыдущая запись не мутируется.
- `get(taskType)` — копия накопленной записи или `null`.
- `snapshot()` / `restore(snapshot)` — детерминированный снимок (ключи отсортированы) с проверкой версии и порогов.
- `reset()` — очистить обученную статистику.

Снимок имеет `version: 1` (`CAPABILITY_ROUTER_SNAPSHOT_VERSION`); чужая версия или несовпадение порогов отклоняется явной ошибкой.

## Адаптеры в capability map (ST-51)

LoRA-адаптер хранится в той же таблице `capability_map` под ключом `adapter:<adapterId>`, а его веса адресуются символической ссылкой `offline://adapter/<adapterId>`. Метрики eval раскладываются в существующие колонки карты: `runs_total = cases`, `runs_passed = round(successRate × cases)`, `first_pass_count = round(firstPassRate × cases)`, поэтому схема БД не меняется.

```js
import {
  decideCapabilityRouteWithLora,
  recordLoraAdapterCapability,
} from "agent-steward/db";

recordLoraAdapterCapability({
  adapterId: "abc123",
  metrics: { successRate: 0.92, firstPassRate: 0.81, netEconomyUsd: 3.5, cases: 40 },
});

const route = decideCapabilityRouteWithLora("run_tests", {
  adapterId: "abc123",
  evalResult, // LoraAdapterEval из core/self-analysis
});
route.base.target;        // обычное решение карты — не меняется
route.adapter.shadow;     // true только при положительном eval-lift
route.adapter.trafficShare; // всегда 0 в shadow
```

`eval-lift` (`computeLoraEvalLift`) считает прирост success rate, first-pass rate и net-экономии относительно эталона. Адаптер подключается к маршрутизации **только в shadow**: базовая цель (`local`/`cloud`/`review`/`explore`) остаётся прежней, доля трафика — 0. Причины отказа видны в `route.adapter.reason`: `no-adapter`, `eval-missing`, `eval-failed`, `adapter-mismatch`, `no-lift`.

Выход из shadow в canary проходит через `gateLoraCanary` и `advanceLoraRollout`: нужен проваленный в ноль shadow-трафик, положительное решение, сравнение с `next: "canary"` и `canaryShare: 0.05`. Любая проваленная проверка не пропускает 5% трафика, а `advanceLoraRollout` возвращает откат — доли обнуляются, команда возврата эталона сохраняется.

## Гибридный Pareto-снимок (HYB-0.2, 2026-12-12)

Базовый Pareto-снимок собран контрактом HYB-0.1 (`scripts/hybrid-bench.mjs`) по живым попыткам обёртки плагина на фиксированном корпусе из 6 задач; у каждого процента указан знаменатель.

| Рука | Задачи (знаменатель) | Принято | First-pass | Полная стоимость (среднее принятых) | p50 до принятого | p95 до принятого | Попытки |
|------|----------------------|---------|------------|-------------------------------------|------------------|------------------|---------|
| always-local (`ollama/mimo-v2.6:9b`) | предпринято 2 из 6 | 0/2 (0%) | 0/2 (0%) | — (0 известных / 0 принятых с неизвестной стоимостью) | — | — | 2 (2 infra) |
| always-cloud (`opencode/muse-ember-1.1-free`) | 6 | 3/6 (50%) | 2/6 (33%) | — (0 известных / 3 неизвестных) | 114,6 с | 399,7 с | 9 (5 infra, 1 tool-invalid) |
| router (производная: local → cloud) | 2 парных | 1/2 (50%) | 0/2 (0%) | — (0 известных / 1 неизвестная) | 971,8 с | 971,8 с | 5 (3 infra, 1 tool-invalid) |

Удержание относительно always-cloud: значение конструктора для router — 33,3% при знаменателе принятых облаком задач 3 (рука router выведена только для 2 задач с локальными попытками, поэтому у 2 принятых облаком задач нет router-вывода и конструктор считает их неудержанными; парный-охваченный взгляд — 1/1, n=1). Удержание always-local — 0% (0/3). Экономия полной стоимости = null для всех рук (все стоимости неизвестны, см. методику).

Журнал попыток (терминальные записи истории, 2026-12-12 UTC):

| Задача корпуса | Класс / язык | Локально (`mimo-v2.6:9b`) | Облако (`muse-ember-1.1-free`, ≤2 попыток) |
|----------------|--------------|----------------------------|--------------------------------------------|
| ru-docs-drift | docs / ru | не предпринималась | a1 ERROR PL-138 214246 мс; a2 ERROR PL-138 215020 мс |
| ru-triage-classify | triage / ru | a1 TIMEOUT ST-102.1 900923 мс, токенов 0 (infra) | a1 PARTIAL ST-63.6 content-gate 16354 мс, токенов 507 (tool-invalid); a2 ERROR PL-138 257715 мс |
| ru-patch-i18n | patch / ru | не предпринималась | a1 ERROR PL-138 214247 мс; a2 PASS 185451 мс, токенов 2526 |
| en-patch-small | patch / en | не предпринималась | a1 PASS 114555 мс, токенов 1400 |
| en-readonly-search | read-only / en | a1 ERROR PL-138 + ST-141.3 896911 мс, токенов 0 (infra) | a1 PASS 74905 мс, токенов 1094 |
| en-test-weekly | test-fix / en | не предпринималась | a1 ERROR ST-128.10 7980 мс; a2 запуск потерян планировщиком (записи нет) |

Оценка kill-гейта (правило: нет экономии полной стоимости ≥30% при удержании ≥95% **и** нет ни одного класса с local first-pass ≥60% и выигрышем по полной стоимости — гибрид сужается или ставится на паузу; HYB-4 запрещён до прохождения гейта):

- Критерий 1 (экономия ≥30% при удержании ≥95%): **не показан**. Экономия равна null — хостовая облачная модель цену не сообщает (нуль `costUsd` в истории означает «не сообщено», нормализован в unknown по контракту HYB-0.1; нормализация — HYB-0.3). Удержание конструктора 33,3% (знаменатель 3) также не достигает 95%.
- Критерий 2 (класс с local first-pass ≥60% и выигрышем по полной стоимости): **не показан**. Локальный first-pass — 0/2 (0%), выигрыш по стоимости неизмерим (null).
- **Решение: гейт НЕ пройден → гибрид сужается/ставится на паузу.** По этим данным ни один класс не доказан для local-first маршрутизации, поэтому маршрутизация по умолчанию не меняется (L1 статика + L2 обучение); расширение local-first требует будущего снимка, доказывающего класс. HYB-4.1 (flywheel canary) и HYB-4.2 (LoRA-промоушн) остаются **запрещены** до перепрогона, проходящего этот гейт. HYB-0.2 завершена как «снимок + решение приняты» — это её приёмка, а не прохождение гейта.

Методика и оговорки:

- Корпус имеет форму сопровождения: гейты проходят на чистом дереве, поэтому gate-pass измеряет завершение без регрессии, а не производство патча.
- Путь запуска: worktree-прогоны обёртки плагина (npm shim). Прямой CLI-путь `hybrid-bench run` исключён по QA-HYB-3/QA-HYB-4 (бинарь V2 + ollama висит); таймауты CLI из HYB-0.1 (2×300 с) в эти знаменатели не входят.
- Повторы облака: не более 2 попыток на задачу (первая партия запускалась параллельно, повторы — последовательно). PL-138 (180 с тишины лога) убивал медленно-живых агентов даже последовательно (QA-HYB-6); все успехи завершились быстрее 2 минут.
- Локально: предпринято 2 из 6 задач — каждая mimo-проба сжигала ~15 минут (PL-138 stall / ST-102.1 timeout, QA-HYB-5); остальные 4 не предпринимались. Классовый guardrail ST-129.10 отказал в замене моделей qwen3-light / Qwen3-4B для класса patch.
- Рука router выведена из парных локальной+облачной попыток (документированный вывод, не независимые прогоны).
- Стоимости везде null/unknown — никогда не $0. Reported/estimated-источники добавит HYB-0.3.
- Всюду малый n: облако приняло 3/6; локальный знаменатель — 2.

Артефакты (пересоздаваемы): `docs/hybrid-0.2-attempts.jsonl` (16 записей: 11 реальных попыток + 5 производных router-записей), `docs/hybrid-0.2-snapshot.json`, `docs/hybrid-0.2-snapshot.md`. Воспроизведение: `node scripts/hybrid-bench.mjs report --input docs/hybrid-0.2-attempts.jsonl --out docs/hybrid-0.2-snapshot.json --md docs/hybrid-0.2-snapshot.md`.

## Платные повторы гибридного Pareto (HYB-0.2, 2026-12-20)

Три полных датированных повтора на корпусе из 8 задач с **платной** облачной рукой — `deepseek/deepseek-flash` (DeepSeek V4.1 Flash 1214; reported-цены на 2026-12-20: input $0.15/M, output $0.6/M, cache read $0.003/M токенов), локальная рука `ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`, таймаут 600 с, облачный транспорт — background-service, локальный — standalone. Каждый повтор: 8 задач × 3 руки.

| Повтор | always-local | always-cloud | router | Retention (router) | Экономия (router) |
|--------|--------------|--------------|--------|--------------------|-------------------|
| run 1 (25 попыток) | 5/8 | 8/8, в среднем $0.017454 | 8/8, first-pass 7/8, в среднем $0.004096 | 100% (8/8) | 76,5% |
| r2 (26 попыток) | 7/8 | 8/8, в среднем $0.0167 | 8/8, first-pass 6/8, в среднем $0.005747 | 100% (8/8) | 65,6% |
| r3 (27 попыток) | 5/8 | 8/8, в среднем $0.018265 | 8/8, first-pass 5/8, в среднем $0.009755 | 100% (8/8) | 46,6% |
| **Pooled (24 task-run на руку)** | **17/24** | **24/24, в среднем $0.017473** | **24/24, first-pass 18/24, в среднем $0.006533** | **100% (24/24)** | **62,6%** |

Kill-гейт (записанное правило: экономия полной стоимости ≥30% при удержании ≥95%): **пройден в каждом повторе и в pooled** — критерий 1 держится даже на худшем повторе (46,6% > 30%). Суммарные облачные списания трёх экспериментов — $0.576136; неизвестных стоимостей/токенов во всех трёх — 0 (все попытки `costSource=reported`).

Честное чтение дисперсии:

- **Каждый отказ локальной руки во всех 78 платных попытках — infra-таймаут 600 с; качественных отказов по гейту — 0.** Какая задача таймаутится, «переворачивается» между повторами (например, `ru-patch-i18n` таймаутит в run 1/r2 и проходит в r3 за 115,1 с; `ru-triage-classify` таймаутит в руке router в r2/r3, тогда как always-local проходит её там же за 180,1/318,4 с). Разброс экономии 76,5% → 46,6% — стохастичность таймаутов, а не дисперсия качества модели.
- **Слабая сторона — латентность, а не качество:** p95 времени до принятого у router — 690,6/781,0/696,3 с по повторам (pooled 696,3 с) против 210,8/108,2/138,4 с у always-cloud: таймаут локальной ноги оплачивается дважды по стене времени до облачной ноги. Любой local-first выкате нужен бюджет таймаута по классам / ранний abort; вслепую поднимать глобальные 600 с — не фикс.
- **Gate-pass ≠ семантическая корректность.** Гейты корпуса — существующие регрессионные сюиты: для `en-readonly-search` и `ru-summary-router` они вообще не читают `BENCH-NOTE.md`, а patch/build-гейт проходит на чистом дереве, не доказывая, что дефект найден и исправлен. Retention 100% выше — удержание по исходам гейта именно на этом корпусе; отдельная semantic-проверка (сохранённые worktree, рубрика/скрытые проверки) — открытый пункт подтягивания (ROADMAP).
- n = 8 задач, три повтора в один день на одной машине/моделях/транспорте: дисперсия по дням, моделям и транспортам не измерена. ST-77.1 (30-дневный перемер, ориентир ~2027-01-09) — запланированное подтягивание.

Артефакты: `docs/hybrid-0.2-repeat-2026-12-20{,-r2,-r3}.json` (+ `.md`) и `docs/hybrid-0.2-attempts-2026-12-20{,-r2,-r3}.jsonl`. Публичная витрина (`reports/hybrid-pareto-0.2.json`, HYB-5.1) пулит эти повторы по задачам-прогонам через `node scripts/hybrid-pareto-showcase.mjs`; снимок 2026-12-12 выше остаётся в репозитории как датированная история бейзлайна.

## Нормализация usage/cost (HYB-0.3, 2026-12-12)

Каждый результат инвокера теперь несёт одну нормализованную запись usage (`NormalizedUsage`, `src/core/hybrid-usage.ts`; прикрепляется как `InvocationResult.usage` в `BaseInvoker`):

| Поле | Смысл |
|---|---|
| `tokensIn` / `tokensOut` / `tokensTotal` | Токены по сторонам; `null`, когда харнесс не сообщил сторону, — домысленные нули запрещены |
| `latencyMs` | Wall-clock латентность вызова (мс) |
| `costUsd` | Полная стоимость в USD или `null` — никогда молчаливое `$0` |
| `costSource` | `reported` (цена сообщена харнессом) \| `estimated` (только датированная книга цен) \| `unknown` |
| `priceAsOf` | Дата книги цен (`YYYY-MM-DD`) для `estimated`, иначе `null` |

Правила:

- `unknown` исключён из экономии HYB-3.2 и виден как явная доля unknown (`costUnknownShare`; в bench-отчёте `costKnownAccepted`/`costUnknownAccepted`). HYB-0.1 считает полную стоимость только по нормализованным полям.
- `estimated` разрешён только по валидированной датированной книге цен (`ReferencePriceBook`: каждая запись требует `priceAsOf` + `source`). Книга по умолчанию пуста до HYB-3.5 (реестр провайдеров), поэтому сегодня необъявленная стоимость остаётся `unknown`.
- Фикстуры нулевого/пустого usage (usage нет, парсер без цены, нулевой usage) нормализуются в `null`/`unknown`, а не в нули.

Матрица usage по харнессам (`HARNESS_USAGE_MATRIX`, 8 строк):

| Харнесс | Сигнал usage | Сигнал стоимости |
|---|---|---|
| `claude-code` | структурированный JSON usage (`input_tokens`/`output_tokens`/`total_cost_usd`) | reported |
| `codex` | JSONL usage `turn.completed` | нет → unknown |
| `gemini` | JSON-статистика (`stats.models.*.tokens`) | нет → unknown |
| `opencode` | текстовый regex-fallback по выводу CLI | нет → unknown |
| `cursor-cli` | нет | unknown |
| `dsh-headless` | нет | unknown |
| `acp` | нет | unknown |
| `generic-http` | отложен до реестра HYB-3.5 | отложен до HYB-3.5 |

Примечание: писатели истории/аналитики вне инвокера всё ещё могут записывать молчаливое `$0` для необъявленного usage (офлайн-оценка по каталогу цен) — это QA-HYB-8 в ROADMAP R5. Источник, который должен потреблять HYB-3.2, — нормализованный контракт инвокера выше.

## Снимок признаков (HYB-1.1 shadow, 2026-12-12)

Слой 2b Router v2 начинается как чистый **shadow-рекордер**: на каждый исход обучения роутер опционально эмитит снимок признаков момента роутинга. Решения не меняются — `route()` остаётся чистым и идентичным с sink и без; `learn()` записывает после решения и проглатывает ошибки sink.

Поля снимка (20, все nullable; неизвестное = `null`, никогда домысленный `0`): `taskType`, `repoHash` (sha256 идентичности repo, сырой путь не хранится), `languages` (по расширениям файлов), `toolPresetClass`, `budgeterContextTokens`, `gatePresent`, `gateType`, `sensitivity`, `localOnly`, `deadlineMs`, `modelResident`, `freeVramMb`, `probeTtftMs`, `probeTokPerSec`, `harnessId`, `providerId`, `modelId`, `egressAllowed`, `routedToCloud`, `providerCacheMark`. Прикрепляемый исход: `gatePassed`, `firstPass`, `accepted`, `attempts`, `durationMs`, `escalationReason`.

Гарантии и границы:

- **Только shadow.** Нет `featureSink` — no-op. Падающий sink или провайдер `featureContext` никогда не достигает вызывающего и не меняет решение.
- **Без миграции БД.** БД capability не трогается; персистентность принадлежит sink (например, JSONL-append в `scripts/hybrid-bench.mjs`). Старые строки без новых полей читаются толерантно (пропущенное → `null`); чужая `schemaVersion` отвергается.
- **Полнота измерима.** `hybridFeatureCompleteness()` сообщает присутствующие/отсутствующие поля, поэтому HYB-1.2 сможет требовать минимальное покрытие, а не молча учиться на пустых признаках.
- **Bench-продюсер.** `hybrid-bench run` записывает `features` плюс `stdoutTail`/`stderrTail` (последние 20 строк, ≤2000 символов) на каждую попытку (QA-HYB-3); поля, которые bench измерить не может (budgeter-токены, VRAM, probe, egress), остаются честными `null`.

HYB-1.2 обучит shadow-предиктор `P(local first-pass)` и ожидаемую полную стоимость на этих снимках; HYB-1.3 сможет включать только после прохождения kill-гейта HYB-0.2 на повторном прогоне.

## Shadow-предиктор Router v2 (HYB-1.2, 2026-12-12)

Чистая функция без модели (`src/core/hybrid-router-v2.ts`): предсказывает `P(local first-pass)` и ожидаемую полную стоимость по признакам HYB-1.1, калибруется в shadow против базлайна L2 по `task_type`. Enforce запрещён, пока отчёт не покажет выигрыш; HYB-1.3 дополнительно нужен HYB-3.1 (политика) и пройденный kill-гейт HYB-0.2 на повторном прогоне.

**Предсказание.** Применяется только при ≥3 локальных сэмплов в классе (сглаженная частота `(k+1)/(n+2)`). Поправки к частоте класса: gate есть +0.05 / нет −0.05; модель не resident −0.15; probe <5 tok/s −0.10; probe ≥20 tok/s +0.05; результат клампится в [0.01, 0.99]. Ожидаемая полная стоимость = локальное среднее + (1−p)·облачное среднее; если хоть одно среднее неизвестно — оценка `null` (никогда $0, HYB-0.3). Сэмплы — первая локальная попытка по задаче (рука `always-local`, fallback — попытка 1 руки `router`), поэтому производные записи HYB-0.2 не двоятся.

**Shadow-оценка.** Leave-one-out Brier против того же сглаженного базлайна L2 — по классам и в недельных ISO-строках. Вердикты: `win` / `no-win` / `insufficient-data`.

**Реальные данные (снапшот HYB-0.2): недостаточно данных.** 2 локальных сэмпла (read-only n=1, triage n=1), применимых классов нет. Честное сужение: кандидатные классы — read-only/patch/triage; предиктор остаётся только shadow, пока не накопятся настоящие shadow-данные. Артефакты: `docs/hybrid-1.2-shadow-report.{md,json}`; воспроизведение: `node scripts/hybrid-bench.mjs shadow --input docs/hybrid-0.2-attempts.jsonl --out docs/hybrid-1.2-shadow-report.json`.

## Пакет эскалации v2 (HYB-2.1, 2026-12-12)

`buildHybridEscalationBundle()` (`src/core/hybrid-bundle.ts`, версия пакета 1) собирает передаваемый пакет для неудачной durable-попытки. Он переиспользует помощники v1 из `escalation-context.ts` (`tailLines`, `extractScope`, `parseFailedTests`, `collectGitContext`) и не меняет v1; перевод промышленной эскалации на v2 относится к HYB-2.2.

**Stable-prefix-first.** Пакет начинается с инвариантных секций — заголовок (задача/шаг/цель, gate-команда и код выхода, версия пакета), SCOPE, исходные ограничения, запретные маски и сводка прошлых попыток (последние 5) — и только затем добавляет изменчивые доказательства: причину эскалации, хвосты stdout/stderr, имена падающих тестов, `git diff --stat` и ограниченный `git diff`. Стабильная голова отдельно отдаётся как `stablePrefixText`, поэтому совместимый провайдер/слой кэша может переиспользовать инвариантный префикс между попытками, пока изменчивые данные меняются ниже.

**Маски и аудит.** `masks.gateFiles` выводятся из путей в gate-команде, если не переданы явно; `masks.writeScope` фиксирует разрешённую границу записи; `masks.forbiddenPaths` очищаются и дедуплицируются. Структурированный объект `audit` несёт валидированную причину эскалации (неизвестное значение становится `unknown`), задачу/шаг/цель, gate-команду и код выхода, версию пакета, список секций, маски, флаг обрезки и время сборки.

**Бюджеты и redaction.** Посекционные лимиты используют явные маркеры обрезки внутри секции, а финальный глобальный бюджет байт — суффикс обрезки в стиле v1. При очень жёстком глобальном бюджете более поздние изменчивые секции (и их маркеры) могут обрезаться первыми, тогда как стабильная голова сохраняется. Секреты вырезаются по всему пакету до обрезки; ссылки `${secret:NAME}` сохраняются.

## Fix-not-redo эскалация (HYB-2.2, 2026-12-12)

Цикл исполнения теперь собирает escalation bundle v2 в единственной прод-точке вызова (`executeStepWithEscalation` в `src/core/execution.ts`), заменив v1-билдер пака. Следующая (облачная) ступень получает бандл в промпт существующим recompiled-context путём и инструктируется чинить существующий артефакт локальной попытки — diff и логи гейта лежат внутри бандла, — а не пере-решать задачу с нуля (ограничение `Fix-not-redo` в стабильном префиксе).

Что даёт переключение:

- Прошлые попытки шага накапливаются между эскалациями (строки `попытка N`): облачная ступень видит историю провалов шага, а не только последнюю попытку.
- Корни write-scope из `WriteScopePolicy` (`allowedRoot` + `extraRoots`) становятся write-scope маской в промпте бандла; gate-файлы из команды гейта маскируются тоже.
- Причина эскалации классифицируется классификатором HYB-0.1 (`classifyEscalationReason`) по наблюдаемым сигналам (exit-код агента, stdout/stderr, подсказка flake) и записывается в бандл (`Классификация: …`) и в аудит.
- Аудит `execution.escalation.context_pack` теперь несёт также `bundleVersion`, `escalationReason`, `masks` и `fixNotRedo: true` рядом с существующими полями секций/размера/пути.
- Тот же гейт перепроверяется после облачной ступени (e2e-тест утверждает gate-вызовов = 2: локальный провал → облачный pass), поэтому артефакт верифицируется исходным гейтом перед принятием.

Метрики: попытки cloud-after-local измеряются отдельно от cloud-from-scratch через руку `router` бенча HYB-0.1 (сравнение токенов/с/без бандла идёт по бенч-записям; отдельной метрической логики здесь не добавлялось). Модуль v1 (`escalation-context.ts`) остаётся для своих тестов и других потребителей; переключена только прод-точка вызова.

Проверка: `test/integration/test-escalation-context.mjs` — 15 проверок (поток ST-129.5 пак/recompiled-context плюс маркеры промпта HYB-2.2, поля аудита, повторный гейт).

## Кроссплатформенная совместимость bundle по харнессам (HYB-2.4, 2026-12-12)

`buildHybridBundleForHarness(bundle, harnessId)` (`src/core/hybrid-bundle.ts`) рендерит escalation bundle v2 (HYB-2.1) под конкретного исполнителя. `bundleVersion: 1` и stable-prefix-first порядок одинаковы во всех адаптерах; меняется только изменчивая часть (инструкция degrade-to-prompt дописывается после полного текста bundle, поэтому `stablePrefixText` побайтово одинаков у всех харнессов).

| Харнесс | Режим | Нативные инструменты | Steward применяет патч | Live-smoke (честно) |
|---|---|---|---|---|
| `opencode` | `full` | да | нет (агент правит сам) | plugin-wrapper работает (HYB-0.2); прямой exe висит — QA-HYB-4 |
| `claude-code` | `headless-prompt` | да | нет | pending login на этой машине (без молчаливого пропуска) |
| `codex` | `headless-prompt` | да | нет | не пробовался — нет ключей/бинаря (без молчаливого пропуска) |
| `gemini` | `headless-prompt` | да | нет | pending auth (прецедент: Gemini pending-auth) |
| `cursor-cli` | `headless-prompt` | да | нет | не пробовался (без молчаливого пропуска) |
| `dsh-headless` | `session` | да | нет | не пробовался (без молчаливого пропуска) |
| `acp` | `session` | да | нет | не пробовался (без молчаливого пропуска) |
| `generic-http` | `degrade-to-prompt` | **нет** | **да** | pending HYB-3.5 — инвокера ещё нет, только снимок |

Degrade-to-prompt (plain-HTTP провайдеры без tool-вызовов): провайдер получает полный bundle плюс инструкцию `PATCH-BEGIN`/`PATCH-END`; отвечает unified diff текстом, steward применяет diff и перепроверяет тот же gate. Деградация никогда не молчаливая: audit адаптера несёт `{mode: 'degrade-to-prompt', degradeToPrompt: true}`, запись execution loop (`execution.escalation.context_pack`) — `bundleHarnessId`/`bundleMode`/`degradeToPrompt`, записи попыток hybrid-bench — `bundleMode`. Неизвестный harness id бросает (`HYB-2.4: неизвестный harness bundle ...`), а не пропускается молча. В execution loop адаптер резолвится только когда следующая ступень объявила `harnessId` и он известен; без объявления — обычный текст bundle и никакой выдуманной пометки.

Доказательства приёмки: contract-тесты с fake-инвоукерами в `test/unit/test-hybrid.mjs` (все 8 харнессов: заголовок, `Bundle-версия: 1`, SCOPE перед `Причина эскалации`, одинаковый `stablePrefixText`); снимок generic-http `docs/hybrid-2.4-generic-http-bundle.md`; live-smoke честно pending по харнессам выше — закрываются, когда появятся бинари/ключи, или по HYB-3.5 для `generic-http`.

## Пользовательская hybrid-политика (HYB-3.1, 2026-12-12)

`src/core/hybrid-policy.ts` — политика гибрида как данные: схема
(`HYBRID_POLICY_JSON_SCHEMA`, `additionalProperties: false`), строгий
валидатор `validateHybridPolicy` и чистая функция решения
`evaluateHybridPolicy`. Решение принимается по ожидаемой полной стоимости
при ограничении удержания и egress-границах, а не по одному successRate.

| Поле | Смысл/дефолт |
|---|---|
| `retentionTarget` | Цель удержания качества; по умолчанию `0.95`, диапазон `(0, 1]` |
| `maxFullCostPerAcceptedUsd` | Потолок полной стоимости за принятый артефакт (`null` — без потолка) |
| `localOnlyClasses` | Классы, которым облачный egress запрещён полностью |
| `sensitiveClasses` | Чувствительные классы: облако только к провайдерам из allowlist |
| `costTier` | `economy` \| `balanced` \| `quality` (дефолт `balanced`) |
| `exploreShare` | Доля explore-бюджета; `null` → по tier (`0.02/0.05/0.1`) |
| `providerAllowlist` | `null` — без ограничений; иначе только перечисленные провайдеры |
| `egressAllowlist` | Разрешённые хосты; точное имя или `*.суффикс` |
| `approvalBeforeCloudEscalation` | Требовать approval перед облачной эскалацией (ST-143.3) |
| `referencePriceOverrides` | Датированные override референсных цен (книга HYB-0.3) |

Невалидные комбинации отклоняются: класс одновременно local-only и
sensitive; sensitive без явного `providerAllowlist`; непустой
`egressAllowlist` при пустом `providerAllowlist`; недатированные override
цен; неизвестные ключи.

Семантика решения: local-only → `target: local`, egress запрещён полностью;
sensitive → облако только из allowlist (нет провайдера = отказ); потолок
задан, а стоимость неизвестна → `ceilingUnverifiable: true` (unknown ≠ $0);
стоимость выше потолка → `target: local`; `approvalRequired` — только для
маршрутов в облако.

Паритет схем ядро = RPC-зеркало `HybridPolicySchema` проверяется тестом;
CLI: `node scripts/hybrid-bench.mjs policy --input <policy.json>` (exit 1
построчно для невалидного входа). GUI/dashboard в этой задаче не меняются —
схема готова к потреблению. Применение политики в маршрутизации (enforce) —
HYB-1.3, по-прежнему блокировано гейтом HYB-1.2 (shadow —
insufficient-data на старом корпусе; kill-gate HYB-0.2 пройден 20.12.2026 на
платных повторах; перепрогон shadow по 78 платным попыткам (HYB-1.5) дал win
на повторах тех же задач, но enforce требует выигрыша на различных задачах —
HYB-1.6).

## Pareto weekly-отчёт (HYB-3.2, 2026-12-12)

`src/core/hybrid-weekly.ts` собирает недельный Pareto-отчёт по записям попыток
hybrid-bench (`HybridAttemptRecord[]`, HYB-0.1) — в дополнение к
`weekly-compounding.ts` (ST-121.4), который агрегирует строки истории steward и
gate-outcomes. Записи группируются по ISO-неделе (UTC) поля `recordedAt`;
записи с непарсируемой меткой учитываются только в общем срезе и увеличивают
`totals.invalidRecordedAt`.

Каждый недельный срез повторно использует `buildHybridBenchReport`: по рукам —
принято/всего задач со знаменателями, парное удержание vs контрфактика
always-cloud (`cloudAccepted`/`cloudTasks`, `pairedTasks`), экономия полной
стоимости vs always-cloud, p50/p95 времени до принятого артефакта, доли
first-pass, распределение причин эскалаций и строки по классам. Полная стоимость
включает double-pay: задача router-руки, принятая облачной попыткой после
локальной неудачи, оплачивается локальной + облачной попытками (билдер исходов
HYB-0.1 перестаёт считать после принятия). Неизвестная стоимость исключается из
средних и остаётся видимой (`costUnknownAccepted`, `costUnknownAttempts`); когда
известной стоимости нет, экономия — `null`, никогда не $0 (HYB-0.3).

Оговорка методики стоит рядом с числами дословно: «Контрфактическая оценка ≠
бухгалтерская цифра» — always-cloud является контрфактическим базисом на том же
корпусе задач, а не счётом-фактурой.

CLI: `node scripts/hybrid-bench.mjs weekly --input <attempts.jsonl>
[--out <weekly.json>]` печатает русский markdown-отчёт; exit 1 при ошибках
парсинга входа (отчёт при этом всё равно пишется).

Снимок по реальным данным: `docs/hybrid-3.2-weekly-report.{md,json}` сгенерирован
из датасета HYB-0.2 (`docs/hybrid-0.2-attempts.jsonl`): 1 неделя (2026-W50),
always-cloud 3/6 принято, always-local 0/2, экономия `null` (стоимость облака не
отчитывается). Тесты агрегации: `test/unit/test-hybrid.mjs` (60 проверок).

## Универсальный реестр провайдеров и generic HTTP (HYB-3.5, 2026-12-12)

`src/core/hybrid-providers.ts` — реестр провайдеров: пресеты, строгая валидация
конфига, билдеры запросов OpenAI/Anthropic-совместимых режимов и capability-probe.
`src/invokers/generic-http-invoker.ts` — generic HTTP-инвоукер за ним. Два режима
совместимости: `openai` (`/chat/completions`, tools, structured output; модели —
`/models`) и `anthropic` (Messages API `/v1/messages`; модели — `/v1/models`).
Билдеры отдают только url/headers/body — секрета в выходе билдеров нет; auth-заголовки
добавляются в момент invoke.

| пресет | режимы совместимости | модели | режимы auth | live-smoke |
|---|---|---|---|---|
| `deepseek` | openai `https://api.deepseek.com`, anthropic `https://api.deepseek.com/anthropic` | `deepseek-chat`, `deepseek-reasoner` | bearer, api-key-header | pending-auth (ключа на этой машине нет) |
| `gigachat` | openai `https://gigachat.devices.sberbank.ru/api/v1` | `GigaChat-2-Max`, `GigaChat-2-Pro`, `GigaChat-2-Lite` | oauth-token, bearer | pending-auth (ключа на этой машине нет) |

Валидация (`validateHybridProviderConfig`): `https` обязателен (обычный `http` —
только для loopback-хостов с явным `allowLoopback`, для тестов); metadata- и
link-local/private-хосты блокируются (`169.254.169.254`,
`metadata.google.internal`, `100.100.100.200`, `169.254/16`); креденшлы в URL
отклоняются; каждый fetch идёт с `redirect: 'error'` — редирект не может увести
на metadata-адрес; ключи существуют только как ссылки `${secret:NAME}` —
открытые ключи отклоняются, инвоукер резолвит значение через внедрённый резолвер
и никогда его не логирует (ошибки редактируются в `***`).

Цены: оба пресета намеренно поставляются с `referencePrices: []` — цены не
хардкодятся из блогов или памяти. Датированные записи (`priceAsOf` + `source`,
`ReferencePriceEntry` из HYB-0.3) можно добавлять по провайдеру; вторичные
источники детектирует `isSecondaryPriceEntry` — их надо считать непроверенными.
Пока датированных записей нет, книга HYB-0.3 по умолчанию пуста, и неотчитанная
стоимость остаётся `unknown`, никогда не `$0`.

Probe (`probeHybridProvider`): GET списка моделей по режиму совместимости и
датированные кэшируемые факты — `models` из ответа, `contextTokens`,
`toolCalling`, `streaming` и `structuredOutput` честно `null` (эндпоинты моделей
их не аттестуют), `usageReturned` — только по явному completion-ping.
`isHybridProviderProbeFresh` (TTL 7 дней по умолчанию) помечает свежесть для
будущей матрицы HYB-3.7 и признаков HYB-1.1.

`GenericHttpInvoker` трактует `providerId` как отдельное измерение от enum
харнессов: он намеренно НЕ добавлен в `HARNESS_VALUES`/`resolveInvoker` (без
изменений схемы тулзов); проводка в execution loop и circuit-breaking — HYB-3.6.
Перед первым запросом инвоукер оценивает политику HYB-3.1 (`evaluateHybridPolicy`)
по хосту эндпоинта: запрет или local-only → exit 2 без единого fetch;
`approvalRequired` → отказ (инвоукер не может одобрять). Usage ответа
нормализуется через HYB-0.3 (`normalizeParsedUsage`) с датированной книгой
провайдера — estimated только по датированным записям, иначе `unknown`.
Путь bundle degrade-to-prompt для `generic-http` (HYB-2.4) не изменился и теперь
имеет за собой настоящий инвоукер для проводки в HYB-3.6.

CLI: `node scripts/hybrid-bench.mjs providers [--input <provider.json>]` печатает
пресеты или валидирует один конфиг. Доказательства приёмки: тесты с fake
`node:http` loopback-сервером в `test/unit/test-hybrid.mjs` (70 проверок — оба
режима invoke + нормализованный usage, estimated по датированной книге,
probe-модели/свежесть, отказ по egress с неизменным счётчиком хитов, редакция
echo-secret 500). Live-smoke по обоим пресетам честно остаётся pending-auth, пока
не появятся ключи.

## Gated enforce Router v2 (HYB-1.3, 2026-12-12)

`decideHybridRouterV2Enforce` (src/core/hybrid-router-v2.ts) соединяет shadow-предиктор HYB-1.2 с оценкой политики HYB-3.1. Это только механика: активация закрыта гейтом, и текущий гейт закрыт.

Слои решения по порядку:

1. **Сначала жёсткая политика.** Local-only классы, отказ egress (sensitive-класс без провайдера из allowlist, отсутствие endpoint host, провайдер вне allowlist) или превышенный потолок полной стоимости форсят `local` независимо от гейта и предиктора.
2. **Гейт.** Enforce требует записанный гейт `{shadowVerdict: 'win', killGatePassed: true}`. Текущая запись `HYBRID_ROUTER_V2_CURRENT_GATE` — `{shadowVerdict: 'insufficient-data', killGatePassed: true}`: компонент kill-гейта HYB-0.2 теперь **пройден** (три платных повтора 20.12.2026, pooled retention 24/24 при экономии 62,6% — см. секцию платных повторов выше), но записанный вердикт shadow остаётся `insufficient-data`: HYB-1.5 (20.12.2026) перегнал shadow/calibrate по 78 платным попыткам после фикса сэмплера (выборки ключуются задача+recordedAt, повторы корпуса считаются отдельно) и получил **win** на 24/24 применимых выборках (Brier 0.2588 против базлайна L2 0.2658; `docs/hybrid-1.5-shadow-2026-12-20.*`) — но это повторы тех же 8 задач с одинаковыми признаками снимка, доказательство слабее различных задач. Оставшееся предусловие — shadow-win на различных задачах/production-выборках (**HYB-1.6**). При закрытом гейте каждое решение — `enforced: false`, `canaryShare: 0`, маршрутизация только по политике: один пройденный kill-gate enforce не открывает.
3. **Применимость предиктора.** Ниже 3 выборок на класс предиктор не применяется; решение откатывается к политике без имитации выбора v2.
4. **Rollback по удержанию.** Когда наблюдаемое удержание падает ниже `policy.retentionTarget` (по умолчанию 0.95), решение откатывается в `cloud` с `rolledBack: true` и `canaryShare: 0`.
5. **Canary-слот.** Внутри гейта доля когорты — `policy.exploreShare` (economy 0.02 / balanced 0.05 / quality 0.1); слоты не ниже доли откатываются к политике.
6. **Ожидаемая полная стоимость при ограничении удержания.** Когорта идёт в `local` только когда ожидаемая полная стоимость известна и не превышает известную среднюю облачную; неизвестная стоимость идёт в `cloud` — дешевизна из отсутствия данных не предполагается (unknown ≠ $0, HYB-0.3). `approvalRequired` следует политике и относится только к облачным целям.

Продовый `route()` в src/router.ts не изменён; enforce-решение — чистая функция для вызывающих, проводка в исполнение остаётся выключенной до записанного shadow-win на различных задачах (HYB-1.6) — половина конъюнкции «kill-gate» пройдена 20.12.2026, win на повторах (HYB-1.5) её не открывает. Тесты: `node test/unit/test-hybrid.mjs` — закрытый текущий гейт (insufficient-data/true), win без kill-gate, открытые local/cloud/unknown-выборы, rollback, приоритет local-only, canary-слот и неприменимые классы.

## Калибровка Router v2 и sweep порогов (HYB-1.4, 2026-12-12)

`evaluateHybridRouterV2Calibration` (src/core/hybrid-router-v2.ts) оценивает предиктор HYB-1.2 на shadow-выборках и перебирает пороги решений. Функция только рекомендует: объект рекомендации всегда несёт `applied: false, requiresPolicy: true`, и ни порог, ни explore-доля не меняются без пользовательской политики (HYB-3.1) или canary HYB-1.3.

Калибровка: 10 бинов по предсказанной P(local first-pass) с числом выборок, средним предсказанным и наблюдаемой долей в каждом бине (null показывается как —, никогда как 0), общий и поклассовые/понедельные Brier и ECE со знаменателями. Предсказания внутривыборочные (статистика класса включает саму выборку; leave-one-out взгляд живёт в shadow-отчёте HYB-1.2), поэтому ECE/Brier здесь — диагностика калибровки, а не вневыборочные гарантии. Контрфактическая оговорка дословно рядом с числами: «контрфактическая оценка ≠ бухгалтерская цифра» — retention и стоимость в sweep считаются против always-cloud контрфактики, а не по бухгалтерии.

Sweep: сетка порогов [0.3 … 0.8] ведёт локально при p ≥ t по задачам, принятым always-cloud, с retention-proxy, ожидаемой полной стоимостью (задачи с неизвестной стоимостью исключены и посчитаны, никогда не $0) и экономией против always-cloud; рекомендованный порог максимизирует экономию при retention ≥ `retentionTarget` (по умолчанию 0.95). Сетка explore [0, 0.02, 0.05, 0.1, 0.2] смешивает среднюю облачную стоимость со стоимостью маршрутизации при рекомендованном пороге; рекомендованная explore-доля выдаётся только при confidence `ok`.

Дрейф: соседние ISO-недели (каждая ≥2 выборок) сравниваются по total variation distance распределений классов задач, мульти-меточных долей языков (приближённый TVD) и хэшей репозиториев; строки с TVD > 0.3 помечаются. Уровни доверия по применимым выборкам: <6 — `insufficient-data` (рекомендации принудительно null), <20 — `low`, иначе `ok`.

CLI: `node scripts/hybrid-bench.mjs calibrate --input <attempts.jsonl> [--out <calibration.json>]`. Физический снимок: `docs/hybrid-1.4-calibration-report.{md,json}` по датасету HYB-0.2 (2 выборки, 0 применимых — confidence `insufficient-data`, обе рекомендации null). Тесты: `node test/unit/test-hybrid.mjs` (81/81) — бины/ECE, sweep на сепарабельной фикстуре, детект дрейфа, неизменность политики и путь insufficient-data на реальных данных.

## Пресеты гибридного режима по шагам (HYB-2.3, 2026-12-12)

`resolveHybridStepPreset` (src/core/hybrid-presets.ts) разрешает пресеты шагов при флаге задачи/шага `hybrid: true` — это флаг маршрутизации, отличный от tool-permission policy с тем же именем "hybrid". Gate всегда `objective`.

| Вид шага | Типы задач | Пресет | Цель | Режим инструментов |
|---|---|---|---|---|
| planner/explore | read_file, алиасы explore/planner | planner-explore-local-readonly | local | read-only (подсказка ступени local-readonly) |
| edit | write_file, apply_diff, mission, run_tests | edit-local-patch | local | diff-first/schema-first (подсказка local-full) |
| review | review, github_create_pr, jira_update_task | review-policy | по политике HYB-3.1 | policy |
| other | всё остальное | policy-fallback | по политике HYB-3.1 | policy |

Лестница деградации: `hybridDegradationEnabled` включает её по умолчанию только в hybrid-режиме (hybrid + включённая эскалация); вне hybrid прежний явный opt-in (`escalation.degradation.enabled`) не меняется. Когда `hybrid` не является ровно true, резолвер возвращает null, и исполнение ведёт себя байт-в-байт как раньше (пустая инструкция отфильтровывается из префикса промпта) — регресс не-hybrid покрыт существующими сьютами эскалации/dry-run.

Флаги: `TaskDefinition.hybrid` (запланированные задачи, персистится в составе целого определения) и `MissionSpec.hybrid` (ad-hoc миссии, пробрасывается как `metadata.hybrid`, который читает исполнение). Dry-run превью: когда определение задачи несёт `hybrid: true`, его `DryRunTaskItem` получает аддитивный `plannedRoute` {preset, target, toolsMode, gate, degradationDefaultOn, taskClass}; RPC-схема `DryRunTaskItem` не имеет `additionalProperties: false`, поэтому лишнее поле проходит без изменений (rpc.ts не тронут). Путь run-panel в этой задаче не проведён — вызывающие там могут ставить `metadata.hybrid` напрямую. Тесты: `node test/unit/test-hybrid.mjs` (87/87) — таблица резолвера, таблица деградации, наличие/отсутствие `plannedRoute` в dry-run.

## Local Lab doctor (HYB-3.3, 2026-12-12)

`runLocalModelDoctor` (src/core/local-model-probe.ts) — первый экран онбординга поверх probe ST-129.14 (переиспользуется по каждой модели-кандидату, а не дублируется): `agent-steward local-model doctor [--json] [--load] [--tools-smoke]` проверяет доступность, тиер по VRAM-бюджету и строки по моделям {numCtx vs required, GPU %, CPU-spill, ttft (мс первого токена), tok/s из eval_count/eval_duration, опциональный tool-call smoke}. Тиер (`recommendedTierForVramDoctor` по байтам политики local-vram — `AGENT_STEWARD_VRAM_BYTES`, по умолчанию 8 GiB): small ≥8 GiB (triage/read-only/small patch), medium ≥16 GiB (плюс patch 9B), large ≥24 GiB (крупные Q4/MoE-кандидаты); тиер подтверждён только самим probe (ok/not_loaded без spill на уровне не выше тиера) — внешние бенчмарки ничего не подтверждают. Предлагаемый `num_ctx` — измеренные токены первого запроса плюс документированный запас (`LOCAL_MODEL_DOCTOR_CTX_MARGIN_TOKENS` = 4096, округление вверх до 1024) в виде текста Modelfile; doctor ничего не создаёт и не применяет (`setup --create` остаётся единственным путём записи Modelfile). Отсутствующие кандидаты попадают в `pullList` (`ollama pull …`). Коды выхода: 0 — хотя бы одна модель ok, 1 — доступна, но ok нет (деградация), 2 — Ollama недоступна (`doctorExitCode`); текст — `formatDoctorReport`, JSON — сырой отчёт. Подкоманда `probe` не изменилась.

Физический прогон на этой машине (политика по умолчанию 8 GiB, без `--load`): доступна, тиер `small` не подтверждён — qwen3-light даёт ctx_too_small (2048 < 4096), а mimo-v2.6:9b имеет medium-тиер и не загружена, exit 1; в pull list оба крупных кандидата. Тесты: `node test/unit/test-local-model-probe.mjs` (21 проверка) — границы тиеров, округление предложения, fake-Ollama пути ok/spill/unreachable с tool smoke.

## Failover-цепочки провайдеров и cooldown-леджер (HYB-3.6, 2026-12-12)

`src/core/hybrid-failover.ts` переносит gateway-приём failover в гибридную ступень: ступень исполнителя получает упорядоченную цепочку провайдеров из политики HYB-3.1 (`resolveHybridFailoverChain` — порядок реестра пресетов [deepseek, gigachat] плюс известные custom-провайдеры, отфильтрованные по `providerAllowlist`, когда он задан; сам allowlist при чистке в политике сортируется, поэтому порядок цепочки сознательно реестровый, а не текстовый порядок политики).

Цепочку двигают только **транспортные** ошибки (`classifyHybridTransportFailure`): HTTP 402 (Insufficient Balance) / 429 / 5xx как exit code инвокера, timeout (timedOut или exit 124) и сетевые ошибки (exit 1 с маркерами ECONN*/ETIMEDOUT/ENOTFOUND/fetch failed). Каждое переключение сообщается через инжектируемый `onSwitch` (аудит-хук, по образцу ST-143.4 `mission.cloud_failover`); gate-`fail` в цепочку не попадает — это вердикт, обрабатываемый вызывающим вне invoke (infra ≠ stable-fail, таксономия эскалации сохраняется), а локальный отказ (exit 2: egress/approval/secret/model) останавливает цепочку немедленно, а не ищет провайдера, который повторит тот же отказ. Когда все провайдеры легли транспортно (или вся цепочка в cooldown), исход — `infraFail: true` / `exhausted: true` с последним транспортным результатом: инфраструктурный сбой, а не fail задачи.

Cooldown: после `DEFAULT_HYBRID_FAILOVER_THRESHOLD` (= 3) подряд транспортных ошибок провайдер пропускается до `cooldownUntil` (дефолт `DEFAULT_HYBRID_FAILOVER_COOLDOWN_MS` = 5 минут; оба — параметры вызывающего, дефолты документированы здесь). Состояние — в SQLite-таблице `provider_cooldown_ledger` (ступень схемы to:19 в `src/db/schema.ts`, `SCHEMA_VERSION=22`; хранение в `src/db/cooldown-ledger.ts`), общей для всех клонов matrix-веера, чтобы мёртвый endpoint не долбился клон за клоном. После истечения провайдер полуоткрыт: одна пробная попытка; успех сбрасывает счётчик и очищает `cooldownUntil`, очередная транспортная ошибка перезаряжает cooldown от текущего момента. Время инжектируется (`now`) — тесты детерминированы. Две точки входа: `invokeWithHybridFailover` для invoke-цепочек и `createHybridFailoverExecutor` (StepExecutor-обёртка по образцу ST-143.4, двигает цепочку только на транспортных ошибках). Тесты: `node test/unit/test-hybrid.mjs` (93/93) — таблица классификатора, разрешение цепочки, чистые переходы cooldown, fake 402 → следующий работает, все легли → infraFail, gate-fail/local-refusal цепочку не двигают, SQLite roundtrip леджера на временной БД.

## Матрица возможностей харнессов и conformance-probe (HYB-3.7, 2026-12-12)

`src/core/harness-matrix.ts` строит машиночитаемую матрицу возможностей **из реестра инвокеров** (`HARNESS_VALUES`/`resolveInvoker` в `src/invokers/agent-invoker.ts`): binary и headless-аргументы берутся из `buildCommand({env:{}})`, usage/cost — из `HARNESS_USAGE_MATRIX` (HYB-0.3 — один источник, без дублирования), а семантические колонки (worktree-изоляция через steward cwd на шаг, флаги resume сессии, structured output, tool-policy) курируются по верифицированным контрактам инвокеров. `node scripts/harness-matrix.mjs` одной командой перегенерирует `docs/harness-matrix.json` и датированную таблицу в `docs/COMPATIBILITY.md` (генерируемая область между маркерами HYB-3.7); `--check` падает при дрейфе реестра.

Conformance-probe (`probeHarnessConformance`) запускает `--version` (fallback `-v`) и парсит версию. Живая проба на этой машине (12.12.2026): opencode 2.2.3, claude-code 2.1.337 и gemini 0.73.0 — `compatible`; бинарей codex, dsh-headless, acp и cursor-cli в PATH здесь нет, и они честно помечены `missing`. Для `dsh-headless` проба дополнительно проверяет shape хедлесс-интерфейса (`--headless run --help` упоминает `headless`): DeepSeek Harness запинен на **0.1.x** (developer preview с ожидаемыми breaking changes) — любая другая версия или потерянный shape дают `known-incompatible`, а не тихий мис-парсинг. Windows `.cmd`-шимы npm резолвятся по PATH и запускаются через cmd.exe с константными аргументами пробы.

Тесты: `test/integration/test-invokers.mjs` (паритет матрицы с реестром, парсинг версий + таблица пиннинга dsh, проба на fake-бинах каждого харнесса) и HYB-3.7 grep-гейт в `test-docs`. Новой сюиты нет: счётчики без изменений (165/176/161).

## Публичная Pareto-витрина (HYB-5.1, обновлено 2026-12-20)

`scripts/hybrid-pareto-showcase.mjs` выводит публичный артефакт
`reports/hybrid-pareto-0.2.json` из трёх датированных платных повторов HYB-0.2
от 2026-12-20 (`docs/hybrid-0.2-repeat-2026-12-20{,-r2,-r3}.json`, последний
`generatedAt` 2026-12-20T14:37:27.062Z) — pooled по задачам-прогонам (корпус
8 задач × 3 повтора = 24 task-run на руку), без повторного прогона bench.
Вердикт kill-gate **вычисляется** по записанному правилу (retention ≥ 95% при
полной экономии ≥ 30% или класс с локальным first-pass ≥ 60% и выигрышем по
полной цене), а не вставляется руками: pooled вычисляется **PASSED**
(retention 24/24 = 100%, экономия 62,6%, по повторам 46,6–76,5% — см. секцию
платных повторов выше; неизвестная цена никогда не показывается как $0, а в
этих повторах неизвестных счётчиков нет). Прежняя витрина из снимка
2026-12-12 (retention 33,3% при знаменателе 3, экономия `null`, NOT passed)
как публичное свидетельство замещена платными повторами; датированные
артефакты снимков сами не меняются. Evidence-страница
(`scripts/build-site.mjs`, ST-122.2) показывает датированные pooled-цифры и
таблицу по повторам — retention vs always-cloud, полную экономию или `null` с
причиной, first-pass по классам, методику — в секции `evidence-hybrid-pareto`;
тексты постов запуска (docs/POSTS.md, удалён пивотом 22.12.2026) несли те же датированные
цифры вместо обещаний, а 30-дневный замер ST-77.1 (ориентир ~2027-01-09)
теперь включает свежий Pareto-снимок в другой день. Сама публикация остаётся
ручным хвостом §3.5.

## Универсальные и RU evidence-рецепты (HYB-5.2, 2026-12-12)

Поверх Pareto-витрины HYB-5.1 в `docs/RECIPES.md` добавлены четыре
gate-passed рецепта гибрида для не-OpenCode путей (`src/core/recipes.ts`,
библиотека 9 → 13):

- `hybrid-deepseek-generic-http` — локальная попытка → объективный gate →
  эскалация в DeepSeek direct через generic-http (HYB-3.5). Записанный gate:
  `node test/unit/test-hybrid.mjs` на коммите `6756090` (fake-HTTP проводка
  провайдера HYB-3.5). Облачная нога — **pending-auth**: ключа на dev-машине
  нет (2026-12-12), живой вызов не заявлен.
- `hybrid-gigachat-generic-http` — та же форма для GigaChat (OAuth-токен
  только через `${secret:NAME}`). Тот же записанный gate локальной ноги;
  облачная нога **pending-auth**.
- `hybrid-ru-docs-gate` — русскоязычный сценарий: промпт и артефакты
  по-русски, gate на RU-текстах и локализации (`node test/unit/test-docs.mjs`
  на `af8cece`, HYB-5.1).
- `hybrid-dsh-conformance` — сценарий с `dsh`-исполнителем: conformance
  probe пинит хедлесс-интерфейс 0.1.x и проверяет shape вывода, честно
  падая в `known-incompatible` вместо тихого мис-парсинга (HYB-3.7).
  Записанный gate: `node test/integration/test-invokers.mjs` на `4b2e768`
  (probe на fake-бинах). Живой бинарь `dsh` на dev-машине отсутствует
  (verdict `missing` в `docs/harness-matrix.json`).

Контракт честности: библиотека рецептов требует `passed: true`, поэтому
записаны только ноги, которые действительно прошли; непроверенные ноги
помечены pending в промптах YAML рецептов и никогда не заявляются
пройденными. Реестр провайдеров не регистрирует датированных цен
(`referencePrices: []` намеренно), поэтому рецепты не содержат ценовых
утверждений; когда датированные цены появятся, они будут цитироваться
только из реестра HYB-3.5. Гейты ревью: grep-чек в `test/unit/test-docs.mjs`
(все четыре id + `pending-auth` + `referencePrices`, без утверждений
«бесплатно/дешевле всех») и `test/unit/test-recipes.mjs` (100 проверок,
размер библиотеки 13).

## Проверка

```bash
npm run build
npm run test:router          # формулы, flywheel, снимки, статические правила
npm run test:capability-map  # регрессия SQLite-карты после выноса формул
npm run test:lora-capability  # ST-51: адаптеры, shadow-only и canary-гейт
npm run test:docs
```

Контракт сабпата проверяет `test-router.mjs`: в том числе отсутствие `@opencode-*` и `src/db` в графе импортов, паритет формул с `capability-repo` и приоритет статического правила.
