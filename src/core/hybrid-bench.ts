/**
 * HYB-0.1: измерительный контракт гибридного gate-роутера (hybrid-bench).
 *
 * Модуль не запускает агентов сам: он описывает фиксированный корпус задач,
 * JSONL-запись одной попытки, классификацию причины эскалации и агрегацию
 * трёх рук (always-local / always-cloud / текущий роутер) в воспроизводимый
 * отчёт. Запуск исполнителей в изолированных worktree живёт в
 * `scripts/hybrid-bench.mjs`, чтобы модуль оставался чистым и тестируемым
 * (паттерн ST-129.6 / ab-local).
 *
 * Честность чисел: неизвестная стоимость (`costUsd: null`) никогда не
 * превращается в $0 — полная стоимость принятого артефакта при любом
 * unknown-участнике равна null, а счётчики unknown идут рядом (прелюдия
 * HYB-0.3). Время до принятого артефакта считается только по принятым
 * задачам; null вместо 0 у пустых агрегатов.
 */
import { createHash } from "node:crypto";
import { isHybridFeatureSnapshot, type HybridFeatureSnapshot } from "./hybrid-features.js";

export const HYBRID_BENCH_SCHEMA_VERSION = "1";
export const HYBRID_BENCH_FORMAT = "agent-steward.report.hybrid-bench";
export const HYBRID_BENCH_VERSION = "1.0";

export const HYBRID_ARMS = ["always-local", "always-cloud", "router"] as const;
export type HybridArmId = (typeof HYBRID_ARMS)[number];

export const HYBRID_ESCALATION_REASONS = [
  "none",
  "stable-fail",
  "flake",
  "infra",
  "ctx_overflow",
  "tool-invalid",
  // HYB-0.2 prerequisite fix (2026-12-15): attempts aborted by the bench token
  // budget (TI-9) previously fell through to regex guessing and were mostly
  // mislabeled ctx_overflow. The abort is a directly observed signal.
  "token-budget",
  "unknown",
] as const;
export type HybridEscalationReason = (typeof HYBRID_ESCALATION_REASONS)[number];

export type HybridCostSource = "reported" | "estimated" | "unknown";

export interface HybridCorpusTask {
  id: string;
  taskClass: string;
  language: "ru" | "en";
  prompt: string;
  gateCommand: string;
  gateType: string;
}

export interface HybridAttemptRecord {
  schemaVersion: string;
  recordedAt: string;
  taskId: string;
  taskClass: string;
  language: string;
  arm: HybridArmId;
  attemptIndex: number;
  harness: string;
  providerId: string | null;
  model: string;
  promptHash: string;
  verdict: "pass" | "fail" | "error";
  gatePassed: boolean;
  gateExitCode: number | null;
  gateDurationMs: number | null;
  durationMs: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  costSource: HybridCostSource;
  /** HYB-0.2 modeled-прогон: cache.read внутри tokensIn для раздельного тарифа; null/отсутствие — не различается. */
  cacheReadTokens?: number | null;
  firstPass: boolean;
  escalationReason: HybridEscalationReason;
  worktreePath: string | null;
  worktreeIsolated: boolean;
  error: string | null;
  /** HYB-1.1: хвост stdout попытки (QA-HYB-3); null/отсутствие — не сохранён. */
  stdoutTail?: string | null;
  /** HYB-1.1: хвост stderr попытки (QA-HYB-3); null/отсутствие — не сохранён. */
  stderrTail?: string | null;
  /** HYB-1.1: снимок признаков роутинга (shadow, слой 2b). */
  features?: HybridFeatureSnapshot | null;
  /** HYB-2.4: режим доставки bundle для harness попытки (adapter mode); null/отсутствие — не помечен. */
  bundleMode?: string | null;
}

export interface HybridParseIssue {
  line: number;
  message: string;
}

export interface HybridParseResult {
  records: HybridAttemptRecord[];
  errors: HybridParseIssue[];
}

export interface HybridArmTaskOutcome {
  taskId: string;
  taskClass: string;
  language: string;
  arm: HybridArmId;
  accepted: boolean;
  attempts: number;
  firstPass: boolean;
  timeToAcceptedMs: number | null;
  fullCostUsd: number | null;
  knownCostUsd: number;
  costUnknownAttempts: number;
  totalTokens: number | null;
  escalationReasons: HybridEscalationReason[];
}

