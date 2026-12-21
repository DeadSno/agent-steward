/**
 * Тесты паритета агента (Спринт 17.6 / роадмап 0.3–0.4):
 * расширенная схема schedule_task, схемы новых инструментов и чтение логов.
 * Запуск: node test-agent-tools.mjs (после npm run build).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-scheduler-agent-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const {
  scheduleTaskSchema,
  deleteTaskSchema,
  updateTaskSchema,
  matrixControlSchema,
  matrixSchema,
  manageSettingsSchema,
  manageTemplatesSchema,
  manageProfilesSchema,
  transferTasksSchema,
  emitEventSchema,
  emitEventCore,
  emitEventSuccess,
  emitEventPartial,
  resolveEventName,
  skippedRunSince,
  findNewSkipSince,
  findNewRunSince,
  findNewRunningRunSince,
  shouldReapStaleRun,
  reaperLogReferenceMs,
  shouldReapTimedOutRun,
  shouldDeferLocalSilenceReap,
  localModelSilenceLimitSec,
  describeLocalReapDefer,
  shouldDeferCloudSilenceReap,
  cloudModelSilenceLimitSec,
  describeCloudReapDefer,
  describeReapedRunIdle,
  describeStaleRunOutcome,
  deriveHookStatusesFromStructuredRecords,
  deriveHookStatusesFromLogText,
  describeEventShutdownFailure,
  describeRunNowFailure,
  PluginShutdownError,
  startStaleRunReaper,
  describeOsStub,
  matchesMcpEventSubscription,
  normalizeMcpEventTrigger,
  getTaskLogsSchema,
  createToolHandlers,
  createToolSpecs,
  coreScheduleTaskSchema,
  coreUpdateTaskSchema,
  normalizeTaskStatus,
  isStaleTaskView,
  shouldIncludeArchivedTasks,
  shouldDirectStartForTrigger,
} = await import("../../dist/index.js");
const {
  CHILD_RUN_ENV,
  isChildRunMode,
} = await import("../../dist/core/run-mode.js");
const { getTaskLogs } = await import("../../dist/core/scheduler/logs.js");
const {
  checkoutLockPath,
  releaseOrphanedRunLocks,
} = await import("../../dist/core/scheduler/run-now.js");
const { runOpencode, quoteCmdArg, opencodeCommandFor } = await import("../../dist/core/opencode-cli.js");
const {
  validateCmdLineText,
  validateModelReference,
} = await import("../../dist/core/task-name.js");
const { readStructuredLogs } = await import("../../dist/core/structured-log.js");
const { resolveDeleteNames, summarizeBatchDelete } = await import(
  "../../dist/shared/batch-delete.js"
);
const { executeBatchCalls, BATCH_CALL_LIMIT } = await import(
  "../../dist/shared/batch-call.js"
);
const { LOCK_DIR, LOG_DIR, sanitizeName } = await import("../../dist/types.js");
const { SHUTDOWN_STALE_GATE_MS } = await import("../../dist/core/shutdown.js");
const {
  detectMetaAnswer,
  resolveWrapperRecordVerdict,
  verifyAnswerContent,
  WRAPPER_SCRIPT,
} = await import("../../dist/core/ps-wrapper.js");
const {
  parseDelegationReport,
  verifyDelegationReport,
  classifyDelegationFailure,
  readDelegationFailure,
  formatDelegationFailure,
  annotateDelegationFailure,
  planDelegationFallback,
  extractDelegationLogDiagnostics,
  STRUCTURED_OUTPUT_CONTRACT,
} = await import("../../dist/delegation-contract.js");
const { loadTemplates, saveTemplate, deleteTemplate } = await import("../../dist/templates.js");
const { saveTask, getTask } = await import("../../dist/db/tasks-repo.js");
const { startRun, finishRun } = await import("../../dist/db/history-repo.js");
const { removeTaskDefinition } = await import("../../dist/task-transfer.js");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? "OK  " : "FAIL"} ${name}`);
  // QA-CI-DEEP3: без деталей падение Windows-only гейта невоспроизводимо локально.
  if (!cond && detail !== undefined) {
    console.log(`     detail: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }
}

/** Возвращает true, если схема отвергла входные данные. */
function rejects(schema, value) {
  return schema.safeParse(value).success === false;
}

// 1. Минимальная задача по-прежнему валидна.
const minimal = scheduleTaskSchema.safeParse({
  name: "nightly",
  schedule: "0 3 * * *",
  prompt: "Собери отчёт",
});
check("schedule_task: минимальные поля валидны", minimal.success);

const fileTrigger = scheduleTaskSchema.safeParse({
  name: "watch-inbox",
  schedule: "* * * * *",
  prompt: "Обработай новый файл",
  triggerType: "file",
  watchPath: "C:/data/inbox",
});
check(
  "schedule_task: watchPath для file-триггера принимается",
  fileTrigger.success && fileTrigger.data.watchPath === "C:/data/inbox"
);

// 2. Новые поля 0.3 принимаются и сохраняются.
const full = scheduleTaskSchema.safeParse({
  name: "deploy",
  schedule: "*/15 * * * *",
  prompt: "Задеплой",
  timeoutSeconds: 900,
  model: "test/model",
  priority: 9,
  beforeScript: "git pull",
  afterScript: "git push",
  qualityGate: "npm test",
  dependsOn: ["build"],
  retryCount: 2,
  retryDelay: 30,
  nextTaskOnSuccess: "smoke",
  nextTaskOnError: "rollback",
  triggerType: "cron",
  workspaceId: "ws-1",
  allowedTools: ["read", "bash"],
  deniedTools: ["write"],
});
check(
  "schedule_task: qualityGate/dependsOn/retry/nextTask* принимаются",
  full.success &&
    full.data.qualityGate === "npm test" &&
    full.data.dependsOn?.[0] === "build" &&
    full.data.retryCount === 2 &&
    full.data.retryDelay === 30 &&
    full.data.nextTaskOnSuccess === "smoke" &&
    full.data.nextTaskOnError === "rollback"
);

// 3. Matrix 0.3: concurrency и overrides.
const matrix = scheduleTaskSchema.safeParse({
  name: "fanout",
  schedule: "* * * * *",
  prompt: "Прогони тесты",
  matrix: {
    workspaceIds: ["ws-1", "ws-2"],
    strategy: "parallel",
    failureMode: "continue",
    aggregation: "summary",
    createAggregator: true,
    concurrency: 2,
    overrides: {
      "ws-2": {
        prompt: "Только e2e",
        model: "test/fast",
        qualityGate: "npm run e2e",
        beforeScript: "git pull",
        afterScript: "git push",
      },
    },
  },
});
check(
  "schedule_task: matrix.concurrency и matrix.overrides принимаются",
  matrix.success &&
    matrix.data.matrix?.concurrency === 2 &&
    matrix.data.matrix?.overrides?.["ws-2"]?.qualityGate === "npm run e2e"
);

// 4. Невалидная стратегия отвергается.
check(
  "schedule_task: неизвестная strategy отвергается",
  rejects(scheduleTaskSchema, {
    name: "x",
    schedule: "* * * * *",
    prompt: "p",
    matrix: { workspaceIds: ["ws-1"], strategy: "chaos" },
  })
);

// 5. Без промпта задача не создаётся.
check(
  "schedule_task: отсутствие prompt отвергается",
  rejects(scheduleTaskSchema, { name: "x", schedule: "* * * * *" })
);

// 6. Обновление: достаточно одного name (частичное обновление).
const partial = updateTaskSchema.safeParse({ name: "deploy", qualityGate: "npm test" });
check(
  "update_task: частичное обновление валидно",
  partial.success && partial.data.qualityGate === "npm test" && partial.data.schedule === undefined
);

// 7. Обновление: matrix: null отключает матрицу.
check(
  "update_task: matrix: null принимается",
  updateTaskSchema.safeParse({ name: "deploy", matrix: null }).success
);

// 8. Обновление: пустая строка очищает поле.
check(
  "update_task: пустая строка допустима (очистка поля)",
  updateTaskSchema.safeParse({ name: "deploy", model: "" }).success
);

// PL-74/PL-88: единая валидация формата provider/model в схемах и в write-пути.
const badModel = "hy4-flash-free";
const noPrefixSchedule = scheduleTaskSchema.safeParse({
  name: "no-prefix", schedule: "0 3 * * *", prompt: "p", model: badModel,
});
check(
  "PL-74/PL-88: schedule_task отвергает модель без provider/",
  !noPrefixSchedule.success &&
    /provider\/model/.test(noPrefixSchedule.error.issues[0].message) &&
    /opencode models/.test(noPrefixSchedule.error.issues[0].message)
);
check(
  "PL-74/PL-88: schedule_task принимает opencode/hy4-flash-free",
  scheduleTaskSchema.safeParse({
    name: "prefixed", schedule: "0 3 * * *", prompt: "p",
    model: "opencode/hy4-flash-free",
  }).success
);
const noPrefixUpdate = updateTaskSchema.safeParse({ name: "deploy", model: badModel });
check(
  "PL-74/PL-88: update_task отвергает модель без provider/",
  !noPrefixUpdate.success &&
    /provider\/model/.test(noPrefixUpdate.error.issues[0].message)
);
check(
  "PL-74/PL-88: update_task принимает модель с префиксом и пустую строку",
  updateTaskSchema.safeParse({ name: "deploy", model: "opencode/hy4-flash-free" }).success &&
    updateTaskSchema.safeParse({ name: "deploy", model: "" }).success
);
check(
  "PL-74/PL-88: общая валидация доступна как validateModelReference",
  validateModelReference(badModel)?.includes("provider/model") === true &&
    validateModelReference("opencode/hy4-flash-free") === null
);
// 9. matrix_control: cleanup без name.
check(
  "matrix_control: cleanup без имени валиден",
  matrixControlSchema.safeParse({ action: "cleanup" }).success
);

// 10. matrix_control: неизвестное действие отвергается.
check(
  "matrix_control: неизвестное действие отвергается",
  rejects(matrixControlSchema, { action: "reboot" })
);

// 11. matrixSchema напрямую: пустой workspaceIds допустим схемой (проверяется
//     отдельно на уровне валидации задачи), но элементы — строки.
check(
  "matrixSchema: workspaceIds — массив строк",
  matrixSchema.safeParse({ workspaceIds: ["a"] }).success &&
    rejects(matrixSchema, { workspaceIds: [1] })
);

// 11b. Новые инструменты полного паритета: схемы принимают корректные входы
// и отвергают неизвестные действия/пустые события.
check(
  "manage_settings: частичное обновление валидно",
  manageSettingsSchema.safeParse({ action: "update", maxConcurrent: 2 }).success &&
    rejects(manageSettingsSchema, { action: "update", maxConcurrent: 0 })
);
check(
  "manage_templates: save и delete валидны, неизвестное действие отвергается",
  manageTemplatesSchema.safeParse({ action: "save", name: "t", prompt: "p" }).success &&
    manageTemplatesSchema.safeParse({ action: "delete", id: "x" }).success &&
    rejects(manageTemplatesSchema, { action: "rename" })
);
check(
  "manage_profiles: create с портом валиден, порт вне диапазона отвергается",
  manageProfilesSchema.safeParse({ action: "create", name: "p", port: 3782 }).success &&
    rejects(manageProfilesSchema, { action: "create", name: "p", port: 70000 })
);
check(
  "transfer_tasks: import требует строку данных при корректном action",
  transferTasksSchema.safeParse({ action: "export" }).success &&
    rejects(transferTasksSchema, { action: "import", data: 42 })
);
check(
  "emit_event: пустое имя события отвергается",
  !emitEventSchema.safeParse({ eventName: "" }).success &&
    emitEventSchema.safeParse({ eventName: "deploy.done", payload: { ok: true } }).success
);

// 12. Все инструменты агента (полный функционал плагина) экспортируются в dist.
const dist = fs.readFileSync(new URL("../../dist/index.js", import.meta.url), "utf8");
const toolNames = [
  "schedule_task",
  "list_tasks",
  "update_task",
  "delete_task",
  "run_task_now",
  "pause_task",
  "resume_task",
  "get_history",
  "get_task_logs",
  "dry_run",
  "manage_workspaces",
  "matrix_control",
  "get_metrics",
  "get_analytics",
  "manage_settings",
  "manage_templates",
  "manage_profiles",
  "transfer_tasks",
  "send_notification",
  "get_dashboard_info",
  "cleanup_history",
  "emit_event",
];
check(
  `все ${toolNames.length} инструментов агента присутствуют в сборке`,
  toolNames.every((name) => dist.includes(`name: "${name}"`))
);

// 12b. Ручной запуск не должен зависеть от cron: обёртка получает
// одноразовый маркер --force-file, который снимает проверку расписания.
const psWrapper = fs.readFileSync(
  new URL("../../dist/core/ps-wrapper.js", import.meta.url),
  "utf8"
);
check(
  "run_task_now: обёртка поддерживает --force-file и requestImmediateRun",
  psWrapper.includes("--force-file") && psWrapper.includes("requestImmediateRun")
);

// ST-65.35: живой зонд показал, что run_task_now возвращал только message.
// Теперь старт связывается с runId/status/startedAt новой записи истории.
check(
  "ST-65.35: run_task_now возвращает runId/status из снимка истории",
  dist.includes("const beforeRows = historyRunSnapshot(name)") &&
    dist.includes("findNewRunSince(beforeRows, historyRunSnapshot(name), name)") &&
    // ST-88.1: startedRunFields переехал в run-now.ts — поля там.
    fs
      .readFileSync(new URL("../../dist/core/scheduler/run-now.js", import.meta.url), "utf8")
      .includes("runId: runInfo.runId") &&
    fs
      .readFileSync(new URL("../../dist/core/scheduler/run-now.js", import.meta.url), "utf8")
      .includes("status: runInfo.status") &&
    dist.includes("runIdDeferred: true")
);
check(
  "ST-128.8: run_task_now отдаёт путь к логу в ответе",
  dist.includes("logFileForResponse") && dist.includes("logFile: logFileForResponse"),
);
check(
  "ST-65.35: findNewRunSince отдаёт startedAt новой записи",
  (() => {
    const found = findNewRunSince(
      [{ id: 1, taskName: "T", status: "success", startedAt: "old" }],
      [
        { id: 2, taskName: "T", status: "running", startedAt: "new" },
        { id: 1, taskName: "T", status: "success", startedAt: "old" },
      ],
      "T"
    );
    return found?.runId === 2 && found.status === "running" && found.startedAt === "new";
  })()
);

// PL-6.1: подсказка про явный exit 0 в обеих обёртках.
const bashWrapper = fs.readFileSync(
  new URL("../../dist/core/wrappers/bash.js", import.meta.url),
  "utf8"
);
check(
  "PL-6.1: pre-flight ошибка подсказывает явный exit 0 в PS и bash",
  psWrapper.includes("exit 0") && bashWrapper.includes("exit 0")
);

// PL-69: в журнале должна быть реальная причина падения beforeScript.
check(
  "PL-69: pre-flight лог содержит команду, код выхода и stderr",
  psWrapper.includes("Pre-flight причина: command=$BeforeScript; exitCode=$preCode") &&
    psWrapper.includes('Write-HookLogLines -Label "Pre-flight"') &&
    psWrapper.includes("$Label stderr: $line") &&
    psWrapper.includes("$Label stdout: $line") &&
    psWrapper.includes("stderr=$preStderrText")
);

// ST-65.36: вывод beforeScript должен быть в логе задачи и при успехе.
check(
  "ST-65.36: stdout/stderr beforeScript логируются и при preFlightStatus=success",
  psWrapper.includes("function Write-HookLogLines") &&
    (psWrapper.match(/Write-HookLogLines -Label "Pre-flight"/g) ?? []).length === 2 &&
    psWrapper.includes('$script:preFlightStatus = "success"') &&
    bashWrapper.includes('cat "$out" >> "$LOG_FILE"') &&
    bashWrapper.includes('cat "$err" >> "$LOG_FILE"')
);

// PL-7.2: обе обёртки пишут разделённые stdout/stderr через hook-output.js.
const hookHelper = fs.readFileSync(new URL("../../dist/hook-output.js", import.meta.url), "utf8");
check(
  "PL-7.2: обёртки подключают hook-output.js для preFlight/postFlight",
  psWrapper.includes("hook-output.js") &&
    psWrapper.includes("Write-HookStructuredOutput") &&
    bashWrapper.includes("run_hook_captured") &&
    bashWrapper.includes("hook-output.js") &&
    hookHelper.includes("appendHookOutputLog")
);
const hookOut = path.join(tempRoot, "hook-stdout.txt");
const hookErr = path.join(tempRoot, "hook-stderr.txt");
fs.writeFileSync(hookOut, "push ok\n", "utf8");
fs.writeFileSync(hookErr, "remote: diagnostics\n", "utf8");
const hookRun = spawnSync(
  process.execPath,
  [fileURLToPath(new URL("../../dist/hook-output.js", import.meta.url)), "postFlight", "PL7-hook-probe", "3", hookOut, hookErr, "42"],
  { encoding: "utf8" },
);
const hookLogs = readStructuredLogs({ event: "hook.output", task: "PL7-hook-probe", limit: 5 });
check(
  "PL-7.2: hook-output.js пишет exit code и разделённые потоки в журнал",
  hookRun.status === 0 &&
    hookLogs.records.some(
      (record) =>
        record.postFlightExitCode === 3 &&
        record.postFlightStdout?.includes("push ok") &&
        record.postFlightStderr?.includes("remote: diagnostics") &&
        record.runId === 42,
    )
);

