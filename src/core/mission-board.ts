import { createHash } from "node:crypto";
import { redactSecretsInText } from "./secrets.js";
import { sanitizeName } from "../types.js";
import { decideApprovalPanel, listApprovalPanel } from "./approval-api.js";
import { getApproval } from "./audit.js";
import { listGateOutcomes } from "../db/runs-repo.js";
import { saveTaskDefinition, type TaskDefinition } from "../task-transfer.js";

/**
 * Missions board (PROD-9): преобразования «одобрение + gate-исход +
 * worktree → карточка ревью». Чистые строители не ходят в БД и ОС; рантайм-
 * фабрика createMissionBoardRuntime собирает deps дашборда поверх approval-api
 * и durable-ledger (ST-88.1: проводка живёт здесь, не в index.ts). Детальная
 * логика: маскировка секретов/опасных путей, подбор gate-исхода, сортировка
 * и построение спецификации follow-up задачи из inline-комментария.
 *
 * Auto-merge запрещён по карточке задачи: карточка всегда несёт
 * `autoMerge: false`, а approve/reject идут через общий approval-api.
 */

export const MISSION_BOARD_SCHEMA_VERSION = 1;
export const MISSION_BOARD_FORMAT = "agent-steward.mission-board";
/** Тот же предел, что у сохранённого diff одобрения (QW-3). */
export const MISSION_DIFF_MAX_CHARS = 4000;
export const MISSION_COMMENT_MAX_CHARS = 2000;

/** Структурный вид записи одобрения (ApprovalRecord из audit.ts). */
export interface MissionApprovalLike {
  requestId: string;
  taskName: string;
  riskClass: string;
  runRef?: string | null;
  reason?: string | null;
  status: string;
  decision?: string | null;
  decidedBy?: string | null;
  decidedAt?: string | null;
  createdAt: string;
  diff?: string | null;
}

/** Структурный вид gate-исхода (GateOutcomeRecord из db/runs-repo.ts). */
export interface MissionGateOutcomeLike {
  runId?: string | null;
  outcomeKey?: string | null;
  taskType?: string | null;
  verdict?: string | null;
  gateType?: string | null;
  /** В ledger хранится числом 0/1, в памяти может быть boolean — нормализуем в карточке. */
  firstPass?: boolean | number | null;
  routeReason?: string | null;
  routeSource?: string | null;
  executor?: string | null;
  modelVersion?: string | null;
  costUsd?: number | null;
  tokens?: number | null;
  createdAt?: string | null;
}

/** Сводка worktree прогона (резолвер инжектируется вызывающим кодом). */
export interface MissionWorktreeLike {
  branch?: string | null;
  baseCommit?: string | null;
  path?: string | null;
}

export interface MissionGateSummary {
  verdict: string | null;
  gateType: string | null;
  firstPass: boolean | null;
  routeReason: string | null;
  routeSource: string | null;
  executor: string | null;
  modelVersion: string | null;
}

export interface MissionCard {
  requestId: string;
  taskName: string;
  status: string;
  riskClass: string;
  runRef: string | null;
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  /** Diff worktree-прогона: секреты замаскированы, длина ≤ 4000. */
  diff: string;
  gate: MissionGateSummary | null;
  /** Честность подбора gate-исхода: точное совпадение по запуску или по имени задачи. */
  gateMatch: "runRef" | "taskType" | null;
  cost: { tokens: number | null; costUsd: number | null } | null;
  worktree: { branch: string | null; baseCommit: string | null; path: string | null } | null;
  /** Auto-merge запрещён карточкой PROD-9 — всегда false. */
  autoMerge: false;
}

export interface MissionBoard {
  schemaVersion: typeof MISSION_BOARD_SCHEMA_VERSION;
  format: typeof MISSION_BOARD_FORMAT;
  generatedAt: string;
  totalCount: number;
  pendingCount: number;
  cards: MissionCard[];
}

