import { loadSettings } from "../settings.js";
import { sanitizeName } from "../types.js";
import { t } from "../i18n.js";
import { isLocalModelRef } from "./local-progress.js";
import {
  capTaskClassForProfile,
  inferTaskClassFromTools,
  normalizeLocalTaskClass,
  profileRefusal,
  resolveModelProfile,
  type LocalTaskClass,
} from "./model-profile.js";
import { readWrapperTemplateStamp, WRAPPER_TEMPLATE_ID } from "./ps-wrapper.js";
import { resolveTaskToolPolicy } from "./tool-call-guard.js";

export interface ModelToolClassWarningInput {
  model?: string | null;
  allowedTools?: readonly string[] | null;
  deniedTools?: readonly string[] | null;
  /** TI-1: явный класс задачи; перекрывает вывод из allowedTools и не капится. */
  taskClass?: LocalTaskClass;
  /**
   * CR-26: путь отчёта делегирования в cwd задачи (resolveDelegationReportPath).
   * Без него политика считается консультативно и triage+write выглядит
   * запрещённым, хотя в рантайме write открыт на файл отчёта (CR-8).
   */
  delegationReportPath?: string;
  /** CR-26: задан ли filesCreate (гейт артефакта) — для подсказки по контракту. */
  artifactExpected?: boolean;
}

/**
 * ST-141.2: паритет schedule/update с dry_run. Раньше задача с локальной
 * моделью и `allowedTools` вне классов её профиля создавалась молча
 * (`warnings=[]`), а несоответствие всплывало только в `dry_run` как
 * `invalid` (ST-129.10) и срезка инструментов (ST-129.12). Та же тройка
 * `inferTaskClassFromTools` + `profileRefusal` + `resolveTaskToolPolicy`,
 * что и в `resolveDryRunLocalVerdict`, но синхронно и без preflight.
 * QA-HYB-15: выведенный класс при запуске снизится под профиль до preflight,
 * поэтому отказ ST-129.10 здесь честен только для неснижаемых классов.
 * Облачные модели не предупреждаем: профиль для них не применяется.
 */
export function modelToolClassWarnings(input: ModelToolClassWarningInput): string[] {
  if (!isLocalModelRef(input.model)) return [];
  const allowedTools = input.allowedTools ? [...input.allowedTools] : undefined;
  // TI-1: явный класс не снижается cap'ом (QA-HYB-15) — отказ честен напрямую.
  const explicitTaskClass = normalizeLocalTaskClass(input.taskClass);
  const taskClass = explicitTaskClass ?? inferTaskClassFromTools(allowedTools);
  const profile = resolveModelProfile(input.model);
  const warnings: string[] = [];
  const refusal = profileRefusal(profile, explicitTaskClass ? taskClass : capTaskClassForProfile(profile, taskClass));
  if (refusal) {
    warnings.push(
      `ST-141.2: ${refusal} Задача будет недопустима при запуске (паритет с dry_run, ST-129.10); ` +
        "сузьте allowedTools до поддержанных классов или выберите другую модель.",
    );
  }
  const policy = resolveTaskToolPolicy({
    taskClass,
    explicitTaskClass: explicitTaskClass !== undefined,
    model: input.model ?? undefined,
    allowedTools,
    deniedTools: input.deniedTools ? [...input.deniedTools] : undefined,
    // CR-26: без пути отчёта triage+write выглядел запрещённым — паритет с рантаймом (CR-8).
    delegationReportPath: input.delegationReportPath,
  });
  if (policy.capped) {
    warnings.push(
      `ST-141.2: ${policy.reason} (ST-129.12); при запуске инструменты будут снижены до пресета ${policy.preset}.`,
    );
  }
  // CR-26: контракт triage+write — write открыт только на файл отчёта (CR-8);
  // без filesCreate гейт артефакта не сработает и отчёт теряется в stdout.
  if (
    policy.preset === "triage" &&
    policy.allowed.some((t) => t.toLowerCase() === "write") &&
    // Только явное false: undefined = вызывающий не знает (update_task не принимает filesCreate).
    input.artifactExpected === false
  ) {
    warnings.push(
      "CR-26: triage-задача с write на файл отчёта делегирования, но filesCreate не задан: " +
        "гейт артефакта не сработает, отчёт может остаться только в stdout. " +
        "Задайте filesCreate с путём отчёта (и queryGate на него), если нужен файл.",
    );
  }
  return warnings;
}

/**
 * ST-128.7/ST-128.9: предупреждения, которые пользователь должен увидеть сразу
 * после schedule_task/update_task, а не только в момент запуска:
 * - worktree:false при maxConcurrent>1 конфликтует с PL-106;
 * - sidecar-отпечаток .cmd показывает, что обёртка собрана другим шаблоном.
 */
export async function taskCreationWarnings(
  name: string,
  worktree: boolean | undefined,
  modelTools?: ModelToolClassWarningInput,
): Promise<string[]> {
  const warnings: string[] = [];
  if (modelTools) warnings.push(...modelToolClassWarnings(modelTools));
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
