/**
 * ST-50.1: чистая логика формы runner для GUI.
 *
 * Модуль не зависит от Solid и Node — его можно покрывать тестами и
 * использовать и в дашборде, и в других клиентах. Серверная нормализация
 * остаётся в src/core/runner.ts (normalizeRunnerConfig/resolveRunner):
 * здесь только то, что нужно форме, чтобы собрать payload и честно
 * предупредить о fail-closed для явного docker/ssh (ST-50.2, ST-118.3).
 */

export type RunnerFormKind = "local" | "docker" | "ssh";

/** Значения полей формы. Пустые строки трактуются как «не задано». */
export interface RunnerFormValue {
  kind?: RunnerFormKind | null;
  image?: string | null;
  host?: string | null;
  user?: string | null;
  optOut?: boolean | null;
}

/** Payload для RPC create_task/update_task (EX-1.1). */
export interface RunnerPayload {
  kind?: RunnerFormKind;
  image?: string;
  host?: string;
  user?: string;
  optOut?: boolean;
}

/**
 * Причина, по которой явный docker/ssh не сможет запустить задачу.
 * `null` — конфигурация полная (или local, которому ничего не нужно).
 */
export type RunnerFormIssue = "docker-image-missing" | "ssh-host-missing" | "opt-out" | null;

function clean(value: string | null | undefined): string | undefined {
  const trimmed = (value ?? "").trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Собирает payload runner из формы.
 *
 * Возвращает `null`, когда выбран обычный local без opt-out: это значение
 * очищает runner в update_task и не создаёт лишнего объекта в create_task.
 */
export function buildRunnerPayload(value: RunnerFormValue): RunnerPayload | null {
  const kind: RunnerFormKind = value.kind ?? "local";
  const image = clean(value.image);
  const host = clean(value.host);
  const user = clean(value.user);
  const optOut = value.optOut === true;

  if (kind === "local" && !optOut) return null;

  // Шлём только поля, относящиеся к выбранному транспорту: скрытые input
  // не должны протекать в payload (docker не использует host/user, ssh — image).
  return {
    kind,
    ...(kind === "docker" && image ? { image } : {}),
    ...(kind === "ssh" && host ? { host } : {}),
    ...(kind === "ssh" && user ? { user } : {}),
    ...(optOut ? { optOut: true } : {}),
  };
}

/** Первая причина, по которой явный docker/ssh не запустится. */
export function runnerFormIssue(value: RunnerFormValue): RunnerFormIssue {
  if (value.optOut === true) return "opt-out";
  const kind = value.kind ?? "local";
  if (kind === "docker" && !clean(value.image)) return "docker-image-missing";
  if (kind === "ssh" && !clean(value.host)) return "ssh-host-missing";
  return null;
}

/**
 * Показывать ли подсказку о неполной конфигурации runner. Для local без
 * opt-out подсказка не нужна: это штатный режим, а не ошибка.
 */
export function shouldShowRunnerIssue(value: RunnerFormValue): boolean {
  return runnerFormIssue(value) !== null;
}
