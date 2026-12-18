/**
 * ST-121.3: экспорт gate-passed прогонов в JSONL для локального дообучения.
 *
 * Модуль чистый: получает строки ledger `gate_outcomes`, определения задач и
 * функцию чтения evidence-файла. CR-33: новые строки ledger несут снапшоты
 * промпта/evidence; промпт принимается из снапшота только при совпадении
 * SHA-256 с `promptHash` из hash-цепочки, иначе — из текущего определения
 * задачи при том же совпадении (старые строки без снапшотов). Дифф берётся из
 * снапшота evidence или самого evidence-артефакта. Честный `null` и статус
 * важнее подставленного текста.
 */
import { createHash } from "node:crypto";
import { maskAcceptanceSecrets } from "./self-analysis.js";
import { redactSecretsInText } from "./secrets.js";
import { normalizeHybridFeatureSnapshot, type HybridFeatureSnapshot } from "./hybrid-features.js";

export const DATASET_EXPORT_FORMAT = "agent-steward.dataset-sample";
export const DATASET_EXPORT_VERSION = "1.0";
export const DATASET_EXPORT_DEFAULT_DAYS = 30;
export const DATASET_EXPORT_MAX_DIFF_CHARS = 200_000;

/** Строка ledger-а, нужная экспортёру. */
export interface DatasetGateRow {
  outcomeKey: string;
  taskType: string | null;
  stepName: string | null;
  gateType: string | null;
  verdict: string;
  attemptsToPass: number;
  firstPass: number;
  evidencePath: string | null;
  gateHash: string | null;
  policyHash: string | null;
  promptHash: string | null;
  /** CR-33: снапшот промпта из ledger; принимается только при совпадении хэша. */
  promptSnapshot?: string | null;
  /** CR-33: снапшот evidence-текста из ledger (источник diff без файла). */
  evidenceSnapshot?: string | null;
  /** HYB-4.1: JSON feature-snapshot происхождения исхода из ledger. */
  featuresSnapshot?: string | null;
  modelVersion: string | null;
  executor: string | null;
  runId: string | null;
  createdAt: string;
}

/** Определение задачи для восстановления промпта по хэшу. */
export interface DatasetTaskPrompt {
  name: string;
  prompt: string;
}

export interface DatasetExportOptions {
  days?: number;
  now?: Date;
  /** Оставить только последние N сэмплов. */
  limit?: number;
  /** Фильтр по имени шага/задачи (без учёта регистра). */
  taskName?: string;
  /** Фильтр по модели (точное совпадение без учёта регистра). */
  model?: string;
  /** Не экспортировать строки без промпта или диффа. */
  strict?: boolean;
  /** Читает evidence-файл; ошибка должна возвращать null. */
  readEvidence?: (path: string) => string | null;
}

export interface DatasetExportInput {
  gateOutcomes: readonly DatasetGateRow[];
  tasks: readonly DatasetTaskPrompt[];
  options?: DatasetExportOptions;
}

export type DatasetPromptStatus = "verified" | "unverified" | "missing";
export type DatasetDiffStatus = "included" | "missing";
export type DatasetFeaturesStatus = "verified" | "missing" | "invalid";

/** Один обучающий сэмпл. */
export interface DatasetSample {
  kind: "dataset-sample";
  format: typeof DATASET_EXPORT_FORMAT;
  version: string;
  sampleId: string;
  createdAt: string;
  runId: string | null;
  taskName: string | null;
  taskType: string | null;
  model: string | null;
  executor: string | null;
  gate: {
    verdict: "pass";
    gateType: string | null;
    gateHash: string | null;
    policyHash: string | null;
    promptHash: string | null;
    attemptsToPass: number;
    firstPass: boolean;
  };
  prompt: string | null;
  promptStatus: DatasetPromptStatus;
  diff: string | null;
  diffStatus: DatasetDiffStatus;
  evidencePath: string | null;
  /** HYB-4.1: нормализованный feature-snapshot; null при missing/invalid. */
  features: HybridFeatureSnapshot | null;
  featuresStatus: DatasetFeaturesStatus;
  /** SHA-256 каноничного нормализованного snapshot (проверяемость происхождения). */
  featuresHash: string | null;
  truncated: boolean;
}

