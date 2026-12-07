/**
 * ST-129.2: предохранитель переполнения контекста локальной модели.
 *
 * Ollama принимает запрос, даже когда промпт больше `num_ctx`, и падает уже
 * внутри llama-server:
 *
 *   request (10682 tokens) exceeds the available context size (8192)
 *
 * Для обёртки это выглядит как обычная ошибка/зависание без внятной причины.
 * Модуль заранее оценивает размер промпта, читает фактический `num_ctx` из
 * `/api/show` (и `context_length` загруженной модели из `/api/ps`) и либо
 * отказывает до запуска с причиной `ctx_overflow`, либо (по явному флагу)
 * пытается поднять контекст до следующей степени двойки.
 *
 * Чистые функции отделены от сети, чтобы правила покрывались юнит-тестами без
 * запущенной Ollama.
 */

import {
  findRunningModel,
  isLocalModelRef,
  parseOllamaPs,
  stripProviderPrefix,
  type OllamaRunningModel,
} from "./local-progress.js";
import {
  inferTaskClassFromTools,
  profileRefusal,
  resolveModelProfile,
  type LocalTaskClass,
  type ModelProfile,
} from "./model-profile.js";

export { inferTaskClassFromTools };
export type { LocalTaskClass };

export const LOCAL_CTX_DEFAULTS = {
  /**
   * Резерв под системный промпт OpenCode и описания инструментов. Наблюдение
   * PL-134: system prompt занимал ~10 700 токенов, поэтому дефолтный num_ctx
   * 8192 переполнялся ещё до текста задачи.
   */
  systemTokens: 11000,
  /** Запас на токенизацию, служебные сообщения и неточность оценки. */
  safetyTokens: 512,
  /** Меньше этого контекст поднимать бессмысленно. */
  minNumCtx: 2048,
  /** Верхняя граница авто-подъёма: защита от случайного 1M-контекста. */
  maxNumCtx: 131072,
  /** Таймаут запросов `/api/show`, `/api/ps`, `/api/generate`. */
  timeoutMs: 1500,
  ollamaBaseUrl: "http://127.0.0.1:11434",
  /** Бюджет VRAM для проверки авто-подъёма (8 ГиБ по умолчанию). */
  vramBytes: 8 * 1024 * 1024 * 1024,
} as const;

export interface LocalCtxPolicy {
  enabled: boolean;
  systemTokens: number;
  safetyTokens: number;
  minNumCtx: number;
  maxNumCtx: number;
  /** Разрешить best-effort подъём num_ctx через `/api/generate`. */
  autoRaise: boolean;
  timeoutMs: number;
  ollamaBaseUrl: string;
  vramBytes: number;
}

export type LocalCtxStatus = "ok" | "overflow" | "unknown" | "not_local" | "disabled" | "unsupported";

export interface LocalCtxShowInfo {
  /** Эффективный num_ctx из `parameters` или `model_info.*.context_length`. */
  numCtx: number | null;
}

export interface LocalCtxFitResult {
  status: LocalCtxStatus;
  model: string;
  promptTokens: number;
  systemTokens: number;
  safetyTokens: number;
  requiredTokens: number;
  availableTokens: number | null;
  /** Следующая степень двойки, покрывающая requiredTokens. */
  suggestedNumCtx: number | null;
  /** Оценка VRAM после подъёма контекста (только если модель загружена). */
  estimatedVramBytes: number | null;
  fitsVram: boolean | null;
  /** Причина/подсказка для лога и dry_run. */
  hint: string;
  /** ST-129.10: класс задачи, для которого проверялся профиль. */
  taskClass?: LocalTaskClass;
  /** ST-129.10: профиль возможностей модели (null для облачной). */
  profile: ModelProfile | null;
  /** Контекст был поднят до запуска. */
  raised?: boolean;
  /** Ошибка сети/парсинга, если status=unknown. */
  error?: string;
}

export interface CtxFetchResponse {
  ok: boolean;
  status?: number;
  json: () => Promise<unknown>;
}

export type CtxFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<CtxFetchResponse>;

function toPositiveInt(value: unknown, fallback: number, minimum: number): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.trunc(parsed));
}

function toBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

