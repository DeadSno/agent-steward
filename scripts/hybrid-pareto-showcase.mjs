#!/usr/bin/env node
// Ручной инструмент (CR-7): не подключён в package.json scripts/CI, запуск только вручную.
/**
 * HYB-5.1: публичная Pareto-витрина из датированных платтных повторов HYB-0.2.
 *
 * Источник правды — три датированных отчёта 2026-12-20
 * (`docs/hybrid-0.2-repeat-2026-12-20{,-r2,-r3}.json`; generatedAt обязателен,
 * цифры без даты не публикуем). Скрипт пулит исходы (outcomes) трёх прогонов
 * задача-прогон за задачей-прогоном: знаменатель руки = 24 (8 задач корпуса ×
 * 3 повтора), retention считается парно внутри каждого прогона и суммируется.
 * Cherry-picking одного лучшего прогона запрещён построением: per-repeat
 * строки лежат в repeats[] рядом с pooled-числами.
 *
 * Витрина совместима по форме с прежней одно-снапшотной версией (arms/byClass/
 * retention/saving/killGate для scripts/build-site.mjs) плюс repeats[] и
 * cloudTariff. Kill-gate ВЫЧИСЛЕН из pooled-чисел по recorded-правилу HYB-0.2,
 * а не зашит вердикт. Неизвестная стоимость никогда не становится $0:
 * среднее считается только по принятым исходам с известной полной стоимостью,
 * известные/неизвестные считаются и печатаются.
 *
 * Режимы:
 *   node scripts/hybrid-pareto-showcase.mjs           — пересобрать reports/hybrid-pareto-0.2.json
 *   node scripts/hybrid-pareto-showcase.mjs --check   — проверить, что закоммиченный артефакт равен выводу из повторов (exit 1 при дрейфе)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT_RELS = [
  "docs/hybrid-0.2-repeat-2026-12-20.json",
  "docs/hybrid-0.2-repeat-2026-12-20-r2.json",
  "docs/hybrid-0.2-repeat-2026-12-20-r3.json",
];
const SHOWCASE_PATH = path.join(root, "reports", "hybrid-pareto-0.2.json");

// Тариф облачной руки на дату прогонов 2026-12-20 (deepseek/deepseek-flash,
// DeepSeek V4.1 Flash 1214, reported-цены провайдера в момент прогонов).
// Зафиксирован здесь с датой, чтобы saving% был воспроизводим после смены цен;
// сами списания в артефактах повторов — costSource=reported, не пересчёт по этому тарифу.
const CLOUD_TARIFF = {
  model: "deepseek/deepseek-flash",
  asOf: "2026-12-20",
  inputUsdPerMillionTokens: 0.15,
  outputUsdPerMillionTokens: 0.6,
  cacheReadUsdPerMillionTokens: 0.003,
  source: "reported provider pricing at run date (deepseek/deepseek-flash)",
};

const RETENTION_TARGET = 0.95;
const SAVING_THRESHOLD = 0.3;
const LOCAL_FIRST_PASS_THRESHOLD = 0.6;

function fail(message) {
  throw new Error(`HYB-5.1 showcase: ${message}`);
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? null;
}

function validateSnapshot(snapshot, label) {
  if (!snapshot || typeof snapshot !== "object") fail(`${label}: снапшот не объект`);
  if (!snapshot.generatedAt) fail(`${label}: снапшот без generatedAt — цифры без даты не публикуем`);
  if (!Array.isArray(snapshot.arms) || snapshot.arms.length === 0) fail(`${label}: снапшот без arms[]`);
  if (!Array.isArray(snapshot.byClass)) fail(`${label}: снапшот без byClass[]`);
  if (!snapshot.retentionVsAlwaysCloud || typeof snapshot.retentionVsAlwaysCloud !== "object") {
    fail(`${label}: снапшот без retentionVsAlwaysCloud`);
  }
  if (!snapshot.fullCostSavingVsAlwaysCloud || typeof snapshot.fullCostSavingVsAlwaysCloud !== "object") {
    fail(`${label}: снапшот без fullCostSavingVsAlwaysCloud`);
  }
  if (!Array.isArray(snapshot.outcomes) || snapshot.outcomes.length === 0) {
    fail(`${label}: снапшот без outcomes[] — pooled-витрина строится по исходам`);
  }
}

function evaluateKillGate({ saving, retention, byClass }) {
  const savingOf = (arm) => (typeof saving[arm] === "number" ? saving[arm] : null);
  const retentionOf = (arm) => (typeof retention[arm] === "number" ? retention[arm] : null);
  const criterion1Passed = ["router", "alwaysLocal"].some(
    (arm) => savingOf(arm) !== null && savingOf(arm) >= SAVING_THRESHOLD && (retentionOf(arm) ?? 0) >= RETENTION_TARGET,
  );
  const criterion2Passed = byClass.some(
    (row) =>
      row.arm === "always-local" &&
      typeof row.firstPassRate === "number" &&
      row.firstPassRate >= LOCAL_FIRST_PASS_THRESHOLD &&
      savingOf("alwaysLocal") !== null &&
      savingOf("alwaysLocal") > 0,
  );
  return { criterion1Passed, criterion2Passed, passed: criterion1Passed || criterion2Passed };
}

function armView(arm) {
  return {
    arm: arm.arm,
    tasks: arm.tasks,
    accepted: arm.accepted,
    passRate: arm.passRate,
    firstPassTasks: arm.firstPassTasks,
    firstPassRate: arm.firstPassRate,
    avgFullCostUsd: arm.avgFullCostUsd,
    costKnownAccepted: arm.costKnownAccepted,
    costUnknownAccepted: arm.costUnknownAccepted,
    p50TimeToAcceptedMs: arm.p50TimeToAcceptedMs,
    p95TimeToAcceptedMs: arm.p95TimeToAcceptedMs,
    attempts: arm.attempts,
  };
}

/** Одно-снапшотная витрина (совместимость формата); основной путь — pooled ниже. */
export function buildParetoShowcase(snapshot) {
  validateSnapshot(snapshot, "snapshot");
  const gate = evaluateKillGate({
    saving: snapshot.fullCostSavingVsAlwaysCloud,
    retention: snapshot.retentionVsAlwaysCloud,
    byClass: snapshot.byClass,
  });
  return {
    format: "agent-steward.report.hybrid-pareto-showcase",
    schemaVersion: "1",
    generatedAt: snapshot.generatedAt,
    source: "docs/hybrid-0.2-snapshot.json",
    corpus: snapshot.corpus,
    arms: snapshot.arms.map(armView),
    byClass: snapshot.byClass,
    retentionVsAlwaysCloud: snapshot.retentionVsAlwaysCloud,
    fullCostSavingVsAlwaysCloud: snapshot.fullCostSavingVsAlwaysCloud,
    killGate: {
      rule: "gate NOT passed when no ≥30% full-cost saving at ≥95% retention AND no class with local first-pass ≥60% plus a full-cost win (HYB-0.2 recorded rule)",
      retentionTarget: RETENTION_TARGET,
      savingThreshold: SAVING_THRESHOLD,
      localFirstPassThreshold: LOCAL_FIRST_PASS_THRESHOLD,
      ...gate,
      decision: gate.passed
        ? "Kill-gate PASSED on this snapshot evidence."
        : "Kill-gate NOT passed → hybrid narrows/pauses. On this evidence no class is proven for local-first routing, so default routing is unchanged (L1 static + L2 learning). HYB-4.1 (flywheel canary) and HYB-4.2 (LoRA promotion) remain forbidden until a re-run passes this gate.",
    },
    methodology: snapshot.methodology,
  };
}

