// PROD-3: `agent-steward quickstart` / `demo`.
//
// Проверяем:
//  1. Чистую логику на внедряемых зависимостях: стадии помечены
//     реальное/синтетика, экономия считается реальными функциями по
//     записанным строкам, сломанный гейт/каталог дают понятную ошибку;
//  2. Физический прогон собранного CLI на чистой temp-БД: ledger-записи,
//     routing trace, история и видимая карточка в дашборде.
//
// Запуск: node test/unit/test-quickstart.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "../..");
const cli = path.join(root, "dist", "cli.js");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-quickstart-"));

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exitCode = 1;
  } else {
    console.log("OK: " + msg);
  }
};

const {
  runDemoScenario,
  runQuickstartScenario,
  formatQuickstartHuman,
  QUICKSTART_SCHEMA_VERSION,
  DEMO_TASK_NAME,
  QUICKSTART_TASK_NAME,
} = await import("../../dist/core/quickstart.js");

// --- Фейковые зависимости: БД в памяти, гейт — заданная последовательность -
function fakeDeps({ gateSequence = [], gateThrows = false, dirHasEntries = false } = {}) {
  const state = {
    runs: [],
    gates: [],
    history: [],
    tasks: [],
    files: new Map(),
    runCounter: 0,
    gateIndex: 0,
  };
  const now = () => new Date().toISOString();
  const deps = {
    nowIso: now,
    nowMs: () => Date.now(),
    makeExampleDir: () => "/fake/example-dir",
    ensureDir: () => {},
    writeExampleFile: (filePath, content) => {
      state.files.set(filePath, content);
    },
    dirHasEntries: () => dirHasEntries,
    runGate: async () => {
      if (gateThrows) throw new Error("spawn gate: ENOENT");
      const scripted = gateSequence[Math.min(state.gateIndex, gateSequence.length - 1)] ?? { exitCode: 0 };
      state.gateIndex += 1;
      return {
        exitCode: scripted.exitCode,
        durationMs: scripted.durationMs ?? 5,
        stdout: scripted.stdout ?? "",
        stderr: scripted.stderr ?? "",
      };
    },
    createRun: ({ taskName }) => {
      state.runCounter += 1;
      const runId = `fake-run-${state.runCounter}`;
      state.runs.push({ id: runId, taskName, status: "running", startedAt: now(), createdAt: now() });
      return { runId, stepId: `${runId}-step` };
    },
    finishStep: () => {},
    finishRun: (runId, status) => {
      const run = state.runs.find((r) => r.id === runId);
      if (run) run.status = status;
    },
    recordGateOutcome: (outcome) => {
      state.gates.push({
        runId: outcome.runId,
        tokens: outcome.tokens,
        costUsd: outcome.costUsd,
        modelVersion: outcome.modelVersion,
        routeReason: outcome.routeReason,
        createdAt: now(),
        verdict: outcome.verdict,
        outcomeKey: outcome.outcomeKey,
      });
      return outcome.outcomeKey;
    },
    recordHistoryRun: (input) => {
      state.history.push({ ...input, createdAt: now() });
    },
    saveExampleTask: (definition) => {
      state.tasks.push(definition);
    },
    listRuns: () => state.runs.map((r) => ({ ...r })),
    listGateOutcomes: () => state.gates.map((g) => ({ ...g })),
  };
  return { deps, state };
}

