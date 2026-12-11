/**
 * ST-134.3 (WAVE-3c): регрессии overlay host-автоматизаций по утверждённому
 * набору семантик WAVE-3a §3. Хост — fake-реализация HostAutomationPort:
 * плагин в host API сам не ходит (инструменты доступны только сессии хоста).
 * Запуск: node test/unit/test-automations-overlay.mjs (после npm run build).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const {
  normalizeOverlayTrigger,
  overlayTriggerHash,
  overlayActionHash,
  deterministicHostAutomationName,
  buildShadowOverlayPayload,
  buildEnforceOverlayPayload,
  validateOverlayActionSafety,
  containsSecretMaterial,
  planOverlayImport,
  detectOverlayDrift,
  markOverlayOrphaned,
  planOverlayTaskDeletion,
  canPauseOverlay,
  canResumeOverlay,
  overlaySlotKey,
  decideOverlaySlotExecution,
  advanceOverlaySlot,
  mapHostStatusAnnotation,
  createOverlayBinding,
  SHADOW_CODE_ACTION,
} = await import("../../dist/core/automations-overlay.js");

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`OK   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`OK   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}

/** Fake host: in-memory записи + применение плана тем же способом, что код сессии хоста. */
function createFakeHost() {
  const records = new Map();
  let seq = 0;
  const port = {
    async list() {
      return [...records.values()];
    },
    async create(input) {
      seq += 1;
      const record = {
        id: `aut_fake_${seq}`,
        name: input.name,
        trigger: input.trigger,
        action: input.action,
        status: "active",
        runCount: 0,
        expires: input.expires ?? null,
      };
      records.set(record.id, record);
      return record;
    },
    async pause(id) {
      const record = records.get(id);
      if (record) record.status = "paused";
      return record;
    },
    async resume(id) {
      const record = records.get(id);
      if (record) record.status = "active";
      return record;
    },
    async delete(id) {
      return { removed: records.delete(id) };
    },
  };
  return { port, records };
}

/** Применяет план: create → host.create (+pause shadow сразу), adopt → привязка с hostId. */
async function applyPlan(plan, bindings, host, desiredByTask) {
  const next = new Map(bindings.map((b) => [`${b.taskName}:${b.triggerHash}`, { ...b }]));
  for (const action of plan) {
    if (action.kind === "create") {
      const created = await host.port.create(action.payload);
      if (action.payload.action.type === "code") await host.port.pause(created.id); // shadow: сразу пауза
      const binding = createOverlayBinding(desiredByTask.get(action.taskName), { hostId: created.id });
      next.set(`${binding.taskName}:${binding.triggerHash}`, binding);
    } else if (action.kind === "adopt") {
      const existing = next.get(`${action.taskName}:${action.triggerHash}`);
      if (existing) next.set(`${action.taskName}:${action.triggerHash}`, { ...existing, hostId: action.hostId });
    }
  }
  return [...next.values()];
}

const cronDesired = { taskName: "nightly-report", trigger: { kind: "cron", expr: "0  9 * * *" }, mode: "shadow" };

check("ST-134.2: нормализация cron схлопывает пробелы, хэш стабилен", () => {
  const a = overlayTriggerHash({ kind: "cron", expr: "0 9 * * *" });
  const b = overlayTriggerHash({ kind: "cron", expr: "  0   9 * * * " });
  assert.equal(a, b);
});

check("ST-134.2: at в разных представлениях даёт один хэш", () => {
  const a = overlayTriggerHash({ kind: "at", at: "2026-12-11T09:00:00+03:00" });
  const b = overlayTriggerHash({ kind: "at", at: "2026-12-11T06:00:00.000Z" });
  assert.equal(a, b);
});

check("ST-134.2: невалидные триггеры отклоняются явно", () => {
  assert.throws(() => normalizeOverlayTrigger({ kind: "every", everyMs: 0 }), /everyMs/);
  assert.throws(() => normalizeOverlayTrigger({ kind: "at", at: "не-дата" }), /at/);
  assert.throws(() => normalizeOverlayTrigger({ kind: "cron", expr: "  " }), /cron/);
  assert.throws(() => normalizeOverlayTrigger({ kind: "event", event: " " }), /event/);
});

