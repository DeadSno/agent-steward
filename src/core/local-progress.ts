/**
 * ST-129.1: классификация прогресса локального инференса.
 *
 * Сторож прогресса PL-134/ST40-PLUGIN-1 исторически смотрел только на mtime и
 * размер лога. На GPU-инференсе лог может не меняться десятки секунд, пока
 * модель генерирует токены: PL-134 снял 4 прогона A/B через 60–90 с, хотя
 * `ollama ps` показывал 100 % GPU.
 *
 * Здесь собрана чистая (без I/O) модель состояния, которую зеркалит
 * PowerShell-джоб в `ps-wrapper.ts`. Модуль экспортируется отдельно, чтобы
 * правила можно было покрыть юнит-тестами, не запуская реальный wrapper.
 */

/** Префиксы провайдеров, которые считаются локальным инференсом. */
const LOCAL_MODEL_PREFIX = /^(ollama|lmstudio|local|llamacpp|vllm)\//i;

/** Значения по умолчанию. Осознанно консервативные: лучше подождать, чем убить. */
export const LOCAL_PROGRESS_DEFAULTS = {
  pollSec: 10,
  /** Тишина после первого токена, после которой прогон считается зависшим. */
  stallSec: 180,
  /** Сколько ждём появления модели в `/api/ps` (холодная загрузка). */
  coldStartSec: 180,
  /** Сколько ждём первый токен после загрузки модели. */
  firstTokenSec: 120,
  /** Прирост CPU сервера инференса (секунды), считающийся активностью. */
  cpuDeltaSec: 0.05,
  /** Порог загрузки GPU (%), считающийся активностью. */
  gpuBusyPercent: 5,
  ollamaBaseUrl: "http://127.0.0.1:11434",
} as const;

export type LocalProgressPhase =
  "not_local" | "loading" | "waiting_first_token" | "generating" | "stalled" | "cpu_offload";

export interface LocalProgressPolicy {
  local: boolean;
  pollSec: number;
  stallSec: number;
  coldStartSec: number;
  firstTokenSec: number;
  cpuDeltaSec: number;
  gpuBusyPercent: number;
  ollamaBaseUrl: string;
}

export interface OllamaRunningModel {
  name: string;
  model?: string;
  size: number;
  sizeVram: number;
  expiresAt?: string;
  contextLength?: number;
}

export interface LocalProgressSample {
  /** Момент старта процесса (epoch ms). */
  startedAtMs: number;
  /** Момент последней активности (лог, CPU сервера, `/api/ps`), epoch ms. */
  lastActivityAtMs: number | null;
  /** Момент, когда модель впервые появилась в `/api/ps`, epoch ms. */
  modelLoadedAtMs: number | null;
  /** Сейчас модель присутствует в `/api/ps`. */
  modelPresent: boolean;
  /** Размер модели в VRAM по `/api/ps`; 0 — модель на CPU. */
  sizeVram: number;
  /** Текущее время (epoch ms). */
  nowMs: number;
}

export interface LocalProgressVerdict {
  phase: LocalProgressPhase;
  stalled: boolean;
  /** Человекочитаемая причина для истории/лога. */
  reason: string;
  /** Сколько секунд прошло с последней активности (null — активности не было). */
  idleSec: number | null;
}

/** Является ли ссылка на модель локальной (ollama/…, lmstudio/… и т.п.). */
export function isLocalModelRef(model: string | undefined | null): boolean {
  return typeof model === "string" && LOCAL_MODEL_PREFIX.test(model.trim());
}

/**
 * Убирает префикс известного локального провайдера:
 * `ollama/mimo-v2.6:9b` → `mimo-v2.6:9b`.
 *
 * ST-141.1: раньше срезался любой первый сегмент, из-за чего реестровые имена
 * Ollama (`hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`) теряли свой первый сегмент и
 * асимметрично не матчились с сконфигурированным `ollama/hf.co/...`.
 */
export function stripProviderPrefix(model: string): string {
  return model.trim().replace(LOCAL_MODEL_PREFIX, "");
}

/**
 * Сравнивает имя модели из конфигурации с именем из `/api/ps`.
 * Допускает отсутствие тега (`:latest`) с обеих сторон и суффиксное
 * совпадение по сегменту (`ollama/hf.co/Qwen/X` ~ `hf.co/Qwen/X`, ST-141.1).
 */
