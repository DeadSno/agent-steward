# VISION-SCOPE — горизонт и скоуп agent-steward

> Статус: утверждён решением мейнтейнера, **вариант B** (10.12.2026). Дата и baseline HEAD:
> 2026-12-10, `102d322` + релизный коммит `0.1.0` (ветка `dev`). Версия пакета на dev — 0.1.5 (релиз 20.12.2026,
> тег `v0.1.5`, публикация через CI завершена; предыдущая опубликованная 0.1.4 — релиз 15.12.2026, тег `v0.1.4`); публикация — только тегом `vX.Y.Z` через CI (см. §6). Связанные документы:
> [docs/CONCEPT.md](./docs/CONCEPT.md) (§13 — стадии развития), [ROADMAP-STRATEGY.md](./ROADMAP-STRATEGY.md)
> (позиционирование), [ROADMAP.md](./ROADMAP.md) (очередь §1 и реестр §3),
> факт против скоупа — по [CHANGELOG.md](./CHANGELOG.md).
>
> **Актуализация 22.12.2026 (пивот):** целевой фокус — **verified subagent delegation** на базе Hybrid Gate Router. §1, §3 и §4 отражают целевой скоуп; детальный keep/freeze/remove, этапы SCOPE-2…SCOPE-5 и KPI — в **§11**. §6–§10 — историческая фиксация релиза 0.1.0/0.1.1 и процесса dogfooding (не отменяет §11).

## 1. Назначение и принципы

agent-steward — локально-первый слой **верифицированного делегирования сабагентам** для OpenCode и других харнессов: bounded task → выбор исполнителя/модели → изолированная попытка → объективный Quality Gate → эскалация по артефакту (fix-not-redo) → вердикт и полная стоимость в леджер → обучение карты способностей. DAG, матрицы, worktree-изоляция и durable-слой — механика этого контура, а не отдельные продукты. Принципы (CONCEPT §13–14, ROADMAP-STRATEGY):

- **Фокус после 22.12.2026.** Всё, что не усиливает контур «делегировать → проверить → эскалировать по артефакту → записать цену → научиться», выводится из продукции (порядок — §11).
- **Бесплатно и open source навсегда.** MIT, без SaaS, аккаунтов и облачной телеметрии.
- **Данные локально.** Control plane, история, логи и аудит — на машине пользователя.
- **Честные метрики.** Каждая цифра публикуется со знаменателем, датой и источником;
  методика — рядом (ROADMAP §4, правило 9).
- **Fail-open по умолчанию, fail-closed для явной изоляции** (правило 7 ROADMAP §4).
- **Скучные технологии.** Минимум зависимостей, аддитивные миграции, стабильные форматы
  (pipeline YAML, SQLite ledger) вместо привязки к схемам чужих слоёв.

## 2. Горизонты

| Горизонт | Содержание | Критерий выхода |
|----------|------------|-----------------|
| **Релиз 0.1.0** (волна 2g, следующая) | Первый публичный релиз после стабилизации ядра: тег `v0.1.0`, публикация CI, MCP Registry, сабмиты листингов, посты | DoD §6 выполнен полностью |
| **0.x — стабилизация** | Закрытие R1–R6 по [ROADMAP.md](./ROADMAP.md) §1; доказательная база §3.4; кросс-харнес adapter #1 и capability feed (ST-131.x, ST-132.1 — WAVE-2f) | §1 = 0 правдиво; CI 3 ОС зелёный; doc-gate зелёный; облачный живой смоук adapter #1 с реальными credentials |
| **1.0.0 — универсальность** | CONCEPT §13.4 Stage 2–3: mission runtime независимо от OS-scheduler, Agent Executor Interface, любой агент через MCP или стандартные API | Стабильные публичные контракты pipeline/ledger; адаптеры харнессов по запросу (ST-122.4) |

## 3. Скоуп включён (целевой, после пивота 22.12.2026)

- **Контур верифицированного делегирования:** mission/ad-hoc run как основной вход,
  pipeline-as-code и DAG (`dependsOn`, `nextTaskOnSuccess`/`nextTaskOnError`), матрицы
  fan-out, worktree/guard/write-scope, durable-слой (journal, leases, идемпотентность,
  DLQ, recovery), `dry-run`.
- **Исполнители и контракт:** `src/invokers/` (`agent-invoker.ts`, `generic-http-invoker.ts`,
  `tool-policy.ts`, `usage-parser.ts`); адаптеры OpenCode (тонкий), Claude Code, Codex,
  generic HTTP (DeepSeek/GigaChat/любой OpenAI-совместимый endpoint), локальные
  Ollama/LM Studio; контракт делегирования (`delegation-contract.ts`, `delegation-gate.ts`,
  `delegation-report.ts`), роли worker→reviewer (`crew.ts`, базовый `agents.ts`).
- **Приёмка и эскалация:** `gate-spec.ts`, `gate-integrity.ts` (снапшоты, маски,
  suspicious-pass, карантин), таксономия pass/fail/flake/infra_fail; эскалация по
  артефакту fix-not-redo (`escalation.ts`, `escalation-context.ts`, `hybrid-bundle.ts`,
  `degradation-ladder.ts`); `context-cache.ts`, `prompt-budget.ts`; бюджет/леджер полной
  стоимости (`budget.ts`, `cloud-spend-cap.ts`, `provider-budgets.ts`, `savings*.ts`).
- **Роутинг:** `src/core/router/` (L1 статические правила, L2 capability-математика,
  L3 planner только декомпозиция), `hybrid-policy.ts`, `hybrid-presets.ts`,
  `hybrid-failover.ts`, `hybrid-providers.ts`, `hybrid-usage.ts`, `routing-config.ts`,
  `routing-spend.ts`, `routing-tools.ts`, `model-profile.ts`; `hybrid-router-v2.ts` —
  только shadow (enforce выключен до shadow-win на различных задачах, HYB-1.6).
