/**
 * AC-1: единый путь исполнения.
 *
 * Любой запуск — зарегистрированная задача или ad-hoc миссия — сначала
 * превращается в `RunContext` (вход, задача, профиль, безопасность), затем в
 * план `createRun → декомпозиция → маршрут → исполнение → GATE → ledger`.
 * Транспорт (OpenCode, локальная модель, облако) скрыт за `StepExecutor`,
 * поэтому ядро не зависит от конкретного CLI.
 *
 * Модуль намеренно не запускает процессы сам: исполнитель передаётся снаружи.
 * Это позволяет тестировать путь без регистрации задачи в ОС и подменять
 * OpenCode на любой другой транспорт.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  createRun,
  finishRun,
  finishStep,
  getStep,
  listAllGateOutcomes,
  listRuns,
  recordGateOutcome,
  startRun,
  type GateOutcomeRecord,
  type GateVerdictValue,
} from "../db/runs-repo.js";
import { runStepStatefullyAsync } from "../db/run-journal.js";
import { getWatchdogConfig, recordWatchdogHeartbeat } from "./dead-man-watchdog.js";
import { verifyExampleReuse } from "../db/run-context.js";
import type { CompiledContext, CompileContextOptions } from "../db/run-context.js";
import {
  addExploreCostUsage,
  capabilityRouterLearn,
  consumeExploreUsage,
  getCapability,
  getExploreCostUsageUsd,
  getExploreUsage,
  isGateQuarantined,
  recordGateVerdict,
} from "../db/capability-repo.js";
import type { InflightBudgetDecision } from "./budget.js";
import {
  MAX_ESCALATION_STEPS,
  escalateAfterGate,
  runGateWithRetry,
  type GateOutcome as EscalationOutcome,
  type GateResult as EscalationGateResult,
  type GateTarget,
  type GateVerdict as EscalationVerdict,
} from "./router/escalation.js";
import {
  abortDeferredEffects,
  applyDeferredEffects,
  EffectSagaError,
  gateSnapshotPath,
  readEffectIntentLedger,
  recordEffectIntents,
  worktreeGuardPaths,
  type EffectIntent,
  type EffectSagaResult,
} from "./gate-integrity.js";
import { planMission, type MissionDecomposer, type MissionStep, type PlanSource } from "./router/planner.js";
import {
  buildDecisionTrace,
  compileContextForRoute,
  EXECUTOR_MODEL,
  recompileContextForRouteEscalation,
  routeStep,
  type RoutingDecisionTrace,
  type StepRoute,
} from "./router/dispatch.js";
import {
  buildHybridRouterV2ClassStats,
  collectHybridRouterV2Samples,
  decideHybridRouterV2Enforce,
  evaluateCacheAwareRouting,
  evaluateDeadlineAwareRouting,
  HYBRID_ROUTER_V2_CURRENT_GATE,
  predictHybridRouterV2,
  selectLocalModelByVram,
  type HybridRouterV2ClassStats,
} from "./hybrid-router-v2.js";
import { buildLedgerRouterV2Records } from "./dataset-export.js";
import { evaluateCloudSpendCap, getCloudSpendCapConfig, sumCloudSpendUsd } from "./cloud-spend-cap.js";
import { getRoutingConfig } from "./routing-config.js";
import { preflightVramPressure } from "./local-vram.js";
import {
  DEFAULT_HYBRID_POLICY,
  isHybridRouterV2EnforceEnabled,
  loadHybridPolicy,
  type HybridPolicy,
} from "./hybrid-policy.js";
import type { CapabilityThresholds } from "../db/capability-repo.js";
import {
  escalationAllowedByLearning,
  normalizeExploreBudget,
  type CapabilityLearningDecision,
  type ExploreBudgetConfig,
} from "./router/capability-math.js";
import {
  classifyRiskClass,
  compilePermissionPolicy,
  isRiskClass,
  requiresApproval,
  type CompiledPermissionPolicy,
  type RiskClass,
} from "./permissions.js";
import {
  recordApprovalGateBlock,
  recordApprovalPendingExecution,
  recordAudit,
  requestApproval,
  type ApprovalRecord,
} from "./audit.js";
import { safePackFileName, writeEscalationContextPack } from "./escalation-context.js";
import {
  buildHybridBundleForHarness,
  buildHybridEscalationBundle,
  isHybridBundleHarnessId,
  type HybridPriorAttemptSummaryInput,
} from "./hybrid-bundle.js";
import { classifyEscalationReason } from "./hybrid-bench.js";
import {
  buildHybridFeatureSnapshot,
  hashRepoIdentity,
  type HybridFeatureInput,
  type HybridFeatureSnapshot,
} from "./hybrid-features.js";
import {
  buildPreRunEstimate,
  enrichRowsWithRuns,
  evaluateScopedBudgets,
  getProviderBudgetsConfig,
  type ProviderBudgetIdentity,
  type ScopedBudgetEvaluation,
} from "./provider-budgets.js";
import { classifyExecutionPlace } from "./analytics.js";
import { hybridDegradationEnabled, resolveHybridStepPreset } from "./hybrid-presets.js";
import {
  classifyDegradationTrigger,
  degradationHistoryFields,
  nextDegradationRung,
  rungForRouteTarget,
  type DegradationRung,
  type DegradationTrigger,
} from "./degradation-ladder.js";
import { toolCallInvalidStats } from "./tool-call-guard.js";
import {
  applyPatchContractFromText,
  buildPatchContractInstruction,
  buildPatchRepairPrompt,
  formatPatchResult,
  patchOutputText,
  type PatchApplyResult,
  type PatchApplyStatus,
  type PatchContractRunOptions,
  type PatchFormat,
} from "./patch-contract.js";
import {
  checkEnvironmentCompatibility,
  registerRunArtifacts,
  resolveEnvironmentName,
  type ArtifactEntries,
  type EnvironmentName,
  type EnvironmentVerdict,
  type RunArtifactRecord,
} from "./environment.js";
import {
  assignRole,
  formalizePostmortem,
  planSelfCorrectingRetry,
  retryWithPostmortem,
  type AgentRole,
  type CorrectionContext,
  type FormalPostmortem,
  type Postmortem,
} from "./agents.js";
import { acceptReviewerHandoff, assertNoRoleOverride, buildWorkerHandoff, type CrewHandoffArtifact } from "./crew.js";
import {
  compileRunArtifactPrompt,
  verifyRunArtifactReuse,
  RUN_ARTIFACT_CONTEXT_FORMAT,
  RUN_ARTIFACT_VERSION,
  type ArtifactBudget,
  type ArtifactReuseReport,
  type CompiledArtifactContext,
  type RunArtifact,
} from "./run-artifact.js";
import {
  compileMemoryContext,
  verifyMemoryInjectionSafety,
  type CrossRunMemoryEntry,
  type MemoryContext,
  type MemoryOptions,
  type MemorySafetyReport,
} from "./cross-run-memory.js";

/** Откуда пришёл запуск. Оба источника идут одним путём. */
export type RunOrigin = "registered" | "ad-hoc";

/** Что инициировало запуск. */
export type RunTrigger = "manual" | "cron" | "file" | "git" | "mcp-event" | "once" | "webhook";

/** Политика доступа к инструментам (совпадает с core/permissions). */
export type RunPermissionPolicy = "hybrid" | "secure" | "legacy";

/** Профиль исполнения: модель, сессия и рабочее пространство. */
export interface RunProfile {
  model?: string | null;
  session?: "new" | "reuse" | "last";
  sessionId?: string | null;
  workspaceId?: string | null;
}

/** Контракт безопасности запуска. */
export interface RunSafety {
  policy: RunPermissionPolicy;
  allowedTools?: readonly string[];
  deniedTools?: readonly string[];
  /** ST-63.8: egress-политика шага; без неё compiledPolicy.egress === null. */
  egress?: unknown;
}

/**
 * AC-1.1: контракт контекста запуска.
 * Содержит всё, что нужно ядру до первого шага, и не содержит транспорта.
 */
export interface RunContext {
  origin: RunOrigin;
  trigger: RunTrigger;
  taskName: string;
  /** Исходная миссия/промпт, по которой строится план. */
  mission: string;
  /** Промпт, который получит исполнитель (обычно совпадает с mission). */
  prompt: string;
  cwd: string;
  /** Явный тип задачи: если задан, декомпозиция не нужна. */
  taskType?: string;
  profile: RunProfile;
  safety: RunSafety;
  /** ARCH-2.1: класс риска (R0..R3), вычисленный по gate/tool scope. */
  riskClass: RiskClass;
  /** ARCH-2.2: детерминированная компиляция политики для этого класса. */
  compiledPolicy: CompiledPermissionPolicy;
  /** A-2.2: профиль среды задачи (для registered — из её определения). */
  taskEnvironment?: EnvironmentName;
  /** A-2.2: профиль среды запуска (явный выбор; по умолчанию — задачи/dev). */
  environment?: EnvironmentName;
  /** Свободные метаданные: родительский запуск, матрица, источник. */
  metadata?: Record<string, unknown>;
}

/** Структурный минимум определения зарегистрированной задачи. */
export interface RegisteredTaskLike {
  name: string;
  prompt: string;
  taskType?: string;
  schedule?: string;
  priority?: number;
  model?: string | null;
  workingDirectory?: string;
  workdir?: string;
  workspaceId?: string;
  session?: "new" | "reuse" | "last";
  sessionId?: string | null;
  allowedTools?: string[];
  deniedTools?: string[];
  triggerType?: RunTrigger;
  qualityGate?: string;
  beforeScript?: string;
  afterScript?: string;
  /** ST-63.8: egress-политика задачи (сырая или нормализованная). */
  egress?: unknown;
  /** A-2.2: профиль среды задачи; запуск обязан использовать тот же профиль. */
  environment?: EnvironmentName;
}

/** Опции фабрик контекста. */
export interface RunContextOverrides {
  cwd?: string;
  taskName?: string;
  taskType?: string;
  trigger?: RunTrigger;
  policy?: RunPermissionPolicy;
  /** ST-63.8: явная egress-политика запуска. */
  egress?: unknown;
  /** ARCH-2.1: явно заданный класс риска; иначе выводится из scope. */
  riskClass?: RiskClass;
  /** A-2.2: явный профиль среды запуска; несовпадение с задачей блокируется. */
  environment?: EnvironmentName;
  profile?: Partial<RunProfile>;
  safety?: Partial<RunSafety>;
  metadata?: Record<string, unknown>;
}

/**
 * ARCH-2.1/2.2: вычисляет класс риска и компилирует политику для обоих
 * входов. Явная политика/списки переопределяют базу класса, но политика
 * по умолчанию (hybrid) базу не перекрывает — поэтому один класс даёт одну
 * политику и в ad-hoc, и в registered пути.
 */
function resolveRiskPolicy(
  safety: RunSafety,
  overrides: RunContextOverrides,
  gate: unknown,
): { riskClass: RiskClass; compiledPolicy: CompiledPermissionPolicy } {
  const scope = {
    gate: typeof gate === "string" && gate.trim() ? gate : null,
    allowedTools: safety.allowedTools,
    deniedTools: safety.deniedTools,
    policy: safety.policy,
  };
  const riskClass = overrides.riskClass ?? classifyRiskClass(scope);
  const policyExplicit = overrides.policy !== undefined || overrides.safety?.policy !== undefined;
  const compiledPolicy = compilePermissionPolicy({
    riskClass,
    policy: policyExplicit ? safety.policy : undefined,
    allowedTools: safety.allowedTools,
    deniedTools: safety.deniedTools,
    egress: safety.egress,
  });
  return { riskClass, compiledPolicy };
}

function normalizeList(values?: readonly string[]): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const cleaned = values
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
}

function assertNonEmpty(value: string, field: string): string {
  const text = value.trim();
  if (!text) throw new Error(`Пустой ${field}: запуск невозможен`);
  return text;
}

function normalizePolicy(policy?: RunPermissionPolicy): RunPermissionPolicy {
  return policy === "secure" || policy === "legacy" ? policy : "hybrid";
}

/**
 * AC-1.1: контекст зарегистрированной задачи. Определение из БД — только
 * источник данных; дальнейший путь не отличается от ad-hoc.
 */
export function createRegisteredRunContext(
  definition: RegisteredTaskLike,
  overrides: RunContextOverrides = {},
): RunContext {
  const taskName = assertNonEmpty(overrides.taskName ?? definition.name, "имя задачи");
  const prompt = assertNonEmpty(definition.prompt, "промпт задачи");
  const cwd =
    overrides.cwd?.trim() || definition.workingDirectory?.trim() || definition.workdir?.trim() || process.cwd();
  const safety = {
    policy: normalizePolicy(overrides.safety?.policy ?? overrides.policy),
    allowedTools: normalizeList(overrides.safety?.allowedTools ?? definition.allowedTools),
    deniedTools: normalizeList(overrides.safety?.deniedTools ?? definition.deniedTools),
    egress: overrides.safety?.egress ?? overrides.egress ?? definition.egress,
  };
  const { riskClass, compiledPolicy } = resolveRiskPolicy(safety, overrides, definition.qualityGate);
  // A-2.2: профиль задачи фиксируется её определением; профиль запуска по
  // умолчанию наследует его, а явный overrides.environment может не совпасть —
  // тогда execution loop заблокирует прогон.
  const taskEnvironment = resolveEnvironmentName(definition.environment);
  const environment = resolveEnvironmentName(overrides.environment ?? definition.environment);
  return {
    origin: "registered",
    trigger: overrides.trigger ?? definition.triggerType ?? "manual",
    taskName,
    mission: prompt,
    prompt,
    cwd,
    ...((overrides.taskType ?? definition.taskType) ? { taskType: overrides.taskType ?? definition.taskType } : {}),
    profile: {
      model: overrides.profile?.model ?? definition.model ?? null,
      session: overrides.profile?.session ?? definition.session ?? "new",
      sessionId: overrides.profile?.sessionId ?? definition.sessionId ?? null,
      workspaceId: overrides.profile?.workspaceId ?? definition.workspaceId ?? null,
    },
    safety,
    riskClass,
    compiledPolicy,
    taskEnvironment,
    environment,
    metadata: {
      ...(overrides.metadata ?? {}),
      schedule: definition.schedule ?? null,
      priority: definition.priority ?? 5,
      qualityGate: definition.qualityGate ?? null,
      beforeScript: definition.beforeScript ?? null,
      afterScript: definition.afterScript ?? null,
    },
  };
}

/** AC-1.1: контекст ad-hoc миссии — без записи в ОС и без task definition. */
export function createAdHocRunContext(mission: string, overrides: RunContextOverrides = {}): RunContext {
  const text = assertNonEmpty(mission, "миссия");
  const taskName = assertNonEmpty(overrides.taskName ?? "ad-hoc", "имя запуска");
  const cwd = overrides.cwd?.trim() || process.cwd();
  const safety = {
    policy: normalizePolicy(overrides.safety?.policy ?? overrides.policy),
    allowedTools: normalizeList(overrides.safety?.allowedTools),
    deniedTools: normalizeList(overrides.safety?.deniedTools),
    egress: overrides.safety?.egress ?? overrides.egress,
  };
  const { riskClass, compiledPolicy } = resolveRiskPolicy(safety, overrides, overrides.metadata?.gate);
  // A-2.2: у ad-hoc миссии нет отдельного определения задачи, поэтому её
  // профиль задачи совпадает с профилем запуска (по умолчанию — dev).
  const environment = resolveEnvironmentName(overrides.environment);
  return {
    origin: "ad-hoc",
    trigger: overrides.trigger ?? "manual",
    taskName,
    mission: text,
    prompt: text,
    cwd,
    ...(overrides.taskType ? { taskType: overrides.taskType } : {}),
    profile: {
      model: overrides.profile?.model ?? null,
      session: overrides.profile?.session ?? "new",
      sessionId: overrides.profile?.sessionId ?? null,
      workspaceId: overrides.profile?.workspaceId ?? null,
    },
    safety,
    riskClass,
    compiledPolicy,
    taskEnvironment: environment,
    environment,
    metadata: overrides.metadata,
  };
}

/** Проверяет контракт безопасности до создания запуска. */
export function validateRunContext(context: RunContext): void {
  assertNonEmpty(context.taskName, "имя запуска");
  assertNonEmpty(context.prompt, "промпт запуска");
  assertNonEmpty(context.cwd, "рабочая директория");
  // Контексты, собранные вручную старым кодом, могут не иметь riskClass —
  // не ломаем их, но явно некорректное значение отклоняем.
  if (context.riskClass !== undefined && !isRiskClass(context.riskClass)) {
    throw new Error(`Неизвестный класс риска: ${String(context.riskClass)}`);
  }
  if (!["hybrid", "secure", "legacy"].includes(context.safety.policy)) {
    throw new Error(`Неизвестная политика безопасности: ${String(context.safety.policy)}`);
  }
  const allowed = new Set(context.safety.allowedTools ?? []);
  const denied = context.safety.deniedTools ?? [];
  const conflict = denied.find((tool) => allowed.has(tool));
  if (conflict) {
    throw new Error(`Инструмент "${conflict}" одновременно разрешён и запрещён`);
  }
}

/* ------------------------------------------------------------------------- *
 * ARCH-1.2/1.3: provenance гейта (gate/policy/prompt hash) и ledger-запись
 * ------------------------------------------------------------------------- */

