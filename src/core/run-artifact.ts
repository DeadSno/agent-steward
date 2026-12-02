/**
 * Деталь 3.22 / ST-40: контракт артефакта прогона и компиляция сквозного
 * контекста (CONCEPT §6 шаг 4, §9, §10, §11.5).
 *
 * Артефакт — минимальный структурированный снимок завершённого прогона:
 * вход (хеш промпта и список файлов), выход, ошибки и вердикт объективного
 * гейта. Сырой промпт НЕ сохраняется: в память прогона попадают только хеш и
 * длина входа, а выход и ошибки проходят маскировку через `redactSecretsInText()`.
 *
 * Компилятор подставляет артефакты предыдущих прогонов в промпт следующего по
 * явному бюджету (токены и число артефактов) и работает fail-open: невалидный
 * артефакт пропускается, а не роняет сборку. Модуль чистый: без БД, HTTP, ОС и
 * `@opencode-*`; время и идентификаторы задаёт вызывающая сторона.
 */

import { createHash } from "node:crypto";
import { redactSecretsInText } from "./secrets.js";

/** Версия формата артефакта — меняется при изменении полей или semantics. */
export const RUN_ARTIFACT_VERSION = "1.0";

/** Машинный идентификатор формата. */
export const RUN_ARTIFACT_FORMAT = "agent-steward.run-artifact";

/** Методика, которая показывается рядом с метрикой повторного использования. */
export const RUN_ARTIFACT_METHODOLOGY_URL =
  "https://github.com/DeadSno/agent-steward/blob/main/docs/CONTEXT-ARTIFACTS.md#methodology";

/** Формат скомпилированного блока артефактов. */
export const RUN_ARTIFACT_CONTEXT_FORMAT = "agent-steward.run-artifact-context";

/** Предел размера одного артефакта по умолчанию (байты канонического JSON). */
export const DEFAULT_ARTIFACT_MAX_BYTES = 24_000;

/** Доля окна модели, доступная артефактам, если бюджет не задан явно. */
export const DEFAULT_ARTIFACT_BUDGET_RATIO = 0.25;

/** Минимальная оценка токенов, ниже которой артефакты не вставляются. */
export const MIN_ARTIFACT_TOKEN_BUDGET = 64;

/** Грубая оценка: ~4 символа на токен, как и в ARCH-5 (`src/db/run-context.ts`). */
export const ARTIFACT_CHARS_PER_TOKEN = 4;

const TRUNCATION_MARKER = "…[урезано]";

/** Вердикт объективного гейта прогона. */
export interface RunArtifactGateVerdict {
  objective: boolean;
  passed: boolean;
  /** Попытки до успеха; 1 = успех с первой попытки. */
  attempts?: number;
  /** Идентификатор шага/проверки для отладки. */
  stepId?: string;
}

/** Входные данные артефакта. Промпт используется только для хеша. */
export interface RunArtifactInput {
  runId: string;
  taskName: string;
  /** ISO-метка времени; передаётся вызывающей стороной (детерминизм). */
  createdAt: string;
  prompt?: string;
  files?: string[];
  output?: string;
  error?: string | string[];
  gate?: RunArtifactGateVerdict;
}

export interface RunArtifactOptions {
  /** Предел канонического JSON одного артефакта. */
  maxBytes?: number;
}

/** Канонический, детерминированный снимок прогона. */
export interface RunArtifact {
  kind: "run-artifact";
  version: string;
  format: string;
  methodologyUrl: string;
  runId: string;
  taskName: string;
  createdAt: string;
  input: {
    sha256: string;
    charCount: number;
    files: string[];
  };
  output: string;
  errors: string[];
  gate: RunArtifactGateVerdict | null;
  /** true, если выход/ошибки/файлы были урезаны ради лимита размера. */
  truncated: boolean;
  /** Размер канонического JSON после урезания (без поля sizeBytes). */
  sizeBytes: number;
}

export interface ArtifactBudget {
  /** Оценка токенов базового промпта; если не задана, считается по тексту. */
  basePromptTokens?: number;
  /** Окно контекста выбранной модели. */
  contextWindow?: number;
  /** Доля окна под артефакты; по умолчанию 0.25. */
  ratio?: number;
  /** Абсолютный лимит токенов под артефакты (имеет приоритет над долей). */
  maxTokens?: number;
  /** Максимум артефактов в промпте. */
  maxArtifacts?: number;
  /** Минимальный полезный бюджет; меньше — артефакты не вставляются. */
  minTokens?: number;
}

