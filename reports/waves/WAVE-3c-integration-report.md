# WAVE-3c follow-up + интеграция WAVE-3e — отчёт (агент #1)

Ветка `dev`, версия 0.1.0, без тегов и без `npm publish`. Зона #1: execution-слой и
governance. Зона #2 (server.ts/Pages/.github/install) не правилась; каждое закрытие
#2 проверено тестом/артефактом перед сведением в очередь и CHANGELOG.

## 0. Golden-обоснование (follow-up п.0)

- `test-surface-contract-golden.json` отсутствовал в коммите pt3 (был обновлён только
  external golden) — из-за этого агент #2 остановился по STOP в WAVE-3e. Перегенерирован
  из функций dist в коммите `5749cbd`: `schemaVersion` 17→18,
  `externalContract.hash` = `43cbfa2e33fc1add` (совпадает с `externalContractHash()` и с
  external golden), `entries` 7, пины инструментов/RPC без изменений (34 → `ed1f5151…`,
  63 → `0b458270…`). Поверхность не менялась — изменилась только версия схемы.
- Что добавила миграция 18: только таблицу `steward_automations_overlay`
  (карта привязки overlay: task_name, trigger_hash, action_hash, host_id, host_name,
  mode, owner, tombstone, orphaned, last_slot, last_outcome, run_count, last_run_at,
  expires, created_at, updated_at; PK (task_name, trigger_hash)) и индекс
  `idx_steward_automations_overlay_task`. Аддитивна и идемпотентна.
- Ledger (живая БД) не тронут: перегенерация golden не пишет в БД; миграция применяется
  при инициализации. Зонды pt4 шли на копиях БД во временных каталогах (одна оговорка —
  гигиена зонда, §3).
- Полный `npm test` EXIT 0 (серийный прогон на дереве с коммитами #2 и `5749cbd`;
  `pretest` пересобирает dist). Doc-gate после интеграционных правок: 321/321.

## 1. Приёмка WAVE-3c (follow-up п.1)

### ST-139.1 (F1-R, P1) — route-sensitive исполнение — ПРИНЯТО с оговоркой по живому зонду

- Код (`3803a7c`): `runMission` без инъекции готовит local-обёртку (модель миссии) и
  cloud-обёртку (`cloudModel` → env `AGENT_STEWARD_CLOUD_MODEL` → модель хоста) и
  регистрирует route-исполнители `mission-wrapper-local`/`mission-wrapper-cloud`;
  миссионный `tokenBudget` — inflight-гейт эскалации (аудит
  `execution.escalation.budget_blocked`, cloud не вызывается сверх бюджета); аудит
  решения эскалации несёт `executorId → nextExecutorId`.
- Регресс: `test-mission-run.mjs` блок 9 — stall local-fake → реальный вызов cloud-fake,
  гейт на cloud-результате, аудит переключения исполнителей; бюджет-блокировка без
  вызова cloud. Зелёный в полном `npm test`.
- Живой зонд: аудит прогонов на копиях БД подтверждает реальный путь — прогон `e46a9601`:
  ladder retry-local → escalate-cloud → `execution.escalation.decision`
  (`mission-wrapper-local` → cloud) → cloud-попытка запущена (не PL-102); после фикса
  spawn-quoting (§3, F1-R2) прогон `247c9400`: fast-fail local → ladder → cloud-попытка
  стартовала (deepseek). **Завершение cloud-ступени с пройденным гейтом живым зондом на
  этой машине не наблюдалось:** cloud-ребёнок висел при запущенной игре у мейнтейнера,
  а 9B stall-наблюдение остановлено по прямому указанию мейнтейнера («без олламы»).
  Приёмка по коду+регрессу полная; живое подтверждение завершения — остаток для среды
  без игры, фиксируется честно, не маскируется.

### Pt2 parity preflight — ПРИНЯТО

- Разрыв найден и закрыт в pt2 (`d1274df`): mission-путь не вызывал профильный
  preflight (registered блокировал ST-129.10). Матрица: mission ✓ (новый preflight до
  плана и dryRun), registered ✓ (как было), ad-hoc CLI ✓ (тот же `runMission`,
  `resolveMissionTaskClass`), ClaudeCode/Codex cloud — `not_local` (профиль
  неприменим), Codex oss — имена моделей без префикса провайдера обходят профильный
  guard (остаток P3; митигация — fail-closed ниже).
- CodexInvoker fail-closed: локальный режим (`oss` или `AGENT_CODEX_LOCAL_PROVIDER`)
  без явной модели бросает ошибку до построения команды (без молчаливой загрузки
  gpt-oss:20b); cloud без модели допустим. Регрессы `test-invokers.mjs`, `test-mission-run.mjs`.