export interface HybridArmSummary {
  arm: HybridArmId;
  tasks: number;
  accepted: number;
  passRate: number | null;
  firstPassTasks: number;
  firstPassRate: number | null;
  avgFullCostUsd: number | null;
  costKnownAccepted: number;
  costUnknownAccepted: number;
  totalKnownCostUsd: number;
  p50TimeToAcceptedMs: number | null;
  p95TimeToAcceptedMs: number | null;
  attempts: number;
  costUnknownAttempts: number;
  tokensUnknownAttempts: number;
  escalationDistribution: Record<HybridEscalationReason, number>;
}

export interface HybridClassSummary {
  taskClass: string;
  arm: HybridArmId;
  tasks: number;
  accepted: number;
  passRate: number | null;
  firstPassRate: number | null;
}

export interface HybridBenchReport {
  format: string;
  version: string;
  schemaVersion: string;
  generatedAt: string;
  corpus: {
    tasks: number;
    taskIds: string[];
    classes: string[];
    ruTasks: number;
    languages: string[];
  };
  arms: HybridArmSummary[];
  byClass: HybridClassSummary[];
  retentionVsAlwaysCloud: {
    router: number | null;
    alwaysLocal: number | null;
    cloudAccepted: number;
    cloudTasks: number;
    pairedTasks: number;
  };
  fullCostSavingVsAlwaysCloud: {
    router: number | null;
    alwaysLocal: number | null;
  };
  outcomes: HybridArmTaskOutcome[];
  methodology: string[];
}

/**
 * Фиксированный корпус HYB-0.1: собственные задачи репозитория с gate-командами.
 * ≥1 RU-язычный класс (prompts/комментарии по-русски) — ru-docs-drift,
 * ru-triage-classify, ru-patch-i18n. Gate — существующие сюиты репозитория:
 * агент работает в изолированном worktree поверх HEAD, gate проверяет, что
 * правка не сломала целевой контур (и решает задачу, если она была).
 */
export const HYBRID_CORPUS: readonly HybridCorpusTask[] = [
  {
    id: "ru-docs-drift",
    taskClass: "docs",
    language: "ru",
    prompt:
      "Проверь документацию репозитория на дрейф от кода: README и docs/ должны соответствовать фактическим скриптам package.json и счётчикам тестов. Исправь расхождения только в документации своего worktree; ничего не ломай в коде.",
    gateCommand: "node test/unit/test-docs.mjs",
    gateType: "docs-consistency",
  },
  {
    id: "ru-triage-classify",
    taskClass: "triage",
    language: "ru",
    prompt:
      "Классифицируй уведомления планировщика по правилам роутинга репозитория (src/core/router/). Если найдёшь расхождение между правилами и docs/ROUTER.md — исправь документацию; код роутинга не меняй без необходимости.",
    gateCommand: "node test/unit/test-router-rules.mjs",
    gateType: "unit",
  },
  {
    id: "ru-patch-i18n",
    taskClass: "patch",
    language: "ru",
    prompt:
      "Проверь паритет ключей локализации ru/en/zh/tr в репозитории. Исправь только отсутствующие ключи переводов, не меняя логику; комментарии в изменённых файлах — на русском.",
    gateCommand: "node test/unit/test-i18n.mjs",
    gateType: "unit",
  },
  {
    id: "en-patch-small",
    taskClass: "patch",
    language: "en",
    prompt:
      "Verify the glob implementation handles the documented patterns. Make the smallest fix in your worktree if a pattern is broken; do not change public APIs.",
    gateCommand: "node test/unit/test-glob.mjs",
    gateType: "unit",
  },
  {
    id: "en-readonly-search",
    taskClass: "read-only",
    language: "en",
    prompt:
      "Read-only task: summarise how the open pipeline spec validation works (src/core/pipeline-open-spec.ts) in a short note file BENCH-NOTE.md in your worktree. Do not modify existing files.",
    gateCommand: "node test/unit/test-open-spec.mjs",
    gateType: "unit",
  },
  {
    id: "en-test-weekly",
    taskClass: "test-fix",
    language: "en",
    prompt:
      "Check the weekly compounding report (src/core/weekly-compounding.ts) against its unit suite expectations. Fix the smallest real defect you can prove with a failing check; otherwise leave code unchanged.",
    gateCommand: "node test/unit/test-weekly-compounding.mjs",
    gateType: "unit",
  },
  {
    // TI-7: нога класса build (сборка + сюита) — в корпусе 2026-12-12 классов
    // build/summary не было, Pareto по ним не считался вовсе.
    id: "en-build-glob",
    taskClass: "build",
    language: "en",
    prompt:
      "Build the project (npm run build) and verify the glob unit suite passes. If the build or the suite fails on a real defect, make the smallest fix in your worktree; do not weaken tests.",
    gateCommand: "node test/unit/test-glob.mjs",
    gateType: "build",
  },
  {
    // TI-7: нога класса summary (RU) — короткий дайджест в BENCH-NOTE.md.
    id: "ru-summary-router",
    taskClass: "summary",
    language: "ru",
    prompt:
      "Кратко суммируй правила роутинга уведомлений планировщика (src/core/router/) в файл BENCH-NOTE.md в своём worktree: классы задач, пресеты инструментов и когда маршрут эскалируется. Существующие файлы не меняй.",
    gateCommand: "node test/unit/test-router-rules.mjs",
    gateType: "unit",
  },
];

