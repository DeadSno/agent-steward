import { loadSettings } from "../settings.js";
import { sanitizeName } from "../types.js";
import { t } from "../i18n.js";
import { readWrapperTemplateStamp, WRAPPER_TEMPLATE_ID } from "./ps-wrapper.js";

/**
 * ST-128.7/ST-128.9: предупреждения, которые пользователь должен увидеть сразу
 * после schedule_task/update_task, а не только в момент запуска:
 * - worktree:false при maxConcurrent>1 конфликтует с PL-106;
 * - sidecar-отпечаток .cmd показывает, что обёртка собрана другим шаблоном.
 */
export async function taskCreationWarnings(name: string, worktree: boolean | undefined): Promise<string[]> {
  const warnings: string[] = [];
  if (worktree === false) {
    try {
      const max = (await loadSettings()).maxConcurrent;
      if (Number.isFinite(max) && max !== 1) {
        warnings.push(
          `PL-106: worktree:false сохранён при maxConcurrent=${max}. ` +
            "Одновременный запуск нескольких задач без изоляции будет отклонён в момент старта; " +
            "для параллели используйте worktree:true.",
        );
      }
    } catch {
      // Настройки недоступны — предупреждение не критично для создания задачи.
    }
  }
  try {
    const stamp = await readWrapperTemplateStamp(sanitizeName(name));
    if (stamp && stamp !== WRAPPER_TEMPLATE_ID) {
      warnings.push(
        `ST-128.9: wrapper задачи "${name}" собран старой версией шаблона ` +
          `(${stamp} != ${WRAPPER_TEMPLATE_ID}). Обновление задачи пересобрало .cmd; ` +
          "если ошибка сохраняется, перезапустите плагин, чтобы использовать актуальный dist.",
      );
    }
  } catch {
    // Сторожевой файл отсутствует до первого создания обёртки — это норма.
  }
  return warnings;
}

/**
 * ST-128.4: сырой EBUSY на логе не объясняет пользователю, что делать.
 * Возвращает понятную причину; для остальных ошибок — штатное сообщение.
 */
export function prepareFilesError(err: unknown, logFile: string, lockFile: string): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
    return (
      `ST-128.4: файл лога "${logFile}" занят другим процессом (${code}). ` +
      "Вероятно, предыдущий прогон ещё жив или его lock остался. " +
      `Проверьте get_task_logs и lock "${lockFile}"; при мёртвом owner завершите прогон и повторите создание.`
    );
  }
  return t("tool.error.prepareFiles", {
    error: err instanceof Error ? err.message : String(err),
  });
}