/** SHA-256 строки или канонического JSON значения. */
function sha256(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Три хэша входов гейта из единого RunContext: самого гейта, политики доступа
 * и промпта. `gate` можно переопределить явно; иначе берём qualityGate из
 * метаданных задачи или имя задачи. Значения хэшируются детерминированно,
 * поэтому один и тот же вход у registered и ad-hoc даёт одинаковый хэш.
 */
export function contextGateHashes(
  context: RunContext,
  gate?: unknown,
): { gateHash: string; policyHash: string; promptHash: string } {
  const gateValue = gate ?? context.metadata?.qualityGate ?? context.taskName;
  const policyValue = {
    policy: context.safety.policy,
    allowedTools: context.safety.allowedTools ?? [],
    deniedTools: context.safety.deniedTools ?? [],
  };
  return {
    gateHash: sha256(gateValue),
    policyHash: sha256(policyValue),
    promptHash: sha256(context.prompt),
  };
}

/**
 * ARCH-7.2: стабильный ключ запроса на одобрение. Явный `approval.approvalKey`
 * выигрывает; иначе ключ детерминированно выводится из контекста — одинаковая
 * миссия не создаёт дубликатов в очереди.
 */
export function approvalKeyFor(context: RunContext, options: Pick<ExecutePlanOptions, "approval"> = {}): string {
  const explicit = options.approval?.approvalKey ?? context.metadata?.approvalKey;
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  return `approval:${sha256({
    origin: context.origin,
    taskName: context.taskName,
    mission: context.mission,
    cwd: context.cwd,
    trigger: context.trigger,
    riskClass: context.riskClass,
  })}`;
}

/**
 * ST-143.3: стабильный ключ approval-запроса облачной эскалации шага.
 * Детерминированно по контексту + имени шага + переходу executor'ов —
 * повторный запуск той же миссии не дублирует запрос (`requestApproval`
 * идемпотентен по requestId), а решение из первого запуска переиспользуется.
 */
export function escalationApprovalKeyFor(context: RunContext, stepName: string, from: string, to: string): string {
  return `approval:${sha256({
    origin: context.origin,
    taskName: context.taskName,
    mission: context.mission,
    cwd: context.cwd,
    trigger: context.trigger,
    riskClass: context.riskClass,
    escalation: { step: stepName, from, to },
  })}`;
}

/**
 * Приводит RunTrigger к trigger_kind из docs/PIPELINE.md §3.
 * ad-hoc миссия ≠ зарегистрированная задача даже при том же prompt.
 */
export function triggerKindFor(context: RunContext): string {
  if (context.origin === "ad-hoc") return "adhoc";
  if (context.trigger === "mcp-event") return "mcp";
  // PL-91: webhook-запуск не должен попадать в ledger как manual.
  if (context.trigger === "webhook") return "webhook";
  return context.trigger;
}

export interface WriteGateOutcomeOptions {
  context: RunContext;
  runId: string;
  stepId?: string | null;
  stepName: string;
  taskType?: string | null;
  executor?: string | null;
  routeSource?: string | null;
  routeReason?: string | null;
  gateType?: string | null;
  verdict: GateVerdictValue;
  attempt?: number;
  firstPass?: boolean;
  evidencePath?: string | null;
  missionId?: string | null;
  /** Явное значение gate вместо metadata.qualityGate / taskName. */
  gate?: unknown;
  /** ST-60.1: экономика шага; не входит в hash-цепочку ledger-а. */
  tokens?: number | null;
  costUsd?: number | null;
  /** HYB-4.1: явные признаки для feature-snapshot (поверх выведенных из контекста). */
  features?: HybridFeatureInput;
}

/**
 * Единая точка записи вердикта гейта в ledger. Используется и ядром исполнения,
 * и рекордером зарегистрированных задач — оба входа пишут одинаковый набор
 * хэшей и trigger_kind. Ключ идемпотентности уникален на (run, step, verdict, attempt).
 */
/** CR-33: потолки снапшотов происхождения в ledger (размер БД против проверяемости). */
const PROMPT_SNAPSHOT_MAX_CHARS = 200_000;
const EVIDENCE_SNAPSHOT_MAX_CHARS = 1_000_000;

/**
 * CR-33: промпт сохраняется целиком только если влезает в потолок — обрезанный
 * снапшот не пройдёт сверку по prompt_hash и был бы ложным происхождением.
 */
function promptSnapshotFor(prompt: unknown): string | null {
  return typeof prompt === "string" && prompt.trim() && prompt.length <= PROMPT_SNAPSHOT_MAX_CHARS ? prompt : null;
}

/** CR-33: best-effort ограниченное чтение evidence на момент записи вердикта. */
function readEvidenceSnapshot(evidencePath: string | null | undefined): string | null {
  if (!evidencePath) return null;
  let fd: number | null = null;
  try {
    fd = fs.openSync(evidencePath, "r");
    const buffer = Buffer.alloc(EVIDENCE_SNAPSHOT_MAX_CHARS);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytes).toString("utf8");
    return text.trim() ? text : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort: закрытие не должно маскировать вердикт
      }
    }
  }
}

/**
 * HYB-4.1: feature-snapshot происхождения исхода. Известные из RunContext
 * признаки заполняются, неизвестные честно остаются null (не подставляем
 * догадки). Снимок не входит в hash-цепочку, но фиксирует признаки роутинга
 * на момент вердикта гейта.
 */
function featureSnapshotForOutcome(context: RunContext, options: WriteGateOutcomeOptions): HybridFeatureSnapshot {
  const metadata = context.metadata ?? {};
  const gateValue = options.gate ?? metadata.qualityGate;
  const metadataGateType =
    typeof metadata.qualityGate === "string" && metadata.qualityGate.trim() ? metadata.qualityGate.trim() : null;
  const gateType = options.gateType?.trim() || metadataGateType || null;
  const gatePresent =
    typeof gateValue === "string" ? gateValue.trim().length > 0 : gateValue !== undefined && gateValue !== null;
  const model = context.profile.model?.trim() || null;
  let providerId: string | null = null;
  let modelId: string | null = model;
  if (model) {
    const slash = model.indexOf("/");
    if (slash > 0) {
      providerId = model.slice(0, slash);
      modelId = model.slice(slash + 1);
    }
  }
  const executor = options.executor?.trim() || null;
  const routeReason = options.routeReason ?? "";
  let routedToCloud: boolean | null = null;
  if (/escalated-to:cloud/i.test(routeReason)) {
    routedToCloud = true;
  } else if (/escalated-to:local/i.test(routeReason)) {
    routedToCloud = false;
  } else if (executor || model) {
    routedToCloud =
      classifyExecutionPlace({
        taskName: context.taskName,
        status: "success",
        startedAt: context.metadata?.startedAt as string,
        model: model ?? undefined,
        executor,
      } as never) === "cloud";
  }
  const localOnly = typeof metadata.localOnly === "boolean" ? metadata.localOnly : null;
  return buildHybridFeatureSnapshot(
    {
      taskType: options.taskType ?? context.taskType ?? null,
      repoIdentity: context.cwd,
      gatePresent,
      gateType,
      sensitivity: context.riskClass,
      localOnly,
      harnessId: executor,
      providerId,
      modelId,
      // Egress-политика отсутствует = fail-open (ограничений нет); при
      // заданном allowlist проверка хоста на этом слое неизвестна → null.
      egressAllowed: context.compiledPolicy.egress === null ? true : null,
      routedToCloud,
      ...(options.features ?? {}),
    },
    new Date(),
  );
}

export function writeGateOutcome(options: WriteGateOutcomeOptions): GateOutcomeRecord {
  const hashes = contextGateHashes(options.context, options.gate);
  const attempt = Math.max(1, Math.floor(options.attempt ?? 1));
  return recordGateOutcome({
    outcomeKey: `${options.runId}:${options.stepName}:${options.verdict}:${attempt}`,
    missionId: options.missionId ?? null,
    runId: options.runId,
    stepId: options.stepId ?? null,
    stepName: options.stepName,
    taskType: options.taskType ?? options.context.taskType ?? null,
    triggerKind: triggerKindFor(options.context),
    executor: options.executor ?? null,
    routeSource: options.routeSource ?? null,
    routeReason: options.routeReason ?? null,
    gateType: options.gateType ?? null,
    verdict: options.verdict,
    attemptsToPass: attempt,
    firstPass: options.firstPass ?? options.verdict === "pass",
    evidencePath: options.evidencePath ?? null,
    gateHash: hashes.gateHash,
    policyHash: hashes.policyHash,
    promptHash: hashes.promptHash,
    modelVersion: options.context.profile.model ?? null,
    tokens: options.tokens ?? null,
    costUsd: options.costUsd ?? null,
    // CR-33: происхождение для датасета пишется здесь же — один путь для
    // execution-шагов и registered-рекордера.
    promptSnapshot: promptSnapshotFor(options.context.prompt),
    evidenceSnapshot: readEvidenceSnapshot(options.evidencePath ?? null),
    // HYB-4.1: происхождение исхода — feature-snapshot на момент вердикта.
    featuresSnapshot: JSON.stringify(featureSnapshotForOutcome(options.context, options)),
  });
}

/**
 * EV-2.1: проверка реального переиспользования gate-passed примера в прогоне.
 * `usedKeys` должны быть ключами, реально переданными исполнителю шага.
 */
export function verifyExecutionExampleReuse(
  compiledContext: CompiledContext | undefined,
  usedKeys: readonly string[],
  runId: string | null = null,
): ReturnType<typeof verifyExampleReuse> {
  if (!compiledContext) {
    return { verified: false, reason: "no-examples", examples: [] };
  }
  return verifyExampleReuse(compiledContext, usedKeys, runId);
}

/** EV-2.2: результат сравнения вердиктов гейта ad-hoc и registered (§11.6). */
export interface GateOutcomeParity {
  same: boolean;
  differences: string[];
}

/**
 * EV-2.2: сравнивает вердикты по маршруту и содержимому гейта. Идентификаторы
 * запуска и trigger_kind намеренно исключены: origin входов честно различается.
 */
export function compareGateOutcomeParity(a: GateOutcomeRecord, b: GateOutcomeRecord): GateOutcomeParity {
  const differences: string[] = [];
  const scalar: [string, unknown, unknown][] = [
    ["verdict", a.verdict, b.verdict],
    ["gateHash", a.gateHash, b.gateHash],
    ["policyHash", a.policyHash, b.policyHash],
    ["promptHash", a.promptHash, b.promptHash],
    ["taskType", a.taskType, b.taskType],
    ["gateType", a.gateType, b.gateType],
    ["modelVersion", a.modelVersion, b.modelVersion],
    ["executor", a.executor, b.executor],
    ["routeSource", a.routeSource, b.routeSource],
    ["routeReason", a.routeReason, b.routeReason],
  ];
  for (const [field, left, right] of scalar) {
    if (left !== right) differences.push(`${field}: ${String(left)} != ${String(right)}`);
  }
  return { same: differences.length === 0, differences };
}

/** Один шаг плана с готовым маршрутом (AC-1.3: трассировка). */
export interface PlannedStep extends MissionStep {
  order: number;
  route: StepRoute;
  /**
   * PL-94: контекст, собранный из ledger после роутинга. Исполнителю передаётся
   * именно он, а не сырой `RunContext`; при эскалации пересобирается заново.
   */
  compiledContext?: CompiledContext;
  /** FAZA-A (QW-1): структурированный след решения о маршруте шага. */
  trace?: RoutingDecisionTrace & { routerV2?: Record<string, unknown> };
}

/** План исполнения: контекст + шаги + источник декомпозиции. */
export interface ExecutionPlan {
  context: RunContext;
  steps: PlannedStep[];
  source: PlanSource;
  ambiguousTaskTypes: string[];
  warnings: string[];
}

/** Опции построения плана. */
export interface BuildPlanOptions {
  maxSteps?: number;
  decomposer?: MissionDecomposer;
  thresholds?: CapabilityThresholds;
  /** PL-94: параметры компиляции контекста (кроме taskType/model — их даёт маршрут). */
  compileContext?: Omit<CompileContextOptions, "taskType" | "model">;
  /**
   * EV-2.3: capped explore-бюджет. По умолчанию включён для реальных планов;
   * `{ enabled: false }` сохраняет Legacy-поведение `explore` без исполнителя.
   */
  exploreBudget?: ExploreBudgetConfig;
  /**
   * TI-26: дедлайн-осведомлённый cloud-first. По умолчанию выключен;
   * включённый — локальный маршрут с ожидаемой длительностью выше
   * `deadlineMs` задачи сразу идёт в cloud (след причины — в trace).
   */
  deadlineAware?: boolean;
}

/**
 * EV-2.3: жёсткая граница бюджета уже на этапе исполнения. План мог быть
 * построен до расхода, поэтому лимит проверяется повторно перед executor'ом.
 */
function exploreBudgetBlockReason(route: StepRoute): string | null {
  if (!route.exploreBandit) return null;
  const budget = route.exploreBudget ?? normalizeExploreBudget({ enabled: true });
  const usage = getExploreUsage(route.taskType);
  const limit = Math.max(1, Math.min(budget.maxRuns, budget.windowRuns));
  if (usage.tokens >= budget.maxTokens) return "explore-token-budget-exhausted";
  if (budget.maxCostUsd !== null && getExploreCostUsageUsd(route.taskType) >= budget.maxCostUsd) {
    return "explore-cost-cap-exhausted";
  }
  if (usage.runs >= limit) return "explore-budget-exhausted";
  return null;
}

/** EV-2.3: списание расхода до запуска исполнителя (не после гейта). */
function consumeExploreBudgetForStep(step: PlannedStep, compiled?: CompiledContext): void {
  if (step.route.exploreBandit?.exploration === true) {
    consumeExploreUsage(step.route.taskType, compiled?.estimatedTokens ?? 0);
  }
}

function planStepsForContext(
  context: RunContext,
  options: BuildPlanOptions,
): Promise<{ steps: MissionStep[]; source: PlanSource; ambiguous: string[] }> {
  if (context.taskType) {
    return Promise.resolve({
      steps: [{ stepName: context.taskName, taskType: context.taskType }],
      source: "heuristic",
      ambiguous: [],
    });
  }
  return planMission(context.mission, {
    maxSteps: options.maxSteps,
    decomposer: options.decomposer,
  }).then((plan) => ({
    steps: plan.steps,
    source: plan.source,
    ambiguous: plan.ambiguousTaskTypes,
  }));
}

/**
 * TI-22/TI-23 (R5): always-on shadow-журналирование Router v2.
 *
 * След пишется НЕЗАВИСИМО от enforce-флага (иначе прод-выборка пуста), но
 * маршрут не меняется: `enforced` честно отражает флаг, а решение enforce
 * считается поверх реального предиктора (TI-23: прежде передавался stub
 * `{applies:false}` — предиктор в прод-следе никогда не применялся).
 * Статистика классов строится из ledger один раз на план; ошибка предиктора
 * не ломает план (predictorError в следе, stub-предсказание).
 */
interface RouterV2LedgerStats {
  stats: ReadonlyMap<string, HybridRouterV2ClassStats>;
  cloudMeanCostUsd: number | null;
  error: boolean;
}

function loadRouterV2LedgerStats(): RouterV2LedgerStats {
  try {
    const rows = listAllGateOutcomes();
    const records = buildLedgerRouterV2Records(rows);
    const samples = collectHybridRouterV2Samples(records);
    const stats = buildHybridRouterV2ClassStats(samples);
    const cloudCosts = records.flatMap((r) => (r.arm === "always-cloud" && r.costUsd !== null ? [r.costUsd] : []));
    return {
      stats,
      cloudMeanCostUsd: cloudCosts.length > 0 ? cloudCosts.reduce((sum, v) => sum + v, 0) / cloudCosts.length : null,
      error: false,
    };
  } catch {
    return { stats: new Map(), cloudMeanCostUsd: null, error: true };
  }
}

function routerV2TraceForStep(
  stepName: string,
  taskType: string,
  snapshot: HybridFeatureSnapshot,
  ledgerStats: RouterV2LedgerStats,
): Record<string, unknown> {
  const enforceEnabled = isHybridRouterV2EnforceEnabled();
  let policy: HybridPolicy;
  let policyError = false;
  try {
    policy = loadHybridPolicy() ?? DEFAULT_HYBRID_POLICY;
  } catch {
    policy = DEFAULT_HYBRID_POLICY;
    policyError = true;
  }
  const capability = getCapability(taskType);
  const digest = createHash("sha256").update(`${taskType}/${stepName}`).digest();
  const canarySlot = digest.readUInt32BE(0) / 0x1_0000_0000;
  let prediction: ReturnType<typeof predictHybridRouterV2> = {
    applies: false,
    pLocalFirstPass: null,
    baselineRate: null,
    adjustments: [],
    expectedFullCostUsd: null,
  };
  let predictorError = ledgerStats.error;
  if (!ledgerStats.error) {
    try {
      prediction = predictHybridRouterV2(
        { snapshot, taskClass: taskType },
        ledgerStats.stats,
        ledgerStats.cloudMeanCostUsd,
      );
    } catch {
      predictorError = true;
    }
  }
  const decision = decideHybridRouterV2Enforce({
    policy,
    gate: HYBRID_ROUTER_V2_CURRENT_GATE,
    prediction: {
      applies: prediction.applies,
      pLocalFirstPass: prediction.pLocalFirstPass,
      expectedFullCostUsd: prediction.expectedFullCostUsd,
    },
    taskClass: taskType,
    canarySlot,
    capability: capability
      ? { effectiveSuccessRate: capability.effectiveSuccessRate, runsTotal: capability.runsTotal }
      : null,
  });
  const vramModel = selectLocalModelByVram({
    freeVramMb: snapshot.freeVramMb,
    taskClass: taskType,
    smallModel: EXECUTOR_MODEL.local ?? "local",
    largeModel: "mimo-v2.6:9b",
  });
  const cacheAware = evaluateCacheAwareRouting({
    contextTokens: snapshot.budgeterContextTokens,
    providerCacheMark: snapshot.providerCacheMark,
  });
  return {
    mode: enforceEnabled ? "enforce" : "shadow",
    enforced: decision.enforced,
    gateOpen: decision.gateOpen,
    target: decision.target,
    canaryShare: decision.canaryShare,
    canaryCohort: decision.canaryCohort,
    rolledBack: decision.rolledBack,
    reasons: decision.reasons,
    prediction: {
      applies: prediction.applies,
      pLocalFirstPass: prediction.pLocalFirstPass,
      baselineRate: prediction.baselineRate,
      adjustments: prediction.adjustments,
      expectedFullCostUsd: prediction.expectedFullCostUsd,
    },
    predictorError,
    policyError,
    vramModel: { model: vramModel.model, reason: vramModel.reason, applies: vramModel.applies },
    cacheAware: {
      applies: cacheAware.applies,
      wouldRouteCloud: cacheAware.wouldRouteCloud,
      reasons: cacheAware.reasons,
    },
  };
}

function deadlineMsFromMetadata(metadata: Record<string, unknown> | undefined): number | null {
  const raw = metadata?.deadlineMs;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
}

/**
 * AC-1.3: строит план и маршрут каждого шага до первого исполнения.
 * Сам по себе план ничего не запускает — это и есть dry-run.
 */
