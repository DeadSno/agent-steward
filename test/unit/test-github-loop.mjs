// PROD-10: GitHub loop (волна B2) — триггеры gh → задача с worktree и gate,
// обратная запись: gate-report из ledger в комментарий и draft PR.
//
// Проверяем:
//  1. каждый из трёх триггеров (issue label, PR review comment, failed CI)
//     создаёт план задачи; все пять причин skip честные (invalid-ref,
//     label-mismatch, no-command, not-failure, self-authored/loop-guard);
//  2. детерминизм имени задачи и dedupKey; промпт маскирует секреты;
//  3. gate-comment = поля ledger дословно, маркер первой строкой; draft PR —
//     только план (draft:true, autoMerge:false), merge-команд нет;
//  4. публикация на mock gh (fake exec): posted/dedup/fail-open без исключений,
//     dry-run не вызывает `gh pr create`;
//  5. Физический CLI: plan exit 0/2, create → duplicate при повторе (loop-guard),
//     задача в БД с worktree=true и без mergeBack; report по ledger → exit 0,
//     без селектора → 2, неизвестный ключ → 1.
// Физический --publish не тестируется: execFile без shell, fake gh.cmd на PATH
// на современном Node/Windows не запустить; публикацию покрывает fake exec.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "../..");
const cli = path.join(root, "dist", "cli.js");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-github-loop-"));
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

const gl = await import("../../dist/core/github-loop.js");
const sink = await import("../../dist/core/github-sink.js");

const REF = "acme/widgets#7";
const ref = sink.parseGithubRef(REF);
assert(ref && ref.owner === "acme" && ref.repo === "widgets" && ref.number === 7, "parseGithubRef: owner/repo#7");

// --- 1. Триггеры создают план; skip-причины честные ---
const evLabel = {
  kind: "issue-label",
  ref: REF,
  label: "agent-steward",
  body: "Сломался билд. TOKEN=supersecretvalue",
};
const p1 = gl.evaluateGithubLoopTrigger(evLabel, {});
eq(p1.action, "create", "issue-label с нужной меткой → create");
eq(p1.task?.worktree, true, "план задачи: worktree=true");
eq(p1.task?.autoMerge, false, "план задачи: autoMerge=false");
assert(typeof p1.dedupKey === "string" && p1.dedupKey.length === 16, "dedupKey: 16 hex");
assert(p1.marker === `<!-- agent-steward:loop:${p1.dedupKey} -->`, "маркер из dedupKey");
assert(p1.task.name.startsWith("ghloop-acme-widgets-7-label-"), "имя задачи: " + p1.task.name);
assert(!p1.task.prompt.includes("supersecretvalue"), "промпт маскирует секрет из тела");
assert(p1.task.prompt.includes(p1.marker), "промпт содержит loop-guard маркер");
eq(p1.draftPr, null, "evaluate не строит draft PR (план — на этапе report)");

const p1Again = gl.evaluateGithubLoopTrigger(evLabel, {});
eq(p1Again.task.name, p1.task.name, "детерминизм имени задачи");
eq(p1Again.dedupKey, p1.dedupKey, "детерминизм dedupKey");

const pMismatch = gl.evaluateGithubLoopTrigger({ ...evLabel, label: "bug" }, {});
eq(pMismatch.action, "skip", "чужая метка → skip");
eq(pMismatch.reason, "label-mismatch", "причина label-mismatch");

const evReview = {
  kind: "pr-review-comment",
  ref: "https://github.com/acme/widgets/pull/7",
  body: "/agent-steward почини падающий тест",
  commentId: "4242",
  authorLogin: "reviewer-dev",
};
const p2 = gl.evaluateGithubLoopTrigger(evReview, {});
eq(p2.action, "create", "pr-review-comment с командой → create");
assert(p2.task.name.includes("review"), "имя задачи review-триггера: " + p2.task.name);

const pNoCommand = gl.evaluateGithubLoopTrigger({ ...evReview, body: "просто комментарий" }, {});
eq(pNoCommand.reason, "no-command", "комментарий без команды → no-command");
const pMidLine = gl.evaluateGithubLoopTrigger({ ...evReview, body: "please /agent-steward fix" }, {});
eq(pMidLine.reason, "no-command", "команда не с начала строки → no-command (строгий loop-guard)");

const evCi = {
  kind: "ci-failure",
  ref: REF,
  checkName: "build",
  checkRunId: "987654",
  conclusion: "failure",
};
const p3 = gl.evaluateGithubLoopTrigger(evCi, {});
eq(p3.action, "create", "failed CI → create");
assert(p3.task.name.includes("ci"), "имя задачи ci-триггера: " + p3.task.name);
const pCiOk = gl.evaluateGithubLoopTrigger({ ...evCi, conclusion: "success" }, {});
eq(pCiOk.reason, "not-failure", "успешный чек → not-failure");

