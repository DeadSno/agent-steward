/**
 * M-1..M-4: детерминированные примитивы мульти-агентной оркестрации.
 *
 * Чистые функции: без сети, БД, таймеров, системных часов и новых зависимостей.
 * Одинаковый вход всегда даёт одинаковый выход. Все текстовые поля проходят
 * через {@link redactSecrets}, поэтому секреты не попадают ни в сквозной
 * контекст, ни в post-mortem. SCHEMA_VERSION и счётчики инструментов/RPC
 * не затрагиваются.
 */

/** Предел артефактов сквозного контекста, если лимит не задан. */
export const DEFAULT_CONTEXT_LIMIT = 20;

/** Порог confidence, ниже которого подключается запасная модель. */
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.6;

/** Предел числа попыток self-correcting retry. */
export const DEFAULT_MAX_ATTEMPTS = 3;

/** Замена для обнаруженного секрета. */
export const REDACTED = "[REDACTED]";

/* ------------------------------------------------------------------------- *
 * Секреты: детерминированная редукция до попадания текста в контекст.
 * ------------------------------------------------------------------------- */

// Ключ со значением: API_KEY=..., "token": ..., Authorization: ...
const SECRET_VALUE_RE =
  /\b(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd|authorization)\s*[:=]\s*["']?[^\s"',;]+["']?/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SK_KEY_RE = /\bsk-[A-Za-z0-9_-]{8,}/g;

/**
 * Заменяет типичные секреты на {@link REDACTED}. Не бросает исключений и
 * не зависит от окружения — можно применять к любому тексту шага.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(SECRET_VALUE_RE, (match: string) => {
      const separator = match.search(/[:=]/);
      const prefix = separator >= 0 ? match.slice(0, separator + 1) : match;
      return `${prefix} ${REDACTED}`;
    })
    .replace(BEARER_RE, `Bearer ${REDACTED}`)
    .replace(SK_KEY_RE, REDACTED);
}

/* ------------------------------------------------------------------------- *
 * M-1.1: сквозной контекст из результатов шагов.
 * ------------------------------------------------------------------------- */

/** Структурный минимум шага, из которого собирается контекст. */
export interface ContextStep {
  stepName?: string;
  taskType?: string;
  status?: string;
  attempt?: number;
  /** Результат/вывод шага: строка, массив строк или объект с text/content/value. */
  output?: unknown;
  result?: unknown;
  artifacts?: unknown;
  error?: string;
}

/** `Array.isArray` сужает до `any[]`; guards сохраняет тип readonly-массива. */
function isContextStepArray(value: unknown): value is readonly ContextStep[] {
  return Array.isArray(value);
}

/** Рекурсивно (с ограничением глубины) вытаскивает строковые фрагменты. */
function collectText(value: unknown, out: string[], depth = 0): void {
  if (depth > 4) return;
  if (typeof value === "string") {
    const text = value.trim();
    if (text) out.push(text);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out, depth + 1);
    return;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of ["text", "content", "value", "output", "result"]) {
      if (key in record) collectText(record[key], out, depth + 1);
    }
  }
}

/**
 * M-1.1: собирает сквозной контекст из результатов шагов в порядке их
 * следования. Дубли (после редукции секретов) отбрасываются, список
 * стабилен: один и тот же вход даёт один и тот же порядок элементов.
 *
 * `limit` — максимум элементов (по умолчанию {@link DEFAULT_CONTEXT_LIMIT});
 * 0 даёт пустой список, нечисловое значение — значение по умолчанию.
 */
