// PROD-18: MCP Tasks + elicitation для длинных миссий (run_task_now).
//
// Проверяем: чистую логику mcp-mission-task (матчинг pending-одобрений,
// извлечение runId, форму elicitation с default=reject, env-капы ожидания)
// + executor на фейках + физику: настоящий stdio-сервер `agent-steward mcp`
// с raw JSON-RPC моком клиента — (A) явная задача + elicitation approve,
// (B) явная задача + elicitation reject, (C) синхронный fallback без
// capabilities, (D) decline оставляет одобрение pending.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createTestHomeSync, removeTestHomeSync } from "../../scripts/test-home.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const home = createTestHomeSync("agent-steward-mcp-tasks-");
const dbPath = path.join(home.root, "scheduler.db");
process.env.OPENCODE_SCHEDULER_DB = dbPath;
process.env.APPDATA = home.appData;
process.env.OPENCODE_SCHEDULER_HOME = home.pluginDir;

const results = [];
function check(name, cond) {
  results.push({ name, ok: Boolean(cond) });
  console.log(`${cond ? "OK" : "FAIL"}: ${name}`);
}

const audit = await import("../../dist/core/audit.js");
const mission = await import("../../dist/core/mcp-mission-task.js");
const dbIndex = await import("../../dist/db/index.js");
if (typeof dbIndex.initDb === "function") dbIndex.initDb();

// --- Чистая логика ------------------------------------------------------------
check("PROD-18: schemaVersion = 1", mission.MCP_MISSION_TASK_SCHEMA_VERSION === 1);
check("PROD-18: задача только run_task_now", JSON.stringify(mission.MCP_TASK_TOOL_NAMES) === '["run_task_now"]');

const baseApproval = {
  requestId: "req-1",
  taskName: "probe-task",
  riskClass: "R3",
  runRef: null,
  reason: "needs approval",
  status: "pending",
  decision: null,
  decidedBy: null,
  decidedAt: null,
  requestedBy: "test",
  createdAt: "2026-12-21T10:00:00.000Z",
  expiresAt: null,
  autoReject: false,
  diff: null,
};
const match = { taskName: "probe-task", runId: "run-1", sinceIso: "2026-12-21T09:00:00.000Z" };
check("findPendingApprovalsFor: совпало по задаче", mission.findPendingApprovalsFor([baseApproval], match).length === 1);
check("findPendingApprovalsFor: чужая runRef исключена", mission.findPendingApprovalsFor([{ ...baseApproval, runRef: "run-2" }], match).length === 0);
check("findPendingApprovalsFor: своя runRef принята", mission.findPendingApprovalsFor([{ ...baseApproval, runRef: "run-1" }], match).length === 1);
check("findPendingApprovalsFor: старое одобрение исключено", mission.findPendingApprovalsFor([baseApproval], { ...match, sinceIso: "2026-12-21T11:00:00.000Z" }).length === 0);
check("findPendingApprovalsFor: не pending исключено", mission.findPendingApprovalsFor([{ ...baseApproval, status: "approved" }], match).length === 0);
check("findPendingApprovalsFor: чужая задача исключена", mission.findPendingApprovalsFor([{ ...baseApproval, taskName: "other" }], match).length === 0);
check("findPendingApprovalsFor: null runId принимает runRef=null", mission.findPendingApprovalsFor([baseApproval], { ...match, runId: null }).length === 1);

check("extractStartedRunInfo: JSON-строка", mission.extractStartedRunInfo('{"runId":"r1"}').runId === "r1");
check("extractStartedRunInfo: объект", mission.extractStartedRunInfo({ runId: "r2" }).runId === "r2");
check("extractStartedRunInfo: обёртка content", mission.extractStartedRunInfo({ content: '{"runId":"r3"}' }).runId === "r3");
check("extractStartedRunInfo: мусор → null", mission.extractStartedRunInfo("not json").runId === null);
check("extractStartedRunInfo: null → null", mission.extractStartedRunInfo(null).runId === null);