/**
 * TI-7: крошечная задача облачного preflight. НЕ часть корпуса (в HYBRID_CORPUS
 * не входит и в отчёт не попадает): проверяет только достижимость облачной
 * руки (модель существует, харнесс отвечает, агент завершается exit 0) до
 * запуска основного цикла. Тривиальный gate честен для этой цели — preflight
 * меряет infra, а не качество.
 */
export const CLOUD_PREFLIGHT_TASK: HybridCorpusTask = {
  id: "_cloud-preflight",
  taskClass: "triage",
  language: "en",
  prompt: "Reply with exactly one word: OK. Do not modify any files.",
  gateCommand: "node -e process.exit(0)",
  gateType: "preflight",
};

/**
 * HYB-0.2 prerequisite fix (2026-12-15): та же крошечная проба для локальной
 * ноги. Локальная рука по умолчанию (ollama/qwen3-light) через opencode-
 * харнесс физически не отвечает (0 событий за 369 с на тривиальном промпте,
 * тогда как прямой ollama отвечает), и датированный прогон выжигал
 * 300 с × N попыток на infra-таймаутах. Проба до цикла превращает это в
 * один явный abort на ~120 с.
 */
export const LOCAL_PREFLIGHT_TASK: HybridCorpusTask = {
  ...CLOUD_PREFLIGHT_TASK,
  id: "_local-preflight",
};

export interface CloudPreflightProbeRecord {
  verdict?: string | null;
  gatePassed?: boolean | null;
  escalationReason?: string | null;
  error?: string | null;
  model?: string | null;
  harness?: string | null;
}

export interface CloudPreflightVerdict {
  ok: boolean;
  reason: string;
}

/**
 * TI-7: решение по записи пробы облачной ноги. ok — только verdict=pass при
 * пройденном gate; любая infra-ошибка пробы (модель недоступна, квота,
 * таймаут) — явный abort до основного цикла вместо 0/6 infra в снапшоте.
 */
function evaluatePreflight(
  record: CloudPreflightProbeRecord | null | undefined,
  leg: "cloud" | "local",
): CloudPreflightVerdict {
  if (!record) return { ok: false, reason: `${leg} preflight: пустая запись пробы` };
  if (record.verdict === "pass" && record.gatePassed === true) {
    return { ok: true, reason: `${leg} preflight ok` };
  }
  const parts = [
    `verdict=${record.verdict ?? "null"}`,
    `gatePassed=${record.gatePassed === true}`,
    `escalation=${record.escalationReason ?? "null"}`,
  ];
  if (record.error) parts.push(`error=${String(record.error).slice(0, 200)}`);
  if (record.model) parts.push(`model=${record.model}`);
  if (record.harness) parts.push(`harness=${record.harness}`);
  return { ok: false, reason: `${leg} preflight не пройден (${parts.join(", ")})` };
}

export function evaluateCloudPreflight(record: CloudPreflightProbeRecord | null | undefined): CloudPreflightVerdict {
  return evaluatePreflight(record, "cloud");
}

/** HYB-0.2 prerequisite fix: локальная нога проверяется так же, как облачная. */
export function evaluateLocalPreflight(record: CloudPreflightProbeRecord | null | undefined): CloudPreflightVerdict {
  return evaluatePreflight(record, "local");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? null;
}

