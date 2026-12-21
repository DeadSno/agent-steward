// PROD-14: interop с automations хоста — detect/plan/adopt/evidence без
// дублирования расписания. Чистая логика + физика на temp-БД и built CLI.
// Хост остаётся владельцем расписания; секреты из снимка маскируются.
//
// Запуск: node test/unit/test-host-automation-interop.mjs (после npm run build).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-host-automation-"));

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

const interop = await import("../../dist/core/host-automation-interop.js");
const { initDb, closeDb } = await import("../../dist/db/index.js");
const { getTask, listTasks } = await import("../../dist/db/tasks-repo.js");
const { listOverlayBindings } = await import("../../dist/db/automations-overlay-repo.js");
const { recordGateOutcome, listAllGateOutcomes } = await import("../../dist/db/runs-repo.js");

const fixedNow = new Date("2026-12-21T12:00:00.000Z");
const snapshot = {
  now: fixedNow.toISOString(),
  automations: [
    {
      id: "aut_pilot0001",
      name: "CI pilot",
      trigger: { type: "at", at: "2026-12-21T15:00:00.000Z" },
      tz: "Europe/Moscow",
      status: "done",
      runCount: 1,
      lastRunAt: "2026-12-21T14:00:00.000Z",
      lastOutcome: "fired",
      action: { type: "prompt", prompt: "Проверь CI с токеном sk-pilot-secret-123456" },
    },
    {
      id: "aut_pilot0002",
      name: "Nightly shell",
      trigger: { type: "every", every: "10 minutes" },
      tz: "Europe/Moscow",
      status: "active",
      runCount: 3,
      lastOutcome: "fired",
      action: { type: "shell", command: "echo api_key=abcdefghijklmnop > /dev/null" },
    },
  ],
};
const snapshotFile = path.join(tempRoot, "automation-list.json");
fs.writeFileSync(snapshotFile, JSON.stringify(snapshot, null, 2), "utf8");

// --- Чистая логика --------------------------------------------------------
assert(interop.HOST_AUTOMATION_INTEROP_SCHEMA_VERSION === 1, "schemaVersion зафиксирован");

const parsed = interop.parseHostAutomationSnapshot(snapshot);
assert(parsed.ok && parsed.automations.length === 2, "снимок automation.list распарсен");
assert(!JSON.stringify(parsed).includes("sk-pilot-secret-123456"), "секрет prompt маскируется на границе");
assert(!JSON.stringify(parsed).includes("api_key=abcdefghijklmnop"), "секрет shell маскируется на границе");
assert(parsed.ok && parsed.automations[0].trigger === "at" && parsed.automations[1].trigger === "every", "триггеры at/every распознаны");
assert(
  interop.parseHostAutomationSnapshot({ automations: [{ id: "bad", trigger: { type: "wat" }, status: "active" }] }).ok === false,
  "неверный id/триггер → ошибки парсера, не подмена",
);
assert(interop.parseHostAutomationSnapshot({ nope: [] }).ok === false, "не-массив → ошибка");

const pilot = parsed.ok ? parsed.automations[0] : null;
const taskName = interop.adoptedTaskName("aut_pilot0001");
assert(taskName === interop.adoptedTaskName("aut_pilot0001") && taskName.startsWith("hostaut-"), "имя приёмника детерминировано");
assert(!taskName.includes("aut_pilot0001") || !taskName.includes("secret"), "имя приёмника не содержит секрет/id");

const plan = interop.buildAdoptionPlan(pilot, { gateShell: "node -e \"process.exit(0)\"" });
assert(plan.schedule === "" && plan.paused === true, "расписание не дублируется: пустое + пауза");
assert(plan.scheduleOwner === "host" && plan.scheduleDuplicated === false, "владелец расписания — хост");
assert(plan.gate !== null && plan.alreadyAdopted === false, "gate задан, приёмник ещё не создан");
assert(plan.overlay.mode === "shadow" && plan.overlay.owner === "host" && plan.overlay.hostName.length > 0, "overlay-привязка shadow/host детерминирована");
assert(plan.prompt.includes("хоста") && !plan.prompt.includes("sk-pilot-secret"), "промпт объясняет владельца и не несёт секрет");
assert(interop.buildAdoptionPlan(pilot, {}).gate === null, "без gate-shell verified-статус недоступен");
assert(
  interop.buildAdoptionPlan(pilot, { existingTaskNames: [taskName] }).alreadyAdopted === true,
  "дедуп по существующей задаче",
);
assert(
  interop.buildAdoptionPlan(pilot, { existingBindings: [{ hostId: "aut_pilot0001", tombstone: false }] }).alreadyAdopted === true,
  "дедуп по карте overlay",
);

const def = interop.buildAdoptedTaskDefinition(pilot, 'node -e "process.exit(0)"');
assert(def.name === taskName && def.schedule === "" && def.paused === true && def.qualityGate, "definition приёмника: пауза + gate, без расписания");
assert(def.triggerType === undefined && def.worktree === undefined, "definition не регистрирует триггер/планировщик");

const overlayRecord = interop.toOverlayAutomation(pilot);
assert(overlayRecord.trigger.kind === "at" && overlayRecord.action.type === "prompt", "конвертер в порт overlay: at/prompt");
assert(interop.toOverlayAutomation(parsed.automations[1]).trigger.kind === "every", "конвертер: every");
assert(interop.toOverlayAutomation(parsed.automations[1]).trigger.everyMs === 600_000, "every '10 minutes' → 600000 мс");