- **Local Lab (в части роутинга):** `local-model-probe.ts`, `local-model-setup.ts`,
  `local-vram.ts`, `local-model-recommend.ts`, `local-models-status.ts`,
  `local-models-economics.ts`, `local-ctx.ts`, `doctor.ts` в части маршрутизации.
- **Доказательность:** корпус/бенч/недельные отчёты (`hybrid-bench.ts`,
  `hybrid-weekly.ts`, `weekly-compounding.ts`, `eval-shadow-win.ts`, `eval-suite.ts`),
  честная экономика с датой и знаменателем.
- **Поверхности:** `core-entry.ts` (`./core`), `mcp.ts` как основной универсальный вход,
  тонкий CLI, тонкий OpenCode-адаптер (`index.ts`, `runtime.ts`), SQLite с аддитивными
  миграциями, лёгкий CLI-отчёт по использованию/стоимости.
- **Документация и CI:** целевые языки — EN + RU (zh/tr сохраняются до SCOPE-3, но не
  развиваются и снимаются с обязательного locale-гейта вместе с SCOPE-3); 3-OS CI и
  chaos/nightly для durable-слоя (Windows — первый класс и ров).
- **Текущая поверхность 0.1.5:** пока несёт scheduler/UI/RPC/i18n/уведомления/аналитику и
  37 инструментов / 65 RPC-методов; это объект SCOPE-2…SCOPE-4, а не целевой скоуп.

## 4. Скоуп НЕ включён

- SaaS, аккаунты, платные функции, облачная телеметрия.
- **Периферия (выводится пивотом, SCOPE-2…SCOPE-4):** OS scheduler и триггеры
  (cron/one-shot/file/git/webhook/MCP-events/automations), HTTP-дашборд и RPC/`serve`,
  i18n и locale-файлы, уведомления/Telegram/нативные тосты, одобрения и их API,
  триаж/`local-ai`, шаблоны/перенос задач/профили/интеграции/обратная связь, побочные
  продукты (`recipes.ts`, `verified-chat.ts`, `scaffold.ts`), аналитика/Prometheus/OTEL/
  self-analysis/daygate (кроме одного лёгкого CLI-отчёта), сайт/листинги/посты.
- **Заморожено (не развивать, вне default-профиля):** Router v2 enforce и flywheel/LoRA
  (`dataset-export.ts`, `lora-capability.ts`, `ab-local.ts`, `agents-advanced.ts`,
  `calibration-apply.ts`); `runner-docker.ts`, `runner-ssh.ts`; адаптеры `cursor-cli`,
  `acp`, `dsh-headless`, `dsh.ts`; cross-run memory (`cross-run-memory.ts`,
  `cross-run-memory-store.ts`, `memory-browser.ts`); `run-replay.ts`/`run-inspector.ts` —
  только опциональный CLI-lite.
- TUI/GUI-рендерер удалён решением CUT-1 (v0.0.13); HTTP-дашборд `src/server.ts` теперь
  тоже выводится (SCOPE-3).
- Локальный `npm publish` с рабочей машины — запрещён: публикация только тегом через
  `.github/workflows/release.yml` (OIDC + provenance).
- Изменение гранулярности `capability_map` (task_type, model, trigger_kind, executor) —
  отдельная задача со сменой `SCHEMA_VERSION`; миграции только аддитивные и идемпотентные
  (текущая `SCHEMA_VERSION=22`, следующая — по отдельному решению; см. §11).

## 5. Решения, зафиксированные этим документом

