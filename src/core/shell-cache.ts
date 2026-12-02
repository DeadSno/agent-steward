/**
 * ST-85.2: короткоживущий кэш результатов read-only shell-команд.
 *
 * Кэш намеренно ограничит только чтение (git remote/branch, git status,
 * поиск node через where/which): запись и мутирующие команды в него не
 * попадают. Ключ включает подпись отслеживаемых путей (mtimeMs:size), поэтому
 * изменение .git/HEAD, .git/config и т.п. автоматически даёт miss.
 * Значение живёт не дольше TTL (по умолчанию 3 с) и дополнительно проверяется
 * по подписи на чтении — защита от устаревших данных в рамках одного ключа.
 *
 * Отключение: `AGENT_STEWARD_SHELL_CACHE=0` в env или `enabled: false`
 * в options — вызовы полностью минуют кэш (и не меняют счётчики).
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";

export interface ShellCacheOptions {
  /** TTL одного значения в миллисекундах (по умолчанию 3000). */
  ttlMs?: number;
  /** Явный opt-out; то же действие оказывает env AGENT_STEWARD_SHELL_CACHE=0. */
  enabled?: boolean;
  /** Пути, подпись которых входит в ключ и проверяется на чтении. */
  watchPaths?: string[];
  /** Если задано, в ключ входят только перечисленные переменные env. */
  envKeys?: string[];
}

/** Входные данные для ключа и обеих обёрток. */
export interface ShellCacheInput {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  watchPaths?: readonly string[];
  envKeys?: readonly string[];
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
  signature: string;
}

export const DEFAULT_TTL_MS = 3000;
export const MAX_ENTRIES = 512;
const DISABLE_ENV = "AGENT_STEWARD_SHELL_CACHE";

const entries = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<unknown>>();
let hits = 0;
let misses = 0;

function isEnabled(options: ShellCacheOptions): boolean {
  return options.enabled !== false && process.env[DISABLE_ENV] !== "0";
}

function effectiveTtl(options: ShellCacheOptions): number {
  const ttl = options.ttlMs;
  return typeof ttl === "number" && Number.isFinite(ttl) && ttl >= 0 ? ttl : DEFAULT_TTL_MS;
}

/** Подпись одного пути: `mtimeMs:size`, либо `missing` для отсутствующего. */
function pathSignature(watchPath: string): string {
  try {
    const stat = statSync(watchPath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "missing";
  }
}

/** Стабильная подпись всех отслеживаемых путей в порядке их объявления. */
function watchSignature(watchPaths: readonly string[] | undefined): string {
  if (!watchPaths || watchPaths.length === 0) return "";
  return JSON.stringify(watchPaths.map((watchPath) => [watchPath, pathSignature(watchPath)]));
}

/** Все env-пары (или только envKeys), отсортированные по имени. */
function sortedEnv(input: ShellCacheInput): [string, string][] {
  const allowed = input.envKeys ? new Set<string>(input.envKeys) : undefined;
  const result: [string, string][] = [];
  for (const [key, value] of Object.entries(input.env)) {
    if (allowed && !allowed.has(key)) continue;
    if (value === undefined) continue;
    result.push([key, String(value)]);
  }
  result.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  return result;
}

/** SHA-256 стабильного JSON: команда, аргументы, cwd, env, подпись путей. */
function keyFromParts(input: ShellCacheInput, signature: string): string {
  const payload = JSON.stringify({
    command: input.command,
    args: [...input.args],
    cwd: input.cwd,
    env: sortedEnv(input),
    watchPaths: signature,
  });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export function shellCacheKey(input: ShellCacheInput): string {
  return keyFromParts(input, watchSignature(input.watchPaths));
}

/** Свежая запись или undefined (просроченная/с другой подписью удаляется). */
function freshEntry(key: string, signature: string): CacheEntry | undefined {
  const entry = entries.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt || entry.signature !== signature) {
    entries.delete(key);
    return undefined;
  }
  return entry;
}

function store(key: string, value: unknown, signature: string, ttl: number): void {
  entries.set(key, { value, expiresAt: Date.now() + ttl, signature });
  while (entries.size > MAX_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestExpiresAt = Number.POSITIVE_INFINITY;
    for (const [candidate, entry] of entries) {
      if (entry.expiresAt < oldestExpiresAt) {
        oldestKey = candidate;
        oldestExpiresAt = entry.expiresAt;
      }
    }
    if (oldestKey === undefined) break;
    entries.delete(oldestKey);
  }
}

export function cachedShellResult<T>(input: ShellCacheInput, load: () => T, options: ShellCacheOptions = {}): T {
  if (!isEnabled(options)) return load();
  const signature = watchSignature(input.watchPaths);
  const key = keyFromParts(input, signature);
  const cached = freshEntry(key, signature);
  if (cached) {
    hits += 1;
    return cached.value as T;
  }
  misses += 1;
  const value = load();
  store(key, value, signature, effectiveTtl(options));
  return value;
}

/**
 * Асинхронная версия с объединением параллельных вызовов по одному ключу:
 * пока load() в полёте, остальные вызывающие получают тот же Promise.
 */
export async function cachedShellResultAsync<T>(
  input: ShellCacheInput,
  load: () => Promise<T>,
  options: ShellCacheOptions = {},
): Promise<T> {
  if (!isEnabled(options)) return load();
  const signature = watchSignature(input.watchPaths);
  const key = keyFromParts(input, signature);
  const cached = freshEntry(key, signature);
  if (cached) {
    hits += 1;
    return cached.value as T;
  }
  misses += 1;
  const pending = inFlight.get(key);
  if (pending) return pending as Promise<T>;
  const task = (async (): Promise<T> => {
    const value = await load();
    store(key, value, signature, effectiveTtl(options));
    return value;
  })();
  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }
}

export function clearShellCache(): void {
  entries.clear();
  inFlight.clear();
}

export function shellCacheStats(): { hits: number; misses: number; size: number } {
  return { hits, misses, size: entries.size };
}
