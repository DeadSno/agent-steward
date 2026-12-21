// PROD-8: Eval/regression suite — eval add/list/promote/run/compare (волна B2).
//
// Проверяем:
//  1. Нормализацию кейсов (строка-гейт, GateSpec, legacy qualityGate, ошибки);
//  2. Хранилище: round-trip, сортировку, дедупликацию, legacy bare-array;
//  3. promoteFailedRuns: failed→regression, ожидание pass, идемпотентность;
//  4. Сводку записей: passRate, null-cost, p95 nearest-rank, distinct tasks;
//  5. evaluateEvalCases: shell/assertions/records, провал assertions перебивает pass;
//  6. Отчёт прогона: знаменатель/дата/детерминизм; compare: регрессии и пороги;
//  7. Физический CLI: add/list/promote/run/compare, exit-коды 0/1/2.
//
// Запуск: node test/unit/test-eval-suite.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "../..");
const cli = path.join(root, "dist", "cli.js");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-eval-suite-"));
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

const {
  EVAL_SUITE_SCHEMA_VERSION,
  EVAL_REPORT_FORMAT,
  normalizeEvalCase,
  emptyEvalCaseStore,
  parseEvalCaseStore,
  serializeEvalCaseStore,
  addEvalCase,
  promoteFailedRuns,
  summarizeEvalRecords,
  evaluateEvalCases,
  buildEvalRunReport,
  compareEvalReports,
  parseEvalRunReport,
} = await import("../../dist/core/eval-suite.js");

const NOW = "2026-12-21T10:00:00.000Z";

// --- 1. Нормализация кейса -------------------------------------------------
const stringCase = normalizeEvalCase({ title: "Сборка зелёная", gate: "npm test" }, { nowIso: NOW });
assert(stringCase.ok, "кейс со строковым гейтом нормализуется");
eq(stringCase.evalCase.gate.shell, "npm test", "строка → gate.shell");
eq(stringCase.evalCase.expected, "pass", "ожидание по умолчанию pass");
eq(stringCase.evalCase.origin, "manual", "origin по умолчанию manual");
assert(/^eval-[0-9a-f]{12}$/.test(stringCase.evalCase.id), "авто-id стабильного формата");
const objectCase = normalizeEvalCase({
  title: "Проверка отчёта",
  gate: { shell: "node check.mjs", assertions: { answerContains: ["готово"] } },
  expected: "fail",
  tags: ["b", "a", "b"],
}, { nowIso: NOW });
assert(objectCase.ok, "кейс с GateSpec нормализуется");
eq(objectCase.evalCase.expected, "fail", "expected fail сохранён");
eq(JSON.stringify(objectCase.evalCase.tags), JSON.stringify(["a", "b"]), "теги дедуплируются и сортируются");
const legacyCase = normalizeEvalCase({ title: "Старый", qualityGate: "make test" }, { nowIso: NOW });
assert(legacyCase.ok, "legacy qualityGate принят");
eq(legacyCase.evalCase.gate.shell, "make test", "legacy qualityGate → gate.shell");
assert(!normalizeEvalCase({ title: "x", unknown: 1 }).ok, "неизвестный ключ отклоняется");
assert(!normalizeEvalCase({ title: "x", expected: "maybe" }).ok, "плохой expected отклоняется");
assert(!normalizeEvalCase({ title: "x", origin: "robot" }).ok, "плохой origin отклоняется");
assert(!normalizeEvalCase({ title: "x", gate: { hard: true } }).ok, "невалидный gate отклоняется");
const fixedId = normalizeEvalCase({ id: "case.custom", title: "x" }, { nowIso: NOW });
eq(fixedId.evalCase.id, "case.custom", "явный id сохранён");
eq(
  normalizeEvalCase({ title: "x" }, { nowIso: NOW }).evalCase.id,
  normalizeEvalCase({ title: "x" }, { nowIso: "2026-12-22T00:00:00Z" }).evalCase.id,
  "авто-id не зависит от времени",
);

