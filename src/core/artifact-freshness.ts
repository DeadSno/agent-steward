/**
 * ST-ART-1: проверка свежести артефакта, привязанная к запуску.
 *
 * Обычный `test -f report.md` принимает вчерашний отчёт: файл остался на диске,
 * а код возврата гейта 0. Модуль проверяет не только существование файла, но и
 * штамп текущего run ID внутри него, период данных, время модификации и —
 * опционально — что содержимое отличается от прошлого успешного запуска.
 *
 * Ledger хешей лежит в PLUGIN_DIR (вне write-scope агента) как JSON-файл:
 * это не меняет схему БД и не требует миграций. Модуль чистый: только fs/crypto,
 * без БД, HTTP и `@opencode-*`.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PLUGIN_DIR, sanitizeName } from "../types.js";

export const ARTIFACT_FRESHNESS_VERSION = 1;
export const ARTIFACT_LEDGER_DIR = path.join(PLUGIN_DIR, "artifact-ledger");
export const ARTIFACT_SPEC_DIR = path.join(PLUGIN_DIR, "artifact-specs");

/** Формат содержимого артефакта. */
export type ArtifactFormat = "json" | "text";

export interface ArtifactExpectation {
  /** Путь файла относительно cwd задачи или абсолютный путь. */
  path: string;
  /** По умолчанию определяется по расширению (.json → json, иначе text). */
  format?: ArtifactFormat;
  /** Поле-штамп; по умолчанию `runId`. Обязательно присутствует в файле. */
  stampField?: string;
  /** Поле периода данных; проверяется только если задано. */
  periodField?: string;
  /**
   * Разрешить побайтово одинаковый файл относительно прошлого успешного запуска
   * (например, отчёт за тот же период). По умолчанию такой файл считается stale.
   */
  allowUnchangedHash?: boolean;
}

export type ArtifactFailureReason =
  "missing" | "not-file" | "stamp-mismatch" | "period-mismatch" | "stale-mtime" | "hash-unchanged" | "io-error";

export interface ArtifactCheckResult {
  path: string;
  ok: boolean;
  reason?: ArtifactFailureReason;
  detail?: string;
}

export interface ArtifactVerifyReport {
  ok: boolean;
  results: ArtifactCheckResult[];
  /** true, если хотя бы один файл обновлён в ledger. */
  ledgerUpdated: boolean;
}

export interface ArtifactVerifyInput {
  specs: readonly ArtifactExpectation[];
  runId: string;
  /** ISO-метка начала прогона из обёртки. */
  startedAt: string;
  cwd: string;
  /** Файл ledger; по умолчанию общий для всех задач (CLI передаёт свой). */
  ledgerFile?: string;
  /** Ожидаемое значение периода; если задано, сверяется с periodField. */
  period?: string;
  /** Допуск для mtime в миллисекундах (по умолчанию 1000). */
  mtimeToleranceMs?: number;
}

interface LedgerEntry {
  hash: string;
  runId: string;
  updatedAt: string;
}

interface Ledger {
  version: number;
  entries: Record<string, LedgerEntry>;
}

export class ArtifactConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactConfigError";
  }
}

/** Путь ledger для задачи — вне рабочей директории. */
export function artifactLedgerPath(taskName: string): string {
  const segment = sanitizeName(taskName).slice(0, 80) || "task";
  return path.join(ARTIFACT_LEDGER_DIR, `${segment}.json`);
}

