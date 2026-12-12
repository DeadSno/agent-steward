/**
 * HYB-3.6: failover-цепочки провайдеров и cooldown в эскалации исполнения.
 *
 * Ступень исполнителя получает цепочку провайдеров из политики HYB-3.1
 * (providerAllowlist; порядок — реестр HYB-3.5, т.к. cleanNullableStringList
 * в политике сортирует список). Транспортные ошибки (402 Insufficient
 * Balance, 429, 5xx, сеть, timeout провайдера) переключают на следующего
 * провайдера с записью в аудит через onSwitch; gate-`fail` цепочку не
 * трогает — он обрабатывается вызывающим кодом вне invoke (infra ≠
 * stable-fail, таксономия эскалации сохраняется). Локальные отказы
 * (exitCode 2: egress/approval/secret/model — GenericHttpInvoker)
 * цепочку НЕ двигают: это не транспорт, а политика/конфиг.
 *
 * Cooldown: после `DEFAULT_HYBRID_FAILOVER_THRESHOLD` последовательных
 * транспортных ошибок провайдер пропускается до `cooldownUntil`
 * (дефолты документированы константами ниже, настраиваются параметрами
 * вызывающего). После истечения — полуоткрытая проба: одна попытка;
 * успех сбрасывает счётчик, очередная транспортная ошибка продлевает
 * cooldown от текущего момента. Состояние хранится в SQLite-леджере
 * (src/db/cooldown-ledger.ts, миграция to:19); время инжектируется
 * (`now`) для детерминированных тестов и matrix-веера: все клоны читают
 * один леджер и не долбят мёртвый endpoint.
 */

import type { HybridProviderCooldownRow } from "../db/cooldown-ledger.js";
import { getHybridProviderCooldown, upsertHybridProviderCooldown } from "../db/cooldown-ledger.js";
import type { StepExecutionResult, StepExecutor } from "./execution.js";
import { HYBRID_PROVIDER_PRESETS } from "./hybrid-providers.js";
import type { HybridPolicy } from "./hybrid-policy.js";

export const HYBRID_FAILOVER_SCHEMA_VERSION_VALUE = 1;

/** Дефолт: подряд столько транспортных ошибок — провайдер уходит в cooldown. */
export const DEFAULT_HYBRID_FAILOVER_THRESHOLD = 3;

/** Дефолт: длительность cooldown после порога (5 минут). */
export const DEFAULT_HYBRID_FAILOVER_COOLDOWN_MS = 5 * 60_000;

export type HybridTransportClassification = "transport" | "local-refusal" | "none";

export interface HybridFailoverInvokeResultLike {
  exitCode?: number | null;
  timedOut?: boolean;
  stderr?: string | null;
  error?: string | null;
}

const NETWORK_FAILURE_RE =
  /ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|network|socket hang up/i;

/**
 * Классификация провала попытки для failover-цепочки.
 * - `transport`: HTTP 402/429/5xx (exitCode провайдера), timeout
 *   (timedOut или exitCode 124), сетевая ошибка (exitCode 1 + сетевой
 *   маркер в stderr/error). Только такие ошибки двигают цепочку.
 * - `local-refusal`: exitCode 2 инвокера (egress/approval/secret/model) —
 *   цепочку не двигает: следующий провайдер тот же отказ не чинит, а
 *   политику так не обойти.
 * - `none`: всё остальное (в т.ч. успешный результат без ошибки,
 *   который сюда не должен попадать).
 */
export function classifyHybridTransportFailure(result: HybridFailoverInvokeResultLike): HybridTransportClassification {
  const exitCode = typeof result.exitCode === "number" ? Math.trunc(result.exitCode) : null;
  if (exitCode === 402 || exitCode === 429 || (exitCode !== null && exitCode >= 500 && exitCode <= 599)) {
    return "transport";
  }
  if (result.timedOut === true || exitCode === 124) return "transport";
  if (exitCode === 2) return "local-refusal";
  if (exitCode === 1) {
    const text = `${result.stderr ?? ""}\n${result.error ?? ""}`;
    if (NETWORK_FAILURE_RE.test(text)) return "transport";
  }
  return "none";
}

/**
 * Упорядоченная цепочка провайдеров из политики HYB-3.1: порядок реестра
 * HYB-3.5 (policy-allowlist сортируется при чистке, поэтому порядок цепочки
 * детерминирован реестром), отфильтрованная allowlist'ом когда он задан;
 * custom providerId из `knownProviderIds` добавляются после пресетов
 * в переданном порядке. Пустой результат — цепочка пуста (вызывающий
 * решает сам; invokeWithHybridFailover вернёт infraFail).
 */
export function resolveHybridFailoverChain(
  policy: HybridPolicy | null | undefined,
  knownProviderIds?: readonly string[],
): string[] {
  const allowlist = policy?.providerAllowlist ?? null;
  const presetIds = HYBRID_PROVIDER_PRESETS.map((preset) => preset.providerId);
  const ordered: string[] = [];
  const push = (id: string): void => {
    if (!ordered.includes(id)) ordered.push(id);
  };
  for (const id of presetIds) push(id);
  for (const id of knownProviderIds ?? []) push(id);
  if (allowlist === null) return ordered;
  const allowed = new Set(allowlist);
  return ordered.filter((id) => allowed.has(id));
}

