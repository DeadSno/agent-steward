import { createHash } from "node:crypto";
import {
  loadSettings,
  saveSettings,
  type DigestFrequency,
  type DigestSettings,
  type NotificationFilters,
  type NotificationSettings,
  type NotificationBatchSettings,
  type NotificationTemplates,
  isShadowActive,
  type TriageSettings,
  type NotificationDedupSettings,
} from "./settings.js";
import { buildAnalytics, type AnalyticsRecord, type ErrorAnalyticsRow } from "./core/analytics.js";
import { formatBudgetAlertMessage, type BudgetGateDecision, type InflightBudgetDecision } from "./core/budget.js";
import { getHistory } from "./db/history-repo.js";
import { getDb, withTransaction } from "./db/index.js";
import { sendTelegramMessage, buildApprovalKeyboard } from "./core/telegram.js";
import { buildTelegramDigestActions, formatActionableDigestMessage } from "./core/telegram-digest.js";
import { sendNativeNotification } from "./core/native-notify.js";
import { decideTriage } from "./core/triage-chain.js";
import { recordTriageOutcome } from "./core/triage-shadow.js";
import { scheduleTriageJob } from "./core/triage-worker.js";
import { summarizeNotification, summaryProviderFromTriage } from "./core/summary.js";
import { buildGithubResultComment, publishGithubComment, resolveGithubRef } from "./core/github-sink.js";
import type { TriageInput } from "./core/triage.js";
import { runGuardedNetwork } from "./core/audit.js";
import type { ApprovalRecord } from "./core/audit.js";
import type { EgressGuardOptions } from "./core/permissions.js";
import { t } from "./i18n.js";

/**
 * Статус завершения задачи, который приходит из record-history.
 *
 * Три известных значения оставлены для автодополнения, `(string & {})`
 * сохраняет возможность прийти произвольному статусу из внешней истории
 * (иначе @typescript-eslint/no-redundant-type-constituents считает literals
 * перекрытыми `string`). Поведение и пейлоады не меняются — это только тип.
 */
export type NotificationStatus = "success" | "error" | "timeout" | (string & {});

/** Содержимое уведомления. */
export interface NotificationPayload {
  taskName: string;
  status: NotificationStatus;
  durationMs: number;
  error?: string | null;
  /** Потраченные токены, если известны. */
  tokens?: number | null;
  /** Стоимость запуска в USD, если известна. */
  costUsd?: number | null;
  /** D09: ISO-время события; без него {date}/{time} остаются плейсхолдерами. */
  timestamp?: string | null;
  /** D09: идентификатор запуска для подстановки {runId} в шаблон. */
  runId?: string | null;
  /** D09: имя родителя матрицы для подстановки {matrix} в шаблон. */
  matrix?: string | null;
}

/** Настройки асинхронного триажа (Спринт 31.7). */
export interface NotifyTaskOptions {
  /**
   * Для `llm`/`auto`: доставить уведомление сразу, а вердикт посчитать
   * в отдельном процессе. Тесты и прямые вызовы без опции сохраняют
   * синхронное поведение.
   */
  asyncTriage?: boolean;
  /** Для тестов: подменить запуск фонового процесса. */
  scheduleTriage?: (input: TriageInput, triage: TriageSettings) => unknown;
}

/** Таймаут HTTP-запроса по умолчанию: уведомление не должно подвешивать задачу. */
const REQUEST_TIMEOUT_MS = 10_000;

/** Максимальная задержка backoff между повторами. */
const MAX_RETRY_DELAY_MS = 30_000;

/** Человекочитаемая длительность: 2300 мс → «2.3s». */
export function formatDuration(durationMs: number): string {
  const seconds = Math.max(0, Number(durationMs) || 0) / 1000;
  return `${seconds.toFixed(1)}s`;
}

/** Экранирует regexp-спецсимволы. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Сопоставление имени задачи с шаблоном: `*` — любая последовательность,
 * регистр не важен. `regen-*` покрывает `regen-api`, `regen-ui`.
 */
export function wildcardMatch(pattern: string, value: string): boolean {
  const trimmed = (pattern ?? "").trim();
  if (!trimmed) return false;
  const source = trimmed
    .split("*")
    .map((part) => escapeRegExp(part))
    .join(".*");
  return new RegExp(`^${source}$`, "i").test(value.trim());
}

/** Проверяет, разрешена ли задача фильтрами include/exclude. */
export function isTaskAllowed(taskName: string, filters?: NotificationFilters): boolean {
  if (!filters) return true;
  const name = (taskName ?? "").trim();
  if (!name) return false;
  const exclude = filters.exclude ?? [];
  if (exclude.some((pattern) => wildcardMatch(pattern, name))) return false;
  const include = filters.include ?? [];
  if (include.length === 0) return true;
  return include.some((pattern) => wildcardMatch(pattern, name));
}

/** Подставляет {key} в шаблон; неизвестные плейсхолдеры остаются как есть. */
export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : match,
  );
}

/** D09 (IM-8): список поддерживаемых переменных шаблона уведомления. */
export const TEMPLATE_VARIABLES = [
  "task",
  "status",
  "duration",
  "error",
  "emoji",
  "cost",
  "tokens",
  "date",
  "time",
  "runId",
  "matrix",
] as const;

/** Возвращает имена неизвестных `{переменных}` шаблона (без дублей). */
export function validateTemplateVariables(template: string): string[] {
  const unknown = new Set<string>();
  for (const match of template.matchAll(/\{(\w+)\}/g)) {
    const key = match[1];
    if (!(TEMPLATE_VARIABLES as readonly string[]).includes(key)) unknown.add(key);
  }
  return [...unknown];
}

/**
 * Формат сообщения по умолчанию:
 *  ✅ Задача "Тест" выполнена (2.3s)
 *  ❌ Задача "Тест" упала (2.3s): Quality Gate провален
 */
export function formatNotificationMessage(payload: NotificationPayload, templates?: NotificationTemplates): string {
  const { taskName, status, durationMs, error } = payload;
  const duration = formatDuration(durationMs);
  const isSuccess = status === "success";
  const reason = typeof error === "string" && error.trim() ? t("notify.reason", { error: error.trim() }) : "";
  const tokens =
    typeof payload.tokens === "number" && payload.tokens > 0
      ? t("notify.usage.tokens", { tokens: String(Math.round(payload.tokens)) })
      : "";
  const cost = typeof payload.costUsd === "number" && payload.costUsd > 0 ? `$${payload.costUsd.toFixed(4)}` : "";
  const usage = [tokens, cost].filter(Boolean).join(" · ");
  const usageSuffix = usage ? ` · ${usage}` : "";
  const costVar = usageSuffix;
  const tokensVar = tokens;
  // D09 (IM-8): набор переменных шаблона единый для success/error. Рендер
  // детерминирован: {date}/{time} берутся только из переданного timestamp,
  // часы при форматировании не читаются.
  const templateVars: Record<string, string> = {
    task: taskName,
    status,
    duration,
    emoji: isSuccess ? "✅" : "❌",
    cost: costVar,
    tokens: tokensVar,
    runId: payload.runId ?? "",
    matrix: payload.matrix ?? "",
  };
  if (typeof payload.timestamp === "string" && payload.timestamp.length >= 19) {
    templateVars.date = payload.timestamp.slice(0, 10);
    templateVars.time = payload.timestamp.slice(11, 19);
  }

  if (templates && isSuccess && templates.success.trim()) {
    return renderTemplate(templates.success, {
      ...templateVars,
      error: "",
    });
  }
  if (templates && !isSuccess && templates.error.trim()) {
    return renderTemplate(templates.error, {
      ...templateVars,
      error: reason,
    });
  }

  if (isSuccess) {
    return t("notify.task.success", {
      task: taskName,
      duration,
      cost: usageSuffix,
    });
  }
  return t("notify.task.error", {
    task: taskName,
    duration,
    error: reason,
    cost: usageSuffix,
  });
}

/** Информация о завершении матрицы для уведомления. */
export interface MatrixNotificationInfo {
  parentName: string;
  status: "success" | "error" | "partial";
  total: number;
  success: number;
  error: number;
  message?: string | null;
}

/** Текст уведомления о завершении матрицы. */
export function formatMatrixMessage(info: MatrixNotificationInfo): string {
  const { parentName, status, total, success, error } = info;
  const params = { parent: parentName, total, success, error };
  if (status === "success") {
    return t("notify.matrix.success", params);
  }
  if (status === "partial") {
    return t("notify.matrix.partial", params);
  }
  if (total > 0 && error >= total) {
    return t("notify.matrix.failedAll", params);
  }
  return t("notify.matrix.failed", params);
}