// --- 2. Хранилище ----------------------------------------------------------
let store = emptyEvalCaseStore();
eq(store.schemaVersion, EVAL_SUITE_SCHEMA_VERSION, "версия хранилища = 1");
store = addEvalCase(store, stringCase.evalCase).store;
const dup = addEvalCase(store, stringCase.evalCase);
eq(dup.added, false, "повтор kейса не добавляется");
store = addEvalCase(store, objectCase.evalCase).store;
const serialized = serializeEvalCaseStore(store);
const parsed = parseEvalCaseStore(JSON.parse(serialized));
assert(parsed.ok, "сериализованное хранилище разбирается");
eq(parsed.store.cases.length, 2, "round-trip сохраняет оба кейса");
eq(serializeEvalCaseStore(parsed.store), serialized, "сериализация детерминирована");
const ids = parsed.store.cases.map((c) => c.id);
eq(JSON.stringify(ids), JSON.stringify([...ids].sort()), "кейсы отсортированы по id");
assert(!parseEvalCaseStore({ ...store, cases: [stringCase.evalCase, stringCase.evalCase] }).ok, "дубли id — ошибка");
const bare = parseEvalCaseStore([stringCase.evalCase]);
assert(bare.ok && bare.store.cases.length === 1, "legacy bare-array принят");

// --- 3. promoteFailedRuns --------------------------------------------------
const failedRows = [
  {
    outcomeKey: "o2",
    runId: "run-2",
    gateHash: "h2",
    gateType: "npm test",
    verdict: "fail",
    stepName: "ci",
    taskType: "build",
    modelVersion: "opencode/model",
    createdAt: "2026-12-20T10:00:00Z",
  },
  {
    outcomeKey: "o1",
    runId: "run-1",
    gateHash: "h1",
    gateType: "custom-key",
    verdict: "partial",
    stepName: null,
    taskType: "patch",
    createdAt: "2026-12-19T10:00:00Z",
  },
  { outcomeKey: "o3", runId: "run-3", verdict: "pass", createdAt: "2026-12-21T10:00:00Z" },
];
const promoted = promoteFailedRuns(emptyEvalCaseStore(), failedRows);
eq(promoted.added.length, 2, "failed/partial → два regression-кейса");
eq(promoted.considered, 3, "рассмотрено три строки");
const regr = promoted.added.find((c) => c.gate?.shell === "npm test");
const nonShell = promoted.added.find((c) => c.sourceGateType === "custom-key");
assert(/^regr-[0-9a-f]{12}$/.test(regr.id), "regression-id стабильного формата");
eq(regr.expected, "pass", "regression ожидает pass");
eq(regr.origin, "failed-run", "origin failed-run");
assert(regr.gate && regr.gate.shell === "npm test", "исполняемый gateType → shell");
assert(nonShell !== undefined, "не-shell gateType сохранён как sourceGateType");
assert(!nonShell.gate || !nonShell.gate.shell, "не-shell gateType не становится shell");
eq(promoteFailedRuns(promoted.store, failedRows).added.length, 0, "повторный promote идемпотентен");

// --- 4. summarizeEvalRecords ----------------------------------------------
const attempt = (over) => ({
  schemaVersion: "1",
  recordedAt: NOW,
  taskId: "t1",
  taskClass: "patch",
  language: "typescript",
  arm: "router",
  attemptIndex: 1,
  harness: "opencode",
  providerId: null,
  model: "m1",
  promptHash: "p1",
  verdict: "pass",
  gatePassed: true,
  gateExitCode: 0,
  gateDurationMs: 100,
  durationMs: 100,
  tokensIn: 10,
  tokensOut: 5,
  totalTokens: 15,
  costUsd: 0.01,
  costSource: "reported",
  firstPass: true,
  escalationReason: "none",
  worktreePath: null,
  worktreeIsolated: false,
  error: null,
  ...over,
});
const records = [
  attempt({}),
  attempt({ taskId: "t2", verdict: "fail", gatePassed: false, costUsd: 0.03, durationMs: 300 }),
  attempt({ taskId: "t3", costUsd: null, costSource: "unknown", durationMs: 200 }),
];
const groups = summarizeEvalRecords(records);
eq(groups.length, 1, "одна группа arm|model");
eq(groups[0].distinctTasks, 3, "три Various taskId");
eq(groups[0].passRate, 0.666667, "passRate с округлением до 6 знаков");
eq(groups[0].totalCostUsd, null, "неизвестная цена → null, а не $0");
eq(groups[0].costUnknownAttempts, 1, "учтено одна попытка с неизвестной ценой");
eq(groups[0].p95DurationMs, 300, "p95 nearest-rank для трёх значений");

