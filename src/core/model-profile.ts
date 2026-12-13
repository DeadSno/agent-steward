/**
 * ST-129.10: профиль возможностей локальной модели.
 *
 * Малые локальные модели нельзя выбирать «вслепую»: у каждой свой `num_ctx`,
 * безопасный бюджет промпта, надёжность tool-call и допустимые классы задач.
 * Профиль — единый источник этих данных для preflight контекста, будущего
 * prompt budgeter и CapabilityRouter.
 *
 * Встроенные профили замерены на реальной Ollama 07.12.2026. Для неизвестной
 * локальной модели возвращается консервативный профиль: только triage/summary,
 * пока не появится замер через `/api/show` и история tool-call.
 */

import { modelNamesMatch, stripProviderPrefix } from "./local-progress.js";

export const LOCAL_TASK_CLASSES = ["triage", "summary", "read-only", "patch", "build"] as const;
export type LocalTaskClass = (typeof LOCAL_TASK_CLASSES)[number];

export const TOOL_CALL_RELIABILITY_LEVELS = ["unknown", "low", "medium", "high"] as const;
export type ToolCallReliability = (typeof TOOL_CALL_RELIABILITY_LEVELS)[number];

export type ModelProfileSource = "builtin" | "measured" | "estimated";

export interface ToolCallInvalidStats {
  /** Сколько невалидных вызовов зафиксировано. */
  total: number;
  /** Сколько вызовов всего наблюдалось (если известно). */
  calls?: number;
  /** Разбивка невалидных вызовов по инструментам. */
  byTool?: Record<string, number>;
}

export interface ToolCallReliabilityAssessment {
  level: ToolCallReliability;
  invalid: number;
  calls: number | null;
  rate: number | null;
}

export interface ModelProfile {
  model: string;
  /** Настроенный или архитектурный максимум контекста. */
  maxCtx: number;
  /** Безопасный бюджет промпта с учётом системного резерва OpenCode. */
  safePromptTokens: number;
  supportedClasses: LocalTaskClass[];
  /** Рекомендованный `num_ctx` для запуска модели. */
  recommendedNumCtx: number;
  keepAlive: string;
  toolCallReliability: ToolCallReliability;
  toolCallInvalid: ToolCallReliabilityAssessment | null;
  /** Дата замера в ISO-формате. */
  measuredAt: string;
  /** Чем именно измерено: `/api/show`, история tool-call, ручной замер. */
  method: string;
  source: ModelProfileSource;
}

/** Резерв OpenCode по умолчанию: system prompt + safety margin. */
export const MODEL_PROFILE_SYSTEM_RESERVE = 11000 + 512;

/** Консервативный профиль для локальной модели без замера. */
export const UNKNOWN_MODEL_PROFILE: Omit<ModelProfile, "model" | "measuredAt"> = {
  maxCtx: 4096,
  safePromptTokens: 1024,
  supportedClasses: ["triage", "summary"],
  recommendedNumCtx: 4096,
  keepAlive: "5m",
  toolCallReliability: "unknown",
  toolCallInvalid: null,
  method: "conservative-default: нет замера /api/show и истории tool-call",
  source: "estimated",
};

/**
 * Встроенные профили. `safePromptTokens` — не весь `num_ctx`, а бюджет именно
 * текста задачи после системного резерва OpenCode (11000) и запаса (512).
 */
export const BUILTIN_MODEL_PROFILES: readonly ModelProfile[] = [
  {
    model: "mimo-v2.6:9b",
    maxCtx: 16384,
    safePromptTokens: 4096,
    supportedClasses: ["triage", "summary", "read-only", "patch", "build"],
    recommendedNumCtx: 16384,
    keepAlive: "5m",
    toolCallReliability: "unknown",
    toolCallInvalid: null,
    measuredAt: "2026-12-13",
    method:
      "Ollama /api/show parameters.num_ctx=16384; рабочие прогоны patch/build; перепроверено 2026-12-13 (TI-2): /api/show num_ctx=16384",
    source: "builtin",
  },
  {
    model: "qwen3-light:latest",
    maxCtx: 4096,
    safePromptTokens: 512,
    supportedClasses: ["triage", "summary"],
    recommendedNumCtx: 4096,
    keepAlive: "0",
    toolCallReliability: "unknown",
    toolCallInvalid: null,
    measuredAt: "2026-12-13",
    method:
      "Ollama /api/show parameters.num_ctx=2048 (базовый замер); maxCtx=4096 — безопасный потолок raise-варианта qwen3-light:4k, recommendedNumCtx=4096; перепроверено 2026-12-13 (TI-2, инвариант recommended ≤ maxCtx); вспомогательная модель",
    source: "builtin",
  },
  {
    model: "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M",
    maxCtx: 40960,
    safePromptTokens: 12000,
    supportedClasses: ["triage", "summary", "read-only"],
    recommendedNumCtx: 16384,
    keepAlive: "5m",
    toolCallReliability: "low",
    toolCallInvalid: null,
    measuredAt: "2026-12-13",
    method:
      "Ollama /api/show parameters.num_ctx=40960; AB01/AB05: битый JSON и синтаксис; перепроверено 2026-12-13 (TI-2): /api/ps context_length=40960, /api/show num_ctx=40960",
    source: "builtin",
  },
  {
    model: "hf.co/Qwen/Qwen3-1.7B-GGUF:Q8_0",
    maxCtx: 40960,
    safePromptTokens: 3000,
    supportedClasses: ["triage", "summary"],
    recommendedNumCtx: 8192,
    keepAlive: "5m",
    toolCallReliability: "unknown",
    toolCallInvalid: null,
    measuredAt: "2026-12-13",
    method:
      "Ollama /api/show parameters.num_ctx=40960; малый класс задач; перепроверено 2026-12-13 (TI-2): /api/show num_ctx=40960",
    source: "builtin",
  },
];

