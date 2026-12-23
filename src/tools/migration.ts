/**
 * SCOPE-4: таблица миграции инструментов 0.1.5 → целевой реестр (13 инструментов).
 *
 * Старые имена не регистрируются как вечные алиасы; вызовremoved-инструмента
 * обязан объяснять, чем его заменить, а не выглядеть как случайная поломка.
 */
export const TOOL_MIGRATIONS: Readonly<Record<string, { readonly replacement: string | null; readonly note: string }>> =
  Object.freeze({
    get_history: { replacement: "get_run", note: "переименован: история и детали одного прогона" },
    get_task_logs: { replacement: "list_runs", note: "переименован: список прогонов и хвост лога" },
    get_metrics: { replacement: "get_usage", note: "объединён в get_usage (метрики + аналитика)" },
    get_analytics: { replacement: "get_usage", note: "объединён в get_usage (метрики + аналитика)" },
    self_analysis: { replacement: "get_usage", note: "заменён лёгким отчётом get_usage" },
    schedule_task: { replacement: "run_task_now", note: "OS-планировщик удалён; ad-hoc запуск миссии" },
    schedule_advanced: { replacement: "pipeline_apply", note: "OS-планировщик удалён; pipeline-as-code" },
    list_tasks: { replacement: "get_run", note: "задачи заменены прогонами/делегированиями" },
    update_task: { replacement: null, note: "удалён вместе с OS-планировщиком" },
    update_advanced: { replacement: null, note: "удалён вместе с OS-планировщиком" },
    delete_task: { replacement: null, note: "удалён вместе с OS-планировщиком" },
    pause_task: { replacement: null, note: "удалён вместе с OS-планировщиком" },
    resume_task: { replacement: null, note: "удалён вместе с OS-планировщиком" },
    emit_event: { replacement: null, note: "event-driven триггеры удалены" },
    backup_db: { replacement: null, note: "удалено; БД остаётся аддитивной" },
    restore_db: { replacement: null, note: "удалено; БД остаётся аддитивной" },
    cleanup_history: { replacement: null, note: "удалено" },
    get_audit_log: { replacement: null, note: "удалено" },
    get_dashboard_info: { replacement: null, note: "дашборд/RPC удалены в SCOPE-3" },
    manage_settings: { replacement: "manage_routing", note: "настройки маршрутизации через manage_routing" },
    manage_templates: { replacement: null, note: "шаблоны удалены в SCOPE-3" },
    manage_profiles: { replacement: "manage_workspaces", note: "профили заменены workspaces" },
    transfer_tasks: { replacement: null, note: "перенос задач удалён" },
    send_notification: { replacement: null, note: "уведомления удалены в SCOPE-3" },
    list_approvals: { replacement: null, note: "панель одобрений удалена в SCOPE-3" },
    decide_approval: { replacement: null, note: "панель одобрений удалена в SCOPE-3" },
    report_bug: { replacement: null, note: "удалено в SCOPE-3" },
    pipeline_export: { replacement: null, note: "экспорт pipeline удалён" },
  });

/** Человекочитаемое указание миграции для неизвестного имени инструмента. */
export function migrationHint(name: string): string | null {
  const entry = TOOL_MIGRATIONS[name];
  if (!entry) return null;
  const where = entry.replacement ? `Use '${entry.replacement}' instead` : "No direct replacement";
  return `Tool '${name}' was removed in SCOPE-4 (${entry.note}). ${where}. See CHANGELOG.md migration table.`;
}
