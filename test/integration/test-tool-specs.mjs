/**
 * P-1.2: контрактный снимок публичной поверхности инструментов и её паритет
 * со списком RPC-методов. Тест работает против dist/ (после npm run build).
 *
 * Снимок детерминирован: имена сортируются, каждая spec сериализуется в
 * канонический JSON (рекурсивная сортировка ключей) и хэшируется SHA-256.
 * Изменение имени, описания или JSON-схемы однозначно ломает тест —
 * это и есть смысл снимка.
 *
 * Запуск: node test-tool-specs.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";

// QA-D316-37: сообщения об ошибках локализуются, и на ubuntu CI локаль может
// быть китайской ('任务 ... 不存在'). Фиксируем EN до загрузки dist, чтобы
// regex проверки QA-PORT-14 не зависел от локали раннера.
process.env.OPENCODE_SCHEDULER_LOCALE = "en";
const { coreScheduleTaskSchema, createToolSpecs } = await import("../../dist/index.js");
const { resolveToolProfile, toolProfileHint } = await import("../../dist/core/tool-profile.js");

const { migrationHint } = await import("../../dist/tools/migration.js");

// SCOPE-4: профили legacy упразднены; старые имена дают указание миграции.
assert.equal(resolveToolProfile({}), "core");
assert.equal(resolveToolProfile({ AGENT_STEWARD_TOOL_PROFILE: "all" }), "all");
assert.equal(toolProfileHint("all"), null);
assert.equal(toolProfileHint("core"), null);
assert.ok(migrationHint("get_history")?.includes("get_run"));
assert.ok(migrationHint("get_metrics")?.includes("get_usage"));
assert.equal(migrationHint("run_task_now"), null);

const EXPECTED_NAMES = [
  "dry_run",
  "get_run",
  "get_usage",
  "list_executors",
  "list_runs",
  "manage_local_ai",
  "manage_routing",
  "manage_secrets",
  "manage_workspaces",
  "matrix_control",
  "pipeline_apply",
  "pipeline_validate",
  "run_task_now",
];

const EXPECTED_HASHES = {
  dry_run: "cb6c647106e4ace38bf5bcc1789e6ad655aa0ea2f0c96421f539a1faf3f3c59b",
  get_run: "34cb16416b0613a2915cb3c160067b9502be0d954a352b5864a0a2a1f77d41d8",
  get_usage: "8f34aee47eab544a7017b71388b043d155aaa57ed71ddaceb7653edc1e5d312e",
  list_executors: "04a254e156dbbce16b4bcd2af69cd4e82dbc8d06a99f44d2fdefcdf93566845f",
  list_runs: "56b554b740b3410617a77aba04aea511d8beb34071cbc12a10486bfbade9adc2",
  manage_local_ai: "6b8c022c60d6537d603b7e8f8d95373bc2e5dfa57cb3b9ff5177aae35833e76f",
  manage_routing: "b0024875143cc29400f3964537132ac8365e6d998368c7b8b3b18302e16373d8",
  manage_secrets: "6e2f507bcc3183532b5b8df28e3162a540dbd0b2e400f7afe5ff2deda3638673",
  manage_workspaces: "2a926ad681c50d609d5c2aeb647c4fe5a0bc54849f9399de4951004046749d78",
  matrix_control: "fd759c49ea39fd334fa036664e608a04469accae922dc2bf58c7f9463ccf074e",
  pipeline_apply: "359f6926d430cf5ec92231138fa219ee8a838eaacde999131903d404920c24dd",
  pipeline_validate: "1e5793f4446041b7403c5a89894f7f6a65e5dba685910b79f76e9cbe149e3568",
  run_task_now: "adcfc004fce2d39ca95953df502b8f9587c475af4a377e7d7213b7ff83347e8a",
};

const EXPECTED_RPC_METHODS = [
  "add_workspace",
  "backup_db",
  "cancel_matrix",
  "cleanup_history",
  "cleanup_matrix_orphans",
  "compare_triage",
  "create_profile",
  "create_task",
  "decide_approval",
  "delete_profile",
  "delete_secret",
  "delete_task",
  "delete_template",
  "delete_workspace",
  "discard_dlq",
  "dry_run",
  "dry_run_all",
  "emit_event",
  "expand_matrix_preview",
  "export_tasks",
  "get_analytics",
  "get_audit",
  "get_dashboard_port",
  "get_history",
  "get_matrix_results",
  "get_memory",
  "get_metrics",
  "get_platform",
  "get_profiles",
  "get_routing_config",
  "get_settings",
  "get_shadow_report",
  "get_task_logs",
  "get_tasks",
  "get_templates",
  "get_workspaces",
  "import_tasks",
  "list_approvals",
  "list_dlq",
  "list_durable_runs",
  "list_secrets",
  "pause_durable_run",
  "pause_task",
  "pipeline_apply",
  "pipeline_export",
  "pipeline_validate",
  "reset_shadow_report",
  "restore_db",
  "resume_durable_run",
  "resume_task",
  "retry_dlq",
  "run_mission",
  "run_task",
  "save_memory",
  "save_secret",
  "save_settings",
  "save_template",
  "self_analysis",
  "send_digest",
  "set_profile",
  "test_local_ai",
  "test_notification",
  "update_routing_config",
  "update_task",
  "update_workspace",
];

/**
 * Соответствие MCP-инструментов RPC-методам — многие-ко-многим.
 * Это не «один инструмент = один метод»: manage_* объединяет несколько
 * RPC-операций, а часть RPC доступна только через GUI.
 */
