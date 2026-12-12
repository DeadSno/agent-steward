/**
 * HYB-3.2: Pareto-отчёт weekly — расширение ST-121.4 (weekly-compounding)
 * на гибридный контур.
 *
 * weekly-compounding считает по steward-истории (history + gate_outcomes),
 * а Pareto-отчёт HYB-3.2 — по артефактам попыток hybrid-bench (HYB-0.1):
 * те же задачи в трёх руках дают контрфактику always-cloud. Неделя —
 * ISO-неделя UTC по recordedAt попытки. Паттерны ST-121.4 сохранены
 * (недельные срезы, null-honest первые попытки, методика рядом с числами),
 * но билдер отдельный: записи бенча не протаскиваются через формы истории.
 *
 *_retention_ — парное против always-cloud на тех же задачах; полная
 * стоимость включает double-pay эскалаций (локальная попытка + облачная);
 * неизвестная стоимость исключается из средних и видна счётчиками (HYB-0.3).
 */

import {
  buildHybridBenchReport,
  HYBRID_BENCH_SCHEMA_VERSION,
  type HybridArmSummary,
  type HybridAttemptRecord,
  type HybridBenchReport,
  type HybridClassSummary,
} from "./hybrid-bench.js";

export const HYBRID_PARETO_WEEKLY_FORMAT = "agent-steward.report.hybrid-pareto-weekly";
export const HYBRID_PARETO_WEEKLY_VERSION = "1.0";
export const HYBRID_PARETO_WEEKLY_SCHEMA_VERSION = HYBRID_BENCH_SCHEMA_VERSION;

