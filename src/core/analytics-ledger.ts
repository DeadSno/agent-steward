/**
 * B-2: подготовка ledger-контекста для get_analytics.
 *
 * История очищается ретеншном, поэтому токены/стоимость для «saved$» берутся
 * из прочной пары runs + gate_outcomes, а не из history. Составление контекста
 * вынесено из src/index.ts, чтобы файл оставался разгруженным (ST-88.1).
 */
import { listAllGateOutcomes, listRuns } from "../db/runs-repo.js";
import type { AnalyticsRecord } from "./analytics.js";
import type { SavingsRecord } from "./savings.js";
import { buildLedgerConsistency, ledgerSavingsRecords } from "./savings-ledger.js";
import type { LedgerConsistencyReport } from "./savings-ledger.js";

export interface AnalyticsLedgerContext {
  savingsRecords: SavingsRecord[];
  ledgerConsistency: LedgerConsistencyReport;
}

/**
 * ST-43.3: id прогонов, где локальная модель деградировала до cloud/review.
 * Источник — тот же ledger gate_outcomes, что и проверки SC-1.1.
 */
export function escalatedRunIdsForWindow(windowDays: number): Set<number> {
  try {
    const from = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
    const ids = new Set<number>();
    for (const row of listAllGateOutcomes()) {
      if (row.createdAt < from) continue;
      const runId = Number(row.runId);
      if (!Number.isFinite(runId) || runId <= 0) continue;
      if (/escalat/i.test(String(row.routeReason ?? ""))) ids.add(runId);
    }
    return ids;
  } catch {
    return new Set<number>();
  }
}

/** Один вызов вместо ручной сборки ledger в getAnalyticsExecute. */
export function buildAnalyticsLedger(windowDays: number, history: readonly AnalyticsRecord[]): AnalyticsLedgerContext {
  const gates = listAllGateOutcomes();
  const runs = listRuns(undefined, 10_000);
  return {
    savingsRecords: ledgerSavingsRecords(runs, gates, { days: windowDays }),
    ledgerConsistency: buildLedgerConsistency({ runs, gates, history, days: windowDays }),
  };
}