// QA-D316-6: проваленный quality gate пишет фазу qualityGate и свой вывод.
const gateOut = path.join(tempRoot, "gate-stdout.txt");
const gateErr = path.join(tempRoot, "gate-stderr.txt");
fs.writeFileSync(gateOut, "npm error: missing module\n", "utf8");
fs.writeFileSync(gateErr, 'TOKEN=supersecret\n', "utf8");
const gateHookRun = spawnSync(
  process.execPath,
  [fileURLToPath(new URL("../../dist/hook-output.js", import.meta.url)), "qualityGate", "QA-D316-6-probe", "1", gateOut, gateErr, "43"],
  { encoding: "utf8" },
);
const gateHookLogs = readStructuredLogs({ event: "hook.output", task: "QA-D316-6-probe", limit: 5 });
check(
  "QA-D316-6: hook-output.js пишет фазу qualityGate с stdout/stderr гейта",
  gateHookRun.status === 0 &&
    gateHookLogs.records.some(
      (record) =>
        record.phase === "qualityGate" &&
        record.qualityGateExitCode === 1 &&
        record.qualityGateStdout?.includes("missing module") &&
        record.runId === 43,
    )
);
check(
  "QA-D316-6: секреты в выводе quality gate маскируются в журнале",
  gateHookLogs.records.some(
    (record) =>
      record.phase === "qualityGate" &&
      typeof record.qualityGateStderr === "string" &&
      !record.qualityGateStderr.includes("supersecret"),
  )
);

// QV-8: дочерний `opencode run` помечается обёрткой и не получает инструменты.
check(
  "QV-8: isChildRunMode распознаёт только явные truthy-значения",
  isChildRunMode({}) === false &&
    isChildRunMode({ [CHILD_RUN_ENV]: "1" }) === true &&
    isChildRunMode({ [CHILD_RUN_ENV]: " TRUE " }) === true &&
    isChildRunMode({ [CHILD_RUN_ENV]: "off" }) === false
);
check(
  "QV-8: PS и bash обёртки выставляют маркер дочернего прогона",
  psWrapper.includes(`$env:${CHILD_RUN_ENV} = "1"`) &&
    psWrapper.includes("Remove-Item Env:\\" + CHILD_RUN_ENV) &&
    bashWrapper.includes(`export ${CHILD_RUN_ENV}=1`)
);
check(
  "PL-25: обе обёртки снимают и проверяют worktree snapshot гейта",
  psWrapper.includes("worktree-snapshot") &&
    psWrapper.includes("worktree-verify") &&
    bashWrapper.includes("worktree-snapshot") &&
    bashWrapper.includes("worktree-verify")
);
const childSpecs = createToolSpecs({}, { [CHILD_RUN_ENV]: "1" });
const parentSpecs = createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "all" });
const defaultSpecs = createToolSpecs({}, {});
const adminSpecs = createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "admin" });
check(
  `QV-8: поверхность инструментов ${parentSpecs.length} → ${childSpecs.length} в дочернем прогоне`,
  parentSpecs.length === 37 && Array.isArray(childSpecs) && childSpecs.length === 0
);
const defaultNames = defaultSpecs.map((spec) => spec.name);
const adminNames = adminSpecs.map((spec) => spec.name);
check(
  `QA-PORT-4/T-1: дефолтный профиль core = 11 инструментов, включая emit_event и delete_task (${defaultSpecs.length})`,
  defaultSpecs.length === 11 &&
    defaultNames.includes("schedule_task") &&
    defaultNames.includes("list_tasks") &&
    defaultNames.includes("emit_event") &&
    !defaultNames.some((name) => name.startsWith("manage_") || name.endsWith("_advanced"))
);
check(
  `QA-PORT-4/T-1/T-3: профиль admin = core + manage_* + advanced (${adminSpecs.length})`,
  adminSpecs.length === 23 &&
    adminNames.filter((name) => name.startsWith("manage_")).length === 7 &&
    adminNames.includes("schedule_advanced") &&
    adminNames.includes("update_advanced")
);
check(
  "T-1: невалидное значение профиля безопасно падает в core",
  createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "bogus" }).length === 11
);

// ST-65.8: без output-схемы Code Mode отвергает error-ответ уже созданной
// задачи, и клиент по ошибке адаптера делает retry — появляется дубль.
const st65ScheduleSpec = parentSpecs.find((spec) => spec.name === "schedule_task");
const st65AdvancedSpec = adminSpecs.find((spec) => spec.name === "schedule_advanced");
check(
  "ST-65.8: schedule_task и schedule_advanced объявляют общую output-схему",
  !!st65ScheduleSpec?.output &&
    st65ScheduleSpec.output === st65AdvancedSpec?.output &&
    st65ScheduleSpec.output.safeParse({
      success: true,
      paused: false,
      nextRun: "2030-12-01T06:00:00.000Z",
      message: "Task created",
      warnings: [],
      model: null,
      autoSelected: false,
      task: { name: "ST65-OS-PROBE" },
    }).success === true &&
    st65ScheduleSpec.output.safeParse({
      success: false,
      error: "refreshTriggers failed",
      code: "PLUGIN_SHUTTING_DOWN",
      hint: "retry",
      retryable: true,
    }).success === true
);
// Input-схема не менялась: объявление output не должно ломать freeze-хэш.
check(
  "ST-65.8: input-схема schedule_task осталась прежней (successful create)",
  coreScheduleTaskSchema.safeParse({
    name: "ST65-probe",
    prompt: "probe",
    schedule: "0 7 1 * *",
  }).success === true
);

// T-2: «толстые» поля доступны только в advanced-инструментах; базовые схемы
// их отбрасывают, а полные — сохраняют. Оба варианта идут через общий хендлер,
// поэтому V1/V2 и RPC видят одинаковый контракт (T-2.3).
const matrixOnly = {
  name: "T2-probe",
  prompt: "probe",
  schedule: "0 7 1 * *",
  matrix: { workspaceIds: [] },
};
const coreScheduleParsed = coreScheduleTaskSchema.parse(matrixOnly);
const advancedScheduleParsed = scheduleTaskSchema.parse(matrixOnly);
const coreUpdateParsed = coreUpdateTaskSchema.parse({ name: "T2-probe", matrix: { workspaceIds: [] } });
const advancedUpdateParsed = updateTaskSchema.parse({ name: "T2-probe", matrix: { workspaceIds: [] } });
check(
  "T-2.1: базовая schedule_task не несёт matrix/DAG/retry, полная схема — несёт",
  coreScheduleParsed.matrix === undefined && advancedScheduleParsed.matrix !== undefined
);
check(
  "T-2.2: базовая update_task не несёт matrix/DAG/retry, полная схема — несёт",
  coreUpdateParsed.matrix === undefined && advancedUpdateParsed.matrix !== undefined
);
const scheduleSpec = parentSpecs.find((spec) => spec.name === "schedule_advanced");
const updateSpec = parentSpecs.find((spec) => spec.name === "update_advanced");
check(
  "T-2.3: паритет контракта — advanced-спеки используют общие хендлеры и полные схемы",
  scheduleSpec?.input === scheduleTaskSchema &&
    updateSpec?.input === updateTaskSchema &&
    typeof createToolHandlers({}).schedule_advanced === "function" &&
    typeof createToolHandlers({}).update_advanced === "function"
);

// PL-70: все manage_* явно описывают контракт action, чтобы агент не терял вызовы.
const manageToolNames = [
  "manage_workspaces",
  "manage_settings",
  "manage_local_ai",
  "manage_templates",
  "manage_profiles",
  "manage_secrets",
];
const manageSpecs = parentSpecs.filter((spec) => manageToolNames.includes(spec.name));
check(
  `PL-70: все ${manageToolNames.length} manage_* описали доступные действия и read-действие`,
  manageSpecs.length === manageToolNames.length &&
    manageSpecs.every(
      (spec) =>
        spec.description.includes("Only listed actions") &&
        spec.description.includes("never guess get") &&
        /read action \(list\/get\)/.test(spec.description)
    )
);
check(
  "PL-70: action=get отвергается там, где объявлен только list",
  !manageTemplatesSchema.safeParse({ action: "get" }).success &&
    !manageProfilesSchema.safeParse({ action: "get" }).success &&
    manageSettingsSchema.safeParse({ action: "get" }).success
);

// 13. Описания инструментов переведены на английский.
check(
  "описания инструментов на английском",
  dist.includes("Partially updates an existing task") &&
    dist.includes("Returns recent run history") &&
    dist.includes("Matrix lifecycle")
);

// 14. getTaskLogs: параметр lines возвращает последние N строк.
const logName = "agent-log-test";
const logPath = path.join(LOG_DIR, `${sanitizeName(logName)}.log`);
fs.mkdirSync(LOG_DIR, { recursive: true });
fs.writeFileSync(
  logPath,
  Array.from({ length: 10 }, (_, index) => `line-${index + 1}`).join("\r\n"),
  "utf8"
);
const tail = await getTaskLogs(logName, 3);
check(
  "get_task_logs: lines=3 возвращает последние 3 строки",
  tail.error === undefined && tail.logs.split("\n").length === 3 && tail.logs.endsWith("line-10")
);

// 15. getTaskLogs: по умолчанию читает последние 50 строк.
const defaultTail = await getTaskLogs(logName);
check(
  "get_task_logs: по умолчанию не больше 50 строк",
  defaultTail.error === undefined && defaultTail.logs.split("\n").length === 10
);

// 16. getTaskLogs: отсутствующий лог даёт понятную ошибку.
const missing = await getTaskLogs("no-such-task-log");
check(
  "get_task_logs: отсутствующий лог даёт ошибку",
  Boolean(missing.error) && missing.logs === ""
);

// 17. QA-P3.3: delete_template принимает имя шаблона как алиас id.
const repoSource = fs.readFileSync(new URL("../../src/db/templates-repo.ts", import.meta.url), "utf8");
check(
  "QA-P3.3: репозиторий удаляет по id или имени",
  repoSource.includes("DELETE FROM templates WHERE id = ? OR name = ?")
);

const byName = await saveTemplate({ name: "QA-P3.3 Probe", prompt: "probe" });
await deleteTemplate(byName.name);
const afterNameDelete = await loadTemplates();
check(
  "QA-P3.3: шаблон удалён по имени",
  !afterNameDelete.some((template) => template.id === byName.id || template.name === byName.name)
);

// Повторное удаление и удаление по id остаются идемпотентными.
await deleteTemplate(byName.name);
const byId = await saveTemplate({ name: "QA-P3.3 Probe 2", prompt: "probe" });
await deleteTemplate(byId.id);
const afterIdDelete = await loadTemplates();
check(
  "QA-P3.3: повторное удаление и удаление по id работают",
  !afterIdDelete.some((template) => template.id === byId.id || template.name === byId.name)
);

// PL-17/PL-28/PL-32: MCP-обработчик manage_templates принимает name для delete.
const handlers = createToolHandlers({});
const mcpProbe = await saveTemplate({ name: "PL-32 MCP Probe", prompt: "probe" });
const mcpDelete = JSON.parse(
  (await handlers.manage_templates({ action: "delete", name: mcpProbe.name })).content,
);
check(
  "PL-32: manage_templates delete по имени через MCP-обработчик",
  mcpDelete.success === true &&
    !(await loadTemplates()).some((template) => template.name === mcpProbe.name)
);

// PL-74/PL-88: write-путь (RPC-вызов без Zod) тоже отклоняет модель без provider/.
const pl74Handler = JSON.parse(
  (
    await handlers.schedule_task({
      name: "pl74-no-prefix",
      schedule: "0 3 * * *",
      prompt: "probe",
      model: "mimo-v2.6-flash-free",
    })
  ).content
);
check(
  "PL-74/PL-88: write-путь schedule_task тоже отклоняет модель без префикса",
  pl74Handler.success === false &&
    /provider\/model|Invalid model/.test(JSON.stringify(pl74Handler))
);

// PL-19: get_task_logs принимает name и taskName.
check(
  "PL-19: схема get_task_logs принимает name и taskName",
  getTaskLogsSchema.safeParse({ name: logName }).success &&
    getTaskLogsSchema.safeParse({ taskName: logName }).success
);
const logsByAlias = JSON.parse((await handlers.get_task_logs({ taskName: logName, lines: 3 })).content);
const logsByName = JSON.parse((await handlers.get_task_logs({ name: logName, lines: 3 })).content);
const logsNoName = JSON.parse((await handlers.get_task_logs({})).content);
check(
  "PL-19: обработчик get_task_logs читает логи по taskName/name",
  logsByAlias.success === true &&
    logsByName.success === true &&
    logsByAlias.logs.endsWith("line-10") &&
    logsNoName.success === false
);

