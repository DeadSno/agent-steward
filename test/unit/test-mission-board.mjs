// PROD-9: Missions board + review (волна B2).
//
// Проверяем:
//  1. карточка: gate-отчёт/маршрут/стоимость/исход из ledger-исхода, подбор по runRef и по taskType;
//  2. diff реального прогона виден, но секреты замаскированы, опасный путь срезан до последних сегментов;
//  3. сортировка доски: pending первыми, затем createdAt desc; autoMerge всегда false;
//  4. follow-up из комментария: детерминированное имя, paused, once 2030, промпт с замаскированным комментарием;
//  5. decide через approval-api на temp-БД: approve пишет аудит/статус, повторное решение не перезаписывает;
//  6. физический HTTP-smoke: GET /api/missions, POST decide (200/400), POST comment (201/400), HTML с секцией миссий.
import path from "node:path";
import { createTestHomeSync, removeTestHomeSync } from "../../scripts/test-home.mjs";

const { root: tempRoot } = createTestHomeSync("agent-steward-mission-board-");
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
  MISSION_BOARD_FORMAT,
  MISSION_BOARD_SCHEMA_VERSION,
  maskMissionDiff,
  maskMissionPath,
  buildMissionCard,
  buildMissionBoard,
  resolveMissionGateOutcome,
  validateMissionComment,
  followUpTaskFromComment,
} = await import("../../dist/core/mission-board.js");
const audit = await import("../../dist/core/audit.js");
const approvalsApi = await import("../../dist/core/approval-api.js");
const { initDb, closeDb } = await import("../../dist/db/index.js");
const { startDashboardServer, closeDashboardServer } = await import("../../dist/server.js");
initDb();

// ---------- фикстуры ----------
function approval(overrides = {}) {
  return {
    requestId: "req-1",
    taskName: "fix-login",
    riskClass: "R2",
    runRef: "run-42",
    reason: "нужен доступ к прод-секретам?",
    status: "pending",
    decision: null,
    decidedBy: null,
    decidedAt: null,
    requestedBy: "mcp",
    createdAt: "2026-12-21T10:00:00.000Z",
    expiresAt: null,
    autoReject: false,
    diff: "+ const t = process.env.TOKEN=supersecret12345;\n+ ok",
    ...overrides,
  };
}
function outcome(overrides = {}) {
  return {
    runId: "run-42",
    outcomeKey: "oc-run-42",
    taskType: "fix-login",
    verdict: "pass",
    firstPass: 1,
    gateType: "shell",
    routeReason: "local gate present",
    routeSource: "hybrid-router",
    executor: "local",
    modelVersion: "qwen3-8b",
    costUsd: 0.0012,
    tokens: 1234,
    createdAt: "2026-12-21T09:00:00.000Z",
    ...overrides,
  };
}

// ---------- 1) карточка и подбор gate-исхода ----------
const board1 = buildMissionBoard({
  approvals: [approval()],
  gateOutcomes: [outcome()],
  generatedAt: "2026-12-21T11:00:00.000Z",
});
check("board: format/schema", board1.format === MISSION_BOARD_FORMAT && board1.schemaVersion === MISSION_BOARD_SCHEMA_VERSION);
check("board: одна карточка, pendingCount=1", board1.cards.length === 1 && board1.pendingCount === 1);
const card = board1.cards[0];
check("card: gate подобран по runRef", card.gateMatch === "runRef");
check("card: verdict/route из ledger", card.gate?.verdict === "pass" && card.gate?.routeReason === "local gate present");
check("card: firstPass number 1 → true", card.gate?.firstPass === true);
check("card: cost tokens/usd", card.cost?.tokens === 1234 && card.cost?.costUsd === 0.0012);
check("card: autoMerge запрещён", card.autoMerge === false);

const byTask = buildMissionCard({
  approval: approval({ runRef: "run-other" }),
  ...(() => {
    const r = resolveMissionGateOutcome(approval({ runRef: "run-other" }), [outcome()]);
    return { gateOutcome: r.outcome, gateMatch: r.match };
  })(),
});
check("card: fallback-подбор по taskType", byTask.gateMatch === "taskType");

const noGate = buildMissionCard({ approval: approval({ taskName: "no-outcome-task", runRef: null }) });
check("card: без исхода gate честно null", noGate.gate === null && noGate.gateMatch === null && noGate.cost === null);

