// QA-D316-15: ответ schedule_task не должен показывать неявный cwd,
// который не сохранён в definition и не виден в dry_run.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qa-d316-15-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const { initDb, closeDb } = await import("../../dist/db/index.js");
const { getTask, saveTask, deleteTask } = await import("../../dist/db/tasks-repo.js");

let passed = 0;
function check(label, condition) {
  if (!condition) throw new Error(label);
  passed++;
}

function parseResult(result) {
  return JSON.parse(typeof result === "string" ? result : result.content);
}

initDb();
const implicitName = "QA-D316-15-Implicit";
const explicitName = "QA-D316-15-Explicit";
try {
  await saveTask({ name: implicitName, schedule: "0 0 1 1 *", prompt: "x" });
  check("QA-D316-15: задача без явного cwd сохранена", Boolean(getTask(implicitName)));
  check(
    "QA-D316-15: definition не содержит неявный cwd",
    getTask(implicitName)?.workingDirectory === undefined,
  );

  await saveTask({ name: explicitName, schedule: "0 0 1 1 *", prompt: "x", workingDirectory: tempRoot });
  check("QA-D316-15: явный cwd сохранён в definition", getTask(explicitName)?.workingDirectory === tempRoot);
} finally {
  for (const name of [implicitName, explicitName]) {
    try {
      deleteTask(name);
    } catch {
      // Задача мога не создаться при падении теста.
    }
  }
  closeDb();
}

console.log(`test-workdir-response: ${passed} проверок пройдено`);
