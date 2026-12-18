/**
 * ST-121.4: еженедельный отчёт о компаундинге локальной модели.
 *
 * Временные ряды (по ISO-неделям, UTC): local success rate, first_pass_rate на
 * объективных гейтах, доля эскалаций и оценка сэкономленных долларов. Модуль
 * чистый: получает уже загруженные строки истории и gate_outcomes.
 *
 * QVER-33-3: first_pass_rate не выводится из отсутствующего признака. В
 * знаменатель попадают только объективные гейты с явным firstPass; если
 * таких нет, поле равно null (не 0).
 */
import { classifyExecutionPlace } from "./analytics.js";
import { computeSavings, SAVINGS_METHODOLOGY_URL, type SavingsRecord, type VerificationCheck } from "./savings.js";
import { buildLedgerConsistency, ledgerSavingsRecords, type LedgerConsistencyReport } from "./savings-ledger.js";
import { WEEKLY_EVAL_FIRST_PASS_FLOOR, acceptanceRate, isObjectiveGateOutcome } from "./self-analysis.js";
import { applyCanaryGateToPolicy, HYBRID_TIER_EXPLORE_SHARE, type HybridPolicy } from "./hybrid-policy.js";
import { normalizeTaskType } from "./router/rules.js";

export { applyCanaryGateToPolicy };

export const WEEKLY_COMPOUNDING_FORMAT = "agent-steward.report.weekly-compounding";
export const WEEKLY_COMPOUNDING_VERSION = "1.0";
export const WEEKLY_COMPOUNDING_DEFAULT_WEEKS = 8;
export const WEEKLY_COMPOUNDING_MAX_WEEKS = 52;
/** HYB-4.1: базовая canary-доля = balanced tier 5%; расширение — до quality 10%. */
export const WEEKLY_CANARY_BASELINE_SHARE = HYBRID_TIER_EXPLORE_SHARE.balanced;
export const WEEKLY_CANARY_EXPANDED_SHARE = HYBRID_TIER_EXPLORE_SHARE.quality;
export const WEEKLY_CANARY_MIN_WEEKS = 2;
export const WEEKLY_CANARY_MIN_SIGNALS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Строка истории, нужная отчёту. */
export interface WeeklyHistoryRow {
  id?: number | null;
  taskName: string;
  status: string;
  startedAt: string;
  finishedAt?: string | null;
  durationMs?: number | null;
  tokens?: number | null;
  costUsd?: number | null;
  model?: string | null;
  escalated?: boolean | null;
}

/** Строка `runs`, нужная для оценки по прочному ledger-у (B-2). */
export interface WeeklyRunRow {
  id: string;
  taskName?: string | null;
  status?: string | null;
  startedAt?: string | null;
}

/** Строка ledger-а, нужная отчёту. */
export interface WeeklyGateRow {
  outcomeKey: string;
  runId?: string | null;
  stepName?: string | null;
  taskType?: string | null;
  executor?: string | null;
  routeSource?: string | null;
  routeReason?: string | null;
  verdict: string;
  gateHash?: string | null;
  promptHash?: string | null;
  modelVersion?: string | null;
  firstPass?: number | boolean | null;
  attemptsToPass?: number;
  /** B-1/B-2: токены и стоимость гейта — источник «saved$» после чистки истории. */
  tokens?: number | null;
  costUsd?: number | null;
  createdAt: string;
}