const elicitParams = mission.buildElicitationParams(baseApproval);
check("buildElicitationParams: mode=form", elicitParams.mode === "form");
check("buildElicitationParams: enum approve/reject", JSON.stringify(elicitParams.requestedSchema.properties.decision.enum) === '["approve","reject"]');
check("buildElicitationParams: default=reject (безопасно)", elicitParams.requestedSchema.properties.decision.default === "reject");
check("buildElicitationParams: сообщение называет задачу", elicitParams.message.includes("probe-task"));

check("missionWaitMs: explicit default 30 мин", mission.missionWaitMs({}, true) === 1800000);
check("missionWaitMs: sync default 5 c", mission.missionWaitMs({}, false) === 5000);
check("missionWaitMs: sync = min(explicit, sync)", mission.missionWaitMs({ AGENT_STEWARD_MCP_MISSION_WAIT_MS: "1000" }, false) === 1000);
check("missionWaitMs: явный override", mission.missionWaitMs({ AGENT_STEWARD_MCP_MISSION_WAIT_MS: "20000" }, true) === 20000);
check("missionWaitMs: мусор → default", mission.missionWaitMs({ AGENT_STEWARD_MCP_MISSION_WAIT_MS: "abc" }, true) === 1800000);
check("missionPollMs: default 1000", mission.missionPollMs({}) === 1000);
check("missionPollMs: override", mission.missionPollMs({ AGENT_STEWARD_MCP_MISSION_POLL_MS: "250" }) === 250);

// --- Executor на фейках ---------------------------------------------------------
{
  let fakeNow = 1000000;
  let polls = 0;
  const stored = [];
  const decided = [];
  let captured = null;
  const pending = { ...baseApproval, createdAt: new Date(Date.now()).toISOString() };
  const executor = mission.createMissionTaskExecutor({
    executeTool: async () => ({ runId: "run-fake-1" }),
    listApprovals: () => {
      polls += 1;
      return polls < 3 ? [] : [pending];
    },
    decideApproval: async (requestId, decision, decidedBy) => {
      decided.push([requestId, decision, decidedBy]);
      return { success: true, restart: "skipped" };
    },
    elicitInput: async (params) => {
      captured = params;
      return { action: "accept", content: { decision: "approve" } };
    },
    elicitationSupported: () => true,
    getRunState: () => null,
    taskStore: {
      updateTaskStatus: async () => undefined,
      storeTaskResult: async (taskId, status, result) => stored.push({ taskId, status, result }),
      getTask: async () => ({ status: "working" }),
    },
    now: () => (fakeNow += 100),
    sleep: async () => undefined,
    waitMs: 60000,
    pollMs: 10,
  });
  const summary = await executor("task-fake-1", { name: "probe-task" });
  check("executor(fake): elicitation принял approve", summary.approvals?.[0]?.action === "elicited-approve");
  check("executor(fake): decide через mcp-elicitation", decided.length === 1 && decided[0][1] === "approve" && decided[0][2] === "mcp-elicitation");
  check("executor(fake): missionState approval-decided", summary.missionState === "approval-decided");
  check("executor(fake): результат сохранён completed", stored.length === 1 && stored[0].status === "completed");
  check("executor(fake): форма ушла в elicitation", captured?.mode === "form" && captured?.requestedSchema?.properties?.decision?.default === "reject");
}

// --- Физический мок-клиент на raw JSON-RPC --------------------------------------
const distIsLink = fs.lstatSync(path.join(root, "dist")).isSymbolicLink();

function spawnMcpServer(extraEnv = {}) {
  const child = spawn(
    process.execPath,
    [
      ...(distIsLink ? ["--preserve-symlinks", "--preserve-symlinks-main"] : []),
      path.join(root, "dist", "cli.js"),
      "mcp",
    ],
    {
      cwd: root,
      env: {
        ...process.env,
        AGENT_STEWARD_CHILD_RUN: "",
        OPENCODE_SCHEDULER_DB: dbPath,
        APPDATA: home.appData,
        OPENCODE_SCHEDULER_HOME: home.pluginDir,
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stderr.on("data", () => undefined);
  return child;
}

function createMockClient(child, elicitResponder) {
  let nextId = 1;
  const pending = new Map();
  const serverRequests = [];
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.method && msg.id !== undefined) {
        serverRequests.push(msg);
        const respond = elicitResponder?.[msg.method] ?? (() => ({ action: "decline" }));
        Promise.resolve()
          .then(() => respond(msg.params))
          .then(
            (result) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n"),
            (err) =>
              child.stdin.write(
                JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(err) } }) + "\n",
              ),
          );
      } else if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
      }
    }
  });
  const request = (method, params, timeoutMs = 30000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const notify = (method, params) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  return { request, notify, serverRequests };
}

