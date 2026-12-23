// Д5/З5.2: интеграция V1-адаптера без OpenCode CLI.
//
// V1-загрузчик вызывает `server(input)` и получает `Hooks` с `tool` и
// `dispose`. Здесь этот путь воспроизводится напрямую: тот же default export,
// тот же вызов, реальный `createRuntime` (SQLite, recovery, watchers) и
// настоящие обработчики инструментов. Проверяются только read-only
// инструменты, чтобы стенд не создавал задач в ОС.
//
// Запуск: node test-v1-integration.mjs (после npm run build).
import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Изоляция состояния: БД, логи, locks и обёртки — во временном каталоге.
process.env.OPENCODE_SCHEDULER_HOME = mkdtempSync(
  join(tmpdir(), "scheduler-v1-integration-")
);

// V1-реестр проверяется на реальных инструментах; маркер дочернего прогона
// (выставляется обёрткой планировщика) делает registration пустой.
delete process.env.AGENT_STEWARD_CHILD_RUN;
// Интеграция проверяет полный V1-реестр: дефолтный профиль core намеренно
// сокращён до 8 инструментов (Деталь 3.10, T-1), поэтому явно включаем all.
process.env.AGENT_STEWARD_TOOL_PROFILE = "all";

const { default: pluginModule, createToolSpecs } = await import("../../dist/index.js");

const hooks = await pluginModule.server({ directory: process.cwd() });
assert.equal(typeof hooks.tool, "object", "server() вернул tool");
assert.equal(typeof hooks.dispose, "function", "server() вернул dispose");
const toolSpecCount = createToolSpecs(null).length;
assert.equal(
  Object.keys(hooks.tool).length,
  toolSpecCount,
  `V1 получает все инструменты (${toolSpecCount})`,
);

const context = {};
const call = async (name, args = {}) => {
  const result = await hooks.tool[name].execute(args, context);
  assert.equal(typeof result, "object", `${name}: результат — объект V1`);
  assert.equal(typeof result.output, "string", `${name}: output — строка`);
  const parsed = JSON.parse(result.output);
  assert.equal(parsed.success, true, `${name}: success`);
  return parsed;
};

// SCOPE-4: read-only чтение — get_run (история), get_usage (метрики+аналитика).
const listed = await call("get_run");
assert.ok(Array.isArray(listed.records), "get_run: records — массив");

// PL-43: V2-обработчик теперь возвращает { output, content }, но V1-адаптер
// toV1ToolResult обязан по-прежнему отдавать JSON-строку в output.
const rawListed = await hooks.tool.get_run.execute({}, context);
assert.equal(typeof rawListed.output, "string", "get_run (V1): output — JSON-строка");
assert.equal(rawListed.content, undefined, "get_run (V1): content не пробрасывается");
const rawParsed = JSON.parse(rawListed.output);
assert.equal(rawParsed.success, true, "get_run (V1): success внутри JSON-строки");
assert.ok(Array.isArray(rawParsed.records), "get_run (V1): records внутри JSON-строки");

const usage = await call("get_usage");
assert.equal(typeof usage, "object", "get_usage: JSON-объект");
assert.ok(usage.metrics && typeof usage.metrics === "object", "get_usage: metrics внутри payload");

await hooks.dispose();
await hooks.dispose(); // повторная выгрузка не должна бросать

console.log("test-v1-integration: все проверки пройдены");
