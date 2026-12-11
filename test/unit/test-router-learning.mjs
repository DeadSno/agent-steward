// ST-121.2: CapabilityRouter.learn(outcome) поверх durable gate_outcomes / capability_map.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const router = await import("agent-steward/router");
const math = await import("../../dist/core/router/capability-math.js");
const capability = await import("../../dist/db/capability-repo.js");
const { initDb, closeDb } = await import("../../dist/db/index.js");

let failures = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`OK: ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`FAIL: ${name} — ${err.message}`);
  }
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "st1212-router-"));
initDb(path.join(tempRoot, "router-learning.db"));

const failed = { passed: false, attempts: 1, firstPass: false };
const passed = { passed: true, attempts: 1, firstPass: true };

check("ST-121.2: router.js реэкспортирует escalationAllowedByLearning", () => {
  assert.equal(router.escalationAllowedByLearning, math.escalationAllowedByLearning);
});

check("ST-121.2: 1 провал ещё не меняет маршрут (explore)", () => {
  const decision = capability.capabilityRouterLearn({ ...failed, taskType: "st1212-unit" });
  assert.equal(decision.target, "explore");
  assert.equal(decision.runsTotal, 1);
});

check("ST-121.2: 3 провала подряд → cloud/escalate", () => {
  capability.capabilityRouterLearn({ ...failed, taskType: "st1212-unit" });
  const decision = capability.capabilityRouterLearn({ ...failed, taskType: "st1212-unit" });
  assert.equal(decision.target, "cloud");
  assert.equal(decision.reason, "escalate");
  assert.ok(decision.effectiveSuccessRate <= router.CLOUD_FAILURE_THRESHOLD);
});

check("ST-121.2: исход пишется в capability_map (durable)", () => {
  const record = capability.getCapability("st1212-unit");
  assert.ok(record);
  assert.equal(record.runsTotal, 3);
  assert.equal(record.runsPassed, 0);
  assert.equal(record.firstPassCount, 0);
  assert.deepEqual(record.last10Runs, [0, 0, 0]);
});

check("ST-121.2: последующие успехи не перезаписывают историю, а пополняют её", () => {
  capability.capabilityRouterLearn({ ...passed, taskType: "st1212-unit" });
  const record = capability.getCapability("st1212-unit");
  assert.equal(record.runsTotal, 4);
  assert.equal(record.runsPassed, 1);
  assert.equal(record.firstPassCount, 1);
});

check("ST-121.2: persist:false не меняет БД (эскалация уже пишет через recordGateVerdict)", () => {
  const before = capability.getCapability("st1212-nopersist");
  capability.capabilityRouterLearn({ ...failed, taskType: "st1212-nopersist" }, { persist: false });
  assert.equal(capability.getCapability("st1212-nopersist"), null);
  assert.equal(before, null);
});

check("ST-121.2: надёжный local запрещает эскалацию после одного сбоя", () => {
  for (let index = 0; index < 10; index += 1) {
    capability.capabilityRouterLearn({ ...passed, taskType: "st1212-reliable" });
  }
  const decision = capability.capabilityRouterLearn({ ...failed, taskType: "st1212-reliable" }, { persist: false });
  assert.equal(decision.target, "local");
  assert.equal(decision.source, "learned");
  assert.equal(math.escalationAllowedByLearning(decision, math.emptyExploreUsage(), { enabled: true }), false);
});

check("ST-138.1: override force снимает learning-вето для надёжного local; без него поведение ST-121.2 неизменно", () => {
  const reliableLocal = {
    taskType: "st1381-reliable",
    target: "local",
    reason: "reliable",
    source: "learned",
    runsTotal: 10,
    successRate: 1,
    decayedSuccessRate: 1,
    firstPassRate: 1,
    effectiveSuccessRate: 1,
  };
  const usage = math.emptyExploreUsage();
  // Infra-триггер/hard-гейт: вызывающий передаёт force — вето снято.
  assert.equal(math.escalationAllowedByLearning(reliableLocal, usage, { enabled: true }, { force: true }), true);
  // Явный force:false и отсутствие override — старое поведение ST-121.2.
  assert.equal(math.escalationAllowedByLearning(reliableLocal, usage, { enabled: true }, { force: false }), false);
  assert.equal(math.escalationAllowedByLearning(reliableLocal, usage, { enabled: true }), false);
  // Explore-путь override не обходит бюджет при force:false.
  const explore = { ...reliableLocal, target: "explore", reason: "no-data" };
  assert.equal(
    math.escalationAllowedByLearning(explore, { runs: 99, tokens: 999999, windowStart: "" }, { enabled: true }, {}),
    false,
  );
});

check("ST-121.2: cloud/review и статические правила разрешают эскалацию", () => {
  const cloud = {
    taskType: "st1212-cloud",
    target: "cloud",
    reason: "escalate",
    source: "learned",
    runsTotal: 5,
    successRate: 0,
    decayedSuccessRate: 0,
    firstPassRate: 0,
    effectiveSuccessRate: 0,
  };
  const review = { ...cloud, target: "review", reason: "review" };
  const staticDecision = { ...cloud, target: "local", reason: "static-rule", source: "static" };
  const usage = math.emptyExploreUsage();
  assert.equal(math.escalationAllowedByLearning(cloud, usage), true);
  assert.equal(math.escalationAllowedByLearning(review, usage), true);
  assert.equal(math.escalationAllowedByLearning(staticDecision, usage), true);
  assert.equal(math.escalationAllowedByLearning(null, usage), true);
});

check("ST-121.2: explore-эскалация ограничена бюджетом запусков и токенов", () => {
  const explore = {
    taskType: "st1212-explore",
    target: "explore",
    reason: "no-data",
    source: "learned",
    runsTotal: 0,
    successRate: 0,
    decayedSuccessRate: 0,
    firstPassRate: 0,
    effectiveSuccessRate: 0,
  };
  const budget = { enabled: true, maxRuns: 3, windowRuns: 10, maxTokens: 20000 };
  assert.equal(math.escalationAllowedByLearning(explore, math.emptyExploreUsage(), budget), true);
  assert.equal(math.escalationAllowedByLearning(explore, { runs: 0, tokens: 20000, windowStart: "" }, budget), false);
  assert.equal(math.escalationAllowedByLearning(explore, { runs: 3, tokens: 0, windowStart: "" }, budget), false);
  assert.equal(math.escalationAllowedByLearning(explore, { runs: 2, tokens: 100, windowStart: "" }, budget), true);
});

closeDb();
fs.rmSync(tempRoot, { recursive: true, force: true });
console.log(`ST-121.2 router learning: ${failures === 0 ? "no" : failures} failures`);
if (failures > 0) process.exitCode = 1;
