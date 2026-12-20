/**
 * TI-24/TI-26/TI-30/TI-31/TI-32 (R5): персистентная конфигурация маршрутизации.
 *
 * Хранится отдельным settings-ключом, чтобы не менять строгую схему
 * `HybridPolicy` (она зеркалится в RPC/JSON-схеме). Значения по умолчанию
 * сохраняют прежнее поведение продукта: explore-бюджет включён в режиме
 * epsilon-greedy, deadline-aware/abstain/VRAM-проба выключены, метки кэша нет.
 * Владелец меняет конфиг через `agent-steward hybrid-policy routing ...`.
 */
import { getSetting, setSetting } from "../db/settings-repo.js";
import {
  normalizeExploreBudget,
  type ExploreBudgetConfig,
  type NormalizedExploreBudget,
} from "./router/capability-math.js";

export const ROUTING_CONFIG_SETTING_KEY = "routing_config_v1";

export interface RoutingConfig {
  /** TI-24: стратегия/лимиты explore (epsilon-greedy|thompson, maxCostUsd и т.д.). */
  exploreBudget: NormalizedExploreBudget;
  /** TI-26: локальный маршрут с ожидаемым временем выше deadlineMs сразу идёт в cloud. */
  deadlineAware: boolean;
  /** TI-31: при широком Wilson-интервале capability класс уходит в review (abstain). */
  uncertaintyAbstain: boolean;
  /** TI-31: порог ширины интервала (null → дефолт 0.5). */
  betaCiWidthMax: number | null;
  /** TI-32: метка тёплого провайдерского кэша для shadow-оценки long-context. */
  providerCacheMark: string | null;
  /** TI-30: снимать свободную VRAM через локальный Ollama /api/ps при построении плана. */
  vramProbe: boolean;
}

export interface RoutingConfigPatch {
  exploreBudget?: ExploreBudgetConfig;
  deadlineAware?: boolean;
  uncertaintyAbstain?: boolean;
  betaCiWidthMax?: number | null;
  providerCacheMark?: string | null;
  vramProbe?: boolean;
}

export const DEFAULT_ROUTING_CONFIG: RoutingConfig = Object.freeze({
  exploreBudget: Object.freeze(normalizeExploreBudget({ enabled: true })),
  deadlineAware: false,
  uncertaintyAbstain: false,
  betaCiWidthMax: null,
  providerCacheMark: null,
  vramProbe: false,
});

function cleanCiWidth(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 1) {
    throw new Error("TI-31: betaCiWidthMax должен быть числом в диапазоне (0, 1] или null.");
  }
  return n;
}

function cleanCacheMark(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error("TI-32: providerCacheMark должен быть строкой или null.");
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 200) throw new Error("TI-32: providerCacheMark длиннее 200 символов.");
  return trimmed;
}

/** Валидирует и нормализует полный/частичный конфиг поверх дефолтов. */
export function normalizeRoutingConfig(raw: RoutingConfigPatch | null | undefined): RoutingConfig {
  if (!raw) {
    return {
      exploreBudget: { ...DEFAULT_ROUTING_CONFIG.exploreBudget },
      deadlineAware: DEFAULT_ROUTING_CONFIG.deadlineAware,
      uncertaintyAbstain: DEFAULT_ROUTING_CONFIG.uncertaintyAbstain,
      betaCiWidthMax: DEFAULT_ROUTING_CONFIG.betaCiWidthMax,
      providerCacheMark: DEFAULT_ROUTING_CONFIG.providerCacheMark,
      vramProbe: DEFAULT_ROUTING_CONFIG.vramProbe,
    };
  }
  const exploreInput: ExploreBudgetConfig = {
    ...DEFAULT_ROUTING_CONFIG.exploreBudget,
    ...(raw.exploreBudget ?? {}),
  };
  const exploreBudget = normalizeExploreBudget(exploreInput);
  const bool = (value: unknown, fallback: boolean, label: string): boolean => {
    if (value === undefined) return fallback;
    if (typeof value !== "boolean") throw new Error(`routing: ${label} должен быть boolean.`);
    return value;
  };
  return {
    exploreBudget,
    deadlineAware: bool(raw.deadlineAware, DEFAULT_ROUTING_CONFIG.deadlineAware, "deadlineAware"),
    uncertaintyAbstain: bool(raw.uncertaintyAbstain, DEFAULT_ROUTING_CONFIG.uncertaintyAbstain, "uncertaintyAbstain"),
    betaCiWidthMax: raw.betaCiWidthMax === undefined ? null : cleanCiWidth(raw.betaCiWidthMax),
    providerCacheMark: raw.providerCacheMark === undefined ? null : cleanCacheMark(raw.providerCacheMark),
    vramProbe: bool(raw.vramProbe, DEFAULT_ROUTING_CONFIG.vramProbe, "vramProbe"),
  };
}

/** Конфиг из settings; повреждённое значение не ломает план (fail-soft к дефолту). */
export function getRoutingConfig(): RoutingConfig {
  try {
    const raw = getSetting<RoutingConfigPatch | null>(ROUTING_CONFIG_SETTING_KEY, null);
    return normalizeRoutingConfig(raw);
  } catch {
    return normalizeRoutingConfig(null);
  }
}

export function setRoutingConfig(config: RoutingConfigPatch): RoutingConfig {
  const normalized = normalizeRoutingConfig(config);
  setSetting(ROUTING_CONFIG_SETTING_KEY, normalized);
  return normalized;
}

/** Частичное обновление: переданные поля заменяют текущие, остальные сохраняются. */
export function updateRoutingConfig(patch: RoutingConfigPatch): RoutingConfig {
  const current = getRoutingConfig();
  const merged: RoutingConfigPatch = {
    exploreBudget: { ...current.exploreBudget, ...(patch.exploreBudget ?? {}) },
    deadlineAware: patch.deadlineAware ?? current.deadlineAware,
    uncertaintyAbstain: patch.uncertaintyAbstain ?? current.uncertaintyAbstain,
    betaCiWidthMax: patch.betaCiWidthMax === undefined ? current.betaCiWidthMax : patch.betaCiWidthMax,
    providerCacheMark: patch.providerCacheMark === undefined ? current.providerCacheMark : patch.providerCacheMark,
    vramProbe: patch.vramProbe ?? current.vramProbe,
  };
  return setRoutingConfig(merged);
}

export function clearRoutingConfig(): RoutingConfig {
  const defaults = normalizeRoutingConfig(null);
  setSetting(ROUTING_CONFIG_SETTING_KEY, defaults);
  return defaults;
}
