// Тесты Спринта 22: webhook-триггеры, JSONL-логи, Prometheus, OTLP-экспорт.
// Запуск: node test-integrations.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sched-integrations-test-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const { initDb, closeDb } = await import("../../dist/db/index.js");
const {
  startRun,
  finishRun,
  recordRun,
  getHistory,
} = await import("../../dist/db/history-repo.js");
const {
  loadSettings,
  saveSettings,
  generateHookCredentials,
} = await import("../../dist/settings.js");
const {
  appendStructuredLog,
  readStructuredLogs,
  clearStructuredLogs,
  flushStructuredLog,
  getStructuredLogBufferSize,
  STRUCTURED_LOG_FILE,
  STRUCTURED_LOG_ARCHIVE,
  STRUCTURED_LOG_MAX_BYTES,
} = await import("../../dist/core/structured-log.js");
const {
  signHookPayload,
  signHookPayloadWithTimestamp,
  verifyHookSignature,
  verifyHookToken,
  verifyHookTimestamp,
  extractHookSignature,
  extractHookToken,
  authenticateHookRequest,
  timingSafeStringEqual,
} = await import("../../dist/integrations.js");
const { selectImportTasks, parseImportNames } = await import("../../dist/shared/task-import-select.js");

let passed = 0;
let failed = 0;
function assert(cond, message) {
  if (cond) {
    passed += 1;
    console.log(`OK   ${message}`);
  } else {
    failed += 1;
    console.error(`FAIL ${message}`);
  }
}

// --- 1. Настройки и генерация credentials -------------------------------
const defaults = await loadSettings();
assert(defaults.integrations.hooks.enabled === false, "hooks по умолчанию выключены");
assert(defaults.integrations.hooks.token === "", "token по умолчанию пуст");
assert(defaults.integrations.hooks.secret === "", "secret по умолчанию пуст");
assert(defaults.integrations.hooks.requireSignature === true, "HMAC-подпись обязательна по умолчанию");
assert(defaults.integrations.hooks.maxBodyBytes === 256 * 1024, "лимит тела 256 КиБ по умолчанию");
assert(defaults.integrations.hooks.timestampToleranceSeconds === 300, "окно timestamp 300 с по умолчанию");

const generated = generateHookCredentials();
assert(/^[a-f0-9]{48}$/.test(generated.token), "generateHookCredentials: token 48 hex-символов");
assert(/^[a-f0-9]{64}$/.test(generated.secret), "generateHookCredentials: secret 64 hex-символа");

const enabledSettings = await saveSettings({ integrations: { hooks: { enabled: true } } });
const token = enabledSettings.integrations.hooks.token;
const secret = enabledSettings.integrations.hooks.secret;
assert(enabledSettings.integrations.hooks.enabled === true, "saveSettings включает hooks");
assert(/^[a-f0-9]{48}$/.test(token), "включение hooks авто-генерирует token");
assert(/^[a-f0-9]{64}$/.test(secret), "включение hooks авто-генерирует secret");
assert(enabledSettings.integrations.hooks.requireSignature === true, "normalize сохраняет requireSignature");

const clamped = await saveSettings({
  integrations: {
    hooks: {
      enabled: true,
      token,
      secret,
      maxBodyBytes: 10,
      timestampToleranceSeconds: 999999,
    },
  },
});
assert(clamped.integrations.hooks.maxBodyBytes === 1024, "maxBodyBytes клампится снизу до 1024");
assert(clamped.integrations.hooks.timestampToleranceSeconds === 86400, "timestampToleranceSeconds клампится до 86400");

// --- 2. HMAC, token и timestamp ------------------------------------------
const body = Buffer.from('{"ref":"refs/heads/main","after":"abc"}', "utf8");
const signature = signHookPayload(secret, body);
assert(/^sha256=[a-f0-9]{64}$/.test(signature), "signHookPayload отдаёт sha256=<hex>");
assert(verifyHookSignature(secret, body, signature), "верная подпись принимается");
assert(verifyHookSignature(secret, body, signature.replace("sha256=", "")), "подпись без префикса принимается");
assert(!verifyHookSignature(secret, Buffer.from("other"), signature), "подпись от другого тела отклоняется");
assert(!verifyHookSignature("wrong-secret", body, signature), "подпись с другим secret отклоняется");
assert(!verifyHookSignature(secret, body, `sha1=${signature.slice(7)}`), "алгоритм sha1 отклоняется");
assert(!verifyHookSignature(secret, body, null), "отсутствующая подпись отклоняется");
assert(verifyHookToken(token, token), "верный token принимается");
assert(!verifyHookToken(token, "bad-token"), "неверный token отклоняется");
assert(timingSafeStringEqual("abc", "abc") && !timingSafeStringEqual("abc", "abcd"), "timingSafeStringEqual сравнивает значения");