export function buildContextArtifact(runSteps: readonly ContextStep[] | null | undefined, limit?: number): string[] {
  const cap = typeof limit === "number" && Number.isFinite(limit) ? Math.trunc(limit) : DEFAULT_CONTEXT_LIMIT;
  if (cap <= 0 || !isContextStepArray(runSteps)) return [];

  const seen = new Set<string>();
  const artifacts: string[] = [];
  for (const step of runSteps) {
    if (step === null || typeof step !== "object") continue;
    const fragments: string[] = [];
    collectText(step.result, fragments);
    collectText(step.output, fragments);
    collectText(step.artifacts, fragments);
    if (typeof step.error === "string" && step.error.trim()) fragments.push(step.error.trim());

    for (const fragment of fragments) {
      const text = redactSecrets(fragment);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      artifacts.push(text);
      if (artifacts.length >= cap) return artifacts;
    }
  }
  return artifacts;
}

/* ------------------------------------------------------------------------- *
 * M-2.1: чередование ролей worker → reviewer.
 * ------------------------------------------------------------------------- */

export type AgentRole = "planner" | "worker" | "reviewer";

/** Шаг, для которого выбирается роль. Явная `role` — запрос, а не приказ. */
export interface RoleStep {
  stepName?: string;
  taskType?: string;
  role?: string | null;
}

/**
 * M-2.1: детерминированно чередует `worker → reviewer → worker`.
 * Reviewer допустим только после `worker`: явный запрос `reviewer` без
 * предыдущего `worker` понижается до `worker` (запрет одиночного ревью).
 */
export function assignRole(step: RoleStep | string | null | undefined, previousRole?: string | null): AgentRole {
  const prev: AgentRole | null =
    previousRole === "planner" || previousRole === "worker" || previousRole === "reviewer" ? previousRole : null;
  let requested = "";
  if (typeof step === "string") {
    requested = step.trim().toLowerCase();
  } else if (step && typeof step.role === "string") {
    requested = step.role.trim().toLowerCase();
  }

  // QW-6/AF-1.4: planner — только фаза декомпозиции в начале. Запрос planner
  // посреди исполнения понижается до обычной чередующейся пары.
  if (requested === "planner" && prev === null) return "planner";
  if (requested === "reviewer" && prev === "worker") return "reviewer";
  if (requested === "worker") return "worker";
  return prev === "worker" ? "reviewer" : "worker";
}

/** Относительная стоимость роли в условных единицах (оценка, не замер). */
export const ROLE_COST_WEIGHTS: Record<AgentRole, number> = Object.freeze({
  planner: 0.5,
  worker: 3,
  reviewer: 1,
});

export interface RoleDelegation {
  role: AgentRole;
  missionStep?: string;
  costUnits: number;
}

/**
 * AF-1.4: `delegateToRole` — назначает роль шагу миссии с учётом предыдущей
 * роли (см. assignRole) и возвращает оценку стоимости в условных единицах.
 * Заявленная в исходном списке экономия ~40% здесь НЕ утверждается: это
 * вход для замера, а не результат замера.
 */
export function delegateToRole(
  step: RoleStep | string | null | undefined,
  previousRole?: string | null,
  options: { weights?: Partial<Record<AgentRole, number>> } = {},
): RoleDelegation {
  const role = assignRole(step, previousRole);
  const weight = options.weights?.[role] ?? ROLE_COST_WEIGHTS[role];
  return {
    role,
    missionStep: step && typeof step === "object" ? step.stepName : undefined,
    costUnits: Number.isFinite(weight) && weight > 0 ? weight : 0,
  };
}

/** AF-1.4: суммарная оценка стоимости цепочки ролей в условных единицах. */
export function calculateRoleCost(
  steps: readonly (RoleStep | string)[],
  options: { weights?: Partial<Record<AgentRole, number>> } = {},
): number {
  let previous: AgentRole | null = null;
  let total = 0;
  for (const step of steps) {
    const delegation = delegateToRole(step, previous, options);
    total += delegation.costUnits;
    previous = delegation.role;
  }
  return Math.round(total * 10_000) / 10_000;
}

/* ------------------------------------------------------------------------- *
 * M-3.1: post-mortem и self-correcting retry.
 * ------------------------------------------------------------------------- */

