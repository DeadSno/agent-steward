/**
 * HYB-3.1: пользовательская hybrid-политика.
 *
 * Одна схема на все поверхности (ядро, RPC-зеркало в `src/rpc.ts`, CLI-режим
 * `hybrid-bench policy`): те же поля, те же дефолты, та же валидация.
 * Политика задаёт ограничения выбора локаль/облако — цель удержания качества,
 * потолок полной стоимости за принятый артефакт, local-only и sensitivity
 * классы, cost tier, allowlist провайдеров и egress-границы, approval перед
 * облачной эскалацией и датированные override референсных цен (HYB-0.3/3.5).
 *
 * Решение роутера — по ожидаемой полной стоимости при ограничении удержания,
 * а не по одному `successRate`: `evaluateHybridPolicy` возвращает вердикт
 * локаль/облако с причинами; неизвестная стоимость никогда не трактуется
 * как $0 (потолок помечается непроверяемым). Сам enforce Router v2 за этой
 * политикой — HYB-1.3; здесь только определение, валидация и оценка.
 */

import { validateReferencePriceBook, type ReferencePriceEntry } from "./hybrid-usage.js";
import { deleteSetting, getSetting, setSetting } from "../db/settings-repo.js";

export type HybridCostTier = "economy" | "balanced" | "quality";

export const HYBRID_COST_TIERS: readonly HybridCostTier[] = ["economy", "balanced", "quality"];

/**
 * Дефолтная доля explore-трафика по cost tier (не деньги — доля спорных
 * маршрутов). balanced=0.05 совпадает с canary-долей flywheel HYB-4.1.
 * Явный `exploreShare` политики всегда важнее tier-дефолта.
 */
export const HYBRID_TIER_EXPLORE_SHARE: Record<HybridCostTier, number> = {
  economy: 0.02,
  balanced: 0.05,
  quality: 0.1,
};

/** Нормализованная политика: все поля заполнены, комбинации валидны. */
export interface HybridPolicy {
  retentionTarget: number;
  maxFullCostPerAcceptedUsd: number | null;
  localOnlyClasses: string[];
  sensitiveClasses: string[];
  costTier: HybridCostTier;
  exploreShare: number;
  providerAllowlist: string[] | null;
  egressAllowlist: string[] | null;
  approvalBeforeCloudEscalation: boolean;
  referencePriceOverrides: ReferencePriceEntry[];
}

/** Дефолтная политика: только retention-цель 0.95 и balanced tier. */
export const DEFAULT_HYBRID_POLICY: HybridPolicy = {
  retentionTarget: 0.95,
  maxFullCostPerAcceptedUsd: null,
  localOnlyClasses: [],
  sensitiveClasses: [],
  costTier: "balanced",
  exploreShare: HYBRID_TIER_EXPLORE_SHARE.balanced,
  providerAllowlist: null,
  egressAllowlist: null,
  approvalBeforeCloudEscalation: false,
  referencePriceOverrides: [],
};

const POLICY_KEYS: ReadonlySet<string> = new Set([
  "retentionTarget",
  "maxFullCostPerAcceptedUsd",
  "localOnlyClasses",
  "sensitiveClasses",
  "costTier",
  "exploreShare",
  "providerAllowlist",
  "egressAllowlist",
  "approvalBeforeCloudEscalation",
  "referencePriceOverrides",
]);

/**
 * JSON Schema политики — единый источник для RPC/CLI/dashboard.
 * В `src/rpc.ts` зеркало обязано совпадать побитово (паритет ловит тест).
 */
export const HYBRID_POLICY_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    retentionTarget: { type: "number", minimum: 0, maximum: 1, default: 0.95 },
    maxFullCostPerAcceptedUsd: { type: ["number", "null"], minimum: 0 },
    localOnlyClasses: { type: "array", items: { type: "string" }, default: [] },
    sensitiveClasses: { type: "array", items: { type: "string" }, default: [] },
    costTier: { type: "string", enum: ["economy", "balanced", "quality"], default: "balanced" },
    exploreShare: { type: ["number", "null"], minimum: 0, maximum: 1 },
    providerAllowlist: { type: ["array", "null"], items: { type: "string" } },
    egressAllowlist: { type: ["array", "null"], items: { type: "string" } },
    approvalBeforeCloudEscalation: { type: "boolean", default: false },
    referencePriceOverrides: { type: "array", items: { type: "object" }, default: [] },
  },
} as const;