/** Ошибка отправки webhook с признаком, имеет ли смысл повторять запрос. */
class WebhookError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

export interface WebhookOptions extends EgressGuardOptions {
  /** Таймаут одной попытки в мс (по умолчанию 10 с). */
  timeoutMs?: number;
  /** Сколько раз повторить после неудачи (по умолчанию 0). */
  retryCount?: number;
  /** Базовая задержка backoff в мс (по умолчанию 1000). */
  retryDelayMs?: number;
  /** Подмена sleep для тестов. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function validateWebhookUrl(url: string): URL {
  const trimmed = (url ?? "").trim();
  if (!trimmed) {
    throw new Error(t("notify.error.webhookUrlMissing"));
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(t("notify.error.webhookUrlInvalid"));
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(t("notify.error.webhookScheme"));
  }
  return parsed;
}

/**
 * Type guard для AbortError от fetch (DOMException): проверяем свойство `name`
 * на границе внешнего API, не расширяя значение до `any`.
 */
function isAbortError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "name" in err && err.name === "AbortError";
}

/** ST-63.8: egress заблокировал отправку — повторять бессмысленно. */
class EgressBlockedError extends Error {
  readonly status = "degraded" as const;
  constructor(reason: string) {
    super(`ST-63.8: egress заблокирован (status:"degraded"): ${reason}`);
  }
}