/** Спецификация follow-up задачи из inline-комментария ревьюера. */
export interface MissionFollowUpSpec {
  name: string;
  schedule: string;
  prompt: string;
  triggerType: "once";
  runAt: string;
  /** Follow-up создаётся в паузе: запуск — только явным действием владельца. */
  paused: true;
  priority: number;
}

/** Маскирует секреты в diff и обрезает до предела сохранённого diff (QW-3). */
export function maskMissionDiff(diff: string | null | undefined): string {
  if (!diff) return "";
  const masked = redactSecretsInText(diff);
  return masked.length > MISSION_DIFF_MAX_CHARS ? masked.slice(0, MISSION_DIFF_MAX_CHARS) : masked;
}

/**
 * Срезает абсолютный префикс пути: остаются последние два сегмента.
 * Полные пути вида C:\Users\<user>\... не должны попадать в карточку/лог.
 */
export function maskMissionPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const segments = path
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0) return null;
  return segments.slice(-2).join("/");
}

function toGateSummary(outcome: MissionGateOutcomeLike): MissionGateSummary {
  return {
    verdict: outcome.verdict ?? null,
    gateType: outcome.gateType ?? null,
    firstPass:
      typeof outcome.firstPass === "boolean"
        ? outcome.firstPass
        : typeof outcome.firstPass === "number"
          ? outcome.firstPass !== 0
          : null,
    routeReason: outcome.routeReason ?? null,
    routeSource: outcome.routeSource ?? null,
    executor: outcome.executor ?? null,
    modelVersion: outcome.modelVersion ?? null,
  };
}

/**
 * Подбирает самый свежий подходящий gate-исход для одобрения:
 * сначала точное совпадение по запуску (runId/outcomeKey == runRef),
 * затем — свежий исход с тем же taskType. Возвращает null, если данных нет:
 * карточка честно показывает gateMatch=null вместо выдуманного маршрута.
 */
export function resolveMissionGateOutcome(
  approval: MissionApprovalLike,
  outcomes: readonly MissionGateOutcomeLike[],
): { outcome: MissionGateOutcomeLike; match: "runRef" | "taskType" } | null {
  const byRecency = [...outcomes].sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
  const runRef = approval.runRef ?? null;
  if (runRef) {
    const exact = byRecency.find((o) => o.runId === runRef || o.outcomeKey === runRef);
    if (exact) return { outcome: exact, match: "runRef" };
  }
  const byTask = byRecency.find((o) => o.taskType != null && o.taskType === approval.taskName);
  if (byTask) return { outcome: byTask, match: "taskType" };
  return null;
}

/** Собирает одну карточку ревью. Чистая функция, входов достаточно для тестов. */
export function buildMissionCard(input: {
  approval: MissionApprovalLike;
  gateOutcome?: MissionGateOutcomeLike | null;
  gateMatch?: "runRef" | "taskType" | null;
  worktree?: MissionWorktreeLike | null;
}): MissionCard {
  const { approval } = input;
  const outcome = input.gateOutcome ?? null;
  return {
    requestId: approval.requestId,
    taskName: approval.taskName,
    status: approval.status,
    riskClass: approval.riskClass,
    runRef: approval.runRef ?? null,
    reason: approval.reason ?? null,
    createdAt: approval.createdAt,
    decidedAt: approval.decidedAt ?? null,
    decidedBy: approval.decidedBy ?? null,
    diff: maskMissionDiff(approval.diff),
    gate: outcome ? toGateSummary(outcome) : null,
    gateMatch: outcome ? (input.gateMatch ?? null) : null,
    cost: outcome ? { tokens: outcome.tokens ?? null, costUsd: outcome.costUsd ?? null } : null,
    worktree: input.worktree
      ? {
          branch: input.worktree.branch ?? null,
          baseCommit: input.worktree.baseCommit ?? null,
          path: maskMissionPath(input.worktree.path),
        }
      : null,
    autoMerge: false,
  };
}

/**
 * Собирает доску миссий: pending-карточки первыми, затем по убыванию
 * createdAt (тай-брейк — requestId по возрастанию, чтобы вывод был
 * воспроизводимым при одинаковых метках времени).
 */