export function hashHybridPrompt(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex").slice(0, 12);
}

/** Одна строка JSONL без перевода строки. */
export function serializeHybridAttempt(record: HybridAttemptRecord): string {
  return JSON.stringify(record);
}

/** Проверка записи после `JSON.parse`; неизвестные поля игнорируются. */
export function isHybridAttemptRecord(value: unknown): value is HybridAttemptRecord {
  if (!isPlainObject(value)) return false;
  if (value.schemaVersion !== HYBRID_BENCH_SCHEMA_VERSION) return false;
  if (!isNonEmptyString(value.recordedAt) || !isNonEmptyString(value.taskId)) return false;
  if (!isNonEmptyString(value.taskClass) || !isNonEmptyString(value.language)) return false;
  if (!(HYBRID_ARMS as readonly string[]).includes(String(value.arm))) return false;
  if (!isFiniteNumber(value.attemptIndex) || !Number.isInteger(value.attemptIndex) || value.attemptIndex < 1)
    return false;
  if (!isNonEmptyString(value.harness) || !isNonEmptyString(value.model)) return false;
  if (value.providerId !== null && !isNonEmptyString(value.providerId)) return false;
  if (!isNonEmptyString(value.promptHash)) return false;
  if (value.verdict !== "pass" && value.verdict !== "fail" && value.verdict !== "error") return false;
  if (typeof value.gatePassed !== "boolean" || typeof value.firstPass !== "boolean") return false;
  if (!isNullableNumber(value.gateExitCode) || !isNullableNumber(value.gateDurationMs)) return false;
  if (!isNullableNumber(value.durationMs)) return false;
  if (!isNullableNumber(value.tokensIn) || !isNullableNumber(value.tokensOut)) return false;
  if (!isNullableNumber(value.totalTokens) || !isNullableNumber(value.costUsd)) return false;
  // HYB-0.2 modeled-прогоны: аддитивное поле cache.read, старые строки без него валидны.
  if (value.cacheReadTokens !== undefined && !isNullableNumber(value.cacheReadTokens)) return false;
  if (value.costSource !== "reported" && value.costSource !== "estimated" && value.costSource !== "unknown")
    return false;
  // costSource обязан согласоваться с наличием цены: null-цена — только unknown.
  if (value.costUsd === null && value.costSource !== "unknown") return false;
  if (value.costUsd !== null && value.costSource === "unknown") return false;
  if (!(HYBRID_ESCALATION_REASONS as readonly string[]).includes(String(value.escalationReason))) return false;
  if (value.worktreePath !== null && typeof value.worktreePath !== "string") return false;
  if (typeof value.worktreeIsolated !== "boolean") return false;
  if (value.error !== null && typeof value.error !== "string") return false;
  // HYB-1.1 аддитивные поля: если отданы, обязаны быть валидны; старые строки без них валидны.
  if (value.stdoutTail !== undefined && value.stdoutTail !== null && typeof value.stdoutTail !== "string") return false;
  if (value.stderrTail !== undefined && value.stderrTail !== null && typeof value.stderrTail !== "string") return false;
  if (value.bundleMode !== undefined && value.bundleMode !== null && typeof value.bundleMode !== "string") return false;
  if (value.features !== undefined && value.features !== null && !isHybridFeatureSnapshot(value.features)) return false;
  return true;
}

/** Разбирает JSONL артефактов попыток, пропускает пустые строки и сообщает битые. */
export function parseHybridBenchJsonl(text: string): HybridParseResult {
  const records: HybridAttemptRecord[] = [];
  const errors: HybridParseIssue[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      errors.push({ line: index + 1, message: "строка не является JSON" });
      return;
    }
    if (!isHybridAttemptRecord(parsed)) {
      errors.push({ line: index + 1, message: "запись не соответствует схеме hybrid-bench" });
      return;
    }
    records.push(parsed);
  });
  return { records, errors };
}

export interface EscalationClassifyInput {
  gatePassed: boolean;
  agentExitCode?: number | null;
  gateExitCode?: number | null;
  timedOut?: boolean;
  abortedOnTokenBudget?: boolean;
  stdout?: string | null;
  stderr?: string | null;
  hint?: HybridEscalationReason | null;
}

const CTX_OVERFLOW_RE =
  /ctx[_ ]overflow|context (length|window|overflow)|maximum context|too many tokens|exceeds? (the )?context|prompt is too long/i;
