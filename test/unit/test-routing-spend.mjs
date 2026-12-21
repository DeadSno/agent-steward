// PROD-4: read-only отчёты «Routing & Spend» для дашборда.
//
// Проверяем:
//  1. Чистую логику на инъективных зависимостях: конфиг, capability map,
//     последние решения, калибровка, лимиты и unknown-cost строки;
//  2. Физический прогон на чистой temp-БД и реальном HTTP-сервере дашборда:
//     /api/routing и /api/spend, CSRF-защита, отсутствие секретов в ответе.
//
// Запуск: node test/unit/test-routing-spend.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-routing-spend-"));

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exitCode = 1;
  } else {
    console.log("OK: " + msg);
  }
};

// Изолируем БД ДО динамических импортов: DEFAULT_DB_FILE замораживается при
// загрузке модуля, поэтому env обязателен до import().
process.env.OPENCODE_SCHEDULER_DB = path.join(tempRoot, "scheduler.db");
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const { buildRoutingReport, buildSpendReport, createRoutingSpendEnvironment, safeText, ROUTING_SPEND_SCHEMA_VERSION } =
  await import("../../dist/core/routing-spend.js");

const now = new Date("2026-12-21T12:00:00.000Z");
const iso = (offsetMs) => new Date(now.getTime() - offsetMs).toISOString();

// --- Фейковые зависимости: пустая/сломанная БД и сегодняшние данные --------
function fakeDeps({ configThrows = false, gatesThrows = false, rows = [], capabilities = [] } = {}) {
  return {
    now: () => now,
    getRoutingConfig: () => {
      if (configThrows) throw new Error("config db broken");
      return {
        exploreBudget: {
          enabled: true,
          maxRuns: 100,
          windowRuns: 1000,
          maxTokens: 100000,
          epsilon: 0.1,
          nearLimitRuns: 10,
          policy: "epsilon-greedy",
          maxCostUsd: null,
        },
        deadlineAware: false,
        uncertaintyAbstain: true,
        betaCiWidthMax: 0.5,
        providerCacheMark: "sk-should-never-appear-1234",
        vramProbe: true,
      };
    },
    getCloudSpendCapConfig: () => ({
      weeklyUsdCap: 0.003,
      monthlyUsdCap: 0.1,
      unknownShareMax: 0.2,
    }),
    listAllGateOutcomes: () => {
      if (gatesThrows) throw new Error("ledger broken");
      return rows;
    },
    listCapabilities: () => capabilities,
    buildCalibration: () => ({
      generatedAt: iso(0),
      sampleCount: rows.length,
      applicableSamples: rows.length,
      recommendation: {
        recommendedThreshold: 0.7,
        recommendedExploreShare: 0.1,
        confidence: "low",
        caveats: ["мало образцов"],
        applied: false,
        requiresPolicy: true,
      },
      weekly: [{ week: "2026-W52", samples: rows.length }],
    }),
  };
}

const capability = {
  taskType: "<img src=x onerror=alert(1)>",
  model: "local/qwen",
  runsTotal: 12,
  successRate: 0.95,
  effectiveSuccessRate: 0.93,
  avgCostUsd: 0,
  adapterRef: null,
  last10Runs: [],
  decayedSuccessRate: 0.9,
  firstPassCount: 10,
  firstPassRate: 0.83,
  avgTimeMs: 100,
  createdAt: iso(1000),
  updatedAt: iso(0),
};
const knownRow = {
  outcomeKey: "known-1",
  runId: "run-1",
  stepName: "escalation",
  taskType: "patch",
  executor: "cloud",
  routeReason: "escalated-to:cloud after gate fail",
  verdict: "pass",
  tokens: 800,
  costUsd: 0.003,
  createdAt: iso(1000),
  modelVersion: "cloud/model",
};
const unknownRow = {
  outcomeKey: "unknown-1",
  runId: "run-2",
  stepName: "escalation",
  taskType: "patch",
  executor: "cloud",
  routeReason: "escalated-to:cloud sk-abcdefgh1234 <script>alert(1)</script>",
  verdict: "pass",
  tokens: null,
  costUsd: null,
  createdAt: iso(500),
  modelVersion: null,
};

// --- Чистые проверки -------------------------------------------------------
assert(ROUTING_SPEND_SCHEMA_VERSION === 1, "schemaVersion зафиксирован");
assert(safeText("sk-abcdefgh1234 token=secret-1234") === "[redacted] token=[redacted]", "safeText маскирует секреты");
assert(safeText("a".repeat(300)).endsWith("…"), "safeText урезает длинные строки");

const emptyRouting = buildRoutingReport(fakeDeps());
assert(emptyRouting.schemaVersion === 1 && emptyRouting.available, "routing: пустая БД не падает");
assert(emptyRouting.empty.capabilities && emptyRouting.empty.decisions, "routing: честные пустые состояния");
assert(emptyRouting.weeklyCalibration === null, "routing: калибровки нет без строк");
assert(!JSON.stringify(emptyRouting).includes("sk-should-never-appear"), "routing: providerCacheMark не раскрыт");

const routing = buildRoutingReport(fakeDeps({ rows: [knownRow, unknownRow], capabilities: [capability] }));
assert(routing.settings.providerCacheMarkConfigured === true, "routing: факт метки есть");
assert(!JSON.stringify(routing).includes("sk-should-never-appear"), "routing: значение метки не утекает");
assert(
  routing.capabilityMap.length === 1 && routing.capabilityMap[0].target === "local",
  "routing: capability target из success rate",
);
assert(routing.recentDecisions.length === 2, "routing: последние решения отсортированы и ограничены");
assert(!JSON.stringify(routing).includes("sk-abcdefgh1234"), "routing: секрет в routeReason замаскирован");
assert(
  routing.weeklyCalibration &&
    routing.weeklyCalibration.applied === false &&
    routing.weeklyCalibration.requiresPolicy === true,
  "routing: калибровка только предлагает, не применяет",
);

