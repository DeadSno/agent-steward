/**
 * ST-129.18: schema-first structured output.
 *
 * Локальные модели чаще ошибаются в форме ответа, чем в содержании. Модуль
 * даёт единые JSON Schema для аргументов инструментов и отчётов
 * FINDING/VERDICT/READ, строгую проверку и repair-подсказку. Ollama получает
 * эти же схемы через `format`, поэтому грамматика ограничивает генерацию там,
 * где это поддерживается, а на выходе всё равно выполняется проверка.
 */

export type JsonSchema = Record<string, unknown>;
export type StructuredReportKind = "finding" | "verdict" | "read";
export type StructuredFormat = "json_schema" | "json";

export interface SchemaIssue {
  path: string;
  message: string;
}

export interface SchemaValidationResult {
  valid: boolean;
  errors: string[];
  issues: SchemaIssue[];
}

export interface StructuredValidationResult extends SchemaValidationResult {
  kind: StructuredReportKind;
  format: StructuredFormat;
  value?: unknown;
}

export interface ParsedStructuredJson {
  ok: boolean;
  value?: unknown;
  error?: string;
}

export interface StructuredHistoryFields {
  structuredKind: StructuredReportKind;
  structuredFormat: StructuredFormat;
  structuredValid: boolean;
  structuredErrors: string[];
}

const STRING = { type: "string", minLength: 1 } as const;

/** Схемы аргументов инструментов. Дополнительные поля разрешены: OpenCode
 * передаёт служебные параметры (offset, timeout и т.п.). */
export const TOOL_ARG_SCHEMAS: Record<string, JsonSchema> = {
  read: { type: "object", required: ["path"], properties: { path: STRING }, additionalProperties: true },
  write: {
    type: "object",
    required: ["path", "content"],
    properties: { path: STRING, content: { type: "string" } },
    additionalProperties: true,
  },
  edit: { type: "object", required: ["path"], properties: { path: STRING }, additionalProperties: true },
  patch: { type: "object", required: ["path"], properties: { path: STRING }, additionalProperties: true },
  apply_patch: {
    type: "object",
    required: ["patch"],
    properties: { patch: STRING },
    additionalProperties: true,
  },
  multiedit: { type: "object", required: ["path"], properties: { path: STRING }, additionalProperties: true },
  bash: { type: "object", required: ["command"], properties: { command: STRING }, additionalProperties: true },
  shell: { type: "object", required: ["command"], properties: { command: STRING }, additionalProperties: true },
  glob: { type: "object", required: ["pattern"], properties: { pattern: STRING }, additionalProperties: true },
  grep: { type: "object", required: ["pattern"], properties: { pattern: STRING }, additionalProperties: true },
  webfetch: { type: "object", required: ["url"], properties: { url: STRING }, additionalProperties: true },
  websearch: { type: "object", required: ["query"], properties: { query: STRING }, additionalProperties: true },
  skill: { type: "object", required: ["name"], properties: { name: STRING }, additionalProperties: true },
  subagent: { type: "object", required: ["prompt"], properties: { prompt: STRING }, additionalProperties: true },
};

export const FINDING_SCHEMA: JsonSchema = {
  type: "object",
  required: ["finding", "evidence"],
  additionalProperties: false,
  properties: {
    finding: { type: "string", minLength: 1, maxLength: 2_000 },
    evidence: { type: "string", minLength: 1, maxLength: 4_000 },
    files: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 50 },
    severity: { enum: ["low", "medium", "high"] },
    line: { type: "integer", minimum: 1 },
  },
};

/** Совпадает по форме с VERDICT из triage: одна причина и уверенность. */
export const VERDICT_SCHEMA: JsonSchema = {
  type: "object",
  required: ["category", "severity", "confidence", "reason"],
  additionalProperties: false,
  properties: {
    category: { enum: ["quality", "timeout", "permission", "network", "unknown"] },
    severity: { enum: ["low", "medium", "high"] },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    reason: { type: "string", minLength: 1, maxLength: 500 },
  },
};

export const READ_REPORT_SCHEMA: JsonSchema = {
  type: "object",
  required: ["files", "findings", "verdict"],
  additionalProperties: false,
  properties: {
    files: {
      type: "array",
      items: { type: "string", minLength: 1 },
      minItems: 1,
      maxItems: 50,
    },
    findings: {
      type: "array",
      items: FINDING_SCHEMA,
      minItems: 1,
      maxItems: 50,
    },
    verdict: { type: "string", minLength: 1, maxLength: 1_000 },
  },
};