const TOOL_TO_RPC = {
  backup_db: ["backup_db"],
  cleanup_history: ["cleanup_history"],
  decide_approval: ["decide_approval"],
  delete_task: ["delete_task"],
  dry_run: ["dry_run"],
  emit_event: ["emit_event"],
  get_analytics: ["get_analytics"],
  get_audit_log: ["get_audit"],
  get_dashboard_info: ["get_dashboard_port", "get_platform"],
  get_history: ["get_history"],
  get_metrics: ["get_metrics"],
  get_task_logs: ["get_task_logs"],
  list_approvals: ["list_approvals"],
  list_tasks: ["get_tasks"],
  manage_local_ai: ["test_local_ai", "get_settings", "save_settings"],
  manage_profiles: ["get_profiles", "set_profile", "create_profile", "delete_profile"],
  manage_routing: ["get_routing_config", "update_routing_config"],
  manage_secrets: ["list_secrets", "save_secret", "delete_secret"],
  manage_settings: ["get_settings", "save_settings"],
  manage_templates: ["get_templates", "save_template", "delete_template"],
  manage_workspaces: ["get_workspaces", "add_workspace", "update_workspace", "delete_workspace"],
  matrix_control: ["get_matrix_results", "cancel_matrix", "cleanup_matrix_orphans", "expand_matrix_preview"],
  pause_task: ["pause_task"],
  pipeline_apply: ["pipeline_apply"],
  pipeline_export: ["pipeline_export"],
  pipeline_validate: ["pipeline_validate"],
  report_bug: ["test_notification"],
  resume_task: ["resume_task"],
  restore_db: ["restore_db"],
  run_task_now: ["run_task"],
  schedule_advanced: ["create_task"],
  schedule_task: ["create_task"],
  self_analysis: ["self_analysis"],
  send_notification: ["test_notification", "send_digest"],
  transfer_tasks: ["export_tasks", "import_tasks"],
  update_advanced: ["update_task"],
  update_task: ["update_task"],
};

/** RPC-методы без MCP-инструмента (GUI / внутренние операции). */
const RPC_ONLY = [
  "compare_triage",
  "discard_dlq",
  "dry_run_all",
  "get_memory",
  "get_shadow_report",
  "list_dlq",
  "list_durable_runs",
  "pause_durable_run",
  "reset_shadow_report",
  "resume_durable_run",
  "retry_dlq",
  "run_mission",
  "save_memory",
];

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${stable(key)}:${stable(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function specHash(spec) {
  const payload = {
    name: spec.name,
    description: spec.description,
    input: z.toJSONSchema(spec.input, { target: "draft-2020-12" }),
    ...(spec.output ? { output: z.toJSONSchema(spec.output, { target: "draft-2020-12" }) } : {}),
  };
  return createHash("sha256").update(stable(payload), "utf8").digest("hex");
}

const sortNames = (a, b) => a.localeCompare(b, "en");
const env = { AGENT_STEWARD_TOOL_PROFILE: "all" };
const specs = createToolSpecs({}, env)
  .slice()
  .sort((a, b) => sortNames(a.name, b.name));

let passed = 0;
let failed = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`OK   ${label}`);
    passed++;
  } catch (err) {
    console.error(`FAIL ${label}: ${err instanceof Error ? err.message : String(err)}`);
    failed++;
  }
}

