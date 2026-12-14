import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_ERROR_STREAK_PAUSE,
  extractCreateIntentPaths,
  runTaskNow,
  shouldPauseAfterConsecutiveErrors,
} from "./scheduler/run-now.js";
import { createSchedulerBackend } from "./scheduler/index.js";
import { notifyTaskCompletion, notifyInflightBudgetExceeded } from "../notifications.js";
import {
  finishRun,
  getHistoryForBudget,
  getLatestHistoryByTask,
  isProcessAlive,
  listRunningRecords,
  normalizeErrorText,
  recordRun,
  startRun,
} from "../db/history-repo.js";
import { getDb, withTransaction } from "../db/index.js";
import { recordGateVerdict } from "../db/capability-repo.js";
import { inferTaskClassFromTools, resolveModelProfile } from "./model-profile.js";
import { markInterruptedRunWithPartialEdits } from "../db/run-journal.js";
import { deleteSetting, decrementCounterSetting } from "../db/settings-repo.js";
import { getTask, listTasks } from "../db/tasks-repo.js";
import { getWorkspace } from "../workspaces.js";
import { loadSettings } from "../settings.js";
import {
  annotateDelegationFailure,
  classifyDelegationFailure,
  extractDelegationLogDiagnostics,
  sanitizeModelName,
  type DelegationLogDiagnostics,
} from "../delegation-contract.js";
import {
  BUDGET_GATE_SKIP_EXIT_CODE,
  evaluateInflightBudgetGate,
  evaluateRunBudgetGate,
  startOfUtcWeek,
} from "./budget.js";
import {
  createRun,
  finishRun as finishDurableRun,
  finishStep,
  findRunByMetadata,
  getStep,
  type GateVerdictValue,
} from "../db/runs-repo.js";
import {
  createRegisteredRunContext,
  triggerKindFor,
  validateRunContext,
  writeGateOutcome,
  type RunContext,
} from "./execution.js";
import { extractLastRunLog, readTaskLogTailSync } from "./mission.js";
import { rotateSessionIfNeeded } from "./session.js";
import type { TaskDefinition } from "../task-transfer.js";
import type { HistoryRecord } from "../history.js";
import { advanceMatrixAfterClone, finalizeMatrixIfComplete } from "./matrix.js";
import { appendStructuredLog } from "./structured-log.js";
import { collectOpenCodeUsage } from "./opencode-usage.js";
import { catalogPricePerMillion, zeroCostReason } from "./opencode-models.js";
import { estimateRunUsage } from "./usage-surface.js";
import {
  extractOpencodeExportAssistantTexts,
  extractOpencodeExportError,
  parseOpencodeExportUsage,
} from "../invokers/usage-parser.js";
import { resolveOpencodeExecutable } from "../invokers/agent-invoker.js";
import { recoverDelegationReportArtifact, resolveDelegationReportPath } from "./delegation-report.js";

type Status = "success" | "error" | "timeout" | "partial" | "skipped";

/**
 * ST-65.32: файлы, которые промпт прямо просит создать, но которых нет на
 * диске после успешного прогона. Раньше success означал только «агент
 * завершился с кодом 0», поэтому задача на запись отчёта могла не создать
 * артефакт и всё равно выглядеть успешной. Используем тот же разбор
 * create-intent, что и pre-flight SCOPE, чтобы не расходиться с планировщиком.
 */
export function missingCreatedArtifacts(prompt: string, cwd: string): string[] {
  return missingCreatedArtifactsIn(prompt, [cwd]);
}

/**
 * ST-128.11: один и тот же артефакт может быть создан в одноразовом git
 * worktree, а проверка выполнялась в родительской рабочей директории. Это
 * давало ложный partial/ST-65.32, хотя qualityGate уже видел файл. Проверяем
 * все известные корни запуска: worktree, его репозиторий, workspace и
 * workingDirectory. Файл считается созданным, если он есть хотя бы в одном.
 */
export function missingCreatedArtifactsIn(prompt: string, cwds: (string | undefined)[]): string[] {
  const roots = [
    ...new Set(
      cwds
        .map((cwd) => cwd?.trim())
        .filter((cwd): cwd is string => Boolean(cwd))
        .map((cwd) => path.resolve(cwd)),
    ),
  ];
  if (roots.length === 0) roots.push(process.cwd());
  return extractCreateIntentPaths(prompt).filter((item) => {
    if (path.isAbsolute(item)) return !fs.existsSync(item);
    return !roots.some((root) => fs.existsSync(path.resolve(root, item)));
  });
}

/**
 * ST-65.32: успешный прогон с отсутствующим ожидаемым файлом понижается до
 * partial. Так ответ агента «готово» не подменяет фактическое состояние
 * рабочей директории, а причина остаётся в истории запуска.
 */
function verifyCreatedArtifacts(
  definition: TaskDefinition | undefined,
  st: Status,
  error: string | null,
): { status: Status; error: string | null } {
  if (st !== "success" || !definition) return { status: st, error };
  const workspace = definition.workspaceId ? getWorkspace(definition.workspaceId) : undefined;
  const missing = missingCreatedArtifactsIn(definition.prompt, [
    process.env.AGENT_STEWARD_WORKTREE,
    process.env.AGENT_STEWARD_WORKTREE_REPO,
    workspace?.path,
    definition.workingDirectory,
    definition.workdir,
    process.cwd(),
  ]);
  if (missing.length === 0) return { status: st, error };
  const note = `ST-65.32: ожидаемые файлы не найдены: ${missing.join(", ")}`;
  return { status: "partial", error: error ? `${error}; ${note}` : note };
}

/**
 * Диагностика рекордера пишется в runs.jsonl: цепочки, DAG, повторы и
 * one-shot-очистка иначе не видны в машиночитаемом логе. Human-readable
 * вывод остаётся только в логе задачи; stdout `--start` не трогаем — обёртка
 * читает оттуда runId.
 */
function logRecorderEvent(
  event: string,
  task: string,
  details: {
    runId?: number;
    status?: string;
    error?: string;
    reason?: string;
    nextTask?: string;
  } = {},
): void {
  appendStructuredLog({
    event,
    task,
    runId: details.runId,
    status: details.status,
    error: details.error,
    reason: details.reason,
    nextTask: details.nextTask,
  });
}

/* ------------------------------------------------------------------------- *
 * PL-63: закрытие осиротевших запусков на старте рекордера.
 *
 * Crash recovery плагина (recoverInterruptedRuns) срабатывает при setup() и
 * при выдаче истории, но если плагин перезагрузили, а рекордер уже успел
 * создать --start-запись, она может сутки оставаться `running` (ARCH-7 ~49 ч).
 * Поэтому перед созданием новой записи рекордер сам закрывает просроченные
 * running-записи как interrupted и помечает возможные частичные правки.
 * ------------------------------------------------------------------------- */

/** Порог по умолчанию, если у задачи нет собственного timeoutSeconds. */
export const DEFAULT_RUN_TIMEOUT_SECONDS = 3600;

export interface RecoverStaleRunningOptions {
  /** Текущий момент (для тестов). */
  now?: Date;
  /** Порог для задач без timeoutSeconds. */
  defaultTimeoutSeconds?: number;
  /** Источник определения задачи (для тестов). */
  getDefinition?: (name: string) => TaskDefinition | undefined;
  /** Проверка жив ли владелец запуска (для тестов). */
  isAlive?: (pid: number) => boolean;
  /** Имя хоста, с которым сравнивается owner_host (для тестов). */
  hostname?: string;
}

export interface InterruptedRunningRecord {
  historyRunId: number;
  taskName: string;
  timeoutSeconds: number;
  durableRunId: string | null;
  partialWorktreeEdits: boolean;
  error: string;
  /** Причина закрытия: истёк таймаут или владелец завершён (PL-124). */
  cause: "timeout" | "deadOwner";
}

export interface RecoverStaleRunningResult {
  /** Сколько незавершённых записей проверено. */
  scanned: number;
  /** Сколько закрыто как interrupted. */
  recovered: number;
  /** Сколько оставлено running (порог не истёк). */
  keptAlive: number;
  /** Сколько закрыто по мёртвому владельцу (PL-124). */
  deadOwner: number;
  interrupted: InterruptedRunningRecord[];
}

/**
 * На старте рекордера находит `running`-записи старше timeoutSeconds задачи,
 * закрывает их как `interrupted` и помечает частичные правки в worktree.
 * Повтор не запускается автоматически — нужен явный ре-ран задачи.
 */