export async function buildExecutionPlan(context: RunContext, options: BuildPlanOptions = {}): Promise<ExecutionPlan> {
  validateRunContext(context);
  const planned = await planStepsForContext(context, options);
  const warnings: string[] = [];
  const qualityGate =
    typeof context.metadata?.qualityGate === "string" && context.metadata.qualityGate.trim()
      ? context.metadata.qualityGate.trim()
      : null;
  const quarantined = qualityGate !== null && isGateQuarantined(qualityGate);
  if (quarantined) {
    warnings.push(`Гейт "${qualityGate}" в карантине: автоматический роутинг отключён.`);
  }
  const ledgerStats = loadRouterV2LedgerStats();
  // R5: persisted-конфиг маршрутизации (explore/abstain/deadline/cache/vram);
  // явные options вызывающего имеют приоритет над сохранённым конфигом.
  const routingConfig = getRoutingConfig();
  const effectiveExploreBudget = options.exploreBudget ?? routingConfig.exploreBudget;
  const effectiveDeadlineAware = options.deadlineAware ?? routingConfig.deadlineAware;
  const effectiveThresholds: CapabilityThresholds | undefined =
    options.thresholds !== undefined
      ? options.thresholds
      : routingConfig.uncertaintyAbstain
        ? {
            uncertaintyAbstain: true,
            ...(routingConfig.betaCiWidthMax !== null ? { betaCiWidthMax: routingConfig.betaCiWidthMax } : {}),
          }
        : undefined;
  const metadataFreeVram = (() => {
    const raw = context.metadata?.freeVramMb;
    return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
  })();
  let probedFreeVramMb: number | null = null;
  if (
    routingConfig.vramProbe &&
    metadataFreeVram === null &&
    planned.steps.some((step) => /patch|build/i.test(step.taskType))
  ) {
    try {
      const pressure = await preflightVramPressure();
      if (pressure.status !== "unknown") {
        const freeBytes = Math.max(0, pressure.availableBytes - pressure.totalBytes);
        probedFreeVramMb = Math.round((freeBytes / 1024 ** 2) * 100) / 100;
      }
    } catch {
      probedFreeVramMb = null;
    }
  }
  const effectiveFreeVramMb = metadataFreeVram ?? probedFreeVramMb;
  const metadataCacheMark = (() => {
    const raw = context.metadata?.providerCacheMark;
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  })();
  const effectiveCacheMark =
    metadataCacheMark ??
    routingConfig.providerCacheMark ??
    (process.env.AGENT_STEWARD_PROVIDER_CACHE_MARK?.trim() || null);
  // TI-29: денежный cap облачного расхода применяется и к прямому cloud-маршруту
  // (не только к эскалации). По умолчанию caps null — поведение не меняется.
  const spendCapConfig = getCloudSpendCapConfig();
  let planCloudCap: ReturnType<typeof evaluateCloudSpendCap> | null = null;
  if (spendCapConfig.weeklyUsdCap !== null || spendCapConfig.monthlyUsdCap !== null) {
    try {
      const spent = sumCloudSpendUsd(listAllGateOutcomes());
      planCloudCap = evaluateCloudSpendCap({
        config: spendCapConfig,
        spentWeekUsd: spent.spentWeekUsd,
        spentMonthUsd: spent.spentMonthUsd,
        knownWeek: spent.knownWeek,
        knownMonth: spent.knownMonth,
        unknownWeek: spent.unknownWeek,
        unknownMonth: spent.unknownMonth,
        totalWeek: spent.totalWeek,
        totalMonth: spent.totalMonth,
      });
    } catch {
      planCloudCap = null;
    }
  }
  // PROD-13: scoped USD-лимиты (task/workspace/taskClass) поверх global cap.
  // Приоритет task > workspace > taskClass > global; без лимитов — no-op.
  const scopedBudgetConfig = (() => {
    try {
      return getProviderBudgetsConfig();
    } catch {
      return { limits: [] };
    }
  })();
  let scopedLedgerRows: ReturnType<typeof enrichRowsWithRuns>["rows"] | null = null;
  if (scopedBudgetConfig.limits.length > 0) {
    try {
      scopedLedgerRows = enrichRowsWithRuns(listAllGateOutcomes(), listRuns(null, 10000)).rows;
    } catch {
      scopedLedgerRows = null;
    }
  }
  const scopedEvaluationFor = (identity: ProviderBudgetIdentity): ScopedBudgetEvaluation | null => {
    if (!scopedLedgerRows || scopedBudgetConfig.limits.length === 0) return null;
    try {
      const estimate = buildPreRunEstimate(scopedLedgerRows, identity);
      const estimatedCostUsd = estimate.intervalUsd?.p75 ?? estimate.intervalUsd?.median ?? 0;
      return evaluateScopedBudgets({
        config: scopedBudgetConfig,
        rows: scopedLedgerRows,
        identity,
        estimatedCostUsd,
      });
    } catch {
      return null;
    }
  };
  const steps = planned.steps.map((step, order) => {
    const baseRoute = routeStep(step.taskType, effectiveThresholds, {
      exploreBudget: effectiveExploreBudget,
    });
    // TI-26: дедлайн-осведомлённый cloud-first (opt-in). Оценка — по probe
    // снимка, иначе по среднему времени класса из capability-карты.
    let deadlineRoute = baseRoute;
    let deadlineDecision: ReturnType<typeof evaluateDeadlineAwareRouting> | null = null;
    if (effectiveDeadlineAware === true && !quarantined && baseRoute.target === "local") {
      const prelimSnapshot = buildHybridFeatureSnapshot(
        {
          taskType: step.taskType,
          repoIdentity: context.cwd,
          deadlineMs: deadlineMsFromMetadata(context.metadata),
        },
        new Date(),
      );
      const capabilityForDeadline = getCapability(step.taskType);
      deadlineDecision = evaluateDeadlineAwareRouting(
        prelimSnapshot,
        capabilityForDeadline && capabilityForDeadline.avgTimeMs > 0 ? capabilityForDeadline.avgTimeMs : null,
      );
      if (deadlineDecision.wouldCloudFirst) {
        const cloudRoute = routeForTarget(baseRoute, "cloud");
        deadlineRoute = { ...cloudRoute, reason: `deadline-aware-cloud-first:${deadlineDecision.reasons.join(",")}` };
      }
    }
    const scopedIdentity: ProviderBudgetIdentity = {
      taskName: context.taskName,
      stepName: step.stepName,
      taskClass: step.taskType,
      workspaceId: context.profile.workspaceId ?? null,
      repoHash: hashRepoIdentity(context.cwd),
    };
    const scopedEval: ScopedBudgetEvaluation | null =
      !quarantined && deadlineRoute.target === "cloud" ? scopedEvaluationFor(scopedIdentity) : null;
    const cappedRoute: StepRoute =
      !quarantined &&
      deadlineRoute.target === "cloud" &&
      (scopedEval?.holdCloud === true || planCloudCap?.holdCloud === true)
        ? {
            ...deadlineRoute,
            target: "review",
            executor: null,
            transport: null,
            // PROD-13: scoped-удержание приоритетнее global (task>workspace>class>global).
            reason:
              scopedEval?.holdCloud === true
                ? `provider-budget:${scopedEval.primaryReason ?? "cap-reached"}`
                : planCloudCap && planCloudCap.holdUnknown
                  ? `cloud-cost-unknown:${planCloudCap.unknownShare}`
                  : `cloud-spend-cap:${planCloudCap?.reasons.join(",")}`,
          }
        : deadlineRoute;
    const route: StepRoute = quarantined
      ? {
          ...cappedRoute,
          target: "review",
          executor: null,
          transport: null,
          reason: `gate-quarantined:${qualityGate}`,
        }
      : cappedRoute;
    if (route.target === "review" || route.target === "explore") {
      warnings.push(`Шаг "${step.stepName}" (${step.taskType}) не исполняется автоматически: ${route.reason}`);
    }
    const compiledContext = compileContextForRoute(route, {
      rootDir: context.cwd,
      ...(options.compileContext ?? {}),
    });
    const trace: PlannedStep["trace"] = buildDecisionTrace(route);
    const model = context.profile.model?.trim() || null;
    const slash = model ? model.indexOf("/") : -1;
    const snapshot = buildHybridFeatureSnapshot(
      {
        taskType: route.taskType,
        repoIdentity: context.cwd,
        gatePresent: qualityGate !== null,
        gateType: qualityGate,
        sensitivity: context.riskClass,
        harnessId: route.executor,
        providerId: slash > 0 && model ? model.slice(0, slash) : null,
        modelId: slash > 0 && model ? model.slice(slash + 1) : model,
        budgeterContextTokens: compiledContext.estimatedTokens > 0 ? compiledContext.estimatedTokens : null,
        deadlineMs: deadlineMsFromMetadata(context.metadata),
        freeVramMb: effectiveFreeVramMb,
        providerCacheMark: effectiveCacheMark,
      },
      new Date(),
    );
    trace.routerV2 = routerV2TraceForStep(step.stepName, route.taskType, snapshot, ledgerStats);
    if (planCloudCap && deadlineRoute.target === "cloud") {
      trace.routerV2.cloudSpendCap = {
        holdCloud: planCloudCap.holdCloud,
        holdUnknown: planCloudCap.holdUnknown,
        alert80: planCloudCap.alert80,
        alert100: planCloudCap.alert100,
        alertUnknown: planCloudCap.alertUnknown,
        spentWeekUsd: planCloudCap.spentWeekUsd,
        spentMonthUsd: planCloudCap.spentMonthUsd,
        weeklyCap: planCloudCap.weeklyCap,
        monthlyCap: planCloudCap.monthlyCap,
        unknownShare: planCloudCap.unknownShare,
        unknownShareMax: planCloudCap.unknownShareMax,
        knownWeek: planCloudCap.knownWeek,
        knownMonth: planCloudCap.knownMonth,
        unknownWeek: planCloudCap.unknownWeek,
        unknownMonth: planCloudCap.unknownMonth,
        totalWeek: planCloudCap.totalWeek,
        totalMonth: planCloudCap.totalMonth,
        reasons: planCloudCap.reasons,
      };
    }
    if (scopedEval && deadlineRoute.target === "cloud") {
      trace.routerV2.providerBudgets = {
        enabled: scopedEval.enabled,
        holdCloud: scopedEval.holdCloud,
        holdUnknown: scopedEval.holdUnknown,
        alert80: scopedEval.alert80,
        alert100: scopedEval.alert100,
        primaryReason: scopedEval.primaryReason,
        reasons: scopedEval.reasons,
        checks: scopedEval.checks,
      };
    }
    if (deadlineDecision) {
      trace.routerV2.deadlineAware = {
        applies: deadlineDecision.applies,
        wouldCloudFirst: deadlineDecision.wouldCloudFirst,
        expectedLocalMs: deadlineDecision.expectedLocalMs,
        deadlineMs: deadlineDecision.deadlineMs,
        reasons: deadlineDecision.reasons,
      };
    }
    return { ...step, order, route, compiledContext, trace };
  });
  return {
    context,
    steps,
    source: planned.source,
    ambiguousTaskTypes: planned.ambiguous,
    warnings,
  };
}

/** Человекочитаемая трассировка маршрута для dry-run и логов. */
export function describeExecutionPlan(plan: ExecutionPlan): string {
  const lines = [
    `План ${plan.context.origin}: ${plan.context.taskName} → ${plan.steps.length} шаг(ов), источник ${plan.source}`,
  ];
  for (const step of plan.steps) {
    const route = step.route;
    const target = route.executor ? `${route.executor}/${route.transport}` : route.target;
    lines.push(
      `  ${step.order + 1}. ${step.stepName} [${route.taskType}] → ${target} (${route.source}: ${route.reason})`,
    );
  }
  for (const warning of plan.warnings) lines.push(`  ! ${warning}`);
  return lines.join("\n");
}

/* ------------------------------------------------------------------------- *
 * ST-59: «последняя миля» — детерминированная подстановка артефактов и памяти
 * в промпт исполнителя. Модули run-artifact/cross-run-memory остаются чистыми;
 * execution.ts только связывает их с seam'ами и не сообщает выдуманный reuse.
 * ------------------------------------------------------------------------- */

/** Вход компиляции сквозного контекста (всё — явными данными). */
export interface FlywheelContextInput {
  /** ST-59.1: только gate-passed объективные артефакты предыдущих прогонов. */
  artifacts?: readonly RunArtifact[];
  /** ST-59.2: записи памяти; значения проходят проверку ST-46.3. */
  memory?: readonly CrossRunMemoryEntry[];
  /** ST-59.1: бюджет артефактов; `basePromptTokens` выставляется ядром. */
  artifactBudget?: ArtifactBudget;
  /** ST-59.2: TTL/вес/лимит записей памяти. */
  memoryOptions?: MemoryOptions;
}

/** Скомпилированный контекст «последней мили». */
export interface FlywheelContext {
  kind: "flywheel-context";
  /** Итоговый промпт: исходный +_memory_ + артефакты. */
  prompt: string;
  /** Дополнительные блоки отдельно (для трассировки/отладки). */
  blocks: string;
  artifact?: CompiledArtifactContext;
  memory?: MemoryContext;
  /** ST-46.3: отказ вставки опасной памяти, а не исключение. */
  safety?: MemorySafetyReport;
  /** Оценка всех добавленных токенов. */
  estimatedTokens: number;
}

/**
 * ST-59: собирает промпт в фиксированном порядке: исходный текст → блок памяти
 * → блок артефактов. Память компилируется первой, чтобы её токены вошли в
 * `basePromptTokens` artifact-бюджета; порядок детерминирован сортировкой внутри
 * самих компиляторов. Никакие данные не объявляются «использованными» здесь —
 * для этого нужен явный `verifyFlywheelReuse` с фактическими runId.
 */
export function compileFlywheelContext(basePrompt: string, input: FlywheelContextInput = {}): FlywheelContext {
  const memory = input.memory?.length ? compileMemoryContext(input.memory, input.memoryOptions) : undefined;
  const safety = input.memory?.length ? verifyMemoryInjectionSafety(input.memory) : undefined;
  // ST-46.3: при найденной инструкции/секрете блок памяти НЕ вставляется.
  const safeMemory = safety?.safe === false ? undefined : memory;
  const blocks: string[] = [];
  if (safeMemory) blocks.push(safeMemory.prompt);
  const baseForArtifacts = blocks.length ? `${basePrompt}\n\n${blocks.join("\n\n")}` : basePrompt;
  const artifact = input.artifacts?.length
    ? compileRunArtifactPrompt(baseForArtifacts, [...input.artifacts], {
        ...(input.artifactBudget ?? {}),
        basePromptTokens: Math.ceil(Buffer.byteLength(baseForArtifacts, "utf8") / 4),
      })
    : undefined;
  if (artifact && artifact.prompt !== baseForArtifacts) {
    blocks.push(artifact.prompt.slice(baseForArtifacts.length).replace(/^\n\n/, ""));
  }
  const joined = blocks.join("\n\n");
  return {
    kind: "flywheel-context",
    prompt: joined ? `${basePrompt}\n\n${joined}` : basePrompt,
    blocks: joined,
    ...(artifact ? { artifact } : {}),
    ...(safeMemory ? { memory: safeMemory } : {}),
    ...(safety ? { safety } : {}),
    estimatedTokens: (safeMemory?.estimatedTokens ?? 0) + (artifact?.estimatedTokens ?? 0),
  };
}

/**
 * ST-59.3: верификация сливается с реально переданными runId. Пустой список
 * честно даёт `not-reused`, а не « reused » по факту включения в промпт.
 */
export function verifyFlywheelReuse(
  flywheel: FlywheelContext,
  usedRunIds: readonly string[] = [],
): { artifact: ArtifactReuseReport; memorySafe: boolean } {
  const artifact = flywheel.artifact
    ? verifyRunArtifactReuse(flywheel.artifact, [...usedRunIds])
    : verifyRunArtifactReuse(
        {
          kind: "run-artifact-context",
          version: RUN_ARTIFACT_VERSION,
          format: RUN_ARTIFACT_CONTEXT_FORMAT,
          prompt: flywheel.prompt,
          included: [],
          skipped: [],
          estimatedTokens: 0,
          budgetTokens: 0,
          truncated: false,
        },
        [],
      );
  return { artifact, memorySafe: flywheel.safety?.safe !== false };
}

/** Вход исполнителя шага: всё, что нужно транспорту, без знания о ядре. */
export interface StepExecutionInput {
  step: PlannedStep;
  context: RunContext;
  /** Полный план — исполнителю может понадобиться предыдущий шаг. */
  plan: ExecutionPlan;
  /** PL-94: детерминированный контекст из ledger (может отсутствовать в старых планах). */
  compiledContext?: CompiledContext;
  /** EV-2.1: ключи примеров, реально переданные исполнителю. */
  reusedExampleKeys?: string[];
  /** EX-1.2: роль шага (worker → reviewer), назначенная execution loop. */
  agentRole?: AgentRole;
  /** EX-1.2: номер попытки исполнителя внутри шага. */
  attempt?: number;
  /** ST-41: проверенный артефакт handoff от предыдущего worker. */
  handoff?: CrewHandoffArtifact;
  /** ST-42.2: безопасный блок правки от предыдущей неудачной попытки. */
  correctionContext?: CorrectionContext;
  /**
   * ST-59: скомпилированный сквозной контекст. Исполнитель ОБЯЗАН взять
   * `flywheel.prompt` вместо `plan.context.prompt`, если поле присутствует.
   */
  flywheel?: FlywheelContext;
}

/** ST-121.1: расход одного шага/попытки, если исполнитель его сообщил. */
export interface StepUsage {
  tokens?: number;
  costUsd?: number;
}

/** Результат исполнителя шага. */
export interface StepExecutionResult {
  output?: unknown;
  /** Явная ошибка без исключения; ядро переведёт шаг в failed. */
  error?: string;
  /**
   * PL-62: код выхода процесса агента. Отделен от вердикта гейта: ненулевой
   * код сам по себе не означает провал, если qualityGate прошёл.
   */
  exitCode?: number;
  /**
   * ST-121.1: фактический расход шага. Исполнитель может не сообщать его —
   * тогда in-flight бюджет не видит этот шаг и срабатывает на следующем,
   * где расход появился. Значения складываются по всем шагам и попыткам.
   */
  usage?: StepUsage;
}

/**
 * AC-1.2: абстракция исполнителя. Ядро не знает, OpenCode это, локальная
 * модель или облачный API — только умеет ли исполнитель взять маршрут.
 */
export interface StepExecutor {
  readonly id: string;
  /**
   * HYB-2.4: объявленный harness исполнителя (opencode, claude-code, …,
   * generic-http). Только объявленное значение разрешает адаптер доставки
   * bundle; без него пометка режима не выдумывается.
   */
  readonly harnessId?: string;
  supports(route: StepRoute): boolean;
  execute(input: StepExecutionInput): Promise<StepExecutionResult> | StepExecutionResult;
  /**
   * PL-92: сериализуемый способ восстановить исполнителя после краша.
   * Без него `metadata.durableExecution` нельзя воссоздать в новом процессе.
   */
  readonly descriptor?: StepExecutorDescriptor;
}

/**
 * PL-92: как именно исполнялся шаг. Хранится в `runs.metadata_json`, чтобы
 * `resumeDurableRunExecution` мог поднять тот же транспорт без доступа к
 * исходному объекту `StepExecutor` (функции не сериализуются).
 */
export type StepExecutorDescriptor =
  | { kind: "opencode" }
  | {
      kind: "mission-wrapper";
      wrapperPath: string;
      cwd: string;
      timeoutSeconds: number;
      /**
       * ST-139.1 (WAVE-3c): маршрут, который обслуживает именно эта обёртка.
       * Старые дескрипторы без поля восстанавливаются прежним route-insensitive
       * исполнителем (resume-путь не эскалирует, см. WAVE-3c-report).
       */
      route?: "local" | "cloud";
      /** ST-139.1: модель, вшитая в обёртку; null — модель по умолчанию хоста. */
      model?: string | null;
    };

/** PL-92: самодостаточное описание для возобновления прерванного запуска. */
export interface DurableExecutionDescriptor {
  schema: 1;
  plan: ExecutionPlan;
  executor: StepExecutorDescriptor;
  evidencePath: string | null;
}

