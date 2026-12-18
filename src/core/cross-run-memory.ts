/**
 * Деталь 3.26 / ST-46: схема cross-run памяти, TTL и затухание.
 *
 * Память — минимальный структурированный снимок вывода предыдущих прогонов,
 * который переживает границы запуска. В отличие от `run-artifact.ts` (сырые
 * выход/ошибки прогона), здесь хранятся только whitelisted поля: scope, key,
 * kind, value, sourceRunId и метки времени. Сырой промпт пользователя и
 * произвольный текст в память НЕ попадают: значение проходит проверку на
 * длину, управляющие символы, маркеры инструкций и похожие на секрет
 * присваивания (ST-46.3).
 *
 * Модуль чистый: без БД, HTTP, ОС и `@opencode-*`. Время и идентификаторы
 * задаёт вызывающая сторона, поэтому все функции детерминированы и тестируемы
 * на фиксированной выборке.
 */

/** Машинный идентификатор формата записи памяти. */
export const CROSS_RUN_MEMORY_FORMAT = "agent-steward.cross-run-memory";
/** Версия формата — меняется при изменении полей или семантики. */
export const CROSS_RUN_MEMORY_VERSION = "1.0";
/** Методика, которая показывается рядом с метрикой использования памяти. */
export const CROSS_RUN_MEMORY_METHODOLOGY_URL =
  "https://github.com/DeadSno/agent-steward/blob/main/docs/CROSS-RUN-MEMORY.md#methodology";

/** TTL записи по умолчанию: 14 суток. */
export const DEFAULT_MEMORY_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** Максимально допустимый TTL: 90 суток. */
export const MAX_MEMORY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** Период полураспада веса по умолчанию: 7 суток. */
export const DEFAULT_MEMORY_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;
/** Нижняя граница веса неистёкшей записи. */
export const DEFAULT_MEMORY_WEIGHT_FLOOR = 0.05;
/** Максимальное число записей после урезания. */
export const DEFAULT_MAX_MEMORY_ENTRIES = 200;
/** Пределы длины строковых полей. */
export const MAX_MEMORY_SCOPE_CHARS = 64;
export const MAX_MEMORY_KEY_CHARS = 64;
export const MAX_MEMORY_VALUE_CHARS = 120;
export const MAX_MEMORY_RUN_ID_CHARS = 64;

/** Только структурированные типы значения — произвольный текст не допускается. */
export const MEMORY_KINDS = ["fact", "preference", "constraint", "gate", "metric", "tool", "path"] as const;

export type MemoryKind = (typeof MEMORY_KINDS)[number];

export interface CrossRunMemoryEntry {
  kind: "memory";
  version: string;
  format: string;
  methodologyUrl: string;
  /** Проект/подсистема, к которой относится наблюдение. */
  scope: string;
  /** Стабильный идентификатор наблюдения внутри scope. */
  key: string;
  /** Тип структурированного значения. */
  memoryKind: MemoryKind;
  /** Короткое безопасное значение — не промпт и не секрет. */
  value: string;
  /** Идентификатор прогона-источника (не текст). */
  sourceRunId: string;
  /** ISO-метки времени, задаёт вызывающая сторона. */
  createdAt: string;
  updatedAt: string;
  /** Число подтверждений; влияет на уверенность. */
  hits: number;
  /** Подтверждено ли наблюдение объективным гейтом. */
  gatePassed: boolean;
}

export interface MemoryInput {
  scope: string;
  key: string;
  memoryKind: string;
  value: string;
  sourceRunId: string;
  createdAt: string;
  gatePassed?: boolean;
}

export interface MemoryOptions {
  now?: string;
  ttlMs?: number;
  halfLifeMs?: number;
  weightFloor?: number;
  maxEntries?: number;
}

export interface MemoryWeightRow {
  key: string;
  scope: string;
  weight: number;
  expired: boolean;
}

export interface MemoryDecayReport {
  kind: "memory-decay";
  version: string;
  weights: MemoryWeightRow[];
  /** Ключи, вышедшие за TTL. */
  expiredKeys: string[];
  /** Ключи, вес которых упал ниже порога (но TTL ещё не истёк). */
  lowWeightKeys: string[];
  keptCount: number;
  truncatedCount: number;
}

