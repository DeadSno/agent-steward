// PROD-19: run receipt / verify ledger — компактная переносимая квитанция
// прогона для CI/PR/владельца (gate-вердикты, route/reason, cost/tokens,
// timestamp, ссылка на anchor, проверка целостности, экспорт JSON/Markdown,
// без секретов и промптов).
//
// Проверяем: чистую логику (структура квитанции, отсутствие секретов/промптов,
// Markdown-экспорт, fail-soft) + физику: temp-БД, реальный CLI
// `agent-steward run receipt` (exit 0/1/2), якорь + проверка целостности.
// Без реального расхода.
//
// Запуск: node test/unit/test-run-receipt.mjs (после npm run build).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-run-receipt-"));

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

const { initDb, closeDb } = await import("../../dist/db/index.js");
const { createRun, recordGateOutcome, listGateOutcomes, getRun } = await import(
  "../../dist/db/runs-repo.js"
);
const rr = await import("../../dist/core/run-receipt.js");

// --- Чистая логика ----------------------------------------------------------

assert(rr.RUN_RECEIPT_SCHEMA_VERSION === 1, "schemaVersion зафиксирован");

const fakeRun = {
  id: "run-fake-1",
  taskName: "my-task",
  status: "passed",
  parentRunId: null,
  workspaceId: "ws-1",
  startedAt: "2026-12-21T10:00:00.000Z",
  finishedAt: "2026-12-21T10:05:00.000Z",
  error: null,
  metadata: {},
  createdAt: "2026-12-21T10:00:00.000Z",
  updatedAt: "2026-12-21T10:05:00.000Z",
};

const fakeGateRows = [
  {
    id: 1,
    outcomeKey: "ok-1",
    missionId: null,
    runId: "run-fake-1",
    stepId: null,
    stepName: "step-1",
    taskType: "patch",
    triggerKind: "manual",
    executor: "cloud",
    routeSource: "escalated-to:cloud",
    routeReason: "budget-ok",
    gateType: "quality",
    verdict: "pass",
    attemptsToPass: 1,
    firstPass: true,
    evidencePath: null,
    gateHash: "hash-1",
    policyHash: null,
    promptHash: "ph-1",
    modelVersion: "prov/model",
    createdAt: "2026-12-21T10:01:00.000Z",
    rowHash: "rh-1",
    tokens: 100,
    costUsd: 0.01,
    gateDurationMs: 50,
    promptSnapshot: "SECRET prompt text sk-abc123",
    evidenceSnapshot: "SECRET evidence pk-def456",
    featuresSnapshot: null,
  },
  {
    id: 2,
    outcomeKey: "ok-2",
    missionId: null,
    runId: "run-fake-1",
    stepId: null,
    stepName: "step-2",
    taskType: "jira_update_task",
    triggerKind: "schedule",
    executor: "local",
    routeSource: "local",
    routeReason: "local-ok",
    gateType: "quality",
    verdict: "fail",
    attemptsToPass: 2,
    firstPass: false,
    evidencePath: null,
    gateHash: "hash-2",
    policyHash: null,
    promptHash: "ph-2",
    modelVersion: "prov/model",
    createdAt: "2026-12-21T10:02:00.000Z",
    rowHash: "rh-2",
    tokens: 200,
    costUsd: 0.02,
    gateDurationMs: 100,
    promptSnapshot: "SECRET prompt 2 rk-xyz789",
    evidenceSnapshot: null,
    featuresSnapshot: null,
  },
];

const deps = {
  getRun: (id) => (id === "run-fake-1" ? fakeRun : undefined),
  listGateOutcomes: () => fakeGateRows,
  computeGateOutcomeAnchor: rr.computeGateOutcomeAnchor || ((rows) => rows),
  verifyGateOutcomeChain: rr.verifyGateOutcomeChain || ((rows) => ({ ok: true, reason: "whole", length: rows.length, brokenAt: null })),
  verifyGateOutcomeAnchor: rr.verifyGateOutcomeAnchor || ((fp, rows) => ({ ok: true, reason: "anchor ok" })),
  writeGateOutcomeAnchor: rr.writeGateOutcomeAnchor || ((fp, rows) => ({ algorithm: "sha256-chain-v1", count: rows.length, headHash: "hh", anchorHash: "ah", createdAt: "now" })),
};

