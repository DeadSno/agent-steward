/**
 * Кроссплатформенный запуск OpenCode CLI.
 *
 * На Windows `opencode` — это `opencode.cmd`. Node с 18.20/20.12 запрещает
 * запускать `.cmd`/`.bat` через `execFile` без shell (EINVAL), а имя без
 * расширения не находится вовсе (ENOENT). Поэтому на Windows команда идёт
 * через `cmd.exe /d /s /c` — ровно так же, как в `opencode-models.ts`.
 *
 * Модуль не бросает: результат запуска возвращается объектом, чтобы вызывающий
 * сам решал, писать предупреждение или продолжать молча.
 *
 * PL-54: строку `cmd.exe /d /s /c` нельзя передавать в `execFile` с обычным
 * экранированием аргументов — Node экранирует кавычки обратными слэшами,
 * которых cmd.exe не понимает. Из-за этого промпт с двойными кавычками
 * разбивался на части и тихо обрезался. Поэтому для cmd.exe включается
 * `windowsVerbatimArguments`, а кавычки экранируются удвоением в `quoteCmdArg`.
 */
import { execFile } from "node:child_process";
import {
  validateCmdLineText,
  validateModelReference,
} from "./task-name.js";

/** Готовая команда для `execFile`/`execFileSync`. */
export interface OpencodeCommand {
  file: string;
  args: string[];
}

/** Аргументы без спецсимволов cmd.exe можно передавать как есть. */
const SAFE_ARG = /^[A-Za-z0-9_.,:@/\\+=-]+$/;

/** Результат запуска CLI. */
export interface RunOpencodeResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** Текст ошибки запуска (только при ok = false). */
  error?: string;
}

/**
 * Экранирует аргумент для командной строки cmd.exe → .cmd → exe.
 *
 * PL-54: двойные кавычки удваиваются (cmd.exe сохраняет их в `%*`, а CRT
 * запускаемого процесса превращает `""` в один литеральный `"`). Обратные
 * слэши перед кавычками (в том числе перед закрывающей) удваиваются, иначе
 * `\"` съедает кавычку и аргумент обрезается. Бросает на переводы строк
 * и NUL — такие символы нельзя передать через командную строку.
 */
export function quoteCmdArg(arg: string): string {
  const error = validateCmdLineText(arg);
  if (error) throw new Error(error);
  if (SAFE_ARG.test(arg)) return arg;
  if (arg === "") return '""';

  let result = '"';
  let backslashes = 0;
  for (const char of arg) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    if (char === '"') {
      result += "\\".repeat(backslashes * 2) + '""';
    } else {
      result += "\\".repeat(backslashes) + char;
    }
    backslashes = 0;
  }
  // Закрывающая кавычка не должна экранироваться висящим обратным слэшем.
  return result + "\\".repeat(backslashes * 2) + '"';
}

/** Команда запуска OpenCode для указанной платформы (чистая функция). */
export function opencodeCommandFor(
  platform: NodeJS.Platform,
  args: string[],
): OpencodeCommand {
  if (platform !== "win32") return { file: "opencode", args: args.slice() };
  const line = ["opencode", ...args].map(quoteCmdArg).join(" ");
  return { file: "cmd.exe", args: ["/d", "/s", "/c", line] };
}

/** Команда запуска OpenCode на текущей платформе. */
export function opencodeCommand(args: string[]): OpencodeCommand {
  return opencodeCommandFor(process.platform, args);
}

/**
 * PL-76: ключ сравнения моделей — регистр и пробелы не важны, вариант `#high`
 * относится к той же модели.
 */
export function normalizeModelKey(model: string | null | undefined): string {
  return (model ?? "").trim().toLowerCase().split("#", 1)[0] ?? "";
}

