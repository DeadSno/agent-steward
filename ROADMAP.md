# 🗺️ Roadmap — agent-steward

> North Star: [docs/CONCEPT.md](./docs/CONCEPT.md) — верифицируемая локально-первая оркестрация агент-задач.
> Это не «планировщик». Планировщик/уведомления/аналитика — триггеры и обвязка, не ядро (§8 CONCEPT).
>
> Модель работы — канбан. Каждая задача разложена слоями:
> **Деталь** (подсистема/файлы) → **Задача** (что чиним/делаем) → **Подзадача** (атомарный шаг).
> В работу берётся ровно одна подзадача: подзадача → отчёт → следующая подзадача.
>
> **В активном канбане только открытые задачи.** Закрытые уходят в [CHANGELOG.md](./CHANGELOG.md),
> где по каждому ID видно, что сделано и чем проверено; архивных разделов в роадмапе нет.
>
> **Нумерация.** Нумерация сохранена для преемственности ссылок; следующий раздел — 4.

Текущая версия: **agent-steward 0.0.11** (релиз 26.11.2026, тег `v0.0.11`, ветка `main`; исправлен регистр `mcpName` для официального MCP Registry).
Legacy: `opencode-windows-scheduler@1.5.10`.

- Стратегия и позиционирование — [ROADMAP-STRATEGY.md](./ROADMAP-STRATEGY.md).
- Что уже сделано — [CHANGELOG.md](./CHANGELOG.md).
- Устройство и возможности — [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md), [docs/FEATURES.md](./docs/FEATURES.md).

Обозначения: ⬜ не начато · 🔄 в работе · ⏸️ внешнее действие.

## Что делаем дальше

Курс не изменился: локально-первый framework-супервизор, который сначала перестаёт быть OpenCode-специфичным, а затем становится MCP-нативным ([ROADMAP-STRATEGY.md](./ROADMAP-STRATEGY.md), CONCEPT §4/§8).

**Главное на сегодня:** все стратегические ставки подтверждены кодом и зелёными тестами. Открытых задач по P‑1…P‑5 и S‑1…S‑6 нет; релизный чеклист (§5) закрыт 26.11.2026 тегом `v0.0.9`, выпуск `v0.0.11` исправляет регистр `mcpName` для публикации в MCP Registry. Незакрытые позиции стратегического роадмапа перенесены в раздел «Открытые задачи» ниже и разложены по Деталь → Задача → Подзадача.

### Что означают ID

**Проект** — `agent-steward`: локально-первый framework-супервизор для агент-задач. Планировщик, уведомления и аналитика — лишь триггеры и обвязка, не ядро (CONCEPT §8). Работа идёт по модели **Деталь** (подсистема/файлы) → **Задача** (что чиним/делаем) → **Подзадача** (атомарный шаг); в работу берётся ровно одна подзадача.

