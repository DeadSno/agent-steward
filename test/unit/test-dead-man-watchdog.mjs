// PROD-23: watchdog «dead man's switch» — heartbeat и zero-item detection.
//
// Проверяем чистую логику (нормализация, пропуск сердца, ноль элементов,
// приоритет причин, fail-soft) + физику: temp-БД, реальный HTTP-дашборда
// /api/watchdog, built CLI (exit 0/1/2) с peri persistence heartbeat/конфига.
// Без сети и без реальных уведомлений.
//
// Запуск: node test/unit/test-dead-man-watchdog.mjs (после npm run build).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-watchdog-"));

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

const wd = await import("../../dist/core/dead-man-watchdog.js");

const now = new Date("2026-12-21T12:00:00.000Z");
const isoAgo = (minutes) => new Date(now.getTime() - minutes * 60_000).toISOString();
const watcher = (key, over = {}) => ({ key, taskName: key, workspaceId: null, ...over });

// --- Нормализация ---------------------------------------------------------
assert(wd.WATCHDOG_SCHEMA_VERSION === 1, "schemaVersion зафиксирован");
assert(wd.WATCHDOG_CONFIG_KEY === "dead_man_watchdog_v1", "settings-ключ конфига зафиксирован");
const config = wd.normalizeWatchdogConfig({
  enabled: true,
  heartbeatTimeoutMinutes: 10,
  zeroItemsWindowMinutes: 45,
  minProcessedItems: 2,
  watchers: [watcher("b-task"), watcher("a-task")],
});
assert(
  config.enabled && config.heartbeatTimeoutMinutes === 10 && config.watchers[0].key === "a-task",
  "normalize: включён, минуты и сортировка watchers",
);
const defaults = wd.normalizeWatchdogConfig({ watchers: [watcher("x")] });
assert(
  defaults.heartbeatTimeoutMinutes === 15 && defaults.zeroItemsWindowMinutes === 60 && defaults.minProcessedItems === 1,
  "normalize: значения по умолчанию",
);
let threw = false;
try {
  wd.normalizeWatchdogConfig({ watchers: [watcher("dup"), watcher("dup")] });
} catch {
  threw = true;
}
assert(threw, "normalize: дубль watcher-ключа отклоняется");
threw = false;
try {
  wd.normalizeWatchdogConfig({ watchers: [watcher("x")], heartbeatTimeoutMinutes: 0 });
} catch {
  threw = true;
}
assert(threw, "normalize: heartbeatTimeoutMinutes=0 отклоняется");
threw = false;
try {
  wd.normalizeWatchdogConfig({ watchers: [{ key: "" }] });
} catch {
  threw = true;
}
assert(threw, "normalize: пустой key отклоняется");

// --- Чистая оценка --------------------------------------------------------
const fresh = wd.evaluateWatchdog({
  config,
  watcher: watcher("a-task"),
  state: { lastBeatAt: isoAgo(2), beats: 3, updatedAt: isoAgo(2) },
  processedCount: 2,
  now,
});
assert(fresh.healthy && !fresh.alertNeeded && fresh.primaryReason === null, "свежий heartbeat + 2 элемента → здорово");

const missed = wd.evaluateWatchdog({
  config,
  watcher: watcher("a-task"),
  state: { lastBeatAt: isoAgo(30), beats: 3, updatedAt: isoAgo(30) },
  processedCount: 5,
  now,
});
assert(
  missed.missedHeartbeat && !missed.zeroItems && missed.alertNeeded && missed.primaryReason === "heartbeat-missed:a-task",
  "устаревший heartbeat → тревога, причина heartbeat-missed",
);

const zero = wd.evaluateWatchdog({
  config,
  watcher: watcher("a-task"),
  state: { lastBeatAt: isoAgo(1), beats: 1, updatedAt: isoAgo(1) },
  processedCount: 0,
  now,
});
assert(zero.zeroItems && !zero.missedHeartbeat && zero.primaryReason === "zero-items:a-task", "ноль элементов → zero-items");

const never = wd.evaluateWatchdog({ config, watcher: watcher("a-task"), state: null, processedCount: 5, now });
assert(
  never.neverBeat && never.primaryReason === "heartbeat-never:a-task" && never.secondsSinceBeat === null,
  "никогда не бил → heartbeat-never",
);

const both = wd.evaluateWatchdog({
  config,
  watcher: watcher("a-task"),
  state: { lastBeatAt: isoAgo(30), beats: 1, updatedAt: isoAgo(30) },
  processedCount: 0,
  now,
});
assert(
  both.reasons.length === 2 && both.reasons[0].startsWith("heartbeat-"),
  "две причины: heartbeat имеет приоритет над zero-items",
);

const disabled = wd.evaluateWatchdog({
  config: { ...config, enabled: false },
  watcher: watcher("a-task"),
  state: null,
  processedCount: 0,
  now,
});
assert(!disabled.alertNeeded && !disabled.enabled && disabled.primaryReason === null, "выключенный watchdog не тревожит");

