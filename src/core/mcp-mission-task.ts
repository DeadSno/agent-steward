/**
 * PROD-18: длинные миссии как MCP Tasks + одобрения через elicitation.
 *
 * Доменная логика вынесена из адаптера (ST-88.1): здесь нет импортов SDK.
 * Адаптер (`src/mcp.ts`) только связывает executor с реальным taskStore,
 * панелями одобрений и elicitation конкретного MCP-сеанса.
 *
 * Границы честности (важно для доков):
 * - Task — только для инструментов из MCP_TASK_TOOL_NAMES; прочие остаются
 *   обычными синхронными tools/call (execution.taskSupport = 'forbidden').
 * - Хранилище задач живёт в памяти stdio-процесса: рестарт процесса теряет
 *   задачи. Это осознанный минимум для локального адаптера, не durable-слой.
 * - Elicitation работает только если клиент заявил capability
 *   `elicitation.form`; иначе одобрение остаётся доступно через дашборд/
 *   Telegram, а задача фиксирует `pending-elicitation-unsupported-client`.
 * - Никаких sampling/roots/logging: только tasks/* и elicitation/create.
 */
import type { ApprovalDecision, ApprovalRecord } from "./audit.js";
import { safeText } from "./routing-spend.js";

export const MCP_MISSION_TASK_SCHEMA_VERSION = 1;

/** Инструменты, которые представляются как долгоживущие MCP-задачи. */
export const MCP_TASK_TOOL_NAMES: readonly string[] = ["run_task_now"];

export const MCP_MISSION_WAIT_ENV = "AGENT_STEWARD_MCP_MISSION_WAIT_MS";
export const MCP_MISSION_POLL_ENV = "AGENT_STEWARD_MCP_MISSION_POLL_MS";
export const MCP_SYNC_WAIT_ENV = "AGENT_STEWARD_MCP_SYNC_WAIT_MS";

const DEFAULT_MISSION_WAIT_MS = 30 * 60 * 1000;
const DEFAULT_SYNC_WAIT_MS = 5000;
const DEFAULT_POLL_MS = 1000;