export interface DatasetExportResult {
  kind: "dataset-export";
  format: typeof DATASET_EXPORT_FORMAT;
  version: string;
  generatedAt: string;
  days: number;
  rowsConsidered: number;
  gatePassed: number;
  exported: number;
  skippedMissingPrompt: number;
  skippedMissingDiff: number;
  samples: DatasetSample[];
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function roundDays(value: unknown): number {
  const days = Math.floor(Number(value));
  if (!Number.isFinite(days)) return DATASET_EXPORT_DEFAULT_DAYS;
  return Math.min(3650, Math.max(1, days));
}

function lower(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

const DIFF_START_RE = /^(diff --git |--- )/;
const DIFF_META_RE =
  /^(diff --git |index |--- |\+\+\+ |@@ |new file mode |deleted file mode |similarity index |rename from |rename to |Binary files |\\ No newline)/;
const DIFF_CONTENT_RE = /^[ +\-]/;

/**
 * Извлекает unified diff из evidence-текста.
 *
 * Логи задачи обычно начинаются с `[`, поэтому строки лога не попадают в diff:
 * блок начинается только с `diff --git` или пары `---`/`+++`, а после первого
 * ханка принимаются лишь метаданные diff-а и строки с префиксом ` `/`+`/`-`.
 */
export function extractUnifiedDiff(raw: string | null | undefined): {
  diff: string | null;
  truncated: boolean;
} {
  const text = String(raw ?? "").replace(/\r\n?/g, "\n");
  if (!text.trim()) return { diff: null, truncated: false };
  const lines = text.split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (DIFF_START_RE.test(line) && !(line.startsWith("--- ") && !(lines[i + 1] ?? "").startsWith("+++ "))) {
      start = i;
      break;
    }
  }
  if (start < 0) return { diff: null, truncated: false };

  const kept: string[] = [];
  let hunks = 0;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (i > start) {
      if (line === "") {
        // Пустая строка допустима внутри/между ханками; лог после diff-а
        // обычно начинается с `[`, поэтому пустая строка не завершает блок.
        kept.push("");
        continue;
      }
      if (!DIFF_META_RE.test(line) && !DIFF_CONTENT_RE.test(line)) break;
    }
    if (line.startsWith("@@ ")) hunks++;
    kept.push(line);
  }
  if (hunks === 0) return { diff: null, truncated: false };

  let diff = kept.join("\n").trimEnd();
  let truncated = false;
  if (diff.length > DATASET_EXPORT_MAX_DIFF_CHARS) {
    diff = `${diff.slice(0, DATASET_EXPORT_MAX_DIFF_CHARS)}\n…[урезано]`;
    truncated = true;
  }
  return { diff, truncated };
}

/**
 * CR-33: снапшот из ledger принимается только при точном совпадении хэша
 * (без promptHash — как unverified: снапшот не из цепочки). Несовпавший
 * снапшот игнорируется целиком — вернуть определение-запасной путь выше.
 */
function promptFromSnapshot(row: DatasetGateRow): { prompt: string; status: DatasetPromptStatus } | null {
  const snapshot = row.promptSnapshot;
  if (!snapshot?.trim()) return null;
  if (row.promptHash) {
    return sha256(snapshot) === row.promptHash ? { prompt: redactSecretsInText(snapshot), status: "verified" } : null;
  }
  return { prompt: redactSecretsInText(snapshot), status: "unverified" };
}

/** Совместимость: промпт из определения принимается только при точном совпадении хэша. */
function promptByHash(tasks: readonly DatasetTaskPrompt[]): Map<string, DatasetTaskPrompt> {
  const byHash = new Map<string, DatasetTaskPrompt>();
  for (const task of tasks) {
    const prompt = task.prompt;
    if (!prompt?.trim()) continue;
    const hash = sha256(prompt);
    if (!byHash.has(hash)) byHash.set(hash, task);
  }
  return byHash;
}