// PL-35: emit_event возвращает код, список совпавших и ошибок запуска.
const noSubscribers = await emitEventCore("qa.pl35.no-such-event", {});
const emptyEvent = await emitEventCore("   ", {});
check(
  "PL-35: emit_event различает no_subscribers и пустое имя",
  noSubscribers.code === "no_subscribers" &&
    noSubscribers.success === true &&
    Array.isArray(noSubscribers.matched) &&
    Array.isArray(noSubscribers.skipped) &&
    Array.isArray(noSubscribers.failed) &&
    Array.isArray(noSubscribers.runs) &&
    emptyEvent.success === false &&
    Array.isArray(emptyEvent.runs)
);
// ST40-PLUGIN-2: пропуск внутри wrapper не должен выглядеть как успешный старт.
const skippedRunBase = { taskName: "probe", startedAt: "2026-11-30T10:00:00Z", status: "running" };
const skippedRunNext = {
  taskName: "probe",
  startedAt: "2026-11-30T10:00:01Z",
  status: "skipped",
  skipReason: "PL-121: в чек-ауте уже идёт другая задача",
};
check(
  "ST40-PLUGIN-2: новая skipped-запись определяется как пропуск",
  skippedRunSince(skippedRunBase, skippedRunNext)?.reason ===
    "PL-121: в чек-ауте уже идёт другая задача" &&
    skippedRunSince(undefined, skippedRunNext)?.reason ===
      "PL-121: в чек-ауте уже идёт другая задача"
);
check(
  "ST40-PLUGIN-2: старая запись и успешный старт не считаются пропуском",
  skippedRunSince(skippedRunNext, skippedRunNext) === null &&
    skippedRunSince(skippedRunBase, { ...skippedRunNext, status: "success" }) === null &&
    skippedRunSince(skippedRunBase, undefined) === null
);
// PL-147: новая skipped-запись может иметь startedAt раньше, чем у предыдущей
// записи (finishedAt на 11 мс раньше границы старта). Позиция в истории и
// сравнение только по startedAt больше не должны давать ложный "triggered".
const pl147Earlier = {
  taskName: "probe",
  status: "skipped",
  startedAt: "2026-11-30T09:16:39.315Z",
  finishedAt: "2026-11-30T09:16:39.326Z",
  skipReason: "PL-121: в чек-ауте уже идёт другая задача",
};
const pl147Before = [
  {
    taskName: "probe",
    status: "success",
    startedAt: "2026-11-30T09:16:39.337Z",
    finishedAt: "2026-11-30T09:16:40.100Z",
  },
];
check(
  "PL-147: пропуск находится по fingerprint при обратном порядке меток",
  findNewSkipSince(pl147Before, [pl147Earlier, ...pl147Before])?.reason ===
    "PL-121: в чек-ауте уже идёт другая задача" &&
    skippedRunSince(undefined, pl147Earlier)?.reason ===
      "PL-121: в чек-ауте уже идёт другая задача"
);
check(
  "PL-147: уже учтённая skipped-запись не считается новой",
  findNewSkipSince([pl147Earlier], [pl147Earlier]) === null &&
    findNewSkipSince(pl147Before, pl147Before) === null
);
// ST-65.1: emit_event обязан возвращать id и статус новой записи истории,
// чтобы результат можно было связать с запуском без ожидания финала.
const runBefore = [
  { id: 41, taskName: "probe", status: "success" },
  { id: 42, taskName: "other", status: "running" },
];
const runAfter = [
  { id: 43, taskName: "probe", status: "running" },
  ...runBefore,
];
check(
  "ST-65.1: новый runId ищется по id снимков до/после старта",
  findNewRunSince(runBefore, runAfter, "probe")?.runId === 43 &&
    findNewRunSince(runBefore, runAfter, "probe")?.status === "running" &&
    findNewRunSince(runBefore, runAfter, "other") === null &&
    findNewRunSince(runBefore, runBefore, "probe") === null
);
// ST-113.1: если история ещё не успела отразить старт, living-запись даёт
// тот же id — вызывающий получает реальный runId вместо «deferred».
const runningBefore = [{ id: 41 }, { id: 42 }];
const runningAfter = [
  { id: 43, taskName: "probe", startedAt: "2026-12-03T10:00:00.000Z" },
  { id: 41, taskName: "probe", startedAt: "2026-12-03T09:00:00.000Z" },
];
check(
  "ST-113.1: новый running-run находится по id вне history-снимка",
  findNewRunningRunSince(runningBefore, runningAfter, "probe")?.runId === 43 &&
    findNewRunningRunSince(runningBefore, runningAfter, "probe")?.status === "running" &&
    findNewRunningRunSince(runningBefore, runningAfter, "other") === null &&
    findNewRunningRunSince(runningBefore, runningBefore, "probe") === null
);
check(
  "ST-113.1: run_task_now опрашивает оба источника и помечает запрет слепого повтора",
  dist.includes("findNewRunningRunSince(beforeRunning, listRunningRecords(), name)") &&
    dist.includes("checkBeforeRetry: true")
);
// ST-115.2: реaper больше не должен превращать успешный preflight в skipped.
const hookRecords = [
  { ts: "2026-12-03T10:00:00.000Z", event: "hook.output", phase: "preFlight", preFlightExitCode: 0 },
  { ts: "2026-12-03T10:00:01.000Z", event: "run.started", status: "running" },
];
check(
  "ST-115.2: exit 0 preflight → status success из structured log",
  deriveHookStatusesFromStructuredRecords(hookRecords).preFlightStatus === "success" &&
    deriveHookStatusesFromStructuredRecords(hookRecords).postFlightStatus === undefined
);
check(
  "ST-115.2: ненулевой exit hook → error, без данных → undefined",
  deriveHookStatusesFromStructuredRecords([
    ...hookRecords,
    { ts: "2026-12-03T10:01:00.000Z", event: "hook.output", phase: "postFlight", postFlightExitCode: 2 },
  ]).postFlightStatus === "error" &&
    deriveHookStatusesFromStructuredRecords([]).preFlightStatus === undefined
);
check(
  "ST-115.2: текстовый лог даёт тот же статус, что и журнал",
  deriveHookStatusesFromLogText("[agent-steward] Pre-flight успешно завершён.").preFlightStatus === "success" &&
    deriveHookStatusesFromLogText("Pre-flight script failed (код 1)").preFlightStatus === "error" &&
    deriveHookStatusesFromLogText("").postFlightStatus === undefined
);
check(
  "ST-115.2: реaper не пишет жёсткие skipped и читает журнал по runId",
  dist.includes("resolveReaperHookStatuses(rec)") &&
    dist.includes("readStructuredLogs({ runId: rec.id") &&
    !dist.includes('undefined, "skipped", "skipped")')
);
// ST-65.7: висящий запуск должен сниматься фоновым дозором по таймауту задачи,
// а не только перед следующим runTaskEntry (PL-138).
const stuckStart = Date.parse("2026-11-30T10:57:07.320Z");
check(
  "ST-65.7: порог использует timeoutSeconds и тишину лога",
  shouldReapStaleRun({
    startedAt: "2026-11-30T10:57:07.320Z",
    logMtimeMs: stuckStart,
    nowMs: stuckStart + 160_000,
    timeoutSeconds: 150,
    staleSeconds: 180,
  }) === true &&
    shouldReapStaleRun({
      startedAt: "2026-11-30T10:57:07.320Z",
      logMtimeMs: stuckStart + 160_000,
      nowMs: stuckStart + 160_000,
      timeoutSeconds: 150,
      staleSeconds: 180,
    }) === false &&
    shouldReapStaleRun({
      startedAt: "2026-11-30T10:57:07.320Z",
      logMtimeMs: stuckStart,
      nowMs: stuckStart + 100_000,
      timeoutSeconds: 150,
      staleSeconds: 180,
    }) === false
);
// ST-65.23: timeoutSeconds должен снимать запуск даже при свежем логе, а
// сообщение PL-138 — называть фактические секунды, а не фиксированные 180.
const timedStart = "2026-12-01T05:53:15.802Z";
check(
  "ST-65.23: жёсткий timeout от старта не зависит от свежести лога",
  shouldReapTimedOutRun({ startedAt: timedStart, nowMs: Date.parse(timedStart) + 91_000, timeoutSeconds: 90 }) === true &&
    shouldReapTimedOutRun({ startedAt: timedStart, nowMs: Date.parse(timedStart) + 89_000, timeoutSeconds: 90 }) === false &&
    shouldReapTimedOutRun({ startedAt: timedStart, nowMs: Date.parse(timedStart) + 200_000 }) === false &&
    shouldReapTimedOutRun({ startedAt: "bad", nowMs: 1, timeoutSeconds: 90 }) === false
);
check(
  "ST-65.23: PL-138 сообщает фактическое время простоя и лимит",
  describeReapedRunIdle({
    startedAt: timedStart,
    logMtimeMs: Date.parse(timedStart) + 70_000,
    nowMs: Date.parse(timedStart) + 107_000,
    timeoutSeconds: 90,
    staleSeconds: 180,
  }) === "прошло 107 с при timeoutSeconds=90 с" &&
    describeReapedRunIdle({
      startedAt: timedStart,
      logMtimeMs: Date.parse(timedStart),
      nowMs: Date.parse(timedStart) + 160_000,
      timeoutSeconds: 200,
      staleSeconds: 180,
    }) === "лог не обновлялся 160 с при лимите 180 с" &&
    describeReapedRunIdle({
      startedAt: timedStart,
      logMtimeMs: Date.parse(timedStart),
      nowMs: Date.parse(timedStart) + 160_000,
      timeoutSeconds: 150,
      staleSeconds: 180,
    }) === "прошло 160 с при timeoutSeconds=150 с"
);
// ST-102.1: истёкший timeoutSeconds и осиротевший запуск должны различаться
// статусом истории и фактической причиной, а не общим PL-138.
const timeoutOutcome = describeStaleRunOutcome({
  startedAt: timedStart,
  logMtimeMs: Date.parse(timedStart) + 70_000,
  nowMs: Date.parse(timedStart) + 107_000,
  timeoutSeconds: 90,
  staleSeconds: 180,
});
const orphanOutcome = describeStaleRunOutcome({
  startedAt: timedStart,
  logMtimeMs: Date.parse(timedStart),
  nowMs: Date.parse(timedStart) + 160_000,
  timeoutSeconds: 200,
  staleSeconds: 180,
});
check(
  "ST-102.1: timeoutSeconds → статус timeout и причина ST-102.1",
  timeoutOutcome.status === "timeout" &&
    timeoutOutcome.reason.includes("ST-102.1") &&
    timeoutOutcome.reason.includes("timeoutSeconds=90") &&
    timeoutOutcome.reason.includes("прошло 107") &&
    !timeoutOutcome.reason.includes("PL-138"),
  timeoutOutcome
);
check(
  "ST-102.1: тишина лога → статус error и причина PL-138",
  orphanOutcome.status === "error" &&
    orphanOutcome.reason.includes("PL-138: осиротевший запуск") &&
    orphanOutcome.reason.includes("лог не обновлялся 160"),
  orphanOutcome
);
// ST-141.3: реапер не должен убивать живой локальный запуск по тишине лога,
// пока не исчерпан grace фаз ожидания (очередь/загрузка/первый токен).
// Воспроизведено 11.12.2026: DOCAUD-4B/9B умирали PL-138 на 184–191 с при
// живом владельце и внешнем Ollama, занятом параллельными сессиями.
const localOllama4B = "ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M";
const localDeferNote = describeLocalReapDefer({
  taskName: "DOCAUD-4B-20261211",
  model: localOllama4B,
  silenceSec: 191,
  staleSeconds: 180,
});
const localOrphanAfterGrace = describeStaleRunOutcome({
  startedAt: timedStart,
  logMtimeMs: Date.parse(timedStart),
  nowMs: Date.parse(timedStart) + 600_000,
  timeoutSeconds: 900,
  staleSeconds: 180,
  model: localOllama4B,
  owner: "DOCAUD-4B-20261211",
});
check(
  "ST-141.3: живой локальный запуск откладывается до grace 3× порога, мёртвый владелец/timeout/облако — нет",
  localModelSilenceLimitSec(180) === 540 &&
    shouldDeferLocalSilenceReap({
      timedOut: false,
      ownerAlive: true,
      model: localOllama4B,
      silenceSec: 191,
      staleSeconds: 180,
    }) === true &&
    shouldDeferLocalSilenceReap({
      timedOut: false,
      ownerAlive: true,
      model: localOllama4B,
      silenceSec: 539,
      staleSeconds: 180,
    }) === true &&
    shouldDeferLocalSilenceReap({
      timedOut: false,
      ownerAlive: true,
      model: localOllama4B,
      silenceSec: 540,
      staleSeconds: 180,
    }) === false &&
    shouldDeferLocalSilenceReap({
      timedOut: false,
      ownerAlive: false,
      model: localOllama4B,
      silenceSec: 191,
      staleSeconds: 180,
    }) === false &&
    shouldDeferLocalSilenceReap({
      timedOut: true,
      ownerAlive: true,
      model: localOllama4B,
      silenceSec: 191,
      staleSeconds: 180,
    }) === false &&
    shouldDeferLocalSilenceReap({
      timedOut: false,
      ownerAlive: true,
      model: "anthropic/claude-sonnet-4-5",
      silenceSec: 191,
      staleSeconds: 180,
    }) === false &&
    localDeferNote.includes("ST-141.3") &&
    localDeferNote.includes("DOCAUD-4B-20261211") &&
    localDeferNote.includes(localOllama4B) &&
    localOrphanAfterGrace.status === "error" &&
    localOrphanAfterGrace.reason.includes("PL-138: осиротевший запуск") &&
    localOrphanAfterGrace.reason.includes("ST-141.3") &&
    localOrphanAfterGrace.reason.includes(localOllama4B) &&
    localOrphanAfterGrace.reason.includes("540"),
  { localDeferNote, localOrphanAfterGrace }
);
// QA-HYB-6: облачный медленный-но-живой агент не должен умирать по тишине
// лога при живом владельце (инцидент HYB02-C-*: stale 181–188 с).
const cloudDeferNote = describeCloudReapDefer({
  taskName: "HYB02-C-ru-docs-drift",
  model: "anthropic/claude-sonnet-4-5",
  silenceSec: 188,
  staleSeconds: 180,
});
check(
  "QA-HYB-6: живой облачный запуск откладывается до 2× порога тишины; мёртвый владелец/timeout/локальная — нет",
  cloudModelSilenceLimitSec(180) === 360 &&
    shouldDeferCloudSilenceReap({ timedOut: false, ownerAlive: true, model: "anthropic/claude-sonnet-4-5", silenceSec: 188, staleSeconds: 180 }) === true &&
    shouldDeferCloudSilenceReap({ timedOut: false, ownerAlive: true, model: "anthropic/claude-sonnet-4-5", silenceSec: 359, staleSeconds: 180 }) === true &&
    shouldDeferCloudSilenceReap({ timedOut: false, ownerAlive: true, model: "anthropic/claude-sonnet-4-5", silenceSec: 360, staleSeconds: 180 }) === false &&
    shouldDeferCloudSilenceReap({ timedOut: false, ownerAlive: false, model: "anthropic/claude-sonnet-4-5", silenceSec: 188, staleSeconds: 180 }) === false &&
    shouldDeferCloudSilenceReap({ timedOut: true, ownerAlive: true, model: "anthropic/claude-sonnet-4-5", silenceSec: 188, staleSeconds: 180 }) === false &&
    shouldDeferCloudSilenceReap({ timedOut: false, ownerAlive: true, model: localOllama4B, silenceSec: 188, staleSeconds: 180 }) === false &&
    cloudDeferNote.includes("QA-HYB-6") &&
    cloudDeferNote.includes("HYB02-C-ru-docs-drift"),
  { cloudDeferNote }
);
// ST-128.2: reaper-таймаут обязан сохранить delegationFailure, exit-код и
// хвост лога — раньше история показывала status:"timeout" без кода отказа.
const reaperTimeoutWithTail = describeStaleRunOutcome({
  startedAt: timedStart,
  logMtimeMs: Date.parse(timedStart) + 70_000,
  nowMs: Date.parse(timedStart) + 107_000,
  timeoutSeconds: 90,
  staleSeconds: 180,
  logTail: "Ожидание ответа модели\nST102-OS-PROBE: запуск\nТаймаут: задача ST102-OS-PROBE",
  model: "ollama/qwen3-light:latest",
  owner: "ST102-OS-PROBE",
});
const reaperFailure = readDelegationFailure(reaperTimeoutWithTail.reason);
check(
  "ST-128.2: reaper-таймаут пишет delegationFailure reason=timeout, exitCode=124 и хвост лога",
  reaperTimeoutWithTail.status === "timeout" &&
    reaperFailure?.reason === "timeout" &&
    reaperFailure?.exitCode === 124 &&
    reaperFailure?.model === "ollama/qwen3-light:latest" &&
    reaperFailure?.owner === "ST102-OS-PROBE" &&
    /Таймаут: задача ST102-OS-PROBE/.test(reaperFailure?.detail ?? "") &&
    /хвост лога:.*Ожидание ответа модели/.test(reaperFailure?.detail ?? ""),
  reaperFailure,
);
// ST-113.3: run_task_now обязан вернуть code/hint/retryable вместо голой строки.
const runNowShutdownError = new PluginShutdownError(
  "Плагин выгружается",
  "Повторите после перезапуска",
  { shuttingDown: true, reason: "plugin unload", startedAt: new Date().toISOString(), pid: process.pid, activeCount: 0, unloadCompleted: true, lastAutoReset: null },
);
const runNowFailure = describeRunNowFailure(runNowShutdownError);
check(
  "ST-113.3: ошибка run_task_now содержит code/hint/retryable и состояние ворот",
  runNowFailure.code === "PLUGIN_SHUTTING_DOWN" &&
    runNowFailure.hint === "Повторите после перезапуска" &&
    runNowFailure.retryable === true &&
    runNowFailure.shutdown?.state?.shuttingDown === true &&
    describeRunNowFailure(new Error("обычная ошибка")).code === undefined,
  runNowFailure,
);
const reaperSource = fs.readFileSync(new URL("../../dist/index.js", import.meta.url), "utf8");
// ST-88.1/ST-128.2: диагностика вынесена в отдельный доменный модуль.
const reaperDiagnosticsSource = fs.readFileSync(
  new URL("../../dist/core/reaper-diagnostics.js", import.meta.url),
  "utf8",
);
check(
  "ST-65.23: дозор применяет timeoutSeconds и фактический простой в причине",
  reaperDiagnosticsSource.includes("shouldReapTimedOutRun(") &&
    reaperDiagnosticsSource.includes("describeReapedRunIdle(") &&
    reaperDiagnosticsSource.includes("describeStaleRunOutcome(") &&
    reaperSource.includes("outcome.status") &&
    !reaperSource.includes("лог не обновлялся ${staleSec} с")
);
check(
  "ST-107.3: реапер передаёт definition.model в finishRun",
  reaperSource.includes("staleDefinition?.model") && reaperSource.includes("finishRun("),
);
check(
  "ST-128.2: реапер передаёт хвост лога и код отказа в describeStaleRunOutcome",
  reaperSource.includes("readReaperLogTail(") &&
    reaperSource.includes("logTail: await readReaperLogTail(rec.taskName)") &&
    reaperDiagnosticsSource.includes("formatDelegationFailure(") &&
    reaperDiagnosticsSource.includes("exitCode: 124"),
);
const reaper = startStaleRunReaper(60_000);
check("ST-65.7: фоновый дозор запускается и останавливается", typeof reaper.dispose === "function");
check(
  "FAZA-A (PL-138): mtime лога имеет приоритет над startedAt",
  reaperLogReferenceMs(1_700_000_000_000, "2026-01-01T00:00:00.000Z") === 1_700_000_000_000,
);
check(
  "FAZA-A (PL-138): при отсутствии лога время берётся из startedAt",
  reaperLogReferenceMs(null, "2026-01-01T00:00:00.000Z") === Date.parse("2026-01-01T00:00:00.000Z"),
);
check(
  "FAZA-A (PL-138): мtime=0 и невалидная дата не дают опоры для дозора",
  reaperLogReferenceMs(0, "not-a-date") === null && reaperLogReferenceMs(Number.NaN, "") === null,
);
check(
  "FAZA-A (PL-138): дозор не пропускает запись без лога",
  reaperSource.includes("reaperLogReferenceMs(logMtimeMs") &&
    reaperDiagnosticsSource.includes("reaperLogReferenceMs"),
);
reaper.dispose();
{
  // ST-65.22: осиротевший PL-138-запуск оставляет лок задачи и checkout-lock
  // с мёртвым PID; следующий запуск получает PL-121. Чужой живой lock трогать
  // нельзя — это критическая секция другой задачи.
  const lockDir = LOCK_DIR;
  fs.mkdirSync(lockDir, { recursive: true });
  const taskName = "ST65-22-Orphan";
  const foreignName = "ST65-22-Foreign";
  const deadPid = 987654321;
  const ownerLock = path.join(lockDir, `${sanitizeName(taskName)}.lock`);
  const foreignLock = path.join(lockDir, `${sanitizeName(foreignName)}.lock`);
  const checkoutRoot = path.join(tempRoot, "st65-22-checkout");
  const checkout = checkoutLockPath(checkoutRoot);
  const token = `${deadPid}-2026-01-01T00:00:00.000Z`;
  fs.writeFileSync(ownerLock, token);
  fs.writeFileSync(foreignLock, `${process.pid}-2026-01-01T00:00:00.000Z`);
  fs.writeFileSync(checkout, token);
  const released = await releaseOrphanedRunLocks({
    taskName,
    checkoutRoot,
    ownerPid: deadPid,
  });
  check(
    "ST-65.22: мёртвые локи задачи и чек-аута снимаются, живой чужой остаётся",
    released.includes(ownerLock) &&
      released.includes(checkout) &&
      !fs.existsSync(ownerLock) &&
      !fs.existsSync(checkout) &&
      fs.existsSync(foreignLock)
  );
  check("ST-65.22: снято ровно два осиротевших lock-артефакта", released.length === 2);
  const runNowSource = fs.readFileSync(
    new URL("../../dist/core/scheduler/run-now.js", import.meta.url),
    "utf8"
  );
  check(
    "ST-65.22: PL-138-дозор вызывает снятие физических локов",
    reaperSource.includes("releaseOrphanedRunLocks({") &&
      reaperSource.includes("ST-65.22: сняты lock'ы") &&
      runNowSource.includes("export async function releaseOrphanedRunLocks")
  );
  fs.rmSync(foreignLock, { force: true });
}
// ST-65.2: QV-1-заглушка ОС должна быть явно раскрыта в ответе schedule_task.
check(
  "ST-65.2: не-cron триггер раскрывает OS-заглушку, cron/once — нет",
  describeOsStub("mcp-event")?.active === true &&
    describeOsStub("file")?.note.includes("31.12.2099") === true &&
    describeOsStub("cron") === null &&
    describeOsStub("once") === null &&
    describeOsStub(undefined) === null
);
const emitSource = fs.readFileSync(new URL("../../dist/index.js", import.meta.url), "utf8");
check(
  "ST40-PLUGIN-2: emit_event различает triggered/skipped и код skipped",
  emitSource.includes("activeCheckoutLock(checkoutRoot)") &&
    emitSource.includes("findNewSkipSince(before, after)") &&
    emitSource.includes("findNewRunSince(beforeRows") &&
    emitSource.includes("runs.push({ name: def.name, ...runInfo })") &&
    emitSource.includes("...(osStub ? { osStub } : {})") &&
    emitSource.includes("...(osStub ? [osStub.note] : [])") &&
    emitSource.includes("skipped.push({ name: def.name, reason: deferralReason })") &&
    emitSource.includes("const deferralReason = `${activeLock.reason}${checkoutNote}`") &&
    emitSource.includes("run.skipped === true") &&
    emitSource.includes('? "skipped"') &&
    emitSource.includes('tool.event.skipped')
);
// ST-65.12: живой зонд дал triggered:[probe] и runs:[], хотя history позже
// показала runId. Старое окно 75×10 мс короче времени записи running (~1 с).
check(
  "ST-65.12: emit_event ждёт запись запуска дольше окна skipped и помечает deferred",
  emitSource.includes("EVENT_RUN_POLL_INTERVAL_MS = 100") &&
    emitSource.includes("EVENT_RUN_POLL_ATTEMPTS = 25") &&
    emitSource.includes("deferred.push(def.name)") &&
    emitSource.includes("const deferredNote =") &&
    emitSource.includes("deferred,")
);
{
  const empty = JSON.parse(
    (await handlers.emit_event({ eventName: "st65.none.subscribers.probe" })).content
  );
  check(
    "ST-65.12: emit_event без подписчиков возвращает deferred массивом",
    empty.success === true &&
      empty.code === "no_subscribers" &&
      Array.isArray(empty.deferred) &&
      empty.deferred.length === 0 &&
      Array.isArray(empty.runs)
  );
}
// ST-65.38/65.39: success должен означать реальный старт, а не публикацию.
check(
  "ST-65.38: success только при старте или отсутствии подписчиков",
  emitEventSuccess(0, 0) === true &&
    emitEventSuccess(1, 0) === false &&
    emitEventSuccess(1, 1) === true &&
    emitEventPartial(2, 1, 1) === true &&
    emitEventPartial(1, 0, 1) === false &&
    emitEventPartial(1, 1, 0) === false
);
check(
  "ST-65.38: start_failed/skipped без старта не выглядят успехом",
  emitSource.includes("const success = emitEventSuccess(matched.length, triggered.length)") &&
    emitSource.includes("const partial = emitEventPartial(") &&
    emitSource.includes("partial,") &&
    emitSource.includes("success,")
);
// ST-65.26: hot-reload может закрыть ворота выгрузки на 30 с, хотя активных
// операций нет. emit_event раньше возвращал только общий текст — клиент не
// понимал, это сбой подписчика или временное состояние плагина.
{
  const startedAt = new Date(Date.now() - 10_000).toISOString();
  const state = {
    shuttingDown: true,
    reason: "plugin unload",
    startedAt,
    pid: process.pid,
    activeCount: 0,
    unloadCompleted: false,
    lastAutoReset: null,
  };
  const shutdownError = new PluginShutdownError(
    "Плагин выгружается: новые запуски не принимаются.",
    "Повторите после перезапуска плагина.",
    state
  );
  const parsed = describeEventShutdownFailure(
    shutdownError,
    Date.parse(startedAt) + 10_000
  );
  check(
    "ST-65.26: shutdown-ошибка отдаёт код, состояние ворот и retryAfterMs",
    parsed?.code === "PLUGIN_SHUTTING_DOWN" &&
      parsed.state.shuttingDown === true &&
      parsed.state.activeCount === 0 &&
      parsed.retryable === true &&
      parsed.hint.includes("Повторите") &&
      parsed.retryAfterMs === Math.max(0, SHUTDOWN_STALE_GATE_MS - 10_000)
  );
  check(
    "ST-65.26: обычная ошибка не маскируется под shutdown",
    describeEventShutdownFailure(new Error("boom")) === null
  );
  check(
    "ST-65.26: emitEventCore кладёт shutdown в failed и в корень ответа",
    emitSource.includes("describeEventShutdownFailure(err)") &&
      emitSource.includes("...(shutdown ? { shutdown } : {})") &&
      emitSource.includes("ST-65.26:") &&
      emitSource.includes("retryAfterMs")
  );
}
// ST-65.11: без workingDirectory локальный агент стартовал из домашнего
// каталога харнесса и не видел ROADMAP чек-аута. По умолчанию берём корень
// загруженного плагина, но не перетираем явно указанный каталог.
{
  const { resolveTaskDefaultDirectory } = await import("../../dist/version.js");
  const pluginRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
  const other = path.join(os.tmpdir(), "st65-explicit-project");
  const original = process.cwd();
  let fromHome;
  try {
    process.chdir(os.homedir());
    fromHome = resolveTaskDefaultDirectory();
  } finally {
    process.chdir(original);
  }
  check(
    "ST-65.11: home/cwd заменяется чек-аутом, явный каталог сохраняется",
    fromHome === pluginRoot &&
      resolveTaskDefaultDirectory(os.homedir()) === pluginRoot &&
      resolveTaskDefaultDirectory(other) === other,
    JSON.stringify({ fromHome, pluginRoot, other })
  );
  check(
    "ST-65.11: schedule/run_task_now/emit_event используют каталог плагина",
    (emitSource.match(/resolveTaskDefaultDirectory\(projectDirectory\)/g) || []).length >= 4
  );
}
const rpcSource = fs.readFileSync(new URL("../../dist/index.js", import.meta.url), "utf8");
const rpcStart = rpcSource.indexOf("emit_event: async (");
const rpcHandler = rpcSource.slice(rpcStart, rpcStart + 300);
check(
  "PL-35: RPC-хендлер использует общий обработчик emit_event",
  rpcStart >= 0 &&
    rpcHandler.includes("emitEventCore") &&
    !rpcHandler.includes("normalizePriority")
);

