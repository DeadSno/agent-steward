import {
  isLocalModelRef,
  modelNamesMatch,
  parseOllamaPs,
  stripProviderPrefix,
  type OllamaRunningModel,
} from "./local-progress.js";
import { appendStructuredLog } from "./structured-log.js";

/** ST-129.15: рабочая модель, которую автоматические пути не выгружают. */
export const PROTECTED_MODELS_DEFAULT = ["mimo-v2.6:9b"];

/**
 * ST-129.3: арбитр VRAM и single-flight для локального инференса.
 *
 * Плагин не управляет глобальной моделью OpenCode и agents.build/plan, но он
 * может не запускать собственные вспомогательные вызовы (triage/summary)
 * параллельно с уже загруженной локальной моделью. Один локальный вызов за
 * раз, понятное предупреждение при переполнении VRAM и политика keep_alive
 * убирают гонку, из-за которой Ollama вытесняла 9B модель.
 */

export const LOCAL_VRAM_DEFAULTS = {
  vramBytes: 8 * 1024 ** 3,
  reserveBytes: 1 * 1024 ** 3,
  singleFlight: true,
  queueTimeoutMs: 120_000,
  keepAlive: "5m",
  auxiliaryModel: "",
  auxiliaryKeepAlive: "0",
  protectedModels: [...PROTECTED_MODELS_DEFAULT],
  ollamaBaseUrl: "http://127.0.0.1:11434",
  timeoutMs: 1_500,
} as const;

export interface LocalVramPolicy {
  vramBytes: number;
  reserveBytes: number;
  singleFlight: boolean;
  queueTimeoutMs: number;
  keepAlive: string;
  auxiliaryModel: string;
  auxiliaryKeepAlive: string;
  /** ST-129.15: модели, которые нельзя выгружать или переводить в keep_alive:0. */
  protectedModels: string[];
  ollamaBaseUrl: string;
  timeoutMs: number;
}

export type VramPressureStatus = "ok" | "warning" | "over" | "unknown";

export interface VramPressure {
  status: VramPressureStatus;
  vramBytes: number;
  reserveBytes: number;
  availableBytes: number;
  totalBytes: number;
  models: { name: string; sizeVram: number }[];
  error?: string;
}

export interface LocalQueueStats {
  active: number;
  pending: number;
  maxConcurrent: number;
}

/** ST-129.14: доля модели, реально лежащая в VRAM. */
export interface GpuOffloadResult {
  size: number;
  sizeVram: number;
  gpuPercent: number | null;
  cpuOffloadBytes: number;
  fullyOnGpu: boolean;
}

/** 100% GPU = size_vram покрывает весь size, CPU offload = 0. */
export function evaluateGpuOffload(
  model: Pick<OllamaRunningModel, "size" | "sizeVram"> | null,
): GpuOffloadResult | null {
  if (!model) return null;
  const size = Math.max(0, model.size ?? 0);
  const sizeVram = Math.max(0, model.sizeVram ?? 0);
  const gpuPercent = size > 0 ? Math.min(100, (sizeVram / size) * 100) : null;
  const cpuOffloadBytes = Math.max(0, size - sizeVram);
  return {
    size,
    sizeVram,
    gpuPercent,
    cpuOffloadBytes,
    fullyOnGpu: size > 0 && cpuOffloadBytes === 0,
  };
}

export interface LocalQueueRunOptions {
  /** Сколько ждать в очереди, а не сколько выполнять сам вызов. */
  timeoutMs?: number;
  /** Не вставать в очередь, если слот занят. */
  skipIfBusy?: boolean;
  label?: string;
  /** ST-129.15: защищённая модель идёт вне очереди перед обычными вызовами. */
  priority?: boolean;
}

export class LocalQueueTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`ST-129.3: локальный вызов "${label}" не дождался очереди за ${timeoutMs} мс.`);
    this.name = "LocalQueueTimeoutError";
  }
}

export class LocalQueueBusyError extends Error {
  constructor(label: string) {
    super(`ST-129.3: локальный вызов "${label}" пропущен — уже выполняется другой локальный вызов.`);
    this.name = "LocalQueueBusyError";
  }
}

