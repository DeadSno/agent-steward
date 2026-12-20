/**
 * AB-8: ad-hoc миссия (`run_mission`) — полоса B execution model.
 *
 * Миссия проходит тот же путь, что и зарегистрированная задача:
 * `createRun → план → маршрут → исполнение → GATE → ledger`. Отличие только
 * в источнике входа: задача не создаётся и не регистрируется в планировщике
 * ОС. Исполнение идёт через обёртку (lock, таймаут, политика прав, Quality
 * Gate, запись истории), но без `schtasks`/`crontab`/`launchd`.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { LOG_DIR, sanitizeName } from "../types.js";
import {
  agentResultGate,
  buildExecutionPlan,
  createAdHocRunContext,
  describeExecutionPlan,
  executeExecutionPlan,
  type ExecutionEscalationOptions,
  type ExecutionPlan,
  type ExecutionResult,
  type Gate,
  type RunContext,
  type RunPermissionPolicy,
  type StepExecutionResult,
  type StepExecutor,
} from "./execution.js";
import { recordAudit } from "./audit.js";
import {
  buildOpencodeConfig,
  compilePermissionPolicy,
  isRiskClass,
  type PolicyLimits,
  type RiskClass,
} from "./permissions.js";
import { ensureWrapper, lockFilePath, writePromptFile, writeWrapperCmd } from "./ps-wrapper.js";
import {
  generateSessionId,
  normalizeSessionMode,
  sessionStatePath,
  writeSessionStateFile,
  type SessionMode,
} from "./session.js";
import { writeBashWrapper } from "./wrappers/bash.js";
import { defaultBudgetSettings, evaluateInflightBudgetGate } from "./budget.js";
import { formatCtxBlockReason, preflightLocalContext } from "./local-ctx.js";
import { LOCAL_TASK_CLASSES, inferTaskClassFromTools, type LocalTaskClass } from "./model-profile.js";
import { HARNESS_VALUES, resolveInvoker, type HarnessName } from "../invokers/agent-invoker.js";
import { encodeRunnerAgentDefaultsAsync, normalizeRunnerConfig, type RunnerConfig } from "./runner.js";
import { normalizePipelineApproval, type PipelineApproval, type PipelineApprovalInput } from "./pipeline-spec.js";

/**
 * Маркер начала прогона в логе задачи/миссии.
 *
 * Лог НЕ очищается перед запуском: при падении до первого вывода обёртки он
 * остался бы пустым и диагностировать причину было бы невозможно. Маркер
 * разделяет прогоны в общем файле и подтверждает, что запуск действительно
 * дошёл до подготовки обёртки.
 */
export function formatLogRunMarker(
  kind: "run" | "mission" | "prepare",
  taskName: string,
  now: Date = new Date(),
): string {
  // "prepare" — задача только что создана/подготовлена, но ещё НЕ запускалась.
  // ВАЖНО: не называть этот маркер "Run started", иначе в логе задачи
  // появляется ложная запись о запуске при create/update/dry-run, хотя
  // реального прогона не было (finding QA #8).
  if (kind === "prepare") {
    return `[agent-steward] === Task prepared ${now.toISOString()} (${taskName}) ===\n`;
  }
  const label = kind === "run" ? "Run" : "Mission";
  return `[agent-steward] === ${label} started ${now.toISOString()} (${taskName}) ===\n`;
}

/** BN-3: верхний предел размера файла лога задачи и размер оставляемого хвоста. */
export const TASK_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const TASK_LOG_TAIL_BYTES = 2 * 1024 * 1024;

/** BN-3: префикс, помечающий корректно обрезанный по хвосту лог. */
export const TASK_LOG_TRIM_MARKER = "[agent-steward] === Log rotated (size limit) ===";

/**
 * BN-3: читает только хвост файла лога, не загружая весь файл в память.
 * Первая (возможно, урезанная) строка отбрасывается, чтобы `extractLastRunLog`
 * и разборщики видели целые строки.
 */
function tailBufferToString(buffer: Buffer, truncated: boolean): string {
  let text = buffer.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (truncated) {
    const nl = text.indexOf("\n");
    if (nl >= 0) text = text.slice(nl + 1);
  }
  return text;
}

/** Синхронный вариант чтения хвоста (для recorder, который работает синхронно). */
export function readTaskLogTailSync(filePath: string, maxBytes = TASK_LOG_TAIL_BYTES): string {
  let fd: number | undefined;
  try {
    fd = fsSync.openSync(filePath, "r");
    const size = fsSync.fstatSync(fd).size;
    const bytes = Math.min(Math.max(1, Math.floor(maxBytes)), size);
    if (bytes <= 0) return "";
    const buffer = Buffer.alloc(bytes);
    fsSync.readSync(fd, buffer, 0, bytes, size - bytes);
    return tailBufferToString(buffer, bytes < size);
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fsSync.closeSync(fd);
      } catch {
        // best effort
      }
    }
  }
}