export function modelNamesMatch(configured: string, running: string): boolean {
  const normalize = (value: string) =>
    stripProviderPrefix(value)
      .toLowerCase()
      .replace(/:latest$/, "");
  const left = normalize(configured);
  const right = normalize(running);
  if (!left || !right) return false;
  if (left === right) return true;
  return left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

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

function toPositiveFloat(value: unknown, fallback: number, minimum: number): number {
  const parsed =
    typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value.trim()) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, parsed);
}

/**
 * Резолвит политику сторожа из env. Env-оверрайды главнее дефолтов, как и в
 * существующем `AGENT_STEWARD_PROGRESS_STALL_SEC`.
 */
export function resolveLocalProgressPolicy(
  env: Record<string, string | undefined>,
  model?: string,
): LocalProgressPolicy {
  return {
    local: isLocalModelRef(model),
    pollSec: toPositiveInt(env.AGENT_STEWARD_PROGRESS_POLL_SEC, LOCAL_PROGRESS_DEFAULTS.pollSec, 2),
    // Для локальных моделей больше не режем порог до 90 с: активность GPU
    // теперь видна через /api/ps + CPU сервера. 180 с — общий безопасный порог.
    stallSec: toPositiveInt(env.AGENT_STEWARD_PROGRESS_STALL_SEC, LOCAL_PROGRESS_DEFAULTS.stallSec, 30),
    coldStartSec: toPositiveInt(env.AGENT_STEWARD_PROGRESS_COLD_START_SEC, LOCAL_PROGRESS_DEFAULTS.coldStartSec, 30),
    firstTokenSec: toPositiveInt(env.AGENT_STEWARD_PROGRESS_FIRST_TOKEN_SEC, LOCAL_PROGRESS_DEFAULTS.firstTokenSec, 30),
    cpuDeltaSec: toPositiveFloat(env.AGENT_STEWARD_PROGRESS_CPU_DELTA_SEC, LOCAL_PROGRESS_DEFAULTS.cpuDeltaSec, 0.001),
    gpuBusyPercent: toPositiveInt(
      env.AGENT_STEWARD_PROGRESS_GPU_BUSY_PERCENT,
      LOCAL_PROGRESS_DEFAULTS.gpuBusyPercent,
      1,
    ),
    ollamaBaseUrl: (env.AGENT_STEWARD_OLLAMA_URL || LOCAL_PROGRESS_DEFAULTS.ollamaBaseUrl).replace(/\/+$/, ""),
  };
}

/**
 * Разбирает ответ `GET /api/ps` Ollama. Устойчив к строке JSON, объекту и
 * мусору: при любой проблеме возвращает пустой список, а не бросает.
 */
export function parseOllamaPs(body: unknown): OllamaRunningModel[] {
  let payload: unknown = body;
  if (typeof body === "string") {
    try {
      payload = JSON.parse(body);
    } catch {
      return [];
    }
  }
  if (!payload || typeof payload !== "object") return [];
  const models = (payload as { models?: unknown }).models;
  if (!Array.isArray(models)) return [];
  const result: OllamaRunningModel[] = [];
  for (const entry of models) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name : "";
    if (!name) continue;
    result.push({
      name,
      model: typeof record.model === "string" ? record.model : undefined,
      size: typeof record.size === "number" ? record.size : 0,
      sizeVram: typeof record.size_vram === "number" ? record.size_vram : 0,
      expiresAt: typeof record.expires_at === "string" ? record.expires_at : undefined,
      contextLength: typeof record.context_length === "number" ? record.context_length : undefined,
    });
  }
  return result;
}

/** Ищет загруженную модель по имени из конфигурации. */
export function findRunningModel(
  models: OllamaRunningModel[],
  configuredModel: string,
): OllamaRunningModel | undefined {
  return models.find(
    (entry) =>
      modelNamesMatch(configuredModel, entry.name) ||
      (entry.model ? modelNamesMatch(configuredModel, entry.model) : false),
  );
}

/**
 * Классифицирует прогресс. Возвращает `stalled: true` только когда исчерпаны
 * все grace-окна и нет ни одной активности.
 */
