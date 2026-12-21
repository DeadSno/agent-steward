/**
 * ST-88.1: pauseOrResumeTask вынесен из src/index.ts в доменный модуль core.
 * Поведение идентично прежней реализации; scheduler передаётся параметром
 * (инстанс в index.ts создаётся через getSchedulerBackend()).
 */
import { getTask, listMatrixClones, saveTask } from "../db/tasks-repo.js";
import { t } from "../i18n.js";
import type { TaskDefinition } from "../task-transfer.js";
import { computeTaskNextRun } from "./task-next-run.js";

/** Минимальный контракт планировщика для паузы/возобновления (структурный). */
export interface PauseResumeScheduler {
  pauseTask(name: string): Promise<void>;
  resumeTask(name: string): Promise<void>;
}

export async function pauseOrResumeTask(
  scheduler: PauseResumeScheduler,
  name: string,
  paused: boolean,
  until?: string,
): Promise<{
  success: boolean;
  message: string;
  affected: string[];
  warnings: string[];
  /** Спринт 27.5.2: состояние и ближайший запуск после мутации. */
  paused: boolean;
  nextRun: string | null;
  pausedUntil: string | null;
}> {
  const trimmed = name.trim();
  const definition = getTask(trimmed);
  if (!definition) {
    return {
      success: false,
      message: t("tool.error.taskNotFound", { name: trimmed }),
      affected: [],
      warnings: [],
      // QA-P3.8: в ошибке `paused` должен отражать реальное состояние,
      // а не запрошенное действие (иначе resume про несуществующей задаче
      // сообщает paused:false, а pause — paused:true).
      paused: false,
      nextRun: null,
      pausedUntil: null,
    };
  }

  // Пауза до даты (Спринт 19): проверяем ISO-момент до каких-либо изменений.
  let pausedUntil: string | undefined;
  if (paused && until?.trim()) {
    const parsed = Date.parse(until.trim());
    if (Number.isNaN(parsed)) {
      return {
        success: false,
        message: t("tool.error.pauseDateInvalid", { name: trimmed, until }),
        affected: [],
        warnings: [],
        paused: definition.paused ?? false,
        nextRun: null,
        pausedUntil: definition.pausedUntil ?? null,
      };
    }
    if (parsed <= Date.now()) {
      return {
        success: false,
        message: t("tool.error.pauseDatePast", { name: trimmed }),
        affected: [],
        warnings: [],
        paused: definition.paused ?? false,
        nextRun: null,
        pausedUntil: definition.pausedUntil ?? null,
      };
    }
    pausedUntil = new Date(parsed).toISOString();
  }

  const targets = definition.matrix ? listMatrixClones(trimmed).map((clone) => clone.name) : [trimmed];
  if (targets.length === 0 && definition.matrix) {
    return {
      success: false,
      message: t("tool.error.matrixNoClones", { name: trimmed }),
      affected: [],
      warnings: [],
      paused: definition.paused ?? false,
      nextRun: null,
      pausedUntil: definition.pausedUntil ?? null,
    };
  }

  const affected: string[] = [];
  const warnings: string[] = [];
  for (const target of targets) {
    try {
      if (paused) {
        await scheduler.pauseTask(target);
      } else {
        await scheduler.resumeTask(target);
      }
      affected.push(target);
    } catch (err) {
      warnings.push(`${target}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Фиксируем (или снимаем) паузу в определении задачи. У матрицы
  // родитель хранит pausedUntil за всех клонов — их включает авто-resume.
  // Спринт 27.5.8: бессрочная пауза тоже сохраняется в определении, иначе
  // update_task пересоздаёт задачу включённой и пауза теряется.
  const definitionUpdates: Partial<TaskDefinition> | undefined = paused
    ? { paused: true, ...(pausedUntil ? { pausedUntil } : {}) }
    : definition.paused || definition.pausedUntil
      ? { paused: false, pausedUntil: undefined }
      : undefined;
  if (definitionUpdates && affected.length > 0) {
    try {
      saveTask({ ...definition, ...definitionUpdates });
    } catch (err) {
      warnings.push(
        t("tool.task.autosave", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  const untilText = pausedUntil ? t("tool.task.until", { date: new Date(pausedUntil).toLocaleString() }) : "";
  const verb = paused ? t("tool.task.paused") : t("tool.task.resumed");
  const message = definition.matrix
    ? t("tool.task.matrixPaused", {
        name: trimmed,
        verb,
        until: untilText,
        affected: affected.length,
        total: targets.length,
      }) + (warnings.length > 0 ? t("tool.task.matrixPauseErrors", { warnings: warnings.join("; ") }) : "")
    : t("tool.task.pausedText", {
        name: trimmed,
        verb,
        until: untilText,
      }) + (warnings.length > 0 ? t("tool.task.pauseError", { warnings: warnings.join("; ") }) : "");

  // Спринт 27.5.2: состояние и ближайший запуск считаем из определения —
  // schtasks после /change (особенно /enable) отдаёт nextRunTime с задержкой.
  const effectivePausedUntil = paused ? (pausedUntil ?? definition.pausedUntil ?? null) : null;
  const after = definitionUpdates
    ? { ...definition, ...definitionUpdates }
    : { ...definition, paused: false, pausedUntil: undefined };
  const nextRun = paused ? null : computeTaskNextRun(after);

  return {
    success: warnings.length === 0,
    message,
    affected,
    warnings,
    paused,
    nextRun,
    pausedUntil: effectivePausedUntil,
  };
}
