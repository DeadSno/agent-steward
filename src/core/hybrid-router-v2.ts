/**
 * HYB-1.2: shadow-предиктор Router v2 (чистая функция, без модели).
 *
 * По признакам снимка HYB-1.1 предсказываются P(local first-pass) и ожидаемая
 * полная стоимость локальной попытки; качество меряется в shadow против
 * базлайна L2 (task_type success/first-pass rates из capability-math) на
 * собственных shadow-данных (leave-one-out по задачам). Предиктор ничего не
 * меняет в маршрутизации: enforce запрещён до выигрыша над базой (HYB-1.3
 * дополнительно требует политику HYB-3.1 и пройденного kill-гейта HYB-0.2).
 *
 * Честность чисел: ожидаемая стоимость равна null, если неизвестна любая из
 * составляющих (локальная или облачная средняя при известных ценах); P равна
 * null, пока по классу не накоплено достаточно выборок. Никаких $0 по умолчанию.
 */

import type { HybridFeatureSnapshot } from "./hybrid-features.js";
import { buildHybridBenchReport, type HybridAttemptRecord } from "./hybrid-bench.js";
import { evaluateHybridPolicy, type HybridPolicy } from "./hybrid-policy.js";
import { isDisputedCapabilityClass, type CapabilityRouteThresholds } from "./router/capability-math.js";

export const HYBRID_ROUTER_V2_SCHEMA_VERSION = "1";
export const HYBRID_ROUTER_V2_FORMAT = "agent-steward.report.hybrid-router-v2-shadow";
export const HYBRID_ROUTER_V2_VERSION = "1.0";

/** Минимум выборок класса, с которым предиктор вообще применяется. */
export const HYBRID_ROUTER_V2_MIN_CLASS_SAMPLES = 3;

/** Сдвиги P по признакам снимка (документированные константы shadow-этапа). */
export const HYBRID_ROUTER_V2_ADJUSTMENTS = Object.freeze({
  gatePresent: 0.05,
  gateAbsent: -0.05,
  notResident: -0.15,
  slowProbe: -0.1,
  fastProbe: 0.05,
  slowProbeMaxTokPerSec: 5,
  fastProbeMinTokPerSec: 20,
});

const P_MIN = 0.01;
const P_MAX = 0.99;

/** Одна выборка локальной попытки с прикреплённым снимком признаков. */
export interface HybridRouterV2Sample {
  taskId: string;
  taskClass: string;
  recordedAt: string;
  firstPass: boolean;
  localCostUsd: number | null;
  features: HybridFeatureSnapshot | null;
}

/** Статистика класса по выборкам (сглаженная ставка first-pass). */
export interface HybridRouterV2ClassStats {
  taskClass: string;
  samples: number;
  firstPassCount: number;
  /** Сглаженная (k+1)/(n+2) — стартовая ставка без домысленных нулей. */
  firstPassRate: number;
  localMeanCostUsd: number | null;
  costKnown: number;
  costUnknown: number;
}

export interface HybridRouterV2Prediction {
  applies: boolean;
  pLocalFirstPass: number | null;
  baselineRate: number | null;
  adjustments: string[];
  expectedFullCostUsd: number | null;
}

export interface HybridRouterV2ClassRow {
  taskClass: string;
  samples: number;
  baselineBrier: number | null;
  predictorBrier: number | null;
  win: boolean;
  applicable: boolean;
}

export interface HybridRouterV2WeekRow {
  isoWeek: string;
  samples: number;
  baselineBrier: number | null;
  predictorBrier: number | null;
}

export type HybridRouterV2Verdict = "win" | "no-win" | "insufficient-data";

export interface HybridRouterV2ShadowReport {
  format: string;
  version: string;
  schemaVersion: string;
  generatedAt: string;
  samples: number;
  applicableSamples: number;
  cloudMeanCostUsd: number | null;
  verdict: HybridRouterV2Verdict;
  applicableClasses: string[];
  classes: HybridRouterV2ClassRow[];
  weekly: HybridRouterV2WeekRow[];
  methodology: string[];
}

function clampP(value: number): number {
  return Math.min(P_MAX, Math.max(P_MIN, value));
}

function smoothedRate(firstPassCount: number, samples: number): number {
  return (firstPassCount + 1) / (samples + 2);
}

/**
 * Выборки локальных попыток из bench-записей: каждая попытка руки always-local
 * (fallback — первая попытка производной руки router для задач без локальной
 * руки). Ключ выборки — задача + recordedAt: повторы одного корпуса в разных
 * прогонах (HYB-1.5, платные повторы 2026-12-20) считаются отдельными
 * выборками, а производные router-записи выборку не двоят. До HYB-1.5 ключом
 * был один taskId — повторы схлопывались в одну выборку на задачу.
 */