export interface WeeklyCompoundingInput {
  history: readonly WeeklyHistoryRow[];
  gateOutcomes: readonly WeeklyGateRow[];
  /** B-2: строки runs для связки гейтов с датой/статусом/задачей. */
  runs?: readonly WeeklyRunRow[];
  /** Сколько недель показать, включая текущую; по умолчанию 8. */
  weeks?: number;
  now?: Date;
  referenceCostPer1kTokensUsd?: number;
  /** WAVE-2f п.4a: цена одной уникальной верификации, USD (дефолт savings — 0.002). */
  verificationCostPerCheckUsd?: number;
  /** WAVE-2f п.4a: размер кэша верификаций (дефолт savings — 256). */
  verificationCacheMaxEntries?: number;
  /**
   * HYB-4.1: явный список спорных классов (полоса review capability map).
   * Если передан, canary-гейт считает сигналы только по этим классам
   * (пустой список → сигналов нет, hold). Без поля — прежний fallback по всем
   * классам для обратной совместимости.
   */
  disputedClasses?: readonly string[];
  /** HYB-4.1: политика для автоматической проводки canary-гейта в отчёт. */
  policy?: HybridPolicy | null;
}

/** Одна неделя временного ряда. */
export interface WeeklyCompoundingPoint {
  week: string;
  start: string;
  end: string;
  runs: number;
  localRuns: number;
  cloudRuns: number;
  /** Доля успешных локальных прогонов; null, если локальных прогонов нет. */
  localSuccessRate: number | null;
  /** first_pass_rate только по объективным гейтам с явным признаком; null если нет данных. */
  firstPassRate: number | null;
  firstPassSignals: number;
  /** HYB-4.1: first_pass_rate только по спорным классам (полоса review). */
  disputedFirstPassRate: number | null;
  disputedFirstPassSignals: number;
  objectiveGates: number;
  escalations: number;
  escalationRate: number | null;
  tokens: number;
  tokensPerSecond: number | null;
  savedUsd: number;
  spentUsd: number;
  netEconomyUsd: number;
  /** WAVE-2f п.4a: стоимость верификаций недели (уникальные проверки × цена), USD. */
  verificationCostUsd: number;
  /** WAVE-2f п.4a: хиты кэша верификаций недели (дубли gate+prompt+inputs). */
  verificationCacheHits: number;
  /** WAVE-2f п.4a: миссы кэша верификаций недели (уникальные проверки). */
  verificationCacheMisses: number;
  /** WAVE-2f п.4a: уникальных верификаций недели в кэше. */
  verificationCacheUnique: number;
}

/** Изменение между соседними неделями; null, если база отсутствует. */
export interface WeeklyCompoundingDelta {
  week: string;
  previousWeek: string;
  localSuccessRateDelta: number | null;
  firstPassRateDelta: number | null;
  savedUsdDelta: number | null;
}

/** HYB-4.1: вердикт weekly-гейта расширения explore-canary. */
export type WeeklyCanaryAction = "expand" | "hold" | "rollback";

export interface WeeklyCanaryGateDecision {
  action: WeeklyCanaryAction;
  /** Текущая доля canary (balanced tier), доля спорных маршрутов. */
  baselineShare: number;
  /** Рекомендуемая доля: expand → expandedShare, rollback → 0, hold → baseline. */
  recommendedShare: number;
  expandedShare: number;
  floor: number;
  minWeeks: number;
  minSignals: number;
  weeksWithData: number;
  firstPassSignals: number;
  latestWeek: string | null;
  latestFirstPassRate: number | null;
  trend: "up" | "down" | "flat" | "insufficient-data";
  /** HYB-4.1: гейт ограничен явным списком спорных классов. */
  disputedOnly: boolean;
  /** HYB-4.1: нормализованный отсортированный список спорных классов. */
  disputedClasses: string[];
  reasons: string[];
}

/** Точка, достаточная canary-гейту (полные точки отчёта и легаси-фикстуры). */
export interface WeeklyCanaryPoint {
  week: string;
  firstPassRate: number | null;
  firstPassSignals: number;
  disputedFirstPassRate?: number | null;
  disputedFirstPassSignals?: number;
}

export interface WeeklyCanaryGateOptions {
  baselineShare?: number;
  expandedShare?: number;
  floor?: number;
  minWeeks?: number;
  minSignals?: number;
  /** HYB-4.1: считать только спорные классы (disputedFirstPass* поля точек). */
  disputedOnly?: boolean;
  disputedClasses?: readonly string[];
}