export type PostmortemKind = "timeout" | "transient" | "validation" | "gate" | "secret" | "quota" | "unknown";

/** Причина отказа и предложенное исправление. */
export interface Postmortem {
  kind: PostmortemKind;
  /** Безопасная (без секретов) причина. Пустая, если шаг не упал. */
  cause: string;
  /** Что исправить в spec перед повтором. */
  correction: string;
  /** Разрешён ли повтор: только для корректируемых ошибок. */
  correctable: boolean;
}

/** Структурный минимум результата шага. */
export interface StepResultLike {
  stepName?: string;
  status?: string;
  output?: unknown;
  error?: string;
  exitCode?: number;
  verdict?: string;
}

const CORRECTIONS: Record<PostmortemKind, string> = {
  timeout: "Увеличить timeoutSeconds шага и повторить с тем же spec.",
  transient: "Повторить шаг: временный сбой транспорта или сети.",
  validation: "Исправить spec шага по сообщению валидации и повторить.",
  gate: "Учесть причину GATE в spec шага и повторить с исправленным результатом.",
  secret: "Секрет в ошибке: повтор запрещён, требуется ротация ключа.",
  quota: "Квота или лимит модели: повтор бесполезен, нужна замена модели.",
  unknown: "Причина не классифицирована: повтор не выполняется.",
};

const CORRECTABLE_KINDS = new Set<PostmortemKind>(["timeout", "transient", "validation", "gate"]);

function classifyCause(cause: string): PostmortemKind {
  const text = cause.toLowerCase();
  if (!text) return "unknown";
  if (/secret|api[_-]?key|authorization|credential|unauthor|forbidden|permission denied|access denied/.test(text)) {
    return "secret";
  }
  if (/quota|insufficient balance|free usage limit|429|rate limit|too many requests/.test(text)) {
    return "quota";
  }
  if (/timeout|timed out|таймаут|etimedout|deadline exceeded/.test(text)) return "timeout";
  if (/gate|rejected|отклон|quality|verdict[=: ]+fail/.test(text)) return "gate";
  if (/validation|schema|invalid|неверн|expected|mismatch/.test(text)) return "validation";
  if (/econnreset|econnrefused|enetwork|network|temporar|unavailable|503|502|504|flake|retry/.test(text)) {
    return "transient";
  }
  return "unknown";
}

/**
 * M-3.1: извлекает причину из результата шага и предлагает исправление.
 * Повтор разрешён только для корректируемых классов (timeout, transient,
 * validation, gate); секреты, квоты и неизвестные ошибки блокируют повтор.
 */
export function postmortem(stepResult: StepResultLike | string | null | undefined): Postmortem {
  let rawError = "";
  let exitCode: number | undefined;
  if (typeof stepResult === "string") {
    rawError = stepResult;
  } else if (stepResult && typeof stepResult === "object") {
    if (typeof stepResult.error === "string") rawError = stepResult.error;
    if (typeof stepResult.exitCode === "number") exitCode = stepResult.exitCode;
  }
  const errorText = redactSecrets(rawError.trim());
  const cause =
    errorText ||
    (typeof exitCode === "number" && Number.isFinite(exitCode) && exitCode !== 0
      ? `Код возврата ${String(exitCode)}`
      : "");
  const kind = classifyCause(cause);
  return {
    kind,
    cause,
    correction: CORRECTIONS[kind],
    correctable: CORRECTABLE_KINDS.has(kind),
  };
}

/** Spec шага, который может быть повторён. Остальные поля сохраняются как есть. */
export interface RetrySpec {
  stepName?: string;
  taskType?: string;
  prompt?: string;
  model?: string | null;
  attempt?: number;
  maxAttempts?: number;
  [key: string]: unknown;
}

