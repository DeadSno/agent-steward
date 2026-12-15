// Спринт 13: Crash Recovery.
// Проверяем, что обёртки реально вызывают --start/--finish, а незавершённая
// запись (finished_at IS NULL) после «перезапуска» помечается как error.
//
// Запуск: node test-crash-recovery.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sched-crash-test-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const pluginDir = path.join(tempRoot, "opencode", "windows-scheduler");
fs.mkdirSync(pluginDir, { recursive: true });

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exitCode = 1;
  } else {
    console.log("OK: " + msg);
  }
};

const { initDb, closeDb, getDb } = await import("../../dist/db/index.js");
const { saveTask, getTask } = await import("../../dist/db/tasks-repo.js");
const { getHistory, listRunningRecords, recoverInterrupted, isProcessAlive } = await import(
  "../../dist/db/history-repo.js"
);
const { getMetrics } = await import("../../dist/db/metrics-repo.js");
const { WRAPPER_SCRIPT } = await import("../../dist/core/ps-wrapper.js");
const { buildBashWrapperScript } = await import("../../dist/core/wrappers/bash.js");
const { flushStructuredLog } = await import("../../dist/core/structured-log.js");
const { sanitizeName } = await import("../../dist/types.js");

initDb();

saveTask({ name: "Crash Task", schedule: "* * * * *", prompt: "crash" });
saveTask({ name: "Finish Task", schedule: "* * * * *", prompt: "finish" });

const recorder = path.resolve("dist/core/record-history.js");
const runRecorder = (args) =>
  spawnSync(process.execPath, [recorder, ...args], {
    encoding: "utf8",
    env: { ...process.env, APPDATA: tempRoot },
    timeout: 30000,
  });

// --- 1. Контракт обёрток ------------------------------------------------
assert(
  WRAPPER_SCRIPT.includes("--start") && WRAPPER_SCRIPT.includes("--finish"),
  "PowerShell-обёртка вызывает record-history --start и --finish"
);
assert(
  WRAPPER_SCRIPT.includes("Move-Item") &&
    !WRAPPER_SCRIPT.includes("Remove-Item -LiteralPath $LockFile -Force"),
  "PowerShell-обёртка вытесняет stale lock через Move-Item, а не Remove-Item"
);
assert(
  WRAPPER_SCRIPT.includes("[workspace]") && WRAPPER_SCRIPT.includes("$WorkspaceName"),
  "PowerShell-обёртка логирует workspace и принимает WorkspaceName"
);

