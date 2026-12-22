# agent-steward

Переводы: [English](../README.md) · [Русский](README.ru.md) · [中文](README.zh.md) · [Türkçe](README.tr.md)

> Локально-первый фреймворк оркестрации AI-агентов — локальный супервизор coding-агентов, сейчас доступный через плагин OpenCode (V1 ≥ 1.18.29 и V2), а то же ядро работает через MCP, CLI и в standalone-режиме. **Ставка продукта — Hybrid Gate Router**, а **пивот скоупа 22.12.2026 — верифицированное делегирование сабагентам**: главный агент делегирует ограниченную задачу, оркестратор выбирает исполнителя/модель, изолированная попытка проверяется объективным гейтом, а устойчивый провал эскалируется с артефактом — diff, gate-лог, падающие тесты; fix-not-redo — в леджер, который учит роутинг. См. [VISION-SCOPE.md](../VISION-SCOPE.md) §11. Релиз 0.1.5 пока несёт широкую легаси-поверхность (cron/триггеры, дашборд, уведомления и прочую периферию); поэтапный снос заведён как SCOPE-2…SCOPE-5 в [ROADMAP.md](../ROADMAP.md). Работает на Windows, macOS и Linux. Бесплатно, с открытым кодом (MIT).

## Что делает целевой продукт

Целевой цикл намеренно короткий:

1. главный агент делегирует **ограниченную задачу** с явным контрактом;
2. оркестратор выбирает **исполнителя и модель** (локальную или облачную);
3. попытка идёт в **изолированном worktree** с write-scope guard и durable-журналом;
4. **объективный гейт** (тесты, схема, diff-check или семантическая проверка) решает pass/fail;
5. устойчивый провал **эскалируется с доказательствами** — diff, gate-лог, падающие тесты — чтобы следующая попытка чинила, а не переделывала;
6. вердикт и полная стоимость (токены, деньги, верификация) попадают в **леджер**, а карта возможностей учится на исходе.

OpenCode — один из исполнителей, а не дом продукта. MCP — универсальная основная точка входа; CLI и `./core` — тонкие поверхности над тем же ядром, плюс тонкий адаптер OpenCode.

## Скоуп: оставить, заморозить, убрать

- **Оставить:** контракт делегирования и оркестрацию, DAG/матрицу и pipeline-as-code, worktree + guard + durable-слой (журнал, лизы, идемпотентность, DLQ, recovery), инвокеры/адаптеры (тонкий OpenCode, Claude Code, Codex, generic HTTP для DeepSeek/GigaChat/OpenAI-совместимых API, локальные Ollama/LM Studio), объективные гейты и целостность, эскалацию по артефакту, роутер L1/L2/L3 (Router v2 только в shadow), бюджеты/экономику/леджер экономии, Local Lab routing, proof-скрипты, MCP/CLI/`./core`, аддитивные миграции SQLite, документацию EN+RU, CI на трёх ОС и durable chaos.
- **Заморозить:** Router v2 enforce/flywheel/LoRA (`dataset-export.ts`, `lora-capability.ts`, `ab-local.ts`, `agents-advanced.ts`, `calibration-apply.ts`), docker/ssh-раннеры (`runner-docker.ts`, `runner-ssh.ts`), адаптеры `cursor-cli`/`acp`/`dsh-headless`, cross-run memory; replay/inspector — только как опциональный CLI-lite.
- **Убрать поэтапно (SCOPE-2…SCOPE-4):** планировщик ОС и триггеры, дашборд/RPC-сервер/i18n/сайт/листинги/посты, уведомления/апрувы/триаж/рецепты/verified-chat/scaffold/feedback/профили/шаблоны, аналитическую периферию (остаётся один лёгкий CLI-отчёт). Инструменты сжимаются с **37 инструментов** до **13–15**.

## Текущее состояние (0.1.5)

