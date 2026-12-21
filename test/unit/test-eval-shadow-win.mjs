// PROD-22: eval shadow-win --distinct-tasks (волна B2, гейт HYB-1.6).
//
// Проверяем:
//  1. distinct win: ≥3 различных задач в классе + коррелированные признаки → win, enforce=false;
//  2. повторы одной задачи схлопываются → честный insufficient-data, не win;
//  3. детерминизм: одинаковый вход + фиксированный generatedAt → байт-в-байт одинаковый отчёт;
//  4. слепой advisory-судья: переворот исходов не меняет score, verdict не трогает;
//  5. ledger-адаптер: distinct = promptHash (или taskType|stepName), НЕ outcomeKey;
//  6. пустой вход → insufficient-data с нулевым знаменателем;
//  7. Физический CLI: exit 0 win / 1 repeats+empty-ledger / 2 bad args, --out == stdout JSON.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "../..");
const cli = path.join(root, "dist", "cli.js");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-eval-shadow-win-"));
process.env.OPENCODE_SCHEDULER_DB = path.join(tempRoot, "scheduler.db");
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "home");

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exitCode = 1;
  } else {
    console.log("OK: " + msg);
  }
};
const eq = (actual, expected, msg) =>
  assert(
    actual === expected,
    `${msg} (ожидалось ${JSON.stringify(expected)}, получено ${JSON.stringify(actual)})`,
  );

const hb = await import("../../dist/core/hybrid-bench.js");
const hf = await import("../../dist/core/hybrid-features.js");
const {
  EVAL_SHADOW_WIN_SCHEMA_VERSION,
  EVAL_SHADOW_WIN_FORMAT,
  EVAL_SHADOW_WIN_MIN_DISTINCT_PER_CLASS,
  deduplicateDistinctTaskRecords,
  scoreAdvisoryBlind,
  buildAdvisoryBlindScore,
  buildLedgerShadowWinRecords,
  buildEvalShadowWinReport,
  formatEvalShadowWinHuman,
} = await import("../../dist/core/eval-shadow-win.js");

const NOW = "2026-12-21T10:00:00.000Z";

function record(overrides = {}, features) {
  const base = {
    schemaVersion: hb.HYBRID_BENCH_SCHEMA_VERSION,
    recordedAt: "2026-12-20T10:00:00.000Z",
    taskId: "t0",
    taskClass: "patch",
    language: "en",
    arm: "always-local",
    attemptIndex: 1,
    harness: "opencode",
    providerId: "ollama",
    model: "ollama/qwen3-light:latest",
    promptHash: "abc123def456",
    verdict: "pass",
    gatePassed: true,
    gateExitCode: 0,
    gateDurationMs: 50,
    durationMs: 100,
    tokensIn: 10,
    tokensOut: 20,
    totalTokens: 30,
    costUsd: null,
    costSource: "unknown",
    firstPass: true,
    escalationReason: "none",
    worktreePath: null,
    worktreeIsolated: false,
    error: null,
    ...overrides,
  };
  if (features !== undefined) base.features = features;
  return base;
}

const snap = (input) =>
  hf.buildHybridFeatureSnapshot({ taskType: "patch", ...input }, "2026-12-20T00:00:00.000Z");
const goodSnap = () => snap({ gatePresent: true, modelResident: true, probeTokPerSec: 30 });
const badSnap = () => snap({ gatePresent: false, modelResident: false, probeTokPerSec: 2 });

function correlated(taskId, good, overrides = {}) {
  return record(
    {
      taskId,
      taskClass: "patch",
      firstPass: good,
      verdict: good ? "pass" : "fail",
      gatePassed: good,
      gateExitCode: good ? 0 : 1,
      escalationReason: good ? "none" : "stable-fail",
      ...overrides,
    },
    good ? goodSnap() : badSnap(),
  );
}

