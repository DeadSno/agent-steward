import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-ab8-"));
const dbPath = path.join(root, "mission.db");
process.env.OPENCODE_SCHEDULER_DB = dbPath;

const { initDb, closeDb, getDb } = await import("../../dist/db/index.js");
const { listRuns, listRunSteps, createRun } = await import("../../dist/db/runs-repo.js");
const {
  runMission,
  normalizeMissionSpec,
  formatLogRunMarker,
  extractLastRunLog,
  extractPreFlightLogLines,
  createMissionWrapperExecutor,
  resolveMissionCloudModel,
  resolveMissionCloudModels,
  createMissionCloudFailoverExecutor,
  resolveMissionTaskClass,
} = await import("../../dist/core/mission.js");
const audit1391 = await import("../../dist/core/audit.js");
const { createRegisteredRunContext, createAdHocRunContext } = await import("../../dist/core/execution.js");
const { compilePermissionPolicy, RISK_CLASSES } = await import("../../dist/core/permissions.js");

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ok  ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
    process.exitCode = 1;
  }
}

initDb(dbPath);

// 1. Dry-run: план строится, запуск в ledger не создаётся.
{
  const result = await runMission(
    { prompt: "подготовь отчёт", taskName: "ad-hoc-dry", cwd: root, dryRun: true },
    { executor: { id: "fake", supports: () => true, execute: async () => ({ output: "no" }) } },
  );
  check("dry-run: success", result.success === true);
  check("dry-run: статус planned", result.status === "planned");
  check("dry-run: runId пустой", result.runId === null);
  check("dry-run: описание содержит шаг", result.description.includes("ad-hoc-dry"), result.description);
  check("dry-run: запись в ledger не создана", listRuns().length === 0);
}

// 1b. W-3: два dry-run в одном cwd проходят параллельно (нет захвата activeWorkspaces).
{
  let prepared = 0;
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const onPrepared = () => {
    prepared += 1;
    if (prepared === 2) release();
  };
  const attempts = Promise.all([
    runMission({ prompt: "параллельный dry A", cwd: root, dryRun: true }, { onPrepared }),
    runMission({ prompt: "параллельный dry B", cwd: root, dryRun: true }, { onPrepared }),
  ]);
  let results;
  try {
    results = await Promise.race([
      attempts,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("второй dry-run заблокирован activeWorkspaces")),
          2000,
        ),
      ),
    ]);
  } catch (err) {
    check("dry-run: два вызова в одном cwd проходят параллельно", false, String(err));
  }
  if (results) {
    check(
      "dry-run: два вызова в одном cwd проходят параллельно",
      results.length === 2 && results.every((item) => item.success && item.dryRun === true) && prepared === 2,
    );
    check("dry-run: параллельные вызовы не пишут ledger", listRuns().length === 0);
  }
}

// 2. Обычный ad-hoc запуск проходит через единый путь и пишет ledger.
{
  const calls = [];
  const result = await runMission(
    {
      prompt: "проверь репозиторий",
      taskName: "ad-hoc-live",
      cwd: root,
      taskType: "run_tests",
      model: "test/model",
    },
    {
      executor: {
        id: "fake",
        supports: (route) => route.executor !== null,
        execute: async (input) => {
          calls.push(input);
          return { output: "готово" };
        },
      },
    },
  );
  check("запуск: success", result.success === true, result.error ?? "");
  check("запуск: статус passed", result.status === "passed");
  check("запуск: runId выдан", typeof result.runId === "string" && result.runId.length > 0);
  const runs = listRuns();
  check("запуск: одна запись в ledger", runs.length === 1, String(runs.length));
  const run = runs[0];
  check("запуск: имя задачи сохранено", run?.taskName === "ad-hoc-live");
  check("запуск: статус run passed", run?.status === "passed");
  check("запуск: metadata.adHoc", run?.metadata?.adHoc === true);
  const steps = listRunSteps(run.id);
  check("запуск: один шаг", steps.length === 1, String(steps.length));
  check("запуск: шаг passed", steps[0]?.status === "passed");
  check("запуск: output шага сохранён", steps[0]?.output === "готово", JSON.stringify(steps[0]?.output));
  check("запуск: исполнитель получил промпт", calls[0]?.context.prompt === "проверь репозиторий");
  check("запуск: исполнитель получил модель", calls[0]?.context.profile.model === "test/model");
}

// 3. Ошибка исполнителя переводит run в failed и сохраняет причину.
{
  const result = await runMission(
    { prompt: "сломайся", taskName: "ad-hoc-fail", cwd: root },
    {
      executor: {
        id: "fake",
        supports: () => true,
        execute: async () => ({ output: "частично", error: "boom" }),
      },
    },
  );
  check("ошибка: success false", result.success === false);
  check("ошибка: статус failed", result.status === "failed");
  check("ошибка: причина в результате", String(result.error).includes("boom"), String(result.error));
  const run = listRuns("ad-hoc-fail")[0];
  check("ошибка: run failed в ledger", run?.status === "failed");
  check("ошибка: шаг failed в ledger", listRunSteps(run.id)[0]?.status === "failed");
}

