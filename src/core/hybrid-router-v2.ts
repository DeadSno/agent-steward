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
import type { HybridAttemptRecord } from "./hybrid-bench.js";
import { evaluateHybridPolicy, type HybridPolicy } from "./hybrid-policy.js";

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
 * Выборки локальных попыток из bench-записей: первая попытка руки
 * always-local на задачу (fallback — первая попытка производной руки router).
 * Производные router-записи HYB-0.2 не двоят выборку.
 */
export function collectHybridRouterV2Samples(records: readonly HybridAttemptRecord[]): HybridRouterV2Sample[] {
  const byTask = new Map<string, HybridAttemptRecord>();
  const sorted = [...records].sort((a, b) => a.attemptIndex - b.attemptIndex);
  for (const arm of ["always-local", "router"] as const) {
    for (const record of sorted) {
      if (record.arm !== arm || byTask.has(record.taskId)) {
        continue;
      }
      if (arm === "router" && record.attemptIndex !== 1) {
        continue;
      }
      byTask.set(record.taskId, record);
    }
  }
  return [...byTask.values()].map((record) => ({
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
      "Выборки — первая локальная попытка на задачу (рука always-local, fallback — первая попытка производной руки router); двойного учёта производных записей нет.",
      "Базлайн L2 — сглаженная first-pass ставка класса (k+1)/(n+2) в leave-one-out; предиктор добавляет документированные сдвиги по признакам снимка HYB-1.1 и применяется только при ≥3 выборках класса.",
      `Brier сравнивается на применимых выборках (${applicable.length}); знаменатели указаны в каждой строке. Ожидаемая стоимость предиктора не входит в вердикт этого этапа.`,
      "Enforce запрещён до выигрыша над базой в shadow и политики HYB-3.1 (HYB-1.3); kill-гейт HYB-0.2 не пройдён — применимость сужается до классов с доказанным выигрышем.",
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
// На текущих реальных данных гейт закрыт (см. HYBRID_ROUTER_V2_CURRENT_GATE),
// поэтому enforced остаётся false, а решения принимает только политика.
// Production-роутер (src/router.ts) не тронут: route() остаётся чистым L1–L3.

export interface HybridRouterV2GateRecord {
  shadowVerdict: "win" | "no-win" | "insufficient-data";
  killGatePassed: boolean;
}

/** Текущий гейт по реальным результатам HYB-1.2/HYB-0.2: активация запрещена. */
export const HYBRID_ROUTER_V2_CURRENT_GATE: HybridRouterV2GateRecord = Object.freeze({
  shadowVerdict: "insufficient-data",
  killGatePassed: false,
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
  const slot = input.canarySlot ?? null;
  if (slot !== null && slot >= canaryShare) {
    return {
      ...base,
      enforced: false,
      target: policyEval.target,
      canaryShare,
      approvalRequired: policyEval.approvalRequired,
      reasons: [
        `вне canary-доли политики (${slot} >= ${canaryShare}) — решение по политике без v2`,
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
