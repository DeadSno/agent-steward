import { getDb } from "./index.js";
import type { TaskStatus } from "../history.js";

/**
 * Агрегированные метрики по задачам.
 *
 * Помимо обычных задач в таблице могут лежать служебные строки:
 *  - `__global__` — вызовы старого appendMetric() без имени задачи;
 *  - `__legacy__` — «хвост» metrics.json, не попавший в историю (она хранила
 *    только 200 записей).
 * Такие строки не показываются в списке задач, но входят в общие итоги.
 */

export interface TaskMetricsRow {
  taskName: string;
  total: number;
  success: number;
  error: number;
  /** Частичные выполнения: ответ получен, но post-flight/quality gate не прошёл. */
  partial: number;
  tokens: number;
  costUsd: number;
}

export interface MetricsTotals {
  total: number;
  success: number;
  /** Реальные отказы (error/timeout/неизвестный статус) без прерванных и пропусков. */
  error: number;
  /** Пропуски (status=skipped) — не падения. */
  skipped: number;
  /** Прерванные crash recovery (error с текстом «Прервано …»). */
  interrupted: number;
  partial: number;
  tokens: number;
  costUsd: number;
  /** CR-14: записи с известной стоимостью (cost_usd IS NOT NULL, включая 0). */
  costKnownRecords: number;
  /** CR-14: записи с токенами >0 при неизвестной стоимости (cost_usd IS NULL). */
  costUnknownRecords: number;
  /**
   * CR-14: записи без известных стоимости и токенов (cost_usd IS NULL и
   * tokens пусто/0). Вместе с двумя бакетами выше суммируется в total.
   */
  tokensUnknownRecords: number;
}

const GLOBAL_TASK = "__global__";
export const LEGACY_METRICS_TASK = "__legacy__";