// PL-53: отказ старта по событийному триггеру обязан попадать в историю и
// структурированный журнал, а не только в console.error хоста.
const eventStart = rpcSource.indexOf("async function scheduleEventRun(");
const eventBody = rpcSource.slice(eventStart, eventStart + 2000);
check(
  "PL-53: отказ scheduleEventRun пишется в историю и журнал",
  eventStart >= 0 &&
    /recordRun\(taskName,\s*"error"/.test(eventBody) &&
    eventBody.includes('event: "trigger.start_failed"') &&
    eventBody.includes("reason,")
);

// QV-3: emit_event различает подписчиков по mcpEvent.server.
const qv3Def = (server, event = "deploy.done") => ({
  name: `qv3-${server}`,
  triggerType: "mcp-event",
  mcpEvent: { server, event },
});
const qv3Github = qv3Def("github");
const qv3Jira = qv3Def("jira");
check(
  "QV-3: emitEventSchema принимает server",
  emitEventSchema.safeParse({ eventName: "deploy.done", server: "github" }).success &&
    emitEventSchema.safeParse({ eventName: "deploy.done" }).success
);
// ST-63.12: Code Mode / MCP получают те же поля, что и mcpEvent в schedule_task.
check(
  "ST-63.12: emitEventSchema принимает алиас event вместо eventName",
  emitEventSchema.safeParse({ event: "deploy.done" }).success &&
    emitEventSchema.safeParse({ event: "deploy.done", eventName: "ignored.done" }).success &&
    !emitEventSchema.safeParse({ event: "" }).success
);
check(
  "ST-63.12: resolveEventName нормализует алиас и приоритет полей",
  resolveEventName({ event: " deploy.done " }) === "deploy.done" &&
    resolveEventName({ eventName: " canonical.done ", event: "alias.done" }) === "canonical.done" &&
    resolveEventName({ eventName: "  ", event: "" }) === undefined &&
    resolveEventName({}) === undefined
);
check(
  "QV-3: сервер учитывается при сопоставлении подписки",
  matchesMcpEventSubscription(qv3Github, "DEPLOY.DONE", "GitHub") === true &&
    matchesMcpEventSubscription(qv3Github, "deploy.done", "jira") === false &&
    matchesMcpEventSubscription(qv3Jira, "deploy.done", "github") === false
);
check(
  "QV-3: без server сохраняется обратная совместимость",
  matchesMcpEventSubscription(qv3Github, "deploy.done") === true &&
    matchesMcpEventSubscription(qv3Jira, "deploy.done", "   ") === true &&
    matchesMcpEventSubscription({ name: "cron", triggerType: "cron" }, "deploy.done") === false
);

// PL-48: definition может быть сохранена с алиасом eventName — матчер должен
// через normalizeMcpEventTrigger, иначе задача не получит событие.
const pl48Def = (mcpEvent) => ({ name: "pl48-alias", triggerType: "mcp-event", mcpEvent });
check(
  "PL-48: матчер понимает алиас eventName в сохранённой задаче",
  matchesMcpEventSubscription(pl48Def({ server: "agent-steward", eventName: "qa.pl48.start" }), "QA.PL48.START", "AGENT-STEWARD") === true &&
    matchesMcpEventSubscription(pl48Def({ server: "github", event: "qa.pl48.start", eventName: "ignored" }), "ignored") === false &&
    matchesMcpEventSubscription(pl48Def({ eventName: "qa.pl48.start", filter: "ok = true" }), "qa.pl48.start", undefined, { ok: true }) === true &&
    matchesMcpEventSubscription(pl48Def({ eventName: "qa.pl48.start", filter: "ok = true" }), "qa.pl48.start", undefined, { ok: false }) === false
);

// PL-42: mcpEvent принимает и event, и алиас eventName (совместимость с emit_event).
check(
  "PL-42: схема schedule_task принимает eventName и event",
  scheduleTaskSchema.safeParse({
    name: "pl42-alias",
    schedule: "",
    prompt: "probe",
    triggerType: "mcp-event",
    mcpEvent: { server: "github", eventName: "deploy.done" },
  }).success &&
    scheduleTaskSchema.safeParse({
      name: "pl42-event",
      schedule: "",
      prompt: "probe",
      triggerType: "mcp-event",
      mcpEvent: { server: "github", event: "deploy.done" },
    }).success
);

const pl42Alias = normalizeMcpEventTrigger({ server: "github", eventName: " deploy.done " });
const pl42Event = normalizeMcpEventTrigger({
  server: "github",
  event: "deploy.done",
  filter: "repo=x",
});
check(
  "PL-42: eventName создаёт задачу с event из алиаса",
  pl42Alias?.event === "deploy.done" && pl42Alias?.server === "github"
);
check(
  "PL-42: mcpEvent.event работает как раньше (server + filter)",
  pl42Event?.event === "deploy.done" &&
    pl42Event?.server === "github" &&
    pl42Event?.filter === "repo=x"
);
check(
  "PL-42: при конфликте полей event имеет приоритет над eventName",
  normalizeMcpEventTrigger({
    server: "github",
    event: "deploy.done",
    eventName: "deploy.failed",
  })?.event === "deploy.done"
);
const pl42Missing = JSON.parse(
  (
    await handlers.schedule_task({
      name: "pl42-no-event",
      schedule: "",
      prompt: "probe",
      triggerType: "mcp-event",
      mcpEvent: { server: "github" },
    })
  ).content
);
check(
  "PL-42: без event и eventName schedule_task возвращает ошибку",
  pl42Missing.success === false &&
    /mcpEvent\.event/.test(pl42Missing.error) &&
    /mcpEvent\.eventName/.test(pl42Missing.error)
);
// CR-13: каждый success:false несёт message (зеркало error) — потребитель,
 // читающий только message как на success-пути, не видит «тишины».
check(
  "CR-13: schedule_task success:false дублирует error в message",
  pl42Missing.success === false &&
    typeof pl42Missing.message === "string" &&
    pl42Missing.message === pl42Missing.error &&
    pl42Missing.message.length > 0
);
const cr13Once = JSON.parse(
  (
    await handlers.schedule_task({
      name: "cr13-no-runat",
      schedule: "",
      prompt: "probe",
      triggerType: "once",
    })
  ).content
);
check(
  "CR-13: once без runAt возвращает success:false с message",
  cr13Once.success === false &&
    typeof cr13Once.message === "string" &&
    cr13Once.message === cr13Once.error &&
    cr13Once.message.length > 0
);
const cr13EmptyName = JSON.parse(
  (
    await handlers.schedule_task({
      name: "",
      schedule: "",
      prompt: "probe",
      triggerType: "once",
      runAt: "2030-01-01T00:00:00Z",
    })
  ).content
);
check(
  "CR-13: пустое имя возвращает success:false с message (catch создания)",
  cr13EmptyName.success === false &&
    typeof cr13EmptyName.message === "string" &&
    cr13EmptyName.message === cr13EmptyName.error &&
    cr13EmptyName.message.length > 0
);
// TI-1: явный taskClass в schedule_task сохраняется в определение и виден
// в dry_run preset, даже если tools намекают на другой класс.
const ti1Created = JSON.parse(
  (
    await handlers.schedule_task({
      name: "ti1-explicit-triage",
      schedule: "0 9 * * *",
      prompt: "TI-1 explicit taskClass probe",
      triggerType: "once",
      runAt: "2030-01-01T00:00:00Z",
      workingDirectory: process.cwd(),
      model: "ollama/mimo-v2.6:9b",
      allowedTools: ["read", "write"],
      taskClass: "triage",
    })
  ).content
);
check(
  "TI-1: schedule_task принимает явный taskClass",
  ti1Created.success === true,
  JSON.stringify(ti1Created)
);
const ti1Dry = JSON.parse((await handlers.dry_run({ name: "ti1-explicit-triage" })).content);
check(
  "TI-1: dry_run preset следует явному taskClass, а не inferred из tools",
  ti1Dry.tasks?.[0]?.toolPolicy?.preset === "triage" &&
    ti1Dry.tasks?.[0]?.toolPolicy?.taskClass === "triage" &&
    ti1Dry.tasks?.[0]?.toolPolicy?.capped === false,
  JSON.stringify(ti1Dry.tasks?.[0]?.toolPolicy ?? null)
);
const ti1Updated = JSON.parse(
  (await handlers.update_task({ name: "ti1-explicit-triage", taskClass: "read-only" })).content
);
const ti1DryUpdated = JSON.parse((await handlers.dry_run({ name: "ti1-explicit-triage" })).content);
check(
  "TI-1: update_task меняет явный taskClass",
  ti1Updated.success === true &&
    ti1DryUpdated.tasks?.[0]?.toolPolicy?.taskClass === "read-only",
  JSON.stringify(ti1DryUpdated.tasks?.[0]?.toolPolicy ?? null)
);
await handlers.delete_task({ name: "ti1-explicit-triage" });
// ST-65.14: живой зонд показал «Tool did not return its declared output» —
// V2 требует output и на success-пути, хотя V1 по-прежнему читает content.
const st65RawResult = await handlers.schedule_task({
  name: "st65-no-event",
  schedule: "",
  prompt: "probe",
  triggerType: "mcp-event",
  mcpEvent: { server: "github" },
});
check(
  "ST-65.14: schedule_task дублирует content в output (объявленная схема)",
  st65RawResult.output !== undefined &&
    typeof st65RawResult.content === "string" &&
    JSON.stringify(st65RawResult.output) === st65RawResult.content
);

// ST-65.9: без ОС-заглушки schtasks /run падает, хотя история уже пишет running.
check(
  "ST-65.9: прямой старт без schtasks разрешён только для event/file/git",
  shouldDirectStartForTrigger("mcp-event") === true &&
    shouldDirectStartForTrigger("file") === true &&
    shouldDirectStartForTrigger("git") === true &&
    shouldDirectStartForTrigger("cron") === false &&
    shouldDirectStartForTrigger("once") === false &&
    shouldDirectStartForTrigger(undefined) === false
);
const st65RunSource = fs.readFileSync(new URL("../../dist/index.js", import.meta.url), "utf8");
check(
  "ST-65.9: runTaskEntry поднимает обёртку напрямую при пропаже ОС-заглушки",
  /shouldDirectStartForTrigger\(definition\.triggerType\)/.test(st65RunSource) &&
    /isTaskNotFoundSchtasksError\(err\)/.test(st65RunSource) &&
    /startWrapperDirectly\(name\)/.test(st65RunSource) &&
    /run-\$\{sanitizeName\(name\)\}/.test(st65RunSource)
);

// ST-65.10: источник события опционален по справке скилла и по матчеру
// (matchesMcpEventSubscription сравнивает server только если он передан).
const st65NoServer = {
  name: "st65-no-server",
  prompt: "probe",
  triggerType: "mcp-event",
  mcpEvent: { event: "st65.probe.done" },
};
const st65NoServerUpdate = {
  name: "st65-no-server",
  triggerType: "mcp-event",
  mcpEvent: { event: "st65.probe.done" },
};
check(
  "ST-65.10: schedule_task/coreScheduleTaskSchema принимают mcpEvent без server",
  coreScheduleTaskSchema.safeParse(st65NoServer).success === true &&
    scheduleTaskSchema.safeParse(st65NoServer).success === true &&
    coreScheduleTaskSchema.parse(st65NoServer).mcpEvent?.server === ""
);
check(
  "ST-65.10: update_task/coreUpdateTaskSchema принимают mcpEvent без server",
  coreUpdateTaskSchema.safeParse(st65NoServerUpdate).success === true &&
    updateTaskSchema.safeParse(st65NoServerUpdate).success === true &&
    coreUpdateTaskSchema.parse(st65NoServerUpdate).mcpEvent?.server === ""
);
check(
  "ST-65.10: нормализация и RPC сохраняют обратную совместимость",
  normalizeMcpEventTrigger({ event: "st65.probe.done" })?.server === "" &&
    fs.readFileSync(new URL("../../dist/rpc.js", import.meta.url), "utf8").includes('required: ["event"]') &&
    !fs.readFileSync(new URL("../../dist/rpc.js", import.meta.url), "utf8").includes('required: ["server", "event"]')
);
check(
  "PL-42: path schedule_task использует общую нормализацию",
  /normalizeMcpEventTrigger\(mcpEvent\)/.test(rpcSource)
);

// ST-96.4: сквозной regression с непустым mcpEvent.server: schedule_task →
// list_tasks → emit_event. Checkout-lock заставляет emit_event отложить запуск,
// поэтому тест не спавнит агента и остаётся детерминированным.
{
  const st96Name = "ST96-4-Server-Regression";
  const st96Event = "st96.server.regression";
  const st96Server = "agent-steward";
  const st96Root = path.join(tempRoot, "st96-server-regression");
  fs.mkdirSync(st96Root, { recursive: true });
  const created = JSON.parse((await handlers.schedule_task({
    name: st96Name,
    prompt: "ST-96.4 regression marker",
    triggerType: "mcp-event",
    mcpEvent: { server: st96Server, eventName: st96Event },
    workingDirectory: st96Root,
  })).content);
  check(
    "ST-96.4: schedule_task сохраняет непустой mcpEvent.server",
    created.success === true && created.task?.mcpEvent?.server === st96Server,
    JSON.stringify(created.task?.mcpEvent)
  );
  const listed = JSON.parse((await handlers.list_tasks({})).content);
  const listedTask = listed.tasks?.find((task) => task.name === st96Name);
  check(
    "ST-96.4: list_tasks возвращает непустой server из definition",
    listedTask?.mcpEvent?.server === st96Server &&
      listedTask?.mcpEvent?.event === st96Event,
    JSON.stringify(listedTask?.mcpEvent)
  );
  const def = getTask(st96Name);
  check(
    "ST-96.4: matchesMcpEventSubscription различает server",
    matchesMcpEventSubscription(def, st96Event, st96Server) === true &&
      matchesMcpEventSubscription(def, st96Event, "another-server") === false &&
      matchesMcpEventSubscription(def, st96Event) === true
  );
  const wrong = await emitEventCore(st96Event, {}, "another-server", "st96-wrong");
  check(
    "ST-96.4: emit_event с чужим server → no_subscribers",
    wrong.code === "no_subscribers" && wrong.matched.length === 0,
    JSON.stringify(wrong)
  );
  const lock = checkoutLockPath(st96Root);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, `${process.pid}-${new Date().toISOString()}`);
  try {
    const right = await emitEventCore(st96Event, {}, st96Server, "st96-right");
    check(
      "ST-96.4: emit_event с нужным server находит подписчика",
      right.matched.includes(st96Name) &&
        right.skipped.some((item) => item.name === st96Name) &&
        right.triggered.length === 0,
      JSON.stringify(right)
    );
  } finally {
    fs.rmSync(lock, { force: true });
    await handlers.delete_task({ name: st96Name });
  }
}

