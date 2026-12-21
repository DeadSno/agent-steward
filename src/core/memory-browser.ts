/**
 * PROD-16: read-only браузер cross-run памяти.
 *
 * Модуль НЕ пишет хранилище: он только читает записи через инъективную
 * зависимость и показывает источник, дату, вес и результат инъекции.
 * Секреты маскируются даже для whitelisted-значений (ST-46), оценка
 * релевантности всегда accompanies знаменателем и порогом — никогда не
 * выдаётся за факт. Без vector DB и новых инструментов (QW-5).
 */

import {
  compileMemoryContext,
  injectRelevantMemories,
  memoryWeight,
  parseMemoryEntry,
  searchSimilarMemories,
  summarizeRunHistory,
  type CrossRunMemoryEntry,
  type MemoryContext,
  type MemoryOptions,
} from "./cross-run-memory.js";
import { safeText } from "./routing-spend.js";
import { getMemoryStoreFilePath, readMemoryEntries } from "./cross-run-memory-store.js";

export const MEMORY_BROWSER_SCHEMA_VERSION = 1;

export interface MemoryBrowserQuery {
  scope?: string;
  key?: string;
  query?: string;
  topK?: number;
  threshold?: number;
}

export interface MemoryBrowserRow {
  scope: string;
  key: string;
  memoryKind: string;
  value: string;
  sourceRunId: string;
  createdAt: string;
  updatedAt: string;
  hits: number;
  gatePassed: boolean;
  weight: number;
  weightStale: boolean;
  masked: boolean;
}

export interface MemoryBrowserInvalidRow {
  key: string;
  reason: string;
}

export interface MemoryBrowserMatch {
  id: string;
  score: number;
  matchedTerms: string[];
}

export interface MemoryBrowserReport {
  schemaVersion: number;
  generatedAt: string;
  available: boolean;
  error: string | null;
  storePath: string;
  total: number;
  valid: number;
  invalid: number;
  entries: MemoryBrowserRow[];
  invalidEntries: MemoryBrowserInvalidRow[];
  matches: MemoryBrowserMatch[];
  denominator: {
    entriesInStore: number;
    validEntries: number;
    invalidEntries: number;
    afterScopeFilter: number;
    searchCandidates: number;
    searchMatches: number;
    injectedEntries: number;
    skippedEntries: number;
    threshold: number;
    topK: number;
  };
  summary: {
    total: number;
    gatePassed: number;
    byScope: Record<string, number>;
    byKind: Record<string, number>;
  } | null;
  /** Строго структурированный блок для промпта — не факт, а кандидаты с порогом. */
  injection:
    | (MemoryContext & {
        isPreview: true;
        denominator: { matchedRows: number; compiledEntries: number; skippedEntries: number };
      })
    | null;
}

export interface MemoryBrowserDeps {
  readEntries: () => readonly CrossRunMemoryEntry[];
  now?: string;
  memoryOptions?: MemoryOptions;
  storePath?: string;
}

const DEFAULT_THRESHOLD = 0.05;
const DEFAULT_TOP_K = 5;