// 4. Один workspace — одна миссия: параллельный запуск отклоняется.
{
  let release;
  const blocker = new Promise((resolve) => {
    release = resolve;
  });
  let preparedResolve;
  const prepared = new Promise((resolve) => {
    preparedResolve = resolve;
  });
  const executor = {
    id: "slow",
    supports: () => true,
    execute: async () => {
      await blocker;
      return { output: "done" };
    },
  };
  const first = runMission(
    { prompt: "долгая миссия", taskName: "ad-hoc-long", cwd: root },
    { executor, onPrepared: () => preparedResolve() },
  );
  await prepared;
  await assert.rejects(
    runMission(
      { prompt: "вторая миссия", taskName: "ad-hoc-second", cwd: root },
      { executor },
    ),
    /уже выполняется миссия/,
  );
  check("блокировка: второй запуск отклонён", true);
  release();
  const finished = await first;
  check("блокировка: первый запуск завершён", finished.success === true, finished.error ?? "");
  const again = await runMission(
    { prompt: "после блокировки", taskName: "ad-hoc-after", cwd: root },
    { executor: { id: "fake", supports: () => true, execute: async () => ({ output: "ok" }) } },
  );
  check("блокировка: lock снят после завершения", again.success === true);
}

// 5. Контракт безопасности и валидация входа.
{
  await assert.rejects(() => runMission({ prompt: "   " }), /Пустой миссия|prompt/i);
  await assert.rejects(
    () => runMission({ prompt: "x", policy: "bad" }),
    /policy/i,
  );
  await assert.rejects(
    () => runMission({ prompt: "x", timeoutSeconds: 0 }),
    /timeout/i,
  );
  await assert.rejects(
    () => runMission({ prompt: "x", session: "bad" }),
    /session/i,
  );
  await assert.rejects(
    () => runMission({ prompt: "x", allowedTools: ["bash"], deniedTools: ["bash"] }),
    /одновременно разрешён и запрещён/,
  );
  check("валидация: некорректные входы отклонены", true);
  const normalized = normalizeMissionSpec({ prompt: " x ", cwd: root, session: "reuse", sessionId: "ses_1234567890" });
  check("валидация: промпт обрезан", normalized.prompt === "x");
  check("валидация: cwd абсолютный", path.isAbsolute(normalized.cwd));
  check("валидация: cwd совпадает", normalized.cwd === path.resolve(root));
  check("валидация: session reuse сохранён", normalized.session === "reuse");
}