const bashScript = buildBashWrapperScript({
  sanitizedName: "crash-task",
  taskName: "Crash Task",
  promptFile: "/tmp/prompt.txt",
  timeoutSeconds: 60,
  lockFile: "/tmp/task.lock",
  workdir: tempRoot,
  logFile: path.join(pluginDir, "crash.log"),
  recorderFile: recorder,
  workspaceName: "backend",
});
assert(
  bashScript.includes("--start") && bashScript.includes("--finish"),
  "bash-обёртка вызывает record-history --start и --finish"
);
assert(
  bashScript.includes('mv "$LOCK_FILE.d"') &&
    !bashScript.includes('rm -rf "$LOCK_FILE.d" 2>/dev/null || true'),
  "bash-обёртка вытесняет stale lock через mv, а не rm -rf"
);
assert(
  bashScript.includes("WORKSPACE_NAME") && bashScript.includes("[workspace]"),
  "bash-обёртка логирует workspace"
);
assert(
  (bashScript.match(/WD_SLEEP_PID=/g) || []).length >= 2,
  "bash-обёртка отслеживает pid sleep в обоих watchdog"
);
assert(
  (bashScript.match(/trap 'if \[ -n "\$WD_SLEEP_PID" \]/g) || []).length >= 2,
  "watchdog убивает собственный sleep по TERM и не оставляет сирот"
);

// --- 2. --start создаёт незавершённую запись ----------------------------
const start = runRecorder(["--start", "Crash Task", "2026-03-01T10:00:00.000Z"]);
assert(start.status === 0, "--start завершился успешно");
const crashedId = Number(String(start.stdout || "").trim());
assert(Number.isFinite(crashedId) && crashedId > 0, `--start вернул id записи (${crashedId})`);

let record = getHistory("Crash Task", 10)[0];
assert(record && record.id === crashedId, "незавершённая запись присутствует в history");
assert(record.status === "running", "статус незавершённой записи — running");
assert(record.finishedAt == null, "у незавершённой записи finished_at = NULL");

// B1.2: recorder пишет владельца — PID процесса-обёртки (здесь: этого теста).
const ownerRow = getDb()
  .prepare("SELECT owner_pid, owner_host, owner_started_at FROM history WHERE id = ?")
  .get(crashedId);
assert(
  Number(ownerRow.owner_pid) === process.pid,
  `--start записал owner_pid процесса-обёртки (${ownerRow.owner_pid})`
);
assert(
  String(ownerRow.owner_host) === os.hostname(),
  `--start записал owner_host (${ownerRow.owner_host})`
);
assert(
  typeof ownerRow.owner_started_at === "string" && ownerRow.owner_started_at.length > 0,
  "--start записал owner_started_at"
);

// --- 3. Recovery не трогает живой прогон (B1.3) -------------------------
closeDb();
initDb();
let outcome = recoverInterrupted();
assert(
  outcome.keptAlive === 1 && outcome.recovered === 0,
  `живой владелец: recovery оставил запись (${JSON.stringify(outcome)})`
);

record = getHistory("Crash Task", 10)[0];
assert(record.status === "running", "живой прогон остался running");
assert(record.finishedAt == null, "у живого прогона finished_at = NULL");

// --- 3b. Мёртвый владелец: recovery финализирует ------------------------
const dead = spawnSync(process.execPath, ["-e", "0"]);
// CI-flake (run 49484238815, windows/Node 24): PID давно завершённого ребёнка
// на загруженном раннере может достаться новому процессу — recovery тогда
// честно видит «живого» владельца и тест падает на предусловии, а не на коде.
// Свежий завершённый PID в точке использования + проверка !isProcessAlive.
const freshDeadPid = () => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const child = spawnSync(process.execPath, ["-e", "0"]);
    const pid = Number(child.pid);
    if (Number.isInteger(pid) && pid > 0 && !isProcessAlive(pid)) return pid;
  }
  return Number(dead.pid);
};
getDb()
  .prepare("UPDATE history SET owner_pid = ? WHERE id = ?")
  .run(Number(dead.pid), crashedId);
outcome = recoverInterrupted();
assert(outcome.recovered === 1, `мёртвый владелец: запись восстановлена (${JSON.stringify(outcome)})`);

record = getHistory("Crash Task", 10)[0];
assert(record.status === "error", "после recovery запись помечена как error");
assert(
  record.error === "Прервано (сбой/перезагрузка)",
  `точное сообщение recovery (получено: ${JSON.stringify(record.error)})`
);
assert(record.finishedAt != null, "у восстановленной записи заполнен finished_at");
assert(
  typeof record.durationMs === "number" && record.durationMs >= 0,
  "у восстановленной записи рассчитан duration_ms"
);

// ST-128.10: recovery обязан завершать прогон штатным finishRun, иначе
// метрики и журнал runs.jsonl не узнают о падении.
const crashMetrics = getMetrics("Crash Task");
assert(
  crashMetrics.error === 1,
  `ST-128.10: recovery инкрементирует метрику error (${JSON.stringify(crashMetrics)})`
);
await flushStructuredLog();
const recoveryLog = fs.readFileSync(path.join(pluginDir, "logs", "runs.jsonl"), "utf8");
const finishedEvent = recoveryLog
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  })
  .find((event) => event && event.event === "run.finished" && Number(event.runId) === crashedId);
assert(
  Boolean(finishedEvent) && finishedEvent.status === "error",
  `ST-128.10: recovery пишет run.finished в runs.jsonl (${JSON.stringify(finishedEvent)})`
);

// --- 3b-2. PL-46: живой PID, но запись просрочена (schtasks /End) --------
const staleClock = new Date("2026-03-01T15:00:00.000Z");
const staleStart = new Date(staleClock.getTime() - 3 * 60 * 60 * 1000).toISOString();
getDb()
  .prepare(
    "INSERT INTO history (task_name, status, started_at, finished_at, owner_pid, owner_host, owner_started_at) VALUES (?, 'running', ?, NULL, ?, ?, ?)",
  )
  .run("Stale Live Owner", staleStart, process.pid, os.hostname(), staleStart);