// --- 1. Различные задачи: win ----------------------------------------------
const distinctRecords = [
  correlated("p0", true), correlated("p1", true), correlated("p2", true),
  correlated("p3", false), correlated("p4", false), correlated("p5", false),
];
const winReport = buildEvalShadowWinReport({ records: distinctRecords, generatedAt: NOW });
eq(winReport.schemaVersion, EVAL_SHADOW_WIN_SCHEMA_VERSION, "schemaVersion стабильна");
eq(winReport.format, EVAL_SHADOW_WIN_FORMAT, "format стабилен");
eq(winReport.verdict, "win", "коррелированные признаки на 6 различных задачах → win");
eq(winReport.ok, true, "ok=true при win");
eq(winReport.enforceRouterV2, false, "enforce Router v2 никогда не включается автоматически");
eq(winReport.distinctTasks, true, "флаг distinctTasks=true");
eq(winReport.minDistinctPerClass, EVAL_SHADOW_WIN_MIN_DISTINCT_PER_CLASS, "порог distinct = порогу класса HYB-1.6");
eq(winReport.denominator.distinctTasks, 6, "знаменатель: 6 различных задач");
eq(winReport.denominator.samples, 6, "знаменатель: 6 выборок");
eq(winReport.denominator.applicableClasses, 1, "один применимый класс");
eq(winReport.classes[0].distinctTasks, 6, "класс patch: 6 различных задач");
eq(winReport.classes[0].duplicatesCollapsed, 0, "повторов нет — схлопнуто 0");
eq(winReport.classes[0].applicable, true, "класс применим (distinct ≥ 3)");
eq(winReport.window.from, "2026-12-20T10:00:00.000Z", "окно выборок: from");
assert(formatEvalShadowWinHuman(winReport).includes("enforce Router v2 не включается"), "человеческий вывод честно говорит про enforce");

// --- 2. Повторы одной задачи → insufficient-data ----------------------------
const repeatRecords = [
  correlated("same-task", true, { recordedAt: "2026-12-20T10:00:00.000Z" }),
  correlated("same-task", true, { recordedAt: "2026-12-20T11:00:00.000Z" }),
  correlated("same-task", true, { recordedAt: "2026-12-20T12:00:00.000Z" }),
  correlated("same-task", false, { recordedAt: "2026-12-20T13:00:00.000Z" }),
  correlated("same-task", false, { recordedAt: "2026-12-20T14:00:00.000Z" }),
  correlated("same-task", false, { recordedAt: "2026-12-20T15:00:00.000Z" }),
];
const repeatReport = buildEvalShadowWinReport({ records: repeatRecords, generatedAt: NOW });
eq(repeatReport.verdict, "insufficient-data", "6 повторов одной задачи — честный insufficient-data, не win");
eq(repeatReport.ok, false, "ok=false при insufficient-data");
eq(repeatReport.denominator.samples, 6, "сырых выборок 6");
eq(repeatReport.denominator.distinctTasks, 1, "различная задача одна");
eq(repeatReport.classes[0].duplicatesCollapsed, 5, "схлопнуто 5 повторов");
eq(repeatReport.classes[0].applicable, false, "класс неприменим: distinct < 3");
eq(deduplicateDistinctTaskRecords(repeatRecords).length, 1, "дедуп оставляет одну запись на задачу");

// --- 3. Детерминизм ----------------------------------------------------------
const again = buildEvalShadowWinReport({ records: distinctRecords, generatedAt: NOW });
eq(JSON.stringify(again), JSON.stringify(winReport), "одинаковый вход + generatedAt → одинаковый отчёт");

// --- 4. Слепой advisory-судья -------------------------------------------------
const flipped = distinctRecords.map((r) => ({
  ...r,
  firstPass: !r.firstPass,
  verdict: r.verdict === "pass" ? "fail" : "pass",
  gatePassed: !r.gatePassed,
  gateExitCode: r.gateExitCode === 0 ? 1 : 0,
}));
const advBefore = buildAdvisoryBlindScore(distinctRecords);
const advAfter = buildAdvisoryBlindScore(flipped);
eq(advAfter.meanScore, advBefore.meanScore, "переворот исходов не меняет advisory mean");
eq(advAfter.scoredSamples, advBefore.scoredSamples, "переворот исходов не меняет число оценённых");
eq(advBefore.blind, true, "судья слепой (blind=true)");
eq(advBefore.affectsVerdict, false, "судья не влияет на вердикт (affectsVerdict=false)");
eq(advBefore.kind, "advisory-blind-judge", "kind судьи стабилен");
eq(scoreAdvisoryBlind(null), null, "пустой снимок → null, не домысленный ноль");
const advReport = buildEvalShadowWinReport({ records: flipped, generatedAt: NOW });
assert(advReport.verdict !== winReport.verdict, "объективный вердикт реагирует на исходы (судья его не отменяет)");
eq(advReport.advisory.meanScore, winReport.advisory.meanScore, "advisory в отчёте одинаков при перевёрнутых исходах");

