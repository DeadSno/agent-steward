/**
 * B8: сторож таймаута PowerShell-обёртки.
 * Запуск: node test-ps-watchdog.mjs (после npm run build).
 *
 * Проверяем статический контракт сгенерированного скрипта: основной путь
 * через CIM, фолбэки WMI → tasklist/Get-Process и fail-closed kill дерева,
 * когда иерархию процессов получить не удалось.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// QA-D316-4: env должны быть выставлены до импорта dist-модулей — PLUGIN_DIR
// и WRAPPER_DIR фиксируются на этапе загрузки модуля.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-scheduler-watchdog-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");
delete process.env.AGENT_STEWARD_CHILD_RUN;

const {
  WRAPPER_SCRIPT,
  writeWrapperCmd,
  writePromptFile,
  lockFilePath,
  ensureWrapper,
  resolveWrapperRecordVerdict,
  resolveCompletionIdleWindow,
  readWrapperTemplateStamp,
  wrapperStampPath,
} = await import("../../dist/core/ps-wrapper.js");

const { clearStructuredLogs, readStructuredLogs } = await import(
  "../../dist/core/structured-log.js"
);

const results = [];
let passed = 0;
let failed = 0;
function check(name, cond) {
  const ok = !!cond;
  results.push({ name, ok });
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}`);
}

check(
  "B8: основной снимок через Get-CimInstance в try/catch",
  /try\s*{\s*\$all\s*=\s*@\(Get-CimInstance Win32_Process[^)]*-ErrorAction Stop\)/.test(WRAPPER_SCRIPT),
);
check(
  "B8: фолбэк Get-WmiObject Win32_Process",
  /Get-WmiObject Win32_Process -Property ProcessId, ParentProcessId/.test(WRAPPER_SCRIPT),
);
check("B8: фолбэк tasklist", /tasklist\.exe \/FO CSV \/NH/.test(WRAPPER_SCRIPT));
check("B8: фолбэк Get-Process", /Get-Process -ErrorAction Stop/.test(WRAPPER_SCRIPT));
check(
  "B8: признак доступности иерархии dataAvailable",
  /\$dataAvailable\s*=\s*\$all\.Count -gt 0/.test(WRAPPER_SCRIPT),
);
check("B8: fail-closed ветка при отсутствии данных", /elseif \(-not \$dataAvailable\)/.test(WRAPPER_SCRIPT));
check(
  "B8: fail-closed убивает дерево по корневому PID",
  /taskkill\.exe" -ArgumentList @\("\/F", "\/T", "\/PID", \[string\]\$RootId\)/.test(WRAPPER_SCRIPT),
);
check(
  "B8: маркер таймаута ставится до kill",
  WRAPPER_SCRIPT.indexOf('Set-Content -Path $Marker -Value "timeout"') <
    WRAPPER_SCRIPT.indexOf('"taskkill.exe" -ArgumentList'),
);

// PL-51: health-check лога против зависших моделей (бесконечный retry).
check(
  "PL-51: health-check включается для задач с LogFile и отключается env",
  /AGENT_STEWARD_HEALTH_CHECK -ne "0" -and \$LogFile/.test(WRAPPER_SCRIPT),
);
check(
  "PL-51: пороги health-check настраиваются env",
  [
    "AGENT_STEWARD_HEALTH_INTERVAL_SEC",
    "AGENT_STEWARD_HEALTH_REPEAT_THRESHOLD",
    "AGENT_STEWARD_HEALTH_TAIL_LINES",
  ].every((name) => WRAPPER_SCRIPT.includes(name)),
);
check(
  "PL-51: сторож ищет известные повторяющиеся ошибки моделей",
  /ECONNRESET\|Free usage limit reached\|Insufficient Balance\|ECONNREFUSED\|ETIMEDOUT/.test(WRAPPER_SCRIPT),
);
check(
  "PL-51: старые ошибки не убивают запуск (базовая линия)",
  /\$baseline\s*=\s*-1/.test(WRAPPER_SCRIPT) &&
    /\$bad\.Count\s*-ge\s*\$baseline\s*\+\s*\$Threshold/.test(WRAPPER_SCRIPT),
);
const healthSection = WRAPPER_SCRIPT.slice(WRAPPER_SCRIPT.indexOf("PL-51: health-check"));
check(
  "PL-51: причина пишется в лог и маркер до kill дерева",
  healthSection.indexOf("Add-Content -LiteralPath $LogPath") >= 0 &&
    healthSection.indexOf("Add-Content -LiteralPath $LogPath") <
      healthSection.indexOf("Set-Content -LiteralPath $Marker") &&
    healthSection.indexOf("Set-Content -LiteralPath $Marker") <
      healthSection.indexOf("taskkill.exe /F /T /PID $RootId"),
);
check(
  "PL-51: отдельный код возврата и cleaned-up маркер",
  WRAPPER_SCRIPT.includes("$healthFailure") &&
    WRAPPER_SCRIPT.includes("return 125") &&
    /Remove-Item -LiteralPath \$healthMarker -Force/.test(WRAPPER_SCRIPT),
);

// Синтаксис сгенерированного скрипта: powershell.exe должен разобрать его без ошибок.
if (process.platform === "win32") {
  const scriptFile = path.join(tempRoot, "wrapper.ps1");
  fs.writeFileSync(scriptFile, "\uFEFF" + WRAPPER_SCRIPT, "utf8");
  const powershell = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  // QA-CI-2: ParseFile + путь в -Command оказались чувствительны к кодировке и
  // экранированию кавычек на Windows-раннерах Node22. Читаем файл как UTF-8
  // средствами .NET и передаём путь через env, чтобы исключить обе причины.
  const parse = spawnSync(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference = "Stop"; $p = $env:QA_WATCHDOG_SCRIPT; ` +
        `$text = [System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF); ` +
        `$tokens = $null; $errors = $null; ` +
        `[void][System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$errors); ` +
        `if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 }`,
    ],
    {
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
      env: { ...process.env, QA_WATCHDOG_SCRIPT: scriptFile },
    },
  );
  check("B8: сгенерированный скрипт разбирается PowerShell", parse.status === 0);
  if (parse.status !== 0) {
    console.error(`B8 parse: status=${parse.status} spawnError=${parse.error?.message ?? "none"}`);
    console.error((parse.stdout || "") + (parse.stderr || ""));
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

// QA-D316-4: реальный прогон — хуки с PowerShell-синтаксисом должны запускаться.
// before использует '$m = ...', after — оператор '& { ... }'; оба ломались,
// пока тело писалось прямо в .cmd и разбиралось cmd.exe.
if (process.platform === "win32") {
  const hookRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qa-d316-4-hooks-"));
  const fakeBin = path.join(hookRoot, "fakebin");
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(path.join(fakeBin, "opencode.cmd"), "@echo off\r\nexit /b 0\r\n", "utf8");
  const savedPath = process.env.PATH;
  process.env.PATH = fakeBin + path.delimiter + process.env.PATH;
  try {
    await ensureWrapper();
    const taskName = "QA-D316-4 PS Hooks";
    const sanitized = "qa-d316-4-ps-hooks";
    const promptFile = await writePromptFile(taskName, "Скажи hello");
    const logFile = path.join(hookRoot, "logs", `${sanitized}.log`);
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const beforeMarker = path.join(hookRoot, "before.txt");
    const afterMarker = path.join(hookRoot, "after.txt");
    const beforeScript = `$m = '${beforeMarker}'; 'before-ps' | Set-Content -LiteralPath $m`;
    const afterScript = `& { 'after-ps' | Set-Content -LiteralPath '${afterMarker}' }`;
    const wrapperPath = await writeWrapperCmd(
      sanitized,
      taskName,
      promptFile,
      60,
      lockFilePath(taskName),
      hookRoot,
      logFile,
      undefined,
      undefined,
      undefined,
      beforeScript,
      afterScript,
    );
    const run = spawnSync("cmd.exe", ["/c", wrapperPath], {
      encoding: "utf8",
      env: { ...process.env },
      timeout: 120_000,
      windowsHide: true,
    });
    check("QA-D316-4: before-хук с PS-синтаксисом создал маркер", fs.existsSync(beforeMarker), `status=${run.status}`);
    check("QA-D316-4: after-хук с оператором & создал маркер", fs.existsSync(afterMarker), `status=${run.status}`);
    check(
      "QA-D316-4: обёртка с PS-хуками завершилась exit 0",
      run.status === 0,
      `status=${run.status}; stderr=${(run.stderr || "").slice(-300)}`,
    );
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(hookRoot, { recursive: true, force: true });
  }
}

// TI-5: stall-окно сторожа мерится wall-clock от последней активности, а не
// числом тиков опроса (латентность ~2xstallSec, PL-138). Тихий фейк при
// STALL=30/POLL=2 убивается сторожем ~30-40 с; активный фейк (вывод каждые
// ~5 с, суммарно дольше stall) ложно не убивается. GPU/CPU источники
// активности отключены env, чтобы фон рабочего стола не сбрасывал окно.
if (process.platform === "win32") {
  const ti5Root = fs.mkdtempSync(path.join(os.tmpdir(), "ti5-stall-"));
  const fakeBin = path.join(ti5Root, "fakebin");
  fs.mkdirSync(fakeBin, { recursive: true });
  const savedPath = process.env.PATH;
  process.env.PATH = fakeBin + path.delimiter + process.env.PATH;
  const ti5Env = {
    ...process.env,
    AGENT_STEWARD_PROGRESS_STALL_SEC: "30",
    AGENT_STEWARD_PROGRESS_POLL_SEC: "2",
    AGENT_STEWARD_PROGRESS_GPU_BUSY_PERCENT: "101",
    AGENT_STEWARD_PROGRESS_CPU_DELTA_SEC: "3600",
  };
  try {
    await ensureWrapper();
    fs.writeFileSync(
      path.join(fakeBin, "opencode.cmd"),
      "@echo off\r\necho first-line\r\nping -n 601 127.0.0.1 >nul\r\nexit /b 0\r\n",
      "utf8",
    );
    const silentName = "TI5 Silent Stall";
    const silentSanitized = "ti5-silent-stall";
    const silentPrompt = await writePromptFile(silentName, "молчи");
    const silentLog = path.join(ti5Root, "logs", `${silentSanitized}.log`);
    fs.mkdirSync(path.dirname(silentLog), { recursive: true });
    const silentWrapper = await writeWrapperCmd(
      silentSanitized,
      silentName,
      silentPrompt,
      300,
      lockFilePath(silentName),
      ti5Root,
      silentLog,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    const aStart = Date.now();
    const aRun = spawnSync("cmd.exe", ["/c", silentWrapper], {
      encoding: "utf8",
      env: ti5Env,
      timeout: 180_000,
      windowsHide: true,
    });
    const aElapsedSec = (Date.now() - aStart) / 1000;
    const aLog = fs.existsSync(silentLog) ? fs.readFileSync(silentLog, "utf8") : "";
    check(
      "TI-5: тихий фейк убит сторожем по wall-clock stall, а не по timeout обёртки",
      aElapsedSec >= 28 && aElapsedSec < 90 && aRun.status !== 0,
      `elapsed=${aElapsedSec.toFixed(1)}s status=${aRun.status}`,
    );
    check(
      "TI-5: в логе причина stall от сторожа",
      /сторожем прогресса/.test(aLog),
      aLog.slice(-400).replace(/\s+/g, " "),
    );
    fs.writeFileSync(
      path.join(fakeBin, "opencode.cmd"),
      "@echo off\r\nset /a n=0\r\n:tickloop\r\nset /a n+=1\r\necho tick %n%\r\nif %n% GEQ 8 exit /b 0\r\nping -n 6 127.0.0.1 >nul\r\ngoto tickloop\r\n",
      "utf8",
    );
    const activeName = "TI5 Active Progress";
    const activeSanitized = "ti5-active-progress";
    const activePrompt = await writePromptFile(activeName, "работай");
    const activeLog = path.join(ti5Root, "logs", `${activeSanitized}.log`);
    const activeWrapper = await writeWrapperCmd(
      activeSanitized,
      activeName,
      activePrompt,
      300,
      lockFilePath(activeName),
      ti5Root,
      activeLog,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    const bRun = spawnSync("cmd.exe", ["/c", activeWrapper], {
      encoding: "utf8",
      env: ti5Env,
      timeout: 180_000,
      windowsHide: true,
    });
    const bLog = fs.existsSync(activeLog) ? fs.readFileSync(activeLog, "utf8") : "";
    check(
      "TI-5: активный фейк не убит ложно (exit 0)",
      bRun.status === 0,
      `status=${bRun.status}; stderr=${(bRun.stderr || "").slice(-300)}`,
    );
    check(
      "TI-5: активный фейк дошёл до последней строки прогресса",
      bLog.includes("tick 8"),
      bLog.slice(-400).replace(/\s+/g, " "),
    );
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(ti5Root, { recursive: true, force: true });
  }
}

// QA-D316-5: таблица вердиктов записи — idle-финализация с артефактами больше
// не error, но полностью пустой прогон остаётся error (PL-160).
const verdictCases = [
  {
    name: "idle + артефакты без гейта → partial (PL-134)",
    input: {
      timedOut: false,
      exitCode: 1,
      gatePassed: false,
      gateEvaluated: false,
      agentExitCode: 1,
      idleCompleted: true,
      workCompleted: true,
    },
    expect: (v) => v.status === "partial" && v.reason.startsWith("PL-134:") && v.normalizedExitCode === 0,
  },
  {
    name: "idle без артефактов с гейтом → error (PL-160)",
    input: {
      timedOut: false,
      exitCode: 0,
      gatePassed: true,
      agentExitCode: 1,
      idleCompleted: true,
      workCompleted: false,
    },
    expect: (v) => v.status === "error" && v.reason.startsWith("PL-160:"),
  },
  {
    name: "idle без артефактов без гейта → error",
    input: {
      timedOut: false,
      exitCode: 1,
      gatePassed: false,
      gateEvaluated: false,
      agentExitCode: 1,
      idleCompleted: true,
      workCompleted: false,
    },
    expect: (v) => v.status === "error",
  },
  {
    name: "P1-C: idle без артефактов, agentExitCode=0, без гейта → error (PL-160)",
    input: {
      timedOut: false,
      exitCode: 0,
      gatePassed: false,
      gateEvaluated: false,
      agentExitCode: 0,
      idleCompleted: true,
      workCompleted: false,
    },
    expect: (v) => v.status === "error" && v.reason.startsWith("PL-160:") && v.normalizedExitCode === 1,
  },
  {
    name: "P1-C: idle без артефактов, тривиальный gate=pass → error (PL-160)",
    input: {
      timedOut: false,
      exitCode: 0,
      gatePassed: true,
      gateEvaluated: true,
      agentExitCode: 0,
      idleCompleted: true,
      workCompleted: false,
    },
    expect: (v) => v.status === "error" && v.reason.startsWith("PL-160:"),
  },
  {
    name: "gate=pass после watchdog → success (PL-128)",
    input: { timedOut: false, exitCode: 124, gatePassed: true },
    expect: (v) => v.status === "success" && v.reason.startsWith("PL-128:") && v.normalizedExitCode === 0,
  },
  {
    name: "idle + артефакты + gate=pass → success (ST-98.2)",
    input: {
      timedOut: false,
      exitCode: 0,
      gatePassed: true,
      agentExitCode: 1,
      idleCompleted: true,
      workCompleted: true,
    },
    expect: (v) => v.status === "success" && v.reason.startsWith("ST-98.2:") && v.normalizedExitCode === 0,
  },
  {
    name: "idle + артефакты + gate=fail → partial (PL-134)",
    input: {
      timedOut: false,
      exitCode: 1,
      gatePassed: false,
      gateEvaluated: true,
      agentExitCode: 1,
      idleCompleted: true,
      workCompleted: true,
    },
    expect: (v) =>
      v.status === "partial" &&
      v.reason.startsWith("PL-134:") &&
      v.reason.includes("quality gate не подтвердил") &&
      v.normalizedExitCode === 0,
  },
  {
    name: "ST-98.2: gate подтвердил состояние, но content gate не совпал → success",
    input: {
      timedOut: false,
      exitCode: 0,
      gatePassed: true,
      agentExitCode: 1,
      idleCompleted: true,
      workCompleted: true,
      answerMismatch: "PR1063=UPDATED",
    },
    expect: (v) => v.status === "success" && v.reason.startsWith("ST-98.2:") && v.normalizedExitCode === 0,
  },
];
for (const item of verdictCases) {
  const verdict = resolveWrapperRecordVerdict(item.input);
  check(`QA-D316-5: ${item.name}`, item.expect(verdict), JSON.stringify(verdict));
}

// QA-D316-5: grace-окно применяется только при изменённых артефактах.
const winPlain = resolveCompletionIdleWindow({
  idleSec: 60,
  graceSec: 0,
  artifactsChangedRecently: true,
});
const winGrace = resolveCompletionIdleWindow({
  idleSec: 60,
  graceSec: 30,
  artifactsChangedRecently: true,
});
const winNoArtifacts = resolveCompletionIdleWindow({
  idleSec: 60,
  graceSec: 30,
  artifactsChangedRecently: false,
});
const winNegative = resolveCompletionIdleWindow({
  idleSec: 60,
  graceSec: -5,
  artifactsChangedRecently: true,
});
check("QA-D316-5: grace=0 не меняет окно простоя", winPlain.effectiveWindowSec === 60 && winPlain.idleFrozen === false);
check(
  "QA-D316-5: grace>0 увеличивает окно при изменённых артефактах",
  winGrace.effectiveWindowSec === 90 && winGrace.idleFrozen === true,
);
check(
  "QA-D316-5: grace не применяется без изменения артефактов",
  winNoArtifacts.effectiveWindowSec === 60 && winNoArtifacts.idleFrozen === false,
);
check(
  "QA-D316-5: отрицательный grace ограничен минимумом 0",
  winNegative.effectiveWindowSec === 60 && winNegative.graceSec === 0,
);

check(
  "QA-D316-5: переменная AGENT_STEWARD_COMPLETION_IDLE_GRACE_SEC читается с минимумом 0",
  WRAPPER_SCRIPT.includes("AGENT_STEWARD_COMPLETION_IDLE_GRACE_SEC") &&
    /\[Math\]::Max\(0, \[int\]\$env:AGENT_STEWARD_COMPLETION_IDLE_GRACE_SEC\)/.test(WRAPPER_SCRIPT),
);
check(
  "QA-D316-5: grace и рабочая папка передаются в idle-watcher",
  WRAPPER_SCRIPT.includes("-ArgumentList $PID, $completionMarker, $idlePoll, $idleWindow, $idleGrace, $Workdir"),
);
check(
  "QA-D316-5: watcher сравнивает git status/diff и файлы reports",
  WRAPPER_SCRIPT.includes("Get-CompletionArtifactStamp") &&
    WRAPPER_SCRIPT.includes("status --porcelain --untracked-files=all") &&
    WRAPPER_SCRIPT.includes("diff --stat") &&
    WRAPPER_SCRIPT.includes("Get-ChildItem -LiteralPath $reportDir"),
);
check(
  "QA-D316-11: после PL-134 обёртка ждёт стабилизации артефактов до гейта/afterScript",
  WRAPPER_SCRIPT.includes("function Wait-FinalizationSettle") &&
    WRAPPER_SCRIPT.includes("Wait-FinalizationSettle -Dir $Workdir") &&
    WRAPPER_SCRIPT.includes("AGENT_STEWARD_FINALIZE_SETTLE_SEC") &&
    WRAPPER_SCRIPT.includes("status --porcelain --untracked-files=all") &&
    WRAPPER_SCRIPT.includes("Get-ChildItem -LiteralPath $reportDir"),
);
check(
  "QA-D316-5: счётчик простоя замораживается, окно растёт на graceTicks",
  WRAPPER_SCRIPT.includes("if ($recentArtifacts) {") &&
    WRAPPER_SCRIPT.includes("$maxIdle = $baseMaxIdle + $(if ($recentArtifacts) { $graceTicks } else { 0 })"),
);
check(
  "QA-D316-5: PowerShell-вердикт возвращает partial с причиной PL-134",
  WRAPPER_SCRIPT.includes('Status = "partial"') &&
    WRAPPER_SCRIPT.includes("PL-134: артефакты сохранены, финализация прервана сторожем простоя"),
);
check(
  "ST-98.2: idle с артефактами и пройденным гейтом — success, гейт не обнуляется",
  WRAPPER_SCRIPT.includes("$idleWithArtifacts = $script:childIdleCompleted -and $agentWorkCompleted") &&
    WRAPPER_SCRIPT.includes("(-not $agentInterrupted -or $idleWithArtifacts)") &&
    WRAPPER_SCRIPT.includes("ST-98.2: PL-134 прервал финализацию после пройденного гейта") &&
    !WRAPPER_SCRIPT.includes("QA-D316-10: PL-134 прервал финализацию"),
);

// ST-102.3: PowerShell-вердикт обязан проверять watchdog-таймаут раньше
// content gate, иначе exit 124 снова станет partial/off-topic.
const psWatchdogIndex = WRAPPER_SCRIPT.indexOf("if ($killedByWatchdog) {");
const psAnswerMismatchIndex = WRAPPER_SCRIPT.indexOf("if ($AnswerMismatch) {");
check(
  "ST-102.3: таймаут в Get-RecordVerdict проверяется раньше answerMismatch",
  psWatchdogIndex >= 0 && psAnswerMismatchIndex >= 0 && psWatchdogIndex < psAnswerMismatchIndex,
);

// ST-82.1: stall локальной модели — partial с последним выводом, а не error.
const stallVerdict = resolveWrapperRecordVerdict({
  timedOut: false,
  exitCode: 126,
  gatePassed: true,
  stallDetected: true,
  stallReason: "ST40-PLUGIN-1 / ST-82.1: делегирование не состоялось — последний вывод: PARTIAL-82.1",
});
check(
  "ST-82.1: stall -> partial с причиной и последним выводом",
  stallVerdict.status === "partial" &&
    stallVerdict.reason.includes("ST-82.1") &&
    stallVerdict.reason.includes("PARTIAL-82.1") &&
    stallVerdict.normalizedExitCode === 0,
  JSON.stringify(stallVerdict),
);
check(
  "ST-129.1: локальный сторож считает прогресс по /api/ps, CPU и GPU",
  WRAPPER_SCRIPT.includes("$env:AGENT_STEWARD_PROGRESS_COLD_START_SEC") &&
    WRAPPER_SCRIPT.includes("$env:AGENT_STEWARD_PROGRESS_FIRST_TOKEN_SEC") &&
    WRAPPER_SCRIPT.includes("/api/ps") &&
    WRAPPER_SCRIPT.includes("nvidia-smi.exe --query-gpu=utilization.gpu") &&
    WRAPPER_SCRIPT.includes("$_.ProcessName -match '^(ollama|llama)'"),
);
check(
  "ST-129.1: grace холодной загрузки и первого токена не дают kill раньше времени",
  /\$elapsedSec -lt \$ColdStartSec/.test(WRAPPER_SCRIPT) &&
    /\$sinceLoadSec -lt \$FirstTokenSec/.test(WRAPPER_SCRIPT) &&
    WRAPPER_SCRIPT.includes("$stallTicks = 0"),
);
check(
  "ST-129.1: причины loading / waiting_first_token / stalled различимы",
  WRAPPER_SCRIPT.includes('$phase = "loading"') &&
    WRAPPER_SCRIPT.includes('$phase = "waiting_first_token"') &&
    WRAPPER_SCRIPT.includes('$phase = "stalled"'),
);
check(
  "ST-129.1: локальная причина пишется в маркер с size_vram и последним выводом",
  WRAPPER_SCRIPT.includes("ST-129.1: локальная модель $ModelName остановлена сторожем прогресса") &&
    WRAPPER_SCRIPT.includes("size_vram=$([long]$sizeVram)") &&
    WRAPPER_SCRIPT.includes("$idleDetail"),
);
check(
  "ST-129.1: env-оверрайд порога тишины по-прежнему главнее",
  WRAPPER_SCRIPT.includes("$env:AGENT_STEWARD_PROGRESS_STALL_SEC -match '^\\d+$'") &&
    WRAPPER_SCRIPT.includes("[Math]::Max(30, [int]$env:AGENT_STEWARD_PROGRESS_STALL_SEC)"),
);
check(
  "ST-82.1: watchdog сохраняет последний содержательный вывод до kill",
  WRAPPER_SCRIPT.includes("Get-Content -LiteralPath $LogPath -Tail 40") &&
    WRAPPER_SCRIPT.includes("Последний вывод: $lastLine") &&
    WRAPPER_SCRIPT.includes("Содержательного вывода в логе нет"),
);
check(
  "ST-82.1: PowerShell-вердикт получает StallReason и пишет partial",
  WRAPPER_SCRIPT.includes("-StallReason $script:progressReason") &&
    WRAPPER_SCRIPT.includes('Status = "partial"') &&
    WRAPPER_SCRIPT.includes("ST-82.1: делегирование не состоялось"),
);
check(
  "ST-129.2: обёртка читает num_ctx из /api/show до запуска",
  WRAPPER_SCRIPT.includes("function Get-LocalCtxFit") &&
    WRAPPER_SCRIPT.includes("/api/show") &&
    WRAPPER_SCRIPT.includes("num_ctx") &&
    WRAPPER_SCRIPT.includes("model_info"),
);
check(
  "ST-129.2: переполнение даёт ctx_overflow с числами",
  WRAPPER_SCRIPT.includes("ST-129.2: ctx_overflow: промпт") &&
    WRAPPER_SCRIPT.includes("Не хватает $shortfall токенов") &&
    WRAPPER_SCRIPT.includes("Поднимите num_ctx до $suggested"),
);
check(
  "ST-129.2: проверка стоит до Invoke-OpenCodeOnce и отменяет запуск",
  WRAPPER_SCRIPT.indexOf("Get-LocalCtxFit -Model $Model -PromptText") <
    WRAPPER_SCRIPT.indexOf("Invoke-OpenCodeOnce -CommandPath $opencodeCmd") &&
    WRAPPER_SCRIPT.includes('$script:ctxOverflow = ($ctxFit.Status -eq "overflow")') &&
    WRAPPER_SCRIPT.includes('Write-Stage -Stage "run" -Message "Запуск отменён: ctx_overflow"'),
);
check(
  "ST-129.2: runtime-регэкспы не теряют обратный слэш",
  WRAPPER_SCRIPT.includes("(?im)^\\s*num_ctx\\s+(\\d+)\\s*$") &&
    WRAPPER_SCRIPT.includes("-match '^\\d+$'") &&
    !WRAPPER_SCRIPT.includes("(?im)^s*num_ctxs+(d+)s*$"),
);
check(
  "ST-129.2: авто-подъём num_ctx идёт через /api/generate",
  WRAPPER_SCRIPT.includes("AGENT_STEWARD_CTX_AUTORAISE") &&
    WRAPPER_SCRIPT.includes("/api/generate") &&
    WRAPPER_SCRIPT.includes("options = @{ num_ctx = $suggested }"),
);
check(
  "ST-129.2: при ctx_overflow afterScript не коммитит старые правки",
  WRAPPER_SCRIPT.includes("if ($AfterScript -and -not $script:ctxOverflow)"),
);

// QA-QWEN-3: тихие catch в TS-критических путях ps-wrapper больше не молчат
// молча (не-ENOENT пишется в structured-log), а PS-уровень задокументирован
// как исключение прямо в WRAPPER_SCRIPT. Fail-open сохранён: везде null/fallback.
check(
  "QA-QWEN-3: документированное исключение пустых catch есть в WRAPPER_SCRIPT",
  WRAPPER_SCRIPT.includes("QA-QWEN-3"),
);
clearStructuredLogs();
const missingStamp = await readWrapperTemplateStamp("qa-qwen3-missing");
check("QA-QWEN-3: отсутствующий штамп (ENOENT) → null", missingStamp === null);
check(
  "QA-QWEN-3: ENOENT не пишет событие template_stamp_read_failed",
  readStructuredLogs({ event: "wrapper.template_stamp_read_failed" }).records.length === 0,
);
const badStampPath = wrapperStampPath("qa-qwen3-bad");
fs.mkdirSync(path.dirname(badStampPath), { recursive: true });
fs.mkdirSync(badStampPath, { recursive: true });
const badStamp = await readWrapperTemplateStamp("qa-qwen3-bad");
check("QA-QWEN-3: нечитаемый штамп (каталог вместо файла) → null (fail-open)", badStamp === null);
const stampEvents = readStructuredLogs({ event: "wrapper.template_stamp_read_failed" }).records;
check(
  "QA-QWEN-3: не-ENOENT пишет ровно одно событие с задачей и degraded",
  stampEvents.length === 1 &&
    stampEvents[0].task === "qa-qwen3-bad" &&
    stampEvents[0].status === "degraded" &&
    typeof stampEvents[0].error === "string" &&
    stampEvents[0].error.length > 0,
);
fs.rmSync(badStampPath, { recursive: true, force: true });

console.log(`\n${passed}/${results.length} проверок сторожа пройдено.`);
process.exit(failed === 0 ? 0 : 1);