const receipt = rr.buildRunReceipt(deps, { runId: "run-fake-1" });
assert(receipt.available === true, "доступна квитанция для существующего прогона");
assert(receipt.schemaVersion === 1, "schemaVersion квитанции = 1");
assert(receipt.isReceipt === true, "isReceipt = true");
assert(receipt.runId === "run-fake-1", "runId совпадает");
assert(receipt.run.id === "run-fake-1", "run.id совпадает");
assert(receipt.run.taskName === "my-task", "run.taskName");
assert(receipt.gateOutcomes.length === 2, "две gate outcome записи");

// Секреты не попадают в отчёт: promptSnapshot/evidenceSnapshot исключены,
// stepName/taskType маскируются через safeText (скрываются sk-/pk-/rk-).
for (const g of receipt.gateOutcomes) {
  assert(!g.stepName?.includes("sk-") && !g.stepName?.includes("pk-") && !g.stepName?.includes("rk-"), `stepName без секрета: ${g.stepName}`);
  assert(g.promptSnapshot === undefined, "promptSnapshot не попадает в отчёт");
  assert(g.evidenceSnapshot === undefined, "evidenceSnapshot не попадает в отчёт");
  assert(g.gateHash, "gateHash присутствует (хеш вместо промпта)");
}
assert(receipt.gateOutcomes[0].verdict === "pass", "вердикт pass");
assert(receipt.gateOutcomes[1].verdict === "fail", "вердикт fail");
assert(receipt.summary.gateCount === 2, "summary.gateCount = 2");
assert(receipt.summary.passed === 1, "summary.passed = 1");
assert(receipt.summary.failed === 1, "summary.failed = 1");
assert(receipt.summary.totalTokens === 300, "summary.totalTokens = 300");
assert(receipt.summary.totalCostUsd === 0.03, "summary.totalCostUsd = 0.03");
assert(receipt.summary.distinctExecutors.includes("cloud"), "исполнитель cloud");
assert(receipt.summary.distinctExecutors.includes("local"), "исполнитель local");
assert(receipt.chainVerify.ok === true, "цепочка цела");
assert(receipt.integrity.ok === true, "целостность ок");

// Прогон не найден → available=false, exit1 эквивалент.
const missing = rr.buildRunReceipt(deps, { runId: "run-missing" });
assert(missing.available === false, "неизвестный прогон → available=false");
assert(missing.error && missing.error.includes("не найден"), "ошибка: прогон не найден");

// Пустой runId → fail-soft.
const empty = rr.buildRunReceipt(deps, { runId: "" });
assert(empty.available === false, "пустой runId → available=false");

// Якорь.
const anchorPath = path.join(tempRoot, "receipt-anchor.json");
const receiptWithAnchor = rr.buildRunReceipt(deps, { runId: "run-fake-1", anchorPath });
assert(receiptWithAnchor.anchor !== undefined, "якорь построен");
assert(receiptWithAnchor.anchor.filePath === anchorPath, "путь якоря");
assert(receiptWithAnchor.anchor.anchorHash, "anchorHash");
assert(receiptWithAnchor.anchorVerify !== undefined, "проверка якоря выполнена");
assert(receiptWithAnchor.anchorVerify.ok === true, "якорь совпадает");

// Markdown-экспорт без секретов.
const md = rr.buildRunReceiptMarkdown(receipt);
assert(md.includes("Квитанция прогона run-fake-1"), "Markdown: заголовок");
assert(md.includes("my-task"), "Markdown: taskName");
assert(md.includes("pass"), "Markdown: verdict pass");
assert(md.includes("fail"), "Markdown: verdict fail");
assert(!md.includes("sk-abc123") && !md.includes("pk-def456") && !md.includes("rk-xyz789"), "Markdown: секреты не раскрыты");
assert(!md.includes("SECRET prompt"), "Markdown: текст промпта не раскрыт");

// --- Физика: temp-БД + built CLI ------------------------------------------

initDb();

const run = createRun({ taskName: "receipt-phys-task", workspaceId: "ws-receipt", status: "running" });
assert(run.id && typeof run.id === "string" && run.id.length > 0, "создан прогон через createRun");