// PL-4: get_metrics отдаёт toolBlocked как показатель политики (а не ошибку).
const metricsPayload = JSON.parse((await handlers.get_metrics({})).content);
check(
  "PL-4: get_metrics содержит счётчик toolBlocked",
  typeof metricsPayload.metrics.toolBlocked === "number" && metricsPayload.metrics.toolBlocked >= 0
);

// QV-11.1: офлайн-оценка поверхности инструментов без вызова модели.
const { measureToolSurface } = await import("../../dist/core/usage-surface.js");
// QV-11.1: реальный офлайн-токенайзер, без вызовов модели и без chars→tokens.
const { encode } = await import("gpt-tokenizer");
const countTokens = (text) => encode(text).length;
const surface = measureToolSurface(createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "all" }), {
  countTokens,
});
const coreSurface = measureToolSurface(defaultSpecs, { countTokens });
console.log(
  `QV-11.1 surface: ${surface.tools} tools, ${surface.descriptionCount} descriptions, ` +
    `${surface.descriptionChars} description chars, ~${surface.estimatedTokens} tokens`,
);
console.log(
  `T-1/T-2 core surface: ${coreSurface.tools} tools, ~${coreSurface.estimatedTokens} tokens`,
);
check(
  "QV-11.1: оценка поверхности инструментов детерминирована",
  surface.tools === 37 &&
    surface.descriptionCount > 0 &&
    surface.descriptionCount <= surface.tools &&
    surface.descriptionChars > 0 &&
    surface.estimatedTokens > surface.descriptionChars / 4
);
// ST-ART-1 (2026-12-18): поле artifacts в schedule_*/update_* добавило ~808
// токенов к core-поверхности (5219 → 6027); потолок поднят 6000 → 6200.
check(
  `T-1.2/T-1.4: дефолтный профиль ≤ 6.2k токенов (факт: ${coreSurface.estimatedTokens})`,
  coreSurface.tools === 11 &&
    coreSurface.estimatedTokens > 0 &&
    coreSurface.estimatedTokens <= 6200 &&
    coreSurface.estimatedTokens < surface.estimatedTokens / 3
);

// --- Деталь 3.11: диета core-схем без потери возможностей ---
{
  const {
    coreScheduleTaskSchema,
    scheduleTaskSchema,
    compactHistoryRecords,
  } = await import("../../dist/index.js");
  const coreKeys = Object.keys(coreScheduleTaskSchema.shape);
  const fullKeys = Object.keys(scheduleTaskSchema.shape);
  check(
    "3.11: core сохраняет все базовые поля (возможности не потеряны)",
    ["name", "schedule", "prompt", "model", "timeoutSeconds", "qualityGate",
      "workingDirectory", "worktree", "tokenBudget", "allowedTools", "deniedTools",
      "triggerType"].every((key) => coreKeys.includes(key))
  );
  check(
    "3.11: advanced-поля по-прежнему вынесены из core",
    !coreKeys.includes("matrix") && !coreKeys.includes("dependsOn") &&
      fullKeys.includes("matrix") && fullKeys.includes("dependsOn")
  );
  check(
    "3.11: описания core короче полных, а advanced сохраняет подробности",
    coreScheduleTaskSchema.shape.schedule.description.length <
      scheduleTaskSchema.shape.schedule.description.length &&
      scheduleTaskSchema.shape.schedule.description.includes("5 fields")
  );
  // Реальная экономия — в тексте описаний, который уходит провайдеру.
  // JSON.stringify(zod) считает внутренние обёртки, поэтому сравниваем
  // именно суммарную длину описаний одних и тех же полей.
  const descLen = (schema, keys) =>
    keys.reduce((sum, key) => sum + (schema.shape[key]?.description?.length ?? 0), 0);
  const coreDescChars = descLen(coreScheduleTaskSchema, coreKeys);
  const fullDescChars = descLen(scheduleTaskSchema, coreKeys);
  check(
    `3.11: описания core легче полных (${coreDescChars} < ${fullDescChars} символов)`,
    coreDescChars < fullDescChars && fullDescChars - coreDescChars > 500
  );
  const longError = "x".repeat(1000);
  const original = [{ taskName: "a", error: longError }, { taskName: "b", error: "short" }];
  const compacted = compactHistoryRecords(original);
  check(
    "3.11: compactHistoryRecords урезает длинный error и не мутирует исходник",
    compacted[0].error.length < longError.length &&
      compacted[0].error.endsWith("…[truncated]") &&
      compacted[1].error === "short" &&
      original[0].error === longError
  );
}

// QA-PORT-4: event-driven задачи доступны в core-профиле. Короткое поле
// mcpEvent и инструмент emit_event переведены в core. QA-D316-2: цепочки
// nextTaskOnSuccess/nextTaskOnError — тоже плоские строки, поэтому больше
// не требуют admin-профиля (бывший PL-129).
{
  const coreShape = coreScheduleTaskSchema.shape;
  const fullShape = scheduleTaskSchema.shape;
  check(
    "QA-PORT-4/QA-D316-2: coreScheduleTaskSchema.shape содержит mcpEvent и обе цепочки",
    "mcpEvent" in coreShape &&
      "nextTaskOnSuccess" in coreShape &&
      "nextTaskOnError" in coreShape
  );
  check(
    "QA-D316-2: полная scheduleTaskSchema содержит обе цепочки",
    "nextTaskOnSuccess" in fullShape && "nextTaskOnError" in fullShape
  );
  const localeHints = ["en", "ru", "zh", "tr"].map((locale) => {
    const catalog = JSON.parse(
      fs.readFileSync(new URL(`../../locales/${locale}.json`, import.meta.url), "utf8")
    );
    return catalog["tool.error.mcpEventRequired"] ?? "";
  });
  check(
    "QA-PORT-4: все 4 локали упоминают mcpEvent/emit_event, admin-профиль и nextTaskOnSuccess",
    localeHints.every(
      (hint) =>
        hint.includes("mcpEvent") &&
        hint.includes("emit_event") &&
        hint.includes("schedule_advanced") &&
        hint.includes("AGENT_STEWARD_TOOL_PROFILE=all") &&
        hint.includes("nextTaskOnSuccess")
    )
  );
}

// QA-D316-2: цепочки, принятые core-профилем, доходят до definition и view.
// Задачу в ОС не регистрируем (schtasks не трогаем): проверяем форму,
// сохранённое определение и маппинг в list_tasks по исходнику dist/index.js.
{
  const parsed = coreScheduleTaskSchema.parse({
    name: "qa-d316-2-chain-probe",
    schedule: "0 4 * * *",
    prompt: "probe",
    nextTaskOnSuccess: "qa-d316-2-on-success",
    nextTaskOnError: "qa-d316-2-on-error",
  });
  check(
    "QA-D316-2: core-схема сохраняет оба поля в разобранных данных",
    parsed.nextTaskOnSuccess === "qa-d316-2-on-success" &&
      parsed.nextTaskOnError === "qa-d316-2-on-error"
  );
  saveTask(parsed);
  const stored = getTask("qa-d316-2-chain-probe");
  check(
    "QA-D316-2: definition хранит обе цепочки после saveTask/getTask",
    stored?.nextTaskOnSuccess === "qa-d316-2-on-success" &&
      stored?.nextTaskOnError === "qa-d316-2-on-error"
  );
  const listViewSource = fs.readFileSync(new URL("../../dist/index.js", import.meta.url), "utf8");
  check(
    "QA-D316-2: list_tasks маппит обе цепочки из definition",
    /nextTaskOnSuccess:\s*def\?\.nextTaskOnSuccess\s*\?\?\s*null/.test(listViewSource) &&
      /nextTaskOnError:\s*def\?\.nextTaskOnError\s*\?\?\s*null/.test(listViewSource)
  );
}

// QA-HIST-PAGE: get_history отдаёт пагинацию и полный count, а не тихий кап 200.
{
  const historySpec = defaultSpecs.find((spec) => spec.name === "get_history");
  check(
    "QA-HIST-PAGE: core-схема get_history принимает offset",
    "offset" in (historySpec?.input?.shape ?? {})
  );
  check(
    "QA-HIST-PAGE: get_history возвращает total/hasMore/truncated и offset",
    /const hasMore\s*=\s*offset \+ output\.length < total/.test(dist) &&
      /truncated:\s*hasMore/.test(dist) &&
      /total,[\s\S]{0,80}offset,[\s\S]{0,40}hasMore,[\s\S]{0,40}truncated/.test(dist)
  );
  const rpcSource = fs.readFileSync(new URL("../../dist/rpc.js", import.meta.url), "utf8");
  check(
    "QA-HIST-PAGE: RPC-контракт get_history описывает поля пагинации",
    /offset:\s*\{ type: "number" \}/.test(rpcSource) &&
      /hasMore:\s*\{ type: "boolean" \}/.test(rpcSource) &&
      /truncated:\s*\{ type: "boolean" \}/.test(rpcSource)
  );
}

// PL-54: промпт с двойными кавычками доходит до opencode через cmd.exe
// без обрезки. Реальный вызов runOpencode с подменённым opencode.cmd в PATH:
// shim форвардит %* в node-скрипт, который печатает полученный argv как JSON.
{
  const pl54Dir = fs.mkdtempSync(path.join(os.tmpdir(), "pl54-argv-"));
  const echoPath = path.join(pl54Dir, "echo.cjs");
  const shimPath = path.join(pl54Dir, "opencode.cmd");
  fs.writeFileSync(echoPath, "process.stdout.write(JSON.stringify(process.argv.slice(2)))\n");
  fs.writeFileSync(shimPath, `@ECHO off\r\nSETLOCAL\r\nnode "${echoPath}" %*\r\n`);
  const prompts = [
    'Скажи "привет" мир',
    'echo "quoted" and "another"',
    'промпт без кавычек, но с пробелами',
    'путь C:\\Program Files\\x',
  ];
  check(
    "PL-54: quoteCmdArg экранирует двойные кавычки удвоением",
    quoteCmdArg('Скажи "привет" мир') === '"Скажи ""привет"" мир"'
  );
  check(
    "PL-54: валидация cmd-строки пропускает двойные кавычки, но не переводы строк и NUL",
    validateCmdLineText('Скажи "привет" мир', "Промпт") === null &&
      /перевод строки/.test(validateCmdLineText("a\nb", "Промпт") ?? "") &&
      /NUL/.test(validateCmdLineText("a\0b", "Промпт") ?? "")
  );
  check(
    "PL-54: opencodeCommandFor (win32) строит cmd.exe /d /s /c",
    (() => {
      const cmd = opencodeCommandFor("win32", ["run", "--", 'Скажи "привет" мир']);
      return cmd.file === "cmd.exe" &&
        cmd.args[0] === "/d" && cmd.args[1] === "/s" && cmd.args[2] === "/c" &&
        cmd.args[3].includes('"Скажи ""привет"" мир"');
    })()
  );
  if (process.platform === "win32") {
    const savedPath = process.env.PATH;
    process.env.PATH = `${pl54Dir}${path.delimiter}${savedPath ?? ""}`;
    try {
      for (const prompt of prompts) {
        const result = await runOpencode(["run", "--", prompt]);
        let delivered = null;
        try {
          delivered = result.ok ? JSON.parse(result.stdout).at(-1) : null;
        } catch {}
        check(
          `PL-54: runOpencode доставляет промпт без обрезки: ${JSON.stringify(prompt)}`,
          delivered === prompt
        );
      }
    } finally {
      process.env.PATH = savedPath;
    }
  } else {
    console.log("PL-54: реальный cmd.exe-прогон пропущен (не Windows)");
  }
}

// B-2: actionable model routing в schedule_task / update_task.
{
  const { getSchedulerBackend } = await import("../../dist/core/scheduler/index.js");
  const backend = getSchedulerBackend();
  const originalBackend = {
    createTask: backend.createTask,
    listTasks: backend.listTasks,
    deleteTask: backend.deleteTask,
  };
  const created = new Set();
  backend.createTask = async ({ name }) => { created.add(name); };
  backend.listTasks = async () => [...created].map((taskName) => ({ taskName }));
  backend.deleteTask = async (name) => { created.delete(name); };

  // ST-65.25: фиксируем список моделей, чтобы проверки B-2 не зависели от
  // реального `opencode models` на машине.
  const previousAvailableModels = process.env.OPENCODE_SCHEDULER_AVAILABLE_MODELS;
  process.env.OPENCODE_SCHEDULER_AVAILABLE_MODELS =
    "anthropic/claude-3-5-sonnet,opencode/hy4-flash-free";

  check(
    "B-2.1: обе core/full-схемы принимают autoSelectModel и отвергают не-boolean",
    Object.keys(scheduleTaskSchema.shape).includes("autoSelectModel") &&
      Object.keys(coreScheduleTaskSchema.shape).includes("autoSelectModel") &&
      Object.keys(updateTaskSchema.shape).includes("autoSelectModel") &&
      Object.keys(coreUpdateTaskSchema.shape).includes("autoSelectModel") &&
      scheduleTaskSchema.safeParse({
      name: "B2-Schema", schedule: "0 9 * * *", prompt: "x", autoSelectModel: true,
    }).success &&
      coreScheduleTaskSchema.safeParse({
        name: "B2-Schema", schedule: "0 9 * * *", prompt: "x", autoSelectModel: true,
      }).success &&
      updateTaskSchema.safeParse({ name: "B2-Schema", autoSelectModel: false }).success &&
      coreUpdateTaskSchema.safeParse({ name: "B2-Schema", autoSelectModel: true }).success &&
      rejects(scheduleTaskSchema, {
        name: "B2-Schema", schedule: "0 9 * * *", prompt: "x", autoSelectModel: "yes",
      })
  );

  try {
    const noModel = JSON.parse((await handlers.schedule_task({
      name: "B2-NoModel", schedule: "0 9 * * *",
      prompt: "Проведи аудит безопасности и рефакторинг ядра",
    })).content);
    check(
      "B-2.1: schedule_task без явной модели возвращает предупреждение в результате",
      noModel.success === true && Array.isArray(noModel.warnings) &&
        noModel.warnings.some((w) => w.includes("B-2.1:") &&
          w.includes("anthropic/claude-3-5-sonnet")) &&
        noModel.task.model === null && noModel.autoSelected === false
    );

    const auto = JSON.parse((await handlers.schedule_task({
      name: "B2-AutoComplex", schedule: "0 9 * * *",
      prompt: "Проведи аудит безопасности", autoSelectModel: true,
    })).content);
    check(
      "B-2.1: schedule_task с autoSelectModel подбирает модель без предупреждения",
      auto.success === true && auto.task.model === "anthropic/claude-3-5-sonnet" &&
        auto.autoSelected === true && (auto.warnings ?? []).length === 0
    );

    const explicit = JSON.parse((await handlers.schedule_task({
      name: "B2-Explicit", schedule: "0 9 * * *",
      prompt: "Проведи аудит безопасности",
      model: "opencode/hy4-flash-free", autoSelectModel: true,
    })).content);
    check(
      "B-2.2: schedule_task не переопределяет явную модель даже с autoSelectModel",
      explicit.success === true && explicit.task.model === "opencode/hy4-flash-free" &&
        explicit.autoSelected === false && (explicit.warnings ?? []).length === 0
    );

    const updAuto = JSON.parse((await handlers.update_task({
      name: "B2-AutoComplex", prompt: "Собери отчёт о статусе задач", autoSelectModel: true,
    })).content);
    check(
      "B-2.1: update_task пересчитывает автоподобранную модель по новому промпту",
      updAuto.success === true && updAuto.model === "opencode/hy4-flash-free" &&
        updAuto.autoSelected === true && (updAuto.warnings ?? []).length === 0
    );

    const updWarn = JSON.parse((await handlers.update_task({
      name: "B2-NoModel", prompt: "Собери отчёт о статусе задач", autoSelectModel: false,
    })).content);
    check(
      "B-2.1: update_task без модели и без автоподбора возвращает предупреждение",
      updWarn.success === true && Array.isArray(updWarn.warnings) &&
        updWarn.warnings.some((w) => w.includes("B-2.1:")) &&
        updWarn.model === null && updWarn.autoSelected === false
    );

    const updExplicit = JSON.parse((await handlers.update_task({
      name: "B2-Explicit", prompt: "Проведи аудит безопасности",
      model: "anthropic/claude-3-5-sonnet", autoSelectModel: true,
    })).content);
    check(
      "B-2.2: update_task не переопределяет явную модель даже с autoSelectModel",
      updExplicit.success === true &&
        updExplicit.model === "anthropic/claude-3-5-sonnet" &&
        updExplicit.autoSelected === false && (updExplicit.warnings ?? []).length === 0
    );

    const localBlocked = JSON.parse((await handlers.schedule_task({
      name: "ST65-LocalUnavailable", schedule: "0 9 * * *", prompt: "x",
      model: "ollama/qwen3-light:latest",
    })).content);
    check(
      "ST-65.25: отсутствующий локальный провайдер блокирует создание со структурированной ошибкой",
      localBlocked.success === false &&
        localBlocked.code === "MODEL_PROVIDER_UNAVAILABLE" &&
        localBlocked.provider === "ollama" &&
        localBlocked.retryable === true &&
        typeof localBlocked.fallbackModel === "string" &&
        localBlocked.availableModels.includes("opencode/hy4-flash-free") &&
        localBlocked.hint.includes("ollama") &&
        localBlocked.message.includes("ST-65.25") &&
        created.has("ST65-LocalUnavailable") === false
    );

    const remoteMissing = JSON.parse((await handlers.schedule_task({
      name: "ST65-RemoteMissing", schedule: "0 9 * * *", prompt: "x",
      model: "deepseek/not-in-list",
    })).content);
    check(
      "ST-65.25: отсутствующая удалённая модель создаёт задачу с предупреждением",
      remoteMissing.success === true &&
        remoteMissing.modelAvailability?.code === "MODEL_UNAVAILABLE" &&
        remoteMissing.modelAvailability?.fallbackModel === "opencode/hy4-flash-free" &&
        (remoteMissing.warnings ?? []).some((w) => w.includes("ST-65.25"))
    );
  } finally {
    if (previousAvailableModels === undefined) {
      delete process.env.OPENCODE_SCHEDULER_AVAILABLE_MODELS;
    } else {
      process.env.OPENCODE_SCHEDULER_AVAILABLE_MODELS = previousAvailableModels;
    }
    backend.createTask = originalBackend.createTask;
    backend.listTasks = originalBackend.listTasks;
    backend.deleteTask = originalBackend.deleteTask;
  }
}

