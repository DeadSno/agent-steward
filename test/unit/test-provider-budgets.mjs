// PROD-13: scoped USD-бюджеты (task/workspace/taskClass), пред-оценка из
// ledger со знаменателем, provider health поверх cooldown-ledger.
//
// Проверяем: чистую логику (нормализация, приоритет, 80/100, unknown,
// оценка no-data/insufficient/estimated, health incl. half-open и
// сохранённый lastError) + физику: temp-БД, реальный HTTP-дашборда
// /api/provider-budgets, built CLI (exit 0/1/2) и buildExecutionPlan
// с удержанием cloud-маршрута scoped-лимитом. Без реального расхода.
//
// Запуск: node test/unit/test-provider-budgets.mjs (после npm run build).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-provider-budgets-"));

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exitCode = 1;
  } else {
    console.log("OK: " + msg);
  }
};

const dbPath = path.join(tempRoot, "scheduler.db");
process.env.OPENCODE_SCHEDULER_DB = dbPath;
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const pb = await import("../../dist/core/provider-budgets.js");

const now = new Date("2026-12-21T12:00:00.000Z");
const isoAgo = (days) => new Date(now.getTime() - days * 24 * 3600 * 1000).toISOString();
const cloudRow = (overrides = {}) => ({
  executor: "cloud",
  routeReason: "escalated-to:cloud",
  costUsd: 0.01,
  createdAt: isoAgo(1),
  promptHash: "prompt-a",
  ...overrides,
});

// --- Нормализация ---------------------------------------------------------
assert(pb.PROVIDER_BUDGETS_SCHEMA_VERSION === 1, "schemaVersion зафиксирован");
assert(pb.PROVIDER_BUDGETS_SETTING_KEY === "provider_budgets_v1", "settings-ключ зафиксирован");
const norm = pb.normalizeProviderBudgetsConfig({
  limits: [
    { scope: "workspace", key: "ws-1", usdCap: 5 },
    { scope: "task", key: "my-task", usdCap: 1, windowDays: 7 },
    { scope: "taskClass", key: "patch", usdCap: 2 },
  ],
});
assert(
  norm.limits.map((l) => l.scope).join(",") === "task,workspace,taskClass" && norm.limits[0].windowDays === 7 && norm.limits[1].windowDays === 30,
  "normalize: сортировка приоритетов + default windowDays 30",
);
let threw = false;
try {
  pb.normalizeProviderBudgetsConfig({ limits: [{ scope: "nope", key: "x", usdCap: 1 }] });
} catch {
  threw = true;
}
assert(threw, "normalize: неизвестный scope отклоняется");
threw = false;
try {
  pb.normalizeProviderBudgetsConfig({
    limits: [
      { scope: "task", key: "x", usdCap: 1 },
      { scope: "task", key: "x", usdCap: 2 },
    ],
  });
} catch {
  threw = true;
}
assert(threw, "normalize: дубль scope+key отклоняется");
threw = false;
try {
  pb.normalizeProviderBudgetsConfig({ limits: [{ scope: "task", key: "x", usdCap: -1 }] });
} catch {
  threw = true;
}
assert(threw, "normalize: отрицательный cap отклоняется");
threw = false;
try {
  pb.normalizeProviderBudgetsConfig({ limits: [{ scope: "task", key: "x", usdCap: 1, windowDays: 91 }] });
} catch {
  threw = true;
}
assert(threw, "normalize: windowDays >90 отклоняется");

// --- Приоритет и удержание -------------------------------------------------
const rowsTask = [
  cloudRow({ taskName: "my-task", workspaceId: "ws-1", costUsd: 0.9, promptHash: "p1" }),
  cloudRow({ taskName: "my-task", workspaceId: "ws-1", costUsd: 0.5, promptHash: "p2" }),
  cloudRow({ taskName: "other", workspaceId: "ws-1", costUsd: 4.5, promptHash: "p3" }),
];
const configAll = pb.normalizeProviderBudgetsConfig({
  limits: [
    { scope: "task", key: "my-task", usdCap: 100, windowDays: 30 },
    { scope: "workspace", key: "ws-1", usdCap: 5, windowDays: 30 },
    { scope: "taskClass", key: "patch", usdCap: 100, windowDays: 30 },
  ],
});
const identity = { taskName: "my-task", stepName: "esc", taskClass: "patch", workspaceId: "ws-1" };
const evalBoth = pb.evaluateScopedBudgets({ config: configAll, rows: rowsTask, identity, now });
assert(evalBoth.holdCloud && evalBoth.alert100, "workspace cap достигнут → hold (щедрый task cap не обходит)");
assert(evalBoth.primaryReason === "workspace-cap-reached:ws-1", "primaryReason — первое удержание по приоритету");