const nowSeconds = Math.floor(Date.now() / 1000);
assert(verifyHookTimestamp(String(nowSeconds), 300).ok, "свежий timestamp в секундах принимается");
assert(verifyHookTimestamp(String(nowSeconds * 1000), 300).ok, "timestamp в миллисекундах принимается");
assert(!verifyHookTimestamp(String(nowSeconds - 1000), 60).ok, "старый timestamp отклоняется");
assert(!verifyHookTimestamp("not-a-number", 300).ok, "нечисловой timestamp отклоняется");
assert(verifyHookTimestamp(null, 300).ok, "без timestamp проверка пропускается");
assert(verifyHookTimestamp(String(nowSeconds - 1000), 0).ok, "нулевой tolerance выключает проверку");

// HMAC, привязанный к timestamp: перехваченный запрос нельзя переиграть.
const tsNow = String(nowSeconds);
const tsSignature = signHookPayloadWithTimestamp(secret, tsNow, body);
assert(
  verifyHookSignature(secret, body, tsSignature, tsNow),
  "подпись с timestamp принимается по схеме <timestamp>.<body>"
);
assert(
  !verifyHookSignature(secret, body, tsSignature, String(nowSeconds + 60)),
  "подпись, посчитанная для другого timestamp, отклоняется"
);
assert(
  !verifyHookSignature(secret, body, tsSignature),
  "timestamp-подпись не принимается как legacy body-only"
);

const headers = {
  "x-scheduler-signature": signature,
  "x-gitlab-token": token,
};
assert(extractHookSignature(headers) === signature, "extractHookSignature читает X-Scheduler-Signature");
assert(extractHookToken(headers) === token, "extractHookToken читает X-Gitlab-Token");
assert(
  extractHookSignature({ "x-hub-signature-256": signature }) === signature,
  "extractHookSignature понимает GitHub X-Hub-Signature-256"
);

const authBase = {
  settings: { ...enabledSettings.integrations.hooks, timestampToleranceSeconds: 0 },
  token,
  signature,
  timestamp: null,
  body,
};
assert(authenticateHookRequest(authBase).ok, "authenticateHookRequest принимает валидный запрос");
assert(
  authenticateHookRequest({ ...authBase, token: "bad" }).status === 401,
  "authenticateHookRequest: неверный token -> 401"
);
assert(
  authenticateHookRequest({ ...authBase, signature: null }).status === 401,
  "authenticateHookRequest: без подписи -> 401"
);
assert(
  authenticateHookRequest({
    ...authBase,
    settings: { ...authBase.settings, enabled: false },
  }).status === 403,
  "authenticateHookRequest: выключенный канал -> 403"
);
assert(
  authenticateHookRequest({
    ...authBase,
    settings: { ...authBase.settings, secret: "" },
  }).status === 403,
  "authenticateHookRequest: без secret -> 403"
);

// Подпись + обязательный timestamp: replay невозможен.
const signedAuth = {
  settings: { ...enabledSettings.integrations.hooks, timestampToleranceSeconds: 300 },
  token,
  signature: tsSignature,
  timestamp: tsNow,
  body,
  nowMs: nowSeconds * 1000,
};
assert(
  authenticateHookRequest(signedAuth).ok,
  "authenticateHookRequest принимает подпись с timestamp"
);
assert(
  authenticateHookRequest({ ...signedAuth, timestamp: null }).status === 401,
  "authenticateHookRequest: без timestamp при включённой подписи -> 401"
);
assert(
  authenticateHookRequest({ ...signedAuth, signature }).status === 401,
  "authenticateHookRequest: legacy body-only подпись при обязательном timestamp -> 401"
);
assert(
  authenticateHookRequest({ ...signedAuth, timestamp: String(nowSeconds + 60) }).status === 401,
  "authenticateHookRequest: переигранный запрос со свежим timestamp -> 401"
);

// --- 3. JSONL-логи -------------------------------------------------------
clearStructuredLogs();
appendStructuredLog({ event: "run.started", task: "alpha", status: "running", ts: "2026-01-01T10:00:00.000Z" });
appendStructuredLog({ event: "run.finished", task: "alpha", status: "success", durationMs: 1200, ts: "2026-01-01T10:00:01.000Z" });
appendStructuredLog({ event: "run.finished", task: "beta", status: "error", error: "boom", ts: "2026-01-02T10:00:00.000Z" });
appendStructuredLog({ event: "hook.received", task: "alpha", status: "accepted", httpStatus: 202, ts: "2026-01-03T10:00:00.000Z" });

