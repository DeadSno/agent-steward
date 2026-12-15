# Good first issues — финальные тексты для публикации (ST-136.3)

Этот файл — подготовленные тексты задач, финализированные 2026-12-11 под витрину
0.1.1 (PROMO-0.1.1) и актуализированные 2026-12-15 под релиз 0.1.4: витринные цитаты синхронизированы с WAVE-3g-артефактами —
`reports/wave3g-weekly-compounding.json`, generatedAt `2026-12-11T11:48:15.856Z`;
задачи ниже чисел экономии не цитируют, а canonical-источник evidence-сборки
в задаче 4 не меняется — его читает `scripts/build-site.mjs`).
Публикация выполняется мейнтейнером вручную
(Issues → New issue → шаблон «Good first issue» или `gh issue create`, команды — в конце файла),
после чего лейблы из списка ниже должны существовать в репозитории (см. `.github/labels.yml`).
Публиковать после релиза 0.1.4, чтобы команды вида `npx -y agent-steward@latest …`
в воспроизведениях разрешались в версию с фиксами, на которые ссылаются задачи.
(На 2026-12-15: `npm latest` — 0.1.3 (тег `v0.1.3`, 13.12.2026); публикация черновиков —
только после релизного решения мейнтейнера. Черновик 3 заменён дважды: исходный,
про engines-пол, закрыт фиксом ST-142.2; второй вариант, про CTA/GIF в локализованных
README, выполнен основным агентом 11.12.2026 — вместо него черновик 3 теперь про
переводы ADR/CONFORMANCE/EVENT-STORMING.)

Общие правила для всех задач: ветка `dev`, без тегов и `npm publish`, проверки —
`npm run build`, целевая сюита, `npm test` перед PR (см. `.github/pull_request_template.md`).

---

## 1. Документация: troubleshooting для npx на Windows (FAQ, четыре локали)

- **Labels:** `good first issue`, `help wanted`, `documentation`, `area:install`
- **Шаблон:** [good_first_issue.yml](ISSUE_TEMPLATE/good_first_issue.yml)

### Воспроизведение

На Windows со старым npm команда `npx -y agent-steward@latest --version` завершается ошибкой
`'agent-steward' is not recognized as an internal or external command`, а на актуальном npm
до фикса ST-137 (версии до 0.1.1) CLI отвечал `Неизвестная команда «--version»` — в FAQ нет раздела,
который объяснял бы оба случая и давал рабочий обходной путь.

### Ожидаемое поведение

В `docs/FAQ.md`, `docs/FAQ.ru.md`, `docs/FAQ.zh.md` и `docs/FAQ.tr.md` появляется короткий раздел
«npx on Windows» с рабочим обходным путём:

```bat
npm install --prefix <dir> agent-steward@latest
node <dir>\node_modules\agent-steward\dist\cli.js --version
```

и пояснением, что более новый npm создаёт shim автоматически, а `--version` поддерживается
начиная с фикса ST-137 (релиз 0.1.1; в 0.1.0 команда завершалась ошибкой).

### Критерии готовности

- [ ] Раздел добавлен во все четыре локали FAQ, формулировки совпадают по смыслу.
- [ ] Существующие проверки документации зелёные: `node test/unit/test-docs.mjs`.
- [ ] Ссылки на версии/команды не противоречат README («One command (recommended)»).

### Файлы

`docs/FAQ.md`, `docs/FAQ.ru.md`, `docs/FAQ.zh.md`, `docs/FAQ.tr.md`

---

## 2. Дашборд: сортировка по колонке Cron в таблице задач

- **Labels:** `good first issue`, `help wanted`, `enhancement`, `area:dashboard`
- **Шаблон:** [good_first_issue.yml](ISSUE_TEMPLATE/good_first_issue.yml)

### Воспроизведение

Открыть локальный дашборд, таблица задач: у колонок Имя/Статус/Workspace/Модель/Приоритет
есть кнопки сортировки, а у колонки «Cron» заголовок статичный — клик ничего не делает.

### Ожидаемое поведение

Заголовок «Cron» становится кликабельной кнопкой сортировки (`data-tsort="cron"`):
первый клик сортирует по возрастанию, повторный — меняет направление; задачи без cron
(пустое значение) всегда в конце. Сортировка матричных задач не ломает порядок
родитель/клон.

### Критерии готовности

- [ ] Клик по заголовку «Cron» сортирует таблицу; стрелка направления видна.
- [ ] Задачи с пустым cron — в конце при обоих направлениях.
- [ ] `node test/integration/test-dashboard-json.mjs` и `node test/integration/test-dashboard-dag.mjs` зелёные
      (существующие проверки UI сохранены, добавлена проверка маркера `data-tsort="cron"`).

### Файлы

`src/server.ts` (inline UI в `renderPage`/`renderTasks`), `test/integration/test-dashboard-json.mjs`

---

## 3. Документация: переводы ADR, CONFORMANCE и EVENT-STORMING (ru/zh/tr)

- **Labels:** `good first issue`, `help wanted`, `documentation`
- **Шаблон:** [good_first_issue.yml](ISSUE_TEMPLATE/good_first_issue.yml)