export function recoverStaleRunningOnRecorderStart(
  options: RecoverStaleRunningOptions = {},
): RecoverStaleRunningResult {
  const now = options.now ?? new Date();
  const timestamp = now.toISOString();
  const configuredDefault = options.defaultTimeoutSeconds;
  const defaultSeconds =
    typeof configuredDefault === "number" && Number.isFinite(configuredDefault) && configuredDefault > 0
      ? Math.floor(configuredDefault)
      : DEFAULT_RUN_TIMEOUT_SECONDS;
  const definitionOf = options.getDefinition ?? getTask;
  const isAlive = options.isAlive ?? isProcessAlive;
  const hostname = options.hostname ?? os.hostname();
  const running = listRunningRecords();
  const result: RecoverStaleRunningResult = {
    scanned: running.length,
    recovered: 0,
    keptAlive: 0,
    deadOwner: 0,
    interrupted: [],
  };
  if (running.length === 0) return result;

  const close = getDb().prepare(
    `UPDATE history SET status = 'interrupted', error = ?, finished_at = ?,
       duration_ms = ? WHERE id = ? AND finished_at IS NULL`,
  );
  const ownerOf = getDb().prepare("SELECT owner_pid, owner_host FROM history WHERE id = ?");

  withTransaction(() => {
    for (const record of running) {
      const taskTimeout = definitionOf(record.taskName)?.timeoutSeconds;
      const seconds =
        typeof taskTimeout === "number" && Number.isFinite(taskTimeout) && taskTimeout > 0
          ? Math.floor(taskTimeout)
          : defaultSeconds;
      const started = Date.parse(record.startedAt);
      const ageMs = Number.isFinite(started) ? Math.max(0, now.getTime() - started) : 0;

      // PL-124: живой владелец с истёкшим таймаутом закрывается по старой
      // age-логике (PL-63), но мёртвый владелец того же хоста закрывается сразу —
      // иначе запись висит running до следующего запуска рекордера/плагина.
      const owner = ownerOf.get(record.id) as
        { owner_pid: number | bigint | null; owner_host: string | null } | undefined;
      const ownerPid = owner?.owner_pid == null ? null : Number(owner.owner_pid);
      const ownerHost = owner?.owner_host == null ? null : String(owner.owner_host);
      const verifiableOwner = ownerPid != null && Number.isFinite(ownerPid) && ownerPid > 0 && ownerHost === hostname;
      if (verifiableOwner && !isAlive(ownerPid)) {
        const error = `PL-124: владелец завершён (pid=${ownerPid}), запуск оставался running; возможны частичные правки в worktree; требуется явный повтор`;
        close.run(error, timestamp, ageMs, record.id);
        const durable = findRunByMetadata("registeredHistoryId", record.id);
        result.recovered += 1;
        result.deadOwner += 1;
        result.interrupted.push({
          historyRunId: record.id,
          taskName: record.taskName,
          timeoutSeconds: seconds,
          durableRunId: durable?.id ?? null,
          partialWorktreeEdits: true,
          error,
          cause: "deadOwner",
        });
        logRecorderEvent("run.interrupted_dead_owner", record.taskName, {
          runId: record.id,
          status: "interrupted",
          reason: `PL-124; pid=${ownerPid}; durableRunId=${durable?.id ?? "none"}; explicitRetryRequired=true`,
        });
        continue;
      }

      if (ageMs < seconds * 1000) {
        result.keptAlive += 1;
        continue;
      }

      const elapsedSeconds = Math.max(0, Math.floor(ageMs / 1000));
      const error = `Прервано: ST-102.1: истёк timeoutSeconds=${seconds}с (прошло ${elapsedSeconds}с); возможны частичные правки в worktree; требуется явный повтор`;
      close.run(error, timestamp, ageMs, record.id);
      const durable = findRunByMetadata("registeredHistoryId", record.id);
      result.recovered += 1;
      result.interrupted.push({
        historyRunId: record.id,
        taskName: record.taskName,
        timeoutSeconds: seconds,
        durableRunId: durable?.id ?? null,
        partialWorktreeEdits: true,
        error,
        cause: "timeout",
      });
      logRecorderEvent("run.interrupted_partial", record.taskName, {
        runId: record.id,
        status: "interrupted",
        reason: `timeoutSeconds=${seconds}; durableRunId=${durable?.id ?? "none"}; explicitRetryRequired=true`,
      });
    }
  });

  // Durable-слой закрываем отдельно: сбой журнала не должен откатывать историю.
  for (const item of result.interrupted) {
    if (!item.durableRunId) continue;
    markInterruptedRunWithPartialEdits(item.durableRunId, {
      error: item.error,
      now: timestamp,
      partialWorktreeEdits: item.partialWorktreeEdits,
    });
  }

  return result;
}

/* ------------------------------------------------------------------------- *
 * ARCH-1.1/1.2/1.3: мост «зарегистрированная задача → durable-run путь».
 *
 * Рекордер раньше писал только history-таблицу. Теперь он строит RunContext из
 * определения задачи и проходит через createRun → finishStep → gate_outcomes —
 * тот же путь, что и ad-hoc миссия в core/execution.ts. Все вызовы защищены
 * try/catch: отказ durable-слоя не должен ломать историю/цепочки/уведомления.
 * ------------------------------------------------------------------------- */

export interface RegisteredRunBridge {
  runId: string;
  stepId: string | null;
  verdict: GateVerdictValue | null;
}

export interface RecordRegisteredRunOptions {
  /** Id history-записи из --start; связывается с durable UUID через metadata. */
  historyRunId?: number | null;
  status: "passed" | "failed" | "skipped";
  error?: string | null;
  /** ST-119.1: прогон прошёл, но гейт-файлы менялись — вердикт suspicious-pass. */
  gateVerdict?: GateVerdictValue | null;
  /** ARCH-1.3: путь к лог-файлу задачи — provenance записи гейта. */
  evidencePath?: string | null;
  gateType?: string | null;
  executor?: string | null;
  /** ST-58: тип задачи для Capability Map, если definition его не задаёт. */
  taskType?: string | null;
  /** ST-58: экономика прогона из `--finish` для EWMA карты. */
  costUsd?: number | null;
  /** B-1: токены пишутся в gate_outcomes вместе с вердиктом. */
  tokens?: number | null;
  timeMs?: number | null;
  model?: string | null;
}

/**
 * TI-4: единая семантика unknown для записываемых usage-значений.
 * Токены 0 = «не отчитано» (реальный прогон не может потратить 0) → undefined;
 * стоимость $0 при известных токенах — known free/local и сохраняется;
 * $0 без токенов — unknown → undefined; положительная стоимость без токенов
 * (cost-only отчёт) сохраняется. Применяется только к финальным значениям
 * перед записью — resolution-flow (лог/сессия/офлайн-оценка) не меняется.
 */
export function normalizeRecordedUsage(
  tokens?: number | null,
  costUsd?: number | null,
): { tokens?: number; costUsd?: number } {
  const normalizedTokens =
    typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : undefined;
  const normalizedCostUsd =
    typeof costUsd === "number" &&
    Number.isFinite(costUsd) &&
    costUsd >= 0 &&
    (normalizedTokens !== undefined || costUsd > 0)
      ? costUsd
      : undefined;
  return { tokens: normalizedTokens, costUsd: normalizedCostUsd };
}