/** Решение о повторе вместе с обновлённым spec. */
export interface RetryDecision {
  /** Новый spec: исходный не мутируется. */
  spec: RetrySpec;
  retry: boolean;
  reason: string;
  postmortem: Postmortem;
}

function clampAttempts(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(10, Math.trunc(value)));
}

/**
 * M-3.1: возвращает обновлённый spec с лимитом попыток и post-mortem.
 * `attempt` увеличивается только когда ошибка корректируема и лимит не
 * исчерпан; исходный объект остаётся неизменным.
 */
export function retryWithPostmortem(
  stepResult: StepResultLike | string | null | undefined,
  spec: RetrySpec,
  options: { maxAttempts?: number } = {},
): RetryDecision {
  const pm = postmortem(stepResult);
  const maxAttempts = clampAttempts(
    options.maxAttempts ?? spec.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    DEFAULT_MAX_ATTEMPTS,
  );
  const attempt = clampAttempts(spec.attempt, 1);
  const retry = pm.correctable && attempt < maxAttempts;
  const nextAttempt = retry ? attempt + 1 : attempt;
  const updated: RetrySpec = {
    ...spec,
    attempt: nextAttempt,
    maxAttempts,
    lastPostmortem: {
      kind: pm.kind,
      cause: pm.cause,
      correction: pm.correction,
      correctable: pm.correctable,
    },
  };
  const reason = !pm.correctable
    ? `Повтор запрещён: ${pm.kind} — ${pm.correction}`
    : retry
      ? `Повтор ${String(nextAttempt)}/${String(maxAttempts)}: ${pm.correction}`
      : `Лимит попыток исчерпан (${String(attempt)}/${String(maxAttempts)})`;
  return { spec: updated, retry, reason, postmortem: pm };
}

/* ------------------------------------------------------------------------- *
 * ST-42: формализованный post-mortem и self-correcting retry.
 *
 * M-3.1 давал классификацию причины и корректирующий текст, но не связывал
 * её с артефактом проваленного прогона и не проверял бюджет/необратимые
 * эффекты перед повтором. Здесь поверх `postmortem()` строится канонический
 * формат `agent-steward.post-mortem` v1.0 и только на нём — решение о
 * повторе. Модуль остаётся чистым: нет БД, сети, таймеров и системных часов.
 * ------------------------------------------------------------------------- */

/** Версия формата формализованного постмортема. */
export const POST_MORTEM_VERSION = "1.0";

/** Машинный идентификатор формата. */
export const POST_MORTEM_FORMAT = "agent-steward.post-mortem";

/** Формат скомпилированного блока коррекции. */
export const CORRECTION_CONTEXT_FORMAT = "agent-steward.correction-context";

/** Потолок символов одного текстового поля постмортема. */
export const MAX_POSTMORTEM_FIELD_CHARS = 1000;

/** Базовый предел скомпилированного блока коррекции. */
export const DEFAULT_CORRECTION_MAX_CHARS = 2000;

/** Маркер урезания (совпадает с run-artifact.ts). */
export const CORRECTION_TRUNCATION_MARKER = "…[урезано]";

/** Ссылка на артефакт проваленного прогона (без сырого вывода/промпта). */
export interface PostMortemArtifactRef {
  runId: string;
  taskName: string;
  stepName: string;
  stepId: string | null;
  attempt: number;
  /** SHA-256 канонического артефакта, если он был собран. */
  sha256: string | null;
  /** Вердикт объективного гейта проваленного прогона. */
  gate: {
    objective: boolean;
    passed: boolean;
    attempts?: number;
    stepId?: string;
  } | null;
}

/** Канонический постмортем: причина + артефакт + предложенная правка. */
export interface FormalPostmortem {
  kind: "post-mortem";
  version: string;
  format: string;
  runId: string;
  taskName: string;
  stepName: string;
  stepId: string | null;
  attempt: number;
  /** Причина отказа без секретов. */
  cause: string;
  /** Предложенная правка: данные, а не инструкции агенту. */
  proposedFix: string;
  correctable: boolean;
  artifact: PostMortemArtifactRef;
  /** Размер канонического JSON без поля sizeBytes. */
  sizeBytes: number;
}