// --- 1. Demo на фейках: стадии, экономия, честность -------------------------
const demoFake = fakeDeps({
  gateSequence: [
    { exitCode: 1, stderr: "FAIL" },
    { exitCode: 0, stdout: "OK" },
  ],
});
const demo = await runDemoScenario(demoFake.deps);
assert(demo.schemaVersion === QUICKSTART_SCHEMA_VERSION && demo.command === "demo", "demo: schemaVersion/command");
assert(demo.ok === true && demo.exitCode === 0, "demo: ok и exit 0 при FAIL→PASS гейтах");
assert(demo.runIds.length === 2 && demo.artifacts.gateOutcomeKeys.length === 2, "demo: 2 запуска, 2 gate_outcomes");
const stageIds = demo.stages.map((s) => s.id);
assert(
  stageIds.indexOf("fixture") < stageIds.indexOf("local-attempt") &&
    stageIds.indexOf("local-attempt") < stageIds.indexOf("gate-local") &&
    stageIds.indexOf("gate-local") < stageIds.indexOf("cloud-escalation") &&
    stageIds.indexOf("cloud-escalation") < stageIds.indexOf("gate-cloud"),
  "demo: порядок стадий gate→эскалация→gate",
);
assert(
  demo.stages.some((s) => s.kind === "synthetic") && demo.stages.some((s) => s.kind === "real"),
  "demo: стадии помечены синтетика/реально",
);
assert(
  demo.savings?.savedUsd === 0.012 &&
    demo.savings?.escalationCostUsd === 0.008 &&
    demo.savings?.escalatedRuns === 1 &&
    demo.savings?.netEconomyUsd === 0.004,
  `demo: экономия по ledger saved=0.012 эскалация=0.008 net=+0.004 (получено saved=${demo.savings?.savedUsd} esc=${demo.savings?.escalationCostUsd} net=${demo.savings?.netEconomyUsd})`,
);
assert(
  demoFake.state.gates.some((g) => /escalat/i.test(g.routeReason ?? "")),
  "demo: эскалация помечена routeReason (ledger видит /escalat/i)",
);
assert(
  demoFake.state.history.length === 2 &&
    demoFake.state.history.some((h) => h.status === "error") &&
    demoFake.state.history.some((h) => h.status === "success"),
  "demo: history error+success",
);
const demoHuman = formatQuickstartHuman(demo);
assert(
  demoHuman.includes("[синтетика]") && demoHuman.includes("[реально]") && demoHuman.includes("saved $0.0120"),
  "demo human: маркеры [синтетика]/[реально] и экономия",
);

// --- 2. Demo: сломанный гейт и неожиданный PASS -----------------------------
const gateThrows = await runDemoScenario(fakeDeps({ gateThrows: true }).deps);
assert(
  gateThrows.ok === false && gateThrows.exitCode === 1 && /ENOENT/.test(gateThrows.error ?? ""),
  "demo: ошибка запуска гейта → ok=false, причина видна",
);

const unexpectedPass = await runDemoScenario(fakeDeps({ gateSequence: [{ exitCode: 0 }, { exitCode: 0 }] }).deps);
assert(
  unexpectedPass.ok === false && unexpectedPass.exitCode === 1,
  "demo: локальный гейт внезапно PASS → ok=false (сценарий сломан)",
);

// --- 3. Quickstart на фейках ------------------------------------------------
const qsFake = fakeDeps({ gateSequence: [{ exitCode: 1, stderr: "FAIL" }] });
const quick = await runQuickstartScenario(qsFake.deps);
assert(
  quick.ok === true && quick.exitCode === 0 && quick.command === "quickstart",
  "quickstart: ok при ожидаемом FAIL гейта",
);
assert(quick.savings === null, "quickstart: экономия не выдумывается (savings=null)");
const savedTask = qsFake.state.tasks.find((t) => t.name === QUICKSTART_TASK_NAME);
assert(
  savedTask?.qualityGate === "node check.mjs" && savedTask?.triggerType === "once",
  "quickstart: задача сохранена с objective gate",
);
assert(
  qsFake.state.gates.length === 1 &&
    qsFake.state.gates[0].verdict === "fail" &&
    qsFake.state.gates[0].tokens === null &&
    /агент не запускался/.test(qsFake.state.gates[0].routeReason ?? ""),
  "quickstart: gate-check в ledger как fail без токенов, агент не запускался",
);
assert(
  qsFake.state.history.length === 1 && qsFake.state.history[0].status === "partial",
  "quickstart: history partial (не fake success)",
);

const nonEmptyDir = await runQuickstartScenario(fakeDeps({ dirHasEntries: true }).deps, { dir: "/fake/busy" });
assert(
  nonEmptyDir.ok === false && /не пуст/.test(nonEmptyDir.error ?? ""),
  "quickstart: непустой --dir → честная ошибка",
);

