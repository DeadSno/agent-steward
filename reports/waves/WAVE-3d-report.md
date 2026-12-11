# WAVE-3d — routing proof, cloud smoke end-to-end (код), детерминизм CI

Дата: 2026-12-11. Ветка `dev`, версия 0.1.0. Без тегов, без `npm publish`.
STOP-правила соблюдены: повторы-до-зелёного методом приёмки не использовались,
красный CI не маскировался, живые результаты не заявляются там, где их нет.

Коммиты волны (dev): `66a8a5e` pt0 процесс · `b7e4f95` pt3 ST-140.1+F1-R2 ·
`133caf8` pt1 ST-135.3 · `02ab17b` pt2 код ST-131.4 · `b420a4c` pt2 P3 PATH-case.

## pt0 — процессные решения (`66a8a5e`)

- Решение мейнтейнера: приёмка ST-131.4 включает end-to-end stall→cloud —
  живую миссию на `ollama/mimo-v2.6:9b` при включённой ollama, завершённую
  cloud-ступенью и пройденным гейтом. Частичная приёмка F1-R (зонды
  `e46a9601`/`247c9400`: лестница доходит до cloud-attempt, но завершения
  с пройденным гейтом не наблюдалось) этой живой миссией не закрывается.
- Новая P2-строка ST-140.1 — детерминизм windows26 hardening-сюиты (pt3 ниже).
- F1-R2: регресс подтверждён поведенчески (`test-mission-run.mjs` через
  `runWrapperProcess`); именованный чек на путь с пробелами добавлен в pt3 и
  вскрыл остаточный дефект (ниже).
- Ручной хвост перечислен строками VISION-SCOPE §8 #10–#13 owner=maintainer:
  листинги (`docs/LISTINGS.md`), посты (`docs/POSTS.md`), pin Discussions
  (`.github/DISCUSSIONS_PIN.md` + фактический pin), DNS/GSC/IndexNow
  (`.github/SITE-OPS.md`, остаток ST-69.7).

## pt1 — ST-135.3 routing proof (A/B routing on/off в explore-бюджете)

Артефакт: `reports/wave3d-routing-lift.json`, `generatedAt`
2026-12-11T04:50:00.820Z, генератор `scripts/wave3d-routing-lift.mjs`
(требует `OPENCODE_SCHEDULER_DB=<копия живой БД>`). Выводы только из ledger
копии БД: 459 `gate_outcomes`, окно 2026-11-21…2026-12-10. Синтетики нет.

Недельная серия (≥4 недель) со знаменателями:

| Неделя | Гейтов (n) | firstPassRate | Эскалаций (attempts>1) |
|---|---|---|---|
| W47 | 6 | 1.0000 | 0 |
| W48 | 192 | 0.3958 | 0 |
| W49 | 189 | 0.3598 | 0 |
| W50 | 72 | 0.4861 | 0 |

По классам (typed-строки): triage 4/18 (0.2222), patch 18/18 (1.0),
read_only 13/17 (0.7647), mission 0/6; нетипизированные (null) 150/400
(0.375). `capability_map` на копии: mission→mimo-9b (406 runs / 150 passed),
patch→Qwen3-4B (18/18), read_only→Qwen3-4B (17/13), triage→Qwen3-4B (18/4).

A/B routing on/off (replay `routeStep` на копии, exploreBudget включён vs
выключен): capability-классы (mission/patch/read_only/triage) маршрутов не
меняют — bandit применяется только к explore-целям; explore-классы
расходятся честно: doc — `explore/no-data` (off) → `local` greedy (on);
build — `explore` (off) → `cloud` sample (on). Все ledger-строки
предшествуют rebuild карты (ST-135, `9a86ba6`): исходов «после» в ledger
ещё нет, поэтому lift first_pass «до/после rebuild» неизмерим на этих данных.

Честные ограничения (записаны в артефакте, не замаскированы):

- **Escalation lift неизмерим: 0 событий при знаменателе 459** (`attemptsToPass>1`
  — 0/459 во всех неделях и классах; audit-решений эскалации в копии 0 строк
  при retention audit_log). Синтетические знаменатели не выдумывались.
- Bandit-исходы ledger: greedy→patch 18/18, sample→read_only 13/17,
  greedy→triage 4/18 — но действие бандита детерминировано классом
  (FNV-1a хэш taskType), эффекты класса и действия неразделимы.

## pt2 — ST-131.4 cloud smoke (код готов; живая приёмка не достигнута)

Сделано в коде:

- `scripts/cloud-smoke.mjs`: живой смоук adapter #1 (`ClaudeCodeInvoker`)
  против настоящего облачного endpoint и adapter #2 (`CodexInvoker`, при
  наличии `OPENAI_API_KEY` и бинаря). Креды — env → secrets-store
  (`getSecret`), без plaintext в репозитории/артефактах/логах (scrub
  `redactSecretsInText` + литеральная замена). Семантика: нет кред —
  skipped-артефакт, exit 0; вызов упал — exit 1; pong + usage/cost в артефакте.