const pBadRef = gl.evaluateGithubLoopTrigger({ kind: "issue-label", ref: "not-a-ref", label: "agent-steward" }, {});
eq(pBadRef.action, "skip", "битый ref → skip");
eq(pBadRef.reason, "invalid-ref", "причина invalid-ref");
eq(pBadRef.ref, null, "invalid-ref: ref=null");

const pSelfLogin = gl.evaluateGithubLoopTrigger(
  { ...evReview, authorLogin: "agent-steward[bot]" },
  { botLogin: "agent-steward[bot]" },
);
eq(pSelfLogin.reason, "self-authored", "свой бот (login) → self-authored");
const pSelfBody = gl.evaluateGithubLoopTrigger(
  { ...evReview, body: "/agent-steward ещё раз\n<!-- agent-steward:loop:deadbeefcafe1234 -->" },
  {},
);
eq(pSelfBody.reason, "self-authored", "свой маркер в теле → self-authored (без зацикливания)");
const pSelfResult = gl.evaluateGithubLoopTrigger(
  { ...evReview, body: "/agent-steward\n<!-- agent-steward:result:abcdef0123456789 -->" },
  {},
);
eq(pSelfResult.reason, "self-authored", "result-маркер в теле → self-authored");

const pGate = gl.evaluateGithubLoopTrigger(evReview, { qualityGate: "npm test" });
eq(pGate.task.qualityGate, "npm test", "qualityGate из конфига проходит в план задачи");
eq(p1.task.qualityGate, undefined, "без конфига qualityGate не выдумывается");

// --- 2. Gate-comment и draft PR план = ledger дословно ---
const gate = {
  outcomeKey: "oc-1",
  runId: "run-1",
  stepName: "quality-gate",
  taskType: "ghloop-acme-widgets-7-label-0123abcd",
  executor: "opencode",
  routeSource: "hybrid",
  routeReason: "local-first",
  gateType: "quality",
  verdict: "pass",
  firstPass: 1,
  modelVersion: "qwen3-test",
  tokens: 12345,
  costUsd: 0.0012,
  gateDurationMs: 4200,
  createdAt: "2026-12-21T10:00:00.000Z",
};
const comment = gl.buildGithubLoopGateComment({ dedupKey: "deadbeefcafe1234", gate });
eq(comment.split("\n")[0], "<!-- agent-steward:loop:deadbeefcafe1234 -->", "gate-comment: маркер первой строкой");
assert(comment.includes("pass"), "gate-comment: verdict из ledger");
assert(comment.includes("qwen3-test"), "gate-comment: modelVersion из ledger");
assert(comment.includes("12345"), "gate-comment: tokens из ledger");
assert(comment.includes("0.0012"), "gate-comment: costUsd из ledger");
assert(comment.includes("4.2"), "gate-comment: gateDurationMs из ledger (4200 мс → 4.2 с)");
assert(comment.includes("local-first"), "gate-comment: routeReason из ledger");

const prPlan = gl.buildGithubLoopDraftPrPlan({ ref, dedupKey: "deadbeefcafe1234", gateComment: comment });
eq(prPlan.branch, "agent-steward/ghloop-7-deadbeef", "draft PR: детерминированная ветка");
eq(prPlan.draft, true, "draft PR: draft=true");
eq(prPlan.autoMerge, false, "draft PR: autoMerge=false");
eq(prPlan.body, comment, "draft PR: тело = gate-report");

// --- 3. Публикация на mock gh (fake exec) ---
function fakeExec(calls, apiBody = "[]") {
  return async (_cmd, args) => {
    calls.push([...args]);
    if (args[0] === "api") return apiBody;
    return "";
  };
}

const callsDry = [];
const rDry = await gl.publishGithubLoopReport({
  ref,
  gate,
  dedupKey: "deadbeefcafe1234",
  exec: fakeExec(callsDry),
});
eq(rDry.posted, true, "mock gh: комментарий опубликован");
eq(rDry.prPublished, false, "без publishPr: PR не публикуется");
eq(rDry.prReason, "dry-run", "prReason=dry-run");
assert(!callsDry.some((args) => args[0] === "pr"), "dry-run: вызовов gh pr нет");

const callsPub = [];
const rPub = await gl.publishGithubLoopReport({
  ref,
  gate,
  dedupKey: "deadbeefcafe1234",
  exec: fakeExec(callsPub),
  publishPr: true,
});
eq(rPub.prPublished, true, "publishPr: draft PR опубликован (mock gh)");
const prCall = callsPub.find((args) => args[0] === "pr");
assert(prCall && prCall.includes("create") && prCall.includes("--draft"), "gh pr create --draft");
assert(!callsPub.some((args) => args.includes("merge")), "merge-команд в вызовах gh нет");