function parseMsEnv(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

/**
 * Сколько executor ждёт терминального состояния миссии/одобрения.
 * Явная задача (клиент прислал `task.ttl`) — до 30 минут (настраивается);
 * синхронный fallback — минимум из того же капа и короткого sync-капа,
 * чтобы клиент без Tasks не блокировался на полчаса.
 */
export function missionWaitMs(env: NodeJS.ProcessEnv = process.env, explicitTask: boolean): number {
  const explicitCap = parseMsEnv(env[MCP_MISSION_WAIT_ENV], DEFAULT_MISSION_WAIT_MS, 1000, 60 * 60 * 1000);
  if (explicitTask) return explicitCap;
  const syncCap = parseMsEnv(env[MCP_SYNC_WAIT_ENV], DEFAULT_SYNC_WAIT_MS, 250, 60_000);
  return Math.min(explicitCap, syncCap);
}

export function missionPollMs(env: NodeJS.ProcessEnv = process.env): number {
  return parseMsEnv(env[MCP_MISSION_POLL_ENV], DEFAULT_POLL_MS, 50, 30_000);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/**
 * Достаёт runId из результата запуска. Обработчик run_task_now может вернуть
 * строку (JSON), объект с полем runId или обёртку {content: "<json>"} —
 * ищем на глубине до двух уровней, никогда не бросаем.
 */
export function extractStartedRunInfo(result: unknown): { runId: string | null } {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): string | null => {
    if (depth > 2 || value === null || value === undefined || seen.has(value)) return null;
    seen.add(value);
    const parsed = parseMaybeJson(value);
    if (typeof parsed === "string") return null;
    const record = asRecord(parsed);
    if (!record) return null;
    const direct = record.runId;
    if (typeof direct === "string" && direct.trim()) return direct;
    for (const key of ["content", "result", "data"]) {
      const found = visit(record[key], depth + 1);
      if (found) return found;
    }
    return null;
  };
  try {
    return { runId: visit(result, 0) };
  } catch {
    return { runId: null };
  }
}

export interface PendingApprovalMatch {
  taskName: string | null;
  runId: string | null;
  /** ISO — одобрения старше запуска не считаем своими. */
  sinceIso: string;
}

/**
 * Ожидающие одобрения, относящиеся к этому запуску: то же имя задачи,
 * ссылка на запуск совпадает (или не проставлена), создано не раньше старта.
 */
export function findPendingApprovalsFor(
  approvals: readonly ApprovalRecord[],
  match: PendingApprovalMatch,
): ApprovalRecord[] {
  if (!match.taskName) return [];
  return approvals.filter((approval) => {
    if (approval.status !== "pending") return false;
    if (approval.taskName !== match.taskName) return false;
    if (approval.createdAt < match.sinceIso) return false;
    if (match.runId && approval.runRef && approval.runRef !== match.runId) return false;
    return true;
  });
}

export interface ElicitationFormParams {
  mode: "form";
  message: string;
  requestedSchema: {
    type: "object";
    properties: {
      decision: {
        type: "string";
        title: string;
        enum: ApprovalDecision[];
        default: "reject";
      };
    };
    required: string[];
  };
}

/**
 * Форма elicitation на одно одобрение. default='reject' — безопасная умолчальная
 * ветка: клиент, который просто нажал Enter, не одобряет необратимое действие.
 */
export function buildElicitationParams(approval: ApprovalRecord): ElicitationFormParams {
  const taskName = safeText(approval.taskName) ?? approval.requestId;
  const reason = safeText(approval.reason)?.slice(0, 300) ?? "";
  return {
    mode: "form",
    message: `Approval required for task "${taskName}" (risk ${approval.riskClass}): ${reason}`.trim(),
    requestedSchema: {
      type: "object",
      properties: {
        decision: {
          type: "string",
          title: "Decision",
          enum: ["approve", "reject"],
          default: "reject",
        },
      },
      required: ["decision"],
    },
  };
}

export interface MissionApprovalEvent {
  requestId: string;
  action: string;
  restart?: string;
}

export interface MissionTaskSummary {
  schemaVersion: number;
  tool: string;
  taskName: string | null;
  runId: string | null;
  missionState: string;
  approvals: MissionApprovalEvent[];
  waitedMs: number;
  elicitationSupported: boolean;
  handlerResult: string | null;
}

export interface MissionTaskStorePort {
  updateTaskStatus(taskId: string, status: string, statusMessage?: string): Promise<void>;
  storeTaskResult(taskId: string, status: "completed" | "failed", result: unknown): Promise<void>;
  getTask?(taskId: string): Promise<{ status?: string } | null>;
}

export interface MissionTaskExecutorDeps {
  executeTool: (args: unknown) => Promise<unknown>;
  listApprovals: () => readonly ApprovalRecord[];
  decideApproval: (
    requestId: string,
    decision: ApprovalDecision,
    decidedBy: string,
    options?: { source?: string },
  ) => Promise<{ success: boolean; error?: string; restart?: string }>;
  elicitInput: (params: ElicitationFormParams) => Promise<{ action?: string; content?: Record<string, unknown> }>;
  elicitationSupported: () => boolean;
  /** Терминальный статус запуска (passed/failed/cancelled) или null, если ещё идёт/неизвестен. */
  getRunState?: (runId: string) => string | null;
  taskStore: MissionTaskStorePort;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  waitMs: number;
  pollMs: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncateHandlerResult(result: unknown): string | null {
  if (result === null || result === undefined) return null;
  const text = typeof result === "string" ? result : JSON.stringify(result);
  if (!text) return null;
  return safeText(text.slice(0, 4000));
}

function isDecision(value: unknown): value is ApprovalDecision {
  return value === "approve" || value === "reject";
}

/**
 * Executor одной миссии-задачи: запускает инструмент, затем в пределах
 * waitMs наблюдает одобрения этого запуска. Находит первое нерешённое
 * одобрение и (при поддержке клиентом) спрашивает его через elicitation;
 * отказ/отмена elicitation не решает ничего — одобрение остаётся pending,
 * а каналы дашборда/Telegram продолжают работать как раньше.
 */
export function createMissionTaskExecutor(deps: MissionTaskExecutorDeps) {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;

  return async function runMissionTask(
    taskId: string,
    args: unknown,
    options: { toolName?: string } = {},
  ): Promise<MissionTaskSummary> {
    const toolName = options.toolName ?? MCP_TASK_TOOL_NAMES[0] ?? "run_task_now";
    const startedAtMs = now();
    const sinceIso = new Date(startedAtMs).toISOString();
    const argsRecord = asRecord(args);
    const taskName = typeof argsRecord?.name === "string" ? argsRecord.name : null;
    const events: MissionApprovalEvent[] = [];
    let elicitationFails = false;

    const summary = (overrides: Partial<MissionTaskSummary>): MissionTaskSummary => ({
      schemaVersion: MCP_MISSION_TASK_SCHEMA_VERSION,
      tool: toolName,
      taskName,
      runId: null,
      missionState: "still-running-at-wait-cap",
      approvals: events,
      waitedMs: now() - startedAtMs,
      elicitationSupported: deps.elicitationSupported(),
      handlerResult: null,
      ...overrides,
    });

    const storeTextResult = async (status: "completed" | "failed", text: string): Promise<void> => {
      await deps.taskStore.storeTaskResult(taskId, status, {
        content: [{ type: "text", text }],
      });
    };

    let handlerResult: unknown;
    try {
      handlerResult = await deps.executeTool(args);
    } catch (err) {
      const message = safeText(err instanceof Error ? err.message : String(err)) ?? "tool execution failed";
      const failed = summary({ missionState: "launch-failed", handlerResult: message });
      await storeTextResult("failed", JSON.stringify(failed, null, 2)).catch(() => undefined);
      return failed;
    }

    const { runId } = extractStartedRunInfo(handlerResult);
    const match: PendingApprovalMatch = { taskName, runId, sinceIso };
    const seenPending = new Set<string>();
    const handled = new Set<string>();
    let missionState = "still-running-at-wait-cap";

    for (;;) {
      if (now() - startedAtMs >= deps.waitMs) break;

      if (deps.taskStore.getTask) {
        try {
          const current = await deps.taskStore.getTask(taskId);
          if (current?.status === "cancelled") {
            return summary({ missionState: "cancelled", runId, handlerResult: truncateHandlerResult(handlerResult) });
          }
        } catch {
          // Статус недоступен — продолжаем наблюдение, задача не теряется.
        }
      }

      let pending: ApprovalRecord[] = [];
      try {
        pending = findPendingApprovalsFor(deps.listApprovals(), match);
      } catch {
        pending = [];
      }
      const pendingIds = new Set(pending.map((approval) => approval.requestId));

      // Одобрение, которое мы видели pending, больше не pending и мы его не
      // решали — значит, решение принято снаружи (дашборд/Telegram/CLI).
      for (const seenId of seenPending) {
        if (!pendingIds.has(seenId) && !handled.has(seenId)) {
          handled.add(seenId);
          events.push({ requestId: seenId, action: "decided-externally" });
        }
      }
      for (const id of pendingIds) seenPending.add(id);

      const target = pending.find((approval) => !handled.has(approval.requestId));
      if (target) {
        handled.add(target.requestId);
        if (!deps.elicitationSupported() || elicitationFails) {
          events.push({ requestId: target.requestId, action: "pending-elicitation-unsupported-client" });
        } else {
          try {
            await deps.taskStore.updateTaskStatus(
              taskId,
              "input_required",
              "Awaiting approval decision via elicitation",
            );
          } catch {
            // Статус — подсказка клиенту; сбой не должен ломать elicitation.
          }
          let elicitResult: { action?: string; content?: Record<string, unknown> } | undefined;
          try {
            elicitResult = await deps.elicitInput(buildElicitationParams(target));
          } catch {
            elicitationFails = true;
            events.push({ requestId: target.requestId, action: "elicitation-error" });
          }
          if (elicitResult) {
            const decision = elicitResult.content?.decision;
            if (elicitResult.action === "accept" && isDecision(decision)) {
              try {
                const outcome = await deps.decideApproval(target.requestId, decision, "mcp-elicitation", {
                  source: "mcp-elicitation",
                });
                events.push({
                  requestId: target.requestId,
                  action: `elicited-${decision}`,
                  ...(outcome.restart ? { restart: outcome.restart } : {}),
                });
                if (outcome.success) missionState = "approval-decided";
              } catch {
                events.push({ requestId: target.requestId, action: "elicitation-decide-failed" });
              }
            } else {
              events.push({
                requestId: target.requestId,
                action: `elicitation-${elicitResult.action ?? "error"}`,
              });
            }
          }
          try {
            await deps.taskStore.updateTaskStatus(taskId, "working");
          } catch {
            // См. комментарий про input_required выше.
          }
        }
      }

      if (missionState === "approval-decided") break;

      const runState = runId && deps.getRunState ? safeRunState(deps.getRunState, runId) : null;
      if (runState) {
        missionState = `terminal:${runState}`;
        break;
      }

      await sleep(deps.pollMs);
    }

    const completed = summary({
      missionState,
      runId,
      handlerResult: truncateHandlerResult(handlerResult),
    });
    await storeTextResult("completed", JSON.stringify(completed, null, 2));
    return completed;
  };
}

function safeRunState(getRunState: (runId: string) => string | null, runId: string): string | null {
  try {
    return getRunState(runId);
  } catch {
    return null;
  }
}
