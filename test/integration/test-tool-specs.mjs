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
const { SchedulerRpc } = await import("../../dist/rpc.js");
const { resolveToolProfile, toolProfileHint } = await import("../../dist/core/tool-profile.js");

// QA-HYB-10: подсказка профиля для get_dashboard_info — unknown tool для
// get_analytics/get_metrics в core/admin должен объясняться, а не выглядеть
// как поломка плагина; в all объяснять нечего.
assert.equal(resolveToolProfile({}), "core");
assert.equal(resolveToolProfile({ AGENT_STEWARD_TOOL_PROFILE: "all" }), "all");
assert.equal(toolProfileHint("all"), null);
for (const profile of ["core", "admin"]) {
  const hint = toolProfileHint(profile);
  assert.ok(hint?.includes(profile), `QA-HYB-10: hint называет профиль ${profile}`);
  assert.ok(
    hint.includes("get_analytics") && hint.includes("get_metrics"),
    "QA-HYB-10: hint называет отсутствующие инструменты",
  );
  assert.ok(hint.includes("get_history"), "QA-HYB-10: hint называет core-fallback get_history");
  assert.ok(hint.includes("AGENT_STEWARD_TOOL_PROFILE=all"), "QA-HYB-10: hint говорит, как включить полный реестр");
}

const EXPECTED_NAMES = [
  "backup_db",
  "cleanup_history",
  "decide_approval",
  "delete_task",
  "dry_run",
  "emit_event",
  "get_analytics",
  "get_audit_log",
  "get_dashboard_info",
  "get_history",
  "get_metrics",
  "get_task_logs",
  "list_approvals",
  "list_tasks",
  "manage_local_ai",
  "manage_profiles",
  "manage_routing",
  "manage_secrets",
  "manage_settings",
  "manage_templates",
  "manage_workspaces",
  "matrix_control",
  "pause_task",
  "pipeline_apply",
  "pipeline_export",
  "pipeline_validate",
  "report_bug",
  "restore_db",
  "resume_task",
  "run_task_now",
  "schedule_advanced",
  "schedule_task",
  "self_analysis",
  "send_notification",
  "transfer_tasks",
  "update_advanced",
  "update_task",
];

