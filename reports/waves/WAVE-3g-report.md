# WAVE-3g — живой cloud smoke + end-to-end эскалация + переизмерение lift

Ветка `dev`, без тегов и без `npm publish` (релизь 0.1.1 — отдельная задача после приёмки).
STOP-правила соблюдены: красный CI не маскировался rerun'ами; падение/неуспех нигде не
выдаётся за успех; ключи в plaintext в задачи/логи/артефакты не попадали (только имена,
длины и маскированная форма у самого провайдера).

Открытая кодовая очередь на старте WAVE-3g: только ST-131.4 (живая часть; финансируемый
ключ — owner=maintainer).

## pt0 — процесс: concurrency per-SHA + правило push-handoff (коммит `d332411`)

- `.github/workflows/ci.yml`: concurrency-группа `ci-<workflow>-<sha>`,
  `cancel-in-progress: false`. Ранее отменённые по ref-группе прогоны WAVE-3d2
  (48728255487, 48728263617, 48728269665) как доказательство не использовались и
  больше невозможны от следующего push/dispatch.
- Правило push-handoff (ROADMAP §4 п. 21, зеркало VISION-SCOPE §10): push в `dev` →
  терминальный зелёный CI на SHA → ff `main` → зелёный CI `main` на том же SHA;
  отменённый прогон — не доказательство; rerun запрещён.
- Гард: `test/integration/test-workflows.mjs` — структурная проверка per-SHA группы
  и `cancel-in-progress === false` (259/259 локально).
- CI на `d332411`: run **48767328148** — success, completed 2026-12-11T11:00:36Z
  (push event, headSha `d332411e2c145771cb992e6a2612d808ebb458c5`).

## pt1 — ST-131.4: живой облачный смоук (adapter #1, Codex при возможности)

Артефакт: `reports/probe-wave3g-cloud-smoke.json` (generatedAt `2026-12-11T10:56:44.520Z`,
генератор `scripts/cloud-smoke.mjs`; путь/волна переопределяются env `AS_CLOUD_SMOKE_OUT` /
`AS_CLOUD_SMOKE_WAVE`, дефолт CI не изменён). Креды — только env → secrets-store
(`getSecret`), живой прогон шёл из **копии** secrets-store в TEMP-home (живой store пуст,
не тронут); в артефакте значений нет (`secretPrinted: false`).

Результаты адаптеров:

- **claude-code (adapter #1), endpoint `https://api.deepseek.com/anthropic`, модель
  `deepseek-chat`**: живой вызов до реального облачного endpoint, credentialSource
  `secrets-store`, выход за 2329 мс: `API Error: 402 Insufficient Balance`
  (request_id `03c30d53-…`), usage 0/0, costUsd 0. Транспорт и путь кредов
  env→secrets-store доказаны живьём; `pong` невозможен только из-за баланса аккаунта:
  `GET https://api.deepseek.com/user/balance` (2026-12-11T10:47Z) →
  `total_balance "0.00"`, `is_available: false`. Пополнение баланса — ручной хвост
  мейнтейнера (не кодовая строка).
- **codex (adapter #2)**: skipped-record — нет `OPENAI_API_KEY` и нет бинаря codex в
  окружении («при возможности» — честный skip, вывод 0).
- **opencode (доп. адаптер `--opencode-free`, в CI по умолчанию выключен)**:
  `opencode/muse-ember-1.1-free` → exit 0, `pong: true`, 3222 мс. Это не adapter #1;
  адаптер добавлен как живой контроль пути invoker.

Находка pt1 (P2, исправлена): `BaseInvoker.invoke` (`src/invokers/agent-invoker.ts`)
спавнил процесс с открытой pipe-stdin и никогда её не завершал. Claude Code
самолечится («no stdin data received in 3s»), а `opencode run` читает stdin до EOF и
вешается до таймаута 180 с (exit 124, пустой вывод). Подтверждено пробой:
pipe-open = TIMEOUT 25 с, stdin-ended = `pong` за 1709 мс. Фикс: `child.stdin` —
обработчик ошибки + немедленный `end()` после spawn (промпт идёт аргументом).
Регресс: fake-команда, читающая stdin до EOF, в `test/integration/test-invokers.mjs`
(24/24 PASS); живой `pong` выше — через продуктовый invoker. Детали запуска:
win32-exe резолв сканирует PATH по `opencode.exe`, для override-пути обязателен
префикс `run --auto` в `AGENT_ARGS` (иначе `--model` не узнаётся).

CI gated-джоба `cloud-smoke` уже существовала; repo-secret'ов
`ANTHROPIC_API_KEY`/`OPENAI_API_KEY` нет (только `NPM_TOKEN`) — джоба пишет SKIPPED с
записью и always()-артефакт; добавить секрет может только мейнтейнер значением ключа.
Fixtures режимов: cloud-контракт — `test/integration/test-invokers.mjs` (ST-131.3,
записанный fixture, напр. `cloudNoModel --oss`-ассерты).

## pt2 — end-to-end stall→cloud миссия на 9B с hard-гейтом

Прогоны на **копиях** ledger в TEMP-home (sqlite backup живого `scheduler.db`, 459
`gate_outcomes`; живой ledger не тронут, секреты в копию не копировались). Скрипт
`scripts/wave3g-stall-cloud-probe.mjs` (fail-closed без copy env), workspace — TEMP,
гейт `node check.mjs` внутри обёртки на каждой попытке. Три живые попытки (все — в
отчёте, ни одна не скрыта):

### Попытка 1 — лестница пройдена, cloud упёрся в stdin-hang (run `2c58b9f4-7acb-415a-b11f-113195210078`)

Дизайн: exact-copy строки из 72 символов в `result.txt` (write-tool), timeout 150 с.
Итог: failed за 609130 мс. Локальная 9B: три ступени (local-full → local-readonly →
local-narrow), каждая — 150 с ожидания ответа и пустой ответ (exit 124). Аудит
лестницы полон: `execution.degradation.retry_local` ×2, `execution.degradation.escalate_cloud`,
ключевое решение `execution.escalation.decision` (id 12251): `from: local → to: cloud`,
`executorId: mission-wrapper-local → nextExecutorId: mission-wrapper-cloud`,
`decisionReason: local-failed`, `degradationTrigger: gate_fail`. Cloud-ступень
(`opencode/muse-ember-1.1-free`) также висела полные 150 с и умерла по таймауту
(`cloud-failed`, `degradation.stop`: «облако — последняя ступень»).

Корень: `runWrapperProcess` (`src/core/mission.ts`) спавнил обёртку без `stdio` —
открытая pipe-stdin Node наследуется цепочкой cmd → PowerShell → `opencode run`,
который читает stdin до EOF. Тот же класс, что pt1, но в миссионном пути: без фикса
cloud-ступень недостижима в принципе для stdin-читающих CLI. Артефакт попытки
заархивирован вне репо (`wave3g-attempt1-archive`), ключевые строки — в этом отчёте.

### Попытка 2 — локальная ступень проходит после фикса (run `98ea62c2-50a1-4bf0-ac5d-aaec37f50431`)

Фикс stdin в миссионном пути: `stdio: ["ignore", "pipe", "pipe"]` в
`runWrapperProcess` (обе ветки win32/posix) и в `spawnInvoke` (`src/core/runner.ts`,
тот же класс в runner-пути). Регресс: fake-обёртка, читающая stdin до EOF, —
блок 12 в `test/integration/test-mission-run.mjs` (93/93 PASS).

Тот же copy-task: 9B записала точную строку за 22 с, `gate-ok exact match`,
`attempts_to_pass=1`, `first_pass=1`, миссия `passed` за 25139 мс — **локально, без
эскалации** (`cloudReached=false`, аудит-эскалаций 0). Это честный результат фикса,
но не приёмка pt2: лестница не понадобилась.

### Попытка 3 — вычисление вместо копирования (run `9ac6426b-57c4-474d-b01c-898ff49e2540`)

Дизайн изменён под разрыв возможностей: задача — вычислить SHA-256 `input.txt`
**через shell-инструмент** и записать только hex-дайджест; гейт пересчитывает хэш.
Хэш нельзя «написать по памяти». Итог: **локальный pass за 19 с** (`gate-ok sha256
match`, дайджест `f9b4d6a0…73640c`) — 9B корректно выполнила инструментальное
вычисление (node crypto через shell). Миссия `passed`, но `cloudReached=false`:
лестница снова не понадобилась. Копирование и инструментальное вычисление локальная
9B в этом харнессе выполняет надёжно.

### Попытка 4 — реализация логики по спецификации

Дизайн: `solution.mjs` с экспортом `summarizeSales(records)` по точной спецификации
(фильтр `refunded`, суммы по дням, полуокругление FP 0.1+0.2→0.3, tie-break
`topId` по наименьшему id); гейт импортирует решение и проверяет 7 кейсов
(ожидаемые значения сверены референсной реализацией до запуска: 7/7).

ИТОГ ПОПЫТКИ 4 (run `e3fc9210-32f2-4c8f-b21b-9528206290c2`): **локальный pass за
24590 мс** — миссия `passed`, `gatePassed=true`, но `cloudReached=false`: лестница снова
не понадобилась. Архив попытки — вне репо (`wave3g-attempt4-archive`).

### Попытка 5 — точная агрегация объёма данных (run `37353700-ee87-41cf-9f28-ad0fa074761c`)

Дизайн: `records.jsonl` — 120 записей; paid-only группировка по категориям, среднее
HALF-UP, сортировка totalCents desc + tie-break по имени, финальная строка GRAND;
гейт пересчитывает агрегат из тех же записей (ожидаемое значение сверено независимо
node == python до запуска). Итог: **локальный pass за 37824 мс** — 9B одним
shell-скриптом точно выполнила агрегацию (`gate-ok aggregate match`), миссия
`passed`, `cloudReached=false`. Четвёртый подряд честный локальный pass (попытки
2–5): объём сам по себе 9B не валит — она пишет скрипт и выполняет его.

### Попытка 6 — processOrders по злой спецификации + бюджет 60 с

Дизайн: реализация `processOrders(orders)` в `solution.mjs` по спецификации R1–R6 —
парсинг денежных строк в центы без float, статус trim+lowercase, дубль id «последнее
побеждает» до фильтра статуса, григорианские даты с century leap-правилом, группировка
после trim+NFC (composed/decomposed «Café» — одна группа), целочисленное half-up
среднее; одновременно `timeoutSeconds` ужато 150 → 60. EXPECTED получен независимой
референсной реализацией до запуска и сверён с ручным расчётом:
`Café|3|100050|33350 / Alice|3|75525|25175 / Bob|2|14999|7500 / 😀gifts|1|5000|5000 /
TOTAL|195574|9`.

ИТОГ ПОПЫТКИ 6: **FAILED, но ladder сработал как спроектирован.** Run
`b3c30223-cf44-4554-85aa-0f1429b20b24`, 220135 ms. Локальная 9B трижды упёрлась в
60-секундный таймаут (local-full → local-readonly → local-narrow); audit
`execution.escalation.decision` #12268: `mission-wrapper-local → mission-wrapper-cloud`
(decisionReason `local-failed`, trigger `gate_fail`), context-pack записан. Облако
(muse-ember-1.1-free) за ~34 с написало решение, но с двумя ошибками: `const orders`
затеняет параметр (SyntaxError) и `grandCount` берёт поле avgCents вместо count —
гейт честно упал, `degradation.stop` + decision cloud→review (`cloud-failed`).
Артефакт заархивирован (`wave3g-attempt6-archive`), в репозитории — свежий прогон
попытки 7.

### Попытка 7 — та же задача + инструкция самопроверки

Дизайн: та же спецификация R1–R6 и бюджет 60 с (локальный stall детерминирован),
но промпт дополнен явной самопроверкой: «run: node check.mjs — и если упал, чини
solution.mjs и пере-запускай до GATE-OK». Цель — чтобы облачный заход сам верифицировал
себя гейтом внутри попытки, а не отдавал непроверенный код.

ИТОГ ПОПЫТКИ 7: **SUCCESS — миссия завершена пройденным hard-гейтом на cloud-ступени.**
Run `e3ef6b2a-fe15-4869-bb75-b38b6e775b1e`, 203751 ms, probe exit 0. Локальная 9B —
три 60-секундных таймаута; audit `execution.escalation.decision`:
`mission-wrapper-local → mission-wrapper-cloud` (`local-failed`/`gate_fail`,
context-pack записан); облако (muse-ember-1.1-free) реализовало processOrders,
самопроверка `node check.mjs` внутри попытки довела решение до GATE-OK, миссионный
гейт пройден на cloud-результате. Артефакт:
`reports/wave3g-stall-cloud-mission.json` (success/gatePassed/cloudReached=true).

## pt3 — переизмерение lift (run выполнен)

Свежий replay на **той же copy-БД**, что содержала миссию pt2 (cloud-прогон в
знаменателях; живой ledger не тронут):
- `reports/wave3g-routing-lift.json` (generatedAt 2026-12-11T11:48:08.300Z):
  gateOutcomes **462** (459 + миссия попытки 7), окно
  2026-11-21T04:34:25.170Z…2026-12-11T11:48:01.160Z; `attempts_to_pass>1` — 0/462;
  audit-решений `execution.escalation.decision` в копии — **1** (target
  `e3ef6b2a…`, т.е. живая миссия pt2); строк после rebuild карты ST-135 — 7.
  Генератор `scripts/wave3g-routing-lift.mjs` (фикс audit-подсчёта wave3d и
  data-derived выводы вместо хардкода).
- `reports/wave3g-weekly-compounding.json` (generatedAt 2026-12-11T11:48:15.856Z,
  baselineHead `d332411`): saved $2.9562, verification $0.6740, **net $2.2822**;
  54 of 462 с usage; 120 hits / 337 misses; escalations 1; окно ledger
  2026-10-19…2026-12-14.
Канонические `reports/weekly-compounding.json` и `reports/wave3d-routing-lift.json`
**не перезаписаны** (их цитируют POSTS/LISTINGS/pin и гарды test-docs; промоут на
свежие артефакты — агент #2 после приёмки). Ядро цитат обновлено #1: README
(net-снепшот + adapter#1), GAP-ANALYSIS, VISION-SCOPE §8 строка 1, ROADMAP §3.7/§4,
CHANGELOG.

## Находки

- stdin не завершается после spawn в `BaseInvoker.invoke` (`src/invokers/agent-invoker.ts`, живой смоук) — **P2**. Действие: `stdin.end()` после spawn + регресс fake-чтения stdin (выполнено, pt1).
- stdin — открытая pipe в `runWrapperProcess` (`src/core/mission.ts`) и `spawnInvoke` (`src/core/runner.ts`): cloud-ступень миссии висит до таймаута при живом `pong` за 3 с через invoke (попытка 1, run `2c58b9f4…`) — **P2**. Действие: `stdio: ["ignore","pipe","pipe"]` + регресс блок 12 `test-mission-run.mjs` (выполнено, pt2).
- _adapter #1 funded `pong`_: единственный доступный ключ DeepSeek — баланс $0.00 (`GET /user/balance`, 2026-12-11T10:47Z) — **не код**. Действие: пополнение мейнтейнером (ручной хвост); до него живой `pong` adapter #1 невозможен физически, транспорт/креды доказаны (pt1).

## Очередь и CI-финалы

**Кодовая очередь 0.1.1 = 0.** ST-131.4 закрыта кодом в WAVE-3g (pt1 транспорт через
secrets-store + pt2 живая stall→cloud миссия гейтом + pt3 lift); финансируемый pong
adapter #1 — ручной хвост мейнтейнера (топ-ап DeepSeek), не код. Промоут цитат в
POSTS/LISTINGS/pin под wave3g-артефакты — агент #2 после приёмки, затем релиз 0.1.1
(отдельная задача; тег в WAVE-3g не создаётся, `npm publish` не выполнялся).

CI: pt0 run **48767328148** success (sha `d332411`). Финальный цикл (commit pt1–pt3 →
push dev → CI dev → ff main → CI main) — run ID фиксируются в финальном ответе волны
(отчёт коммитится до push по правилу push-handoff; doc-tip прогоны не правятся
доп-коммитом). Красный финальный CI = STOP без rerun-маскировки.