// IM-2 / D02: пакетное удаление задач — чистые функции и частичный успех.
check(
  "IM-2: имена и пакет объединяются, дубли и пустоты отбрасываются",
  JSON.stringify(resolveDeleteNames({ name: " B ", names: ["a", "", "A", "  ", "b", "C"] })) ===
    JSON.stringify(["a", "b", "C"]) &&
    resolveDeleteNames({}).length === 0
);
check(
  "IM-2: частичный успех сохраняет удалённые задачи и ошибки",
  (() => {
    const s = summarizeBatchDelete([
      { name: "ok", removed: ["ok [linux]"], existed: true },
      { name: "absent", removed: [], existed: false },
      { name: "bad", removed: [], existed: true, error: "PL-42 guard" },
    ]);
    return (
      s.success === false &&
      JSON.stringify(s.deleted) === JSON.stringify(["ok", "ok [linux]"]) &&
      JSON.stringify(s.missing) === JSON.stringify(["absent"]) &&
      s.failed.length === 1 &&
      s.failed[0].error === "PL-42 guard" &&
      s.requested === 3
    );
  })()
);
check(
  "IM-2: delete_task объявляет пакетную форму names в схеме",
  typeof deleteTaskSchema.safeParse({ names: ["a", "b"] }) !== "undefined" &&
    deleteTaskSchema.safeParse({ names: ["a", "b"] }).success &&
    !deleteTaskSchema.safeParse({}).success === true
);

// IM-4: батч MCP-вызовов с изоляцией результатов и лимитом пакета.
{
  const { z } = await import("zod");
  const specs = [
    {
      name: "echo",
      input: z.object({ value: z.string() }),
      execute: async (args) => ({ content: [{ type: "text", text: args.value }] }),
    },
    {
      name: "boom",
      input: z.object({}),
      execute: async () => { throw new Error("PL-TEST: boom"); },
    },
  ];
  const batch = await executeBatchCalls(specs, [
    { name: "echo", args: { value: "ok" } },
    { name: "unknown", args: {} },
    { name: "boom", args: {} },
    { name: "echo", args: { value: 42 } },
  ]);
  check(
    "IM-4: батч изолирует ошибки вызовов",
    batch.length === 4 &&
      batch[0].ok === true &&
      batch[0].result?.[0] === "ok" &&
      batch[1].ok === false &&
      batch[1].error?.includes("неизвестный инструмент") === true &&
      batch[2].ok === false &&
      batch[2].error?.includes("PL-TEST: boom") === true &&
      batch[3].ok === false
  );
  const overLimit = await executeBatchCalls(
    specs,
    Array.from({ length: BATCH_CALL_LIMIT + 1 }, () => ({ name: "echo", args: { value: "x" } })),
  );
  check(
    "IM-4: лимит пакета отклоняется",
    overLimit.length === 1 && overLimit[0].ok === false &&
      overLimit[0].error?.includes(String(BATCH_CALL_LIMIT)) === true
  );
  const mcpSource = fs.readFileSync(new URL("../../src/mcp.ts", import.meta.url), "utf8");
  check(
    "IM-4: batch_call зарегистрирован в MCP",
    mcpSource.includes('"batch_call"') &&
      mcpSource.includes("executeBatchCalls(") &&
      mcpSource.includes("BATCH_CALL_LIMIT")
  );
}

// QA-UPDATE-SCOPE: частичный update и откат не должны заново валидировать SCOPE прежнего промпта.
{
  const { getSchedulerBackend } = await import("../../dist/core/scheduler/index.js");
  const backend = getSchedulerBackend();
  const originalBackend = {
    createTask: backend.createTask,
    listTasks: backend.listTasks,
    deleteTask: backend.deleteTask,
  };
  const created = new Set();
  backend.createTask = async ({ name }) => { created.add(name); };
  backend.listTasks = async () => [...created].map((name) => ({ taskName: name }));
  backend.deleteTask = async (name) => { created.delete(name); };

  const scopePath = "reports/qa-update-scope-missing.json";
  const scopedPrompt = `Собери отчёт. SCOPE: ${scopePath}`;
  try {
    const made = JSON.parse((await handlers.schedule_task({
      name: "QA-UpdateScope", schedule: "0 9 * * *",
      prompt: scopedPrompt, filesCreate: [scopePath],
    })).content);
    check(
      "QA-UPDATE-SCOPE: задача с несуществующим SCOPE создаётся через filesCreate",
      made.success === true
    );

    const updated = JSON.parse((await handlers.update_task({
      name: "QA-UpdateScope", worktree: true,
    })).content);
    check(
      "QA-UPDATE-SCOPE: partial update не перепроверяет SCOPE прежнего промпта",
      updated.success === true && !String(updated.message).includes("PL-79/PL-82")
    );

    const badUpdate = JSON.parse((await handlers.update_task({
      name: "QA-UpdateScope",
      prompt: "SCOPE: reports/qa-update-scope-brand-new.json",
    })).content);
    check(
      "QA-UPDATE-SCOPE: новый SCOPE-путь по-прежнему валидируется",
      badUpdate.success === false && String(badUpdate.message).includes("PL-79/PL-82")
    );
    check(
      "QA-UPDATE-SCOPE: откат восстановил задачу с прежним SCOPE",
      created.has("QA-UpdateScope") === true
    );
  } finally {
    backend.createTask = originalBackend.createTask;
    backend.listTasks = originalBackend.listTasks;
    backend.deleteTask = originalBackend.deleteTask;
  }

  const ru = JSON.parse(fs.readFileSync(new URL("../../locales/ru.json", import.meta.url), "utf8"));
  check(
    "QA-UPDATE-SCOPE: rollbackFailed не утверждает ложное «задача отсутствует»",
    ru["tool.task.rollbackFailed"].includes("сохранено в БД") &&
      !ru["tool.task.rollbackFailed"].includes("отсутствует в планировщике")
  );
}