- **P-1** — изоляция ядра: `agent-steward/core`, `createToolSpecs`/`createRuntime` отделены от OpenCode, контракт 34 specs. ✅ Реализовано по коду: `src/core-entry.ts`, `src/tool-specs.ts`, `src/runtime.ts`, `test-tool-specs.mjs` 52/52, `test-watch-paths.mjs`.
- **P-2** — MCP-адаптер: `agent-steward mcp`, subpath `./core` и `./mcp`. ✅ Реализовано по коду: `src/mcp.ts`, `package.json`, `test-mcp-adapter.mjs` 10/10.
- **P-3** — универсальный harness: `AgentInvoker` + поле `harness`, runner local/docker/ssh через `invoke`. ✅ Реализовано по коду: `src/invokers/agent-invoker.ts`, `src/core-entry.ts`, `src/index.ts`, `test-invokers.mjs` 15/15.
- **P-4** — нативный dsh-плагин (`src/dsh.ts`, ctx.tools/jobs). ✅ Реализовано по коду: `src/dsh.ts`, `test-dsh-adapter.mjs` 7/7.
- **P-5** — `agent-steward serve`, standalone dashboard. ✅ Реализовано по коду: `src/serve.ts`, `src/cli.ts`, `test-dashboard.mjs`.
- **S-1** — открытый spec pipeline: `parsePipelineYaml`, CLI `pipeline describe`, docs/OPEN-SPEC.md. ✅ Реализовано по коду: `src/core/pipeline-open-spec.ts`, `test-open-spec.mjs`.
- **S-2** — capability-роутинг + flywheel: `agent-steward/router`, docs/ROUTER.md. ✅ Реализовано по коду: `src/router.ts`, `src/core/router/capability-math.ts`, `test-router.mjs` 29/29.
- **S-3** — reliability scorecard: objective gate outcomes, first-pass rate, token savings. ✅ Реализовано по коду: `src/core/reliability-scorecard.ts`, `test-scorecard.mjs` 43/43.
- **S-4** — библиотека gate-passed рецептов. ✅ Реализовано по коду: `src/core/recipes.ts`, `test-recipes.mjs` 44/44.
- **S-5** — верифицированный чат: ответ только при объективном gate/цитате/рецепте. ✅ Реализовано по коду: `src/core/verified-chat.ts`, `test-verified-chat.mjs` 43/43.
- **S-6** — scaffolding из gate-passed рецептов, CLI `agent-steward scaffold`. ✅ Реализовано по коду: `src/core/scaffold.ts`, `test-scaffold.mjs` 40/40.

### Что означают префиксы ID

Имена ID в роадмапе, стратегии и CHANGELOG состоят из префикса серии и номера; серии не пересекаются:

- **PL-** — платформа/плагин: плоскости планировщика, MCP, GUI и исполнения (`PL-98`, `PL-125`).
- **DS-** — детали архитектуры и их подпункты (`DS-3.3`, `DS-4` в `docs/ARCHITECTURE.md`).
- **QA-** — находки аудита качества; суффикс указывает источник (`QA-FULL-*`, `QA-PORT-*`, `QA-D316-*`, `QA-CI-*`).
- **DEEP-** — подзадачи глубокого аудита (`DEEP-1.1` … `DEEP-4.5`).
- **X-** — давние сквозные задачи/риски вне очередного спринта (`X-4`, `X-5`).
- **EV-** — eval/доказательная база по CONCEPT §11–§13 (`EV-1`, `EV-2.3`).
- **EX-** — этап 2, абстракция исполнителя и роли (`EX-1.1` … `EX-1.3`).
- **SC-** — стоимость верификации и write-scope guard (CONCEPT §12, `SC-1.1`/`SC-1.2`).
- **LP-** — обучение/LoRA: датасет, shadow/canary и откат (CONCEPT §12, `LP-1.3`).
- **AD-** — адаптивность хоста и внешний контракт (CONCEPT §13.3, `AD-1.1`/`AD-1.2`).
- **V009-** — находки и задачи подготовки релиза 0.0.9 (`V009-PLUGIN-1`).

**Входы аудита** — все находки QA-FULL‑01…06 и QA‑CI‑261/B12/NODE26 закрыты; статусы сверены с кодом и тестами, а не с CHANGELOG.

## Открытые задачи

Все позиции ниже перенесены из [ROADMAP-STRATEGY.md](./ROADMAP-STRATEGY.md): этап 3 (0.2.x, спринты 40–47; 40/41/42/43/45/46/47 закрыты, 44 открыт), «чего ещё нет в релизе», критерий месяца, метрики роста и риск-митигации. Закрытые позиции (P‑1…P‑5, S‑1…S‑6, QA, DEEP, V009, релизный чеклист) здесь не повторяются — они в CHANGELOG.md. В работу берётся ровно одна подзадача.

### Деталь 4.2 — Сайт документации как SEO-актив

#### Задача ST-69 — Генератор сайта и SEO-разметка

