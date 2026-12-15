/**
 * P-3.1: парсер usage из вывода любого инвокера.
 * Не зависит от формата логов OpenCode — работает с общим текстом.
 * ST-131.3: JSON-ответ Claude Code (`--output-format json`) разбирается первой
 * веткой — поля `usage.input_tokens/output_tokens` и `total_cost_usd` числовые;
 * текстовый regex-путь остаётся fallback'ом для остальных харнессов.
 */
export interface ParsedUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number | null;
  /** HYB-0.2 modeled-прогоны: доля cache.read внутри inputTokens (только opencode JSONL); undefined — парсер кэш не различает. */
  cacheReadTokens?: number | null;
}

const TOKEN_PATTERNS = [
  /input(?:\s+tokens)?[:\s=]+([\d,\s]+)/gi,
  /output(?:\s+tokens)?[:\s=]+([\d,\s]+)/gi,
  /total(?:\s+tokens)?[:\s=]+([\d,\s]+)/gi,
];

function parseClaudeJsonUsage(text: string): ParsedUsage | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const root = parsed as Record<string, unknown>;
  const usage = root.usage;
  if (!usage || typeof usage !== "object") return null;
  const usageRecord = usage as Record<string, unknown>;
  const inputTokens = Number(usageRecord.input_tokens ?? 0) || 0;
  const outputTokens = Number(usageRecord.output_tokens ?? 0) || 0;
  const costUsd = typeof root.total_cost_usd === "number" ? root.total_cost_usd : null;
  if (inputTokens === 0 && outputTokens === 0 && costUsd === null) return null;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    costUsd,
  };
}

/**
 * ST-133.2 (WAVE-3b): JSONL-события `codex exec --json`. Usage лежит в
 * последнем событии `turn.completed` (`usage.input_tokens` включает
 * cached; `cached_input_tokens` — справочно). Цены у codex нет — costUsd null.
 * Живой контракт: смоук 2026-12-10 (reports/probe-codex-local-smoke-3b.json).
 */
export function parseCodexJsonlUsage(text: string): ParsedUsage | null {
  if (!text || typeof text !== "string") return null;
  let found: ParsedUsage | null = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!event || typeof event !== "object") continue;
    const record = event as Record<string, unknown>;
    if (record.type !== "turn.completed") continue;
    const usage = record.usage;
    if (!usage || typeof usage !== "object") continue;
    const usageRecord = usage as Record<string, unknown>;
    const inputTokens = Number(usageRecord.input_tokens ?? 0) || 0;
    const outputTokens = Number(usageRecord.output_tokens ?? 0) || 0;
    if (inputTokens === 0 && outputTokens === 0) continue;
    found = {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      costUsd: null,
    };
  }
  return found;
}

/**
 * QA-HYB-13 (2026-12-13): JSONL-события `opencode run --format json`.
 * Usage лежит в каждом `step_finish`: `part.tokens = {input, output,
 * reasoning, cache:{read,write}}`, `part.cost` — цена шага (reported).
 * Живой контракт (проба 13.12.2026, V2 2.2.3, ollama/qwen3-light):
 * input=1 при cache.read=1025 — компоненты входного контекста аддитивны,
 * поэтому tokensIn = input + cache.read + cache.write; tokensOut =
 * output + reasoning. Текстовый режим V2 usage не печатает вовсе (только
 * шапка `> build · <model>` и ответ) — прежний text-regex путь для V2 мёртв
 * (tokensUnknownAttempts 6/6 в HYB-0.2 repeat), он остаётся fallback'ом
 * для V1-вывода. costUsd null, пока ни один шаг его не отдал.
 */
