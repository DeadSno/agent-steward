// ST-51: capability map с LoRA-адаптерами и shadow/canary-гейт.
//
// Проверяем:
//  - запись адаптера в capability_map (`adapter:<id>`, `offline://adapter/<id>`);
//  - eval-оценки сохраняются как success/first-pass статистика;
//  - eval-lift влияет на роутинг только через shadow с 0% трафика;
//  - shadow → canary 5% проходит только по успешному гейту;
//  - провал гейта даёт откат с нулевыми долями и командой отката.
//
// Запуск: node test-lora-capability.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sched-lora-capability-"));
const dbPath = path.join(tempRoot, "scheduler.db");
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_DB = dbPath;

let passed = 0;
let failed = 0;
const check = (name, cond) => {
  const ok = !!cond;
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}`);
};
const checkThrows = (name, fn) => {
  try {
    fn();
    check(name, false);
  } catch {
    check(name, true);
  }
};

const { initDb, closeDb } = await import("../../dist/db/index.js");
const capability = await import("../../dist/db/capability-repo.js");
const lora = await import("../../dist/core/lora-capability.js");

initDb(dbPath);

const adapterId = "abc123def456";
const metrics = { successRate: 0.92, firstPassRate: 0.81, netEconomyUsd: 3.5, cases: 40 };
const baseline = { successRate: 0.85, firstPassRate: 0.72, netEconomyUsd: 2.1, cases: 40 };

// --- ST-51.1: адаптер в capability map --------------------------------------
console.log("\n=== ST-51.1 capability map adapter ===");
check("task type адаптера: adapter:<id>", lora.loraAdapterTaskType(adapterId) === `adapter:${adapterId}`);
check("ссылка на веса: offline://adapter/<id>", lora.loraAdapterRef(adapterId) === `offline://adapter/${adapterId}`);
check("isLoraAdapterTaskType распознаёт адаптер", lora.isLoraAdapterTaskType(`adapter:${adapterId}`));
check("isLoraAdapterTaskType не трогает обычную задачу", !lora.isLoraAdapterTaskType("write_file"));
check("id извлекается из task type", lora.loraAdapterIdFromTaskType(`adapter:${adapterId}`) === adapterId);
checkThrows("пустой adapterId отклоняется", () => lora.loraAdapterTaskType(""));

const recorded = capability.recordLoraAdapterCapability({ adapterId, metrics });
check("адаптер записан в capability_map", recorded.taskType === `adapter:${adapterId}`);
check("model = offline://adapter/<id>", recorded.model === `offline://adapter/${adapterId}`);
check("adapterRef виден в записи", recorded.adapterRef === `offline://adapter/${adapterId}`);
check("runsTotal = cases", recorded.runsTotal === 40);
check("runsPassed = round(successRate * cases)", recorded.runsPassed === 37);
check("firstPassCount = round(firstPassRate * cases)", recorded.firstPassCount === 32);
check("successRate сохранён", Math.abs(recorded.successRate - 0.92) < 1e-9);
check("firstPassRate вычислен", Math.abs(recorded.firstPassRate - 32 / 40) < 1e-9);

const fetched = capability.getLoraAdapterCapability(adapterId);
check("getLoraAdapterCapability читает запись", fetched?.adapterId === adapterId);
check("getLoraAdapterCapability отдаёт ссылку", fetched?.adapterRef === `offline://adapter/${adapterId}`);
check("listLoraAdapterCapabilities видит адаптер", capability.listLoraAdapterCapabilities().some((item) => item.adapterId === adapterId));
check("обычная карта не пуста адаптерами", capability.getCapability("write_file") === null);

const replaced = capability.recordLoraAdapterCapability({
  adapterId,
  metrics: { ...metrics, cases: 60, successRate: 0.9, firstPassRate: 0.8 },
  costUsd: 0.02,
  timeMs: 1200,
});
check("повторная запись заменяет агрегат, а не копит", replaced.runsTotal === 60);
check("avgCostUsd сохранён", Math.abs(replaced.avgCostUsd - 0.02) < 1e-9);
check("avgTimeMs сохранён", replaced.avgTimeMs === 1200);
checkThrows("некорректные метрики отклоняются", () =>
  capability.recordLoraAdapterCapability({ adapterId: "bad", metrics: { ...metrics, cases: 0 } }),
);
checkThrows("пустой adapterId в записи отклоняется", () =>
  capability.recordLoraAdapterCapability({ adapterId: "  ", metrics }),
);
check("неизвестный адаптер: null", capability.getLoraAdapterCapability("nope") === null);

// --- ST-51.2: eval-lift только через shadow --------------------------------
console.log("\n=== ST-51.2 eval-lift и shadow ===");
const evalPass = {
  kind: "lora-adapter-eval",
  version: "1.0",
  adapterId,
  datasetHash: "dataset-hash",
  createdAt: "2026-12-01T00:00:00.000Z",
  metrics,
  baseline,
  verdict: "pass",
  checks: [{ id: "no_degradation", ok: true, detail: "ok" }],
};
const lift = lora.computeLoraEvalLift(evalPass);
check("lift success rate", Math.abs(lift.successRateDelta - 0.07) < 1e-9);
check("lift first-pass rate", Math.abs(lift.firstPassRateDelta - 0.09) < 1e-9);
check("lift economy", Math.abs(lift.netEconomyDeltaUsd - 1.4) < 1e-9);
check("lift положительный", lift.positive === true);

