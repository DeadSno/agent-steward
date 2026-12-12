/**
 * HYB-3.5: универсальный реестр облачных провайдеров и generic HTTP.
 *
 * Реестр пресетов (DeepSeek, GigaChat) и валидация пользовательских
 * провайдеров: baseUrl только https (http — лишь loopback при явном
 * allowLoopback для тестов), metadata/link-local/приватные хосты запрещены,
 * ключи — только ссылками `${secret:NAME}` (сырые ключи отклоняются),
 * редиректы на инвокере/пробе запрещены (`redirect: 'error'`).
 *
 * Цены: пресеты сознательно поставляются БЕЗ референсных цен — цены не
 * хардкодятся из памяти/блогов. Реальные записи возможны только через
 * dated ReferencePriceBook HYB-0.3 (priceAsOf + source обязательны,
 * валидация — validateReferencePriceBook); вторичные каталоги помечаются
 * в source (см. isSecondaryPriceEntry).
 *
 * Capability-probe — чистая функция поверх инжектируемого fetch: модели
 *endpoint'а отдаёт честно, а ctx/tool-calling/streaming/structured-output
 * без completion-ping остаются null (неизвестно ≠ false).
 */

import { validateReferencePriceBook, type ReferencePriceBook, type ReferencePriceEntry } from "./hybrid-usage.js";
import { redactSecretsInText } from "./secrets.js";

export const HYBRID_PROVIDERS_SCHEMA_VERSION = "1";
export const HYBRID_PROVIDERS_FORMAT = "agent-steward.registry.providers";
export const HYBRID_PROVIDERS_VERSION = "1.0";

export type HybridProviderCompatMode = "openai" | "anthropic";
export type HybridProviderAuthMode = "bearer" | "oauth-token" | "api-key-header";

export interface HybridProviderPreset {
  providerId: string;
  displayName: string;
  compatModes: HybridProviderCompatMode[];
  baseUrls: Partial<Record<HybridProviderCompatMode, string>>;
  models: string[];
  authModes: HybridProviderAuthMode[];
  /** Пресеты цен не несут: только датированные записи HYB-0.3 (см. заголовок). */
  referencePrices: ReferencePriceEntry[];
  liveSmokeNote: string;
}

const DEEPSEEK_PRESET: HybridProviderPreset = {
  providerId: "deepseek",
  displayName: "DeepSeek",
  compatModes: ["openai", "anthropic"],
  baseUrls: {
    openai: "https://api.deepseek.com",
    anthropic: "https://api.deepseek.com/anthropic",
  },
  models: ["deepseek-chat", "deepseek-reasoner"],
  authModes: ["bearer", "api-key-header"],
  referencePrices: [],
  liveSmokeNote:
    "pending-auth: ключ на dev-машине не настроен (2026-12-12) — live-smoke не выполнялся, только fake-HTTP тесты.",
};

const GIGACHAT_PRESET: HybridProviderPreset = {
  providerId: "gigachat",
  displayName: "GigaChat (Sber)",
  compatModes: ["openai"],
  baseUrls: {
    openai: "https://gigachat.devices.sberbank.ru/api/v1",
  },
  models: ["GigaChat-2-Max", "GigaChat-2-Pro", "GigaChat-2-Lite"],
  authModes: ["oauth-token", "bearer"],
  referencePrices: [],
  liveSmokeNote:
    "pending-auth: OAuth-токен/ключ не настроены (2026-12-12) — live-smoke не выполнялся; варианты авторизации (OAuth-токен или bearer) сверять с официальными доками GigaChat на момент подключения, секрет хранится только ссылкой ${secret:NAME}.",
};

/** Пресеты реестра; цены у пресетов пусты сознательно (dated-only политика HYB-0.3). */
export const HYBRID_PROVIDER_PRESETS: HybridProviderPreset[] = [DEEPSEEK_PRESET, GIGACHAT_PRESET];

export function getHybridProviderPreset(providerId: string): HybridProviderPreset | null {
  const id = typeof providerId === "string" ? providerId.trim().toLowerCase() : "";
  return HYBRID_PROVIDER_PRESETS.find((preset) => preset.providerId === id) ?? null;
}

export interface HybridProviderConfig {
  providerId: string;
  displayName: string | null;
  compatMode: HybridProviderCompatMode;
  baseUrl: string;
  models: string[];
  /** Ссылка вида ${secret:NAME}; сырые ключи запрещены валидацией. */
  secretRef: string | null;
  authMode: HybridProviderAuthMode | null;
  referencePrices: ReferencePriceEntry[];
  /** Тестовая оговорка: разрешает loopback-хосты (fake-серверы). В проде не выставлять. */
  allowLoopback: boolean;
}