Релиз **0.1.5** пока широкий и стабильный, а не ужатый. Текущий пакет регистрирует **37 инструментов** и **65 RPC-методов** на схеме `SCHEMA_VERSION=22`; его легаси-поверхность включает планирование, дашборд, уведомления, аналитику и побочные продукты. Документация честно разделяет цель и то, что реально поставляется. Целевая документация — **английский + русский**; китайские и турецкие документы заморожены и покинут обязательный locale-гейт только на SCOPE-3. Каталоги runtime-сообщений до тех пор остаются в `locales/en.json`, `locales/ru.json`, `locales/zh.json` и `locales/tr.json`.

## Быстрый старт

Требования: **Node.js 22.22+** и хост OpenCode **1.18.29+** (V1) или линия плагина V2. Установите пакет глобально или добавьте его в конфигурацию хоста:

```jsonc
// V1: opencode.json
{
  "plugin": ["agent-steward"],
  "automations": false
}
```

```jsonc
// V2: opencode.json
{
  "plugins": ["agent-steward"],
  "automations": false
}
```

`automations: false` не даёт текущему широкому runtime регистрировать легаси-автоматизации, пока вы оцениваете ядро делегирования. То же ядро доступно без плагина:

```bash
agent-steward --help
agent-steward mcp        # универсальная MCP stdio-точка входа (целевая основная)
```

## Инструменты и документация

Целевая поверхность — 13–15 сфокусированных инструментов (`run_task_now`, просмотр прогонов, `dry_run`, валидация/применение pipeline, управление матрицей, workspace, роутингом, локальным AI, секретами и usage); текущая таблица 37 инструментов и миграционный статус каждого — в [docs/TOOLS.md](TOOLS.md). В широком текущем списке пока есть эксплуатационные группы вроде `backup_db`, `restore_db` и `report_bug` — до их удаления на SCOPE-3/4.

Начните с документов о пивоте и ядре:

- [VISION-SCOPE.md](../VISION-SCOPE.md) — целевой скоуп, keep/freeze/remove и SCOPE-1…SCOPE-5.
- [ROADMAP-STRATEGY.md](../ROADMAP-STRATEGY.md) и [ROADMAP.md](../ROADMAP.md) — ставка продукта, доказательная база, риски и открытая очередь.
- [docs/CONCEPT.md](CONCEPT.md) — проблема, цикл делегирования и долгосрочный концепт.
- [docs/ARCHITECTURE.md](ARCHITECTURE.md) — целевая архитектура и честная граница с 0.1.5.
- [docs/FEATURES.md](FEATURES.md) — целевые возможности, заморозка и заметки о текущей поверхности.
- [docs/TOOLS.md](TOOLS.md) · [docs/ROUTER.md](ROUTER.md) · [docs/OPEN-SPEC.md](OPEN-SPEC.md) · [docs/SAFETY.md](SAFETY.md) · [docs/LOCAL-AI.md](LOCAL-AI.md) · [docs/COMPATIBILITY.md](COMPATIBILITY.md)
- [docs/PIPELINE.md](PIPELINE.md) · [docs/FAQ.md](FAQ.md) · [docs/SAVINGS.md](SAVINGS.md) · [docs/RELIABILITY.md](RELIABILITY.md) · [docs/RECIPES.md](RECIPES.md) · [docs/ADR.md](ADR.md) · [docs/EVENT-STORMING.md](EVENT-STORMING.md)
- [TEST-PLAN.md](../TEST-PLAN.md) — карта текущего покрытия 0.1.5 и целевой план доказательств.

## Разработка

```bash
npm ci
npm run build
npm test                 # 188 test suites (включая docs-гейт)
npm run lint
```

Docs-гейт — `node test/unit/test-docs.mjs`; паритет ключей локалей — `npm run test:i18n`. Правила репозитория — в [CONTRIBUTING.md](../CONTRIBUTING.md) и [AGENTS.md](../AGENTS.md), платформенные заметки — в [CROSS_PLATFORM.md](../CROSS_PLATFORM.md).

## Лицензия

MIT. Без телеметрии.
