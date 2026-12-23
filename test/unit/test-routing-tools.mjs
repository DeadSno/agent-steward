/**
 * PROD-6: manage_routing / list_approvals / decide_approval.
 *
 * A) injected deps: безопасный вид конфига (метка провайдера — только boolean),
 *    валидация update, неизвестные ключи, пустой update, решения approvals.
 * B) физическая проверка на temp-БД: реальные спеки из dist/, персистентность
 *    routing_config_v1, маскировка причины approval, reject/approve через
 *    panel-api, профили core/admin.
 *
 * Запуск: node test/unit/test-routing-tools.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-routing-tools-"));
process.env.OPENCODE_SCHEDULER_DB = path.join(tempDir, "scheduler.db");
process.env.OPENCODE_SCHEDULER_LOCALE = "en";

const tools = await import("../../dist/core/routing-tools.js");
const { DEFAULT_ROUTING_CONFIG, getRoutingConfig } = await import("../../dist/core/routing-config.js");
const { initDb, closeDb } = await import("../../dist/db/index.js");
const { createToolSpecs } = await import("../../dist/index.js");
initDb();

let passed = 0;
let failed = 0;
function check(label, cond) {
  if (cond) {
    passed++;
    console.log(`OK: ${label}`);
  } else {
    failed++;
    console.error(`FAIL: ${label}`);
  }
}

// ---------- A) injected deps ----------
function fakeDeps(overrides = {}) {
  let config = {
    ...DEFAULT_ROUTING_CONFIG,
    exploreBudget: { ...DEFAULT_ROUTING_CONFIG.exploreBudget },
    providerCacheMark: "internal-mark",
  };
  return {
    getRoutingConfig: () => config,
    updateRoutingConfig: (patch) => {
      if (patch.betaCiWidthMax !== undefined && patch.betaCiWidthMax !== null) {
        const n = Number(patch.betaCiWidthMax);
        if (!Number.isFinite(n) || n <= 0 || n > 1) {
          throw new Error("TI-31: betaCiWidthMax должен быть числом в диапазоне (0, 1] или null.");
        }
      }
      config = { ...config, ...patch, exploreBudget: { ...config.exploreBudget, ...(patch.exploreBudget ?? {}) } };
      return config;
    },
    clearRoutingConfig: () => {
      config = { ...DEFAULT_ROUTING_CONFIG, exploreBudget: { ...DEFAULT_ROUTING_CONFIG.exploreBudget } };
      return config;
    },
    getCapConfig: () => ({ weeklyUsdCap: 5, monthlyUsdCap: 20, unknownShareMax: 0.2 }),
    sumCloudSpend: () => ({
      spentWeekUsd: 1,
      spentMonthUsd: 2,
      knownWeek: 3,
      knownMonth: 4,
      unknownWeek: 1,
      unknownMonth: 1,
      totalWeek: 4,
      totalMonth: 5,
      unknownShareWeek: 0.25,
      unknownShareMonth: 0.2,
    }),
    evaluateCap: (input) => ({
      enabled: true,
      holdCloud: false,
      holdUnknown: false,
      spentWeekUsd: input.spentWeekUsd,
      spentMonthUsd: input.spentMonthUsd,
      weeklyCap: input.config.weeklyUsdCap,
      monthlyCap: input.config.monthlyUsdCap,
      alert80: false,
      alert100: false,
      alertUnknown: false,
      unknownShare: 0.25,
      unknownShareMax: 0.2,
      knownWeek: input.knownWeek ?? 0,
      knownMonth: input.knownMonth ?? 0,
      unknownWeek: input.unknownWeek ?? 0,
      unknownMonth: input.unknownMonth ?? 0,
      totalWeek: input.totalWeek ?? 0,
      totalMonth: input.totalMonth ?? 0,
      reasons: [],
    }),
    listGateOutcomes: () => [],
    now: () => new Date("2026-12-21T00:00:00.000Z"),
    ...overrides,
  };
}

const deps = fakeDeps();
const getOut = tools.executeManageRouting(deps, { action: "get" });
check("unit get: success", getOut.success === true);
check(
  "unit get: метка провайдера не раскрыта (только boolean)",
  getOut.config.providerCacheMarkConfigured === true && !JSON.stringify(getOut).includes("internal-mark"),
);
check("unit get: exploreBudget в виде", getOut.config.exploreBudget.policy === "epsilon-greedy");

const statusOut = tools.executeManageRouting(deps, { action: "status" });
check(
  "unit status: cap присутствует с алертами",
  statusOut.success === true &&
    statusOut.cap.weeklyCap === 5 &&
    statusOut.cap.alert100 === false &&
    Array.isArray(statusOut.cap.reasons),
);

const badUpdate = tools.executeManageRouting(deps, { action: "update", betaCiWidthMax: 2 });
check(
  "unit update: betaCiWidthMax вне (0,1] → честная ошибка",
  badUpdate.success === false && /betaCiWidthMax/.test(badUpdate.error),
);

const emptyUpdate = tools.executeManageRouting(deps, { action: "update" });
check("unit update: без полей → ошибка, а не тихий no-op", emptyUpdate.success === false);

const unknownKey = tools.executeManageRouting(deps, { action: "get", bogus: 1 });
check(
  "unit: неизвестный ключ отклоняется (QA-PORT-11)",
  unknownKey.success === false && /неизвестные аргументы/.test(unknownKey.error),
);

const badAction = tools.executeManageRouting(deps, { action: "explode" });
check("unit: неизвестное действие отклоняется", badAction.success === false);

const clearOut = tools.executeManageRouting(deps, { action: "clear" });
check(
  "unit clear: сброс к дефолтам, метки нет",
  clearOut.success === true && clearOut.config.providerCacheMarkConfigured === false,
);

// SCOPE-3: панель одобрений удалена; заглушки fail-closed.
const listOut = tools.executeListApprovals(deps, {});
check("SCOPE-3: list_approvals fail-closed", listOut.success === false && listOut.approvals.length === 0);
const decideBad = await tools.executeDecideApproval(deps, { requestId: "req-1", decision: "maybe" });
check("SCOPE-3: decide_approval fail-closed", decideBad.success === false && /SCOPE-3/.test(decideBad.error));


// ---------- B) физическая проверка на temp-БД ----------
const allSpecs = createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "all" });
const byName = new Map(allSpecs.map((s) => [s.name, s]));
for (const name of ["manage_routing"]) {
  check(`physical: spec ${name} зарегистрирован`, byName.has(name));
}
async function exec(name, args) {
  const result = await byName.get(name).execute(args, undefined);
  return JSON.parse(result.content);
}

const upd = await exec("manage_routing", {
  action: "update",
  providerCacheMark: "secret-mark-xyz",
  betaCiWidthMax: 0.7,
});
check("physical update: success", upd.success === true);
check(
  "physical update: значение метки НЕ в выдаче",
  !JSON.stringify(upd).includes("secret-mark-xyz") && upd.config.providerCacheMarkConfigured === true,
);
check(
  "physical update: персистентность в routing_config_v1",
  getRoutingConfig().providerCacheMark === "secret-mark-xyz" && getRoutingConfig().betaCiWidthMax === 0.7,
);

const updBad = await exec("manage_routing", { action: "update", betaCiWidthMax: 2 });
check("physical update: валидация диапазона работает на реальной БД", updBad.success === false);

const statusPhys = await exec("manage_routing", { action: "status" });
check(
  "physical status: cap-вычисление на реальном ledger",
  statusPhys.success === true &&
    typeof statusPhys.cap.spentWeekUsd === "number" &&
    Array.isArray(statusPhys.cap.reasons),
);

const cleared = await exec("manage_routing", { action: "clear" });
check(
  "physical clear: метка и порог сброшены",
  cleared.success === true &&
    cleared.config.providerCacheMarkConfigured === false &&
    getRoutingConfig().betaCiWidthMax === null,
);

// audit-хуки спеков
const routingSpec = byName.get("manage_routing");
check(
  "physical audit: update → routing.update",
  routingSpec.audit?.({ action: "update" })?.action === "routing.update",
);
check("physical audit: get → null (чтение не audited)", routingSpec.audit?.({ action: "get" }) === null);

// SCOPE-4: list_approvals/decide_approval удалены из реестра; fail-closed поведение ядерных функций проверено выше.


// профили (SCOPE-2): core содержит маршрутизацию ядра, одобрения — admin-only
const coreSpecs = createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "core" }).map((s) => s.name);
const adminSpecs = createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "admin" }).map((s) => s.name);
check(
  "SCOPE-2 profile core: manage_routing есть, одобрений нет",
  coreSpecs.includes("manage_routing") &&
    !coreSpecs.includes("decide_approval") &&
    !coreSpecs.includes("list_approvals"),
);
check(
  "SCOPE-4 profile: профили едины — admin содержит manage_routing",
  adminSpecs.length === 13 && adminSpecs.includes("manage_routing"),
);
check("SCOPE-4 profile core: размер ядра делегирования (13)", coreSpecs.length === 13);


closeDb();
try {
  fs.rmSync(tempDir, { recursive: true, force: true });
} catch {
  /* best effort */
}

console.log(`\nrouting-tools: ${passed} passed, ${failed} failed`);
assert.equal(failed, 0, "routing-tools: есть провалы");
console.log("routing-tools: физическая проверка завершена (temp=" + tempDir + ")");