export interface HybridProviderValidation {
  ok: boolean;
  errors: string[];
  provider: HybridProviderConfig | null;
}

const SECRET_REF_RE = /^\$\{secret:([A-Za-z0-9_]{1,64})\}$/;
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Имя секрета из ссылки `${secret:NAME}`; иначе null (ссылка невалидна или отсутствует). */
export function hybridProviderSecretRefName(ref: string | null | undefined): string | null {
  if (typeof ref !== "string") return null;
  const match = SECRET_REF_RE.exec(ref.trim());
  return match ? (match[1] ?? null) : null;
}

const METADATA_HOSTS = new Set(["169.254.169.254", "metadata.google.internal", "metadata", "100.100.100.200"]);

function ipv4Octets(host: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  return octets.every((value) => Number.isInteger(value) && value >= 0 && value <= 255) ? octets : null;
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  const octets = ipv4Octets(host);
  return octets !== null && octets[0] === 127;
}

function isPrivateOrReservedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (METADATA_HOSTS.has(host)) return true;
  if (host.startsWith("fe80:") || /^f[cd][0-9a-f]{2}:/.test(host)) return true;
  const octets = ipv4Octets(host);
  if (!octets) return false;
  const [a, b] = octets as [number, number, number, number];
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function cleanStringList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value === "string" && value.trim()) seen.add(value.trim());
  }
  return [...seen];
}

function stripTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.replace(/\/+$/, "") : url;
}

/**
 * Строгая валидация конфига провайдера. Отклоняет невалидные комбинации:
 * http-baseUrl (вне loopback-исключения), metadata/приватные хосты, сырые
 * ключи вместо ${secret:NAME}, пустой список моделей, недатированные цены.
 */
export function validateHybridProviderConfig(input: unknown): HybridProviderValidation {
  const errors: string[] = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["конфиг провайдера обязан быть объектом"], provider: null };
  }
  const raw = input as Record<string, unknown>;

  const providerId = typeof raw.providerId === "string" ? raw.providerId.trim().toLowerCase() : "";
  if (!PROVIDER_ID_RE.test(providerId)) {
    errors.push("providerId обязан быть kebab-case идентификатором [a-z0-9-]");
  }
  const displayName =
    typeof raw.displayName === "string" && raw.displayName.trim() ? raw.displayName.trim().slice(0, 100) : null;

  const compatMode = raw.compatMode;
  if (compatMode !== "openai" && compatMode !== "anthropic") {
    errors.push('compatMode обязан быть "openai" или "anthropic"');
  }

  const allowLoopback = raw.allowLoopback === true;
  let baseUrl = "";
  const rawBaseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
  if (!rawBaseUrl) {
    errors.push("baseUrl обязателен");
  } else {
    let url: URL | null = null;
    try {
      url = new URL(rawBaseUrl);
    } catch {
      errors.push("baseUrl не является валидным URL");
    }
    if (url) {
      if (url.username || url.password) {
        errors.push("baseUrl не должен содержать учётные данные");
      }
      const loopback = isLoopbackHostname(url.hostname);
      if (url.protocol !== "https:" && !(url.protocol === "http:" && allowLoopback && loopback)) {
        errors.push(
          allowLoopback
            ? "baseUrl обязан быть https (http разрешён только loopback при allowLoopback)"
            : "baseUrl обязан быть https",
        );
      }
      if (isPrivateOrReservedHostname(url.hostname)) {
        if (!(allowLoopback && loopback)) {
          errors.push(
            `хост ${url.hostname} запрещён: metadata/link-local/приватные адреса недоступны (allowlist-валидация HYB-3.5)`,
          );
        }
      }
      baseUrl = stripTrailingSlash(url.toString());
    }
  }

  const models = cleanStringList(raw.models);
  if (models.length === 0) {
    errors.push("models обязан быть непустым списком моделей провайдера");
  }

  let secretRef: string | null = null;
  if (raw.secretRef !== undefined && raw.secretRef !== null) {
    if (typeof raw.secretRef !== "string" || !SECRET_REF_RE.test(raw.secretRef.trim())) {
      errors.push("secretRef обязан иметь формат ${secret:NAME}; сырые ключи запрещены");
    } else {
      secretRef = raw.secretRef.trim();
    }
  }

  let authMode: HybridProviderAuthMode | null = null;
  if (raw.authMode !== undefined && raw.authMode !== null) {
    if (raw.authMode === "bearer" || raw.authMode === "oauth-token" || raw.authMode === "api-key-header") {
      authMode = raw.authMode;
    } else {
      errors.push('authMode обязан быть "bearer", "oauth-token" или "api-key-header"');
    }
  }

  let referencePrices: ReferencePriceEntry[] = [];
  if (raw.referencePrices !== undefined && raw.referencePrices !== null) {
    if (!Array.isArray(raw.referencePrices)) {
      errors.push("referencePrices обязан быть массивом датированных записей");
    } else {
      referencePrices = raw.referencePrices as ReferencePriceEntry[];
      for (const message of validateReferencePriceBook({ entries: referencePrices })) {
        errors.push(`referencePrices: ${message}`);
      }
    }
  }

  if (errors.length > 0 || (compatMode !== "openai" && compatMode !== "anthropic")) {
    return { ok: false, errors, provider: null };
  }
  return {
    ok: true,
    errors,
    provider: {
      providerId,
      displayName,
      compatMode: compatMode,
      baseUrl,
      models,
      secretRef,
      authMode,
      referencePrices,
      allowLoopback,
    },
  };
}