interface QueueEntry {
  fn: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  label: string;
  priority: boolean;
}

function positiveInt(raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.floor(parsed);
}

function boolValue(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

/** ST-129.15: список защищённых моделей из env; пустое значение отключает пин. */
export function parseProtectedModels(raw: string | undefined | null): string[] {
  if (raw === undefined || raw === null) return [...PROTECTED_MODELS_DEFAULT];
  const trimmed = raw.trim();
  if (!trimmed || ["0", "false", "off", "none", "-"].includes(trimmed.toLowerCase())) return [];
  return trimmed
    .split(/[,;]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function resolveLocalVramPolicy(env: NodeJS.ProcessEnv = process.env): LocalVramPolicy {
  const baseUrl = (env.AGENT_STEWARD_OLLAMA_URL ?? LOCAL_VRAM_DEFAULTS.ollamaBaseUrl).trim();
  return {
    vramBytes: positiveInt(env.AGENT_STEWARD_VRAM_BYTES, LOCAL_VRAM_DEFAULTS.vramBytes, 1),
    reserveBytes: positiveInt(env.AGENT_STEWARD_VRAM_RESERVE_BYTES, LOCAL_VRAM_DEFAULTS.reserveBytes, 0),
    singleFlight: boolValue(env.AGENT_STEWARD_LOCAL_SINGLE_FLIGHT, LOCAL_VRAM_DEFAULTS.singleFlight),
    queueTimeoutMs: positiveInt(env.AGENT_STEWARD_LOCAL_QUEUE_TIMEOUT_MS, LOCAL_VRAM_DEFAULTS.queueTimeoutMs, 1_000),
    keepAlive: (env.AGENT_STEWARD_LOCAL_KEEP_ALIVE ?? LOCAL_VRAM_DEFAULTS.keepAlive).trim(),
    auxiliaryModel: (env.AGENT_STEWARD_AUX_MODEL ?? LOCAL_VRAM_DEFAULTS.auxiliaryModel).trim(),
    auxiliaryKeepAlive: (env.AGENT_STEWARD_AUX_KEEP_ALIVE ?? LOCAL_VRAM_DEFAULTS.auxiliaryKeepAlive).trim(),
    protectedModels: parseProtectedModels(env.AGENT_STEWARD_PROTECTED_MODELS ?? env.AGENT_STEWARD_PROTECTED_MODEL),
    ollamaBaseUrl: baseUrl.replace(/\/+$/, ""),
    timeoutMs: positiveInt(env.AGENT_STEWARD_VRAM_TIMEOUT_MS, LOCAL_VRAM_DEFAULTS.timeoutMs, 100),
  };
}

export function isLocalEndpoint(baseUrl: string | undefined): boolean {
  if (!baseUrl?.trim()) return false;
  try {
    const url = new URL(baseUrl.includes("://") ? baseUrl : `http://${baseUrl}`);
    const host = url.hostname.toLowerCase();
    if (["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]", "host.docker.internal"].includes(host)) {
      return true;
    }
    return url.port === "11434" || url.port === "1234";
  } catch {
    return false;
  }
}

export function evaluateVramPressure(running: OllamaRunningModel[], policy: LocalVramPolicy): VramPressure {
  const models = running.map((model) => ({
    name: model.name,
    sizeVram: model.sizeVram ?? model.size ?? 0,
  }));
  const totalBytes = models.reduce((sum, model) => sum + model.sizeVram, 0);
  const availableBytes = Math.max(0, policy.vramBytes - policy.reserveBytes);
  const status: VramPressureStatus =
    totalBytes > availableBytes ? "over" : totalBytes > availableBytes * 0.8 ? "warning" : "ok";
  return {
    status,
    vramBytes: policy.vramBytes,
    reserveBytes: policy.reserveBytes,
    availableBytes,
    totalBytes,
    models,
  };
}

export function formatVramPressureWarning(pressure: VramPressure): string {
  const gib = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
  if (pressure.status === "unknown") {
    return `ST-129.3: VRAM: проверить /api/ps не удалось (${pressure.error ?? "нет ответа"}) — запуск продолжен без предупреждения.`;
  }
  const residents = pressure.models.length
    ? pressure.models.map((model) => `${model.name} ${gib(model.sizeVram)} ГиБ`).join(", ")
    : "нет загруженных моделей";
  return (
    `ST-129.3: VRAM ${gib(pressure.totalBytes)} ГиБ из ${gib(pressure.availableBytes)} ГиБ ` +
    `(бюджет ${gib(pressure.vramBytes)} ГиБ минус резерв ${gib(pressure.reserveBytes)} ГиБ), ` +
    `резиденты: ${residents}. Запуск продолжится, но Ollama может вытеснить модель; ` +
    `закройте лишние локальные сессии или поднимите AGENT_STEWARD_VRAM_BYTES.`
  );
}

export class LocalSingleFlight {
  private active = 0;
  private readonly queue: QueueEntry[] = [];
  private readonly maxConcurrent: number;

  constructor(options: { maxConcurrent?: number } = {}) {
    this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? 1));
  }

  stats(): LocalQueueStats {
    return { active: this.active, pending: this.queue.length, maxConcurrent: this.maxConcurrent };
  }

  run<T>(fn: () => Promise<T>, options: LocalQueueRunOptions = {}): Promise<T> {
    const label = options.label ?? "local";
    const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? LOCAL_VRAM_DEFAULTS.queueTimeoutMs));
    if (this.active < this.maxConcurrent) {
      return this.start(fn, label);
    }
    if (options.skipIfBusy) {
      return Promise.reject(new LocalQueueBusyError(label));
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.queue.findIndex((entry) => entry.timer === timer);
        if (index >= 0) this.queue.splice(index, 1);
        reject(new LocalQueueTimeoutError(label, timeoutMs));
      }, timeoutMs);
      const entry: QueueEntry = {
        fn,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        label,
        priority: options.priority === true,
      };
      // Приоритетные вызовы защищённых моделей обгоняют обычные, но сохраняют
      // FIFO внутри своей группы — иначе голодают вспомогательные задачи.
      const insertAt = entry.priority ? this.queue.findIndex((queued) => !queued.priority) : -1;
      if (insertAt >= 0) this.queue.splice(insertAt, 0, entry);
      else this.queue.push(entry);
    });
  }

  private start<T>(fn: () => Promise<T>, _label: string): Promise<T> {
    this.active += 1;
    return Promise.resolve()
      .then(fn)
      .finally(() => {
        this.active -= 1;
        this.drain();
      })
      .catch((error: unknown) => {
        // finally выше уже освободил слот; ошибку не глотаем.
        throw error;
      });
  }

  private drain(): void {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const entry = this.queue.shift()!;
      clearTimeout(entry.timer);
      this.active += 1;
      Promise.resolve()
        .then(entry.fn)
        .then(entry.resolve, entry.reject)
        .finally(() => {
          this.active -= 1;
          this.drain();
        });
    }
  }
}