check("ST-134.2: детерминированное имя as::<task>::<triggerHash>", () => {
  const hash = overlayTriggerHash(cronDesired.trigger);
  assert.equal(deterministicHostAutomationName("nightly-report", hash), `as::nightly-report::${hash}`);
});

check("ST-134.2: shadow payload безвреден и не вызывает steward-инструменты", () => {
  const payload = buildShadowOverlayPayload(cronDesired);
  assert.equal(payload.action.type, "code");
  assert.equal(payload.action.code, SHADOW_CODE_ACTION);
  assert.ok(!/schedule_task|run_mission|agent-steward/.test(payload.action.code));
  assert.equal(payload.expires, null);
});

check("ST-134.2: enforce payload — prompt-action subagent; без prompt ошибка", () => {
  const payload = buildEnforceOverlayPayload({
    taskName: "nightly-report",
    trigger: { kind: "every", everyMs: 60000 },
    mode: "enforce",
    enforcePrompt: "запусти миссию nightly-report",
    enforceModel: "claude/sonnet",
  });
  assert.deepEqual(payload.action, {
    type: "prompt",
    prompt: "запусти миссию nightly-report",
    mode: "subagent",
    model: "claude/sonnet",
  });
  assert.throws(
    () => buildEnforceOverlayPayload({ taskName: "x", trigger: { kind: "every", everyMs: 1 }, mode: "enforce" }),
    /enforcePrompt/,
  );
});

check("ST-134.2 семантика 7: секреты, shell без allowlist и steward-вызовы в code запрещены", () => {
  assert.ok(containsSecretMaterial("api_key=abcd1234efgh5678"));
  assert.ok(containsSecretMaterial("заголовок Bearer abcdefghijklmnop"));
  assert.throws(
    () => buildEnforceOverlayPayload({ taskName: "x", trigger: { kind: "every", everyMs: 1 }, mode: "enforce", enforcePrompt: "api_key=abcd1234efgh5678" }),
    /секрета/,
  );
  assert.throws(() => validateOverlayActionSafety({ type: "shell", command: "rm -rf /" }), /allowlist/);
  validateOverlayActionSafety({ type: "shell", command: "echo ok" }, ["echo ok"]);
  assert.throws(() => validateOverlayActionSafety({ type: "code", code: "run_mission({})" }), /steward/);
});

check("ST-134.2: хэш действия не зависит от порядка ключей", () => {
  const a = overlayActionHash({ type: "prompt", prompt: "p", mode: "subagent" });
  const b = overlayActionHash({ mode: "subagent", prompt: "p", type: "prompt" });
  assert.equal(a, b);
});

await checkAsync("ST-134.3 replay×3: импорт идемпотентен, создаётся ровно одна host-запись", async () => {
  const host = createFakeHost();
  const desiredByTask = new Map([[cronDesired.taskName, cronDesired]]);
  let bindings = [];
  let creates = 0;
  for (let round = 1; round <= 3; round++) {
    const plan = planOverlayImport({ desired: [cronDesired], bindings, hostRecords: await host.port.list() });
    creates += plan.filter((a) => a.kind === "create").length;
    if (round > 1) {
      assert.deepEqual(plan.map((a) => a.kind), ["adopt"], `round ${round} должен усыновить, а не создать`);
    }
    bindings = await applyPlan(plan, bindings, host, desiredByTask);
  }
  assert.equal(creates, 1);
  assert.equal(host.records.size, 1);
  const [record] = [...host.records.values()];
  assert.equal(record.status, "paused", "shadow-объект сразу на паузе (семантика 1)");
  assert.equal(bindings[0].hostId, record.id);
});

await checkAsync("ST-134.3 двойной импорт без применения даёт детерминированно одинаковый план", async () => {
  const plan1 = planOverlayImport({ desired: [cronDesired], bindings: [], hostRecords: [] });
  const plan2 = planOverlayImport({ desired: [cronDesired], bindings: [], hostRecords: [] });
  assert.deepEqual(plan1, plan2);
  assert.equal(plan1[0].kind, "create");
});

