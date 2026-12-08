/**
 * ST-129.6: A/B-матрица локальных моделей.
 *
 * Модуль не запускает модели сам: он описывает JSONL-запись прогона, разбирает
 * накопленный файл, агрегирует pass-rate по классам задач и обновляет таблицу в
 * документации между стабильными маркерами. Запуск и изоляция worktree живут в
 * `scripts/ab-local.mjs`, чтобы модуль оставался чистым и тестируемым.
 */
import { createHash } from "node:crypto";

export const AB_SCHEMA_VERSION = "1";
export const AB_TABLE_START = "<!-- ST-129.6:ab-table:start -->";
export const AB_TABLE_END = "<!-- ST-129.6:ab-table:end -->";

export type AbRunStatus = "pass" | "fail" | "error";

export interface AbRunRecord {
  schemaVersion: string;
  recordedAt: string;
  model: string;
  taskType: string;
  run: number;
  promptHash: string;
  status: AbRunStatus;
  gatePassed: boolean;
  gateExitCode: number | null;
  gateDurationMs: number | null;
  toolCallInvalid: number;
  tokens: number | null;
  costUsd: number | null;
  error: string | null;
}

export interface AbSummaryRow {
  model: string;
  taskType: string;
  runs: number;
  passes: number;
  fails: number;
  errors: number;
  passRate: number;
  avgGateDurationMs: number | null;
  p95GateDurationMs: number | null;
  toolCallInvalid: number;
  tokens: number;
  costUsd: number;
}

export interface AbParseIssue {
  line: number;
  message: string;
}

export interface AbParseResult {
  records: AbRunRecord[];
  errors: AbParseIssue[];
}

/** Минимальная структурная форма строки `gate_outcomes` для импорта в A/B. */
export interface GateOutcomeLike {
  runId?: string | null;
  taskType?: string | null;
  verdict?: string | null;
  attemptsToPass?: number | null;
  firstPass?: number | boolean | null;
  createdAt?: string | null;
  tokens?: number | null;
  costUsd?: number | null;
  modelVersion?: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

/** Проверка записи после `JSON.parse`; неизвестные поля игнорируются. */
export function isAbRunRecord(value: unknown): value is AbRunRecord {
  if (!isPlainObject(value)) return false;
  if (typeof value.schemaVersion !== "string" || value.schemaVersion !== AB_SCHEMA_VERSION) return false;
  if (typeof value.recordedAt !== "string" || value.recordedAt.trim() === "") return false;
  if (typeof value.model !== "string" || value.model.trim() === "") return false;
  if (typeof value.taskType !== "string" || value.taskType.trim() === "") return false;
  if (!isFiniteNumber(value.run) || !Number.isInteger(value.run) || value.run < 1) return false;
  if (typeof value.promptHash !== "string" || value.promptHash.trim() === "") return false;
  if (value.status !== "pass" && value.status !== "fail" && value.status !== "error") return false;
  if (typeof value.gatePassed !== "boolean") return false;
  if (!isNullableNumber(value.gateExitCode)) return false;
  if (!isNullableNumber(value.gateDurationMs)) return false;
  if (!isFiniteNumber(value.toolCallInvalid) || value.toolCallInvalid < 0) return false;
  if (!isNullableNumber(value.tokens)) return false;
  if (!isNullableNumber(value.costUsd)) return false;
  if (value.error !== null && typeof value.error !== "string") return false;
  return true;
}

export function hashPrompt(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex").slice(0, 12);
}

/** Одна строка JSONL без перевода строки. */
export function serializeAbRecord(record: AbRunRecord): string {
  return JSON.stringify(record);
}

/** Разбирает JSONL, пропускает пустые строки и сообщает номера битых. */
export function parseAbJsonl(text: string): AbParseResult {
  const records: AbRunRecord[] = [];
  const errors: AbParseIssue[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      errors.push({ line: index + 1, message: "строка не является JSON" });
      return;
    }
    if (!isAbRunRecord(parsed)) {
      errors.push({ line: index + 1, message: "запись не соответствует схеме A/B" });
      return;
    }
    records.push(parsed);
  });
  return { records, errors };
}

function percentile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? null;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Группирует записи по модели и классу задачи, сохраняя детерминированный порядок. */
export function summarizeAbRecords(records: readonly AbRunRecord[]): AbSummaryRow[] {
  const groups = new Map<string, AbRunRecord[]>();
  for (const record of records) {
    const key = `${record.model}\u0000${record.taskType}`;
    const group = groups.get(key);
    if (group) {
      group.push(record);
    } else {
      groups.set(key, [record]);
    }
  }
  const rows: AbSummaryRow[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    const durations = group
      .map((record) => record.gateDurationMs)
      .filter((value): value is number => value !== null && Number.isFinite(value));
    const passes = group.filter((record) => record.status === "pass").length;
    const fails = group.filter((record) => record.status === "fail").length;
    const errors = group.filter((record) => record.status === "error").length;
    const tokens = group.reduce((sum, record) => sum + (record.tokens ?? 0), 0);
    const costUsd = group.reduce((sum, record) => sum + (record.costUsd ?? 0), 0);
    rows.push({
      model: first.model,
      taskType: first.taskType,
      runs: group.length,
      passes,
      fails,
      errors,
      passRate: group.length > 0 ? round(passes / group.length, 3) : 0,
      avgGateDurationMs:
        durations.length > 0 ? round(durations.reduce((sum, value) => sum + value, 0) / durations.length, 1) : null,
      p95GateDurationMs: percentile(durations, 0.95),
      toolCallInvalid: group.reduce((sum, record) => sum + record.toolCallInvalid, 0),
      tokens,
      costUsd: round(costUsd, 6),
    });
  }
  rows.sort((a, b) => a.model.localeCompare(b.model) || a.taskType.localeCompare(b.taskType));
  return rows;
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|");
}

