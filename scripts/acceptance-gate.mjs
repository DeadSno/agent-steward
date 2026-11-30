/**
 * EV-1.3: CI-гейт «eval не деградировал».
 *
 * Режимы:
 *   --collect  — снять новый снимок из живого ledger gate_outcomes в
 *                reports/acceptance-baseline.json (история запусков тоже из БД);
 *   --check    — воспроизвести метрики из закоммиченного снимка и сравнить их
 *                с сохранёнными метриками baseline. Выход 0 только если все
 *                проверки EV-1.1/EV-1.2/EV-1.3 зелёные;
 *   --recompute — пересобрать `metrics` снимка из уже сохранённых rows/history
 *                текущим кодом, не обращаясь к живой БД (ST-60.4). Идемпотентно:
 *                если метрики не изменились, файл не перезаписывается.
 *   --weekly   — ST-64.1: собрать реальный eval-корпус (20–50 задач) из того же
 *                снимка и записать еженедельные метрики first_pass_rate и
 *                net-экономии; сравнить с прошлым отчётом, не смешивая с ST-40.
 *
 * Снимок содержит ТОЛЬКО хэши, пути и нейтральные поля ledger; секреты в
 * empirical-тексте маскируются до записи на диск.
 */
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import {
  ACCEPTANCE_FORMAT,
  ACCEPTANCE_HORIZON_DAYS,
  ACCEPTANCE_METRICS_VERSION,
  WEEKLY_EVAL_FORMAT,
  WEEKLY_EVAL_VERSION,
  buildRealEvalCorpus,
  computeAcceptanceMetrics,
  computeWeeklyEvalMetrics,
  evaluateAcceptanceGate,
  evaluateWeeklyEvalGate,
  maskAcceptanceSecrets,
} from "../dist/core/self-analysis.js";

const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const reportsDir = path.join(root, "reports");
const baselineFile = path.join(reportsDir, "acceptance-baseline.json");
const resultFile = path.join(reportsDir, "acceptance-gate.json");
const corpusFile = path.join(reportsDir, "eval-corpus-real.json");
const weeklyFile = path.join(reportsDir, "weekly-eval.json");