// QA-STATUS-SYNC: list_tasks не должен показывать stale running/unknown,
// если история и активные прогоны говорят обратное.
{
  check(
    "QA-STATUS-SYNC: stale OS-running без истории → success",
    normalizeTaskStatus("running", "success", false) === "success"
  );
  check(
    "QA-STATUS-SYNC: stale OS-running без истории → idle",
    normalizeTaskStatus("running", undefined, false) === "idle"
  );
  check(
    "QA-STATUS-SYNC: реальный активный прогон → running",
    normalizeTaskStatus("ready", "success", true) === "running"
  );
  check(
    "QA-STATUS-SYNC: unknown без истории → idle",
    normalizeTaskStatus("unknown", undefined, false) === "idle"
  );
  check(
    "QA-STATUS-SYNC: unknown с историей error → error",
    normalizeTaskStatus("unknown", "error", false) === "error"
  );
  const source = fs.readFileSync(new URL("../../dist/index.js", import.meta.url), "utf8");
  check(
    "QA-STATUS-SYNC: list_tasks использует normalizeTaskStatus",
    /normalizeTaskStatus\(t\.status,/.test(source) &&
      /listRunningRecords\(\)\.map\(/.test(source)
  );
}

// QA-STALE/QA-ARCHIVE: уборка мусора и видимость удалённых задач в core-профиле.
{
  const now = Date.parse("2026-11-25T12:00:00Z");
  check(
    "QA-STALE: сирота помечается stale",
    isStaleTaskView(true, undefined, now) === true
  );
  check(
    "QA-STALE: просроченный once помечается stale",
    isStaleTaskView(false, { triggerType: "once", runAt: "2026-11-20T10:00:00Z" }, now) === true
  );
  check(
    "QA-STALE: будущий once и cron не помечаются stale",
    isStaleTaskView(false, { triggerType: "once", runAt: "2026-11-26T10:00:00Z" }, now) === false &&
      isStaleTaskView(false, { triggerType: "cron", runAt: "2026-11-20T10:00:00Z" }, now) === false
  );
  const source = fs.readFileSync(new URL("../../dist/index.js", import.meta.url), "utf8");
  check(
    "QA-ARCHIVE: история без definition попадает в list_tasks как archived",
    source.includes("archived: true") &&
      source.includes("stale: isStaleTaskView(orphaned, def, nowMs)")
  );
  check(
    "QA-GHOST-1: archived-записи скрыты из list_tasks по умолчанию",
    shouldIncludeArchivedTasks() === false &&
      shouldIncludeArchivedTasks(false) === false &&
      shouldIncludeArchivedTasks(true) === true &&
      source.includes("if (shouldIncludeArchivedTasks(options.includeArchived))") &&
      !source.includes("collectTasksView({ includeArchived: true })")
  );
  check(
    "QA-STALE: delete_task доступен в core-профиле",
    defaultSpecs.filter((spec) => spec.name === "delete_task").length === 1 &&
      coreSurface.tools === 11
  );
}

// PL-106: guard изоляции должен быть per-checkout, а не глобальным для процесса.
{
  const source = fs.readFileSync(new URL("../../dist/index.js", import.meta.url), "utf8");
  check(
    "QA-PL106: счётчик PL-106 ключуется каталогом чек-аута",
    source.includes("activeNonIsolatedByCheckout = new Map()") &&
      source.includes("checkoutKeyFor(definition)") &&
      !source.includes("activeNonIsolatedRuns")
  );
  check(
    "QA-PL106: снятие счётчика использует ключ чек-аута на всех выходах",
    source.includes("releaseNonIsolatedRun(isolation.isolated ? null : checkoutKey)") &&
      source.includes("staleDefinition?.worktree ? null : checkoutKeyFor(staleDefinition)")
  );
  const runNow = fs.readFileSync(new URL("../../dist/core/scheduler/run-now.js", import.meta.url), "utf8");
  check(
    "QA-PL106: сообщение об ошибке честно указывает на чек-аут",
    runNow.includes("в этом чек-ауте") && !runNow.includes("на процесс плагина")
  );
}

// QA-P1 (25.11): само-диагностика загруженной копии плагина в get_dashboard_info.
// Без неё рассинхрон конфига OpenCode (v0.0.7 по старому пути) невидим агентам.
{
  const { getPluginDiagnostics, isDistStale } = await import("../../dist/version.js");
  const diag = getPluginDiagnostics();
  check(
    "QA-PLUGIN-DIAG: диагностика содержит версию и абсолютные пути",
    typeof diag.version === "string" &&
      diag.version.length > 0 &&
      path.isAbsolute(diag.modulePath) &&
      path.isAbsolute(diag.packageRoot) &&
      path.isAbsolute(diag.workspaceRoot) &&
      typeof diag.loadedFromWorkspace === "boolean"
  );
  const dash = JSON.parse((await handlers.get_dashboard_info({})).content);
  check(
    "QA-PLUGIN-DIAG: get_dashboard_info возвращает блок plugin",
    dash.plugin?.version === diag.version &&
      dash.plugin?.packageRoot === diag.packageRoot &&
      dash.plugin?.staleInstallation === diag.staleInstallation &&
      typeof diag.distStale === "boolean" &&
      dash.plugin?.distStale === diag.distStale
  );
  // QA-HYB-10: ответ несёт toolProfile и (вне all) подсказку про отсутствующие
  // в профиле инструменты + core-fallback get_history.
  check(
    "QA-HYB-10: get_dashboard_info отдаёт toolProfile и подсказку профиля",
    typeof dash.toolProfile === "string" &&
      dash.toolProfile.length > 0 &&
      (dash.toolProfile === "all" || (typeof dash.toolProfileHint === "string" && dash.toolProfileHint.includes("get_history")))
  );
  // Имитируем рабочий каталог с манифестом другой версии того же пакета.
  const staleRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-stale-plugin-"));
  const originalCwd = process.cwd();
  try {
    fs.writeFileSync(
      path.join(staleRoot, "package.json"),
      JSON.stringify({ name: "agent-steward", version: "0.0.0-stale" })
    );
    process.chdir(staleRoot);
    const staleDiag = getPluginDiagnostics();
    // macOS: os.tmpdir() отдаёт /var/..., а cwd/identity — уже /private/var/...
    // ST-65.37: сравниваем канонические каталоги, а не сырые строки.
    const canonical = (value) => {
      try {
        return fs.realpathSync.native(value);
      } catch {
        return path.resolve(value);
      }
    };
    const identityDir = staleDiag.identityPath ? path.dirname(staleDiag.identityPath) : "";
    const sameIdentityDir =
      process.platform === "win32"
        ? canonical(identityDir).toLowerCase() === canonical(staleRoot).toLowerCase()
        : canonical(identityDir) === canonical(staleRoot);
    check(
      "QA-PLUGIN-DIAG: версия из старого чек-аута помечает установку как stale",
      staleDiag.staleInstallation === true &&
        staleDiag.reason === "identity-mismatch" &&
        staleDiag.workspaceVersion === "0.0.0-stale" &&
        staleDiag.version !== staleDiag.workspaceVersion
    );
    check(
      "ST-65.24: явное сравнение identity даёт version-mismatch и ожидаемую/фактическую версию",
      staleDiag.identityCompared === true &&
        staleDiag.staleDetail === "version-mismatch" &&
        staleDiag.expectedIdentity?.version === staleDiag.version &&
        staleDiag.actualIdentity?.version === "0.0.0-stale" &&
        staleDiag.identityPath !== undefined &&
        path.basename(staleDiag.identityPath) === "package.json" &&
        sameIdentityDir,
      JSON.stringify(staleDiag)
    );
    // DEEP-3.3: fail-open preflight — предупреждение есть в ответе, но
    // создание задачи и попытка запуска не блокируются.
    const scheduled = JSON.parse((await handlers.schedule_task({
      name: "DEEP3-Preflight", schedule: "0 9 * * *", prompt: "verify stale preflight",
    })).content);
    check(
      "DEEP-3.3: schedule_task отдаёт installationWarning до старта",
      scheduled.success === true &&
        scheduled.installationWarning?.reason === "identity-mismatch" &&
        scheduled.installationWarning.workspaceVersion === "0.0.0-stale" &&
        Array.isArray(scheduled.warnings) &&
        scheduled.warnings.some((w) => String(w).includes("restart OpenCode")),
      JSON.stringify({
        success: scheduled.success,
        error: scheduled.error,
        installationWarning: scheduled.installationWarning,
        warnings: scheduled.warnings,
      })
    );
    check(
      "ST-65.24: installationWarning несёт структурированную identity",
      scheduled.installationWarning?.identity?.compared === true &&
        scheduled.installationWarning?.identity?.detail === "version-mismatch" &&
        scheduled.installationWarning?.identity?.expected?.version === staleDiag.version &&
        scheduled.installationWarning?.identity?.actual?.version === "0.0.0-stale",
      JSON.stringify(scheduled.installationWarning?.identity)
    );
    const started = JSON.parse((await handlers.run_task_now({
      name: "__deep3_missing_task__",
    })).content);
    check(
      "DEEP-3.3: run_task_now сохраняет предупреждение даже при ошибке старта",
      started.success === false && started.installationWarning?.reason === "identity-mismatch"
    );
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(staleRoot, { recursive: true, force: true });
  }
  // QA-DEEP4-1: загрузка чужой копии без манифеста в workspace — fail-open.
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-outside-plugin-"));
  try {
    process.chdir(outsideRoot);
    const outsideDiag = getPluginDiagnostics();
    check(
      "QA-DEEP4-1: плагин вне workspaceRoot без манифеста помечается stale",
      outsideDiag.staleInstallation === true &&
        outsideDiag.reason === "identity-mismatch" &&
        outsideDiag.workspaceVersion === null &&
        outsideDiag.loadedFromWorkspace === false,
      JSON.stringify(outsideDiag)
    );
    const dashOutside = JSON.parse((await handlers.get_dashboard_info({})).content);
    check(
      "QA-DEEP4-1: get_dashboard_info отдаёт fail-open staleInstallation",
      dashOutside.plugin?.staleInstallation === true &&
        dashOutside.plugin?.reason === "identity-mismatch"
    );
    check(
      "ST-65.24: fail-open вне чек-аута честно помечает отсутствие сравнения identity",
      outsideDiag.identityCompared === false &&
        outsideDiag.staleDetail === "outside-workspace-no-manifest" &&
        outsideDiag.actualIdentity === null &&
        outsideDiag.expectedIdentity?.version === outsideDiag.version &&
        dashOutside.plugin?.identityCompared === false &&
        dashOutside.plugin?.staleDetail === "outside-workspace-no-manifest",
      JSON.stringify({ outsideDiag, plugin: dashOutside.plugin })
    );
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
  const ownDiag = getPluginDiagnostics();
  check(
    "QA-PLUGIN-DIAG: свой чек-аут не помечается как stale",
    ownDiag.reason === "ok" && ownDiag.staleInstallation === false
  );
  check(
    "ST-65.24: свой чек-аут — identity сравнены, staleDetail none",
    ownDiag.identityCompared === true &&
      ownDiag.staleDetail === "none" &&
      ownDiag.actualIdentity?.version === ownDiag.version &&
      ownDiag.expectedIdentity?.path === ownDiag.packageRoot
  );

  // PL-146: cwd харнесса может не быть чек-аутом — рабочий каталог задачи важнее.
  const pluginRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
  const neutralRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-pl146-neutral-"));
  try {
    process.chdir(neutralRoot);
    const cwdDiag = getPluginDiagnostics();
    const explicitDiag = getPluginDiagnostics(pluginRoot);
    check(
      "PL-146: cwd вне чек-аута даёт fail-open, явный workingDirectory — ok",
      cwdDiag.workspaceIsCheckout === false &&
        explicitDiag.reason === "ok" &&
        explicitDiag.staleInstallation === false &&
        explicitDiag.workspaceIsCheckout === true &&
        explicitDiag.workspaceVersion === explicitDiag.version,
      JSON.stringify({ cwdDiag, explicitDiag }),
    );
    const scheduledOwn = JSON.parse((await handlers.schedule_task({
      name: "PL146-Probe",
      schedule: "0 9 * * *",
      prompt: "verify workingDirectory preflight",
      workingDirectory: pluginRoot,
    })).content);
    check(
      "PL-146: schedule_task с workingDirectory чек-аута не возвращает installationWarning",
      scheduledOwn.success === true && !scheduledOwn.installationWarning,
      JSON.stringify({
        success: scheduledOwn.success,
        error: scheduledOwn.error,
        warning: scheduledOwn.installationWarning,
      }),
    );
    await handlers.delete_task({ name: "PL146-Probe" });
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(neutralRoot, { recursive: true, force: true });
  }

  // QA-HYB-1: плагин загружен из собственного чек-аута, а workspaceRoot сессии —
  // домашний каталог без манифеста. Раньше fail-open помечал такую установку
  // stale/identity-mismatch без сравнения манифестов. В тест-окружении чек-аут
  // может лежать внутри настоящего домашнего каталога (геометрия не
  // воспроизводит баг), поэтому загруженный пакет моделируется
  // modulePathOverride во временный внешний чек-аут, а «домашность» каталога —
  // временной подменой HOME/USERPROFILE (os.homedir() следует env).
  // realpath: на macOS process.cwd() после chdir отдаёт физический путь
  // (/private/var/...), а tmpdir — логический (/var/...): без realpath
  // HOME не совпадёт с cwd в проверке по умолчанию.
  const qaHybHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qa-hyb1-home-")));
  const qaHybCheckout = fs.mkdtempSync(path.join(os.tmpdir(), "qa-hyb1-checkout-"));
  const qaHybNeutral = fs.mkdtempSync(path.join(os.tmpdir(), "qa-hyb1-neutral-"));
  const savedHomeEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    fs.mkdirSync(path.join(qaHybCheckout, "dist"), { recursive: true });
    const fakeModule = path.join(qaHybCheckout, "dist", "version.js");
    fs.copyFileSync(fileURLToPath(new URL("../../dist/version.js", import.meta.url)), fakeModule);
    fs.writeFileSync(
      path.join(qaHybCheckout, "package.json"),
      JSON.stringify({ name: "agent-steward", version: diag.version })
    );
    process.env.HOME = qaHybHome;
    process.env.USERPROFILE = qaHybHome;
    const homeDiag = getPluginDiagnostics(qaHybHome, fakeModule);
    const neutralDiag = getPluginDiagnostics(qaHybNeutral, fakeModule);
    const ownOverrideDiag = getPluginDiagnostics(qaHybCheckout, fakeModule);
    check(
      "QA-HYB-1: свой чек-аут при домашнем workspace без манифеста не stale",
      homeDiag.staleInstallation === false &&
        homeDiag.reason === "no-workspace-manifest" &&
        homeDiag.staleDetail === "none" &&
        homeDiag.workspaceVersion === null &&
        homeDiag.loadedFromWorkspace === false &&
        homeDiag.workspaceIsCheckout === false,
      JSON.stringify(homeDiag)
    );
    check(
      "QA-HYB-1: нейтральный каталог вне чек-аута по-прежнему fail-open stale (QA-DEEP4-1)",
      neutralDiag.staleInstallation === true &&
        neutralDiag.reason === "identity-mismatch" &&
        neutralDiag.staleDetail === "outside-workspace-no-manifest",
      JSON.stringify(neutralDiag)
    );
    check(
      "QA-HYB-1: явный свой чек-аут через override — ok",
      ownOverrideDiag.reason === "ok" && ownOverrideDiag.staleInstallation === false,
      JSON.stringify(ownOverrideDiag)
    );
    process.chdir(qaHybHome);
    const cwdHomeDiag = getPluginDiagnostics();
    check(
      "QA-HYB-1: диагностика по умолчанию из домашнего cwd не stale для своего чек-аута",
      cwdHomeDiag.staleInstallation === false && cwdHomeDiag.reason === "no-workspace-manifest",
      JSON.stringify(cwdHomeDiag)
    );
  } finally {
    if (savedHomeEnv.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = savedHomeEnv.HOME;
    if (savedHomeEnv.USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedHomeEnv.USERPROFILE;
    process.chdir(originalCwd);
    fs.rmSync(qaHybHome, { recursive: true, force: true });
    fs.rmSync(qaHybCheckout, { recursive: true, force: true });
    fs.rmSync(qaHybNeutral, { recursive: true, force: true });
  }
}

// PL-150: живой OpenCode держит старый dist в памяти после npm run build.
{
  const { getPluginDiagnostics, isDistStale } = await import("../../dist/version.js");
  check(
    "PL-150: сравнение меток модуля различает mtime/размер и отсутствие файла",
    isDistStale(null, { mtimeMs: 1, size: 1 }) === false &&
      isDistStale({ mtimeMs: 1, size: 1 }, null) === false &&
      isDistStale({ mtimeMs: 1, size: 1 }, { mtimeMs: 1, size: 1 }) === false &&
      isDistStale({ mtimeMs: 1, size: 1 }, { mtimeMs: 2, size: 1 }) === true &&
      isDistStale({ mtimeMs: 1, size: 1 }, { mtimeMs: 1, size: 2 }) === true
  );
  const realModule = path.resolve(
    fileURLToPath(new URL("../../dist/version.js", import.meta.url))
  );
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), "pl150-dist-"));
  const copyPath = path.join(copyDir, "version.js");
  try {
    fs.copyFileSync(realModule, copyPath);
    fs.utimesSync(copyPath, new Date(0), new Date(0));
    const rebuilt = getPluginDiagnostics(undefined, copyPath);
    const same = getPluginDiagnostics(undefined, realModule);
    const liveDiag = getPluginDiagnostics();
    const dash = JSON.parse((await handlers.get_dashboard_info({})).content);
    check(
      "PL-150: пересобранный dist помечается distStale в диагностике",
      rebuilt.distStale === true &&
        rebuilt.modulePath === path.resolve(copyPath) &&
        same.distStale === false,
      JSON.stringify({ rebuilt, same })
    );
    check(
      "PL-150: get_dashboard_info отдаёт то же поле distStale",
      dash.plugin?.distStale === liveDiag.distStale,
      JSON.stringify({ plugin: dash.plugin, liveDiag })
    );
  } finally {
    fs.rmSync(copyDir, { recursive: true, force: true });
  }
}

// V009-PLUGIN-1: list_tasks показывает задачи из ОС даже без definition в SQLite.
{
  const probeName = "V009-PLUGIN-1-probe";
  const created = JSON.parse((await handlers.schedule_task({
    name: probeName, schedule: "0 9 * * *", prompt: "original prompt",
  })).content);
  check(
    "V009-PLUGIN-1: пререквизит — задача создана",
    created.success === true,
    JSON.stringify(created)
  );

  removeTaskDefinition(probeName);
  const listed = JSON.parse((await handlers.list_tasks({})).content);
  const listedProbe = listed.tasks?.find((task) => task.name === probeName);
  check(
    "V009-PLUGIN-1: list_tasks видит задачу без definition в SQLite",
    Boolean(listedProbe) && listedProbe.schedule === "" && listedProbe.prompt === "",
    JSON.stringify(listedProbe)
  );
  check(
    "V009-PLUGIN-1: getTask не находит definition в SQLite",
    getTask(probeName) === undefined
  );

  const missingSchedule = JSON.parse((await handlers.update_task({ name: probeName })).content);
  check(
    "V009-PLUGIN-1: update_task без графика не отвечает «задача не найдена»",
    missingSchedule.success === false &&
      !String(missingSchedule.message).includes("не найдена") &&
      String(missingSchedule.message).includes("cron"),
    JSON.stringify(missingSchedule)
  );

  const updated = JSON.parse((await handlers.update_task({
    name: probeName, schedule: "*/5 * * * *", prompt: "restored prompt",
  })).content);
  const restored = getTask(probeName);
  check(
    "V009-PLUGIN-1: update_task восстанавливает definition из ОС-планировщика",
    updated.success === true &&
      updated.definitionRecovered === true &&
      restored?.schedule === "*/5 * * * *" &&
      restored?.prompt === "restored prompt",
    JSON.stringify({ updated, restored })
  );
  check(
    "V009-PLUGIN-1: предупреждение о восстановлении definition из ОС",
    Array.isArray(updated.warnings) &&
      updated.warnings.some((warning) => String(warning).includes("SQLite")),
    JSON.stringify(updated.warnings)
  );

  removeTaskDefinition(probeName);
  const dry = JSON.parse((await handlers.dry_run({ name: probeName })).content);
  check(
    "V009-PLUGIN-1/ST-99.2: dry_run видит задачу без definition в SQLite и помечает пустой prompt невалидным",
    dry.success === false &&
      dry.taskName === probeName &&
      dry.tasks?.[0]?.invalid === true &&
      dry.tasks?.[0]?.command === "" &&
      Array.isArray(dry.warnings) &&
      dry.warnings.some((warning) => String(warning).includes("SQLite")) &&
      dry.warnings.some((warning) => String(warning).includes("ST-99.2")),
    JSON.stringify(dry)
  );

  const deleted = JSON.parse((await handlers.delete_task({ name: probeName })).content);
  check(
    "V009-PLUGIN-1: уборка — задача удалена из ОС",
    deleted.success === true,
    JSON.stringify(deleted)
  );
}

// ST-100.2: list_tasks не должен показывать свежую задачу как упавшую,
// пока её единственная запись в истории ещё имеет статус running.
{
  const probeName = "ST1002-PROBE";
  const created = JSON.parse((await handlers.schedule_task({
    name: probeName, schedule: "0 9 * * *", prompt: "st1002 probe",
  })).content);
  check(
    "ST-100.2: пререквизит — задача создана",
    created.success === true,
    JSON.stringify(created)
  );

  const runId = startRun(probeName);
  const during = JSON.parse((await handlers.list_tasks({})).content);
  const runningView = during.tasks?.find((task) => task.name === probeName);
  check(
    "ST-100.2: running не считается ошибкой и не входит в total",
    Boolean(runningView) &&
      runningView.status === "running" &&
      runningView.runsTotal === 0 &&
      runningView.runsSuccess === 0 &&
      runningView.runsError === 0 &&
      runningView.runsPartial === 0 &&
      runningView.runsRunning === 1,
    JSON.stringify(runningView)
  );

  const finished = finishRun(runId, "partial", 1000);
  const after = JSON.parse((await handlers.list_tasks({})).content);
  const finishedView = after.tasks?.find((task) => task.name === probeName);
  check(
    "ST-100.2: после завершения запуск учтён как partial, running сброшен",
    finished === true &&
      Boolean(finishedView) &&
      finishedView.runsTotal === 1 &&
      finishedView.runsError === 0 &&
      finishedView.runsPartial === 1 &&
      finishedView.runsRunning === 0,
    JSON.stringify(finishedView)
  );

  const source = fs.readFileSync(new URL("../../dist/index.js", import.meta.url), "utf8");
  check(
    "ST-100.2: list_tasks использует общий countRunsFromHistory",
    source.includes("countRunsFromHistory(history)") &&
      source.includes("runsRunning: running")
  );

  const deleted = JSON.parse((await handlers.delete_task({ name: probeName })).content);
  check(
    "ST-100.2: уборка — задача удалена из ОС",
    deleted.success === true,
    JSON.stringify(deleted)
  );
}

// ST-65.41: meta-ответ/пустой ответ без объективного гейта — partial, а не success.
{
  const liveMeta = "=== Run started 1002 ===\n[agent-steward] stage\nI'm ready to help with your request!";
  check(
    "ST-65.41: живой meta-ответ распознан как signature",
    detectMetaAnswer(liveMeta) === "I'm ready to help with your request!",
    detectMetaAnswer(liveMeta)
  );
  check(
    "ST-65.41: пустой лог прогона распознан как пустой ответ",
    String(detectMetaAnswer("[agent-steward] run started\n=== Run started 1002 ===")).includes("empty agent answer"),
    detectMetaAnswer("[agent-steward] run started\n=== Run started 1002 ===")
  );
  check(
    "ST-65.41: нормальный ответ не помечается meta",
    detectMetaAnswer("FINDING: 42 файла\nEX-1.1: done") === null,
    detectMetaAnswer("FINDING: 42 файла\nEX-1.1: done")
  );
  const noGate = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: false,
    gateEvaluated: false,
    metaAnswer: "I'm ready to help with your request!",
  });
  check(
    "ST-65.41: без quality gate meta-ответ даёт partial",
    noGate.status === "partial" && noGate.reason.includes("ST-65.41"),
    noGate
  );
  const withGate = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: true,
    gateEvaluated: true,
    metaAnswer: "I'm ready to help with your request!",
  });
  check(
    "ST-65.41: с quality gate поведение PL-81 не изменено",
    withGate.status === "success" && withGate.reason.includes("PL-81"),
    withGate
  );
  const wrapperSource = fs.readFileSync(
    path.resolve("src/core/ps-wrapper.ts"), "utf8"
  );
  check(
    "ST-65.41: PowerShell-шаблон использует те же сигнатуры вердикта",
    wrapperSource.includes("function Get-MetaAnswer") &&
      wrapperSource.includes("-MetaAnswer $script:metaAnswer") &&
      wrapperSource.includes("if ($MetaAnswer -and -not $GateEvaluated)"),
    "Get-MetaAnswer / Get-RecordVerdict wiring"
  );
}

// ST-65.44: русский structured-output промпт на слабой локальной модели:
// с answerExpect -> partial, без гейта не-мета-ответ остаётся success
// (ST-65.41 ловит только явные приветствия и пустой лог).
{
  const liveEnglishMcp =
    "=== Run started 1006 ===\nTo configure the MCP server, add the following settings to your config file...";
  const expected = ["FINDING:", "EX-1.1", "ST-50"];
  const missing = verifyAnswerContent(liveEnglishMcp, expected);
  check(
    "ST-65.44: живой английский MCP-ответ не содержит ожидаемых токенов",
    missing.length === expected.length,
    missing
  );
  const gated = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: false,
    gateEvaluated: true,
    answerMismatch: missing.join(", "),
  });
  check(
    "ST-65.44: с answerExpect нерелевантный ответ даёт partial",
    gated.status === "partial" && gated.reason.includes("ST-63.6"),
    gated
  );
  const ungated = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: false,
    gateEvaluated: false,
    metaAnswer: detectMetaAnswer(liveEnglishMcp),
  });
  check(
    "ST-65.44: без гейта не-мета-ответ остаётся success (база для маршрутизации)",
    ungated.status === "success",
    ungated
  );
}