export function buildMissionBoard(input: {
  approvals: readonly MissionApprovalLike[];
  gateOutcomes?: readonly MissionGateOutcomeLike[];
  worktreesByRunRef?: Readonly<Record<string, MissionWorktreeLike>>;
  generatedAt?: string;
  limit?: number;
}): MissionBoard {
  const outcomes = input.gateOutcomes ?? [];
  const cards = input.approvals.map((approval) => {
    const resolved = resolveMissionGateOutcome(approval, outcomes);
    const worktree = approval.runRef ? (input.worktreesByRunRef?.[approval.runRef] ?? null) : null;
    return buildMissionCard({
      approval,
      gateOutcome: resolved?.outcome ?? null,
      gateMatch: resolved?.match ?? null,
      worktree,
    });
  });
  cards.sort((a, b) => {
    const rank = (c: MissionCard): number => (c.status === "pending" ? 0 : 1);
    const byStatus = rank(a) - rank(b);
    if (byStatus !== 0) return byStatus;
    const byDate = String(b.createdAt).localeCompare(String(a.createdAt));
    if (byDate !== 0) return byDate;
    return a.requestId.localeCompare(b.requestId);
  });
  const limit =
    typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0
      ? Math.floor(input.limit)
      : cards.length;
  const sliced = cards.slice(0, limit);
  return {
    schemaVersion: MISSION_BOARD_SCHEMA_VERSION,
    format: MISSION_BOARD_FORMAT,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    totalCount: sliced.length,
    pendingCount: sliced.filter((c) => c.status === "pending").length,
    cards: sliced,
  };
}

/** Валидирует inline-комментарий ревьюера: непустой, в пределах лимита. */
export function validateMissionComment(comment: unknown): { ok: true; comment: string } | { ok: false; error: string } {
  if (typeof comment !== "string") return { ok: false, error: "Комментарий должен быть строкой." };
  const trimmed = comment.trim();
  if (!trimmed) return { ok: false, error: "Комментарий пустой." };
  if (trimmed.length > MISSION_COMMENT_MAX_CHARS) {
    return { ok: false, error: `Комментарий длиннее ${MISSION_COMMENT_MAX_CHARS} символов.` };
  }
  return { ok: true, comment: trimmed };
}

/**
 * Превращает inline-комментарий в спецификацию follow-up задачи.
 * Имя детерминировано (задача + короткий хэш requestId/комментария), задача
 * ставится на паузу и на далёкий once-запуск — выполняется только после
 * явного снятия с паузы владельцем. Комментарий маскируется от секретов,
 * как и diff.
 */
export function followUpTaskFromComment(input: {
  card: MissionCard;
  comment: string;
  author?: string | null;
}): MissionFollowUpSpec {
  const { card } = input;
  const comment = redactSecretsInText(input.comment.trim());
  const hash = createHash("sha256").update(`${card.requestId}\n${comment}`).digest("hex").slice(0, 8);
  const gateLine = card.gate
    ? `gate: ${card.gate.verdict ?? "null"} (${card.gate.gateType ?? "null"}, маршрут: ${card.gate.routeReason ?? "не указан"})`
    : "gate: нет данных";
  const costLine = card.cost
    ? `стоимость прогона: tokens=${card.cost.tokens ?? "null"}, costUsd=${card.cost.costUsd ?? "null"}`
    : "стоимость прогона: нет данных";
  const authorLine = input.author ? `\nАвтор комментария: ${input.author}` : "";
  const prompt = [
    `Follow-up по ревью миссии (PROD-9).`,
    `Задача: ${card.taskName}`,
    `Запрос одобрения: ${card.requestId} (статус: ${card.status}, риск: ${card.riskClass})`,
    `RunRef: ${card.runRef ?? "не указан"}`,
    gateLine,
    costLine,
    `Комментарий ревьюера:${authorLine}`,
    comment,
    `Выполни follow-up по комментарию выше. Auto-merge запрещён: изменения только через отдельное одобрение.`,
  ].join("\n");
  return {
    name: sanitizeName(`${card.taskName}-followup-${hash}`),
    schedule: "",
    prompt,
    triggerType: "once",
    runAt: "2030-01-01T00:00:00.000Z",
    paused: true,
    priority: 5,
  };
}

