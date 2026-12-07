/**
 * ST-129.14: канарейка локальной модели.
 *
 * Короткий детерминированный prompt без инструментов проверяет, что модель
 * действительно отвечает, загружена в VRAM и имеет достаточный num_ctx. Это
 * дешевле, чем узнать о холодной/битой модели на дорогом gate-прогоне.
 */

import {
  findRunningModel,
  modelNamesMatch,
  parseOllamaPs,
  stripProviderPrefix,
  type OllamaRunningModel,
} from "./local-progress.js";
import { parseOllamaShow, resolveLocalCtxPolicy } from "./local-ctx.js";
import { evaluateGpuOffload, type GpuOffloadResult } from "./local-vram.js";
import { resolveModelProfile } from "./model-profile.js";

export const DEFAULT_PROBE_MODEL = "mimo-v2.6:9b";

export const PROBE_PROMPT = "Ответь ровно одним словом: OK";
export const PROBE_CACHE_TTL_MS = 10 * 60 * 1000;

export type ProbeStatus =
  "ok" | "not_loaded" | "model_missing" | "cpu_offload" | "ctx_too_small" | "no_first_token" | "unknown";

/** Понятные причины провала канарейки. */
export type ProbeReason = "model_missing" | "cpu_offload" | "ctx_too_small" | "no_first_token";

export interface ProbeGeneration {
  ok: boolean;
  durationMs: number;
  response: string | null;
}

export interface LocalModelProbeResult {
  status: ProbeStatus;
  reason: ProbeReason | null;
  model: string;
  message: string;
  cached: boolean;
  loadRequested: boolean;
  loaded: boolean;
  numCtx: number | null;
  requiredNumCtx: number;
  gpu: GpuOffloadResult | null;
  generation: ProbeGeneration | null;
  firstTokenMs: number | null;
}

export interface LocalModelProbeOptions {
  model?: string;
  baseUrl?: string;
  ctx?: number;
  load?: boolean;
  force?: boolean;
  timeoutMs?: number;
  json?: boolean;
}

export interface ProbeDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface ProbeEvaluationInput {
  model: string;
  installed: boolean;
  loaded: boolean;
  loadRequested: boolean;
  numCtx: number | null;
  requiredNumCtx: number;
  gpu: GpuOffloadResult | null;
  generation: ProbeGeneration | null;
  generateAttempted: boolean;
  cached?: boolean;
}

export function parseLocalModelProbeArgs(argv: string[]): LocalModelProbeOptions {
  const options: LocalModelProbeOptions = { json: argv.includes("--json"), load: true };
  let model: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = (): string | undefined => {
      const value = argv[index + 1];
      if (value !== undefined && !value.startsWith("-")) {
        index += 1;
        return value;
      }
      return undefined;
    };
    if (arg === "--model") model = next() ?? model;
    else if (arg === "--base-url") options.baseUrl = next();
    else if (arg === "--ctx") {
      const parsed = Number(next());
      if (Number.isFinite(parsed) && parsed > 0) options.ctx = Math.floor(parsed);
    } else if (arg === "--timeout-ms") {
      const parsed = Number(next());
      if (Number.isFinite(parsed) && parsed > 0) options.timeoutMs = Math.floor(parsed);
    } else if (arg === "--no-load") options.load = false;
    else if (arg === "--load") options.load = true;
    else if (arg === "--force") options.force = true;
    else if (!arg.startsWith("-") && !model) model = arg;
  }
  options.model = model;
  return options;
}

export function requiredCtxForModel(model: string, explicit?: number): number {
  if (explicit && explicit > 0) return Math.floor(explicit);
  return resolveModelProfile(model)?.recommendedNumCtx ?? 4096;
}

function result(
  input: ProbeEvaluationInput,
  status: ProbeStatus,
  reason: ProbeReason | null,
  message: string,
): LocalModelProbeResult {
  return {
    status,
    reason,
    model: input.model,
    message,
    cached: input.cached ?? false,
    loadRequested: input.loadRequested,
    loaded: input.loaded,
    numCtx: input.numCtx,
    requiredNumCtx: input.requiredNumCtx,
    gpu: input.gpu,
    generation: input.generation,
    firstTokenMs: input.generation?.ok ? input.generation.durationMs : null,
  };
}

/**
 * Чистая оценка состояния. Порядок важен: сначала дешёвые причины
 * (нет модели, маленький ctx), затем GPU, затем фактический ответ.
 */
