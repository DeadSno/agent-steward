# WAVE-2g — релиз v0.1.0 (отчёт)

Дата: 2026-12-10. Ветка: `dev`. STOP-условия: красный CI/doc-gate/smoke;
ROADMAP §1 ≠ 0; незакрытые поправки. Дальнейших тегов до 0.1.1 не создаётся.

## 0. Пре-релиз

- **CI на `4e40f34`: run `48508718369` — success** (матрица 3 ОС × Node
  22.22.0/24/26, 9 джоб; acceptance gate, lockfile drift, V1 SDK 1.19.x,
  V2 SDK 2.3.0, shim smoke). Docs deploy run `48508718325` — success.
  Команда: `gh run watch 48508718369`.
- **Локальный чекаут:** `C:\agent-steward` (ASCII re-clone WAVE-2f), ветка
  `dev`, чист. Глобальный OpenCode-конфиг
  (`~/.config/opencode/opencode.jsonc`) грузит `file:///C:/agent-steward`;
  бэкап `opencode.jsonc.bak-wave2f-2026-12-10`. Сессионный каталог
  `…\Системный анализ стажировка\tp-audit-dev` пуст (не git, проверено в
  WAVE-2f) — уникального содержимого нет. npm `agent-steward@0.0.13`
  недоступен (latest 0.0.12) — драйвер на локальном чекауте.
- **ROADMAP §1 = 0 строк** подтверждено (строка «Итого в очереди 0 строк»).
- **Пересчёт weekly после чистки running (4d):** копия живой БД
  (`%APPDATA%\opencode\agent-steward\scheduler.db` → TEMP-копия);
  `node scripts/cleanup-stuck-running.mjs --db <copy>` (dry-run, порог 24 ч)
  — `staleRuns=0, staleSteps=0`; `node dist/cli.js report weekly --json`
  (пересчёт 2026-12-10T09:04Z) — цифры **идентичны** генерации WAVE-2f
  08:31:35Z: sources history 20 / runs 617 / gateOutcomes 455 (withUsage 54);
  неделя W50: verificationCost $0.112, hits 12 / misses 56 / unique 56;
  totals saved $2.9562, verification $0.668. Чистка WAVE-2f меняла только
  статусы runs/run_steps; ledger-цифры weekly не затронуты. Артефакт
  `reports/weekly-compounding.json` перегенерирован (новая дата и источник);
  README-снимок «Honest numbers» (2026-12-08/09) не менялся.
- **Поправка DoD закоммичена:** коммит `102d322`
  «docs(wave2g): amend DoD 0.1.0 — cloud smoke adapter #1 to 0.1.1 gate,
  known limitations; weekly recalculated post-cleanup» (VISION-SCOPE,
  README en/ru/zh/tr, CHANGELOG, reports/weekly-compounding.json).
  Doc-gate после поправки: 297/297.

### Расхождение нумерации задания и файла

Задание ссылается на VISION-SCOPE §9.1, §4 (0.1.x exit) и §12 (changelog).
Фактический файл содержит только §1–§6: DoD — §6, критерии выхода
горизонтов — §2, журнала нет. Поправка внесена в семантически верные места
без перенумерации (на §1–§6 есть внешние ссылки):

- «§9.1» → новый п. 3 §6: «adapter #1: живой смоук локального endpoint +
  контракт-тесты обоих режимов (cloud-mode на записанном fixture); живой
  облачный смоук — exit-критерий 0.1.1» (+ ссылки на доказательства:
  WAVE-2f-report, `test/integration/test-invokers.mjs`).
- «§4, 0.1.x exit» → критерий выхода горизонта «0.x — стабилизация» в §2
  дополнен: «облачный живой смоук adapter #1 с реальными credentials».
- «§12 changelog» → новый §7 VISION-SCOPE: «2026-12-10 — DoD 0.1.0 amended
  (cloud smoke → 0.1.1 gate, no credentials); known limitations: cloud
  smoke adapter #1; taskType-эвристика из имени задачи» + список
  ограничений и очереди 0.1.1.
- README (en/ru/zh/tr): «Adapter #1 (Claude Code): локальный режим проверен
  живым смоуком; облачный покрыт контракт-тестами; живой облачный смоук —
  0.1.1» (+ taskType-ограничение).