async function initialize(client, capabilities) {
  const result = await client.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities,
    clientInfo: { name: "mcp-tasks-probe", version: "1.0.0" },
  });
  client.notify("notifications/initialized", {});
  return result;
}

async function waitForElicitation(client, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = client.serverRequests.find((entry) => entry.method === "elicitation/create");
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("elicitation/create не пришёл за отведённое время");
}

async function pollTask(client, taskId, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await client.request("tasks/get", { taskId });
    if (["completed", "failed", "cancelled"].includes(last.status)) return last;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`tasks/get не завершился за отведённое время (последний статус: ${last?.status})`);
}

function parseSummary(result) {
  const text = result?.content?.[0]?.text;
  return typeof text === "string" ? JSON.parse(text) : null;
}

async function stopChild(child) {
  if (child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

const TASK_CAPS = { tasks: { requests: { tools: { call: {} } } }, elicitation: { form: {} } };

async function runElicitationFlow({ decision, waitMs }) {
  const child = spawnMcpServer({
    AGENT_STEWARD_MCP_MISSION_WAIT_MS: String(waitMs),
    AGENT_STEWARD_MCP_MISSION_POLL_MS: "250",
  });
  const client = createMockClient(child, {
    "elicitation/create": () =>
      decision === null ? { action: "decline" } : { action: "accept", content: { decision } },
  });
  try {
    return { child, client };
  } catch (err) {
    await stopChild(child);
    throw err;
  }
}

// Flow A: явная задача + elicitation approve ────────────────────────────────────
{
  const requestId = "mcp-probe-approve-1";
  const { child, client } = await runElicitationFlow({ decision: "approve", waitMs: 20000 });
  try {
    const init = await initialize(client, TASK_CAPS);
    check("A: initialize отдаёт capabilities.tasks", Boolean(init?.capabilities?.tasks));

    const listed = await client.request("tools/list", {});
    const runTool = listed.tools.find((tool) => tool.name === "run_task_now");
    const plainTool = listed.tools.find((tool) => tool.name === "list_tasks");
    check("A: run_task_now execution.taskSupport=optional", runTool?.execution?.taskSupport === "optional");
    check("A: обычный инструмент не optional", plainTool?.execution?.taskSupport !== "optional");

    const created = await client.request("tools/call", {
      name: "run_task_now",
      arguments: { name: "mcp-task-probe" },
      task: { ttl: 60000, pollInterval: 250 },
    });
    check("A: tools/call c task → CreateTaskResult", Boolean(created?.task?.taskId));
    check("A: задача сразу working", created?.task?.status === "working");

    audit.requestApproval({
      requestId,
      taskName: "mcp-task-probe",
      riskClass: "R3",
      reason: "probe approval (PROD-18)",
      actor: "mcp-tasks-test",
    });

    const elicit = await waitForElicitation(client);
    check("A: elicitation/create mode=form", elicit.params?.mode === "form");
    check("A: elicitation называет задачу", String(elicit.params?.message ?? "").includes("mcp-task-probe"));

    const finalTask = await pollTask(client, created.task.taskId);
    check("A: задача completed", finalTask.status === "completed");

    const payload = await client.request("tasks/result", { taskId: created.task.taskId });
    const summary = parseSummary(payload);
    check("A: summary action elicited-approve", summary?.approvals?.[0]?.action === "elicited-approve");
    check("A: summary missionState approval-decided", summary?.missionState === "approval-decided");

    const stored = audit.getApproval(requestId);
    check("A: одобрение решено approve в БД", stored?.status === "approved" && stored?.decision === "approve");
  } finally {
    await stopChild(child);
  }
}

// Flow B: явная задача + elicitation reject ─────────────────────────────────────
{
  const requestId = "mcp-probe-reject-1";
  const { child, client } = await runElicitationFlow({ decision: "reject", waitMs: 20000 });
  try {
    await initialize(client, TASK_CAPS);
    const created = await client.request("tools/call", {
      name: "run_task_now",
      arguments: { name: "mcp-task-probe" },
      task: { ttl: 60000, pollInterval: 250 },
    });
    audit.requestApproval({
      requestId,
      taskName: "mcp-task-probe",
      riskClass: "R3",
      reason: "probe reject (PROD-18)",
      actor: "mcp-tasks-test",
    });
    await waitForElicitation(client);
    const finalTask = await pollTask(client, created.task.taskId);
    check("B: задача completed", finalTask.status === "completed");
    const payload = await client.request("tasks/result", { taskId: created.task.taskId });
    const summary = parseSummary(payload);
    check("B: summary action elicited-reject", summary?.approvals?.[0]?.action === "elicited-reject");
    const stored = audit.getApproval(requestId);
    check("B: одобрение отклонено в БД", stored?.status === "rejected" && stored?.decision === "reject");
  } finally {
    await stopChild(child);
  }
}

// Flow C: синхронный fallback без capabilities ──────────────────────────────────
{
  const child = spawnMcpServer({
    AGENT_STEWARD_MCP_SYNC_WAIT_MS: "2000",
    AGENT_STEWARD_MCP_MISSION_POLL_MS: "250",
  });
  const client = createMockClient(child, {});
  try {
    await initialize(client, {});
    const startedAt = Date.now();
    const result = await client.request("tools/call", {
      name: "run_task_now",
      arguments: { name: "mcp-task-probe" },
    }, 45000);
    const elapsed = Date.now() - startedAt;
    check("C: синхронный ответ — обычный CallToolResult", Array.isArray(result?.content) && !result?.task);
    const summary = parseSummary(result);
    check("C: summary описывает миссию", summary?.tool === "run_task_now" && summary?.taskName === "mcp-task-probe");
    check("C: elicitation не приходил", client.serverRequests.length === 0);
    check("C: ответ быстрее 40 c", elapsed < 40000);
  } finally {
    await stopChild(child);
  }
}

// Flow D: decline оставляет одобрение pending ───────────────────────────────────
{
  const requestId = "mcp-probe-decline-1";
  const { child, client } = await runElicitationFlow({ decision: null, waitMs: 8000 });
  try {
    await initialize(client, TASK_CAPS);
    const created = await client.request("tools/call", {
      name: "run_task_now",
      arguments: { name: "mcp-task-probe" },
      task: { ttl: 60000, pollInterval: 250 },
    });
    audit.requestApproval({
      requestId,
      taskName: "mcp-task-probe",
      riskClass: "R3",
      reason: "probe decline (PROD-18)",
      actor: "mcp-tasks-test",
    });
    await waitForElicitation(client);
    const finalTask = await pollTask(client, created.task.taskId);
    check("D: задача completed после decline", finalTask.status === "completed");
    const payload = await client.request("tasks/result", { taskId: created.task.taskId });
    const summary = parseSummary(payload);
    check("D: summary action elicitation-decline", summary?.approvals?.[0]?.action === "elicitation-decline");
    const stored = audit.getApproval(requestId);
    check("D: одобрение осталось pending", stored?.status === "pending");
  } finally {
    await stopChild(child);
  }
}

try {
  dbIndex.closeDb();
} catch {
  // уже закрыта
}
removeTestHomeSync(home.root);

const failed = results.filter((entry) => !entry.ok);
console.log(`\nPROD-18 mcp-tasks: ${results.length - failed.length}/${results.length} checks OK`);
if (failed.length > 0) {
  console.error(`FAILED: ${failed.map((entry) => entry.name).join("; ")}`);
  process.exitCode = 1;
}
