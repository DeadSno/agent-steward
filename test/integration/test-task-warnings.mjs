// ST-128.4/128.7/128.9: предупреждения taskCreationWarnings и причина EBUSY.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "task-warnings-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const pluginDir = path.join(tempRoot, "opencode", "windows-scheduler");
fs.mkdirSync(path.join(pluginDir, "wrappers"), { recursive: true });

const { initDb, closeDb } = await import("../../dist/db/index.js");
const { taskCreationWarnings, prepareFilesError } = await import("../../dist/core/task-warnings.js");
const { WRAPPER_TEMPLATE_ID } = await import("../../dist/core/ps-wrapper.js");
const { sanitizeName } = await import("../../dist/types.js");

let failed = 0;
const check = (name, cond) => {
  console.log(`${cond ? "OK  " : "FAIL"} ${name}`);
  if (!cond) failed += 1;
};

initDb();

// ST-128.7: worktree:false при maxConcurrent>1 даёт предупреждение PL-106.
fs.writeFileSync(path.join(pluginDir, "settings.json"), JSON.stringify({ maxConcurrent: 2 }), "utf8");
const parallelWarnings = await taskCreationWarnings("Worktree Probe", false);
check(
  "ST-128.7: worktree:false + maxConcurrent=2 → PL-106",
  parallelWarnings.some((w) => w.includes("PL-106")),
);
fs.writeFileSync(path.join(pluginDir, "settings.json"), JSON.stringify({ maxConcurrent: 1 }), "utf8");
check(
  "ST-128.7: worktree:false + maxConcurrent=1 → без PL-106",
  !(await taskCreationWarnings("Worktree Probe", false)).some((w) => w.includes("PL-106")),
);

// ST-128.9: устаревший sidecar-отпечаток виден сразу после update_task.
const stampPath = path.join(pluginDir, "wrappers", `run-${sanitizeName("Wrapper Probe")}.cmd.stamp`);
fs.writeFileSync(stampPath, "stale-template", "utf8");
check(
  "ST-128.9: старый stamp → предупреждение",
  (await taskCreationWarnings("Wrapper Probe", undefined)).some((w) => w.includes("ST-128.9")),
);
fs.writeFileSync(stampPath, WRAPPER_TEMPLATE_ID, "utf8");
check(
  "ST-128.9: актуальный stamp → без предупреждения",
  !(await taskCreationWarnings("Wrapper Probe", undefined)).some((w) => w.includes("ST-128.9")),
);

// ST-128.4: EBUSY на логе объясняется понятной причиной.
const busy = Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
const busyMessage = prepareFilesError(busy, "C:\\logs\\probe.log", "C:\\locks\\probe.lock");
check(
  "ST-128.4: EBUSY → подсказка про lock и get_task_logs",
  busyMessage.includes("ST-128.4") &&
    busyMessage.includes("probe.log") &&
    busyMessage.includes("probe.lock") &&
    busyMessage.includes("get_task_logs"),
);
const plain = prepareFilesError(new Error("permission denied in config"), "log", "lock");
check("ST-128.4: не-EBUSY → штатное сообщение prepareFiles", !plain.includes("ST-128.4"));

closeDb();
console.log(failed === 0 ? "\nTask warnings: OK" : `\nTask warnings: ${failed} failed`);
if (failed > 0) process.exitCode = 1;