- **Вариант B мейнтейнера (10.12.2026):** один адаптер (#1 — Claude Code) и feed
  `capability_map` поднимаются в P1 сейчас (WAVE-2f); остальные адаптеры ST-122.4
  остаются отложенными по запросу.
- **Коррекция счёта очереди:** всего было 18 строк = 14 P2 + 4 P1. Прежние «19/5» —
  ошибка спецификации мейнтейнера-ассистента; верное число — 18/4. Запись — в
  [ROADMAP.md](./ROADMAP.md) §1 и CHANGELOG (WAVE-2f).
- **Пивот 22.12.2026 (решение владельца):** целевой фокус — verified subagent delegation
  на базе Hybrid Gate Router; периферия скрывается (SCOPE-2) и механически выводится
  (SCOPE-3/SCOPE-4), ядро доказывается (SCOPE-5). Детали, keep/freeze/remove и KPI — §11.
  Это решение уточняет вариант B от 10.12.2026 и не отменяет запреты §4; до выполнения
  SCOPE-2/3 код 0.1.5 и действующие locale-гейты остаются как есть.

## 6. DoD релиза v0.1.0 (волна 2g)

1. Очередь ROADMAP §1 равна нулю **правдиво**: все строки закрыты задачами с тестами,
   а не сняты из таблицы.
2. Локально и в CI (3 ОС): `npm test` EXIT 0, `lint:strict` 0 предупреждений,
   doc-gate (`node test/unit/test-docs.mjs`) зелёный.
3. Adapter #1 (Claude Code): живой смоук локального endpoint + контракт-тесты обоих
   режимов (cloud-mode на записанном fixture); живой облачный смоук — exit-критерий
   0.1.1 (поправка 2026-12-10, см. §7). Доказательства: [WAVE-2f-report.md](./reports/waves/WAVE-2f-report.md)
   (локальный смоук PASS — usage 13813/263, $0.060512; зонд 13683/225; timeout exit 124)
   и `test/integration/test-invokers.mjs` (контракт обоих режимов).
4. Тег `v0.1.0` создан; `.github/workflows/release.yml` публикует пакет (OIDC/provenance);
   npm `latest` = 0.1.0; MCP Registry `isLatest` = 0.1.0.
5. Сабмиты листингов из docs/LISTINGS.md (документ удалён пивотом 22.12.2026) фактически отправлены
   (статусы с датами в том же файле).
6. Посты о релизе содержат цифры со знаменателями и датами (gate pass rate, токены,
   CI-матрица) — без цифр «голым числом».
7. Демо связано из README.md (ST-72.2 §3.5 ROADMAP или transcript-артефакт WAVE-2f
   как минимум); README ≤ 500 строк, счётчики tools/RPC синхронны с кодом.
8. CHANGELOG и ROADMAP синхронны с релизом в том же коммите, что и тег.

## 7. Журнал изменений и известные ограничения

- **2026-12-10 — DoD 0.1.0 amended (cloud smoke → 0.1.1 gate, no credentials);
  known limitations: cloud smoke adapter #1; taskType-эвристика из имени задачи.**
  Номера разделов в задании WAVE-2g (§9.1/§4/§12) не совпадают с фактической структурой
  этого файла (§1–§6): поправка внесена в семантически верные места — п. 3 §6 (DoD),
  критерий выхода горизонта «0.x — стабилизация» в §2 и эта запись §7; перенумерация
  существующих разделов не выполнялась (на §1–§6 есть внешние ссылки).
- Известные ограничения релиза 0.1.0:
  - Живой облачный смоук adapter #1 (Claude Code) не входит в DoD 0.1.0: на релизной
    машине нет облачных credentials; облачный режим покрыт контракт-тестами на
    записанном fixture (`test/integration/test-invokers.mjs`). Живой облачный смоук —
    обязательный exit-критерий 0.1.1 с реальными credentials.
  - `taskType` в `capability_map` выводится из имени задачи (`normalizeTaskType` в
    `recordRegisteredRun`; `mission` — только при пустом имени) — эвристика, а не
    явный тип запуска; смена гранулярности карты — отдельная задача (см. §4).
- Очередь 0.1.1 (открывается после релиза 0.1.0): живой облачный смоук adapter #1,
  adapter #2, automations-overlay.
- **2026-12-10 — WAVE-3a (процесс dogfooding, гигиена релиза, probe-контракты).**
  Нумерация этого файла приведена в последовательность §1–§10 без перенумерации
  существующих разделов: добавлены §8 (замороженная очередь 0.1.1 по таблице scope),
  §9 (probe-контракты adapter #2 и Automations) и §10 (правила dogfooding).
  Ветка `dev`, версия 0.1.0, без новых тегов и без `npm publish`.
- **2026-12-10 — релиз 0.1.0 опубликован (WAVE-2g).** Тег `v0.1.0` → `897c424`
  (первая попытка: коммит `0b014a6`, Release run 48511876126 — fail на шаге
  `build:gui`; тег пересоздан после фикса `--if-present` по решению мейнтейнера,
  так как первая попытка ничего не опубликовала: npm 0.1.0 отсутствовал).
  Release run 48513408790 — success целиком: verify (windows+ubuntu), npm publish
  `--provenance` по OIDC (`latest` = 0.1.0 с 2026-12-10T09:39:38Z), MCP Registry
  `isLatest` = 0.1.0 (09:39:48Z), GitHub Release создан. Очередь 0.1.1 открыта —
  ROADMAP §3.7 (живой облачный смоук adapter #1, adapter #2, automations-overlay);
  новых тегов до 0.1.1 нет. Листинги и посты готовятся вручную мейнтейнером
  (docs/LISTINGS.md, docs/POSTS.md). Детали — [WAVE-2g-report.md](./reports/waves/WAVE-2g-report.md).

## 8. Очередь 0.1.1 заморожена по таблице scope (WAVE-3a, 2026-12-10)

Очередь 0.1.1 (открыта релизом 0.1.0, ROADMAP §3.7) заморожена в следующем составе;
новые P1 в очередь добавляются только решением мейнтейнера, записанным в ROADMAP и здесь.

Полный дамп очереди 0.1.1 на старт WAVE-3c (2026-12-10, решение мейнтейнера WAVE-3c п.0;
новые P1 в очередь добавляются только таким записанным решением):

| # | Пункт | Статус на старт WAVE-3c | Входной критерий | Exit-критерий | Источник |
|---|---|---|---|---|---|
| 1 | ST-131.4 — живой облачный смоук adapter #1 (Claude Code) с реальными credentials | Закрыта кодом в **WAVE-3g** (2026-12-11); волна — WAVE-3d (следом за 3c). Решение WAVE-3d pt0 (2026-12-11): в приёмку включён end-to-end stall→cloud (живая миссия 9B при включённой ollama завершается cloud-ступенью и пройденным гейтом); частичная приёмка строки 5 этим superseded. **Код pt2 (`02ab17b`) выполнен; живая часть отложена решением мейнтейнера 2026-12-11 («пока без живой миссии») до финансируемого ключа owner=maintainer**. **WAVE-3g (2026-12-11): живая часть выполнена честно до конца на доступном облачном endpoint:** смоук adapter #1 через secrets-store дошёл до реального endpoint Anthropic-совместимого API (402 Insufficient Balance, баланс $0.00 — транспортный путь и auth доказаны живым вызовом; финансируемый pong = топ-ап баланса мейнтейнером, ручной хвост, не код); живая stall→cloud миссия на 9B завершена пройденным hard-гейтом на cloud-ступени (run `e3ef6b2a-fe15-4869-bb75-b38b6e775b1e`, audit `mission-wrapper-local → mission-wrapper-cloud`, причина `local-failed`); lift переизмерен после миссии свежим артефактом (cloud-прогон в знаменателях: 462 gate outcomes, audit-эскалаций 1), кодовая очередь 0.1.1 = 0** | Окружение с облачным ключом; credentials — через secrets-store, без plaintext в репо/логах | Прогон на реальном облачном endpoint, usage/cost записаны в ledger; живая stall→cloud миссия на 9B завершена гейтом (runId+аудит в WAVE-3d-report); после миссии — переизмерение lift свежим артефактом из ledger с новым generatedAt, cloud-прогон в знаменателях (решение WAVE-3d2 pt0) | §2 горизонт «0.x — стабилизация», §7 |
| 2 | ST-122.5 — второй адаптер `AgentInvoker` (adapter #2) | **Выполнена в WAVE-3b** (CodexInvoker ST-133.2/3, `f30a697`) — выведена из очереди | Probe-контракты и выбор кандидата (§9) | Адаптер + контракт-тесты в `test-invokers.mjs` | §3, ROADMAP §3.7 |
| 3 | automations-overlay — vision-пакеты поверх ядра | **Выполнена в WAVE-3c п.3** (ST-134.2/134.3/134.4, коммит `a91de29`): модуль overlay, карта привязки (миграция 18), регрессии replay×3/двойной импорт/pause-resume/удаление нативной записи/budget kill, доки ARCHITECTURE/COMPATIBILITY; отклонений от набора из 7 семантик нет — выведена из очереди | Утверждённый набор семантик §9/WAVE-3a §3 | Реализация по набору без отклонений; регрессии replay×3, двойной импорт, pause/resume, удаление нативной записи, budget kill | ROADMAP §3.7 |
| 4 | ST-137 — npx-shim quickstart (P2) | **Выполнена в WAVE-3e** (коммит `d781daa`, проверено #1 тестом `test-package-exports.mjs`): `--version`/`-v` в CLI; исходный симптом «is not recognized» на npm 11.17/Node 26 не воспроизвёлся — реальный дефект был exit 2 на `--version` — выведена из очереди | Repro записан (ROADMAP §3.7, находка F2 WAVE-3a) | `npx -y agent-steward@0.1.0` работает или документирован workaround в quickstart | Решение мейнтейнера WAVE-3b п.5 |
| 5 | ST-139.1 — route-sensitive исполнение шага миссии (F1-R, P1) | **Выполнена в WAVE-3c п.1 + follow-up** (коммиты `3803a7c`, `5749cbd`): route-исполнители local/cloud, бюджет-гейт эскалации, аудит `executorId → nextExecutorId`; юнит-регресс stall→cloud+гейт зелёный, живой аудит прогонов `e46a9601`/`247c9400` подтверждает вызов cloud-исполнителя (завершение cloud-ступени живым зондом в загруженной среде не наблюдалось — частичная приёмка, см. WAVE-3c-integration-report.md) — выведена из очереди | Остаточная находка WAVE-3b: эскалация аудитируется, но mission-путь падает в PL-102 | Stall-миссия на 9B реально завершается cloud-ступенью и гейтом (регресс + живой зонд); возврат patch/doc-миссий на 9B | WAVE-3b-report §1, ROADMAP §3.7 |
| 6 | ST-135.3 — routing proof (доказательство маршрутизации по пересобранной capability_map) | **Выполнена в WAVE-3d pt1** (коммит `133caf8`): routing lift артефакт `reports/wave3d-routing-lift.json` (weekly W47–W50 со знаменателями, A/B replay on/off по классовому хэшу bandit, escalation 0/459 честно не измеряется) — выведена из очереди | ST-135.1/135.2 (WAVE-3b): классы из tool-policy/profile, replay из ledger | Живой proof: маршруты patch/doc/triage соответствуют профилям и карте на реальных прогонах | Решение мейнтейнера WAVE-3c (далее 3d) |
| 7 | ST-122.2 — Evidence-дашборд (gate-pass rate по типам задач, воспроизводимая методика на Pages) | **Выполнена в WAVE-3e** (коммит `c413de8`, проверено #1: `test-docs` 321/321, evidence-артефакты) — решение п.0 о выносе в 0.1.2 superseded закрытием; выведена из очереди | — | — | ROADMAP §3.5 |
| 8 | ST-136.2 / ST-136.3 | На старт WAVE-3c отдельных строк не было (только ST-136.1, закрыт в WAVE-3a; решение п.0 — не держать). **Выполнены в WAVE-3e** (ST-136.2 — `3e40ddc` сортировка/пагинация дашборда; ST-136.3 — `10f0f8f` `.github` шаблоны/labels/pin/SITE-OPS; проверено #1 тестами) — решение п.0 superseded; выведены из очереди | — | — | ROADMAP §3.7 (WAVE-3a ST-136.1) |
| 9 | ST-69.7 — свой домен/GSC/Yandex/IndexNow (ручные действия мейнтейнера) | **Код-подготовка выполнена в WAVE-3e** (коммит `c413de8`, проверено #1 проверками `test-docs`): env-рычаги GSC/IndexNow + валидаторы + SITE-OPS runbook. Остаток — ручные действия мейнтейнера (DNS/консоли/отправка), триггер ручной; из активной очереди 0.1.1 выведена как кодовая задача | Действия владельца домена/консолей | — | ROADMAP §3.5 |
| 10 | Ручной хвост: листинги (`docs/LISTINGS.md` — подача в каталоги) | **Owner=maintainer** (WAVE-3d pt0, 2026-12-11); не кодовая строка 0.1.1 | Ручная подача мейнтейнером | Листинги поданы (запись мейнтейнера вне репо) | WAVE-2g, VISION-SCOPE §7 |
| 11 | Ручной хвост: посты (`docs/POSTS.md` — публикация) | **Owner=maintainer** (WAVE-3d pt0); не кодовая строка 0.1.1 | Ручная публикация мейнтейнером | Посты опубликованы (запись мейнтейнера вне репо) | WAVE-2g, VISION-SCOPE §7 |
| 12 | Ручной хвост: фактический pin обсуждения (`.github/DISCUSSIONS_PIN.md`) | **Owner=maintainer** (WAVE-3d pt0); файл-подсказка подготовлена кодом WAVE-3e (ST-136.3), сам pin — ручное действие | Ручной pin в GitHub Discussions мейнтейнером | Обсуждение закреплено | ST-136.3 (`10f0f8f`) |
| 13 | Ручной хвост: DNS/GSC/IndexNow отправка (`.github/SITE-OPS.md`) | **Owner=maintainer** (WAVE-3d pt0); код-подготовка — строка 9 (WAVE-3e), здесь только ручной остаток | Действия владельца домена/консолей мейнтейнером | DNS/GSC/IndexNow выполнены вручную | ST-69.7 (`c413de8`) |
| 14 | ST-140.1 — детерминизм windows26 hardening-сюиты (P2) | Открыта WAVE-3d pt0 (2026-12-11); волна — **WAVE-3d pt3**. Симптом: ST-63.6 negative-зонд на windows-latest/Node 26 уходит в 60-секундный таймаут реального агента мимо fake (`test-execution-hardening.mjs`); история ST-107.4/ST-107.5. Код+регресс pt3 (`b7e4f95`) выполнены; формальное закрытие — после зелёного полного CI финального tip. **CI-исход tip `ff01213`: ST-63.6-часть доказана (pin+counter OK в упавшем логе main run 48719766622), сюита целиком недетерминирована (dev run 48718265811 success / main failure на Success-блоке) — остаток ведёт строка 15 (ST-140.2)** | Замер частоты/длительности до фикса на windows/Node 26 | Корень + регресс в сюите; зелёный результат без повторов-до-зелёного как метода приёмки | ROADMAP §3.7 ST-140.1 |
| 15 | ST-140.2 — детерминизм windows26 hardening-сюиты, остаток (Success/QA-PORT-5 блок, P2) | Открыта WAVE-3d по CI-доказательству (main run 48719766622 failure при dev success того же sha `ff01213`); follow-up отдельной волной; приёмка — repeat-proof 3× windows/Node26 на одном коммите + полный CI dev/main того же tip, rerun/дозапуск запрещены (решение WAVE-3d2 pt0). **Закрыта WAVE-3d2** (`63b8a56`): repeat-proof — 3 dispatch success attempt 1 (runs 48728274649/48729683840/48731071653, job windows/Node 26 success в каждом) + полный CI main run 48732512308 success — выведена из очереди | ST-140.1 (pt3, `b7e4f95`): pin+counter по ST-63.6-зондам доказаны в CI | Паритет 60-секундных бюджетов остальных зондов сюиты + counter-proof по блокам; полный CI с первой попытки, без повторов | ROADMAP §3.7 ST-140.2 |

Всё вне таблицы — не в 0.1.1. P2/P3 строки §3.5 триггером волны не снимаются. WAVE-3b:
строка 2 выполнена и выведена; строка 4 добавлена решением мейнтейнера (WAVE-3b п.5).
WAVE-3c п.0: строки 5–6 добавлены решениями мейнтейнера (P1 F1-R в scope 3c; ST-135.3 —
в 3d), строки 7–9 явно вынесены из 0.1.1 (0.1.2/ручной триггер) — очередь полна, молча
не держится ни одна строка. Интеграционный коммит WAVE-3c follow-up (2026-12-10): закрытия WAVE-3e (агент #2)
проверены #1 по тестам/артефактам и сведены сюда — строки 3, 4, 5, 7, 8 закрыты,
строка 9 закрыта как кодовая задача (ручной остаток мейнтейнера); открыты только
строки 1 и 6 (обе — WAVE-3d). Детали и run ID — WAVE-3c-integration-report.md;
решения WAVE-3c п.0 по строкам 7–9 superseded закрытиями 3e.
WAVE-3d pt0 (2026-12-11): добавлена строка 14 (ST-140.1, P2-детерминизм
windows26 hardening) — кодовая; строки 10–13 — ручной хвост owner=maintainer,
в кодовую очередь 0.1.1 не входят. Открытая кодовая очередь после pt0: строки
1, 6, 14 (все — WAVE-3d); приёмка строки 1 расширена решением pt0 (end-to-end
stall→cloud).
WAVE-3d (2026-12-11): строка 6 закрыта pt1 (`133caf8`); строка 14 кодом закрыта
pt3 (`b7e4f95`), формальное закрытие — после зелёного CI финального tip; строка 1:
код pt2 (`02ab17b`) выполнен (cloud-smoke через secrets-store, gated CI job),
живая приёмка отложена решением мейнтейнера («пока без живой миссии») до
финансируемого ключа owner=maintainer — строка открыта. Открытая кодовая очередь
после WAVE-3d: строка 1 (живая часть) [+ строка 14 до CI-подтверждения].
CI-финал WAVE-3d (tip `ff01213`): dev run 48718265811 success attempt 1;
main run 48719766622 failure attempt 1 (windows/Node 26 hardening,
Success-блок 60 с; ST-63.6/ST-140.1 чеки в логе OK) — строка 14 закрыта
только по ST-63.6-части, остаток — строка 15 (ST-140.2, открыта); строка 1
по-прежнему открыта (живая часть). Открытая кодовая очередь: строки 1 и 15. WAVE-3d2 pt0 (2026-12-11): строка 1
дополнена переизмерением lift после живой миссии; приёмка строки 15 —
repeat-proof (см. строку 15). Финал WAVE-3d2 (2026-12-11): строка 15 закрыта
(`63b8a56`, repeat-proof CI — см. WAVE-3d2-report.md); открытая кодовая очередь
0.1.1 — только строка 1 (живая часть, ключ owner=maintainer).

## 9. Probe-контракты: adapter #2 и OpenCode Automations (WAVE-3a)

Метод (ST-133.1/ST-134.1): probe-команды исполняет локаль 9B (build-класс, shell
разрешён, гейт = артефакт JSON существует и парсится); интерпретация, таблицы контрактов
и выбор — main-агент; решение фиксируется записью здесь и в ROADMAP §3.7.

- **Adapter #2 (ST-133.1):** кандидаты Codex CLI / Goose / Gemini CLI. Контрактные поля:
  бинарь и shim-разрешение на Windows, версия, headless JSON-режим, способ доставки
  промпта, схема stdout и парсинг usage/cost, session resume, exit-коды и timeout (124),
  permission mode, требуемые credentials. Контракты с датами и версиями и решение о выборе —
  в `WAVE-3a-report.md` §2 (таблица обновляется по итогам probe).
- **OpenCode Automations (ST-134.1):** probe plugin API того же метода. Дизайн-записка
  overlay (shadow/enforce, владелец pause, dedup, удаление) пишется main-агентом в
  `WAVE-3a-report.md` §3 и имеет статус «на утверждение мейнтейнера»; реализация до
  утверждения не начинается.

## 10. Процесс dogfooding и гигиена релиза (WAVE-3a)

Полная редакция правил — ROADMAP §4 пп. 12–20; здесь фиксируется обязательный минимум:

- **Инстанс:** опубликованный `agent-steward@0.1.0` (пин по версии) как драйвер волны;
  локальный `dist/` — только workload, и это помечается в отчёте.
- **Workload:** ветка `dev` в одноразовом git worktree (`worktree: true`); окружение
  worktree готовится до гейта (junction/`npm ci`, PL-109).
- **Регистрация:** миссиями/pipeline steward, не ручными правками в обход.
- **Роутинг:** по профилям классов задач; основная локальная модель — 9B
  (`ollama/mimo-v2.6:9b`); при провале гейта — лестница эскалации с записью ступени.
- **Сериализация:** `maxConcurrent=1` на время волны.
- **Гейт волны:** doc-gate (`npm test` / `npm run test:parallel`, 134 сюита) зелёный до коммита волны; `test:daygate` удалён в SCOPE-3.
- **Классификация находок:** баг / слабость / улучшение × P0–P3, в секции
  «Продукт-находки» отчёта волны; находки о самом steward не скрываются.
- **Доказательная петля:** миссия → гейт → артефакт/отчёт → проверка main-агентом →
  регенерация weekly/per-model → коммит в `dev`.
- **Стоп-правило:** красный CI/doc-gate/smoke — стоп; блокировка steward работой над
  самим собой — P1-находка и продолжение main-агентом по лестнице эскалации.
- **Гигиена релиза волны:** без новых тегов и без `npm publish`; CHANGELOG/ROADMAP
  синхронны в том же коммите, что и волна; `npm test` EXIT 0 до push.
- **Push-handoff (WAVE-3g):** CI per-SHA без cancel; push `dev` → зелёный CI на SHA →
  fast-forward `main` → зелёный CI `main` на том же SHA; отменённые прогоны — не
  доказательство, rerun запрещён (полная редакция — ROADMAP §4 п. 21).

## 11. Пивот 22.12.2026 — verified subagent delegation

Решение владельца 22.12.2026: agent-steward уходит от конкуренции за расписание,
дашборд, уведомления и аналитику и становится **ядром верифицированного делегирования
сабагентам** с Hybrid Gate Router в качестве механизма выбора исполнителя/модели.
Тактическая очередь — [ROADMAP.md](./ROADMAP.md) §1.5 и §3.7; позиционирование и
горизонты — [ROADMAP-STRATEGY.md](./ROADMAP-STRATEGY.md); концепция — [docs/CONCEPT.md](./docs/CONCEPT.md)
§13.6.

### 11.1 Продуктовая формула и цикл

**Формула:** главный агент делегирует ограниченную задачу → оркестратор выбирает
исполнителя и модель (local/cloud/CLI-харнесс/generic HTTP) → изолированная попытка →
объективный Quality Gate → при stable fail эскалация с артефактом (diff + gate-лог +
падающие тесты; fix-not-redo, а не пере-решение с нуля) → повторный gate → вердикт и
полная стоимость в леджер → карта способностей учится на исходе.

1. **Делегирование:** ограниченная задача с явным критерием приёмки (bounded task +
   acceptance gate), а не «сделай что-нибудь».
2. **Маршрут:** L1-правила и L2 capability-карта выбирают исполнителя/модель; Router v2
   остаётся в shadow до win на различных задачах (HYB-1.6).
3. **Попытка:** изоляция worktree/guard/write-scope, durable-запись, lease, идемпотентность;
   внешние эффекты — через intents до вердикта.
4. **Приёмка:** `pass | fail | flake | infra_fail`; модель не выносит вердикт и не
   подавляет gate; gate-integrity защищает определение gate и файлы проверок.
5. **Эскалация по артефакту:** следующая ступень получает diff, gate-лог и падающие тесты
   и **правит артефакт**; тот же gate перепроверяет результат.
6. **Учёт и обучение:** вердикт, маршрут, токены, цена gate, retry и double-pay
   записываются в леджер; карта способностей обновляется по исходам.

**Единица ценности** — верифицированное делегирование (bounded task × executor/model ×
verdict × full cost), а не расписание, не панель и не «умный чат».

### 11.2 Оставить (ядро)

- **Оркестрация и исполнение:** mission/task-модель, ad-hoc run как основной вход,
  pipeline-as-code + DAG (`pipeline-spec.ts`, `pipeline-map.ts`, `pipeline-apply.ts`,
  `pipeline-io.ts`, `dependsOn`, `nextTaskOnSuccess`/`nextTaskOnError`), матрицы
  (`matrix.ts`), минимальные workspace-механизмы (`workspaces.ts`), изоляция (`worktree.ts`,
  `worktree-run.ts`, `guard.ts`, `write-scope-masks.ts`), durable-слой (run journal,
  leases, идемпотентность, DLQ, recovery), `dry-run.ts`.
- **Сабагенты и исполнители:** `src/invokers/` (`agent-invoker.ts`, `generic-http-invoker.ts`,
  `tool-policy.ts`, `usage-parser.ts`); адаптеры OpenCode (тонкий), Claude Code, Codex,
  generic HTTP (DeepSeek/GigaChat/OpenAI-совместимые), локальные Ollama/LM Studio;
  контракт делегирования (`delegation-contract.ts`, `delegation-gate.ts`,
  `delegation-report.ts`), роли `crew.ts` (worker→reviewer), базовый `agents.ts`
  (`agents-advanced.ts` заморожен).
- **Приёмка и эскалация:** `gate-spec.ts`, `gate-integrity.ts` (снапшоты, маски,
  suspicious-pass, карантин), вердикты pass/fail/flake/infra_fail; `escalation.ts`,
  `escalation-context.ts`, `hybrid-bundle.ts`, `degradation-ladder.ts`; минимальные
  `context-cache.ts` и `prompt-budget.ts`.
- **Роутинг и экономика:** `src/core/router/` (`capability-math.ts`, `dispatch.ts`,
  `escalation.ts`, `planner.ts` — только декомпозиция, `rules.ts`); `hybrid-router-v2.ts`
  (shadow only), `hybrid-policy.ts`, `hybrid-presets.ts`, `hybrid-failover.ts`,
  `hybrid-providers.ts`, `hybrid-usage.ts`, `routing-config.ts`, `routing-spend.ts`,
  `routing-tools.ts`, `model-profile.ts`; `budget.ts`, `cloud-spend-cap.ts`,
  `provider-budgets.ts`, `savings.ts`, `savings-ledger.ts`.
- **Local Lab без триажа:** `local-model-probe.ts`, `local-model-setup.ts`,
  `local-vram.ts`, `local-model-recommend.ts`, `local-models-status.ts`,
  `local-models-economics.ts`, `local-ctx.ts`, `doctor.ts` (routing-часть).
- **Доказательство:** `hybrid-bench.ts`, `hybrid-weekly.ts`, `weekly-compounding.ts`,
  `eval-shadow-win.ts`, `eval-suite.ts`; отчёты с датой, знаменателем и методикой.
- **Данные и платформа:** SQLite-таблицы tasks/runs/run_steps/journal/leases/gate_outcomes/
  capability_map/usage/budgets; hash-chain `gate_outcomes`; аддитивные идемпотентные
  миграции (`SCHEMA_VERSION=22`); `secrets.ts` в минимальном объёме; `permissions.ts`/
  tool-policy в урезанном виде; аудит только gate/ledger/delegation.
- **Интерфейсы и документация:** `core-entry.ts` (`./core`), `mcp.ts` (основной
  универсальный вход), тонкий `cli.ts`, тонкий OpenCode-адаптер (`index.ts`, `runtime.ts`);
  `docs/CONCEPT.md`, `docs/ROUTER.md`, `docs/ARCHITECTURE.md` в урезанном виде, quickstart,
  demo-транскрипт; целевые языки документации — EN + RU; 3-OS CI (Windows — ров) и
  chaos/nightly для durable-слоя.

### 11.3 Заморозить

Не развивать, не включать в default-профиль и сборку по умолчанию; изменение статуса —
только отдельным решением владельца, записанным в ROADMAP/CHANGELOG:

- **Router v2 enforce и flywheel/LoRA:** `dataset-export.ts`, `lora-capability.ts`,
  `ab-local.ts`, `agents-advanced.ts`, `calibration-apply.ts`. HYB-1.6 остаётся
  измерительной строкой, HYB-4.2 — условной и заблокированной до доказанного Pareto
  (HYB-0.2) и shadow-win на различных задачах.
- **Runner-расширения:** `runner-docker.ts`, `runner-ssh.ts`.
- **Адаптеры:** `cursor-cli`, `acp`, `dsh-headless`, `dsh.ts`.
- **Cross-run memory:** `cross-run-memory.ts`, `cross-run-memory-store.ts`,
  `memory-browser.ts`.
- **Replay/inspector:** `run-replay.ts`, `run-inspector.ts` — только опциональный CLI-lite,
  не продуктовая поверхность.

### 11.4 Вывести из продукта (SCOPE-2…SCOPE-4)

Сначала скрыть за legacy-флагом/профилем без удаления (SCOPE-2), затем механически удалить
код, тесты, документацию и счётчики doc-gate (SCOPE-3/4); БД-миграции остаются
аддитивными.

- **Scheduler и триггеры:** `src/core/scheduler/*` (ad-hoc run переносится в mission/runner),
  `native-scheduler.ts`, `cron-to-schtasks.ts`, `schedule-v2.ts`, `schedule-gate.ts`,
  `one-shot.ts`, `task-next-run.ts`, `task-pause.ts`, `catch-up.ts`, `file-watcher.ts`,
  `git-trigger.ts`, `github-loop.ts`, `github-sink.ts`, `automations-overlay.ts`,
  `host-automation-interop.ts`, `event-correlation.ts`, `dead-man-watchdog.ts`.
- **UI, RPC, i18n, сайт:** `server.ts`, `rpc.ts`, `serve.ts`, `dashboard-i18n*.ts`,
  `i18n.ts`, `locales/*.json`, `mission-board.ts`, `run-panel-api.ts`; `site/`,
  `scripts/build-site.mjs`, `docs/LISTINGS.md`, `docs/POSTS.md`, Pages/SEO-скрипты и тесты
  `test-dashboard*`, `test-i18n*`, `test-locale*`, `test-rpc*`.
- **Уведомления, одобрения, триаж, побочные продукты:** `notifications.ts`,
  `native-notify.ts`, `telegram.ts`, `telegram-digest.ts`, `triage*.ts`, `local-ai.ts`,
  `approval-api.ts`, `feedback.ts`, `templates.ts`, `task-transfer.ts`, `integrations.ts`,
  `profiles.ts`, `recipes.ts`, `verified-chat.ts`, `scaffold.ts`; `settings.ts` сжимается
  до core-конфига; `analytics-snapshot.ts`, `prometheus.ts`, `otel.ts`, `daygate.ts`,
  `scripts/daygate.mjs` удалены в SCOPE-3, `analytics.ts` и `self-analysis.ts` сохранены
  как лёгкий CLI-отчёт и зависимости замороженного Router v2 flywheel/LoRA.
- **Инструменты агента (37 → 13–15):**
  - **Оставить:** `run_task_now` (семантика «запустить миссию/делегирование»),
    `get_history`/`get_task_logs` (свести в `get_run`/`list_runs`), `dry_run`,
    `pipeline_validate`, `pipeline_apply`, `matrix_control`, `manage_workspaces`,
    `manage_routing`, `manage_local_ai` (probe/setup/status), `manage_secrets`, `get_usage`
    (заменяет `get_metrics` и `get_analytics`), опционально `list_executors`.
  - **Удалить:** `schedule_task`, `schedule_advanced`, `update_task`, `update_advanced`,
    `delete_task`, `pause_task`, `resume_task`, `emit_event`, `send_notification`,
    `list_approvals`, `decide_approval`, `manage_templates`, `transfer_tasks`, `report_bug`,
    `get_dashboard_info`, `manage_profiles`, `manage_settings`, `get_audit_log`,
    `backup_db`, `restore_db`, `cleanup_history`, `self_analysis`. `get_metrics`/`get_analytics`
    заменяются `get_usage`.
  - Переименования и удаления инструментов сопровождаются таблицей миграции в
    CHANGELOG/README; старые имена не обещаются как вечные алиасы.

### 11.5 Этапы и гейты

| Этап | Приоритет | Содержание | Критерий приёмки |
|---|---|---|---|
| **SCOPE-1** | — | Решение записано в документацию (этот коммит): ROADMAP-STRATEGY, VISION-SCOPE §11, ROADMAP §1.5/§3.7, CONCEPT §13.6, READMEs | doc-gate зелёный; код не изменён |
| **SCOPE-2** | P1 | Скрыть периферию за legacy-флагом/отдельным entry; core-only tool profile; default-путь ядра через MCP/CLI/`./core` | default-профиль работает без scheduler/UI/notification-обвязки; тесты доказывают; ничего не удалено |
| **SCOPE-3** | P1 | Механически удалить периферию из §11.4 (код, тесты, доки, счётчики doc-gate); снять zh/tr с обязательного locale-гейта (AGENTS/CI/тесты — отдельным изменением); целевые доки EN+RU | `npm test` зелёный после чистки; DB-миграции аддитивны; в пакете нет мёртвых exports/скриптов |
| **SCOPE-4** | P1 | Сократить инструменты 37 → 13–15 по §11.4; обновить MCP-схемы, CLI, README/TOOLS/FEATURES/COMPATIBILITY и doc-gate-счётчики; миграционная таблица имён | счётчики в доках совпадают с кодом; MCP — основной вход; старые вызовы дают понятную ошибку/указание миграции |
| **SCOPE-5** | P1 | Доказательная петля: расширенный корпус HYB-0.1/0.2, HYB-1.6 на различных задачах, семантические гейты ST-119, усиление контракта делегирования (артефакт провала → fix-not-redo), первый verified delegation <10 мин по MCP/CLI + demo-транскрипт | датированные артефакты с знаменателями; quickstart воспроизводим; retention/full cost и KPI §11.6 измерены |

**Совместимость:** удаление периферии не требует разрушительных миграций БД — таблицы
прошлых запусков остаются читаемыми; `SCHEMA_VERSION=22` не поднимается без отдельной
задачи. До выполнения SCOPE-2/3 релиз 0.1.5 и его поверхность остаются как есть; freeze
касается нового развития, а не немедленного сноса.

### 11.6 KPI пивота (все цифры — с датой, знаменателем и источником)

- **Pareto:** удержание gate-pass ≥95% от always-cloud при экономии полной стоимости ≥30%
  на расширенном корпусе HYB-0.1/0.2; если кривая не сходится — сужение до классов или
  пауза (kill-гейт HYB-0.2).
- **Доля прогонов с gate + routing-трассой:** ≥90% корпуса и новых делегирований, цель
  ≥95%.
- **Доля пустых «успехов» сабагента** (gate-pass без содержательного изменения/проверки):
  база — 1/2 принятых always-local в HYB-0.4 (пустой патч, 2026-12-22); цель — 0 на
  семантическом корпусе ST-119.
- **Time-to-first-verified-delegation (MCP/CLI):** <10 мин по quickstart; медиана <5 мин
  в онбординге (база не измерена, 2026-12-22).
- **Активные харнессы/провайдеры в корпусе:** база — 7 CLI-харнессов, generic HTTP нет
  (2026-12-12); цель — ≥1 generic-http путь (DeepSeek или GigaChat) с probe в корпусе,
  затем матрица HYB-3.7.
- **Покрытие usage для честной цены:** ≥90% новых гибридных запусков (база 54/462 на
  2026-12-11).

### 11.7 Языки и совместимость

- **Документация:** целевые языки после пивота — EN (основной) + RU. ZH/TR-переводы
  замораживаются (не развиваются) и снимаются с обязательного паритета вместе с SCOPE-3,
  когда будут обновлены AGENTS/CI/тесты; до этого действующие проверки четырёх локалей
  остаются зелёными, а READMEs несут пометку о пивоте.
- **Код и данные:** Windows остаётся первоклассной целью 3-OS CI и рвом продукта;
  durable-слой сохраняет chaos/nightly; миграции БД — только аддитивные и идемпотентные.
- **Что не делаем даже после пивота:** SaaS/аккаунты/телеметрию, свой редактор/UI,
  каталог моделей, визуальный билдер, платные тарифы, онлайн-обучение, open-ended
  AGI-swarm (CONCEPT §8).