export function collectHybridRouterV2Samples(records: readonly HybridAttemptRecord[]): HybridRouterV2Sample[] {
  const bySample = new Map<string, HybridAttemptRecord>();
  const tasksWithLocalArm = new Set<string>();
  const sorted = [...records].sort(
    (a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.attemptIndex - b.attemptIndex,
  );
  for (const record of sorted) {
    if (record.arm !== "always-local") {
      continue;
    }
    const key = `${record.taskId}|${record.recordedAt}`;
    if (!bySample.has(key)) {
      bySample.set(key, record);
    }
    tasksWithLocalArm.add(record.taskId);
  }
  for (const record of sorted) {
    if (record.arm !== "router" || record.attemptIndex !== 1 || tasksWithLocalArm.has(record.taskId)) {
      continue;
    }
    const key = `${record.taskId}|${record.recordedAt}`;
    if (!bySample.has(key)) {
      bySample.set(key, record);
    }
  }
  return [...bySample.values()].map((record) => ({
    taskId: record.taskId,
    taskClass: record.features?.taskType ?? record.taskClass,
    recordedAt: record.recordedAt,
    firstPass: record.firstPass,
    localCostUsd: record.costSource === "unknown" || record.costUsd === null ? null : record.costUsd,
    features: record.features ?? null,
  }));
}

/** Средняя известная цена облачных попыток; null, если известных нет. */
export function meanKnownCloudCostUsd(records: readonly HybridAttemptRecord[]): number | null {
  const known = records
    .filter((r) => r.arm === "always-cloud" && r.costSource !== "unknown" && r.costUsd !== null)
    .map((r) => r.costUsd!);
  if (known.length === 0) {
    return null;
  }
  return known.reduce((sum, v) => sum + v, 0) / known.length;
}

/** Статистика по классам из выборок. */
export function buildHybridRouterV2ClassStats(
  samples: readonly HybridRouterV2Sample[],
): Map<string, HybridRouterV2ClassStats> {
  const grouped = new Map<string, HybridRouterV2Sample[]>();
  for (const sample of samples) {
    const list = grouped.get(sample.taskClass) ?? [];
    list.push(sample);
    grouped.set(sample.taskClass, list);
  }
  const stats = new Map<string, HybridRouterV2ClassStats>();
  for (const [taskClass, list] of grouped) {
    const known = list.filter((s) => s.localCostUsd !== null).map((s) => s.localCostUsd!);
    const firstPassCount = list.filter((s) => s.firstPass).length;
    stats.set(taskClass, {
      taskClass,
      samples: list.length,
      firstPassCount,
      firstPassRate: smoothedRate(firstPassCount, list.length),
      localMeanCostUsd: known.length > 0 ? known.reduce((sum, v) => sum + v, 0) / known.length : null,
      costKnown: known.length,
      costUnknown: list.length - known.length,
    });
  }
  return stats;
}

/** Сдвиги P по снимку признака: возвращает сумму и человекочитаемые метки. */
export function hybridRouterV2Adjustments(snapshot: HybridFeatureSnapshot | null): {
  delta: number;
  labels: string[];
} {
  if (!snapshot) {
    return { delta: 0, labels: [] };
  }
  let delta = 0;
  const labels: string[] = [];
  if (snapshot.gatePresent === true) {
    delta += HYBRID_ROUTER_V2_ADJUSTMENTS.gatePresent;
    labels.push("gate+");
  } else if (snapshot.gatePresent === false) {
    delta += HYBRID_ROUTER_V2_ADJUSTMENTS.gateAbsent;
    labels.push("gate-");
  }
  if (snapshot.modelResident === false) {
    delta += HYBRID_ROUTER_V2_ADJUSTMENTS.notResident;
    labels.push("not-resident");
  }
  if (snapshot.probeTokPerSec !== null) {
    if (snapshot.probeTokPerSec < HYBRID_ROUTER_V2_ADJUSTMENTS.slowProbeMaxTokPerSec) {
      delta += HYBRID_ROUTER_V2_ADJUSTMENTS.slowProbe;
      labels.push("slow-probe");
    } else if (snapshot.probeTokPerSec >= HYBRID_ROUTER_V2_ADJUSTMENTS.fastProbeMinTokPerSec) {
      delta += HYBRID_ROUTER_V2_ADJUSTMENTS.fastProbe;
      labels.push("fast-probe");
    }
  }
  return { delta, labels };
}

/**
 * Предсказание для снимка: применяется только при достаточном числе выборок
 * класса. Ожидаемая полная стоимость = E[local] + (1-p) * E[cloud]; null при
 * неизвестной любой составляющей (повторная локальная попытка не моделируется).
 */
export function predictHybridRouterV2(
  input: { snapshot: HybridFeatureSnapshot | null; taskClass: string },
  stats: ReadonlyMap<string, HybridRouterV2ClassStats>,
  cloudMeanCostUsd?: number | null,
): HybridRouterV2Prediction {
  const classStats = stats.get(input.taskClass) ?? null;
  const baselineRate = classStats ? classStats.firstPassRate : null;
  if (!classStats || classStats.samples < HYBRID_ROUTER_V2_MIN_CLASS_SAMPLES) {
    return { applies: false, pLocalFirstPass: null, baselineRate, adjustments: [], expectedFullCostUsd: null };
  }
  const { delta, labels } = hybridRouterV2Adjustments(input.snapshot);
  const p = clampP(classStats.firstPassRate + delta);
  const expectedFullCostUsd =
    classStats.localMeanCostUsd !== null && cloudMeanCostUsd !== undefined && cloudMeanCostUsd !== null
      ? classStats.localMeanCostUsd + (1 - p) * cloudMeanCostUsd
      : null;
  return { applies: true, pLocalFirstPass: p, baselineRate, adjustments: labels, expectedFullCostUsd };
}

function isoWeekKey(recordedAt: string): string {
  const date = new Date(recordedAt);
  if (Number.isNaN(date.getTime())) {
    return "unknown";
  }
  // ISO-неделя в UTC (тот же приём, что в weekly-compounding).
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const ftDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - ftDayNum + 3);
  const week = 1 + Math.round((d.getTime() - firstThursday.getTime()) / (7 * 24 * 3600 * 1000));
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function brierMean(pairs: { p: number; y: number }[]): number | null {
  if (pairs.length === 0) {
    return null;
  }
  return pairs.reduce((sum, { p, y }) => sum + (p - y) * (p - y), 0) / pairs.length;
}

/**
 * Shadow-оценка: leave-one-out базлайн L2 (сглаженная ставка класса без самой
 * выборки) против предиктора (та же LOO-ставка + сдвиги по признакам выборки).
 * Вердикт win — только если предиктор бьёт базлайн на применимых выборках.
 */
export function evaluateHybridRouterV2Shadow(
  records: readonly HybridAttemptRecord[],
  generatedAt: Date | string = new Date(),
): HybridRouterV2ShadowReport {
  const samples = collectHybridRouterV2Samples(records);
  const stats = buildHybridRouterV2ClassStats(samples);
  const cloudMeanCostUsd = meanKnownCloudCostUsd(records);

  interface Scored {
    sample: HybridRouterV2Sample;
    baselineP: number | null;
    predictorP: number | null;
  }
  const scored: Scored[] = samples.map((sample) => {
    const classSamples = samples.filter((s) => s.taskClass === sample.taskClass);
    const n = classSamples.length;
    const k = classSamples.filter((s) => s.firstPass).length;
    const y = sample.firstPass ? 1 : 0;
    const baselineP = n >= 2 ? smoothedRate(k - y, n - 1) : null;
    const predictorP =
      baselineP !== null && n >= HYBRID_ROUTER_V2_MIN_CLASS_SAMPLES
        ? clampP(baselineP + hybridRouterV2Adjustments(sample.features).delta)
        : null;
    return { sample, baselineP, predictorP };
  });

  const applicable = scored.filter((s) => s.predictorP !== null);
  const baselinePairs = applicable.map((s) => ({ p: s.baselineP!, y: s.sample.firstPass ? 1 : 0 }));
  const predictorPairs = applicable.map((s) => ({
    p: s.predictorP!,
    y: s.sample.firstPass ? 1 : 0,
  }));
  const overallBaseline = brierMean(baselinePairs);
  const overallPredictor = brierMean(predictorPairs);
  const verdict: HybridRouterV2Verdict =
    applicable.length === 0
      ? "insufficient-data"
      : overallPredictor !== null && overallBaseline !== null && overallPredictor < overallBaseline
        ? "win"
        : "no-win";

  const classes: HybridRouterV2ClassRow[] = [...stats.values()]
    .sort((a, b) => a.taskClass.localeCompare(b.taskClass))
    .map((classStats) => {
      const rows = scored.filter((s) => s.sample.taskClass === classStats.taskClass);
      const base = brierMean(
        rows.filter((s) => s.baselineP !== null).map((s) => ({ p: s.baselineP!, y: s.sample.firstPass ? 1 : 0 })),
      );
      const pred = brierMean(
        rows.filter((s) => s.predictorP !== null).map((s) => ({ p: s.predictorP!, y: s.sample.firstPass ? 1 : 0 })),
      );
      return {
        taskClass: classStats.taskClass,
        samples: classStats.samples,
        baselineBrier: base,
        predictorBrier: pred,
        win: pred !== null && base !== null && pred < base,
        applicable: classStats.samples >= HYBRID_ROUTER_V2_MIN_CLASS_SAMPLES,
      };
    });

  const weekMap = new Map<string, Scored[]>();
  for (const row of scored) {
    const key = isoWeekKey(row.sample.recordedAt);
    const list = weekMap.get(key) ?? [];
    list.push(row);
    weekMap.set(key, list);
  }
  const weekly: HybridRouterV2WeekRow[] = [...weekMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([isoWeek, rows]) => ({
      isoWeek,
      samples: rows.length,
      baselineBrier: brierMean(
        rows.filter((s) => s.baselineP !== null).map((s) => ({ p: s.baselineP!, y: s.sample.firstPass ? 1 : 0 })),
      ),
      predictorBrier: brierMean(
        rows.filter((s) => s.predictorP !== null).map((s) => ({ p: s.predictorP!, y: s.sample.firstPass ? 1 : 0 })),
      ),
    }));

  return {
    format: HYBRID_ROUTER_V2_FORMAT,
    version: HYBRID_ROUTER_V2_VERSION,
    schemaVersion: HYBRID_ROUTER_V2_SCHEMA_VERSION,
    generatedAt: generatedAt instanceof Date ? generatedAt.toISOString() : generatedAt,
    samples: samples.length,
    applicableSamples: applicable.length,
    cloudMeanCostUsd,
    verdict,
    applicableClasses: classes.filter((c) => c.applicable).map((c) => c.taskClass),
    classes,
    weekly,
    methodology: [
      "Выборки — каждая локальная попытка (рука always-local; fallback — первая попытка производной руки router для задач без локальной руки); ключ выборки — задача + recordedAt, поэтому повторы корпуса в разных прогонах считаются отдельными выборками, а производные записи выборку не двоят.",
      "Базлайн L2 — сглаженная first-pass ставка класса (k+1)/(n+2) в leave-one-out; предиктор добавляет документированные сдвиги по признакам снимка HYB-1.1 и применяется только при ≥3 выборках класса.",
      `Brier сравнивается на применимых выборках (${applicable.length}); знаменатели указаны в каждой строке. Ожидаемая стоимость предиктора не входит в вердикт этого этапа.`,
      "Enforce запрещён до выигрыша над базой в shadow и политики HYB-3.1 (HYB-1.3); kill-гейт HYB-0.2 пройден 20.12.2026 на платных повторах, но enforce требует выигрыша на различных задачах (HYB-1.6) — применимость сужается до классов с доказанным выигрышем.",
    ],
  };
}

function fmtBrier(value: number | null): string {
  return value === null ? "—" : value.toFixed(4);
}

/** Человекочитаемый shadow-отчёт (Markdown): вердикт, классы, недели, методика. */
export function formatHybridRouterV2Markdown(report: HybridRouterV2ShadowReport): string {
  const verdictText =
    report.verdict === "win"
      ? "ВЫИГРЫШ над базой L2 на применимых shadow-выборках"
      : report.verdict === "no-win"
        ? "НЕ ВЫИГРЫВАЕТ у базы L2 даже на применимых выборках"
        : "НЕДОСТАТОЧНО ДАННЫХ (ни один класс не набрал минимум выборок)";
  const lines: string[] = [
    `# Router v2 shadow (HYB-1.2) — ${report.generatedAt.slice(0, 10)}`,
    "",
    `Вердикт: **${verdictText}**. Выборок: ${report.samples}, применимых: ${report.applicableSamples}; применимые классы: ${
      report.applicableClasses.length > 0 ? report.applicableClasses.join(", ") : "—"
    }.`,
    "",
    "## По классам (Brier, leave-one-out)",
    "",
    "| Класс | Выборок | Базлайн L2 | Предиктор | Выигрыш |",
    "|---|---|---|---|---|",
    ...report.classes.map(
      (c) =>
        `| ${c.taskClass} | ${c.samples} | ${fmtBrier(c.baselineBrier)} | ${fmtBrier(c.predictorBrier)} | ${
          c.applicable ? (c.win ? "да" : "нет") : "— (мало данных)"
        } |`,
    ),
    "",
    "## По неделям (ISO, UTC)",
    "",
    "| Неделя | Выборок | Базлайн L2 | Предиктор |",
    "|---|---|---|---|",
    ...report.weekly.map(
      (w) => `| ${w.isoWeek} | ${w.samples} | ${fmtBrier(w.baselineBrier)} | ${fmtBrier(w.predictorBrier)} |`,
    ),
    "",
    "## Методика",
    "",
    ...report.methodology.map((note) => `- ${note}`),
    "",
  ];
  return lines.join("\n");
}

// ── HYB-1.3: gated enforce Router v2 за политикой HYB-3.1 ──
// Механика enforce реализована, но активация требует одновременно
// shadow-выигрыша HYB-1.2 (verdict 'win') и пройденного kill-гейта HYB-0.2.
// Kill-гейт HYB-0.2 пройден 20.12.2026 на трёх платных повторах (pooled
// retention 24/24, saving 62.6%, per-repeat 46.6–76.5% — criterion 1 в каждом;
// reports/hybrid-pareto-0.2.json). HYB-1.5 (20.12.2026): сэмплер стал считать
// повторы корпуса отдельными выборками (ключ задача+recordedAt), shadow по
// 78 платным попыткам дал verdict 'win' (24 применимые выборки,
// docs/hybrid-1.5-shadow-2026-12-20) — но это повторы тех же 8 задач
// (одинаковые признаки снимка), а не разные задачи. Такое доказательство
// слабее production-выборок: гейт ниже сознательно остаётся
// 'insufficient-data' до shadow-выигрыша на различных задачах (HYB-1.6),
// enforced остаётся false, а решения принимает только политика.
// Production-роутер (src/router.ts) не тронут: route() остаётся чистым L1–L3.

export interface HybridRouterV2GateRecord {
  shadowVerdict: "win" | "no-win" | "insufficient-data";
  killGatePassed: boolean;
}

/**
 * Текущий гейт по реальным результатам: HYB-0.2 kill-gate пройден 20.12.2026
 * (killGatePassed=true); shadow на платных повторах дал 'win' (HYB-1.5), но
 * на повторах тех же задач — активация enforce запрещена до shadow-win на
 * различных задачах/production-выборках (HYB-1.6).
 */
export const HYBRID_ROUTER_V2_CURRENT_GATE: HybridRouterV2GateRecord = Object.freeze({
  shadowVerdict: "insufficient-data",
  killGatePassed: true,
});

export interface HybridRouterV2PredictionLike {
  applies: boolean;
  pLocalFirstPass: number | null;
  expectedFullCostUsd: number | null;
}

export interface HybridRouterV2EnforceInput {
  policy: HybridPolicy;
  gate: HybridRouterV2GateRecord;
  prediction: HybridRouterV2PredictionLike;
  cloudMeanCostUsd?: number | null;
  taskClass: string;
  providerId?: string | null;
  endpointHost?: string | null;
  observedRetention?: number | null;
  canarySlot?: number | null;
  /**
   * HYB-4.1: явная классификация класса как спорного (полоса capability
   * `review`). `false` — canary/v2 не применяется, решение по политике;
   * `undefined`/`null` сохраняет прежнее поведение для совместимости,
   * если не задан `capability`.
   */
  disputedClass?: boolean | null;
  /**
   * HYB-4.2: снимок capability map по классу. Если `disputedClass` не задан
   * явно, а `capability` передан (включая null = нет данных), спорность
   * вычисляется автоматически каноническим `isDisputedCapabilityClass`:
   * null/холодный класс (< minRuns) — не спорный. Явный boolean всегда важнее.
   */
  capability?: { effectiveSuccessRate: number; runsTotal: number } | null;
  /** Пороги для автоматического disputed-вычисления из `capability`. */
  capabilityThresholds?: CapabilityRouteThresholds;
}

/**
 * HYB-4.2: чистая авто-резолв спорности. Явный `disputedClass` выигрывает;
 * иначе при переданном `capability` (даже null) — каноническое правило;
 * иначе прежнее поведение совместимости (true — считать спорным).
 */
export function resolveDisputedClass(input: {
  disputedClass?: boolean | null;
  capability?: { effectiveSuccessRate: number; runsTotal: number } | null;
  capabilityThresholds?: CapabilityRouteThresholds;
}): boolean {
  if (typeof input.disputedClass === "boolean") return input.disputedClass;
  if (input.capability !== undefined) {
    return isDisputedCapabilityClass(input.capability, input.capabilityThresholds ?? {});
  }
  return true;
}

export interface HybridRouterV2EnforceDecision {
  enforced: boolean;
  gateOpen: boolean;
  target: "local" | "cloud";
  canaryShare: number;
  canaryCohort: boolean;
  pLocalFirstPass: number | null;
  expectedFullCostUsd: number | null;
  cloudMeanCostUsd: number | null;
  retentionTarget: number;
  approvalRequired: boolean;
  rolledBack: boolean;
  reasons: string[];
}

export function decideHybridRouterV2Enforce(input: HybridRouterV2EnforceInput): HybridRouterV2EnforceDecision {
  const { policy, gate, prediction } = input;
  const cloudMean = input.cloudMeanCostUsd ?? null;
  const gateOpen = gate.shadowVerdict === "win" && gate.killGatePassed === true;
  const policyEval = evaluateHybridPolicy(policy, {
    taskClass: input.taskClass,
    providerId: input.providerId ?? undefined,
    endpointHost: input.endpointHost ?? undefined,
    expectedFullCostUsd: prediction.expectedFullCostUsd,
  });
  const base = {
    gateOpen,
    canaryShare: 0,
    canaryCohort: false,
    pLocalFirstPass: prediction.pLocalFirstPass,
    expectedFullCostUsd: prediction.expectedFullCostUsd,
    cloudMeanCostUsd: cloudMean,
    retentionTarget: policy.retentionTarget,
    rolledBack: false,
  };
  const hardPolicyLocal =
    policyEval.target === "local" && (policyEval.egressAllowed === false || policyEval.costCeilingExceeded === true);

  if (!gateOpen) {
    return {
      ...base,
      enforced: false,
      target: policyEval.target,
      approvalRequired: policyEval.approvalRequired,
      reasons: [
        `enforce выключен: гейт закрыт (shadow=${gate.shadowVerdict}, killGatePassed=${gate.killGatePassed}) — нужен shadow-win HYB-1.2 и пройденный kill-гейт HYB-0.2`,
        ...policyEval.reasons,
      ],
    };
  }
  const disputedClass = resolveDisputedClass(input);
  if (!disputedClass) {
    return {
      ...base,
      enforced: false,
      target: policyEval.target,
      canaryShare: policy.exploreShare,
      approvalRequired: policyEval.approvalRequired,
      reasons: [
        `класс ${input.taskClass} не спорный (вне полосы review capability map) — canary/v2 не применяется, решение по политике`,
        ...policyEval.reasons,
      ],
    };
  }
  if (hardPolicyLocal) {
    return {
      ...base,
      enforced: prediction.applies,
      target: "local",
      approvalRequired: false,
      reasons: ["жёсткая политика HYB-3.1 запрещает облако для этого маршрута", ...policyEval.reasons],
    };
  }
  if (!prediction.applies) {
    return {
      ...base,
      enforced: false,
      target: policyEval.target,
      approvalRequired: policyEval.approvalRequired,
      reasons: [
        `предиктор не применим к классу ${input.taskClass} (выборок меньше ${HYBRID_ROUTER_V2_MIN_CLASS_SAMPLES}) — решение по политике`,
        ...policyEval.reasons,
      ],
    };
  }
  const observed = input.observedRetention ?? null;
  if (observed !== null && observed < policy.retentionTarget) {
    return {
      ...base,
      enforced: true,
      target: "cloud",
      approvalRequired: policyEval.approvalRequired || policy.approvalBeforeCloudEscalation,
      rolledBack: true,
      reasons: [
        `rollback: наблюдаемое удержание ${observed} ниже цели политики ${policy.retentionTarget} — возврат на облако`,
        ...policyEval.reasons,
      ],
    };
  }
  const canaryShare = policy.exploreShare;
  // HYB-4.2: безопасный дефолт слота. Отсутствующий/null/неконечный/вне [0,1)
  // слот НЕ означает «весь трафик в canary»: только явный слот внутри
  // canary-доли включает v2-enforce, всё остальное — решение по политике.
  const slot = input.canarySlot ?? null;
  const slotInsideCanary =
    typeof slot === "number" && Number.isFinite(slot) && slot >= 0 && slot < 1 && slot < canaryShare;
  if (!slotInsideCanary) {
    return {
      ...base,
      enforced: false,
      target: policyEval.target,
      canaryShare,
      approvalRequired: policyEval.approvalRequired,
      reasons: [
        slot === null || slot === undefined || (typeof slot === "number" && !Number.isFinite(slot))
          ? `canary-слот не задан — v2 не применяется ко всему трафику (безопасный дефолт: решение по политике, canary-доля ${canaryShare})`
          : `вне canary-доли политики (${slot} >= ${canaryShare} или слот вне [0,1)) — решение по политике без v2`,
        ...policyEval.reasons,
      ],
    };
  }
  const expected = prediction.expectedFullCostUsd;
  const chooseLocal = expected !== null && cloudMean !== null && expected <= cloudMean;
  const unknownCost = expected === null || cloudMean === null;
  return {
    ...base,
    enforced: true,
    target: chooseLocal ? "local" : "cloud",
    canaryShare,
    canaryCohort: true,
    approvalRequired: chooseLocal ? false : policyEval.approvalRequired || policy.approvalBeforeCloudEscalation,
    reasons: [
      chooseLocal
        ? `canary: ожидаемая полная стоимость ${expected} <= облачной средней ${cloudMean} при удержании цели ${policy.retentionTarget} — локально`
        : unknownCost
          ? "canary: полная стоимость неизвестна (unknown ≠ $0) — облако, локальную дешевизну не предполагаем"
          : `canary: ожидаемая полная стоимость ${expected} > облачной средней ${cloudMean} — облако`,
      ...policyEval.reasons,
    ],
  };
}

// ── HYB-1.4: калибровка, sweep порогов и дрейф признаков ─────────────────────
//
// Рекомендации, а не применение: nothing here mutates policy or routing.
// Пороги меняет только пользовательская политика HYB-3.1 или canary HYB-1.3
// при открытом гейте. Вход p — внутривыборочная оценка предиктора HYB-1.2
// (классовая статистика включает саму выборку); честный LOO — shadow HYB-1.2.

export const HYBRID_ROUTER_V2_CALIBRATION_FORMAT = "agent-steward.report.hybrid-router-v2-calibration";
export const HYBRID_ROUTER_V2_CALIBRATION_VERSION = "1.0";
export const HYBRID_ROUTER_V2_DRIFT_FLAG_THRESHOLD = 0.3;
export const HYBRID_ROUTER_V2_THRESHOLD_GRID: readonly number[] = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8];
export const HYBRID_ROUTER_V2_EXPLORE_GRID: readonly number[] = [0, 0.02, 0.05, 0.1, 0.2];