export interface IncludedArtifact {
  runId: string;
  taskName: string;
  bytes: number;
}

export type ArtifactSkipReason = "budget" | "invalid" | "duplicate" | "not-objective-passed";

export interface SkippedArtifact {
  runId: string;
  reason: ArtifactSkipReason;
}

export interface CompiledArtifactContext {
  kind: "run-artifact-context";
  version: string;
  format: string;
  prompt: string;
  included: IncludedArtifact[];
  skipped: SkippedArtifact[];
  estimatedTokens: number;
  budgetTokens: number;
  truncated: boolean;
}

export interface ArtifactReuseReport {
  kind: "artifact-reuse";
  includedCount: number;
  usedCount: number;
  reusedRunIds: string[];
  unusedRunIds: string[];
  reason: "no-artifacts" | "not-reused" | "partial" | "reused";
}

/** Ошибка контракта: неверные обязательные поля или повреждённый JSON. */
export class RunArtifactValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunArtifactValidationError";
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function canonicalJson(value: object): string {
  return JSON.stringify(value);
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function normalizeErrors(error: string | string[] | undefined): string[] {
  if (error === undefined) return [];
  const list = Array.isArray(error) ? error : [error];
  return list.filter((item) => typeof item === "string" && item.length > 0).map((item) => redactSecretsInText(item));
}

function fitText(value: string, limitChars: number): { text: string; truncated: boolean } {
  if (value.length <= limitChars) return { text: value, truncated: false };
  if (limitChars <= 0) return { text: "", truncated: value.length > 0 };
  return {
    text: value.slice(0, Math.max(0, limitChars - TRUNCATION_MARKER.length)) + TRUNCATION_MARKER,
    truncated: true,
  };
}

/** Урезает выход, ошибки и файлы до тех пор, пока JSON не уложится в лимит. */
function shrinkToLimit(artifact: RunArtifact, maxBytes: number): RunArtifact {
  let current: RunArtifact = { ...artifact, sizeBytes: 0 };
  for (let pass = 0; pass < 8; pass += 1) {
    const size = byteLength(canonicalJson(current));
    if (size <= maxBytes) break;
    const excess = size - maxBytes + 8; // запас на маркер и JSON-escaping
    if (current.output.length > 0) {
      const fitted = fitText(current.output, Math.max(0, current.output.length - excess));
      current = { ...current, output: fitted.text, truncated: current.truncated || fitted.truncated };
    } else if (current.errors.length > 0) {
      const joined = current.errors.join("\n");
      const fitted = fitText(joined, Math.max(0, joined.length - excess));
      current = {
        ...current,
        errors: fitted.text ? [fitted.text] : [],
        truncated: current.truncated || fitted.truncated,
      };
    } else if (current.input.files.length > 0) {
      const joined = current.input.files.join("\n");
      const fitted = fitText(joined, Math.max(0, joined.length - excess));
      current = {
        ...current,
        input: { ...current.input, files: fitted.text ? fitted.text.split("\n") : [] },
        truncated: current.truncated || fitted.truncated,
      };
    } else {
      // Фиксированные поля больше лимита — дальше урезать нечего.
      break;
    }
  }
  return current;
}

/**
 * Собирает артефакт. Одинаковый вход даёт побайтово одинаковый результат;
 * `createdAt` не берётся из часов системы намеренно.
 */
export function buildRunArtifact(input: RunArtifactInput, options: RunArtifactOptions = {}): RunArtifact {
  const runId = String(input.runId ?? "").trim();
  const taskName = String(input.taskName ?? "").trim();
  const createdAt = String(input.createdAt ?? "").trim();
  if (!runId || !taskName) {
    throw new RunArtifactValidationError("runId и taskName обязательны");
  }
  if (!createdAt || Number.isNaN(Date.parse(createdAt))) {
    throw new RunArtifactValidationError("createdAt должен быть ISO-меткой времени");
  }
  const prompt = String(input.prompt ?? "");
  const files = [...new Set((input.files ?? []).filter((f) => typeof f === "string" && f.length > 0))].sort();
  const output = redactSecretsInText(String(input.output ?? ""));
  const errors = normalizeErrors(input.error);
  let gate: RunArtifactGateVerdict | null = null;
  if (input.gate) {
    gate = { objective: Boolean(input.gate.objective), passed: Boolean(input.gate.passed) };
    if (Number.isFinite(input.gate.attempts)) {
      gate.attempts = Math.max(1, Math.floor(input.gate.attempts ?? 1));
    }
    if (input.gate.stepId) gate.stepId = String(input.gate.stepId);
  }
  const maxBytes = Math.max(512, options.maxBytes ?? DEFAULT_ARTIFACT_MAX_BYTES);
  const artifact: RunArtifact = {
    kind: "run-artifact",
    version: RUN_ARTIFACT_VERSION,
    format: RUN_ARTIFACT_FORMAT,
    methodologyUrl: RUN_ARTIFACT_METHODOLOGY_URL,
    runId,
    taskName,
    createdAt,
    input: { sha256: sha256(prompt), charCount: prompt.length, files },
    output,
    errors,
    gate,
    truncated: false,
    sizeBytes: 0,
  };
  const fitted = shrinkToLimit(artifact, maxBytes);
  return { ...fitted, sizeBytes: byteLength(canonicalJson(fitted)) };
}

/** Каноническая сериализация: поля в фиксированном порядке, без лишнего. */
export function serializeRunArtifact(artifact: RunArtifact): string {
  return canonicalJson({
    kind: "run-artifact",
    version: artifact.version,
    format: artifact.format,
    methodologyUrl: artifact.methodologyUrl,
    runId: artifact.runId,
    taskName: artifact.taskName,
    createdAt: artifact.createdAt,
    input: artifact.input,
    output: artifact.output,
    errors: artifact.errors,
    gate: artifact.gate,
    truncated: artifact.truncated,
    sizeBytes: artifact.sizeBytes,
  });
}

/** Парсит артефакт и проверяет формат, версию и размер; fail-closed на мутацию. */
export function parseRunArtifact(text: string): RunArtifact {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new RunArtifactValidationError("артефакт не является JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RunArtifactValidationError("артефакт должен быть объектом");
  }
  const artifact = raw as RunArtifact;
  if (
    artifact.kind !== "run-artifact" ||
    artifact.version !== RUN_ARTIFACT_VERSION ||
    artifact.format !== RUN_ARTIFACT_FORMAT ||
    typeof artifact.runId !== "string" ||
    typeof artifact.taskName !== "string" ||
    typeof artifact.output !== "string" ||
    !Array.isArray(artifact.errors) ||
    !artifact.input ||
    typeof artifact.input.sha256 !== "string"
  ) {
    throw new RunArtifactValidationError("неверный контракт артефакта");
  }
  const size = byteLength(canonicalJson({ ...artifact, sizeBytes: 0 }));
  if (artifact.sizeBytes !== size) {
    throw new RunArtifactValidationError("sizeBytes не совпадает с каноническим размером");
  }
  return artifact;
}

/** Грубая оценка числа токенов по правилу ~4 символа на токен. */
export function estimateArtifactTokens(text: string): number {
  return Math.ceil(text.length / ARTIFACT_CHARS_PER_TOKEN);
}

function renderArtifactBlock(artifact: RunArtifact): string {
  const gate = artifact.gate
    ? `гейт: objective=${artifact.gate.objective ? "true" : "false"}, passed=${artifact.gate.passed ? "true" : "false"}, attempts=${artifact.gate.attempts ?? 1}${artifact.gate.stepId ? `, step=${artifact.gate.stepId}` : ""}`
    : "гейт: отсутствует";
  const files = artifact.input.files.length ? artifact.input.files.map((f) => `  - ${f}`).join("\n") : "  - (нет)";
  const errors = artifact.errors.length
    ? artifact.errors.map((e) => `  - ${e.replace(/\r?\n/g, " ")}`).join("\n")
    : "  - (нет)";
  return [
    `### Прогон ${artifact.runId} — ${artifact.taskName}`,
    `- Вход: sha256=${artifact.input.sha256}, символов=${artifact.input.charCount}`,
    "- Файлы:",
    files,
    `- ${gate}`,
    "- Вывод:",
    artifact.output || "(пусто)",
    "- Ошибки:",
    errors,
    "",
  ].join("\n");
}

/**
 * Компилирует артефакты предыдущих прогонов в промпт следующего. По умолчанию
 * берутся только артефакты с объективным пройденным гейтом — так в контекст не
 * попадают самооценки и провальные прогоны. Порядок детерминирован: createdAt,
 * затем runId. Невалидные записи пропускаются без исключения.
 */
export function compileRunArtifactPrompt(
  basePrompt: string,
  artifacts: RunArtifact[],
  options: ArtifactBudget = {},
): CompiledArtifactContext {
  const window = Math.max(1, options.contextWindow ?? 128_000);
  const ratio = Math.min(1, Math.max(0, options.ratio ?? DEFAULT_ARTIFACT_BUDGET_RATIO));
  const minTokens = Math.max(0, options.minTokens ?? MIN_ARTIFACT_TOKEN_BUDGET);
  const baseTokens = options.basePromptTokens ?? estimateArtifactTokens(basePrompt);
  const windowBudget = Math.floor(window * ratio) - baseTokens;
  const budgetTokens = Math.max(0, Math.min(options.maxTokens ?? windowBudget, windowBudget));
  const skipped: SkippedArtifact[] = [];
  const included: IncludedArtifact[] = [];
  const seen = new Set<string>();
  const sections: string[] = [];
  let usedTokens = 0;
  let truncated = false;

  const ordered = [...(Array.isArray(artifacts) ? artifacts : [])].sort((a, b) => {
    const byTime = String(a?.createdAt ?? "").localeCompare(String(b?.createdAt ?? ""));
    return byTime !== 0 ? byTime : String(a?.runId ?? "").localeCompare(String(b?.runId ?? ""));
  });

  for (const artifact of ordered) {
    const runId = typeof artifact?.runId === "string" ? artifact.runId : "";
    if (!runId || !artifact?.input || typeof artifact.output !== "string") {
      skipped.push({ runId: runId || "(без runId)", reason: "invalid" });
      continue;
    }
    if (seen.has(runId)) {
      skipped.push({ runId, reason: "duplicate" });
      continue;
    }
    seen.add(runId);
    if (!artifact.gate?.objective || !artifact.gate.passed) {
      skipped.push({ runId, reason: "not-objective-passed" });
      continue;
    }
    if (included.length >= Math.max(0, options.maxArtifacts ?? Number.MAX_SAFE_INTEGER)) {
      skipped.push({ runId, reason: "budget" });
      continue;
    }
    const remaining = budgetTokens - usedTokens;
    if (remaining < minTokens || remaining <= 0) {
      skipped.push({ runId, reason: "budget" });
      continue;
    }
    const full = renderArtifactBlock(artifact);
    const limitChars = Math.max(0, remaining * ARTIFACT_CHARS_PER_TOKEN);
    const fitted = fitText(full, limitChars);
    if (fitted.truncated) truncated = true;
    const cost = estimateArtifactTokens(fitted.text);
    if (cost <= 0) {
      skipped.push({ runId, reason: "budget" });
      continue;
    }
    sections.push(fitted.text);
    included.push({ runId, taskName: artifact.taskName, bytes: byteLength(fitted.text) });
    usedTokens += cost;
  }

  const header = sections.length
    ? ["Контекст предыдущих прогонов (только объективные пройденные гейты):", ""].join("\n")
    : "";
  const prompt = sections.length ? `${basePrompt}\n\n${header}${sections.join("\n")}` : basePrompt;
  return {
    kind: "run-artifact-context",
    version: RUN_ARTIFACT_VERSION,
    format: RUN_ARTIFACT_CONTEXT_FORMAT,
    prompt,
    included,
    skipped,
    estimatedTokens: usedTokens,
    budgetTokens,
    truncated,
  };
}

/**
 * Проверка повторного использования (CONCEPT §11.5): какие из включённых в
 * контекст артефактов реально использованы в новом прогоне.
 */
export function verifyRunArtifactReuse(compiled: CompiledArtifactContext, usedRunIds: string[]): ArtifactReuseReport {
  const includedIds = compiled.included.map((item) => item.runId);
  const used = [...new Set(usedRunIds.filter((id) => includedIds.includes(id)))];
  const unused = includedIds.filter((id) => !used.includes(id));
  const reason =
    includedIds.length === 0
      ? "no-artifacts"
      : used.length === 0
        ? "not-reused"
        : unused.length === 0
          ? "reused"
          : "partial";
  return {
    kind: "artifact-reuse",
    includedCount: includedIds.length,
    usedCount: used.length,
    reusedRunIds: used,
    unusedRunIds: unused,
    reason,
  };
}