// ---------- 2) маскировка ----------
check("mask: секрет из diff вырезан", !maskMissionDiff("+ TOKEN=supersecret12345").includes("supersecret12345"));
check("card: diff маскируется", !card.diff.includes("supersecret12345") && card.diff.includes("+ ok"));
check("mask: длинный diff обрезан до 4000", maskMissionDiff("x".repeat(5000)).length === 4000);
check(
  "mask path: абсолютный префикс и пользователь срезаны",
  maskMissionPath("C:\\Users\\secretuser\\repo\\wt-42") === "repo/wt-42",
);
const wtCard = buildMissionCard({
  approval: approval(),
  worktree: { branch: "run/fix-login", baseCommit: "abc1234567890", path: "C:\\Users\\secretuser\\repo\\wt-42" },
});
check("card: worktree путь замаскирован", wtCard.worktree?.path === "repo/wt-42" && !JSON.stringify(wtCard).includes("secretuser"));

// ---------- 3) сортировка ----------
const sorted = buildMissionBoard({
  approvals: [
    approval({ requestId: "req-old-approved", status: "approved", createdAt: "2026-12-20T10:00:00.000Z" }),
    approval({ requestId: "req-new-pending", createdAt: "2026-12-21T12:00:00.000Z" }),
    approval({ requestId: "req-a-pending", createdAt: "2026-12-21T12:00:00.000Z" }),
    approval({ requestId: "req-older-pending", createdAt: "2026-12-21T11:00:00.000Z" }),
  ],
  generatedAt: "2026-12-21T13:00:00.000Z",
});
check(
  "board: pending первыми (newest, tiebreak по requestId), решённые последними",
  sorted.cards.map((c) => c.requestId).join(",") ===
    "req-a-pending,req-new-pending,req-older-pending,req-old-approved",
);
check("board: pendingCount=3", sorted.pendingCount === 3);
const limited = buildMissionBoard({ approvals: sorted.cards.map((c) => approval({ requestId: c.requestId })), limit: 2 });
check("board: limit срезает хвост", limited.cards.length === 2);

// ---------- 4) follow-up из комментария ----------
check("comment: пустой отклоняется", validateMissionComment("   ").ok === false);
check("comment: не-строка отклоняется", validateMissionComment(42).ok === false);
check("comment: >2000 отклоняется", validateMissionComment("x".repeat(2001)).ok === false);
const v = validateMissionComment("  почини тест  ");
check("comment: trim", v.ok === true && v.comment === "почини тест");

const spec1 = followUpTaskFromComment({ card, comment: "почини тест, TOKEN=supersecret12345 не свети", author: "dashboard" });
const spec2 = followUpTaskFromComment({ card, comment: "почини тест, TOKEN=supersecret12345 не свети", author: "dashboard" });
check("followup: имя детерминировано", spec1.name === spec2.name);
check("followup: имя содержит задачу и -followup-", spec1.name.startsWith("fix-login-followup-"));
check("followup: paused + once 2030", spec1.paused === true && spec1.triggerType === "once" && spec1.runAt === "2030-01-01T00:00:00.000Z");
check("followup: schedule пустой", spec1.schedule === "");
check("followup: секрет в промпте замаскирован", !spec1.prompt.includes("supersecret12345"));
check(
  "followup: промпт содержит контекст карточки",
  spec1.prompt.includes("req-1") && spec1.prompt.includes("pass") && spec1.prompt.includes("Auto-merge запрещён"),
);
const spec3 = followUpTaskFromComment({ card, comment: "другой комментарий" });
check("followup: другой комментарий — другое имя", spec3.name !== spec1.name);

// ---------- 5) decide через approval-api (реальная temp-БД) ----------
audit.requestApproval({
  requestId: "prod9-board-1",
  taskName: "fix-login",
  riskClass: "R2",
  runRef: "run-42",
  reason: "ревью миссии",
  actor: "mcp",
  source: "test-mission-board",
  diff: "+ TOKEN=supersecret12345\n+ правка",
});
const stored = audit.getApproval("prod9-board-1");
check("db: одобрение записано", stored?.status === "pending");
const realCard = buildMissionCard({ approval: stored });
check("db: карточка показывает diff прогона (маскированный)", realCard.diff.includes("+ правка") && !realCard.diff.includes("supersecret12345"));

const decided = await approvalsApi.decideApprovalPanel("prod9-board-1", "approve", "dashboard", { source: "test-mission-board" });
check("decide: approve успешен", decided.success === true && decided.approval?.status === "approved");
check("decide: restart честный (без плана — manual)", decided.restart === "manual");
const dup = await approvalsApi.decideApprovalPanel("prod9-board-1", "reject", "dashboard", { source: "test-mission-board" });
check(
  "decide: повторное решение не перезаписывает первое",
  dup.approval?.status === "approved" && dup.restart === "skipped" && dup.approval?.decidedAt === decided.approval?.decidedAt,
);
const auditLog = audit.readAuditLog({ limit: 50 });
const auditText = JSON.stringify(auditLog);
check("decide: аудит approval.approved записан", auditText.includes("approval.approved"));
check("decide: секрет не попал в аудит/карточку", !auditText.includes("supersecret12345"));