export function isInternalTaskName(taskName: string): boolean {
  return taskName.startsWith("__");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rowToMetrics(input: unknown): TaskMetricsRow {
  if (!isRecord(input)) {
    throw new Error("Некорректная строка метрик");
  }
  const row = input;
  return {
    taskName: String(row.task_name),
    total: Number(row.total) || 0,
    success: Number(row.success) || 0,
    error: Number(row.error) || 0,
    partial: Number(row.partial) || 0,
    tokens: Number(row.total_tokens) || 0,
    costUsd: Number(row.total_cost) || 0,
  };
}

/** Инкремент метрик без собственной транзакции (для использования внутри recordRun). */
export function incrementMetricsUnsafe(taskName: string, status: TaskStatus, tokens = 0, costUsd = 0): void {
  // error — только ошибки и таймауты; partial и skipped хранятся отдельно
  // (skipped увеличивает только total: запуск не расходовал токены и не завершился).
  const success = status === "success" ? 1 : 0;
  const partial = status === "partial" ? 1 : 0;
  const error = status === "error" || status === "timeout" ? 1 : 0;
  const safeTokens = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
  const safeCost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;

  getDb()
    .prepare(
      `INSERT INTO metrics (task_name, total, success, error, partial, total_tokens, total_cost)
       VALUES (?, 1, ?, ?, ?, ?, ?)
       ON CONFLICT(task_name) DO UPDATE SET
         total = total + 1,
         success = success + excluded.success,
         error = error + excluded.error,
         partial = partial + excluded.partial,
         total_tokens = total_tokens + excluded.total_tokens,
         total_cost = total_cost + excluded.total_cost`,
    )
    .run(taskName, success, error, partial, safeTokens, safeCost);
}

/** Атомарно увеличивает счётчики задачи: +1 запуск, +1 success/error, токены, стоимость. */
export function incrementMetrics(taskName: string, status: TaskStatus, tokens?: number, costUsd?: number): void {
  incrementMetricsUnsafe(taskName, status, tokens, costUsd);
}

/** Метрики одной задачи (нули, если задача ещё не запускалась). */
export function getMetrics(taskName: string): TaskMetricsRow {
  const row: unknown = getDb().prepare("SELECT * FROM metrics WHERE lower(task_name) = lower(?) LIMIT 1").get(taskName);
  if (!row) {
    return { taskName, total: 0, success: 0, error: 0, partial: 0, tokens: 0, costUsd: 0 };
  }
  return rowToMetrics(row);
}

/** Метрики всех реальных задач (служебные строки исключены). */
export function getAllMetrics(includeInternal = false): TaskMetricsRow[] {
  const rows: unknown[] = getDb().prepare("SELECT * FROM metrics ORDER BY task_name COLLATE NOCASE ASC").all();
  return rows.map(rowToMetrics).filter((row) => includeInternal || !isInternalTaskName(row.taskName));
}

/**
 * TI-12: lifetime-rollup строк, удалённых ретеншном из history.
 *
 * pruneHistory() в той же транзакции переносит агрегаты удаляемых записей
 * (missed-only выборка getTotals: не running, без служебных `__*`) сюда, и
 * getTotals() добавляет их к сохранённой истории. Итоги поэтому lifetime:
 * очистка истории их не уменьшает, а interrupted из crash recovery (QA-P1.1)
 * не теряется — в отличие от чистого чтения таблицы metrics, где таких
 * запусков никогда не было.
 */
export function getLifetimeRollup(): MetricsTotals {
  const zeros: MetricsTotals = {
    total: 0,
    success: 0,
    error: 0,
    skipped: 0,
    interrupted: 0,
    partial: 0,
    tokens: 0,
    costUsd: 0,
    costKnownRecords: 0,
    costUnknownRecords: 0,
    tokensUnknownRecords: 0,
  };
  try {
    const row: unknown = getDb()
      .prepare(
        `SELECT total, success, error, partial, skipped, interrupted, tokens, cost_usd,
                cost_known_records, cost_unknown_records, tokens_unknown_records
           FROM lifetime_rollup WHERE id = 1`,
      )
      .get();
    if (!isRecord(row)) return zeros;
    return {
      total: Number(row.total) || 0,
      success: Number(row.success) || 0,
      error: Number(row.error) || 0,
      skipped: Number(row.skipped) || 0,
      interrupted: Number(row.interrupted) || 0,
      partial: Number(row.partial) || 0,
      tokens: Number(row.tokens) || 0,
      costUsd: Number(row.cost_usd) || 0,
      costKnownRecords: Number(row.cost_known_records) || 0,
      costUnknownRecords: Number(row.cost_unknown_records) || 0,
      tokensUnknownRecords: Number(row.tokens_unknown_records) || 0,
    };
  } catch {
    // Таблица lifetime_rollup отсутствует в БД, созданной до TI-12 без
    // повторного applySchema: rollup пуст по определению.
    return zeros;
  }
}

function nonNegInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function nonNegCost(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Добавляет агрегаты удаляемых записей в lifetime-rollup (вызывается из
 * pruneHistory внутри той же транзакции, что и DELETE).
 */
export function addLifetimeRollup(agg: MetricsTotals): void {
  getDb()
    .prepare(
      `INSERT INTO lifetime_rollup
         (id, total, success, error, partial, skipped, interrupted, tokens, cost_usd,
          cost_known_records, cost_unknown_records, tokens_unknown_records)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         total = total + excluded.total,
         success = success + excluded.success,
         error = error + excluded.error,
         partial = partial + excluded.partial,
         skipped = skipped + excluded.skipped,
         interrupted = interrupted + excluded.interrupted,
         tokens = tokens + excluded.tokens,
         cost_usd = cost_usd + excluded.cost_usd,
         cost_known_records = cost_known_records + excluded.cost_known_records,
         cost_unknown_records = cost_unknown_records + excluded.cost_unknown_records,
         tokens_unknown_records = tokens_unknown_records + excluded.tokens_unknown_records`,
    )
    .run(
      nonNegInt(agg.total),
      nonNegInt(agg.success),
      nonNegInt(agg.error),
      nonNegInt(agg.partial),
      nonNegInt(agg.skipped),
      nonNegInt(agg.interrupted),
      nonNegInt(agg.tokens),
      nonNegCost(agg.costUsd),
      nonNegInt(agg.costKnownRecords),
      nonNegInt(agg.costUnknownRecords),
      nonNegInt(agg.tokensUnknownRecords),
    );
}

/**
 * Суммарные lifetime-метрики (QA-P1.1 + TI-12).
 *
 * Раньше итоги брались из таблицы metrics. Но crash recovery помечает
 * незавершённые запуски прямо в history (UPDATE ... status='error') без
 * инкремента metrics, поэтому get_metrics расходился с analytics и
 * self_analysis на число прерванных запусков. Поэтому база выборки —
 * history: success/partial явные, всё остальное (error/timeout/skipped) —
 * error, running не участвует. С TI-12 к сохранённой истории добавляется
 * lifetime-rollup удалённых ретеншном строк, иначе prune молча уменьшал
 * итоги вопреки обещанию retention.ts.
 *
 * Примечание: поточечные метрики	getMetrics()/getAllMetrics() остаются
 * таблицей metrics — там хранится в том числе legacy-хвост без истории.
 */
export function getTotals(includeInternal = false): MetricsTotals {
  // PL-37: служебные задачи (__*), используемые тестами/пробами, не должны
  // попадать в агрегированные метрики — getAllMetrics их уже фильтрует.
  const internalFilter = includeInternal ? "" : "AND task_name NOT LIKE '\\_\\_%' ESCAPE '\\'";
  const row: unknown = getDb()
    .prepare(
      `SELECT
         COUNT(*) AS total,
         COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS success,
         COALESCE(SUM(CASE WHEN status = 'partial' THEN 1 ELSE 0 END), 0) AS partial,
         COALESCE(SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END), 0) AS skipped,
          COALESCE(SUM(CASE WHEN status NOT IN ('success', 'partial', 'running', 'skipped')
                             AND COALESCE(error, '') NOT LIKE '%Прервано%' THEN 1 ELSE 0 END), 0) AS error,
          COALESCE(SUM(CASE WHEN status NOT IN ('success', 'partial', 'running', 'skipped')
                             AND COALESCE(error, '') LIKE '%Прервано%' THEN 1 ELSE 0 END), 0) AS interrupted,
         COALESCE(SUM(CASE WHEN tokens > 0 THEN CAST(tokens AS INTEGER) ELSE 0 END), 0) AS tokens,
         COALESCE(SUM(CASE WHEN cost_usd > 0 THEN cost_usd ELSE 0 END), 0) AS cost_usd,
         COALESCE(SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS cost_known_records,
         COALESCE(SUM(CASE WHEN cost_usd IS NULL AND tokens > 0 THEN 1 ELSE 0 END), 0) AS cost_unknown_records,
         COALESCE(SUM(CASE WHEN cost_usd IS NULL AND (tokens IS NULL OR tokens <= 0) THEN 1 ELSE 0 END), 0) AS tokens_unknown_records
       FROM history
       WHERE status <> 'running' ${internalFilter}`,
    )
    .get();
  const totals = isRecord(row) ? row : undefined;
  const result: MetricsTotals = {
    total: Number(totals?.total) || 0,
    success: Number(totals?.success) || 0,
    error: Number(totals?.error) || 0,
    skipped: Number(totals?.skipped) || 0,
    interrupted: Number(totals?.interrupted) || 0,
    partial: Number(totals?.partial) || 0,
    tokens: Number(totals?.tokens) || 0,
    costUsd: Number(totals?.cost_usd) || 0,
    costKnownRecords: Number(totals?.cost_known_records) || 0,
    costUnknownRecords: Number(totals?.cost_unknown_records) || 0,
    tokensUnknownRecords: Number(totals?.tokens_unknown_records) || 0,
  };
  // TI-12: lifetime = сохранённая history + rollup удалённых строк. Rollup
  // по построению учитывает только неслужебные записи, поэтому добавляется
  // лишь в дефолтную (без internal) выборку.
  if (!includeInternal) {
    const rollup = getLifetimeRollup();
    result.total += rollup.total;
    result.success += rollup.success;
    result.error += rollup.error;
    result.skipped += rollup.skipped;
    result.interrupted += rollup.interrupted;
    result.partial += rollup.partial;
    result.tokens += rollup.tokens;
    result.costUsd += rollup.costUsd;
    result.costKnownRecords += rollup.costKnownRecords;
    result.costUnknownRecords += rollup.costUnknownRecords;
    result.tokensUnknownRecords += rollup.tokensUnknownRecords;
  }
  return result;
}

/**
 * IM-7 / D08: одна строка дневной агрегации из SQL-группировки history.
 * `date` — UTC-день (`substr(started_at,1,10)`), остальные поля — счётчики.
 */
export interface DailyMetricsRow {
  date: string;
  total: number;
  success: number;
  error: number;
  partial: number;
  skipped: number;
  /** QA-FULL-03: прерванные запуски считаются отдельно от ошибок. */
  interrupted: number;
  tokens: number;
  costUsd: number;
  /** QA-HYB-8: записи дня с токенами >0 при cost_usd IS NULL (цена неизвестна, не $0). */
  costUnknown: number;
  avgDurationMs: number;
}

function isDailyRow(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Дневные метрики за последние `days` дней — без загрузки всей истории в память.
 *
 * Группировка делается внутри SQLite по индексу `idx_history_started_at`;
 * служебные задачи (`__*`) и незавершённые (`running`) исключаются так же,
 * как в `getTotals()`, чтобы дневные срезы совпадали с общими итогами.
 */
export function getDailyMetrics(days = 14, now = new Date()): DailyMetricsRow[] {
  const windowDays = Math.min(366, Math.max(1, Math.floor(Number(days) || 14)));
  const since = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - windowDays + 1),
  ).toISOString();
  const rows: unknown[] = getDb()
    .prepare(
      `SELECT
         substr(started_at, 1, 10) AS day,
         COUNT(*) AS total,
         COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS success,
         COALESCE(SUM(CASE WHEN status = 'partial' THEN 1 ELSE 0 END), 0) AS partial,
         COALESCE(SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END), 0) AS skipped,
         COALESCE(SUM(CASE WHEN status = 'interrupted'
                             OR (status NOT IN ('success', 'partial', 'running', 'skipped')
                                 AND COALESCE(error, '') LIKE '%Прервано%')
                            THEN 1 ELSE 0 END), 0) AS interrupted,
         COALESCE(SUM(CASE WHEN status NOT IN ('success', 'partial', 'running', 'skipped', 'interrupted')
                            AND COALESCE(error, '') NOT LIKE '%Прервано%'
                            THEN 1 ELSE 0 END), 0) AS error,
         COALESCE(SUM(CASE WHEN tokens > 0 THEN CAST(tokens AS INTEGER) ELSE 0 END), 0) AS tokens,
         COALESCE(SUM(CASE WHEN cost_usd > 0 THEN cost_usd ELSE 0 END), 0) AS cost_usd,
         COALESCE(SUM(CASE WHEN cost_usd IS NULL AND tokens > 0 THEN 1 ELSE 0 END), 0) AS cost_unknown,
         COALESCE(AVG(CASE WHEN duration_ms > 0 THEN duration_ms END), 0) AS avg_duration_ms
       FROM history
       WHERE started_at >= ?
         AND status <> 'running'
         AND task_name NOT LIKE '\\_\\_%' ESCAPE '\\'
       GROUP BY day
       ORDER BY day ASC`,
    )
    .all(since);
  return rows.filter(isDailyRow).map((row) => ({
    date: String(row.day),
    total: Number(row.total) || 0,
    success: Number(row.success) || 0,
    error: Number(row.error) || 0,
    partial: Number(row.partial) || 0,
    skipped: Number(row.skipped) || 0,
    interrupted: Number(row.interrupted) || 0,
    tokens: Number(row.tokens) || 0,
    costUsd: Number(row.cost_usd) || 0,
    costUnknown: Number(row.cost_unknown) || 0,
    avgDurationMs: Math.round(Number(row.avg_duration_ms) || 0),
  }));
}

/** Старый appendMetric(status) без имени задачи. */
export function incrementGlobalMetrics(status: TaskStatus): void {
  incrementMetricsUnsafe(GLOBAL_TASK, status);
}

/** Прямая запись строки метрик — используется миграцией. */
export function upsertMetricsRow(row: TaskMetricsRow): void {
  getDb()
    .prepare(
      `INSERT INTO metrics (task_name, total, success, error, partial, total_tokens, total_cost)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_name) DO UPDATE SET
         total = excluded.total,
         success = excluded.success,
         error = excluded.error,
         partial = excluded.partial,
         total_tokens = excluded.total_tokens,
         total_cost = excluded.total_cost`,
    )
    .run(
      row.taskName,
      Math.max(0, Math.floor(row.total)),
      Math.max(0, Math.floor(row.success)),
      Math.max(0, Math.floor(row.error)),
      Math.max(0, Math.floor(row.partial)),
      Math.max(0, Math.floor(row.tokens)),
      Math.max(0, row.costUsd),
    );
}
