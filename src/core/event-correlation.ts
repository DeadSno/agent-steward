/* ------------------------------------------------------------------------- *
 * ST-45: входящие события (CEP) — схема, корреляция и идемпотентность.
 *
 * Минимальный набор чистых функций без сети и БД:
 *   - нормализация входящего события (схема);
 *   - корреляция через matchEventPattern (CEP, без фоновых таймеров);
 *   - ключ доставки и проверка дублей (идемпотентность при повторной доставке).
 *
 * Функции реэкспортируются из ./execution.js для единого пути исполнения.
 * ------------------------------------------------------------------------- */

import { z } from "zod";
import type { EventInput, EventPattern, EventPatternResult } from "./agents-advanced.js";
import { matchEventPattern } from "./agents-advanced.js";

/** Каноническая схема входящего MCP-события. */
export const IncomingEventSchema = z.object({
  /** Идентификатор доставки (для идемпотентности). */
  eventId: z.string().min(1).optional(),
  /** Имя события (например 'deploy.finished'). */
  event: z.string().min(1),
  /** Источник/сервер (опционально). */
  server: z.string().optional(),
  /** Полезная нагрузка, передаётся в фильтры подписчиков. */
  payload: z.unknown().optional(),
  /** Временная метка доставки (ISO). */
  timestamp: z.string().optional(),
  /** Произвольный correlation id для CEP. */
  correlationId: z.string().optional(),
});

export type IncomingEvent = z.infer<typeof IncomingEventSchema>;

/** Результат нормализации входящего события. */
export interface NormalizedIncomingEvent {
  ok: boolean;
  event?: IncomingEvent;
  errors: string[];
}

/** Нормализует произвольный вход в каноническую схему события. */
export function normalizeIncomingEvent(raw: unknown): NormalizedIncomingEvent {
  const errors: string[] = [];
  if (raw === null || raw === undefined) {
    return { ok: false, errors: ["event is required"] };
  }
  let candidate: Record<string, unknown>;
  if (typeof raw === "string") {
    candidate = { event: raw };
  } else if (typeof raw === "object") {
    candidate = { ...(raw as Record<string, unknown>) };
    if (!candidate.event && typeof candidate.eventName === "string") {
      candidate.event = candidate.eventName;
    }
    if (!candidate.event && typeof candidate.name === "string") {
      candidate.event = candidate.name;
    }
    if (!candidate.eventId && typeof candidate.id === "string") {
      candidate.eventId = candidate.id;
    }
    if (!candidate.eventId && typeof candidate.deliveryId === "string") {
      candidate.eventId = candidate.deliveryId;
    }
  } else {
    return { ok: false, errors: ["event must be a string or object"] };
  }
  const parsed = IncomingEventSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      errors.push(issue.message);
    }
    return { ok: false, errors };
  }
  return { ok: true, event: parsed.data, errors: [] };
}

/** Ключ доставки для идемпотентности: scoped по server+event+eventId. */
export function eventDeliveryKey(event: IncomingEvent | { event: string; server?: string; eventId?: string }): string {
  const name = (event.event ?? "").trim().toLowerCase();
  const server = (event.server ?? "").trim().toLowerCase();
  const id = (event.eventId ?? "").trim();
  if (!id) return "";
  return `${server}::${name}::${id}`;
}

/** Корреляция входящих событий через CEP-шаблон (без таймеров). */
export function correlateIncomingEvents(
  events: readonly EventInput[] | null | undefined,
  pattern: EventPattern | null | undefined,
): EventPatternResult {
  return matchEventPattern(events, pattern);
}

/** Решение по дублю доставки. */
export interface EventDedupDecision {
  duplicate: boolean;
  key: string;
  reason: string;
}

/** In-memory store дублей доставки с TTL. */
const DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const dedupStore = new Map<string, number>();

export function isDuplicateEventDelivery(key: string, now: number = Date.now()): EventDedupDecision {
  if (!key) return { duplicate: false, key, reason: "" };
  const seenAt = dedupStore.get(key);
  if (seenAt !== undefined && now - seenAt < DEDUP_TTL_MS) {
    return { duplicate: true, key, reason: `duplicate event delivery (key=${key})` };
  }
  return { duplicate: false, key, reason: "" };
}

export function recordEventDelivery(key: string, now: number = Date.now()): void {
  if (!key) return;
  dedupStore.set(key, now);
}