- [ ] ST-69.1 ⬜ — `docs/FEATURES.md:1105` прямо фиксирует: «no dedicated site generator yet», Pages не включён (`has_pages: false`), workflow и sitemap/robots/llms.txt отсутствуют. Action: выбрать генератор (MkDocs Material / Docusaurus / Node-скрипт) и добавить `npm run docs:build`, не меняя ядро и SCHEMA_VERSION.
- [ ] ST-69.2 ⬜ — У ~39 markdown-документов нет уникальных `<title>`, `<meta description>`, canonical и og:image. Action: шаблон генератора + тест-гейт в `test-docs.mjs` на уникальность title/canonical.
- [ ] ST-69.3 ⬜ — EN — основной источник; ru/zh-пары есть не для всех файлов. Action: отдельные URL `/en/…`, `/ru/…`, `hreflang`, языковая карта в `test-docs.mjs`, без дублей контента.
- [ ] ST-69.4 ⬜ — Нет `sitemap.xml`, `robots.txt`, `llms.txt`. Action: добавить генерацию в `scripts/` и проверку битых ссылок в CI.
- [ ] ST-69.5 ⬜ — Нет структурированных данных для поисковиков и ИИ-ассистентов. Action: JSON-LD `SoftwareApplication`/`SoftwareSourceCode` на главной и странице one-command install (`README.md:86–110`), проверить валидатором разметки.
- [ ] ST-69.6 ⏸️ — Включить GitHub Pages и задеплоить сайт. Action: Settings → Pages → Deploy from a branch, проверить `https://deadsno.github.io/agent-steward/`.
- [ ] ST-69.7 ⏸️ — Свой домен, GSC, Яндекс.Вебмастер, IndexNow, ручная переиндексация. Action: только после ST-69.6; canonical указывает на свой домен.

### Деталь 4.3 — Внешние каталоги и открытые PR

#### Задача ST-70 — Довести до мерджа два открытых PR

- [ ] ST-70.1 ⬜ — PR `awesome-opencode/awesome-opencode#1063` и `anomalyco/opencode#65334` открыты, но содержат v0.0.9; `review_comments: 0`, все 3 комментария в #1063 — от автора. Action: обновить тела до v0.0.11 и единой MCP-first формулировки из `docs/ANNOUNCEMENTS.md:5`.
- [ ] ST-70.2 ⏸️ — Вежливый пинг мейнтейнерам по одному комментарию с конкретным вопросом о формате записи. Action: указать mergeable clean и отсутствие review-замечаний, без спама.

#### Задача ST-71 — Каталоги с учётом реальных блокеров

- [ ] ST-71.1 ⬜ — `docs/ANNOUNCEMENTS.md:32–37` устарел: PulseMCP приостановил приём заявок (страница `/submit`), Smithery `/new` отдаёт 404, mcp.so недоступен. Action: переписать статусы на ⛔/⏸️ и указать Official Registry как канонический источник.
- [ ] ST-71.2 ⏸️ — Подтвердить заявку в Glama (`glama.json` уже добавлен). Action: вход в аккаунт DeadSno и подтверждение записи.
- [ ] ST-71.3 ⏸️ — После Glama подать PR в `punkpeye/awesome-mcp-servers` с бейджем/обратной ссылкой. Action: сверить критерии каталога, один PR.
- [ ] ST-71.4 ⏸️ — Обновить версию в OpenDock/opencode.im (сейчас v0.0.8) по шаблону `docs/ANNOUNCEMENTS.md:50–52`. Action: v0.0.11 + MCP-first описание.

### Деталь 4.4 — Контент и long-tail страницы

#### Задача ST-72 — Анонсы

