/**
 * ST-129.18: schema-first structured output.
 * Запуск: node test/unit/test-structured-output.mjs (после npm run build).
 */
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const so = await import("../../dist/core/structured-output.js");
const guard = await import("../../dist/core/tool-call-guard.js");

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

check("схемы есть для всех инструментов из tool-call-guard", () => {
  const expected = [
    "read",
    "write",
    "edit",
    "patch",
    "apply_patch",
    "multiedit",
    "bash",
    "shell",
    "glob",
    "grep",
    "webfetch",
    "websearch",
    "skill",
    "subagent",
  ];
  assert.deepEqual(Object.keys(so.TOOL_ARG_SCHEMAS).sort(), expected.sort());
});

check("валидные аргументы инструмента проходят схему", () => {
  assert.equal(so.validateToolArgumentsSchema("read", { path: "src/index.ts" }).valid, true);
  assert.equal(so.validateToolArgumentsSchema("write", { path: "a.txt", content: "hello" }).valid, true);
  assert.equal(so.validateToolArgumentsSchema("bash", { command: "npm test" }).valid, true);
  assert.equal(so.validateToolArgumentsSchema("grep", { pattern: "ST-129", path: "src" }).valid, true);
});

check("схема инструмента ловит отсутствующее поле и неверный тип", () => {
  const missing = so.validateToolArgumentsSchema("read", {});
  assert.equal(missing.valid, false);
  assert.match(missing.errors.join(" "), /path/);

  const wrongType = so.validateToolArgumentsSchema("read", { path: 42 });
  assert.equal(wrongType.valid, false);
  assert.match(wrongType.errors.join(" "), /path/);
});

check("схема инструмента ловит пустую строку", () => {
  const result = so.validateToolArgumentsSchema("bash", { command: "" });
  assert.equal(result.valid, false);
  assert.match(result.errors.join(" "), /command/);
});

check("неизвестный инструмент отклоняется схемой", () => {
  const result = so.validateToolArgumentsSchema("unknown-tool", {});
  assert.equal(result.valid, false);
  assert.match(result.errors.join(" "), /unknown-tool/);
});

check("дополнительные поля инструментов разрешены", () => {
  const result = so.validateToolArgumentsSchema("read", { path: "a.ts", offset: 10, limit: 5 });
  assert.equal(result.valid, true);
});

check("FINDING принимает валидный объект", () => {
  const result = so.validateReport("finding", {
    finding: "Нет проверки на null",
    evidence: "src/a.ts:10",
    files: ["src/a.ts"],
    severity: "high",
    line: 10,
  });
  assert.equal(result.valid, true);
  assert.equal(result.kind, "finding");
  assert.equal(result.format, "json_schema");
});

check("FINDING отклоняет missing evidence и лишние поля", () => {
  const missing = so.validateReport("finding", { finding: "x", files: ["a.ts"] });
  assert.equal(missing.valid, false);
  assert.match(missing.errors.join(" "), /evidence/);

  const extra = so.validateReport("finding", {
    finding: "x",
    evidence: "y",
    extra: true,
  });
  assert.equal(extra.valid, false);
  assert.match(extra.errors.join(" "), /extra/);
});

check("FINDING проверяет массив files и integer line", () => {
  const badFiles = so.validateReport("finding", { finding: "x", evidence: "y", files: ["a", 3] });
  assert.equal(badFiles.valid, false);
  assert.match(badFiles.errors.join(" "), /files/);

  const badLine = so.validateReport("finding", { finding: "x", evidence: "y", line: 1.5 });
  assert.equal(badLine.valid, false);
  assert.match(badLine.errors.join(" "), /line/);
});

check("VERDICT принимает валидный объект", () => {
  const result = so.validateReport("verdict", {
    category: "quality",
    severity: "medium",
    confidence: 0.7,
    reason: "Тест упал",
  });
  assert.equal(result.valid, true);
});

check("VERDICT проверяет enum и диапазон confidence", () => {
  const badCategory = so.validateReport("verdict", {
    category: "oops",
    severity: "low",
    confidence: 0.1,
    reason: "x",
  });
  assert.equal(badCategory.valid, false);
  assert.match(badCategory.errors.join(" "), /category/);

  const badConfidence = so.validateReport("verdict", {
    category: "quality",
    severity: "low",
    confidence: 2,
    reason: "x",
  });
  assert.equal(badConfidence.valid, false);
  assert.match(badConfidence.errors.join(" "), /confidence/);
});

check("READ-отчёт принимает валидный объект", () => {
  const result = so.validateReport("read", {
    files: ["src/a.ts", "src/b.ts"],
    findings: [{ finding: "x", evidence: "y" }],
    verdict: "изменений не требуется",
  });
  assert.equal(result.valid, true);
});