let logs = readStructuredLogs();
assert(logs.total === 4 && logs.records.length === 4, "readStructuredLogs читает все записи");
assert(logs.records[0].event === "hook.received", "логи отсортированы новые сверху");
assert(readStructuredLogs({ task: "ALPHA" }).total === 3, "фильтр task регистронезависим");
assert(readStructuredLogs({ status: "error" }).total === 1, "фильтр status работает");
assert(readStructuredLogs({ event: "run.finished" }).total === 2, "фильтр event работает");
assert(
  readStructuredLogs({ since: "2026-01-02T00:00:00.000Z" }).total === 2,
  "фильтр since работает"
);
assert(
  readStructuredLogs({ until: "2026-01-01T23:59:59.000Z" }).total === 2,
  "фильтр until работает"
);
assert(readStructuredLogs({ limit: 2 }).records.length === 2, "limit ограничивает выдачу");
assert(readStructuredLogs({ limit: 2 }).total === 4, "total считается до limit");
assert(readStructuredLogs({ task: "missing" }).total === 0, "неизвестная задача -> пустой результат");

fs.appendFileSync(STRUCTURED_LOG_FILE, "not-json\n", "utf8");
logs = readStructuredLogs();
assert(logs.malformed === 1 && logs.total === 4, "битая JSONL-строка считается в malformed и не ломает чтение");

// Ротация: файл больше лимита переименовывается в .1, новая запись идёт в чистый файл.
fs.writeFileSync(STRUCTURED_LOG_FILE, "", "utf8");
fs.truncateSync(STRUCTURED_LOG_FILE, STRUCTURED_LOG_MAX_BYTES + 1);
appendStructuredLog({ event: "rotation.test", ts: "2026-01-04T00:00:00.000Z" });
await flushStructuredLog();
assert(fs.existsSync(STRUCTURED_LOG_ARCHIVE), "переполненный лог ротируется в runs.jsonl.1");
assert(
  fs.readFileSync(STRUCTURED_LOG_FILE, "utf8").includes("rotation.test"),
  "после ротации новая запись пишется в runs.jsonl"
);

// BN-5 (BP-D13-1): события принимаются в буфер без синхронной записи в файл,
// гарантированный сброс — через flushStructuredLog / readStructuredLogs.
clearStructuredLogs();
const originalAppendFileSync = fs.appendFileSync;
let syncWrites = 0;
fs.appendFileSync = (...args) => {
  syncWrites += 1;
  return originalAppendFileSync(...args);
};
try {
  appendStructuredLog({ event: "bn5.async", ts: "2026-01-05T00:00:00.000Z" });
  appendStructuredLog({ event: "bn5.async", ts: "2026-01-05T00:00:01.000Z" });
} finally {
  fs.appendFileSync = originalAppendFileSync;
}
assert(syncWrites === 0, "BN-5: appendStructuredLog не делает синхронную запись в файл");
assert(getStructuredLogBufferSize() === 2, "BN-5: события копятся в буфере");
await flushStructuredLog();
assert(getStructuredLogBufferSize() === 0, "BN-5: flushStructuredLog опустошает буфер");
assert(
  fs.readFileSync(STRUCTURED_LOG_FILE, "utf8").includes("bn5.async"),
  "BN-5: после flush события присутствуют в runs.jsonl"
);
appendStructuredLog({ event: "bn5.readflush", ts: "2026-01-05T00:00:02.000Z" });
assert(
  readStructuredLogs({ event: "bn5.readflush" }).total === 1,
  "BN-5: readStructuredLogs сбрасывает буфер перед чтением"
);
clearStructuredLogs();

// --- 4. Логирование из history-repo -------------------------------------
initDb();
const startedAt = "2026-02-01T09:00:00.000Z";
const runId = startRun("db-task", startedAt, "workspace-a", ["read"], ["bash"]);
let records = readStructuredLogs({ task: "db-task" }).records;
assert(records.length === 1 && records[0].event === "run.started", "startRun пишет run.started");
assert(records[0].runId === runId && records[0].status === "running", "run.started содержит runId и status");
assert(records[0].workspaceId === "workspace-a", "run.started содержит workspaceId");