export interface HybridRouterV2CalibrationPair {
  p: number;
  y: number;
}

export interface HybridRouterV2CalibrationBin {
  bin: number;
  from: number;
  to: number;
  count: number;
  meanPredicted: number | null;
  observedRate: number | null;
}

/** 10 калибровочных бинов [0,0.1)…[0.9,1.01] по парам (p — прогноз, y — факт). */
export function hybridRouterV2CalibrationBins(
  pairs: readonly HybridRouterV2CalibrationPair[],
): HybridRouterV2CalibrationBin[] {
  const counts = new Array<number>(10).fill(0);
  const sumP = new Array<number>(10).fill(0);
  const sumY = new Array<number>(10).fill(0);
  for (const pair of pairs) {
    const p = Number.isFinite(pair.p) ? Math.min(1, Math.max(0, pair.p)) : 0;
    const idx = Math.min(9, Math.floor(p * 10));
    counts[idx] = (counts[idx] ?? 0) + 1;
    sumP[idx] = (sumP[idx] ?? 0) + p;
    sumY[idx] = (sumY[idx] ?? 0) + pair.y;
  }
  return counts.map((count, bin) => ({
    bin,
    from: bin / 10,
    to: (bin + 1) / 10,
    count,
    meanPredicted: count > 0 ? (sumP[bin] ?? 0) / count : null,
    observedRate: count > 0 ? (sumY[bin] ?? 0) / count : null,
  }));
}