export interface WeeklyCompoundingReport {
  kind: "weekly-compounding";
  format: typeof WEEKLY_COMPOUNDING_FORMAT;
  version: typeof WEEKLY_COMPOUNDING_VERSION;
  generatedAt: string;
  timezone: "UTC";
  source: "history + gate_outcomes.ledger";
  /** B-2: сколько строк каждого источника попало в окно и откуда взяты деньги. */
  sources: {
    history: number;
    runs: number;
    gateOutcomes: number;
    savings: "history" | "gate_outcomes.ledger";
    ledgerConsistency?: LedgerConsistencyReport;
  };
  methodologyUrl: string;
  referenceCostPer1kTokensUsd: number;
  weeks: number;
  points: WeeklyCompoundingPoint[];
  deltas: WeeklyCompoundingDelta[];
  totals: {
    runs: number;
    localRuns: number;
    savedUsd: number;
    spentUsd: number;
    netEconomyUsd: number;
    escalations: number;
    objectiveGates: number;
    firstPassSignals: number;
    verificationCostUsd: number;
    verificationCacheHits: number;
    verificationCacheMisses: number;
    verificationCacheUnique: number;
  };
  /** Направление тренда по неделям с данными. */
  trend: {
    localSuccessRate: "up" | "down" | "flat" | "insufficient-data";
    firstPassRate: "up" | "down" | "flat" | "insufficient-data";
    savedUsd: "up" | "down" | "flat" | "insufficient-data";
  };
  /** HYB-4.1: weekly first-pass trend как гейт расширения canary. */
  canaryGate: WeeklyCanaryGateDecision;
  /** HYB-4.1: политика с применённым canary-гейтом (если input.policy задана). */
  canaryPolicy?: HybridPolicy;
  warnings: string[];
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function isEscalation(row: WeeklyGateRow): boolean {
  return row.executor === "cloud" || (typeof row.routeReason === "string" && /escalat/i.test(row.routeReason));
}

function isLocalRow(row: WeeklyGateRow | WeeklyHistoryRow): boolean {
  const model = "modelVersion" in row ? row.modelVersion : "model" in row ? (row.model ?? null) : null;
  const executor = "executor" in row ? row.executor : null;
  if (typeof executor === "string" && executor.length > 0) return executor === "local";
  return classifyExecutionPlace({ model: model ?? null } as never) === "local";
}

function isoWeekInfo(date: Date): { key: string; monday: number } {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const monday = day.getTime() - ((day.getUTCDay() + 6) % 7) * DAY_MS;
  const thursday = new Date(monday + 3 * DAY_MS);
  const year = thursday.getUTCFullYear();
  const yearStart = Date.UTC(year, 0, 1);
  const week = Math.ceil(((thursday.getTime() - yearStart) / DAY_MS + 1) / 7);
  return { key: `${year}-W${String(week).padStart(2, "0")}`, monday };
}

function slope(pairs: number[]): "up" | "down" | "flat" | "insufficient-data" {
  const usable = pairs.filter(Number.isFinite);
  if (usable.length < 2) return "insufficient-data";
  const last = usable[usable.length - 1];
  const first = usable[0];
  if (last > first + 1e-9) return "up";
  if (last < first - 1e-9) return "down";
  return "flat";
}

function clampShare(value: unknown, fallback: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(1, Math.max(0, number));
}

/**
 * HYB-4.1: weekly-тренд first-pass как гейт расширения canary.
 *
 * Работает только по точкам, где first_pass_rate посчитан по объективным
 * гейтам с явным firstPass (flake/infra не входят в сигналы — см.
 * isObjectiveGateOutcome). Недостаток недель/сигналов → hold; последняя
 * неделя ниже пола → rollback (доля 0); стабильный/растущий тренд выше пола →
 * expand до quality-tier 10%. Null не трактуется как провал.
 */
export function evaluateWeeklyCanaryGate(
  points: readonly WeeklyCanaryPoint[],
  options: WeeklyCanaryGateOptions = {},
): WeeklyCanaryGateDecision {
  const baselineShare = clampShare(options.baselineShare, WEEKLY_CANARY_BASELINE_SHARE);
  const expandedShare = Math.max(baselineShare, clampShare(options.expandedShare, WEEKLY_CANARY_EXPANDED_SHARE));
  const floor = clampShare(options.floor, WEEKLY_EVAL_FIRST_PASS_FLOOR);
  const minWeeks = Math.max(1, Math.floor(Number(options.minWeeks ?? WEEKLY_CANARY_MIN_WEEKS) || 0));
  const minSignals = Math.max(1, Math.floor(Number(options.minSignals ?? WEEKLY_CANARY_MIN_SIGNALS) || 0));
  const disputedOnly = options.disputedOnly === true;
  const disputedClasses = [
    ...new Set(
      (options.disputedClasses ?? [])
        .map((value) => normalizeTaskType(String(value)))
        .filter((value) => value.length > 0),
    ),
  ].sort();
  const usable: { week: string; rate: number; signals: number }[] = [];
  for (const point of points) {
    // Полные точки отчёта всегда несут disputed*-поля; синтетические
    // легаси-точки без них падают обратно на общие firstPass* (совместимость).
    const rate = point.disputedFirstPassRate !== undefined ? point.disputedFirstPassRate : point.firstPassRate;
    const signals =
      point.disputedFirstPassSignals !== undefined ? point.disputedFirstPassSignals : point.firstPassSignals;
    if (rate !== null && rate !== undefined && Number.isFinite(rate) && signals > 0) {
      usable.push({ week: point.week, rate, signals });
    }
  }
  const latest = usable.length > 0 ? usable[usable.length - 1] : null;
  const latestFirstPassRate = latest?.rate ?? null;
  const trend = slope(usable.map((entry) => entry.rate));
  const firstPassSignals = usable.reduce((sum, entry) => sum + entry.signals, 0);
  const reasons: string[] = [];
  if (disputedOnly) {
    reasons.push(
      disputedClasses.length > 0
        ? `учитываются только спорные классы: ${disputedClasses.join(", ")}`
        : "список спорных классов пуст — сигналов для canary нет",
    );
  }
  let action: WeeklyCanaryAction = "hold";
  let recommendedShare = baselineShare;

  if (!latest || latestFirstPassRate === null || firstPassSignals === 0) {
    reasons.push("недостаточно данных: нет недель с first_pass_rate по объективным гейтам");
  } else if (latestFirstPassRate < floor) {
    action = "rollback";
    recommendedShare = 0;
    reasons.push(
      `последняя неделя ${latest.week}: first_pass_rate ${latestFirstPassRate} ниже пола ${floor} — canary сворачивается`,
    );
  } else if (usable.length < minWeeks) {
    reasons.push(`недель с данными ${usable.length} < ${minWeeks} — расширение отложено`);
  } else if (firstPassSignals < minSignals) {
    reasons.push(`сигналов firstPass ${firstPassSignals} < ${minSignals} — расширение отложено`);
  } else if (trend === "down") {
    reasons.push("тренд first_pass_rate снижается — расширение отложено");
  } else {
    action = "expand";
    recommendedShare = expandedShare;
    reasons.push(
      `first_pass_rate ${latestFirstPassRate} >= пола ${floor}, тренд ${trend}, сигналов ${firstPassSignals} — canary расширяется`,
    );
  }

  return {
    action,
    baselineShare,
    recommendedShare,
    expandedShare,
    floor,
    minWeeks,
    minSignals,
    weeksWithData: usable.length,
    firstPassSignals,
    latestWeek: latest?.week ?? null,
    latestFirstPassRate,
    trend,
    disputedOnly,
    disputedClasses,
    reasons,
  };
}

/** Собирает недельные ряды из истории и ledger-а. */
export function buildWeeklyCompounding(input: WeeklyCompoundingInput): WeeklyCompoundingReport {
  const now = input.now ?? new Date();
  const weeks = Math.min(
    WEEKLY_COMPOUNDING_MAX_WEEKS,
    Math.max(1, Math.floor(input.weeks ?? WEEKLY_COMPOUNDING_DEFAULT_WEEKS)),
  );
  const disputedProvided = input.disputedClasses !== undefined;
  const disputedSet = new Set(
    (input.disputedClasses ?? []).map((value) => normalizeTaskType(String(value))).filter((value) => value.length > 0),
  );
  const disputedClasses = [...disputedSet].sort();
  const currentMonday = isoWeekInfo(now).monday;
  const firstMonday = currentMonday - (weeks - 1) * 7 * DAY_MS;
  const end = currentMonday + 7 * DAY_MS;

  const buckets: WeeklyCompoundingPoint[] = Array.from({ length: weeks }, (_, index) => {
    const start = firstMonday + index * 7 * DAY_MS;
    const info = isoWeekInfo(new Date(start));
    return {
      week: info.key,
      start: new Date(start).toISOString(),
      end: new Date(start + 7 * DAY_MS).toISOString(),
      runs: 0,
      localRuns: 0,
      cloudRuns: 0,
      localSuccessRate: null,
      firstPassRate: null,
      firstPassSignals: 0,
      disputedFirstPassRate: null,
      disputedFirstPassSignals: 0,
      objectiveGates: 0,
      escalations: 0,
      escalationRate: null,
      tokens: 0,
      tokensPerSecond: null,
      savedUsd: 0,
      spentUsd: 0,
      netEconomyUsd: 0,
      verificationCostUsd: 0,
      verificationCacheHits: 0,
      verificationCacheMisses: 0,
      verificationCacheUnique: 0,
    };
  });
  const bucketFor = (timestamp: string): number => {
    const value = Date.parse(timestamp);
    if (!Number.isFinite(value) || value < firstMonday || value >= end) return -1;
    return Math.floor((value - firstMonday) / (7 * DAY_MS));
  };

  const historyByWeek: WeeklyHistoryRow[][] = Array.from({ length: weeks }, () => []);
  const gatesByWeek: WeeklyGateRow[][] = Array.from({ length: weeks }, () => []);
  const runsByWeek: WeeklyRunRow[][] = Array.from({ length: weeks }, () => []);
  for (const row of input.history) {
    if (String(row.status ?? "") === "running") continue;
    const index = bucketFor(row.startedAt);
    if (index < 0) continue;
    historyByWeek[index].push(row);
  }
  for (const row of input.gateOutcomes) {
    const index = bucketFor(row.createdAt);
    if (index >= 0) gatesByWeek[index].push(row);
  }
  for (const row of input.runs ?? []) {
    const index = bucketFor(String(row.startedAt ?? ""));
    if (index >= 0) runsByWeek[index].push(row);
  }
  const escalatedRunIds = new Set<number>();
  for (const row of input.gateOutcomes) {
    if (!isEscalation(row)) continue;
    const id = Number(row.runId);
    if (Number.isFinite(id)) escalatedRunIds.add(id);
  }
  // B-2: отчёт о согласованности всех трёх источников за одно окно недель.
  const ledgerConsistency = input.runs
    ? buildLedgerConsistency({
        runs: input.runs,
        gates: input.gateOutcomes,
        history: input.history.filter((row) => bucketFor(row.startedAt) >= 0),
        fromMs: firstMonday,
        toMs: end,
        days: weeks * 7,
      })
    : undefined;

  for (let index = 0; index < weeks; index++) {
    const point = buckets[index];
    const rows = historyByWeek[index];
    const gates = gatesByWeek[index];
    point.runs = rows.length;
    const local = rows.filter((row) => isLocalRow(row));
    point.localRuns = local.length;
    point.cloudRuns = rows.length - local.length;
    const successfulLocal = local.filter((row) => row.status === "success").length;
    point.localSuccessRate = local.length > 0 ? round(successfulLocal / local.length, 4) : null;

    const timed = local.filter((row) => Number(row.tokens) > 0 && Number(row.durationMs) > 0);
    const tokens = timed.reduce((sum, row) => sum + Number(row.tokens ?? 0), 0);
    const durationMs = timed.reduce((sum, row) => sum + Number(row.durationMs ?? 0), 0);
    const ledgerRecords = input.runs
      ? ledgerSavingsRecords(runsByWeek[index], gates, {
          fromMs: Date.parse(point.start),
          toMs: Date.parse(point.end),
        })
      : [];
    // B-2: при наличии runs деньги и токены считаются по ledger, не по урезанной истории.
    point.tokens = input.runs
      ? ledgerRecords.reduce((sum, row) => sum + Number(row.tokens ?? 0), 0)
      : rows.reduce((sum, row) => sum + Math.max(0, Number(row.tokens ?? 0)), 0);
    point.tokensPerSecond = durationMs > 0 ? round(tokens / (durationMs / 1000), 1) : null;

    // WAVE-2f п.4a: объективные гейты недели — это верификации; дубли
    // gate+prompt+inputs обслуживает кэш (SC-1.1), поэтому стоимость
    // верификации считается только по уникальным проверкам недели.
    const objective = gates.filter((row) => isObjectiveGateOutcome(row as never));
    const verificationChecks: VerificationCheck[] = objective.map((row) => ({
      gate: row.gateHash ?? "",
      prompt: row.promptHash ?? "",
      inputs: {
        taskType: row.taskType ?? "",
        executor: row.executor ?? "",
      },
    }));
    const savings = computeSavings(input.runs ? ledgerRecords : ([...rows] as SavingsRecord[]), {
      topLimit: 1,
      escalatedRunIds,
      referenceCostPer1kTokensUsd: input.referenceCostPer1kTokensUsd,
      verificationChecks,
      verificationCostPerCheckUsd: input.verificationCostPerCheckUsd,
      verificationCacheMaxEntries: input.verificationCacheMaxEntries,
    });
    point.savedUsd = savings.savedUsd;
    point.spentUsd = savings.totalCostUsd;
    point.netEconomyUsd = savings.netEconomyUsd;
    point.verificationCostUsd = savings.verificationCostUsd;
    point.verificationCacheHits = savings.verificationCache.hits;
    point.verificationCacheMisses = savings.verificationCache.misses;
    point.verificationCacheUnique = savings.verificationCache.unique;
    const withSignal = objective.filter(
      (row) => typeof row.firstPass === "number" || typeof row.firstPass === "boolean",
    );
    const firstPass = withSignal.filter((row) => Number(row.firstPass) === 1).length;
    const disputedWithSignal = disputedProvided
      ? withSignal.filter((row) => disputedSet.has(normalizeTaskType(String(row.taskType ?? ""))))
      : withSignal;
    const disputedFirstPass = disputedWithSignal.filter((row) => Number(row.firstPass) === 1).length;
    point.objectiveGates = objective.length;
    point.firstPassSignals = withSignal.length;
    point.firstPassRate = withSignal.length > 0 ? acceptanceRate(firstPass, withSignal.length) : null;
    point.disputedFirstPassSignals = disputedWithSignal.length;
    point.disputedFirstPassRate =
      disputedWithSignal.length > 0 ? acceptanceRate(disputedFirstPass, disputedWithSignal.length) : null;
    point.escalations = gates.filter(isEscalation).length;
    point.escalationRate = gates.length > 0 ? round(point.escalations / gates.length, 4) : null;
  }

  const deltas: WeeklyCompoundingDelta[] = [];
  for (let index = 1; index < buckets.length; index++) {
    const previous = buckets[index - 1];
    const current = buckets[index];
    deltas.push({
      week: current.week,
      previousWeek: previous.week,
      localSuccessRateDelta:
        previous.localSuccessRate === null || current.localSuccessRate === null
          ? null
          : round(current.localSuccessRate - previous.localSuccessRate, 4),
      firstPassRateDelta:
        previous.firstPassRate === null || current.firstPassRate === null
          ? null
          : round(current.firstPassRate - previous.firstPassRate, 4),
      savedUsdDelta: round(current.savedUsd - previous.savedUsd, 4),
    });
  }

  const totals = buckets.reduce(
    (acc, point) => ({
      runs: acc.runs + point.runs,
      localRuns: acc.localRuns + point.localRuns,
      savedUsd: round(acc.savedUsd + point.savedUsd, 4),
      spentUsd: round(acc.spentUsd + point.spentUsd, 4),
      netEconomyUsd: round(acc.netEconomyUsd + point.netEconomyUsd, 4),
      escalations: acc.escalations + point.escalations,
      objectiveGates: acc.objectiveGates + point.objectiveGates,
      firstPassSignals: acc.firstPassSignals + point.firstPassSignals,
      verificationCostUsd: round(acc.verificationCostUsd + point.verificationCostUsd, 4),
      verificationCacheHits: acc.verificationCacheHits + point.verificationCacheHits,
      verificationCacheMisses: acc.verificationCacheMisses + point.verificationCacheMisses,
      verificationCacheUnique: acc.verificationCacheUnique + point.verificationCacheUnique,
    }),
    {
      runs: 0,
      localRuns: 0,
      savedUsd: 0,
      spentUsd: 0,
      netEconomyUsd: 0,
      escalations: 0,
      objectiveGates: 0,
      firstPassSignals: 0,
      verificationCostUsd: 0,
      verificationCacheHits: 0,
      verificationCacheMisses: 0,
      verificationCacheUnique: 0,
    },
  );
  const warnings: string[] = [];
  if (totals.localRuns === 0) warnings.push("нет локальных прогонов за выбранные недели.");
  if (totals.firstPassSignals === 0) {
    warnings.push("нет объективных гейтов с явным firstPass: first_pass_rate = null, а не 0 (QVER-33-3).");
  }
  if (totals.escalations > 0)
    warnings.push(`зафиксировано ${totals.escalations} эскалаций; экономия считается без них.`);
  const lowRate = buckets.filter(
    (point) => point.firstPassRate !== null && point.firstPassRate < WEEKLY_EVAL_FIRST_PASS_FLOOR,
  );
  if (lowRate.length > 0) {
    warnings.push(`${lowRate.length} недель ниже пола first_pass_rate ${WEEKLY_EVAL_FIRST_PASS_FLOOR} из weekly-eval.`);
  }
  if (ledgerConsistency) warnings.push(...ledgerConsistency.warnings);

  const sourceCounts = {
    history: historyByWeek.reduce((sum, rows) => sum + rows.length, 0),
    runs: runsByWeek.reduce((sum, rows) => sum + rows.length, 0),
    gateOutcomes: gatesByWeek.reduce((sum, rows) => sum + rows.length, 0),
  };
  const firstPassTrend = slope(
    buckets.map((point) => point.firstPassRate).filter((value): value is number => value !== null),
  );
  const canaryGate = evaluateWeeklyCanaryGate(buckets, {
    disputedOnly: disputedProvided,
    disputedClasses,
  });
  const canaryPolicy = input.policy ? applyCanaryGateToPolicy(input.policy, canaryGate) : undefined;

  return {
    kind: "weekly-compounding",
    format: WEEKLY_COMPOUNDING_FORMAT,
    version: WEEKLY_COMPOUNDING_VERSION,
    generatedAt: now.toISOString(),
    timezone: "UTC",
    source: "history + gate_outcomes.ledger",
    sources: {
      ...sourceCounts,
      savings: input.runs ? "gate_outcomes.ledger" : "history",
      ledgerConsistency,
    },
    methodologyUrl: SAVINGS_METHODOLOGY_URL,
    referenceCostPer1kTokensUsd:
      Number(input.referenceCostPer1kTokensUsd) > 0 ? Number(input.referenceCostPer1kTokensUsd) : 0.01,
    weeks,
    points: buckets,
    deltas,
    totals,
    trend: {
      localSuccessRate: slope(
        buckets.map((point) => point.localSuccessRate).filter((value): value is number => value !== null),
      ),
      firstPassRate: firstPassTrend,
      savedUsd: slope(buckets.map((point) => point.savedUsd)),
    },
    canaryGate,
    ...(canaryPolicy ? { canaryPolicy } : {}),
    warnings,
  };
}

function pct(value: number | null): string {
  return value === null ? "—" : `${Math.round(value * 100)}%`;
}

/** Текстовый/Markdown-отчёт для CLI и логов. */
export function formatWeeklyCompounding(report: WeeklyCompoundingReport): string {
  const lines = [
    `## ST-121.4: еженедельный отчёт о компаундинге (${report.generatedAt.slice(0, 10)}, UTC)`,
    "",
    "| Неделя | Прогоны (лок.) | Local success | first_pass_rate | Эскалации | Экономия |",
    "|---|---:|---:|---:|---:|---:|",
  ];
  for (const point of report.points) {
    lines.push(
      `| ${point.week} | ${point.runs} (${point.localRuns}) | ${pct(point.localSuccessRate)} | ` +
        `${pct(point.firstPassRate)} | ${point.escalations} | $${point.savedUsd.toFixed(2)} |`,
    );
  }
  lines.push(
    "",
    `Источники за окно: history=${report.sources.history}, runs=${report.sources.runs}, ` +
      `gate_outcomes=${report.sources.gateOutcomes}; saved/spent/net считаются по ${report.sources.savings}.`,
    `Итого: локальных ${report.totals.localRuns}/${report.totals.runs}, экономия $${report.totals.savedUsd.toFixed(2)}, ` +
      `затраты $${report.totals.spentUsd.toFixed(2)}, net $${report.totals.netEconomyUsd.toFixed(2)}; ` +
      `verification $${report.totals.verificationCostUsd.toFixed(4)} (cache hits ${report.totals.verificationCacheHits}, ` +
      `misses ${report.totals.verificationCacheMisses}, unique ${report.totals.verificationCacheUnique}); ` +
      `тренд success ${report.trend.localSuccessRate}, first_pass ${report.trend.firstPassRate}, экономия ${report.trend.savedUsd}.`,
    `Canary gate (HYB-4.1): ${report.canaryGate.action}, доля ${Math.round(report.canaryGate.recommendedShare * 100)}% ` +
      `(база ${Math.round(report.canaryGate.baselineShare * 100)}%, расширение ${Math.round(report.canaryGate.expandedShare * 100)}%); ` +
      `first_pass ${report.canaryGate.latestFirstPassRate ?? "—"} (пол ${report.canaryGate.floor}), ` +
      `недель ${report.canaryGate.weeksWithData}, сигналов ${report.canaryGate.firstPassSignals}, тренд ${report.canaryGate.trend}; ` +
      `спорные классы: ${
        report.canaryGate.disputedOnly
          ? report.canaryGate.disputedClasses.length > 0
            ? report.canaryGate.disputedClasses.join(", ")
            : "список пуст"
          : "все классы (fallback)"
      }.`,
    ...(report.canaryPolicy
      ? [`Canary policy (HYB-4.1): exploreShare ${Math.round(report.canaryPolicy.exploreShare * 100)}% (после гейта).`]
      : []),
    `Canary причины: ${report.canaryGate.reasons.join("; ")}`,
    `Методика: ${report.methodologyUrl}`,
  );
  for (const warning of report.warnings) lines.push(`⚠ ${warning}`);
  return lines.join("\n");
}