/** ISO-ключ недели (YYYY-Www, UTC) по ISO-дате; null при невалидной дате. */
export function hybridIsoWeekKey(iso: string): string | null {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  const d = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export interface HybridParetoWeekSlice {
  week: string;
  records: number;
  tasks: number;
  arms: HybridArmSummary[];
  retentionVsAlwaysCloud: HybridBenchReport["retentionVsAlwaysCloud"];
  fullCostSavingVsAlwaysCloud: HybridBenchReport["fullCostSavingVsAlwaysCloud"];
  byClass: HybridClassSummary[];
}

export interface HybridParetoWeeklyReport {
  format: string;
  version: string;
  schemaVersion: string;
  generatedAt: string;
  totals: {
    records: number;
    weeks: number;
    invalidRecordedAt: number;
  };
  weeks: HybridParetoWeekSlice[];
  overall: HybridBenchReport;
  methodology: string[];
}

export interface HybridParetoWeeklyOptions {
  generatedAt?: string;
}

const METHODOLOGY: string[] = [
  "Неделя = ISO-неделя (UTC) по recordedAt попытки; записи с невалидной датой идут только в общий итог и считаются в invalidRecordedAt.",
  "Удержание — парное против always-cloud на тех же задачах (HYB-0.1); знаменатель всегда рядом с числом, малые выборки не интерпретируются как тренд.",
  "Полная стоимость включает double-pay эскалаций: рука router платит локальную попытку и облачную при эскалации; неизвестная стоимость исключается из средних и видна счётчиками, никогда не $0 (HYB-0.3).",
  "Контрфактическая оценка ≠ бухгалтерская цифра: always-cloud — моделируемый контрфакт по тем же задачам бенча, а не фактический расход продакшна.",
  "p50/p95 — время до принятого артефакта среди принятых исходов; null при нуле принятых или неизвестных длительностях.",
];

/** Собирает недельный Pareto-отчёт из сырых артефактов попыток HYB-0.1. */
export function buildHybridParetoWeeklyReport(
  records: readonly HybridAttemptRecord[],
  options: HybridParetoWeeklyOptions = {},
): HybridParetoWeeklyReport {
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const byWeek = new Map<string, HybridAttemptRecord[]>();
  let invalidRecordedAt = 0;
  for (const record of records) {
    const week = hybridIsoWeekKey(record.recordedAt);
    if (week === null) {
      invalidRecordedAt += 1;
      continue;
    }
    const bucket = byWeek.get(week);
    if (bucket) {
      bucket.push(record);
    } else {
      byWeek.set(week, [record]);
    }
  }
  const weeks: HybridParetoWeekSlice[] = [...byWeek.keys()].sort().map((week) => {
    const weekRecords = byWeek.get(week) ?? [];
    const report = buildHybridBenchReport(weekRecords, { generatedAt });
    return {
      week,
      records: weekRecords.length,
      tasks: new Set(weekRecords.map((r) => r.taskId)).size,
      arms: report.arms,
      retentionVsAlwaysCloud: report.retentionVsAlwaysCloud,
      fullCostSavingVsAlwaysCloud: report.fullCostSavingVsAlwaysCloud,
      byClass: report.byClass,
    };
  });
  return {
    format: HYBRID_PARETO_WEEKLY_FORMAT,
    version: HYBRID_PARETO_WEEKLY_VERSION,
    schemaVersion: HYBRID_PARETO_WEEKLY_SCHEMA_VERSION,
    generatedAt,
    totals: { records: records.length, weeks: weeks.length, invalidRecordedAt },
    weeks,
    overall: buildHybridBenchReport(records, { generatedAt }),
    methodology: [...METHODOLOGY],
  };
}

function fmtPct(value: number | null): string {
  return value === null ? "—" : `${Math.round(value * 100)}%`;
}

function fmtMs(value: number | null): string {
  return value === null ? "—" : `${Math.round(value)} мс`;
}

function fmtCost(value: number | null): string {
  return value === null ? "—" : `$${value.toFixed(4)}`;
}

function armRows(arms: readonly HybridArmSummary[]): string[] {
  return arms.map(
    (arm) =>
      `| ${arm.arm} | ${arm.accepted}/${arm.tasks} | ${fmtPct(arm.passRate)} | ${fmtPct(arm.firstPassRate)} | ${fmtCost(arm.avgFullCostUsd)} | ${fmtMs(arm.p50TimeToAcceptedMs)} | ${fmtMs(arm.p95TimeToAcceptedMs)} | ${arm.costUnknownAccepted} |`,
  );
}

/** Markdown-рендер недельного Pareto-отчёта (RU, методика рядом с числами). */
export function formatHybridParetoWeeklyMarkdown(report: HybridParetoWeeklyReport): string {
  const lines: string[] = [
    "# Pareto weekly (HYB-3.2)",
    "",
    `Сгенерировано: ${report.generatedAt}. Записей: ${report.totals.records}; недель: ${report.totals.weeks}; с невалидной датой: ${report.totals.invalidRecordedAt}.`,
    "",
    "> Контрфактическая оценка ≠ бухгалтерская цифра: удержание и экономия ниже — парное сравнение рук бенча по тем же задачам (HYB-0.1), а не фактический расход.",
    "",
    "## Общий итог",
    "",
    "| Рука | Принято/задач | Pass rate | First-pass | Полная стоимость | p50 | p95 | Unknown-cost принято |",
    "|---|---|---|---|---|---|---|---|",
    ...armRows(report.overall.arms),
    "",
    `- Удержание vs always-cloud: router — ${fmtPct(report.overall.retentionVsAlwaysCloud.router)}, always-local — ${fmtPct(report.overall.retentionVsAlwaysCloud.alwaysLocal)} (парных задач: ${report.overall.retentionVsAlwaysCloud.pairedTasks}, cloud принято: ${report.overall.retentionVsAlwaysCloud.cloudAccepted}/${report.overall.retentionVsAlwaysCloud.cloudTasks}).`,
    `- Экономия полной стоимости vs always-cloud: router — ${fmtPct(report.overall.fullCostSavingVsAlwaysCloud.router)}, always-local — ${fmtPct(report.overall.fullCostSavingVsAlwaysCloud.alwaysLocal)} (null — стоимость неизвестна, не ноль).`,
  ];
  if (report.overall.byClass.length > 0) {
    lines.push(
      "",
      "## По классам (общий итог)",
      "",
      "| Класс | Рука | Принято/задач | Pass rate | First-pass |",
      "|---|---|---|---|---|",
    );
    for (const row of report.overall.byClass) {
      lines.push(
        `| ${row.taskClass} | ${row.arm} | ${row.accepted}/${row.tasks} | ${fmtPct(row.passRate)} | ${fmtPct(row.firstPassRate)} |`,
      );
    }
  }
  for (const week of report.weeks) {
    lines.push(
      "",
      `## Неделя ${week.week}`,
      "",
      `Записей: ${week.records}; задач: ${week.tasks}. Удержание vs always-cloud: router — ${fmtPct(week.retentionVsAlwaysCloud.router)}, always-local — ${fmtPct(week.retentionVsAlwaysCloud.alwaysLocal)}. Экономия полной стоимости: router — ${fmtPct(week.fullCostSavingVsAlwaysCloud.router)}, always-local — ${fmtPct(week.fullCostSavingVsAlwaysCloud.alwaysLocal)}.`,
      "",
      "| Рука | Принято/задач | Pass rate | First-pass | Полная стоимость | p50 | p95 | Unknown-cost принято |",
      "|---|---|---|---|---|---|---|---|",
      ...armRows(week.arms),
    );
  }
  lines.push("", "## Методика", "");
  for (const note of report.methodology) {
    lines.push(`- ${note}`);
  }
  return `${lines.join("\n")}\n`;
}