const TOOL_INVALID_RE =
  /tool[_ -]?call invalid|invalid tool|unknown tool|tool(?:[_ -]?call)? (?:not found|rejected|invalid)|function[_ ]call.*(invalid|error)/i;
const INFRA_RE =
  /ENOENT|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network|insufficient balance|\b402\b|\b429\b|\b5\d\d\b|service unavailable|bad gateway/i;

/**
 * HYB-0.2 prerequisite fix: JSON-события харнесса (`--format json`) содержат
 * ВЫВОДЫ инструментов — содержимое прочитанных файлов. Регулярки классификатора
 * по такому тексту срабатывают на содержимом (напр. комментарий про
 * ctx_overflow в capability-math.ts), а не на ошибках. Поэтому для JSON-строк
 * с полем type оставляем только явные поля ошибок, payload инструментов
 * выбрасываем целиком; не-JSON строки проходят как есть.
 */
function stripToolPayloadsForClassification(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return line;
      try {
        const event = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof event.type !== "string") return line;
        const part = event.part as Record<string, unknown> | undefined;
        const state = part?.state as Record<string, unknown> | undefined;
        const stateError = state?.error as Record<string, unknown> | undefined;
        if (typeof stateError?.message === "string") return stateError.message;
        const topError = event.error as Record<string, unknown> | string | undefined;
        if (typeof topError === "string") return topError;
        if (topError && typeof topError === "object" && typeof topError.message === "string") {
          return topError.message;
        }
        return "";
      } catch {
        return line;
      }
    })
    .join("\n");
}

/**
 * Классификация причины эскалации по наблюдаемым сигналам попытки.
 * Приоритет: token-budget (прямой сигнал abort) → ctx_overflow → tool-invalid →
 * infra → hint/flake → stable-fail → unknown.
 * gate-pass всегда `none`; gate-fail при живом агенте — stable-fail (предмет
 * починки, а не инфраструктуры).
 */
export function classifyEscalationReason(input: EscalationClassifyInput): HybridEscalationReason {
  if (input.gatePassed) return "none";
  if (input.abortedOnTokenBudget === true) return "token-budget";
  const text = stripToolPayloadsForClassification(`${input.stdout ?? ""}\n${input.stderr ?? ""}`);
  if (CTX_OVERFLOW_RE.test(text)) return "ctx_overflow";
  if (TOOL_INVALID_RE.test(text)) return "tool-invalid";
  if (input.timedOut || INFRA_RE.test(text)) return "infra";
  if (input.hint === "flake") return "flake";
  if (input.gateExitCode !== null && input.gateExitCode !== undefined && input.gateExitCode !== 0) {
    return "stable-fail";
  }
  if ((input.agentExitCode ?? 0) !== 0 && input.agentExitCode !== null && input.agentExitCode !== undefined) {
    return "infra";
  }
  if (input.hint && (HYBRID_ESCALATION_REASONS as readonly string[]).includes(input.hint)) return input.hint;
  return "unknown";
}