await checkAsync("ST-134.3: ручной host-объект с тем же триггером не усыновляется молча", async () => {
  const host = createFakeHost();
  await host.port.create({
    name: "manual-thing",
    trigger: { kind: "cron", expr: "0 9 * * *" },
    action: { type: "code", code: "async () => ({})" },
  });
  const plan = planOverlayImport({ desired: [cronDesired], bindings: [], hostRecords: await host.port.list() });
  assert.deepEqual(plan.map((a) => a.kind), ["conflict-manual"]);
});

check("ST-134.3 пауза/resume: только владелец или мейнтейнер (семантика 3)", () => {
  const stewardOwned = createOverlayBinding(cronDesired, { hostId: "aut_1" });
  assert.equal(canPauseOverlay(stewardOwned, "steward"), true);
  assert.equal(canPauseOverlay(stewardOwned, "host"), false);
  assert.equal(canResumeOverlay(stewardOwned, "host"), false);
  assert.equal(canResumeOverlay(stewardOwned, "maintainer"), true);
  const hostOwned = { ...stewardOwned, owner: "host" };
  assert.equal(canPauseOverlay(hostOwned, "steward"), false);
  assert.equal(canPauseOverlay(hostOwned, "host"), true);
  const tombstoned = { ...stewardOwned, tombstone: true };
  assert.equal(canPauseOverlay(tombstoned, "maintainer"), false);
});

await checkAsync("ST-134.3 drift: ручная пауза хоста на enforce — drift без тихого восстановления", async () => {
  const host = createFakeHost();
  const desired = {
    taskName: "enforced-task",
    trigger: { kind: "every", everyMs: 3600000 },
    mode: "enforce",
    enforcePrompt: "выполни enforced-task",
  };
  const created = await host.port.create(buildEnforceOverlayPayload(desired));
  const binding = createOverlayBinding(desired, { hostId: created.id });
  assert.equal(detectOverlayDrift(binding, await host.port.list()).kind, "ok");
  await host.port.pause(created.id); // ручная пауза на стороне хоста
  const verdict = detectOverlayDrift(binding, await host.port.list());
  assert.equal(verdict.kind, "drift-paused");
  const [record] = [...host.records.values()];
  assert.equal(record.status, "paused", "overlay не восстанавливает host-объект молча");
});

check("ST-134.3: shadow на паузе — норма, не drift (семантика 1)", () => {
  const binding = createOverlayBinding(cronDesired, { hostId: "aut_shadow" });
  const record = {
    id: "aut_shadow",
    name: binding.hostName,
    trigger: cronDesired.trigger,
    action: { type: "code", code: SHADOW_CODE_ACTION },
    status: "paused",
  };
  assert.equal(detectOverlayDrift(binding, [record]).kind, "ok");
});

await checkAsync("ST-134.3 удаление: нативной записи нет → orphaned; определение задачи не удалено", async () => {
  const binding = createOverlayBinding(cronDesired, { hostId: "aut_gone" });
  const verdict = detectOverlayDrift(binding, []);
  assert.deepEqual(verdict, { kind: "orphaned", reason: "host-record-missing" });
  const orphaned = markOverlayOrphaned(binding);
  assert.equal(orphaned.orphaned, true);
  assert.equal(orphaned.taskName, "nightly-report");
  assert.equal(binding.orphaned, false, "исходная привязка не мутируется");
  const doneVerdict = detectOverlayDrift(binding, [
    { id: "aut_gone", trigger: cronDesired.trigger, action: { type: "code", code: "x" }, status: "done" },
  ]);
  assert.deepEqual(doneVerdict, { kind: "orphaned", reason: "host-record-done" });
});

await checkAsync("ST-134.3 удаление задачи → tombstone блокирует пересоздание (семантика 5)", async () => {
  const host = createFakeHost();
  const created = await host.port.create(buildShadowOverlayPayload(cronDesired));
  await host.port.pause(created.id);
  const binding = createOverlayBinding(cronDesired, { hostId: created.id });
  const deletion = planOverlayTaskDeletion(binding);
  assert.equal(deletion.hostDeleteId, created.id);
  assert.equal(deletion.tombstone.hostName, binding.hostName);
  const removed = await host.port.delete(deletion.hostDeleteId);
  assert.equal(removed.removed, true);
  const tombstoned = { ...binding, tombstone: true, hostId: null };
  const plan = planOverlayImport({ desired: [cronDesired], bindings: [tombstoned], hostRecords: await host.port.list() });
  assert.deepEqual(plan.map((a) => a.kind), ["skip-tombstoned"]);
  assert.equal(host.records.size, 0, "после tombstone хост молча не пересоздаёт запись");
});