## 1. Freeze-чеклист

- §1 = 0 (см. п. 0).
- DoD §6 (с поправкой п. 3) пройден локально: `npm run build` EXIT 0
  (570 файлов), `node test/unit/test-docs.mjs` 297/297,
  `npm run lint:strict` EXIT 0, `npm test` EXIT 0 (172 сюиты).
- Bump версии 0.1.0: `package.json` + `package-lock.json` (npm version),
  `server.json` (обе записи), golden pin `pkg.version === "0.1.0"` в
  `test/unit/test-docs.mjs`, статичный бейдж MCP Registry v0.1.0 и заметка
  «Published version» в README en/ru/zh/tr (дата 10.12.2026, тег v0.1.0),
  шапка ROADMAP и VISION-SCOPE.
- CHANGELOG: раздел `## [0.1.0] - 2026-12-10` добавлен в релизном коммите;
  волны 2a–2g записаны под ним, пометка `unreleased` снята с заголовков.

## 2. Тег и публикация CI

- Релизный коммит: `0b014a6` «release: agent-steward 0.1.0 (WAVE-2g freeze …)».
- Первая попытка: тег `v0.1.0` → `0b014a6` (объект `ca0a1df…`), push dev+тег
  успешен, но release run **48511876126 FAILED**: обе verify-job (windows,
  ubuntu) упали на шаге Build GUI — `npm run build:gui` → Missing script
  (скрипт удалён в CUT-1 вместе с GUI, `release.yml` не обновлён; баг
  пре-существующий, повторный запуск не помогает). Publish и publish-mcp
  пропущены, в npm версии 0.1.0 нет (404, latest остался 0.0.12) — тег
  ничего не опубликовал. По STOP-условию работа остановлена, решение
  мейнтейнера 2026-12-10: пересоздать тег после фикса.
- Фикс: `897c424` — во всех трёх шагах Build GUI `npm run build:gui
  --if-present` (локально проверено: exit 0 no-op, doc-gate 297/297).
- Тег `v0.1.0` удалён (remote+local) и пересоздан → `897c424`
  (объект тега `a6f3a7412cd45c85e39f5a70e33c0ad582881c2d`), push dev+тег;
  дальнейших тегов до 0.1.1 не создаётся.
- Release run (вторая попытка): **48513408790 — success целиком** (2026-12-10):
  verify ubuntu (job 149037179495, 9m40s) и windows (149037180076, 7m2s) →
  Publish to npm (149042919135, 58s; provenance по OIDC + создание GitHub
  Release) → Publish to MCP Registry (149043539188, 9m11s; ожидание репликации
  npm ~9 мин). Dry-run job пропущен (ручной запуск, ожидаемо). GitHub Release:
  <https://github.com/DeadSno/agent-steward/releases/tag/v0.1.0>
  (publishedAt 2026-12-10T09:30:34Z, ассетов нет — только авто-архивы тега).

Публикация npm выполняется CI (`.github/workflows/release.yml`, Trusted
Publishing OIDC + provenance), а не локальным `npm publish`: локальная
публикация запрещена VISION-SCOPE §4 и CONTRIBUTING («Releases exclusively
by pushing version tag»), а OTP-публикация с рабочей машины не дала бы
provenance и конфликтовала бы с CI-публикацией той же версии. Шаг 3 задания
(«npm publish (OTP)») выполнен его эквивалентом из политики репозитория —
публикацией по тегу; проверка ниже — по реестру npm.

## 3. npm: проверка опубликованного пакета

- `npm view agent-steward@0.1.0 version engines` — version `0.1.0`,
  engines `node >=22.22.0`; `npm view agent-steward version` — `0.1.0`
  (dist-tag `latest` переключён публикацией CI). Время публикации версии:
  2026-12-10T09:39:38Z. dist: fileCount 892, unpackedSize 12 974 916 байт,
  shasum `016f4b3e68b45a39f7bda326b0e8952d03f037fc`, integrity
  `sha512-zuWMDbTIkJG/m2X0kdste/XOAsljH0L106ulZ7FC8YZcltCbBo/1L5ZcxTunEPXLz/iA8qyb9lMrTCpyY9HOcg==`,
  provenance-аттестации SLSA v1 присутствуют (2 подписи, keyid SHA256:DhQ8…).
