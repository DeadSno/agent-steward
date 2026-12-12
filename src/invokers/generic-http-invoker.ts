/**
 * HYB-3.5: generic HTTP-инвокер облачных провайдеров (OpenAI/Anthropic-совместимые).
 *
 * Намеренно НЕ часть AgentInvoker/HARNESS_VALUES: harness — это CLI-бинари,
 * провайдер — отдельное измерение (providerId). Реестр провайдеров живёт в
 * core/hybrid-providers.ts; подключение к execution/failover — HYB-3.6.
 *
 * Гарантии: секрет разрешается по ссылке ${secret:NAME} инжектируемым
 * resolver'ом и никогда не пишется в результат/лог (ошибки редактятся);
 * egress сверяется с политикой HYB-3.1 ДО первого запроса (отказ = ноль
 * сетевых вызовов); редиректы запрещены; usage нормализуется HYB-0.3
 * (unknown остаётся null, estimated — только по датированной книге цен).
 */

import {
  buildAnthropicMessagesRequest,
  buildOpenAiChatCompletionRequest,
  hybridProviderPriceBook,
  hybridProviderSecretRefName,
  validateHybridProviderConfig,
  type HybridFetchFn,
  type HybridProviderCompatMode,
  type HybridProviderConfig,
} from "../core/hybrid-providers.js";
import { normalizeParsedUsage, type NormalizedUsage, type ReferencePriceBook } from "../core/hybrid-usage.js";
import { evaluateHybridPolicy, type HybridPolicy } from "../core/hybrid-policy.js";
import { redactSecretsInText } from "../core/secrets.js";
import type { InvocationResult } from "./agent-invoker.js";
import type { ParsedUsage } from "./usage-parser.js";

export interface GenericHttpInvokeOptions {
  prompt?: string;
  model?: string | null;
  system?: string | null;
  timeoutMs?: number;
}

export interface GenericHttpInvokerOptions {
  provider: HybridProviderConfig;
  compatMode?: HybridProviderCompatMode;
  /** Разрешает имя секрета (из ${secret:NAME}) в значение; значение нигде не логируется. */
  secretResolver?: (name: string) => string | null | undefined;
  fetchFn?: HybridFetchFn;
  /** Политика HYB-3.1: проверка egress выполняется до первого запроса. */
  policy?: HybridPolicy | null;
  taskClass?: string;
  priceBook?: ReferencePriceBook;
}

function redactAll(text: string, secret: string | null): string {
  const withoutKey = secret ? text.split(secret).join("***") : text;
  return redactSecretsInText(withoutKey);
}

function textFromOpenAiPayload(payload: unknown): { text: string; usage: ParsedUsage | null } {
  if (!payload || typeof payload !== "object") return { text: "", usage: null };
  const root = payload as Record<string, unknown>;
  let text = "";
  const choices = root.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0] as Record<string, unknown> | undefined;
    const message = first?.message as Record<string, unknown> | undefined;
    const content = message?.content;
    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      text = content
        .map((part) => {
          if (part && typeof part === "object") {
            const value = (part as Record<string, unknown>).text;
            return typeof value === "string" ? value : "";
          }
          return typeof part === "string" ? part : "";
        })
        .join("");
    }
  }
  let usage: ParsedUsage | null = null;
  const rawUsage = root.usage as Record<string, unknown> | undefined;
  if (rawUsage && typeof rawUsage === "object") {
    const inputTokens = typeof rawUsage.prompt_tokens === "number" ? rawUsage.prompt_tokens : 0;
    const outputTokens = typeof rawUsage.completion_tokens === "number" ? rawUsage.completion_tokens : 0;
    const totalTokens = typeof rawUsage.total_tokens === "number" ? rawUsage.total_tokens : inputTokens + outputTokens;
    usage = { inputTokens, outputTokens, totalTokens, costUsd: null };
  }
  return { text, usage };
}

function textFromAnthropicPayload(payload: unknown): { text: string; usage: ParsedUsage | null } {
  if (!payload || typeof payload !== "object") return { text: "", usage: null };
  const root = payload as Record<string, unknown>;
  let text = "";
  const content = root.content;
  if (Array.isArray(content)) {
    text = content
      .map((part) => {
        if (part && typeof part === "object") {
          const block = part as Record<string, unknown>;
          return block.type === "text" && typeof block.text === "string" ? block.text : "";
        }
        return "";
      })
      .join("");
  }
  let usage: ParsedUsage | null = null;
  const rawUsage = root.usage as Record<string, unknown> | undefined;
  if (rawUsage && typeof rawUsage === "object") {
    const inputTokens = typeof rawUsage.input_tokens === "number" ? rawUsage.input_tokens : 0;
    const outputTokens = typeof rawUsage.output_tokens === "number" ? rawUsage.output_tokens : 0;
    usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, costUsd: null };
  }
  return { text, usage };
}

