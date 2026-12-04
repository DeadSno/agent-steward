/**
 * ST-129.4: контракт tool-call для локальных моделей.
 *
 * Модель не может быть перехвачена на уровне opencode CLI, поэтому защита
 * трёхслойная: (1) пресет прав до старта, (2) жёсткий контракт в промпте с одним
 *примером и списком объявленных файлов, (3) чистая валидация аргументов с
 *одной repair-попыткой и счётчиком `toolCallInvalid`.
 */
import { checkWriteScope, type WriteScopeCheckInput } from "./permissions.js";

export type ToolClassPreset = "full" | "patch" | "read-only" | "triage";

export const TOOL_ARG_REQUIREMENTS: Record<string, readonly string[]> = {
  read: ["path"],
  write: ["path", "content"],
  edit: ["path"],
  patch: ["path"],
  apply_patch: ["patch"],
  multiedit: ["path"],
  bash: ["command"],
  shell: ["command"],
  glob: ["pattern"],
  grep: ["pattern"],
  webfetch: ["url"],
  websearch: ["query"],
  skill: ["name"],
  subagent: ["prompt"],
};

const WRITE_TOOLS = new Set(["write", "edit", "patch", "apply_patch", "multiedit", "notebookedit", "bash", "shell"]);

export interface ToolCallCandidate {
  tool?: unknown;
  name?: unknown;
  arguments?: unknown;
  args?: unknown;
}

export interface ToolCallValidation {
  ok: boolean;
  reason: string;
  tool: string;
  arguments: Record<string, unknown>;
}

export interface ToolPresetResult {
  allowed: string[];
  denied: string[];
}

const PRESET_ALLOW: Record<ToolClassPreset, readonly string[]> = {
  full: [],
  patch: ["read", "glob", "grep", "edit", "write", "patch", "bash"],
  "read-only": ["read", "glob", "grep", "skill"],
  triage: ["read", "glob", "grep"],
};

export function isWriteTool(tool: string): boolean {
  return WRITE_TOOLS.has(tool.toLowerCase());
}

export function parseToolCall(raw: unknown): ToolCallValidation {
  const candidate = (raw && typeof raw === "object" ? raw : {}) as ToolCallCandidate;
  const rawTool = candidate.tool ?? candidate.name;
  const tool = typeof rawTool === "string" ? rawTool.trim() : "";
  const rawArgs = candidate.arguments ?? candidate.args;
  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
  if (!tool) return fail("", "нет имени инструмента");
  const required = TOOL_ARG_REQUIREMENTS[tool.toLowerCase()];
  if (!required) return fail(tool, `неизвестный инструмент ${tool}`);
  const missing = required.filter((field) => {
    const value = args[field];
    return value === undefined || value === null || value === "";
  });
  if (missing.length > 0) return fail(tool, `отсутствуют обязательные поля: ${missing.join(", ")}`);
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      return fail(tool, `поле ${key} имеет недопустимый тип`);
    }
  }
  return { ok: true, reason: "", tool, arguments: args };
}

function fail(tool: string, reason: string): ToolCallValidation {
  recordToolCallInvalid(tool);
  return {
    ok: false,
    reason: `ST-129.4: некорректный tool-call (${tool}): ${reason}. Повторите вызов с валидными аргументами.`,
    tool,
    arguments: {},
  };
}

/** Пресет класс задач: дополнительно сужает список разрешённых инструментов. */
export function resolveToolClassPreset(
  preset: string | undefined,
  allowedTools?: readonly string[],
  deniedTools?: readonly string[],
): ToolPresetResult {
  const name = (preset ?? "full") as ToolClassPreset;
  const base = PRESET_ALLOW[name] ?? PRESET_ALLOW.full;
  const explicit = allowedTools?.map((t) => t.trim().toLowerCase()).filter(Boolean) ?? [];
  const denied = new Set((deniedTools ?? []).map((t) => t.trim().toLowerCase()));
  const allowed =
    base.length === 0 ? [...explicit] : explicit.length > 0 ? explicit.filter((t) => base.includes(t)) : [...base];
  return {
    allowed: [...new Set(allowed)].filter((t) => !denied.has(t)).sort(),
    denied: [
      ...new Set([
        ...denied,
        ...(base.length ? Object.keys(TOOL_ARG_REQUIREMENTS).filter((t) => !base.includes(t)) : []),
      ]),
    ].sort(),
  };
}

/** Маска write-scope применяется ДО патча: путь вне зоны отклоняется сразу. */
export function maskWriteScope(
  paths: readonly string[],
  input: Omit<WriteScopeCheckInput, "target">,
): { allowed: string[]; denied: { path: string; reason: string }[] } {
  const allowed: string[] = [];
  const denied: { path: string; reason: string }[] = [];
  for (const path of paths) {
    const decision = checkWriteScope({ ...input, target: path });
    if (decision.allowed) allowed.push(decision.resolvedPath ?? path);
    else denied.push({ path, reason: decision.reason });
  }
  return { allowed, denied };
}

export function buildRepairPrompt(violation: ToolCallValidation): string {
  if (violation.ok) return "";
  return `Исправьте ровно одну repair-попытку (один tool-call) и повторите. ${violation.reason} Температура 0, без изменения SCOPE.`;
}

export function appendToolContract(prompt: string, preset: string, scope?: string): string {
  return `${prompt}\n\n${buildToolContractSection({ preset, scope })}`;
}

export interface ToolContractOptions {
  preset: string;
  files?: readonly string[];
  scope?: string;
  example?: string;
}

export function buildToolContractSection(options: ToolContractOptions): string {
  const preset = (options.preset ?? "full") as ToolClassPreset;
  const { allowed } = resolveToolClassPreset(preset);
  const files = (options.files ?? []).filter(Boolean);
  const lines = [
    "ST-129.4: КОНТРАКТ ИНСТРУМЕНТОВ (строго соблюдать):",
    `Класс задачи: ${preset}. Разрешены только: ${allowed.length ? allowed.join(", ") : "все объявленные инструменты"}.`,
    "Перед каждым вызовом проверь имя и аргументы; неверный вызов не должен дойти до файловой системы.",
    "Пример одного корректного вызова: " + (options.example ?? `read {"path": "${files[0] ?? "README.md"}"}`),
  ];
  if (files.length > 0) lines.push("Объявленные файлы SCOPE: " + files.join(", "));
  if (options.scope) lines.push("Write-scope (до патча): " + options.scope);
  lines.push("При ошибке аргументов — одна repair-попытка с температурой 0 и текстом ошибки, без изменения SCOPE.");
  return lines.join("\n");
}

let invalidCalls = 0;
const invalidByTool = new Map<string, number>();

export function recordToolCallInvalid(tool: string): void {
  invalidCalls += 1;
  const key = tool || "unknown";
  invalidByTool.set(key, (invalidByTool.get(key) ?? 0) + 1);
}

export function toolCallInvalidStats(): { total: number; byTool: Record<string, number> } {
  return { total: invalidCalls, byTool: Object.fromEntries(invalidByTool) };
}

export function resetToolCallInvalidStats(): void {
  invalidCalls = 0;
  invalidByTool.clear();
}
