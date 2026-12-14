/**
 * ST-99.2: пустой или пробельный prompt делает определение невалидным.
 *
 * Чистая функция без ФС/БД: `schedule_task` отклоняет пустой prompt на уровне
 * Zod, но определения, восстановленные из планировщика ОС (V009-PLUGIN-1),
 * попадают в dry_run в обход этой валидации. Проверка нужна именно здесь,
 * чтобы не показывать для такой задачи команду `opencode run --auto ""`
 * и оценки по глобальной истории.
 */
export function isEmptyPromptInvalid(prompt: string | null | undefined): boolean {
  return typeof prompt !== "string" || prompt.trim().length === 0;
}

/**
 * Dry-Run (Спринт 14): симуляция конвейера задачи без реального запуска.
 *
 * Строит топологический порядок зависимостей, показывает фактические команды,
 * cwd, роли (ограничения инструментов) и оценки по последним запускам.
 * Никогда не исполняет команды — только анализ определений.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileText } from "./async-shell.js";
import { loadTaskDefinitions } from "../task-transfer.js";
import { getHistory } from "../db/history-repo.js";
import { delegationReportHint, STRUCTURED_OUTPUT_CONTRACT } from "../delegation-contract.js";
import { getWorkspace } from "../workspaces.js";
import { expandMatrixTask } from "./matrix.js";
import {
  nextRun,
  activeWindowState,
  assessCronWindowFeasibility,
  needsPollMode,
  windowFeasibilityReasonText,
} from "./schedule-v2.js";
import { checkGitTrigger } from "./git-trigger.js";
import { catalogPricePerMillion, isZeroCostModel, zeroCostReason, type ZeroCostReason } from "./opencode-models.js";
import { isLocalModelProvider, modelAvailabilityIssue } from "./opencode-cli.js";
import { gateAllowPathsFromAfterScript } from "./ps-wrapper.js";
import {
  formatCtxBlockReason,
  inferTaskClassFromTools,
  preflightLocalContext,
  type LocalTaskClass,
} from "./local-ctx.js";
import { applyPromptBudget, promptBudgetFromProfile } from "./prompt-budget.js";
import { formatToolPolicySummary, resolveTaskToolPolicy, type TaskToolPolicy } from "./tool-call-guard.js";
import { resolveDelegationReportPath } from "./delegation-report.js";
import {
  formatProtectedModelWarning,
  formatVramPressureWarning,
  isProtectedModel,
  preflightVramPressure,
  resolveLocalVramPolicy,
} from "./local-vram.js";
import { isLocalModelRef } from "./local-progress.js";
import { capTaskClassForProfile, resolveModelProfile } from "./model-profile.js";
import { extractScopePaths } from "./scheduler/run-now.js";
import { resolveInvoker } from "../invokers/agent-invoker.js";
import {
  resolveHybridStepPreset,
  toHybridDryRunPlannedRoute,
  type HybridDryRunPlannedRoute,
} from "./hybrid-presets.js";
import {
  normalizeRunnerConfig,
  resolveNodeExecutableAsync,
  runnerModelRequirementIssue,
  RUNNER_BRIDGE_PATH,
} from "./runner.js";
import { t } from "../i18n.js";
import type { TaskDefinition } from "../task-transfer.js";

/**
 * QV-9: cron срабатывает чаще, чем раз в 5 минут, круглосуточно.
 * Поддерживаются `* * * * *`, каждый N-ю минуту (N <= 5) и списки минут с
 * минимальным циклическим шагом <= 5. Часовой/дневной фильтр означает,
 * что задача не является «постоянным опросом» и отдельно не предупреждается.
 */
export function isFrequentCron(schedule: string): boolean {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length < 5) return false;
  const [minute, hour, dom, month, dow] = parts;
  if (hour !== "*" || dom !== "*" || month !== "*" || dow !== "*") return false;
  if (minute === "*") return true;
  const step = /^\*\/(\d+)$/.exec(minute);
  if (step) return Number(step[1]) <= 5;
  const minutes = minute.split(",").map((m) => Number(m));
  if (minutes.length > 1 && minutes.every((n) => Number.isInteger(n) && n >= 0 && n < 60)) {
    const sorted = [...minutes].sort((a, b) => a - b);
    let minStep = 60 - sorted[sorted.length - 1] + sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      minStep = Math.min(minStep, sorted[i] - sorted[i - 1]);
    }
    return minStep <= 5;
  }
  return false;
}

/**
 * PL-49: минимальный интервал срабатывания cron в минутах для простых
 * выражений. Возвращает null, если интервал нельзя надёжно вывести.
 */
export function minimumCronIntervalMinutes(schedule: string): number | null {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length < 5) return null;
  const [minute, hour, dom, month, dow] = parts;
  if (hour !== "*" || dom !== "*" || month !== "*" || dow !== "*") return null;
  if (minute === "*") return 1;
  const step = /^\*\/(\d+)$/.exec(minute);
  if (step) {
    const n = Number(step[1]);
    return n >= 1 && n <= 60 ? n : null;
  }
  const minutes = minute.split(",").map((m) => Number(m));
  if (minutes.length > 1 && minutes.every((n) => Number.isInteger(n) && n >= 0 && n < 60)) {
    const sorted = [...minutes].sort((a, b) => a - b);
    let minStep = 60 - sorted[sorted.length - 1] + sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      minStep = Math.min(minStep, sorted[i] - sorted[i - 1]);
    }
    return minStep;
  }
  return null;
}

export interface DryRunRoleScoped {
  allowed?: string[];
  denied?: string[];
}

/**
 * Детали триггера (Спринт 27): чем задача запускается и не будет ли запуск
 * пропущен из-за окна/дней недели. Для git-триггера — состояние репозитория.
 */
export interface DryRunTriggerDetails {
  type: "manual" | "cron" | "file" | "git" | "mcp-event" | "once";
  /** Человекочитаемое объяснение условия запуска. */
  explanation: string;
  /** PL-50: cron не expressible в schtasks — ОС опрашивает его каждую минуту. */
  polling?: boolean;
  /** Состояние окна запуска и разрешённых дней недели (если заданы). */
  activeWindow?: {
    active: boolean;
    reason?: string;
    nextOpenAt: string | null;
  };
  /** Состояние git-триггера на момент dry-run. */
  git?: {
    branch: string | null;
    head: string | null;
    lastCommit: string | null;
    changedFiles: string[];
    matched: string[];
  };
  /** Настройки файлового триггера. */
  file?: {
    watchPath: string | null;
    globs: string[];
    ignore: string[];
  };
}

export interface DryRunTaskItem {
  name: string;
  order: number;
  /** PL-26/PL-30: реальный triggerType definition (совпадает с triggerDetails.type). */
  trigger: DryRunTriggerDetails["type"];
  /** Как задача попала в симуляцию: manual — корень, dag — через dependsOn. */
  entryMode: "manual" | "dag";
  cwd: string;
  command: string;
  workspace?: { name: string; path: string };
  preFlight?: string | null;
  postFlight?: string | null;
  qualityGate?: string | null;
  roleScoped?: DryRunRoleScoped | null;
  /** ST-129.12: эффективный пресет инструментов и причина сужения. */
  toolPolicy?: TaskToolPolicy;
  /**
   * HYB-2.3: запланированный маршрут шага в hybrid-режиме (пресет, цель,
   * toolsMode, объективный gate). Заполняется только при `hybrid: true`
   * в определении задачи; вне hybrid поле отсутствует целиком.
   */
  plannedRoute?: HybridDryRunPlannedRoute;
  estimatedDurationSec?: number | null;
  estimatedCostUsd?: number | null;
  estimatedTokens?: number | null;
  /** Для клона матрицы — имя родителя-шаблона (Спринт 15). */
  matrixParent?: string;
  /** Режим сессии OpenCode (Спринт 24): new (по умолчанию), reuse, last. */
  session?: string | null;
  /** Идентификатор переиспользуемой сессии (только для session=reuse). */
  sessionId?: string | null;
  /**
   * Windows-режим входа (Спринт 27.5.4): false — задача интерактивная и идёт
   * только при активном входе пользователя (Interactive only); true — запуск
   * без входа через `/ru SYSTEM` (session 0, без профиля пользователя).
   * На Linux/macOS поле всегда false: cron работает без входа, launchd-агент —
   * только при входе.
   */
  runWhenLoggedOff?: boolean;
  /** Человекочитаемое пояснение к режиму входа (для отчёта dry-run). */
  logonMode?: string | null;
  /**
   * Эффективное расписание cron-задачи (Спринт 19): пояс, окно запуска и
   * ближайшие срабатывания с учётом часового пояса. Позволяет проверить
   * пересчёт cron до регистрации в ОС.
   */
  scheduleDetails?: {
    cron: string;
    timezone: string | null;
    notBefore: string | null;
    notAfter: string | null;
    pausedUntil: string | null;
    nextRuns: string[];
  };
  /** Детали триггера и причина возможного пропуска (Спринт 27). */
  triggerDetails?: DryRunTriggerDetails;
  /** T-7.2: необязательная рекомендация модели по сложности задачи. */
  modelRecommendation?: ModelRecommendation;
  /**
   * ST-99.2: задача невалидна — оценка и запуск для неё не предлагаются.
   * Выставляется, например, для определений с пустым prompt, поднятых из ОС
   * в обход Zod-валидации `schedule_task`.
   */
  invalid?: boolean;
  /** ST-99.2: человекочитаемая причина невалидности (дублирует warning). */
  invalidReason?: string;
  /** ST-130.1: блокировка локальным профилем/контекстом (как в живом preflight). */
  localBlocked?: boolean;
}

/** ST-96.2: минимальный срез истории запуска, достаточный для выбора модели. */
export interface ModelRunSample {
  status: string;
  model?: string | null;
  durationMs?: number | null;
  tokens?: number | null;
}

/**
 * ST-96.2: контекст выбора модели. Все поля необязательны: без истории
 * поведение остаётся детерминированной эвристикой по промпту.
 */
export interface ModelChoiceContext {
  prompt?: string | null;
  currentModel?: string | null;
  answerExpect?: readonly string[] | null;
  qualityGate?: string | null;
  allowedTools?: readonly string[] | null;
  deniedTools?: readonly string[] | null;
  /** История конкретной задачи (новые записи сверху). */
  taskHistory?: readonly ModelRunSample[] | null;
  /** История всех задач (новые записи сверху). */
  globalHistory?: readonly ModelRunSample[] | null;
}

export type ModelChoiceBasis = "explicit" | "task-history" | "model-history" | "task-shape" | "prompt-heuristic";

/** T-7.2: рекомендация модели — подсказка, а не автоматическая подмена choice пользователя. */
export interface ModelRecommendation {
  tier: "routine" | "complex";
  model: string;
  reason: string;
  currentModel: string | null;
  /** false, если пользователь уже задал модель явно. */
  recommended: boolean;
  /** ST-96.2: на чём основан выбор модели. */
  basis?: ModelChoiceBasis;
  taskSize?: "trivial" | "standard" | "large";
  taskKind?: "structured-check" | "read-only-check" | "mutation" | "audit" | "general";
  evidence?: {
    successes: number;
    failures: number;
    avgDurationSec: number | null;
    avgTokens: number | null;
    model: string;
  };
}

export interface TaskShape {
  taskSize: NonNullable<ModelRecommendation["taskSize"]>;
  taskKind: NonNullable<ModelRecommendation["taskKind"]>;
}

export interface DryRunTotals {
  estimatedDurationSec?: number | null;
  estimatedCostUsd?: number | null;
  estimatedTokens?: number | null;
}

export interface DryRunReport {
  success: boolean;
  taskName: string;
  tasks: DryRunTaskItem[];
  totals: DryRunTotals;
  warnings: string[];
  // CR-12: причина отказа на уровне отчёта (= invalidReason первой
  // невалидной задачи конвейера); без поля у успешных отчётов.
  error?: string;
}

/** Сколько последних успешных/любых запусков усредняем для оценки. */
const ESTIMATE_SAMPLE = 10;

/** Средняя цена за 1K токенов (должна совпадать с dashboards/server.ts). */
export const ESTIMATED_COST_PER_1K_TOKENS_USD = 0.003;