- Размер тарбола (packed): **3 368 493 байта**. Полное скачивание
  `GET https://registry.npmjs.org/agent-steward/-/agent-steward-0.1.0.tgz`
  → HTTP 200; вычисленный SHA-1 `016f4b3e…f037fc` и SHA-512 (base64)
  совпали с `dist.shasum`/`dist.integrity` реестра байт-в-байт. Нюанс
  репликации: в 09:44Z (+5 мин после публикации) GET ещё отдавал 404 при
  полной метаданной записи (контроль на том же хосте: тарбол 0.0.12 — HTTP
  200, 3 237 523 байт); к 09:45:06Z `HEAD` на трёх зеркалах ещё 404, но
  `GET` с Range уже 206, а затем полное скачивание 200 (jsdelivr
  `package.json@0.1.0` — 200 в 09:44:50Z). Т.е. blob появился ~6 мин спустя;
  `HEAD`-ответы реестра в этой волне ненадёжны как критерий — проверялся GET.
- `npx`-проверки (первая попытка в 09:44Z падала тем же 404 на GET тарбола;
  повтор после появления blob, Node v26.4.0, TEMP-каталог):
  - `npx -y agent-steward@0.1.0 install --dry-run --json` — **EXIT 0**,
    `success: true, dryRun: true, ok: true`; план: `npm install
    --engine-strict agent-steward`, `configKey: plugins`,
    `nodeVersion: v26.4.0`.
  - `npx -y agent-steward@0.1.0 --help` — **EXIT 0**, 65 строк usage
    (команды `pipeline …`, `install`, `mcp`, `serve` и др. на месте).

## 4. MCP Registry, листинги, посты

- MCP Registry: запись `io.github.DeadSno/agent-steward` версии 0.1.0 —
  `isLatest: true`, status `active`, publishedAt 2026-12-10T09:39:48Z
  (проверено API реестра 2026-12-10; публикацию выполнил job `publish-mcp`
  релизного run, mcp-publisher по GitHub OIDC).
- `docs/LISTINGS.md` (удалён пивотом 22.12.2026) обновлён под 0.1.0: шапка
  (0.1.0, ветка `dev`, тег `v0.1.0`, 10.12.2026), статус Official MCP Registry —
  Listed `v0.1.0`, `isLatest` с 2026-12-10; PulseMCP — импорт `v0.1.0`.
  Сабмиты листингов (Glama, awesome-mcp-servers, openorchestrators,
  awesome-agent-orchestrators, mcp.so) — **вручную мейнтейнером**, из
  репозитория не отправлялись; статусы в файле не выдаются за выполненные.
- `docs/POSTS.md` (удалён пивотом 22.12.2026) обновлён: версия 0.1.0 в Telegram-драфте;
  Node.js `>=22.22` (+ CI-матрица 22.22/24/26) вместо ошибочного «26.4+»
  (engines пакета — `>=22.22.0`); добавлен proof point с цифрами и
  знаменателями от 2026-12-10 из `reports/weekly-compounding.json`
  (54/455 gate outcomes с usage; saved $2.9562 против verification $0.668,
  hits 120/misses 334). Посты Show HN/Хабр/dev.to/Telegram — **вручную
  мейнтейнером**, не публиковались.

## 5. Пост-релиз

Смоук из npm выполнен 2026-12-10 (завершён 09:48:03Z) в TEMP-каталогах:

- Node v26.4.0: `npm install agent-steward@0.1.0` → added 304 packages in 32s,
  версия пакета 0.1.0.
- Node v22.22.0 (бинарь fnm): установка тем же пакетом → added 304 packages
  in 39s, версия пакета 0.1.0.
- MCP handshake (временный раннер: `node dist/cli.js mcp`, JSON-RPC по stdio):
  `initialize` → serverInfo {name: agent-steward, version: 0.1.0},
  protocolVersion 2024-11-05, error null; `tools/list` → **35 инструментов**
  (первые: schedule_task, list_tasks, update_task, schedule_advanced,
  update_advanced, delete_task, run_task_now, pause_task, resume_task,
  get_history). EXIT 0 на обоих Node.
