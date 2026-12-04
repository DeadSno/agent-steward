# Кроссплатформенно: Windows → macOS → Linux

Translations: [English](CROSS_PLATFORM.md) · [Русский](CROSS_PLATFORM.ru.md) · [中文](CROSS_PLATFORM.zh.md) · [Türkçe](CROSS_PLATFORM.tr.md).

Плагины больше не привязаны к `schtasks`. Планировщик — это абстрактный слой с тремя реализациями, а обёртки запуска генерируются для целевой ОС.

## Архитектура

```
src/
  index.ts                     # tools, RPC, plugin lifecycle
  gui.tsx                      # GUI panel (title comes from RPC)
  server.ts                    # web dashboard (dynamic title)
  core/
    scheduler/
      types.ts                 # SchedulerBackend, CreateTaskOptions, RunTaskResult
      index.ts                 # factory createSchedulerBackend() + getSchedulerTitle()
      windows.ts               # WindowsScheduler  (schtasks)
      linux.ts                 # LinuxScheduler    (crontab)
      mac.ts                   # MacScheduler      (launchd / LaunchAgents)
      posix.ts                 # shared base for Linux/macOS (task registry)
      registry.ts              # persistent task registry for POSIX backends
      logs.ts                  # cross-platform task log reader
    wrappers/
      bash.ts                  # .sh wrapper generator for Linux/macOS
    ps-wrapper.ts              # .ps1/.cmd wrappers for Windows (unchanged)
    record-history.ts          # metrics/history + retry/chains (via backend)
    cron-to-schtasks.ts        # cron → schtasks (Windows only)
```

### Интерфейс

```ts
interface SchedulerBackend {
  readonly platform: NodeJS.Platform;
  readonly title: string;              // "Windows Task Scheduler" / "OpenCode Scheduler"
  createTask(options: CreateTaskOptions): Promise<void>;
  deleteTask(name: string): Promise<void>;
  runTask(name: string): Promise<RunTaskResult>;
  listTasks(): Promise<ScheduledTaskInfo[]>;
  pauseTask(name: string): Promise<void>;
  resumeTask(name: string): Promise<void>;
}
```

Фабрика выбирает реализацию из `process.platform`:
`win32 → WindowsScheduler`, `darwin → MacScheduler`, всё остальное → `LinuxScheduler`.

## Как работает каждая ОС

### Windows
- Задачи регистрируются в Windows Task Scheduler через `schtasks` под `\OpenCode\agent-steward\` (профили используют `\OpenCode\agent-steward-<profile>\`). Устаревшая папка `\OpenCode\windows-scheduler\` по-прежнему читается, переименовывается и удаляется по требованию.
- Если ОС отклоняет операцию (`Access is denied` — hardened machines, где регистрация задач требует повышения привилегий), та же команда повторяется через диалог повышения прав Windows (`ShellExecute` с глаголом `runas`), поэтому OpenCode сам не должен запускаться от имени администратора. Только команды, изменяющие планировщик, запрашивают это; чтение никогда этого не требует. Отключается с помощью `AGENT_STEWARD_NO_UAC=1` и пропускается там, где нельзя показать диалог (сервисы, session 0).
- Обёртка: `run-task.ps1` плюс `run-<name>.cmd` для каждой задачи в `%APPDATA%\opencode\agent-steward\wrapper`. Устаревшая директория `%APPDATA%\opencode\windows-scheduler` переносится при первом запуске.
- Логи: `%APPDATA%\opencode\agent-steward\logs\<name>.log`.
- Cron преобразуется в schtasks (`convertCronToSchTasks`) — тот же набор паттернов, что и раньше.
- Подсказка передаётся в `opencode run` после `--`, поэтому подсказка, начинающаяся с `-`, не может быть принята за флаг. Обёртка отклоняет подсказки длиннее 30 000 символов до `CreateProcess` (лимит командной строки — 32 767 символов).
- Watchdog по таймауту: дерево процессов читается с помощью `Get-CimInstance`; если CIM не работает или ничего не возвращает, обёртка переходит к `Get-WmiObject`, затем проверяет `tasklist`/`Get-Process`. Если данные дерева недоступны, происходит отказ в закрытии (fail closed) и выполняется `taskkill /F /T /PID <root>`, чтобы потомки не оставались запущенными.

### Linux
- Задачи находятся в управляемом блоке `crontab`:

  ```
  # >>> opencode-scheduler:agent-steward >>>
  # task: my-task
  */5 * * * * /bin/bash '/…/wrapper/run-my-task.sh' >> '/…/logs/my-task.log' 2>&1
  # <<< opencode-scheduler:agent-steward <<<
  ```

Наследственные блоки без суффикса `:<folder>` по-прежнему читаются и удаляются.
- Пауза = строка с префиксом `# PAUSED: ` (блок пересобирается из реестра).
- Задачи с триггером `file` никогда не попадают в crontab — их запускает FileWatchManager плагина.
- Обёртка: `~/.config/opencode/agent-steward/wrapper/run-<name>.sh` (chmod 0755).
- Полный синтаксис cron (в отличие от Windows), потому что crontab понимает его нативно.
- Одноразовое выполнение (`once`): `at -t`; если `at` не установлен, плагин переходит к отсоединённому процессу `sleep && command` (`pid:<pid>` в реестре). Резервный вариант не переживает перезагрузку — установите пакет `at` для надёжных одноразовых запусков. `at -t` имеет разрешение до минуты, поэтому секунды в `runAt` отбрасываются (до 59 с раньше); macOS launchd сохраняет точные секунды через `StartCalendarInterval.Second`.
- Удаление/пересборка затрагивает только свой блок; остальные строки `crontab` остаются нетронутыми.
- Незакрытый блок плагина (маркер begin без end) закрывается принудительно: плагин сообщает об ошибке и не перепишивает crontab, поэтому строки пользователя после маркера никогда не теряются.

