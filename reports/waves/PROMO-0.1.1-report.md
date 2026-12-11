# PROMO-0.1.1 — обновление цитат витрины под артефакты WAVE-3g

Ветка `dev` (handoff от #1), версия пакета `0.1.0` (без тегов, без `npm publish`,
без push в `main`). Зона: `docs/POSTS.md`, `docs/LISTINGS.md`,
`.github/DISCUSSIONS_PIN.md`, `.github/GOOD_FIRST_ISSUES.md` (pin/GFI-синхронизация),
свой тест `test/unit/test-docs.mjs`, этот отчёт.
Execution-слой, governance, `src/server.ts` API и чужие отчёты не тронуты;
незакоммиченная работа второго агента (`src/core/*`, `src/index.ts` — ST-141.3)
в коммит PROMO не входит и не изменялась.

## Run ID

- Мисиия WAVE-3g pt2 (end-to-end stall→cloud): run
  `e3ef6b2a-fe15-4869-bb75-b38b6e775b1e`
  (`reports/wave3g-stall-cloud-mission.json`: `success=true`, `gatePassed=true`,
  `cloudReached=true`, generatedAt `2026-12-11T11:48:01.161Z`).
- CI-вердикт per-SHA на коммит PROMO-0.1.1 (`concurrency` per-SHA без
  cancel-in-progress, WAVE-3g pt0): фиксируется в финальном ответе задачи по
  правилу push-handoff (отчёт коммитится до push; doc-tip доп-коммитом не правится).

## Таблица старых → новых цитат

| Что | Было (WAVE-3b/3d) | Стало (WAVE-3g) |
| --- | --- | --- |
| Net economy, артефакт | `reports/weekly-compounding.json` | `reports/wave3g-weekly-compounding.json` |
| Net economy, generatedAt | `2026-12-10T12:47:22.050Z` | `2026-12-11T11:48:15.856Z` |
| Net economy, окно ledger | 2026-10-19…2026-12-14 | 2026-10-19…2026-12-14 (без изменений) |
| Saved / verification / net | $2.9562 / $0.6720 / **$2.2842** | $2.9562 / $0.6740 / **$2.2822** (= saved − verification) |
| Hits / misses | 120 / 336 | 120 / 337 |
| Гейтов с usage | 54/459 | 54/462 |
| Routing, артефакт | `reports/wave3d-routing-lift.json` | `reports/wave3g-routing-lift.json` |
| Routing, generatedAt | `2026-12-11T04:50:00.820Z` | `2026-12-11T11:48:08.300Z` |
| Routing, окно | 2026-11-21…2026-12-10 | 2026-11-21T04:34:25.170Z…2026-12-11T11:48:01.160Z |
| Routing, знаменатель | 459 gate outcomes | 462 gate outcomes |
| Неделя W50 | 35/72 (0.4861) | 37/75 (0.4933) |
| Недели W47/W48/W49 | 6/6 (1.0000) / 76/192 (0.3958) / 68/189 (0.3598) | те же числа в wave3g-артефакте |
| Класс mission | 0/6 (0.0000) | 2/9 (0.2222) |
| Классы patch/read_only/triage | 18/18 (1.0000) / 13/17 (0.7647) / 4/18 (0.2222) | те же числа в wave3g-артефакте |
| Untyped legacy | 150/400 (0.3750) | те же числа в wave3g-артефакте |
| Escalation | 0/459; `attemptsToPass > 1` 0/459; аудит-решений 0 | **escalation 1/462** по аудит-решению `execution.escalation.decision` (target — миссия выше); `attemptsToPass > 1` 0/462 |
| Строк после пересборки capability_map | 0 из 459 (все предшествуют) | 7 из 462 |
| Mission end-to-end | не было | run `e3ef6b2a-fe15-4869-bb75-b38b6e775b1e`: локальная 9B ×3 timeout → cloud-ступень → hard-гейт пройден |
| Нарратив «гейт ловит баги облака» | не было | добавлен во все три текста со ссылкой на попытки 1–6 `reports/waves/WAVE-3g-report.md` |
| Funded pong adapter #1 | — | явно назван ручным хвостом мейнтейнера (топ-ап DeepSeek), не shipped-фактом |