/** Датированная книга цен провайдера для HYB-0.3 estimated-оценки. */
export function hybridProviderPriceBook(provider: HybridProviderConfig): ReferencePriceBook {
  return { entries: provider.referencePrices };
}

/** Вторичный (непроверенный) источник цены помечается текстом в source. */
export function isSecondaryPriceEntry(entry: ReferencePriceEntry): boolean {
  const source = (entry.source ?? "").toLowerCase();
  return source.includes("secondary") || source.includes("непровер");
}

export interface HybridProviderRequestBuild {
  url: string;
  /** Статические заголовки без секрета: секрет добавляет инвокер в момент запроса. */
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function chatMessages(prompt: string, system: string | null | undefined): Record<string, string>[] {
  const messages: Record<string, string>[] = [];
  if (typeof system === "string" && system.trim()) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: prompt });
  return messages;
}

/** OpenAI-compatible запрос: {baseUrl}/chat/completions. Секрет в вывод не попадает. */
export function buildOpenAiChatCompletionRequest(input: {
  baseUrl: string;
  model: string;
  prompt: string;
  system?: string | null;
  temperature?: number;
  maxTokens?: number;
}): HybridProviderRequestBuild {
  const body: Record<string, unknown> = {
    model: input.model,
    messages: chatMessages(input.prompt, input.system),
  };
  if (typeof input.temperature === "number") body.temperature = input.temperature;
  if (typeof input.maxTokens === "number") body.max_tokens = input.maxTokens;
  return {
    url: `${stripTrailingSlash(input.baseUrl)}/chat/completions`,
    headers: { "content-type": "application/json" },
    body,
  };
}

/** Anthropic-compatible запрос: {baseUrl}/v1/messages; auth-заголовки добавляет инвокер. */
export function buildAnthropicMessagesRequest(input: {
  baseUrl: string;
  model: string;
  prompt: string;
  system?: string | null;
  maxTokens?: number;
}): HybridProviderRequestBuild {
  const body: Record<string, unknown> = {
    model: input.model,
    max_tokens: typeof input.maxTokens === "number" ? input.maxTokens : 1024,
    messages: [{ role: "user", content: input.prompt }],
  };
  if (typeof input.system === "string" && input.system.trim()) body.system = input.system;
  return {
    url: `${stripTrailingSlash(input.baseUrl)}/v1/messages`,
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body,
  };
}

export interface HybridFetchResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export interface HybridFetchInitLike {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  redirect?: "error" | "follow" | "manual";
  signal?: AbortSignal;
}

export type HybridFetchFn = (url: string, init: HybridFetchInitLike) => Promise<HybridFetchResponseLike>;

export interface HybridProviderProbe {
  providerId: string;
  compatMode: HybridProviderCompatMode;
  probedAt: string;
  ok: boolean;
  status: number | null;
  models: string[] | null;
  /** Models-эндпоинты ctx не отдают; без completion-ping остаётся честный null. */
  contextTokens: number | null;
  toolCalling: boolean | null;
  streaming: boolean | null;
  structuredOutput: boolean | null;
  usageReturned: boolean | null;
  error: string | null;
}

function redactWithKey(text: string, secret: string | null | undefined): string {
  const withoutKey = secret ? text.split(secret).join("***") : text;
  return redactSecretsInText(withoutKey);
}

function parseModelIds(payload: unknown): string[] | null {
  if (!payload || typeof payload !== "object") return null;
  const data = (payload as Record<string, unknown>).data;
  if (!Array.isArray(data)) return null;
  const ids: string[] = [];
  for (const item of data) {
    if (item && typeof item === "object") {
      const id = (item as Record<string, unknown>).id;
      if (typeof id === "string" && id) ids.push(id);
    }
  }
  return ids.length > 0 ? ids : null;
}

