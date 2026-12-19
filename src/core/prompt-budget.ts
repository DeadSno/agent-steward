/**
 * ST-129.11: бюджет промпта перед спавном локальной модели.
 *
 * Системный промпт OpenCode (~10 700 токенов) нельзя вырезать — это ломает
 * harness. Поэтому бюджет строится от профиля ST-129.10: сжимаются только
 * необязательные секции (история, примеры, описания инструментов) в порядке
 * приоритета. Обязательные секции SCOPE / файлы / gate сохраняются целиком.
 * Если после сжатия промпт не влезает, возвращается fail-fast `ctx_overflow`
 * с рекомендацией `num_ctx` или модели с большим контекстом.
 */

import { estimatePromptTokens, nextPowerOfTwo } from "./local-ctx.js";
import type { LocalTaskClass, ModelProfile } from "./model-profile.js";

export type PromptSectionPriority = "required" | "high" | "medium" | "low";
export type PromptSectionKind =
  "system" | "task" | "scope" | "files" | "gate" | "tools" | "history" | "examples" | "other";

export interface PromptSection {
  id: string;
  text: string;
  priority: PromptSectionPriority;
  kind?: PromptSectionKind;
}

export interface PromptCompaction {
  id: string;
  action: "removed" | "compacted";
  removedTokens: number;
  keptTokens: number;
}

export type PromptBudgetStatus = "ok" | "compacted" | "overflow";

export interface PromptBudgetResult {
  status: PromptBudgetStatus;
  prompt: string;
  promptTokens: number;
  promptBudget: number;
  /** Идентификаторы секций, которые были вырезаны или сжаты. */
  compactedSections: string[];
  compactionDetails: PromptCompaction[];
  removedTokens: number;
  taskClass?: LocalTaskClass;
  model?: string;
  reason: string;
}

const PRIORITY_ORDER: Record<PromptSectionPriority, number> = {
  low: 0,
  medium: 1,
  high: 2,
  required: 3,
};

/** Секции, которые нельзя трогать ни при каком давлении на бюджет. */
export function isRequiredPromptSection(section: PromptSection): boolean {
  if (section.priority === "required") return true;
  if (section.kind && ["scope", "files", "gate", "task", "system"].includes(section.kind)) return true;
  return /(^|[\s_-])(SCOPE|FILES|GATE|ЗАДАНИЕ|TASK)([\s_-]|$)/i.test(section.id);
}

/**
 * Разбирает промпт на секции по заголовкам `## ...`. Промпты без заголовков
 * остаются одной обязательной секцией: старое поведение не ломается.
 */
export function parsePromptSections(prompt: string): PromptSection[] {
  const lines = prompt.split(/\r?\n/);
  const sections: PromptSection[] = [];
  let current: PromptSection | null = null;
  const push = () => {
    if (current) sections.push({ ...current, text: current.text.replace(/\s+$/, "") });
  };
  for (const line of lines) {
    const header = /^##\s+(.+?)\s*$/.exec(line);
    if (header) {
      push();
      const title = header[1].trim();
      const kind = inferSectionKind(title);
      current = {
        id: title.toLowerCase().replace(/\s+/g, "-"),
        text: line,
        priority: isRequiredKind(kind) ? "required" : priorityForKind(kind),
        kind,
      };
    } else if (current) {
      current.text += `${current.text ? "\n" : ""}${line}`;
    } else {
      current = {
        id: "task",
        text: line,
        priority: "required",
        kind: "task",
      };
    }
  }
  push();
  return sections;
}

function inferSectionKind(title: string): PromptSectionKind {
  const value = title.toLowerCase();
  if (/scope|область/.test(value)) return "scope";
  if (/files?|файл/.test(value)) return "files";
  if (/gate|тест|проверк/.test(value)) return "gate";
  if (/tool|инструмент/.test(value)) return "tools";
  if (/histor|истори|context|контекст/.test(value)) return "history";
  if (/example|пример/.test(value)) return "examples";
  if (/task|задани/.test(value)) return "task";
  if (/system|систем/.test(value)) return "system";
  return "other";
}

function isRequiredKind(kind: PromptSectionKind): boolean {
  return ["scope", "files", "gate", "task", "system"].includes(kind);
}