function pooledArm(armId, pooledOutcomes, snapshots) {
  const outcomes = pooledOutcomes.filter((o) => o.arm === armId);
  const accepted = outcomes.filter((o) => o.accepted);
  const knownCost = accepted.filter((o) => typeof o.fullCostUsd === "number");
  const times = accepted.map((o) => o.timeToAcceptedMs).filter((v) => typeof v === "number");
  const attempts = snapshots.reduce((sum, s) => {
    const arm = s.arms.find((a) => a.arm === armId);
    return sum + (typeof arm?.attempts === "number" ? arm.attempts : 0);
  }, 0);
  return {
    arm: armId,
    tasks: outcomes.length,
    accepted: accepted.length,
    passRate: outcomes.length > 0 ? round(accepted.length / outcomes.length, 3) : null,
    firstPassTasks: outcomes.filter((o) => o.firstPass).length,
    firstPassRate: outcomes.length > 0 ? round(outcomes.filter((o) => o.firstPass).length / outcomes.length, 3) : null,
    avgFullCostUsd:
      knownCost.length > 0
        ? round(knownCost.reduce((sum, o) => sum + o.fullCostUsd, 0) / knownCost.length, 6)
        : null,
    costKnownAccepted: knownCost.length,
    costUnknownAccepted: accepted.length - knownCost.length,
    p50TimeToAcceptedMs: percentile(times, 0.5),
    p95TimeToAcceptedMs: percentile(times, 0.95),
    attempts,
  };
}

