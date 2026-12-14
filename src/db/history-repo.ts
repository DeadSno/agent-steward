import { getDb, withTransaction } from "./index.js";
import { findRunByMetadata, finishRun as runsFinishRun } from "./runs-repo.js";
import { addLifetimeRollup, incrementMetricsUnsafe, type MetricsTotals } from "./metrics-repo.js";
import { appendStructuredLog } from "../core/structured-log.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { LOG_DIR, LOCK_DIR, sanitizeName } from "../types.js";
import type { TaskStatus } from "../history.js";

/**
 * История запусков.
 *
 * completed-запись пишется одной транзакцией вместе с инкрементом метрик.
 * Незавершённые запуски (finished_at IS NULL) при старте помечаются как error
 * в crash recovery.
 */

export type HistoryStatus = TaskStatus | "running";

/**
 * QA-P1.5: прочерк и пустая строка — не текст ошибки, а маркер «нет данных».
 * PowerShell-обёртка исторически передавала "-" для успешных запусков, и он
 * попадал в history и структурированные логи как сообщение об ошибке.
 * Нормализуем и при записи, и при чтении (легаси-записи уже есть в БД).
 */
export function normalizeErrorText(error: string | null | undefined): string | null {
  if (error == null) return null;
  const trimmed = String(error).trim();
  return !trimmed || trimmed === "-" ? null : trimmed;
}

export interface StoredHistoryRecord {
  id?: number;
  taskName: string;
  status: HistoryStatus;
  startedAt: string;
  finishedAt?: string | null;
  durationMs?: number | null;
  /** ST-129.7: длительность quality gate, мс. */
  gateDurationMs?: number | null;
  error?: string | null;
  nextTask?: string | null;
  tokens?: number;
  costUsd?: number;
  model?: string;
  preFlightStatus?: "success" | "error" | "skipped";
  postFlightStatus?: "success" | "error" | "skipped";
  workspaceId?: string | null;
  allowedTools?: string[] | null;
  deniedTools?: string[] | null;
  /** Владелец незавершённого запуска (схема v8). */
  ownerPid?: number | null;
  ownerHost?: string | null;
  ownerStartedAt?: string | null;
}

/** Поля, которые пишутся в history при завершении запуска. */
export interface RunResult {
  taskName: string;
  status: TaskStatus;
  startedAt: string;
  durationMs: number;
  error?: string | null;
  nextTask?: string | null;
  tokens?: number;
  costUsd?: number;
  model?: string;
  preFlightStatus?: "success" | "error" | "skipped";
  postFlightStatus?: "success" | "error" | "skipped";
  finishedAt?: string;
}

/**
 * QA-A2-T3: сырая строка таблицы history на границе `node:sqlite`.
 *
 * `SqliteStatement.get()/all()` в src/db/index.ts объявлены как `any`/`any[]`
 * (модуль грузится через createRequire без статических типов). Это граница БД:
 * сужаем `unknown` к доменному типу строки здесь и не пускаем `any` дальше.
 * Типы полей соответствуют схеме: TEXT → string|null, INTEGER/REAL →
 * number|bigint|null. Приведение не меняет поведение — 기존ные String()/Number()/
 * JSON.parse() в rowToRecord остаются без изменений.
 */
interface HistoryRow {
  id: number | bigint;
  task_name: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | bigint | null;
  gate_duration_ms: number | bigint | null;
  error: string | null;
  tokens: number | bigint | null;
  cost_usd: number | null;
  model: string | null;
  pre_flight_status: string | null;
  post_flight_status: string | null;
  next_task: string | null;
  workspace_id: string | null;
  allowed_tools: string | null;
  denied_tools: string | null;
  owner_pid: number | bigint | null;
  owner_host: string | null;
  owner_started_at: string | null;
}

