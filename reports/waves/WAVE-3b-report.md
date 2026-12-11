# WAVE-3b — adapter #2 (Codex), F1-эскалация, целостность классов

Дата: 2026-12-10 · ветка `dev` · версия **0.1.0** · **без тегов и без `npm publish`** (HEAD остаётся на `0.1.0`).
Коммиты волны: `136a5cb` (pt0, CI dry-run в release verify), `1fac67d` (ST-138.1),
`9a86ba6` (ST-135, amended артефактами), `f30a697` (ST-133.2/3), финальная синхронизация (pt5 + этот отчёт).

## 0. Приёмка WAVE-3a (pt0)

Сверка триажа по `head_sha` (gh run view):

| Ветка | Run ID | head_sha | Вывод |
|---|---|---|---|
| dev | 48537917529 | `fb738f4…` | success |
| main | 48539891518 | `fb738f4…` | success (EXIT 0 при watch; только macOS queue annotations) |

Оба run — один и тот же коммит `fb738f4` (dev HEAD после WAVE-3a; main после ff `897c424 → fb738f4`).

Диф workflow с полным набором: `ci.yml` — матрица `build-and-test` 3×3
(windows/ubuntu/macos × Node 22.22.0/24/26) + job'ы `acceptance-gate`, `compat-v1`, `compat-v2`,
`shim-smoke`, `lockfile-drift` — полный набор присутствует. `release.yml` — job `verify`
только windows/ubuntu × Node 26.4.0 (macOS из release сознательно убран: очереди блокировали
публикацию, CI покрывает macOS) — не возвращал. Усиление сделано коммитом `136a5cb`:
в job `verify` добавлен шаг `npm pack --dry-run` (pre-publish check по tag-пути; ручной
`workflow_dispatch` dry-run job сохранён). Ручной dispatch: **run 48542902726 — SUCCESS**
(`workflow_dispatch`, headSha `136a5cb`). `test-workflows` 239/239 после правки.

Остановка по STOP не потребовалась: красный полный CI на HEAD отсутствует (см. §7), маскированных
падений не вводилось, посты с холд-утверждениями не публиковались (ST-72.3 — ручная публикация).

## 1. ST-138.1 (P1, F1): эскалация не ветуется learning-слоем

**Корень.** `escalationAllowedByLearning` (`src/core/router/capability-math.ts`) возвращал
`false` при `decision.target === "local"` (надёжная локальная модель по learned-статистике).
В `executeStepWithEscalation` (`src/core/execution.ts`) это вето применялось безусловно — даже
когда degradation-лестница уже решила `escalate-cloud` и даже при провале hard-гейта. Вето не
писалось в аудит: прогон падал общим `GATE: …` без следа решения. Именно так умирали F1-прогоны
WAVE-3a (stall на 9B, watchdog ST-128.10).

**Фикс** (`1fac67d`):
- `escalationAllowedByLearning(decision, usage, budget, override?)`: `override.force === true` →
  не ветируется. Дефолт без override не изменился (learning по-прежнему ограничивает explore
  и первый выбор маршрута в `decideLearningRoute`).
- В execution: `hardEscalation = infraTrigger (stall|ctx_overflow|toolCallInvalid) || verdict === "fail"`;
  `canEscalate` использует `(learningAllows || hardEscalation)`. Семантика `escalateAfterGate`
  (ARCH-3.2: flake/infra_fail не переключают исполнителя) не тронута.
- Новое аудиторское событие `execution.escalation.decision` пишется **всегда** перед любыми
  throw: from/to, action, gateVerdict, degradationTrigger, learningTarget/Source, learningAllows,
  hardOverride, счётчики эскалаций. Вето и override теперь видны в аудите.
- Stall-regex лестницы расширен: русский текст сторожа ST-128.10 («Ожидание ответа модели…»)
  раньше классифицировался как `gate_fail`, теперь — `stall`.
- Попутная находка в ходе регресса: лестница ретраит локального исполнителя, и **каждый**
  fail пишется в capability_map до вето-сайта — learning дрейфует `local → review` ещё до
  решения об эскалации (второй виртуальный fail ≈ 0.789 < 0.85). Поэтому истинное вето
  воспроизводится только без лестницы.

