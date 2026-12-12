/**
 * HYB-1.1: feature snapshot попытки (shadow, слой 2b Router v2).
 *
 * На каждый маршрут и исход сохраняются признаки момента роутинга: repo hash,
 * языки, класс/пресет, бюджет контекст-токенов, gate, sensitivity, дедлайн,
 * resident/VRAM/probe, harness/provider/model, egress и попадание в облако,
 * пометка провайдера о кеше. Снимок пишется ТОЛЬКО в shadow-режиме через
 * необязательный sink: поведение роутинга не меняется, sink по умолчанию
 * отсутствует (no-op), а ошибки sink никогда не пробрасываются наверх.
 *
 * Все поля опциональны и null-safe: неизвестное значение — null, никогда
 * домысленный ноль или пустая строка. Старые записи без новых полей читаются
 * толерантно (пропущенные поля → null); неизвестная schemaVersion отвергается.
 * БД при этом не трогается — персистентность отдана sink (JSONL у bench,
 * вызывающий код у роутера), миграция не требуется.
 */

import { createHash } from "node:crypto";
import { HYBRID_ESCALATION_REASONS, type HybridEscalationReason } from "./hybrid-bench.js";

/** Версия схемы снимка признаков. */
export const HYBRID_FEATURES_SCHEMA_VERSION = "1";

/** Формат записи «снимок + исход» для JSONL-потребителей (HYB-1.2). */
export const HYBRID_FEATURE_RECORD_FORMAT = "agent-steward.record.hybrid-feature";

/** Версия формата записи снимка. */
export const HYBRID_FEATURE_RECORD_VERSION = "1.0";

/** Поля снимка, которые могут быть неизвестны (null = не measured). */
export const HYBRID_FEATURE_FIELD_NAMES = [
  "taskType",
  "repoHash",
  "languages",
  "toolPresetClass",
  "budgeterContextTokens",
  "gatePresent",
  "gateType",
  "sensitivity",
  "localOnly",
  "deadlineMs",
  "modelResident",
  "freeVramMb",
  "probeTtftMs",
  "probeTokPerSec",
  "harnessId",
  "providerId",
  "modelId",
  "egressAllowed",
  "routedToCloud",
  "providerCacheMark",
] as const;

export type HybridFeatureFieldName = (typeof HYBRID_FEATURE_FIELD_NAMES)[number];

/** Снимок признаков в момент роутинга. Неизвестное — null. */
export interface HybridFeatureSnapshot {
  schemaVersion: string;
  capturedAt: string;
  /** Нормализованный тип шага (ключ соединения с обучением L2). */
  taskType: string | null;
  /** Короткий хэш идентичности repo; сырой путь не хранится. */
  repoHash: string | null;
  /** Языки по расширениям файлов задачи, сортировка; null — неизвестно. */
  languages: string[] | null;
  /** Класс/пресет инструментов или задачи (taskClass у bench). */
  toolPresetClass: string | null;
  /** Оценка контекст-токенов бюджетером до попытки. */
  budgeterContextTokens: number | null;
  gatePresent: boolean | null;
  gateType: string | null;
  sensitivity: string | null;
  localOnly: boolean | null;
  /** Дедлайн/окно попытки, мс. */
  deadlineMs: number | null;
  modelResident: boolean | null;
  freeVramMb: number | null;
  probeTtftMs: number | null;
  probeTokPerSec: number | null;
  harnessId: string | null;
  providerId: string | null;
  modelId: string | null;
  egressAllowed: boolean | null;
  routedToCloud: boolean | null;
  /** Cache-hit/discount пометка провайдера, если отдана. */
  providerCacheMark: string | null;
}

/** Вход билдера: всё опционально, неизвестное станет null. */
export interface HybridFeatureInput {
  taskType?: string | null;
  /** Идентичность repo (путь/URL) — хранится только её хэш. */
  repoIdentity?: string | null;
  repoHash?: string | null;
  languages?: readonly string[] | null;
  paths?: readonly string[] | null;
  toolPresetClass?: string | null;
  budgeterContextTokens?: number | null;
  gatePresent?: boolean | null;
  gateType?: string | null;
  sensitivity?: string | null;
  localOnly?: boolean | null;
  deadlineMs?: number | null;
  modelResident?: boolean | null;
  freeVramMb?: number | null;
  probeTtftMs?: number | null;
  probeTokPerSec?: number | null;
  harnessId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  egressAllowed?: boolean | null;
  routedToCloud?: boolean | null;
  providerCacheMark?: string | null;
}