- [ ] ST-72.1 ⬜ — Готовые драфты Show HN/Reddit/DEV/Lobsters/Product Hunt/Habr/Telegram уже лежат в `docs/ANNOUNCEMENTS.md`, но помечены 🟡. Action: обновить версию до v0.0.11 и добавить 3618 npm downloads за ноябрь 2026 с указанием источника (`api.npmjs.org/downloads/point/last-month/agent-steward`).
- [ ] ST-72.2 ⬜ — Демо-гифки нет, есть только `docs/dashboard.png` (`README.md:43`). Action: записать короткий цикл install → cron → dashboard → DAG и положить ассет в `docs/`.
- [ ] ST-72.3 ⏸️ — Опубликовать посты: Show HN, r/LocalLLaMA, r/ChatGPTCoding, dev.to, Хабр, Telegram. Action: одна публикация с гифкой, ссылками на npm и `DeadSno/agent-steward`.

#### Задача ST-73 — Сравнения под long-tail запросы

- [ ] ST-73.1 ⬜ — `README.md:423–424` содержит только короткий FAQ про `experimental.schedules`. Action: отдельная страница с таблицей OpenCode open / native OS scheduler / DAG / matrix / gates / history.
- [ ] ST-73.2 ⬜ — `docs/MIGRATION.md` покрывает cron/systemd/launchd/Task Scheduler, но нет отдельной SEO-страницы. Action: переиспользовать материал, добавить canonical и внутренние ссылки.
- [ ] ST-73.3 ⬜ — Нет сравнения с Dagu. Action: честная страница «agent-steward vs Dagu» с методикой рядом (§4.9), без преувеличений.

### Деталь 4.5 — Сигналы живого проекта

#### Задача ST-74 — Оживить Discussions

- [ ] ST-74.1 ⬜ — Discussions включены 26.11.2026, есть #12 и #13, но 0 комментариев и 0 реакций. Action: добавить конкретные вопросы и pin-пост с one-command install.
- [ ] ST-74.2 ⬜ — В `README.md:15–20` нет CTA «Watch → Discussions → Issues». Action: добавить явный призыв в «Community and discovery».

#### Задача ST-75 — Good first issues

- [ ] ST-75.1 ⬜ — Открытых issues 0. Action: создать 3–5 good first issue с воспроизведением и criteria готовности (обновление каталогов, демо-гифка, comparison page, i18n-пара, llms.txt-тест).
- [ ] ST-75.2 ⬜ — Нет лейблов `good first issue`/`help wanted` и шаблона issue. Action: завести лейблы и шаблон, проверить, что issue действительно открыты.

### Деталь 4.6 — Честность и измерение результата

#### Задача ST-76 — Устранить дрейф фактов

- [ ] ST-76.1 ⬜ — `docs/ANNOUNCEMENTS.md:7` утверждает «~204 репозитория», GitHub API даёт 73 (на 01.12.2026). Action: заменить число и добавить дату/источник рядом с оценкой (§4.9).
- [ ] ST-76.2 ⬜ — В PR и каталогах встречаются v0.0.6/v0.0.8/v0.0.9. Action: grep по `docs/`, телам PR и внешним страницам, сверить с v0.0.11.
- [ ] ST-76.3 ⬜ — Нет базовых метрик до работ. Action: зафиксировать в отчёте: 5 stars, 0 watchers, 0 issues, 3618 downloads/мес, 2 пустых discussion, 0 merged внешних PR.

#### Задача ST-77 — Периодический контроль

- [ ] ST-77.1 ⏸️ — Через 30 дней повторить замер и сравнить с базой. Action: `gh api`, `api.npmjs.org/downloads`, websearch `site:github.com/DeadSno/agent-steward`; вывести, какие задачи дали прирост, а какие нет.

### Деталь 4.7 — Находки живой проверки плагина (01.12.2026)

#### Задача ST-79 — Находки живой проверки ST-67 (01.12.2026)