/** Один общий слот на все вспомогательные локальные вызовы процесса плагина. */
export const localSingleFlight = new LocalSingleFlight({ maxConcurrent: 1 });

/** ST-129.15: модель защищена пиннингом (учитывает provider-префикс и `:latest`). */
export function isProtectedModel(model: string | undefined | null, policy: LocalVramPolicy): boolean {
  const name = (model ?? "").trim();
  if (!name) return false;
  return policy.protectedModels.some((protectedModel) => modelNamesMatch(name, protectedModel));
}

/** ST-129.15: предупреждение о запрещённой попытке вытеснить защищённую модель. */
export function formatProtectedModelWarning(model: string, policy: LocalVramPolicy, action = "выгрузки"): string {
  const list = policy.protectedModels.length > 0 ? policy.protectedModels.join(", ") : "нет";
  return (
    `ST-129.15: модель ${model} защищена от ${action} (protectedModels: ${list}). ` +
    `Операция запрещена — саму модель и её Modelfile не меняем; используйте другую модель или уберите её из protectedModels.`
  );
}

export function chooseAuxiliaryModel(
  policy: LocalVramPolicy,
  running: OllamaRunningModel[],
  requestedModel?: string,
): string | null {
  const auxiliary = policy.auxiliaryModel;
  if (!auxiliary) return null;
  const auxiliaryName = stripProviderPrefix(auxiliary);
  if (requestedModel && modelNamesMatch(requestedModel, auxiliaryName)) {
    return auxiliary;
  }
  if (running.some((model) => modelNamesMatch(model.name, auxiliaryName))) {
    return auxiliary;
  }
  const others = running.filter(
    (model) => (model.sizeVram ?? model.size ?? 0) > 0 && !modelNamesMatch(model.name, auxiliaryName),
  );
  return others.length === 0 ? auxiliary : null;
}

