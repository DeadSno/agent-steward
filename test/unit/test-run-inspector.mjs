// PROD-5: инспектор «почему выбран этот маршрут».
//
// Проверяем:
//  1. Чистую логику на инъективных зависимостях: маршрут, порог, cap,
//     эскалация, стоимость, честный no-data и маскировка секретов;
//  2. Физический прогон CLI и дашборда на отдельной temp-БД.
//
// Запуск: node test/unit/test-run-inspector.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "../..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-run-inspector-"));

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exitCode = 1;
  } else {
    console.log("OK: " + msg);
  }
};

// Env до динамических импортов: DEFAULT_DB_FILE замораживается при загрузке.
process.env.OPENCODE_SCHEDULER_DB = path.join(tempRoot, "scheduler.db");
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const { buildRouteExplanation, buildRunExplanation, formatInspectorHuman, RUN_INSPECTOR_SCHEMA_VERSION } =
  await import("../../dist/core/run-inspector.js");

const now = new Date("2026-12-21T12:00:00.000Z");
const iso = (offsetMs) => new Date(now.getTime() - offsetMs).toISOString();

const runRecord = {
  id: "11111111-1111-1111-1111-111111111111",
  taskName: "demo-gated-fix",
  status: "passed",
  startedAt: iso(120000),
  finishedAt: iso(60000),
  error: null,
  metadata: {
    routes: [
      {
        taskType: "patch",
        target: "cloud",
        transport: "local-http",
        executor: "openai-codex",
        source: "escalation",
        reason: "gate failed on local",
        routingReason: "escalated-to:cloud after gate fail",
        decision: {
          target: "cloud",
          reason: "low local success",
          effectiveSuccessRate: 0.2,
          runsTotal: 12,
        },
      },
    ],
  },
};

const fakeDeps = ({
  run = runRecord,
  steps = [],
  gates = [],
  allGates = [],
  capability = null,
  configThrows = false,
  runThrows = false,
} = {}) => ({
  now: () => now,
  getRun: () => {
    if (runThrows) throw new Error("db broken");
    return run;
  },
  listRunSteps: () => steps,
  listGateOutcomes: () => gates,
  listAllGateOutcomes: () => allGates,
  listRuns: () => [],
  getCapability: () => capability,
  getCapConfig: () => {
    if (configThrows) throw new Error("config broken");
    return { weeklyUsdCap: 10, monthlyUsdCap: 100, unknownShareMax: 0.2 };
  },
});

const gate = {
  runId: runRecord.id,
  stepName: "cloud-escalation",
  taskType: "patch",
  executor: "cloud",
  routeSource: "escalation",
  routeReason: "demo-escalated: cloud after local gate fail sk-secret-123456",
  verdict: "pass",
  attemptsToPass: 2,
  firstPass: false,
  modelVersion: "cloud/model",
  tokens: 800,
  costUsd: 0.008,
  gateDurationMs: 1200,
  createdAt: iso(60000),
};

// --- 1. Инъективные проверки -------------------------------------------------
const explained = buildRunExplanation(fakeDeps({ gates: [gate], allGates: [gate] }), runRecord.id);
assert(explained.schemaVersion === RUN_INSPECTOR_SCHEMA_VERSION && explained.kind === "run", "run: стабильная схема");
assert(
  explained.routing.length === 1 && /escalated-to:cloud/.test(explained.routing[0].routingReason ?? ""),
  "run: маршрут и причина эскалации",
);
assert(explained.routing[0].decision?.runsTotal === 12, "run: порог/доказательства из decision trace");
assert(explained.gates.length === 1 && explained.outcome.verdict === "pass", "run: гейт и исход");
assert(JSON.stringify(explained).includes("secret-123456") === false, "run: секрет в routeReason замаскирован");
assert(explained.cost.tokens === 800 && explained.cost.costUsd === 0.008, "run: стоимость из ledger");
assert(
  explained.history.correlated === false && /не доказана/.test(explained.notes.join(" ")),
  "run: история без runId честно не связана",
);

const unknownCost = buildRunExplanation(
  fakeDeps({ gates: [{ ...gate, costUsd: undefined }], allGates: [{ ...gate, costUsd: undefined }] }),
  runRecord.id,
);
assert(
  unknownCost.gates[0].costUsd === null && unknownCost.cost.unknownRows === 1,
  "run: неизвестная цена — null, не 0",
);