function rowToRecord(row: HistoryRow): StoredHistoryRecord {
  const status = String(row.status) as HistoryStatus;
  return {
    id: Number(row.id),
    taskName: String(row.task_name),
    status,
    startedAt: String(row.started_at),
    finishedAt: row.finished_at == null ? null : String(row.finished_at),
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    gateDurationMs: row.gate_duration_ms == null ? null : Number(row.gate_duration_ms),
    error: normalizeErrorText(row.error == null ? null : String(row.error)),
    nextTask: row.next_task == null ? null : String(row.next_task),
    tokens: row.tokens == null ? undefined : Number(row.tokens),
    costUsd: row.cost_usd == null ? undefined : Number(row.cost_usd),
    model: row.model == null ? undefined : String(row.model),
    preFlightStatus:
      row.pre_flight_status == null ? undefined : (String(row.pre_flight_status) as "success" | "error" | "skipped"),
    postFlightStatus:
      row.post_flight_status == null ? undefined : (String(row.post_flight_status) as "success" | "error" | "skipped"),
    workspaceId: row.workspace_id == null ? null : String(row.workspace_id),
    // QA-A2-T3: JSON.parse возвращает any — сужаем к доменному типу без as any.
    allowedTools: row.allowed_tools == null ? null : (JSON.parse(String(row.allowed_tools)) as string[]),
    deniedTools: row.denied_tools == null ? null : (JSON.parse(String(row.denied_tools)) as string[]),
    ownerPid: row.owner_pid == null ? null : Number(row.owner_pid),
    ownerHost: row.owner_host == null ? null : String(row.owner_host),
    ownerStartedAt: row.owner_started_at == null ? null : String(row.owner_started_at),
  };
}