const EXPECTED_HASHES = {
  backup_db: "73be63e5b6f4cad3f0506862685fe11272d43e86cae164e1d5ad44959f253b8b",
  cleanup_history: "e0d8444307eee168d08818ceb0e36ce87b76be33e9594a346720a1b11cf5fac9",
  decide_approval: "6d9dca01e35f0aef98e4edf01e35c5785d6eef9e16d31d6fbd634fa27c16a276",
  delete_task: "77272ebbe2d4bca7ec82ce966d5f8ecd7a78f561c40c239569d225fdb53536a8",
  dry_run: "cb6c647106e4ace38bf5bcc1789e6ad655aa0ea2f0c96421f539a1faf3f3c59b",
  emit_event: "704354c4a4d7519f23dc9548bdff695fbdfbf173e6b05a4f5bab88ad8c475c4d",
  get_analytics: "670d13b7fa742830125f7858cadd7b2b0c5b5c891d430bca5503104f7fabfeaa",
  get_audit_log: "941d5f39efa358bf77deb3e139650b2417de344c4322cc6cf98eae45f5cfaccf",
  get_dashboard_info: "35585e2d07b4e1a4be6e4363578356e8f4c9f122b9b932d109bc0551e0adfe0b",
  get_history: "2054b4aefc38f56a216d30410c7cc71a87d82289aeecc8cbb8a18239f7a0a35b",
  get_metrics: "6cc97118655743a29c01757ab200ed3dc1152eddf6e77c314c88034dff1fdd71",
  get_task_logs: "e283a97a52a0ceb44dae5a604411787b53fc34e327656d89cb3da6902f1e207d",
  list_approvals: "2d8c8a6b269ac02154194f3e02962774369735364a3d476dca5410be9418476f",
  list_tasks: "2165c5cde418227f0eb6eb6a6cf24f2bf8b19899c5f609cf1eaa30111e35424a",
  manage_local_ai: "6b8c022c60d6537d603b7e8f8d95373bc2e5dfa57cb3b9ff5177aae35833e76f",
  manage_profiles: "ffe6782eed04c22f44b4a023511b302326cb8d076915b4af0112ca22a52f039f",
  manage_routing: "b0024875143cc29400f3964537132ac8365e6d998368c7b8b3b18302e16373d8",
  manage_secrets: "6e2f507bcc3183532b5b8df28e3162a540dbd0b2e400f7afe5ff2deda3638673",
  manage_settings: "eb9cd62e562ac48ced6c95cc95cd0a38f7db8602ecba018ae6d4ec12c05ca1a1",
  manage_templates: "d087fb8336a100b4ea7f4c2ba70abaac01905f0b3f5b466c9111393a48f08ab1",
  manage_workspaces: "2a926ad681c50d609d5c2aeb647c4fe5a0bc54849f9399de4951004046749d78",
  matrix_control: "fd759c49ea39fd334fa036664e608a04469accae922dc2bf58c7f9463ccf074e",
  pause_task: "922a6255827534146daa175289aeaa1e6ae2cc5db4b9517a2d5fc38de32ff107",
  pipeline_apply: "359f6926d430cf5ec92231138fa219ee8a838eaacde999131903d404920c24dd",
  pipeline_export: "7bd07dba920d68b05def4137fbd17974fa84fb66a30ab80d348169763830d0cc",
  pipeline_validate: "1e5793f4446041b7403c5a89894f7f6a65e5dba685910b79f76e9cbe149e3568",
  report_bug: "cbed52370760f1e9629b55d868b8dc7f746eb653e90f3e5d62c978797eda17ca",
  resume_task: "37a8eb0da28e78a7c8bb58cc43b9c68a10a428cce0014fe94e13170fb1b17311",
  restore_db: "831883a897c117984f283a976654f320a4a6724171fc2016b7077344351f058a",
  run_task_now: "adcfc004fce2d39ca95953df502b8f9587c475af4a377e7d7213b7ff83347e8a",
  schedule_advanced: "bed6da4ed6153e043b81a43e86763bb8c969193ca4656860a2ea2e3d93898889",
  schedule_task: "23ccb9d7224a5986c30f98761a728c89dcd66a2fe6eb47aefc2ced8cb6e1327f",
  self_analysis: "1455ca31e66913748fbf3803567919e1a0c0781b46ddaa25015d11e6d27973ab",
  send_notification: "c212dcbf36e38363577dc1afc60a32a3b780e18bdc55c93aed609b9f38033b1d",
  transfer_tasks: "d6392ba65a6124d7e7213fa8b64f0732a92f080f5526067ed424a66e878b0662",
  update_advanced: "3b9be79be9b63839323fe0626bbec17b787b5be114110cbc93da36a2a02eed93",
  update_task: "e341961bbbf7423553ad8c7c552ceabf02a4d333b60e5104b8fab6dff68de5a9",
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
const rpcMethods = Object.keys(SchedulerRpc.methods).slice().sort(sortNames);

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

check("P-1.2: реестр содержит ровно 37 инструментов", () => {
  assert.equal(specs.length, 37);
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
check("P-1.2: output-схема есть у list_tasks и schedule_*", () => {
  assert.deepEqual(
    specs.filter((spec) => spec.output).map((spec) => spec.name),
    ["list_tasks", "schedule_advanced", "schedule_task"],
  );
});
check("P-1.2: все JSON-схемы инструментов валидны для draft-2020-12", () => {
  for (const spec of specs) {
    const json = z.toJSONSchema(spec.input, { target: "draft-2020-12" });
    assert.equal(json.type, "object", `${spec.name}: input должен быть объектом`);
    assert.ok(json.properties, `${spec.name}: нет properties`);
  }
});

// QA-PORT-11:get_history раньше молча игнорировал name и любые опечатки,
// из-за чего фильтр казался сломанным — возвращалась вся история.
const historySpec = specs.find((spec) => spec.name === "get_history");
check("QA-PORT-11: get_history принимает name как псевдоним taskName", () => {
  assert.ok(historySpec, "нет spec get_history");
  assert.equal(historySpec.input.parse({ name: "X", limit: 3 }).name, "X");
  assert.equal(historySpec.input.parse({ taskName: "X", compact: true }).taskName, "X");
});
check("QA-PORT-11: get_history отклоняет неизвестные аргументы", () => {
  const parsed = historySpec.input.safeParse({ name: "X", bogus: 1 });
  assert.equal(parsed.success, false, "неизвестный ключ должен отклоняться, а не игнорироваться");
  assert.match(parsed.error?.issues?.[0]?.message ?? "", /Unrecognized key/i);
});

// QA-PORT-4: event-driven задачи доступны без admin-профиля.
const coreSpecs = createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "core" });
check("QA-PORT-4: emit_event зарегистрирован в core-профиле", () => {
  assert.ok(coreSpecs.some((spec) => spec.name === "emit_event"));
});
check("QA-PORT-4: core-профиль не тянет admin-инструменты", () => {
  // 11 инструментов вместо исторических 10: `delete_task` переведён в core,
  // чтобы пользователь core-профиля мог чистить stale/archived задачи.
  assert.equal(coreSpecs.length, 11);
  assert.equal(
    coreSpecs.some((spec) => spec.name === "delete_task"),
    true,
  );
  assert.equal(
    coreSpecs.some((spec) => spec.name === "schedule_advanced"),
    false,
  );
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

check("P-1.2: список RPC-методов совпадает со снимком (65 методов)", () => {
  assert.deepEqual(rpcMethods, EXPECTED_RPC_METHODS);
  assert.deepEqual([...EXPECTED_RPC_METHODS].sort(sortNames), EXPECTED_RPC_METHODS);
  assert.equal(new Set(rpcMethods).size, rpcMethods.length);
});
check("P-1.2: у каждого инструмента есть хотя бы один RPC-метод", () => {
  for (const name of EXPECTED_NAMES) {
    const mapped = TOOL_TO_RPC[name];
    assert.ok(Array.isArray(mapped) && mapped.length > 0, `${name}: нет соответствия RPC`);
    for (const method of mapped) {
      assert.ok(rpcMethods.includes(method), `${name} → ${method}: метод не найден в RPC`);
    }
  }
  assert.deepEqual(Object.keys(TOOL_TO_RPC).sort(sortNames), EXPECTED_NAMES);
});
check("P-1.2: RPC-only-методы не изменились", () => {
  const rpcCoveredByTools = new Set(Object.values(TOOL_TO_RPC).flat());
  const actualOnly = rpcMethods.filter((method) => !rpcCoveredByTools.has(method)).sort(sortNames);
  assert.deepEqual(actualOnly, [...RPC_ONLY].sort(sortNames));
  assert.equal(rpcCoveredByTools.size + actualOnly.length, rpcMethods.length);
  for (const method of RPC_ONLY) assert.ok(rpcMethods.includes(method), `${method}: нет в RPC`);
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
// переэкспортируются из index.ts. Публичный контракт (37 spec + 65 RPC)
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
