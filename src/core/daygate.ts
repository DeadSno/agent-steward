/**
 * ST-129.7: дневной gate и его бюджет.
 *
 * `test:daygate` раньше был цепочкой npm-скриптов без таймингов и без проверки
 * бюджета. Модуль хранит список сьютов и чистые функции подсчёта, чтобы бюджет
 * проверялся регрессионным тестом, а не только глазами в логе.
 */

export const DAYGATE_SUITES = ["validation", "workflows", "workspaces", "guards"] as const;

export type DaygateSuite = (typeof DAYGATE_SUITES)[number];

export const DEFAULT_DAYGATE_BUDGET_MS = 180_000;

export interface DaygateSuiteResult {
  suite: string;
  exitCode: number;
  durationMs: number;
}

export interface DaygateReport {
  budgetMs: number;
  totalDurationMs: number;
  passed: boolean;
  overBudget: boolean;
  suites: DaygateSuiteResult[];
}

/** Бюджет из аргумента/env: положительное целое или значение по умолчанию. */
export function resolveDaygateBudgetMs(value?: string | number | null): number {
  if (value === undefined || value === null || value === "") return DEFAULT_DAYGATE_BUDGET_MS;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_DAYGATE_BUDGET_MS;
  return Math.floor(parsed);
}

export function evaluateDaygateBudget(results: readonly DaygateSuiteResult[], budgetMs: number): DaygateReport {
  const totalDurationMs = results.reduce((sum, item) => sum + Math.max(0, item.durationMs), 0);
  return {
    budgetMs,
    totalDurationMs,
    passed: results.every((item) => item.exitCode === 0),
    overBudget: totalDurationMs > budgetMs,
    suites: results.map((item) => ({ ...item })),
  };
}

export function formatDaygateReport(report: DaygateReport): string {
  const lines = report.suites.map(
    (item) => `ST-129.7 daygate: ${item.suite} ${item.durationMs} ms (exit ${item.exitCode})`,
  );
  lines.push(`ST-129.7 daygate: итого ${report.totalDurationMs} ms, бюджет ${report.budgetMs} ms`);
  if (!report.passed) lines.push("ST-129.7 daygate: FAIL — один из сьютов упал");
  else if (report.overBudget) lines.push("ST-129.7 daygate: FAIL — бюджет превышен");
  else lines.push("ST-129.7 daygate: PASS — бюджет соблюдён");
  return lines.join("\n");
}

export function formatDaygateJson(report: DaygateReport): string {
  return JSON.stringify(report, null, 2);
}