/** ECE = Σ (count/N)·|observedRate − meanPredicted|; null при N=0. */
export function hybridRouterV2Ece(bins: readonly HybridRouterV2CalibrationBin[], total: number): number | null {
  if (!(total > 0)) {
    return null;
  }
  let ece = 0;
  for (const bin of bins) {
    if (bin.count > 0 && bin.meanPredicted !== null && bin.observedRate !== null) {
      ece += (bin.count / total) * Math.abs(bin.observedRate - bin.meanPredicted);
    }
  }
  return ece;
}

export interface HybridRouterV2CalibrationClassRow {
  taskClass: string;
  samples: number;
  brier: number | null;
  ece: number | null;
  meanPredicted: number | null;
  observedRate: number | null;
}

export interface HybridRouterV2CalibrationWeekRow {
  isoWeek: string;
  samples: number;
  brier: number | null;
  ece: number | null;
}

export interface HybridRouterV2DriftRow {
  feature: "taskClass" | "language" | "repoHash";
  fromWeek: string;
  toWeek: string;
  tvd: number | null;
  flagged: boolean;
  samplesFrom: number;
  samplesTo: number;
}

export interface HybridRouterV2ThresholdRow {
  threshold: number;
  retentionProxy: number | null;
  expectedCostUsd: number | null;
  savingVsAlwaysCloud: number | null;
  unknownCostTasks: number;
}