export function classifyLocalProgress(
  model: string | undefined,
  sample: LocalProgressSample,
  policy: LocalProgressPolicy,
): LocalProgressVerdict {
  if (!isLocalModelRef(model)) {
    return { phase: "not_local", stalled: false, reason: "", idleSec: null };
  }
  const elapsedSec = Math.max(0, (sample.nowMs - sample.startedAtMs) / 1000);
  const idleSec = sample.lastActivityAtMs == null ? null : Math.max(0, (sample.nowMs - sample.lastActivityAtMs) / 1000);

  // Холодная загрузка: модели ещё нет в /api/ps.
  if (!sample.modelPresent) {
    if (elapsedSec < policy.coldStartSec) {
      return {
        phase: "loading",
        stalled: false,
        idleSec,
        reason: `модель грузится (${Math.round(elapsedSec)} с из ${policy.coldStartSec} с grace холодного старта)`,
      };
    }
    return {
      phase: "stalled",
      stalled: true,
      idleSec,
      reason: `модель не появилась в /api/ps за ${policy.coldStartSec} с холодного старта`,
    };
  }

  // Модель загружена, но первый токен ещё не пришёл.
  const loadedAt = sample.modelLoadedAtMs ?? sample.startedAtMs;
  const sinceLoadSec = Math.max(0, (sample.nowMs - loadedAt) / 1000);
  if (sample.lastActivityAtMs == null) {
    if (sinceLoadSec < policy.firstTokenSec) {
      return {
        phase: "waiting_first_token",
        stalled: false,
        idleSec: null,
        reason: `модель загружена, ждём первый токен (${Math.round(sinceLoadSec)} с из ${policy.firstTokenSec} с grace)`,
      };
    }
    return {
      phase: "stalled",
      stalled: true,
      idleSec: null,
      reason: `первый токен не пришёл за ${policy.firstTokenSec} с после загрузки модели`,
    };
  }

  if (sample.sizeVram <= 0) {
    // Модель считается загруженной, но целиком на CPU. Это не повод убивать,
    // но причина должна быть видна в истории.
    if ((idleSec ?? 0) >= policy.stallSec) {
      return {
        phase: "stalled",
        stalled: true,
        idleSec,
        reason: `нет прогресса ${policy.stallSec} с, модель на CPU (size_vram=0)`,
      };
    }
    return {
      phase: "cpu_offload",
      stalled: false,
      idleSec,
      reason: `модель на CPU (size_vram=0), прогресс ${idleSec == null ? "неизвестен" : Math.round(idleSec) + " с назад"}`,
    };
  }

  if ((idleSec ?? 0) >= policy.stallSec) {
    return {
      phase: "stalled",
      stalled: true,
      idleSec,
      reason: `нет прогресса ${policy.stallSec} с (лог, CPU сервера и /api/ps без изменений)`,
    };
  }

  return {
    phase: "generating",
    stalled: false,
    idleSec,
    reason: `генерация идёт, последняя активность ${idleSec == null ? "только что" : Math.round(idleSec) + " с назад"}`,
  };
}

/**
 * QA-HYB-5: compaction-opener — сессионный артефакт («I've compressed the
 * earlier context… What would you like to work on?»), который локальная
 * модель может выдать вместо работы. GPU/CPU при этом активны, поэтому
 * обычный stall-сторож видит «прогресс» и жжёт до timeoutSeconds (~900 с).
 * Детект: последняя содержательная строка хвоста — opener, содержательного
 * вывода после него нет (tool-call'ов не было).
 */
export const COMPACTION_OPENER_RE = /compressed the earlier context|What would you like to work on\?/i;

const WRAPPER_SERVICE_LINE_RE = /^\s*(?:\[[a-z0-9_:-]+\]\s*)+/i;

/** QA-HYB-5: хвост заканчивается compaction-opener'ом без содержательного вывода после. */
export function hasCompactionOpenerTail(tailText: string): boolean {
  const content = String(tailText ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^=== Run\b/.test(line) && !WRAPPER_SERVICE_LINE_RE.test(line));
  if (content.length === 0) return false;
  return COMPACTION_OPENER_RE.test(content[content.length - 1]);
}