/** Одна попытка POST. Бросает WebhookError с признаком retryable. */
async function postOnce(parsed: URL, message: string, timeoutMs: number, egress: EgressGuardOptions): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const guarded = await runGuardedNetwork(
      {
        destination: parsed.href,
        egress: egress.egress,
        egressTask: egress.egressTask ?? "notification",
        egressSource: egress.egressSource ?? "webhook",
      },
      () =>
        fetch(parsed, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: message, text: message }),
          signal: controller.signal,
        }),
    );
    if (!guarded.ok) {
      throw new EgressBlockedError(guarded.reason);
    }
    const response = guarded.value!;

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const retryable = response.status >= 500 || response.status === 429;
      throw new WebhookError(`HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ""}`, retryable);
    }
  } catch (err: unknown) {
    if (err instanceof EgressBlockedError) throw err;
    if (isAbortError(err)) {
      throw new WebhookError(t("notify.error.webhookTimeout", { seconds: timeoutMs / 1000 }), true);
    }
    if (err instanceof WebhookError) throw err;
    // Сетевые ошибки fetch (DNS, соединение) имеет смысл повторять.
    throw new WebhookError(err instanceof Error ? err.message : String(err), true);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Отправляет POST на webhook с повторами и экспоненциальным backoff.
 *
 * Тело совместимо одновременно с Discord (`content`) и Slack (`text`).
 * Повторяются только сетевые ошибки, таймауты, 5xx и 429; прочие 4xx — сразу
 * ошибка (повтор не поможет). Бросает исключение только для диагностики —
 * вызывающий код обязан перехватить его, чтобы уведомление не ломало задачу.
 */
export async function sendWebhook(url: string, message: string, options: WebhookOptions = {}): Promise<void> {
  const parsed = validateWebhookUrl(url);
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? REQUEST_TIMEOUT_MS));
  const retryCount = Math.max(0, Math.floor(options.retryCount ?? 0));
  const retryDelayMs = Math.max(1, Math.floor(options.retryDelayMs ?? 1_000));
  const sleep = options.sleep ?? defaultSleep;

  const attempts = retryCount + 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await postOnce(parsed, message, timeoutMs, options);
      return;
    } catch (err) {
      lastError = err;
      const retryable =
        err instanceof EgressBlockedError || (err instanceof WebhookError && !err.retryable) ? false : true;
      if (!retryable || attempt === attempts - 1) break;
      const delay = Math.min(MAX_RETRY_DELAY_MS, retryDelayMs * 2 ** attempt);
      await sleep(delay);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function webhookOptionsFrom(config: NotificationSettings, egress: EgressGuardOptions): WebhookOptions {
  const webhook = config.webhook;
  return {
    timeoutMs: webhook?.timeoutMs,
    retryCount: webhook?.retryCount,
    retryDelayMs: webhook?.retryDelayMs,
    egress: egress.egress,
    egressTask: egress.egressTask,
    egressSource: egress.egressSource,
  };
}

/**
 * ST-63.8: источник политики для внутренних сетевых вызовов — глобальные
 * настройки прав (`permissions.egress`). Явно переданная опция побеждает.
 */
async function resolveEgressOptions(egress?: EgressGuardOptions): Promise<EgressGuardOptions> {
  const base = {
    egressTask: egress?.egressTask ?? "notification",
    egressSource: egress?.egressSource ?? "notification",
  };
  if (egress?.egress !== undefined) {
    return { ...base, egress: egress.egress };
  }
  try {
    const settings = await loadSettings();
    return { ...base, egress: settings.permissions?.egress ?? null };
  } catch {
    return { ...base, egress: null };
  }
}

/** Канал доставки уведомлений. */
export type NotificationChannel = "webhook" | "telegram" | "native";

/** Результат отправки в один канал. */
export interface ChannelDeliveryResult {
  channel: NotificationChannel;
  ok: boolean;
  error?: string;
  /** ST-63.8: «degraded», если egress-политика заблокировала отправку. */
  status?: "ok" | "degraded";
}

/**
 * Тихие часы: true, если сейчас действует окно `quiet`. Диапазон может
 * переходить через полночь (22:00 → 08:00). Некорректное время — false.
 */
export function isQuietHours(now: Date, quiet?: { enabled?: boolean; from?: string; to?: string } | null): boolean {
  if (!quiet?.enabled) return false;
  const parse = (value: unknown): number | null => {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(typeof value === "string" ? value.trim() : "");
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
  };
  const from = parse(quiet.from);
  const to = parse(quiet.to);
  if (from === null || to === null) return false;
  const minutes = now.getHours() * 60 + now.getMinutes();
  if (from === to) return true;
  if (from < to) return minutes >= from && minutes < to;
  return minutes >= from || minutes < to;
}

/** URL дашборда: настройка, иначе фактический порт сервера, иначе null. */
async function resolveDashboardUrl(config: NotificationSettings): Promise<string | null> {
  const custom = (config.dashboardUrl ?? "").trim();
  if (custom) return custom;
  try {
    const { getDashboardPort } = await import("./server.js");
    const port = getDashboardPort();
    return port ? `http://localhost:${port}` : null;
  } catch {
    return null;
  }
}

/** Токен и chat_id Telegram: настройки важнее переменных окружения. */
function telegramCredentials(config: NotificationSettings): {
  token: string;
  chatId: string;
} {
  const token =
    (config.telegram?.botToken ?? "").trim() || (process.env.OPENCODE_SCHEDULER_TELEGRAM_BOT_TOKEN ?? "").trim();
  const chatId =
    (config.telegram?.chatId ?? "").trim() || (process.env.OPENCODE_SCHEDULER_TELEGRAM_CHAT_ID ?? "").trim();
  return { token, chatId };
}

/**
 * Отправляет сообщение во все включённые каналы и возвращает результат
 * по каждому. Ошибки каналов не прерывают остальные и не содержат секретов.
 */
async function deliverDetailed(
  config: NotificationSettings,
  message: string,
  only?: NotificationChannel,
  egress?: EgressGuardOptions,
): Promise<ChannelDeliveryResult[]> {
  const guard = await resolveEgressOptions(egress);
  const results: ChannelDeliveryResult[] = [];
  const dashboardUrl = await resolveDashboardUrl(config);

  const webhook = config.webhook;
  if ((!only || only === "webhook") && config.enabled && webhook?.enabled && webhook.url.trim()) {
    try {
      await sendWebhook(webhook.url, message, webhookOptionsFrom(config, guard));
      console.log("[agent-steward] Уведомление отправлено в webhook.");
      results.push({ channel: "webhook", ok: true, status: "ok" });
    } catch (err: unknown) {
      const text = err instanceof Error ? err.message : String(err);
      console.error(`[agent-steward] Webhook: ${text}`);
      results.push({
        channel: "webhook",
        ok: false,
        error: text,
        status: err instanceof EgressBlockedError ? "degraded" : undefined,
      });
    }
  }

  const telegram = config.telegram;
  if ((!only || only === "telegram") && config.enabled && telegram?.enabled) {
    const { token, chatId } = telegramCredentials(config);
    if (!token || !chatId) {
      const text = t("notify.error.telegramNoCreds");
      console.error(`[agent-steward] ${text}`);
      results.push({ channel: "telegram", ok: false, error: text });
    } else {
      try {
        const telegramDestination = (telegram.apiBase ?? "https://api.telegram.org").trim();
        const telegramGuarded = await runGuardedNetwork(
          {
            destination: telegramDestination,
            egress: guard.egress,
            egressTask: guard.egressTask ?? "notification",
            egressSource: guard.egressSource ?? "telegram",
          },
          async () => {
            await sendTelegramMessage(token, chatId, message, {
              apiBase: telegram.apiBase,
              parseMode: telegram.parseMode,
              disableNotification: telegram.disableNotification,
              messageThreadId: telegram.messageThreadId,
              includeDashboardLink: telegram.includeDashboardLink,
              dashboardUrl,
            });
            return true;
          },
        );
        if (!telegramGuarded.ok) {
          throw new EgressBlockedError(telegramGuarded.reason);
        }
        console.log("[agent-steward] Уведомление отправлено в Telegram.");
        results.push({ channel: "telegram", ok: true, status: "ok" });
      } catch (err: unknown) {
        const text = err instanceof Error ? err.message : String(err);
        console.error(`[agent-steward] Telegram: ${text}`);
        results.push({
          channel: "telegram",
          ok: false,
          error: text,
          status: err instanceof EgressBlockedError ? "degraded" : undefined,
        });
      }
    }
  }

  const native = config.native;
  if ((!only || only === "native") && config.enabled && native?.enabled) {
    const result = await sendNativeNotification(
      { title: t("notify.native.title"), body: message, sound: native.sound },
      {},
    );
    if (result.success) {
      console.log("[agent-steward] Нативное уведомление показано.");
      results.push({ channel: "native", ok: true });
    } else {
      const text = result.error ?? t("notify.error.nativeFailed");
      console.error(`[agent-steward] Нативное уведомление: ${text}`);
      results.push({ channel: "native", ok: false, error: text });
    }
  }

  return results;
}

/** Отправляет текст во все включённые каналы; true — хотя бы один успешен. */
async function deliver(config: NotificationSettings, message: string, egress?: EgressGuardOptions): Promise<boolean> {
  const results = await deliverDetailed(config, message, undefined, egress);
  return results.some((item) => item.ok);
}

/**
 * BN-4: батчинг уведомлений при высокой частоте запусков.
 *
 * Уведомления, прошедшие rule-based/embedding-дедуп, попадают в короткое
 * окно и доставляются одной сводкой вместо N отдельных сообщений. Таймер
 * unref'ен, поэтому не держит процесс; полная гарантия сброса — через
 * `flushNotificationBatch()` и обработчик `beforeExit`.
 */
interface PendingBatchItem {
  text: string;
  taskName: string;
  status: string;
}

const DEFAULT_BATCH_SETTINGS: NotificationBatchSettings = {
  enabled: false,
  windowSeconds: 30,
  maxItems: 10,
};

let pendingBatch: PendingBatchItem[] = [];
let pendingBatchConfig: NotificationSettings | null = null;
let batchTimer: NodeJS.Timeout | null = null;
let batchWindowMs = DEFAULT_BATCH_SETTINGS.windowSeconds * 1000;
let batchMaxItems = DEFAULT_BATCH_SETTINGS.maxItems;

/** Текущее число накопленных уведомлений (для диагностики и тестов). */
export function getPendingNotificationBatchSize(): number {
  return pendingBatch.length;
}

/**
 * Сбрасывает накопленную сводку синхронно по отношению к вызвавшему:
 * возвращает Promise доставки. Повторный вызов без(items) — no-op.
 */
export async function flushNotificationBatch(): Promise<boolean> {
  if (batchTimer) {
    clearTimeout(batchTimer);
    batchTimer = null;
  }
  if (pendingBatch.length === 0 || !pendingBatchConfig) return false;
  const items = pendingBatch;
  const config = pendingBatchConfig;
  pendingBatch = [];
  pendingBatchConfig = null;
  const lines = items.map((item, index) => `${index + 1}) ${item.taskName} — ${item.status}: ${item.text}`);
  const message = `[agent-steward] Batch summary (${items.length}):\n${lines.join("\n")}`;
  try {
    return await deliver(config, message);
  } catch (err) {
    console.error(
      `[agent-steward] Не удалось отправить сводку уведомлений: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/** Планирует сброс сводки по таймеру (без block'а event loop). */
function scheduleBatchFlush(): void {
  if (batchTimer) return;
  batchTimer = setTimeout(() => {
    batchTimer = null;
    void flushNotificationBatch();
  }, batchWindowMs);
  batchTimer.unref?.();
}

/**
 * Кладёт уведомление в сводку. При достижении лимита сброс ожидается —
 * вызывающий может быть короткоживущим CLI-процессом record-history.
 */
async function enqueueNotificationBatch(config: NotificationSettings, item: PendingBatchItem): Promise<boolean> {
  pendingBatchConfig = config;
  pendingBatch.push(item);
  scheduleBatchFlush();
  if (pendingBatch.length >= batchMaxItems) {
    return await flushNotificationBatch();
  }
  return true;
}

// Гарантированный сброс при завершении короткоживущего процесса
// (record-history / CLI), где таймер может не успеть сработать.
process.on?.("beforeExit", () => {
  if (pendingBatch.length > 0) void flushNotificationBatch();
});

/** E-1.3: окно дедупа бюджетного алерта — не чаще одного раза в сутки. */
const BUDGET_ALERT_WINDOW_MINUTES = 24 * 60;

/**
 * E-1.3: уведомление о превышении бюджета во все включённые каналы.
 *
 * Повторяющиеся алерты с той же причиной подавляются в течение 24 часов
 * через общую таблицу `notification_dedup`. Ошибки доставки и БД только
 * логируются: уведомление не должно ломать запуск задачи (fail-open).
 *
 * @returns true, если хотя бы один канал успешно доставил алерт.
 */
export async function notifyBudgetExceeded(decision: BudgetGateDecision): Promise<boolean> {
  if (decision.allowed) return false;
  return deliverBudgetAlert("budget", decision.reason, formatBudgetAlertMessage(decision));
}

/**
 * ST-121.1: алерт об остановке уже начатого прогона.
 *
 * Использует отдельный dedup-ключ (`budget-inflight`), чтобы kill посреди
 * прогона не подавлялся суточным дедупом pre-run алерта, и доставляется во
 * все включённые каналы (Telegram/native), как обычный бюджетный алерт.
 */
export async function notifyInflightBudgetExceeded(decision: InflightBudgetDecision): Promise<boolean> {
  if (decision.allowed) return false;
  return deliverBudgetAlert("budget-inflight", decision.reason, decision.message);
}

/**
 * TI-29 (R5): алерт денежного cap облачного расхода (80%/100%).
 * Дедуп суточный по причинам (weekly/monthly); ошибки доставки не ломают
 * эскалацию — hold при 100% всё равно срабатывает в execution loop.
 */
export async function notifyCloudSpendCap(evaluation: {
  spentWeekUsd: number;
  spentMonthUsd: number;
  weeklyCap: number | null;
  monthlyCap: number | null;
  alert80: boolean;
  alert100: boolean;
  holdCloud: boolean;
  reasons: string[];
  alertUnknown?: boolean;
  holdUnknown?: boolean;
  unknownShare?: number;
  unknownShareMax?: number | null;
  unknownWeek?: number;
  unknownMonth?: number;
  totalWeek?: number;
  totalMonth?: number;
}): Promise<boolean> {
  if (!evaluation.alert80 && !evaluation.alert100 && !evaluation.alertUnknown) return false;
  const reason = evaluation.reasons.join(",") || "cloud-spend-cap";
  const money = (value: number | null): string => (value === null ? "—" : `${value} USD`);
  const unknown = evaluation.alertUnknown
    ? `; неизвестная стоимость cloud-строк: неделя ${evaluation.unknownWeek ?? 0}/${evaluation.totalWeek ?? 0}, ` +
      `месяц ${evaluation.unknownMonth ?? 0}/${evaluation.totalMonth ?? 0}, ` +
      `доля ${evaluation.unknownShare ?? 0} > ${evaluation.unknownShareMax ?? 0}`
    : "";
  const message =
    `TI-29/PROD-20: облачный расход ${evaluation.holdCloud ? "удержан" : "на подходе к лимиту"}: ` +
    `неделя ${evaluation.spentWeekUsd}/${money(evaluation.weeklyCap)} USD, ` +
    `месяц ${evaluation.spentMonthUsd}/${money(evaluation.monthlyCap)} USD ` +
    `(${evaluation.reasons.join(", ") || "cap"})${unknown}.`;
  return deliverBudgetAlert("cloud-spend-cap", reason, message);
}

/**
 * PROD-13: алерт scoped USD-бюджета (task/workspace/taskClass) на 80%/100%
 * или неизвестной стоимости. Тот же суточный дедуп, fail-open.
 */
export async function notifyProviderBudget(evaluation: {
  primaryReason: string | null;
  alert80: boolean;
  alert100: boolean;
  holdCloud: boolean;
  holdUnknown?: boolean;
  checks?: readonly { scope: string; key: string; totalUsd: number; usdCap: number; reason: string | null }[];
  reasons?: readonly string[];
}): Promise<boolean> {
  if (!evaluation.alert80 && !evaluation.alert100 && !evaluation.holdCloud && !evaluation.holdUnknown) return false;
  const reason = evaluation.primaryReason ?? evaluation.reasons?.join(",") ?? "provider-budget";
  const details = (evaluation.checks ?? [])
    .filter((c) => c.reason)
    .map((c) => `${c.scope} ${c.key}: ${c.totalUsd}/${c.usdCap} USD (${c.reason})`)
    .join("; ");
  const message =
    `PROD-13: scoped USD-бюджет ${evaluation.holdCloud ? "удержан" : "приближается к лимиту"}: ` +
    `${evaluation.primaryReason ?? reason}${details ? `; ${details}` : ""}.`;
  return deliverBudgetAlert("provider-budget", reason, message);
}

/**
 * PROD-23: мгновенный алерт watchdog «dead man's switch» (пропущенное
 * сердце/ноль обработанных элементов). Тот же 24-часовой дедуп по причине
 * и fail-open: отключённые уведомления/ошибка доставки не ломают задачу.
 */
export async function notifyWatchdog(evaluation: {
  primaryReason: string | null;
  reasons?: readonly string[];
  key?: string;
  secondsSinceBeat?: number | null;
  processedCount?: number;
  minProcessedItems?: number;
  zeroItemsWindowMinutes?: number;
}): Promise<boolean> {
  const reason = evaluation.primaryReason ?? evaluation.reasons?.join(",") ?? "dead-man-watchdog";
  if (!evaluation.primaryReason && !(evaluation.reasons && evaluation.reasons.length > 0)) return false;
  const since =
    evaluation.secondsSinceBeat === null || evaluation.secondsSinceBeat === undefined
      ? "никогда"
      : `${evaluation.secondsSinceBeat} с`;
  const items =
    evaluation.processedCount === undefined
      ? ""
      : `; обработано ${evaluation.processedCount}/${evaluation.minProcessedItems ?? 1} за ${evaluation.zeroItemsWindowMinutes ?? 60} мин`;
  const message =
    `PROD-23: watchdog «dead man's switch» сработал для «${evaluation.key ?? "задача"}»: ` +
    `${reason}; последний heartbeat ${since}${items}.`;
  return deliverBudgetAlert("dead-man-watchdog", reason, message);
}

/** Общая доставка бюджетного алерта с суточным дедупом. */
async function deliverBudgetAlert(scope: string, reason: string, message: string): Promise<boolean> {
  try {
    const settings = await loadSettings();
    const config = settings.notifications;
    if (!config?.enabled) return false;

    const dedup: NotificationDedupSettings = {
      enabled: true,
      windowMinutes: BUDGET_ALERT_WINDOW_MINUTES,
      suppressDuplicates: true,
      importantStatuses: [],
      maxCount: 1,
    };
    const db = getDb();
    const key = dedupKey(scope, reason);
    const { isDuplicate } = withTransaction(() => dedupReadOrCreate(db, key, scope, reason, dedup));
    if (isDuplicate) return false;

    return await deliver(config, message);
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    console.error(`[agent-steward] Бюджетный алерт не отправлен: ${text}`);
    return false;
  }
}

/**
 * Уведомляет о завершении задачи во все включённые каналы.
 *
 * Правила:
 *  - `notifications.enabled === false` — ничего не делает;
 *  - `onlyOnError === true` — успешные запуски пропускаются;
 *  - фильтры include/exclude отсекают задачи по имени;
 *  - ошибки отправки только логируются, наружу не выбрасываются.
 */

/**
 * Дедуп уведомлений (Спринт 31.2): группирует повторяющиеся уведомления о
 * задаче в окне времени, считает повторы и не подавляет важные статусы.
 *
 * Ключ группировки: taskName + status. Запись хранится в SQLite, поэтому
 * счётчик сохраняется между короткоживущими процессами record-history.
 */
export interface DedupRecord {
  key: string;
  taskName: string;
  status: string;
  count: number;
  firstAt: string;
  lastAt: string;
  windowMinutes: number;
}

/**
 * Строка таблицы `notification_dedup` в snake_case (как её возвращает
 * `node:sqlite`). Граница БД: `SqliteStatement.get()` типизирован как `any`
 * в src/db/index.ts, поэтому сужаем до доменного интерфейса сразу на чтении.
 */
interface DedupRow {
  key: string;
  task_name: string;
  status: string;
  count: number;
  first_at: string;
  last_at: string;
  window_minutes: number | null;
}

/** Ключ дедупа: комбинация задачи и статуса. */
function dedupKey(taskName: string, status: string): string {
  return (taskName + "|" + status).toLowerCase();
}

/** Читает или создаёт запись дедупа. Возвращает { record, isDuplicate }.
 * Если записи нет или окно истекло — создаёт новую с count=1.
 * Если есть и окно ещё активно — увеличивает count и возвращает isDuplicate=true.
 */
function dedupReadOrCreate(
  db: ReturnType<typeof getDb>,
  key: string,
  taskName: string,
  status: string,
  dedup: NotificationDedupSettings,
): { record: DedupRecord; isDuplicate: boolean } {
  const now = new Date().toISOString();
  const row = db.prepare("SELECT * FROM notification_dedup WHERE key = ?").get(key) as DedupRow | undefined;

  if (!row) {
    db.prepare(
      "INSERT INTO notification_dedup (key, task_name, status, count, first_at, last_at, window_minutes) VALUES (?, ?, ?, 1, ?, ?, ?)",
    ).run(key, taskName, status, now, now, dedup.windowMinutes);
    return {
      record: {
        key,
        taskName,
        status,
        count: 1,
        firstAt: now,
        lastAt: now,
        windowMinutes: dedup.windowMinutes,
      },
      isDuplicate: false,
    };
  }

  const last = new Date(row.last_at).getTime();
  const nowMs = new Date(now).getTime();
  const windowMs = (row.window_minutes ?? dedup.windowMinutes) * 60 * 1000;

  if (nowMs - last > windowMs) {
    // Окно истекло — начинаем заново.
    db.prepare(
      "UPDATE notification_dedup SET count = 1, first_at = ?, last_at = ?, window_minutes = ? WHERE key = ?",
    ).run(now, now, dedup.windowMinutes, key);
    return {
      record: {
        key,
        taskName,
        status,
        count: 1,
        firstAt: now,
        lastAt: now,
        windowMinutes: dedup.windowMinutes,
      },
      isDuplicate: false,
    };
  }

  const count = Math.min(Number(row.count) + 1, dedup.maxCount);
  db.prepare("UPDATE notification_dedup SET count = ?, last_at = ? WHERE key = ?").run(count, now, key);
  return {
    record: {
      key,
      taskName,
      status,
      count,
      firstAt: row.first_at,
      lastAt: now,
      windowMinutes: row.window_minutes ?? dedup.windowMinutes,
    },
    isDuplicate: true,
  };
}

/** Подавлять ли уведомление по дедупу: только если не важный статус. */
function isDedupSuppressed(status: string, dedup: NotificationDedupSettings): boolean {
  const important = dedup.importantStatuses.some((s: string) => s.toLowerCase() === status.toLowerCase());
  return !important;
}

/** Добавляет счётчик повторов к сообщению, если это не первое уведомление. */
function messageWithDedupCount(message: string, count: number): string {
  if (count <= 1) return message;
  return message + " " + t("notify.dedup.count", { count });
}

/**
 * Эмбеддинг-дедуп (Спринт 31.1): семантическое подавление похожих уведомлений.
 *
 * Вектор сообщения считается простым баг-векторизатором (bag-of-words с
 * TF-IDF-like взвешиванием) — без новых зависимостей, как требует дорожная
 * карта. Косинусное сходство считается брутфорсом по всем векторам в окне.
 * В будущем можно заменить на nomic-embed-text-v2-moe или другую модель.
 */

/** Строка `notification_embeddings`, достаточная для поиска похожего вектора. */
interface EmbeddingRow {
  key: string;
  embedding_json: string;
}

/** Размерность вектора фиксирована: feature hashing, а не словарь сообщения. */
const EMBEDDING_DIMENSION = 512;

/** FNV-1a 32-bit — стабильный хеш токена между процессами и запусками. */
function fnv1a32(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function embeddingKey(taskName: string, status: string): string {
  return `emb:${(taskName + "|" + status).toLowerCase()}`;
}

/**
 * CJK-символы: хирагана, катакана, хань, совместимые идеограммы, хангыль.
 * Регэксп без `g`, проверяется посимвольно.
 */
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

/** Латиница, кириллица, цифры и диакритика — как раньше, но без вырезания CJK. */
const TOKEN_CHUNK_RE =
  /[a-z\u00c0-\u024f\u0400-\u04ff0-9]+|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g;

/**
 * Простой токенизатор: слова, цифры, нижний регистр.
 *
 * B14: CJK-блоки больше не вырезаются. Иероглифы не разделены пробелами,
 * поэтому слово режется на перекрывающиеся биграммы («任务失败» → «任务»,
 * «务失», «失败»); одиночный иероглиф остаётся униграммой. Это даёт
 * ненулевой вектор для `zh`/`ja`/`ko` и работает без словарей и
 * `Intl.Segmenter`, одинаково на всех платформах.
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.toLowerCase().matchAll(TOKEN_CHUNK_RE)) {
    const chunk = match[0];
    if (CJK_CHAR_RE.test(chunk[0])) {
      const chars = Array.from(chunk);
      if (chars.length === 1) {
        tokens.push(chars[0]);
        continue;
      }
      for (let i = 0; i < chars.length - 1; i++) {
        tokens.push(chars[i] + chars[i + 1]);
      }
    } else {
      tokens.push(chunk);
    }
  }
  return tokens;
}

/**
 * Вектор сообщения: feature hashing в фиксированную размерность.
 *
 * Раньше длина вектора равнялась числу уникальных слов, а индекс — порядку
 * первого появления. Такие векторы нельзя сравнивать позиционно: один и тот
 * же текст с другим порядком слов давал сходство < 1, а векторы разной длины
 * вообще пропускались. Теперь каждый токен детерминированно проецируется
 * в [0, EMBEDDING_DIMENSION), поэтому косинус корректен для любых двух текстов.
 * Вес — 1 + log(tf), L2-нормализация; знак из старшего бита хеша снижает
 * влияние коллизий.
 */
export function textToVector(text: string): number[] {
  const tokens = tokenize(text);
  const vec: number[] = new Array<number>(EMBEDDING_DIMENSION).fill(0);
  if (tokens.length === 0) return vec;

  const counts = new Map<string, number>();
  for (const tok of tokens) counts.set(tok, (counts.get(tok) ?? 0) + 1);

  for (const [tok, count] of counts) {
    const hash = fnv1a32(tok);
    const idx = hash % EMBEDDING_DIMENSION;
    const sign = (hash & 0x80000000) !== 0 ? -1 : 1;
    vec[idx] += sign * (1 + Math.log(count));
  }

  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  }
  return vec;
}

function cosineSimilarity(a: number[], b: number[]): number {
  // Векторы разных размерностей несравнимы: это разные пространства признаков.
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  if (denom === 0) return 0;
  return dot / denom;
}

/**
 * Безопасный разбор JSON-вектора из БД — граница внешних данных.
 * Возвращает null для битых/нечисловых записей вместо `any` из JSON.parse.
 */
function parseNumberArray(json: string): number[] | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  const result: number[] = [];
  for (const item of value) {
    if (typeof item !== "number") return null;
    result.push(item);
  }
  return result;
}

/**
 * Проверяет, есть ли в БД вектор, достаточно похожий на text.
 * Сравниваются только векторы той же задачи и того же статуса: иначе успех
 * одной задачи «заражал» бы ошибки другой. Берём последние LIMIT векторов окна.
 */
function embeddingExists(
  db: ReturnType<typeof getDb>,
  taskName: string,
  status: string,
  message: string,
  threshold: number,
  windowMinutes: number,
): { found: boolean; key: string } | null {
  const since = new Date(Date.now() - windowMinutes * 60_000).toISOString();
  const rows = db
    .prepare(
      "SELECT key, embedding_json FROM notification_embeddings " +
        "WHERE task_name = ? AND status = ? AND created_at >= ? " +
        "ORDER BY created_at DESC LIMIT 500",
    )
    .all(taskName, status, since) as EmbeddingRow[];
  const vec = textToVector(message);
  let bestKey = "";
  let bestSim = 0;
  for (const row of rows) {
    const emb = parseNumberArray(row.embedding_json);
    if (emb === null) continue;
    if (emb.length !== vec.length) continue;
    const sim = cosineSimilarity(vec, emb);
    if (sim > bestSim) {
      bestSim = sim;
      bestKey = row.key;
    }
  }
  if (bestSim >= threshold) return { found: true, key: bestKey };
  return null;
}

/**
 * Сохраняет вектор сообщения в БД.
 * Ключ уникален для каждого сообщения (а не task|status): храним историю,
 * иначе INSERT OR REPLACE оставлял бы только последний вектор и дедуп
 * сравнивал бы новое сообщение само с собой.
 */
function storeEmbedding(
  db: ReturnType<typeof getDb>,
  taskName: string,
  status: string,
  message: string,
  vector: number[],
  windowMinutes: number,
): void {
  const now = new Date().toISOString();
  const key = embeddingKey(taskName, status) + `:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
  db.prepare(
    "INSERT INTO notification_embeddings (key, task_name, status, message_text, embedding_json, dimension, created_at, window_minutes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(key, taskName, status, message, JSON.stringify(vector), vector.length, now, windowMinutes);
}

/** Очищает старые векторы вне окна и лишние сверх maxVectors. */
function cleanupEmbeddings(db: ReturnType<typeof getDb>, windowMinutes: number, maxVectors?: number): void {
  const since = new Date(Date.now() - windowMinutes * 60_000).toISOString();
  db.prepare("DELETE FROM notification_embeddings WHERE created_at < ?").run(since);
  if (maxVectors && maxVectors > 0) {
    db.prepare(
      "DELETE FROM notification_embeddings WHERE key NOT IN (" +
        "SELECT key FROM notification_embeddings ORDER BY created_at DESC LIMIT ?)",
    ).run(maxVectors);
  }
}

/* ------------------------------------------------------------------------- *
 * ST-120.2: уведомление о точке одобрения с кнопками Approve/Reject.
 * ------------------------------------------------------------------------- */

export interface ApprovalNotificationInput {
  approval: ApprovalRecord;
  /** План исполнения; из него собирается краткая сводка шагов. */
  plan?: unknown;
  /** Дифф/патч или иной доказательный текст. */
  diff?: string | null;
  /** false — не печатать дифф (настройка `includeDiff`). */
  includeDiff?: boolean;
  /** Лимит символов диффа в сообщении (по умолчанию 3000). */
  maxDiffChars?: number;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Краткая сводка плана: задача, класс риска, шаги и их типы. */
export function formatApprovalPlan(plan: unknown): string {
  const root = asPlainRecord(plan);
  if (!root) return "";
  const context = asPlainRecord(root.context) ?? {};
  const steps = Array.isArray(root.steps) ? root.steps : [];
  const lines: string[] = [];
  if (typeof context.taskName === "string" && context.taskName.trim()) {
    lines.push(`Задача: ${context.taskName.trim()}`);
  }
  if (typeof context.riskClass === "string" && context.riskClass.trim()) {
    lines.push(`Класс риска: ${context.riskClass.trim()}`);
  }
  steps.slice(0, 12).forEach((item, index) => {
    const step = asPlainRecord(item);
    if (!step) return;
    const name = typeof step.stepName === "string" && step.stepName.trim() ? step.stepName.trim() : `шаг ${index + 1}`;
    const type = typeof step.taskType === "string" && step.taskType.trim() ? ` (${step.taskType.trim()})` : "";
    lines.push(`${index + 1}. ${name}${type}`);
  });
  if (steps.length > 12) {
    lines.push(`… ещё ${steps.length - 12} шаг(ов)`);
  }
  return lines.join("\n");
}

/** Обрезает дифф до лимита, сохраняя пометку об усечении. */
export function truncateApprovalDiff(diff: string, maxChars = 3000): string {
  const value = String(diff ?? "")
    .replace(/\r\n/g, "\n")
    .trimEnd();
  const max = Math.max(100, Math.floor(maxChars));
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n… (дифф обрезан: ${value.length} символов)`;
}

/** Текст уведомления о запросе одобрения (чистая функция, без сети). */
export function formatApprovalMessage(input: ApprovalNotificationInput): string {
  const approval = input.approval;
  const lines = [
    `🔐 Требуется одобрение: ${approval.taskName}`,
    `Класс риска: ${approval.riskClass}`,
    `Запрос: ${approval.requestId}`,
  ];
  if (approval.runRef) lines.push(`Run: ${approval.runRef}`);
  if (approval.expiresAt) {
    const mode = approval.autoReject ? " (по таймауту — автоотклонение)" : "";
    lines.push(`Дедлайн: ${approval.expiresAt}${mode}`);
  }
  if (approval.reason) lines.push(`Причина: ${approval.reason}`);
  const planSummary = formatApprovalPlan(input.plan);
  if (planSummary) lines.push("", "План:", planSummary);
  const diff = String(input.diff ?? "").trim();
  if (diff && input.includeDiff !== false) {
    lines.push("", "Дифф:", truncateApprovalDiff(diff, input.maxDiffChars));
  }
  lines.push("", "Решение: Approve или Reject кнопкой ниже.");
  return lines.join("\n");
}

/**
 * Отправляет запрос одобрения в Telegram с inline-кнопками.
 *
 * В отличие от обычных уведомлений, тихие часы и фильтры не применяются:
 * запрос одобрения блокирует запуск и требует решения. Ошибки не
 * пробрасываются наружу — гейт не должен падать из-за недоступного канала.
 */
export async function notifyApprovalRequested(input: ApprovalNotificationInput): Promise<ChannelDeliveryResult[]> {
  const results: ChannelDeliveryResult[] = [];
  try {
    if (input.approval.status !== "pending") return results;
    const settings = await loadSettings();
    const config = settings.notifications;
    if (!config?.enabled || !config.telegram?.enabled) return results;
    const { token, chatId } = telegramCredentials(config);
    if (!token || !chatId) {
      const text = t("notify.error.telegramNoCreds");
      console.error(`[agent-steward] ${text}`);
      results.push({ channel: "telegram", ok: false, error: text });
      return results;
    }

    const telegram = config.telegram;
    const dashboardUrl = await resolveDashboardUrl(config);
    const message = formatApprovalMessage(input);
    const destination = (telegram.apiBase ?? "https://api.telegram.org").trim();
    const guarded = await runGuardedNetwork(
      {
        destination,
        egress: settings.permissions?.egress ?? null,
        egressTask: input.approval.taskName,
        egressSource: "approval",
      },
      async () => {
        await sendTelegramMessage(token, chatId, message, {
          apiBase: telegram.apiBase,
          parseMode: telegram.parseMode,
          disableNotification: false,
          messageThreadId: telegram.messageThreadId,
          includeDashboardLink: telegram.includeDashboardLink,
          dashboardUrl,
          replyMarkup: buildApprovalKeyboard(input.approval.requestId),
        });
        return true;
      },
    );
    if (!guarded.ok) {
      throw new EgressBlockedError(guarded.reason);
    }
    console.log("[agent-steward] Запрос одобрения отправлен в Telegram.");
    results.push({ channel: "telegram", ok: true, status: "ok" });
  } catch (err: unknown) {
    const text = err instanceof Error ? err.message : String(err);
    console.error(`[agent-steward] Approval Telegram: ${text}`);
    results.push({
      channel: "telegram",
      ok: false,
      error: text,
      status: err instanceof EgressBlockedError ? "degraded" : undefined,
    });
  }
  return results;
}

export async function notifyTaskCompletion(
  taskName: string,
  status: NotificationStatus,
  durationMs: number,
  error?: string | null,
  tokens?: number | null,
  costUsd?: number | null,
  options: NotifyTaskOptions = {},
): Promise<void> {
  try {
    const settings = await loadSettings();
    const config = settings.notifications;
    const egressGuard = {
      egress: settings.permissions?.egress ?? null,
      egressTask: taskName,
      egressSource: "notify",
    };
    if (!config?.enabled) return;
    if (config.onlyOnError && status === "success") return;
    if (!isTaskAllowed(taskName, config.filters)) return;
    // Тихие часы подавляют успешные запуски, но не ошибки и таймауты.
    if (isQuietHours(new Date(), config.quietHours) && status !== "error" && status !== "timeout") {
      return;
    }

    // Триаж (31.7): в llm/auto уведомление не ждёт локальную модель.
    // Вердикт считается фоновым процессом и пишется в persistent-аудит.
    // В rules правила остаются синхронными, потому что только они подавляют.
    // В shadow-режиме решение фиксируется, но уведомление не подавляется.
    const triageInput = { taskName, status, error, durationMs, tokens, costUsd };
    const triageSettings = config.triage;
    const mode = triageSettings?.mode ?? "off";
    const shadowActive = isShadowActive(triageSettings?.shadow);

    if (triageSettings && (mode === "llm" || mode === "auto") && options.asyncTriage) {
      try {
        const job = (options.scheduleTriage ?? scheduleTriageJob)(triageInput, triageSettings);
        // Injected scheduler может быть асинхронным — не оставляем rejection.
        if (job && typeof (job as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(job).catch((err: unknown) => {
            console.error(
              `[agent-steward] Ошибка фонового триажа: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }
      } catch (err: unknown) {
        console.error(
          `[agent-steward] Не удалось запустить фоновый триаж: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else if (mode !== "off") {
      const triage = await decideTriage(triageInput, triageSettings, egressGuard);
      const suppressed = !shadowActive && triage.action === "skip";
      recordTriageOutcome(triageInput, triage, { shadowActive, suppressed });
      if (suppressed) return;
    }

    // Дедуп (31.2): группирует похожие уведомления в окне времени,
    // считает повторы, но не подавляет важные статусы.
    let dedupCount = 1;
    if (config.dedup?.enabled && config.dedup.suppressDuplicates) {
      const dedup = config.dedup;
      const db = getDb();
      const key = dedupKey(taskName, status);
      // Читать-изменять-записать нужно атомарно: иначе два процесса
      // (задача + дашборд) теряют инкременты счётчика повторов.
      const { record, isDuplicate } = withTransaction(() => dedupReadOrCreate(db, key, taskName, status, dedup));
      dedupCount = record.count;
      if (isDuplicate && isDedupSuppressed(status, dedup)) {
        return;
      }
    }

    const baseMessage = messageWithDedupCount(
      formatNotificationMessage({ taskName, status, durationMs, error, tokens, costUsd }, config.templates),
      dedupCount,
    );

    // Эмбеддинг-дедуп (31.1): семантическое подавление похожих сообщений.
    // Проверяется после rule-based дедупа: если вектор совпадает с существующим
    // на пороге threshold, уведомление подавляется (если не важный статус).
    if (config.embedding?.enabled && config.embedding.suppressDuplicates) {
      const db = getDb();
      const message = baseMessage;
      const hit = embeddingExists(
        db,
        taskName,
        status,
        message,
        config.embedding.threshold,
        config.embedding.windowMinutes ?? 60,
      );
      if (
        hit &&
        isDedupSuppressed(
          status,
          config.dedup ?? {
            enabled: false,
            windowMinutes: 60,
            suppressDuplicates: false,
            importantStatuses: ["error", "timeout"],
            maxCount: 999,
          },
        )
      ) {
        return;
      }
      const vec = textToVector(message);
      storeEmbedding(db, taskName, status, message, vec, config.embedding.windowMinutes ?? 60);
      cleanupEmbeddings(db, config.embedding.windowMinutes ?? 60, config.embedding.maxVectors);
    }

    // Саммари (31.3): в режиме summary используем три строки от модели,
    // при любом отказе остаётся детерминированное усечение или базовое сообщение.
    let finalMessage = baseMessage;
    if (config.summary?.enabled) {
      const summary = await summarizeNotification(
        {
          taskName,
          status,
          error: error ?? undefined,
          durationMs,
          tokens: tokens ?? undefined,
          costUsd: costUsd ?? undefined,
        },
        config.summary,
        summaryProviderFromTriage(config.triage),
        { ...egressGuard },
      );
      if (summary.lines.length) {
        finalMessage = messageWithDedupCount(`${taskName} — ${status}\n${summary.lines.join("\n")}`, dedupCount);
      }
    }
    // BN-4: при включённом батчинге отдельные сообщения заменяются одной
    // сводкой. Важные статусы тоже батчатся, но окно короткое (по умолчанию
    // 30 с), а достигший лимита items сбрасывает сводку немедленно.
    if (config.batch?.enabled) {
      batchWindowMs = config.batch.windowSeconds * 1000;
      batchMaxItems = config.batch.maxItems;
      await enqueueNotificationBatch(config, {
        text: finalMessage,
        taskName,
        status,
      });
      return;
    }
    await deliver(config, finalMessage, egressGuard);

    // ST-143.6: GitHub sink (opt-in) — только небатчевый путь выше; publishGithubComment
    // никогда не бросает (fail-open с причиной в лог), запуск задачи этим не ломается.
    const gh = config.github;
    if (gh?.enabled && !(gh.onlyOnError && status === "success")) {
      const ref = resolveGithubRef(gh);
      if (ref) {
        const runKey = createHash("sha256")
          .update(`${taskName}|${status}|${durationMs}|${error ?? ""}`)
          .digest("hex")
          .slice(0, 16);
        const res = await publishGithubComment({
          ref,
          body: buildGithubResultComment({ taskName, status, durationMs, error, tokens, costUsd, runKey }),
        });
        if (!res.posted && res.reason !== "duplicate") {
          console.error(`[agent-steward] GitHub sink: ${res.reason}`);
        }
      } else {
        console.error("[agent-steward] GitHub sink: не удалось разобрать repo/issue из настроек уведомлений");
      }
    }
  } catch (err: unknown) {
    // Уведомление не должно ломать запись истории и саму задачу.
    console.error(`[agent-steward] Ошибка подготовки уведомления: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Уведомляет о завершении матрицы (Спринт 20).
 *
 * partial — только при `matrix.onPartial`; полный провал — при
 * `matrix.onAllFailed`; успех — только когда `onlyOnError === false`.
 */
export async function notifyMatrixCompletion(info: MatrixNotificationInfo): Promise<void> {
  try {
    const settings = await loadSettings();
    const config = settings.notifications;
    if (!config?.enabled) return;
    const matrix = config.matrix;
    if (!matrix?.enabled) return;
    if (!isTaskAllowed(info.parentName, config.filters)) return;

    if (info.status === "partial" && !matrix.onPartial) return;
    if (info.status === "error" && !matrix.onAllFailed) return;
    if (info.status === "success" && config.onlyOnError) return;
    if (isQuietHours(new Date(), config.quietHours) && info.status !== "error") {
      return;
    }

    await deliver(config, formatMatrixMessage(info));
  } catch (err: unknown) {
    console.error(`[agent-steward] Ошибка уведомления о матрице: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Запись о незавершённом запуске (для детектора зависших матриц). */
export interface RunningTaskRecord {
  id: number;
  taskName: string;
  startedAt: string;
}

/** Найденный зависший клон матрицы. */
export interface StuckMatrixClone {
  id: number;
  cloneName: string;
  parentName: string;
  startedAt: string;
  minutes: number;
}

/**
 * Ищет клоны матриц, которые выполняются дольше порога.
 * `parentByClone` — соответствие «имя клона → имя родителя» (без регистра).
 */
export function findStuckMatrixClones(
  running: RunningTaskRecord[],
  parentByClone: Map<string, string>,
  now: Date,
  thresholdMinutes: number,
): StuckMatrixClone[] {
  if (!Number.isFinite(thresholdMinutes) || thresholdMinutes <= 0) return [];
  const thresholdMs = thresholdMinutes * 60_000;
  const result: StuckMatrixClone[] = [];
  for (const record of running) {
    const parentName = parentByClone.get(record.taskName.toLowerCase());
    if (!parentName) continue;
    const started = new Date(record.startedAt).getTime();
    if (!Number.isFinite(started)) continue;
    const elapsed = now.getTime() - started;
    if (elapsed < thresholdMs) continue;
    result.push({
      id: record.id,
      cloneName: record.taskName,
      parentName,
      startedAt: record.startedAt,
      minutes: Math.floor(elapsed / 60_000),
    });
  }
  return result;
}

/** Текст уведомления о зависшем клоне матрицы. */
export function formatStuckMatrixMessage(stuck: StuckMatrixClone): string {
  return t("notify.stuck", {
    parent: stuck.parentName,
    clone: stuck.cloneName,
    minutes: stuck.minutes,
    startedAt: stuck.startedAt,
  });
}

/** Отправляет уведомление о зависшем клоне, если матрицы включены. */
export async function notifyStuckMatrix(stuck: StuckMatrixClone): Promise<boolean> {
  try {
    const settings = await loadSettings();
    const config = settings.notifications;
    if (!config?.enabled) return false;
    if (!config.matrix?.enabled) return false;
    if (!isTaskAllowed(stuck.parentName, config.filters)) return false;
    return await deliver(config, formatStuckMatrixMessage(stuck));
  } catch (err: unknown) {
    console.error(
      `[agent-steward] Ошибка уведомления о зависшей матрице: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/** Сводка для дайджеста. */
export interface DigestSummary {
  period: "daily" | "weekly";
  windowDays: number;
  total: number;
  success: number;
  error: number;
  partial: number;
  successRate: number;
  tokens: number;
  costUsd: number;
  topErrors: ErrorAnalyticsRow[];
}

/** Форматирует деньги: $0.0412. */
function formatMoney(value: number): string {
  return `$${value.toFixed(4)}`;
}

/** Форматирует локальную дату DD.MM.YYYY. */
function formatLocalDate(date: Date): string {
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${day}.${month}.${date.getFullYear()}`;
}

/** Строит сводку дайджеста из записей истории. */
export function buildDigestSummary(
  records: AnalyticsRecord[],
  options: { frequency: DigestFrequency; now?: Date },
): DigestSummary {
  const now = options.now ?? new Date();
  const windowDays = options.frequency === "weekly" ? 7 : 1;
  const report = buildAnalytics(records, {
    days: windowDays,
    now,
    topLimit: 5,
  });
  return {
    period: options.frequency,
    windowDays,
    total: report.totals.total,
    success: report.totals.success,
    error: report.totals.error,
    partial: report.totals.partial,
    successRate: report.totals.successRate,
    tokens: report.totals.tokens,
    costUsd: report.totals.costUsd,
    topErrors: report.errors,
  };
}

/** Текст дайджеста. */
export function formatDigestMessage(summary: DigestSummary, now: Date = new Date()): string {
  const periodLabel = summary.period === "weekly" ? t("notify.digest.period.weekly") : t("notify.digest.period.daily");
  const lines = [
    t("notify.digest.title", { period: periodLabel, date: formatLocalDate(now) }),
    t("notify.digest.runs", {
      total: summary.total,
      success: summary.success,
      error: summary.error,
      partial: summary.partial,
      rate: summary.successRate,
    }),
    t("notify.digest.cost", {
      cost: formatMoney(summary.costUsd),
      tokens: summary.tokens,
    }),
  ];
  if (summary.topErrors.length > 0) {
    lines.push(t("notify.digest.topErrors"));
    for (const row of summary.topErrors) {
      lines.push(t("notify.digest.topErrorRow", { message: row.message, count: row.count }));
    }
  } else if (summary.total > 0) {
    lines.push(t("notify.digest.noErrors"));
  }
  return lines.join("\n");
}

/**
 * Пора ли отправлять дайджест.
 *
 * daily — раз в сутки после `digest.time`; weekly — по понедельникам после
 * `digest.time`. `lastSentAt` защищает от повторной отправки после перезапуска.
 */
export function isDigestDue(digest: DigestSettings, now: Date): boolean {
  if (!digest.enabled) return false;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec((digest.time ?? "").trim());
  if (!match) return false;
  const hour = Number(match[1]);
  const minute = Number(match[2]);

  const target = new Date(now.getTime());
  target.setHours(hour, minute, 0, 0);
  if (digest.frequency === "weekly") {
    // Понедельник текущей недели (getDay(): 0 = воскресенье).
    const offset = (target.getDay() + 6) % 7;
    target.setDate(target.getDate() - offset);
  }

  if (now.getTime() < target.getTime()) return false;
  if (!digest.lastSentAt) return true;
  const last = new Date(digest.lastSentAt).getTime();
  return !Number.isFinite(last) || last < target.getTime();
}

/**
 * Собирает и отправляет дайджест.
 *
 * `updateLastSentAt` включается только для плановой отправки: ручная кнопка
 * «Отправить сейчас» не должна сдвигать расписание.
 */
export async function sendDigestNow(
  options: { now?: Date; updateLastSentAt?: boolean } = {},
): Promise<{ success: boolean; message: string }> {
  const now = options.now ?? new Date();
  try {
    const settings = await loadSettings();
    const config = settings.notifications;
    if (!config?.enabled) {
      return { success: false, message: t("notify.error.digestDisabled") };
    }
    const channels: NotificationChannel[] = [];
    if (config.webhook?.enabled && config.webhook.url.trim()) channels.push("webhook");
    if (config.telegram?.enabled) channels.push("telegram");
    if (config.native?.enabled) channels.push("native");
    if (channels.length === 0) {
      return {
        success: false,
        message: t("notify.error.digestNoChannels"),
      };
    }
    const digest = config.digest;
    if (!digest) {
      return { success: false, message: t("notify.error.digestMissing") };
    }

    const records = getHistory(null, 5000) as AnalyticsRecord[];
    const summary = buildDigestSummary(records, {
      frequency: digest.frequency,
      now,
    });
    let text = formatDigestMessage(summary, now);
    // PROD-11: actionable-секция (ожидающие одобрения + review-ссылка, cap
    // 80/100, последний маршрут/стоимость). Ленивые импорты и fail-open:
    // недоступность панели/ledger не ломает базовый дайджест.
    try {
      const [{ listApprovalPanel }, { listAllGateOutcomes, listRuns }, cloudSpendCap, providerBudgets, cooldownLedger] =
        await Promise.all([
          import("./core/approval-api.js"),
          import("./db/runs-repo.js"),
          import("./core/cloud-spend-cap.js"),
          import("./core/provider-budgets.js"),
          import("./db/cooldown-ledger.js"),
        ]);
      const panel = listApprovalPanel({ limit: 50 });
      const rows = listAllGateOutcomes();
      const spend = cloudSpendCap.sumCloudSpendUsd(rows, now);
      const capEval = cloudSpendCap.evaluateCloudSpendCap({
        config: cloudSpendCap.getCloudSpendCapConfig(),
        spentWeekUsd: spend.spentWeekUsd,
        spentMonthUsd: spend.spentMonthUsd,
        knownWeek: spend.knownWeek,
        knownMonth: spend.knownMonth,
        unknownWeek: spend.unknownWeek,
        unknownMonth: spend.unknownMonth,
        totalWeek: spend.totalWeek,
        totalMonth: spend.totalMonth,
      });
      const latestGate = rows.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
      // PROD-13: scoped-бюджеты и cooldown в дайджест (fail-open внутри try).
      let providerBudget: {
        primaryReason: string | null;
        alert80: boolean;
        alert100: boolean;
        holdCloud: boolean;
        holdUnknown: boolean;
        providersInCooldown: string[];
      } | null = null;
      try {
        const budgetsConfig = providerBudgets.getProviderBudgetsConfig();
        const enriched = providerBudgets.enrichRowsWithRuns(rows, listRuns(null, 10000));
        const scopedChecks = budgetsConfig.limits.map((limit) =>
          providerBudgets.evaluateSingleLimit(enriched.rows, limit, now),
        );
        const health = providerBudgets.buildProviderHealthView(
          cooldownLedger.listHybridProviderCooldowns(),
          enriched.rows,
          now,
        );
        const firstHold = scopedChecks.find((c) => c.hold || c.holdUnknown);
        const firstAlert = scopedChecks.find((c) => c.alert80);
        providerBudget = {
          primaryReason: firstHold?.reason ?? firstAlert?.reason ?? null,
          alert80: scopedChecks.some((c) => c.alert80),
          alert100: scopedChecks.some((c) => c.alert100),
          holdCloud: scopedChecks.some((c) => c.hold || c.holdUnknown),
          holdUnknown: scopedChecks.some((c) => c.holdUnknown),
          providersInCooldown: health.filter((p) => p.status === "cooldown").map((p) => p.providerId),
        };
      } catch {
        providerBudget = null;
      }
      const reviewUrl = await resolveDashboardUrl(config);
      const actions = buildTelegramDigestActions({
        pendingApprovals: panel.success ? panel.approvals : [],
        cap: capEval.enabled ? capEval : null,
        reviewUrl,
        routeCost: latestGate ?? null,
        providerBudget,
      });
      text = formatActionableDigestMessage(text, actions);
    } catch {
      // Fail-open: дайджест уходит без actionable-секции.
    }
    if (!(await deliver(config, text))) {
      return { success: false, message: t("notify.error.digestFailed") };
    }

    if (options.updateLastSentAt) {
      await saveSettings({
        notifications: {
          ...config,
          digest: { ...digest, lastSentAt: now.toISOString() },
        },
      });
    }
    return { success: true, message: t("notify.ok.digestSent") };
  } catch (err: unknown) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Плановая проверка дайджеста: отправляет, если пора. Возвращает true при отправке. */
export async function maybeSendDigest(now: Date = new Date()): Promise<boolean> {
  try {
    const settings = await loadSettings();
    const config = settings.notifications;
    if (!config?.enabled) return false;
    const digest = config.digest;
    if (!digest?.enabled) return false;
    if (!isDigestDue(digest, now)) return false;
    const result = await sendDigestNow({ now, updateLastSentAt: true });
    if (result.success) {
      console.log("[agent-steward] Дайджест уведомлений отправлен.");
      return true;
    }
    console.error(`[agent-steward] Дайджест не отправлен: ${result.message}`);
    return false;
  } catch (err: unknown) {
    console.error(`[agent-steward] Ошибка дайджеста: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/**
 * Отправляет тестовое сообщение в выбранный канал или во все включённые
 * (кнопка «🧪 Тестовое уведомление»). В отличие от notifyTaskCompletion,
 * результат возвращается пользователю: при тесте важна причина ошибки.
 */
export async function sendTestNotification(channel: "all" | NotificationChannel = "all"): Promise<{
  success: boolean;
  message: string;
}> {
  try {
    const settings = await loadSettings();
    const config = settings.notifications;
    if (!config?.enabled) {
      return {
        success: false,
        message: t("notify.error.testDisabled"),
      };
    }

    const enabled: NotificationChannel[] = [];
    if (config.webhook?.enabled && config.webhook.url.trim()) enabled.push("webhook");
    if (config.telegram?.enabled) enabled.push("telegram");
    if (config.native?.enabled) enabled.push("native");
    if (enabled.length === 0) {
      return {
        success: false,
        message: t("notify.error.testNoChannels"),
      };
    }
    if (channel !== "all" && !enabled.includes(channel)) {
      return {
        success: false,
        message: t("notify.error.testChannelOff", { channel }),
      };
    }

    const results = await deliverDetailed(config, t("notify.test.body"), channel === "all" ? undefined : channel);
    const sent = results.filter((item) => item.ok).map((item) => item.channel);
    const failed = results.filter((item) => !item.ok);
    const parts: string[] = [];
    if (sent.length > 0) {
      parts.push(t("notify.test.sent", { channels: sent.join(", ") }));
    }
    if (failed.length > 0) {
      parts.push(
        t("notify.test.errors", {
          errors: failed.map((item) => `${item.channel} — ${item.error ?? t("notify.error.testUnknown")}`).join("; "),
        }),
      );
    }
    return {
      success: failed.length === 0 && sent.length > 0,
      message: parts.join(" ") || t("notify.error.testNotSent"),
    };
  } catch (err: unknown) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Отправляет отчёт о баге во все включённые каналы (webhook/telegram/native).
 * Используется агент-инструментом `report_bug`: пользователь плагина описывает
 * проблему через агент-чат, а отчёт с логами и аналитикой уходит разработчику
 * (владельцу настроенного бота/вебхука).
 */
export async function sendBugReport(
  report: string,
  channel: "all" | NotificationChannel = "all",
): Promise<{
  success: boolean;
  message: string;
  results: ChannelDeliveryResult[];
}> {
  try {
    const settings = await loadSettings();
    const config = settings.notifications;
    if (!config?.enabled) {
      return {
        success: false,
        message: t("notify.error.testDisabled"),
        results: [],
      };
    }

    const enabled: NotificationChannel[] = [];
    if (config.webhook?.enabled && config.webhook.url.trim()) enabled.push("webhook");
    if (config.telegram?.enabled) enabled.push("telegram");
    if (config.native?.enabled) enabled.push("native");
    if (enabled.length === 0) {
      return {
        success: false,
        message: t("notify.error.testNoChannels"),
        results: [],
      };
    }

    const results = await deliverDetailed(config, report, channel === "all" ? undefined : channel);
    const sent = results.filter((item) => item.ok).map((item) => item.channel);
    const failed = results.filter((item) => !item.ok);
    return {
      success: failed.length === 0 && sent.length > 0,
      message: sent.length > 0 ? `Отправлено в каналы: ${sent.join(", ")}` : t("notify.error.testNotSent"),
      results,
    };
  } catch (err: unknown) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
      results: [],
    };
  }
}