const INSERT_SQL = `INSERT INTO history (
  task_name, status, started_at, finished_at, duration_ms, gate_duration_ms, error,
  tokens, cost_usd, model, pre_flight_status, post_flight_status, next_task,
  workspace_id, allowed_tools, denied_tools, owner_pid, owner_host, owner_started_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function lastId(result: { lastInsertRowid: number | bigint }): number {
  return Number(result.lastInsertRowid) || 0;
}

/** Вставляет запись истории без инкремента метрик (совместимость с appendHistory). */
export function insertHistory(record: StoredHistoryRecord): number {
  const result = getDb()
    .prepare(INSERT_SQL)
    .run(
      record.taskName,
      record.status,
      record.startedAt,
      record.finishedAt ?? null,
      record.durationMs ?? null,
      record.gateDurationMs ?? null,
      normalizeErrorText(record.error),
      record.tokens ?? null,
      record.costUsd ?? null,
      record.model ?? null,
      record.preFlightStatus ?? null,
      record.postFlightStatus ?? null,
      record.nextTask ?? null,
      record.workspaceId ?? null,
      record.allowedTools == null ? null : JSON.stringify(record.allowedTools),
      record.deniedTools == null ? null : JSON.stringify(record.deniedTools),
      record.ownerPid ?? null,
      record.ownerHost ?? null,
      record.ownerStartedAt ?? null,
    );
  return lastId(result);
}

/** Начало запуска: строка с finished_at = NULL (переживёт сбой процесса). */
export function startRun(
  taskName: string,
  startedAt = new Date().toISOString(),
  workspaceId?: string | null,
  allowedTools?: string[] | null,
  deniedTools?: string[] | null,
  owner?: { pid?: number | null; host?: string | null; startedAt?: string | null },
  model?: string | null,
): number {
  const id = insertHistory({
    taskName,
    status: "running",
    startedAt,
    finishedAt: null,
    workspaceId,
    allowedTools,
    deniedTools,
    model: model ?? undefined,
    ownerPid: owner?.pid ?? null,
    ownerHost: owner?.host ?? null,
    ownerStartedAt: owner?.startedAt ?? null,
  });
  appendStructuredLog({
    event: "run.started",
    runId: id,
    task: taskName,
    status: "running",
    startedAt,
    workspaceId: workspaceId ?? null,
    source: "startRun",
  });
  return id;
}

/**
 * Завершает ранее начатый запуск и инкрементирует метрики.
 * Возвращает false, если запись уже завершена/не найдена (защита от двойного учёта).
 */
export function finishRun(
  id: number,
  status: TaskStatus,
  durationMs: number,
  error?: string | null,
  nextTask?: string | null,
  tokens?: number,
  costUsd?: number,
  model?: string,
  preFlightStatus?: "success" | "error" | "skipped",
  postFlightStatus?: "success" | "error" | "skipped",
  gateDurationMs?: number | null,
): boolean {
  const safeDuration = Number.isFinite(durationMs) ? Math.max(0, Math.floor(durationMs)) : 0;
  const safeGateDuration =
    gateDurationMs != null && Number.isFinite(gateDurationMs) ? Math.max(0, Math.floor(gateDurationMs)) : null;
  const finishedAt = new Date().toISOString();
  const cleanError = normalizeErrorText(error);
  let completed: { taskName: string; startedAt: string } | null = null;

  const ok = withTransaction(() => {
    const instance = getDb();
    // QA-A2-T3: граница node:sqlite — get() возвращает any, сужаем к доменному типу.
    const row = instance.prepare("SELECT finished_at, model FROM history WHERE id = ?").get(id) as unknown as
      Pick<HistoryRow, "finished_at" | "model"> | undefined;
    if (!row || row.finished_at != null) return false;
    // ST-107.3: модель могла быть записана при старте (definition.model). Реапер
    // и другие пути без явной модели не должны стирать её из истории.
    const effectiveModel = model ?? row.model ?? null;

    instance
      .prepare(
        `UPDATE history SET
           status = ?, finished_at = ?, duration_ms = ?, gate_duration_ms = ?, error = ?, next_task = ?,
           tokens = ?, cost_usd = ?, model = ?,
           pre_flight_status = ?, post_flight_status = ?
         WHERE id = ?`,
      )
      .run(
        status,
        finishedAt,
        safeDuration,
        safeGateDuration,
        cleanError,
        nextTask ?? null,
        tokens ?? null,
        costUsd ?? null,
        effectiveModel,
        preFlightStatus ?? null,
        postFlightStatus ?? null,
        id,
      );

    const taskRow = instance
      .prepare("SELECT task_name, started_at FROM history WHERE id = ?")
      .get(id) as unknown as Pick<HistoryRow, "task_name" | "started_at">;
    incrementMetricsUnsafe(String(taskRow.task_name), status, tokens, costUsd);
    completed = {
      taskName: String(taskRow.task_name),
      startedAt: String(taskRow.started_at),
    };
    return true;
  });

  if (ok && completed) {
    const done = completed as { taskName: string; startedAt: string };
    appendStructuredLog({
      event: "run.finished",
      runId: id,
      task: done.taskName,
      status,
      startedAt: done.startedAt,
      finishedAt,
      durationMs: safeDuration,
      gateDurationMs: safeGateDuration,
      error: cleanError,
      nextTask: nextTask ?? null,
      tokens,
      costUsd,
      model,
      preFlightStatus,
      postFlightStatus,
    });
  }
  return ok;
}

/**
 * Записывает завершённый запуск: history + metrics в одной транзакции.
 * Заменяет старый recordTaskRun/recordRun.
 */
export function recordRun(
  taskName: string,
  status: TaskStatus,
  startedAt: string,
  durationMs: number,
  error?: string | null,
  nextTask?: string | null,
  tokens?: number,
  costUsd?: number,
  model?: string,
  preFlightStatus?: "success" | "error" | "skipped",
  postFlightStatus?: "success" | "error" | "skipped",
  finishedAt = new Date().toISOString(),
  workspaceId?: string | null,
  allowedTools?: string[] | null,
  deniedTools?: string[] | null,
  gateDurationMs?: number | null,
): number {
  const safeDuration = Math.max(0, Math.floor(Number(durationMs) || 0));
  const safeGateDuration = Number.isFinite(gateDurationMs) ? Math.max(0, Math.floor(gateDurationMs!)) : null;
  const cleanError = normalizeErrorText(error);
  const id = withTransaction(() => {
    const result = getDb()
      .prepare(INSERT_SQL)
      .run(
        taskName,
        status,
        startedAt,
        finishedAt,
        safeDuration,
        safeGateDuration,
        cleanError,
        tokens ?? null,
        costUsd ?? null,
        model ?? null,
        preFlightStatus ?? null,
        postFlightStatus ?? null,
        nextTask ?? null,
        workspaceId ?? null,
        allowedTools == null ? null : JSON.stringify(allowedTools),
        deniedTools == null ? null : JSON.stringify(deniedTools),
        // owner-колонки относятся только к незавершённым запускам (startRun).
        null,
        null,
        null,
      );
    incrementMetricsUnsafe(taskName, status, tokens, costUsd);
    return lastId(result);
  });

  appendStructuredLog({
    event: "run.finished",
    runId: id,
    task: taskName,
    status,
    startedAt,
    finishedAt,
    durationMs: safeDuration,
    gateDurationMs: safeGateDuration,
    error: cleanError,
    nextTask: nextTask ?? null,
    tokens,
    costUsd,
    model,
    workspaceId: workspaceId ?? null,
    preFlightStatus,
    postFlightStatus,
  });
  return id;
}

/**
 * QA-HIST-PAGE: общий фильтр для getHistory/countHistoryFiltered, чтобы
 * `count` и страница всегда считались по одному и тому же набору строк.
 * `running` здесь означает пустое множество — как и в getHistory раньше.
 */
function buildHistoryFilter(
  taskName?: string | null,
  status?: string | null,
  skipReason?: string | null,
): { where: string; params: (string | number)[]; empty: boolean } {
  const clauses: string[] = [];
  // QA-A2-T3: параметры привязки — только string/number (domain type вместо any[]).
  const params: (string | number)[] = [];
  // QA-FULL-06: причина пропуска PL-121 хранится в error записи со
  // status='skipped'. Отдельного столбца нет — фильтруем по подстроке.
  const skipReasonFilter = skipReason?.trim();
  if (skipReasonFilter) {
    clauses.push("lower(status) = 'skipped' AND lower(error) LIKE lower(?)");
    params.push(`%${skipReasonFilter}%`);
  }
  if (taskName) {
    clauses.push("lower(task_name) = lower(?)");
    params.push(taskName);
  }
  if (status) {
    const normalizedStatus = status.trim().toLowerCase();
    // loadHistory() отдаёт незавершённые записи (running) как error — сохраняем
    // это поведение и при фильтрации на уровне SQLite.
    if (normalizedStatus === "running") {
      return { where: "", params, empty: true };
    }
    if (normalizedStatus === "error") {
      clauses.push("lower(status) IN ('error', 'running')");
    } else {
      clauses.push("lower(status) = lower(?)");
      params.push(normalizedStatus);
    }
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  return { where, params, empty: false };
}

/** Полное число записей под тем же фильтром — для hasMore/truncated. */
export function countHistoryFiltered(
  taskName?: string | null,
  status?: string | null,
  skipReason?: string | null,
): number {
  const filter = buildHistoryFilter(taskName, status, skipReason);
  if (filter.empty) return 0;
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS count FROM history${filter.where}`)
    .get(...filter.params) as unknown as { count: unknown } | undefined;
  return Number(row?.count) || 0;
}