const staleOutcome = recoverInterrupted({ now: staleClock, staleAfterMs: 60 * 60 * 1000 });
assert(
  staleOutcome.recovered === 1 && staleOutcome.keptAlive === 0,
  `PL-46: просроченная запись живого владельца финализирована (${JSON.stringify(staleOutcome)})`
);
const staleRecord = getHistory("Stale Live Owner", 1)[0];
assert(staleRecord?.status === "timeout", "PL-46: статус просроченного запуска — timeout");
assert(
  typeof staleRecord?.error === "string" && staleRecord.error.includes("schtasks /End"),
  "PL-46: причина указывает на завершение владельца"
);

// --- 3c. Legacy без владельца и чужой хост: решает возраст (B1.5) --------
const clock = new Date("2026-03-01T12:00:00.000Z");
const freshIso = new Date(clock.getTime() - 60_000).toISOString();
const oldIso = new Date(clock.getTime() - 25 * 60 * 60 * 1000).toISOString();
const insertLegacy = getDb().prepare(
  "INSERT INTO history (task_name, status, started_at, finished_at) VALUES (?, 'running', ?, NULL)"
);
insertLegacy.run("Legacy Fresh", freshIso);
insertLegacy.run("Legacy Old", oldIso);
const insertForeign = getDb().prepare(
  "INSERT INTO history (task_name, status, started_at, finished_at, owner_pid, owner_host, owner_started_at) VALUES (?, 'running', ?, NULL, ?, ?, ?)"
);
insertForeign.run("Foreign Fresh", freshIso, process.pid, "another-host", freshIso);
insertForeign.run("Foreign Old", oldIso, process.pid, "another-host", oldIso);

const legacyOutcome = recoverInterrupted({ now: clock });
assert(
  legacyOutcome.recovered === 2 && legacyOutcome.keptAlive === 2,
  `возраст решает для legacy и чужого хоста (${JSON.stringify(legacyOutcome)})`
);
assert(getHistory("Legacy Fresh", 1)[0]?.status === "running", "свежая legacy-строка осталась running");
assert(getHistory("Legacy Old", 1)[0]?.status === "error", "просроченная legacy-строка помечена error");
assert(getHistory("Foreign Fresh", 1)[0]?.status === "running", "свежая строка чужого хоста осталась running");
assert(getHistory("Foreign Old", 1)[0]?.status === "error", "просроченная строка чужого хоста помечена error");

// --- 4. Штатный --finish обновляет ту же строку -------------------------
const start2 = runRecorder(["--start", "Finish Task", "2026-03-01T11:00:00.000Z"]);
const finishId = Number(String(start2.stdout || "").trim());
assert(Number.isFinite(finishId) && finishId > 0, "--start для штатного завершения вернул id");

const finish = runRecorder([
  "--finish",
  String(finishId),
  "Finish Task",
  "success",
  "1500",
  "",
  "42",
  "0.0042",
  "test/model",
  "success",
  "skipped",
]);
assert(finish.status === 0, "--finish завершился успешно");

const finished = getHistory("Finish Task", 10)[0];
assert(finished.id === finishId, "--finish обновил именно ту запись, что вернул --start");
assert(finished.status === "success", "после --finish статус success");
assert(finished.durationMs === 1500, "после --finish сохранён duration_ms");
assert(finished.tokens === 42, "после --finish сохранены токены");

const task = getTask("Finish Task");
assert(task?.name === "Finish Task", "задача доступна после завершения записи");

// --- 5. PL-63: рекордер закрывает осиротевшие running-запуски -------------
// До правки просроченная запись оставалась running после --start (ARCH-7
// висел ~49 ч) и не несла меток partial/явного повтора.
const { createRun, getRun, getStep } = await import("../../dist/db/runs-repo.js");
const { recoverStaleRunningOnRecorderStart } = await import("../../dist/core/record-history.js");

const pl63Now = new Date();
const pl63StaleIso = new Date(pl63Now.getTime() - 3 * 60 * 60 * 1000).toISOString();
const pl63FreshIso = new Date(pl63Now.getTime() - 60_000).toISOString();
saveTask({ name: "PL-63 Short", schedule: "* * * * *", prompt: "x", timeoutSeconds: 60 });
saveTask({ name: "PL-63 Long", schedule: "* * * * *", prompt: "x", timeoutSeconds: 14400 });

