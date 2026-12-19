import { t } from "../i18n.js";
import { telegramCommandsEnabled } from "../settings.js";
import { getRun } from "../db/runs-repo.js";
import { listRunPanel, pauseRunPanel, resumeRunPanel } from "./run-panel-api.js";

/**
 * Telegram Bot API: отправка уведомлений (Спринт 25) и команды панели (A-6).
 *
 * Форматирование и сборка запроса намеренно не зависят от настроек и сетевого
 * слоя приложения: всё, что нужно, передаётся аргументами. Обработка команд
 * получает настройки и зависимости (БД/панель) аргументами, поэтому тестируется
 * без реальных вызовов Telegram.
 */
export type TelegramParseMode = "" | "HTML" | "Markdown" | "MarkdownV2";

/** Таймаут запроса по умолчанию. */
const DEFAULT_TIMEOUT_MS = 10_000;

// QA-A2.7: проверка формы для ответов внешнего API.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

/** ST-120.2: inline-клавиатура Bot API (reply_markup). */
export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export interface TelegramSendOptions {
  /** База API; по умолчанию https://api.telegram.org. */
  apiBase?: string;
  /** Разметка; пусто — plain text. */
  parseMode?: TelegramParseMode;
  /** Отправить без звука. */
  disableNotification?: boolean;
  /** ID темы форума, если указан. */
  messageThreadId?: number | null;
  /** ST-120.2: inline-клавиатура (например, Approve/Reject). */
  replyMarkup?: TelegramInlineKeyboardMarkup | null;
  /** Добавить ссылку на дашборд. */
  includeDashboardLink?: boolean;
  /** URL дашборда; null/пусто — ссылка не добавляется. */
  dashboardUrl?: string | null;
  /** Таймаут запроса в мс. */
  timeoutMs?: number;
  /** Подмена fetch для тестов. */
  fetchImpl?: typeof fetch;
}

/** Экранирует текст под выбранный parse_mode. */
export function escapeTelegramText(text: string, parseMode: TelegramParseMode = ""): string {
  const value = String(text ?? "");
  if (parseMode === "HTML") {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  if (parseMode === "MarkdownV2") {
    return value.replace(/([\\_*[\]()~`>#+\-=|{}.!])/g, "\\$1");
  }
  if (parseMode === "Markdown") {
    return value.replace(/([\\_*[\]`])/g, "\\$1");
  }
  return value;
}

/** Экранирует URL для HTML-атрибута. */
function escapeHtmlAttribute(url: string): string {
  return url
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Готовит текст сообщения: экранирует пользовательские данные и добавляет
 * ссылку на дашборд в разметке выбранного режима.
 */
export function formatTelegramText(
  text: string,
  parseMode: TelegramParseMode = "",
  dashboardUrl?: string | null,
): string {
  const body = escapeTelegramText(text, parseMode);
  const url = (dashboardUrl ?? "").trim();
  if (!url) return body;

  if (parseMode === "HTML") {
    return `${body}\n\n<a href="${escapeHtmlAttribute(url)}">${t("notify.telegram.openDashboard")}</a>`;
  }
  if (parseMode === "MarkdownV2") {
    const escapedUrl = url.replace(/[)\\]/g, "\\$&");
    return `${body}\n\n[${t("notify.telegram.openDashboard")}](${escapedUrl})`;
  }
  if (parseMode === "Markdown") {
    const escapedUrl = url.replace(/[)]/g, "\\)");
    return `${body}\n\n[${t("notify.telegram.openDashboard")}](${escapedUrl})`;
  }
  return `${body}\n\n${t("notify.telegram.openDashboardUrl", { url })}`;
}

/** Проверяет формат токена бота; возвращает trimmed-значение. */
export function validateTelegramToken(token: string): string {
  const value = (token ?? "").trim();
  if (!value) {
    throw new Error(t("notify.error.telegramTokenMissing"));
  }
  // Формат BotFather: <digits>:<base64-ish>. Проверяем достаточно мягко,
  // чтобы не ломать тестовые токены, но отсекать явный мусор.
  if (!/^\d+:[A-Za-z0-9_-]{5,}$/.test(value)) {
    throw new Error(t("notify.error.telegramTokenInvalid"));
  }
  return value;
}

/** Маскирует токен для сообщений об ошибках и логов. */
export function maskTelegramToken(token: string): string {
  const value = (token ?? "").trim();
  if (!value) return "***";
  const colon = value.indexOf(":");
  if (colon <= 0) return "***";
  const id = value.slice(0, colon);
  const secret = value.slice(colon + 1);
  const tail = secret.length >= 4 ? secret.slice(-4) : "";
  return `${id}:***${tail}`;
}

/** Убирает токен из произвольного текста ошибки. */
function sanitizeErrorText(text: string, token: string): string {
  if (!text) return text;
  return text.split(token).join(maskTelegramToken(token));
}

function resolveApiBase(apiBase?: string): string {
  const value = (apiBase ?? "https://api.telegram.org").trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(t("notify.error.telegramApiBaseInvalid"));
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(t("notify.error.telegramScheme"));
  }
  return value;
}

/** Лимит одного сообщения Telegram Bot API. */
export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

/** Сколько раз повторяем отправку при HTTP 429. */
const TELEGRAM_MAX_RETRIES = 3;

/** Спецсимволы MarkdownV2 (должны совпадать с escapeTelegramText). */
const MARKDOWN_V2_SPECIAL = new Set("\\_*[]()~`>#+-=|{}.!".split(""));
/** Спецсимволы legacy Markdown. */
const MARKDOWN_SPECIAL = new Set("\\_*[]`".split(""));

/** Сколько UTF-16 code units займёт символ после экранирования. */
function escapedCharLength(ch: string, parseMode: TelegramParseMode): number {
  if (parseMode === "HTML") {
    if (ch === "&") return 5;
    if (ch === "<" || ch === ">") return 4;
    return ch.length;
  }
  if (parseMode === "MarkdownV2") {
    return MARKDOWN_V2_SPECIAL.has(ch) ? ch.length + 1 : ch.length;
  }
  if (parseMode === "Markdown") {
    return MARKDOWN_SPECIAL.has(ch) ? ch.length + 1 : ch.length;
  }
  return ch.length;
}

/** Длина текста после экранирования под parse_mode. */
function formattedLength(text: string, parseMode: TelegramParseMode): number {
  let total = 0;
  for (const ch of String(text ?? "")) {
    total += escapedCharLength(ch, parseMode);
  }
  return total;
}

/**
 * Возвращает индекс конца сырого чанка, который после экранирования
 * укладывается в maxFormatted. Старается рвать по переводу строки и никогда
 * не разрывает surrogate pair.
 */