const finished = finishRun(runId, "success", 1500, null, "next-task", 1234, 0.05, "gpt-test", "success", "skipped");
assert(finished === true, "finishRun завершает запуск");
records = readStructuredLogs({ task: "db-task" }).records;
const finishLog = records.find((record) => record.event === "run.finished");
assert(!!finishLog, "finishRun пишет run.finished");
assert(finishLog.status === "success" && finishLog.durationMs === 1500, "run.finished содержит статус и длительность");
assert(finishLog.tokens === 1234 && finishLog.costUsd === 0.05, "run.finished содержит токены и стоимость");
assert(finishLog.nextTask === "next-task" && finishLog.model === "gpt-test", "run.finished содержит nextTask и model");
assert(finishRun(runId, "error", 1) === false, "повторный finishRun не логируется и возвращает false");

// ST-107.3: модель фиксируется при старте и не стирается финализацией без model
// (так закрывает осиротевшие запуски реапер).
const startModelId = startRun(
  "db-reaper-model",
  "2026-02-01T10:00:00.000Z",
  null,
  null,
  null,
  undefined,
  "ollama/qwen3-light:latest",
);
assert(finishRun(startModelId, "error", 1000, "PL-138: осиротевший запуск") === true, "реаперный finishRun завершает запуск");
const [startModelRecord] = getHistory("db-reaper-model", 1);
assert(
  startModelRecord?.model === "ollama/qwen3-light:latest",
  `ST-107.3: finishRun без model сохраняет модель старта, получено ${startModelRecord?.model}`,
);

const recordedId = recordRun("legacy-task", "error", "2026-02-02T09:00:00.000Z", 2500, "boom", null, 10, 0.01, "m1");
assert(recordedId > 0, "recordRun создаёт запись истории");
records = readStructuredLogs({ task: "legacy-task" }).records;
assert(records.length === 1 && records[0].status === "error", "recordRun пишет run.finished со статусом error");
assert(records[0].error === "boom", "recordRun сохраняет текст ошибки");

const partialId = recordRun(
  "partial-task",
  "partial",
  "2026-02-03T09:00:00.000Z",
  1000,
  "частичный результат",
  null,
  20,
  0.02,
  "m2"
);
assert(partialId > 0, "recordRun сохраняет частичный запуск");


// --- 9. BN-7: MCP- и RPC-инструменты полного бэкапа БД -----------------
const { createToolSpecs } = await import("../../dist/index.js");
const { TOOL_NAMES } = await import("../../dist/tool-specs.js");
const allSpecs = createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "all" });
assert(
  allSpecs.some((spec) => spec.name === "backup_db") &&
    allSpecs.some((spec) => spec.name === "restore_db") &&
    TOOL_NAMES.includes("backup_db") &&
    TOOL_NAMES.includes("restore_db"),
  "BN-7: backup_db/restore_db зарегистрированы как MCP-инструменты"
);
const backupSource = fs.readFileSync(new URL("../../dist/db/backup.js", import.meta.url), "utf8");
assert(
  backupSource.includes("serialize()") &&
    backupSource.includes("ATTACH DATABASE") &&
    backupSource.includes("BEGIN IMMEDIATE") &&
    backupSource.includes("createHash"),
  "BN-7: онлайн-снимок, логический restore и проверка SHA-256 присутствуют в реализации"
);

// D12 (IM-11): выборочный импорт и маппинг имён.
const importTasks = [
  { name: "A", schedule: "0 1 * * *", prompt: "a", dependsOn: [] },
  { name: "B", schedule: "0 2 * * *", prompt: "b", dependsOn: ["A"] },
  { name: "C", schedule: "0 3 * * *", prompt: "c", dependsOn: ["B"], nextTaskOnSuccess: "A" },
];
const partial = selectImportTasks(importTasks, {
  names: ["b"],
  nameMap: { B: "B-new" },
});
assert(partial.tasks.length === 1 && partial.tasks[0].name === "B-new", "IM-11: выбрана одна задача и применён маппинг имени");
assert(partial.skipped.join(",") === "A,C", "IM-11: невыбранные задачи помечены пропущенными");
assert(partial.tasks[0].dependsOn === undefined, "IM-11: ссылка на неимпортированную задачу удалена");
const renamed = selectImportTasks(importTasks, {
  names: ["A", "B", "C"],
  nameMap: { A: "A2" },
});
assert(
  renamed.tasks[1].dependsOn?.[0] === "A2" && renamed.tasks[2].nextTaskOnSuccess === "A2",
  "IM-11: маппинг имени распространён на DAG-зависимости"
);
assert(
  parseImportNames("A, B=New; C")?.join("|") === "A|B=New|C",
  "IM-11: список имён из GUI разбирается по запятой и точке с запятой"
);

closeDb();
try {
  fs.rmSync(tempRoot, { recursive: true, force: true });
} catch {}

console.log(`\nПройдено: ${passed}, провалено: ${failed}`);
if (failed > 0) process.exitCode = 1;
