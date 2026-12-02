/**
 * ST-65.43/ST-65.47: регрессии доставки mcp-event при занятом чек-ауте.
 * Событие должно возвращаться как структурированный `deferred` с ожидаемым
 * временем повтора, а не теряться в skipped/start_failed без продолжения.
 * Запуск: node test-mcp-event.mjs (после npm run build).
 */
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
} = await import("./dist/index.js");
const { checkoutLockPath } = await import("./dist/core/scheduler/run-now.js");
const { LOCK_DIR } = await import("./dist/types.js");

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

const empty = await emitEventCore("st65.no.subscribers", {});
check(
  "ST-65.43: аддитивное поле deferredRuns не ломает no_subscribers",
  empty.code === "no_subscribers" && Array.isArray(empty.deferredRuns) && empty.deferredRuns.length === 0,
  empty
);

const source = fs.readFileSync(path.resolve("src/index.ts"), "utf8");
check(
  "ST-65.47: обе ветви (PL-121 и PL-106) добавляют deferred",
  source.includes("deferredRuns.push(eventDeferredRun(def.name, activeLock.reason))") &&
    source.includes("deferredRuns.push(eventDeferredRun(def.name, skippedRun.reason))") &&
    source.includes("if (isCheckoutBusyError(error))") &&
    source.includes("deferredRuns.push(eventDeferredRun(def.name, error))"),
  "src/index.ts wiring"
);

const failed = results.filter((r) => !r.ok);
console.log(`\nMCP event: ${results.length - failed.length}/${results.length} проверок пройдено.`);
process.exit(failed.length > 0 ? 1 : 0);
