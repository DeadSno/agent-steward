# Текст закреплённого поста в Discussions (ST-136.3)

> Текст публикуется мейнтейнером вручную: Discussions → New discussion → категория Announcements
> (или General) → закрепить (Pin). В этом файле — только текст, публикация не автоматизирована.

---

**Заголовок:** Добро пожаловать в agent-steward — быстрый старт, документация и вопросы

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

## Правила

- Не публикуйте токены, ключи и приватные пути в вопросах и логах.
- Поиск по Discussions и документации перед новым вопросом экономит всем время.
- Maintainer-ответы не мгновенны; если вопрос срочный, добавьте ссылку на обсуждение в Issue.

Welcome! Questions and ideas are welcome here — bugs go to Issues with the bug-report template.
