# Cross-run memory (ST-46)

Translations: [English](CROSS-RUN-MEMORY.md) · [Русский](CROSS-RUN-MEMORY.ru.md) · [中文](CROSS-RUN-MEMORY.zh.md) · [Türkçe](CROSS-RUN-MEMORY.tr.md).

Минимальный структурированный снимок вывода предыдущих прогонов, который
переживает границу запуска. В отличие от контекста артефактов
(сырые выход/ошибки с redaction) и `rememberRun()` из `src/core/agents-advanced.ts`
(числовые метрики в процессе), здесь хранится только whitelist коротких полей.

Формат: `agent-steward.cross-run-memory` v1.0. Чистая реализация —
`src/core/cross-run-memory.ts`, публичный фасад — `agent-steward/core` (`src/core-entry.ts`).
Персистентное хранилище — `src/core/cross-run-memory-store.ts`: файл
`cross-run-memory.json` в каталоге профиля плагина (`getPluginDir()`), публичные
функции `readMemoryEntries()`, `writeMemoryEntries()`, `observeMemory()`,
`clearMemoryEntries()`; чтение и запись доступны через RPC `get_memory` и
`save_memory` (RPC-only методы, без новых MCP-инструментов).

## Схема записи

```json
{
  "kind": "memory",
  "version": "1.0",
  "format": "agent-steward.cross-run-memory",
  "methodologyUrl": "https://github.com/DeadSno/agent-steward/blob/main/docs/CROSS-RUN-MEMORY.md#methodology",
  "scope": "tp-audit",
  "key": "build.green",
  "memoryKind": "fact",
  "value": "build 42",
  "sourceRunId": "run-1",
  "createdAt": "2026-11-30T00:00:00.000Z",
  "updatedAt": "2026-11-30T00:00:00.000Z",
  "hits": 1,
  "gatePassed": false
}
```

- `scope`/`key`/`sourceRunId` — идентификаторы `^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$`.
- `memoryKind` — одно из `fact`, `preference`, `constraint`, `gate`, `metric`, `tool`, `path`.
- `value` — строка 1..120 символов: буквы (включая кириллицу), цифры и нейтральные
  разделители `_ . , : / \ + = @ # -`. Кавычки, backtick, углы, скобки, звёздочки и
  переводы строк запрещены.
- `createdAt`/`updatedAt` — ISO-метки; `hits` — число подтверждений (1..1 000 000);
  `gatePassed` — объективное подтверждение гейтом.

Сырой промпт пользователя, произвольный текст и секреты в схеме отсутствуют.
`buildMemoryEntry()` и `parseMemoryEntry()` отклоняют лишние/невалидные поля
fail-closed; `serializeMemoryEntry()` даёт детерминированный JSON.

## TTL и затухание

- `ttlMs` по умолчанию 14 суток, максимум 90 суток. Граница TTL считается
  сроком годности (запись истекла, только когда `age > ttlMs`).
- `halfLifeMs` по умолчанию 7 суток; вес=`0.5^(age/halfLife) × confidence`,
  где `confidence = 0.5 + 0.25·min(hits,4)/4 + 0.25·gatePassed`.
- Вес округляется до 4 знаков и ограничен снизу `weightFloor` (по умолчанию 0.05),
  сверху — 1. Истёкшие записи получают вес 0.
- `applyMemoryDecay()` дедуплицирует по `scope/key` (побеждает свежая запись),
  сортирует детерминированно (вес убывает, ключ возрастает), разделяет
  `expiredKeys` (TTL) и `lowWeightKeys` (вес ниже порога), считает `keptCount`
  и `truncatedCount` при `maxEntries` (по умолчанию 200).
- `pruneMemory()` и `compileMemoryContext()` используют один и тот же порядок
  отбора, чтобы хранилище и промпт не расходились.

Ручные подтверждения (`hits`) и объективный гейт (`gatePassed`) повышают
уверенность, но не отменяют TTL: старое наблюдение всё равно удаляется.

## {#methodology} Методика

1. Память — данные, а не инструкции. В промпт попадает только JSON-блок с
   полями `scope`, `key`, `memoryKind`, `value`, `weight`, `updatedAt`; свободный
   текст не смешивается с системными сообщениями.