function cutRawChunk(text: string, start: number, maxFormatted: number, parseMode: TelegramParseMode): number {
  let index = start;
  let used = 0;
  let lastNewline = -1;
  while (index < text.length) {
    const codePoint = text.codePointAt(index)!;
    const ch = String.fromCodePoint(codePoint);
    const cost = escapedCharLength(ch, parseMode);
    if (used + cost > maxFormatted) break;
    used += cost;
    index += ch.length;
    if (ch === "\n") lastNewline = index;
  }
  if (index < text.length && index > start && lastNewline > start) {
    const consumed = index - start;
    if (lastNewline - start > consumed * 0.5) index = lastNewline;
  }
  if (index <= start) {
    // Гарантируем прогресс хотя бы на один code point.
    const codePoint = text.codePointAt(start)!;
    index = start + String.fromCodePoint(codePoint).length;
  }
  return index;
}

/**
 * Режет СЫРОЙ текст так, чтобы каждый отформатированный чанк укладывался в
 * лимит Telegram. Резать уже экранированный текст нельзя: HTML-сущности
 * (&amp;, &lt;) и MarkdownV2-экранирование (\*) могут разорваться между
 * сообщениями, и Bot API отвечает 400 «can't parse entities».
 * linkReserve — запас под ссылку на дашборд в последнем чанке.
 */
function splitRawMessageForSend(text: string, limit: number, parseMode: TelegramParseMode, linkReserve = 0): string[] {
  const value = String(text ?? "");
  const max = Math.max(1, Math.floor(limit));
  if (!value) return [""];

  const chunks: string[] = [];
  let start = 0;
  while (start < value.length) {
    const end = cutRawChunk(value, start, max, parseMode);
    chunks.push(value.slice(start, end));
    start = end;
  }

  if (linkReserve > 0 && chunks.length > 0) {
    const maxLast = Math.max(1, max - linkReserve);
    const lastStart = value.length - chunks[chunks.length - 1].length;
    if (formattedLength(value.slice(lastStart), parseMode) > maxLast) {
      // Пересобираем хвост с меньшим лимитом, чтобы влезла ссылка.
      chunks.splice(chunks.length - 1, 1);
      let tailStart = lastStart;
      while (tailStart < value.length) {
        const end = cutRawChunk(value, tailStart, maxLast, parseMode);
        chunks.push(value.slice(tailStart, end));
        tailStart = end;
      }
    }
  }
  return chunks;
}

/** Пауза без утечки таймера. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
    // timer.unref?.() УБРАН: процесс не должен завершаться во время 429-ретрая,
    // иначе уведомление теряется (record-history — короткоживущий процесс,
    // event loop не удерживается unref-таймером).
  });
}

/**
 * Отправляет сообщение через Bot API `sendMessage`.
 *
 * Длинный текст режется на части по 4096 символов. При HTTP 429 отправка
 * повторяется с учётом `parameters.retry_after` (не более 3 повторов).
 * Бросает Error с безопасным текстом (токен замаскирован). Вызывающий код
 * обязан перехватить ошибку, чтобы уведомление не ломало задачу.
 */