/** История запусков (новые сверху). Без taskName — по всем задачам. */
export function getHistory(
  taskName?: string | null,
  limit = 200,
  status?: string | null,
  offset = 0,
  skipReason?: string | null,
): StoredHistoryRecord[] {
  const safeLimit = Math.max(1, Math.min(100000, Math.floor(limit) || 1));
  const safeOffset = Math.max(0, Math.floor(offset) || 0);
  const filter = buildHistoryFilter(taskName, status, skipReason);
  if (filter.empty) return [];
  const params = [...filter.params, safeLimit, safeOffset];
  const rows = getDb()
    .prepare(
      `SELECT * FROM history${filter.where}
       ORDER BY started_at DESC, id DESC
       LIMIT ? OFFSET ?`,
    )
    // QA-A2-T3: граница node:sqlite — all() возвращает any[], сужаем к HistoryRow[].
    .all(...params) as unknown as HistoryRow[];
  return rows.map(rowToRecord);
}

/**
 * История для проверки бюджетов: записи, учётный момент которых
 * (`finished_at`, при отсутствии `started_at`) не раньше `periodStart`.
 *
 * В отличие от `getHistorySince()` учитывает запуски, начатые в предыдущем
 * периоде, но завершённые в текущем — именно по ним считается расход в
 * `src/core/budget.ts`. Лимит 100000 совпадает с максимумом `getHistory`.
 */
export function getHistoryForBudget(periodStart: string, limit = 100000): StoredHistoryRecord[] {
  const safeLimit = Math.max(1, Math.min(100000, Math.floor(limit) || 1));
  const rows = getDb()
    .prepare(
      `SELECT * FROM history
       WHERE COALESCE(finished_at, started_at) >= ?
       ORDER BY started_at DESC, id DESC
       LIMIT ?`,
    )
    .all(periodStart, safeLimit) as unknown as HistoryRow[];
  return rows.map(rowToRecord);
}