// --- 5. Ledger-адаптер ---------------------------------------------------------
const ledgerRows = [
  { taskType: "patch", stepName: "same", verdict: "pass", firstPass: 1, createdAt: "2026-12-20T10:00:00.000Z", promptHash: "hashA", outcomeKey: "oc-1", runId: "run-1" },
  { taskType: "patch", stepName: "same", verdict: "fail", firstPass: 0, createdAt: "2026-12-20T11:00:00.000Z", promptHash: "hashA", outcomeKey: "oc-2", runId: "run-2" },
  { taskType: "patch", stepName: "same", verdict: "pass", firstPass: 1, createdAt: "2026-12-20T12:00:00.000Z", promptHash: "hashB", outcomeKey: "oc-3", runId: "run-3" },
  { taskType: "patch", stepName: "same", verdict: "pass", firstPass: 1, createdAt: "2026-12-20T13:00:00.000Z", promptHash: null, outcomeKey: "oc-4", runId: "run-4" },
];
const ledgerRecords = buildLedgerShadowWinRecords(ledgerRows);
eq(ledgerRecords.length, 4, "ledger-адаптер сохраняет все строки");
eq(ledgerRecords[0].taskId, "prompt:hashA", "distinct-задача ledger = promptHash");
eq(ledgerRecords[1].taskId, "prompt:hashA", "тот же промпт при другом outcomeKey — та же задача (не маскировка повтора)");
eq(ledgerRecords[2].taskId, "prompt:hashB", "разный промпт — различная задача");
eq(ledgerRecords[3].taskId, "patch|same", "без промпта — taskType|stepName");
const ledgerReport = buildEvalShadowWinReport({ records: ledgerRecords, generatedAt: NOW });
eq(ledgerReport.denominator.distinctTasks, 3, "ledger: 3 различных задачи из 4 строк");
eq(ledgerReport.classes[0].duplicatesCollapsed, 1, "ledger: схлопнут 1 повтор");

// --- 6. Пустой вход ------------------------------------------------------------
const emptyReport = buildEvalShadowWinReport({ records: [], generatedAt: NOW });
eq(emptyReport.verdict, "insufficient-data", "пустой вход — insufficient-data");
eq(emptyReport.ok, false, "пустой вход — ok=false");
eq(emptyReport.denominator.records, 0, "пустой вход — знаменатель 0");
eq(emptyReport.window.from, null, "пустой вход — окно null");
eq(emptyReport.advisory.meanScore, null, "пустой вход — advisory mean null");

// --- 7. Физический CLI ---------------------------------------------------------
function runCli(args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}
const recordsFile = path.join(tempRoot, "distinct.jsonl");
fs.writeFileSync(recordsFile, distinctRecords.map((r) => hb.serializeHybridAttempt(r)).join("\n") + "\n", "utf8");
const repeatsFile = path.join(tempRoot, "repeats.jsonl");
fs.writeFileSync(repeatsFile, repeatRecords.map((r) => hb.serializeHybridAttempt(r)).join("\n") + "\n", "utf8");

let res = runCli(["eval", "shadow-win", "--distinct-tasks", "--records", recordsFile, "--json"]);
eq(res.status, 0, "CLI win → exit 0");
let parsed = JSON.parse(res.stdout);
eq(parsed.verdict, "win", "CLI win: verdict=win в JSON");
eq(parsed.enforceRouterV2, false, "CLI win: enforce=false");
eq(parsed.denominator.distinctTasks, 6, "CLI win: 6 различных задач");

res = runCli(["eval", "shadow-win", "--records", repeatsFile, "--json"]);
eq(res.status, 1, "CLI повторы → exit 1 (fail-closed для CI)");
parsed = JSON.parse(res.stdout);
eq(parsed.verdict, "insufficient-data", "CLI повторы: insufficient-data, не win");
eq(parsed.classes[0].duplicatesCollapsed, 5, "CLI повторы: схлопнуто 5");

res = runCli(["eval", "shadow-win", "--records", recordsFile, "--min-distinct", "0"]);
eq(res.status, 2, "CLI --min-distinct 0 → exit 2");

res = runCli(["eval", "shadow-win", "--json"]);
eq(res.status, 1, "CLI пустой ledger → exit 1");
parsed = JSON.parse(res.stdout);
eq(parsed.verdict, "insufficient-data", "CLI пустой ledger: insufficient-data");

const outFile = path.join(tempRoot, "report.json");
res = runCli(["eval", "shadow-win", "--records", recordsFile, "--json", "--out", outFile]);
eq(res.status, 0, "CLI --out win → exit 0");
eq(fs.readFileSync(outFile, "utf8").trim(), res.stdout.trim(), "CLI --out файл равен stdout JSON");

res = runCli(["eval", "bogus"]);
eq(res.status, 2, "CLI неизвестная подкоманда eval → exit 2");
assert(res.stderr.includes("shadow-win"), "неизвестная подкоманда перечисляет shadow-win среди доступных");

console.log(process.exitCode ? "FAILURES PRESENT" : "ALL OK");
