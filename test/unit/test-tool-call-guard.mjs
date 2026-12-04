/**
 * ST-129.4: юнит-тесты контракта tool-call и write-scope маски.
 * Запуск: node test/unit/test-tool-call-guard.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const {
  TOOL_ARG_REQUIREMENTS,
  isWriteTool,
  parseToolCall,
  resolveToolClassPreset,
  maskWriteScope,
  buildRepairPrompt,
  buildToolContractSection,
  recordToolCallInvalid,
  toolCallInvalidStats,
  resetToolCallInvalidStats,
} = await import("../../dist/core/tool-call-guard.js");

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`OK   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}

check("ST-129.4: таблица обязательных аргументов покрывает избранные инструменты", () => {
  assert.equal(TOOL_ARG_REQUIREMENTS.read[0], "path");
  assert.deepEqual(TOOL_ARG_REQUIREMENTS.write, ["path", "content"]);
  assert.equal(TOOL_ARG_REQUIREMENTS.bash[0], "command");
});

check("ST-129.4: write-инструменты определяются до вызова", () => {
  assert.equal(isWriteTool("write"), true);
  assert.equal(isWriteTool("bash"), true);
  assert.equal(isWriteTool("read"), false);
  assert.equal(isWriteTool("WRITE"), true);
});

check("ST-129.4: валидный tool-call проходит", () => {
  resetToolCallInvalidStats();
  const result = parseToolCall({ tool: "read", arguments: { path: "README.md" } });
  assert.equal(result.ok, true);
  assert.equal(result.tool, "read");
  assert.deepEqual(result.arguments, { path: "README.md" });
  assert.equal(toolCallInvalidStats().total, 0);
});

check("ST-129.4: невалидный JSON-вызов не имеет аргументов", () => {
  resetToolCallInvalidStats();
  const result = parseToolCall({ name: "read", args: "not json" });
  assert.equal(result.ok, false);
  assert.match(result.reason, /ST-129\.4: некорректный tool-call/);
  assert.equal(toolCallInvalidStats().total, 1);
  assert.equal(toolCallInvalidStats().byTool.read, 1);
});

check("ST-129.4: отсутствует обязательное поле", () => {
  const result = parseToolCall({ tool: "write", arguments: { path: "a.txt" } });
  assert.equal(result.ok, false);
  assert.match(result.reason, /content/);
});

check("ST-129.4: неизвестный инструмент отклоняется", () => {
  const result = parseToolCall({ tool: "drop_database", arguments: {} });
  assert.equal(result.ok, false);
  assert.match(result.reason, /неизвестный инструмент/);
});

check("ST-129.4: поле с объектом вместо строки отклоняется", () => {
  const result = parseToolCall({ tool: "read", arguments: { path: { nested: true } } });
  assert.equal(result.ok, false);
  assert.match(result.reason, /недопустимый тип/);
});

check("ST-129.4: пресет triage сужает инструменты", () => {
  const preset = resolveToolClassPreset("triage", ["read", "write", "bash", "glob"]);
  assert.deepEqual(preset.allowed, ["glob", "read"]);
  assert.ok(preset.denied.includes("write"));
});

check("ST-129.4: явный deny имеет приоритет над пресетом", () => {
  const preset = resolveToolClassPreset("read-only", ["read", "glob"], ["glob"]);
  assert.deepEqual(preset.allowed, ["read"]);
});

check("ST-129.4: пресет full сохраняет явный список", () => {
  const preset = resolveToolClassPreset("full", ["read", "edit"]);
  assert.deepEqual(preset.allowed, ["edit", "read"]);
});

check("ST-129.4: maskWriteScope пропускает файл внутри зоны и отклоняет traversal", () => {
  const policy = { allowedRoot: "C:\\work", allowOutside: false, extraRoots: [], configured: true };
  const result = maskWriteScope(["C:\\work\\README.md", "C:\\work\\..\\secret.txt"], {
    policy,
    baseDir: "C:\\work",
  });
  assert.equal(result.allowed.length, 1);
  assert.equal(result.denied.length, 1);
  assert.match(result.denied[0].reason, /traversal|outside-denied/);
});

check("ST-129.4: repair-промпт содержит причину ошибки и температуру 0", () => {
  const violation = parseToolCall({ tool: "read", arguments: {} });
  const prompt = buildRepairPrompt(violation);
  assert.match(prompt, /одну repair-попытку/);
  assert.match(prompt, /Температура 0/);
  assert.match(prompt, /path/);
});

check("ST-129.4: контракт в промпте содержит пример и список файлов", () => {
  const section = buildToolContractSection({
    preset: "patch",
    files: ["src/a.ts", "src/b.ts"],
    scope: "src",
  });
  assert.match(section, /ST-129\.4: КОНТРАКТ/);
  assert.match(section, /read \{"path": "src\/a\.ts"\}/);
  assert.match(section, /src\/a\.ts, src\/b\.ts/);
  assert.match(section, /Write-scope \(до патча\): src/);
});

check("ST-129.4: счётчик toolCallInvalid накапливается по инструментам", () => {
  resetToolCallInvalidStats();
  recordToolCallInvalid("read");
  recordToolCallInvalid("read");
  recordToolCallInvalid("write");
  assert.deepEqual(toolCallInvalidStats(), { total: 3, byTool: { read: 2, write: 1 } });
  resetToolCallInvalidStats();
  assert.deepEqual(toolCallInvalidStats(), { total: 0, byTool: {} });
});

console.log(`\nTool-call guard: ${passed} проверок пройдено.`);
process.exit(0);
