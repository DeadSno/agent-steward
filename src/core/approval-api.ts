/**
 * PL-95: фасад очереди одобрений для RPC и GUI.
 *
 * Очередь живёт в журнале аудита (ARCH-7.1), отдельной таблицы нет.
 * Фасад не меняет семантику `audit.ts`: он только ограничивает размер
 * выборки, проверяет ввод и возвращает предсказуемые ошибки вместо
 * исключений на границе RPC.
 */
import fs from "node:fs";
import {
  decideApproval,
  getApproval,
  hasApprovalExecutionStarted,
  listApprovals,
  readApprovalPendingExecution,
  type ApprovalRecord,
} from "./audit.js";
import { executeApprovedPlan, type ResumeDurableExecutionOptions } from "./run-panel-api.js";
import { notifyApprovalRequested } from "../notifications.js";
import type { ChannelDeliveryResult } from "../notifications.js";

export type ApprovalPanelRecord = ApprovalRecord;

export interface ApprovalPanelResult {
  success: boolean;
  approvals: ApprovalPanelRecord[];
  error?: string;
}

export interface ApprovalDecisionResult {
  success: boolean;
  approval?: ApprovalPanelRecord;
  error?: string;
  /** PL-103: что произошло с отложенным планом после решения. */
  restart?: "auto" | "manual" | "failed" | "skipped";
  /** Run, созданный авто-перезапуском. */
  restartRunId?: string | null;
  /** Причина, по которой авто-перезапуск недоступен/завершился ошибкой. */
  restartError?: string;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

function clampLimit(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(parsed)));
}

/** Список запросов одобрения для панели (новые сверху, с ограничением). */
export function listApprovalPanel(options: { limit?: unknown } = {}): ApprovalPanelResult {
  try {
    return { success: true, approvals: listApprovals(clampLimit(options.limit)) };
  } catch (err) {
    return {
      success: false,
      approvals: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Принятие решения по запросу. Повторное решение не перезаписывает первое.
 *
 * PL-103: approve для запроса с сохранённым отложенным планом запускает его
 * автоматически; для планов с внешними эффектами честно возвращает `manual`.
 */
export async function decideApprovalPanel(
  requestId: unknown,
  decision: unknown,
  decidedBy?: unknown,
  options: ResumeDurableExecutionOptions = {},
): Promise<ApprovalDecisionResult> {
  if (typeof requestId !== "string" || requestId.trim() === "") {
    return { success: false, error: "requestId is required" };
  }
  if (decision !== "approve" && decision !== "reject") {
    return { success: false, error: "decision must be approve or reject" };
  }
  const id = requestId.trim();
  try {
    const before = getApproval(id);
    if (!before) {
      return { success: false, error: "approval request not found" };
    }
    const approval = decideApproval(id, decision, {
      actor: typeof decidedBy === "string" && decidedBy.trim() ? decidedBy.trim() : "gui",
      source: options.source ?? "approval-panel",
    });
    if (!approval) {
      return { success: false, error: "approval request not found" };
    }
    const base: ApprovalDecisionResult = { success: true, approval };
    if (decision !== "approve" || before.status !== "pending" || hasApprovalExecutionStarted(id)) {
      return { ...base, restart: "skipped" };
    }
    const pending = readApprovalPendingExecution(id);
    if (!pending) {
      return {
        ...base,
        restart: "manual",
        restartError:
          "Для этого запроса нет сохранённого плана (внешние эффекты не сериализуются): запустите задачу вручную.",
      };
    }
    const executed = await executeApprovedPlan(id, pending, options);
    if (!executed.success) {
      return {
        ...base,
        restart: "failed",
        restartRunId: executed.run?.id ?? null,
        restartError: executed.error ?? "авто-перезапуск завершился ошибкой",
      };
    }
    return { ...base, restart: "auto", restartRunId: executed.run?.id ?? null };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Результат отправки карточки одобрения в каналы. */
export interface ApprovalNotificationPanelResult {
  success: boolean;
  /** true — хотя бы один канал принял сообщение. */
  sent: boolean;
  results: ChannelDeliveryResult[];
  error?: string;
}

const MAX_EVIDENCE_BYTES = 64 * 1024;

/** Читает дифф/отчёт из evidencePath, не бросая на недоступном файле. */
function readEvidenceDiff(evidencePath: string | null): string | null {
  if (!evidencePath) return null;
  try {
    const stat = fs.statSync(evidencePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_EVIDENCE_BYTES) return null;
    return fs.readFileSync(evidencePath, "utf8");
  } catch {
    return null;
  }
}

/**
 * ST-120.2: отправляет карточку одобрения (дифф + кнопки Approve/Reject).
 *
 * Читает запрос и сохранённый план из аудита, поэтому не требует, чтобы
 * вызывающий знал внутренний формат `ApprovalPendingExecution`. Если дифф
 * не передан явно и есть `evidencePath`, содержимое файла попадает в
 * сообщение (с ограничением размера в notifications).
 */
export async function notifyApprovalPanel(
  requestId: unknown,
  options: { diff?: string | null; includeDiff?: boolean; maxDiffChars?: number } = {},
): Promise<ApprovalNotificationPanelResult> {
  if (typeof requestId !== "string" || requestId.trim() === "") {
    return { success: false, sent: false, results: [], error: "requestId is required" };
  }
  const id = requestId.trim();
  try {
    const approval = getApproval(id);
    if (!approval) {
      return { success: false, sent: false, results: [], error: "approval request not found" };
    }
    if (approval.status !== "pending") {
      return { success: false, sent: false, results: [], error: `approval request is ${approval.status}` };
    }
    const pending = readApprovalPendingExecution(id);
    const diff = options.diff ?? readEvidenceDiff(pending?.evidencePath ?? null);
    const results = await notifyApprovalRequested({
      approval,
      plan: pending?.plan ?? null,
      diff,
      includeDiff: options.includeDiff,
      maxDiffChars: options.maxDiffChars,
    });
    const sent = results.some((item) => item.ok);
    return {
      success: sent,
      sent,
      results,
      ...(sent ? {} : { error: results[0]?.error ?? "нет включённого Telegram-канала" }),
    };
  } catch (err) {
    return {
      success: false,
      sent: false,
      results: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