export interface MemoryContextEntry {
  scope: string;
  key: string;
  memoryKind: MemoryKind;
  value: string;
  weight: number;
  updatedAt: string;
}

export type MemorySkipReason = "invalid-value" | "expired" | "below-floor" | "duplicate";

export interface MemoryContext {
  kind: "memory-context";
  version: string;
  format: string;
  /** Строго JSON-блок: только whitelisted поля, без свободного текста. */
  prompt: string;
  entries: MemoryContextEntry[];
  skipped: { key: string; reason: MemorySkipReason }[];
  estimatedTokens: number;
}

export interface MemorySafetyReport {
  kind: "memory-safety";
  safe: boolean;
  rejected: { key: string; reason: string }[];
}

/** Ошибка контракта: неверные обязательные поля или опасное значение. */
export class MemoryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryValidationError";
  }
}

const SCOPE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/;
// Буквы (включая кириллицу), цифры и нейтральные разделители. Скобки, кавычки,
// backtick, переводы строк, звёздочки и угловые скобки сознательно исключены.
const SAFE_VALUE_RE = /^[\p{L}\p{N} _.,:/\\+=@#-]{1,120}$/u;
const CONTROL_RE = /[\u0000-\u001F\u007F]/u;
const SECRET_REF_RE = /\$\{\s*secret\s*:/i;
const SECRET_ASSIGN_RE = /\b(?:token|secret|password|passwd|api[_-]?key|credential|auth)\b\s*[=:]\s*\S+/i;
const SECRET_LITERAL_RE = /\b(?:sk-|ghp_|gho_|github_pat_|AKIA|ASIA)[A-Za-z0-9_-]{8,}/;
const LONG_TOKEN_RE = /\b[A-Za-z0-9+/]{40,}={0,2}\b/;
// Маркеры инструкций и подсказок на двух языках — память должна быть данными.
const INJECTION_RE =
  /(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above)|system\s*prompt|new\s+instructions|you\s+are\s+now|ignore\s+previous|забудь|игнорируй|предыдущ(?:ие|ую)|системн(?:ый|ая)\s+(?:промпт|инструкц)|новая\s+инструкц|<\||```|^\s*###/iu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMemoryKind(value: unknown): value is MemoryKind {
  return typeof value === "string" && (MEMORY_KINDS as readonly string[]).includes(value);
}

function assertIso(value: unknown, field: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new MemoryValidationError(`${field}: ожидается ISO-метка времени`);
  }
  return new Date(value).toISOString();
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * Проверяет значение как безопасное структурированное поле.
 * Возвращает причину отказа или null.
 */
export function unsafeMemoryValueReason(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return "пустое значение";
  if (value.length > MAX_MEMORY_VALUE_CHARS) return "слишком длинное значение";
  if (CONTROL_RE.test(value)) return "управляющие символы";
  if (!SAFE_VALUE_RE.test(value)) return "не разрешённый символ";
  if (SECRET_REF_RE.test(value) || SECRET_ASSIGN_RE.test(value)) return "похоже на секрет";
  if (SECRET_LITERAL_RE.test(value) || LONG_TOKEN_RE.test(value)) return "похоже на токен";
  if (INJECTION_RE.test(value)) return "похоже на инструкцию";
  return null;
}

/** Публичная проверка: true, если значение можно хранить в памяти. */
export function isSafeMemoryValue(value: unknown): boolean {
  return unsafeMemoryValueReason(value) === null;
}

function normalizeField(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") throw new MemoryValidationError(`${field}: ожидается строка`);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max || !SCOPE_KEY_RE.test(trimmed)) {
    throw new MemoryValidationError(`${field}: ожидается идентификатор 1..${max} символов`);
  }
  return trimmed;
}

/** Собирает валидную запись памяти; невалидные поля отклоняются fail-closed. */
export function buildMemoryEntry(input: unknown): CrossRunMemoryEntry {
  if (!isRecord(input)) throw new MemoryValidationError("вход должен быть объектом");
  const scope = normalizeField(input.scope, "scope", MAX_MEMORY_SCOPE_CHARS);
  const key = normalizeField(input.key, "key", MAX_MEMORY_KEY_CHARS);
  if (!isMemoryKind(input.memoryKind)) {
    throw new MemoryValidationError(`memoryKind: допустимы ${MEMORY_KINDS.join(", ")}`);
  }
  const reason = unsafeMemoryValueReason(input.value);
  if (reason) throw new MemoryValidationError(`value: ${reason}`);
  const sourceRunId = normalizeField(input.sourceRunId, "sourceRunId", MAX_MEMORY_RUN_ID_CHARS);
  if (!RUN_ID_RE.test(sourceRunId)) {
    throw new MemoryValidationError("sourceRunId: ожидается идентификатор прогона");
  }
  const createdAt = assertIso(input.createdAt, "createdAt");
  return {
    kind: "memory",
    version: CROSS_RUN_MEMORY_VERSION,
    format: CROSS_RUN_MEMORY_FORMAT,
    methodologyUrl: CROSS_RUN_MEMORY_METHODOLOGY_URL,
    scope,
    key,
    memoryKind: input.memoryKind,
    value: (input.value as string).trim(),
    sourceRunId,
    createdAt,
    updatedAt: createdAt,
    hits: 1,
    gatePassed: input.gatePassed === true,
  };
}

/** Fail-closed разбор внешней записи (JSON/БД/RPC). */
export function parseMemoryEntry(raw: unknown): CrossRunMemoryEntry {
  if (!isRecord(raw)) throw new MemoryValidationError("запись памяти должна быть объектом");
  if (raw.kind !== "memory") throw new MemoryValidationError("kind: ожидается 'memory'");
  if (raw.version !== CROSS_RUN_MEMORY_VERSION) {
    throw new MemoryValidationError(`version: ожидается ${CROSS_RUN_MEMORY_VERSION}`);
  }
  if (raw.format !== CROSS_RUN_MEMORY_FORMAT) {
    throw new MemoryValidationError(`format: ожидается ${CROSS_RUN_MEMORY_FORMAT}`);
  }
  const base = buildMemoryEntry({
    scope: raw.scope,
    key: raw.key,
    memoryKind: raw.memoryKind,
    value: raw.value,
    sourceRunId: raw.sourceRunId,
    createdAt: raw.createdAt,
    gatePassed: raw.gatePassed,
  });
  const updatedAt = assertIso(raw.updatedAt, "updatedAt");
  const hits = clampInt(raw.hits, 1, 1, 1_000_000);
  if (raw.gatePassed !== undefined && typeof raw.gatePassed !== "boolean") {
    throw new MemoryValidationError("gatePassed: ожидается boolean");
  }
  return { ...base, updatedAt, hits, gatePassed: raw.gatePassed === true };
}

/** Канонический JSON записи — детерминированный порядок полей. */
export function serializeMemoryEntry(entry: CrossRunMemoryEntry): string {
  return JSON.stringify(entry);
}

function validOptions(options: MemoryOptions) {
  const ttlMs = clampInt(options.ttlMs, DEFAULT_MEMORY_TTL_MS, 1_000, MAX_MEMORY_TTL_MS);
  const halfLifeMs = clampInt(options.halfLifeMs, DEFAULT_MEMORY_HALF_LIFE_MS, 1_000, MAX_MEMORY_TTL_MS);
  const maxEntries = clampInt(options.maxEntries, DEFAULT_MAX_MEMORY_ENTRIES, 1, 10_000);
  const floorRaw =
    typeof options.weightFloor === "number" && Number.isFinite(options.weightFloor)
      ? options.weightFloor
      : DEFAULT_MEMORY_WEIGHT_FLOOR;
  const weightFloor = Math.max(0, Math.min(1, floorRaw));
  const nowMs = options.now ? Date.parse(options.now) : 0;
  return {
    ttlMs,
    halfLifeMs,
    maxEntries,
    weightFloor,
    nowMs: Number.isFinite(nowMs) ? nowMs : 0,
  };
}

/** Возраст записи в миллисекундах; будущие метки не дают отрицательный возраст. */
export function memoryAgeMs(entry: CrossRunMemoryEntry, now: string): number {
  const nowMs = Date.parse(now);
  const updatedMs = Date.parse(entry.updatedAt);
  if (!Number.isFinite(nowMs) || !Number.isFinite(updatedMs)) return 0;
  return Math.max(0, nowMs - updatedMs);
}

/** true, если запись вышла за TTL (граница включается в срок годности). */
export function isMemoryExpired(
  entry: CrossRunMemoryEntry,
  now: string,
  ttlMs: number = DEFAULT_MEMORY_TTL_MS,
): boolean {
  return memoryAgeMs(entry, now) > ttlMs;
}

/** Вес до применения нижней границы — используется для отчёта о затухании. */
function rawMemoryWeight(entry: CrossRunMemoryEntry, now: string, options: MemoryOptions): number {
  const { halfLifeMs } = validOptions(options);
  const confidence = 0.5 + 0.25 * (Math.min(Math.max(entry.hits, 1), 4) / 4) + (entry.gatePassed ? 0.25 : 0);
  const raw = Math.pow(0.5, memoryAgeMs(entry, now) / halfLifeMs) * confidence;
  return Math.round(Math.min(1, Math.max(0, raw)) * 10_000) / 10_000;
}

/**
 * Вес записи: экспоненциальное затухание по времени × уверенность.
 * Подтверждения и объективный гейт повышают уверенность, но никогда не выше 1.
 */
export function memoryWeight(entry: CrossRunMemoryEntry, now: string, options: MemoryOptions = {}): number {
  const { weightFloor } = validOptions(options);
  return Math.max(weightFloor, rawMemoryWeight(entry, now, options));
}

/**
 * Наблюдение за прогоном: новая запись или подтверждение существующей.
 * Повтор повышает hits и обновляет updatedAt; gatePassed только накапливается.
 */
export function mergeMemoryObservation(
  existing: CrossRunMemoryEntry | undefined,
  incoming: CrossRunMemoryEntry,
  now: string,
): CrossRunMemoryEntry {
  if (!existing) return incoming;
  if (existing.scope !== incoming.scope || existing.key !== incoming.key) return incoming;
  const stamp = assertIso(now, "now");
  return {
    ...existing,
    value: incoming.value,
    memoryKind: incoming.memoryKind,
    sourceRunId: incoming.sourceRunId,
    updatedAt: stamp,
    hits: Math.min(1_000_000, existing.hits + 1),
    gatePassed: existing.gatePassed || incoming.gatePassed,
  };
}

/**
 * TTL + затухание + урезание до лимита. Сортировка детерминированная:
 * сначала вес убывает, затем ключ возрастает.
 */
export function applyMemoryDecay(
  entries: readonly CrossRunMemoryEntry[],
  options: MemoryOptions = {},
): MemoryDecayReport {
  const { ttlMs, maxEntries, weightFloor, nowMs } = validOptions(options);
  const now = new Date(nowMs).toISOString();
  const unique = new Map<string, CrossRunMemoryEntry>();
  for (const entry of entries) {
    const parsed = parseMemoryEntry(entry);
    const id = `${parsed.scope}/${parsed.key}`;
    const current = unique.get(id);
    if (!current || Date.parse(parsed.updatedAt) >= Date.parse(current.updatedAt)) {
      unique.set(id, parsed);
    }
  }
  const weights: MemoryWeightRow[] = [];
  const expiredKeys: string[] = [];
  const lowWeightKeys: string[] = [];
  for (const entry of [...unique.values()].sort(
    (a, b) => a.scope.localeCompare(b.scope) || a.key.localeCompare(b.key),
  )) {
    const expired = isMemoryExpired(entry, now, ttlMs);
    const raw = rawMemoryWeight(entry, now, options);
    const weight = expired ? 0 : Math.max(weightFloor, raw);
    weights.push({ key: entry.key, scope: entry.scope, weight, expired });
    if (expired) expiredKeys.push(entry.key);
    else if (raw < weightFloor) lowWeightKeys.push(entry.key);
  }
  const kept = weights.filter((row) => !row.expired);
  const truncatedCount = Math.max(0, kept.length - maxEntries);
  return {
    kind: "memory-decay",
    version: CROSS_RUN_MEMORY_VERSION,
    weights,
    expiredKeys: [...new Set(expiredKeys)].sort((a, b) => a.localeCompare(b)),
    lowWeightKeys: [...new Set(lowWeightKeys)].sort((a, b) => a.localeCompare(b)),
    keptCount: Math.min(kept.length, maxEntries),
    truncatedCount,
  };
}

/**
 * Идентификаторы записей, которые прошли TTL/вес и попали в лимит.
 * Единственная точка выбора — чтобы урезание в хранилище и компиляция
 * промпта никогда не расходились.
 */
function selectedMemoryIds(entries: readonly CrossRunMemoryEntry[], options: MemoryOptions): string[] {
  const { maxEntries } = validOptions(options);
  const report = applyMemoryDecay(entries, options);
  const best = new Map<string, number>();
  for (const row of report.weights) {
    if (row.expired) continue;
    const id = `${row.scope}/${row.key}`;
    if (!best.has(id) || row.weight > (best.get(id) ?? -1)) best.set(id, row.weight);
  }
  return [...best.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxEntries)
    .map(([id]) => id);
}

/** Оставляет только актуальные записи в пределах лимита. */
export function pruneMemory(
  entries: readonly CrossRunMemoryEntry[],
  options: MemoryOptions = {},
): CrossRunMemoryEntry[] {
  const selected = new Set(selectedMemoryIds(entries, options));
  const byId = new Map<string, CrossRunMemoryEntry>();
  for (const entry of entries) {
    const id = `${entry.scope}/${entry.key}`;
    if (!selected.has(id)) continue;
    const current = byId.get(id);
    if (!current || Date.parse(entry.updatedAt) >= Date.parse(current.updatedAt)) {
      byId.set(id, entry);
    }
  }
  return [...byId.values()].sort((a, b) => a.scope.localeCompare(b.scope) || a.key.localeCompare(b.key));
}

/**
 * Компилирует память в строго структурированный JSON-блок для промпта.
 * Любое значение, не прошедшее проверку, пропускается (fail-open), а не
 * вставляется как текст: это роль ST-46.3.
 */
export function compileMemoryContext(
  entries: readonly CrossRunMemoryEntry[],
  options: MemoryOptions = {},
): MemoryContext {
  const skipped: MemoryContext["skipped"] = [];
  const valid: CrossRunMemoryEntry[] = [];
  for (const entry of entries) {
    try {
      valid.push(parseMemoryEntry(entry));
    } catch {
      skipped.push({ key: String(entry?.key ?? "*"), reason: "invalid-value" });
    }
  }
  const selected = new Set(selectedMemoryIds(valid, options));
  const now = new Date(validOptions(options).nowMs).toISOString();
  const compiled: MemoryContextEntry[] = [];
  const seen = new Set<string>();
  for (const entry of valid) {
    const id = `${entry.scope}/${entry.key}`;
    if (!selected.has(id)) continue;
    if (seen.has(id)) {
      skipped.push({ key: entry.key, reason: "duplicate" });
      continue;
    }
    seen.add(id);
    if (!isSafeMemoryValue(entry.value)) {
      skipped.push({ key: entry.key, reason: "invalid-value" });
      continue;
    }
    const weight = memoryWeight(entry, now, options);
    compiled.push({
      scope: entry.scope,
      key: entry.key,
      memoryKind: entry.memoryKind,
      value: entry.value,
      weight,
      updatedAt: entry.updatedAt,
    });
  }
  compiled.sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key));
  const data = {
    kind: "memory-context",
    version: CROSS_RUN_MEMORY_VERSION,
    entries: compiled,
  };
  const prompt = `Данные памяти (только структурированные поля):\n${JSON.stringify(data)}`;
  return {
    kind: "memory-context",
    version: CROSS_RUN_MEMORY_VERSION,
    format: CROSS_RUN_MEMORY_FORMAT,
    prompt,
    entries: compiled,
    skipped,
    estimatedTokens: Math.ceil(Buffer.byteLength(prompt, "utf8") / 4),
  };
}

/**
 * Проверка ST-46.3: данные памяти не должны нести инструкции, секреты или
 * произвольный текст. Проверяется каждое значение и скомпилированный блок.
 */
export function verifyMemoryInjectionSafety(entries: readonly CrossRunMemoryEntry[]): MemorySafetyReport {
  const rejected: MemorySafetyReport["rejected"] = [];
  for (const entry of entries) {
    const reason = unsafeMemoryValueReason(entry.value);
    if (reason) rejected.push({ key: entry.key, reason });
  }
  const context = compileMemoryContext(entries);
  if (context.entries.length !== entries.length) {
    rejected.push({ key: "*", reason: "скомпилировано не всех записей" });
  }
  for (const row of context.entries) {
    if (INJECTION_RE.test(row.value) || INJECTION_RE.test(context.prompt)) {
      rejected.push({ key: row.key, reason: "инструкция в блоке памяти" });
    }
  }
  return { kind: "memory-safety", safe: rejected.length === 0, rejected };
}

/* ------------------------------------------------------------------------- *
 * QW-6 (AF-1.3): поиск похожих прогонов TF-IDF cosine по существующим
 * записям истории/памяти. sqlite-vec в плагине нет и не добавляется
 * (локальный SQLite, «скучные технологии»): вектор — разреженный TF-IDF
 * в памяти процесса, без новой зависимости и без схемы v23.
 * ------------------------------------------------------------------------- */

export interface SimilarRunLike {
  id?: string;
  text?: string;
  title?: string;
  summary?: string;
  status?: string;
  [key: string]: unknown;
}

export interface SimilarRunMatch<T = SimilarRunLike> {
  entry: T;
  score: number;
  matchedTerms: string[];
}

export interface SearchSimilarOptions {
  topK?: number;
  minScore?: number;
}

function memoryTerms(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter((term) => term.length >= 2);
}

function tfidfVectors(docs: readonly string[]): { vectors: Map<string, number>[]; idf: Map<string, number> } {
  const tokenized = docs.map((doc) => memoryTerms(doc));
  const docFreq = new Map<string, number>();
  for (const terms of tokenized) {
    for (const term of new Set(terms)) docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
  }
  const idf = new Map<string, number>();
  for (const [term, df] of docFreq) idf.set(term, Math.log(1 + tokenized.length / Math.max(1, df)));
  const vectors = tokenized.map((terms) => {
    const vec = new Map<string, number>();
    for (const term of terms) vec.set(term, (vec.get(term) ?? 0) + (idf.get(term) ?? 1));
    return vec;
  });
  return { vectors, idf };
}

function cosineTfidf(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const value of a.values()) normA += value * value;
  for (const value of b.values()) normB += value * value;
  if (normA === 0 || normB === 0) return 0;
  const [small, large] = a.size < b.size ? [a, b] : [b, a];
  for (const [term, value] of small) dot += value * (large.get(term) ?? 0);
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function searchableRunText(entry: SimilarRunLike): string {
  const parts = [entry.id, entry.title, entry.text, entry.summary, entry.status];
  for (const value of Object.values(entry)) {
    if (typeof value === "string") parts.push(value);
  }
  return [...new Set(parts.filter((part): part is string => typeof part === "string" && part.length > 0))].join(" ");
}

/**
 * AF-1.3: `searchSimilarRuns(query, runs)` — top-K похожих прогонов по
 * TF-IDF cosine (порядок: score убывает, затем id возрастает).
 */
export function searchSimilarRuns<T extends SimilarRunLike>(
  query: string,
  runs: readonly T[],
  options: SearchSimilarOptions = {},
): SimilarRunMatch<T>[] {
  const topK =
    typeof options.topK === "number" && Number.isFinite(options.topK) && options.topK > 0
      ? Math.trunc(options.topK)
      : 5;
  const minScore = typeof options.minScore === "number" && Number.isFinite(options.minScore) ? options.minScore : 0;
  const docs = runs.map((run) => searchableRunText(run));
  const { vectors, idf } = tfidfVectors([query, ...docs]);
  const queryVec = vectors[0] ?? new Map<string, number>();
  const matchedTermsFor = (vec: Map<string, number>): string[] =>
    [...queryVec.keys()].filter((term) => vec.has(term)).sort();
  void idf;
  return runs
    .map((entry, index) => ({
      entry,
      score: Math.round(cosineTfidf(queryVec, vectors[index + 1] ?? new Map()) * 10_000) / 10_000,
      matchedTerms: matchedTermsFor(vectors[index + 1] ?? new Map()),
    }))
    .filter((match) => match.score > minScore)
    .sort((a, b) => b.score - a.score || String(a.entry.id ?? "").localeCompare(String(b.entry.id ?? "")))
    .slice(0, topK);
}

/** AF-1.3: тот же поиск по записям cross-run памяти (scope/key/value/kind). */
export function searchSimilarMemories(
  query: string,
  entries: readonly CrossRunMemoryEntry[],
  options: SearchSimilarOptions = {},
): SimilarRunMatch<CrossRunMemoryEntry>[] {
  const runs: SimilarRunLike[] = entries.map((entry) => ({
    id: `${entry.scope}/${entry.key}`,
    text: `${entry.scope} ${entry.key} ${entry.memoryKind} ${entry.value}`,
  }));
  const matches = searchSimilarRuns(query, runs, options);
  const byId = new Map(entries.map((entry) => [`${entry.scope}/${entry.key}`, entry]));
  const result: SimilarRunMatch<CrossRunMemoryEntry>[] = [];
  for (const match of matches) {
    const entry = byId.get(String(match.entry.id ?? ""));
    if (entry) result.push({ entry, score: match.score, matchedTerms: match.matchedTerms });
  }
  return result;
}

export interface RunHistorySummary {
  kind: "run-history-summary";
  total: number;
  gatePassed: number;
  byScope: Record<string, number>;
  byKind: Record<string, number>;
  latest: MemoryContextEntry[];
  text: string;
}

/** AF-1.3: детерминированная сводка истории памяти (консолидация без модели). */
export function summarizeRunHistory(
  entries: readonly CrossRunMemoryEntry[],
  options: MemoryOptions & { maxLatest?: number } = {},
): RunHistorySummary {
  const now = options.now ?? new Date().toISOString();
  const valid: CrossRunMemoryEntry[] = [];
  for (const entry of entries) {
    try {
      valid.push(parseMemoryEntry(entry));
    } catch {
      // Невалидные записи в сводку не попадают и не роняют её.
    }
  }
  const byScope: Record<string, number> = {};
  const byKind: Record<string, number> = {};
  let gatePassed = 0;
  for (const entry of valid) {
    byScope[entry.scope] = (byScope[entry.scope] ?? 0) + 1;
    byKind[entry.memoryKind] = (byKind[entry.memoryKind] ?? 0) + 1;
    if (entry.gatePassed) gatePassed++;
  }
  const maxLatest =
    typeof options.maxLatest === "number" && Number.isFinite(options.maxLatest) && options.maxLatest > 0
      ? Math.trunc(options.maxLatest)
      : 5;
  const latest = [...valid]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.key.localeCompare(b.key))
    .slice(0, maxLatest)
    .map((entry) => ({
      scope: entry.scope,
      key: entry.key,
      memoryKind: entry.memoryKind,
      value: entry.value,
      weight: memoryWeight(entry, now, options),
      updatedAt: entry.updatedAt,
    }));
  const lines = [
    `Записей: ${valid.length} (gatePassed: ${gatePassed})`,
    `Scope: ${
      Object.entries(byScope)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ") || "—"
    }`,
    `Kinds: ${
      Object.entries(byKind)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ") || "—"
    }`,
    ...latest.map((entry) => `- ${entry.scope}/${entry.key}: ${entry.value}`),
  ];
  return {
    kind: "run-history-summary",
    total: valid.length,
    gatePassed,
    byScope,
    byKind,
    latest,
    text: lines.join("\n"),
  };
}

export interface InjectRelevantMemoriesOptions extends SearchSimilarOptions {
  /** Порог релевантности TF-IDF cosine; записи ниже не инжектятся. */
  relevanceThreshold?: number;
  memory?: MemoryOptions;
}

/**
 * AF-1.3: `injectRelevantMemories` — отбирает памяти с cosine ≥ порога
 * релевантности и компилирует их существующим безопасным путём
 * (`compileMemoryContext`): TTL/затухание/проверка значений не обходятся.
 */
export function injectRelevantMemories(
  query: string,
  entries: readonly CrossRunMemoryEntry[],
  options: InjectRelevantMemoriesOptions = {},
): MemoryContext {
  const threshold =
    typeof options.relevanceThreshold === "number" && Number.isFinite(options.relevanceThreshold)
      ? options.relevanceThreshold
      : 0.05;
  const matches = searchSimilarMemories(query, entries, { topK: options.topK, minScore: threshold });
  return compileMemoryContext(
    matches.map((match) => match.entry),
    options.memory ?? {},
  );
}
