/**
 * ST-121.3: экспорт gate-passed прогонов в JSONL.
 * Запуск: node test/unit/test-dataset-export.mjs (после npm run build).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const mod = await import("../../dist/core/dataset-export.js");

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

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY).toISOString();
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const PROMPT = "Обнови функцию parse() и добавь тест на пустой ввод.";
const PROMPT_HASH = sha256(PROMPT);

const LOG_WITH_DIFF = [
  "[agent-steward] stage: apply",
  "[stage:gate] запуск объективного гейта",
  "diff --git a/src/parse.ts b/src/parse.ts",
  "index 1111111..2222222 100644",
  "--- a/src/parse.ts",
  "+++ b/src/parse.ts",
  "@@ -1,2 +1,2 @@",
  "-const parsed = parse(input);",
  "+const parsed = parse(String(input));",
  "",
  "[agent-steward] задача завершена",
].join("\r\n");

function makeRow(overrides = {}) {
  return {
    outcomeKey: "run-1:TASK:diff:pass:1",
    taskType: "patch",
    stepName: "TASK",
    gateType: "diff",
    verdict: "pass",
    attemptsToPass: 1,
    firstPass: 1,
    evidencePath: "C:\\logs\\task.log",
    gateHash: "gate-hash",
    policyHash: "policy-hash",
    promptHash: PROMPT_HASH,
    modelVersion: "qwen3:4b",
    executor: "local",
    runId: "run-1",
    createdAt: daysAgo(2),
    ...overrides,
  };
}

const tasks = [{ name: "TASK", prompt: PROMPT }];
const readEvidence = (file) => (file.endsWith("task.log") ? LOG_WITH_DIFF : null);

check("extractUnifiedDiff извлекает diff из лога и нормализует CRLF", () => {
  const extracted = mod.extractUnifiedDiff(LOG_WITH_DIFF);
  assert.equal(extracted.truncated, false);
  assert.match(extracted.diff ?? "", /^diff --git a\/src\/parse\.ts/);
  assert.match(extracted.diff ?? "", /@@ -1,2 \+1,2 @@/);
  assert.doesNotMatch(extracted.diff ?? "", /\[agent-steward\]/);
  assert.doesNotMatch(extracted.diff ?? "", /\r/);
});

check("extractUnifiedDiff без ханка возвращает null", () => {
  assert.equal(mod.extractUnifiedDiff("--- a/x\n+++ b/x\nplain text").diff, null);
  assert.equal(mod.extractUnifiedDiff("[log] nothing").diff, null);
  assert.equal(mod.extractUnifiedDiff(null).diff, null);
});

check("buildDatasetExport: проверенный промпт, diff и gate-passed", () => {
  const result = mod.buildDatasetExport({ gateOutcomes: [makeRow()], tasks, options: { readEvidence } });
  assert.equal(result.exported, 1);
  const sample = result.samples[0];
  assert.equal(sample.prompt, PROMPT);
  assert.equal(sample.promptStatus, "verified");
  assert.equal(sample.taskName, "TASK");
  assert.equal(sample.diffStatus, "included");
  assert.match(sample.diff ?? "", /\+const parsed = parse\(String\(input\)\);/);
  assert.equal(sample.gate.verdict, "pass");
  assert.equal(sample.gate.firstPass, true);
  assert.equal(sample.evidencePath, "C:\\logs\\task.log");
  assert.match(sample.sampleId, /^ds-[0-9a-f]{12}$/);
});

check("промпт не подставляется при несовпадении promptHash", () => {
  const result = mod.buildDatasetExport({
    gateOutcomes: [makeRow({ promptHash: "deadbeef" })],
    tasks,
    options: { readEvidence },
  });
  assert.equal(result.samples[0].prompt, null);
  assert.equal(result.samples[0].promptStatus, "missing");
});

check("без promptHash промпт берётся по имени со статусом unverified", () => {
  const result = mod.buildDatasetExport({
    gateOutcomes: [makeRow({ promptHash: null })],
    tasks,
    options: { readEvidence },
  });
  assert.equal(result.samples[0].prompt, PROMPT);
  assert.equal(result.samples[0].promptStatus, "unverified");
});

check("экспортируются только pass, без дублей и с фильтрами", () => {
  const rows = [
    makeRow({ outcomeKey: "a", createdAt: daysAgo(3) }),
    makeRow({ outcomeKey: "a", createdAt: daysAgo(3) }),
    makeRow({ outcomeKey: "b", verdict: "suspicious-pass" }),
    makeRow({ outcomeKey: "c", verdict: "fail" }),
    makeRow({ outcomeKey: "d", taskName: "OTHER", stepName: "OTHER", createdAt: daysAgo(1) }),
    makeRow({ outcomeKey: "e", modelVersion: "Qwen3:4B", createdAt: daysAgo(1) }),
  ];
  const all = mod.buildDatasetExport({ gateOutcomes: rows, tasks, options: { readEvidence } });
  assert.equal(all.gatePassed, 4);
  assert.equal(all.exported, 3);
  assert.equal(all.rowsConsidered, 6);
  const taskFiltered = mod.buildDatasetExport({
    gateOutcomes: rows,
    tasks,
    options: { readEvidence, taskName: "task", model: "QWEN3:4b", limit: 1 },
  });
  assert.equal(taskFiltered.exported, 1);
  assert.equal(taskFiltered.samples[0].createdAt, rows[5].createdAt);
});

check("days отсекает старые строки, strict считает пропуски", () => {
  const rows = [
    makeRow({ outcomeKey: "recent", createdAt: daysAgo(2) }),
    makeRow({ outcomeKey: "old", createdAt: daysAgo(45) }),
  ];
  const result = mod.buildDatasetExport({ gateOutcomes: rows, tasks, options: { days: 30, readEvidence } });
  assert.equal(result.exported, 1);
  assert.equal(result.samples[0].createdAt, rows[0].createdAt);

  const strict = mod.buildDatasetExport({
    gateOutcomes: [
      makeRow({ outcomeKey: "no-prompt", promptHash: "bad" }),
      makeRow({ outcomeKey: "no-diff", evidencePath: "C:\\logs\\missing.log" }),
    ],
    tasks,
    options: { strict: true, readEvidence },
  });
  assert.equal(strict.exported, 0);
  assert.equal(strict.skippedMissingPrompt, 1);
  assert.equal(strict.skippedMissingDiff, 1);
});

check("JSONL: одна строка на сэмпл, детерминированный sampleId", () => {
  const rows = [makeRow({ outcomeKey: "z" }), makeRow({ outcomeKey: "a" })];
  const direct = mod.buildDatasetExport({ gateOutcomes: rows, tasks, options: { readEvidence } });
  const reversed = mod.buildDatasetExport({ gateOutcomes: [...rows].reverse(), tasks, options: { readEvidence } });
  assert.deepEqual(
    direct.samples.map((sample) => sample.sampleId),
    reversed.samples.map((sample) => sample.sampleId),
  );
  const jsonl = mod.toDatasetJsonl(direct.samples);
  assert.ok(jsonl.endsWith("\n"));
  const lines = jsonl.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).kind, "dataset-sample");
  assert.equal(mod.toDatasetJsonl([]), "");
});

check("formatDatasetExportSummary содержит счётчики и ST-121.3", () => {
  const result = mod.buildDatasetExport({ gateOutcomes: [makeRow()], tasks, options: { readEvidence } });
  const text = mod.formatDatasetExportSummary(result);
  assert.match(text, /ST-121\.3/);
  assert.match(text, /1 сэмпл/);
  assert.match(text, /промпт: 1\/1, diff: 1\/1/);
});

check("CR-33: снапшот промпта верифицируется без живых определений задач", () => {
  const strict = mod.buildDatasetExport({
    gateOutcomes: [makeRow({ promptSnapshot: PROMPT, evidenceSnapshot: LOG_WITH_DIFF })],
    tasks: [],
    options: { strict: true },
  });
  assert.equal(strict.exported, 1);
  assert.equal(strict.samples[0].prompt, PROMPT);
  assert.equal(strict.samples[0].promptStatus, "verified");
  assert.equal(strict.samples[0].diffStatus, "included");
});

check("CR-33: снапшот с несовпадающим хэшем игнорируется целиком", () => {
  const result = mod.buildDatasetExport({
    gateOutcomes: [makeRow({ promptSnapshot: "подменённый промпт" })],
    tasks: [],
    options: { readEvidence },
  });
  assert.equal(result.samples[0].prompt, null);
  assert.equal(result.samples[0].promptStatus, "missing");
});

check("CR-33: evidence-снапшот даёт diff без файла evidence", () => {
  const result = mod.buildDatasetExport({
    gateOutcomes: [makeRow({ evidencePath: "C:\\logs\\missing.log", evidenceSnapshot: LOG_WITH_DIFF })],
    tasks,
    options: {},
  });
  assert.equal(result.samples[0].diffStatus, "included");
  assert.match(result.samples[0].diff ?? "", /\+const parsed = parse\(String\(input\)\);/);
});

check("CR-33: снапшот без promptHash — unverified, не missing", () => {
  const result = mod.buildDatasetExport({
    gateOutcomes: [makeRow({ promptHash: null, promptSnapshot: PROMPT })],
    tasks: [],
    options: { readEvidence },
  });
  assert.equal(result.samples[0].prompt, PROMPT);
  assert.equal(result.samples[0].promptStatus, "unverified");
});

const FEATURES = {
  schemaVersion: "1",
  capturedAt: "2026-12-18T00:00:00.000Z",
  taskType: "patch",
  repoHash: "abc123",
  gatePresent: true,
  gateType: "diff",
  sensitivity: "R1",
  routedToCloud: false,
  providerId: "ollama",
  modelId: "qwen3:4b",
};

check("HYB-4.1: feature-snapshot происхождения проверяется и попадает в сэмпл", () => {
  const result = mod.buildDatasetExport({
    gateOutcomes: [makeRow({ featuresSnapshot: JSON.stringify(FEATURES) })],
    tasks,
    options: { readEvidence },
  });
  const sample = result.samples[0];
  assert.equal(sample.featuresStatus, "verified");
  assert.equal(sample.features?.taskType, "patch");
  assert.equal(sample.features?.providerId, "ollama");
  assert.equal(sample.features?.modelId, "qwen3:4b");
  assert.equal(sample.features?.routedToCloud, false);
  assert.match(sample.featuresHash ?? "", /^[0-9a-f]{64}$/);
  assert.match(mod.formatDatasetExportSummary(result), /features: 1\/1/);
});

check("HYB-4.1: битый или чужой feature-snapshot → invalid, отсутствие → missing", () => {
  const result = mod.buildDatasetExport({
    gateOutcomes: [
      makeRow({ outcomeKey: "broken", featuresSnapshot: "{not json" }),
      makeRow({ outcomeKey: "foreign", featuresSnapshot: JSON.stringify({ schemaVersion: "999", capturedAt: "x" }) }),
      makeRow({ outcomeKey: "absent" }),
    ],
    tasks,
    options: { readEvidence },
  });
  assert.equal(result.samples.length, 3);
  const broken = result.samples.find((sample) => sample.featuresStatus === "invalid");
  assert.ok(broken);
  assert.equal(broken.features, null);
  assert.equal(broken.featuresHash, null);
  const missing = result.samples.find((sample) => sample.featuresStatus === "missing");
  assert.ok(missing);
  assert.equal(missing.features, null);
  const invalidCount = result.samples.filter((sample) => sample.featuresStatus === "invalid").length;
  assert.equal(invalidCount, 2);
});

check("HYB-4.1: flake/infra_fail не становятся success-сэмплами", () => {
  const result = mod.buildDatasetExport({
    gateOutcomes: [
      makeRow({ outcomeKey: "ok", verdict: "pass", featuresSnapshot: JSON.stringify(FEATURES) }),
      makeRow({ outcomeKey: "flake", verdict: "flake", firstPass: 1, featuresSnapshot: JSON.stringify(FEATURES) }),
      makeRow({ outcomeKey: "infra", verdict: "infra_fail", firstPass: 1 }),
    ],
    tasks,
    options: { readEvidence },
  });
  assert.equal(result.rowsConsidered, 3);
  assert.equal(result.gatePassed, 1);
  assert.equal(result.exported, 1);
  assert.equal(result.samples[0].gate.verdict, "pass");
  assert.equal(result.samples[0].featuresStatus, "verified");
});

console.log(`\n${passed} checks passed`);
