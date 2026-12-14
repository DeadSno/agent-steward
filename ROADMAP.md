# 🗺️ Roadmap — agent-steward

> North Star: [docs/CONCEPT.md](./docs/CONCEPT.md) — верифицируемая локально-первая оркестрация агент-задач.
> Планировщик, уведомления и аналитика — триггеры и обвязка, не ядро (§8 CONCEPT).
>
> **Пересобрано 12.12.2026 под ставку Hybrid Gate Router (решение владельца, 12.12.2026), сверено с кодом.** Здесь только **открытые** задачи. Всё закрытое ушло в
> [CHANGELOG.md](./CHANGELOG.md) — архивных разделов, списков «уже сделано» и статусов реализации
> в роадмапе нет; выполненное фиксируется только в CHANGELOG.
>
> Модель работы — канбан: **Деталь** (подсистема) → **Задача** → **Подзадача**.
> В работу берётся ровно одна подзадача: подзадача → отчёт → следующая.
> **Порядок выполнения задаёт плоская очередь §1 по фазам HYB-0 → HYB-5** (реестр — §3.2),
> а не порядок ID. Закрытые блоки R1/R2/R4 удалены (задачи — в CHANGELOG); R6 открыт пустым, R5 содержит открытые находки ревью (CR-N); оба блока в очередь §1 не входят.
> Публикации и витрина вынесены в §3.5 «Отложено до стабилизации» и в очередь не попадают.
> **Freeze-правило:** до закрытия HYB-0.2 новые scheduler/UI-поверхности вне HYB не берутся (§4 п. 22).
> **Сверка предложений с кодом 12.12.2026:** вердикты по доменам 1–9 и принятое как отложенное — §3.6 (триггер — повторный Pareto-снимок HYB-0.2 с пройденным kill-гейтом); продуктовые находки проверки плагином — QA-HYB-9/QA-HYB-10 (закрыты 12.12.2026 и перенесены в CHANGELOG).

Версия пакета на dev: **agent-steward 0.1.3** (подготовка релиза 13.12.2026; тег `v0.1.3` ещё не создан. Опубликованная версия 0.1.2 — релиз 12.12.2026: тег `v0.1.2`, публикация через `release.yml`, npm `latest` = 0.1.2).
Legacy: `opencode-windows-scheduler@1.5.10`.

- Стратегия и позиционирование — [ROADMAP-STRATEGY.md](./ROADMAP-STRATEGY.md).
- Устройство и возможности — [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md), [docs/FEATURES.md](./docs/FEATURES.md).

Обозначения: **P0** — блокер, без него нельзя рекомендовать плагин · **P1** — ядро ценности ·
**P2** — важно, но можно сделать следующей волной · **P3** — хвост/ручные действия.
Статусы: ⬜ не начато · 🔄 в работе · ⏸️ внешнее действие (только человек).

---

## 1. Таблица последовательности работы

Очередь **плоская**: порядок задают фазы гибрида HYB-0 → HYB-5 (§3.2), а не порядок ID
в реестре. Внутри фазы порядок — по зависимостям (колонка «Зависит от»); P1 закрывается
до P2 своей фазы. Каждый ID из реестра §3.2 встречается в таблице ровно один раз.
В работу берётся одна строка: подзадача → отчёт → CHANGELOG → следующая.

Строки из **§3.5 «Отложено до стабилизации» в очередь не входят**: это внешние публикации, витрина
и ручные действия владельца; они не должны опережать HYB-0.2 — сначала измеримый Pareto, потом витрина.

| № | Блок | ID | Статус | Приоритет | Задача | Зависит от |
|---|------|-----|--------|-----------|--------|------------|
| 1 | HYB·Ф4 | HYB-4.1 | ⬜ | **P3** | Flywheel: canary 5% спорных классов, датасет с feature-snapshot происхождения | HYB-1.3, HYB-3.2 |
| 2 | HYB·Ф4 | HYB-4.2 | ⬜ | **P3** | LoRA-промоушн только после доказанного Pareto (shadow → canary → rollback) | HYB-4.1 |

Итого в очереди **2 строки** — все HYB; закрытые R1/R2/R4 удалены, R6 открыт пустым, в R5 — открыты TI-10, TI-11 (тех-аудит 2026-12-14); код-ревью CR-1…CR-17 и тех-аудит TI-1…TI-9, TI-12 закрыты полностью (находки QA-HYB-2…QA-HYB-8 закрыты и перенесены в CHANGELOG; QA-HYB-1 закрыта 12.12.2026), §3.5 — ручной хвост владельца.

Действующий инвариант ST-88.1: `src/index.ts` — менее 9000 строк (гейт в
`test/integration/test-tool-specs.mjs`, порог не ослаблять). Это не задача очереди,
а постоянный ограничитель правок точки входа: новую доменную логику выносить в модули.

### 1.3 Матрица блокирующих зависимостей

| Задача | Зависит от | Причина |
|--------|------------|---------|
| HYB-0.2 | HYB-0.1 | Нет воспроизводимого бенчмарка — нет kill-решения по гибриду |
| HYB-1.2 | HYB-1.1 | Предиктору Router v2 нужны feature-snapshot исходы всех попыток |
| HYB-2.2 | HYB-2.1 | Fix-not-redo невозможен без escalation bundle |
| HYB-1.3 | HYB-1.2, HYB-3.1 | Enforce только после shadow-выигрыша и пользовательской политики |
| HYB-4.1 | HYB-1.3, HYB-3.2 | Canary и Pareto-отчётность — почва flywheel |
| HYB-4.2 | HYB-4.1 + гейт HYB-0.2 | LoRA-промоушн запрещён до доказанного Pareto |
| HYB-5.1 | HYB-0.2 | Витрина публикует измеренные цифры, а не обещания |
| HYB-0.3 | HYB-0.1 | Без нормализованного usage/cost полная стоимость в бенчмарке врёт по-разному для разных харнессов |
| HYB-3.5 | HYB-0.3 | Универсальный реестр провайдеров опирается на единый формат usage/cost и capability-probe |
| HYB-2.4 | HYB-2.1, HYB-3.5 | Bundle обязан собираться для любого исполнителя; generic-http рука появляется в HYB-3.5 |
| HYB-3.6 | HYB-3.5 | Failover-цепочки и cooldown строятся по реестру провайдеров HYB-3.5 |
| HYB-5.2 | HYB-3.5, HYB-5.1 | RU/универсальные рецепты требуют живого generic-http пути и витрины HYB-5.1 |
| ST-117.4 (§3.5) | ST-69.7 | Живое демо требует домена/переиндексации (демо-тур GIF снят в ST-72.2) |