// ---------- 6) HTTP-smoke с фейковыми deps ----------
const decideCalls = [];
const followUpCalls = [];
const fakeBoard = buildMissionBoard({
  approvals: [approval({ requestId: "http-req-1" })],
  gateOutcomes: [outcome()],
  generatedAt: "2026-12-21T11:00:00.000Z",
});
const started = await startDashboardServer(
  {
    getTasks: async () => [],
    runTask: async () => ({}),
    deleteTask: async () => {},
    getMissions: async () => fakeBoard,
    decideMission: async (requestId, decision, decidedBy) => {
      decideCalls.push({ requestId, decision, decidedBy });
      return { success: true, restart: "manual" };
    },
    createMissionFollowUp: async (input) => {
      followUpCalls.push(input);
      return { taskName: "fix-login-followup-deadbeef", paused: true };
    },
  },
  { preferred: 4331, fallback: 4332 },
);
check("http: сервер стартовал", Boolean(started?.port));
const base = `http://localhost:${started.port}`;
const origin = { Origin: `http://localhost:${started.port}` };

const missionsRes = await fetch(`${base}/api/missions`, { headers: origin });
const missionsJson = await missionsRes.json();
check("http: GET /api/missions 200", missionsRes.status === 200 && missionsJson.success === true);
check("http: доска содержит карточку", missionsJson.board?.cards?.length === 1 && missionsJson.board.cards[0].requestId === "http-req-1");

const pageRes = await fetch(`${base}/`, { headers: origin });
const pageHtml = await pageRes.text();
check("http: HTML содержит секцию миссий", pageHtml.includes('id="missions"'));
check("http: HTML содержит кнопки decide и esc()", pageHtml.includes("data-mission-decide") && pageHtml.includes("esc(card.diff)"));
check("http: HTML не содержит merge-действия", !pageHtml.includes("data-mission-merge") && !pageHtml.includes("/api/missions/merge"));

const decideRes = await fetch(`${base}/api/missions/decide/http-req-1/approve`, { method: "POST", headers: origin });
const decideJson = await decideRes.json();
check("http: POST decide 200", decideRes.status === 200 && decideJson.success === true);
check(
  "http: decide дошёл до deps с decidedBy=dashboard",
  decideCalls.length === 1 && decideCalls[0].decision === "approve" && decideCalls[0].decidedBy === "dashboard",
);

const badDecision = await fetch(`${base}/api/missions/decide/http-req-1/maybe`, { method: "POST", headers: origin });
check("http: POST decide с плохим решением → 400", badDecision.status === 400);

const commentRes = await fetch(`${base}/api/missions/comment/http-req-1`, {
  method: "POST",
  headers: { ...origin, "Content-Type": "application/json" },
  body: JSON.stringify({ comment: "почини тест" }),
});
const commentJson = await commentRes.json();
check("http: POST comment 201 + paused", commentRes.status === 201 && commentJson.success === true && commentJson.paused === true);
check("http: follow-up создан с текстом комментария", followUpCalls.length === 1 && followUpCalls[0].comment === "почини тест");

const emptyComment = await fetch(`${base}/api/missions/comment/http-req-1`, {
  method: "POST",
  headers: { ...origin, "Content-Type": "application/json" },
  body: JSON.stringify({ comment: "   " }),
});
check("http: POST comment пустой → 400", emptyComment.status === 400 && followUpCalls.length === 1);

await closeDashboardServer();

// Сервер без missions-deps: честный 501, а не падение.
const started2 = await startDashboardServer(
  { getTasks: async () => [], runTask: async () => ({}), deleteTask: async () => {} },
  { preferred: 4333, fallback: 4334 },
);
check("http: второй сервер (без deps) стартовал", Boolean(started2?.port));
const base2 = `http://localhost:${started2.port}`;
const noDepsRes = await fetch(`${base2}/api/missions`, { headers: { Origin: `http://localhost:${started2.port}` } });
check("http: GET /api/missions без deps → 501", noDepsRes.status === 501);
await closeDashboardServer();

closeDb();
removeTestHomeSync(tempRoot);

console.log(`\nmission-board: ${okCount} OK, ${failCount} FAIL`);
if (failCount > 0) process.exitCode = 1;
