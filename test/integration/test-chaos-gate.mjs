// Chaos-сценарий «qualityGate намеренно фейлится» (QW-6/AU-1.2, QA-HYB-12):
// процесс убит kill -9 посреди шага gate, после восстановления и resume gate
// честно падает (exit != 0), и durable-состояние обязано это показать:
//  - шаг agent, завершённый до краха, не переигрывается;
//  - gate повторяется с attempt = 2 и падает с сохранённой причиной;
//  - шаг notify после gate НЕ выполняется и остаётся pending;
//  - запуск завершается failed (не passed), running-шагов и лизов не остаётся;
//  - повторное восстановление ничего не меняет, SQLite integrity_check = ok.
//
// Запуск: node test/integration/test-chaos-gate.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sched-chaos-gate-"));
const dbPath = path.join(tempRoot, "scheduler.db");
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_DB = dbPath;

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exitCode = 1;
  } else {
    console.log("OK: " + msg);
  }
};

const { initDb, closeDb, getDb } = await import("../../dist/db/index.js");
const repo = await import("../../dist/db/runs-repo.js");
const journal = await import("../../dist/db/run-journal.js");
const resume = await import("../../dist/db/run-resume.js");

const dbModuleUrl = pathToFileURL(path.join(process.cwd(), "dist", "db", "index.js")).href;
const journalModuleUrl = pathToFileURL(
  path.join(process.cwd(), "dist", "db", "run-journal.js"),
).href;

// Дочерний процесс выполняет цепочку agent → gate → notify и печатает маркеры.
// Родитель убивает его ровно после старта шага gate.
const childFile = path.join(tempRoot, "gate-runner.mjs");
fs.writeFileSync(
  childFile,
  [
    `import { initDb } from ${JSON.stringify(dbModuleUrl)};`,
    `import { runStepStatefullyAsync } from ${JSON.stringify(journalModuleUrl)};`,
    "const [runId, delayMs, ...steps] = process.argv.slice(2);",
    "initDb(process.env.OPENCODE_SCHEDULER_DB);",
    "for (const name of steps) {",
    "  await runStepStatefullyAsync(runId, name, async () => {",
    "    console.log(`started:${name}`);",
    "    await new Promise((resolve) => setTimeout(resolve, Number(delayMs)));",
    "    console.log(`done:${name}`);",
    "    return `${name}-done`;",
    "  });",
    "}",
    "",
  ].join("\n"),
  "utf8",
);

const chain = ["agent", "gate", "notify"];
const GATE_FAILURE_MARKER = "QA-HYB-12 deliberate qualityGate failure (exit 3)";

const stepStatus = (runId, name) => repo.getStep(runId, name)?.status;
const stepAttempt = (runId, name) => repo.getStep(runId, name)?.attempt;

initDb(dbPath);
const run = repo.createRun({
  taskName: "chaos-gate",
  steps: chain.map((stepName) => ({ stepName })),
});
const runId = run.id;
closeDb();

const child = await new Promise((resolve, reject) => {
  const proc = spawn(process.execPath, [childFile, runId, "500", ...chain], {
    env: { ...process.env, OPENCODE_SCHEDULER_DB: dbPath },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let killed = false;
  const watchdog = setTimeout(() => {
    if (!killed) proc.kill("SIGKILL");
  }, 30000);
  watchdog.unref();
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (!killed && stdout.includes("started:gate")) {
      killed = true;
      proc.kill("SIGKILL");
    }
  });
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  proc.on("error", reject);
  proc.on("exit", (code, signal) => {
    clearTimeout(watchdog);
    resolve({ stdout, stderr, code, signal, killed });
  });
});

assert(child.killed, "процесс убит после старта шага gate");
assert(child.stdout.includes("done:agent"), "шаг agent успел завершиться до краха");
assert(!child.stdout.includes("done:gate"), "шаг gate не успел завершиться до kill -9");
assert(child.stderr === "", "дочерний процесс не писал в stderr");