### Воспроизведение

Новые архитектурные документы существуют только по-английски:
`docs/ADR.md` (ST-123.1), `docs/CONFORMANCE.md` (ST-122.3),
`docs/EVENT-STORMING.md` (ST-123.2) — локализованных пар
`docs/ADR.ru.md`/`zh`/`tr`, `docs/CONFORMANCE.*`, `docs/EVENT-STORMING.*` нет
(проверено 2026-12-11 glob по `docs/`), тогда как ядро документации
(ARCHITECTURE, FEATURES, CONCEPT, COMPATIBILITY и др.) переведено на все четыре
локали. Читатели ru/zh/tr не находят эти документы в своих локалях.

### Ожидаемое поведение

Хотя бы один документ из трёх полностью переведён на одну локализованную
версию одним PR (допустимы отдельные PR по документам/локалям): заголовки,
текст и таблицы переведены; идентификаторы, команды, пути, литералы аудита и
mermaid-блоки сохранены дословно; относительные ссылки ведут на существующие
файлы. Английские оригиналы не меняются.

### Критерии готовности

- [ ] Создан хотя бы один локализованный файл (`docs/ADR|CONFORMANCE|EVENT-STORMING.<ru|zh|tr>.md`), полностью и без пропущенных разделов.
- [ ] Код, команды и mermaid-диаграммы в переводе идентичны оригиналу.
- [ ] `node test/unit/test-docs.mjs` зелёный целиком (гейт DOCS-008 проверяет ссылки).

### Файлы

`docs/ADR.md`, `docs/CONFORMANCE.md`, `docs/EVENT-STORMING.md` (оригиналы);
новые: `docs/ADR.ru.md` / `.zh.md` / `.tr.md`, `docs/CONFORMANCE.*`, `docs/EVENT-STORMING.*`

---

## 4. Сайт: <lastmod> для evidence-страницы в sitemap из generatedAt артефактов

- **Labels:** `good first issue`, `help wanted`, `enhancement`, `area:site`
- **Шаблон:** [good_first_issue.yml](ISSUE_TEMPLATE/good_first_issue.yml)

### Воспроизведение

```bat
npm run docs:build
findstr lastmod site\sitemap.xml
```

Ни одного `<lastmod>`: хотя страница `en/evidence.html` строится из артефактов
`reports/` с известным `generatedAt`, поисковики не видят дату обновления именно её.

### Ожидаемое поведение

URL evidence-страницы в `sitemap.xml` получает `<lastmod>` — дату (без времени) из
`generatedAt` свежего артефакта weekly-серии. Остальные URL не меняются; если артефакт
отсутствует, сборка по-прежнему падает честно (ST-122.2), а не подставляет сегодняшнюю дату.

### Критерии готовности

- [ ] После `npm run docs:build` в `site/sitemap.xml` у `en/evidence.html` есть `<lastmod>`, равный дате `generatedAt` canonical weekly-артефакта evidence-сборки (`EVIDENCE_ARTIFACTS` в `scripts/build-site.mjs`).
- [ ] Остальные записи sitemap без изменений, дублей нет.
- [ ] `node test/unit/test-docs.mjs` зелёный (добавлена проверка lastmod).

### Файлы

`scripts/build-site.mjs` (`renderSitemap`/страница evidence), `test/unit/test-docs.mjs`

---

## Публикация (для мейнтейнера)

Перед публикацией: лейблы из `.github/labels.yml` созданы (`gh label create …`,
команды есть в этом файле), релиз 0.1.4 опубликован. Тело каждой задачи —
соответствующий раздел выше (от заголовка раздела до следующего `---`),
записано во временный файл и передано через `--body-file`:

```bash
# 1. FAQ: troubleshooting для npx на Windows
gh issue create --title "[good first issue] FAQ: troubleshooting для npx на Windows" \
  --label "good first issue" --label "help wanted" --label documentation --label "area:install" \
  --body-file <файл-с-текстом-задачи-1>

# 2. Дашборд: сортировка по колонке Cron в таблице задач
gh issue create --title "[good first issue] Дашборд: сортировка по колонке Cron" \
  --label "good first issue" --label "help wanted" --label enhancement --label "area:dashboard" \
  --body-file <файл-с-текстом-задачи-2>

# 3. Документация: переводы ADR/CONFORMANCE/EVENT-STORMING (ru/zh/tr)
gh issue create --title "[good first issue] Документация: перевод ADR/CONFORMANCE/EVENT-STORMING" \
  --label "good first issue" --label "help wanted" --label documentation \
  --body-file <файл-с-текстом-задачи-3>

# 4. Сайт: <lastmod> для evidence-страницы в sitemap из generatedAt артефактов
gh issue create --title "[good first issue] Сайт: <lastmod> для evidence в sitemap.xml" \
  --label "good first issue" --label "help wanted" --label enhancement --label "area:site" \
  --body-file <файл-с-текстом-задачи-4>
```

Закреплённый пост в Discussions: [DISCUSSIONS_PIN.md](DISCUSSIONS_PIN.md) — публикуется вручную.
