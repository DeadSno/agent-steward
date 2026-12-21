/**
 * TI-29 (R5) + PROD-20: денежный лимитер облачного расхода.
 *
 * Конфиг задаёт владелец (settings `cloud_spend_cap_v1`; по умолчанию
 * выключен — caps null). Проверка чистая: `evaluateCloudSpendCap` решает,
 * удерживать ли облачную ногу; расход считается по ledger `gate_outcomes`
 * за скользящие 7/30 суток только по строкам с известным costUsd.
 * Никакого авто-повышения лимита: при достижении cap — hold (review/очередь
 * владельца), алерты на 80% и 100%.
 *
 * PROD-20: строки cloud без известной стоимости больше не приравниваются к
 * нулю молча. `sumCloudSpendUsd` считает известные/неизвестные строки и долю
 * unknown за каждое окно; при доле выше `unknownShareMax` (по умолчанию 0.2)
 * облачная нога удерживается с причиной `cloud-cost-unknown:<share>`.
 * Явный `unknownShareMax: null` — opt-out в старое поведение «игнорировать
 * строки без стоимости»; без включённого cap проверка unknown не работает.
 */
import { getSetting, setSetting } from "../db/settings-repo.js";
import type { LedgerRouterRow } from "./dataset-export.js";

export const CLOUD_SPEND_CAP_SETTING_KEY = "cloud_spend_cap_v1";

export interface CloudSpendCapConfig {
  weeklyUsdCap: number | null;
  monthlyUsdCap: number | null;
  /** PROD-20: допустимая доля cloud-строк без цены (0..1); null = явно игнорировать. */
  unknownShareMax: number | null;
}

export interface CloudSpendCapEvaluation {
  enabled: boolean;
  holdCloud: boolean;
  /** PROD-20: удержание вызвано неизвестной стоимостью, а не достижением cap. */
  holdUnknown: boolean;
  spentWeekUsd: number;
  spentMonthUsd: number;
  weeklyCap: number | null;
  monthlyCap: number | null;
  alert80: boolean;
  alert100: boolean;
  alertUnknown: boolean;
  unknownShare: number;
  unknownShareMax: number | null;
  knownWeek: number;
  knownMonth: number;
  unknownWeek: number;
  unknownMonth: number;
  totalWeek: number;
  totalMonth: number;
  reasons: string[];
}

export interface CloudSpendSummary {
  spentWeekUsd: number;
  spentMonthUsd: number;
  knownWeek: number;
  knownMonth: number;
  unknownWeek: number;
  unknownMonth: number;
  totalWeek: number;
  totalMonth: number;
  unknownShareWeek: number;
  unknownShareMonth: number;
}

export const DEFAULT_CLOUD_SPEND_CAP: CloudSpendCapConfig = Object.freeze({
  weeklyUsdCap: null,
  monthlyUsdCap: null,
  unknownShareMax: 0.2,
});

function cleanCap(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error("TI-29: cap должен быть числом ≥0 или null.");
  return n;
}

function cleanUnknownShareMax(value: unknown): number | null {
  if (value === null) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new Error("PROD-20: unknownShareMax должен быть числом 0..1 или null.");
  }
  return n;
}