export interface HybridPolicyValidation {
  ok: boolean;
  errors: string[];
  /** Нормализованная политика; null при любой ошибке. */
  policy: HybridPolicy | null;
}

function cleanStringList(value: unknown, field: string, errors: string[]): string[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    errors.push(`${field}: ожидается массив строк`);
    return null;
  }
  const cleaned = new Set<string>();
  let valid = true;
  for (const entry of value) {
    if (typeof entry !== "string" || !entry.trim()) {
      errors.push(`${field}: элементы обязаны быть непустыми строками`);
      valid = false;
      continue;
    }
    cleaned.add(entry.trim());
  }
  return valid ? [...cleaned].sort() : null;
}

function cleanNullableStringList(value: unknown, field: string, errors: string[]): string[] | null | undefined {
  if (value === undefined || value === null) {
    return null;
  }
  return cleanStringList(value, field, errors) ?? undefined;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Строгая валидация политики: неизвестные ключи, вне-диапазонные числа,
 * пустые элементы списков и противоречивые комбинации отклоняются.
 * Невалидные комбинации: класс одновременно local-only и sensitive;
 * sensitive-классы без явного providerAllowlist; непустой egressAllowlist
 * при пустом providerAllowlist; недатированные override цен (правила HYB-0.3).
 */
export function validateHybridPolicy(input: unknown): HybridPolicyValidation {
  const errors: string[] = [];
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["политика: ожидается объект"], policy: null };
  }
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!POLICY_KEYS.has(key)) {
      errors.push(`неизвестное поле политики: ${key}`);
    }
  }

  let retentionTarget = DEFAULT_HYBRID_POLICY.retentionTarget;
  if (raw.retentionTarget !== undefined) {
    if (!isFiniteNumber(raw.retentionTarget) || raw.retentionTarget <= 0 || raw.retentionTarget > 1) {
      errors.push("retentionTarget: ожидается число в диапазоне (0, 1]");
    } else {
      retentionTarget = raw.retentionTarget;
    }
  }

  let maxFullCostPerAcceptedUsd: number | null = null;
  if (raw.maxFullCostPerAcceptedUsd !== undefined && raw.maxFullCostPerAcceptedUsd !== null) {
    if (!isFiniteNumber(raw.maxFullCostPerAcceptedUsd) || raw.maxFullCostPerAcceptedUsd < 0) {
      errors.push("maxFullCostPerAcceptedUsd: ожидается конечное число >= 0 или null");
    } else {
      maxFullCostPerAcceptedUsd = raw.maxFullCostPerAcceptedUsd;
    }
  }

  let costTier: HybridCostTier = DEFAULT_HYBRID_POLICY.costTier;
  if (raw.costTier !== undefined) {
    if (typeof raw.costTier !== "string" || !(HYBRID_COST_TIERS as readonly string[]).includes(raw.costTier)) {
      errors.push(`costTier: ожидается один из ${HYBRID_COST_TIERS.join(", ")}`);
    } else {
      costTier = raw.costTier as HybridCostTier;
    }
  }

  let exploreShare = HYBRID_TIER_EXPLORE_SHARE[costTier];
  if (raw.exploreShare !== undefined && raw.exploreShare !== null) {
    if (!isFiniteNumber(raw.exploreShare) || raw.exploreShare < 0 || raw.exploreShare > 1) {
      errors.push("exploreShare: ожидается число в диапазоне [0, 1] или null");
    } else {
      exploreShare = raw.exploreShare;
    }
  }

  const localOnlyClasses = cleanStringList(raw.localOnlyClasses, "localOnlyClasses", errors);
  const sensitiveClasses = cleanStringList(raw.sensitiveClasses, "sensitiveClasses", errors);
  const providerAllowlist = cleanNullableStringList(raw.providerAllowlist, "providerAllowlist", errors);
  const egressAllowlist = cleanNullableStringList(raw.egressAllowlist, "egressAllowlist", errors);

  let approvalBeforeCloudEscalation = false;
  if (raw.approvalBeforeCloudEscalation !== undefined) {
    if (typeof raw.approvalBeforeCloudEscalation !== "boolean") {
      errors.push("approvalBeforeCloudEscalation: ожидается boolean");
    } else {
      approvalBeforeCloudEscalation = raw.approvalBeforeCloudEscalation;
    }
  }

  let referencePriceOverrides: ReferencePriceEntry[] = [];
  if (raw.referencePriceOverrides !== undefined) {
    if (!Array.isArray(raw.referencePriceOverrides)) {
      errors.push("referencePriceOverrides: ожидается массив датированных записей цен");
    } else {
      const entries = raw.referencePriceOverrides as ReferencePriceEntry[];
      for (const entry of entries) {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          errors.push("referencePriceOverrides: записи обязаны быть объектами");
        }
      }
      for (const problem of validateReferencePriceBook({ entries })) {
        errors.push(`referencePriceOverrides: ${problem}`);
      }
      referencePriceOverrides = entries;
    }
  }

  // Противоречивые комбинации.
  if (localOnlyClasses && sensitiveClasses) {
    const overlap = localOnlyClasses.filter((name) => sensitiveClasses.includes(name));
    if (overlap.length > 0) {
      errors.push(`классы не могут быть одновременно local-only и sensitive: ${overlap.join(", ")}`);
    }
  }
  if (sensitiveClasses && sensitiveClasses.length > 0 && providerAllowlist === null) {
    errors.push("sensitiveClasses требуют явного providerAllowlist (облако только к разрешённым провайдерам)");
  }
  if (providerAllowlist?.length === 0 && (egressAllowlist?.length ?? 0) > 0) {
    errors.push("egressAllowlist задан при пустом providerAllowlist: провайдеры запрещены, egress некуда разрешать");
  }

  if (
    errors.length > 0 ||
    localOnlyClasses === null ||
    sensitiveClasses === null ||
    providerAllowlist === undefined ||
    egressAllowlist === undefined
  ) {
    return { ok: false, errors, policy: null };
  }
  return {
    ok: true,
    errors,
    policy: {
      retentionTarget,
      maxFullCostPerAcceptedUsd,
      localOnlyClasses,
      sensitiveClasses,
      costTier,
      exploreShare,
      providerAllowlist,
      egressAllowlist,
      approvalBeforeCloudEscalation,
      referencePriceOverrides,
    },
  };
}