Зависимости строк, отложенных в §3.5, здесь не перечислены: они не в очереди и не блокируют работу
по HYB-0/HYB-1.

---

## 2. Что означают ID

**Проект** — `agent-steward`: локально-первый framework-супервизор для агент-задач. Планировщик, уведомления и аналитика — лишь триггеры и обвязка, не ядро (CONCEPT §8). Работа идёт по модели **Деталь** → **Задача** → **Подзадача**; в работу берётся ровно одна подзадача.

- **ST-** — сквозные задачи и находки живой проверки (основная серия роадмапа); только они попадают в открытый реестр §3.
- **P-1** — изоляция ядра: `agent-steward/core`, `createToolSpecs`/`createRuntime` отделены от OpenCode, контракт 34 specs.
- **P-2** — MCP-адаптер: `agent-steward mcp`, subpath `./core` и `./mcp`.
- **P-3** — универсальный harness: `AgentInvoker` + поле `harness`, runner local/docker/ssh через `invoke`.
- **P-4** — нативный dsh-плагин (`src/dsh.ts`, ctx.tools/jobs).
- **P-5** — `agent-steward serve`, standalone dashboard.
- **S-1** — открытый spec pipeline: `parsePipelineYaml`, CLI `pipeline describe`, `docs/OPEN-SPEC.md`.
- **S-2** — capability-роутинг + flywheel: `agent-steward/router`, `docs/ROUTER.md`.
- **S-3** — reliability scorecard: objective gate outcomes, first-pass rate, token savings.
- **S-4** — библиотека gate-passed рецептов.
- **S-5** — верифицированный чат: ответ только при объективном gate/цитате/рецепте.
- **S-6** — scaffolding из gate-passed рецептов, CLI `agent-steward scaffold`.
- **HYB-** — гибридный gate-роутер (ставка 12.12.2026): HYB-0 измерение и Pareto/kill-гейт → HYB-1 Router v2 по признакам (shadow → canary) → HYB-2 escalation bundle (fix-not-redo) → HYB-3 политика качества/стоимости, Pareto-отчёт и Local Lab → HYB-5 публичная витрина → HYB-4 flywheel/LoRA только после доказанного Pareto. Реестр — §3.2; стратегия и отвергнутые варианты — [ROADMAP-STRATEGY.md](./ROADMAP-STRATEGY.md).

### Префиксы ID

Имена ID в роадмапе, стратегии и CHANGELOG состоят из префикса серии и номера; серии не пересекаются. Закрытые позиции этих серий перенесены в CHANGELOG и в бэклог не возвращаются.

- **PL-** — платформа/плагин: плоскости планировщика, MCP, GUI и исполнения (`PL-98`, `PL-125`).
- **DS-** — детали архитектуры и их подпункты (`DS-3.3`, `DS-4` в `docs/ARCHITECTURE.md`).
- **QA-** — находки аудита качества; суффикс указывает источник (`QA-FULL-*`, `QA-PORT-*`, `QA-D316-*`, `QA-CI-*`).
- **DEEP-** — подзадачи глубокого аудита (`DEEP-1.1` … `DEEP-4.5`).
- **X-** — давние сквозные задачи/риски (`X-4`, `X-5`).
- **EV-** — eval/доказательная база по CONCEPT §11–§13 (`EV-1`, `EV-2.3`).
- **EX-** — этап 2, абстракция исполнителя и роли (`EX-1.1` … `EX-1.3`).
- **SC-** — стоимость верификации и write-scope guard (CONCEPT §12, `SC-1.1`/`SC-1.2`).
- **LP-** — обучение/LoRA: датасет, shadow/canary и откат (CONCEPT §12, `LP-1.3`).
- **AD-** — адаптивность хоста и внешний контракт (CONCEPT §13.3, `AD-1.1`/`AD-1.2`).
- **V009-** — находки и задачи подготовки релиза 0.0.9 (`V009-PLUGIN-1`).
- **HYB-** — Hybrid Gate Router: измерительный контракт, роутинг по признакам исхода, эскалация по артефакту, политика удержания качества и полной стоимости, Local Lab, гейтированный flywheel (`HYB-0.1` … `HYB-5.1`).

**Входы аудита** — см. CHANGELOG (QA-FULL-01…06, QA-CI-261/B12/NODE26).

---

## 3. Открытые задачи (реестр)

### 3.1 Исполнение, диагностика и контракт инструментов

#### R5 — Инфраструктура, тесты, диагностика [P2–P3]

