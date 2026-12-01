/**
 * ST-51: Capability map и LoRA-адаптеры.
 *
 * Слой связывает офлайн-оценку адаптера (LP-1.2) с capability map (слой 2
 * роутера), но не отдаёт адаптеру реальный трафик. Адаптер сначала попадает
 * в shadow с нулевой долей, затем — только после успешного сравнения — в
 * canary с долей 5%. Любой провал гейта возвращает откат с нулевыми долями.
 *
 * Все функции чистые: SQLite-запись адаптера живёт в capability-repo, а
 * решение о маршруте можно проверить без БД и без вызова модели.
 */
import type {
  LoraAdapterEval,
  LoraEvalMetrics,
  LoraRollout,
  LoraShadowComparison,
} from "./self-analysis.js";
import {
  LORA_CANARY_TRAFFIC_SHARE,
  LORA_SHADOW_TRAFFIC_SHARE,
  promoteShadowToCanary,
  rollbackLoraAdapter,
} from "./self-analysis.js";

/** Версия формата записи адаптера в capability map. */
export const LORA_CAPABILITY_VERSION = "1.0";

/** Префикс типа задачи для строки адаптера в capability_map. */
export const LORA_ADAPTER_TASK_PREFIX = "adapter:";

/** Символическая ссылка на веса: реальный файл создаётся офлайн-пайплайном. */
export const LORA_ADAPTER_REF_PREFIX = "offline://adapter/";

/** Минимальная структурная запись capability map, нужная роутеру. */
export interface LoraCapabilityRecord {
  taskType: string;
  model: string;
  runsTotal: number;
  runsPassed: number;
  firstPassCount: number;
  firstPassRate: number;
  successRate: number;
  decayedSuccessRate: number;
  effectiveSuccessRate: number;
  avgCostUsd: number;
  avgTimeMs: number;
  last10Runs: number[];
}

/** Запись адаптера, прочитанная из capability map. */
export interface LoraAdapterCapability {
  adapterId: string;
  adapterRef: string;
  capability: LoraCapabilityRecord;
}

/** Прирост метрик адаптера относительно эталона. */
export interface LoraEvalLift {
  successRate: number;
  firstPassRate: number;
  netEconomyUsd: number;
  cases: number;
  successRateDelta: number;
  firstPassRateDelta: number;
  netEconomyDeltaUsd: number;
  /** true, если ни одна метрика не ухудшилась и хотя бы одна выросла. */
  positive: boolean;
}

/** Тип задачи, под которым адаптер хранится в capability_map. */
export function loraAdapterTaskType(adapterId: string): string {
  const id = requireAdapterId(adapterId);
  return `${LORA_ADAPTER_TASK_PREFIX}${id}`;
}

/** Символическая ссылка `offline://adapter/<id>` для колонки model. */
export function loraAdapterRef(adapterId: string): string {
  const id = requireAdapterId(adapterId);
  return `${LORA_ADAPTER_REF_PREFIX}${id}`;
}

/** true для строк capability_map, созданных из адаптеров. */
export function isLoraAdapterTaskType(taskType: string): boolean {
  return typeof taskType === "string" && taskType.startsWith(LORA_ADAPTER_TASK_PREFIX);
}

/** Достаёт id адаптера из типа задачи; null для обычной задачи. */
export function loraAdapterIdFromTaskType(taskType: string): string | null {
  if (!isLoraAdapterTaskType(taskType)) return null;
  const id = taskType.slice(LORA_ADAPTER_TASK_PREFIX.length).trim();
  return id === "" ? null : id;
}

function requireAdapterId(adapterId: string): string {
  if (typeof adapterId !== "string" || adapterId.trim() === "") {
    throw new Error("LORA_ADAPTER_ID_REQUIRED: нужен непустой adapterId.");
  }
  return adapterId.trim();
}