/** Асинхронный вариант чтения хвоста для get_task_logs (ошибки пробрасывает). */
export async function readTaskLogTail(filePath: string, maxBytes = TASK_LOG_TAIL_BYTES): Promise<string> {
  let handle: fsSync.promises.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, "r");
    const stat = await handle.stat();
    const bytes = Math.min(Math.max(1, Math.floor(maxBytes)), stat.size);
    if (bytes <= 0) return "";
    const buffer = Buffer.alloc(bytes);
    await handle.read(buffer, 0, bytes, stat.size - bytes);
    return tailBufferToString(buffer, bytes < stat.size);
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // best effort
      }
    }
  }
}

/**
 * Возвращает часть лога, относящуюся только к последнему запуску.
 *
 * Лог намеренно дописывается, а не очищается (иначе при падении до первого
 * вывода обёртки диагностировать причину было бы невозможно). Маркеры
 * `Run started`/`Mission started` разделяют прогоны: потребителям лога
 * нужно показывать и разбирать только последний сегмент. `Task prepared`
 * маркером запуска НЕ считается — он пишется при создании/редактировании
 * задачи, когда реального прогона ещё не было.
 */
export function extractLastRunLog(content: string): string {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  let start = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\[agent-steward\] === (Run|Mission) started /.test(lines[i])) {
      start = i;
    }
  }
  return lines.slice(start).join("\n");
}

/**
 * ST-65.36: `extractLastRunLog()` начинает последний прогон с маркера
 * `Run started`, который пишется ПОСЛЕ pre-flight. Поэтому вывод beforeScript
 * присутствовал в файле лога, но отсутствовал в ответе `get_task_logs`.
 * Возвращаем непрерывный блок hook/pre-flight строк сразу перед маркером,
 * не переходя границу предыдущего прогона.
 */
export function extractPreFlightLogLines(content: string): string {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\[agent-steward\] === (Run|Mission) started /.test(lines[i])) {
      start = i;
    }
  }
  if (start <= 0) return "";
  // Якоримся на [stage:preFlight] последнего прогона: [hook] строк может
  // предшествовать и предыдущий post-flight, если между запусками не было
  // маркера Task prepared.
  let preStart = -1;
  for (let i = start - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith("[agent-steward] === ")) break;
    if (lines[i].includes("[stage:preFlight]")) {
      preStart = i;
      break;
    }
  }
  if (preStart < 0) return "";
  const pre: string[] = [];
  for (let i = preStart; i < start; i += 1) {
    if (/\[stage:preFlight\]|\[hook\]|Pre-flight (stdout|stderr|успешно|причина|script)/.test(lines[i])) {
      pre.push(lines[i]);
    }
  }
  return pre.join("\n");
}

/** AB-8.1: спецификация ad-hoc миссии (цель + safety-контракт). */
export interface MissionSpec {
  /** Цель миссии — тот же промпт, что получил бы OpenCode. */
  prompt: string;
  /** Рабочая директория; по умолчанию — cwd процесса. */
  cwd?: string;
  /** Имя запуска в ledger; по умолчанию генерируется `ad-hoc-*`. */
  taskName?: string;
  /** Тип задачи для маршрутизатора; по умолчанию `mission` (local/direct). */
  taskType?: string;
  /** Модель OpenCode (пусто — модель по умолчанию). */
  model?: string;
  /**
   * ST-139.1 (WAVE-3c): модель cloud-ступени эскалации. Без неё — env
   * `AGENT_STEWARD_CLOUD_MODEL`, иначе модель по умолчанию хоста (обёртка
   * без `--model`). Локальная модель из `model` на cloud-ступень не уезжает.
   * ST-143.4: через запятую — цепочка fallback-моделей эскалации (первая —
   * основная, остальные пробуются при ошибке исполнителя ступени).
   */
  cloudModel?: string;
  /**
   * ST-139.1: бюджет токенов миссии. Cloud-эскалация запрещена, когда
   * накопленный расход уже превысил бюджет (аудит
   * `execution.escalation.budget_blocked`); между шагами тот же монитор
   * останавливает прогон целиком (ST-121.1).
   */
  tokenBudget?: number;
  /**
   * ST-143.3: approval перед облачной эскалацией. `true` — канал dashboard
   * по умолчанию; объект/строка нормализуются pipeline-нормализатором.
   * Без поля эскалация мгновенная (прежнее поведение); с полем облачная
   * ступень ждёт решения (pending → гейт блокирует, зерно PL-103 без
   * ожидания: таймаут/onTimeout только фиксируются в метаданных).
   */
  approval?: boolean | PipelineApprovalInput | PipelineApproval;
  /** Режим сессии OpenCode. */
  session?: SessionMode;
  /** Идентификатор сессии для `session=reuse`. */
  sessionId?: string;
  /** Таймаут исполнения в секундах (по умолчанию 3600). */
  timeoutSeconds?: number;
  /** TI-26 (R5): дедлайн миссии в миллисекундах для deadline-aware cloud-first. */
  deadlineMs?: number;
  /** Quality Gate: команда, ненулевой код которой проваливает миссию. */
  gate?: string;
  /** Таймаут Quality Gate в секундах (по умолчанию 300). */
  gateTimeoutSeconds?: number;
  /** Политика прав: hybrid (по умолчанию), secure, legacy. */
  policy?: RunPermissionPolicy;
  /** ARCH-2.1: класс риска R0..R3; без него сохраняется текущее поведение. */
  riskClass?: RiskClass;
  /** Allowlist инструментов; непустой список блокирует остальные. */
  allowedTools?: string[];
  /** Denylist инструментов; выигрывает у allowlist. */
  deniedTools?: string[];
  /** Только построить план и показать трассировку, не исполняя. */
  dryRun?: boolean;
  /** EX-1.1: транспорт исполнения; omission/incomplete → local (fail-open). */
  runner?: RunnerConfig;
  /** ST-131.2: харнесс исполнения; undefined = opencode (прежнее поведение). */
  harness?: HarnessName;
  /**
   * HYB-2.3: per-step hybrid presets (planner/explore — local read-only,
   * edit — local patch, review — по политике HYB-3.1; деградация по
   * умолчанию). Не путать с permission policy "hybrid" в permissions.ts.
   * Отсутствие поля = прежнее поведение целиком.
   */
  hybrid?: boolean;
}