- [ ] TI-10 **P2** — оверхед облачного харнеса на тривиальных классах: гипотеза — лимит шагов/тулов для triage/summary/read-only или прямая HTTP-нога срежут tokensIn ≥80% при том же gate-pass: снапшот 2026-12-13 always-cloud принятые задачи — tokensIn 1,9–2,24 млн при tokensOut 17–23 тыс. (99% вход, переотправка контекста по шагам), 199–289 с; та же работа через сессию плагина — 2 526 токенов (HYB02 ru-patch-i18n success). Действие: baseline — снапшот выше; эксперимент — одно-минимумные облачные пробы (ru-triage-classify) в трёх вариантах: текущий харнес / лимит шагов-тулов / generic HTTP, метрики tokensIn/Out, длительность, gate; критерий — ≥80% среза tokensIn при gate-pass, иначе оверхед кумулятивного учёта фиксируется как неустранимый и закрывается капом TI-9.
- [ ] TI-11 **P2** — локальный контекст для build/read-only: гипотеза — маршрутизация классов с промптом выше бюджета qwen3-light на 4B/mimo (или autoRaise) превратит два ctx_overflow-провала в принятые при токенах на порядок ниже облачной эскалации: снапшот 2026-12-13 always-local — en-build-glob 49 751 токенов/300 с timeout, en-readonly-search 42 142/300 с, суммарно 91 893 (56% токенов локальной руки) и 0 принято; профили — qwen3-light safePrompt 512, 4B 12000, mimo 4096. Действие: baseline — снапшот выше; эксперимент — те же 2 задачи always-local на mimo-v2.6:9b (и/или 4B) при свободной локальной модели, метрики accepted/токены/длительность; критерий — обе приняты при токенах ≤1/10 облачной эскалации и без timeout, иначе правило маршрутизации не заводится. Дополнение тех-аудита 2026-12-14: qwen3-light структурно недостижим через scheduled-preflight (резерв 11 512 > maxCtx 4096 > живой num_ctx 2048; dry_run ST86-1-* ST-129.2), но bench-рука идёт мимо префлайта и прошла 6/8 — расхождение путей учесть в эксперименте; физическая проба 2026-12-14 (TA261214-L1-4B-TRIAGE, Qwen3-4B Q4_K_M, triage+write): 37 с, артефакт не создан, гейт partial, tokens=0.
- [ ] CR-18 **P1** — loop-guard одинаковых tool-call не срабатывает на opencode-пути, локальная модель сжигает полный timeout и 365 тыс. токенов на петле: физическая проба CRREV2-L1-17B (run1297, Qwen3-1.7B Q8_0, 2026-12-14) — 28 одинаковых `Grep "TODO|FIXME" in src` (0 matches), timeout 602 048 мс, exit 124, tokens 365 224, отчёт `%TEMP%\opencode\crrev2-l1-report.txt` не создан, `abortedOnIdenticalToolCallLoop` не сработал; причина по коду: `identicalToolCallAbortLimit` — opt-in (`src/invokers/agent-invoker.ts:92,291-294`, undefined/0 = выключено), ни один вызывающий в `src/` его не передаёт (grep — только определение и чтение), а фильтр чанков (`agent-invoker.ts:304`) пропускает только сигнатуры `⚙` / `tools.<name>(`, тогда как standalone-вывод opencode.exe даёт маркеры `✱ Grep` / `→ Read` — детектор их не видит даже при включённом лимите — P1. Действие: завести дефолтный лимит повторов для локальных/opencode-запусков (или прокинуть из scheduler), расширить сигнатуры детектора на `✱`/`→`/имена инструментов standalone-вывода, добавить loop-fixture тест; попутно рассмотреть дефолтный `tokenBudget` для локальных моделей.
- [ ] CR-19 **P1** — документация и комментарий врут про `CODE_MODE_BRIDGE_NOTE`: комментарий `src/index.ts:4714-4719` утверждает, что пометка «добавляется централизованно к каждому описанию», а `docs/FEATURES.md:962`, `FEATURES.ru.md:712`, `FEATURES.zh.md:540`, `FEATURES.tr.md:603` — что описания инструментов её содержат; фактически grep по `src/` даёт только определение (`index.ts:4721-4722`), кодового использования нет (для контраста `PLUGIN_HELP_NOTE` реально дописывается — `index.ts:4756,4998`), централизованная запись убрана в QA-D316-25 (`CHANGELOG.md:939`, ради бюджетов B-3.1, экспорт сохранён), гейта в `test/`, пинящего фразу, нет — P1. Действие: вариант (а) — исправить комментарий и FEATURES во всех 4 локалях: константа экспортируется и документирована, но в описания НЕ дописывается из-за бюджета B-3.1 (рекомендуется, дёшево); вариант (б) — вернуть дописывание в пределах бюджета с пересчётом хэшей `test-tool-specs.mjs`.
- [ ] CR-20 **P2** — legacy-алиасы событий не используются, но остаются публичной поверхностью без решения: `recordEvent`, `clearEvent`, `isDeferredEvent`, `recordDeferredEvent`, `clearDeferredEvent` (`src/core/event-correlation.ts:216-221`) — ноль ссылок в `src/ + test/ + scripts/` (сканер экспортов + grep; используются длинные имена — `src/index.ts:112-114,3956-4052`, `test-events-cep.mjs`), однако `src/core/execution.ts:3013` делает `export *`, а комментарий `event-correlation.ts:212` обещает совместимость «с возможными именами в тестах/доках», тогда как тестов с этими именами нет — P2. Действие: принять явное решение — либо оставить как документированную совместимость и запинить тестом, либо удалить в мажорной правке с записью в CHANGELOG; молча не удалять.
- [ ] CR-21 **P2** — `RunResult` в durable-слое объявлен и нигде не используется: интерфейс `src/db/history-repo.ts:59-72` — ноль ссылок по репозиторию (свежий grep; одноимённые `PauseRunResult`/`SqliteRunResult` используются и не затронуты), удаление в этом проходе запрещено §C скилла — P2. Действие: в будущем durable-проходе либо использовать как возвращаемый тип записи завершения запуска, либо удалить под регрессионным минимумом `test-run-*` / `test:worktree` / `test:guards` / `test:w4`.
- [ ] CR-22 **P2** — доказанно мёртвый тип `DaygateSuite`: `src/core/daygate.ts:11` — ноль ссылок в `src/ + test/ + scripts/ + .github/` (свежий grep; `DaygateSuiteResult` — другой символ, используется), в публичный `./core` (`src/core-entry.ts`) не входит — P2. Действие: удалить в этом же проходе по §6 скилла (build + lint + точечные сюиты + test-docs зелёные свежим процессом).
- [ ] CR-23 **P2** — доказанно мёртвые константы префиксов задач: `TASK_PREFIX` (`src/types.ts:26`) и `LEGACY_TASK_PREFIX` (`src/types.ts:28`) — ноль ссылок по репозиторию (свежий grep; живой путь использует `WINDOWS_TASK_PREFIX` — `src/core/scheduler/windows.ts:159`), в `core-entry`/корневых экспортах отсутствуют — P2. Действие: удалить в этом же проходе по §6 скилла (build + lint + точечные сюиты + test-docs зелёные свежим процессом).
- [ ] CR-24 **P2** — английская вставка в русской документации: `docs/FEATURES.ru.md:707` — глагол «exposes» посреди русского предложения («каталог Code Mode хоста — это отдельный мост, контролируемый хостом: он exposes только подмножество»), артефакт машинного перевода — P2. Действие: исправить на русское «открывает только подмножество» и проверить соседние локали тем же grep-паттерном по английским глаголам.

#### R6 — Локальная модель: инфраструктура, инференс, качество, эскалация [P1–P3]

> mimo v2.6 — активная рабочая модель, не подлежит изменению в этом разделе.

Отдельные задачи R6 закрыты; развитие локальной модели идёт теперь только через HYB (см. §3.2) — остальной пласт R6 не расширяется.

### 3.2 Гибридный gate-роутер HYB [P1–P3]

> Ставка 12.12.2026 (стратегия — [ROADMAP-STRATEGY.md](./ROADMAP-STRATEGY.md), North Star — CONCEPT §13.5):
> лучшее решение принимается **после** попытки — локальная попытка в worktree → объективный gate с
> таксономией вердиктов → облачная эскалация по артефакту (fix-not-redo) → обучение на каждом исходе.
> Успех измеряется Pareto против always-cloud: удержание gate-pass качества ≥95% при меньшей **полной**
> стоимости (токены + gate-вычисления + retry + double-pay эскалаций). Каждая подзадача закрывается
> тестом и записью в CHANGELOG; цифры — с методикой, датой и знаменателем (правило §4 п. 9).
> Исполнители универсальны: OpenCode — лишь один из харнессов; локаль — Ollama/LM Studio через любой
> harness, облако — CLI-харнессы (claude-code/codex/gemini/cursor), `dsh`/ACP и generic HTTP-провайдеры
> (DeepSeek, GigaChat и любой совместимый endpoint, HYB-3.5). Ни одна HYB-задача не вправе жёстко
> зависеть от одного вендора.