/**
 * T-7.2: дешёвая/free-модель для рутины, дорогая — только для сложных задач.
 *
 * Функция чистая и намеренно не меняет definition задачи: рекомендация
 * попадает в отчёт dry-run, а финальное решение остаётся за пользователем.
 * Порог сложности эвристический и детерминированный — никаких вызовов модели
 * и случайности.
 */
const COMPLEX_TASK_PATTERN =
  /(?:refactor|architect|migration|debug|postmortem|audit|security|сложн|архитектур|рефактор|миграц|отлад|аудит|безопасност)/i;
const ROUTINE_MODEL = "opencode/hy4-flash-free";
const COMPLEX_MODEL = "anthropic/claude-3-5-sonnet";

// ST-65.44: живой ОС-зонд с qwen3-light отвечал по-английски на русский
// structured-output промпт. Для таких запросов рекомендуем более сильную
// локальную модель, сохраняя локальность и нулевую стоимость.
export const RUSSIAN_STRUCTURED_MODEL = "ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M";

const WEAK_LOCAL_MODEL_RE = /(?:qwen3-light|1\.7b)/i;
const STRUCTURED_OUTPUT_RE = /FINDING:|VERDICT:|структурирован|structured\s+output|\bJSON\b/i;

export function isRussianStructuredPrompt(prompt: string | null | undefined): boolean {
  const text = typeof prompt === "string" ? prompt : "";
  return /[\u0400-\u04FF]/.test(text) && STRUCTURED_OUTPUT_RE.test(text);
}

/**
 * ST-98.1: честно называем причину нулевой стоимости. Раньше все три случая
 * писались как «локальная/бесплатная», из-за чего облачная free-модель
 * `opencode/hy4-flash-free` выглядела как локальная (Ollama).
 */
export function zeroCostPhrase(model: string | undefined): string | null {
  const reason: ZeroCostReason | null = zeroCostReason(model);
  switch (reason) {
    case "local":
      return "локальная модель (0 USD)";
    case "free":
      return "бесплатная модель провайдера (0 USD)";
    case "catalog":
      return "модель с нулевой ценой в каталоге (0 USD)";
    default:
      return null;
  }
}

const READ_ONLY_TOOL_NAMES = new Set(["read", "grep", "glob", "list", "webfetch", "websearch", "view", "search"]);
const MUTATION_TOOL_NAMES = new Set([
  "write",
  "edit",
  "shell",
  "bash",
  "powershell",
  "patch",
  "task",
  "subagent",
  "apply_patch",
]);

/**
 * ST-96.2: форма задачи считается по объёму промпта, Markup-ARG expectation и
 * инструментам — а не только по ключевым словам «сложности».
 */
export function classifyTaskShape(prompt?: string | null, context?: ModelChoiceContext | null): TaskShape {
  const text = typeof prompt === "string" ? prompt : typeof context?.prompt === "string" ? context.prompt : "";
  const taskSize: TaskShape["taskSize"] = text.length > 1200 ? "large" : text.length <= 600 ? "trivial" : "standard";
  const tools = (context?.allowedTools ?? [])
    .filter((tool): tool is string => typeof tool === "string")
    .map((tool) => tool.trim().toLowerCase());
  const hasGateMarkers = (context?.answerExpect ?? []).some(
    (item) => typeof item === "string" && item.trim().length > 0,
  );
  const structured = hasGateMarkers || STRUCTURED_OUTPUT_RE.test(text);
  const readOnly = tools.length > 0 && tools.every((tool) => READ_ONLY_TOOL_NAMES.has(tool));
  const mutation = tools.some((tool) => MUTATION_TOOL_NAMES.has(tool));
  const audit = COMPLEX_TASK_PATTERN.test(text);
  let taskKind: TaskShape["taskKind"] = "general";
  if (structured) taskKind = "structured-check";
  else if (readOnly) taskKind = "read-only-check";
  else if (mutation) taskKind = "mutation";
  else if (audit) taskKind = "audit";
  return { taskSize, taskKind };
}

function isSuccessfulRun(status: string | null | undefined): boolean {
  const value = typeof status === "string" ? status.trim().toLowerCase() : "";
  return value === "success" || value === "completed" || value === "ok";
}

function summarizeModelRuns(
  runs: readonly ModelRunSample[],
  model?: string | null,
): NonNullable<ModelRecommendation["evidence"]> | null {
  const wanted = typeof model === "string" && model.trim() ? model.trim() : null;
  const relevant = wanted ? runs.filter((run) => typeof run.model === "string" && run.model.trim() === wanted) : runs;
  const successes = relevant.filter((run) => isSuccessfulRun(run.status));
  const failures = relevant.length - successes.length;
  const avg = (pick: (run: ModelRunSample) => number | null | undefined) => {
    const values = successes
      .map(pick)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    return values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : null;
  };
  const avgMs = avg((run) => run.durationMs);
  const avgTokens = avg((run) => run.tokens);
  return {
    successes: successes.length,
    failures,
    avgDurationSec: avgMs != null ? Math.round(avgMs / 100) / 10 : null,
    avgTokens: avgTokens != null ? Math.round(avgTokens) : null,
    model: wanted ?? "",
  };
}

/**
 * ST-96.2: локальная модель с реально успешными прогонами — кандидат для
 * тривиальной проверки. Кандидат с преобладанием провалов не рекомендуется.
 */
function provenLocalModel(
  history: readonly ModelRunSample[] | null | undefined,
): NonNullable<ModelRecommendation["evidence"]> | null {
  const models = new Set<string>();
  for (const run of history ?? []) {
    const name = typeof run.model === "string" ? run.model.trim() : "";
    const provider = name.split("/")[0]?.toLowerCase() ?? "";
    if (name && isLocalModelProvider(provider)) models.add(name);
  }
  const candidates = [...models]
    .map((model) => summarizeModelRuns(history ?? [], model))
    .filter(
      (item): item is NonNullable<ModelRecommendation["evidence"]> =>
        item != null && item.successes > 0 && item.failures <= item.successes,
    );
  candidates.sort((a, b) => b.successes - a.successes || a.failures - b.failures);
  return candidates[0] ?? null;
}

/**
 * ST-65.44 + ST-96.2: предупреждение о слабой локальной модели остаётся для
 * нетривиального русского структурированного вывода. Для тривиальной проверки
 * с успешными прогонами оно теперь подавляется: это ровно тот случай, когда
 * лёгкая модель справлялась, а тяжёлая зависала.
 */
export function weakLocalModelRussianWarning(
  model: string | null | undefined,
  prompt: string | null | undefined,
  context?: ModelChoiceContext | null,
): string | null {
  const name = typeof model === "string" ? model.trim() : "";
  if (!WEAK_LOCAL_MODEL_RE.test(name) || !isRussianStructuredPrompt(prompt)) return null;
  const shape = classifyTaskShape(prompt, context);
  if (shape.taskSize === "trivial" && shape.taskKind === "structured-check") return null;
  const taskEvidence = summarizeModelRuns(context?.taskHistory ?? [], name);
  if (taskEvidence && taskEvidence.successes > 0 && taskEvidence.failures <= taskEvidence.successes) {
    return null;
  }
  return (
    `ST-65.44: модель "${name}" слабая для русскоязычного структурированного вывода: ` +
    "живой зонд отвечал не на том языке и не в формате FINDING:. " +
    `Рекомендуем ${RUSSIAN_STRUCTURED_MODEL} (локальная, структурированный вывод на русском).`
  );
}

export function recommendModelForTask(
  prompt: string,
  currentModel?: string | null,
  context?: ModelChoiceContext | null,
): ModelRecommendation {
  const text = typeof prompt === "string" ? prompt : "";
  const shape = classifyTaskShape(prompt, context);
  const complex = COMPLEX_TASK_PATTERN.test(text) || text.length > 1200;
  const explicit = typeof currentModel === "string" && currentModel.trim().length > 0;
  const current = explicit ? currentModel.trim() : null;
  const taskHistory = context?.taskHistory ?? [];
  const russianStructured = isRussianStructuredPrompt(text);
  const trivialStructured = shape.taskSize === "trivial" && shape.taskKind === "structured-check";
  const shapeFields = { taskSize: shape.taskSize, taskKind: shape.taskKind };

  // B-2.2: явная модель пользователя не подменяется ни эвристикой, ни историей.
  // ST-96.2: для тривиальной структурированной проверки она НЕ повышается до
  // Qwen3-4B — именно это повышение приводило к PL-138/182 с и 0 токенов.
  if (explicit && current) {
    if (trivialStructured) {
      const evidence = summarizeModelRuns(taskHistory, current);
      const basis: ModelChoiceBasis = evidence && evidence.successes > 0 ? "task-history" : "explicit";
      return {
        ...shapeFields,
        tier: isZeroCostModel(current) ? "routine" : "complex",
        model: current,
        reason:
          `ST-96.2: тривиальная структурированная проверка (${text.length} симв.; ` +
          `${shape.taskKind}) — явная модель "${current}" сохраняется, ` +
          `${RUSSIAN_STRUCTURED_MODEL} не рекомендуется` +
          (basis === "task-history" ? `; по истории задачи: ${evidence?.successes} успешных прогонов.` : "."),
        currentModel: current,
        recommended: false,
        basis,
        ...(evidence ? { evidence } : {}),
      };
    }
    // ST-65.44: нетривиальный русский structured output — отдельный маршрут.
    if (russianStructured) {
      const keepExplicit = !WEAK_LOCAL_MODEL_RE.test(current);
      return {
        ...shapeFields,
        tier: "complex",
        model: keepExplicit ? current : RUSSIAN_STRUCTURED_MODEL,
        reason: keepExplicit
          ? `ST-65.44: явная модель "${current}" для русского структурированного вывода не подменяется.`
          : `ST-65.44: русскоязычный структурированный вывод (${STRUCTURED_OUTPUT_CONTRACT}) — ` +
            `${RUSSIAN_STRUCTURED_MODEL}, локальная модель (Q4_K_M) с лучшим следованием инструкциям.`,
        currentModel: current,
        recommended: false,
        basis: "explicit",
      };
    }
  }

  // ST-96.2: факт успешного прогона конкретной задачи важнее «сложности»
  // промпта. История с преобладанием провалов не используется.
  const successfulModel = taskHistory.find(
    (run) => isSuccessfulRun(run.status) && typeof run.model === "string" && run.model.trim().length > 0,
  );
  if (successfulModel && typeof successfulModel.model === "string") {
    const reuse = successfulModel.model.trim();
    const evidence = summarizeModelRuns(taskHistory, reuse);
    if (
      evidence &&
      evidence.successes > 0 &&
      evidence.failures <= evidence.successes &&
      !(trivialStructured && reuse === RUSSIAN_STRUCTURED_MODEL)
    ) {
      const stats = [
        evidence.avgDurationSec != null ? `среднее ${evidence.avgDurationSec} с` : null,
        evidence.avgTokens != null ? `${evidence.avgTokens} токенов` : null,
      ]
        .filter(Boolean)
        .join(", ");
      return {
        ...shapeFields,
        tier: isZeroCostModel(reuse) ? "routine" : "complex",
        model: reuse,
        reason:
          `ST-96.2: у задачи ${evidence.successes} успешных прогонов на "${reuse}"` +
          (stats ? ` (${stats})` : "") +
          " — используем проверенную модель, а не эвристику по ключевым словам.",
        currentModel: null,
        recommended: true,
        basis: "task-history",
        evidence,
      };
    }
  }

  // ST-96.2: тривиальная структурированная проверка никогда не уходит на
  // тяжёлую Q4_K_M. Сначала пробуем локальную модель с реальными успехами.
  if (trivialStructured) {
    const proven = provenLocalModel(context?.globalHistory);
    if (proven) {
      return {
        ...shapeFields,
        tier: "routine",
        model: proven.model,
        reason:
          `ST-96.2: тривиальная структурированная проверка (${text.length} симв.); ` +
          `в истории ${proven.successes} успешных прогонов на локальной модели "${proven.model}"` +
          ` (провалов ${proven.failures}) — рекомендуем её вместо ${RUSSIAN_STRUCTURED_MODEL}.`,
        currentModel: null,
        recommended: true,
        basis: "model-history",
        evidence: proven,
      };
    }
    return {
      ...shapeFields,
      tier: "routine",
      model: ROUTINE_MODEL,
      reason:
        `ST-96.2: тривиальная структурированная проверка (${text.length} симв., ` +
        `${shape.taskKind}) — ${RUSSIAN_STRUCTURED_MODEL} не рекомендуется: ` +
        "на простых промптах она зависала, пока лёгкая модель проходила content gate. " +
        `Рекомендуем free-модель ${ROUTINE_MODEL} или явно задать проверенную локальную модель.`,
      currentModel: null,
      recommended: true,
      basis: "task-shape",
    };
  }

  if (russianStructured) {
    return {
      ...shapeFields,
      tier: "complex",
      model: RUSSIAN_STRUCTURED_MODEL,
      reason:
        `ST-65.44: русскоязычный нетривиальный структурированный вывод (${STRUCTURED_OUTPUT_CONTRACT}) — ` +
        `${RUSSIAN_STRUCTURED_MODEL}, локальная модель (Q4_K_M) с лучшим следованием инструкциям.`,
      currentModel: null,
      recommended: true,
      basis: "prompt-heuristic",
    };
  }

  const model = complex ? COMPLEX_MODEL : ROUTINE_MODEL;
  const price = catalogPricePerMillion(model);

  // ST-65.6: PL-148 уже показывает 0 USD для локальной/free-модели. Если цена
  // «сложной» модели неизвестна, совет «переходи на платную, цена неизвестна»
  // противоречит этому нулю и не является обоснованием. Оставляем бесплатную
  // модель и честно говорим, что платный апгрейд без цены не рекомендуется.
  if (complex && current && isZeroCostModel(current) && price === null) {
    const phrase = zeroCostPhrase(current) ?? "модель без счёта (0 USD)";
    return {
      ...shapeFields,
      tier: "complex",
      model: current,
      reason:
        `ST-65.6: текущая модель "${current}" — ${phrase}; ` +
        `цена ${COMPLEX_MODEL} неизвестна, поэтому платный апгрейд не рекомендуется. ` +
        "Если нужно качество, задайте модель явно.",
      currentModel: current,
      recommended: false,
      basis: "prompt-heuristic",
    };
  }

  const priceText = price === null ? "цена неизвестна" : `${price} USD/1M`;
  return {
    ...shapeFields,
    tier: complex ? "complex" : "routine",
    model,
    reason: complex
      ? `Сложная задача (ключевые слова или длинный промпт): ${model}, ${priceText}.`
      : `Рутинная задача: free-модель ${model}, ${priceText}.`,
    currentModel: null,
    recommended: true,
    basis: "prompt-heuristic",
  };
}