/** PL-92: выбирает первого исполнителя с сериализуемым дескриптором. */
export function durableExecutorDescriptor(executors: readonly StepExecutor[]): StepExecutorDescriptor | null {
  return executors.find((executor) => executor.descriptor)?.descriptor ?? null;
}

/** HTTP-/CLI-независимый исполнитель OpenCode: транспорт передаётся функцией. */
export interface OpenCodeInvocation {
  prompt: string;
  cwd: string;
  model: string | null;
  session: RunProfile["session"];
  sessionId: string | null;
  step: PlannedStep;
  context: RunContext;
  /** PL-94: хэш скомпилированного контекста для трассировки прогона. */
  contextHash?: string;
  /** EV-2.1: ключи gate-passed примеров, переданных исполнителю. */
  reusedExampleKeys?: string[];
  /** EX-1.2: роль и попытка передаются исполнителю как часть контракта шага. */
  agentRole?: AgentRole;
  attempt?: number;
  /** ST-41: handoff worker → reviewer, проверенный execution loop. */
  handoff?: CrewHandoffArtifact;
  /** ST-59: трассировка подставленных блоков в транспорте. */
  flywheel?: FlywheelContext;
}

export function createOpenCodeExecutor(invoke: (input: OpenCodeInvocation) => unknown, id = "opencode"): StepExecutor {
  return {
    id,
    descriptor: { kind: "opencode" },
    supports: (route) => route.executor !== null,
    async execute({ step, context, plan, compiledContext, reusedExampleKeys, agentRole, attempt, handoff, flywheel }) {
      const value = await invoke({
        prompt: flywheel?.prompt ?? plan.context.prompt,
        cwd: plan.context.cwd,
        model: plan.context.profile.model ?? null,
        session: plan.context.profile.session ?? "new",
        sessionId: plan.context.profile.sessionId ?? null,
        step,
        context,
        ...(compiledContext ? { contextHash: compiledContext.contextHash } : {}),
        ...(reusedExampleKeys ? { reusedExampleKeys } : {}),
        ...(agentRole ? { agentRole } : {}),
        ...(attempt === undefined ? {} : { attempt }),
        ...(handoff ? { handoff } : {}),
        ...(flywheel ? { flywheel } : {}),
      });
      // ST-121.1: транспорт может вернуть `{output, usage}` вместо голого
      // вывода. Старый контракт (строка/объект вывода) сохраняется.
      if (value && typeof value === "object" && "usage" in value) {
        const structured = value as { output?: unknown; usage?: StepUsage };
        return { output: structured.output, ...(structured.usage ? { usage: structured.usage } : {}) };
      }
      return { output: value };
    },
  };
}

/** Вердикт GATE после шага. */
export interface GateVerdict {
  ok: boolean;
  reason?: string;
  /** PL-93: явный вердикт ARCH-3.1; по умолчанию выводится из `ok`. */
  verdict?: EscalationVerdict;
}

export type Gate = (
  input: StepExecutionInput & { result: StepExecutionResult; attempt?: number },
) => GateVerdict | Promise<GateVerdict>;

/**
 * PL-102: гейт по факту выполнения шага для production-вызовов, у которых
 * quality gate — это команда обёртки, а не JavaScript-функция. Команда гейта
 * продолжает выполняться внутри обёртки на каждой попытке, а этот гейт
 * проверяет, что агент вернул результат без ошибки/ненулевого кода, и даёт
 * execution loop вердикт для retry/эскалации и capability map.
 */
export function agentResultGate({ result }: StepExecutionInput & { result: StepExecutionResult }): GateVerdict {
  if (typeof result.error === "string" && result.error.trim()) {
    return { ok: false, reason: result.error, verdict: "fail" };
  }
  if (typeof result.exitCode === "number" && result.exitCode !== 0) {
    return {
      ok: false,
      reason: `Код выхода агента ${result.exitCode}`,
      verdict: "fail",
    };
  }
  return { ok: true, verdict: "pass" };
}

/** Ошибка GATE: шаг выполнен, но результат не принят. */
export class GateRejectedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "GateRejectedError";
  }
}

/* ------------------------------------------------------------------------- *
 * PL-62: код выхода процесса агента ≠ результат Quality Gate.
 *
 * Обёртка раньше помечала задачу `error` («Код возврата 1»), хотя агент
 * завершил работу, и пропускала qualityGate/коммит только потому, что код
 * выхода процесса агента был ненулевым. Код выхода — это факт завершения
 * процесса, а не вердикт проверки. Решение принимается по гейту, а при
 * расхождении (exit != 0, gate=pass) причина кода фиксируется в логе и истории.
 * ------------------------------------------------------------------------- */

/** PL-62: вход решения о запуске qualityGate при ненулевом коде агента. */
export interface AgentExitGateInput {
  /** Код выхода процесса агента (например, `opencode run`). */
  readonly agentExitCode: number;
  /** Задан ли qualityGate у задачи. */
  readonly hasQualityGate: boolean;
  /** Есть ли признаки того, что агент реально выполнил работу (артефакты/вывод). */
  readonly workCompleted?: boolean;
  /** Куда писать диагностику (по умолчанию — `console.warn`). */
  readonly log?: (message: string) => void;
}

/**
 * PL-62: решает, нужно ли запускать qualityGate.
 *
 * Ненулевой код выхода сам по себе не отменяет гейт: если агент оставил
 * артефакты/вывод, гейт запускается и уже его вердикт определяет статус.
 * Гейт пропускается только при настоящей аварии до работы (нет вывода),
 * либо когда он не задан.
 */
export function shouldRunQualityGate(input: AgentExitGateInput): boolean {
  const workCompleted = input.workCompleted ?? true;
  const run = input.hasQualityGate && (input.agentExitCode === 0 || workCompleted === true);
  if (!run && input.hasQualityGate && input.agentExitCode !== 0) {
    (input.log ?? ((line) => console.warn(line)))(
      `[agent-steward] PL-62: qualityGate пропущен: код выхода ${input.agentExitCode} при отсутствии артефактов работы`,
    );
  }
  return run;
}

/** PL-62: итоговое решение по расхождению кода выхода агента и гейта. */
export interface AgentExitVerdict {
  /** Статус задачи с учётом вердикта гейта, а не только кода выхода. */
  readonly status: "success" | "error";
  /** Причина, которую нужно записать в историю/лог (null при чистом успехе). */
  readonly reason: string | null;
  /** Код выхода и гейт разошлись. */
  readonly diverged: boolean;
  /** qualityGate/afterScript должны быть запущены, даже если код ненулевой. */
  readonly runQualityGate: boolean;
  readonly runAfterScript: boolean;
  /** Диагностические строки с префиксом PL-62. */
  readonly logLines: readonly string[];
}

/** PL-62: вход {@link resolveAgentExitVerdict}. */
export interface AgentExitVerdictInput {
  /** Код выхода процесса агента. */
  readonly agentExitCode: number;
  /** Вердикт qualityGate: `true`/`false`, либо `null`, если гейта нет. */
  readonly gatePassed: boolean | null;
  /** Признак выполненной работы (артефакты/вывод). */
  readonly workCompleted?: boolean;
  /** Имя задачи для диагностики. */
  readonly taskName?: string;
  /** Куда писать диагностику (по умолчанию — `console.warn`). */
  readonly log?: (message: string) => void;
}

/**
 * PL-62: различает код выхода процесса агента и результат qualityGate.
 *
 * - gate=pass + exit!=0 → расхождение: статус `success`, после-runScript
 *   запускается, причина кода 1 логируется с префиксом PL-62;
 * - gate=fail → `error` (при exit=0 это тоже расхождение, в сторону гейта);
 * - гейта нет → статус определяется кодом выхода.
 */
export function resolveAgentExitVerdict(input: AgentExitVerdictInput): AgentExitVerdict {
  const workCompleted = input.workCompleted ?? true;
  const code = Number.isFinite(input.agentExitCode) ? Math.trunc(input.agentExitCode) : 1;
  const runQualityGate = shouldRunQualityGate({
    agentExitCode: code,
    hasQualityGate: input.gatePassed !== null,
    workCompleted,
    log: input.log,
  });
  const runAfterScript = true; // post-flight выполняется всегда, включая расхождения.
  const logLines: string[] = [];
  const emit = (line: string): void => {
    logLines.push(line);
    (input.log ?? ((message) => console.warn(message)))(line);
  };

  if (input.gatePassed === true) {
    if (code === 0) {
      return {
        status: "success",
        reason: null,
        diverged: false,
        runQualityGate,
        runAfterScript,
        logLines,
      };
    }
    const reason = `Код возврата ${code} при пройденном qualityGate (PL-62)`;
    emit(
      `[agent-steward] PL-62: расхождение: код выхода процесса агента ${code}, qualityGate=pass — ` +
        `задача '${input.taskName ?? ""}' считается успешной, причина кода зафиксирована`,
    );
    return {
      status: "success",
      reason,
      diverged: true,
      runQualityGate,
      runAfterScript,
      logLines,
    };
  }

  if (input.gatePassed === false) {
    const reason =
      code === 0
        ? "Quality Gate провален (PL-62: расхождение с кодом выхода 0)"
        : `Quality Gate провален (код возврата агента ${code})`;
    if (code === 0) {
      emit("[agent-steward] PL-62: расхождение: код выхода 0, qualityGate=fail — статус error по вердикту гейта");
    }
    return {
      status: "error",
      reason,
      diverged: code === 0,
      runQualityGate,
      runAfterScript,
      logLines,
    };
  }

  // Гейта нет: код выхода остаётся единственным источником статуса.
  if (code === 0) {
    return {
      status: "success",
      reason: null,
      diverged: false,
      runQualityGate,
      runAfterScript,
      logLines,
    };
  }
  const reason = `Код возврата ${code}`;
  emit(`[agent-steward] PL-62: qualityGate не задан, код выхода ${code} — статус error, причина зафиксирована`);
  return {
    status: "error",
    reason,
    diverged: false,
    runQualityGate,
    runAfterScript,
    logLines,
  };
}

/* ------------------------------------------------------------------------- *
 * PL-58: атрибуция файлов коммита (фактический diff задачи vs manifest)
 * ------------------------------------------------------------------------- */

/** Приводит путь из `git diff --name-only` / `-Files` к одному виду. */
function normalizeCommitPath(value: unknown): string {
  return (typeof value === "string" ? value : "").trim().replace(/^"|"$/g, "").replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * PL-58: парсит вывод `git diff --name-only` в нормализованный список путей
 * (без пустых строк и дублей, с прямыми слешами).
 */
export function commitFilesFromDiff(diffOutput: string): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const line of String(diffOutput ?? "").split(/\r?\n/)) {
    const file = normalizeCommitPath(line);
    if (file && !seen.has(file)) {
      seen.add(file);
      files.push(file);
    }
  }
  return files;
}

/** PL-58: результат сопоставления фактического diff задачи с её manifest. */
export interface CommitFileAttribution {
  /** Изменённые файлы из manifest — их задача вправе коммитить. */
  commitFiles: string[];
  /** Изменённые файлы вне manifest — чужие, от параллельных задач. */
  foreignFiles: string[];
}

/**
 * PL-58: вычисляет список файлов коммита из фактического diff задачи
 * (`git diff --name-only`) и отделяет чужие файлы, которых нет в manifest.
 */
export function commitFilesForTask(diffOutput: string, manifest: readonly string[]): CommitFileAttribution {
  const changed = commitFilesFromDiff(diffOutput);
  const allowed = new Set(manifest.map(normalizeCommitPath).filter(Boolean));
  return {
    commitFiles: changed.filter((file) => allowed.has(file)),
    foreignFiles: changed.filter((file) => !allowed.has(file)),
  };
}

/** Параметры qualityGate атрибуции коммита (PL-58). */
export interface CommitAttributionGateOptions {
  /** Manifest задачи — файлы, которые она вправе коммитить (`-Files`). */
  manifest: readonly string[];
  /**
   * Источник вывода `git diff --name-only`. Инъекция: ядро исполнения не
   * запускает процессы само — транспорт/процессы передаются снаружи.
   */
  diff: () => string | Promise<string>;
}

/**
 * PL-58: qualityGate, который отклоняет коммит с чужими файлами. Возвращает
 * `ok: false`, если фактический diff задачи содержит пути вне её manifest —
 * типичное следствие параллельных задач в одном worktree (ARCH-3 утащил
 * файлы ARCH-1/ARCH-2, а ARCH-1 остался почти пустым).
 */
export function createCommitAttributionGate(options: CommitAttributionGateOptions): Gate {
  return async () => {
    const attribution = commitFilesForTask(await options.diff(), options.manifest);
    if (attribution.foreignFiles.length > 0) {
      return {
        ok: false,
        reason: `PL-58: коммит содержит чужие файлы вне manifest: ${attribution.foreignFiles.join(", ")}`,
      };
    }
    return { ok: true };
  };
}

/* ------------------------------------------------------------------------- *
 * QW-6 (AU-1.2): chaos-хелперы намеренно падающего qualityGate. Мок-гейт
 * детерминированно возвращает fail-вердикт для chaos-программы; верификация
 * сверяет durable-состояние после kill/resume, а метрика recovery считается
 * по фазам программы (цель > 0.95 — сигнал, а не обещание по одной пробе).
 * ------------------------------------------------------------------------- */

export interface MockQualityGateFailureOptions {
  reason?: string;
  exitCode?: number;
}

/** AU-1.2: гейт, который всегда честно падает с заданной причиной. */
export function createMockQualityGateFailure(options: MockQualityGateFailureOptions = {}): Gate {
  const reason = options.reason?.trim() || "AU-1.2: намеренно падающий qualityGate (chaos-сценарий)";
  return async () => ({ ok: false, reason, verdict: "fail" });
}

/** Совместимое имя из матрицы доменов 1–9. */
export const mockQualityGateFailure = createMockQualityGateFailure;

export interface ChaosPhaseResult {
  id: string;
  ok: boolean;
  recovered?: boolean;
}

export interface ChaosRecoveryVerdict {
  ok: boolean;
  recoveryRate: number;
  totalPhases: number;
  passedPhases: number;
  recoveredPhases: number;
  reasons: string[];
}

/**
 * AU-1.2: `chaos_recovery_rate` — доля фаз, завершившихся с восстановлением.
 * Фаза считается восстановившейся, если прошла (`ok`) — включая честный
 * fail gate-сценария, где тест сам подтверждает корректное состояние.
 */
export function computeChaosRecoveryRate(phases: readonly ChaosPhaseResult[]): number {
  if (phases.length === 0) return 0;
  const recovered = phases.filter((phase) => phase.ok || phase.recovered === true).length;
  return Math.round((recovered / phases.length) * 10_000) / 10_000;
}

/** AU-1.2: верификация восстановления по наблюдаемым флагам состояния. */
export function verifyChaosRecovery(input: {
  phases: readonly ChaosPhaseResult[];
  integrityOk?: boolean;
  gateFailedHonestly?: boolean;
  completedStepsReplayed?: number;
  lingeringLeases?: number;
}): ChaosRecoveryVerdict {
  const reasons: string[] = [];
  if (!input.integrityOk) reasons.push("integrity_check не ok");
  if (input.gateFailedHonestly !== true) reasons.push("gate после resume не подтвердил честный fail");
  if ((input.completedStepsReplayed ?? 0) > 0)
    reasons.push(`завершённых шагов переиграно: ${input.completedStepsReplayed}`);
  if ((input.lingeringLeases ?? 0) > 0) reasons.push(`висят лизы после recovery: ${input.lingeringLeases}`);
  const passedPhases = input.phases.filter((phase) => phase.ok).length;
  return {
    ok: reasons.length === 0 && input.phases.length > 0,
    recoveryRate: computeChaosRecoveryRate(input.phases),
    totalPhases: input.phases.length,
    passedPhases,
    recoveredPhases: input.phases.filter((phase) => phase.ok || phase.recovered === true).length,
    reasons,
  };
}

/* ------------------------------------------------------------------------- *
 * PL-59: обязательный worktree-snapshot для задач с qualityGate.
 *
 * Раньше снимок дерева (PL-25) снимался обёрткой «тихо»: если каталог не был
 * git-репозиторием, не задавался workdir или не создавался файл снимка, в
 * курсе не оставался никто — в get_history просто висел
 * `preFlightStatus=skipped`. Теперь решение фиксируется структурой с ясной
 * причиной пропуска, причина логируется, а для qualityGate-задач с
 * guarded-путями снимок становится обязательным (fail-closed).
 * ------------------------------------------------------------------------- */

/** PL-59: решение о снимке рабочего дерева для задачи с qualityGate. */
export interface WorktreeSnapshotDecision {
  /** qualityGate + git-дерево с guarded-путями → снимок обязателен. */
  readonly required: boolean;
  /** Файл снимка создан. */
  readonly taken: boolean;
  /** Человекочитаемая причина пропуска; пустая, если снимок снят. */
  readonly skipReason: string;
  readonly guardedPaths: readonly string[];
  readonly workdir: string | null;
  readonly snapshotFile: string;
}

/** Параметры {@link decideWorktreeSnapshot}; `exists`/`log` — инъекции для тестов. */
export interface WorktreeSnapshotDecisionOptions {
  readonly taskName: string;
  readonly qualityGate?: string | null;
  readonly workdir?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  /** Явно заданные guarded-пути; по умолчанию из AGENT_STEWARD_GATE_GUARD_PATHS. */
  readonly guardedPaths?: readonly string[];
  readonly exists?: (file: string) => boolean;
  readonly log?: (message: string) => void;
}

/** Имя файла worktree-снимка рядом со snapshot'ом входов гейта. */
export function worktreeSnapshotFileFor(taskName: string): string {
  const gateFile = gateSnapshotPath(taskName);
  return path.join(path.dirname(gateFile), `${path.basename(gateFile, ".json")}.worktree.json`);
}

/**
 * PL-59: решает, нужен ли снимок дерева, и объясняет каждый пропуск.
 * Никаких процессов не запускается — только проверка путей и логирование.
 */
export function decideWorktreeSnapshot(options: WorktreeSnapshotDecisionOptions): WorktreeSnapshotDecision {
  const guardedPaths = [...(options.guardedPaths ?? worktreeGuardPaths(options.env))];
  const workdir = options.workdir?.trim() || null;
  const snapshotFile = worktreeSnapshotFileFor(options.taskName);
  const exists = options.exists ?? ((file: string) => fs.existsSync(file));
  const hasGate = Boolean(options.qualityGate?.trim());

  let required = false;
  let skipReason = "";
  if (!hasGate) {
    skipReason = "qualityGate не задан — worktree-snapshot не требуется";
  } else if (!workdir) {
    skipReason = "не задан workdir задачи — снимок дерева невозможен";
  } else if (!exists(path.join(workdir, ".git"))) {
    // PL-25: не-git каталоги не guarding — сравнивать не с чем.
    skipReason = "дерево не является git-репозиторием (PL-25: проверка отключена)";
  } else if (guardedPaths.length === 0) {
    skipReason = "не заданы guarded-пути — сравнивать нечего";
  } else {
    const present = guardedPaths.filter((item) => exists(path.join(workdir, item)));
    if (present.length === 0) {
      skipReason = `в дереве нет guarded-путей (${guardedPaths.join(", ")})`;
    } else {
      required = true;
      if (!exists(snapshotFile)) {
        skipReason = `обязательный worktree-snapshot отсутствует: ${snapshotFile}`;
      }
    }
  }

  const taken = required ? exists(snapshotFile) : false;
  const decision: WorktreeSnapshotDecision = {
    required,
    taken,
    skipReason: required && taken ? "" : skipReason,
    guardedPaths,
    workdir,
    snapshotFile,
  };
  options.log?.(
    `[agent-steward] PL-59: worktree-snapshot ${required ? "обязателен" : "пропущен"}: ` +
      (decision.skipReason || "снят"),
  );
  return decision;
}