#### Ф0 — Измерение (сначала доказать, потом строить)

> Карточка платного повтора HYB-0.2 (подготовлена 14.12.2026; платная модель — через неделю, решение владельца): сначала preflight-проба одной облачной ноги (abort exit 3 = стоп без снапшота), затем полный датированный прогон при чистом дереве: `node scripts/hybrid-bench.mjs run --cloud-harness opencode --cloud-model <provider>/<paid-model> --timeout 300000 --out $env:TEMP\hybrid-0.2-<ДАТА>.jsonl --report-out docs/hybrid-0.2-repeat-<ДАТА>.json` (локальная рука по умолчанию ollama/qwen3-light:latest для сравнимости с 13.12). Kill-gate: saving ≥30% при retention ≥95% — только тогда freeze §3.6/HYB-4 пересматривается; снапшот 2026-12-13 гейт не прошёл (saving null при бесплатном облаке, retention 1.0 на знаменателе 3).

#### Ф1 — Router v2 (решение по признакам исхода, не по одному task_type)


#### Ф2 — Эскалация по артефакту (fix-not-redo)


#### Ф3 — Политика, Pareto-отчётность, Local Lab

#### Ф4 — Flywheel и LoRA (только после доказанного Pareto)

- [ ] HYB-4.1 **P3** — Flywheel-данные. Explore-canary 5% для спорных классов по политике HYB-3.1; dataset export (ST-121.3) дополнен feature-snapshot происхождения каждого исхода; weekly-тренд first-pass работает как гейт расширения canary. Приёмка: происхождение проверяемо (snapshot + prompt hash + gate verdict), infra/flake не попадают в success-метки.
- [ ] HYB-4.2 **P3** — LoRA-промоушн. Только при доказанном Pareto (HYB-0.2) и калиброванном Router v2: eval-набор из gate-passed датасета HYB-4.1, существующие shadow → canary 5% → rollback (ST-51), промоушн требует выигрыша именно на корпусе HYB-0.1 целевого класса. Онлайн-обучения нет (CONCEPT §9).

#### Ф5 — Доказательная витрина


### 3.5 Отложено до стабилизации (не в очереди §1)