function roundMetric(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function requireMetrics(metrics: LoraEvalMetrics, field: string): LoraEvalMetrics {
  const finite = (value: number): boolean => Number.isFinite(value);
  if (
    !metrics ||
    typeof metrics !== "object" ||
    !finite(metrics.successRate) ||
    !finite(metrics.firstPassRate) ||
    !finite(metrics.netEconomyUsd) ||
    !Number.isInteger(metrics.cases) ||
    metrics.cases <= 0 ||
    metrics.successRate < 0 ||
    metrics.successRate > 1 ||
    metrics.firstPassRate < 0 ||
    metrics.firstPassRate > 1
  ) {
    throw new Error(`LORA_METRICS_INVALID: ${field} содержит некорректные метрики.`);
  }
  return metrics;
}

/**
 * Считает eval-lift адаптера относительно эталона.
 * Метрики не мутируются; отрицательный lift виден явно.
 */
export function computeLoraEvalLift(evalResult: LoraAdapterEval): LoraEvalLift {
  if (evalResult?.kind !== "lora-adapter-eval") {
    throw new Error("LORA_EVAL_REQUIRED: нужен результат lora-adapter-eval.");
  }
  const current = requireMetrics(evalResult.metrics, "metrics");
  const baseline = requireMetrics(evalResult.baseline, "baseline");
  const successRateDelta = roundMetric(current.successRate - baseline.successRate);
  const firstPassRateDelta = roundMetric(current.firstPassRate - baseline.firstPassRate);
  const netEconomyDeltaUsd = roundMetric(current.netEconomyUsd - baseline.netEconomyUsd);
  const nonNegative =
    successRateDelta >= 0 && firstPassRateDelta >= 0 && netEconomyDeltaUsd >= 0;
  const improved =
    successRateDelta > 0 || firstPassRateDelta > 0 || netEconomyDeltaUsd > 0;
  return {
    successRate: current.successRate,
    firstPassRate: current.firstPassRate,
    netEconomyUsd: current.netEconomyUsd,
    cases: current.cases,
    successRateDelta,
    firstPassRateDelta,
    netEconomyDeltaUsd,
    positive: nonNegative && improved,
  };
}

export type LoraShadowRouteReason =
  | "no-adapter"
  | "eval-missing"
  | "eval-failed"
  | "adapter-mismatch"
  | "no-lift"
  | "shadow-only";

/** Вход решения роутера: базовая цель и запись адаптера из capability map. */
export interface LoraShadowRouteInput {
  baseTarget: "local" | "cloud" | "review" | "explore";
  adapter: LoraAdapterCapability | null;
  evalResult?: LoraAdapterEval | null;
}

/** Решение роутера: адаптер влияет только на shadow, реальная цель не меняется. */
export interface LoraShadowRoute {
  baseTarget: LoraShadowRouteInput["baseTarget"];
  target: LoraShadowRouteInput["baseTarget"];
  adapterId: string | null;
  adapterRef: string | null;
  shadow: boolean;
  trafficShare: 0;
  canaryShare: 0;
  lift: LoraEvalLift | null;
  reason: LoraShadowRouteReason;
}

/**
 * Подключает eval-lift адаптера к роутингу только через shadow-режим.
 *
 * Базовая цель (local/cloud/review/explore) остаётся неизменной; адаптер
 * получает 0% трафика. Если eval не передан, провален, относится к другому
 * адаптеру или не даёт прироста — shadow тоже не включается.
 */
export function routeLoraAdapterThroughShadow(input: LoraShadowRouteInput): LoraShadowRoute {
  const base: LoraShadowRoute = {
    baseTarget: input.baseTarget,
    target: input.baseTarget,
    adapterId: null,
    adapterRef: null,
    shadow: false,
    trafficShare: LORA_SHADOW_TRAFFIC_SHARE,
    canaryShare: LORA_SHADOW_TRAFFIC_SHARE,
    lift: null,
    reason: "no-adapter",
  };
  const adapter = input.adapter;
  if (!adapter) return base;

  const withAdapter: LoraShadowRoute = {
    ...base,
    adapterId: adapter.adapterId,
    adapterRef: adapter.adapterRef,
  };
  if (!input.evalResult) {
    return { ...withAdapter, reason: "eval-missing" };
  }
  if (
    input.evalResult.adapterId !== adapter.adapterId ||
    adapter.adapterRef !== loraAdapterRef(adapter.adapterId) ||
    adapter.capability.taskType !== loraAdapterTaskType(adapter.adapterId)
  ) {
    return { ...withAdapter, reason: "adapter-mismatch" };
  }
  if (input.evalResult.verdict !== "pass") {
    return { ...withAdapter, reason: "eval-failed" };
  }
  const lift = computeLoraEvalLift(input.evalResult);
  if (!lift.positive) {
    return { ...withAdapter, lift, reason: "no-lift" };
  }
  return {
    ...withAdapter,
    shadow: true,
    lift,
    reason: "shadow-only",
  };
}

export interface LoraGateCheck {
  id: string;
  ok: boolean;
  detail: string;
}

/** Результат canary-гейта: 5% трафика либо явный откат. */
export interface LoraCanaryGate {
  ok: boolean;
  next: "canary" | "rollback";
  trafficShare: number;
  canaryShare: number;
  rollbackCommand: string;
  checks: LoraGateCheck[];
}

/**
 * ST-51.3: пропускает shadow → canary 5% только при успешном сравнении.
 *
 * Любой провал возвращает `next: "rollback"`, нулевые доли и команду отката,
 * поэтому маршрут не может «залипнуть» в промежуточном состоянии.
 */
export function gateLoraCanary(
  rollout: LoraRollout,
  comparison: LoraShadowComparison,
  route?: LoraShadowRoute | null,
): LoraCanaryGate {
  const checks: LoraGateCheck[] = [];
  const add = (id: string, ok: boolean, detail: string): void => {
    checks.push({ id, ok, detail });
  };
  add(
    "shadow_traffic_zero",
    rollout.mode === "shadow" &&
      rollout.trafficShare === LORA_SHADOW_TRAFFIC_SHARE &&
      rollout.canaryShare === LORA_SHADOW_TRAFFIC_SHARE,
    `mode=${rollout.mode}, trafficShare=${rollout.trafficShare}, canaryShare=${rollout.canaryShare}`,
  );
  add("decision_ok", rollout.decisionOk, `decisionOk=${rollout.decisionOk}`);
  add(
    "comparison_ok",
    comparison.ok && comparison.next === "canary",
    `ok=${comparison.ok}, next=${comparison.next}`,
  );
  add(
    "comparison_canary_share",
    comparison.canaryShare === LORA_CANARY_TRAFFIC_SHARE,
    `canaryShare=${comparison.canaryShare}`,
  );
  add(
    "adapter_shadow_route",
    route === undefined || route === null
      ? true
      : route.shadow &&
          route.adapterId === rollout.adapterId &&
          route.trafficShare === LORA_SHADOW_TRAFFIC_SHARE,
    route ? `adapter=${route.adapterId}, shadow=${route.shadow}` : "route не передан",
  );
  add(
    "rollback_command",
    typeof rollout.rollbackCommand === "string" && rollout.rollbackCommand.trim() !== "",
    `rollbackCommand=${rollout.rollbackCommand}`,
  );
  const ok = checks.every((check) => check.ok);
  return {
    ok,
    next: ok ? "canary" : "rollback",
    trafficShare: ok ? LORA_CANARY_TRAFFIC_SHARE : LORA_SHADOW_TRAFFIC_SHARE,
    canaryShare: ok ? LORA_CANARY_TRAFFIC_SHARE : LORA_SHADOW_TRAFFIC_SHARE,
    rollbackCommand: rollout.rollbackCommand,
    checks,
  };
}

/** Итог попытки продвижения: либо canary-запись, либо явный откат. */
export interface LoraRolloutAdvance {
  rollout: LoraRollout | null;
  rollback: ReturnType<typeof rollbackLoraAdapter> | null;
  gate: LoraCanaryGate;
}

/**
 * Применяет canary-гейт: успех даёт rollout с 5%, провал — откат с 0%.
 * Обёртка не позволяет обойти `promoteShadowToCanary`.
 */
export function advanceLoraRollout(
  rollout: LoraRollout,
  comparison: LoraShadowComparison,
  options: { now?: Date; route?: LoraShadowRoute | null } = {},
): LoraRolloutAdvance {
  const gate = gateLoraCanary(rollout, comparison, options.route);
  if (!gate.ok) {
    const reason = gate.checks
      .filter((check) => !check.ok)
      .map((check) => check.id)
      .join(", ");
    return {
      rollout: null,
      rollback: rollbackLoraAdapter(rollout, `canary gate failed: ${reason}`, options),
      gate,
    };
  }
  return {
    rollout: promoteShadowToCanary(rollout, comparison, options),
    rollback: null,
    gate,
  };
}