export class GenericHttpInvoker {
  readonly name: string;
  readonly providerId: string;
  private readonly provider: HybridProviderConfig;
  private readonly compatMode: HybridProviderCompatMode;
  private readonly secretResolver: ((name: string) => string | null | undefined) | null;
  private readonly fetchFn: HybridFetchFn;
  private readonly policy: HybridPolicy | null;
  private readonly taskClass: string;
  private readonly priceBook: ReferencePriceBook | null;

  constructor(options: GenericHttpInvokerOptions) {
    const validated = validateHybridProviderConfig(options.provider);
    if (!validated.ok || !validated.provider) {
      throw new Error(`generic-http: невалидный конфиг провайдера: ${validated.errors.join("; ")}`);
    }
    this.provider = validated.provider;
    this.providerId = validated.provider.providerId;
    this.name = validated.provider.providerId;
    this.compatMode = options.compatMode ?? validated.provider.compatMode;
    this.secretResolver = options.secretResolver ?? null;
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.policy = options.policy ?? null;
    this.taskClass = options.taskClass ?? validated.provider.providerId;
    this.priceBook = options.priceBook ?? null;
  }

  async invoke(options: GenericHttpInvokeOptions): Promise<InvocationResult> {
    const provider = this.provider;
    const model = options.model ?? provider.models[0] ?? "";
    if (!model) {
      return {
        exitCode: 2,
        stdout: "",
        stderr: "generic-http: модель не задана и у провайдера нет моделей по умолчанию",
      };
    }
    const prompt = options.prompt ?? "";

    if (this.policy) {
      const host = new URL(provider.baseUrl).host;
      const verdict = evaluateHybridPolicy(this.policy, {
        taskClass: this.taskClass,
        providerId: this.providerId,
        endpointHost: host,
        expectedFullCostUsd: null,
      });
      if (!verdict.egressAllowed || verdict.target !== "cloud") {
        return {
          exitCode: 2,
          stdout: "",
          stderr: `generic-http egress запрещён политикой HYB-3.1: ${verdict.reasons.join("; ")}`,
        };
      }
      if (verdict.approvalRequired) {
        return {
          exitCode: 2,
          stdout: "",
          stderr:
            "generic-http: требуется approval перед облачной эскалацией (approvalBeforeCloudEscalation); инвокер approval не выдаёт",
        };
      }
    }

    let secret: string | null = null;
    if (provider.secretRef) {
      const secretName = hybridProviderSecretRefName(provider.secretRef);
      const resolved = secretName ? this.secretResolver?.(secretName) : undefined;
      if (!resolved) {
        return {
          exitCode: 2,
          stdout: "",
          stderr: `generic-http: секрет ${provider.secretRef} не разрешён resolver'ом (значение в лог не пишется)`,
        };
      }
      secret = resolved;
    }

    const built =
      this.compatMode === "anthropic"
        ? buildAnthropicMessagesRequest({ baseUrl: provider.baseUrl, model, prompt, system: options.system })
        : buildOpenAiChatCompletionRequest({ baseUrl: provider.baseUrl, model, prompt, system: options.system });
    const headers: Record<string, string> = { ...built.headers };
    if (secret) {
      if (this.compatMode === "anthropic") headers["x-api-key"] = secret;
      else headers.authorization = `Bearer ${secret}`;
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 60_000);
    try {
      const response = await this.fetchFn(built.url, {
        method: "POST",
        headers,
        body: JSON.stringify(built.body),
        redirect: "error",
        signal: controller.signal,
      });
      const text = await response.text();
      const latencyMs = Date.now() - startedAt;
      if (!response.ok) {
        return {
          exitCode: response.status,
          stdout: "",
          stderr: redactAll(`HTTP ${response.status}: ${text.slice(0, 2000)}`, secret),
        };
      }
      let payload: unknown = null;
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        return { exitCode: 1, stdout: "", stderr: "generic-http: ответ провайдера не является JSON" };
      }
      const parsed =
        this.compatMode === "anthropic" ? textFromAnthropicPayload(payload) : textFromOpenAiPayload(payload);
      const usage: NormalizedUsage = normalizeParsedUsage(parsed.usage, {
        latencyMs,
        modelId: model,
        priceBook: this.priceBook ?? hybridProviderPriceBook(provider),
      });
      return { exitCode: 0, stdout: parsed.text, stderr: "", usage };
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      const timedOut = controller.signal.aborted;
      const message = error instanceof Error ? error.message : String(error);
      return {
        exitCode: timedOut ? 124 : 1,
        stdout: "",
        stderr: redactAll(message, secret),
        ...(timedOut ? { timedOut: true } : {}),
        usage: normalizeParsedUsage(null, { latencyMs, modelId: model }),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
