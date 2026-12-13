import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const {
  runTaskNow,
  checkoutLockPath,
  activeCheckoutLock,
  describeDeferredRun,
  extractScopePaths,
  preflightScope,
} = await import("../../dist/core/scheduler/run-now.js");
const { forceFilePath } = await import("../../dist/core/ps-wrapper.js");
const { saveTask, deleteTask } = await import("../../dist/db/tasks-repo.js");

let passed = 0;
let failed = 0;

function check(name, ok) {
  if (ok) {
    passed += 1;
    console.log(`  OK  ${name}`);
  } else {
    failed += 1;
    console.error(`FAIL  ${name}`);
  }
}

// QA-P3.6: run_task_now не должен дёргать schtasks для несуществующей задачи —
// сначала проверяем определения и ОС, затем возвращаем структурную ошибку.
const indexSrc = fs.readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
// ST-88.1: QA-HYB-7 логика подтверждения переехала в run-now.ts — проводка хендлера
// проверяется по объединённым исходникам.
const handlerSrc = indexSrc + fs.readFileSync(new URL("../../src/core/scheduler/run-now.ts", import.meta.url), "utf8");
check(
  indexSrc.includes("scheduler.listTasks().catch(() => [])") &&
    indexSrc.includes('t("tool.error.taskNotFound", { name: trimmed })'),
  "QA-P3.6: runTaskEntry проверяет существование задачи до запуска",
);

/**
 * P1-9.T3.1: цепочки / DAG / retry запускают задачу «сейчас» через тот же
 * helper, что и run_task_now, поэтому цель в poll-режиме получает force-маркер
 * и не отменяется schedule-gate.
 */

// 1. Маркер создаётся ДО вызова backend.runTask и снимается gate'ом/очисткой.
// ST-128.6: изолируем checkout-root, иначе при запуске сюита в qualityGate
// собственного прогона runTaskNow видит lock текущего чек-аута и возвращает
// skipped вместо вызова бэкенда (3 проверки падали).
const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "w2e-st1286-run-now-"));
const hermeticOptions = { checkoutRoot: isolatedRoot };
const name = `run-now-ok-${process.pid}`;
const marker = forceFilePath(name);
fs.rmSync(marker, { force: true });

let markerDuringRun = false;
const okBackend = {
  platform: process.platform,
  title: "test",
  async runTask() {
    markerDuringRun = fs.existsSync(marker);
    return { alreadyRunning: false };
  },
};

const result = await runTaskNow(name, okBackend, hermeticOptions);
check("runTaskNow: force-маркер существует во время backend.runTask", markerDuringRun);
check("runTaskNow: возвращает результат бэкенда", result.alreadyRunning === false);
fs.rmSync(marker, { force: true });

// 2. Если планировщик не принял запуск — маркер удаляется, ошибка пробрасывается.
const failName = `run-now-fail-${process.pid}`;
const failMarker = forceFilePath(failName);
fs.rmSync(failMarker, { force: true });

const failBackend = {
  platform: process.platform,
  title: "test",
  async runTask() {
    throw new Error("scheduler rejected");
  },
};

let threw = false;
try {
  await runTaskNow(failName, failBackend, hermeticOptions);
} catch (err) {
  threw = String(err?.message) === "scheduler rejected";
}
check("runTaskNow: ошибка планировщика пробрасывается", threw);
check("runTaskNow: маркер удалён при ошибке", !fs.existsSync(failMarker));
fs.rmSync(failMarker, { force: true });