/** Строит общий RunContext из определения зарегистрированной задачи. */
export function buildRegisteredContext(taskName: string): RunContext | null {
  try {
    const definition = getTask(taskName);
    if (!definition) return null;
    const context = createRegisteredRunContext(definition);
    validateRunContext(context);
    return context;
  } catch (err) {
    logRecorderEvent("durable.context_failed", taskName, {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * ARCH-1.1: создаёт durable run через тот же createRun, что и ad-hoc путь.
 * Шаг создаётся сразу в `running`: STEP_TRANSITIONS разрешает running → passed,
 * но не pending → passed (иначе finishStep упал бы с InvalidTransitionError).
 */
export function beginRegisteredRun(
  context: RunContext,
  historyRunId?: number | null,
  options: { startedAt?: string } = {},
): string | null {
  try {
    validateRunContext(context);
    const stepName = context.taskName;
    const run = createRun({
      taskName: context.taskName,
      status: "running",
      ...(options.startedAt ? { startedAt: options.startedAt } : {}),
      workspaceId: context.profile.workspaceId ?? null,
      steps: [{ stepName, status: "running" }],
      metadata: {
        origin: "registered",
        trigger: context.trigger,
        triggerKind: triggerKindFor(context),
        registeredHistoryId: historyRunId ?? null,
        ...(context.metadata ?? {}),
      },
    });
    logRecorderEvent("durable.run_started", context.taskName, {
      runId: historyRunId ?? undefined,
      reason: `durableRunId=${run.id}`,
    });
    return run.id;
  } catch (err) {
    logRecorderEvent("durable.run_start_failed", context.taskName, {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * ST-135: класс зарегистрированного прогона из профиля/tool-policy, НЕ из имени.
 * Приоритет: явный taskType > allowedTools из metadata > модель профиля с
 * patch-классом при write-политике > 'mission'.
 */
function deriveRegisteredTaskType(context: RunContext, options: RecordRegisteredRunOptions): string {
  const explicit = options.taskType ?? context.taskType;
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  const metaTools = context.metadata?.allowedTools;
  if (Array.isArray(metaTools) && metaTools.length > 0) {
    const tools = metaTools.filter((tool): tool is string => typeof tool === "string");
    if (tools.length > 0) return inferTaskClassFromTools(tools);
  }
  const policyToolsAll = context.compiledPolicy?.allowedTools ?? [];
  if (policyToolsAll.length > 0) return inferTaskClassFromTools(policyToolsAll);
  const model = sanitizeModelName(options.model) || sanitizeModelName(context.profile?.model);
  const policyTools = policyToolsAll;
  if (
    model &&
    (policyTools.includes("write") || policyTools.includes("edit")) &&
    resolveModelProfile(model)?.supportedClasses.includes("patch")
  ) {
    return "patch";
  }
  return "mission";
}

/**
 * Завершает durable run, начатый в --start (или создаёт новый для legacy-пути),
 * и пишет вердикт гейта в единый ledger. Возвращает bridge с UUID и verdict.
 */
export function recordRegisteredRun(
  context: RunContext,
  options: RecordRegisteredRunOptions,
): RegisteredRunBridge | null {
  try {
    validateRunContext(context);
    const taskName = context.taskName;
    const existing =
      options.historyRunId != null ? findRunByMetadata("registeredHistoryId", options.historyRunId) : undefined;
    const runId = existing?.id ?? beginRegisteredRun(context, options.historyRunId ?? null);
    if (!runId) return null;

    const stepName = taskName;
    const step = getStep(runId, stepName);
    let verdict: GateVerdictValue | null = null;
    if (step && options.status !== "skipped") {
      finishStep(
        step.id,
        options.status === "failed" ? "failed" : "passed",
        options.error ? { error: options.error } : {},
      );
      verdict = options.gateVerdict ?? (options.status === "failed" ? "fail" : "pass");
      const gateType =
        options.gateType ?? (typeof context.metadata?.qualityGate === "string" ? context.metadata.qualityGate : null);
      const attempt = Math.max(1, Math.floor(step.attempt ?? 1));
      const firstPass = verdict === "pass" && step.attempt === 1;
      // ST-135 (WAVE-3b): класс задачи НИКОГДА не выводится из имени задачи
      // (ST-132.1 имя→класс создавал фантомные строки capability_map, напр.
      // patch-эвиденс для triage/summary-only Qwen3-4B). Сигналы, по приоритету:
      // явный taskType > tools из metadata > профиль модели + write-политика >
      // 'mission'. Derive только на точке feed: planner-bypass по
      // context.taskType не меняется.
      const effectiveTaskType = deriveRegisteredTaskType(context, options);
      const recordedUsage = normalizeRecordedUsage(options.tokens, options.costUsd);
      writeGateOutcome({
        context,
        runId,
        stepId: step.id,
        stepName,
        taskType: effectiveTaskType,
        executor: options.executor ?? "registered-recorder",
        gateType,
        verdict,
        attempt: step.attempt,
        firstPass,
        evidencePath: options.evidencePath ?? null,
        // B-1: экономика зарегистрированного прогона — в тот же ledger-ряд.
        tokens: recordedUsage.tokens ?? null,
        costUsd: recordedUsage.costUsd ?? null,
      });

      // ST-58.1/58.2: registered-тик обучает capability_map тем же вызовом,
      // что и executeStepWithEscalation. Строка ledger уже записана выше с
      // хэшами/provenance; recordGateVerdict вызван с ledgerAlreadyWritten —
      // существующая строка не считается replay (ST-132.1), capability
      // обновляется ровно один раз на это событие. Повторный recordRegisteredRun
      // сюда не доходит: шаг уже завершён выше (finishStep по завершённому —
      // InvalidTransition). Нестабильные flake/infra_fail здесь невозможны
      // (рекордер даёт только pass/fail), но проверка явно сохраняет исключение из карты.
      if (verdict === "pass" || verdict === "fail") {
        try {
          const costUsd = recordedUsage.costUsd;
          const tokens = recordedUsage.tokens;
          const timeMs =
            typeof options.timeMs === "number" && Number.isFinite(options.timeMs) && options.timeMs >= 0
              ? options.timeMs
              : undefined;
          const taskType = effectiveTaskType;
          const gateKey = gateType?.trim() || stepName;
          recordGateVerdict({
            outcomeKey: `${runId}:${stepName}:${verdict}:${attempt}`,
            ledgerAlreadyWritten: true,
            taskType,
            gateKey,
            verdict,
            attemptsToPass: attempt,
            firstPass,
            runId,
            stepId: step.id,
            stepName,
            gateType: gateKey,
            ...(tokens !== undefined ? { tokens } : {}),
            ...(costUsd !== undefined ? { costUsd } : {}),
            ...(timeMs !== undefined ? { timeMs } : {}),
            ...(sanitizeModelName(options.model) ? { model: sanitizeModelName(options.model) } : {}),
          });
        } catch (err) {
          // Отказ карты не должен ломать историю/цепочки/уведомления.
          logRecorderEvent("durable.capability_failed", taskName, {
            runId: options.historyRunId ?? undefined,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } else if (step) {
      finishStep(step.id, "skipped", options.error ? { error: options.error } : {});
    }

    const runStatus = options.status === "failed" ? "failed" : options.status === "skipped" ? "cancelled" : "passed";
    finishDurableRun(runId, runStatus, options.error ? { error: options.error } : {});
    logRecorderEvent("durable.run_finished", taskName, {
      runId: options.historyRunId ?? undefined,
      reason: `durableRunId=${runId}`,
      status: options.status,
      error: options.error ?? undefined,
    });
    return { runId, stepId: step?.id ?? null, verdict };
  } catch (err) {
    logRecorderEvent("durable.run_finish_failed", context.taskName, {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Префикс ключа настроек со счётчиком повторов конкретной задачи. */
const RETRY_STATE_PREFIX = "retry_state:";

function retryStateKey(taskName: string): string {
  return `${RETRY_STATE_PREFIX}${taskName.toLowerCase()}`;
}

/** Сколько последних строк лога сканировать при поиске токенов/стоимости. */
const LOG_TAIL_LINES = 500;

/**
 * Читает последние `maxLines` строк текстового файла.
 * Возвращает пустой массив, если файл недоступен.
 */
function readLogTail(filePath: string, maxLines: number): string[] {
  try {
    // Токены/стоимость относятся к завершаемому запуску; старые прогоны
    // в том же файле лога не должны портить оценку (QA-F.1).
    // BN-3: только хвост — полный лог длинного запуска не читается в память.
    const content = extractLastRunLog(readTaskLogTailSync(filePath));
    const lines = content.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}

/**
 * ST-116.4: диагностика последнего прогона для `delegationFailure`.
 * exit-код и stderr ищем по всему последнему прогону, а не только в хвосте:
 * content gate дописывает свои строки после «Ответ модели получен: код=N».
 */
function readDelegationDiagnostics(filePath: string | null | undefined, taskName?: string): DelegationLogDiagnostics {
  if (!filePath || filePath === "-") return { logTail: null, exitCode: null, stderr: null, sessionError: null };
  try {
    const diagnostics = extractDelegationLogDiagnostics(extractLastRunLog(readTaskLogTailSync(filePath)), 8);
    // CR-17: при ненулевом exit добираем provider-ошибку из session export —
    // без неё провал вида 403 RegionError выглядит как agent-error/off-topic.
    if (diagnostics.exitCode !== null && taskName) {
      diagnostics.sessionError = resolveSessionErrorText(taskName, filePath);
    }
    return diagnostics;
  } catch {
    return { logTail: null, exitCode: null, stderr: null, sessionError: null };
  }
}

/** T-6.2: текст последнего прогона для офлайн-оценки расхода (срез, чтобы не читать гигабайты). */
function readLogTextForEstimate(filePath: string | undefined): string {
  if (!filePath) return "";
  try {
    const content = extractLastRunLog(readTaskLogTailSync(filePath));
    return content.length > 256_000 ? content.slice(-256_000) : content;
  } catch {
    return "";
  }
}

export interface UsageInfo {
  tokens?: number;
  costUsd?: number;
}

const USAGE_PREFIX = "^\\s*(?:\\[.*?\\]\\s*)?";
const TOKEN_PATTERNS: RegExp[] = [
  new RegExp(USAGE_PREFIX + "(?:tokens?|token\\s+usage|usage)\\s*[:=]\\s*([0-9][0-9.,]*)\\s*([kKmM])?\\b", "i"),
  new RegExp(USAGE_PREFIX + "(?:input|output|total)\\s+tokens?\\s*[:=]?\\s*([0-9][0-9.,]*)\\s*([kKmM])?\\b", "i"),
];
const COST_PATTERNS: RegExp[] = [
  new RegExp(USAGE_PREFIX + "(?:cost|total\\s+cost)\\s*[:=]?\\s*\\$\\s*([0-9]+(?:[.,][0-9]+)?)", "i"),
  new RegExp(USAGE_PREFIX + "(?:cost|total\\s+cost)\\s*[:=]\\s*([0-9]+(?:[.,][0-9]+)?)\\s*(?:usd|\\$)", "i"),
  // QA-F.1: OpenCode печатает costUsd=0.1 / cost=0.25 без валютного знака —
  // старые шаблоны требовали `$` перед числом или `usd` после, поэтому
  // стоимость терялась и в метриках/аналитике оставалась нулевой.
  new RegExp(USAGE_PREFIX + "(?:costUsd|cost_usd|cost(?:\\s*usd)?)\\s*[:=]\\s*\\$?\\s*([0-9]+(?:[.,][0-9]+)?)", "i"),
  new RegExp(
    USAGE_PREFIX + "(?:costUsd|cost_usd|cost(?:\\s*usd)?)\\s*[:=]\\s*([0-9]+(?:[.,][0-9]+)?)\\s*(?:usd|\\$)",
    "i",
  ),
];

function parseUsageValue(raw: string, suffix?: string): number | undefined {
  const value = parseFloat(raw.replace(",", "."));
  if (!Number.isFinite(value)) return undefined;
  let mult = 1;
  if (suffix) {
    const s = suffix.toLowerCase();
    if (s === "k") mult = 1000;
    else if (s === "m") mult = 1000000;
  }
  return Math.round(value * mult);
}

/**
 * Извлекает информацию о расходе токенов и стоимости из хвоста лога задачи.
 * Шаблоны «якорные»: метка должна стоять в начале строки (допускается префикс
 * времени лога), чтобы не ловить конфиг-дампы и прочую прозу ИИ.
 * Идёт с конца: OpenCode печатает итог последним.
 */
export function parseUsageFromLog(logFile: string): UsageInfo {
  const result: UsageInfo = {};
  if (!logFile) return result;

  const lines = readLogTail(logFile, LOG_TAIL_LINES);
  if (!lines.length) return result;

  for (let i = lines.length - 1; i >= 0; i--) {
    const text = lines[i];
    if (/opencode\.json|OPENCODE_CONFIG/i.test(text)) continue;

    if (result.tokens === undefined) {
      for (const pattern of TOKEN_PATTERNS) {
        const m = text.match(pattern);
        if (m) {
          const v = parseUsageValue(m[1], m[2]);
          if (v !== undefined) {
            result.tokens = v;
            break;
          }
        }
      }
    }

    if (result.costUsd === undefined) {
      for (const pattern of COST_PATTERNS) {
        const m = text.match(pattern);
        if (m) {
          result.costUsd = parseFloat(m[1].replace(",", "."));
          break;
        }
      }
    }

    if (result.tokens !== undefined && result.costUsd !== undefined) break;
  }

  return result;
}

/**
 * PL-38: если обёртка не передала usage, а логи его не содержат, берём
 * показания из собственной БД OpenCode за окно запуска задачи. Результат
 * консервативный: уже найденные значения не перезаписываются, нули не подменяются.
 */
function resolveUsageFromOpenCodeDb(
  taskName: string,
  startedAtIso: string,
  durationMs: number,
  fallback: UsageInfo,
): UsageInfo {
  if (fallback.tokens !== undefined && fallback.costUsd !== undefined) return fallback;

  const definition = getTask(taskName);
  const end = Date.now();
  const parsedStart = Date.parse(startedAtIso);
  const start = Number.isFinite(parsedStart) ? parsedStart : end - Math.max(0, durationMs);
  // +-2 с покрывают рассинхрон часов обёртки и движка OpenCode.
  const usage = collectOpenCodeUsage({
    since: start - 2000,
    until: end + 2000,
    cwd: definition?.workingDirectory,
  });
  if (!usage || (usage.tokens <= 0 && usage.costUsd <= 0)) return fallback;

  const resolved: UsageInfo = {
    tokens: fallback.tokens ?? (usage.tokens > 0 ? usage.tokens : undefined),
    costUsd: fallback.costUsd ?? (usage.costUsd > 0 ? usage.costUsd : undefined),
  };
  logRecorderEvent("usage.from_opencode_db", taskName, {
    reason: `tokens=${usage.tokens} cost=${usage.costUsd} messages=${usage.messages}`,
  });
  return resolved;
}

// QA-HYB-14: обёртки (PS/bash) для opencode-харнесса в режиме новой сессии
// генерируют явный id сессии и пишут маркер в лог до запуска агента.
// Текстовый лог V2 токенов не содержит (QA-HYB-13), а PL-38 DB-путь читает
// V1-формат opencode.db, — поэтому usage добирается через CLI-экспорт
// сессии в cwd задачи. Бинарь резолвится только из env/резолвера, никогда
// из лога (вывод агента мог бы подделать маркер); id валидируется charset'ом,
// экспорт ограничен таймаутом/размером и любым своим сбоем возвращает
// прежний fallback. Выключатель: AGENT_STEWARD_SESSION_USAGE=0; пин бинаря
// для тестов/операций: AGENT_STEWARD_OPENCODE_BIN (по образцу OPENCODE_USAGE_DB).
const OPENCODE_SESSION_MARKER_RE = /opencode-session:\s*id=([A-Za-z0-9_-]{1,128})\s+standalone=([01])/g;

function findLastOpencodeSessionMarker(logText: string): { id: string; standalone: boolean } | null {
  let last: { id: string; standalone: boolean } | null = null;
  for (const match of logText.matchAll(OPENCODE_SESSION_MARKER_RE)) {
    last = { id: match[1], standalone: match[2] === "1" };
  }
  return last;
}

// CR-17: рекордер короткоживущий (один запуск), но usage-путь и диагностика
// провального запуска могут оба дергать session export — кэшируем на процесс.
let sessionExportCache: { key: string; text: string } | null = null;

function readOpencodeSessionExportText(logFile: string | undefined): string | null {
  if (process.env.AGENT_STEWARD_SESSION_USAGE === "0") return null;
  const logText = readLogTextForEstimate(logFile);
  if (!logText) return null;
  const marker = findLastOpencodeSessionMarker(logText);
  if (!marker) return null;
  const key = `${marker.id}|${marker.standalone ? "1" : "0"}`;
  if (sessionExportCache?.key === key) return sessionExportCache.text;
  const override = process.env.AGENT_STEWARD_OPENCODE_BIN?.trim();
  const [command, ...prefixArgs] = override
    ? override.split(/\s+/).filter(Boolean)
    : [resolveOpencodeExecutable(process.env)];
  if (!command) return null;
  const args = [...prefixArgs, "session", "export", marker.id, ...(marker.standalone ? ["--standalone"] : [])];
  try {
    const run = spawnSync(command, args, {
      cwd: process.cwd(),
      timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8",
    });
    if (run.error || run.status !== 0 || !run.stdout) return null;
    sessionExportCache = { key, text: run.stdout };
    return run.stdout;
  } catch {
    return null;
  }
}

function resolveUsageFromSessionExport(taskName: string, logFile: string | undefined, fallback: UsageInfo): UsageInfo {
  const stdout = readOpencodeSessionExportText(logFile);
  if (!stdout) return fallback;
  const usage = parseOpencodeExportUsage(stdout);
  if (!usage || usage.totalTokens <= 0) return fallback;
  logRecorderEvent("usage.from_opencode_session_export", taskName, {
    reason: `tokens=${usage.totalTokens} cost=${usage.costUsd ?? "unknown"}`,
  });
  return {
    tokens: fallback.tokens ?? usage.totalTokens,
    costUsd: fallback.costUsd ?? usage.costUsd ?? undefined,
  };
}

/**
 * CR-17: provider-ошибка из session export для классификации отказа.
 * Обёртка при exit≠0 может не печатать ничего (ошибка только в событиях
 * сессии), и без этого classifyDelegationFailure видит лишь ST-63.6+agent-error.
 */
function resolveSessionErrorText(taskName: string, logFile: string | undefined): string | null {
  const text = readOpencodeSessionExportText(logFile);
  if (!text) return null;
  const sessionError = extractOpencodeExportError(text);
  if (sessionError) {
    logRecorderEvent("delegation.session_error", taskName, { reason: sessionError.slice(0, 160) });
  }
  return sessionError;
}

/**
 * T-6.2: если ни обёртка, ни лог, ни OpenCode DB не дали ненулевого usage
 * (типично для free-тиров), подставляем детерминированную офлайн-оценку.
 * Уже найденные значения не перезаписываются; цена берётся из каталога моделей.
 */
function resolveUsageWithOfflineFallback(
  taskName: string,
  startedAtIso: string,
  durationMs: number,
  fallback: UsageInfo,
  logFile: string | undefined,
  model: string | undefined,
): UsageInfo {
  const fromDb = resolveUsageFromOpenCodeDb(taskName, startedAtIso, durationMs, fallback);
  if (fromDb.tokens !== undefined && fromDb.costUsd !== undefined) return fromDb;
  // QA-HYB-14: V2-сессия через CLI-экспорт — реальные токены вместо офлайн-оценки.
  const resolved = resolveUsageFromSessionExport(taskName, logFile, fromDb);
  if (resolved.tokens !== undefined && resolved.costUsd !== undefined) return resolved;

  const definition = getTask(taskName);
  const estimate = estimateRunUsage({
    prompt: definition?.prompt,
    logText: readLogTextForEstimate(logFile),
    pricePerMillion: catalogPricePerMillion(model ?? definition?.model),
  });
  if (estimate.tokens <= 0) return resolved;

  // QA-HYB-8: офлайн-оценка не пишет молчаливое $0 для облачных моделей
  // (цена каталога 0/unknown → cost остаётся undefined → null в истории).
  // Структурный ноль положен только локальному провайдеру (ollama и т.п.):
  // там счёт не выставляется по построению, а не «неизвестна цена».
  let estimatedCost = estimate.costUsd;
  if (estimatedCost === undefined && zeroCostReason(model ?? definition?.model) === "local") {
    estimatedCost = 0;
  }
  const result: UsageInfo = {
    tokens: resolved.tokens ?? estimate.tokens,
    costUsd: resolved.costUsd ?? estimatedCost,
  };
  logRecorderEvent("usage.offline_estimate", taskName, {
    reason: `tokens=${estimate.tokens} input=${estimate.inputTokens} output=${estimate.outputTokens} cost=${estimatedCost ?? "unknown"}`,
  });
  return result;
}

// QA-HYB-9: служебные строки обёртки вида `[agent-steward] ...`, `[stage:run] ...`
// или `=== Run started ...` — не ответ модели.
const WRAPPER_SERVICE_LINE_RE = /^\s*(?:\[[a-z0-9_:-]+\]\s*)+/i;

function lastRunHasAnswerContent(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (/^=== Run\b/.test(trimmed)) return false;
    return !WRAPPER_SERVICE_LINE_RE.test(trimmed);
  });
}

/**
 * QA-HYB-9: успешный по коду запуска ответ может быть обрезан по лимиту вывода
 * или пуст — раньше такой прогон записывался чистым `success` без вердикта.
 * Понижаем до `partial` с явной причиной; машинный код отказа допишет
 * существующий `annotateDelegationFailure` вызывающего места.
 */
function applyAnswerCompleteness(
  st: Status,
  error: string | null,
  logFile: string | undefined,
  context: {
    model?: string;
    owner: string;
    logTail: string | null;
    exitCode: number | null;
    stderr: string | null;
    sessionError?: string | null;
  },
): { status: Status; error: string | null } {
  if (st !== "success" || !logFile) return { status: st, error };
  const text = readLogTextForEstimate(logFile);
  const classified = text.trim() ? classifyDelegationFailure(text, context) : null;
  let note: string | null = null;
  if (classified?.reason === "token-truncation") {
    note = "QA-HYB-9: ответ модели обрезан по лимиту вывода (output token limit reached)";
  } else if (classified?.reason === "empty-completed" || !lastRunHasAnswerContent(text)) {
    note = "QA-HYB-9: ответ модели пуст (completed without a text response)";
  }
  if (!note) return { status: st, error };
  return { status: "partial", error: error ? `${error}; ${note}` : note };
}

/**
 * CR-31: локальная модель могла ответить по контракту делегирования в чат,
 * но не вызвать `write` (runs1309/1310) — файл отчёта отсутствует, а ответ в
 * транскрипте сессии валиден. Рекордер восстанавливает файл из транскрипта/
 * лога и повторно верифицирует его гейтом; прогон при этом не становится
 * success (error→partial), подмена доказательства текстом исключена.
 */
function recoverDelegationReport(
  definition: TaskDefinition | undefined,
  st: Status,
  error: string | null,
  logFile: string | undefined,
  taskName: string,
): { status: Status; error: string | null } {
  if (!definition || st === "skipped" || st === "timeout") return { status: st, error };
  const cwd = definition.workingDirectory?.trim() || definition.workdir?.trim() || process.cwd();
  let expected: string[] = (definition.filesCreate ?? [])
    .filter((item) => typeof item === "string" && item.trim())
    .map((item) => (path.isAbsolute(item) ? path.normalize(item) : path.resolve(cwd, item)));
  if (expected.length === 0 && (definition.qualityGate ?? "").includes("delegation-gate")) {
    expected = [resolveDelegationReportPath({ cwd })];
  }
  const target = expected.find((item) => !fs.existsSync(item));
  if (!target) return { status: st, error };
  const candidates: string[] = [];
  const exportText = readOpencodeSessionExportText(logFile);
  if (exportText) {
    const texts = extractOpencodeExportAssistantTexts(exportText);
    for (let i = texts.length - 1; i >= 0; i--) candidates.push(texts[i]);
  }
  const logText = readLogTextForEstimate(logFile);
  if (logText) {
    const cleaned = logText
      .split(/\r?\n/)
      .filter((line) => !WRAPPER_SERVICE_LINE_RE.test(line) && !/^=== Run\b/.test(line.trim()))
      .join("\n");
    candidates.push(cleaned);
  }
  if (candidates.length === 0) return { status: st, error };
  const recovered = recoverDelegationReportArtifact({ reportPath: target, cwd, candidates });
  if (!recovered.recovered) return { status: st, error };
  logRecorderEvent("delegation.recovered", taskName, { reason: target });
  const note = `CR-31: отчёт восстановлен рекордером из транскрипта сессии и верифицирован (${target})`;
  if (st === "error") return { status: "partial", error: error ? `${note}; ${error}` : note };
  if (st === "partial") return { status: st, error: error ? `${note}; ${error}` : note };
  return { status: st, error };
}

/**
 * Ищет настройку повторов задачи в БД.
 * Возвращает 0, если повторы не настроены.
 */
async function loadRetryConfig(taskName: string): Promise<{ count: number; delay: number }> {
  const definition = getTask(taskName);
  const count = Math.max(0, Math.floor(Number(definition?.retryCount) || 0));
  const delay = Math.max(1, Math.floor(Number(definition?.retryDelay) || 60));
  return { count, delay };
}

/**
 * Запускает задачу по имени через бэкенд планировщика текущей ОС
 * (schtasks / crontab / launchd). Используется цепочками задач
 * (nextTaskOnSuccess / nextTaskOnError).
 */
async function triggerTask(taskName: string): Promise<boolean> {
  try {
    await runTaskNow(taskName);
    return true;
  } catch (err: unknown) {
    logRecorderEvent("chain.trigger_failed", taskName, {
      nextTask: taskName,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/*
 * P2-30: раньше счётчики повторов лежали одним JSON-объектом в настройках.
 * Каждое завершение задачи — отдельный процесс record-history, поэтому
 * параллельные завершения перезаписывали map и теряли декременты. Теперь
 * на задачу отдельный ключ и атомарный UPDATE ... RETURNING.
 */

/**
 * Планирует повторный запуск упавшей задачи.
 *
 * Сам процесс record-history вызывается из PowerShell-обёртки синхронно
 * (`& node ... "), поэтому ждать задержку внутри него нельзя: обёртка
 * не завершится и не снимет lock-файл. Вместо этого запускаем отдельный
 * detached-процесс, который спит retryDelay секунд и вызывает schtasks /run.
 */
async function scheduleRetry(taskName: string): Promise<boolean> {
  try {
    const { count, delay } = await loadRetryConfig(taskName);
    if (count <= 0) return false;

    const key = retryStateKey(taskName);
    const remaining = decrementCounterSetting(key, count);

    if (remaining === null) {
      deleteSetting(key);
      logRecorderEvent("retry.exhausted", taskName, { reason: "retries exhausted" });
      return false;
    }

    const script = process.argv[1];
    if (!script) return false;

    // Отвязываем дочерний процесс от текущего: родитель (PowerShell) должен
    // завершиться сразу, а повтор — сработать позже независимо от него.
    const child = spawn(process.execPath, [script, "--retry", taskName, String(delay)], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();

    logRecorderEvent("retry.scheduled", taskName, {
      reason: `delay=${delay}s, remaining=${remaining}`,
    });
    return true;
  } catch (err: unknown) {
    logRecorderEvent("retry.schedule_failed", taskName, {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * Режим `--retry <taskName> <delaySec>`: ждёт задержку и запускает задачу
 * через бэкенд планировщика. Статус исхода запишет уже сама обёртка задачи.
 */
async function runRetry(taskName: string, delaySec: number): Promise<void> {
  if (!taskName) process.exit(1);
  const delay = Math.max(1, Math.floor(Number(delaySec) || 60));
  await new Promise<void>((resolve) => setTimeout(resolve, delay * 1000));

  try {
    await runTaskNow(taskName);
    logRecorderEvent("retry.started", taskName);
  } catch (err: unknown) {
    logRecorderEvent("retry.failed", taskName, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Возвращает имена задач из БД, которые пора запустить после успешного
 * завершения `completedTask` (DAG-зависимости).
 *
 * Правила:
 *  - у задачи есть непустой dependsOn, и в нём упомянута completedTask;
 *  - каждая зависимость имеет в истории последнюю запись со статусом success;
 *  - зависимая задача ещё НЕ запускалась после завершения своих зависимостей
 *    (иначе граф зациклится и будет перезапускать её на каждом завершении).
 */
export function selectDependentsToTrigger(
  completedTask: string,
  definitions: TaskDefinition[],
  history: HistoryRecord[],
): string[] {
  const key = (value: string) => value.trim().toLowerCase();

  // История хранится от новых к старым: первая запись задачи — самая свежая.
  const latestByTask = new Map<string, HistoryRecord>();
  for (const record of history) {
    const k = key(record.taskName);
    if (!latestByTask.has(k)) latestByTask.set(k, record);
  }

  const toTrigger: string[] = [];
  const defsByKey = new Map<string, TaskDefinition>();
  for (const definition of definitions) {
    defsByKey.set(key(definition.name), definition);
  }

  for (const definition of definitions) {
    const deps = (Array.isArray(definition.dependsOn) ? definition.dependsOn : [])
      .map((dep) => (typeof dep === "string" ? dep.trim() : ""))
      .filter(Boolean);
    if (deps.length === 0) continue;
    if (key(definition.name) === key(completedTask)) continue;
    if (!deps.some((dep) => key(dep) === key(completedTask))) continue;

    let allSuccess = true;
    let latestDependencyFinished = 0;
    for (const dep of deps) {
      // Matrix (Спринт 15): зависимость-матрица считается выполненной только
      // когда успешны ВСЕ её клоны (у самого родителя истории нет).
      const depDefinition = defsByKey.get(key(dep));
      const clones = depDefinition?.matrix
        ? definitions.filter((item) => item.matrixParentId && key(item.matrixParentId) === key(dep))
        : [];
      const requiredNames = clones.length > 0 ? clones.map((c) => c.name) : [dep];

      for (const requiredName of requiredNames) {
        const record = latestByTask.get(key(requiredName));
        if (record?.status !== "success") {
          allSuccess = false;
          break;
        }
        const finished = new Date(record.finishedAt ?? 0).getTime();
        if (Number.isFinite(finished)) {
          latestDependencyFinished = Math.max(latestDependencyFinished, finished);
        }
      }
      if (!allSuccess) break;
    }
    if (!allSuccess) continue;

    // Защита от повторного запуска: если зависимая задача уже стартовала
    // после успешного завершения последней зависимости — не трогаем её.
    const own = latestByTask.get(key(definition.name));
    if (own) {
      const ownStarted = new Date(own.startedAt).getTime();
      if (Number.isFinite(ownStarted) && ownStarted >= latestDependencyFinished) {
        continue;
      }
    }

    toTrigger.push(definition.name);
  }

  // Приоритеты: при готовности нескольких задач первыми запускаем более важные.
  const priorityByTask = new Map<string, number>();
  for (const definition of definitions) {
    priorityByTask.set(key(definition.name), Number(definition.priority) || 5);
  }
  return toTrigger.sort((a, b) => (priorityByTask.get(key(b)) ?? 5) - (priorityByTask.get(key(a)) ?? 5));
}

/**
 * B-1.1: общая запись пропуска и в историю, и в durable-слой. Используется
 * guard-пропуском (`--skip`) и бюджетным гейтом registered-пути
 * (`--budget-gate`), чтобы причина была видна в get_history в обоих случаях.
 * CR-25: экспортирована для emit_event deferred pre-check пути (index.ts),
 * где wrapper не запускается и без этой записи пропуск невидим в истории.
 */
export async function recordSkippedRun(
  taskName: string,
  reason: string,
  evidencePath?: string,
  durationMs = 0,
): Promise<void> {
  const safeDuration = Math.max(0, durationMs);
  const finishedAt = new Date().toISOString();
  const startedAt = new Date(Date.now() - safeDuration).toISOString();
  const definition = getTask(taskName);
  recordRun(
    taskName,
    "skipped",
    startedAt,
    safeDuration,
    reason,
    null,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    finishedAt,
    definition?.workspaceId ?? null,
    definition?.allowedTools ?? null,
    definition?.deniedTools ?? null,
  );
  const skipContext = buildRegisteredContext(taskName);
  if (skipContext) {
    recordRegisteredRun(skipContext, {
      status: "skipped",
      error: reason,
      evidencePath,
    });
  }
  await handleCompletion(taskName, "skipped", null, reason, safeDuration);
}

/** Причину пропуска пишем и в лог задачи, и в историю (см. recordSkippedRun). */
function writeBudgetGateReason(taskName: string, reason: string, logFile?: string): void {
  const line = `[agent-steward] B-1.1: budget gate skipped '${taskName}': ${reason}`;
  if (logFile?.trim()) {
    try {
      fs.appendFileSync(logFile.trim(), `${line}\r\n`, "utf8");
      return;
    } catch {
      // Лог недоступен — причина всё равно попадёт в историю запусков.
    }
  }
  console.log(line);
}

async function main() {
  const [
    ,
    ,
    first,
    second,
    third,
    fourth,
    fifth,
    sixth,
    seventh,
    eighth,
    ninth,
    tenth,
    eleventh,
    twelfth,
    thirteenth,
    fourteenth,
  ] = process.argv;

  // Режим повтора: node record-history.js --retry "<task>" <delaySec>
  if (first === "--retry") {
    await runRetry(second, Number(third));
    return;
  }

  /**
   * W-4: режим пропуска — node record-history.js --skip "<task>" "<reasonB64>" "<logFile>" [durationMs]
   * Вызывается обёртками при срабатывании guard (код 4). Причина передаётся
   * base64, чтобы не подставлять произвольный текст в командную строку. Пропуск
   * попадает в историю и total-метрику, но не считается ошибкой, не шлёт
   * уведомление, не запускает цепочки/повторы и не запускает DAG.
   */
  if (first === "--skip") {
    const taskName = second;
    if (!taskName) process.exit(1);
    let reason = "guard conditions not met";
    if (third) {
      try {
        const decoded = Buffer.from(third, "base64").toString("utf8").trim();
        if (decoded) reason = decoded;
      } catch {
        // Битая base64 — оставляем причину по умолчанию.
      }
    }
    const durationMs = Math.max(0, Number(fifth) || 0);
    await recordSkippedRun(taskName, reason, fourth, durationMs);
    return;
  }

  /**
   * PL-125/B-1.1: жёсткий бюджетный гейт на registered-пути. Вызывается .cmd-
   * обёрткой ДО PowerShell/opencode run. Код 3 = штатный пропуск (записываем
   * skipped + причину), любые ошибки проверки — fail-open (запуск идёт).
   *
   * node record-history.js --budget-gate "<task>" "<logFile>"
   */
  if (first === "--budget-gate") {
    const taskName = second;
    if (!taskName) process.exit(1);
    try {
      const settings = await loadSettings();
      const now = new Date();
      // Неделя — widest период; тот же источник, что и в index.ts.
      const records = getHistoryForBudget(startOfUtcWeek(now).toISOString());
      const definition = getTask(taskName);
      const decision = evaluateRunBudgetGate(records, settings.budgets, taskName, definition?.tokenBudget, now);
      if (decision.allowed) return;
      const reason = decision.message || "budget limit exceeded";
      writeBudgetGateReason(taskName, reason, third);
      await recordSkippedRun(taskName, reason, third);
      process.exitCode = BUDGET_GATE_SKIP_EXIT_CODE;
      return;
    } catch (err) {
      // Fail-open: сбой чтения настроек/БД не должен блокировать cron-запуск.
      console.error(
        `[agent-steward] budget gate недоступен, запуск разрешён: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
  }

  /**
   * ST-121.1: проверка бюджета ПОСРЕДИ прогона (вызывается обёрткой/раннером).
   * Расход берётся из текущего лога (tokens/cost, которые модель уже напечатала)
   * плюс завершённая история. Код 3 — прогон превысил лимит, вызывающий обязан
   * остановить процесс. Любая ошибка — fail-open (прогон продолжается).
   *
   * node record-history.js --inflight-gate "<task>" "<logFile>"
   */
  if (first === "--inflight-gate") {
    const taskName = second;
    try {
      const settings = await loadSettings();
      const now = new Date();
      const records = getHistoryForBudget(startOfUtcWeek(now).toISOString());
      const definition = taskName ? getTask(taskName) : undefined;
      const usage = parseUsageFromLog(third ?? "");
      const decision = evaluateInflightBudgetGate(
        records,
        settings.budgets,
        taskName,
        definition?.tokenBudget,
        usage,
        now,
      );
      if (decision.allowed) return;
      console.log(decision.message);
      void notifyInflightBudgetExceeded(decision).catch((err: unknown) => {
        console.error(
          `[agent-steward] ST-121.1: алерт не отправлен: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      process.exitCode = BUDGET_GATE_SKIP_EXIT_CODE;
      return;
    } catch (err) {
      console.error(
        `[agent-steward] ST-121.1: inflight-бюджет недоступен, прогон продолжается: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
  }

  const parseOptionalNumber = (value?: string): number | undefined => {
    if (!value || value === "-") return undefined;
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? num : undefined;
  };
  // ST-129.7: 0 мс — валидное измерение (gate без работы), отрицательное — нет.
  const parseGateDurationMs = (value?: string): number | undefined => {
    if (!value || value === "-") return undefined;
    const num = Number(value);
    return Number.isFinite(num) && num >= 0 ? Math.floor(num) : undefined;
  };
  const parseHookStatus = (value?: string): "success" | "error" | "skipped" | undefined => {
    if (!value || value === "-") return undefined;
    if (value === "success" || value === "error" || value === "skipped") return value;
    return undefined;
  };

  /**
   * Режим старта: node record-history.js --start "<task>" "<startedAtIso>"
   * Создаёт незавершённую запись (finished_at = NULL) и печатает её id.
   * Обёртка передаёт id в --finish; если процесс убили, останется NULL и
   * crash recovery при следующем старте плагина пометит запись как error.
   */
  if (first === "--start") {
    const taskName = second;
    if (!taskName) process.exit(1);
    // PL-63: до создания новой записи закрываем осиротевшие running-запуски.
    // Иначе прерванный прогон висит до принудительного recover (~49 ч у ARCH-7).
    const staleRecovery = recoverStaleRunningOnRecorderStart();
    if (staleRecovery.recovered > 0) {
      logRecorderEvent("recorder.start_recovery", taskName, {
        reason: `interrupted=${staleRecovery.recovered}; keptAlive=${staleRecovery.keptAlive}`,
      });
    }
    const startedAt = third ?? new Date().toISOString();
    const definition = getTask(taskName);
    // Владелец — процесс-обёртка, запустивший recorder. Он живёт дольше
    // короткоживущего recorder'а, поэтому именно его PID проверяет recovery.
    const owner = {
      pid: process.ppid && process.ppid > 0 ? process.ppid : null,
      host: os.hostname(),
      startedAt: new Date().toISOString(),
    };
    const runId = startRun(
      taskName,
      startedAt,
      definition?.workspaceId ?? null,
      definition?.allowedTools ?? null,
      definition?.deniedTools ?? null,
      owner,
      // ST-107.3: фиксируем модель уже на старте. Если запуск закроет реапер
      // или задача исчезнет до --finish, модель останется в истории.
      definition?.model ?? null,
    );
    // ARCH-1.1: та же задача идёт через durable createRun. stdout не трогаем —
    // обёртка читает оттуда ТОЛЬКО history id.
    const startContext = buildRegisteredContext(taskName);
    if (startContext) beginRegisteredRun(startContext, runId, { startedAt });
    console.log(String(runId));
    return;
  }

  /**
   * Режим завершения: --finish <id> <task> <status> <durationMs> <error>
   * <tokens> <cost> <model> <preFlight> <postFlight>
   */
  if (first === "--finish") {
    const runId = Number(second);
    const taskName = third;
    const status = fourth;
    if (!Number.isFinite(runId) || runId <= 0 || !taskName || !status) {
      process.exit(1);
    }
    const durationMs = Number(fifth) || 0;
    let error = normalizeErrorText(sixth);
    // 12-й аргумент — путь к лог-файлу задачи (добавлен в T-08 / D-08).
    const logFile = twelfth;
    // ST-101.4/ST-116.4: хвост, код возврата и stderr — для detail agent-error.
    const delegationDiagnostics = readDelegationDiagnostics(logFile, taskName);
    const tokens = parseOptionalNumber(seventh);
    const costUsd = parseOptionalNumber(eighth);
    // Если обёртка не передала токены/стоимость ("-"), пробуем распарсить из лога.
    // Это даёт одинаковое поведение для Windows (ps-wrapper) и POSIX (bash).
    let tokensResolved = tokens;
    let costResolved = costUsd;
    if ((tokensResolved === undefined || costResolved === undefined) && logFile) {
      const usage = parseUsageFromLog(logFile);
      if (tokensResolved === undefined && usage.tokens !== undefined) {
        tokensResolved = usage.tokens;
      }
      if (costResolved === undefined && usage.costUsd !== undefined) {
        costResolved = usage.costUsd;
      }
    }
    // CR-16: имя модели от обёртки не доверяем — фрагмент «connect.» из
    // текста provider-ошибки не должен попадать в историю как модель.
    const model = ninth && ninth !== "-" ? sanitizeModelName(ninth) : undefined;
    // --finish не получает startedAt: восстанавливаем окно из длительности.
    if (tokensResolved === undefined || costResolved === undefined) {
      const approximatedStart = new Date(Date.now() - Math.max(0, durationMs)).toISOString();
      const usage = resolveUsageWithOfflineFallback(
        taskName,
        approximatedStart,
        durationMs,
        { tokens: tokensResolved, costUsd: costResolved },
        logFile,
        model,
      );
      tokensResolved = usage.tokens;
      costResolved = usage.costUsd;
    }
    // TI-4: финальные значения записи — нули unknown не пишем как known.
    const normalizedFinishUsage = normalizeRecordedUsage(tokensResolved, costResolved);
    tokensResolved = normalizedFinishUsage.tokens;
    costResolved = normalizedFinishUsage.costUsd;
    const preFlightStatus = parseHookStatus(tenth);
    const postFlightStatus = parseHookStatus(eleventh);
    // ST-63.6: 'partial' — легальный статус (src/history.ts). Раньше обёртка
    // передавала partial (PL-134/ST-63.6), а рекордер молча превращал его в
    // error, из-за чего частичный успех выглядел как жёсткая ошибка.
    let st: Status =
      status === "success"
        ? "success"
        : status === "timeout"
          ? "timeout"
          : status === "partial"
            ? "partial"
            : status === "skipped"
              ? "skipped"
              : "error";

    // ST-119.1: флаг suspicious-pass приходит 13-м аргументом от обёрток.
    // Прогон остаётся успешным исполнением, но ST-101-статус понижается до
    // partial: «зелёный» гейт нельзя показывать как чистый success.
    const suspiciousPass = thirteenth === "suspicious-pass" || thirteenth === "1";
    const gateDurationMs = parseGateDurationMs(fourteenth);
    if (suspiciousPass && st === "success") {
      st = "partial";
      if (!error?.includes("suspicious-pass")) {
        const note = "suspicious-pass: гейт прошёл, но гейт-файлы изменены";
        error = error ? `${note}; ${error}` : note;
      }
    }

    const definition = getTask(taskName);
    // CR-31: восстановление файла отчёта из транскрипта — до verifyCreatedArtifacts,
    // чтобы восстановленный артефакт не выглядел отсутствующим.
    ({ status: st, error } = recoverDelegationReport(definition, st, error, logFile, taskName));
    ({ status: st, error } = verifyCreatedArtifacts(definition, st, error));
    // ST-107.3: обёртка могла не передать модель (или упасть до --finish).
    // Источником правды остаётся definition.model — он же фиксируется в истории.
    const resolvedModel = model ?? definition?.model;
    // QA-HYB-9: обрезанный/пустой ответ при успешном коде — partial с вердиктом.
    ({ status: st, error } = applyAnswerCompleteness(st, error, logFile, {
      model: resolvedModel,
      owner: taskName,
      logTail: delegationDiagnostics.logTail,
      exitCode: delegationDiagnostics.exitCode,
      stderr: delegationDiagnostics.stderr,
      sessionError: delegationDiagnostics.sessionError,
    }));
    // ST-101.2: единый код отказа делегирования в тексте error (без миграции).
    error = annotateDelegationFailure(error, {
      model: resolvedModel,
      owner: taskName,
      logTail: delegationDiagnostics.logTail,
      exitCode: delegationDiagnostics.exitCode,
      stderr: delegationDiagnostics.stderr,
      sessionError: delegationDiagnostics.sessionError,
      // CR-31: filesCreate теперь в определении — классификация видит ожидаемые артефакты.
      artifactExpected: definition?.filesCreate ?? [],
    });
    const chainTarget =
      st === "success"
        ? definition?.nextTaskOnSuccess || null
        : st === "skipped"
          ? null
          : definition?.nextTaskOnError || null;

    const completed = finishRun(
      runId,
      st,
      durationMs,
      error,
      chainTarget,
      tokensResolved,
      costResolved,
      resolvedModel,
      preFlightStatus,
      postFlightStatus,
      gateDurationMs,
    );
    if (!completed) {
      logRecorderEvent("run.finish_skipped", taskName, {
        runId,
        reason: "already finished or not found",
      });
      return;
    }

    // ARCH-1.1/1.2/1.3: связываем history id с durable UUID, закрываем шаг и
    // пишем вердикт гейта с provenance (путь к логу) в общий ledger.
    const finishContext = buildRegisteredContext(taskName);
    if (finishContext) {
      recordRegisteredRun(finishContext, {
        historyRunId: runId,
        status: st === "success" || suspiciousPass ? "passed" : st === "skipped" ? "skipped" : "failed",
        error,
        evidencePath: logFile,
        ...(suspiciousPass ? { gateVerdict: "suspicious-pass" as const } : {}),
        // ST-58.2: один `--finish` обновляет durable-run, ledger и карту,
        // включая economics из уже разрешённых usage-значений.
        tokens: tokensResolved,
        costUsd: costResolved,
        timeMs: durationMs,
        model: resolvedModel,
      });
    }

    await handleCompletion(taskName, st, chainTarget, error, durationMs, tokensResolved, costResolved);
    return;
  }

  // Обратная совместимость: старый режим без --start.
  const taskName = first;
  const status = second;
  if (!taskName || !status) {
    process.exit(1);
  }

  const startedAt = third ?? new Date().toISOString();
  const durationMs = Number(fourth) || 0;
  let error = normalizeErrorText(fifth);

  // Токены и стоимость приходят из PowerShell-обёртки (ps-wrapper.ts).
  // "-" означает «данных нет» (openCode не печатал usage в лог).
  const tokens = parseOptionalNumber(sixth);
  const costUsd = parseOptionalNumber(seventh);
  // B10: 11-й аргумент — лог-файл задачи. Раньше legacy-режим его не читал,
  // поэтому при "-" в токенах/стоимости usage терялся. Парсим лог так же,
  // как режим --finish; отсутствие файла — graceful fallback (parseUsageFromLog
  // возвращает пустой объект и не бросает).
  const logFile = eleventh && eleventh !== "-" ? eleventh : undefined;
  // ST-101.4/ST-116.4: хвост, код возврата и stderr — для detail agent-error.
  const delegationDiagnostics = readDelegationDiagnostics(logFile, taskName);
  let tokensResolved = tokens;
  let costResolved = costUsd;
  if ((tokensResolved === undefined || costResolved === undefined) && logFile) {
    const usage = parseUsageFromLog(logFile);
    if (tokensResolved === undefined && usage.tokens !== undefined) {
      tokensResolved = usage.tokens;
    }
    if (costResolved === undefined && usage.costUsd !== undefined) {
      costResolved = usage.costUsd;
    }
  }
  // Восьмой аргумент — модель; "-" означает, что модель не задана.
  const model = eighth && eighth !== "-" ? sanitizeModelName(eighth) : undefined;
  if (tokensResolved === undefined || costResolved === undefined) {
    const usage = resolveUsageWithOfflineFallback(
      taskName,
      startedAt,
      durationMs,
      {
        tokens: tokensResolved,
        costUsd: costResolved,
      },
      logFile,
      model,
    );
    tokensResolved = usage.tokens;
    costResolved = usage.costUsd;
  }
  // TI-4: финальная нормализация перед записью (0/0 из лога — unknown, не known-free).
  const normalizedLegacyUsage = normalizeRecordedUsage(tokensResolved, costResolved);
  tokensResolved = normalizedLegacyUsage.tokens;
  costResolved = normalizedLegacyUsage.costUsd;
  // Девятый и десятый — итоги pre/post-flight хуков.
  const preFlightStatus = parseHookStatus(ninth);
  const postFlightStatus = parseHookStatus(tenth);
  // ST-129.7: в legacy-режиме gate приходит 13-м аргументом после suspicious.
  const gateDurationMs = parseGateDurationMs(thirteenth);

  let st: Status =
    status === "success"
      ? "success"
      : status === "timeout"
        ? "timeout"
        : status === "partial"
          ? "partial"
          : status === "skipped"
            ? "skipped"
            : "error";

  const definition = getTask(taskName);
  // CR-31: восстановление файла отчёта из транскрипта — до verifyCreatedArtifacts.
  ({ status: st, error } = recoverDelegationReport(definition, st, error, logFile, taskName));
  ({ status: st, error } = verifyCreatedArtifacts(definition, st, error));
  // ST-107.3: тот же fallback для устаревшего пути без --start.
  const resolvedModel = model ?? definition?.model;
  // QA-HYB-9: обрезанный/пустой ответ при успешном коде — partial с вердиктом.
  ({ status: st, error } = applyAnswerCompleteness(st, error, logFile, {
    model: resolvedModel,
    owner: taskName,
    logTail: delegationDiagnostics.logTail,
    exitCode: delegationDiagnostics.exitCode,
    stderr: delegationDiagnostics.stderr,
    sessionError: delegationDiagnostics.sessionError,
  }));
  // ST-101.2: единый код отказа делегирования в тексте error (без миграции).
  error = annotateDelegationFailure(error, {
    model: resolvedModel,
    owner: taskName,
    logTail: delegationDiagnostics.logTail,
    exitCode: delegationDiagnostics.exitCode,
    stderr: delegationDiagnostics.stderr,
    sessionError: delegationDiagnostics.sessionError,
    // CR-31: filesCreate теперь в определении — классификация видит ожидаемые артефакты.
    artifactExpected: definition?.filesCreate ?? [],
  });
  const chainTarget =
    st === "success"
      ? definition?.nextTaskOnSuccess || null
      : st === "skipped"
        ? null
        : definition?.nextTaskOnError || null;

  recordRun(
    taskName,
    st,
    startedAt,
    durationMs,
    error,
    chainTarget,
    tokensResolved,
    costResolved,
    resolvedModel,
    preFlightStatus,
    postFlightStatus,
    new Date().toISOString(),
    definition?.workspaceId ?? null,
    definition?.allowedTools ?? null,
    definition?.deniedTools ?? null,
    gateDurationMs,
  );

  // Обратная совместимость: legacy-вызов без --start тоже идёт через durable путь.
  const legacyContext = buildRegisteredContext(taskName);
  if (legacyContext) {
    recordRegisteredRun(legacyContext, {
      status: st === "success" ? "passed" : st === "skipped" ? "skipped" : "failed",
      error,
      evidencePath: logFile,
      tokens: tokensResolved,
      costUsd: costResolved,
      timeMs: durationMs,
      model: resolvedModel,
    });
  }

  await handleCompletion(taskName, st, chainTarget, error, durationMs, tokensResolved, costResolved);
}

/** Зависимости для тестируемой очистки one-shot (P2-27). */
export interface OneShotCleanupDeps {
  platform?: NodeJS.Platform;
  getDefinition?: (name: string) => TaskDefinition | undefined;
  deleteTask?: (name: string) => Promise<void>;
}

/**
 * Удаляет отработавшую ONCE-задачу из Планировщика Windows.
 *
 * `schtasks /create ... /z` должен был делать это сам, но на Win10/11
 * возвращает «The task XML is missing a required element ... EndBoundary»
 * и задача вообще не создаётся. Поэтому чистим после запуска вручную.
 * На Linux/macOS очистка не нужна: `at` и launchd убирают one-shot сами.
 */
/**
 * ST-65.21: ONCE-задачу снимаем из Планировщика ОС только когда запуск
 * действительно состоялся. Status `skipped` означает, что обёртка не
 * стартовала (например, PL-121: в чек-ауте уже идёт другая задача), а nextRun
 * остался прежним — удаление ОС-записи в этом случае безвозвратно теряет
 * запланированный запуск.
 */
export function shouldCleanupOneShotOnCompletion(status: Status): boolean {
  return status !== "skipped";
}

export async function cleanupWindowsOneShotTask(taskName: string, deps: OneShotCleanupDeps = {}): Promise<boolean> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return false;

  const getDefinition = deps.getDefinition ?? getTask;
  const definition = getDefinition(taskName);
  if (definition?.triggerType !== "once") return false;

  const deleteTask = deps.deleteTask ?? ((name: string) => createSchedulerBackend().deleteTask(name));
  try {
    await deleteTask(taskName);
    logRecorderEvent("oneshot.cleaned", taskName);
    return true;
  } catch (err: unknown) {
    logRecorderEvent("oneshot.cleanup_failed", taskName, {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** QA-ERROR-STREAK: число подряд идущих терминальных ошибок в истории задачи. */
function countConsecutiveErrors(taskName: string, window = 50): number {
  const rows = getDb()
    .prepare(
      `SELECT status FROM history
       WHERE lower(task_name) = lower(?)
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(taskName, window) as { status: string }[];
  let streak = 0;
  for (const row of rows) {
    if (row.status !== "error" && row.status !== "timeout") break;
    streak += 1;
  }
  return streak;
}

/**
 * Общая пост-обработка завершённого запуска: уведомление, цепочки задач,
 * DAG-зависимости и повторы. Используется и legacy-режимом, и --finish.
 */
async function handleCompletion(
  taskName: string,
  st: Status,
  chainTarget: string | null,
  error: string | null,
  durationMs: number,
  tokens?: number | null,
  costUsd?: number | null,
): Promise<void> {
  // Уведомление о завершении (webhook). Ошибки отправки логируются внутри
  // и не влияют на историю, цепочки и повторы. Пропуск guard не уведомляем:
  // для него нет отдельного шаблона, а шум в уведомлениях не нужен.
  if (st !== "skipped") {
    await notifyTaskCompletion(taskName, st, durationMs, error, tokens, costUsd, {
      asyncTriage: true,
    });
  }

  // P2-27: Windows не удаляет ONCE-задачи сам, а флаг schtasks `/z` на
  // практике ломает создание задачи («task XML ... EndBoundary»).
  // Поэтому снимаем отработавшую one-shot задачу из Планировщика здесь.
  // ST-65.21: skipped-запуск не отрабатывал — ОС-запись должна жить
  // до исходного runAt, иначе запланированный запуск теряется безвозвратно.
  if (shouldCleanupOneShotOnCompletion(st)) {
    await cleanupWindowsOneShotTask(taskName);
  }

  // Matrix (Спринт 15): клон завершился — двигаем sequential-цепочку или
  // очередь concurrency-лимита (Спринт 17), а когда все клоны готовы —
  // фиксируем агрегат и запускаем matrix-complete.
  try {
    await advanceMatrixAfterClone(taskName);
    await finalizeMatrixIfComplete(taskName);
  } catch (err: unknown) {
    logRecorderEvent("matrix.error", taskName, {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (st === "success") {
    // PL-5.1: один и тот же следующий шаг может прийти и из chainTarget
    // (nextTaskOnSuccess), и из DAG-зависимых (dependsOn). Запускаем каждое
    // имя ровно один раз за завершение: Set по имени, без учёта регистра —
    // именно так сравнивает имена selectDependentsToTrigger.
    const triggered = new Set<string>();
    const nameKey = (name: string): string => name.trim().toLowerCase();

    // Успешный запуск сбрасывает счётчик повторов.
    deleteSetting(retryStateKey(taskName));
    if (chainTarget) {
      const key = nameKey(chainTarget);
      triggered.add(key);
      const started = await triggerTask(chainTarget);
      if (started) {
        logRecorderEvent("chain.triggered", taskName, { nextTask: chainTarget });
      }
    }

    // DAG: после успеха проверяем задачи, у которых эта задача — одна из
    // зависимостей. Запускаем только если ВСЕ зависимости уже успешны и
    // зависимая задача ещё не запускалась после их завершения.
    try {
      // P2-29: по одной последней записи на задачу, а не «последние 200 строк».
      const history = getLatestHistoryByTask() as HistoryRecord[];
      const definitions = listTasks();
      const dependents = selectDependentsToTrigger(taskName, definitions, history);
      for (const dependent of dependents) {
        const key = nameKey(dependent);
        if (triggered.has(key)) {
          // Один шаг попал и в цепочку, и в DAG — второй triggerTask
          // создал бы дублирующий запуск (наблюдалось 09:29:24Z).
          logRecorderEvent("dag.dedup_skipped", taskName, {
            reason: "already triggered via nextTaskOnSuccess",
            nextTask: dependent,
          });
          continue;
        }
        triggered.add(key);
        const started = await triggerTask(dependent);
        if (started) {
          logRecorderEvent("dag.triggered", taskName, { nextTask: dependent });
        }
      }
    } catch (err: unknown) {
      logRecorderEvent("dag.trigger_failed", taskName, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else if (st !== "skipped") {
    // Сначала пытаемся повторить саму задачу; компенсирующая задача запускается
    // только когда повторы исчерпаны (или не настроены).
    // Пропуск guard — не ошибка: повторы и компенсации не запускаются.
    const retryScheduled = await scheduleRetry(taskName);
    if (!retryScheduled && chainTarget) {
      const started = await triggerTask(chainTarget);
      if (started) {
        logRecorderEvent("compensation.triggered", taskName, { nextTask: chainTarget });
      }
    }

    // QA-ERROR-STREAK: после серии терминальных ошибок cron-задача не должна
    // молча гнать следующий тик с будущим nextRun. Снимаем её с расписания и
    // требуем явный retry/resume. Повтор (retryScheduled) и skipped-прогоны
    // не трогаются; порог 0 отключает поведение.
    try {
      const configured = Number(process.env.AGENT_STEWARD_ERROR_STREAK_PAUSE);
      const threshold = Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_ERROR_STREAK_PAUSE;
      const streak = countConsecutiveErrors(taskName);
      if (!retryScheduled && shouldPauseAfterConsecutiveErrors(streak, threshold)) {
        await createSchedulerBackend().pauseTask(taskName);
        logRecorderEvent("error.auto_pause", taskName, {
          status: st,
          reason: `QA-ERROR-STREAK: ${streak} подряд ошибок/таймаутов при пороге ${threshold}; нужен явный retry/resume`,
        });
      }
    } catch (err: unknown) {
      logRecorderEvent("error.auto_pause_failed", taskName, {
        status: st,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Спринт 24: учёт запусков сессии (sessionRunCount) и ротация reuse-сессии
  // при достижении sessionMaxRuns. Не должна ломать завершение запуска.
  try {
    await rotateSessionIfNeeded(taskName);
  } catch (err: unknown) {
    logRecorderEvent("session.rotate_failed", taskName, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Скрипт вызывается и как CLI (node record-history.js ...), и импортируется
 * тестами. main() запускаем только при прямом вызове файла.
 *
 * PL-161: сравниваем РЕАЛЬНЫЕ пути, а не URL. При запуске через junction/symlink
 * (рекомендованный PL-109 способ подключить dist в свежем worktree)
 * process.argv[1] содержит символический путь, а import.meta.url — реальный.
 * Старое сравнение URL молча возвращало false: --start/--finish ничего не
 * делали, обёртки получали пустой stdout, crash recovery не работал.
 * Аналогичный фикс уже есть в core/gate-integrity.ts (PL-131).
 */
function realPathWithFallback(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const cliPath = realPathWithFallback(entry);
  const modulePath = realPathWithFallback(fileURLToPath(import.meta.url));
  return cliPath === modulePath;
}

if (isDirectInvocation()) {
  main().catch((err) => {
    logRecorderEvent("record_history.fatal", "record-history", {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  });
}