/**
 * PL-59: fail-closed проверка перед прогоном qualityGate. Для задачи с
 * qualityGate и guarded-путями отсутствующий снимок — ошибка, а не тихий
 * `preFlightStatus=skipped`.
 */
export function enforceWorktreeSnapshot(decision: WorktreeSnapshotDecision): void {
  if (decision.required && !decision.taken) {
    throw new Error(
      `Quality Gate: обязательный worktree-snapshot отсутствует (${decision.snapshotFile}). ` +
        `guarded-пути: ${decision.guardedPaths.join(", ")}. Причина: ${decision.skipReason}`,
    );
  }
}

/** Результат выполнения одного шага. */
export interface ExecutedStep {
  stepName: string;
  taskType: string;
  target: StepRoute["target"];
  status: "passed" | "failed" | "skipped";
  attempt: number;
  output?: unknown;
  error?: string;
  /** EX-1.2: роль, с которой шаг ушёл исполнителю. */
  role?: AgentRole;
  /** EX-1.2: число попыток исполнителя (journal-attempt — отдельно). */
  agentAttempts?: number;
  /** EX-1.2: разбор причины последней ошибки, даже если повтор не производился. */
  postmortem?: Postmortem;
  /** ST-42.1: формализованный постмортем со ссылкой на артефакт прогона. */
  postMortemArtifact?: FormalPostmortem;
  /** ST-41: ключ принятого handoff, если шаг работал как reviewer. */
  handoffKey?: string;
  /** ST-129.16: ступень деградации и счётчик переходов. */
  degradationRung?: DegradationRung;
  degradationAttempts?: number;
  degradationTrigger?: DegradationTrigger;
  /** ST-129.13: формат и результат diff-first контракта. */
  patchFormat?: PatchFormat;
  patchApplied?: boolean;
  patchStatus?: PatchApplyStatus;
  patchErrors?: string[];
}

/** ARCH-7.2: параметры гейта ручных одобрений. */
export interface ApprovalGateOptions {
  /** Стабильный ключ запроса (иначе вычисляется из контекста). */
  approvalKey?: string;
  /** Ссылка на будущий запуск в аудите одобрений. */
  runRef?: string;
  /** Кто инициировал запрос. */
  actor?: string;
  /** Причина запроса. */
  reason?: string;
  /** ST-120.2: куда отправить запрос; `telegram` добавляет кнопки Approve/Reject. */
  channel?: "telegram" | "dashboard";
  /** ST-120.2: текст диффа/патча для сообщения. */
  diff?: string | null;
  /** ST-120.2: false — не включать дифф в сообщение. */
  includeDiff?: boolean;
  /** QW-3: срок ожидания решения в секундах. */
  timeoutSeconds?: number | null;
  /** QW-3: `reject` — автоотклонить по истечении timeoutSeconds. */
  onTimeout?: "wait" | "reject";
}

/** Результат выполнения плана. */
export interface ExecutionResult {
  /** null, если запуск не создан (ARCH-7.2: нет одобрения, A-2.2: mismatch). */
  runId: string | null;
  status: "passed" | "failed" | "awaiting_approval" | "rejected" | "blocked";
  steps: ExecutedStep[];
  error: string | null;
  plan: ExecutionPlan;
  /** A-2.2: вердикт профилей задачи и запуска (всегда содержит env). */
  environment?: EnvironmentVerdict;
  /** A-3.1: зарегистрированные артефакты запуска. */
  artifacts?: RunArtifactRecord[];
  /** ARCH-4: результаты саг отложенных эффектов по шагам. */
  effects?: EffectSagaResult[];
  /** ARCH-7.2: состояние очереди одобрений, если класс риска её требует. */
  approval?: ApprovalRecord;
  /** PL-59: решение о worktree-snapshot (только для registered + qualityGate). */
  snapshot?: WorktreeSnapshotDecision;
  /** ST-59: контекст «последней мили», переданный исполнителям шагов. */
  flywheel?: FlywheelContext;
  /** ST-121.1: решение, которым прогон был остановлен посреди работы. */
  budget?: InflightBudgetDecision;
}

/** ST-121.1: накопленный расход текущего прогона. */
export interface RunUsage {
  tokens: number;
  costUsd: number;
}

/**
 * ST-121.1: монитор бюджета начатого прогона.
 *
 * `evaluate` вызывается execution loop до первого шага и после каждого шага.
 * Решение принимает вызывающий (он владеет настройками и историей), поэтому
 * ядро остаётся независимым от БД. `onExceeded` — точка доставки алерта
 * (дашборд/Telegram/аудит); его ошибки не должны ломать остановку.
 */
export interface InflightBudgetMonitor {
  evaluate: (usage: RunUsage) => InflightBudgetDecision;
  onExceeded?: (decision: InflightBudgetDecision) => void;
}

/**
 * PL-93: включение flake-aware retry и таблицы переходов эскалации.
 * По умолчанию выключено, чтобы не менять существующие прогоны с одним
 * исполнителем: старый контракт `gate: {ok, reason}` сохраняется.
 */
export interface ExecutionEscalationOptions {
  enabled?: boolean;
  /** Сколько автоматических переходов допустимо (1..MAX_ESCALATION_STEPS). */
  maxEscalations?: number;
  /**
   * ST-129.16: перед облаком пройти локальные ступени
   * local-full → local-readonly → local-narrow. По умолчанию выключено,
   * чтобы старые прогоны сохраняли поведение local → cloud.
   */
  degradation?: {
    enabled?: boolean;
    /** Максимум переходов по лестнице; по умолчанию 3. */
    maxAttempts?: number;
  };
  /**
   * ST-143.3: approval-гейт ТОЛЬКО облачной ступени эскалации (шаг на cloud
   * не запускается без статуса approved; аудит
   * `execution.escalation.approval_blocked`). Whole-run гейт
   * `ExecutePlanOptions.approval` не затрагивает; без этого поля эскалация
   * мгновенная, как раньше.
   */
  approval?: ApprovalGateOptions;
}

/**
 * EX-1.2: политики мульти-агентной оркестрации из `agents.ts` внутри loop.
 * Роли назначаются по умолчанию (только метаданные, поведение не меняют).
 * Повтор исполнителя включается явным `retry.maxAttempts > 1`: по умолчанию
 * одна попытка, поэтому существующие прогоны остаются детерминированными.
 */
export interface AgentPolicies {
  roles?: boolean;
  retry?: { enabled?: boolean; maxAttempts?: number };
}

/** Опции исполнения. */
export interface ExecutePlanOptions {
  /** Исполнители в порядке приоритета. */
  executors: StepExecutor[];
  gate?: Gate;
  /** Останавливаться на первой ошибке (по умолчанию true). */
  stopOnError?: boolean;
  /** Дополнительные метаданные запуска. */
  metadata?: Record<string, unknown>;
  /** ARCH-1.3: путь к логу/артефакту — provenance для gate_outcomes. */
  evidencePath?: string | null;
  /**
   * ARCH-4.1/4.2: отложенные внешние эффекты. Объявляются ДО гейта,
   * исполняются только после вердикта pass; при отказе одного эффекта
   * уже применённые обратимые эффекты откатываются (saga).
   */
  effects?: readonly EffectIntent[];
  /** Эффекты конкретных шагов (имеют приоритет над общими `effects`). */
  effectsByStep?: Readonly<Record<string, readonly EffectIntent[]>>;
  /**
   * ARCH-7.2: явный запрос ручного одобрения для R2/R3. Без этого поля
   * execution loop работает как раньше, даже если класс риска требует
   * одобрения для привилегированных операций.
   */
  approval?: ApprovalGateOptions;
  /** PL-93: retry гейта и эскалация local → cloud → review. */
  escalation?: ExecutionEscalationOptions;
  /**
   * A-3.1: отчёты/coverage запуска как пары «путь → содержимое». Реальные
   * файлы не читаются: регистратор чистит пути, считает SHA-256 и размер.
   */
  artifacts?: ArtifactEntries;
  /** EX-1.2: роли и self-correcting retry в самом execution loop. */
  agentPolicies?: AgentPolicies;
  /**
   * ST-42.3: бюджетный гейт, который перепроверяется перед КАЖДЫМ повтором.
   * Если не задан, используется повторная проверка explore-бюджета шага.
   */
  retryBudgetGate?: () => { allowed: boolean; reason?: string };
  /**
   * ST-59: вход «последней мили». Компилируется один раз до цикла, поэтому
   * все шаги видят одинаковый детерминированный блок. Без поля поведение
   * полностью совпадает со старым путём.
   */
  flywheelInput?: FlywheelContextInput;
  /**
   * ST-121.1: kill посреди прогона при превышении дневного/недельного $-лимита
   * или токен-бюджета задачи. Проверяется до первого шага и после каждого.
   * Без поля поведение не меняется.
   */
  inflightBudget?: InflightBudgetMonitor;
  /**
   * ST-129.13: opt-in diff-first контракт для локального исполнителя.
   * Требует escalation-путь; без enabled поведение не меняется.
   */
  patchContract?: PatchContractRunOptions;
}

