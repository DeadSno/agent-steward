import { nextRun as cronNextRun, activeWindowState } from "./schedule-v2.js";
import type { TaskDefinition } from "../task-transfer.js";

/**
 * ST-126.1: единое поле ближайшего запуска в представлении задачи
 * (`list_tasks` / `get_tasks` / дашборд).
 *
 * Раньше у one-shot задач `schedule` пуст (`""`), а момент запуска жил
 * отдельно в `nextRun`/`runAt`, поэтому потребитель, смотрящий только на
 * `schedule`, не видел, когда задача стартует. Теперь каждое представление
 * задачи несёт `nextRunAt` — ISO-время ближайшего запуска для любого типа
 * триггера (значение совпадает с legacy-полем `nextRun`):
 * - `once` → `runAt` (даже если момент уже в прошлом; просрочку отдельно
 *   показывает флаг `stale` в представлении);
 * - `cron` → ближайшее совпадение с учётом окна (`windowPolicy`);
 * - `file`/`git`/`mcp-event` → null (расписания нет), если ОС не сообщила
 *   собственное время следующего запуска (`osNextRunTime` — fallback только
 *   для задач без доступного определения).
 *
 * `computeTaskNextRun` перенесён сюда из `src/index.ts` без изменения
 * логики (инвариант ST-88.1: точка входа < 9000 строк).
 */

/**
 * Спринт 27.5.2: ближайший запуск по определению задачи, без чтения ОС.
 *
 * - `once` → `runAt` (запланированный момент);
 * - пауза (`paused` или будущий `pausedUntil`) → null;
 * - `cron` → ближайшее совпадение cron с учётом окна и дней недели:
 *     * `run` — окно игнорируется;
 *     * `skip` — ищем следующее совпадение внутри окна;
 *     * `postpone` (по умолчанию) — перенос на открытие окна, как в schedule-gate;
 * - `file`/`git`/`mcp-event` → null (расписания нет).
 */
export function computeTaskNextRun(
  def:
    | Pick<
        TaskDefinition,
        | "schedule"
        | "triggerType"
        | "runAt"
        | "timezone"
        | "notBefore"
        | "notAfter"
        | "activeDays"
        | "windowPolicy"
        | "pausedUntil"
      >
    | undefined,
  options: { paused?: boolean; now?: Date } = {},
): string | null {
  if (!def) return null;
  if (options.paused) return null;

  const now = options.now ?? new Date();
  if (def.pausedUntil) {
    const until = Date.parse(def.pausedUntil);
    if (Number.isFinite(until) && until > now.getTime()) return null;
  }

  const type = def.triggerType ?? "cron";
  if (type === "once") {
    if (!def.runAt) return null;
    const at = Date.parse(def.runAt);
    return Number.isFinite(at) ? new Date(at).toISOString() : null;
  }
  if (type !== "cron") return null;

  const schedule = (def.schedule || "").trim();
  if (!schedule) return null;

  const timeZone = def.timezone?.trim() || undefined;
  const policy = def.windowPolicy === "skip" || def.windowPolicy === "run" ? def.windowPolicy : "postpone";
  const windowOptions = {
    notBefore: def.notBefore,
    notAfter: def.notAfter,
    days: Array.isArray(def.activeDays) ? def.activeDays : undefined,
    timeZone,
  };

  let tick: Date | null;
  try {
    tick = cronNextRun(schedule, now, timeZone);
  } catch {
    // Некорректное выражение не должно ломать ответ инструмента.
    return null;
  }

  // skip-политика может пропустить сколько угодно тиков вне окна;
  // ограничение защищает от бесконечного перебора (5-летнее окно cron).
  for (let guard = 0; tick && guard < 600; guard += 1) {
    if (policy === "run") return tick.toISOString();
    const state = activeWindowState(tick, windowOptions);
    if (state.active) return tick.toISOString();
    if (policy === "skip") {
      tick = cronNextRun(schedule, tick, timeZone);
      continue;
    }
    // postpone: gate ждёт открытия окна и запускает задачу тогда же.
    return state.nextOpenAt ? state.nextOpenAt.toISOString() : null;
  }
  return null;
}

/**
 * ST-126.1: значение единого поля `nextRunAt` в представлении задачи.
 * На паузе — всегда null; иначе вычисленный ближайший запуск, а если
 * его нет (нет определения / нет расписания), — время следующего
 * запуска из ОС, когда оно известно.
 */
export function taskViewNextRun(
  def: Parameters<typeof computeTaskNextRun>[0],
  options: { paused?: boolean; osNextRunTime?: string | number | Date | null } = {},
): string | null {
  if (options.paused) return null;
  const computed = computeTaskNextRun(def);
  if (computed !== null) return computed;
  const os = options.osNextRunTime;
  if (os instanceof Date) return Number.isFinite(os.getTime()) ? os.toISOString() : null;
  return os === null || os === undefined || os === "" ? null : String(os);
}
