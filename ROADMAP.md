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

### Деталь 3.29 — Критерий месяца

#### Задача ST-53 — Версия и секреты

- [ ] ST-53.3 ⬜ — Прямые `saveTask()` минуют маскировку ST-53.2: `src/index.ts:3220/3410`, `src/core/matrix.ts`, `src/core/session.ts`, `src/db/tasks-repo.ts:172` пишут `definition_json` дословно — P2. Action: перенести `redactTaskDefinitionSecrets()` в `src/db/tasks-repo.ts:saveTask()` как единственную границу хранения и прогнать регрессию storage/export.
- [ ] ST-53.4 ⬜ — `redactSecretsInText()`: общий шаблон `AUTH`/`TOKEN` маскирует префикс `Bearer` в `Authorization: Bearer ${secret:NAME}` в путях логов и артефактов (`src/core/audit.ts:86`, `src/core/run-artifact.ts:171/230`, `src/db/run-context.ts:151/173`) — P2. Action: применять `{ genericPatterns: false }` для строк со ссылками и зафиксировать регрессией в `test-secrets.mjs`.
- [ ] ST-53.5 ⬜ — B-2.1 рекомендует недоступную модель `anthropic/claude-3-5-sonnet` при `schedule_task`/`update_task` без `model` (`src/index.ts`, каталог автоподбора) — P2. Action: брать кандидатов только из реально доступных провайдеров (`opencode models` / `availableModelsForValidation`, как в ST-65.25) или явно помечать рекомендацию как «не установлено в этой сессии». Найдено в ходе проверки работоспособности самого плагина.

### Деталь 3.31 — Риски и синхронизация стратегии

#### Задача ST-56 — Удержание курса

- [ ] ST-56.1 ⬜ — Устранить противоречие в ROADMAP-STRATEGY.md §3 о «пользовательской настройке runner» (факт: EX-1.1 даёт декларативный выбор).
- [ ] ST-56.2 ⬜ — Снизить bus factor=1: найти мейнтейнеров и зафиксировать узкие места.
- [ ] ST-56.3 ⬜ — Удержать контракт 34 инструментов / 63 RPC при изменении OpenCode V2, MCP или dsh API.

### Деталь 3.38 — Находки живой проверки плагина (ST-42 / установка одной командой)

#### Задача ST-65 — Улучшения планировщика по факту живых зондов

- [ ] ST-65.41 ⬜ — [найдено живой проверкой установки одной командой, P2] локальная `ollama/qwen3-light:latest` на read-only зонде вернула приветствие «I'm ready to help…» вместо подсчёта файлов и формата `FINDING:`, но запуск `1002` (82 с, 281 токен) записан как `success` с PL-81, потому что у задачи не было `qualityGate`/`answerExpect`; клиент по `success:true` считает, что работа выполнена. Действие: при отсутствии объективного гейта распознавать явные meta-ответы/пустой результат и записывать `partial` с причиной, а в `dry_run` предупреждать, что для локальной слабой модели нужен `answerExpect` или content gate; закрыть регрессией в `test-agent-tools.mjs`.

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
