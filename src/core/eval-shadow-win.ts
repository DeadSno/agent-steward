/**
 * PROD-22: `eval shadow-win --distinct-tasks` — CLI-гейт HYB-1.6 на различных задачах.
 *
 * Shadow-оценка Router v2 (HYB-1.5) считала повторы одного корпуса отдельными
 * выборками и дала win, но enforce требует выигрыша именно на различных
 * задачах. Этот модуль поверх существующего `evaluateHybridRouterV2Shadow`:
 *
 * - схлопывает повторы до одной выборки на (класс, различную задачу) —
 *   различная задача = taskId bench-записи, а для prod-ledger — promptHash
 *   (иначе тип+шаг), НЕ outcomeKey: outcomeKey уникален у каждого прогона и
 *   превратил бы повторы в «различные задачи»;
 * - win засчитывается только если хотя бы один класс имеет ≥3 различных
 *   задач (порог HYB_ROUTER_V2_MIN_CLASS_SAMPLES по смыслу, но по distinct);
 *   иначе честно `insufficient-data`, а не win;
 * - слепой advisory-судья — отдельный score только по признакам снимка
 *   (gatePresent/modelResident/probeTokPerSec), исходы не читает и вердикт
 *   никогда не отменяет и не создаёт;
 * - отчёт датирован: generatedAt, окно выборок (from/to) и знаменатель
 *   (записи/выборки/различные задачи/применимые) всегда в артефакте;
 * - enforce Router v2 не включается никогда (`enforceRouterV2:false`).
 *
 * Сеть и платные вызовы отсутствуют: вход — записи попыток или ledger-строки.
 */
import { buildLedgerRouterV2Records, type LedgerRouterRow } from "./dataset-export.js";
import type { HybridAttemptRecord } from "./hybrid-bench.js";
import {
  collectHybridRouterV2Samples,
  evaluateHybridRouterV2Shadow,
  HYBRID_ROUTER_V2_MIN_CLASS_SAMPLES,
  type HybridRouterV2ClassRow,
  type HybridRouterV2ShadowReport,
} from "./hybrid-router-v2.js";
import type { HybridFeatureSnapshot } from "./hybrid-features.js";

export const EVAL_SHADOW_WIN_SCHEMA_VERSION = 1;
export const EVAL_SHADOW_WIN_FORMAT = "agent-steward.eval-shadow-win";
export const EVAL_SHADOW_WIN_MIN_DISTINCT_PER_CLASS = HYBRID_ROUTER_V2_MIN_CLASS_SAMPLES;

export type EvalShadowWinVerdict = "win" | "no-win" | "insufficient-data";

export interface EvalShadowWinClassRow {
  taskClass: string;
  records: number;
  samples: number;
  distinctTasks: number;
  distinctTaskIds: string[];
  duplicatesCollapsed: number;
  applicable: boolean;
  baselineBrier: number | null;
  predictorBrier: number | null;
  win: boolean;
}

export interface AdvisoryBlindJudgeScore {
  kind: "advisory-blind-judge";
  /** Судья не читает исходы (firstPass/verdict/gatePassed) — только признаки снимка. */
  blind: true;
  /** Advisory никогда не отменяет и не создаёт объективный вердикт. */
  affectsVerdict: false;
  scoredSamples: number;
  totalSamples: number;
  meanScore: number | null;
  minScore: number | null;
  maxScore: number | null;
}

