import type { GateVerdict } from "../core/router/escalation.js";
import {
  inferExecutorPriceTier,
  normalizeTaskType,
  selectExecutorForTask,
  type ExecutorPriceTier,
  type ExecutorRegistryConfig,
  type ExecutorRegistryEntry,
  type ExecutorSelection,
} from "../core/router/rules.js";
import {
  LOCAL_SUCCESS_THRESHOLD as MATH_LOCAL_SUCCESS_THRESHOLD,
  CLOUD_FAILURE_THRESHOLD as MATH_CLOUD_FAILURE_THRESHOLD,
  MIN_RUNS_FOR_DECISION as MATH_MIN_RUNS_FOR_DECISION,
  RECENT_RUNS_LIMIT as MATH_RECENT_RUNS_LIMIT,
  CAPABILITY_ABSTAIN_DEFAULT_CI_WIDTH,
  betaPosteriorInterval,
  decayedSuccessRate,
  effectiveReliability,
  emptyExploreUsage,
  foldCapabilityOutcomes,
  isDisputedCapabilityClass,
  type CapabilityTarget,
  type ExploreUsage,
} from "../core/router/capability-math.js";
export type { CapabilityTarget };
import { getDb, withTransaction } from "./index.js";
import { getSetting, setSetting } from "./settings-repo.js";
import {
  CAPABILITY_ROUTER_SNAPSHOT_VERSION,
  createCapabilityRouter,
  type CapabilityRouterSnapshot,
} from "../router.js";
import type {
  CapabilityLearningDecision,
  CapabilityLearningOutcome,
  CapabilityLearningRecord,
} from "../core/router/capability-math.js";
import { safeStringify } from "../text.js";
import { recordGateOutcome } from "./runs-repo.js";
import { inferTaskClassFromTools } from "../core/model-profile.js";
import {
  LORA_ADAPTER_TASK_PREFIX,
  isLoraAdapterTaskType,
  loraAdapterIdFromTaskType,
  loraAdapterRef,
  loraAdapterTaskType,
  routeLoraAdapterThroughShadow,
  type LoraAdapterCapability,
  type LoraShadowRoute,
} from "../core/lora-capability.js";
import type { LoraAdapterEval, LoraEvalMetrics } from "../core/self-analysis.js";

/**
 * Capability Map — слой 2 роутера (Спринт 36.5.b).
 *
 * Таблица `capability_map` хранит, как исполнитель справлялся с типом задачи:
 * сколько запусков было, сколько прошло гейт, среднюю стоимость и время, а
 * также последние 10 исходов. Роутер читает карту и выбирает маршрут
 * (local / cloud / review) по порогам — без вызова модели, то есть 0 токенов
 * на само решение.
 *
 * Карта обучается на исходах гейта: каждый прогон шага вызывает
 * {@link recordCapabilityOutcome}, статистика обновляется скользящим средним.
 * Данных мало — карта честно говорит «не знаю» и отдаёт решение слою 3
 * (Explore-режим).
 */

/**
 * S-2: формулы и пороги вынесены в чистый модуль `capability-math`, чтобы
 * публичный сабпат `agent-steward/router` и SQLite-карта использовали одну
 * реализацию. Старые имена остаются частью публичного API этого модуля.
 */
export {
  LOCAL_SUCCESS_THRESHOLD,
  CLOUD_FAILURE_THRESHOLD,
  MIN_RUNS_FOR_DECISION,
  RECENT_RUNS_LIMIT,
  SUCCESS_HALF_LIFE_RUNS,
  DECAY_WEIGHT,
  FIRST_PASS_WEIGHT,
  decayedSuccessRate,
  decideCapabilityFallback,
  effectiveReliability,
  isDisputedCapabilityClass,
  type CapabilityFallbackDecision,
  type CapabilityFallbackInput,
} from "../core/router/capability-math.js";

/** Локальные алиасы для констант, используемых в этом файле. */
const LOCAL_SUCCESS_THRESHOLD = MATH_LOCAL_SUCCESS_THRESHOLD;
const CLOUD_FAILURE_THRESHOLD = MATH_CLOUD_FAILURE_THRESHOLD;
const MIN_RUNS_FOR_DECISION = MATH_MIN_RUNS_FOR_DECISION;
const RECENT_RUNS_LIMIT = MATH_RECENT_RUNS_LIMIT;

export interface CapabilityRecord {
  taskType: string;
  /** Исполнитель, который последним обрабатывал тип задачи. */
  model: string;
  runsTotal: number;
  runsPassed: number;
  /** B13: сколько успехов получено с первой попытки. */
  firstPassCount: number;
  /** B13: first_pass_count / runs_total. */
  firstPassRate: number;
  successRate: number;
  /** B13: success rate последних прогонов с экспоненциальным затуханием. */
  decayedSuccessRate: number;
  /** B13: 0.7 * decayedSuccessRate + 0.3 * firstPassRate — вход маршрутизации. */
  effectiveSuccessRate: number;
  avgCostUsd: number;
  avgTimeMs: number;
  /** Последние исходы, старые слева, новые справа, максимум 10. */
  last10Runs: number[];
  /** ST-51: для строки адаптера — `offline://adapter/<id>`, иначе null. */
  adapterRef: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Один исход гейта: пройден/провален + необязательные стоимость и время. */
export interface CapabilityOutcome {
  taskType: string;
  model?: string;
  passed: boolean;
  costUsd?: number;
  timeMs?: number;
  /** B13: число попыток до исхода (1 — с первой). */
  attempts?: number;
  /** B13: явный признак first-pass; по умолчанию passed && attempts <= 1. */
  firstPass?: boolean;
}

export interface CapabilityThresholds {
  localSuccess?: number;
  cloudFailure?: number;
  minRuns?: number;
  /** TI-31: широкая неопределённость → review/abstain вместо точечного local/cloud. */
  uncertaintyAbstain?: boolean;
  /** TI-31: максимальная ширина Wilson-интервала Beta posterior (дефолт 0.5). */
  betaCiWidthMax?: number;
}

export interface CapabilityDecision {
  taskType: string;
  target: CapabilityTarget;
  /** Машиночитаемая причина: no-data | local-reliable | escalate | review. */
  reason: "no-data" | "local-reliable" | "escalate" | "review";
  successRate: number;
  /** B13: надёжность с учётом затухания и first-pass, по ней принимается решение. */
  effectiveSuccessRate: number;
  /** B13: затухающий success rate последних прогонов. */
  decayedSuccessRate: number;
  /** B13: доля успехов с первой попытки. */
  firstPassRate: number;
  runsTotal: number;
  capability: CapabilityRecord | null;
  /** TI-31: задаётся только в abstain-ветке (uncertaintyAbstain включён). */
  abstain?: boolean;
  uncertaintyWidth?: number;
}

const DEFAULT_MODEL = "local";

function nowIso(): string {
  return new Date().toISOString();
}

function requireTaskType(taskType: string): string {
  if (typeof taskType !== "string" || taskType.trim() === "") {
    throw new Error("Пустой тип задачи: Capability Map требует непустой taskType.");
  }
  return normalizeTaskType(taskType);
}

function requireNonNegative(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Некорректное значение ${field}: ожидалось неотрицательное число, получено ${value}.`);
  }
  return value;
}

/** B13: номер попытки — целое ≥ 1. */
function requireAttempts(value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Некорректное значение attempts: ожидалось целое ≥ 1, получено ${value}.`);
  }
  return value;
}

