/**
 * PROD-23: локальный watchdog «dead man's switch».
 *
 * Следит за двумя сигналами: heartbeat (воркер обязан периодически писать
 * «я жив») и ноль обработанных элементов за окно. При пропуске сердца или
 * нуле обработанных элементов(formа: история завершённых запусков) отдаёт
 * причину для мгновенного алерта через существующий канал уведомлений с
 * 24-часовым дедупом (fail-open, без сети и внешнего сервиса).
 *
 * Никаких внешних зависимостей: нет SaaS, платных вызовов и новых инструментов.
 * Конфиг и состояние heartbeat лежат в settings SQLite, чистое ядро инъективно
 * и проверяется на temp-БД без реальных уведомлений и без сети.
 */
import { getSetting, setSetting, deleteSetting } from "../db/settings-repo.js";
import { getHistory } from "../db/history-repo.js";

export const WATCHDOG_SCHEMA_VERSION = 1;
export const WATCHDOG_CONFIG_KEY = "dead_man_watchdog_v1";
export const WATCHDOG_HEARTBEATS_KEY = "dead_man_heartbeats_v1";

const MINUTE_MS = 60_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MINUTES = 15;
const DEFAULT_ZERO_ITEMS_WINDOW_MINUTES = 60;

export interface WatchdogWatcher {
  /** Стабильный ключ состояния/алерта (обычно имя задачи). */
  key: string;
  /** Имя задачи в истории; по умолчанию = key. */
  taskName?: string | null;
  /** Необязательный фильтр workspace из истории. */
  workspaceId?: string | null;
}

export interface WatchdogConfig {
  enabled: boolean;
  heartbeatTimeoutMinutes: number;
  zeroItemsWindowMinutes: number;
  /** Сколько элементов нужно обработать за окно, чтобы не считать «нулем». */
  minProcessedItems: number;
  watchers: WatchdogWatcher[];
}

export interface WatchdogHeartbeatState {
  lastBeatAt: string | null;
  beats: number;
  updatedAt: string | null;
}

export type WatchdogHeartbeatStateMap = Record<string, WatchdogHeartbeatState>;

export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = Object.freeze({
  enabled: false,
  heartbeatTimeoutMinutes: DEFAULT_HEARTBEAT_TIMEOUT_MINUTES,
  zeroItemsWindowMinutes: DEFAULT_ZERO_ITEMS_WINDOW_MINUTES,
  minProcessedItems: 1,
  watchers: [],
});

const intInRange = (raw: unknown, fallback: number, min: number, max: number, label: string): number => {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`PROD-23: ${label} должно быть целым ${min}..${max}.`);
  }
  return value;
};

/** Строгая нормализация: уникальные ключи, валидные минуты/порог. */
export function normalizeWatchdogConfig(raw: Partial<WatchdogConfig> | null | undefined): WatchdogConfig {
  if (!raw) return { ...DEFAULT_WATCHDOG_CONFIG, watchers: [] };
  if (typeof raw !== "object") throw new Error("PROD-23: конфиг должен быть объектом.");
  if (!Array.isArray(raw.watchers)) throw new Error("PROD-23: watchers должны быть массивом.");
  const seen = new Set<string>();
  const watchers: WatchdogWatcher[] = raw.watchers.map((item, index) => {
    const label = `watchers[${index}]`;
    if (!item || typeof item !== "object") throw new Error(`PROD-23: ${label} должен быть объектом.`);
    const key = typeof item.key === "string" ? item.key.trim() : "";
    if (!key || key.length > 120) throw new Error(`PROD-23: ${label}.key должен быть непустым и ≤120 символов.`);
    if (seen.has(key)) throw new Error(`PROD-23: дублирующий watcher ${key}.`);
    seen.add(key);
    const taskName =
      item.taskName === undefined || item.taskName === null ? null : String(item.taskName).trim() || null;
    const workspaceId =
      item.workspaceId === undefined || item.workspaceId === null ? null : String(item.workspaceId).trim() || null;
    return { key, taskName, workspaceId };
  });
  watchers.sort((a, b) => a.key.localeCompare(b.key));
  return {
    enabled: raw.enabled === true,
    heartbeatTimeoutMinutes: intInRange(
      raw.heartbeatTimeoutMinutes,
      DEFAULT_HEARTBEAT_TIMEOUT_MINUTES,
      1,
      1440,
      "heartbeatTimeoutMinutes",
    ),
    zeroItemsWindowMinutes: intInRange(
      raw.zeroItemsWindowMinutes,
      DEFAULT_ZERO_ITEMS_WINDOW_MINUTES,
      1,
      1440,
      "zeroItemsWindowMinutes",
    ),
    minProcessedItems: intInRange(raw.minProcessedItems, 1, 0, 10000, "minProcessedItems"),
    watchers,
  };
}

/** Fail-soft: битой конфиг в БД не ломает чтение. */
export function getWatchdogConfig(): WatchdogConfig {
  try {
    return normalizeWatchdogConfig(getSetting<Partial<WatchdogConfig> | null>(WATCHDOG_CONFIG_KEY, null));
  } catch {
    return { ...DEFAULT_WATCHDOG_CONFIG, watchers: [] };
  }
}