check("ST-134.3 семантика 6: маппинг статусов хоста в аннотацию", () => {
  const annotation = mapHostStatusAnnotation({
    id: "aut_1",
    trigger: cronDesired.trigger,
    action: { type: "code", code: "x" },
    lastOutcome: "fired",
    runCount: 7,
    lastRunAt: "2026-12-10T09:00:00.000Z",
    expires: "2026-12-31T00:00:00.000Z",
  });
  assert.deepEqual(annotation, {
    lastOutcome: "fired",
    runCount: 7,
    lastRunAt: "2026-12-10T09:00:00.000Z",
    expires: "2026-12-31T00:00:00.000Z",
  });
  assert.equal(mapHostStatusAnnotation({ id: "a", trigger: cronDesired.trigger, action: { type: "code", code: "x" }, lastOutcome: "weird" }).lastOutcome, null);
});

check("ST-134.3 слоты: повторная доставка не запускает второй раз; budget kill не двигает курсор", () => {
  const binding = createOverlayBinding(cronDesired, { hostId: "aut_1" });
  const slot = "2026-12-10T09:00:00.000Z";
  const first = decideOverlaySlotExecution({ binding, slot, usageTokens: 10, tokenBudget: 1000 });
  assert.deepEqual(first, { execute: true, reason: "ok", slotKey: overlaySlotKey(binding, slot) });
  const advanced = advanceOverlaySlot(binding, first.slotKey);
  const dup = decideOverlaySlotExecution({ binding: advanced, slot, usageTokens: 10, tokenBudget: 1000 });
  assert.equal(dup.execute, false);
  assert.equal(dup.reason, "duplicate-slot");
  const killed = decideOverlaySlotExecution({ binding, slot: "2026-12-11T09:00:00.000Z", usageTokens: 5000, tokenBudget: 1000 });
  assert.equal(killed.execute, false);
  assert.equal(killed.reason, "budget-exceeded");
  // бюджет-убийство не двигает курсор: тот же binding остаётся без lastSlot
  assert.equal(binding.lastSlot, null);
});

await checkAsync("ST-134.2 репозиторий: карта в БД, миграция 18, tombstone", async () => {
  const { initDb, closeDb } = await import("../../dist/db/index.js");
  const repo = await import("../../dist/db/automations-overlay-repo.js");
  const schema = await import("../../dist/db/schema.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-overlay-"));
  const dbPath = path.join(dir, "overlay.db");
  try {
    assert.equal(schema.SCHEMA_VERSION, 18);
    initDb(dbPath);
    assert.deepEqual(repo.listOverlayBindings(), []);
    const binding = createOverlayBinding(cronDesired, { hostId: "aut_repo_1" });
    repo.upsertOverlayBinding(binding);
    const fetched = repo.getOverlayBinding(binding.taskName, binding.triggerHash);
    assert.equal(fetched.hostId, "aut_repo_1");
    assert.equal(fetched.mode, "shadow");
    repo.updateOverlayBinding(binding.taskName, binding.triggerHash, { lastSlot: "slot-1", lastOutcome: "fired", runCount: 3 });
    const updated = repo.getOverlayBinding(binding.taskName, binding.triggerHash);
    assert.equal(updated.lastSlot, "slot-1");
    assert.equal(updated.lastOutcome, "fired");
    assert.equal(updated.runCount, 3);
    repo.markOverlayBindingTombstone(binding.taskName, binding.triggerHash);
    const tombstoned = repo.getOverlayBinding(binding.taskName, binding.triggerHash);
    assert.equal(tombstoned.tombstone, true);
    assert.equal(tombstoned.hostId, null);
    assert.equal(repo.listOverlayBindings().length, 1);
  } finally {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\nautomations-overlay: ${passed} checks passed`);