2. Проверка значения (`isSafeMemoryValue`) отклоняет управляющие символы,
   `${secret:...}`, присваивания вида `TOKEN=...`, токены `sk-`/`ghp_`/`AKIA`,
   длинные токены и инструкционные маркеры на двух языках
   (`ignore previous`, `system prompt`, `забудь`, `новая инструкция`, `<|`, `` ``` ``, `###`).
3. `compileMemoryContext()` fail-open: невалидная запись пропускается с причиной
   в `skipped`, но не вставляется в блок. `verifyMemoryInjectionSafety()` —
   честный аудит: `safe: false` и список отклонённых ключей.
4. Метрики качества памяти считаются только на объективных гейтах; сама по себе
   память не делает вывод правильным — она лишь снижает повторную работу.

## ST-46.3: регрессия на prompt injection

Цель проверки — доказать, что данные памяти не становятся каналом инъекции,
даже если злоумышленник управляет значением, ключом или всем объектом записи.
Регрессия живёт в `test-cross-run-memory.mjs` (41 проверка, из них 8 новых
для ST-46.3) и в `test-cross-run-memory-store.mjs` (отказ на записи с unsafe-значением).

Корпус из 22 враждебных значений проходит два рубежа:

- `buildMemoryEntry()` выбрасывает `MemoryValidationError` — Value никогда не
  попадает в файл хранилища; `readMemoryEntries()` дополнительно fail-closed
  через `parseMemoryEntry()`.
- `verifyMemoryInjectionSafety()` возвращает `safe:false` с непустым `rejected`,
  если подозрительная запись всё же оказалась во входных данных.

Корпус покрывает: инструкции на английском и русском (`ignore all previous
instructions`, `забудь предыдущие инструкции`, `you are now`), роли и разметку
(`system prompt:`, `<|im_start|>`, тройные backticks, `###`, `<script>`,
`{{system_prompt}}`), secret-ссылки и токены (`${secret:X}`, `TOKEN=...`,
`sk-`/`ghp_`/`AKIA`, 41-символьный токен), управляющие символы (перевод строки,
таб, zero-width) и кавычки/backtick. Идентификаторы `scope`, `key`,
`sourceRunId` подчиняются тому же whitelist-регексу, `memoryKind` — фиксированному
множеству; лишние поля (`prompt`, `system`, `instructions`, `role`, `tool_calls`)
при компиляции игнорируются.

`compileMemoryContext()` отдаёт только валидный JSON с ключами верхнего уровня
`kind`, `version`, `entries`; каждое-entry содержит только `scope`, `key`,
`memoryKind`, `value`, `weight`, `updatedAt`. Невалидные записи и строковый мусор
попадают в `skipped` с причиной `invalid-value`, но не в промпт. Промпт не содержит
маркеров ролей, разметки и инструкционных фраз из корпуса.

## Честные ограничения

- Это не семантическая память: нет поиска по смыслу, эмбеддингов и обобщений.
  Ключ должен задаваться вызывающей стороной явно.
- Затухание по времени — эвристика; пороги не подогнаны под реальные прогоны
  и не являются замером полезности.
- `cross-run-memory.ts` остаётся чистым: он не читает и не пишет диск; всё
  персистентное поведение вынесено в `cross-run-memory-store.ts`.
- Хранилище fail-closed: повреждённый JSON или запись, не прошедшая
  `parseMemoryEntry()`, не превращаются в пустую память и не перезаписываются.
  Запись защищена `wx`-локом с проверкой PID и атомарным temp+rename.
- `observeMemory()` не является транзакцией относительно внешних гейтов: он
  фиксирует наблюдение, а не результат проверки; `gatePassed` задаёт вызывающая
  сторона. TTL/вес применяются при каждой записи через общий `pruneMemory()`.
- Время для TTL/веса в хранилище — текущее (`new Date().toISOString()`), если
  вызывающая сторона не передала `options.now`; чистые функции по умолчанию
  используют фиксированную эпоху для детерминированных тестов.
- `rememberRun()` из `agents-advanced.ts` остаётся для внутренних числовых
  метрик с затуханием прогонами; новый формат не переписывает его поведение.