/**
 * Последняя запись по каждой задаче (P2-29).
 *
 * DAG-зависимости нельзя проверять по «последним N записям»: на частой задаче
 * успех зависимости вымывается из окна, и зависимая задача не стартует.
 * Здесь SQL сам выбирает по одной самой свежей записи на задачу.
 */
export function getLatestHistoryByTask(limit = 5000): StoredHistoryRecord[] {
  const safeLimit = Math.max(1, Math.min(100000, Math.floor(limit) || 1));
  const rows = getDb()
    .prepare(
      `SELECT * FROM history
       WHERE id IN (
         SELECT MAX(id) FROM history GROUP BY lower(task_name)
       )
       ORDER BY started_at DESC, id DESC
       LIMIT ?`,
    )
    .all(safeLimit) as unknown as HistoryRow[];
  return rows.map(rowToRecord);
}

/**
 * История для аналитики за окно `days` дней: все запуски, которые могут
 * попасть в период по времени начала. Окно на один день шире запрашиваемого,
 * чтобы полностью покрыть самый ранний UTC-день (buildAnalytics всё равно
 * отфильтрует лишнее по дате). Лимит 100000 снимает потолок в 20000 записей,
 * из-за которого отчёты за 365 дней молча недосчитывали запуски и расход.
 */
export function getHistoryForAnalytics(
  days: number,
  now: Date = new Date(),
  includeInternal = false,
): StoredHistoryRecord[] {
  const safeDays = Math.max(1, Math.min(365, Math.floor(days) || 1));
  const since = new Date(now.getTime() - (safeDays + 1) * 24 * 60 * 60 * 1000);
  const records = getHistorySince(since.toISOString(), 100000);
  // PL-37: служебные задачи (__*) — артефакты тестов/проб, не пользовательская аналитика.
  return includeInternal ? records : records.filter((record) => !record.taskName.startsWith("__"));
}

/** История запусков, начатых не раньше timestamp (ISO-строка). */
export function getHistorySince(timestamp: string, limit = 5000): StoredHistoryRecord[] {
  const safeLimit = Math.max(1, Math.min(100000, Math.floor(limit) || 1));
  const rows = getDb()
    .prepare(
      `SELECT * FROM history
       WHERE started_at >= ?
       ORDER BY started_at DESC, id DESC
       LIMIT ?`,
    )
    .all(timestamp, safeLimit) as unknown as HistoryRow[];
  return rows.map(rowToRecord);
}

/**
 * Crash recovery для истории.
 *
 * Незавершённая запись (finished_at IS NULL) финализируется как error, только
 * если её владелец больше не может её завершить:
 *  - владелец известен, жив и на этом же хосте → запись оставляем (B1);
 *  - владелец известен и мёртв → финализируем сразу;
 *  - владелец неизвестен (legacy-строка или другой хост) → финализируем,
 *    только когда запись старше `maxUnverifiableAgeMs`.
 */

/** Возраст, после которого запись с непроверяемым владельцем считается осиротевшей. */
export const UNVERIFIABLE_OWNER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface RecoverInterruptedResult {
  /** Сколько записей финализировано как error. */
  recovered: number;
  /** Сколько записей оставлено живым владельцам. */
  keptAlive: number;
}

export interface RecoverInterruptedOptions {
  /** Текущий момент (для тестов). */
  now?: Date;
  /** Порог возраста для записей с непроверяемым владельцем. */
  maxUnverifiableAgeMs?: number;
  /**
   * PL-46: порог, после которого запись живого владельца считается
   * «зависшей» (например, процесс убит через schtasks /End) и финализируется
   * как timeout. 0 отключает проверку. По умолчанию 0 — прямой вызов
   * recoverInterrupted() сохраняет crash-recovery-поведение; порог задаёт
   * recoverInterruptedRuns() (см. db/recovery.ts).
   */
  staleAfterMs?: number;
  /** Имя текущего хоста (для тестов). */
  hostname?: string;
  /** Проверка живости PID (для тестов). */
  isAlive?: (pid: number) => boolean;
}

/** Проверяет существование процесса: signal 0 не убивает, только пробует. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM — процесс существует, но сигнал запрещён; ESRCH — процесса нет.
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * ST-128.10: обёртка может умереть между стадиями «Ожидание ответа модели» и
 * «Ответ модели получен». Лог — единственный источник последней стадии:
 * recovery обязан использовать его вместо общей фразы «сбой/перезагрузка».
 */