/** Кандидат маршрута для оценки политикой (любой источник: роутер, bench, мутация). */
export interface HybridPolicyCandidate {
  taskClass: string;
  providerId?: string | null;
  endpointHost?: string | null;
  /** Ожидаемая полная стоимость принятого артефакта; null = неизвестна (не $0). */
  expectedFullCostUsd?: number | null;
}

export interface HybridPolicyVerdict {
  /** Итоговая ступень по политике: облачный egress запрещён или не разрешён — local. */
  target: "local" | "cloud";
  egressAllowed: boolean;
  /** null — потолка нет или стоимость неизвестна (см. ceilingUnverifiable). */
  costCeilingExceeded: boolean | null;
  ceilingUnverifiable: boolean;
  /** Требуется approval перед облачной эскалацией (только при target=cloud). */
  approvalRequired: boolean;
  retentionTarget: number;
  reasons: string[];
}

function hostMatches(pattern: string, host: string): boolean {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1);
    return host.length > suffix.length && host.toLowerCase().endsWith(suffix.toLowerCase());
  }
  return host.toLowerCase() === pattern.toLowerCase();
}

/**
 * Оценка кандидата политикой: egress-границы (local-only → полный запрет;
 * sensitive → только allowlist-провайдеры; allowlist провайдера/хоста),
 * потолок полной стоимости и approval. Чистая функция без побочных эффектов.
 */
