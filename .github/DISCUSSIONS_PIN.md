# Текст закреплённого поста в Discussions (ST-136.3)

> Текст публикуется мейнтейнером вручную: Discussions → New discussion → категория Announcements
> (или General) → закрепить (Pin). В этом файле — только текст, публикация не автоматизирована.
> Финализирован 2026-12-11 под релиз **0.1.1** (WAVE-3f-prep): публиковать после того, как
> `npm view agent-steward version` и Official MCP Registry покажут 0.1.1.

---

**Заголовок:** Добро пожаловать в agent-steward 0.1.1 — быстрый старт, документация и вопросы

Привет! Это `agent-steward`: планировщик задач для OpenCode с локальным
дашбордом, MCP-инструментами, CLI и GUI. Задачи запускаются по расписанию (cron /
schtasks / launchd), с матрицей зависимостей, учётом токенов и проверяемой экономией.

## Быстрый старт

```bash
npx -y agent-steward@latest install
```

Подробнее — [one-command install](https://deadsno.github.io/agent-steward/en/install.html)
и документация: <https://deadsno.github.io/agent-steward/> (EN / RU / ZH).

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

- **Net economy** (`reports/weekly-compounding.json`, generatedAt
  `2026-12-10T12:47:22.050Z`, окно ledger 2026-10-19…2026-12-14):
  $2.2842 = $2.9562 saved − $0.6720 verification (120 hits / 336 misses;
  usage есть только у 54/459 гейтов окна).
- **Routing proof** (`reports/wave3d-routing-lift.json`, generatedAt
  `2026-12-11T04:50:00.820Z`, окно 2026-11-21…2026-12-10, 459 гейтов):
  недельный first-pass — W47 6/6 (1.0000), W48 76/192 (0.3958),
  W49 68/189 (0.3598), W50 35/72 (0.4861); по классам patch 18/18 (1.0000),
  read_only 13/17 (0.7647), triage 4/18 (0.2222), mission 0/6 (0.0000).
  Честное ограничение: эскалаций 0/459, поэтому lift по эскалациям на этих
  данных неизмерим, а все строки предшествуют пересборке capability_map —
  процента «routing lift» мы не заявляем.

## Правила

- Не публикуйте токены, ключи и приватные пути в вопросах и логах.
- Поиск по Discussions и документации перед новым вопросом экономит всем время.
- Maintainer-ответы не мгновенны; если вопрос срочный, добавьте ссылку на обсуждение в Issue.

Welcome! Questions and ideas are welcome here — bugs go to Issues with the bug-report template.