function lastRunStageReason(taskName: string): string | null {
  try {
    const logPath = path.join(LOG_DIR, `${sanitizeName(taskName)}.log`);
    const text = fs.readFileSync(logPath, "utf8").slice(-64 * 1024);
    const stages = Array.from(text.matchAll(/\[stage:run\]\s*\[run:\d+\]\s+([^\r\n]+)/g)).map((match) =>
      match[1].trim(),
    );
    const last = stages.at(-1);
    if (!last) return null;
    if (last.startsWith("Ожидание ответа модели")) {
      return (
        `ST-128.10: обёртка прервана на стадии «${last}». ` +
        "Ответ модели и run.finished не записаны; проверьте лог задачи и состояние модели."
      );
    }
    return `ST-128.10: обёртка прервана на стадии «${last}» без run.finished.`;
  } catch {
    return null;
  }
}

/**
 * ST-128.10/ST-128.4: lock, оставленный мёртвым владельцем, блокирует
 * последующие запуски. Снимаем только если PID в файле совпадает с владельцем
 * завершаемой записи — чужой свежий lock не трогаем.
 */
function releaseOwnerLock(taskName: string, ownerPid: number | null): void {
  if (!Number.isInteger(ownerPid) || (ownerPid ?? 0) <= 0) return;
  const lockPath = path.join(LOCK_DIR, `${sanitizeName(taskName)}.lock`);
  try {
    const content = fs.readFileSync(lockPath, "utf8");
    if (!content.startsWith(String(ownerPid))) return;
    fs.unlinkSync(lockPath);
  } catch {
    // Lock мог исчезнуть или быть захвачен другим процессом — не критично.
  }
}

export function recoverInterrupted(options: RecoverInterruptedOptions = {}): RecoverInterruptedResult {
  const now = options.now ?? new Date();
  const maxAge =
    typeof options.maxUnverifiableAgeMs === "number" && Number.isFinite(options.maxUnverifiableAgeMs)
      ? Math.max(0, options.maxUnverifiableAgeMs)
      : UNVERIFIABLE_OWNER_MAX_AGE_MS;
  const hostname = options.hostname ?? os.hostname();
  const isAlive = options.isAlive ?? isProcessAlive;
  const db = getDb();
  interface InterruptedHistoryRow {
    id: number;
    started_at: string | null;
    owner_pid: number | null;
    owner_host: string | null;
    owner_started_at: string | null;
    error: string | null;
  }
  const rows = db
    .prepare(
      `SELECT id, started_at, owner_pid, owner_host, owner_started_at, error
       FROM history WHERE finished_at IS NULL`,
    )
    .all() as unknown as InterruptedHistoryRow[];
  const staleAfter =
    typeof options.staleAfterMs === "number" && Number.isFinite(options.staleAfterMs)
      ? Math.max(0, options.staleAfterMs)
      : 0;

  let recovered = 0;
  let keptAlive = 0;
  // ST-128.10: финализируем найденные строки через штатный finishRun, а не
  // сырым UPDATE. Иначе recovery не инкрементировал метрики и не писал
  // run.finished в runs.jsonl — восстановленный прогон выпадал из дашбордов и
  // журнала. Классификацию делаем в транзакции, а завершение — после неё,
  // чтобы structured log не попал в журнал при откате.
  const toFinalize: {
    id: number;
    status: TaskStatus;
    error: string;
    durationMs: number;
    ownerPid: number | null;
    taskName: string;
  }[] = [];
  withTransaction(() => {
    for (const row of rows) {
      const ownerPid = row.owner_pid == null ? null : Number(row.owner_pid);
      const ownerHost = row.owner_host == null ? null : String(row.owner_host);
      const verifiable = ownerPid != null && ownerPid > 0 && ownerHost != null && ownerHost === hostname;
      const since = Date.parse(String(row.started_at ?? ""));
      const durationMs = Number.isFinite(since) ? Math.max(0, now.getTime() - since) : 0;
      const existingError = row.error == null ? "" : String(row.error);

      if (verifiable && ownerPid != null && isAlive(ownerPid)) {
        const age = Number.isFinite(since) ? now.getTime() - since : 0;
        if (staleAfter > 0 && age >= staleAfter) {
          const taskNameRowT = db.prepare("SELECT task_name FROM history WHERE id = ?").get(row.id) as
            { task_name: string } | undefined;
          toFinalize.push({
            id: row.id,
            status: "timeout",
            error: existingError || "Запуск прерван: владелец завершён (schtasks /End или аналог)",
            durationMs,
            ownerPid,
            taskName: taskNameRowT?.task_name ?? "",
          });
        } else {
          keptAlive += 1;
        }
        continue;
      }
      if (!verifiable) {
        const ownerSince = Date.parse(String(row.owner_started_at ?? row.started_at ?? ""));
        const age = Number.isFinite(ownerSince) ? now.getTime() - ownerSince : Infinity;
        if (age < maxAge) {
          keptAlive += 1;
          continue;
        }
      }

      const taskNameRow = db.prepare("SELECT task_name FROM history WHERE id = ?").get(row.id) as
        { task_name: string } | undefined;
      const reason =
        existingError || lastRunStageReason(taskNameRow?.task_name ?? "") || "Прервано (сбой/перезагрузка)";
      toFinalize.push({
        id: row.id,
        status: "error",
        error: reason,
        durationMs,
        ownerPid,
        taskName: taskNameRow?.task_name ?? "",
      });
    }
  });

  for (const item of toFinalize) {
    // finishRun сам защищает от двойного завершения (finished_at IS NOT NULL).
    if (!finishRun(item.id, item.status, item.durationMs, item.error)) continue;
    recovered += 1;
    finalizeDurableRunForHistory(item.id, item.error);
    if (item.taskName) releaseOwnerLock(item.taskName, item.ownerPid ?? null);
  }
  return { recovered, keptAlive };
}