export function evaluateHybridPolicy(policy: HybridPolicy, candidate: HybridPolicyCandidate): HybridPolicyVerdict {
  const reasons: string[] = [];
  const taskClass = typeof candidate.taskClass === "string" ? candidate.taskClass.trim() : "";
  const providerId =
    typeof candidate.providerId === "string" && candidate.providerId.trim() ? candidate.providerId.trim() : null;
  const endpointHost =
    typeof candidate.endpointHost === "string" && candidate.endpointHost.trim() ? candidate.endpointHost.trim() : null;
  let egressAllowed = true;

  if (taskClass && policy.localOnlyClasses.includes(taskClass)) {
    egressAllowed = false;
    reasons.push(`local-only класс «${taskClass}»: облачный egress запрещён полностью`);
  } else if (taskClass && policy.sensitiveClasses.includes(taskClass)) {
    if (!providerId) {
      egressAllowed = false;
      reasons.push(`sensitive класс «${taskClass}» без providerId: egress запрещён`);
    } else if (!policy.providerAllowlist?.includes(providerId)) {
      egressAllowed = false;
      reasons.push(`sensitive класс «${taskClass}»: провайдер «${providerId}» не в allowlist`);
    }
  }

  if (egressAllowed && policy.providerAllowlist !== null) {
    if (!providerId) {
      egressAllowed = false;
      reasons.push("providerAllowlist задан, но candidate.providerId не указан");
    } else if (!policy.providerAllowlist.includes(providerId)) {
      egressAllowed = false;
      reasons.push(`провайдер «${providerId}» вне providerAllowlist`);
    }
  }

  if (egressAllowed && policy.egressAllowlist !== null) {
    if (!endpointHost) {
      egressAllowed = false;
      reasons.push("egressAllowlist задан, но candidate.endpointHost не указан");
    } else if (!policy.egressAllowlist.some((pattern) => hostMatches(pattern, endpointHost))) {
      egressAllowed = false;
      reasons.push(`endpoint «${endpointHost}» вне egressAllowlist`);
    }
  }

  let target: "local" | "cloud" = egressAllowed ? "cloud" : "local";
  let costCeilingExceeded: boolean | null = null;
  let ceilingUnverifiable = false;
  if (policy.maxFullCostPerAcceptedUsd !== null) {
    const expected = candidate.expectedFullCostUsd;
    if (expected === null || expected === undefined || !Number.isFinite(expected)) {
      ceilingUnverifiable = true;
      reasons.push("полная стоимость неизвестна: потолок проверить нельзя (unknown ≠ $0)");
    } else if (expected > policy.maxFullCostPerAcceptedUsd) {
      costCeilingExceeded = true;
      reasons.push(
        `ожидаемая полная стоимость ${expected} USD превышает потолок ${policy.maxFullCostPerAcceptedUsd} USD`,
      );
      target = "local";
    } else {
      costCeilingExceeded = false;
    }
  }

  if (egressAllowed && target === "cloud" && reasons.length === 0) {
    reasons.push("egress разрешён политикой");
  }

  return {
    target,
    egressAllowed,
    costCeilingExceeded,
    ceilingUnverifiable,
    approvalRequired: policy.approvalBeforeCloudEscalation && target === "cloud",
    retentionTarget: policy.retentionTarget,
    reasons,
  };
}

/**
 * Проверка наблюдения удержания против цели политики.
 * null-наблюдение → null (судить нельзя; молчаливый пропуск запрещён).
 */
export function retentionGapVsPolicy(policy: HybridPolicy, observedRetention: number | null): number | null {
  if (observedRetention === null || !Number.isFinite(observedRetention)) {
    return null;
  }
  return observedRetention - policy.retentionTarget;
}

export function meetsRetentionTarget(policy: HybridPolicy, observedRetention: number | null): boolean | null {
  const gap = retentionGapVsPolicy(policy, observedRetention);
  return gap === null ? null : gap >= 0;
}

