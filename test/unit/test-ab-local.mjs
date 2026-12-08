/**
 * ST-129.6: юнит-тесты A/B-матрицы локальных моделей.
 * Запуск: node test/unit/test-ab-local.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const ab = await import("../../dist/core/ab-local.js");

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

function record(overrides = {}) {
  return {
    schemaVersion: ab.AB_SCHEMA_VERSION,
    recordedAt: "2026-12-08T10:00:00.000Z",
    model: "ollama/qwen3:4b",
    taskType: "patch",
    run: 1,
    promptHash: "abc123def456",
    status: "pass",
    gatePassed: true,
    gateExitCode: 0,
    gateDurationMs: 100,
    toolCallInvalid: 0,
    tokens: 10,
    costUsd: 0.001,
    error: null,
    ...overrides,
  };
}

check("AB_SCHEMA_VERSION и маркеры таблицы стабильны", () => {
  assert.equal(ab.AB_SCHEMA_VERSION, "1");
  assert.equal(ab.AB_TABLE_START, "<!-- ST-129.6:ab-table:start -->");
  assert.equal(ab.AB_TABLE_END, "<!-- ST-129.6:ab-table:end -->");
});

check("isAbRunRecord принимает валидную запись", () => {
  assert.equal(ab.isAbRunRecord(record()), true);
});

check("isAbRunRecord отклоняет неверную версию, статус и типы", () => {
  assert.equal(ab.isAbRunRecord(record({ schemaVersion: "2" })), false);
  assert.equal(ab.isAbRunRecord(record({ status: "ok" })), false);
  assert.equal(ab.isAbRunRecord(record({ run: 0 })), false);
  assert.equal(ab.isAbRunRecord(record({ gatePassed: "yes" })), false);
  assert.equal(ab.isAbRunRecord(record({ tokens: "10" })), false);
  assert.equal(ab.isAbRunRecord(null), false);
});

check("serializeAbRecord и parseAbJsonl сохраняют запись", () => {
  const original = record();
  const text = ab.serializeAbRecord(original);
  assert.equal(text.includes("\n"), false);
  const parsed = ab.parseAbJsonl(`${text}\n`);
  assert.equal(parsed.errors.length, 0);
  assert.deepEqual(parsed.records, [original]);
});

check("parseAbJsonl пропускает пустые строки и сообщает битые", () => {
  const text = [
    "",
    JSON.stringify(record()),
    "   ",
    "not json",
    JSON.stringify({ schemaVersion: "1", model: "x" }),
    JSON.stringify(record({ model: "ollama/mimo", run: 2 })),
  ].join("\n");
  const parsed = ab.parseAbJsonl(text);
  assert.equal(parsed.records.length, 2);
  assert.equal(parsed.errors.length, 2);
  assert.equal(parsed.errors[0].line, 4);
  assert.equal(parsed.errors[1].line, 5);
  assert.match(parsed.errors[0].message, /JSON/);
  assert.match(parsed.errors[1].message, /схеме/);
});

check("hashPrompt детерминирован и короткий", () => {
  const first = ab.hashPrompt("Прочитай README");
  const second = ab.hashPrompt("Прочитай README");
  assert.equal(first, second);
  assert.equal(first.length, 12);
  assert.notEqual(first, ab.hashPrompt("Прочитай CHANGELOG"));
});

check("summarizeAbRecords группирует по модели и классу", () => {
  const rows = ab.summarizeAbRecords([
    record({ run: 1, gateDurationMs: 100, tokens: 10, costUsd: 0.001 }),
    record({ run: 2, gateDurationMs: 200, tokens: 20, costUsd: 0.002 }),
    record({ run: 3, status: "fail", gatePassed: false, gateExitCode: 1, gateDurationMs: 300, tokens: 30 }),
    record({ model: "ollama/mimo:9b", taskType: "triage", status: "error", gatePassed: false, gateExitCode: null, gateDurationMs: null, tokens: null, costUsd: null }),
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].model, "ollama/mimo:9b");
  assert.equal(rows[1].model, "ollama/qwen3:4b");

  const patch = rows[1];
  assert.equal(patch.taskType, "patch");
  assert.equal(patch.runs, 3);
  assert.equal(patch.passes, 2);
  assert.equal(patch.fails, 1);
  assert.equal(patch.errors, 0);
  assert.equal(patch.passRate, 0.667);
  assert.equal(patch.avgGateDurationMs, 200);
  assert.equal(patch.p95GateDurationMs, 300);
  assert.equal(patch.toolCallInvalid, 0);
  assert.equal(patch.tokens, 60);
  assert.equal(patch.costUsd, 0.004);

  const triage = rows[0];
  assert.equal(triage.errors, 1);
  assert.equal(triage.avgGateDurationMs, null);
  assert.equal(triage.p95GateDurationMs, null);
});

check("renderAbTable рисует шапку, строки и пустую таблицу", () => {
  const rows = ab.summarizeAbRecords([record()]);
  const table = ab.renderAbTable(rows);
  assert.match(table, /Модель/);
  assert.match(table, /ollama\/qwen3:4b/);
  assert.match(table, /100%/);
  assert.match(table, /\| 1 \| 1 \| 0 \| 0 \|/);

  const empty = ab.renderAbTable([]);
  assert.match(empty, /Модель/);
  assert.match(empty, /\| — \| — \| 0 \|/);
});

check("replaceAbTable вставляет блок и сохраняет окружающий текст", () => {
  const initial = "# Документ\n\nТекст до.\n";
  const table = ab.renderAbTable(ab.summarizeAbRecords([record()]));
  const once = ab.replaceAbTable(initial, table);
  assert.ok(once.includes(ab.AB_TABLE_START));
  assert.ok(once.includes(ab.AB_TABLE_END));
  assert.ok(once.includes("Текст до."));

  const twice = ab.replaceAbTable(once, table);
  assert.equal(twice, once);
});

check("replaceAbTable заменяет старую таблицу между маркерами", () => {
  const oldTable = `${ab.AB_TABLE_START}\nстарое\n${ab.AB_TABLE_END}`;
  const markdown = `до\n${oldTable}\nпосле`;
  const next = ab.replaceAbTable(markdown, "новая таблица");
  assert.equal(next, `до\n${ab.AB_TABLE_START}\nновая таблица\n${ab.AB_TABLE_END}\nпосле`);
  assert.equal(next.includes("старое"), false);
});

check("extractAbTable возвращает блок или null", () => {
  const markdown = `до\n${ab.AB_TABLE_START}\nтаблица\n${ab.AB_TABLE_END}\nпосле`;
  const block = ab.extractAbTable(markdown);
  assert.equal(block, `${ab.AB_TABLE_START}\nтаблица\n${ab.AB_TABLE_END}`);
  assert.equal(ab.extractAbTable("без маркеров"), null);
});

check("gateOutcomesToAbRecords импортирует pass и fail", () => {
  const records = ab.gateOutcomesToAbRecords([
    {
      runId: "r1",
      taskType: "patch",
      verdict: "pass",
      attemptsToPass: 1,
      firstPass: 1,
      createdAt: "2026-12-08T10:00:00.000Z",
      tokens: 42,
      costUsd: 0.01,
      modelVersion: "ollama/qwen3:4b",
    },
    {
      runId: "r2",
      taskType: "triage",
      verdict: "fail",
      attemptsToPass: 2,
      firstPass: 0,
      createdAt: "2026-12-08T11:00:00.000Z",
    },
  ]);
  assert.equal(records.length, 2);
  assert.equal(records[0].status, "pass");
  assert.equal(records[0].gateDurationMs, null);
  assert.equal(records[0].tokens, 42);
  assert.equal(records[1].status, "fail");
  assert.equal(records[1].gateExitCode, 1);
  assert.match(records[1].error, /attempts: 2/);
});

check("formatAbSummaryText сообщает об отсутствии данных", () => {
  assert.match(ab.formatAbSummaryText([]), /нет данных/);
  const text = ab.formatAbSummaryText(ab.summarizeAbRecords([record()]));
  assert.match(text, /qwen3:4b/);
  assert.match(text, /pass 1\/1/);
});

console.log(`\n${passed} checks passed`);