const evalTaskFirst = pb.evaluateScopedBudgets({
  config: pb.normalizeProviderBudgetsConfig({
    limits: [
      { scope: "task", key: "my-task", usdCap: 1, windowDays: 30 },
      { scope: "workspace", key: "ws-1", usdCap: 5, windowDays: 30 },
    ],
  }),
  rows: [cloudRow({ taskName: "my-task", workspaceId: "ws-1", costUsd: 9 })],
  identity,
  now,
});
assert(evalTaskFirst.primaryReason === "task-cap-reached:my-task", "task приоритетнее workspace в primaryReason");

const eval80 = pb.evaluateScopedBudgets({
  config: pb.normalizeProviderBudgetsConfig({ limits: [{ scope: "task", key: "my-task", usdCap: 1, windowDays: 30 }] }),
  rows: [cloudRow({ taskName: "my-task", costUsd: 0.85 })],
  identity: { taskName: "my-task" },
  now,
});
assert(eval80.alert80 && !eval80.holdCloud && eval80.primaryReason === "task-at-80pct:my-task", "80% → alert без hold");
assert(Math.abs(eval80.checks[0].percentOfCap - 85) < 0.01, "percentOfCap = 85");

const evalCap0 = pb.evaluateScopedBudgets({
  config: pb.normalizeProviderBudgetsConfig({ limits: [{ scope: "task", key: "my-task", usdCap: 0, windowDays: 30 }] }),
  rows: [],
  identity: { taskName: "my-task" },
  now,
});
assert(evalCap0.holdCloud && evalCap0.checks[0].percentOfCap === null, "cap 0 удерживает всегда, percent=null");

const evalUnknown = pb.evaluateScopedBudgets({
  config: pb.normalizeProviderBudgetsConfig({ limits: [{ scope: "task", key: "my-task", usdCap: 100, windowDays: 30 }] }),
  rows: [
    cloudRow({ taskName: "my-task", costUsd: null }),
    cloudRow({ taskName: "my-task", costUsd: null }),
    cloudRow({ taskName: "my-task", costUsd: 0.01 }),
  ],
  identity: { taskName: "my-task" },
  now,
});
assert(evalUnknown.holdUnknown && evalUnknown.holdCloud, "доля unknown >0.2 → holdUnknown");
assert(evalUnknown.checks[0].unverifiable === true, "unknown строки помечаются unverifiable (spent — нижняя граница)");

const evalNone = pb.evaluateScopedBudgets({
  config: { limits: [] },
  rows: rowsTask,
  identity,
  now,
});
assert(!evalNone.enabled && !evalNone.holdCloud, "без лимитов — no-op (поведение прежнее)");

// --- Пред-оценка -----------------------------------------------------------
const estimateRows = [
  cloudRow({ taskName: "my-task", taskType: "patch", costUsd: 0.01, promptHash: "h1" }),
  cloudRow({ taskName: "my-task", taskType: "patch", costUsd: 0.02, promptHash: "h1" }),
  cloudRow({ taskName: "my-task", taskType: "patch", costUsd: 0.03, promptHash: "h2" }),
  cloudRow({ taskName: "my-task", taskType: "patch", costUsd: 0.04, promptHash: "h3" }),
  cloudRow({ taskName: "my-task", taskType: "patch", costUsd: null, promptHash: "h4" }),
  cloudRow({ taskName: "other", taskType: "triage", costUsd: 9, promptHash: "h9" }),
  cloudRow({ taskName: "my-task", taskType: "patch", costUsd: 7, createdAt: isoAgo(120), promptHash: "old" }),
  { executor: "local", taskName: "my-task", taskType: "patch", costUsd: 5, createdAt: isoAgo(1) },
];
const est = pb.buildPreRunEstimate(estimateRows, { taskName: "my-task" }, now);
assert(est.isEstimate === true && est.status === "estimated" && est.sampleCount === 4, "estimate: статус estimated при выборке ≥3");
assert(
  est.denominator.cloudRowsInWindow === 5 && est.denominator.knownCostRows === 4 && est.denominator.unknownCostRows === 1,
  "estimate: знаменатель честный (cloud/known/unknown в окне и по фильтру)",
);
assert(est.denominator.distinctTasks === 3, "estimate: distinctTasks по promptHash");
assert(
  est.intervalUsd.min === 0.01 && est.intervalUsd.max === 0.04 && est.intervalUsd.median === 0.02,
  "estimate: интервал min/median/max (nearest-rank)",
);
assert(
  JSON.stringify(pb.buildPreRunEstimate(estimateRows, { taskName: "my-task" }, now)) === JSON.stringify(est),
  "estimate: детерминирован при фиксированном now",
);
const estFew = pb.buildPreRunEstimate(estimateRows.slice(0, 2), { taskName: "my-task" }, now);
assert(estFew.status === "insufficient-data" && estFew.intervalUsd !== null, "estimate: <3 образцов → insufficient-data, интервал не факт");
const estNone = pb.buildPreRunEstimate(estimateRows, { taskName: "no-such-task" }, now);
assert(estNone.status === "no-data" && estNone.intervalUsd === null && estNone.confidence === "none", "estimate: нет данных → no-data/null");