**Регрессы.** Юнит: `test-router-learning` (override force), `test-degradation-ladder`
(русский ST-128.10 → stall). Интеграция `test-execution-pipeline`: сценарий A (лестница:
stall на надёжном local → cloud достигнут, прогон passed, ступени в аудите) и **сценарий B —
истинное вето**: degradation выключена, learned-решение `local` (seed 30/30 pass),
первый hard fail → cloud выполнен, гейт оценён по cloud-результату, аудит содержит
`hardOverride === true`, `learningTarget === 'local'`, `gateVerdict === 'fail'`.
До фикса сценарий B падал вето + `GATE`-throw.

**Живой зонд (честные границы).** CLI-миссия из собранного dist (TEMP npm-инстанс 0.1.0 —
пред-фикс, поэтому зонд гонялся локальным dist; метод записан здесь явно):
`node dist/cli.js run 'Create pong.txt…' --cwd TEMP\opencode\wave3b-probe --model ollama/mimo-v2.6:9b --timeout 120 --name wave3b-f1-probe --json`
(runId `bf234c24-39cc-4b57-ac80-69502cbf8a70`). 9B stall воспроизведён (wrapper exit 1,
`pong.txt` не создан — известное поведение opencode-сессии с этой моделью при полном
системном промпте; сама модель вне opencode отвечает за ~9.5 с).
Лестница прошла `local-full → local-readonly → local-narrow → cloud` (3 попытки),
решение записано в аудит (`execution.escalation.decision`: from local, to cloud,
`learningTarget: local`, trigger `gate_fail` — текст wrapper exit-1 не матчит stall-regex).
Но **фактическое cloud-исполнение на mission-пути заблокировано PL-102**: `runMission`
регистрирует один route-insensitive `mission-wrapper` executor (`supports: executor !== null`,
`execute()` игнорирует route/model), поэтому cloud-rung не может сменить исполнителя и прогон
завершается PL-102 throw. Итог зонда: решение и аудит — PASS; исполнение на cloud на
ad-hoc/scheduled mission-пути — нет (находка F1-R, §5). Полноценное cloud-исполнение
доказано интеграционным сценарием B с двумя различными исполнителями.

## 2. ST-135.1/135.2 (P1): классы из tool-policy/профиля, capability_map из ledger

**Деривация (A).** Единственный name-derived feed — `recordRegisteredRun`
(ST-132.1: `normalizeTaskType(taskName)`). Заменён на `deriveRegisteredTaskType`
(`src/core/record-history.ts`): явный `taskType` → `metadata.allowedTools`
(`inferTaskClassFromTools`) → **compiledPolicy.allowedTools** (`inferTaskClassFromTools`:
write → patch, bash/shell → build, read-only набор → read-only) → профиль с patch-классом
при write-политике → `mission`. Имя задачи в выводе класса не участвует.
`createRegisteredRunContext` проверен: `taskType` там только из overrides/definition —
чист. Тест ST-58.1/58.2 обновлён на динамический класс моста (`bridgeOutcome.taskType`,
по compiledPolicy R2-базлайна с write → `patch`); добавлен выводной регресс:
registered-прогон с patch-lookalike именем и read-only tools записывает ledger-класс
`read-only`, не имя.

**Пересборка (B).** `capability_map` — проекция; ledger `gate_outcomes` иммутабелен
(hash-chain не трогаем). Добавлены чистый `foldCapabilityOutcomes` (семантика
`recordCapabilityOutcome`: model default `local` + overwrite последним, incremental avg,
firstPass по attempts, last10) и `rebuildCapabilityMapFromLedger()`: replay pass/fail
строк ORDER BY id ASC; для строк `executor='registered-recorder'` класс пере-выводится
из `history.allowed_tools` (join `runs.metadata_json.registeredHistoryId`), остальные —
хранимый `task_type`. **Merge-семантика:** удаляются только task_type, присутствующие
в replay-агрегатах (IN-list), строки `adapter:*` и legacy-строки без ledger-подложки
сохраняются (иначе миграция стирала pre-ledger `capability_map` — ловится существующим
legacy-тестом); настройка `gate_quarantine` не трогается (операционное состояние, не проекция).