> Публикации, демо и портфолио — **не блокировщики** рекомендации плагина. Пока не опубликован
> базовый Pareto-снимок HYB-0.2, они не берутся в работу: сначала измеренный гибрид, потом витрина.
> Статус ⏸️/**P3** здесь означает «жёстко отложено», а не «следующая волна».

**Триггер снятия:** опубликован Pareto-снимок HYB-0.2 и витрина HYB-5.1 (посты публикуют цифры,
а не обещания). Блоки R5/R6 из §1 открыты пустыми (R1/R2/R4 закрыты и удалены); релиз 0.1.0 состоялся и больше
не является блокирующим условием. До этого строки ниже не переносятся в §1 и не запускаются.

#### Внешние публикации и витрина

- [ ] ST-69.7 ⏸️ **P3** — Ручная отправка для своего домена: DNS, GSC/Яндекс.Вебмастер/IndexNow, переиндексация. Кодовая подготовка — в CHANGELOG; action — только вручную (owner=maintainer).
- [ ] ST-71.2 ⏸️ **P3** — Подтвердить заявку в Glama: вход в аккаунт, индексация, бейдж (`glama.json` в корне репозитория, шаги — `docs/LISTINGS.md`).
- [ ] ST-71.3 ⏸️ **P3** — После ST-71.2 один PR в `punkpeye/awesome-mcp-servers` (пакет PR — в `docs/LISTINGS.md`; нужен Glama backlink в README после клейма).
- [ ] ST-72.3 ⏸️ **P3** — Опубликовать посты: Show HN, r/LocalLLaMA, r/ChatGPTCoding, dev.to, Хабр, Telegram (тексты — `docs/POSTS.md`).
- [ ] ST-74.1 ⏸️ **P3** — Оживить Discussions (#12/#13 есть, 0 комментариев): конкретные вопросы и фактическая публикация pin-поста (текст — `.github/DISCUSSIONS_PIN.md`, приведён к фактам). Релизный гейт снят (тег `v0.1.2` создан и опубликован 12.12.2026, npm `latest` = 0.1.2); осталась только внешняя публикация владельцем аккаунта.
- [ ] ST-75.1 ⏸️ **P3** — Создать на GitHub 3–5 good first issue с воспроизведением и критериями готовности, применить лейблы. Черновики с `gh issue create` — `.github/GOOD_FIRST_ISSUES.md`, шаблоны и `labels.yml` — в `.github/`; ручной шаг — только публикация. Релизный гейт снят (тег `v0.1.2` создан и опубликован 12.12.2026, npm `latest` = 0.1.2); черновики валидны и приведены к фактам, осталась только внешняя публикация владельцем аккаунта; черновик 3 (CTA/GIF в локализованных README) выполнен основным агентом и заменён на переводы ADR/CONFORMANCE/EVENT-STORMING.
- [ ] ST-77.1 ⏸️ **P3** — Через 30 дней после базовой линии 2026-12-10 (ориентир ~2027-01-09) повторить замер (`gh api`, npm downloads, websearch) и сравнить с базой. Замер дополняется гибридными метриками HYB-5.1: повторный Pareto-снапшот (`scripts/hybrid-pareto-showcase.mjs` по новому HYB-0.2-снапшоту — retention vs always-cloud, полная экономия или null с причиной, first-pass по классам, доля infra/tool-invalid) при прошедшем kill-gate.
- [ ] ST-117.4 ⏸️ **P3** — Живое демо дашборда на GitHub Pages с выдержками gate outcomes; сверить `SITE_CNAME`/каноникал с ST-69.7. Зависит от ST-69.7 (демо-тур GIF закрыт в ST-72.2). Живая проверка 2026-12-11: `https://deadsno.github.io/agent-steward/` и `/en/evidence.html` отвечают 200, каноникал — github.io; остался только переход на кастомный домен в ST-69.7 (ручной DNS).

**Ручной хвост owner=maintainer (не кодовая очередь):** финансируемый живой pong adapter #1 — топ-ап DeepSeek-баланса (сейчас $0.00, 402; детали смоука — в CHANGELOG); промоут цитат листингов/постов/pin из `docs/LISTINGS.md`, `docs/POSTS.md`, `.github/DISCUSSIONS_PIN.md` после приёмки.

#### Инженерные задачи по запросу (не блокирующие)

Открытых задач нет.

### 3.6 Сверка предложений с кодом 12.12.2026 — отложено до повторного HYB-0.2

> Источник данных: список предложений «домены 1–9» (tier-routing, Thompson, reflexion, DSL, event sourcing и т.д.). Каждая задача сверена прямым чтением кода плагина (`src`, схема, тесты) 12.12.2026. **В очередь §1 ничего не добавлено:** kill-гейт HYB-0.2 не пройден (retention 33,3%, экономия null; HYB-5.1), действует freeze §4 п. 22; **триггер снятия — повторный датированный Pareto-снимок HYB-0.2 с пройденным kill-гейтом** (тот же триггер, что у §3.5). Строки ниже — не очередь, а зафиксированные решения, чтобы работа не начиналась по непроверенному списку.
>
> **Непринятые утверждения списка (в роадмап не вносятся):** «миграция schema v21» (факт: `SCHEMA_VERSION=19`, `src/db/schema.ts:340`; следующая — v20); утверждения вида «этой возможности нет ни у кого» и «только мы» по checkpoint, human-in-the-loop, auto-fix после линта/тестов и tier/cost-роутингу не приняты как класс: такие механизмы как подходы публично описаны, а разница steward — не сами тиры, а маршрутизация, обученная на объективных gate-исходах (HYB), и она уже построена.

- [ ] QW-1 ⏸️ **P3** — Тиры/explainability/bandit как расширения HYB-1/HYB-3, не новая система (пункты 1.1–1.4). Уже есть: VRAM-тиеры Local Lab, подтверждённые пробой (HYB-3.3, 8/16/24 GiB — не бенчмарк-классификация параметров); классы моделей и num_ctx (`src/core/model-profile.ts`); policy costTier economy/balanced/quality (HYB-3.1); Router v2 по признакам + калибровка Brier/ECE + drift TVD (HYB-1.2/HYB-1.4); ε-greedy explore-bandit (`decideExploreBandit`, `capability-math.ts`) и фиксированный forgetting half-life 8 прогонов. Остаточный разрыв (брать только после выигрыша shadow HYB-1.2): `routing_reason`/`decision_trace` в `run_steps.metadata_json` (сейчас полей нет — объяснимость строится на аудите эскалаций HYB-2.2) и сравнение Thompson/UCB с ε-greedy как bench на накопленных исходах (не онлайн-переключение: CONCEPT §9 — обучение батчами, не online). Таблицу `tier_performance` не заводить до данных: агрегат строится из `gate_outcomes`/`capability_map` (схема аддитивна, версия 20 — отдельной миграцией с тестом).
- [ ] QW-2 ⏸️ **P3** — Reflexion/AST-pruner как измерения, не обещания (пункты 2.1–2.2). Уже есть: escalation bundle fix-not-redo с хвостами stderr, масками и повторным тем же гейтом (HYB-2.1/HYB-2.2) — но между исполнителями, без same-model попытки; prompt-budget со сжатием промпта под профиль (не AST-сигнатуры). Брать после QW-1: сначала замер «same-model retry со stderr vs эскалация» и «context_map vs prompt-budget» на корпусе HYB-0.1 (токены, first-pass), цифры 60–80% экономии из списка — не приняты без замера.
- [ ] QW-3 ⏸️ **P3** — Checkpoint/Telegram-approval: сначала gap-check, не новые подсистемы (пункты 2.3, 3.1). Уже есть: изоляция worktree на каждый запуск; approval-гейт со статусом `awaiting_approval`, канал Telegram и `approval: telegram` в pipeline-spec (ST-120), approval облачной эскалации (ST-143.3). Разрыв проверять точечно: входящие команды бота (`/approve`/`/reject`/`/diff`/`/escalate`) и auto-reject по таймауту на Telegram-канале; git-checkpoint нужен только для запусков без worktree — если такие появятся, фиксировать отдельным решением.
- [ ] QW-4 ⏸️ **P3** — Profiling/anomaly/self-analysis по тирам — только поверх существующих, после QW-1 (пункты 4.1–4.3). Уже есть: `src/core/self-analysis.ts` (health score, anomaly error/duration/timeout/cost-spike и stalled_run, тренды, рекомендации — системно, без разреза по тирам и без фаз); Pareto weekly-отчёт с двойной оплатой эскалаций (HYB-3.2); drift-детект HYB-1.4. Остаточный разрыв: `phases_json` в `run_steps` (фаз timing сейчас нет) и per-tier аналитика — имеет смысл только когда тиеры QW-1 начнут писаться в исходы; Mahalanobis/what-if/CUSUM не строить до этих данных.
- [ ] QW-5 ⏸️ **P3** — Не брать без отдельного письменного решения владельца (пункты 5.1 DSL, 5.2 event sourcing, 7.1 prompt A/B+генетика, 7.3 semantic memory pgvector, 8.1 debugger REPL). Причины-отказы уже в коде/концепции: DAG+matrix fan-out+pipeline YAML и Saga-compensate эффектов (`gate-integrity.ts`) покрывают условность/параллельность/откат без нового DSL; immutable ledger `gate_outcomes` + run journal — тот же аудит без event-sourcing перестройки; онлайн-обучение промптов противоречит CONCEPT §9 (батчи, не online); векторная память противоречит локальному SQLite («скучные технологии», VISION-SCOPE §1; embeddings сегодня — только дедуп уведомлений, `src/notifications.ts`); debugger поверх journal добавляет поверхность до Pareto (freeze §4 п. 22).
- [ ] QW-6 ⏸️ **P3** — Мелкие хвосты после Pareto (пункты 6.1–6.2, 7.2, 7.4, 8.2–8.3, 9.1–9.2). Уже есть: permissions/egress/write-scope (`src/core/permissions.ts`), docker/ssh runner инвокеров (не gate-sandbox с лимитами — замер оверхеда обязателен), prompt-budget (без суммаризации контекста), роль planner в декомпозиции миссий, chaos kill-9 DAG и сценарий намеренно падающего qualityGate после kill-9/resume (`test:chaos`, QA-HYB-12: запуск честно failed, завершённые шаги не переигрываются, `resumedFromAttempt` не врёт null на упавшем первом шаге), prep-поверхность §3.5 (owner=maintainer). Остаётся: dev-env/chaos-mode и список «ручного хвоста» — только если снимут freeze.

#### Поотзадачная сверка списка «домены 1–9» (проверено по коду 12.12.2026)

В таблице — только подзадачи присланного списка, чьё **требуемое поведение отсутствует** в коде
(или реализовано другим механизмом и потому требует отдельного решения). В очередь §1 ничего не
переносится: действует freeze §4 п. 22, триггер — повторный HYB-0.2 Pareto с пройденным kill-гейтом;
приоритеты P1/P2 из присланной матрицы как активные не принимаются — все строки остаются ⏸️/P3.
Уже реализованные части новыми задачами не регистрируются и новые файлы под них не создаются —
они перечислены в QW-строках выше и в примечании ниже.

| ID | Вердикт | Отсутствует в коде (есть вместо этого) | Отложено к |
|---|---|---|---|
| TBR-1.1.1–1.1.3 | нет | Классификация модели по параметрам (`classifyModelTier`, `parameters_billions`, Tier0–3), парсер `models.yaml`, `docs/TIER-BASED-ROUTING.md` / `docs/MODELS-CONFIG.md` (есть VRAM-тиеры 8/16/24 GiB, `model-profile` c `num_ctx`, `costTier` economy/balanced/quality; каталог models.dev и `opencode models` разбирает `src/core/opencode-models.ts`, но без тиров) | QW-1 |
| TBR-1.1.4 | нет | `tier_performance`, колонка `tier` в `capability_map`, индексы `idx_tier_perf_lookup` / `idx_capability_tier` (схема v19, `src/db/schema.ts:340`; следующая миграция — v20, не v21) | QW-1 |
| TBR-1.2 | нет | `routing_reason` / `decision_trace` в `run_steps.metadata_json`, `generateRoutingReason` / `saveDecisionTrace`, JSONL-экспорт решений, вкладка Routing Decisions (есть `route_reason` в `gate_outcomes`, `reasons[]` в `hybrid-router-v2.ts`, аудит эскалаций) | QW-1 |
| TBR-1.3.1 | нет | Thompson Sampling (Beta α/β, `sampleBetaDistribution`) — сейчас детерминированный ε-greedy `decideExploreBandit` | QW-1 |
| TBR-1.3.2 | нет | UCB1 и контекстный LinTS | QW-1 |
| TBR-1.3.3 | нет | `selectBanditAlgorithm` и бенчмарк cumulative regret / convergence / stability (`reports/bandit-benchmark.json`) | QW-1 |
| TBR-1.4 | нет / запрещено | Онлайн-обучение: `updateBayesianEstimate`, доверительные интервалы, CUSUM/Page-Hinkley, `model_versions`, сброс статистики модели (есть half-life 8 прогонов, TVD-drift, `rebuildCapabilityMapFromLedger`; CONCEPT §9 — только батчи) | QW-1 |
| RF-1.1 | нет | 100 строк stderr, auto-fix-шаг DAG, `generateReflexionPrompt` / `executeReflexionAttempt`, same-tier «один бесплатный повтор», 4 прохода по тирам, метрика `reflexion_success_rate` (есть escalation bundle с 40 строками, fix-not-redo, лестница деградации, `postmortem()` / `retryWithPostmortem()` в `agents.ts` как self-correcting retry) | QW-2 |
| RF-1.2 | нет | AST-сигнатуры: `buildContextMap` / `renderContextMap`, git-hash-кэш `~/.cache/agent-steward/context-maps/<hash>.md`, `shouldUseContextPruner` в planner, `tokens_saved_by_pruner` (есть `prompt-budget`, in-memory `context-cache` TTL 10 мин) | QW-2 |
| RF-1.3 | нет | git-checkpoint `createCheckpoint` с префиксом `[steward-checkpoint]`, `resetToCheckpoint`, `auto_checkpoint`, `cleanupOldCheckpoints` по cron (есть SQLite `checkpointDb()` и worktree на запуск) | QW-3 |
| OB-1.1 | нет | `phases_json` в `run_steps`, `recordPhaseTiming` / `recordTokenBreakdown` / `detectBottlenecks` / `getPerformanceTrends`, стековые графики и heatmap (есть `gate_duration_ms`, `scripts/bench-local.mjs` и `scripts/hybrid-bench.mjs` с замером latency) | QW-4 |
| OB-1.2 | нет | Z-score/IQR/Mahalanobis, разрез по тирам и фазам, severity-алертинг с дедупом и runbook-ссылками, `sendAnomalyAlert` (есть системный `detectAnomalies` в `self-analysis.ts`) | QW-4 |
| OB-1.3 | нет | `simulateWhatIf` / доверительные интервалы, `applyRecommendation` с auto-apply и rollback (есть `analyzeTrends` / `generateRecommendations`) | QW-4 |
| HL-1.1 | нет | Текстовые команды Telegram `/approve` / `/reject` / `/diff` / `/escalate`, auto-reject по таймауту, `requires_approval` на задачу, история одобрений в дашборде, тир и оценка стоимости в уведомлении (есть inline-кнопки `ap:*`, `awaiting_approval`, `approval: telegram`, аудит одобрений) | QW-3 |
| WF-1.1 | нет | DSL условий `if`/`unless`, циклы `retry_until` / `for_each` / `while` / `escalate_tier_until`, `evaluateCondition` / `executeLoop` / `executeParallelBranches`, Mermaid-диаграмма, машина состояний pending→running→passed (есть DAG+matrix в `pipeline-spec.ts` и Saga-compensate в `gate-integrity.ts`) | QW-5 — только по письменному решению владельца |
| WF-1.2 | нет | `run_events`, `appendEvent` / `replayRun` / `getSnapshotAt` / `projectEvents` (есть immutable ledger `gate_outcomes` + `run-journal` + `audit_log`) | QW-5 — только по письменному решению владельца |
| SE-1.1 | нет | Docker-sandbox для quality gates: `executeInSandbox`, сетевые и файловые ограничения, `hooks.docker_sandbox` / `allowed_domains` / `writable_paths`, лимиты CPU/памяти (есть runner-инвокеры `runner-docker.ts` / `runner-ssh.ts`, egress- и write-scope в `permissions.ts`; политика fail-open) | QW-6 |
| SE-1.2 | нет | `checkFilePathPermission` с glob `*` / `**` / `?`, проверки портов и протоколов, `checkEnvPermission`, `auditPermissionCheck`, аналитика использований (есть `PERMISSION_ACTIONS`, риски R0–R3, аудит egress/write-scope, маски записи и path-safety в `test-path-safety.mjs` / `test-write-scope-masks.mjs`) | QW-6 |
| SE-1.3.1–1.3.3 | нет | Внешние бэкенды (Vault/AWS/GCP), `rotateSecrets`, TTL/grace-период, `auditSecretUsage` и детект аномалий, эфемерные secrets только в памяти (есть `secrets.json` + `secrets.key`, redaction) | QW-6 |
| SE-1.3.4 | часть | `injectSecretAtRuntime(secret_id, task_id)` и эфемерные секреты на время задачи — нет; секреты по-прежнему хранятся в `secrets.json` / `secrets.key`; **scoped-часть уже реализована**: `expandSecretRefs(value, allowedSecretNames?)` (`src/core/secrets.ts:501`) и `resolveSecretRefs(env, allowedSecretNames?)` (:527) подставляют `${secret:NAME}` только из whitelist | QW-6 |
| SE-1.3.5 | нет | `test/integration/test-secret-management.mjs` — нет (есть `test/unit/test-secrets.mjs`) | QW-6 |
| AF-1.1 | часть | `prompt_versions` (task_id/version/content/tier/author), git-like branch/tag/diff, `createPromptVersion`, `ab_test.split_ratio`, chi-squared/p-value < 0.05, `runABTest`, `selectWinner` по significance, генетическая мутация/кроссовер, LLM-оптимизация и HITL-выбор — нет; есть `tournament()` и протокол A/B-турниров с бюджетом и promotion (`agents-advanced.ts`), `ab-local.ts` (JSONL-записи, pass-rate, токены, стоимость, `hashPrompt`) | QW-5 (онлайн-обучение промптов противоречит CONCEPT §9) |
| AF-1.2 | часть | Суммаризация локальной моделью Tier 0, `truncateContext` с TF-IDF/embeddings, `context.retention_policy`, `cacheContextPart(part, ttl_seconds)`, `allocateContextBudget` и `task.context_budget_tokens`, алертинг при превышении бюджета — нет; есть `prompt-budget.ts` (приоритетное сжатие секций под `num_ctx` профиля, fail-fast `ctx_overflow`), `context-cache.ts` (TTL 10 мин, 64 записи), TF-IDF-подобная оценка только в дедупе уведомлений (`notifications.ts:854`) | QW-6 |
| AF-1.3 | часть | `searchSimilarRuns`, sqlite-vec/cosine top-K по прогонам, `summarizeRunHistory`, еженедельная консолидация, Ebbinghaus `R=e^(-t/S)`, `memory.ttl_days:30`, `injectRelevantMemories` с порогом релевантности — нет; **уже есть** `cross-run-memory.ts` + `cross-run-memory-store.ts`: TTL 14 сут (макс 90), затухание `0.5^(age/halfLife)` с half-life 7 сут, `applyMemoryDecay()`, `compileMemoryContext()` и `verifyMemoryInjectionSafety()`, инъекция в промпт через `compileFlywheelContext()` (`execution.ts:776`), `test/integration/test-cross-run-memory.mjs` и `test-cross-run-memory-store.mjs` (проверяют decay/-compile, не semantic search), `docs/CROSS-RUN-MEMORY.md` | QW-6 |
| AF-1.4 | часть | Роль `planner`, `delegateToRole`, `calculateRoleCost`, измеряемая экономия ~40% — нет; **уже есть** `assignRole()` worker→reviewer (`agents.ts:141`), handoff worker→reviewer с проверкой identity (`crew.ts`), `postmortem()` / `retryWithPostmortem()` для self-correcting retry, декомпозиция миссий в `router/planner.ts` (без роли planner в execution loop) | QW-6 |
| DX-1.1 | часть | breakpoints, `debugStep`, `generateDebugTrace` с таймингами фаз и объяснением выбора тира, `replayRun` с фиксированными сидами и diff двух запусков, REPL `startInteractiveDebugger`, изменение состояния на лету — нет; есть `--debug` / `AGENT_STEWARD_DEBUG=1` с маскировкой секретов (`src/shared/debug.ts`), отдельный бандл с source map (`npm run build:debug`), `get_history` / `get_task_logs`, `run-journal` | QW-6 (P1 из матрицы не принят: freeze) |
| DX-1.2 | часть | `profileTokens` / `profileLatency` / `optimizeCost` / `runPerformanceBenchmark`, `task.performance_budget_ms`, алерт при ухудшении >10%, per-tier статистика — нет; есть `scripts/bench-local.mjs` (latency, tok/s), `scripts/hybrid-bench.mjs` + `reports/hybrid-*.json`, `gate_duration_ms`, `self-analysis.ts` (тренды, рекомендации), what-if-таблица моделей в дашборде (не cost what-if) | QW-4 |
| DX-1.3 | часть | `npm run dev:env`, `setupDevEnvironment`, `generateFixtures` с фиксированными сидами, `enableChaosMode` с `chaos.failure_rate`, `startHotReload` с watchdog и сохранением состояния, `test-dev-env.mjs` — нет; есть `scripts/local-model-setup.mjs` (ollama pull/create), `scripts/chaos-program.mjs` + `test:chaos` (lease race), `test:watch-paths` (watch путей, не hot reload), `test-workspaces.mjs` | QW-6 |
| AU-1.1 | часть | `prepRelease()`, `submitToListing`, `generatePostDraft`, `checkDNSAndIndexing` с вызовами GSC/Яндекс и алертами, `test-automation.mjs` — нет; есть `scripts/build-site.mjs` (sitemap.xml / robots.txt / IndexNow-ключ), черновики `docs/POSTS.md`, `docs/LISTINGS.md`, `.github/GOOD_FIRST_ISSUES.md` (публикация вручную, owner=maintainer) | QW-6 |
| AU-1.2 | часть | `mockQualityGateFailure`, `verifyChaosRecovery`, метрика `chaos_recovery_rate` (цель >95%), `test-chaos-quality-gate.mjs` — нет; есть `scripts/chaos-program.mjs`, `test:chaos` (`test-chaos-dag.mjs`: kill-9/lease race), immutable ledger `gate_outcomes`, `docs/RELIABILITY.md` (методика scorecard, не chaos-результаты) | QW-6 |

**Реализовано, в роадмап не добавляется:** SE-1.3.4 в части scoped secrets — `expandSecretRefs(value,
allowedSecretNames?)` (`src/core/secrets.ts:501`) и `resolveSecretRefs(env, allowedSecretNames?)` (:527)
ограничивают подстановку `${secret:NAME}` списком разрешённых имён; runtime-инъекция вместо
хранения и эфемерные секреты — отсутствуют и внесены в таблицу. Также новыми задачами не
регистрируются уже работающие куски: Saga-компенсации, ε-greedy bandit, inline-одобрение в
Telegram, self-analysis (health/anomalies/trends), VRAM-тиеры / costTier / model-profile,
escalation bundle, prompt-budget / context-cache, worktree-изоляция, immutable ledger,
cross-run memory с TTL/затуханием и инъекцией, роли worker→reviewer с handoff и self-correcting
retry, A/B-турниры и `ab-local`, `--debug`, генерация sitemap/robots/IndexNow. Отдельных файлов,
модулей и документации под уже реализованные куски не создаём.

---

## 4. Правила работы (канбан)

1. **Одна подзадача за раз.** Взял → сделал → отчёт → следующая подзадача.
2. **Слой не пропускается.** Деталь → задача → подзадача; подзадача закрывается только с тестом и документацией.
3. **Закрытое уходит из ROADMAP.** Выполненная строка удаляется отсюда и попадает в CHANGELOG; archived-разделов нет.
4. **Очередь из §1, а не из реестра.** §1 — плоский список по фазам HYB-0 → HYB-5 (закрытые R1/R2/R4 удалены; пустые R5/R6 в очередь не входят). ID и порядок в реестре §3 очередь не задают; P1 закрывается до P2, P2 — до P3.
5. **Нет спринтов.** Статусы ⬜ → 🔄 → ✅ независимо от релизов.
6. **Приоритет — по боли пользователя.** P1 = без этого нельзя рекомендовать плагин.
7. **Fail-open по умолчанию, fail-closed для явной изоляции.** Явно выбранный `docker`/`ssh` — обязательный запрос, его отказ блокирует запуск.
8. **Сверка с CONCEPT.md.** Четыре столпа (§4), без противоречий §8.
9. **Честность в маркетинге.** Оценки — с методикой рядом; цифры — с датой и источником.
10. **Версия — следствие релиза, не обещание.** Публикация только через `git tag vX.Y.Z`.
11. **Отложенное не берётся без триггера.** Строки §3.5 ⏸️/P3 не переносятся в §1 и не запускаются до закрытия R5/R6 из §1.
12. **Догфудинг-инстанс — npm@0.1.0.** Рабочим драйвером волн является опубликованный инстанс `agent-steward@0.1.0` (пин по версии, не `latest` и не локальный `dist/` без фиксации). Волна, которая проверяет именно релизный продукт, гоняется через этот инстанс; локальный чекаут допустим только как workload и должен быть так помечен в отчёте.
13. **Workload — dev в worktree.** Работа над самой кодовой базой идёт в одноразовом git worktree (`worktree: true` при регистрации миссии); основной чекаут не является рабочей поверхностью миссии. Достаточность окружения worktree (junction `node_modules`/`dist` или `npm ci`, PL-109) проверяется до запуска гейта.
14. **Регистрация — миссиями/pipeline.** Изменение в рамках волны регистрируется как задача steward (schedule_task / pipeline), а не как ручная правка в обход планировщика. Ручной обход допустим только по стоп-правилу п. 20 и фиксируется как продукт-находка.
15. **Роутинг по профилям, 9B — основная.** Маршрут выбирается по профилю класса задачи (triage/summary/read-only/patch/build, `model-profile`); основной локальной моделью build/patch/doc/probe-классов является 9B (`ollama/mimo-v2.6:9b`). При провале гейта — эскалация по лестнице деградации (повтор → другая локальная модель → облако/main-агент), каждая ступень записывается с причиной. ST-141.1 исправлен 11.12.2026 (см. CHANGELOG): builtin-профиль 4B находится, локальный маршрут 4B разблокирован.
16. **maxConcurrent=1.** Догфудинг-волна сериализована: глобальный `maxConcurrent` равен 1 на время волны; параллельность внутри волны не используется, пока инстанс 0.1.0 сам является объектом проверки.
17. **Day-gate перед коммитом волны.** `npm run test:daygate` (`scripts/daygate.mjs`, сьюты validation/workflows/workspaces/guards, бюджет 180 с по умолчанию) и doc-gate (`node test/unit/test-docs.mjs`) зелёны до коммита; красный day-gate/doc-gate — стоп волны (п. 20).
18. **Классификация находок.** Каждая находка волны записывается в отчёте с классом (баг / слабость / улучшение) и приоритетом P0–P3 в формате §QA (`<что>: <файл и проверка> — <P0|P1|P2|P3>. Действие: <что>`); находки о самом steward не прячутся в «ограничения», а идут в секцию «Продукт-находки».
19. **Доказательная петля.** Миссия → qualityGate (doc-gate для doc/patch, JSON-артефакт для probe) → артефакт/отчётный файл → проверка main-агентом (существование, непустота, схема, релевантность) → регенерация weekly/per-model артефактов после прогонов → коммит в dev. «completed» без текстового отчёта — не результат, а partial с повторением в main-агенте (ST-101.1/ST-114.1).
20. **Стоп-правило.** Красный CI/doc-gate/smoke — СТОП волны. Если steward блокирует работу самим собой (инстанс/миссия не может выполнить задачу), это записывается как P1 продукт-находка с репродукцией, далее лестница эскалации п. 15 доводит волну до main-агента, который продолжает лично; молча обойти блокировку без записи запрещается.
21. **Push-handoff.** CI-группа per-SHA (`ci-<workflow>-<sha>`) без `cancel-in-progress`: ни один прогон не отменяется последующим push/dispatch того же или нового SHA; отменённый прогон не является доказательством ни в плюс, ни в минус. Передача волны: push в `dev` → полный CI на этом SHA терминален (зелёный) → fast-forward `main` → полный CI `main` на том же SHA. Следующий коммит волны пушится только после терминального статуса предыдущего SHA либо когда per-SHA очередь явно принята (все прогоны дойдут до финала, ни один не отменён). Rerun маскирует падение и запрещён правилом стоп-правила; доказательство падения — свежий dispatch/run с фиксацией run ID.
22. **Hybrid-first freeze.** До закрытия HYB-0.2 новые scheduler/UI-поверхности и локализованные фичи вне HYB не добавляются: сначала Pareto-доказательство гибрида на собственном корпусе (HYB-0.1/HYB-0.2), потом расширение. Исключения — security/compat-фиксы под дрейф хоста (например, HYB-3.4) и баги P0/P1; каждая такая правка фиксируется в CHANGELOG с причиной исключения.

---

### Языки документации

Основная документация на английском. Переводы: Русский (`.ru.md`), Китайский (`.zh.md`), Турецкий (`.tr.md`).
Каждый документ из раздела «Необходимая документация» должен иметь все 4 версии. Отсутствующие переводы создаются в рамках этой пересборки.