export type HybridCooldownStatus = "closed" | "open" | "half-open";

/**
 * Статус провайдера по строке леджера: `open` — cooldown ещё действует
 * (пропускать), `half-open` — время вышло, разрешена одна пробная попытка,
 * `closed` — провайдер доступен как обычно.
 */
export function hybridCooldownStatus(
  row: HybridProviderCooldownRow | null | undefined,
  now: Date,
  threshold: number = DEFAULT_HYBRID_FAILOVER_THRESHOLD,
): HybridCooldownStatus {
  if (!row || row.consecutiveErrors < threshold) return "closed";
  if (!row.cooldownUntil) return "closed";
  const until = Date.parse(row.cooldownUntil);
  if (!Number.isFinite(until)) return "closed";
  return until > now.getTime() ? "open" : "half-open";
}

/** Следующее состояние строки после транспортной ошибки в момент `now`. */
export function nextHybridCooldownAfterFailure(
  row: HybridProviderCooldownRow | null | undefined,
  error: string,
  now: Date,
  options: { threshold?: number; cooldownMs?: number } = {},
): HybridProviderCooldownRow {
  const threshold = options.threshold ?? DEFAULT_HYBRID_FAILOVER_THRESHOLD;
  const cooldownMs = options.cooldownMs ?? DEFAULT_HYBRID_FAILOVER_COOLDOWN_MS;
  const consecutiveErrors = (row?.consecutiveErrors ?? 0) + 1;
  const cooldownUntil =
    consecutiveErrors >= threshold ? new Date(now.getTime() + cooldownMs).toISOString() : (row?.cooldownUntil ?? null);
  return {
    providerId: row?.providerId ?? "",
    consecutiveErrors,
    cooldownUntil,
    lastError: error,
    updatedAt: now.toISOString(),
  };
}

/** Сброс строки после успеха (полностью закрытое состояние). */
export function nextHybridCooldownAfterSuccess(row: HybridProviderCooldownRow, now: Date): HybridProviderCooldownRow {
  return { ...row, consecutiveErrors: 0, cooldownUntil: null, lastError: "", updatedAt: now.toISOString() };
}

/** Стор леджера: чистая логика работает поверх интерфейса, SQLite — адаптер. */
export interface HybridCooldownStore {
  get(providerId: string): HybridProviderCooldownRow | null;
  set(row: HybridProviderCooldownRow): void;
}

/** SQLite-адаптер леджера (миграция to:19, provider_cooldown_ledger). */
export const sqliteHybridCooldownStore: HybridCooldownStore = {
  get: (providerId) => getHybridProviderCooldown(providerId),
  set: (row) => upsertHybridProviderCooldown(row),
};

export interface HybridFailoverSwitch {
  providerId: string;
  nextProviderId: string | null;
  classification: HybridTransportClassification;
  exitCode: number | null;
  error: string | null;
}

export interface HybridFailoverAttempt {
  providerId: string;
  classification: HybridTransportClassification;
  exitCode: number | null;
  error: string | null;
  skippedCooldown: boolean;
}

export interface HybridFailoverOutcome<T> {
  result: T | null;
  providerId: string | null;
  attempts: HybridFailoverAttempt[];
  exhausted: boolean;
  infraFail: boolean;
}

export interface HybridFailoverChainEntry<T> {
  providerId: string;
  invoke: () => Promise<T>;
}

export interface InvokeWithHybridFailoverOptions {
  store: HybridCooldownStore;
  now?: () => Date;
  threshold?: number;
  cooldownMs?: number;
  onSwitch?: (step: HybridFailoverSwitch) => void;
}

function failureText(result: { stderr?: string | null; error?: string | null }): string {
  const text = (result.error ?? result.stderr ?? "").trim();
  return text.slice(0, 500);
}

/**
 * Пробует цепочку провайдеров по порядку: cooldown-open пропускается без
 * вызова; транспортная ошибка записывается в леджер и двигает цепочку
 * (onSwitch — для аудита вызывающим); local-refusal останавливает цепочку
 * немедленно (политика/конфиг не чинятся следующим провайдером); успех
 * сбрасывает леджер провайдера. Все упали транспортно (или вся цепочка
 * в cooldown) → `infraFail: true`, результат — последний транспортный.
 * Gate-`fail` сюда не попадает: он не ошибка invoke, а вердикт вызывающего.
 */
