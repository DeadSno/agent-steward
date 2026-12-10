import { getDb } from "./index.js";
import type { OverlayBinding, OverlayMode, OverlayOwner } from "../core/automations-overlay.js";

/**
 * ST-134.2 (WAVE-3c): карта привязки overlay host-автоматизаций в БД steward
 * (семантика 2 WAVE-3a §3). Таблица создаётся миграцией 18; ключ — пара
 * (task_name, trigger_hash), чтобы одна задача могла иметь несколько
 * триггеров, а tombstone блокировал пересоздание именно этой связки.
 */
export interface OverlayBindingRow {
  task_name: string;
  trigger_hash: string;
  action_hash: string;
  host_id: string | null;
  host_name: string;
  mode: string;
  owner: string;
  tombstone: number;
  orphaned: number;
  last_slot: string | null;
  last_outcome: string | null;
  run_count: number;
  last_run_at: string | null;
  expires: string | null;
  created_at: string;
  updated_at: string;
}

const COLUMNS =
  "task_name, trigger_hash, action_hash, host_id, host_name, mode, owner, tombstone, orphaned, " +
  "last_slot, last_outcome, run_count, last_run_at, expires, created_at, updated_at";

function rowToBinding(row: OverlayBindingRow): OverlayBinding {
  return {
    taskName: String(row.task_name),
    triggerHash: String(row.trigger_hash),
    actionHash: String(row.action_hash),
    hostId: row.host_id == null ? null : String(row.host_id),
    hostName: String(row.host_name),
    mode: row.mode === "enforce" ? "enforce" : "shadow",
    owner: row.owner === "host" ? "host" : "steward",
    tombstone: Number(row.tombstone) !== 0,
    orphaned: Number(row.orphaned) !== 0,
    lastSlot: row.last_slot == null ? null : String(row.last_slot),
    lastOutcome: row.last_outcome == null ? null : String(row.last_outcome),
    runCount: Number(row.run_count) || 0,
    lastRunAt: row.last_run_at == null ? null : String(row.last_run_at),
    expires: row.expires == null ? null : String(row.expires),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/** Все привязки карты (включая tombstone — они нужны планировщику импорта). */
export function listOverlayBindings(): OverlayBinding[] {
  const rows = getDb()
    .prepare(`SELECT ${COLUMNS} FROM steward_automations_overlay ORDER BY task_name, trigger_hash`)
    .all() as OverlayBindingRow[];
  return rows.map(rowToBinding);
}

/** Привязка по паре задача+triggerHash. */
export function getOverlayBinding(taskName: string, triggerHash: string): OverlayBinding | undefined {
  const row = getDb()
    .prepare(`SELECT ${COLUMNS} FROM steward_automations_overlay WHERE task_name = ? AND trigger_hash = ?`)
    .get(taskName, triggerHash) as OverlayBindingRow | undefined;
  return row ? rowToBinding(row) : undefined;
}

/** Вставить или обновить привязку целиком (created_at сохраняется при обновлении). */
export function upsertOverlayBinding(binding: OverlayBinding): void {
  getDb()
    .prepare(
      `INSERT INTO steward_automations_overlay (${COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_name, trigger_hash) DO UPDATE SET
         action_hash = excluded.action_hash,
         host_id = excluded.host_id,
         host_name = excluded.host_name,
         mode = excluded.mode,
         owner = excluded.owner,
         tombstone = excluded.tombstone,
         orphaned = excluded.orphaned,
         last_slot = excluded.last_slot,
         last_outcome = excluded.last_outcome,
         run_count = excluded.run_count,
         last_run_at = excluded.last_run_at,
         expires = excluded.expires,
         updated_at = excluded.updated_at`,
    )
    .run(
      binding.taskName,
      binding.triggerHash,
      binding.actionHash,
      binding.hostId,
      binding.hostName,
      binding.mode,
      binding.owner,
      binding.tombstone ? 1 : 0,
      binding.orphaned ? 1 : 0,
      binding.lastSlot,
      binding.lastOutcome,
      binding.runCount,
      binding.lastRunAt,
      binding.expires,
      binding.createdAt,
      binding.updatedAt,
    );
}

/** Частичное обновление привязки (курсор слота, статус, orphaned/tombstone). */
export function updateOverlayBinding(
  taskName: string,
  triggerHash: string,
  patch: Partial<
    Pick<
      OverlayBinding,
      | "hostId"
      | "mode"
      | "owner"
      | "tombstone"
      | "orphaned"
      | "lastSlot"
      | "lastOutcome"
      | "runCount"
      | "lastRunAt"
      | "expires"
    >
  >,
): void {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  const push = (column: string, value: string | number | null) => {
    sets.push(`${column} = ?`);
    params.push(value);
  };
  if (patch.hostId !== undefined) push("host_id", patch.hostId);
  if (patch.mode !== undefined) push("mode", patch.mode satisfies OverlayMode);
  if (patch.owner !== undefined) push("owner", patch.owner satisfies OverlayOwner);
  if (patch.tombstone !== undefined) push("tombstone", patch.tombstone ? 1 : 0);
  if (patch.orphaned !== undefined) push("orphaned", patch.orphaned ? 1 : 0);
  if (patch.lastSlot !== undefined) push("last_slot", patch.lastSlot);
  if (patch.lastOutcome !== undefined) push("last_outcome", patch.lastOutcome);
  if (patch.runCount !== undefined) push("run_count", Math.trunc(patch.runCount));
  if (patch.lastRunAt !== undefined) push("last_run_at", patch.lastRunAt);
  if (patch.expires !== undefined) push("expires", patch.expires);
  if (sets.length === 0) return;
  sets.push("updated_at = ?");
  params.push(new Date().toISOString(), taskName, triggerHash);
  getDb()
    .prepare(`UPDATE steward_automations_overlay SET ${sets.join(", ")} WHERE task_name = ? AND trigger_hash = ?`)
    .run(...params);
}

/** Пометить привязку tombstone после удаления host-записи (семантика 5). */
export function markOverlayBindingTombstone(taskName: string, triggerHash: string): void {
  updateOverlayBinding(taskName, triggerHash, { tombstone: true, hostId: null });
}