export function parseOpencodeJsonlUsage(text: string): ParsedUsage | null {
  if (!text || typeof text !== "string") return null;
  const num = (value: unknown): number => {
    const n = Number(value ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  let inputTokens = 0;
  let outputTokens = 0;
  // HYB-0.2 modeled-прогоны: cache.read отдельно, чтобы тарифицировать его
  // по cache_read-цене, а не по полной input-цене (в tokensIn он включён).
  let cacheReadTokens = 0;
  let costSum = 0;
  let costSeen = false;
  let steps = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!event || typeof event !== "object") continue;
    const record = event as Record<string, unknown>;
    if (record.type !== "step_finish") continue;
    const part = record.part;
    if (!part || typeof part !== "object") continue;
    const partRecord = part as Record<string, unknown>;
    if (partRecord.type !== "step-finish") continue;
    const tokens = (partRecord.tokens ?? {}) as Record<string, unknown>;
    const cache = (tokens.cache ?? {}) as Record<string, unknown>;
    inputTokens += num(tokens.input) + num(cache.read) + num(cache.write);
    cacheReadTokens += num(cache.read);
    outputTokens += num(tokens.output) + num(tokens.reasoning);
    if (typeof partRecord.cost === "number" && Number.isFinite(partRecord.cost) && partRecord.cost >= 0) {
      costSum += partRecord.cost;
      costSeen = true;
    }
    steps += 1;
  }
  if (steps === 0) return null;
  if (inputTokens === 0 && outputTokens === 0 && !costSeen) return null;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    costUsd: costSeen ? Math.round(costSum * 1e6) / 1e6 : null,
    cacheReadTokens,
  };
}

/**
 * TI-9: свежие токены одного события step_finish одной строкой JSONL
 * (input+cache.write+output+reasoning; cache.read НЕ считается).
 * Не step_finish / битый JSON — 0.
 * Потребитель — бюджетный abort инвокера: сумма считается по мере стрима,
 * без перепарсивания накопленного stdout.
 *
 * HYB-0.2 (2026-12-15): cache.read исключён из бюджетной арифметики.
 * Физическая проба на корпусе: здоровый cloud-прогон ru-triage-classify
 * за 28 шагов накопил input 127k + cache.read 1,88M; бюджет с кэшем
 * срабатывал как лимит шагов (~28 шагов на 2M) и абортил работу на
 * финише, без loop-сигнатур. Cache-read — перечитывание уже оплаченного
 * контекста: бюджет должен трекать маргинальные (свежие) токены;
 * защита от петель остаётся за identical/invalid-tool-call abort и timeout.
 */