**Миграция (C).** `SCHEMA_VERSION 16 → 17`, ступень `to:17` инлайн-fold'ом в `schema.ts`
(без новых импортов — снимки миграций иммутабельны как код). В ходе приёмки найден и
исправлен баг самой миграции: деструктурированный `db.prepare` терял `this` →
`Illegal invocation` (node:sqlite) на всех 7 AD-1.2 plan-сравнениях; корень локализован
repro-скриптом по стеку, фикс — `prepare.bind(db)`. Урок: миграционный тест должен
открывать БД старой версии (regression в `test-capability-map` гоняет rebuild на живой БД,
миграция покрыта legacy-сценарием v9→current). ARCHITECTURE.md и AGENTS.md обновлены на 17,
оба golden перегенерированы (external hash `cdc86b2423566e57`), `test-docs`/surface/external зелёные.

**«4B patch» объяснение (запись).** В копии живой БД: у
`ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M` gate_outcomes `patch:18` — все executor
`w2d-local-opencode`, `route_source='capability'`; в `capability_map` фантомная строка
`(patch, Qwen3-4B, runs_total=1, success=1)` от 2026-12-09. Механика: name-derived feed
(ST-132.1) создал patch-доказательства для модели, чей профиль (ST-129.10) поддерживает
только triage/summary; карта затем роут��ла patch-работу по этому доказательству, хотя
profile-guard patch для 4B запрещает — два источника правды разошлись. ST-135 убирает
механизм (класс — из политики/профиля; карта — replay из ledger). В перегенерированном
per-model артефакте patch-строки Qwen3-4B остаются (правило: хранимый класс w2d-строк
сохраняется — они не registered-recorder), но новых фантомных доказательств name-feed не создаёт.

**Пересчёт.** Weekly/per-model перегенерированы на копии живой БД (миграция 17 применена
на копии): weekly — saved $2.9562, verification $0.6720, **net $2.2842**, hits 120/misses 336,
источники gateOutcomes 459/withUsage 54 (цепочка снимков: 2.2882 @09:04 предпрогон →
2.2862 @12:03 WAVE-3a пост-прогон → 2.2842 WAVE-3b/ST-135). Per-model: 459 gates / 185 pass /
295616 токенов, аддитивный `taskClasses` с пере-выведенными классами. Холд с постов снят
**после** пересчёта: POSTS.md обновил цифры + датированная строка реверификации (ST-135).

## 3. ST-133.2/133.3: CodexInvoker (adapter #2)

Решение WAVE-3a (probe, `reports/probe-adapter2-*.json`): основной — Codex, резерв — Goose,
Gemini отклонён (облачный). Реализация — зеркало `ClaudeCodeInvoker`:

