// PROD-11: Telegram actionable approvals + дайджест (волна B2).
//
// Проверяем:
//  1. buildTelegramDigestActions: pending-сортировка (старейший первым), фильтр
//     не-pending, маскировка секрета в имени задачи, дедлайн/автоотклонение,
//     переполнение >10, cap-строки 80/100 и факт без алерта, маршрутный контекст,
//     review-ссылка /#missions, дедуп-ключ стабилен при перестановке;
//  2. sendActionableDigest: disabled — транспорт не тронут; повторный ключ —
//     duplicate; падение транспорта — fail-open {sent:false, reason};
//  3. единое состояние одобрения: inline-кнопка Telegram (дефолтные deps,
//     реальный decideApprovalPanel на temp-БД) одобряет и пишет аудит; уже
//     решённое через dashboard не находится Telegram-кнопкой; чужой чат —
//     нет прав; reject-кнопка отклоняет.
import path from "node:path";
import { createTestHomeSync, removeTestHomeSync } from "../../scripts/test-home.mjs";

const { root: tempRoot } = createTestHomeSync("agent-steward-telegram-digest-");
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");
process.env.OPENCODE_SCHEDULER_DB = path.join(tempRoot, "scheduler.db");

let okCount = 0;
let failCount = 0;
function check(label, cond) {
  if (cond) {
    okCount++;
    console.log(`OK: ${label}`);
  } else {
    failCount++;
    console.error(`FAIL: ${label}`);
  }
}

const {
  TELEGRAM_DIGEST_FORMAT,
  TELEGRAM_DIGEST_SCHEMA_VERSION,
  buildTelegramDigestActions,
  formatActionableDigestMessage,
  sendActionableDigest,
} = await import("../../dist/core/telegram-digest.js");
const telegram = await import("../../dist/core/telegram.js");
const audit = await import("../../dist/core/audit.js");
const approvalsApi = await import("../../dist/core/approval-api.js");
const { initDb, closeDb } = await import("../../dist/db/index.js");
initDb();

// ---------- 1) чистые билдеры ----------
function pending(overrides = {}) {
  return {
    requestId: "req-aaa",
    taskName: "fix-login",
    riskClass: "R2",
    status: "pending",
    createdAt: "2026-12-21T10:00:00.000Z",
    expiresAt: null,
    autoReject: false,
    ...overrides,
  };
}

const actions = buildTelegramDigestActions({
  pendingApprovals: [
    pending({ requestId: "req-newer", taskName: "newer-task", createdAt: "2026-12-21T12:00:00.000Z" }),
    pending({ requestId: "req-done", taskName: "done-task", status: "approved", createdAt: "2026-12-21T09:00:00.000Z" }),
    pending({
      requestId: "req-older-secret",
      taskName: "deploy TOKEN=supersecretvalue",
      createdAt: "2026-12-21T08:00:00.000Z",
      expiresAt: "2026-12-22T08:00:00.000Z",
      autoReject: true,
    }),
  ],
  reviewUrl: "http://localhost:4310",
});
const joined = actions.lines.join("\n");
check("digest: формат/schemaVersion", actions.format === TELEGRAM_DIGEST_FORMAT && actions.schemaVersion === TELEGRAM_DIGEST_SCHEMA_VERSION);
check("digest: pendingCount=2 (не-pending отфильтрован)", actions.pendingCount === 2);
check("digest: заголовок ожидания", actions.lines[0] === "⏳ Ожидают решения: 2");
check("digest: старейший первым", actions.lines[1].includes("deploy") && !actions.lines[1].includes("newer-task"));
check("digest: секрет в имени задачи замаскирован", !joined.includes("supersecretvalue"));
check("digest: риск-класс в строке", actions.lines[1].includes("[R2]"));
check("digest: дедлайн и автоотклонение", actions.lines[1].includes("дедлайн 2026-12-22T08:00:00.000Z") && actions.lines[1].includes("автоотклонение по таймауту"));
check("digest: подсказка действия", joined.includes("кнопки Approve/Reject") && joined.includes("/approve"));
check("digest: review-ссылка на доску миссий", actions.lines.includes("Ревью: http://localhost:4310/#missions"));

// переполнение >10
const many = Array.from({ length: 12 }, (_, i) =>
  pending({ requestId: `req-many-${i}`, taskName: `task-${i}`, createdAt: `2026-12-21T1${i < 10 ? "0" : "1"}:00:00.000Z` }),
);
const overflow = buildTelegramDigestActions({ pendingApprovals: many });
check("digest: переполнение показывает ещё 2", overflow.lines.some((line) => line.includes("…и ещё 2")));

