/**
 * CR-3: аналитика/приёмка — окна по ledger и snapshot приёмки §11 (EV-1.2, SC-1.1, ST-119.2).
 * Вынесено из src/index.ts дословно (тела не изменены); index.ts импортирует обратно.
 */
import { type AnalyticsRecord } from "./analytics.js";
import { tokenEfficiencyScore } from "./budget.js";
import { buildAcceptanceDataset, computeAcceptanceMetrics } from "./self-analysis.js";
import { listAllGateOutcomes } from "../db/runs-repo.js";
import type { VerificationCheck } from "./savings.js";
import { getHistoryForAnalytics } from "../db/history-repo.js";

/**
 * T-7.3: KPI токен-эффективности в general metrics (MCP и RPC).
 * Считаем по тому же 14-дневному окну, что и tool.blocked; fail-open:
 * пустая история даёт нули и score=0, без NaN/Infinity.
 */
export function withTokenEfficiency<T extends Record<string, unknown>>(
  metrics: T,
): T & {
  tokenEfficiency: ReturnType<typeof tokenEfficiencyScore>;
} {
  const efficiency = tokenEfficiencyScore(getHistoryForAnalytics(14));
  return { ...metrics, tokenEfficiency: efficiency };
}

/**
 * EV-1.2: метрики приёмки §11 и версионированный фикс-набор из ledger.
 *
 * Оба поля доступны в `get_analytics` и `self_analysis` без изменения схемы
 * инструментов. Ошибка чтения ledger НЕ ломает основной отчёт — вместо метрик
 * возвращается объект с `error` и причиной.
 */
export function buildAcceptanceSnapshot(records: readonly AnalyticsRecord[], windowDays: number, topLimit: number) {
  try {
    const from = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
    const rows = listAllGateOutcomes().filter((row) => row.createdAt >= from);
    return {
      metrics: computeAcceptanceMetrics({
        rows,
        history: records,
        days: windowDays,
      }),
      dataset: buildAcceptanceDataset(rows, { maxCases: topLimit }),
    };
  } catch (err) {
    return {
      metrics: null,
      dataset: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * SC-1.1: проверки (objective-гейты) из ledger за то же окно, что и аналитика.
 * Ошибка чтения ledger не ломает отчёт — возвращаем пустой список (cost = 0).
 */
export function verificationChecksForWindow(windowDays: number): VerificationCheck[] {
  try {
    const from = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
    return listAllGateOutcomes()
      .filter((row) => row.createdAt >= from && Boolean(row.gateHash))
      .map((row) => ({
        gate: String(row.gateHash ?? ""),
        prompt: String(row.promptHash ?? ""),
        inputs: {
          taskType: String(row.taskType ?? ""),
          executor: String(row.executor ?? ""),
        },
      }));
  } catch {
    return [];
  }
}

/**
 * ST-119.2: всплывающие подмены гейт-файлов за окно аналитики.
 * Читаем тот же ledger, что и SC-1.1; ошибка чтения не ломает отчёт.
 */
export function suspiciousPassesForWindow(windowDays: number) {
  try {
    const from = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
    const items = listAllGateOutcomes()
      .filter((row) => row.createdAt >= from && row.verdict === "suspicious-pass")
      .map((row) => ({
        runId: Number(row.runId) || 0,
        taskType: String(row.taskType ?? ""),
        gateType: String(row.gateType ?? ""),
        stepName: String(row.stepName ?? ""),
        evidencePath: String(row.evidencePath ?? ""),
        createdAt: row.createdAt,
      }));
    return { count: items.length, items };
  } catch {
    return { count: 0, items: [] };
  }
}