// --- 5. evaluateEvalCases --------------------------------------------------
const shellCase = normalizeEvalCase({ id: "s-pass", title: "g", gate: "npm test" }, { nowIso: NOW }).evalCase;
const assertCase = normalizeEvalCase({
  id: "a-file",
  title: "a",
  gate: { assertions: { filesExist: ["out/report.md"] } },
}, { nowIso: NOW }).evalCase;
const bothRes = await evaluateEvalCases([shellCase, assertCase], {
  execGate: async () => ({ exitCode: 0, durationMs: 5 }),
  existsSync: (p) => p.replace(/\\/g, "/").endsWith("out/report.md"),
  cwd: tempRoot,
});
const shellRes = bothRes.find((r) => r.id === "s-pass");
const assertRes = bothRes.find((r) => r.id === "a-file");
eq(shellRes.actual, "pass", "exit 0 → pass");
eq(shellRes.source, "gate-exec", "источник gate-exec");
eq(assertRes.actual, "pass", "assertions по инжектированной ФС → pass");
const flipCase = normalizeEvalCase({
  id: "f-flip",
  title: "f",
  gate: { shell: "node ok", assertions: { filesExist: ["out/report.md"] } },
}, { nowIso: NOW }).evalCase;
const flipped = await evaluateEvalCases([flipCase], {
  execGate: async () => ({ exitCode: 0, durationMs: 1 }),
  existsSync: () => false,
  cwd: tempRoot,
});
eq(flipped[0].actual, "fail", "провал assertions перебивает shell-pass");
const noEvidence = await evaluateEvalCases([shellCase], { cwd: tempRoot });
eq(noEvidence[0].actual, null, "без execGate и записей actual=null");
eq(noEvidence[0].ok, false, "нет доказательств — кейс не пройден");
const byTask = await evaluateEvalCases([shellCase], {
  records: [attempt({ taskId: "s-pass", verdict: "fail", gatePassed: false })],
  cwd: tempRoot,
});
eq(byTask[0].actual, "fail", "записи по taskId дают вердикт");
eq(byTask[0].source, "records", "источник records");