/** Результат ad-hoc миссии. */
export interface MissionResult {
  success: boolean;
  dryRun: boolean;
  runId: string | null;
  status: ExecutionResult["status"] | "planned";
  plan: ExecutionPlan;
  description: string;
  steps: ExecutionResult["steps"];
  error: string | null;
  logFile: string | null;
}

/** Зависимости для тестов: позволяют подменить исполнение без OpenCode. */
export interface MissionDependencies {
  executor?: StepExecutor;
  /**
   * ST-139.1: реестр исполнителей по маршрутам (local/cloud). Если задан,
   * используется вместо одиночного `executor` и вместо подготовленных
   * обёрток; регресс F1-R подаёт сюда два route-sensitive фейка.
   */
  executors?: StepExecutor[];
  /**
   * PL-102: гейт execution loop. По умолчанию используется `agentResultGate`
   * (ошибка/ненулевой код шага = fail), команда quality gate обёртки при этом
   * продолжает выполняться внутри обёртки на каждой попытке.
   */
  gate?: Gate;
  /** PL-102: настройки эскалации; по умолчанию включена. */
  escalation?: ExecutionEscalationOptions;
  /** Хук после подготовки: тест может проверить отсутствие задач в ОС. */
  onPrepared?: (info: { taskName: string; cwd: string }) => void;
}

const DEFAULT_TIMEOUT_SECONDS = 3600;
const MAX_TIMEOUT_SECONDS = 24 * 60 * 60;

/** Активные ad-hoc миссии по workspace — защита от двух миссий в одном репо. */
const activeWorkspaces = new Map<string, string>();

const requireFromCore = createRequire(import.meta.url);

/** Путь к скомпилированному record-history.js (как в index.ts). */
function recorderPath(): string {
  const resolved = requireFromCore.resolve("./record-history.js");
  if (!resolved.endsWith(".ts")) return resolved;
  return resolved.replace(/([\\/])src([\\/])/, "$1dist$2").replace(/\.ts$/, ".js");
}