### macOS
- Задачи — это plists LaunchAgent в `~/Library/LaunchAgents/com.opencode.scheduler.<name>.plist`.
- Расписание: `StartInterval` для `* * * * *` и `*/N`, `StartCalendarInterval` для `M * * * *`,
  `M H * * *`, `M H * * D`.
- Пауза = `launchctl unload -w` (устаревший вариант) или `bootout gui/<uid> <plist>` + `launchctl disable gui/<uid>/<label>` (macOS 13+); возобновление = `launchctl load -w` или `enable` + `bootstrap gui/<uid> <plist>`.
- Установка приостановленной задачи записывает plist, но никогда не вызывает `load -w` (это
  снимет паузу). На устаревших macOS `unload -w` записывает `Disabled` в базу переопределений, поэтому агент остаётся отключённым после следующего входа; на macOS 13+ `bootout` только извлекает агент, поэтому плагин дополнительно вызывает `launchctl disable` — без этого launchd загрузил бы plist при следующем входе.
- Ошибки `launchctl load` не глотаются: ошибка установки/возобновления содержит
  команду, код выхода и stderr (например, `Invalid property list` для повреждённого plist).
- Обёртка — тот же `.sh`, что и на Linux; пути к конфигам:
  `~/.config/opencode/agent-steward/` (или `$XDG_CONFIG_HOME`).

### Общий POSIX-обёртка (`.sh`)
- `cd` в рабочую директорию, `opencode run` с промптом, читаемым из файла.
  Промпт следует за `--`, поэтому ведущий `-` не интерпретируется как опция.
- Запасной механизм argv отклоняет `PROMPT_BYTES >= 131072`: `MAX_ARG_STRLEN`
  Linux включает завершающий NUL, поэтому помещается не более 131 071 байта полезной нагрузки.
- Журналы дополняются с помощью `>>` и префиксируются метками времени.
- Блокировка через атомарный `mkdir` — защищает от параллельных запусков.
- Владелец блокировки записывается как `<pid>-<iso>` Node/PS/bash; устаревшие `<iso>|<pid>` (PS)
  и голый `<pid>` по-прежнему читаются, поэтому живая блокировка никогда не изымается другим runtime.
- При старте плагин читает владельца обоих `<task>.lock` и `<task>.lock.d/pid`:
  каталог блокировки изымается только при мёртвом или отсутствующем PID; возраст — резервный вариант.
- Таймаут: дочерний процесс + дозор (`TERM`, затем `KILL`).
- Quality Gate: `bash -lc "<command>"` (эквивалент `cmd.exe /c` на Windows).
- Метрики: `node "<record-history.js>" <task> <status> <started> <duration> <error> "-" "-"` —
  тот же контракт, что и у PowerShell-обёртки, поэтому история/метрики/повтор/цепочки работают везде.
- `PATH` дополняется `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.bun/bin`.

## Матрица функций