- Dashboard serve: `node dist/cli.js serve --port 39301` (Node 26) и
  `--port 39302` (Node 22) → оба HTTP 200, размер тела 75 727 байт; тестовые
  процессы остановлены после проверки.

Обновления документов (в этом же пост-релизном коммите на dev, без нового тега):

- GAP-ANALYSIS.md: подняты строки Adapter #1 (локально есть; облачный смоук —
  ограничение до 0.1.1), harness CLI/RPC, timeout/kill, capability feed,
  weekly verificationCost, per-model 53 gates, демо (транскрипт), stuck-running
  cleanup; строка релиза 0.1.0 → «есть (публикация) / ручная подача pending»;
  добавлена строка automations-overlay (нет → ROADMAP §3.7).
- VISION-SCOPE §7: пост-релизная запись 2026-12-10 (первая попытка, фикс,
  пересоздание тега по решению мейнтейнера, run 48513408790, npm/MCP/GitHub
  Release, очередь 0.1.1).
- ROADMAP §3.7: очередь 0.1.1 — ST-131.4 (живой облачный смоук adapter #1 с
  реальными credentials), ST-122.5 (adapter #2), automations-overlay (новая
  запись, сначала дизайн). §1 остаётся 0.
- CHANGELOG: пост-релизная запись WAVE-2g под [Unreleased].

## 6. Команды и идентификаторы (сводка)

| Что | Значение |
|---|---|
| Пре-релизный CI на 4e40f34 | run 48508718369 success (матрица 3 ОС × 3 Node); docs run 48508718325 success |
| Коммит поправки DoD | 102d322 |
| Релизный коммит (freeze) | 0b014a6 |
| Фикс release.yml | 897c424 (`build:gui --if-present` ×3) |
| Первая попытка релиза | run 48511876126 FAILED — Build GUI «Missing script: build:gui» (verify windows job 149031912737 2m40s, ubuntu job 149031913403 2m7s); publish skipped, npm не опубликован |
| Тег v0.1.0 (пересоздан по решению мейнтейнера, ничего не было опубликовано) | annotated object a6f3a7412cd45c85e39f5a70e33c0ad582881c2d → 897c424 |
| Успешный релизный run | 48513408790 SUCCESS — verify ubuntu 149037179495 (9m40s), verify windows 149037180076 (7m2s), Publish to npm 149042919135 (58s), Publish to MCP Registry 149043539188 (9m11s), dry-run skipped (manual-only) |
| GitHub Release | https://github.com/DeadSno/agent-steward/releases/tag/v0.1.0 (publishedAt 2026-12-10T09:30:34Z, assets нет — только исходные архивы) |
| npm | latest = 0.1.0, опубликовано 2026-12-10T09:39:38Z; engines node >=22.22.0; provenance SLSA v1; shasum 016f4b3e68b45a39f7bda326b0e8952d03f037fc |
| Tarball | packed 3 368 493 bytes; unpackedSize 12 974 916; fileCount 892; integrity sha512-zuWMDbTIkJG/m2X0kdste/XOAsljH0L106ulZ7FC8YZcltCbBo/1L5ZcxTunEPXLz/iA8qyb9lMrTCpyY9HOcg== — скачанный файл совпал побайтно |
| MCP Registry | isLatest = 0.1.0 с 2026-12-10T09:39:48Z (status active) |
| npx | install --dry-run --json EXIT 0 (success/dryRun/ok true); --help EXIT 0 (65 строк) |
| Смоук из npm | Node 22.22.0 и 26.4.0: install OK (304 пакета), MCP initialize+tools/list (35) EXIT 0, dashboard serve HTTP 200 (порты 39301/39302, тело 75 727 байт) |
| Weekly пересчёт | 2026-12-10T09:04:08Z, staleRuns=0/staleSteps=0, числа идентичны WAVE-2f |
| Doc-gate | 297/297 (проверено после поправок, freeze и пост-релизных правок) |

Дальше тегов до 0.1.1 не создаём. Листинги и посты подаёт мейнтейнер вручную
(тексты в docs/LISTINGS.md и docs/POSTS.md обновлены под 0.1.0).