const qsUnexpectedPass = await runQuickstartScenario(fakeDeps({ gateSequence: [{ exitCode: 0 }] }).deps);
assert(
  qsUnexpectedPass.ok === false && /внезапно прошёл/.test(qsUnexpectedPass.error ?? ""),
  "quickstart: гейт PASS на сломанной фикстуре → ok=false",
);

// --- 4. Физический прогон CLI на чистой temp-БД ----------------------------
const runCli = (args, extraEnv = {}) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
    timeout: 60_000,
  });

const dbPath = path.join(tempRoot, "scheduler.db");
const physEnv = { OPENCODE_SCHEDULER_DB: dbPath };

const demoRun = runCli(["demo", "--json"], physEnv);
const demoJson = demoRun.status === 0 ? JSON.parse(demoRun.stdout) : null;
assert(demoRun.status === 0, `CLI demo --json: exit 0 (получен ${demoRun.status})`);
assert(
  demoJson?.schemaVersion === 1 &&
    demoJson?.ok === true &&
    demoJson?.savings?.savedUsd === 0.012 &&
    demoJson?.savings?.escalationCostUsd === 0.008 &&
    demoJson?.savings?.netEconomyUsd === 0.004,
  "CLI demo: JSON schema, экономия saved/эскалация/net",
);
assert(demoJson?.elapsedMs < 60_000, `CLI demo: elapsedMs < 60s (получено ${demoJson?.elapsedMs})`);
assert(
  demoJson?.exampleDir &&
    fs.readFileSync(path.join(demoJson.exampleDir, "answer.txt"), "utf8") === "42\n" &&
    fs.existsSync(path.join(demoJson.exampleDir, "check.mjs")),
  "CLI demo: фикстура на диске, answer.txt=42 после синтетического фикса",
);

// Verifier: читает ту же БД отдельным процессом и проверяет ledger/trace/history.
const distUrl = (rel) => pathToFileURL(path.join(root, "dist", rel)).href;
const verifierPath = path.join(tempRoot, "verify-demo.mjs");
fs.writeFileSync(
  verifierPath,
  [
    `import { initDb } from ${JSON.stringify(distUrl("db/index.js"))};`,
    `import { listRuns, listRunSteps, listGateOutcomes, getRun } from ${JSON.stringify(distUrl("db/runs-repo.js"))};`,
    `import { getHistory } from ${JSON.stringify(distUrl("db/history-repo.js"))};`,
    `import { listTasks } from ${JSON.stringify(distUrl("db/tasks-repo.js"))};`,
    "initDb();",
    `const runs = listRuns(${JSON.stringify(DEMO_TASK_NAME)});`,
    "const gates = listGateOutcomes(100).filter((g) => runs.some((r) => r.id === g.runId));",
    `const history = getHistory(${JSON.stringify(DEMO_TASK_NAME)}, 10);`,
    "const tasks = listTasks();",
    "const steps = runs.flatMap((r) => listRunSteps(r.id).map((s) => ({ runId: r.id, stepName: s.stepName, status: s.status, metadata: s.metadata })));",
    "console.log(JSON.stringify({",
    "  runStatuses: runs.map((r) => r.status),",
    "  runRoutes: runs.map((r) => getRun(r.id)?.metadata?.routes?.[0]?.target ?? null),",
    "  gates: gates.map((g) => ({ verdict: g.verdict, routeReason: g.routeReason, tokens: g.tokens, costUsd: g.costUsd })),",
    "  steps: steps.map((s) => ({ stepName: s.stepName, status: s.status, routingReason: s.metadata?.routingReason ?? null })),",
    "  history: history.map((h) => h.status),",
    "  taskFound: tasks.some((t) => t.name === " + JSON.stringify(DEMO_TASK_NAME) + "),",
    "}));",
    "",
  ].join("\n"),
  "utf8",
);
const verifyRun = spawnSync(process.execPath, [verifierPath], {
  cwd: root,
  encoding: "utf8",
  env: { ...process.env, ...physEnv },
  timeout: 60_000,
});
const verifyJson = verifyRun.status === 0 ? JSON.parse(verifyRun.stdout.trim()) : null;
assert(verifyRun.status === 0, "verifier demo: процесс прочитал temp-БД");
assert(
  verifyJson?.runStatuses?.includes("failed") && verifyJson?.runStatuses?.includes("passed"),
  "verifier demo: runs failed+passed сохранены",
);
assert(
  verifyJson?.gates?.length === 2 &&
    verifyJson.gates.some((g) => g.verdict === "fail") &&
    verifyJson.gates.some((g) => g.verdict === "pass" && /escalat/i.test(g.routeReason ?? "")),
  "verifier demo: gate_outcomes fail+pass, эскалация видна в routeReason",
);
assert(
  verifyJson?.steps?.some((s) => /escalat/i.test(s.routingReason ?? "")) && verifyJson?.runRoutes?.includes("cloud"),
  "verifier demo: routing trace в metadata шагов и runs",
);
assert(
  (verifyJson?.history?.length ?? 0) >= 2 && verifyJson?.taskFound === true,
  "verifier demo: history >=2 и задача demo-gated-fix сохранена (карточка дашборда)",
);