export function evaluateProbeState(input: ProbeEvaluationInput): LocalModelProbeResult {
  if (!input.installed) {
    return result(input, "model_missing", "model_missing", `модель ${input.model} не найдена в Ollama`);
  }
  if (input.numCtx !== null && input.numCtx < input.requiredNumCtx) {
    return result(
      input,
      "ctx_too_small",
      "ctx_too_small",
      `num_ctx=${input.numCtx} меньше требуемого ${input.requiredNumCtx}`,
    );
  }
  if (!input.loaded && !input.loadRequested) {
    return result(input, "not_loaded", null, "модель установлена, но не загружена — готова к загрузке");
  }
  if (input.gpu?.gpuPercent != null && !input.gpu.fullyOnGpu) {
    const percent = input.gpu.gpuPercent.toFixed(1);
    return result(input, "cpu_offload", "cpu_offload", `модель загружена только на ${percent}% GPU`);
  }
  if (input.generateAttempted && (!input.generation || !input.generation.ok || !input.generation.response?.trim())) {
    return result(input, "no_first_token", "no_first_token", "модель загружена, но не вернула первый токен");
  }
  if (input.generateAttempted && input.generation?.ok && input.gpu?.fullyOnGpu) {
    return result(input, "ok", null, `модель отвечает, первый токен за ${input.generation.durationMs} мс`);
  }
  if (input.generateAttempted) {
    return result(input, "unknown", null, "модель отвечает, но /api/ps не подтвердил 100% GPU");
  }
  return result(input, "unknown", null, "недостаточно данных для проверки модели");
}

export function formatProbeReport(probe: LocalModelProbeResult): string {
  const prefix = `ST-129.14: ${probe.model}`;
  const cacheNote = probe.cached ? " (кэш 10 мин)" : "";
  switch (probe.status) {
    case "ok":
      return `${prefix} готова к работе: ${probe.message}${cacheNote}`;
    case "not_loaded":
      return `${prefix} установлена, но не загружена — готова к загрузке${cacheNote}`;
    case "model_missing":
      return `${prefix} не найдена в Ollama; выполните agent-steward local-model setup${cacheNote}`;
    case "cpu_offload":
      return `${prefix} загружена с CPU-offload: ${probe.message}${cacheNote}`;
    case "ctx_too_small":
      return `${prefix}: ${probe.message}; пересоздайте с --ctx ${probe.requiredNumCtx}${cacheNote}`;
    case "no_first_token":
      return `${prefix} загружена, но не отвечает: ${probe.message}${cacheNote}`;
    default:
      return `${prefix}: ${probe.message}${cacheNote}`;
  }
}

interface ProbeCacheEntry {
  at: number;
  result: LocalModelProbeResult;
}

const probeCache = new Map<string, ProbeCacheEntry>();