// --- Provider health -------------------------------------------------------
const cooldownRows = [
  {
    providerId: "prov-cool",
    consecutiveErrors: 3,
    cooldownUntil: new Date(now.getTime() + 60000).toISOString(),
    lastError: "HTTP 429 sk-secret-12345678 rate limited",
    updatedAt: isoAgo(0),
  },
  {
    providerId: "prov-half",
    consecutiveErrors: 3,
    cooldownUntil: isoAgo(1),
    lastError: "timeout after 30s",
    updatedAt: isoAgo(1),
  },
  { providerId: "prov-deg", consecutiveErrors: 1, cooldownUntil: null, lastError: "HTTP 502", updatedAt: isoAgo(1) },
  { providerId: "prov-ok", consecutiveErrors: 0, cooldownUntil: null, lastError: "", updatedAt: isoAgo(1) },
];
const health = pb.buildProviderHealthView(
  cooldownRows,
  [cloudRow({ modelVersion: "prov-ledger/some-model", costUsd: 0.01 })],
  now,
);
const byProvider = Object.fromEntries(health.map((p) => [p.providerId, p]));
assert(byProvider["prov-cool"]?.status === "cooldown" && byProvider["prov-cool"].cooldownRemainingMs > 0, "health: активный cooldown");
assert(
  byProvider["prov-cool"]?.lastError?.includes("429") && !byProvider["prov-cool"].lastError.includes("sk-secret"),
  "health: lastError сохранён и замаскирован (причина не спрятана)",
);
assert(byProvider["prov-half"]?.status === "half-open", "health: истёкший cooldown при ≥3 ошибках → half-open");
assert(byProvider["prov-deg"]?.status === "degraded", "health: 1 ошибка без cooldown → degraded");
assert(byProvider["prov-ok"]?.status === "healthy", "health: 0 ошибок → healthy");
assert(byProvider["prov-ledger"]?.status === "unknown", "health: провайдер из ledger без cooldown-записи → unknown");

// --- Физика: temp-БД, HTTP, план, CLI --------------------------------------
const { initDb, closeDb } = await import("../../dist/db/index.js");
const { createRun, recordGateOutcome } = await import("../../dist/db/runs-repo.js");
const { upsertHybridProviderCooldown } = await import("../../dist/db/cooldown-ledger.js");
const { startDashboardServer, closeDashboardServer } = await import("../../dist/server.js");
const execution = await import("../../dist/core/execution.js");

const recent = (msAgo) => new Date(Date.now() - msAgo).toISOString();
initDb();
const run = createRun({ taskName: "my-task", workspaceId: "ws-1", status: "running" });
for (let i = 0; i < 4; i++) {
  recordGateOutcome({
    outcomeKey: `prod13-seed-${i}`,
    runId: run.id,
    stepName: "escalation",
    taskType: "patch",
    executor: "cloud",
    routeReason: "escalated-to:cloud",
    verdict: "pass",
    costUsd: 0.01 * (i + 1),
    createdAt: recent(60000 + i),
    modelVersion: "prov-phys/model-x",
    promptHash: `seed-prompt-${i % 2}`,
  });
}
recordGateOutcome({
  outcomeKey: "prod13-seed-unknown",
  runId: run.id,
  stepName: "escalation",
  taskType: "patch",
  executor: "cloud",
  routeReason: "escalated-to:cloud",
  verdict: "pass",
  costUsd: null,
  createdAt: recent(30000),
  modelVersion: "prov-phys/model-x",
});
upsertHybridProviderCooldown({
  providerId: "prov-phys",
  consecutiveErrors: 3,
  cooldownUntil: new Date(Date.now() + 300000).toISOString(),
  lastError: "HTTP 503 upstream unavailable sk-phys-secret-9999",
  updatedAt: recent(1000),
});
pb.setProviderBudgetsConfig({
  limits: [
    { scope: "task", key: "my-task", usdCap: 10, windowDays: 30 },
    { scope: "workspace", key: "ws-1", usdCap: 0.02, windowDays: 30 },
  ],
});

