/**
 * ST-129.17: детерминированный кэш контекста для локальных моделей.
 *
 * Ключ — sha256 канонического представления системного промпта, инструментов,
 * задачи и содержимого файлов. В кэше хранятся только компактный пакет и хэши
 * файлов; при изменении файла хэц меняется, и устаревший пакет не выдаётся.
 */
import { createHash } from "node:crypto";

export const DEFAULT_CONTEXT_CACHE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_CONTEXT_CACHE_MAX_ENTRIES = 64;

export interface ContextCacheInput {
  kind: string;
  system?: string;
  tools?: readonly string[];
  task?: string;
  files?: Record<string, string>;
  payload?: unknown;
}

export interface ContextCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: number;
}

export interface ContextCachePacket {
  kind: string;
  system: string;
  tools: string[];
  task: string;
  files: string[];
  fileHashes: Record<string, string>;
  payloadHash: string;
  contentHash: string;
  tokenEstimate: number;
}

export interface PreparedContext {
  contentHash: string;
  packet: ContextCachePacket;
  hit: boolean;
  builtAt: number;
}

export interface ContextCacheStats {
  hits: number;
  misses: number;
  evictions: number;
  size: number;
  maxEntries: number;
  ttlMs: number;
  hitRate: number;
}

export interface ContextCacheHistoryFields {
  contextCacheHit: boolean;
  contextCacheHash: string;
  contextCacheHitRate: number;
}

interface CacheEntry {
  prepared: PreparedContext;
  builtAt: number;
  lastHitAt: number;
}

const cache = new Map<string, CacheEntry>();
let hits = 0;
let misses = 0;
let evictions = 0;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function canonical(input: ContextCacheInput): string {
  const files = Object.entries(input.files ?? {})
    .map(([path, content]) => [path, content] as const)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, content]) => [path, sha256(content)] as const);
  return JSON.stringify({
    kind: input.kind,
    system: input.system ?? "",
    tools: [...(input.tools ?? [])].sort(),
    task: input.task ?? "",
    files,
    payload: input.payload === undefined ? null : input.payload,
  });
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function resolveOptions(options: ContextCacheOptions): { ttlMs: number; maxEntries: number; now: number } {
  const ttlMs =
    Number.isFinite(options.ttlMs) && options.ttlMs! >= 0 ? Math.floor(options.ttlMs!) : DEFAULT_CONTEXT_CACHE_TTL_MS;
  const maxEntries =
    Number.isFinite(options.maxEntries) && options.maxEntries! >= 1
      ? Math.floor(options.maxEntries!)
      : DEFAULT_CONTEXT_CACHE_MAX_ENTRIES;
  const now = Number.isFinite(options.now) ? options.now! : Date.now();
  return { ttlMs, maxEntries, now };
}

/** Строит или достаёт подготовленный контекст. */
export function getPreparedContext(input: ContextCacheInput, options: ContextCacheOptions = {}): PreparedContext {
  const { ttlMs, maxEntries, now } = resolveOptions(options);
  const contentHash = sha256(canonical(input)).slice(0, 24);
  const existing = cache.get(contentHash);
  if (existing && now - existing.builtAt <= ttlMs) {
    hits++;
    existing.lastHitAt = now;
    return { ...existing.prepared, hit: true };
  }
  if (existing) cache.delete(contentHash);

  const files = Object.entries(input.files ?? {})
    .map(([path, content]) => [path, content] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const fileHashes: Record<string, string> = {};
  for (const [path, content] of files) fileHashes[path] = sha256(content);
  const packet: ContextCachePacket = {
    kind: input.kind,
    system: input.system ?? "",
    tools: [...(input.tools ?? [])].sort(),
    task: input.task ?? "",
    files: files.map(([path]) => path),
    fileHashes,
    payloadHash: input.payload === undefined ? sha256("null") : sha256(JSON.stringify(input.payload)),
    contentHash,
    tokenEstimate: estimateTokens(canonical(input)),
  };
  const prepared: PreparedContext = { contentHash, packet, hit: false, builtAt: now };
  misses++;
  cache.set(contentHash, { prepared, builtAt: now, lastHitAt: now });

  while (cache.size > maxEntries) {
    let oldest: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [key, entry] of cache) {
      if (entry.lastHitAt < oldestAt) {
        oldest = key;
        oldestAt = entry.lastHitAt;
      }
    }
    if (!oldest) break;
    cache.delete(oldest);
    evictions++;
  }
  return prepared;
}

/** Явная инвалидация: без путей очищает весь кэш. */
export function invalidateContextCache(paths?: readonly string[]): number {
  if (!paths || paths.length === 0) {
    const size = cache.size;
    cache.clear();
    return size;
  }
  const wanted = new Set(paths);
  let removed = 0;
  for (const [key, entry] of cache) {
    if (entry.prepared.packet.files.some((file) => wanted.has(file))) {
      cache.delete(key);
      removed++;
    }
  }
  return removed;
}

export function getContextCacheStats(): ContextCacheStats {
  const total = hits + misses;
  return {
    hits,
    misses,
    evictions,
    size: cache.size,
    maxEntries: DEFAULT_CONTEXT_CACHE_MAX_ENTRIES,
    ttlMs: DEFAULT_CONTEXT_CACHE_TTL_MS,
    hitRate: total === 0 ? 0 : Math.round((hits / total) * 1000) / 1000,
  };
}

export function resetContextCache(): void {
  cache.clear();
  hits = 0;
  misses = 0;
  evictions = 0;
}

export function contextCacheHitRate(): number {
  return getContextCacheStats().hitRate;
}

export function contextCacheHistoryFields(prepared: PreparedContext): ContextCacheHistoryFields {
  return {
    contextCacheHit: prepared.hit,
    contextCacheHash: prepared.contentHash,
    contextCacheHitRate: contextCacheHitRate(),
  };
}

/* ------------------------------------------------------------------------- *
 * QW-6 (AF-1.2): явный retention по частям контекста поверх того же кэша.
 * Часть хранится с собственным TTL (`ttlSeconds`), а не глобальным.
 * ------------------------------------------------------------------------- */

export interface ContextPart {
  id: string;
  text: string;
  kind?: string;
}

/**
 * AF-1.2: `cacheContextPart(part, ttl_seconds)` — кладёт одну часть
 * контекста в кэш со своим сроком жизни. Повторный вызов с тем же
 * содержимым даёт hit, пока не истёк TTL именно этой части.
 */
export function cacheContextPart(
  part: ContextPart,
  ttlSeconds: number,
  options: ContextCacheOptions = {},
): PreparedContext {
  const ttlMs =
    Number.isFinite(ttlSeconds) && ttlSeconds >= 0 ? Math.trunc(ttlSeconds * 1000) : DEFAULT_CONTEXT_CACHE_TTL_MS;
  return getPreparedContext(
    {
      kind: `part:${part.kind ?? "context"}`,
      task: part.id,
      payload: { partId: part.id, text: part.text },
    },
    { ...options, ttlMs },
  );
}

/** AF-1.2: удаляет протухшие части кэша по политике retention; возвращает число удалённых. */
export function pruneExpiredContextParts(
  now: number = Date.now(),
  ttlMs: number = DEFAULT_CONTEXT_CACHE_TTL_MS,
): number {
  const at = Number.isFinite(now) ? now : Date.now();
  const limit = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : DEFAULT_CONTEXT_CACHE_TTL_MS;
  let removed = 0;
  for (const [key, entry] of cache) {
    if (at - entry.builtAt > limit) {
      cache.delete(key);
      removed++;
    }
  }
  return removed;
}