function priorityForKind(kind: PromptSectionKind): PromptSectionPriority {
  switch (kind) {
    case "tools":
      return "high";
    case "history":
    case "examples":
      return "low";
    default:
      return "medium";
  }
}

function compactSectionText(section: PromptSection, targetTokens: number): { text: string; keptTokens: number } {
  if (targetTokens <= 0) return { text: "", keptTokens: 0 };
  const lines = section.text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return { text: section.text, keptTokens: estimatePromptTokens(section.text) };
  const header = /^##\s+/.test(lines[0]) ? lines.shift() : null;
  const kept: string[] = [];
  let used = header ? estimatePromptTokens(header) : 0;
  // Сначала заголовок и хвост: в истории/ примерах обычно важен последний ход.
  const tail: string[] = [];
  let tailTokens = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const tokens = estimatePromptTokens(lines[i]);
    if (tailTokens + tokens > Math.floor(targetTokens / 3)) break;
    tail.unshift(lines[i]);
    tailTokens += tokens;
  }
  if (header) kept.push(header);
  for (const line of lines) {
    const tokens = estimatePromptTokens(line);
    if (used + tokens + tailTokens > targetTokens) break;
    kept.push(line);
    used += tokens;
  }
  kept.push(...tail);
  used += tailTokens;
  const marker = `\n<!-- ST-129.11: сжата секция ${section.id}, удалено токенов -->`;
  return { text: kept.join("\n") + marker, keptTokens: used };
}

export interface ApplyPromptBudgetInput {
  prompt: string;
  promptBudget: number;
  sections?: PromptSection[];
  taskClass?: LocalTaskClass;
  model?: string;
  /** Дополнительные обязательные идентификаторы секций, например task id. */
  preserveIds?: string[];
  estimate?: (text: string) => number;
}

/**
 * Укладывает промпт в бюджет, сжимая необязательные секции по приоритету.
 * fail-fast occurs only when irreducible required sections still exceed budget.
 */
export function applyPromptBudget(input: ApplyPromptBudgetInput): PromptBudgetResult {
  const estimate = input.estimate ?? estimatePromptTokens;
  const budget = Math.max(0, Math.trunc(input.promptBudget));
  const sections = (input.sections ?? parsePromptSections(input.prompt)).map((section) => ({
    ...section,
    tokens: estimate(section.text),
  }));
  const preserve = new Set((input.preserveIds ?? []).map((id) => id.toLowerCase()));
  const required = sections.filter(
    (section) => isRequiredPromptSection(section) || preserve.has(section.id.toLowerCase()),
  );
  const requiredTokens = required.reduce((sum, section) => sum + section.tokens, 0);
  const compactedSections: string[] = [];
  const compactionDetails: PromptCompaction[] = [];
  let total = sections.reduce((sum, section) => sum + section.tokens, 0);
  const original = total;

  if (total <= budget) {
    return {
      status: "ok",
      prompt: sections.map((section) => section.text).join("\n\n"),
      promptTokens: total,
      promptBudget: budget,
      compactedSections,
      compactionDetails,
      removedTokens: 0,
      taskClass: input.taskClass,
      model: input.model,
      reason: "ST-129.11: промпт укладывается в бюджет без сжатия",
    };
  }

  if (requiredTokens > budget) {
    const suggested = nextPowerOfTwo(Math.max(2048, original));
    return {
      status: "overflow",
      prompt: input.prompt,
      promptTokens: total,
      promptBudget: budget,
      compactedSections,
      compactionDetails,
      removedTokens: 0,
      taskClass: input.taskClass,
      model: input.model,
      reason:
        `ST-129.11: ctx_overflow — обязательные секции SCOPE/файлы/gate занимают ~${requiredTokens} ` +
        `токенов при бюджете ${budget} (всего ~${total}). Сжатие невозможно: поднимите num_ctx до ${suggested} ` +
        `или используйте модель с большим контекстом.`,
    };
  }

  const removable = sections
    .filter(
      (section) => !isRequiredPromptSection(section) && !preserve.has(section.id.toLowerCase()) && section.tokens > 0,
    )
    .sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]);

  for (const section of removable) {
    if (total <= budget) break;
    const excess = total - budget;
    if (section.priority === "low" || excess >= section.tokens) {
      total -= section.tokens;
      section.text = "";
      compactedSections.push(section.id);
      compactionDetails.push({ id: section.id, action: "removed", removedTokens: section.tokens, keptTokens: 0 });
      continue;
    }
    const target = Math.max(0, section.tokens - excess);
    const compacted = compactSectionText(section, target);
    const removed = section.tokens - compacted.keptTokens;
    if (removed <= 0) continue;
    section.text = compacted.text;
    total -= removed;
    compactedSections.push(section.id);
    compactionDetails.push({
      id: section.id,
      action: "compacted",
      removedTokens: removed,
      keptTokens: compacted.keptTokens,
    });
  }

  if (total > budget) {
    const suggested = nextPowerOfTwo(Math.max(2048, original));
    return {
      status: "overflow",
      prompt: input.prompt,
      promptTokens: total,
      promptBudget: budget,
      compactedSections,
      compactionDetails,
      removedTokens: original - total,
      taskClass: input.taskClass,
      model: input.model,
      reason:
        `ST-129.11: ctx_overflow — после сжатия ~${total} токенов при бюджете ${budget}. ` +
        `Поднимите num_ctx до ${suggested} или возьмите модель с большим контекстом.`,
    };
  }

  const prompt = sections
    .filter((section) => section.text.length > 0)
    .map((section) => section.text)
    .join("\n\n");
  return {
    status: "compacted",
    prompt,
    promptTokens: total,
    promptBudget: budget,
    compactedSections,
    compactionDetails,
    removedTokens: original - total,
    taskClass: input.taskClass,
    model: input.model,
    reason:
      `ST-129.11: промпт сжат с ${original} до ${total} токенов под бюджет ${budget}; ` +
      `удалено ${original - total} токенов из секций ${compactedSections.join(", ")}`,
  };
}