export interface EvalShadowWinReport {
  schemaVersion: typeof EVAL_SHADOW_WIN_SCHEMA_VERSION;
  format: typeof EVAL_SHADOW_WIN_FORMAT;
  generatedAt: string;
  window: { from: string | null; to: string | null };
  distinctTasks: true;
  minDistinctPerClass: number;
  denominator: {
    records: number;
    samples: number;
    distinctTasks: number;
    applicableSamples: number;
    classes: number;
    applicableClasses: number;
  };
  classes: EvalShadowWinClassRow[];
  shadow: {
    verdict: HybridRouterV2ShadowReport["verdict"];
    samples: number;
    applicableSamples: number;
    cloudMeanCostUsd: number | null;
    classes: HybridRouterV2ClassRow[];
  };
  advisory: AdvisoryBlindJudgeScore;
  verdict: EvalShadowWinVerdict;
  ok: boolean;
  enforceRouterV2: false;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function sampleClass(record: HybridAttemptRecord): string {
  return record.features?.taskType ?? record.taskClass;
}

/**
 * Оставляет одну запись на (класс, различную задачу): самую раннюю попытку
 * руки always-local; router-рука attemptIndex=1 — только для задач без
 * локальной руки (та же логика, что у collectHybridRouterV2Samples).
 */
export function deduplicateDistinctTaskRecords(records: readonly HybridAttemptRecord[]): HybridAttemptRecord[] {
  const sorted = [...records].sort(
    (a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.attemptIndex - b.attemptIndex,
  );
  const kept: HybridAttemptRecord[] = [];
  const seenDistinct = new Set<string>();
  const tasksWithLocal = new Set<string>();
  for (const record of sorted) {
    if (record.arm !== "always-local") continue;
    tasksWithLocal.add(record.taskId);
    const key = `${sampleClass(record)}|${record.taskId}`;
    if (seenDistinct.has(key)) continue;
    seenDistinct.add(key);
    kept.push(record);
  }
  for (const record of sorted) {
    if (record.arm !== "router" || record.attemptIndex !== 1 || tasksWithLocal.has(record.taskId)) continue;
    const key = `${sampleClass(record)}|${record.taskId}`;
    if (seenDistinct.has(key)) continue;
    seenDistinct.add(key);
    kept.push(record);
  }
  kept.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.taskId.localeCompare(b.taskId));
  return kept;
}

/** Слепой advisory-судья: score 0..1 только по признакам снимка; null при пустом снимке. */
export function scoreAdvisoryBlind(features: HybridFeatureSnapshot | null): number | null {
  if (!features) return null;
  const signals: number[] = [];
  if (features.gatePresent !== null) signals.push(features.gatePresent ? 1 : 0);
  if (features.modelResident !== null) signals.push(features.modelResident ? 1 : 0);
  if (features.probeTokPerSec !== null) {
    signals.push(features.probeTokPerSec >= 20 ? 1 : features.probeTokPerSec < 5 ? 0 : 0.5);
  }
  if (signals.length === 0) return null;
  return round6(signals.reduce((sum, v) => sum + v, 0) / signals.length);
}

export function buildAdvisoryBlindScore(records: readonly HybridAttemptRecord[]): AdvisoryBlindJudgeScore {
  const samples = collectHybridRouterV2Samples(records);
  const scores = samples.map((s) => scoreAdvisoryBlind(s.features)).filter((v): v is number => v !== null);
  return {
    kind: "advisory-blind-judge",
    blind: true,
    affectsVerdict: false,
    scoredSamples: scores.length,
    totalSamples: samples.length,
    meanScore: scores.length > 0 ? round6(scores.reduce((s, v) => s + v, 0) / scores.length) : null,
    minScore: scores.length > 0 ? Math.min(...scores) : null,
    maxScore: scores.length > 0 ? Math.max(...scores) : null,
  };
}

/**
 * Ledger-адаптер: distinct-задача = promptHash (та же задача повторяется),
 * без него — taskType|stepName. outcomeKey/runId НЕ используются: они
 * уникальны на каждый прогон и маскировали бы повторы под «различные».
 */
export function buildLedgerShadowWinRecords(rows: readonly LedgerRouterRow[]): HybridAttemptRecord[] {
  const base = buildLedgerRouterV2Records(rows);
  return base.map((record, index) => {
    const row = rows[index];
    const promptHash = row?.promptHash?.trim() ?? "";
    const taskId = promptHash
      ? `prompt:${promptHash}`
      : `${row?.taskType?.trim() || record.taskClass}|${row?.stepName?.trim() || "unknown"}`;
    return { ...record, taskId };
  });
}

export function buildEvalShadowWinReport(input: {
  records: readonly HybridAttemptRecord[];
  generatedAt?: string;
  minDistinctPerClass?: number;
}): EvalShadowWinReport {
  const minDistinct = Math.max(1, Math.floor(input.minDistinctPerClass ?? EVAL_SHADOW_WIN_MIN_DISTINCT_PER_CLASS));
  const samples = collectHybridRouterV2Samples(input.records);
  const kept = deduplicateDistinctTaskRecords(input.records);
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const shadow = evaluateHybridRouterV2Shadow(kept, generatedAt);
  const advisory = buildAdvisoryBlindScore(kept);

  const byClass = new Map<string, { distinct: Set<string>; sampleCount: number }>();
  for (const sample of samples) {
    const entry = byClass.get(sample.taskClass) ?? { distinct: new Set<string>(), sampleCount: 0 };
    entry.distinct.add(sample.taskId);
    entry.sampleCount += 1;
    byClass.set(sample.taskClass, entry);
  }
  const recordCountByClass = new Map<string, number>();
  for (const record of input.records) {
    const cls = sampleClass(record);
    recordCountByClass.set(cls, (recordCountByClass.get(cls) ?? 0) + 1);
  }
  const shadowByClass = new Map(shadow.classes.map((c) => [c.taskClass, c]));
  const classes: EvalShadowWinClassRow[] = [...byClass.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([taskClass, entry]) => {
      const row = shadowByClass.get(taskClass);
      const keptInClass = kept.filter((r) => sampleClass(r) === taskClass).length;
      return {
        taskClass,
        records: recordCountByClass.get(taskClass) ?? 0,
        samples: entry.sampleCount,
        distinctTasks: entry.distinct.size,
        distinctTaskIds: [...entry.distinct].sort(),
        duplicatesCollapsed: entry.sampleCount - keptInClass,
        applicable: entry.distinct.size >= minDistinct,
        baselineBrier: row?.baselineBrier ?? null,
        predictorBrier: row?.predictorBrier ?? null,
        win: row?.win ?? false,
      };
    });

  const applicableClasses = classes.filter((c) => c.applicable);
  const distinctOverall = new Set(samples.map((s) => s.taskId)).size;
  const verdict: EvalShadowWinVerdict =
    applicableClasses.length === 0 || shadow.applicableSamples === 0 || shadow.verdict === "insufficient-data"
      ? "insufficient-data"
      : shadow.verdict === "win"
        ? "win"
        : "no-win";

  const dates = samples
    .map((s) => s.recordedAt)
    .filter((d) => typeof d === "string" && d !== "")
    .sort();
  return {
    schemaVersion: EVAL_SHADOW_WIN_SCHEMA_VERSION,
    format: EVAL_SHADOW_WIN_FORMAT,
    generatedAt,
    window: { from: dates[0] ?? null, to: dates[dates.length - 1] ?? null },
    distinctTasks: true,
    minDistinctPerClass: minDistinct,
    denominator: {
      records: input.records.length,
      samples: samples.length,
      distinctTasks: distinctOverall,
      applicableSamples: shadow.applicableSamples,
      classes: classes.length,
      applicableClasses: applicableClasses.length,
    },
    classes,
    shadow: {
      verdict: shadow.verdict,
      samples: shadow.samples,
      applicableSamples: shadow.applicableSamples,
      cloudMeanCostUsd: shadow.cloudMeanCostUsd,
      classes: shadow.classes,
    },
    advisory,
    verdict,
    ok: verdict === "win",
    enforceRouterV2: false,
  };
}

export function formatEvalShadowWinHuman(report: EvalShadowWinReport): string {
  const verdictText =
    report.verdict === "win"
      ? "win — shadow выигрывает на различных задачах"
      : report.verdict === "no-win"
        ? "no-win — shadow не выигрывает на различных задачах"
        : "insufficient-data — различных задач недостаточно (честно, не win)";
  return [
    `eval shadow-win (${report.generatedAt}): ${verdictText}`,
    `окно ${report.window.from ?? "—"}…${report.window.to ?? "—"}; записей ${report.denominator.records}, выборок ${report.denominator.samples}, различных задач ${report.denominator.distinctTasks}, применимых выборок ${report.denominator.applicableSamples}`,
    ...report.classes.map(
      (c) =>
        `${c.taskClass}: выборок ${c.samples}, различных задач ${c.distinctTasks}, схлопнуто повторов ${c.duplicatesCollapsed}, применим ${c.applicable ? "да" : "нет"}, Brier base/pred ${c.baselineBrier ?? "—"}/${c.predictorBrier ?? "—"}`,
    ),
    `advisory-blind-judge (не влияет на вердикт): оценено ${report.advisory.scoredSamples}/${report.advisory.totalSamples}, mean ${report.advisory.meanScore ?? "—"}`,
    "enforce Router v2 не включается автоматически",
  ].join("\n");
}
