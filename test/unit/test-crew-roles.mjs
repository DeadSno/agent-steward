// Деталь 3.23 / ST-41: контракт crew-ролей, handoff worker → reviewer
// и запрет подмены решений оркестратора выводом агента.
//
// Запуск: node test-crew-roles.mjs (после npm run build).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let passed = 0;
let failed = 0;
const check = (message, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`OK   ${message}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${message}: ${error?.message ?? error}`);
  }
};
const checkAsync = async (message, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`OK   ${message}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${message}: ${error?.message ?? error}`);
  }
};

const crew = await import("../../dist/core/crew.js");
const core = await import("../../dist/core-entry.js");

const {
  CREW_MAX_ARTIFACTS,
  CREW_MAX_OUTPUT_CHARS,
  CREW_ROLES_FORMAT,
  CREW_ROLES_METHODOLOGY_URL,
  CREW_ROLES_VERSION,
  CrewRoleError,
  RESERVED_DECISION_KEYS,
  ROLE_CAPABILITIES,
  acceptReviewerHandoff,
  assertCrewRoleAllowed,
  assertNoRoleOverride,
  buildWorkerHandoff,
  crewHandoffKey,
} = crew;

// --- ST-41.1: контракт ролей ---------------------------------------------------
check("ST-41.1: формат, версия и методика зафиксированы", () => {
  assert.equal(CREW_ROLES_FORMAT, "agent-steward/crew-roles");
  assert.equal(CREW_ROLES_VERSION, "1.0.0");
  assert.match(CREW_ROLES_METHODOLOGY_URL, /PIPELINE\.md#crew-roles/);
});

check("ST-41.1: роли ограничены работой с артефактом", () => {
  assert.deepEqual([...ROLE_CAPABILITIES.planner], ["plan.decompose"]);
  assert.deepEqual([...ROLE_CAPABILITIES.worker], ["artifact.produce"]);
  assert.deepEqual([...ROLE_CAPABILITIES.reviewer], ["artifact.review"]);
  for (const role of ["worker", "reviewer"]) {
    assert.throws(() => assertCrewRoleAllowed(role, "gate.verdict"), CrewRoleError);
    assert.throws(() => assertCrewRoleAllowed(role, "effect_intent.record"), CrewRoleError);
    assert.throws(() => assertCrewRoleAllowed(role, "effect_intent.apply"), CrewRoleError);
  }
  assert.doesNotThrow(() => assertCrewRoleAllowed("worker", "artifact.produce"));
  assert.doesNotThrow(() => assertCrewRoleAllowed("reviewer", "artifact.review"));
});

check("ST-41.1: handoff детерминирован и содержит identity шага", () => {
  const input = {
    runId: "run-41",
    stepName: "review",
    attempt: 2,
    output: { b: 2, a: { d: 4, c: 3 } },
    artifactKeys: ["reports/b.md", "./reports/a.md", "reports/b.md"],
  };
  const first = buildWorkerHandoff(input);
  const second = buildWorkerHandoff(input);
  assert.deepEqual(first, second);
  assert.equal(first.key, "run-41:review:handoff:2");
  assert.equal(first.key, crewHandoffKey("run-41", "review", 2));
  assert.equal(first.producer, "worker");
  assert.equal(first.consumer, "reviewer");
  assert.equal(first.output, '{"a":{"c":3,"d":4},"b":2}');
  assert.deepEqual(first.artifactKeys, ["reports/a.md", "reports/b.md"]);
  assert.equal(first.truncated, false);
});

check("ST-41.1: длинный вывод усекается по лимиту", () => {
  const handoff = buildWorkerHandoff({
    runId: "run-41",
    stepName: "worker",
    output: "x".repeat(CREW_MAX_OUTPUT_CHARS + 100),
    artifactKeys: [],
  });
  assert.equal(handoff.output.length, CREW_MAX_OUTPUT_CHARS);
  assert.equal(handoff.truncated, true);
  assert.equal(handoff.fullLength, CREW_MAX_OUTPUT_CHARS + 102);
});

check("ST-41.1: лимит артефактов защищён", () => {
  assert.throws(
    () =>
      buildWorkerHandoff({
        runId: "run-41",
        stepName: "worker",
        output: [],
        artifactKeys: Array.from({ length: CREW_MAX_ARTIFACTS + 1 }, (_, i) => `a/${i}`),
      }),
    CrewRoleError
  );
});

check("ST-41.1: пустые identity и неверная попытка отклоняются", () => {
  assert.throws(() => buildWorkerHandoff({ runId: "", stepName: "x", output: 1 }), CrewRoleError);
  assert.throws(() => buildWorkerHandoff({ runId: "r", stepName: "", output: 1 }), CrewRoleError);
  assert.throws(() => buildWorkerHandoff({ runId: "r", stepName: "s", attempt: 0, output: 1 }), CrewRoleError);
});

check("ST-41.1: reviewer принимает корректный handoff", () => {
  const handoff = buildWorkerHandoff({ runId: "run-41", stepName: "worker", output: { ok: true } });
  const accepted = acceptReviewerHandoff(handoff, { runId: "run-41", stepName: "worker" });
  assert.deepEqual(accepted, handoff);
});

check("ST-41.1: reviewer отвергает подмену identity, формата и вывода", () => {
  const handoff = buildWorkerHandoff({ runId: "run-41", stepName: "worker", output: { ok: true } });
  assert.throws(() => acceptReviewerHandoff(handoff, { runId: "run-42", stepName: "worker" }), CrewRoleError);
  assert.throws(() => acceptReviewerHandoff(handoff, { runId: "run-41", stepName: "review" }), CrewRoleError);
  assert.throws(
    () => acceptReviewerHandoff(handoff, { runId: "run-41", stepName: "worker", attempt: 2 }),
    CrewRoleError
  );
  assert.throws(() => acceptReviewerHandoff({ ...handoff, format: "other" }, { runId: "run-41", stepName: "worker" }), CrewRoleError);
  assert.throws(() => acceptReviewerHandoff({ ...handoff, consumer: "worker" }, { runId: "run-41", stepName: "worker" }), CrewRoleError);
  assert.throws(() => acceptReviewerHandoff({ ...handoff, output: "{}" }, { runId: "run-41", stepName: "worker" }), CrewRoleError);
});

// --- ST-41.3: запрет подмены гейта и Effect Intent -------------------------------
check("ST-41.3: все зарезервированные ключи запрещены", () => {
  for (const key of RESERVED_DECISION_KEYS) {
    assert.throws(() => assertNoRoleOverride("reviewer", { [key]: "pass" }), CrewRoleError);
  }
});

check("ST-41.3: вложенные попытки подмены также ловятся", () => {
  assert.throws(
    () => assertNoRoleOverride("reviewer", { notes: [{ deep: { effectIntents: [] } }] }),
    CrewRoleError
  );
  assert.doesNotThrow(() => assertNoRoleOverride("reviewer", { notes: "verdict слова в тексте" }));
  assert.throws(
    () => buildWorkerHandoff({ runId: "r", stepName: "s", output: { gateVerdict: "pass" } }),
    CrewRoleError
  );
});

check("ST-41.1: контракт доступен через публичный facade", () => {
  assert.equal(core.CREW_ROLES_FORMAT, CREW_ROLES_FORMAT);
  assert.equal(typeof core.buildWorkerHandoff, "function");
  assert.equal(typeof core.acceptReviewerHandoff, "function");
  assert.equal(typeof core.assertNoRoleOverride, "function");
});

// --- ST-41.2/41.3: интеграция в единый execution loop -------------------------
const db = await import("../../dist/db/index.js");
const execution = await import("../../dist/core/execution.js");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "st41-crew-"));
db.initDb(path.join(tempRoot, "st41.db"));

