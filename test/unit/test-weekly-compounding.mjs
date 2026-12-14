/**
 * ST-121.4: еженедельный отчёт о компаундинге локальной модели.
 * Запуск: node test/unit/test-weekly-compounding.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const mod = await import("../../dist/core/weekly-compounding.js");

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`OK   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY).toISOString();
// Якорь дат — середина текущей ISO-недели (UTC), а не «N дней назад»:
// в понедельник «вчера» ещё прошлая неделя, и фикстура уезжала из points[2].
const now = new Date();
const daysSinceMonday = (now.getUTCDay() + 6) % 7;
const weekStartMs =
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) -
  daysSinceMonday * DAY;
const RECENT = new Date(weekStartMs + 12 * 60 * 60 * 1000).toISOString();
const MIDDLE = new Date(weekStartMs - 7 * DAY + 12 * 60 * 60 * 1000).toISOString();
const OLD = new Date(weekStartMs - 14 * DAY + 12 * 60 * 60 * 1000).toISOString();

function historyRow(overrides = {}) {
  return {
    id: 1,
    taskName: "patch-1",
    status: "success",
    startedAt: RECENT,
    finishedAt: RECENT,
    durationMs: 2000,
    tokens: 100,
    costUsd: null,
    model: "ollama/qwen3:4b",
    escalated: false,
    ...overrides,
  };
}

function gateRow(overrides = {}) {
  return {
    outcomeKey: "g1",
    runId: "run-1",
    stepName: "patch-1",
    taskType: "patch",
    executor: "local",
    routeReason: null,
    verdict: "pass",
    gateHash: "gate-hash",
    promptHash: "prompt-hash",
    modelVersion: "ollama/qwen3:4b",
    firstPass: 1,
    attemptsToPass: 1,
    createdAt: RECENT,
    ...overrides,
  };
}

check("buildWeeklyCompounding создаёт три ISO-недели с нулевыми точками", () => {
  const report = mod.buildWeeklyCompounding({ history: [], gateOutcomes: [], weeks: 3 });
  assert.equal(report.points.length, 3);
  assert.equal(report.deltas.length, 2);
  assert.equal(report.format, mod.WEEKLY_COMPOUNDING_FORMAT);
  assert.equal(report.timezone, "UTC");
  assert.deepEqual(report.points.map((point) => point.runs), [0, 0, 0]);
  assert.ok(report.points[0].week < report.points[1].week);
  assert.ok(report.points[1].week < report.points[2].week);
  assert.equal(report.totals.localRuns, 0);
});

check("local success rate, spend и токены/с считаются по локальным прогонам", () => {
  const report = mod.buildWeeklyCompounding({
    history: [
      historyRow(),
      historyRow({ id: 2, status: "fail", tokens: 50, durationMs: 1000 }),
      historyRow({ id: 3, model: "gpt-4o", tokens: 500, costUsd: 0.05 }),
    ],
    gateOutcomes: [],
    weeks: 3,
  });
  const point = report.points[2];
  assert.equal(point.runs, 3);
  assert.equal(point.localRuns, 2);
  assert.equal(point.cloudRuns, 1);
  assert.equal(point.localSuccessRate, 0.5);
  assert.equal(point.tokensPerSecond, 50);
  assert.ok(point.savedUsd > 0);
  assert.ok(point.spentUsd > 0);
});

check("эскалации исключаются из контрфактической экономии", () => {
  const escalated = historyRow({ id: 9, tokens: 1000, costUsd: null });
  const plain = historyRow({ id: 10, tokens: 100, costUsd: null });
  const without = mod.buildWeeklyCompounding({ history: [plain], gateOutcomes: [], weeks: 3 });
  const withEscalation = mod.buildWeeklyCompounding({
    history: [plain, escalated],
    gateOutcomes: [gateRow({ outcomeKey: "e1", runId: "9", executor: "cloud", routeReason: "escalated" })],
    weeks: 3,
  });
  assert.equal(withEscalation.points[2].escalations, 1);
  assert.equal(withEscalation.points[2].escalationRate, 1);
  assert.equal(withEscalation.points[2].savedUsd, without.points[2].savedUsd);
});

check("first_pass_rate: только объективные гейты с явным firstPass (QVER-33-3)", () => {
  const report = mod.buildWeeklyCompounding({
    history: [],
    gateOutcomes: [
      gateRow({ outcomeKey: "a", firstPass: 1 }),
      gateRow({ outcomeKey: "b", firstPass: 0, verdict: "fail" }),
      gateRow({ outcomeKey: "c", firstPass: 1, gateHash: null }),
      gateRow({ outcomeKey: "d", firstPass: null }),
    ],
    weeks: 3,
  });
  const point = report.points[2];
  assert.equal(point.objectiveGates, 3);
  assert.equal(point.firstPassSignals, 2);
  assert.equal(point.firstPassRate, 0.5);
  assert.equal(report.totals.firstPassSignals, 2);
});

check("без объективных признаков first_pass_rate = null, а не 0", () => {
  const report = mod.buildWeeklyCompounding({
    history: [],
    gateOutcomes: [gateRow({ firstPass: null }), gateRow({ outcomeKey: "x", gateHash: null })],
    weeks: 3,
  });
  assert.equal(report.points[2].firstPassRate, null);
  assert.equal(report.points[2].firstPassSignals, 0);
  assert.match(report.warnings.join("\n"), /QVER-33-3/);
});

check("недельные дельты и направление тренда", () => {
  const report = mod.buildWeeklyCompounding({
    history: [],
    gateOutcomes: [
      gateRow({ outcomeKey: "old", createdAt: OLD, firstPass: 0 }),
      gateRow({ outcomeKey: "mid", createdAt: MIDDLE, firstPass: 1 }),
      gateRow({ outcomeKey: "new", createdAt: RECENT, firstPass: 1 }),
    ],
    weeks: 3,
  });
  assert.deepEqual(report.points.map((point) => point.firstPassRate), [0, 1, 1]);
  assert.equal(report.deltas[0].firstPassRateDelta, 1);
  assert.equal(report.deltas[1].firstPassRateDelta, 0);
  assert.equal(report.trend.firstPassRate, "up");
  assert.equal(report.trend.localSuccessRate, "insufficient-data");
});

check("старые строки вне окна не попадают в отчёт", () => {
  const report = mod.buildWeeklyCompounding({
    history: [historyRow({ startedAt: daysAgo(60), tokens: 9999 })],
    gateOutcomes: [gateRow({ createdAt: daysAgo(60) })],
    weeks: 3,
  });
  assert.equal(report.totals.runs, 0);
  assert.equal(report.totals.objectiveGates, 0);
  assert.ok(report.warnings.some((warning) => warning.includes("нет локальных прогонов")));
});

check("formatWeeklyCompounding содержит недели, итоги, методику и предупреждения", () => {
  const report = mod.buildWeeklyCompounding({ history: [historyRow()], gateOutcomes: [], weeks: 3 });
  const text = mod.formatWeeklyCompounding(report);
  assert.match(text, /ST-121\.4/);
  assert.match(text, /\| Неделя \|/);
  assert.match(text, new RegExp(report.points[2].week));
  assert.match(text, /Локальных 1\/1|локальных 1\/1/i);
  assert.match(text, /Методика: http/);
  assert.match(text, /first_pass_rate/);
});

check("WAVE-2f п.4a: verificationCost и cache-hits в точке и итогах weekly", () => {
  const report = mod.buildWeeklyCompounding({
    history: [],
    gateOutcomes: [
      gateRow({ outcomeKey: "v1" }),
      gateRow({ outcomeKey: "v2" }),
      gateRow({ outcomeKey: "v3", gateHash: "gate-hash-2" }),
    ],
    weeks: 3,
  });
  const point = report.points[2];
  // v1/v2 — одинаковые gate+prompt+taskType+executor: 1 hit, 2 unique, цена 2 × $0.002.
  assert.equal(point.objectiveGates, 3);
  assert.equal(point.verificationCacheHits, 1);
  assert.equal(point.verificationCacheMisses, 2);
  assert.equal(point.verificationCacheUnique, 2);
  assert.equal(point.verificationCostUsd, 0.004);
  assert.equal(report.totals.verificationCostUsd, 0.004);
  assert.equal(report.totals.verificationCacheHits, 1);
  assert.match(JSON.stringify(report), /verificationCostUsd/);
  assert.match(mod.formatWeeklyCompounding(report), /verification \$0\.0040/);
});

console.log(`\n${passed} checks passed`);
