/**
 * ST-129.4: юнит-тесты контракта tool-call и write-scope маски.
 * Запуск: node test/unit/test-tool-call-guard.mjs (после npm run build).
 */
import assert from "node:assert/strict";
import path from "node:path";

const {
  TOOL_ARG_REQUIREMENTS,
  isWriteTool,
  parseToolCall,
  resolveToolClassPreset,
  resolveTaskToolPolicy,
  resolveTaskToolPolicyForTask,
  validateToolCallWithPolicy,
  formatToolPolicySummary,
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
  // ST-129.4/CI-POSIX: хардкод "C:\\work" ломался на Linux/macOS — используем
  // платформо-нейтральные абсолютные пути, одинаково валидные на трёх ОС.
  const work = path.resolve("work");
  const policy = { allowedRoot: work, allowOutside: false, extraRoots: [], configured: true };
  const result = maskWriteScope([path.join(work, "README.md"), path.join(work, "..", "secret.txt")], {
    policy,
    baseDir: work,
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

check("ST-129.12: triage и summary не получают write/bash", () => {
  for (const taskClass of ["triage", "summary"]) {
    const policy = resolveTaskToolPolicy({
      taskClass,
      allowedTools: ["read", "write", "bash", "glob"],
    });
    assert.equal(policy.preset, "triage");
    assert.deepEqual(policy.allowed, ["glob", "read"]);
    assert.ok(policy.denied.includes("write"));
    assert.ok(policy.denied.includes("bash"));
  }
});

check("ST-129.12: профиль qwen3-light сужает patch до triage", () => {
  const policy = resolveTaskToolPolicy({
    taskClass: "patch",
    model: "ollama/qwen3-light:latest",
    allowedTools: ["read", "write", "edit", "bash"],
  });
  assert.equal(policy.requestedTaskClass, "patch");
  assert.equal(policy.taskClass, "triage");
  assert.equal(policy.preset, "triage");
  assert.equal(policy.capped, true);
  assert.match(policy.reason, /не поддерживает patch/);
  assert.deepEqual(policy.allowed, ["read"]);
});

check("TI-1 follow-up: явный build на неподдерживающем профиле не капится в triage", () => {
  const direct = resolveTaskToolPolicy({
    taskClass: "build",
    explicitTaskClass: true,
    model: "ollama/qwen3-light:latest",
    allowedTools: ["read"],
  });
  assert.equal(direct.requestedTaskClass, "build");
  assert.equal(direct.taskClass, "build");
  assert.equal(direct.preset, "full");
  assert.equal(direct.capped, false);
  assert.match(direct.reason, /ST-129\.10/);
  assert.deepEqual(direct.allowed, ["read"]);
  const viaTask = resolveTaskToolPolicyForTask(
    undefined,
    "ollama/qwen3-light:latest",
    ["read", "write"],
    undefined,
    "build",
  );
  assert.equal(viaTask.taskClass, "build");
  assert.equal(viaTask.requestedTaskClass, "build");
  assert.equal(viaTask.capped, false);
});

check("ST-129.12: профиль mimo сохраняет patch", () => {
  const policy = resolveTaskToolPolicy({
    taskClass: "patch",
    model: "ollama/mimo-v2.6:9b",
    allowedTools: ["read", "write", "edit", "bash"],
  });
  assert.equal(policy.preset, "patch");
  assert.equal(policy.capped, false);
  assert.deepEqual(policy.allowed, ["bash", "edit", "read", "write"]);
});

check("ST-129.12: облачная модель не ограничивается профилем", () => {
  const policy = resolveTaskToolPolicy({
    taskClass: "build",
    model: "anthropic/claude-sonnet-4",
    allowedTools: ["read", "write", "bash"],
  });
  assert.equal(policy.preset, "full");
  assert.equal(policy.capped, false);
});

check("ST-129.12: secure-политика сужает full до read-only", () => {
  const policy = resolveTaskToolPolicy({
    taskClass: "build",
    globalPolicy: "secure",
    allowedTools: ["read", "write", "bash"],
  });
  assert.equal(policy.preset, "read-only");
  assert.equal(policy.capped, true);
  assert.deepEqual(policy.allowed, ["read"]);
  assert.match(policy.reason, /secure-политика/);
});

check("ST-129.12: инструмент вне пресета отклоняется до выполнения", () => {
  const policy = resolveTaskToolPolicy({ taskClass: "triage" });
  const result = validateToolCallWithPolicy({ tool: "write", arguments: { path: "a.txt", content: "x" } }, policy);
  assert.equal(result.ok, false);
  assert.match(result.reason, /ST-129\.12/);
  assert.match(result.reason, /запрещён пресетом triage/);
  assert.match(result.reason, /glob, grep, read/);
});

check("CR-8: triage с явным write и путём отчёта получает write только на отчёт", () => {
  const policy = resolveTaskToolPolicy({
    taskClass: "triage",
    allowedTools: ["read", "write", "glob"],
    delegationReportPath: "delegation-report.txt",
  });
  assert.equal(policy.preset, "triage");
  assert.ok(policy.allowed.includes("write"));
  assert.ok(!policy.denied.includes("write"));
  assert.ok(policy.denied.includes("edit"));
  assert.ok(policy.denied.includes("bash"));
  assert.ok(policy.delegationReportPath?.endsWith("delegation-report.txt"));
  assert.match(policy.reason, /CR-8/);
  const okWrite = validateToolCallWithPolicy(
    { tool: "write", arguments: { path: policy.delegationReportPath, content: "FINDING: 1" } },
    policy,
  );
  assert.equal(okWrite.ok, true);
  const wrongPath = validateToolCallWithPolicy(
    { tool: "write", arguments: { path: "src/index.ts", content: "x" } },
    policy,
  );
  assert.equal(wrongPath.ok, false);
  assert.match(wrongPath.reason, /CR-8/);
  const editAttempt = validateToolCallWithPolicy(
    { tool: "edit", arguments: { path: policy.delegationReportPath } },
    policy,
  );
  assert.equal(editAttempt.ok, false);
  assert.match(editAttempt.reason, /ST-129\.12/);
});

check("CR-8: без явного write в allowedTools или без пути отчёта исключения нет", () => {
  const noOptIn = resolveTaskToolPolicy({
    taskClass: "triage",
    allowedTools: ["read"],
    delegationReportPath: "delegation-report.txt",
  });
  assert.ok(!noOptIn.allowed.includes("write"));
  assert.equal(noOptIn.delegationReportPath, undefined);
  const deniedWrite = resolveTaskToolPolicy({
    taskClass: "summary",
    allowedTools: ["read", "write"],
    deniedTools: ["write"],
    delegationReportPath: "delegation-report.txt",
  });
  assert.ok(!deniedWrite.allowed.includes("write"));
  assert.equal(deniedWrite.delegationReportPath, undefined);
  const secureCapped = resolveTaskToolPolicy({
    taskClass: "patch",
    globalPolicy: "secure",
    allowedTools: ["read", "write"],
    delegationReportPath: "delegation-report.txt",
  });
  assert.equal(secureCapped.preset, "read-only");
  assert.equal(secureCapped.delegationReportPath, undefined);
  const patchClass = resolveTaskToolPolicy({
    taskClass: "patch",
    allowedTools: ["read", "write"],
    delegationReportPath: "delegation-report.txt",
  });
  assert.equal(patchClass.delegationReportPath, undefined);
});

check("ST-129.12: разрешённый инструмент проходит валидацию", () => {
  const policy = resolveTaskToolPolicy({ taskClass: "triage" });
  const result = validateToolCallWithPolicy({ tool: "read", arguments: { path: "README.md" } }, policy);
  assert.equal(result.ok, true);
});

check("ST-129.12: write вне write-scope отклоняется", () => {
  const policy = resolveTaskToolPolicy({ taskClass: "patch", allowedTools: ["read", "write"] });
  const result = validateToolCallWithPolicy(
    { tool: "write", arguments: { path: "C:\\work\\..\\secret.txt", content: "x" } },
    policy,
    { writeScope: { allowedRoot: "C:\\work", baseDir: "C:\\work" } },
  );
  assert.equal(result.ok, false);
  assert.match(result.reason, /ST-129\.12/);
  assert.match(result.reason, /write-scope/);
});

check("ST-129.12: сводка показывает пресет, класс и разрешённые инструменты", () => {
  const policy = resolveTaskToolPolicy({ taskClass: "read-only", allowedTools: ["read", "glob", "bash"] });
  const summary = formatToolPolicySummary(policy);
  assert.match(summary, /пресет read-only/);
  assert.match(summary, /класс read-only/);
  assert.match(summary, /glob, read/);
});

console.log(`\nTool-call guard: ${passed} проверок пройдено.`);
process.exit(0);