const shadowRoute = lora.routeLoraAdapterThroughShadow({
  baseTarget: "local",
  adapter: capability.getLoraAdapterCapability(adapterId),
  evalResult: evalPass,
});
check("shadow route включает адаптер", shadowRoute.shadow === true);
check("shadow route не меняет base target", shadowRoute.target === "local" && shadowRoute.baseTarget === "local");
check("shadow route держит 0% трафика", shadowRoute.trafficShare === 0 && shadowRoute.canaryShare === 0);
check("shadow route несёт lift", shadowRoute.lift?.successRateDelta === 0.07);
check("shadow reason = shadow-only", shadowRoute.reason === "shadow-only");

const noAdapterRoute = lora.routeLoraAdapterThroughShadow({
  baseTarget: "review",
  adapter: null,
  evalResult: evalPass,
});
check("без адаптера shadow выключен", noAdapterRoute.shadow === false && noAdapterRoute.reason === "no-adapter");
check("без адаптера цель не меняется", noAdapterRoute.target === "review");

const evalMissing = lora.routeLoraAdapterThroughShadow({
  baseTarget: "local",
  adapter: capability.getLoraAdapterCapability(adapterId),
});
check("без eval shadow выключен", evalMissing.shadow === false && evalMissing.reason === "eval-missing");

const evalFailed = lora.routeLoraAdapterThroughShadow({
  baseTarget: "local",
  adapter: capability.getLoraAdapterCapability(adapterId),
  evalResult: { ...evalPass, verdict: "fail" },
});
check("проваленный eval не включает shadow", evalFailed.shadow === false && evalFailed.reason === "eval-failed");

const mismatched = lora.routeLoraAdapterThroughShadow({
  baseTarget: "local",
  adapter: capability.getLoraAdapterCapability(adapterId),
  evalResult: { ...evalPass, adapterId: "other-adapter" },
});
check("чужой eval не включает shadow", mismatched.shadow === false && mismatched.reason === "adapter-mismatch");

const noLift = lora.routeLoraAdapterThroughShadow({
  baseTarget: "local",
  adapter: capability.getLoraAdapterCapability(adapterId),
  evalResult: { ...evalPass, metrics: { ...metrics, ...baseline } },
});
check("нулевой lift не включает shadow", noLift.shadow === false && noLift.reason === "no-lift");

capability.recordCapabilityOutcome({ taskType: "write_file", passed: true, attempts: 1 });
capability.recordCapabilityOutcome({ taskType: "write_file", passed: true, attempts: 1 });
capability.recordCapabilityOutcome({ taskType: "write_file", passed: true, attempts: 1 });
const integrated = capability.decideCapabilityRouteWithLora("write_file", {
  adapterId,
  evalResult: evalPass,
});
check("интеграция: базовая цель local", integrated.base.target === "local");
check("интеграция: адаптер только shadow", integrated.adapter.shadow === true && integrated.adapter.target === "local");
check("интеграция: трафик адаптера 0%", integrated.adapter.trafficShare === 0);

// --- ST-51.3: shadow → canary 5% и откат ------------------------------------
console.log("\n=== ST-51.3 canary gate ===");
const rollout = {
  kind: "lora-rollout",
  format: "agent-steward.lora-rollout",
  version: "1.0",
  adapterId,
  mode: "shadow",
  enabledAt: "2026-12-01T00:00:00.000Z",
  trafficShare: 0,
  canaryShare: 0,
  decisionOk: true,
  rollbackCommand: "git checkout HEAD -- reports/acceptance-baseline.json",
};
const comparisonOk = {
  ok: true,
  checks: [],
  next: "canary",
  canaryShare: 0.05,
};
const gateOk = lora.gateLoraCanary(rollout, comparisonOk, shadowRoute);
check("гейт: shadow zero проходит", gateOk.checks.find((item) => item.id === "shadow_traffic_zero")?.ok === true);
check("гейт: canary разрешён", gateOk.ok === true && gateOk.next === "canary");
check("гейт: 5% трафика", gateOk.trafficShare === 0.05 && gateOk.canaryShare === 0.05);

const advanced = lora.advanceLoraRollout(rollout, comparisonOk, { route: shadowRoute });
check("advance: rollout перешёл в canary", advanced.rollout?.mode === "canary");
check("advance: доля 5%", advanced.rollout?.trafficShare === 0.05 && advanced.rollout?.canaryShare === 0.05);
check("advance: откат не нужен", advanced.rollback === null);

const comparisonBlocked = { ok: false, checks: [], next: "blocked", canaryShare: 0 };
const gateBlocked = lora.gateLoraCanary(rollout, comparisonBlocked);
check("гейт: провал сравнения блокирует canary", gateBlocked.ok === false && gateBlocked.next === "rollback");
check("гейт: при провале 0%", gateBlocked.trafficShare === 0 && gateBlocked.canaryShare === 0);

const rolledBack = lora.advanceLoraRollout(rollout, comparisonBlocked);
check("advance: провал даёт откат", rolledBack.rollback !== null && rolledBack.rollout === null);
check("откат: доли обнулены", rolledBack.rollback?.trafficShare === 0 && rolledBack.rollback?.canaryShare === 0);
check("откат: команда сохранена", rolledBack.rollback?.command === rollout.rollbackCommand);

const alreadyCanary = { ...rollout, mode: "canary", trafficShare: 0.05, canaryShare: 0.05 };
const gateFromCanary = lora.gateLoraCanary(alreadyCanary, comparisonOk);
check("гейт: повторный переход из canary запрещён", gateFromCanary.ok === false && gateFromCanary.next === "rollback");

closeDb();
fs.rmSync(tempRoot, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