function cloneProfile(profile: ModelProfile): ModelProfile {
  return {
    ...profile,
    supportedClasses: [...profile.supportedClasses],
    toolCallInvalid: profile.toolCallInvalid ? { ...profile.toolCallInvalid } : null,
  };
}

function safePromptFor(maxCtx: number, fallback: number): number {
  return Math.max(0, Math.min(fallback, maxCtx - MODEL_PROFILE_SYSTEM_RESERVE));
}

/** Ищет встроенный профиль по имени модели (учитывает `ollama/` и `:latest`). */
export function findBuiltinModelProfile(model: string | undefined | null): ModelProfile | null {
  const name = (model ?? "").trim();
  if (!name) return null;
  const found = BUILTIN_MODEL_PROFILES.find((profile) => modelNamesMatch(name, profile.model));
  return found ? cloneProfile(found) : null;
}

export interface ResolveModelProfileOptions {
  /** Фактический `num_ctx` из `/api/show`; уточняет встроенный профиль. */
  numCtx?: number | null;
  /** Дата замера, если профиль строится по живому ответу Ollama. */
  measuredAt?: string;
}

/**
 * Возвращает профиль для любой модели: встроенный, уточнённый по `/api/show`
 * или консервативный для неизвестной локальной модели.
 */
export function resolveModelProfile(
  model: string | undefined | null,
  options: ResolveModelProfileOptions = {},
): ModelProfile | null {
  const raw = (model ?? "").trim();
  if (!raw) return null;
  const normalized = stripProviderPrefix(raw);
  const numCtx =
    typeof options.numCtx === "number" && Number.isFinite(options.numCtx) && options.numCtx > 0
      ? Math.trunc(options.numCtx)
      : null;
  const builtin = findBuiltinModelProfile(raw);
  if (builtin) {
    if (!numCtx || numCtx === builtin.maxCtx) return { ...builtin, model: normalized };
    return {
      ...builtin,
      model: normalized,
      maxCtx: numCtx,
      safePromptTokens: safePromptFor(numCtx, builtin.safePromptTokens),
      recommendedNumCtx: numCtx,
      measuredAt: options.measuredAt ?? builtin.measuredAt,
      method: `${builtin.method}; /api/show num_ctx=${numCtx}`,
      source: "measured",
    };
  }

  if (numCtx) {
    return {
      ...UNKNOWN_MODEL_PROFILE,
      model: normalized,
      maxCtx: numCtx,
      safePromptTokens: Math.max(0, numCtx - MODEL_PROFILE_SYSTEM_RESERVE),
      recommendedNumCtx: numCtx,
      measuredAt: options.measuredAt ?? new Date().toISOString().slice(0, 10),
      method: `Ollama /api/show parameters.num_ctx=${numCtx}; классы ограничены до замера tool-call`,
      source: "measured",
      supportedClasses: [...UNKNOWN_MODEL_PROFILE.supportedClasses],
    };
  }

  return {
    ...UNKNOWN_MODEL_PROFILE,
    model: normalized,
    measuredAt: options.measuredAt ?? new Date().toISOString().slice(0, 10),
    supportedClasses: [...UNKNOWN_MODEL_PROFILE.supportedClasses],
  };
}

/** Поддерживает ли профиль класс задачи. */
export function supportsTaskClass(profile: ModelProfile | null | undefined, taskClass: LocalTaskClass): boolean {
  return Boolean(profile?.supportedClasses.includes(taskClass));
}

/** Причина отказа preflight, если класс задачи не поддержан. */
export function profileRefusal(profile: ModelProfile | null | undefined, taskClass: LocalTaskClass): string | null {
  if (!profile || supportsTaskClass(profile, taskClass)) return null;
  const supported = profile.supportedClasses.length > 0 ? profile.supportedClasses.join(", ") : "нет";
  return (
    `ST-129.10: профиль модели ${profile.model} не поддерживает класс задачи ${taskClass}; ` +
    `поддержано: ${supported}. Рекомендованный num_ctx: ${profile.recommendedNumCtx}, ` +
    `безопасный промпт: ${profile.safePromptTokens} токенов. Выберите другую модель или сузьте класс задачи.`
  );
}

