# Рецепты, прошедшие гейт (S-4)

Translations: [English](RECIPES.md) · [Русский](RECIPES.ru.md) · [中文](RECIPES.zh.md) · [Türkçe](RECIPES.tr.md).

Рецепт — это не сниппет «потому что примеры полезны». Это YAML конвейера плюс
**объективное доказательство того, что его гейт действительно прошёл**. Библиотека
содержит только рецепты, выдержавшие `verifyRecipe()`: корректный YAML, объявленный
`qualityGate` на шаге и соответствующая запись `objective: true` / `passed: true`
с датой и коммитом.

> **Граница релиза (0.1.5).** Рецепты конвейеров с доказательствами гейтов остаются частью целевой поверхности pipeline-as-code. В 0.1.5 библиотека также несёт legacy-записи, привязанные к удаляемой периферии (budget guard, docs-drift, notifications sink), и умный выбор/генерацию рецептов ST-47; они готовятся к удалению в SCOPE-3/4. Четыре строки `hybrid-*` ниже — целевые записи доказательств для сохраняемых generic-HTTP и conformance-адаптеров.

`agent-steward/core` экспортирует `listRecipes()`, `getRecipe()`, `verifyRecipe()`,
`verifyRecipeById()` и `verifyAllRecipes()`. CLI предоставляет доступ к той же библиотеке:

```bash
agent-steward recipes list --json
agent-steward recipes list --task-type routing --json
agent-steward recipes verify --json
agent-steward recipes verify open-spec
```

`recipes verify` завершается с кодом 0, только если каждый объявленный гейт покрыт
доказательством. Код 1 означает неизвестный id, изменённый гейт или непокрытый
`qualityGate`; код 2 — неверные аргументы CLI.

## Формат библиотеки

| Поле | Значение |
|---|---|
| `kind`, `version`, `format` | `recipe-library`, `1.0`, `agent-steward.gate-passed-recipes` |
| `recipeCount` / `recipes` | Количество записей и сами записи (отсортированы по `id`) |
| `recipes[].id`, `title`, `taskType`, `description`, `tags` | Стабильная идентичность и назначение |
| `recipes[].yaml` | Полный документ `opencode.pipeline.yaml` (проверяется `parsePipelineYaml`) |
| `recipes[].gates[]` | По одной записи на объективный гейт: `stepId`, `command`, `evidence` |
| `gates[].evidence` | `command`, `passed: true`, `objective: true`, `source`, `recordedAt`, необязательный `commit` |
| `methodologyUrl` | Ссылка на этот раздел, всегда рядом с результатом проверки |

## Включённые рецепты

Целевые рецепты с доказательствами (есть и в 0.1.5):

| id | Тип задачи | Объективный гейт | Коммит доказательства |
|---|---|---|---|
| `hybrid-deepseek-generic-http` | `hybrid-provider` | `node test/unit/test-hybrid.mjs` | `6756090` (HYB-3.5) |
| `hybrid-gigachat-generic-http` | `hybrid-provider` | `node test/unit/test-hybrid.mjs` | `6756090` (HYB-3.5) |
| `hybrid-ru-docs-gate` | `hybrid-provider` | `node test/unit/test-docs.mjs` | `af8cece` (HYB-5.1) |
| `hybrid-dsh-conformance` | `hybrid-provider` | `node test/integration/test-invokers.mjs` | `4b2e768` (HYB-3.7) |

В 0.1.5 библиотека дополнительно содержит `open-spec`, `capability-router`,
`reliability-scorecard`, `budget-guard-nightly`, `docs-drift-guard`,
`external-conformance-kit`, `github-result-sink`, `hybrid-escalation-mission`
и `matrix-fanout-update`. Записи удаляемой периферии уходят вместе с ней;
контракт методологии ниже относится к каждой оставшейся записи.

Заметки честности HYB-5.2 (записаны 2026-12-12): четыре строки `hybrid-*` выше
фиксируют прохождение гейта **локального плеча** — библиотека требует доказательства
`passed: true`, а облачные плечи пока не могут честно заявить прохождение. DeepSeek
напрямую и GigaChat (generic-http, HYB-3.5) — **pending-auth**: ключей/OAuth-токенов
на машине разработчика нет, поэтому тестами доказана только проводка fake-HTTP;
живой вызов описан в YAML-промпте каждого рецепта. Для сценария `dsh` живой запуск
ожидает по другой причине — бинаря нет на машине разработчика (вердикт `missing` в
`docs/harness-matrix.json`); его conformance-пин (0.1.x, shape-check, честный
`known-incompatible`) доказан на фейковых бинарях в test-invokers. Реестр провайдеров
(`src/core/hybrid-providers.ts`) не регистрирует **датированных эталонных цен**
(`referencePrices: []` by design), поэтому эти рецепты не делают никаких ценовых
утверждений — когда датированные цены появятся, они будут цитироваться только из
реестра.

Пример ночного `opencode.pipeline.yaml` намеренно **не** включён в библиотеку: его
гейт `npm test` сейчас падает из-за несвязанных базовых значений профилей (B-3.1),
поэтому называть его прошедшим гейт было бы нечестно.

<a id="methodology"></a>

## Методология

1. **Доказательства важнее прозы.** Рецепт допускается в библиотеку только при
   зафиксированном прохождении гейта. Проверяющая функция требует `passed === true`
   и `objective === true`; фраза модели «сработало» доказательством не является.
2. **Идентичность команды.** `gates[].command` должна совпадать и с
   `steps[].qualityGate` в YAML, и с `evidence.command`. Пробельные символы
   нормализуются, семантика не угадывается.
3. **Нет сиротских гейтов.** Каждый `qualityGate` в YAML должен иметь
   соответствующую запись доказательства. Добавление нового гейта без доказательства
   приводит к отказу `verifyRecipe()`.
4. **Чистота и детерминированность.** `verifyRecipe()` разбирает YAML общим
   парсером, не читает базу данных и файлы за пределами своих аргументов, не
   выполняет команды, не изменяет входные данные и выдаёт стабильный JSON,
   пригодный для артефактов CI.
5. **Снимок, а не утверждение о текущем состоянии.** Встроенное доказательство
   фиксирует гейт, который прошёл на известном коммите 24.11.2026. Проверяющая
   функция доказывает, что *рецепт и его доказательство согласованы*; она не
   повторно запускает команду. Перед доверием к рецепту в целевом проекте
   перезапустите гейт там. `docs/RELIABILITY.md` сообщает, что фактически
   произошло при реальных запусках.

Новые рецепты добавляются с реальным результатом гейта из слитого изменения плюс
тестом в `test-recipes.mjs`, который проверяет и обычный путь, и подменённую копию.
`test-docs.mjs` поддерживает синхронизацию счётчиков набора тестов и списков модулей.

## Legacy-умные рецепты 0.1.5 (ST-47)

В сборке 0.1.5 также есть opt-in выбор и генерация умных рецептов
(`recipeSelectionCriteria`, `smartRecipeConfig`, `selectSmartRecipe`,
`buildPipelineFromRecipe`, `generateSmartRecipePipeline`). Они чистые и никогда не
пишут в планировщик/базу: результат — `PipelineApplyPlan` из `planPipelineApply()`,
а `executePipelineApply()` не вызывается. Сгенерированные конвейеры сохраняют каждый
`qualityGate`, поэтому записанные доказательства остаются применимыми. Эта
самонастраиваемая генерация — legacy-периферия, запланированная к удалению вместе с
планировщиком в SCOPE-3/4; она описана здесь только для честности поверхности 0.1.5.
