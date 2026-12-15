/**
 * HYB-0.3: единый нормализованный usage/cost всех исполнителей.
 *
 * Контракт: `{tokensIn, tokensOut, costUsd|null, costSource, latencyMs}`.
 * Unknown честно остаётся null и никогда не превращается в $0/0 токенов:
 * - reported — исполнитель сам отдал цену (claude-code total_cost_usd);
 * - estimated — только по датированной референсной цене реестра (HYB-3.5)
 *   с priceAsOf и источником; без датированной записи оценка запрещена;
 * - unknown — цены нет: costUsd=null, источник виден в отчётах как доля
 *   unknown и исключается из экономии HYB-3.2.
 * Парсеры живут в invokers/usage-parser.ts; здесь — семантика поверх них.
 */
import {
  parseCodexJsonlUsage,
  parseGeminiJsonUsage,
  parseOpencodeJsonlUsage,
  parseUsageFromText,
  type ParsedUsage,
} from "../invokers/usage-parser.js";
import type { HybridCostSource } from "./hybrid-bench.js";

export type CostSource = HybridCostSource;

export interface NormalizedUsage {
  tokensIn: number | null;
  tokensOut: number | null;
  tokensTotal: number | null;
  /** Доля cache.read в tokensIn (HYB-0.2 modeled prices); null — не различается/неизвестно. */
  cacheReadTokens: number | null;
  latencyMs: number | null;
  costUsd: number | null;
  costSource: CostSource;
  /** Дата референсной цены (YYYY-MM-DD); заполнено только для estimated. */
  priceAsOf: string | null;
  methodology: string | null;
}

export interface ReferencePriceEntry {
  modelId: string;
  inputPer1kUsd?: number | null;
  outputPer1kUsd?: number | null;
  blendedPer1kUsd?: number | null;
  /** HYB-0.2 modeled-прогоны: отдельный тариф cache.read за 1k (есть — estimation делит tokensIn). */
  cacheReadPer1kUsd?: number | null;
  /** Обязательная дата среза цены, ISO date YYYY-MM-DD. */
  priceAsOf: string;
  /** Откуда цена (официальный прайс и т.п.); вторичные каталоги помечаются явно. */
  source: string;
}

export interface ReferencePriceBook {
  entries: ReferencePriceEntry[];
}

/** Пустой реестр до HYB-3.5: estimated запрещён, пока нет датированных цен. */
export const DEFAULT_REFERENCE_PRICE_BOOK: ReferencePriceBook = { entries: [] };

const PRICE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidPrice(value: number | null | undefined): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Ошибки датированного реестра цен; пустой массив — реестр пригоден. */
export function validateReferencePriceBook(book: ReferencePriceBook): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const entry of book.entries) {
    const label = entry.modelId || "(без modelId)";
    if (!entry.modelId) errors.push("запись без modelId");
    if (seen.has(entry.modelId)) errors.push(`${label}: дубликат modelId`);
    seen.add(entry.modelId);
    if (!PRICE_DATE_RE.test(entry.priceAsOf ?? "")) {
      errors.push(`${label}: priceAsOf обязан быть YYYY-MM-DD`);
    }
    if (!entry.source?.trim()) errors.push(`${label}: не указан source цены`);
    const hasPair = isValidPrice(entry.inputPer1kUsd) && isValidPrice(entry.outputPer1kUsd);
    const hasBlended = isValidPrice(entry.blendedPer1kUsd);
    if (!hasPair && !hasBlended) {
      errors.push(`${label}: нужна пара input/output цен или blendedPer1kUsd`);
    }
    for (const value of [entry.inputPer1kUsd, entry.outputPer1kUsd, entry.blendedPer1kUsd, entry.cacheReadPer1kUsd]) {
      if (value !== null && value !== undefined && !isValidPrice(value)) {
        errors.push(`${label}: цена обязана быть конечной и >= 0`);
      }
    }
  }
  return errors;
}

export interface EstimatedCost {
  costUsd: number;
  priceAsOf: string;
  source: string;
}

/**
 * Оценка по датированной записи реестра. Возвращает null, если записи нет,
 * она невалидна (нет даты/источника) или токены неизвестны с нужной стороны.
 */