export function stepFinishTokensInLine(line: string): number {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return 0;
  let event: unknown;
  try {
    event = JSON.parse(trimmed);
  } catch {
    return 0;
  }
  if (!event || typeof event !== "object") return 0;
  const record = event as Record<string, unknown>;
  if (record.type !== "step_finish") return 0;
  const part = record.part;
  if (!part || typeof part !== "object") return 0;
  const partRecord = part as Record<string, unknown>;
  if (partRecord.type !== "step-finish") return 0;
  const num = (value: unknown): number => {
    const n = Number(value ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const tokens = (partRecord.tokens ?? {}) as Record<string, unknown>;
  const cache = (tokens.cache ?? {}) as Record<string, unknown>;
  // HYB-0.2: cache.read не входит в бюджет (см. комментарий выше) —
  // только свежие токены: input + cache.write + output + reasoning.
  return num(tokens.input) + num(cache.write) + num(tokens.output) + num(tokens.reasoning);
}

/**
 * QA-HYB-14: usage из `opencode session export <id>` (JSON {info, messages}).
 * `info.tokens`/`info.cost` — серверные агрегаты сессии; если их нет,
 * суммируем по ассистентским сообщениям. Формулы — как в JSONL-парсере
 * QA-HYB-13 (input включает cache.read/write). Живая проба 13.12.2026
 * (qwen3-light): info {input:30, output:471, reasoning:0,
 * cache:{read:1461,write:0}}, cost 0.
 */
export function parseOpencodeExportUsage(text: string): ParsedUsage | null {
  if (!text || typeof text !== "string") return null;
  const start = text.indexOf("{");
  if (start === -1) return null;
  let root: unknown;
  try {
    root = JSON.parse(text.slice(start));
  } catch {
    return null;
  }
  if (!root || typeof root !== "object" || Array.isArray(root)) return null;
  const num = (value: unknown): number => {
    const n = Number(value ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const fromTokens = (tokens: Record<string, unknown>): { inputTokens: number; outputTokens: number } => {
    const cache = (tokens.cache ?? {}) as Record<string, unknown>;
    return {
      inputTokens: num(tokens.input) + num(cache.read) + num(cache.write),
      outputTokens: num(tokens.output) + num(tokens.reasoning),
    };
  };
  const rootRecord = root as Record<string, unknown>;
  const info =
    rootRecord.info && typeof rootRecord.info === "object" && !Array.isArray(rootRecord.info)
      ? (rootRecord.info as Record<string, unknown>)
      : null;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd: number | null = null;
  let seen = false;
  if (info?.tokens && typeof info.tokens === "object") {
    const totals = fromTokens(info.tokens as Record<string, unknown>);
    inputTokens = totals.inputTokens;
    outputTokens = totals.outputTokens;
    seen = true;
    if (typeof info.cost === "number" && Number.isFinite(info.cost) && info.cost >= 0) {
      costUsd = Math.round(info.cost * 1e6) / 1e6;
    }
  } else if (Array.isArray(rootRecord.messages)) {
    for (const message of rootRecord.messages) {
      if (!message || typeof message !== "object") continue;
      const record = message as Record<string, unknown>;
      if (record.type !== "assistant" && record.role !== "assistant") continue;
      if (!record.tokens || typeof record.tokens !== "object") continue;
      const totals = fromTokens(record.tokens as Record<string, unknown>);
      inputTokens += totals.inputTokens;
      outputTokens += totals.outputTokens;
      seen = true;
      if (typeof record.cost === "number" && Number.isFinite(record.cost) && record.cost >= 0) {
        costUsd = (costUsd ?? 0) + record.cost;
      }
    }
    if (costUsd !== null) costUsd = Math.round(costUsd * 1e6) / 1e6;
  }
  if (!seen) return null;
  if (inputTokens === 0 && outputTokens === 0 && costUsd === null) return null;
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, costUsd };
}

/**
 * CR-17: provider-ошибка из `opencode session export` (JSON {info, messages}).
 * Ассистентские сообщения с `finish="error"` несут `error: {type, status,
 * message, body}`; обёртка такую ошибку в лог может не печатать вовсе
 * (exit=1, пустой stdout), и классификация provider-auth возможна только
 * отсюда. Возвращает компактную строку `provider.auth 403 <message> <body>`
 * или null, если ошибок нет.
 */
export function extractOpencodeExportError(text: string): string | null {
  if (!text || typeof text !== "string") return null;
  const start = text.indexOf("{");
  if (start === -1) return null;
  let root: unknown;
  try {
    root = JSON.parse(text.slice(start));
  } catch {
    return null;
  }
  if (!root || typeof root !== "object" || Array.isArray(root)) return null;
  const formatError = (value: unknown): string | null => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const err = value as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof err.type === "string" && err.type) parts.push(err.type);
    if (typeof err.status === "number" && Number.isFinite(err.status)) parts.push(String(err.status));
    else if (typeof err.status === "string" && err.status) parts.push(err.status);
    if (typeof err.message === "string" && err.message.trim()) parts.push(err.message.trim());
    if (typeof err.body === "string" && err.body.trim()) parts.push(err.body.trim());
    const joined = parts.join(" ").replace(/\s+/g, " ").trim();
    return joined ? joined.slice(0, 240) : null;
  };
  const rootRecord = root as Record<string, unknown>;
  const infoRecord =
    rootRecord.info && typeof rootRecord.info === "object" && !Array.isArray(rootRecord.info)
      ? (rootRecord.info as Record<string, unknown>)
      : null;
  const infoError = formatError(rootRecord.error) ?? formatError(infoRecord?.error);
  if (infoError) return infoError;
  if (Array.isArray(rootRecord.messages)) {
    for (const message of rootRecord.messages) {
      if (!message || typeof message !== "object") continue;
      const formatted = formatError((message as Record<string, unknown>).error);
      if (formatted) return formatted;
    }
  }
  return null;
}

/**
 * CR-31: тексты ассистентских сообщений из `opencode session export`
 * ({info, messages}) по порядку следования. Источник кандидатов для
 * восстановления файла отчёта делегирования, если локальная модель ответила
 * в чат, но не вызвала `write` (runs1309/1310). Никогда не бросает.
 */
export function extractOpencodeExportAssistantTexts(text: string): string[] {
  if (!text || typeof text !== "string") return [];
  const start = text.indexOf("{");
  if (start === -1) return [];
  let root: unknown;
  try {
    root = JSON.parse(text.slice(start));
  } catch {
    return [];
  }
  if (!root || typeof root !== "object" || Array.isArray(root)) return [];
  const messages = (root as Record<string, unknown>).messages;
  if (!Array.isArray(messages)) return [];
  const texts: string[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) continue;
    const record = message as Record<string, unknown>;
    if (record.type !== "assistant" && record.role !== "assistant") continue;
    const parts: string[] = [];
    if (Array.isArray(record.parts)) {
      for (const part of record.parts) {
        if (!part || typeof part !== "object" || Array.isArray(part)) continue;
        const partRecord = part as Record<string, unknown>;
        if ((partRecord.type === "text" || partRecord.type === undefined) && typeof partRecord.text === "string") {
          parts.push(partRecord.text);
        }
      }
    }
    if (typeof record.content === "string") parts.push(record.content);
    if (typeof record.text === "string") parts.push(record.text);
    const joined = parts.join("\n").trim();
    if (joined) texts.push(joined);
  }
  return texts;
}