const pl63InsertRunning = getDb().prepare(
  "INSERT INTO history (task_name, status, started_at, finished_at) VALUES (?, 'running', ?, NULL)",
);
pl63InsertRunning.run("PL-63 Stale", pl63StaleIso);
pl63InsertRunning.run("PL-63 Fresh", pl63FreshIso);
pl63InsertRunning.run("PL-63 Short", pl63StaleIso);
pl63InsertRunning.run("PL-63 Long", pl63StaleIso);
const pl63HistoryId = getHistory("PL-63 Stale", 1)[0].id;
const pl63Durable = createRun({
  taskName: "PL-63 Stale",
  status: "running",
  startedAt: pl63StaleIso,
  steps: [{ stepName: "PL-63 Stale", status: "running" }],
  metadata: { origin: "registered", registeredHistoryId: pl63HistoryId },
});

const pl63Start = runRecorder(["--start", "PL-63 Trigger", pl63Now.toISOString()]);
assert(pl63Start.status === 0, "PL-63: --start после просроченного запуска завершился успешно");

const pl63StaleRecord = getHistory("PL-63 Stale", 1)[0];
assert(
  pl63StaleRecord?.status === "interrupted",
  `PL-63: просроченный запуск закрыт как interrupted (фактически ${pl63StaleRecord?.status})`,
);
assert(
  typeof pl63StaleRecord?.error === "string" &&
    pl63StaleRecord.error.includes("Прервано") &&
    pl63StaleRecord.error.includes("ST-102.1") &&
    pl63StaleRecord.error.includes("timeoutSeconds=") &&
    pl63StaleRecord.error.includes("прошло") &&
    pl63StaleRecord.error.includes("частичные правки") &&
    pl63StaleRecord.error.includes("явный повтор"),
  "PL-63/ST-102.1: причина называет истёкший timeoutSeconds и фактическое время",
);
assert(pl63StaleRecord?.finishedAt != null, "PL-63: заполнен finished_at прерванной записи");
assert(
  typeof pl63StaleRecord?.durationMs === "number" &&
    pl63StaleRecord.durationMs >= 3 * 60 * 60 * 1000,
  "PL-63: duration_ms посчитан от фактического времени старта",
);

// Порог — timeoutSeconds конкретной задачи, а не только значение по умолчанию.
assert(
  getHistory("PL-63 Fresh", 1)[0]?.status === "running",
  "PL-63: свежая запись (< timeoutSeconds по умолчанию) осталась running",
);
assert(
  getHistory("PL-63 Short", 1)[0]?.status === "interrupted",
  "PL-63: timeoutSeconds=60 задачи применён вместо порога по умолчанию",
);
assert(
  getHistory("PL-63 Long", 1)[0]?.status === "running",
  "PL-63: timeoutSeconds=14400 задачи защитил трёхчасовой запуск",
);

// Durable-слой: шаг прерван, запуск закрыт, metadata несёт пометки partial/повтора.
const pl63DurableRun = getRun(pl63Durable.id);
assert(pl63DurableRun?.status === "failed", "PL-63: durable-run закрыт как failed");
assert(
  typeof pl63DurableRun?.error === "string" && pl63DurableRun.error.includes("явный повтор"),
  "PL-63: причина durable-run требует явный повтор",
);
const pl63Meta = pl63DurableRun?.metadata;
assert(
  pl63Meta &&
    pl63Meta.interrupted === true &&
    pl63Meta.partialWorktreeEdits === true &&
    pl63Meta.explicitRetryRequired === true,
  "PL-63: metadata помечает interrupted/partial/явный повтор",
);
const pl63Step = getStep(pl63Durable.id, "PL-63 Stale");
assert(
  pl63Step?.status === "failed" && pl63Step.error === "Прервано падением процесса",
  "PL-63: осиротевший шаг журнала помечен прерванным",
);
assert(
  getHistory("PL-63 Stale", 10).length === 1,
  "PL-63: повтор не запущен автоматически — нужна явная повторная задача",
);