/** QA-HYB-5: сколько тиков сторожа opener должен держаться без вывода после, чтобы убить. */
export function compactionOpenerStallTicksRequired(pollSec: number, graceSec = 60): number {
  const poll = Number.isFinite(pollSec) && pollSec > 0 ? pollSec : LOCAL_PROGRESS_DEFAULTS.pollSec;
  return Math.max(3, Math.ceil(graceSec / poll));
}

/**
 * QA-HYB-11: петля невалидных tool-call аргументов. Локальная модель
 * (физическая проба 12.12.2026: mimo-v2.6:9b в opencode-харнессе) раз за
 * разом выдаёт битый JSON в tool-call — llama-server отвечает
 * `returned invalid tool call arguments … unexpected end of JSON input`,
 * агент продолжает наррацию без tool-call'ов, и без раннего останова
 * запуск сжигает весь timeout (300028 мс в пробе). Одна такая строка —
 * транзиентная ошибка и допустимый шум; петля — это повторы.
 * CR-18 (проба CRREV2FIX-L1-17B, 2026-12-14): standalone-вывод opencode.exe
 * отклоняет битые вызовы иначе — `Error: Invalid arguments for tool "grep":`
 * (10 повторов за прогон) — альтернатива `invalid arguments? for tool`.
 */
export const INVALID_TOOL_CALL_LOOP_RE =
  /returned invalid tool ?call|invalid tool ?call|invalid arguments? for tool|tool[_ -]?call arguments[^\n]*invalid|invalid arguments?[^\n]*tool ?call/i;

/** QA-HYB-11: сколько строк-маркеров в хвосте/выводе означают петлю, а не шум. */
export const INVALID_TOOL_CALL_LOOP_MIN_OCCURRENCES = 3;

/** QA-HYB-11: число строк с маркером невалидного tool-call в тексте. */
export function countInvalidToolCallMarkers(text: string): number {
  let count = 0;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (INVALID_TOOL_CALL_LOOP_RE.test(line)) count += 1;
  }
  return count;
}

/** QA-HYB-11: в тексте — петля невалидных tool-call'ов (повторы выше порога). */
export function hasInvalidToolCallLoop(
  text: string,
  minOccurrences: number = INVALID_TOOL_CALL_LOOP_MIN_OCCURRENCES,
): boolean {
  const min = Number.isFinite(minOccurrences) && minOccurrences > 0 ? Math.trunc(minOccurrences) : 3;
  return countInvalidToolCallMarkers(text) >= min;
}

/**
 * CR-10: петля ОДИНАКОВЫХ синтаксически валидных tool-call'ов. Физическая
 * проба 13.12.2026 (L2, mimo-v2.6:9b): модель десятки раз повторяла один и тот
 * же вызов `⚙ execute {"code":"…tools.exec_command({cmd:\"pwd; ls -la\"})"}`
 * (строки лога 44, 46, 48, … байт-в-байт). Аргументы валидны — маркеров
 * QA-HYB-11 нет, запуск сжёг 426 с и ~1,2M токенов до timeout. Сигнатура —
 * нормализованная (trim + схлопнутые пробелы) строка tool-call: префикс ⚙
 * (текстовый вывод opencode CLI) или вызов вида `<tool> tools.<name>(…)`.
 * CR-18 (проба CRREV2-L1-17B, 2026-12-14): standalone-вывод opencode.exe
 * маркирует вызовы иначе — `✱ Grep "…" in src · 0 matches` и `→ Read src`;
 * без этих префиксов детектор петлю локальной модели не видел вовсе.
 * Проба CRREV2FIX-L1-17B (2026-12-14): провальные вызовы standalone маркирует
 * префиксом ✗ (U+2717; в консоли путь рендерится как `?`, поэтому факт
 * установлен чтением кодпоинтов лога) — `✗ Grep "" failed`; он тоже
 * сигнатура: повтор одного провального вызова байт-в-байт — та же петля.
 * Префикс `? ` оставлен безобидным запасом на вариант рендера.
 */
export const IDENTICAL_TOOL_CALL_LOOP_MIN_OCCURRENCES = 5;

