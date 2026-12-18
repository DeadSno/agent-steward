/**
 * ST-121.4: еженедельный отчёт о компаундинге локальной модели.
 * Запуск: node test/unit/test-weekly-compounding.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const mod = await import("../../dist/core/weekly-compounding.js");
const hp = await import("../../dist/core/hybrid-policy.js");
const capabilityMath = await import("../../dist/core/router/capability-math.js");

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

check("HYB-4.1: canary gate расширяется при стабильном first_pass выше пола", () => {
  const gate = mod.evaluateWeeklyCanaryGate([
    { week: "2026-W01", firstPassRate: 0.8, firstPassSignals: 4 },
    { week: "2026-W02", firstPassRate: 0.9, firstPassSignals: 3 },
  ]);
  assert.equal(gate.action, "expand");
  assert.equal(gate.baselineShare, 0.05);
  assert.equal(gate.recommendedShare, 0.1);
  assert.equal(gate.weeksWithData, 2);
  assert.equal(gate.firstPassSignals, 7);
  assert.equal(gate.trend, "up");
  assert.ok(gate.reasons.length > 0);
});

check("HYB-4.1: canary gate держит 5% без данных и при падении тренда", () => {
  const empty = mod.evaluateWeeklyCanaryGate([]);
  assert.equal(empty.action, "hold");
  assert.equal(empty.recommendedShare, 0.05);
  assert.equal(empty.latestFirstPassRate, null);
  assert.equal(empty.trend, "insufficient-data");

  const declining = mod.evaluateWeeklyCanaryGate([
    { week: "2026-W01", firstPassRate: 0.9, firstPassSignals: 5 },
    { week: "2026-W02", firstPassRate: 0.6, firstPassSignals: 5 },
  ]);
  assert.equal(declining.action, "hold");
  assert.equal(declining.trend, "down");

  const tooFew = mod.evaluateWeeklyCanaryGate([
    { week: "2026-W01", firstPassRate: 0.9, firstPassSignals: 2 },
    { week: "2026-W02", firstPassRate: 0.9, firstPassSignals: 2 },
  ]);
  assert.equal(tooFew.action, "hold");
  assert.equal(tooFew.firstPassSignals, 4);
});

check("HYB-4.1: canary gate откатывается при first_pass ниже пола", () => {
  const gate = mod.evaluateWeeklyCanaryGate([
    { week: "2026-W01", firstPassRate: 0.5, firstPassSignals: 4 },
    { week: "2026-W02", firstPassRate: 0.1, firstPassSignals: 4 },
  ]);
  assert.equal(gate.action, "rollback");
  assert.equal(gate.recommendedShare, 0);
  assert.equal(gate.latestWeek, "2026-W02");
  assert.ok(gate.reasons.some((reason) => reason.includes("ниже пола")));
});

check("HYB-4.1: flake/infra не попадают в сигналы weekly canary gate", () => {
  const report = mod.buildWeeklyCompounding({
    history: [],
    gateOutcomes: [
      gateRow({ outcomeKey: "flake", verdict: "flake", firstPass: 1 }),
      gateRow({ outcomeKey: "infra", verdict: "infra_fail", firstPass: 1 }),
    ],
    weeks: 3,
  });
  assert.equal(report.canaryGate.action, "hold");
  assert.equal(report.canaryGate.weeksWithData, 0);
  assert.equal(report.canaryGate.firstPassSignals, 0);
  const text = mod.formatWeeklyCompounding(report);
  assert.match(text, /Canary gate \(HYB-4\.1\): hold/);
  assert.match(text, /Canary причины:/);
});

check("HYB-4.1: canary gate присутствует в отчёте и расширяется по недельным данным", () => {
  const report = mod.buildWeeklyCompounding({
    history: [],
    gateOutcomes: [
      gateRow({ outcomeKey: "w1-1", createdAt: OLD, firstPass: 1 }),
      gateRow({ outcomeKey: "w1-2", createdAt: OLD, firstPass: 1 }),
      gateRow({ outcomeKey: "w1-3", createdAt: OLD, firstPass: 1 }),
      gateRow({ outcomeKey: "w2-1", createdAt: MIDDLE, firstPass: 1 }),
      gateRow({ outcomeKey: "w2-2", createdAt: MIDDLE, firstPass: 1 }),
      gateRow({ outcomeKey: "w2-3", createdAt: MIDDLE, firstPass: 1 }),
      gateRow({ outcomeKey: "w3-1", createdAt: RECENT, firstPass: 1 }),
      gateRow({ outcomeKey: "w3-2", createdAt: RECENT, firstPass: 1 }),
      gateRow({ outcomeKey: "w3-3", createdAt: RECENT, firstPass: 1 }),
    ],
    weeks: 3,
  });
  assert.equal(report.canaryGate.action, "expand");
  assert.equal(report.canaryGate.firstPassSignals, 9);
  assert.equal(report.canaryGate.disputedOnly, false);
  assert.match(JSON.stringify(report), /"canaryGate"/);
});

check("HYB-4.1: canary gate считает сигналы только по явным спорным классам", () => {
  const outcomes = [
    gateRow({ outcomeKey: "p1", createdAt: OLD, taskType: "patch", firstPass: 1 }),
    gateRow({ outcomeKey: "p2", createdAt: OLD, taskType: "patch", firstPass: 1 }),
    gateRow({ outcomeKey: "p3", createdAt: OLD, taskType: "patch", firstPass: 1 }),
    gateRow({ outcomeKey: "d1", createdAt: MIDDLE, taskType: "docs", firstPass: 1 }),
    gateRow({ outcomeKey: "d2", createdAt: MIDDLE, taskType: "docs", firstPass: 1 }),
    gateRow({ outcomeKey: "d3", createdAt: MIDDLE, taskType: "docs", firstPass: 1 }),
    gateRow({ outcomeKey: "p4", createdAt: RECENT, taskType: "patch", firstPass: 1 }),
    gateRow({ outcomeKey: "p5", createdAt: RECENT, taskType: "patch", firstPass: 1 }),
    gateRow({ outcomeKey: "p6", createdAt: RECENT, taskType: "patch", firstPass: 1 }),
  ];
  const report = mod.buildWeeklyCompounding({
    history: [],
    gateOutcomes: outcomes,
    weeks: 3,
    disputedClasses: [" Patch "],
  });
  assert.equal(report.canaryGate.disputedOnly, true);
  assert.deepEqual(report.canaryGate.disputedClasses, ["patch"]);
  assert.equal(report.points[0].disputedFirstPassSignals, 3);
  assert.equal(report.points[1].disputedFirstPassSignals, 0);
  assert.equal(report.points[1].disputedFirstPassRate, null);
  assert.equal(report.points[2].disputedFirstPassSignals, 3);
  // Общие сигналы остаются 9, а гейт видит только 6 спорных (недели 1 и 3).
  assert.equal(report.totals.firstPassSignals, 9);
  assert.equal(report.canaryGate.firstPassSignals, 6);
  assert.equal(report.canaryGate.weeksWithData, 2);
  assert.equal(report.canaryGate.action, "expand");
  assert.ok(report.canaryGate.reasons.some((reason) => reason.includes("спорные классы: patch")));
  assert.match(mod.formatWeeklyCompounding(report), /спорные классы: patch/);

  const none = mod.buildWeeklyCompounding({
    history: [],
    gateOutcomes: outcomes,
    weeks: 3,
    disputedClasses: [],
  });
  assert.equal(none.canaryGate.disputedOnly, true);
  assert.deepEqual(none.canaryGate.disputedClasses, []);
  assert.equal(none.canaryGate.action, "hold");
  assert.equal(none.canaryGate.firstPassSignals, 0);
  assert.equal(none.canaryGate.weeksWithData, 0);
  assert.ok(none.canaryGate.reasons.some((reason) => reason.includes("список спорных классов пуст")));
  assert.match(mod.formatWeeklyCompounding(none), /спорные классы: список пуст/);
});

check("HYB-4.1: canary-гейт автоматически применяется к переданной hybrid-политике", () => {
  const outcomes = [
    gateRow({ outcomeKey: "e1", createdAt: OLD, firstPass: 1 }),
    gateRow({ outcomeKey: "e2", createdAt: OLD, firstPass: 1 }),
    gateRow({ outcomeKey: "e3", createdAt: OLD, firstPass: 1 }),
    gateRow({ outcomeKey: "e4", createdAt: MIDDLE, firstPass: 1 }),
    gateRow({ outcomeKey: "e5", createdAt: MIDDLE, firstPass: 1 }),
    gateRow({ outcomeKey: "e6", createdAt: MIDDLE, firstPass: 1 }),
    gateRow({ outcomeKey: "e7", createdAt: RECENT, firstPass: 1 }),
    gateRow({ outcomeKey: "e8", createdAt: RECENT, firstPass: 1 }),
    gateRow({ outcomeKey: "e9", createdAt: RECENT, firstPass: 1 }),
  ];
  const expanded = mod.buildWeeklyCompounding({
    history: [],
    gateOutcomes: outcomes,
    weeks: 3,
    policy: hp.DEFAULT_HYBRID_POLICY,
  });
  assert.equal(expanded.canaryGate.action, "expand");
  assert.equal(expanded.canaryPolicy.exploreShare, 0.1);
  assert.equal(expanded.canaryPolicy.retentionTarget, hp.DEFAULT_HYBRID_POLICY.retentionTarget);
  assert.equal(hp.DEFAULT_HYBRID_POLICY.exploreShare, 0.05);
  assert.match(mod.formatWeeklyCompounding(expanded), /Canary policy \(HYB-4\.1\): exploreShare 10%/);

  const held = mod.buildWeeklyCompounding({
    history: [],
    gateOutcomes: [],
    weeks: 3,
    policy: hp.DEFAULT_HYBRID_POLICY,
  });
  assert.equal(held.canaryGate.action, "hold");
  assert.equal(held.canaryPolicy.exploreShare, 0.05);

  const rolledBack = mod.buildWeeklyCompounding({
    history: [],
    gateOutcomes: [
      gateRow({ outcomeKey: "r1", createdAt: OLD, firstPass: 1 }),
      gateRow({ outcomeKey: "r2", createdAt: OLD, firstPass: 1 }),
      gateRow({ outcomeKey: "r3", createdAt: OLD, firstPass: 1 }),
      gateRow({ outcomeKey: "r4", createdAt: RECENT, firstPass: 0 }),
      gateRow({ outcomeKey: "r5", createdAt: RECENT, firstPass: 0 }),
    ],
    weeks: 3,
    policy: hp.DEFAULT_HYBRID_POLICY,
  });
  assert.equal(rolledBack.canaryGate.action, "rollback");
  assert.equal(rolledBack.canaryPolicy.exploreShare, 0);
  assert.match(mod.formatWeeklyCompounding(rolledBack), /Canary policy \(HYB-4\.1\): exploreShare 0%/);
});

check("HYB-4.1: isDisputedCapabilityClass — ровно полоса review capability map", () => {
  assert.equal(capabilityMath.isDisputedCapabilityClass(null), false);
  assert.equal(capabilityMath.isDisputedCapabilityClass({ effectiveSuccessRate: 0.5, runsTotal: 2 }), false);
  assert.equal(capabilityMath.isDisputedCapabilityClass({ effectiveSuccessRate: 0.85, runsTotal: 3 }), false);
  assert.equal(capabilityMath.isDisputedCapabilityClass({ effectiveSuccessRate: 0.3, runsTotal: 3 }), false);
  assert.equal(capabilityMath.isDisputedCapabilityClass({ effectiveSuccessRate: 0.31, runsTotal: 3 }), true);
  assert.equal(capabilityMath.isDisputedCapabilityClass({ effectiveSuccessRate: 0.84, runsTotal: 3 }), true);
  assert.equal(
    capabilityMath.isDisputedCapabilityClass(
      { effectiveSuccessRate: 0.5, runsTotal: 3 },
      { localSuccess: 0.7, cloudFailure: 0.2, minRuns: 3 },
    ),
    true,
  );
  assert.equal(
    capabilityMath.isDisputedCapabilityClass(
      { effectiveSuccessRate: 0.75, runsTotal: 3 },
      { localSuccess: 0.7, cloudFailure: 0.2, minRuns: 3 },
    ),
    false,
  );
});

check("HYB-4.2: disputed-сегменты по executor×harness, холодные классы вне canary", () => {
  const harnessSnap = (harnessId) => JSON.stringify({ harnessId, taskType: "patch" });
  const outcomes = [
    gateRow({ outcomeKey: "s1", createdAt: RECENT, taskType: "patch", executor: "local", firstPass: 1, featuresSnapshot: harnessSnap("opencode") }),
    gateRow({ outcomeKey: "s2", createdAt: RECENT, taskType: "patch", executor: "local", firstPass: 1, featuresSnapshot: harnessSnap("opencode") }),
    gateRow({
      outcomeKey: "s3", createdAt: RECENT, taskType: "patch", executor: "cloud", verdict: "fail", firstPass: 0,
      featuresSnapshot: harnessSnap("claude-code"),
    }),
    gateRow({ outcomeKey: "s4", createdAt: RECENT, taskType: "docs", executor: "local", firstPass: 1 }),
    gateRow({ outcomeKey: "s5", createdAt: RECENT, taskType: "patch", executor: "registered-recorder", firstPass: 1, featuresSnapshot: "{битый json" }),
  ];
  const report = mod.buildWeeklyCompounding({
    history: [],
    gateOutcomes: outcomes,
    weeks: 3,
    disputedClasses: ["patch", "docs"],
    coldClasses: ["docs"],
  });
  assert.deepEqual(report.canaryGate.disputedClasses, ["patch"]);
  assert.deepEqual(report.canaryGate.coldClasses, ["docs"]);
  assert.ok(report.canaryGate.reasons.some((r) => r.includes("холодные классы")));
  const keys = report.disputedSegments.map((s) => `${s.taskType}/${s.executor}/${s.harness ?? "—"}`);
  assert.deepEqual(keys, ["patch/cloud/claude-code", "patch/local/opencode", "patch/registered-recorder/—"]);
  const local = report.disputedSegments.find((s) => s.harness === "opencode");
  assert.equal(local.signals, 2);
  assert.equal(local.firstPassRate, 1);
  assert.equal(mod.gateOutcomeHarness({ featuresSnapshot: "{битый" }), null);
  assert.equal(mod.gateOutcomeHarness({ featuresSnapshot: harnessSnap(" codex ") }), "codex");
  assert.match(mod.formatWeeklyCompounding(report), /Disputed сегменты/);
  assert.match(mod.formatWeeklyCompounding(report), /patch\/local\/opencode: 2\/2/);
});

check("HYB-4.2: Wilson LB95 и окно гейта отсекают слабые/старые данные", () => {
  assert.equal(mod.wilsonLowerBound(5, 0), null);
  assert.equal(mod.wilsonLowerBound(0, 10), 0);
  assert.ok(mod.wilsonLowerBound(9, 9) > 0.5);
  assert.ok(mod.wilsonLowerBound(6, 10) < mod.wilsonLowerBound(9, 10));

  // Старая неделя вне окна не даёт сигналов: окно 2 нед. — hold, все 3 нед. — expand.
  const points = [
    { week: "2026-W01", firstPassRate: 0.9, firstPassSignals: 5 },
    { week: "2026-W02", firstPassRate: 0.9, firstPassSignals: 2 },
    { week: "2026-W03", firstPassRate: 0.9, firstPassSignals: 2 },
  ];
  const windowed = mod.evaluateWeeklyCanaryGate(points, { windowWeeks: 2 });
  assert.equal(windowed.action, "hold");
  assert.equal(windowed.windowSignals, 4);
  assert.equal(windowed.firstPassSignals, 4);
  const full = mod.evaluateWeeklyCanaryGate(points);
  assert.equal(full.action, "expand");
  assert.equal(full.windowWeeks, 4);
  assert.equal(full.windowSignals, 9);
  assert.ok(full.lowerBound95 > full.floor);

  // 30% при 6 сигналах: выше пола точка, но Wilson LB95 ниже пола — hold, не expand.
  const weak = mod.evaluateWeeklyCanaryGate([
    { week: "2026-W01", firstPassRate: 0.3, firstPassSignals: 3 },
    { week: "2026-W02", firstPassRate: 0.3, firstPassSignals: 3 },
  ]);
  assert.equal(weak.action, "hold");
  assert.ok(weak.lowerBound95 !== null && weak.lowerBound95 <= weak.floor);
  assert.ok(weak.reasons.some((r) => r.includes("статистически незначимо")));
});

console.log(`\n${passed} checks passed`);