// --- 6. Отчёт и сравнение --------------------------------------------------
const report = buildEvalRunReport({
  cases: [shellRes, assertRes, flipped[0]],
  records,
  generatedAt: NOW,
});
eq(report.schemaVersion, EVAL_SUITE_SCHEMA_VERSION, "версия отчёта = 1");
eq(report.format, EVAL_REPORT_FORMAT, "формат отчёта");
eq(report.generatedAt, NOW, "дата в отчёте");
eq(report.denominator.cases, 3, "знаменатель: число кейсов");
eq(report.denominator.records, 3, "знаменатель: число записей");
eq(report.denominator.distinctTasks, 3, "знаменатель:各种 tasks");
eq(report.verdict, "fail", "один проваленный кейс → verdict fail");
const reportAgain = buildEvalRunReport({
  cases: [shellRes, assertRes, flipped[0]],
  records,
  generatedAt: NOW,
});
eq(JSON.stringify(reportAgain), JSON.stringify(report), "отчёт воспроизводим");
const parsedReport = parseEvalRunReport(JSON.parse(JSON.stringify(report)));
assert(parsedReport.ok, "отчёт разбирается для compare");
const baseline = { ...report, verdict: "pass", cases: report.cases.map((c) => ({ ...c, ok: true, actual: c.expected })) };
const worse = compareEvalReports(baseline, report, { maxPassRateDrop: 0.5 }, NOW);
assert(!worse.ok, "compare ловит регрессию вердикта кейса");
assert(worse.regressions.some((r) => r.metric === "case-verdict"), "есть regression case-verdict");
const same = compareEvalReports(baseline, baseline, {}, NOW);
eq(same.ok, true, "идентичные отчёты — без регрессий");
const costBase = {
  ...baseline,
  groups: [{ key: "router|m1", arm: "router", model: "m1", attempts: 2, distinctTasks: 2, passedAttempts: 2, passRate: 1, totalCostUsd: 1, costUnknownAttempts: 0, p95DurationMs: 100 }],
};
const costNow = {
  ...report,
  groups: [{ ...costBase.groups[0], totalCostUsd: 2 }],
};
const costCmp = compareEvalReports(costBase, costNow, { maxCostRiseRatio: 0.5 }, NOW);
assert(!costCmp.ok && costCmp.regressions.some((r) => r.metric === "totalCostUsd"), "compare ловит рост цены");
const dropCmp = compareEvalReports(
  { ...baseline, groups: [{ ...costBase.groups[0], passRate: 1 }] },
  { ...report, groups: [{ ...costBase.groups[0], passRate: 0.7 }] },
  { maxPassRateDrop: 0.2 },
  NOW,
);
assert(!dropCmp.ok && dropCmp.regressions.some((r) => r.metric === "passRate"), "compare ловит падение passRate");

// --- 7. Физический CLI -----------------------------------------------------
const evalCli = (args) => spawnSync(process.execPath, [cli, "eval", ...args], {
  cwd: root,
  encoding: "utf8",
  env: { ...process.env, OPENCODE_SCHEDULER_DB: path.join(tempRoot, "cli.db"), OPENCODE_SCHEDULER_HOME: tempRoot },
  timeout: 60000,
});
const storeFile = path.join(tempRoot, "cases.json");
const jsonOf = (r) => JSON.parse(r.stdout.slice(r.stdout.indexOf("{")));
const add = evalCli(["add", "--title", "CLI зелёный", "--gate", "node -e \"process.exit(0)\"", "--file", storeFile, "--json"]);
eq(add.status, 0, "CLI eval add: exit 0");
const addedId = jsonOf(add).case.id;
const dupeAdd = evalCli(["add", "--title", "CLI зелёный", "--gate", "node -e \"process.exit(0)\"", "--file", storeFile, "--json"]);
eq(dupeAdd.status, 0, "CLI eval add дубля: exit 0");
eq(jsonOf(dupeAdd).added, false, "CLI eval add дубля: added=false");
const list = evalCli(["list", "--file", storeFile, "--json"]);
eq(list.status, 0, "CLI eval list: exit 0");
assert(list.stdout.includes(addedId), "CLI eval list показывает id");
eq(evalCli(["add", "--file", storeFile]).status, 2, "CLI add без --title: exit 2");
eq(evalCli(["add", "--title", "x", "--expect", "maybe", "--file", storeFile]).status, 2, "CLI add с плохим --expect: exit 2");
eq(evalCli(["bogus"]).status, 2, "CLI eval с неизвестной командой: exit 2");
const runPass = evalCli(["run", "--file", storeFile, "--execute", "--dir", tempRoot, "--json", "--out", path.join(tempRoot, "pass.json")]);
eq(runPass.status, 0, "CLI eval run (зелёный gate): exit 0");
eq(jsonOf(runPass).verdict, "pass", "CLI run verdict pass");
eq(jsonOf(runPass).denominator.cases, 1, "CLI run знаменатель");
assert(fs.existsSync(path.join(tempRoot, "pass.json")), "CLI run --out пишет артефакт");
const failStore = path.join(tempRoot, "fail-cases.json");
eq(evalCli(["add", "--title", "CLI красный", "--gate", "node -e \"process.exit(1)\"", "--file", failStore, "--json"]).status, 0, "CLI add красного кейса: exit 0");
const runFail = evalCli(["run", "--file", failStore, "--execute", "--dir", tempRoot, "--json"]);
eq(runFail.status, 1, "CLI eval run (красный gate): exit 1");
eq(jsonOf(runFail).verdict, "fail", "CLI run verdict fail");
const badDir = evalCli(["run", "--file", storeFile, "--dir", path.join(tempRoot, "nope"), "--json"]);
eq(badDir.status, 2, "CLI run с несуществующим --dir: exit 2");