function readJson(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

/** Убирает секреты из полей, которые попадают в снимок. */
function sanitizeRow(row) {
  return {
    ...row,
    evidencePath: maskAcceptanceSecrets(row.evidencePath),
    routeReason: maskAcceptanceSecrets(row.routeReason),
    routeSource: maskAcceptanceSecrets(row.routeSource),
    taskType: maskAcceptanceSecrets(row.taskType),
    gateType: maskAcceptanceSecrets(row.gateType),
    executor: maskAcceptanceSecrets(row.executor),
    triggerKind: maskAcceptanceSecrets(row.triggerKind),
  };
}

async function collect() {
  const [{ initDb, closeDb }, runsRepo, historyRepo] = await Promise.all([
    import("../dist/db/index.js"),
    import("../dist/db/runs-repo.js"),
    import("../dist/db/history-repo.js"),
  ]);
  initDb();
  try {
    const now = new Date();
    const rows = runsRepo.listAllGateOutcomes().map(sanitizeRow);
    const history = historyRepo.getHistoryForAnalytics(ACCEPTANCE_HORIZON_DAYS).map((record) => ({
      taskName: maskAcceptanceSecrets(record.taskName),
      status: record.status,
      startedAt: record.startedAt,
      tokens: record.tokens,
      costUsd: record.costUsd,
      model: record.model,
    }));
    const metrics = computeAcceptanceMetrics({
      rows,
      history,
      days: ACCEPTANCE_HORIZON_DAYS,
      now,
      datasetOptions: { maxCases: 10000 },
    });
    const baseline = {
      format: ACCEPTANCE_FORMAT,
      version: ACCEPTANCE_METRICS_VERSION,
      source: "gate_outcomes.ledger",
      generatedAt: now.toISOString(),
      horizonDays: ACCEPTANCE_HORIZON_DAYS,
      metrics,
      rows,
      history,
    };
    writeJson(baselineFile, baseline);
    console.log(
      `collect: rows=${rows.length}, cases=${metrics.criteria.fixedSet.cases}, ` +
        `success=${metrics.criteria.fixedSet.successRate}, ` +
        `first=${metrics.criteria.fixedSet.firstPassRate}, ` +
        `net=${metrics.criteria.honestEconomy.netEconomyUsd}`,
    );
    console.log(`baseline: ${path.relative(root, baselineFile)}`);
  } finally {
    closeDb();
  }
}

/**
 * ST-60.4: метрики снимка могли быть посчитаны старой версией кода (до SC-1.1
 * в `honestEconomy` не входила стоимость проверок). Пересобираем их из
 * замороженных rows/history, сохраняя identity снимка (format/version/source/
 * generatedAt), чтобы `--check` оставался детерминированным. Живая БД не
 * используется: corp не переснимается.
 */
function recompute() {
  const baseline = readJson(baselineFile);
  if (!baseline || baseline.version !== ACCEPTANCE_METRICS_VERSION) {
    console.error(`recompute: baseline отсутствует или имеет несовместимую версию: ${baselineFile}`);
    process.exit(1);
  }

  const metrics = computeAcceptanceMetrics({
    rows: baseline.rows,
    history: baseline.history ?? [],
    days: baseline.horizonDays ?? ACCEPTANCE_HORIZON_DAYS,
    now: new Date(baseline.generatedAt),
    datasetOptions: { maxCases: 10000 },
  });
  const rebuilt = { ...baseline, format: ACCEPTANCE_FORMAT, version: ACCEPTANCE_METRICS_VERSION, metrics };
  const unchanged = JSON.stringify(baseline) === JSON.stringify(rebuilt);
  if (!unchanged) writeJson(baselineFile, rebuilt);

  const economy = metrics.criteria.honestEconomy;
  console.log(
    `recompute: ${unchanged ? "без изменений" : "метрики пересобраны"}, ` +
      `rows=${baseline.rows.length}, net=${economy.netEconomyUsd}, ` +
      `verificationCostUsd=${economy.verificationCostUsd ?? 0}`,
  );
}

function check() {
  const baseline = readJson(baselineFile);
  if (!baseline || baseline.version !== ACCEPTANCE_METRICS_VERSION) {
    console.error(`check: baseline отсутствует или имеет несовместимую версию: ${baselineFile}`);
    writeJson(resultFile, { ok: false, reason: "baseline_missing" });
    process.exit(1);
  }

  // Воспроизводимость: те же строки + тот же момент → те же метрики.
  const replay = computeAcceptanceMetrics({
    rows: baseline.rows,
    history: baseline.history ?? [],
    days: baseline.horizonDays ?? ACCEPTANCE_HORIZON_DAYS,
    now: new Date(baseline.generatedAt),
    datasetOptions: { maxCases: 10000 },
  });
  const baselineMetrics = {
    version: baseline.version,
    generatedAt: baseline.generatedAt,
    successRate: baseline.metrics.criteria.fixedSet.successRate,
    firstPassRate: baseline.metrics.criteria.fixedSet.firstPassRate,
    netEconomyUsd: baseline.metrics.criteria.honestEconomy.netEconomyUsd,
  };
  const gate = evaluateAcceptanceGate(replay, baselineMetrics);
  const result = {
    ok: gate.ok,
    format: ACCEPTANCE_FORMAT,
    version: ACCEPTANCE_METRICS_VERSION,
    baselineGeneratedAt: baseline.generatedAt,
    source: baseline.source,
    replaySampleSize: replay.sampleSize,
    checks: gate.checks,
    current: gate.current,
    rollback: gate.rollback,
  };
  writeJson(resultFile, result);

  for (const item of gate.checks) {
    console.log(`${item.ok ? "OK  " : "FAIL"} ${item.id}: ${item.detail}`);
  }
  console.log(`gate: ${gate.ok ? "PASS" : "FAIL"} (${path.relative(root, resultFile)})`);
  if (!gate.ok) {
    console.error(`Откат: ${gate.rollback}`);
  }
  process.exit(gate.ok ? 0 : 1);
}

/**
 * ST-64.1: еженедельная миссия на реальном корпусе. Корпус и отчёт пишутся
 * рядом со снимком; prev-отчёт используется только для проверки деградации.
 */
function weekly() {
  const baseline = readJson(baselineFile);
  if (!baseline || baseline.version !== ACCEPTANCE_METRICS_VERSION) {
    console.error(`weekly: снимок отсутствует или несовместим: ${baselineFile}`);
    writeJson(weeklyFile, { ok: false, reason: "baseline_missing" });
    process.exit(1);
  }
  const snapshot = {
    rows: baseline.rows,
    history: baseline.history ?? [],
    generatedAt: baseline.generatedAt,
    horizonDays: baseline.horizonDays ?? ACCEPTANCE_HORIZON_DAYS,
  };
  const corpus = buildRealEvalCorpus(snapshot, { now: new Date(baseline.generatedAt) });
  const previousRaw = readJson(weeklyFile);
  const previous =
    previousRaw &&
    previousRaw.format === WEEKLY_EVAL_FORMAT &&
    previousRaw.version === WEEKLY_EVAL_VERSION &&
    typeof previousRaw.metrics?.corpusHash === "string"
      ? previousRaw.metrics
      : null;
  const metrics = computeWeeklyEvalMetrics(corpus, snapshot);
  const gate = evaluateWeeklyEvalGate(metrics, previous);
  const report = {
    ok: gate.ok,
    format: WEEKLY_EVAL_FORMAT,
    version: WEEKLY_EVAL_VERSION,
    metrics,
    checks: gate.checks,
    rollback: gate.rollback,
    previousGeneratedAt: previous?.generatedAt ?? null,
    corpusFile: path.relative(root, corpusFile),
    baselineFile: path.relative(root, baselineFile),
  };
  writeJson(corpusFile, corpus);
  writeJson(weeklyFile, report);
  for (const item of gate.checks) {
    console.log(`${item.ok ? "OK  " : "FAIL"} ${item.id}: ${item.detail}`);
  }
  console.log(
    `weekly: ${gate.ok ? "PASS" : "FAIL"} cases=${corpus.cases.length}, ` +
      `first_pass_rate=${metrics.firstPassRate}, net=${metrics.netEconomyUsd}, ` +
      `synthetic=${metrics.synthetic} (${path.relative(root, weeklyFile)})`,
  );
  if (!gate.ok) {
    console.error(`Откат: ${gate.rollback}`);
  }
  process.exit(gate.ok ? 0 : 1);
}

const mode = process.argv.includes("--weekly")
  ? "weekly"
  : process.argv.includes("--collect")
    ? "collect"
    : process.argv.includes("--recompute")
      ? "recompute"
      : "check";
if (mode === "collect") {
  collect().catch((err) => {
    console.error(`collect: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
} else if (mode === "weekly") {
  try {
    weekly();
  } catch (err) {
    console.error(`weekly: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
} else if (mode === "recompute") {
  recompute();
} else {
  check();
}
