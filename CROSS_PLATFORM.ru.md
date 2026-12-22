# Кроссплатформенность: Windows, macOS, Linux

Translations: [English](CROSS_PLATFORM.md) · [Русский](CROSS_PLATFORM.ru.md) · [中文](CROSS_PLATFORM.zh.md) · [Türkçe](CROSS_PLATFORM.tr.md).

Целевое ядро — кроссплатформенный пакет TypeScript/ESM на **Node.js ≥22.22** для
Windows, macOS и Linux. Windows — основная нижестоящая среда (moat продукта), при
этом CI собирает и тестирует все три ОС.

> **Граница релиза (0.1.5, пивот 2026-12-22).** В поставке 0.1.5 всё ещё есть
> OS-бэкенды планировщика, триггеры и веб-дашборд, описанные ниже в разделе
> «Legacy 0.1.5». Пивот удаляет их в SCOPE-3/4: у цели нет принадлежащего ОС
> времени, дашборда и file/git/github-триггеров. Сохраняемое целевое поведение —
> изоляция worktree, write-scope guard, durable ledger (SQLite), объективные гейты
> со снимками целостности, роутер/local-lab, инвокеры и аддитивные миграции —
> остаётся платформенно-нейтральным.

## Целевая платформенная поверхность

| Возможность | Целевое поведение во всех ОС |
|---|---|
| Runtime | Node.js ≥22.22 (`node:sqlite`, ESM, сборка TypeScript в `dist/`) |
| Точки входа | MCP основной, CLI, библиотека `./core`, тонкий адаптер OpenCode |
| Изоляция рабочей области | git worktree + write-scope guard, безопасные пути в Windows и POSIX |
| Durable-слой | SQLite `runs`, `run_steps`, `run_dlq`, `gate_outcomes`, `audit_log`; аддитивные миграции (`SCHEMA_VERSION=22`) |
| Объективные гейты | команда в обёртке + хэши целостности гейта/worktree (fail-closed) |
| Исполнители | harness-agnostic `AgentInvoker` (OpenCode, Claude Code, Codex, generic HTTP; замороженные адаптеры под гейтом) |
| Пути конфига/состояния | Windows `%APPDATA%`; POSIX `~/.config/opencode` или `$XDG_CONFIG_HOME` |
| Ключ секретов | POSIX `0600`; Windows best-effort `icacls` только владелец |
| CI | Матрица GitHub Actions на Windows, Ubuntu и macOS; 3-OS тесты и ночной chaos |

Платформенное управление процессами (обёртки `.ps1`/`.cmd` в Windows, `.sh` в POSIX)
изолировано в слое wrapper/runner, а не размазано по ядру. Промпты передаются после
`--` (или через файл промпта), командные строки укладываются в лимиты ОС; тайм-аут
убивает дерево процессов во всех ОС.

## Legacy 0.1.5: OS-планировщик и дашборд

В сборке 0.1.5 ещё есть абстрактный слой планировщика с тремя реализациями:

- **Windows** — `schtasks` под `\OpenCode\agent-steward\` (legacy
  `\OpenCode\windows-scheduler\` читается и мигрируется), повтор через UAC при
  изменении планировщика, если не задан `AGENT_STEWARD_NO_UAC=1`, обёртки
  `.ps1`/`.cmd` в `%APPDATA%\opencode\agent-steward\wrapper`, логи в
  `%APPDATA%\opencode\agent-steward\logs`, watchdog дерева процессов
  (`Get-CimInstance` → `Get-WmiObject` → `taskkill /F /T`).
- **Linux** — управляемый блок `crontab` (`# >>> opencode-scheduler:agent-steward >>>`),
  строки `# PAUSED: `, обёртки `.sh` в `~/.config/opencode/agent-steward/wrapper`,
  `at -t` для одноразовых запусков с резервом через отсоединённый `sleep`, если `at` нет.
- **macOS** — plists LaunchAgent в `~/Library/LaunchAgents/`, `StartInterval` /
  `StartCalendarInterval`, пауза/возобновление через `launchctl unload/load -w`
  (legacy) или `bootout` + `disable` / `enable` + `bootstrap` (macOS 13+), та же
  `.sh`-обёртка, что и в Linux.
- **Дашборд** — локальный HTTP-сервер (`src/server.ts`, только loopback) и
  RPC-поверхность; удаляется с legacy-периферией, в цель не входит.

POSIX-обёртка разделяет `cd`, передачу промпта после `--`, лимит байтов argv,
атомарную блокировку `mkdir` с проверкой владельца, watchdog `TERM`→`KILL`,
quality gate через `bash -lc` и расширение `PATH` (`/opt/homebrew/bin`,
`/usr/local/bin`, `~/.local/bin`, `~/.bun/bin`).

### Ограничения legacy-планировщика

1. `.sh`-обёртки, crontab и launchd никогда не запускались на реальных Linux/macOS-
   хостах во время исходного порта; синтаксис/экранирование покрыты только тестами.
2. Cron-выражения вне нативного подмножества бэкенда (и несистемные IANA-зоны)
   используют minute-poll и schedule-gate — цена в один короткоживущий процесс
   обёртки на задачу в минуту.
3. `M H */N * *` не преобразуется в `schtasks /sc DAILY /mo N`, потому что cron
   считает с 1-го числа месяца, а `/mo N` — с момента создания задачи.
4. DST работает по локальному времени: несуществующее время пропускается,
   неоднозначное выполняется при первом наступлении.
5. `*/N * * * *` в Windows нативен только при `60 % N = 0` и `N ≤ 1439`.

Эти ограничения исчезают для цели вместе с удалением OS-планировщика: ad-hoc и
DAG-запускам OS-регистрация не нужна.

## Сборка и проверки

```bash
npm run build      # tsc в dist/
npm run lint       # eslint + prettier check
npm test           # полный набор против dist/
```

Отдельного GUI-бандла нет с CUT-1: `npm run build` собирает `dist/` для целевого
ядра/MCP/CLI и, в 0.1.5, entry сервера.