/**
 * ST-53.5: та же рекомендация, но с проверкой по реально доступным моделям —
 * используется в отчёте dry_run. Статический каталог заменяется запасной
 * моделью из `opencode models`; пустой список — fail-open (старое поведение).
 */
export function recommendModelForTaskWithAvailability(
  prompt: string,
  currentModel?: string | null,
  availableModels?: readonly string[],
  context?: ModelChoiceContext | null,
): ModelRecommendation {
  const advice = recommendModelForTask(prompt, currentModel, context);
  if (!advice.recommended || !availableModels || availableModels.length === 0) {
    return advice;
  }
  const issue = modelAvailabilityIssue(advice.model, availableModels);
  if (!issue) return advice;
  if (issue.fallbackModel) {
    return {
      ...advice,
      model: issue.fallbackModel,
      reason:
        `${advice.reason} ST-53.5: «${advice.model}» не установлена в этой сессии; ` +
        `доступна запасная «${issue.fallbackModel}».`,
    };
  }
  return {
    ...advice,
    recommended: false,
    reason: `${advice.reason} ST-53.5: «${advice.model}» не установлена в этой сессии, ` + "запасных моделей нет.",
  };
}

/**
 * ST-65.40: живой зонд ST-51 показал, что малая локальная модель
 * (`ollama/qwen3-light:latest`) может проигнорировать инструкции и вернуть
 * посторонний текст, а content gate даст `partial`. Предупреждаем до запуска,
 * пока пользователь ещё может сменить модель или добавить структурированный вывод.
 */
export function weakLocalModelAnswerWarning(
  model: string | null | undefined,
  answerExpect: string[] | undefined,
): string | null {
  const expected = (answerExpect ?? []).filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0,
  ).length;
  if (expected === 0) return null;
  const provider = (model ?? "").split("/")[0]?.trim().toLowerCase() ?? "";
  if (!provider || !isLocalModelProvider(provider)) return null;
  return (
    `ST-65.40: модель "${model}" локальная, а answerExpect содержит ${expected} ` +
    "строк(и): малая локальная модель может проигнорировать инструкции, и content gate " +
    `даст partial. Используйте структурированный вывод (${STRUCTURED_OUTPUT_CONTRACT}) или модель сильнее.`
  );
}

/**
 * ST-65.41: живой зонд с `ollama/qwen3-light:latest` вернул мета-ответ
 * «I'm ready to help…», но без qualityGate/answerExpect запуск был записан
 * как `success` — даже детектор пустых ответов в PS-обёртке не поможет,
 * если пользователь не знает, что гейт обязателен. Предупреждаем в dry_run.
 */
export function weakLocalModelMissingGateWarning(
  model: string | null | undefined,
  answerExpect: string[] | undefined,
  qualityGate: string | null | undefined,
): string | null {
  const expected = (answerExpect ?? []).filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0,
  ).length;
  if (expected > 0 || (typeof qualityGate === "string" && qualityGate.trim().length > 0)) return null;
  const provider = (model ?? "").split("/")[0]?.trim().toLowerCase() ?? "";
  if (!provider || !isLocalModelProvider(provider)) return null;
  return (
    `ST-65.41: модель "${model}" локальная, но у задачи нет answerExpect и qualityGate — ` +
    "пустой или мета-ответ (`I'm ready to help…`) будет записан как success. " +
    "Добавьте answerExpect с " +
    STRUCTURED_OUTPUT_CONTRACT +
    " или content gate, либо используйте модель сильнее. " +
    `ST-114.1/ST-116.2: ${delegationReportHint()}`
  );
}

/**
 * B-2: применяет рекомендацию модели на write-пути (`schedule_task`/`update_task`).
 *
 * Чистая функция: ничего не сохраняет и не меняет definition задачи.
 * Инвариант B-2.2 — явно заданная модель возвращается как есть: ни автоселект,
 * ни предупреждение не могут её подменить. Без явной модели и без флага
 * возвращается только предупреждение (решение остаётся за пользователем);
 * автоселект включается исключительно явным `autoSelectModel: true`.
 */
export interface AppliedModelRecommendation {
  /** Модель, которую реально использует задача (null — оставить настройку по умолчанию). */
  model: string | null;
  /** true — модель выбрана эвристикой по флагу autoSelectModel. */
  autoSelected: boolean;
  /** Текст предупреждения для результата инструмента (null — предупреждения нет). */
  warning: string | null;
}

export function applyModelRecommendation(
  prompt: string,
  explicitModel?: string | null,
  autoSelectModel = false,
  availableModels?: readonly string[],
  context?: ModelChoiceContext | null,
): AppliedModelRecommendation {
  const explicit = typeof explicitModel === "string" && explicitModel.trim().length > 0;
  if (explicit) {
    return { model: explicitModel.trim(), autoSelected: false, warning: null };
  }
  const advice = recommendModelForTask(prompt, null, context);

  // ST-53.5: каталог автоподбора статический. Если список доступных моделей
  // известен (`opencode models` / OPENCODE_SCHEDULER_AVAILABLE_MODELS), сверяем
  // кандидата с ним и берём реально доступную запасную модель. Пустой список
  // — fail-open: поведение предыдущих версий сохраняется.
  const issue =
    availableModels && availableModels.length > 0 ? modelAvailabilityIssue(advice.model, availableModels) : null;
  let model = advice.model;
  let note = "";
  if (issue?.fallbackModel) {
    note =
      ` ST-53.5: рекомендуемая модель «${advice.model}» не установлена в этой сессии; ` +
      `доступна запасная «${issue.fallbackModel}».`;
    model = issue.fallbackModel;
  } else if (issue) {
    note =
      ` ST-53.5: рекомендуемая модель «${advice.model}» не установлена в этой сессии, ` +
      "запасных моделей нет — задайте model явно.";
    model = "";
  }

  if (autoSelectModel !== true) {
    const recommendation = model ? `Рекомендация: ${model} (${advice.tier}; ${advice.reason}${note})` : note.trim();
    return {
      model: null,
      autoSelected: false,
      warning:
        `B-2.1: модель явно не задана. ${recommendation}. ` +
        "Задайте model явно или добавьте autoSelectModel: true для автоподбора.",
    };
  }
  if (!model) {
    return {
      model: null,
      autoSelected: false,
      warning: `B-2.1: ${note.trim()} Автоподбор недоступен.`,
    };
  }
  return { model, autoSelected: true, warning: null };
}

/**
 * T-7.1: preflight-риски пропусков до реального запуска.
 *
 * Параллельные запуски в одном чек-ауте упираются в PL-106 guard:
 * второй неизолированный запуск получает lock-skip. dry-run видит все
 * определения заранее и предупреждает о всех парах с общим cwd.
 */