const exactTimeout = wd.evaluateWatchdog({
  config,
  watcher: watcher("a-task"),
  state: { lastBeatAt: isoAgo(10), beats: 1, updatedAt: isoAgo(10) },
  processedCount: 5,
  now,
});
assert(!exactTimeout.missedHeartbeat, "heartbeat ровно на границе таймаута не считается пропуском");

// --- Отчёт: fail-soft и детерминизм ---------------------------------------
const deps = {
  now: () => now,
  getConfig: () => config,
  getHeartbeats: () => ({
    "a-task": { lastBeatAt: isoAgo(2), beats: 1, updatedAt: isoAgo(2) },
    "b-task": { lastBeatAt: isoAgo(2), beats: 1, updatedAt: isoAgo(2) },
  }),
  countProcessedItems: () => 2,
};
const report1 = wd.buildWatchdogReport(deps);
const report2 = wd.buildWatchdogReport(deps);
assert(
  report1.available && report1.healthy && report1.schemaVersion === 1 && JSON.stringify(report1) === JSON.stringify(report2),
  "buildWatchdogReport детерминирован и доступен",
);
const broken = wd.buildWatchdogReport({
  ...deps,
  getConfig: () => {
    throw new Error("boom");
  },
});
assert(
  !broken.available && !broken.alertNeeded && broken.healthy && broken.error?.includes("boom"),
  "fail-soft: ошибка конфига не превращается в ложную тревогу",
);
const brokenCount = wd.buildWatchdogReport({
  ...deps,
  countProcessedItems: () => {
    throw new Error("history broken");
  },
});
assert(
  brokenCount.available && !brokenCount.alertNeeded && brokenCount.watchers.some((w) => !w.enabled),
  "fail-soft: ошибка счётчика элементов не вызывает алерт",
);

// --- Физика: temp-БД, heartbeat, история, HTTP, CLI ------------------------
const { initDb, closeDb } = await import("../../dist/db/index.js");
const { insertHistory } = await import("../../dist/db/history-repo.js");
const { startDashboardServer, closeDashboardServer } = await import("../../dist/server.js");
const { notifyWatchdog } = await import("../../dist/notifications.js");

initDb();
const recent = (msAgo) => new Date(Date.now() - msAgo).toISOString();
wd.setWatchdogConfig({
  enabled: true,
  heartbeatTimeoutMinutes: 15,
  zeroItemsWindowMinutes: 60,
  minProcessedItems: 1,
  watchers: [watcher("wd-task"), watcher("wd-zero")],
});
wd.recordWatchdogHeartbeat("wd-task");
wd.recordWatchdogHeartbeat("wd-task");
wd.recordWatchdogHeartbeat("wd-zero");
const beats = wd.getWatchdogHeartbeats()["wd-task"];
assert(beats?.beats === 2 && beats.lastBeatAt, "физика: heartbeat записан в settings SQLite (2 удара)");
insertHistory({
  taskName: "wd-task",
  status: "success",
  startedAt: recent(120000),
  finishedAt: recent(60000),
  workspaceId: "ws-wd",
});
const live = wd.buildWatchdogReport(wd.createWatchdogEnvironment());
assert(
  live.available && live.watchers.find((w) => w.key === "wd-task")?.healthy,
  "физика: живой heartbeat + завершённая история → задача здорова",
);
assert(
  live.watchers.find((w) => w.key === "wd-zero")?.primaryReason === "zero-items:wd-zero",
  "физика: задача без обработанных элементов → zero-items",
);

// Умышленно остановленное сердце: пишем старый(lastBeatAt) напрямую в состояние.
const stopped = wd.getWatchdogHeartbeats();
stopped["wd-task"] = { lastBeatAt: recent(30 * 60_000), beats: 2, updatedAt: recent(30 * 60_000) };
wd.setWatchdogHeartbeats(stopped);
const dead = wd.buildWatchdogReport(wd.createWatchdogEnvironment());
assert(
  dead.alertNeeded && dead.watchers.find((w) => w.key === "wd-task")?.primaryReason === "heartbeat-missed:wd-task",
  "физика: остановленный heartbeat → мгновенная причина heartbeat-missed",
);
// Восстановление: новый удар + история → тишина.
wd.recordWatchdogHeartbeat("wd-task");
const recovered = wd.buildWatchdogReport(wd.createWatchdogEnvironment());
assert(
  recovered.watchers.find((w) => w.key === "wd-task")?.healthy && !recovered.watchers.find((w) => w.key === "wd-task")?.alertNeeded,
  "физика: после восстановления heartbeat тревоги нет",
);

// Fail-open с отключёнными уведомлениями (реальный вызов, без сети).
let notifyThrew = false;
let notified = null;
try {
  notified = await notifyWatchdog({ primaryReason: "heartbeat-missed:wd-task", key: "wd-task", secondsSinceBeat: 1800 });
} catch {
  notifyThrew = true;
}
assert(!notifyThrew && notified === false, "fail-open: уведомления выключены — notifyWatchdog не падает и возвращает false");

