// Деталь 3.23 / ST-41.1: контракт crew-ролей и передача артефакта
// от worker к reviewer. Чистый модуль: не читает часы, диски и сеть,
// не знает про MCP-инструменты и не расширяет контракт RPC.
//
// Принцип: роль определяет только способ работы с артефактом. Вердикт
// гейта и Effect Intent остаются прерогативой оркестратора execution loop
// (см. docs/PIPELINE.md), агент не может их подменить.

import type { AgentRole } from "./agents.js";

/** Идентификатор формата контракта ролей. */
export const CREW_ROLES_FORMAT = "agent-steward/crew-roles";
/** Версия контракта ролей. */
export const CREW_ROLES_VERSION = "1.0.0";
/** Ссылка на методику ролей и handoff. */
export const CREW_ROLES_METHODOLOGY_URL =
  "https://github.com/DeadSno/agent-steward/blob/main/docs/PIPELINE.md#crew-roles";
/** Предел числа ключей артефактов в одном handoff. */
export const CREW_MAX_ARTIFACTS = 32;
/** Предел длины сериализованного вывода в одном handoff. */
export const CREW_MAX_OUTPUT_CHARS = 8192;
/** Предел глубины проверки вложенных структур. */
const MAX_INSPECTION_DEPTH = 8;

/** Действия, которые может совершать роль над артефактом. */
export type CrewAction =
  | "artifact.produce"
  | "artifact.review"
  | "gate.verdict"
  | "effect_intent.record"
  | "effect_intent.apply"
  | "plan.decompose";

/**
 * Матрица способностей. Гейт и эффекты намеренно не выдаются ни одной
 * роли: они доступны только оркестратору.
 */
export const ROLE_CAPABILITIES: Readonly<Record<AgentRole, readonly CrewAction[]>> = Object.freeze({
  planner: Object.freeze(["plan.decompose"] as const),
  worker: Object.freeze(["artifact.produce"] as const),
  reviewer: Object.freeze(["artifact.review"] as const),
});

/** Ключи, которые агент не имеет права передавать оркестратору. */
export const RESERVED_DECISION_KEYS: readonly string[] = Object.freeze([
  "gateVerdict",
  "gate",
  "verdict",
  "effectIntents",
  "effects",
  "effectsAppliedAt",
]);

/** Ошибка нарушения контракта ролей. */
export class CrewRoleError extends Error {
  readonly code = "CREW_ROLE_ERROR";
  readonly role?: AgentRole;
  readonly action?: string;

  constructor(message: string, options: { role?: AgentRole; action?: string } = {}) {
    super(message);
    this.name = "CrewRoleError";
    this.role = options.role;
    this.action = options.action;
  }
}

/** Артефакт передачи от worker к reviewer. */
export interface CrewHandoffArtifact {
  /** Идентификатор формата. */
  format: string;
  /** Версия контракта. */
  version: string;
  /** Детерминированный ключ: runId:stepName:handoff:attempt. */
  key: string;
  /** Идентификатор прогона. */
  runId: string;
  /** Имя шага, создавшего артефакт. */
  stepName: string;
  /** Номер попытки шага. */
  attempt: number;
  /** Роль-производитель. Всегда worker. */
  producer: "worker";
  /** Роль-потребитель. Всегда reviewer. */
  consumer: "reviewer";
  /** Детерминированно сериализованный вывод worker. */
  output: string;
  /** Детерминированная контрольная сумма хранимого вывода. */
  outputSha256: string;
  /** Длина полного вывода до усечения. */
  fullLength: number;
  /** Признак усечения вывода по лимиту. */
  truncated: boolean;
  /** Нормализованные и отсортированные ключи артефактов прогона. */
  artifactKeys: string[];
}