// Идемпотентность: второй вызов не перезакрывает уже завершённые записи.
const pl63Second = recoverStaleRunningOnRecorderStart({ now: pl63Now });
assert(
  pl63Second.recovered === 0 && pl63Second.keptAlive >= 2,
  `PL-63: повторный вызов ничего не закрыл (${JSON.stringify(pl63Second.recovered)}/${pl63Second.keptAlive})`,
);

const pl63Log = fs.readFileSync(path.join(pluginDir, "logs", "runs.jsonl"), "utf8");
assert(
  pl63Log.includes('"event":"run.interrupted_partial"'),
  "PL-63: событие partial-правки записано в runs.jsonl",
);

// --- 6. PL-124: подметка running-записи с мёртвым владельцем -------------
// Запись свежая (порог таймаута не истёк), но владелец уже завершился:
// старая age-логика PL-63 оставила бы её running. Проверяем, что рекордер
// закрывает её сразу и не трогает living-владельца на том же хосте.
const pl124DeadPid = Number(dead.pid);
const pl124Insert = getDb().prepare(
  "INSERT INTO history (task_name, status, started_at, finished_at, owner_pid, owner_host, owner_started_at) VALUES (?, 'running', ?, NULL, ?, ?, ?)",
);
pl124Insert.run("PL-124 Dead Owner", pl63FreshIso, pl124DeadPid, os.hostname(), pl63FreshIso);
pl124Insert.run("PL-124 Live Owner", pl63FreshIso, process.pid, os.hostname(), pl63FreshIso);

const pl124Result = recoverStaleRunningOnRecorderStart({
  now: pl63Now,
  isAlive: (pid) => pid === process.pid,
  hostname: os.hostname(),
});
assert(
  pl124Result.deadOwner === 1 && pl124Result.recovered === 1,
  `PL-124: мёртвый владелец подметён сразу (${JSON.stringify(pl124Result)})`,
);
assert(
  pl124Result.interrupted.some((item) => item.cause === "deadOwner"),
  "PL-124: причина закрытия помечена как deadOwner",
);
const pl124DeadRecord = getHistory("PL-124 Dead Owner", 1)[0];
assert(
  pl124DeadRecord?.status === "interrupted" && pl124DeadRecord.finishedAt != null,
  "PL-124: запись мёртвого владельца закрыта как interrupted",
);
assert(
  typeof pl124DeadRecord?.error === "string" &&
    pl124DeadRecord.error.includes("PL-124") &&
    pl124DeadRecord.error.includes("владелец завершён"),
  `PL-124: причина указывает на завершившегося владельца (${pl124DeadRecord?.error})`,
);
assert(
  getHistory("PL-124 Live Owner", 1)[0]?.status === "running",
  "PL-124: живой владелец с тем же хостом остался running (PL-63 не сломан)",
);
await flushStructuredLog();
const pl124Log = fs.readFileSync(path.join(pluginDir, "logs", "runs.jsonl"), "utf8");
assert(
  pl124Log.includes('"event":"run.interrupted_dead_owner"'),
  "PL-124: событие подметки записано в runs.jsonl",
);

// --- 7. PL-138: listRunningRecords отдаёт владельца запуска ----------------
// Реперу на следующем runTaskEntry нужен owner_pid/owner_host осиротевшей записи.
const pl138StartedAt = new Date().toISOString();
getDb()
  .prepare(
    "INSERT INTO history (task_name, status, started_at, finished_at, owner_pid, owner_host) VALUES (?, 'running', ?, NULL, ?, ?)",
  )
  .run("PL-138 Owner Probe", pl138StartedAt, process.pid, os.hostname());
const pl138Running = listRunningRecords().find((rec) => rec.taskName === "PL-138 Owner Probe");
assert(Boolean(pl138Running), "PL-138: запись видна в listRunningRecords");
assert(
  pl138Running?.ownerPid === process.pid,
  `PL-138: listRunningRecords возвращает owner_pid (${pl138Running?.ownerPid})`,
);
assert(
  pl138Running?.ownerHost === os.hostname(),
  `PL-138: listRunningRecords возвращает owner_host (${pl138Running?.ownerHost})`,
);
const pl138HistorySrc = fs.readFileSync(
  path.resolve("src/db/history-repo.ts"),
  "utf8",
);
assert(
  pl138HistorySrc.includes("SELECT id, task_name, started_at, owner_pid, owner_host FROM history") &&
    pl138HistorySrc.includes("ownerPid: row.owner_pid == null ? null : Number(row.owner_pid)") &&
    pl138HistorySrc.includes("ownerHost: row.owner_host == null ? null : String(row.owner_host)"),
  "PL-138: контракт ownerPid/ownerHost зафиксирован в исходнике history-repo.ts",
);