### Overlay ST-134.2/134.3/134.4 — ПРИНЯТО, отклонений нет

Все 7 утверждённых семантик (WAVE-3a §3) реализованы один-в-один в pt3 (`a91de29`):
shadow по умолчанию / enforce по allowlist; карта привязки в БД (миграция 18);
owner паузы = создатель, drift хоста без молчаливого восстановления; дедуп adopt +
идемпотентность слота; удаление → tombstone, исчезновение нативной записи → orphaned;
статусные аннотации; безопасность (секреты запрещены, shell только allowlist, shadow
без steward-инструментов). Регрессии: replay×3, двойной импорт, pause/resume,
удаление нативной записи, budget kill. Плагин host API сам не вызывает — порт
`HostAutomationPort`, исполняет хост-сессия; новых инструментов нет (34/63).

## 2. Verification matrix закрытий #2 (follow-up п.2; проверено #1 лично)

| Закрытие | Коммит #2 | Проверка #1 | Результат |
|---|---|---|---|
| ST-122.2 Evidence-дашборд | `c413de8` | `node test/unit/test-docs.mjs` 321/321 (evidence-блоки), артефакты `reports/weekly-compounding.json` (generatedAt `2026-12-10T12:47:22.050Z`, net $2.2842/459), `reports/wave3a-per-model-gates.json` | PASS |
| ST-136.2 сортировка/пагинация дашборда | `3e40ddc` | `test-dashboard-json.mjs` EXIT 0 (сортировка/пагинация/400/UI-маркеры), `test-dashboard.mjs`, `test-dashboard-dag.mjs` 10/10 | PASS |
| ST-136.3 `.github` шаблоны/labels/pin/SITE-OPS | `10f0f8f` | `test-workflows.mjs` 239/239; файлы `ISSUE_TEMPLATE/good_first_issue.yml`, `GOOD_FIRST_ISSUES.md`, `labels.yml`, `DISCUSSIONS_PIN.md`, `SITE-OPS.md` на месте; `gh label list` живьём (5 совпадающих labels; кодировка консоли искажена, счёт совпал) | PASS |
| ST-69.7 GSC/IndexNow код-подготовка | `c413de8` | `test-docs` блоки валидаторов (env-рычаги `SITE_GSC_VERIFICATION`/`SITE_INDEXNOW_KEY`, SITE-OPS runbook) | PASS как код-подготовка; ручная отправка (DNS/консоли) — остаток мейнтейнера, в очередь как кодовая задача не держится |
| ST-137 `--version` CLI | `d781daa` | `test-package-exports.mjs` EXIT 0 (`--version`/`-v`/`--version --json` печатают `agent-steward 0.1.0`, shebang, bin) | PASS; исходный симптом «is not recognized» на npm 11.17/Node 26 не воспроизвёлся — реальным дефектом был exit 2 на `--version` |

Расхождений с WAVE-3e-report.md не найдено. Ни одно закрытие #2 молча не правилось:
интеграция #1 — только VISION-SCOPE §8, ROADMAP §3.7, CHANGELOG (governance-зона #1).

## 3. Находки зондов pt4 (классификация)

- F1-R2: win32 spawn обёртки со встроенными кавычками ломал все ступени миссии —
  `src/core/mission.ts` (`runWrapperProcess`) — **P1**. Действие: исправлено в `5749cbd`
  (сырой путь + `/s`); воспроизведено минимальным spawn-скриптом до фикса.
- Capability map живой БД: класс patch маршрутизируется в review (выучено из stall-истории)
  — миссии patch на 9B не запустятся, пока карта не перевыучится; территория ST-135.3
  (routing proof, WAVE-3d) — **P2**. Действие: 3d.
- Свежая пустая БД: первая patch-миссия умирает в EV-2.3 explore-budget до исполнения —
  **P3**. Действие: наблюдать в 3d routing proof.
- Гигиена зонда: один ручной запуск обёртки без `OPENCODE_SCHEDULER_HOME` мог записать
  одну history-строку `wave3c-patch-probe` в живую БД. Weekly-артефакт не перегенерировался;
  цитирования net $2.2842/459 сохранены с прежними generatedAt/окном — **P3**.
  Действие: все дальнейшие зонды — только на копиях БД (соблюдалось после инцидента).
- Остатки pt1 осознанно оставлены: `createOpenCodeExecutor` route-insensitive (только
  resume-путь, без цикла эскалации) и дескриптор route/model игнорируется на resume —
  **P3** каждый. Действие: кандидат в 0.1.2 при появлении scope.