/**
 * HYB-4.1: автоматическая проводка weekly canary-гейта в hybrid-политику.
 *
 * Чистая функция: возвращает НОВУЮ валидную политику с `exploreShare`,
 * привязанным к решению гейта (`expand`/`hold` → recommendedShare,
 * `rollback` → 0). Исходный объект не мутируется; остальные поля сохраняются.
 * Некорректная доля или политика отклоняются ошибкой (fail closed), а не
 * молча подменяются дефолтом.
 */
export function applyCanaryGateToPolicy(
  policy: HybridPolicy,
  gate: { action: "expand" | "hold" | "rollback"; recommendedShare: number },
): HybridPolicy {
  const share = gate.action === "rollback" ? 0 : gate.recommendedShare;
  if (!isFiniteNumber(share) || share < 0 || share > 1) {
    throw new Error("HYB-4.1: canary gate recommendedShare должен быть конечным числом в [0, 1].");
  }
  const validated = validateHybridPolicy({ ...policy, exploreShare: share });
  if (!validated.ok || !validated.policy) {
    throw new Error(`HYB-4.1: не удалось применить canary gate к политике: ${validated.errors.join("; ")}`);
  }
  return validated.policy;
}

/** Ключ persisted hybrid-политики в таблице `settings`. */
export const HYBRID_POLICY_SETTING_KEY = "hybrid.policy";

/**
 * HYB-4.2: сохраняет валидированную политику в SQLite settings.
 * Невалидный ввод — ошибка (fail closed), а не запись «как есть».
 */
export function saveHybridPolicy(input: unknown): HybridPolicy {
  const validated = validateHybridPolicy(input);
  if (!validated.ok || !validated.policy) {
    throw new Error(`hybrid policy: ${validated.errors.join("; ")}`);
  }
  setSetting(HYBRID_POLICY_SETTING_KEY, validated.policy);
  return validated.policy;
}

/**
 * HYB-4.2: загружает persisted политику; null, если не задана.
 * Повреждённая/невалидная запись — ошибка (fail closed), а не молчаливый дефолт:
 * молчаливая замена маскировала бы ручную правку БД.
 */
export function loadHybridPolicy(): HybridPolicy | null {
  const raw = getSetting<unknown>(HYBRID_POLICY_SETTING_KEY, null);
  if (raw === null || raw === undefined) return null;
  const validated = validateHybridPolicy(raw);
  if (!validated.ok || !validated.policy) {
    throw new Error(`hybrid policy: сохранённая политика невалидна: ${validated.errors.join("; ")}`);
  }
  return validated.policy;
}

/** HYB-4.2: удаляет persisted политику (следующий weekly пересчитается от дефолта). */
export function clearHybridPolicy(): void {
  deleteSetting(HYBRID_POLICY_SETTING_KEY);
}

/**
 * FAZA-A: ключ флага production-вызова Router v2. По умолчанию ВЫКЛЮЧЕН:
 * гейт enforce закрыт (`HYBRID_ROUTER_V2_CURRENT_GATE`: kill-gate HYB-0.2
 * пройден 20.12.2026, но shadow HYB-1.2 ещё 'insufficient-data'), поэтому
 * включение флага не меняет маршруты — оно лишь включает запись следа.
 */
export const HYBRID_ROUTER_V2_ENFORCE_SETTING_KEY = "hybrid.routerV2.enforce";

/** FAZA-A: читает флаг; только строго `true` включает вызов (fail closed). */
export function isHybridRouterV2EnforceEnabled(): boolean {
  return getSetting<unknown>(HYBRID_ROUTER_V2_ENFORCE_SETTING_KEY, false) === true;
}

/** FAZA-A: включает/выключает production-вызов Router v2. */
export function setHybridRouterV2EnforceEnabled(enabled: boolean): void {
  setSetting(HYBRID_ROUTER_V2_ENFORCE_SETTING_KEY, enabled === true);
}