// --- 8. PL-161: CLI-гурд выживает junction/symlink dist -------------------
// Воспроизведение: dist — junction на .steward-dev/dist (PL-109), старое
// сравнение URL pathToFileURL(argv[1]) === import.meta.url давало false,
// main() не запускалась, --start молча возвращал пустой stdout (id=0),
// обёртка не получала runId → вечный running после kill-9. Реджерессия
// проверяет и контракт CLI (см. §2), и нормализацию реальных путей в исходнике.
const recorderSrc = fs.readFileSync(path.resolve("src/core/record-history.ts"), "utf8");
assert(
  recorderSrc.includes("fs.realpathSync(p)") &&
    recorderSrc.includes("fileURLToPath(import.meta.url)") &&
    recorderSrc.includes("cliPath === modulePath"),
  "PL-161: CLI-гурд сравнивает реальные пути (junction/symlink)",
);
const workerSrc = fs.readFileSync(path.resolve("src/core/triage-worker.ts"), "utf8");
assert(
  workerSrc.includes("fs.realpathSync(p)") && workerSrc.includes("cliPath === modulePath"),
  "PL-161: triage-worker использует тот же нормализованный гурд",
);

// --- 10. ST-128.10: recovery читает стадию из лога и снимает stale lock ---
// Обёртка умирает после «Ожидание ответа модели», не оставляя run.finished.
// Recovery не должен подменять реальную причину общей фразой «сбой/перезагрузка»
// и обязан освободить lock мёртвого владельца.
{
  const st128Name = "ST128.10 Stage Probe";
  const st128StartedAt = new Date().toISOString();
  const st128DeadPid = freshDeadPid();
  assert(!isProcessAlive(st128DeadPid), `ST-128.10: предусловие — владелец мёртв (pid ${st128DeadPid})`);
  getDb()
    .prepare(
      "INSERT INTO history (task_name, status, started_at, finished_at, owner_pid, owner_host, owner_started_at) VALUES (?, 'running', ?, NULL, ?, ?, ?)",
    )
    .run(st128Name, st128StartedAt, st128DeadPid, os.hostname(), st128StartedAt);
  fs.mkdirSync(path.join(pluginDir, "logs"), { recursive: true });
  const st128LogPath = path.join(pluginDir, "logs", `${sanitizeName(st128Name)}.log`);
  fs.writeFileSync(
    st128LogPath,
    [
      "[2026-12-08T00:00:00.000Z] [stage:preFlight] [run:900] Проверки окружения",
      "[2026-12-08T00:00:01.000Z] [stage:run] [run:900] Запуск агента: opencode run",
      "[2026-12-08T00:00:02.000Z] [stage:run] [run:900] Ожидание ответа модели: ollama/qwen3",
    ].join("\r\n") + "\r\n",
    "utf8",
  );
  fs.mkdirSync(path.join(pluginDir, "locks"), { recursive: true });
  const st128LockPath = path.join(pluginDir, "locks", `${sanitizeName(st128Name)}.lock`);
  fs.writeFileSync(st128LockPath, `${st128DeadPid}\r\n`, "utf8");

  const st128Outcome = recoverInterrupted();
  const st128Record = getHistory(st128Name, 1)[0];
  assert(st128Outcome.recovered >= 1, `ST-128.10: recovery закрыл запись (${JSON.stringify(st128Outcome)})`);
  assert(st128Record?.status === "error", "ST-128.10: запись после recovery — error");
  assert(
    typeof st128Record?.error === "string" &&
      st128Record.error.includes("Ожидание ответа модели") &&
      !st128Record.error.includes("сбой/перезагрузка"),
    `ST-128.10: причина содержит реальную стадию (${JSON.stringify(st128Record?.error)})`,
  );
  assert(!fs.existsSync(st128LockPath), "ST-128.10: stale lock мёртвого владельца снят при recovery");
}