/**
 * QA-HYB-15: снижение выведенного класса под профиль (зеркало cap ST-129.12
 * в resolveTaskToolPolicy), применяется ДО preflight и только к классу,
 * выведенному из allowedTools. Явный taskClass сюда не передаётся: он
 * остаётся проверяемым (ST-129.10 в dry_run-матрице ST-130.1 и миссиях).
 * Профиль без triage/summary получает requested обратно — preflight честно
 * откажет по ST-129.10.
 */
export function capTaskClassForProfile(
  profile: ModelProfile | null | undefined,
  requested: LocalTaskClass,
): LocalTaskClass {
  if (!profile || supportsTaskClass(profile, requested)) return requested;
  if (profile.supportedClasses.includes("triage")) return "triage";
  if (profile.supportedClasses.includes("summary")) return "summary";
  return requested;
}

/**
 * Класс задачи по белому списку инструментов. Без списка считаем patch:
 * это самый частый и самый опасный сценарий, поэтому профиль должен его явно
 * разрешать.
 */
export function inferTaskClassFromTools(
  tools: string[] | undefined | null,
  fallback: LocalTaskClass = "patch",
): LocalTaskClass {
  if (!Array.isArray(tools) || tools.length === 0) return fallback;
  const normalized = new Set(tools.map((tool) => tool.trim().toLowerCase()).filter(Boolean));
  if (["write", "edit", "patch", "multiedit", "apply_patch", "notebookedit"].some((tool) => normalized.has(tool))) {
    return "patch";
  }
  if (["bash", "shell"].some((tool) => normalized.has(tool))) return "build";
  if (["read", "glob", "grep", "list", "ls", "skill"].some((tool) => normalized.has(tool))) return "read-only";
  return fallback;
}

/**
 * TI-1: валидация явного класса задачи (публичное поле taskClass / RPC-путь
 * без Zod). Невалидное значение трактуется как «не задано» — применяется
 * вывод класса из allowedTools.
 */
export function normalizeLocalTaskClass(value: unknown): LocalTaskClass | undefined {
  return typeof value === "string" && (LOCAL_TASK_CLASSES as readonly string[]).includes(value)
    ? (value as LocalTaskClass)
    : undefined;
}

/** Оценка надёжности tool-call по истории невалидных вызовов. */
export function assessToolCallReliability(
  stats: ToolCallInvalidStats | null | undefined,
): ToolCallReliabilityAssessment {
  const invalid = Math.max(0, Math.trunc(stats?.total ?? 0));
  const calls =
    typeof stats?.calls === "number" && Number.isFinite(stats.calls) && stats.calls > 0
      ? Math.trunc(stats.calls)
      : null;
  const rate = calls ? invalid / calls : null;
  if (rate == null) {
    return { level: invalid > 0 ? "low" : "unknown", invalid, calls, rate };
  }
  const level: ToolCallReliability = rate <= 0.05 ? "high" : rate <= 0.2 ? "medium" : "low";
  return { level, invalid, calls, rate };
}

/** Возвращает копию профиля с надёжностью tool-call из истории. */
export function withToolCallStats(profile: ModelProfile, stats: ToolCallInvalidStats | null | undefined): ModelProfile {
  const assessment = assessToolCallReliability(stats);
  return {
    ...profile,
    supportedClasses: [...profile.supportedClasses],
    toolCallReliability: assessment.level,
    toolCallInvalid: assessment,
    method: `${profile.method}; toolCallInvalid ${assessment.invalid}/${assessment.calls ?? "?"}`,
  };
}

/** Человекочитаемый вывод для CLI. */
export function formatModelProfile(profile: ModelProfile): string {
  const classes = profile.supportedClasses.length > 0 ? profile.supportedClasses.join(", ") : "нет";
  const reliability =
    profile.toolCallInvalid !== null && profile.toolCallInvalid.rate !== null
      ? `${profile.toolCallReliability} (${profile.toolCallInvalid.invalid}/${profile.toolCallInvalid.calls}, ` +
        `${(profile.toolCallInvalid.rate * 100).toFixed(1)}%)`
      : profile.toolCallReliability;
  return [
    `Модель: ${profile.model}`,
    `max_ctx: ${profile.maxCtx}`,
    `safe_prompt_tokens: ${profile.safePromptTokens}`,
    `Поддержанные классы: ${classes}`,
    `Рекомендованный num_ctx: ${profile.recommendedNumCtx}`,
    `keep_alive: ${profile.keepAlive}`,
    `toolCallReliability: ${reliability}`,
    `Замер: ${profile.measuredAt} — ${profile.method}`,
    `Источник: ${profile.source}`,
  ].join("\n");
}

/** Машинный вывод для CLI (`agent-steward local-model profile --json`). */
export function formatModelProfileJson(profile: ModelProfile): Record<string, unknown> {
  return {
    model: profile.model,
    max_ctx: profile.maxCtx,
    safe_prompt_tokens: profile.safePromptTokens,
    supported_classes: [...profile.supportedClasses],
    recommended_num_ctx: profile.recommendedNumCtx,
    keep_alive: profile.keepAlive,
    toolCallReliability: profile.toolCallReliability,
    toolCallInvalid: profile.toolCallInvalid,
    measured_at: profile.measuredAt,
    method: profile.method,
    source: profile.source,
  };
}
