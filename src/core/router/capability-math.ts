/**
 * S-2: чистая математика capability-роутинга и flywheel-обучения.
 *
 * Модуль намеренно не импортирует БД, сеть и OpenCode: те же формулы
 * используются и SQLite-картой (`src/db/capability-repo.ts`), и публичным
 * сабпатом `agent-steward/router`. Это позволяет обучать маршрутизатор в
 * памяти и переносить снимок состояния между процессами без БД.
 */

import { DEFAULT_CONFIDENCE_THRESHOLD, fallbackModel } from "../agents.js";
import { normalizeTaskType } from "./rules.js";

/** Куда исполнять шаг. `review` — данных достаточно, но успех нестабилен. */
export type CapabilityTarget = "local" | "cloud" | "review" | "explore";

/** Порог, выше которого шаг считается надёжным для локали. */
export const LOCAL_SUCCESS_THRESHOLD = 0.85;

/** Порог, ниже которого локальный исполнитель считается безнадёжным. */
export const CLOUD_FAILURE_THRESHOLD = 0.3;

/** Минимум исходов, чтобы карта вообще бралась судить. */
export const MIN_RUNS_FOR_DECISION = 3;

/** Сколько последних исходов хранить (1 — гейт пройден, 0 — провал). */
export const RECENT_RUNS_LIMIT = 10;

/** Полураспад веса исхода в последних прогонах. */
export const SUCCESS_HALF_LIFE_RUNS = 8;

/** Доля затухающего success rate в итоговой надёжности. */
export const DECAY_WEIGHT = 0.7;

/** Доля first-pass rate в итоговой надёжности. */
export const FIRST_PASS_WEIGHT = 0.3;

/** Накопленная статистика исполнителя по одному типу задачи. */
export interface CapabilityLearningRecord {
  taskType: string;
  model: string;
  runsTotal: number;
  runsPassed: number;
  firstPassCount: number;
  /** firstPassCount / runsTotal — доля успехов с первой попытки. */
  firstPassRate: number;
  successRate: number;
  /** Экспоненциально взвешенный success rate последних исходов. */
  decayedSuccessRate: number;
  /** 0.7 * decayed + 0.3 * firstPassRate — вход маршрутизации. */
  effectiveSuccessRate: number;
  /** Последние исходы, старые слева, новые справа. */
  last10Runs: number[];
}

/** Один исход гейта для flywheel-обучения. */
export interface CapabilityLearningOutcome {
  taskType: string;
  model?: string;
  passed: boolean;
  attempts?: number;
  firstPass?: boolean;
}

/** Пороги решения; по умолчанию 0.85 / 0.30 / 3. */
export interface CapabilityRouteThresholds {
  localSuccess?: number;
  cloudFailure?: number;
  minRuns?: number;
  /**
   * TI-31 (R5, opt-in, по умолчанию выключено): широкая неопределённость
   * (Wilson-интервал на успехи/всего шире betaCiWidthMax) переводит точечное
   * local/cloud-решение в `review` (abstain) вместо угадывания по ставке.
   */
  uncertaintyAbstain?: boolean;
  /** TI-31: максимальная ширина Wilson-интервала для точечного решения (дефолт 0.5). */
  betaCiWidthMax?: number;
}

/** TI-31: ширина Wilson-интервала по умолчанию для abstain-правила. */
export const CAPABILITY_ABSTAIN_DEFAULT_CI_WIDTH = 0.5;

/** Решение маршрутизатора с объяснением и всеми тремя метриками. */
export interface CapabilityLearningDecision {
  taskType: string;
  target: CapabilityTarget;
  reason: "no-data" | "local-reliable" | "escalate" | "review" | "static-rule";
  successRate: number;
  effectiveSuccessRate: number;
  decayedSuccessRate: number;
  firstPassRate: number;
  runsTotal: number;
  source: "static" | "learned";
  /** TI-31: true только при включённом uncertaintyAbstain и широкой неопределённости. */
  abstain?: boolean;
  /** TI-31: фактическая ширина Wilson-интервала (присутствует вместе с abstain). */
  uncertaintyWidth?: number;
}

/**
 * TI-31: Wilson-интервал (z=1.96) для доли успехов k/n. При n=0 — [0, 1]:
 * неопределённость максимальна, а не нулевая. Чистая функция.
 */
export function betaPosteriorInterval(
  successes: number,
  total: number,
): { lower: number; upper: number; width: number } {
  const n = Math.max(0, Math.floor(Number(total) || 0));
  const k = Math.min(n, Math.max(0, Math.floor(Number(successes) || 0)));
  if (n === 0) return { lower: 0, upper: 1, width: 1 };
  const p = k / n;
  const z = 1.96;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const margin = (z / denom) * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  const lower = Math.min(1, Math.max(0, centre - margin));
  const upper = Math.min(1, Math.max(0, centre + margin));
  return { lower, upper, width: Math.round((upper - lower) * 1e6) / 1e6 };
}

