import { getDb } from "../db/index.js";
import { verifyGateOutcomeChain, type GateOutcomeChain } from "../db/runs-repo.js";
import { safeStringify } from "../text.js";
import { redactSecretsInText } from "./secrets.js";
import {
  resolvePermissions,
  checkEgress,
  normalizeEgressPolicy,
  runWithEgressDecision,
  type EgressDecision,
  type EgressPolicy,
  type EgressGuardOptions,
  type EgressGuardedResult,
  type PermissionPolicy,
  type RiskClass,
  normalizeRiskClass,
  checkWriteScope,
  type WriteScopeDecision,
} from "./permissions.js";
import type { WriteClaimInput } from "./worktree.js";

/**
 * Журнал аудита мутаций (Спринт 26).
 *
 * Фиксирует кто, когда и через какой интерфейс создал / изменил / запустил /
 * удалил задачу или настройки. Записи лежат в SQLite рядом с историей, поэтому
 * аудит не зависит от файловых логов и переживает перезапуск. Любая ошибка
 * записи проглатывается: аудит не должен ломать основную операцию.
 */

// QA-A2.7: литералы ("mcp"/"gui"/...) поглощаются string — оставляем доменный тип.
export type AuditActor = string;

export interface AuditEntryInput {
  action: string;
  targetType?: string | null;
  target?: string | null;
  actor: AuditActor;
  /** Конкретный инструмент / RPC-метод / HTTP-маршрут. */
  source?: string | null;
  details?: unknown;
  remote?: string | null;
  /** Время события (ISO). По умолчанию — сейчас. */
  ts?: string;
}

export interface AuditRecord {
  id: number;
  ts: string;
  action: string;
  targetType: string | null;
  target: string | null;
  actor: string;
  source: string | null;
  details: unknown;
  remote: string | null;
}

export interface ReadAuditFilter {
  action?: string;
  target?: string;
  actor?: string;
  since?: string;
  until?: string;
  limit?: number;
}

export interface ReadAuditResult {
  records: AuditRecord[];
  total: number;
}

export const DEFAULT_AUDIT_RETENTION_DAYS = 90;
export const DEFAULT_AUDIT_MAX_RECORDS = 10_000;

const SENSITIVE_KEY_RE = /(TOKEN|SECRET|PASS|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|AUTH)/i;
const PURE_SECRET_REF_RE = /^\$\{secret:[A-Za-z0-9_.-]{1,64}\}$/;

function looksLikeSecretRef(value: string): boolean {
  return PURE_SECRET_REF_RE.test(value.trim());
}

/** Рекурсивно вычищает секреты из произвольной структуры details. */
export function redactAuditDetails(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") return redactSecretsInText(value);
  if (value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => redactAuditDetails(item, depth + 1));
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === "string" && SENSITIVE_KEY_RE.test(key) && !looksLikeSecretRef(item)) {
      result[key] = "***";
    } else {
      result[key] = redactAuditDetails(item, depth + 1);
    }
  }
  return result;
}

function safeJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  try {
    return JSON.stringify(redactAuditDetails(value));
  } catch {
    return null;
  }
}

let lastCleanupAt = 0;

/**
 * Записывает событие аудита. Никогда не бросает исключение.
 * Возвращает id записи или null при ошибке.
 */
