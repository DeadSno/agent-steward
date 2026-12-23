import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { WRAPPER_DIR } from "../../types.js";
import type { ScheduleGateSpec } from "../cron.js";
import type { TaskGuards } from "../guard.js";
import type { SessionMode } from "../session.js";
import { createGateSnapshot } from "../gate-integrity.js";
import {
  artifactLedgerPath,
  artifactSpecPath,
  normalizeArtifactExpectations,
  type ArtifactExpectation,
} from "../artifact-freshness.js";
import {
  buildOpencodeConfig as buildPermissionsConfig,
  formatPolicyLog,
  resolvePermissions,
  type PermissionPolicy,
} from "../permissions.js";

/** Экранирование значения для bash (бывший src/core/scheduler/posix.ts). */
export function shellQuote(value: string): string {
  if (value === "") return "''";
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Параметры генерации bash-обёртки. */
export interface BashWrapperOptions {
  /** Безопасное имя для файла (латиница, цифры, -, _). */
  sanitizedName: string;
  /** Отображаемое имя задачи (может быть кириллицей). */
  taskName: string;
  /** Абсолютный путь к файлу с промптом. */
  promptFile: string;
  /** Таймаут в секундах (0 — без таймаута). */
  timeoutSeconds: number;
  /** Абсолютный путь к lock-файлу (рядом создаётся каталог <lock>.d). */
  lockFile: string;
  /** Рабочая директория задачи. */
  workdir?: string;
  /** Имя multi-repo workspace (для git-контекста в логе). */
  workspaceName?: string;
  /** Разрешённые инструменты (спринт 14, enforced через OPENCODE_CONFIG_CONTENT). */
  allowedTools?: string[];
  /** Запрещённые инструменты (спринт 14, enforced через OPENCODE_CONFIG_CONTENT). */
  deniedTools?: string[];
  /** Политика прав по умолчанию (Спринт 32, релиз 1.6). */
  policy?: PermissionPolicy;
  /** Переходный флаг: вернуть shell в гибридной политике. */
  legacyShell?: boolean;
  /** Путь к файлу лога. */
  logFile?: string;
  /** Путь к скомпилированному record-history.js. */
  recorderFile?: string;
  /** Проверочная команда Quality Gate. */
  qualityGate?: string;
  /**
   * ST-ART-1: декларативные ожидания артефактов. При непустом списке обёртка
   * после гейта проверяет штамп run ID, свежесть и период каждого файла.
   */
  artifacts?: readonly ArtifactExpectation[];
  /** LLM-модель для `opencode run --model` (если не задана — модель по умолчанию). */
  model?: string;
  /** Спринт 24: режим сессии — "new" | "reuse" | "last". */
  sessionMode?: SessionMode;
  /** Спринт 24: id сессии для режима "reuse". */
  sessionId?: string;
  /** Спринт 24: sidecar-файл с актуальным id сессии (перекрывает sessionId). */
  sessionFile?: string;
  /** Pre-flight команда: ненулевой код отменяет запуск задачи. */
  beforeScript?: string;
  /** Post-flight команда: выполняется даже при ошибке основной задачи. */
  afterScript?: string;
  /**
   * Команда самоочистки one-shot (например, выгрузка launchd-агента).
   * Запускается в фоне после записи истории и не влияет на код возврата.
   */
  oneShotCleanupCommand?: string;
  /**
   * Гейт расписания (спринт 19): проверка cron в таймзоне задачи и окна
   * запуска выполняется до lock и запуска opencode.
   */
  scheduleGate?: ScheduleGateSpec & {
    gateFile: string;
    deferFile?: string;
    forceFile?: string;
  };
  /**
   * Спринт 21: путь к env-файлу workspace (пары KEY=VALUE). Значения
   * подгружаются перед запуском opencode и никогда не пишутся в лог.
   */
  envFile?: string;
  /**
   * Таймаут pre-flight/Quality Gate/post-flight в секундах (по умолчанию 300).
   * 0 — без таймаута. Зависший хук не должен держать lock.
   */
  gateTimeoutSeconds?: number;
  /** W-1 (0.0.6): запустить задачу в одноразовом git worktree. */
  worktree?: boolean;
  /** Путь к dist/core/worktree-run.js (обязателен при worktree=true). */
  worktreeHelper?: string;
  /** ST-143.8: opt-in merge-back ветки worktree в базовую при EXIT_CODE=0 (cleanup в trap). */
  mergeBack?: boolean;
  /** W-3 (0.0.6): guard-условия перед запуском opencode. */
  guards?: TaskGuards;
  /** Путь к dist/core/guard-run.js (обязателен при guards). */
  guardHelper?: string;
  /** PL-47: пути, которые задача вправе изменить (из -Files afterScript). */
  gateAllowPaths?: string;
  /** ST-114.6: точный манифест файлов, которые задача вправе изменить сама. */
  selfEditFiles?: string;
  /** ST-114.6: манифест задан явно — пустой отключает широкий PL-150-префикс. */
  selfEditFilesExplicit?: boolean;
  /** P-3.2: запечённый дефолт не-opencode харнесса (env AGENT_* важнее). */
  harnessDefaults?: { commandPath: string; args: string[] };
}

/**
 * B6: разбор PID из lock-токена для bash-обёртки.
 *
 * Понимает единый `<pid>-<iso>` (Node и PS), legacy PS `<iso>|<pid>`
 * и голый `<pid>` (pid-файл самой bash-обёртки). Legacy PS проверяется
 * первым: иначе год из ISO был бы принят за PID.
 */
export const BASH_LOCK_PID_FUNCTION = `parse_lock_pid() {
  local text="$1"
  case "$text" in
    *"|"*) printf '%s' "\${text##*|}" ;;
    [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*) printf '' ;;
    [0-9]*-*) printf '%s' "\${text%%-*}" ;;
    [0-9]*) printf '%s' "$text" ;;
    *) printf '' ;;
  esac
}`;

/**
 * Собирает текст bash-обёртки.
 *
 * Скрипт:
 *  1. выставляет PATH (важно для cron, где окружение минимальное);
 *  2. берёт атомарный lock через `mkdir` (аналог 'wx' в Node);
 *  3. переходит в рабочую директорию проекта;
 *  4. выполняет pre-flight (если задан) — при ошибке задача отменяется;
 *  5. запускает `opencode run <промпт>` с перенаправлением вывода в лог;
 *  6. по таймауту завершает процесс;
 *  7. выполняет Quality Gate (если задан);
 *  8. выполняет post-flight (если задан) — даже при ошибке задачи;
 *  9. пишет историю/метрики через `node record-history.js`.
 *
 * Если задана модель, вызов превращается в `opencode run --model "<model>" <промпт>`.
 */
export function buildBashWrapperScript(options: BashWrapperOptions): string {
  const {
    sanitizedName,
    taskName,
    promptFile,
    timeoutSeconds,
    lockFile,
    workdir,
    workspaceName,
    logFile,
    recorderFile,
    qualityGate,
    artifacts,
    model,
    beforeScript,
    afterScript,
    sessionMode,
    sessionId,
    sessionFile,
    oneShotCleanupCommand,
    allowedTools,
    deniedTools,
    policy,
    legacyShell,
    scheduleGate,
    envFile,
    gateTimeoutSeconds,
    worktree,
    worktreeHelper,
    mergeBack,
    guards,
    guardHelper,
    gateAllowPaths,
    selfEditFiles,
    selfEditFilesExplicit,
    harnessDefaults,
  } = options;

  // G-1.2: фиксируем входы гейта при создании обёртки и передаём путь
  // snapshot'а и помощника проверки в сгенерированный скрипт.
  let gateSnapshot = "";
  let gateIntegrity = "";
  if (qualityGate?.trim()) {
    const safeGateTimeout =
      typeof gateTimeoutSeconds === "number" && Number.isFinite(gateTimeoutSeconds)
        ? Math.max(0, Math.floor(gateTimeoutSeconds))
        : 300;
    let prompt = "";
    try {
      prompt = fsSync.readFileSync(promptFile || "", "utf8");
    } catch {
      // Промпт мог быть удалён — snapshot всё равно уникален для задачи.
    }
    gateSnapshot = createGateSnapshot(sanitizedName || taskName, {
      gate: qualityGate,
      prompt,
      gateTimeoutSeconds: safeGateTimeout,
    });
    gateIntegrity = recorderFile ? path.join(path.dirname(recorderFile), "gate-integrity.js") : "";
  }

  // ST-ART-1: declarative-спецификация артефактов и ledger пишутся в PLUGIN_DIR,
  // вне write-scope агента (как snapshot гейта).
  let artifactSpecFile = "";
  let artifactLedgerFile = "";
  let artifactFreshness = "";
  if (artifacts && artifacts.length > 0) {
    const specs = normalizeArtifactExpectations(artifacts);
    artifactSpecFile = artifactSpecPath(sanitizedName || taskName);
    artifactLedgerFile = artifactLedgerPath(sanitizedName || taskName);
    artifactFreshness = recorderFile ? path.join(path.dirname(recorderFile), "artifact-freshness-cli.js") : "";
    fsSync.mkdirSync(path.dirname(artifactSpecFile), { recursive: true });
    fsSync.writeFileSync(artifactSpecFile, `${JSON.stringify(specs, null, 2)}\n`, "utf8");
  }

  const effectivePermissions = resolvePermissions({
    policy,
    legacyShell,
    allowedTools,
    deniedTools,
  });
  const lines: string[] = [
    "#!/usr/bin/env bash",
    "# Сгенерировано agent-steward. Не редактируйте вручную:",
    "# файл перезаписывается при каждом обновлении задачи.",
    "set -u",
    "",
    `TASK_NAME=${shellQuote(taskName)}`,
    // P-3.2: дефолты харнесса; env AGENT_COMMAND_PATH/AGENT_ARGS важнее.
    `HARNESS_COMMAND_PATH=${shellQuote(harnessDefaults?.commandPath ?? "")}`,
    // ST-63.11: массив argv вместо joined-строки — аргументы с пробелами
    // (путь к мосту runner-run) не разбиваются при unquoted $VAR.
    `HARNESS_ARGS=(${(harnessDefaults?.args.length ? harnessDefaults.args : ["run", "--auto"])
      .map((arg) => shellQuote(String(arg)))
      .join(" ")})`,
    `PROMPT_FILE=${shellQuote(promptFile ?? "")}`,
    `LOG_FILE=${shellQuote(logFile ?? path.join(WRAPPER_DIR, "task.log"))}`,
    `LOCK_FILE=${shellQuote(lockFile)}`,
    `WORKDIR=${shellQuote(workdir || process.cwd())}`,
    // W-1: исходный репозиторий. Нужен для создания/очистки worktree и для
    // quota-diff, который должен пережить удаление одноразовой копии.
    'REPO_DIR="$WORKDIR"',
    `WORKSPACE_NAME=${shellQuote(workspaceName ?? "")}`,
    // W-1 (0.0.6): одноразовый git worktree на запуск.
    `WORKTREE_MODE=${worktree ? 1 : 0}`,
    `WORKTREE_HELPER=${shellQuote(worktreeHelper ?? "")}`,
    // ST-143.8: merge-back только при успешном завершении (EXIT_CODE=0 в trap).
    `MERGE_BACK=${shellQuote(mergeBack ? "1" : "")}`,
    // W-3 (0.0.6): guard-условия. Пустая строка = guard не настроен.
    `GUARD_HELPER=${shellQuote(guardHelper ?? "")}`,
    `GUARD_B64=${shellQuote(guards ? Buffer.from(JSON.stringify(guards), "utf8").toString("base64") : "")}`,
    // W-4 (0.0.6): причина пропуска в history (fixed, без произвольного текста из лога).
    `GUARD_SKIP_B64=${shellQuote(Buffer.from("guard conditions not met", "utf8").toString("base64"))}`,
    `TIMEOUT_SECONDS=${Number.isFinite(timeoutSeconds) ? Math.max(0, Math.floor(timeoutSeconds)) : 3600}`,
    // Маркер сработавшего watchdog: по нему обёртка отличает таймаут от
    // обычного ненулевого кода возврата (SIGTERM/SIGKILL неотличимы от падения).
    `TIMEOUT_MARKER=${shellQuote(`${lockFile}.timeout`)}`,
    // CR-15: маркер сторожa прогресса (паритет PS ST-129.1): причина останова
    // одной строкой; по нему статус — partial, а не безликий «Код возврата».
    `PROGRESS_MARKER=${shellQuote(`${lockFile}.progress`)}`,
    `RECORDER_FILE=${shellQuote(recorderFile ?? "")}`,
    `QUALITY_GATE=${shellQuote(qualityGate ?? "")}`,
    // G-1.2: путь к snapshot'у и CLI проверки целостности входов гейта.
    `GATE_SNAPSHOT=${shellQuote(gateSnapshot)}`,
    `GATE_INTEGRITY=${shellQuote(gateIntegrity)}`,
    // ST-121.5: post-run проверка write-scope по git diff (рядом с gate-integrity).
    'WRITE_SCOPE_MASKS="${GATE_INTEGRITY%/*}/write-scope-masks.js"',
    // ST-ART-1: спецификация артефактов и ledger живут в PLUGIN_DIR.
    `ARTIFACT_SPEC=${shellQuote(artifactSpecFile)}`,
    `ARTIFACT_LEDGER=${shellQuote(artifactLedgerFile)}`,
    `ARTIFACT_FRESHNESS=${shellQuote(artifactFreshness)}`,
    `GATE_ALLOW_PATHS=${shellQuote(gateAllowPaths ?? "")}`,
    `GATE_SELF_EDIT_FILES=${shellQuote(selfEditFiles ?? "")}`,
    `GATE_SELF_EDIT_EXPLICIT=${shellQuote(selfEditFilesExplicit ? "1" : "")}`,
    `MODEL=${shellQuote(model ?? "")}`,
    // Спринт 24: режим сессии — "new" (по умолчанию), "reuse" (--session <id>), "last" (--continue).
    `SESSION_MODE=${shellQuote(sessionMode ?? "new")}`,
    `SESSION_ID=${shellQuote(sessionId ?? "")}`,
    `SESSION_FILE=${shellQuote(sessionFile ?? "")}`,
    `BEFORE_SCRIPT=${shellQuote(beforeScript ?? "")}`,
    `AFTER_SCRIPT=${shellQuote(afterScript ?? "")}`,
    `ALLOWED_TOOLS=${shellQuote((allowedTools ?? []).join(","))}`,
    `DENIED_TOOLS=${shellQuote((deniedTools ?? []).join(","))}`,
    `SCHEDULE_GATE_FILE=${shellQuote(scheduleGate?.gateFile ?? "")}`,
    `SCHEDULE_CRON=${shellQuote(scheduleGate?.cron ?? "")}`,
    `SCHEDULE_TZ=${shellQuote(scheduleGate?.tz ?? "")}`,
    `SCHEDULE_NOT_BEFORE=${shellQuote(scheduleGate?.notBefore ?? "")}`,
    `SCHEDULE_NOT_AFTER=${shellQuote(scheduleGate?.notAfter ?? "")}`,
    `SCHEDULE_DAYS=${shellQuote((scheduleGate?.days ?? []).join(","))}`,
    `SCHEDULE_WINDOW_POLICY=${shellQuote(scheduleGate?.windowPolicy ?? "")}`,
    `SCHEDULE_DEFER_FILE=${shellQuote(scheduleGate?.deferFile ?? "")}`,
    `SCHEDULE_FORCE_FILE=${shellQuote(scheduleGate?.forceFile ?? "")}`,
    `SCHEDULE_CATCHUP_FILE=${shellQuote(scheduleGate?.catchupFile ?? "")}`,
    `SCHEDULE_ONCE_AT=${shellQuote(scheduleGate?.onceAt ?? "")}`,
    `SCHEDULE_ONCE_FILE=${shellQuote(scheduleGate?.onceFile ?? "")}`,
    `ENV_FILE=${shellQuote(envFile ?? "")}`,
    // Спринт 29.2 / 32: права задачи передаются в opencode через переменную
    // окружения. Единый резолвер политики — src/core/permissions.ts.
    `export OPENCODE_CONFIG_CONTENT=${shellQuote(
      buildPermissionsConfig({
        allowedTools,
        deniedTools,
        policy,
        legacyShell,
      }),
    )}`,
    "",
    "# cron запускает задачи с минимальным PATH — добавляем типовые каталоги.",
    'export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin:$PATH"',
    "",
    'mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null || true',
    // Каталог locks/ на свежей установке может отсутствовать: без него
    // `mkdir "$LOCK_FILE.d"` падает с ENOENT, и обёртка уходила в ветку
    // «уже выполняется» (exit 0), молча не запустив задачу.
    'mkdir -p "$(dirname "$LOCK_FILE")" 2>/dev/null || true',
    "",
    "log() {",
    '  printf \'[%s] %s\\n\' "$(date \'+%Y-%m-%d %H:%M:%S\')" "$*" >> "$LOG_FILE" 2>/dev/null || true',
    "}",
    "",
    BASH_LOCK_PID_FUNCTION,
    "",
    'log "[role-scoped] opencode config passed via OPENCODE_CONFIG_CONTENT"',
    `log ${shellQuote(`[policy] ${formatPolicyLog(effectivePermissions)}`)}`,
    ...effectivePermissions.deniedByPolicy.map(
      (entry) => `log ${shellQuote(`[policy] deny ${entry.action}: ${entry.hint}`)}`,
    ),
    "",
    "# Таймаут для gate/хуков: зависший скрипт не должен держать lock до истечения",
    "# STALE_LOCK_MAX_AGE_MS. 0 — без таймаута (не рекомендуется).",
    `GATE_TIMEOUT_SECONDS=${Math.max(0, Math.floor(gateTimeoutSeconds ?? 300))}`,
    "run_with_timeout() {",
    '  GATE_LIMIT="$1"; shift',
    '  if [ "$GATE_LIMIT" -le 0 ] 2>/dev/null; then',
    '    "$@"',
    "    return $?",
    "  fi",
    "  # T-10: потомок получает собственную группу процессов (job control), чтобы",
    "  # watchdog убивал всё дерево (bash -c и его детей), а не только прямого ребёнка.",
    "  set -m 2>/dev/null || true",
    '  "$@" &',
    "  GATE_CHILD=$!",
    "  set +m 2>/dev/null || true",
    "  (",
    "    WD_SLEEP_PID=",
    '    trap \'if [ -n "$WD_SLEEP_PID" ]; then kill "$WD_SLEEP_PID" 2>/dev/null || true; fi; exit 0\' TERM INT',
    '    sleep "$GATE_LIMIT" &',
    "    WD_SLEEP_PID=$!",
    '    wait "$WD_SLEEP_PID" 2>/dev/null || true',
    '    kill -TERM -- "-$GATE_CHILD" 2>/dev/null || kill -TERM "$GATE_CHILD" 2>/dev/null',
    "    sleep 5 &",
    "    WD_SLEEP_PID=$!",
    '    wait "$WD_SLEEP_PID" 2>/dev/null || true',
    '    kill -KILL -- "-$GATE_CHILD" 2>/dev/null || kill -KILL "$GATE_CHILD" 2>/dev/null',
    "  ) >/dev/null 2>&1 &",
    "  GATE_WATCHDOG=$!",
    '  wait "$GATE_CHILD"',
    "  GATE_CODE=$?",
    '  kill "$GATE_WATCHDOG" 2>/dev/null || true',
    '  wait "$GATE_WATCHDOG" 2>/dev/null || true',
    '  return "$GATE_CODE"',
    "}",
    "",
    "# Спринт 19: гейт расписания — до lock, чтобы ожидание окна не держало блокировку.",
    'if [ -n "$SCHEDULE_GATE_FILE" ]; then',
    "  SCHED_GATE_ARGS=()",
    '  [ -n "$SCHEDULE_CRON" ] && SCHED_GATE_ARGS+=(--cron "$SCHEDULE_CRON")',
    '  [ -n "$SCHEDULE_TZ" ] && SCHED_GATE_ARGS+=(--tz "$SCHEDULE_TZ")',
    '  [ -n "$SCHEDULE_NOT_BEFORE" ] && SCHED_GATE_ARGS+=(--not-before "$SCHEDULE_NOT_BEFORE")',
    '  [ -n "$SCHEDULE_NOT_AFTER" ] && SCHED_GATE_ARGS+=(--not-after "$SCHEDULE_NOT_AFTER")',
    '  [ -n "$SCHEDULE_DAYS" ] && SCHED_GATE_ARGS+=(--days "$SCHEDULE_DAYS")',
    '  [ -n "$SCHEDULE_WINDOW_POLICY" ] && SCHED_GATE_ARGS+=(--window-policy "$SCHEDULE_WINDOW_POLICY")',
    '  [ -n "$SCHEDULE_DEFER_FILE" ] && SCHED_GATE_ARGS+=(--defer-file "$SCHEDULE_DEFER_FILE")',
    '  [ -n "$SCHEDULE_FORCE_FILE" ] && SCHED_GATE_ARGS+=(--force-file "$SCHEDULE_FORCE_FILE")',
    '  [ -n "$SCHEDULE_CATCHUP_FILE" ] && SCHED_GATE_ARGS+=(--catchup-file "$SCHEDULE_CATCHUP_FILE")',
    '  [ -n "$SCHEDULE_ONCE_AT" ] && SCHED_GATE_ARGS+=(--once-at "$SCHEDULE_ONCE_AT")',
    '  [ -n "$SCHEDULE_ONCE_FILE" ] && SCHED_GATE_ARGS+=(--once-file "$SCHEDULE_ONCE_FILE")',
    "  if ! command -v node >/dev/null 2>&1; then",
    '    if [ -n "$SCHEDULE_CRON" ]; then',
    '      log "[scheduler] QW-10: node не найден в PATH при SCHEDULE_CRON — запуск отменён (fail-closed)."',
    "      exit 3",
    "    fi",
    '    log "[scheduler] Гейт расписания пропущен: node не найден в PATH."',
    "  else",
    '    node "$SCHEDULE_GATE_FILE" ${SCHED_GATE_ARGS[@]+"${SCHED_GATE_ARGS[@]}"} >> "$LOG_FILE" 2>&1',
    "    SCHED_GATE_CODE=$?",
    '    if [ "$SCHED_GATE_CODE" -eq 3 ]; then',
    '      log "[scheduler] Гейт расписания: запуск не требуется (cron/окно). Перенос или пропуск тика."',
    "      exit 0",
    "    fi",
    "  fi",
    "fi",
    "",
    "# Атомарная блокировка: mkdir завершается ошибкой, если каталог уже есть.",
    "# B6: перед своим каталогом проверяем файловый lock Node/PS (<lock>):",
    "# они держат файл, а bash — каталог. Без этой проверки Node-процесс и",
    "# bash-обёртка могли выполнять одну задачу одновременно.",
    'if [ -f "$LOCK_FILE" ]; then',
    '  LOCK_OWNER_RAW="$(cat "$LOCK_FILE" 2>/dev/null || true)"',
    '  LOCK_FILE_PID="$(parse_lock_pid "$LOCK_OWNER_RAW")"',
    '  if [ -z "$LOCK_FILE_PID" ]; then',
    '    log "[scheduler] Не удалось определить владельца lock — пропуск запуска."',
    "    exit 0",
    "  fi",
    '  if kill -0 "$LOCK_FILE_PID" 2>/dev/null; then',
    "    log \"[scheduler] Задача '$TASK_NAME' уже выполняется (pid $LOCK_FILE_PID) — пропуск запуска.\"",
    "    exit 0",
    "  fi",
    "  # Владелец мёртв: атомарно уводим файл, чтобы не удалить lock, который",
    "  # другой воркер успел пересоздать.",
    '  STALE_LOCK_FILE="$LOCK_FILE.stale-$$-$(date +%s)"',
    '  if ! mv "$LOCK_FILE" "$STALE_LOCK_FILE" 2>/dev/null; then',
    '    if [ -f "$LOCK_FILE" ]; then',
    "      log \"[scheduler] Не удалось вытеснить осиротевший lock '$LOCK_FILE' — пропуск запуска.\"",
    "      exit 0",
    "    fi",
    "  else",
    '    rm -f "$STALE_LOCK_FILE" 2>/dev/null || true',
    "  fi",
    "fi",
    "",
    "# B6: в pid-файл пишем `<pid>-<iso>`, а не голый PID — так его читают",
    "# Node и PS общим парсером. После kill -9 lock снимается по мёртвому PID.",
    'if ! mkdir "$LOCK_FILE.d" 2>/dev/null; then',
    '  if [ ! -d "$LOCK_FILE.d" ]; then',
    "    log \"[scheduler] Не удалось создать lock '$LOCK_FILE.d' — запуск отменён.\"",
    "    exit 1",
    "  fi",
    '  LOCK_PID=""',
    '  if [ -f "$LOCK_FILE.d/pid" ]; then',
    '    LOCK_PID="$(parse_lock_pid "$(cat "$LOCK_FILE.d/pid" 2>/dev/null || true)")"',
    "  fi",
    "  LOCK_ALIVE=1",
    '  if [ -n "$LOCK_PID" ]; then',
    '    if kill -0 "$LOCK_PID" 2>/dev/null; then LOCK_ALIVE=1; else LOCK_ALIVE=0; fi',
    "  fi",
    '  if [ "$LOCK_ALIVE" -eq 1 ]; then',
    "    log \"[scheduler] Задача '$TASK_NAME' уже выполняется (pid ${LOCK_PID:-неизвестен}) — пропуск запуска.\"",
    "    exit 0",
    "  fi",
    "  log \"[scheduler] Вытесняю осиротевший lock '$LOCK_FILE.d' (pid ${LOCK_PID:-неизвестен}).\"",
    "  # T-03: атомарно уводим каталог в уникальное имя вместо rm -rf, чтобы не",
    "  # удалить свежий lock, созданный другим воркером после нашей проверки.",
    '  STALE_LOCK_DIR="$LOCK_FILE.d.stale-$$"',
    '  if mv "$LOCK_FILE.d" "$STALE_LOCK_DIR" 2>/dev/null; then',
    '    rm -rf "$STALE_LOCK_DIR" 2>/dev/null || true',
    "  else",
    '    log "[scheduler] Не удалось вытеснить осиротевший lock — пропуск запуска."',
    "    exit 0",
    "  fi",
    '  if ! mkdir "$LOCK_FILE.d" 2>/dev/null; then',
    "    log \"[scheduler] Не удалось взять lock '$LOCK_FILE.d' — пропуск запуска.\"",
    "    exit 0",
    "  fi",
    "fi",
    'printf \'%s\\n\' "$$-$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$LOCK_FILE.d/pid" 2>/dev/null || true',
    "cleanup_worktree() {",
    '  if [ -n "${AGENT_STEWARD_WORKTREE:-}" ] && [ -n "$WORKTREE_HELPER" ] && command -v node >/dev/null 2>&1; then',
    '    cd "$REPO_DIR" 2>/dev/null || true',
    '    if [ "$MERGE_BACK" = "1" ] && [ "$EXIT_CODE" = "0" ]; then node "$WORKTREE_HELPER" cleanup --path "$AGENT_STEWARD_WORKTREE" --repo "$REPO_DIR" --merge-back >> "$LOG_FILE" 2>&1 || true; else node "$WORKTREE_HELPER" cleanup --path "$AGENT_STEWARD_WORKTREE" --repo "$REPO_DIR" >> "$LOG_FILE" 2>&1 || true; fi',
    '    AGENT_STEWARD_WORKTREE=""',
    "  fi",
    "}",
    'cleanup() { cleanup_worktree; rmdir "$LOCK_FILE.d" 2>/dev/null || rm -rf "$LOCK_FILE.d" 2>/dev/null; }',
    "trap cleanup EXIT INT TERM",
    "",
    'if [ -n "$WORKDIR" ] && [ -d "$WORKDIR" ]; then',
    '  cd "$WORKDIR" || { log "[scheduler] Не удалось перейти в $WORKDIR"; exit 1; }',
    "fi",
    "",
    "# ST-143.2 (PL-125 parity с .cmd-обёрткой): жёсткий бюджетный гейт ДО создания",
    "# worktree и запуска агента. Код 3 от recorder — штатный пропуск (причина уже",
    "# в логе и истории); прочие коды — fail-open здесь, recorder сам fail-open.",
    'if [ -n "$RECORDER_FILE" ] && command -v node >/dev/null 2>&1; then',
    '  node "$RECORDER_FILE" --budget-gate "$TASK_NAME" "$LOG_FILE" >> "$LOG_FILE" 2>&1',
    "  BUDGET_GATE_STATUS=$?",
    '  if [ "$BUDGET_GATE_STATUS" -eq 3 ]; then',
    '    log "[scheduler] budget gate: run skipped (лимит превышен, см. причину выше)"',
    "    exit 0",
    "  fi",
    "fi",
    "",
    "# W-1 (0.0.6): одноразовый git worktree. Ошибка создания — fail-closed:",
    "# задача не должна молча работать в основном дереве репозитория.",
    'if [ "$WORKTREE_MODE" = "1" ]; then',
    '  if [ -z "$WORKTREE_HELPER" ] || ! command -v node >/dev/null 2>&1; then',
    '    log "[scheduler] ОШИБКА: помощник worktree недоступен (нет node или worktree-run.js). Запуск отменён."',
    "    exit 1",
    "  fi",
    '  AGENT_STEWARD_WORKTREE="$(node "$WORKTREE_HELPER" --repo "$REPO_DIR" --task "$TASK_NAME" 2>> "$LOG_FILE" | tail -n 1)"',
    '  if [ -z "$AGENT_STEWARD_WORKTREE" ]; then',
    "    log \"[scheduler] ОШИБКА: не удалось создать git worktree для '$TASK_NAME' — запуск отменён.\"",
    "    exit 1",
    "  fi",
    "  export AGENT_STEWARD_WORKTREE",
    '  export AGENT_STEWARD_WORKTREE_REPO="$REPO_DIR"',
    '  log "[scheduler] Git worktree: $AGENT_STEWARD_WORKTREE"',
    '  cd "$AGENT_STEWARD_WORKTREE" || { log "[scheduler] Не удалось перейти в worktree $AGENT_STEWARD_WORKTREE"; exit 1; }',
    '  WORKDIR="$AGENT_STEWARD_WORKTREE"',
    "fi",
    "",
    ...(guards
      ? [
          "# W-3 (0.0.6): guard-условия до запуска opencode. Код 4 — штатный skip,",
          "# ненулевой код — ошибка проверки. В обоих случаях opencode не запускается,",
          "# а созданный worktree убирается через trap cleanup.",
          'if [ -n "$GUARD_HELPER" ] && [ -n "$GUARD_B64" ]; then',
          '  node "$GUARD_HELPER" --cwd "$PWD" --guards-b64 "$GUARD_B64" >> "$LOG_FILE" 2>&1',
          "  GUARD_STATUS=$?",
          '  if [ "$GUARD_STATUS" -eq 4 ]; then',
          '    log "[scheduler] guard: run skipped (условия не выполнены)"',
          '    if [ -n "$RECORDER_FILE" ] && command -v node >/dev/null 2>&1; then',
          '      node "$RECORDER_FILE" --skip "$TASK_NAME" "$GUARD_SKIP_B64" >> "$LOG_FILE" 2>&1 || true',
          "    fi",
          "    exit 0",
          '  elif [ "$GUARD_STATUS" -ne 0 ]; then',
          '    log "[scheduler] ОШИБКА: guard helper завершился с кодом $GUARD_STATUS — запуск отменён."',
          "    exit 1",
          "  fi",
          "fi",
          "",
        ]
      : []),
    "# Спринт 21: env-переменные workspace. Файл пишет плагин, значения не логируются.",
    'if [ -n "$ENV_FILE" ] && [ -f "$ENV_FILE" ]; then',
    '  while IFS= read -r env_line || [ -n "$env_line" ]; do',
    "    env_line=\"${env_line%$'\\r'}\"",
    "    case \"$env_line\" in ''|'#'*) continue ;; esac",
    '    env_key="${env_line%%=*}"',
    '    env_value="${env_line#*=}"',
    '    case "$env_key" in *[!A-Za-z0-9_]*) continue ;; esac',
    '    case "$env_key" in [A-Za-z_]*) ;; *) continue ;; esac',
    // P2-21: неразрешённая ссылка означает, что секрет удалён/переименован.
    // Запускать агента с литералом "${secret:NAME}" нельзя — fail closed.
    '    case "$env_value" in',
    "      *'${secret:'*)",
    '        log "[scheduler] ОШИБКА: переменная $env_key содержит неразрешённый секрет (\\${secret:...}). Запуск отменён."',
    "        exit 78",
    "        ;;",
    "    esac",
    '    export "$env_key=$env_value"',
    '  done < "$ENV_FILE"',
    '  log "[scheduler] Переменные окружения workspace загружены."',
    "fi",
    "",
    'if [ -n "$WORKSPACE_NAME" ]; then',
    '  GIT_BRANCH="$(git -C "$WORKDIR" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"',
    '  GIT_REMOTE="$(git -C "$WORKDIR" remote get-url origin 2>/dev/null || true)"',
    '  [ -n "$GIT_BRANCH" ] || GIT_BRANCH="-"',
    '  [ -n "$GIT_REMOTE" ] || GIT_REMOTE="-"',
    '  log "[workspace] name=$WORKSPACE_NAME, cwd=$WORKDIR, branch=$GIT_BRANCH, remote=$GIT_REMOTE"',
    "fi",
    "",
    "# Role-scoped tools: права переданы в opencode через OPENCODE_CONFIG_CONTENT",
    "# (реальные allow/deny permissions, не metadata-only). Здесь только лог.",
    'if [ -n "$ALLOWED_TOOLS" ] || [ -n "$DENIED_TOOLS" ]; then',
    '  log "[role-scoped] allowed=[$ALLOWED_TOOLS], denied=[$DENIED_TOOLS]"',
    "fi",
    "",
    "# P-3.2: для не-opencode харнесса проверять opencode в PATH не нужно.",
    'if [ -z "${AGENT_COMMAND_PATH:-}" ] && [ -z "$HARNESS_COMMAND_PATH" ] && ! command -v opencode >/dev/null 2>&1; then',
    '  log "[scheduler] ОШИБКА: opencode не найден в PATH ($PATH)."',
    "  exit 127",
    "fi",
    "",
    'PROMPT="$(cat "$PROMPT_FILE" 2>/dev/null || true)"',
    "# W-1: сообщаем агенту, что он работает в одноразовом git worktree.",
    'if [ -n "${AGENT_STEWARD_WORKTREE:-}" ]; then',
    "  # ST-111.3: все артефакты пишем по абсолютному пути worktree, а не в сессионный каталог.",
    '  export AGENT_STEWARD_ARTIFACT_DIR="$AGENT_STEWARD_WORKTREE"',
    '  PROMPT="[agent-steward] Рабочая директория запуска - одноразовый git worktree: $AGENT_STEWARD_WORKTREE',
    "  [agent-steward] ST-111.3: все артефакты (reports/, вывод quality gate) создавать по абсолютному пути $AGENT_STEWARD_WORKTREE; не писать в сессионный каталог.",
    '$PROMPT"',
    "fi",
    "# T-09: backstop размера промпта на POSIX (argv ограничен MAX_ARG_STRLEN",
    "# 128 КиБ на аргумент в Linux). Считаем байты, а не символы. Лимит включает",
    "# завершающий NUL, поэтому максимум полезных данных — 131071 байт (B11.2).",
    'PROMPT_BYTES="$(printf %s "$PROMPT" | wc -c | tr -d \' \')"',
    'if [ "$PROMPT_BYTES" -ge 131072 ] 2>/dev/null; then',
    '  log "[scheduler] ОШИБКА: промпт слишком длинный для argv POSIX: ${PROMPT_BYTES} байт (максимум 131071)."',
    "  exit 1",
    "fi",
    'START_EPOCH="$(date +%s)"',
    "STARTED_AT=\"$(date -u '+%Y-%m-%dT%H:%M:%SZ')\"",
    // PL-25: снимаем состояние рабочего дерева до запуска ИИ; перед гейтом сверяем.
    'WT_SNAPSHOT=""',
    'GATE_FILES_SNAPSHOT=""',
    'if [ -n "$QUALITY_GATE" ] && [ -n "$GATE_SNAPSHOT" ] && [ -n "$GATE_INTEGRITY" ] && [ -n "$WORKDIR" ] && [ -f "$GATE_INTEGRITY" ]; then',
    '  WT_SNAPSHOT="${GATE_SNAPSHOT%.json}.worktree.json"',
    '  ALLOW_ARGS=""',
    // ST-114.6: при наличии точного манифеста широкий PL-150-префикс в verify не применяем.
    '  EFFECTIVE_ALLOW="$GATE_ALLOW_PATHS"',
    '  if [ -n "$GATE_SELF_EDIT_EXPLICIT" ]; then EFFECTIVE_ALLOW="$GATE_SELF_EDIT_FILES"; fi',
    '  if [ -n "$EFFECTIVE_ALLOW" ]; then ALLOW_ARGS="--allow $EFFECTIVE_ALLOW"; fi',
    '  SELF_EDIT_ARGS=""',
    '  if [ -n "$GATE_SELF_EDIT_FILES" ]; then SELF_EDIT_ARGS="--self-edit $GATE_SELF_EDIT_FILES"; fi',
    '  node "$GATE_INTEGRITY" worktree-snapshot --dir "$WORKDIR" --out "$WT_SNAPSHOT" $ALLOW_ARGS $SELF_EDIT_ARGS >> "$LOG_FILE" 2>&1 || true',
    // ST-119.1: baseline гейт-файлов. --allow не передаём: подмена теста должна
    // детектироваться даже в путях, которые задача вправе менять.
    '  GATE_FILES_SNAPSHOT="${GATE_SNAPSHOT%.json}.gatefiles.json"',
    '  node "$GATE_INTEGRITY" gate-files-snapshot --dir "$WORKDIR" --out "$GATE_FILES_SNAPSHOT" >> "$LOG_FILE" 2>&1 || true',
    "fi",
    "EXIT_CODE=0",
    'ERROR_MESSAGE=""',
    'PRE_FLIGHT_STATUS="skipped"',
    'POST_FLIGHT_STATUS="skipped"',
    "SUSPICIOUS_PASS=0",
    "SKIP_MAIN=0",
    "",
    "log \"[scheduler] Запуск задачи '$TASK_NAME'...\"",
    "",
    "# Crash recovery: фиксируем начало до pre-flight. Если процесс убьют,",
    "# останется finished_at = NULL и recovery при следующем старте пометит error.",
    'RUN_ID=""',
    'if [ -n "$RECORDER_FILE" ] && command -v node >/dev/null 2>&1; then',
    '  RUN_ID="$(node "$RECORDER_FILE" --start "$TASK_NAME" "$STARTED_AT" 2>> "$LOG_FILE" | tail -n 1)"',
    "fi",
    // ST-ART-1: ID и метка начала доступны агенту и внешнему quality gate.
    'export AGENT_STEWARD_RUN_ID="${RUN_ID:-}"',
    'export AGENT_STEWARD_RUN_STARTED_AT="$STARTED_AT"',
    "",
    // PL-7.2: отдельный вызов хука с разделением stdout/stderr и structured логом.
    "hook_output() {",
    '  local phase="$1" code="$2" out="$3" err="$4" helper',
    '  if [ -z "$RECORDER_FILE" ] || ! command -v node >/dev/null 2>&1; then',
    "    return 0",
    "  fi",
    '  helper="$(dirname "$RECORDER_FILE")/hook-output.js"',
    '  [ -f "$helper" ] || return 0',
    '  node "$helper" "$phase" "$TASK_NAME" "$code" "$out" "$err" "${RUN_ID:-}" >> "$LOG_FILE" 2>&1 || true',
    "}",
    "run_hook_captured() {",
    '  local phase="$1" command="$2" out err code',
    '  out="$(mktemp)"',
    '  err="$(mktemp)"',
    '  run_with_timeout "$GATE_TIMEOUT_SECONDS" bash -c "$command" >"$out" 2>"$err"',
    "  code=$?",
    '  cat "$out" >> "$LOG_FILE"',
    '  cat "$err" >> "$LOG_FILE"',
    '  hook_output "$phase" "$code" "$out" "$err"',
    '  rm -f "$out" "$err"',
    "  return $code",
    "}",
    "",
    "# Pre-flight: выполняется до основной задачи. Ненулевой код отменяет запуск.",
    'if [ -n "$BEFORE_SCRIPT" ]; then',
    '  log "[scheduler] Pre-flight: $BEFORE_SCRIPT"',
    '  run_hook_captured "preFlight" "$BEFORE_SCRIPT"',
    "  PRE_CODE=$?",
    '  if [ "$PRE_CODE" -ne 0 ]; then',
    "    # PL-6.1: last command in a hook defines the exit code — add explicit exit 0.",
    '    log "[scheduler] ОШИБКА: Pre-flight script failed (код $PRE_CODE). Завершите хук явным exit 0 (например: rm -f \"$path\" || true; exit 0)."',
    '    PRE_FLIGHT_STATUS="error"',
    '    ERROR_MESSAGE="Pre-flight script failed"',
    "    EXIT_CODE=1",
    "    SKIP_MAIN=1",
    "  else",
    '    PRE_FLIGHT_STATUS="success"',
    '    log "[scheduler] Pre-flight успешно завершён."',
    "  fi",
    "fi",
    "",
    'if [ "$SKIP_MAIN" -eq 0 ]; then',
    "",
    // BN-3: перед новым прогоном ограничиваем размер лога: без этого длинная
    // серия запусков бесконечно растёт, а get_task_logs/recorder читают весь файл.
    'if [ -f "$LOG_FILE" ]; then',
    '  LOG_BYTES=$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)',
    '  if [ "$LOG_BYTES" -gt 10485760 ]; then',
    '    TMP_LOG="${LOG_FILE}.rot.$$"',
    '    { printf \'[agent-steward] === Log rotated (size limit) ===\\n\'; tail -c 2097152 "$LOG_FILE"; } > "$TMP_LOG" 2>/dev/null && mv -f "$TMP_LOG" "$LOG_FILE" || rm -f "$TMP_LOG"',
    "  fi",
    "fi",
    "",
    // QA-P0.2: маркер границы реального прогона. Пишется без префикса времени,
    // чтобы extractLastRunLog() смог отсечь вывод предыдущих запусков и
    // подготовительные записи. До этой точки запуск мог быть отменён guard-ом
    // или pre-flight, поэтому маркер нельзя ставить раньше.
    'printf \'[agent-steward] === Run started %s (%s) ===\\n\' "$(date -u \'+%Y-%m-%dT%H:%M:%SZ\')" "$TASK_NAME" >> "$LOG_FILE" 2>/dev/null || true',
    "",
    "# Модель указывается только если задана — иначе OpenCode берёт свою по умолчанию.",
    "# exec важен: в фоновом режиме он заменяет подоболочку процессом opencode,",
    "# поэтому $! — это PID самого opencode, и watchdog убивает именно его.",
    "# Ветвление вместо массива: bash 3.2 (macOS) с set -u падает на пустом",
    '# "${ARR[@]}".',
    "run_opencode() {",
    "  # P-3.2: параметризация harness; значения по умолчанию сохраняют",
    "  # прежнее поведение `opencode run --auto`.",
    '  if [ -n "$HARNESS_COMMAND_PATH" ]; then',
    '    AGENT_COMMAND_PATH="${AGENT_COMMAND_PATH:-$HARNESS_COMMAND_PATH}"',
    "  fi",
    '  AGENT_COMMAND_PATH="${AGENT_COMMAND_PATH:-opencode}"',
    "  # ST-63.11: AGENT_ARGS (строка) остаётся легаси-переопределением,",
    "  # а запечённые аргументы — массивом: пробелы внутри не теряются.",
    '  if [ -n "${AGENT_ARGS:-}" ]; then',
    '    read -r -a ARG_ARRAY <<< "$AGENT_ARGS"',
    "  else",
    '    ARG_ARRAY=( "${HARNESS_ARGS[@]}" )',
    "  fi",
    "  # QV-8: дочерний opencode run не загружает инструменты планировщика.",
    "  export AGENT_STEWARD_CHILD_RUN=1",
    "  # ST-65.45: session-scoped окружение интерактивного харнеса не должно",
    "  # попадать в дочерний агент (иначе он продолжает родительскую сессию).",
    "  unset OPENCODE_SESSION_ID",
    '  for _st65_env in $(compgen -e); do case "$_st65_env" in OPENCODE_SESSION*) unset "$_st65_env" ;; esac; done',
    "  # QA-HYB-14: явный id новой сессии opencode (только запечённые аргументы,",
    "  # первый аргумент — run); маркер в лог — recorder доберёт usage через",
    "  # `opencode session export` (текстовый V2-вывод токенов не содержит).",
    '  SESSION_USAGE_ID=""',
    '  if [ "$SESSION_MODE" != "reuse" ] && [ "$SESSION_MODE" != "last" ] && [ -z "${AGENT_ARGS:-}" ] && [ "${ARG_ARRAY[0]:-}" = "run" ]; then',
    '    SESSION_USAGE_ID="ses_$(date +%s)_$$_$RANDOM"',
    "    SESSION_USAGE_STANDALONE=0",
    '    for _sua in "${ARG_ARRAY[@]}"; do if [ "$_sua" = "--standalone" ]; then SESSION_USAGE_STANDALONE=1; fi; done',
    '    ARG_ARRAY=( "${ARG_ARRAY[@]}" --session "$SESSION_USAGE_ID" )',
    '    printf \'[agent-steward] opencode-session: id=%s standalone=%s\\n\' "$SESSION_USAGE_ID" "$SESSION_USAGE_STANDALONE" >> "$LOG_FILE" 2>/dev/null || true',
    "  fi",
    '  if [ "$SESSION_MODE" = "reuse" ]; then',
    '    if [ -n "$SESSION_FILE" ] && [ -f "$SESSION_FILE" ]; then',
    '      SESSION_ID="$(head -n 1 "$SESSION_FILE" 2>/dev/null | tr -d "\\r")"',
    "    fi",
    '    if [ -n "$SESSION_ID" ]; then',
    '      if [ -n "$MODEL" ]; then',
    '        exec "$AGENT_COMMAND_PATH" "${ARG_ARRAY[@]}" --session "$SESSION_ID" --model "$MODEL" -- "$PROMPT"',
    "      else",
    '        exec "$AGENT_COMMAND_PATH" "${ARG_ARRAY[@]}" --session "$SESSION_ID" -- "$PROMPT"',
    "      fi",
    "    else",
    '      if [ -n "$MODEL" ]; then',
    '        exec "$AGENT_COMMAND_PATH" "${ARG_ARRAY[@]}" --model "$MODEL" -- "$PROMPT"',
    "      else",
    '        exec "$AGENT_COMMAND_PATH" "${ARG_ARRAY[@]}" -- "$PROMPT"',
    "      fi",
    "    fi",
    '  elif [ "$SESSION_MODE" = "last" ]; then',
    '    if [ -n "$MODEL" ]; then',
    '      exec "$AGENT_COMMAND_PATH" "${ARG_ARRAY[@]}" --continue --model "$MODEL" -- "$PROMPT"',
    "    else",
    '      exec "$AGENT_COMMAND_PATH" "${ARG_ARRAY[@]}" --continue -- "$PROMPT"',
    "    fi",
    "  else",
    '    if [ -n "$MODEL" ]; then',
    '      exec "$AGENT_COMMAND_PATH" "${ARG_ARRAY[@]}" --model "$MODEL" -- "$PROMPT"',
    "    else",
    '      exec "$AGENT_COMMAND_PATH" "${ARG_ARRAY[@]}" -- "$PROMPT"',
    "    fi",
    "  fi",
    "}",
    "",
    // CR-15: пороги сторожа прогресса — паритет env PS-обёртки
    // (AGENT_STEWARD_PROGRESS_*; минимум тот же, что у PS: poll 2, stall/grace 30).
    "# CR-15: сторож прогресса — паритет PS (ST-129.1/QA-HYB-5/QA-HYB-11/CR-10).",
    "# PS дополнительно пробует CPU/GPU сервера инференса; здесь активность —",
    "# смена лога и (для локальных моделей) смена ответа Ollama /api/ps.",
    "PROGRESS_WATCH_ENABLED=1",
    'if [ "${AGENT_STEWARD_PROGRESS_WATCH:-}" = "0" ]; then PROGRESS_WATCH_ENABLED=0; fi',
    "PROGRESS_POLL=10",
    'case "${AGENT_STEWARD_PROGRESS_POLL_SEC:-}" in',
    "  ''|*[!0-9]*) ;;",
    '  *) PROGRESS_POLL="$AGENT_STEWARD_PROGRESS_POLL_SEC"; if [ "$PROGRESS_POLL" -lt 2 ]; then PROGRESS_POLL=2; fi ;;',
    "esac",
    "PROGRESS_STALL=180",
    'case "${AGENT_STEWARD_PROGRESS_STALL_SEC:-}" in',
    "  ''|*[!0-9]*) ;;",
    '  *) PROGRESS_STALL="$AGENT_STEWARD_PROGRESS_STALL_SEC"; if [ "$PROGRESS_STALL" -lt 30 ]; then PROGRESS_STALL=30; fi ;;',
    "esac",
    "PROGRESS_COLD_START=180",
    'case "${AGENT_STEWARD_PROGRESS_COLD_START_SEC:-}" in',
    "  ''|*[!0-9]*) ;;",
    '  *) PROGRESS_COLD_START="$AGENT_STEWARD_PROGRESS_COLD_START_SEC"; if [ "$PROGRESS_COLD_START" -lt 30 ]; then PROGRESS_COLD_START=30; fi ;;',
    "esac",
    "PROGRESS_FIRST_TOKEN=120",
    'case "${AGENT_STEWARD_PROGRESS_FIRST_TOKEN_SEC:-}" in',
    "  ''|*[!0-9]*) ;;",
    '  *) PROGRESS_FIRST_TOKEN="$AGENT_STEWARD_PROGRESS_FIRST_TOKEN_SEC"; if [ "$PROGRESS_FIRST_TOKEN" -lt 30 ]; then PROGRESS_FIRST_TOKEN=30; fi ;;',
    "esac",
    "PROGRESS_IS_LOCAL=0",
    'case "$MODEL" in ollama/*|lmstudio/*|local/*|llamacpp/*|vllm/*) PROGRESS_IS_LOCAL=1 ;; esac',
    'PROGRESS_OLLAMA_URL="${AGENT_STEWARD_OLLAMA_URL:-http://127.0.0.1:11434}"',
    'PROGRESS_OLLAMA_URL="${PROGRESS_OLLAMA_URL%/}"',
    "",
    "# Всегда запускаем в фоне, чтобы watchdog мог завершить процесс по таймауту.",
    "# TIMEOUT_SECONDS=0 — ждём без watchdog.",
    "# T-10: как и в run_with_timeout, opencode запускается в собственной группе",
    "# процессов (exec внутри run_opencode сохраняет лидера группы), поэтому",
    "# watchdog убивает всё дерево, а внуки не переживают таймаут.",
    // Маркер мог остаться от предыдущего запуска (краш до очистки).
    'rm -f "$TIMEOUT_MARKER" 2>/dev/null || true',
    'rm -f "$PROGRESS_MARKER" 2>/dev/null || true',
    "set -m 2>/dev/null || true",
    'run_opencode >> "$LOG_FILE" 2>&1 &',
    "CHILD=$!",
    "set +m 2>/dev/null || true",
    'if [ "$TIMEOUT_SECONDS" -gt 0 ] 2>/dev/null; then',
    "  (",
    "    WD_SLEEP_PID=",
    '    trap \'if [ -n "$WD_SLEEP_PID" ]; then kill "$WD_SLEEP_PID" 2>/dev/null || true; fi; exit 0\' TERM INT',
    '    sleep "$TIMEOUT_SECONDS" &',
    "    WD_SLEEP_PID=$!",
    '    wait "$WD_SLEEP_PID" 2>/dev/null || true',
    '    : > "$TIMEOUT_MARKER" 2>/dev/null || true',
    '    kill -TERM -- "-$CHILD" 2>/dev/null || kill -TERM "$CHILD" 2>/dev/null',
    "    sleep 5 &",
    "    WD_SLEEP_PID=$!",
    '    wait "$WD_SLEEP_PID" 2>/dev/null || true',
    '    kill -KILL -- "-$CHILD" 2>/dev/null || kill -KILL "$CHILD" 2>/dev/null',
    "  ) &",
    "  WATCHDOG=$!",
    "fi",
    "# ST-121.1: отдельный сторож бюджета — раз в 30 с проверяет usage в логе",
    "# и историю; код 3 от recorder означает превышение лимита и kill дерева.",
    'if [ -n "$RECORDER_FILE" ] && [ -n "$TASK_NAME" ] && command -v node >/dev/null 2>&1; then',
    "  (",
    '    while kill -0 "$CHILD" 2>/dev/null; do',
    "      sleep 30",
    '      kill -0 "$CHILD" 2>/dev/null || break',
    '      node "$RECORDER_FILE" --inflight-gate "$TASK_NAME" "$LOG_FILE" >> "$LOG_FILE" 2>&1',
    "      BUDGET_CODE=$?",
    '      if [ "$BUDGET_CODE" -eq 3 ]; then',
    "        printf '[agent-steward] ST-121.1: прогон остановлен - превышен бюджет $/токенов.\\n' >> \"$LOG_FILE\" 2>/dev/null || true",
    '        kill -TERM -- "-$CHILD" 2>/dev/null || kill -TERM "$CHILD" 2>/dev/null',
    "        sleep 5",
    '        kill -KILL -- "-$CHILD" 2>/dev/null || kill -KILL "$CHILD" 2>/dev/null',
    "        break",
    "      fi",
    "    done",
    "  ) &",
    "  BUDGET_WATCH=$!",
    "fi",
    // CR-15: сторож прогресса. Тик каждые PROGRESS_POLL с: смена штампа лога
    // (mtime+размер) и ответа /api/ps — активность; хвост текущего прогона —
    // compaction-opener (QA-HYB-5, 60 с), невалидные tool-call (QA-HYB-11, ≥3)
    // и одинаковые tool-call (CR-10, ≥5) останавливают прогон до timeoutSeconds.
    // Stall меряется wall-clock от последней активности (TI-5), grace холодной
    // загрузки/первого токена — как у PS для локальных моделей.
    'if [ "$PROGRESS_WATCH_ENABLED" -eq 1 ]; then',
    "  (",
    "    PW_START=$(date +%s)",
    '    PW_BASELINE=""',
    "    PW_LAST_ACTIVITY_AT=0",
    "    PW_OPENER_TICKS=0",
    "    PW_MODEL_PRESENT=0",
    "    PW_MODEL_LOADED_AT=0",
    '    PW_LAST_PS=""',
    "    PW_OPENER_MAX=$(( (60 + PROGRESS_POLL - 1) / PROGRESS_POLL ))",
    '    if [ "$PW_OPENER_MAX" -lt 3 ]; then PW_OPENER_MAX=3; fi',
    '    while kill -0 "$CHILD" 2>/dev/null; do',
    '      sleep "$PROGRESS_POLL"',
    '      kill -0 "$CHILD" 2>/dev/null || break',
    "      PW_NOW=$(date +%s)",
    '      PW_STAMP=""',
    '      if [ -f "$LOG_FILE" ]; then',
    "        PW_SIZE=$(wc -c < \"$LOG_FILE\" 2>/dev/null | tr -d ' ')",
    '        PW_MTIME=$(stat -c %Y "$LOG_FILE" 2>/dev/null || stat -f %m "$LOG_FILE" 2>/dev/null || echo 0)',
    '        PW_STAMP="$PW_MTIME:$PW_SIZE"',
    "      fi",
    '      if [ -z "$PW_BASELINE" ] || [ -z "$PW_STAMP" ]; then',
    '        PW_BASELINE="$PW_STAMP"',
    "        continue",
    "      fi",
    "      PW_ACTIVITY=0",
    '      if [ "$PW_STAMP" != "$PW_BASELINE" ]; then',
    '        PW_BASELINE="$PW_STAMP"',
    "        PW_ACTIVITY=1",
    "      fi",
    '      if [ "$PROGRESS_IS_LOCAL" -eq 1 ] && command -v curl >/dev/null 2>&1; then',
    '        PW_PS=$(curl -s --max-time 2 "$PROGRESS_OLLAMA_URL/api/ps" 2>/dev/null || true)',
    "        PW_NAME=$(printf '%s' \"$MODEL\" | sed 's#^[^/]*/##')",
    '        PW_CORE="$PW_NAME"',
    '        case "$PW_CORE" in *:latest) PW_CORE="${PW_CORE%:latest}" ;; esac',
    "        PW_PRESENT=0",
    '        case "$PW_PS" in *"$PW_NAME"*|*"$PW_CORE"*) PW_PRESENT=1 ;; esac',
    '        if [ "$PW_PRESENT" -eq 1 ] && [ "$PW_MODEL_PRESENT" -eq 0 ]; then',
    "          PW_MODEL_PRESENT=1",
    '          PW_MODEL_LOADED_AT="$PW_NOW"',
    '        elif [ "$PW_PRESENT" -eq 0 ]; then',
    "          PW_MODEL_PRESENT=0",
    "        fi",
    '        if [ -n "$PW_PS" ] && [ "$PW_PS" != "$PW_LAST_PS" ]; then PW_ACTIVITY=1; fi',
    '        PW_LAST_PS="$PW_PS"',
    "      fi",
    '      PW_FORCED=""',
    '      PW_TAIL=""',
    '      if [ -f "$LOG_FILE" ]; then',
    "        PW_MARK=$(grep -n '=== Run started ' \"$LOG_FILE\" 2>/dev/null | tail -n 1 | cut -d: -f1)",
    '        if [ -n "$PW_MARK" ]; then',
    '          PW_TAIL=$(tail -n "+$((PW_MARK + 1))" "$LOG_FILE" 2>/dev/null | tail -n 40)',
    "        else",
    '          PW_TAIL=$(tail -n 40 "$LOG_FILE" 2>/dev/null)',
    "        fi",
    "      fi",
    "      PW_LAST_CONTENT=$(printf '%s\\n' \"$PW_TAIL\" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//' | grep -v '^$' | grep -v '^\\[agent-steward\\]' | grep -v '^===' | grep -v '^\\[' | tail -n 1)",
    "      if [ -n \"$PW_LAST_CONTENT\" ] && printf '%s' \"$PW_LAST_CONTENT\" | grep -qi -E 'compressed the earlier context|What would you like to work on\\?'; then",
    "        PW_OPENER_TICKS=$((PW_OPENER_TICKS + 1))",
    "      else",
    "        PW_OPENER_TICKS=0",
    "      fi",
    '      if [ "$PW_OPENER_TICKS" -ge "$PW_OPENER_MAX" ]; then',
    "        PW_FORCED=\"QA-HYB-5: после compaction-opener'а запуск не дал содержательного вывода и tool-call'ов за 60 с — остановлен сторожем прогресса, а не дожидался timeoutSeconds.\"",
    "      fi",
    "      PW_INVALID=$(printf '%s\\n' \"$PW_TAIL\" | grep -c -i -E 'returned invalid tool ?call|invalid tool ?call|tool[_ -]?call arguments.*invalid' || true)",
    "      case \"$PW_INVALID\" in ''|*[!0-9]*) PW_INVALID=0 ;; esac",
    '      if [ -z "$PW_FORCED" ] && [ "$PW_INVALID" -ge 3 ]; then',
    '        PW_FORCED="QA-HYB-11: повторяющиеся невалидные tool-call аргументы ($PW_INVALID строк в хвосте лога) — локальная модель зациклена на битом JSON tool-call; остановлен сторожем прогресса, а не дожидался timeoutSeconds."',
    "      fi",
    "      PW_REPMAX=$(printf '%s\\n' \"$PW_TAIL\" | grep -E 'tools\\.[A-Za-z0-9_]+\\(' | tr -s ' \\t' ' ' | sed 's/^ //;s/ $//' | LC_ALL=C sort | uniq -c | awk '{ if ($1 > m) m = $1 } END { print m + 0 }')",
    "      case \"$PW_REPMAX\" in ''|*[!0-9]*) PW_REPMAX=0 ;; esac",
    '      if [ -z "$PW_FORCED" ] && [ "$PW_REPMAX" -ge 5 ]; then',
    '        PW_FORCED="CR-10: повторяющийся одинаковый tool-call ($PW_REPMAX раз в хвосте лога) — локальная модель зациклена на валидном, но неизменном вызове; остановлен сторожем прогресса, а не дожидался timeoutSeconds."',
    "      fi",
    '      if [ "$PW_ACTIVITY" -eq 1 ] && [ -z "$PW_FORCED" ]; then',
    '        PW_LAST_ACTIVITY_AT="$PW_NOW"',
    "        continue",
    "      fi",
    '      if [ -z "$PW_FORCED" ] && [ "$PROGRESS_IS_LOCAL" -eq 1 ]; then',
    '        if [ "$PW_MODEL_PRESENT" -eq 0 ] && [ $((PW_NOW - PW_START)) -lt "$PROGRESS_COLD_START" ]; then continue; fi',
    '        if [ "$PW_MODEL_PRESENT" -eq 1 ] && [ "$PW_LAST_ACTIVITY_AT" -eq 0 ] && [ $((PW_NOW - PW_MODEL_LOADED_AT)) -lt "$PROGRESS_FIRST_TOKEN" ]; then continue; fi',
    "      fi",
    '      if [ -n "$PW_FORCED" ]; then',
    '        PW_REASON="$PW_FORCED"',
    "      else",
    '        if [ "$PW_LAST_ACTIVITY_AT" -eq 0 ]; then PW_IDLE=$((PW_NOW - PW_START)); else PW_IDLE=$((PW_NOW - PW_LAST_ACTIVITY_AT)); fi',
    '        if [ "$PW_IDLE" -lt "$PROGRESS_STALL" ]; then continue; fi',
    '        if [ "$PROGRESS_IS_LOCAL" -eq 1 ]; then',
    '          PW_PHASE="stalled"',
    '          if [ "$PW_MODEL_PRESENT" -eq 0 ]; then PW_PHASE="loading"; elif [ "$PW_LAST_ACTIVITY_AT" -eq 0 ]; then PW_PHASE="waiting_first_token"; fi',
    '          PW_REASON="ST-129.1: локальная модель $MODEL остановлена сторожем прогресса, причина $PW_PHASE: лог и $PROGRESS_OLLAMA_URL/api/ps без прогресса $PROGRESS_STALL с. Последняя активность $PW_IDLE с назад."',
    "        else",
    '          PW_REASON="ST40-PLUGIN-1 / ST-82.1: делегирование не состоялось — агент остановлен сторожем прогресса (лог не менялся $PROGRESS_STALL с)."',
    "        fi",
    "      fi",
    '      printf \'[agent-steward] %s\\n\' "$PW_REASON" >> "$LOG_FILE" 2>/dev/null || true',
    '      printf \'%s\\n\' "$PW_REASON" > "$PROGRESS_MARKER" 2>/dev/null || true',
    '      kill -TERM -- "-$CHILD" 2>/dev/null || kill -TERM "$CHILD" 2>/dev/null',
    "      sleep 5",
    '      kill -KILL -- "-$CHILD" 2>/dev/null || kill -KILL "$CHILD" 2>/dev/null',
    "      break",
    "    done",
    "  ) &",
    "  PROGRESS_WATCH=$!",
    "fi",
    'wait "$CHILD"',
    "EXIT_CODE=$?",
    'if [ -n "${WATCHDOG:-}" ]; then',
    '  kill "$WATCHDOG" 2>/dev/null || true',
    '  wait "$WATCHDOG" 2>/dev/null || true',
    "fi",
    'if [ -n "${BUDGET_WATCH:-}" ]; then',
    '  kill "$BUDGET_WATCH" 2>/dev/null || true',
    '  wait "$BUDGET_WATCH" 2>/dev/null || true',
    "fi",
    'if [ -n "${PROGRESS_WATCH:-}" ]; then',
    '  kill "$PROGRESS_WATCH" 2>/dev/null || true',
    '  wait "$PROGRESS_WATCH" 2>/dev/null || true',
    "fi",
    "",
    "# Конфиг прав живёт только в переменной окружения — файл не создаётся.",
    "",
    "TIMED_OUT=0",
    // CR-15: маркер сторожа прогресса — причина останова вместо безликого кода.
    "PROGRESS_STALLED=0",
    'PROGRESS_REASON=""',
    'if [ -f "$PROGRESS_MARKER" ]; then',
    "  PROGRESS_STALLED=1",
    '  PROGRESS_REASON=$(head -n 1 "$PROGRESS_MARKER" 2>/dev/null || true)',
    '  if [ -z "$PROGRESS_REASON" ]; then PROGRESS_REASON="ST40-PLUGIN-1: агент остановлен сторожем прогресса (лог не менялся)"; fi',
    '  log "[agent-steward] ST40-PLUGIN-1: $PROGRESS_REASON"',
    "fi",
    // QW-7: классификатор квоты должен видеть только текущий прогон. Лог —
    // append-only, поэтому старая строка «Free usage limit reached» из прошлой
    // задачи вечно заставляла любую последующую ошибку выглядеть как квота.
    'QUOTA_SCOPE=""',
    'if [ -f "$LOG_FILE" ]; then',
    "  QUOTA_MARK=$(grep -n '=== Run started ' \"$LOG_FILE\" 2>/dev/null | tail -n 1 | cut -d: -f1)",
    '  if [ -n "$QUOTA_MARK" ]; then',
    '    QUOTA_SCOPE=$(tail -n "+$((QUOTA_MARK + 1))" "$LOG_FILE" 2>/dev/null)',
    "  fi",
    "fi",
    // QA-PORT-6: дочерний агент может упереться в лимит Free, а основной
    // завершиться успешно (fallback по PL-72). Классифицируем квоту по логу
    // независимо от кода выхода и сохраняем частичный вывод дочернего агента.
    "QUOTA_CHILD=0",
    "QUOTA_FIRST=0",
    'QUOTA_PARTIAL_LINES=""',
    "if printf '%s\\n' \"$QUOTA_SCOPE\" | grep -qE 'Free usage limit reached|Insufficient Balance|free usage limit'; then",
    "  QUOTA_FIRST=$(printf '%s\\n' \"$QUOTA_SCOPE\" | grep -nE 'Free usage limit reached|Insufficient Balance|free usage limit' | head -n 1 | cut -d: -f1)",
    '  QUOTA_CONTEXT=$(printf \'%s\\n\' "$QUOTA_SCOPE" | head -n "$QUOTA_FIRST" | tail -n 4)',
    "  if printf '%s\\n' \"$QUOTA_CONTEXT\" | grep -qiE 'subagent|sub-agent|explore|агент'; then QUOTA_CHILD=1; fi",
    '  if [ "$QUOTA_FIRST" -gt 1 ]; then',
    '    QUOTA_PARTIAL_LINES=$(printf \'%s\\n\' "$QUOTA_SCOPE" | head -n "$((QUOTA_FIRST - 1))" | tail -n 40)',
    "  fi",
    "fi",
    'if [ -f "$TIMEOUT_MARKER" ]; then',
    "  TIMED_OUT=1",
    "  EXIT_CODE=124",
    // 124 — общепринятый код coreutils timeout; маркер нужен, потому что
    // SIGTERM/SIGKILL сами по себе неотличимы от обычного падения.
    '  ERROR_MESSAGE="Таймаут: превышено ${TIMEOUT_SECONDS} с"',
    "  log \"[scheduler] Задача '$TASK_NAME' прервана по таймауту (${TIMEOUT_SECONDS} с).\"",
    // PL-83: квота/баланс модели — отдельный класс ошибки (код 126 + явная
    // подсказка и partial-diff), а не безликий «Код возврата 1».
    'elif [ "$EXIT_CODE" -eq 0 ] && [ "$QUOTA_CHILD" -eq 1 ]; then',
    // QA-PORT-6: не перебиваем успешный статус (основной агент сделал fallback),
    // но оставляем диагностику и частичный вывод дочернего агента.
    "  SAFE_NAME=$(printf '%s' \"$TASK_NAME\" | tr -c '[:alnum:]_-' '-')",
    '  QUOTA_PARTIAL="$REPO_DIR/reports/quota-$SAFE_NAME-partial.txt"',
    '  mkdir -p "$REPO_DIR/reports" 2>/dev/null || true',
    '  printf \'%s\\n\' "$QUOTA_PARTIAL_LINES" > "$QUOTA_PARTIAL" 2>/dev/null || true',
    '  log "[scheduler] QA-PORT-6: квота Free у дочернего агента; основной завершился успешно, частичный результат в $QUOTA_PARTIAL (fallback по PL-72)."',
    "elif [ \"$EXIT_CODE\" -ne 0 ] && printf '%s\\n' \"$QUOTA_SCOPE\" | grep -qE 'Free usage limit reached|Insufficient Balance|free usage limit'; then",
    "  QUOTA_REASON=$(printf '%s\\n' \"$QUOTA_SCOPE\" | grep -E 'Free usage limit reached|Insufficient Balance|free usage limit' | tail -n 1 | cut -c1-160)",
    "  SAFE_NAME=$(printf '%s' \"$TASK_NAME\" | tr -c '[:alnum:]_-' '-')",
    '  QUOTA_DIFF="$REPO_DIR/reports/quota-$SAFE_NAME.diff"',
    '  mkdir -p "$REPO_DIR/reports" 2>/dev/null || true',
    '  git -C "$WORKDIR" diff > "$QUOTA_DIFF" 2>&1 || true',
    '  QUOTA_LABEL="PL-83"',
    '  if [ "$QUOTA_CHILD" -eq 1 ]; then QUOTA_LABEL="QA-PORT-6: PL-83 в дочернем агенте"; fi',
    '  log "[scheduler] $QUOTA_LABEL: квота модели исчерпана: $QUOTA_REASON"',
    '  ERROR_MESSAGE="$QUOTA_LABEL: квота модели исчерпана ($QUOTA_REASON). Частичные правки сохранены в $QUOTA_DIFF. Перезапустите задачу с другой моделью: update_task name=$TASK_NAME model=provider/model"',
    "  EXIT_CODE=126",
    // CR-15: сторож прогресса — partial с причиной (паритет PS ST-82.1),
    // ниже квоты (PL-114 приоритетнее stall в вердикте PS) и выше generic.
    'elif [ "$PROGRESS_STALLED" -eq 1 ]; then',
    "  log \"[scheduler] Задача '$TASK_NAME' остановлена сторожем прогресса: $PROGRESS_REASON\"",
    '  ERROR_MESSAGE="$PROGRESS_REASON"',
    "  EXIT_CODE=126",
    'elif [ "$EXIT_CODE" -ne 0 ]; then',
    "  log \"[scheduler] Задача '$TASK_NAME' завершилась с кодом $EXIT_CODE.\"",
    '  ERROR_MESSAGE="Код возврата $EXIT_CODE"',
    "else",
    "  log \"[scheduler] Задача '$TASK_NAME' успешно завершена.\"",
    "fi",
    "",
    'GATE_DURATION_ARG="-"',
    'if [ -n "$QUALITY_GATE" ] && [ "$EXIT_CODE" -eq 0 ]; then',
    // G-1.2: сверяем входы гейта со snapshot'ом, снятым при создании задачи.
    "  GATE_INTEGRITY_OK=1",
    "  WORKTREE_FAIL=0",
    '  if [ -n "$GATE_SNAPSHOT" ] && [ -n "$GATE_INTEGRITY" ] && [ -f "$GATE_SNAPSHOT" ] && [ -f "$GATE_INTEGRITY" ]; then',
    '    node "$GATE_INTEGRITY" verify --snapshot "$GATE_SNAPSHOT" --gate-command "$QUALITY_GATE" --prompt-file "$PROMPT_FILE" --timeout "$GATE_TIMEOUT_SECONDS" >> "$LOG_FILE" 2>&1',
    "    VERIFY_CODE=$?",
    '    if [ "$VERIFY_CODE" -ne 0 ]; then GATE_INTEGRITY_OK=0; fi',
    "  else",
    "    GATE_INTEGRITY_OK=0",
    "  fi",
    '  if [ "$GATE_INTEGRITY_OK" -eq 1 ] && [ -n "$WT_SNAPSHOT" ] && [ -f "$WT_SNAPSHOT" ] && [ -n "$WORKDIR" ]; then',
    '    node "$GATE_INTEGRITY" worktree-verify --dir "$WORKDIR" --snapshot "$WT_SNAPSHOT" $ALLOW_ARGS >> "$LOG_FILE" 2>&1',
    "    WT_CODE=$?",
    '    if [ "$WT_CODE" -ne 0 ]; then GATE_INTEGRITY_OK=0; WORKTREE_FAIL=1; fi',
    "  fi",
    '  if [ "$GATE_INTEGRITY_OK" -eq 0 ]; then',
    '    if [ "$WORKTREE_FAIL" -eq 1 ]; then',
    '      log "[scheduler] ОШИБКА: рабочее дерево изменилось во время прогона — гейт не доверяем."',
    '      ERROR_MESSAGE="Quality Gate: рабочее дерево изменилось во время прогона"',
    "    else",
    '      log "[scheduler] ОШИБКА: целостность входов Quality Gate нарушена (snapshot mismatch)."',
    '      ERROR_MESSAGE="Quality Gate: целостность входов нарушена (snapshot mismatch)"',
    "    fi",
    "    EXIT_CODE=1",
    "  else",
    '    log "[scheduler] Запуск Quality Gate: $QUALITY_GATE"',
    "    GATE_START_MS=\"$(node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0)\"",
    '    run_with_timeout "$GATE_TIMEOUT_SECONDS" bash -c "$QUALITY_GATE" >> "$LOG_FILE" 2>&1',
    "    GATE_CODE=$?",
    "    GATE_END_MS=\"$(node -e 'process.stdout.write(String(Date.now()))' 2>/dev/null || echo 0)\"",
    "    GATE_DURATION_MS=$(( GATE_END_MS - GATE_START_MS ))",
    '    if [ "$GATE_DURATION_MS" -lt 0 ]; then GATE_DURATION_MS=0; fi',
    '    GATE_DURATION_ARG="$GATE_DURATION_MS"',
    '    if [ "$GATE_CODE" -ne 0 ]; then',
    '      log "[scheduler] ОШИБКА: Quality Gate провален. Код возврата: $GATE_CODE"',
    '      ERROR_MESSAGE="Quality Gate провален. Код возврата: $GATE_CODE"',
    "      EXIT_CODE=1",
    "    else",
    '      log "[scheduler] Quality Gate пройден."',
    // ST-119.1: гейт прошёл — сверяем гейт-файлы с baseline (код 3 = suspicious-pass).
    '      if [ -n "$GATE_FILES_SNAPSHOT" ] && [ -f "$GATE_FILES_SNAPSHOT" ] && [ -f "$GATE_INTEGRITY" ]; then',
    '        GATE_FILES_OUT="$(node "$GATE_INTEGRITY" gate-files-verify --dir "$WORKDIR" --snapshot "$GATE_FILES_SNAPSHOT" --task "$TASK_NAME" 2>&1)"',
    "        GATE_FILES_CODE=$?",
    '        printf \'%s\\n\' "$GATE_FILES_OUT" >> "$LOG_FILE"',
    '        if [ "$GATE_FILES_CODE" -eq 3 ]; then',
    "          SUSPICIOUS_PASS=1",
    "          SUSPICIOUS_REASON=\"$(printf '%s\\n' \"$GATE_FILES_OUT\" | grep -m1 'gate-integrity:' | sed 's/^.*gate-integrity: *//')\"",
    '          [ -n "$SUSPICIOUS_REASON" ] || SUSPICIOUS_REASON="suspicious-pass: гейт-файлы изменены после прогона"',
    '          if [ -n "$ERROR_MESSAGE" ]; then ERROR_MESSAGE="$SUSPICIOUS_REASON; $ERROR_MESSAGE"; else ERROR_MESSAGE="$SUSPICIOUS_REASON"; fi',
    '          log "[scheduler] ST-119.1: suspicious-pass — гейт прошёл, но гейт-файлы изменены; дифф в карантине, автоматически не применяется."',
    "        fi",
    "      fi",
    // ST-121.5: сверяем фактический git diff с declarative write-scope масками.
    '      if [ -f "$WRITE_SCOPE_MASKS" ]; then',
    '        WS_OUT="$(node "$WRITE_SCOPE_MASKS" verify --dir "$WORKDIR" --task "$TASK_NAME" 2>&1)"',
    "        WS_CODE=$?",
    '        printf \'%s\\n\' "$WS_OUT" >> "$LOG_FILE"',
    '        if [ "$WS_CODE" -eq 3 ]; then',
    "          SUSPICIOUS_PASS=1",
    "          WS_REASON=\"$(printf '%s\\n' \"$WS_OUT\" | grep -m1 'write-scope-masks:' | sed 's/^.*write-scope-masks: *//')\"",
    '          [ -n "$WS_REASON" ] || WS_REASON="suspicious-pass: файлы вне write-scope без маски"',
    '          if [ -n "$ERROR_MESSAGE" ]; then ERROR_MESSAGE="$WS_REASON; $ERROR_MESSAGE"; else ERROR_MESSAGE="$WS_REASON"; fi',
    '          log "[scheduler] ST-121.5: suspicious-pass — гейт прошёл, но diff вышел за write-scope; дифф в карантине."',
    "        fi",
    "      fi",
    // ST-ART-1: артефакт должен принадлежать этому запуску, а не остаться от вчерашнего.
    '      if [ -f "$ARTIFACT_SPEC" ] && [ -f "$ARTIFACT_FRESHNESS" ]; then',
    '        AF_OUT="$(node "$ARTIFACT_FRESHNESS" verify --spec "$ARTIFACT_SPEC" --run-id "${RUN_ID:-}" --started-at "$STARTED_AT" --cwd "$WORKDIR" --ledger "$ARTIFACT_LEDGER" 2>&1)"',
    "        AF_CODE=$?",
    '        printf \'%s\\n\' "$AF_OUT" >> "$LOG_FILE"',
    '        if [ "$AF_CODE" -eq 3 ]; then',
    "          SUSPICIOUS_PASS=1",
    "          AF_REASON=\"$(printf '%s\\n' \"$AF_OUT\" | grep -m1 'artifact-freshness:' | sed 's/^.*artifact-freshness: *//')\"",
    '          [ -n "$AF_REASON" ] || AF_REASON="suspicious-pass: артефакт не принадлежит запуску"',
    '          if [ -n "$ERROR_MESSAGE" ]; then ERROR_MESSAGE="$AF_REASON; $ERROR_MESSAGE"; else ERROR_MESSAGE="$AF_REASON"; fi',
    '          log "[scheduler] ST-ART-1: suspicious-pass — артефакт устарел или не имеет штампа текущего запуска."',
    "        fi",
    "      fi",
    "    fi",
    "  fi",
    "fi",
    "",
    "fi # конец блока основной задачи",
    "",
    "# Post-flight: выполняется ВСЕГДА, даже если основная задача упала.",
    'if [ -n "$AFTER_SCRIPT" ]; then',
    '  log "[scheduler] Post-flight: $AFTER_SCRIPT"',
    '  run_hook_captured "postFlight" "$AFTER_SCRIPT"',
    "  POST_CODE=$?",
    '  if [ "$POST_CODE" -ne 0 ]; then',
    '    log "[scheduler] ОШИБКА: Post-flight script failed (код $POST_CODE)."',
    '    POST_FLIGHT_STATUS="error"',
    '    if [ "$EXIT_CODE" -eq 0 ]; then',
    '      ERROR_MESSAGE="Post-flight script failed"',
    "      EXIT_CODE=1",
    "    fi",
    "  else",
    '    POST_FLIGHT_STATUS="success"',
    '    log "[scheduler] Post-flight успешно завершён."',
    "  fi",
    "fi",
    "",
    'END_EPOCH="$(date +%s)"',
    "DURATION_MS=$(( (END_EPOCH - START_EPOCH) * 1000 ))",
    'STATUS="error"',
    'if [ "$TIMED_OUT" -eq 1 ]; then STATUS="timeout"; elif [ "$PROGRESS_STALLED" -eq 1 ]; then STATUS="partial"; elif [ "$EXIT_CODE" -eq 0 ] && [ "$SUSPICIOUS_PASS" -eq 1 ]; then STATUS="partial"; elif [ "$EXIT_CODE" -eq 0 ]; then STATUS="success"; fi',
    'rm -f "$TIMEOUT_MARKER" 2>/dev/null || true',
    'rm -f "$PROGRESS_MARKER" 2>/dev/null || true',
    "",
    'SUSPICIOUS_ARG="-"',
    'if [ "$SUSPICIOUS_PASS" -eq 1 ]; then SUSPICIOUS_ARG="suspicious-pass"; fi',
    'if [ -n "$RECORDER_FILE" ] && command -v node >/dev/null 2>&1; then',
    '  if [ -n "$RUN_ID" ]; then',
    '    node "$RECORDER_FILE" --finish "$RUN_ID" "$TASK_NAME" "$STATUS" "$DURATION_MS" "$ERROR_MESSAGE" "-" "-" "$MODEL" "$PRE_FLIGHT_STATUS" "$POST_FLIGHT_STATUS" "$LOG_FILE" "$SUSPICIOUS_ARG" "$GATE_DURATION_ARG" >> "$LOG_FILE" 2>&1 || true',
    "  else",
    '    node "$RECORDER_FILE" "$TASK_NAME" "$STATUS" "$STARTED_AT" "$DURATION_MS" "$ERROR_MESSAGE" "-" "-" "$MODEL" "$PRE_FLIGHT_STATUS" "$POST_FLIGHT_STATUS" "$LOG_FILE" "$SUSPICIOUS_ARG" "$GATE_DURATION_ARG" >> "$LOG_FILE" 2>&1 || true',
    "  fi",
    "fi",
    "",
    // One-shot: снимаем задание с расписания после единственного запуска.
    // История уже записана, поэтому фоновая очистка не влияет на результат.
    ...(oneShotCleanupCommand ? [`(sleep 2; ${oneShotCleanupCommand}) >/dev/null 2>&1 &`, ""] : []),
    'exit "$EXIT_CODE"',
    "",
  ];

  return lines.join("\n");
}

/**
 * Записывает per-task bash-обёртку и делает её исполняемой.
 * Возвращает абсолютный путь к .sh-файлу.
 */
export async function writeBashWrapper(options: BashWrapperOptions): Promise<string> {
  await fs.mkdir(WRAPPER_DIR, { recursive: true });
  // locks/ нужен до первого запуска: обёртка берёт lock через mkdir.
  await fs.mkdir(path.dirname(options.lockFile), { recursive: true });
  const scriptPath = path.join(WRAPPER_DIR, `run-${options.sanitizedName}.sh`);
  const script = buildBashWrapperScript(options);
  await fs.writeFile(scriptPath, script, "utf8");
  await fs.chmod(scriptPath, 0o755);
  return scriptPath;
}

// Спринт 29.2 / 32: политика прав задачи.
//
// Actions OpenCode v2: read, edit, glob, grep, shell, subagent, skill, question,
// webfetch, websearch. deny для shell покрывает bash/Shell, deny для edit покрывает
// write/edit/apply_patch/remove.
//
// Базовая политика задаётся SchedulerSettings.permissions.defaultPolicy
// (hybrid по умолчанию: shell и question запрещены), deniedTools выигрывает,
// непустой allowedTools работает как allowlist и может вернуть действие.
// Единый резолвер — src/core/permissions.ts.
export function buildOpencodeConfig(
  allowedTools?: string[],
  deniedTools?: string[],
  policy?: PermissionPolicy,
  legacyShell?: boolean,
): string {
  return buildPermissionsConfig({ allowedTools, deniedTools, policy, legacyShell });
}