- CI job `cloud-smoke` в `.github/workflows/ci.yml`, gated by repo secret
  (`ANTHROPIC_API_KEY`/`OPENAI_API_KEY`): нет секрета — запись «SKIPPED» в
  логе + always()-артефакт `reports/probe-wave3d-cloud-smoke.json`, job
  зелёный; с секретом — живой смоук. Проверки ST-131.4 в
  `test/integration/test-workflows.mjs` (258/258 локально).
- Фикстуры облачного режима — записанный контракт в
  `test/integration/test-invokers.mjs` (ST-131.3; Codex parity ST-133.2).

Живой локальный прогон (2026-12-11T04:52:43Z,
`reports/probe-wave3d-cloud-smoke.json`): креды из copy secrets-store
(DeepSeek-ключ, Anthropic-совместимый endpoint
`https://api.deepseek.com/anthropic`, модель `deepseek-chat`) — endpoint,
контракт и путь secrets-store работают; вызов отклонён аккаунтом:
`402 Insufficient Balance` (request_id
`9fc0a56e-0b5e-45cf-bb3a-8c0dcd77d174`), баланс DeepSeek $0.00
(`is_available=false`). Codex — skipped-record (нет ключа, нет бинаря).

Credential landscape исчерпан проверкой (только наличие/имена, значения не
печатались): process/User env — пусто; живой secrets-store — пуст;
`opencode.db` credential — только DeepSeek (баланс $0); `opencode-next.db` —
пусто; Claude Code — не залогинен (`no_credential`); `~/.codex/auth.json` —
нет; `gh secret list` — только `NPM_TOKEN`. Финансируемого облачного ключа
на машине нет.

Решение мейнтейнера 2026-12-11 (ответ на вопрос о месте ключа): «пока без
живой миссии». Следовательно живая stall→cloud миссия на 9B с пройденным
гейтом НЕ выполнена, приёмка ST-131.4 по pt0 НЕ заявлена, строка ST-131.4
остаётся открытой в очереди 0.1.1 (очередь код-строк ≠ 0 — честно).
Пополнение баланса/ключа — ручной хвост, owner=maintainer (раздел ниже);
после появления ключа: seed только в copy secrets-store → перепрогон
`scripts/cloud-smoke.mjs` → живая миссия 9B на копии БД → гейт.

## pt3 — ST-140.1: детерминизм windows26 hardening-сюиты, остаток F1-R2

Корень (замерен, не угадан): в зондах ST-63.6 (`test-execution-hardening.mjs`)
бюджет задачи тратится цепочкой cmd→PowerShell→recorder ДО запуска агента
(гейт «elapsed ≥ TimeoutSeconds до агента» в ps-wrapper), и 60-секундного
лимита negative/tool-call/negated зондов под параллельной нагрузкой CI не
хватало; timeout-запись неотличима от зависания реального агента (CI run
48544718369, windows/Node 26: 62221 мс, токены 375 — шёл реальный opencode).
Гипотеза CRLF в `pinFakeAgent` опровергнута: `writeWrapperCmd` пишет строки
через `\r\n`.

Замер: до фикса локально (windows/Node 26.4.0, ненагруженная машина) —
1/1 PASS за 73,2 с: флейк нагрузочный (CI `test:parallel`), локально не
воспроизводится. После фикса — 2/2 PASS (~71,8/71,9 с). Повторы-до-зелёного
методом приёмки не использовались; итоговая приёмка ST-140.1 — полный CI
на финальном tip (windows/Node 26 job), см. раздел CI ниже.

Фикс (`b7e4f95`, только тест + два spawn-сайта продукта): паритет таймаутов
180 во всём блоке ST-63.6 (positive уже был 180 после Node24-флейка);
`pinFakeAgent` заменяет чужое присвоение `AGENT_COMMAND_PATH` вместо молчаливого
выхода и fail-fast бросает, если fake не зафиксирован; регресс ST-140.1 —
pin в обёртке и fake-агент вызван ровно один раз на каждый из четырёх зондов
(counter-файл). Поднятие таймаута здесь не маскировка: counter-доказательство
различает «реальный агент завис» от «цепочка не дошла до агента».

Остаток F1-R2: именованный регресс в `test-mission-run.mjs` (обёртка в
каталоге с пробелами) вскрыл, что `/s` в спауне `5749cbd` снимал кавычки
Node, и cmd резал путь по пробелу. Эмпирическая матрица вариантов спауна на
живом .cmd (с пробелами и без): сырой путь с `/d /c` — единственный
проходящий оба случая. Исправлено в `src/core/mission.ts`
(`runWrapperProcess`) и `src/index.ts` (`startWrapperDirectly`);
`src/core/opencode-cli.ts` (`/d /s /c` + целая командная строка) — другая
форма, не тронут (проверено).

P3-фикс pt2 (`b420a4c`): plain-object spread env на Windows несёт ключ
`Path`, не `PATH`; резолверы claude/codex в `src/invokers/agent-invoker.ts`
читали только `env.PATH` → голое `"claude"` → ENOENT (поймано живым
cloud-smoke). Fallback `env.PATH ?? env.Path` в обоих; регресс в
`test-invokers.mjs` (23/23).