function promptByName(tasks: readonly DatasetTaskPrompt[]): Map<string, DatasetTaskPrompt> {
  const byName = new Map<string, DatasetTaskPrompt>();
  for (const task of tasks) {
    const name = lower(task.name);
    if (name && !byName.has(name)) byName.set(name, task);
  }
  return byName;
}

function resolvePrompt(
  row: DatasetGateRow,
  byHash: Map<string, DatasetTaskPrompt>,
  byName: Map<string, DatasetTaskPrompt>,
): { prompt: string | null; status: DatasetPromptStatus; taskName: string | null } {
  // CR-33: снапшот строки проверяем первым — он не зависит от того, живо ли
  // ещё определение задачи с тем же текстом.
  const fromSnapshot = promptFromSnapshot(row);
  if (fromSnapshot) {
    const named = byName.get(lower(row.stepName)) ?? byName.get(lower(row.taskType));
    return { prompt: fromSnapshot.prompt, status: fromSnapshot.status, taskName: named?.name ?? null };
  }
  if (row.promptHash) {
    const match = byHash.get(row.promptHash);
    if (match) {
      return { prompt: redactSecretsInText(match.prompt), status: "verified", taskName: match.name };
    }
    return { prompt: null, status: "missing", taskName: null };
  }
  const named = byName.get(lower(row.stepName)) ?? byName.get(lower(row.taskType));
  if (named?.prompt.trim()) {
    return { prompt: redactSecretsInText(named.prompt), status: "unverified", taskName: named.name };
  }
  return { prompt: null, status: "missing", taskName: null };
}

function readEvidenceSafe(path: string | null, reader: ((path: string) => string | null) | undefined): string | null {
  if (!path || !reader) return null;
  try {
    return reader(path);
  } catch {
    return null;
  }
}

/**
 * HYB-4.1: feature-snapshot из ledger проверяется толерантным нормализатором;
 * битый JSON или чужая schemaVersion → invalid (честный null, не выдумка).
 */
function featuresFromSnapshot(raw: string | null | undefined): {
  features: HybridFeatureSnapshot | null;
  status: DatasetFeaturesStatus;
  hash: string | null;
} {
  if (typeof raw !== "string" || !raw.trim()) {
    return { features: null, status: "missing", hash: null };
  }
  try {
    const parsed = normalizeHybridFeatureSnapshot(JSON.parse(raw));
    if (!parsed) return { features: null, status: "invalid", hash: null };
    return { features: parsed, status: "verified", hash: sha256(JSON.stringify(parsed)) };
  } catch {
    return { features: null, status: "invalid", hash: null };
  }
}