const dupBody = JSON.stringify([{ body: "<!-- agent-steward:loop:deadbeefcafe1234 -->\nстарый отчёт" }]);
const rDup = await gl.publishGithubLoopReport({
  ref,
  gate,
  dedupKey: "deadbeefcafe1234",
  exec: fakeExec([], dupBody),
  publishPr: true,
});
eq(rDup.posted, false, "dedup: существующий маркер → повтор не публикуется");
eq(rDup.reason, "duplicate", "причина duplicate");

const throwingExec = async () => {
  throw new Error("gh: 401 Bad credentials");
};
const rFail = await gl.publishGithubLoopReport({
  ref,
  gate,
  dedupKey: "deadbeefcafe1234",
  exec: throwingExec,
  publishPr: true,
});
eq(rFail.posted, false, "fail-open: отказ gh не бросает исключение");
assert(typeof rFail.reason === "string" && rFail.reason.length > 0, "fail-open: честная причина отказа");
eq(rFail.prPublished, false, "fail-open: PR тоже не опубликован, без исключений");

// --- 4. Физический CLI ---
const { initDb, closeDb } = await import("../../dist/db/index.js");
const runsRepo = await import("../../dist/db/runs-repo.js");
const tasksRepo = await import("../../dist/db/tasks-repo.js");

function runCli(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 120_000 });
}

const planRun = runCli(["github-loop", "plan", "--kind", "issue-label", "--ref", REF, "--label", "agent-steward", "--json"]);
eq(planRun.status, 0, "CLI plan: exit 0");
const planJson = JSON.parse(planRun.stdout);
eq(planJson.action, "create", "CLI plan: action=create");
const taskName = planJson.task.name;

const skipRun = runCli(["github-loop", "plan", "--kind", "issue-label", "--ref", REF, "--label", "bug", "--json"]);
eq(skipRun.status, 0, "CLI plan skip: exit 0");
eq(JSON.parse(skipRun.stdout).reason, "label-mismatch", "CLI plan skip: label-mismatch");

const badRun = runCli(["github-loop", "plan", "--kind", "bogus", "--ref", REF]);
eq(badRun.status, 2, "CLI plan: невалидный kind → exit 2");

const createRun = runCli([
  "github-loop", "create", "--kind", "issue-label", "--ref", REF, "--label", "agent-steward", "--json",
]);
eq(createRun.status, 0, "CLI create: exit 0");
eq(JSON.parse(createRun.stdout).created, true, "CLI create: задача создана");

const dupRun = runCli([
  "github-loop", "create", "--kind", "issue-label", "--ref", REF, "--label", "agent-steward", "--json",
]);
eq(dupRun.status, 0, "CLI create повторно: exit 0");
eq(JSON.parse(dupRun.stdout).reason, "duplicate", "CLI create повторно: duplicate (loop-guard)");

initDb();
const saved = tasksRepo.getTask(taskName);
assert(Boolean(saved), "задача сохранена в БД: " + taskName);
eq(saved?.worktree, true, "задача из GitHub-триггера: worktree=true");
assert(!saved?.mergeBack, "mergeBack НЕ задан (auto-merge запрещён)");
eq(saved?.triggerType, "once", "триггер once");
runsRepo.recordGateOutcome({
  outcomeKey: "prod10-test-oc-1",
  runId: "prod10-run-1",
  taskType: taskName,
  stepName: "quality-gate",
  verdict: "pass",
  firstPass: true,
  gateType: "quality",
  routeReason: "local-first",
  routeSource: "hybrid",
  executor: "opencode",
  modelVersion: "qwen3-test",
  tokens: 777,
  costUsd: 0.0007,
  gateDurationMs: 1500,
});
closeDb();

const repRun = runCli(["github-loop", "report", "--ref", REF, "--outcome-key", "prod10-test-oc-1", "--json"]);
eq(repRun.status, 0, "CLI report: exit 0");
const repJson = JSON.parse(repRun.stdout);
assert(repJson.comment.startsWith("<!-- agent-steward:loop:"), "report: маркер первой строкой");
assert(repJson.comment.includes("pass"), "report: verdict из ledger в комментарии");
assert(repJson.comment.includes("qwen3-test"), "report: modelVersion из ledger");
eq(repJson.published, false, "report без --publish: ничего не публикует");
eq(repJson.draftPr.draft, true, "report: план draft PR присутствует");

const repNoSelector = runCli(["github-loop", "report", "--ref", REF]);
eq(repNoSelector.status, 2, "report без селектора → exit 2");
const repMissing = runCli(["github-loop", "report", "--ref", REF, "--outcome-key", "no-such-key"]);
eq(repMissing.status, 1, "report: неизвестный outcome-key → exit 1");

fs.rmSync(tempRoot, { recursive: true, force: true });
console.log(process.exitCode ? "SOME CHECKS FAILED" : "ALL OK");