- [ ] ST-79.2 ⬜ — Ошибка обёртки до ответа модели не финализирует запуск сразу: в live-прогоне `ST67-1-WORK2` (run 1014, `runner:{kind:"docker",optOut:true}`) лог зафиксировал `*Error formatting a string*` в 12:27:47, но `get_history` показывал `status:"running"` ещё ~205 с и затем записал `error` «PL-138: осиротевший запуск (агент/обёртка не отвечают, лог не обновлялся 205 с при лимите 180 с)» с `tokens:0`. Пользователь видит «running» вместо честной ошибки и ждёт почти 4.5 минуты. Действие: при ошибке подготовки/обёртки Write завершать run в `error` с текстом ошибки сразу, а не дожидаться watchdog-а; добавить регрессию в `test-execution-hardening.mjs`. P2.

#### Задача ST-80 — Находки живой проверки ST-78 (01.12.2026)

- [ ] ST-80.1 ⬜ — Единственный разрешённый `general`-субагент на локальной модели `ollama/qwen3-light:latest` (лёгкая research-задача по gating `dry_run`) завершился `state:"error"` с «Response still truncated after two output token limit continuations»: слабая локальная модель не укладывает даже короткий отчёт в выходной бюджет и не даёт `FINDING:`/`VERDICT:`, research пришлось делать вручную. Это продолжение ST-65.46 (пустой `completed`) и ST-65.44 (русский structured output нужен Qwen3-4B). Действие: в контракте делегирования требовать структурированный отчёт в файле и/или более сильную модель для research, а при обрыве по токенам фиксировать `partial` с причиной, а не `error`/молчание. P2.
- [ ] ST-80.2 ⬜ — Три проверки в живых прогонах падают только под параллельной нагрузкой и проходят поодиночке: `test-execution-hardening.mjs` «стриминг: первая строка видна до завершения задачи» (жёсткий дедлайн 4 с; тот же FAIL воспроизведён на чистом HEAD без правок ST-78), там же «таймаут: задача убита раньше 30 с» с `elapsedMs=69850`, а в `npm run test:parallel` — `test-notifications-summary.mjs` («summary #1: в сообщении строки модели») и `test-secrets.mjs`; обе одиночные сюиты дают exit 0. Причина во временны́х порогах тестов, а не в продукте. Действие: заменить фиксированные wall-clock окна на ожидание маркеров/увеличенные и явно документированные лимиты, чтобы `npm run test:parallel` был детерминированным. P2.
- [ ] ST-80.3 ⬜ — `run_task_now` на задаче с `triggerType:"once"` и будущим `delaySeconds` (или cron с будущим nextRun) возвращает `{success:true, runIdDeferred:true}` и пишет только «Task prepared», но `runsTotal` остаётся 0 и `get_history` пуст; запуск не происходит и вызывающий не узнаёт, что его нет. Воспроизведено на `ST78-PROBE-OS-FIX` (once, delaySeconds 3600): после 60 с history=0, logs только «Task prepared». При этом cron-задача с будущим nextRun (`ST78-PROBE-OS-CRON`) запустилась штатно и дошла до модели без «Error formatting a string» — то есть ST-78.1 починен, но одноразовая отложенная задача не запускается по требованию. Действие: `run_task_now` должен либо немедленно запустить `once`-задачу независимо от запланированного времени, либо явно вернуть `{deferred:true, reason, nextRun}`; добавить регрессию в `test-run-now.mjs`. P2.

#### Задача ST-81 — Находки живой проверки ST-68 (01.12.2026)

- [ ] ST-81.1 ⬜ — Разрешённый один `explore`-субагент (модель по умолчанию) на лёгкой read-only проверке состояния ветки `dev` вернул нерелевантный текст (рассуждение о `/home/user/docs/report.txt`) вместо запрошенных четырёх строк `FINDING 1..4`; ни один из четырёх фактов проверен не был, выводы пришлось делать вручную. Это третий вариант отказа делегирования: не пустой `completed` (ST-65.46) и не обрыв по токенам (ST-80.1), а внешне валидный, но off-topic ответ, который текущий контракт `ST-65.17` не различает. Действие: требовать от субагента структурированный отчёт в файле с фиксированными ключами и проверять его наличие/релевантность в главном агенте до принятия результата; усилить напоминание в `src/skill.ts` и обеих копиях `skills/scheduled-job-best-practices/SKILL.md`. P3.

#### Задача ST-82 — Находки живой проверки ST-79 (01.12.2026)

- [ ] ST-82.1 ⬜ — ОС-привязанная делегированная задача `ST79-LIGHT-OS` на локальной модели `ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M` (`model`, `timeoutSeconds:300`, `allowedTools:["read","grep","glob","write"]`, `answerExpect` с фиксированными ключами, `filesCreate`) запущена через `run_task_now` (run 1018), но зависла на стадии «Ожидание ответа модели»: `get_history` многократно показывает `status:"running"`, `durationMs:0`, `error:null`, а `get_task_logs` — только три строки старта без обновлений. Ни таймаут задачи, ни PL-138 за время наблюдения сработали, structured output и файл отчёта не появились. Это четвёртый вариант отказа делегирования: не пустой `completed` (ST-65.46), не обрыв по токенам (ST-80.1), не off-topic (ST-81.1), а бесконечное ожидание модели без честного `partial`/`error`. Действие: enforce per-run таймаут ожидания ответа модели (в т.ч. для локальных Ollama-моделей), писать `partial` с причиной и обновлять лог, чтобы watchdog видел прогресс; добавить регрессию. P2.

---

# 4. Правила работы (канбан)

1. **Одна подзадача за раз.** Взял → сделал → отчёт → следующая подзадача.
2. **Слой не пропускается.** Деталь → задача → подзадача; подзадача закрывается только с тестом и документацией.
3. **Закрытое уходит из ROADMAP.** Выполненная задача/подзадача удаляется отсюда и попадает в CHANGELOG — в роадмапе остаются только открытые строки.
4. **Нет спринтов.** Статусы ⬜ → 🔄 → ✅ независимо от релизов.
5. **Версия — следствие релиза, а не обещание.** `npm version` в момент релиза.
6. **Приоритет — по боли пользователя.** P1 = без этого нельзя рекомендовать плагин.
7. **Fail-open по умолчанию.** Необязательная подсистема при отказе деградирует, а не блокирует.
8. **Сверка с CONCEPT.md.** Четыре столпа (§4), без противоречий §8.
9. **Честность в маркетинге.** Оценки — с методикой рядом.

---

# 5. Release-чеклист

- ✅ `package.json` version == tag `v0.0.9`; CI verify зелёный (run `45772109749`).
- ✅ CHANGELOG обновлён (V009-1…V009-6 и RELEASE-0.0.9); шапка ROADMAP и SECURITY.md supported versions в порядке.
- ✅ `test-docs` (инструменты/RPC/schema/сюиты/локали) зелёный — 224/224.
- ✅ Тег `v0.0.9` запушен в `origin`, GitHub release создан release workflow `45773919511`.
- ✅ Пока жив legacy: диапазон шима `>=0.0.2 <0.1.0` актуален, deprecation не снят.
- ✅ Критические баги аудита закрыты (V009-4…V009-6); открытых known issues нет.
- ✅ npm-релиз `v0.0.10` опубликован workflow (run `45784589913`, shasum `2021e825f0cf0dd1058e86bcb18aade367710cf9`), GitHub release создан; версии согласованы.
- ✅ Релиз `v0.0.11` опубликован workflow (run `45787404530`): `mcpName` и `server.json:name` исправлены на `io.github.DeadSno/agent-steward` (OIDC-пространство имён регистрочувствительно).
- ✅ official MCP Registry: запись `io.github.DeadSno/agent-steward` v0.0.11 активна (job `publish-mcp` `139799474235`, publishedAt 09:05:18Z); проверка: `https://registry.modelcontextprotocol.io/v0.1/servers?search=agent-steward` (X-7).