export function preflightSkipRiskWarnings(defs: readonly TaskDefinition[]): string[] {
  const groups = new Map<string, { names: string[]; schedules: Set<string>; worktrees: number }>();
  for (const def of defs) {
    if (!def || def.worktree === true || (def as { disabled?: boolean }).disabled === true) continue;
    const cwd = String(def.workingDirectory || def.workdir || "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
    if (!cwd) continue; // cwd по умолчанию уже предупреждается отдельно.
    const key = `${def.workspaceId ?? ""}|${cwd}`;
    const group = groups.get(key) ?? { names: [], schedules: new Set<string>(), worktrees: 0 };
    group.names.push(def.name);
    if (def.schedule) group.schedules.add(def.schedule.trim());
    groups.set(key, group);
  }
  const warnings: string[] = [];
  for (const group of groups.values()) {
    if (group.names.length < 2) continue;
    const shared = group.schedules.size > 0 && group.schedules.size < group.names.length;
    warnings.push(
      `T-7.1: ${group.names.length} задач используют один checkout без worktree ` +
        `(${group.names.join(", ")})${shared ? `, в том числе совпадает расписание (${[...group.schedules].join("; ")})` : ""}. ` +
        "При maxConcurrent=1 второй запуск будет пропущен guard-ом PL-106. " +
        "Разнесите расписание, включите worktree или повысьте лимит параллелизма.",
    );
  }
  return warnings;
}

/**
 * PL-64: кириллица и CJK в одном промпте — типичный артефакт машинного
 * перевода/копипасты («报告和 run статус» в ARCH-6). Проверяем именно
 * СМЕШИВАНИЕ: чисто китайские, японские, корейские и чисто русские промпты
 * остаются допустимыми локалями и предупреждения не дают.
 */
const CYRILLIC_SCRIPT_RE = /\p{Script=Cyrillic}/u;
const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u;

/** PL-64: возвращает текст предупреждения или null, если скрипты не смешаны. */
export function mixedScriptPromptWarning(prompt: string): string | null {
  if (typeof prompt !== "string" || !CYRILLIC_SCRIPT_RE.test(prompt) || !CJK_SCRIPT_RE.test(prompt)) {
    return null;
  }
  return (
    "PL-64: промпт содержит смешанные скрипты — CJK (иероглифы/кана/хангыль) и кириллицу в одном тексте. " +
    "Это обычно машинный перевод или копипаста; проверьте язык промпта до запуска. " +
    "Чисто китайские, японские, корейские и чисто русские промпты не затрагиваются."
  );
}

/**
 * PL-65: полный набор сюит, которые обязаны присутствовать в `qualityGate`
 * задачи, если она затрагивает модуль. ARCH-7 менял `src/core/execution.ts`,
 * но в гейте не было `test-mission-run.mjs` — регрессия ARCH-7.2 прошла
 * незамеченной. Ключ — путь модуля в SCOPE, значение — все затронутые сюиты.
 */
export const MODULE_REQUIRED_TEST_SUITES: Readonly<Record<string, readonly string[]>> = {
  "src/core/execution.ts": ["test-mission-run.mjs", "test-execution-pipeline.mjs", "test-execution-hardening.mjs"],
};

/** PL-65: пути исходных модулей в SCOPE задачи (промпт/afterScript). */
const SCOPE_MODULE_RE = /\bsrc\/[\w./-]+\.ts\b/g;

/**
 * PL-65: извлекает уникальные пути модулей из `src/` с расширением `.ts`.
 * Fail-open: нет текста — пустой список.
 */
export function scopeModulesFromText(text: string | null | undefined): string[] {
  if (typeof text !== "string" || !text) return [];
  const found = new Set<string>();
  for (const match of text.matchAll(SCOPE_MODULE_RE)) found.add(match[0]);
  return [...found].sort();
}

/**
 * PL-65: синонимы сюиты в гейте — имя файла и npm-скрипт
 * (`test-mission-run.mjs` → `test:mission-run`), чтобы покрытие принимало
 * обе формы записи.
 */
function suiteAliases(suite: string): string[] {
  const alias = suite.replace(/^test-/, "test:").replace(/\.mjs$/, "");
  return [suite.toLowerCase(), alias.toLowerCase()];
}

/**
 * PL-65: возвращает предупреждение, если `qualityGate` задачи не содержит
 * полного набора сюит для изменённого модуля. Сравнение регистронезависимое,
 * поддерживаются `node <suite>.mjs` и `npm run test:<name>`.
 * Fail-open: модуль не известен реестру или SCOPE пуст — тишина.
 */
export function qualityGateCoverageWarning(
  qualityGate: string | null | undefined,
  changedModules: readonly string[],
): string | null {
  if (!changedModules || changedModules.length === 0) return null;
  const gate = typeof qualityGate === "string" ? qualityGate.toLowerCase() : "";
  const missing: string[] = [];
  for (const modulePath of changedModules) {
    const required = MODULE_REQUIRED_TEST_SUITES[modulePath];
    if (!required) continue;
    const absent = required.filter((suite) => !suiteAliases(suite).some((alias) => gate.includes(alias)));
    if (absent.length > 0) missing.push(`«${modulePath}»: ${absent.join(", ")}`);
  }
  if (missing.length === 0) return null;
  return (
    "PL-65: qualityGate не покрывает полный набор сюит, затронутых изменёнными модулями — " +
    `${missing.join("; ")}. ` +
    "Добавьте недостающие сюиты в qualityGate (например, `node test-mission-run.mjs` или " +
    "`npm run test:mission-run`), иначе регрессия в них пройдёт незамеченной, как ARCH-7.2."
  );
}

/**
 * PL-66: линтер-проверки, обязательные в `qualityGate` задачи, меняющей
 * TypeScript-исходники. ARCH-задачи гейтили только сборку/тесты, поэтому
 * error `@typescript-eslint/array-type` доходил до GitHub Actions (run #312).
 */
export const REQUIRED_LINT_CHECKS: readonly string[] = ["npm run lint", "npm run lint:baseline"];

// PL-66: `npm run lint` ищется отдельно от `lint:baseline`, чтобы последний
// сам по себе не засчитывался как обычный lint (отрицательный lookahead на
// `:`/`-`). Регистр и пробелы между токенами не важны.
const PLAIN_LINT_RE = /\bnpm\s+run\s+lint(?![\w:-])/i;
const LINT_BASELINE_RE = /\bnpm\s+run\s+lint:baseline(?![\w:-])/i;
// ST-114.5: `lint:strict` = eslint --max-warnings=0 + prettier --check, то есть
// строго сильнее обычного `lint`; одного его достаточно для PL-66.
const LINT_STRICT_RE = /\bnpm\s+run\s+lint:strict(?![\w:-])/i;

/**
 * PL-66 / ST-114.5: возвращает предупреждение, если `qualityGate` не содержит
 * обязательные линтер-проверки. `npm run lint:strict` принимается как
 * самодостаточная замена обоих чеков (strict строже обычного lint).
 * Fail-open: SCOPE без `.ts`-модулей — тишина (линтер нужен именно при правке
 * исходников, как в ARCH-3).
 */
export function qualityGateLintWarning(
  qualityGate: string | null | undefined,
  changedModules: readonly string[],
): string | null {
  if (!changedModules || changedModules.length === 0) return null;
  const gate = typeof qualityGate === "string" ? qualityGate : "";
  // ST-114.5: строгий линт покрывает и обычный lint, и baseline-проверку.
  if (LINT_STRICT_RE.test(gate)) return null;
  const missing = REQUIRED_LINT_CHECKS.filter((check) =>
    check === "npm run lint" ? !PLAIN_LINT_RE.test(gate) : !LINT_BASELINE_RE.test(gate),
  );
  if (missing.length === 0) return null;
  return (
    "PL-66: qualityGate не содержит обязательную линтер-проверку — " +
    `${missing.join(", ")}. ` +
    "Добавьте `npm run lint && npm run lint:baseline` (или `npm run lint:strict` вместо обоих) " +
    "в qualityGate (и в подсказки dry_run), " +
    "иначе ESLint-error дойдёт до GitHub Actions, как @typescript-eslint/array-type в run #312."
  );
}

/**
 * ST-128.3: на Windows `beforeScript`/`afterScript` материализуются как `.cmd`
 * и исполняются cmd.exe, поэтому PowerShell-синтаксис (`$var`, `Get-*`,
 * `Write-Host`, `if (...) { }`) в них не работает. Чистая функция: проверяем
 * только синтаксис, ничего не исполняем.
 */
const POWERSHELL_SCRIPT_RE =
  /\$[A-Za-z_]\w*\b|\b(?:Write-Host|Write-Output|Write-Error|Write-Warning|Get-[\w-]+|Set-[\w-]+|New-[\w-]+|Test-[\w-]+|Select-[\w-]+|Where-[\w-]+|ForEach-Object|ConvertTo-Json|ConvertFrom-Json|Invoke-[\w-]+|Start-Process)\b|\bif\s*\([^)]*\)\s*\{|\bforeach\s*\([^)]*\)/i;

export function windowsScriptSyntaxHint(
  beforeScript: string | null | undefined,
  afterScript: string | null | undefined,
): string | null {
  const scripts = [beforeScript, afterScript].filter(
    (script): script is string => typeof script === "string" && script.trim().length > 0,
  );
  if (!scripts.some((script) => POWERSHELL_SCRIPT_RE.test(script))) return null;
  return (
    "ST-128.3: beforeScript/afterScript на Windows материализуются как .cmd и исполняются cmd.exe — " +
    "PowerShell-синтаксис ($var, Get-…, Write-Host, `if (...) { }`) в них не работает. " +
    'Используйте cmd-синтаксис или явно `powershell -NoProfile -Command "..."` ' +
    "(для .ps1 — `powershell -NoProfile -File script.ps1`)."
  );
}

/**
 * PL-117: гейт, вызывающий `test-docs.mjs`, проверяет документы — значит SCOPE
 * задачи обязан включать все проверяемые им файлы. PL-117: батч гонял
 * `test-docs.mjs` без `ROADMAP.md`/`test-docs.mjs` в SCOPE и упал из-за дублей
 * ID, заведённых удалённым коммитом; агент не видел ни файлов, ни причины.
 * Поддерживаются обе формы записи: `node test-docs.mjs` и `npm run test:docs`.
 */
const TEST_DOCS_GATE_RE = /test-docs\.mjs|test:docs/i;

/** PL-117: файлы, проверяемые `test-docs.mjs`, которые обязаны быть в SCOPE. */
const DOCS_SCOPE_FILES = ["ROADMAP.md", "CHANGELOG.md"] as const;

/** ST-104.1: состояние связи qualityGate ↔ SCOPE для результата запуска/истории. */
export interface QualityGateScopeStatus {
  /** Гейт действительно проверяет документы, которые задача обязана видеть. */
  applicable: boolean;
  /** Файлы, которые требует гейт. */
  required: string[];
  /** Файлы, уже упомянутые в промпте/SCOPE. */
  present: string[];
  /** Файлы, которых в SCOPE не хватает. */
  missing: string[];
}

/**
 * PL-122: манифест `-Files` из afterScript — это список файлов, которые задача
 * действительно коммитит. Возвращает true, только если среди них есть
 * `ROADMAP.md`/`CHANGELOG.md`; пустой список (нет `-Files`) означает, что
 * документация не меняется (read-only зонд гейта `test-docs.mjs`).
 */
function afterScriptWritesDocs(afterScript: string): boolean {
  const allowPaths = gateAllowPathsFromAfterScript(afterScript)
    .split("|")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return allowPaths.some((item) =>
    DOCS_SCOPE_FILES.some((file) => {
      const name = file.toLowerCase();
      return item === name || item.endsWith("/" + name);
    }),
  );
}

/**
 * ST-104.1: гейт проверяет документы только когда afterScript отсутствует
 * (старые фикстуры) или его манифест `-Files` реально пишет ROADMAP/CHANGELOG.
 * Read-only зонд `test-docs.mjs` не обязан держать документы в SCOPE (PL-122).
 */
function docsScopeApplies(qualityGate: string | null | undefined, afterScript?: string | null): boolean {
  if (!TEST_DOCS_GATE_RE.test(qualityGate ?? "")) return false;
  const hasAfterScript = typeof afterScript === "string" && afterScript.trim().length > 0;
  return !hasAfterScript || afterScriptWritesDocs(afterScript ?? "");
}

/**
 * ST-104.1: известные цели qualityGate — файлы, которые гейт проверяет и
 * которые обязаны быть в SCOPE. Сейчас это только `test-docs.mjs`.
 * Чистая функция: без ФС, БД и часов.
 */
export function qualityGateScopeTargets(qualityGate: string | null | undefined, afterScript?: string | null): string[] {
  return docsScopeApplies(qualityGate, afterScript) ? [...DOCS_SCOPE_FILES] : [];
}

/**
 * ST-104.1: связь qualityGate ↔ SCOPE. `present` считается только по путям
 * первой строки `SCOPE:` (тот же парсер, что у preflight), а не по всему
 * промпту: упоминание `ROADMAP.md` в Goal не делает его частью SCOPE.
 * Fail-open: гейт без известных целей неприменим.
 */
export function qualityGateScopeStatus(
  prompt: string | null | undefined,
  qualityGate: string | null | undefined,
  afterScript?: string | null,
  options?: { readOnly?: boolean },
): QualityGateScopeStatus {
  const required = qualityGateScopeTargets(qualityGate, afterScript);
  // ST-115.1: read-only задаче документы в SCOPE не нужны. Возвращаем
  // неприменимый статус, чтобы schedule_task/run_task_now/история не
  // показывали missing для несуществующего требования.
  if (required.length === 0 || options?.readOnly === true) {
    return { applicable: false, required: [], present: [], missing: [] };
  }
  const scopePaths = extractScopePaths(typeof prompt === "string" ? prompt : "").map((item) =>
    item.toLowerCase().replace(/\\/g, "/"),
  );
  const present = required.filter((file) => {
    const name = file.toLowerCase();
    return scopePaths.some((item) => item === name || item.endsWith("/" + name));
  });
  const missing = required.filter((file) => !present.includes(file));
  return { applicable: true, required, present, missing };
}

/**
 * ST-104.1: автоматически добавляет известные цели qualityGate в первый
 * SCOPE-промпта. Вставка идёт сразу после `SCOPE:` — `extractScopePaths`
 * читает только ведущие path-подобные токены первой SCOPE-строки, поэтому
 * дописывание в конец строки после прозы не сработало бы. Read-only задачи
 * не расширяются: им документы не нужны (ST-115.1/PL-122).
 */
export function expandScopeWithGateTargets(
  prompt: string | null | undefined,
  qualityGate: string | null | undefined,
  afterScript?: string | null,
  options?: { readOnly?: boolean },
): { prompt: string; status: QualityGateScopeStatus; expanded: string[] } {
  const source = typeof prompt === "string" ? prompt : "";
  const status = qualityGateScopeStatus(source, qualityGate, afterScript, options);
  if (status.missing.length === 0 || options?.readOnly === true) {
    return { prompt: source, status, expanded: [] };
  }
  const insert = status.missing.join(", ");
  const scopeLine = /(^|\r?\n)([^\r\n]*\bSCOPE\s*:\s*)([^\r\n]*)/i;
  if (scopeLine.test(source)) {
    return {
      prompt: source.replace(scopeLine, (_match, lead: string, prefix: string, rest: string) => {
        const body = String(rest ?? "").trim();
        return `${lead}${prefix}${insert}${body ? `, ${body}` : ""}`;
      }),
      status,
      expanded: status.missing,
    };
  }
  const line = `SCOPE: ${insert}`;
  return {
    prompt: source.trim().length > 0 ? `${line}\n${source}` : line,
    status,
    expanded: status.missing,
  };
}

