#!/usr/bin/env node
// Ручной инструмент (CR-7): не подключён в package.json scripts/CI, запуск только вручную.
/**
 * HYB-5.1: публичная Pareto-витрина из датированного снапшота HYB-0.2.
 *
 * Источник правды — `docs/hybrid-0.2-snapshot.json` (артефакт HYB-0.2,
 * generatedAt обязателен, цифры без даты не публикуем). Скрипт выводит
 * `reports/hybrid-pareto-0.2.json` — артефакт evidence-страницы
 * (scripts/build-site.mjs, ST-122.2): те же generatedAt, руки/классы,
 * retention, полная экономия (null честно, неизвестная стоимость никогда
 * не $0) и kill-gate, ВЫЧИСЛЕННЫЙ из чисел снапшота по recorded-правилу
 * HYB-0.2, а не зашитый вердикт.
 *
 * Режимы:
 *   node scripts/hybrid-pareto-showcase.mjs           — пересобрать reports/hybrid-pareto-0.2.json
 *   node scripts/hybrid-pareto-showcase.mjs --check   — проверить, что закоммиченный артефакт равен выводу из снапшота (exit 1 при дрейфе)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SNAPSHOT_PATH = path.join(root, "docs", "hybrid-0.2-snapshot.json");
const SHOWCASE_PATH = path.join(root, "reports", "hybrid-pareto-0.2.json");

const RETENTION_TARGET = 0.95;
const SAVING_THRESHOLD = 0.3;
const LOCAL_FIRST_PASS_THRESHOLD = 0.6;

function fail(message) {
  throw new Error(`HYB-5.1 showcase: ${message}`);
}

export function buildParetoShowcase(snapshot) {
  if (!snapshot || typeof snapshot !== "object") fail("снапшот не объект");
  if (!snapshot.generatedAt) fail("снапшот без generatedAt — цифры без даты не публикуем");
  if (!Array.isArray(snapshot.arms) || snapshot.arms.length === 0) fail("снапшот без arms[]");
  if (!Array.isArray(snapshot.byClass)) fail("снапшот без byClass[]");
  if (!snapshot.retentionVsAlwaysCloud || typeof snapshot.retentionVsAlwaysCloud !== "object") {
    fail("снапшот без retentionVsAlwaysCloud");
  }
  if (!snapshot.fullCostSavingVsAlwaysCloud || typeof snapshot.fullCostSavingVsAlwaysCloud !== "object") {
    fail("снапшот без fullCostSavingVsAlwaysCloud");
  }

  const saving = snapshot.fullCostSavingVsAlwaysCloud;
  const retention = snapshot.retentionVsAlwaysCloud;
  const savingOf = (arm) => (typeof saving[arm] === "number" ? saving[arm] : null);
  const retentionOf = (arm) => (typeof retention[arm] === "number" ? retention[arm] : null);

  // Критерий 1: ≥30% полной экономии при retention ≥95% (какая-либо рука vs always-cloud).
  const criterion1Passed = ["router", "alwaysLocal"].some(
    (arm) => savingOf(arm) !== null && savingOf(arm) >= SAVING_THRESHOLD && (retentionOf(arm) ?? 0) >= RETENTION_TARGET,
  );
  // Критерий 2: класс с local first-pass ≥60% плюс выигрыш по полной стоимости.
  const criterion2Passed = snapshot.byClass.some(
    (row) =>
      row.arm === "always-local" &&
      typeof row.firstPassRate === "number" &&
      row.firstPassRate >= LOCAL_FIRST_PASS_THRESHOLD &&
      savingOf("alwaysLocal") !== null &&
      savingOf("alwaysLocal") > 0,
  );
  const passed = criterion1Passed || criterion2Passed;

  return {
    format: "agent-steward.report.hybrid-pareto-showcase",
    schemaVersion: "1",
    generatedAt: snapshot.generatedAt,
    source: "docs/hybrid-0.2-snapshot.json",
    corpus: snapshot.corpus,
    arms: snapshot.arms.map((arm) => ({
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
    })),
    byClass: snapshot.byClass,
    retentionVsAlwaysCloud: snapshot.retentionVsAlwaysCloud,
    fullCostSavingVsAlwaysCloud: snapshot.fullCostSavingVsAlwaysCloud,
    killGate: {
      rule: "gate NOT passed when no ≥30% full-cost saving at ≥95% retention AND no class with local first-pass ≥60% plus a full-cost win (HYB-0.2 recorded rule)",
      retentionTarget: RETENTION_TARGET,
      savingThreshold: SAVING_THRESHOLD,
      localFirstPassThreshold: LOCAL_FIRST_PASS_THRESHOLD,
      criterion1Passed,
      criterion2Passed,
      passed,
      decision: passed
        ? "Kill-gate PASSED on this snapshot evidence."
        : "Kill-gate NOT passed → hybrid narrows/pauses. On this evidence no class is proven for local-first routing, so default routing is unchanged (L1 static + L2 learning). HYB-4.1 (flywheel canary) and HYB-4.2 (LoRA promotion) remain forbidden until a re-run passes this gate.",
    },
    methodology: snapshot.methodology,
  };
}

function main() {
  const check = process.argv.includes("--check");
  const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, "utf8"));
  const showcase = buildParetoShowcase(snapshot);
  const rendered = `${JSON.stringify(showcase, null, 2)}\n`;
  if (check) {
    if (!fs.existsSync(SHOWCASE_PATH)) fail(`нет артефакта reports/hybrid-pareto-0.2.json — пересоберите: node scripts/hybrid-pareto-showcase.mjs`);
    const committed = fs.readFileSync(SHOWCASE_PATH, "utf8");
    if (committed !== rendered) fail("reports/hybrid-pareto-0.2.json не равен выводу из docs/hybrid-0.2-snapshot.json — пересоберите витрину");
    console.log(`HYB-5.1 showcase --check OK (generatedAt ${showcase.generatedAt}, killGate.passed=${showcase.killGate.passed})`);
    return;
  }
  fs.writeFileSync(SHOWCASE_PATH, rendered);
  console.log(
    `HYB-5.1 showcase written: reports/hybrid-pareto-0.2.json (generatedAt ${showcase.generatedAt}, arms ${showcase.arms.length}, killGate.passed=${showcase.killGate.passed})`,
  );
}

main();