export async function invokeWithHybridFailover<T extends HybridFailoverInvokeResultLike>(
  chain: readonly HybridFailoverChainEntry<T>[],
  options: InvokeWithHybridFailoverOptions,
): Promise<HybridFailoverOutcome<T>> {
  const now = options.now ?? ((): Date => new Date());
  const threshold = options.threshold ?? DEFAULT_HYBRID_FAILOVER_THRESHOLD;
  const cooldownMs = options.cooldownMs ?? DEFAULT_HYBRID_FAILOVER_COOLDOWN_MS;
  const attempts: HybridFailoverAttempt[] = [];
  let last: T | null = null;
  for (let index = 0; index < chain.length; index += 1) {
    const entry = chain[index];
    const row = options.store.get(entry.providerId);
    if (hybridCooldownStatus(row, now(), threshold) === "open") {
      attempts.push({
        providerId: entry.providerId,
        classification: "transport",
        exitCode: null,
        error: "cooldown",
        skippedCooldown: true,
      });
      options.onSwitch?.({
        providerId: entry.providerId,
        nextProviderId: chain[index + 1]?.providerId ?? null,
        classification: "transport",
        exitCode: null,
        error: "cooldown",
      });
      continue;
    }
    const value = await entry.invoke();
    last = value;
    const classification = classifyHybridTransportFailure(value);
    const exitCode = typeof value.exitCode === "number" ? Math.trunc(value.exitCode) : null;
    const errorText = failureText(value) || null;
    attempts.push({ providerId: entry.providerId, classification, exitCode, error: errorText, skippedCooldown: false });
    if (classification === "none" && !value.error && !value.stderr) {
      if (row) options.store.set(nextHybridCooldownAfterSuccess(row, now()));
      return { result: value, providerId: entry.providerId, attempts, exhausted: false, infraFail: false };
    }
    if (classification === "none") {
      return { result: value, providerId: entry.providerId, attempts, exhausted: false, infraFail: false };
    }
    if (classification === "local-refusal") {
      return { result: value, providerId: entry.providerId, attempts, exhausted: false, infraFail: false };
    }
    const failedAt = now();
    const nextRow = nextHybridCooldownAfterFailure(row, errorText ?? `HTTP ${exitCode ?? "?"}`, failedAt, {
      threshold,
      cooldownMs,
    });
    nextRow.providerId = entry.providerId;
    options.store.set(nextRow);
    options.onSwitch?.({
      providerId: entry.providerId,
      nextProviderId: chain[index + 1]?.providerId ?? null,
      classification,
      exitCode,
      error: errorText,
    });
  }
  return {
    result: last,
    providerId: last ? (attempts[attempts.length - 1]?.providerId ?? null) : null,
    attempts,
    exhausted: true,
    infraFail: true,
  };
}

export interface HybridFailoverExecutorOptions {
  store: HybridCooldownStore;
  now?: () => Date;
  threshold?: number;
  cooldownMs?: number;
  onSwitch?: (step: HybridFailoverSwitch) => void;
  id?: string;
}

/**
 * StepExecutor-обёртка цепочки провайдеров (зеркало ST-143.4
 * createMissionCloudFailoverExecutor, но двигает цепочку ТОЛЬКО на
 * транспортных ошибках): результат без error (в т.ч. будущий gate-fail)
 * возвращается как есть и цепочку не трогает; local-refusal тоже
 * возвращается сразу. Все легли транспортно → последний результат
 * (вызывающий классифицирует его как infra, не как fail задачи).
 */
export function createHybridFailoverExecutor(
  entries: readonly { providerId: string; executor: StepExecutor }[],
  options: HybridFailoverExecutorOptions,
): StepExecutor {
  const first = entries[0];
  return {
    id: options.id ?? "hybrid-failover",
    descriptor: first?.executor.descriptor,
    supports: first ? (route) => first.executor.supports(route) : (route) => route.executor === "cloud",
    async execute(input) {
      const now = options.now ?? ((): Date => new Date());
      let last: StepExecutionResult | undefined;
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        const row = options.store.get(entry.providerId);
        if (hybridCooldownStatus(row, now(), options.threshold) === "open") {
          options.onSwitch?.({
            providerId: entry.providerId,
            nextProviderId: entries[index + 1]?.providerId ?? null,
            classification: "transport",
            exitCode: null,
            error: "cooldown",
          });
          continue;
        }
        last = await entry.executor.execute(input);
        if (!last.error) {
          if (row) options.store.set(nextHybridCooldownAfterSuccess(row, now()));
          return last;
        }
        const classification = classifyHybridTransportFailure({
          exitCode: last.exitCode ?? null,
          error: last.error,
        });
        if (classification !== "transport") return last;
        const failedAt = now();
        const nextRow = nextHybridCooldownAfterFailure(row, last.error, failedAt, {
          threshold: options.threshold,
          cooldownMs: options.cooldownMs,
        });
        nextRow.providerId = entry.providerId;
        options.store.set(nextRow);
        options.onSwitch?.({
          providerId: entry.providerId,
          nextProviderId: entries[index + 1]?.providerId ?? null,
          classification,
          exitCode: typeof last.exitCode === "number" ? Math.trunc(last.exitCode) : null,
          error: last.error,
        });
      }
      return last ?? { output: "", error: "HYB-3.6: цепочка провайдеров пуста или вся в cooldown" };
    },
  };
}