// 6. Ad-hoc не регистрирует задачи в ОС: в пути миссии нет планировщика.
{
  const source = fs.readFileSync("src/core/mission.ts", "utf8");
  check(
    "ОС: нет импорта планировщика",
    !/from\s+["'][^"']*(scheduler|schtasks|crontab)/.test(source),
  );
  check("ОС: нет вызова createTask", !/schedulerCreateTask|createTask\(/.test(source));
}

// 7. Маркер запуска в логе: лог НЕ очищается, прогон всегда оставляет след.
{
  const now = new Date("2026-11-19T12:00:00.000Z");
  const runMarker = formatLogRunMarker("run", "github-ci-check", now);
  const missionMarker = formatLogRunMarker("mission", "ad-hoc", now);
  check(
    "лог: маркер запуска содержит время и имя",
    runMarker === "[agent-steward] === Run started 2026-11-19T12:00:00.000Z (github-ci-check) ===\n",
    JSON.stringify(runMarker),
  );
  check("лог: маркер миссии отличается", missionMarker.includes("Mission started") && !missionMarker.includes("Run started"));
  check("лог: маркер заканчивается переводом строки", runMarker.endsWith("\n"));
  // QA #8: при создании задачи пишется маркер подготовки, а НЕ "Run started".
  const prepareMarker = formatLogRunMarker("prepare", "qa-fix8-probe", now);
  check(
    "лог: маркер подготовки не притворяется запуском",
    prepareMarker === "[agent-steward] === Task prepared 2026-11-19T12:00:00.000Z (qa-fix8-probe) ===\n" &&
      !prepareMarker.includes("Run started"),
    JSON.stringify(prepareMarker),
  );
  const missionSource = fs.readFileSync("src/core/mission.ts", "utf8");
  const indexSource = fs.readFileSync("src/index.ts", "utf8");
  check(
    "лог: подготовка миссии не очищает файл",
    !/writeFile\(logFile,\s*["']{2}/.test(missionSource),
  );
  check(
    "лог: подготовка запуска не очищает файл",
    !/writeFile\(logFile,\s*["']{2}/.test(indexSource),
  );
  // QA-E.1: потребители лога видят только последний прогон.
  const combined = [
    runMarker,
    "старый вывод предыдущей задачи\n",
    prepareMarker,
    "вывод подготовки (не запуск)\n",
    missionMarker,
    "свежий вывод\n",
    "tokens: 50\n",
  ].join("");
  const last = extractLastRunLog(combined);
  check(
    "лог: extractLastRunLog отсекает предыдущие прогоны",
    last === `${missionMarker}свежий вывод\ntokens: 50\n`,
    JSON.stringify(last),
  );
  check(
    "лог: Task prepared не считается границей прогона",
    extractLastRunLog(`${prepareMarker}нет запуска\n`) === `${prepareMarker}нет запуска\n`,
  );
  check(
    "лог: без маркера возвращается весь текст (обратная совместимость)",
    extractLastRunLog("\uFEFFстарый лог без маркеров\n") === "старый лог без маркеров\n",
  );
  const logsSource = fs.readFileSync("src/core/scheduler/logs.ts", "utf8");
  const recorderSource = fs.readFileSync("src/core/record-history.ts", "utf8");
  check(
    "лог: getTaskLogs и парсер токенов используют extractLastRunLog",
    logsSource.includes("extractLastRunLog(") && recorderSource.includes("extractLastRunLog("),
  );
  // ST-65.36: get_task_logs должен показывать вывод beforeScript, который
  // обёртка пишет до маркера Run started.
  const preFlightLog = [
    "[agent-steward] === Task prepared 2026-12-01T07:59:00.000Z (st65) ===\n",
    "[10:59:16] [stage:run][run:990] старый прогон\n",
    "[agent-steward] === Run started 2026-12-01T07:59:01.000Z (st65-old) ===\n",
    "[hook] OLD_AFTER_LINE\n",
    "[11:04:56] [stage:preFlight][run:998] Pre-flight: echo BEFORE_LINE\n",
    "[hook] ST65_PROBE_OS_BEFORE_LINE\n",
    "[agent-steward] Pre-flight stdout: ST65_PROBE_OS_BEFORE_LINE\n",
    "[agent-steward] Pre-flight успешно завершён.\n",
    "[agent-steward] === Run started 2026-12-01T08:04:56.000Z (st65) ===\n",
    "свежий вывод\n",
  ].join("");
  check(
    "лог ST-65.36: pre-flight строки возвращаются перед последним прогоном",
    extractPreFlightLogLines(preFlightLog) ===
      [
        "[11:04:56] [stage:preFlight][run:998] Pre-flight: echo BEFORE_LINE",
        "[hook] ST65_PROBE_OS_BEFORE_LINE",
        "[agent-steward] Pre-flight stdout: ST65_PROBE_OS_BEFORE_LINE",
        "[agent-steward] Pre-flight успешно завершён.",
      ].join("\n"),
    JSON.stringify(extractPreFlightLogLines(preFlightLog)),
  );
  check(
    "лог ST-65.36: без маркера запуска pre-flight не добавляется",
    extractPreFlightLogLines("старый лог без маркеров\n") === "",
  );
  check(
    "лог ST-65.36: getTaskLogs склеивает pre-flight и последний прогон",
    logsSource.includes("extractPreFlightLogLines(tail)") &&
      logsSource.includes("extractLastRunLog(tail)"),
  );
  const wrapperSource = fs.readFileSync("src/core/ps-wrapper.ts", "utf8");
  check(
    "лог: пустой код ошибки заменяется сообщением",
    wrapperSource.includes('"Код возврата $($script:exitCode)"'),
  );
  // QA-P0.2: обёртки должны оставлять маркер реального прогона, иначе
  // extractLastRunLog() не может отделить последний запуск от предыдущих.
  const { buildBashWrapperScript } = await import("../../dist/core/wrappers/bash.js");
  const bashWrapper = buildBashWrapperScript({
    sanitizedName: "qa-log-probe",
    taskName: "qa-log-probe",
    promptFile: "C:/tmp/qa-log-probe.txt",
    timeoutSeconds: 10,
    lockFile: "C:/tmp/locks/qa-log-probe.lock",
  });
  check(
    "лог QA-P0.2: bash-обёртка пишет маркер Run started в LOG_FILE",
    bashWrapper.includes("[agent-steward] === Run started %s (%s) ===") &&
      bashWrapper.includes('>> "$LOG_FILE" 2>/dev/null || true'),
  );
  check(
    "лог QA-P0.2: PS-обёртка пишет маркер Run started без префикса времени",
    wrapperSource.includes('"[agent-steward] === Run started " + $startedAtIso + " (" + $TaskName + ") ==="') &&
      wrapperSource.includes("Add-Content -Path $LogFile -Value (\"[agent-steward] === Run started \""),
  );
  const syntheticLog = [
    "[agent-steward] === Task prepared 2026-11-20T04:00:00.000Z (qa-log-probe) ===\n",
    "старый вывод\n",
    "[agent-steward] === Run started 2026-11-20T05:00:00.000Z (qa-log-probe) ===\n",
    "свежий вывод\n",
  ].join("");
  check(
    "лог QA-P0.2: маркер прогона отсекает подготовку и старый вывод",
    extractLastRunLog(syntheticLog) ===
      "[agent-steward] === Run started 2026-11-20T05:00:00.000Z (qa-log-probe) ===\nсвежий вывод\n",
  );
}

// 8. ARCH-2.1/2.2: риск-класс в MissionSpec/RunContext и паритет входов.
{
  const defaults = normalizeMissionSpec({ prompt: "x", cwd: root });
  check(
    "риск: без riskClass сохранено текущее поведение (hybrid, без списков)",
    defaults.riskClass === undefined &&
      defaults.policy === "hybrid" &&
      defaults.allowedTools === undefined &&
      defaults.deniedTools === undefined &&
      defaults.gateTimeoutSeconds === undefined,
  );

  const r0 = normalizeMissionSpec({ prompt: "x", cwd: root, riskClass: "R0" });
  check("риск: R0 компилируется в secure", r0.riskClass === "R0" && r0.policy === "secure");
  check("риск: R0 получает явные списки инструментов", Array.isArray(r0.allowedTools) && r0.allowedTools.length > 0 && Array.isArray(r0.deniedTools));
  check("риск: R0 получает лимит гейта из таблицы", r0.gateTimeoutSeconds === 120, String(r0.gateTimeoutSeconds));
  await assert.rejects(() => runMission({ prompt: "x", riskClass: "R9" }), /riskClass/i);
  check("риск: неизвестный класс отклоняется", true);

  const planned = await runMission(
    { prompt: "рискованный промпт", taskName: "ad-hoc-risk", cwd: root, riskClass: "R1", dryRun: true },
    { executor: { id: "fake", supports: () => true, execute: async () => ({ output: "no" }) } },
  );
  check(
    "риск: контекст миссии несёт класс и скомпилированную политику",
    planned.plan.context.riskClass === "R1" && planned.plan.context.compiledPolicy.policy === "secure",
  );

  for (const klass of RISK_CLASSES) {
    const adHoc = createAdHocRunContext("одинаковый промпт", { riskClass: klass, taskName: "parity" });
    const registered = createRegisteredRunContext(
      { name: "parity", prompt: "одинаковый промпт" },
      { riskClass: klass },
    );
    const expected = compilePermissionPolicy({ riskClass: klass });
    check(
      `${klass}: паритет ad-hoc и registered`,
      adHoc.riskClass === klass &&
        registered.riskClass === klass &&
        JSON.stringify(adHoc.compiledPolicy) === JSON.stringify(registered.compiledPolicy),
    );
    check(
      `${klass}: контекст совпадает с компилятором`,
      JSON.stringify(adHoc.compiledPolicy) === JSON.stringify(expected),
    );
  }

  const adHocScope = createAdHocRunContext("p", {
    taskName: "scope",
    policy: "secure",
    metadata: { gate: "npm test" },
  });
  const registeredScope = createRegisteredRunContext(
    { name: "scope", prompt: "p", qualityGate: "npm test" },
    { policy: "secure" },
  );
  check(
    "риск: классификация по gate scope одинакова для обоих входов",
    adHocScope.riskClass === "R1" &&
      registeredScope.riskClass === "R1" &&
      JSON.stringify(adHocScope.compiledPolicy) === JSON.stringify(registeredScope.compiledPolicy),
  );
}

// 9. ST-139.1 (WAVE-3c, F1-R): route-sensitive исполнение шага миссии —
// stall на local реально доходит до cloud-исполнителя и гейта на его
// результате; cloud в рамках tokenBudget либо аудитируется отказом.
{
  const norm1391 = normalizeMissionSpec({
    prompt: "x",
    cwd: root,
    cloudModel: " provider/cloud-1 ",
    tokenBudget: 5000,
  });
  check(
    "ST-139.1: cloudModel/tokenBudget нормализуются",
    norm1391.cloudModel === "provider/cloud-1" && norm1391.tokenBudget === 5000,
  );
  await assert.rejects(() => runMission({ prompt: "x", tokenBudget: 0 }), /tokenBudget/);
  await assert.rejects(() => runMission({ prompt: "x", tokenBudget: 1.5 }), /tokenBudget/);
  check("ST-139.1: невалидный tokenBudget отклоняется", true);

  const savedCloudEnv = process.env.AGENT_STEWARD_CLOUD_MODEL;
  delete process.env.AGENT_STEWARD_CLOUD_MODEL;
  check("ST-139.1: cloudModel по умолчанию не задан", resolveMissionCloudModel({}) === undefined);
  process.env.AGENT_STEWARD_CLOUD_MODEL = "env/cloud-1";
  check(
    "ST-139.1: env AGENT_STEWARD_CLOUD_MODEL — fallback",
    resolveMissionCloudModel({}) === "env/cloud-1" &&
      resolveMissionCloudModel({ cloudModel: "spec/cloud-1" }) === "spec/cloud-1",
  );
  if (savedCloudEnv === undefined) delete process.env.AGENT_STEWARD_CLOUD_MODEL;
  else process.env.AGENT_STEWARD_CLOUD_MODEL = savedCloudEnv;

  const localWrapper1391 = createMissionWrapperExecutor("/tmp/w-local.cmd", { cwd: root }, { route: "local", model: "ollama/mimo-v2.6:9b" });
  const cloudWrapper1391 = createMissionWrapperExecutor("/tmp/w-cloud.cmd", { cwd: root }, { route: "cloud", model: null });
  check(
    "ST-139.1: route-варианты wrapper-исполнителя различаются id и supports",
    localWrapper1391.id === "mission-wrapper-local" &&
      cloudWrapper1391.id === "mission-wrapper-cloud" &&
      localWrapper1391.supports({ executor: "local" }) &&
      !localWrapper1391.supports({ executor: "cloud" }) &&
      cloudWrapper1391.supports({ executor: "cloud" }) &&
      !cloudWrapper1391.supports({ executor: "local" }),
  );
  check(
    "ST-139.1: дескриптор несёт route/model",
    localWrapper1391.descriptor?.route === "local" &&
      localWrapper1391.descriptor?.model === "ollama/mimo-v2.6:9b" &&
      cloudWrapper1391.descriptor?.route === "cloud" &&
      cloudWrapper1391.descriptor?.model === null,
  );
  const legacyWrapper1391 = createMissionWrapperExecutor("/tmp/w.cmd", { cwd: root });
  check(
    "ST-139.1: без route — прежний единый исполнитель (resume-совместимость)",
    legacyWrapper1391.id === "mission-wrapper" && legacyWrapper1391.supports({ executor: "cloud" }),
  );

  const stallText1391 =
    "ST-128.10: обёртка прервана на стадии «Ожидание ответа модели: ollama/mimo-v2.6:9b»";
  let localCalls1391 = 0;
  let cloudCalls1391 = 0;
  const routeGate1391 = ({ step }) =>
    step.route.executor === "cloud"
      ? { ok: true }
      : { ok: false, verdict: "fail", reason: "local gate fail" };
  const escalated1391 = await runMission(
    {
      prompt: "миссия с stall на 9B",
      taskName: "ad-hoc-st1391",
      cwd: root,
      taskType: "mission",
      model: "test/model",
      riskClass: "R0",
    },
    {
      gate: routeGate1391,
      executors: [
        {
          id: "fake-local-1391",
          supports: (route) => route.executor === "local",
          execute: async () => {
            localCalls1391 += 1;
            return { output: "", error: stallText1391 };
          },
        },
        {
          id: "fake-cloud-1391",
          supports: (route) => route.executor === "cloud",
          execute: async () => {
            cloudCalls1391 += 1;
            return { output: "cloud-result-1391" };
          },
        },
      ],
    },
  );
  check("ST-139.1: stall-миссия завершается cloud-ступенью", escalated1391.success === true, String(escalated1391.error));
  check("ST-139.1: cloud-исполнитель реально вызван", cloudCalls1391 === 1, `cloudCalls=${cloudCalls1391}`);
  check("ST-139.1: local пробовался до эскалации", localCalls1391 >= 1, `localCalls=${localCalls1391}`);
  const decision1391 = audit1391.readAuditLog({
    action: "execution.escalation.decision",
    target: escalated1391.runId,
  });
  const rows1391 = (decision1391.records ?? []).map((row) =>
    typeof row?.details === "string" ? JSON.parse(row.details) : row?.details,
  );
  check(
    "ST-139.1: аудит решения несёт executorId → nextExecutorId (cloud)",
    rows1391.some(
      (details) => details?.executorId === "fake-local-1391" && details?.nextExecutorId === "fake-cloud-1391",
    ),
    JSON.stringify(rows1391),
  );

  // Бюджет: накопленный расход local выше tokenBudget — cloud не запускается.
  let cloudBlockedCalls1391 = 0;
  const blocked1391 = await runMission(
    {
      prompt: "миссия с дорогим local",
      taskName: "ad-hoc-st1391-budget",
      cwd: root,
      taskType: "mission",
      model: "test/model",
      riskClass: "R0",
      tokenBudget: 100,
    },
    {
      gate: routeGate1391,
      executors: [
        {
          id: "fake-local-1391b",
          supports: (route) => route.executor === "local",
          execute: async () => ({ output: "", error: stallText1391, usage: { tokens: 5000, costUsd: 0 } }),
        },
        {
          id: "fake-cloud-1391b",
          supports: (route) => route.executor === "cloud",
          execute: async () => {
            cloudBlockedCalls1391 += 1;
            return { output: "should-not-run" };
          },
        },
      ],
    },
  );
  check("ST-139.1: сверх бюджета миссия не проходит", blocked1391.success === false, String(blocked1391.error));
  check("ST-139.1: cloud при превышении бюджета НЕ вызван", cloudBlockedCalls1391 === 0);
  check(
    "ST-139.1: отказ облака по бюджету назван в ошибке",
    String(blocked1391.error).includes("бюджетом"),
    String(blocked1391.error),
  );
  check(
    "ST-139.1: budget_blocked записан в аудит",
    audit1391.readAuditLog({ action: "execution.escalation.budget_blocked", target: blocked1391.runId }).total >= 1,
  );

  // ST-143.3: approval перед облачной эскалацией (spec.approval, гейт только cloud-ступени).
  check(
    "ST-143.3: normalize approval:true → dashboard-канал по умолчанию",
    normalizeMissionSpec({ prompt: "x", cwd: root, approval: true }).approval?.channel === "dashboard",
  );
  let cloudApprovalCalls1433 = 0;
  const approvalSpec1433 = {
    prompt: "миссия с approval",
    taskName: "ad-hoc-st1433",
    cwd: root,
    taskType: "mission",
    model: "test/model",
    riskClass: "R0",
    approval: true,
  };
  const approvalDeps1433 = () => ({
    gate: routeGate1391,
    executors: [
      {
        id: "fake-local-1433",
        supports: (route) => route.executor === "local",
        execute: async () => ({ output: "", error: stallText1391 }),
      },
      {
        id: "fake-cloud-1433",
        supports: (route) => route.executor === "cloud",
        execute: async () => {
          cloudApprovalCalls1433 += 1;
          return { output: "cloud-after-approval" };
        },
      },
    ],
  });
  const blocked1433 = await runMission(approvalSpec1433, approvalDeps1433());
  check("ST-143.3: без решения миссия не проходит", blocked1433.success === false, String(blocked1433.error));
  check("ST-143.3: cloud НЕ вызван при pending approval", cloudApprovalCalls1433 === 0, `calls=${cloudApprovalCalls1433}`);
  check(
    "ST-143.3: ошибка называет ST-143.3",
    String(blocked1433.error).includes("ST-143.3"),
    String(blocked1433.error),
  );
  const blockedAudit1433 = audit1391.readAuditLog({
    action: "execution.escalation.approval_blocked",
    target: blocked1433.runId,
  });
  check("ST-143.3: approval_blocked записан в аудит", blockedAudit1433.total >= 1);
  const blockedDetails1433 = (blockedAudit1433.records ?? []).map((row) =>
    typeof row?.details === "string" ? JSON.parse(row.details) : row?.details,
  );
  const approvalId1433 = blockedDetails1433.find((details) => details?.approvalId)?.approvalId;
  check(
    "ST-143.3: approvalId извлечён из аудита",
    typeof approvalId1433 === "string" && approvalId1433.startsWith("approval:"),
    JSON.stringify(blockedDetails1433),
  );
  const decided1433 = audit1391.decideApproval(approvalId1433, "approve", { actor: "test-approver" });
  check("ST-143.3: decideApproval одобрил pending", decided1433?.status === "approved", JSON.stringify(decided1433));
  const approved1433 = await runMission(approvalSpec1433, approvalDeps1433());
  check(
    "ST-143.3: после одобрения та же миссия проходит cloud-ступенью",
    approved1433.success === true && cloudApprovalCalls1433 === 1,
    `${String(approved1433.error)} calls=${cloudApprovalCalls1433}`,
  );
}

// 10. WAVE-3c pt2: паритет профильного preflight mission ↔ registered.
// Класс выводится как у registered (явный → инструменты, fallback patch),
// отказ профиля ST-129.10 блокирует и dryRun, и live одинаково.
{
  check("pt2parity: явный класс patch сохраняется", resolveMissionTaskClass({ taskType: "patch" }) === "patch");
  check(
    "pt2parity: write-инструменты → patch",
    resolveMissionTaskClass({ taskType: "mission", allowedTools: ["write"] }) === "patch",
  );
  check(
    "pt2parity: read-инструменты → read-only",
    resolveMissionTaskClass({ taskType: "mission", allowedTools: ["read", "grep"] }) === "read-only",
  );
  check("pt2parity: без инструментов fallback patch", resolveMissionTaskClass({}) === "patch");

  let dryBlocked = "";
  try {
    await runMission(
      {
        prompt: "почини баг",
        taskName: "ad-hoc-pt2-dry",
        cwd: root,
        model: "ollama/qwen3-light:latest",
        allowedTools: ["write"],
        dryRun: true,
      },
      { executor: { id: "fake-pt2", supports: () => true, execute: async () => ({ output: "no" }) } },
    );
  } catch (err) {
    dryBlocked = String(err);
  }
  check("pt2parity: dryRun на triage-only модели с patch отклонён (ST-129.10)", dryBlocked.includes("ST-129.10"), dryBlocked);

  let liveBlocked = "";
  try {
    await runMission(
      {
        prompt: "почини баг",
        taskName: "ad-hoc-pt2-live",
        cwd: root,
        model: "ollama/qwen3-light:latest",
        allowedTools: ["write"],
      },
      { executor: { id: "fake-pt2", supports: () => true, execute: async () => ({ output: "no" }) } },
    );
  } catch (err) {
    liveBlocked = String(err);
  }
  check("pt2parity: live миссия отклонена так же, как dryRun", liveBlocked.includes("ST-129.10"), liveBlocked);
  check(
    "pt2parity: отклонённая миссия не создала run в ledger",
    listRuns("ad-hoc-pt2-live").length === 0,
  );

  const cloudPass = await runMission(
    {
      prompt: "почини баг",
      taskName: "ad-hoc-pt2-cloud",
      cwd: root,
      model: "test/model",
      allowedTools: ["write"],
      dryRun: true,
    },
    { executor: { id: "fake-pt2", supports: () => true, execute: async () => ({ output: "no" }) } },
  );
  check("pt2parity: не-локальная модель проходит preflight (not_local)", cloudPass.success === true && cloudPass.status === "planned");

  const mimoPass = await runMission(
    {
      prompt: "почини баг",
      taskName: "ad-hoc-pt2-mimo",
      cwd: root,
      model: "ollama/mimo-v2.6:9b",
      allowedTools: ["write"],
      dryRun: true,
    },
    { executor: { id: "fake-pt2", supports: () => true, execute: async () => ({ output: "no" }) } },
  );
  check("pt2parity: 9B (patch в профиле) проходит preflight", mimoPass.success === true && mimoPass.status === "planned");
}

// 11. F1-R2 (WAVE-3d pt3): именованный регресс spawn-квотинга win32-обёртки.
// Обёртка лежит в каталоге С ПРОБЕЛОМ; runWrapperProcess обязан запускать её
// через cmd /d /c с сырым путём (без встроенных кавычек и без /s, 5749cbd +
// WAVE-3d pt3: /s снимал закавычивание и резал путь по пробелу). На
// не-Windows .cmd не исполняется — чек тривиален.
{
  let ok = process.platform !== "win32";
  let detail = "";
  if (process.platform === "win32") {
    const spacedDir = path.join(root, "dir with spaces f1r2");
    fs.mkdirSync(spacedDir, { recursive: true });
    const spacedWrapper = path.join(spacedDir, "wrap.cmd");
    fs.writeFileSync(spacedWrapper, "@echo off\r\necho F1R2-OK\r\nexit /b 0\r\n", "utf8");
    const executor = createMissionWrapperExecutor(spacedWrapper, { cwd: root, timeoutSeconds: 30 });
    const res = await executor.execute({});
    ok = !res.error && String(res.output ?? "").includes("F1R2-OK");
    detail = JSON.stringify(res);
  }
  check("F1-R2: wrapper по пути с пробелами запускается (cmd /d /c, без встроенных кавычек и /s)", ok, detail);
}

// 12. WAVE-3g pt2: stdin обёртки — ignore, не открытая pipe. Фейк читает stdin
// до EOF: при pipe без записи он висит до внешнего таймаута (живой cloud-
// ступень 2c58b9f4: 150 с ожидания вместо pong за 3 с), при ignore — завершается.
{
  let ok = process.platform !== "win32";
  let detail = "";
  if (process.platform === "win32") {
    const readerScript = path.join(root, "stdin-eof-reader.mjs");
    fs.writeFileSync(
      readerScript,
      "process.stdin.on('data', () => {});\nprocess.stdin.on('end', () => process.stdout.write('STDIN-EOF-OK\\n'));\n",
      "utf8",
    );
    const eofWrapper = path.join(root, "wrap-stdin-eof.cmd");
    fs.writeFileSync(eofWrapper, `@echo off\r\nnode "${readerScript}"\r\nexit /b %ERRORLEVEL%\r\n`, "utf8");
    const executor = createMissionWrapperExecutor(eofWrapper, { cwd: root, timeoutSeconds: 20 });
    const res = await executor.execute({});
    ok = !res.error && String(res.output ?? "").includes("STDIN-EOF-OK");
    detail = JSON.stringify(res);
  }
  check("WAVE-3g pt2: wrapper-stdin закрыт (stdio ignore) — фейк дочитывает stdin до EOF", ok, detail);
}

closeDb();
try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {
  // Windows может держать файл БД; временный каталог очистит ОС.
}

// QA-D315-1: старые БД пользователей создавали `runs.started_at TEXT NOT NULL`.
// Pending-запуск должен создаваться и там, без нарушения контракта legacy-схемы.
{
  const legacyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-d315-"));
  const legacyDb = path.join(legacyRoot, "legacy.db");
  process.env.OPENCODE_SCHEDULER_DB = legacyDb;
  initDb(legacyDb);
  getDb().exec("DROP TABLE IF EXISTS runs");
  getDb().exec(`
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      task_name TEXT NOT NULL,
      status TEXT NOT NULL,
      parent_run_id TEXT,
      workspace_id TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      error TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  try {
    const legacyRun = createRun({ taskName: "qa-d315-legacy" });
    check(
      "QA-D315-1: pending-запуск создаётся в legacy-БД с NOT NULL started_at",
      typeof legacyRun.startedAt === "string" && legacyRun.startedAt.length > 0,
      JSON.stringify(legacyRun),
    );
  } catch (err) {
    check("QA-D315-1: pending-запуск создаётся в legacy-БД с NOT NULL started_at", false, String(err));
  }
  closeDb();
  try {
    fs.rmSync(legacyRoot, { recursive: true, force: true });
  } catch {
    // Windows может держать файл БД; временный каталог очистит ОС.
  }
}

// ST-143.4: цепочка fallback cloud-моделей (comma list + failover-исполнитель).
{
  const prevCloudEnv = process.env.AGENT_STEWARD_CLOUD_MODEL;
  try {
    check(
      "ST-143.4: resolveMissionCloudModels разбирает comma list с пробелами",
      JSON.stringify(resolveMissionCloudModels({ cloudModel: "a, b ,c" })) === JSON.stringify(["a", "b", "c"]),
    );
    check(
      "ST-143.4: одна модель — прежняя семантика resolveMissionCloudModel",
      resolveMissionCloudModel({ cloudModel: "only/one" }) === "only/one" &&
        JSON.stringify(resolveMissionCloudModels({ cloudModel: "only/one" })) === JSON.stringify(["only/one"]),
    );
    check("ST-143.4: resolveMissionCloudModel возвращает первую модель цепочки", resolveMissionCloudModel({ cloudModel: "a,b" }) === "a");
    process.env.AGENT_STEWARD_CLOUD_MODEL = "env1,env2";
    check(
      "ST-143.4: env AGENT_STEWARD_CLOUD_MODEL как fallback-цепочка",
      JSON.stringify(resolveMissionCloudModels({})) === JSON.stringify(["env1", "env2"]),
    );
    check(
      "ST-143.4: spec приоритетнее env",
      JSON.stringify(resolveMissionCloudModels({ cloudModel: "spec1" })) === JSON.stringify(["spec1"]),
    );
    delete process.env.AGENT_STEWARD_CLOUD_MODEL;
    check("ST-143.4: пустая цепочка без spec/env — []", JSON.stringify(resolveMissionCloudModels({})) === "[]");

    const calls1434 = [];
    const steps1434 = [];
    const failover1434 = createMissionCloudFailoverExecutor(
      [
        {
          model: "m1",
          executor: {
            id: "fake-m1",
            supports: (route) => route.executor === "cloud",
            execute: async () => {
              calls1434.push("m1");
              return { output: "", error: "402 Insufficient Balance" };
            },
          },
        },
        {
          model: "m2",
          executor: {
            id: "fake-m2",
            supports: (route) => route.executor === "cloud",
            execute: async () => {
              calls1434.push("m2");
              return { output: "ok2" };
            },
          },
        },
      ],
      (step) => steps1434.push(step),
    );
    const res1434 = await failover1434.execute({});
    check("ST-143.4: failover возвращает результат второй модели после 402", res1434.output === "ok2" && !res1434.error, JSON.stringify(res1434));
    check("ST-143.4: порядок попыток [m1, m2]", JSON.stringify(calls1434) === JSON.stringify(["m1", "m2"]), JSON.stringify(calls1434));
    check(
      "ST-143.4: onStepFailure один раз с model/nextModel",
      steps1434.length === 1 && steps1434[0].model === "m1" && steps1434[0].nextModel === "m2" && steps1434[0].error.includes("402"),
      JSON.stringify(steps1434),
    );
    check("ST-143.4: failover supports делегирует cloud-маршрут первой ступени", failover1434.supports({ executor: "cloud" }) === true);

    const stepsAllFail = [];
    const allFail1434 = createMissionCloudFailoverExecutor(
      [
        { model: "x1", executor: { id: "fake-x1", supports: () => true, execute: async () => ({ output: "", error: "err-x1" }) } },
        { model: "x2", executor: { id: "fake-x2", supports: () => true, execute: async () => ({ output: "", error: "err-x2" }) } },
      ],
      (step) => stepsAllFail.push(step),
    );
    const resAllFail = await allFail1434.execute({});
    check("ST-143.4: все ступени упали — возвращается ошибка последней", resAllFail.error === "err-x2", JSON.stringify(resAllFail));
    check(
      "ST-143.4: аудит-колбэк на каждую ступень, у последней nextModel=null",
      stepsAllFail.length === 2 && stepsAllFail[1].model === "x2" && stepsAllFail[1].nextModel === null,
      JSON.stringify(stepsAllFail),
    );
  } finally {
    if (prevCloudEnv === undefined) delete process.env.AGENT_STEWARD_CLOUD_MODEL;
    else process.env.AGENT_STEWARD_CLOUD_MODEL = prevCloudEnv;
  }
}

console.log(`\nМиссии: ${passed} ok, ${failed} fail`);
if (failed > 0) {
  process.exitCode = 1;
}
