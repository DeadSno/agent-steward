/**
 * ST-129.4: контракт tool-call для локальных моделей.
 *
 * Модель не может быть перехвачена на уровне opencode CLI, поэтому защита
 * трёхслойная: (1) пресет прав до старта, (2) жёсткий контракт в промпте с одним
 *примером и списком объявленных файлов, (3) чистая валидация аргументов с
 *одной repair-попыткой и счётчиком `toolCallInvalid`.
 */
import { checkWriteScope, type WriteScopeCheckInput } from "./permissions.js";
import { isLocalModelRef } from "./local-progress.js";
import {
  inferTaskClassFromTools,
  normalizeLocalTaskClass,
  profileRefusal,
  resolveModelProfile,
  supportsTaskClass,
  type LocalTaskClass,
  type ModelProfile,
} from "./model-profile.js";
import { validateToolArgumentsSchema } from "./structured-output.js";
import { resolve as resolvePath } from "node:path";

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

export interface TaskToolPolicy extends ToolPresetResult {
  preset: ToolClassPreset;
  /** Класс после применения профиля модели; undefined — ограничения по классу нет. */
  taskClass: LocalTaskClass | undefined;
  /** Класс, который следовал из allowedTools до профиля. */
  requestedTaskClass: LocalTaskClass | undefined;
  /** Пресет был сужен профилем модели или глобальной политикой. */
  capped: boolean;
  reason: string;
  /**
   * CR-8: абсолютный путь отчёта делегирования, если triage/summary-задаче
   * разрешён `write` ИМЕННО на этот путь (контракт ST-101.1/ST-114.1 иначе
   * недостижим: пресет triage запрещает write, а отчёт обязан лежать файлом).
   */
  delegationReportPath?: string;
}

export interface TaskToolPolicyInput {
  globalPolicy?: string;
  taskClass?: LocalTaskClass;
  /**
   * TI-1 follow-up: класс задан явно (не выведен из allowedTools) — неподдерживаемый
   * профиль не капит его до triage, а причина честно несёт отказ ST-129.10 (QA-HYB-15).
   */
  explicitTaskClass?: boolean;
  model?: string | null;
  modelProfile?: ModelProfile | null;
  allowedTools?: readonly string[];
  deniedTools?: readonly string[];
  /** CR-8: путь файла отчёта делегирования для исключения triage-write (см. TaskToolPolicy). */
  delegationReportPath?: string;
}

const TASK_CLASS_PRESET: Record<LocalTaskClass, ToolClassPreset> = {
  triage: "triage",
  summary: "triage",
  "read-only": "read-only",
  patch: "patch",
  build: "full",
};