recordGateOutcome({
  outcomeKey: "phys-1",
  runId: run.id,
  stepName: "build",
  taskType: "patch",
  executor: "cloud",
  routeSource: "escalated-to:cloud",
  routeReason: "budget-ok",
  gateType: "quality",
  verdict: "pass",
  attemptsToPass: 1,
  firstPass: true,
  gateHash: "gh-1",
  promptHash: "ph-1",
  tokens: 100,
  costUsd: 0.01,
  gateDurationMs: 50,
});
recordGateOutcome({
  outcomeKey: "phys-2",
  runId: run.id,
  stepName: "deploy",
  taskType: "jira_update_task",
  executor: "local",
  routeSource: "local",
  routeReason: "local-ok",
  gateType: "quality",
  verdict: "fail",
  attemptsToPass: 3,
  firstPass: false,
  gateHash: "gh-2",
  promptHash: "ph-2",
  tokens: 50,
  costUsd: 0.02,
  gateDurationMs: 120,
});

const cli = (args) =>
  spawnSync(process.execPath, [path.join(root, "dist/cli.js"), ...args], {
    encoding: "utf8",
    cwd: root,
    env: { ...process.env, OPENCODE_SCHEDULER_DB: dbPath },
    timeout: 30000,
  });

// Закрываем соединение с БД перед запуском CLI-подпроцесса, иначе на Windows
// файл БД остаётся заблокированным (WAL) и CLI зависает.
closeDb();

// run receipt без runId → exit 2.
const noId = cli(["run", "receipt"]);
assert(noId.status === 2, `CLI run receipt без runId → exit 2 (получено ${noId.status})`);

// run receipt несуществующий → exit 1.
const missingRun = cli(["run", "receipt", "run-no-such-id", "--json"]);
assert(missingRun.status === 1, `CLI run receipt missing → exit 1 (получено ${missingRun.status})`);
const missingJson = JSON.parse(missingRun.stdout);
assert(missingJson.available === false, "JSON: несуществующий прогон → available=false");

// run receipt существующий → exit 0, JSON.
const ok = cli(["run", "receipt", run.id, "--json"]);
assert(ok.status === 0, `CLI run receipt → exit 0 (получено ${ok.status}, stderr: ${ok.stderr.slice(0,200)})`);
const okJson = JSON.parse(ok.stdout);
assert(okJson.schemaVersion === 1, "JSON: schemaVersion = 1");
assert(okJson.available === true, "JSON: available = true");
assert(okJson.run.id === run.id, "JSON: run.id");
assert(okJson.run.taskName === "receipt-phys-task", "JSON: taskName");
assert(okJson.gateOutcomes.length === 2, "JSON: 2 gate outcomes");
assert(okJson.summary.passed === 1 && okJson.summary.failed === 1, "JSON: passed/failed");
assert(!ok.stdout.includes("sk-") && !ok.stdout.includes("pk-") && !ok.stdout.includes("rk-"), "JSON stdout: секреты не раскрыты");

// run receipt с --verify и --anchor → якорь + проверка целостности, exit 0.
const verified = cli(["run", "receipt", run.id, "--verify", "--anchor", anchorPath, "--json"]);
assert(verified.status === 0, `CLI run receipt --verify --anchor → exit 0 (получено ${verified.status})`);
const verifiedJson = JSON.parse(verified.stdout);
assert(verifiedJson.anchor !== undefined, "JSON: anchor присутствует");
assert(verifiedJson.anchorVerify !== undefined && verifiedJson.anchorVerify.ok === true, "JSON: anchorVerify.ok");
assert(verifiedJson.integrity.ok === true, "JSON: integrity.ok");
assert(fs.existsSync(anchorPath), "файл якоря создан");

// run receipt --markdown → текст, без секретов.
const mdCli = cli(["run", "receipt", run.id, "--markdown"]);
assert(mdCli.status === 0, `CLI run receipt --markdown → exit 0`);
assert(mdCli.stdout.includes("Квитанция прогона"), "Markdown CLI: заголовок");
assert(!mdCli.stdout.includes("sk-") && !mdCli.stdout.includes("pk-"), "Markdown CLI: секреты не раскрыты");

// run receipt несуществующий с --markdown → exit 1.
const missingMd = cli(["run", "receipt", "run-nope", "--markdown"]);
assert(missingMd.status === 1, `CLI run receipt missing --markdown → exit 1`);

// Целостность цепочки проверяется через JSON-квитанцию ( chainVerify.ok ).
assert(okJson.chainVerify.ok === true, "цепочка gate_outcomes цела (через квитанцию)");

closeDb();

// Удаление временной директории.
try {
  fs.rmSync(tempRoot, { recursive: true, force: true });
} catch {}

console.log("run-receipt: физическая проверка завершена");