function requireTaskType(taskType: string): string {
  if (typeof taskType !== "string" || taskType.trim() === "") {
    throw new Error("Пустой тип задачи: Capability Router требует непустой taskType.");
  }
  return normalizeTaskType(taskType);
}

function requireReliability(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Некорректное значение ${field}: ожидалось неотрицательное число, получено ${value}.`);
  }
  return value;
}

/** Экспоненциально взвешенный success rate последних прогонов. */
export function decayedSuccessRate(runs: number[], halfLife: number = SUCCESS_HALF_LIFE_RUNS): number {
  const recent = runs.filter((value) => value === 0 || value === 1).slice(-RECENT_RUNS_LIMIT);
  if (recent.length === 0) return 0;
  const hl = Number.isFinite(halfLife) && halfLife > 0 ? halfLife : SUCCESS_HALF_LIFE_RUNS;
  let weighted = 0;
  let weights = 0;
  recent.forEach((value, index) => {
    const age = recent.length - 1 - index;
    const weight = Math.pow(0.5, age / hl);
    weighted += weight * value;
    weights += weight;
  });
  return weights > 0 ? weighted / weights : 0;
}

/** Надёжность для маршрутизации: затухание плюс успех с первой попытки. */
export function effectiveReliability(decayedRate: number, firstPassRate: number): number {
  const decayed = Math.min(1, Math.max(0, decayedRate));
  const firstPass = Math.min(1, Math.max(0, firstPassRate));
  return DECAY_WEIGHT * decayed + FIRST_PASS_WEIGHT * firstPass;
}

/** Создаёт пустую запись для типа задачи. */
export function emptyLearningRecord(taskType: string): CapabilityLearningRecord {
  return {
    taskType: requireTaskType(taskType),
    model: "local",
    runsTotal: 0,
    runsPassed: 0,
    firstPassCount: 0,
    firstPassRate: 0,
    successRate: 0,
    decayedSuccessRate: 0,
    effectiveSuccessRate: 0,
    last10Runs: [],
  };
}

/**
 * Flywheel: один исход гейта обновляет статистику и возвращает НОВУЮ запись.
 * Исходная запись не мутируется — снимок можно хранить и сравнивать.
 */
export function applyLearningOutcome(
  previous: CapabilityLearningRecord | null,
  outcome: CapabilityLearningOutcome,
): CapabilityLearningRecord {
  if (outcome === null || typeof outcome !== "object") {
    throw new Error("S-2: нужен объект исхода гейта.");
  }
  if (typeof outcome.passed !== "boolean") {
    throw new Error("S-2: passed должен быть boolean.");
  }
  if (outcome.attempts !== undefined && (!Number.isInteger(outcome.attempts) || outcome.attempts < 1)) {
    throw new Error("S-2: attempts должен быть целым ≥ 1.");
  }
  if (outcome.firstPass !== undefined && typeof outcome.firstPass !== "boolean") {
    throw new Error("S-2: firstPass должен быть boolean.");
  }
  const key = requireTaskType(outcome.taskType);
  const base = previous ?? emptyLearningRecord(key);
  if (base.taskType !== key) {
    throw new Error(`S-2: исход для ${key} не подходит к записи ${base.taskType}.`);
  }
  const passed = outcome.passed ? 1 : 0;
  const firstPass = passed === 1 && (outcome.firstPass ?? (outcome.attempts === undefined || outcome.attempts === 1));
  const runsTotal = base.runsTotal + 1;
  const runsPassed = base.runsPassed + passed;
  const firstPassCount = base.firstPassCount + (firstPass ? 1 : 0);
  const last10Runs = [...base.last10Runs, passed].slice(-RECENT_RUNS_LIMIT);
  const decayed = decayedSuccessRate(last10Runs);
  const firstPassRate = firstPassCount / runsTotal;
  return {
    taskType: key,
    model: (outcome.model ?? base.model ?? "local").trim() || "local",
    runsTotal,
    runsPassed,
    firstPassCount,
    firstPassRate,
    successRate: runsPassed / runsTotal,
    decayedSuccessRate: decayed,
    effectiveSuccessRate: effectiveReliability(decayed, firstPassRate),
    last10Runs,
  };
}

/** ST-135 (WAVE-3b): исход для чистого пересчёта capability_map из ledger. */
export interface CapabilityFoldOutcome {
  taskType: string;
  model?: string | null;
  passed: boolean;
  attempts?: number | null;
  firstPass?: boolean | null;
  costUsd?: number | null;
  timeMs?: number | null;
}

/** ST-135: агрегат capability_map после replay (семантика recordCapabilityOutcome). */
export interface CapabilityFoldAggregate {
  taskType: string;
  model: string;
  runsTotal: number;
  runsPassed: number;
  firstPassCount: number;
  successRate: number;
  avgCostUsd: number;
  avgTimeMs: number;
  last10Runs: number[];
}

function sanitizeNonNegative(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * ST-135: свёртка исходов в строки capability_map с семантикой
 * recordCapabilityOutcome (model по умолчанию 'local' и перезапись последним,
 * инкрементные средние, last10). Строки с пустым taskType пропускаются;
 * невалидные attempts трактуются как undefined (ledger писал валидные значения).
 */
export function foldCapabilityOutcomes(rows: readonly CapabilityFoldOutcome[]): CapabilityFoldAggregate[] {
  const byKey = new Map<string, CapabilityFoldAggregate>();
  for (const row of rows) {
    if (!row.taskType?.trim()) continue;
    const key = requireTaskType(row.taskType);
    const passed = row.passed ? 1 : 0;
    const attempts =
      typeof row.attempts === "number" && Number.isInteger(row.attempts) && row.attempts >= 1
        ? row.attempts
        : undefined;
    const firstPass =
      passed === 1 && (typeof row.firstPass === "boolean" ? row.firstPass : attempts === undefined || attempts === 1);
    const cost = sanitizeNonNegative(row.costUsd);
    const time = sanitizeNonNegative(row.timeMs);
    const model = (row.model ?? "local").trim() || "local";
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        taskType: key,
        model,
        runsTotal: 1,
        runsPassed: passed,
        firstPassCount: firstPass ? 1 : 0,
        successRate: passed,
        avgCostUsd: cost,
        avgTimeMs: time,
        last10Runs: [passed],
      });
      continue;
    }
    const totalBefore = existing.runsTotal;
    const totalAfter = totalBefore + 1;
    existing.model = model;
    existing.runsTotal = totalAfter;
    existing.runsPassed += passed;
    if (firstPass) existing.firstPassCount += 1;
    existing.successRate = existing.runsPassed / totalAfter;
    existing.avgCostUsd = (existing.avgCostUsd * totalBefore + cost) / totalAfter;
    existing.avgTimeMs = (existing.avgTimeMs * totalBefore + time) / totalAfter;
    existing.last10Runs = [...existing.last10Runs, passed].slice(-RECENT_RUNS_LIMIT);
  }
  return [...byKey.values()];
}

/**
 * Решение слоя 2 по порогам: 0 токенов, без БД.
 * Пороги применяются к effectiveSuccessRate, а не к кумулятивному successRate.
 */
export function decideLearningRoute(
  taskType: string,
  record: CapabilityLearningRecord | null,
  thresholds: CapabilityRouteThresholds = {},
): CapabilityLearningDecision {
  const key = requireTaskType(taskType);
  const localSuccess = thresholds.localSuccess ?? LOCAL_SUCCESS_THRESHOLD;
  const cloudFailure = thresholds.cloudFailure ?? CLOUD_FAILURE_THRESHOLD;
  const minRuns = thresholds.minRuns ?? MIN_RUNS_FOR_DECISION;
  if (localSuccess <= cloudFailure) {
    throw new Error("S-2: localSuccess должен быть больше cloudFailure.");
  }
  if (record && record.taskType !== key) {
    throw new Error(`S-2: запись ${record.taskType} не относится к типу ${key}.`);
  }
  const empty = record ?? emptyLearningRecord(key);
  const metrics = {
    taskType: key,
    successRate: empty.successRate,
    effectiveSuccessRate: empty.effectiveSuccessRate,
    decayedSuccessRate: empty.decayedSuccessRate,
    firstPassRate: empty.firstPassRate,
    runsTotal: empty.runsTotal,
    source: "learned" as const,
  };
  if (!record || record.runsTotal < minRuns) {
    return { ...metrics, target: "explore", reason: "no-data" };
  }
  const pointTarget =
    record.effectiveSuccessRate >= localSuccess
      ? ("local" as const)
      : record.effectiveSuccessRate <= cloudFailure
        ? ("cloud" as const)
        : ("review" as const);
  // TI-31 (opt-in): широкая неопределённость → abstain (review) вместо точечного
  // local/cloud. Без флага поведение байт-в-байт прежнее (abstain-поля отсутствуют).
  if (thresholds.uncertaintyAbstain === true && pointTarget !== "review") {
    const widthMax = thresholds.betaCiWidthMax ?? CAPABILITY_ABSTAIN_DEFAULT_CI_WIDTH;
    const interval = betaPosteriorInterval(record.runsPassed, record.runsTotal);
    if (interval.width > widthMax) {
      return { ...metrics, target: "review", reason: "review", abstain: true, uncertaintyWidth: interval.width };
    }
  }
  if (pointTarget === "local") return { ...metrics, target: "local", reason: "local-reliable" };
  if (pointTarget === "cloud") return { ...metrics, target: "cloud", reason: "escalate" };
  return { ...metrics, target: "review", reason: "review" };
}

/** Проверка корректности порогов (для публичного конструктора роутера). */
export function normalizeThresholds(thresholds: CapabilityRouteThresholds = {}): {
  localSuccess: number;
  cloudFailure: number;
  minRuns: number;
  uncertaintyAbstain?: boolean;
  betaCiWidthMax?: number;
} {
  const localSuccess = requireReliability(thresholds.localSuccess ?? LOCAL_SUCCESS_THRESHOLD, "localSuccess");
  const cloudFailure = requireReliability(thresholds.cloudFailure ?? CLOUD_FAILURE_THRESHOLD, "cloudFailure");
  const minRuns = thresholds.minRuns ?? MIN_RUNS_FOR_DECISION;
  if (!Number.isInteger(minRuns) || minRuns < 1) {
    throw new Error("S-2: minRuns должен быть целым ≥ 1.");
  }
  if (localSuccess <= cloudFailure) {
    throw new Error("S-2: localSuccess должен быть больше cloudFailure.");
  }
  if (
    thresholds.betaCiWidthMax !== undefined &&
    (!Number.isFinite(thresholds.betaCiWidthMax) || thresholds.betaCiWidthMax < 0 || thresholds.betaCiWidthMax > 1)
  ) {
    throw new Error("TI-31: betaCiWidthMax должен быть числом от 0 до 1.");
  }
  return {
    localSuccess,
    cloudFailure,
    minRuns,
    ...(thresholds.uncertaintyAbstain !== undefined
      ? { uncertaintyAbstain: thresholds.uncertaintyAbstain === true }
      : {}),
    ...(thresholds.betaCiWidthMax !== undefined ? { betaCiWidthMax: thresholds.betaCiWidthMax } : {}),
  };
}

/**
 * HYB-4.1: каноническое определение «спорного» класса задачи — это ровно
 * полоса `review` в `decideLearningRoute`: данных достаточно (`runsTotal >=
 * minRuns`), но `effectiveSuccessRate` строго между порогами cloudFailure и
 * localSuccess. Нет данных / мало выборок → не спорный (это `explore`), выше
 * localSuccess → уже local, ниже/равно cloudFailure → облако. Чистая функция.
 */
export function isDisputedCapabilityClass(
  record: Pick<CapabilityLearningRecord, "effectiveSuccessRate" | "runsTotal"> | null | undefined,
  thresholds: CapabilityRouteThresholds = {},
): boolean {
  const resolved = normalizeThresholds(thresholds);
  if (!record || record.runsTotal < resolved.minRuns) return false;
  return (
    Number.isFinite(record.effectiveSuccessRate) &&
    record.effectiveSuccessRate > resolved.cloudFailure &&
    record.effectiveSuccessRate < resolved.localSuccess
  );
}

/* ------------------------------------------------------------------------- *
 * EV-2.3: capped explore budget + детерминированный bandit local/cloud
 * ------------------------------------------------------------------------- */

/** Настройки бюджета исследования. По умолчанию лимит 3 запуска/20000 токенов. */
export interface ExploreBudgetConfig {
  enabled?: boolean;
  maxRuns?: number;
  windowRuns?: number;
  maxTokens?: number;
  epsilon?: number;
  nearLimitRuns?: number;
  /**
   * TI-24 (R5): стратегия выбора в explore. Дефолт — прежний ε-greedy;
   * Thompson тянет из Beta(successes+1, failures+1) карты способности.
   */
  policy?: "epsilon-greedy" | "thompson";
  /**
   * TI-24: дневной/оконный потолок explore-расхода в USD (задаёт владелец).
   * null/undefined — денежного потолка нет; при достижении — review.
   */
  maxCostUsd?: number | null;
}

export interface NormalizedExploreBudget {
  enabled: boolean;
  maxRuns: number;
  windowRuns: number;
  maxTokens: number;
  epsilon: number;
  nearLimitRuns: number;
  policy: "epsilon-greedy" | "thompson";
  maxCostUsd: number | null;
}

/** Расход explore-бюджета по одному типу задачи в текущем окне. */
export interface ExploreUsage {
  runs: number;
  tokens: number;
  /** ISO-начала окна; пусто, если расхода ещё не было. */
  windowStart: string;
  /** TI-24: накопленный USD explore-расхода окна (опционально — легаси-вызывающие не задают). */
  costUsd?: number;
}

export type ExploreBanditTarget = "local" | "cloud" | "review";

/** Решение bandit'а с объяснением и остатком бюджета. */
export interface ExploreBanditDecision {
  taskType: string;
  target: ExploreBanditTarget;
  reason: string;
  /** true, если решение — реальная попытка исследования исполнителем. */
  exploration: boolean;
  localReward: number;
  cloudReward: number;
  remainingRuns: number;
  nearLimit: boolean;
  /** TI-24: только при policy=thompson. */
  policy?: "epsilon-greedy" | "thompson";
  /** TI-24: сэмпл Beta posterior (нормальная аппроксимация), если применялся Thompson. */
  thompsonSample?: number;
  /** TI-24: накопленный USD explore-окна, если задан денежный потолок. */
  exploreCostUsd?: number;
}

export const DEFAULT_EXPLORE_BUDGET: Readonly<NormalizedExploreBudget> = Object.freeze({
  enabled: false,
  maxRuns: 3,
  windowRuns: 10,
  maxTokens: 20000,
  epsilon: 0.25,
  nearLimitRuns: 1,
  policy: "epsilon-greedy",
  maxCostUsd: null,
});

function budgetNumber(value: number | undefined, fallback: number, field: string, min: number, max: number): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || resolved < min || resolved > max) {
    throw new Error(`EV-2.3: ${field} должен быть числом от ${min} до ${max}.`);
  }
  return resolved;
}

/** Проверяет и нормализует конфиг бюджета (без обращения к БД). */
export function normalizeExploreBudget(config: ExploreBudgetConfig = {}): NormalizedExploreBudget {
  const maxRuns = budgetNumber(config.maxRuns, DEFAULT_EXPLORE_BUDGET.maxRuns, "maxRuns", 1, 10000);
  const windowRuns = budgetNumber(config.windowRuns, DEFAULT_EXPLORE_BUDGET.windowRuns, "windowRuns", 1, 100000);
  const epsilon = budgetNumber(config.epsilon, DEFAULT_EXPLORE_BUDGET.epsilon, "epsilon", 0, 1);
  if (config.policy !== undefined && config.policy !== "epsilon-greedy" && config.policy !== "thompson") {
    throw new Error("TI-24: policy explore должен быть epsilon-greedy или thompson.");
  }
  let maxCostUsd: number | null = null;
  if (config.maxCostUsd !== undefined && config.maxCostUsd !== null) {
    if (!Number.isFinite(config.maxCostUsd) || config.maxCostUsd < 0) {
      throw new Error("TI-24: maxCostUsd должен быть конечным числом ≥ 0 или null.");
    }
    maxCostUsd = config.maxCostUsd;
  }
  return {
    enabled: config.enabled === true,
    maxRuns: Math.floor(maxRuns),
    windowRuns: Math.floor(windowRuns),
    maxTokens: budgetNumber(config.maxTokens, DEFAULT_EXPLORE_BUDGET.maxTokens, "maxTokens", 1, 1_000_000_000),
    epsilon,
    nearLimitRuns: budgetNumber(
      config.nearLimitRuns,
      DEFAULT_EXPLORE_BUDGET.nearLimitRuns,
      "nearLimitRuns",
      0,
      Math.floor(maxRuns),
    ),
    policy: config.policy ?? "epsilon-greedy",
    maxCostUsd,
  };
}

/** Пустой счётчик расхода (для чистых тестов и старта окна). */
export function emptyExploreUsage(): ExploreUsage {
  return { runs: 0, tokens: 0, windowStart: "" };
}

/**
 * ST-121.2: эскалация допустима только там, где локальная модель статистически
 * не тянет (`cloud`/`review`), либо где данных ещё нет и explore-бюджет не
 * исчерпан. Надёжный `local` и статические правила эскалацию не включают.
 *
 * ST-138.1 (WAVE-3b): infra-триггеры (stall/ctx_overflow/toolCallInvalid) и
 * провал hard-гейта НЕ ветуются learning-слоем. Вызывающий код передаёт
 * `override.force = true` для таких случаев; без override поведение ST-121.2
 * неизменно. Learning по-прежнему ограничивает explore и первый маршрут
 * (`decideLearningRoute`), но не блокирует эскалацию после жёсткого провала.
 */
export function escalationAllowedByLearning(
  decision: CapabilityLearningDecision | null,
  usage: ExploreUsage,
  budget: ExploreBudgetConfig = {},
  override?: { force?: boolean },
): boolean {
  if (override?.force === true) return true;
  if (decision === null) return true;
  if (decision.source === "static" || decision.target === "cloud" || decision.target === "review") return true;
  if (decision.target === "local") return false;
  const normalized = normalizeExploreBudget(budget);
  const runs = Math.max(0, Math.floor(Number(usage?.runs) || 0));
  const tokens = Math.max(0, Math.floor(Number(usage?.tokens) || 0));
  const limit = Math.max(1, Math.min(normalized.maxRuns, normalized.windowRuns));
  return tokens < normalized.maxTokens && runs < limit;
}

/** Детерминированный FNV-1a в [0, 1) — без Math.random, воспроизводим в тестах. */
export function exploreUnitInterval(seed: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash / 0x100000000;
}

/**
 * EV-2.3: ε-greedy выбор между локальным и внешним исполнителем.
 * Жёсткая граница: лимит запусков/токенов → `review` (circuit-breaker),
 * подход к границе → даунгрейд на локального исполнителя. Ключ seed'а
 * детерминирован: одинаковыйtaskType и расход дают одинаковый выбор.
 */
export function decideExploreBandit(
  taskType: string,
  capability: CapabilityLearningRecord | null,
  usage: ExploreUsage,
  config: ExploreBudgetConfig = {},
): ExploreBanditDecision {
  const key = requireTaskType(taskType);
  const budget = normalizeExploreBudget(config);
  const runs = Math.max(0, Math.floor(Number(usage?.runs) || 0));
  const tokens = Math.max(0, Math.floor(Number(usage?.tokens) || 0));
  const limit = Math.max(1, Math.min(budget.maxRuns, budget.windowRuns));
  const remainingRuns = Math.max(0, limit - runs);
  const reliable = capability?.taskType === key ? capability.effectiveSuccessRate : 0.5;
  const localReward = Math.min(1, Math.max(0, reliable));
  const cloudReward = capability?.taskType === key ? 1 - localReward : 0.5;
  const base = { taskType: key, localReward, cloudReward, remainingRuns };

  if (!budget.enabled) {
    return { ...base, target: "local", reason: "explore-budget-disabled", exploration: false, nearLimit: false };
  }
  if (tokens >= budget.maxTokens) {
    return { ...base, target: "review", reason: "explore-token-budget-exhausted", exploration: false, nearLimit: true };
  }
  // TI-24: денежный потолок explore (задаёт владелец; null — выключен).
  const exploreCostUsd = Math.max(0, Number(usage?.costUsd) || 0);
  if (budget.maxCostUsd !== null && exploreCostUsd >= budget.maxCostUsd) {
    return {
      ...base,
      target: "review",
      reason: "explore-cost-cap-exhausted",
      exploration: false,
      nearLimit: true,
      exploreCostUsd,
    };
  }
  if (runs >= limit) {
    return { ...base, target: "review", reason: "explore-budget-exhausted", exploration: false, nearLimit: true };
  }
  if (remainingRuns <= budget.nearLimitRuns) {
    return { ...base, target: "local", reason: "explore-budget-near-limit", exploration: false, nearLimit: true };
  }

  if (budget.policy === "thompson") {
    // TI-24: Beta(successes+1, failures+1) по счётчикам карты; нормальная
    // аппроксимация + детерминированный Box–Muller (без Math.random).
    const matched = capability?.taskType === key ? capability : null;
    const alpha = (matched?.runsPassed ?? 0) + 1;
    const beta = Math.max(0, (matched?.runsTotal ?? 0) - (matched?.runsPassed ?? 0)) + 1;
    const mean = alpha / (alpha + beta);
    const variance = (alpha * beta) / ((alpha + beta) ** 2 * (alpha + beta + 1));
    const u1 = Math.max(1e-12, exploreUnitInterval(`${key}:${runs}:thompson:1`));
    const u2 = exploreUnitInterval(`${key}:${runs}:thompson:2`);
    const gauss = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    const sample = Math.min(1, Math.max(0, mean + gauss * Math.sqrt(Math.max(0, variance))));
    const target: ExploreBanditTarget = sample >= 1 - localReward ? "local" : "cloud";
    return {
      ...base,
      target,
      reason: "explore-thompson-sample",
      exploration: true,
      nearLimit: false,
      policy: "thompson",
      thompsonSample: Math.round(sample * 1e6) / 1e6,
      ...(budget.maxCostUsd !== null ? { exploreCostUsd } : {}),
    };
  }
  const greedyTarget: ExploreBanditTarget = localReward >= cloudReward ? "local" : "cloud";
  const roll = exploreUnitInterval(`${key}:${runs}`);
  if (roll < budget.epsilon) {
    const sampled: ExploreBanditTarget = greedyTarget === "local" ? "cloud" : "local";
    return { ...base, target: sampled, reason: "explore-bandit-sample", exploration: true, nearLimit: false };
  }
  return { ...base, target: greedyTarget, reason: "explore-bandit-greedy", exploration: true, nearLimit: false };
}

/* ------------------------------------------------------------------------- *
 * QW-1: офлайн-benchmark стратегий bandit (без онлайн-переключения).
 * CONCEPT §9: сравнение политик идёт пакетно на накопленных исходах;
 * production-маршрут по-прежнему использует только decideExploreBandit.
 * ------------------------------------------------------------------------- */

export type ExplorePolicyName = "epsilon-greedy" | "ucb1" | "thompson";

export interface ExploreBenchmarkConfig {
  /** Истинная (модельная) вероятность успеха локального исполнителя, [0, 1]. */
  localReward: number;
  /** Истинная вероятность успеха облачного исполнителя, [0, 1]. */
  cloudReward: number;
  /** Число раундов симуляции; по умолчанию 200. */
  rounds?: number;
  /** Seed детерминированной симуляции; по умолчанию "qw1-offline". */
  seed?: string;
  /** ε для ε-greedy; по умолчанию 0.1. */
  epsilon?: number;
}

export interface ExplorePolicyBenchmark {
  policy: ExplorePolicyName;
  averageReward: number;
  /** Сожаление относительно оракула (всегда выбирает лучший исполнитель). */
  regret: number;
  localPulls: number;
  cloudPulls: number;
}

export interface ExploreBenchmarkResult {
  rounds: number;
  seed: string;
  localReward: number;
  cloudReward: number;
  epsilon: number;
  /** Лучшая политика по среднему reward (tie → порядок объявления). */
  bestPolicy: ExplorePolicyName;
  policies: ExplorePolicyBenchmark[];
  /** advisory: результат только для сравнения, не меняет онлайн-маршрут. */
  advisory: "offline-benchmark-only";
}

function benchmarkUniform(seed: string, policy: ExplorePolicyName, round: number, salt: string): number {
  return exploreUnitInterval(`${seed}:${policy}:${round}:${salt}`);
}

function clampUnitOpen(value: number): number {
  return Math.min(1 - Number.EPSILON, Math.max(Number.EPSILON, value));
}

/** Детерминированная гауссова величина (Box-Muller) по seed'у. */
function deterministicGaussian(seed: string, policy: ExplorePolicyName, round: number, salt: string): number {
  const u1 = clampUnitOpen(benchmarkUniform(seed, policy, round, `${salt}:u1`));
  const u2 = benchmarkUniform(seed, policy, round, `${salt}:u2`);
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * QW-1: симуляция ε-greedy / UCB1 / Thompson на двух рукавах (local/cloud).
 * Чистая детерминированная функция: одинаковый seed → одинаковый результат.
 * Thompson использует нормальную аппроксимацию Beta-постериора — достаточно
 * для офлайн-сравнения на малых выборках и не требует Math.random.
 */
export function benchmarkExplorePolicies(config: ExploreBenchmarkConfig): ExploreBenchmarkResult {
  const validateReward = (value: number, field: string): number => {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error(`QW-1: ${field} должен быть числом от 0 до 1.`);
    }
    return value;
  };
  const localReward = validateReward(config.localReward, "localReward");
  const cloudReward = validateReward(config.cloudReward, "cloudReward");
  const rounds = config.rounds ?? 200;
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 50000) {
    throw new Error("QW-1: rounds должен быть целым числом от 1 до 50000.");
  }
  const epsilon = config.epsilon ?? 0.1;
  if (!Number.isFinite(epsilon) || epsilon < 0 || epsilon > 1) {
    throw new Error("QW-1: epsilon должен быть числом от 0 до 1.");
  }
  const seed = String(config.seed ?? "qw1-offline").trim() || "qw1-offline";
  const rates: [number, number] = [localReward, cloudReward];
  const oracleReward = Math.max(localReward, cloudReward);

  const simulate = (policy: ExplorePolicyName): ExplorePolicyBenchmark => {
    const pulls: [number, number] = [0, 0];
    const successes: [number, number] = [0, 0];
    let totalReward = 0;

    for (let round = 0; round < rounds; round += 1) {
      let arm: 0 | 1 = 0;
      if (policy === "epsilon-greedy") {
        const explore = benchmarkUniform(seed, policy, round, "explore") < epsilon;
        if (explore) {
          arm = benchmarkUniform(seed, policy, round, "arm") < 0.5 ? 0 : 1;
        } else {
          const mean0 = pulls[0] > 0 ? successes[0] / pulls[0] : 0;
          const mean1 = pulls[1] > 0 ? successes[1] / pulls[1] : 0;
          arm = mean1 > mean0 ? 1 : 0;
        }
      } else if (policy === "ucb1") {
        if (pulls[0] === 0) arm = 0;
        else if (pulls[1] === 0) arm = 1;
        else {
          const total = pulls[0] + pulls[1];
          const ucb0 = successes[0] / pulls[0] + Math.sqrt((2 * Math.log(total)) / pulls[0]);
          const ucb1 = successes[1] / pulls[1] + Math.sqrt((2 * Math.log(total)) / pulls[1]);
          arm = ucb1 > ucb0 ? 1 : 0;
        }
      } else {
        const sample = (successCount: number, failureCount: number, salt: string): number => {
          const alpha = 1 + successCount;
          const beta = 1 + failureCount;
          const mean = alpha / (alpha + beta);
          const variance = (alpha * beta) / ((alpha + beta) ** 2 * (alpha + beta + 1));
          return mean + Math.sqrt(variance) * deterministicGaussian(seed, policy, round, salt);
        };
        const sample0 = sample(successes[0], pulls[0] - successes[0], "arm0");
        const sample1 = sample(successes[1], pulls[1] - successes[1], "arm1");
        arm = sample1 > sample0 ? 1 : 0;
      }
      pulls[arm] += 1;
      const reward = benchmarkUniform(seed, policy, round, `reward:${arm}`) < rates[arm] ? 1 : 0;
      successes[arm] += reward;
      totalReward += reward;
    }

    return {
      policy,
      averageReward: totalReward / rounds,
      regret: rounds * oracleReward - totalReward,
      localPulls: pulls[0],
      cloudPulls: pulls[1],
    };
  };

  const policies: ExplorePolicyBenchmark[] = [simulate("epsilon-greedy"), simulate("ucb1"), simulate("thompson")];
  let best = policies[0];
  for (const candidate of policies.slice(1)) {
    if (candidate.averageReward > best.averageReward) best = candidate;
  }
  return {
    rounds,
    seed,
    localReward,
    cloudReward,
    epsilon,
    bestPolicy: best.policy,
    policies,
    advisory: "offline-benchmark-only",
  };
}

/* ------------------------------------------------------------------------- *
 * ST-43.1/43.2: confidence сигнала и деградация локальной модели.
 * ------------------------------------------------------------------------- */

/** Почему выбрана (или не выбрана) запасная модель. */
export type CapabilityFallbackReason =
  "confident-primary" | "low-confidence-fallback" | "no-fallback-available" | "invalid-confidence";

/** Вход решения о fallback поверх накопленной capability-карты. */
export interface CapabilityFallbackInput {
  taskType: string;
  /** Основная модель (обычно локальная). */
  primary?: string | null;
  /** Кандидаты в порядке приоритета; первый отличный от primary побеждает. */
  available?: readonly string[] | null;
  /** Явный confidence; если не задан, берётся из `record`. */
  confidence?: number | null;
  /** Состояние карты по типу задачи (например, из `CapabilityRouter.get`). */
  record?: CapabilityLearningRecord | null;
  /** Порог деградации; по умолчанию 0.6 (как в `agents.ts`). */
  threshold?: number;
  /** Минимум исходов, чтобы карта считалась достаточно уверенной. */
  minRuns?: number;
}

/** Детерминированное решение о запасной модели. */
export interface CapabilityFallbackDecision {
  taskType: string;
  primary: string | null;
  /** Модель, которая будет использована. */
  selected: string | null;
  /** Выбранная запасная модель или null, если деградации не было. */
  fallback: string | null;
  degraded: boolean;
  confidence: number;
  threshold: number;
  reason: CapabilityFallbackReason;
}

/**
 * ST-43.1: confidence сигнала — эффективная надёжность из capability-карты.
 *
 * Пока данных меньше `minRuns`, уверенность равна 0: карта честно не знает,
 * справится ли локальная модель, и решение переходит к запасной. Это не
 * «неуверенность модели», а отсутствие доказательств, поэтому порог 0.6
 * применяется к той же шкале [0,1], что и в `fallbackModel`.
 */
export function capabilityConfidence(
  record: CapabilityLearningRecord | null | undefined,
  minRuns = MIN_RUNS_FOR_DECISION,
): number {
  if (!record || record.runsTotal < Math.max(1, Math.floor(minRuns))) return 0;
  const value = Number(record.effectiveSuccessRate);
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

/**
 * ST-43.2: правило деградации с локальной модели на fallback.
 *
 * При confidence ≥ порога остаётся primary (fail-open). Ниже порога вызывается
 * уже существующий `fallbackModel`, который детерминированно берёт первого
 * пригодного кандидата и не меняет состояние при отсутствии вариантов. Невалидный
 * явный confidence трактуется как fail-open, чтобы сломанная метрика не
 * вызвала лишний платный прогон.
 */
export function decideCapabilityFallback(input: CapabilityFallbackInput): CapabilityFallbackDecision {
  const taskType = normalizeTaskType(input.taskType);
  const rawThreshold = input.threshold;
  const threshold =
    typeof rawThreshold === "number" && Number.isFinite(rawThreshold)
      ? Math.max(0, Math.min(1, rawThreshold))
      : DEFAULT_CONFIDENCE_THRESHOLD;
  const primary = typeof input.primary === "string" && input.primary.trim() ? input.primary.trim() : null;

  const decision = (confidence: number, reason: CapabilityFallbackReason): CapabilityFallbackDecision => ({
    taskType,
    primary,
    selected: primary,
    fallback: null,
    degraded: false,
    confidence,
    threshold,
    reason,
  });

  if (input.confidence !== undefined && input.confidence !== null && !Number.isFinite(input.confidence)) {
    return decision(0, "invalid-confidence");
  }

  const confidence =
    input.confidence === undefined || input.confidence === null
      ? capabilityConfidence(input.record ?? null, input.minRuns)
      : Math.max(0, Math.min(1, input.confidence));
  if (confidence >= threshold) return decision(confidence, "confident-primary");

  const selected = fallbackModel(primary, input.available, confidence, { threshold });
  if (!selected || selected === primary) {
    return decision(confidence, "no-fallback-available");
  }
  return {
    ...decision(confidence, "low-confidence-fallback"),
    selected,
    fallback: selected,
    degraded: true,
  };
}