| Capability | Windows | Linux | macOS |
|---|---|---|---|
| Scheduler backend | `schtasks` | `crontab` | `launchd` LaunchAgents |
| Native cron subset | `* * * * *`, `*/N * * * *` (N ≤ 1439, 60 % N = 0), `M * * * *`, `M H * * *`, `M H * * D` | full cron | тот же подмножество, что и на Windows |
| Other cron expressions | minute-poll + schedule gate | native cron | minute-poll + schedule gate |
| `*/N` в day-of-month / day-of-week | не нативный → poll | native | не нативный → poll |
| Pause / resume | `schtasks /change /disable` / `/enable` | строка `# PAUSED:` в управляемом блоке | legacy `unload -w` / `load -w`; macOS 13+ `bootout` + `disable` / `enable` + `bootstrap` |
| File triggers | in-process `FileWatchManager` | тот же | тот же |
| Task wrappers | `.cmd` + `.ps1` | `.sh` | `.sh` |
| Logs | `%APPDATA%\opencode\agent-steward\logs` | `~/.config/opencode/agent-steward/logs` | то же, что на Linux |
| `secrets.key` protection | `icacls` (только владелец) + fallback `chmod` | `chmod 0600` | `chmod 0600` |
| Dashboard | `127.0.0.1`, динамический заголовок | тот же | тот же |
| DAG / matrix / quality gates / notifications | in-plugin, независимый от ОС | тот же | тот же |

### Компромиссы

1. **Minute-poll.** Cron-выражения вне нативного подмножества и задачи с несистемной IANA-часовой зоной запускаются ОС-диспетчером каждую минуту; решение о продолжении выполнения принимает `schedule-gate`. Цена — один короткоживущий wrapper-процесс на задачу в минуту.
2. **`M H */N * *` намеренно не преобразуется в `schtasks /sc DAILY /mo N`.**
   Cron считает дни с 1-го числа каждого месяца и сбрасывает на границах месяцев; `/mo N` считает дни с даты создания задачи и не сбрасывает. Два расписания не эквивалентны, поэтому выражение остаётся в режиме poll. Нативный вариант потребовал бы `MONTHLY` с явным списком `/d`, а не `DAILY /mo N`.
3. **DST.** Gate работает с локальным временем по стене. Невозможное время (spring forward) пропускается; неоднозначное время (fall back) выполняется при первом появлении.
4. **`*/N * * * *` на Windows** нативен только при `60 % N = 0` и `N ≤ 1439`.
   В противном случае задача переходит в режим poll, поскольку `schtasks /mo N` считает с момента создания, а cron — с начала часа.
5. **POSIX-вrapper, crontab и launchd не выполнялись на реальных Linux/macOS-хостах** (см. Limitations); синтаксис и экранирование охватываются только тестами.

## GUI и dashboard
- Заголовок динамический: "Windows Task Scheduler" на Windows, "OpenCode Scheduler" на macOS/Linux.
- Заголовок приходит из RPC-метода `get_platform` → `{ platform, title }`.
- Заголовок используется в панели GUI, в панели fallback для ошибок и в `<title>/<h1>` dashboard.
- Кнопки, статусы, таблицы, DAG и метрики не зависят от ОС.
- Описания инструментов (`schedule_task` и другие) подставляют фактическое имя диспетчера.

## Сборка и проверки
- `npm run build` — OK, ошибок нет.
- `npm run build:gui` — OK (`gui-experimental.cjs`, ~47.7 kB).
- Проверено в runtime:
  - заголовки для win32/darwin/linux;
  - `cronToLaunchdSchedule` на нескольких выражениях;
  - live `listTasks()` на Windows — задачи возвращаются с короткими именами (без префикса);
  - экранирование `shellQuote` (скобки, пробелы, кириллица);
  - `dist/index.js` импортируется корректно, `dist` не подтягивает `schtasks.js` напрямую.

## Ограничения и что проверить на реальных машинах
1. `.sh`-вrapper и crontab/launchd **никогда не выполнялись** — на текущем Windows-машине нет `bash`/WSL. Синтаксис и экранирование проверены вручную; запуск на Linux и macOS всё ещё нужен.
2. cron → launchd поддерживает тот же ограниченный набор паттернов, что и Windows
   (`* * * * *`, `*/N * * * *`, `M * * * *`, `M H * * *`, `M H * * D`).
   Linux получает полный cron.
3. Префикс Windows-задачи теперь `\OpenCode\agent-steward\` (legacy `\OpenCode\windows-scheduler\` по-прежнему распознаётся); id плагина сохранён для обратной совместимости.
4. `src/schtasks.ts` остаётся тонким shim для старых скриптов (`test-create.cjs`, `test-run.cjs`);
   вся логика теперь находится в `core/scheduler/windows.ts`.