/**
 * ST-107.1: доставка события адресуется подписчику, а не только самому событию.
 * Один eventId может быть подписан на несколько задач — каждая должна получить
 * свою доставку. Старые глобальные ключи продолжаем только ЧИТАТЬ (см. ниже).
 */
export function eventDeliveryKeyForTask(key: string, taskName: string): string {
  if (!key) return "";
  const name = taskName.trim();
  return name ? `${key}::task::${name}` : key;
}

export function isDuplicateEventDeliveryForTask(
  key: string,
  taskName: string,
  now: number = Date.now(),
): EventDedupDecision {
  const scopedKey = eventDeliveryKeyForTask(key, taskName);
  if (!scopedKey) return { duplicate: false, key, reason: "" };
  const scoped = isDuplicateEventDelivery(scopedKey, now);
  if (scoped.duplicate) return scoped;
  // Обратная совместимость: доставки, записанные до ST-107.1, лежат по глобальному ключу.
  const legacy = isDuplicateEventDelivery(key, now);
  if (legacy.duplicate) {
    return { duplicate: true, key: scopedKey, reason: `duplicate event delivery (legacy key=${key})` };
  }
  return { duplicate: false, key: scopedKey, reason: "" };
}

export function recordEventDeliveryForTask(key: string, taskName: string, now: number = Date.now()): void {
  recordEventDelivery(eventDeliveryKeyForTask(key, taskName), now);
}

export function clearEventDelivery(key: string): void {
  if (!key) return;
  dedupStore.delete(key);
}

export function resetEventDeliveryStore(): void {
  dedupStore.clear();
}

export function eventDedupStoreSize(): number {
  return dedupStore.size;
}

/**
 * ST-96.3: событие, отложенное из-за занятого чек-аута, ещё не доставлено —
 * оно не должно попадать в store доставленных событий, иначе повтор после
 * освобождения чек-аута был бы навсегда объявлен дублем. Ведём отдельный
 * учёт «ожидающих» доставок с тем же TTL.
 *
 * Ключ включает имя подписчика: один eventId может адресовать несколько
 * подписчиков, и каждый из них обязан получить отложенную доставку.
 */
const deferredDedupStore = new Map<string, number>();

export function deferredEventDeliveryKey(key: string, taskName: string): string {
  if (!key) return "";
  const name = taskName.trim();
  return name ? `${key}::${name}` : key;
}

export function isDeferredEventDelivery(key: string, now: number = Date.now()): EventDedupDecision {
  if (!key) return { duplicate: false, key, reason: "" };
  const seenAt = deferredDedupStore.get(key);
  if (seenAt !== undefined && now - seenAt < DEDUP_TTL_MS) {
    return { duplicate: true, key, reason: `duplicate deferred event delivery (key=${key})` };
  }
  return { duplicate: false, key, reason: "" };
}

export function recordDeferredEventDelivery(key: string, now: number = Date.now()): void {
  if (!key) return;
  deferredDedupStore.set(key, now);
}

export function clearDeferredEventDelivery(key: string): void {
  if (!key) return;
  deferredDedupStore.delete(key);
}

export function resetDeferredEventDeliveryStore(): void {
  deferredDedupStore.clear();
}

export function deferredEventDeliveryStoreSize(): number {
  return deferredDedupStore.size;
}

/** Проверяет, что событие коррелирует с шаблоном (CEP). */
export function eventMatchesPattern(
  events: readonly EventInput[] | null | undefined,
  pattern: EventPattern | null | undefined,
): boolean {
  return correlateIncomingEvents(events, pattern).matched;
}

// Aliases for compatibility with possible naming in tests/docs.
export const normalizeEvent = normalizeIncomingEvent;
export const correlateEvents = correlateIncomingEvents;
export const isDuplicateEvent = isDuplicateEventDelivery;
export const recordEvent = recordEventDelivery;
export const clearEvent = clearEventDelivery;
export const resetEventDedup = resetEventDeliveryStore;
export const isDuplicateEventForTask = isDuplicateEventDeliveryForTask;
export const recordEventForTask = recordEventDeliveryForTask;
export const isDeferredEvent = isDeferredEventDelivery;
export const recordDeferredEvent = recordDeferredEventDelivery;
export const clearDeferredEvent = clearDeferredEventDelivery;
export const resetDeferredEventDedup = resetDeferredEventDeliveryStore;