initDb(dbPath);
assert(
  stepStatus(runId, "agent") === "passed" && stepAttempt(runId, "agent") === 1,
  "шаг agent до краха завершён passed, attempt = 1",
);
assert(
  stepStatus(runId, "gate") === "running" && stepAttempt(runId, "gate") === 1,
  "шаг gate после краха остался running, attempt = 1",
);
assert(stepStatus(runId, "notify") === "pending", "шаг notify после краха остался pending");

const integrity = getDb().prepare("PRAGMA integrity_check;").get();
assert(String(integrity?.integrity_check) === "ok", "SQLite integrity_check = ok");

const expiredNow = new Date(Date.now() + journal.STEP_LEASE_MS + 1000);
const recovered = journal.recoverInterruptedSteps(runId, { now: expiredNow });
assert(recovered.length === 1, "recoverInterruptedSteps нашёл ровно один зависший шаг");
assert(
  recovered[0]?.stepName === "gate" &&
    recovered[0]?.status === "failed" &&
    recovered[0]?.attempt === 1 &&
    recovered[0]?.error === journal.STEP_INTERRUPTED_ERROR,
  "прерванный gate помечен failed, attempt = 1, причина сохранена",
);
assert(journal.listRunningSteps(runId).length === 0, "running-шагов не осталось после recovery");
assert(resume.findResumeStep(runId)?.stepName === "gate", "findResumeStep указывает на gate");

// Resume: agent НЕ переигрывается, gate теперь честно падает, notify не выполняется.
const calls = [];
const handlers = {
  agent: () => {
    calls.push("agent");
    return "agent-again";
  },
  gate: () => {
    calls.push("gate");
    throw new Error(GATE_FAILURE_MARKER);
  },
  notify: () => {
    calls.push("notify");
    return "notify-done";
  },
};
const result = resume.resumeRunSync(runId, { handlers });

assert(result.resumedFrom === "gate", "resume начался с gate");
assert(result.resumedFromAttempt === 2, "gate выполнен с attempt = 2");
assert(
  JSON.stringify(result.executed) === JSON.stringify(["gate"]),
  "resume выполнил только gate",
);
assert(
  JSON.stringify(result.skipped) === JSON.stringify(["agent"]),
  "завершённый agent пропущен",
);
assert(
  JSON.stringify(calls) === JSON.stringify(["gate"]),
  "обработчик agent повторно не вызывался, notify не вызывался",
);
assert(result.failedStep === "gate", "failedStep = gate");
assert(
  String(result.error ?? "").includes(GATE_FAILURE_MARKER),
  "причина намеренного падения gate сохранена в результате resume",
);
assert(result.run.status === "failed", "запуск завершён failed, а не passed");
assert(Boolean(result.run.finishedAt), "у завершённого запуска есть finished_at");
assert(
  stepStatus(runId, "gate") === "failed" && stepAttempt(runId, "gate") === 2,
  "шаг gate: failed, attempt = 2",
);
assert(
  String(repo.getStep(runId, "gate")?.error ?? "").includes(GATE_FAILURE_MARKER),
  "причина падения gate сохранена в записи шага",
);
assert(stepStatus(runId, "notify") === "pending", "шаг notify не выполнялся и остался pending");
assert(
  stepStatus(runId, "agent") === "passed" && stepAttempt(runId, "agent") === 1,
  "шаг agent не переигран: passed, attempt = 1",
);
assert(journal.listRunningSteps(runId).length === 0, "running-шагов не осталось после падения gate");
assert(
  journal.recoverInterruptedSteps(runId).length === 0,
  "повторное восстановление после падения gate ничего не меняет",
);
assert(
  repo.listRunSteps(runId).length === chain.length,
  "количество шагов не изменилось (дублей нет)",
);

closeDb();
fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

console.log(
  process.exitCode
    ? "\nChaos gate: есть ошибки."
    : "\nChaos gate: намеренно падающий qualityGate после краха и resume честно завершает запуск failed без переигрывания agent и без notify.",
);