/** ST-106.1: финализирует связанный durable run по registeredHistoryId,
 *  чтобы он не остался status running после закрытия истории. */
function finalizeDurableRunForHistory(historyId: number, error: string): void {
  const durableRun = findRunByMetadata("registeredHistoryId", historyId);
  if (durableRun && (durableRun.status === "running" || durableRun.status === "pending")) {
    runsFinishRun(durableRun.id, "failed", { error });
  }
}

/** Количество записей истории (для миграции и тестов). */
export function countHistory(): number {
  // QA-A2-T3: граница node:sqlite — get() возвращает any, сужаем к строке счётчика.
  const row = getDb().prepare("SELECT COUNT(*) AS count FROM history").get() as unknown as
    { count: unknown } | undefined;
  return Number(row?.count) || 0;
}

/** Число активных (незавершённых) запусков: глубина очереди для /api/health. */
export function countRunningRecords(): number {
  const row = getDb().prepare("SELECT COUNT(*) AS count FROM history WHERE finished_at IS NULL").get() as unknown as
    { count: unknown } | undefined;
  return Number(row?.count) || 0;
}

/** Запись о незавершённом запуске — для детектора зависших матриц (Спринт 20). */
export interface RunningHistoryRecord {
  id: number;
  taskName: string;
  startedAt: string;
  /** Владелец запуска (PL-138): нужен, чтобы реaper отличил живой процесс от осиротевшего. */
  ownerPid: number | null;
  ownerHost: string | null;
}

/** Список активных запусков (finished_at IS NULL), самые старые сверху. */
export function listRunningRecords(): RunningHistoryRecord[] {
  const rows = getDb()
    .prepare(
      `SELECT id, task_name, started_at, owner_pid, owner_host FROM history
       WHERE finished_at IS NULL
       ORDER BY started_at ASC, id ASC`,
    )
    // QA-A2-T3: граница node:sqlite — all() возвращает any[], сужаем к доменному типу.
    .all() as unknown as Pick<HistoryRow, "id" | "task_name" | "started_at" | "owner_pid" | "owner_host">[];
  return rows.map((row) => ({
    id: Number(row.id) || 0,
    taskName: String(row.task_name ?? ""),
    startedAt: String(row.started_at ?? ""),
    ownerPid: row.owner_pid == null ? null : Number(row.owner_pid),
    ownerHost: row.owner_host == null ? null : String(row.owner_host),
  }));
}

/** Параметры очистки истории (Спринт 18). 0 — ограничение выключено. */
export interface PruneHistoryOptions {
  /** Удалять завершённые записи старше N дней. */
  retentionDays?: number;
  /** Оставить не более N последних записей. */
  maxRecords?: number;
  /** Опорный момент времени (для тестов). */
  now?: Date;
}