export interface HybridRouterV2ExploreRow {
  share: number;
  expectedCostUsd: number | null;
}

export interface HybridRouterV2CalibrationRecommendation {
  recommendedThreshold: number | null;
  recommendedExploreShare: number | null;
  confidence: "insufficient-data" | "low" | "ok";
  caveats: string[];
  applied: false;
  requiresPolicy: true;
}

export interface HybridRouterV2CalibrationReport {
  format: string;
  version: string;
  schemaVersion: string;
  generatedAt: string;
  sampleCount: number;
  applicableSamples: number;
  cloudMeanCostUsd: number | null;
  overall: { bins: HybridRouterV2CalibrationBin[]; brier: number | null; ece: number | null };
  classes: HybridRouterV2CalibrationClassRow[];
  weekly: HybridRouterV2CalibrationWeekRow[];
  drift: HybridRouterV2DriftRow[];
  thresholdSweep: HybridRouterV2ThresholdRow[];
  exploreSweep: HybridRouterV2ExploreRow[];
  recommendation: HybridRouterV2CalibrationRecommendation;
  methodology: string[];
}

function calibrationBrier(pairs: readonly HybridRouterV2CalibrationPair[]): number | null {
  if (pairs.length === 0) {
    return null;
  }
  let sum = 0;
  for (const pair of pairs) {
    sum += (pair.p - pair.y) ** 2;
  }
  return sum / pairs.length;
}

function summarizeCalibrationPairs(pairs: readonly HybridRouterV2CalibrationPair[]): {
  brier: number | null;
  ece: number | null;
  meanPredicted: number | null;
  observedRate: number | null;
} {
  if (pairs.length === 0) {
    return { brier: null, ece: null, meanPredicted: null, observedRate: null };
  }
  let sumP = 0;
  let sumY = 0;
  for (const pair of pairs) {
    sumP += pair.p;
    sumY += pair.y;
  }
  return {
    brier: calibrationBrier(pairs),
    ece: hybridRouterV2Ece(hybridRouterV2CalibrationBins(pairs), pairs.length),
    meanPredicted: sumP / pairs.length,
    observedRate: sumY / pairs.length,
  };
}

function meanKnownCalibration(values: readonly (number | null)[]): number | null {
  const known = values.filter((value): value is number => value !== null && Number.isFinite(value));
  if (known.length === 0) {
    return null;
  }
  return known.reduce((acc, value) => acc + value, 0) / known.length;
}

function tvdFromCounts(
  countsA: ReadonlyMap<string, number>,
  totalA: number,
  countsB: ReadonlyMap<string, number>,
  totalB: number,
): number | null {
  if (totalA <= 0 || totalB <= 0) {
    return null;
  }
  const keys = new Set<string>([...countsA.keys(), ...countsB.keys()]);
  let sum = 0;
  for (const key of keys) {
    sum += Math.abs((countsA.get(key) ?? 0) / totalA - (countsB.get(key) ?? 0) / totalB);
  }
  return 0.5 * sum;
}