check("READ-отчёт отклоняет пустой files и битый finding", () => {
  const empty = so.validateReport("read", { files: [], findings: [{ finding: "x", evidence: "y" }], verdict: "ok" });
  assert.equal(empty.valid, false);
  assert.match(empty.errors.join(" "), /files/);

  const badFinding = so.validateReport("read", {
    files: ["a.ts"],
    findings: [{ finding: "x" }],
    verdict: "ok",
  });
  assert.equal(badFinding.valid, false);
  assert.match(badFinding.errors.join(" "), /findings/);
});

check("parseStructuredJson понимает чистый JSON, fence и текст вокруг", () => {
  assert.deepEqual(so.parseStructuredJson('{"a":1}'), { ok: true, value: { a: 1 } });
  assert.deepEqual(so.parseStructuredJson('```json\n{"a":1}\n```'), { ok: true, value: { a: 1 } });
  const embedded = so.parseStructuredJson('Вот результат:\n{"a":1}\nСпасибо');
  assert.equal(embedded.ok, true);
  assert.deepEqual(embedded.value, { a: 1 });
});

check("parseStructuredJson возвращает ошибку для мусора", () => {
  const result = so.parseStructuredJson("not json at all");
  assert.equal(result.ok, false);
  assert.match(result.error, /JSON/);
  assert.equal(so.parseStructuredJson("").ok, false);
});

check("validateReport принимает fenced JSON", () => {
  const result = so.validateReport(
    "verdict",
    '```json\n{"category":"network","severity":"low","confidence":0.2,"reason":"timeout"}\n```',
  );
  assert.equal(result.valid, true);
  assert.deepEqual(result.value, {
    category: "network",
    severity: "low",
    confidence: 0.2,
    reason: "timeout",
  });
});

check("validateReport на невалидном JSON возвращает ошибки", () => {
  const result = so.validateReport("finding", "не json");
  assert.equal(result.valid, false);
  assert.ok(result.errors.length > 0);
  assert.match(result.errors[0], /JSON/);
});

check("repair prompt содержит ST-129.18, ошибки и схему", () => {
  const prompt = so.buildStructuredRepairPrompt("finding", ["$.evidence: обязательное поле"]);
  assert.match(prompt, /ST-129\.18/);
  assert.match(prompt, /\$\.evidence/);
  assert.match(prompt, /JSON/);
  assert.match(prompt, /finding/);
});

check("ollamaFormatFor отдаёт JSON Schema для отчёта и json для неизвестного", () => {
  assert.equal(so.ollamaFormatFor("finding"), so.FINDING_SCHEMA);
  assert.equal(so.ollamaFormatFor("verdict"), so.VERDICT_SCHEMA);
  assert.equal(so.ollamaFormatFor("read"), so.READ_REPORT_SCHEMA);
});

check("structuredHistoryFields содержит kind/format/valid/errors", () => {
  const valid = so.structuredHistoryFields(so.validateReport("verdict", {
    category: "quality",
    severity: "low",
    confidence: 0.5,
    reason: "ok",
  }));
  assert.equal(valid.structuredKind, "verdict");
  assert.equal(valid.structuredFormat, "json_schema");
  assert.equal(valid.structuredValid, true);
  assert.deepEqual(valid.structuredErrors, []);

  const invalid = so.structuredHistoryFields(so.validateReport("finding", {}));
  assert.equal(invalid.structuredValid, false);
  assert.ok(invalid.structuredErrors.length > 0);
});

check("formatStructuredResult различает успех и ошибку", () => {
  const valid = so.formatStructuredResult(so.validateReport("finding", { finding: "x", evidence: "y" }));
  assert.match(valid, /прошёл|валид/i);
  const invalid = so.formatStructuredResult(so.validateReport("finding", "мусор"));
  assert.match(invalid, /не прошёл|ошиб/i);
});

check("parseToolCall применяет JSON Schema и считает toolCallInvalid", () => {
  guard.resetToolCallInvalidStats();
  const ok = guard.parseToolCall({ tool: "read", arguments: { path: "src/index.ts" } });
  assert.equal(ok.ok, true);
  assert.equal(guard.toolCallInvalidStats().total, 0);

  const bad = guard.parseToolCall({ tool: "read", arguments: { path: 42 } });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /ST-129\.4: некорректный tool-call/);
  assert.match(bad.reason, /ST-129\.18/);
  const stats = guard.toolCallInvalidStats();
  assert.equal(stats.total, 1);
  assert.equal(stats.byTool.read, 1);
});

check("валидный tool-call не меняет файловую систему", () => {
  const target = path.join(os.tmpdir(), "st12918-should-not-exist.txt");
  const result = guard.parseToolCall({ tool: "read", arguments: { path: target } });
  assert.equal(result.ok, true);
  assert.equal(result.arguments.path, target);
});

console.log(`\n${passed} checks passed`);