/** Бюджет задачи из профиля модели с учётом резерва га/isafety. */
export function promptBudgetFromProfile(profile: ModelProfile, safetyTokens = 0): number {
  return Math.max(0, profile.safePromptTokens - Math.max(0, Math.trunc(safetyTokens)));
}

/** Поля для history: ровно те имена, что требует ST-129.11. */
export function promptBudgetHistoryFields(result: PromptBudgetResult): Record<string, unknown> {
  return {
    promptTokens: result.promptTokens,
    promptBudget: result.promptBudget,
    compactedSections: [...result.compactedSections],
    promptBudgetStatus: result.status,
    promptBudgetRemovedTokens: result.removedTokens,
  };
}

/** Человекочитаемая причина для лога/dry_run. */
export function formatPromptBudgetResult(result: PromptBudgetResult): string {
  return result.reason;
}

/* ------------------------------------------------------------------------- *
 * QW-6 (AF-1.2): распределение контекстного бюджета, extractive-сжатие и
 * алерт при превышении. Детерминированно, без вызовов модели: суммаризация
 * локальной Tier-0 моделью остаётся внешним оптом, здесь — TF-IDF scoring.
 * ------------------------------------------------------------------------- */

export interface ContextBudgetPart {
  id: string;
  estimatedTokens: number;
  priority: PromptSectionPriority;
  required?: boolean;
}

export interface ContextBudgetAllocation {
  id: string;
  allocatedTokens: number;
  estimatedTokens: number;
  required: boolean;
  truncated: boolean;
}

export interface ContextBudgetPlan {
  totalBudgetTokens: number;
  allocatedTokens: number;
  unallocatedTokens: number;
  requiredTokens: number;
  overBudget: boolean;
  allocations: ContextBudgetAllocation[];
}

const CONTEXT_PRIORITY_WEIGHT: Record<PromptSectionPriority, number> = {
  required: 0,
  high: 3,
  medium: 2,
  low: 1,
};

/**
 * AF-1.2: распределяет бюджет между частями контекста. Обязательные части
 * получают свои токены первыми; остаток делится по весам приоритета с
 * перераспределением излишков частей, упёршихся в свой размер. Если
 * обязательные части сами превышают бюджет — `overBudget: true`, а их
 * выделение не урезается (давление на вызывающего, а не тихая потеря).
 */