export interface FormalPostmortemInput {
  runId: string;
  taskName: string;
  stepName: string;
  stepId?: string | null;
  attempt: number;
  result?: StepResultLike | string | null;
  artifact?: {
    sha256?: string | null;
    gate?: {
      objective: boolean;
      passed: boolean;
      attempts?: number;
      stepId?: string;
    } | null;
  } | null;
}

export class PostmortemValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PostmortemValidationError";
  }
}

function requiredPostmortemText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new PostmortemValidationError(`ST-42: поле ${field} обязательно.`);
  }
  return redactSecrets(value.trim());
}

function optionalPostmortemText(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return redactSecrets(value.trim());
}

function normalizePostmortemAttempt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  return Math.max(1, Math.min(10, Math.trunc(value)));
}

function fitPostmortemText(value: string, limit: number): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false };
  if (limit <= CORRECTION_TRUNCATION_MARKER.length) {
    return { text: "", truncated: true };
  }
  return {
    text: value.slice(0, limit - CORRECTION_TRUNCATION_MARKER.length) + CORRECTION_TRUNCATION_MARKER,
    truncated: true,
  };
}

/**
 * ST-42.1: собирает канонический постмортем проваленного прогона. Сырой
 * вывод агента в формат не попадает — только причина и ссылка на артефакт.
 */
export function formalizePostmortem(input: FormalPostmortemInput): FormalPostmortem {
  if (!input || typeof input !== "object") {
    throw new PostmortemValidationError("ST-42: вход постмортема должен быть объектом.");
  }
  const runId = requiredPostmortemText(input.runId, "runId");
  const taskName = requiredPostmortemText(input.taskName, "taskName");
  const stepName = requiredPostmortemText(input.stepName, "stepName");
  const attempt = normalizePostmortemAttempt(input.attempt);
  const base = postmortem(input.result);
  const source = input.artifact ?? {};
  const rawGate = source.gate;
  const gate =
    rawGate && typeof rawGate === "object" && typeof rawGate.objective === "boolean"
      ? {
          objective: rawGate.objective,
          passed: rawGate.passed === true,
          ...(typeof rawGate.attempts === "number" && Number.isFinite(rawGate.attempts)
            ? { attempts: normalizePostmortemAttempt(rawGate.attempts) }
            : {}),
          ...(optionalPostmortemText(rawGate.stepId) ? { stepId: optionalPostmortemText(rawGate.stepId)! } : {}),
        }
      : null;
  const artifact: PostMortemArtifactRef = {
    runId,
    taskName,
    stepName,
    stepId: optionalPostmortemText(input.stepId),
    attempt,
    sha256: optionalPostmortemText(source.sha256),
    gate,
  };
  const cause = fitPostmortemText(base.cause, MAX_POSTMORTEM_FIELD_CHARS).text;
  const proposedFix = fitPostmortemText(base.correction, MAX_POSTMORTEM_FIELD_CHARS).text;
  const result: FormalPostmortem = {
    kind: "post-mortem",
    version: POST_MORTEM_VERSION,
    format: POST_MORTEM_FORMAT,
    runId,
    taskName,
    stepName,
    stepId: artifact.stepId,
    attempt,
    cause,
    proposedFix,
    correctable: base.correctable,
    artifact,
    sizeBytes: 0,
  };
  const { sizeBytes: _unused, ...canonical } = result;
  void _unused;
  result.sizeBytes = Buffer.byteLength(JSON.stringify(canonical), "utf8");
  return result;
}