export function recordAudit(entry: AuditEntryInput): number | null {
  try {
    const ts = entry.ts ?? new Date().toISOString();
    const result = getDb()
      .prepare(
        `INSERT INTO audit_log
           (ts, action, target_type, target, actor, source, details_json, remote)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ts,
        String(entry.action || "unknown").slice(0, 128),
        entry.targetType == null ? null : String(entry.targetType).slice(0, 64),
        entry.target == null ? null : String(entry.target).slice(0, 256),
        String(entry.actor || "system").slice(0, 32),
        entry.source == null ? null : String(entry.source).slice(0, 128),
        safeJson(entry.details),
        entry.remote == null ? null : String(entry.remote).slice(0, 128),
      );
    maybeCleanup();
    return Number(result.lastInsertRowid) || null;
  } catch (err) {
    try {
      console.warn(`[audit] не удалось записать событие: ${err instanceof Error ? err.message : String(err)}`);
    } catch {
      // console недоступен — молча игнорируем.
    }
    return null;
  }
}

/**
 * Ленивая ротация: не чаще раза в час, лимиты по умолчанию. Точные лимиты из
 * settings применяются в cleanupHistory / manage_settings.
 */
function maybeCleanup(): void {
  const now = Date.now();
  if (now - lastCleanupAt < 60 * 60 * 1000) return;
  lastCleanupAt = now;
  try {
    cleanupAuditLog({
      retentionDays: DEFAULT_AUDIT_RETENTION_DAYS,
      maxRecords: DEFAULT_AUDIT_MAX_RECORDS,
    });
  } catch {
    // очистка не критична
  }
}

// QA-A2.7: строка SQLite — граница внешних данных, сужаем через guard.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rowToRecord(row: unknown): AuditRecord {
  const r: Record<string, unknown> = isRecord(row) ? row : {};
  let details: unknown = null;
  if (r.details_json) {
    try {
      const parsed: unknown = JSON.parse(safeStringify(r.details_json));
      details = parsed;
    } catch {
      details = safeStringify(r.details_json);
    }
  }
  return {
    id: Number(r.id),
    ts: safeStringify(r.ts),
    action: safeStringify(r.action),
    targetType: r.target_type == null ? null : safeStringify(r.target_type),
    target: r.target == null ? null : safeStringify(r.target),
    actor: safeStringify(r.actor ?? "system"),
    source: r.source == null ? null : safeStringify(r.source),
    details,
    remote: r.remote == null ? null : safeStringify(r.remote),
  };
}

export interface ToolBlockedInput {
  /** Имя задачи, для которой действует запрет. */
  task: string;
  /** Заблокированный инструмент (например, shell или write). */
  tool: string;
  actor?: AuditActor;
  source?: string | null;
  /** Дополнительные детали события; можно переопределить/дополнить. */
  details?: Record<string, unknown>;
}

/**
 * Записывает событие tool.blocked для задачи и инструмента.
 *
 * Детали события — обычный объект, поэтому вызывающая сторона может добавить
 * причину, список разрешённых инструментов и любые другие поля.
 * Возвращает id записи или null, если журнал недоступен.
 */
export function recordToolBlocked(input: ToolBlockedInput): number | null {
  return recordAudit({
    action: "tool.blocked",
    targetType: "task",
    target: input.task,
    actor: input.actor ?? "system",
    source: input.source ?? "policy",
    details: { tool: input.tool, ...(input.details ?? {}) },
  });
}

/**
 * Фиксирует запреты задачи из её политики allowedTools/deniedTools.
 *
 * Явно запрещённые инструменты попадают в аудит по одному событию на
 * инструмент — с реальным именем инструмента. Режим «только разрешённые»
 * (непустой allowedTools без deniedTools) сам по себе НЕ пишет событие
 * `tool.blocked`: внутренние вызовы рекордера/MCP (task.create/task.update)
 * при сохранении политики успешно выполняются, и подменять реальное имя
 * инструмента звёздочкой `*`/`reason: "allowedTools"` — ложная блокировка
 * (PL-60). Возвращает число записанных событий.
 */
export function recordTaskToolBlocks(
  task: string,
  allowedTools: readonly string[] | null | undefined,
  deniedTools: readonly string[] | null | undefined,
  actor: AuditActor = "system",
  source = "policy",
  policy?: PermissionPolicy,
  legacyShell?: boolean,
): number {
  const normalizedDenied = Array.from(new Set((deniedTools ?? []).map((tool) => String(tool).trim()).filter(Boolean)));
  const normalizedAllowed = Array.from(
    new Set((allowedTools ?? []).map((tool) => String(tool).trim()).filter(Boolean)),
  );
  const details = {
    reason: "deniedTools",
    allowedTools: normalizedAllowed.length > 0 ? normalizedAllowed : null,
    deniedTools: normalizedDenied.length > 0 ? normalizedDenied : null,
  };
  let written = 0;
  for (const tool of normalizedDenied) {
    if (recordToolBlocked({ task, tool, actor, source, details }) != null) {
      written++;
    }
  }
  // PL-60: не пишем «ложную» блокировку с tool: "*" для allow-list политики.
  // Политика allowedTools — это описание прав задачи, а не факт блокировки:
  // операция task.create/task.update (в т.ч. внутренний вызов рекордера/MCP)
  // при этом успешно выполняется. В tool.blocked указываем только реальные
  // имена инструментов из deniedTools и default-policy (см. ниже).
  // Спринт 32 / релиз 1.6: фиксируем инструменты, запрещённые политикой по
  // умолчанию (hybrid: shell/question; secure: ещё edit/webfetch/websearch/
  // subagent). Это политика на момент сохранения задачи, а не попытки вызова:
  // detached-обёртка не имеет доступа к SQLite.
  if (policy) {
    const effective = resolvePermissions({
      policy,
      legacyShell,
      allowedTools: normalizedAllowed,
      deniedTools: normalizedDenied,
    });
    for (const denied of effective.deniedByPolicy) {
      if (
        recordToolBlocked({
          task,
          tool: denied.action,
          actor,
          source,
          details: {
            reason: "default-policy",
            policy: effective.policy,
            legacyShell: effective.legacyShell,
            hint: denied.hint,
            allowedTools: normalizedAllowed.length > 0 ? normalizedAllowed : null,
            deniedTools: normalizedDenied.length > 0 ? normalizedDenied : null,
          },
        }) != null
      ) {
        written++;
      }
    }
  }
  return written;
}

/* ─── ARCH-6.1 / ARCH-6.2: аудит egress-попыток и деградация раннера ──────── */

export const EGRESS_ALLOWED_ACTION = "egress.allowed";
export const EGRESS_BLOCKED_ACTION = "egress.blocked";

export interface EgressAttemptInput {
  /** Задача, от имени которой происходит выход. */
  task: string;
  /** URL, `host:port` или «голый» хост назначения. */
  destination: string;
  /** Whitelist из scoped-конфига; null/undefined = fail-open (старое поведение). */
  policy?: EgressPolicy | readonly string[] | string | null;
  actor?: AuditActor;
  source?: string | null;
}

/** Решение egress-политики плюс id аудитной записи. */
export interface EgressAttemptResult extends EgressDecision {
  auditId: number | null;
}

/**
 * ARCH-6.1: аудит КАЖДОЙ попытки выхода — разрешённой и заблокированной —
 * с указанием причины. Запись идемпотентна по решению: один вызов = одна
 * запись `egress.allowed` или `egress.blocked`. Ошибка журнала проглатывается
 * `recordAudit`, поэтому аудит не ломает сам выход.
 */
export function recordEgressAttempt(input: EgressAttemptInput): EgressAttemptResult {
  const decision = checkEgress(input.policy ?? null, input.destination);
  const normalized = normalizeEgressPolicy(input.policy ?? null);
  const auditId = recordAudit({
    action: decision.allowed ? EGRESS_ALLOWED_ACTION : EGRESS_BLOCKED_ACTION,
    targetType: "task",
    target: input.task,
    actor: input.actor ?? "system",
    source: input.source ?? "egress",
    details: {
      destination: input.destination,
      host: decision.host,
      reason: decision.reason,
      detail: decision.detail,
      allowed: decision.allowed,
      degraded: decision.degraded,
      policyConfigured: decision.policyConfigured,
      allowedHosts: normalized?.allowedHosts ?? null,
      allowedApis: normalized?.allowedApis ?? null,
    },
  });
  return { ...decision, auditId };
}

/**
 * Execute-path guard с аудитом: попытка фиксируется ДО действия, действие
 * выполняется только при разрешённом выходе. При блоке `ok=false`,
 * `status="degraded"` — раннер не может сообщить об успехе тихо.
 */
export async function runEgressGuardedWithAudit<T>(
  input: EgressAttemptInput,
  action: (destination: string) => T | Promise<T>,
): Promise<EgressGuardedResult<T> & { auditId: number | null }> {
  const attempt = recordEgressAttempt(input);
  const result = await runWithEgressDecision(attempt, input.destination, action);
  return { ...result, decision: attempt, auditId: attempt.auditId };
}

/**
 * ST-63.8: единая точка вызова внутренних сетевых действий (webhook, LLM,
 * Telegram). Политика и метаданные приходят из опций вызывающего; действие
 * не выполняется при блоке, попытка пишется в аудит до вызова.
 */
export async function runGuardedNetwork<T>(
  input: EgressGuardOptions & {
    destination: string;
    defaultTask?: string;
    source?: string;
  },
  action: (destination: string) => T | Promise<T>,
): Promise<EgressGuardedResult<T> & { auditId: number | null }> {
  return runEgressGuardedWithAudit(
    {
      task: input.egressTask ?? input.defaultTask ?? "notification",
      destination: input.destination,
      policy: (input.egress ?? null) as EgressPolicy | readonly string[] | string | null,
      actor: "system",
      source: input.egressSource ?? input.source ?? "egress",
    },
    action,
  );
}

export type EgressRunStatus = "ok" | "degraded";

/** ARCH-6.2: честный свод статуса/отчёта раннера по egress-попыткам шага. */
export interface EgressRunSummary {
  /** false, если была хотя бы одна заблокированная попытка. */
  success: boolean;
  status: EgressRunStatus;
  degraded: boolean;
  attempts: number;
  allowed: number;
  blocked: number;
  reason: string;
  report: string;
}

/**
 * ARCH-6.2: «сеть закрыта → деградация без тихого успеха». Любой отказ
 * превращается в `status="degraded"`, `success=false` и строку отчёта с
 * причиной; при отсутствии отказов сохраняется обычный успешный исход.
 */
export function summarizeEgressRun(attempts: readonly EgressAttemptResult[]): EgressRunSummary {
  const blocked = attempts.filter((attempt) => !attempt.allowed);
  const degraded = blocked.length > 0;
  const reasons = blocked.map((attempt) => `${attempt.host ?? "?"}: ${attempt.reason} — ${attempt.detail}`);
  const report = degraded
    ? `деградация: egress заблокирован (${blocked.length}/${attempts.length}); ${reasons.join("; ")}`
    : `egress-попыток ${attempts.length}, все разрешены`;
  return {
    success: !degraded,
    status: degraded ? "degraded" : "ok",
    degraded,
    attempts: attempts.length,
    allowed: attempts.length - blocked.length,
    blocked: blocked.length,
    reason: degraded ? reasons.join("; ") : "no-policy-or-all-allowed",
    report,
  };
}

/* ─── SC-1.2: аудит и execute-path guard выхода за write-scope ─────────────── */

export const WRITE_SCOPE_DENIED_ACTION = "write_scope.denied";
export const WRITE_SCOPE_ALLOWED_OUTSIDE_ACTION = "write_scope.allowed_outside";
/** Обычное попадание в scope тоже фиксируется: журнал хранит каждое решение. */
export const WRITE_SCOPE_ALLOWED_ACTION = "write_scope.allowed";
/** DEEP-2.2: конфликт двух write-заявок — отдельное событие с обеими сторонами. */
export const WRITE_SCOPE_CONFLICT_ACTION = "write_scope.conflict";

export interface WriteScopeAuditInput {
  /** Уже принятое решение guard; если нет — вычисляется из target/policy/baseDir. */
  decision?: WriteScopeDecision;
  target?: unknown;
  policy?: unknown;
  baseDir?: string;
  /** DEEP-2.2: заявки параллельных запусков; конфликт → отдельное событие аудита. */
  claims?: readonly WriteClaimInput[];
  task?: string | null;
  actor?: AuditActor;
  source?: string | null;
}

export interface WriteScopeAuditResult extends WriteScopeDecision {
  action: string;
  auditId: number | null;
}

/** Выбирает действие аудита по решению guard. */
export function writeScopeAuditAction(decision: WriteScopeDecision): string {
  if (decision.reason === "conflicting-claims") return WRITE_SCOPE_CONFLICT_ACTION;
  if (!decision.allowed) return WRITE_SCOPE_DENIED_ACTION;
  return decision.outsideAllowed ? WRITE_SCOPE_ALLOWED_OUTSIDE_ACTION : WRITE_SCOPE_ALLOWED_ACTION;
}

/**
 * SC-1.2 + DEEP-2.2: аудит КАЖДОГО решения write-scope. Детали проходят через
 * redactAuditDetails: путь может содержать токены/пароли в строке запроса.
 * При конфликте заявок в журнал попадают идентификаторы ОБЕИХ сторон.
 */
export function recordWriteScopeDecision(input: WriteScopeAuditInput): WriteScopeAuditResult {
  const decision =
    input.decision ??
    checkWriteScope({
      target: input.target,
      policy: input.policy,
      baseDir: input.baseDir,
      claims: input.claims,
    });
  const action = writeScopeAuditAction(decision);
  const conflict = decision.conflict ?? null;
  const details: Record<string, unknown> = {
    path: decision.resolvedPath ?? (typeof input.target === "string" ? input.target : null),
    scopeRoot: decision.scopeRoot,
    allowed: decision.allowed,
    reason: decision.reason,
    detail: decision.detail,
    outsideAllowed: decision.outsideAllowed,
  };
  if (conflict) {
    details.conflict = {
      worktree: conflict.worktree,
      reason: conflict.reason,
      first: { ...conflict.first },
      second: { ...conflict.second },
    };
    details.claimIds = [conflict.first.id, conflict.second.id];
  }
  const auditId = recordAudit({
    action,
    targetType: "task",
    target: input.task ?? null,
    actor: input.actor ?? "system",
    source: input.source ?? "write-scope",
    details: redactAuditDetails(details),
  });
  return { ...decision, action, auditId };
}

/** Execute-path guard с аудитом: действие не вызывается при deny. */
export async function runWriteScopeGuarded<T>(
  input: WriteScopeAuditInput,
  action: (path: string) => T | Promise<T>,
): Promise<WriteScopeAuditResult & { ok: boolean; status: "ok" | "denied"; value?: T }> {
  const attempt = recordWriteScopeDecision(input);
  if (!attempt.allowed) {
    return { ...attempt, ok: false, status: "denied" };
  }
  const path = attempt.resolvedPath ?? (typeof input.target === "string" ? input.target : "");
  const value = await action(path);
  return { ...attempt, ok: true, status: "ok", value };
}

/**
 * QA-P3.1: единообразная проверка ISO-дат для фильтров аудита.
 * Возвращает текст ошибки или null — чтобы все вызывающие (MCP, RPC, HTTP)
 * отвечали одинаково, а не молча отдавали пустую выборку.
 */
export function auditDateFilterError(value: string | null | undefined, name: "since" | "until"): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (Number.isNaN(Date.parse(trimmed))) {
    return `Некорректный параметр ${name}: ожидается ISO-дата.`;
  }
  return null;
}

/** Читает журнал аудита (новые сверху). */
export function readAuditLog(filter: ReadAuditFilter = {}): ReadAuditResult {
  for (const [name, value] of [
    ["since", filter.since],
    ["until", filter.until],
  ] as const) {
    const dateError = auditDateFilterError(value, name);
    if (dateError) throw new Error(dateError);
  }
  const limit = Math.max(1, Math.min(5000, Math.floor(filter.limit ?? 200) || 200));
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.action?.trim()) {
    where.push("action = ?");
    params.push(filter.action.trim());
  }
  if (filter.target?.trim()) {
    where.push("target = ?");
    params.push(filter.target.trim());
  }
  if (filter.actor?.trim()) {
    where.push("actor = ?");
    params.push(filter.actor.trim());
  }
  if (filter.since?.trim()) {
    where.push("ts >= ?");
    params.push(filter.since.trim());
  }
  if (filter.until?.trim()) {
    where.push("ts <= ?");
    params.push(filter.until.trim());
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  try {
    const db = getDb();
    const totalRow: unknown = db.prepare(`SELECT COUNT(*) AS count FROM audit_log ${clause}`).get(...params);
    const rows = db
      .prepare(`SELECT * FROM audit_log ${clause} ORDER BY ts DESC, id DESC LIMIT ?`)
      .all(...params, limit);
    return {
      records: rows.map(rowToRecord),
      total: isRecord(totalRow) ? Number(totalRow.count) || 0 : 0,
    };
  } catch (err) {
    try {
      console.warn(`[audit] не удалось прочитать журнал: ${err instanceof Error ? err.message : String(err)}`);
    } catch {
      // ignore
    }
    return { records: [], total: 0 };
  }
}

/**
 * Удаляет старые записи и лишние сверх maxRecords.
 * Возвращает количество удалённых строк.
 */
export function cleanupAuditLog(
  options: {
    retentionDays?: number;
    maxRecords?: number;
  } = {},
): number {
  const retentionDays = Math.max(0, Math.floor(options.retentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS) || 0);
  const maxRecords = Math.max(
    100,
    Math.floor(options.maxRecords ?? DEFAULT_AUDIT_MAX_RECORDS) || DEFAULT_AUDIT_MAX_RECORDS,
  );
  let deleted = 0;
  try {
    const db = getDb();
    if (retentionDays > 0) {
      const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
      const result = db.prepare("DELETE FROM audit_log WHERE ts < ?").run(cutoff);
      deleted += Number(result.changes) || 0;
    }
    const countRow: unknown = db.prepare("SELECT COUNT(*) AS count FROM audit_log").get();
    const count = isRecord(countRow) ? Number(countRow.count) || 0 : 0;
    if (count > maxRecords) {
      const excess = count - maxRecords;
      const result = db
        .prepare(
          `DELETE FROM audit_log WHERE id IN (
             SELECT id FROM audit_log ORDER BY ts ASC, id ASC LIMIT ?
           )`,
        )
        .run(excess);
      deleted += Number(result.changes) || 0;
    }
  } catch (err) {
    try {
      console.warn(`[audit] не удалось очистить журнал: ${err instanceof Error ? err.message : String(err)}`);
    } catch {
      // ignore
    }
  }
  return deleted;
}

/** Удаляет все записи (тесты / обслуживание). */
export function clearAuditLog(): void {
  try {
    getDb().exec("DELETE FROM audit_log");
  } catch {
    // ignore
  }
}

/** Сбрасывает троттлинг очистки (для тестов). */
export function resetAuditCleanupThrottle(): void {
  lastCleanupAt = 0;
}

/* ─── ARCH-7.1: очередь ручных одобрений (R2/R3) ─────────────────────────── */

/**
 * Очередь живёт прямо в журнале аудита: отдельная таблица не нужна и не
 * меняет SCHEMA_VERSION. Идемпотентность ensured ключом запроса — повторный
 * requestApproval/decideApproval не добавляет строк.
 */
export const APPROVAL_REQUESTED_ACTION = "approval.requested";
export const APPROVAL_APPROVED_ACTION = "approval.approved";
export const APPROVAL_REJECTED_ACTION = "approval.rejected";
export const RUN_AWAITING_APPROVAL_ACTION = "run.awaiting_approval";
export const RUN_APPROVAL_REJECTED_ACTION = "run.approval_rejected";
/**
 * PL-103: отложенный план исполнения, сохранённый на время ожидания одобрения.
 * Отдельной таблицы по-прежнему нет — дескриптор лежит в details аудита.
 */
export const APPROVAL_PENDING_EXECUTION_ACTION = "approval.execution_pending";
export const APPROVAL_EXECUTION_STARTED_ACTION = "approval.execution_started";
/** QW-3: ручная эскалация ожидающего одобрения из Telegram. */
export const APPROVAL_ESCALATED_ACTION = "approval.escalated";

/** PL-103: Self-contained описание плана, который нужно запустить после approve. */
export interface ApprovalPendingExecution {
  schema: 1;
  plan: unknown;
  executor: unknown;
  evidencePath: string | null;
  approval: {
    approvalKey?: string;
    runRef?: string | null;
    reason?: string | null;
    actor?: string;
  };
  escalation?: { enabled?: boolean; maxEscalations?: number };
}

export type ApprovalDecision = "approve" | "reject";
export type ApprovalStatus = "pending" | "approved" | "rejected";
/** QW-3: что делать с запросом, если решение не принято до expiresAt. */
export type ApprovalTimeoutPolicy = "wait" | "reject";

export interface ApprovalRecord {
  /** Стабильный ключ запроса (= target в аудите). */
  requestId: string;
  taskName: string;
  riskClass: RiskClass;
  /** Стабильная ссылка на будущий запуск. */
  runRef: string | null;
  /** Причина запроса/решения. */
  reason: string | null;
  status: ApprovalStatus;
  decision: ApprovalDecision | null;
  /** Кто принял решение (actors аудита). */
  decidedBy: string | null;
  /** Когда принято решение (ISO). */
  decidedAt: string | null;
  /** Кто создал запрос. */
  requestedBy: string | null;
  /** Когда создан запрос (ISO). */
  createdAt: string;
  /** QW-3: срок ожидания решения (ISO) или null, если таймаут не задан. */
  expiresAt: string | null;
  /** QW-3: true — по истечении срока запрос автоматически отклоняется. */
  autoReject: boolean;
  /** QW-3: сохранённый diff/патч для команды /diff и Telegram-сообщения. */
  diff: string | null;
}

export interface ApprovalRequestInput {
  requestId: string;
  taskName: string;
  riskClass: RiskClass;
  runRef?: string | null;
  reason?: string | null;
  actor?: AuditActor;
  source?: string | null;
  /** QW-3: срок ожидания решения в секундах. */
  timeoutSeconds?: number | null;
  /** QW-3: `reject` — автоотклонение по таймауту, `wait` — ждать бессрочно. */
  onTimeout?: ApprovalTimeoutPolicy | null;
  /** QW-3: diff/патч, который покажет `/diff` и Telegram-уведомление. */
  diff?: string | null;
}

export interface ApprovalDecisionInput {
  actor?: AuditActor;
  reason?: string | null;
  source?: string | null;
}

export interface ApprovalGateBlockInput {
  requestId: string;
  taskName: string;
  riskClass: RiskClass;
  runRef?: string | null;
  reason?: string | null;
  status: Extract<ApprovalStatus, "pending" | "rejected">;
  actor?: AuditActor;
  source?: string | null;
}

function asDetails(value: unknown): Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const MAX_APPROVAL_DIFF_CHARS = 4000;

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** QW-3: положительный конечный таймаут в секундах или null. */
function normalizeApprovalTimeoutSeconds(value: unknown): number | null {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/** QW-3: срок хранения diff в аудите ограничен, чтобы не раздувать журнал. */
function normalizeApprovalDiff(value: unknown): string | null {
  const text = optionalString(value);
  if (!text) return null;
  return text.length > MAX_APPROVAL_DIFF_CHARS ? `${text.slice(0, MAX_APPROVAL_DIFF_CHARS)}…` : text;
}

function approvalFromEvents(events: readonly AuditRecord[]): ApprovalRecord | null {
  const request = events.find((event) => event.action === APPROVAL_REQUESTED_ACTION);
  if (!request) return null;
  const decision = events.find(
    (event) => event.action === APPROVAL_APPROVED_ACTION || event.action === APPROVAL_REJECTED_ACTION,
  );
  const requestDetails = asDetails(request.details);
  const decisionDetails = decision ? asDetails(decision.details) : {};
  const decisionValue: ApprovalDecision | null = decision
    ? decision.action === APPROVAL_APPROVED_ACTION
      ? "approve"
      : "reject"
    : null;
  return {
    requestId: request.target ?? "",
    taskName: optionalString(requestDetails.taskName) ?? request.target ?? "",
    riskClass: normalizeRiskClass(requestDetails.riskClass),
    runRef: optionalString(requestDetails.runRef),
    reason: optionalString(decisionDetails.reason) ?? optionalString(requestDetails.reason),
    status: decisionValue === "approve" ? "approved" : decisionValue === "reject" ? "rejected" : "pending",
    decision: decisionValue,
    decidedBy: decision?.actor ?? null,
    decidedAt: decision?.ts ?? null,
    requestedBy: request.actor ?? null,
    createdAt: request.ts,
    expiresAt: optionalString(requestDetails.expiresAt),
    autoReject: requestDetails.autoReject === true,
    diff: optionalString(requestDetails.diff),
  };
}

function readApprovalEventsRaw(requestId: string): AuditRecord[] {
  if (!requestId.trim()) return [];
  const { records } = readAuditLog({ target: requestId, limit: 5000 });
  return records.filter((record) =>
    [APPROVAL_REQUESTED_ACTION, APPROVAL_APPROVED_ACTION, APPROVAL_REJECTED_ACTION].includes(record.action),
  );
}

/** QW-3: запись решения без ленивого истечения — база для decide/expire. */
function recordApprovalDecision(
  current: ApprovalRecord,
  decision: ApprovalDecision,
  input: ApprovalDecisionInput = {},
): ApprovalRecord | null {
  const action = decision === "approve" ? APPROVAL_APPROVED_ACTION : APPROVAL_REJECTED_ACTION;
  recordAudit({
    action,
    targetType: "approval",
    target: current.requestId,
    actor: input.actor ?? "system",
    source: input.source ?? "approval-queue",
    details: {
      requestId: current.requestId,
      decision,
      reason: optionalString(input.reason),
      runRef: current.runRef,
      riskClass: current.riskClass,
      taskName: current.taskName,
    },
  });
  return getApprovalRaw(current.requestId);
}

function getApprovalRaw(requestId: string): ApprovalRecord | null {
  return approvalFromEvents(readApprovalEventsRaw(requestId));
}

function listApprovalsRaw(limit = 5000): ApprovalRecord[] {
  const actions = [APPROVAL_REQUESTED_ACTION, APPROVAL_APPROVED_ACTION, APPROVAL_REJECTED_ACTION];
  const byTarget = new Map<string, AuditRecord[]>();
  const { records } = readAuditLog({ limit });
  for (const record of records) {
    if (!actions.includes(record.action)) continue;
    const key = record.target ?? "";
    const group = byTarget.get(key);
    if (group) group.push(record);
    else byTarget.set(key, [record]);
  }
  const result: ApprovalRecord[] = [];
  for (const events of byTarget.values()) {
    const approval = approvalFromEvents(events);
    if (approval) result.push(approval);
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** QW-3: пора ли автоотклонить запрос по таймауту. */
function isApprovalExpired(approval: ApprovalRecord, now: number): boolean {
  if (approval.status !== "pending" || !approval.autoReject || !approval.expiresAt) return false;
  const deadline = Date.parse(approval.expiresAt);
  return Number.isFinite(deadline) && deadline <= now;
}

/**
 * QW-3: автоматически отклоняет просроченные запросы (onTimeout=reject).
 * Ленивая точка входа для таймеров/крона и чтения очереди: не требует
 * отдельной таблицы или фонового процесса и не дублирует решение в аудите.
 */
export function expireApprovals(now = Date.now()): ApprovalRecord[] {
  const expired: ApprovalRecord[] = [];
  for (const approval of listApprovalsRaw(5000)) {
    if (!isApprovalExpired(approval, now)) continue;
    const updated = recordApprovalDecision(approval, "reject", {
      actor: "system:timeout",
      reason: "approval-timeout",
      source: "approval-timeout",
    });
    if (updated) expired.push(updated);
  }
  return expired;
}

/**
 * ARCH-7.1: создаёт запрос на одобрение. Повторный вызов с тем же requestId
 * возвращает существующую запись и НЕ пишет новый approval.requested.
 */
export function requestApproval(input: ApprovalRequestInput): ApprovalRecord {
  const requestId = String(input.requestId ?? "").trim();
  if (!requestId) throw new Error("ARCH-7.1: requestId обязателен");
  const existing = getApproval(requestId);
  if (existing) return existing;

  const runRef = optionalString(input.runRef);
  const timeoutSeconds = normalizeApprovalTimeoutSeconds(input.timeoutSeconds);
  const autoReject = timeoutSeconds !== null && input.onTimeout === "reject";
  const createdAt = new Date().toISOString();
  const expiresAt =
    timeoutSeconds !== null ? new Date(Date.parse(createdAt) + timeoutSeconds * 1000).toISOString() : null;
  recordAudit({
    action: APPROVAL_REQUESTED_ACTION,
    targetType: "approval",
    target: requestId,
    actor: input.actor ?? "system",
    source: input.source ?? "approval-queue",
    details: {
      requestId,
      taskName: input.taskName,
      riskClass: input.riskClass,
      runRef,
      reason: optionalString(input.reason),
      status: "pending",
      ...(timeoutSeconds !== null ? { timeoutSeconds } : {}),
      ...(input.onTimeout === "wait" || input.onTimeout === "reject" ? { onTimeout: input.onTimeout } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(timeoutSeconds !== null ? { autoReject } : {}),
      diff: normalizeApprovalDiff(input.diff),
    },
  });
  return (
    getApprovalRaw(requestId) ?? {
      requestId,
      taskName: input.taskName,
      riskClass: input.riskClass,
      runRef,
      reason: optionalString(input.reason),
      status: "pending",
      decision: null,
      decidedBy: null,
      decidedAt: null,
      requestedBy: input.actor ?? "system",
      createdAt,
      expiresAt,
      autoReject,
      diff: normalizeApprovalDiff(input.diff),
    }
  );
}

/**
 * ARCH-7.1: фиксирует решение approve/reject. Первое решение побеждает:
 * повторные вызовы идут по идемпотентному пути и не дублируют аудит.
 */
export function decideApproval(
  requestId: string,
  decision: ApprovalDecision,
  input: ApprovalDecisionInput = {},
): ApprovalRecord | null {
  const current = getApproval(requestId);
  if (!current) return null;
  if (current.status !== "pending") return current;
  return recordApprovalDecision(current, decision, input) ?? current;
}

/** Возвращает текущее состояние запроса или null (с ленивым автоотклонением). */
export function getApproval(requestId: string, now = Date.now()): ApprovalRecord | null {
  const current = getApprovalRaw(requestId);
  if (!current || !isApprovalExpired(current, now)) return current;
  return (
    recordApprovalDecision(current, "reject", {
      actor: "system:timeout",
      reason: "approval-timeout",
      source: "approval-timeout",
    }) ?? current
  );
}

/** Все известные запросы (новые сверху). Просроченные auto-reject закрываются первыми. */
export function listApprovals(limit = 5000, now = Date.now()): ApprovalRecord[] {
  expireApprovals(now);
  return listApprovalsRaw(limit);
}

/** Только ожидающие решения запросы. */
export function listPendingApprovals(limit = 5000, now = Date.now()): ApprovalRecord[] {
  return listApprovals(limit, now).filter((approval) => approval.status === "pending");
}

/**
 * ARCH-7.2: аудит блокировки запуска гейтом одобрений. Run ещё не создан,
 * поэтому ссылка на него фиксируется в details как runRef.
 */
export function recordApprovalGateBlock(input: ApprovalGateBlockInput): number | null {
  const rejected = input.status === "rejected";
  return recordAudit({
    action: rejected ? RUN_APPROVAL_REJECTED_ACTION : RUN_AWAITING_APPROVAL_ACTION,
    targetType: "approval",
    target: input.requestId,
    actor: input.actor ?? "system",
    source: input.source ?? "execution-loop",
    details: {
      requestId: input.requestId,
      taskName: input.taskName,
      riskClass: input.riskClass,
      runRef: optionalString(input.runRef),
      status: input.status,
      reason: optionalString(input.reason),
      decision: rejected ? "reject" : null,
    },
  });
}

/**
 * PL-103: сохраняем план и дескриптор исполнителя до createRun.
 * Функции не сериализуются, поэтому в details попадает только JSON-описание.
 */
export function recordApprovalPendingExecution(requestId: string, execution: ApprovalPendingExecution): number | null {
  return recordAudit({
    action: APPROVAL_PENDING_EXECUTION_ACTION,
    targetType: "approval",
    target: requestId,
    actor: "system",
    source: "execution-loop",
    details: execution,
  });
}

/** PL-103: читаем отложенный план; некорректные/старые записи игнорируем. */
export function readApprovalPendingExecution(requestId: string): ApprovalPendingExecution | null {
  const { records } = readAuditLog({
    action: APPROVAL_PENDING_EXECUTION_ACTION,
    target: requestId,
    limit: 20,
  });
  for (const record of records) {
    const details = record.details;
    if (!details || typeof details !== "object") continue;
    const candidate = details as Partial<ApprovalPendingExecution>;
    if (
      candidate.schema !== 1 ||
      !candidate.plan ||
      typeof candidate.plan !== "object" ||
      !candidate.executor ||
      typeof candidate.executor !== "object" ||
      !candidate.approval ||
      typeof candidate.approval !== "object"
    ) {
      continue;
    }
    return candidate as ApprovalPendingExecution;
  }
  return null;
}

/** PL-103: факт старта отложенного плана (защита от повторного запуска). */
export function markApprovalExecutionStarted(requestId: string, runId: string | null): number | null {
  return recordAudit({
    action: APPROVAL_EXECUTION_STARTED_ACTION,
    targetType: "approval",
    target: requestId,
    actor: "system",
    source: "approval-panel",
    details: { requestId, runId },
  });
}

/** PL-103: был ли уже запущен отложенный план по этому запросу. */
export function hasApprovalExecutionStarted(requestId: string): boolean {
  return (
    readAuditLog({
      action: APPROVAL_EXECUTION_STARTED_ACTION,
      target: requestId,
      limit: 1,
    }).total > 0
  );
}

/**
 * QW-3: фиксирует эскалацию ожидающего запроса из Telegram. Решение при этом
 * не принимается — запись нужна оператору/аудиту, а само ожидание сохраняется.
 */
export function recordApprovalEscalation(
  requestId: string,
  actor = "system",
  source = "telegram",
  note: string | null = null,
): boolean {
  const current = getApproval(requestId);
  if (!current || current.status !== "pending") return false;
  recordAudit({
    action: APPROVAL_ESCALATED_ACTION,
    targetType: "approval",
    target: current.requestId,
    actor,
    source,
    details: {
      requestId: current.requestId,
      taskName: current.taskName,
      riskClass: current.riskClass,
      runRef: current.runRef,
      note: optionalString(note),
    },
  });
  return true;
}

/**
 * PL-98: результат автоматической проверки tamper-evident цепочки ledger-а.
 * Наследует поля `GateOutcomeChain` и добавляет метаданные самого факта проверки.
 */
export interface GateLedgerVerification extends GateOutcomeChain {
  /** ISO-время проверки. */
  checkedAt: string;
  /** Инициатор: startup | self-analysis:tool | self-analysis:rpc | ... */
  source: string;
  /** id строки аудита (null, если записать не удалось). */
  auditId: number | null;
}

let lastGateLedgerVerification: GateLedgerVerification | null = null;

/**
 * PL-98: проверяет ВСЮ цепочку gate_outcomes и фиксирует результат в журнале
 * аудита. Никогда не бросает исключение: старт плагина и отчёты не должны
 * падать из-за повреждённого ledger-а. Возвращает результат и кэширует его
 * для `getLastGateLedgerVerification()`.
 */
export function verifyGateLedgerIntegrity(source = "startup"): GateLedgerVerification {
  const checkedAt = new Date().toISOString();
  let chain: GateOutcomeChain;
  try {
    chain = verifyGateOutcomeChain();
  } catch (err) {
    chain = {
      ok: false,
      length: 0,
      brokenAt: null,
      reason: `не удалось проверить цепочку: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const auditId = recordAudit({
    action: "gate_ledger.verify",
    targetType: "ledger",
    target: "gate_outcomes",
    actor: "system",
    source,
    details: {
      ok: chain.ok,
      length: chain.length,
      brokenAt: chain.brokenAt,
      reason: chain.reason ?? null,
      checkedAt,
    },
  });
  const result: GateLedgerVerification = { ...chain, checkedAt, source, auditId };
  lastGateLedgerVerification = result;
  if (!result.ok) {
    try {
      console.error(
        `[gate-ledger] цепочка повреждена (${result.source}): ${result.reason ?? `разрыв в записи ${result.brokenAt}`}`,
      );
    } catch {
      // console недоступен — результат всё равно записан в аудит и отчёт.
    }
  }
  return result;
}

/** PL-98: результат последней автопроверки цепочки в этом процессе. */
export function getLastGateLedgerVerification(): GateLedgerVerification | null {
  return lastGateLedgerVerification;
}
