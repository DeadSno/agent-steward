/**
 * HYB-3.6: SQLite-леджер cooldown провайдеров гибрида.
 *
 * Таблица `provider_cooldown_ledger` создаётся миграцией to:19 в
 * src/db/schema.ts (аддитивно, идемпотентно). Одна строка на providerId:
 * последовательные транспортные ошибки, момент окончания cooldown
 * (ISO-8601 или null) и последняя ошибка. Чистая cooldown-логика живёт в
 * src/core/hybrid-failover.ts; здесь только хранение.
 */

import { getDb } from "./index.js";

export interface HybridProviderCooldownRow {
  providerId: string;
  consecutiveErrors: number;
  cooldownUntil: string | null;
  lastError: string;
  updatedAt: string;
}

interface CooldownDbRow {
  provider_id: string;
  consecutive_errors: number;
  cooldown_until: string | null;
  last_error: string;
  updated_at: string;
}

function toRow(row: CooldownDbRow): HybridProviderCooldownRow {
  return {
    providerId: row.provider_id,
    consecutiveErrors: row.consecutive_errors,
    cooldownUntil: row.cooldown_until,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

/** Текущее состояние cooldown провайдера (null — провайдер ещё не падал транспортно). */
export function getHybridProviderCooldown(providerId: string): HybridProviderCooldownRow | null {
  const row = getDb()
    .prepare(
      "SELECT provider_id, consecutive_errors, cooldown_until, last_error, updated_at FROM provider_cooldown_ledger WHERE provider_id = ?",
    )
    .get(providerId) as CooldownDbRow | undefined;
  return row ? toRow(row) : null;
}

/** Все строки леджера (для диагностики и matrix-веера). */
export function listHybridProviderCooldowns(): HybridProviderCooldownRow[] {
  const rows = getDb()
    .prepare(
      "SELECT provider_id, consecutive_errors, cooldown_until, last_error, updated_at FROM provider_cooldown_ledger ORDER BY provider_id",
    )
    .all() as CooldownDbRow[];
  return rows.map(toRow);
}

/** Upsert строки cooldown (вызывается чистой логикой failover). */
export function upsertHybridProviderCooldown(row: HybridProviderCooldownRow): void {
  getDb()
    .prepare(
      `INSERT INTO provider_cooldown_ledger
         (provider_id, consecutive_errors, cooldown_until, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider_id) DO UPDATE SET
         consecutive_errors = excluded.consecutive_errors,
         cooldown_until = excluded.cooldown_until,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`,
    )
    .run(row.providerId, row.consecutiveErrors, row.cooldownUntil, row.lastError, row.updatedAt);
}
