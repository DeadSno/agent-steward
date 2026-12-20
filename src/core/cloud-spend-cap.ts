/**
 * TI-29 (R5): денежный лимитер облачного расхода.
 *
 * Конфиг задаёт владелец (settings `cloud_spend_cap_v1`; по умолчанию
 * выключен — caps null). Проверка чистая: `evaluateCloudSpendCap` решает,
 * удерживать ли облачную ногу; расход считается по ledger `gate_outcomes`
 * за скользящие 7/30 суток только по строкам с известным costUsd.
 * Никакого авто-повышения лимита: при достижении cap — hold (review/очередь
 * владельца), алерты на 80% и 100%.
 */
import { getSetting, setSetting } from "../db/settings-repo.js";
import type { LedgerRouterRow } from "./dataset-export.js";

export const CLOUD_SPEND_CAP_SETTING_KEY = "cloud_spend_cap_v1";

export interface CloudSpendCapConfig {
  weeklyUsdCap: number | null;
  monthlyUsdCap: number | null;
}

export interface CloudSpendCapEvaluation {
  enabled: boolean;
  holdCloud: boolean;
  spentWeekUsd: number;
  spentMonthUsd: number;
  weeklyCap: number | null;
  monthlyCap: number | null;
  alert80: boolean;
  alert100: boolean;
  reasons: string[];
}

export const DEFAULT_CLOUD_SPEND_CAP: CloudSpendCapConfig = Object.freeze({
  weeklyUsdCap: null,
  monthlyUsdCap: null,
});

function cleanCap(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error("TI-29: cap должен быть числом ≥0 или null.");
  return n;
}

export function normalizeCloudSpendCap(raw: Partial<CloudSpendCapConfig> | null | undefined): CloudSpendCapConfig {
  if (!raw) return { ...DEFAULT_CLOUD_SPEND_CAP };
  return {
    weeklyUsdCap: cleanCap(raw.weeklyUsdCap),
    monthlyUsdCap: cleanCap(raw.monthlyUsdCap),
  };
}

/** Конфиг владельца из settings; битые значения не блокируют маршруты (fail-soft в null-ы через normalize при валидных). */
export function getCloudSpendCapConfig(): CloudSpendCapConfig {
  try {
    const raw = getSetting<Partial<CloudSpendCapConfig> | null>(CLOUD_SPEND_CAP_SETTING_KEY, null);
    return normalizeCloudSpendCap(raw);
  } catch {
    return { ...DEFAULT_CLOUD_SPEND_CAP };
  }
}

export function setCloudSpendCapConfig(config: Partial<CloudSpendCapConfig>): CloudSpendCapConfig {
  const normalized = normalizeCloudSpendCap(config);
  setSetting(CLOUD_SPEND_CAP_SETTING_KEY, normalized);
  return normalized;
}

export function clearCloudSpendCapConfig(): CloudSpendCapConfig {
  setSetting(CLOUD_SPEND_CAP_SETTING_KEY, { ...DEFAULT_CLOUD_SPEND_CAP });
  return { ...DEFAULT_CLOUD_SPEND_CAP };
}

const DAY_MS = 24 * 60 * 60 * 1000;

function isCloudRow(row: LedgerRouterRow): boolean {
  return row.executor === "cloud" || (row.routeReason ?? "").includes("escalated-to:cloud");
}

/** TI-29: сумма известного облачного расхода ledger за скользящие окна. */
export function sumCloudSpendUsd(
  rows: readonly LedgerRouterRow[],
  now: Date = new Date(),
): { spentWeekUsd: number; spentMonthUsd: number; knownWeek: number; knownMonth: number } {
  const weekStart = now.getTime() - 7 * DAY_MS;
  const monthStart = now.getTime() - 30 * DAY_MS;
  let spentWeekUsd = 0;
  let spentMonthUsd = 0;
  let knownWeek = 0;
  let knownMonth = 0;
  for (const row of rows) {
    if (!isCloudRow(row)) continue;
    if (typeof row.costUsd !== "number" || !Number.isFinite(row.costUsd)) continue;
    const t = Date.parse(row.createdAt ?? "");
    if (Number.isNaN(t)) continue;
    if (t >= monthStart) {
      spentMonthUsd += row.costUsd;
      knownMonth++;
    }
    if (t >= weekStart) {
      spentWeekUsd += row.costUsd;
      knownWeek++;
    }
  }
  const round = (v: number): number => Math.round(v * 1e6) / 1e6;
  return { spentWeekUsd: round(spentWeekUsd), spentMonthUsd: round(spentMonthUsd), knownWeek, knownMonth };
}

/**
 * TI-29: при достижении любого cap облачная нога удерживается.
 * `estimatedCostUsd` — опциональная оценка предстоящей ноги; она не нужна
 * для cap-проверки уже накопленного расхода, но учитывается при задании.
 */
export function evaluateCloudSpendCap(input: {
  config: CloudSpendCapConfig;
  spentWeekUsd: number;
  spentMonthUsd: number;
  estimatedCostUsd?: number | null;
}): CloudSpendCapEvaluation {
  const config = normalizeCloudSpendCap(input.config);
  const est =
    typeof input.estimatedCostUsd === "number" && Number.isFinite(input.estimatedCostUsd) ? input.estimatedCostUsd : 0;
  const weekTotal = input.spentWeekUsd + est;
  const monthTotal = input.spentMonthUsd + est;
  const reasons: string[] = [];
  let holdCloud = false;
  let alert100 = false;
  let alert80 = false;
  const check = (total: number, cap: number | null, label: string): void => {
    if (cap === null) return;
    if (total >= cap) {
      holdCloud = true;
      alert100 = true;
      reasons.push(`${label}-cap-reached`);
    } else if (cap > 0 && total >= 0.8 * cap) {
      alert80 = true;
      reasons.push(`${label}-at-80pct`);
    }
  };
  check(weekTotal, config.weeklyUsdCap, "weekly");
  check(monthTotal, config.monthlyUsdCap, "monthly");
  if (config.weeklyUsdCap === null && config.monthlyUsdCap === null) reasons.push("no-cap-configured");
  return {
    enabled: config.weeklyUsdCap !== null || config.monthlyUsdCap !== null,
    holdCloud,
    spentWeekUsd: input.spentWeekUsd,
    spentMonthUsd: input.spentMonthUsd,
    weeklyCap: config.weeklyUsdCap,
    monthlyCap: config.monthlyUsdCap,
    alert80,
    alert100,
    reasons,
  };
}
