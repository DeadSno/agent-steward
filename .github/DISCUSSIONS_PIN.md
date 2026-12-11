# Текст закреплённого поста в Discussions (ST-136.3)

> Текст публикуется мейнтейнером вручную: Discussions → New discussion → категория Announcements
> (или General) → закрепить (Pin). В этом файле — только текст, публикация не автоматизирована.
> Финализирован 2026-12-11 под релиз **0.1.1** (PROMO-0.1.1, цитаты WAVE-3g): публиковать после того, как
> `npm view agent-steward version` и Official MCP Registry покажут 0.1.1.
> На 2026-12-11 `npm latest` — 0.1.0, тег `v0.1.1` ещё не создан: публикация — только после
> релизного решения мейнтейнера, заголовок сверяется с актуальной версией в момент публикации.

---

**Заголовок:** Добро пожаловать в agent-steward 0.1.1 — быстрый старт, документация и вопросы

Привет! Это `agent-steward`: планировщик задач для OpenCode с локальным
веб-дашбордом (`src/server.ts`), MCP-инструментами и CLI. Задачи запускаются по расписанию (cron /
schtasks / launchd), с матрицей зависимостей, учётом токенов и проверяемой экономией.

## Быстрый старт

```bash
npx -y agent-steward@latest install
```

Подробнее — [one-command install](https://deadsno.github.io/agent-steward/en/install.html)
и документация: <https://deadsno.github.io/agent-steward/> (EN / RU / ZH / TR).

## Куда писать

- **Вопросы и обсуждения** — сюда, в Discussions: «как настроить…», «подскажите по…».
- **Баги** — в Issues по шаблону «Bug report» (версии плагина/OpenCode/Node, шаги, логи без секретов).
- **Идеи фич** — Issues, шаблон «Feature request».
- **Первый вклад** — задачи с лейблом `good first issue`: короткие, с воспроизведением
  и критериями готовности. Подготовка списка: `.github/GOOD_FIRST_ISSUES.md` в репозитории.

## Проверяемые цифры

Экономия и качество гейтов не берутся «с потолка»: evidence-дашборд
<https://deadsno.github.io/agent-steward/en/evidence.html> считается напрямую из артефактов
`reports/` с датой генерации (`generatedAt`) и знаменателями у каждой ставки, а методика
saved / net / verification описана в [SAVINGS](https://deadsno.github.io/agent-steward/en/savings.html).

- **Net economy** (`reports/wave3g-weekly-compounding.json`, generatedAt
  `2026-12-11T11:48:15.856Z`, окно ledger 2026-10-19…2026-12-14):
  $2.2822 = $2.9562 saved − $0.6740 verification (120 hits / 337 misses;
  usage есть только у 54/462 гейтов окна).
- **Routing proof** (`reports/wave3g-routing-lift.json`, generatedAt
  `2026-12-11T11:48:08.300Z`, окно 2026-11-21T04:34:25.170Z…2026-12-11T11:48:01.160Z, 462 гейта):
  недельный first-pass — W47 6/6 (1.0000), W48 76/192 (0.3958),
  W49 68/189 (0.3598), W50 37/75 (0.4933); по классам patch 18/18 (1.0000),
  read_only 13/17 (0.7647), triage 4/18 (0.2222), mission 2/9 (0.2222).
  Честное ограничение: эскалация 1/462 по аудит-решению
  (`attemptsToPass > 1` — 0/462), а строк после пересборки capability_map
  всего 7, поэтому lift на этих данных неизмерим до переизмерения на
  финансируемом облаке — процента «routing lift» мы не заявляем.
  Надёжность миссий сверх записанного знаменателя mission 2/9 не заявляем:
  один живой end-to-end проход — не ставка надёжности.
- **Живая миссия** (`reports/wave3g-stall-cloud-mission.json`, run
  `e3ef6b2a-fe15-4869-bb75-b38b6e775b1e`): stall→cloud миссия на локальной
  9B завершилась на cloud-ступени пройденным hard-гейтом. Гейт ловит баги
  облака: в попытках 1–6 отчёта `reports/waves/WAVE-3g-report.md` попытка 1
  нашла stdin-баг миссионного пути на cloud-ступени, а попытка 6 отдала
  багнутый код облака, который hard-гейт отклонил; в попытке 7 облако прошло
  гейт после самопроверки. Финансируемый `pong` adapter #1 — ручной хвост
  мейнтейнера (топ-ап DeepSeek), не shipped-факт.

## Правила

- Не публикуйте токены, ключи и приватные пути в вопросах и логах.
- Поиск по Discussions и документации перед новым вопросом экономит всем время.
- Maintainer-ответы не мгновенны; если вопрос срочный, добавьте ссылку на обсуждение в Issue.

Welcome! Questions and ideas are welcome here — bugs go to Issues with the bug-report template.
