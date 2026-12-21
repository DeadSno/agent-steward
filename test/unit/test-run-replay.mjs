// PROD-15: replay / restore / bisect поверх журнала прогонов.
//
// Проверяем: чистую логику (fake deps: структура replay, lastPassedStep,
// brokenStep по шагу и по гейту, детерминированный replayHash, previousPassedRun,
// отсутствие секретов/output в отчёте, fail-soft) + физику: temp-БД с
// реальными runs/run_steps/gate_outcomes, temp git-репозиторий с checkpoint
// (QW-3), CLI `run replay|bisect|restore` (exit 0/1/2), сухой restore ничего
// не меняет, --apply сначала создаёт pre-restore checkpoint (чужие изменения
// восстанавливаемы), файлы после отката равны checkpoint.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-run-replay-"));

const results = [];
function check(name, cond) {
  results.push({ name, ok: Boolean(cond) });
  console.log(`${cond ? "OK" : "FAIL"}: ${name}`);
}

const dbPath = path.join(tempRoot, "scheduler.db");
process.env.OPENCODE_SCHEDULER_DB = dbPath;
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const { initDb, closeDb } = await import("../../dist/db/index.js");
const runsRepo = await import("../../dist/db/runs-repo.js");
const rr = await import("../../dist/core/run-replay.js");
const wt = await import("../../dist/core/worktree.js");

const git = (cwd, args) =>
  spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30000 });

// --- Чистая логика (fake deps) ----------------------------------------------
check("schemaVersion = 1", rr.RUN_REPLAY_SCHEMA_VERSION === 1);

const fakeRun = {
  id: "run-fake-15",
  taskName: "replay-task",
  status: "failed",
  parentRunId: null,
  workspaceId: null,
  startedAt: "2026-12-21T10:00:00.000Z",
  finishedAt: "2026-12-21T10:10:00.000Z",
  error: "boom",
  metadata: {},
  createdAt: "2026-12-21T10:00:00.000Z",
  updatedAt: "2026-12-21T10:10:00.000Z",
};
const fakeSteps = [
  { id: "s1", runId: "run-fake-15", stepName: "build", position: 0, status: "passed", attempt: 1, idempotencyKey: null, ownerId: null, leaseUntil: null, startedAt: "2026-12-21T10:00:00.000Z", finishedAt: "2026-12-21T10:01:00.000Z", error: null, output: { token: "sk-secret-123" }, metadata: null, createdAt: "", updatedAt: "" },
  { id: "s2", runId: "run-fake-15", stepName: "test", position: 1, status: "failed", attempt: 2, idempotencyKey: null, ownerId: null, leaseUntil: null, startedAt: "2026-12-21T10:01:00.000Z", finishedAt: "2026-12-21T10:03:00.000Z", error: "tests red", output: "SECRET-OUTPUT", metadata: null, createdAt: "", updatedAt: "" },
];
const fakeGates = [
  { id: 1, runId: "run-fake-15", stepName: "build", gateType: "quality", verdict: "pass", executor: "cloud", routeReason: "ok", gateHash: "gh-1", promptHash: "ph-1", tokens: 10, costUsd: 0.01, createdAt: "2026-12-21T10:01:00.000Z", promptSnapshot: "sk-prompt-secret", evidenceSnapshot: null },
];
const fakeDeps = {
  getRun: (id) => (id === fakeRun.id ? fakeRun : undefined),
  listRunSteps: () => fakeSteps,
  listGateOutcomes: () => fakeGates,
  listRuns: () => [
    { ...fakeRun, id: "run-prev-pass", status: "passed", createdAt: "2026-12-20T10:00:00.000Z" },
    fakeRun,
  ],
};