const brokenRouting = buildRoutingReport(fakeDeps({ configThrows: true, gatesThrows: true }));
assert(
  brokenRouting.available === false && brokenRouting.error,
  "routing: сломанные источники дают причину, не падение",
);

const spend = buildSpendReport(fakeDeps({ rows: [knownRow, unknownRow] }));
assert(spend.schemaVersion === 1 && spend.available, "spend: отчёт собран");
assert(
  spend.summary.spentWeekUsd === 0.003 && spend.summary.unknownWeek === 1,
  "spend: известная цена и unknown считаются раздельно (PROD-20)",
);
assert(spend.evaluation.alert100 && spend.evaluation.holdCloud, "spend: достижение cap → alert100 и hold");
assert(spend.evaluation.holdUnknown && spend.evaluation.alertUnknown, "spend: доля unknown выше порога → удержание");
assert(
  spend.unknownCostRows.length === 1 && spend.unknownCostRows[0].costUsd === null,
  "spend: unknown-cost строка отдаётся как null, не 0",
);
assert(!JSON.stringify(spend).includes("sk-abcdefgh1234"), "spend: секрет в причине замаскирован");

const emptySpend = buildSpendReport(fakeDeps());
assert(emptySpend.empty === true && emptySpend.unknownCostRows.length === 0, "spend: честное пустое состояние");

// --- Физическая проверка: реальная БД + реальный HTTP-сервер ---------------
const { initDb, closeDb } = await import("../../dist/db/index.js");
const { setSetting } = await import("../../dist/db/settings-repo.js");
const { recordGateOutcome } = await import("../../dist/db/runs-repo.js");
const { recordCapabilityOutcome } = await import("../../dist/db/capability-repo.js");
const { startDashboardServer, closeDashboardServer } = await import("../../dist/server.js");
const { ROUTING_CONFIG_SETTING_KEY } = await import("../../dist/core/routing-config.js");
const { CLOUD_SPEND_CAP_SETTING_KEY } = await import("../../dist/core/cloud-spend-cap.js");

initDb();
setSetting(ROUTING_CONFIG_SETTING_KEY, {
  exploreBudget: { enabled: true, epsilon: 0.1, policy: "epsilon-greedy" },
  providerCacheMark: "sk-physical-secret-9876",
});
setSetting(CLOUD_SPEND_CAP_SETTING_KEY, {
  weeklyUsdCap: 0.003,
  monthlyUsdCap: 0.1,
  unknownShareMax: 0.2,
});
recordCapabilityOutcome({ taskType: "patch", model: "local/qwen", passed: true, costUsd: 0, timeMs: 50 });
recordGateOutcome({ ...knownRow, createdAt: iso(1000) });
recordGateOutcome({ ...unknownRow, createdAt: iso(500) });

const serverDeps = {
  getTasks: async () => [],
  runTask: async () => ({}),
  deleteTask: async () => {},
};
const started = await startDashboardServer(serverDeps, { preferred: 4592, fallback: 4593 });
assert(started && started.port === 4592, "физический дашборд поднят на temp-БД");
const base = `http://127.0.0.1:${started.port}`;
const header = { "X-Scheduler-Client": "dashboard" };

const routingRes = await fetch(`${base}/api/routing`, { headers: header });
const routingJson = await routingRes.json();
assert(routingRes.status === 200 && routingJson.schemaVersion === 1, "GET /api/routing: 200 + стабильная схема");
assert(routingJson.recentDecisions.length === 2, "GET /api/routing: решения прочитаны из реальной БД");
assert(!JSON.stringify(routingJson).includes("sk-physical-secret-9876"), "GET /api/routing: секрет конфига не утекает");
assert(routingJson.weeklyCalibration !== null, "GET /api/routing: калибровка построена на реальных строках");

const spendRes = await fetch(`${base}/api/spend`, { headers: header });
const spendJson = await spendRes.json();
assert(spendRes.status === 200 && spendJson.schemaVersion === 1, "GET /api/spend: 200 + стабильная схема");
assert(
  spendJson.summary.unknownWeek === 1 && spendJson.unknownCostRows[0].costUsd === null,
  "GET /api/spend: unknown-cost не показан как 0",
);
assert(
  spendJson.evaluation.alert100 && !JSON.stringify(spendJson).includes("sk-abcdefgh1234"),
  "GET /api/spend: алерт и маскировка секрета",
);

const forbidden = await fetch(`${base}/api/routing`, {
  headers: { Origin: "http://evil.example" },
});
assert(forbidden.status === 403, "GET /api/routing с чужим Origin: 403 (CSRF/DNS-rebinding)");

const htmlRes = await fetch(`${base}/`);
const html = await htmlRes.text();
assert(
  html.includes('id="rs-kpis"') && html.includes("renderRouting(await readJson"),
  "HTML дашборда содержит панель Routing & Spend и загрузчик",
);
assert(html.includes("esc(d.routeReason ||"), "UI экранирует routeReason через esc()");

await closeDashboardServer();
closeDb();
console.log("routing-spend: физическая проверка завершена (temp=" + tempRoot + ")");
