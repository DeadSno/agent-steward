// ST-121.2: регрессия — штатный execution path обучает capability_map
// из gate_outcomes и эскалирует только при статистической слабости local.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "st1212-exec-"));
const dbPath = path.join(tempRoot, "capability-learning.db");

const { initDb, closeDb } = await import("../../dist/db/index.js");
const repo = await import("../../dist/db/runs-repo.js");
const capability = await import("../../dist/db/capability-repo.js");
const execution = await import("../../dist/core/execution.js");

let failures = 0;
const check = (name, ok, detail) => {
  if (ok) {
    console.log(`OK: ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL: ${name}${detail ? ` — ${detail}` : ""}`);
  }
};

initDb(dbPath);

const executor = (id, calls) => ({
  id,
  supports: () => true,
  execute: ({ step }) => {
    calls.push({ id, step: step.stepName });
    return { output: { step: step.stepName, by: id } };
  },
});

// --- 1. Штатный путь (без escalation) пишет обучение -------------------------
const calls = [];
const plan = await execution.buildExecutionPlan(
  execution.createAdHocRunContext("copy file", {
    taskName: "st1212-default",
    cwd: tempRoot,
    taskType: "run_tests",
    riskClass: "R0",
  }),
  { exploreBudget: { enabled: false } },
);
const run = await execution.executeExecutionPlan(plan, { executors: [executor("local", calls)] });
check("ST-121.2: штатный прогон passed", run.status === "passed", run.error);
const afterPass = capability.getCapability("run_tests");
check(
  "ST-121.2: успех записан в capability_map",
  !!afterPass && afterPass.runsTotal === 1 && afterPass.runsPassed === 1,
);

const gatePlan = await execution.buildExecutionPlan(
  execution.createAdHocRunContext("copy file", {
    taskName: "st1212-fail",
    cwd: tempRoot,
    taskType: "run_tests",
    riskClass: "R0",
  }),
  { exploreBudget: { enabled: false } },
);
const failedRun = await execution.executeExecutionPlan(gatePlan, {
  executors: [executor("local", calls)],
  gate: () => ({ ok: false, reason: "ST-121.2: gate down" }),
});
check("ST-121.2: провал по gate зафиксирован", failedRun.status === "failed");
const afterFail = capability.getCapability("run_tests");
check(
  "ST-121.2: провал пополняет счётчики обучения",
  !!afterFail && afterFail.runsTotal === 2 && afterFail.runsPassed === 1,
);
check(
  "ST-121.2: gate_outcomes содержат оба вердикта",
  repo.listGateOutcomes(50).filter((row) => row.taskType === "run_tests").length === 2,
);

// --- 2. Эскалация не включается, когда local статистически надёжен -----------
for (let index = 0; index < 10; index += 1) {
  capability.capabilityRouterLearn(
    { taskType: "st1212_reliable_type", passed: true, attempts: 1, firstPass: true },
    { persist: true },
  );
}
const reliableDecision = capability.capabilityRouterLearn(
  { taskType: "st1212_reliable_type", passed: false, attempts: 1, firstPass: false },
  { persist: false },
);
check(
  "ST-121.2: после 10 успехов и 1 сбоя маршрут остаётся local",
  reliableDecision.target === "local",
  reliableDecision.reason,
);

const escalationCalls = [];
const escalationPlan = await execution.buildExecutionPlan(
  execution.createAdHocRunContext("copy file", {
    taskName: "st1212-escalation",
    cwd: tempRoot,
    taskType: "st1212_reliable_type",
    riskClass: "R0",
  }),
  { exploreBudget: { enabled: false } },
);
const escalationRun = await execution.executeExecutionPlan(escalationPlan, {
  executors: [executor("local", escalationCalls), executor("cloud", escalationCalls)],
  escalation: { enabled: true, maxEscalations: 2 },
  gate: () => ({ ok: false, reason: "ST-121.2: gate down" }),
});
check(
  "ST-121.2: cloud не вызывается при надёжном local",
  escalationCalls.length > 0 && escalationCalls.every((item) => item.id === "local"),
  JSON.stringify(escalationCalls),
);
check("ST-121.2: прогон с подавленной эскалацией failed", escalationRun.status === "failed");
check(
  "ST-121.2: эскалация записала ровно один исход в обучение",
  capability.getCapability("st1212_reliable_type").runsTotal === 11,
);

closeDb();
fs.rmSync(tempRoot, { recursive: true, force: true });
console.log(`ST-121.2 capability learning: ${failures === 0 ? "все проверки пройдены" : `${failures} FAIL`}`);
if (failures > 0) process.exitCode = 1;