/** Путь declarative-спецификации артефактов задачи. */
export function artifactSpecPath(taskName: string): string {
  const segment = sanitizeName(taskName).slice(0, 80) || "task";
  return path.join(ARTIFACT_SPEC_DIR, `${segment}.json`);
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Валидирует declarative-спецификацию из TaskDefinition/CLI. */
export function normalizeArtifactExpectations(input: unknown): ArtifactExpectation[] {
  const list = Array.isArray(input)
    ? input
    : input && typeof input === "object" && "artifacts" in input
      ? input.artifacts
      : undefined;
  if (!Array.isArray(list)) {
    throw new ArtifactConfigError("artifacts: ожидается массив спецификаций");
  }
  return list.map((raw, index) => {
    if (!raw || typeof raw !== "object") {
      throw new ArtifactConfigError(`artifacts[${index}]: ожидается объект`);
    }
    const item = raw as Record<string, unknown>;
    if (!nonEmptyString(item.path)) {
      throw new ArtifactConfigError(`artifacts[${index}]: отсутствует path`);
    }
    if (item.format !== undefined && item.format !== "json" && item.format !== "text") {
      throw new ArtifactConfigError(`artifacts[${index}]: format должен быть json или text`);
    }
    for (const key of ["stampField", "periodField"] as const) {
      if (item[key] !== undefined && !nonEmptyString(item[key])) {
        throw new ArtifactConfigError(`artifacts[${index}]: ${key} должен быть непустой строкой`);
      }
    }
    if (item.allowUnchangedHash !== undefined && typeof item.allowUnchangedHash !== "boolean") {
      throw new ArtifactConfigError(`artifacts[${index}]: allowUnchangedHash должен быть boolean`);
    }
    const pathValue = item.path.trim();
    const format = item.format === "json" || item.format === "text" ? item.format : undefined;
    const stampField = nonEmptyString(item.stampField) ? item.stampField.trim() : undefined;
    const periodField = nonEmptyString(item.periodField) ? item.periodField.trim() : undefined;
    const allowUnchangedHash = typeof item.allowUnchangedHash === "boolean" ? item.allowUnchangedHash : undefined;
    return {
      path: pathValue,
      ...(format ? { format } : {}),
      ...(stampField ? { stampField } : {}),
      ...(periodField ? { periodField } : {}),
      ...(allowUnchangedHash !== undefined ? { allowUnchangedHash } : {}),
    };
  });
}

function readJsonFile<T>(file: string, fallback: T): T {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed as T;
  } catch {
    return fallback;
  }
}

function readLedger(file: string): Ledger {
  const parsed = readJsonFile<Partial<Ledger>>(file, { version: ARTIFACT_FRESHNESS_VERSION, entries: {} });
  const entries =
    parsed.entries && typeof parsed.entries === "object" && !Array.isArray(parsed.entries) ? parsed.entries : {};
  return { version: ARTIFACT_FRESHNESS_VERSION, entries };
}

function writeLedger(file: string, ledger: Ledger): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
  // copyFileSync перезаписывает существующий файл и на Windows (в отличие от rename).
  fs.copyFileSync(temp, file);
  fs.rmSync(temp, { force: true });
}