/**
 * PL-117: чистая функция — возвращает уникальные ID подзадач ROADMAP (строки
 * `- [ ] <ID>`), встречающиеся более одного раза. Порядок — по первому появлению
 * дубля, без ФС/БД/часов. Fail-open: пустой или невалидный текст — пустой список.
 */
export function roadmapDuplicateIds(text: string | null | undefined): string[] {
  if (typeof text !== "string" || !text) return [];
  const ids = [...text.matchAll(/^- \[ \] ([A-Z]+-\d+(?:\.\d+)?)/gm)].map((m) => m[1]);
  return [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
}

/**
 * PL-117: возвращает предупреждение, если `qualityGate` вызывает `test-docs.mjs`,
 * а SCOPE не содержит `ROADMAP.md`/`CHANGELOG.md`; дополнительно сообщает о
 * дублях ID в переданном тексте ROADMAP (если он доступен). PL-122: предупреждение
 * о SCOPE выдаётся, только если afterScript отсутствует (старые фикстуры) либо его
 * манифест `-Files` реально пишет эти файлы; read-only зондам с afterScript без
 * docs эти файлы в SCOPE не нужны. ST-115.1: для read-only задач (`isReadOnlyTaskDefinition`)
 * требование docs в SCOPE снимается полностью — у `schedule_task` нет отдельного поля
 * SCOPE, это лишь строка в промпте, и гейт не проверяет документы, которые агент
 * не меняет. Дубли ID сообщаются независимо от afterScript и read-only.
 * Fail-open: гейт без `test-docs.mjs` — тишина; само предупреждение не делает
 * симуляцию провальной.
 */
export function qualityGateDocsScopeWarning(
  qualityGate: string | null | undefined,
  scopeText: string | null | undefined,
  roadmapText?: string | null,
  afterScript?: string | null,
  options?: { readOnly?: boolean },
): string | null {
  if (!TEST_DOCS_GATE_RE.test(qualityGate ?? "")) return null;
  const duplicates = roadmapDuplicateIds(roadmapText);
  const missing = qualityGateScopeStatus(scopeText, qualityGate, afterScript, options).missing;
  if (missing.length === 0 && duplicates.length === 0) return null;

  const parts: string[] = [];
  if (missing.length > 0) {
    parts.push(
      `в SCOPE промпта не перечислены ${missing.join(", ")} — укажите проверяемые файлы ` +
        "в строке SCOPE промпта или в afterScript (отдельного поля SCOPE у schedule_task нет), " +
        "иначе гейт упадёт на чужих правках, которые агент не видел",
    );
  }
  if (duplicates.length > 0) {
    parts.push(
      `в ROADMAP.md найдены дубли ID: ${duplicates.join(", ")} — ` + "уберите дубли до запуска дочернего агента",
    );
  }
  return "PL-117: qualityGate вызывает test-docs.mjs, но " + `${parts.join("; ")}.`;
}

/** Опасные паттерны, о которых обязательно предупреждаем (ключи каталога). */
const DANGEROUS_PATTERNS: { test: RegExp; messageKey: string }[] = [
  { test: /rm\s+-rf\s+\/(?:\s|$)/, messageKey: "dryRun.danger.rmRoot" },
  { test: /git\s+push\s+.*--force(?:\s|$)/, messageKey: "dryRun.danger.forcePush" },
];

/**
 * PL-2.2: команды самопроверки, которые агент не выполнит без инструмента
 * shell. Если они есть в промпте, а shell запрещён, агент получает tool.blocked
 * и рапортует об «успешной проверке», ничего не проверив.
 *
 * PL-55: ищем именно повелительные команды и явные команды (в backticks,
 * отдельной строкой, после приглашения). Простое упоминание «тестов/results»
 * в описании — например, «результаты тестов GitHub Actions» — предупреждением
 * не считается. Кириллические паттерны используют Unicode-lookahead вместо \b:
 * в JS \b построен на ASCII-\w и с кириллицей не работает.
 */
const SELF_CHECK_PATTERNS: readonly RegExp[] = [
  // Повелительные команды: «run npm test», «run pytest», «run node check.js».
  /\brun\s+(?:npm\s+(?:test|run\s+[\w-]*test[\w-]*)|pytest|go\s+test|dotnet\s+test)\b/i,
  /\brun\s+node(?:\.exe)?\s+\S/i,
  // «выполни [команду] npm test», «запусти pytest», «прогони dotnet test».
  /(?:выполни|запусти|прогони)\s+(?:команду\s+)?npm\s+(?:test|run\s+[\w-]*test[\w-]*)\b/iu,
  /(?:выполни|запусти|прогони)\s+(?:команду\s+)?(?:pytest|go\s+test|dotnet\s+test)\b/iu,
  // «запусти тесты», «проверь себя».
  /запусти\s+(?:тесты|тест|проверки|проверку)(?![\p{L}\p{N}])/iu,
  /проверь\s+себя(?![\p{L}\p{N}])/iu,
  // Явная команда в backticks: `npm test`, `pytest`.
  /`\s*(?:npm\s+(?:test|run\s+[\w-]*test[\w-]*)|pytest|go\s+test|dotnet\s+test)\s*`/i,
  // Явная команда отдельной строкой или после приглашения: $ npm test, > pytest.
  /(?:^|[\r\n]|\$\s*|>\s*)\s*(?:npm\s+(?:test|run\s+[\w-]*test[\w-]*)|pytest|go\s+test|dotnet\s+test)\b/im,
];

// ST-65.42: инструменты, меняющие код/файлы. Их отсутствие (в allowedTools)
// или явный запрет (в deniedTools) означает read-only задачу: линтер в
// qualityGate ей не нужен, PL-66 для неё — ложное предупреждение.
const WRITE_TOOL_RE = /^(?:write|edit|patch|apply_patch|multiedit|notebookedit|bash|shell)$/i;

/**
 * ST-65.42: задача read-only, если политика инструментов явно исключает
 * запись. Fail-open: политики нет — гейт проверяем как раньше (PL-66 остаётся
 * обязательным для задач, меняющих .ts-модули).
 */
export function isReadOnlyToolPolicy(
  allowedTools: string[] | null | undefined,
  deniedTools: string[] | null | undefined,
): boolean {
  const isWriteTool = (tool: string): boolean => WRITE_TOOL_RE.test(tool.trim());
  const allowed = Array.isArray(allowedTools) ? allowedTools : [];
  const denied = Array.isArray(deniedTools) ? deniedTools : [];
  if (allowed.length > 0) return !allowed.some(isWriteTool);
  if (denied.length > 0) {
    return ["write", "edit", "patch", "bash", "shell"].every((tool) =>
      denied.some((deniedTool) => isWriteTool(deniedTool) && deniedTool.trim().toLowerCase() === tool),
    );
  }
  return false;
}

export function isReadOnlyTaskDefinition(def: TaskDefinition): boolean {
  return isReadOnlyToolPolicy(def.allowedTools, def.deniedTools);
}

/** PL-2.2: эффективный запрет shell с учётом legacy-режима и политик. */
function shellIsForbidden(def: TaskDefinition): boolean {
  if (def.legacyShell === true) return false;
  const isShell = (tool: string): boolean => /^(?:shell|bash)$/i.test(tool.trim());
  const allowed = Array.isArray(def.allowedTools) ? def.allowedTools : [];
  const denied = Array.isArray(def.deniedTools) ? def.deniedTools : [];
  if (allowed.length > 0) return !allowed.some(isShell);
  if (denied.length > 0) return denied.some(isShell);
  // Политика hybrid по умолчанию запрещает shell (см. SKILL.md §4).
  return true;
}

/**
 * PL-5.1: цепочка и DAG могут указывать на один и тот же переход. Тогда при
 * завершении шага он будет запущен дважды: как chainTarget и как зависимый.
 * Возвращаем имя конфликтующей задачи или null. Fail-open: нет данных — тишина.
 */
function findChainDagOverlap(def: TaskDefinition, allDefs: TaskDefinition[]): string | null {
  const next = (def.nextTaskOnSuccess ?? "").trim();
  if (!next) return null;
  const nextLower = next.toLowerCase();

  // Случай 1: преемник прямо перечислен в dependsOn текущей задачи.
  if ((def.dependsOn ?? []).some((dep) => (dep ?? "").trim().toLowerCase() === nextLower)) {
    return next;
  }

  // Случай 2 (типичная линейная цепочка): преемник сам зависит от текущей.
  const nextDef = allDefs.find((d) => d.name.toLowerCase() === nextLower);
  if (nextDef && (nextDef.dependsOn ?? []).some((dep) => (dep ?? "").trim().toLowerCase() === def.name.toLowerCase())) {
    return next;
  }
  return null;
}

/**
 * ST-128.7: dry_run должен честно предсказывать PL-126, если у задачи включён
 * worktree, а workingDirectory не является git-чекаутом. В живых зондах
 * не-git %TEMP% получал skipped только после реального запуска.
 */
export async function worktreeFeasibilityWarning(def: TaskDefinition, cwd: string): Promise<string | null> {
  if (def.worktree !== true || !cwd) return null;
  try {
    const answer = (
      await execFileText("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"], { timeout: 3000 })
    ).trim();
    if (answer === "true") return null;
  } catch {
    // Не git, недоступный git или таймаут — worktree создать не удастся.
  }
  return (
    `PL-126: workingDirectory "${cwd}" не является git worktree — запуск с worktree:true будет пропущен. ` +
    "Укажите git-чекаут или явно передайте worktree:false."
  );
}

/**
 * PL-8.1: рабочая директория могла уйти вперёд с момента постановки задачи —
 * Quality Gate тогда проверяет уже другой код (расхождение счётчиков и т.п.).
 * Сравниваем время HEAD-коммита с createdAt задачи. Fail-open: нет git, нет
 * даты или команда недоступна — предупреждения нет.
 */
export async function workingDirectoryDriftWarning(def: TaskDefinition, cwd: string): Promise<string | null> {
  if (!def.createdAt || !cwd) return null;
  const created = new Date(def.createdAt).getTime();
  if (!Number.isFinite(created)) return null;
  try {
    // ST-85.1: раньше здесь был execFileSync — он блокировал event loop сервера.
    const headIso = (await execFileText("git", ["log", "-1", "--format=%cI"], { cwd, timeout: 5000 })).trim();
    const headTime = new Date(headIso).getTime();
    if (!Number.isFinite(headTime) || headTime <= created) return null;
    return (
      `PL-8.1: рабочая директория ушла вперёд с момента постановки задачи (${def.createdAt}); ` +
      `HEAD датирован ${headIso}. Quality Gate может упасть на чужих правках. ` +
      "Зафиксируйте commit, на котором гейт считается валидным (например, проверьте HEAD внутри qualityGate), " +
      "или используйте изолированный worktree."
    );
  } catch {
    return null;
  }
}

/**
 * Свойства для описания триггера задачи в dry-run (Спринт 27).
 */
interface DescribeTriggerOptions {
  /** Задание задачи (может содержать новые поля Спринта 27). */
  def: TaskDefinition;
  /** Эффективная рабочая директория задачи. */
  cwd: string;
  /** Вычисляемый тип триггера для поля `trigger`. */
  triggerType: string;
  /** Куда накапливать предупреждения (префикс [task] добавится в цикле). */
  warnings: string[];
}

/**
 * Описывает триггер задачи: что запускает задачу, не будет ли запуск
 * пропущен из-за окна/дней недели, и (для git) состояние репозитория.
 * Не имеет побочных эффектов (для git используется persist: false).
 */