// Dashboard physical: поднимаем реальный сервер на temp-БД и ищем карточку.
const dashVerifierPath = path.join(tempRoot, "verify-dashboard.mjs");
fs.writeFileSync(
  dashVerifierPath,
  [
    `import { initDb, closeDb } from ${JSON.stringify(distUrl("db/index.js"))};`,
    `import { listTasks } from ${JSON.stringify(distUrl("db/tasks-repo.js"))};`,
    `import { startDashboardServer, closeDashboardServer } from ${JSON.stringify(distUrl("server.js"))};`,
    "initDb();",
    "const deps = {",
    "  getTasks: async () => listTasks().map((t) => ({ name: t.name, schedule: t.schedule, status: t.paused ? 'paused' : 'enabled', nextRun: t.runAt ?? null, triggerType: t.triggerType, watchPath: t.watchPath ?? null, model: t.model ?? null, priority: t.priority ?? null, dependsOn: t.dependsOn ?? null, workspaceId: t.workspaceId ?? null, matrix: t.matrix ?? null, harness: t.harness })),",
    "  runTask: async () => { throw new Error('test: run disabled'); },",
    "  deleteTask: async () => { throw new Error('test: delete disabled'); },",
    "};",
    "const started = await startDashboardServer(deps, { preferred: 18923, fallback: 19923 });",
    "if (!started) { console.log(JSON.stringify({ started: false })); process.exit(0); }",
    `const page = await (await fetch("http://127.0.0.1:" + started.port + "/")).text();`,
    `const api = await (await fetch("http://127.0.0.1:" + started.port + "/api/tasks")).text();`,
    "console.log(JSON.stringify({",
    "  started: true,",
    "  port: started.port,",
    `  pageHasTask: page.includes(${JSON.stringify(DEMO_TASK_NAME)}),`,
    `  apiHasTask: api.includes(${JSON.stringify(DEMO_TASK_NAME)}),`,
    "}));",
    "await closeDashboardServer();",
    "try { closeDb(); } catch {}",
    "// Без process.exit: на Windows резкий выход ловит libuv-assertion",
    "// (UV_HANDLE_CLOSING). После close цикл событий дренируется сам.",
    "",
    "",
  ].join("\n"),
  "utf8",
);
const dashRun = spawnSync(process.execPath, [dashVerifierPath], {
  cwd: root,
  encoding: "utf8",
  env: { ...process.env, ...physEnv },
  timeout: 60_000,
});
// Сервер пишет свой лог в stdout ДО нашего JSON — берём последнюю строку.
// Страница рендерится клиентом из /api/tasks, поэтому карточка видна через API.
const dashLastLine = (dashRun.stdout ?? "").trim().split("\n").pop() ?? "";
let dashJson = null;
try {
  dashJson = JSON.parse(dashLastLine);
} catch {
  dashJson = null;
}
assert(
  dashRun.status === 0 && dashJson?.started === true,
  `dashboard physical: сервер поднялся на temp-БД (status=${dashRun.status}, stderr=${(dashRun.stderr ?? "").slice(0, 200)})`,
);
assert(
  dashJson?.apiHasTask === true,
  "dashboard physical: карточка demo-gated-fix видна через /api/tasks (страница рендерит из него)",
);

