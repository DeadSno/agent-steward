/**
 * ST-129.19: экономика локальных моделей для дашборда.
 * Запуск: node test/unit/test-local-models-economics.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const mod = await import("../../dist/core/local-models-economics.js");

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

const day = 24 * 60 * 60 * 1000;
const now = new Date();
const daysAgo = (n) => new Date(now.getTime() - n * day).toISOString();

function record(overrides) {
  return {
    taskName: "task",
    status: "success",
    startedAt: daysAgo(1),
    ...overrides,
  };
}

check("разделяет local/cloud и считает экономию против облака", () => {
  const report = mod.buildLocalModelsEconomics({
    history: [
      record({ model: "qwen3:4b", tokens: 1000, durationMs: 2000 }),
      record({ model: "gpt-4o", tokens: 1000, costUsd: 0.5 }),
    ],
    days: 30,
    now,
  });
  assert.equal(report.totals.localRuns, 1);
  assert.equal(report.totals.cloudRuns, 1);
  assert.equal(report.totals.localTokens, 1000);
  assert.equal(report.totals.tokensPerSecond, 500);
  // 1000 токенов по $0.01/1k = $0.01, записанной стоимости нет.
  assert.equal(report.totals.savedUsd, 0.01);
  assert.equal(report.models.length, 1);
  assert.equal(report.models[0].model, "qwen3:4b");
  assert.equal(report.models[0].savedUsd, 0.01);
});

check("считает долю отказов ctx_overflow/toolCallInvalid/stall/gate_fail", () => {
  const report = mod.buildLocalModelsEconomics({
    history: [
      record({ model: "qwen3:4b", status: "error", error: "ST-129.11: ctx_overflow — мало контекста" }),
      record({ model: "qwen3:4b", status: "error", error: "некорректный tool-call: read" }),
      record({ model: "qwen3:4b", status: "error", error: "stall: watchdog timeout" }),
      record({ model: "qwen3:4b", status: "error", error: "гейт не прошёл" }),
      record({ model: "qwen3:4b", status: "success", error: "ctx_overflow в логе, но запуск успешен" }),
    ],
    days: 30,
    now,
  });
  assert.equal(report.totals.failureRuns, 4);
  const byTrigger = Object.fromEntries(report.failures.map((row) => [row.trigger, row.count]));
  assert.equal(byTrigger.ctx_overflow, 1);
  assert.equal(byTrigger.toolCallInvalid, 1);
  assert.equal(byTrigger.stall, 1);
  assert.equal(byTrigger.gate_fail, 1);
  assert.equal(report.failures[0].share, 0.25);
});

check("pass-rate по классам и распределение по пресетам из gate_outcomes", () => {
  const reports = mod.buildLocalModelsEconomics({
    gateOutcomes: [
      { taskType: "triage", verdict: "pass", modelVersion: "qwen3:4b", createdAt: daysAgo(1) },
      { taskType: "triage", verdict: "fail", modelVersion: "qwen3:4b", createdAt: daysAgo(1) },
      { taskType: "patch", verdict: "pass", modelVersion: "qwen3:4b", createdAt: daysAgo(1) },
      { taskType: "patch", verdict: "pass", modelVersion: "qwen3:4b", createdAt: daysAgo(1) },
    ],
    history: [record({ model: "qwen3:4b", tokens: 100, durationMs: 1000, allowedTools: ["read", "glob"] })],
    days: 30,
    now,
  });
  const triage = reports.classes.find((row) => row.taskType === "triage");
  assert.equal(triage.passRate, 0.5);
  assert.equal(reports.presets.find((row) => row.preset === "read-only").runs, 1);
  assert.equal(reports.models[0].passRate, 0.75);
  assert.equal(reports.models[0].passRuns, 4);
});

check("срезы 7/30 дней и тренд считают только окно", () => {
  const report = mod.buildLocalModelsEconomics({
    history: [
      record({ model: "qwen3:4b", tokens: 10, durationMs: 1000, startedAt: daysAgo(0) }),
      record({ model: "qwen3:4b", tokens: 20, durationMs: 1000, startedAt: daysAgo(9) }),
      record({ model: "qwen3:4b", tokens: 40, durationMs: 1000, startedAt: daysAgo(45) }),
    ],
    days: 30,
    now,
  });
  const w7 = report.windows.find((row) => row.days === 7);
  const w30 = report.windows.find((row) => row.days === 30);
  assert.equal(w7.localRuns, 1);
  assert.equal(w7.tokens, 10);
  assert.equal(w30.localRuns, 2);
  assert.equal(w30.tokens, 30);
  assert.equal(report.totals.localRuns, 2, "запись старше окна не попадает");
  assert.equal(report.trend.length, 30);
  assert.equal(report.trend[report.trend.length - 1].localRuns, 1);
});

check("пустая история даёт предупреждение и нули", () => {
  const report = mod.buildLocalModelsEconomics({ history: [], gateOutcomes: [], days: 7, now });
  assert.equal(report.totals.localRuns, 0);
  assert.match(report.warnings.join("\n"), /нет локальных запусков/);
  assert.deepEqual(report.models, []);
});

check("formatLocalModelsEconomics содержит ключевые поля", () => {
  const report = mod.buildLocalModelsEconomics({
    history: [record({ model: "qwen3:4b", tokens: 1000, durationMs: 2000 })],
    gateOutcomes: [{ taskType: "triage", verdict: "pass", createdAt: daysAgo(1) }],
    days: 7,
    now,
  });
  const text = mod.formatLocalModelsEconomics(report);
  assert.match(text, /ST-129\.19/);
  assert.match(text, /qwen3:4b/);
  assert.match(text, /500 ток\/с/);
  assert.match(text, /сэкономлено \$0\.01/);
});

console.log(`\n${passed} checks passed`);
