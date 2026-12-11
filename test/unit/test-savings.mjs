/**
 * Тесты 31.6: счётчик «сэкономлено $» на фиксированных данных.
 * Запуск: node test-savings.mjs (после npm run build).
 * Чистые функции — БД, сервер и модель не нужны.
 */
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CLOUD_REFERENCE_COST_PER_1K_TOKENS_USD,
  SAVINGS_METHODOLOGY_URL,
  VERIFICATION_COST_PER_CHECK_USD,
  computeSavings,
  computeVerificationBudget,
  recomputeSavingsFromReceipts,
  verificationCheckKey,
} from "../../dist/core/savings.js";
import {
  buildRealEvalCorpus,
  computeAcceptanceMetrics,
  computeWeeklyEvalMetrics,
  evaluateWeeklyEvalGate,
} from "../../dist/core/self-analysis.js";
import {
  buildAnalytics,
  GRAFANA_METRIC_NAMES,
  buildGrafanaDashboard,
  splitLocalCloud,
} from "../../dist/core/analytics.js";
import { tokenEfficiencyScore, forecastSpend } from "../../dist/core/budget.js";
import { buildLedgerConsistency, ledgerSavingsRecords } from "../../dist/core/savings-ledger.js";
import { buildWeeklyCompounding } from "../../dist/core/weekly-compounding.js";
import { buildLocalModelsEconomics } from "../../dist/core/local-models-economics.js";