function pooledRetention(snapshots, armId) {
  let cloudAcceptedTotal = 0;
  let keptTotal = 0;
  let cloudTasksTotal = 0;
  for (const snapshot of snapshots) {
    const cloudAccepted = new Set(
      snapshot.outcomes.filter((o) => o.arm === "always-cloud" && o.accepted).map((o) => o.taskId),
    );
    const armAccepted = new Set(snapshot.outcomes.filter((o) => o.arm === armId && o.accepted).map((o) => o.taskId));
    cloudAcceptedTotal += cloudAccepted.size;
    cloudTasksTotal += snapshot.outcomes.filter((o) => o.arm === "always-cloud").length;
    keptTotal += [...cloudAccepted].filter((id) => armAccepted.has(id)).length;
  }
  return {
    rate: cloudAcceptedTotal > 0 ? round(keptTotal / cloudAcceptedTotal, 3) : null,
    kept: keptTotal,
    cloudAcceptedTotal,
    cloudTasksTotal,
  };
}

/** Pooled-витрина по датированным повторам: честный знаменатель вместо cherry-pick. */
export function buildParetoShowcaseFromRepeats(snapshots, sources = SNAPSHOT_RELS) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) fail("нет снапшотов повторов");
  snapshots.forEach((s, i) => validateSnapshot(s, sources[i] ?? `repeat[${i}]`));
  const latest = snapshots.reduce((a, b) => (String(b.generatedAt) > String(a.generatedAt) ? b : a));
  const pooledOutcomes = snapshots.flatMap((s) => s.outcomes);
  const armIds = ["always-local", "always-cloud", "router"];
  const arms = armIds.map((id) => pooledArm(id, pooledOutcomes, snapshots));

  const routerRetention = pooledRetention(snapshots, "router");
  const localRetention = pooledRetention(snapshots, "always-local");
  const retentionVsAlwaysCloud = {
    router: routerRetention.rate,
    alwaysLocal: localRetention.rate,
    cloudAccepted: routerRetention.cloudAcceptedTotal,
    cloudTasks: routerRetention.cloudTasksTotal,
    pairedTasks: routerRetention.cloudTasksTotal,
  };

  const cloudAvg = arms.find((a) => a.arm === "always-cloud")?.avgFullCostUsd ?? null;
  const savingOfArm = (armId) => {
    const other = arms.find((a) => a.arm === armId)?.avgFullCostUsd ?? null;
    if (cloudAvg === null || other === null || cloudAvg <= 0) return null;
    return round(1 - other / cloudAvg, 3);
  };
  const fullCostSavingVsAlwaysCloud = {
    router: savingOfArm("router"),
    alwaysLocal: savingOfArm("always-local"),
  };

  const byClassMap = new Map();
  for (const outcome of pooledOutcomes) {
    const key = `${outcome.taskClass} ${outcome.arm}`;
    const row = byClassMap.get(key) ?? { taskClass: outcome.taskClass, arm: outcome.arm, tasks: 0, accepted: 0, firstPass: 0 };
    row.tasks += 1;
    if (outcome.accepted) row.accepted += 1;
    if (outcome.firstPass) row.firstPass += 1;
    byClassMap.set(key, row);
  }
  const byClass = [...byClassMap.values()]
    .map((row) => ({
      taskClass: row.taskClass,
      arm: row.arm,
      tasks: row.tasks,
      accepted: row.accepted,
      passRate: row.tasks > 0 ? round(row.accepted / row.tasks, 3) : null,
      firstPassRate: row.tasks > 0 ? round(row.firstPass / row.tasks, 3) : null,
    }))
    .sort((a, b) => a.taskClass.localeCompare(b.taskClass) || a.arm.localeCompare(b.arm));

  const gate = evaluateKillGate({ saving: fullCostSavingVsAlwaysCloud, retention: retentionVsAlwaysCloud, byClass });

  const repeats = snapshots.map((snapshot, i) => {
    const perRepeatGate = evaluateKillGate({
      saving: snapshot.fullCostSavingVsAlwaysCloud,
      retention: snapshot.retentionVsAlwaysCloud,
      byClass: snapshot.byClass,
    });
    return {
      source: sources[i] ?? null,
      generatedAt: snapshot.generatedAt,
      arms: snapshot.arms.map(armView),
      retentionVsAlwaysCloud: snapshot.retentionVsAlwaysCloud,
      fullCostSavingVsAlwaysCloud: snapshot.fullCostSavingVsAlwaysCloud,
      killGatePassed: perRepeatGate.passed,
    };
  });

  const savingRange = repeats
    .map((r) => r.fullCostSavingVsAlwaysCloud.router)
    .filter((v) => typeof v === "number")
    .sort((a, b) => a - b);

  return {
    format: "agent-steward.report.hybrid-pareto-showcase",
    schemaVersion: "2",
    generatedAt: latest.generatedAt,
    source: sources.join(", "),
    corpus: {
      ...latest.corpus,
      repeatRuns: snapshots.length,
      taskRunsPerArm: arms[0]?.tasks ?? null,
    },
    cloudTariff: CLOUD_TARIFF,
    arms,
    byClass,
    retentionVsAlwaysCloud,
    fullCostSavingVsAlwaysCloud,
    repeats,
    killGate: {
      rule: "gate NOT passed when no ≥30% full-cost saving at ≥95% retention AND no class with local first-pass ≥60% plus a full-cost win (HYB-0.2 recorded rule, computed on pooled repeats)",
      retentionTarget: RETENTION_TARGET,
      savingThreshold: SAVING_THRESHOLD,
      localFirstPassThreshold: LOCAL_FIRST_PASS_THRESHOLD,
      ...gate,
      decision: gate.passed
        ? `Kill-gate PASSED on pooled evidence of ${snapshots.length} paid repeats (2026-12-20): pooled router retention ${routerRetention.kept}/${routerRetention.cloudAcceptedTotal} at pooled saving ${fullCostSavingVsAlwaysCloud.router === null ? "null" : `${Math.round(fullCostSavingVsAlwaysCloud.router * 1000) / 10}%`} (per-repeat range ${savingRange.length ? `${Math.round(savingRange[0] * 1000) / 10}–${Math.round(savingRange[savingRange.length - 1] * 1000) / 10}%` : "—"}). Router v2 enforce stays off until a shadow-win (HYB-1.2) on fresh data; default routing unchanged.`
        : "Kill-gate NOT passed on pooled evidence → hybrid narrows/pauses; default routing unchanged; HYB-4 stays queued until a re-run passes this gate (see ROADMAP §1/§3.6).",
    },
    methodology: [
      ...(Array.isArray(latest.methodology) ? latest.methodology : []),
      `Pooled HYB-5.1 showcase (2026-12-20): outcomes of ${snapshots.length} dated paid repeats aggregated task-run-wise — every arm denominator is ${arms[0]?.tasks ?? "—"} task-runs (8-task corpus × ${snapshots.length} repeats), not ${latest.corpus?.tasks ?? "—"} independent tasks. Per-repeat rows are in repeats[]; saving range across repeats: ${savingRange.length ? savingRange.map((v) => `${Math.round(v * 1000) / 10}%`).join(" / ") : "—"}.`,
      `Cloud arm deepseek/deepseek-flash (DeepSeek V4.1 Flash 1214) at reported pricing asOf 2026-12-20: input $${CLOUD_TARIFF.inputUsdPerMillionTokens}/M, output $${CLOUD_TARIFF.outputUsdPerMillionTokens}/M, cache read $${CLOUD_TARIFF.cacheReadUsdPerMillionTokens}/M; artifact costs are costSource=reported. Local arm ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M; timeout 600 s; cloud transport background-service, local standalone (2026-12-20 runs).`,
      "Gate-pass is not semantic correctness: corpus gates are existing regression suites; for read-only/summary tasks they do not read BENCH-NOTE.md, and a patch/build gate passes on a clean tree without proving a defect was found or fixed. A separate semantic check (kept worktrees + rubric) is still required — see ROADMAP.",
      "All local failures in the three paid repeats are infra 600 s timeouts (0 quality gate failures); router p95 time-to-accepted is dominated by double-pay wall time after a timed-out local leg. Retention/saving are gate-pass and reported-cost measures under this exact corpus/models/tariff, same day and machine — not a cross-day or cross-model guarantee.",
    ],
  };
}

