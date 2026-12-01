# EXECUTION-LOOP — цикл v2.1 (спринты 38–43)

> Спека исполнительного цикла. North star: [CONCEPT.md](./CONCEPT.md) §6, §11.
> Безопасность: [SAFETY.md](./SAFETY.md). Статус компонентов: [CHANGELOG.md](../CHANGELOG.md).

## 1. Разрыв, который закрываем

Исторический разрыв (спринт 36); статус на 23.11.2026 — большинство пунктов закрыто (ARCH-1.1…1.3, PL-94/95/102/103, A-1). Оставшиеся дыры отмечены ниже.

- **Два мира исполнения.** Планировщик: `wrapper → opencode run → record-history → history`. Durable DAG: `runs/run_steps → resumeRun`. ~~Запланированная задача не создаёт durable-run.~~ **Закрыто ARCH-1.1:** `recordRegisteredRun` (`src/core/record-history.ts`) создаёт тот же `createRun`, что и ad-hoc путь; вердикт пишется в общую хеш-цепочку `gate_outcomes`.
- **Роутер не вызывается live.** ~~`routeStep` / `decideCapabilityRoute` отсутствуют в `index.ts` / `record-history.ts`.~~ **Закрыто PL-94:** `buildExecutionPlan` (`src/core/execution.ts`) вызывает `routeStep`, который внутри `src/core/router/dispatch.ts` использует `decideCapabilityRoute`; скомпилированный контекст доходит до исполнителя.
- **Карта не обучается.** ~~`recordCapabilityOutcome` не вызывается из горячего пути.~~ **Закрыто:** `recordGateVerdict` (`src/db/capability-repo.ts`) обновляет карту из вердиктов `pass`/`fail` с EWMA; `writeGateOutcome` (`src/core/execution.ts`) пишет только ledger, а learning вызывают `executeStepWithEscalation` (`execution.ts`) и `recordRegisteredRun` (`src/core/record-history.ts`) — ST-58.1.
- **Эскалация не живая.** ~~`escalateAfterGate` есть, но провал гейта идёт в retry/chain.~~ **Закрыто PL-93/PL-102:** `executeStepWithEscalation` в `execution.ts` вызывает `escalateAfterGate`; production-путь `runMission` включает эскалацию и передаёт `agentResultGate` по умолчанию (защита от повтора того же executor'а).
- **Нет ad-hoc входа.** Любой запуск требует регистрации: `schedule_task` + `run_task_now`; `once` — это `at` / `schtasks ONCE` / launchd. Цепочки/DAG/retry обходят расписание костылём force-маркера. *(Закрыто в AB-8: `run_mission` / CLI `run` / GUI / RPC.)*

Частично построено: контекст запуска (`src/db/run-context.ts`), per-task/per-window
бюджеты (`src/core/budget.ts`), целостность гейта (`src/core/gate-integrity.ts`),
worktree-изоляция (`src/core/worktree.ts`, `src/core/worktree-run.ts`).

Построено после спринта 36: ledger + provenance (`outcome_key`/`row_hash`/`prev_hash`,
`evidence_path` — ARCH-1.2/1.3), отложенные эффекты (`effect_intents`,
`effects_applied_at` — ARCH-4.1/4.2), контекст из ledger (`run-context.ts`, PL-94),
flake-aware эскалация (PL-93/102), egress-аудит (ARCH-6.1/6.2), очередь одобрений
с RPC/GUI и автоперезапуском (A-1, PL-95/103).

Остаётся на уровне дизайна: класс риска и компиляция политики, отдельный
gate-executor, полный egress-контроль (сейчас аудит решений), пер-таск token
budgets, экономические колонки ledger'а (см. §3) и автоприменение рекомендаций.

Подтверждение:

```bash
grep -rn "routeStep\|recordCapabilityOutcome\|escalateAfterGate\|planMission" \
  src/index.ts src/core/record-history.ts src/core/ps-wrapper.ts src/core/wrappers/bash.ts
grep -rn "createRun\|runs-repo" src/core/record-history.ts
```

## 2. Целевой кровоток

```
вход (ad-hoc / внутренний / registered)
       → intake (gate-спека + safety) → компиляция политики → approval?
       → createRun (durable, trigger_kind) → planner (декомпозиция)
       → для каждого шага:
            routeStep (static → capability, reliability, explore capped)
            → context compilation (окно модели + бюджет токенов)
            → capability issuance (TTL) → исполнение (worktree/sandbox)
                 внешние эффекты → effect_intents (не применяются)
            → GATE (hard, независимый, tamper-evident, flake-aware)
                 pass → применить intents → ledger → карта → пример
                 fail → escalate / retry / rollback → к роутингу
       → артефакт (diff/PR) → отчёт из ledger → обучение

сквозные: телеметрия (span/шаг) · живой бюджет · аудит · durable state
```

## 2.1 Классы входа (гибрид)

| Класс | Вход | Регистрация в ОС | Catch-up | Pause расписания |
|---|---|---|---|---|
| **Ad-hoc** | `run_mission` / CLI / GUI / RPC | нет | нет | нет (пауза run'а есть) |
| **Внутренний** | chain / DAG / retry / escalation | нет | нет | нет |
| **Registered** | cron / once / file / git / mcp-event / webhook | да (cron/once) | да | да |

Все три класса проходят **один** runtime. Различаются только источником триггера
и персистентностью шаблона.

ST-58.3 (уточнение ARCH-1.1): зарегистрированный тик **не** «только ad-hoc».
`--start` вызывает `beginRegisteredRun` (`src/core/record-history.ts`) и создаёт
durable-run через тот же `createRun`; `--finish` вызывает
`recordRegisteredRun` → `writeGateOutcome`, пишет вердикт в общую
хеш-цепочку `gate_outcomes` и обновляет `capability_map` тем же `recordGateVerdict`,
что и исполнение шага. `flake`/`infra_fail` в карту не попадают.

Инварианты:

1. Ad-hoc исполняется без единой записи в планировщике ОС.
2. Ad-hoc не обходит gate, политику, бюджет, ledger и аудит.
3. Внутренние запуски не консультируются с расписанием (force-маркер не нужен структурно).
4. Одинаковая спека через ad-hoc и registered даёт одинаковый маршрут и вердикт.
5. `trigger_kind` пишется в run и ledger; метрики честно разделяют классы входа.
6. Недоступность планировщика ОС не блокирует ad-hoc.

Lock/no-overlap для ad-hoc — по run/mission id и по workspace (не по имени задачи);
изоляция worktree предотвращает конкуренцию двух миссий в одном репо.

## 2.2 Объекты

| Объект | Что это | Персистентность |
|---|---|---|
| **Миссия** | цель + scope + gate-спека + safety + бюджет | опциональный шаблон; snapshot всегда в run |
| **Задача** | миссия-шаблон + регистрация триггера | только для registered |
| **Запуск** | durable-исполнение: шаги, попытки, вердикты | всегда |

## 3. Ledger (append-only, источник правды)

```sql
CREATE TABLE gate_outcomes (
  id INTEGER PRIMARY KEY,
  mission_id TEXT, run_id TEXT, step_id TEXT, task_type TEXT,
  trigger_kind TEXT,              -- adhoc | manual | chain | dag | retry | escalation | cron | once | file | git | mcp | webhook
  executor TEXT,                  -- local / cloud / model-id
  route_source TEXT,              -- static | capability | explore
  route_reason TEXT,
  gate_type TEXT,                 -- cmd | tests | lint | schema | diff | approval
  verdict TEXT,                   -- pass | fail | flake | infra_fail
  attempts_to_pass INTEGER, first_pass INTEGER,
  evidence_path TEXT,
  gate_hash TEXT, policy_hash TEXT, prompt_hash TEXT,
  model_version TEXT, tool_versions TEXT,
  effect_intents TEXT,            -- JSON: заявленные внешние эффекты
  effects_applied_at TEXT,        -- NULL, пока гейт не пройден
  tokens INTEGER, cost_usd REAL,
  counterfactual_cost_usd REAL, verification_cost_usd REAL,
  net_savings_usd REAL,
  time_ms INTEGER, overhead_ms INTEGER,
  escalation_from TEXT, escalation_to TEXT,
  example_ref TEXT, training_record_ref TEXT,
  prev_hash TEXT,                 -- хеш-цепочка: tamper-evident аудит
  created_at TEXT
);
```

> **Сверка с кодом (DS-3.4, ST-60.1):** DDL выше — целевой дизайн, а не дословная
> схема `SCHEMA_VERSION=15`. В реальной `src/db/schema.ts` (`GATE_OUTCOMES_DDL`)
> реализованы `outcome_key`, `mission_id`, `run_id`, `step_id`, `step_name`,
> `task_type`, `trigger_kind`, `executor`, `route_source`, `route_reason`,
> `gate_type`, `verdict`, `attempts_to_pass`, `first_pass`, `evidence_path`,
> `gate_hash`, `policy_hash`, `prompt_hash`, `model_version`, `prev_hash`,
> `row_hash`, `created_at`, эффекты `effect_intents`/`effects_applied_at`/
> `effects_status`/`effects_reason` и (с миграции 14 → 15) экономические поля
> `tokens`/`cost_usd`. Как и `effect_*`, они не входят в `GateOutcomeContent`
> и не влияют на hash-цепочку. Остальные экономические колонки
> (`counterfactual_cost_usd`, `verification_cost_usd`, `net_savings_usd`,
> `time_ms`, `overhead_ms`, `tool_versions`, `example_ref`,
> `training_record_ref`, `escalation_from/to`) и `capability issuance` (TTL)
> по-прежнему отсутствуют — это остаток дизайна §2, а не недоработка релиза.

- Реализация (ARCH-1.2/1.3) добавляет `outcome_key` (идемпотентность входа) и
  `row_hash` (self-hash строки): `verifyGateOutcomeChain()` сверяет и связь
  `prev_hash`, и self-hash, поэтому подмена последней записи цепочки тоже видна.
- `capability_map` — агрегат по ledger, не отдельная правда.
- Отчёт (43) и датасет (48) читают **только** ledger (`readGateOutcomeLedger()`).
- Нет ledger-строки — нет запуска.
- `prev_hash` даёт **tamper-evident** аудит: подделка заметна. Это **не граница
  безопасности** — у кого есть запись в файл, тот перепишет цепочку. Граница —
  изоляция прав и snapshot гейта.

### Поля capability_map (расширение)

`first_pass_rate REAL`, `avg_attempts REAL`, `decay_updated_at TEXT` (EWMA),
`parent_type TEXT` (иерархия при малых данных).

## 4. Целостность гейта (спринт 39)

**Реализовано (G-1.2):** при создании задачи `src/core/gate-integrity.ts`
фиксирует snapshot входов гейта — команду/файл хука, prompt и таймаут — с
SHA-256 в `PLUGIN_DIR/gate-snapshots/`, вне write-scope задачи. Перед запуском
гейта обе обёртки (Windows и POSIX) вызывают `gate-integrity.js verify`; при
расхождении хэша, отсутствии или повреждении snapshot гейт не выполняется,
запуск переходит в `error` с сообщением «snapshot mismatch». Snapshot
проверяет именно определение гейта, а не исходники репозитория, которые гейт
тестирует.

**Обязательная тест-атака в CI:** `test-execution-hardening.mjs` (Windows) и
`test-posix-e2e.mjs` (macOS/Linux) подменяют сгенерированный gate-файл/команду
на `exit 0` после создания snapshot и требуют падения запуска; оба теста уже
входят в `npm test`/`test:parallel`. Юнит-проверки хэша и CLI — в
`test-execution-pipeline.mjs`.

**Реализовано (ARCH-1.2/1.3):** `gate_outcomes` хранит `gate_hash`,
`policy_hash`, `prompt_hash`, а также `prev_hash` + `row_hash` — цепочка
проверяется `verifyGateOutcomeChain()`.

**Остаётся планом:** отдельный gate-executor, аудит-инцидент при расхождении
и перенос gate-файлов под привилегии, отличные от пользовательских.
Гейт по-прежнему **всегда hard**; shadow/canary — только для маршрутов и
адаптеров (49). Подмена самих тестов агентом текущей мерой не детектируется —
защита ограничена целостностью определения гейта.

### 4.1 Обязательная линтер-проверка (PL-66)

`qualityGate` задачи, меняющей TypeScript-исходники (`src/**/*.ts` в SCOPE
промпта/afterScript), обязан включать **обе** команды —
`npm run lint && npm run lint:baseline`. Одна `lint:baseline` не заменяет
обычный `lint` (и наоборот): это разные проверки. История — ARCH-3 гейтил
только сборку/тесты, поэтому `@typescript-eslint/array-type` дошёл до GitHub
Actions (run #312): Build/Test зелёные, «Lint (informational)» красный.

Подсказка в `dry_run` строится по тем же SCOPE-путям, что и PL-65:
`scopeModulesFromText()` → `qualityGateLintWarning()` добавляет в отчёт
предупреждение с префиксом `PL-66:` и явным списком пропущенных команд. Как и
PL-65, это warning, а не error: симуляция остаётся успешной. Fail-open — если
SCOPE не содержит `.ts`-модулей, предупреждения нет. Реестр ожидаемых команд —
`REQUIRED_LINT_CHECKS` в `src/core/dry-run.ts`; регрессия — `test-dry-run.mjs`.

<a id="crew-roles"></a>

## 4.1 Crew-роли и handoff worker → reviewer (ST-41)

Роль — это способ работы с артефактом шага, а не источник решений оркестратора.
Контракт зафиксирован в `src/core/crew.ts` и доступен через `agent-steward/core`:

| Роль | Разрешено | Запрещено |
|---|---|---|
| `worker` | `artifact.produce` | `artifact.review`, `gate.verdict`, `effect_intent.*` |
| `reviewer` | `artifact.review` | `artifact.produce`, `gate.verdict`, `effect_intent.*` |
| Оркестратор execution loop | `gate.verdict`, `effect_intent.record/apply` | — |

`buildWorkerHandoff()` собирает детерминированный артефакт
(`runId:stepName:handoff:attempt`) с отсортированными ключами артефактов прогона,
усечённым по лимиту выводом и контрольной суммой. `acceptReviewerHandoff()`
проверяет формат, версию, направление и identity шага перед передачей reviewer.
`assertNoRoleOverride()` отклоняет вывод агента с зарезервированными ключами
`gateVerdict`/`gate`/`verdict`/`effectIntents`/`effects`/`effectsAppliedAt` —
гейт и отложенные эффекты остаются за оркестратором (§5).

В `executeExecutionPlan` при `agentPolicies.roles !== false` после успешного
`worker`-шага loop сам строит handoff из вывода и зарегистрированных ключей
прогона; следующий `reviewer` получает его через `StepExecutionInput.handoff`,
а ключ фиксируется в `ExecutedStep.handoffKey`. Проваленный `worker` артефакт
не оставляет. `assertNoRoleOverride()` вызывается до `options.gate`, поэтому
подмена вердикта или Effect Intent не доходит ни до гейта, ни до ledger
намерений. Регрессия — `test-crew-roles.mjs` (13 проверок).

## 5. Отложенные внешние эффекты

Worktree не защищает от сети/API/БД. Поэтому:

1. До гейта агент **не выполняет** irreversible-действие, а пишет `effect_intents`.
2. Гейт проверяет артефакт **и** валидность intents (политика, egress, blast-radius).
3. `pass` → применение intents, запись `effects_applied_at`.
4. `fail` → discard intents; частично применённые — компенсация (saga, спринт 42).

## 6. Flake-aware вердикт

- Повтор гейта на том же артефакте (N=2) при подозрении на флак.
- verdict `fail` (вина агента) vs `flake` / `infra_fail` (шум/инфра).
- `flake` и `infra_fail` **не обучают** capability-карту.
- Quarantine стабильно флакующих гейтов + предупреждение пользователю.
- `attempts_to_pass` и `first_pass` пишутся всегда.

## 7. Роутинг, бюджет, issuance

- `routeStep(taskType)` до сборки контекста; `explore` — с capped бюджетом.
  EV-2.3: при `exploreBudget.enabled` детерминированный ε-greedy bandit
  (`src/core/router/capability-math.ts`) выбирает `local`/`cloud` вместо
  «не исполнять»; решение и расход записываются в маршрут. По умолчанию
  бюджет включён в `buildExecutionPlan`; `exploreBudget: { enabled: false }`
  сохраняет Legacy-поведение.
- Решение учитывает `first_pass_rate`, `avg_attempts`, EWMA-decay; мало данных → `parent_type`.
- **Живой бюджет** в durable-run: $ / токены / время / эскалации. При подходе к
  границе — даунгрейд модели или `review`; превышение → circuit-breaker.
  EV-2.3: счётчик `explore_budget_v1` (settings, UTC-сутки) списывается до
  старта исполнителя; лимит запусков/токенов → `review`, у границы → `local`.
- **Capability issuance на шаг**: scoped-конфиг + короткоживущие секреты, очистка
  после шага. База — существующие `permissions` и scoped-инъекция секретов.

## 8. Context compilation (спринт 41)

- Выполняется **после роутинга**: окно и бюджет токенов зависят от исполнителя.
- Пересборка при эскалации (другая модель → другое окно).
- Repo-map + отбор файлов + gate-passed примеры по типу задачи; дедуп, лимит,
  scrub секретов.
- Retrieval — bag-of-words векторы (подход `notification_embeddings`), без вектор-БД.

## 9. Приёмка (= CONCEPT §11)

1. Ad-hoc миссия с gate-спекой и safety-контрактом принята, политика скомпилирована,
   планировщик ОС не изменён.
2. Шаги смаршрутированы local-first с учётом reliability.
3. Гейт объективно верифицировал; провал экалировался/откатился без тихих отказов;
   irreversible не произошёл до pass.
4. Ledger показал честную net-экономию и escalation rate. DEEP-1: каждая
   проверка gate/eval оставляет `VerificationReceipt` (индекс, стабильный
   ключ, решение hit/miss/evicted, списанная стоимость); `verificationCache`
   и `netEconomyUsd` пересчитываются из чеков через
   `recomputeSavingsFromReceipts`, инвариант `recompute(receipts) === report.savings`
   проверяется golden-тестом в `test-budget.mjs`. Подмена чека ломает инвариант.
5. Карта обновилась, пример сохранён и переиспользован. EV-2.1: пример несёт
   `learningLoop`/`fromRunId`, а `verifyExampleReuse` сверяет ключи примеров с
   ключами, реально переданными исполнителю второго прогона — запись в карту
   сама по себе доказательством не считается.
6. Паритет: та же спека через registered даёт тот же маршрут и вердикт. EV-2.2:
   `compareStepRoutes` сравнивает маршруты по исполнителю и причине,
   `compareGateOutcomeParity` — вердикт/хэши/маршрут гейта; `runId`, `outcomeKey`
   и `trigger_kind` намеренно различаются (origin входов).

7. Фикс-набор задач за **4 недели** (28 дней): local `success_rate` и
   `first_pass_rate` не деградируют, чистая экономия остаётся положительной,
   eval не деградировал. Набор версионирован (`agent-steward.acceptance-dataset`
   v1.0) и строится **только из ledger** `gate_outcomes` — не из ручного списка.
   В набор попадают objective-гейты (`verdict = pass|fail`, есть `gateHash`);
   `flake`/`infra_fail` и subjective-записи исключаются, метки `stable_pass` /
   `stable_fail` выставляются большинством повторов (>= 0.8 при >= 2 выборках),
   иначе `unstable`. Секреты в путях доказательств маскируются.
8. Транспорт-независимость (EX-1.3): тот же план прогоняется через два
   `StepExecutor` с разными сериализуемыми дескрипторами (`opencode` и
   `mission-wrapper`). Результаты шагов и трассировки обязаны совпадать
   побайтово, а сам план — не мутироваться; различаются только `runId` и
   идентичность транспорта. Регрессия — `test-execution-pipeline.mjs`.

### Владелец, горизонт и пороги (EV-1.2)

| Метрика | Владелец | Горизонт | Порог |
|---|---|---|---|
| `success_rate` фикс-набора | мейнтейнер agent-steward (цикл приёмки §11) | 28 дней / 4 недели, пересмотр еженедельно | абсолютный пол `0.25` (снимок 2026-11-25: `0.2593`) и не ниже baseline − `0.02` |
| `first_pass_rate` фикс-набора | тот же владелец | 28 дней / 4 недели | абсолютный пол `0.40` (снимок: `0.4208`) и не ниже baseline − `0.02` |
| `net economy`, USD | тот же владелец | 28 дней / 4 недели, контрфактика по `SAVINGS.md` | `> 0` и не ниже baseline − `1` USD |

Метрики доступны в `self_analysis` и `get_analytics` без изменения схемы
инструментов (поля `acceptance.metrics` и `acceptance.dataset`). Формат метрик —
`agent-steward.acceptance` v1.0; источник всегда `gate_outcomes.ledger`.

### CI-гейт «eval не деградировал» (EV-1.3)

- Снимок: `reports/acceptance-baseline.json` (версия, время, строки ledger,
  история запусков и метрики). Обновляется вручную `node scripts/acceptance-gate.mjs --collect`.
- Проверка: `node scripts/acceptance-gate.mjs --check` в job `acceptance-gate`
  `.github/workflows/ci.yml`. Метрики пересчитываются по сохранённым строкам при
  сохранённом времени → результат детерминирован и не зависит от живой БД.
- Гейт зелёный только вместе с метриками EV-1.2: проверяются размер набора,
  абсолютные полы, baseline-деградация и нулевой паритетный mismatch.
- Откат при FAIL: `git checkout HEAD -- reports/acceptance-baseline.json`,
  `npm run build`, `node scripts/acceptance-gate.mjs --check`; артефакт
  `reports/acceptance-gate.json` загружается в CI при любом исходе.

### ST-64.1 — реальный eval-корпус и еженедельная миссия

Синтетический прогон ST-40 (12 объективных гейтов, `0.6667 → 0.9167`) остаётся
демонстрацией механики и в реальные метрики не входит. Для честного цикла из
замороженного снимка `2026-11-25` строится **реальный корпус** из всех
стабильных кейсов ledger: 27 задач (7 `stable_pass`, 20 `stable_fail`), формат
`agent-steward.eval-corpus.real` v1.0, `evidence: measured`, `synthetic: false`,
хэш SHA-256 (16 hex) по составу кейсов. Корпус закоммичен в
`reports/eval-corpus-real.json` и при необходимости пересобирается детерминированно
из `reports/acceptance-baseline.json`.

Еженедельная миссия (понедельник 09:00 Europe/Moscow, `0 9 * * 1`) запускается
`node scripts/acceptance-gate.mjs --weekly` и пишет `reports/weekly-eval.json`.
Метрики на фиксированном корпусе: 76 объективных гейтов, `first_pass_rate`
`0.2237`, 27 уникальных проверок + 49 повторов = `$0.054` стоимости верификации,
чистая экономия `2.5833 − 0.0004 − 0.054 = $2.5289`. Гейт сверяет формат,
размер 20–50, хэш корпуса, пол `first_pass_rate >= 0.2`, положительную net-экономию
и отсутствие недельной деградации (>−`0.02` по доле и >−`$0.1` по экономии).
При FAIL откат: `git checkout HEAD -- reports/eval-corpus-real.json
reports/weekly-eval.json`, `npm run build`, повторный `--weekly`.

### ST-64.3 — холодный старт и chaos без sandbox/CI

Живые зонды локальной модели `ollama/qwen3-light:latest` запускались через Code Mode плагина в двух режимах: event-only (`ST64-COLD-EVENT` через `emit_event`) и привязанный к ОС (`ST64-COLD-OS` через cron). Оба были read-only, с `costUsd:0` и вернули meta-ответы про 403 вместо запрошенной цитаты из `ROADMAP.md`; `answerVerified:false` зафиксирован в `reports/ST-64-coldstart.json`. По завершении зонды удалены из БД и ОС-планировщика.

`node scripts/chaos-program.mjs` запускает уже существующие сценарии без своего sandbox и CI: `test-chaos-dag.mjs` (kill -9 во время шага, живой lease не трогается, истёкший финализируется, attempt растёт), `test-run-journal.mjs` (property-based PRNG `0x57434f4c`, 24 раунда lease race; soak 120 записей WAL с чекпойнтами и переоткрытиями, `integrity_check=ok`) и `scripts/verify-coldstart.mjs` (проверка свидетельства зондов). Итог — `reports/ST-64-chaos.json`, 3/3 фазы.

Цикл НЕ считается замкнутым: ST-63.6 по-прежнему позволяет локальному агенту завершиться `success` без проверки содержания ответа. ST-44/45/47 до устранения этого не подключались.

#### ST-63.13 — рекомендации по `answerExpect` и легким моделям

ST-63.6 проверяет наличие ожидаемых подстрок в ответе агента; если легкая локальная модель (например, `ollama/qwen3-light:latest`) отвечает несвязанным текстом, прогон честно получает `status:"partial"` с причиной content gate — это не сбой инфраструктуры и не «прогон не состоялся», а несовпадение текста. Живой зонд `ST63E-EVENT-PROBE` (runId 973, 36118 мс, 244 токена, 0 USD) показал ровно такой случай: Quality Gate пройден, но текст ответа не содержал `ST63E-EVIDENCE-OK`.

Рекомендации для задач с точными токенами в `answerExpect`:

- использовать модель покрупнее, которая надежнее следует инструкции «ответить ровно этой строкой»;
- либо просить structured output (фиксированную схему/формат ответа) вместо произвольного текста;
- при необходимости добавить одну повторную попытку с ужесточенным промптом, чтобы отделить «модель не справилась» от «прогон не состоялся».

Начиная с ST-63.13 причина `partial` в истории и логе обёртки содержит эту подсказку (маркер `ST-63.13:`), поэтому диагноз виден без обращения к документации. Подсказка добавлена в оба места вычисления вердикта — TypeScript (`resolveWrapperRecordVerdict`) и PowerShell (`Get-RecordVerdict`), чтобы причины совпадали.

### LP-1.1 — критерии датасета staged LoRA

Датасет для офлайн-дообучения адаптера — версионированный срез того же ledger
`gate_outcomes`, что и приёмка §11. Формат `agent-steward.lora-dataset` v1.0;
`buildLoraDataset()` строит его из objective-строк с `gateHash`, строго по критериям:

| Критерий | Значение | Проверка |
|---|---|---|
| Источник | только `gate_outcomes.ledger` | `validateLoraDataset` → `source_ledger` |
| Объём | не менее 20 кейсов | `volume` |
| Стабильность | не менее 2 повторов, доля большинства ≥ `0.8`; метки `stable_pass`/`stable_fail` | `stable_share` ≥ `0.8`, кейсы `unstable` отбрасываются |
| Дедупликация | по `caseId` (SHA-256 ключа группировки) | `dedup` — все `caseId` уникальны |
| Секреты | маскируются повторно во всех текстовых полях | `secrets_masked` |
| Версия | `LORA_DATASET_VERSION = "1.0"` | `dataset_version` |
| Онлайн-обучение | **запрещено** (`onlineLearning: "forbidden"`, `criteria.onlineLearning: false`) | `online_learning_forbidden` |

Ни один вызов `buildLoraDataset()` не принимает флаг онлайн-обучения и не
обращается к сети: данные приходят только из ledger. Дообучение адаптера
допускается только офлайн и только после зелёного `validateLoraDataset()`.
Регрессии лежат в `test-self-analysis.mjs` (проверка критериев и мутации,
ломающие каждую проверку).

Тесты: E2E всего среза + chaos (`kill -9` посреди миссии) + атака на гейт +
попытка irreversible до pass + недоступность планировщика ОС.

## 10. Архитектурные решения: что отклонено и почему

| Предложение | Решение | Причина |
|---|---|---|
| Soft-gate / canary для **приёмки** артефакта | ❌ отклонено | Ослабляет keystone: побочные эффекты по «мягкому» вердикту. Canary — только маршруты и адаптеры (49). |
| AOCL как нормативная модель слоёв | ❌ не опираемся | Стандарт не подтверждён. Интероперабельность — через MCP (уже используется) и стабильные форматы YAML/SQLite. |
| OPA/Rego или Cedar как движок политик | ⏸ отложено | Внешняя зависимость против «мало deps / одна машина». Достаточно компилятора политики в существующий enforcement. |
| Hash-linked ledger как «доказуемость» | ✅ переформулировано | **tamper-evident аудит**, не граница безопасности. |
| Вектор-БД / «динамический RAG» | ❌ отклонено | Durable state уже есть; retrieval — на существующих bag-of-words векторах. |
| Capability-токены как OAuth/JWT | ⏸ упрощено | Локальная одна машина: scoped-конфиг + TTL-секреты дают тот же эффект без инфраструктуры. |
| «Сначала зарегистрируй задачу» для одноразовой работы | ❌ отклонено | Гибрид: ad-hoc — полноправный вход; регистрация опциональна. |

## 11. Границы (CONCEPT §8)

- Миссии ограниченные, с явным критерием; не open-ended swarm.
- Облако — эскалация, не замена способной модели.
- Локальный control plane, одна машина; базовый путь работает без Docker и без
  локальной модели.
- Планировщик ОС опционален; его недоступность не блокирует ядро.
- Критичное — человеку: гейт поднимает пол, не потолок.