const results = [];
let passed = 0;
let failed = 0;
function check(name, cond) {
  const ok = !!cond;
  results.push({ name, ok });
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}`);
}

// --- 1. Пустая история -------------------------------------------------------
const empty = computeSavings([]);
check("empty: нулевая экономия", empty.savedUsd === 0 && empty.runs === 0 && empty.tokens === 0);
check("empty: помечена как оценка", empty.kind === "estimate");
check(
  "empty: есть ссылка на методику",
  empty.methodologyUrl === SAVINGS_METHODOLOGY_URL &&
    empty.methodologyUrl.includes("docs/SAVINGS.md")
);
check(
  "empty: эталонная цена по умолчанию",
  empty.referenceCostPer1kTokensUsd === CLOUD_REFERENCE_COST_PER_1K_TOKENS_USD
);

// --- 2. Контрфактика на фиксированных данных --------------------------------
const now = new Date("2026-11-16T12:00:00.000Z");
const at = (iso) => iso;
const records = [
  // Локальные запуски: токены есть, стоимость не записана.
  { taskName: "build", status: "success", startedAt: at("2026-11-16T10:00:00.000Z"), tokens: 1000, costUsd: 0, model: "qwen3:4b" },
  { taskName: "build", status: "error", startedAt: at("2026-11-16T09:00:00.000Z"), tokens: 2000, model: "qwen3:4b" },
  { taskName: "deploy", status: "success", startedAt: at("2026-11-15T09:00:00.000Z"), tokens: 500, costUsd: null },
  // Облачный запуск: стоимость записана — экономии нет.
  { taskName: "review", status: "success", startedAt: at("2026-11-15T08:00:00.000Z"), tokens: 100000, costUsd: 2, model: "gpt-4o" },
  // Нулевые токены и незавершённый запуск не оцениваются.
  { taskName: "noop", status: "success", startedAt: at("2026-11-14T08:00:00.000Z"), tokens: 0, costUsd: 0 },
  { taskName: "running", status: "running", startedAt: at("2026-11-16T11:00:00.000Z"), tokens: 9000, costUsd: 0 },
];

const savings = computeSavings(records);
// 3500 токенов / 1000 * 0.01 = 0.035
check(
  "fixed: экономия 3500 токенов = $0.035",
  savings.runs === 3 && savings.tokens === 3500 && savings.savedUsd === 0.035
);
check(
  "fixed: оплаченный запуск не считается экономией",
  savings.actualCostUsd === 0 && savings.totalCostUsd === 2
);
check(
  "fixed: разбивка по задачам агрегирует повторы",
  savings.byTask[0].taskName === "build" &&
    savings.byTask[0].runs === 2 &&
    savings.byTask[0].tokens === 3000 &&
    savings.byTask[0].savedUsd === 0.03
);
check(
  "fixed: порядок разбивки — по экономии",
  savings.byTask.length === 2 && savings.byTask[1].taskName === "deploy"
);
check(
  "fixed: запуск running не попал в оценку",
  !savings.byTask.some((row) => row.taskName === "running")
);

// --- 3. Своя эталонная цена и лимит строк -----------------------------------
const doubled = computeSavings(records, {
  referenceCostPer1kTokensUsd: 0.02,
  topLimit: 1,
});
check("custom: цена 0.02 удваивает экономию", doubled.savedUsd === 0.07);
check("custom: topLimit ограничивает разбивку", doubled.byTask.length === 1);

// --- 4. Интеграция с buildAnalytics ----------------------------------------
const report = buildAnalytics(records, { days: 14, now, topLimit: 10 });
check(
  "analytics: отчёт содержит savings",
  !!report.savings && report.savings.savedUsd === 0.035 && report.savings.runs === 3
);
check(
  "analytics: running не считается нигде",
  report.totals.total === 5 && report.savings.runs === 3
);

// --- 5. Окно анализа --------------------------------------------------------
const withOld = [
  ...records,
  { taskName: "old", status: "success", startedAt: "2026-10-01T00:00:00.000Z", tokens: 10000 },
];
const windowed = buildAnalytics(withOld, { days: 7, now });
check(
  "analytics: записи вне окна не попадают в экономию",
  windowed.savings.savedUsd === 0.035 && windowed.savings.runs === 3
);

// --- 6. Экономика v2: E-3.1, E-4.1, E-4.2, E-5.1 ---------------------------
const eff = tokenEfficiencyScore(records);
check(
  "E-3.1: токены error идут в wasted, success — в useful",
  eff.runs === 5 &&
    eff.usefulRuns === 4 &&
    eff.totalTokens === 103500 &&
    eff.wastedTokens === 2000 &&
    eff.score === 98.07
);
check(
  "E-3.1: пустая история и детерминизм (fail-open)",
  tokenEfficiencyScore([]).score === 0 &&
    JSON.stringify(tokenEfficiencyScore(records)) ===
      JSON.stringify(tokenEfficiencyScore(records))
);

const fc = forecastSpend(records, 7, now);
check(
  "E-4.1: прогноз по окну без NaN/Infinity",
  fc.basedOnRuns === 5 &&
    Number.isFinite(fc.projectedUsd) &&
    Number.isFinite(fc.dailyRateUsd) &&
    fc.projectedUsd >= 0 &&
    forecastSpend([], 7, now).projectedUsd === 0 &&
    forecastSpend([], 7, now).confidence === "low"
);

const dash = buildGrafanaDashboard({ windowDays: 7 });
check(
  "E-4.2: детерминированный JSON с refs на три метрики",
  dash.panels.length === 3 &&
    [GRAFANA_METRIC_NAMES.spendUsd, GRAFANA_METRIC_NAMES.tokens, GRAFANA_METRIC_NAMES.efficiency].every(
      (metric) => JSON.stringify(dash).includes(metric)
    ) &&
    JSON.stringify(dash) === JSON.stringify(buildGrafanaDashboard({ windowDays: 7 }))
);

const split = splitLocalCloud(records);
check(
  "E-5.1: локальные модели отделены от облачных, running не учитывается",
  split.local.runs === 2 &&
    split.cloud.runs === 3 &&
    split.local.tokens === 3000 &&
    split.cloud.tokens === 100500 &&
    splitLocalCloud([]).local.runs === 0
);
check(
  "E-5.1: детерминизм разбивки",
  JSON.stringify(splitLocalCloud(records)) === JSON.stringify(splitLocalCloud(records))
);

// --- 7. SC-1.1: cost of verification и кэш повторных проверок ---------------
const checkA = { gate: "gate-A", prompt: "prompt-1", inputs: { a: 1, b: 2 } };
const checkASame = { gate: "gate-A", prompt: "prompt-1", inputs: { b: 2, a: 1 } };
const checkB = { gate: "gate-A", prompt: "prompt-1", inputs: { a: 2, b: 2 } };
check(
  "SC-1.1: ключ проверки стабилен и не зависит от порядка ключей inputs",
  verificationCheckKey(checkA) === verificationCheckKey(checkASame) &&
    verificationCheckKey(checkA) !== verificationCheckKey(checkB)
);
const budget = computeVerificationBudget([checkA, checkASame, checkB]);
check(
  "SC-1.1: идентичный вход считается один раз, другой — отдельно",
  budget.checks === 3 &&
    budget.hits === 1 &&
    budget.misses === 2 &&
    budget.unique === 2 &&
    budget.evicted === 0 &&
    budget.costUsd === 2 * VERIFICATION_COST_PER_CHECK_USD
);
const cappedInputs = [
  { gate: "g1", prompt: "p", inputs: 1 },
  { gate: "g2", prompt: "p", inputs: 1 },
  { gate: "g1", prompt: "p", inputs: 1 }, // hit до вытеснения
  { gate: "g3", prompt: "p", inputs: 1 }, // вытесняет oldest (g1)
];
const capped = computeVerificationBudget(cappedInputs, {
  maxEntries: 2,
  costPerCheckUsd: 0.01,
});
check(
  "SC-1.1: кэш ограничен (oldest-first) и детерминирован",
  capped.evicted === 1 &&
    capped.misses === 3 &&
    capped.hits === 1 &&
    capped.unique === 2 &&
    capped.costUsd === 0.03 &&
    JSON.stringify(capped) ===
      JSON.stringify(
        computeVerificationBudget(cappedInputs, { maxEntries: 2, costPerCheckUsd: 0.01 })
      )
);
const savingsWithChecks = computeSavings(records, {
  verificationChecks: [checkA, checkASame, checkB],
});
const honestNet =
  Math.round(
    (savingsWithChecks.savedUsd -
      savingsWithChecks.totalCostUsd -
      savingsWithChecks.verificationCostUsd) *
      10_000
  ) / 10_000;
const netWithoutChecks =
  Math.round((savings.savedUsd - savings.totalCostUsd) * 10_000) / 10_000;
check(
  "SC-1.1: net-экономия = savedUsd - totalCostUsd - verificationCostUsd",
  savingsWithChecks.verificationCostUsd === budget.costUsd &&
    Math.round((netWithoutChecks - honestNet) * 10_000) / 10_000 === budget.costUsd &&
    savingsWithChecks.netEconomyUsd === honestNet
);
const reportWithChecks = buildAnalytics(records, {
  days: 14,
  now,
  topLimit: 10,
  verificationChecks: [checkA, checkASame, checkB],
});
check(
  "SC-1.1: ANALYTICS отдаёт verificationCostUsd и данные кэша",
  reportWithChecks.savings.verificationCostUsd === budget.costUsd &&
    reportWithChecks.savings.verificationCache.hits === 1 &&
    reportWithChecks.savings.verificationCache.unique === 2
);

// --- 8. ST-60.3: реальный корпус 25.11 (снимок живого ledger) ---------------
const corpus = JSON.parse(
  fs.readFileSync(new URL("../../reports/acceptance-baseline.json", import.meta.url), "utf8"),
);
const gateReport = JSON.parse(
  fs.readFileSync(new URL("../../reports/acceptance-gate.json", import.meta.url), "utf8"),
);
const isObjective = (row) =>
  typeof row.gateHash === "string" &&
  row.gateHash.length > 0 &&
  (row.verdict === "pass" || row.verdict === "fail");
// Та же проекция objective-строк в проверки, что и в computeAcceptanceMetrics.
const corpusChecks = corpus.rows.filter(isObjective).map((row) => ({
  gate: row.gateHash ?? "",
  prompt: row.promptHash ?? "",
  inputs: { taskType: row.taskType ?? "", executor: row.executor ?? "" },
}));
const corpusSavings = computeSavings(corpus.history ?? [], {
  topLimit: 1,
  verificationChecks: corpusChecks,
});
const corpusBudget = computeVerificationBudget(corpusChecks);
const corpusRecomputed = recomputeSavingsFromReceipts(corpusBudget.receipts, corpusSavings, {});
const corpusReplay = computeAcceptanceMetrics({
  rows: corpus.rows,
  history: corpus.history ?? [],
  days: corpus.horizonDays ?? 28,
  now: new Date(corpus.generatedAt),
  datasetOptions: { maxCases: 10000 },
});
const honest = corpusReplay.criteria.honestEconomy;
const round4 = (value) => Math.round(value * 10_000) / 10_000;

check(
  "ST-60.3: снимок 25.11 содержит 183 строк ledger, 822 записи истории и 122 кейса",
  corpus.generatedAt === "2026-11-25T10:37:56.608Z" &&
    corpus.rows.length === 183 &&
    (corpus.history ?? []).length === 822 &&
    corpusReplay.criteria.fixedSet.cases === 122
);
check(
  "ST-60.3: 183 объективных гейта дают 122 уникальные проверки за $0.244",
  corpusChecks.length === 183 &&
    corpusBudget.unique === 122 &&
    corpusBudget.hits === 61 &&
    corpusBudget.costUsd === 0.244
);
check(
  "ST-60.3: computeSavings = 2.5833 - 0.0004 - 0.244 = 2.3389 (одна формула)",
  corpusSavings.savedUsd === 2.5833 &&
    corpusSavings.totalCostUsd === 0.0004 &&
    corpusSavings.verificationCostUsd === 0.244 &&
    corpusSavings.netEconomyUsd === 2.3389 &&
    corpusSavings.netEconomyUsd ===
      round4(
        corpusSavings.savedUsd -
          corpusSavings.totalCostUsd -
          corpusSavings.verificationCostUsd
      )
);
check(
  "ST-60.3: recomputeSavingsFromReceipts совпадает с отчётом по чекам корпуса",
  JSON.stringify(corpusRecomputed) ===
    JSON.stringify({
      verificationCostUsd: corpusSavings.verificationCostUsd,
      verificationCache: corpusSavings.verificationCache,
      netEconomyUsd: corpusSavings.netEconomyUsd,
    })
);
check(
  "ST-60.3: computeAcceptanceMetrics воспроизводит ту же формулу без второго пересчёта",
  honest.savedUsd === corpusSavings.savedUsd &&
    honest.paidCostUsd === corpusSavings.totalCostUsd &&
    honest.verificationCostUsd === corpusSavings.verificationCostUsd &&
    honest.netEconomyUsd ===
      round4(honest.savedUsd - honest.paidCostUsd - honest.verificationCostUsd) &&
    honest.netEconomyUsd === 2.3389
);
check(
  "ST-60.4: метрики снимка пересобраны текущим кодом, расхождения с replay нет",
  corpus.metrics.criteria.honestEconomy.netEconomyUsd === honest.netEconomyUsd &&
    corpus.metrics.criteria.honestEconomy.verificationCostUsd === honest.verificationCostUsd &&
    JSON.stringify(corpus.metrics.criteria.honestEconomy.verificationCache) ===
      JSON.stringify(honest.verificationCache) &&
    round4(corpus.metrics.criteria.honestEconomy.netEconomyUsd - honest.netEconomyUsd) === 0 &&
    gateReport.current.netEconomyUsd === honest.netEconomyUsd
);
check(
  "ST-60.4: --recompute идемпотентен (не перезаписывает снимок и не трогает БД)",
  (() => {
    const before = fs.readFileSync(new URL("../../reports/acceptance-baseline.json", import.meta.url));
    const run = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../../scripts/acceptance-gate.mjs", import.meta.url)), "--recompute"],
      { encoding: "utf8" },
    );
    const after = fs.readFileSync(new URL("../../reports/acceptance-baseline.json", import.meta.url));
    return run.status === 0 && run.stdout.includes("без изменений") && before.equals(after);
  })()
);

// --- 9. ST-64.1: реальный eval-корпус и еженедельная миссия ------------------
const realCorpusFile = JSON.parse(
  fs.readFileSync(new URL("../../reports/eval-corpus-real.json", import.meta.url), "utf8"),
);
const weeklyReport = JSON.parse(
  fs.readFileSync(new URL("../../reports/weekly-eval.json", import.meta.url), "utf8"),
);
const corpusMoment = new Date(corpus.generatedAt);
const rebuiltCorpus = buildRealEvalCorpus(corpus, { now: corpusMoment });
const rebuiltWeekly = computeWeeklyEvalMetrics(rebuiltCorpus, corpus, { now: corpusMoment });

check(
  "ST-64.1: корпус содержит 27 стабильных задач (7 pass / 20 fail) из снимка ledger",
  realCorpusFile.format === "agent-steward.eval-corpus.real" &&
    realCorpusFile.synthetic === false &&
    realCorpusFile.evidence === "measured" &&
    realCorpusFile.cases.length === 27 &&
    realCorpusFile.cases.filter((item) => item.label === "stable_pass").length === 7 &&
    realCorpusFile.cases.filter((item) => item.label === "stable_fail").length === 20
);
check(
  "ST-64.1: закоммиченный корпус детерминированно пересобирается из снимка",
  rebuiltCorpus.hash === realCorpusFile.hash &&
    /^[0-9a-f]{16}$/.test(realCorpusFile.hash) &&
    JSON.stringify(rebuiltCorpus.cases) === JSON.stringify(realCorpusFile.cases)
);
check(
  "ST-64.1: синтетика ST-40 не попала в реальный корпус",
  !JSON.stringify(realCorpusFile).includes("ST-40.3") &&
    realCorpusFile.cases.every((item) => item.label !== "unstable")
);
check(
  "ST-64.1: еженедельные метрики воспроизводятся и равны 0.2237 / $2.5289",
  weeklyReport.ok &&
    weeklyReport.checks.every((item) => item.ok) &&
    rebuiltWeekly.firstPassRate === 0.2237 &&
    rebuiltWeekly.netEconomyUsd === 2.5289 &&
    weeklyReport.metrics.firstPassRate === rebuiltWeekly.firstPassRate &&
    weeklyReport.metrics.netEconomyUsd === rebuiltWeekly.netEconomyUsd
);
check(
  "ST-64.1: 76 объективных гейтов корпуса дают 27 уникальных проверок за $0.054",
  rebuiltWeekly.objectiveGates === 76 &&
    rebuiltWeekly.verification.checks === 76 &&
    rebuiltWeekly.verification.unique === 27 &&
    rebuiltWeekly.verification.hits === 49 &&
    rebuiltWeekly.verification.costUsd === 0.054 &&
    rebuiltWeekly.verificationCostUsd === 0.054 &&
    rebuiltWeekly.historyRecords === 822
);
check(
  "ST-64.1: корпус fail-closed, если стабильных кейсов меньше 20",
  (() => {
    try {
      buildRealEvalCorpus(corpus, { minCases: 28 });
      return false;
    } catch (err) {
      return /ST-64\.1/.test(String(err));
    }
  })()
);
check(
  "ST-64.1: гейт отвергает синтетический отчёт с подменённым признаком",
  (() => {
    const fake = evaluateWeeklyEvalGate({ ...rebuiltWeekly, synthetic: true }, null);
    return (
      !fake.ok &&
      fake.checks.some((item) => item.id === "corpus_real_not_synthetic" && !item.ok)
    );
  })()
);
check(
  "ST-64.1: гейт ловит недельную деградацию first_pass_rate и net-экономии",
  (() => {
    const degraded = evaluateWeeklyEvalGate(rebuiltWeekly, {
      firstPassRate: 0.3,
      netEconomyUsd: 3,
      corpusHash: rebuiltWeekly.corpusHash,
    });
    return (
      !degraded.ok &&
      degraded.checks.some((item) => item.id === "first_pass_not_degraded" && !item.ok) &&
      degraded.checks.some((item) => item.id === "net_economy_not_degraded" && !item.ok)
    );
  })()
);
check(
  "ST-64.1: гейт ловит подмену хэша корпуса между неделями",
  (() => {
    const swapped = evaluateWeeklyEvalGate(rebuiltWeekly, {
      firstPassRate: rebuiltWeekly.firstPassRate,
      netEconomyUsd: rebuiltWeekly.netEconomyUsd,
      corpusHash: "0000000000000000",
    });
    return !swapped.ok && swapped.checks.some((item) => item.id === "same_corpus" && !item.ok);
  })()
);

// --- 10. ST-43.3: эскалации в savings-ledger --------------------------------
const escalationNow = new Date("2026-11-20T12:00:00.000Z");
const escalationRecords = [
  // Обычный локальный прогон — должен остаться в контрфактике.
  { id: 11, taskName: "build", status: "success", startedAt: "2026-11-20T10:00:00.000Z", tokens: 1000, costUsd: 0, model: "qwen3:4b" },
  // Эскалация по id из gate_outcomes: токены есть, но стоимость записана.
  { id: 12, taskName: "build", status: "success", startedAt: "2026-11-20T11:00:00.000Z", tokens: 2000, costUsd: 0.02, model: "cloud/sonnet" },
  // Эскалация по прямому флагу записи.
  { id: 13, taskName: "review", status: "success", startedAt: "2026-11-19T11:00:00.000Z", tokens: 3000, costUsd: 0, model: "qwen3:4b", escalated: true },
  // Незавершённый эскалированный прогон не должен попасть ни в одну сумму.
  { id: 14, taskName: "noop", status: "running", startedAt: "2026-11-20T11:30:00.000Z", tokens: 9000, costUsd: 0, escalated: true },
];
// Старый формат записей (без id и флага) должен давать прежнюю контрфактику.
const legacyRecords = escalationRecords.map(({ id, escalated, ...record }) => record);
const plain = computeSavings(legacyRecords);
const withIds = computeSavings(escalationRecords, { escalatedRunIds: new Set([12]) });
const withArray = computeSavings(escalationRecords, { escalatedRunIds: [12] });

check(
  "ST-43.3: без данных об эскалациях отчёт контрфактики не меняется",
  plain.runs === 2 && plain.tokens === 4000 && Math.abs(plain.savedUsd - 0.04) < 1e-9
);
check(
  "ST-43.3: эскалация по id исключается из сэкономленных запусков",
  withIds.runs === 1 && withIds.tokens === 1000 && Math.abs(withIds.savedUsd - 0.01) < 1e-9
);
check(
  "ST-43.3: эскалации видны отдельной строкой (id и флаг), running — нет",
  withIds.escalatedRuns === 2 && withIds.escalationTokens === 5000 &&
    Math.abs(withIds.escalationCostUsd - 0.02) < 1e-9
);
check(
  "ST-43.3: стоимость эскалации не вычитается дважды",
  Math.abs(withIds.totalCostUsd - 0.02) < 1e-9 &&
    Math.abs(withIds.netEconomyUsd - (0.01 - 0.02)) < 1e-9
);
check(
  "ST-43.3: массив id и Set дают одинаковый ledger",
  JSON.stringify(withArray) === JSON.stringify(withIds)
);
check(
  "ST-43.3: buildAnalytics передаёт id эскалаций в savings",
  (() => {
    const report = buildAnalytics(escalationRecords, {
      days: 14,
      now: escalationNow,
      escalatedRunIds: [12],
    });
    return report.savings.escalatedRuns === 2 &&
      report.savings.escalationTokens === 5000 &&
      Math.abs(report.savings.savedUsd - 0.01) < 1e-9;
  })()
);

// --- 11. B-2: saved$ по runs + gate_outcomes, а не по урезанной истории ------
const b2Now = new Date("2026-12-09T12:00:00.000Z");
const b2Runs = [
  { id: "run-uuid-1", taskName: "triage", status: "success", startedAt: "2026-12-09T10:00:00.000Z" },
  { id: "run-uuid-2", taskName: "patch", status: "failed", startedAt: "2026-12-09T10:05:00.000Z" },
];
const b2Gates = [
  { runId: "run-uuid-1", createdAt: "2026-12-09T10:00:00.000Z", tokens: 1000, costUsd: 0, modelVersion: "ollama/mimo-v2.6:9b", verdict: "pass", gateHash: "g1", firstPass: 1 },
  { runId: "run-uuid-2", createdAt: "2026-12-09T10:05:00.000Z", tokens: 2000, costUsd: 0, modelVersion: "ollama/mimo-v2.6:9b", verdict: "fail", gateHash: "g2", firstPass: 0 },
  { runId: "run-uuid-2", createdAt: "2026-12-09T10:06:00.000Z", tokens: 1000, costUsd: 0, modelVersion: "ollama/mimo-v2.6:9b", verdict: "pass", gateHash: "g3", firstPass: 1 },
];
const b2Records = ledgerSavingsRecords(b2Runs, b2Gates, { days: 1, now: b2Now });
check(
  "B-2: гейты агрегируются по run.id, токены суммируются без выдумывания",
  b2Records.length === 2 &&
    b2Records[0].tokens === 1000 &&
    b2Records[1].tokens === 3000 &&
    b2Records[1].status === "failed" &&
    b2Records[1].model === "ollama/mimo-v2.6:9b"
);
const b2Consistency = buildLedgerConsistency({ runs: b2Runs, gates: b2Gates, history: [], days: 1, now: b2Now });
check(
  "B-2: отчёт за одно окно показывает расхождение history/runs/gate",
  b2Consistency.history === 0 && b2Consistency.runs === 2 &&
    b2Consistency.gateOutcomes === 3 && b2Consistency.gateOutcomesWithUsage === 3 &&
    b2Consistency.savingsSource === "gate_outcomes.ledger" &&
    b2Consistency.warnings.some((line) => line.includes("history=0"))
);
const b2Analytics = buildAnalytics([], {
  days: 1,
  now: b2Now,
  savingsRecords: b2Records,
  ledgerConsistency: b2Consistency,
});
check(
  "B-2: ANALYTICS считает $0.04 по ledger и помечает источник",
  Math.abs(b2Analytics.savings.savedUsd - 0.04) < 1e-9 &&
    b2Analytics.sources.savingsSource === "gate_outcomes.ledger" &&
    b2Analytics.sources.ledgerConsistency === b2Consistency
);
const b2Weekly = buildWeeklyCompounding({
  history: [], runs: b2Runs, gateOutcomes: b2Gates, weeks: 1, now: b2Now,
});
const b2Point = b2Weekly.points[0];
check(
  "B-2: weekly даёт first_pass_rate ≠ null и те же saved/spent/net",
  Math.abs(b2Point.firstPassRate - 2 / 3) < 1e-4 && b2Point.firstPassSignals === 3 &&
    Math.abs(b2Point.savedUsd - 0.04) < 1e-9 && b2Point.spentUsd === 0 &&
    b2Weekly.sources.runs === 2 && b2Weekly.sources.gateOutcomes === 3 &&
    b2Weekly.sources.savings === "gate_outcomes.ledger"
);
const b2Dashboard = buildLocalModelsEconomics({
  history: [], runs: b2Runs, gateOutcomes: b2Gates,
  savingsRecords: b2Records, ledgerConsistency: b2Consistency,
  days: 1, now: b2Now,
});
check(
  "B-2: методика дашборда совпадает с ANALYTICS и weekly",
  b2Dashboard.savingsSource === "gate_outcomes.ledger" &&
    Math.abs(b2Dashboard.totals.savedUsd - 0.04) < 1e-9 &&
    b2Dashboard.methodologyUrl === SAVINGS_METHODOLOGY_URL &&
    b2Dashboard.ledgerConsistency === b2Consistency
);

console.log(`\n${passed}/${results.length} проверок счётчика экономии пройдены.`);
process.exit(failed > 0 ? 1 : 0);