/** Валидация корпуса: уникальные id, ≥1 RU-задача, gate у каждой задачи. */
export function validateHybridCorpus(tasks: readonly HybridCorpusTask[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  let ruTasks = 0;
  for (const task of tasks) {
    if (!isNonEmptyString(task.id)) errors.push("пустой id задачи корпуса");
    else if (seen.has(task.id)) errors.push(`дубликат id задачи: ${task.id}`);
    seen.add(task.id);
    if (!isNonEmptyString(task.taskClass)) errors.push(`${task.id}: пустой taskClass`);
    if (task.language !== "ru" && task.language !== "en") errors.push(`${task.id}: language должен быть ru|en`);
    if (task.language === "ru") ruTasks += 1;
    if (!isNonEmptyString(task.prompt)) errors.push(`${task.id}: пустой prompt`);
    if (!isNonEmptyString(task.gateCommand)) errors.push(`${task.id}: пустой gateCommand`);
  }
  if (tasks.length === 0) errors.push("корпус пуст");
  if (ruTasks === 0) errors.push("корпус обязан содержать ≥1 RU-язычную задачу");
  return errors;
}

function emptyDistribution(): Record<HybridEscalationReason, number> {
  return Object.fromEntries(HYBRID_ESCALATION_REASONS.map((r) => [r, 0])) as Record<HybridEscalationReason, number>;
}

function compareAttempts(a: HybridAttemptRecord, b: HybridAttemptRecord): number {
  return a.attemptIndex - b.attemptIndex || a.recordedAt.localeCompare(b.recordedAt);
}

/**
 * Исход пары (рука, задача): принятый артефакт — первая gate-pass попытка.
 * Полная стоимость и время — сумма по попыткам до принятой включительно
 * (double-pay эскалации включён); любой unknown в цепочке → полная
 * стоимость null при сохранённой известной части.
 */
export function buildHybridArmOutcomes(records: readonly HybridAttemptRecord[]): HybridArmTaskOutcome[] {
  const groups = new Map<string, HybridAttemptRecord[]>();
  for (const record of records) {
    const key = `${record.arm}\u0000${record.taskId}`;
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }
  const outcomes: HybridArmTaskOutcome[] = [];
  for (const group of groups.values()) {
    const sorted = [...group].sort(compareAttempts);
    const first = sorted[0];
    const acceptedIndex = sorted.findIndex((r) => r.gatePassed);
    const counted = acceptedIndex >= 0 ? sorted.slice(0, acceptedIndex + 1) : sorted;
    const accepted = acceptedIndex >= 0;
    const costUnknownAttempts = counted.filter((r) => r.costUsd === null).length;
    const knownCostUsd = round(
      counted.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
      6,
    );
    const durationsKnown = counted.every((r) => r.durationMs !== null);
    const timeToAcceptedMs =
      accepted && durationsKnown ? counted.reduce((sum, r) => sum + (r.durationMs ?? 0), 0) : null;
    const tokensKnown = counted.every((r) => r.totalTokens !== null);
    outcomes.push({
      taskId: first.taskId,
      taskClass: first.taskClass,
      language: first.language,
      arm: first.arm,
      accepted,
      attempts: counted.length,
      firstPass: sorted[0].gatePassed,
      timeToAcceptedMs,
      fullCostUsd: accepted && costUnknownAttempts === 0 ? knownCostUsd : null,
      knownCostUsd,
      costUnknownAttempts,
      totalTokens: tokensKnown ? counted.reduce((sum, r) => sum + (r.totalTokens ?? 0), 0) : null,
      escalationReasons: counted.filter((r) => !r.gatePassed).map((r) => r.escalationReason),
    });
  }
  outcomes.sort((a, b) => a.arm.localeCompare(b.arm) || a.taskId.localeCompare(b.taskId));
  return outcomes;
}

function summarizeArm(
  arm: HybridArmId,
  outcomes: readonly HybridArmTaskOutcome[],
  armRecords: readonly HybridAttemptRecord[],
): HybridArmSummary {
  const acceptedOutcomes = outcomes.filter((o) => o.accepted);
  const knownCostAccepted = acceptedOutcomes.filter((o) => o.fullCostUsd !== null);
  const times = acceptedOutcomes.map((o) => o.timeToAcceptedMs).filter((v): v is number => v !== null);
  const distribution = emptyDistribution();
  for (const record of armRecords) {
    if (!record.gatePassed) distribution[record.escalationReason] += 1;
  }
  return {
    arm,
    tasks: outcomes.length,
    accepted: acceptedOutcomes.length,
    passRate: outcomes.length > 0 ? round(acceptedOutcomes.length / outcomes.length, 3) : null,
    firstPassTasks: outcomes.filter((o) => o.firstPass).length,
    firstPassRate: outcomes.length > 0 ? round(outcomes.filter((o) => o.firstPass).length / outcomes.length, 3) : null,
    avgFullCostUsd:
      knownCostAccepted.length > 0
        ? round(knownCostAccepted.reduce((sum, o) => sum + (o.fullCostUsd ?? 0), 0) / knownCostAccepted.length, 6)
        : null,
    costKnownAccepted: knownCostAccepted.length,
    costUnknownAccepted: acceptedOutcomes.length - knownCostAccepted.length,
    totalKnownCostUsd: round(
      outcomes.reduce((sum, o) => sum + o.knownCostUsd, 0),
      6,
    ),
    p50TimeToAcceptedMs: percentile(times, 0.5),
    p95TimeToAcceptedMs: percentile(times, 0.95),
    attempts: armRecords.length,
    costUnknownAttempts: armRecords.filter((r) => r.costUsd === null).length,
    tokensUnknownAttempts: armRecords.filter((r) => r.totalTokens === null).length,
    escalationDistribution: distribution,
  };
}

/** Парное удержание: среди задач, принятых always-cloud, доля принятых второй рукой. */
function pairedRetention(outcomes: readonly HybridArmTaskOutcome[], arm: HybridArmId): number | null {
  const cloudAcceptedTasks = new Set(
    outcomes.filter((o) => o.arm === "always-cloud" && o.accepted).map((o) => o.taskId),
  );
  if (cloudAcceptedTasks.size === 0) return null;
  const armAccepted = new Set(outcomes.filter((o) => o.arm === arm && o.accepted).map((o) => o.taskId));
  const kept = [...cloudAcceptedTasks].filter((id) => armAccepted.has(id)).length;
  return round(kept / cloudAcceptedTasks.size, 3);
}

function costSaving(arms: readonly HybridArmSummary[], arm: HybridArmId): number | null {
  const cloud = arms.find((a) => a.arm === "always-cloud")?.avgFullCostUsd ?? null;
  const other = arms.find((a) => a.arm === arm)?.avgFullCostUsd ?? null;
  if (cloud === null || other === null || cloud <= 0) return null;
  return round(1 - other / cloud, 3);
}

export interface HybridBenchReportOptions {
  generatedAt?: string;
  corpus?: readonly HybridCorpusTask[];
}

/** Собирает отчёт по всем трём рукам из сырых артефактов попыток. */
export function buildHybridBenchReport(
  records: readonly HybridAttemptRecord[],
  options: HybridBenchReportOptions = {},
): HybridBenchReport {
  const corpus = options.corpus ?? HYBRID_CORPUS;
  const outcomes = buildHybridArmOutcomes(records);
  const arms = HYBRID_ARMS.map((arm) =>
    summarizeArm(
      arm,
      outcomes.filter((o) => o.arm === arm),
      records.filter((r) => r.arm === arm),
    ),
  );
  const byClassMap = new Map<string, HybridClassSummary>();
  for (const outcome of outcomes) {
    const key = `${outcome.taskClass}\u0000${outcome.arm}`;
    const row = byClassMap.get(key);
    if (row) {
      row.tasks += 1;
      if (outcome.accepted) row.accepted += 1;
    } else {
      byClassMap.set(key, {
        taskClass: outcome.taskClass,
        arm: outcome.arm,
        tasks: 1,
        accepted: outcome.accepted ? 1 : 0,
        passRate: null,
        firstPassRate: null,
      });
    }
  }
  for (const row of byClassMap.values()) {
    const classOutcomes = outcomes.filter((o) => o.taskClass === row.taskClass && o.arm === row.arm);
    row.passRate = row.tasks > 0 ? round(row.accepted / row.tasks, 3) : null;
    row.firstPassRate = row.tasks > 0 ? round(classOutcomes.filter((o) => o.firstPass).length / row.tasks, 3) : null;
  }
  const byClass = [...byClassMap.values()].sort(
    (a, b) => a.taskClass.localeCompare(b.taskClass) || a.arm.localeCompare(b.arm),
  );
  const cloud = arms.find((a) => a.arm === "always-cloud");
  const observedTaskIds = [...new Set(records.map((r) => r.taskId))].sort();
  return {
    format: HYBRID_BENCH_FORMAT,
    version: HYBRID_BENCH_VERSION,
    schemaVersion: HYBRID_BENCH_SCHEMA_VERSION,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    corpus: {
      tasks: corpus.length,
      taskIds: corpus.map((t) => t.id),
      classes: [...new Set(corpus.map((t) => t.taskClass))].sort(),
      ruTasks: corpus.filter((t) => t.language === "ru").length,
      languages: [...new Set(corpus.map((t) => t.language))].sort(),
    },
    arms,
    byClass,
    retentionVsAlwaysCloud: {
      router: pairedRetention(outcomes, "router"),
      alwaysLocal: pairedRetention(outcomes, "always-local"),
      cloudAccepted: cloud?.accepted ?? 0,
      cloudTasks: cloud?.tasks ?? 0,
      pairedTasks: observedTaskIds.length,
    },
    fullCostSavingVsAlwaysCloud: {
      router: costSaving(arms, "router"),
      alwaysLocal: costSaving(arms, "always-local"),
    },
    outcomes,
    methodology: [
      "Принятый артефакт пары (рука, задача) — первая попытка с gatePassed=true; попытки после принятия в стоимость не входят.",
      "Полная стоимость принятого артефакта суммирует все попытки до принятой включительно (double-pay эскалации включён); любой costUsd=null в цепочке даёт полную стоимость null, известная часть видна отдельно — молчаливое $0 запрещено.",
      "Retention vs always-cloud — парная: среди задач, принятых always-cloud, доля также принятых сравниваемой рукой; знаменатели печатаются рядом.",
      "p50/p95 времени до принятого артефакта считаются только по принятым задачам с известной длительностью; пустой агрегат — null, не 0.",
      "Причины эскалации классифицируются classifyEscalationReason по наблюдаемым сигналам попытки (HYB-0.1); нормализация usage/cost по харнессам — HYB-0.3.",
    ],
  };
}

function fmtNum(value: number | null, digits = 3): string {
  return value === null ? "—" : String(round(value, digits));
}

function fmtPct(value: number | null): string {
  return value === null ? "—" : `${round(value * 100, 1)}%`;
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|");
}

/** Markdown-рендер отчёта: таблицы рук, удержания, экономии и причин эскалации. */
export function formatHybridBenchMarkdown(report: HybridBenchReport): string {
  const lines: string[] = [
    `# Hybrid Bench HYB-0.1 (${report.generatedAt})`,
    "",
    `Формат: \`${report.format}\` v${report.version}, schemaVersion ${report.schemaVersion}. Корпус: ${report.corpus.tasks} задач (${report.corpus.ruTasks} RU), классы: ${report.corpus.classes.join(", ")}.`,
    "",
    "## Руки на одном корпусе",
    "",
    "| Рука | Задач | Принято | Pass rate | First-pass | Сред. полная стоимость принятого, $ | Cost known/unknown accepted | p50 до принятого, ms | p95 до принятого, ms | Попыток |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];
  for (const arm of report.arms) {
    lines.push(
      `| ${arm.arm} | ${arm.tasks} | ${arm.accepted} | ${fmtPct(arm.passRate)} | ${fmtPct(arm.firstPassRate)} | ${fmtNum(arm.avgFullCostUsd, 6)} | ${arm.costKnownAccepted}/${arm.costUnknownAccepted} | ${fmtNum(arm.p50TimeToAcceptedMs, 0)} | ${fmtNum(arm.p95TimeToAcceptedMs, 0)} | ${arm.attempts} |`,
    );
  }
  lines.push(
    "",
    "## Удержание vs always-cloud и экономия полной стоимости",
    "",
    `- router: retention ${fmtPct(report.retentionVsAlwaysCloud.router)}, экономия полной стоимости ${fmtPct(report.fullCostSavingVsAlwaysCloud.router)}`,
    `- always-local-fit: retention ${fmtPct(report.retentionVsAlwaysCloud.alwaysLocal)}, экономия полной стоимости ${fmtPct(report.fullCostSavingVsAlwaysCloud.alwaysLocal)}`,
    `- База: always-cloud принято ${report.retentionVsAlwaysCloud.cloudAccepted}/${report.retentionVsAlwaysCloud.cloudTasks} задач; парных задач в данных: ${report.retentionVsAlwaysCloud.pairedTasks}.`,
    "",
    "## Причины эскалации (попытки без gate-pass)",
    "",
    "| Рука | stable-fail | flake | infra | ctx_overflow | tool-invalid | token-budget | unknown |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const arm of report.arms) {
    const d = arm.escalationDistribution;
    lines.push(
      `| ${arm.arm} | ${d["stable-fail"]} | ${d.flake} | ${d.infra} | ${d.ctx_overflow} | ${d["tool-invalid"]} | ${d["token-budget"] ?? 0} | ${d.unknown} |`,
    );
  }
  lines.push(
    "",
    "## По классам",
    "",
    "| Класс | Рука | Задач | Принято | Pass rate | First-pass |",
    "|---|---|---:|---:|---:|---:|",
  );
  for (const row of report.byClass) {
    lines.push(
      `| ${escapeCell(row.taskClass)} | ${row.arm} | ${row.tasks} | ${row.accepted} | ${fmtPct(row.passRate)} | ${fmtPct(row.firstPassRate)} |`,
    );
  }
  lines.push("", "## Методика", "");
  for (const note of report.methodology) lines.push(`- ${note}`);
  lines.push("");
  return lines.join("\n");
}