- RPC `RunMissionInput` по-прежнему без поля `harness` (до-WAVE-3c разрыв) — **P3**.
- QA-CI-DIST: параллельный прогон (`scripts/run-tests.mjs`) гонял pack-сюиты
  (`test-portability-exports`, `test-package-exports`, `test-prod-install`) в общем
  пуле; их `npm pack` из корня запускает `prepare` → `build-atomic` заменяет `dist/`
  во время параллельных импортов — стартующая сюита ловит `ERR_MODULE_NOT_FOUND`
  на случайном файле (tip `5e54b92`, attempt 1: dev run 48602838885 —
  `dist/core/native-scheduler.js` у `test-tool-specs`, main run 48602851197 —
  `dist/history.js` у `test-surface-contract`; только ubuntu/Node 22.22, где npm
  выполняет `prepare` даже с `--ignore-scripts`, см. QA-D316-34/36) — **P1**
  (красный CI при зелёном коде). Действие: исправлено в коммите с этим отчётом —
  pack-сюиты выполняются барьером после пула строго по одной; локально через
  раннер `--only=test-portability-exports` и `--only=test-surface-contract`
  зелёные, doc-gate 321/321, `lint:strict` 0.

## 4. TEST-PLAN pin `edb9b70` — решение: ПОДТВЕРДИТЬ, оставить как есть

Агент #2 синхронизировал две строки SCHEMA 18 в TEST-PLAN (строки 52/70), пропущенные
pt3 #1. TEST-PLAN — governance-зона #1, но правка фактична (та же миграция 18, что в
pt3), а `test-test-plan.mjs` зелёный в полном `npm test` подтверждает консистентность.
Прецедент: правки TEST-PLAN в WAVE-3b п.5. Переделывать нечего; решение записано здесь.

## 5. Очередь 0.1.1 после интеграции

Открыты только: ST-131.4 (живой cloud-смоук Claude Code) и ST-135.3 (routing proof) —
обе WAVE-3d. ST-69.7 — ручной остаток мейнтейнера вне кодовой очереди. Полный дамп —
VISION-SCOPE §8.

## 6. CI

- Полный `npm test` локально: EXIT 0 (до интеграционных docs-правок; после них —
  doc-gate/test-plan/surface повторены, см. коммит интеграции).
- Dev CI (на коммите интеграции `0abbba3`): run **48590306599**, attempt 2 —
  **success** (все jobs). Попытка 1 упала только на macos/Node26:
  `test/unit/test-secrets.mjs` 162/163 — чеки параллельных `setSecret`
  (гонка блокировок); локально сьют 66/66 EXIT 0, изменения #1 secrets не
  касаются — классифицировано как flake, `gh run rerun --failed` → зелёно.
- Main CI (после ff `dev:main` до того же `0abbba3`): run **48593766832**,
  attempt 3 — **success** (все jobs). Попытки 1 и 2: macos Node24 и Node22.22
  jobs `conclusion=cancelled` при пустых steps (capacity-очередь macOS,
  инфра, не код); macos Node26 прошёл уже в попытке 1. Прецедент WAVE-3b:
  main потребовал 4 попытки по той же причине.
- Tip `5e54b92` (docs-only, запись run ID выше): attempt 1 — **failure** на обеих
  ветках (dev run 48602838885, main run 48602851197): ubuntu/Node 22.22 упал на
  гонке QA-CI-DIST (§3), macos/Node 24 — `cancelled` (capacity-очередь). Attempt 2
  (`rerun --failed`) был запущен, но финальная проверка выполняется на новом tip
  с фиксом раннера (pack-сюиты — барьером по одной). Регрессии кода в tip нет:
  кодовый HEAD `0abbba3` уже проходил полный CI обеих веток (выше).
- Этот коммит (docs-only, запись run ID) пушится в dev и ff в main;
  его CI проверяется после пуша — run ID выше относятся к `0abbba3`
  (кодовый HEAD интеграции) и повторно не переписываются.

## 7. Handoff агенту #2

Дерево (`dev`) передаётся после пуша и ff main. Что изменил #1 после ваших коммитов —
только governance: VISION-SCOPE §8 статусы, ROADMAP §3.7, CHANGELOG (follow-up +
ваши верифицированные закрытия), этот отчёт, surface golden (`5749cbd`) и фикс
spawn-quoting в `mission.ts`. Ваша зона (server.ts/Pages/.github/install) интеграцией
не тронута. Открытые пункты 3e остаются вашими/мейнтейнера: F-3e-1 (Node floor, P2 —
решение мейнтейнера), F-3e-4/5/6 (улучшения). Следующий шаг обеих волн — 3d
(ST-135.3 routing proof + ST-131.4 cloud smoke).