export function estimateCostFromBook(
  tokensIn: number | null,
  tokensOut: number | null,
  modelId: string | undefined,
  book: ReferencePriceBook | undefined,
  cacheReadTokens?: number | null,
): EstimatedCost | null {
  if (!modelId || !book) return null;
  const entry = book.entries.find((candidate) => candidate.modelId === modelId);
  if (!entry) return null;
  if (validateReferencePriceBook({ entries: [entry] }).length > 0) return null;
  if (isValidPrice(entry.inputPer1kUsd) && isValidPrice(entry.outputPer1kUsd)) {
    if (tokensIn === null && tokensOut === null) return null;
    // HYB-0.2 modeled-прогоны: cache.read тарифицируется по своей цене,
    // остальные входные (fresh + cache.write) — по input-цене. Без кэш-цены
    // или без разбивки — прежняя формула целиком по input-цене.
    let cost: number;
    if (isValidPrice(entry.cacheReadPer1kUsd) && cacheReadTokens != null && tokensIn !== null) {
      const freshIn = Math.max(0, tokensIn - cacheReadTokens);
      cost =
        (freshIn / 1000) * entry.inputPer1kUsd! +
        (cacheReadTokens / 1000) * entry.cacheReadPer1kUsd! +
        ((tokensOut ?? 0) / 1000) * entry.outputPer1kUsd!;
    } else {
      cost = ((tokensIn ?? 0) / 1000) * entry.inputPer1kUsd! + ((tokensOut ?? 0) / 1000) * entry.outputPer1kUsd!;
    }
    return { costUsd: Math.round(cost * 1e6) / 1e6, priceAsOf: entry.priceAsOf, source: entry.source };
  }
  if (isValidPrice(entry.blendedPer1kUsd)) {
    if (tokensIn === null && tokensOut === null) return null;
    const total = (tokensIn ?? 0) + (tokensOut ?? 0);
    const cost = (total / 1000) * entry.blendedPer1kUsd!;
    return { costUsd: Math.round(cost * 1e6) / 1e6, priceAsOf: entry.priceAsOf, source: entry.source };
  }
  return null;
}

/**
 * HYB-0.2 modeled-прогоны: reported-$0 свободной модели (free-tier отдаёт
 * cost 0) заменяется датированной оценкой из книги цен — ТОЛЬКО когда книга
 * передана явно: это сценарная модель платного тарифа, не измеренное
 * списание. Reported ненулевая цена и unknown никогда не трогаются.
 */
export function applyModeledPriceOverride(
  normalized: NormalizedUsage,
  modelId: string | undefined,
  book: ReferencePriceBook | undefined,
): NormalizedUsage {
  if (!book || normalized.costUsd !== 0 || normalized.costSource !== "reported") return normalized;
  const estimated = estimateCostFromBook(
    normalized.tokensIn,
    normalized.tokensOut,
    modelId,
    book,
    normalized.cacheReadTokens,
  );
  if (!estimated) return normalized;
  return {
    ...normalized,
    costUsd: estimated.costUsd,
    costSource: "estimated",
    priceAsOf: estimated.priceAsOf,
    methodology: `modeled-price-book:${estimated.source}`,
  };
}

export interface NormalizeUsageOptions {
  latencyMs?: number | null;
  modelId?: string;
  priceBook?: ReferencePriceBook;
  /** Текстовый regex-путь: нулевая сторона токенов мог�� быть домыслена парсером. */
  textFallback?: boolean;
}

function unknownUsage(latencyMs: number | null): NormalizedUsage {
  return {
    tokensIn: null,
    tokensOut: null,
    tokensTotal: null,
    cacheReadTokens: null,
    latencyMs: latencyMs ?? null,
    costUsd: null,
    costSource: "unknown",
    priceAsOf: null,
    methodology: null,
  };
}

/**
 * Нормализует ParsedUsage одного парсера. Фикстуры HYB-0.3:
 * - usage нет (parsed=null) → всё null/unknown, никогда 0/$0;
 * - usage нулевой (все токены 0 и цены нет) → unknown, а не «бесплатно»;
 * - cost null при известных токенах → estimated только по датированной
 *   книге цен, иначе unknown с сохранёнными токенами;
 * - cost-only отчёт (токены 0, цена есть) → токены null, цена reported.
 */
export function normalizeParsedUsage(parsed: ParsedUsage | null, options: NormalizeUsageOptions = {}): NormalizedUsage {
  const latencyMs = options.latencyMs ?? null;
  if (!parsed) return unknownUsage(latencyMs);
  const rawIn = parsed.inputTokens;
  const rawOut = parsed.outputTokens;
  const rawTotal = parsed.totalTokens;
  const rawCost = parsed.costUsd;
  if (rawTotal === 0 && rawCost === null) return unknownUsage(latencyMs);

  let tokensIn: number | null = null;
  let tokensOut: number | null = null;
  let tokensTotal: number | null = null;
  let cacheReadTokens: number | null = null;
  if (rawIn > 0 || rawOut > 0) {
    tokensIn = options.textFallback && rawIn === 0 ? null : rawIn;
    tokensOut = options.textFallback && rawOut === 0 ? null : rawOut;
    tokensTotal = rawTotal > 0 ? rawTotal : (tokensIn ?? 0) + (tokensOut ?? 0);
    cacheReadTokens =
      typeof parsed.cacheReadTokens === "number" && Number.isFinite(parsed.cacheReadTokens)
        ? parsed.cacheReadTokens
        : null;
  }

  const result = unknownUsage(latencyMs);
  result.tokensIn = tokensIn;
  result.tokensOut = tokensOut;
  result.tokensTotal = tokensTotal;
  result.cacheReadTokens = cacheReadTokens;

  if (typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0) {
    result.costUsd = rawCost;
    result.costSource = "reported";
    result.methodology = options.textFallback ? "harness-text" : "harness-structured";
    return result;
  }

  const estimated = estimateCostFromBook(
    tokensIn,
    tokensOut,
    options.modelId,
    options.priceBook,
    parsed.cacheReadTokens ?? null,
  );
  if (estimated) {
    result.costUsd = estimated.costUsd;
    result.costSource = "estimated";
    result.priceAsOf = estimated.priceAsOf;
    result.methodology = `price-book:${estimated.source}`;
  }
  return result;
}