/** Резолвит политику из env. Все ключи опциональны и fail-open. */
export function resolveLocalCtxPolicy(env: Record<string, string | undefined> = process.env): LocalCtxPolicy {
  const vramRaw =
    typeof env.AGENT_STEWARD_VRAM_BYTES === "string" && /^\d+$/.test(env.AGENT_STEWARD_VRAM_BYTES.trim())
      ? Number(env.AGENT_STEWARD_VRAM_BYTES.trim())
      : NaN;
  return {
    enabled: toBool(env.AGENT_STEWARD_CTX_GUARD, true),
    systemTokens: toPositiveInt(env.AGENT_STEWARD_CTX_SYSTEM_TOKENS, LOCAL_CTX_DEFAULTS.systemTokens, 0),
    safetyTokens: toPositiveInt(env.AGENT_STEWARD_CTX_SAFETY_TOKENS, LOCAL_CTX_DEFAULTS.safetyTokens, 0),
    minNumCtx: toPositiveInt(env.AGENT_STEWARD_CTX_MIN, LOCAL_CTX_DEFAULTS.minNumCtx, 512),
    maxNumCtx: toPositiveInt(env.AGENT_STEWARD_CTX_MAX, LOCAL_CTX_DEFAULTS.maxNumCtx, 2048),
    autoRaise: toBool(env.AGENT_STEWARD_CTX_AUTORAISE, false),
    timeoutMs: toPositiveInt(env.AGENT_STEWARD_CTX_TIMEOUT_MS, LOCAL_CTX_DEFAULTS.timeoutMs, 100),
    ollamaBaseUrl: (env.AGENT_STEWARD_OLLAMA_URL || LOCAL_CTX_DEFAULTS.ollamaBaseUrl).replace(/\/+$/, ""),
    vramBytes: Number.isFinite(vramRaw) && vramRaw > 0 ? Math.trunc(vramRaw) : LOCAL_CTX_DEFAULTS.vramBytes,
  };
}

/**
 * Оценка токенов без токенизатора. ASCII считаем по 4 символа на токен,
 * не-ASCII (кириллица, CJK) — по 2, чтобы не занизить русские промпты.
 */
export function estimatePromptTokens(text: string | undefined | null): number {
  if (!text) return 0;
  let units = 0;
  for (const char of text) {
    units += char.codePointAt(0)! > 127 ? 2 : 1;
  }
  return Math.ceil(units / 4);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Разбирает ответ `/api/show`. Устойчив к строке JSON, объекту и мусору. */
export function parseOllamaShow(body: unknown): LocalCtxShowInfo {
  let payload: unknown = body;
  if (typeof body === "string") {
    try {
      payload = JSON.parse(body);
    } catch {
      return { numCtx: null };
    }
  }
  const record = asRecord(payload);
  if (!record) return { numCtx: null };

  let numCtx: number | null = null;
  const parameters = record.parameters;
  if (typeof parameters === "string") {
    const match = /^\s*num_ctx\s+(\d+)\s*$/im.exec(parameters);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed) && parsed > 0) numCtx = Math.trunc(parsed);
    }
  } else if (Array.isArray(parameters)) {
    for (const line of parameters) {
      if (typeof line !== "string") continue;
      const match = /^\s*num_ctx\s+(\d+)\s*$/i.exec(line);
      if (match) {
        const parsed = Number(match[1]);
        if (Number.isFinite(parsed) && parsed > 0) numCtx = Math.trunc(parsed);
      }
    }
  }

  const modelInfo = asRecord(record.model_info);
  if (numCtx == null && modelInfo) {
    // `model_info.*.context_length` — архитектурный максимум модели, а не
    // настроенный num_ctx. Если Modelfile явно задал num_ctx, он и является
    // фактическим окном; максимум используем только как fallback.
    for (const [key, value] of Object.entries(modelInfo)) {
      if (!key.endsWith(".context_length") && key !== "context_length") continue;
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
      // Берём максимум: у некоторых моделей несколько архитектурных записей.
      numCtx = Math.max(numCtx ?? 0, Math.trunc(value));
    }
  }
  if (numCtx == null && typeof record.context_length === "number" && record.context_length > 0) {
    numCtx = Math.trunc(record.context_length);
  }
  return { numCtx };
}

/** Следующая степень двойки, не меньшая значения. */
export function nextPowerOfTwo(value: number): number {
  if (!Number.isFinite(value) || value <= 1) return 1;
  return 2 ** Math.ceil(Math.log2(value));
}