const replay = rr.buildRunReplay(fakeDeps, "run-fake-15");
check("replay available", replay.available === true);
check("replay: 2 шага по позициям", replay.steps.length === 2 && replay.steps[0].position === 0);
check("replay: output заменён хэшем, секрет не виден", replay.steps[0].outputHash && !JSON.stringify(replay).includes("sk-secret-123") && !JSON.stringify(replay).includes("SECRET-OUTPUT"));
check("replay: promptSnapshot не попадает", !JSON.stringify(replay).includes("sk-prompt-secret"));
check("replay: lastPassedStep = build #0", replay.lastPassedStep?.stepName === "build" && replay.lastPassedStep?.position === 0);
check("replay: brokenStep — шаг test", replay.brokenStep?.kind === "step" && replay.brokenStep?.stepName === "test");
check("replay: previousPassedRunId найден", replay.previousPassedRunId === "run-prev-pass");
check("replay: replayHash детерминирован", replay.replayHash === rr.buildRunReplay(fakeDeps, "run-fake-15").replayHash);

const bisect = rr.buildRunBisect(fakeDeps, "run-fake-15");
check("bisect: называет шаг и доказательство", bisect.brokenStep?.evidence?.includes("test"));
check("bisect: человеческий формат без секретов", !rr.formatRunBisectHuman(bisect).includes("sk-"));

const gateOnlyDeps = { ...fakeDeps, listRunSteps: () => fakeSteps.map((s) => ({ ...s, status: s.stepName === "test" ? "passed" : s.status, error: null })) , listGateOutcomes: () => [{ ...fakeGates[0], id: 7, stepName: "test", verdict: "fail" }] };
const gateBisect = rr.buildRunBisect(gateOnlyDeps, "run-fake-15");
check("bisect по гейту: kind=gate, gateId=7", gateBisect.brokenStep?.kind === "gate" && gateBisect.brokenStep?.gateId === 7);

check("неизвестный прогон → available=false", rr.buildRunReplay(fakeDeps, "nope").available === false);
check("пустой runId → available=false", rr.buildRunReplay(fakeDeps, "").available === false);

// --- Физика: temp-БД ---------------------------------------------------------
initDb();
const prevRun = runsRepo.createRun({ taskName: "replay-phys-task", status: "running" });
const prevStep = runsRepo.createStep(prevRun.id, { stepName: "build" });
runsRepo.startStep(prevStep.id);
runsRepo.finishStep(prevStep.id, "passed", { output: { ok: true } });
runsRepo.finishRun(prevRun.id, "passed");

const run = runsRepo.createRun({ taskName: "replay-phys-task", status: "running" });
const st1 = runsRepo.createStep(run.id, { stepName: "build" });
const st2 = runsRepo.createStep(run.id, { stepName: "deploy" });
runsRepo.startStep(st1.id);
runsRepo.finishStep(st1.id, "passed", { output: { note: "sk-leaked-in-output" } });
runsRepo.startStep(st2.id);
runsRepo.finishStep(st2.id, "failed", { error: "deploy exploded" });
runsRepo.recordGateOutcome({
  outcomeKey: "replay-phys-1",
  runId: run.id,
  stepName: "deploy",
  gateType: "quality",
  verdict: "fail",
  gateHash: "gh-phys",
  promptHash: "ph-phys",
});
runsRepo.finishRun(run.id, "failed", { error: "deploy exploded" });

// --- Физика: temp git-репозиторий + checkpoint ------------------------------
const repoDir = path.join(tempRoot, "repo");
fs.mkdirSync(repoDir, { recursive: true });
git(repoDir, ["init", "-q"]);
git(repoDir, ["config", "user.email", "t@example.com"]);
git(repoDir, ["config", "user.name", "Tester"]);
git(repoDir, ["config", "commit.gpgsign", "false"]);
fs.writeFileSync(path.join(repoDir, "code.txt"), "v1\n");
git(repoDir, ["add", "-A"]);
git(repoDir, ["commit", "-qm", "v1"]);

fs.writeFileSync(path.join(repoDir, "code.txt"), "v2-checkpoint\n");
const cp = await wt.createCheckpoint({ repoDir, label: "replay-test", runId: run.id });
check("checkpoint создан (QW-3)", cp.ok === true);
const checkpointId = cp.ok ? cp.checkpoint.id : "";

// «Чужое» изменение после checkpoint: restore не должен терять его безвозвратно.
fs.writeFileSync(path.join(repoDir, "code.txt"), "foreign-change\n");

closeDb();

