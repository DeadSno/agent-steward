# WAVE-3e — evidence-дашборд, сортировка/пагинация, good first issues, домен/GSC/IndexNow, npx-shim

Дата: 2026-12-10 · ветка `dev` · версия **0.1.0** · **без тегов и без `npm publish`** (HEAD остаётся на `0.1.0`).
Агент #2 (параллельно WAVE-3c агента #3 и владению #1). Закрытия строк ST-122.2 / ST-136.2 / ST-136.3 / ST-69.7 / ST-137 фиксируются только здесь; интеграцию очереди делает #1.
Коммиты волны: `3e40ddc` (ST-136.2), `c413de8` (ST-122.2 + ST-69.7), `10f0f8f` (ST-136.3), `d781daa` (ST-137), `edb9b70` (TEST-PLAN sync SCHEMA_VERSION 18, см. F-3e-7), этот отчёт.

**STOP применён перед push** (чужой блокер, §8): `npm test` красный ровно на одной сюите — `test-surface-contract.mjs` — из-за не перегенерированного владельцем (WAVE-3c pt3 / #1) golden `test-surface-contract-golden.json` под миграцию 18. Goldens в запретной зоне агента #2, поэтому push не выполнялся: публикация локального dev (с коммитами 3c pt0–pt3 поверх origin) дала бы красный CI не по моим изменениям. Все остальные гейты волны зелёны (см. §7); маскированных падений нет, steward-миссии не запускались.

## 1. ST-122.2: evidence-дашборд на Pages

**Что сделано** (`scripts/build-site.mjs`, коммит `c413de8`): страница `en/evidence.html` (как `install.html` — только EN, Dataset JSON-LD) генерируется исключительно из артефактов `reports/weekly-compounding.json` и `reports/wave3a-per-model-gates.json`:

- weekly-серия со знаменателями: `First-pass rate` всегда вида `NN.N% (signals/gates)`; неделя с нулевым знаменателем — `— (нет данных)` и `— (0/0)`, а не 0%. Колонки: неделя, runs (local/cloud), first-pass, signals/gates, saved, verification, net; строка «Итого» из totals артефакта (cloud выводится `runs − localRuns`, т.к. в totals поля нет).
- per-model таблица: модель (+ классы задач), gates, pass, fail, other, pass-rate `pass/gates`, tokens, cost; итого по totals.
- методика saved/net/verification: saved = tokens/1000 × `referenceCostPer1kTokensUsd` из артефакта (только прогоны с usage и без записанной цены, ledger = runs + gate_outcomes), verification = уникальные проверки окна (hits/misses из артефакта), net = saved − spent − verification; ссылки на `en/savings.html` и `docs/SAVINGS.md`.
- ссылки на оба артефакта на GitHub с `generatedAt` каждого; окно ledger (from/to/runs/gateOutcomes) из `sources.ledgerConsistency`; warnings артефакта выводятся на страницу.
- честный отказ: `loadEvidenceArtifacts()` падает при отсутствующем/непарсящемся артефакте, отсутствии `generatedAt`, `report.points[]`, `totals` или `models[]` — сборка падает вместо устаревших цифр. Имена моделей экранируются (`escapeHtml`).

**Регрессы** (appendix в существующей сюите `test/unit/test-docs.mjs`, новых файлов сюит не создавалось — счётчики не трогались): загрузка артефактов; оба generatedAt и ссылки; цифры сверяются с артефактом вычислением (не хардкод); нулевой знаменатель → «нет данных»; методика на месте; XSS-фикстура (`<script>` в имени модели экранируется); артефакт без generatedAt → throw; отсутствующий артефакт → throw; `buildSite` публикует `en/evidence.html` с Dataset JSON-LD; `llms.txt` перечисляет страницу; smoke-цикл `pages.yml` теперь включает `en/evidence.html`.

**Живая проверка:** `npm run docs:build` EXIT 0 (67 HTML-страниц); в `site/en/evidence.html` присутствуют `2026-W50`, `50.0% (70/70)`, `2 cloud`, `40.3% (185/459)`, generatedAt `2026-12-10T12:47:22.050Z` (weekly-compounding) и `2026-12-10T12:49:01.594Z` (per-model).

## 2. ST-136.2: сортировка колонок + пагинация истории в дашборде

**Сервер** (`src/server.ts`, коммит `3e40ddc`, RPC-контракт не тронут — это локальный HTTP-дашборд):
- `GET /api/history`: новые параметры `sort`/`sortBy` ∈ {startedAt, taskName, status, durationMs, model, tokens, costUsd} (default `startedAt`), `order` asc|desc (default `desc`), `page` (1-based) и `offset` (приоритетнее page). Ответ сохраняет `{records,total,limit}` и добавляет `{page,pages,offset,hasMore,sort,order}`. Невалидные sort/order/page/offset → 400 JSON `{error}` со списком допустимых полей.
- Попутно исправлен потолок 200: раньше эндпоинт звал `loadHistory()` без аргументов (max 200 записей до фильтров); теперь грузит `loadHistory(undefined,10000,undefined,0)`, затем существующие фильтры task/status/skipReason, сортировку и срез страницы.
- Чистый экспортируемый `sortHistoryRecords()` (+ `HISTORY_SORT_FIELDS`): стабильная сортировка, отсутствующие значения — всегда в хвосте в обоих направлениях, строки сравниваются без регистра, время — через `Date.parse`.

**UI** (inline-JS в `renderPage`): toggle «показать все» заменён серверной пагинацией: кнопки сортировки колонок истории (Время/Задача/Статус/Длительность/Модель/Токены/Цена, ↑/↓, повторный клик меняет направление), prev/next, «Страница X из Y · всего N», селектор размера страницы 10/25/50; 5-секундный refresh сохраняет состояние, страница за пределами выборки сама откатывается к последней. Таблица задач: кликабельные заголовки sorting Имя/Статус/Workspace/Модель/Приоритет (client-side по копии массива; matrix-клоны как раньше рисуются под родителями — соседство не ломается). Cron/Зависимости/Метрики/Действия некликабельны сознательно (см. находку F-3e-4).

**Регрессы** (appendix в `test/integration/test-dashboard-json.mjs`): юнит-сортировка (nulls-last в обе стороны, asc по имени, без мутации), HTTP: duration asc/desc, алиас `sortBy`, сортировка по токенам/модели с nulls-last на сиде gamma-записей, `page=2&limit=2` метаданные, `offset`, страница за пределами, сочетание фильтра с пагинацией, четыре 400-кейса, UI-маркеры (data-hsort, селектор, prev/next, data-tsort, отсутствие `history-toggle`). Существующие ассерты (фильтры, лимиты, summary) сохранены; тест явно сдвигает metrics-снапшот после вставки gamma-записей.

**HTTP-смоуки (живые):** `test-dashboard-json.mjs` EXIT 0 (серверы на портах 4340/4350/4360/4370, все ST-136.2-проверки OK), `test-dashboard.mjs` EXIT 0, `test-dashboard-dag.mjs` EXIT 0 (10/10).

## 3. ST-136.3: good first issues, лейблы/шаблоны, pin-пост

**Готово в репозитории** (коммит `10f0f8f`; `.github/*.md` не попадает в сборку сайта):
- `.github/ISSUE_TEMPLATE/good_first_issue.yml`: шаблон с лейблами `good first issue` + `help wanted`, полями «Проблема / Воспроизведение / Ожидаемое поведение / Критерии готовности / Предполагаемые файлы / Как проверить».
- `.github/GOOD_FIRST_ISSUES.md`: 4 готовых к публикации черновика (у каждого — заголовок, лейблы, воспроизведение, ожидание, критерии готовности, файлы, команда проверки): (1) FAQ по npx-Windows troubleshooting (en/ru/zh); (2) сортировка колонки Cron в дашборде; (3) трёхсторонний Node floor (см. F-3e-1); (4) `<lastmod>` у `en/evidence.html` в sitemap из generatedAt артефакта. Публичные issue НЕ создавались — публикация вручную мейнтейнером (команды `gh issue create` приведены в файле).
- `.github/labels.yml`: декларативный набор; `good first issue` (#7057ff) и `help wanted` (#008672) сверены через `gh label list`. Три новых area-лейбла **созданы вживую** в ходе волны (`gh label create --force`: `area:dashboard` #1d76db, `area:site` #0e8a16, `area:install` #fbca04) и подтверждены повторным `gh label list`.
- `.github/DISCUSSIONS_PIN.md`: текст pin-поста (быстрый старт, куда писать, evidence-дашборд, правила). **Публикация не автоматизирована** — заголовок файла прямо говорит «публикуется мейнтейнером вручную» (Announcements → Pin).

**Регрессы** (`test-docs.mjs`, блок ST-136.3): шаблон несёт лейблы и поля repro/критериев; 3–5 черновиков с repro и критериями, все три area-лейбла упомянуты; `labels.yml` объявляет area-лейблы и команды `gh label create`; pin-пост содержит ручную публикацию + good first issue + evidence.html.

## 4. ST-69.7: домен / GSC / IndexNow (подготовка; сабмит — вручную)

**Уже было** (проверено и не сломано): нормализация CNAME (понижение регистра, точка на конце, запрет схемы/пути — ASCII/punycode `xn--`), нормализация base (только http(s)), мета/OG/hreflang/JSON-LD, sitemap/robots/llms, копирование `deploy-verification/`, переменные `SITE_BASE`/`SITE_CNAME`/`SITE_URL` в `pages.yml`, smoke-проверка деплоя, `SITE_SMOKE=false` отключает проверку.

**Добавлено в этой волне** (`scripts/build-site.mjs`, `pages.yml`, коммит `c413de8`):
- GSC: env `SITE_GSC_VERIFICATION` → `<meta name="google-site-verification">` на всех страницах; пусто = мета нет (дефолт без изменений). Валидатор `normalizeGscVerification()` (токен `[A-Za-z0-9_-]{8,128}`, мусор с кавычками/пробелами отвергается с throw).
- IndexNow: env `SITE_INDEXNOW_KEY` → валидатор hex 8–128 (регистр нормализуется) → файл `<key>.txt` в корне `site/`; сам ключ в лог сборки не печатается.
- Workflow: обе переменные проброшены из репозиторных vars (значения никогда не в git), smoke дополнен `en/evidence.html`.
- `.github/SITE-OPS.md`: runbook мейнтейнера — полная ручная последовательность (DNS CNAME → `deadsno.github.io` / apex A-AAAA, Pages custom domain, Enforce HTTPS, vars, подтверждение в GSC через meta/file/DNS-TXT, подача sitemap в GSC/Yandex/Bing, IndexNow ping `https://www.indexnow.org/api/indexnow?url=…&key=…`, локальная проверка с env).

**Регрессы** (`test-docs.mjs`): валидаторы GSC/IndexNow (accept/reject), meta-тег только при токене, `<key>.txt` записан в корень временной сборки, токен во всех страницах сборки, workflow передаёт vars и smoke-ит evidence.html; существующий блок ST-69.7 (CNAME/base/кастомный домен/verification-файлы) зелёный.

**Граница:** фактические DNS, регистрация в GSC/IndexNow и подача sitemap доменом — ручные действия мейнтейнера по SITE-OPS; в коде оставлены только env-леверы с честными дефолтами.

## 5. ST-137: npx-shim на Windows

**Repro (до фикса, TEMP, npm 11.17.0 / Node v26.4.0):**
- `npm pack --ignore-scripts` → тарбол содержит `dist/cli.js` с shebang; после `npm install --prefix <clean>` шимы `agent-steward` / `.cmd` / `.ps1` создаются корректно.
- Реестровый `npx -y agent-steward@0.1.0 --version` из чистой папки (pwsh и cmd.exe) **доходит до CLI** — исходный симптом «is not recognized» на текущем npm/Node НЕ воспроизводится.
- Воспроизводимый дефект у нас: `agent-steward --version` → `Неизвестная команда «--version»`, exit 2 (+ дамп usage) во всех трёх путях (npx по тарболу, npm exec, установленный шим, `node dist/cli.js`). Документированный смоук с `--version` падал всегда.

**Фикс** (`src/cli.ts`, коммит `d781daa`): в `main()` после help-алиасов `--version`|`-v`|`version` печатают `agent-steward <version>` и exit 0 (версия читается из `../package.json` относительно `dist/cli.js`; при недоступности — `unknown`, честно); `--json` → `{"name":"agent-steward","version":…}`. Добавлены строки в USAGE и шапку файла.

**Регрессы** appendix в `test/integration/test-package-exports.mjs`: `bin.agent-steward` объявлен; bin-цель собрана и в тарболе; первая строка — shebang; `node dist/cli.js --version`/`-v`/`--version --json` exit 0 с версией из манифеста.

**Смоук после фикса (чистая TEMP-папка, локальный тарбол):** `npx -y --package agent-steward-0.1.0.tgz agent-steward --version` → `agent-steward 0.1.0`, exit 0; `--version --json` через npm exec → `{"name":"agent-steward","version":"0.1.0"}`, exit 0.

**Workaround** (для пользователей со старым/битым npm, где шим не создаётся): `npm install --prefix <dir> agent-steward@0.1.0`, затем `node <dir>\node_modules\agent-steward\dist\cli.js <команда>` или PATH += `<dir>\node_modules\.bin`. Записан в GOOD_FIRST_ISSUES черновик №1 (FAQ-задача) и здесь.

## 6. Находки волны

Формат: `<что>: <файл и проверка> — <P>. Действие: <что сделать>`; классы: баг / слабость / улучшение.

- **F-3e-1 (слабость, P2):** канонический Node floor не определён нигде согласованно — `package.json` engines `>=22.22.0` (запинен golden в test-surface-contract), CI/release/nightly гоняют Node 26, `src/install-one-command.ts` требует `MIN_NODE_VERSION 26.4.0`, а `test:prod-install` ожидает engines `>=26.4.0` и потому красный standalone (проверено чтением; engines не менялся — golden в запретной зоне). Действие: решение мейнтейнера по полу → черновик №3 в GOOD_FIRST_ISSUES.md; до решения ни тест, ни engines «подгонять» нельзя.
- **F-3e-2 (баг, P1 — исправлен в волне):** документированный смоук `npx agent-steward --version` падал exit 2. Действие: выполнено — `d781daa` + regress в test-package-exports + живые смоуки §5. Исходный симптом «is not recognized» на npm 11.17.0 не воспроизводится; шим-файлы npm создаёт верно (доказано в repro).
- **F-3e-3 (баг, P2 — исправлен в волне):** `/api/history` обрезал выборку до 200 записей ещё до фильтров. Действие: выполнено в `3e40ddc` (загрузка 10000) вместе с пагинацией.
- **F-3e-4 (улучшение, P2):** в таблице задач сортировки нет у колонки Cron. Действие: черновик №2 в GOOD_FIRST_ISSUES.md (`data-tsort="cron"`, пустой cron — в хвост, matrix-соседство сохранить).
- **F-3e-5 (улучшение, P2):** в `sitemap.xml` нет `<lastmod>`; для evidence-страницы честную дату даёт `generatedAt` артефакта. Действие: черновик №4 в GOOD_FIRST_ISSUES.md (не проставлять время сборки остальным страницам).
- **F-3e-6 (слабость, P2):** `buildSite` теперь жёстко зависит от коммитнутых `reports/` — без них падают и doc-gate (ST-122.2-блок), и любая сборка сайта. Это осознанный обмен (честный отказ вместо протухших цифр), но новый клон без `reports/` сайт не соберёт. Действие: оставить как есть; при росте числа артефактов — вынести в опциональный режим явным флагом (отдельная задача, не волна 3e).
- **F-3e-7 (баг, P1 — чужая зона, НЕ исправлен WAVE-3e по запрету goldens):** WAVE-3c pt3 (`a91de29`) поднял `SCHEMA_VERSION` до 18 в коде и в `test-external-contract-golden.json`, но не перегенерировал `test-surface-contract-golden.json`: там `schemaVersion: 17` и `externalContract.hash = cdc86b2423566e57` против актуального `43cbfa2e33fc1add` — `test-surface-contract.mjs` падает на `18 !== 17`. Действие владельцу golden (#1 / WAVE-3c): перегенерировать surface-golden под миграцию 18 (одной правки числа мало — следом падает hash), затем `npm test` EXIT 0 и push. Заодно WAVE-3e выполнил пропущенную pt3 синхронизацию TEST-PLAN (`edb9b70`: строки 52/70 → 18; прецедент — TEST-PLAN fixes в WAVE-3b pt5), счётчики сюит при этом не менялись.

## 7. Гейты

| Проверка | Команда | Результат |
|---|---|---|
| Сборка | `npm run build` | EXIT 0 (build-atomic) |
| Lint | `npm run lint` | EXIT 0 (eslint + prettier src) |
| Сайт | `npm run docs:build` | EXIT 0, 67 HTML-страниц; evidence.html сверен по цифрам §1 |
| Doc-gate | `node test/unit/test-docs.mjs` | 321/321, EXIT 0 |
| Workflows | `node test/integration/test-workflows.mjs` | 239/239, EXIT 0 |
| Дашборд-история (ST-136.2) | `node test/integration/test-dashboard-json.mjs` | EXIT 0, все проверки OK |
| Дашборд базовый | `node test/integration/test-dashboard.mjs` | EXIT 0 |
| Дашборд DAG | `node test/integration/test-dashboard-dag.mjs` | 10/10, EXIT 0 |
| Тарбол/exports (ST-137) | `node test/integration/test-package-exports.mjs` | EXIT 0, все ST-137 OK |
| HTTP-смоуки | живые fetch в сюитах выше (порты 4310/4340…) + npx-смоуки §5 | пройдены |
| Полный прогон | `npm test` | EXIT 1 — единственный блокер `test-surface-contract.mjs` (foreign surface-golden, F-3e-7). Все сюиты до `test-test-plan` в цепочке прошли в полном прогоне; после TEST-PLAN-синка (`edb9b70`) `test-test-plan` 29/29 EXIT 0, а все хвостовые сюиты (tool-specs, mcp-adapter, invokers, dsh, portability, workdir, runner-selection, native-scheduler, external-contract, run-artifact, crew-roles, cross-run-*, events-cep, shell-cache, build-atomic) — индивидуально EXIT 0 |
| CI (dev) | gh run watch после push | НЕ ЗАПУСКАЛСЯ — push остановлен по STOP (§8), run ID нет |

CI run ID: отсутствует — push не выполнялся (STOP, §8). После снятия блокера владельцем golden: `git pull --rebase origin dev`, push `dev`, `gh run watch`, follow-up коммит с run ID в этот отчёт.

## 8. STOP: блокер в чужой зоне (golden WAVE-3c pt3)

Что произошло: первый полный `npm test` упал на `test-test-plan.mjs` («SCHEMA_VERSION в плане = 18») — pt3 пропустил две строки TEST-PLAN. WAVE-3e синхронизировал их коммитом `edb9b70` (счётчики сюит не тронуты; TEST-PLAN не в списке запретов волны, прецедент — pt5 WAVE-3b). Следом всплыл второй пропущенный синк того же pt3 — уже в запретной для агента #2 зоне: `test-surface-contract-golden.json` не перегенерирован под миграцию 18 (schemaVersion 17, externalContract.hash `cdc86b2423566e57` ≠ актуальный `43cbfa2e33fc1add`). Ручная правка одного числа не чинит вторую проверку (hash), а перегенерация golden — владение #1/WAVE-3c.

Поэтому: push `dev` НЕ выполнялся (локально dev впереди origin на коммитах WAVE-3c pt0–pt3 + пяти коммитах WAVE-3e + этом отчёте; в дереве параллельно активен агент 3c — его WIP не трогался, стейджились только свои пути).

Чтобы закрыть волну: владельцу golden перегенерировать `test-surface-contract-golden.json`, прогнать `npm test` (ожидается EXIT 0 — остальные сюиты зелёны, см. §7), затем обычный протокол: `git pull --rebase origin dev` → push `dev` → `gh run watch` → записать run ID follow-up коммитом. Тег не создавать, `npm publish` не делать.
