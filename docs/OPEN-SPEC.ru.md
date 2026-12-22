# Открытая спецификация пайплайна (S-1)

Translations: [English](OPEN-SPEC.md) · [Русский](OPEN-SPEC.ru.md) · [中文](OPEN-SPEC.zh.md) · [Türkçe](OPEN-SPEC.tr.md).

`opencode.pipeline.yaml` — это формат авторинга. **Открытая спецификация** — это
вендор-нейтральная проекция этого файла: описание DAG, объективных гейтов и бюджетов,
читаемое без знания внутренностей планировщика.

> **Граница релиза (0.1.5, пивот 2026-12-22).** Проекция и сохраняемые целевые поля
> (DAG `needs`, `qualityGate`, бюджеты, инструменты) остаются. `trigger: cron` и
> человеческий `approval`-гейт относятся к legacy-периферии OS-планировщика/одобрений
> 0.1.5, удаляемой в SCOPE-3/4; целевые входы — ad-hoc вызовы, шаги DAG и внутренняя
> оркестрация.

```bash
agent-steward pipeline describe opencode.pipeline.yaml --json
```

Та же проекция доступна программно:

```ts
import { parsePipelineYaml } from "agent-steward/core"; // или из dist/core/pipeline-io.js
import { toOpenPipelineSpec } from "agent-steward/core";

const parsed = parsePipelineYaml(source);
if (parsed.ok && parsed.spec) {
  const spec = toOpenPipelineSpec(parsed.spec);
}
```

## Форма

```json
{
  "format": "agent-steward.open-pipeline",
  "version": "1.0",
  "source": { "format": "opencode.pipeline.yaml", "version": 1 },
  "dag": {
    "nodes": [
      {
        "id": "build",
        "taskName": "nightly build",
        "trigger": "cron",
        "needs": [],
        "gates": ["node test-docs.mjs"],
        "budget": { "timeoutSeconds": 300, "retries": 1, "priority": 5, "model": null },
        "tools": { "allowed": ["read", "shell"], "denied": [] }
      }
    ],
    "edges": [{ "from": "build", "to": "test" }]
  },
  "gates": [{ "stepId": "build", "kind": "qualityGate", "command": "node test-docs.mjs" }],
  "budgets": {
    "steps": 3,
    "maxTimeoutSeconds": 300,
    "totalTimeoutSeconds": 660,
    "maxRetries": 1,
    "gates": 2
  },
  "methodologyUrl": "..."
}
```

Правила проекции:

- `nodes` и `edges` берутся только из `id`/`needs`. Неизвестные цели `needs`
  отбрасываются из `edges` (валидатор YAML уже сообщает о них как об ошибках).
- `budget` сначала разрешает значения шага, затем `defaults`. `timeoutSeconds` и
  `priority` остаются `null`, если ни один уровень их не определяет; `retries` по умолчанию 0.
- `gates` содержит одну запись на шаг с непустым `qualityGate`. Пайплайн
  без гейтов имеет `gates: []` и `budgets.gates: 0` — без молчаливого заявления об
  объективной верификации.
- `budgets.totalTimeoutSeconds` суммирует разрешённые тайм-ауты по шагам; это
  описание бюджета, а не гарантия, что запуск останется в его пределах.
- В 0.1.5 объект `approval` (канал `telegram`/`dashboard`, `timeoutSeconds`,
  `onTimeout`, `includeDiff`) и `budgets.approvals` описывают ручное одобрение;
  это legacy-периферия, удаляемая в SCOPE-3/4.
- Вывод детерминирован (порядок шагов YAML) и подходит для diff в PR.

<a id="methodology"></a>

## Методология

Открытая спецификация описывает намерение. Она не является качественным гейтом и не утверждает,
что какой-либо гейт пройден. Фактические результаты гейтов, доли первого прохождения и экономия
токенов сообщаются отдельно карточкой надёжности (S-3) — см.
[RELIABILITY.md](RELIABILITY.md#methodology) для её собственной методологии.