export function setWatchdogConfig(config: Partial<WatchdogConfig>): WatchdogConfig {
  const normalized = normalizeWatchdogConfig(config);
  setSetting(WATCHDOG_CONFIG_KEY, normalized);
  return normalized;
}

export function clearWatchdogConfig(): WatchdogConfig {
  deleteSetting(WATCHDOG_CONFIG_KEY);
  return { ...DEFAULT_WATCHDOG_CONFIG, watchers: [] };
}

export function getWatchdogHeartbeats(): WatchdogHeartbeatStateMap {
  try {
    const raw = getSetting<WatchdogHeartbeatStateMap | null>(WATCHDOG_HEARTBEATS_KEY, null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: WatchdogHeartbeatStateMap = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!value || typeof value !== "object") continue;
      out[key] = {
        lastBeatAt: typeof value.lastBeatAt === "string" ? value.lastBeatAt : null,
        beats: Number.isFinite(value.beats) ? Number(value.beats) : 0,
        updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : null,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function setWatchdogHeartbeats(states: WatchdogHeartbeatStateMap): void {
  setSetting(WATCHDOG_HEARTBEATS_KEY, states);
}

export function clearWatchdogHeartbeats(): void {
  deleteSetting(WATCHDOG_HEARTBEATS_KEY);
}

/**
 * Записать heartbeat. Возвращает новое состояние ключа.
 * Вызывается воркером/CLI — это и есть «признак жизни» dead man's switch.
 */
export function recordWatchdogHeartbeat(key: string, now = new Date()): WatchdogHeartbeatState {
  const cleanKey = String(key ?? "").trim();
  if (!cleanKey || cleanKey.length > 120)
    throw new Error("PROD-23: key heartbeat должен быть непустым и ≤120 символов.");
  const all = getWatchdogHeartbeats();
  const previous = all[cleanKey] ?? { lastBeatAt: null, beats: 0, updatedAt: null };
  const state: WatchdogHeartbeatState = {
    lastBeatAt: now.toISOString(),
    beats: previous.beats + 1,
    updatedAt: now.toISOString(),
  };
  all[cleanKey] = state;
  setWatchdogHeartbeats(all);
  return state;
}

export interface WatchdogEvaluation {
  key: string;
  taskName: string | null;
  workspaceId: string | null;
  enabled: boolean;
  healthy: boolean;
  alertNeeded: boolean;
  missedHeartbeat: boolean;
  zeroItems: boolean;
  neverBeat: boolean;
  lastBeatAt: string | null;
  secondsSinceBeat: number | null;
  heartbeatTimeoutMinutes: number;
  zeroItemsWindowMinutes: number;
  windowStartISO: string;
  processedCount: number;
  minProcessedItems: number;
  reasons: string[];
  primaryReason: string | null;
}

/**
 * Чистая оценка одного наблюдаемого ключа. `processedCount` считается
 * вызывающим (из истории за окно), чтобы ядро оставалось детерминированным.
 */
export function evaluateWatchdog(input: {
  config: WatchdogConfig;
  watcher: WatchdogWatcher;
  state?: WatchdogHeartbeatState | null;
  processedCount: number;
  now: Date;
}): WatchdogEvaluation {
  const { config, watcher, processedCount, now } = input;
  const timeoutMs = config.heartbeatTimeoutMinutes * MINUTE_MS;
  const windowMs = config.zeroItemsWindowMinutes * MINUTE_MS;
  const windowStart = new Date(now.getTime() - windowMs);
  const lastBeatAt = input.state?.lastBeatAt ?? null;
  const lastBeatMs = lastBeatAt ? Date.parse(lastBeatAt) : Number.NaN;
  const neverBeat = !Number.isFinite(lastBeatMs);
  const secondsSinceBeat = neverBeat ? null : Math.max(0, (now.getTime() - lastBeatMs) / 1000);
  const missedHeartbeat = neverBeat || secondsSinceBeat === null || secondsSinceBeat * 1000 > timeoutMs;
  const zeroItems = !Number.isFinite(processedCount) || processedCount < config.minProcessedItems;
  const reasons: string[] = [];
  if (neverBeat) reasons.push(`heartbeat-never:${watcher.key}`);
  else if (missedHeartbeat) reasons.push(`heartbeat-missed:${watcher.key}`);
  if (zeroItems) reasons.push(`zero-items:${watcher.key}`);
  const watching = config.enabled && config.watchers.length > 0;
  const healthy = watching && !missedHeartbeat && !zeroItems;
  return {
    key: watcher.key,
    taskName: watcher.taskName ?? watcher.key,
    workspaceId: watcher.workspaceId ?? null,
    enabled: watching,
    healthy,
    alertNeeded: watching && !healthy,
    missedHeartbeat,
    zeroItems,
    neverBeat,
    lastBeatAt,
    secondsSinceBeat: secondsSinceBeat === null ? null : Math.round(secondsSinceBeat),
    heartbeatTimeoutMinutes: config.heartbeatTimeoutMinutes,
    zeroItemsWindowMinutes: config.zeroItemsWindowMinutes,
    windowStartISO: windowStart.toISOString(),
    processedCount: Number.isFinite(processedCount) ? processedCount : 0,
    minProcessedItems: config.minProcessedItems,
    reasons,
    // Причина нужна только для алерта; выключенный watchdog не тревожит.
    primaryReason: watching ? (reasons[0] ?? null) : null,
  };
}

export interface WatchdogReport {
  schemaVersion: typeof WATCHDOG_SCHEMA_VERSION;
  generatedAt: string;
  available: boolean;
  error: string | null;
  enabled: boolean;
  healthy: boolean;
  alertNeeded: boolean;
  primaryReasons: string[];
  config: Pick<WatchdogConfig, "enabled" | "heartbeatTimeoutMinutes" | "zeroItemsWindowMinutes" | "minProcessedItems">;
  watchers: WatchdogEvaluation[];
}

export interface WatchdogDeps {
  now?: () => Date;
  getConfig?: () => WatchdogConfig;
  getHeartbeats?: () => WatchdogHeartbeatStateMap;
  /** Сколько элементов обработано за окно [sinceISO, now]. */
  countProcessedItems?: (watcher: WatchdogWatcher, sinceISO: string, now: Date) => number;
}

/**
 * Сбор отчёта: fail-soft по каждому источнику, без сети. Ошибка одного
 * наблюдателя не ломает остальных и не вызывает алерт (неизвестное ≠ провал).
 */
export function buildWatchdogReport(deps: WatchdogDeps = {}): WatchdogReport {
  const now = (deps.now ?? (() => new Date()))();
  const getConfig = deps.getConfig ?? getWatchdogConfig;
  const getHeartbeats = deps.getHeartbeats ?? getWatchdogHeartbeats;
  const count = deps.countProcessedItems ?? (() => 0);
  let config: WatchdogConfig;
  let states: WatchdogHeartbeatStateMap;
  try {
    config = getConfig();
    states = getHeartbeats();
  } catch (err) {
    return {
      schemaVersion: WATCHDOG_SCHEMA_VERSION,
      generatedAt: now.toISOString(),
      available: false,
      error: err instanceof Error ? err.message : String(err),
      enabled: false,
      healthy: true,
      alertNeeded: false,
      primaryReasons: [],
      config: {
        enabled: false,
        heartbeatTimeoutMinutes: DEFAULT_HEARTBEAT_TIMEOUT_MINUTES,
        zeroItemsWindowMinutes: DEFAULT_ZERO_ITEMS_WINDOW_MINUTES,
        minProcessedItems: 1,
      },
      watchers: [],
    };
  }
  const watchers = config.watchers.map((watcher) => {
    try {
      const sinceISO = new Date(now.getTime() - config.zeroItemsWindowMinutes * MINUTE_MS).toISOString();
      return evaluateWatchdog({
        config,
        watcher,
        state: states[watcher.key] ?? null,
        processedCount: count(watcher, sinceISO, now),
        now,
      });
    } catch (err) {
      // Неизвестное состояние не превращается в «сердце остановилось».
      return evaluateWatchdog({
        config: { ...config, enabled: false },
        watcher,
        state: states[watcher.key] ?? null,
        processedCount: 0,
        now,
      });
    }
  });
  const alertNeeded = watchers.some((w) => w.alertNeeded);
  return {
    schemaVersion: WATCHDOG_SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    available: true,
    error: null,
    enabled: config.enabled && config.watchers.length > 0,
    healthy: config.enabled && config.watchers.length > 0 ? watchers.every((w) => w.healthy) : true,
    alertNeeded,
    primaryReasons: watchers
      .filter((w) => w.alertNeeded)
      .map((w) => w.primaryReason!)
      .filter(Boolean),
    config: {
      enabled: config.enabled,
      heartbeatTimeoutMinutes: config.heartbeatTimeoutMinutes,
      zeroItemsWindowMinutes: config.zeroItemsWindowMinutes,
      minProcessedItems: config.minProcessedItems,
    },
    watchers,
  };
}

/** Реальные зависимости: история завершённых запусков как счётчик элементов. */
export function createWatchdogEnvironment(): WatchdogDeps {
  return {
    now: () => new Date(),
    getConfig: getWatchdogConfig,
    getHeartbeats: getWatchdogHeartbeats,
    countProcessedItems: (watcher, sinceISO) => {
      const records = getHistory(watcher.taskName ?? watcher.key, 10000);
      return records.filter((record) => {
        const at = record.finishedAt ?? record.startedAt;
        if (!at || Date.parse(at) < Date.parse(sinceISO)) return false;
        if (watcher.workspaceId && record.workspaceId !== watcher.workspaceId) return false;
        // Любой завершённый запуск — обработанный элемент; running не считаем.
        return record.status !== "running";
      }).length;
    },
  };
}