/** Исход попытки, прикрепляемый к снимку пост-фактум. */
export interface HybridFeatureOutcome {
  gatePassed: boolean | null;
  firstPass: boolean | null;
  accepted: boolean | null;
  attempts: number | null;
  durationMs: number | null;
  escalationReason: HybridEscalationReason | null;
}

/** Полная shadow-запись: снимок роутинга + исход (outcome может отсутствовать). */
export interface HybridFeatureRecord {
  format: string;
  version: string;
  schemaVersion: string;
  capturedAt: string;
  snapshot: HybridFeatureSnapshot;
  outcome: HybridFeatureOutcome | null;
}

/** Приёмник shadow-записей; ошибки sink глушатся вызывающим кодом. */
export type HybridFeatureSink = (record: HybridFeatureRecord) => void;

const MAX_STRING_LENGTH = 200;

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return null;
  }
  return trimmed.length > MAX_STRING_LENGTH ? trimmed.slice(0, MAX_STRING_LENGTH) : trimmed;
}

function cleanBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function cleanCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.round(value);
}

function cleanPositive(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value;
}

function cleanLanguages(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const languages = [...new Set(value.map(cleanString).filter((v): v is string => v !== null))].sort();
  return languages.length > 0 ? languages : null;
}

/** Короткий хэш идентичности repo (12 hex); пустая идентичность → null. */
export function hashRepoIdentity(identity: string | null | undefined): string | null {
  const cleaned = cleanString(identity ?? null);
  if (cleaned === null) {
    return null;
  }
  return createHash("sha256").update(cleaned).digest("hex").slice(0, 12);
}

/** Расширение файла → язык (для HYB-1.1 languagesFromPaths). */
export const EXTENSION_LANGUAGES: Readonly<Record<string, string>> = Object.freeze({
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  md: "markdown",
  markdown: "markdown",
  json: "json",
  go: "go",
  rs: "rust",
  cs: "csharp",
  java: "java",
  rb: "ruby",
  sh: "shell",
  ps1: "shell",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  css: "css",
  html: "html",
  sql: "sql",
});

/** Языки по расширениям путей: сортировка, без дублей, неизвестные игнорируются. */
export function languagesFromPaths(paths: readonly string[]): string[] {
  const found = new Set<string>();
  for (const p of paths) {
    const match = /\.([A-Za-z0-9]+)$/.exec(p.trim());
    if (!match) {
      continue;
    }
    const language = EXTENSION_LANGUAGES[match[1].toLowerCase()];
    if (language) {
      found.add(language);
    }
  }
  return [...found].sort();
}

/** Собирает снимок из входа: неизвестное → null, мусор отбрасывается в null. */
export function buildHybridFeatureSnapshot(
  input: HybridFeatureInput = {},
  now: Date | string = new Date(),
): HybridFeatureSnapshot {
  const capturedAt = now instanceof Date ? now.toISOString() : (cleanString(now) ?? new Date().toISOString());
  const languages =
    cleanLanguages(input.languages) ?? (input.paths ? cleanLanguages(languagesFromPaths(input.paths)) : null);
  return {
    schemaVersion: HYBRID_FEATURES_SCHEMA_VERSION,
    capturedAt,
    taskType: cleanString(input.taskType),
    repoHash: hashRepoIdentity(input.repoIdentity) ?? cleanString(input.repoHash),
    languages,
    toolPresetClass: cleanString(input.toolPresetClass),
    budgeterContextTokens: cleanCount(input.budgeterContextTokens),
    gatePresent: cleanBoolean(input.gatePresent),
    gateType: cleanString(input.gateType),
    sensitivity: cleanString(input.sensitivity),
    localOnly: cleanBoolean(input.localOnly),
    deadlineMs: cleanCount(input.deadlineMs),
    modelResident: cleanBoolean(input.modelResident),
    freeVramMb: cleanCount(input.freeVramMb),
    probeTtftMs: cleanCount(input.probeTtftMs),
    probeTokPerSec: cleanPositive(input.probeTokPerSec),
    harnessId: cleanString(input.harnessId),
    providerId: cleanString(input.providerId),
    modelId: cleanString(input.modelId),
    egressAllowed: cleanBoolean(input.egressAllowed),
    routedToCloud: cleanBoolean(input.routedToCloud),
    providerCacheMark: cleanString(input.providerCacheMark),
  };
}