async function describeTrigger(opts: DescribeTriggerOptions): Promise<DryRunTriggerDetails> {
  const { def, cwd, triggerType, warnings } = opts;
  const policy: "skip" | "postpone" | "run" = def.windowPolicy ?? "postpone";

  const base: DryRunTriggerDetails = {
    type: triggerType as DryRunTriggerDetails["type"],
    explanation: "",
  };

  const hasWindow = Boolean((def.notBefore ?? "").trim() || (def.notAfter ?? "").trim());
  const hasDays = Array.isArray(def.activeDays) && def.activeDays.length > 0;

  switch (triggerType) {
    case "git": {
      try {
        const result = await checkGitTrigger(
          {
            name: def.name,
            cwd,
            branch: def.gitBranch ?? undefined,
            paths: def.gitPaths ?? undefined,
            ignore: def.gitIgnore ?? undefined,
          },
          { persist: false },
        );
        base.git = {
          branch: result.branch ?? null,
          head: result.head ?? null,
          lastCommit: result.from ?? null,
          changedFiles: result.files,
          matched: result.matched,
        };
        base.explanation = result.message;

        if (result.status === "no-repo") {
          warnings.push(t("dryRun.git.notRepo"));
        } else if (result.status === "branch-mismatch") {
          warnings.push(t("dryRun.git.branchMismatch", { branch: def.gitBranch ?? "" }));
        }
      } catch (err: unknown) {
        base.explanation = t("dryRun.git.checkError", {
          error: err instanceof Error ? err.message : String(err),
        });
        warnings.push(base.explanation);
      }
      break;
    }

    case "file": {
      base.file = {
        watchPath: def.watchPath ?? null,
        globs: Array.isArray(def.watchGlobs) ? def.watchGlobs : [],
        ignore: Array.isArray(def.watchIgnore) ? def.watchIgnore : [],
      };
      const parts: string[] = [];
      if (def.watchPath) parts.push(`«${def.watchPath}»`);
      if (def.watchGlobs?.length) parts.push(t("dryRun.file.globs", { count: def.watchGlobs.length }));
      if (def.watchIgnore?.length) parts.push(t("dryRun.file.ignore", { count: def.watchIgnore.length }));
      base.explanation =
        parts.length > 0 ? t("dryRun.file.trigger", { parts: parts.join("; ") }) : t("dryRun.file.any");
      break;
    }

    case "mcp-event": {
      const ev = def.mcpEvent;
      base.explanation = ev?.event
        ? t("dryRun.mcp.event", {
            server: ev.server,
            event: ev.event,
            filter: ev.filter ? t("dryRun.mcp.filter", { filter: ev.filter }) : "",
          })
        : t("dryRun.mcp.missing");
      break;
    }

    case "cron": {
      base.explanation = def.timezone
        ? t("dryRun.cronTimezone", {
            schedule: def.schedule,
            timezone: def.timezone,
          })
        : t("dryRun.cron", { schedule: def.schedule });
      // PL-50: показываем, что расписание не зарегистрировано напрямую
      // в schtasks, а проверяется минутным poll с schedule gate в обёртке.
      if (def.schedule && needsPollMode(def.schedule, def.timezone ?? undefined)) {
        base.polling = true;
      }
      break;
    }

    case "once": {
      base.explanation = def.runAt ? t("dryRun.once.at", { runAt: def.runAt }) : t("dryRun.once");
      break;
    }

    case "manual":
    default: {
      base.explanation = t("dryRun.manual");
      break;
    }
  }

  // Окно запуска и дни недели (если заданы).
  if (hasWindow || hasDays) {
    const state = activeWindowState(new Date(), {
      notBefore: def.notBefore ?? undefined,
      notAfter: def.notAfter ?? undefined,
      days: def.activeDays ?? undefined,
      timeZone: def.timezone ?? undefined,
    });
    base.activeWindow = {
      active: state.active,
      ...(state.reason ? { reason: state.reason } : {}),
      nextOpenAt: state.nextOpenAt ? state.nextOpenAt.toISOString() : null,
    };

    if (!state.active && policy !== "run") {
      const reason = state.reason ?? t("dryRun.window.outside");
      if (policy === "skip") {
        warnings.push(t("dryRun.window.skip", { reason }));
      } else {
        // postpone — переносим на ближайшее открытие.
        const iso = base.activeWindow.nextOpenAt ?? null;
        warnings.push(
          iso ? t("dryRun.window.postpone", { reason, nextOpenAt: iso }) : t("dryRun.window.noOpening", { reason }),
        );
      }
    } else if (!state.active && policy === "run") {
      warnings.push(
        t("dryRun.window.run", {
          reason: state.reason ?? t("dryRun.window.outside"),
        }),
      );
    }

    // P2-24: даже если сейчас окно откроется, cron может никогда в него не
    // попадать (например, daily 09:00 при окне 22:00–06:00). Предупреждаем
    // заранее — иначе задача молча не выполняется из-за лимита переноса 12 ч.
    if ((def.triggerType ?? "cron") === "cron" && def.schedule) {
      const feasibility = assessCronWindowFeasibility(
        def.schedule,
        {
          notBefore: def.notBefore ?? undefined,
          notAfter: def.notAfter ?? undefined,
          days: def.activeDays ?? undefined,
          timeZone: def.timezone ?? undefined,
        },
        policy,
      );
      if (!feasibility.feasible) {
        warnings.push(
          t("dryRun.window.unreachable", {
            cron: def.schedule,
            reason: windowFeasibilityReasonText(feasibility.reason),
          }),
        );
      }
    }
  }

  return base;
}

/**
 * ST-130.1: один и тот же вердикт по классу задачи и профилю модели для
 * dry_run и живого preflight. Живой путь вызывает тот же `preflightLocalContext`
 * через `prepareBudgetedLocalPrompt()`; здесь вычисляется только решение,
 * которое dry_run обязан показать как `invalid` (а не как безобидный warning).
 * Явный `taskClass` позволяет тестировать матрицу классов без подмены allowedTools.
 * QA-HYB-15: выведенный класс снижается под профиль так же, как в живом
 * preflight (capTaskClassForProfile); явный класс не снижается никогда.
 */
export async function resolveDryRunLocalVerdict(input: {
  model?: string | null;
  prompt?: string | null;
  allowedTools?: string[] | null;
  deniedTools?: string[] | null;
  taskClass?: LocalTaskClass;
  /** CR-26: путь отчёта делегирования — паритет политики с рантаймом (CR-8). */
  delegationReportPath?: string;
  env?: Record<string, string | undefined>;
}): Promise<{
  taskClass: LocalTaskClass;
  toolPolicy: TaskToolPolicy;
  blockReason: string | null;
  status: string;
  fit: Awaited<ReturnType<typeof preflightLocalContext>>;
}> {
  const requestedClass = input.taskClass ?? inferTaskClassFromTools(input.allowedTools);
  const profileForCap =
    !input.taskClass && input.model && isLocalModelRef(input.model) ? resolveModelProfile(input.model) : null;
  const taskClass = input.taskClass ? requestedClass : capTaskClassForProfile(profileForCap, requestedClass);
  const toolPolicy = resolveTaskToolPolicy({
    taskClass,
    explicitTaskClass: Boolean(input.taskClass),
    model: input.model,
    allowedTools: input.allowedTools ?? undefined,
    deniedTools: input.deniedTools ?? undefined,
    // CR-26: без пути отчёта dry_run показывал triage+write запрещённым,
    // хотя рантайм открывает write на файл отчёта (CR-8).
    delegationReportPath: input.delegationReportPath,
  });
  const ctxFit = await preflightLocalContext({
    model: input.model,
    prompt: input.prompt ?? "",
    env: input.env ?? process.env,
    taskClass,
  });
  const blockReason =
    ctxFit.status === "overflow" || ctxFit.status === "unsupported" ? formatCtxBlockReason(ctxFit) : null;
  return { taskClass, toolPolicy, blockReason, status: ctxFit.status, fit: ctxFit };
}

/**
 * Симулирует конвейер задачи: сама задача + все зависимости (dependsOn)
 * в топологическом порядке. Возвращает отчёт без реального запуска.
 */