export function clearProbeCache(): void {
  probeCache.clear();
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

interface TagsBody {
  models?: { name?: string }[];
}

function tagNames(body: unknown): string[] {
  const models = (body as TagsBody | null)?.models;
  if (!Array.isArray(models)) return [];
  return models.map((model) => model?.name ?? "").filter(Boolean);
}

function probePolicy(options: LocalModelProbeOptions) {
  return resolveLocalCtxPolicy({
    ...process.env,
    AGENT_STEWARD_OLLAMA_URL: options.baseUrl ?? process.env.AGENT_STEWARD_OLLAMA_URL,
  });
}

export async function runLocalModelProbe(
  options: LocalModelProbeOptions = {},
  deps: ProbeDeps = {},
): Promise<LocalModelProbeResult> {
  const model = (options.model?.trim() || DEFAULT_PROBE_MODEL).replace(/^ollama\//i, "");
  const policy = probePolicy(options);
  const baseUrl = (options.baseUrl ?? policy.ollamaBaseUrl).replace(/\/+$/, "");
  const timeoutMs = Math.max(500, options.timeoutMs ?? Math.max(policy.timeoutMs, 5_000));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const loadRequested = options.load !== false;
  const requiredNumCtx = requiredCtxForModel(model, options.ctx);
  const cacheKey = `${baseUrl}|${model}|${loadRequested}|${requiredNumCtx}`;

  if (!options.force) {
    const hit = probeCache.get(cacheKey);
    if (hit && now() - hit.at < PROBE_CACHE_TTL_MS) {
      return { ...hit.result, cached: true };
    }
  }

  try {
    const version = await fetchJson(fetchImpl, `${baseUrl}/api/version`, { method: "GET" }, timeoutMs);
    if (!version.ok) {
      return {
        ...result(
          {
            model,
            installed: false,
            loaded: false,
            loadRequested,
            numCtx: null,
            requiredNumCtx,
            gpu: null,
            generation: null,
            generateAttempted: false,
          },
          "unknown",
          null,
          `Ollama /api/version: HTTP ${version.status}`,
        ),
      };
    }
  } catch (error) {
    return {
      ...result(
        {
          model,
          installed: false,
          loaded: false,
          loadRequested,
          numCtx: null,
          requiredNumCtx,
          gpu: null,
          generation: null,
          generateAttempted: false,
        },
        "unknown",
        null,
        `Ollama недоступна: ${error instanceof Error ? error.message : String(error)}`,
      ),
    };
  }

  let installed = false;
  try {
    const tags = await fetchJson(fetchImpl, `${baseUrl}/api/tags`, { method: "GET" }, timeoutMs);
    installed = tagNames(tags.body).some((name) => modelNamesMatch(name, model));
  } catch (error) {
    return {
      ...result(
        {
          model,
          installed: false,
          loaded: false,
          loadRequested,
          numCtx: null,
          requiredNumCtx,
          gpu: null,
          generation: null,
          generateAttempted: false,
        },
        "unknown",
        null,
        `не удалось прочитать /api/tags: ${error instanceof Error ? error.message : String(error)}`,
      ),
    };
  }

  const emptyEvaluation = {
    model,
    installed,
    loaded: false,
    loadRequested,
    numCtx: null,
    requiredNumCtx,
    gpu: null,
    generation: null,
    generateAttempted: false,
  };
  if (!installed) {
    const missing = evaluateProbeState(emptyEvaluation);
    probeCache.set(cacheKey, { at: now(), result: missing });
    return missing;
  }

  let numCtx: number | null = null;
  try {
    const show = await fetchJson(
      fetchImpl,
      `${baseUrl}/api/show`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: stripProviderPrefix(model) }),
      },
      timeoutMs,
    );
    numCtx = parseOllamaShow(show.body).numCtx;
  } catch {
    numCtx = null;
  }

  let running: OllamaRunningModel | null = null;
  let gpu: GpuOffloadResult | null = null;
  try {
    const ps = await fetchJson(fetchImpl, `${baseUrl}/api/ps`, { method: "GET" }, timeoutMs);
    running = findRunningModel(parseOllamaPs(ps.body), model) ?? null;
    gpu = evaluateGpuOffload(running ?? null);
  } catch {
    running = null;
    gpu = null;
  }

  const evaluation = {
    ...emptyEvaluation,
    loaded: Boolean(running),
    numCtx,
    gpu,
  };

  if (numCtx !== null && numCtx < requiredNumCtx) {
    const small = evaluateProbeState({ ...evaluation, generateAttempted: false });
    probeCache.set(cacheKey, { at: now(), result: small });
    return small;
  }
  if (!running && !loadRequested) {
    const notLoaded = evaluateProbeState({ ...evaluation, generateAttempted: false });
    probeCache.set(cacheKey, { at: now(), result: notLoaded });
    return notLoaded;
  }
  if (running && gpu?.gpuPercent != null && !gpu.fullyOnGpu) {
    const offload = evaluateProbeState({ ...evaluation, generateAttempted: false });
    probeCache.set(cacheKey, { at: now(), result: offload });
    return offload;
  }

  const started = now();
  let generation: ProbeGeneration | null = null;
  try {
    const response = await fetchJson(
      fetchImpl,
      `${baseUrl}/api/generate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: stripProviderPrefix(model),
          prompt: PROBE_PROMPT,
          stream: false,
          keep_alive: "5m",
          options: { num_predict: 1, temperature: 0, num_ctx: requiredNumCtx },
        }),
      },
      Math.max(timeoutMs, 120_000),
    );
    const body = response.body as { response?: string } | null;
    generation = {
      ok: response.ok,
      durationMs: Math.max(0, now() - started),
      response: body?.response?.trim() ?? null,
    };
  } catch {
    generation = {
      ok: false,
      durationMs: Math.max(0, now() - started),
      response: null,
    };
  }

  try {
    const ps = await fetchJson(fetchImpl, `${baseUrl}/api/ps`, { method: "GET" }, timeoutMs);
    running = findRunningModel(parseOllamaPs(ps.body), model) ?? null;
    gpu = evaluateGpuOffload(running ?? null);
  } catch {
    // Оставляем предыдущее значение gpu.
  }

  const finalEvaluation = {
    ...evaluation,
    loaded: Boolean(running) || Boolean(generation?.ok),
    gpu,
    generation,
    generateAttempted: true,
  };
  const evaluated = evaluateProbeState(finalEvaluation);
  probeCache.set(cacheKey, { at: now(), result: evaluated });
  return evaluated;
}

/** Параметры probe для повторного использования в setup (без второго generate). */
export function probeFromSetup(input: {
  model: string;
  numCtx: number | null;
  requiredNumCtx: number;
  gpu: GpuOffloadResult | null;
  generation: ProbeGeneration | null;
}): LocalModelProbeResult {
  return evaluateProbeState({
    model: input.model,
    installed: true,
    loaded: true,
    loadRequested: true,
    numCtx: input.numCtx,
    requiredNumCtx: input.requiredNumCtx,
    gpu: input.gpu,
    generation: input.generation,
    generateAttempted: true,
  });
}

export const PROBE_DEFAULT_MODEL = DEFAULT_PROBE_MODEL;