export function allocateContextBudget(
  totalBudgetTokens: number,
  parts: readonly ContextBudgetPart[],
): ContextBudgetPlan {
  const totalBudget = Math.max(0, Math.trunc(Number.isFinite(totalBudgetTokens) ? totalBudgetTokens : 0));
  const normalized = parts.map((part) => ({
    id: String(part.id ?? ""),
    estimatedTokens: Math.max(0, Math.trunc(Number.isFinite(part.estimatedTokens) ? part.estimatedTokens : 0)),
    priority: part.priority,
    required: part.required === true || part.priority === "required",
  }));
  const requiredTokens = normalized
    .filter((part) => part.required)
    .reduce((sum, part) => sum + part.estimatedTokens, 0);
  const allocations = new Map<string, number>();
  for (const part of normalized) {
    if (part.required) allocations.set(part.id, part.estimatedTokens);
  }
  let remaining = Math.max(0, totalBudget - requiredTokens);
  const flexible = normalized.filter((part) => !part.required);
  // Итеративное распределение: часть не получает больше своего размера,
  // высвобожденный остаток уходит следующим кругом.
  for (let round = 0; round <= flexible.length && remaining > 0; round++) {
    const open = flexible.filter((part) => (allocations.get(part.id) ?? 0) < part.estimatedTokens);
    if (open.length === 0) break;
    const totalWeight = open.reduce((sum, part) => sum + CONTEXT_PRIORITY_WEIGHT[part.priority], 0);
    if (totalWeight <= 0) break;
    let spentThisRound = 0;
    for (const part of open) {
      const share = Math.floor((remaining * CONTEXT_PRIORITY_WEIGHT[part.priority]) / totalWeight);
      const room = part.estimatedTokens - (allocations.get(part.id) ?? 0);
      const give = Math.min(room, Math.max(0, share));
      if (give > 0) {
        allocations.set(part.id, (allocations.get(part.id) ?? 0) + give);
        spentThisRound += give;
      }
    }
    remaining -= spentThisRound;
    if (spentThisRound === 0) {
      // Округление вниз не дало ходов при remaining > 0: по одному токену
      // старшим по приоритету открытым частям.
      let progressed = false;
      for (const part of open) {
        if (remaining <= 0) break;
        if ((allocations.get(part.id) ?? 0) < part.estimatedTokens) {
          allocations.set(part.id, (allocations.get(part.id) ?? 0) + 1);
          remaining--;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
  }
  const allocationRows: ContextBudgetAllocation[] = normalized.map((part) => {
    const allocatedTokens = part.required
      ? part.estimatedTokens
      : Math.min(part.estimatedTokens, allocations.get(part.id) ?? 0);
    return {
      id: part.id,
      allocatedTokens,
      estimatedTokens: part.estimatedTokens,
      required: part.required,
      truncated: allocatedTokens < part.estimatedTokens,
    };
  });
  const allocatedTokens = allocationRows.reduce((sum, row) => sum + row.allocatedTokens, 0);
  return {
    totalBudgetTokens: totalBudget,
    allocatedTokens,
    unallocatedTokens: Math.max(0, totalBudget - allocatedTokens),
    requiredTokens,
    overBudget: requiredTokens > totalBudget,
    allocations: allocationRows,
  };
}

function contextTermFrequencies(text: string): Map<string, number> {
  const freq = new Map<string, number>();
  for (const term of text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []) {
    if (term.length < 2) continue;
    freq.set(term, (freq.get(term) ?? 0) + 1);
  }
  return freq;
}

function scoreContextUnit(unit: string, inverseDocFreq: Map<string, number>): number {
  const terms = unit.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (terms.length === 0) return 0;
  let score = 0;
  for (const term of terms) {
    if (term.length < 2) continue;
    score += inverseDocFreq.get(term) ?? 1;
  }
  return score / Math.sqrt(terms.length);
}

export interface TruncateContextOptions {
  estimate?: (text: string) => number;
  /** Размер окна головы/хвоста в долях бюджета (по умолчанию 0.15). */
  edgeShare?: number;
}

/**
 * AF-1.2: TF-IDF-подобное extractive-сжатие текста под бюджет токенов.
 * Единицы (строки/предложения) ранжируются по редкости терминов внутри
 * текста с бонусом головы/хвоста; порядок исходного текста сохраняется.
 * Вызывающая сторона получает ровно ≤ maxTokens по тому же estimate,
 * которым пользуется prompt-budget.
 */
export function truncateContext(text: string, maxTokens: number, options: TruncateContextOptions = {}): string {
  const estimate = options.estimate ?? estimatePromptTokens;
  const budget = Math.max(0, Math.trunc(Number.isFinite(maxTokens) ? maxTokens : 0));
  const source = String(text ?? "");
  if (budget <= 0) return "";
  if (estimate(source) <= budget) return source;
  const units = source
    .split(/(?<=[.!?…])\s+|\n+/)
    .map((unit) => unit.trim())
    .filter((unit) => unit.length > 0);
  if (units.length === 0) return "";
  const docFreq = new Map<string, number>();
  const unitTerms = units.map((unit) => new Set(contextTermFrequencies(unit).keys()));
  for (const terms of unitTerms) {
    for (const term of terms) docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
  }
  const inverseDocFreq = new Map<string, number>();
  for (const [term, df] of docFreq) inverseDocFreq.set(term, Math.log(1 + units.length / df));
  const edgeShare = Math.min(0.5, Math.max(0, options.edgeShare ?? 0.15));
  const ranked = units
    .map((unit, index) => {
      const edgeBonus =
        index < Math.ceil(units.length * edgeShare) || index >= units.length - Math.ceil(units.length * edgeShare)
          ? 1.5
          : 1;
      return { index, unit, score: scoreContextUnit(unit, inverseDocFreq) * edgeBonus };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const keptIndexes = new Set<number>();
  let used = 0;
  for (const candidate of ranked) {
    const tokens = estimate(candidate.unit) + (keptIndexes.size > 0 ? 1 : 0);
    if (used + tokens > budget) continue;
    keptIndexes.add(candidate.index);
    used += tokens;
  }
  if (keptIndexes.size === 0) {
    // Даже самая «дешёвая» единица не влезает целиком: грубая нарезка по
    // бюджету через тот же estimate (по символам, с запасом на разделитель).
    let prefix = "";
    for (const ch of source) {
      if (estimate(prefix + ch) > budget) break;
      prefix += ch;
    }
    return prefix.trim();
  }
  return units.filter((_unit, index) => keptIndexes.has(index)).join("\n");
}

/** AF-1.2: extractive-суммаризация контекста (без вызова локальной модели). */
export function summarizeContext(text: string, maxTokens: number, options: TruncateContextOptions = {}): string {
  return truncateContext(text, maxTokens, options);
}

export type ContextBudgetAlertLevel = "ok" | "warning" | "overflow";

export interface ContextBudgetAlert {
  level: ContextBudgetAlertLevel;
  promptTokens: number;
  contextBudgetTokens: number;
  usageRatio: number;
  message: string;
}

/**
 * AF-1.2: алерт при превышении заданного бюджета контекста задачи
 * (`task.context_budget_tokens` на уровне вызывающего кода). Предупреждение
 * — от 90% бюджета, overflow — выше бюджета; окно выбора — вызывающий код.
 */
export function evaluateContextBudgetAlert(
  promptTokens: number,
  contextBudgetTokens: number,
  warningAtRatio = 0.9,
): ContextBudgetAlert {
  const tokens = Math.max(0, Math.trunc(Number.isFinite(promptTokens) ? promptTokens : 0));
  const budget = Math.max(0, Math.trunc(Number.isFinite(contextBudgetTokens) ? contextBudgetTokens : 0));
  const ratio = budget === 0 ? (tokens > 0 ? Number.POSITIVE_INFINITY : 0) : tokens / budget;
  if (budget > 0 && tokens > budget) {
    return {
      level: "overflow",
      promptTokens: tokens,
      contextBudgetTokens: budget,
      usageRatio: ratio,
      message: `QW-6/AF-1.2: ctx_overflow — промпт ~${tokens} токенов при бюджете контекста ${budget}`,
    };
  }
  if (budget > 0 && ratio >= warningAtRatio) {
    return {
      level: "warning",
      promptTokens: tokens,
      contextBudgetTokens: budget,
      usageRatio: ratio,
      message: `QW-6/AF-1.2: промпт ~${tokens} токенов — ${Math.round(ratio * 100)}% бюджета контекста ${budget}`,
    };
  }
  return {
    level: "ok",
    promptTokens: tokens,
    contextBudgetTokens: budget,
    usageRatio: budget === 0 ? 0 : ratio,
    message: "QW-6/AF-1.2: расход контекста в бюджете",
  };
}

export interface ContextRetentionPolicy {
  ttlMs: number;
  maxEntries: number;
}

/** AF-1.2: политика retention контекстных частей (по умолчанию как кэш). */
export function normalizeContextRetentionPolicy(value: unknown): ContextRetentionPolicy {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const ttlRaw = Number(raw.ttlMs ?? raw.ttlSeconds ?? raw.retentionMs);
  const ttlMs =
    Number.isFinite(ttlRaw) && ttlRaw > 0
      ? Math.trunc(
          raw.ttlSeconds !== undefined && raw.ttlMs === undefined && raw.retentionMs === undefined
            ? ttlRaw * 1000
            : ttlRaw,
        )
      : 10 * 60 * 1000;
  const maxRaw = Number(raw.maxEntries);
  return {
    ttlMs: Math.min(Math.max(ttlMs, 1000), 24 * 60 * 60 * 1000),
    maxEntries: Number.isFinite(maxRaw) && maxRaw > 0 ? Math.min(Math.trunc(maxRaw), 10_000) : 64,
  };
}

export interface LocalModelSummaryRequest {
  model: string;
  prompt: string;
  maxTokens: number;
  timeoutMs: number;
}

export interface LocalModelSummarizeOptions {
  maxTokens: number;
  model?: string;
  prompt?: string;
  timeoutMs?: number;
  /** Транспорт вызова локальной модели; задаётся вызывающим кодом явно. */
  invoke?: (request: LocalModelSummaryRequest) => Promise<string>;
}

export interface LocalModelSummaryResult {
  ok: boolean;
  text: string;
  usedFallback: boolean;
  model: string;
  error?: string;
}

/**
 * QW-6/AF-1.2: Tier-0 суммаризация локальной моделью как контракт с явным
 * инъектируемым транспортом. Никаких сетевых вызовов/захардкоженных имён
 * моделей: без model/invoke или при ошибке/пустом ответе детерминированный
 * fallback `summarizeContext` сохраняет бюджет и не роняет ход.
 */
export async function summarizeContextWithLocalModel(
  text: string,
  options: LocalModelSummarizeOptions,
): Promise<LocalModelSummaryResult> {
  const input = typeof text === "string" ? text : String(text ?? "");
  const maxTokens = Number.isFinite(options?.maxTokens) && options.maxTokens > 0 ? Math.trunc(options.maxTokens) : 128;
  const model = typeof options?.model === "string" ? options.model.trim() : "";
  const fallback = (error: string): LocalModelSummaryResult => ({
    ok: false,
    text: summarizeContext(input, maxTokens),
    usedFallback: true,
    model,
    error,
  });
  if (!model) return fallback("summarizeContextWithLocalModel: model обязателен");
  if (typeof options.invoke !== "function") return fallback("summarizeContextWithLocalModel: invoke обязателен");
  if (!input.trim()) return { ok: true, text: "", usedFallback: false, model };
  try {
    const timeoutMs =
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.trunc(options.timeoutMs)
        : 30_000;
    const prompt =
      (typeof options.prompt === "string" && options.prompt.trim()) ||
      `Сократи контекст до ~${maxTokens} токенов, сохранив факты, вердикты и пути:\n\n${input}`;
    const response = await options.invoke({ model, prompt, maxTokens, timeoutMs });
    const summarized = typeof response === "string" ? response.trim() : "";
    if (!summarized) return fallback("summarizeContextWithLocalModel: пустой ответ модели");
    const bounded = estimatePromptTokens(summarized) > maxTokens ? truncateContext(summarized, maxTokens) : summarized;
    return { ok: true, text: bounded, usedFallback: false, model };
  } catch (error: unknown) {
    return fallback(`summarizeContextWithLocalModel: ${error instanceof Error ? error.message : String(error)}`);
  }
}