/** CR-10/CR-18: сигнатура tool-call строки или null, если строка — не вызов. */
export function toolCallLineSignature(line: string): string | null {
  // CR-18 (физическая проба инвокера 2026-12-14): standalone-вывод через
  // прямой spawn инвокера несёт ANSI CSI (`\u001b[0m✱ …`) — без снятия
  // префикс не в начале строки и сигнатура не распознаётся. Лог обёртки
  // ANSI не содержит (снятие там — no-op).
  const trimmed = String(line ?? "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .trim();
  if (!trimmed) return null;
  const isToolCall =
    trimmed.startsWith("⚙") ||
    trimmed.startsWith("✱") ||
    trimmed.startsWith("✗") ||
    trimmed.startsWith("→") ||
    trimmed.startsWith("? ") ||
    /^[\w.-]+\s+tools\.[\w]+\(/.test(trimmed);
  if (!isToolCall) return null;
  return trimmed.replace(/\s+/g, " ");
}

/** CR-10: максимум повторов одной сигнатуры tool-call в тексте (0 — вызовов нет). */
export function maxIdenticalToolCallRepeat(text: string): number {
  const counts = new Map<string, number>();
  let max = 0;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const sig = toolCallLineSignature(line);
    if (!sig) continue;
    const n = (counts.get(sig) ?? 0) + 1;
    counts.set(sig, n);
    if (n > max) max = n;
  }
  return max;
}

/**
 * CR-10: в тексте — петля одинаковых tool-call'ов. Порог по умолчанию 5, а не 3
 * как у invalid: легитимные перепроверки одним вызовом возможны, но пять
 * байт-в-байт одинаковых вызовов без изменения аргументов — зацикливание
 * (проба L2 — десятки повторов за 426 с).
 */
export function hasIdenticalToolCallLoop(
  text: string,
  minOccurrences: number = IDENTICAL_TOOL_CALL_LOOP_MIN_OCCURRENCES,
): boolean {
  const min =
    Number.isFinite(minOccurrences) && minOccurrences > 0
      ? Math.trunc(minOccurrences)
      : IDENTICAL_TOOL_CALL_LOOP_MIN_OCCURRENCES;
  return maxIdenticalToolCallRepeat(text) >= min;
}

/** Причина для маркера/лога в формате ST-129.1. */
export function formatLocalProgressReason(
  verdict: LocalProgressVerdict,
  details: { model?: string; phase?: LocalProgressPhase } = {},
): string {
  const model = details.model || "local";
  const phase = details.phase || verdict.phase;
  return `ST-129.1: локальная модель ${model}, причина ${phase}: ${verdict.reason}`;
}

/**
 * ST-102.2: список кандидатов для автоповтора после stall/timeout без первого
 * токена. Явно пустой по умолчанию: закреплённая `mimo-v2.6` и профиль `default`
 * не меняются, повтор включается только явной настройкой окружения.
 */
export function parseStallFallbackModels(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  return value
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && !item.startsWith("#"));
}

export interface StallModelRetryPlan {
  action: "retry-other-model";
  reason: "stall" | "timeout";
  from: string;
  to: string;
  instruction: string;
}

/**
 * ST-102.2: план повтора другой моделью.Работает только когда прогон не дал ни
 * одного токена: при частичном ответе повтор с начала недопустим.
 */
export function planStallModelRetry(input: {
  failureReason: string;
  attemptedModel: string | undefined;
  candidates: readonly string[];
  tokens?: number;
}): StallModelRetryPlan | null {
  const reason = input.failureReason === "stall" ? "stall" : input.failureReason === "timeout" ? "timeout" : null;
  if (!reason || (input.tokens ?? 0) > 0) return null;
  const from = (input.attemptedModel || "unknown").trim() || "unknown";
  const to = input.candidates.find((candidate) => {
    const name = candidate.trim();
    return name.length > 0 && name !== from && !modelNamesMatch(name, from);
  });
  if (!to) return null;
  return {
    action: "retry-other-model",
    reason,
    from,
    to: to.trim(),
    instruction:
      `ST-102.2: модель ${from} не дала первого токена (${reason}); повторить задачу с моделью ${to.trim()} ` +
      "в новом прогоне, не переиспользуя частичный результат и не меняя закреплённую модель/профиль по умолчанию.",
  };
}
