---
name: Product Positioning
description: Позиционирование и публичная поверхность agent-steward — server.json/glama.json листинги, README во всех локалях, сайт из docs, доказуемые цифры, релизный канал публикации. Триггеры: positioning, listing, glama, MCP Registry, сайт, продвижение.
project: agent-steward
---

# Product Positioning — agent-steward

Публичная поверхность продукта: реестры MCP, README, сайт и посты.
Каждое публичное утверждение обязано быть доказуемо кодом или
датированным артефактом измерений — маркетинг без знаменателя запрещён.

## Поверхности

- `server.json` (MCP Registry, имя `io.github.DeadSno/agent-steward`) и
  `glama.json` — включены в npm-тарбол; версии и имя сверяет test-docs
  (MCP-REGISTRY) с `package.json`: рассинхрон ловится гейтом.
- Публичная поверхность цели — README EN/RU, `server.json`/`glama.json` и метаданные npm;
  листинги, посты запуска и сайт из docs удалены пивотом 22.12.2026 (SCOPE-2…SCOPE-4).
- README: корневой (`README.md`) и русский (`docs/README.ru.md`) — целевые языки;
  zh/tr заморожены. Описание в `package.json` — канон ST-66, синхронизацию стережёт test-docs.

## Правила утверждений

1. Счётчики возможностей (инструменты, методы, сюиты) — только из кода
   через `node test/unit/test-docs.mjs`; в листингах числа не хардкодить
   из соседнего файла.
2. Цифры эффективности (экономия, retention, pass-rate) — только из
   датированных артефактов с `generatedAt`, окном и знаменателем;
   «%» без знаменателя и без окна не публикуется.
3. Негативные утверждения гейтов (kill-gate не пройден и т.п.) не смягчаются
   в публичных текстах: честность гейта — часть позиционирования.
4. Публикация продукта — только `git tag vX.Y.Z` → release.yml (OIDC +
   provenance); локальный `npm publish` запрещён, `workflow_dispatch` — dry-run.

## Проверка изменений

- `node test/unit/test-docs.mjs` целиком: MCP-REGISTRY, POSITIONING-DOCS,
  PROMO-*, ST-69.* (сайт), ST-64.2 (устаревшие счётчики) — это и есть гейт поверхности.
- Сайт: `npm run docs:build` собирает страницы; проверить уникальность
  title/canonical и наличие description на каждой странице (ST-69.2).
- Новый канал листинга → строка в ROADMAP с критерием приёмки, а не молчаливая правка.