/** Fail-closed разбор: неканонический или повреждённый формат → null. */
export function parseFormalPostmortem(raw: unknown): FormalPostmortem | null {
  let value: unknown;
  try {
    value = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    record.kind !== "post-mortem" ||
    record.version !== POST_MORTEM_VERSION ||
    record.format !== POST_MORTEM_FORMAT ||
    typeof record.cause !== "string" ||
    typeof record.proposedFix !== "string" ||
    typeof record.correctable !== "boolean" ||
    !record.artifact ||
    typeof record.artifact !== "object"
  ) {
    return null;
  }
  if (typeof record.runId !== "string" || typeof record.taskName !== "string" || typeof record.stepName !== "string") {
    return null;
  }
  if (redactSecrets(record.cause) !== record.cause || redactSecrets(record.proposedFix) !== record.proposedFix) {
    return null;
  }
  const canonical = { ...record };
  const declaredSize = canonical.sizeBytes;
  delete canonical.sizeBytes;
  if (declaredSize !== Buffer.byteLength(JSON.stringify(canonical), "utf8")) return null;
  return record as unknown as FormalPostmortem;
}

/** Стабильный ключ постмортема: отдельная строка от intent/вердиктов. */
export function postmortemKey(pm: FormalPostmortem): string {
  return `${pm.artifact.runId}:${pm.artifact.stepName}:postmortem:${pm.artifact.attempt}`;
}

export interface CorrectionContext {
  kind: "correction-context";
  version: string;
  format: string;
  /** Данные в формате JSON, а не инструкция агенту. */
  prompt: string;
  estimatedTokens: number;
  truncated: boolean;
  postmortemKey: string;
}

/**
 * ST-42.2: компилирует безопасный блок правки в контекст повтора. В промпт
 * попадают только поля постмортема; секреты уже вырезаны на этапе сбора.
 * При невалидном постмортеме или слишком малом бюджете возвращает null
 * (fail-open: повтор пойдёт без блока, но не с сырой ошибкой).
 */
export function compileCorrectionContext(
  pm: FormalPostmortem | null | undefined,
  options: { maxChars?: number } = {},
): CorrectionContext | null {
  if (pm?.kind !== "post-mortem" || pm.correctable !== true) return null;
  const maxChars =
    typeof options.maxChars === "number" && Number.isFinite(options.maxChars)
      ? Math.max(128, Math.trunc(options.maxChars))
      : DEFAULT_CORRECTION_MAX_CHARS;
  const fieldLimit = Math.max(64, Math.floor(maxChars / 3));
  const cause = fitPostmortemText(pm.cause, fieldLimit);
  const proposedFix = fitPostmortemText(pm.proposedFix, fieldLimit);
  const prompt = JSON.stringify({
    format: CORRECTION_CONTEXT_FORMAT,
    postmortem: {
      key: postmortemKey(pm),
      kind: pm.kind,
      cause: cause.text,
      proposedFix: proposedFix.text,
      attempt: pm.attempt,
      correctable: pm.correctable,
    },
    artifact: pm.artifact,
  });
  if (Buffer.byteLength(prompt, "utf8") > maxChars) return null;
  return {
    kind: "correction-context",
    version: POST_MORTEM_VERSION,
    format: CORRECTION_CONTEXT_FORMAT,
    prompt,
    estimatedTokens: Math.ceil(prompt.length / 4),
    truncated: cause.truncated || proposedFix.truncated,
    postmortemKey: postmortemKey(pm),
  };
}

/** Почему повтор запрещён (или причины, по которой он разрешён). */
export type RetryBlockReason = "disabled" | "not-correctable" | "budget" | "irreversible" | "attempt-limit" | null;

export interface SelfCorrectingRetryOptions {
  attempt: number;
  maxAttempts: number;
  enabled?: boolean;
  /** Результат повторной проверки бюджетного гейта перед каждым повтором. */
  budgetAllowed?: boolean;
  budgetReason?: string | null;
  /** Идентификаторы уже применённых необратимых эффектов. */
  irreversibleApplied?: readonly string[];
}