export const REPORT_SCHEMAS: Record<StructuredReportKind, JsonSchema> = {
  finding: FINDING_SCHEMA,
  verdict: VERDICT_SCHEMA,
  read: READ_REPORT_SCHEMA,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typeMatches(expected: string, value: unknown): boolean {
  switch (expected) {
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function addIssue(issues: SchemaIssue[], path: string, message: string): void {
  issues.push({ path, message });
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function validateValue(schema: JsonSchema, value: unknown, path: string, issues: SchemaIssue[]): void {
  if (typeof schema.type === "string" && !typeMatches(schema.type, value)) {
    addIssue(issues, path, `ожидался тип ${schema.type}`);
    return;
  }
  if (Array.isArray(schema.type) && !schema.type.some((type) => typeof type === "string" && typeMatches(type, value))) {
    addIssue(issues, path, `ожидался один из типов: ${schema.type.join(", ")}`);
    return;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => sameValue(candidate, value))) {
    addIssue(issues, path, `значение не входит в enum: ${schema.enum.join(", ")}`);
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      addIssue(issues, path, `строка короче ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      addIssue(issues, path, `строка длиннее ${schema.maxLength}`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) {
      addIssue(issues, path, `строка не соответствует pattern ${schema.pattern}`);
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      addIssue(issues, path, `значение меньше ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      addIssue(issues, path, `значение больше ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      addIssue(issues, path, `элементов меньше ${schema.minItems}`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      addIssue(issues, path, `элементов больше ${schema.maxItems}`);
    }
    if (isPlainObject(schema.items)) {
      value.forEach((item, index) => validateValue(schema.items as JsonSchema, item, `${path}[${index}]`, issues));
    }
  }
  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required.filter((key) => typeof key === "string") : [];
    for (const key of required) {
      if (!(key in value) || value[key] === undefined || value[key] === null || value[key] === "") {
        addIssue(issues, `${path}.${key}`, "обязательное поле отсутствует или пустое");
      }
    }
    for (const [key, item] of Object.entries(value)) {
      const child = properties[key];
      if (isPlainObject(child)) {
        validateValue(child, item, `${path}.${key}`, issues);
      } else if (schema.additionalProperties === false) {
        addIssue(issues, `${path}.${key}`, "дополнительное поле запрещено");
      }
    }
  }
}

/** Минимальный JSON-Schema валидатор без внешних зависимостей. */
export function validateAgainstSchema(schema: JsonSchema, value: unknown): SchemaValidationResult {
  const issues: SchemaIssue[] = [];
  validateValue(schema, value, "$", issues);
  return {
    valid: issues.length === 0,
    errors: issues.map((issue) => `${issue.path}: ${issue.message}`),
    issues,
  };
}

/** Проверка аргументов инструмента. Неизвестный инструмент — ошибка схемы. */
export function validateToolArgumentsSchema(tool: string, args: unknown): SchemaValidationResult {
  const schema = TOOL_ARG_SCHEMAS[tool.trim().toLowerCase()];
  if (!schema) {
    return { valid: false, errors: [`неизвестный инструмент ${tool || "(пусто)"}`], issues: [] };
  }
  return validateAgainstSchema(schema, args);
}

/** Достаёт JSON из ответа модели: чистый JSON, fenced-блок или первый объект. */
export function parseStructuredJson(text: unknown): ParsedStructuredJson {
  if (typeof text !== "string" || text.trim() === "") {
    return { ok: false, error: "пустой ответ" };
  }
  const trimmed = text.trim();
  const fenced = /```(?:json|javascript|js)?\s*([\s\S]*?)```/i.exec(trimmed);
  const body = fenced?.[1]?.trim() || trimmed;
  const candidates = [body];
  const objectStart = body.indexOf("{");
  const objectEnd = body.lastIndexOf("}");
  if (objectStart >= 0 && objectEnd > objectStart) candidates.push(body.slice(objectStart, objectEnd + 1));
  const arrayStart = body.indexOf("[");
  const arrayEnd = body.lastIndexOf("]");
  if (arrayStart >= 0 && arrayEnd > arrayStart) candidates.push(body.slice(arrayStart, arrayEnd + 1));
  for (const candidate of candidates) {
    try {
      return { ok: true, value: JSON.parse(candidate) as unknown };
    } catch {
      // Пробуем следующий вариант: вокруг JSON может быть текст.
    }
  }
  return { ok: false, error: "JSON не найден или не парсится" };
}

/** Проверяет FINDING/VERDICT/READ-отчёт по схеме. */
export function validateReport(kind: StructuredReportKind, input: unknown): StructuredValidationResult {
  const parsed = typeof input === "string" ? parseStructuredJson(input) : { ok: true, value: input };
  const format: StructuredFormat = "json_schema";
  if (!parsed.ok) {
    return { kind, format, valid: false, errors: [parsed.error ?? "не JSON"], issues: [], value: undefined };
  }
  const result = validateAgainstSchema(REPORT_SCHEMAS[kind], parsed.value);
  return { kind, format, ...result, value: parsed.value };
}

/** Подсказка для одного repair-retry: что именно не прошло схему. */
export function buildStructuredRepairPrompt(kind: StructuredReportKind, errors: string[]): string {
  const list =
    errors.length > 0 ? errors.map((error) => `- ${error}`).join("\n") : "- форма ответа не соответствует схеме";
  return [
    `ST-129.18: ответ ${kind.toUpperCase()} не прошёл JSON Schema.`,
    "Исправь ответ и верни ТОЛЬКО валидный JSON без пояснений и Markdown:",
    list,
    `Схема: ${JSON.stringify(REPORT_SCHEMAS[kind])}`,
  ].join("\n");
}

/** JSON Schema для Ollama `format`; "json" — если схема недоступна. */
export function ollamaFormatFor(kind: StructuredReportKind): JsonSchema | "json" {
  return REPORT_SCHEMAS[kind] ?? "json";
}

/** Поля истории/артефакта: всегда фиксируют формат, валидность и ошибки. */
export function structuredHistoryFields(result: StructuredValidationResult): StructuredHistoryFields {
  return {
    structuredKind: result.kind,
    structuredFormat: result.format,
    structuredValid: result.valid,
    structuredErrors: [...result.errors],
  };
}

export function formatStructuredResult(result: StructuredValidationResult): string {
  if (result.valid) return `ST-129.18: ${result.kind} прошёл JSON Schema (${result.format}).`;
  return `ST-129.18: ${result.kind} не прошёл JSON Schema: ${result.errors.join("; ")}`;
}