function estimateVram(running: OllamaRunningModel | undefined, suggestedNumCtx: number | null): number | null {
  if (!running || running.sizeVram <= 0 || !running.contextLength || !suggestedNumCtx) return null;
  return Math.ceil((running.sizeVram * suggestedNumCtx) / running.contextLength);
}

/**
 * Чистое решение: помещается ли промпт в контекст. `show` и `ps` — уже
 * разобранные/сырые ответы Ollama.
 */
export function evaluateCtxFit(input: {
  model: string | undefined | null;
  prompt: string;
  show: unknown;
  ps?: unknown;
  policy: LocalCtxPolicy;
  /** ST-129.10: если задан, профиль модели проверяется до расчёта ctx. */
  taskClass?: LocalTaskClass;
}): LocalCtxFitResult {
  const model = (input.model ?? "").trim();
  const empty: LocalCtxFitResult = {
    status: "not_local",
    model,
    promptTokens: estimatePromptTokens(input.prompt),
    systemTokens: input.policy.systemTokens,
    safetyTokens: input.policy.safetyTokens,
    requiredTokens: 0,
    availableTokens: null,
    suggestedNumCtx: null,
    estimatedVramBytes: null,
    fitsVram: null,
    hint: "",
    taskClass: input.taskClass,
    profile: null,
  };
  if (!isLocalModelRef(model)) return empty;
  if (!input.policy.enabled) {
    return { ...empty, status: "disabled", hint: "ST-129.2: проверка контекста отключена (AGENT_STEWARD_CTX_GUARD=0)" };
  }

  const show = parseOllamaShow(input.show);
  const profile = resolveModelProfile(model, { numCtx: show.numCtx });
  const running = findRunningModel(parseOllamaPs(input.ps), model);
  // Загруженная модель знает фактический context_length точнее, чем Modelfile.
  const available = running?.contextLength && running.contextLength > 0 ? running.contextLength : show.numCtx;
  const promptTokens = estimatePromptTokens(input.prompt);
  const required = promptTokens + input.policy.systemTokens + input.policy.safetyTokens;
  const base: LocalCtxFitResult = {
    ...empty,
    promptTokens,
    requiredTokens: required,
    availableTokens: available,
    profile,
  };

  // ST-129.10: класс задачи проверяется раньше контекста — отказ не должен
  // зависеть от того, загружена ли модель и ответила ли Ollama.
  if (input.taskClass) {
    const refusal = profileRefusal(profile, input.taskClass);
    if (refusal) return { ...base, status: "unsupported", hint: refusal };
  }

  if (!available || available <= 0) {
    return {
      ...base,
      status: "unknown",
      hint: "ST-129.2: не удалось прочитать num_ctx из /api/show — проверка контекста пропущена",
      error: "num_ctx not found",
    };
  }

  const suggested = Math.max(input.policy.minNumCtx, nextPowerOfTwo(required));
  const estimatedVram = estimateVram(running, suggested);
  const fitsVram = estimatedVram == null ? null : estimatedVram <= input.policy.vramBytes;

  if (required <= available) {
    return {
      ...base,
      status: "ok",
      suggestedNumCtx: suggested,
      estimatedVramBytes: estimatedVram,
      fitsVram,
      hint: `ST-129.2: контекст помещается: ~${required} из ${available} токенов`,
    };
  }

  return {
    ...base,
    status: "overflow",
    suggestedNumCtx: suggested > input.policy.maxNumCtx ? input.policy.maxNumCtx : suggested,
    estimatedVramBytes: estimatedVram,
    fitsVram,
    hint: formatCtxOverflowReason({
      ...base,
      status: "overflow",
      suggestedNumCtx: suggested > input.policy.maxNumCtx ? input.policy.maxNumCtx : suggested,
      estimatedVramBytes: estimatedVram,
      fitsVram,
      hint: "",
    }),
  };
}