// ST-101.2/ST-101.3: контракт отчёта и единая таксономия отказов делегирования.
// Positive control + все режимы отказа (empty, truncation, off-topic, stall,
// artifact-missing, transport) + перенос кода в результат запуска.
{
  const validReport = [
    "FINDING 1: BASE=https://deadsno.github.io/agent-steward/",
    "FINDING 2: CNAME=docs.example.test",
    "VERDICT: PASS",
    "READ: README.md, docs/COMPATIBILITY.md",
    "BASE: https://deadsno.github.io/agent-steward/",
    "CNAME: docs.example.test",
  ].join("\n");
  const positive = verifyDelegationReport(validReport, {
    requiredKeys: ["BASE", "CNAME"],
    expectedTokens: ["docs.example.test"],
  });
  check(
    "ST-101.3: positive control — валидный отчёт принимается",
    positive.valid &&
      positive.findings.length === 2 &&
      positive.verdict === "PASS" &&
      positive.read.length === 2 &&
      positive.missingKeys.length === 0,
    positive
  );

  const missingKey = verifyDelegationReport(
    "FINDING 1: что-то\nVERDICT: PASS\nREAD: README.md\nBASE: x",
    { requiredKeys: ["BASE", "CNAME"] }
  );
  check(
    "ST-101.3: без задачного ключа отчёт невалиден",
    !missingKey.valid && missingKey.missingKeys.includes("CNAME"),
    missingKey
  );

  const emptyReport = parseDelegationReport("");
  check(
    "ST-101.3: пустой completed не проходит контракт",
    emptyReport.empty && !emptyReport.valid,
    emptyReport
  );

  const truncatedReport = parseDelegationReport(
    "FINDING 1: начало\nResponse still truncated after two output token limit continuations"
  );
  check(
    "ST-101.3: обрыв по токенам не проходит контракт",
    truncatedReport.truncated && !truncatedReport.valid,
    truncatedReport
  );

  const offTopicReport = parseDelegationReport(
    "To configure the MCP server, add the following settings to your config file..."
  );
  check(
    "ST-101.3: off-topic текст без FINDING/VERDICT не проходит контракт",
    offTopicReport.offTopic && !offTopicReport.valid,
    offTopicReport
  );

  const cloud = classifyDelegationFailure(
    "ST-65.29: субагент не вернул текстовый отчёт (completed without a text response); делегирование не засчитано",
    { model: "opencode/hy4-flash-free", owner: "ST101-PROBE" }
  );
  check(
    "ST-101.2: пустой completed облачной модели → empty-completed",
    cloud?.reason === "empty-completed" &&
      cloud.model === "opencode/hy4-flash-free" &&
      cloud.owner === "ST101-PROBE",
    cloud
  );

  const local = classifyDelegationFailure(
    "ST-65.29: субагент не вернул текстовый отчёт (Response still truncated after two output token limit continuations)",
    { model: "ollama/qwen3-light:latest", owner: "ST101-LOCAL" }
  );
  check(
    "ST-101.2: обрыв по токенам локальной модели → token-truncation",
    local?.reason === "token-truncation" &&
      local.model === "ollama/qwen3-light:latest",
    local
  );

  const offTopic = classifyDelegationFailure(
    "ST-63.6: ответ агента не подтверждён content gate: FINDING:, EX-1.1; ST-63.13: ...",
    { model: "ollama/qwen3-light:latest", owner: "ST101-LOCAL" }
  );
  check(
    "ST-101.2: off-topic ответ → off-topic",
    offTopic?.reason === "off-topic",
    offTopic
  );

  const stall = classifyDelegationFailure(
    "ST40-PLUGIN-1: агент остановлен сторожем прогресса (лог не менялся)",
    { model: "ollama/qwen3-light:latest", owner: "ST101-LOCAL" }
  );
  check("ST-101.2: stall → stall", stall?.reason === "stall", stall);

  const orphaned = classifyDelegationFailure(
    "PL-138: осиротевший запуск (агент/обёртка не отвечают, прошло 121 с при timeoutSeconds=120 с); требуется явный повтор",
    { model: "ollama/qwen3-light:latest", owner: "ST101-OS-PROBE" }
  );
  check(
    "ST-101.2: PL-138 осиротевший запуск → stall",
    orphaned?.reason === "stall",
    orphaned
  );

  const timedOut = classifyDelegationFailure(
    "Таймаут: превышен лимит времени, quality gate не пройден",
    { model: "ollama/qwen3-light:latest", owner: "ST101-NONOS-PROBE" }
  );
  check(
    "ST-102.3: таймаут обёртки → timeout с кодом 124",
    timedOut?.reason === "timeout" && timedOut.exitCode === 124,
    timedOut
  );

  const artifact = classifyDelegationFailure(
    "ST-65.32: ожидаемые файлы не найдены: reports/a.md, reports/b.md",
    { model: "opencode/hy4-flash-free", owner: "ST101-PROBE" }
  );
  check(
    "ST-101.2: отсутствие артефакта → artifact-missing с путями",
    artifact?.reason === "artifact-missing" &&
      artifact.artifactExpected.length === 2 &&
      artifact.artifactExpected.includes("reports/a.md"),
    artifact
  );

  const transport = classifyDelegationFailure(
    "ECONNREFUSED: Unable to connect. Is the computer able to access the url?",
    { model: "opencode/hy4-flash-free", owner: "ST101-PROBE" }
  );
  check(
    "ST-101.2/ST-105.1: ECONNREFUSED → transport",
    transport?.reason === "transport",
    transport
  );

  // ST-101.4: ненулевой exit без известной сигнатуры раньше возвращал null,
  // поэтому запуск выглядел «без причины». Теперь это agent-error с кодом и
  // последней строкой лога.
  const agentError = classifyDelegationFailure("Код возврата 1", {
    model: "ollama/qwen3-light:latest",
    owner: "ST101-OS-PROBE",
    logTail: "stdout: работа завершена\nstderr: boom",
  });
  check(
    "ST-101.4: ненулевой exit без сигнатуры → agent-error с кодом и хвостом лога",
    agentError?.reason === "agent-error" &&
      agentError.exitCode === 1 &&
      agentError.detail?.includes("exitCode=1") &&
      agentError.detail?.includes("stderr: boom"),
    agentError
  );

  const exitFromLog = classifyDelegationFailure("Запуск завершён без отчёта", {
    model: "ollama/qwen3-light:latest",
    owner: "ST101-OS-PROBE",
    logTail: "line 1\nКод возврата 4",
  });
  check(
    "ST-101.4: exit из хвоста лога тоже классифицируется",
    exitFromLog?.reason === "agent-error" && exitFromLog.exitCode === 4,
    exitFromLog
  );

  const exitMaskedOffTopic = classifyDelegationFailure(
    "ST-63.6: ответ агента не подтверждён content gate; Код возврата 2",
    { model: "opencode/hy4-flash-free", owner: "ST101-PROBE" }
  );
  check(
    "ST-101.4/ST-113.4: ненулевой exit не маскируется off-topic",
    exitMaskedOffTopic?.reason === "agent-error" && exitMaskedOffTopic.exitCode === 2,
    exitMaskedOffTopic
  );

  // ST-113.4: обёртка пишет «Ответ модели получен: код=1», а не «Код возврата».
  // Раньше этот код не распознавался и прогон оставался off-topic без exitCode.
  const exitFromWrapperLog = classifyDelegationFailure(
    "ST-63.6: ответ агента не подтверждён content gate",
    {
      model: "ollama/qwen3-light:latest",
      owner: "ST113-OS-PROBE",
      logTail: "line before\nОтвет модели получен: код=1, за:9с, модель=test\nstderr: boom",
    }
  );
  check(
    "ST-113.4: код=1 из лога обёртки → agent-error с exitCode и stderr",
    exitFromWrapperLog?.reason === "agent-error" &&
      exitFromWrapperLog.exitCode === 1 &&
      exitFromWrapperLog.detail?.includes("exitCode=1") &&
      exitFromWrapperLog.detail?.includes("stderr: boom"),
    exitFromWrapperLog
  );

  // ST-102.3: таймаут обёртки (exit 124) — timeout, а не off-topic/stall.
  const timeoutFromWrapperLog = classifyDelegationFailure("Таймаут: превышено 5 с", {
    model: "ollama/qwen3-light:latest",
    owner: "ST102-OS-PROBE",
    logTail: "Ответ модели получен: код=124, за:5с\nТаймаут: задача 'ST102-OS-PROBE' превысила лимит 5 с — процесс остановлен.",
  });
  check(
    "ST-102.3: Таймаут + код=124 → reason timeout с exitCode 124",
    timeoutFromWrapperLog?.reason === "timeout" &&
      timeoutFromWrapperLog.exitCode === 124 &&
      timeoutFromWrapperLog.detail?.includes("exitCode=124"),
    timeoutFromWrapperLog
  );

  const englishExit = classifyDelegationFailure("process exited with code 3", {
    model: "opencode/hy4-flash-free",
    owner: "ST101-PROBE",
  });
  check(
    "ST-101.4: английская формулировка exit code распознаётся",
    englishExit?.reason === "agent-error" && englishExit.exitCode === 3,
    englishExit
  );

  const zeroExit = classifyDelegationFailure("Код возврата 0", {
    model: "opencode/hy4-flash-free",
    owner: "ST101-PROBE",
  });
  check("ST-101.4: нулевой exit не создаёт agent-error", zeroExit === null, zeroExit);

  // ST-116.4: обёртка пишет «Ответ модели получен: код=1», а content gate
  // дописывает свои строки позже. Код и stderr должны извлекаться из всего
  // последнего прогона, а не только из 8-строчного хвоста.
  const wrapperLog = [
    "строка до",
    "[agent-steward] Model stderr: warning: deprecated option",
    "Ответ модели получен: код=1, за:9с, модель=test",
    "ST-63.6: ответ агента не подтверждён content gate",
  ].join("\n");
  const wrapperDiagnostics = extractDelegationLogDiagnostics(wrapperLog);
  check(
    "ST-116.4: диагностика лога достаёт код=1 и stderr",
    wrapperDiagnostics.exitCode === 1 &&
      wrapperDiagnostics.stderr?.includes("warning: deprecated option") &&
      wrapperDiagnostics.logTail?.includes("ST-63.6"),
    wrapperDiagnostics
  );

  const wrapperClassified = classifyDelegationFailure("ST-63.6: ответ агента не подтверждён content gate", {
    model: "ollama/qwen3-light:latest",
    owner: "ST116-OS-PROBE",
    logTail: wrapperDiagnostics.logTail,
    exitCode: wrapperDiagnostics.exitCode,
    stderr: wrapperDiagnostics.stderr,
  });
  check(
    "ST-116.4: явный exitCode/stderr не маскируются off-topic",
    wrapperClassified?.reason === "agent-error" &&
      wrapperClassified.exitCode === 1 &&
      wrapperClassified.detail?.includes("exitCode=1") &&
      wrapperClassified.detail?.includes("stderr: warning: deprecated option"),
    wrapperClassified
  );

  const explicitWins = classifyDelegationFailure("Код возврата 2", {
    model: "opencode/hy4-flash-free",
    owner: "ST116-PROBE",
    exitCode: 5,
    stderr: "runner crashed",
  });
  check(
    "ST-116.4: явный exitCode приоритетнее текста",
    explicitWins?.reason === "agent-error" &&
      explicitWins.exitCode === 5 &&
      explicitWins.detail?.includes("stderr: runner crashed"),
    explicitWins
  );

  // Ложное срабатывание: «код=1» в ответе модели — не код возврата процесса.
  const modelTextCode = classifyDelegationFailure("Модель сказала: код=1 в примере", {
    model: "opencode/hy4-flash-free",
    owner: "ST116-PROBE",
  });
  check("ST-116.4: код=1 вне строки обёртки не считается exit-кодом", modelTextCode === null, modelTextCode);

  check(
    "ST-116.4: пустой лог не даёт диагностики",
    extractDelegationLogDiagnostics("").exitCode === null &&
      extractDelegationLogDiagnostics("").stderr === null
  );

  // ST-125.2: единый structured-output контракт. Повтор ST-113.4/ST-116.2 на
  // зондах ST-118.1: подсказки называли только FINDING:/VERDICT: и теряли READ:,
  // поэтому отчёт без подтверждённых файлов снова уходил в partial/off-topic.
  const contract = STRUCTURED_OUTPUT_CONTRACT;
  check(
    "ST-125.2: контракт содержит FINDING/VERDICT/READ",
    contract.includes("FINDING: 1..N") &&
      contract.includes("VERDICT: PASS|FAIL|PARTIAL") &&
      contract.includes("READ: <paths>"),
    contract
  );

  const mismatchVerdict = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: false,
    gateEvaluated: true,
    answerMismatch: "MISSING",
    metaAnswer: "",
  });
  check(
    "ST-125.2: TS-вердикт ST-63.13 цитирует единый контракт",
    mismatchVerdict.status === "partial" && mismatchVerdict.reason.includes(contract),
    mismatchVerdict
  );

  const metaVerdict = resolveWrapperRecordVerdict({
    timedOut: false,
    exitCode: 0,
    gatePassed: false,
    gateEvaluated: false,
    answerMismatch: "",
    metaAnswer: "I'm ready to help",
  });
  check(
    "ST-125.2: TS-вердикт ST-65.41 цитирует единый контракт",
    metaVerdict.status === "partial" && metaVerdict.reason.includes(contract),
    metaVerdict
  );

  check(
    "ST-125.2: PS-обёртка интерполирует тот же контракт",
    WRAPPER_SCRIPT.includes(contract) &&
      (WRAPPER_SCRIPT.match(/FINDING: 1\.\.N/g) ?? []).length >= 2,
    { occurrences: (WRAPPER_SCRIPT.match(/FINDING: 1\.\.N/g) ?? []).length }
  );

  const skillSource = fs.readFileSync(path.join(process.cwd(), "src", "skill.ts"), "utf8");
  const skillMarkdown = fs.readFileSync(
    path.join(process.cwd(), "skills", "scheduled-job-best-practices", "SKILL.md"),
    "utf8"
  );
  const dryRunSource = fs.readFileSync(path.join(process.cwd(), "src", "core", "dry-run.ts"), "utf8");
  check(
    "ST-125.2: skill fallback, SKILL.md и dry_run используют тот же контракт",
    skillSource.includes("STRUCTURED_OUTPUT_CONTRACT") &&
      skillMarkdown.includes(contract) &&
      dryRunSource.includes("STRUCTURED_OUTPUT_CONTRACT")
  );

  const encodedAgentError = formatDelegationFailure({
    reason: "agent-error",
    model: "ollama/qwen3-light:latest",
    owner: "ST101-OS-PROBE",
    artifactExpected: [],
    detail: "exitCode=7; boom",
    exitCode: 7,
  });
  const decodedAgentError = readDelegationFailure(encodedAgentError);
  check(
    "ST-101.4: exitCode сохраняется в delegationFailure",
    decodedAgentError?.reason === "agent-error" && decodedAgentError.exitCode === 7,
    decodedAgentError
  );

  const encoded = formatDelegationFailure({
    reason: "off-topic",
    model: "ollama/qwen3-light:latest",
    owner: "ST101-LOCAL",
    artifactExpected: [],
    detail: "ST-63.6",
  });
  const decoded = readDelegationFailure(`boom; ${encoded}`, {
    model: "cloud-should-not-win",
    owner: "other",
  });
  check(
    "ST-101.2: код delegationFailure читается обратно без потери полей",
    decoded?.reason === "off-topic" &&
      decoded.model === "ollama/qwen3-light:latest" &&
      decoded.owner === "ST101-LOCAL",
    decoded
  );

  const annotated = annotateDelegationFailure("ST-65.41: ответ агента не содержит результата (empty agent answer)", {
    model: "ollama/qwen3-light:latest",
    owner: "ST101-LOCAL",
  });
  check(
    "ST-101.2: annotate добавляет код ровно один раз",
    typeof annotated === "string" &&
      (annotated.match(/delegationFailure:/g) || []).length === 1 &&
      readDelegationFailure(annotated)?.reason === "empty-completed",
    annotated
  );

  check(
    "ST-101.3: валидный отчёт без отказа → null",
    readDelegationFailure(validReport) === null,
    readDelegationFailure(validReport)
  );

  const redoPlan = planDelegationFallback(offTopic);
  const transportPlan = planDelegationFallback(transport);
  const artifactPlan = planDelegationFallback(artifact);
  check(
    "ST-101.2: fallback-план не молчит и выбирает действие по причине",
    redoPlan?.action === "redo-in-main" &&
      transportPlan?.action === "redo-in-main" &&
      artifactPlan?.action === "collect-artifact" &&
      artifactPlan.artifactExpected.length === 2 &&
      planDelegationFallback(null) === null,
    { redoPlan, transportPlan, artifactPlan }
  );

  const runBefore = [];
  const runAfter = [
    {
      id: 101,
      taskName: "ST101-PROBE",
      status: "partial",
      startedAt: "2026-12-02T00:00:00.000Z",
      error: "ST-63.6: ответ агента не подтверждён content gate: FINDING:; ST-63.13: ...",
      model: "ollama/qwen3-light:latest",
    },
  ];
  const found = findNewRunSince(runBefore, runAfter, "ST101-PROBE");
  check(
    "ST-101.2: run_task_now-результат отдаёт delegationFailure",
    found?.delegationFailure?.reason === "off-topic" &&
      found.delegationFailure.model === "ollama/qwen3-light:latest" &&
      found.delegationFailure.owner === "ST101-PROBE",
    found
  );

  const historySource = fs.readFileSync(path.resolve("src/history.ts"), "utf8");
  check(
    "ST-101.2: loadHistory разбирает delegationFailure из error",
    historySource.includes("readDelegationFailure(record.error") &&
      historySource.includes("...(delegationFailure ? { delegationFailure } : {})")
  );
}

const failed = results.filter((r) => !r.ok);
console.log(`\nAgent tools: ${results.length - failed.length}/${results.length} проверок пройдено.`);
process.exit(failed.length > 0 ? 1 : 0);