export async function simulatePipeline(
  taskName: string,
  extraDefinitions: TaskDefinition[] = [],
  availableModels?: readonly string[],
): Promise<DryRunReport> {
  const warnings: string[] = [];

  // V009-PLUGIN-1: задачи, зарегистрированные только в ОС, не имеют записи
  // в SQLite. Вызывающий поднимает минимальное определение из планировщика
  // и передаёт его здесь; SQLite остаётся основным источником при совпадении
  // имён (первая запись в Map побеждает).
  const byName = new Map<string, TaskDefinition>();
  for (const def of [...(await loadTaskDefinitions()), ...extraDefinitions]) {
    const key = def.name.trim().toLowerCase();
    if (!byName.has(key)) byName.set(key, def);
  }
  const allDefs = [...byName.values()];
  const rootLower = taskName.trim().toLowerCase();
  const root = allDefs.find((d) => d.name.toLowerCase() === rootLower);
  if (!root) {
    throw new Error(t("dryRun.taskNotFound", { task: taskName }));
  }

  // Собираем подграф зависимостей рекурсивно, обнаруживая циклы.
  const byLower = new Map<string, TaskDefinition>(allDefs.map((d) => [d.name.toLowerCase(), d]));
  const visited = new Map<string, TaskDefinition>(); // lower -> def
  const visiting = new Set<string>();
  const warningsPerTask = new Map<string, string[]>();

  const collect = (lowerName: string): TaskDefinition | undefined => {
    if (visiting.has(lowerName)) {
      const list = warningsPerTask.get(lowerName) ?? [];
      list.push(t("dryRun.cycle", { task: lowerName }));
      warningsPerTask.set(lowerName, list);
      return undefined;
    }
    const cached = visited.get(lowerName);
    if (cached) return cached;
    const def = byLower.get(lowerName);
    if (!def) {
      const list = warningsPerTask.get(lowerName) ?? [];
      list.push(t("dryRun.dependencyMissing", { task: lowerName }));
      warningsPerTask.set(lowerName, list);
      return undefined;
    }
    visiting.add(lowerName);
    for (const dep of def.dependsOn ?? []) {
      const depLower = (dep ?? "").trim().toLowerCase();
      if (depLower) collect(depLower);
    }
    visiting.delete(lowerName);
    visited.set(lowerName, def);
    return def;
  };

  collect(root.name.toLowerCase());

  // Топологический порядок: сначала зависимости (Kahn поверх собранного подграфа).
  const ordered: TaskDefinition[] = [];
  {
    const pending = [...visited.values()];
    const emitted = new Set<string>();
    let progress = true;
    while (pending.length > 0 && progress) {
      progress = false;
      for (let i = 0; i < pending.length; i++) {
        const def = pending[i];
        const deps = (def.dependsOn ?? []).map((d) => (d ?? "").trim().toLowerCase()).filter(Boolean);
        const unmet = deps.filter((d) => visited.has(d) && !emitted.has(d));
        if (unmet.length === 0) {
          ordered.push(def);
          emitted.add(def.name.toLowerCase());
          pending.splice(i, 1);
          i--;
          progress = true;
        }
      }
    }
    // Если остались (цикл), добавляем как есть — предупреждение уже записано.
    for (const leftover of pending) ordered.push(leftover);
  }

  const history = getHistory(null, 1000);
  type HistoryRecord = (typeof history)[number];
  /**
   * PL-123: одна формула оценки для истории задачи и для глобального фолбэка —
   * среднее по последним ESTIMATE_SAMPLE успешным записям (новые сверху).
   */
  const estimateFromHistory = (sample: HistoryRecord[]) => {
    const avg = (pick: (r: HistoryRecord) => number | null | undefined) => {
      const values = sample.map(pick).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      return values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : null;
    };
    const avgMs = avg((r) => r.durationMs);
    const tokens = avg((r) => r.tokens) ?? null;
    return {
      durationSec: avgMs != null ? Math.round(avgMs / 100) / 10 : null,
      tokens,
      costUsd: tokens != null ? (tokens / 1000) * ESTIMATED_COST_PER_1K_TOKENS_USD : null,
    };
  };
  const historyByTask = new Map<string, typeof history>();
  for (const record of history) {
    const list = historyByTask.get(record.taskName.toLowerCase()) ?? [];
    list.push(record);
    historyByTask.set(record.taskName.toLowerCase(), list);
  }

  const tasks: DryRunTaskItem[] = [];
  let totalDuration: number | null = 0;
  let totalCost: number | null = 0;
  let totalTokens: number | null = 0;

  // Matrix (Спринт 15): родитель сам не выполняется — вместо него в отчёте
  // показываем клоны, по одному на workspace, с их cwd и оценками.
  const units: { def: TaskDefinition; matrixParent?: string }[] = [];
  for (const def of ordered) {
    if (def.matrix) {
      try {
        const clones = expandMatrixTask(def);
        warnings.push(t("dryRun.matrix.parent", { name: def.name, count: clones.length }));
        for (const clone of clones) units.push({ def: clone, matrixParent: def.name });
      } catch (err: unknown) {
        const list = warningsPerTask.get(def.name.toLowerCase()) ?? [];
        list.push(
          t("dryRun.matrix.expandError", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        warningsPerTask.set(def.name.toLowerCase(), list);
        warnings.push(`[${def.name}] ${list[list.length - 1]}`);
      }
      continue;
    }
    units.push({ def });
  }

  // Родители матриц с параллельной стратегией: их клоны считаются max, не sum.
  const parallelMatrixParents = new Set(
    allDefs
      .filter((d) => d.matrix && (d.matrix.strategy ?? "parallel") !== "sequential")
      .map((d) => d.name.toLowerCase()),
  );
  const parallelGroups = new Map<string, { maxDuration: number }>();

  for (let index = 0; index < units.length; index++) {
    const { def, matrixParent } = units[index];
    const lower = def.name.toLowerCase();
    const taskWarnings = warningsPerTask.get(lower) ?? [];
    // ST-96.2: один и тот же контекст (форма задачи + реальные прогоны) идёт
    // и в предупреждения, и в рекомендацию модели.
    const modelContext: ModelChoiceContext = {
      prompt: def.prompt ?? "",
      currentModel: def.model ?? null,
      answerExpect: def.answerExpect,
      qualityGate: def.qualityGate,
      allowedTools: def.allowedTools,
      deniedTools: def.deniedTools,
      taskHistory: historyByTask.get(lower) ?? [],
      globalHistory: history,
    };

    // ST-99.2: пустой prompt (в том числе в определении, restored из ОС) —
    // невалидная задача. Предупреждаем до оценок и не предлагаем запуск.
    const emptyPromptInvalid = isEmptyPromptInvalid(def.prompt);
    if (emptyPromptInvalid) taskWarnings.push(t("dryRun.emptyPrompt"));

    // cwd: workspace имеет приоритет над workingDirectory (как в schedulerCreateTask).
    const workspace = def.workspaceId ? getWorkspace(def.workspaceId) : undefined;
    const cwd = workspace?.path || def.workingDirectory || def.workdir || "";
    if (!cwd) {
      taskWarnings.push(t("dryRun.cwdImplicit"));
    } else {
      try {
        const stat = fs.statSync(cwd);
        if (!stat.isDirectory()) {
          taskWarnings.push(t("dryRun.cwdNotDir", { path: cwd }));
        }
      } catch {
        taskWarnings.push(t("dryRun.cwdMissing", { path: cwd }));
      }
    }

    // PL-8.1: HEAD мог уйти вперёд с момента постановки задачи — гейт проверяет
    // уже другой код. Предупреждаем и советуем зафиксировать commit.
    const drift = await workingDirectoryDriftWarning(def, cwd);
    if (drift) taskWarnings.push(drift);
    // ST-128.7: worktree:true в не-git workingDirectory всегда даёт PL-126 при запуске.
    const worktreeWarn = await worktreeFeasibilityWarning(def, cwd);
    if (worktreeWarn) taskWarnings.push(worktreeWarn);

    // PL-26/PL-30: trigger отражает реальный triggerType задачи и совпадает
    // с triggerDetails.type. Режим входа в симуляцию вынесен в entryMode,
    // чтобы не подменять тип триггера значениями manual/dag.
    const triggerType = def.triggerType ?? "cron";
    const trigger = triggerType as DryRunTaskItem["trigger"];
    const entryMode: DryRunTaskItem["entryMode"] =
      lower === rootLower || matrixParent?.toLowerCase() === rootLower ? "manual" : "dag";

    // Детали триггера (Спринт 27): состояние окна/дней недели, git-статус.
    const triggerDetails = await describeTrigger({
      def,
      cwd,
      triggerType,
      warnings: taskWarnings,
    });

    // ST-63.7: предсказание строится теми же компонентами, что и обёртка,
    // а не хардкодится как `opencode run`. Иначе dry_run врал про transport
    // и про флаг --model у не-opencode харнесса.
    const modelArg = def.model ? ` --model ${def.model}` : "";
    const promptPreview = (def.prompt ?? "").replace(/\s+/g, " ").trim();
    const harnessName = def.harness as Parameters<typeof resolveInvoker>[0] | undefined;
    const built = resolveInvoker(harnessName ?? "opencode").buildCommand({ env: {} });
    const runner = normalizeRunnerConfig(def.runner);
    // ST-108.1: явный docker/ssh/optOut без модели отклоняется при создании,
    // обновлении и запуске. dry_run обязан предупредить заранее, а не только
    // показать команду, которая всё равно не стартует.
    const runnerModelIssue = runnerModelRequirementIssue(runner, def.model);
    if (runnerModelIssue) {
      taskWarnings.push(`ST-108.1: ${runnerModelIssue.message} ${runnerModelIssue.hint}`);
    }
    // ST-129.2: dry_run показывает расчёт контекста до запуска. Сеть не
    // обязательна: при недоступной Ollama проверка молча пропускается.
    const {
      taskClass,
      toolPolicy,
      blockReason: localBlockReason,
      fit: ctxFit,
    } = await resolveDryRunLocalVerdict({
      model: def.model,
      prompt: def.prompt,
      allowedTools: def.allowedTools,
      deniedTools: def.deniedTools,
      // TI-1: явный класс определения перекрывает вывод из allowedTools.
      taskClass: def.taskClass,
      // CR-26: тот же путь отчёта, что считает рантайм (cwd задачи).
      delegationReportPath: resolveDelegationReportPath({ cwd: def.workingDirectory?.trim() || undefined }),
    });
    // HYB-2.3: запланированный маршрут шага виден в dry_run только в hybrid-режиме.
    const hybridResolution = resolveHybridStepPreset({ hybrid: def.hybrid === true, taskType: taskClass });
    const plannedRoute = hybridResolution ? toHybridDryRunPlannedRoute(hybridResolution, taskClass) : undefined;
    if (toolPolicy.capped) taskWarnings.push(formatToolPolicySummary(toolPolicy));
    // ST-130.1: тот же вердикт, что и у живого preflight. Раньше dry_run
    // показывал отказ только предупреждением и оставлял `success:true`, поэтому
    // 1.7B с классом `patch` выглядел запускаемым, а `run_task_now` его отклонял.
    // Несовпадение классов и ctx-переполнение блокируют запуск в обоих путях.
    if (localBlockReason) taskWarnings.push(localBlockReason);
    if (ctxFit.profile) {
      const budgeted = applyPromptBudget({
        prompt: def.prompt ?? "",
        promptBudget: promptBudgetFromProfile(ctxFit.profile),
        taskClass,
        model: def.model,
      });
      if (budgeted.status !== "ok") taskWarnings.push(budgeted.reason);
    }
    // ST-129.3: предупреждаем, если резиденты Ollama уже занимают VRAM:
    // запуск не блокируем, но честно показываем риск вытеснения модели.
    if (isLocalModelRef(def.model ?? "")) {
      const vramPressure = await preflightVramPressure({ env: process.env });
      if (vramPressure.status === "warning" || vramPressure.status === "over") {
        taskWarnings.push(formatVramPressureWarning(vramPressure));
      }
      const vramPolicy = resolveLocalVramPolicy(process.env);
      if (vramPolicy.protectedModels.length > 0) {
        taskWarnings.push(
          `ST-129.15: защищённые модели (protectedModels): ${vramPolicy.protectedModels.join(", ")}. ` +
            `unload/eviction/keep_alive:0 для них запрещены; приоритет в single-flight.`,
        );
        if (isProtectedModel(def.model, vramPolicy)) {
          taskWarnings.push(formatProtectedModelWarning(def.model ?? "", vramPolicy));
        }
      }
    }
    const bridge = runner && (runner.kind === "docker" || runner.kind === "ssh") && runner.optOut !== true;
    const prefix = bridge
      ? `${await resolveNodeExecutableAsync()} "${RUNNER_BRIDGE_PATH}" <runner-token>`
      : [built.commandPath, ...built.args].join(" ");
    // ST-99.2: для невалидной задачи не показываем command «opencode run --auto ""»
    // и не предлагаем её к запуску — вместо этого пустая команда + флаг invalid.
    const command = emptyPromptInvalid ? "" : `${prefix}${modelArg} "${promptPreview}"`;

    // Оценки: среднее по последним ESTIMATE_SAMPLE успешным записям истории.
    // ST-96.6: если у задачи есть успешные прогоны на её текущей модели,
    // берём только их — смешивание локальных и облачных прогонов искажает
    // и длительность, и цену. Без таких прогонов — история задачи целиком,
    // затем глобальный фолбэк PL-123.
    // ST-99.2: невалидная задача не получает оценок вообще (ни по своей
    // истории, ни из глобального фолбэка) — иначе пустой промпт выглядит
    // как рабочий прогон с ценой/длительностью.
    const taskSuccesses = (historyByTask.get(lower) ?? []).filter((r) => r.status === "success");
    const currentModel = (def.model ?? "").trim();
    const modelSuccesses = currentModel ? taskSuccesses.filter((r) => (r.model ?? "").trim() === currentModel) : [];
    let estimatedDurationSec: number | null = null;
    let estimatedCostUsd: number | null = null;
    let estimatedTokens: number | null = null;
    if (!emptyPromptInvalid) {
      if (modelSuccesses.length > 0) {
        const estimate = estimateFromHistory(modelSuccesses.slice(0, ESTIMATE_SAMPLE));
        estimatedDurationSec = estimate.durationSec;
        estimatedTokens = estimate.tokens;
        estimatedCostUsd = estimate.costUsd;
        if (modelSuccesses.length < taskSuccesses.length) {
          taskWarnings.push(
            `ST-96.6: оценки по успешным прогонам задачи на "${currentModel}" ` +
              `(${modelSuccesses.length}); прогоны на других моделях не усредняются`,
          );
        }
      } else if (taskSuccesses.length > 0) {
        const estimate = estimateFromHistory(taskSuccesses.slice(0, ESTIMATE_SAMPLE));
        estimatedDurationSec = estimate.durationSec;
        estimatedTokens = estimate.tokens;
        estimatedCostUsd = estimate.costUsd;
        if (currentModel) {
          taskWarnings.push(
            `ST-96.6: у задачи нет успешных прогонов на "${currentModel}"; ` +
              "оценки по истории задачи на других моделях",
          );
        }
      } else {
        const globalSuccess = history.filter((r) => r.status === "success");
        if (globalSuccess.length > 0) {
          const estimate = estimateFromHistory(globalSuccess.slice(0, ESTIMATE_SAMPLE));
          estimatedDurationSec = estimate.durationSec;
          estimatedTokens = estimate.tokens;
          estimatedCostUsd = estimate.costUsd;
          taskWarnings.push("PL-123: оценки по глобальной истории (у задачи нет успешных запусков)");
        } else {
          taskWarnings.push(t("dryRun.noHistory"));
        }
      }
    }

    // PL-148: история стоимости усредняется по всем задачам и не знает про
    // модель. Локальная (ollama/…) или free-модель счёта не выставляет —
    // обнуляем только цену, сохраняя длительность, токены и пометку PL-123.
    if (estimatedCostUsd !== null && isZeroCostModel(def.model)) {
      estimatedCostUsd = 0;
      const phrase = zeroCostPhrase(def.model) ?? "модель без счёта (0 USD)";
      taskWarnings.push(
        `PL-148: модель "${def.model}" — ${phrase}; стоимость прогона 0 USD ` +
          "(история платных прогонов к ней неприменима)",
      );
    }

    // ST-65.40: слабая локальная модель + answerExpect — риск partial.
    const weakModelWarning = weakLocalModelAnswerWarning(def.model, def.answerExpect);
    if (weakModelWarning) taskWarnings.push(weakModelWarning);
    // ST-65.41: без гейта слабая локальная модель может вернуть мета-ответ,
    // который будет записан как success — предупреждаем до запуска.
    const noGateWarning = weakLocalModelMissingGateWarning(def.model, def.answerExpect, def.qualityGate);
    if (noGateWarning) taskWarnings.push(noGateWarning);
    // ST-65.44 + ST-96.2: предупреждение подавляется для тривиальных проверок
    // и когда слабая модель уже успешно проходила content gate.
    const russianWarning = weakLocalModelRussianWarning(def.model, def.prompt, modelContext);
    if (russianWarning) taskWarnings.push(russianWarning);

    // Проверяем опасные паттерны в промпте и хуках.
    const scanned = [def.prompt, def.beforeScript, def.afterScript, def.qualityGate]
      .filter((s): s is string => typeof s === "string")
      .join("\n")
      .toLowerCase();
    for (const { test, messageKey } of DANGEROUS_PATTERNS) {
      if (test.test(scanned)) {
        taskWarnings.push(t("dryRun.dangerPattern", { message: t(messageKey) }));
      }
    }

    // PL-5.1: nextTaskOnSuccess и dependsOn на одну задачу = дубль запуска.
    const overlap = findChainDagOverlap(def, allDefs);
    if (overlap) {
      taskWarnings.push(
        `PL-5.1: nextTaskOnSuccess="${overlap}" и dependsOn указывают на одну задачу: ` +
          `при завершении "${def.name}" шаг "${overlap}" будет запущен дважды. ` +
          "Используйте только один механизм перехода (nextTaskOnSuccess ИЛИ dependsOn; см. SKILL.md §6).",
      );
    }

    // PL-2.2: самопроверка через node/тесты при запрещённом shell — источник
    // tool.blocked в аудите и ложного «проверено» в отчёте агента.
    if (
      shellIsForbidden(def) &&
      typeof def.prompt === "string" &&
      SELF_CHECK_PATTERNS.some((pattern) => pattern.test(def.prompt ?? ""))
    ) {
      taskWarnings.push(
        "PL-2.2: промпт требует самопроверки (node/тесты), но shell запрещён: добавьте shell в allowedTools или перенесите проверки в qualityGate/afterScript.",
      );
    }

    // PL-64: смешанные CJK/кириллица в промпте — предупреждаем до запуска,
    // не прерывая симуляцию. Только промпт: хуки/скрипты могут содержать
    // китайский текст легитимно (например, вывод локализованной команды).
    const scriptWarning = mixedScriptPromptWarning(def.prompt ?? "");
    if (scriptWarning) taskWarnings.push(scriptWarning);

    // PL-65: если SCOPE задачи задевает модуль с известным набором сюит,
    // qualityGate обязан содержать их все. Иначе регрессия в пропущенной сюите
    // (как ARCH-7.2 в test-mission-run.mjs) не будет поймана гейтом.
    const changedModules = scopeModulesFromText(
      [def.prompt, def.afterScript].filter((s): s is string => typeof s === "string").join("\n"),
    );
    const coverageWarning = qualityGateCoverageWarning(def.qualityGate, changedModules);
    if (coverageWarning) taskWarnings.push(coverageWarning);

    // PL-66: правка .ts-модулей без `npm run lint && npm run lint:baseline`
    // в гейте — тот же путь, которым array-type error дошёл до CI run #312.
    const lintWarning = isReadOnlyTaskDefinition(def) ? null : qualityGateLintWarning(def.qualityGate, changedModules);
    if (lintWarning) taskWarnings.push(lintWarning);

    // ST-128.3: хуки материализуются как .cmd; PowerShell-синтаксис в них
    // ломается молча — показываем подсказку ещё на этапе dry_run.
    const scriptSyntaxHint = windowsScriptSyntaxHint(def.beforeScript, def.afterScript);
    if (scriptSyntaxHint) taskWarnings.push(scriptSyntaxHint);

    // PL-117: гейт с test-docs.mjs обязан иметь в SCOPE проверяемые им файлы;
    // дубли ID в доступной ROADMAP ловим до запуска дочернего агента. PL-122:
    // неполный SCOPE проверяем только если afterScript отсутствует (старые
    // фикстуры) либо его манифест -Files реально пишет docs. Читаем ROADMAP
    // только когда гейт действительно гоняет test-docs, и fail-open по
    // отсутствию/ошибке чтения файла — симуляция никогда не прерывается.
    if (TEST_DOCS_GATE_RE.test(def.qualityGate ?? "")) {
      const scopeText = [def.prompt, def.beforeScript, def.afterScript]
        .filter((s): s is string => typeof s === "string")
        .join("\n");
      let roadmapText: string | null = null;
      if (cwd) {
        try {
          const roadmapPath = path.join(cwd, "ROADMAP.md");
          if (fs.existsSync(roadmapPath)) {
            roadmapText = fs.readFileSync(roadmapPath, "utf8");
          }
        } catch {
          roadmapText = null;
        }
      }
      const docsScopeWarning = qualityGateDocsScopeWarning(def.qualityGate, scopeText, roadmapText, def.afterScript, {
        readOnly: isReadOnlyTaskDefinition(def),
      });
      if (docsScopeWarning) taskWarnings.push(docsScopeWarning);
    }

    // QV-9: частый cron + тяжёлый промпт (`opencode run`) — антипаттерн из
    // SKILL.md: каждый тик поднимает полную сессию агента и сжигает квоту.
    if (
      triggerType === "cron" &&
      def.schedule &&
      isFrequentCron(def.schedule) &&
      /\bopencode\s+run\b/i.test(def.prompt ?? "")
    ) {
      taskWarnings.push(
        `QV-9: cron "${def.schedule}" запускает opencode run чаще, чем раз в 5 минут: ` +
          "каждый тик поднимает полную сессию агента. Используйте редкое расписание или событийный триггер (mcp-event/file/git).",
      );
    }

    // PL-49: таймаут длиннее интервала cron — следующий тик наступит до
    // завершения текущего, и запуск будет пропущен (lock-skip).
    const intervalMinutes = triggerType === "cron" && def.schedule ? minimumCronIntervalMinutes(def.schedule) : null;
    if (
      intervalMinutes !== null &&
      typeof def.timeoutSeconds === "number" &&
      def.timeoutSeconds > intervalMinutes * 60
    ) {
      taskWarnings.push(
        `PL-49: timeoutSeconds=${def.timeoutSeconds}с больше интервала cron "${def.schedule}" ` +
          `(${intervalMinutes} мин): следующий тик наступит до завершения текущего прогона. ` +
          "Увеличьте интервал или уменьшите таймаут.",
      );
    }

    // PL-50: cron вне подмножества schtasks тикает каждую минуту — это не
    // частота задачи, а частота опроса planner'а; без пометки легко ошибиться.
    if (triggerDetails.polling) {
      taskWarnings.push(
        `PL-50: cron "${def.schedule}" не выражается в планировщике ОС: ` +
          "записана ежеминутная проверка с schedule gate. Фактическая частота запуска — по cron, но каждую минуту создаётся ProcessID для проверки расписания.",
      );
    }

    const roleScoped: DryRunRoleScoped | null =
      Array.isArray(def.allowedTools) && def.allowedTools.length > 0
        ? { allowed: def.allowedTools, denied: def.deniedTools }
        : Array.isArray(def.deniedTools) && def.deniedTools.length > 0
          ? { allowed: undefined, denied: def.deniedTools }
          : null;

    // Эффективное расписание cron-задачи (Спринт 19): ближайшие срабатывания
    // считаем в часовом поясе задачи, чтобы dry-run показывал то же время, что
    // увидит планировщик после регистрации.
    let scheduleDetails: DryRunTaskItem["scheduleDetails"];
    if (triggerType === "once" && def.runAt) {
      // Для разовой задачи dry-run показывает единственное запланированное время.
      scheduleDetails = {
        cron: "once",
        timezone: def.timezone ?? null,
        notBefore: def.notBefore ?? null,
        notAfter: def.notAfter ?? null,
        pausedUntil: def.pausedUntil ?? null,
        nextRuns: [def.runAt],
      };
    } else if (triggerType === "cron" && def.schedule) {
      const runs: string[] = [];
      try {
        let cursor = new Date();
        for (let i = 0; i < 3; i++) {
          const next = nextRun(def.schedule, cursor, def.timezone);
          if (!next) break;
          runs.push(next.toISOString());
          cursor = next;
        }
      } catch {
        taskWarnings.push(t("dryRun.cronParseError", { schedule: def.schedule }));
      }
      scheduleDetails = {
        cron: def.schedule,
        timezone: def.timezone ?? null,
        notBefore: def.notBefore ?? null,
        notAfter: def.notAfter ?? null,
        pausedUntil: def.pausedUntil ?? null,
        nextRuns: runs,
      };
    }

    tasks.push({
      name: def.name,
      order: index,
      trigger,
      entryMode,
      session: def.session ?? "new",
      sessionId: def.session === "reuse" ? (def.sessionId ?? null) : null,
      // Спринт 27.5.4: показываем режим входа до регистрации в ОС.
      runWhenLoggedOff: def.runWhenLoggedOff === true,
      logonMode: def.runWhenLoggedOff === true ? "background" : "interactive",
      cwd,
      command,
      workspace: workspace ? { name: workspace.name, path: workspace.path } : undefined,
      preFlight: def.beforeScript ?? null,
      postFlight: def.afterScript ?? null,
      qualityGate: def.qualityGate ?? null,
      roleScoped,
      toolPolicy,
      estimatedDurationSec,
      estimatedCostUsd: estimatedCostUsd != null ? Math.round(estimatedCostUsd * 10000) / 10000 : null,
      estimatedTokens: estimatedTokens != null ? Math.round(estimatedTokens) : null,
      ...(matrixParent ? { matrixParent } : {}),
      ...(scheduleDetails ? { scheduleDetails } : {}),
      ...(triggerDetails ? { triggerDetails } : {}),
      modelRecommendation: recommendModelForTaskWithAvailability(
        def.prompt ?? "",
        def.model ?? null,
        availableModels,
        modelContext,
      ),
      ...(plannedRoute ? { plannedRoute } : {}),
      ...(emptyPromptInvalid ? { invalid: true, invalidReason: t("dryRun.emptyPrompt") } : {}),
      ...(localBlockReason && !emptyPromptInvalid
        ? { invalid: true, invalidReason: localBlockReason, localBlocked: true }
        : {}),
    });

    if (taskWarnings.length > 0) {
      for (const warning of taskWarnings) {
        warnings.push(`[${def.name}] ${warning}`);
      }
    }

    // Суммируем оценки (null не ломает сумму). Для параллельных матриц
    // длительность берём максимумом по группе, а не суммой клонов.
    if (matrixParent && parallelMatrixParents.has(matrixParent.toLowerCase())) {
      const key = matrixParent.toLowerCase();
      const current = parallelGroups.get(key) ?? { maxDuration: 0 };
      current.maxDuration = Math.max(current.maxDuration, estimatedDurationSec ?? 0);
      parallelGroups.set(key, current);
    } else if (totalDuration != null) {
      totalDuration = totalDuration + (estimatedDurationSec ?? 0);
    }
    if (totalTokens != null) totalTokens = totalTokens + (estimatedTokens ?? 0);
    if (totalCost != null) totalCost = totalCost + (estimatedCostUsd ?? 0);
  }

  for (const group of parallelGroups.values()) {
    if (totalDuration != null) totalDuration = totalDuration + group.maxDuration;
  }

  // T-7.1: риски lock-skip видны до запуска, а не после 320 пропущенных прогонов.
  warnings.push(...preflightSkipRiskWarnings(units.map((unit) => unit.def)));

  const hasAnyEstimate = tasks.some(
    (t) => t.estimatedDurationSec != null || t.estimatedCostUsd != null || t.estimatedTokens != null,
  );
  const totals: DryRunTotals = hasAnyEstimate
    ? {
        estimatedDurationSec: totalDuration != null ? Math.round(totalDuration * 10) / 10 : null,
        estimatedCostUsd: totalCost != null ? Math.round(totalCost * 10000) / 10000 : null,
        estimatedTokens: totalTokens != null ? Math.round(totalTokens) : null,
      }
    : { estimatedDurationSec: null, estimatedCostUsd: null, estimatedTokens: null };

  // ST-99.2: отчёт не считается успешным, если в конвейере есть невалидная
  // задача — иначе вызывающий может предложить её к запуску по `success:true`.
  // CR-12: ту же причину поднимаем на уровень отчёта (error), иначе машинный
  // потребитель success:false причины не видит (раньше — только tasks[0]).
  const firstInvalidTask = tasks.find((task) => task.invalid === true);
  return {
    success: !firstInvalidTask,
    taskName: root.name,
    tasks,
    totals,
    warnings,
    ...(firstInvalidTask?.invalidReason ? { error: firstInvalidTask.invalidReason } : {}),
  };
}