// 3. Регрессия: record-history больше не ходит в бэкенд напрямую.
const recordHistory = fs.readFileSync(
  new URL("../../dist/core/record-history.js", import.meta.url),
  "utf8",
);
const helperCalls = (recordHistory.match(/runTaskNow\(/g) || []).length;
check("record-history: цепочки и retry используют runTaskNow (>=2 вызова)", helperCalls >= 2);
// P3-37: запрещаем именно прямые вызовы backend.runTask (они обходят
// force-маркер). createSchedulerBackend() здесь нужен легитимно — P2-27
// очищает отработавшие ONCE-задачи через deleteTask.
const directRunTaskCalls = (recordHistory.match(/\.runTask\s*\(/g) || []).length;
check(
  "record-history: прямых backend.runTask больше нет",
  directRunTaskCalls === 0,
);
check(
  "record-history: cleanup one-shot вызывает createSchedulerBackend().deleteTask",
  /createSchedulerBackend\(\)\s*\.\s*deleteTask\s*\(/.test(recordHistory),
);

// QA-D316-8: skipped/reason от бэкенда должны доходить до вызывающего.
const skipBackend = {
  platform: process.platform,
  title: "test",
  async runTask() {
    return { alreadyRunning: false, skipped: true, reason: "тест пропуска" };
  },
};
const skipName = `run-now-skip-${process.pid}`;
const skipResult = await runTaskNow(skipName, skipBackend, hermeticOptions);
check("runTaskNow: skipped пробрасывается из бэкенда", skipResult.skipped === true);
check("runTaskNow: причина пропуска пробрасывается", skipResult.reason === "тест пропуска");
fs.rmSync(forceFilePath(skipName), { force: true });

// ST-128.6: активный lock в другом checkout-root не должен блокировать
// герметичный вызов — это и есть сценарий «тест в qualityGate своего прогона».
const lockedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "w2e-st1286-locked-"));
fs.writeFileSync(checkoutLockPath(lockedRoot), `${process.pid}-${new Date().toISOString()}`);
let hermeticBackendCalled = false;
const hermeticResult = await runTaskNow(
  `run-now-hermetic-${process.pid}`,
  {
    platform: process.platform,
    title: "test",
    async runTask() {
      hermeticBackendCalled = true;
      return { alreadyRunning: false };
    },
  },
  { checkoutRoot: isolatedRoot },
);
check(
  "ST-128.6: явный checkoutRoot изолирует тест от чужого checkout-lock",
  hermeticBackendCalled === true &&
    hermeticResult.skipped !== true &&
    (await activeCheckoutLock(lockedRoot)) !== null,
);
fs.rmSync(lockedRoot, { recursive: true, force: true });
fs.rmSync(isolatedRoot, { recursive: true, force: true });

check(
  "QA-D316-8: run_task_now возвращает success:false при skipped",
  indexSrc.includes("if (skipped)") &&
    /success:\s*false,[\s\S]{0,160}reason:\s*skipReason/.test(indexSrc),
);
check(
  "ST-63.9: once без задания ОС пересоздаётся из definition, а не пропускается",
  indexSrc.includes('definition.triggerType === "once"') &&
    indexSrc.includes("await recreateTaskFromDefinition(definition);") &&
    indexSrc.includes("recreatedOsTask = true;") &&
    !indexSrc.includes("QA-D316-7: задание планировщика"),
);
check(
  "ST-63.9: run_task_now честно сообщает о пересоздании ОС-записи",
  indexSrc.includes("recreatedOsTask = result.recreatedOsTask === true;") &&
    indexSrc.includes("Задание планировщика ОС пересоздано."),
);
check(
  "ST-63.9: различаем «нет в БД/ОС» и «нет записи в ОС»",
  indexSrc.includes("(нет в БД и в планировщике ОС)") &&
    indexSrc.includes("ST-63.9: задание ОС ") &&
    indexSrc.includes("отсутствует и не восстановлено"),
);

// QA-D316-20: early-return для once без задания ОС находился ДО try/finally,
// поэтому счётчик PL-106 оставался поднятым и следующий run_task_now
// без worktree отклонялся. PL-138 заменил глобальный activeNonIsolatedRuns
// на activeNonIsolatedByCheckout (ключ — нормализованный checkout), поэтому
// проверяем тот же инвариант на актуальной реализации: инкремент → try →
// skip → finally со снятием по checkoutKey.
const incAt = indexSrc.indexOf("if (!isolation.isolated) {", indexSrc.indexOf("const isolation = planRuntimeIsolation("));
const guardTryAt = indexSrc.indexOf("try {", incAt);
const skipAt = indexSrc.indexOf("skipped: true", incAt);
const finallyAt = indexSrc.indexOf("} finally {", incAt);
const releaseAt = indexSrc.indexOf("releaseNonIsolatedRun(isolation.isolated ? null : checkoutKey);", incAt);
check(
  "QA-D316-20: early-return once снимает счётчик PL-106",
  incAt > 0 &&
    guardTryAt > incAt &&
    guardTryAt < skipAt &&
    skipAt < finallyAt &&
    releaseAt > finallyAt &&
    !/^\s*(return|throw)\b/m.test(indexSrc.slice(incAt, guardTryAt)),
);
check(
  "QA-D316-20: единая функция снятия счётчика PL-106",
  indexSrc.includes("function releaseNonIsolatedRun(checkoutKey: string | null): void") &&
    (indexSrc.match(/releaseNonIsolatedRun\(/g) || []).length >= 3,
);

// QA-D316-18: пропуск из-за чужого checkout-lock принимается в обёртке ПОСЛЕ
// того, как бэкенд ОС сообщил об успехе /run. Node обязан увидеть lock до запуска
// и вернуть skipped/reason, иначе run_task_now показывает success:true.
const root18 = path.join(process.cwd(), `qa-d316-18-test-${process.pid}`);
fs.mkdirSync(root18, { recursive: true });
const lock18 = checkoutLockPath(root18);
const expectedKey18 = crypto
  .createHash("sha256")
  .update(root18, "utf8")
  .digest("hex")
  .slice(0, 16);
check(
  "QA-D316-18: путь checkout-lock совпадает с хешем PowerShell-обёртки",
  path.basename(lock18) === `checkout-${expectedKey18}.lock`,
);
fs.writeFileSync(lock18, `${process.pid}-${new Date().toISOString()}`);
const verdict18 = await activeCheckoutLock(root18);
check(
  "QA-D316-18: активный checkout-lock определяется по живому PID",
  verdict18 !== null && verdict18.reason.includes("PL-121"),
);
// ST-96.5: владелец и PID из lock-токена должны попадать в причину пропуска.
fs.writeFileSync(lock18, `${process.pid}-${new Date().toISOString()}-owner=ST70-PR-BODIES`);
const verdict96 = await activeCheckoutLock(root18);
check(
  "ST-96.5: verdict содержит owner, PID и подсказку про worktree",
  verdict96 !== null &&
    verdict96.owner === "ST70-PR-BODIES" &&
    verdict96.pid === process.pid &&
    verdict96.reason.includes("ST70-PR-BODIES") &&
    verdict96.reason.includes(String(process.pid)) &&
    verdict96.reason.includes("worktree"),
  verdict96,
);
fs.writeFileSync(lock18, `99999999-${new Date().toISOString()}`);
check(
  "QA-D316-18: lock с мёртвым PID считается осиротевшим",
  (await activeCheckoutLock(root18)) === null,
);
fs.writeFileSync(lock18, `${process.pid}-${new Date().toISOString()}-owner=ST70-PR-BODIES`);

const taskName18 = `qa-d316-18-${process.pid}`;
saveTask({
  name: taskName18,
  schedule: "once",
  prompt: "QA-D316-18: проверка пропуска по checkout-lock",
  workingDirectory: root18,
});
let backendCalled18 = false;
const backend18 = {
  platform: process.platform,
  title: "test",
  async runTask() {
    backendCalled18 = true;
    return { alreadyRunning: false };
  },
};
const result18 = await runTaskNow(taskName18, backend18);
check(
  "QA-D316-18: runTaskNow возвращает skipped с причиной PL-121",
  result18.skipped === true && /PL-121/.test(result18.reason ?? ""),
);
check(
  "ST-96.5: причина run_task_now называет владельца лока и PID",
  (result18.reason ?? "").includes("ST70-PR-BODIES") &&
    (result18.reason ?? "").includes(String(process.pid)) &&
    (result18.reason ?? "").includes("worktree"),
  result18.reason,
);
check("QA-D316-18: бэкенд ОС не вызывается при активном checkout-lock", backendCalled18 === false);
deleteTask(taskName18);
fs.rmSync(lock18, { force: true });
fs.rmSync(root18, { recursive: true, force: true });
check(
  "QA-D316-18: run_task_now превращает skipped в success:false",
  indexSrc.includes("if (skipped)") && /success:\s*false/.test(indexSrc),
);

// ST-80.3: короткое окно опроса не должно оставлять вызывающего с голым
// runIdDeferred — ответ обязан объяснять причину и ближайший запланированный
// запуск, иначе отложенный once/cron выглядит потерянным.
const deferredOnce = describeDeferredRun({
  taskName: "ST80.3-PROBE",
  triggerType: "once",
  nextRun: "2027-01-01T00:00:00.000Z",
  pollMs: 2500,
});
check("ST-80.3: describeDeferredRun возвращает deferred:true", deferredOnce.deferred === true);
check(
  "ST-80.3: reason называет задачу и тип триггера",
  deferredOnce.reason.includes("ST80.3-PROBE") && deferredOnce.reason.includes("once"),
);
check(
  "ST-80.3: reason содержит окно ожидания и подсказки get_history/get_task_logs",
  deferredOnce.reason.includes("2.5 с") &&
    deferredOnce.reason.includes("get_history") &&
    deferredOnce.reason.includes("get_task_logs"),
  deferredOnce.reason,
);
check(
  "ST-80.3: nextRun возвращается вызывающему без изменений",
  deferredOnce.nextRun === "2027-01-01T00:00:00.000Z",
);
const deferredCron = describeDeferredRun({
  taskName: "ST80.3-CRON",
  triggerType: "cron",
  nextRun: null,
  pollMs: 1000,
});
check(
  "ST-80.3: без nextRun отдаётся null, а не выдуманное время",
  deferredCron.nextRun === null && deferredCron.reason.includes("cron"),
);
check(
  "ST-80.3: run_task_now отдаёт reason/nextRun рядом с runIdDeferred",
  indexSrc.includes("describeDeferredRun({") &&
    indexSrc.includes("nextRun: computeTaskNextRun(definition)") &&
    indexSrc.includes("runIdDeferred: true") &&
    indexSrc.includes("...deferred"),
);

// QA-HYB-7: deferred без подтверждения старта называл «принят» вслепую —
// вызывающий не отличал медленный старт от потерянного запуска.
const hyb7Now = new Date("2026-12-12T00:00:00.000Z");
const hyb7Lost = describeDeferredRun({
  taskName: "QA-HYB7-PROBE",
  triggerType: "once",
  nextRun: "2030-01-01T00:00:00.000Z",
  pollMs: 2500,
  startConfirmed: false,
  confirmWindowMs: 10000,
  now: hyb7Now,
});
check("QA-HYB-7: без подтверждения startConfirmed=false", hyb7Lost.startConfirmed === false);
check(
  "QA-HYB-7: lostAfter = now + FORCE_FILE_TTL_MS (120 с)",
  hyb7Lost.lostAfter === "2026-12-12T00:02:00.000Z",
  hyb7Lost.lostAfter,
);
check(
  "QA-HYB-7: reason называет потерю и безопасный повтор после lostAfter",
  hyb7Lost.reason.includes("запуск потерян") && hyb7Lost.reason.includes(hyb7Lost.lostAfter),
  hyb7Lost.reason,
);
const hyb7Confirmed = describeDeferredRun({
  taskName: "QA-HYB7-PROBE",
  triggerType: "once",
  nextRun: null,
  pollMs: 2500,
  startConfirmed: true,
  confirmationSource: "force-marker",
  now: hyb7Now,
});
check(
  "QA-HYB-7: подтверждённый старт называет источник и не объявляет потерю",
  hyb7Confirmed.startConfirmed === true &&
    hyb7Confirmed.confirmationSource === "force-marker" &&
    hyb7Confirmed.lostAfter === undefined &&
    hyb7Confirmed.reason.includes("force-marker"),
);
check(
  "QA-HYB-7: хендлер опрашивает force-маркер/лог и пишет аудит неподтверждённого старта",
  handlerSrc.includes("AGENT_STEWARD_RUN_START_CONFIRM_MS") &&
    indexSrc.includes("forceFilePath(name)") &&
    handlerSrc.includes("run.start_unconfirmed") &&
    handlerSrc.includes("confirmationSource"),
);

// ST-113.2: голый ID задачи в SCOPE — это ссылка на находку, а не путь.
// Раньше `.2` в `ST-86.2` проходил проверку расширения, и pre-flight PL-79/PL-82
// отклонял задачу как «несуществующий путь».
const bareIds = ["SCOPE: ST-86.2", "SCOPE: PL-79", "SCOPE: QA-D316-3"];
for (const prompt of bareIds) {
  const paths = extractScopePaths(prompt);
  check(
    `ST-113.2: голый ID не считается путём (${prompt.replace("SCOPE: ", "")})`,
    paths.length === 0,
    paths,
  );
  const preflight = preflightScope(prompt, process.cwd());
  check(
    `ST-113.2: pre-flight не падает на голом ID (${prompt.replace("SCOPE: ", "")})`,
    preflight.ok === true && preflight.missing.length === 0,
    preflight,
  );
}
const mixedBareId = extractScopePaths("SCOPE: ST-86.2, src/index.ts, CHANGELOG.md");
check(
  "ST-113.2: реальные пути рядом с голым ID по-прежнему разбираются",
  JSON.stringify(mixedBareId) === JSON.stringify(["src/index.ts", "CHANGELOG.md"]),
  mixedBareId,
);
check(
  "ST-113.2: путь с ID-подобным именем файла не отбрасывается",
  JSON.stringify(extractScopePaths("SCOPE: docs/ST-86.2")) === JSON.stringify(["docs/ST-86.2"]),
  extractScopePaths("SCOPE: docs/ST-86.2"),
);

console.log(`\n${passed}/${passed + failed} OK`);
if (failed > 0) {
  console.error(`Провалено: ${failed}`);
  process.exit(1);
}