## Находки (классификация)

- Остаток F1-R2 (P1, закрыт `b7e4f95`): spawn обёртки с `/s` ломал пути с пробелами — `src/core/mission.ts`, `src/index.ts`; проверка `test-mission-run.mjs` F1-R2-чек. Действие: выполнено.
- ST-140.1 (P2, частично закрыта: ST-63.6-часть доказана в CI-логе main run 48719766622 — pin+counter OK; сюита целиком недетерминирована): windows26 hardening timeout до агента — `test/integration/test-execution-hardening.mjs`; проверка: counter/pin регрессы OK в CI, но тот же tip `ff01213` дал dev success / main failure (Success-блок, 60 с). Действие: ST-63.6 закрыта; остаток сюиты — ST-140.2.
- ST-140.2 (P2, открыта, follow-up WAVE-3d): остальные 60-секундные зонды hardening-сюиты (Success/QA-PORT-5 блок: «успешный запуск», after-скрипт, postFlight) под параллельной нагрузкой windows/Node 26 — тот же корень (бюджет до агента), `test-execution-hardening.mjs`; проверка: counter-proof по блокам + полный CI без повторов. Действие: паритет бюджетов/замер по блокам отдельной волной.
- PATH-case резолверов (P3, закрыт `b420a4c`): `env.PATH` без fallback — `src/invokers/agent-invoker.ts`; проверка `test-invokers.mjs`. Действие: выполнено.
- Audit retention (P3, открыта): в копии живой БД 0 строк `execution.escalation.decision` при 459 гейтах — lift по эскалациям неизмерим не только по attempts, но и по аудиту. Действие: снапшот эскалаций в weekly-артефакт или увеличение retention (отдельная задача, не блокирует 0.1.1).
- ST-131.4 live (P1 по приёмке pt0, НЕ продукт-баг): нет финансируемого облачного ключа (баланс DeepSeek $0, иных кред нет). Действие: owner=maintainer — пополнить/добавить ключ (ручной хвост); кодовая часть готова.

## Очередь и ручной хвост

Открытая кодовая очередь 0.1.1 после WAVE-3d: **ST-131.4** (только живая
часть: финансируемый ключ → смоук → stall→cloud миссия на 9B гейтом) и
**ST-140.2** (детерминизм hardening-сюиты: CI main run 48719766622 красный
при зелёном dev run 48718265811 на том же sha). ST-135.3 закрыт pt1;
ST-140.1 закрыта по ST-63.6-части. Итого код-строк ≠ 0: ST-131.4-live —
ручной триггер по ключу (owner=maintainer); ST-140.2 — кодовая follow-up.

Ручной хвост (owner=maintainer, VISION-SCOPE §8 #10–#13 + новый):

- Листинги — `docs/LISTINGS.md`.
- Посты — `docs/POSTS.md`.
- Pin в Discussions — `.github/DISCUSSIONS_PIN.md` + фактический pin.
- DNS/GSC/IndexNow — `.github/SITE-OPS.md` (ручной остаток ST-69.7).
- Финансируемый облачный ключ для ST-131.4-live (DeepSeek баланс или
  `ANTHROPIC_API_KEY`/`OPENAI_API_KEY` repo secret) — разблокирует живую
  миссию и CI cloud-smoke живым путём.

## Проверки

- `test-workflows.mjs` 258/258; `test-invokers.mjs` 23/23;
  `test-execution-hardening.mjs` PASS ×2 после фикса; `lint:strict` OK;
  doc-gate — см. финальный прогон ниже.
- Полный `npm test` (серийный): **EXIT 0** (2026-12-11, локально windows/Node 26.4.0;
  гейт перед коммитом governance-синка — повторный doc-gate/daygate ниже).
- Полный CI (dev + main, run ID): см. раздел ниже — dev success / main
  failure на одном tip, без rerun.

## CI на финальном tip

Tip `ff01213` (attempt 1 в обеих ветках, rerun не выполнялся):
- dev: run **48718265811** — success, 15/15 jobs (вкл. windows-latest/Node 26
  и gated cloud-smoke).
- main: run **48719766622** — **failure**: job windows-latest/Node 26
  (149763034540), сюита `test-execution-hardening.mjs` (159,7 с): блок
  Success/QA-PORT-5 — «Таймаут задачи (60 с) до выполнения хука» (Exec
  Hardening Success, exit 124) + каскад afterscript/postFlight; проверки
  ST-63.6/ST-140.1 в том же логе — OK (pin присутствует, fake вызван ровно
  1 раз по всем четырём зондам). Остальные 14 jobs — success (вкл. gated
  cloud-smoke).
Тот же sha зелёный на dev и красный на main — прямое свидетельство
недетерминизма сюиты под нагрузкой; ST-140.1 НЕ закрыта на уровне сюиты
(закрыта только ST-63.6-часть), зарегистрирован follow-up ST-140.2.
По STOP-правилу волны rerun-до-зелёного не выполнялся. Run ID этого
docs-tip фиксируются финальным ответом исполнителя, не очередным коммитом.
