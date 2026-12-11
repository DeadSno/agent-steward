# WAVE-3a — процесс dogfooding, гигиена релиза, probe-контракты

Дата: 2026-12-10. Ветка: `dev`. Версия продукта остаётся 0.1.0. Тег не создавался, `npm publish` не выполнялся.

Итог: процессные правила и гигиена релиза зафиксированы; ST-136.1 и WAVE-3a0 закрыты; probe-контракты ST-133.1/ST-134.1 собраны; adapter #2 выбран (Codex CLI, основной кандидат); дизайн automations-overlay записан и ожидает утверждения мейнтейнера. Исполнительный путь steward на `ollama/mimo-v2.6:9b` в этой волне оказался недоступен (stall-kill ×4), поэтому миссии и probe честно эскалированы на main-агента по стоп-правилу ROADMAP §4.20; это оформлено как P1 продукт-находка F1 ниже, а не замаскировано под успешные миссии.

## 0. Процесс-коммит (п.0 исходной задачи)

Коммит `d0c6d28` (`docs(wave3a): process — dogfooding rules (ROADMAP §4.12-20, VISION-SCOPE §8-10), queue 0.1.1 frozen by scope table, probe contracts framework (no new tag)`):

- ROADMAP §4 дополнен правилами 12–20: инстанс npm@0.1.0 как драйвер; workload — ветка `dev` в одноразовом worktree; регистрация миссиями/pipeline; роутинг по профилям с 9B основной моделью и лестницей эскалации; `maxConcurrent=1`; day-gate + doc-gate перед коммитом; классификация находок (баг / слабость / улучшение × P0–P3); доказательная петля «миссия → гейт → артефакт → проверка main-агентом → регенерация weekly/per-model → коммит»; стоп-правило.
- VISION-SCOPE: добавлены §8 (очередь 0.1.1 заморожена по таблице scope), §9 (probe-метод и контракты) и §10 (dogfooding). Нумерация теперь последовательная §1–§10, существующие разделы не перенумеровывались.
- CHANGELOG [Unreleased] получил запись WAVE-3a.

maxConcurrent в живой БД steward на момент волны уже был равен 1 (проверено `manage_settings get`); отдельной правки не потребовалось.

## 1. ST-136.1 — patch/doc-задачи через steward (с эскалацией)

Подзадачи: ff `main` до `897c424`; счётчик `35 = 34 + batch_call`; `net=2.2882` в weekly/README/постах (пред-прогонная генерация; пост-прогонная сверка — §7); нумерация VISION-SCOPE; ссылки GAP-ANALYSIS.

| Шаг | Результат |
|---|---|
| `git push origin 897c424:main` | Выполнено main-агентом (steward не должен пушить `main`): `ce97fbd → 897c424`. |
| Миссия M1 (counter), run 1233 | `error`, ST-128.10, 1 557 730 мс: обёртка прервана на стадии ожидания ответа `ollama/mimo-v2.6:9b`; действий агента и вывода модели — ноль. |
| M1 retry, run 1234 | Параметры аддендума (`timeoutSeconds=900`, `tokenBudget=200000`, гейт-трио из трёх сьютов), снова `error` ST-128.10, 1 064 658 мс, ноль вывода. |
| CLI ad-hoc на той же 9B | Быстрый провал обёртки; контрольный `pong.txt` не создан. |
| Прямой `ollama run mimo-v2.6:9b` | Жив: ответ за 9 538 мс. Значит, stall локализован в opencode-child/первом токене, а не в самой модели. |
| Лестница §4.15, ступень локальной модели | Qwen3-4B отклонён профильным гардом ST-129.10 (только triage/summary, без patch/build) — честный отказ, обход не выполнялся. |
| Лестница, ступень main-агента | Патчи M1/M2 внесены main-агентом; обоснование и repro — находка F1. |

Миссия M2 не запускалась: после двух stall-kill тот же исполнительный путь был заведомо мёртв, а JSON миссии был подготовлен заранее (локально в TEMP). Запись «миссии как evidence» в сообщении коммита `fb738f4` следует читать с этой оговоркой; факт запускается только по истории steward.

Применённые патчи:

- M1, коммит `2834fc2`: `src/cli.ts` — помощь MCP теперь говорит «35 инструментов (34 агентских + batch_call)»; README (`Interfaces` и описание поверхности) уточнён как «35 на MCP-поверхности = 34 + batch_call». Контракт `TOOL_NAMES` (34 агентских инструмента) не менялся.
- M2, коммит `fb738f4`: net явно добавлен в `docs/POSTS.md`, README (абзац weekly-compounding перед Adapter #1) и строку weekly в `GAP-ANALYSIS.md`; в GAP добавлена пометка WAVE-3a. Все пять относительных ссылок GAP-ANALYSIS проверены через `Test-Path` — существуют. В ROADMAP §3.7 зарегистрирован ST-137 (npx-shim, P2; см. F2).

Гейт-трио counter-миссии после патчей: `npm run build` — OK; `test-docs` 297/297; `test-surface-contract` 9/9; `test-tool-specs` 55/55. После M2 doc-gate снова 297/297.

## 2. ST-133.1 — probe-контракты кандидатов adapter #2

Аддендум п.3: кандидаты устанавливаются в изолированный каталог; порядок проб — Goose → Codex (`--oss`) → Gemini; способ установки и версия — в артефакт. Probe исполнен main-агентом после исчерпания лестницы эскалации (9B-путь steward мёртв, см. F1); попытки 9B записаны в поле `executor` каждого артефакта. Реальных вызовов моделей и credentials не было: контракт снят с `--version`/`--help`/`exec --help`/`run --help`. Каталог установки: `C:\Users\TshK\AppData\Local\Temp\opencode\wave3a-candidates\<candidate>`.

| Кандидат | Установка (isolated) | Версия | Headless | Машиночитаемый вывод | Сессии | Локальный провайдер |
|---|---|---|---|---|---|---|
| Goose (приоритет 1) | `npm @block/goose` — ошибка 404; fallback: официальный GitHub release `block/goose` v1.62.0, asset `goose-x86_64-pc-windows-msvc.zip`, exit 0 | `goose 1.62.0` | `goose run` (инструкция из файла/stdin) | `--output-format (text, json, stream-json)`, default `text`; `-q` quiet | `--no-session`; `-r/--resume`; `--session` / `--session-id` | В опробованном `--help` явный локальный провайдер не зафиксирован |
| Codex CLI (приоритет 2) | `npm install --prefix <dir> @openai/codex`, exit 0 | `codex-cli 0.175.0` | `codex exec` (non-interactive, prompt аргументом/stdin) | `codex exec --json` — JSONL-события; `--output-schema <PATH>` | `resume` по id / `--last`; `fork` | `--oss` + `--local-provider lmstudio\|ollama` |
| Gemini CLI (приоритет 3) | `npm install --prefix <dir> @google/gemini-cli`, exit 0 (только предупреждение allow-scripts у optional keytar) | `0.73.0` | `-p/--prompt` (headless) | `--output-format text\|json\|stream-json` | `-r/--resume latest\|index`; `--session-file`; `--session-id`; `--list-sessions` | В опробованном `--help` не обнаружен (облачный профиль) |

Артефакты: `reports/probe-adapter2-goose.json`, `reports/probe-adapter2-codex.json`, `reports/probe-adapter2-gemini.json` — каждый парсится (`JSON.parse` OK ×3), содержит `install.{method,dir,exitCode,version}`, stdout/stderr версии, excerpt help, `headlessEvidence`, `sessionFlags`, `notes`.

Решение (записано также в ROADMAP §3.7, ST-122.5): **adapter #2 — Codex CLI как основной** (неинтерактивный `exec`, JSONL + output-schema, resume/fork, а главное `--oss` с локальными `lmstudio|ollama` — соответствует local-first профилю продукта). **Goose — резерв**: контракт сильный (`json`/`stream-json`, `--no-session`), но npm-пакета под именем `@block/goose` нет (404), установка — release-zip, что даёт трение в дистрибуции. **Gemini для #2 отклонён по этому probe**: в опрошенном help нет локального провайдера. Реализация adapter #2 в WAVE-3a не началась — только probe и решение.

## 3. ST-134.1 — probe OpenCode Automations API и дизайн-записка overlay

Probe исполнен двумя сторонами. Main-агент опросил host-каталог инструментов и живой `tools.automation.list()`: `now=2026-12-10T11:18:44.017Z`, проект `C:\agent-steward`, `automations=[]`. Артефакт: `reports/probe-automations-host.json`. Подтверждённая поверхность:

- `create({name, trigger, action, expires?})`, `list()`, `pause({id})`, `resume({id})`, `delete({id})`.
- Триггеры: `at` (ISO | wall-clock в `tz` | `in 10 minutes`), `every` (строка длительности, напр. `5 minutes`), `cron`, `event` (`server` + `event` + `args?`).
- Actions: `prompt` (в сессию или субагенту с моделью `providerID/modelID[#variant]`), `code` (JS без модели; `input={state, now, runs, args}`, для event — `input.event`; возврат `{state?, done?, send?}`; JSON-state персистится; `done:true` останавливает; не более одного `send` за прогон; лимит вывода 32KB), `shell` (фиксированная команда без модели).
- Запись automation: `id` (`^aut_`), `tz`, `status: active|paused|done`, `expires?`, `nextDueAt?`, `runCount`, `lastRunAt?`, `lastOutcome: fired|late|skipped|disabled|failed|expired`, `lastOutput?`, `state?`.

Shell/docs-сторона (миссия 9B run 1235 stall-killed — см. F1; исполнено main-агентом, артефакт `reports/probe-automations-opencode.json`): `opencode v2.2.3`; подкоманды automation/schedule в `opencode --help` нет (host API доступен только как инструменты сессии); в `~/.config/opencode/opencode.jsonc` — `experimental.schedules=false`; плагин в хост-сессии грузится из `file:///C:/agent-steward` (локальный чекаут, не npm@0.1.0 — см. F6). Пересечения концепций steward (триггеры, pause/resume, dedup) перечислены в `stewardOverlap` артефакта.

Ограничение probe: `create/pause/resume/delete` вживую не исполнялись (артефакт фиксирует это явно), чтобы не создавать реальных расписаний в пользовательском проекте; жизненный цикл покрыт сигнатурами каталога и дизайн-запиской ниже.

### Дизайн-записка automations-overlay (на утверждение мейнтейнера; реализация не начата)

Цель: vision-пакеты поверх ядра — steward получает выгоды host-автоматизаций (единый список, `expires`, `lastOutcome`, event-триггеры, code-actions без модели), не модифицируя ядро в первой итерации.

- **Режимы.** `shadow` (стартовый, по умолчанию): steward остаётся исполнителем; overlay создаёт зеркальную host-автоматизацию с безвредным `code`-action (возвращает только `state`), сразу ставит её на паузу и сверяет `list()`-дифф. Никаких steward-прогонов host не запускает. `enforce` (по явному allowlist задач): host — владелец расписания; steward-задача переводится в ручной/event-режим, а prompt-action хоста запускает миссию в назначенной сессии/субагенте; steward по-прежнему владеет qualityGate и записью истории.
- **Карта привязки.** В БД steward — таблица соответствий: имя задачи, `host_id` (`aut_…`), хэш триггера+action, режим, владелец, `created_at`, tombstone-метка удаления. Имя host-автоматизации детерминировано: `as::<task>::<triggerHash>`.
- **Владелец паузы.** Один владелец на автоматизацию: тот, кто создал. Steward-пауза распространяется только на steward-созданные `aut_`-id. Ручная пауза со стороны хоста на steward-объект — это drift: overlay обнаруживает его по `list()` и ставит steward-исполнение на паузу с алертом, но молча не «чинит» обратно. Аварийный стоп может нажать любая сторона; resume — только владелец или явное действие мейнтейнера.
- **Dedup.** Перед созданием — `list()` и поиск по карте + детерминированному имени + нормализованному хэшу триггера; совпадение = adopt, а не дубль. Во время исполнения `enforce` ключ идемпотентности слота: задача + triggerHash + `nextDueAt`/слот; курсор последнего слота хранится в host `state` code-action и в карте steward — повторная доставка одного слота не создаёт второй прогон. В `shadow` host-автоматизация на паузе, двойного исполнения нет по построению.
- **Удаление.** Удаление steward-задачи → overlay удаляет host-объект по `aut_`-id, проверяет `removed:true` и оставляет tombstone (имя/хэш/дата), чтобы уборка/миграция не пересоздала объект молча. Обратный случай: host-объект исчез (или `done`/`expired`) — задача steward помечается orphaned/paused и ждёт решения пользователя (пересоздать или удалить задачу); автоматически определение steward не удаляется.
- **Статусы.** `lastOutcome` (`fired|late|skipped|disabled|failed|expired`) и `runCount`/`lastRunAt` отображаются в историю steward как аннотации прогона; `expires` host-автоматизации маппится из `notAfter`/горизонта задачи, если пользователь его задал.
- **Безопасность.** Секретов в action/prompts нет (правило уже действует для задач steward); `shell`-actions — только allowlist команд; в shadow code-action не вызывает steward-инструментов.

Открытые вопросы к мейнтейнеру: дефолт `shadow` до отдельного решения по каждой задаче; политика adoption для вручную созданных host-автоматизаций (предложение: не адоптить без явной команды); срок хранения tombstone.

## 4. WAVE-3a0 (аддендум п.2) — триаж, полный CI-набор, стоп-правила

Триаж #1024/#1025: элементы не идентифицированы — честно зафиксировано, а не пропущено молча.

- GitHub (`DeadSno/agent-steward`): `gh issue view 1024/1025` — GraphQL «Could not resolve to an issue or pull request» для обоих номеров (issue и PR с такими номерами отсутствуют).
- БД steward (копия живой `scheduler.db`, read-only запросы): `tasks`/`history`/`runs` по id 1024/1025 и по именам — пусто. История при `retentionDays=2` вычищается, поэтому старые прогоны могли уже исчезнуть; утверждать обратное без данных нельзя.
- Файлы репо: поиск по `#1024`, `#1025`, `WAVE-3a0` — определений нет (только ложные совпадения хэшей).

Вывод триажа: если #1024/#1025 — внешние/приватные идентификаторы, нужен их контекст от мейнтейнера; на ход волны это не повлияло, объём 3a0 взят из скобок аддендума.

Полный CI-набор на dev HEAD `fb738f4` (состав снят с `.github/workflows/ci.yml`): локально `test:parallel`, `test:parallel:en`, `test:parallel:zh` — EXIT 0; `lint:strict`, `format:check`, `docs:build`, `acceptance-gate --check`, `npm pack --dry-run` — EXIT 0; серийный `npm test` — EXIT 0. Отдельных красных сьютов, потребовавших новых корневых фиксов сверх патчей §1, не выявлено. Remote: GitHub CI по `dev` run **48537917529** — success; страницы (pages deploy) — success.

Стоп-правила: красных гейтов на границах коммитов не было; единственный сработавший механизм — эскалация §4.20 при самоблокировке steward (§1, F1), что правилами предусмотрено и записано.

## 5. Замороженная очередь 0.1.1 (аддендум п.4 — публикация ff)

После зелёного dev HEAD выполнен ff `main`: `897c424 → fb738f4`; GitHub CI по `main` run **48539891518** — EXIT 0 (в аннотациях только замечания о очереди macOS-раннеров). Идентификаторы обоих прогонов: dev = 48537917529, main = 48539891518.

Замороженный скоуп 0.1.1 (VISION-SCOPE §8, ROADMAP §3.7): ST-131.4 (живой облачный смоук adapter #1); ST-122.5 adapter #2 — решение WAVE-3a: Codex основной (§2); automations-overlay — дизайн на утверждении (§3). Новые P1 — только решением мейнтейнера. ST-137 (P2, npx-shim) зарегистрирован вне замороженного скоупа и в объём 0.1.1 не входит.

## 6. Продукт-находки

Формат: класс + строка по протоколу §QA.

- **Баг (P1).** Steward-прогоны на `ollama/mimo-v2.6:9b` stall-killed ×4 (ST-128.10, «ожидание ответа модели», ноль вывода агента): runs 1233 (1 557 730 мс), 1234 (1 064 658 мс), 1235 (542 422 мс) и CLI ad-hoc — `logs/wave3a-st1361-m1-counter.log`, `get_history`; при этом прямой `ollama run mimo-v2.6:9b` отвечает за 9 538 мс, а в per-model ledger модель имеет 40 гейтов / 1 pass / 39 fail — **P1**. Действие: расследовать prefill первого токена opencode-child (размер контекста 16 384, tool-схемы сессии, role-scoped конфиг через `OPENCODE_CONFIG_CONTENT`); добавить preflight first-token smoke перед patch/build-миссиями; до фикса не обещать 9B как основной исполнитель build-класса.
- **Слабость (P2).** `npx -y agent-steward@0.1.0` на win32/Node 26.4 не создаёт shim при живом `bin` в package.json — **P2** (ST-137, ROADMAP §3.7). Repro: `npx -y agent-steward@0.1.0 --version` из чистого каталога → `"agent-steward" is not recognized as internal/external command`. Workaround: `npm install agent-steward@0.1.0` в изолированный каталог + `node node_modules/agent-steward/dist/cli.js mcp`. Действие: выяснить, дефект упаковки (`bin`/`files`) или окружения npm; шим-чек добавить в smoke.
- **Слабость (P2).** Паритет worktree неполный: `worktree:true` существует только в `schedule_task`; у CLI `run` нет флага `--worktree`, а в `src/core/pipeline-spec.ts` поле `worktree` отсутствует в `PipelineStep`/`PipelineDefaults` — **P2**. Действие: добавить паритет CLI/pipeline с `schedule_task`, иначе dogfooding-правило §4.13 для pipeline невыполнимо.
- **Слабость (P3).** `history.retentionDays=2` уничтожает доказательства раньше, чем их успевают триажить: #1024/#1025 не нашлись ни в GitHub, ни в БД, ни в репо — **P3**. Действие: согласовать ретеншн истории с окном ledger `gate_outcomes` или экспортировать историю перед чисткой.
- **Баг, исправлен (P3).** Счётчик MCP-поверхности: помощь CLI утверждала «34 инструмента», хотя MCP публикует 35 (`34 + batch_call`); поправлено в `src/cli.ts` и README, гейт-трио зелёное (коммит `2834fc2`) — **P3**. Действие: счётчик поверхности держать одним источником правды (тест на help-текст CLI).
- **Слабость (P3).** Хост-сессия OpenCode грузит плагин из `file:///C:/agent-steward` (локальный чекаут), а не из npm@0.1.0, тогда как правило §4.12 требует пиннутый npm-инстанс драйвером волны (в WAVE-3a драйвером был TEMP-`npm install agent-steward@0.1.0`, хост-сессия отклонялась) — **P3**. Действие: запиннить плагин в глобальном конфиге на npm@0.1.0 для dogfooding-волн либо явно задокументировать исключение.

## 7. Пост-прогонные артефакты: weekly и per-model

Метод: копия живой `scheduler.db` → `OPENCODE_SCHEDULER_HOME=<copy>`, `node dist/cli.js report weekly --json`; живая БД генерацией не мутировалась. Генерация 2026-12-10T12:03:35Z, baseline `fb738f4`.

- `reports/weekly-compounding.json`: sources history 23 / runs 621 / gateOutcomes 457 (withUsage 54); totals — saved $2.9562, verification $0.6700, **net $2.2862**, cache hits 120 / misses 335 / unique 335.
- Сверка с пред-прогонной генерацией 09:04Z (net $2.2882, verification $0.668, misses 334, gateOutcomes 455): после прогонов волны добавились 2 gate-исхода и 1 miss, верификация выросла на $0.002 — net закономерно $2.2882 → $2.2862 (−$0.002). Документы (README, `docs/POSTS.md`, `GAP-ANALYSIS.md`) синхронизированы на пост-прогонное значение; исторические отчёты (WAVE-2g) не переписывались. Промежуточное наблюдение acceptance-gate в ходе волны для витрины не использовалось — источник цифр только этот артефакт с явной методикой.
- `reports/wave3a-per-model-gates.json` (новый; замороженный `st95` не тронут): 14 моделей, totals gates 457 / pass 185 / tokens 295 616; `ollama/mimo-v2.6:9b` — 40 гейтов / 1 pass / 39 fail / 353 токена (исторический ledger); строк гейтов самой WAVE-3a нет (`wave3aRuns=[]`) — error-прогоны до гейтов не дошли, что само по себе часть находки F1.

## 8. Гейты и границы коммитов

- `d0c6d28` — процесс (п.0): ROADMAP §4.12–20, VISION-SCOPE §8–§10, CHANGELOG. Doc-gate после — 297/297.
- `2834fc2` — M1 counter (CLI help + README). Build OK; trio: test-docs 297/297, test-surface-contract 9/9, test-tool-specs 55/55.
- `fb738f4` — M2 net/GAP + ST-137; точка ff `main` и зелёного CI обеих веток (dev run 48537917529, main run 48539891518).
- Финальный sync-коммит — этот отчёт, probe-артефакты ST-133.1/ST-134.1, пост-прогонные weekly/per-model и синхронизация net в документах; push только в `dev`.

Тег не создавался, `npm publish` не выполнялся. Приёмка WAVE-3a — после пунктов 2 (WAVE-3a0) и 4 (ff main + зелёный CI) аддендума, что зафиксировано выше.