/**
 * Нормализует вывод одного запуска инвокера: сначала структурированный
 * парсер харнесса, затем общий текстовый путь (как parseUsageFromText).
 */
export function normalizeInvocationUsage(
  output: { stdout: string; stderr?: string },
  harness: string,
  options: NormalizeUsageOptions = {},
): NormalizedUsage {
  const stdout = output.stdout ?? "";
  let parsed: ParsedUsage | null = null;
  if (harness === "codex") parsed = parseCodexJsonlUsage(stdout);
  else if (harness === "gemini") parsed = parseGeminiJsonUsage(stdout);
  // QA-HYB-13: opencode V2 в текстовом режиме usage не печатает;
  // структурированный путь — `--format json` (step_finish). Без него
  // остаётся V1 text-regex fallback ниже.
  else if (harness === "opencode") parsed = parseOpencodeJsonlUsage(stdout);
  if (parsed) {
    return normalizeParsedUsage(parsed, { ...options, textFallback: false });
  }
  const combined = output.stderr ? `${stdout}\n${output.stderr}` : stdout;
  parsed = parseUsageFromText(combined);
  return normalizeParsedUsage(parsed, { ...options, textFallback: true });
}

/** Доля unknown-источников цены — видна в отчётах рядом с экономией (HYB-3.2). */
export function costUnknownShare(usages: readonly NormalizedUsage[]): {
  total: number;
  unknown: number;
  share: number | null;
} {
  const unknown = usages.filter((usage) => usage.costSource === "unknown").length;
  return {
    total: usages.length,
    unknown,
    share: usages.length === 0 ? null : Math.round((unknown / usages.length) * 1000) / 1000,
  };
}

export type HarnessUsageTokens =
  "structured" | "structured-jsonl" | "structured-json-stats" | "text-regex" | "none" | "pending";
export type HarnessUsageCost = "reported" | "none" | "pending";

export interface HarnessUsageRow {
  harness: string;
  tokens: HarnessUsageTokens;
  cost: HarnessUsageCost;
  notes: string;
}

/**
 * Таблица отдачи usage/cost по харнессам (acceptance HYB-0.3). Матрица
 * возможностей целиком — HYB-3.7; здесь только usage/cost-строки.
 */
export const HARNESS_USAGE_MATRIX: readonly HarnessUsageRow[] = [
  {
    harness: "claude-code",
    tokens: "structured",
    cost: "reported",
    notes: "JSON: usage.input/output_tokens + total_cost_usd — единственный reported-cost путь.",
  },
  {
    harness: "codex",
    tokens: "structured-jsonl",
    cost: "none",
    notes: "JSONL turn.completed: токены есть, цены в схеме нет → unknown или estimated по датированной книге.",
  },
  {
    harness: "gemini",
    tokens: "structured-json-stats",
    cost: "none",
    notes: "stats.models.*.tokens.{prompt,candidates}; цены в схеме нет → unknown/estimated.",
  },
  {
    harness: "opencode",
    tokens: "structured-jsonl",
    cost: "reported",
    notes:
      "QA-HYB-13: `--format json` отдаёт step_finish с tokens{input,output,reasoning,cache} и cost шага (reported). Текстовый V2-режим usage не печатает вовсе — без jsonOutput честный unknown; V1 text-regex «N tokens / $X» сохранён fallback'ом.",
  },
  {
    harness: "cursor-cli",
    tokens: "none",
    cost: "none",
    notes: "Парсера usage нет: неизвестный источник честно unknown.",
  },
  {
    harness: "dsh-headless",
    tokens: "none",
    cost: "none",
    notes: "Парсера usage нет: неизвестный источник честно unknown.",
  },
  {
    harness: "acp",
    tokens: "none",
    cost: "none",
    notes: "Usage из stdio-протокола сегодня не парсится: unknown.",
  },
  {
    harness: "generic-http",
    tokens: "pending",
    cost: "pending",
    notes: "Инвоукера ещё нет (HYB-3.5): строка зарезервирована, источник unknown.",
  },
];