const broken = buildRunExplanation(fakeDeps({ runThrows: true }), runRecord.id);
assert(
  broken.kind === "run" && broken.status === "no-data" && broken.available === false,
  "run: сломанная БД → no-data без падения",
);

const missing = buildRunExplanation(fakeDeps({ run: null }), "missing");
assert(
  missing.outcome.verdict === "no-data" && /не найден/.test(missing.outcome.summary),
  "run: отсутствующий runId → честный no-data",
);

const capBroken = buildRunExplanation(fakeDeps({ gates: [gate], allGates: [gate], configThrows: true }), runRecord.id);
assert(capBroken.available === false && capBroken.cap === null, "run: сломанный cap → честная ошибка");

const capability = {
  taskType: "patch",
  model: "local-model",
  runsTotal: 10,
  runsPassed: 2,
  successRate: 0.2,
  effectiveSuccessRate: 0.2,
  avgCostUsd: 0,
  avgTimeMs: 1000,
  last10Runs: [],
  adapterRef: null,
  createdAt: iso(100000),
  updatedAt: iso(60000),
};
const route = buildRouteExplanation(fakeDeps({ allGates: [gate], capability }), "patch");
assert(route.kind === "route" && route.thresholds.localSuccess === 0.85, "route: порог local success");
assert(
  route.capability?.target === "cloud" && route.thresholds.confidence === 0.2,
  "route: capability cloud + confidence",
);
assert(
  route.recent.length === 1 && route.recent[0].routeReason?.includes("secret-123456") === false,
  "route: последние решения маскируются",
);
assert(
  route.thresholds.reason === "no-fallback-available" && /Альтернативы не заданы/.test(route.notes.join(" ")),
  "route: альтернатива не выдумана",
);
assert(formatInspectorHuman(route).includes("Пороги: local≥0.85"), "human: пороги видны");
assert(formatInspectorHuman(explained).includes("Гейт [cloud-escalation]"), "human: гейт виден");

// --- 2. Физический прогон: сидим реальные данные в отдельную БД --------------
const cli = path.join(root, "dist", "cli.js");
const distUrl = (rel) => pathToFileURL(path.join(root, "dist", rel)).href;
const seedPath = path.join(tempRoot, "seed.mjs");
fs.writeFileSync(
  seedPath,
  [
    `import { initDb, closeDb } from ${JSON.stringify(distUrl("db/index.js"))};`,
    `import { createRun, finishRun, recordGateOutcome } from ${JSON.stringify(distUrl("db/runs-repo.js"))};`,
    `import { recordRun } from ${JSON.stringify(distUrl("db/history-repo.js"))};`,
    "initDb();",
    "const run = createRun({ taskName: 'demo-gated-fix', status: 'running', metadata: { routes: [{ taskType: 'patch', target: 'cloud', executor: 'cloud', source: 'escalation', reason: 'gate fail', routingReason: 'escalated-to:cloud', decision: { target: 'cloud', reason: 'low success', effectiveSuccessRate: 0.2, runsTotal: 12 } }] }, steps: [{ stepName: 'cloud-escalation', status: 'running', metadata: { routingReason: 'escalated-to:cloud' } }] });",
    "recordGateOutcome({ outcomeKey: run.id + ':cloud-escalation:pass:2', runId: run.id, stepName: 'cloud-escalation', taskType: 'patch', executor: 'cloud', routeReason: 'escalated-to:cloud', verdict: 'pass', attemptsToPass: 2, firstPass: false, tokens: 800, costUsd: 0.008, createdAt: new Date().toISOString() });",
    "finishRun(run.id, 'passed');",
    `recordRun('demo-gated-fix', 'success', new Date().toISOString(), 1200, undefined, undefined, 800, 0.008, 'cloud/model');`,
    "console.log(run.id);",
    "closeDb();",
  ].join("\n"),
  "utf8",
);
const seed = spawnSync(process.execPath, [seedPath], {
  cwd: root,
  encoding: "utf8",
  env: { ...process.env, OPENCODE_SCHEDULER_DB: path.join(tempRoot, "scheduler.db") },
  timeout: 60_000,
});
assert(seed.status === 0, `seed: реальные данные записаны (exit ${seed.status})`);
const runId = seed.status === 0 ? seed.stdout.trim().split("\n").at(-1) : "";
const physEnv = { OPENCODE_SCHEDULER_DB: path.join(tempRoot, "scheduler.db") };
const runCli = (args) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...physEnv },
    timeout: 60_000,
  });