function getByPath(value: unknown, field: string): unknown {
  let current: unknown = value;
  for (const part of field.split(".")) {
    if (!current || typeof current !== "object" || !(part in current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Достаёт штамп из JSON (по path) или текста (field: value / field=value). */
export function extractArtifactStamp(text: string, format: ArtifactFormat, field: string): string | undefined {
  if (format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return undefined;
    }
    const value = getByPath(parsed, field);
    if (typeof value === "string" || typeof value === "number") {
      const result = String(value).trim();
      return result || undefined;
    }
    return undefined;
  }
  const pattern = new RegExp(`(?:^|[\\s"'])${escapeRegExp(field)}\\s*[:=]\\s*"?(?:"([^"]+)"|([^\\s,;}\\]]+))`, "m");
  const match = pattern.exec(text);
  if (!match) return undefined;
  return (match[1] ?? match[2] ?? "").trim() || undefined;
}

function effectiveFormat(spec: ArtifactExpectation): ArtifactFormat {
  if (spec.format) return spec.format;
  return path.extname(spec.path).toLowerCase() === ".json" ? "json" : "text";
}

/** Проверяет все объявленные артефакты. Ошибки ввода → ArtifactConfigError. */
export function verifyArtifacts(input: ArtifactVerifyInput): ArtifactVerifyReport {
  const runId = String(input.runId ?? "").trim();
  const startedAt = String(input.startedAt ?? "").trim();
  if (!runId) throw new ArtifactConfigError("artifact-freshness: пустой runId");
  const startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) {
    throw new ArtifactConfigError(`artifact-freshness: некорректная метка startedAt: ${startedAt}`);
  }
  if (!input.specs.length) {
    return { ok: true, results: [], ledgerUpdated: false };
  }

  const cwd = path.resolve(input.cwd || process.cwd());
  const ledgerFile = input.ledgerFile || path.join(ARTIFACT_LEDGER_DIR, "default.json");
  const ledger = readLedger(ledgerFile);
  const tolerance = Number.isFinite(input.mtimeToleranceMs) ? Math.max(0, input.mtimeToleranceMs!) : 1000;
  const results: ArtifactCheckResult[] = [];
  let ledgerUpdated = false;

  for (const spec of input.specs) {
    const target = path.isAbsolute(spec.path) ? path.normalize(spec.path) : path.resolve(cwd, spec.path);
    const key = path.resolve(target);
    let stat: fs.Stats;
    let text: string;
    try {
      stat = fs.statSync(target);
      if (!stat.isFile()) {
        results.push({ path: spec.path, ok: false, reason: "not-file", detail: "путь не является файлом" });
        continue;
      }
      text = fs.readFileSync(target, "utf8");
    } catch {
      results.push({ path: spec.path, ok: false, reason: "missing", detail: "файл отсутствует или не читается" });
      continue;
    }

    if (stat.mtimeMs < startedMs - tolerance) {
      results.push({
        path: spec.path,
        ok: false,
        reason: "stale-mtime",
        detail: `mtime ${new Date(stat.mtimeMs).toISOString()} раньше начала прогона ${startedAt}`,
      });
      continue;
    }

    const format = effectiveFormat(spec);
    const stampField = spec.stampField || "runId";
    const stamp = extractArtifactStamp(text, format, stampField);
    if (stamp !== runId) {
      results.push({
        path: spec.path,
        ok: false,
        reason: "stamp-mismatch",
        detail: `${stampField} = ${stamp ? `"${stamp}"` : "<отсутствует>"}, ожидалось "${runId}"`,
      });
      continue;
    }

    if (spec.periodField) {
      const period = extractArtifactStamp(text, format, spec.periodField);
      if (!period) {
        results.push({
          path: spec.path,
          ok: false,
          reason: "period-mismatch",
          detail: `${spec.periodField} отсутствует в артефакте`,
        });
        continue;
      }
      if (input.period !== undefined && String(input.period) !== period) {
        results.push({
          path: spec.path,
          ok: false,
          reason: "period-mismatch",
          detail: `${spec.periodField} = "${period}", ожидалось "${input.period}"`,
        });
        continue;
      }
    }

    const hash = sha256(text);
    const previous = ledger.entries[key];
    if (previous?.hash === hash && spec.allowUnchangedHash !== true) {
      results.push({
        path: spec.path,
        ok: false,
        reason: "hash-unchanged",
        detail: `содержимое не изменилось с прогона ${previous.runId}`,
      });
      continue;
    }

    if (previous?.hash !== hash) {
      ledger.entries[key] = { hash, runId, updatedAt: new Date().toISOString() };
      ledgerUpdated = true;
    }
    results.push({ path: spec.path, ok: true });
  }

  if (ledgerUpdated) {
    try {
      writeLedger(ledgerFile, ledger);
    } catch (err) {
      return {
        ok: false,
        results: [{ path: ledgerFile, ok: false, reason: "io-error", detail: `ledger: ${String(err)}` }, ...results],
        ledgerUpdated: false,
      };
    }
  }

  return { ok: results.every((item) => item.ok), results, ledgerUpdated };
}

/** Читает спецификацию из JSON-файла, записанного при создании задачи. */
export function readArtifactSpecFile(file: string): ArtifactExpectation[] {
  const raw = fs.readFileSync(file, "utf8");
  return normalizeArtifactExpectations(JSON.parse(raw));
}

/** Текстовый отчёт для лога/CLI. */
export function formatArtifactReport(report: ArtifactVerifyReport): string {
  return [
    `artifact-freshness: ${report.ok ? "pass" : "suspicious-pass"}`,
    ...report.results.map((item) => {
      if (item.ok) return `  OK ${item.path}`;
      return `  FAIL ${item.path}: ${item.reason ?? "unknown"}${item.detail ? ` (${item.detail})` : ""}`;
    }),
  ].join("\n");
}