// --- 11. WAVE-2f шаг 4d: разовая чистка зависших running (скрипт + dry-run) ---
// Живая БД показала: history чист (runtime-recovery работает), но в durable-слое
// висят runs/steps в running. Скрипт обязан НЕ трогать свежий running, в dry-run
// ничего не писать, в --apply финализировать только старые строки штатными API.
{
  const wave2fDbRow = getDb().prepare("PRAGMA database_list").all().find((r) => r.name === "main");
  const wave2fDbPath = wave2fDbRow?.file;
  assert(typeof wave2fDbPath === "string" && wave2fDbPath.length > 0, "WAVE-2f 4d: путь тестовой БД получен");
  const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const nowIso = new Date().toISOString();
  const insRun = getDb().prepare(
    "INSERT INTO runs (id, task_name, status, started_at, finished_at, error, metadata_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)",
  );
  const insStep = getDb().prepare(
    "INSERT INTO run_steps (id, run_id, step_name, position, status, attempt, idempotency_key, started_at, finished_at, error, output_json, created_at, updated_at) VALUES (?, ?, ?, 0, ?, 1, ?, ?, NULL, NULL, NULL, ?, ?)",
  );
  insRun.run("wave2f-old-run", "wave2f cleanup probe", "running", threeDaysAgo, null, null, threeDaysAgo, threeDaysAgo);
  insStep.run("wave2f-old-step", "wave2f-old-run", "cleanup-probe", "running", "wave2f-old-step-key", threeDaysAgo, threeDaysAgo, threeDaysAgo);
  insRun.run("wave2f-fresh-run", "wave2f cleanup probe", "running", nowIso, null, null, nowIso, nowIso);
  insRun.run("wave2f-failed-run", "wave2f cleanup probe", "failed", threeDaysAgo, threeDaysAgo, "boom", threeDaysAgo, threeDaysAgo);
  insStep.run("wave2f-orphan-step", "wave2f-failed-run", "orphan-probe", "running", "wave2f-orphan-step-key", threeDaysAgo, threeDaysAgo, threeDaysAgo);

  const runCleanup = (extra) =>
    spawnSync(process.execPath, ["scripts/cleanup-stuck-running.mjs", "--db", wave2fDbPath, ...extra], {
      encoding: "utf8",
      timeout: 60000,
    });
  const parseSummary = (stdout) => {
    const lines = String(stdout).trim().split(/\r?\n/);
    return JSON.parse(lines[lines.length - 1]);
  };
  const runStatus = (id) => getDb().prepare("SELECT status FROM runs WHERE id = ?").get(id)?.status;
  const stepStatus = (id) => getDb().prepare("SELECT status FROM run_steps WHERE id = ?").get(id)?.status;

  const dry = runCleanup([]);
  assert(dry.status === 0, `WAVE-2f 4d: dry-run завершён с кодом 0 (${dry.stderr || ""})`);
  const drySummary = parseSummary(dry.stdout);
  assert(
    drySummary.dryRun === true && drySummary.staleRuns === 1 && drySummary.staleSteps === 2 && drySummary.runsFinalized === 0,
    `WAVE-2f 4d: dry-run нашёл 1 старый run и 2 шага, ничего не записал (${JSON.stringify(drySummary)})`,
  );
  assert(runStatus("wave2f-old-run") === "running", "WAVE-2f 4d: после dry-run старый run остался running");

  const applied = runCleanup(["--apply"]);
  assert(applied.status === 0, `WAVE-2f 4d: --apply завершён с кодом 0 (${applied.stderr || ""})`);
  const applySummary = parseSummary(applied.stdout);
  assert(
    applySummary.runsFinalized === 1 && applySummary.stepsFinalized === 2,
    `WAVE-2f 4d: --apply финализировал 1 run и 2 шага (${JSON.stringify(applySummary)})`,
  );
  assert(runStatus("wave2f-old-run") === "failed", "WAVE-2f 4d: старый run теперь failed");
  assert(stepStatus("wave2f-old-step") === "failed", "WAVE-2f 4d: шаг старого run теперь failed");
  assert(stepStatus("wave2f-orphan-step") === "failed", "WAVE-2f 4d: сиротский шаг под failed-run теперь failed");
  assert(runStatus("wave2f-fresh-run") === "running", "WAVE-2f 4d: свежий running НЕ тронут");
}

closeDb();
console.log("\nCrash Recovery test completed.");