// HTTP дашборда.
const started = await startDashboardServer(
  { getTasks: async () => [], runTask: async () => ({}), deleteTask: async () => {} },
  { preferred: 4694, fallback: 4695 },
);
assert(started && started.port === 4694, "физический дашборд поднят на temp-БД");
const base = `http://127.0.0.1:${started.port}`;
const header = { "X-Scheduler-Client": "dashboard" };
const apiRes = await fetch(`${base}/api/watchdog`, { headers: header });
const apiJson = await apiRes.json();
assert(apiRes.status === 200 && apiJson.schemaVersion === 1, "GET /api/watchdog: 200 + схема");
assert(apiJson.watchers?.some((w) => w.key === "wd-zero"), "GET /api/watchdog: наблюдаемые задачи видны");
const forbidden = await fetch(`${base}/api/watchdog`, { headers: { Origin: "http://evil.example" } });
assert(forbidden.status === 403, "GET /api/watchdog с чужим Origin: 403");
const html = await (await fetch(`${base}/`)).text();
assert(html.includes('id="rs-watchdog"'), "HTML содержит панель PROD-23");
assert(html.includes("renderWatchdog") && html.includes("esc(w.key)"), "UI экранирует ключ через esc()");
await closeDashboardServer();
closeDb();

// CLI реальным процессом на той же temp-БД.
const cliEnv = { ...process.env, OPENCODE_SCHEDULER_DB: dbPath, APPDATA: tempRoot };
const runCli = (args) =>
  spawnSync(process.execPath, [path.join(root, "dist/cli.js"), "watchdog", ...args], {
    env: cliEnv,
    encoding: "utf8",
    timeout: 60000,
  });

const bogus = runCli(["bogus"]);
assert(bogus.status === 2, `CLI неизвестная подкоманда: exit 2 (факт ${bogus.status})`);
const noKey = runCli(["beat"]);
assert(noKey.status === 2, `CLI beat без --key: exit 2 (факт ${noKey.status})`);

const clearRes = runCli(["clear", "--json"]);
assert(clearRes.status === 0, `CLI clear: exit 0 (факт ${clearRes.status})`);
const setRes = runCli([
  "set",
  "--key",
  "wd-cli",
  "--enabled",
  "on",
  "--heartbeat-timeout",
  "15",
  "--window",
  "60",
  "--min-items",
  "1",
  "--json",
]);
assert(setRes.status === 0, `CLI set: exit 0 (факт ${setRes.status}, stderr=${setRes.stderr})`);
let setJson = null;
try {
  setJson = JSON.parse(setRes.stdout);
} catch {}
assert(
  setJson?.config?.watchers?.some((w) => w.key === "wd-cli") && setJson.config.enabled === true,
  "CLI set: конфиг сохранён",
);
const badSet = runCli(["set", "--key", "x", "--heartbeat-timeout", "0"]);
assert(badSet.status === 2, `CLI set с неверным таймаутом: exit 2 (факт ${badSet.status})`);

// Без heartbeat и истории → zero-items → exit 1.
const alertRes = runCli(["status", "--json"]);
let alertJson = null;
try {
  alertJson = JSON.parse(alertRes.stdout);
} catch {}
assert(
  alertRes.status === 1 && alertJson?.watchers?.some((w) => w.key === "wd-cli" && w.primaryReason?.startsWith("heartbeat-never")),
  `CLI status без heartbeat: exit 1 + причина (факт ${alertRes.status})`,
);

const beatRes = runCli(["beat", "--key", "wd-cli", "--json"]);
let beatJson = null;
try {
  beatJson = JSON.parse(beatRes.stdout);
} catch {}
assert(beatRes.status === 0 && beatJson?.state?.beats === 1, `CLI beat: exit 0 + состояние (факт ${beatRes.status})`);

// Добавляем завершённую задачу в историю → здорово → exit 0.
initDb();
insertHistory({
  taskName: "wd-cli",
  status: "success",
  startedAt: recent(120000),
  finishedAt: recent(60000),
});
closeDb();
const healthyRes = runCli(["status", "--json"]);
assert(healthyRes.status === 0, `CLI status после восстановления: exit 0 (факт ${healthyRes.status})`);
const checkRes = runCli(["check", "--json"]);
assert(checkRes.status === 0, `CLI check: exit 0 при здоровом watchdog (факт ${checkRes.status})`);

const removeRes = runCli(["remove", "--key", "wd-cli", "--json"]);
assert(removeRes.status === 0, `CLI remove: exit 0 (факт ${removeRes.status})`);
const clearedRes = runCli(["status", "--json"]);
let clearedJson = null;
try {
  clearedJson = JSON.parse(clearedRes.stdout);
} catch {}
assert(
  clearedRes.status === 0 && clearedJson?.watchers?.length === 0 && clearedJson.enabled === false,
  "CLI remove: наблюдаемых задач нет, watchdog выключен",
);

console.log(`dead-man-watchdog: физическая проверка завершена (temp=${tempRoot})`);