/** Короткая причина для лога/history/dry_run. */
export function formatCtxOverflowReason(result: LocalCtxFitResult): string {
  const model = result.model || "local";
  const available = result.availableTokens ?? 0;
  const shortfall = Math.max(0, result.requiredTokens - available);
  const suggested = result.suggestedNumCtx ?? nextPowerOfTwo(result.requiredTokens);
  const vram =
    result.estimatedVramBytes == null
      ? ""
      : `; оценка VRAM после подъёма ~${(result.estimatedVramBytes / 1024 ** 3).toFixed(1)} ГиБ` +
        (result.fitsVram === false ? " (не помещается в бюджет)" : "");
  return (
    `ST-129.2: ctx_overflow: промпт ~${result.promptTokens} + системный резерв ${result.systemTokens} + запас ${result.safetyTokens} = ${result.requiredTokens} токенов, ` +
    `а num_ctx=${available} (модель ${model}). Не хватает ${shortfall} токенов. ` +
    `Поднимите num_ctx до ${suggested} (OLLAMA_CONTEXT_LENGTH/Modelfile) или сократите промпт${vram}.`
  );
}

/** Причина блокировки запуска: переполнение контекста или неподдержанный класс. */
export function formatCtxBlockReason(result: LocalCtxFitResult): string {
  return result.status === "unsupported" ? result.hint : formatCtxOverflowReason(result);
}

async function fetchJson(
  fetchImpl: CtxFetch,
  url: string,
  init: { method?: string; body?: string } | undefined,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      ...init,
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status ?? "error"}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Best-effort подъём контекста: preload модели с нужным num_ctx. */
async function raiseContext(fetchImpl: CtxFetch, policy: LocalCtxPolicy, model: string, numCtx: number): Promise<void> {
  await fetchJson(
    fetchImpl,
    `${policy.ollamaBaseUrl}/api/generate`,
    {
      method: "POST",
      body: JSON.stringify({
        model: stripProviderPrefix(model),
        prompt: "",
        stream: false,
        keep_alive: "5m",
        options: { num_ctx: numCtx },
      }),
    },
    Math.max(policy.timeoutMs, 30000),
  );
}

/**
 * Сетевой preflight. Ошибки Ollama не блокируют запуск: статус `unknown`,
 * решение остаётся за обёрткой/пользователем.
 */
export async function preflightLocalContext(input: {
  model: string | undefined | null;
  prompt: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: CtxFetch;
  /** ST-129.10: класс задачи для проверки профиля модели. */
  taskClass?: LocalTaskClass;
}): Promise<LocalCtxFitResult> {
  const policy = resolveLocalCtxPolicy(input.env ?? process.env);
  const model = (input.model ?? "").trim();
  if (!isLocalModelRef(model)) {
    return evaluateCtxFit({ model, prompt: input.prompt, show: null, policy, taskClass: input.taskClass });
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  let show: unknown = null;
  let ps: unknown = null;
  try {
    show = await fetchJson(
      fetchImpl,
      `${policy.ollamaBaseUrl}/api/show`,
      { method: "POST", body: JSON.stringify({ name: stripProviderPrefix(model) }) },
      policy.timeoutMs,
    );
  } catch (err) {
    const failed = evaluateCtxFit({ model, prompt: input.prompt, show: null, policy, taskClass: input.taskClass });
    // Класс задачи известен профилю без сети: не маскируем отказ статусом unknown.
    if (failed.status === "unsupported") return failed;
    return {
      ...failed,
      status: "unknown",
      error: err instanceof Error ? err.message : String(err),
      hint: `ST-129.2: Ollama /api/show недоступен (${err instanceof Error ? err.message : String(err)}) — проверка контекста пропущена`,
    };
  }
  try {
    ps = await fetchJson(fetchImpl, `${policy.ollamaBaseUrl}/api/ps`, undefined, policy.timeoutMs);
  } catch {
    ps = null;
  }

  let result = evaluateCtxFit({ model, prompt: input.prompt, show, ps, policy, taskClass: input.taskClass });
  if (result.status !== "overflow" || !policy.autoRaise || !result.suggestedNumCtx) return result;
  if (result.fitsVram === false) return result;

  try {
    await raiseContext(fetchImpl, policy, model, result.suggestedNumCtx);
    ps = await fetchJson(fetchImpl, `${policy.ollamaBaseUrl}/api/ps`, undefined, policy.timeoutMs);
    const raised = evaluateCtxFit({ model, prompt: input.prompt, show, ps, policy, taskClass: input.taskClass });
    if (raised.status === "ok") return { ...raised, raised: true };
    result = raised;
  } catch (err) {
    result = {
      ...result,
      error: err instanceof Error ? err.message : String(err),
      hint: `${result.hint} Авто-подъём не удался: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return result;
}