/** Нормализует исход: незнакомые причины эскалации → null, числа санитизируются. */
export function normalizeHybridFeatureOutcome(raw: unknown): HybridFeatureOutcome | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const o = raw as Record<string, unknown>;
  const reason = cleanString(o.escalationReason);
  const escalationReason =
    reason !== null && (HYBRID_ESCALATION_REASONS as readonly string[]).includes(reason)
      ? (reason as HybridEscalationReason)
      : null;
  return {
    gatePassed: cleanBoolean(o.gatePassed),
    firstPass: cleanBoolean(o.firstPass),
    accepted: cleanBoolean(o.accepted),
    attempts: cleanCount(o.attempts),
    durationMs: cleanCount(o.durationMs),
    escalationReason,
  };
}

/** Прикрепляет исход к снимку (чистая функция, снимок не мутируется). */
export function attachHybridFeatureOutcome(
  snapshot: HybridFeatureSnapshot,
  outcome: Partial<HybridFeatureOutcome> | null,
): HybridFeatureRecord {
  return {
    format: HYBRID_FEATURE_RECORD_FORMAT,
    version: HYBRID_FEATURE_RECORD_VERSION,
    schemaVersion: snapshot.schemaVersion,
    capturedAt: snapshot.capturedAt,
    snapshot,
    outcome: outcome ? normalizeHybridFeatureOutcome(outcome) : null,
  };
}

/**
 * Толерантный ридер снимка: отсутствующие/мусорные поля → null (старые строки).
 * Отвергает только не-объект и чужую schemaVersion.
 */
export function normalizeHybridFeatureSnapshot(raw: unknown): HybridFeatureSnapshot | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const s = raw as Record<string, unknown>;
  if (s.schemaVersion !== HYBRID_FEATURES_SCHEMA_VERSION) {
    return null;
  }
  const capturedAt = cleanString(s.capturedAt);
  if (capturedAt === null) {
    return null;
  }
  return {
    schemaVersion: HYBRID_FEATURES_SCHEMA_VERSION,
    capturedAt,
    taskType: cleanString(s.taskType),
    repoHash: cleanString(s.repoHash),
    languages: cleanLanguages(s.languages),
    toolPresetClass: cleanString(s.toolPresetClass),
    budgeterContextTokens: cleanCount(s.budgeterContextTokens),
    gatePresent: cleanBoolean(s.gatePresent),
    gateType: cleanString(s.gateType),
    sensitivity: cleanString(s.sensitivity),
    localOnly: cleanBoolean(s.localOnly),
    deadlineMs: cleanCount(s.deadlineMs),
    modelResident: cleanBoolean(s.modelResident),
    freeVramMb: cleanCount(s.freeVramMb),
    probeTtftMs: cleanCount(s.probeTtftMs),
    probeTokPerSec: cleanPositive(s.probeTokPerSec),
    harnessId: cleanString(s.harnessId),
    providerId: cleanString(s.providerId),
    modelId: cleanString(s.modelId),
    egressAllowed: cleanBoolean(s.egressAllowed),
    routedToCloud: cleanBoolean(s.routedToCloud),
    providerCacheMark: cleanString(s.providerCacheMark),
  };
}

