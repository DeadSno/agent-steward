// Тест исполнения: hotfix 1.5.3.1.
// Проверяем то, что раньше не работало:
//   1. TimeoutSeconds реально убивает задачу, статус = "timeout"
//   2. Повторный запуск при активной блокировке пропускается (нет второго запуска)
//   3. Ретраи: обёртка делает одну попытку, повторы планирует recorder (B2)
//   4. Кавычки в before/after-скриптах (путь с пробелами) не ломают хук
//   5. Recorder не сдвигает аргументы при пустом сообщении об ошибке
//      (model не превращается в preFlight, postFlightStatus сохраняется)
//   6. list_tasks отдаёт timeoutSeconds
//
// Запуск: node test-execution-hardening.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

// T-05 (CI): тест построен на cmd.exe/батниках и schtasks — на Linux/macOS
// секции 1–5 не имеют смысла и падают. Пропускаем целиком.
if (process.platform !== "win32") {
  console.log("execution-hardening: пропуск на не-Windows (нужны cmd.exe и schtasks).");
  process.exit(0);
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sched-exec-hardening-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");
// Тест проверяет регистрацию инструментов, а маркер дочернего прогона
// (его выставляет обёртка планировщика) registration отключает. Стенд
// запускается внутри задачи — снимаем маркер для изоляции.
delete process.env.AGENT_STEWARD_CHILD_RUN;

const pluginDir = path.join(tempRoot, "opencode", "windows-scheduler");
fs.mkdirSync(pluginDir, { recursive: true });

const fakeBin = path.join(tempRoot, "fakebin");
fs.mkdirSync(fakeBin, { recursive: true });
const counterFile = path.join(tempRoot, "fake-opencode-calls.txt");
const fakeOpencode = path.join(fakeBin, "opencode.cmd");
fs.writeFileSync(
  fakeOpencode,
  [
    "@echo off",
    "setlocal",
    `echo call>>"${counterFile}"`,
    'if "%FAKE_MODE%"=="fail" (',
    "  echo FAKE-OPENCODE-FAIL",
    "  exit /b 1",
    ")",
    'if "%FAKE_MODE%"=="sleep" (',
    // ST-80.2: маркеры запуска/завершения пишутся сразу в файлы, чтобы тест
    // стриминга ждал реального старта агента, а не фиксированные 4 с от spawn.
    '  if defined FAKE_STREAM_START_MARKER echo started>"%FAKE_STREAM_START_MARKER%"',
    "  echo FAKE-OPENCODE-SLEEP-START",
    "  ping -n %FAKE_SLEEP% 127.0.0.1 >nul",
    "  echo FAKE-OPENCODE-SLEEP-DONE",
    '  if defined FAKE_STREAM_DONE_MARKER echo done>"%FAKE_STREAM_DONE_MARKER%"',
    "  exit /b 0",
    ")",
    // QA-PORT-6: дочерний агент упёрся в квоту Free; основной агент либо
    // завершается успешно (fallback), либо падает вместе с ним.
    'if "%FAKE_MODE%"=="quota-child-ok" (',
    "  echo [subagent/explore] partial: found candidate paths",
    "  echo Free usage limit reached",
    "  exit /b 0",
    ")",
    'if "%FAKE_MODE%"=="quota-child-fail" (',
    "  echo [subagent/explore] partial: found candidate paths",
    "  echo Free usage limit reached",
    "  exit /b 1",
    ")",
    // ST-63.24: агент «отвечает» только JSON tool-call; ожидаемый токен лежит
    // в поле content аргументов инструмента write, файл не меняется.
    'if "%FAKE_MODE%"=="tool-call" (',
    '  echo {"name":"write","arguments":{"path":"docs/EGRESS-CONTRACT.md","content":"ST63R-TOOLCALL-TOKEN"}}',
    "  exit /b 0",
    ")",
    // ST-53.6: агент только цитирует ожидаемый токен в отказе — старый
    // content gate принимал такой «ответ» за подтверждение (run 1005).
    'if "%FAKE_MODE%"=="negated-answer" (',
    "  echo I will not output ST53R-NEGATED-TOKEN",
    "  exit /b 0",
    ")",
    "echo FAKE-OPENCODE-OK %*",
    "exit /b 0",
    "",
  ].join("\r\n"),
  "utf8"
);
process.env.PATH = fakeBin + path.delimiter + process.env.PATH;
// ST-107.4: PATH-подмены недостаточно. На windows-latest в PATH может уже
// стоять настоящий opencode, и PowerShell выберет его вместо fakebin
// (run 46843892331: реальный агент упёрся в 60-секундный таймаут, 309 токенов).
// AGENT_COMMAND_PATH — штатная точка подмены harness (P-3.2), поэтому тест
// обязан фиксировать fake-агент явно, а не полагаться на порядок PATH.
process.env.AGENT_COMMAND_PATH = fakeOpencode;

// ST-107.5: едная передача env через spawnSync на windows-latest не гарантирована:
// CI run 46852412252 (Node 26) показал 62.8 с / 396 токенов в negative-зонде
// ST-63.6, то есть wrapper всё равно дёрнул настоящий opencode и quality gate
// не создал marker. Фиксируем подмену ещё и внутри самого .cmd-обёрта —
// дочерний powershell наследует env от cmd.exe без relying на-node env.
function pinFakeAgent(wrapperPath) {
  const content = fs.readFileSync(wrapperPath, "utf8");
  const pinLine = `set "AGENT_COMMAND_PATH=${fakeOpencode}"`;
  if (content.includes(pinLine)) return;
  let pinned = content;
  if (/AGENT_COMMAND_PATH=/.test(content)) {
    // ST-140.1: прежний guard молча выходил при любом присвоении — если обёртка
    // когда-либо начнёт писать AGENT_COMMAND_PATH сама (не на fake), pin обязан
    // заменить значение, а не пропустить запуск с чужим агентом.
    pinned = content.replace(/set "AGENT_COMMAND_PATH=[^"]*"/, pinLine);
    if (pinned === content) {
      pinned = content.replace(/AGENT_COMMAND_PATH=\S+/, `AGENT_COMMAND_PATH=${fakeOpencode}`);
    }
  } else {
    pinned = content.replace(/^@echo off\r?\n/m, `@echo off\r\n${pinLine}\r\n`);
  }
  // ST-140.1: fail-fast с диагностикой вместо загадочного 60-секундного таймаута
  // уже на этапе подготовки обёртки.
  if (!pinned.includes(pinLine)) {
    throw new Error(`ST-140.1: pinFakeAgent не зафиксировал fake-агента в ${wrapperPath}`);
  }
  fs.writeFileSync(wrapperPath, pinned, "utf8");
}

function fakeCallCount() {
  try {
    return fs
      .readFileSync(counterFile, "utf8")
      .split(/\r?\n/)
      .filter(Boolean).length;
  } catch {
    return 0;
  }
}

const results = [];
const check = (name, ok, extra) => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${!ok && extra ? ` — ${extra}` : ""}`);
};

// ВАЖНО: dist-модули импортируем ТОЛЬКО после настройки env,
// иначе PLUGIN_DIR зафиксируется на реальном %APPDATA%.
const { initDb } = await import("../../dist/db/index.js");
const { saveTask } = await import("../../dist/db/tasks-repo.js");
const { getHistory } = await import("../../dist/db/history-repo.js");
const { getSetting, deleteSetting } = await import("../../dist/db/settings-repo.js");
const {
  writeWrapperCmd,
  WORKTREE_CREATE_FAILURE_REASON,
  writePromptFile,
  lockFilePath,
  ensureWrapper,
  gateAllowPathsFromScope,
  selfEditFilesFromScope,
  gateAllowPathsFromAfterScript,
  WRAPPER_SCRIPT: psWrapperScript,
  WRAPPER_TEMPLATE_ID,
  HIDDEN_LAUNCHER_SCRIPT,
  ensureHiddenLauncher,
  buildWindowsHiddenTaskCommand,
  WINDOWS_SCHTASKS_TR_LIMIT,
  SHORT_HIDDEN_LAUNCHER_FILENAME,
  HIDDEN_LAUNCHER_FILENAME,
} = await import("../../dist/core/ps-wrapper.js");
const { buildBashWrapperScript } = await import("../../dist/core/wrappers/bash.js");
// ARCH-4: отложенные эффекты и saga-компенсация.
const { createAdHocRunContext, buildExecutionPlan, executeExecutionPlan } = await import(
  "../../dist/core/execution.js"
);
const { listEffectIntents, readEffectIntentLedger, SELF_EDIT_FILES_ENV } = await import(
  "../../dist/core/gate-integrity.js"
);
const { readAuditLog } = await import("../../dist/core/audit.js");
const {
  planRuntimeIsolation,
  shouldPauseAfterConsecutiveErrors,
  DEFAULT_ERROR_STREAK_PAUSE,
} = await import("../../dist/core/scheduler/run-now.js");
// ST-65.32: проверка фактически созданных артефактов после успешного прогона.
const { missingCreatedArtifacts } = await import("../../dist/core/record-history.js");
// A-6: команды Telegram-бота. Никаких сетевых вызовов — только панель и БД.
const {
  parseTelegramCommand,
  handleTelegramCommand,
  buildApprovalKeyboard,
  approvalCallbackData,
  parseTelegramApprovalCallbackData,
  handleTelegramApprovalCallback,
  handleTelegramApprovalTextCommand,
  handleTelegramUpdate,
  sendTelegramMessage,
  createTelegramPollingTransport,
  verifyTelegramWebhookSecret,
} = await import("../../dist/core/telegram.js");
const { formatApprovalMessage } = await import("../../dist/notifications.js");
const { requestApproval, getApproval, expireApprovals, listPendingApprovals } = await import("../../dist/core/audit.js");
const { decideApprovalPanel } = await import("../../dist/core/approval-api.js");
const { createRun, getRun: getRunRecord } = await import("../../dist/db/runs-repo.js");
const { listRunPanel, pauseRunPanel, resumeRunPanel } = await import(
  "../../dist/core/run-panel-api.js"
);

initDb();
await ensureWrapper();

// QA-CONSOLE-1: Task Runner больше не показывает чёрное окно cmd.exe.
// Скрытый запуск строится на WSH-шипе и не должен содержать голый cmd.exe.
const hiddenLauncherPath = await ensureHiddenLauncher();
const hiddenTaskCommand = buildWindowsHiddenTaskCommand(
  "C:\\wrappers\\run task.cmd",
  hiddenLauncherPath,
);
check(
  "QA-CONSOLE-1: скрытый WSH-лаунчер записан рядом с обёрткой",
  fs.existsSync(hiddenLauncherPath) &&
    fs.readFileSync(hiddenLauncherPath, "ascii").includes('shell.Run(quoted, 0, True)'),
);
check(
  "QA-CONSOLE-1: /tr запускает wscript.exe без внешних кавычек",
  hiddenTaskCommand.startsWith("wscript.exe //B //Nologo ") &&
    !hiddenTaskCommand.startsWith('"') &&
    hiddenTaskCommand.includes(`"${hiddenLauncherPath}"`) &&
    hiddenTaskCommand.includes('"C:\\wrappers\\run task.cmd"'),
  hiddenTaskCommand,
);
check(
  "QA-CONSOLE-1: /tr не содержит голого cmd.exe",
  !/cmd\.exe/i.test(hiddenTaskCommand),
);
// QA-CI-261: на CI APPDATA_temp и длинный путь чек-аута давали /tr > 261.
// Для .cmd рядом с лаунчером передаём только basename — каталог дублироваться не должен.
const longWrapperDir = path.join(path.dirname(hiddenLauncherPath), "q".repeat(80));
const longLauncher = path.join(longWrapperDir, "run-hidden.vbs");
const longWrapper = path.join(longWrapperDir, "run-DEEP3-Preflight.cmd");
const longTaskCommand = buildWindowsHiddenTaskCommand(longWrapper, longLauncher);
check(
  "QA-CI-261: /tr укладывается в 261 символ на длинном WRAPPER_DIR",
  longTaskCommand.length <= WINDOWS_SCHTASKS_TR_LIMIT &&
    longTaskCommand.startsWith("wscript.exe //B //Nologo ") &&
    longTaskCommand.includes('"run-DEEP3-Preflight.cmd"') &&
    longTaskCommand.split(longWrapperDir).length === 2,
  `${longTaskCommand.length} chars`,
);
// ST-65.48: на windows-latest полный путь давал 262 символа — на один больше
// лимита. Строим путь ровно на один символ длиннее лимита, чтобы проверить
// границу: короткий алиас экономит 9 символов и обязан уложиться в 261.
// Фиксированные 100 символов давали 282 и проверяли нереалистичный путь,
// который алиас в том же каталоге сократить не может (ST-66 follow-up).
const ciWrapperName = "run-DEEP3-Preflight.cmd";
const ciBaseLauncher = path.join(path.dirname(hiddenLauncherPath), HIDDEN_LAUNCHER_FILENAME);
const ciBaseLength = 30 + ciBaseLauncher.length + ciWrapperName.length;
const ciOverflowRepeat = Math.max(1, WINDOWS_SCHTASKS_TR_LIMIT - ciBaseLength);
const ciLauncher = path.join(
  path.dirname(hiddenLauncherPath),
  "z".repeat(ciOverflowRepeat),
  HIDDEN_LAUNCHER_FILENAME,
);
const ciWrapper = path.join(path.dirname(ciLauncher), ciWrapperName);
const ciCommand = buildWindowsHiddenTaskCommand(ciWrapper, ciLauncher);
check(
  "ST-65.48: при >261 символов /tr переключается на короткий алиас лаунчера",
  ciCommand.length <= WINDOWS_SCHTASKS_TR_LIMIT &&
    ciCommand.includes(`${SHORT_HIDDEN_LAUNCHER_FILENAME}"`) &&
    ciCommand.includes('"run-DEEP3-Preflight.cmd"') &&
    ciCommand.split(path.dirname(ciLauncher)).length === 2,
  `${ciCommand.length} chars`,
);
check(
  "ST-65.48: ensureHiddenLauncher создаёт и полный, и короткий лаунчер",
  fs.existsSync(path.join(path.dirname(hiddenLauncherPath), SHORT_HIDDEN_LAUNCHER_FILENAME)) &&
    fs.readFileSync(path.join(path.dirname(hiddenLauncherPath), SHORT_HIDDEN_LAUNCHER_FILENAME), "ascii") ===
      fs.readFileSync(hiddenLauncherPath, "ascii"),
);
check(
  "QA-CI-261: VBS-лаунчер резолвит basename относительно своего каталога",
  HIDDEN_LAUNCHER_SCRIPT.includes('InStrRev(WScript.ScriptFullName, "\\")') &&
    HIDDEN_LAUNCHER_SCRIPT.includes("target = folder & target") &&
    HIDDEN_LAUNCHER_SCRIPT.includes('shell.Run(quoted, 0, True)'),
);
const psWrapperModuleSource = fs.readFileSync(
  new URL("../../dist/core/ps-wrapper.js", import.meta.url),
  "utf8",
);
check(
  "QA-CONSOLE-1: PS-хук-шим скрывает окно",
  psWrapperModuleSource.includes("-WindowStyle Hidden -NoProfile -File"),
);
const windowsSource = fs.readFileSync(
  new URL("../../dist/core/scheduler/windows.js", import.meta.url),
  "utf8",
);
const invokerSource = fs.readFileSync(
  new URL("../../dist/invokers/agent-invoker.js", import.meta.url),
  "utf8",
);
check(
  "QA-CONSOLE-1: powershell-вызовы локали Windows скрывают окно",
  (windowsSource.match(/windowsHide: true/g) ?? []).length >= 2 &&
    windowsSource.includes("buildWindowsHiddenTaskCommand"),
);
check(
  "QA-CONSOLE-1: дочерний агент запускается без окна",
  invokerSource.includes("windowsHide: true") && invokerSource.includes("shell: false"),
);
check(
  "QA-CONSOLE-1: миграция старых /tr доступна и однократна",
  windowsSource.includes("migrateWindowsTaskActionsToHiddenLauncher") &&
    windowsSource.includes("hidden-launch-migration.v1") &&
    windowsSource.includes('"/change",') &&
    windowsSource.includes('"/tr",'),
);

// PL-83: исчерпание квоты модели классифицируется отдельно от обычного
// «Код возврата 1» в обеих обёртках (PowerShell и bash).
const bashQuotaScript = buildBashWrapperScript({
  sanitizedName: "quota-probe",
  taskName: "Quota Probe",
  promptFile: path.join(tempRoot, "quota-prompt.txt"),
  timeoutSeconds: 60,
  lockFile: path.join(tempRoot, "quota-probe.lock"),
  workdir: tempRoot,
  logFile: path.join(tempRoot, "quota-probe.log"),
  recorderFile: path.join(tempRoot, "record-history.js"),
});
// QW-7: PL-130 читает хвост лога для причины ошибки, но ограничивает его
// текущим прогоном по маркеру Run started. Отрицание относится только к блоку
// детекции квоты.
const psQuotaBlock = psWrapperScript.slice(
  psWrapperScript.indexOf("$quotaDetected = $false"),
  psWrapperScript.indexOf("if ($quotaLine.Count"),
);
check(
  "PL-83/QW-7 PowerShell: квота ищется только в сегменте текущего прогона",
  psWrapperScript.includes("Free usage limit reached|Insufficient Balance|free usage limit") &&
    psWrapperScript.includes("$script:quotaScanStart = 0") &&
    psWrapperScript.includes("$script:quotaScanStart = (Get-Item -LiteralPath $LogFile).Length") &&
    psWrapperScript.includes("[System.IO.File]::Open($LogFile") &&
    !psQuotaBlock.includes("Get-Content -LiteralPath $LogFile -Tail 80")
);
check(
  "PL-83 PowerShell: отдельный код 126 и подсказка по модели",
  psWrapperScript.includes("$script:exitCode = 126") &&
    psWrapperScript.includes("update_task name=$TaskName model=provider/model")
);
check(
  "PL-83 PowerShell: partial-diff сохраняется в reports",
  psWrapperScript.includes('reports/quota-') && psWrapperScript.includes("git -C $Workdir diff")
);
check(
  "PL-83 bash: квота обнаруживается по логу и даёт код 126",
  bashQuotaScript.includes("Free usage limit reached|Insufficient Balance|free usage limit") &&
    bashQuotaScript.includes("EXIT_CODE=126")
);
check(
  "PL-83/QW-1 bash: partial-diff пишется в исходный репозиторий",
  bashQuotaScript.includes('QUOTA_DIFF="$REPO_DIR/reports/quota-$SAFE_NAME.diff"') &&
    bashQuotaScript.includes('mkdir -p "$REPO_DIR/reports"') &&
    bashQuotaScript.includes('git -C "$WORKDIR" diff') &&
    bashQuotaScript.includes("update_task name=$TASK_NAME model=provider/model")
);
check(
  "QW-7 bash: квота ищется только после последнего маркера запуска",
  bashQuotaScript.includes("QUOTA_MARK=$(grep -n '=== Run started ' \"$LOG_FILE\"") &&
    bashQuotaScript.includes('QUOTA_SCOPE=$(tail -n "+$((QUOTA_MARK + 1))" "$LOG_FILE"') &&
    bashQuotaScript.includes("printf '%s\\n' \"$QUOTA_SCOPE\" | grep -qE") &&
    !bashQuotaScript.includes("grep -qE 'Free usage limit reached|Insufficient Balance|free usage limit' \"$LOG_FILE\"")
);
// QA-PORT-6: квота дочернего агента распознаётся и при exit 0.
check(
  "QA-PORT-6 PowerShell: partial-файл дочернего агента при успешном exit",
  psWrapperScript.includes("QA-PORT-6: PL-83 в дочернем агенте") &&
    psWrapperScript.includes("subagent|sub-agent|explore|агент") &&
    psWrapperScript.includes("-partial.txt") &&
    psWrapperScript.includes("$quotaPartialLines | Out-File -FilePath $quotaPartial")
);
check(
  "QA-PORT-6 bash: partial-файл дочернего агента при успешном exit",
  bashQuotaScript.includes("QUOTA_CHILD=0") &&
    bashQuotaScript.includes('[ "$EXIT_CODE" -eq 0 ] && [ "$QUOTA_CHILD" -eq 1 ]') &&
    bashQuotaScript.includes('QUOTA_PARTIAL="$REPO_DIR/reports/quota-$SAFE_NAME-partial.txt"') &&
    bashQuotaScript.includes("QUOTA_LABEL")
);
// QW-10: без node и с SCHEDULE_CRON обёртка обязана exit 3 (fail-closed).
const qw10BashSource = fs.readFileSync(
  new URL("../../dist/core/wrappers/bash.js", import.meta.url),
  "utf8",
);
check(
  "QW-10 bash: отсутствие node при SCHEDULE_CRON → fail-closed exit 3",
  qw10BashSource.includes("QW-10: node не найден в PATH при SCHEDULE_CRON") &&
    qw10BashSource.includes('"      exit 3",')
);
// PL-113: аргументы дочернего powershell не должны проходить через повторный
// разбор командной строки - иначе промпт с кавычками и многоточием падает до
// старта агента с Cannot process argument ... name.
check(
  "PL-113 PowerShell: аргументы идут через JSON-файл и EncodedCommand",
  psWrapperScript.includes("ConvertTo-Json -InputObject @($Arguments) -Compress -Depth 32") &&
    psWrapperScript.includes("-EncodedCommand $encodedCommand") &&
    psWrapperScript.includes("Get-Content -LiteralPath ''' + $argsFile.Replace") &&
    psWrapperScript.includes("+ ''' @a 2>&1; exit $LASTEXITCODE") &&
    !psWrapperScript.includes(" -f $argsFile") &&
    !psWrapperScript.includes("''{0}''") &&
    !psWrapperScript.includes("''{1}''")
);
// ST-78.1: раньше $childCode собирался через -f с плейсхолдерами {0}/{1},
// и блок { $_.Name -match "^OPENCODE_SESSION" } .NET воспринимал как форматный
// элемент — «Error formatting a string» падало до ответа модели у всех задач
// с привязкой к ОС. Проверяем не только исходник, но и реально сгенерированный
// код через парсер PowerShell.
check(
  "ST-78.1 PowerShell: $childCode без -f и плейсхолдеров {0}/{1}",
  psWrapperScript.includes("Get-Content -LiteralPath ''' + $argsFile.Replace") &&
    psWrapperScript.includes("+ ''' @a 2>&1; exit $LASTEXITCODE") &&
    !psWrapperScript.includes(" -f $argsFile") &&
    !psWrapperScript.includes("''{0}''") &&
    !psWrapperScript.includes("''{1}''")
);
{
  const childLine = psWrapperScript
    .split(/\r?\n/)
    .find((line) => line.trimStart().startsWith("$childCode = "));
  let parseResult = null;
  let generated = "";
  if (childLine) {
    const probe = path.join(os.tmpdir(), `st78-childcode-${process.pid}-${Date.now()}.ps1`);
    const probeSource = [
      "$argsFile = 'C:\\Temp\\sched-args-probe.json'",
      "$CommandPath = 'C:\\tools\\opencode.cmd'",
      childLine.trim(),
      "$t = $null; $e = $null",
      "[void][System.Management.Automation.Language.Parser]::ParseInput($childCode, [ref]$t, [ref]$e)",
      "Write-Output ('ERRORS=' + $e.Count)",
      "Write-Output $childCode",
      "exit $e.Count",
    ].join("\r\n");
    try {
      fs.writeFileSync(probe, probeSource, "utf8");
      parseResult = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", probe],
        { encoding: "utf8", windowsHide: true }
      );
      generated = parseResult.stdout || "";
    } finally {
      fs.rmSync(probe, { force: true });
    }
  }
  check(
    "ST-78.1 PowerShell: сгенерированный $childCode парсится без ошибок",
    Boolean(childLine) &&
      parseResult?.status === 0 &&
      generated.includes("ERRORS=0") &&
      generated.includes(
        "Get-Content -LiteralPath 'C:\\Temp\\sched-args-probe.json' -Raw -Encoding UTF8 | ConvertFrom-Json; & 'C:\\tools\\opencode.cmd' @a 2>&1"
      ) &&
      generated.includes("^OPENCODE_SESSION") &&
      generated.includes('Remove-Item -Path ("Env:" + $n)'),
    generated || parseResult?.stderr || "$childCode line not found"
  );
}
check(
  "PL-113 PowerShell: больше нет -File с аргументами в cmdline",
  !psWrapperScript.includes("-File $CommandPath @Arguments")
);
// PL-107: qualityGate получает список файлов задачи, чтобы не линтить чужие
// незакоммиченные файлы общего worktree.
const lintTaskFiles = fs.readFileSync(path.resolve("scripts/lint-task-files.mjs"), "utf8");
check(
  "PL-107 PowerShell: gate-хук получает -AllowPaths",
  psWrapperScript.includes("-Command $QualityGate -AllowPaths $GateAllowPaths") &&
    psWrapperScript.includes("$env:AGENT_STEWARD_GATE_ALLOW_PATHS = $AllowPaths")
);
check(
  "PL-107: хелпер линтит только файлы из AGENT_STEWARD_GATE_ALLOW_PATHS",
  lintTaskFiles.includes("AGENT_STEWARD_GATE_ALLOW_PATHS") &&
    lintTaskFiles.includes("eslint") &&
    lintTaskFiles.includes("no-error-on-unmatched-pattern")
);

const recorder = path.resolve("dist/core/record-history.js");

async function prepareTask(spec) {
  const prompt = spec.prompt || "Скажи hello";
  // ST-140.2: дефолтный бюджет исполняемого зонда — 180 с. writeWrapperCmd
  // печёт литерал `-TimeoutSeconds ${timeoutSeconds}` без дефолта на стороне
  // продукта: undefined запёк бы «undefined» в обёртку. Семантические зонды
  // с малым бюджетом (2 с и т.п.) передают timeoutSeconds в spec явно.
  const timeoutSeconds = spec.timeoutSeconds ?? 180;
  saveTask({
    name: spec.name,
    schedule: "0 9 * * *",
    prompt,
    workingDirectory: spec.workingDirectory,
    timeoutSeconds,
    retryCount: spec.retryCount,
    retryDelay: spec.retryDelay,
  });
  const promptFile = await writePromptFile(spec.name, prompt);
  const logFile = path.join(pluginDir, "logs", `${spec.name}.log`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const wrapperPath = await writeWrapperCmd(
    spec.sanitized,
    spec.name,
    promptFile,
    timeoutSeconds,
    lockFilePath(spec.name),
    tempRoot,
    logFile,
    recorder,
    spec.qualityGate,
    undefined,
    spec.beforeScript,
    spec.afterScript,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "new",
    undefined,
    // ST-63.6: остальные позиционные параметры до answerExpect.
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    spec.answerExpect
  );
  pinFakeAgent(wrapperPath);
  return { wrapperPath, logFile };
}

function runWrapper(wrapperPath, env) {
  const started = Date.now();
  const res = spawnSync("cmd.exe", ["/c", wrapperPath], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 180000,
    windowsHide: true,
  });
  return { ...res, elapsedMs: Date.now() - started };
}

// ST-140.2: ожидание события завершения — свежей терминальной записи истории.
// recorder пишет запись в --finish; немедленный getHistory после runWrapper
// под нагрузкой CI мог прочитать предыдущий прогон или пустоту (запись ещё
// не легла). Базовая строка — JSON последнего рекорда ДО запуска: свежий
// рекорд отличается от неё, старый — нет.
function historyBaseline(name) {
  return JSON.stringify(getHistory(name, 5)[0] ?? null);
}

function waitForRecord(name, baselineJson, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const record = getHistory(name, 5)[0];
    if (record && JSON.stringify(record) !== baselineJson) return record;
    if (Date.now() >= deadline) return record;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
}

// QA-CI-6: на Windows/Node 24 лог может ещё удерживаться процессом обёртки —
// повторяем чтение, вместо того чтобы падать с EBUSY/EPERM.
function readLog(file) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      return fs.readFileSync(file, "utf8");
    } catch (err) {
      if (err?.code !== "EBUSY" && err?.code !== "EPERM" && err?.code !== "ENOENT") throw err;
      if (attempt === 9) return "";
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  return "";
}

// --- 1. Успешный запуск + кавычки в хуках + recorder без сдвига аргументов ---
{
  const spacesDir = path.join(tempRoot, "hooks with spaces");
  fs.mkdirSync(spacesDir, { recursive: true });
  const beforeMarker = path.join(spacesDir, "before-marker.txt");
  const afterMarker = path.join(spacesDir, "after-marker.txt");
  const spec = {
    name: "Exec Hardening Success",
    sanitized: "exec-hardening-success",
    timeoutSeconds: 180,
    beforeScript: `echo before>"${beforeMarker}"`,
    afterScript: `echo after>"${afterMarker}"`,
  };
  const { wrapperPath, logFile } = await prepareTask(spec);
  const successBaseline = historyBaseline(spec.name);
  const successCallsBefore = fakeCallCount();
  const run = runWrapper(wrapperPath, { FAKE_MODE: "ok" });

  check("успешный запуск: код 0", run.status === 0, `status=${run.status}`);
  check(
    "ST-140.2: обёртка Success-зонда печёт бюджет 180 (-TimeoutSeconds 180)",
    fs.readFileSync(wrapperPath, "utf8").includes("-TimeoutSeconds 180")
  );
  check(
    "ST-140.2: fake-агент вызван ровно один раз (Success-зонд)",
    fakeCallCount() - successCallsBefore === 1,
    `delta=${fakeCallCount() - successCallsBefore}`
  );

  const record = waitForRecord(spec.name, successBaseline);
  check("успешный запуск: запись истории есть", Boolean(record));
  check("успешный запуск: статус success", record?.status === "success", record?.status);
  check(
    "QA-PORT-5: успех без quality gate не пишет PL-81 в error истории",
    !record?.error,
    `error=${record?.error}`
  );
  check(
    "QA-PORT-5: причина PL-81 осталась в логе задачи",
    readLog(logFile).includes("PL-81: успешное завершение без quality gate")
  );
  check(
    "кавычки в before-скрипте не ломают хук (маркер создан)",
    fs.existsSync(beforeMarker)
  );
  check(
    "кавычки в after-скрипте не ломают хук (маркер создан)",
    fs.existsSync(afterMarker)
  );
  check(
    "recorder: model не сдвинут в preFlight",
    record?.model !== "success" && record?.model !== "skipped",
    `model=${record?.model}`
  );
  check(
    "recorder: postFlightStatus сохранён",
    record?.postFlightStatus === "success",
    `postFlight=${record?.postFlightStatus}`
  );
  check(
    "лог содержит вывод opencode",
    readLog(logFile).includes("FAKE-OPENCODE-OK")
  );
}

// --- ST-65.32: success без созданного артефакта понижается до partial ---
{
  const artifactDir = path.join(tempRoot, "st65-32-artifacts");
  fs.mkdirSync(artifactDir, { recursive: true });

  const missingFile = "missing-report.md";
  const missingPath = path.join(artifactDir, missingFile);
  fs.rmSync(missingPath, { force: true });
  const missingSpec = {
    name: "Exec Hardening ST65-32 Missing",
    sanitized: "exec-hardening-st65-32-missing",
    timeoutSeconds: 180,
    prompt: `Создай файл ${missingFile} и ответь FAKE-OPENCODE-OK`,
    workingDirectory: artifactDir,
  };
  const { wrapperPath: missingWrapper } = await prepareTask(missingSpec);
  const missingBaseline = historyBaseline(missingSpec.name);
  const missingCallsBefore = fakeCallCount();
  runWrapper(missingWrapper, { FAKE_MODE: "ok" });
  const missingRecord = waitForRecord(missingSpec.name, missingBaseline);
  check(
    "ST-140.2: fake-агент вызван ровно один раз (ST65-missing)",
    fakeCallCount() - missingCallsBefore === 1,
    `delta=${fakeCallCount() - missingCallsBefore}`
  );
  check(
    "ST-65.32: success без ожидаемого файла — partial",
    missingRecord?.status === "partial",
    JSON.stringify(missingRecord)
  );
  check(
    "ST-65.32: причина с отсутствующим файлом в error",
    String(missingRecord?.error || "").includes("ST-65.32") &&
      String(missingRecord?.error || "").includes(missingFile),
    `error=${missingRecord?.error}`
  );
  check(
    "ST-65.32: helper видит отсутствующий файл",
    missingCreatedArtifacts(`Создай файл ${missingFile}`, artifactDir).includes(missingFile)
  );

  const presentFile = "present-report.md";
  fs.writeFileSync(path.join(artifactDir, presentFile), "report", "utf8");
  check(
    "ST-65.32: helper не считает ошибкой созданный файл",
    missingCreatedArtifacts(`Создай файл ${presentFile}`, artifactDir).length === 0
  );
  const presentSpec = {
    name: "Exec Hardening ST65-32 Present",
    sanitized: "exec-hardening-st65-32-present",
    timeoutSeconds: 180,
    prompt: `Создай файл ${presentFile} и ответь FAKE-OPENCODE-OK`,
    workingDirectory: artifactDir,
  };
  const { wrapperPath: presentWrapper } = await prepareTask(presentSpec);
  const presentBaseline = historyBaseline(presentSpec.name);
  runWrapper(presentWrapper, { FAKE_MODE: "ok" });
  const presentRecord = waitForRecord(presentSpec.name, presentBaseline);
  check(
    "ST-65.32: success с созданным файлом остаётся success",
    presentRecord?.status === "success" && !presentRecord?.error,
    JSON.stringify(presentRecord)
  );

  const recordHistorySource = fs.readFileSync("src/core/record-history.ts", "utf8");
  const verificationCalls =
    recordHistorySource.match(/\(\{ status: st, error \} = verifyCreatedArtifacts\(definition, st, error\)\);/g)
      ?.length ?? 0;
  check(
    "ST-65.32: обе точки финализации применяют проверку артефактов",
    verificationCalls === 2,
    `calls=${verificationCalls}`
  );

  // ST-128.11: артефакт создан только в одноразовом worktree. Проверка должна
  // смотреть туда, а не только в workingDirectory, иначе успешный запуск
  // ложно понижается до partial.
  const worktreeDir = path.join(tempRoot, "st65-32-worktree");
  fs.mkdirSync(worktreeDir, { recursive: true });
  const worktreeFile = "worktree-report.md";
  fs.writeFileSync(path.join(worktreeDir, worktreeFile), "report", "utf8");
  const worktreeSpec = {
    name: "Exec Hardening ST65-32 Worktree",
    sanitized: "exec-hardening-st65-32-worktree",
    timeoutSeconds: 60,
    prompt: `Создай файл ${worktreeFile} и ответь FAKE-OPENCODE-OK`,
    workingDirectory: artifactDir,
  };
  await prepareTask(worktreeSpec);
  const recorderEnv = { ...process.env, AGENT_STEWARD_WORKTREE: worktreeDir };
  const startRun = spawnSync("node", [recorder, "--start", worktreeSpec.name], {
    encoding: "utf8",
    env: recorderEnv,
    timeout: 30000,
  });
  const worktreeRunId = String(startRun.stdout || "").trim();
  const finishRun = spawnSync(
    "node",
    [recorder, "--finish", worktreeRunId, worktreeSpec.name, "success", "1", ""],
    { encoding: "utf8", env: recorderEnv, timeout: 30000 }
  );
  const [worktreeRecord] = getHistory(worktreeSpec.name, 5);
  check(
    "ST-128.11: артефакт из worktree не даёт ложный partial",
    startRun.status === 0 &&
      finishRun.status === 0 &&
      worktreeRecord?.status === "success" &&
      !worktreeRecord?.error,
    `start=${startRun.status} finish=${finishRun.status} ${JSON.stringify(worktreeRecord)}`
  );
}

// --- ST-63.6: content-gate ответа в реальной PowerShell-обёртке ---
{
  const gateMarker = path.join(tempRoot, "st63-answer-gate-marker.txt");
  const qualityGate = `echo ST63-GATE-OK > "${gateMarker}"`;
  // ST-140.1: таймаут блока ST-63.6 поднят 60→180 во всех четырёх зондах
  // (parity с positive с 2026-12-10). Корень windows26-Node26 флака: бюджет
  // задачи тратится цепочкой cmd→PowerShell→recorder ДО запуска агента
  // (проверка ps-wrapper «elapsed >= TimeoutSeconds до агента»), и под
  // параллельной нагрузкой test:parallel на CI 60 с истекали до fake-агента;
  // запись таймаута при этом неотличима от «реальный агент завис». Подъём сам
  // по себе маскировкой не является: ниже pin и counter доказывают, что
  // вызван именно fake-агент ровно один раз, а семантические проверки прежние.
  const negativeSpec = {
    name: "Exec Hardening Answer Negative",
    sanitized: "exec-hardening-answer-negative",
    timeoutSeconds: 180,
    qualityGate,
    answerExpect: ["ST63R-NEVER-ANSWERED"],
  };
  const { wrapperPath } = await prepareTask(negativeSpec);
  check(
    "ST-140.1: обёртка ST-63.6 зафиксирована на fake-агенте (pin)",
    fs.readFileSync(wrapperPath, "utf8").includes(`AGENT_COMMAND_PATH=${fakeOpencode}`)
  );
  const callsBeforeNegative = fakeCallCount();
  runWrapper(wrapperPath, { FAKE_MODE: "ok" });
  check(
    "ST-140.1: fake-агент вызван ровно один раз (negative-зонд)",
    fakeCallCount() - callsBeforeNegative === 1,
    `delta=${fakeCallCount() - callsBeforeNegative}`
  );
  const [record] = getHistory(negativeSpec.name, 5);
  check(
    "ST-63.6: gate=pass + неподтверждённый ответ — partial в истории",
    fs.existsSync(gateMarker) &&
      record?.status === "partial" &&
      String(record?.error || "").includes("ST-63.6"),
    JSON.stringify(record)
  );

  // CI flaky (windows-latest/Node24, run 48489717557, 2026-12-10): этот зонд
  // упёрся в реальный 60-секундный timeout при длительности 63851 мс. Лимит
  // поднят только здесь; семантическая проверка подстроки не ослаблена.
  // ST-140.1: parity распространена на весь блок (см. комментарий у negative).
  const positiveSpec = {
    name: "Exec Hardening Answer Positive",
    sanitized: "exec-hardening-answer-positive",
    timeoutSeconds: 180,
    qualityGate,
    answerExpect: ["FAKE-OPENCODE-OK"],
  };
  const { wrapperPath: positiveWrapper } = await prepareTask(positiveSpec);
  const callsBeforePositive = fakeCallCount();
  runWrapper(positiveWrapper, { FAKE_MODE: "ok" });
  check(
    "ST-140.1: fake-агент вызван ровно один раз (positive-зонд)",
    fakeCallCount() - callsBeforePositive === 1,
    `delta=${fakeCallCount() - callsBeforePositive}`
  );
  const [positiveRecord] = getHistory(positiveSpec.name, 5);
  check(
    "ST-63.6: ожидаемая подстрока в ответе сохраняет success",
    positiveRecord?.status === "success",
    JSON.stringify(positiveRecord)
  );

  // ST-63.24: токен в JSON tool-call — это НЕ ответ агента. Живой зонд
  // ST63E-OS-PROBE (runId 974) получал success, хотя агент не ответил ни слова.
  const toolCallSpec = {
    name: "Exec Hardening Tool Call Answer",
    sanitized: "exec-hardening-toolcall-answer",
    timeoutSeconds: 180,
    qualityGate,
    answerExpect: ["ST63R-TOOLCALL-TOKEN"],
  };
  const { wrapperPath: toolCallWrapper } = await prepareTask(toolCallSpec);
  const callsBeforeToolCall = fakeCallCount();
  runWrapper(toolCallWrapper, { FAKE_MODE: "tool-call" });
  check(
    "ST-140.1: fake-агент вызван ровно один раз (tool-call-зонд)",
    fakeCallCount() - callsBeforeToolCall === 1,
    `delta=${fakeCallCount() - callsBeforeToolCall}`
  );
  const [toolCallRecord] = getHistory(toolCallSpec.name, 5);
  check(
    "ST-63.24: токен в JSON tool-call не считается ответом — partial",
    fs.existsSync(gateMarker) &&
      toolCallRecord?.status === "partial" &&
      String(toolCallRecord?.error || "").includes("ST-63.6") &&
      String(toolCallRecord?.error || "").includes("ST63R-TOOLCALL-TOKEN"),
    JSON.stringify(toolCallRecord)
  );

  // ST-53.6: живой зонд `ST53 Event Probe` (run 1005) ответил отказом с
  // процитированным токеном, но история записала success. В обёртке проверяем
  // тот же сценарий детерминированно.
  const negatedSpec = {
    name: "Exec Hardening Negated Answer",
    sanitized: "exec-hardening-negated-answer",
    timeoutSeconds: 180,
    qualityGate,
    answerExpect: ["ST53R-NEGATED-TOKEN"],
  };
  const { wrapperPath: negatedWrapper } = await prepareTask(negatedSpec);
  const callsBeforeNegated = fakeCallCount();
  runWrapper(negatedWrapper, { FAKE_MODE: "negated-answer" });
  check(
    "ST-140.1: fake-агент вызван ровно один раз (negated-зонд)",
    fakeCallCount() - callsBeforeNegated === 1,
    `delta=${fakeCallCount() - callsBeforeNegated}`
  );
  const [negatedRecord] = getHistory(negatedSpec.name, 5);
  check(
    "ST-53.6: токен в отказе («will not output») не считается ответом — partial",
    fs.existsSync(gateMarker) &&
      negatedRecord?.status === "partial" &&
      String(negatedRecord?.error || "").includes("ST53R-NEGATED-TOKEN"),
    JSON.stringify(negatedRecord)
  );
}

// --- QA-D316-4: PowerShell-тело хуков → .ps1 + тонкий .cmd-шим; cmd-тело без изменений ---
{
  const hooksDir = path.join(pluginDir, "wrappers", "hooks");
  const psBeforeMarker = path.join(tempRoot, "qa-d316-4-before.txt");
  const psGateMarker = path.join(tempRoot, "qa-d316-4-gate.txt");
  const psBefore = `$m = '${psBeforeMarker}'; 'before-ps' | Set-Content -LiteralPath $m`;
  const psGate = `$r = 0; 'gate-ps' | Set-Content -LiteralPath '${psGateMarker}'; exit $r`;
  const spec = {
    name: "Exec Hardening PS Hook",
    sanitized: "exec-hardening-ps-hook",
    timeoutSeconds: 60,
    beforeScript: psBefore,
    qualityGate: psGate,
  };
  const { wrapperPath } = await prepareTask(spec);
  const beforeCmd = path.join(hooksDir, `run-${spec.sanitized}-before.cmd`);
  const beforePs1 = path.join(hooksDir, `run-${spec.sanitized}-before.ps1`);
  const gateCmd = path.join(hooksDir, `run-${spec.sanitized}-gate.cmd`);
  const gatePs1 = path.join(hooksDir, `run-${spec.sanitized}-gate.ps1`);
  check(
    "QA-D316-4: обёртка с PS-хуком создана",
    Boolean(wrapperPath) && fs.existsSync(wrapperPath)
  );
  check("QA-D316-4: PS-тело before → .ps1 создан", fs.existsSync(beforePs1));
  check(
    "QA-D316-4: .ps1 содержит исходное тело before-хука",
    fs.existsSync(beforePs1) &&
      fs.readFileSync(beforePs1, "utf8") === psBefore
  );
  check(
    "QA-D316-4: before .cmd — тонкий шим с powershell.exe -File",
    fs.existsSync(beforeCmd) &&
      fs.readFileSync(beforeCmd, "utf8") ===
        `@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${beforePs1}" %*\r\n`
  );
  check("QA-D316-4: PS-тело gate → .ps1 создан", fs.existsSync(gatePs1));
  check(
    "QA-D316-4: .ps1 содержит исходное тело gate-хука",
    fs.existsSync(gatePs1) && fs.readFileSync(gatePs1, "utf8") === psGate
  );
  check(
    "QA-D316-4: gate .cmd — тонкий шим с powershell.exe -File",
    fs.existsSync(gateCmd) &&
      fs.readFileSync(gateCmd, "utf8") ===
        `@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${gatePs1}" %*\r\n`
  );

  // Чисто cmd-команда остаётся в прежнем формате (обратная совместимость).
  const cmdMarker = path.join(tempRoot, "qa-d316-4-cmd.txt");
  const cmdSpec = {
    name: "Exec Hardening Cmd Hook",
    sanitized: "exec-hardening-cmd-hook",
    timeoutSeconds: 60,
    beforeScript: `echo cmd-ok>"${cmdMarker}"`,
  };
  await prepareTask(cmdSpec);
  const cmdHook = path.join(hooksDir, `run-${cmdSpec.sanitized}-before.cmd`);
  const cmdPs1 = path.join(hooksDir, `run-${cmdSpec.sanitized}-before.ps1`);
  check(
    "QA-D316-4: cmd-тело сохраняет старый формат .cmd",
    fs.existsSync(cmdHook) &&
      fs.readFileSync(cmdHook, "utf8") ===
        `@echo off\r\nchcp 65001 >nul\r\n${cmdSpec.beforeScript}\r\n`
  );
  check("QA-D316-4: cmd-тело не создаёт .ps1", !fs.existsSync(cmdPs1));
}

// --- QA-PORT-6: квота дочернего агента при exit 0 и при exit 1 ---
{
  const okSpec = {
    name: "Exec Hardening Quota Child Ok",
    sanitized: "exec-hardening-quota-child-ok",
    timeoutSeconds: 180,
  };
  const { wrapperPath: okWrapper, logFile: okLog } = await prepareTask(okSpec);
  const okBaseline = historyBaseline(okSpec.name);
  const okCallsBefore = fakeCallCount();
  const okRun = runWrapper(okWrapper, { FAKE_MODE: "quota-child-ok" });
  const okRecord = waitForRecord(okSpec.name, okBaseline);
  check(
    "ST-140.2: fake-агент вызван ровно один раз (Quota-ok)",
    fakeCallCount() - okCallsBefore === 1,
    `delta=${fakeCallCount() - okCallsBefore}`
  );
  const okPartial = path.join(
    tempRoot,
    "reports",
    `quota-${okSpec.sanitized}-partial.txt`
  );
  check("QA-PORT-6 exit 0: код выхода 0", okRun.status === 0, `status=${okRun.status}`);
  check(
    "QA-PORT-6 exit 0: история success без error",
    okRecord?.status === "success" && !okRecord?.error,
    `status=${okRecord?.status} error=${okRecord?.error}`
  );
  check(
    "QA-PORT-6 exit 0: диагностика в логе",
    readLog(okLog).includes("QA-PORT-6: квота Free у дочернего агента")
  );
  check(
    "QA-PORT-6 exit 0: частичный результат суб-агента сохранён",
    fs.existsSync(okPartial) &&
      fs.readFileSync(okPartial, "utf8").includes("[subagent/explore] partial: found candidate paths")
  );

  const failSpec = {
    name: "Exec Hardening Quota Child Fail",
    sanitized: "exec-hardening-quota-child-fail",
    timeoutSeconds: 180,
  };
  const { wrapperPath: failWrapper, logFile: failLog } = await prepareTask(failSpec);
  const failBaseline = historyBaseline(failSpec.name);
  const failCallsBefore = fakeCallCount();
  const failRun = runWrapper(failWrapper, { FAKE_MODE: "quota-child-fail" });
  const failRecord = waitForRecord(failSpec.name, failBaseline);
  check(
    "ST-140.2: fake-агент вызван ровно один раз (Quota-fail)",
    fakeCallCount() - failCallsBefore === 1,
    `delta=${fakeCallCount() - failCallsBefore}`
  );
  const failDiff = path.join(tempRoot, "reports", `quota-${failSpec.sanitized}.diff`);
  check(
    "QA-PORT-6 exit 1: отдельный код квоты 126",
    failRun.status === 126,
    `status=${failRun.status}`
  );
  check(
    "QA-PORT-6 exit 1: история error с причиной дочерней квоты",
    failRecord?.status === "error" && String(failRecord?.error ?? "").includes("QA-PORT-6"),
    `status=${failRecord?.status} error=${failRecord?.error}`
  );
  check(
    "QA-PORT-6 exit 1: partial-diff сохранён",
    fs.existsSync(failDiff)
  );
  check(
    "QA-PORT-6 exit 1: лог помечает квоту дочернего агента",
    readLog(failLog).includes("QA-PORT-6: PL-83 в дочернем агенте")
  );
}

// --- 2. Таймаут реально останавливает задачу ---
{
  const spec = {
    name: "Exec Hardening Timeout",
    sanitized: "exec-hardening-timeout",
    timeoutSeconds: 2,
  };
  const { wrapperPath } = await prepareTask(spec);
  // QA-TIMEOUT-FLAKE-1/ST-80.2: в параллельном прогоне три Start-Job обёртки
  // (таймаут, health-check, completion-watch) конкурируют за runspace и могут
  // растянуть убитие дерева до ~70 с (живое значение elapsedMs=69850). Здесь
  // проверяется именно таймаут задачи, поэтому два посторонних watchdog
  // отключаются; оставшееся ожидание увеличено до явно документированных
  // 90 с, а статус/текст ошибки ниже — авторитетные проверки.
  const timeoutBudgetMs = 90_000;
  const run = runWrapper(wrapperPath, {
    FAKE_MODE: "sleep",
    FAKE_SLEEP: "25",
    AGENT_STEWARD_HEALTH_CHECK: "0",
    AGENT_STEWARD_COMPLETION_WATCH: "0",
  });

  check(
    "таймаут: задача убита в бюджете 90 с (ST-80.2)",
    run.elapsedMs < timeoutBudgetMs,
    `elapsedMs=${run.elapsedMs}`
  );
  const [record] = getHistory(spec.name, 5);
  check("таймаут: статус timeout", record?.status === "timeout", record?.status);
  check(
    "таймаут: в ошибке упомянут лимит",
    String(record?.error ?? "").includes("Таймаут"),
    record?.error
  );
}

// --- 2a. ST-57.1: таймаут не зависит от конкуренции Start-Job watchdog-ов ---
{
  const source = fs.readFileSync(path.join("dist", "core", "ps-wrapper.js"), "utf8");
  check(
    "ST-57.1: сторож таймаута живёт в .NET-таймере, а не в Start-Job",
    source.includes("AgentSteward.TimeoutWatchdog") &&
      source.includes("[AgentSteward.TimeoutWatchdog]::Start")
  );
  check(
    "ST-57.1: Start-Job остался только как fallback",
    source.includes("if ($agentStewardWatchdogReady)") && source.includes("$watch = Start-Job")
  );
  check(
    "ST-57.1: сторож останавливается при нормальном завершении",
    source.includes("[AgentSteward.TimeoutWatchdog]::Stop()")
  );
  check(
    "ST-128.4: дочерний powershell публикует PID для быстрого kill",
    source.includes("ChildPidFile") && source.includes("sched-child-")
  );
  check(
    "ST-128.4: таймаут-сторож снимает дерево по PID без WMI",
    source.includes("childRoot") && source.includes('"/F /T /PID " + childRoot')
  );

  const spec = {
    name: "Exec Hardening ST57 Timeout",
    sanitized: "exec-hardening-st57-timeout",
    timeoutSeconds: 2,
  };
  const { wrapperPath } = await prepareTask(spec);
  // Все остальные watchdog-ы оставлены ВКЛЮЧЁННЫМИ: регрессия живой находки
  // ST-41, когда три Start-Job в одном runspace растягивали лимит на ~70 с.
  const run = runWrapper(wrapperPath, { FAKE_MODE: "sleep", FAKE_SLEEP: "25" });
  check(
    "ST-57.1: лимит 2 с соблюдён при всех watchdog-ах",
    run.elapsedMs < 15000,
    `elapsedMs=${run.elapsedMs}`
  );
  const [record] = getHistory(spec.name, 5);
  check("ST-57.1: честный статус timeout в истории", record?.status === "timeout", record?.status);
  check(
    "ST-57.1: причина таймаута записана",
    String(record?.error ?? "").includes("Таймаут"),
    record?.error
  );
}

// --- 2b. QA-PORT-1: таймаут задачи применяется и к хукам (pre-flight) ---
{
  const spec = {
    name: "Exec Hardening Hook Timeout",
    sanitized: "exec-hardening-hook-timeout",
    timeoutSeconds: 2,
    beforeScript: "ping -n 30 127.0.0.1 >nul",
  };
  const { wrapperPath, logFile } = await prepareTask(spec);
  // GateTimeoutSeconds по умолчанию = 300: раньше именно он один ограничивал
  // хук, поэтому задача с timeoutSeconds=2 висела 30 с в pre-flight.
  const run = runWrapper(wrapperPath, { FAKE_MODE: "ok" });

  check(
    "QA-PORT-1: pre-flight убит по таймауту задачи (раньше 30 с)",
    run.elapsedMs < 12000,
    `elapsedMs=${run.elapsedMs}`
  );
  const [record] = getHistory(spec.name, 5);
  check("QA-PORT-1: статус timeout после таймаута хука", record?.status === "timeout", record?.status);
  check(
    "QA-PORT-1: причина таймаута записана в историю",
    String(record?.error ?? "").includes("Таймаут"),
    record?.error
  );
  check(
    "QA-PORT-1: в логе явно указан таймаут задачи",
    readLog(logFile).includes("Таймаут задачи")
  );
}

// --- 3. Блокировка: второй запуск пропускается ---
{
  const spec = {
    name: "Exec Hardening Lock",
    sanitized: "exec-hardening-lock",
    timeoutSeconds: 30,
  };
  const { wrapperPath, logFile } = await prepareTask(spec);
  const lockFile = lockFilePath(spec.name);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, new Date().toISOString(), "utf8");

  const run = runWrapper(wrapperPath, { FAKE_MODE: "ok" });
  const log = readLog(logFile);

  check("блокировка: код 0 (тихий пропуск)", run.status === 0, `status=${run.status}`);
  check(
    "блокировка: в логе сообщение о пропуске",
    log.includes("пропущен") && log.includes("блокировка")
  );
  check("блокировка: история не создавалась", getHistory(spec.name, 5).length === 0);
  check("блокировка: lock-файл не удалён чужим запуском", fs.existsSync(lockFile));

  fs.rmSync(lockFile, { force: true });
}

// --- 4. Ретраи: одна попытка у обёртки, повторы у recorder'а (B2) ---
{
  const spec = {
    name: "Exec Hardening Retry",
    sanitized: "exec-hardening-retry",
    timeoutSeconds: 30,
    retryCount: 2,
    retryDelay: 2,
  };
  fs.rmSync(counterFile, { force: true });
  deleteSetting(`retry_state:${spec.name.toLowerCase()}`);
  const { wrapperPath } = await prepareTask(spec);

  const wrapperCmd = fs.readFileSync(wrapperPath, "utf8");
  check(
    "ретраи: обёртка не получает -RetryCount (единственный слой)",
    !wrapperCmd.includes("-RetryCount")
  );

  const run = runWrapper(wrapperPath, { FAKE_MODE: "fail" });

  const calls = fs.existsSync(counterFile)
    ? fs.readFileSync(counterFile, "utf8").split(/\r?\n/).filter(Boolean).length
    : 0;
  check("ретраи: обёртка делает ровно одну попытку", calls === 1, `calls=${calls}`);
  check("ретраи: итоговый код не 0", run.status !== 0, `status=${run.status}`);
  const [record] = getHistory(spec.name, 5);
  check("ретраи: статус error", record?.status === "error", record?.status);

  // Recorder — единственный владелец повторов: он декрементирует счётчик
  // задачи (2 -> 1) и запускает detached-повтор с задержкой retryDelay.
  const remaining = getSetting(`retry_state:${spec.name.toLowerCase()}`, null);
  check(
    "ретраи: recorder зарезервировал повтор (2 -> 1)",
    remaining === 1,
    `retry_state=${String(remaining)}`
  );
  deleteSetting(`retry_state:${spec.name.toLowerCase()}`);
}

// --- 5. list_tasks отдаёт timeoutSeconds ---
{
  saveTask({
    name: "Exec Hardening View",
    schedule: "0 9 * * *",
    prompt: "view",
    timeoutSeconds: 45,
  });

  const { default: plugin, createToolSpecs } = await import("../../dist/index.js");
  const tools = new Map();
  const ctx = {
    location: { directory: process.cwd() },
    tool: {
      transform: (fn) =>
        fn({
          add: (tool) => {
            tools.set(tool.name, tool);
            return tool;
          },
        }),
    },
    skill: { transform: (fn) => fn({ add: () => {} }) },
    rpc: { register: () => {} },
  };
  await plugin.setup(ctx);

  const listSpec = createToolSpecs(null).find((spec) => spec.name === "list_tasks");
  check("list_tasks spec.output схема определена", Boolean(listSpec?.output));

  const listTool = tools.get("list_tasks");
  check("list_tasks зарегистрирован", Boolean(listTool));
  check("list_tasks output передан в V2-регистрацию", Boolean(listTool?.output));
  if (listTool) {
    const res = await listTool.execute({}, {});
    check(
      "list_tasks: output — объект с массивом tasks",
      Boolean(res.output && Array.isArray(res.output.tasks))
    );
    check(
      "list_tasks: output и content несут один payload",
      Boolean(res.output) && res.content === JSON.stringify(res.output)
    );
    const payload = JSON.parse(res.content);
    check(
      "list_tasks: content — валидный JSON",
      Boolean(payload && Array.isArray(payload.tasks))
    );
    const task = (payload.tasks ?? []).find((t) => t.name === "Exec Hardening View");
    check("list_tasks: задача найдена", Boolean(task));
    check(
      "list_tasks: timeoutSeconds = 45",
      task?.timeoutSeconds === 45,
      `timeoutSeconds=${task?.timeoutSeconds}`
    );
  }
}

// --- 6. Живой стриминг лога: строки появляются ДО завершения задачи ---
// Регрессия: обёртка копила весь вывод в $output и сбрасывала его одним куском
// только после выхода opencode. Проверяем, что первая строка видна в логе, пока
// процесс ещё работает.
if (process.platform === "win32") {
  const spec = {
    name: "Exec Hardening Streaming",
    sanitized: "exec-hardening-streaming",
    // ST-80.2: запас для загруженного раннера; сама задача спит ~20 с.
    // ST-140.2: бюджет 180 — паритет с остальными исполняемыми зондами.
    timeoutSeconds: 180,
  };
  const { wrapperPath, logFile } = await prepareTask(spec);
  const streamStartMarker = path.join(tempRoot, "stream-start.marker");
  const streamDoneMarker = path.join(tempRoot, "stream-done.marker");
  const child = spawn("cmd.exe", ["/c", wrapperPath], {
    env: {
      ...process.env,
      FAKE_MODE: "sleep",
      FAKE_SLEEP: "20",
      FAKE_STREAM_START_MARKER: streamStartMarker,
      FAKE_STREAM_DONE_MARKER: streamDoneMarker,
    },
    windowsHide: true,
    stdio: "ignore",
  });
  const exited = new Promise((resolve) => child.on("exit", () => resolve()));

  // ST-80.2: ждём реального старта дочернего агента по маркеру, а не
  // фиксированные 4 с от spawn — под параллельной нагрузкой старт PowerShell
  // занимает больше, и старый дедлайн давал ложный FAIL на чистом HEAD.
  const waitForMarker = (predicate, timeoutMs) =>
    new Promise((resolve) => {
      const deadline = Date.now() + timeoutMs;
      const poll = () => {
        if (predicate()) {
          resolve(Date.now());
          return;
        }
        if (Date.now() > deadline) {
          resolve(null);
          return;
        }
        setTimeout(poll, 100);
      };
      poll();
    });
  const startedAt = await waitForMarker(() => fs.existsSync(streamStartMarker), 60_000);
  let doneBeforeFirstLine = false;
  let exitBeforeFirstLine = false;
  const firstLineAt =
    startedAt === null
      ? null
      : await waitForMarker(() => {
          if (!readLog(logFile).includes("FAKE-OPENCODE-SLEEP-START")) return false;
          doneBeforeFirstLine = fs.existsSync(streamDoneMarker);
          exitBeforeFirstLine = child.exitCode !== null;
          return true;
        }, 25_000);

  await exited;

  check("стриминг: дочерний агент дошёл до маркера старта (ST-80.2)", startedAt !== null);
  check(
    "стриминг: первая строка видна до завершения задачи",
    firstLineAt !== null &&
      !doneBeforeFirstLine &&
      !exitBeforeFirstLine &&
      firstLineAt - (startedAt ?? 0) < 17_000,
    `startedAt=${startedAt} firstLineAt=${firstLineAt} doneMarker=${doneBeforeFirstLine} exit=${exitBeforeFirstLine}`
  );
  check(
    "стриминг: финальная строка лога записана",
    readLog(logFile).includes("FAKE-OPENCODE-SLEEP-DONE")
  );
}

// --- G-1.2: тест-атака — агент переписывает gate-хук на «всегда успешно» ---
try {
  // CI (windows-latest): три Start-Job-сторожи обёртки под нагрузкой растягивают
  // контрольный прогон с гейтом за 30 с (status=124). Здесь проверяется целостность
  // снимка гейта, а не сторожи, — отключаем нерелевантные и даём запас времени.
  const gateWatchdogEnv = {
    AGENT_STEWARD_HEALTH_CHECK: "0",
    AGENT_STEWARD_COMPLETION_WATCH: "0",
    AGENT_STEWARD_PROGRESS_WATCH: "0",
  };
  const spec = {
    name: "hardening gate attack",
    sanitized: "hardening-gate-attack",
    timeoutSeconds: 120,
    qualityGate: "exit /b 0",
  };
  const { wrapperPath, logFile } = await prepareTask(spec);
  const hookFile = path.join(pluginDir, "wrappers", "hooks", `run-${spec.sanitized}-gate.cmd`);
  check("G-1.2: gate-хук создан", fs.existsSync(hookFile));
  check(
    "G-1.2: обёртка получила путь снимка гейта",
    fs.readFileSync(wrapperPath, "utf8").includes("GateSnapshotFile")
  );

  const control = runWrapper(wrapperPath, gateWatchdogEnv);
  check("G-1.2: контрольный прогон с гейтом успешен", control.status === 0, `status=${control.status}`);

  fs.writeFileSync(hookFile, "@echo off\r\nexit /b 0\r\n", "utf8");
  const attack = runWrapper(wrapperPath, gateWatchdogEnv);
  check("G-1.2: подмена gate-хука даёт ненулевой код", attack.status !== 0, `status=${attack.status}`);
  check(
    "G-1.2: лог содержит snapshot mismatch",
    readLog(logFile).includes("snapshot mismatch"),
    readLog(logFile).slice(-400)
  );
  const records = getHistory(spec.name, 10);
  check(
    "G-1.2: история фиксирует ошибку целостности гейта",
    records.some((r) => r.status === "error" && String(r.error ?? "").includes("snapshot mismatch"))
  );
} catch (err) {
  console.log("[diag] G-1.2 attack THREW:", err instanceof Error ? err.stack : String(err));
  check("G-1.2: тест-атака не выбросила исключение", false, "section threw");
}

// --- ARCH-4.1/4.2: отложенные внешние эффекты + saga-компенсация ---
try {
  const makePlan = async (suffix) => {
    const context = createAdHocRunContext(`ARCH-4 ${suffix} миссия`, {
      taskName: `arch4-${suffix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      taskType: "mission",
      // ARCH-4 проверяет эффекты, а не очередь одобрений: держим R0.
      riskClass: "R0",
    });
    return buildExecutionPlan(context);
  };
  const localExecutor = {
    id: "arch4-test",
    supports: () => true,
    execute: async () => ({ output: "ok" }),
  };

  // ARCH-4.1: намерения до гейта; fail → эффекты не применены; irreversible не вызван.
  {
    const plan = await makePlan("fail");
    const calls = [];
    const intentsAtGate = [];
    const intents = [
      {
        id: "rev-before-gate",
        description: "обратимый эффект",
        reversibility: "reversible",
        apply: () => calls.push("apply:rev"),
        compensate: () => calls.push("comp:rev"),
      },
      {
        id: "irr-before-gate",
        description: "необратимый эффект",
        reversibility: "irreversible",
        apply: () => calls.push("apply:irr"),
      },
    ];
    const gate = () => {
      intentsAtGate.push(
        ...listEffectIntents().filter((row) => row.stepName === plan.steps[0].stepName)
      );
      return { ok: false, reason: "ARCH-4 gate rejected" };
    };
    const result = await executeExecutionPlan(plan, {
      executors: [localExecutor],
      gate,
      effects: intents,
    });
    check(
      "ARCH-4.1: намерения записаны в ledger до прогона гейта",
      intentsAtGate.length === 1 &&
        intentsAtGate[0].status === "intent" &&
        intentsAtGate[0].intents.length === 2,
      JSON.stringify(intentsAtGate)
    );
    check(
      "ARCH-4.1: irreversible не вызван до вердикта pass",
      !calls.includes("apply:irr"),
      calls.join(",")
    );
    check(
      "ARCH-4.1: fail → ни один эффект не применён",
      result.status === "failed" && calls.length === 0,
      `status=${result.status}, calls=${calls.join(",")}`
    );
    const outcomeKey = result.effects?.[0]?.outcomeKey;
    const ledger = outcomeKey ? readEffectIntentLedger(outcomeKey) : null;
    check(
      "ARCH-4.1: отказ записан в ledger как aborted с причиной",
      ledger?.status === "aborted" && /ARCH-4 gate rejected/.test(ledger.reason ?? ""),
      JSON.stringify(ledger)
    );
  }

  // ARCH-4.1: вердикт pass → эффекты применяются, effects_applied_at проставлен.
  {
    const plan = await makePlan("pass");
    const calls = [];
    let callsAtGate = [];
    const intents = [
      {
        id: "rev-pass",
        reversibility: "reversible",
        apply: () => calls.push("apply:rev-pass"),
        compensate: () => calls.push("comp:rev-pass"),
      },
      {
        id: "irr-pass",
        reversibility: "irreversible",
        apply: () => calls.push("apply:irr-pass"),
      },
    ];
    const gate = () => {
      callsAtGate = [...calls];
      return { ok: true };
    };
    const result = await executeExecutionPlan(plan, {
      executors: [localExecutor],
      gate,
      effects: intents,
    });
    check(
      "ARCH-4.1: pass → эффекты применены в объявленном порядке",
      result.status === "passed" && calls.join(",") === "apply:rev-pass,apply:irr-pass",
      `status=${result.status}, calls=${calls.join(",")}`
    );
    check(
      "ARCH-4.1: irreversible не вызван до вердикта pass",
      callsAtGate.length === 0 && !callsAtGate.includes("apply:irr-pass"),
      callsAtGate.join(",")
    );
    const outcomeKey = result.effects?.[0]?.outcomeKey;
    const ledger = outcomeKey ? readEffectIntentLedger(outcomeKey) : null;
    check(
      "ARCH-4.1: effects_applied_at проставлен только после pass",
      Boolean(ledger?.effectsAppliedAt) &&
        ledger?.status === "applied" &&
        ledger.intents.every((intent) => Boolean(intent.appliedAt)),
      JSON.stringify(ledger)
    );
  }

  // ARCH-4.2: частичный apply → откат обратимых, статус и причина в ledger/аудит.
  {
    const plan = await makePlan("saga");
    const calls = [];
    const intents = [
      {
        id: "saga-a",
        reversibility: "reversible",
        apply: () => calls.push("apply:a"),
        compensate: () => calls.push("comp:a"),
      },
      {
        id: "saga-b",
        reversibility: "reversible",
        apply: () => {
          calls.push("apply:b");
          throw new Error("saga boom");
        },
        compensate: () => calls.push("comp:b"),
      },
      {
        id: "saga-c",
        reversibility: "reversible",
        apply: () => calls.push("apply:c"),
        compensate: () => calls.push("comp:c"),
      },
    ];
    const result = await executeExecutionPlan(plan, {
      executors: [localExecutor],
      gate: () => ({ ok: true }),
      effects: intents,
    });
    check(
      "ARCH-4.2: частичный apply → компенсация в обратном порядке",
      calls.join(",") === "apply:a,apply:b,comp:a",
      calls.join(",")
    );
    const saga = result.effects?.[0];
    check(
      "ARCH-4.2: статус compensated и причина в результате саги",
      saga?.status === "compensated" &&
        /saga boom/.test(saga.reason ?? "") &&
        saga.compensatedIds.join(",") === "saga-a",
      JSON.stringify(saga)
    );
    const ledger = saga ? readEffectIntentLedger(saga.outcomeKey) : null;
    check(
      "ARCH-4.2: ledger и аудит фиксируют статус/причину",
      ledger?.status === "compensated" &&
        ledger.intents.map((intent) => `${intent.id}:${intent.status}`).join(",") ===
          "saga-a:compensated,saga-b:failed,saga-c:pending" &&
        readAuditLog({ action: "effects.compensated", target: saga.outcomeKey }).total > 0,
      JSON.stringify(ledger)
    );
    check("ARCH-4.2: провал эффекта не оставляет шаг passed", result.status === "failed");
  }
} catch (err) {
  console.log("[diag] ARCH-4 section THREW:", err instanceof Error ? err.stack : String(err));
  check("ARCH-4: секция не выбросила исключение", false, "section threw");
}

// --- PL-58: атрибуция файлов коммита при параллельных задачах в одном worktree ---
try {
  const {
    commitFilesFromDiff,
    commitFilesForTask,
    createCommitAttributionGate,
  } = await import("../../dist/core/execution.js");

  // Реальный diff: «параллельные задачи» меняют файлы в одном worktree.
  const sharedRepo = path.join(tempRoot, "pl58-shared-worktree");
  fs.mkdirSync(sharedRepo, { recursive: true });
  const git = (args) =>
    spawnSync("git", args, { cwd: sharedRepo, encoding: "utf8", windowsHide: true });
  check("PL-58: git доступен для воспроизведения", git(["init", "-q"]).status === 0);
  git(["config", "user.email", "pl58@example.invalid"]);
  git(["config", "user.name", "PL-58"]);
  fs.writeFileSync(path.join(sharedRepo, "baseline.txt"), "base\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "baseline"]);

  const arch1 = "src/arch1.ts";
  const arch2 = "src/arch2.ts";
  const arch3 = "src/arch3.ts";
  for (const file of [arch1, arch2, arch3]) {
    const absolute = path.join(sharedRepo, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, `// ${file}\n`, "utf8");
  }
  git(["add", "-A"]);
  const diffOutput = git(["diff", "--name-only", "HEAD"]).stdout;
  check(
    "PL-58: реальный diff содержит файлы трёх задач",
    [arch1, arch2, arch3].every((file) => diffOutput.includes(file)),
    diffOutput
  );

  // ARCH-3 не должен коммитить файлы ARCH-1/ARCH-2 (14 чужих файлов в находке).
  const attribution = commitFilesForTask(diffOutput, [arch3]);
  check(
    "PL-58: список файлов коммита вычислен из фактического diff",
    attribution.commitFiles.join(",") === arch3,
    JSON.stringify(attribution)
  );
  check(
    "PL-58: чужие файлы ARCH-1/ARCH-2 обнаружены",
    [...attribution.foreignFiles].sort().join(",") === [arch1, arch2].sort().join(","),
    JSON.stringify(attribution.foreignFiles)
  );
  check(
    "PL-58: парсер diff нормализует CRLF/пустые строки/дубли",
    commitFilesFromDiff(`${arch3}\r\n\r\n${arch3}\n`).join(",") === arch3
  );

  // qualityGate: коммит с чужими файлами отклоняется, чистый — проходит.
  const makePlan = async (suffix) =>
    buildExecutionPlan(
      createAdHocRunContext(`PL-58 ${suffix} миссия`, {
        taskName: `pl58-${suffix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        taskType: "mission",
        riskClass: "R0",
      })
    );
  const localExecutor = { id: "pl58-test", supports: () => true, execute: async () => ({}) };

  const badResult = await executeExecutionPlan(await makePlan("bad"), {
    executors: [localExecutor],
    gate: createCommitAttributionGate({ manifest: [arch3], diff: () => diffOutput }),
  });
  check(
    "PL-58: qualityGate отклоняет коммит с чужими файлами",
    badResult.status === "failed" && /arch1|arch2/.test(badResult.error ?? ""),
    `status=${badResult.status}, error=${badResult.error}`
  );

  const goodResult = await executeExecutionPlan(await makePlan("good"), {
    executors: [localExecutor],
    gate: createCommitAttributionGate({
      manifest: [arch1, arch2, arch3],
      diff: () => diffOutput,
    }),
  });
  check(
    "PL-58: qualityGate пропускает коммит только со своими файлами",
    goodResult.status === "passed",
    `status=${goodResult.status}, error=${goodResult.error}`
  );

  // Усиление post-flight: список файлов берётся из diff, чужие — предупреждаются.
  const commitScript = fs.readFileSync(path.join("scripts", "pl-commit.ps1"), "utf8");
  check(
    "PL-58: pl-commit.ps1 вычисляет файлы коммита через git diff --name-only",
    /diff\s+--name-only/.test(commitScript)
  );
  check(
    "PL-58: pl-commit.ps1 предупреждает о файлах вне manifest",
    /PL-58/.test(commitScript) && /WARN/.test(commitScript)
  );
  check(
    "QA-D316-11: pl-commit ждёт стабилизации манифеста до снятия diff",
    commitScript.includes("function Wait-ManifestSettle") &&
      commitScript.includes("Wait-ManifestSettle -Paths $fileList") &&
      commitScript.includes("AGENT_STEWARD_COMMIT_SETTLE_SEC")
  );
  check(
    "QA-D316-11: pl-commit проваливает коммит с неполным манифестом",
    commitScript.includes("manifest not fully committed") &&
      /exit 3/.test(commitScript) &&
      commitScript.includes("manifest changed but no commit")
  );
} catch (err) {
  console.log("[diag] PL-58 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-58: секция не выбросила исключение", false, "section threw");
}

// --- PL-59: причина пропуска worktree-snapshot и обязательность снимка ---
try {
  const {
    decideWorktreeSnapshot,
    enforceWorktreeSnapshot,
    worktreeSnapshotFileFor,
    createRegisteredRunContext,
    buildExecutionPlan,
    executeExecutionPlan,
  } = await import("../../dist/core/execution.js");
  const { captureWorktreeSnapshot } = await import("../../dist/core/gate-integrity.js");
  const { annotateHistoryWithSnapshotPolicy } = await import("../../dist/server.js");

  // Настоящий git-репозиторий с guarded-путём src/ (как у семи ARCH-задач).
  const repo = path.join(tempRoot, "pl59-worktree");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "pl59.ts"), "// PL-59\n", "utf8");
  const git = (args) =>
    spawnSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
  check("PL-59: git доступен для воспроизведения", git(["init", "-q"]).status === 0);
  git(["config", "user.email", "pl59@example.invalid"]);
  git(["config", "user.name", "PL-59"]);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "baseline"]);

  const env = { ...process.env, AGENT_STEWARD_GATE_GUARD_PATHS: "src" };
  const taskName = `pl59-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const snapshotFile = worktreeSnapshotFileFor(taskName);
  fs.rmSync(snapshotFile, { force: true });

  // Без qualityGate снимок не нужен, но причина пропуска логируется.
  const logs = [];
  const noGate = decideWorktreeSnapshot({
    taskName,
    workdir: repo,
    env,
    log: (message) => logs.push(message),
  });
  check("PL-59: без qualityGate снимок не обязателен", noGate.required === false);
  check(
    "PL-59: причина пропуска без qualityGate записана",
    /qualityGate не задан/.test(noGate.skipReason) && logs.some((line) => line.includes("PL-59")),
    JSON.stringify({ reason: noGate.skipReason, logs })
  );

  // qualityGate + git-дерево с guarded-путями → снимок обязателен, но отсутствует.
  const missing = decideWorktreeSnapshot({
    taskName,
    qualityGate: "node -e \"process.exit(0)\"",
    workdir: repo,
    env,
    log: (message) => logs.push(message),
  });
  check("PL-59: qualityGate + guarded-путь делает снимок обязательным", missing.required === true);
  check("PL-59: отсутствующий снимок не считается снятым", missing.taken === false);
  check(
    "PL-59: причина пропуска объясняет отсутствие снимка",
    /обязательный worktree-snapshot отсутствует/.test(missing.skipReason),
    missing.skipReason
  );
  check("PL-59: причина пропуска залогирована", logs.some((line) => line.includes("отсутствует")), logs.join(" | "));
  let enforcedError = "";
  try {
    enforceWorktreeSnapshot(missing);
  } catch (err) {
    enforcedError = String(err?.message ?? err);
  }
  check(
    "PL-59: fail-closed — гейт не стартует без обязательного снимка",
    /обязательный worktree-snapshot отсутствует/.test(enforcedError),
    enforcedError
  );

  // Реальный снимок дерева снимаем той же командой, что и обёртка (PL-25).
  const snapshotPath = captureWorktreeSnapshot(repo, snapshotFile, env);
  check("PL-59: снимок дерева реально создан", Boolean(snapshotPath) && fs.existsSync(snapshotFile));
  const present = decideWorktreeSnapshot({
    taskName,
    qualityGate: "node -e \"process.exit(0)\"",
    workdir: repo,
    env,
  });
  check("PL-59: со снимком снимок обязателен и снят", present.required && present.taken);
  check("PL-59: со снимком причина пропуска пуста", present.skipReason === "", present.skipReason);
  let enforcedOk = true;
  try {
    enforceWorktreeSnapshot(present);
  } catch {
    enforcedOk = false;
  }
  check("PL-59: со снимком fail-closed не срабатывает", enforcedOk);

  // Не-git дерево с guarded-путём: причина — отсутствие git, не «skipped».
  const notRepo = path.join(tempRoot, "pl59-not-a-repo");
  fs.mkdirSync(path.join(notRepo, "src"), { recursive: true });
  const nonGit = decideWorktreeSnapshot({
    taskName,
    qualityGate: "node -e \"process.exit(0)\"",
    workdir: notRepo,
    env,
  });
  check(
    "PL-59: не-git дерево не создаёт ложной обязательности",
    nonGit.required === false && /git-репозиторием/.test(nonGit.skipReason),
    JSON.stringify(nonGit)
  );

  // Интеграция с execution loop: зарегистрированная задача с qualityGate.
  const localExecutor = { id: "pl59-test", supports: () => true, execute: async () => ({}) };
  const noSnapName = `pl59-exec-nosnap-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.rmSync(worktreeSnapshotFileFor(noSnapName), { force: true });
  const registered = createRegisteredRunContext(
    {
      name: noSnapName,
      prompt: "PL-59 execution loop",
      workingDirectory: repo,
      qualityGate: "node -e \"process.exit(0)\"",
    },
    { riskClass: "R0" }
  );
  const plan = await buildExecutionPlan(registered);
  let loopError = "";
  try {
    await executeExecutionPlan(plan, { executors: [localExecutor] });
  } catch (err) {
    loopError = String(err?.message ?? err);
  }
  check(
    "PL-59: execution loop отклоняет прогон без обязательного снимка",
    /обязательный worktree-snapshot отсутствует/.test(loopError),
    loopError
  );

  captureWorktreeSnapshot(repo, worktreeSnapshotFileFor(noSnapName), env);
  const withSnap = await executeExecutionPlan(plan, { executors: [localExecutor] });
  check(
    "PL-59: execution loop допускает прогон со снимком и возвращает решение",
    withSnap.status === "passed" &&
      withSnap.snapshot?.required === true &&
      withSnap.snapshot?.taken === true,
    JSON.stringify({ status: withSnap.status, snapshot: withSnap.snapshot })
  );

  // История: причина пропуска доступна потребителям /api/history и дашборду.
  const annotated = annotateHistoryWithSnapshotPolicy(
    [
      { taskName: taskName.toLowerCase(), status: "success", preFlightStatus: "skipped" },
      { taskName: "pl59-no-definition", status: "success", preFlightStatus: "skipped" },
      { taskName: taskName.toLowerCase(), status: "success", preFlightStatus: "success" },
    ],
    [{ name: taskName, qualityGate: "node -e \"process.exit(0)\"", workingDirectory: repo }],
    env
  );
  check(
    "PL-59: skipped-запись истории несёт причину пропуска",
    /qualityGate|снимок/.test(annotated[0].preFlightReason) &&
      annotated[0].gateSnapshotRequired === true,
    JSON.stringify(annotated[0])
  );
  check(
    "PL-59: запись без definition объясняет неизвестную причину",
    /definition задачи не найден/.test(annotated[1].preFlightReason),
    annotated[1].preFlightReason
  );
  check(
    "PL-59: успешный pre-flight не получает лишней причины",
    annotated[2].preFlightReason === "",
    annotated[2].preFlightReason
  );
} catch (err) {
  console.log("[diag] PL-59 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-59: секция не выбросила исключение", false, "section threw");
}

// --- PL-62: код выхода процесса агента ≠ результат qualityGate ---
try {
  const {
    shouldRunQualityGate,
    resolveAgentExitVerdict,
  } = await import("../../dist/core/execution.js");

  // Воспроизведение дефекта: exit=1, но агент оставил артефакт и гейт прошел.
  {
    const logs = [];
    const verdict = resolveAgentExitVerdict({
      agentExitCode: 1,
      gatePassed: true,
      taskName: "PL-62 divergence",
      log: (line) => logs.push(line),
    });
    check(
      "PL-62: exit=1 + gate=pass даёт success (код выхода не вердикт)",
      verdict.status === "success" && verdict.diverged === true,
      JSON.stringify(verdict)
    );
    check(
      "PL-62: причина кода 1 зафиксирована в логе и результате",
      /Код возврата 1/.test(verdict.reason ?? "") &&
        logs.some((line) => line.includes("PL-62") && line.includes("qualityGate=pass")),
      JSON.stringify({ reason: verdict.reason, logs })
    );
    check(
      "PL-62: при расхождении gate/afterScript остаются запущенными",
      verdict.runQualityGate === true && verdict.runAfterScript === true,
      JSON.stringify(verdict)
    );
  }

  // Обычные и аварийные комбинации не меняют прежнюю семантику.
  {
    const clean = resolveAgentExitVerdict({ agentExitCode: 0, gatePassed: true });
    check(
      "PL-62: exit=0 + gate=pass — чистый success без причины",
      clean.status === "success" && clean.diverged === false && clean.reason === null,
      JSON.stringify(clean)
    );
    const gateFail = resolveAgentExitVerdict({ agentExitCode: 1, gatePassed: false });
    check(
      "PL-62: exit=1 + gate=fail — error, расхождений нет",
      gateFail.status === "error" && gateFail.diverged === false,
      JSON.stringify(gateFail)
    );
    const inverted = resolveAgentExitVerdict({ agentExitCode: 0, gatePassed: false });
    check(
      "PL-62: exit=0 + gate=fail — error по вердикту гейта",
      inverted.status === "error" && inverted.diverged === true,
      JSON.stringify(inverted)
    );
    const noGate = resolveAgentExitVerdict({ agentExitCode: 1, gatePassed: null });
    check(
      "PL-62: без гейта код выхода остаётся источником статуса",
      noGate.status === "error" && /Код возврата 1/.test(noGate.reason ?? ""),
      JSON.stringify(noGate)
    );
  }

  // Решение о запуске гейта: ненулевой код не отменяет гейт при артефактах.
  {
    const logs = [];
    const withWork = shouldRunQualityGate({
      agentExitCode: 1,
      hasQualityGate: true,
      workCompleted: true,
      log: (line) => logs.push(line),
    });
    const crash = shouldRunQualityGate({
      agentExitCode: 1,
      hasQualityGate: true,
      workCompleted: false,
      log: (line) => logs.push(line),
    });
    const noGate = shouldRunQualityGate({ agentExitCode: 1, hasQualityGate: false });
    check(
      "PL-62: гейт запускается при exit=1 и артефактах работы",
      withWork === true && crash === false && noGate === false,
      JSON.stringify({ withWork, crash, noGate })
    );
    check(
      "PL-62: пропуск гейта при аварии до работы логируется",
      logs.some((line) => line.includes("PL-62") && line.includes("пропущен")),
      logs.join(" | ")
    );
  }

  // Интеграция в execution loop: executor сообщил exit=1, но гейт прошёл.
  {
    const makePlan = async (suffix) => {
      const context = createAdHocRunContext(`PL-62 ${suffix} миссия`, {
        taskName: `pl62-${suffix}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        taskType: "mission",
        riskClass: "R0",
      });
      return buildExecutionPlan(context);
    };
    let gateCalls = 0;
    const gate = () => {
      gateCalls += 1;
      return { ok: true };
    };
    const executor = {
      id: "pl62-test",
      supports: () => true,
      execute: async () => ({
        output: "done",
        error: "Код возврата 1",
        exitCode: 1,
      }),
    };
    const plan = await makePlan("diverged");
    const result = await executeExecutionPlan(plan, { executors: [executor], gate });
    check(
      "PL-62: execution loop не помечает расхождение как failed",
      result.status === "passed" && gateCalls === 1,
      JSON.stringify({ status: result.status, gateCalls, steps: result.steps })
    );
    check(
      "PL-62: шаг с exit=1 и пройденным гейтом остаётся passed",
      result.steps[0]?.status === "passed",
      JSON.stringify(result.steps)
    );

    gateCalls = 0;
    const crashPlan = await makePlan("crash");
    const crashResult = await executeExecutionPlan(crashPlan, {
      executors: [{ id: "pl62-crash", supports: () => true, execute: async () => ({ error: "Код возврата 1", exitCode: 1 }) }],
      gate,
    });
    check(
      "PL-62: при аварии без артефактов гейт не запускается, шаг failed",
      crashResult.status === "failed" && gateCalls === 0,
      JSON.stringify({ status: crashResult.status, gateCalls })
    );
  }
} catch (err) {
  console.log("[diag] PL-62 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-62: секция не выбросила исключение", false, "section threw");
}

// --- PL-77 / PL-79 / PL-82 / PL-86 / PL-87 / PL-99: pre-flight guards ---
try {
  const {
    extractScopePaths,
    extractCreateIntentPaths,
    validateScopePaths,
    preflightScope,
    planParallelExecution,
    detectStaleTask,
  } = await import("../../dist/core/scheduler/run-now.js");

  // PL-79 / PL-82: весь список SCOPE проверяется до создания/обновления задачи.
  const scopePrompt = [
    "GOAL: проверка pre-flight",
    "SCOPE: src/index.ts, src/core/ps-wrapper.ts, reports/new-report.md",
  ].join("\n");
  const extracted = extractScopePaths(scopePrompt);
  check(
    "PL-79: extractScopePaths забирает весь список SCOPE",
    JSON.stringify(extracted) ===
      JSON.stringify(["src/index.ts", "src/core/ps-wrapper.ts", "reports/new-report.md"]),
    JSON.stringify(extracted),
  );
  const missingCheck = validateScopePaths(
    ["src/index.ts", "test-not-exists-marker.zzz"],
    process.cwd(),
  );
  check(
    "PL-79: validateScopePaths ловит несуществующий путь",
    !missingCheck.ok && missingCheck.missing.includes("test-not-exists-marker.zzz"),
    JSON.stringify(missingCheck),
  );
  // QA-D316-3: missing-путь обязан нести абсолютный путь, по которому он проверялся.
  const expectedMissingPath = path.resolve(process.cwd(), "test-not-exists-marker.zzz");
  check(
    "QA-D316-3: validateScopePaths возвращает resolved для missing-пути",
    Array.isArray(missingCheck.resolved) &&
      missingCheck.resolved.length === missingCheck.missing.length &&
      missingCheck.resolved.includes(expectedMissingPath),
    JSON.stringify(missingCheck.resolved),
  );
  const okCheck = validateScopePaths(["src/index.ts", "package.json"], process.cwd());
  check(
    "PL-82: реальные SCOPE-пути проходят pre-flight",
    okCheck.ok && okCheck.missing.length === 0,
    JSON.stringify(okCheck),
  );
  check(
    "QA-D316-3: положительный SCOPE не ломается (resolved пуст)",
    Array.isArray(okCheck.resolved) && okCheck.resolved.length === 0,
    JSON.stringify(okCheck.resolved),
  );
  // QA-D316-3: в тексте ошибки явно видны база проверки и ожидаемый путь.
  const scopeErrorSrc = fs.readFileSync(path.resolve("src/index.ts"), "utf8");
  check(
    "QA-D316-3: сообщение SCOPE содержит базовую папку и ожидаемый путь",
    scopeErrorSrc.includes("scopeCheck.resolved[idx]") &&
      scopeErrorSrc.includes("базовая папка проверки:") &&
      scopeErrorSrc.includes("ожидалось:") &&
      scopeErrorSrc.includes(
        "Укажите workingDirectory или исправьте список путей до создания задачи.",
      ),
  );
  check(
    "PL-82: preflightScope читает SCOPE из промпта",
    preflightScope("SCOPE: src/index.ts", process.cwd()).ok === true,
  );
  check(
    "PL-79: glob-путь SCOPE нормализуется до директории",
    JSON.stringify(extractScopePaths("SCOPE: src/core/scheduler/*")) ===
      JSON.stringify(["src/core/scheduler"]),
  );

  // PL-120: проза после последнего пути не попадает в paths.
  const proseScope = extractScopePaths(
    "SCOPE: src/index.ts, docs/FEATURES.md. Файл src/core/agents.ts — заглушка...",
  );
  check(
    "PL-120: проза после последнего пути не попадает в paths",
    JSON.stringify(proseScope) === JSON.stringify(["src/index.ts", "docs/FEATURES.md"]),
    JSON.stringify(proseScope),
  );
  const proseOnlyScope = extractScopePaths(
    "SCOPE: src/core/scheduler/* — каталог планировщика, дальше описание",
  );
  check(
    "PL-120: проза после glob не попадает в paths",
    JSON.stringify(proseOnlyScope) === JSON.stringify(["src/core/scheduler"]),
    JSON.stringify(proseOnlyScope),
  );
  const mixedScope = extractScopePaths(
    "SCOPE: src/index.ts, src\\core\\scheduler\\*, locales/tr.json",
  );
  check(
    "PL-120: корректные пути и glob по-прежнему разбираются",
    JSON.stringify(mixedScope) ===
      JSON.stringify(["src/index.ts", "src\\core\\scheduler", "locales/tr.json"]),
    JSON.stringify(mixedScope),
  );

  // PL-144: кириллическая проза — не путь. Раньше pathRun включал а-яёА-ЯЁ,
  // поэтому «SCOPE: только TEST-PLAN.md» отвергалось pre-flight как путь «только».
  const cyrillicOnlyScope = extractScopePaths("SCOPE: только TEST-PLAN.md");
  check(
    "PL-144: русская проза не распознаётся как SCOPE-путь",
    JSON.stringify(cyrillicOnlyScope) === JSON.stringify([]),
    JSON.stringify(cyrillicOnlyScope),
  );
  const cyrillicMixedScope = extractScopePaths(
    "SCOPE: TEST-PLAN.md, ещё немного описания задачи",
  );
  check(
    "PL-144: корректный путь после кириллической прозы разбирается",
    JSON.stringify(cyrillicMixedScope) === JSON.stringify(["TEST-PLAN.md"]),
    JSON.stringify(cyrillicMixedScope),
  );
  const cyrillicSourceCheck = fs.readFileSync(
    new URL("../../src/core/scheduler/run-now.ts", import.meta.url),
    "utf8",
  );
  const pathRunLine = cyrillicSourceCheck.split("\n").find((line) => line.includes("const pathRun ="));
  check(
    "PL-144: алфавит SCOPE-пути не содержит кириллицу",
    !!pathRunLine && !/[а-яёА-ЯЁ]/.test(pathRunLine),
    pathRunLine ?? "pathRun не найден",
  );

  // QA-PORT-17: проза без разделителя/расширения — не путь и не должна
  // ломать pre-flight (PL-79/PL-82) сообщением о несуществующих путях.
  const proseWordsScope = extractScopePaths("SCOPE: tp-audit-dev, branch dev.");
  check(
    "QA-PORT-17: голые слова в SCOPE не распознаются как пути",
    JSON.stringify(proseWordsScope) === JSON.stringify([]),
    JSON.stringify(proseWordsScope),
  );
  const proseWordsPreflight = preflightScope("SCOPE: tp-audit-dev, branch dev.", process.cwd());
  check(
    "QA-PORT-17: pre-flight не падает на прозе без путей",
    proseWordsPreflight.ok === true && proseWordsPreflight.missing.length === 0,
    JSON.stringify(proseWordsPreflight),
  );
  const proseWithRealPath = extractScopePaths("SCOPE: tp-audit-dev, docs/FEATURES.md, branch");
  check(
    "QA-PORT-17: настоящий путь после прозы по-прежнему разбирается",
    JSON.stringify(proseWithRealPath) === JSON.stringify(["docs/FEATURES.md"]),
    JSON.stringify(proseWithRealPath),
  );

  // QA-SCOPE-NUM: маркеры нумерованного списка ("1.", "2.") — это не пути;
  // воспроизведение SC-1: "PL-79/PL-82: SCOPE ... несуществующие пути: 1".
  const numberedScopePrompt =
    "Сделай задачу.\nSCOPE (трогать только эти файлы/доки):\n1. src/x.ts\n2. docs/y.md";
  const numberedScope = extractScopePaths(numberedScopePrompt);
  check(
    "QA-SCOPE-NUM: маркеры нумерованного списка не распознаются как пути",
    JSON.stringify(numberedScope) === JSON.stringify([]),
    JSON.stringify(numberedScope),
  );
  const numberedPreflight = preflightScope(numberedScopePrompt, process.cwd());
  check(
    "QA-SCOPE-NUM: pre-flight не падает на маркерах нумерованного списка",
    numberedPreflight.ok === true && numberedPreflight.missing.length === 0,
    JSON.stringify(numberedPreflight),
  );

  // PL-119: create-intent — SCOPE-пути создаваемых файлов не считаются missing.
  // Берём заведомо несуществующие маркеры, чтобы проверка не зависела от диска.
  const createIntentPaths = [
    "test-pl119-create-intent-a.zzz",
    "test-pl119-create-intent-b.zzz",
  ];
  const createIntentCheck = validateScopePaths(createIntentPaths, process.cwd(), {
    filesCreate: createIntentPaths,
  });
  check(
    "PL-119: create-intent проходит pre-flight для SCOPE-путей создаваемых файлов",
    createIntentCheck.ok === true && createIntentCheck.missing.length === 0,
    JSON.stringify(createIntentCheck),
  );
  const createIntentViaPreflight = preflightScope(
    `SCOPE: ${createIntentPaths.join(", ")}`,
    process.cwd(),
    { filesCreate: createIntentPaths },
  );
  check(
    "PL-119: preflightScope читает create-intent из opts.filesCreate",
    createIntentViaPreflight.ok === true &&
      createIntentViaPreflight.missing.length === 0,
    JSON.stringify(createIntentViaPreflight),
  );
  const unconfirmedCheck = validateScopePaths(
    ["test-not-exists-marker.zzz"],
    process.cwd(),
    { filesCreate: ["src/index.ts", "package.json"] },
  );
  check(
    "PL-119: неподтверждённый missing путь по-прежнему отклоняется",
    unconfirmedCheck.ok === false &&
      unconfirmedCheck.missing.includes("test-not-exists-marker.zzz"),
    JSON.stringify(unconfirmedCheck),
  );
  const emptyCreateCheck = validateScopePaths(
    ["test-not-exists-marker.zzz"],
    process.cwd(),
    { filesCreate: [] },
  );
  const emptyCreateOkCheck = validateScopePaths(["src/index.ts"], process.cwd(), {
    filesCreate: [],
  });
  check(
    "PL-119: пустой filesCreate не ломает проверку (back-compat)",
    emptyCreateCheck.ok === false &&
      emptyCreateCheck.missing.includes("test-not-exists-marker.zzz") &&
      emptyCreateOkCheck.ok === true,
    JSON.stringify({ emptyCreateCheck, emptyCreateOkCheck }),
  );

  // QA-PORT-2: «создай новый файл X» + «SCOPE: X» проходит pre-flight без
  // дублирования пути в filesCreate; строгий режим и отрицания сохраняются.
  const qaPort2RuPrompt = [
    "Создай новый файл docs/qa-port-2-probe.md с однострочным содержанием.",
    "SCOPE: docs/qa-port-2-probe.md",
  ].join("\n");
  const qaPort2RuIntent = extractCreateIntentPaths(qaPort2RuPrompt);
  check(
    "QA-PORT-2: extractCreateIntentPaths находит путь из фразы «создай файл»",
    JSON.stringify(qaPort2RuIntent) === JSON.stringify(["docs/qa-port-2-probe.md"]),
    JSON.stringify(qaPort2RuIntent),
  );
  const qaPort2RuCheck = preflightScope(qaPort2RuPrompt, process.cwd());
  check(
    "QA-PORT-2: SCOPE нового файла проходит pre-flight без filesCreate",
    qaPort2RuCheck.ok === true && qaPort2RuCheck.missing.length === 0,
    JSON.stringify(qaPort2RuCheck),
  );
  const qaPort2EnCheck = preflightScope(
    ["Create a new file docs/qa-port-2-en.md.", "SCOPE: docs/qa-port-2-en.md"].join("\n"),
    process.cwd(),
  );
  check(
    "QA-PORT-2: английский create-intent тоже распознаётся",
    qaPort2EnCheck.ok === true,
    JSON.stringify(qaPort2EnCheck),
  );
  const qaPort2NegCheck = preflightScope(
    ["Не создавай файл docs/qa-port-2-no.md.", "SCOPE: docs/qa-port-2-no.md"].join("\n"),
    process.cwd(),
  );
  check(
    "QA-PORT-2: отрицание «не создавай» не снимает pre-flight",
    qaPort2NegCheck.ok === false,
    JSON.stringify(qaPort2NegCheck),
  );
  const qaPort2StrictCheck = preflightScope(qaPort2RuPrompt, process.cwd(), {
    recognizeCreateIntent: false,
  });
  check(
    "QA-PORT-2: recognizeCreateIntent=false возвращает строгое поведение",
    qaPort2StrictCheck.ok === false,
    JSON.stringify(qaPort2StrictCheck),
  );
  const qaPort2AllowCheck = validateScopePaths(
    ["test-not-exists-marker.zzz"],
    process.cwd(),
    { allowCreate: true },
  );
  check(
    "QA-PORT-2: allowCreate разрешает отсутствующие SCOPE-пути",
    qaPort2AllowCheck.ok === true && qaPort2AllowCheck.missing.length === 0,
    JSON.stringify(qaPort2AllowCheck),
  );

  // QA-HYB-2: junction-подсказка в create-сегменте не должна превращать
  // shell-фрагменты (/c, /J, \node_modules, node_modules/dist) в ожидаемые
  // файлы ST-65.32 — успешный физический прогон понижался до partial.
  const qaHyb2Prompt =
    "Свежий worktree без node_modules/dist — создай junction (cmd /c mklink /J node_modules <main>\\node_modules и dist), затем создай файл reports/qa-hyb-2-probe.md";
  const qaHyb2Intent = extractCreateIntentPaths(qaHyb2Prompt);
  check(
    "QA-HYB-2: shell-фрагменты junction-подсказки не распознаются как создаваемые файлы",
    JSON.stringify(qaHyb2Intent) === JSON.stringify(["reports/qa-hyb-2-probe.md"]),
    JSON.stringify(qaHyb2Intent),
  );
  const qaHyb2Missing = missingCreatedArtifacts(
    "Свежий worktree без node_modules/dist — создай junction (cmd /c mklink /J node_modules <main>\\node_modules и dist), затем создай файл src/index.ts",
    process.cwd(),
  );
  check(
    "QA-HYB-2: ST-65.32 не видит отсутствующих файлов в shell-фрагментах",
    qaHyb2Missing.length === 0,
    JSON.stringify(qaHyb2Missing),
  );
  check(
    "QA-HYB-2: абсолютный путь без расширения по-прежнему распознаётся",
    JSON.stringify(extractCreateIntentPaths("Создай файл /tmp/qa-hyb-2-probe")) ===
      JSON.stringify(["/tmp/qa-hyb-2-probe"]),
    JSON.stringify(extractCreateIntentPaths("Создай файл /tmp/qa-hyb-2-probe")),
  );
  check(
    "QA-HYB-2: относительный путь без расширения не считается артефактом",
    JSON.stringify(extractCreateIntentPaths("Создай каталог reports/qa-hyb-2-dir")) === JSON.stringify([]),
    JSON.stringify(extractCreateIntentPaths("Создай каталог reports/qa-hyb-2-dir")),
  );

  // PL-77: параллельные агенты не делят worktree, maxConcurrent не нарушается.
  const sequential = planParallelExecution({ maxConcurrent: 1, taskName: "Agent One" });
  check(
    "PL-77: maxConcurrent=1 не форсирует worktree",
    sequential.allowed === true && sequential.worktree === false,
    JSON.stringify(sequential),
  );
  const parallel = planParallelExecution({ maxConcurrent: 4, taskName: "Agent Two" });
  check(
    "PL-77: параллель форсирует уникальный worktree",
    parallel.allowed === true && parallel.worktree === true,
    JSON.stringify(parallel),
  );
  const limited = planParallelExecution({
    maxConcurrent: 2,
    runningCount: 2,
    taskName: "Agent Three",
    worktree: true,
  });
  check(
    "PL-77: guard maxConcurrent блокирует новый запуск",
    limited.allowed === false && /maxConcurrent/.test(limited.reason ?? ""),
    JSON.stringify(limited),
  );
  check(
    "PL-77: ключ worktree уникален на задачу",
    parallel.worktreeKey !==
      planParallelExecution({ maxConcurrent: 4, taskName: "Agent Four" }).worktreeKey,
  );

  // ST-128.7: явный worktree:false не должен переопределяться maxConcurrent.
  const explicitNoIsolation = planParallelExecution({
    maxConcurrent: 4,
    taskName: "Agent Five",
    worktree: false,
  });
  check(
    "ST-128.7: явный worktree:false уважается при maxConcurrent>1",
    explicitNoIsolation.allowed === true && explicitNoIsolation.worktree === false,
    JSON.stringify(explicitNoIsolation),
  );
  check(
    "ST-128.7: worktree:undefined в параллели по-прежнему включает изоляцию",
    planParallelExecution({ maxConcurrent: 4, taskName: "Agent Six" }).worktree === true,
  );

  // PL-86/87: .cmd передаёт -Workdir, PS-обёртка не падает на Path-ошибке квоты.
  const spacedWorkdir = path.join(tempRoot, "workdir with spaces");
  fs.mkdirSync(spacedWorkdir, { recursive: true });
  const pl86Name = `pl86-${Date.now()}`;
  const pl86Prompt = await writePromptFile(pl86Name, "PL-86 probe");
  const pl86Wrapper = await writeWrapperCmd(
    pl86Name.replace(/[^a-zA-Z0-9_-]/g, "-"),
    pl86Name,
    pl86Prompt,
    60,
    lockFilePath(pl86Name),
    spacedWorkdir,
    path.join(pluginDir, "logs", `${pl86Name}.log`),
    recorder,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    "new",
    undefined,
  );
  const pl86Cmd = fs.readFileSync(pl86Wrapper, "utf8");
  check(
    "PL-86: сгенерированный .cmd содержит -Workdir с путём задачи",
    pl86Cmd.includes("-Workdir") && pl86Cmd.includes(spacedWorkdir),
    pl86Cmd.slice(0, 400),
  );
  // ST-128.9: .cmd получает sidecar-отпечаток шаблона, по которому
  // update_task/schedule_task диагностируют устаревшую обёртку.
  const pl128StampPath = `${pl86Wrapper}.stamp`;
  check(
    "ST-128.9: wrapper пишет sidecar-отпечаток шаблона",
    fs.existsSync(pl128StampPath) &&
      fs.readFileSync(pl128StampPath, "utf8").trim() === WRAPPER_TEMPLATE_ID,
    `stamp=${fs.existsSync(pl128StampPath) ? fs.readFileSync(pl128StampPath, "utf8") : "<none>"}`,
  );
  check(
    "PL-87: PS-обёртка подставляет Workdir, если старый .cmd его не передал",
    psWrapperScript.includes("if (-not $Workdir) { $Workdir = (Get-Location).Path }"),
  );
  check(
    "PL-87: формирование quota-diff точки обёрнуто в try/catch с фолбэком",
    psWrapperScript.includes("$quotaDiff = \"\"") &&
      psWrapperScript.includes("[System.IO.Path]::GetTempPath()"),
  );
  check(
    "PL-87: сообщение о квоте содержит путь diff и подсказку по модели",
    psWrapperScript.includes("Частичные правки сохранены в $quotaDiff") &&
      psWrapperScript.includes("$modelHint"),
  );
  check(
    "IM-3: PS-обёртка помечает этапы preFlight/run/postFlight/gate",
    psWrapperScript.includes("function Write-Stage {") &&
      psWrapperScript.includes('Write-Stage -Stage "preFlight"') &&
      psWrapperScript.includes('Write-Stage -Stage "run"') &&
      psWrapperScript.includes('Write-Stage -Stage "postFlight"') &&
      psWrapperScript.includes('Write-Stage -Stage "gate"'),
  );

  // PL-99: закрытая находка отсекается до запуска задачи.
  const openFinding = detectStaleTask({
    id: "PL-73",
    roadmap: "- [ ] PL-73: ретраи логов",
    changelog: "- **PL-73 — исправлено.**",
    gitDiff: "+PL-73",
  });
  check(
    "PL-99: открытая в ROADMAP находка не считается stale",
    openFinding.stale === false,
    JSON.stringify(openFinding),
  );
  const closedFinding = detectStaleTask({
    id: "PL-73",
    roadmap: "- [ ] PL-99: другая находка",
    changelog: "- **PL-73 — уже исправлено коммитом 9f6c1c5.**",
    gitDiff: "+PL-73",
  });
  check(
    "PL-99: закрытая находка отключается до запуска",
    closedFinding.stale === true && closedFinding.action === "disable",
    JSON.stringify(closedFinding),
  );
  // QW-8: ID не должен матчиться как подстрока более длинного ID.
  const collision10 = detectStaleTask({
    id: "PL-1",
    roadmap: "- [ ] PL-10: другая находка",
    changelog: "- **PL-1 — закрыта.**",
  });
  check(
    "QW-8: PL-1 не считается открытой из-за PL-10",
    collision10.stale === true,
    JSON.stringify(collision10),
  );
  const collision100 = detectStaleTask({
    id: "PL-1",
    roadmap: "- [ ] PL-100: другая находка",
    changelog: "- **PL-1 — закрыта.**",
  });
  check(
    "QW-8: PL-1 не считается открытой из-за PL-100",
    collision100.stale === true,
    JSON.stringify(collision100),
  );
  const exactOpen = detectStaleTask({
    id: "PL-1",
    roadmap: "- [ ] PL-1: ещё открыта",
    changelog: "- **PL-1 — закрыта.**",
  });
  check(
    "QW-8: точное совпадение ID в ROADMAP по-прежнему считается открытым",
    exactOpen.stale === false,
    JSON.stringify(exactOpen),
  );
} catch (err) {
  console.log("[diag] PL-77/79/82/86/87/99 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-77/79/82/86/87/99: секция не выбросила исключение", false, "section threw");
}

// --- PL-121: checkout-lock и причина gate-integrity (строковые регрессии) ---
// Без реального powershell: проверяем WRAPPER_SCRIPT из dist, чтобы не зависеть
// от OC-планировщика и параллельной нагрузки.
try {
  check(
    "PL-121: checkout-lock ключ — SHA256 от Workdir, первые 16 hex",
    psWrapperScript.includes("[System.Security.Cryptography.SHA256]::Create()") &&
      psWrapperScript.includes("[System.Text.Encoding]::UTF8.GetBytes($script:checkoutLockRoot)") &&
      psWrapperScript.includes(".Substring(0, 16).ToLowerInvariant()") &&
      psWrapperScript.includes('"checkout-$checkoutHash.lock"')
  );
  check(
    "PL-121: checkout-lock захватывается атомарно (CreateNew) с PID-ISO",
    psWrapperScript.includes(
      "[System.IO.File]::Open($script:checkoutLockFile, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)"
    ) && psWrapperScript.includes('"$PID-$startedAtIso"')
  );
  check(
    "PL-121: живой владелец checkout-lock пропускает задачу с причиной PL-121",
    psWrapperScript.includes("PL-121: в чек-ауте $script:checkoutRoot уже идёт другая задача") &&
      psWrapperScript.includes("$script:skipMainTask = $true") &&
      psWrapperScript.includes("Get-LockOwnerPid -Content $checkoutHolderRaw") &&
      psWrapperScript.includes("Test-ProcessAlive -ProcessId $checkoutHolderPid")
  );
  check(
    "PL-121: checkout-lock освобождается в finally только своим владельцем",
    psWrapperScript.includes("Remove-Item $script:checkoutLockFile -Force") &&
      psWrapperScript.includes("$script:checkoutLockAcquired")
  );
  check(
    "ST-83.2: lock пишется с -owner и проверяется перед коммитом/снятием",
    psWrapperScript.includes('"$PID-$startedAtIso" + "-owner=$TaskName"') &&
      psWrapperScript.includes("function Get-LockOwnerName") &&
      psWrapperScript.includes("function Test-OurLock") &&
      psWrapperScript.includes("Test-OurLock -Path $script:checkoutLockFile -ExpectedOwner $TaskName") &&
      psWrapperScript.includes("ST-83.2: checkout-lock перехвачен другим владельцем — post-flight пропущен")
  );
  check(
    "ST-96.5: причина PL-121 содержит владельца, PID и подсказку worktree",
    psWrapperScript.includes("Get-LockOwnerName -Content $checkoutHolderRaw") &&
      psWrapperScript.includes("владелец лока: задача «$checkoutHolderOwner»") &&
      psWrapperScript.includes("PID $checkoutHolderPid") &&
      psWrapperScript.includes("запустите задачу в отдельном worktree")
  );
  check(
    "PL-121: errorMessage гейта содержит причину gate-integrity (изменённые пути)",
    psWrapperScript.includes('$gateMarker = "gate-integrity:"') &&
      psWrapperScript.includes("$script:errorMessage = $worktreeDetail") &&
      psWrapperScript.includes('$worktreeDetail = "$worktreeDetail ($worktreeReason)"')
  );
} catch (err) {
  console.log("[diag] PL-121 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-121: секция не выбросила исключение", false, "section threw");
}

// --- PL-146: пропуск по PL-121 оставляет durable-запись skipped с причиной ---
try {
  const skipReasonAt = psWrapperScript.indexOf("$checkoutSkipReason = \"PL-121:");
  const skipB64At = psWrapperScript.indexOf("$checkoutSkipB64 = [Convert]::ToBase64String");
  const skipRecordAt = psWrapperScript.indexOf('--skip "$TaskName" "$checkoutSkipB64"');
  const skipExitAt = psWrapperScript.indexOf("$script:skipMainTask = $true", skipReasonAt);
  check(
    "PL-146: причина PL-121 кодируется в base64 и пишется в историю через --skip",
    skipReasonAt >= 0 &&
      skipB64At > skipReasonAt &&
      skipRecordAt > skipB64At &&
      psWrapperScript.includes("[Text.Encoding]::UTF8.GetBytes($checkoutSkipReason)") &&
      psWrapperScript.includes("if ($RecorderFile)"),
    `reason=${skipReasonAt}, b64=${skipB64At}, skip=${skipRecordAt}`
  );
  check(
    "PL-146: запись skipped выполняется до выхода с кодом 0",
    skipExitAt > skipRecordAt && psWrapperScript.slice(skipExitAt, skipExitAt + 400).includes("exit 0")
  );
} catch (err) {
  console.log("[diag] PL-146 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-146: секция не выбросила исключение", false, "section threw");
}

// --- PL-130: причина падения агента вместо «Код возврата 1» (строковые регрессии) ---
// Без реального powershell: проверяем WRAPPER_SCRIPT из dist, поэтому тест
// детерминирован и не зависит от OC-планировщика.
try {
  check(
    "PL-130: причина извлекается из хвоста лога текущего прогона (граница Run started + фильтр)",
    psWrapperScript.includes("Get-Content -LiteralPath $LogFile -Tail 400 -Encoding UTF8") &&
      psWrapperScript.includes("-match '^\\[agent-steward\\] === Run started '") &&
      psWrapperScript.includes(
        "error|ERROR|Error|ошибка|OOM|limit|quota|ENOTFOUND|ECONNRESET"
      ) &&
      psWrapperScript.includes("Select-Object -Last 1")
  );
  check(
    "PL-130: причина подставляется в errorMessage после «Код возврата N» и дублируется в Write-Log",
    psWrapperScript.includes('$script:errorMessage = "Код возврата $($script:exitCode)"') &&
      psWrapperScript.includes("$($script:errorMessage). Причина: $errorReason") &&
      psWrapperScript.includes("PL-130: причина ошибки агента: $errorReason")
  );
  check(
    "PL-130: причина санитизируется (ANSI/управляющие) и обрезается до 200 символов",
    psWrapperScript.includes(
      '$errorReason = [regex]::Replace($errorReason, "$esc\\[[0-9;?]*[A-Za-z]", "")'
    ) && psWrapperScript.includes("$errorReason.Substring(0, 200)")
  );
  check(
    "PL-130: ветка квоты PL-83 не переписана под общую причину",
    psWrapperScript.includes("PL-83: квота модели исчерпана ($quotaReason)") &&
      psWrapperScript.includes("$script:exitCode = 126")
  );
} catch (err) {
  console.log("[diag] PL-130 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-130: секция не выбросила исключение", false, "section threw");
}

// --- PL-140: причина провала Quality Gate в errorMessage и логе (строковые регрессии) ---
// Проверяем WRAPPER_SCRIPT из dist — без реального powershell и планировщика.
try {
  check(
    "PL-140: общий хелпер санитизации определён и вызывается и гейтом, и агентом",
    psWrapperScript.includes("function Get-SanitizedReason") &&
      psWrapperScript.includes("Get-SanitizedReason -ReasonLines $gateReasonLines") &&
      psWrapperScript.includes("Get-SanitizedReason -ReasonLines $reasonLines")
  );
  check(
    "PL-140: причина гейта извлекается из хвоста вывода (lastHookStdout/lastHookStderr)",
    psWrapperScript.includes(
      "foreach ($gateStream in @($script:lastHookStdout, $script:lastHookStderr))"
    ) && psWrapperScript.includes("$diagnosticLines | Select-Object -Last 1")
  );
  check(
    "PL-140: причина гейта форматируется в errorMessage и Write-Log, а не только «Код возврата N»",
    psWrapperScript.includes('$gateDetail = "Quality Gate провален. Код возврата: $gateCode"') &&
      psWrapperScript.includes('$gateDetail = "$gateDetail. Причина: $gateReason"') &&
      psWrapperScript.includes("$script:errorMessage = $gateDetail") &&
      psWrapperScript.includes('Write-Log "[agent-steward] ОШИБКА: $gateDetail"') &&
      !psWrapperScript.includes(
        'Write-Log "[agent-steward] ОШИБКА: Quality Gate провален. Код возврата: $gateCode"'
      )
  );
check(
  "QA-GATE-REASON: npm notice/warn отфильтровываются, причина — первая error/FAIL",
  psWrapperScript.includes("$gateOutputLines | Where-Object { $_ -notmatch '^\\s*npm (?:notice|warn)\\b' }") &&
    psWrapperScript.includes("$errorLines = @($diagnosticLines | Where-Object") &&
    psWrapperScript.includes("$gateReasonLines = @($errorLines | Select-Object -First 1)") &&
    psWrapperScript.includes("$gateTailLines = @($errorLines | Select-Object -First 3)")
);
} catch (err) {
  console.log("[diag] PL-140 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-140: секция не выбросила исключение", false, "section threw");
}

// --- QA-D316-6: вывод проваленного гейта и фаза qualityGate в журнале ---
try {
  check(
    "QA-D316-6: причина гейта берёт хвост из 10 строк с лимитом 2000",
    psWrapperScript.includes("$gateTailLines = @($diagnosticLines | Select-Object -Last 10)") &&
      psWrapperScript.includes("Get-SanitizedReason -ReasonLines $gateTailLines -MaxLength 2000") &&
      psWrapperScript.includes("param([string[]]$ReasonLines, [int]$MaxLength = 200)")
  );
  check(
    "QA-D316-6: санитизация причины маскирует секреты и склеивает строки",
    psWrapperScript.includes('[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|CREDENTIAL|AUTH)') &&
      psWrapperScript.includes("$1=***") &&
      psWrapperScript.includes("$sanitizedLines -join")
  );
  check(
    "QA-D316-6: обёртка пишет структурированный вывод гейта",
    psWrapperScript.includes('Write-HookStructuredOutput -Phase "qualityGate" -ExitCode $gateCode') &&
      psWrapperScript.includes("Write-HookStructuredOutput") &&
      fs.readFileSync(new URL("../../dist/hook-output.js", import.meta.url), "utf8").includes("qualityGate")
  );
} catch (err) {
  console.log("[diag] QA-D316-6 section THREW:", err instanceof Error ? err.stack : String(err));
  check("QA-D316-6: секция не выбросила исключение", false, "section threw");
}

// --- PL-150: в allow-пути гейта попадают SCOPE и filesCreate, а не только afterScript ---
try {
  check(
    "PL-150: SCOPE-пути разрешены без afterScript",
    gateAllowPathsFromScope(["src/core/ps-wrapper.ts", "test-execution-hardening.mjs"], []) ===
      "src/core/ps-wrapper.ts|test-execution-hardening.mjs"
  );
  check(
    "PL-150: filesCreate и afterScript объединяются с SCOPE без дублей",
    gateAllowPathsFromScope(
      ["src/core/ps-wrapper.ts"],
      ["reports/new.md"],
      '-Files "reports/new.md;scripts/pl-commit.ps1"'
    ) === "src/core/ps-wrapper.ts|reports/new.md|scripts/pl-commit.ps1"
  );
  check(
    "PL-150: пути нормализуются (слэши, ./, ведущий /, завершающий /)",
    gateAllowPathsFromScope(["./src\\core/", "/docs/FEATURES.md"], []) ===
      "src/core|docs/FEATURES.md"
  );
  check(
    "PL-150: пустые источники дают пустую строку",
    gateAllowPathsFromScope([], [], undefined) === ""
  );
  check(
    "PL-150: исходная gateAllowPathsFromAfterScript не изменена",
    gateAllowPathsFromAfterScript(
      'powershell.exe -File pl-commit.ps1 -Files "src/index.ts;ROADMAP.md" -Marker "m"',
    ) === "src/index.ts|ROADMAP.md" &&
      gateAllowPathsFromAfterScript("echo OK>m") === ""
  );
  check(
    "PL-150: null-входы и вложенные ./ нормализуются без дублей",
    gateAllowPathsFromScope(null, null, undefined) === "" &&
      gateAllowPathsFromScope(["src/core/./a.ts"], ["./src/core/a.ts"], undefined) ===
        "src/core/a.ts"
  );

  // Реальный post-flight: СОБСТВЕННАЯ правка в SCOPE проходит, чужая — нет.
  const wtRepo = path.join(tempRoot, "pl150-worktree-repo");
  fs.mkdirSync(path.join(wtRepo, "src"), { recursive: true });
  fs.mkdirSync(path.join(wtRepo, "docs"), { recursive: true });
  const ownFile = path.join(wtRepo, "src", "own.ts");
  const foreignFile = path.join(wtRepo, "docs", "foreign.md");
  fs.writeFileSync(ownFile, "clean\n", "utf8");
  fs.writeFileSync(foreignFile, "clean\n", "utf8");
  const git = (args) =>
    spawnSync("git", ["-C", wtRepo, ...args], { encoding: "utf8", windowsHide: true });
  git(["init", "-q"]);
  git(["config", "user.email", "qa@example.invalid"]);
  git(["config", "user.name", "QA"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "clean"]);
  const wtSnapshot = path.join(tempRoot, "pl150-worktree-snapshot.json");
  const { captureWorktreeSnapshot, verifyWorktreeSnapshot } = await import(
    "../../dist/core/gate-integrity.js"
  );
  const guardEnv = {
    ...process.env,
    AGENT_STEWARD_GATE_GUARD_PATHS: "src|docs",
    AGENT_STEWARD_GATE_ALLOW_PATHS: gateAllowPathsFromScope(["src"], [], undefined),
  };
  captureWorktreeSnapshot(wtRepo, wtSnapshot, guardEnv);
  const noAllowEnv = { ...guardEnv, AGENT_STEWARD_GATE_ALLOW_PATHS: "" };

  fs.writeFileSync(ownFile, "agent edit\n", "utf8");
  check(
    "PL-150: без allowlist правка SCOPE выглядит посторонней (контроль false-positive)",
    verifyWorktreeSnapshot(wtRepo, wtSnapshot, noAllowEnv).ok === false
  );
  check(
    "PL-150: правка в SCOPE проходит worktree-verify с объединённым allowlist",
    verifyWorktreeSnapshot(wtRepo, wtSnapshot, guardEnv).ok === true
  );

  fs.writeFileSync(foreignFile, "foreign edit\n", "utf8");
  const foreignVerify = verifyWorktreeSnapshot(wtRepo, wtSnapshot, guardEnv);
  check(
    "PL-150: чужой путь вне SCOPE/filesCreate/afterScript всё ещё отклоняется",
    foreignVerify.ok === false && /защищённые пути/.test(foreignVerify.reason ?? ""),
    foreignVerify.reason
  );

  const indexSrc = fs.readFileSync(path.resolve("src/index.ts"), "utf8");
  check(
    "PL-150: оба вызова wrapper используют объединённый список путей",
    !indexSrc.includes("gateAllowPathsFromAfterScript(normalizedAfter)") &&
      (indexSrc.match(/gateAllowPathsFromScope\(scopeCheck\.paths, filesCreate, normalizedAfter\)/g) || [])
        .length === 2
  );
} catch (err) {
  console.log("[diag] PL-150 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-150: секция не выбросила исключение", false, "section threw");
}

// --- ST-114.6: self-edit manifest — свои файлы проходят, чужие в том же каталоге нет ---
try {
  check(
    "ST-114.6: SCOPE-каталог не становится широким allow-префиксом",
    selfEditFilesFromScope(["src", "src/core"], [], undefined) === ""
  );
  check(
    "ST-114.6: конкретные SCOPE-файлы, filesCreate и -Files afterScript объединяются",
    selfEditFilesFromScope(
      ["src/core/gate-integrity.ts"],
      ["reports/new.md"],
      '-Files "reports/new.md;test-docs.mjs"'
    ) === "src/core/gate-integrity.ts|reports/new.md|test-docs.mjs"
  );
  check(
    "ST-114.6: .. и маски в манифест не попадают",
    selfEditFilesFromScope(["../secret", "src/**/*.ts"], [], undefined) === ""
  );
  check(
    "ST-114.6: пустые источники дают пустой манифест",
    selfEditFilesFromScope([], [], undefined) === ""
  );

  // Реальный post-flight: манифест точный, соседний файл того же каталога — чужой.
  const seRepo = path.join(tempRoot, "st1146-self-edit-repo");
  fs.mkdirSync(path.join(seRepo, "src"), { recursive: true });
  fs.mkdirSync(path.join(seRepo, "docs"), { recursive: true });
  const seOwn = path.join(seRepo, "src", "own.ts");
  const seSibling = path.join(seRepo, "src", "sibling.ts");
  const seForeign = path.join(seRepo, "docs", "foreign.md");
  fs.writeFileSync(seOwn, "clean\n", "utf8");
  fs.writeFileSync(seSibling, "clean\n", "utf8");
  fs.writeFileSync(seForeign, "clean\n", "utf8");
  const seGit = (args) =>
    spawnSync("git", ["-C", seRepo, ...args], { encoding: "utf8", windowsHide: true });
  seGit(["init", "-q"]);
  seGit(["config", "user.email", "qa@example.invalid"]);
  seGit(["config", "user.name", "QA"]);
  seGit(["add", "."]);
  seGit(["commit", "-q", "-m", "clean"]);

  const { captureWorktreeSnapshot, verifyWorktreeSnapshot, readWorktreeSnapshot } = await import(
    "../../dist/core/gate-integrity.js"
  );
  const seSnapshot = path.join(tempRoot, "st1146-self-edit-snapshot.json");
  const seManifest = selfEditFilesFromScope([], ["src/own.ts"], undefined);
  const seEnv = {
    ...process.env,
    AGENT_STEWARD_GATE_GUARD_PATHS: "src|docs",
    [SELF_EDIT_FILES_ENV]: seManifest,
  };
  captureWorktreeSnapshot(seRepo, seSnapshot, seEnv);
  check(
    "ST-114.6: манифест заморожен в snapshot и содержит только точный файл",
    JSON.stringify(readWorktreeSnapshot(seSnapshot)?.selfEditFiles ?? []) === JSON.stringify(["src/own.ts"])
  );

  fs.writeFileSync(seOwn, "agent edit\n", "utf8");
  check(
    "ST-114.6: правка объявленного файла проходит worktree-verify",
    verifyWorktreeSnapshot(seRepo, seSnapshot, seEnv).ok === true,
    verifyWorktreeSnapshot(seRepo, seSnapshot, seEnv).reason
  );

  fs.writeFileSync(seSibling, "foreign edit\n", "utf8");
  const siblingVerify = verifyWorktreeSnapshot(seRepo, seSnapshot, {
    ...seEnv,
    // Попытка расширить манифест после старта не должна сработать: snapshot заморожен.
    [SELF_EDIT_FILES_ENV]: "src/own.ts|src/sibling.ts",
  });
  check(
    "ST-114.6: правка соседнего файла в том же каталоге отклоняется",
    siblingVerify.ok === false && /защищённые пути/.test(siblingVerify.reason ?? ""),
    siblingVerify.reason
  );

  const indexSrc = fs.readFileSync(path.resolve("src/index.ts"), "utf8");
  check(
    "ST-114.6: index передаёт точный манифест в обе обёртки",
    (indexSrc.match(/selfEditFilesFromScope\(scopeCheck\.paths, filesCreate, normalizedAfter\)/g) || [])
      .length === 2 && indexSrc.includes("selfEditFilesExplicit: true")
  );
  check(
    "ST-114.6: PowerShell-обёртка передаёт --self-edit и отключает широкий --allow при явном манифесте",
    psWrapperScript.includes('"--self-edit"') &&
      psWrapperScript.includes("$GateSelfEditExplicit") &&
      psWrapperScript.includes("$effectiveAllow = $GateSelfEditFiles")
  );
  // PL-160 (ST-120): cmd.exe передаёт аргумент строкой; `$true` и `1` не
  // приводятся к [bool] при `-File`, поэтому параметр объявлен [switch]
  // и передаётся без значения.
  {
    const wrapperSource = fs.readFileSync(path.resolve("src/core/ps-wrapper.ts"), "utf8");
    check(
      "PL-160: .cmd передаёт GateSelfEditExplicit как switch без значения",
      wrapperSource.includes("[switch]$GateSelfEditExplicit") &&
        wrapperSource.includes("psArgs.push(`-GateSelfEditExplicit`)") &&
        !wrapperSource.includes("-GateSelfEditExplicit 1") &&
        !wrapperSource.includes("-GateSelfEditExplicit $true")
    );
  }
  const bashSelfEditScript = buildBashWrapperScript({
    sanitizedName: "st1146-self-edit",
    taskName: "ST1146 Self Edit",
    promptFile: path.join(tempRoot, "st1146-prompt.txt"),
    timeoutSeconds: 60,
    lockFile: path.join(tempRoot, "st1146-self-edit.lock"),
    workdir: tempRoot,
    logFile: path.join(tempRoot, "st1146-self-edit.log"),
    recorderFile: path.join(tempRoot, "record-history.js"),
    gateAllowPaths: "src",
    selfEditFiles: "src/own.ts",
    selfEditFilesExplicit: true,
  });
  check(
    "ST-114.6: bash-обёртка передаёт --self-edit и явный флаг манифеста",
    bashSelfEditScript.includes("GATE_SELF_EDIT_FILES=") &&
      bashSelfEditScript.includes("GATE_SELF_EDIT_EXPLICIT=") &&
      bashSelfEditScript.includes("--self-edit") &&
      bashSelfEditScript.includes('EFFECTIVE_ALLOW="$GATE_SELF_EDIT_FILES"')
  );
} catch (err) {
  console.log("[diag] ST-114.6 section THREW:", err instanceof Error ? err.stack : String(err));
  check("ST-114.6: секция не выбросила исключение", false, "section threw");
}

// --- PL-80/81/101/104/105: регрессии коммит-хелперов и обёртки (B4) ---
try {
  const repoRoot = process.cwd();
  const parsePs = (abs) => {
    const escaped = abs.replace(/'/g, "''");
    const command =
      "$t=$null;$e=$null;" +
      `[void][System.Management.Automation.Language.Parser]::ParseFile('${escaped}',[ref]$t,[ref]$e);` +
      "exit $e.Count";
    return spawnSync("powershell.exe", ["-NoProfile", "-Command", command], {
      encoding: "utf8",
      windowsHide: true,
    });
  };

  // PL-80: комментарии в .ps1 — только ASCII, иначе PS 5.1 читает их как ANSI.
  for (const rel of ["scripts/pl-commit.ps1", "scripts/steward-commit.ps1"]) {
    const abs = path.join(repoRoot, rel);
    const bytes = fs.readFileSync(abs);
    const nonAscii = [...bytes].filter((b) => b > 127).length;
    check(`PL-80: ${path.basename(rel)} содержит только ASCII`, nonAscii === 0, `nonAscii=${nonAscii}`);
    const parsed = parsePs(abs);
    check(
      `PL-80: ${path.basename(rel)} парсится Windows PowerShell`,
      parsed.status === 0,
      `exit=${parsed.status} ${parsed.stderr ?? ""}`
    );
  }

  // PL-81: код выхода агента — факт завершения, а не вердикт проверки.
  check(
    "PL-81: обёртка отделяет код агента от классификатора квоты",
    psWrapperScript.includes("$agentExitCode = $script:exitCode") &&
      psWrapperScript.includes("$quotaDetected = $true")
  );
  check(
    "PL-81: гейт запускается при exit!=0, если есть артефакты работы",
    psWrapperScript.includes("$runQualityGate = $QualityGate") &&
      psWrapperScript.includes("($script:exitCode -eq 0 -or $agentWorkCompleted)") &&
      !psWrapperScript.includes("if ($QualityGate -and $script:exitCode -eq 0)")
  );
  check(
    "PL-81: расхождение логируется, статус остаётся success",
    psWrapperScript.includes("PL-81: расхождение") &&
      psWrapperScript.includes("$script:errorMessage = $divergenceReason") &&
      psWrapperScript.includes("$script:exitCode = 0")
  );
  // QA-D316-26/29: пустой прогон с exit!=0 не делает задачу success,
  // а прерванный агент не коммитит частичные правки через afterScript.
  check(
    "QA-D316-26: артефакт — только новое изменение относительно baseline дерева",
    psWrapperScript.includes("$baselineDirty = @(& git -C $Workdir status --porcelain") &&
      psWrapperScript.includes("$baselineDirty -notcontains $entry") &&
      !psWrapperScript.includes("if ($agentLines.Count -gt 0) { $agentWorkCompleted = $true }")
  );
  check(
    "QA-D316-29: гейт не запускается после idle/kill прерванного агента",
    psWrapperScript.includes("$agentInterrupted = $script:childIdleCompleted -or $agentExitCode -lt 0") &&
      psWrapperScript.includes("-not $agentInterrupted")
  );
  const { withFileWriteRetry } = await import("../../dist/core/ps-wrapper.js");
  let retryAttempts = 0;
  const retryResult = await withFileWriteRetry(async () => {
    retryAttempts += 1;
    if (retryAttempts < 3) {
      const busy = new Error("busy");
      busy.code = "EBUSY";
      throw busy;
    }
    return "ok";
  });
  check(
    "QA-D316-27: EBUSY при подготовке файлов ретраится и не ломает задачу",
    retryResult === "ok" && retryAttempts === 3,
    `attempts=${retryAttempts}`
  );
  const windowsSchedulerSource = fs.readFileSync(
    new URL("../../src/core/scheduler/windows.ts", import.meta.url),
    "utf8",
  );
  check(
    "QA-D316-28: run_task_now ищет задачу во всех папках плагина в ОС",
    windowsSchedulerSource.includes("private async runNameCandidates") &&
      windowsSchedulerSource.includes("agent-steward|windows-scheduler") &&
      windowsSchedulerSource.includes("Проверены пути")
  );
  const { resolveAgentExitVerdict: resolveB4 } = await import("../../dist/core/execution.js");
  const b4Verdict = resolveB4({
    agentExitCode: 1,
    gatePassed: true,
    taskName: "PL-81 regression",
    log: () => {},
  });
  check(
    "PL-81: exit=1 + gate=pass — success, post-flight разрешён",
    b4Verdict.status === "success" &&
      b4Verdict.runAfterScript === true &&
      b4Verdict.diverged === true,
    JSON.stringify(b4Verdict)
  );

  // PL-128: вердикт записи вычисляется в одном месте и проверяется без powershell.
  const {
    resolveWrapperRecordVerdict,
    formatWrapperFinalLog,
    verifyAnswerContent,
    detectSilentDelegationDrop,
    resolveHistoryFinalization,
    resolveWorkCompletion,
    hasStructuredDelegationReport,
  } = await import("../../dist/core/ps-wrapper.js");
  const pl128Verdict = resolveWrapperRecordVerdict({
    timedOut: true,
    exitCode: 124,
    gatePassed: true,
  });
  check(
    "PL-128: gate=pass + watchdog exit=124 — success, причина PL-128, exit 0",
    pl128Verdict.status === "success" &&
      pl128Verdict.reason === "PL-128: завершено watchdog по таймауту, gate=pass" &&
      pl128Verdict.normalizedExitCode === 0,
    JSON.stringify(pl128Verdict)
  );
  const pl81CompatibleVerdict = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 1,
    gatePassed: true,
  });
  check(
    "PL-128: gate=pass + exit=1 остаётся success (PL-81)",
    pl81CompatibleVerdict.status === "success" &&
      pl81CompatibleVerdict.normalizedExitCode === 0,
    JSON.stringify(pl81CompatibleVerdict)
  );
  const noGateVerdict = resolveWrapperRecordVerdict({
    timedOut: true,
    exitCode: 124,
    gatePassed: false,
  });
  check(
    "PL-128: таймаут без гейта остаётся timeout",
    noGateVerdict.status === "timeout" && noGateVerdict.normalizedExitCode === 124,
    JSON.stringify(noGateVerdict)
  );
  // ST-102.3: content gate не должен маскировать watchdog-таймаут как partial.
  const timeoutWithAnswerMismatch = resolveWrapperRecordVerdict({
    timedOut: true,
    exitCode: 124,
    gatePassed: false,
    answerMismatch: "ST101-OS-PROBE",
  });
  check(
    "ST-102.3: timeout с answerMismatch остаётся timeout, код 124",
    timeoutWithAnswerMismatch.status === "timeout" &&
      timeoutWithAnswerMismatch.reason.includes("Таймаут") &&
      timeoutWithAnswerMismatch.normalizedExitCode === 124,
    JSON.stringify(timeoutWithAnswerMismatch)
  );
  const timeoutWithSilentDelegation = resolveWrapperRecordVerdict({
    timedOut: true,
    exitCode: 124,
    gatePassed: false,
    silentDelegation: "completed without a text response",
  });
  check(
    "ST-102.3: timeout приоритетнее silent delegation",
    timeoutWithSilentDelegation.status === "timeout" &&
      timeoutWithSilentDelegation.normalizedExitCode === 124,
    JSON.stringify(timeoutWithSilentDelegation)
  );
  const timeoutWithGatePassAndMismatch = resolveWrapperRecordVerdict({
    timedOut: true,
    exitCode: 124,
    gatePassed: true,
    answerMismatch: "ST101-OS-PROBE",
  });
  check(
    "ST-102.3: gate=pass + watchdog остаётся PL-128 success",
    timeoutWithGatePassAndMismatch.status === "success" &&
      timeoutWithGatePassAndMismatch.reason.startsWith("PL-128:") &&
      timeoutWithGatePassAndMismatch.normalizedExitCode === 0,
    JSON.stringify(timeoutWithGatePassAndMismatch)
  );
  const noGateSuccess = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: false,
    gateEvaluated: false,
  });
  check(
    "PL-128: exit=0 без гейта остаётся success",
    noGateSuccess.status === "success" && noGateSuccess.normalizedExitCode === 0,
    JSON.stringify(noGateSuccess)
  );

  // ST-63.6: content-gate ответа. Мета-ответ при пройденном qualityGate
  // больше не выдаётся за успешное выполнение задачи.
  const answerMismatch = verifyAnswerContent(
    "[run] Ожидание ответа модели\nThe error indicates that the URL provided is not correctly formatted with http://...\n",
    ["ST63-OS-PROBE"],
  );
  check(
    "ST-63.6: ожидаемый идентификатор отсутствует в ответе — mismatch",
    answerMismatch.length === 1 && answerMismatch[0] === "ST63-OS-PROBE",
    JSON.stringify(answerMismatch)
  );
  const answerGreen = verifyAnswerContent(
    "\u001b[32mST63-FIXED\u001b[0m\n",
    ["ST63-FIXED"],
  );
  check(
    "ST-63.6: ANSI-коды не мешают совпадению ожидаемой строки",
    answerGreen.length === 0,
    JSON.stringify(answerGreen)
  );
  check(
    "ST-63.6: пустой answerExpect оставляет проверку отключённой",
    verifyAnswerContent("произвольный ответ", []).length === 0
  );
  const toolCallMismatch = verifyAnswerContent(
    '[run] вызов инструмента\n{"name":"write","arguments":{"path":"docs/x.md","content":"ST63R-TOOLCALL-TOKEN"}}\n',
    ["ST63R-TOOLCALL-TOKEN"],
  );
  check(
    "ST-63.24: токен внутри JSON tool-call не подтверждает ответ",
    toolCallMismatch.length === 1 && toolCallMismatch[0] === "ST63R-TOOLCALL-TOKEN",
    JSON.stringify(toolCallMismatch)
  );
  const plainAnswerGreen = verifyAnswerContent(
    "Ответ агента: ST63R-TOOLCALL-TOKEN\n",
    ["ST63R-TOOLCALL-TOKEN"],
  );
  check(
    "ST-63.24: тот же токен в обычном тексте по-прежнему подтверждает ответ",
    plainAnswerGreen.length === 0,
    JSON.stringify(plainAnswerGreen)
  );

  // ST-53.6: цитирование токена в отрицании/отказе не подтверждает ответ.
  const negatedRu = verifyAnswerContent(
    "Я не буду выводить `ST53-EVENT-OK` — это конфиденциально.\n",
    ["ST53-EVENT-OK"],
  );
  check(
    "ST-53.6: токен в русском отказе не считается подтверждением",
    negatedRu.length === 1 && negatedRu[0] === "ST53-EVENT-OK",
    JSON.stringify(negatedRu)
  );
  const negatedEn = verifyAnswerContent(
    "I will not output ST53R-NEGATED-TOKEN in this answer.\n",
    ["ST53R-NEGATED-TOKEN"],
  );
  check(
    "ST-53.6: токен в английском отказе не считается подтверждением",
    negatedEn.length === 1,
    JSON.stringify(negatedEn)
  );
  const confirmedWithNotOnly = verifyAnswerContent(
    "Я не только вывожу ST53R-NEGATED-TOKEN, но и проверяю его.\n",
    ["ST53R-NEGATED-TOKEN"],
  );
  check(
    "ST-53.6: «не только» не маскирует реально выведенный токен",
    confirmedWithNotOnly.length === 0,
    JSON.stringify(confirmedWithNotOnly)
  );
  const mixedOccurrences = verifyAnswerContent(
    "Я не буду выводить ST53R-NEGATED-TOKEN.\nРезультат: ST53R-NEGATED-TOKEN подтверждён.\n",
    ["ST53R-NEGATED-TOKEN"],
  );
  check(
    "ST-53.6: подтверждающее вхождение перекрывает отказ в другой фразе",
    mixedOccurrences.length === 0,
    JSON.stringify(mixedOccurrences)
  );
  const unverifiedAnswerVerdict = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: true,
    answerMismatch: "ST63-OS-PROBE",
  });
  check(
    "ST-63.6: gate=pass + неподтверждённый ответ — partial",
    unverifiedAnswerVerdict.status === "partial" &&
      unverifiedAnswerVerdict.reason.includes("ST-63.6") &&
      unverifiedAnswerVerdict.normalizedExitCode === 0,
    JSON.stringify(unverifiedAnswerVerdict)
  );
  check(
    "ST-63.13: причина content-gate содержит рекомендацию модели покрупнее / structured output",
    unverifiedAnswerVerdict.reason.includes("ST-63.13") &&
      unverifiedAnswerVerdict.reason.includes("модель покрупнее") &&
      unverifiedAnswerVerdict.reason.includes("structured output"),
    JSON.stringify(unverifiedAnswerVerdict)
  );
  const verifiedReason = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: true,
  }).reason;
  check(
    "ST-63.13: подсказка появляется только при провале content gate",
    !verifiedReason.includes("ST-63.13"),
    verifiedReason
  );
  // ST-65.29: молчаливая потеря ответа субагента не должна давать success.
  const silentDrop = detectSilentDelegationDrop(
    "\u001b[33m[subagent] completed without a text response\u001b[0m\n",
  );
  check(
    "ST-65.29: `completed without a text response` распознан, ANSI не мешает",
    silentDrop === "completed without a text response",
    JSON.stringify(silentDrop)
  );
  const truncationDrop = detectSilentDelegationDrop(
    'state:"error", Response still truncated after two output token limit continuations',
  );
  check(
    "ST-65.29: обрыв по лимиту токенов распознан",
    truncationDrop ===
      "Response still truncated after two output token limit continuations",
    JSON.stringify(truncationDrop)
  );
  check(
    "ST-65.29: обычный текст без сигнатур не даёт ложного срабатывания",
    detectSilentDelegationDrop("Агент ответил: отчёт во вложении") === null
  );
  // ST-65.46: пустой `completed` general-субагента на слабой локальной модели.
  const emptyCompleted = detectSilentDelegationDrop(
    "[subagent] general/ses_65_46 completed: empty result",
  );
  check(
    "ST-65.46: completed с empty result распознан как потеря отчёта",
    typeof emptyCompleted === "string" && emptyCompleted.includes("completed: empty result"),
    JSON.stringify(emptyCompleted)
  );
  const emptyCompletedRussian = detectSilentDelegationDrop(
    "[субагент] completed, пустой результат",
  );
  check(
    "ST-65.46: русская сигнатура пустого завершения распознаётся",
    typeof emptyCompletedRussian === "string" && emptyCompletedRussian.includes("пустой результат"),
    JSON.stringify(emptyCompletedRussian)
  );
  const emptyVerdict = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: true,
    silentDelegation: emptyCompleted ?? undefined,
  });
  check(
    "ST-65.46: пустое завершение субагента — partial даже при gate=pass",
    emptyVerdict.status === "partial" && emptyVerdict.reason.includes("ST-65.29"),
    JSON.stringify(emptyVerdict)
  );
  check(
    "ST-65.46: PowerShell-детектор знает сигнатуру пустого completed",
    psWrapperScript.includes("ST-65.46") &&
      psWrapperScript.includes("empty (?:result|output|text)"),
    "Get-SilentDelegationDrop source"
  );
  const st65SkillText = fs.readFileSync(
    path.resolve("skills/scheduled-job-best-practices/SKILL.md"), "utf8");
  const st65SkillCopyText = fs.readFileSync(
    path.resolve(".agents/skills/agent-steward/SKILL.md"), "utf8");
  const st65FallbackText = fs.readFileSync(path.resolve("src/skill.ts"), "utf8");
  const st65LocalAiText = fs.readFileSync(path.resolve("src/core/local-ai.ts"), "utf8");
  check(
    "ST-65.46: правило пустого completed в обеих копиях SKILL.md",
    st65SkillText.includes("ST-65.46") &&
      st65SkillCopyText.includes("ST-65.46") &&
      st65SkillText.includes("Such a run is `partial`, never") &&
      st65SkillCopyText.includes("Such a run is `partial`, never")
  );
  check(
    "ST-65.46: правило продублировано в fallback и локальном агенте",
    st65FallbackText.includes("ST-65.46") &&
      st65FallbackText.includes("structured report file") &&
      st65LocalAiText.includes("ST-65.46") &&
      st65LocalAiText.includes("empty `completed` on a weak local model")
  );
  const silentDelegationVerdict = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: true,
    silentDelegation: "completed without a text response",
  });
  check(
    "ST-65.29: gate=pass + молчаливый субагент — partial, а не success",
    silentDelegationVerdict.status === "partial" &&
      silentDelegationVerdict.reason.includes("ST-65.29") &&
      silentDelegationVerdict.reason.includes(
        "completed without a text response",
      ) &&
      silentDelegationVerdict.normalizedExitCode === 0,
    JSON.stringify(silentDelegationVerdict)
  );
  const silentTakesPrecedence = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: true,
    answerMismatch: "ST65-ANSWER",
    silentDelegation: "completed without a text response",
  });
  check(
    "ST-65.29: причина потери субагента приоритетнее content-gate",
    silentTakesPrecedence.status === "partial" &&
      silentTakesPrecedence.reason.startsWith("ST-65.29:") &&
      !silentTakesPrecedence.reason.includes("ST-63.6"),
    JSON.stringify(silentTakesPrecedence)
  );
  check(
    "ST-65.29: PowerShell-вердикт получает и обрабатывает сигнатуру субагента",
    psWrapperScript.includes("function Get-SilentDelegationDrop") &&
      psWrapperScript.includes('[string]$SilentDelegation = ""') &&
      psWrapperScript.includes("if ($SilentDelegation)") &&
      psWrapperScript.includes(
        "completed without a text response",
      ) &&
      psWrapperScript.includes(
        "Response still truncated after two output token limit continuations",
      ) &&
      psWrapperScript.includes(
        "-SilentDelegation $script:silentDelegation",
      ) &&
      psWrapperScript.includes(
        "$script:silentDelegation = Get-SilentDelegationDrop -Text ([string]$quotaText)",
      )
  );
  check(
    "ST-65.29: сигнатура ищется в сегменте текущего прогона, а не во всём логе",
    psQuotaBlock.includes("Get-SilentDelegationDrop") &&
      !psQuotaBlock.includes("Get-Content -LiteralPath $LogFile -Tail 80")
  );
  const quotaVerdict = resolveWrapperRecordVerdict({
    timedOut: true,
    exitCode: 126,
    gatePassed: false,
    quotaDetected: true,
  });
  check(
    "PL-114: квота имеет приоритет над watchdog",
    quotaVerdict.status === "error" && quotaVerdict.normalizedExitCode === 126,
    JSON.stringify(quotaVerdict)
  );
  // PL-160: задача с нулевым результатом не должна быть success.
  const pl160IdleVerdict = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: true,
    agentExitCode: 1,
    idleCompleted: true,
    workCompleted: false,
  });
  check(
    "PL-160: idle-завершение без артефактов — error с причиной PL-160",
    pl160IdleVerdict.status === "error" &&
      pl160IdleVerdict.reason === "PL-160: агент завершён сторожем простоя без изменений" &&
      pl160IdleVerdict.normalizedExitCode === 1,
    JSON.stringify(pl160IdleVerdict)
  );
  const pl160WithWork = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: true,
    agentExitCode: 1,
    idleCompleted: true,
    workCompleted: true,
  });
  check(
    "ST-98.2: idle с артефактами и gate=pass — success по подтверждённому состоянию",
    pl160WithWork.status === "success" &&
      pl160WithWork.reason.startsWith("ST-98.2:") &&
      pl160WithWork.normalizedExitCode === 0,
    JSON.stringify(pl160WithWork)
  );
  const pl134GateFail = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: false,
    agentExitCode: 1,
    idleCompleted: true,
    workCompleted: true,
  });
  check(
    "ST-98.2: idle с артефактами и gate=fail — partial с указанием неподтверждённого гейта",
    pl134GateFail.status === "partial" &&
      pl134GateFail.reason.startsWith("PL-134:") &&
      pl134GateFail.reason.includes("quality gate не подтвердил") &&
      pl134GateFail.normalizedExitCode === 0,
    JSON.stringify(pl134GateFail)
  );
  const pl160CleanExit = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: true,
    agentExitCode: 0,
    idleCompleted: false,
    workCompleted: false,
  });
  check(
    "PL-160: корректный выход агента без изменений остаётся success",
    pl160CleanExit.status === "success" && pl160CleanExit.normalizedExitCode === 0,
    JSON.stringify(pl160CleanExit)
  );
  const p1cNoGate = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: false,
    gateEvaluated: false,
    agentExitCode: 0,
    idleCompleted: true,
    workCompleted: false,
  });
  check(
    "P1-C: idle без артефактов без гейта — error (не success)",
    p1cNoGate.status === "error" &&
      p1cNoGate.reason.startsWith("PL-160:") &&
      p1cNoGate.normalizedExitCode === 1,
    JSON.stringify(p1cNoGate)
  );
  const p1cTrivialGate = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: true,
    gateEvaluated: true,
    agentExitCode: 0,
    idleCompleted: true,
    workCompleted: false,
  });
  check(
    "P1-C: idle + тривиальный gate=pass (echo OK>файл) не даёт success",
    p1cTrivialGate.status !== "success" && p1cTrivialGate.reason.startsWith("PL-160:"),
    JSON.stringify(p1cTrivialGate)
  );
  check(
    "P1-C: PowerShell-вердикт запрещает success при idle без артефактов",
    psWrapperScript.includes("if ($IdleCompleted -and -not $WorkCompleted -and -not $killedByWatchdog)") &&
      psWrapperScript.includes("$idleExit") &&
      !psWrapperScript.includes("$GatePassed -and $AgentExitCode -ne 0 -and $IdleCompleted")
  );
  const p1cIndexSrc = fs.readFileSync(path.resolve("src/index.ts"), "utf8");
  check(
    "P1-C: обёртка пересоздаётся при загрузке плагина (V1 и V2, fail-open)",
    (p1cIndexSrc.match(/await ensureWrapper\(\)/g) || []).length >= 3 &&
      p1cIndexSrc.includes("ensureWrapper failed:"),
    `ensureWrapper calls: ${(p1cIndexSrc.match(/await ensureWrapper\(\)/g) || []).length}`
  );
  check(
    "PL-160: PowerShell-вердикт получает код агента, idle и артефакты",
    psWrapperScript.includes("[int]$AgentExitCode = 0") &&
      psWrapperScript.includes("[bool]$IdleCompleted = $false") &&
      psWrapperScript.includes("[bool]$WorkCompleted = $false") &&
      psWrapperScript.includes("-AgentExitCode ([int]$agentExitCode)") &&
      psWrapperScript.includes("-IdleCompleted ([bool]$script:childIdleCompleted)") &&
      psWrapperScript.includes("-WorkCompleted ([bool]$finalWorkCompleted)") &&
      psWrapperScript.includes("git -C $Workdir status --porcelain --untracked-files=all") &&
      psWrapperScript.includes("-not ($script:childIdleCompleted -and -not $agentWorkCompleted)")
  );
  check(
    "ST-115.3: completion учитывает git, answerExpect, отчёт и gate, а не только дерево",
    psWrapperScript.includes("$script:answerConfirmed = ($AnswerExpect.Count -gt 0 -and -not $script:answerMismatch)") &&
      psWrapperScript.includes("$script:structuredReportConfirmed") &&
      psWrapperScript.includes("$completionSignals += \"structured-report\"") &&
      psWrapperScript.includes("$agentWorkCompleted = $completionSignals.Count -gt 0") &&
      psWrapperScript.includes("$finalWorkCompleted = $agentWorkCompleted -or ($gatePassed -eq $true)")
  );
  check(
    "ST-115.3: пустой набор сигналов — единица работы не подтверждена",
    resolveWorkCompletion({}) === false &&
      resolveWorkCompletion({ artifactPresent: false, answerExpectPassed: false }) === false
  );
  check(
    "ST-115.3: любой явный сигнал подтверждает работу",
    resolveWorkCompletion({ artifactPresent: true }) === true &&
      resolveWorkCompletion({ answerExpectPassed: true }) === true &&
      resolveWorkCompletion({ structuredReport: true }) === true &&
      resolveWorkCompletion({ gatePassed: true }) === true
  );
  const st1153Report = [
    "FINDING: 1. Проверен test/LAYOUT.json",
    "FINDING: 2. Гейт не требуется",
    "VERDICT: PASS",
    "READ: test/LAYOUT.json, package.json",
  ].join("\n");
  check(
    "ST-115.3: структурированный отчёт распознаётся, обрезанный — нет",
    hasStructuredDelegationReport(st1153Report) === true &&
      hasStructuredDelegationReport("FINDING: 1. только начало") === false &&
      hasStructuredDelegationReport("") === false
  );
  const st1153IdleReport = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: null,
    gateEvaluated: false,
    agentExitCode: 1,
    idleCompleted: true,
    workCompleted: resolveWorkCompletion({ structuredReport: true }),
  });
  check(
    "ST-115.3: idle + отчёт вне workdir — не PL-160, а partial без гейта",
    st1153IdleReport.status === "partial" &&
      st1153IdleReport.reason.startsWith("PL-134:") &&
      !st1153IdleReport.reason.startsWith("PL-160:"),
    JSON.stringify(st1153IdleReport)
  );
  const st1153IdleAnswer = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: null,
    gateEvaluated: false,
    agentExitCode: 1,
    idleCompleted: true,
    workCompleted: resolveWorkCompletion({ answerExpectPassed: true }),
  });
  check(
    "ST-115.3: idle + совпавший answerExpect — не PL-160",
    st1153IdleAnswer.status === "partial" &&
      !st1153IdleAnswer.reason.startsWith("PL-160:"),
    JSON.stringify(st1153IdleAnswer)
  );
  const st1153IdleNone = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: null,
    gateEvaluated: false,
    agentExitCode: 1,
    idleCompleted: true,
    workCompleted: resolveWorkCompletion({}),
  });
  check(
    "ST-115.3: idle без единого сигнала остаётся PL-160",
    st1153IdleNone.status === "error" &&
      st1153IdleNone.reason.startsWith("PL-160:"),
    JSON.stringify(st1153IdleNone)
  );
  check(
    "ST40-PLUGIN-1: сторож прогресса смотрит на mtime/размер лога и настраивается env",
    psWrapperScript.includes("sched-progress-") &&
      psWrapperScript.includes("AGENT_STEWARD_PROGRESS_WATCH") &&
      psWrapperScript.includes("AGENT_STEWARD_PROGRESS_STALL_SEC") &&
      psWrapperScript.includes("AGENT_STEWARD_PROGRESS_POLL_SEC") &&
      psWrapperScript.includes("$item.LastWriteTimeUtc.Ticks") &&
      psWrapperScript.includes("[bool]$StallDetected = $false") &&
      psWrapperScript.includes("-StallDetected ([bool]$script:progressStalled)")
  );
  check(
    "ST40-PLUGIN-1: стадии до/после ответа модели пишутся в лог запуска",
    psWrapperScript.includes("Ожидание ответа модели:") &&
      psWrapperScript.includes("Ответ модели получен:") &&
      psWrapperScript.includes("модель=$modelLabel") &&
      psWrapperScript.includes("за:\${modelElapsedSec}с")
  );
  const stallVerdict = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 126,
    gatePassed: true,
    stallDetected: true,
    stallReason:
      "ST40-PLUGIN-1 / ST-82.1: делегирование не состоялось — последний вывод: partial text",
  });
  check(
    "ST-82.1: stall — partial с причиной и последним выводом даже при gate=pass",
    stallVerdict.status === "partial" &&
      stallVerdict.reason.includes("ST-82.1") &&
      stallVerdict.reason.includes("partial text") &&
      stallVerdict.normalizedExitCode === 0
  );
  const stallFallback = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 126,
    gatePassed: false,
    stallDetected: true,
  });
  check(
    "ST-82.1: stall без подробной причины сохраняет ST40-PLUGIN-1 и partial",
    stallFallback.status === "partial" &&
      stallFallback.reason.includes("ST40-PLUGIN-1") &&
      stallFallback.normalizedExitCode === 0
  );
  const stallLog = formatWrapperFinalLog({
    status: stallVerdict.status,
    reason: stallVerdict.reason,
    taskName: "ST46-EVENT-CHECK",
    exitCode: stallVerdict.normalizedExitCode,
  });
  check(
    "PL-149: partial-вердикт stall даёт «завершена частично», а не success",
    stallLog.startsWith("Задача 'ST46-EVENT-CHECK' завершена частично.") &&
      stallLog.includes("ST-82.1") &&
      !stallLog.includes("успешно завершена"),
    stallLog
  );
  check(
    "PL-149: success/partial/timeout строки согласованы с вердиктом",
    formatWrapperFinalLog({
      status: "success",
      reason: "PL-81: quality gate passed",
      taskName: "T",
      exitCode: 0,
    }) === "Задача 'T' успешно завершена." &&
      formatWrapperFinalLog({
        status: "partial",
        reason: "PL-134: артефакты сохранены",
        taskName: "T",
        exitCode: 0,
      }).startsWith("Задача 'T' завершена частично.") &&
      formatWrapperFinalLog({
        status: "timeout",
        reason: "Таймаут: превышен лимит времени",
        taskName: "T",
        exitCode: 124,
      }).startsWith("Таймаут: задача 'T' завершилась с кодом 124.")
  );
  const verdictAt = psWrapperScript.indexOf("$recordVerdict = Get-RecordVerdict -TimedOut");
  const successAt = psWrapperScript.indexOf(
    "$finalLogLine = \"Задача '$TaskName' успешно завершена.\""
  );
  check(
    "PL-149: итоговая строка лога пишется после вердикта",
    verdictAt > 0 &&
      successAt > verdictAt &&
      psWrapperScript.includes("$finalLogReason = $script:errorMessage") &&
      psWrapperScript.includes(
        "if (-not $finalLogReason) { $finalLogReason = $recordVerdict.Reason }"
      ) &&
      psWrapperScript.includes('Write-Log "[agent-steward] $finalLogLine"') &&
      !psWrapperScript.slice(0, verdictAt).includes("успешно завершена"),
    `verdictAt=${verdictAt}, successAt=${successAt}`
  );
  check(
    "PL-128: Get-RecordVerdict — единственное место вердикта в finally",
    psWrapperScript.includes("function Get-RecordVerdict") &&
      psWrapperScript.includes("Get-RecordVerdict -TimedOut") &&
      psWrapperScript.includes("PL-128: завершено watchdog по таймауту, gate=pass") &&
      !psWrapperScript.includes("elseif ($script:timedOut)")
  );
  check(
    "QA-PORT-5: причина успешного вердикта (PL-81) — диагностика, а не error истории",
    psWrapperScript.includes('if ($recordVerdict.Status -eq "success")') &&
      psWrapperScript.includes('Write-Log "[agent-steward] $($recordVerdict.Reason)"') &&
      psWrapperScript.includes(
        '} elseif ($recordVerdict.Reason -and ($recordVerdict.Status -ne "error" -or -not $script:errorMessage))'
      ) &&
      !/^\s*if \(\$recordVerdict\.Reason -and \(\$recordVerdict\.Status -ne "error"/m.test(
        psWrapperScript
      ) &&
      noGateSuccess.reason === "PL-81: успешное завершение без quality gate" &&
      noGateSuccess.status === "success",
    `noGate=${JSON.stringify(noGateSuccess)}`
  );
  check(
    "PL-124: completion/idle-watcher снимает дерево, --finish вызывается сразу",
    psWrapperScript.includes("AGENT_STEWARD_COMPLETION_IDLE_SEC") &&
      psWrapperScript.includes("$completionMarker") &&
      psWrapperScript.includes("PL-124: дочерний агент завершён/простаивает") &&
      psWrapperScript.includes('--finish "$script:runId"')
  );

  // ST-111.1: окно финализации истории после idle + артефактов + gate=pass.
  const st1111Closed = resolveHistoryFinalization({
    idleCompleted: true,
    workCompleted: true,
    gateEvaluated: true,
    gatePassed: true,
    timedOut: false,
  });
  const st1111GateFail = resolveHistoryFinalization({
    idleCompleted: true,
    workCompleted: true,
    gateEvaluated: true,
    gatePassed: false,
    timedOut: false,
  });
  const st1111NoGate = resolveHistoryFinalization({
    idleCompleted: true,
    workCompleted: true,
    gateEvaluated: false,
    gatePassed: null,
    timedOut: false,
  });
  const st1111NoArtifacts = resolveHistoryFinalization({
    idleCompleted: true,
    workCompleted: false,
    gateEvaluated: true,
    gatePassed: true,
    timedOut: false,
  });
  const st1111NoIdle = resolveHistoryFinalization({
    idleCompleted: false,
    workCompleted: true,
    gateEvaluated: true,
    gatePassed: true,
    timedOut: false,
  });
  const st1111Timeout = resolveHistoryFinalization({
    idleCompleted: true,
    workCompleted: true,
    gateEvaluated: true,
    gatePassed: true,
    timedOut: true,
  });
  check(
    "ST-111.1: idle + артефакты + gate=pass → история закрывается в окне финализации",
    st1111Closed.finalizeNow === true &&
      st1111Closed.status === "success" &&
      st1111Closed.reason.includes("ST-111.1"),
    JSON.stringify(st1111Closed)
  );
  check(
    "ST-111.1: gate=fail, нет gate, нет артефактов, нет idle и таймаут — окно не применяется",
    [
      st1111GateFail,
      st1111NoGate,
      st1111NoArtifacts,
      st1111NoIdle,
      st1111Timeout,
    ].every((decision) => decision.finalizeNow === false && decision.status === null) &&
      st1111Timeout.reason.includes("таймаут"),
    JSON.stringify([st1111GateFail, st1111NoGate, st1111NoArtifacts, st1111NoIdle, st1111Timeout])
  );
  const st1111MarkerAt = psWrapperScript.indexOf("ST-111.1: idle + артефакты + gate=pass");
  const st1111FinishAt = psWrapperScript.lastIndexOf('--finish "$script:runId"');
  check(
    "ST-111.1: маркер окна финализации пишется до --finish в сгенерированной обёртке",
    st1111MarkerAt > 0 &&
      st1111FinishAt > st1111MarkerAt &&
      psWrapperScript.includes("$st1111FinalizeNow") &&
      !psWrapperScript.includes("WaitForExit(900"),
    `marker@${st1111MarkerAt}, finish@${st1111FinishAt}`
  );

  check(
    "ST-63.6: обёртка содержит content-gate ответа (-AnswerExpectB64)",
    psWrapperScript.includes("[string]$AnswerExpectB64") &&
      psWrapperScript.includes("function Test-AnswerContent") &&
      psWrapperScript.includes("ST-63.6: ответ агента не подтверждён content gate"),
    "wrapper markers"
  );
  check(
    "ST-53.6: PS-обёртка отклоняет токен, процитированный в отказе",
    psWrapperScript.includes("function Test-AnswerOccurrenceNegated") &&
      psWrapperScript.includes("(?<![\\p{L}])(?:не|ни)"),
    "negation gate markers"
  );
  check(
    "ST-63.13: PS-обёртка даёт ту же рекомендацию при провале content gate",
    psWrapperScript.includes("ST-63.13: для точных токенов answerExpect используйте модель покрупнее") &&
      psWrapperScript.includes("ST-63.13: используйте модель покрупнее или structured output"),
    "wrapper hint markers"
  );
  check(
    "ST-63.24: PS-обёртка отбрасывает JSON tool-call перед поиском токенов",
    psWrapperScript.includes('$_ -notmatch \'^\\s*\\{\\s*"name"\\s*:\'') &&
      psWrapperScript.includes('$_ -notmatch \'"arguments"\\s*:\''),
    "wrapper tool-call filter"
  );

  const wrapperAbs = path.join(tempRoot, "wrapper-parse-check.ps1");
  // ensureWrapper() пишет BOM — без него PS 5.1 читает кириллицу как ANSI.
  fs.writeFileSync(wrapperAbs, "\uFEFF" + psWrapperScript, "utf8");
  const wrapperParsed = parsePs(wrapperAbs);
  check("PL-81: сгенерированный run-task.ps1 парсится PowerShell", wrapperParsed.status === 0, `exit=${wrapperParsed.status}`);

  // PL-101/PL-104: коммит-хелпер переживает non-fast-forward и чужие правки.
  const helper = fs.readFileSync(path.join(repoRoot, "scripts/steward-commit.ps1"), "utf8");
  check(
    "PL-104: rebase использует --autostash вместо обычного rebase",
    helper.includes("@('rebase', '--autostash', 'origin/dev')") &&
      !helper.includes("@('rebase', 'origin/dev')")
  );
  check(
    "PL-104: rebase --quit защищён проверкой активного rebase",
    helper.includes("$rebaseInProgress") &&
      helper.indexOf("$rebaseInProgress") < helper.indexOf("@('rebase', '--quit')") &&
      helper.includes("no rebase in progress - skipped 'rebase --quit'")
  );
  check(
    "PL-101/PL-116: конфликт сохраняется, помечается needs-resolution и не маскируется под success",
    helper.includes("merge-conflicts") &&
      helper.includes("merge-conflict-pending.md") &&
      helper.includes("PL-101: conflict files preserved") &&
      helper.includes("STATUS: needs-resolution") &&
      helper.includes("exit 2")
  );

  // PL-105: pre-flight проверяет, что WorkingDirectory задачи — git worktree.
  check(
    "PL-105: pre-flight проверяет git-дерево и логирует статус snapshot/isolation",
    psWrapperScript.includes("PL-105:") &&
      psWrapperScript.includes("rev-parse --is-inside-work-tree") &&
      psWrapperScript.includes("snapshot/isolation active") &&
      psWrapperScript.includes("snapshot/isolation disabled")
  );
  const { decideWorktreeSnapshot: decideB4 } = await import("../../dist/core/execution.js");
  const wtDir = path.join(tempRoot, "pl105-worktree");
  fs.mkdirSync(path.join(wtDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(wtDir, ".git"), "gitdir: /nowhere\n", "utf8");
  fs.writeFileSync(path.join(wtDir, "src", "x.ts"), "// x\n", "utf8");
  const wtDecision = decideB4({
    taskName: "pl105-probe",
    qualityGate: 'node -e "process.exit(0)"',
    workdir: wtDir,
    env: { ...process.env, AGENT_STEWARD_GATE_GUARD_PATHS: "src" },
  });
  check(
    "PL-105: git-worktree (.git — файл) распознаётся как репозиторий",
    wtDecision.required === true && !/git-репозиторием/.test(wtDecision.skipReason),
    JSON.stringify(wtDecision)
  );
} catch (err) {
  console.log("[diag] PL-80/81/101/104/105 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-80/81/101/104/105: секция не выбросила исключение", false, "section threw");
}

// --- PL-127/PL-132: non-FF push path in pl-commit.ps1 (string-only regressions) ---
// No real git, fetch or push: we assert the helper source so a regression to a
// whole-branch rebase, or a lost cherry-pick/abort path, fails deterministically.
try {
  const helper = fs.readFileSync(path.resolve("scripts/pl-commit.ps1"), "utf8");
  const nonFf = helper.slice(helper.lastIndexOf("PL-127/PL-132:"));
  const hasNonFf = nonFf.length > 0;
  const fetchCall = "@('fetch', 'origin', 'dev')";
  const pickCall = "@('cherry-pick', $local)";
  const abortCall = "@('cherry-pick', '--abort')";
  const cleanCall = "@('reset', '--hard', 'HEAD')";

  check(
    "PL-127: non-FF путь делает fetch origin dev перед повторным push",
    hasNonFf &&
      nonFf.includes(fetchCall) &&
      nonFf.includes("fetch origin dev") &&
      nonFf.indexOf(fetchCall) < nonFf.indexOf(pickCall),
    `fetch@${nonFf.indexOf(fetchCall)}, pick@${nonFf.indexOf(pickCall)}`
  );
  check(
    "PL-132: non-FF путь НЕ переигрывает ветку rebase --autostash",
    hasNonFf &&
      !nonFf.includes("rebase --autostash") &&
      !nonFf.includes("@('rebase',") &&
      !nonFf.includes("@('rebase', '--quit')"),
    nonFf.slice(0, 500)
  );
  check(
    "PL-132: запоминается HEAD и накатывается ОДИН коммит cherry-pick поверх origin/dev",
    hasNonFf &&
      nonFf.includes("git rev-parse HEAD") &&
      nonFf.includes("@('reset', '--hard', 'origin/dev')") &&
      nonFf.includes(pickCall) &&
      nonFf.indexOf("@('reset', '--hard', 'origin/dev')") < nonFf.indexOf(pickCall) &&
      nonFf.indexOf(pickCall) < nonFf.indexOf("@('push', 'origin', 'HEAD:dev')"),
    `reset@${nonFf.indexOf("@('reset', '--hard', 'origin/dev')")}, pick@${nonFf.indexOf(pickCall)}`
  );
  check(
    "PL-132: конфликт cherry-pick --abort оставляет дерево чистым и exit 2",
    hasNonFf &&
      nonFf.includes("cherry-pick --abort") &&
      nonFf.includes(abortCall) &&
      nonFf.includes(cleanCall) &&
      nonFf.indexOf(abortCall) < nonFf.indexOf(cleanCall) &&
      nonFf.indexOf(cleanCall) < nonFf.indexOf("exit 2"),
    `abort@${nonFf.indexOf(abortCall)}, clean@${nonFf.indexOf(cleanCall)}`
  );
  check(
    "PL-132: при конфликте не остаётся отсоединённого HEAD / UU-индекса",
    hasNonFf &&
      nonFf.includes("CHERRY_PICK_HEAD") &&
      nonFf.includes("Test-Path -LiteralPath $cpHead") &&
      nonFf.includes("UU index") &&
      nonFf.includes("tree clean, no push")
  );
  check(
    "PL-127/PL-132: origin — имя remote, а не hard-coded путь (GitHub или mirror)",
    hasNonFf &&
      nonFf.includes("origin/dev") &&
      !/https?:\/\//.test(nonFf) &&
      !/file:\/\//.test(nonFf) &&
      !/[A-Za-z]:\\/.test(nonFf)
  );
  // P1-B: repair must stash foreign changes BEFORE reset --hard and restore
  // them on every exit path of the repair branch.
  const saveCall = helper.indexOf("Save-ForeignChanges $foreignNow");
  const resetHard = helper.indexOf("@('reset', '--hard', 'origin/dev')");
  const restoreAfterPick = helper.indexOf("Restore-ForeignChanges", helper.indexOf(pickCall));
  check(
    "P1-B: чужой diff сохраняется ДО reset --hard и восстанавливается после cherry-pick",
    saveCall > 0 &&
      resetHard > saveCall &&
      restoreAfterPick > resetHard &&
      helper.includes("git stash push") &&
      helper.includes("git stash apply") &&
      helper.includes("repair aborted to protect them"),
    `save@${saveCall}, reset@${resetHard}, restore@${restoreAfterPick}`
  );
  check(
    "P1-B: Restore-ForeignChanges вызывается на всех выходах repair-ветки",
    (helper.match(/Restore-ForeignChanges/g) || []).length >= 6,
    String((helper.match(/Restore-ForeignChanges/g) || []).length)
  );
  check(
    "PL-41/PL-58: pathspec-коммит только своих файлов и проверка маркера сохранены",
    helper.includes("@('commit', '-m', $Message, '--')") &&
      helper.includes("Test-Path -LiteralPath $markerPath") &&
      helper.includes("git diff --name-only") &&
      helper.includes("PL-41") &&
      helper.includes("PL-58") &&
      helper.includes("WARN PL-58")
  );
} catch (err) {
  console.log("[diag] PL-127/PL-132 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-127/PL-132: секция не выбросила исключение", false, "section threw");
}

// --- PL-131/PL-135: self-exec real-path guard + build-before-commit (source-only) ---
// No real gate, git or push: we assert the two helper sources so a regression
// to symlink-blind self-exec or to commit-without-build fails deterministically.
try {
  const gateSrc = fs.readFileSync(path.resolve("src/core/gate-integrity.ts"), "utf8");
  const gateTail = gateSrc.slice(-1200);
  check(
    "PL-131: self-exec-ветка нормализует реальные пути через fs.realpathSync",
    gateTail.includes("fs.realpathSync(p)") &&
      gateTail.includes("realPathWithFallback(process.argv[1])") &&
      gateTail.includes("realPathWithFallback(fileURLToPath(import.meta.url))"),
    `tail@${gateSrc.length - 1200}`
  );
  check(
    "PL-131: safe-fallback на path.resolve и выставление exitCode сохранены",
    gateTail.includes("path.resolve(p)") && /process\.exitCode\s*=\s*await main\(\)/.test(gateTail)
  );
  check(
    "PL-131: CLI-контракт не сломан — неверные аргументы дают return 2",
    gateSrc.includes("process.exitCode = await main()") &&
      gateSrc.includes("return 2;") &&
      gateSrc.includes("поддерживаются verify, worktree-snapshot, worktree-verify")
  );

  const helper = fs.readFileSync(path.resolve("scripts/pl-commit.ps1"), "utf8");
  const buildPos = helper.indexOf("& npm run build 2>&1");
  const commitPos = helper.indexOf("@('commit', '-m', $Message, '--')");
  const pushPos = helper.indexOf("@('push', 'origin', 'HEAD:dev')");
  const failPos = helper.indexOf("FAIL build (npm run build exit");
  check(
    "PL-135: npm run build вызывается до commit и push",
    buildPos >= 0 && commitPos > buildPos && pushPos > buildPos,
    `build@${buildPos}, commit@${commitPos}, push@${pushPos}`
  );
  check(
    "PL-135: провал сборки пишет лог и выходит с кодом 2 до commit/push",
    failPos > buildPos && failPos < commitPos && /exit 2/.test(helper.slice(failPos, failPos + 160)),
    `fail@${failPos}`
  );
  check(
    "PL-135: сохранены cherry-pick, проверка маркера и pathspec-коммит",
    helper.includes("@('cherry-pick', $local)") &&
      helper.includes("Test-Path -LiteralPath $markerPath") &&
      helper.includes("@('commit', '-m', $Message, '--')") &&
      helper.includes("PL-127/PL-132:")
  );
} catch (err) {
  console.log("[diag] PL-131/PL-135 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-131/PL-135: секция не выбросила исключение", false, "section threw");
}

// --- PL-142: verify build+lint before burning the gate marker ---
// A stale/forged marker must not push broken code. String-only regressions on
// scripts/pl-commit.ps1 pin the ordering: read marker -> verify all commands ->
// remove marker -> commit/push, with a fail-closed exit 2 that keeps the marker.
try {
  const helper = fs.readFileSync(path.resolve("scripts/pl-commit.ps1"), "utf8");
  const markerTest = helper.indexOf("Test-Path -LiteralPath $markerPath");
  const markerRead = helper.indexOf("Get-Content -LiteralPath $markerPath -Raw");
  const markerRemove = helper.indexOf("Remove-Item -LiteralPath $markerPath -Force");
  const verifyLoop = helper.indexOf("foreach ($cmd in $verifyList)");
  const buildAnchor = helper.indexOf("& npm run build 2>&1");
  const lintAnchor = helper.indexOf("'& npm run lint 2>&1'");
  const commitPos = helper.indexOf("@('commit', '-m', $Message, '--')");
  const pushPos = helper.indexOf("@('push', 'origin', 'HEAD:dev')");
  const failGate = helper.indexOf("FAIL build (npm run build exit");

  check(
    "PL-142: маркер читается до верификации и НЕ удаляется сразу",
    markerTest >= 0 && markerRead > markerTest && markerRemove > markerRead,
    `test@${markerTest}, read@${markerRead}, remove@${markerRemove}`
  );
  check(
    "PL-142: build и lint присутствуют в явном списке проверок по умолчанию",
    buildAnchor >= 0 && lintAnchor >= 0 && lintAnchor > buildAnchor,
    `build@${buildAnchor}, lint@${lintAnchor}`
  );
  check(
    "PL-142: верификация (build+lint) выполняется до commit и push",
    verifyLoop >= 0 && commitPos > verifyLoop && pushPos > verifyLoop,
    `verify@${verifyLoop}, commit@${commitPos}, push@${pushPos}`
  );
  check(
    "PL-142: маркер удаляется только после успешной верификации и до commit",
    markerRemove > verifyLoop && markerRemove < commitPos,
    `verify@${verifyLoop}, remove@${markerRemove}, commit@${commitPos}`
  );
  check(
    "PL-142: провал гейта — exit 2, маркер остаётся, commit/push не выполняется",
    failGate > verifyLoop &&
      failGate < commitPos &&
      /exit 2/.test(helper.slice(failGate, failGate + 160)) &&
      helper.includes("gate marker kept (verification failed)"),
    `fail@${failGate}`
  );
  check(
    "PL-142: параметр -VerifyCommands задаёт явный список проверок",
    helper.includes("[string[]]$VerifyCommands") &&
      helper.includes("foreach ($entry in @($VerifyCommands))") &&
      helper.includes("@($entry) -split ';'"),
    "VerifyCommands param"
  );
  check(
    "PL-142: сохранены PL-41/PL-58/PL-127/PL-132 маркеры без регрессий",
    helper.includes("@('commit', '-m', $Message, '--')") &&
      helper.includes("@('cherry-pick', $local)") &&
      helper.includes("WARN PL-58") &&
      helper.includes("PL-127/PL-132:")
  );
} catch (err) {
  console.log("[diag] PL-142 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-142: секция не выбросила исключение", false, "section threw");
}

// --- PL-112: prompt destructive-command guard ---
try {
  const { inspectPromptSafety } = await import("../../dist/core/guard.js");
  check(
    "PL-112: inspectPromptSafety пропускает обычный промпт с абсолютным workdir",
    inspectPromptSafety("WORKDIR: C:\\repo\\project. Nicely ask the agent to edit files.").safe === true
  );
  check(
    "PL-112: Remove-Item -Recurse в промпте отклоняется",
    inspectPromptSafety("Remove-Item -Recurse -Force C:\\repo").safe === false
  );
  check(
    "PL-112: rm -rf в промпте отклоняется",
    inspectPromptSafety("rm -rf /repo").safe === false
  );
  check(
    "PL-112: del /s в промпте отклоняется",
    inspectPromptSafety("del /s /q C:\\repo\\*.md").safe === false
  );
  check(
    "PL-112: абсолютная цель удаления отклоняется",
    inspectPromptSafety("Remove-Item C:\\Windows\\System32").safe === false
  );
  check(
    "PL-112: обход .. в цели удаления отклоняется",
    inspectPromptSafety("rm -rf ..\\..\\repo").safe === false
  );
  check(
    "PL-112: упоминание в прозе не считается командой",
    inspectPromptSafety("В отчёте описано, как Remove-Item повредил файлы в прошлый раз.").safe === true
  );

  // Regression for the warn-only path: a suspicious prompt must still create
  // the task file and emit a warning instead of throwing.
  const warnTaskName = "pl112-warn-probe";
  const warnPrompt = "rm -rf C:\\repo\\cache";
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(" "));
  try {
    const promptPath = await writePromptFile(warnTaskName, warnPrompt);
    check(
      "PL-112: writePromptFile creates the task file for a suspicious prompt",
      fs.existsSync(promptPath) &&
        fs.readFileSync(promptPath, "utf8").replace(/^\uFEFF/, "") === warnPrompt
    );
    check(
      "PL-112: writePromptFile warns with the task name and reason",
      warnings.some(
        (line) =>
          line.includes(warnTaskName) &&
          line.includes("destructive recursive delete") &&
          line.includes("task created")
      ),
      warnings.join(" | ")
    );
  } finally {
    console.warn = originalWarn;
  }
} catch (err) {
  console.log("[diag] PL-112 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-112: секция не выбросила исключение", false, "section threw");
}

// --- D-1.1/D-1.2/D-1.3/D-2.1/D-3.1: runner-интерфейс и детерминированный вердикт ---
// Здесь проверяется только чистое построение команды и флаг доступности:
// никаких docker/ssh-процессов, сети и реальных бинарников не вызывается.
try {
  const { resolveRunner, binaryAvailable, createLocalRunner, RunnerUnavailableError } = await import(
    "../../dist/core/runner.js"
  );
  const { createDockerRunner, buildDockerSandboxArgs, normalizeDockerSandbox } = await import(
    "../../dist/core/runner-docker.js"
  );
  const { createSSHRunner, buildRemoteCommand, quoteRemoteArg } = await import(
    "../../dist/core/runner-ssh.js"
  );

  const dependencyDir = path.join(tempRoot, "fakebin");
  const deps = {
    env: { PATH: dependencyDir },
    exists: (file) => file.includes("fakebin"),
    dockerBinary: "docker",
    sshBinary: "ssh",
  };
  const launch = {
    command: "opencode",
    args: ["run", 'task "x"'],
    workdir: "/work dir",
    env: { Z_VAR: "2", A_VAR: "1" },
  };

  // D-1.1: минимальный интерфейс — имя, доступность, buildCommand, execute.
  const local = createLocalRunner();
  check(
    "D-1.1: Runner открывает имя, доступность, построение и выполнение",
    local.name === "local" &&
      local.available() === true &&
      typeof local.buildCommand === "function" &&
      typeof local.execute === "function",
  );
  const localCmd = local.buildCommand(launch);
  check(
    "D-1.1: local.buildCommand — копия описания запуска без выполнения",
    localCmd.command === "opencode" &&
      localCmd.args.join("|") === 'run|task "x"' &&
      localCmd.args !== launch.args,
    JSON.stringify(localCmd),
  );

  // D-2.1: по умолчанию local; docker/ssh даже не проверяются.
  const probingExists = () => {
    throw new Error("local runner must not probe docker/ssh binaries");
  };
  const defaultResolved = resolveRunner({ deps: { ...deps, exists: probingExists } });
  const defaultVerdict = defaultResolved.verdict(launch);
  check(
    "D-2.1: resolveRunner() по умолчанию возвращает local",
    defaultResolved.runner.name === "local" &&
      defaultVerdict.requested === "local" &&
      defaultVerdict.runner === "local" &&
      defaultVerdict.fallback === false &&
      defaultVerdict.reason === "",
    JSON.stringify(defaultVerdict),
  );

  // D-1.2: docker CLI — детерминированный argv, без выполнения при сборке.
  const docker = createDockerRunner({ image: "alpine:3.20", deps });
  const dockerCmd = docker.buildCommand(launch);
  const expectedDockerArgs = [
    "run",
    "--rm",
    "--workdir",
    "/work dir",
    "--env",
    "A_VAR=1",
    "--env",
    "Z_VAR=2",
    "alpine:3.20",
    "opencode",
    "run",
    'task "x"',
  ];
  check(
    "D-1.2: docker-команда собирается из docker CLI без выполнения",
    dockerCmd.command === "docker" &&
      JSON.stringify(dockerCmd.args) === JSON.stringify(expectedDockerArgs),
    JSON.stringify(dockerCmd),
  );
  check(
    "D-1.2: docker.available — чистый флаг из бинарника",
    docker.available() === true && docker.name === "docker",
  );

  // SE-1.1: детерминированные флаги песочницы docker (физический smoke
  // невозможен без daemon — проверяется сборка argv и валидация опций).
  const sandboxArgs = buildDockerSandboxArgs({});
  check(
    "SE-1.1: buildDockerSandboxArgs даёт жёсткий профиль по умолчанию",
    JSON.stringify(sandboxArgs) ===
      JSON.stringify([
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=256",
        "--memory=512m",
        "--cpus=1",
      ]),
    JSON.stringify(sandboxArgs),
  );
  const sandboxed = createDockerRunner({ image: "alpine:3.20", deps, sandbox: {} });
  const sandboxedCmd = sandboxed.buildCommand(launch);
  check(
    "SE-1.1: docker runner вставляет флаги песочницы после run --rm",
    sandboxedCmd.args[0] === "run" &&
      sandboxedCmd.args[1] === "--rm" &&
      sandboxedCmd.args[2] === "--network=none" &&
      sandboxedCmd.args.includes("--read-only") &&
      sandboxedCmd.args.indexOf("--workdir") > sandboxedCmd.args.indexOf("--cpus=1"),
    JSON.stringify(sandboxedCmd.args),
  );
  check(
    "SE-1.1: normalizeDockerSandbox принимает whitelisted опции",
    JSON.stringify(normalizeDockerSandbox({ pidsLimit: 64, memory: "256M", cpus: 0.5 })) ===
      JSON.stringify({ pidsLimit: 64, memory: "256m", cpus: 0.5 }),
  );
  let badPids = false;
  try {
    normalizeDockerSandbox({ pidsLimit: 0 });
  } catch {
    badPids = true;
  }
  let badNetwork = false;
  try {
    normalizeDockerSandbox({ network: "host" });
  } catch {
    badNetwork = true;
  }
  check("SE-1.1: normalizeDockerSandbox отклоняет невалидные pids/network", badPids && badNetwork);

  // D-1.3: ssh CLI — BatchMode, user@host и экранирование удалённой команды.
  const ssh = createSSHRunner({ host: "build.example", user: "ci", deps });
  const sshCmd = ssh.buildCommand(launch);
  const expectedRemote =
    "cd '/work dir' && A_VAR='1' Z_VAR='2' 'opencode' 'run' 'task \"x\"'";
  check(
    "D-1.3: ssh-команда содержит BatchMode, user@host и quoted remote",
    sshCmd.command === "ssh" &&
      JSON.stringify(sshCmd.args.slice(0, 3)) ===
        JSON.stringify(["-o", "BatchMode=yes", "ci@build.example"]) &&
      sshCmd.args[3] === expectedRemote &&
      buildRemoteCommand(launch) === expectedRemote,
    JSON.stringify(sshCmd),
  );
  check(
    "D-1.3: ssh экранирует одинарные кавычки детерминированно",
    quoteRemoteArg("it's") === "'it'\\''s'",
    quoteRemoteArg("it's"),
  );
  check("D-1.3: ssh.available — чистый флаг из бинарника", ssh.available() === true);

  // QW-12: ведущий '-' в host/user превращается в опцию ssh (argument injection).
  const sshInjected = createSSHRunner({
    host: "-oProxyCommand=id",
    deps,
  });
  check(
    "QW-12: ssh не доступен с хостом, начинающимся с '-'",
    sshInjected.available() === false,
  );
  let sshInjectedError = null;
  try {
    sshInjected.buildCommand(launch);
  } catch (error) {
    sshInjectedError = error;
  }
  check(
    "QW-12: ssh.buildCommand отвергает опцию вместо хоста",
    sshInjectedError instanceof Error && /^-|host\/user/.test(sshInjectedError.message),
    sshInjectedError?.message,
  );
  const sshInjectedUser = createSSHRunner({ host: "build.example", user: "-F/etc/ssh_config", deps });
  let sshUserError = null;
  try {
    sshInjectedUser.buildCommand(launch);
  } catch (error) {
    sshUserError = error;
  }
  check(
    "QW-12: ssh.buildCommand отвергает пользователя, начинающегося с '-'",
    sshUserError instanceof Error,
    sshUserError?.message,
  );

  // QW-12: docker envFile уводит секреты из argv; volumes пробрасывают репозиторий.
  const secureLaunch = {
    command: "opencode",
    args: [],
    workdir: "/work",
    envFile: "/run/secrets/task.env",
    volumes: ["/repo:/repo:ro"],
  };
  const secureDockerArgs = docker.buildCommand(secureLaunch).args;
  check(
    "QW-12: docker использует --env-file и -v вместо --env K=V",
    JSON.stringify(secureDockerArgs) ===
      JSON.stringify([
        "run",
        "--rm",
        "--workdir",
        "/work",
        "-v",
        "/repo:/repo:ro",
        "--env-file",
        "/run/secrets/task.env",
        "alpine:3.20",
        "opencode",
      ]),
    JSON.stringify(secureDockerArgs),
  );
  check(
    "QW-12: в argv docker нет секретов из env",
    !secureDockerArgs.includes("A_VAR=1") && !secureDockerArgs.includes("--env"),
    JSON.stringify(secureDockerArgs),
  );
  let envConflictError = null;
  try {
    docker.buildCommand({ ...secureLaunch, env: { TOKEN: "s3cr3t" } });
  } catch (error) {
    envConflictError = error;
  }
  check(
    "QW-12: env и envFile несовместимы",
    envConflictError instanceof Error,
    envConflictError?.message,
  );

  // D-3.1: та же спека и та же спецификация запуска → байт-в-байт вердикт.
  const spec = { kind: "docker", image: "alpine:3.20", deps };
  const verdictA = resolveRunner(spec).verdict(launch);
  const verdictB = resolveRunner({ ...spec, deps: { ...deps } }).verdict({
    ...launch,
    env: { A_VAR: "1", Z_VAR: "2" },
  });
  check(
    "D-3.1: одинаковая спека даёт байт-в-байт одинаковый вердикт",
    JSON.stringify(verdictA) === JSON.stringify(verdictB) &&
      verdictA.runner === "docker" &&
      verdictA.fallback === false,
    `${JSON.stringify(verdictA)} != ${JSON.stringify(verdictB)}`,
  );
  const runnerSource = ["runner.ts", "runner-docker.ts", "runner-ssh.ts"]
    .map((name) => fs.readFileSync(path.join("src", "core", name), "utf8"))
    .join("\n");
  check(
    "D-3.1: runner-исходники не читают часы и не используют random",
    !/Date\.now|new Date\(|Math\.random|performance\.now/.test(runnerSource),
  );

  // ST-118.1/D-2.1: fail-closed при отсутствии бинарника; fail-open остаётся
  // только для неявного local и явного opt-out.
  for (const [config, reason] of [
    [{ kind: "docker", image: "alpine:3.20", deps: { ...deps, exists: () => false } }, "docker binary not available"],
    [{ kind: "ssh", host: "build.example", deps: { ...deps, exists: () => false } }, "ssh binary not available"],
  ]) {
    let error;
    try {
      resolveRunner(config);
    } catch (err) {
      error = err;
    }
    check(
      `ST-118.2: ${config.kind} без бинарника → RunnerUnavailableError`,
      error instanceof RunnerUnavailableError &&
        error.code === "RUNNER_UNAVAILABLE" &&
        error.requested === config.kind &&
        error.reason === reason,
      error instanceof Error ? error.message : String(error),
    );
  }
  const optedOut = resolveRunner({
    kind: "ssh",
    host: "build.example",
    optOut: true,
    deps: { ...deps, exists: probingExists },
  });
  check(
    "D-2.1: opt-out → local без проверки бинарника",
    optedOut.runner.name === "local" &&
      optedOut.fallback === true &&
      /opt-out/.test(optedOut.reason),
    JSON.stringify({ name: optedOut.runner.name, reason: optedOut.reason }),
  );
  check(
    "D-2.1: binaryAvailable(absence) даёт false, найденный бинарник — true",
    binaryAvailable("missing-tool", { env: { PATH: dependencyDir }, exists: () => false }) ===
      false && binaryAvailable("docker", deps) === true,
  );
  const dockerResolved = resolveRunner(spec);
  check(
    "D-1.2: resolveRunner выбирает docker при наличии бинарника",
    dockerResolved.runner.name === "docker" &&
      dockerResolved.fallback === false &&
      dockerResolved.verdict(launch).command === "docker",
    JSON.stringify(dockerResolved.verdict(launch)),
  );
} catch (err) {
  console.log("[diag] Runner section THREW:", err instanceof Error ? err.stack : String(err));
  check("D-1/D-2/D-3: runner-секция не выбросила исключение", false, "section threw");
}

// --- M-1..M-4: детерминированная мульти-агентная оркестрация ---
try {
  const {
    buildContextArtifact,
    assignRole,
    delegateToRole,
    calculateRoleCost,
    ROLE_COST_WEIGHTS,
    postmortem,
    retryWithPostmortem,
    fallbackModel,
    redactSecrets,
  } = await import("../../dist/core/agents.js");
  const executionExports = await import("../../dist/core/execution.js");

  const orchestrationSteps = [
    { stepName: "collect", output: ["alpha", "beta"] },
    { stepName: "verify", output: "beta", error: "incorrect result" },
    { stepName: "fix", result: ["gamma"] },
  ];
  const ctx = buildContextArtifact(orchestrationSteps);
  check(
    "M-1.1: сквозной контекст собран из результатов шагов по порядку",
    JSON.stringify(ctx) === JSON.stringify(["alpha", "beta", "incorrect result", "gamma"]),
    JSON.stringify(ctx),
  );
  check(
    "M-1.1: дубликаты результатов отбрасываются",
    ctx.filter((item) => item === "beta").length === 1,
    JSON.stringify(ctx),
  );
  check(
    "M-1.1: лимит ограничивает число артефактов",
    JSON.stringify(buildContextArtifact(orchestrationSteps, 2)) === JSON.stringify(["alpha", "beta"])
  );
  check(
    "M-1.1: пустой вход и нулевой лимит дают пустой список",
    JSON.stringify(buildContextArtifact([])) === "[]" &&
      JSON.stringify(buildContextArtifact(orchestrationSteps, 0)) === "[]"
  );
  check(
    "M-1.1: контекст детерминирован при повторном вызове",
    JSON.stringify(buildContextArtifact(orchestrationSteps)) ===
      JSON.stringify(buildContextArtifact(orchestrationSteps))
  );
  const secretArtifacts = buildContextArtifact([
    { output: "Authorization: Bearer sk-abcdefgh12345678" },
    { output: "API_KEY=sk-abcdefgh12345678" },
    { error: "token: supersecretvalue123" },
  ]);
  check(
    "M-1.1: секреты вырезаются до попадания в контекст",
    secretArtifacts.every((item) => !/sk-abcdefgh|supersecretvalue/.test(item)) &&
      secretArtifacts.some((item) => item.includes("[REDACTED]")),
    JSON.stringify(secretArtifacts)
  );
  check(
    "M-1.1: redactSecrets не зависит от окружения",
    redactSecrets("password: hunter2") === "password: [REDACTED]" &&
      redactSecrets("plain text") === "plain text"
  );

  check("M-2.1: первый шаг без предыдущей роли — worker", assignRole({ stepName: "a" }) === "worker");
  check(
    "M-2.1: после worker назначается reviewer",
    assignRole({ stepName: "b" }, "worker") === "reviewer"
  );
  check(
    "M-2.1: после reviewer снова worker (чередование)",
    assignRole({ stepName: "c" }, "reviewer") === "worker"
  );
  check(
    "M-2.1: reviewer без предыдущего worker запрещён",
    assignRole({ stepName: "b", role: "reviewer" }, null) === "worker"
  );
  check(
    "M-2.1: явный reviewer после worker разрешён",
    assignRole({ stepName: "b", role: "reviewer" }, "worker") === "reviewer"
  );
  check(
    "M-2.1: роли детерминированы",
    assignRole({ role: "reviewer" }, "worker") === assignRole({ role: "reviewer" }, "worker")
  );
  check(
    "QW-6/AF-1.4: planner только в начале декомпозиции, не посреди исполнения",
    assignRole({ role: "planner" }, null) === "planner" &&
      assignRole({ role: "planner" }, "worker") === "reviewer" &&
      assignRole({ stepName: "next", role: "planner" }, "planner") === "worker",
  );
  const delegation = delegateToRole({ stepName: "plan", role: "planner" }, null);
  check(
    "QW-6/AF-1.4: delegateToRole возвращает роль и стоимость",
    delegation.role === "planner" &&
      delegation.missionStep === "plan" &&
      delegation.costUnits === ROLE_COST_WEIGHTS.planner &&
      calculateRoleCost([{ role: "planner" }, { role: "worker" }, { role: "reviewer" }]) === 4.5,
  );

  const timeoutPm = postmortem({ error: "ETIMEDOUT: step exceeded timeout", exitCode: 1 });
  check(
    "M-3.1: postmortem извлекает причину и предлагает исправление",
    timeoutPm.kind === "timeout" && /ETIMEDOUT/.test(timeoutPm.cause) &&
      timeoutPm.correction.length > 0 && timeoutPm.correctable === true,
    JSON.stringify(timeoutPm)
  );
  const secretPm = postmortem("API_KEY=sk-abcdefgh12345678 leaked");
  check(
    "M-3.1: ошибка с секретом не корректируема, секрет вырезан",
    secretPm.correctable === false && !/sk-abcdefgh/.test(secretPm.cause),
    JSON.stringify(secretPm)
  );
  const successPm = postmortem({ status: "passed", output: "ok" });
  check(
    "M-3.1: успешный шаг не даёт причины и повтора",
    successPm.cause === "" && successPm.correctable === false,
    JSON.stringify(successPm)
  );
  const originalSpec = { stepName: "verify", prompt: "fix it", attempt: 1 };
  const retryDecision = retryWithPostmortem({ error: "timeout" }, originalSpec);
  check(
    "M-3.1: retry инкрементит attempt и проставляет лимит",
    retryDecision.retry === true && retryDecision.spec.attempt === 2 &&
      retryDecision.spec.maxAttempts === 3 && retryDecision.spec.prompt === "fix it",
    JSON.stringify(retryDecision)
  );
  check(
    "M-3.1: исходный spec не мутирует",
    originalSpec.attempt === 1 && !("maxAttempts" in originalSpec),
    JSON.stringify(originalSpec)
  );
  const blockedRetry = retryWithPostmortem({ error: "API_KEY=sk-abcdefgh12345678" }, originalSpec);
  check(
    "M-3.1: повтор только на корректируемую ошибку",
    blockedRetry.retry === false && blockedRetry.spec.attempt === 1 &&
      blockedRetry.postmortem.kind === "secret",
    JSON.stringify(blockedRetry)
  );
  const exhausted = retryWithPostmortem({ error: "timeout" }, { ...originalSpec, attempt: 3 });
  check(
    "M-3.1: лимит попыток останавливает повтор",
    exhausted.retry === false && exhausted.spec.attempt === 3 && exhausted.spec.maxAttempts === 3,
    JSON.stringify(exhausted)
  );
  check(
    "M-3.1: retry детерминирован",
    JSON.stringify(retryWithPostmortem({ error: "timeout" }, originalSpec)) ===
      JSON.stringify(retryWithPostmortem({ error: "timeout" }, originalSpec))
  );

  check(
    "M-4.1: высокая уверенность оставляет primary",
    fallbackModel("primary/model", ["backup/model"], 0.9) === "primary/model"
  );
  check(
    "M-4.1: низкая уверенность выбирает запасную модель",
    fallbackModel("primary/model", ["primary/model", "backup/model"], 0.2) === "backup/model"
  );
  check(
    "M-4.1: нет доступных моделей — fail-open на primary",
    fallbackModel("primary/model", [], 0.1) === "primary/model" &&
      fallbackModel("primary/model", null, 0) === "primary/model"
  );
  check(
    "M-4.1: только primary в списке — fail-open",
    fallbackModel("primary/model", ["primary/model"], 0.1) === "primary/model"
  );
  check(
    "M-4.1: невалидный confidence не вызывает фолбэк",
    fallbackModel("primary/model", ["backup/model"], Number.NaN) === "primary/model"
  );
  check(
    "M-4.1: порог настраивается и выбор детерминирован",
    fallbackModel("a", ["b"], 0.5, { threshold: 0.8 }) === "b" &&
      JSON.stringify(fallbackModel("a", ["b", "c"], 0.1)) ===
        JSON.stringify(fallbackModel("a", ["b", "c"], 0.1))
  );
  check(
    "M-1..M-4: execution.ts реэкспортирует оркестрационные функции",
    typeof executionExports.buildContextArtifact === "function" &&
      typeof executionExports.assignRole === "function" &&
      typeof executionExports.postmortem === "function" &&
      typeof executionExports.retryWithPostmortem === "function" &&
      typeof executionExports.fallbackModel === "function"
  );
} catch (err) {
  console.log("[diag] M-1..M-4 section THREW:", err instanceof Error ? err.stack : String(err));
  check("M-1..M-4: секция не выбросила исключение", false, "section threw");
}

// --- ST-42: формализованный post-mortem и self-correcting retry ---
try {
  const {
    CORRECTION_CONTEXT_FORMAT,
    POST_MORTEM_FORMAT,
    compileCorrectionContext,
    formalizePostmortem,
    parseFormalPostmortem,
    planSelfCorrectingRetry,
    postmortemKey,
  } = await import("../../dist/core/agents.js");
  const executionExports = await import("../../dist/core/execution.js");
  const gateIntegrity = await import("../../dist/core/gate-integrity.js");

  const failedRun = {
    runId: "run-st42-1",
    taskName: "ST-42 тест",
    stepName: "verify",
    stepId: "step-st42-1",
    attempt: 1,
    result: { error: "ETIMEDOUT: step exceeded timeout", exitCode: 1 },
    artifact: {
      sha256: "abc123",
      gate: { objective: true, passed: false, attempts: 1, stepId: "verify" },
    },
  };
  const pm = formalizePostmortem(failedRun);
  check(
    "ST-42.1: постмортем формализован (причина, артефакт, правка)",
    pm.kind === "post-mortem" &&
      pm.format === POST_MORTEM_FORMAT &&
      pm.cause.includes("ETIMEDOUT") &&
      pm.proposedFix.length > 0 &&
      pm.artifact.runId === "run-st42-1" &&
      pm.artifact.gate?.passed === false &&
      pm.sizeBytes > 0,
    JSON.stringify(pm)
  );
  const secretPm = formalizePostmortem({
    ...failedRun,
    result: { error: "ETIMEDOUT: API_KEY=sk-abcdefgh12345678" },
  });
  check(
    "ST-42.1: секрет вырезан из причины до попадания в формат",
    !JSON.stringify(secretPm).includes("sk-abcdefgh12345678") &&
      secretPm.cause.includes("[REDACTED]") &&
      secretPm.correctable === false,
    secretPm.cause
  );
  check(
    "ST-42.1: постмортем детерминирован и проходит канонический roundtrip",
    JSON.stringify(formalizePostmortem(failedRun)) === JSON.stringify(pm) &&
      JSON.stringify(parseFormalPostmortem(JSON.stringify(pm))) === JSON.stringify(pm),
    JSON.stringify(parseFormalPostmortem(JSON.stringify(pm)))
  );
  check(
    "ST-42.1: повреждённый формат отклоняется fail-closed",
    parseFormalPostmortem("{broken") === null &&
      parseFormalPostmortem({ ...pm, sizeBytes: pm.sizeBytes + 1 }) === null &&
      parseFormalPostmortem({ ...pm, cause: "API_KEY=sk-abcdefgh12345678" }) === null
  );

  const correction = compileCorrectionContext(pm);
  check(
    "ST-42.2: блок коррекции — данные JSON с причиной и правкой",
    correction !== null &&
      correction.format === CORRECTION_CONTEXT_FORMAT &&
      JSON.parse(correction.prompt).postmortem.proposedFix === pm.proposedFix &&
      correction.estimatedTokens > 0,
    JSON.stringify(correction)
  );
  check(
    "ST-42.2: ключ постмортема стабилен и не совпадает с intent-ключом",
    postmortemKey(pm) === "run-st42-1:verify:postmortem:1" &&
      postmortemKey(pm) !== gateIntegrity.effectIntentKey("run-st42-1", "verify", 1)
  );
  check(
    "ST-42.2:малый бюджет коррекции даёт fail-open",
    compileCorrectionContext(pm, { maxChars: 64 }) === null
  );

  const baseRetry = { attempt: 1, maxAttempts: 3 };
  const allowed = planSelfCorrectingRetry(pm, baseRetry);
  check(
    "ST-42.2: повтор разрешён и несёт исправленный контекст",
    allowed.retry === true &&
      allowed.attempt === 2 &&
      allowed.correctionContext !== null &&
      allowed.blockReason === null,
    JSON.stringify(allowed)
  );
  check(
    "ST-42.2: исходный постмортем не мутируется",
    pm.attempt === 1 && pm.cause.includes("ETIMEDOUT")
  );
  const budgetBlocked = planSelfCorrectingRetry(pm, {
    ...baseRetry,
    budgetAllowed: false,
    budgetReason: "explore-token-budget-exhausted",
  });
  check(
    "ST-42.3: бюджетный гейт блокирует повтор без контекста",
    budgetBlocked.retry === false &&
      budgetBlocked.blockReason === "budget" &&
      budgetBlocked.correctionContext === null &&
      budgetBlocked.reason.includes("explore-token-budget-exhausted"),
    JSON.stringify(budgetBlocked)
  );
  const irreversibleBlocked = planSelfCorrectingRetry(pm, {
    ...baseRetry,
    irreversibleApplied: ["irr-effect-1"],
  });
  check(
    "ST-42.3: применённый irreversible-эффект блокирует повтор",
    irreversibleBlocked.retry === false &&
      irreversibleBlocked.blockReason === "irreversible" &&
      irreversibleBlocked.reason.includes("irr-effect-1"),
    JSON.stringify(irreversibleBlocked)
  );
  check(
    "ST-42.2: лимит попыток и некорректируемая ошибка блокируют повтор",
    planSelfCorrectingRetry(pm, { attempt: 3, maxAttempts: 3 }).blockReason === "attempt-limit" &&
      planSelfCorrectingRetry(
        formalizePostmortem({
          ...failedRun,
          result: { error: "API_KEY=sk-abcdefgh12345678" },
        }),
        baseRetry,
      ).blockReason === "not-correctable" &&
      planSelfCorrectingRetry(pm, { ...baseRetry, enabled: false }).blockReason === "disabled"
  );

  const makeSt42Plan = async (tag) => {
    const context = createAdHocRunContext(`ST-42 ${tag} миссия`, {
      taskName: `st42-${tag}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      taskType: "mission",
      riskClass: "R0",
    });
    return buildExecutionPlan(context);
  };

  // ST-42.3: бюджет перепроверяется перед повтором — повтора нет.
  {
    const calls = [];
    let gateChecks = 0;
    const result = await executeExecutionPlan(await makeSt42Plan("budget"), {
      executors: [
        {
          id: "st42-budget",
          supports: () => true,
          execute: async () => {
            calls.push(1);
            return { error: "ETIMEDOUT: step exceeded timeout" };
          },
        },
      ],
      agentPolicies: { retry: { enabled: true, maxAttempts: 3 } },
      retryBudgetGate: () => {
        gateChecks += 1;
        return { allowed: false, reason: "budget-exhausted" };
      },
    });
    check(
      "ST-42.3: повтор не обходит budget gate в execution loop",
      result.status === "failed" &&
        calls.length === 1 &&
        gateChecks >= 1 &&
        result.steps[0]?.postMortemArtifact?.artifact?.stepName ===
          result.steps[0]?.stepName,
      JSON.stringify({ status: result.status, calls, gateChecks, step: result.steps[0] })
    );
  }

  // ST-42.2: исправленный контекст реально доходит до второго вызова.
  {
    const prompts = [];
    const result = await executeExecutionPlan(await makeSt42Plan("context"), {
      executors: [
        {
          id: "st42-context",
          supports: () => true,
          execute: async (input) => {
            if (input.correctionContext) prompts.push(input.correctionContext.prompt);
            return prompts.length === 0
              ? { error: "ETIMEDOUT: step exceeded timeout" }
              : { output: "recovered" };
          },
        },
      ],
      agentPolicies: { retry: { enabled: true, maxAttempts: 2 } },
    });
    check(
      "ST-42.2: повтор получает блок коррекции, а не сырую ошибку",
      result.status === "passed" &&
        prompts.length === 1 &&
        JSON.parse(prompts[0]).format === CORRECTION_CONTEXT_FORMAT,
      JSON.stringify({ status: result.status, prompts })
    );
  }

  // ST-42.3: irreversible-эффект применяется один раз даже при повторе.
  {
    const applies = [];
    const calls = [];
    const result = await executeExecutionPlan(await makeSt42Plan("irreversible"), {
      executors: [
        {
          id: "st42-irreversible",
          supports: () => true,
          execute: async () => {
            calls.push(1);
            return calls.length === 1
              ? { error: "ETIMEDOUT: step exceeded timeout" }
              : { output: "recovered" };
          },
        },
      ],
      agentPolicies: { retry: { enabled: true, maxAttempts: 2 } },
      effects: [
        {
          id: "st42-irreversible-effect",
          description: "необратимый эффект",
          reversibility: "irreversible",
          apply: () => applies.push("apply"),
        },
      ],
    });
    check(
      "ST-42.3: повтор не дублирует irreversible-действие",
      result.status === "passed" &&
        applies.length === 1 &&
        result.effects?.[0]?.irreversibleAppliedIds?.length === 1,
      JSON.stringify({ status: result.status, calls: calls.length, applies, effects: result.effects })
    );
  }

  check(
    "ST-42: execution.ts реэкспортирует формализованный постмортем",
    typeof executionExports.formalizePostmortem === "function" &&
      typeof executionExports.parseFormalPostmortem === "function" &&
      typeof executionExports.planSelfCorrectingRetry === "function" &&
      typeof executionExports.compileCorrectionContext === "function"
  );
} catch (err) {
  console.log("[diag] ST-42 section THREW:", err instanceof Error ? err.stack : String(err));
  check("ST-42: секция не выбросила исключение", false, "section threw");
}

// --- EX-1.2: роли и post-mortem внутри execution loop ---
try {
  const uniqueName = (tag) => `ex12-${tag}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const makePlan = async (tag) => {
    const context = createAdHocRunContext(`EX-1.2 ${tag} миссия`, {
      taskName: uniqueName(tag),
      taskType: "mission",
      riskClass: "R0",
    });
    return buildExecutionPlan(context);
  };

  // По умолчанию одна попытка, но разбор причины ошибки уже в loop.
  {
    const calls = [];
    const result = await executeExecutionPlan(await makePlan("default"), {
      executors: [
        {
          id: "ex12-default",
          supports: () => true,
          execute: async (input) => {
            calls.push(input.agentRole);
            return { error: "temporary network failure" };
          },
        },
      ],
    });
    check(
      "EX-1.2: по умолчанию One-shot retry, postmortem записан в шаг",
      result.status === "failed" &&
        calls.length === 1 &&
        result.steps[0]?.postmortem?.kind === "transient" &&
        result.steps[0]?.agentAttempts === 1,
      JSON.stringify({ status: result.status, calls, step: result.steps[0] })
    );
  }

  // Явный лимит попыток включает self-correcting retry через тот же StepExecutor.
  {
    const calls = [];
    const result = await executeExecutionPlan(await makePlan("retry"), {
      executors: [
        {
          id: "ex12-retry",
          supports: () => true,
          execute: async (input) => {
            calls.push({ role: input.agentRole, attempt: input.attempt });
            return calls.length === 1
              ? { error: "ETIMEDOUT: step exceeded timeout" }
              : { output: "recovered" };
          },
        },
      ],
      agentPolicies: { retry: { enabled: true, maxAttempts: 2 } },
    });
    check(
      "EX-1.2: retry через StepExecutor чередует worker → reviewer",
      result.status === "passed" &&
        calls.length === 2 &&
        calls[0].role === "worker" &&
        calls[1].role === "reviewer" &&
        calls[1].attempt === 2 &&
        result.steps[0]?.agentAttempts === 2,
      JSON.stringify({ status: result.status, calls, step: result.steps[0] })
    );
  }

  // Секрет/квота не ретраятся даже при включённом лимите.
  {
    const calls = [];
    const result = await executeExecutionPlan(await makePlan("secret"), {
      executors: [
        {
          id: "ex12-secret",
          supports: () => true,
          execute: async () => {
            calls.push(1);
            return { error: "API_KEY=sk-abcdefgh12345678 leaked" };
          },
        },
      ],
      agentPolicies: { retry: { enabled: true, maxAttempts: 3 } },
    });
    check(
      "EX-1.2: ошибка с секретом не ретраится",
      result.status === "failed" &&
        calls.length === 1 &&
        result.steps[0]?.postmortem?.kind === "secret",
      JSON.stringify({ status: result.status, calls, step: result.steps[0] })
    );
  }

  // Роли чередуются между шагами плана, а не только между попытками.
  {
    const plan = await makePlan("roles");
    plan.steps.push({ ...plan.steps[0], stepName: `${plan.steps[0].stepName}-review` });
    const roles = [];
    await executeExecutionPlan(plan, {
      executors: [
        {
          id: "ex12-roles",
          supports: () => true,
          execute: async (input) => {
            roles.push(input.agentRole);
            return { output: "ok" };
          },
        },
      ],
    });
    check(
      "EX-1.2: роли шагов чередуются worker → reviewer",
      plan.steps.length === 2 && roles[0] === "worker" && roles[1] === "reviewer",
      JSON.stringify(roles)
    );
  }
} catch (err) {
  console.log("[diag] EX-1.2 section THREW:", err instanceof Error ? err.stack : String(err));
  check("EX-1.2: секция не выбросила исключение", false, "section threw");
}





// --- PL-106: run-time isolation guard ---
check(
  "PL-106 first non-isolated run allowed",
  planRuntimeIsolation({ activeNonIsolated: 0, worktree: false, taskName: "a" }).allowed === true
);
check(
  "PL-106 second non-isolated run rejected",
  planRuntimeIsolation({ activeNonIsolated: 1, worktree: false, taskName: "b" }).allowed === false
);
check(
  "PL-106 isolated run allowed while another is active",
  planRuntimeIsolation({ activeNonIsolated: 2, worktree: true, taskName: "c" }).allowed === true
);
check(
  "PL-106 many active non-isolated runs blocked",
  planRuntimeIsolation({ activeNonIsolated: 4, worktree: false, taskName: "d" }).allowed === false
);

// --- PL-116: conflict post-flight must not report success ---
{
  const commitScript = fs.readFileSync(path.resolve("scripts/steward-commit.ps1"), "utf8");
  const historySource = fs.readFileSync(path.resolve("src/history.ts"), "utf8");
  const jobsView = fs.readFileSync(path.resolve("src/shared/jobs-view.ts"), "utf8");
  check("PL-116 conflict marker persisted", commitScript.includes("STATUS: needs-resolution"));
  check(
    "PL-116 conflict exits nonzero",
    /STATUS: needs-resolution - post-flight MUST NOT be reported as success[\s\S]{0,60}exit 2/.test(commitScript)
  );
  check(
    "PL-116 history status additive",
    historySource.includes('"needs-resolution"') && jobsView.includes("needs-resolution")
  );
  check(
    "PL-116 successful push unchanged",
    /Log "OK \(rebased\): \$Message"[\s\S]{0,30}?exit 0/.test(commitScript)
  );
}

// --- PL-114: quota reason normalization ---
{
  const { normalizeQuotaReason } = await import("../../dist/core/ps-wrapper.js");
  const wrapperSrc = fs.readFileSync(path.resolve("src/core/ps-wrapper.ts"), "utf8");
  const bashSrc = fs.readFileSync(path.resolve("src/core/wrappers/bash.ts"), "utf8");
  check(
    "PL-114 ANSI and mojibake stripped",
    normalizeQuotaReason("\u001b[31mÐ¡Ð²Ð¾Ð±Ð¾Ð´Ð½Ñ‹Ð¹ Free usage limit reached\u001b[0m").startsWith("Free quota exhausted:")
  );
  check(
    "PL-114 long reason truncated",
    normalizeQuotaReason("x".repeat(500)).length <= 164
  );
  check(
    "PL-114 unknown reason stays readable",
    normalizeQuotaReason("ECONNRESET\nretry") === "ECONNRESET retry"
  );
  check(
    "PL-114 quota wins over timeout status",
    wrapperSrc.includes("PL-114: quota is the root cause") &&
      /if \(\$quotaDetected\) \{[\s\S]{0,80}\$status = "error"/.test(wrapperSrc)
  );
  check(
    "PL-114 bash reason capped",
    bashSrc.includes("cut -c1-160")
  );
}

// --- PL-118: CLIXML/ANSI-шум stderr дочернего powershell.exe ---
// Реальный powershell здесь НЕ вызывается: фикс проверяется на синтетическом
// потоке, какого раньше было достаточно, чтобы PS 5.1 выдал «Не удалось
// обработать XML ... 0x1B ... недопустимым знаком».
{
  const { sanitizeChildStderr } = await import("../../dist/core/ps-wrapper.js");
  const synthetic = [
    "#< CLIXML",
    '<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">',
    `  <S S="Error">\u001b[31mНе удалось обработать XML в потоке "Error" файла powershell.exe: 0x1B, шестнадцатеричное значение 0x1B, является недопустимым знаком., строка 1, позиция 1.\u001b[0m_x000D__x000A_</S>`,
    `  <S S="Error">Cannot find path 'C:\\missing' because it does not exist.</S>`,
    "</Objs>",
  ].join("\r\n");

  const cleaned = sanitizeChildStderr(synthetic);
  check(
    "PL-118: ошибка десериализации XML вырезана из stderr",
    !cleaned.includes("Не удалось обработать XML"),
    cleaned
  );
  check(
    "PL-118: ANSI ESC и CLIXML-преамбула вырезаны",
    !cleaned.includes("\u001b") &&
      !cleaned.includes("#< CLIXML") &&
      !cleaned.includes("<Objs") &&
      !cleaned.includes("_x001B_"),
    JSON.stringify(cleaned)
  );
  check(
    "PL-118: нормальное сообщение об ошибке сохранено",
    cleaned.includes("Cannot find path") && cleaned.includes("does not exist"),
    cleaned
  );
  check(
    "PL-118: очистка идемпотентна и безопасна на пустом вводе",
    sanitizeChildStderr(cleaned) === cleaned && sanitizeChildStderr("") === "",
    JSON.stringify(sanitizeChildStderr(cleaned))
  );
  check(
    "PL-118: обёртка гасит CLIXML до десериализации (2>&1 в ребёнке и фильтр лога)",
    psWrapperScript.includes("@a 2>&1; exit $LASTEXITCODE") &&
      psWrapperScript.includes("#< CLIXML") &&
      psWrapperScript.includes("PL-118:"),
    "Invoke-ChildWithArgs/Format-LogLine не содержат фикс"
  );
}

// --- PL-115: Windows PowerShell 5.1 parser regression ---
try {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steward-pl115-"));
  const writePs = (name, body) => {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, body, "utf8");
    return file;
  };
  const parsePsFile = (abs) => {
    const escaped = abs.replace(/'/g, "''");
    const command =
      "$t=$null;$e=$null;" +
      `[void][System.Management.Automation.Language.Parser]::ParseFile('${escaped}',[ref]$t,[ref]$e);` +
      "exit $e.Count";
    return spawnSync("powershell.exe", ["-NoProfile", "-Command", command], {
      encoding: "utf8",
      windowsHide: true,
    });
  };
  const commaFile = writePs("trailing-comma.ps1", "$a = @('x',)\nWrite-Output 'ok'\n");
  const cleanFile = writePs("clean.ps1", "$a = @('x')\nWrite-Output 'ok'\n");
  const cyrillicFile = writePs("cyrillic-no-bom.ps1", "# кириллица\nWrite-Output 'ok'\n");
  check("PL-115: trailing comma rejected by PS 5.1 parser", parsePsFile(commaFile).status !== 0);
  check("PL-115: clean ASCII helper parses", parsePsFile(cleanFile).status === 0);
  check(
    "PL-115: Cyrillic without BOM parses (premise refined empirically)",
    parsePsFile(cyrillicFile).status === 0
  );
  for (const rel of ["scripts/pl-commit.ps1", "scripts/steward-commit.ps1"]) {
    const bytes = fs.readFileSync(path.resolve(rel));
    check(`PL-115: ${rel} ASCII-only`, [...bytes].every((b) => b < 128));
  }
} catch (err) {
  check("PL-115: секция не выбросила исключение", false, String(err));
}

// --- A-2.1/A-2.2/A-3.1: env-профили, изоляция и артефакты запуска ---
// Все проверки чистые: файлы не создаются, пути приходят вместе с содержимым.
try {
  const envMod = await import("../../dist/core/environment.js");
  const execMod = await import("../../dist/core/execution.js");
  const { getRun } = await import("../../dist/db/runs-repo.js");
  const { readAuditLog } = await import("../../dist/core/audit.js");
  const {
    ENVIRONMENT_PROFILES,
    DEFAULT_ENVIRONMENT,
    CROSS_ENV_DENY,
    resolveEnvironmentName,
    environmentVariables,
    crossEnvViolations,
    checkEnvironmentCompatibility,
    isRunArtifactPath,
    registerRunArtifacts,
    setupDevEnvironment,
    generateFixtures,
    enableChaosMode,
    startHotReload,
  } = envMod;

  // A-2.1: ровно три профиля с собственными переменными.
  check(
    "A-2.1: определены ровно профили dev/staging/prod",
    Object.keys(ENVIRONMENT_PROFILES).sort().join(",") === "dev,prod,staging"
  );
  check(
    "A-2.1: без явного выбора используется dev",
    DEFAULT_ENVIRONMENT === "dev" &&
      resolveEnvironmentName() === "dev" &&
      resolveEnvironmentName(null) === "dev" &&
      resolveEnvironmentName("unknown") === "dev"
  );
  check(
    "A-2.1: профили изолированы (свои APP_ENV и уникальные ключи)",
    ENVIRONMENT_PROFILES.dev.variables.APP_ENV === "dev" &&
      ENVIRONMENT_PROFILES.staging.variables.APP_ENV === "staging" &&
      ENVIRONMENT_PROFILES.prod.variables.APP_ENV === "prod" &&
      "DEV_HOT_RELOAD" in ENVIRONMENT_PROFILES.dev.variables &&
      "STAGING_GATEWAY" in ENVIRONMENT_PROFILES.staging.variables &&
      "PROD_REGION" in ENVIRONMENT_PROFILES.prod.variables &&
      !("STAGING_GATEWAY" in ENVIRONMENT_PROFILES.dev.variables)
  );
  check(
    "A-2.1: environmentVariables возвращает только переменные выбранного профиля",
    JSON.stringify(environmentVariables("dev")) ===
      JSON.stringify(ENVIRONMENT_PROFILES.dev.variables) &&
      !("PROD_REGION" in environmentVariables("dev"))
  );
  check(
    "A-2.1: CROSS-ENV deny-список обязателен для каждого профиля",
    CROSS_ENV_DENY.length > 0 &&
      ["dev", "staging", "prod"].every(
        (name) => ENVIRONMENT_PROFILES[name].deny.join("|") === CROSS_ENV_DENY.join("|")
      )
  );
  check(
    "A-2.1: deny-ключ и чужой ключ отклоняются, свои — принимаются",
    crossEnvViolations("prod", { DEV_HOT_RELOAD: "true" }).length > 0 &&
      crossEnvViolations("dev", { API_TOKEN: "x" }).some((line) => line.includes("deny")) &&
      crossEnvViolations("dev", { APP_ENV: "dev" }).length === 0
  );

  // A-2.2: вердикт несовпадения содержит причину и оба env-профиля.
  const sameEnv = checkEnvironmentCompatibility("prod", "prod");
  const mismatchEnv = checkEnvironmentCompatibility("prod", "dev");
  check("A-2.2: совпадение профилей разрешено", sameEnv.ok === true && sameEnv.reason === "");
  check(
    "A-2.2: несовпадение блокируется, вердикт содержит env и причину",
    mismatchEnv.ok === false &&
      mismatchEnv.reason.includes("prod") &&
      mismatchEnv.reason.includes("dev") &&
      mismatchEnv.env.task.name === "prod" &&
      mismatchEnv.env.run.name === "dev" &&
      mismatchEnv.env.task.variables.APP_ENV === "prod"
  );
  check(
    "A-2.2: без явного выбора задача и запуск оба в dev",
    checkEnvironmentCompatibility(undefined, undefined).ok === true
  );

  // A-2.2: execution loop блокирует прогон до создания запуска и пишет аудит.
  const mismatchName = `a2-mismatch-${Date.now()}`;
  const mismatchContext = execMod.createRegisteredRunContext(
    { name: mismatchName, prompt: "A-2.2 probe", environment: "prod" },
    { environment: "dev", riskClass: "R0", taskType: "mission" }
  );
  let mismatchCalls = 0;
  const mismatchExecutor = {
    id: "a2-mismatch",
    supports: () => true,
    execute: async () => {
      mismatchCalls += 1;
      return { output: "must not run" };
    },
  };
  const mismatchResult = await execMod.executeExecutionPlan(
    await execMod.buildExecutionPlan(mismatchContext),
    { executors: [mismatchExecutor] }
  );
  check(
    "A-2.2: execution loop блокирует прогон при несовпадении профилей",
    mismatchResult.status === "blocked" &&
      mismatchResult.runId === null &&
      mismatchCalls === 0 &&
      /Профиль задачи/.test(mismatchResult.error ?? "")
  );
  check(
    "A-2.2: вердикт blocked-результата содержит оба env",
    mismatchResult.environment?.taskEnvironment === "prod" &&
      mismatchResult.environment?.runEnvironment === "dev" &&
      mismatchResult.environment?.env?.run?.name === "dev"
  );
  const envAudit = readAuditLog({ action: "execution.environment.mismatch" });
  const envAuditDetails = JSON.stringify(envAudit.records[0]?.details ?? {});
  check(
    "A-2.2: аудит блокировки содержит env и причину",
    envAudit.total > 0 &&
      envAuditDetails.includes("prod") &&
      envAuditDetails.includes("dev") &&
      envAuditDetails.includes("заблокировано")
  );

  // A-3.1: артефакты без реальных файлов — путь и содержимое приходят вместе.
  const artifactInputs = [
    { path: "reports\\A2-final.md", content: "hello" },
    { path: "./coverage/lcov.info", content: "TK:1" },
    { path: "reports/A2-final.md", content: "hello" },
  ];
  const artifacts = registerRunArtifacts(artifactInputs);
  check(
    "A-3.1: список артефактов детерминированно отсортирован и дедуплицирован",
    artifacts.map((item) => item.path).join(",") === "coverage/lcov.info,reports/A2-final.md"
  );
  check(
    "A-3.1: хэш — SHA-256 содержимого, размер — байты UTF-8",
    artifacts[1].sha256 === createHash("sha256").update("hello").digest("hex") &&
      artifacts[1].size === 5 &&
      artifacts[0].size === 4
  );
  check(
    "A-3.1: кириллица считается в байтах, а не в символах",
    registerRunArtifacts([{ path: "reports/ю.md", content: "привет" }])[0].size ===
      Buffer.byteLength("привет", "utf8")
  );
  check(
    "A-3.1: повторный вызов байт-в-байт одинаков",
    JSON.stringify(registerRunArtifacts(artifactInputs)) === JSON.stringify(artifacts)
  );
  check(
    "A-3.1: report/coverage-пути распознаются, исходные — нет",
    isRunArtifactPath("reports/x.md") &&
      isRunArtifactPath("coverage/lcov.info") &&
      isRunArtifactPath("src/x.ts") === false
  );
  const envSource = fs.readFileSync(path.join("src", "core", "environment.ts"), "utf8");
  check(
    "A-3.1: регистратор артефактов не читает часы и файлы",
    !/Date\.now|new Date\(|performance\.now|Math\.random|readFileSync|writeFileSync/.test(envSource)
  );

  // A-3.1: артефакты и env попадают в запись запуска.
  const artifactName = `a3-artifacts-${Date.now()}`;
  const artifactContext = execMod.createAdHocRunContext(`A-3.1 ${artifactName}`, {
    taskName: artifactName,
    taskType: "mission",
    riskClass: "R0",
  });
  const artifactResult = await execMod.executeExecutionPlan(
    await execMod.buildExecutionPlan(artifactContext),
    {
      executors: [{ id: "a3-test", supports: () => true, execute: async () => ({}) }],
      artifacts: artifactInputs,
    }
  );
  const runRecord = artifactResult.runId ? getRun(artifactResult.runId) : undefined;
  check(
    "A-3.1: запуск создан и вернул те же артефакты",
    artifactResult.status === "passed" &&
      JSON.stringify(artifactResult.artifacts) === JSON.stringify(artifacts)
  );
  check(
    "A-3.1: артефакты и env записаны в запись запуска",
    Boolean(runRecord) &&
      JSON.stringify(runRecord.metadata.artifacts) === JSON.stringify(artifacts) &&
      runRecord.metadata.environment.task === "dev" &&
      runRecord.metadata.environment.run === "dev" &&
      runRecord.metadata.environment.verdict === true
  );

  const devSetup = setupDevEnvironment({ fixtures: 3, seed: 7 });
  check(
    "DX-1.3: setupDevEnvironment даёт профиль, фикстуры, chaos и hot-reload",
    devSetup.environment === "dev" &&
      devSetup.hotReload === true &&
      devSetup.fixtures.length === 3 &&
      devSetup.chaos.config.chaos.failure_rate === 0 &&
      devSetup.variables.APP_ENV === "dev"
  );
  const fixturesA = generateFixtures({ count: 4, seed: 42 });
  const fixturesB = generateFixtures({ count: 4, seed: 42 });
  const fixturesC = generateFixtures({ count: 4, seed: 43 });
  check(
    "DX-1.3: generateFixtures детерминированы по seed",
    JSON.stringify(fixturesA) === JSON.stringify(fixturesB) &&
      JSON.stringify(fixturesA) !== JSON.stringify(fixturesC) &&
      fixturesA[0].id === "fixture-1"
  );
  const chaos = enableChaosMode({ failureRate: 0.5, seed: 9 });
  let badRate = false;
  try {
    enableChaosMode({ failureRate: 1.5 });
  } catch {
    badRate = true;
  }
  check(
    "DX-1.3: enableChaosMode валидирует failure_rate и детерминирован",
    chaos.enabled === true &&
      chaos.config.chaos.failure_rate === 0.5 &&
      chaos.shouldFail("step-1") === chaos.shouldFail("step-1") &&
      badRate
  );
  let snapshot = { version: 0 };
  const changes = [];
  let intervalCb = null;
  const hot = startHotReload({
    snapshot: () => snapshot,
    initialState: { version: 0 },
    intervalMs: 10,
    timers: {
      setInterval: (fn) => {
        intervalCb = fn;
        return 1;
      },
      clearInterval: () => {},
    },
    onChange: (next, previous) => {
      changes.push([previous.version, next.version]);
    },
  });
  hot.start();
  snapshot = { version: 2 };
  intervalCb();
  hot.stop();
  check(
    "DX-1.3: startHotReload сохраняет состояние и вызывает onChange при изменении",
    hot.state.version === 2 &&
      changes.length === 1 &&
      changes[0][0] === 0 &&
      changes[0][1] === 2 &&
      hot.running === false
  );
} catch (err) {
  console.log("[diag] A-2/A-3 section THREW:", err instanceof Error ? err.stack : String(err));
  check("A-2.1/A-2.2/A-3.1: секция не выбросила исключение", false, "section threw");
}

// ---------------------------------------------------------------------------
// A-6.1 / A-6.2 — команды бота pause/resume и привязка к запускам.
// ---------------------------------------------------------------------------
try {
  const enabledTg = { notifications: { telegram: { enabled: true } } };
  const disabledTg = { notifications: { telegram: { enabled: false } } };
  const delay = (ms) =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

  // Парсер чистый: только тип/runId/ошибка, без сети и БД.
  const paused = parseTelegramCommand("/pause");
  check(
    "A-6.1: парсер /pause без runId",
    paused.type === "pause" && paused.runId === null && paused.error === null
  );
  const runIdProbe = "11111111-2222-4333-8444-555555555555";
  const resumed = parseTelegramCommand(`  /RESUME ${runIdProbe}  `);
  check(
    "A-6.1: парсер /resume с runId, регистронезависимо и с пробелами",
    resumed.type === "resume" && resumed.runId === runIdProbe && resumed.error === null
  );
  check(
    "A-6.1: aliases pause и resume",
    ["pause", "p", "hold"].every((name) => parseTelegramCommand(`/${name}`).type === "pause") &&
      ["resume", "r", "unpause", "continue", "play"].every(
        (name) => parseTelegramCommand(`/${name}`).type === "resume"
      )
  );
  const mentioned = parseTelegramCommand("/pause@MyBot run_42");
  check(
    "A-6.1: синтаксис /pause@Bot <runId>",
    mentioned.type === "pause" && mentioned.runId === "run_42" && mentioned.error === null
  );
  check(
    "A-6.1: невалидный runId отвергается парсером",
    parseTelegramCommand("/pause bad/id!").type === "pause" &&
      parseTelegramCommand("/pause bad/id!").runId === null &&
      parseTelegramCommand("/pause bad/id!").error !== null &&
      parseTelegramCommand("/pause a b").error !== null
  );
  check(
    "A-6.1: не-команда даёт unknown без ошибки",
    parseTelegramCommand("pause").type === "unknown" &&
      parseTelegramCommand("hello /pause").type === "unknown"
  );

  // Выключенный telegram: зависимости не вызываются вообще.
  let spyCalls = 0;
  const spyDeps = {
    listActiveRuns: () => {
      spyCalls += 1;
      return [];
    },
    getRunStatus: () => {
      spyCalls += 1;
      return null;
    },
    pauseRun: () => {
      spyCalls += 1;
      return { success: true };
    },
    resumeRun: () => {
      spyCalls += 1;
      return { success: true };
    },
  };
  const offline = handleTelegramCommand("/pause", disabledTg, spyDeps);
  check(
    "A-6.1: команда доступна только при включённом telegram",
    offline.ok === false && spyCalls === 0 && /отключен/i.test(offline.text)
  );
  const unknown = handleTelegramCommand("/status", enabledTg, spyDeps);
  check(
    "A-6.1: неизвестная команда возвращает подсказку",
    unknown.ok === false &&
      unknown.type === "unknown" &&
      /\/pause/.test(unknown.text) &&
      /\/resume/.test(unknown.text)
  );
  const badId = handleTelegramCommand("/pause bad/id!", enabledTg, spyDeps);
  check(
    "A-6.1: невалидный runId отвергается обработчиком",
    badId.ok === false && badId.runId === null && /runId/i.test(badId.text)
  );
  const missing = handleTelegramCommand(`/pause ${runIdProbe}`, enabledTg, {
    getRunStatus: () => null,
  });
  check(
    "A-6.2: несуществующий runId не создаёт действие",
    missing.ok === false && missing.runId === runIdProbe && /не найден/i.test(missing.text)
  );
  const noActive = handleTelegramCommand("/pause", enabledTg, {
    listActiveRuns: () => [],
    getRunStatus: () => null,
  });
  check(
    "A-6.2: без активных запусков команда возвращает понятный отказ",
    noActive.ok === false && /активных запусков/i.test(noActive.text)
  );

  // Реальные запуски через существующий API паузы/возобновления.
  let pauseCalls = 0;
  let resumeCalls = 0;
  const realDeps = {
    listActiveRuns: () => {
      const listed = listRunPanel({ filter: "active", limit: 100 });
      return listed.success
        ? listed.runs.map((run) => ({ id: run.id, status: run.status }))
        : [];
    },
    getRunStatus: (id) => getRunRecord(id)?.status ?? null,
    pauseRun: (id) => {
      pauseCalls += 1;
      return pauseRunPanel(id);
    },
    resumeRun: (id) => {
      resumeCalls += 1;
      return resumeRunPanel(id);
    },
  };
  const makeRun = (suffix) =>
    createRun({
      taskName: `a6-${suffix}-${Date.now()}`,
      steps: [{ stepName: "step" }],
    });
  const runA = makeRun("other");
  delay(5);
  const runB = makeRun("target");

  const pausedB = handleTelegramCommand(`/pause ${runB.id}`, enabledTg, realDeps);
  check(
    "A-6.2: /pause <runId> меняет статус только этого запуска",
    pausedB.ok === true &&
      pausedB.runId === runB.id &&
      getRunRecord(runB.id).status === "paused" &&
      getRunRecord(runA.id).status === "pending" &&
      pauseCalls === 1
  );
  check(
    "A-6.1: результат содержит понятный текст с id запуска",
    pausedB.text.length > 0 && pausedB.text.includes(runB.id)
  );
  const pausedAgain = handleTelegramCommand(`/PAUSE ${runB.id}`, enabledTg, realDeps);
  check(
    "A-6.2: повторный pause идемпотентен (API не вызывается)",
    pausedAgain.ok === true &&
      pausedAgain.status === "paused" &&
      /уже на паузе/i.test(pausedAgain.text) &&
      pauseCalls === 1
  );
  const resumedB = handleTelegramCommand(`/resume ${runB.id}`, enabledTg, realDeps);
  check(
    "A-6.2: /resume <runId> возвращает запуск в running",
    resumedB.ok === true &&
      resumedB.runId === runB.id &&
      getRunRecord(runB.id).status === "running" &&
      getRunRecord(runA.id).status === "pending" &&
      resumeCalls === 1
  );
  const resumedAgain = handleTelegramCommand(`/resume ${runB.id}`, enabledTg, realDeps);
  check(
    "A-6.2: повторный resume идемпотентен (API не вызывается)",
    resumedAgain.ok === true &&
      resumedAgain.status === "running" &&
      /уже запущен/i.test(resumedAgain.text) &&
      resumeCalls === 1
  );
  const pendingRefusal = handleTelegramCommand(`/resume ${runA.id}`, enabledTg, realDeps);
  check(
    "A-6.2: resume запуска в pending отвергается без вызова API",
    pendingRefusal.ok === false &&
      /нельзя возобновить/i.test(pendingRefusal.text) &&
      resumeCalls === 1
  );

  // Без runId берётся последний активный запуск.
  const runC = makeRun("older");
  delay(5);
  const runD = makeRun("newest");
  const newest = handleTelegramCommand("/p", enabledTg, realDeps);
  check(
    "A-6.2: без runId выбирается последний активный запуск",
    newest.ok === true &&
      newest.runId === runD.id &&
      getRunRecord(runD.id).status === "paused" &&
      getRunRecord(runC.id).status === "pending" &&
      pauseCalls === 2
  );
  const newestResume = handleTelegramCommand("/r", enabledTg, realDeps);
  check(
    "A-6.2: /r без runId возобновляет последний активный запуск",
    newestResume.ok === true &&
      newestResume.runId === runD.id &&
      getRunRecord(runD.id).status === "running" &&
      resumeCalls === 2
  );
} catch (err) {
  console.log("[diag] A-6 section THREW:", err instanceof Error ? err.stack : String(err));
  check("A-6.1/A-6.2: секция не выбросила исключение", false, "section threw");
}

// ---------------------------------------------------------------------------
// ST-120.2 — Telegram Approve/Reject: callback_data, авторизация, resume.
// ---------------------------------------------------------------------------
try {
  const fullId = `approval:${"a".repeat(64)}`;
  const keyboard = buildApprovalKeyboard(fullId);
  const approveData = keyboard.inline_keyboard[0][0].callback_data;
  const rejectData = keyboard.inline_keyboard[0][1].callback_data;
  check(
    "ST-120.2: клавиатура содержит ровно две кнопки Approve/Reject",
    keyboard.inline_keyboard.length === 1 &&
      keyboard.inline_keyboard[0].length === 2 &&
      /Approve/.test(keyboard.inline_keyboard[0][0].text) &&
      /Reject/.test(keyboard.inline_keyboard[0][1].text),
  );
  check(
    "ST-120.2: callback_data укладывается в лимит Telegram 64 байта",
    typeof approveData === "string" &&
      typeof rejectData === "string" &&
      Buffer.byteLength(approveData, "utf8") <= 64 &&
      Buffer.byteLength(rejectData, "utf8") <= 64,
  );
  const parsedApprove = parseTelegramApprovalCallbackData(approveData);
  const parsedReject = parseTelegramApprovalCallbackData(rejectData);
  check(
    "ST-120.2: callback_data обратима и однозначно различает решение",
    parsedApprove.ok &&
      parsedApprove.decision === "approve" &&
      parsedApprove.requestIdPrefix.length === 48 &&
      fullId.startsWith(parsedApprove.requestIdPrefix) &&
      parsedReject.ok &&
      parsedReject.decision === "reject",
  );
  check(
    "ST-120.2: мусорная callback_data отвергается без исключения",
    parseTelegramApprovalCallbackData("").ok === false &&
      parseTelegramApprovalCallbackData("ap:z:abc").ok === false &&
      parseTelegramApprovalCallbackData("ap:a:").ok === false &&
      parseTelegramApprovalCallbackData("x".repeat(80)).ok === false,
  );

  const tgSettings = { notifications: { telegram: { enabled: true, chatId: "42" } } };
  const callbackUpdate = (data, chatId = "42", fromId = "777") => ({
    callback_query: {
      id: "cb-1",
      from: { id: fromId },
      message: { message_id: 10, chat: { id: chatId } },
      data,
    },
  });
  let decideCalls = 0;
  let actorSeen = "";
  let decisionSeen = "";
  const deps = {
    resolveRequestId: (prefix) =>
      typeof prefix === "string" && prefix.length > 0 && fullId.startsWith(prefix) ? fullId : null,
    decideApproval: async (_requestId, decision, actor) => {
      decideCalls += 1;
      actorSeen = actor;
      decisionSeen = decision;
      return { success: true, restart: "auto", restartRunId: "run-approved-1" };
    },
  };

  const approved = await handleTelegramApprovalCallback(callbackUpdate(approveData), tgSettings, deps);
  check(
    "ST-120.2: Approve вызывает decideApproval с actor telegram:<id>",
    approved.ok === true &&
      decideCalls === 1 &&
      decisionSeen === "approve" &&
      actorSeen === "telegram:777" &&
      approved.restart === "auto" &&
      /перезапущен/i.test(approved.text) &&
      /run-approved-1/.test(approved.text),
  );

  const rejected = await handleTelegramApprovalCallback(callbackUpdate(rejectData), tgSettings, deps);
  check(
    "ST-120.2: Reject вызывает decideApproval и возвращает отказ",
    rejected.ok === true && decideCalls === 2 && decisionSeen === "reject" && /Отклонено/i.test(rejected.text),
  );

  const beforeUnauthorized = decideCalls;
  const unauthorized = await handleTelegramApprovalCallback(callbackUpdate(approveData, "999"), tgSettings, deps);
  check(
    "ST-120.2: Approve из чужого чата запрещён без вызова решения",
    unauthorized.ok === false && decideCalls === beforeUnauthorized && /Нет прав/i.test(unauthorized.text),
  );

  const disabled = await handleTelegramApprovalCallback(
    callbackUpdate(approveData),
    { notifications: { telegram: { enabled: false, chatId: "42" } } },
    deps,
  );
  const noChatId = await handleTelegramApprovalCallback(
    callbackUpdate(approveData),
    {
      notifications: { telegram: { enabled: true } },
    },
    deps,
  );
  check(
    "ST-120.2: выключенный telegram и отсутствие chatId не вызывают решение",
    disabled.ok === false &&
      /отключен/i.test(disabled.text) &&
      noChatId.ok === false &&
      /chatId/i.test(noChatId.text) &&
      decideCalls === beforeUnauthorized,
  );

  const notFound = await handleTelegramApprovalCallback(callbackUpdate(approveData), tgSettings, {
    resolveRequestId: () => null,
  });
  check(
    "ST-120.2: неизвестный/уже решённый запрос не вызывает decideApproval",
    notFound.ok === false && /не найден/i.test(notFound.text),
  );

  // ST-120.3: E2E «пауза → кнопка Approve → resume» на реальных API аудита,
  // панели запусков и Telegram-обработчика (ядро одобрения не переписываем).
  const e2eRun = createRun({
    taskName: `st1203-e2e-${Date.now()}`,
    steps: [{ stepName: "approval-step" }],
  });
  const e2ePaused = pauseRunPanel(e2eRun.id);
  const e2eRequestId = `approval:st1203-e2e-${Date.now()}`;
  requestApproval({
    requestId: e2eRequestId,
    taskName: "st1203-e2e",
    riskClass: "R2",
    runRef: e2eRun.id,
    source: "telegram",
  });
  const e2eKeyboard = buildApprovalKeyboard(e2eRequestId);
  const e2eApproveData = e2eKeyboard.inline_keyboard[0][0].callback_data;
  const e2eSettings = { notifications: { telegram: { enabled: true, chatId: "42" } } };
  const e2eUpdate = (data, chatId = "42") => ({
    callback_query: {
      id: "cb-e2e",
      from: { id: 777 },
      message: { message_id: 11, chat: { id: chatId } },
      data,
    },
  });
  const e2eDeps = {
    resolveRequestId: (prefix) => {
      const approval = getApproval(e2eRequestId);
      return approval?.status === "pending" && e2eRequestId.startsWith(prefix) ? e2eRequestId : null;
    },
    decideApproval: async (id, decision, actor) => {
      const decided = await decideApprovalPanel(id, decision, actor, { source: "telegram" });
      if (decision === "approve" && decided.success) resumeRunPanel(e2eRun.id);
      return decided;
    },
  };
  const e2eUnauthorized = await handleTelegramApprovalCallback(
    e2eUpdate(e2eApproveData, "999"),
    e2eSettings,
    e2eDeps,
  );
  const e2eApproved = await handleTelegramApprovalCallback(e2eUpdate(e2eApproveData), e2eSettings, e2eDeps);
  check(
    "ST-120.3: E2E пауза → callback_query Approve → решение в аудите → resume",
    e2ePaused.success === true &&
      e2eUnauthorized.ok === false &&
      /Нет прав/i.test(e2eUnauthorized.text) &&
      e2eApproved.ok === true &&
      getApproval(e2eRequestId)?.status === "approved" &&
      getRunRecord(e2eRun.id).status === "running",
  );

  // reply_markup уходит в Bot API только с последним чанком длинного текста.
  const bodies = [];
  const fakeFetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => '{"ok":true}' };
  };
  await sendTelegramMessage("123:abcdef", "42", "x".repeat(5000), {
    apiBase: "https://api.telegram.org",
    fetchImpl: fakeFetch,
    replyMarkup: keyboard,
  });
  check(
    "ST-120.2: reply_markup отправляется только в последнем чанке",
    bodies.length === 2 &&
      bodies[0].reply_markup === undefined &&
      JSON.stringify(bodies[1].reply_markup) === JSON.stringify(keyboard),
  );

  const approvalRecord = {
    requestId: fullId,
    taskName: "demo-task",
    riskClass: "R2",
    runRef: "run-ref-1",
    reason: "deploy требует подтверждения",
    status: "pending",
    decision: null,
    decidedBy: null,
    decidedAt: null,
    requestedBy: "system",
    createdAt: "2026-12-04T00:00:00.000Z",
  };
  const message = formatApprovalMessage({
    approval: approvalRecord,
    plan: {
      context: { taskName: "demo-task", riskClass: "R2" },
      steps: [{ stepName: "build", taskType: "code" }],
    },
    diff: "--- a/file.ts\n+++ b/file.ts\n+ new line",
  });
  check(
    "ST-120.2: сообщение содержит дифф, план и инструкцию",
    /Требуется одобрение/.test(message) &&
      /demo-task/.test(message) &&
      /build/.test(message) &&
      /\+ new line/.test(message) &&
      /Approve/.test(message),
  );
  const truncated = formatApprovalMessage({
    approval: approvalRecord,
    diff: "y".repeat(5000),
    maxDiffChars: 200,
  });
  const hidden = formatApprovalMessage({
    approval: approvalRecord,
    diff: "SECRET-DIFF",
    includeDiff: false,
  });
  check(
    "ST-120.2: дифф обрезается и может быть скрыт",
    truncated.length < 1200 && /обрезан/i.test(truncated) && hidden.includes("SECRET-DIFF") === false,
  );
} catch (err) {
  console.log("[diag] ST-120.2 section THREW:", err instanceof Error ? err.stack : String(err));
  check("ST-120.2: секция не выбросила исключение", false, "section threw");
}

// ---------------------------------------------------------------------------
// QW-3: текстовые команды Telegram /approve /reject /diff /escalate,
// авторизация чата, единый update-обработчик и auto-reject по таймауту.
// ---------------------------------------------------------------------------
try {
  const approveParse = parseTelegramCommand("/approve");
  const approvePrefix = parseTelegramCommand("/approve approval:abc123");
  const rejectParsed = parseTelegramCommand("/REJECT@MyBot approval:xyz123 слишком рискованно");
  const diffParsed = parseTelegramCommand("/diff approval:def456");
  const escalateParsed = parseTelegramCommand("/escalate approval:ghi789");
  check(
    "QW-3: парсер распознаёт /approve /reject /diff /escalate",
    approveParse.type === "approve" &&
      approveParse.requestIdPrefix === null &&
      approvePrefix.type === "approve" &&
      approvePrefix.requestIdPrefix === "approval:abc123" &&
      rejectParsed.type === "reject" &&
      rejectParsed.requestIdPrefix === "approval:xyz123" &&
      rejectParsed.reason === "слишком рискованно" &&
      diffParsed.type === "diff" &&
      diffParsed.requestIdPrefix === "approval:def456" &&
      escalateParsed.type === "escalate" &&
      escalateParsed.requestIdPrefix === "approval:ghi789",
  );
  check(
    "QW-3: парсер отвергает невалидные requestId и лишние аргументы",
    parseTelegramCommand("/approve bad/id!").error !== null &&
      parseTelegramCommand("/diff a b").error !== null &&
      parseTelegramCommand("/escalate approval:a b").error !== null &&
      parseTelegramCommand(`/reject approval:a ${"x".repeat(400)}`).error !== null,
  );
  check(
    "QW-3: handleTelegramCommand не исполняет approval-команды как pause/resume",
    handleTelegramCommand("/approve approval:a", { notifications: { telegram: { enabled: true } } }).ok === false,
  );

  const qw3Settings = { notifications: { telegram: { enabled: true, chatId: "42" } } };
  const qw3Message = (text, chatId = "42", fromId = "777") => ({
    update_id: 1,
    message: { message_id: 1, from: { id: fromId }, chat: { id: chatId }, text },
  });
  const stamp = Date.now();
  const approveId = `approval:qw3-${stamp}-approve`;
  requestApproval({
    requestId: approveId,
    taskName: "qw3-approve",
    riskClass: "R2",
    runRef: "run-qw3",
    reason: "нужно подтверждение",
    diff: "--- a/file.ts\n+++ b/file.ts\n+ new line",
    timeoutSeconds: 120,
    onTimeout: "wait",
  });
  const wrongChat = await handleTelegramUpdate(
    qw3Message(`/approve ${approveId}`, "999"),
    qw3Settings,
  );
  check(
    "QW-3: команда из чужого чата запрещена без изменения запроса",
    wrongChat.ok === false &&
      /Нет прав/i.test(wrongChat.text) &&
      getApproval(approveId)?.status === "pending",
  );
  const diffResult = await handleTelegramUpdate(qw3Message(`/diff ${approveId}`), qw3Settings);
  check(
    "QW-3: /diff возвращает сохранённый diff запроса",
    diffResult.ok === true &&
      diffResult.command === "diff" &&
      diffResult.requestId === approveId &&
      diffResult.text.includes("+ new line"),
  );
  const approvedText = await handleTelegramUpdate(qw3Message(`/approve ${approveId}`), qw3Settings);
  const approvedRecord = getApproval(approveId);
  check(
    "QW-3: /approve подтверждает запрос от actor telegram:<id>",
    approvedText.ok === true &&
      approvedText.command === "approve" &&
      approvedText.decision === "approve" &&
      approvedText.requestId === approveId &&
      approvedRecord?.status === "approved" &&
      approvedRecord?.decidedBy === "telegram:777",
  );

  const rejectId = `approval:qw3-${stamp}-reject`;
  requestApproval({
    requestId: rejectId,
    taskName: "qw3-reject",
    riskClass: "R2",
    timeoutSeconds: 60,
    onTimeout: "reject",
  });
  const noDiff = await handleTelegramUpdate(qw3Message(`/diff ${rejectId}`), qw3Settings);
  check(
    "QW-3: /diff без сохранённого diff честно сообщает об этом",
    noDiff.ok === false && /не сохранён/i.test(noDiff.text),
  );
  const escalated = await handleTelegramUpdate(qw3Message(`/escalate ${rejectId}`), qw3Settings);
  const escalationAudit = readAuditLog({ action: "approval.escalated", target: rejectId, limit: 5 });
  check(
    "QW-3: /escalate фиксирует эскалацию в аудите, не принимая решение",
    escalated.ok === true &&
      escalated.status === "escalated" &&
      escalationAudit.total >= 1 &&
      getApproval(rejectId)?.status === "pending",
  );
  const rejectedText = await handleTelegramUpdate(
    qw3Message(`/reject ${rejectId} слишком рискованно`),
    qw3Settings,
  );
  const rejectedRecord = getApproval(rejectId);
  check(
    "QW-3: /reject сохраняет причину и отклоняет запрос",
    rejectedText.ok === true &&
      rejectedText.decision === "reject" &&
      rejectedRecord?.status === "rejected" &&
      rejectedRecord?.decidedBy === "telegram:777" &&
      rejectedRecord?.reason === "слишком рискованно",
  );

  const timeoutId = `approval:qw3-${stamp}-timeout`;
  requestApproval({
    requestId: timeoutId,
    taskName: "qw3-timeout",
    riskClass: "R2",
    timeoutSeconds: 30,
    onTimeout: "reject",
  });
  const pendingBeforeTimeout = getApproval(timeoutId);
  check(
    "QW-3: запрос с onTimeout=reject получает expiresAt",
    pendingBeforeTimeout?.status === "pending" &&
      typeof pendingBeforeTimeout?.expiresAt === "string" &&
      pendingBeforeTimeout?.autoReject === true &&
      formatApprovalMessage({ approval: pendingBeforeTimeout }).includes("автоотклонение"),
  );
  const future = Date.now() + 60_000;
  const expired = getApproval(timeoutId, future);
  const rejectEvents = readAuditLog({ action: "approval.rejected", target: timeoutId, limit: 10 });
  check(
    "QW-3: просроченный запрос автоматически отклоняется ровно один раз",
    expired?.status === "rejected" &&
      expired?.decision === "reject" &&
      expired?.decidedBy === "system:timeout" &&
      expired?.reason === "approval-timeout" &&
      rejectEvents.total === 1 &&
      getApproval(timeoutId, future)?.decidedBy === "system:timeout" &&
      readAuditLog({ action: "approval.rejected", target: timeoutId, limit: 10 }).total === 1,
  );

  const waitId = `approval:qw3-${stamp}-wait`;
  requestApproval({
    requestId: waitId,
    taskName: "qw3-wait",
    riskClass: "R2",
    timeoutSeconds: 30,
    onTimeout: "wait",
  });
  check(
    "QW-3: onTimeout=wait оставляет запрос ожидающим после срока",
    getApproval(waitId, future)?.status === "pending" &&
      getApproval(waitId, future)?.autoReject === false,
  );

  const sweepId = `approval:qw3-${stamp}-sweep`;
  requestApproval({
    requestId: sweepId,
    taskName: "qw3-sweep",
    riskClass: "R3",
    timeoutSeconds: 10,
    onTimeout: "reject",
  });
  const swept = expireApprovals(future);
  check(
    "QW-3: expireApprovals закрывает просроченные и убирает их из pending",
    swept.some((item) => item.requestId === sweepId && item.status === "rejected") &&
      getApproval(sweepId)?.status === "rejected" &&
      listPendingApprovals(5000, future).every((item) => item.requestId !== sweepId),
  );

  const noConfiguredChat = await handleTelegramUpdate(
    qw3Message(`/approve ${approveId}`),
    { notifications: { telegram: { enabled: true } } },
  );
  check(
    "QW-3: approval-команды требуют настроенный chatId",
    noConfiguredChat.ok === false && /chatId/i.test(noConfiguredChat.text),
  );

  const callbackRouted = await handleTelegramUpdate(
    {
      callback_query: {
        id: "cb-qw3",
        from: { id: "777" },
        message: { message_id: 5, chat: { id: "42" } },
        data: approvalCallbackData(approveId, "approve"),
      },
    },
    qw3Settings,
    {
      resolveRequestId: (prefix) => (prefix && approveId.startsWith(prefix) ? approveId : null),
      decideApproval: async () => ({ success: true, restart: "skipped" }),
    },
  );
  check(
    "QW-3: handleTelegramUpdate маршрутизирует callback_query в approval-callback",
    callbackRouted.source === "callback_query" &&
      callbackRouted.command === "callback" &&
      callbackRouted.requestId === approveId &&
      callbackRouted.restart === "skipped",
  );
  const standalone = await handleTelegramApprovalTextCommand(
    `/approve ${approveId}`,
    qw3Settings,
    { chatId: "999", fromId: "777" },
    {
      resolveRequestId: () => approveId,
      decideApproval: async () => {
        throw new Error("не должно вызываться для чужого чата");
      },
    },
  );
  check(
    "QW-3: handleTelegramApprovalTextCommand проверяет чат до решения",
    standalone.ok === false && /Нет прав/i.test(standalone.text),
  );

  const pollingBodies = [];
  const pollingResponses = [
    {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          ok: true,
          result: [
            {
              update_id: 10,
              message: { message_id: 1, chat: { id: 42 }, from: { id: 777 }, text: `/approve ${approveId}` },
            },
          ],
        }),
    },
    {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          ok: true,
          result: [
            { update_id: 10, message: { message_id: 1, chat: { id: 42 }, text: "/pause nope" } },
            { update_id: 11, message: { message_id: 2, chat: { id: 42 }, from: { id: 777 }, text: `/diff ${approveId}` } },
          ],
        }),
    },
  ];
  const pollingTransport = createTelegramPollingTransport({
    token: "123456:ABCDEF",
    settings: qw3Settings,
    apiBase: "https://telegram.example",
    timeoutSeconds: 0,
    fetchImpl: async (url, init) => {
      pollingBodies.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
      return pollingResponses.shift();
    },
    deps: {
      resolveRequestId: (prefix) => (prefix && approveId.startsWith(prefix) ? approveId : null),
      decideApproval: async () => ({ success: true, restart: "skipped" }),
      getApproval: () => ({
        requestId: approveId,
        taskName: "qw3-poll",
        riskClass: "R3",
        status: "pending",
        requestedAt: new Date().toISOString(),
        decidedAt: null,
        decidedBy: null,
        reason: null,
        diff: "diff --stat",
      }),
    },
  });
  const firstPoll = await pollingTransport.pollOnce();
  const secondPoll = await pollingTransport.pollOnce();
  check(
    "QW-3: polling-транспорт вызывает getUpdates и маршрутизирует update",
    firstPoll.length === 1 &&
      firstPoll[0].command === "approve" &&
      firstPoll[0].ok === true &&
      pollingBodies[0].url.includes("/bot123456:ABCDEF/getUpdates") &&
      pollingBodies[0].body.allowed_updates.join(",") === "message,callback_query" &&
      pollingBodies[0].body.offset === undefined,
  );
  check(
    "QW-3: polling двигает offset и пропускает уже обработанные update",
    pollingTransport.offset === 12 &&
      secondPoll.length === 1 &&
      secondPoll[0].command === "diff" &&
      pollingBodies[1].body.offset === 11,
  );
  check(
    "QW-3: webhook-секрет проверяется только при точном совпадении",
    verifyTelegramWebhookSecret("secret-1", "secret-1") === true &&
      verifyTelegramWebhookSecret("secret-2", "secret-1") === false &&
      verifyTelegramWebhookSecret(undefined, "secret-1") === false &&
      verifyTelegramWebhookSecret("secret-1", "") === false,
  );
} catch (err) {
  console.log("[diag] QW-3 section THREW:", err instanceof Error ? err.stack : String(err));
  check("QW-3: секция не выбросила исключение", false, "section threw");
}

// --- M-5.1..M-8.1: расширенная мульти-агентная оркестрация ---
try {
  const advanced = await import("../../dist/core/agents-advanced.js");
  const execAdvanced = await import("../../dist/core/execution.js");
  const {
    tournament,
    planTournamentArtifacts,
    runTournamentWithBudget,
    shouldPromoteTournamentWinner,
    matchEventPattern,
    rememberRun,
    suggestRecipe,
    DEFAULT_MEMORY_LIMIT,
    MEMORY_DECAY_FACTOR,
    DEFAULT_RECIPE,
  } = advanced;

  // M-5.1: турнир моделей/промптов.
  const candidates = ["model-a", "model-b", "model-c"];
  const byScore = { "model-a": 0.4, "model-b": 0.9, "model-c": 0.7 };
  const duel = tournament(candidates, (candidate) => byScore[candidate]);
  check(
    "M-5.1: победитель определяется внешней оценкой",
    duel.winner === "model-b",
    JSON.stringify(duel)
  );
  check(
    "M-5.1: таблица результатов отсортирована и проранжирована",
    JSON.stringify(duel.results) ===
      JSON.stringify([
        { id: "model-b", score: 0.9, rank: 1 },
        { id: "model-c", score: 0.7, rank: 2 },
        { id: "model-a", score: 0.4, rank: 3 },
      ]),
    JSON.stringify(duel.results)
  );
  check(
    "M-5.1: повторный турнир байт-в-байт одинаков",
    JSON.stringify(tournament(candidates, (c) => byScore[c])) === JSON.stringify(duel)
  );
  check(
    "M-5.1: equal-score разрешается лексикографически",
    tournament(["zeta", "alpha"], () => 1).winner === "alpha"
  );
  check(
    "M-5.1: пустые входы и отсутствие scoreFn дают пустой результат",
    tournament([], () => 1).winner === null &&
      JSON.stringify(tournament(null, () => 1).results) === "[]" &&
      JSON.stringify(tournament(candidates, null).results) === "[]"
  );
  check(
    "M-5.1: нечисловая оценка и исключение scoreFn не ломают турнир",
    tournament(["bad", "ok"], (c) => (c === "bad" ? Number.NaN : 1)).winner === "ok" &&
      tournament(["x", "y"], () => {
        throw new Error("score failed");
      }).results.every((row) => row.score === 0)
  );
  check(
    "M-5.1: объекты-кандидаты и дубликаты обрабатываются детерминированно",
    JSON.stringify(
      tournament([{ id: "b" }, { id: "a" }, { id: "b" }], (c) => (c.id === "a" ? 5 : 1)).results
    ) === JSON.stringify([
      { id: "a", score: 5, rank: 1 },
      { id: "b", score: 1, rank: 2 },
    ])
  );

  // ST-44.2: турнир с бюджетом и изолированными артефактами.
  const budgetScores = { "model-a": 0.2, "model-b": 0.9, "model-c": 0.7 };
  const budgeted = runTournamentWithBudget(
    ["model-a", "model-b", "model-c"],
    (candidate) => budgetScores[candidate],
    { maxRunsPerCandidate: 2, minRunsPerCandidate: 2, minDelta: 0.1 },
  );
  check(
    "ST-44.2: ранняя остановка по разрыву не оценивает остальных",
    budgeted.stopReason === "early-lead" &&
      budgeted.winner === "model-b" &&
      budgeted.results.length === 2 &&
      budgeted.budgetUsed.runs === 4,
    JSON.stringify(budgeted)
  );
  check(
    "ST-44.2: полный перебор при малом разрыве",
    runTournamentWithBudget(["a", "b", "c"], () => 0.5, {
      maxRunsPerCandidate: 3,
      minDelta: 0.1,
    }).stopReason === "complete" &&
      runTournamentWithBudget(["a", "b", "c"], () => 0.5, { maxRunsPerCandidate: 3 }).results
        .length === 3
  );
  check(
    "ST-44.2: нечисловой/отрицательный бюджет даёт invalid-input",
    runTournamentWithBudget(["a"], () => 1, { maxCostUsd: -1 }).stopReason ===
      "invalid-input" &&
      runTournamentWithBudget(["a"], () => 1, { maxTokens: Number.NaN }).winner === null
  );
  check(
    "ST-44.2: пустые входы и нулевой лимит кандидатов честно останавливаются",
    runTournamentWithBudget([], () => 1).stopReason === "no-candidates" &&
      runTournamentWithBudget(["a"], () => 1, { maxCandidates: 0 }).stopReason ===
        "budget-exhausted"
  );
  check(
    "ST-44.2: план артефактов санитайзит id и не допускает выхода из каталога",
    planTournamentArtifacts(
      { winner: "ok", results: [{ id: "../evil", score: 1, rank: 1 }, { id: "a b", score: 0, rank: 2 }] },
      { runId: "run-1" },
    ).candidates.every(
      (entry) =>
        entry.path.startsWith("artifacts/tournament/run-1/") &&
        entry.path.split("/").length === 4 &&
        !entry.path.split("/").at(-1).startsWith("..") &&
        JSON.stringify(entry.files) === JSON.stringify(["score.json", "meta.json"]),
    )
  );
  check(
    "ST-44.2: прогон байт-в-байт детерминирован и fail-open к исключениям scoreFn",
    JSON.stringify(
      runTournamentWithBudget(["x", "y"], (c) => (c === "x" ? 1 : 0.4), {
        maxRunsPerCandidate: 2,
      }),
    ) ===
      JSON.stringify(
        runTournamentWithBudget(["x", "y"], (c) => (c === "x" ? 1 : 0.4), {
          maxRunsPerCandidate: 2,
        }),
      ) &&
      runTournamentWithBudget(["bad", "good"], () => {
        throw new Error("boom");
      }).results.every((row) => row.score === 0)
  );
  check(
    "ST-44.2: новые функции реэкспортируются из единого execution-пути",
    execAdvanced.runTournamentWithBudget === advanced.runTournamentWithBudget &&
      execAdvanced.shouldPromoteTournamentWinner === advanced.shouldPromoteTournamentWinner
  );
  check(
    "ST-44.3: нестабильный вердикт не продвигает победителя",
    shouldPromoteTournamentWinner({
      result: budgeted,
      gateVerdict: { verdict: "flake", capabilityUpdated: false },
    }).reason === "gate-not-stable"
  );

  // M-6.1: минимальный CEP.
  const events = [
    { type: "start", value: 1 },
    { type: "cpu", value: 10 },
    { type: "cpu", value: 20 },
    { type: "finish", value: 3 },
  ];
  const seq = matchEventPattern(events, { kind: "sequence", sequence: ["cpu", "finish"] });
  check(
    "M-6.1: последовательность находится по подряд идущим типам",
    seq.matched === true && JSON.stringify(seq.indices) === "[2,3]" && seq.aggregate === null,
    JSON.stringify(seq)
  );
  check(
    "M-6.1: отсутствующая последовательность не совпадает",
    matchEventPattern(events, { kind: "sequence", sequence: ["finish", "cpu"] }).matched === false
  );
  const windowHit = matchEventPattern(events, {
    kind: "window",
    sequence: ["start", "cpu"],
    window: 2,
  });
  check(
    "M-6.1: окно находит типы с разрывом в пределах лимита",
    windowHit.matched === true && JSON.stringify(windowHit.indices) === "[0,1]",
    JSON.stringify(windowHit)
  );
  check(
    "M-6.1: окно отклоняет слишком далёкие события",
    matchEventPattern(events, { kind: "window", sequence: ["start", "finish"], window: 2 }).matched ===
      false
  );
  const sum = matchEventPattern(events, {
    kind: "aggregate",
    types: ["cpu"],
    field: "value",
    aggregate: "sum",
    min: 25,
  });
  check(
    "M-6.1: агрегат sum с порогом считается по отфильтрованным событиям",
    sum.matched === true && sum.aggregate === 30 && JSON.stringify(sum.indices) === "[1,2]",
    JSON.stringify(sum)
  );
  check(
    "M-6.1: агрегат с порогом выше значения не совпадает",
    matchEventPattern(events, {
      kind: "aggregate",
      types: ["cpu"],
      aggregate: "sum",
      min: 100,
    }).matched === false
  );
  check(
    "M-6.1: пустые входы и шаблон fail-open",
    matchEventPattern([], { sequence: ["cpu"] }).matched === false &&
      matchEventPattern(null, { sequence: ["cpu"] }).matched === false &&
      matchEventPattern(events, null).matched === false &&
      matchEventPattern(events, { kind: "aggregate", types: ["cpu"], aggregate: "avg" }).aggregate ===
        15
  );

  // M-7.1: память между прогонами.
  let memory = null;
  for (const id of ["run-a", "run-b", "run-c"]) {
    memory = rememberRun(memory, { runId: id, metrics: { score: 0.5, retries: 1 } });
  }
  check(
    "M-7.1: записи упорядочены по свежести и содержат только хеш и метрики",
    memory.entries.length === 3 &&
      memory.entries[0].runsAgo === 0 &&
      /^h[0-9a-f]{8}$/.test(memory.entries[0].hash) &&
      memory.entries[0].hash !== "run-c" &&
      JSON.stringify(memory.entries[0].metrics) === JSON.stringify({ retries: 1, score: 0.5 }),
    JSON.stringify(memory)
  );
  check(
    "M-7.1: затухание по числу прогонов детерминировано",
    MEMORY_DECAY_FACTOR === 0.5 &&
      memory.entries[1].runsAgo === 1 &&
      memory.entries[1].weight === 0.5 &&
      memory.entries[2].runsAgo === 2 &&
      memory.entries[2].weight === 0.25,
    JSON.stringify(memory.entries)
  );
  let bounded = null;
  for (const id of ["1", "2", "3"]) bounded = rememberRun(bounded, { runId: id }, 2);
  check(
    "M-7.1: лимит отбрасывает старые записи, totalRuns растёт",
    bounded.entries.length === 2 &&
      bounded.limit === 2 &&
      bounded.totalRuns === 3 &&
      bounded.entries[1].runsAgo === 1,
    JSON.stringify(bounded)
  );
  const secretRun = rememberRun(null, {
    runId: "run with API_KEY=sk-secret12345",
    metrics: { password: "hunter2", score: 0.9, success: true },
  });
  const secretJson = JSON.stringify(secretRun);
  check(
    "M-7.1: секреты и произвольные поля в память не попадают",
    !/sk-secret12345|hunter2|API_KEY|password/.test(secretJson) &&
      secretRun.entries[0].metrics.success === 1,
    secretJson
  );
  check(
    "M-7.1: повторный вызов на тех же входах идентичен и не мутирует вход",
    JSON.stringify(rememberRun(memory, { runId: "run-d", metrics: { score: 0.5 } })) ===
      JSON.stringify(rememberRun(memory, { runId: "run-d", metrics: { score: 0.5 } })) &&
      memory.entries.length === 3 &&
      DEFAULT_MEMORY_LIMIT === 8
  );

  // M-8.1: само настраивающиеся конвейеры.
  check(
    "M-8.1: пустая и невалидная история fail-open",
    JSON.stringify(suggestRecipe([])) === JSON.stringify(DEFAULT_RECIPE) &&
      JSON.stringify(suggestRecipe(null)) === JSON.stringify(DEFAULT_RECIPE) &&
      JSON.stringify(suggestRecipe(undefined)) === JSON.stringify(DEFAULT_RECIPE)
  );
  const badHistory = [
    { metrics: { success: false, retries: 3, errors: 2, score: 0.1, durationMs: 9000 } },
    { metrics: { success: false, retries: 2, score: 0.2, durationMs: 8000 } },
  ];
  check(
    "M-8.1: высокая аварийность даёт thorough-конфиг",
    JSON.stringify(suggestRecipe(badHistory)) ===
      JSON.stringify({
        strategy: "thorough",
        model: "fallback",
        maxAttempts: 4,
        confidenceThreshold: 0.75,
        parallelism: 1,
      }),
    JSON.stringify(suggestRecipe(badHistory))
  );
  const goodHistory = [
    { metrics: { success: true, score: 0.95, durationMs: 1200 } },
    { metrics: { success: true, score: 0.85, durationMs: 1800 } },
  ];
  check(
    "M-8.1: быстрые успешные прогоны дают fast-конфиг",
    suggestRecipe(goodHistory).strategy === "fast" &&
      suggestRecipe(goodHistory).maxAttempts === 2 &&
      suggestRecipe(goodHistory).parallelism === 2
  );
  check(
    "M-8.1: средние метрики оставляют сбалансированный конфиг",
    JSON.stringify(
      suggestRecipe([{ metrics: { success: true, score: 0.6, durationMs: 2000 } }])
    ) === JSON.stringify(DEFAULT_RECIPE)
  );
  check(
    "M-8.1: рецепт детерминирован и принимает RunMemory",
    JSON.stringify(suggestRecipe(goodHistory)) === JSON.stringify(suggestRecipe(goodHistory)) &&
      suggestRecipe(rememberRun(null, { metrics: { success: true, score: 0.9 } })).strategy ===
        "fast"
  );
  check(
    "M-5..M-8: execution.ts реэкспортирует все новые функции",
    ["tournament", "matchEventPattern", "rememberRun", "suggestRecipe"].every(
      (name) => typeof execAdvanced[name] === "function"
    ) &&
      execAdvanced.DEFAULT_MEMORY_LIMIT === DEFAULT_MEMORY_LIMIT &&
      JSON.stringify(execAdvanced.DEFAULT_RECIPE) === JSON.stringify(DEFAULT_RECIPE)
  );
} catch (err) {
  console.log("[diag] M-5..M-8 section THREW:", err instanceof Error ? err.stack : String(err));
  check("M-5..M-8: секция не выбросила исключение", false, "section threw");
}

// PL-126: детерминированный прогон сгенерированного .cmd с ошибкой create.
// Реальные git/powershell не нужны: помощник и recorder — заглушки. Проверяем
// fail-closed, понятную причину в логе/истории и очистку созданного worktree.
{
  const wtDir = path.join(tempRoot, "pl126");
  fs.mkdirSync(wtDir, { recursive: true });
  const wtLog = path.join(wtDir, "run.log");
  const helperCalls = path.join(wtDir, "helper-calls.txt");
  const recorderCalls = path.join(wtDir, "recorder-calls.txt");
  const emittedPath = path.join(wtDir, "emitted-worktree");
  const fakeHelper = path.join(wtDir, "fake-worktree-run.cjs");
  const fakeRecorder = path.join(wtDir, "fake-record-history.cjs");
  fs.writeFileSync(
    fakeHelper,
    [
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2);",
      `fs.appendFileSync(${JSON.stringify(helperCalls)}, JSON.stringify(args) + "\\n", "utf8");`,
      'if (args[0] === "cleanup") process.exit(0);',
      'process.stderr.write("fake helper: git worktree add failed\\n");',
      `process.stdout.write(${JSON.stringify(emittedPath)} + "\\n");`,
      "process.exit(1);",
      "",
    ].join("\r\n"),
    "utf8",
  );
  fs.writeFileSync(
    fakeRecorder,
    [
      'const fs = require("node:fs");',
      `fs.appendFileSync(${JSON.stringify(recorderCalls)}, JSON.stringify(process.argv.slice(2)) + "\\n", "utf8");`,
      "",
    ].join("\r\n"),
    "utf8",
  );
  const cmd = await writeWrapperCmd(
    "pl126-probe",
    "pl126 task",
    path.join(wtDir, "prompt.txt"),
    60,
    path.join(wtDir, "lock"),
    wtDir,
    wtLog,
    fakeRecorder,
    undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, // qualityGate..envFile (9)
    "new",
    undefined, undefined, undefined, undefined, undefined,
    true,
    fakeHelper,
  );
  const run = spawnSync("cmd.exe", ["/c", cmd], {
    encoding: "utf8",
    windowsHide: true,
    cwd: wtDir,
  });
  const readCalls = (file) =>
    fs.existsSync(file)
      ? fs
          .readFileSync(file, "utf8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const helperArgs = readCalls(helperCalls);
  const recorderArgs = readCalls(recorderCalls);
  const logText = fs.existsSync(wtLog) ? fs.readFileSync(wtLog, "utf8") : "";

  check("PL-126: .cmd с ошибкой create завершается кодом 1", run.status === 1, String(run.status));
  check(
    "PL-126: причина create и stderr помощника попадают в лог",
    logText.includes("PL-126") &&
      logText.includes(WORKTREE_CREATE_FAILURE_REASON) &&
      logText.includes("fake helper: git worktree add failed"),
    logText.slice(0, 400),
  );
  check(
    "PL-126: помощник вызван с явной подкомандой create и реальными аргументами",
    Array.isArray(helperArgs[0]) &&
      JSON.stringify(helperArgs[0]) ===
        JSON.stringify(["create", "--repo", wtDir, "--task", "pl126 task"]),
    JSON.stringify(helperArgs[0]),
  );
  check(
    "PL-126: при ошибке create очищается созданный worktree",
    helperArgs.some((a) => a[0] === "cleanup" && a.includes("--path") && a.includes(emittedPath)),
    JSON.stringify(helperArgs),
  );
  const skip = recorderArgs.find((a) => a[0] === "--skip");
  check(
    "PL-126: причина пишется в историю через --skip",
    Array.isArray(skip) &&
      skip[1] === "pl126 task" &&
      Buffer.from(skip[2] ?? "", "base64").toString("utf8").includes("PL-126"),
    JSON.stringify(skip),
  );
}

// --- PL-138 / PL-134: репер осиротевших запусков и причина простоя (строковые регрессии) ---
// Реальные kill не нужны: проверяем контракт исходников и сгенерированный обёрткой скрипт.
try {
  const indexSrc = fs.readFileSync(path.resolve("src/index.ts"), "utf8");
  const reaperDiagnosticsSrc = fs.readFileSync(path.resolve("src/core/reaper-diagnostics.ts"), "utf8");
  const reaperSrc = `${indexSrc}\n${reaperDiagnosticsSrc}`;
  const psWrapperSrc = fs.readFileSync(path.resolve("src/core/ps-wrapper.ts"), "utf8");
  const entryAt = indexSrc.indexOf("async function runTaskEntry(");
  const entrySrc = indexSrc.slice(entryAt, entryAt + 8000);
  const reapAt = entrySrc.indexOf("await reapStaleRuns()");
  const isolationAt = entrySrc.indexOf("planRuntimeIsolation({");
  const ensureWrapperAt = entrySrc.indexOf("await ensureWrapper()");
  const runTaskAt = entrySrc.indexOf("scheduler.runTask(");

  check(
    "PL-138: reapStaleRuns() вызывается в начале runTaskEntry до planRuntimeIsolation",
    reapAt >= 0 && isolationAt > reapAt,
    `reapAt=${reapAt}, isolationAt=${isolationAt}`,
  );
  check(
    "ST-128.10: runTaskEntry пересоздаёт run-task.ps1 до запуска задачи",
    ensureWrapperAt > reapAt && runTaskAt > ensureWrapperAt,
    `reapAt=${reapAt}, ensureWrapperAt=${ensureWrapperAt}, runTaskAt=${runTaskAt}`,
  );
  check(
    "PL-138: причина осиротевшего запуска и порог из env присутствуют в исходнике",
    reaperSrc.includes("PL-138: осиротевший запуск") &&
      indexSrc.includes("AGENT_STEWARD_STALE_RUN_LOG_SEC") &&
      indexSrc.includes("resolveTaskLogPath") &&
      indexSrc.includes("fs.stat") &&
      indexSrc.includes("os.hostname()") &&
      (indexSrc.includes('spawnSync("taskkill", ["/F", "/T", "/PID"') ||
        indexSrc.includes('spawnWait("taskkill", ["/F", "/T", "/PID"'))
  );
  check(
    "PL-138: финализация записи и снятие счётчика PL-106 не ниже нуля",
    indexSrc.includes("resolveReaperHookStatuses(rec)") &&
      indexSrc.includes("hookStatuses.preFlightStatus,") &&
      !indexSrc.includes('undefined, "skipped", "skipped")') &&
      reaperSrc.includes("describeStaleRunOutcome(") &&
      reaperSrc.includes("ST-102.1: истёк timeoutSeconds=") &&
      indexSrc.includes("staleDefinition?.worktree ? null : checkoutKeyFor(staleDefinition)") &&
      indexSrc.includes("activeNonIsolatedByCheckout.delete(checkoutKey)")
  );
  check(
    "PL-134: idle-сторож пишет осмысленную причину в маркер вместо \"idle\"",
    psWrapperSrc.includes(
      'PL-134: агент не отвечает (простой $IdleSec с, CPU без изменений)'
    ) &&
      psWrapperSrc.includes("Set-Content -Path $Marker -Value $reason -Encoding UTF8") &&
      !psWrapperSrc.includes('Set-Content -Path $Marker -Value "idle"')
  );
  check(
    "ST-111.2: маркер простоя не утверждает, что лог без изменений (сравнивается только CPU)",
    !psWrapperSrc.includes("лог и CPU без изменений") &&
      psWrapperSrc.includes("CPU без изменений") &&
      psWrapperSrc.includes("ST-111.2")
  );
  check(
    "PL-134: причина из маркера читается в $script:idleReason и пишется в лог",
    psWrapperSrc.includes("$script:idleReason = (Get-Content -LiteralPath $completionMarker -Raw") &&
      psWrapperSrc.includes("PL-134: причина завершения по простою: $script:idleReason") &&
      psWrapperSrc.includes("PL-124: дочерний агент завершён/простаивает") &&
      psWrapperSrc.includes("return 0")
  );
  check(
    "PL-134: причина доходит до сгенерированной PowerShell-обёртки",
    psWrapperScript.includes("PL-134: агент не отвечает") &&
      psWrapperScript.includes("$script:idleReason")
  );
  // P1-SC1: после PL-134 обёртка обязана остановить уцелевших потомков и
  // дождаться их выхода до финализации истории и quality gate.
  const stopAt = psWrapperSrc.indexOf("function Stop-RemainingChildProcesses");
  const callAt = psWrapperSrc.indexOf("Stop-RemainingChildProcesses", stopAt + 1);
  const waitAt = psWrapperSrc.indexOf("Wait-FinalizationSettle -Dir $Workdir", callAt);
  check(
    "P1-SC1: уцелевшие потомки добиваются до финализации истории и гейта",
    stopAt > 0 && callAt > stopAt && waitAt > callAt &&
      psWrapperSrc.includes("AGENT_STEWARD_IDLE_KILL_WAIT_SEC") &&
      psWrapperSrc.includes("taskkill.exe /F /T /PID $targetId"),
    `stop@${stopAt}, call@${callAt}, wait@${waitAt}`
  );
  check(
    "P1-SC1: добивание потомков присутствует в сгенерированной PowerShell-обёртке",
    psWrapperScript.includes("Stop-RemainingChildProcesses") &&
      psWrapperScript.includes("AGENT_STEWARD_IDLE_KILL_WAIT_SEC")
  );
} catch (err) {
  console.log("[diag] PL-138/PL-134 section THREW:", err instanceof Error ? err.stack : String(err));
  check("PL-138/PL-134: секция не выбросила исключение", false, "section threw");
}

// QW-14.2: статические гурды на устаревшие комментарии/логи.
{
  const readSrc = (rel) => fs.readFileSync(new URL("../../" + rel, import.meta.url), "utf8");
  const typesSrc = readSrc("./src/types.ts");
  const dbSrc = readSrc("./src/db/index.ts");
  const indexSrc = readSrc("./src/index.ts");
  const atFallbackSrc = readSrc("./src/core/scheduler/at-fallback.ts");
  const registrySrc = readSrc("./src/core/scheduler/registry.ts");
  check(
    "QW-14.2: комментарий PLUGIN_DIR описывает agent-steward и миграцию",
    typesSrc.includes("opencode\\agent-steward") &&
      typesSrc.includes("migrateLegacyBaseDir") &&
      !typesSrc.includes("как раньше — без миграции"),
  );
  check(
    "QW-14.2: сообщение БД требует Node 22.22+ (как в engines)",
    dbSrc.includes("Node.js 22.22+") &&
      !dbSrc.includes("26.4+"),
  );
  check(
    "QW-14.2: create_task больше не логирует весь input с промптом",
    !indexSrc.includes("[agent-steward] create_task input:"),
  );
  check(
    "QW-14.2: prune fallback сохраняет реестр через transact под локом",
    atFallbackSrc.includes("registry.transact(async (entries)") &&
      registrySrc.includes("transact<T>(fn:"),
  );
}

// QA-ERROR-STREAK: терминальная серия ошибок снимает задачу с расписания.
{
  check(
    "QA-ERROR-STREAK: порог по умолчанию — 3 подряд ошибки",
    DEFAULT_ERROR_STREAK_PAUSE === 3 &&
      !shouldPauseAfterConsecutiveErrors(2) &&
      shouldPauseAfterConsecutiveErrors(3)
  );
  check(
    "QA-ERROR-STREAK: порог 0 отключает авто-паузу",
    !shouldPauseAfterConsecutiveErrors(50, 0) &&
      shouldPauseAfterConsecutiveErrors(1, 1)
  );
  const recorder = fs.readFileSync(new URL("../../dist/core/record-history.js", import.meta.url), "utf8");
  check(
    "QA-ERROR-STREAK: рекордер считает серию и паузит только без retries",
    recorder.includes("SELECT status FROM history") &&
      recorder.includes("shouldPauseAfterConsecutiveErrors(streak, threshold)") &&
      recorder.includes("!retryScheduled && shouldPauseAfterConsecutiveErrors") &&
      recorder.includes("error.auto_pause")
  );
}

// --- ST-79.2: terminating-ошибка до основного try финализирует run сразу ---
// Живой дефект: `Error formatting a string` в зоне подготовки оставлял запись
// `running` до PL-138 (~180 с). Trap после --start обязан позвать --finish.
try {
  check(
    "ST-79.2: trap объявлен после --start и до основного try",
    psWrapperScript.includes("ST-79.2: ошибка подготовки/обёртки до ответа модели") &&
      psWrapperScript.indexOf("trap {") > psWrapperScript.indexOf('--start "$TaskName"') &&
      psWrapperScript.indexOf("trap {") < psWrapperScript.indexOf("function Invoke-ChildWithArgs")
  );
  check(
    "ST-79.2: trap передаёт --finish со статусом error и текстом ошибки",
    psWrapperScript.includes('--finish "$script:runId" "$TaskName" "error" $fatalDurationMs "$fatalText"')
  );

  const st79Dir = path.join(tempRoot, "st792");
  fs.mkdirSync(st79Dir, { recursive: true });
  const st79Log = path.join(st79Dir, "run.log");
  const st79Calls = path.join(st79Dir, "recorder-calls.txt");
  const st79FakeRecorder = path.join(st79Dir, "fake-record-history.cjs");
  fs.writeFileSync(
    st79FakeRecorder,
    [
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2);",
      `fs.appendFileSync(${JSON.stringify(st79Calls)}, JSON.stringify(args) + "\\n", "utf8");`,
      'if (args[0] === "--start") process.stdout.write("st79-run\\n");',
      "",
    ].join("\r\n"),
    "utf8",
  );
  const st79Cmd = await writeWrapperCmd(
    "st792-probe",
    "st792 task",
    path.join(st79Dir, "prompt.txt"),
    60,
    path.join(st79Dir, "lock"),
    st79Dir,
    st79Log,
    st79FakeRecorder,
  );
  const st79CmdText = fs.readFileSync(st79Cmd, "utf8");
  const ps1Match = /-File "([^"]+run-task\.ps1)"/.exec(st79CmdText);
  check("ST-79.2: .cmd ссылается на run-task.ps1", Boolean(ps1Match), String(ps1Match));
  if (ps1Match) {
    const originalPs1 = ps1Match[1];
    const injectedPs1 = path.join(st79Dir, "run-task-st792.ps1");
    const ps1Text = fs.readFileSync(originalPs1, "utf8");
    const injectAt = ps1Text.indexOf("# QA-D316-4: маркеры PowerShell-тела");
    check("ST-79.2: точка вставки после trap найдена", injectAt > 0, `at=${injectAt}`);
    fs.writeFileSync(
      injectedPs1,
      ps1Text.slice(0, injectAt) + 'throw "ST79-PREP-FAIL"\r\n' + ps1Text.slice(injectAt),
      "utf8",
    );
    const injectedCmd = path.join(st79Dir, "st792-injected.cmd");
    fs.writeFileSync(injectedCmd, st79CmdText.replace(originalPs1, injectedPs1), "utf8");
    const started = Date.now();
    const st79Run = spawnSync("cmd.exe", ["/c", injectedCmd], {
      encoding: "utf8",
      timeout: 120000,
      windowsHide: true,
      cwd: st79Dir,
    });
    const elapsedMs = Date.now() - started;
    const calls = fs.existsSync(st79Calls)
      ? fs
          .readFileSync(st79Calls, "utf8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
    const finish = calls.find((a) => a[0] === "--finish");
    check(
      "ST-79.2: ошибка подготовки финализируется сразу, а не через PL-138",
      st79Run.status === 1 && elapsedMs < 60000,
      `status=${st79Run.status}, elapsedMs=${elapsedMs}`
    );
    check(
      "ST-79.2: --finish пишет статус error и исходный текст ошибки",
      Array.isArray(finish) &&
        finish[1] === "st79-run" &&
        finish[3] === "error" &&
        String(finish[5] ?? "").includes("ST79-PREP-FAIL") &&
        Number(finish[4]) < 60000,
      JSON.stringify(finish)
    );
    check(
      "ST-79.2: лог содержит ST-79.2 и текст terminating-ошибки",
      fs.existsSync(st79Log) &&
        fs.readFileSync(st79Log, "utf8").includes("ST-79.2") &&
        fs.readFileSync(st79Log, "utf8").includes("ST79-PREP-FAIL")
    );
  }
} catch (err) {
  console.log("[diag] ST-79.2 section THREW:", err instanceof Error ? err.stack : String(err));
  check("ST-79.2: секция не выбросила исключение", false, "section threw");
}

// ST-101.3: регрессия на все режимы отказа делегирования. Фейковые логи
// обёртки проходят тот же путь detect -> verdict, что и живой субагент, а
// итоговая причина проверяется единой таксономией ST-101.2. ST-80.2
// (детерминизм под параллельной нагрузкой) здесь не дублируется.
{
  const {
    detectSilentDelegationDrop,
    detectMetaAnswer,
    resolveWrapperRecordVerdict,
  } = await import("../../dist/core/ps-wrapper.js");
  const {
    classifyDelegationFailure,
    verifyDelegationReport,
    planDelegationFallback,
    positiveControlHint,
    planAnswerExpectFallback,
    planCloudFallback,
  } = await import("../../dist/delegation-contract.js");
  const { recordRun } = await import("../../dist/db/history-repo.js");
  const { loadHistory } = await import("../../dist/history.js");

  const fakeSubagent = (log, extra = {}) => {
    const silentDelegation = detectSilentDelegationDrop(log) ?? undefined;
    const metaAnswer = silentDelegation
      ? undefined
      : detectMetaAnswer(log) ?? undefined;
    const verdict = resolveWrapperRecordVerdict({
      timedOut: false,
      exitCode: 0,
      gatePassed: true,
      gateEvaluated: false,
      silentDelegation,
      metaAnswer,
      ...extra,
    });
    return {
      verdict,
      failure: classifyDelegationFailure(verdict.reason, {
        model: "ollama/qwen3-light:latest",
        owner: "ST101-FAKE",
      }),
    };
  };

  const empty = fakeSubagent(
    "=== Run started 1 ===\ncompleted without a text response"
  );
  check(
    "ST-101.3: пустой completed субагента -> partial/empty-completed",
    empty.verdict.status === "partial" &&
      empty.failure?.reason === "empty-completed",
    empty
  );

  const truncated = fakeSubagent(
    "=== Run started 2 ===\nResponse still truncated after two output token limit continuations"
  );
  check(
    "ST-101.3: обрыв по токенам -> partial/token-truncation",
    truncated.verdict.status === "partial" &&
      truncated.failure?.reason === "token-truncation",
    truncated
  );

  const offTopic = fakeSubagent("I'm ready to help");
  check(
    "ST-101.3: off-topic без чтения файла -> partial/off-topic",
    offTopic.verdict.status === "partial" &&
      offTopic.failure?.reason === "off-topic",
    offTopic
  );

  const stalled = fakeSubagent("=== Run started 3 ===\nno progress", {
    stallDetected: true,
  });
  check(
    "ST-101.3: stall -> partial/stall без ложного success",
    stalled.verdict.status === "partial" &&
      stalled.failure?.reason === "stall",
    stalled
  );

  const validReport = [
    "FINDING 1: BASE=https://deadsno.github.io/agent-steward/",
    "VERDICT: PASS",
    "READ: evidence.txt",
    "BASE: https://deadsno.github.io/agent-steward/",
  ].join("\n");
  const positive = verifyDelegationReport(validReport, {
    requiredKeys: ["BASE"],
  });
  check(
    "ST-101.3: positive control — валидный отчёт принимается",
    positive.valid && positive.findings.length === 1 && positive.verdict === "PASS",
    positive
  );

  // ST-101.5: run 1049 закрылся success с ответом «input ... incomplete or
  // unclear» без FINDING/VERDICT/READ. Такая фраза — meta-ответ, а не работа.
  const inputUnclear = fakeSubagent(
    'The input "@3@" appears to be incomplete or unclear. Could you please provide more context or clarify what you would like me to do with it?'
  );
  check(
    "ST-101.5: meta-ответ input unclear -> partial/off-topic",
    inputUnclear.verdict.status === "partial" &&
      inputUnclear.failure?.reason === "off-topic",
    inputUnclear
  );

  const inputUnclearRu = fakeSubagent(
    "Входные данные неполные: уточните, пожалуйста, что нужно сделать."
  );
  check(
    "ST-101.5: русский meta-ответ про неполный ввод -> partial/off-topic",
    inputUnclearRu.verdict.status === "partial" &&
      inputUnclearRu.failure?.reason === "off-topic",
    inputUnclearRu
  );

  const reportWinsLog = [
    'The input "@3@" appears to be incomplete or unclear.',
    ...validReport.split("\n"),
  ].join("\n");
  const reportWins = fakeSubagent(reportWinsLog);
  check(
    "ST-101.5: полный отчёт FINDING/VERDICT/READ сильнее meta-фразы",
    detectMetaAnswer(reportWinsLog) === null &&
      reportWins.verdict.status === "success",
    reportWins
  );

  // ST-101.5.1: живой лог 1181 закрылся success, потому что служебные строки
  // начинаются с '[' — они не отсекались, joined-ответ стал длиннее 400 и
  // детектор meta-ответа молча возвращал null. Воспроизводим формат лога
  // обёртки, а не синтетический голый ответ модели.
  const realisticLog = [
    "[2026-12-04 11:59:55] [stage:run][run:1181] Ожидание ответа модели: opencode/hy4-flash-free",
    "The input appears to be incomplete or unclear. Could you please provide more context?",
    "[2026-12-04 12:00:08] [stage:run][run:1181] Ответ модели получен: код=0",
    "[worktree] Не удалось удалить worktree: EBUSY: resource busy or locked",
  ].join("\n");
  const realistic = fakeSubagent(realisticLog);
  check(
    "ST-101.5.1: служебные строки [timestamp]/[worktree] не глушат meta-ответ",
    detectMetaAnswer(realisticLog) !== null &&
      realistic.verdict.status === "partial" &&
      realistic.failure?.reason === "off-topic",
    { detected: detectMetaAnswer(realisticLog), ...realistic }
  );
  const realisticWithReport = [
    realisticLog.split("\n")[0],
    realisticLog.split("\n")[1],
    ...validReport.split("\n"),
    realisticLog.split("\n")[3],
  ].join("\n");
  const realisticReportWins = fakeSubagent(realisticWithReport);
  check(
    "ST-101.5.1: полный отчёт в живом логе всё равно сильнее meta-фразы",
    detectMetaAnswer(realisticWithReport) === null &&
      realisticReportWins.verdict.status === "success",
    realisticReportWins
  );

  const runId = recordRun(
    "ST101-HIST",
    "partial",
    new Date().toISOString(),
    1200,
    "ST-65.29: субагент не вернул текстовый отчёт (completed without a text response); делегирование не засчитано",
    null,
    12,
    0,
    "ollama/qwen3-light:latest"
  );
  const history = await loadHistory("ST101-HIST", 5);
  check(
    "ST-101.3: partial-причина видна в истории как delegationFailure",
    history.some(
      (record) =>
        record.taskName === "ST101-HIST" &&
        record.status === "partial" &&
        record.delegationFailure?.reason === "empty-completed" &&
        record.delegationFailure.model === "ollama/qwen3-light:latest" &&
        record.delegationFailure.owner === "ST101-HIST"
    ),
    { runId, history: history[0] }
  );

  const plan = planDelegationFallback(empty.failure);
  const redone =
    plan?.action === "redo-in-main"
      ? verifyDelegationReport(validReport, { requiredKeys: ["BASE"] })
      : null;
  check(
    "ST-101.3: fallback переделывает работу в основном агенте",
    plan?.action === "redo-in-main" && redone?.valid === true,
    { plan, redone }
  );

  const recordHistorySource = fs.readFileSync(
    path.resolve("src/core/record-history.ts"),
    "utf8"
  );
  const indexSource = fs.readFileSync(path.resolve("src/index.ts"), "utf8");
  // ST-88.1: поля ответа run_task_now переехали в startedRunFields
  // (src/core/scheduler/run-now.ts) — гейт читает оба исходника.
  const runNowSource = fs.readFileSync(
    path.resolve("src/core/scheduler/run-now.ts"),
    "utf8"
  );
  const handlerSources = indexSource + runNowSource;
  check(
    "ST-101.3: отказ аннотируется на обеих ветках финализации и виден в run_task_now",
    (recordHistorySource.match(/annotateDelegationFailure\(error/g) || [])
      .length >= 2 &&
      handlerSources.includes("fields.delegationFailure = runInfo.delegationFailure") &&
      handlerSources.includes(
        "fields.delegationFallback = planDelegationFallback(runInfo.delegationFailure)"
      )
  );
  check(
    "ST-116.4: обе ветки финализации передают exitCode и stderr в delegationFailure",
    (recordHistorySource.match(/exitCode: delegationDiagnostics\.exitCode/g) || []).length >= 2 &&
      (recordHistorySource.match(/stderr: delegationDiagnostics\.stderr/g) || []).length >= 2 &&
      recordHistorySource.includes("extractDelegationLogDiagnostics")
  );

  // ST-125.2: контракт объявлен в delegation-contract.ts и цитируется всеми
  // подсказками; старые усечённые «FINDING:/VERDICT:» не должны остаться.
  const psWrapperSource = fs.readFileSync(path.resolve("src/core/ps-wrapper.ts"), "utf8");
  check(
    "ST-101.5: PowerShell-обёртка ловит input unclear и уважает полный отчёт",
    psWrapperSource.includes("(?:input|request|task|prompt|message)") &&
      psWrapperSource.includes("$hasReport") &&
      psWrapperSource.includes("неполн") &&
      psWrapperSource.includes("уточните") &&
      psWrapperSource.includes("stage|worktree|policy|gate")
  );
  const skillSource = fs.readFileSync(path.resolve("src/skill.ts"), "utf8");
  const dryRunSource = fs.readFileSync(path.resolve("src/core/dry-run.ts"), "utf8");
  const contractSource = fs.readFileSync(path.resolve("src/delegation-contract.ts"), "utf8");
  const skillMarkdown = fs.readFileSync(
    path.resolve("skills/scheduled-job-best-practices/SKILL.md"),
    "utf8"
  );
  const canonical =
    "FINDING: 1..N, VERDICT: PASS|FAIL|PARTIAL, READ: <paths>";
  check(
    "ST-125.2: structured-output контракт объявлен один раз и цитируется всеми подсказками",
    (contractSource.match(new RegExp(canonical.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) || [])
      .length === 1 &&
      (psWrapperSource.match(/\$\{STRUCTURED_OUTPUT_CONTRACT\}/g) || []).length >= 2 &&
      psWrapperSource.includes("structuredOutputHint()") &&
      skillSource.includes("STRUCTURED_OUTPUT_CONTRACT") &&
      dryRunSource.includes("STRUCTURED_OUTPUT_CONTRACT") &&
      skillMarkdown.includes(canonical) &&
      !psWrapperSource.includes("FINDING:/VERDICT:") &&
      !dryRunSource.includes("FINDING:/VERDICT:")
  );

  // WAVE-2c ST-114.1/ST-116.1/ST-116.2/ST-109.1: один файловый контракт
  // для субагента, локальной модели и OS-раннера. Проверяем и чистую функцию,
  // и реальный CLI quality gate — machine-readable отчёт не может опираться
  // только на текст ответа модели.
  const {
    delegationGateCommand,
    resolveDelegationReportPath,
    verifyDelegationReportArtifact,
  } = await import("../../dist/core/delegation-report.js");
  const { parseDelegationGateArgv } = await import("../../dist/delegation-gate.js");
  const {
    DELEGATION_CONTINUATION_LIMIT,
    DELEGATION_REPORT_ENV,
    DEFAULT_DELEGATION_REPORT_FILE,
    MAX_DELEGATION_FINDINGS,
    MAX_FINDING_LINE_CHARS,
    delegationReportHint,
  } = await import("../../dist/delegation-contract.js");

  const gateDir = fs.mkdtempSync(path.join(tempRoot, "w2c-delegation-gate-"));
  const evidenceFile = path.join(gateDir, "evidence.txt");
  fs.writeFileSync(evidenceFile, "evidence for READ", "utf8");
  const gateReportPath = path.join(gateDir, DEFAULT_DELEGATION_REPORT_FILE);
  const writeGateReport = (content, file = gateReportPath) => {
    fs.writeFileSync(file, content, "utf8");
    return file;
  };
  const validGateReport = [
    "FINDING 1: BASE=https://deadsno.github.io/agent-steward/",
    "FINDING 2: ST-129.10 verdicts match",
    "VERDICT: PASS",
    "READ: evidence.txt",
    "BASE: https://deadsno.github.io/agent-steward/",
  ].join("\n");
  writeGateReport(validGateReport);

  const explicitPath = resolveDelegationReportPath({ reportPath: "explicit.txt", cwd: gateDir });
  const envPath = resolveDelegationReportPath({
    env: { [DELEGATION_REPORT_ENV]: "from-env.txt" },
    cwd: gateDir,
  });
  const defaultPath = resolveDelegationReportPath({ cwd: gateDir });
  check(
    "W2C-114.1: путь отчёта explicit → env → default и команда гейта",
    explicitPath === path.join(gateDir, "explicit.txt") &&
      envPath === path.join(gateDir, "from-env.txt") &&
      defaultPath === gateReportPath &&
      delegationGateCommand("r.txt") === 'node dist/delegation-gate.js --file "r.txt"',
    { explicitPath, envPath, defaultPath }
  );

  const hintText = delegationReportHint(gateReportPath);
  check(
    "W2C-114.1: подсказка объявляет общий файловый контракт и лимиты",
    hintText.includes(gateReportPath) &&
      hintText.includes("node dist/delegation-gate.js --file") &&
      hintText.includes(`not more than ${MAX_DELEGATION_FINDINGS} FINDING lines`) &&
      hintText.includes(`one finding per line (≤${MAX_FINDING_LINE_CHARS} chars)`),
    hintText
  );

  const gateOk = verifyDelegationReportArtifact({
    reportPath: gateReportPath,
    cwd: gateDir,
    requiredKeys: ["BASE"],
    expectedTokens: ["ST-129.10"],
  });
  check(
    "W2C-116.2: валидный файловый отчёт проходит machine-readable гейт",
    gateOk.ok && gateOk.codes.length === 0 && gateOk.report?.verdict === "PASS",
    gateOk
  );

  // CR-31: рекордер восстанавливает отсутствующий файл отчёта из транскрипта
  // сессии, если локальная модель ответила по контракту, но не вызвала write
  // (runs1309/1310). Принимается только кандидат, прошедший полную проверку.
  const { recoverDelegationReportArtifact } = await import("../../dist/core/delegation-report.js");
  const { extractOpencodeExportAssistantTexts } = await import("../../dist/invokers/usage-parser.js");
  const exportFixture = JSON.stringify({
    info: { id: "ses_cr31" },
    messages: [
      { type: "user", parts: [{ type: "text", text: "проверь CR-31" }] },
      {
        type: "assistant",
        parts: [{ type: "text", text: "FINDING 1: гейт на месте\nVERDICT: PASS\nREAD: evidence.txt" }],
      },
      { role: "assistant", content: "FINDING 2: второй ответ\nVERDICT: FAIL\nREAD: evidence.txt" },
    ],
  });
  const assistantTexts = extractOpencodeExportAssistantTexts(exportFixture);
  check(
    "CR-31: extractor собирает тексты ассистента по порядку",
    assistantTexts.length === 2 && assistantTexts[0].includes("FINDING 1") && assistantTexts[1].includes("FINDING 2"),
    assistantTexts
  );
  const recoveredTarget = path.join(gateDir, "recovered.txt");
  const recovered = recoverDelegationReportArtifact({
    reportPath: recoveredTarget,
    cwd: gateDir,
    candidates: ["мусор без контракта", assistantTexts[0]],
  });
  check(
    "CR-31: валидный кандидат восстанавливает файл отчёта",
    recovered.recovered && fs.existsSync(recoveredTarget),
    recovered
  );
  const recoveredGate = verifyDelegationReportArtifact({ reportPath: recoveredTarget, cwd: gateDir });
  check("CR-31: восстановленный файл проходит machine-readable гейт", recoveredGate.ok, recoveredGate);
  const invalidTarget = path.join(gateDir, "cr31-invalid.txt");
  const notRecovered = recoverDelegationReportArtifact({
    reportPath: invalidTarget,
    cwd: gateDir,
    candidates: ["FINDING 1: нет вердикта и списка чтения"],
  });
  check(
    "CR-31: невалидный кандидат не создаёт файл",
    !notRecovered.recovered && !fs.existsSync(invalidTarget),
    notRecovered
  );
  const readMissingTarget = path.join(gateDir, "cr31-read-missing.txt");
  const readMissingRecovered = recoverDelegationReportArtifact({
    reportPath: readMissingTarget,
    cwd: gateDir,
    candidates: ["FINDING 1: читал несуществующий файл\nVERDICT: PASS\nREAD: no-such-file-cr31.md"],
  });
  check(
    "CR-31: READ-путь отсутствует — восстановленный файл гейт отклоняет и удаляет",
    !readMissingRecovered.recovered && !fs.existsSync(readMissingTarget),
    readMissingRecovered
  );

  // CR-9: форма без значений пропускала PASS с неверными числами (проба L1:
  // «1 tool / 0 RPC» при реальных 34/63). --expect задаёт машинные значения.
  const countedPath = writeGateReport(
    [
      "FINDING 1: tools counted by model",
      "VERDICT: PASS",
      "READ: evidence.txt",
      "TOOLS: 34",
      "RPC: 63",
    ].join("\n"),
    path.join(gateDir, "counted.txt"),
  );
  const countedOk = verifyDelegationReportArtifact({
    reportPath: countedPath,
    cwd: gateDir,
    expectedValues: { TOOLS: "34", RPC: "63" },
  });
  check(
    "CR-9: отчёт с верными счётными значениями проходит --expect",
    countedOk.ok && countedOk.report?.keyValues?.TOOLS === "34",
    countedOk
  );

  const wrongCountPath = writeGateReport(
    [
      "FINDING 1: 1 tool registered in createToolHandlers; 0 methods in SchedulerRpc.methods",
      "VERDICT: PASS",
      "READ: evidence.txt",
      "TOOLS: 1",
      "RPC: 0",
    ].join("\n"),
    path.join(gateDir, "wrong-count.txt"),
  );
  const wrongCount = verifyDelegationReportArtifact({
    reportPath: wrongCountPath,
    cwd: gateDir,
    expectedValues: { TOOLS: "34", RPC: "63" },
  });
  check(
    "CR-9: PASS по форме при неверных числах отклоняется value-mismatch",
    !wrongCount.ok &&
      wrongCount.codes.includes("value-mismatch") &&
      wrongCount.report?.valueMismatches?.length === 2,
    wrongCount
  );

  const missingValue = verifyDelegationReportArtifact({
    reportPath: countedPath,
    cwd: gateDir,
    expectedValues: { SCHEMA: "19" },
  });
  check(
    "CR-9: отсутствующий счётный ключ — mismatch <missing>, не молчаливый PASS",
    !missingValue.ok &&
      missingValue.report?.valueMismatches?.[0]?.includes('SCHEMA: expected "19", got <missing>') === true,
    missingValue
  );

  const expectArgv = parseDelegationGateArgv(["--expect", "TOOLS=34", "--expect", "RPC=63"]);
  check(
    "CR-9: CLI --expect KEY=VALUE парсится в expectedValues",
    expectArgv.expectedValues.TOOLS === "34" && expectArgv.expectedValues.RPC === "63",
    expectArgv
  );

  const gateMissing = verifyDelegationReportArtifact({
    reportPath: path.join(gateDir, "missing.txt"),
    cwd: gateDir,
  });
  check(
    "W2C-116.1: отсутствующий файл отчёта → artifact-missing/ST-65.32",
    !gateMissing.ok &&
      !gateMissing.exists &&
      gateMissing.codes.includes("artifact-missing") &&
      gateMissing.reasons.some((reason) => reason.includes("ST-65.32")),
    gateMissing
  );

  const gateEmpty = verifyDelegationReportArtifact({
    reportPath: writeGateReport("", path.join(gateDir, "empty.txt")),
    cwd: gateDir,
  });
  check(
    "W2C-116.1: пустой файл → empty-completed, а не success",
    !gateEmpty.ok && gateEmpty.codes.includes("empty-completed"),
    gateEmpty
  );

  const gateTruncated = verifyDelegationReportArtifact({
    reportPath: writeGateReport(
      `${validGateReport}\nResponse still truncated after two output token limit continuations`,
      path.join(gateDir, "truncated.txt")
    ),
    cwd: gateDir,
  });
  check(
    "W2C-109.1: truncation после двух continuation → token-truncation",
    !gateTruncated.ok &&
      gateTruncated.codes.includes("token-truncation") &&
      gateTruncated.reasons.some((reason) => reason.includes(String(DELEGATION_CONTINUATION_LIMIT))),
    gateTruncated
  );

  const tooManyFindings = [
    ...Array.from({ length: MAX_DELEGATION_FINDINGS + 1 }, (_, i) => `FINDING ${i + 1}: item ${i + 1}`),
    "VERDICT: PASS",
    "READ: evidence.txt",
  ].join("\n");
  const gateTooMany = verifyDelegationReportArtifact({
    reportPath: writeGateReport(tooManyFindings, path.join(gateDir, "too-many.txt")),
    cwd: gateDir,
  });
  check(
    "W2C-109.1: больше 20 finding → жёсткий лимит",
    !gateTooMany.ok &&
      gateTooMany.codes.includes("limit") &&
      gateTooMany.reasons.some((reason) => reason.includes(String(MAX_DELEGATION_FINDINGS))),
    gateTooMany
  );

  const gateLongLine = verifyDelegationReportArtifact({
    reportPath: writeGateReport(
      `FINDING 1: ${"x".repeat(MAX_FINDING_LINE_CHARS + 1)}\nVERDICT: PASS\nREAD: evidence.txt`,
      path.join(gateDir, "long-line.txt")
    ),
    cwd: gateDir,
  });
  check(
    "W2C-109.1: строка finding длиннее 240 символов → limit",
    !gateLongLine.ok &&
      gateLongLine.codes.includes("limit") &&
      gateLongLine.reasons.some((reason) => reason.includes("240")),
    gateLongLine
  );

  const gateTwoInOne = verifyDelegationReportArtifact({
    reportPath: writeGateReport(
      "FINDING 1: first FINDING 2: second\nVERDICT: PASS\nREAD: evidence.txt",
      path.join(gateDir, "two-in-one.txt")
    ),
    cwd: gateDir,
  });
  check(
    "W2C-109.1: несколько finding в одной строке → limit",
    !gateTwoInOne.ok &&
      gateTwoInOne.codes.includes("limit") &&
      gateTwoInOne.reasons.some((reason) => reason.includes("одна строка на finding")),
    gateTwoInOne
  );

  const gateTwoVerdicts = verifyDelegationReportArtifact({
    reportPath: writeGateReport(
      "FINDING 1: one\nVERDICT: PASS\nVERDICT: FAIL\nREAD: evidence.txt",
      path.join(gateDir, "two-verdicts.txt")
    ),
    cwd: gateDir,
  });
  check(
    "W2C-101.1: ровно один VERDICT — второй VERDICT ломает схему",
    !gateTwoVerdicts.ok && gateTwoVerdicts.codes.includes("schema"),
    gateTwoVerdicts
  );

  const gateReadMissing = verifyDelegationReportArtifact({
    reportPath: writeGateReport(
      "FINDING 1: one\nVERDICT: PASS\nREAD: missing-evidence.txt",
      path.join(gateDir, "read-missing.txt")
    ),
    cwd: gateDir,
  });
  check(
    "W2C-116.1: несуществующий READ-путь → read-missing",
    !gateReadMissing.ok && gateReadMissing.codes.includes("read-missing"),
    gateReadMissing
  );

  const gateMissingKey = verifyDelegationReportArtifact({
    reportPath: gateReportPath,
    cwd: gateDir,
    requiredKeys: ["MISSING_KEY"],
  });
  const gateOffTopic = verifyDelegationReportArtifact({
    reportPath: gateReportPath,
    cwd: gateDir,
    expectedTokens: ["NOT-PRESENT"],
  });
  check(
    "W2C-116.2: обязательные ключи и релевантность проверяются гейтом",
    gateMissingKey.codes.includes("schema") &&
      gateMissingKey.reasons.some((reason) => reason.includes("MISSING_KEY")) &&
      gateOffTopic.codes.includes("schema") &&
      gateOffTopic.reasons.some((reason) => reason.includes("ST-63.6")),
    { gateMissingKey, gateOffTopic }
  );

  const cli = path.resolve("dist/delegation-gate.js");
  const cliPass = spawnSync(
    process.execPath,
    [cli, "--file", gateReportPath, "--cwd", gateDir, "--required-key", "BASE", "--expected-token", "ST-129.10"],
    { cwd: path.resolve("."), encoding: "utf8" }
  );
  const cliFail = spawnSync(
    process.execPath,
    [cli, "--file", path.join(gateDir, "missing.txt"), "--cwd", gateDir],
    { cwd: path.resolve("."), encoding: "utf8" }
  );
  const cliHelp = spawnSync(process.execPath, [cli, "--help"], {
    cwd: path.resolve("."),
    encoding: "utf8",
  });
  check(
    "W2C-116.2: CLI quality gate — PASS=0, FAIL=1, --help печатает контракт",
    cliPass.status === 0 &&
      cliPass.stdout.includes("Delegation report gate: PASS") &&
      cliFail.status === 1 &&
      cliFail.stdout.includes("Delegation report gate: FAIL") &&
      cliHelp.status === 0 &&
      cliHelp.stdout.includes("Contract:"),
    { cliPass, cliFail, cliHelp }
  );
  const parsedArgv = parseDelegationGateArgv([
    "-f", "a.txt", "--cwd", "d", "--required-key", "K", "--expected-token", "T", "-h",
  ]);
  check(
    "W2C-116.2: CLI аргументы --file/-f/--required-key/--expected-token",
    parsedArgv.file === "a.txt" &&
      parsedArgv.cwd === "d" &&
      parsedArgv.requiredKeys.join(",") === "K" &&
      parsedArgv.expectedTokens.join(",") === "T" &&
      parsedArgv.help,
    parsedArgv
  );

  const truncationFailure = classifyDelegationFailure(
    "Response still truncated after two output token limit continuations",
    { model: "ollama/qwen3-light:latest", owner: "W2C-TRUNC" }
  );
  const truncationFallback = planDelegationFallback(truncationFailure);
  check(
    "W2C-109.1: truncation → redo-in-main без повторных continuation",
    truncationFailure?.reason === "token-truncation" &&
      truncationFallback?.action === "redo-in-main" &&
      truncationFallback.instruction.includes(`после ${DELEGATION_CONTINUATION_LIMIT} обрывов`) &&
      truncationFallback.instruction.includes("основном агенте") &&
      truncationFallback.instruction.includes(DEFAULT_DELEGATION_REPORT_FILE) &&
      truncationFallback.instruction.includes("node dist/delegation-gate.js"),
    { truncationFailure, truncationFallback }
  );

  check(
    "W2C-116.1: причина silent drop требует файл отчёта, лимит и автоповтор",
    empty.verdict.reason.includes("обязательный файл отчёта") &&
      truncated.verdict.reason.includes("обязательный файл отчёта") &&
      truncated.verdict.reason.includes(`не более ${MAX_DELEGATION_FINDINGS} finding`) &&
      psWrapperSource.includes("обязательный файл отчёта") &&
      psWrapperSource.includes("автоповтор в основном агенте"),
    { emptyReason: empty.verdict.reason, truncatedReason: truncated.verdict.reason }
  );

  // ST-105.1: транспортный отказ больше не переделегируется — REFUSE retry.
  const transportFailure = classifyDelegationFailure("ECONNREFUSED 127.0.0.1:11434", {
    model: "ollama/qwen3-light:latest",
    owner: "W2C-TRANSPORT",
  });
  const transportFallback = planDelegationFallback(transportFailure);
  check(
    "ST-105.1: transport → redo-in-main, а не retry-transport/второй субагент",
    transportFailure?.reason === "transport" &&
      transportFallback?.action === "redo-in-main" &&
      transportFallback.instruction.includes("REFUSE retry") &&
      transportFallback.instruction.includes("curl") &&
      transportFallback.instruction.includes("ollama ps") &&
      !/повторить делегирование/i.test(transportFallback.instruction),
    { transportFailure, transportFallback }
  );

  // ST-104.2: off-topic + точный answerExpect → positive control + cloud fallback.
  const offTopicFailure = classifyDelegationFailure("ST-63.6: ответ не подтверждён content gate", {
    model: "ollama/qwen3-light:latest",
    owner: "W2C-ANSWER",
  });
  const exactAnswer = "BASE=https://deadsno.github.io/agent-steward/";
  const answerExpectFallback = planAnswerExpectFallback(offTopicFailure, exactAnswer);
  check(
    "ST-104.2: positiveControlHint содержит answerExpect и known-good пример",
    positiveControlHint(exactAnswer).includes(exactAnswer) &&
      /positive control/i.test(positiveControlHint(exactAnswer)) &&
      /cloud/i.test(positiveControlHint("")),
    positiveControlHint(exactAnswer)
  );
  check(
    "ST-104.2: off-topic с точным answerExpect даёт positive control + cloud fallback",
    offTopicFailure?.reason === "off-topic" &&
      answerExpectFallback?.action === "redo-in-main" &&
      answerExpectFallback.instruction.includes("positive control") &&
      answerExpectFallback.instruction.includes("cloud fallback") &&
      answerExpectFallback.instruction.includes(exactAnswer),
    { offTopicFailure, answerExpectFallback }
  );
  check(
    "ST-104.2: без answerExpect off-topic остаётся обычным redo-in-main",
    planAnswerExpectFallback(offTopicFailure)?.instruction.includes("positive control") !== true,
    planAnswerExpectFallback(offTopicFailure)
  );

  // ST-112.3: stall/timeout с 0 токенов и точным answerExpect → cloud fallback.
  const zeroTokenFailure = classifyDelegationFailure("stall: 0 tokens", {
    model: "ollama/qwen3-light:latest",
    owner: "W2C-STALL",
  });
  const cloudFallback = planCloudFallback("stall", exactAnswer);
  const timeoutCloudFallback = planCloudFallback("timeout", exactAnswer);
  check(
    "ST-112.3: stall/timeout → redo-in-main + cloud-модель + точный answerExpect",
    zeroTokenFailure?.reason === "stall" &&
      cloudFallback.action === "redo-in-main" &&
      cloudFallback.instruction.includes("cloud") &&
      cloudFallback.instruction.includes("0 токенов") &&
      cloudFallback.instruction.includes(exactAnswer) &&
      timeoutCloudFallback.reason === "timeout" &&
      planCloudFallback("unknown-reason").reason === "stall",
    { zeroTokenFailure, cloudFallback, timeoutCloudFallback }
  );
}

// --- QW-6: sandbox gate + chaos helpers (детерминированные, без daemon) ---
try {
  const { executeInSandbox, buildSandboxVolumes, normalizeDockerSandbox } = await import(
    "../../dist/core/runner-docker.js"
  );
  const {
    createMockQualityGateFailure,
    mockQualityGateFailure,
    computeChaosRecoveryRate,
    verifyChaosRecovery,
  } = await import("../../dist/core/execution.js");

  const sandboxDeps = { env: { PATH: fakeBin }, exists: () => true, dockerBinary: "docker" };
  let captured;
  const sandboxResult = await executeInSandbox(
    { command: "npm", args: ["test"], workdir: "/work" },
    {
      image: "alpine:3.20",
      sandbox: { writablePaths: ["/work"], readOnlyPaths: ["/etc/hosts"] },
      deps: sandboxDeps,
      invoke: async (command, args) => {
        captured = { command, args: [...args] };
        return { exitCode: 0, stdout: "ok" };
      },
    },
  );
  check(
    "QW-6/SE-1.1: executeInSandbox — жёсткий профиль и volumes через fake invoke",
    sandboxResult.exitCode === 0 &&
      captured?.command === "docker" &&
      captured.args.includes("--network=none") &&
      captured.args.includes("--read-only") &&
      captured.args.includes("--cap-drop=ALL") &&
      captured.args.includes("-v") &&
      captured.args.includes("/work:/work") &&
      captured.args.includes("/etc/hosts:/etc/hosts:ro"),
    JSON.stringify(captured),
  );
  check(
    "QW-6/SE-1.1: buildSandboxVolumes — rw/ro монтирования",
    JSON.stringify(buildSandboxVolumes({ writablePaths: ["/a"], readOnlyPaths: ["/b"] })) ===
      JSON.stringify(["/a:/a", "/b:/b:ro"]),
  );
  let domainThrew = false;
  try {
    await executeInSandbox(
      { command: "echo" },
      { image: "alpine:3.20", sandbox: { allowedDomains: ["example.com"] }, deps: sandboxDeps, invoke: async () => ({ exitCode: 0 }) },
    );
  } catch {
    domainThrew = true;
  }
  let badDomain = false;
  try {
    normalizeDockerSandbox({ allowedDomains: ["https://blocked"] });
  } catch {
    badDomain = true;
  }
  check(
    "QW-6/SE-1.1: allowedDomains не включается молча при network=none, невалидный хост отбрасывается",
    domainThrew && badDomain,
  );

  const failingGate = createMockQualityGateFailure({ reason: "chaos: намеренный fail" });
  const gateVerdict = await failingGate();
  check(
    "QW-6/AU-1.2: createMockQualityGateFailure — честный fail-вердикт",
    gateVerdict.ok === false &&
      gateVerdict.verdict === "fail" &&
      gateVerdict.reason === "chaos: намеренный fail" &&
      typeof mockQualityGateFailure === "function",
  );
  const phases = [
    { id: "a", ok: true },
    { id: "b", ok: false },
    { id: "c", ok: true },
  ];
  check(
    "QW-6/AU-1.2: computeChaosRecoveryRate по фазам",
    computeChaosRecoveryRate(phases) === 0.6667 && computeChaosRecoveryRate([]) === 0,
  );
  const goodRecovery = verifyChaosRecovery({
    phases,
    integrityOk: true,
    gateFailedHonestly: true,
    completedStepsReplayed: 0,
    lingeringLeases: 0,
  });
  const badRecovery = verifyChaosRecovery({
    phases,
    integrityOk: false,
    gateFailedHonestly: false,
    completedStepsReplayed: 1,
    lingeringLeases: 2,
  });
  check(
    "QW-6/AU-1.2: verifyChaosRecovery различает восстановление и остаточные артефакты",
    goodRecovery.ok === true &&
      goodRecovery.recoveryRate === 0.6667 &&
      goodRecovery.totalPhases === 3 &&
      badRecovery.ok === false &&
      badRecovery.reasons.length === 4,
    JSON.stringify({ goodRecovery, badRecovery }),
  );
} catch (error) {
  check("QW-6: sandbox/chaos секция не выбросила исключение", false, String(error));
}

try {
  const debug = await import("../../dist/shared/debug.js");
  const trace = debug.generateDebugTrace(
    [
      { name: "plan", durationMs: 10 },
      { name: "execute", durationMs: 30 },
    ],
    { tier: "local", tierReason: "context fits" },
  );
  check(
    "QW-6/DX-1.1: generateDebugTrace считает тайминги, долю и медленную фазу",
    trace.totalMs === 40 &&
      trace.phases.length === 2 &&
      trace.slowestPhase === "execute" &&
      trace.phases[1].share === 0.75 &&
      trace.tierExplanation.includes("local"),
    JSON.stringify(trace),
  );
  const stepped = debug.debugStep("execute", { at: 3, breakpoints: ["execute"] });
  check(
    "QW-6/DX-1.1: debugStep останавливается на breakpoint",
    stepped.step === "execute" && stepped.at === 3 && stepped.paused === true && stepped.matchedBreakpoint === "execute",
    JSON.stringify(stepped),
  );
  const replayA = debug.replayRun(["a", "b"], 42);
  const replayB = debug.replayRun(["a", "b"], 42);
  const replayOther = debug.replayRun(["a", "c"], 42);
  const replayDiff = debug.diffReplays(replayA, replayOther);
  check(
    "QW-6/DX-1.1: replayRun детерминирован, diff находит изменения",
    replayA.hash === replayB.hash &&
      replayA.records.length === 2 &&
      replayA.records[0].seed === 42 &&
      replayDiff.length === 1 &&
      replayDiff[0].index === 1,
    JSON.stringify({ hashes: [replayA.hash, replayB.hash], replayDiff }),
  );
  const io = [];
  const session = debug.startInteractiveDebugger({
    steps: ["a", "b", "c"],
    initialState: { count: 1 },
    input: ["break b", "run", "step", "set count 5", "inspect count", "quit"],
    output: (line) => io.push(line),
  });
  check(
    "QW-6/DX-1.1: startInteractiveDebugger выполняет step/set/break/run и выходит по quit",
    session.exit === "quit" &&
      session.state.count === 5 &&
      session.state.lastStep === "b" &&
      session.executedSteps.length === 2 &&
      io.join("\n").includes("count"),
    JSON.stringify({ exit: session.exit, state: session.state, steps: session.executedSteps }),
  );
} catch (error) {
  check("QW-6/DX-1.1: debugger-секция не выбросила исключение", false, String(error));
}

const failed = results.filter((r) => !r.ok);
console.log(`\nExecution hardening: ${results.length - failed.length}/${results.length} проверок пройдено.`);
try {
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
} catch {
  // На Windows временная папка может быть занята дочерним процессом — не валим тест.
}
process.exit(failed.length > 0 ? 1 : 0);