function usagePresent(payload: unknown, compatMode: HybridProviderCompatMode): boolean | null {
  if (!payload || typeof payload !== "object") return null;
  const usage = (payload as Record<string, unknown>).usage;
  if (!usage || typeof usage !== "object") return false;
  const record = usage as Record<string, unknown>;
  if (compatMode === "openai") {
    return typeof record.prompt_tokens === "number" || typeof record.completion_tokens === "number";
  }
  return typeof record.input_tokens === "number" || typeof record.output_tokens === "number";
}

/**
 * Capability-probe поверх инжектируемого fetch. Редиректы запрещены
 * (`redirect: 'error'`), секрет в ошибку не попадает. Completion-ping
 * выполняется только при явном withCompletionPing===true.
 */
export async function probeHybridProvider(input: {
  provider: HybridProviderConfig;
  compatMode?: HybridProviderCompatMode;
  secret?: string | null;
  fetchFn?: HybridFetchFn;
  timeoutMs?: number;
  withCompletionPing?: boolean;
  now?: Date | string;
}): Promise<HybridProviderProbe> {
  const provider = input.provider;
  const compatMode = input.compatMode ?? provider.compatMode;
  const fetchFn: HybridFetchFn = input.fetchFn ?? ((url, init) => fetch(url, init));
  const probedAt = input.now instanceof Date ? input.now.toISOString() : (input.now ?? new Date().toISOString());
  const base: HybridProviderProbe = {
    providerId: provider.providerId,
    compatMode,
    probedAt,
    ok: false,
    status: null,
    models: null,
    contextTokens: null,
    toolCalling: null,
    streaming: null,
    structuredOutput: null,
    usageReturned: null,
    error: null,
  };
  const secret = typeof input.secret === "string" && input.secret ? input.secret : null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 10_000);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (secret) {
    if (compatMode === "anthropic") {
      headers["x-api-key"] = secret;
      headers["anthropic-version"] = "2023-06-01";
    } else {
      headers.authorization = `Bearer ${secret}`;
    }
  }
  try {
    const modelsUrl =
      compatMode === "anthropic"
        ? `${stripTrailingSlash(provider.baseUrl)}/v1/models`
        : `${stripTrailingSlash(provider.baseUrl)}/models`;
    const response = await fetchFn(modelsUrl, { method: "GET", headers, redirect: "error", signal: controller.signal });
    base.status = response.status;
    const text = await response.text();
    if (!response.ok) {
      base.error = redactWithKey(`HTTP ${response.status}: ${text.slice(0, 500)}`, secret);
      return base;
    }
    let payload: unknown = null;
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      base.error = "probe: ответ models-эндпоинта не является JSON";
      return base;
    }
    base.models = parseModelIds(payload);
    base.ok = true;
    if (input.withCompletionPing === true) {
      const model = base.models?.[0] ?? provider.models[0] ?? "";
      if (model) {
        const built =
          compatMode === "anthropic"
            ? buildAnthropicMessagesRequest({ baseUrl: provider.baseUrl, model, prompt: "ping", maxTokens: 1 })
            : buildOpenAiChatCompletionRequest({ baseUrl: provider.baseUrl, model, prompt: "ping", maxTokens: 1 });
        const ping = await fetchFn(built.url, {
          method: "POST",
          headers: { ...built.headers, ...(secret ? headers : {}) },
          body: JSON.stringify(built.body),
          redirect: "error",
          signal: controller.signal,
        });
        const pingText = await ping.text();
        let pingPayload: unknown = null;
        try {
          pingPayload = JSON.parse(pingText) as unknown;
        } catch {
          pingPayload = null;
        }
        base.usageReturned = usagePresent(pingPayload, compatMode);
        if (!ping.ok) {
          base.error = redactWithKey(`completion-ping HTTP ${ping.status}: ${pingText.slice(0, 300)}`, secret);
        }
      }
    }
    return base;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    base.error = redactWithKey(message, secret);
    return base;
  } finally {
    clearTimeout(timer);
  }
}

/** Свежесть кэша пробы: проба старше TTL (по умолчанию 7 дней) или без даты — не свежая. */
export function isHybridProviderProbeFresh(
  probe: HybridProviderProbe,
  options: { now?: Date | string; ttlDays?: number } = {},
): boolean {
  const probedAt = Date.parse(probe.probedAt);
  if (!Number.isFinite(probedAt)) return false;
  const nowRaw = options.now instanceof Date ? options.now.getTime() : Date.parse(options.now ?? "") || Date.now();
  const ttlMs = Math.max(0, options.ttlDays ?? 7) * 86_400_000;
  const age = nowRaw - probedAt;
  return age >= -86_400_000 && age <= ttlMs;
}