/** PROD-9: зависимости рантайм-фабрики доски миссий для дашборда. */
export interface MissionBoardRuntimeDeps {
  /**
   * `schedulerCreateTask` из index.ts: регистрация задачи в ОС-планировщике.
   * Принимает позиционный массив аргументов (см. buildSchedulerCreateArgs) —
   * сигнатура остаётся во владельце index.ts, здесь только вызов.
   */
  scheduleTask: (args: unknown[]) => Promise<unknown>;
}

/**
 * PROD-9: фабрика DashboardDeps для доски миссий (ST-88.1: проводка живёт
 * здесь, а не в index.ts). Gate-исходы — из durable-ledger, решения — через
 * approval-api (аудит + restart-семантика), follow-up — paused-задача тем же
 * путём, что импорт pipeline.
 */
export function createMissionBoardRuntime(deps: MissionBoardRuntimeDeps) {
  return {
    getMissions: async (): Promise<MissionBoard> =>
      buildMissionBoard({
        approvals: listApprovalPanel({ limit: 200 }).approvals,
        gateOutcomes: listGateOutcomes(500),
      }),
    decideMission: async (requestId: string, decision: "approve" | "reject", decidedBy: string) => {
      const result = await decideApprovalPanel(requestId, decision, decidedBy, {
        source: "dashboard-missions",
      });
      return { success: result.success, error: result.error, restart: result.restart };
    },
    createMissionFollowUp: async (input: { requestId: string; comment: string; author?: string | null }) => {
      const approval = getApproval(input.requestId);
      if (!approval) throw new Error(`Одобрение не найдено: ${input.requestId}`);
      const spec = followUpTaskFromComment({
        card: buildMissionCard({ approval }),
        comment: input.comment,
        author: input.author,
      });
      const def: TaskDefinition = {
        name: spec.name,
        schedule: spec.schedule,
        prompt: spec.prompt,
        triggerType: spec.triggerType,
        runAt: spec.runAt,
        paused: spec.paused,
        priority: spec.priority,
      };
      await deps.scheduleTask(buildSchedulerCreateArgs(def));
      await saveTaskDefinition(def);
      return { taskName: def.name, paused: true };
    },
  };
}

/** Позиционные аргументы schedulerCreateTask (тот же порядок, что в cli persistDefinition). */
function buildSchedulerCreateArgs(def: TaskDefinition): unknown[] {
  return [
    def.name,
    def.schedule,
    def.prompt,
    def.timeoutSeconds,
    def.workingDirectory,
    def.retryCount,
    def.retryDelay,
    def.qualityGate,
    def.nextTaskOnSuccess,
    def.nextTaskOnError,
    def.triggerType,
    def.watchPath,
    def.dependsOn,
    def.model,
    def.priority,
    def.beforeScript,
    def.afterScript,
    def.mcpEvent,
    def.workspaceId,
    def.allowedTools,
    def.deniedTools,
    def.matrix,
    def.matrixParentId,
    "create",
    def.timezone,
    def.notBefore,
    def.notAfter,
    def.pausedUntil,
    def.runAt,
    def.session,
    def.sessionId,
    def.sessionMaxRuns,
    {
      activeDays: def.activeDays,
      windowPolicy: def.windowPolicy,
      watchGlobs: def.watchGlobs,
      watchIgnore: def.watchIgnore,
      gitBranch: def.gitBranch,
      gitPaths: def.gitPaths,
      gitIgnore: def.gitIgnore,
      gitPollSeconds: def.gitPollSeconds,
    },
    def.runWhenLoggedOff,
    def.paused,
    def.legacyShell,
    def.worktree,
    def.guards,
    def.tokenBudget,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    def.runner,
  ];
}