Места правок: `docs/POSTS.md` (proof points, Telegram, pre-post check),
`docs/LISTINGS.md` (Measured proof, What not to claim, пороги каталогов),
`.github/DISCUSSIONS_PIN.md` (Проверяемые цифры), `.github/GOOD_FIRST_ISSUES.md`
(шапка синхронизации; canonical-путь evidence-сборки заменён ссылкой на
`EVIDENCE_ARTIFACTS` в `scripts/build-site.mjs` — сам путь сборки не тронут).

## Нарратив «гейт ловит баги облака» (попытки 1–6, WAVE-3g pt2)

- Попытка 1: лестница дошла до cloud, но cloud-ступень висела на открытом
  pipe-stdin миссионного пути — найден баг, из-за которого облако было
  недостижимо в принципе для stdin-читающих CLI.
- Попытки 2–5: честные локальные pass (эскалация не понадобилась).
- Попытка 6: лестница сработала как спроектирована; облако написало код с
  ошибками (затенение `const orders` → SyntaxError, `grandCount` по полю
  avgCents) — hard-гейт отклонил результат.
- Попытка 7 (run выше): та же задача + явная самопроверка `node check.mjs`
  внутри попытки — cloud-результат доведён до GATE-OK, миссионный гейт пройден.

## Пределы (сохранены)

- Lift-процент запрещён до переизмерения на финансируемом облаке: в текстах —
  «no lift percentage … until lift is remeasured on funded cloud» /
  «процента routing lift не заявляем»; escalation-lift не заявляется
  (1/462 по аудиту, `attemptsToPass > 1` 0/462, пост-rebuild строк всего 7).
- Mission-надёжность сверх записанного знаменателя не заявляется: цитируется
  только факт mission 2/9 из артефакта; один живой end-to-end проход прямо
  назван не ставкой надёжности.
- Funded pong adapter #1 — ручной хвост мейнтейнера (топ-ап DeepSeek):
  живой транспорт до endpoint через secrets-store доказан
  (`reports/probe-wave3g-cloud-smoke.json`), финансируемый `pong` — не код.

## Пороги каталогов — живой API на дату промоута (2026-12-11)

- `GET https://api.github.com/repos/DeadSno/agent-steward` (+ `gh repo view`):
  **5 звёзд**.
- andyrewlee/awesome-agent-orchestrators (минимум 5): ровно 5 — порог на
  минимуме, перепроверка в момент подачи обязательна (в `docs/LISTINGS.md`).
- openorchestrators.org (≥10 звёзд + собственный домен): 5 звёзд и домена нет —
  по-прежнему не подаётся, PR-пакет готов к моменту прохождения обоих условий.

## Проверки

- Числа воспроизводимы из артефактов (`python`-пересчёт): net
  $2.9562 − $0.6740 = $2.2822; 54/462; 120/337;
  routing window/недели/классы/escalation (`attemptsToPassGt1` 0/462,
  `auditDecisionRowsInCopy` 1, target `e3ef6b2a…`); mission
  `success/gatePassed/cloudReached=true`. Все цитируемые пути существуют.
- Устаревших цитат в `docs/POSTS.md`, `docs/LISTINGS.md`,
  `.github/DISCUSSIONS_PIN.md`, `.github/GOOD_FIRST_ISSUES.md` нет (grep по старым путям,
  generatedAt, $2.2842/$0.6720, 336, 459, 35/72, 0/6 — пусто).
- `node test/unit/test-docs.mjs` — **329/329** (блок WAVE-3f-prep заменён
  PROMO-0.1.1-гардами: wave3g-пути/generatedAt/окно/знаменатели, миссия,
  нарратив, отсутствие stale-цитат, pin/GFI-синхронизация).
- `node test/integration/test-workflows.mjs` — **259/259**.

Тег не создавался; `npm publish` не выполнялся; push только в `dev` после rebase.