function assertNonEmpty(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Пустое поле миссии: ${label}.`);
  }
  return value.trim();
}

function positiveInt(value: unknown, label: string, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`Поле миссии "${label}" должно быть целым положительным числом.`);
  }
  return Math.min(value, MAX_TIMEOUT_SECONDS);
}

function normalizeTools(value: unknown, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`Поле миссии "${label}" должно быть массивом строк.`);
  }
  const list = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function newMissionName(): string {
  const stamp = Date.now().toString(36);
  const random = crypto.randomBytes(4).toString("hex");
  return `ad-hoc-${stamp}-${random}`;
}

/**
 * AB-8.1: валидирует и нормализует вход. Возвращает безопасную копию спеки,
 * чтобы CLI/RPC/GUI не могли передать нестроковые поля в обёртку.
 */
export function normalizeMissionSpec(input: MissionSpec): MissionSpec {
  if (!input || typeof input !== "object") {
    throw new Error("Спецификация миссии должна быть объектом.");
  }
  const prompt = assertNonEmpty(input.prompt, "prompt");
  const cwd = input.cwd?.trim() ? path.resolve(input.cwd.trim()) : process.cwd();
  const taskName = input.taskName?.trim() ? input.taskName.trim() : undefined;
  if (taskName && taskName.length > 200) {
    throw new Error("Имя миссии длиннее 200 символов.");
  }
  const session = normalizeSessionMode(input.session);
  if (!session) {
    throw new Error('Поле "session" должно быть new, reuse или last.');
  }
  if (session === "reuse" && input.sessionId !== undefined && !/^ses_[A-Za-z0-9]{10,64}$/.test(input.sessionId)) {
    throw new Error('Поле "sessionId" должно иметь формат ses_<id>.');
  }
  const rawPolicy = input.policy ?? "hybrid";
  if (rawPolicy !== "hybrid" && rawPolicy !== "secure" && rawPolicy !== "legacy") {
    throw new Error('Поле "policy" должно быть hybrid, secure или legacy.');
  }
  if (input.riskClass !== undefined && !isRiskClass(input.riskClass)) {
    throw new Error('Поле "riskClass" должно быть R0, R1, R2 или R3.');
  }
  // ST-131.2: миссия не деградирует молча — неизвестный харнесс это ошибка входа.
  if (input.harness !== undefined && !(HARNESS_VALUES as readonly string[]).includes(input.harness)) {
    throw new Error(`Поле "harness" должно быть одним из: ${HARNESS_VALUES.join(", ")}.`);
  }
  const riskClass = input.riskClass;
  let policy = rawPolicy;
  let allowedTools = normalizeTools(input.allowedTools, "allowedTools");
  let deniedTools = normalizeTools(input.deniedTools, "deniedTools");
  const denied = new Set((deniedTools ?? []).map((tool) => tool.toLowerCase()));
  const conflict = (allowedTools ?? []).find((tool) => denied.has(tool.toLowerCase()));
  if (conflict) {
    throw new Error(`Инструмент "${conflict}" одновременно разрешён и запрещён.`);
  }

  // ARCH-2.2: явно заданный класс риска компилируется в конкретную политику
  // с явными списками инструментов и лимитами. Без явно заданного riskClass
  // поведение (hybrid + исходные списки) остаётся прежним.
  let riskLimits: PolicyLimits | undefined;
  if (riskClass) {
    const compiled = compilePermissionPolicy({
      riskClass,
      policy: input.policy,
      allowedTools,
      deniedTools,
    });
    policy = compiled.policy;
    allowedTools = compiled.allowedTools.length > 0 ? compiled.allowedTools : undefined;
    deniedTools = compiled.deniedTools.length > 0 ? compiled.deniedTools : undefined;
    riskLimits = compiled.limits;
  }

  // ST-139.1: tokenBudget необязателен; заданный обязан быть положительным целым.
  let tokenBudget: number | undefined;
  if (input.tokenBudget !== undefined) {
    if (typeof input.tokenBudget !== "number" || !Number.isInteger(input.tokenBudget) || input.tokenBudget <= 0) {
      throw new Error('Поле миссии "tokenBudget" должно быть целым положительным числом.');
    }
    tokenBudget = input.tokenBudget;
  }
  // TI-26 (R5): deadlineMs необязателен; заданный — положительное конечное число мс.
  let deadlineMs: number | undefined;
  if (input.deadlineMs !== undefined) {
    if (typeof input.deadlineMs !== "number" || !Number.isFinite(input.deadlineMs) || input.deadlineMs <= 0) {
      throw new Error('Поле миссии "deadlineMs" должно быть положительным числом миллисекунд.');
    }
    deadlineMs = input.deadlineMs;
  }

  // ST-143.3: boolean нормализатор pipeline не принимает (возвращает null) —
  // `true` раскрываем здесь в дефолтный dashboard-канал.
  const approval: PipelineApproval | undefined =
    input.approval === true
      ? { channel: "dashboard", timeoutSeconds: 3600, onTimeout: "wait", includeDiff: true }
      : input.approval
        ? (normalizePipelineApproval(input.approval) ?? undefined)
        : undefined;

  return {
    prompt,
    cwd,
    taskName,
    taskType: input.taskType?.trim() || undefined,
    model: input.model?.trim() || undefined,
    cloudModel: input.cloudModel?.trim() || undefined,
    tokenBudget,
    approval,
    session,
    sessionId: input.sessionId?.trim() || undefined,
    timeoutSeconds: positiveInt(input.timeoutSeconds, "timeoutSeconds", DEFAULT_TIMEOUT_SECONDS),
    deadlineMs,
    gate: input.gate?.trim() || undefined,
    gateTimeoutSeconds:
      input.gateTimeoutSeconds === undefined
        ? riskLimits?.gateTimeoutSeconds
        : positiveInt(input.gateTimeoutSeconds, "gateTimeoutSeconds", 300),
    policy,
    allowedTools,
    deniedTools,
    riskClass,
    dryRun: input.dryRun === true,
    runner: normalizeRunnerConfig(input.runner),
    harness: input.harness,
  };
}

/** Создаёт RunContext ad-hoc миссии (без task definition). */
export function createMissionContext(spec: MissionSpec): RunContext {
  return createAdHocRunContext(spec.prompt, {
    cwd: spec.cwd,
    taskName: spec.taskName,
    taskType: spec.taskType ?? "mission",
    riskClass: spec.riskClass,
    policy: spec.policy ?? "hybrid",
    profile: {
      model: spec.model,
      session: spec.session ?? "new",
      sessionId: spec.sessionId,
    },
    safety: {
      policy: spec.policy ?? "hybrid",
      allowedTools: spec.allowedTools,
      deniedTools: spec.deniedTools,
    },
    metadata: {
      mission: true,
      gate: spec.gate ?? null,
      timeoutSeconds: spec.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
      deadlineMs: spec.deadlineMs ?? null,
      harness: spec.harness ?? null,
      // ST-139.1: параметры эскалации — в provenance запуска.
      cloudModel: spec.cloudModel ?? null,
      tokenBudget: spec.tokenBudget ?? null,
      approvalChannel:
        spec.approval && typeof spec.approval === "object" && "channel" in spec.approval ? spec.approval.channel : null,
    },
  });
}

interface WrapperPlan {
  wrapperPath: string;
  logFile: string;
}

/** ST-139.1: вариант обёртки для route-sensitive реестра исполнителей. */
interface WrapperVariant {
  /** Модель этой обёртки; null — без `--model` (модель по умолчанию хоста). */
  model?: string | null;
  /** Суффикс имени файла обёртки (local/cloud не должны затирать друг друга). */
  nameSuffix?: string;
  /** Cloud-вариант не пишет второй маркер старта в общий лог миссии. */
  skipMarker?: boolean;
}

/** Готовит обёртку с lock/таймаутом/политикой/Quality Gate, но без ОС. */
async function prepareWrapper(
  spec: MissionSpec,
  context: RunContext,
  taskName: string,
  variant?: WrapperVariant,
): Promise<WrapperPlan> {
  const sanitized = sanitizeName(taskName);
  const wrapperSanitized = variant?.nameSuffix ? `${sanitized}${variant.nameSuffix}` : sanitized;
  const model = variant && "model" in variant ? (variant.model ?? undefined) : spec.model;
  const logFile = path.join(LOG_DIR, `${sanitized}.log`);
  const promptFile = await writePromptFile(taskName, spec.prompt);
  await fs.mkdir(LOG_DIR, { recursive: true });
  if (!variant?.skipMarker) {
    try {
      // Не очищаем лог: при раннем падении до вывода обёртки он остался бы пустым.
      // Дописываем маркер начала прогона — он же разделяет запуски в общем файле.
      await fs.appendFile(logFile, formatLogRunMarker("mission", taskName), "utf8");
    } catch (error) {
      // Обёртки пишут лог через >> и создают файл сами: маркер нужен только для
      // диагностики. Не срываем миссию из-за прав доступа к каталогу логов.
      console.warn(
        `[agent-steward] Не удалось записать маркер в лог миссии (${logFile}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const lockFile = lockFilePath(taskName);
  const sessionMode = spec.session ?? "new";
  let sessionId = spec.sessionId;
  if (sessionMode === "reuse" && !sessionId) {
    sessionId = generateSessionId();
  }
  if (sessionMode === "reuse") {
    await writeSessionStateFile(taskName, sessionId);
  }
  const sessionFile = sessionMode === "reuse" ? sessionStatePath(taskName) : undefined;
  const timeoutSeconds = spec.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  // EX-1.1: при выбранном transport обёртка запускает `runner-run` с одним
  // base64-токеном вместо прямой команды агента (fail-open внутри resolveRunner).
  const runner = normalizeRunnerConfig(spec.runner);
  // ST-63.4: local runner идёт напрямую через харнесс; мост runner-run нужен
  // только для docker/ssh (иначе обёртка пыталась выполнить токен через CLI).
  const bridgeRunner =
    runner && (runner.kind === "docker" || runner.kind === "ssh") && runner.optOut !== true ? runner : undefined;
  const runnerDefaults = bridgeRunner
    ? await encodeRunnerAgentDefaultsAsync({
        runner: bridgeRunner,
        harness: (() => {
          const built = resolveInvoker(spec.harness ?? "opencode").buildCommand({ env: {} });
          return { commandPath: built.commandPath, args: built.args };
        })(),
      })
    : undefined;

  if (process.platform === "win32") {
    const permissionsConfig = buildOpencodeConfig({
      policy: context.safety.policy,
      allowedTools: spec.allowedTools,
      deniedTools: spec.deniedTools,
    });
    await ensureWrapper();
    const wrapperPath = await writeWrapperCmd(
      wrapperSanitized,
      taskName,
      promptFile,
      timeoutSeconds,
      lockFile,
      context.cwd,
      logFile,
      recorderPath(),
      spec.gate,
      model,
      undefined,
      undefined,
      undefined,
      spec.allowedTools,
      spec.deniedTools,
      undefined,
      undefined,
      sessionMode,
      sessionId,
      spec.gateTimeoutSeconds,
      permissionsConfig,
      { policy: context.safety.policy, legacyShell: false },
      sessionFile,
      // worktree / helper / guards / guardHelper / gateAllowPaths — не используются в миссии.
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runnerDefaults,
      undefined, // ST-63.6: answerExpect — миссия content-gate не использует
    );
    return { wrapperPath, logFile };
  }

  const wrapperPath = await writeBashWrapper({
    sanitizedName: wrapperSanitized,
    taskName,
    promptFile,
    timeoutSeconds,
    lockFile,
    workdir: context.cwd,
    logFile,
    recorderFile: recorderPath(),
    qualityGate: spec.gate,
    model,
    policy: context.safety.policy,
    allowedTools: spec.allowedTools,
    deniedTools: spec.deniedTools,
    sessionMode,
    sessionId,
    sessionFile,
    gateTimeoutSeconds: spec.gateTimeoutSeconds,
    harnessDefaults: runnerDefaults,
  });
  return { wrapperPath, logFile };
}

/** Прямой запуск обёртки: ОС-задача не создаётся, процесс ждём здесь. */
async function runWrapperProcess(
  wrapperPath: string,
  cwd: string,
  timeoutSeconds: number,
): Promise<{ output: string; error: string | null }> {
  const timeoutMs = (timeoutSeconds + 120) * 1000;
  return new Promise((resolve) => {
    const child =
      process.platform === "win32"
        ? // WAVE-3c pt4: встроенные кавычки в аргументе Node экранирует как \" — cmd.exe
          // видит `\"path\"` и отвечает «не является внутренней или внешней командой»
          // (воспроизведено живым зондом: все ступени лестницы умирали за ~40 мс).
          // WAVE-3d pt3 (F1-R2 регресс на пути с пробелами): /s здесь вреден —
          // он снимает кавычки, которыми Node закавытил путь с пробелами, и cmd
          // режет путь по пробелу. Сырой путь с /d /c работает и с пробелами,
          // и без (проверено вариантами спауна на живом .cmd).
          spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", wrapperPath], {
            cwd,
            windowsHide: true,
            // WAVE-3g pt2: stdin — ignore, не pipe: открытая pipe без записи
            // наследуется цепочкой cmd→powershell→opencode run, который читает
            // stdin до EOF и виснет до таймаута (живой прогон 2c58b9f4…:
            // cloud-ступень 150 с в ожидании при pong за 3 с через invoke).
            stdio: ["ignore", "pipe", "pipe"],
            env: process.env,
          })
        : spawn("bash", [wrapperPath], {
            cwd,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
            env: process.env,
          });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const append = (target: "out" | "err", chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (target === "out") stdout = (stdout + text).slice(-200_000);
      else stderr = (stderr + text).slice(-200_000);
    };
    child.stdout?.on("data", (chunk: Buffer) => append("out", chunk));
    child.stderr?.on("data", (chunk: Buffer) => append("err", chunk));

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      resolve({
        output: stdout,
        error: `Миссия превысила внешний таймаут ${timeoutSeconds + 120} с.`,
      });
    }, timeoutMs);
    timer.unref?.();

    const finish = (error: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ output: [stdout.trim(), stderr.trim()].filter(Boolean).join("\n"), error });
    };

    child.on("error", (error) => finish(error.message));
    child.on("close", (code, signal) => {
      if (code === 0) {
        finish(null);
        return;
      }
      finish(`Обёртка миссии завершилась с кодом ${code ?? "null"}${signal ? ` (сигнал ${signal})` : ""}.`);
    });
  });
}