/**
 * PL-76: выбирает запасную модель из доступных, не повторяя текущую.
 *
 * Приоритет: бесплатная модель того же провайдера → любая модель того же
 * провайдера → любая бесплатная → первая отличная. Для окружения с
 * `opencode/hy4-flash-free` это даёт рабочий фолбэк без смены провайдера.
 */
export function chooseFallbackModel(
  current: string,
  available: readonly string[],
): string | null {
  const currentKey = normalizeModelKey(current);
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const raw of available) {
    const model = (raw ?? "").trim();
    const key = normalizeModelKey(model);
    if (!model || !key || key === currentKey || seen.has(key)) continue;
    seen.add(key);
    candidates.push(model);
  }
  if (candidates.length === 0) return null;

  const provider = currentKey.split("/", 1)[0] ?? "";
  const sameProvider = candidates.filter((m) =>
    normalizeModelKey(m).startsWith(`${provider}/`),
  );
  const isFree = (m: string): boolean => /-free$/i.test(normalizeModelKey(m));
  return (
    sameProvider.find(isFree) ??
    sameProvider[0] ??
    candidates.find(isFree) ??
    candidates[0] ??
    null
  );
}

/**
 * PL-76: предупреждение `dry_run` о недоступной модели с предложением запасной.
 *
 * Формат проверяется общей валидацией PL-74/PL-88. Если список доступных
 * моделей пуст (CLI недоступен или static-режим), проверка fail-open:
 * предупреждение не выдаётся. Quality Gate никогда не меняется — только
 * предлагается заменить `--model`, гейт должен остаться прежним.
 */
export function modelAvailabilityWarning(
  model: string | null | undefined,
  available: readonly string[],
  qualityGate?: string | null,
): string | null {
  if (!model?.trim()) return null;

  const formatError = validateModelReference(model);
  if (formatError) return `PL-74/PL-88: ${formatError}`;

  if (available.length === 0) return null;
  const key = normalizeModelKey(model);
  if (available.some((m) => normalizeModelKey(m) === key)) return null;

  const fallback = chooseFallbackModel(model, available);
  const gate = typeof qualityGate === "string" && qualityGate.trim()
    ? ` Сохраните qualityGate без изменений: «${qualityGate.trim()}».`
    : " Сохраните qualityGate задачи без изменений.";
  return (
    `PL-76: модель «${model.trim()}» недоступна у настроенного провайдера ` +
    "(Free usage limit reached / модель не найдена в opencode models)." +
    (fallback
      ? ` Запасная модель: «${fallback}» — укажите её вместо текущей.`
      : " Запасных моделей в списке доступных нет.") +
    gate
  );
}

/** ST-65.25: провайдеры, которые работают только при локальном сервере. */
const LOCAL_MODEL_PROVIDERS: ReadonlySet<string> = new Set([
  "ollama",
  "lmstudio",
  "llamacpp",
  "vllm",
  "local",
]);

/** ST-65.25: локальный ли провайдер модели. */
export function isLocalModelProvider(provider: string | null | undefined): boolean {
  return LOCAL_MODEL_PROVIDERS.has((provider ?? "").trim().toLowerCase());
}

/**
 * ST-65.25: структурированный диагноз недоступной модели.
 *
 * `MODEL_PROVIDER_UNAVAILABLE` — локальный провайдер (ollama/lmstudio/…)
 * отсутствует целиком: создавать задачу бессмысленно, запуск гарантированно
 * упрётся в `Model unavailable`. `MODEL_UNAVAILABLE` — не найдена конкретная
 * модель, но провайдер доступен (или удалённый): создание не блокируем,
 * возвращаем предупреждение с запасной моделью.
 *
 * Fail-open: пустой список доступных моделей или неверный формат (его
 * проверяет PL-74/PL-88 отдельно) не считаются проблемой доступности.
 */
export interface ModelAvailabilityIssue {
  code: "MODEL_PROVIDER_UNAVAILABLE" | "MODEL_UNAVAILABLE";
  model: string;
  provider: string;
  fallbackModel: string | null;
  availableModels: string[];
  hint: string;
  message: string;
  retryable: true;
}