// Отчёт на реальных данных
const report = pb.buildProviderBudgetReport(pb.createProviderBudgetEnvironment(), { taskName: "my-task" });
assert(report.available && report.schemaVersion === 1, "физика: отчёт собран из temp-БД");
assert(report.denominator.runJoinedRows === 5 && report.denominator.cloudRows === 5, "физика: join gate_outcomes→runs выполнен");
assert(report.estimate?.status === "estimated" && report.estimate.denominator.sampleCount === 4, "физика: оценка по реальным строкам");
assert(
  report.providers.some((p) => p.providerId === "prov-phys" && p.status === "cooldown" && !p.lastError?.includes("sk-phys-secret")),
  "физика: provider health из cooldown-ledger, секрет замаскирован",
);
assert(
  report.scopedChecks.some((c) => c.scope === "workspace" && c.hold),
  "физика: workspace-лимит 0.02 при расходе 0.10 → hold",
);

// HTTP
const started = await startDashboardServer(
  { getTasks: async () => [], runTask: async () => ({}), deleteTask: async () => {} },
  { preferred: 4692, fallback: 4693 },
);
assert(started && started.port === 4692, "физический дашборд поднят на temp-БД");
const base = `http://127.0.0.1:${started.port}`;
const header = { "X-Scheduler-Client": "dashboard" };
const apiRes = await fetch(`${base}/api/provider-budgets?task=my-task`, { headers: header });
const apiJson = await apiRes.json();
assert(apiRes.status === 200 && apiJson.schemaVersion === 1, "GET /api/provider-budgets: 200 + схема");
assert(apiJson.estimate?.denominator?.sampleCount === 4, "GET /api/provider-budgets: оценка со знаменателем");
assert(apiJson.providers?.some((p) => p.providerId === "prov-phys"), "GET /api/provider-budgets: providers видны");
assert(!JSON.stringify(apiJson).includes("sk-phys-secret"), "GET /api/provider-budgets: секрет не утекает");
const badRes = await fetch(`${base}/api/provider-budgets?task=${"x".repeat(121)}`, { headers: header });
assert(badRes.status === 400, "GET /api/provider-budgets: длинный параметр → 400");
const forbidden = await fetch(`${base}/api/provider-budgets`, { headers: { Origin: "http://evil.example" } });
assert(forbidden.status === 403, "GET /api/provider-budgets с чужим Origin: 403");
const html = await (await fetch(`${base}/`)).text();
assert(
  html.includes('id="rs-scoped-budgets"') && html.includes('id="rs-provider-health"') && html.includes('id="rs-estimate-btn"'),
  "HTML содержит панели PROD-13",
);
assert(html.includes("esc(c.key)"), "UI экранирует ключ лимита через esc()");
await closeDashboardServer();

// План исполнения: scoped-лимит удерживает прямой cloud-маршрут
const planRun = createRun({ taskName: "prod13-plan-task", workspaceId: "ws-plan", status: "running" });
recordGateOutcome({
  outcomeKey: "prod13-plan-seed",
  runId: planRun.id,
  stepName: "escalation",
  taskType: "jira_update_task",
  executor: "cloud",
  routeReason: "escalated-to:cloud",
  verdict: "pass",
  costUsd: 0.5,
  createdAt: recent(60000),
});
pb.upsertScopedLimit({ scope: "task", key: "prod13-plan-task", usdCap: 0.1, windowDays: 30 });
const planCtx = execution.createAdHocRunContext("cloud probe", {
  taskName: "prod13-plan-task",
  cwd: tempRoot,
  taskType: "jira_update_task",
});
const plan = await execution.buildExecutionPlan(planCtx);
assert(
  plan.steps[0].route.target === "review" &&
    plan.steps[0].route.reason.startsWith("provider-budget:task-cap-reached:prod13-plan-task") &&
    plan.steps[0].trace?.routerV2?.providerBudgets?.holdCloud === true,
  "физика: buildExecutionPlan удерживает cloud scoped-лимитом (fake-usage, без расхода)",
);
closeDb();