/**
 * ST-122.4: JSON-ответ Gemini CLI (`--output-format json`, upstream-документация
 * 11.12.2026 — живой смоук отложен до установки бинаря). Usage лежит в
 * `stats.models.<name>.tokens.{prompt,candidates}`; при нескольких моделях
 * суммируем по всем. Цены в схеме нет — costUsd null.
 */
export function parseGeminiJsonUsage(text: string): ParsedUsage | null {
  if (!text || typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const root = parsed as Record<string, unknown>;
  const stats = root.stats;
  if (!stats || typeof stats !== "object") return null;
  const models = (stats as Record<string, unknown>).models;
  if (!models || typeof models !== "object") return null;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const modelStats of Object.values(models as Record<string, unknown>)) {
    if (!modelStats || typeof modelStats !== "object") continue;
    const tokens = (modelStats as Record<string, unknown>).tokens;
    if (!tokens || typeof tokens !== "object") continue;
    const tokenRecord = tokens as Record<string, unknown>;
    inputTokens += Number(tokenRecord.prompt ?? 0) || 0;
    outputTokens += Number(tokenRecord.candidates ?? 0) || 0;
  }
  if (inputTokens === 0 && outputTokens === 0) return null;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    costUsd: null,
  };
}

export function parseUsageFromText(text: string): ParsedUsage | null {
  if (!text || typeof text !== "string") return null;
  const jsonUsage = parseClaudeJsonUsage(text);
  if (jsonUsage) return jsonUsage;
  const geminiUsage = parseGeminiJsonUsage(text);
  if (geminiUsage) return geminiUsage;
  const codexUsage = parseCodexJsonlUsage(text);
  if (codexUsage) return codexUsage;
  const opencodeUsage = parseOpencodeJsonlUsage(text);
  if (opencodeUsage) return opencodeUsage;
  const matchNumber = (pattern: RegExp): number | null => {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (!match) return null;
    const value = Number(match[1].replace(/[,\s]/g, ""));
    return Number.isFinite(value) ? value : null;
  };
  const inputTokens = matchNumber(TOKEN_PATTERNS[0]);
  const outputTokens = matchNumber(TOKEN_PATTERNS[1]);
  const reportedTotal = matchNumber(TOKEN_PATTERNS[2]);
  const costMatch = /\$\s?([\d.]+)/.exec(text);
  const costUsd = costMatch ? Number(costMatch[1]) : null;
  const totalTokens = reportedTotal ?? (inputTokens ?? 0) + (outputTokens ?? 0);
  if (inputTokens === null && outputTokens === null && reportedTotal === null && costUsd === null) return null;
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    totalTokens,
    costUsd: Number.isFinite(costUsd) ? costUsd : null,
  };
}