const outcomes = [
  {
    outcomeKey: `hostaut-${pilot.id}`,
    stepName: "some-other-step",
    verdict: "pass",
    gateType: "npm run build",
    routeReason: "local",
    tokens: 100,
    costUsd: 0.01,
    createdAt: fixedNow.toISOString(),
  },
];
const evidence = interop.findHostAutomationEvidence(pilot, outcomes);
assert(evidence && evidence.verdict === "pass" && evidence.costUsd === 0.01 && evidence.tokens === 100, "ledger-доказательство находится по outcomeKey");
assert(evidence && evidence.taskName === null, "gate_outcomes не имеет taskName — честно null");
assert(interop.findHostAutomationEvidence(pilot, []) === null, "нет ledger-строки — нет выдуманного gate");

const depsPure = {
  now: () => fixedNow,
  listTaskNames: () => [],
  listGateOutcomes: () => [],
};
const reportA = interop.buildHostAutomationInteropReport(depsPure, snapshot, "unit");
const reportB = interop.buildHostAutomationInteropReport(depsPure, snapshot, "unit");
assert(reportA.available && reportA.hostAutomationCount === 2 && reportA.readyCount === 0, "отчёт: 2Automation, gate не задан");
assert(JSON.stringify(reportA) === JSON.stringify(reportB), "отчёт детерминирован при одинаковом now");
const failReport = interop.buildHostAutomationInteropReport(
  { ...depsPure, listTaskNames: () => { throw new Error("db-down"); } },
  snapshot,
  "unit",
);
assert(failReport.available === false && String(failReport.error).includes("db-down"), "fail-soft: ошибка депов → available=false без throw");

// --- Физика: temp-БД + built CLI -----------------------------------------
initDb();
const gateShell = 'node -e "process.exit(0)"';
const runCli = (args) => spawnSync(process.execPath, [path.join(root, "dist", "cli.js"), "host-automation", ...args], {
  cwd: root,
  encoding: "utf8",
  env: { ...process.env },
});

let result = runCli(["detect", "--from", snapshotFile, "--json"]);
assert(result.status === 0, `CLI detect: exit 0 (факт ${result.status})`);
assert(JSON.parse(result.stdout).hostAutomationCount === 2, "CLI detect: снимок прочитан из файла");

result = runCli(["plan", "--from", snapshotFile, "--gate-shell", gateShell, "--json"]);
assert(result.status === 0, `CLI plan: exit 0 (факт ${result.status})`);
const planJson = JSON.parse(result.stdout);
assert(planJson.entries[0].adoption.schedule === "" && planJson.entries[0].adoption.paused === true, "CLI plan: расписание остаётся у хоста");

result = runCli(["detect", "--json"]);
assert(result.status === 2, `CLI detect без --from: exit 2 (факт ${result.status})`);
result = runCli(["bogus", "--from", snapshotFile]);
assert(result.status === 2, `CLI неизвестная подкоманда: exit 2 (факт ${result.status})`);
result = runCli(["plan", "--from", snapshotFile, "--gate-shell", "node -e 'process.exit(0)"]);
assert(result.status === 2, `CLI plan с неверным gate: exit 2 (факт ${result.status})`);
result = runCli(["adopt", "--from", snapshotFile]);
assert(result.status === 2, `CLI adopt без gate: exit 2 (факт ${result.status})`);

result = runCli(["adopt", "--from", snapshotFile, "--gate-shell", gateShell, "--json"]);
assert(result.status === 0, `CLI adopt: exit 0 (факт ${result.status}), stderr=${result.stderr.slice(0, 200)}`);
const adoptJson = JSON.parse(result.stdout);
assert(adoptJson.adoptedCount === 2, "CLI adopt: обе automation приняты");
const saved = getTask(taskName);
assert(saved && saved.schedule === "" && saved.paused === true && saved.qualityGate === gateShell, "definition приёмника персистен в temp-БД без расписания");
assert(saved && !saved.prompt.includes("sk-pilot-secret-123456"), "секрет не попал в сохранённый промпт");
const bindings = listOverlayBindings();
assert(bindings.some((b) => b.hostId === "aut_pilot0001" && b.mode === "shadow" && b.owner === "host"), "overlay-привязка персистена: shadow/host");
assert(listTasks().some((t) => t.name === interop.adoptedTaskName("aut_pilot0002")), "вторая приёмная задача тоже сохранена");

result = runCli(["adopt", "--from", snapshotFile, "--gate-shell", gateShell, "--json"]);
const repeat = JSON.parse(result.stdout);
assert(result.status === 0 && repeat.duplicateCount === 2 && repeat.adoptedCount === 0, "повторный adopt идемпотентен (дубли не создаются)");

recordGateOutcome({
  outcomeKey: `hostaut-aut_pilot0001`,
  stepName: taskName,
  gateType: "npm run build",
  verdict: "pass",
  attemptsToPass: 1,
  firstPass: true,
  tokens: 250,
  costUsd: 0.005,
  createdAt: fixedNow.toISOString(),
});
result = runCli(["evidence", "--from", snapshotFile, "--json"]);
assert(result.status === 0, `CLI evidence: exit 0 (факт ${result.status})`);
const evidenceJson = JSON.parse(result.stdout);
assert(evidenceJson.entries[0].evidence && evidenceJson.entries[0].evidence.verdict === "pass", "CLI evidence: реальный ledger-вердикт виден");
assert(evidenceJson.entries[1].evidence === null, "CLI evidence: без ledger-строки честно null");
assert(listAllGateOutcomes().some((row) => row.outcomeKey === `hostaut-aut_pilot0001`), "gate_outcomes записан в реальную БД");

result = runCli(["detect", "--from", snapshotFile]);
assert(result.status === 0 && result.stdout.includes("Расписание принадлежит хосту"), "CLI human: владельцем расписания назван хост");
closeDb();

console.log(`PROD-14: физическая проверка завершена (temp=${tempRoot})`);