/** Собирает детерминированный набор JSONL-сэмплов из gate-passed строк. */
export function buildDatasetExport(input: DatasetExportInput): DatasetExportResult {
  const options = input.options ?? {};
  const now = options.now ?? new Date();
  const days = roundDays(options.days ?? DATASET_EXPORT_DEFAULT_DAYS);
  const cutoff = new Date(now.getTime() - (days - 1) * 24 * 60 * 60 * 1000).toISOString();
  const taskFilter = lower(options.taskName);
  const modelFilter = lower(options.model);
  const limit =
    Number.isFinite(Number(options.limit)) && Number(options.limit) > 0 ? Math.floor(Number(options.limit)) : 0;
  const byHash = promptByHash(input.tasks);
  const byName = promptByName(input.tasks);
  const seen = new Set<string>();
  const rows = [...input.gateOutcomes]
    .filter((row) => row.verdict === "pass")
    .filter((row) => !row.createdAt || row.createdAt >= cutoff)
    .filter((row) => !taskFilter || lower(row.stepName) === taskFilter || lower(row.taskType) === taskFilter)
    .filter((row) => !modelFilter || lower(row.modelVersion) === modelFilter)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.outcomeKey.localeCompare(b.outcomeKey));

  let skippedMissingPrompt = 0;
  let skippedMissingDiff = 0;
  const samples: DatasetSample[] = [];
  for (const row of rows) {
    if (seen.has(row.outcomeKey)) continue;
    seen.add(row.outcomeKey);
    const resolved = resolvePrompt(row, byHash, byName);
    // CR-33: evidence-снапшот строки не зависит от живучести файла лога;
    // если в обрезанном снапшоте diff нет — пробуем сам файл.
    let extracted = extractUnifiedDiff(row.evidenceSnapshot ?? null);
    if (!extracted.diff) {
      const evidence = readEvidenceSafe(row.evidencePath, options.readEvidence);
      extracted = extractUnifiedDiff(evidence);
    }
    const diff = extracted.diff ? redactSecretsInText(extracted.diff) : null;
    if (options.strict && !resolved.prompt) {
      skippedMissingPrompt++;
      continue;
    }
    if (options.strict && !diff) {
      skippedMissingDiff++;
      continue;
    }
    const sampleId = `ds-${sha256(`${row.outcomeKey}|${row.promptHash ?? ""}|${row.gateHash ?? ""}`).slice(0, 12)}`;
    const features = featuresFromSnapshot(row.featuresSnapshot);
    samples.push({
      kind: "dataset-sample",
      format: DATASET_EXPORT_FORMAT,
      version: DATASET_EXPORT_VERSION,
      sampleId,
      createdAt: row.createdAt,
      runId: row.runId,
      taskName: resolved.taskName ?? row.stepName ?? null,
      taskType: row.taskType ?? null,
      model: row.modelVersion ?? null,
      executor: row.executor ?? null,
      gate: {
        verdict: "pass",
        gateType: row.gateType ?? null,
        gateHash: row.gateHash ?? null,
        policyHash: row.policyHash ?? null,
        promptHash: row.promptHash ?? null,
        attemptsToPass: Math.max(1, Math.floor(row.attemptsToPass || 1)),
        firstPass: Number(row.firstPass) === 1,
      },
      prompt: resolved.prompt,
      promptStatus: resolved.status,
      diff,
      diffStatus: diff ? "included" : "missing",
      evidencePath: maskAcceptanceSecrets(row.evidencePath),
      features: features.features,
      featuresStatus: features.status,
      featuresHash: features.hash,
      truncated: extracted.truncated,
    });
  }

  const limited = limit > 0 && samples.length > limit ? samples.slice(samples.length - limit) : samples;
  return {
    kind: "dataset-export",
    format: DATASET_EXPORT_FORMAT,
    version: DATASET_EXPORT_VERSION,
    generatedAt: now.toISOString(),
    days,
    rowsConsidered: input.gateOutcomes.length,
    gatePassed: rows.length,
    exported: limited.length,
    skippedMissingPrompt,
    skippedMissingDiff,
    samples: limited,
  };
}

/** Сериализует сэмплы в JSONL (одна строка — один объект). */
export function toDatasetJsonl(samples: readonly DatasetSample[]): string {
  return samples.map((sample) => JSON.stringify(sample)).join("\n") + (samples.length > 0 ? "\n" : "");
}

/** Текстовая сводка для CLI. */
export function formatDatasetExportSummary(result: DatasetExportResult): string {
  const withPrompt = result.samples.filter((sample) => sample.prompt).length;
  const withDiff = result.samples.filter((sample) => sample.diff).length;
  const withFeatures = result.samples.filter((sample) => sample.featuresStatus === "verified").length;
  const lines = [
    `ST-121.3: экспортировано ${result.exported} сэмпл(ов) из ${result.gatePassed} gate-passed строк за ${result.days} дн.`,
    `промпт: ${withPrompt}/${result.exported}, diff: ${withDiff}/${result.exported}, features: ${withFeatures}/${result.exported}`,
  ];
  if (result.skippedMissingPrompt > 0 || result.skippedMissingDiff > 0) {
    lines.push(`пропущено strict: без промпта ${result.skippedMissingPrompt}, без diff ${result.skippedMissingDiff}`);
  }
  if (result.exported === 0) {
    lines.push("нет gate-passed строк за окно: проверьте --days, --task и ledger gate_outcomes.");
  }
  return lines.join("\n");
}
