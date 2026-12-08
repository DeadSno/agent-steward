/**
 * ST-129.7: бюджет дневного gate и формат отчёта.
 * Запуск: node test/unit/test-daygate.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const daygate = await import("../../dist/core/daygate.js");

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

function suite(name, exitCode, durationMs) {
  return { suite: name, exitCode, durationMs };
}

check("ST-129.7: список сьютов daygate стабилен", () => {
  assert.deepEqual([...daygate.DAYGATE_SUITES], ["validation", "workflows", "workspaces", "guards"]);
});

check("ST-129.7: бюджет по умолчанию 180 000 мс", () => {
  assert.equal(daygate.DEFAULT_DAYGATE_BUDGET_MS, 180_000);
  assert.equal(daygate.resolveDaygateBudgetMs(), 180_000);
  assert.equal(daygate.resolveDaygateBudgetMs(null), 180_000);
  assert.equal(daygate.resolveDaygateBudgetMs(""), 180_000);
});

check("ST-129.7: бюджет из числа и строки", () => {
  assert.equal(daygate.resolveDaygateBudgetMs(90_000), 90_000);
  assert.equal(daygate.resolveDaygateBudgetMs("120000"), 120_000);
  assert.equal(daygate.resolveDaygateBudgetMs(" 1500.9 "), 1500);
});

check("ST-129.7: некорректный бюджет откатывается к умолчанию", () => {
  assert.equal(daygate.resolveDaygateBudgetMs(0), 180_000);
  assert.equal(daygate.resolveDaygateBudgetMs(-5), 180_000);
  assert.equal(daygate.resolveDaygateBudgetMs("oops"), 180_000);
});

check("ST-129.7: успешный прогон в бюджете", () => {
  const report = daygate.evaluateDaygateBudget(
    [suite("validation", 0, 100), suite("workflows", 0, 200), suite("workspaces", 0, 300), suite("guards", 0, 400)],
    1000,
  );
  assert.equal(report.totalDurationMs, 1000);
  assert.equal(report.passed, true);
  assert.equal(report.overBudget, false);
});

check("ST-129.7: падение сьюта валит отчёт", () => {
  const report = daygate.evaluateDaygateBudget([suite("validation", 1, 100), suite("guards", 0, 100)], 1000);
  assert.equal(report.passed, false);
  assert.equal(report.overBudget, false);
});

check("ST-129.7: превышение бюджета фиксируется отдельно", () => {
  const report = daygate.evaluateDaygateBudget([suite("validation", 0, 900), suite("guards", 0, 200)], 1000);
  assert.equal(report.passed, true);
  assert.equal(report.overBudget, true);
  assert.equal(report.totalDurationMs, 1100);
});

check("ST-129.7: текст отчёта содержит сьюты, итог и бюджет", () => {
  const report = daygate.evaluateDaygateBudget([suite("validation", 0, 10), suite("guards", 0, 20)], 1000);
  const text = daygate.formatDaygateReport(report);
  assert.match(text, /validation 10 ms/);
  assert.match(text, /guards 20 ms/);
  assert.match(text, /итого 30 ms/);
  assert.match(text, /бюджет 1000 ms/);
  assert.match(text, /PASS/);
});

check("ST-129.7: текст отчёта различает превышение бюджета", () => {
  const report = daygate.evaluateDaygateBudget([suite("validation", 0, 2000)], 1000);
  const text = daygate.formatDaygateReport(report);
  assert.match(text, /бюджет превышен/);
  assert.doesNotMatch(text, /PASS/);
});

check("ST-129.7: JSON-отчёт парсится и содержит поля бюджета", () => {
  const report = daygate.evaluateDaygateBudget([suite("validation", 0, 10)], 1000);
  const parsed = JSON.parse(daygate.formatDaygateJson(report));
  assert.equal(parsed.budgetMs, 1000);
  assert.equal(parsed.totalDurationMs, 10);
  assert.equal(parsed.passed, true);
  assert.deepEqual(parsed.suites, [{ suite: "validation", exitCode: 0, durationMs: 10 }]);
});

console.log(`\n${passed} checks passed`);
