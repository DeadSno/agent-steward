// Тесты ST-126.1: единое поле ближайшего запуска (nextRunAt) в представлении
// задачи list_tasks/get_tasks. Хелпер computeTaskNextRun вынесен из
// src/index.ts в dist/core/cron.js без изменения логики.
// Запуск: node test/integration/test-task-next-run.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sched-next-run-test-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");
delete process.env.AGENT_STEWARD_CHILD_RUN;
process.env.AGENT_STEWARD_TOOL_PROFILE = "all"; // SCOPE-2: list_tasks в admin-профиле, не в core

const { computeTaskNextRun, taskViewNextRun } = await import("../../dist/core/cron.js");
const { initDb, closeDb } = await import("../../dist/db/index.js");
const { saveTask } = await import("../../dist/db/tasks-repo.js");

let passed = 0;
let failed = 0;

function check(label, condition) {
  if (condition) {
    passed++;
    return;
  }
  failed++;
  console.log(`  FAIL: ${label}`);
}

function section(title) {
  console.log(`\n## ${title}`);
}

// ST-142.4: plugin.setup() возвращает shutdown-handler и стартует дашборд;
// без его вызова процесс не завершается на свободном порту 3782 (CI-таймаут 900 с).
let shutdown;

try {
  // --- A. computeTaskNextRun / taskViewNextRun (unit) ---
  section("A. computeTaskNextRun: once/cron/paused");

  const now = new Date("2026-12-11T10:00:00.000Z");
  const futureRunAt = "2026-12-12T15:30:00.000Z";
  const pastRunAt = "2026-12-01T08:00:00.000Z";

  check(
    "once future -> ISO(runAt)",
    computeTaskNextRun({ triggerType: "once", schedule: "", runAt: futureRunAt }, { now }) ===
      futureRunAt
  );
  check(
    "once past -> ISO(runAt) (legacy-зеркало nextRun; просрочку показывает stale)",
    computeTaskNextRun({ triggerType: "once", schedule: "", runAt: pastRunAt }, { now }) ===
      pastRunAt
  );
  check(
    "once без runAt -> null",
    computeTaskNextRun({ triggerType: "once", schedule: "" }, { now }) === null
  );
  check(
    "once с невалидным runAt -> null",
    computeTaskNextRun({ triggerType: "once", schedule: "", runAt: "not-a-date" }, { now }) === null
  );
  check(
    "paused:true -> null даже для once",
    computeTaskNextRun(
      { triggerType: "once", schedule: "", runAt: futureRunAt },
      { now, paused: true }
    ) === null
  );
  check(
    "pausedUntil в будущем -> null",
    computeTaskNextRun(
      { triggerType: "once", schedule: "", runAt: futureRunAt, pausedUntil: "2026-12-20T00:00:00.000Z" },
      { now }
    ) === null
  );
  check(
    "pausedUntil в прошлом -> вычисляется",
    computeTaskNextRun(
      { triggerType: "once", schedule: "", runAt: futureRunAt, pausedUntil: "2026-12-01T00:00:00.000Z" },
      { now }
    ) === futureRunAt
  );
  check(
    "cron 0 9 * * * (UTC, now=10:00Z) -> 2026-12-12T09:00:00.000Z",
    computeTaskNextRun(
      { triggerType: "cron", schedule: "0 9 * * *", timezone: "UTC", windowPolicy: "run" },
      { now }
    ) === "2026-12-12T09:00:00.000Z"
  );
  check(
    "невалидный cron -> null (без бросания)",
    computeTaskNextRun({ triggerType: "cron", schedule: "definitely not cron" }, { now }) === null
  );
  check(
    "cron без schedule -> null",
    computeTaskNextRun({ triggerType: "cron", schedule: "" }, { now }) === null
  );
  for (const triggerType of ["file", "git", "mcp-event"]) {
    check(
      `${triggerType} -> null (расписания нет)`,
      computeTaskNextRun({ triggerType, schedule: "0 9 * * *" }, { now }) === null
    );
  }
  check("def === undefined -> null", computeTaskNextRun(undefined, { now }) === null);
  check(
    "windowPolicy run игнорирует будущее notBefore (обычный тик)",
    computeTaskNextRun(
      {
        triggerType: "cron",
        schedule: "0 9 * * *",
        timezone: "UTC",
        windowPolicy: "run",
        notBefore: "2027-01-01T00:00:00.000Z",
      },
      { now }
    ) === "2026-12-12T09:00:00.000Z"
  );

  section("A2. taskViewNextRun: paused выигрывает у OS-fallback");
  check(
    "paused -> null даже при osNextRunTime",
    taskViewNextRun(
      { triggerType: "once", schedule: "", runAt: futureRunAt },
      { paused: true, osNextRunTime: "2026-12-12T00:00:00.000Z" }
    ) === null
  );
  check(
    "нет вычисления + osNextRunTime -> OS fallback строкой",
    taskViewNextRun({ triggerType: "file", schedule: "" }, { osNextRunTime: "2026-12-12T00:00:00.000Z" }) ===
      "2026-12-12T00:00:00.000Z"
  );
  check(
    "once -> runAt независимо от osNextRunTime",
    taskViewNextRun(
      { triggerType: "once", schedule: "", runAt: futureRunAt },
      { osNextRunTime: "2026-12-12T00:00:00.000Z" }
    ) === futureRunAt
  );

  // SCOPE-4: живое представление list_tasks удалено вместе с инструментом;
  // секция A (computeTaskNextRun/taskViewNextRun) остаётся unit-покрытием.


  console.log(`\nИтого: passed=${passed} failed=${failed}`);
  process.exitCode = failed === 0 ? 0 : 1;
} catch (error) {
  console.error("\nНеожиданная ошибка:", error);
  process.exitCode = 1;
} finally {
  try {
    await shutdown?.();
  } catch {
    // best-effort: shutdown уже закрыл БД; exitCode выставлен выше
  }
  try {
    closeDb();
  } catch {
    // temp dir can be removed best-effort
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
