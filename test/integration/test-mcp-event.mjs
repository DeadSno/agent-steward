/**
 * ST-65.43/ST-65.47: регрессии доставки mcp-event при занятом чек-ауте.
 * Событие должно возвращаться как структурированный `deferred` с ожидаемым
 * временем повтора, а не теряться в skipped/start_failed без продолжения.
 * Запуск: node test-mcp-event.mjs (после npm run build).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-scheduler-mcp-event-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const {
  createToolHandlers,
  emitEventCore,
  eventDeferredRun,
  isCheckoutBusyError,
  EVENT_DEFERRED_RETRY_MS,
  emitEventSuccess,
  emitEventPartial,
  eventCheckoutDeferralNote,
} = await import("../../dist/index.js");
const { checkoutLockPath } = await import("../../dist/core/scope-check.js");
const { LOCK_DIR } = await import("../../dist/types.js");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? "OK  " : "FAIL"} ${name}`);
  if (!cond && detail !== undefined) {
    console.log(`     detail: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }
}

// Чистые функции: отложенная доставка и распознавание занятого чек-аута.
const deferred = eventDeferredRun("probe", "PL-121: чек-аут занят");
check(
  "ST-65.43: deferred содержит имя, причину и время повтора",
  deferred.name === "probe" &&
    deferred.reason.includes("PL-121") &&
    deferred.retryAfterMs === EVENT_DEFERRED_RETRY_MS &&
    deferred.retryAfterMs > 0,
  deferred
);
check(
  "ST-65.43: PL-121 распознан как занятый чек-аут",
  isCheckoutBusyError("PL-121: в чек-ауте уже идёт другая задача") === true,
  null
);
check(
  "ST-65.47: PL-106 распознан как занятый чек-аут",
  isCheckoutBusyError("PL-106: уже запущена другая задача без worktree") === true,
  null
);
check(
  "ST-65.47: обычная ошибка задачи не считается занятым чек-аутом",
  isCheckoutBusyError("ENOENT: no such file") === false,
  null
);
check(
  "ST-65.38: нестартовавшие подписчики дают success:false",
  emitEventSuccess(1, 0) === false && emitEventSuccess(0, 0) === true,
  null
);
check(
  "ST-65.38: частичная доставка помечается partial",
  emitEventPartial(2, 1, 1) === true,
  null
);
check(
  "ST-114.4: worktree-подписчик получает явную ноту про неизолирующий checkout-lock",
  eventCheckoutDeferralNote({ name: "wt-probe", worktree: true, owner: "ST70-PR-BODIES" }).includes("ST-114.4") &&
    eventCheckoutDeferralNote({ name: "wt-probe", worktree: true }).includes("worktree:true") &&
    eventCheckoutDeferralNote({ name: "wt-probe", worktree: true, owner: "ST70-PR-BODIES" }).includes("ST70-PR-BODIES"),
  null
);
check(
  "ST-114.4: без worktree ноты нет (обычный deferred не шумит)",
  eventCheckoutDeferralNote({ name: "plain-probe" }) === "" &&
    eventCheckoutDeferralNote({ name: "plain-probe", worktree: false }) === "",
  null
);

// Живой зонд: mcp-event подписчик с занятым checkout-lock.
const checkoutRoot = path.join(tempRoot, "checkout");
fs.mkdirSync(checkoutRoot, { recursive: true });
fs.mkdirSync(LOCK_DIR, { recursive: true });
const handlers = await createToolHandlers();
const created = JSON.parse(
  (await handlers.schedule_task({
    name: "st65-event-probe",
    prompt: "[ST-65] read-only event probe",
    triggerType: "mcp-event",
    mcpEvent: { event: "st65.probe.event" },
    workingDirectory: checkoutRoot,
    allowedTools: ["read", "grep"],
  })).content
);
check("ST-65.43: подписчик mcp-event создан", created.success === true, created);

const lockPath = checkoutLockPath(checkoutRoot);
fs.writeFileSync(
  lockPath,
  `${process.pid}-${new Date().toISOString()}-owner=ST70-PR-BODIES`,
  "utf8"
);
try {
  const result = await emitEventCore("st65.probe.event", { marker: "st65" });
  check(
    "ST-65.43: занятый чек-аут даёт skipped + deferredRuns",
    result.code === "skipped" &&
      result.success === false &&
      Array.isArray(result.skipped) &&
      result.skipped.length === 1 &&
      Array.isArray(result.deferredRuns) &&
      result.deferredRuns.length === 1 &&
      result.deferredRuns[0].name === "st65-event-probe" &&
      result.deferredRuns[0].retryAfterMs > 0 &&
      result.message.includes("ST-65.43"),
    result
  );
  const reason96 = String(result.deferredRuns?.[0]?.reason ?? "");
  check(
    "ST-96.5: причина отложенного события называет владельца, PID и worktree",
    reason96.includes("ST70-PR-BODIES") &&
      reason96.includes(String(process.pid)) &&
      reason96.includes("worktree"),
    reason96
  );
} finally {
  fs.rmSync(lockPath, { force: true });
  await handlers.delete_task({ name: "st65-event-probe" });
}

// ST-143.7 (суперсессия ST-114.4): подписчик с worktree:true изолирован —
// занятый ОСНОВНОЙ чек-аут его не откладывает на emit-слое (pre-check PL-121
// пропускается), а PS-обёртка ключует свой lock по фактическому worktree.
// Утверждения платформо-робастны: triggered или failed-fast запуск — оба
// доказывают отсутствие deferral; deferredRuns/skipped не должны содержать пробу.
const wtCheckoutRoot = path.join(tempRoot, "checkout-st1437");
fs.mkdirSync(wtCheckoutRoot, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: wtCheckoutRoot });
execFileSync("git", ["-c", "user.email=st1437@test", "-c", "user.name=ST1437", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: wtCheckoutRoot });
const wtCreated = JSON.parse(
  (await handlers.schedule_task({
    name: "st1437-event-probe",
    prompt: "[ST-143.7] read-only worktree event probe",
    triggerType: "mcp-event",
    mcpEvent: { event: "st1437.probe.event" },
    workingDirectory: wtCheckoutRoot,
    worktree: true,
    allowedTools: ["read", "grep"],
  })).content
);
check("ST-143.7: worktree-подписчик создан", wtCreated.success === true, wtCreated);
const wtLockPath = checkoutLockPath(wtCheckoutRoot);
fs.writeFileSync(wtLockPath, `${process.pid}-${new Date().toISOString()}-owner=ST1437-OWNER`, "utf8");
try {
  const wtResult = await emitEventCore("st1437.probe.event", { marker: "st1437" });
  const wtDeferredNames = (wtResult.deferredRuns ?? []).map((entry) => entry?.name);
  const wtSkippedNames = (wtResult.skipped ?? []).map((entry) => (typeof entry === "string" ? entry : entry?.name));
  // SCOPE-3: pre-check PL-121 пропущен для worktree-подписчика; downstream
  // PL-126 (worktree обёртки) — не checkout-deferral и не ST-114.4.
  check(
    "ST-143.7: worktree-подписчик НЕ отложен основным чек-аутом (нет PL-121 deferral)",
    !wtDeferredNames.includes("st1437-event-probe") &&
      !String(wtResult.message).includes("ST-114.4"),
    wtResult
  );
} finally {
  fs.rmSync(wtLockPath, { force: true });
  await handlers.delete_task({ name: "st1437-event-probe" });
}

// ST-96.3: повтор события с тем же eventId, уже отложенного из-за PL-121,
// схлопывается; после освобождения чек-аута тот же ID должен запуститься.
const dedupEvent = "st96.deferred.dedup.event";
const dedupTask = "st96-deferred-dedup-probe";
const dedupCheckoutRoot = path.join(tempRoot, "checkout-st96");
fs.mkdirSync(dedupCheckoutRoot, { recursive: true });
const dedupCreated = JSON.parse(
  (await handlers.schedule_task({
    name: dedupTask,
    prompt: "[ST-96.3] read-only deferred dedup probe",
    triggerType: "mcp-event",
    mcpEvent: { event: dedupEvent },
    workingDirectory: dedupCheckoutRoot,
    allowedTools: ["read", "grep"],
  })).content
);
check("ST-96.3: подписчик mcp-event создан", dedupCreated.success === true, dedupCreated);
const dedupLock = checkoutLockPath(dedupCheckoutRoot);
fs.writeFileSync(
  dedupLock,
  `${process.pid}-${new Date().toISOString()}-owner=ST96-DEFERRED`,
  "utf8"
);
try {
  const first = await emitEventCore(dedupEvent, { eventId: "st96-dedup-1" }, undefined, "st96-dedup-1");
  check(
    "ST-96.3: первое отложенное событие создаёт один deferred",
    first.code === "skipped" &&
      first.skipped.length === 1 &&
      first.deferredRuns.length === 1 &&
      first.deduplicated.length === 0,
    first
  );
  const repeat = await emitEventCore(dedupEvent, { eventId: "st96-dedup-1" }, undefined, "st96-dedup-1");
  check(
    "ST-96.3: повтор того же eventId не плодит отложенный запуск",
    repeat.code === "skipped" &&
      repeat.skipped.length === 0 &&
      repeat.deferredRuns.length === 0 &&
      repeat.deduplicated.length === 1 &&
      repeat.deduplicated[0] === dedupTask &&
      repeat.message.includes("ST-96.3"),
    repeat
  );
  const other = await emitEventCore(dedupEvent, { eventId: "st96-dedup-2" }, undefined, "st96-dedup-2");
  check(
    "ST-96.3: другой eventId по-прежнему откладывается",
    other.deferredRuns.length === 1 && other.deduplicated.length === 0,
    other
  );
  fs.rmSync(dedupLock, { force: true });
  const retry = await emitEventCore(dedupEvent, { eventId: "st96-dedup-1" }, undefined, "st96-dedup-1");
  check(
    "ST-96.3: после освобождения чек-аута тот же eventId запускается",
    retry.deduplicated.length === 0 && retry.triggered.includes(dedupTask),
    retry
  );
} finally {
  fs.rmSync(dedupLock, { force: true });
  await handlers.delete_task({ name: dedupTask });
}

const empty = await emitEventCore("st65.no.subscribers", {});
check(
  "ST-65.43: аддитивное поле deferredRuns не ломает no_subscribers",
  empty.code === "no_subscribers" && Array.isArray(empty.deferredRuns) && empty.deferredRuns.length === 0,
  empty
);

const source = fs.readFileSync(path.resolve("src/index.ts"), "utf8");
check(
  "ST-65.47: обе ветви (PL-121 и PL-106) добавляют deferred",
  source.includes("deferredRuns.push(eventDeferredRun(def.name, deferralReason))") &&
    source.includes("if (isCheckoutBusyError(error))") &&
    source.includes("deferredRuns.push(eventDeferredRun(def.name, `${error}${checkoutNote}`))") &&
    source.includes("eventCheckoutDeferralNote({"),
  "src/index.ts wiring"
);

const failed = results.filter((r) => !r.ok);
console.log(`\nMCP event: ${results.length - failed.length}/${results.length} проверок пройдено.`);
process.exit(failed.length > 0 ? 1 : 0);