// CLI физическим процессом на той же temp-БД
const cliEnv = { ...process.env, OPENCODE_SCHEDULER_DB: dbPath, APPDATA: tempRoot };
const runCli = (args) =>
  spawnSync(process.execPath, [path.join(root, "dist/cli.js"), "provider-budget", ...args], {
    env: cliEnv,
    encoding: "utf8",
    timeout: 60000,
  });

const statusBad = runCli(["status", "--usd"]);
assert(statusBad.status === 2 || statusBad.status === 1, `CLI status без значения флага: exit 2/1 (факт ${statusBad.status})`);

const setRes = runCli(["set", "--scope", "taskClass", "--key", "triage", "--usd", "3", "--window-days", "14", "--json"]);
assert(setRes.status === 0, `CLI set: exit 0 (факт ${setRes.status}, stderr=${setRes.stderr})`);
let setJson = null;
try {
  setJson = JSON.parse(setRes.stdout);
} catch {}
assert(setJson?.config?.limits?.some((l) => l.scope === "taskClass" && l.key === "triage" && l.usdCap === 3), "CLI set: лимит сохранён");

const setBad = runCli(["set", "--scope", "nope", "--key", "x", "--usd", "1"]);
assert(setBad.status === 2, `CLI set с неверным scope: exit 2 (факт ${setBad.status})`);

const statusRes = runCli(["status", "--task", "my-task", "--json"]);
let statusJson = null;
try {
  statusJson = JSON.parse(statusRes.stdout);
} catch {}
assert(statusJson?.schemaVersion === 1 && statusJson?.available === true, "CLI status --json: схема и доступность");
assert(statusRes.status === 1, `CLI status: workspace-hold → exit 1 (факт ${statusRes.status})`);
assert(statusJson?.scopedChecks?.some((c) => c.scope === "workspace" && c.hold), "CLI status: persisted workspace-лимит виден на перечитке");

const estRes = runCli(["estimate", "--task", "my-task", "--json"]);
let estJson = null;
try {
  estJson = JSON.parse(estRes.stdout);
} catch {}
assert(estRes.status === 0 && estJson?.status === "estimated" && estJson?.denominator?.sampleCount === 4, "CLI estimate: exit 0 + знаменатель");
const estNoneRes = runCli(["estimate", "--task", "absent-task-xyz", "--json"]);
assert(estNoneRes.status === 1, `CLI estimate без данных: exit 1 (факт ${estNoneRes.status})`);

const healthRes = runCli(["health", "--json"]);
let healthJson = null;
try {
  healthJson = JSON.parse(healthRes.stdout);
} catch {}
assert(
  healthJson?.providers?.some((p) => p.providerId === "prov-phys" && p.status === "cooldown" && p.lastError?.includes("503")),
  "CLI health: cooldown виден, lastError сохранён",
);
assert(healthRes.status === 1, `CLI health: активный cooldown → exit 1 (факт ${healthRes.status})`);
assert(!`${healthRes.stdout}${healthRes.stderr}`.includes("sk-phys-secret"), "CLI health: секрет замаскирован");

const clearRes = runCli(["clear", "--scope", "taskClass", "--key", "triage", "--json"]);
let clearJson = null;
try {
  clearJson = JSON.parse(clearRes.stdout);
} catch {}
assert(clearRes.status === 0 && !clearJson?.config?.limits?.some((l) => l.key === "triage"), "CLI clear одного лимита");
const clearAllRes = runCli(["clear", "--json"]);
let clearAllJson = null;
try {
  clearAllJson = JSON.parse(clearAllRes.stdout);
} catch {}
assert(clearAllRes.status === 0 && clearAllJson?.config?.limits?.length === 0, "CLI clear всех лимитов");
const unknownRes = runCli(["bogus"]);
assert(unknownRes.status === 2, `CLI неизвестная подкоманда: exit 2 (факт ${unknownRes.status})`);

console.log("provider-budgets: физическая проверка завершена (temp=" + tempRoot + ")");