export function normalizeCloudSpendCap(raw: Partial<CloudSpendCapConfig> | null | undefined): CloudSpendCapConfig {
  if (!raw) return { ...DEFAULT_CLOUD_SPEND_CAP };
  return {
    weeklyUsdCap: raw.weeklyUsdCap === undefined ? DEFAULT_CLOUD_SPEND_CAP.weeklyUsdCap : cleanCap(raw.weeklyUsdCap),
    monthlyUsdCap:
      raw.monthlyUsdCap === undefined ? DEFAULT_CLOUD_SPEND_CAP.monthlyUsdCap : cleanCap(raw.monthlyUsdCap),
    unknownShareMax:
      raw.unknownShareMax === undefined
        ? DEFAULT_CLOUD_SPEND_CAP.unknownShareMax
        : cleanUnknownShareMax(raw.unknownShareMax),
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

const round = (value: number): number => Math.round(value * 1e6) / 1e6;
const roundShare = (value: number): number => Math.round(value * 1e3) / 1e3;

/**
 * PROD-20: сумма известного облачного расхода и счётчики известных/неизвестных
 * строк ledger за скользящие окна. Строки без валидной даты не попадают ни в
 * одно окно (как и раньше) — неизвестной считается только строка внутри окна.
 */
export function sumCloudSpendUsd(rows: readonly LedgerRouterRow[], now: Date = new Date()): CloudSpendSummary {
  const weekStart = now.getTime() - 7 * DAY_MS;
  const monthStart = now.getTime() - 30 * DAY_MS;
  let spentWeekUsd = 0;
  let spentMonthUsd = 0;
  let knownWeek = 0;
  let knownMonth = 0;
  let unknownWeek = 0;
  let unknownMonth = 0;
  let totalWeek = 0;
  let totalMonth = 0;
  for (const row of rows) {
    if (!isCloudRow(row)) continue;
    const t = Date.parse(row.createdAt ?? "");
    if (Number.isNaN(t)) continue;
    const inMonth = t >= monthStart;
    const inWeek = t >= weekStart;
    if (!inMonth && !inWeek) continue;
    const cost = row.costUsd;
    if (inMonth) {
      totalMonth++;
      if (typeof cost === "number" && Number.isFinite(cost)) {
        spentMonthUsd += cost;
        knownMonth++;
      } else unknownMonth++;
    }
    if (inWeek) {
      totalWeek++;
      if (typeof cost === "number" && Number.isFinite(cost)) {
        spentWeekUsd += cost;
        knownWeek++;
      } else unknownWeek++;
    }
  }
  return {
    spentWeekUsd: round(spentWeekUsd),
    spentMonthUsd: round(spentMonthUsd),
    knownWeek,
    knownMonth,
    unknownWeek,
    unknownMonth,
    totalWeek,
    totalMonth,
    unknownShareWeek: totalWeek > 0 ? roundShare(unknownWeek / totalWeek) : 0,
    unknownShareMonth: totalMonth > 0 ? roundShare(unknownMonth / totalMonth) : 0,
  };
}

/**
 * TI-29 + PROD-20: при достижении любого cap облачная нога удерживается;
 * при доле cloud-строк без известной стоимости выше `unknownShareMax` —
 * тоже (причина `cloud-cost-unknown`). `estimatedCostUsd` — опциональная
 * оценка предстоящей ноги; она не нужна для проверки накопленного расхода.
 */
export function evaluateCloudSpendCap(
  input: {
    config: CloudSpendCapConfig;
    spentWeekUsd: number;
    spentMonthUsd: number;
    estimatedCostUsd?: number | null;
  } & Partial<
    Pick<CloudSpendSummary, "knownWeek" | "knownMonth" | "unknownWeek" | "unknownMonth" | "totalWeek" | "totalMonth">
  >,
): CloudSpendCapEvaluation {
  const config = normalizeCloudSpendCap(input.config);
  const est =
    typeof input.estimatedCostUsd === "number" && Number.isFinite(input.estimatedCostUsd) ? input.estimatedCostUsd : 0;
  const weekTotal = input.spentWeekUsd + est;
  const monthTotal = input.spentMonthUsd + est;
  const knownWeek = Math.max(0, Math.floor(input.knownWeek ?? 0));
  const knownMonth = Math.max(0, Math.floor(input.knownMonth ?? 0));
  const unknownWeek = Math.max(0, Math.floor(input.unknownWeek ?? 0));
  const unknownMonth = Math.max(0, Math.floor(input.unknownMonth ?? 0));
  const totalWeek = Math.max(0, Math.floor(input.totalWeek ?? 0));
  const totalMonth = Math.max(0, Math.floor(input.totalMonth ?? 0));
  const unknownShare = Math.max(
    totalWeek > 0 ? unknownWeek / totalWeek : 0,
    totalMonth > 0 ? unknownMonth / totalMonth : 0,
  );
  const enabled = config.weeklyUsdCap !== null || config.monthlyUsdCap !== null;
  const reasons: string[] = [];
  let holdCloud = false;
  let alert100 = false;
  let alert80 = false;
  let holdUnknown = false;
  let alertUnknown = false;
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
  if (enabled && config.unknownShareMax !== null && unknownShare > config.unknownShareMax) {
    holdCloud = true;
    holdUnknown = true;
    alertUnknown = true;
    reasons.push(`cloud-cost-unknown:${roundShare(unknownShare)}`);
  }
  if (!enabled) reasons.push("no-cap-configured");
  return {
    enabled,
    holdCloud,
    holdUnknown,
    spentWeekUsd: input.spentWeekUsd,
    spentMonthUsd: input.spentMonthUsd,
    weeklyCap: config.weeklyUsdCap,
    monthlyCap: config.monthlyUsdCap,
    alert80,
    alert100,
    alertUnknown,
    unknownShare: roundShare(unknownShare),
    unknownShareMax: config.unknownShareMax,
    knownWeek,
    knownMonth,
    unknownWeek,
    unknownMonth,
    totalWeek,
    totalMonth,
    reasons,
  };
}