function main() {
  const check = process.argv.includes("--check");
  const snapshots = SNAPSHOT_RELS.map((rel) => JSON.parse(fs.readFileSync(path.join(root, rel), "utf8")));
  const showcase = buildParetoShowcaseFromRepeats(snapshots, SNAPSHOT_RELS);
  const rendered = `${JSON.stringify(showcase, null, 2)}\n`;
  if (check) {
    if (!fs.existsSync(SHOWCASE_PATH)) fail(`нет артефакта reports/hybrid-pareto-0.2.json — пересоберите: node scripts/hybrid-pareto-showcase.mjs`);
    const committed = fs.readFileSync(SHOWCASE_PATH, "utf8");
    if (committed !== rendered) fail("reports/hybrid-pareto-0.2.json не равен выводу из датированных повторов 2026-12-20 — пересоберите витрину");
    console.log(
      `HYB-5.1 showcase --check OK (generatedAt ${showcase.generatedAt}, repeats ${showcase.repeats.length}, killGate.passed=${showcase.killGate.passed})`,
    );
    return;
  }
  fs.writeFileSync(SHOWCASE_PATH, rendered);
  console.log(
    `HYB-5.1 showcase written: reports/hybrid-pareto-0.2.json (generatedAt ${showcase.generatedAt}, repeats ${showcase.repeats.length}, arms ${showcase.arms.length}, killGate.passed=${showcase.killGate.passed})`,
  );
}

main();