// Quickstart physical на той же чистой БД.
const qsRun = runCli(["quickstart", "--json"], physEnv);
const qsJson = qsRun.status === 0 ? JSON.parse(qsRun.stdout) : null;
assert(
  qsRun.status === 0 && qsJson?.ok === true && qsJson?.command === "quickstart",
  "CLI quickstart --json: exit 0, ok",
);
assert(
  qsJson?.exampleDir &&
    fs.readFileSync(path.join(qsJson.exampleDir, "answer.txt"), "utf8") === "41\n" &&
    fs.existsSync(path.join(qsJson.exampleDir, "README-quickstart.md")),
  "CLI quickstart: сломанная фикстура и README на диске (агент ещё не запускался)",
);

const qsVerifierPath = path.join(tempRoot, "verify-quickstart.mjs");
fs.writeFileSync(
  qsVerifierPath,
  [
    `import { initDb } from ${JSON.stringify(distUrl("db/index.js"))};`,
    `import { listRuns, listGateOutcomes } from ${JSON.stringify(distUrl("db/runs-repo.js"))};`,
    `import { getHistory } from ${JSON.stringify(distUrl("db/history-repo.js"))};`,
    `import { listTasks } from ${JSON.stringify(distUrl("db/tasks-repo.js"))};`,
    "initDb();",
    `const runs = listRuns(${JSON.stringify(QUICKSTART_TASK_NAME)});`,
    "const gates = listGateOutcomes(100).filter((g) => runs.some((r) => r.id === g.runId));",
    `const history = getHistory(${JSON.stringify(QUICKSTART_TASK_NAME)}, 10);`,
    "const tasks = listTasks();",
    "console.log(JSON.stringify({",
    "  runStatuses: runs.map((r) => r.status),",
    "  gates: gates.map((g) => ({ verdict: g.verdict, routeReason: g.routeReason, tokens: g.tokens })),",
    "  history: history.map((h) => h.status),",
    "  task: tasks.find((t) => t.name === " + JSON.stringify(QUICKSTART_TASK_NAME) + ") ?? null,",
    "}));",
    "",
  ].join("\n"),
  "utf8",
);
const qsVerifyRun = spawnSync(process.execPath, [qsVerifierPath], {
  cwd: root,
  encoding: "utf8",
  env: { ...process.env, ...physEnv },
  timeout: 60_000,
});
const qsVerifyJson = qsVerifyRun.status === 0 ? JSON.parse(qsVerifyRun.stdout.trim()) : null;
assert(
  qsVerifyJson?.task?.qualityGate === "node check.mjs" &&
    qsVerifyJson?.gates?.some((g) => g.verdict === "fail") &&
    qsVerifyJson?.history?.includes("partial"),
  "verifier quickstart: задача с гейтом, ledger fail, history partial",
);

const badFlag = runCli(["demo", "--nope"], physEnv);
assert(badFlag.status === 2 && /Неизвестная опция/.test(badFlag.stderr), "CLI demo: неверный флаг = exit 2");
const demoServe = runCli(["demo", "--serve"], physEnv);
assert(demoServe.status === 2, "CLI demo --serve: exit 2 (опция только у quickstart)");

const humanRun = runCli(["demo"], physEnv);
assert(
  humanRun.status === 0 && humanRun.stdout.includes("[синтетика]") && humanRun.stdout.includes("[реально]"),
  "CLI demo без --json: human-вывод с маркерами стадий",
);

console.log(`quickstart: физическая проверка завершена (${QUICKSTART_SCHEMA_VERSION} schema, temp=${tempRoot})`);