const twoStepPlan = async (taskName) => {
  const context = execution.createAdHocRunContext(`ST-41 proof ${taskName}`, {
    taskName,
    cwd: tempRoot,
    policy: "secure",
  });
  const plan = await execution.buildExecutionPlan(context);
  plan.steps.push({ ...plan.steps[0], stepName: `${plan.steps[0].stepName}-review` });
  return plan;
};

await checkAsync(
  "ST-41.2: reviewer получает проверенный handoff worker в execution loop",
  async () => {
    const plan = await twoStepPlan("st41-handoff");
    const seen = [];
    const executor = {
      id: "st41-worker-reviewer",
      supports: () => true,
      execute: (input) => {
        seen.push({
          role: input.agentRole,
          handoffKey: input.handoff?.key ?? null,
          handoffOutput: input.handoff?.output ?? null,
        });
        return {
          output: JSON.stringify({ step: input.step.stepName, role: input.agentRole }),
        };
      },
    };
    let gateCalls = 0;
    const result = await execution.executeExecutionPlan(plan, {
      executors: [executor],
      gate: () => {
        gateCalls += 1;
        return { ok: true };
      },
    });
    assert.equal(result.status, "passed");
    assert.equal(result.steps.length, 2);
    assert.deepEqual(
      seen.map((item) => item.role),
      ["worker", "reviewer"],
    );
    assert.equal(seen[0].handoffKey, null);
    assert.ok(seen[1].handoffKey, "reviewer должен получить handoff");
    assert.equal(seen[1].handoffOutput, JSON.stringify(result.steps[0].output));
    assert.equal(result.steps[1].handoffKey, seen[1].handoffKey);
    assert.equal(gateCalls, 2);
  },
);

await checkAsync("ST-41.3: вывод reviewer с Effect Intent не вызывает гейт", async () => {
  const plan = await twoStepPlan("st41-tamper");
  let gateCalls = 0;
  const executor = {
    id: "st41-tamper",
    supports: () => true,
    execute: (input) =>
      input.agentRole === "reviewer"
        ? { output: { report: "review", effectIntents: [{ id: "forged" }] } }
        : { output: "worker done" },
  };
  const result = await execution.executeExecutionPlan(plan, {
    executors: [executor],
    gate: () => {
      gateCalls += 1;
      return { ok: true };
    },
  });
  assert.equal(result.status, "failed");
  assert.equal(gateCalls, 1, "гейт вызывается только для worker-шага");
  assert.equal(result.steps[1].status, "failed");
  assert.match(result.steps[1].error, /подменить решение оркестратора/);
  assert.ok(!result.effects?.length, "подменённые намерения не применяются");
});

db.closeDb();
fs.rmSync(tempRoot, { recursive: true, force: true });

console.log(`crew-roles: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