const runShow = runCli(["run", "show", runId, "--json"]);
const runJson = runShow.status === 0 ? JSON.parse(runShow.stdout) : null;
assert(
  runShow.status === 0 && runJson?.schemaVersion === 1 && runJson?.kind === "run",
  "CLI run show --json: exit 0, схема",
);
assert(
  runJson?.gates?.length === 1 && runJson?.outcome?.verdict === "pass",
  "CLI run show: реальный гейт прочитан из БД",
);
assert(runJson?.routing?.[0]?.routingReason?.includes("escalated"), "CLI run show: routing trace из реальной БД");
assert(
  runJson?.cost?.tokens === 800 && runJson?.cost?.costUsd === 0.008,
  "CLI run show: стоимость из реального ledger",
);

const routeExplain = runCli(["route", "explain", "--task-type", "patch", "--json"]);
const routeJson = routeExplain.status === 0 ? JSON.parse(routeExplain.stdout) : null;
assert(
  routeExplain.status === 0 && routeJson?.kind === "route" && routeJson?.recent?.length >= 1,
  "CLI route explain: реальные решения по типу",
);
assert(routeJson?.thresholds?.localSuccess === 0.85, "CLI route explain: пороги");

const missingRun = runCli(["run", "show", "00000000-0000-0000-0000-000000000000", "--json"]);
const missingJson = missingRun.status === 0 ? JSON.parse(missingRun.stdout) : null;
assert(
  missingRun.status === 0 && missingJson?.outcome?.verdict === "no-data",
  "CLI run show: неизвестный runId → no-data",
);
assert(runCli(["run", "show", runId, "--nope"]).status === 2, "CLI run show: неверный флаг = exit 2");
assert(runCli(["route", "explain"]).status === 2, "CLI route explain: без --task-type = exit 2");
assert(runCli(["run", "show", runId]).stdout.includes("Гейт [cloud-escalation]"), "CLI run show: human-вывод");

// --- 3. Физический прогон дашборда ------------------------------------------
const { startDashboardServer, closeDashboardServer } = await import("../../dist/server.js");
const { listTasks } = await import("../../dist/db/tasks-repo.js");
const serverDeps = {
  getTasks: () => listTasks(),
  runTask: async () => {
    throw new Error("read-only smoke");
  },
  deleteTask: async () => {
    throw new Error("read-only smoke");
  },
  cancelMatrix: async () => {
    throw new Error("read-only smoke");
  },
  cleanupMatrixOrphans: async () => 0,
};
await startDashboardServer(serverDeps, { preferred: 4594, fallback: 4595 });
const headers = { "X-Scheduler-Client": "dashboard" };
const fetchJson = async (url) => {
  const res = await fetch(url, { headers });
  return { status: res.status, body: await res.json() };
};
const apiRun = await fetchJson(`http://127.0.0.1:4594/api/run?runId=${encodeURIComponent(runId)}`);
assert(
  apiRun.status === 200 && apiRun.body?.kind === "run" && apiRun.body?.gates?.length === 1,
  "dashboard /api/run: 200 и реальный гейт",
);
const apiRoute = await fetchJson("http://127.0.0.1:4594/api/route?taskType=patch");
assert(apiRoute.status === 200 && apiRoute.body?.kind === "route", "dashboard /api/route: 200");
const badRun = await fetchJson("http://127.0.0.1:4594/api/run");
assert(badRun.status === 400, "dashboard /api/run: без runId → 400");
const csrf = await fetch("http://127.0.0.1:4594/api/run?runId=x", {
  headers: { ...headers, Origin: "http://evil.example" },
});
assert(csrf.status === 403, "dashboard /api/run: CSRF с чужим Origin → 403");
const html = await (await fetch("http://127.0.0.1:4594/")).text();
assert(html.includes('id="ri-run-id"') && html.includes('id="ri-result"'), "дашборд: панель инспектора на странице");
assert(html.includes("renderInspector(") && html.includes("esc("), "дашборд: экранирование динамических строк");
await closeDashboardServer();

console.log(`run-inspector: физическая проверка завершена (temp=${tempRoot})`);