function countShares(
  samples: readonly HybridRouterV2Sample[],
  keysOf: (sample: HybridRouterV2Sample) => string[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const sample of samples) {
    for (const key of keysOf(sample)) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * HYB-1.4: калибровочный отчёт по shadow-данным HYB-1.2 — bins/Brier/ECE
 * (overall, по классам, по неделям), sweep порога локаль/облако и
 * explore-доли, дрейф признаков. Рекомендация — только выходной сигнал:
 * `applied: false`, `requiresPolicy: true` всегда.
 */
export function evaluateHybridRouterV2Calibration(
  records: readonly HybridAttemptRecord[],
  options: { generatedAt?: Date | string; retentionTarget?: number } = {},
): HybridRouterV2CalibrationReport {
  const retentionTarget = options.retentionTarget ?? 0.95;
  const samples = collectHybridRouterV2Samples(records);
  const stats = buildHybridRouterV2ClassStats(samples);
  const cloudMean = meanKnownCloudCostUsd(records);

  interface Entry {
    sample: HybridRouterV2Sample;
    pair: HybridRouterV2CalibrationPair;
    applies: boolean;
  }
  const entries: Entry[] = samples.map((sample) => {
    const pred = predictHybridRouterV2({ snapshot: sample.features, taskClass: sample.taskClass }, stats, cloudMean);
    return {
      sample,
      pair: { p: pred.pLocalFirstPass ?? pred.baselineRate ?? 0.5, y: sample.firstPass ? 1 : 0 },
      applies: pred.applies,
    };
  });
  const applicableSamples = entries.filter((entry) => entry.applies).length;
  const allPairs = entries.map((entry) => entry.pair);
  const overallBins = hybridRouterV2CalibrationBins(allPairs);
  const overallSummary = summarizeCalibrationPairs(allPairs);

  const classes: HybridRouterV2CalibrationClassRow[] = [...new Set(samples.map((s) => s.taskClass))]
    .sort()
    .map((taskClass) => {
      const classPairs = entries.filter((e) => e.sample.taskClass === taskClass).map((e) => e.pair);
      const summary = summarizeCalibrationPairs(classPairs);
      return {
        taskClass,
        samples: classPairs.length,
        brier: summary.brier,
        ece: summary.ece,
        meanPredicted: summary.meanPredicted,
        observedRate: summary.observedRate,
      };
    });

  const byWeek = new Map<string, Entry[]>();
  for (const entry of entries) {
    const week = isoWeekKey(entry.sample.recordedAt);
    if (week === "unknown") {
      continue;
    }
    const arr = byWeek.get(week) ?? [];
    arr.push(entry);
    byWeek.set(week, arr);
  }
  const weekly: HybridRouterV2CalibrationWeekRow[] = [...byWeek.keys()].sort().map((isoWeek) => {
    const weekPairs = (byWeek.get(isoWeek) ?? []).map((e) => e.pair);
    const summary = summarizeCalibrationPairs(weekPairs);
    return { isoWeek, samples: weekPairs.length, brier: summary.brier, ece: summary.ece };
  });

  // Sweep по контрфактике always-cloud (исходы HYB-0.1).
  const bench = buildHybridBenchReport(records);
  const costByArmTask = new Map<string, number | null>();
  for (const outcome of bench.outcomes) {
    const key = `${outcome.arm}:${outcome.taskId}`;
    if (!costByArmTask.has(key)) {
      costByArmTask.set(key, outcome.fullCostUsd);
    }
  }
  const cloudAcceptedIds = [
    ...new Set(bench.outcomes.filter((o) => o.arm === "always-cloud" && o.accepted).map((o) => o.taskId)),
  ];
  const sampleByTask = new Map(samples.map((s) => [s.taskId, s] as const));
  const pByTask = new Map(entries.map((e) => [e.sample.taskId, e.pair.p] as const));
  const cloudMeanAll = meanKnownCalibration(
    cloudAcceptedIds.map((taskId) => costByArmTask.get(`always-cloud:${taskId}`) ?? null),
  );
  const thresholdSweep: HybridRouterV2ThresholdRow[] = HYBRID_ROUTER_V2_THRESHOLD_GRID.map((threshold) => {
    let retained = 0;
    let costSum = 0;
    let costKnown = 0;
    let unknownCostTasks = 0;
    for (const taskId of cloudAcceptedIds) {
      const p = pByTask.get(taskId);
      const routedLocal = p !== undefined && p >= threshold;
      if (!routedLocal || sampleByTask.get(taskId)?.firstPass) {
        retained += 1;
      }
      const cost = routedLocal
        ? (costByArmTask.get(`always-local:${taskId}`) ?? null)
        : (costByArmTask.get(`always-cloud:${taskId}`) ?? null);
      if (cost === null) {
        unknownCostTasks += 1;
      } else {
        costSum += cost;
        costKnown += 1;
      }
    }
    const expectedCostUsd = costKnown > 0 ? costSum / costKnown : null;
    return {
      threshold,
      retentionProxy: cloudAcceptedIds.length > 0 ? retained / cloudAcceptedIds.length : null,
      expectedCostUsd,
      savingVsAlwaysCloud:
        expectedCostUsd !== null && cloudMeanAll !== null ? 1 - expectedCostUsd / cloudMeanAll : null,
      unknownCostTasks,
    };
  });

  const confidence: HybridRouterV2CalibrationRecommendation["confidence"] =
    applicableSamples < 6 ? "insufficient-data" : applicableSamples < 20 ? "low" : "ok";
  let recommendedThreshold: number | null = null;
  if (confidence !== "insufficient-data") {
    let best: HybridRouterV2ThresholdRow | null = null;
    for (const row of thresholdSweep) {
      if (row.retentionProxy === null || row.retentionProxy < retentionTarget || row.savingVsAlwaysCloud === null) {
        continue;
      }
      if (
        best === null ||
        row.savingVsAlwaysCloud > (best.savingVsAlwaysCloud ?? -Infinity) ||
        (row.savingVsAlwaysCloud === best.savingVsAlwaysCloud && row.threshold > best.threshold)
      ) {
        best = row;
      }
    }
    recommendedThreshold = best?.threshold ?? null;
  }

  const baseRow =
    thresholdSweep.find((row) => row.threshold === recommendedThreshold) ??
    thresholdSweep.find((row) => row.threshold === 0.5) ??
    null;
  const baseCost = baseRow?.expectedCostUsd ?? null;
  const exploreSweep: HybridRouterV2ExploreRow[] = HYBRID_ROUTER_V2_EXPLORE_GRID.map((share) => ({
    share,
    expectedCostUsd: cloudMeanAll === null || baseCost === null ? null : (1 - share) * cloudMeanAll + share * baseCost,
  }));
  const recommendedExploreShare = confidence === "ok" ? 0.05 : null;

  // Дрейф по соседним ISO-неделям (каждая ≥2 выборки).
  const samplesByWeek = new Map<string, HybridRouterV2Sample[]>();
  for (const sample of samples) {
    const week = isoWeekKey(sample.recordedAt);
    if (week === "unknown") {
      continue;
    }
    const arr = samplesByWeek.get(week) ?? [];
    arr.push(sample);
    samplesByWeek.set(week, arr);
  }
  const sortedWeeks = [...samplesByWeek.keys()].sort();
  const drift: HybridRouterV2DriftRow[] = [];
  for (let i = 0; i + 1 < sortedWeeks.length; i += 1) {
    const fromWeek = sortedWeeks[i] ?? "";
    const toWeek = sortedWeeks[i + 1] ?? "";
    const fromSamples = samplesByWeek.get(fromWeek) ?? [];
    const toSamples = samplesByWeek.get(toWeek) ?? [];
    if (fromSamples.length < 2 || toSamples.length < 2) {
      continue;
    }
    const pushRow = (feature: HybridRouterV2DriftRow["feature"], tvd: number | null): void => {
      drift.push({
        feature,
        fromWeek,
        toWeek,
        tvd,
        flagged: tvd !== null && tvd > HYBRID_ROUTER_V2_DRIFT_FLAG_THRESHOLD,
        samplesFrom: fromSamples.length,
        samplesTo: toSamples.length,
      });
    };
    pushRow(
      "taskClass",
      tvdFromCounts(
        countShares(fromSamples, (s) => [s.taskClass]),
        fromSamples.length,
        countShares(toSamples, (s) => [s.taskClass]),
        toSamples.length,
      ),
    );
    pushRow(
      "language",
      tvdFromCounts(
        countShares(fromSamples, (s) => s.features?.languages ?? []),
        fromSamples.length,
        countShares(toSamples, (s) => s.features?.languages ?? []),
        toSamples.length,
      ),
    );
    const fromHashed = fromSamples.filter((s) => s.features?.repoHash);
    const toHashed = toSamples.filter((s) => s.features?.repoHash);
    pushRow(
      "repoHash",
      fromHashed.length > 0 && toHashed.length > 0
        ? tvdFromCounts(
            countShares(fromHashed, (s) => [s.features?.repoHash ?? "(none)"]),
            fromHashed.length,
            countShares(toHashed, (s) => [s.features?.repoHash ?? "(none)"]),
            toHashed.length,
          )
        : null,
    );
  }

  const caveats: string[] = [];
  if (confidence === "insufficient-data") {
    caveats.push(
      `Применимых выборок ${applicableSamples} (<6): рекомендации не выдаются — копятся shadow-данные HYB-1.2.`,
    );
  }
  if (confidence === "low") {
    caveats.push(
      `Применимых выборок ${applicableSamples} (<20): порог ориентировочный, доверительный интервал широкий.`,
    );
  }
  if (confidence !== "insufficient-data" && recommendedThreshold === null) {
    caveats.push(`Ни один порог сетки не удерживает retentionProxy >= ${retentionTarget} при известной стоимости.`);
  }
  if (confidence !== "ok") {
    caveats.push("Explore-share не рекомендуется при уверенности ниже ok.");
  }
  caveats.push("Рекомендация информационная: пороги меняет только политика пользователя HYB-3.1 или canary HYB-1.3.");

  const methodology = [
    "p — внутривыборочная оценка HYB-1.2 (классовая статистика включает саму выборку); честная LOO-оценка — в shadow-отчёте HYB-1.2.",
    "Retention в sweep — контрфактическая оценка на тех же задачах: контрфактическая оценка ≠ бухгалтерская цифра.",
    "Рекомендации не применяются автоматически (applied:false, requiresPolicy:true); пороги меняет только политика HYB-3.1 или canary HYB-1.3.",
    "Неизвестная стоимость исключается из средних и считается отдельно (unknownCostTasks); $0 вместо unknown не подставляется.",
    "Дрейф языка — мультилейбл-приближение TVD=0.5·Σ|Δshare| (доли могут суммироваться >1); repoHash — только выборки с хэшем.",
  ];

  return {
    format: HYBRID_ROUTER_V2_CALIBRATION_FORMAT,
    version: HYBRID_ROUTER_V2_CALIBRATION_VERSION,
    schemaVersion: HYBRID_ROUTER_V2_SCHEMA_VERSION,
    generatedAt:
      options.generatedAt instanceof Date
        ? options.generatedAt.toISOString()
        : (options.generatedAt ?? new Date().toISOString()),
    sampleCount: samples.length,
    applicableSamples,
    cloudMeanCostUsd: cloudMean,
    overall: { bins: overallBins, brier: overallSummary.brier, ece: overallSummary.ece },
    classes,
    weekly,
    drift,
    thresholdSweep,
    exploreSweep,
    recommendation: {
      recommendedThreshold,
      recommendedExploreShare,
      confidence,
      caveats,
      applied: false,
      requiresPolicy: true,
    },
    methodology,
  };
}

function fmtCalibrationNumber(value: number | null, digits = 3): string {
  return value === null || !Number.isFinite(value) ? "—" : value.toFixed(digits);
}

/** HYB-1.4: markdown калибровочного отчёта (null → «—», знаменатели рядом с числами). */
export function formatHybridRouterV2CalibrationMarkdown(report: HybridRouterV2CalibrationReport): string {
  const lines: string[] = [];
  lines.push("# Калибровка Router v2 (HYB-1.4)", "");
  lines.push(`Сформировано: ${report.generatedAt}`);
  lines.push(
    `Выборок: ${report.sampleCount}; применимых (класс ≥ ${HYBRID_ROUTER_V2_MIN_CLASS_SAMPLES}): ${report.applicableSamples}; облачная средняя (known-only): ${fmtCalibrationNumber(report.cloudMeanCostUsd, 4)}`,
    "",
  );
  lines.push(
    "> Рекомендации не применяются автоматически: пороги меняет только политика пользователя HYB-3.1 или canary HYB-1.3 (applied:false, requiresPolicy:true).",
    "",
  );
  lines.push(
    "## Общая калибровка",
    "",
    `Brier: ${fmtCalibrationNumber(report.overall.brier)}; ECE: ${fmtCalibrationNumber(report.overall.ece)}`,
    "",
    "| Бин | Диапазон | N | meanPredicted | observedRate |",
    "|---|---|---|---|---|",
  );
  for (const bin of report.overall.bins) {
    lines.push(
      `| ${bin.bin} | [${bin.from.toFixed(1)}, ${bin.to.toFixed(1)}) | ${bin.count} | ${fmtCalibrationNumber(bin.meanPredicted)} | ${fmtCalibrationNumber(bin.observedRate)} |`,
    );
  }
  lines.push("", "## По классам", "");
  if (report.classes.length === 0) {
    lines.push("- нет данных");
  } else {
    lines.push("| Класс | N | Brier | ECE | meanPredicted | observedRate |", "|---|---|---|---|---|---|");
    for (const row of report.classes) {
      lines.push(
        `| ${row.taskClass} | ${row.samples} | ${fmtCalibrationNumber(row.brier)} | ${fmtCalibrationNumber(row.ece)} | ${fmtCalibrationNumber(row.meanPredicted)} | ${fmtCalibrationNumber(row.observedRate)} |`,
      );
    }
  }
  lines.push("", "## По неделям", "");
  if (report.weekly.length === 0) {
    lines.push("- нет данных");
  } else {
    lines.push("| Неделя | N | Brier | ECE |", "|---|---|---|---|");
    for (const row of report.weekly) {
      lines.push(
        `| ${row.isoWeek} | ${row.samples} | ${fmtCalibrationNumber(row.brier)} | ${fmtCalibrationNumber(row.ece)} |`,
      );
    }
  }
  lines.push("", "## Sweep порога локаль/облако", "");
  lines.push("| Порог | Retention | Стоимость | Экономия vs cloud | Неизвестно задач |", "|---|---|---|---|---|");
  for (const row of report.thresholdSweep) {
    lines.push(
      `| ${row.threshold} | ${fmtCalibrationNumber(row.retentionProxy)} | ${fmtCalibrationNumber(row.expectedCostUsd, 4)} | ${fmtCalibrationNumber(row.savingVsAlwaysCloud)} | ${row.unknownCostTasks} |`,
    );
  }
  lines.push("", "## Sweep explore-доли", "", "| Доля | Стоимость (blend) |", "|---|---|");
  for (const row of report.exploreSweep) {
    lines.push(`| ${row.share} | ${fmtCalibrationNumber(row.expectedCostUsd, 4)} |`);
  }
  lines.push("", "## Дрейф признаков", "");
  if (report.drift.length === 0) {
    lines.push("- нет данных (нужны ≥2 соседних недель с ≥2 выборками)");
  } else {
    lines.push("| Признак | Недели | TVD | Флаг | Выборки |", "|---|---|---|---|---|");
    for (const row of report.drift) {
      lines.push(
        `| ${row.feature} | ${row.fromWeek} → ${row.toWeek} | ${fmtCalibrationNumber(row.tvd)} | ${row.flagged ? "⚠ дрейф" : "—"} | ${row.samplesFrom} → ${row.samplesTo} |`,
      );
    }
  }
  const rec = report.recommendation;
  lines.push("", "## Рекомендация (не применяется автоматически)", "");
  lines.push(`Уверенность: ${rec.confidence}`);
  lines.push(
    `Порог локаль/облако: ${rec.recommendedThreshold === null ? "—" : rec.recommendedThreshold}; explore-share: ${rec.recommendedExploreShare === null ? "—" : rec.recommendedExploreShare}`,
  );
  for (const caveat of rec.caveats) {
    lines.push(`- ${caveat}`);
  }
  lines.push("", "## Методика", "");
  for (const note of report.methodology) {
    lines.push(`- ${note}`);
  }
  return lines.join("\n");
}

/* ------------------------------------------------------------------------- *
 * R5 (TI-25..TI-32): механизмы поверх shadow-предиктора. Все — чистые
 * функции без записи и без смены маршрута по умолчанию: критерий каждого
 * пункта остаётся за отвечающим экспериментом (см. ROADMAP).
 * ------------------------------------------------------------------------- */

/** TI-25: обученный логистический предиктор (offline-only, не прод-маршрут). */
export interface TrainedHybridPredictor {
  intercept: number;
  gatePresent: number;
  notResident: number;
  probeLog: number;
  ctxLog: number;
  samples: number;
  distinctTasks: number;
}

export interface TrainedHybridEvaluation {
  samples: number;
  distinctTasks: number;
  trainedBrier: number | null;
  constantBrier: number | null;
  improvement: number | null;
  verdict: "improved" | "no-improvement" | "insufficient-data";
  caveats: string[];
}

function trainedFeatures(sample: HybridRouterV2Sample): [number, number, number, number] {
  const f = sample.features;
  const gate = f?.gatePresent === true ? 1 : f?.gatePresent === false ? 0 : 0.5;
  const notResident = f?.modelResident === false ? 1 : 0;
  const probe =
    f?.probeTokPerSec !== null && f?.probeTokPerSec !== undefined && f.probeTokPerSec > 0
      ? Math.min(1, Math.max(-1, Math.log10(f.probeTokPerSec + 1) - 1))
      : 0;
  const ctx =
    f?.budgeterContextTokens !== null && f?.budgeterContextTokens !== undefined && f.budgeterContextTokens > 0
      ? Math.min(1, Math.max(-1, (Math.log10(f.budgeterContextTokens + 1) - 4) / 2))
      : 0;
  return [gate, notResident, probe, ctx];
}

/** TI-25: градиентный спуск по выборкам ledger; null при малом объёме. */
export function fitTrainedHybridPredictor(samples: readonly HybridRouterV2Sample[]): TrainedHybridPredictor | null {
  const distinct = new Set(samples.map((s) => s.taskId));
  if (samples.length < 12 || distinct.size < 6) return null;
  const w = [0, 0, 0, 0, 0];
  const lr = 0.15;
  for (let iter = 0; iter < 300; iter++) {
    const grad = [0, 0, 0, 0, 0];
    for (const sample of samples) {
      const [g, nr, pr, ctx] = trainedFeatures(sample);
      const x = [1, g, nr, pr, ctx];
      const z = x.reduce((sum, v, i) => sum + v * w[i], 0);
      const p = 1 / (1 + Math.exp(-z));
      const err = p - (sample.firstPass ? 1 : 0);
      for (let i = 0; i < 5; i++) grad[i] += err * x[i];
    }
    for (let i = 0; i < 5; i++) w[i] -= lr * (grad[i] / samples.length + (i > 0 ? 0.01 * w[i] : 0));
  }
  return {
    intercept: w[0],
    gatePresent: w[1],
    notResident: w[2],
    probeLog: w[3],
    ctxLog: w[4],
    samples: samples.length,
    distinctTasks: distinct.size,
  };
}

export function predictTrainedHybrid(
  predictor: TrainedHybridPredictor,
  snapshot: HybridFeatureSnapshot | null,
): number {
  const sample: HybridRouterV2Sample = {
    taskId: "",
    taskClass: "",
    recordedAt: "",
    firstPass: false,
    localCostUsd: null,
    features: snapshot,
  };
  const [g, nr, pr, ctx] = trainedFeatures(sample);
  const z =
    predictor.intercept +
    predictor.gatePresent * g +
    predictor.notResident * nr +
    predictor.probeLog * pr +
    predictor.ctxLog * ctx;
  return clampP(1 / (1 + Math.exp(-z)));
}

/**
 * TI-25: сравнение обученного предиктора с константами на выборках,
 * разбитых по distinct taskId (групповой 5-fold — одна задача целиком в
 * train или test). Критерий ROADMAP: улучшение Brier ≥ 0.02 на distinct
 * задачах при неубывающей калибровке; здесь — только Brier и вердикт.
 */
export function evaluateTrainedVsConstant(samples: readonly HybridRouterV2Sample[]): TrainedHybridEvaluation {
  const distinctTasks = new Set(samples.map((s) => s.taskId));
  const caveats = [
    "offline-сравнение по ledger-выборкам; в прод-маршрут предиктор не подставляется без критерия ≥0.02 Brier на distinct задачах",
  ];
  if (samples.length < 12 || distinctTasks.size < 6) {
    return {
      samples: samples.length,
      distinctTasks: distinctTasks.size,
      trainedBrier: null,
      constantBrier: null,
      improvement: null,
      verdict: "insufficient-data",
      caveats: [...caveats, "нужно ≥12 выборок и ≥6 distinct задач"],
    };
  }
  const taskIds = [...distinctTasks].sort();
  const foldOf = new Map(taskIds.map((id, i) => [id, i % 5]));
  const trainedPairs: { p: number; y: number }[] = [];
  const constantPairs: { p: number; y: number }[] = [];
  for (let fold = 0; fold < 5; fold++) {
    const train = samples.filter((s) => foldOf.get(s.taskId) !== fold);
    const test = samples.filter((s) => foldOf.get(s.taskId) === fold);
    const model = fitTrainedHybridPredictor(train);
    if (!model) continue;
    const stats = buildHybridRouterV2ClassStats(train);
    for (const sample of test) {
      const y = sample.firstPass ? 1 : 0;
      trainedPairs.push({ p: predictTrainedHybrid(model, sample.features), y });
      const pred = predictHybridRouterV2({ snapshot: sample.features, taskClass: sample.taskClass }, stats);
      if (pred.pLocalFirstPass !== null) constantPairs.push({ p: pred.pLocalFirstPass, y });
    }
  }
  const trainedBrier = brierMean(trainedPairs);
  const constantBrier = brierMean(constantPairs);
  const improvement =
    trainedBrier !== null && constantBrier !== null ? Math.round((constantBrier - trainedBrier) * 1e6) / 1e6 : null;
  return {
    samples: samples.length,
    distinctTasks: distinctTasks.size,
    trainedBrier,
    constantBrier,
    improvement,
    verdict: improvement === null ? "insufficient-data" : improvement >= 0.02 ? "improved" : "no-improvement",
    caveats,
  };
}

/** TI-26: ожидаемая длительность локальной попытки, мс; null без данных. */
export function expectedLocalDurationMs(
  snapshot: HybridFeatureSnapshot | null,
  classMedianMs?: number | null,
): number | null {
  if (
    snapshot?.probeTokPerSec !== null &&
    snapshot?.probeTokPerSec !== undefined &&
    snapshot.probeTokPerSec > 0 &&
    snapshot.budgeterContextTokens !== null &&
    snapshot.budgeterContextTokens !== undefined &&
    snapshot.budgeterContextTokens > 0
  ) {
    return Math.round((snapshot.budgeterContextTokens / snapshot.probeTokPerSec) * 1000);
  }
  if (classMedianMs !== null && classMedianMs !== undefined && Number.isFinite(classMedianMs) && classMedianMs > 0) {
    return Math.round(classMedianMs);
  }
  return null;
}

export interface DeadlineAwareDecision {
  applies: boolean;
  wouldCloudFirst: boolean;
  expectedLocalMs: number | null;
  deadlineMs: number | null;
  reasons: string[];
}

/** TI-26: дедлайн-осведомлённое облако-первым (только если ожидаемое локальное время превышает дедлайн). */
export function evaluateDeadlineAwareRouting(
  snapshot: HybridFeatureSnapshot | null,
  classMedianMs?: number | null,
): DeadlineAwareDecision {
  const deadlineMs = snapshot?.deadlineMs ?? null;
  const expectedLocalMs = expectedLocalDurationMs(snapshot, classMedianMs);
  if (deadlineMs === null || deadlineMs <= 0) {
    return { applies: false, wouldCloudFirst: false, expectedLocalMs, deadlineMs, reasons: ["no-deadline"] };
  }
  if (expectedLocalMs === null) {
    return { applies: false, wouldCloudFirst: false, expectedLocalMs, deadlineMs, reasons: ["no-duration-estimate"] };
  }
  const would = expectedLocalMs > deadlineMs;
  return {
    applies: true,
    wouldCloudFirst: would,
    expectedLocalMs,
    deadlineMs,
    reasons: [would ? "expected-local-exceeds-deadline" : "expected-local-fits-deadline"],
  };
}

/**
 * TI-30: выбор локальной модели по свободной VRAM. По умолчанию сравнивает
 * большую модель (patch/build, порог 12 ГиБ) с малой; при нехватке данных —
 * null (решение не меняется). Критерий пункта ждёт семантический вердикт
 * HYB-0.4, здесь — только механизм выбора.
 */
export function selectLocalModelByVram(input: {
  freeVramMb: number | null;
  taskClass: string;
  smallModel: string;
  largeModel: string;
  largeMinVramMb?: number;
}): { model: string; reason: string; applies: boolean } {
  const patched = /patch|build/.test(input.taskClass);
  if (!patched) return { model: input.smallModel, reason: "not-patch-or-build", applies: false };
  if (input.freeVramMb === null || !Number.isFinite(input.freeVramMb)) {
    return { model: input.smallModel, reason: "vram-unknown", applies: false };
  }
  const threshold = input.largeMinVramMb ?? 12 * 1024;
  if (input.freeVramMb >= threshold) {
    return { model: input.largeModel, reason: "free-vram-above-threshold", applies: true };
  }
  return { model: input.smallModel, reason: "free-vram-below-threshold", applies: false };
}

/** TI-32: стоимость при известном cache-read (те же формулы, что hybrid-usage). */
export function costWithCacheUsd(input: {
  tokensIn: number;
  cacheReadTokens?: number | null;
  inputPer1kUsd: number;
  cacheReadPer1kUsd?: number | null;
}): number | null {
  const { tokensIn, cacheReadTokens, inputPer1kUsd, cacheReadPer1kUsd } = input;
  if (!Number.isFinite(tokensIn) || tokensIn < 0 || !Number.isFinite(inputPer1kUsd) || inputPer1kUsd < 0) {
    return null;
  }
  if (
    cacheReadTokens !== null &&
    cacheReadTokens !== undefined &&
    cacheReadPer1kUsd !== null &&
    cacheReadPer1kUsd !== undefined
  ) {
    if (
      !Number.isFinite(cacheReadTokens) ||
      cacheReadTokens < 0 ||
      !Number.isFinite(cacheReadPer1kUsd) ||
      cacheReadPer1kUsd < 0
    ) {
      return null;
    }
    const fresh = Math.max(0, tokensIn - cacheReadTokens);
    return (fresh / 1000) * inputPer1kUsd + (Math.min(cacheReadTokens, tokensIn) / 1000) * cacheReadPer1kUsd;
  }
  return (tokensIn / 1000) * inputPer1kUsd;
}

export interface CacheAwareDecision {
  applies: boolean;
  wouldRouteCloud: boolean;
  cacheMark: string | null;
  reasons: string[];
}

/**
 * TI-32: длинный контекст + тёплый провайдеровый кэш → cloud в shadow.
 * Только механизм/метка: критерий пункта требует датированного повтора
 * (ST-77.1/HYB-0.6) без нового облачного расхода.
 */
export function evaluateCacheAwareRouting(input: {
  contextTokens: number | null;
  providerCacheMark: string | null;
  longContextTokens?: number;
}): CacheAwareDecision {
  const threshold = input.longContextTokens ?? 100000;
  if (input.contextTokens === null || input.contextTokens < threshold) {
    return {
      applies: false,
      wouldRouteCloud: false,
      cacheMark: input.providerCacheMark,
      reasons: ["context-not-long"],
    };
  }
  if (!input.providerCacheMark) {
    return { applies: false, wouldRouteCloud: false, cacheMark: null, reasons: ["no-provider-cache-mark"] };
  }
  return {
    applies: true,
    wouldRouteCloud: true,
    cacheMark: input.providerCacheMark,
    reasons: ["long-context-warm-cache"],
  };
}