function parseRecentRuns(raw: unknown): number[] {
  if (typeof raw !== "string" || raw.trim() === "") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .map((value) => (typeof value === "number" ? value : Number(value)))
      .filter((value) => value === 0 || value === 1)
      .slice(-RECENT_RUNS_LIMIT);
  } catch {
    return [];
  }
}

function rowToRecord(row: Record<string, unknown>): CapabilityRecord {
  const runsTotal = Number(row.runs_total) || 0;
  const runsPassed = Number(row.runs_passed) || 0;
  const successRate = Number(row.success_rate) || (runsTotal > 0 ? runsPassed / runsTotal : 0);
  const firstPassCount = Number(row.first_pass_count) || 0;
  const firstPassRate = runsTotal > 0 ? Math.min(1, firstPassCount / runsTotal) : 0;
  const last10Runs = parseRecentRuns(row.last_10_runs);
  const decayed = last10Runs.length > 0 ? decayedSuccessRate(last10Runs) : successRate;
  const taskType = String(row.task_type);
  return {
    taskType,
    model: safeStringify(row.model ?? DEFAULT_MODEL),
    runsTotal,
    runsPassed,
    firstPassCount,
    firstPassRate,
    successRate,
    decayedSuccessRate: decayed,
    effectiveSuccessRate: effectiveReliability(decayed, firstPassRate),
    avgCostUsd: Number(row.avg_cost_usd) || 0,
    avgTimeMs: Number(row.avg_time_ms) || 0,
    last10Runs,
    adapterRef: isLoraAdapterTaskType(taskType) && typeof row.model === "string" ? row.model : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/** Читает статистику по типу задачи или `null`, если данных ещё нет. */
export function getCapability(taskType: string): CapabilityRecord | null {
  const key = requireTaskType(taskType);
  const row = getDb().prepare("SELECT * FROM capability_map WHERE task_type = ?").get(key) as
    Record<string, unknown> | undefined;
  return row ? rowToRecord(row) : null;
}

/** Все известные типы задач, сначала самые надёжные. */
export function listCapabilities(limit = 100): CapabilityRecord[] {
  const capped = Math.max(1, Math.floor(limit));
  const rows = getDb()
    .prepare("SELECT * FROM capability_map ORDER BY success_rate DESC, runs_total DESC, task_type ASC LIMIT ?")
    .all(capped) as Record<string, unknown>[];
  return rows.map(rowToRecord);
}

/**
 * HYB-4.1: явный список спорных классов из capability map (полоса `review`
 * между порогами). Нет данных или выборок меньше minRuns → не спорный.
 * Возвращает нормализованные имена по алфавиту (без дублей).
 */
export function listDisputedCapabilityClasses(thresholds: CapabilityThresholds = {}): string[] {
  const rows = getDb().prepare("SELECT * FROM capability_map ORDER BY task_type ASC").all() as Record<
    string,
    unknown
  >[];
  const disputed = new Set<string>();
  for (const row of rows) {
    const record = rowToRecord(row);
    if (isDisputedCapabilityClass(record, thresholds)) disputed.add(record.taskType);
  }
  return [...disputed].sort();
}

/**
 * HYB-4.2: автоматический disputed-class для runtime — читает capability map
 * и применяет каноническое определение `isDisputedCapabilityClass`.
 * Нет данных / мало выборок (холодный класс) → false, а не «спорный».
 */
export function isDisputedTaskClass(taskType: string, thresholds: CapabilityThresholds = {}): boolean {
  const record = getCapability(taskType);
  return record !== null && isDisputedCapabilityClass(record, thresholds);
}

/** Алиас для runtime-вызывающих: разрешить disputed-class задачи по capability map. */
export const resolveDisputedClassForTask = isDisputedTaskClass;

/**
 * HYB-4.2: холодные классы — записей меньше minRuns (по умолчанию
 * MIN_RUNS_FOR_DECISION). Явное правило: холодные классы исключаются из
 * canary-скоупа, а не трактуются как спорные по умолчанию.
 */
export function listColdCapabilityClasses(thresholds: CapabilityThresholds = {}): string[] {
  const minRuns = thresholds.minRuns ?? MIN_RUNS_FOR_DECISION;
  const rows = getDb().prepare("SELECT * FROM capability_map ORDER BY task_type ASC").all() as Record<
    string,
    unknown
  >[];
  const cold = new Set<string>();
  for (const row of rows) {
    const record = rowToRecord(row);
    if (record.runsTotal < minRuns) cold.add(record.taskType);
  }
  return [...cold].sort();
}

/**
 * Записывает исход гейта и обновляет статистику скользящим средним.
 *
 * Возвращает актуальную запись карты — её же удобно логировать вместе с
 * решением роутера, чтобы видеть, на каких данных он остановился.
 */
export function recordCapabilityOutcome(outcome: CapabilityOutcome): CapabilityRecord {
  const key = requireTaskType(outcome.taskType);
  if (typeof outcome.passed !== "boolean") {
    throw new Error("Исход гейта должен быть boolean (passed).");
  }
  // QA-HYB-8: неизвестная стоимость — не 0-слагаемое, разбавляющее среднее.
  // При обновлении текущее avg_cost_usd сохраняется как есть; 0 допустим
  // только при первой строке (колонка NOT NULL DEFAULT 0).
  const cost = outcome.costUsd === undefined ? undefined : requireNonNegative(outcome.costUsd, "costUsd");
  const time = outcome.timeMs === undefined ? 0 : requireNonNegative(outcome.timeMs, "timeMs");
  const model = (outcome.model ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const passed = outcome.passed ? 1 : 0;
  const attempts = outcome.attempts === undefined ? undefined : requireAttempts(outcome.attempts);
  if (outcome.firstPass !== undefined && typeof outcome.firstPass !== "boolean") {
    throw new Error("Признак firstPass должен быть boolean.");
  }
  // B13: без явного признака успех считается первым, если попытка одна
  // (или число попыток не передано — обратная совместимость).
  const firstPass = passed === 1 && (outcome.firstPass ?? (attempts === undefined || attempts === 1));
  const firstPassIncrement = firstPass ? 1 : 0;

  return withTransaction(() => {
    const db = getDb();
    const timestamp = nowIso();
    const existing = getCapability(key);
    if (!existing) {
      db.prepare(
        `INSERT INTO capability_map (
           task_type, model, runs_total, runs_passed, first_pass_count, success_rate,
           avg_cost_usd, avg_time_ms, last_10_runs, created_at, updated_at
         ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        key,
        model,
        passed,
        firstPassIncrement,
        passed,
        cost ?? 0,
        time,
        JSON.stringify([passed]),
        timestamp,
        timestamp,
      );
    } else {
      const runsTotal = existing.runsTotal + 1;
      const runsPassed = existing.runsPassed + passed;
      const avgCost =
        cost === undefined ? existing.avgCostUsd : (existing.avgCostUsd * existing.runsTotal + cost) / runsTotal;
      const avgTime = (existing.avgTimeMs * existing.runsTotal + time) / runsTotal;
      const recent = [...existing.last10Runs, passed].slice(-RECENT_RUNS_LIMIT);
      db.prepare(
        `UPDATE capability_map
            SET model = ?, runs_total = ?, runs_passed = ?,
                first_pass_count = COALESCE(first_pass_count, 0) + ?,
                success_rate = ?, avg_cost_usd = ?, avg_time_ms = ?,
                last_10_runs = ?, updated_at = ?
          WHERE task_type = ?`,
      ).run(
        model,
        runsTotal,
        runsPassed,
        firstPassIncrement,
        runsPassed / runsTotal,
        avgCost,
        avgTime,
        JSON.stringify(recent),
        timestamp,
        key,
      );
    }
    const record = getCapability(key);
    if (!record) {
      throw new Error(`Capability Map: запись для ${key} не сохранилась.`);
    }
    return record;
  });
}

/**
 * ST-121.2: подключает публичный `CapabilityRouter.learn(outcome)` к исходам
 * гейтов, которые execution path пишет в `gate_outcomes`. Состояние роутера
 * строится из durable `capability_map`, поэтому обучение переживает рестарт
 * процесса; `persist: false` используют там, где ledger уже обновил карту
 * через `recordGateVerdict` (эскалация и registered-рекордер).
 */
export function capabilityRouterLearn(
  outcome: CapabilityLearningOutcome,
  options: { persist?: boolean } = {},
): CapabilityLearningDecision {
  const key = requireTaskType(outcome.taskType);
  const existing = getCapability(key);
  const routes: Record<string, CapabilityLearningRecord> = {};
  if (existing) {
    const record: CapabilityLearningRecord = {
      taskType: existing.taskType,
      model: existing.model,
      runsTotal: existing.runsTotal,
      runsPassed: existing.runsPassed,
      firstPassCount: existing.firstPassCount,
      firstPassRate: existing.firstPassRate,
      successRate: existing.successRate,
      decayedSuccessRate: existing.decayedSuccessRate,
      effectiveSuccessRate: existing.effectiveSuccessRate,
      last10Runs: [...existing.last10Runs],
    };
    routes[key] = record;
  }
  const snapshot: CapabilityRouterSnapshot = {
    version: CAPABILITY_ROUTER_SNAPSHOT_VERSION,
    thresholds: {
      localSuccess: LOCAL_SUCCESS_THRESHOLD,
      cloudFailure: CLOUD_FAILURE_THRESHOLD,
      minRuns: MIN_RUNS_FOR_DECISION,
    },
    learnedOverridesStatic: false,
    routes,
  };
  const router = createCapabilityRouter({}, snapshot);
  const decision = router.learn({ ...outcome, taskType: key });
  if (options.persist !== false) {
    recordCapabilityOutcome({
      taskType: key,
      ...(outcome.model ? { model: outcome.model } : {}),
      passed: outcome.passed,
      ...(outcome.attempts === undefined ? {} : { attempts: outcome.attempts }),
      ...(outcome.firstPass === undefined ? {} : { firstPass: outcome.firstPass }),
    });
  }
  return decision;
}

/**
 * Решение слоя 2 по порогам (0 токенов).
 *
 * Пороги применяются к `effectiveSuccessRate` — 0.7 затухающего success rate
 * последних прогонов плюс 0.3 first-pass rate (B13), а не к кумулятивному
 * success rate. Поэтому старые успехи не перевешивают свежие провалы.
 *
 * - данных меньше `minRuns` → `explore` (решает слой 3);
 * - `effectiveSuccessRate ≥ 0.85` → `local`;
 * - `effectiveSuccessRate ≤ 0.30` → `cloud` (эскалация);
 * - между порогами → `review` (нужен человек или облачный ревьюер).
 */
export function decideCapabilityRoute(taskType: string, thresholds: CapabilityThresholds = {}): CapabilityDecision {
  const key = requireTaskType(taskType);
  const localSuccess = thresholds.localSuccess ?? LOCAL_SUCCESS_THRESHOLD;
  const cloudFailure = thresholds.cloudFailure ?? CLOUD_FAILURE_THRESHOLD;
  const minRuns = thresholds.minRuns ?? MIN_RUNS_FOR_DECISION;
  if (localSuccess <= cloudFailure) {
    throw new Error("Порог localSuccess должен быть больше cloudFailure.");
  }

  const capability = getCapability(key);
  const effectiveSuccessRate = capability?.effectiveSuccessRate ?? 0;
  const decayedSuccessRate = capability?.decayedSuccessRate ?? 0;
  const firstPassRate = capability?.firstPassRate ?? 0;
  if (!capability || capability.runsTotal < minRuns) {
    return {
      taskType: key,
      target: "explore",
      reason: "no-data",
      successRate: capability?.successRate ?? 0,
      effectiveSuccessRate,
      decayedSuccessRate,
      firstPassRate,
      runsTotal: capability?.runsTotal ?? 0,
      capability,
    };
  }

  // TI-31: широкая неопределённость при точечном local/cloud → abstain/review.
  // Поля abstain/uncertaintyWidth присутствуют только в этой ветке.
  if (thresholds.uncertaintyAbstain === true && capability.runsTotal >= minRuns) {
    const interval = betaPosteriorInterval(capability.runsPassed, capability.runsTotal);
    const maxWidth = thresholds.betaCiWidthMax ?? CAPABILITY_ABSTAIN_DEFAULT_CI_WIDTH;
    if (interval.width > maxWidth) {
      return {
        taskType: key,
        target: "review",
        reason: "review",
        successRate: capability.successRate,
        effectiveSuccessRate,
        decayedSuccessRate,
        firstPassRate,
        runsTotal: capability.runsTotal,
        capability,
        abstain: true,
        uncertaintyWidth: interval.width,
      };
    }
  }

  if (effectiveSuccessRate >= localSuccess) {
    return {
      taskType: key,
      target: "local",
      reason: "local-reliable",
      successRate: capability.successRate,
      effectiveSuccessRate,
      decayedSuccessRate,
      firstPassRate,
      runsTotal: capability.runsTotal,
      capability,
    };
  }

  if (effectiveSuccessRate <= cloudFailure) {
    return {
      taskType: key,
      target: "cloud",
      reason: "escalate",
      successRate: capability.successRate,
      effectiveSuccessRate,
      decayedSuccessRate,
      firstPassRate,
      runsTotal: capability.runsTotal,
      capability,
    };
  }

  return {
    taskType: key,
    target: "review",
    reason: "review",
    successRate: capability.successRate,
    effectiveSuccessRate,
    decayedSuccessRate,
    firstPassRate,
    runsTotal: capability.runsTotal,
    capability,
  };
}

/**
 * ST-51.1: записывает адаптер и его eval-оценки в capability_map.
 *
 * Строка живая: повторная запись заменяет агрегат, а не накапливает его,
 * потому что eval — это снимок метрик, а не очередной исход гейта. Имя
 * задачи — `adapter:<id>`, ссылка на веса — `offline://adapter/<id>`.
 */
export interface LoraAdapterCapabilityInput {
  adapterId: string;
  metrics: LoraEvalMetrics;
  /** Необязательная стоимость инференса адаптера для карты. */
  costUsd?: number;
  /** Необязательное время инференса адаптера для карты. */
  timeMs?: number;
}

export function recordLoraAdapterCapability(input: LoraAdapterCapabilityInput): CapabilityRecord {
  if (!input || typeof input !== "object") {
    throw new Error("LORA_CAPABILITY_INPUT_REQUIRED: нужен объект оценки адаптера.");
  }
  const adapterId = input.adapterId.trim();
  if (adapterId === "") {
    throw new Error("LORA_ADAPTER_ID_REQUIRED: нужен непустой adapterId.");
  }
  const metrics = input.metrics;
  if (
    !metrics ||
    typeof metrics !== "object" ||
    !Number.isFinite(metrics.successRate) ||
    !Number.isFinite(metrics.firstPassRate) ||
    !Number.isInteger(metrics.cases) ||
    metrics.cases <= 0 ||
    metrics.successRate < 0 ||
    metrics.successRate > 1 ||
    metrics.firstPassRate < 0 ||
    metrics.firstPassRate > 1
  ) {
    throw new Error("LORA_METRICS_INVALID: нужны successRate/firstPassRate в [0,1] и cases > 0.");
  }
  // QA-HYB-8: как в recordCapabilityOutcome — unknown не разбавляет среднее.
  const cost = input.costUsd === undefined ? undefined : requireNonNegative(input.costUsd, "costUsd");
  const time = input.timeMs === undefined ? 0 : requireNonNegative(input.timeMs, "timeMs");
  const key = loraAdapterTaskType(adapterId);
  const runsTotal = Math.max(1, Math.round(metrics.cases));
  const runsPassed = Math.min(runsTotal, Math.round(metrics.successRate * runsTotal));
  const firstPassCount = Math.min(runsTotal, Math.round(metrics.firstPassRate * runsTotal));
  const model = loraAdapterRef(adapterId);

  return withTransaction(() => {
    const db = getDb();
    const timestamp = nowIso();
    const existing = getCapability(key);
    if (!existing) {
      db.prepare(
        `INSERT INTO capability_map (
           task_type, model, runs_total, runs_passed, first_pass_count, success_rate,
           avg_cost_usd, avg_time_ms, last_10_runs, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`,
      ).run(
        key,
        model,
        runsTotal,
        runsPassed,
        firstPassCount,
        metrics.successRate,
        cost ?? 0,
        time,
        timestamp,
        timestamp,
      );
    } else {
      db.prepare(
        `UPDATE capability_map
            SET model = ?, runs_total = ?, runs_passed = ?, first_pass_count = ?,
                success_rate = ?, avg_cost_usd = ?, avg_time_ms = ?, last_10_runs = '[]',
                updated_at = ?
          WHERE task_type = ?`,
      ).run(
        model,
        runsTotal,
        runsPassed,
        firstPassCount,
        metrics.successRate,
        cost ?? existing.avgCostUsd,
        time,
        timestamp,
        key,
      );
    }
    const record = getCapability(key);
    if (!record) {
      throw new Error(`Capability Map: запись адаптера ${adapterId} не сохранилась.`);
    }
    return record;
  });
}

/** Читает запись адаптера из capability map; null, если её ещё нет. */
export function getLoraAdapterCapability(adapterId: string): LoraAdapterCapability | null {
  const id = adapterId.trim();
  if (id === "") return null;
  const record = getCapability(loraAdapterTaskType(id));
  if (!record) return null;
  return {
    adapterId: id,
    adapterRef: record.adapterRef ?? loraAdapterRef(id),
    capability: record,
  };
}

/** Все адаптеры в capability map, сначала недавно обновлённые. */
export function listLoraAdapterCapabilities(limit = 100): LoraAdapterCapability[] {
  const capped = Math.max(1, Math.floor(limit));
  const rows = getDb()
    .prepare("SELECT * FROM capability_map WHERE task_type LIKE ? ORDER BY updated_at DESC, task_type ASC LIMIT ?")
    .all(`${LORA_ADAPTER_TASK_PREFIX}%`, capped) as Record<string, unknown>[];
  const entries: LoraAdapterCapability[] = [];
  for (const record of rows.map(rowToRecord)) {
    const adapterId = loraAdapterIdFromTaskType(record.taskType);
    if (!adapterId) continue;
    entries.push({
      adapterId,
      adapterRef: record.adapterRef ?? loraAdapterRef(adapterId),
      capability: record,
    });
  }
  return entries;
}

export interface LoraRouteOptions {
  /** Адаптер, чью запись читаем из capability map. */
  adapterId?: string;
  /** Результат офлайн-eval; без него shadow не включается. */
  evalResult?: LoraAdapterEval | null;
  thresholds?: CapabilityThresholds;
}

export interface CapabilityRouteWithLora {
  /** Существующее решение слоя 2 по обычной задаче. */
  base: CapabilityDecision;
  /** Только shadow-подсказка; реальная цель остаётся base.target. */
  adapter: LoraShadowRoute;
}

/**
 * ST-51.2: обычный маршрут + теневой маршрут адаптера.
 *
 * Адаптер не меняет `base.target` и не получает трафик: решение несёт лишь
 * `shadow: true` и eval-lift, если офлайн-оценка прошла и дала прирост.
 */
export function decideCapabilityRouteWithLora(
  taskType: string,
  options: LoraRouteOptions = {},
): CapabilityRouteWithLora {
  const base = decideCapabilityRoute(taskType, options.thresholds);
  const adapter = options.adapterId ? getLoraAdapterCapability(options.adapterId) : null;
  return {
    base,
    adapter: routeLoraAdapterThroughShadow({
      baseTarget: base.target,
      adapter,
      evalResult: options.evalResult ?? null,
    }),
  };
}

/** Готова ли таблица карты (для диагностики и тестов миграции). */
export function isCapabilityMapReady(): boolean {
  const rows = getDb()
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'capability_map'")
    .all() as { name?: string }[];
  return rows.length > 0;
}

/* ------------------------------------------------------------------------- *
 * ARCH-3: flake-aware вердикт гейта
 * ------------------------------------------------------------------------- */

/** Сколько флаков одного гейта переводят его в карантин. */
export const FLAKE_QUARANTINE_THRESHOLD = 2;

/** Срок карантина в часах — карантин истекает, а не блокирует навсегда. */
export const GATE_QUARANTINE_HOURS = 24;

const GATE_QUARANTINE_SETTING_KEY = "gate_quarantine";

const GATE_VERDICT_SET: ReadonlySet<string> = new Set<GateVerdict>(["pass", "fail", "flake", "infra_fail"]);

interface GateQuarantineEntry {
  flakeCount: number;
  quarantinedUntil: string | null;
}

type GateQuarantineState = Record<string, GateQuarantineEntry>;

/** Вход записи вердикта гейта (ARCH-3.1 + ARCH-3.2). */
export interface GateVerdictRecord {
  /** Идемпотентный ключ строки ledger `gate_outcomes`. */
  outcomeKey: string;
  /** Тип задачи, к которому относится гейт. */
  taskType: string;
  /** Стабильный ключ самого гейта (команда/хук); по нему считается карантин. */
  gateKey: string;
  verdict: GateVerdict;
  /** На какой попытке гейт прошёл (или сколько попыток всего при провале). */
  attemptsToPass: number;
  /** Прошёл ли гейт с первой попытки. */
  firstPass: boolean;
  runId?: string;
  stepId?: string;
  stepName?: string;
  missionId?: string;
  gateType?: string;
  reason?: string;
  /** B-1: экономика вердикта; пишется в gate_outcomes, не в capability_map. */
  tokens?: number;
  costUsd?: number;
  timeMs?: number;
  model?: string;
  evidencePath?: string;
  gateHash?: string;
  /**
   * ST-132.1: вызывающий уже записал ledger-строку с этим `outcomeKey` в рамках
   * ТОГО ЖЕ логического события (registered-recorder: сначала `writeGateOutcome`
   * с executor/hashes/provenance, затем этот вызов ради capability_map).
   * Тогда существующая строка — не replay: capability обновляется сейчас, а
   * повторный вызов без флага остаётся no-op. Ставить флаг может только код,
   * который сам только что записал строку; replay самого события вызывающая
   * сторона обязана отсекать раньше (registered-путь — завершённым шагом).
   */
  ledgerAlreadyWritten?: boolean;
}

/** Результат записи вердикта: что попало в ledger, карту и карантин. */
export interface GateVerdictResult {
  ledgerId: number;
  verdict: GateVerdict;
  /** Стабильные pass/fail обновляют карту; flake/infra_fail — никогда. */
  capabilityUpdated: boolean;
  capability: CapabilityRecord | null;
  quarantined: boolean;
  quarantineUntil: string | null;
  /** Предупреждение пользователю/в отчёте (для flake и infra_fail). */
  warning: string | null;
}

function requireGateKey(value: string | undefined): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("ARCH-3: нужен непустой gateKey гейта.");
  }
  return value.trim();
}

function readQuarantineState(): GateQuarantineState {
  const raw = getSetting<unknown>(GATE_QUARANTINE_SETTING_KEY, {});
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as GateQuarantineState) : {};
}

/** Не истёкший ли карантин (ISO-строка или null). */
function activeQuarantine(entry: GateQuarantineEntry | undefined, nowMs: number): string | null {
  if (!entry?.quarantinedUntil) return null;
  const until = Date.parse(entry.quarantinedUntil);
  return Number.isFinite(until) && until > nowMs ? entry.quarantinedUntil : null;
}

/**
 * ARCH-3.1/3.2: пишет вердикт в ledger, обновляет карту ТОЛЬКО для стабильных
 * pass/fail и ведёт карантин флакующих гейтов с предупреждением.
 *
 * Ledger — единственный источник истины: строка gate_outcomes создаётся через
 * {@link recordGateOutcome} с hash-цепочкой. Capability Map — агрегат, поэтому
 * `flake` (прошёл со 2-й попытки) и `infra_fail` в неё не попадают: шум и
 * инфраструктура не должны портить статистику исполнителя.
 *
 * ST-132.1: повтор того же `outcomeKey` — no-op для агрегатов: capability_map
 * и карантин не пересчитываются, возвращается существующая строка ledger с
 * `capabilityUpdated: false`. Двойной счёт одного исхода исключён на уровне записи.
 * Исключение — registered-recorder: он сначала пишет ledger-строку сам
 * (`writeGateOutcome` с provenance), затем зовёт этот метод ради карты с
 * `ledgerAlreadyWritten: true`; существующая строка тогда не replay.
 */
export function recordGateVerdict(record: GateVerdictRecord, now: Date = new Date()): GateVerdictResult {
  if (record === null || typeof record !== "object") {
    throw new Error("ARCH-3: нужен объект вердикта гейта.");
  }
  if (!GATE_VERDICT_SET.has(record.verdict)) {
    throw new Error(`ARCH-3: неизвестный вердикт гейта: ${String(record.verdict)}.`);
  }
  if (typeof record.firstPass !== "boolean") {
    throw new Error("ARCH-3: firstPass должен быть boolean.");
  }
  if (!Number.isInteger(record.attemptsToPass) || record.attemptsToPass < 1) {
    throw new Error("ARCH-3: attemptsToPass должен быть целым ≥ 1.");
  }
  if (typeof record.outcomeKey !== "string" || record.outcomeKey.trim() === "") {
    throw new Error("ARCH-3: нужен непустой outcomeKey для ledger.");
  }
  const taskType = requireTaskType(record.taskType);
  const gateKey = requireGateKey(record.gateKey ?? record.stepName ?? record.taskType);
  const nowMs = now.getTime();

  return withTransaction(() => {
    // ST-132.1: идемпотентность по outcome_key ДО записи ledger. Сам
    // recordGateOutcome идемпотентен, но без этого гарда каждый replay того же
    // ключа повторно увеличивал capability_map и счётчик флаков карантина.
    const outcomeKey = record.outcomeKey.trim();
    const existingRow = getDb().prepare("SELECT id FROM gate_outcomes WHERE outcome_key = ?").get(outcomeKey) as
      { id: number } | undefined;
    if (existingRow && !record.ledgerAlreadyWritten) {
      const state = readQuarantineState();
      const active = activeQuarantine(state[gateKey], nowMs);
      return {
        ledgerId: existingRow.id,
        verdict: record.verdict,
        capabilityUpdated: false,
        capability: getCapability(taskType),
        quarantined: Boolean(active),
        quarantineUntil: active,
        warning: null,
      };
    }
    const ledger = recordGateOutcome({
      outcomeKey,
      missionId: record.missionId ?? null,
      runId: record.runId ?? null,
      stepId: record.stepId ?? null,
      stepName: record.stepName ?? null,
      taskType,
      gateType: record.gateType ?? null,
      verdict: record.verdict,
      attemptsToPass: record.attemptsToPass,
      firstPass: record.firstPass,
      routeReason: record.reason ?? null,
      evidencePath: record.evidencePath ?? null,
      gateHash: record.gateHash ?? null,
      modelVersion: record.model ?? null,
      // B-1: экономика вердикта пишется в тот же ledger-ряд; вне hash-цепочки.
      tokens: record.tokens ?? null,
      costUsd: record.costUsd ?? null,
    });

    let capability: CapabilityRecord | null = null;
    let capabilityUpdated = false;
    if (record.verdict === "pass" || record.verdict === "fail") {
      capability = recordCapabilityOutcome({
        taskType,
        passed: record.verdict === "pass",
        attempts: record.attemptsToPass,
        firstPass: record.verdict === "pass" && record.firstPass,
        costUsd: record.costUsd,
        timeMs: record.timeMs,
        model: record.model,
      });
      capabilityUpdated = true;
    } else {
      capability = getCapability(taskType);
    }

    const state = readQuarantineState();
    const previous: GateQuarantineEntry = state[gateKey] ?? { flakeCount: 0, quarantinedUntil: null };
    // Истёкший карантин сбрасываем: он не блокирует гейт навсегда. Счётчик
    // флаков при этом сохраняется, если карантина ещё не было вовсе.
    const expired = Boolean(previous.quarantinedUntil) && !activeQuarantine(previous, nowMs);
    const base: GateQuarantineEntry = expired ? { flakeCount: 0, quarantinedUntil: null } : { ...previous };
    let entry: GateQuarantineEntry = { ...base };
    let quarantined = false;
    let quarantineUntilIso: string | null = base.quarantinedUntil;
    let warning: string | null = null;

    if (record.verdict === "flake") {
      entry.flakeCount += 1;
      if (entry.flakeCount >= FLAKE_QUARANTINE_THRESHOLD && !activeQuarantine(entry, nowMs)) {
        const until = new Date(nowMs + GATE_QUARANTINE_HOURS * 60 * 60 * 1000);
        quarantineUntilIso = until.toISOString();
        entry.quarantinedUntil = quarantineUntilIso;
      }
      quarantined = Boolean(activeQuarantine(entry, nowMs));
      if (quarantined) {
        warning =
          `Гейт «${gateKey}» нестабилен (${entry.flakeCount} флаков): ` +
          `выдан карантин до ${quarantineUntilIso}. Результат гейта нестабилен и не обучает capability_map.`;
      }
    } else if (record.verdict === "infra_fail") {
      quarantined = Boolean(activeQuarantine(entry, nowMs));
      warning =
        `Гейт «${gateKey}» завершился инфраструктурной ошибкой: ` +
        `${record.reason ?? "причина не указана"}. Вердикт infra_fail отделён от flakes и не обучает capability_map.`;
    } else {
      // Стабильный pass/fail — признак выздоровления гейта: снимаем карантин.
      entry = { flakeCount: 0, quarantinedUntil: null };
      quarantineUntilIso = null;
      quarantined = false;
    }

    state[gateKey] = entry;
    setSetting(GATE_QUARANTINE_SETTING_KEY, state);

    return {
      ledgerId: ledger.id,
      verdict: record.verdict,
      capabilityUpdated,
      capability,
      quarantined,
      quarantineUntil: quarantineUntilIso,
      warning,
    };
  });
}

export interface CapabilityRebuildSummary {
  ledgerRows: number;
  replayedRows: number;
  taskTypes: number;
  preservedAdapterRows: number;
}

/**
 * ST-135 (WAVE-3b): класс для replay пересобирается из ledger, а не из имени.
 * Строки registered-recorder исторически писались с name-derived классом
 * (ST-132.1) — для них класс выводится из сохранённого списка инструментов
 * прогона (history.allowed_tools); прочие строки сохраняют записанный класс.
 */
function deriveReplayTaskType(row: { executor: unknown; taskType: unknown; allowedTools: unknown }): string {
  if (row.executor === "registered-recorder") {
    try {
      const parsed: unknown = typeof row.allowedTools === "string" ? JSON.parse(row.allowedTools) : row.allowedTools;
      if (Array.isArray(parsed)) {
        const tools = parsed.filter((tool): tool is string => typeof tool === "string" && tool.length > 0);
        if (tools.length > 0) return inferTaskClassFromTools(tools);
      }
    } catch {
      // fallthrough to mission below
    }
    return "mission";
  }
  const stored = typeof row.taskType === "string" ? row.taskType.trim() : "";
  return stored || "mission";
}

/**
 * ST-135 (WAVE-3b): пересборка проекции capability_map из иммутабельного
 * ledger gate_outcomes. Ledger не изменяется (hash-цепочка цела);
 * карантин гейтов (операционное состояние в settings) не трогается;
 * строки adapter:* (LoRA-адаптеры) сохраняются. Идемпотентно: delete+replay.
 */
export function rebuildCapabilityMapFromLedger(): CapabilityRebuildSummary {
  return withTransaction(() => {
    const db = getDb();
    const preservedRow = db
      .prepare("SELECT COUNT(*) AS c FROM capability_map WHERE task_type LIKE 'adapter:%'")
      .get() as { c: number };
    const rows = db
      .prepare(
        "SELECT go.id AS id, go.executor AS executor, go.task_type AS task_type, go.verdict AS verdict, " +
          "go.attempts_to_pass AS attempts_to_pass, go.first_pass AS first_pass, go.model_version AS model_version, " +
          "go.cost_usd AS cost_usd, go.gate_duration_ms AS gate_duration_ms, h.allowed_tools AS allowed_tools " +
          "FROM gate_outcomes go " +
          "LEFT JOIN runs r ON r.id = go.run_id " +
          "LEFT JOIN history h ON h.id = CAST(json_extract(r.metadata_json, '$.registeredHistoryId') AS INTEGER) " +
          "ORDER BY go.id ASC",
      )
      .all() as Record<string, unknown>[];
    const outcomes = rows
      .filter((row) => row.verdict === "pass" || row.verdict === "fail")
      .map((row) => ({
        taskType: deriveReplayTaskType({
          executor: row.executor,
          taskType: row.task_type,
          allowedTools: row.allowed_tools,
        }),
        passed: row.verdict === "pass",
        attempts: (row.attempts_to_pass as number | null) ?? undefined,
        firstPass: row.first_pass == null ? undefined : Boolean(row.first_pass),
        costUsd: (row.cost_usd as number | null) ?? undefined,
        timeMs: (row.gate_duration_ms as number | null) ?? undefined,
        model: (row.model_version as string | null) ?? undefined,
      }));
    const aggregates = foldCapabilityOutcomes(outcomes);
    // ST-135 merge: заменяем только типы из replay; строки без ledger
    // (pre-ledger legacy) и adapter:% сохраняются.
    if (aggregates.length > 0) {
      const replayKeys = aggregates.map((aggregate) => aggregate.taskType);
      db.prepare(
        "DELETE FROM capability_map WHERE task_type NOT LIKE 'adapter:%' AND task_type IN (" +
          replayKeys.map(() => "?").join(",") +
          ")",
      ).run(...replayKeys);
    }
    const timestamp = nowIso();
    const insert = db.prepare(
      "INSERT INTO capability_map (task_type, model, runs_total, runs_passed, first_pass_count, success_rate, avg_cost_usd, avg_time_ms, last_10_runs, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const aggregate of aggregates) {
      insert.run(
        aggregate.taskType,
        aggregate.model,
        aggregate.runsTotal,
        aggregate.runsPassed,
        aggregate.firstPassCount,
        aggregate.successRate,
        aggregate.avgCostUsd,
        aggregate.avgTimeMs,
        JSON.stringify(aggregate.last10Runs),
        timestamp,
        timestamp,
      );
    }
    return {
      ledgerRows: rows.length,
      replayedRows: outcomes.length,
      taskTypes: aggregates.length,
      preservedAdapterRows: Number(preservedRow.c),
    };
  });
}

/**
 * QW-1: измеренная матрица класс×исполнитель×модель из иммутабельного ledger
 * `gate_outcomes` (без новой таблицы и без изменения SCHEMA_VERSION). Пустая
 * выборка честно означает «данных ещё нет» — вызывающий использует шаблон
 * реестра local → cloud_free → cloud_paid.
 */
export interface ExecutorPerformanceRow {
  taskType: string;
  executor: string;
  modelVersion: string | null;
  tier: ExecutorPriceTier | "unknown";
  signals: number;
  passed: number;
  firstPassSignals: number;
  firstPassRate: number;
  avgCostUsd: number | null;
}

export function listExecutorPerformance(limit = 500): ExecutorPerformanceRow[] {
  const max = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(5000, Math.floor(Number(limit)))) : 500;
  const rows = getDb()
    .prepare(
      "SELECT task_type AS task_type, executor AS executor, model_version AS model_version, " +
        "COUNT(*) AS signals, " +
        "SUM(CASE WHEN verdict = 'pass' THEN 1 ELSE 0 END) AS passed, " +
        "SUM(CASE WHEN first_pass = 1 THEN 1 ELSE 0 END) AS first_pass_signals, " +
        "SUM(CASE WHEN cost_usd IS NOT NULL THEN cost_usd ELSE 0 END) AS cost_sum, " +
        "SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS cost_count " +
        "FROM gate_outcomes " +
        "WHERE verdict IN ('pass', 'fail') AND task_type IS NOT NULL AND TRIM(task_type) <> '' " +
        "AND executor IS NOT NULL AND TRIM(executor) <> '' " +
        "GROUP BY task_type, executor, model_version " +
        "ORDER BY task_type ASC, executor ASC, COALESCE(model_version, '') ASC " +
        "LIMIT ?",
    )
    .all(max) as Record<string, unknown>[];
  return rows.map((row) => {
    const taskType = normalizeTaskType(typeof row.task_type === "string" ? row.task_type : "");
    const executor = (typeof row.executor === "string" ? row.executor : "").trim();
    const rawModel = typeof row.model_version === "string" ? row.model_version.trim() : "";
    const signals = Number(row.signals) || 0;
    const passed = Number(row.passed) || 0;
    const firstPassSignals = Number(row.first_pass_signals) || 0;
    const costCount = Number(row.cost_count) || 0;
    const avgCostUsd = costCount > 0 ? (Number(row.cost_sum) || 0) / costCount : null;
    return {
      taskType,
      executor,
      modelVersion: rawModel || null,
      tier: inferExecutorPriceTier(executor, avgCostUsd),
      signals,
      passed,
      firstPassSignals,
      firstPassRate: signals > 0 ? firstPassSignals / signals : 0,
      avgCostUsd,
    };
  });
}

/**
 * QW-1: авто-выбор исполнителя по типу задачи на основе ledger-матрицы и
 * декларативного реестра. Advisory: вызывающий сам решает, применять ли его
 * к маршруту (онлайн-обучение и смена hot-path не выполняются).
 */
export function selectExecutorFromLedger(
  taskType: string,
  options: {
    registry?: readonly ExecutorRegistryEntry[] | ExecutorRegistryConfig;
    minSignals?: number;
  } = {},
): ExecutorSelection {
  return selectExecutorForTask(taskType, {
    registry: options.registry,
    minSignals: options.minSignals,
    performance: listExecutorPerformance(5000),
  });
}

/** Находится ли гейт в карантине на момент `now` (истёкший — уже нет). */
export function isGateQuarantined(gateKey: string, now: Date = new Date()): boolean {
  const key = requireGateKey(gateKey);
  const entry = readQuarantineState()[key];
  return Boolean(activeQuarantine(entry, now.getTime()));
}

/** Текст предупреждения для пользователя/отчёта, если гейт в карантине. */
export function getGateQuarantineWarning(gateKey: string, now: Date = new Date()): string | null {
  const key = requireGateKey(gateKey);
  const entry = readQuarantineState()[key];
  const until = activeQuarantine(entry, now.getTime());
  return until ? `Гейт «${key}» в карантине до ${until}: результаты нестабильны, повторите позже.` : null;
}

/** Снимок карантинов для отчёта (с пометкой истёкших). */
export function listGateQuarantines(now: Date = new Date()): {
  gateKey: string;
  flakeCount: number;
  quarantinedUntil: string | null;
  expired: boolean;
}[] {
  const state = readQuarantineState();
  return Object.keys(state).map((gateKey) => {
    const entry = state[gateKey];
    const active = activeQuarantine(entry, now.getTime());
    return {
      gateKey,
      flakeCount: entry.flakeCount,
      quarantinedUntil: entry.quarantinedUntil,
      expired: !active && Boolean(entry.quarantinedUntil),
    };
  });
}

/* ------------------------------------------------------------------------- *
 * EV-2.3: расход capped explore-бюджета (settings, без миграции схемы)
 * ------------------------------------------------------------------------- */

const EXPLORE_BUDGET_SETTING_KEY = "explore_budget_v1";

export type ExploreBudgetState = Record<string, ExploreUsage>;

function readExploreBudgetState(): ExploreBudgetState {
  const raw = getSetting<unknown>(EXPLORE_BUDGET_SETTING_KEY, {});
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as ExploreBudgetState) : {};
}

/** Окно бюджета — UTC-сутки; расход прошлого окна не переносится. */
function exploreWindowStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

/** Текущий расход по типу задачи (новое окно — обнуление). */
export function getExploreUsage(taskType: string, now: Date = new Date()): ExploreUsage {
  const key = requireTaskType(taskType);
  const entry = readExploreBudgetState()[key];
  if (entry?.windowStart !== exploreWindowStart(now)) return emptyExploreUsage();
  return {
    runs: Math.max(0, Math.floor(Number(entry.runs) || 0)),
    tokens: Math.max(0, Math.floor(Number(entry.tokens) || 0)),
    windowStart: entry.windowStart,
  };
}

/**
 * EV-2.3: списывает один explore-запуск и оценённые токены ДО старта
 * исполнителя. Состояние живёт в settings и не требует миграции схемы.
 */
export function consumeExploreUsage(taskType: string, tokens = 0, now: Date = new Date()): ExploreUsage {
  const key = requireTaskType(taskType);
  if (!Number.isFinite(tokens) || tokens < 0) {
    throw new Error(`EV-2.3: tokens должен быть неотрицательным числом, получено ${tokens}.`);
  }
  return withTransaction(() => {
    const state = readExploreBudgetState();
    const windowStart = exploreWindowStart(now);
    const current = getExploreUsage(key, now);
    const next: ExploreUsage = {
      runs: (current.windowStart === windowStart ? current.runs : 0) + 1,
      tokens: (current.windowStart === windowStart ? current.tokens : 0) + Math.floor(tokens),
      windowStart,
    };
    state[key] = next;
    setSetting(EXPLORE_BUDGET_SETTING_KEY, state);
    return { ...next };
  });
}

/* TI-24: недельный денежный расход explore (отдельный ключ; окно — понедельник UTC). */
const EXPLORE_COST_SETTING_KEY = "explore_cost_v1";

interface ExploreCostEntry {
  costUsd: number;
  windowStart: string;
}

function exploreCostWindowStart(now: Date): string {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const offset = (day.getUTCDay() + 6) % 7; // понедельник = 0
  day.setUTCDate(day.getUTCDate() - offset);
  return day.toISOString();
}

function readExploreCostState(): Record<string, ExploreCostEntry> {
  const raw = getSetting<unknown>(EXPLORE_COST_SETTING_KEY, {});
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, ExploreCostEntry>) : {};
}

/** Накопленный USD explore за текущую неделю по типу задачи (0 вне окна). */
export function getExploreCostUsageUsd(taskType: string, now: Date = new Date()): number {
  const key = requireTaskType(taskType);
  const entry = readExploreCostState()[key];
  if (entry?.windowStart !== exploreCostWindowStart(now)) return 0;
  return Math.max(0, Number(entry.costUsd) || 0);
}

/** TI-24: списывает фактическую USD-стоимость explore-шага в недельную книгу. */
export function addExploreCostUsage(taskType: string, costUsd: number, now: Date = new Date()): number {
  const key = requireTaskType(taskType);
  if (!Number.isFinite(costUsd) || costUsd < 0) {
    throw new Error(`TI-24: costUsd должен быть неотрицательным числом, получено ${costUsd}.`);
  }
  return withTransaction(() => {
    const state = readExploreCostState();
    const windowStart = exploreCostWindowStart(now);
    const current = state[key]?.windowStart === windowStart ? Math.max(0, Number(state[key].costUsd) || 0) : 0;
    const next = current + costUsd;
    state[key] = { costUsd: next, windowStart };
    setSetting(EXPLORE_COST_SETTING_KEY, state);
    return next;
  });
}
