#!/usr/bin/env node
// Ручной инструмент (CR-7): не подключён в package.json scripts/CI, запуск только вручную.
/**
 * Разовая чистка исторических зависших запусков (WAVE-2f, шаг 4d).
 *
 * Runtime-recovery (PL-46 / ST-128.10, `recoverInterruptedRuns`) работает при
 * старте плагина и финализирует незавершённые строки `history`, но durable-слой
 * (`runs` / `run_steps`) ей не покрыт полностью: в живой БД 2026-12-10 найдено
 * 136 runs в статусе running (старт 2026-11-21…2026-12-04) и 160 шагов running,
 * из них 24 — под уже терминальными failed-прогонами. Этот скрипт — операторский
 * инструмент для существующей БД без запуска плагина:
 *
 *   1. `history` с finished_at IS NULL — штатный recoverInterrupted()
 *      (живой владелец моложе порога 2 ч не трогается — семантика recovery).
 *   2. `runs` в running старше порога — шаги running → failed, затем run → failed
 *      штатными finishStep/finishRun (переходы проверяются репозиторием).
 *   3. Сиротские шаги running под терминальными прогонами (passed/failed/cancelled)
 *      старше порога — шаги → failed.
 *
 * Использование:
 *   node scripts/cleanup-stuck-running.mjs [--db <path>] [--older-than-hours <n>] [--apply]
 *
 * Без --apply — dry-run: печать кандидатов и JSON-сводки, запись не выполняется.
 * Порог по умолчанию 24 часа (консервативно для разовой чистки; runtime-recovery
 * использует 2 ч для живого владельца). БД открывается через штатный initDb(),
 * поэтому применимы те же аддитивные миграции, что и при старте плагина.
 */
import path from "node:path";

const argv = process.argv.slice(2);
function flagValue(name) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
}
const apply = argv.includes("--apply");
const dbArg = flagValue("--db");
const hoursArg = flagValue("--older-than-hours");
const thresholdHours = hoursArg ? Number(hoursArg) : 24;
if (!Number.isFinite(thresholdHours) || thresholdHours < 0) {
  console.error(`--older-than-hours должно быть числом >= 0, получено: ${hoursArg}`);
  process.exit(2);
}
const thresholdMs = thresholdHours * 60 * 60 * 1000;
const now = new Date();
const ERROR_TEXT =
  "WAVE-2f one-time cleanup (scripts/cleanup-stuck-running.mjs): " +
  "запуск завис в статусе running старше порога; финализирован как failed.";

// db/index.js вычисляет путь к БД при загрузке модуля — env задаём до import.
if (dbArg) process.env.OPENCODE_SCHEDULER_DB = path.resolve(dbArg);

const { initDb, closeDb, getDb } = await import("../dist/db/index.js");
const { recoverInterrupted, listRunningRecords } = await import("../dist/db/history-repo.js");
const { finishRun, finishStep } = await import("../dist/db/runs-repo.js");

initDb();
const db = getDb();

function ageMs(...candidates) {
  for (const c of candidates) {
    if (c == null) continue;
    const t = Date.parse(String(c));
    if (Number.isFinite(t)) return now.getTime() - t;
  }
  return Number.POSITIVE_INFINITY;
}

// --- кандидаты -------------------------------------------------------------
const historyRunning = listRunningRecords();
const staleRuns = db
  .prepare(
    `SELECT id, task_name, started_at, updated_at, created_at FROM runs
     WHERE status = 'running' ORDER BY COALESCE(started_at, updated_at, created_at) ASC`,
  )
  .all()
  .filter((r) => ageMs(r.started_at, r.updated_at, r.created_at) >= thresholdMs);
const staleRunIds = new Set(staleRuns.map((r) => String(r.id)));

const runningSteps = db
  .prepare(
    `SELECT s.id, s.run_id, s.step_name, s.started_at, s.updated_at, s.created_at, r.status AS run_status
     FROM run_steps s JOIN runs r ON r.id = s.run_id
     WHERE s.status = 'running'`,
  )
  .all();
const TERMINAL_RUN_STATUSES = new Set(["passed", "failed", "cancelled"]);
const staleSteps = runningSteps.filter((s) => {
  if (staleRunIds.has(String(s.run_id))) return true;
  if (TERMINAL_RUN_STATUSES.has(String(s.run_status))) {
    return ageMs(s.started_at, s.updated_at, s.created_at) >= thresholdMs;
  }
  return false;
});

console.log(
  `cleanup-stuck-running: threshold=${thresholdHours}h apply=${apply} ` +
    `historyUnfinished=${historyRunning.length} staleRuns=${staleRuns.length} staleSteps=${staleSteps.length}`,
);
for (const r of staleRuns.slice(0, 10)) {
  console.log(`  run ${r.id} task=${r.task_name} started=${r.started_at}`);
}

let historyRecovered = 0;
let historyKeptAlive = 0;
let runsFinalized = 0;
let stepsFinalized = 0;

if (apply) {
  const recovered = recoverInterrupted({ now });
  historyRecovered = recovered.recovered;
  historyKeptAlive = recovered.keptAlive;
  for (const step of staleSteps) {
    if (finishStep(String(step.id), "failed", { error: ERROR_TEXT })) stepsFinalized += 1;
  }
  for (const run of staleRuns) {
    if (finishRun(String(run.id), "failed", { error: ERROR_TEXT })) runsFinalized += 1;
  }
}

console.log(
  JSON.stringify({
    dryRun: !apply,
    thresholdHours,
    historyUnfinished: historyRunning.length,
    historyRecovered,
    historyKeptAlive,
    staleRuns: staleRuns.length,
    runsFinalized,
    staleSteps: staleSteps.length,
    stepsFinalized,
  }),
);

closeDb();