function pickExecutor(step: PlannedStep, executors: StepExecutor[]): StepExecutor | undefined {
  return executors.find((executor) => executor.supports(step.route));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** ST-121.1: безопасно складывает расход шага в накопитель прогона. */
function accumulateStepUsage(target: RunUsage, usage: StepUsage | undefined): void {
  if (!usage) return;
  const tokens = Number(usage.tokens);
  const costUsd = Number(usage.costUsd);
  if (Number.isFinite(tokens) && tokens > 0) target.tokens += tokens;
  if (Number.isFinite(costUsd) && costUsd > 0) target.costUsd += costUsd;
}

/* ------------------------------------------------------------------------- *
 * PL-93:retry вердикта гейта и таблица переходов эскалации в execution loop.
 * ------------------------------------------------------------------------- */

function gateTargetForRoute(route: StepRoute): GateTarget {
  if (route.target === "cloud") return "cloud";
  if (route.target === "review" || route.target === "explore") return "review";
  return "local";
}

function routeForTarget(route: StepRoute, target: GateTarget): StepRoute {
  if (target === "local") {
    return { ...route, target: "local", executor: "local", transport: "direct" };
  }
  if (target === "cloud") {
    return { ...route, target: "cloud", executor: "cloud", transport: "cloud" };
  }
  return { ...route, target: "review", executor: null, transport: null };
}

/** Ключ гейта для capability_map: явный qualityGate, иначе имя шага. */
function gateKeyFor(plan: ExecutionPlan, step: PlannedStep): string {
  const qualityGate = plan.context.metadata?.qualityGate;
  return typeof qualityGate === "string" && qualityGate.trim() ? qualityGate.trim() : step.stepName;
}

/** PL-93 / ST-121.2: вердикт гейта обучает capability_map и обновляет карантин. */
function recordCapabilityGateVerdict(
  runId: string,
  step: PlannedStep,
  plan: ExecutionPlan,
  outcome: EscalationOutcome,
  attempt: number,
  usage: RunUsage,
): CapabilityLearningDecision | null {
  const reasons = outcome.reasons.filter((reason) => reason.length > 0).join("; ");
  const stable = outcome.verdict === "pass" || outcome.verdict === "fail";
  // ST-121.2: сначала считаем решение CapabilityRouter.learn по ещё
  // НЕ обновлённой карте; recordGateVerdict ниже запишет тот же исход в ledger
  // и в capability_map, поэтому persist:false здесь обязателен (нет двойного счёта).
  const learning = stable
    ? capabilityRouterLearn(
        {
          ...(plan.context.profile.model ? { model: plan.context.profile.model } : {}),
          taskType: step.route.taskType,
          passed: outcome.verdict === "pass",
          attempts: outcome.attemptsToPass,
          firstPass: outcome.verdict === "pass" && outcome.firstPass,
        },
        { persist: false },
      )
    : null;
  recordGateVerdict({
    outcomeKey: `esc:${runId}:${step.stepName}:${attempt}`,
    taskType: step.route.taskType,
    gateKey: gateKeyFor(plan, step),
    verdict: outcome.verdict,
    attemptsToPass: outcome.attemptsToPass,
    firstPass: outcome.firstPass,
    runId,
    stepName: step.stepName,
    gateType: gateKeyFor(plan, step),
    // B-1: экономика пишется в тот же ledger-ряд, что и вердикт гейта.
    tokens: usage.tokens,
    costUsd: usage.costUsd,
    ...(reasons ? { reason: reasons } : {}),
  });
  // TI-24: фактический USD explore-шага — в недельную книгу денежного потолка.
  // Учёт best-effort: вердикт уже записан, его сбой не должен ломать прогон.
  if (
    step.route.exploreBandit?.exploration === true &&
    typeof usage.costUsd === "number" &&
    Number.isFinite(usage.costUsd)
  ) {
    try {
      addExploreCostUsage(step.route.taskType, Math.max(0, usage.costUsd));
    } catch {
      // best-effort учёт TI-24: ledger уже содержит costUsd строки выше.
    }
  }
  return learning;
}

interface EscalatedStepExecution {
  output: unknown;
  executorId: string;
  target: GateTarget;
  outcome: EscalationOutcome;
  escalations: number;
  /** ST-121.1: суммарный расход всех попыток шага. */
  usage: RunUsage;
  /** ST-129.16: текущая/последняя ступень деградации. */
  degradationRung?: DegradationRung;
  degradationAttempts?: number;
  degradationTrigger?: DegradationTrigger;
  /** ST-129.13: итог diff-first контракта. */
  patchFormat?: PatchFormat;
  patchApplied?: boolean;
  patchStatus?: PatchApplyStatus;
  patchErrors?: string[];
}

/**
 * Исполняет шаг с ARCH-3.1 retry гейта и ARCH-3 таблицей переходов.
 * Повтор гейта не перезапускает агента; эскалация меняет маршрут и, если для
 * нового уровня есть исполнитель, перезапускает шаг один раз.
 */
async function executeStepWithEscalation(
  runId: string,
  step: PlannedStep,
  plan: ExecutionPlan,
  options: ExecutePlanOptions,
  pick: (route: StepRoute) => StepExecutor | undefined,
  onOutcome: (outcome: EscalationOutcome) => void,
  agentRole?: AgentRole,
  handoff?: CrewHandoffArtifact,
  flywheel?: FlywheelContext,
  onUsage?: (usage: StepUsage) => void,
): Promise<EscalatedStepExecution> {
  const maxEscalations = Math.max(
    1,
    Math.min(MAX_ESCALATION_STEPS, Math.floor(options.escalation?.maxEscalations ?? MAX_ESCALATION_STEPS)),
  );
  let target = gateTargetForRoute(step.route);
  let escalations = 0;
  let compiledContext = step.compiledContext;
  // HYB-2.3: per-step hybrid preset (null вне hybrid — прежнее поведение).
  const hybridStepPreset = resolveHybridStepPreset({
    hybrid: options.metadata?.hybrid === true,
    taskType: step.route.taskType,
  });
  const hybridEnabled = hybridStepPreset !== null;
  const degradationEnabled = hybridDegradationEnabled({
    hybrid: hybridEnabled,
    escalationEnabled: options.escalation?.enabled === true,
    degradationEnabled: options.escalation?.degradation?.enabled === true,
  });
  const maxDegradationAttempts = Math.max(
    1,
    Math.min(10, Math.floor(options.escalation?.degradation?.maxAttempts ?? 3)),
  );
  let degradationRung: DegradationRung | null = degradationEnabled ? rungForRouteTarget(step.route.target) : null;
  let degradationAttempts = 0;
  let degradationTrigger: DegradationTrigger | undefined;
  let degradationInstruction = "";
  // ST-121.1: расход копится даже если попытка закончилась исключением —
  // callback вызывается сразу после ответа исполнителя.
  const usage: RunUsage = { tokens: 0, costUsd: 0 };
  // ST-129.5: пак провала передаётся следующей ступени и не теряется между
  // попытками; сбрасывается только вместе с завершением шага.
  let escalationPackText = "";
  // HYB-2.2: сводка эскалируемых попыток шага для bundle v2 (fix-not-redo).
  const escalationAttempts: HybridPriorAttemptSummaryInput[] = [];
  // ST-129.13: локальная модель сначала отдаёт патч, плагин применяет его сам.
  const patchEnabled = options.patchContract?.enabled === true;
  const patchRepairLimit = Math.max(0, Math.min(3, Math.floor(options.patchContract?.repairRetry ?? 1)));
  let patchRepairAttempts = 0;
  let patchRepairPrompt = "";
  let patchResult: PatchApplyResult | null = null;

  for (;;) {
    const route = routeForTarget(step.route, target);
    const patchActive = patchEnabled && route.target === "local";
    if (!patchActive) patchResult = null;
    // PL-94: эскалация меняет модель/окно — контекст пересобирается из ledger,
    // а не переиспользуется. Это тот же путь, что и в router/dispatch.ts.
    if ((escalations > 0 || degradationAttempts > 0) && compiledContext) {
      compiledContext = recompileContextForRouteEscalation(compiledContext, {
        rootDir: plan.context.cwd,
        taskType: route.taskType,
        model: route.executor ? EXECUTOR_MODEL[route.executor] : compiledContext.model,
      }).context;
    }
    // ST-129.5: на эскалированной ступени промпт дополняется контекст-паком,
    // чтобы облачная модель не начинала с повторной диагностики.
    // ST-129.16: ступень local-readonly/local-narrow добавляет свой контракт.
    // ST-129.13: локальная модель получает контракт PATCH/EDIT_OPS и repair.
    const promptPrefix = [
      patchActive ? patchRepairPrompt || buildPatchContractInstruction() : "",
      degradationInstruction,
      hybridStepPreset?.instruction ?? "",
      escalationPackText,
    ]
      .filter((part): part is string => part.length > 0)
      .join("\n\n---\n\n");
    const attemptPlan = promptPrefix
      ? { ...plan, context: { ...plan.context, prompt: `${promptPrefix}\n\n---\n\n${plan.context.prompt}` } }
      : plan;
    const effectiveStep: PlannedStep = { ...step, route, compiledContext };
    const executor = route.executor === null ? undefined : pick(route);
    if (!executor) {
      throw new Error(
        `Нет исполнителя для маршрута ${route.executor ?? "review"}/${String(route.transport)} после эскалации на ${target}`,
      );
    }
    const blocked = exploreBudgetBlockReason(route);
    if (blocked !== null) {
      throw new Error(`EV-2.3: explore-бюджет исчерпан (${blocked}) для ${route.taskType}.`);
    }
    consumeExploreBudgetForStep(effectiveStep, compiledContext);
    const invalidBefore = degradationEnabled ? toolCallInvalidStats().total : 0;
    const result = await executor.execute({
      step: effectiveStep,
      context: attemptPlan.context,
      plan: attemptPlan,
      compiledContext,
      reusedExampleKeys: compiledContext?.examples.map((example) => example.outcomeKey) ?? [],
      ...(agentRole ? { agentRole } : {}),
      ...(handoff ? { handoff } : {}),
      ...(flywheel ? { flywheel } : {}),
    });
    accumulateStepUsage(usage, result.usage);
    if (result.usage) onUsage?.(result.usage);
    assertNoRoleOverride(agentRole ?? "worker", result.output);
    // ST-129.13: патч применяется до гейта. Невалидный дифф не трогает FS;
    // одна попытка repair, затем шаг падает с понятной причиной.
    let patchFailure: string | undefined;
    if (patchActive && !result.error) {
      patchResult = await applyPatchContractFromText(patchOutputText(result.output), {
        cwd: plan.context.cwd,
        writeScope: plan.context.compiledPolicy.writeScope,
        allowOutside: options.patchContract?.allowOutside,
        maxFiles: options.patchContract?.maxFiles,
        maxBytes: options.patchContract?.maxBytes,
      });
      if (patchResult.status === "rejected" && patchRepairAttempts < patchRepairLimit) {
        patchRepairAttempts += 1;
        patchRepairPrompt = patchResult.repairPrompt ?? buildPatchRepairPrompt(patchResult);
        recordAudit({
          action: "execution.patch.repair",
          targetType: "run",
          target: runId,
          actor: "execution-loop",
          source: "executeStepWithEscalation",
          details: {
            step: step.stepName,
            attempt: patchRepairAttempts,
            errors: patchResult.errors,
          },
        });
        continue;
      }
      if (patchResult.status === "rejected" || patchResult.status === "partial") {
        patchFailure = formatPatchResult(patchResult);
      }
      if (patchResult.status !== "no_patch") {
        recordAudit({
          action: `execution.patch.${patchResult.status}`,
          targetType: "run",
          target: runId,
          actor: "execution-loop",
          source: "executeStepWithEscalation",
          details: {
            step: step.stepName,
            format: patchResult.format,
            files: patchResult.files,
            errors: patchResult.errors,
          },
        });
      }
    }
    const agentExitCode = typeof result.exitCode === "number" ? result.exitCode : result.error ? 1 : 0;
    const workCompleted = result.output !== undefined;
    let gateResult: EscalationGateResult;
    let outcome: EscalationOutcome;

    if (options.gate && shouldRunQualityGate({ agentExitCode, hasQualityGate: true, workCompleted })) {
      outcome = await runGateWithRetry(async (attempt) => {
        const verdict = await options.gate!({
          step: effectiveStep,
          context: attemptPlan.context,
          plan: attemptPlan,
          compiledContext,
          result,
          attempt,
        });
        return {
          passed: verdict.ok,
          ...(verdict.reason ? { reason: verdict.reason } : {}),
          verdict: verdict.verdict ?? (verdict.ok ? "pass" : "fail"),
        } satisfies EscalationGateResult;
      });
      gateResult = {
        passed: outcome.passed,
        ...(outcome.reasons.length > 0 ? { reason: outcome.reasons.join("; ") } : {}),
        verdict: outcome.verdict,
      };
    } else {
      const decision = resolveAgentExitVerdict({
        agentExitCode,
        gatePassed: null,
        workCompleted,
        taskName: plan.context.taskName,
      });
      if (decision.status === "error") {
        throw new Error(result.error ?? decision.reason ?? "Код возврата агента");
      }
      outcome = {
        verdict: "pass",
        passed: true,
        attempts: 1,
        attemptsToPass: 1,
        firstPass: true,
        retried: false,
        reasons: [],
      };
      gateResult = { passed: true, verdict: "pass" };
    }

    // ST-129.13: невалидный/частичный патч не может пройти гейт, даже если
    // сам исполнитель вернул exit code 0.
    if (patchFailure) {
      gateResult = { passed: false, verdict: "fail", reason: patchFailure };
      outcome = { ...outcome, passed: false, verdict: "fail", reasons: [patchFailure] };
    }

    const learningDecision = recordCapabilityGateVerdict(runId, step, plan, outcome, escalations + 1, usage);
    onOutcome(outcome);

    if (!gateResult.passed) {
      // ST-129.16: перед облаком пробуем сузить контракт. Лестница работает
      // только для стабильного `fail`: flake/infra — шум, смена ступени его
      // не лечит (ARCH-3.2).
      if (
        degradationEnabled &&
        degradationRung !== null &&
        gateResult.verdict !== "flake" &&
        gateResult.verdict !== "infra_fail"
      ) {
        const trigger = classifyDegradationTrigger({
          error: result.error,
          gateReason: gateResult.reason,
          toolCallInvalidDelta: toolCallInvalidStats().total - invalidBefore,
        });
        const ladder = nextDegradationRung(degradationRung, trigger, {
          attempts: degradationAttempts,
          maxAttempts: maxDegradationAttempts,
        });
        recordAudit({
          action:
            ladder.action === "retry-local"
              ? "execution.degradation.retry_local"
              : ladder.action === "escalate-cloud"
                ? "execution.degradation.escalate_cloud"
                : "execution.degradation.stop",
          targetType: "run",
          target: runId,
          actor: "execution-loop",
          source: "executeStepWithEscalation",
          details: {
            step: step.stepName,
            ...degradationHistoryFields(ladder),
            reason: ladder.reason,
          },
        });
        degradationTrigger = trigger;
        if (ladder.action === "retry-local" && ladder.next) {
          degradationRung = ladder.next;
          degradationAttempts = ladder.attempts;
          degradationInstruction = ladder.instruction;
          continue;
        }
        if (ladder.action === "escalate-cloud" && ladder.next) {
          degradationRung = ladder.next;
          degradationAttempts = ladder.attempts;
          degradationInstruction = ladder.instruction;
        }
      }
      const decision = escalateAfterGate(target, gateResult);
      // ST-121.2: эскалация только там, где локальная модель статистически не
      // тянет, либо в explore-режиме с неисчерпанным бюджетом.
      // ST-138.1 (WAVE-3b): infra-триггер лестницы или провал hard-гейта —
      // learning не ветирует эскалацию; он ограничивает только explore и
      // первый выбор маршрута. До фикса надёжный `local` молча блокировал
      // эскалацию после stall (F1 WAVE-3a: прогоны 1233/1234).
      const infraTrigger =
        degradationTrigger === "stall" ||
        degradationTrigger === "ctx_overflow" ||
        degradationTrigger === "toolCallInvalid";
      const hardEscalation = infraTrigger || gateResult.verdict === "fail";
      const rawLearningAllows = escalationAllowedByLearning(
        learningDecision,
        getExploreUsage(step.route.taskType),
        step.route.exploreBudget ?? { enabled: true },
      );
      const learningAllows = escalationAllowedByLearning(
        learningDecision,
        getExploreUsage(step.route.taskType),
        step.route.exploreBudget ?? { enabled: true },
        { force: hardEscalation },
      );
      const canEscalate =
        learningAllows &&
        (decision.action === "escalate-cloud" || decision.action === "escalate-review") &&
        escalations < maxEscalations &&
        decision.next !== target;
      const nextExecutor = canEscalate ? pick(routeForTarget(step.route, decision.next)) : undefined;
      // ST-138.1: решение фиксируется в аудит ДО любого throw ниже — ступени
      // и причина эскалации (включая вето/override) сохраняются всегда.
      // ST-139.1: executorId/nextExecutorId — доказательство route-sensitive
      // исполнения: на ступени cloud исполнитель обязан измениться.
      recordAudit({
        action: "execution.escalation.decision",
        targetType: "run",
        target: runId,
        actor: "execution-loop",
        source: "executeStepWithEscalation",
        details: {
          step: step.stepName,
          from: target,
          to: decision.next,
          action: decision.action,
          decisionReason: decision.reason,
          gateVerdict: gateResult.verdict,
          degradationTrigger: degradationTrigger ?? null,
          learningTarget: learningDecision?.target ?? null,
          learningSource: learningDecision?.source ?? null,
          learningAllows: rawLearningAllows,
          hardOverride: hardEscalation && !rawLearningAllows,
          escalations,
          maxEscalations,
          executorId: executor.id,
          nextExecutorId: nextExecutor?.id ?? null,
        },
      });
      // PL-102: обёртка миссии поддерживает и local, и cloud маршрут одним и
      // тем же исполнителем. Повторно дёргать его под другим target — это
      // дублирование дорогого прогона без смены модели/возможностей.
      if (nextExecutor?.id === executor.id) {
        throw new Error(
          `GATE: ${gateResult.reason ?? "шаг отклонён гейтом"} ` +
            `(PL-102: эскалация на ${decision.next} не выполнена — исполнитель ` +
            `"${executor.id}" не меняется при смене маршрута; нужен отдельный executor для cloud)`,
        );
      }
      // ST-139.1 (WAVE-3c п.1): cloud-ступень — только в рамках бюджета.
      // Монитор (если задан вызывающим; миссия строит его из tokenBudget)
      // проверяется ДО смены target: превышение фиксируется аудитом и
      // эскалация честно завершается, а не запускает дорогой cloud-прогон.
      if (canEscalate && nextExecutor && decision.next === "cloud" && options.inflightBudget) {
        const budgetDecision = options.inflightBudget.evaluate(usage);
        if (!budgetDecision.allowed) {
          recordAudit({
            action: "execution.escalation.budget_blocked",
            targetType: "run",
            target: runId,
            actor: "execution-loop",
            source: "executeStepWithEscalation",
            details: {
              step: step.stepName,
              from: target,
              to: decision.next,
              reason: budgetDecision.reason,
              limit: budgetDecision.limit,
              used: budgetDecision.used,
              tokens: usage.tokens,
              costUsd: usage.costUsd,
              executorId: executor.id,
              nextExecutorId: nextExecutor.id,
            },
          });
          throw new Error(
            `GATE: ${gateResult.reason ?? "шаг отклонён гейтом"} ` +
              `(ST-139.1: эскалация на cloud заблокирована бюджетом: ${budgetDecision.message})`,
          );
        }
      }
      // TI-29 (R5): денежный cap облачного расхода (задаёт владелец). При
      // достижении cap облачная нога удерживается; алерты 80%/100% — в audit.
      if (canEscalate && nextExecutor && decision.next === "cloud") {
        const spendCap = getCloudSpendCapConfig();
        if (spendCap.weeklyUsdCap !== null || spendCap.monthlyUsdCap !== null) {
          const spent = sumCloudSpendUsd(listAllGateOutcomes());
          const capEvaluation = evaluateCloudSpendCap({
            config: spendCap,
            spentWeekUsd: spent.spentWeekUsd,
            spentMonthUsd: spent.spentMonthUsd,
            knownWeek: spent.knownWeek,
            knownMonth: spent.knownMonth,
            unknownWeek: spent.unknownWeek,
            unknownMonth: spent.unknownMonth,
            totalWeek: spent.totalWeek,
            totalMonth: spent.totalMonth,
          });
          if (capEvaluation.holdCloud || capEvaluation.alert80 || capEvaluation.alertUnknown) {
            recordAudit({
              action: capEvaluation.holdUnknown
                ? "execution.escalation.cloud_cost_unknown_blocked"
                : capEvaluation.holdCloud
                  ? "execution.escalation.cloud_spend_cap_blocked"
                  : "execution.escalation.cloud_spend_cap_alert",
              targetType: "run",
              target: runId,
              actor: "execution-loop",
              source: "executeStepWithEscalation",
              details: {
                step: step.stepName,
                from: target,
                to: decision.next,
                spentWeekUsd: capEvaluation.spentWeekUsd,
                spentMonthUsd: capEvaluation.spentMonthUsd,
                weeklyCap: capEvaluation.weeklyCap,
                monthlyCap: capEvaluation.monthlyCap,
                alert80: capEvaluation.alert80,
                alert100: capEvaluation.alert100,
                alertUnknown: capEvaluation.alertUnknown,
                unknownShare: capEvaluation.unknownShare,
                unknownShareMax: capEvaluation.unknownShareMax,
                unknownWeek: capEvaluation.unknownWeek,
                unknownMonth: capEvaluation.unknownMonth,
                totalWeek: capEvaluation.totalWeek,
                totalMonth: capEvaluation.totalMonth,
                reasons: capEvaluation.reasons,
                nextExecutorId: nextExecutor.id,
              },
            });
            // TI-29/PROD-20: уведомляем о 80%/100% или неизвестной стоимости
            // (дедуп 24ч, fail-open).
            void import("../notifications.js")
              .then((mod) => mod.notifyCloudSpendCap(capEvaluation))
              .catch(() => undefined);
          }
          if (capEvaluation.holdUnknown) {
            throw new Error(
              `GATE: ${gateResult.reason ?? "шаг отклонён гейтом"} ` +
                `(PROD-20: эскалация на cloud удержана: неизвестная стоимость ${capEvaluation.unknownWeek}/${capEvaluation.totalWeek} за неделю и ${capEvaluation.unknownMonth}/${capEvaluation.totalMonth} за месяц, доля ${capEvaluation.unknownShare} > ${capEvaluation.unknownShareMax})`,
            );
          }
          if (capEvaluation.holdCloud) {
            throw new Error(
              `GATE: ${gateResult.reason ?? "шаг отклонён гейтом"} ` +
                `(TI-29: эскалация на cloud удерживается денежным cap: неделя ${capEvaluation.spentWeekUsd}/${capEvaluation.weeklyCap} USD, месяц ${capEvaluation.spentMonthUsd}/${capEvaluation.monthlyCap} USD)`,
            );
          }
        }
      }
      // PROD-13: scoped USD-лимиты поверх global cap (приоритет выше global).
      if (canEscalate && nextExecutor && decision.next === "cloud") {
        const scopedConfigEsc = (() => {
          try {
            return getProviderBudgetsConfig();
          } catch {
            return { limits: [] };
          }
        })();
        if (scopedConfigEsc.limits.length > 0) {
          try {
            const enrichedEsc = enrichRowsWithRuns(listAllGateOutcomes(), listRuns(null, 10000)).rows;
            const identityEsc: ProviderBudgetIdentity = {
              taskName: plan.context.taskName,
              stepName: step.stepName,
              taskClass: step.route.taskType,
              workspaceId: plan.context.profile.workspaceId ?? null,
              repoHash: hashRepoIdentity(plan.context.cwd),
            };
            const estimateEsc = buildPreRunEstimate(enrichedEsc, identityEsc);
            const scopedEvalEsc = evaluateScopedBudgets({
              config: scopedConfigEsc,
              rows: enrichedEsc,
              identity: identityEsc,
              estimatedCostUsd: estimateEsc.intervalUsd?.p75 ?? estimateEsc.intervalUsd?.median ?? 0,
            });
            if (scopedEvalEsc.holdCloud || scopedEvalEsc.alert80) {
              recordAudit({
                action: scopedEvalEsc.holdCloud
                  ? "execution.escalation.provider_budget_blocked"
                  : "execution.escalation.provider_budget_alert",
                targetType: "run",
                target: runId,
                actor: "execution-loop",
                source: "executeStepWithEscalation",
                details: {
                  step: step.stepName,
                  from: target,
                  to: decision.next,
                  primaryReason: scopedEvalEsc.primaryReason,
                  reasons: scopedEvalEsc.reasons,
                  checks: scopedEvalEsc.checks,
                  nextExecutorId: nextExecutor.id,
                },
              });
              void import("../notifications.js")
                .then((mod) => mod.notifyProviderBudget(scopedEvalEsc))
                .catch(() => undefined);
            }
            if (scopedEvalEsc.holdCloud) {
              const first = scopedEvalEsc.checks.find((c) => c.hold || c.holdUnknown);
              throw new Error(
                `GATE: ${gateResult.reason ?? "шаг отклонён гейтом"} ` +
                  `(PROD-13: эскалация на cloud удержана scoped USD-бюджетом ${scopedEvalEsc.primaryReason ?? "cap-reached"}: ` +
                  `${first ? `${first.totalUsd}/${first.usdCap} USD (${first.scope} ${first.key})` : ""})`,
              );
            }
          } catch (err) {
            if (err instanceof Error && err.message.startsWith("GATE:")) throw err;
            // Fail-soft: ошибка scoped-оценки не ломает эскалацию без лимитов.
          }
        }
      }
      // ST-143.3: approval-гейт облачной ступени (зеркало budget_blocked выше,
      // но решение запрашивается у человека/канала, а не считается локально).
      // Pending/rejected → шаг падает GATE-ошибкой, облачный исполнитель не
      // вызывается (0 платных запусков); approved → переход как обычно.
      if (canEscalate && nextExecutor && decision.next === "cloud" && options.escalation?.approval) {
        const escApproval = options.escalation.approval;
        const requestId =
          escApproval.approvalKey ?? escalationApprovalKeyFor(plan.context, step.stepName, target, decision.next);
        const record = requestApproval({
          requestId,
          taskName: plan.context.taskName,
          riskClass: plan.context.riskClass,
          runRef: escApproval.runRef ?? String(runId),
          reason: escApproval.reason ?? `ST-143.3: облачная эскалация шага "${step.stepName}" (${target} → cloud)`,
          actor: escApproval.actor ?? "execution-loop",
          source: "executeStepWithEscalation",
          timeoutSeconds: escApproval.timeoutSeconds ?? null,
          onTimeout: escApproval.onTimeout ?? null,
          diff: escApproval.diff ?? null,
        });
        if (record.status !== "approved") {
          recordAudit({
            action: "execution.escalation.approval_blocked",
            targetType: "run",
            target: runId,
            actor: "execution-loop",
            source: "executeStepWithEscalation",
            details: {
              step: step.stepName,
              from: target,
              to: decision.next,
              approvalId: requestId,
              status: record.status,
              channel: escApproval.channel ?? "dashboard",
              nextExecutorId: nextExecutor.id,
            },
          });
          if (record.status === "pending" && escApproval.channel === "telegram") {
            void import("../notifications.js")
              .then((mod) =>
                mod.notifyApprovalRequested({
                  approval: record,
                  plan,
                  diff: escApproval.diff ?? null,
                  includeDiff: escApproval.includeDiff !== false,
                }),
              )
              .catch((err: unknown) => {
                const text = err instanceof Error ? err.message : String(err);
                console.error(`[agent-steward] Не удалось отправить запрос одобрения: ${text}`);
              });
          }
          throw new Error(
            `GATE: ${gateResult.reason ?? "шаг отклонён гейтом"} ` +
              `(ST-143.3: эскалация на cloud заблокирована approval: ${record.status}, запрос ${requestId})`,
          );
        }
      }
      if (nextExecutor && decision.next !== "review") {
        // ST-129.5 + HYB-2.2: собираем bundle v2 до перехода, чтобы следующая
        // ступень получила факты провала и починила артефакт локальной попытки
        // (fix-not-redo), а не повторяла решение задачи с нуля.
        let stdoutText = "";
        try {
          stdoutText =
            typeof result.output === "string"
              ? result.output
              : result.output === undefined
                ? ""
                : JSON.stringify(result.output);
        } catch {
          stdoutText = String(result.output);
        }
        const gateCommand =
          typeof plan.context.metadata?.qualityGate === "string" ? plan.context.metadata.qualityGate : null;
        escalationAttempts.push({
          attemptIndex: escalationAttempts.length + 1,
          verdict: gateResult.verdict ?? null,
          gatePassed: false,
          error: gateResult.reason ?? null,
          durationMs: null,
        });
        const pack = buildHybridEscalationBundle({
          taskName: plan.context.taskName,
          stepName: step.stepName,
          target: `${target} → ${decision.next}`,
          gateCommand,
          gateExitCode: agentExitCode,
          stdout: stdoutText,
          stderr: result.error ?? "",
          error: gateResult.reason,
          prompt: plan.context.prompt,
          cwd: plan.context.cwd,
          // WriteScopePolicy — корни границы, а не список путей: отдаём бандлу корни.
          writeScope: plan.context.compiledPolicy.writeScope
            ? [plan.context.compiledPolicy.writeScope.allowedRoot, ...plan.context.compiledPolicy.writeScope.extraRoots]
            : undefined,
          priorAttempts: [...escalationAttempts],
          constraints: [
            "Fix-not-redo (HYB-2.2): правь существующий артефакт локальной попытки (diff и логи в пакете), не пере-решай задачу с нуля.",
            ...(gateCommand ? [`После облачной ступени тот же gate перепроверяется: ${gateCommand}`] : []),
          ],
          escalationReason: classifyEscalationReason({
            gatePassed: false,
            agentExitCode,
            gateExitCode: null,
            stdout: stdoutText,
            stderr: result.error ?? "",
            hint: gateResult.verdict === "flake" ? "flake" : null,
          }),
        });
        // HYB-2.4: адаптер доставки по объявленному harnessId следующего
        // исполнителя; без объявления или с неизвестным id текст не меняется
        // и режим в audit не выдумывается.
        const declaredHarnessId = typeof nextExecutor.harnessId === "string" ? nextExecutor.harnessId : null;
        const forHarness =
          declaredHarnessId !== null && isHybridBundleHarnessId(declaredHarnessId)
            ? buildHybridBundleForHarness(pack, declaredHarnessId)
            : null;
        const packText = forHarness ? forHarness.text : pack.text;
        escalationPackText = packText;
        const packDir = options.evidencePath
          ? path.dirname(options.evidencePath)
          : path.join(plan.context.cwd, ".agent-steward", "escalation");
        let packFile: string | null = null;
        try {
          packFile = writeEscalationContextPack(
            packDir,
            forHarness ? { ...pack, text: packText } : pack,
            safePackFileName(step.stepName, escalations + 1),
          );
        } catch {
          packFile = null;
        }
        recordAudit({
          action: "execution.escalation.context_pack",
          targetType: "run",
          target: runId,
          actor: "execution-loop",
          source: "executeStepWithEscalation",
          details: {
            step: step.stepName,
            from: target,
            to: decision.next,
            sections: pack.sections.map((section) => section.name),
            totalBytes: pack.totalBytes,
            truncated: pack.truncated,
            path: packFile,
            // HYB-2.2: bundle v2 в audit (версия, причина, маски, fix-not-redo).
            bundleVersion: pack.bundleVersion,
            escalationReason: pack.audit.reason,
            masks: pack.audit.masks,
            fixNotRedo: true,
            // HYB-2.4: режим доставки для объявленного harness (null — не объявлен).
            bundleHarnessId: declaredHarnessId,
            bundleMode: forHarness ? forHarness.audit.mode : null,
            degradeToPrompt: forHarness ? forHarness.audit.degradeToPrompt : false,
          },
        });
        target = decision.next;
        escalations += 1;
        continue;
      }
      const reason = gateResult.reason ?? "GATE отклонил результат шага";
      throw new Error(`GATE: ${reason} (${decision.action}/${decision.reason})`);
    }

    return {
      output: result.output,
      executorId: executor.id,
      target,
      outcome,
      escalations,
      usage,
      ...(degradationRung ? { degradationRung } : {}),
      ...(degradationAttempts > 0 ? { degradationAttempts } : {}),
      ...(degradationTrigger ? { degradationTrigger } : {}),
      ...(patchResult
        ? {
            ...(patchResult.format ? { patchFormat: patchResult.format } : {}),
            patchApplied: patchResult.status === "applied",
            patchStatus: patchResult.status,
            ...(patchResult.errors.length > 0 ? { patchErrors: patchResult.errors } : {}),
          }
        : {}),
    };
  }
}

/**
 * AC-1.4: единое исполнение плана для зарегистрированной и ad-hoc миссии.
 *
 * Создаёт запуск в ledger, для каждого шага фиксирует running/passed/failed,
 * применяет GATE и завершает запуск. Шаги `review`/`explore` пропускаются:
 * их нельзя исполнить автоматически.
 */
export async function executeExecutionPlan(plan: ExecutionPlan, options: ExecutePlanOptions): Promise<ExecutionResult> {
  validateRunContext(plan.context);

  // A-2.2: профиль задачи обязан совпадать с профилем запуска. Вердикт с обоими
  // env-профилями пишется в аудит и возвращается вызывающему; запись запуска не
  // создаётся и ни один executor не вызывается.
  const environmentVerdict = checkEnvironmentCompatibility(plan.context.taskEnvironment, plan.context.environment);
  if (!environmentVerdict.ok) {
    recordAudit({
      action: "execution.environment.mismatch",
      targetType: "run",
      target: plan.context.taskName,
      actor: "execution-loop",
      source: "executeExecutionPlan",
      details: {
        reason: environmentVerdict.reason,
        taskEnvironment: environmentVerdict.taskEnvironment,
        runEnvironment: environmentVerdict.runEnvironment,
        env: environmentVerdict.env,
      },
    });
    return {
      runId: null,
      status: "blocked",
      steps: [],
      error: environmentVerdict.reason,
      plan,
      environment: environmentVerdict,
    };
  }

  // PL-59: зарегистрированная задача с qualityGate обязана снимать снимок
  // дерева, если в нём есть guarded-пути. Причину пропуска логируем, а
  // обязательный, но отсутствующий снимок отклоняем до создания запуска.
  let snapshotDecision: WorktreeSnapshotDecision | undefined;
  const planGate = plan.context.metadata?.qualityGate;
  if (plan.context.origin === "registered" && typeof planGate === "string") {
    snapshotDecision = decideWorktreeSnapshot({
      taskName: plan.context.taskName,
      qualityGate: planGate,
      workdir: plan.context.cwd,
      log: (message) => console.warn(message),
    });
    enforceWorktreeSnapshot(snapshotDecision);
  }

  // ARCH-7.2: гейт одобрений — ДО createRun и до применения любых эффектов.
  // Гейт включается только при явном запросе (`options.approval`):
  // обычные ad-hoc/registered прогоны с hybrid-политикой (класс R2) не должны
  // внезапно требовать ручного одобрения. При отсутствии approve run не
  // создаётся, эффекты не объявляются и не применяются, а статус/аудит
  // показывают ожидание (или отказ).
  let approval: ApprovalRecord | null = null;
  // PL-92/PL-103: дескриптор нужен и здесь (отложенный план одобрения), и ниже
  // при создании run. Функции исполнителя не сериализуются, поэтому сохраняем
  // только описание транспорта.
  const durableDescriptor = durableExecutorDescriptor(options.executors);
  if (options.approval && requiresApproval(plan.context.riskClass)) {
    const requestId = approvalKeyFor(plan.context, options);
    const runRef = options.approval?.runRef ?? requestId;
    approval = requestApproval({
      requestId,
      taskName: plan.context.taskName,
      riskClass: plan.context.riskClass,
      runRef,
      reason: options.approval?.reason ?? null,
      actor: options.approval?.actor ?? "system",
      source: "execution-loop",
      timeoutSeconds: options.approval?.timeoutSeconds ?? null,
      onTimeout: options.approval?.onTimeout ?? null,
      diff: options.approval?.diff ?? null,
    });
    if (approval.status !== "approved") {
      // PL-103: сохраняем план, чтобы approve через RPC/GUI мог доиграть его.
      // Эффекты не сериализуются — для таких планов остаётся ручной перезапуск
      // исходным вызывающим кодом (факт сообщается ответом decide_approval).
      if (
        approval.status === "pending" &&
        durableDescriptor &&
        !options.effects?.length &&
        !(options.effectsByStep && Object.keys(options.effectsByStep).length)
      ) {
        recordApprovalPendingExecution(requestId, {
          schema: 1,
          plan,
          executor: durableDescriptor,
          evidencePath: options.evidencePath ?? null,
          approval: {
            approvalKey: options.approval?.approvalKey,
            runRef,
            reason: options.approval?.reason,
            actor: options.approval?.actor,
          },
          ...(options.escalation ? { escalation: options.escalation } : {}),
        });
      }
      const status = approval.status === "rejected" ? "rejected" : "awaiting_approval";
      const message =
        approval.status === "rejected"
          ? `Запуск "${plan.context.taskName}" отклонён (${requestId})`
          : `Запуск "${plan.context.taskName}" ожидает ручного одобрения (${requestId})`;
      recordApprovalGateBlock({
        requestId,
        taskName: plan.context.taskName,
        riskClass: plan.context.riskClass,
        runRef,
        reason: approval.reason,
        status: approval.status === "rejected" ? "rejected" : "pending",
        actor: options.approval?.actor ?? "system",
        source: "execution-loop",
      });
      // ST-120.2: для telegram-канала отправляем дифф и кнопки Approve/Reject.
      // Ленивый import разрывает цикл execution → notifications → telegram →
      // run-panel-api → execution; ошибка доставки не ломает гейт.
      if (approval.status === "pending" && options.approval?.channel === "telegram") {
        const notifyInput = {
          approval,
          plan,
          diff: options.approval.diff ?? null,
          includeDiff: options.approval.includeDiff !== false,
        };
        void import("../notifications.js")
          .then((mod) => mod.notifyApprovalRequested(notifyInput))
          .catch((err: unknown) => {
            const text = err instanceof Error ? err.message : String(err);
            console.error(`[agent-steward] Не удалось отправить запрос одобрения: ${text}`);
          });
      }
      return {
        runId: null,
        status,
        steps: [],
        error: message,
        plan,
        approval,
        ...(snapshotDecision ? { snapshot: snapshotDecision } : {}),
      };
    }
  }

  // PL-92: дескриптор уже вычислен до гейта и сохраняется в metadata run.
  // A-3.1: артефакты регистрируются один раз — чистая функция без чтения часов.
  const artifacts = registerRunArtifacts(options.artifacts ?? {});

  // ST-59: «последняя миля» компилируется один раз до цикла. Окно берём из
  // самого широкого скомпилированного шага; явный contextWindow в бюджете
  // имеет приоритет. Без flywheelInput путь остаётся прежним.
  const flywheel = options.flywheelInput
    ? compileFlywheelContext(plan.context.prompt, {
        ...options.flywheelInput,
        artifactBudget: {
          contextWindow: Math.max(1, ...plan.steps.map((step) => step.compiledContext?.contextWindow ?? 0)),
          ...(options.flywheelInput.artifactBudget ?? {}),
        },
      })
    : undefined;

  const run = createRun({
    taskName: plan.context.taskName,
    steps: plan.steps.map((step) => ({
      stepName: step.stepName,
      // FAZA-A (QW-1): решение и объяснение маршрута — в run_steps.metadata_json.
      ...(step.trace ? { metadata: step.trace } : {}),
    })),
    metadata: {
      origin: plan.context.origin,
      trigger: plan.context.trigger,
      planSource: plan.source,
      routes: plan.steps.map((step) => ({
        stepName: step.stepName,
        taskType: step.route.taskType,
        target: step.route.target,
        transport: step.route.transport,
        executor: step.route.executor,
        source: step.route.source,
        reason: step.route.reason,
        routingReason: step.trace?.routingReason ?? null,
      })),
      ...(plan.context.metadata ?? {}),
      ...(options.metadata ?? {}),
      ...(options.agentPolicies ? { agentPolicies: options.agentPolicies } : {}),
      ...(approval ? { approvalRequestId: approval.requestId, approvalRunRef: approval.runRef } : {}),
      ...(durableDescriptor
        ? {
            durableExecution: {
              schema: 1,
              plan,
              executor: durableDescriptor,
              evidencePath: options.evidencePath ?? null,
            } satisfies DurableExecutionDescriptor,
          }
        : {}),
      // A-2.2/A-3.1: env и детерминированный список артефактов — в записи запуска.
      environment: {
        task: environmentVerdict.taskEnvironment,
        run: environmentVerdict.runEnvironment,
        verdict: environmentVerdict.ok,
      },
      artifacts,
      ...(flywheel
        ? {
            flywheel: {
              includedRunIds: flywheel.artifact?.included.map((item) => item.runId) ?? [],
              skipped: flywheel.artifact?.skipped ?? [],
              memoryKeys: flywheel.memory?.entries.map((entry) => `${entry.scope}/${entry.key}`) ?? [],
              memorySafe: flywheel.safety?.safe ?? true,
              estimatedTokens: flywheel.estimatedTokens,
            },
          }
        : {}),
    },
  });
  startRun(run.id);

  const executed: ExecutedStep[] = [];
  const sagaResults: EffectSagaResult[] = [];
  let firstError: string | null = null;
  // ST-121.1: накопленный расход прогона и причина остановки по бюджету.
  const runUsage: RunUsage = { tokens: 0, costUsd: 0 };
  let inflightStop: InflightBudgetDecision | null = null;
  const checkInflightBudget = (): InflightBudgetDecision | null => {
    if (!options.inflightBudget || inflightStop) return inflightStop;
    const decision = options.inflightBudget.evaluate(runUsage);
    if (decision.allowed) return null;
    inflightStop = decision;
    firstError = firstError ?? decision.message;
    try {
      options.inflightBudget.onExceeded?.(decision);
    } catch (error) {
      console.error(`[agent-steward] ST-121.1: алерт о бюджете не доставлен: ${errorMessage(error)}`);
    }
    recordAudit({
      action: "execution.budget.killed",
      targetType: "run",
      target: run.id,
      actor: "execution-loop",
      source: "executeExecutionPlan",
      details: {
        reason: decision.reason,
        period: decision.period ?? null,
        limit: decision.limit,
        used: decision.used,
        tokens: runUsage.tokens,
        costUsd: runUsage.costUsd,
      },
    });
    return decision;
  };
  const stopOnError = options.stopOnError !== false;
  // EX-1.2: роль предыдущего шага — детерминированное чередование worker → reviewer.
  let previousRole: AgentRole | null = null;
  // ST-41: артефакт последнего успешного worker-шага и его identity.
  let workerHandoff: CrewHandoffArtifact | null = null;
  let workerHandoffExpected: { stepName: string; attempt: number } | null = null;

  for (const step of plan.steps) {
    // ST-121.1: проверка бюджета до шага — расход предыдущих шагов уже учтён.
    const budgetStop = checkInflightBudget();
    if (budgetStop) {
      const record = getStep(run.id, step.stepName);
      if (record) finishStep(record.id, "skipped", { error: budgetStop.message });
      executed.push({
        stepName: step.stepName,
        taskType: step.route.taskType,
        target: step.route.target,
        status: "skipped",
        attempt: record?.attempt ?? 0,
        error: budgetStop.message,
      });
      continue;
    }
    const executor = step.route.executor === null ? undefined : pickExecutor(step, options.executors);

    // review/explore, исчерпанный бюджет или нет транспорта — шаг не исполняется.
    const budgetBlockedReason = exploreBudgetBlockReason(step.route);
    if (!executor || budgetBlockedReason !== null) {
      const record = getStep(run.id, step.stepName);
      const reason =
        budgetBlockedReason !== null
          ? `explore-бюджет исчерпан: ${budgetBlockedReason}`
          : step.route.executor === null
            ? `маршрут ${step.route.target}: ${step.route.reason}`
            : `нет исполнителя для маршрута ${step.route.executor}/${String(step.route.transport)}`;
      if (record) {
        finishStep(record.id, "skipped", { error: reason });
      }
      executed.push({
        stepName: step.stepName,
        taskType: step.route.taskType,
        target: step.route.target,
        status: "skipped",
        attempt: record?.attempt ?? 0,
        error: reason,
      });
      continue;
    }

    // ARCH-4.1: намерения пишутся в ledger gate_outcomes ДО прогона гейта.
    // Ни один apply() (включая irreversible) здесь ещё не вызывается.
    const stepEffects = options.effectsByStep?.[step.stepName] ?? options.effects ?? [];
    let intentKey: string | null = null;
    if (stepEffects.length > 0) {
      const stepRecord = getStep(run.id, step.stepName);
      intentKey = recordEffectIntents({
        runId: run.id,
        stepName: step.stepName,
        stepId: stepRecord?.id ?? null,
        taskName: plan.context.taskName,
        attempt: stepRecord?.attempt ?? 1,
        intents: stepEffects,
        evidencePath: options.evidencePath ?? null,
      });
    }

    const escalationEnabled = options.escalation?.enabled === true;
    const escalationState: {
      outcome: EscalationOutcome | null;
      executorId: string | null;
      target: GateTarget | null;
      degradationRung: DegradationRung | null;
      degradationAttempts: number;
      degradationTrigger: DegradationTrigger | null;
      patchFormat: PatchFormat | null;
      patchApplied: boolean;
      patchStatus: PatchApplyStatus | null;
      patchErrors: string[];
    } = {
      outcome: null,
      executorId: null,
      target: null,
      degradationRung: null,
      degradationAttempts: 0,
      degradationTrigger: null,
      patchFormat: null,
      patchApplied: false,
      patchStatus: null,
      patchErrors: [],
    };

    // EX-1.2: роли и post-mortem живут в loop, а не в opt-in реэкспорте.
    const rolesEnabled = options.agentPolicies?.roles !== false;
    let currentRole: AgentRole | undefined = rolesEnabled ? assignRole(step, previousRole) : undefined;
    if (currentRole) previousRole = currentRole;
    const retryEnabled = options.agentPolicies?.retry?.enabled !== false;
    const attemptsRaw = options.agentPolicies?.retry?.maxAttempts ?? 1;
    const maxAgentAttempts =
      typeof attemptsRaw === "number" && Number.isFinite(attemptsRaw)
        ? Math.max(1, Math.min(10, Math.trunc(attemptsRaw)))
        : 1;
    const policyState: {
      postmortem: Postmortem | null;
      formalPostmortem: FormalPostmortem | null;
      agentAttempts: number;
    } = { postmortem: null, formalPostmortem: null, agentAttempts: 1 };
    // ST-41: reviewer получает только проверенный артефакт предыдущего worker.
    const handoffForStep =
      currentRole === "reviewer" && workerHandoff && workerHandoffExpected
        ? acceptReviewerHandoff(workerHandoff, {
            runId: run.id,
            stepName: workerHandoffExpected.stepName,
            attempt: workerHandoffExpected.attempt,
          })
        : undefined;

    // PROD-23: heartbeat «признак жизни» для наблюдаемых задач. Fail-open и
    // только при включённом watchdog — без конфига поведение не меняется.
    try {
      const watchdogConfig = getWatchdogConfig();
      if (watchdogConfig.enabled && watchdogConfig.watchers.length > 0) {
        const watched = watchdogConfig.watchers.find(
          (w) => (w.taskName ?? w.key) === plan.context.taskName || w.key === plan.context.taskName,
        );
        if (watched) recordWatchdogHeartbeat(watched.key);
      }
    } catch {
      //heartbeat не должен ломать шаг.
    }

    try {
      const execution = await runStepStatefullyAsync(run.id, step.stepName, async () => {
        if (escalationEnabled) {
          const escalated = await executeStepWithEscalation(
            run.id,
            step,
            plan,
            options,
            (route) => options.executors.find((item) => item.supports(route)),
            (outcome) => {
              escalationState.outcome = outcome;
            },
            currentRole,
            handoffForStep,
            flywheel,
            (usage) => accumulateStepUsage(runUsage, usage),
          );
          escalationState.executorId = escalated.executorId;
          escalationState.target = escalated.target;
          escalationState.degradationRung = escalated.degradationRung ?? null;
          escalationState.degradationAttempts = escalated.degradationAttempts ?? 0;
          escalationState.degradationTrigger = escalated.degradationTrigger ?? null;
          escalationState.patchFormat = escalated.patchFormat ?? null;
          escalationState.patchApplied = escalated.patchApplied ?? false;
          escalationState.patchStatus = escalated.patchStatus ?? null;
          escalationState.patchErrors = escalated.patchErrors ?? [];
          return escalated.output;
        }
        // ST-42.3: бюджет перепроверяется перед ПОВТОРОМ. План и шаг уже
        // прошли `exploreBudgetBlockReason` до вызова executor'а, поэтому
        // первая попытка гейт не дёргает: EV-2.3 считает лимит по числу
        // легальных прогонов, и досрочная проверка блокировала бы второй
        // bandit-прогон с большим скомпилированным контекстом.
        const retryBudgetDecision = (): { allowed: boolean; reason?: string } => {
          const exploreBlock = exploreBudgetBlockReason(step.route);
          return (
            options.retryBudgetGate?.() ?? {
              allowed: exploreBlock === null,
              ...(exploreBlock ? { reason: exploreBlock } : {}),
            }
          );
        };
        consumeExploreBudgetForStep(step, step.compiledContext);
        let attempt = 1;
        let correctionContext: CorrectionContext | null = null;
        for (;;) {
          if (attempt > 1) {
            const retryBudget = retryBudgetDecision();
            if (!retryBudget.allowed) {
              throw new Error(`ST-42: бюджетный гейт заблокировал повтор: ${retryBudget.reason ?? "бюджет исчерпан"}`);
            }
            consumeExploreBudgetForStep(step, step.compiledContext);
          }
          // EX-1.2: повтор — тот же StepExecutor, но с ролью следующего шага
          // и обновлённым номером попытки (agents.ts: retryWithPostmortem).
          const effectiveStep: PlannedStep = {
            ...step,
            ...(currentRole ? { role: currentRole } : {}),
          };
          const result = await executor.execute({
            step: effectiveStep,
            context: plan.context,
            plan,
            compiledContext: step.compiledContext,
            reusedExampleKeys: step.compiledContext?.examples.map((example) => example.outcomeKey) ?? [],
            ...(currentRole ? { agentRole: currentRole } : {}),
            ...(handoffForStep ? { handoff: handoffForStep } : {}),
            ...(correctionContext ? { correctionContext } : {}),
            ...(flywheel ? { flywheel } : {}),
            attempt,
          });
          accumulateStepUsage(runUsage, result.usage);
          // ST-41.3: вывод агента не может нести вердикт гейта или Effect Intent.
          assertNoRoleOverride(currentRole ?? "worker", result.output);
          // PL-62: код выхода процесса агента — ещё не вердикт. Даже при
          // ненулевом коде запускаем гейт, если агент оставил артефакты/вывод.
          const agentExitCode = typeof result.exitCode === "number" ? result.exitCode : result.error ? 1 : 0;
          const workCompleted = result.output !== undefined;
          let gatePassed: boolean | null = null;
          let failure: Error | null = null;
          if (
            options.gate &&
            shouldRunQualityGate({
              agentExitCode,
              hasQualityGate: true,
              workCompleted,
            })
          ) {
            const verdict = await options.gate({
              step: effectiveStep,
              context: plan.context,
              plan,
              result,
            });
            gatePassed = verdict.ok;
            if (!verdict.ok) {
              failure = new GateRejectedError(verdict.reason ?? "GATE отклонил результат шага");
            }
          }
          if (!failure) {
            const decision = resolveAgentExitVerdict({
              agentExitCode,
              gatePassed,
              workCompleted,
              taskName: plan.context.taskName,
            });
            if (decision.status === "error") {
              failure = new Error(result.error ?? decision.reason ?? "Код возврата агента");
            }
          }
          if (!failure) {
            policyState.agentAttempts = attempt;
            return result.output;
          }
          const failedStepResult = {
            stepName: step.stepName,
            status: "failed",
            error: failure.message,
            ...(typeof result.exitCode === "number" ? { exitCode: result.exitCode } : {}),
            ...(gatePassed === false ? { verdict: "fail" } : {}),
          };
          const retryDecision = retryWithPostmortem(
            failedStepResult,
            {
              stepName: step.stepName,
              taskType: step.route.taskType,
              attempt,
              maxAttempts: maxAgentAttempts,
            },
            { maxAttempts: maxAgentAttempts },
          );
          policyState.postmortem = retryDecision.postmortem;
          // ST-42.1: постмортем связывается с идентичностью проваленного
          // прогона и вердиктом гейта; сырой вывод агента не сохраняется.
          const formalPostmortem = formalizePostmortem({
            runId: run.id,
            taskName: plan.context.taskName,
            stepName: step.stepName,
            stepId: getStep(run.id, step.stepName)?.id ?? null,
            attempt,
            result: failedStepResult,
            artifact: {
              gate:
                gatePassed === null
                  ? null
                  : { objective: true, passed: gatePassed, attempts: attempt, stepId: step.stepName },
            },
          });
          // ST-42.3: уже применённые необратимые эффекты блокируют повтор —
          // ledger имеет attempt-ключ, поэтому повтор не применит их второй раз.
          const ledger = intentKey ? readEffectIntentLedger(intentKey) : null;
          const irreversibleApplied =
            ledger?.intents
              .filter((intent) => intent.reversibility === "irreversible" && intent.status === "applied")
              .map((intent) => intent.id) ?? [];
          const retryBudget = retryBudgetDecision();
          const selfCorrecting = planSelfCorrectingRetry(formalPostmortem, {
            attempt,
            maxAttempts: maxAgentAttempts,
            enabled: retryEnabled,
            budgetAllowed: retryBudget.allowed,
            budgetReason: retryBudget.reason ?? null,
            irreversibleApplied,
          });
          policyState.formalPostmortem = formalPostmortem;
          if (!selfCorrecting.retry) throw failure;
          correctionContext = selfCorrecting.correctionContext;
          attempt = selfCorrecting.attempt;
          policyState.agentAttempts = attempt;
          if (rolesEnabled) {
            // Явный `role: worker` на шаге — запрос на первую попытку; повтор
            // уходит уже другой роли, иначе rotation никогда не наступит.
            currentRole = assignRole(undefined, currentRole);
            previousRole = currentRole;
          }
        }
      });
      // ARCH-4.1: гейт вернул pass — только теперь допустимы внешние эффекты.
      // ARCH-4.2: при падении одного эффекта сага сама откатит уже применённые
      // обратимые и бросит EffectSagaError с результатом для ledger/аудита.
      if (intentKey && stepEffects.length > 0) {
        try {
          sagaResults.push(await applyDeferredEffects(intentKey, stepEffects));
        } catch (error) {
          if (error instanceof EffectSagaError) sagaResults.push(error.result);
          throw error;
        }
      }
      // ST-41.2: успешный worker-шаг оставляет проверенный артефакт следующему
      // reviewer-шагу. Ключи артефактов прогона берутся из зарегистрированного
      // списка — агент не может передать их сам.
      if (rolesEnabled && currentRole === "worker" && execution.result !== undefined) {
        workerHandoff = buildWorkerHandoff({
          runId: run.id,
          stepName: step.stepName,
          attempt: execution.attempt,
          output: execution.result,
          artifactKeys: artifacts.map((record) => record.path),
        });
        workerHandoffExpected = { stepName: step.stepName, attempt: execution.attempt };
      }
      // ST-121.1: успешный шаг фиксируется, но превышение бюджета остановит
      // оставшиеся шаги на следующей итерации (и пометит прогон failed).
      checkInflightBudget();
      // ARCH-1.2: успех гейта пишется из того же пути, что и шаг.
      writeGateOutcome({
        context: plan.context,
        runId: run.id,
        stepId: getStep(run.id, step.stepName)?.id ?? null,
        stepName: step.stepName,
        taskType: step.route.taskType,
        executor: escalationState.executorId ?? executor.id,
        routeSource: step.route.source,
        routeReason: escalationState.target
          ? `${step.route.reason};escalated-to:${escalationState.target}`
          : step.route.reason,
        gateType: typeof plan.context.metadata?.qualityGate === "string" ? plan.context.metadata.qualityGate : null,
        verdict: escalationState.outcome?.verdict ?? "pass",
        attempt: execution.attempt,
        firstPass: escalationState.outcome?.firstPass ?? execution.attempt === 1,
        evidencePath: options.evidencePath ?? null,
        // B-1: экономика прогона пишется вместе с вердиктом (не в hash-цепочке).
        tokens: runUsage.tokens,
        costUsd: runUsage.costUsd,
      });
      // ST-121.2: штатный (без эскалации) путь тоже обучает capability-карту
      // из того же gate_outcome. В эскалации обучение уже сделано выше —
      // повторная запись давала бы двойной счёт.
      if (!options.escalation?.enabled) {
        try {
          capabilityRouterLearn({
            ...(plan.context.profile.model ? { model: plan.context.profile.model } : {}),
            taskType: step.route.taskType,
            passed: true,
            attempts: execution.attempt,
            firstPass: execution.attempt === 1,
          });
        } catch {
          // Обучение не должно ломать уже принятый шаг.
        }
      }
      executed.push({
        stepName: step.stepName,
        taskType: step.route.taskType,
        target: escalationState.target ?? step.route.target,
        status: "passed",
        attempt: execution.attempt,
        output: execution.result,
        ...(currentRole ? { role: currentRole } : {}),
        agentAttempts: policyState.agentAttempts,
        ...(handoffForStep ? { handoffKey: handoffForStep.key } : {}),
        ...(escalationState.degradationRung ? { degradationRung: escalationState.degradationRung } : {}),
        ...(escalationState.degradationAttempts > 0
          ? { degradationAttempts: escalationState.degradationAttempts }
          : {}),
        ...(escalationState.degradationTrigger ? { degradationTrigger: escalationState.degradationTrigger } : {}),
        ...(escalationState.patchFormat ? { patchFormat: escalationState.patchFormat } : {}),
        ...(escalationState.patchStatus
          ? {
              patchApplied: escalationState.patchApplied,
              patchStatus: escalationState.patchStatus,
              ...(escalationState.patchErrors.length > 0 ? { patchErrors: escalationState.patchErrors } : {}),
            }
          : {}),
      });
    } catch (error) {
      const message = errorMessage(error);
      // ARCH-4.1: гейт не прошёл (или упал эффект) — зафиксировать отказ в
      // ledger/аудит. abortDeferredEffects не вызывает apply() и не трогает
      // сагу, которая уже успела примениться/скомпенсироваться.
      if (intentKey) {
        const aborted = abortDeferredEffects(intentKey, message);
        if (aborted && !sagaResults.some((saga) => saga.outcomeKey === aborted.outcomeKey)) {
          sagaResults.push(aborted);
        }
      }
      // Проваленный worker не оставляет артефакт следующему reviewer.
      if (currentRole === "worker") {
        workerHandoff = null;
        workerHandoffExpected = null;
      }
      firstError = firstError ?? message;
      const failedAttempt = getStep(run.id, step.stepName)?.attempt ?? 1;
      writeGateOutcome({
        context: plan.context,
        runId: run.id,
        stepId: getStep(run.id, step.stepName)?.id ?? null,
        stepName: step.stepName,
        taskType: step.route.taskType,
        executor: escalationState.executorId ?? executor.id,
        routeSource: step.route.source,
        routeReason: escalationState.target
          ? `${step.route.reason};escalated-to:${escalationState.target}`
          : step.route.reason,
        gateType: typeof plan.context.metadata?.qualityGate === "string" ? plan.context.metadata.qualityGate : null,
        verdict: escalationState.outcome?.verdict ?? "fail",
        attempt: failedAttempt,
        firstPass: false,
        evidencePath: options.evidencePath ?? null,
        // B-1: экономика прогона пишется вместе с вердиктом (не в hash-цепочке).
        tokens: runUsage.tokens,
        costUsd: runUsage.costUsd,
      });
      if (!options.escalation?.enabled) {
        try {
          capabilityRouterLearn({
            ...(plan.context.profile.model ? { model: plan.context.profile.model } : {}),
            taskType: step.route.taskType,
            passed: false,
            attempts: failedAttempt,
            firstPass: false,
          });
        } catch {
          // Сбой обучения не меняет вердикт уже проваленного шага.
        }
      }
      executed.push({
        stepName: step.stepName,
        taskType: step.route.taskType,
        target: escalationState.target ?? step.route.target,
        status: "failed",
        attempt: failedAttempt,
        error: message,
        ...(currentRole ? { role: currentRole } : {}),
        agentAttempts: policyState.agentAttempts,
        ...(policyState.postmortem ? { postmortem: policyState.postmortem } : {}),
        ...(policyState.formalPostmortem ? { postMortemArtifact: policyState.formalPostmortem } : {}),
        ...(handoffForStep ? { handoffKey: handoffForStep.key } : {}),
        ...(escalationState.patchFormat ? { patchFormat: escalationState.patchFormat } : {}),
        ...(escalationState.patchStatus
          ? {
              patchApplied: escalationState.patchApplied,
              patchStatus: escalationState.patchStatus,
              ...(escalationState.patchErrors.length > 0 ? { patchErrors: escalationState.patchErrors } : {}),
            }
          : {}),
      });
      // ST-121.1: расход неудачной попытки тоже учитывается — kill не должен
      // ждать следующего шага, которого может не быть.
      checkInflightBudget();
      if (stopOnError) break;
    }
  }

  const failed = inflightStop !== null || executed.some((step) => step.status === "failed");
  finishRun(run.id, failed ? "failed" : "passed", {
    ...(firstError ? { error: firstError } : {}),
  });
  return {
    runId: run.id,
    status: failed ? "failed" : "passed",
    steps: executed,
    error: firstError,
    plan,
    environment: environmentVerdict,
    artifacts,
    ...(approval ? { approval } : {}),
    ...(snapshotDecision ? { snapshot: snapshotDecision } : {}),
    ...(sagaResults.length > 0 ? { effects: sagaResults } : {}),
    ...(flywheel ? { flywheel } : {}),
    ...(inflightStop ? { budget: inflightStop } : {}),
  };
}

/* ------------------------------------------------------------------------- *
 * M-1..M-4: примитивы мульти-агентной оркестрации живут в ./agents.js и
 * реэкспортируются здесь как часть единого пути исполнения. EX-1.2: роли
 * (assignRole) и self-correcting retry (retryWithPostmortem) теперь вызываются
 * самим execution loop; реэкспорт сохранён для публичного API, а не вместо
 * подключения. Функции остаются чистыми: без сети и без БД.
 * ------------------------------------------------------------------------- */
export {
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_CONFIDENCE_THRESHOLD,
  DEFAULT_MAX_ATTEMPTS,
  REDACTED,
  assignRole,
  buildContextArtifact,
  compileCorrectionContext,
  fallbackModel,
  formalizePostmortem,
  parseFormalPostmortem,
  planSelfCorrectingRetry,
  postmortem,
  postmortemKey,
  redactSecrets,
  retryWithPostmortem,
} from "./agents.js";
export type {
  AgentRole,
  ContextStep,
  CorrectionContext,
  FormalPostmortem,
  FormalPostmortemInput,
  Postmortem,
  PostMortemArtifactRef,
  PostmortemKind,
  RetryBlockReason,
  RetryDecision,
  RetrySpec,
  RoleStep,
  SelfCorrectingRetryDecision,
  SelfCorrectingRetryOptions,
  StepResultLike,
} from "./agents.js";

/* ------------------------------------------------------------------------- *
 * M-5..M-8: расширенные примитивы (турнир, CEP, память, рецепты) живут в
 * ./agents-advanced.js и реэкспортируются здесь для единого пути исполнения.
 * Поведение execution loop не меняется: это чистые функции без сети и БД.
 * ------------------------------------------------------------------------- */
export {
  DEFAULT_MEMORY_LIMIT,
  DEFAULT_RECIPE,
  MEMORY_DECAY_FACTOR,
  MEMORY_METRIC_KEYS,
  matchEventPattern,
  planTournamentArtifacts,
  rememberRun,
  runTournamentWithBudget,
  shouldPromoteTournamentWinner,
  suggestRecipe,
  tournament,
} from "./agents-advanced.js";

/* ------------------------------------------------------------------------- *
 * ST-45: входящие события (CEP) — схема, корреляция и идемпотентность.
 * ------------------------------------------------------------------------- */
export * from "./event-correlation.js";
export type {
  EventInput,
  EventPattern,
  EventPatternKind,
  EventPatternResult,
  RecipeConfig,
  RecipeHistoryEntry,
  RunMemory,
  RunMemoryEntry,
  RunMemoryRecord,
  TournamentArtifactPlan,
  TournamentBudget,
  TournamentCandidate,
  TournamentGateVerdict,
  TournamentPromotionDecision,
  TournamentPromotionInput,
  TournamentResult,
  TournamentRow,
  TournamentRunResult,
  TournamentScoreFn,
  TournamentStopReason,
} from "./agents-advanced.js";

/* A-2.1/A-2.2/A-3.1: env-профили и артефакты доступны из единого пути исполнения. */
export * from "./environment.js";
