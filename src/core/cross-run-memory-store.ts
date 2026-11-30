/**
 * ST-46.2: постоянное хранилище cross-run памяти и публичный facade.
 *
 * Файл `cross-run-memory.json` лежит в каталоге профиля плагина и содержит
 * только whitelisted записи из `cross-run-memory.ts`. Путь вычисляется в
 * рантайме через `getPluginDir()`, чтобы тесты с изолированным
 * `OPENCODE_SCHEDULER_HOME` не делили хранилище с рабочим профилем.
 *
 * Чтение fail-closed: повреждённый JSON или запись, не прошедшая
 * `parseMemoryEntry`, не молча превращаются в пустую память. Запись
 * защищена тем же паттерном, что и секреты: `wx`-лок с проверкой PID и
 * атомарный temp+rename.
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { getPluginDir } from "../types.js";
import { isProcessAlive } from "./lock.js";
import {
  CROSS_RUN_MEMORY_FORMAT,
  CROSS_RUN_MEMORY_VERSION,
  buildMemoryEntry,
  mergeMemoryObservation,
  parseMemoryEntry,
  pruneMemory,
  type CrossRunMemoryEntry,
  type MemoryInput,
  type MemoryOptions,
} from "./cross-run-memory.js";

/** Имя файла хранилища внутри каталога профиля. */
export const CROSS_RUN_MEMORY_FILE = "cross-run-memory.json";
/** Таймаут межпроцессной блокировки записи. */
const MEMORY_LOCK_TIMEOUT_MS = 10_000;

let memoryLockDepth = 0;

/** Ошибка хранилища памяти: путь и причина всегда видны вызывающей стороне. */
export class MemoryStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryStoreError";
  }
}

/** Актуальный путь хранилища (не кэшируется: профиль меняется в тестах). */
export function getMemoryStoreFilePath(): string {
  return path.join(getPluginDir(), CROSS_RUN_MEMORY_FILE);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Реентерабельный лок на время read-modify-write одного JSON-файла. */
function withMemoryLock<T>(fn: () => T): T {
  if (memoryLockDepth > 0) {
    memoryLockDepth += 1;
    try {
      return fn();
    } finally {
      memoryLockDepth -= 1;
    }
  }

  const file = getMemoryStoreFilePath();
  const lockFile = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + MEMORY_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      try {
        fs.writeFileSync(fd, String(process.pid));
      } finally {
        fs.closeSync(fd);
      }
      memoryLockDepth = 1;
      break;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST" && code !== "EPERM") throw err;
      try {
        const ownerText = fs.readFileSync(lockFile, "utf8").trim();
        const owner = /^\d+$/.test(ownerText) ? Number(ownerText) : NaN;
        if (Number.isInteger(owner) && owner > 0 && !isProcessAlive(owner)) {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
      } catch {
        // Лок исчез между проверками — повторяем попытку.
      }
      if (Date.now() >= deadline) {
        throw new MemoryStoreError(
          `Не удалось получить блокировку хранилища памяти за ${MEMORY_LOCK_TIMEOUT_MS} мс: ${lockFile}`,
        );
      }
      sleepSync(25);
    }
  }

  try {
    return fn();
  } finally {
    memoryLockDepth = 0;
    try {
      fs.rmSync(lockFile, { force: true });
    } catch {
      // Осиротевший лок будет распознан по PID при следующей записи.
    }
  }
}

/**
 * Читает записи из файла. Отсутствующий файл — это пустая память;
 * повреждённый файл или невалидная запись — явная ошибка (не теряем данные
 * молча и не перезаписываем их при следующей записи).
 */
export function readMemoryEntries(): CrossRunMemoryEntry[] {
  const file = getMemoryStoreFilePath();
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return [];
    throw new MemoryStoreError(`Не удалось прочитать хранилище памяти ${file}: ${String(err)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err: unknown) {
    throw new MemoryStoreError(`Повреждён JSON хранилища памяти ${file}: ${String(err)}`);
  }
  if (!isRecord(data)) {
    throw new MemoryStoreError(`Хранилище памяти ${file}: ожидался объект`);
  }
  if (data.format !== CROSS_RUN_MEMORY_FORMAT || data.version !== CROSS_RUN_MEMORY_VERSION) {
    throw new MemoryStoreError(
      `Хранилище памяти ${file}: неизвестный формат ${String(data.format)} версии ${String(data.version)}`,
    );
  }
  if (!Array.isArray(data.entries)) {
    throw new MemoryStoreError(`Хранилище памяти ${file}: поле entries должно быть массивом`);
  }
  const entries: CrossRunMemoryEntry[] = [];
  for (const [index, item] of data.entries.entries()) {
    try {
      entries.push(parseMemoryEntry(item));
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new MemoryStoreError(`Хранилище памяти ${file}, запись ${index}: ${reason}`);
    }
  }
  return entries.sort((a, b) => a.scope.localeCompare(b.scope) || a.key.localeCompare(b.key));
}

/** Атомарная запись: уникальный temp + rename, без предварительного удаления. */
function writeMemoryFile(entries: readonly CrossRunMemoryEntry[]): void {
  const file = getMemoryStoreFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const payload = JSON.stringify(
    { format: CROSS_RUN_MEMORY_FORMAT, version: CROSS_RUN_MEMORY_VERSION, entries },
    null,
    2,
  );
  try {
    fs.writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err: unknown) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Временный файл не критичен.
    }
    throw new MemoryStoreError(`Не удалось записать хранилище памяти ${file}: ${String(err)}`);
  }
}

/**
 * Перезаписывает хранилище актуальными записями. TTL/вес/лимит применяются
 * той же функцией `pruneMemory`, что и при компиляции промпта.
 */
export function writeMemoryEntries(
  entries: readonly CrossRunMemoryEntry[],
  options: MemoryOptions = {},
): CrossRunMemoryEntry[] {
  return withMemoryLock(() => {
    const effective: MemoryOptions = { ...options, now: options.now ?? new Date().toISOString() };
    const kept = pruneMemory(entries, effective);
    writeMemoryFile(kept);
    return kept;
  });
}

/**
 * Добавляет наблюдение: новая запись или подтверждение существующей.
 * hits/updatedAt/gatePassed обновляются `mergeMemoryObservation`.
 */
export function observeMemory(
  input: MemoryInput,
  options: MemoryOptions = {},
): { entry: CrossRunMemoryEntry; entries: CrossRunMemoryEntry[] } {
  return withMemoryLock(() => {
    const incoming = buildMemoryEntry(input);
    const existing = readMemoryEntries().find(
      (row) => row.scope === incoming.scope && row.key === incoming.key,
    );
    const now = options.now ?? new Date().toISOString();
    const merged = mergeMemoryObservation(existing, incoming, now);
    const entries = readMemoryEntries().filter(
      (row) => row.scope !== incoming.scope || row.key !== incoming.key,
    );
    const kept = pruneMemory([...entries, merged], { ...options, now });
    writeMemoryFile(kept);
    return { entry: merged, entries: kept };
  });
}

/** Очищает хранилище (используется тестами и ручной очисткой). */
export function clearMemoryEntries(): void {
  withMemoryLock(() => {
    writeMemoryFile([]);
  });
}