const PRESET_ORDER: Record<ToolClassPreset, number> = { triage: 0, "read-only": 1, patch: 2, full: 3 };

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
  const schema = validateToolArgumentsSchema(tool, args);
  if (!schema.valid) {
    return fail(tool, `аргументы не проходят JSON Schema (ST-129.18): ${schema.errors.join("; ")}`);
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

/** ST-129.12: выбирает пресет по классу задачи и профилю модели. */
export function resolveTaskToolPolicy(input: TaskToolPolicyInput = {}): TaskToolPolicy {
  const requested = input.taskClass;
  let effective = requested;
  let capped = false;
  let reason = requested ? `класс задачи ${requested}` : "класс задачи не задан";

  const profile =
    input.modelProfile ?? (input.model && isLocalModelRef(input.model) ? resolveModelProfile(input.model) : null);
  if (effective && profile && !supportsTaskClass(profile, effective)) {
    if (input.explicitTaskClass === true) {
      // TI-1 follow-up: явный класс не снижаем молча до triage (QA-HYB-15) —
      // preflight откажет ST-129.10, и policy-причина обязана это честно показать.
      reason = `${reason}; ${profileRefusal(profile, effective)}`;
    } else {
      const supported = profile.supportedClasses;
      effective = supported.includes("triage") ? "triage" : supported.includes("summary") ? "summary" : "triage";
      capped = true;
      reason =
        `ST-129.12: профиль ${profile.model} не поддерживает ${requested}; ` + `пресет снижен до класса ${effective}`;
    }
  }

  let preset = effective ? TASK_CLASS_PRESET[effective] : "full";
  if (input.globalPolicy === "secure" && PRESET_ORDER[preset] > PRESET_ORDER["read-only"]) {
    preset = "read-only";
    capped = true;
    reason += `${reason ? "; " : ""}ST-129.12: secure-политика сужает пресет до read-only`;
  }

  const resolved = resolveToolClassPreset(preset, input.allowedTools, input.deniedTools);
  // CR-8 (вариант a): triage-пресет (классы triage/summary; secure-кап переводит
  // пресет в read-only и исключён условием preset==='triage') запрещает write,
  // но контракт делегирования ST-101.1/ST-114.1 требует файл отчёта. Исключение —
  // только когда вызывающий явно запросил write в allowedTools, не запретил его
  // в deniedTools и передал путь отчёта: write открывается лишь на этот путь
  // (проверка — validateToolCallWithPolicy), остальные write-инструменты закрыты.
  const reportPathRaw = input.delegationReportPath?.trim();
  const wantsWrite = (input.allowedTools ?? []).some((t) => t.trim().toLowerCase() === "write");
  const writeDenied = (input.deniedTools ?? []).some((t) => t.trim().toLowerCase() === "write");
  const reportException = Boolean(reportPathRaw) && preset === "triage" && wantsWrite && !writeDenied;
  const delegationReportPath = reportException && reportPathRaw ? resolvePath(reportPathRaw) : undefined;
  return {
    preset,
    taskClass: effective,
    requestedTaskClass: requested,
    allowed: delegationReportPath ? [...new Set([...resolved.allowed, "write"])].sort() : resolved.allowed,
    denied: delegationReportPath ? resolved.denied.filter((t) => t.toLowerCase() !== "write") : resolved.denied,
    capped,
    reason: delegationReportPath
      ? `${reason}; CR-8: write разрешён только на путь отчёта делегирования ${delegationReportPath}`
      : reason,
    delegationReportPath,
  };
}

export function resolveTaskToolPolicyForTask(
  globalPolicy: string | undefined,
  model: string | undefined | null,
  allowedTools?: readonly string[],
  deniedTools?: readonly string[],
  explicitTaskClass?: LocalTaskClass,
  delegationReportPath?: string,
): TaskToolPolicy {
  // TI-1: явный класс определения перекрывает вывод из allowedTools.
  const explicit = normalizeLocalTaskClass(explicitTaskClass);
  const taskClass =
    explicit ?? (allowedTools && allowedTools.length > 0 ? inferTaskClassFromTools([...allowedTools]) : undefined);
  return resolveTaskToolPolicy({
    globalPolicy,
    model,
    taskClass,
    explicitTaskClass: explicit !== undefined,
    allowedTools,
    deniedTools,
    delegationReportPath,
  });
}

/** ST-129.12: контракт в промпте с учётом фактического пресета и белого списка. */
export function appendTaskToolContract(prompt: string, policy: TaskToolPolicy, scope?: string): string {
  return appendToolContract(prompt, policy.preset, scope, policy.allowed, policy.denied);
}

export interface ToolPolicyValidationOptions {
  /** Корень write-scope; для write/edit/patch путь проверяется до вызова. */
  writeScope?: {
    allowedRoot: string;
    baseDir?: string;
    allowOutside?: boolean;
    extraRoots?: readonly string[];
  };
}

/** ST-129.12: отклоняет инструмент, которого нет в пресете, до выполнения. */
export function validateToolCallWithPolicy(
  raw: unknown,
  policy: Pick<TaskToolPolicy, "preset" | "allowed" | "denied" | "delegationReportPath">,
  options: ToolPolicyValidationOptions = {},
): ToolCallValidation {
  const parsed = parseToolCall(raw);
  if (!parsed.ok) return parsed;
  const tool = parsed.tool.toLowerCase();
  const denied = policy.denied.some((item) => item.toLowerCase() === tool);
  const allowed = policy.allowed.length === 0 || policy.allowed.some((item) => item.toLowerCase() === tool);
  if (denied || !allowed) {
    return {
      ok: false,
      tool: parsed.tool,
      arguments: {},
      reason:
        `ST-129.12: инструмент ${parsed.tool} запрещён пресетом ${policy.preset}; ` +
        `разрешены: ${policy.allowed.length > 0 ? policy.allowed.join(", ") : "все объявленные"}.`,
    };
  }
  // CR-8: write при делегированном исключении triage разрешён только на путь отчёта.
  if (tool === "write" && policy.delegationReportPath) {
    const target = parsed.arguments.path;
    const targetPath = typeof target === "string" && target.trim() ? resolvePath(target.trim()) : "";
    const same =
      Boolean(targetPath) &&
      (process.platform === "win32"
        ? targetPath.toLowerCase() === policy.delegationReportPath.toLowerCase()
        : targetPath === policy.delegationReportPath);
    if (!same) {
      return {
        ok: false,
        tool: parsed.tool,
        arguments: {},
        reason:
          `CR-8: write разрешён только на путь отчёта делегирования ${policy.delegationReportPath}; ` +
          `запись в ${typeof target === "string" && target.trim() ? target : "<без пути>"} отклонена.`,
      };
    }
  }
  const scope = options.writeScope;
  if (scope && isWriteTool(tool)) {
    const pathValue = parsed.arguments.path;
    if (typeof pathValue === "string" && pathValue.trim()) {
      const decision = checkWriteScope({
        policy: {
          allowedRoot: scope.allowedRoot,
          allowOutside: scope.allowOutside === true,
          extraRoots: [...(scope.extraRoots ?? [])],
          configured: true,
        },
        baseDir: scope.baseDir ?? scope.allowedRoot,
        target: pathValue,
      });
      if (!decision.allowed) {
        return {
          ok: false,
          tool: parsed.tool,
          arguments: {},
          reason: `ST-129.12: ${parsed.tool} вне write-scope: ${decision.reason}`,
        };
      }
    }
  }
  return parsed;
}

export function formatToolPolicySummary(policy: TaskToolPolicy): string {
  const classes = policy.taskClass ? `, класс ${policy.taskClass}` : "";
  const allowed = policy.allowed.length > 0 ? policy.allowed.join(", ") : "все объявленные";
  return `ST-129.12: пресет ${policy.preset}${classes}; разрешены: ${allowed}.`;
}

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

export function appendToolContract(
  prompt: string,
  preset: string,
  scope?: string,
  allowedTools?: readonly string[],
  deniedTools?: readonly string[],
): string {
  return `${prompt}\n\n${buildToolContractSection({ preset, scope, allowedTools, deniedTools })}`;
}

export interface ToolContractOptions {
  preset: string;
  files?: readonly string[];
  scope?: string;
  example?: string;
  allowedTools?: readonly string[];
  deniedTools?: readonly string[];
}

export function buildToolContractSection(options: ToolContractOptions): string {
  const preset = (options.preset ?? "full") as ToolClassPreset;
  const { allowed } = resolveToolClassPreset(preset, options.allowedTools, options.deniedTools);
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
