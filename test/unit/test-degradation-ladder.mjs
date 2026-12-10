/**
 * ST-129.16: лестница деградации local-full → local-readonly → local-narrow → cloud.
 * Юнит-проверки чистой лестницы + интеграция с executeExecutionPlan.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const {
  DEGRADATION_RUNGS,
  DEGRADATION_TRIGGERS,
  DEFAULT_DEGRADATION_MAX_ATTEMPTS,
  rungForRouteTarget,
  buildDegradationInstruction,
  nextDegradationRung,
  classifyDegradationTrigger,
  degradationHistoryFields,
  formatDegradationDecision,
} = await import("../../dist/core/degradation-ladder.js");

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

check("ступени объявлены в порядке деградации", () => {
  assert.deepEqual([...DEGRADATION_RUNGS], ["local-full", "local-readonly", "local-narrow", "cloud"]);
  assert.deepEqual([...DEGRADATION_TRIGGERS], ["ctx_overflow", "toolCallInvalid", "stall", "gate_fail"]);
  assert.equal(DEFAULT_DEGRADATION_MAX_ATTEMPTS, 3);
});

check("маршрут local стартует с local-full, cloud — с cloud, review — без лестницы", () => {
  assert.equal(rungForRouteTarget("local"), "local-full");
  assert.equal(rungForRouteTarget("cloud"), "cloud");
  assert.equal(rungForRouteTarget("review"), null);
  assert.equal(rungForRouteTarget("explore"), null);
});

check("обычный провал двигает на одну ступень", () => {
  const first = nextDegradationRung("local-full", "gate_fail");
  assert.equal(first.from, "local-full");
  assert.equal(first.next, "local-readonly");
  assert.equal(first.action, "retry-local");
  assert.equal(first.attempts, 1);
  assert.match(first.reason, /gate_fail.*local-readonly/);

  const second = nextDegradationRung("local-readonly", "toolCallInvalid", { attempts: 1 });
  assert.equal(second.next, "local-narrow");
  assert.equal(second.action, "retry-local");
  assert.equal(second.attempts, 2);

  const third = nextDegradationRung("local-narrow", "stall", { attempts: 2 });
  assert.equal(third.next, "cloud");
  assert.equal(third.action, "escalate-cloud");
  assert.equal(third.attempts, 3);
});

check("ctx_overflow с full/readonly прыгает сразу в narrow", () => {
  assert.equal(nextDegradationRung("local-full", "ctx_overflow").next, "local-narrow");
  assert.equal(nextDegradationRung("local-readonly", "ctx_overflow", { attempts: 1 }).next, "local-narrow");
  assert.equal(nextDegradationRung("local-narrow", "ctx_overflow", { attempts: 2 }).next, "cloud");
});

check("облако — последняя ступень без автоматических переходов", () => {
  const decision = nextDegradationRung("cloud", "gate_fail", { attempts: 3 });
  assert.equal(decision.next, null);
  assert.equal(decision.action, "stop");
  assert.match(decision.reason, /последняя ступень/);
  assert.equal(formatDegradationDecision(decision), decision.reason);
});

check("счётчик попыток останавливает зацикливание", () => {
  const decision = nextDegradationRung("local-readonly", "gate_fail", { attempts: 3, maxAttempts: 3 });
  assert.equal(decision.next, null);
  assert.equal(decision.action, "stop");
  assert.equal(decision.attempts, 3);
  assert.match(decision.reason, /исчерпан лимит переходов/);

  const custom = nextDegradationRung("local-full", "gate_fail", { attempts: 1, maxAttempts: 1 });
  assert.equal(custom.action, "stop");
});

check("инструкции ступеней описывают контракт", () => {
  assert.equal(buildDegradationInstruction("local-full"), "");
  assert.match(buildDegradationInstruction("local-readonly"), /только в режиме чтения/);
  assert.match(buildDegradationInstruction("local-readonly"), /FINDING\/VERDICT/);
  assert.match(buildDegradationInstruction("local-narrow"), /Одна задача — один файл/);
  assert.match(buildDegradationInstruction("local-narrow"), /Не расширяй SCOPE/);
  assert.match(buildDegradationInstruction("cloud"), /контекст-пак/);
});

check("триггеры классифицируются: явные флаги и тексты", () => {
  assert.equal(classifyDegradationTrigger({ ctxOverflow: true }), "ctx_overflow");
  assert.equal(classifyDegradationTrigger({ error: "ctx_overflow: need 20000 tokens" }), "ctx_overflow");
  assert.equal(classifyDegradationTrigger({ gateReason: "context length exceeded" }), "ctx_overflow");
  assert.equal(classifyDegradationTrigger({ toolCallInvalidDelta: 1 }), "toolCallInvalid");
  assert.equal(classifyDegradationTrigger({ error: "invalid tool call: edit" }), "toolCallInvalid");
  assert.equal(classifyDegradationTrigger({ stalled: true }), "stall");
  assert.equal(classifyDegradationTrigger({ error: "watchdog timeout" }), "stall");
  assert.equal(classifyDegradationTrigger({ error: "tests failed" }), "gate_fail");
  // ST-138.1 (WAVE-3b): ST-128.10 watchdog-сообщение обёртки (рус.) — это stall,
  // а не gate_fail (F1 WAVE-3a, прогоны 1233/1234 классифицировались неверно).
  assert.equal(
    classifyDegradationTrigger({
      error: "ST-128.10: обёртка прервана на стадии «Ожидание ответа модели: ollama/mimo-v2.6:9b»",
    }),
    "stall",
  );
});

check("явный ctxOverflow важнее счётчика tool-call", () => {
  assert.equal(classifyDegradationTrigger({ ctxOverflow: true, toolCallInvalidDelta: 2 }), "ctx_overflow");
});

check("history-поля фиксируют переход", () => {
  const decision = nextDegradationRung("local-full", "ctx_overflow");
  assert.deepEqual(degradationHistoryFields(decision), {
    degradationFrom: "local-full",
    degradationRung: "local-narrow",
    degradationTrigger: "ctx_overflow",
    degradationAction: "retry-local",
    degradationAttempts: 1,
  });
});

// --- интеграция с execution loop ------------------------------------------
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-st12916-"));
const { initDb } = await import("../../dist/db/index.js");
const execution = await import("../../dist/core/execution.js");
initDb(path.join(tempRoot, "st12916.db"));

await checkAsync("executeExecutionPlan проходит full → readonly → narrow → cloud", async () => {
  const prompts = [];
  let localCalls = 0;
  let cloudCalls = 0;
  const localExecutor = {
    id: "local",
    supports: (route) => route.executor === "local",
    execute: ({ context }) => {
      localCalls += 1;
      prompts.push(context.prompt ?? "");
      return { output: `local-${localCalls}` };
    },
  };
  const cloudExecutor = {
    id: "cloud",
    supports: (route) => route.executor === "cloud",
    execute: ({ context }) => {
      cloudCalls += 1;
      prompts.push(context.prompt ?? "");
      return { output: "cloud" };
    },
  };
  const plan = await execution.buildExecutionPlan(
    execution.createAdHocRunContext("ST-129.16 ladder", {
      taskName: "st12916-ladder",
      cwd: tempRoot,
      taskType: "run_tests",
      riskClass: "R0",
    }),
  );
  const run = await execution.executeExecutionPlan(plan, {
    executors: [localExecutor, cloudExecutor],
    gate: ({ step }) =>
      step.route.executor === "cloud" ? { ok: true } : { ok: false, reason: "local gate fail" },
    escalation: { enabled: true, degradation: { enabled: true } },
  });

  assert.equal(localCalls, 3);
  assert.equal(cloudCalls, 1);
  assert.equal(run.status, "passed");
  assert.equal(run.steps[0].target, "cloud");
  assert.equal(run.steps[0].degradationRung, "cloud");
  assert.equal(run.steps[0].degradationAttempts, 3);
  assert.equal(run.steps[0].degradationTrigger, "gate_fail");
  assert.match(prompts[1], /ступень local-readonly/);
  assert.match(prompts[2], /ступень local-narrow/);
  assert.match(prompts[3], /ступень cloud|контекст-пак/);
});

await checkAsync("без degradation.enabled поведение прежнее: local → cloud", async () => {
  const prompts = [];
  let localCalls = 0;
  let cloudCalls = 0;
  const localExecutor = {
    id: "local",
    supports: (route) => route.executor === "local",
    execute: ({ context }) => {
      localCalls += 1;
      prompts.push(context.prompt ?? "");
      return { output: "local" };
    },
  };
  const cloudExecutor = {
    id: "cloud",
    supports: (route) => route.executor === "cloud",
    execute: ({ context }) => {
      cloudCalls += 1;
      prompts.push(context.prompt ?? "");
      return { output: "cloud" };
    },
  };
  const plan = await execution.buildExecutionPlan(
    execution.createAdHocRunContext("ST-129.16 legacy", {
      taskName: "st12916-legacy",
      cwd: tempRoot,
      taskType: "run_tests",
      riskClass: "R0",
    }),
  );
  const run = await execution.executeExecutionPlan(plan, {
    executors: [localExecutor, cloudExecutor],
    gate: ({ step }) =>
      step.route.executor === "cloud" ? { ok: true } : { ok: false, reason: "local gate fail" },
    escalation: { enabled: true },
  });

  assert.equal(localCalls, 1);
  assert.equal(cloudCalls, 1);
  assert.equal(run.status, "passed");
  assert.equal(run.steps[0].target, "cloud");
  assert.equal(run.steps[0].degradationRung, undefined);
  assert.equal(prompts[1].includes("ступень local-readonly"), false);
});

console.log(`\n${passed} checks passed`);
