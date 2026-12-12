# HYB-2.4 snapshot: bundle v2 для generic-http (degrade-to-prompt)

Снимок сгенерирован 2026-12-12 генератором (%TEMP%/opencode/hyb24-snapshot.mjs) из `buildHybridEscalationBundle` + `buildHybridBundleForHarness(bundle, "generic-http")`.
generic-http инвокер появится в HYB-3.5; здесь зафиксировано, какой текст plain-HTTP провайдер без tool-вызовов получит как промпт:
полный bundle (stable-prefix-first) плюс хвост degrade-to-prompt с PATCH-инструкцией — steward сам применяет diff и повторяет тот же gate.

## Снимок bundle

```text
# Контекст-пак эскалации
- Задача: hybrid-2.4-snapshot
- Шаг: execute-fix
- Маршрут: local → generic-http
- Gate: `node test/unit/test-hybrid.mjs`
- Exit-код: 1
- Bundle-версия: 1

## SCOPE

SCOPE: только src/core/example.ts

## Запретные маски

Не редактировать файлы гейта:
- test/unit/test-hybrid.mjs
Писать только внутри write-scope: src/core/example.ts; всё вне — запрещено.

## Сводка прошлых попыток

- попытка 1: verdict=fail gate=fail 1000ms — GATE: test/unit/test-hybrid.mjs упал

## Причина эскалации

Классификация: stable-fail
GATE: test/unit/test-hybrid.mjs упал

## stdout (хвост, до 40 строк)

```text
FAIL test/unit/test-hybrid.mjs
  expected 42, got 41
```

## stderr (хвост, до 40 строк)

```text
Error: assertion failed at example.ts:10
```

## Упавшие тесты

- test/unit/test-hybrid.mjs

## git diff --stat

```text
 src/core/example.ts | 2 +-
```

## git diff (усечён)

```text
+const answer = 41;
-const answer = 42;
```

## Degrade-to-prompt (HYB-2.4)

Режим degrade-to-prompt (HYB-2.4): у этого провайдера нет tool-вызовов, поэтому правь артефакт только текстом ответа.
Верни unified diff между маркерами PATCH-BEGIN и PATCH-END (или секции EDIT_OPS), не перерешай задачу целиком:
PATCH-BEGIN
<unified diff>
PATCH-END
Применяет diff и повторно прогоняет тот же gate steward, а не агент; правки вне write-scope и gate-файлов будут отклонены.
```

## Audit адаптера

```json
{
  "harnessId": "generic-http",
  "mode": "degrade-to-prompt",
  "bundleVersion": 1,
  "degradeToPrompt": true,
  "reason": "stable-fail"
}
```