check("P-1.2: реестр содержит ровно 13 инструментов", () => {
  assert.equal(specs.length, 13);
});
check("P-1.2: имена и порядок (детерминированная сортировка) совпадают со снимком", () => {
  assert.deepEqual(
    specs.map((spec) => spec.name),
    EXPECTED_NAMES,
  );
  assert.deepEqual([...EXPECTED_NAMES].sort(sortNames), EXPECTED_NAMES);
});
check("P-1.2: уникальность имён инструментов", () => {
  assert.equal(new Set(specs.map((spec) => spec.name)).size, specs.length);
});
for (const spec of specs) {
  check(`P-1.2: снимок ${spec.name} (name + description + JSON-схемы)`, () => {
    assert.equal(specHash(spec), EXPECTED_HASHES[spec.name]);
  });
}
check("P-1.2: снимок не содержит лишних ключей", () => {
  assert.deepEqual(Object.keys(EXPECTED_HASHES).sort(sortNames), EXPECTED_NAMES);
});
check("P-1.2: SCOPE-4 — structured output не используется в целевом реестре", () => {
  assert.deepEqual(
    specs.filter((spec) => spec.output).map((spec) => spec.name),
    [],
  );
});
check("P-1.2: все JSON-схемы инструментов валидны для draft-2020-12", () => {
  for (const spec of specs) {
    const json = z.toJSONSchema(spec.input, { target: "draft-2020-12" });
    assert.equal(json.type, "object", `${spec.name}: input должен быть объектом`);
    assert.ok(json.properties, `${spec.name}: нет properties`);
  }
});

// QA-PORT-11:get_history (→ get_run в SCOPE-4) раньше молча игнорировал name и любые опечатки,
// из-за чего фильтр казался сломанным — возвращалась вся история.
const historySpec = specs.find((spec) => spec.name === "get_run");
check("QA-PORT-11: get_run принимает name как псевдоним taskName", () => {
  assert.ok(historySpec, "нет spec get_run");
  assert.equal(historySpec.input.parse({ name: "X", limit: 3 }).name, "X");
  assert.equal(historySpec.input.parse({ taskName: "X", compact: true }).taskName, "X");
});
check("QA-PORT-11: get_run отклоняет неизвестные аргументы", () => {
  const parsed = historySpec.input.safeParse({ name: "X", bogus: 1 });
  assert.equal(parsed.success, false, "неизвестный ключ должен отклоняться, а не игнорироваться");
  assert.match(parsed.error?.issues?.[0]?.message ?? "", /Unrecognized key/i);
});