function mask(value: unknown, fallback = "—"): string {
  return safeText(value, { max: 200 }) ?? fallback;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function clampThreshold(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_THRESHOLD;
  return Math.max(0, Math.min(1, value));
}

/** Пустая честная сводка при ошибке хранилища — без выдуманных данных. */
function unavailable(deps: MemoryBrowserDeps, reason: string, now: string): MemoryBrowserReport {
  return {
    schemaVersion: MEMORY_BROWSER_SCHEMA_VERSION,
    generatedAt: now,
    available: false,
    error: mask(reason),
    storePath: mask(deps.storePath ?? getMemoryStoreFilePath()),
    total: 0,
    valid: 0,
    invalid: 0,
    entries: [],
    invalidEntries: [],
    matches: [],
    denominator: {
      entriesInStore: 0,
      validEntries: 0,
      invalidEntries: 0,
      afterScopeFilter: 0,
      searchCandidates: 0,
      searchMatches: 0,
      injectedEntries: 0,
      skippedEntries: 0,
      threshold: DEFAULT_THRESHOLD,
      topK: DEFAULT_TOP_K,
    },
    summary: null,
    injection: null,
  };
}

/**
 * Read-only отчёт. Fail-closed: повреждённое хранилище превращается в
 * `available:false` с причиной, а не в «пустую память».
 */
export function buildMemoryBrowserReport(deps: MemoryBrowserDeps, query: MemoryBrowserQuery = {}): MemoryBrowserReport {
  const now = deps.now ?? new Date().toISOString();
  const threshold = clampThreshold(query.threshold);
  const topK = clampInt(query.topK, DEFAULT_TOP_K, 1, 50);
  let raw: readonly CrossRunMemoryEntry[];
  try {
    raw = deps.readEntries();
    if (!Array.isArray(raw)) throw new Error("браузер памяти: хранилище вернуло не массив");
  } catch (err) {
    return unavailable(deps, err instanceof Error ? err.message : String(err), now);
  }

  const valid: CrossRunMemoryEntry[] = [];
  const invalidEntries: MemoryBrowserInvalidRow[] = [];
  for (const item of raw) {
    try {
      valid.push(parseMemoryEntry(item));
    } catch (err) {
      invalidEntries.push({
        key: mask((item as { key?: unknown } | null)?.key ?? "*"),
        reason: mask(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  const filtered = valid.filter(
    (entry) => (!query.scope || entry.scope === query.scope) && (!query.key || entry.key === query.key),
  );
  const rows: MemoryBrowserRow[] = filtered.map((entry) => {
    const weight = memoryWeight(entry, now, deps.memoryOptions);
    const original = safeText(entry.value, { max: 200 });
    return {
      scope: mask(entry.scope),
      key: mask(entry.key),
      memoryKind: mask(entry.memoryKind),
      value: original ?? "—",
      sourceRunId: mask(entry.sourceRunId),
      createdAt: mask(entry.createdAt),
      updatedAt: mask(entry.updatedAt),
      hits: entry.hits,
      gatePassed: entry.gatePassed,
      weight: Math.round(weight * 10_000) / 10_000,
      weightStale: weight <= 0.05,
      masked: original !== entry.value,
    };
  });

  const matches = query.query
    ? searchSimilarMemories(query.query, filtered, { topK, minScore: threshold }).map((match) => ({
        id: mask(`${match.entry.scope}/${match.entry.key}`),
        score: match.score,
        matchedTerms: match.matchedTerms.map((term) => mask(term)),
      }))
    : [];

  let injection: MemoryBrowserReport["injection"] = null;
  if (query.query) {
    const context = injectRelevantMemories(query.query, filtered, {
      topK,
      relevanceThreshold: threshold,
      memory: { ...deps.memoryOptions, now },
    });
    injection = {
      ...context,
      isPreview: true,
      denominator: {
        matchedRows: matches.length,
        compiledEntries: context.entries.length,
        skippedEntries: context.skipped.length,
      },
    };
  }

  const summary = summarizeRunHistory(filtered, { ...deps.memoryOptions, now });

  return {
    schemaVersion: MEMORY_BROWSER_SCHEMA_VERSION,
    generatedAt: now,
    available: true,
    error: null,
    storePath: mask(deps.storePath ?? getMemoryStoreFilePath()),
    total: raw.length,
    valid: valid.length,
    invalid: invalidEntries.length,
    entries: rows,
    invalidEntries,
    matches,
    denominator: {
      entriesInStore: raw.length,
      validEntries: valid.length,
      invalidEntries: invalidEntries.length,
      afterScopeFilter: filtered.length,
      searchCandidates: query.query ? filtered.length : 0,
      searchMatches: matches.length,
      injectedEntries: injection?.entries.length ?? 0,
      skippedEntries: injection?.skipped.length ?? 0,
      threshold,
      topK,
    },
    summary: {
      total: summary.total,
      gatePassed: summary.gatePassed,
      byScope: summary.byScope,
      byKind: summary.byKind,
    },
    injection,
  };
}

/** Реальные зависимости: только чтение, никаких write/clear. */
export function createMemoryBrowserEnvironment(): MemoryBrowserDeps {
  return { readEntries: () => readMemoryEntries() };
}

/** Компиляция доступных записей вSTRUCTURED-блок без поиска (для `inspect`). */
export function compileVisibleMemoryContext(
  deps: MemoryBrowserDeps,
  query: Pick<MemoryBrowserQuery, "scope" | "key"> = {},
): MemoryContext {
  const raw = deps.readEntries();
  const valid: CrossRunMemoryEntry[] = [];
  for (const item of raw) {
    try {
      const entry = parseMemoryEntry(item);
      if ((!query.scope || entry.scope === query.scope) && (!query.key || entry.key === query.key)) {
        valid.push(entry);
      }
    } catch {
      // Невалидные записи пропускаются тем же путём, что и в compileMemoryContext.
    }
  }
  return compileMemoryContext(valid, { ...deps.memoryOptions, now: deps.now });
}