// cap-строки
const capBase = { spentWeekUsd: 40, spentMonthUsd: 200, weeklyCap: 100, monthlyCap: 500, alert80: false, alert100: false, holdCloud: false };
const cap80 = buildTelegramDigestActions({ cap: { ...capBase, alert80: true, spentWeekUsd: 85 } });
check("digest: cap 80% строка", cap80.lines.some((line) => line.includes("🟠 Cloud cap 80%") && line.includes("$85.0000")));
const cap100 = buildTelegramDigestActions({ cap: { ...capBase, alert100: true, holdCloud: true, spentWeekUsd: 120 } });
check("digest: cap 100% строка", cap100.lines.some((line) => line.includes("🔴 Cloud cap 100%")));
const capQuiet = buildTelegramDigestActions({ cap: capBase });
check("digest: cap без алерта — фактическая строка", capQuiet.lines.some((line) => line.includes("Cloud cap:") && line.includes("(алерты 80/100 не сработали)")));
const capNone = buildTelegramDigestActions({ cap: null });
check("digest: cap null — ни одной cap-строки", !capNone.lines.some((line) => line.includes("Cloud cap")));

// маршрутный контекст
const routed = buildTelegramDigestActions({
  routeCost: { routeReason: "local-first", routeSource: "router", executor: "opencode", costUsd: 0.0123, tokens: 1500 },
});
check(
  "digest: последний маршрут/стоимость/токены",
  routed.lines.some((line) => line.includes("Последний маршрут: local-first") && line.includes("исполнитель opencode") && line.includes("$0.0123") && line.includes("1500")),
);
const noRoute = buildTelegramDigestActions({ routeCost: null });
check("digest: маршрут отсутствует — строки нет", !noRoute.lines.some((line) => line.includes("Последний маршрут")));

// дедуп-ключ
const keyA = buildTelegramDigestActions({ pendingApprovals: [pending({ requestId: "k1" }), pending({ requestId: "k2", createdAt: "2026-12-21T11:00:00.000Z" })] });
const keyB = buildTelegramDigestActions({ pendingApprovals: [pending({ requestId: "k2", createdAt: "2026-12-21T11:00:00.000Z" }), pending({ requestId: "k1" })] });
check("digest: dedupKey стабилен при перестановке", keyA.dedupKey === keyB.dedupKey && keyA.dedupKey.length === 16);
const keyC = buildTelegramDigestActions({ pendingApprovals: [pending({ requestId: "k3" })] });
check("digest: dedupKey меняется при другом наборе", keyC.dedupKey !== keyA.dedupKey);

// formatActionableDigestMessage
check("digest: format дописывает actionable", formatActionableDigestMessage("база", routed) === `база\n\n${routed.lines.join("\n")}`);
const emptyActions = buildTelegramDigestActions({});
check("digest: format без действий — база без изменений", formatActionableDigestMessage("база", emptyActions) === "база" && emptyActions.hasActions === false);

// ---------- 2) sendActionableDigest (fake transport) ----------
let transportCalls = 0;
const okTransport = async () => {
  transportCalls++;
  return true;
};
const seen = new Set();
const disabled = await sendActionableDigest({ transport: okTransport, enabled: false, text: "x", dedupKey: "deadbeefdeadbeef", seen });
check("send: disabled — fail-open без транспорта", disabled.sent === false && disabled.reason === "disabled" && transportCalls === 0);
const first = await sendActionableDigest({ transport: okTransport, enabled: true, text: "x", dedupKey: "deadbeefdeadbeef", seen });
check("send: первый раз отправлен и ключ запомнен", first.sent === true && transportCalls === 1 && seen.has("deadbeefdeadbeef"));
const repeat = await sendActionableDigest({ transport: okTransport, enabled: true, text: "x", dedupKey: "deadbeefdeadbeef", seen });
check("send: повтор — duplicate, транспорт не вызван", repeat.sent === false && repeat.reason === "duplicate" && transportCalls === 1);
const throwing = await sendActionableDigest({
  transport: async () => {
    throw new Error("network down");
  },
  enabled: true,
  text: "x",
  dedupKey: "cafebabecafebabe",
  seen,
});
check("send: падение транспорта — fail-open без исключения", throwing.sent === false && throwing.reason === "transport-failed" && !seen.has("cafebabecafebabe"));
const refused = await sendActionableDigest({ transport: async () => false, enabled: true, text: "x", dedupKey: "0123456789abcdef", seen });
check("send: транспорт вернул false — transport-failed", refused.sent === false && refused.reason === "transport-failed");