/** Строгая проверка каноничного снимка (для валидации bench-записей). */
export function isHybridFeatureSnapshot(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const s = value as Record<string, unknown>;
  if (s.schemaVersion !== HYBRID_FEATURES_SCHEMA_VERSION) {
    return false;
  }
  if (cleanString(s.capturedAt) === null) {
    return false;
  }
  const fields: readonly [string, "string" | "bool" | "count" | "positive" | "langs"][] = [
    ["taskType", "string"],
    ["repoHash", "string"],
    ["languages", "langs"],
    ["toolPresetClass", "string"],
    ["budgeterContextTokens", "count"],
    ["gatePresent", "bool"],
    ["gateType", "string"],
    ["sensitivity", "string"],
    ["localOnly", "bool"],
    ["deadlineMs", "count"],
    ["modelResident", "bool"],
    ["freeVramMb", "count"],
    ["probeTtftMs", "count"],
    ["probeTokPerSec", "positive"],
    ["harnessId", "string"],
    ["providerId", "string"],
    ["modelId", "string"],
    ["egressAllowed", "bool"],
    ["routedToCloud", "bool"],
    ["providerCacheMark", "string"],
  ];
  for (const [name, kind] of fields) {
    const v = s[name];
    if (v === null || v === undefined) {
      continue;
    }
    if (kind === "string" && cleanString(v) === null) return false;
    if (kind === "bool" && typeof v !== "boolean") return false;
    if (kind === "count" && cleanCount(v) === null) return false;
    if (kind === "positive" && cleanPositive(v) === null) return false;
    if (kind === "langs" && cleanLanguages(v) === null) return false;
  }
  return true;
}

/** Толерантный парсер одной записи (принимает и старые строки без новых полей). */
export function parseHybridFeatureRecord(raw: unknown): HybridFeatureRecord | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  // Допускаем и «голый» снимок без обёртки (старые строки до записи исхода).
  const snapshotRaw = r.snapshot !== undefined ? r.snapshot : r;
  const snapshot = normalizeHybridFeatureSnapshot(snapshotRaw);
  if (!snapshot) {
    return null;
  }
  return {
    format: HYBRID_FEATURE_RECORD_FORMAT,
    version: HYBRID_FEATURE_RECORD_VERSION,
    schemaVersion: snapshot.schemaVersion,
    capturedAt: snapshot.capturedAt,
    snapshot,
    outcome: normalizeHybridFeatureOutcome(r.outcome),
  };
}

/** Полнота снимка: сколько полей измерено из всех возможных. */
export function hybridFeatureCompleteness(snapshot: HybridFeatureSnapshot): {
  present: number;
  total: number;
  missing: string[];
} {
  const missing: string[] = [];
  for (const name of HYBRID_FEATURE_FIELD_NAMES) {
    const value = snapshot[name];
    if (value === null || value === undefined || (Array.isArray(value) && value.length === 0)) {
      missing.push(name);
    }
  }
  return {
    present: HYBRID_FEATURE_FIELD_NAMES.length - missing.length,
    total: HYBRID_FEATURE_FIELD_NAMES.length,
    missing,
  };
}

export function serializeHybridFeatureRecord(record: HybridFeatureRecord): string {
  return JSON.stringify(record);
}

export function parseHybridFeatureJsonl(text: string): {
  records: HybridFeatureRecord[];
  errors: { line: number; message: string }[];
} {
  const records: HybridFeatureRecord[] = [];
  const errors: { line: number; message: string }[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed === "") {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      errors.push({ line: index + 1, message: error instanceof Error ? error.message : String(error) });
      return;
    }
    const record = parseHybridFeatureRecord(parsed);
    if (!record) {
      errors.push({ line: index + 1, message: "невалидная запись снимка признаков" });
      return;
    }
    records.push(record);
  });
  return { records, errors };
}

/**
 * Shadow-запись: строит снимок (+исход) и отдаёт sink. Без sink — no-op null.
 * Никогда не бросает: ошибка sink/контекста на маршрутизацию не влияет.
 */
export function recordHybridFeature(
  sink: HybridFeatureSink | undefined,
  input: HybridFeatureInput,
  outcome?: Partial<HybridFeatureOutcome> | null,
  now: Date | string = new Date(),
): HybridFeatureRecord | null {
  if (!sink) {
    return null;
  }
  try {
    const record = attachHybridFeatureOutcome(buildHybridFeatureSnapshot(input, now), outcome ?? null);
    sink(record);
    return record;
  } catch {
    return null;
  }
}