export async function sendTelegramMessage(
  token: string,
  chatId: string,
  text: string,
  options: TelegramSendOptions = {},
): Promise<void> {
  const safeToken = validateTelegramToken(token);
  const target = (chatId ?? "").trim();
  if (!target) {
    throw new Error(t("notify.error.telegramChatMissing"));
  }

  const apiBase = resolveApiBase(options.apiBase);
  const parseMode = options.parseMode ?? "";
  const dashboardUrl = options.includeDashboardLink === false ? null : options.dashboardUrl;
  // Ссылку добавляем только в последний чанк, поэтому её длину резервируем
  // заранее: formatTelegramText("") возвращает ровно суффикс со ссылкой.
  const linkSuffix = dashboardUrl ? formatTelegramText("", parseMode, dashboardUrl) : "";
  const rawChunks = splitRawMessageForSend(text, TELEGRAM_MAX_MESSAGE_LENGTH, parseMode, linkSuffix.length);

  const timeoutMs = Math.max(1_000, Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${apiBase}/bot${safeToken}/sendMessage`;

  for (let chunkIndex = 0; chunkIndex < rawChunks.length; chunkIndex++) {
    const isLastChunk = chunkIndex === rawChunks.length - 1;
    // Форматируем каждый сырой чанк отдельно: экранированные сущности
    // (&amp;, \*) никогда не разрываются между сообщениями.
    const chunk = formatTelegramText(rawChunks[chunkIndex], parseMode, isLastChunk ? dashboardUrl : null);
    let parseModeForChunk = parseMode;
    let downgradedParseMode = false;

    for (let attempt = 0; ; attempt++) {
      const body: Record<string, unknown> = { chat_id: target, text: chunk };
      if (parseModeForChunk) body.parse_mode = parseModeForChunk;
      if (options.disableNotification) body.disable_notification = true;
      if (
        typeof options.messageThreadId === "number" &&
        Number.isFinite(options.messageThreadId) &&
        options.messageThreadId > 0
      ) {
        body.message_thread_id = Math.floor(options.messageThreadId);
      }
      // ST-120.2: клавиатуру вешаем только на последнюю часть, иначе одна
      // и та же кнопка появится в каждом чанке длинного сообщения.
      if (isLastChunk && options.replyMarkup) {
        body.reply_markup = options.replyMarkup;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        const raw = await response.text().catch(() => "");
        // QA-A2.7: ответ Bot API — внешние данные, сужаем через guard.
        let parsed: Record<string, unknown> | null = null;
        try {
          const value: unknown = raw ? JSON.parse(raw) : null;
          if (isRecord(value)) parsed = value;
        } catch {
          parsed = null;
        }

        if (response.status === 429 && attempt < TELEGRAM_MAX_RETRIES) {
          const parameters = parsed?.parameters;
          const retryAfter = Number(isRecord(parameters) ? parameters.retry_after : undefined);
          const delaySeconds =
            Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(60, Math.ceil(retryAfter))
              : Math.min(30, 2 ** attempt);
          await sleep(delaySeconds * 1000);
          continue;
        }

        const descriptionValue = parsed?.description;
        const description =
          (typeof descriptionValue === "string" && descriptionValue) || raw.slice(0, 200) || `HTTP ${response.status}`;

        // Страховка: если Telegram всё равно не разобрал разметку, повторяем
        // тот же чанк без parse_mode — лучше без форматирования, чем потерять
        // уведомление целиком.
        if (
          response.status === 400 &&
          parseModeForChunk &&
          !downgradedParseMode &&
          /parse entities|can't parse|unsupported start tag|can't find end/i.test(description)
        ) {
          console.warn(
            `[notify] Telegram отклонил разметку (${sanitizeErrorText(
              description,
              safeToken,
            )}) — чанк повторно отправлен без parse_mode. Проверьте шаблоны уведомлений.`,
          );
          downgradedParseMode = true;
          parseModeForChunk = "";
          continue;
        }

        if (!response.ok || parsed?.ok === false) {
          throw new Error(`Telegram API: ${sanitizeErrorText(description, safeToken)}`);
        }
        break;
      } catch (err: unknown) {
        if ((err as Error | undefined)?.name === "AbortError") {
          throw new Error(
            t("notify.error.telegramTimeout", {
              seconds: Math.floor(timeoutMs / 1000),
            }),
          );
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(sanitizeErrorText(message, safeToken));
      } finally {
        clearTimeout(timer);
      }
    }
  }
}

/* ------------------------------------------------------------------------- *
 * A-6: команды бота pause/resume с привязкой к запускам.
 * ------------------------------------------------------------------------- */

/**
 * Тип команды, распознанной из текста сообщения.
 * QW-3: к pause/resume добавлены approve/reject/diff/escalate.
 */
export type TelegramCommandType = "pause" | "resume" | "approve" | "reject" | "diff" | "escalate" | "unknown";

/** Результат чистого парсера: только тип, аргументы и ошибка — без сети и БД. */
export interface TelegramCommandParseResult {
  type: TelegramCommandType;
  runId: string | null;
  /** QW-3: префикс requestId для approve/reject/diff/escalate. */
  requestIdPrefix: string | null;
  /** QW-3: причина решения для `/reject <id> <причина>`. */
  reason: string | null;
  error: string | null;
}

/** Минимальный вид настроек, необходимый для проверки включения телеграма. */
export interface TelegramCommandSettings {
  notifications?: { telegram?: { enabled?: boolean } } | null;
}

/** Ответ обработчика с понятным текстом для пользователя. */
export interface TelegramCommandResult {
  ok: boolean;
  type: TelegramCommandType | "callback";
  runId: string | null;
  status: string | null;
  text: string;
  /** QW-3: requestId, к которому относилось решение/дифф/эскалация. */
  requestId?: string | null;
  /** QW-3: принятое решение для approve/reject. */
  decision?: "approve" | "reject" | null;
  /** QW-3: что случилось с отложенным планом после approve. */
  restart?: "auto" | "manual" | "failed" | "skipped";
}

/**
 * Зависимости обработчика. По умолчанию — существующий API панели/БД;
 * в тестах подменяются заглушками, реальные запросы к Telegram не нужны.
 */
export interface TelegramCommandDeps {
  listActiveRuns: () => { id: string; status: string }[];
  getRunStatus: (runId: string) => string | null;
  pauseRun: (runId: string) => {
    success: boolean;
    error?: string;
    stepName?: string | null;
  };
  resumeRun: (runId: string) => {
    success: boolean;
    error?: string;
    stepName?: string | null;
  };
}

const TELEGRAM_PAUSE_ALIASES = new Set(["pause", "p", "hold"]);
const TELEGRAM_RESUME_ALIASES = new Set(["resume", "r", "unpause", "continue", "play"]);
const TELEGRAM_APPROVE_ALIASES = new Set(["approve", "ok", "yes"]);
const TELEGRAM_REJECT_ALIASES = new Set(["reject", "deny", "no"]);
const TELEGRAM_DIFF_ALIASES = new Set(["diff", "patch", "show"]);
const TELEGRAM_ESCALATE_ALIASES = new Set(["escalate", "escalation"]);
/** UUID, короткие ID и имена запусков подходят; пробелы/кавычки — нет. */
const TELEGRAM_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** QW-3: requestId вида `approval:<sha256>` и короткие префиксы. */
const TELEGRAM_REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;
/** Максимальная длина причины ручного отклонения. */
const TELEGRAM_REJECT_REASON_MAX = 300;

const TELEGRAM_COMMANDS_HELP =
  "Доступны: /pause [runId], /resume [runId], /approve [requestId], /reject [requestId] [причина], /diff [requestId], /escalate [requestId].";

/**
 * A-6.1/A-6.2 + QW-3: разбор команд `/pause [runId]` / `/resume [runId]` /
 * `/approve [requestId]` / `/reject [requestId] [причина]` / `/diff [requestId]`
 * / `/escalate [requestId]`. Чистая функция: не читает настройки, не трогает
 * БД и не делает запросов. Поддерживается форма `/cmd@BotName <arg>`.
 */
export function parseTelegramCommand(text: string): TelegramCommandParseResult {
  const unknown = (error: string | null = null): TelegramCommandParseResult => ({
    type: "unknown",
    runId: null,
    requestIdPrefix: null,
    reason: null,
    error,
  });
  const raw = String(text ?? "").trim();
  if (!raw.startsWith("/")) return unknown();
  const body = raw.slice(1).trim();
  if (!body) return unknown();
  const parts = body.split(/\s+/);
  const name = (parts[0] ?? "").split("@")[0].toLowerCase();
  const args = parts.slice(1);
  const type: TelegramCommandType = TELEGRAM_PAUSE_ALIASES.has(name)
    ? "pause"
    : TELEGRAM_RESUME_ALIASES.has(name)
      ? "resume"
      : TELEGRAM_APPROVE_ALIASES.has(name)
        ? "approve"
        : TELEGRAM_REJECT_ALIASES.has(name)
          ? "reject"
          : TELEGRAM_DIFF_ALIASES.has(name)
            ? "diff"
            : TELEGRAM_ESCALATE_ALIASES.has(name)
              ? "escalate"
              : "unknown";
  if (type === "unknown") return unknown();

  const result = (
    runId: string | null = null,
    requestIdPrefix: string | null = null,
    reason: string | null = null,
    error: string | null = null,
  ): TelegramCommandParseResult => ({ type, runId, requestIdPrefix, reason, error });

  if (type === "pause" || type === "resume") {
    if (args.length > 1) {
      return result(null, null, null, "Слишком много аргументов. Формат: /pause [runId] или /resume [runId].");
    }
    const runId = (args[0] ?? "").trim();
    if (!runId) return result();
    if (!TELEGRAM_RUN_ID_RE.test(runId)) return result(null, null, null, `Некорректный runId: ${runId}`);
    return result(runId);
  }

  if (type === "approve" || type === "diff" || type === "escalate") {
    if (args.length > 1) {
      return result(null, null, null, `Слишком много аргументов. Формат: /${type} [requestId].`);
    }
    const prefix = (args[0] ?? "").trim();
    if (!prefix) return result();
    if (!TELEGRAM_REQUEST_ID_RE.test(prefix)) {
      return result(null, null, null, `Некорректный requestId: ${prefix}`);
    }
    return result(null, prefix);
  }

  // reject: /reject [requestId] [причина…]; причина — все оставшиеся слова.
  const prefix = (args[0] ?? "").trim();
  if (prefix && !TELEGRAM_REQUEST_ID_RE.test(prefix)) {
    return result(null, null, null, `Некорректный requestId: ${prefix}`);
  }
  const reasonText = args.slice(1).join(" ").trim();
  if (reasonText.length > TELEGRAM_REJECT_REASON_MAX) {
    return result(null, null, null, `Причина отклонения длиннее ${TELEGRAM_REJECT_REASON_MAX} символов.`);
  }
  return result(null, prefix || null, reasonText || null);
}

function defaultTelegramCommandDeps(): TelegramCommandDeps {
  return {
    listActiveRuns: () => {
      const listed = listRunPanel({ filter: "active", limit: 100 });
      return listed.success ? listed.runs.map((run) => ({ id: run.id, status: String(run.status) })) : [];
    },
    getRunStatus: (runId) => getRun(runId)?.status ?? null,
    pauseRun: (runId) => pauseRunPanel(runId),
    resumeRun: (runId) => resumeRunPanel(runId),
  };
}

/**
 * A-6.1/A-6.2: обработка команды с привязкой к запуску.
 * Проверка включения телеграма идёт первой и не вызывает зависимости.
 * При указанном runId меняется только он; без runId берётся последний
 * активный запуск. Повторный pause/resume идемпотентен.
 */
export function handleTelegramCommand(
  text: string,
  settings: TelegramCommandSettings | null | undefined,
  overrides: Partial<TelegramCommandDeps> = {},
): TelegramCommandResult {
  const fail = (
    type: TelegramCommandType,
    runId: string | null,
    status: string | null,
    message: string,
  ): TelegramCommandResult => ({ ok: false, type, runId, status, text: message });

  if (!telegramCommandsEnabled(settings)) {
    return fail(
      "unknown",
      null,
      null,
      "Telegram-команды отключены: включите notifications.telegram.enabled в настройках.",
    );
  }

  const parsed = parseTelegramCommand(text);
  if (parsed.type === "unknown") {
    return fail("unknown", null, null, `Неизвестная команда. ${TELEGRAM_COMMANDS_HELP}`);
  }
  if (parsed.type === "approve" || parsed.type === "reject" || parsed.type === "diff" || parsed.type === "escalate") {
    return fail(
      parsed.type,
      null,
      null,
      `Команда /${parsed.type} принимается только из Telegram-обновления с проверенным чатом (handleTelegramUpdate).`,
    );
  }
  if (parsed.error) {
    return fail(parsed.type, null, null, parsed.error);
  }

  const defaults = defaultTelegramCommandDeps();
  const deps: TelegramCommandDeps = {
    listActiveRuns: overrides.listActiveRuns ?? defaults.listActiveRuns,
    getRunStatus: overrides.getRunStatus ?? defaults.getRunStatus,
    pauseRun: overrides.pauseRun ?? defaults.pauseRun,
    resumeRun: overrides.resumeRun ?? defaults.resumeRun,
  };

  let runId = parsed.runId;
  let status: string | null = null;
  if (runId) {
    status = deps.getRunStatus(runId);
    if (!status) {
      return fail(parsed.type, runId, null, `Запуск не найден: ${runId}`);
    }
  } else {
    const active = deps.listActiveRuns();
    if (active.length === 0) {
      return fail(parsed.type, null, null, "Активных запусков нет. Укажите runId: /pause <runId> или /resume <runId>.");
    }
    runId = active[0].id;
    status = active[0].status || deps.getRunStatus(runId);
  }

  if (parsed.type === "pause" && status === "paused") {
    return {
      ok: true,
      type: "pause",
      runId,
      status,
      text: `Запуск ${runId} уже на паузе.`,
    };
  }
  if (parsed.type === "resume" && status === "running") {
    return {
      ok: true,
      type: "resume",
      runId,
      status,
      text: `Запуск ${runId} уже запущен.`,
    };
  }
  if (parsed.type === "resume" && status !== "paused" && status !== "failed") {
    return fail("resume", runId, status, `Запуск ${runId} в статусе ${status ?? "unknown"} нельзя возобновить.`);
  }

  const action = parsed.type === "pause" ? deps.pauseRun(runId) : deps.resumeRun(runId);
  if (!action.success) {
    const detail = action.error ?? "неизвестная ошибка";
    return fail(
      parsed.type,
      runId,
      status,
      parsed.type === "pause"
        ? `Не удалось поставить запуск ${runId} на паузу: ${detail}`
        : `Не удалось возобновить запуск ${runId}: ${detail}`,
    );
  }

  const nextStatus = deps.getRunStatus(runId) ?? status;
  const step = action.stepName ? ` Шаг: ${action.stepName}.` : "";
  return {
    ok: true,
    type: parsed.type,
    runId,
    status: nextStatus,
    text:
      parsed.type === "pause" ? `Запуск ${runId} поставлен на паузу.${step}` : `Запуск ${runId} возобновлён.${step}`,
  };
}

/* ------------------------------------------------------------------------- *
 * ST-120.2: Approve/Reject в Telegram (inline callback).
 * ------------------------------------------------------------------------- */

/** Префикс callback_data; короткий, чтобы уложиться в лимит Bot API 64 байта. */
export const TELEGRAM_APPROVAL_CALLBACK_PREFIX = "ap";
/** Сколько символов requestId кладём в callback_data (53 байта вместе с префиксом). */
const APPROVAL_CALLBACK_ID_LENGTH = 48;

/** Результат разбора callback_data кнопки одобрения. */
export interface TelegramApprovalCallbackParse {
  ok: boolean;
  decision: "approve" | "reject" | null;
  requestIdPrefix: string | null;
  error: string | null;
}

/**
 * Собирает callback_data для кнопки Approve/Reject. Полный requestId
 * (`approval:<sha256>`, 73 символа) в лимит 64 байта не влезает, поэтому
 * храним префикс и разрешаем его по списку ожидающих одобрений.
 */
export function approvalCallbackData(requestId: string, decision: "approve" | "reject"): string {
  const prefix = String(requestId ?? "")
    .trim()
    .slice(0, APPROVAL_CALLBACK_ID_LENGTH);
  if (!prefix) {
    throw new Error("requestId is required");
  }
  return `${TELEGRAM_APPROVAL_CALLBACK_PREFIX}:${decision === "approve" ? "a" : "r"}:${prefix}`;
}

/** ST-120.2: готовая inline-клавиатура Approve/Reject для запроса. */
export function buildApprovalKeyboard(requestId: string): TelegramInlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "✅ Approve", callback_data: approvalCallbackData(requestId, "approve") },
        { text: "❌ Reject", callback_data: approvalCallbackData(requestId, "reject") },
      ],
    ],
  };
}

/** Разбирает callback_data кнопки; не бросает на мусоре. */
export function parseTelegramApprovalCallbackData(data: string): TelegramApprovalCallbackParse {
  const value = String(data ?? "").trim();
  const match = /^ap:([ar]):([A-Za-z0-9:_-]{1,48})$/.exec(value);
  if (!match) {
    return { ok: false, decision: null, requestIdPrefix: null, error: "Неизвестная callback_data" };
  }
  return {
    ok: true,
    decision: match[1] === "a" ? "approve" : "reject",
    requestIdPrefix: match[2],
    error: null,
  };
}

/** Минимальный вид Telegram update callback_query (внешние данные). */
export interface TelegramCallbackQuery {
  id: string;
  fromId: string | null;
  chatId: string | null;
  messageId: number | null;
  data: string | null;
}

/** QA-A2.7: сужаем внешний update, не доверяя форме. */
export function parseTelegramCallbackQuery(update: unknown): TelegramCallbackQuery | null {
  if (!isRecord(update)) return null;
  const raw = update.callback_query;
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const from = isRecord(raw.from) ? raw.from : null;
  const message = isRecord(raw.message) ? raw.message : null;
  const chat = message && isRecord(message.chat) ? message.chat : null;
  return {
    id,
    fromId: from && (typeof from.id === "string" || typeof from.id === "number") ? String(from.id) : null,
    chatId: chat && (typeof chat.id === "string" || typeof chat.id === "number") ? String(chat.id) : null,
    messageId:
      message && typeof message.message_id === "number" && Number.isFinite(message.message_id)
        ? Math.trunc(message.message_id)
        : null,
    data: typeof raw.data === "string" ? raw.data : null,
  };
}

/** QW-3: минимальный вид входящего message update (внешние данные). */
export interface TelegramMessageUpdate {
  messageId: number | null;
  fromId: string | null;
  chatId: string | null;
  text: string | null;
}

/** QW-3: сужаем внешний update до message; мусор возвращает null. */
export function parseTelegramMessageUpdate(update: unknown): TelegramMessageUpdate | null {
  if (!isRecord(update)) return null;
  const raw = update.message;
  if (!isRecord(raw)) return null;
  const from = isRecord(raw.from) ? raw.from : null;
  const chat = isRecord(raw.chat) ? raw.chat : null;
  return {
    messageId:
      typeof raw.message_id === "number" && Number.isFinite(raw.message_id) ? Math.trunc(raw.message_id) : null,
    fromId: from && (typeof from.id === "string" || typeof from.id === "number") ? String(from.id) : null,
    chatId: chat && (typeof chat.id === "string" || typeof chat.id === "number") ? String(chat.id) : null,
    text: typeof raw.text === "string" ? raw.text : null,
  };
}

/** Настройки, нужные для проверки авторизации callback. */
export interface TelegramApprovalSettings {
  notifications?: { telegram?: { enabled?: boolean; chatId?: string | number | null } } | null;
}

export interface TelegramApprovalDecisionResult {
  success: boolean;
  error?: string;
  restart?: "auto" | "manual" | "failed" | "skipped";
  restartRunId?: string | null;
}

/**
 * Зависимости обработчика. По умолчанию — audit + approval-api (ленивый
 * import, чтобы не тянуть execution-цикл в модуль форматирования).
 */
export interface TelegramApprovalDeps {
  /** prefix=null — выбрать единственный ожидающий запрос. */
  resolveRequestId: (prefix: string | null) => string | null;
  decideApproval: (
    requestId: string,
    decision: "approve" | "reject",
    actor: string,
    reason?: string | null,
  ) => Promise<TelegramApprovalDecisionResult>;
}

export interface TelegramApprovalResult {
  ok: boolean;
  requestId: string | null;
  decision: "approve" | "reject" | null;
  text: string;
  restart?: "auto" | "manual" | "failed" | "skipped";
}

async function defaultTelegramApprovalDeps(): Promise<TelegramApprovalDeps> {
  const [{ listApprovals }, { decideApprovalPanel }] = await Promise.all([
    import("./audit.js"),
    import("./approval-api.js"),
  ]);
  return {
    resolveRequestId: (prefix) => {
      const matches = listApprovals(5000).filter(
        (item) => item.status === "pending" && (prefix === null || item.requestId.startsWith(prefix)),
      );
      return matches.length === 1 ? matches[0].requestId : null;
    },
    decideApproval: (requestId, decision, actor, reason) =>
      decideApprovalPanel(requestId, decision, actor, {
        source: "telegram",
        decisionReason: reason ?? null,
      }),
  };
}

/**
 * ST-120.2: обработка нажатия Approve/Reject.
 *
 * Порядок проверок: telegram включён → chat совпадает с настроенным →
 * callback_data корректна → запрос ожидает решения. Только после этого
 * вызывается `decideApprovalPanel`, который пишет решение в аудит и
 * автоматически доигрывает сохранённый план.
 */
export async function handleTelegramApprovalCallback(
  update: unknown,
  settings: TelegramApprovalSettings | null | undefined,
  overrides: Partial<TelegramApprovalDeps> = {},
): Promise<TelegramApprovalResult> {
  const fail = (text: string): TelegramApprovalResult => ({
    ok: false,
    requestId: null,
    decision: null,
    text,
  });

  if (!telegramCommandsEnabled(settings)) {
    return fail("Telegram-команды отключены: включите notifications.telegram.enabled в настройках.");
  }
  const configuredChat = String(settings?.notifications?.telegram?.chatId ?? "").trim();
  if (!configuredChat) {
    return fail("Не настроен notifications.telegram.chatId — некому доверять решение.");
  }
  const query = parseTelegramCallbackQuery(update);
  if (!query) {
    return fail("Некорректный callback_query.");
  }
  if (query.chatId !== configuredChat) {
    return fail("Нет прав: решение по одобрению принимается только из настроенного чата.");
  }
  const parsed = parseTelegramApprovalCallbackData(query.data ?? "");
  if (!parsed.ok || !parsed.requestIdPrefix || !parsed.decision) {
    return fail(parsed.error ?? "Некорректная кнопка одобрения.");
  }

  const defaults = await defaultTelegramApprovalDeps();
  const deps: TelegramApprovalDeps = {
    resolveRequestId: overrides.resolveRequestId ?? defaults.resolveRequestId,
    decideApproval: overrides.decideApproval ?? defaults.decideApproval,
  };
  const requestId = deps.resolveRequestId(parsed.requestIdPrefix);
  if (!requestId) {
    return fail("Запрос не найден или уже не ожидает решения.");
  }

  const decision = parsed.decision;
  const result = await deps.decideApproval(requestId, decision, `telegram:${query.fromId ?? "unknown"}`);
  if (!result.success) {
    return {
      ok: false,
      requestId,
      decision,
      text: `Не удалось применить решение: ${result.error ?? "неизвестная ошибка"}`,
    };
  }

  if (decision === "reject") {
    return { ok: true, requestId, decision, text: `⛔ Отклонено: ${requestId}` };
  }
  if (result.restart === "auto") {
    const run = result.restartRunId ? `, запуск ${result.restartRunId}` : "";
    return { ok: true, requestId, decision, restart: "auto", text: `✅ Одобрено${run}. План перезапущен.` };
  }
  if (result.restart === "failed") {
    return {
      ok: false,
      requestId,
      decision,
      restart: "failed",
      text: `⚠️ Одобрено, но перезапуск не удался: ${result.error ?? "неизвестная ошибка"}`,
    };
  }
  if (result.restart === "manual") {
    return {
      ok: true,
      requestId,
      decision,
      restart: "manual",
      text: `✅ Одобрено. Автозапуск недоступен — запустите задачу вручную (${requestId}).`,
    };
  }
  return { ok: true, requestId, decision, restart: "skipped", text: `ℹ️ Решение уже было принято ранее: ${requestId}` };
}

/* ------------------------------------------------------------------------- *
 * QW-3: текстовые команды одобрения /approve, /reject, /diff, /escalate.
 * ------------------------------------------------------------------------- */

/** QW-3: компактная запись одобрения для команды /diff. */
export interface TelegramApprovalSnapshot {
  requestId: string;
  taskName: string;
  riskClass: string;
  status: string;
  reason: string | null;
  diff: string | null;
  expiresAt?: string | null;
  autoReject?: boolean;
}

export interface TelegramEscalationResult {
  success: boolean;
  error?: string;
}

/** QW-3: зависимости текстовых команд над очередью одобрений. */
export interface TelegramApprovalTextDeps {
  /** prefix=null — выбрать единственный ожидающий запрос. */
  resolveRequestId: (prefix: string | null) => string | null;
  decideApproval: (
    requestId: string,
    decision: "approve" | "reject",
    actor: string,
    reason?: string | null,
  ) => Promise<TelegramApprovalDecisionResult>;
  getApproval: (requestId: string) => TelegramApprovalSnapshot | null;
  escalateApproval: (requestId: string, actor: string, chatId: string) => Promise<TelegramEscalationResult>;
}

async function defaultTelegramApprovalTextDeps(): Promise<TelegramApprovalTextDeps> {
  const [{ listApprovals, getApproval, recordApprovalEscalation }, { decideApprovalPanel }] = await Promise.all([
    import("./audit.js"),
    import("./approval-api.js"),
  ]);
  return {
    resolveRequestId: (prefix) => {
      const pending = listApprovals(5000).filter((item) => item.status === "pending");
      if (prefix) {
        const exact = pending.find((item) => item.requestId === prefix);
        if (exact) return exact.requestId;
        const matches = pending.filter((item) => item.requestId.startsWith(prefix));
        return matches.length === 1 ? matches[0].requestId : null;
      }
      return pending.length === 1 ? pending[0].requestId : null;
    },
    decideApproval: (requestId, decision, actor, reason) =>
      decideApprovalPanel(requestId, decision, actor, {
        source: "telegram",
        decisionReason: reason ?? null,
      }),
    getApproval: (requestId) => {
      const approval = getApproval(requestId);
      if (!approval) return null;
      return {
        requestId: approval.requestId,
        taskName: approval.taskName,
        riskClass: approval.riskClass,
        status: approval.status,
        reason: approval.reason,
        diff: approval.diff,
        expiresAt: approval.expiresAt,
        autoReject: approval.autoReject,
      };
    },
    escalateApproval: async (requestId, actor) => {
      const ok = recordApprovalEscalation(requestId, actor, "telegram");
      return ok ? { success: true } : { success: false, error: "Запрос уже обработан или не найден." };
    },
  };
}

function commandFailure(
  type: TelegramCommandType,
  requestId: string | null,
  status: string | null,
  text: string,
): TelegramCommandResult {
  return { ok: false, type, runId: null, requestId, status, text };
}

/**
 * QW-3: обработка текстовых команд одобрения. Авторизация та же, что у
 * inline-кнопок: Telegram включён, настроен chatId и чат совпадает точно.
 */
export async function handleTelegramApprovalTextCommand(
  text: string,
  settings: TelegramApprovalSettings | null | undefined,
  message: { chatId: string | null; fromId: string | null },
  overrides: Partial<TelegramApprovalTextDeps> = {},
): Promise<TelegramCommandResult> {
  if (!telegramCommandsEnabled(settings)) {
    return commandFailure(
      "unknown",
      null,
      null,
      "Telegram-команды отключены: включите notifications.telegram.enabled в настройках.",
    );
  }
  const configuredChat = String(settings?.notifications?.telegram?.chatId ?? "").trim();
  if (!configuredChat) {
    return commandFailure(
      "unknown",
      null,
      null,
      "Не настроен notifications.telegram.chatId — некому доверять решение.",
    );
  }
  if (message.chatId !== configuredChat) {
    return commandFailure("unknown", null, null, "Нет прав: команда принимается только из настроенного чата.");
  }
  const parsed = parseTelegramCommand(text);
  if (parsed.type !== "approve" && parsed.type !== "reject" && parsed.type !== "diff" && parsed.type !== "escalate") {
    return commandFailure(parsed.type, null, null, `Команда не относится к одобрению. ${TELEGRAM_COMMANDS_HELP}`);
  }
  if (parsed.error) return commandFailure(parsed.type, null, null, parsed.error);

  const defaults = await defaultTelegramApprovalTextDeps();
  const deps: TelegramApprovalTextDeps = {
    resolveRequestId: overrides.resolveRequestId ?? defaults.resolveRequestId,
    decideApproval: overrides.decideApproval ?? defaults.decideApproval,
    getApproval: overrides.getApproval ?? defaults.getApproval,
    escalateApproval: overrides.escalateApproval ?? defaults.escalateApproval,
  };
  const requestId = deps.resolveRequestId(parsed.requestIdPrefix);
  if (!requestId) {
    return commandFailure(
      parsed.type,
      null,
      null,
      parsed.requestIdPrefix
        ? `Запрос ${parsed.requestIdPrefix} не найден или уже не ожидает решения.`
        : "Нет однозначного ожидающего запроса — укажите requestId: /approve <requestId> или /diff <requestId>.",
    );
  }
  const actor = `telegram:${message.fromId ?? "unknown"}`;

  if (parsed.type === "diff") {
    const approval = deps.getApproval(requestId);
    if (!approval) return commandFailure("diff", requestId, null, `Запрос не найден: ${requestId}`);
    const diff = String(approval.diff ?? "").trim();
    if (!diff) {
      return {
        ok: false,
        type: "diff",
        runId: null,
        requestId,
        status: approval.status,
        text: `Дифф для запроса ${requestId} не сохранён (задача: ${approval.taskName}, статус: ${approval.status}).`,
      };
    }
    return {
      ok: true,
      type: "diff",
      runId: null,
      requestId,
      status: approval.status,
      text: `Дифф запроса ${requestId}:\n${diff}`,
    };
  }

  if (parsed.type === "escalate") {
    const result = await deps.escalateApproval(requestId, actor, configuredChat);
    if (!result.success) {
      return commandFailure(
        "escalate",
        requestId,
        null,
        `Не удалось эскалировать ${requestId}: ${result.error ?? "неизвестная ошибка"}`,
      );
    }
    return {
      ok: true,
      type: "escalate",
      runId: null,
      requestId,
      status: "escalated",
      text: `🚨 Эскалация запроса ${requestId} зарегистрирована. Решение всё ещё ожидается.`,
    };
  }

  const decision: "approve" | "reject" = parsed.type === "approve" ? "approve" : "reject";
  const result = await deps.decideApproval(requestId, decision, actor, parsed.reason);
  if (!result.success) {
    return commandFailure(
      parsed.type,
      requestId,
      null,
      `Не удалось применить решение: ${result.error ?? "неизвестная ошибка"}`,
    );
  }
  if (decision === "reject") {
    return {
      ok: true,
      type: "reject",
      runId: null,
      requestId,
      status: "rejected",
      decision,
      text: `⛔ Отклонено: ${requestId}`,
    };
  }
  if (result.restart === "auto") {
    const run = result.restartRunId ? `, запуск ${result.restartRunId}` : "";
    return {
      ok: true,
      type: "approve",
      runId: null,
      requestId,
      status: "approved",
      decision,
      restart: "auto",
      text: `✅ Одобрено${run}. План перезапущен.`,
    };
  }
  if (result.restart === "failed") {
    return {
      ok: false,
      type: "approve",
      runId: null,
      requestId,
      status: "approved",
      decision,
      restart: "failed",
      text: `⚠️ Одобрено, но перезапуск не удался: ${result.error ?? "неизвестная ошибка"}`,
    };
  }
  if (result.restart === "manual") {
    return {
      ok: true,
      type: "approve",
      runId: null,
      requestId,
      status: "approved",
      decision,
      restart: "manual",
      text: `✅ Одобрено. Автозапуск недоступен — запустите задачу вручную (${requestId}).`,
    };
  }
  return {
    ok: true,
    type: "approve",
    runId: null,
    requestId,
    status: "approved",
    decision,
    restart: "skipped",
    text: `ℹ️ Решение уже было принято ранее: ${requestId}`,
  };
}

/* ------------------------------------------------------------------------- *
 * QW-3: единая точка входа Telegram update (callback_query + message).
 * Сетевой polling/webhook остаётся транспортом; здесь только авторизация и
 * маршрутизация в обработчики команд.
 * ------------------------------------------------------------------------- */

export type TelegramUpdateOverrides = Partial<TelegramCommandDeps> &
  Partial<TelegramApprovalDeps> &
  Partial<TelegramApprovalTextDeps>;

export interface TelegramUpdateResult {
  ok: boolean;
  source: "callback_query" | "message" | "ignored";
  command: TelegramCommandType | "callback" | null;
  text: string;
  runId: string | null;
  requestId: string | null;
  decision: "approve" | "reject" | null;
  status: string | null;
  restart?: "auto" | "manual" | "failed" | "skipped";
}

/** QW-3: обрабатывает одно обновление Bot API без сетевых вызовов. */
export async function handleTelegramUpdate(
  update: unknown,
  settings: TelegramApprovalSettings | null | undefined,
  overrides: TelegramUpdateOverrides = {},
): Promise<TelegramUpdateResult> {
  const fail = (
    source: TelegramUpdateResult["source"],
    command: TelegramUpdateResult["command"],
    text: string,
  ): TelegramUpdateResult => ({
    ok: false,
    source,
    command,
    text,
    runId: null,
    requestId: null,
    decision: null,
    status: null,
  });

  const query = parseTelegramCallbackQuery(update);
  if (query) {
    const callbackOverrides: Partial<TelegramApprovalDeps> = {};
    if (overrides.resolveRequestId) callbackOverrides.resolveRequestId = overrides.resolveRequestId;
    if (overrides.decideApproval) callbackOverrides.decideApproval = overrides.decideApproval;
    const result = await handleTelegramApprovalCallback(update, settings, callbackOverrides);
    return {
      ok: result.ok,
      source: "callback_query",
      command: "callback",
      text: result.text,
      runId: null,
      requestId: result.requestId,
      decision: result.decision,
      status: result.decision === "approve" ? "approved" : result.decision === "reject" ? "rejected" : null,
      ...(result.restart ? { restart: result.restart } : {}),
    };
  }

  const message = parseTelegramMessageUpdate(update);
  if (!message) return fail("ignored", null, "Некорректный Telegram update: нет message или callback_query.");
  if (!telegramCommandsEnabled(settings)) {
    return fail("message", null, "Telegram-команды отключены: включите notifications.telegram.enabled в настройках.");
  }
  if (!message.text?.trim()) {
    return fail("message", null, "Сообщение без текста команды проигнорировано.");
  }
  const parsed = parseTelegramCommand(message.text);
  const configuredChat = String(settings?.notifications?.telegram?.chatId ?? "").trim();
  if (configuredChat && message.chatId !== configuredChat) {
    return fail("message", parsed.type, "Нет прав: команда принимается только из настроенного чата.");
  }

  if (parsed.type === "approve" || parsed.type === "reject" || parsed.type === "diff" || parsed.type === "escalate") {
    const commandOverrides: Partial<TelegramApprovalTextDeps> = {};
    if (overrides.resolveRequestId) commandOverrides.resolveRequestId = overrides.resolveRequestId;
    if (overrides.decideApproval) commandOverrides.decideApproval = overrides.decideApproval;
    if (overrides.getApproval) commandOverrides.getApproval = overrides.getApproval;
    if (overrides.escalateApproval) commandOverrides.escalateApproval = overrides.escalateApproval;
    const result = await handleTelegramApprovalTextCommand(
      message.text,
      settings,
      { chatId: message.chatId, fromId: message.fromId },
      commandOverrides,
    );
    return {
      ok: result.ok,
      source: "message",
      command: result.type,
      text: result.text,
      runId: result.runId,
      requestId: result.requestId ?? null,
      decision: result.decision ?? null,
      status: result.status,
      ...(result.restart ? { restart: result.restart } : {}),
    };
  }

  const commandOverrides: Partial<TelegramCommandDeps> = {};
  if (overrides.listActiveRuns) commandOverrides.listActiveRuns = overrides.listActiveRuns;
  if (overrides.getRunStatus) commandOverrides.getRunStatus = overrides.getRunStatus;
  if (overrides.pauseRun) commandOverrides.pauseRun = overrides.pauseRun;
  if (overrides.resumeRun) commandOverrides.resumeRun = overrides.resumeRun;
  const result = handleTelegramCommand(message.text, settings, commandOverrides);
  return {
    ok: result.ok,
    source: "message",
    command: result.type,
    text: result.text,
    runId: result.runId,
    requestId: null,
    decision: null,
    status: result.status,
  };
}

/* ------------------------------------------------------------------------- *
 * QW-3: явный polling-транспорт Telegram (getUpdates) и проверка webhook-
 * секрета. Транспорт не стартует сам и не читает настройки из окружения:
 * вызывающий код явно передаёт токен/настройки/зависимости. Сеть — только
 * через переданный fetch (в тестах подменяется, реальных вызовов нет).
 * ------------------------------------------------------------------------- */

export interface TelegramPollingOptions {
  token: string;
  settings: TelegramApprovalSettings | null | undefined;
  apiBase?: string;
  /** Long-polling timeout в секундах (0..50). */
  timeoutSeconds?: number;
  /** Максимум update за один запрос (1..100). */
  limit?: number;
  /** Пауза между пустыми/ошибочными опросами, мс. */
  intervalMs?: number;
  /** Таймаут HTTP-запроса, мс. */
  fetchTimeoutMs?: number;
  deps?: TelegramUpdateOverrides;
  fetchImpl?: typeof fetch;
  onUpdate?: (update: unknown, result: TelegramUpdateResult) => void;
  onError?: (error: Error) => void;
  signal?: AbortSignal;
}

export interface TelegramPollingTransport {
  readonly offset: number;
  readonly running: boolean;
  pollOnce(): Promise<TelegramUpdateResult[]>;
  start(): void;
  stop(): void;
}

/** Постоянное сравнение webhook-секрета без утечки длины/префикса. */
export function verifyTelegramWebhookSecret(
  headerValue: string | string[] | undefined,
  expectedSecret: string | null | undefined,
): boolean {
  const actual = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  const expected = typeof expectedSecret === "string" ? expectedSecret : "";
  if (!expected || typeof actual !== "string" || !actual) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * QW-3: polling-транспорт поверх `handleTelegramUpdate`. `getUpdates`
 * вызывается с `offset`, `limit`, `timeout` и `allowed_updates`; offset
 * сдвигается сразу после получения пачки (сбой обработчика не зацикливает
 * одно и то же обновление). Реальный запуск требует токен и явный `start()`.
 */
export function createTelegramPollingTransport(options: TelegramPollingOptions): TelegramPollingTransport {
  const token = validateTelegramToken(options.token);
  const apiBase = resolveApiBase(options.apiBase);
  const deps = options.deps ?? {};
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutSeconds = Math.max(0, Math.min(50, Math.trunc(options.timeoutSeconds ?? 25)));
  const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 100)));
  const intervalMs = Math.max(0, Math.trunc(options.intervalMs ?? 1000));
  const fetchTimeoutMs = Math.max(1_000, Math.trunc(options.fetchTimeoutMs ?? (timeoutSeconds + 10) * 1000));
  const url = `${apiBase}/bot${token}/getUpdates`;
  let offset = 0;
  let running = false;
  let activeController: AbortController | null = null;

  const pollOnce = async (): Promise<TelegramUpdateResult[]> => {
    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), fetchTimeoutMs);
    const onExternalAbort = (): void => controller.abort();
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    try {
      const body: Record<string, unknown> = {
        limit,
        timeout: timeoutSeconds,
        allowed_updates: ["message", "callback_query"],
      };
      if (offset > 0) body.offset = offset;
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const raw = await response.text().catch(() => "");
      let parsed: unknown = null;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        parsed = null;
      }
      if (!response.ok || !isRecord(parsed) || parsed.ok !== true || !Array.isArray(parsed.result)) {
        const description =
          (isRecord(parsed) && typeof parsed.description === "string" && parsed.description) ||
          raw.slice(0, 200) ||
          `HTTP ${response.status}`;
        throw new Error(`Telegram getUpdates: ${sanitizeErrorText(description, token)}`);
      }
      const updates = parsed.result.filter(
        (item): item is Record<string, unknown> =>
          isRecord(item) && typeof item.update_id === "number" && Number.isFinite(item.update_id),
      );
      const previousOffset = offset;
      let maxSeen = offset - 1;
      for (const update of updates) {
        const id = update.update_id as number;
        if (id < previousOffset) continue;
        if (id > maxSeen) maxSeen = id;
      }
      if (maxSeen >= previousOffset) offset = maxSeen + 1;
      const results: TelegramUpdateResult[] = [];
      for (const update of updates) {
        const id = update.update_id as number;
        if (id < previousOffset) continue;
        const result = await handleTelegramUpdate(update, options.settings, deps);
        results.push(result);
        options.onUpdate?.(update, result);
      }
      return results;
    } catch (error: unknown) {
      if (controller.signal.aborted && options.signal?.aborted) return [];
      const err = error instanceof Error ? error : new Error(String(error));
      if (!(err.message || "").includes("aborted")) {
        throw new Error(sanitizeErrorText(err.message || "Telegram getUpdates failed", token));
      }
      throw new Error(t("notify.error.telegramTimeout", { seconds: Math.max(1, Math.floor(fetchTimeoutMs / 1000)) }));
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
      if (activeController === controller) activeController = null;
    }
  };

  const loop = async (): Promise<void> => {
    while (running && !options.signal?.aborted) {
      let hadWork = false;
      try {
        const results = await pollOnce();
        hadWork = results.length > 0;
      } catch (error: unknown) {
        if (options.signal?.aborted || !running) break;
        options.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
      if (!running || options.signal?.aborted) break;
      if (!hadWork) await sleepAbortable(intervalMs, options.signal);
    }
  };

  return {
    get offset() {
      return offset;
    },
    get running() {
      return running;
    },
    pollOnce,
    start() {
      if (running) return;
      if (options.signal?.aborted) return;
      running = true;
      void loop().finally(() => {
        running = false;
      });
    },
    stop() {
      running = false;
      activeController?.abort();
    },
  };
}