// promote: сидим реальную failed gate_outcome в отдельном процессе.
const asFileUrl = (p) => "file:///" + p.replace(/\\/g, "/");
const seedScript = `
import { initDb, closeDb } from ${JSON.stringify(asFileUrl(path.join(root, "dist", "db", "index.js")))};
import { recordGateOutcome } from ${JSON.stringify(asFileUrl(path.join(root, "dist", "db", "runs-repo.js")))};
initDb();
recordGateOutcome({ outcomeKey: "eval-seed-1", runId: "eval-run-1", stepName: "ci", taskType: "build", gateType: "npm test", verdict: "fail", modelVersion: "m1", createdAt: new Date().toISOString() });
recordGateOutcome({ outcomeKey: "eval-seed-2", runId: "eval-run-2", stepName: "ci", taskType: "build", gateType: "npm test", verdict: "pass", createdAt: new Date().toISOString() });
closeDb();
`;
const seedFile = path.join(tempRoot, "seed.mjs");
fs.writeFileSync(seedFile, seedScript);
const seeded = spawnSync(process.execPath, [seedFile], {
  cwd: root,
  encoding: "utf8",
  env: { ...process.env, OPENCODE_SCHEDULER_DB: path.join(tempRoot, "cli.db"), OPENCODE_SCHEDULER_HOME: tempRoot },
  timeout: 60000,
});
eq(seeded.status, 0, "seed gate_outcomes: exit 0");
if (seeded.status !== 0) console.error(seeded.stderr);
const promoteStore = path.join(tempRoot, "promote.json");
const promote = evalCli(["promote", "--file", promoteStore, "--json"]);
eq(promote.status, 0, "CLI eval promote: exit 0");
assert(jsonOf(promote).promoted.length >= 1, "promote нашёл failed-строку");
const promoteAgain = evalCli(["promote", "--file", promoteStore, "--json"]);
eq(jsonOf(promoteAgain).promoted.length, 0, "повторный promote не добавляет кейсы");

const baselineFile = path.join(tempRoot, "pass.json");
const currentFile = path.join(tempRoot, "current.json");
eq(evalCli(["run", "--file", failStore, "--execute", "--dir", tempRoot, "--json", "--out", currentFile]).status, 1, "CLI runcurrent: exit 1");
const compare = evalCli(["compare", "--baseline", baselineFile, "--current", currentFile, "--json"]);
eq(compare.status, 1, "CLI eval compare (регрессия): exit 1");
assert(jsonOf(compare).regressions.length > 0, "compare перечислил регрессии");
const compareSame = evalCli(["compare", "--baseline", baselineFile, "--current", baselineFile, "--json"]);
eq(compareSame.status, 0, "CLI eval compare (одинаковые): exit 0");
eq(evalCli(["compare", "--baseline", "nope.json", "--current", baselineFile]).status, 2, "CLI compare без файла: exit 2");
eq(evalCli(["compare", "--current", baselineFile]).status, 2, "CLI compare без --baseline: exit 2");

console.log(
  process.exitCode
    ? "FAIL: PROD-8 eval suite — есть проваленные проверки"
    : "RESULT: PASS — Eval/regression suite, promote, CI-сравнение и CLI работают офлайн; агенты не запускаются.",
);