export function modelAvailabilityIssue(
  model: string | null | undefined,
  available: readonly string[],
  qualityGate?: string | null,
): ModelAvailabilityIssue | null {
  if (!model?.trim()) return null;
  if (validateModelReference(model)) return null;
  if (available.length === 0) return null;

  const requested = model.trim();
  const key = normalizeModelKey(requested);
  if (available.some((candidate) => normalizeModelKey(candidate) === key)) return null;

  const provider = key.split("/", 1)[0] ?? "";
  const providerModels = available.filter((candidate) =>
    normalizeModelKey(candidate).startsWith(`${provider}/`),
  );
  const fallback = chooseFallbackModel(requested, available);
  const gate = typeof qualityGate === "string" && qualityGate.trim()
    ? ` Сохраните qualityGate без изменений: «${qualityGate.trim()}».`
    : " Сохраните qualityGate задачи без изменений.";
  const listed = available
    .map((candidate) => candidate.trim())
    .filter(Boolean)
    .slice(0, 10)
    .join(", ");
  const more = available.length > 10 ? ` и ещё ${available.length - 10}` : "";
  const fallbackNote = fallback
    ? ` Запасная модель: «${fallback}».`
    : " Запасных моделей в списке доступных нет.";

  if (isLocalModelProvider(provider) && providerModels.length === 0) {
    return {
      code: "MODEL_PROVIDER_UNAVAILABLE",
      model: requested,
      provider,
      fallbackModel: fallback,
      availableModels: [...available],
      hint:
        `Локальный провайдер «${provider}» отсутствует в \`opencode models\`. ` +
        "Укажите model из availableModels или установите/запустите провайдер, " +
        "иначе задача завершится ошибкой «Model unavailable» ещё до старта." +
        gate,
      message:
        `ST-65.25: модель «${requested}» недоступна — локальный провайдер ` +
        `«${provider}» не найден. Доступные модели: ${listed}${more}.` +
        fallbackNote +
        gate,
      retryable: true,
    };
  }

  return {
    code: "MODEL_UNAVAILABLE",
    model: requested,
    provider,
    fallbackModel: fallback,
    availableModels: [...available],
    hint:
      `Модель «${requested}» не найдена в \`opencode models\`. ` +
      "Укажите model из availableModels или проверьте имя модели." +
      gate,
    message:
      `ST-65.25: модель «${requested}» не найдена в opencode models. ` +
      `Доступные модели: ${listed}${more}.` +
      fallbackNote +
      " Модель сохранена, но запуск может завершиться «Model unavailable»." +
      gate,
    retryable: true,
  };
}

/**
 * Запускает OpenCode CLI и ждёт завершения. Никогда не бросает.
 * `timeoutMs` защищает от зависшего процесса: CLI не должен держать ротацию.
 * `cwd` (PL-97) нужен возобновлённым шагам: агент должен стартовать в том же
 * рабочем каталоге, что и исходный прогон.
 */
export function runOpencode(
  args: string[],
  timeoutMs = 30_000,
  cwd?: string,
): Promise<RunOpencodeResult> {
  let command: OpencodeCommand;
  try {
    command = opencodeCommand(args);
  } catch (error) {
    return Promise.resolve({
      ok: false,
      stdout: "",
      stderr: "",
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return new Promise<RunOpencodeResult>((resolve) => {
    execFile(
      command.file,
      command.args,
      {
        timeout: timeoutMs,
        ...(cwd ? { cwd } : {}),
        windowsHide: true,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        // PL-54: без этого Node экранирует кавычки командной строки
        // обратными слэшами, и cmd.exe передаёт их литералами.
        windowsVerbatimArguments: command.file === "cmd.exe",
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve({
            ok: false,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            error: error.message,
          });
          return;
        }
        resolve({ ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}
