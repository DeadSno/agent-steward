# Egress-контракт (ARCH-6.1/6.2, ST-61.4)

Документ фиксирует **разницу между решением, аудитом и enforcement** для egress-политики.
Статус: внутренние сетевые вызовы плагина (webhook, Telegram, LLM-триаж и саммари)
**подключены** к guard через `runGuardedNetwork`/`runEgressGuardedWithAudit` (ST-63.8): при блоке
действие не выполняется, возвращается `status:"degraded"` и пишется аудит. Out-of-process
инструменты агента (bash/curl/webfetch) по-прежнему регулируются allowlist-ом инструментов,
а не egress-политикой — см. [Фактическое состояние](#фактическое-состояние).

## Содержание

- [Термины](#термины)
- [Решение: checkEgress](#решение-checkegress)
- [Enforcement-точка: runEgressGuarded](#enforcement-точка-runegressguarded)
- [Аудит: recordEgressAttempt](#аудит-recordegressattempt)
- [Fine-grained контракт подключения](#fine-grained-контракт-подключения)
- [Фактическое состояние](#фактическое-состояние)
- [Критерии приёмки](#критерии-приёмки)

## Термины

- **Политика** — нормализованный `allowedHosts`/`allowedApis` из scoped-конфига.
  Запись `.suffix` разрешает хост и его поддомены; `allowedApis` — префиксы путей API.
- **Назначение (`destination`)** — URL, `host:port` или «голый» хост, к которому агент
  обращается вне процесса (bash/curl, HTTP-клиент, сетевой MCP-вызов).
- **Решение (`EgressDecision`)** — результат `checkEgress(policy, destination)`, не меняет мир.
- **Аудит** — запись `egress.allowed` / `egress.blocked` с причиной, хостом и whitelist.
- **Enforcement** — гарантия, что при заблокированном решении **действие не вызывается**,
  а раннер не может сообщить об успехе.

## Решение: checkEgress

Источник: `src/core/permissions.ts:402-462`. Решение детерминировано и не имеет побочных эффектов.

| Условие | `allowed` | `reason` | `degraded` | Семантика |
| --- | --- | --- | --- | --- |
| Политика не задана | `true` | `no-policy` | `false` | fail-open, прежнее поведение без ограничений |
| Хост не разбирается | `false` | `invalid-destination` | `true` | fail-closed: неоднозначный адрес не допускается |
| Префикс из `allowedApis` | `true` | `allowed-api` | `false` | разрешённый API-путь |
| Хост/поддомен из `allowedHosts` | `true` | `allowed-host` | `false` | разрешённый хост |
| Всё остальное | `false` | `blocked-host` | `true` | fail-closed: хост вне whitelist |

`policyConfigured` отделяет «политики нет» от «политика есть и разрешила», чтобы отчёт
не выдавал fail-open за разрешение.

## Enforcement-точка: runEgressGuarded

Источник: `src/core/permissions.ts:464-501`.

- `runWithEgressDecision(decision, destination, action)` вызывает `action` **только** при
  `decision.allowed === true`; иначе возвращает `{ok:false, status:"degraded", decision, reason}`.
- `runEgressGuarded(policy, destination, action)` — композиция `checkEgress` и guard.
- `runEgressGuardedWithAudit(input, action)` (`src/core/audit.ts:372-379`) дополнительно
  пишет аудит **до** действия и возвращает `auditId`.
- `summarizeEgressRun()` (`src/core/audit.ts:383+`) даёт честный свод: любая заблокированная
  попытка → `success:false`, `status:"degraded"`.

Контракт запрещает «тихий успех»: при блоке раннер обязан передать `status:"degraded"` в вердикт
шага, а не просто отсутствие результата.

## Аудит: recordEgressAttempt

Источник: `src/core/audit.ts:318-365`. Один вызов = одна запись с полями
`destination`, `host`, `reason`, `detail`, `allowed`, `degraded`, `policyConfigured`,
`allowedHosts`, `allowedApis`. Ошибка журнала проглатывается и не ломает выход,
поэтому аудит — **дополнение** к guard, а не его замена.

## Fine-grained контракт подключения

Что должно быть подключено к guard (по одному вызову на каждое сетевое действие):

1. **Извлечение политики.** Для задачи/шага берётся скомпилированная политика
   (`compilePermissionPolicy` / `resolvePermissions`, `src/core/permissions.ts`), а не сырой
   конфиг хоста: корневое поле `egress` в конфиге OpenCode не существует (QW-4).
2. **Точки выхода.** Каждый вызов, который может уйти в сеть (bash-команды вида
   `curl`/`wget`/`Invoke-WebRequest`, HTTP-клиенты, сетевые MCP-инструменты), обязан
   пройти через `runEgressGuardedWithAudit({task, destination, policy, actor, source}, action)`.
   Не сетевые действия guard не обходят.
3. **Назначение до запуска.** `destination` вычисляется из аргументов команды до вызова
   `action`; при незапарсенном адресе используется fail-closed ветка `invalid-destination`.
4. **Распространение вердикта.** `status:"degraded"` от guard попадает в результат шага
   и в ledger гейта; шаг не может быть отмечен `pass` при заблокированном выходе,
   даже если сам `action` не выполнялся.
5. **Аудит каждой попытки.** Разрешённая и заблокированная попытка одинаково пишутся
   в журнал; свод `summarizeEgressRun()` используется при формировании отчёта раннера.
6. **Обратная совместимость.** Без политики все вызовы остаются fail-open и дают
   `reason:"no-policy"`, чтобы не ломать существующие прогоны.

## Фактическое состояние

После ST-63.8 (`plugin.version:0.0.11`) слой выглядит так:

- `checkEgress`, `runWithEgressDecision`, `runEgressGuarded` определены в
  `src/core/permissions.ts`.
- `runEgressGuardedWithAudit` подключён к внутренним сетевым вызовам через
  `runGuardedNetwork` в `src/core/audit.ts`: `src/notifications.ts` (webhook, Telegram),
  `src/core/summary.ts` (LLM-саммари), `src/core/triage.ts` (LLM-триаж).
  При блоке действие не вызывается, возвращается `status:"degraded"` и пишется аудит.
- Политика берётся из `settings.permissions.egress` (fail-open при отсутствии)
  и из `RunContext.compiledPolicy.egress` для шагов; `resolveRiskPolicy` теперь
  передаёт `egress` в `compilePermissionPolicy`.
- Out-of-process инструменты агента (bash/curl/webfetch) по-прежнему регулируются
  allowlist-ом инструментов, а не egress-политикой: guard не парсит команды агента.
- Поэтому `docs/EXECUTION-LOOP.md:26-28` по-прежнему называет *полный* egress-контроль
  дизайном для out-of-process путей, а внутренние вызовы плагина — enforcement.
- Оставшийся gap (guard не парсит команды агента) зафиксирован как известное ограничение;
  документация обязана различать «политика посчитана» и «выход заблокирован».

## Критерии приёмки (для оставшегося out-of-process контура)

Минимальный набор проверок для уже реализованного внутреннего контура и будущего
out-of-process enforcement:

- юнит: `test-permissions-policy.mjs` — все пять ветвей `checkEgress` из таблицы выше;
- юнит: `test-audit.mjs` — аудит разрешённой/заблокированной попытки, `auditId`, свод;
- интеграция: заблокированный `destination` в реальном шаге даёт `status:"degraded"`,
  `action` не вызывается, вердикт гейта не `pass`;
- регрессия: без политики шаг остаётся зелёным с `reason:"no-policy"`;
- счётчики документации меняются только если добавляется новый `test-*.mjs`/сюита
  (сейчас это сделано без новых файлов, поэтому `138 сюит / 148 файлов / 136 npm-скриптов` не трогаются).
