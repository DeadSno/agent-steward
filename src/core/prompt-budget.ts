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