export interface PruneHistoryResult {
  deletedByAge: number;
  deletedByCount: number;
  deleted: number;
  kept: number;
  /** Граница по возрасту (ISO) или null, если возраст не ограничивали. */
  cutoff: string | null;
}

/**
 * Чистит сырую историю: по возрасту и/или по количеству записей.
 *
 * Незавершённые запуски (`finished_at IS NULL`) не удаляются никогда — их
 * обрабатывает crash recovery. TI-12: агрегаты удаляемых строк не теряются:
 * в той же транзакции они переносятся в lifetime_rollup, откуда getTotals()
 * их добавляет к сохранённой истории, — lifetime-итоги при очистке не
 * уменьшаются. Ретеншн чистит детали, а не статистику.
 */
export function pruneHistory(options: PruneHistoryOptions = {}): PruneHistoryResult {
  const instance = getDb();
  const now = options.now ?? new Date();
  const days = Number(options.retentionDays ?? 0);
  const maxRecords = Number(options.maxRecords ?? 0);

  // TI-12: агрегаты удаляемых строк в семантике getTotals() (та же CASE-
  // логика QA-P1.1: success/partial явные, interrupted — «Прервано»,
  // бакеты CR-14 по cost_usd/tokens) и с тем же фильтром учитываемых
  // записей (не running, без служебных `__*`).
  const countable = "status <> 'running' AND task_name NOT LIKE '\\_%' ESCAPE '\\'";
  const aggregateWhere = (whereSql: string, params: unknown[]): MetricsTotals => {
    const row: unknown = instance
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
         WHERE ${whereSql}`,
      )
      .get(...params);
    const agg = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
    const num = (value: unknown): number => Number(value) || 0;
    return {
      total: num(agg.total),
      success: num(agg.success),
      error: num(agg.error),
      skipped: num(agg.skipped),
      interrupted: num(agg.interrupted),
      partial: num(agg.partial),
      tokens: num(agg.tokens),
      costUsd: num(agg.cost_usd),
      costKnownRecords: num(agg.cost_known_records),
      costUnknownRecords: num(agg.cost_unknown_records),
      tokensUnknownRecords: num(agg.tokens_unknown_records),
    };
  };

  return withTransaction<PruneHistoryResult>(() => {
    let deletedByAge = 0;
    let deletedByCount = 0;
    let cutoff: string | null = null;

    if (Number.isFinite(days) && days > 0) {
      cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
      const agg = aggregateWhere(`finished_at IS NOT NULL AND finished_at < ? AND ${countable}`, [cutoff]);
      const result = instance
        .prepare(
          `DELETE FROM history
           WHERE finished_at IS NOT NULL AND finished_at < ?`,
        )
        .run(cutoff);
      deletedByAge = Number(result.changes) || 0;
      if (agg.total > 0) addLifetimeRollup(agg);
    }

    if (Number.isFinite(maxRecords) && maxRecords > 0) {
      const limit = Math.max(0, Math.floor(maxRecords));
      const keepList = `id NOT IN (
             SELECT id FROM history
             WHERE finished_at IS NOT NULL
             ORDER BY started_at DESC, id DESC
             LIMIT ?
           )`;
      const agg = aggregateWhere(`finished_at IS NOT NULL AND ${keepList} AND ${countable}`, [limit]);
      const result = instance
        .prepare(
          `DELETE FROM history
           WHERE finished_at IS NOT NULL
             AND ${keepList}`,
        )
        .run(limit);
      deletedByCount = Number(result.changes) || 0;
      if (agg.total > 0) addLifetimeRollup(agg);
    }

    return {
      deletedByAge,
      deletedByCount,
      deleted: deletedByAge + deletedByCount,
      kept: countHistory(),
      cutoff,
    };
  });
}

/**
 * Освобождает место после массового удаления. `PRAGMA incremental_vacuum`
 * работает только при auto_vacuum = INCREMENTAL; иначе это no-op, поэтому
 * вызов безопасен и не требует проверки режима.
 */
export function vacuumHistory(): boolean {
  try {
    getDb().exec("PRAGMA incremental_vacuum");
    return true;
  } catch {
    return false;
  }
}