const cli = (args) =>
  spawnSync(process.execPath, [path.join(root, "dist/cli.js"), ...args], {
    encoding: "utf8",
    cwd: root,
    env: { ...process.env, OPENCODE_SCHEDULER_DB: dbPath },
    timeout: 60000,
  });

// replay без runId → 2; неизвестный → 1; существующий → 0.
const noId = cli(["run", "replay"]);
check(`CLI replay без runId → exit 2 (получено ${noId.status})`, noId.status === 2);
const missing = cli(["run", "replay", "run-no-such", "--json"]);
check("CLI replay missing → exit 1", missing.status === 1);
const okReplay = cli(["run", "replay", run.id, "--json"]);
check(`CLI replay → exit 0 (получено ${okReplay.status})`, okReplay.status === 0);
const replayJson = JSON.parse(okReplay.stdout);
check("CLI replay JSON: шаги и brokenStep", replayJson.steps.length === 2 && replayJson.brokenStep?.stepName === "deploy");
check("CLI replay JSON: lastPassedStep=build", replayJson.lastPassedStep?.stepName === "build");
check("CLI replay JSON: previousPassedRunId", replayJson.previousPassedRunId === prevRun.id);
check("CLI replay: секрет из output не раскрыт", !okReplay.stdout.includes("sk-leaked-in-output"));

const okBisect = cli(["run", "bisect", run.id]);
check("CLI bisect → exit 0, называет шаг deploy", okBisect.status === 0 && okBisect.stdout.includes("deploy"));

// Сухой restore: план, рабочее дерево не тронуто.
const dry = cli(["run", "restore", run.id, "--repo", repoDir, "--json"]);
check(`CLI restore (сухой) → exit 0 (получено ${dry.status})`, dry.status === 0);
const dryJson = JSON.parse(dry.stdout);
check("restore dry: checkpoint резолвится по runId", dryJson.checkpoint?.id === checkpointId);
check("restore dry: applied=false", dryJson.applied === false);
check("restore dry: changedFiles — только имена", Array.isArray(dryJson.changedFiles) && dryJson.changedFiles.includes("code.txt"));
check("restore dry: дерево не изменено", fs.readFileSync(path.join(repoDir, "code.txt"), "utf8") === "foreign-change\n");

// Несуществующий checkpoint → exit 1, дерево не тронуто.
const badCp = cli(["run", "restore", run.id, "--repo", repoDir, "--checkpoint", "deadbeefdeadbeef", "--json"]);
check("CLI restore с чужим checkpointId → exit 1", badCp.status === 1);
check("restore отказ: дерево не изменено", fs.readFileSync(path.join(repoDir, "code.txt"), "utf8") === "foreign-change\n");

// --apply: pre-restore checkpoint создан, дерево = checkpoint, чужое изменение восстанавливаемо.
const applied = cli(["run", "restore", run.id, "--repo", repoDir, "--checkpoint", checkpointId, "--apply", "--json"]);
check(`CLI restore --apply → exit 0 (получено ${applied.status}, ${applied.stderr.slice(0, 200)})`, applied.status === 0);
const appliedJson = JSON.parse(applied.stdout);
check("restore apply: applied=true, pre-restore checkpoint есть", appliedJson.applied === true && Boolean(appliedJson.preRestoreCheckpointId));
const norm = (p) => fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");
check("restore apply: дерево вернулось к checkpoint", norm(path.join(repoDir, "code.txt")) === "v2-checkpoint\n");
check("restore apply: pre-restore checkpoint отличается от целевого", appliedJson.preRestoreCheckpointId !== checkpointId);

// Восстанавливаемость чужого изменения: откат к pre-restore возвращает его.
initDb();
const env = rr.createRunReplayEnvironment();
const back = await rr.planOrExecuteRunRestore(env, { repoDir, checkpointId: appliedJson.preRestoreCheckpointId, apply: true });
check("чужое изменение восстанавливаемо из pre-restore checkpoint", back.applied === true && norm(path.join(repoDir, "code.txt")) === "foreign-change\n");
closeDb();

const failed = results.filter((r) => !r.ok);
console.log(`\nrun-replay: ${results.length - failed.length}/${results.length} проверок пройдено.`);
process.exit(failed.length > 0 ? 1 : 0);