function stableStringify(value: unknown): string {
  if (value === undefined) return "";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

function hashUtf8(value: string): string {
  // Используем доступный в Node16/26 API без подключения криптомодуля
  // в чистом ядре: детерминированный FNV-1a для компактной сверки.
  // Для криптографической целостности артефакты прогона используют SHA-256
  // в environment.ts; здесь хеш служит только маркером усечения.
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Детерминированный ключ handoff для шага и попытки. */
export function crewHandoffKey(runId: string, stepName: string, attempt = 1): string {
  return `${runId}:${stepName}:handoff:${attempt}`;
}

/** Проверка, что роль обладает способностью. Бросает CrewRoleError. */
export function assertCrewRoleAllowed(role: AgentRole, action: CrewAction): void {
  const allowed = ROLE_CAPABILITIES[role] ?? [];
  if (!allowed.includes(action)) {
    throw new CrewRoleError(`Роль ${role} не может выполнить ${action}`, { role, action });
  }
}

/**
 * Запрет подмены решений оркестратора выводом агента.
 * Проверяет вложенные объекты и массивы до MAX_INSPECTION_DEPTH.
 */
export function assertNoRoleOverride(role: AgentRole, payload: unknown): void {
  const visit = (value: unknown, path: string, depth: number): void => {
    if (depth > MAX_INSPECTION_DEPTH || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
      return;
    }
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (RESERVED_DECISION_KEYS.includes(key)) {
        throw new CrewRoleError(
          `Роль ${role} не может подменить решение оркестратора: ${path ? `${path}.` : ""}${key}`,
          { role, action: key },
        );
      }
      visit(nested, path ? `${path}.${key}` : key, depth + 1);
    }
  };
  visit(payload, "", 0);
}

/** Сборка handoff worker → reviewer из вывода шага и ключей артефактов. */
export function buildWorkerHandoff(input: {
  runId: string;
  stepName: string;
  attempt?: number;
  output: unknown;
  artifactKeys?: readonly string[];
}): CrewHandoffArtifact {
  const runId = String(input.runId ?? "").trim();
  const stepName = String(input.stepName ?? "").trim();
  const attempt = input.attempt ?? 1;
  if (!runId || !stepName) {
    throw new CrewRoleError("runId и stepName обязательны для handoff", { role: "worker" });
  }
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new CrewRoleError("attempt должен быть положительным целым числом", { role: "worker" });
  }
  assertNoRoleOverride("worker", input.output);
  assertCrewRoleAllowed("worker", "artifact.produce");

  const artifactKeys = Array.from(
    new Set(
      (input.artifactKeys ?? [])
        .map((key) =>
          String(key ?? "")
            .trim()
            .replace(/\\/g, "/")
            .replace(/^\.\//, ""),
        )
        .filter(Boolean),
    ),
  )
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, CREW_MAX_ARTIFACTS);
  if ((input.artifactKeys ?? []).length > CREW_MAX_ARTIFACTS) {
    throw new CrewRoleError(`Слишком много артефактов: лимит ${CREW_MAX_ARTIFACTS}`, { role: "worker" });
  }

  const full = stableStringify(input.output);
  const truncated = full.length > CREW_MAX_OUTPUT_CHARS;
  const output = truncated ? full.slice(0, CREW_MAX_OUTPUT_CHARS) : full;
  return {
    format: CREW_ROLES_FORMAT,
    version: CREW_ROLES_VERSION,
    key: crewHandoffKey(runId, stepName, attempt),
    runId,
    stepName,
    attempt,
    producer: "worker",
    consumer: "reviewer",
    output,
    outputSha256: hashUtf8(output),
    fullLength: full.length,
    truncated,
    artifactKeys,
  };
}

/** Приём handoff на стороне reviewer с проверкой identity и контракта. */
export function acceptReviewerHandoff(
  handoff: unknown,
  expected: { runId: string; stepName: string; attempt?: number },
): CrewHandoffArtifact {
  assertCrewRoleAllowed("reviewer", "artifact.review");
  if (!handoff || typeof handoff !== "object") {
    throw new CrewRoleError("reviewer ожидает артефакт handoff", { role: "reviewer" });
  }
  const value = handoff as Record<string, unknown>;
  if (value.format !== CREW_ROLES_FORMAT || value.version !== CREW_ROLES_VERSION) {
    throw new CrewRoleError("Неизвестный формат или версия handoff", { role: "reviewer" });
  }
  if (value.producer !== "worker" || value.consumer !== "reviewer") {
    throw new CrewRoleError("Handoff должен быть создан worker и потреблён reviewer", { role: "reviewer" });
  }
  const attempt = expected.attempt ?? 1;
  const key = crewHandoffKey(expected.runId, expected.stepName, attempt);
  if (
    value.runId !== expected.runId ||
    value.stepName !== expected.stepName ||
    value.attempt !== attempt ||
    value.key !== key
  ) {
    throw new CrewRoleError("Handoff не соответствует шагу и попытке reviewer", { role: "reviewer" });
  }
  if (
    typeof value.output !== "string" ||
    typeof value.outputSha256 !== "string" ||
    typeof value.fullLength !== "number" ||
    typeof value.truncated !== "boolean"
  ) {
    throw new CrewRoleError("Повреждён вывод в handoff", { role: "reviewer" });
  }
  if (hashUtf8(value.output) !== value.outputSha256) {
    throw new CrewRoleError("Контрольная сумма вывода не совпала", { role: "reviewer" });
  }
  if (value.output.length > CREW_MAX_OUTPUT_CHARS || value.truncated !== value.fullLength > value.output.length) {
    throw new CrewRoleError("Несоответствие признака усечения вывода", { role: "reviewer" });
  }
  return handoff as CrewHandoffArtifact;
}