| Аспект | ClaudeCodeInvoker (#1) | CodexInvoker (#2) |
|---|---|---|
| Команда | `claude -p --output-format json --permission-mode bypassPermissions` | `codex exec --json --dangerously-bypass-approvals-and-sandbox` |
| Промпт | позиционный, без `--` | позиционный/`-` stdin, без `--` |
| Модель | `--model` | `--model` |
| Сессия | `--resume <id>` / `--continue` | `exec resume <id>` / `exec resume --last` |
| Usage | один JSON `{usage,total_cost_usd}` | JSONL, `turn.completed.usage` (input/output; cost нет → `null`) |
| Timeout | цепочка базы, exit 124 | та же цепочка базы (наследовано) |
| ToolPolicy | restricted parity | та же parity (5 read-only tools) |
| Workdir | `AGENT_CWD` базы | тот же |
| Windows resolve | `claude.exe` в пакете | `codex.exe` в `@openai/codex-win32-x64/vendor/…/bin/` |

Локальный режим: `--oss --local-provider ollama|lmstudio` из опций инвокера или env
`AGENT_CODEX_LOCAL_PROVIDER`. **Явная модель в oss обязательна**: живой прогон без `-m`
начал тянуть `gpt-oss:20b` (12.85 ГБ) — записано в smoke-артефакт и док-комментарий инвокера.

**Живой смоук PASS** (`reports/probe-codex-local-smoke-3b.json`): изолированная установка
(ORIGINAL npm `@openai/codex`, codex-cli 0.175.0), команда
`codex.exe exec --oss --local-provider ollama -m mimo-v2.6:9b --json`,
exit 0 за 32800 мс, события thread/turn/item, `agent_message: "pong"`,
usage `{input_tokens: 11603, output_tokens: 4}`. Контракт-тесты в `test-invokers.mjs`
(buildCommand форма, oss из опций/env, resume/last, override, win32-resolve, usage-парсер,
ToolPolicy parity) и перегенерация хэшей `test-tool-specs` (enum harness += codex).
Доки: матрица харнессов в ARCHITECTURE (AgentInvoker-секция), README Adapter #2 + локали,
GAP-строки. Goose — резерв с записанным контрактом (WAVE-3a probe), инвокера нет.

## 4. Pt5: решения мейнтейнера и пересчёт очереди

- **ST-137 promoted в scope 0.1.1** (решение мейнтейнера, WAVE-3b п.5; влияет на quickstart) —
  VISION-SCOPE §8 строка 4, ROADMAP §3.7 обновлён (убрана пометка «вне замороженного скоупа»).
- **ST-138.1 entered** (и закрыт в этой волне, `1fac67d`), ST-135.1/135.2 (`9a86ba6`),
  ST-133.2/133.3 (`f30a697`) — закрыты, записи в CHANGELOG, строки реестра убраны по правилу §4.3.
- **Пересчёт очереди 0.1.1:** открыто — ST-131.4, automations-overlay (дизайн-записка §3 WAVE-3a —
  **на утверждении мейнтейнера**, реализация не начата), ST-137. Строка 2 таблицы §8 (adapter #2)
  выполнена и выведена; заморозка сохранена, состав пересчитан записью.

## 5. Продукт-находки

Формат: `<что>: <файл и проверка> — <P>. Действие: <что>`; класс: баг/слабость/улучшение.

- **F1-R (остаток F1)**: cloud-rung лестницы на mission-пути не исполняется — `runMission`
  регистрирует один route-insensitive `mission-wrapper` executor, эскалация умирает PL-102:
  `src/core/mission.ts` (`createMissionWrapperExecutor`, supports `executor !== null`) + живой
  зонд runId `bf234c24-39cc-4b57-ac80-69502cbf8a70` — **P1**. Класс: слабость. Действие:
  per-route wrapper-исполнители (cloud-спека модели/wrapper'а) или реестр исполнителей в
  `runMission`, чтобы `escalate-cloud` менял исполнителя, а не только маршрут.
- **9B stall в opencode-сессии остаётся** (WAVE-3a F1): steward-прогоны на `ollama/mimo-v2.6:9b`
  stall-killed ×4 + CLI fail при живой standalone-модели — **P1**. Класс: баг (среда/конфиг
  child-сессии). Действие: диагностировать prefill/первый токен в role-scoped env (контекст
  16384 профиля vs полный системный промпт opencode), smoke-гейт первого токена до миссии.
  Смягчение уже работает: ST-138.1 гарантирует эскалацию по решению; исполнение — F1-R выше.
- **npx-shim не создаётся для `agent-steward@0.1.0`** (win32/Node 26.4): repro
  `npx -y agent-steward@0.1.0 --version` → `"agent-steward" is not recognized…` при живом `bin`
  — **P2**. Класс: слабость. Workaround: `npm install --prefix <dir> agent-steward@0.1.0` +
  `node …/dist/cli.js mcp`. Зарегистрировано как ST-137, **promoted в scope 0.1.1** (решение п.5).
- **Worktree parity**: `worktree:true` есть только в schedule_task; CLI `run` без `--worktree`,
  PipelineStep без поля worktree — **P2**. Класс: слабость. Действие: паритет CLI/pipeline.
- **Retention истории 2 дня уничтожает доказательства**: триаж #1024/#1025 невозможен
  (нет ни в GitHub, ни в БД, ни в репо) — **P3**. Класс: слабость. Действие: выровнять
  retention с окном ledger или экспортировать журнал перед чисткой.
- **Миграция 17 теряла `this` у `db.prepare`** (наш баг WAVE-3b, исправлен `prepare.bind(db)`):
  `src/db/schema.ts` to:17, repro — 7× AD-1.2 `Illegal invocation` со стеком
  `applySchema → migrate` — **P3**, закрыт в волне. Класс: баг. Урок: тесты миграций должны
  открывать БД предыдущей версии и звать prepare-пути.
- **Хост грузит плагин из чекаута, не из npm-пина**: `~/.config/opencode/opencode.jsonc`
  `file:///C:/agent-steward` вместо `agent-steward@0.1.0` (dogfooding-инстанс волны — TEMP npm) —
  **P3**. Класс: слабость. Действие: запиннить хост или документировать исключение.
- **Codex oss без модели тянет лишний вес**: `codex exec --oss --local-provider ollama` без `-m`
  качает gpt-oss:20b 12.85 ГБ — **P3**. Класс: улучшение. Действие: fail-fast в CodexInvoker
  при oss без модели (сейчас — комментарий + доки; живой смоук артефактом).

## 6. Артефакты пересчёта (ST-135)

Метод: копия живой БД (DB+WAL) в TEMP, `OPENCODE_SCHEDULER_HOME=<copy>`,
миграция 17 применена при открытии копии; ledger не изменялся.
Weekly (`reports/weekly-compounding.json`, baselineHead `3e05578`): saved $2.9562,
verification $0.6720, **net $2.2842**, hits 120 / misses 336, источники
history 23 / runs 622 / gateOutcomes 459 / withUsage 54.
Per-model (`reports/wave3a-per-model-gates.json`): 459 gates / 185 pass / 295616 токенов,
14 моделей, аддитивные `taskClasses` (пере-выведенные классы; Qwen3-4B:
mission 18 / triage 18 / read_only 17 / patch 18 — w2d-строки со stored-классом, см. §2).

## 7. Гейты и CI run ID

Локальный полный набор на HEAD волны (после всех фиксов, логи
`TEMP\opencode\wave3b-gates2.log` + `wave3b-gates3.log`):

| Стадия | Результат |
|---|---|
| `npm run build` | EXIT 0 |
| doc-gate (`test/unit/test-docs.mjs`) | EXIT 0, 297/297 |
| `npm run lint:strict` | EXIT 0 |
| `npm run format:check` | EXIT 0 |
| `npm run test:parallel` | EXIT 0 |
| `npm run test:parallel:en` | EXIT 0 |
| `npm run test:parallel:zh` | EXIT 0 |
| `npm test` (серийный, полный) | EXIT 0 |
| `node scripts/acceptance-gate.mjs --check` | EXIT 0 |
| `npm pack --dry-run` | EXIT 0 |
| `npm run docs:build` | EXIT 0 |

Честная история красных прогонов (не маскируются): первая цепочка —
ESLint (`Array<T>` в schema/capability-repo, `prefer-optional-chain` в
capability-math) + Prettier на новых файлах + транзиентный DOCS-008
(линк на ещё не сгенерированный артефакт); вторая — только test-стадии
из-за одного FAIL `SCHEMA_VERSION в плане = 17 (код)` (TEST-PLAN.md пинил
16, исправлено 16→17); третья цепочка — зелёная целиком. Те же
lint/format причины роняли GitHub CI промежуточных пушей
(`9a86ba6` run 48549602080 FAILURE; `f30a697` по той же причине) — закрыто
фикс-коммитом волны; финальные run ID dev/main после watch — §0 и
финальное сообщение волны. Триаж-прогоны на `fb738f4`: dev CI
48537917529 success, main CI 48539891518 success (§0).

Финальные GitHub CI на `45a6d8e` (pt5-синк): dev run **48559215127 SUCCESS**
(watch exit 0); main run **48560953907** — попытки 1–3: cancelled только
macOS-джобы (Node 24/26; Node 24 прошёл с 3-й попытки), попытка 4
(`gh run rerun --failed`) **SUCCESS** (watch exit 0). Отмены — инфраструктура
очереди macOS-раннеров (cancelled ≠ failure; тот же коммит на dev прошёл
macOS-матрицу полностью).

---

Приёмка WAVE-3b: полный CI зелёный на dev и main-эквиваленте; F1-регресс живым зондом
(решение+аудит; исполнение — F1-R) и интеграционным сценарием B; per-model классы
пере-выведены; Codex локальный смоук PASS. Далее 3c (overlay) — только после утверждения
дизайн-записки WAVE-3a §3 мейнтейнером.