// ---------- 3) единое состояние одобрения (temp-БД, дефолтные deps) ----------
audit.requestApproval({
  requestId: "prod11-tg-1",
  taskName: "fix-login",
  riskClass: "R2",
  runRef: "run-11",
  reason: "проверка telegram",
  actor: "mcp",
  source: "test-telegram-digest",
  diff: "+ правка",
});
const panel = approvalsApi.listApprovalPanel({ limit: 50 });
const panelActions = buildTelegramDigestActions({ pendingApprovals: panel.approvals });
check(
  "state: дайджест видит реальное pending-одобрение из БД",
  panel.success === true && panelActions.pendingCount === 1 && panelActions.lines.join("\n").includes("fix-login"),
);

function callbackUpdate(data, chatId = 42) {
  return {
    callback_query: {
      id: "cb-1",
      from: { id: 42 },
      message: { chat: { id: chatId }, message_id: 7 },
      data,
    },
  };
}
const settings = { notifications: { telegram: { enabled: true, chatId: "42" } } };
const keyboard = telegram.buildApprovalKeyboard("prod11-tg-1");
const approveData = keyboard.inline_keyboard[0][0].callback_data;
const rejectData = keyboard.inline_keyboard[0][1].callback_data;
check("state: клавиатура содержит callback_data кнопок", typeof approveData === "string" && typeof rejectData === "string");

const approved = await telegram.handleTelegramApprovalCallback(callbackUpdate(approveData), settings);
check("state: Telegram approve успешен", approved.ok === true && approved.decision === "approve");
check("state: статус approved в той же БД", audit.getApproval("prod11-tg-1")?.status === "approved");
const auditAfterApprove = JSON.stringify(audit.readAuditLog({ limit: 50 }));
check("state: аудит approval.approved записан", auditAfterApprove.includes("approval.approved"));

// уже решённое через dashboard не находится кнопкой Telegram
audit.requestApproval({
  requestId: "prod11-tg-2",
  taskName: "second-task",
  riskClass: "R2",
  runRef: "run-12",
  reason: "решён через доску",
  actor: "mcp",
  source: "test-telegram-digest",
  diff: "+ правка",
});
const boardDecide = await approvalsApi.decideApprovalPanel("prod11-tg-2", "reject", "dashboard", { source: "test-telegram-digest" });
check("state: dashboard отклонил до Telegram", boardDecide.success === true && boardDecide.approval?.status === "rejected");
const kb2 = telegram.buildApprovalKeyboard("prod11-tg-2");
const lateClick = await telegram.handleTelegramApprovalCallback(callbackUpdate(kb2.inline_keyboard[0][0].callback_data), settings);
check("state: кнопка по уже решённому запросу не находит pending", lateClick.ok === false && lateClick.text.includes("не найден"));
check("state: первое решение не перезаписано", audit.getApproval("prod11-tg-2")?.status === "rejected");

// чужой чат и отключённый Telegram
audit.requestApproval({
  requestId: "prod11-tg-3",
  taskName: "third-task",
  riskClass: "R2",
  runRef: "run-13",
  reason: "чужой чат",
  actor: "mcp",
  source: "test-telegram-digest",
  diff: "+ правка",
});
const kb3 = telegram.buildApprovalKeyboard("prod11-tg-3");
const wrongChat = await telegram.handleTelegramApprovalCallback(callbackUpdate(kb3.inline_keyboard[0][1].callback_data, 999), settings);
check("state: чужой chatId — нет прав, статус не тронут", wrongChat.ok === false && wrongChat.text.includes("Нет прав") && audit.getApproval("prod11-tg-3")?.status === "pending");
const disabledTg = await telegram.handleTelegramApprovalCallback(callbackUpdate(kb3.inline_keyboard[0][1].callback_data), {
  notifications: { telegram: { enabled: false, chatId: "42" } },
});
check("state: telegram выключен — fail, статус не тронут", disabledTg.ok === false && disabledTg.text.includes("отключены") && audit.getApproval("prod11-tg-3")?.status === "pending");

// reject из правильного чата
const rejected = await telegram.handleTelegramApprovalCallback(callbackUpdate(kb3.inline_keyboard[0][1].callback_data), settings);
check("state: Telegram reject отклоняет", rejected.ok === true && rejected.decision === "reject" && audit.getApproval("prod11-tg-3")?.status === "rejected");

closeDb();
removeTestHomeSync(tempRoot);
console.log(`Итого: OK=${okCount} FAIL=${failCount}`);
process.exitCode = failCount > 0 ? 1 : 0;