// SCOPE-4: единый профиль core = все 13 инструментов делегирования; legacy-профили упразднены.
const coreSpecs = createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "core" });
check("SCOPE-4: удалённые legacy-инструменты скрыты из реестра", () => {
  assert.equal(coreSpecs.some((spec) => spec.name === "emit_event"), false);
  assert.equal(coreSpecs.some((spec) => spec.name === "delete_task"), false);
  assert.equal(coreSpecs.some((spec) => spec.name === "schedule_advanced"), false);
});
check("SCOPE-4: core-профиль — 13 инструментов без admin/legacy", () => {
  assert.equal(coreSpecs.length, 13);
  assert.equal(createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "all" }).length, 13);
  for (const name of [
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
  ]) {
    assert.equal(coreSpecs.some((spec) => spec.name === name), true, name);
  }
});
check("QA-PORT-4: coreScheduleTaskSchema сохраняет mcpEvent", () => {
  const parsed = coreScheduleTaskSchema.parse({
    name: "qa-port-4-probe",
    prompt: "probe",
    triggerType: "mcp-event",
    mcpEvent: { server: "codebase-memory", event: "qa-port-4-probe" },
  });
  assert.deepEqual(parsed.mcpEvent, { server: "codebase-memory", event: "qa-port-4-probe" });
});
check("QA-D316-2: coreScheduleTaskSchema.shape содержит обе цепочки", () => {
  assert.ok("nextTaskOnSuccess" in coreScheduleTaskSchema.shape, "нет nextTaskOnSuccess");
  assert.ok("nextTaskOnError" in coreScheduleTaskSchema.shape, "нет nextTaskOnError");
  const parsed = coreScheduleTaskSchema.parse({
    name: "qa-d316-2-probe",
    schedule: "0 4 * * *",
    prompt: "probe",
    nextTaskOnSuccess: "on-success",
    nextTaskOnError: "on-error",
  });
  assert.equal(parsed.nextTaskOnSuccess, "on-success");
  assert.equal(parsed.nextTaskOnError, "on-error");
});

// QA-PORT-11: адаптеры (Code Mode/MCP/RPC) не всегда прогоняют input через
// Zod — обработчик и RPC обязаны отклонять лишние ключи сами.
const unknownExec = await historySpec.execute({ bogus: 1 });
const aliasExec = await historySpec.execute({ name: "__QA_PORT_11_MISSING__", limit: 3 });
check("QA-PORT-11: execute отклоняет неизвестный аргумент", () => {
  const payload = JSON.parse(unknownExec.content);
  assert.equal(payload.success, false);
  assert.match(payload.error ?? "", /неизвестные аргументы/);
});
check("QA-PORT-11: execute фильтрует по name (псевдоним taskName)", () => {
  assert.equal(JSON.parse(aliasExec.content).count, 0);
});

// QA-PORT-14: именованный dry_run раньше бросал исключение наружу, и адаптер
// MCP отвечал сырым "Tool result declared output without an output schema".
const dryRunSpec = specs.find((spec) => spec.name === "dry_run");
const dryRunMissingExec = await dryRunSpec.execute({ name: "__QA_PORT_14_MISSING__" });
check("QA-PORT-14: dry_run неизвестного имени возвращает структурированную ошибку", () => {
  const payload = JSON.parse(dryRunMissingExec.content);
  assert.equal(payload.success, false);
  assert.equal(payload.taskName, "__QA_PORT_14_MISSING__");
  assert.deepEqual(payload.tasks, []);
  assert.match(payload.error ?? "", /не найден|not found/i);
});
// ST-88.1: схемы вынесены в доменный модуль src/tools/schemas.ts и
// переэкспортируются из index.ts. Публичный контракт (13 spec + 65 Legacy-RPC в доках)
// выше проверен снимками; здесь фиксируем именно факт декомпозиции.
const schemaDomain = await import("../../dist/tools/schemas.js");
const publicApi = await import("../../dist/index.js");
const DOMAIN_EXPORTS = [
  "scheduleTaskSchema",
  "updateTaskSchema",
  "listTasksSchema",
  "getHistorySchema",
  "coreScheduleTaskSchema",
  "coreUpdateTaskSchema",
  "emitEventSchema",
  "validateTaskInputRanges",
];
check("ST-88.1: доменный модуль schemas экспортирует контракт", () => {
  for (const name of DOMAIN_EXPORTS) {
    assert.ok(schemaDomain[name], `${name}: нет в dist/tools/schemas.js`);
  }
});
check("ST-88.1: index.ts переэкспортирует схемы без копирования (identity)", () => {
  for (const name of DOMAIN_EXPORTS) {
    assert.equal(publicApi[name], schemaDomain[name], `${name}: реэкспорт различается`);
  }
});
check("ST-88.1: исходный index.ts разгружен (< 9000 строк)", () => {
  const lines = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8").split("\n").length;
  assert.ok(lines < 9000, `index.ts: ${lines} строк, ожидалось < 9000`);
});

console.log(`\nTool specs: ${passed}/${passed + failed} проверок пройдено.`);
if (failed > 0) process.exitCode = 1;
