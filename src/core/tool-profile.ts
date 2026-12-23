/**
 * T-1/T-3: профили поверхности инструментов.
 *
 * Реестр остаётся полным (37 инструментов) в исходнике и в `all`-профиле,
 * но в главном агенте по умолчанию регистрируется только ядро: это снижает
 * плату за статические схемы на каждый запрос. Профиль читается из окружения
 * один раз на сборку реестра, поэтому его наследуют оба адаптера (V1/V2) и
 * любые будущие адаптеры (MCP/dsh), если они используют `createToolSpecs`.
 */

export type ToolProfile = "core" | "admin" | "all";

export const TOOL_PROFILE_ENV = "AGENT_STEWARD_TOOL_PROFILE";

/** SCOPE-2 (2026-12-22): ядро верифицированного делегирования — ad-hoc запуск,
 * просмотр прогонов, валидация/применение pipeline, матрица, workspace,
 * роутинг, Local Lab и секреты. `get_dashboard_info` остаётся в core только
 * временно (до SCOPE-4): его handler несёт подсказку профиля (QA-HYB-10).
 * Планировщик/триггеры и периферия переехали в ADMIN_EXTRA (legacy). */
export const CORE_TOOL_NAMES = [
  "run_task_now",
  "get_run",
  "list_runs",
  "dry_run",
  "pipeline_validate",
  "pipeline_apply",
  "matrix_control",
  "manage_workspaces",
  "manage_routing",
  "manage_local_ai",
  "manage_secrets",
  "get_usage",
  "list_executors",
] as const;

/** SCOPE-4: legacy-профиль упразднён — весь реестр состоит из ядра (13 инструментов). */
export const ADMIN_EXTRA_TOOL_NAMES = [] as const;

/** Неизвестное/пустое значение безопасно даёт самый дешёвый профиль. */
export function resolveToolProfile(env: NodeJS.ProcessEnv = process.env): ToolProfile {
  const raw = String(env[TOOL_PROFILE_ENV] ?? "")
    .trim()
    .toLowerCase();
  return raw === "admin" || raw === "all" ? raw : "core";
}

/**
 * QA-HYB-10: подсказка для ответа `get_dashboard_info`, когда активный
 * профиль не `all`. Без неё вызов `get_analytics`/`get_metrics` в core/admin
 * выглядит как «инструмент сломан» (хост отвечает unknown tool), хотя это
 * ожидаемая фильтрация реестра. `null` для `all` — объяснять нечего.
 */
export function toolProfileHint(_profile: ToolProfile): string | null {
  // SCOPE-4: legacy-профили упразднены; подсказку о миграции даёт migrationHint().
  return null;
}

/** Пустой набор означает «без фильтрации» (профиль `all`). */
export function profileToolNames(profile: ToolProfile): ReadonlySet<string> {
  if (profile === "all") return new Set<string>();
  return new Set<string>(profile === "admin" ? [...CORE_TOOL_NAMES, ...ADMIN_EXTRA_TOOL_NAMES] : CORE_TOOL_NAMES);
}

export function filterToolSpecsByProfile<T extends { name: string }>(
  specs: readonly T[],
  env: NodeJS.ProcessEnv = process.env,
): T[] {
  const profile = resolveToolProfile(env);
  if (profile === "all") return [...specs];
  const allowed = profileToolNames(profile);
  const filtered = specs.filter((spec) => allowed.has(spec.name));
  console.log(`[tool-profile] ${profile}: ${filtered.length}/${specs.length} tools`);
  return filtered;
}