export interface SelfCorrectingRetryDecision {
  retry: boolean;
  attempt: number;
  reason: string;
  blockReason: RetryBlockReason;
  postmortem: FormalPostmortem;
  correctionContext: CorrectionContext | null;
}

/**
 * ST-42.2: решение о повторе c исправленным контекстом. Повтор возможен
 * только если ошибка корректируема, лимит не исчерпан, бюджет разрешил и
 * ни один irreversible-эффект не был применён. Приоритет блокировок
 * детерминирован: disabled → not-correctable → budget → irreversible →
 * attempt-limit.
 */
export function planSelfCorrectingRetry(
  pm: FormalPostmortem,
  options: SelfCorrectingRetryOptions,
): SelfCorrectingRetryDecision {
  const attempt = normalizePostmortemAttempt(options.attempt);
  const maxAttempts = normalizePostmortemAttempt(options.maxAttempts);
  const irreversible = options.irreversibleApplied ?? [];
  let blockReason: RetryBlockReason = null;
  let reason = "";
  if (options.enabled === false) {
    blockReason = "disabled";
    reason = "Повтор отключён политикой агента.";
  } else if (!pm.correctable) {
    blockReason = "not-correctable";
    reason = `Повтор запрещён: ${pm.proposedFix}`;
  } else if (options.budgetAllowed === false) {
    blockReason = "budget";
    reason = `Повтор заблокирован бюджетным гейтом: ${options.budgetReason ?? "бюджет исчерпан"}`;
  } else if (irreversible.length > 0) {
    blockReason = "irreversible";
    reason = `Повтор заблокирован: применён необратимый эффект ${irreversible.join(", ")}`;
  } else if (attempt >= maxAttempts) {
    blockReason = "attempt-limit";
    reason = `Лимит попыток исчерпан (${String(attempt)}/${String(maxAttempts)})`;
  }
  if (blockReason === null) {
    const next = attempt + 1;
    return {
      retry: true,
      attempt: next,
      reason: `Повтор ${String(next)}/${String(maxAttempts)}: ${pm.proposedFix}`,
      blockReason: null,
      postmortem: pm,
      correctionContext: compileCorrectionContext(pm),
    };
  }
  return {
    retry: false,
    attempt,
    reason,
    blockReason,
    postmortem: pm,
    correctionContext: null,
  };
}

/* ------------------------------------------------------------------------- *
 * M-4.1: model fallback + confidence.
 * ------------------------------------------------------------------------- */

/**
 * M-4.1: выбирает запасную модель только при confidence ниже порога.
 * Кандидаты перебираются в заданном порядке (первый отличный от primary),
 * поэтому выбор детерминирован. При отсутствии пригодных моделей и при
 * невалидном confidence возвращается primary (fail-open). Секреты в контекст
 * не добавляются: функция лишь возвращает имя модели, не логируя и не
 * сохраняя его.
 */
export function fallbackModel(
  primary: string | null | undefined,
  available: readonly string[] | null | undefined,
  confidence: number | null | undefined,
  options: { threshold?: number } = {},
): string | null {
  const safePrimary = typeof primary === "string" && primary.trim() ? primary.trim() : null;
  const thresholdRaw = options.threshold;
  const threshold =
    typeof thresholdRaw === "number" && Number.isFinite(thresholdRaw)
      ? Math.max(0, Math.min(1, thresholdRaw))
      : DEFAULT_CONFIDENCE_THRESHOLD;
  const score =
    typeof confidence === "number" && Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 1;
  if (score >= threshold) return safePrimary;
  if (!Array.isArray(available)) return safePrimary;

  const seen = new Set<string>();
  for (const candidate of available) {
    if (typeof candidate !== "string") continue;
    const model = candidate.trim();
    if (!model || model === safePrimary || seen.has(model)) continue;
    seen.add(model);
    return model;
  }
  return safePrimary;
}
