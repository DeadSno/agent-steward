/**
 * ST-121.1: kill посреди прогона при превышении $/токенов.
 *
 * Проверяем два уровня:
 * 1. чистую evaluateInflightBudgetGate — день/неделя/токены задачи и fail-open;
 * 2. executeExecutionPlan — шаг с usage превышает лимит, следующие шаги
 *    помечаются skipped, запуск становится failed, алерт вызывается один раз.
 *
 * Запуск: node test/integration/test-budget-inflight.mjs (после npm run build).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  BUDGET_GATE_SKIP_EXIT_CODE,
  defaultBudgetSettings,
  evaluateInflightBudgetGate,
} from "../../dist/core/budget.js";

let passed = 0;
let failed = 0;
function check(name, cond, details = "") {
  if (cond) {
    passed++;
    console.log(`OK   ${name}`);
  } else {
    failed++;
    console.log(`FAIL ${name}${details ? ` - ${details}` : ""}`);
  }
}

const now = new Date("2026-06-17T12:00:00Z");
const rec = (iso, extra = {}) => ({ taskName: "t", status: "success", startedAt: iso, ...extra });
const off = defaultBudgetSettings();
const on = (dailyUsd, weeklyUsd = 0) => ({ enabled: true, dailyUsd, weeklyUsd });

// --- 1. чистые проверки ------------------------------------------------------

const disabled = evaluateInflightBudgetGate([], off, "t", 0, { tokens: 10_000 }, now);
check("IF-1: выключенный бюджет не убивает прогон", disabled.allowed && disabled.reason === "disabled");
const disabledTask = evaluateInflightBudgetGate([], off, "capped", 100, { tokens: 150 }, now);
check("IF-1b: tokenBudget задачи работает при выключенных $ лимитах", !disabledTask.allowed && disabledTask.reason === "task_token_exceeded");

const within = evaluateInflightBudgetGate(
  [rec("2026-06-17T01:00:00Z", { costUsd: 1 })],
  on(5),
  "t",
  0,
  { tokens: 100, costUsd: 1 },
  now,
);
check("IF-2: расход ниже лимита — allowed", within.allowed && within.reason === "within_limit");
check("IF-2: in-flight расход виден в решении", within.report.day.spentUsd === 1 && within.inflight.costUsd === 1);

const dayKill = evaluateInflightBudgetGate(
  [rec("2026-06-17T01:00:00Z", { costUsd: 4 })],
  on(5),
  "t",
  0,
  { costUsd: 1.5 },
  now,
);
check("IF-3: день превышен — kill", !dayKill.allowed && dayKill.reason === "day_exceeded");
check("IF-3: период и лимит заполнены", dayKill.period === "day" && dayKill.limit === 5);
check(
  "IF-3: сообщение содержит суммы",
  dayKill.message.includes("daily spend $5.5 of $5") && dayKill.message.includes("run stopped"),
  dayKill.message,
);

const weekKill = evaluateInflightBudgetGate(
  [rec("2026-06-16T01:00:00Z", { costUsd: 9 })],
  on(100, 10),
  "t",
  0,
  { costUsd: 1 },
  now,
);
check("IF-4: неделя превышена — kill", !weekKill.allowed && weekKill.reason === "week_exceeded");
check("IF-4: ошибка дня не маскирует неделю", weekKill.period === "week");

const tokenKill = evaluateInflightBudgetGate([], off, "capped", 100, { tokens: 150 }, now);
check("IF-5: токены задачи превышены — kill", !tokenKill.allowed && tokenKill.reason === "task_token_exceeded");
check("IF-5: period=task и имя задачи в сообщении", tokenKill.period === "task" && tokenKill.message.includes("capped"));
const tokenEqual = evaluateInflightBudgetGate([], off, "capped", 100, { tokens: 100 }, now);
check("IF-5: равенство лимиту не убивает (строгое >)", tokenEqual.allowed);

const garbage = evaluateInflightBudgetGate([], off, "capped", 0, { tokens: -50, costUsd: Number.NaN }, now);
check("IF-6: отрицательные/NaN значения игнорируются", garbage.allowed && garbage.inflight.tokens === 0 && garbage.inflight.costUsd === 0);

const running = evaluateInflightBudgetGate(
  [rec("2026-06-17T01:00:00Z", { costUsd: 100, status: "running" })],
  on(1),
  "t",
  0,
  {},
  now,
);
check("IF-7: незавершённые прогоны не считаются дважды", running.allowed);

// --- 2. kill внутри executeExecutionPlan ------------------------------------

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-st121-"));
const dbPath = path.join(tempRoot, "inflight.db");
const { initDb, closeDb } = await import("../../dist/db/index.js");
const repo = await import("../../dist/db/runs-repo.js");
const execution = await import("../../dist/core/execution.js");
initDb(dbPath);

const calls = [];
const alerts = [];
const plan = await execution.buildExecutionPlan(
  execution.createAdHocRunContext("run tests; write file", {
    taskName: "kill-test",
    cwd: tempRoot,
    riskClass: "R0",
  }),
);
check("IF-8: план содержит два шага", plan.steps.length === 2, `steps=${plan.steps.length}`);

const executor = {
  id: "fake-usage",
  supports: (route) => route.executor !== null,
  execute: ({ step }) => {
    calls.push(step.stepName);
    // Первый шаг уже перебирает tokenBudget=100; второй не должен исполниться.
    return { output: { step: step.stepName }, usage: { tokens: 150, costUsd: 0.01 } };
  },
};

const run = await execution.executeExecutionPlan(plan, {
  executors: [executor],
  gate: () => ({ ok: true }),
  // ST-121.1: монитор собирается из чистой функции — так же его подключает сервер.
  inflightBudget: {
    evaluate: (usage) =>
      evaluateInflightBudgetGate([], { enabled: false, dailyUsd: 0, weeklyUsd: 0 }, "kill-test", 100, usage, now),
    onExceeded: (decision) => alerts.push(decision.reason),
  },
});

check("IF-9: запуск помечен failed", run.status === "failed", run.status);
check("IF-10: причина остановки сохранена в результате", run.budget?.reason === "task_token_exceeded", JSON.stringify(run.budget));
check("IF-11: второй шаг не исполнялся", calls.length === 1, JSON.stringify(calls));
check("IF-12: второй шаг skipped с причиной", run.steps[1]?.status === "skipped" && /budget kill/.test(run.steps[1]?.error ?? ""), JSON.stringify(run.steps));
check("IF-13: onExceeded вызван ровно один раз", alerts.length === 1 && alerts[0] === "task_token_exceeded", JSON.stringify(alerts));
check("IF-14: ledger запуска failed", repo.getRun(run.runId)?.status === "failed", repo.getRun(run.runId)?.status);
check(
  "IF-15: ledger второго шага skipped",
  repo.getStep(run.runId, plan.steps[1].stepName)?.status === "skipped",
);

// --- 3. createOpenCodeExecutor прокидывает usage ----------------------------

const structured = execution.createOpenCodeExecutor(() => ({ output: "ok", usage: { tokens: 7, costUsd: 0.02 } }));
const structuredResult = await structured.execute({
  step: plan.steps[0],
  context: plan.context,
  plan,
});
check(
  "IF-16: structured usage доходит до StepExecutionResult",
  structuredResult.output === "ok" && structuredResult.usage?.tokens === 7 && structuredResult.usage?.costUsd === 0.02,
  JSON.stringify(structuredResult),
);
const plain = execution.createOpenCodeExecutor(() => "plain-output");
const plainResult = await plain.execute({ step: plan.steps[0], context: plan.context, plan });
check("IF-17: legacy-значение остаётся output без usage", plainResult.output === "plain-output" && plainResult.usage === undefined);

// --- 4. PS-обёртка: kill посреди прогона -------------------------------------
const { WRAPPER_SCRIPT } = await import("../../dist/core/ps-wrapper.js");
check(
  "IF-19: сторож прогресса периодически зовёт recorder --inflight-gate",
  WRAPPER_SCRIPT.includes("--inflight-gate") &&
    WRAPPER_SCRIPT.includes("$TaskNameW") &&
    WRAPPER_SCRIPT.includes("$RecorderPath"),
);
check(
  "IF-20: kill по бюджету пишет причину ST-121.1 в marker/лог",
  WRAPPER_SCRIPT.includes("ST-121.1: прогон остановлен"),
);
const { buildBashWrapperScript } = await import("../../dist/core/wrappers/bash.js");
const bashScript = buildBashWrapperScript({
  taskName: "t",
  prompt: "p",
  promptFile: path.join(tempRoot, "p.txt"),
  timeoutSeconds: 10,
  workdir: tempRoot,
  lockFile: path.join(tempRoot, "t.lock"),
  logFile: path.join(tempRoot, "t.log"),
  recorderFile: path.resolve("dist/core/record-history.js"),
});
check(
  "IF-20b: bash-обёртка тоже запускает сторож бюджета",
  bashScript.includes("--inflight-gate") && bashScript.includes("BUDGET_WATCH"),
);

check("IF-18: код остановки бюджета стабилен", BUDGET_GATE_SKIP_EXIT_CODE === 3);

// --- 5. CLI-гейт обёртки: recorder --inflight-gate --------------------------
const cliRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-st121-cli-"));
const cliPlugin = path.join(cliRoot, "opencode", "windows-scheduler");
fs.mkdirSync(cliPlugin, { recursive: true });
fs.writeFileSync(
  path.join(cliPlugin, "settings.json"),
  JSON.stringify({ budgets: { enabled: false, dailyUsd: 0, weeklyUsd: 0 } }),
  "utf8",
);
const cliDb = path.join(cliPlugin, "cli.db");
const cliLog = path.join(cliRoot, "run.log");
fs.writeFileSync(cliLog, "tokens: 150\ncostUsd: 0.02\n", "utf8");
const { saveTask } = await import("../../dist/db/tasks-repo.js");
initDb(cliDb);
saveTask({ name: "cli-capped", schedule: "* * * * *", prompt: "x", tokenBudget: 100 });
closeDb();
const cliResult = spawnSync(
  process.execPath,
  [path.resolve("dist/core/record-history.js"), "--inflight-gate", "cli-capped", cliLog],
  {
    encoding: "utf8",
    timeout: 30000,
    env: {
      ...process.env,
      APPDATA: cliRoot,
      OPENCODE_SCHEDULER_HOME: cliPlugin,
      OPENCODE_SCHEDULER_DB: cliDb,
    },
  },
);
check("IF-21: recorder --inflight-gate возвращает код 3", cliResult.status === 3, `status=${cliResult.status} ${cliResult.stderr}`);
check(
  "IF-22: причина kill содержит фактический расход",
  /run used 150 of 100 tokens/.test(cliResult.stdout ?? ""),
  cliResult.stdout,
);
fs.rmSync(cliRoot, { recursive: true, force: true });

closeDb();
fs.rmSync(tempRoot, { recursive: true, force: true });

console.log(`\nST-121.1 inflight budget: ${passed}/${passed + failed} проверок прошли.`);
process.exit(failed > 0 ? 1 : 0);
