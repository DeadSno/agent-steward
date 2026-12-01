import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { runOpencode } from "./opencode-cli.js";
import { getTask, saveTask } from "../db/tasks-repo.js";
import { appendStructuredLog } from "./structured-log.js";
import { WRAPPER_DIR, sanitizeName } from "../types.js";

export const SESSION_MODES = ["new", "reuse", "last"] as const;
export type SessionMode = (typeof SESSION_MODES)[number];

const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]{10,64}$/;

/** Генерация id сессии в формате `ses_<26+ base36>`. */
export function generateSessionId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.randomBytes(13);
  let suffix = "";
  for (const byte of bytes) {
    suffix += alphabet[byte % 36];
  }
  // 13 байт → 20 символов base36; добавляем 6 случайных, чтобы было ≥26.
  const extra = crypto.randomBytes(3).toString("hex");
  return `ses_${suffix}${extra}`;
}

/** Проверка формата id сессии. */
export function isValidSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

/**
 * ST-65.45: переменные, привязывающие дочерний агент к сессии планировщика.
 * Интерактивный харнес выставляет OPENCODE_SESSION_ID; если ребёнок унаследует
 * его, `opencode run` может продолжить родительскую сессию и вернуть текст из
 * её контекста вместо ответа на промпт задачи. Системная Windows-переменная
 * SESSIONNAME и настройки OPENCODE_* (CONFIG, MODELS, SCHEDULER_*) сюда не
 * входят — они не идентифицируют сессию.
 */
export function isSessionScopedEnvName(name: string): boolean {
  return /^OPENCODE_SESSION(?:_ID)?$/i.test(name) || /^OPENCODE_SESSION_/i.test(name);
}

/**
 * Нормализация режима сессии. undefined → "new".
 * Возвращает undefined для мусора, чтобы вызывающий мог решить, падать или нет.
 */
export function normalizeSessionMode(value: unknown): SessionMode | undefined {
  if (value === undefined || value === null) return "new";
  if (value === "new" || value === "reuse" || value === "last") return value;
  return undefined;
}

/** Аргументы для `opencode run` в зависимости от режима. */
export function buildSessionArgs(mode: SessionMode, sessionId?: string): string[] {
  switch (mode) {
    case "reuse":
      return sessionId && isValidSessionId(sessionId) ? ["--session", sessionId] : [];
    case "last":
      return ["--continue"];
    default:
      return [];
  }
}

/** Признак того, что сессию пора ротировать после N запусков. */
export function shouldRotateSession(runCount: number, maxRuns: number): boolean {
  return maxRuns > 0 && runCount >= maxRuns;
}

/**
 * Счётчик запусков сессии при сохранении определения задачи.
 *
 * Редактирование не должно обнулять прогресс к sessionMaxRuns, если сессия
 * осталась прежней. При смене режима или id сессии счётчик начинается заново.
 */
export function preservedSessionRunCount(
  previous:
    | { session?: SessionMode; sessionId?: string; sessionRunCount?: number }
    | undefined,
  session: SessionMode,
  sessionId: string | undefined,
): number {
  if (!previous) return 0;
  if (previous.session !== session || previous.sessionId !== sessionId) return 0;
  return previous.sessionRunCount ?? 0;
}

/** Путь к sidecar-файлу с актуальным id сессии задачи. */
export function sessionStatePath(taskName: string): string {
  return path.join(WRAPPER_DIR, `${sanitizeName(taskName)}.session`);
}

/**
 * Записывает актуальный id сессии в sidecar-файл, который обёртка читает
 * непосредственно перед запуском opencode. `undefined` удаляет файл.
 * Никогда не бросает.
 */
export async function writeSessionStateFile(
  taskName: string,
  sessionId: string | undefined,
): Promise<void> {
  try {
    const file = sessionStatePath(taskName);
    await fs.mkdir(WRAPPER_DIR, { recursive: true });
    if (sessionId) {
      await fs.writeFile(file, `${sessionId}\n`, "utf8");
    } else {
      await fs.unlink(file).catch(() => undefined);
    }
  } catch (error) {
    console.warn(
      `[session] Не удалось обновить файл сессии задачи "${taskName}":`,
      error,
    );
  }
}

/**
 * Best-effort ротация переиспользуемой сессии после завершения запуска.
 * Удаляет сессию через opencode CLI, генерирует новый id, обновляет
 * определение задачи и sidecar-файл обёртки. Никогда не бросает — сбой
 * ротации не должен ломать историю запуска.
 */
export async function rotateSessionIfNeeded(taskName: string): Promise<void> {
  try {
    const def = getTask(taskName);
    if (def?.session !== "reuse") return;

    const maxRuns = def.sessionMaxRuns ?? 0;
    const count = (def.sessionRunCount ?? 0) + 1;

    if (shouldRotateSession(count, maxRuns)) {
      const oldSessionId = def.sessionId;
      const hasOldSession = Boolean(oldSessionId && isValidSessionId(oldSessionId));
      let deleteError: string | undefined;

      if (hasOldSession && oldSessionId) {
        // На Windows `opencode` — это `opencode.cmd`, который Node не запускает
        // напрямую через execFile (ENOENT/EINVAL). Общий модуль сам выбирает
        // cmd.exe на Windows, поэтому удаление действительно выполняется.
        const result = await runOpencode(["session", "delete", oldSessionId]);
        if (!result.ok) {
          deleteError = result.error ?? "неизвестная ошибка";
          console.warn(
            `[session] Не удалось удалить сессию ${oldSessionId} задачи "${taskName}": ${deleteError}`,
          );
        }
      }

      const rotationNote = !hasOldSession
        ? "старой сессии не было"
        : deleteError
          ? `старую сессию удалить не удалось (${deleteError})`
          : "сессия удалена";

      const newSessionId = generateSessionId();
      saveTask({
        ...def,
        sessionId: newSessionId,
        sessionRunCount: 0,
      });
      await writeSessionStateFile(taskName, newSessionId);
      appendStructuredLog({
        event: "session.rotated",
        task: taskName,
        reason: `maxRuns=${maxRuns} достигнут; ${rotationNote}, создана новая, счётчик сброшен`,
      });
    } else {
      saveTask({ ...def, sessionRunCount: count });
    }
  } catch (error) {
    console.warn(`[session] Ротация сессии задачи "${taskName}" не выполнена:`, error);
  }
}