function percent(value: number): string {
  return `${round(value * 100, 1)}%`;
}

function duration(value: number | null): string {
  return value === null ? "—" : `${round(value, 1)}`;
}

/** Markdown-таблица со стабильными заголовками. */
export function renderAbTable(rows: readonly AbSummaryRow[]): string {
  const header = [
    "| Модель | Класс задачи | Прогонов | Pass | Fail | Error | Pass rate | Avg gate, ms | P95 gate, ms | toolCallInvalid | Токены | $ |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];
  if (rows.length === 0) {
    header.push("| — | — | 0 | 0 | 0 | 0 | 0% | — | — | 0 | 0 | 0 |");
    return header.join("\n");
  }
  for (const row of rows) {
    header.push(
      `| ${escapeCell(row.model)} | ${escapeCell(row.taskType)} | ${row.runs} | ${row.passes} | ${row.fails} | ${row.errors} | ${percent(row.passRate)} | ${duration(row.avgGateDurationMs)} | ${duration(row.p95GateDurationMs)} | ${row.toolCallInvalid} | ${row.tokens} | ${row.costUsd} |`,
    );
  }
  return header.join("\n");
}

/** Вставляет таблицу между маркерами, сохраняя остальной Markdown. */
export function replaceAbTable(markdown: string, table: string): string {
  const block = `${AB_TABLE_START}\n${table}\n${AB_TABLE_END}`;
  const start = markdown.indexOf(AB_TABLE_START);
  const end = markdown.indexOf(AB_TABLE_END);
  if (start >= 0 && end > start) {
    return `${markdown.slice(0, start)}${block}${markdown.slice(end + AB_TABLE_END.length)}`;
  }
  const prefix = markdown.trimEnd();
  return prefix === "" ? `${block}\n` : `${prefix}\n\n${block}\n`;
}

/** Возвращает блок таблицы вместе с маркерами или null. */
export function extractAbTable(markdown: string): string | null {
  const start = markdown.indexOf(AB_TABLE_START);
  const end = markdown.indexOf(AB_TABLE_END);
  if (start < 0 || end < start) return null;
  return markdown.slice(start, end + AB_TABLE_END.length);
}

/**
 * Импортирует строки `gate_outcomes`. Длительность gate там не хранится
 * (ST-129.7), поэтому `gateDurationMs` всегда null.
 */
export function gateOutcomesToAbRecords(rows: readonly GateOutcomeLike[]): AbRunRecord[] {
  return rows.map((row, index) => {
    const passed = row.verdict === "pass";
    const firstPass = row.firstPass === 1 || row.firstPass === true;
    const attempts = isFiniteNumber(row.attemptsToPass) && row.attemptsToPass > 0 ? row.attemptsToPass : 1;
    return {
      schemaVersion: AB_SCHEMA_VERSION,
      recordedAt:
        typeof row.createdAt === "string" && row.createdAt.trim() !== "" ? row.createdAt : new Date(0).toISOString(),
      model: typeof row.modelVersion === "string" && row.modelVersion.trim() !== "" ? row.modelVersion : "unknown",
      taskType: typeof row.taskType === "string" && row.taskType.trim() !== "" ? row.taskType : "unknown",
      run: index + 1,
      promptHash: "-",
      status: passed ? "pass" : "fail",
      gatePassed: passed,
      gateExitCode: passed ? 0 : 1,
      gateDurationMs: null,
      toolCallInvalid: 0,
      tokens: isFiniteNumber(row.tokens) ? row.tokens : null,
      costUsd: isFiniteNumber(row.costUsd) ? row.costUsd : null,
      error: passed ? null : `gate: ${firstPass ? "not-first-pass" : "fail"}; attempts: ${attempts}`,
    };
  });
}

export function formatAbSummaryText(rows: readonly AbSummaryRow[]): string {
  if (rows.length === 0) return "ST-129.6: нет данных A/B.";
  return rows
    .map(
      (row) =>
        `${row.model} / ${row.taskType}: pass ${row.passes}/${row.runs} (${percent(row.passRate)}), avg ${duration(row.avgGateDurationMs)} ms, p95 ${duration(row.p95GateDurationMs)} ms, toolCallInvalid ${row.toolCallInvalid}`,
    )
    .join("\n");
}