/**
 * ST-139.1 (WAVE-3c): модель cloud-ступени миссии — явная из спеки, иначе env
 * `AGENT_STEWARD_CLOUD_MODEL`, иначе undefined (модель по умолчанию хоста;
 * обёртка без `--model`). Локальная `model` миссии сюда не подмешивается.
 */
export function resolveMissionCloudModel(spec: Pick<MissionSpec, "cloudModel">): string | undefined {
  return resolveMissionCloudModels(spec)[0];
}

/**
 * ST-143.4: цепочка cloud-моделей эскалации. Источник тот же, что у
 * `resolveMissionCloudModel` (спека, иначе env), значение делится по запятой:
 * пустые элементы отбрасываются. Одна модель (или ни одной) — прежнее
 * поведение ST-139.1; несколько — failover-цепочка в дефолтном реестре.
 */
export function resolveMissionCloudModels(spec: Pick<MissionSpec, "cloudModel">): string[] {
  const raw = spec.cloudModel?.trim() || process.env.AGENT_STEWARD_CLOUD_MODEL?.trim() || "";
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * WAVE-3c pt2: класс задачи миссии для профильного preflight — тот же вывод,
 * что у зарегистрированных задач: явный класс из `LOCAL_TASK_CLASSES`, иначе
 * по белому списку инструментов (`inferTaskClassFromTools`, fallback patch).
 * Никогда не выводится из имени миссии (ST-135).
 */
export function resolveMissionTaskClass(spec: Pick<MissionSpec, "taskType" | "allowedTools">): LocalTaskClass {
  const declared = spec.taskType?.trim().toLowerCase();
  if (declared && (LOCAL_TASK_CLASSES as readonly string[]).includes(declared)) {
    return declared as LocalTaskClass;
  }
  return inferTaskClassFromTools(spec.allowedTools);
}

/**
 * PL-92: исполнитель миссии-обёртки. Экспортируется, чтобы фасад resume мог
 * воссоздать его из дескриптора, сохранённого в `runs.metadata_json`.
 *
 * ST-139.1: с `options.route` исполнитель route-sensitive — отдельный id,
 * `supports` только свой маршрут, дескриптор несёт route/model. Без опций —
 * прежний единый исполнитель (resume старых дескрипторов, PL-102 guard).
 */
export function createMissionWrapperExecutor(
  wrapperPath: string,
  spec: Pick<MissionSpec, "cwd" | "timeoutSeconds">,
  options?: { route?: "local" | "cloud"; model?: string | null },
): StepExecutor {
  const cwd = spec.cwd ?? process.cwd();
  const timeoutSeconds = spec.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const route = options?.route;
  return {
    id: route ? `mission-wrapper-${route}` : "mission-wrapper",
    descriptor: {
      kind: "mission-wrapper",
      wrapperPath,
      cwd,
      timeoutSeconds,
      ...(route ? { route, model: options?.model ?? null } : {}),
    },
    supports: route ? (candidate) => candidate.executor === route : (candidate) => candidate.executor !== null,
    async execute() {
      const { output, error } = await runWrapperProcess(wrapperPath, cwd, timeoutSeconds);
      return error ? { output, error } : { output };
    },
  };
}

/** ST-143.4: провал одной ступени цепочки cloud-моделей (для аудита). */
export interface MissionCloudFailoverStep {
  model: string;
  nextModel: string | null;
  error: string;
}

/**
 * ST-143.4: исполнитель цепочки cloud-моделей. Пробует обёртки по порядку,
 * пока одна не вернёт результат без ошибки (402/недоступность модели — та же
 * ветка: любая ошибка исполнителя). Каждый провал — `onStepFailure` (аудит
 * `mission.cloud_failover` у вызывающего). Все провалились — возвращается
 * последний результат с его ошибкой. Дескриптор — первой ступени: resume
 * после краша восстанавливает основную модель (полная цепочка в
 * дескрипторе не сериализуется, PL-92).
 */
export function createMissionCloudFailoverExecutor(
  entries: { model: string; executor: StepExecutor }[],
  onStepFailure?: (step: MissionCloudFailoverStep) => void,
): StepExecutor {
  const first = entries[0];
  return {
    id: "mission-wrapper-cloud",
    descriptor: first?.executor.descriptor,
    supports: first ? (route) => first.executor.supports(route) : (route) => route.executor === "cloud",
    async execute(input) {
      let last: StepExecutionResult | undefined;
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        last = await entry.executor.execute(input);
        if (!last.error) return last;
        onStepFailure?.({
          model: entry.model,
          nextModel: entries[index + 1]?.model ?? null,
          error: last.error,
        });
      }
      return last ?? { output: "", error: "ST-143.4: цепочка cloud-моделей пуста" };
    },
  };
}