export function buildOllamaKeepAlive(
  policy: LocalVramPolicy,
  kind: "primary" | "auxiliary" = "primary",
  model?: string,
): string {
  const value = kind === "auxiliary" ? policy.auxiliaryKeepAlive : policy.keepAlive;
  // ST-129.15: защищённую модель нельзя переводить в keep_alive:0 — это
  // равносильно выгрузке. Возвращаем рабочий keep_alive по умолчанию.
  if (model && isProtectedModel(model, policy) && ["0", "0s", "0m", "0h"].includes(value.trim().toLowerCase())) {
    return LOCAL_VRAM_DEFAULTS.keepAlive;
  }
  return value;
}

export function isAuxiliaryCallBlocked(pressure: VramPressure): boolean {
  return pressure.status === "over";
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function preflightVramPressure(
  options: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    baseUrl?: string;
  } = {},
): Promise<VramPressure> {
  const policy = resolveLocalVramPolicy(options.env);
  const baseUrl = (options.baseUrl ?? policy.ollamaBaseUrl).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchWithTimeout(fetchImpl, `${baseUrl}/api/ps`, { method: "GET" }, policy.timeoutMs);
    if (!response.ok) {
      return {
        status: "unknown",
        vramBytes: policy.vramBytes,
        reserveBytes: policy.reserveBytes,
        availableBytes: Math.max(0, policy.vramBytes - policy.reserveBytes),
        totalBytes: 0,
        models: [],
        error: `HTTP ${response.status}`,
      };
    }
    const body: unknown = await response.json();
    return evaluateVramPressure(parseOllamaPs(body), policy);
  } catch (error) {
    return {
      status: "unknown",
      vramBytes: policy.vramBytes,
      reserveBytes: policy.reserveBytes,
      availableBytes: Math.max(0, policy.vramBytes - policy.reserveBytes),
      totalBytes: 0,
      models: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function unloadModel(options: {
  model: string;
  baseUrl?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Отключить структурированный лог в тестах. */
  log?: boolean;
}): Promise<{ ok: boolean; error?: string; blocked?: boolean; reason?: string }> {
  const policy = resolveLocalVramPolicy(options.env);
  const baseUrl = (options.baseUrl ?? policy.ollamaBaseUrl).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  if (isProtectedModel(options.model, policy)) {
    const reason = formatProtectedModelWarning(options.model, policy);
    if (options.log !== false) {
      appendStructuredLog({
        event: "local_model.protected_eviction_blocked",
        status: "blocked",
        model: options.model,
        reason,
      });
    }
    return { ok: false, blocked: true, reason };
  }
  try {
    const response = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}/api/generate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: stripProviderPrefix(options.model), keep_alive: 0, stream: false }),
      },
      Math.max(100, options.timeoutMs ?? policy.timeoutMs),
    );
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function isLocalCall(model: string | undefined, baseUrl: string | undefined): boolean {
  return isLocalModelRef(model ?? "") || isLocalEndpoint(baseUrl);
}

/** Неблокирующее предупреждение о давлении на VRAM для локальной модели задачи. */
export async function vramWarningForModel(
  model: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (!isLocalModelRef(model ?? "")) return undefined;
  const pressure = await preflightVramPressure({ env });
  if (pressure.status !== "warning" && pressure.status !== "over") return undefined;
  const warning = formatVramPressureWarning(pressure);
  const policy = resolveLocalVramPolicy(env);
  if (!isProtectedModel(model, policy)) return warning;
  return (
    `${warning} ST-129.15: модель ${model} защищена пиннингом — ` +
    `автоматические пути не выгружают её, а попытка выгрузки попадёт в лог.`
  );
}