/**
 * AB-8: единая точка входа ad-hoc миссии для CLI, RPC и GUI.
 *
 * Инварианты PIPELINE §2.1: нет записи в планировщике ОС, работают
 * GATE, политика прав, ledger (`runs`/`run_steps`) и аудит; параллельные
 * обычные миссии в одном workspace не допускаются.
 *
 * W-3 (контракт dryRun): `dryRun: true` строит план и описание, но не захватывает
 * `activeWorkspaces` и не пишет ledger (`runs`/`run_steps`) — это контракт, а не
 * утечка контекста. Поэтому несколько dry-run в одном `cwd` проходят параллельно.
 */
export async function runMission(input: MissionSpec, dependencies: MissionDependencies = {}): Promise<MissionResult> {
  const spec = normalizeMissionSpec(input);
  const taskName = spec.taskName ?? newMissionName();
  spec.taskName = taskName;
  const context = createMissionContext(spec);
  // WAVE-3c pt2: паритет профильного preflight с registered-путём
  // (`prepareBudgetedLocalPrompt`): неподдержанный класс задачи для локальной
  // модели и переполнение контекста блокируют миссию ДО плана и dryRun-ветки,
  // т.е. dry и live дают одинаковый вердикт (ST-130.1-стиль). Не-локальные
  // модели (cloud/test) проходят как `not_local`; недоступность Ollama не
  // блокирует (`unknown`), отказ профиля виден и без сети.
  const fit = await preflightLocalContext({
    model: spec.model,
    prompt: spec.prompt,
    env: process.env,
    taskClass: resolveMissionTaskClass(spec),
  });
  if (fit.status === "overflow" || fit.status === "unsupported") {
    throw new Error(formatCtxBlockReason(fit));
  }
  const plan = await buildExecutionPlan(context);
  const description = describeExecutionPlan(plan);

  if (spec.dryRun) {
    dependencies.onPrepared?.({ taskName, cwd: context.cwd });
    return {
      success: true,
      dryRun: true,
      runId: null,
      status: "planned",
      plan,
      description,
      steps: [],
      error: null,
      logFile: null,
    };
  }

  const workspaceKey = path.resolve(context.cwd);
  const running = activeWorkspaces.get(workspaceKey);
  if (running) {
    throw new Error(`В workspace ${workspaceKey} уже выполняется миссия "${running}". Дождитесь её завершения.`);
  }
  activeWorkspaces.set(workspaceKey, taskName);

  try {
    let executors: StepExecutor[];
    let logFile: string | null = null;
    if (dependencies.executors && dependencies.executors.length > 0) {
      executors = dependencies.executors;
    } else if (dependencies.executor) {
      executors = [dependencies.executor];
    } else {
      // ST-139.1 (F1-R): route-sensitive реестр вместо одного исполнителя.
      // Local-обёртка — с моделью миссии; cloud-обёртка — отдельный файл со
      // своей моделью (resolveMissionCloudModel). Эскалация меняет executor
      // (PL-102 guard видит разные id), а не только route в плане.
      const preparedLocal = await prepareWrapper(spec, context, taskName);
      logFile = preparedLocal.logFile;
      const cloudModels = resolveMissionCloudModels(spec);
      let cloudExecutor: StepExecutor;
      if (cloudModels.length > 1) {
        // ST-143.4: цепочка провайдеров — отдельная обёртка на модель, один
        // failover-исполнитель пробует их по порядку при ошибке ступени.
        const entries: { model: string; executor: StepExecutor }[] = [];
        for (let index = 0; index < cloudModels.length; index += 1) {
          const prepared = await prepareWrapper(spec, context, taskName, {
            model: cloudModels[index],
            nameSuffix: `-cloud-${index + 1}`,
            skipMarker: true,
          });
          entries.push({
            model: cloudModels[index],
            executor: createMissionWrapperExecutor(prepared.wrapperPath, spec, {
              route: "cloud",
              model: cloudModels[index],
            }),
          });
        }
        cloudExecutor = createMissionCloudFailoverExecutor(entries, ({ model, nextModel, error }) => {
          recordAudit({
            action: "mission.cloud_failover",
            targetType: "task",
            target: taskName,
            actor: "execution-loop",
            source: "runMission",
            details: { model, nextModel, error },
          });
        });
      } else {
        const cloudModel = cloudModels[0];
        const preparedCloud = await prepareWrapper(spec, context, taskName, {
          model: cloudModel ?? null,
          nameSuffix: "-cloud",
          skipMarker: true,
        });
        cloudExecutor = createMissionWrapperExecutor(preparedCloud.wrapperPath, spec, {
          route: "cloud",
          model: cloudModel ?? null,
        });
      }
      executors = [
        createMissionWrapperExecutor(preparedLocal.wrapperPath, spec, {
          route: "local",
          model: spec.model ?? null,
        }),
        cloudExecutor,
      ];
    }
    dependencies.onPrepared?.({ taskName, cwd: context.cwd });

    // ST-139.1: бюджет миссии — монитор ST-121.1 поверх tokenBudget. Он же
    // гейтит cloud-ступень внутри шага (execution.escalation.budget_blocked)
    // и останавливает прогон между шагами. Без tokenBudget поведение прежнее.
    const inflightBudget = spec.tokenBudget
      ? {
          evaluate: (usage: { tokens: number; costUsd: number }) =>
            evaluateInflightBudgetGate([], defaultBudgetSettings(), taskName, spec.tokenBudget, usage),
        }
      : undefined;

    const result = await executeExecutionPlan(plan, {
      executors,
      stopOnError: true,
      // PL-102: реальный mission-путь теперь использует тот же контур
      // retry/эскалации/обучения capability map, что и тесты PL-93/PL-94.
      gate: dependencies.gate ?? agentResultGate,
      escalation: {
        enabled: true,
        degradation: { enabled: true },
        ...(dependencies.escalation ?? {}),
        // ST-143.3: approval из спецификации миссии выигрывает у dependencies.
        ...(spec.approval && typeof spec.approval === "object" && "channel" in spec.approval
          ? {
              approval: {
                channel: spec.approval.channel,
                includeDiff: spec.approval.includeDiff,
                timeoutSeconds: spec.approval.timeoutSeconds,
                onTimeout: spec.approval.onTimeout,
              },
            }
          : {}),
      },
      ...(inflightBudget ? { inflightBudget } : {}),
      metadata: {
        adHoc: true,
        gate: spec.gate ?? null,
        timeoutSeconds: spec.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
        cloudModel: spec.cloudModel ?? null,
        tokenBudget: spec.tokenBudget ?? null,
        ...(spec.hybrid === true ? { hybrid: true } : {}),
      },
    });

    return {
      success: result.status === "passed",
      dryRun: false,
      runId: result.runId,
      status: result.status,
      plan,
      description,
      steps: result.steps,
      error: result.error,
      logFile,
    };
  } finally {
    activeWorkspaces.delete(workspaceKey);
  }
}
