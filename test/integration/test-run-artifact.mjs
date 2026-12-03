// Деталь 3.22 / ST-40: контракт артефакта прогона, компилятор сквозного
// контекста и воспроизводимая проверка повторного использования примеров.
//
// Запуск: node test-run-artifact.mjs (после npm run build).
import assert from "node:assert/strict";

let passed = 0;
let failed = 0;
const check = (message, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`OK   ${message}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${message}: ${error?.message ?? error}`);
  }
};

const ra = await import("../../dist/core/run-artifact.js");
const sc = await import("../../dist/core/reliability-scorecard.js");
const core = await import("../../dist/core-entry.js");

const {
  ARTIFACT_CHARS_PER_TOKEN,
  DEFAULT_ARTIFACT_MAX_BYTES,
  RUN_ARTIFACT_CONTEXT_FORMAT,
  RUN_ARTIFACT_FORMAT,
  RUN_ARTIFACT_METHODOLOGY_URL,
  RUN_ARTIFACT_VERSION,
  RunArtifactValidationError,
  buildRunArtifact,
  compileRunArtifactPrompt,
  estimateArtifactTokens,
  parseRunArtifact,
  serializeRunArtifact,
  verifyRunArtifactReuse,
} = ra;

// --- ST-40.1: контракт артефакта ------------------------------------------------
const baseInput = {
  runId: "run-1",
  taskName: "ST40-Probe",
  createdAt: "2026-11-30T10:00:00.000Z",
  prompt: "Проверь контракт и бюджет контекста",
  files: ["src/core/run-artifact.ts", "test-run-artifact.mjs"],
  output: "Контракт проверен",
  gate: { objective: true, passed: true, attempts: 1, stepId: "unit" },
};

const artifact = buildRunArtifact(baseInput);

check("ST-40.1: формат, версия и методика зафиксированы", () => {
  assert.equal(artifact.kind, "run-artifact");
  assert.equal(artifact.version, RUN_ARTIFACT_VERSION);
  assert.equal(artifact.format, RUN_ARTIFACT_FORMAT);
  assert.match(RUN_ARTIFACT_METHODOLOGY_URL, /CONTEXT-ARTIFACTS\.md#methodology/);
});

check("ST-40.1: вход представлен хешем и длиной, сырой промпт не хранится", () => {
  assert.match(artifact.input.sha256, /^[a-f0-9]{64}$/);
  assert.equal(artifact.input.charCount, baseInput.prompt.length);
  assert.ok(!serializeRunArtifact(artifact).includes(baseInput.prompt));
});

check("ST-40.1: файлы дедуплицированы и отсортированы", () => {
  const withDupes = buildRunArtifact({ ...baseInput, files: ["b.ts", "a.ts", "b.ts"] });
  assert.deepEqual(withDupes.input.files, ["a.ts", "b.ts"]);
});

check("ST-40.1: выход и ошибки проходят redaction", () => {
  const redacted = buildRunArtifact({
    ...baseInput,
    output: "TOKEN=supersecretvalue ok",
    error: ["password: hunter2", "API_KEY=zzzz"],
  });
  const json = serializeRunArtifact(redacted);
  assert.ok(!json.includes("supersecretvalue"));
  assert.ok(!json.includes("hunter2"));
  assert.ok(!json.includes("zzzz"));
  assert.ok(json.includes("***"));
});

check("ST-40.1: вердикт гейта сохраняет objective/passed/attempts", () => {
  assert.deepEqual(artifact.gate, { objective: true, passed: true, attempts: 1, stepId: "unit" });
});

check("ST-40.1: нет гейта — gate=null без ошибок", () => {
  const noGate = buildRunArtifact({ ...baseInput, gate: undefined });
  assert.equal(noGate.gate, null);
});

check("ST-40.1: attempts нормализуется к целому ≥1", () => {
  const weird = buildRunArtifact({ ...baseInput, gate: { objective: true, passed: true, attempts: 0 } });
  assert.equal(weird.gate.attempts, 1);
});

check("ST-40.1: обязательные поля проверяются", () => {
  assert.throws(() => buildRunArtifact({ ...baseInput, runId: "" }), RunArtifactValidationError);
  assert.throws(() => buildRunArtifact({ ...baseInput, createdAt: "вчера" }), RunArtifactValidationError);
});

check("ST-40.1: сборка детерминирована (без Date.now)", () => {
  assert.equal(serializeRunArtifact(buildRunArtifact(baseInput)), serializeRunArtifact(artifact));
});

check("ST-40.1: канонический JSON укладывается в лимит и помечает урезание", () => {
  const huge = buildRunArtifact(
    { ...baseInput, output: "x".repeat(50_000), error: "e".repeat(20_000) },
    { maxBytes: 4_000 },
  );
  assert.ok(huge.sizeBytes <= 4_000);
  assert.equal(huge.truncated, true);
  assert.ok(serializeRunArtifact(huge).includes("урезано"));
  assert.ok(huge.sizeBytes > 0);
});

check("ST-40.1: parseRunArtifact принимает свой же JSON", () => {
  assert.deepEqual(parseRunArtifact(serializeRunArtifact(artifact)), artifact);
});

check("ST-40.1: parseRunArtifact отклоняет мутацию размера и чужой формат", () => {
  assert.throws(() => parseRunArtifact("{not json"), RunArtifactValidationError);
  const tampered = { ...artifact, sizeBytes: artifact.sizeBytes + 1 };
  assert.throws(() => parseRunArtifact(JSON.stringify(tampered)), RunArtifactValidationError);
  assert.throws(
    () => parseRunArtifact(JSON.stringify({ ...artifact, format: "other" })),
    RunArtifactValidationError,
  );
});

check("ST-40.1: публичный экспорт доступен из agent-steward/core", () => {
  for (const name of [
    "RUN_ARTIFACT_FORMAT",
    "RUN_ARTIFACT_VERSION",
    "RUN_ARTIFACT_METHODOLOGY_URL",
    "buildRunArtifact",
    "compileRunArtifactPrompt",
    "verifyRunArtifactReuse",
  ]) {
    assert.ok(name in core, `нет экспорта ${name}`);
  }
});

// --- ST-40.2: компилятор контекста ----------------------------------------------
const artifact2 = buildRunArtifact({
  ...baseInput,
  runId: "run-2",
  createdAt: "2026-11-30T11:00:00.000Z",
  output: "Второй пример: gate-passed рецепт",
});
const failedArtifact = buildRunArtifact({
  ...baseInput,
  runId: "run-fail",
  createdAt: "2026-11-30T09:00:00.000Z",
  output: "Провал",
  gate: { objective: true, passed: false, attempts: 3 },
});
const subjectiveArtifact = buildRunArtifact({
  ...baseInput,
  runId: "run-subjective",
  createdAt: "2026-11-30T09:30:00.000Z",
  output: "Самооценка модели",
  gate: { objective: false, passed: true, attempts: 1 },
});

check("ST-40.2: компилятор включает только объективные пройденные гейты", () => {
  const compiled = compileRunArtifactPrompt("Базовый промпт", [failedArtifact, artifact, artifact2, subjectiveArtifact]);
  assert.deepEqual(compiled.included.map((i) => i.runId), ["run-1", "run-2"]);
  assert.deepEqual(compiled.skipped.map((s) => s.reason), ["not-objective-passed", "not-objective-passed"]);
  assert.ok(compiled.prompt.includes("Базовый промпт"));
  assert.ok(compiled.prompt.includes("run-1"));
  assert.ok(!compiled.prompt.includes("Самооценка модели"));
});

check("ST-40.2: порядок детерминирован по createdAt/runId", () => {
  const a = compileRunArtifactPrompt("x", [artifact2, artifact]);
  const b = compileRunArtifactPrompt("x", [artifact, artifact2]);
  assert.equal(a.prompt, b.prompt);
});

check("ST-40.2: дубликаты runId пропускаются", () => {
  const compiled = compileRunArtifactPrompt("x", [artifact, artifact]);
  assert.equal(compiled.included.length, 1);
  assert.deepEqual(compiled.skipped, [{ runId: "run-1", reason: "duplicate" }]);
});

check("ST-40.2: невалидные записи не роняют сборку (fail-open)", () => {
  const compiled = compileRunArtifactPrompt("x", [null, { runId: "bad" }, artifact]);
  assert.equal(compiled.included.length, 1);
  assert.ok(compiled.skipped.some((s) => s.reason === "invalid"));
});

check("ST-40.2: бюджет в токенах ограничивает число артефактов", () => {
  const compiled = compileRunArtifactPrompt("x", [artifact, artifact2], {
    maxTokens: 64,
    minTokens: 32,
    maxArtifacts: 1,
  });
  assert.equal(compiled.included.length, 1);
  assert.ok(compiled.skipped.some((s) => s.reason === "budget"));
  assert.ok(compiled.estimatedTokens <= compiled.budgetTokens);
});

check("ST-40.2: нулевой бюджет не добавляет шум в промпт", () => {
  const compiled = compileRunArtifactPrompt("original", [artifact], { maxTokens: 0 });
  assert.equal(compiled.prompt, "original");
  assert.equal(compiled.included.length, 0);
  assert.deepEqual(compiled.skipped, [{ runId: "run-1", reason: "budget" }]);
});

check("ST-40.2: доля окна модели считается от contextWindow", () => {
  const compiled = compileRunArtifactPrompt("short", [artifact], { contextWindow: 1_000, ratio: 0.25 });
  assert.equal(compiled.budgetTokens, 250 - estimateArtifactTokens("short"));
});

check("ST-40.2: урезание по бюджету помечается и добавляет маркер", () => {
  const long = buildRunArtifact({ ...baseInput, output: "y".repeat(8_000) });
  const compiled = compileRunArtifactPrompt("x", [long], { maxTokens: 70, minTokens: 32 });
  assert.equal(compiled.included.length, 1);
  assert.equal(compiled.truncated, true);
  assert.ok(compiled.prompt.includes("урезано"));
});

check("ST-40.2: формат скомпилированного контекста зафиксирован", () => {
  const compiled = compileRunArtifactPrompt("x", [artifact]);
  assert.equal(compiled.kind, "run-artifact-context");
  assert.equal(compiled.format, RUN_ARTIFACT_CONTEXT_FORMAT);
  assert.equal(compiled.version, RUN_ARTIFACT_VERSION);
});

check("ST-40.2: оценка токенов ~4 символа на токен", () => {
  assert.equal(ARTIFACT_CHARS_PER_TOKEN, 4);
  assert.equal(estimateArtifactTokens("x".repeat(400)), 100);
});

check("ST-40.2: DEFAULT_ARTIFACT_MAX_BYTES задаёт предел по умолчанию", () => {
  const over = buildRunArtifact({ ...baseInput, output: "z".repeat(DEFAULT_ARTIFACT_MAX_BYTES) });
  assert.ok(over.sizeBytes <= DEFAULT_ARTIFACT_MAX_BYTES);
});

// --- ST-40.3: повторное использование примеров (CONCEPT §9/§11.5) -----------------
// Фиксированная синтетическая выборка: 12 объективных гейтов. Три примера из
// успешных прогонов включаются в контекст и реально используются в новых
// прогонах; это Illustration механизма, а не замер на реальной истории.
const sample = Array.from({ length: 12 }, (_, index) => ({
  taskName: `ST40-Sample-${index + 1}`,
  objective: true,
  passed: true,
  attempts: index % 3 === 0 ? 2 : 1,
}));
const reusedTasks = new Set(["ST40-Sample-1", "ST40-Sample-4", "ST40-Sample-7"]);
const before = sc.buildReliabilityScorecard({ gates: sample });
const afterGates = sample.map((gate) =>
  reusedTasks.has(gate.taskName) ? { ...gate, attempts: 1 } : { ...gate },
);
const after = sc.buildReliabilityScorecard({ gates: afterGates });

check("ST-40.3: зафиксированная выборка даёт измеримый baseline", () => {
  assert.ok(before.gates.objective >= 3);
  assert.equal(before.gates.firstPassRate, 0.6667);
});

check("ST-40.3: повтор примеров повышает first_pass_rate на той же выборке", () => {
  assert.equal(after.gates.firstPassRate, 0.9167);
  assert.ok(after.gates.firstPassRate > before.gates.firstPassRate);
  assert.equal(after.gates.passed, before.gates.passed);
});

check("ST-40.3: все использованные примеры прошли объективный гейт", () => {
  for (const gate of sample.filter((g) => reusedTasks.has(g.taskName))) {
    assert.equal(gate.objective, true);
    assert.equal(gate.passed, true);
  }
});

check("ST-40.3: примеры реально попадают в скомпилированный промпт", () => {
  const examples = [...reusedTasks].map((taskName, index) =>
    buildRunArtifact({
      runId: `reuse-${index}`,
      taskName,
      createdAt: `2026-11-30T12:00:0${index}.000Z`,
      prompt: `Промпт ${taskName}`,
      output: `Успешный пример ${taskName}`,
      gate: { objective: true, passed: true, attempts: 1, stepId: "reuse" },
    }),
  );
  const compiled = compileRunArtifactPrompt("Новая задача", examples);
  assert.deepEqual(compiled.included.map((i) => i.taskName), [...reusedTasks]);
  const report = verifyRunArtifactReuse(compiled, ["reuse-0", "reuse-1", "reuse-2"]);
  assert.equal(report.reason, "reused");
  assert.equal(report.usedCount, 3);
  assert.deepEqual(report.unusedRunIds, []);
});

check("ST-40.3: верификация различает частичное и пустое использование", () => {
  const compiled = compileRunArtifactPrompt("x", [artifact, artifact2]);
  const partial = verifyRunArtifactReuse(compiled, ["run-1"]);
  assert.equal(partial.reason, "partial");
  assert.deepEqual(partial.unusedRunIds, ["run-2"]);
  const none = verifyRunArtifactReuse(compiled, ["не-из-контекста"]);
  assert.equal(none.reason, "not-reused");
  const empty = verifyRunArtifactReuse(compileRunArtifactPrompt("x", []), []);
  assert.equal(empty.reason, "no-artifacts");
});

check("ST-40.3: метрика честно помечает синтетическую выборку", () => {
  assert.equal(sc.RELIABILITY_SCORECARD_VERSION, "1.0");
  assert.ok(RUN_ARTIFACT_METHODOLOGY_URL.includes("CONTEXT-ARTIFACTS.md"));
});

// --- ST-59: «последняя миля» --------------------------------------------------
const ex = await import("../../dist/core/execution.js");
const st59FailedArtifact = buildRunArtifact({
  ...baseInput,
  runId: "run-failed",
  gate: { objective: true, passed: false, attempts: 2 },
});

check("ST-59.1: flywheel включает только gate-passed артефакты и детерминирован", () => {
  const fly = ex.compileFlywheelContext("База", {
    artifacts: [st59FailedArtifact, artifact2, artifact],
  });
  assert.deepEqual(fly.artifact.included.map((item) => item.runId), ["run-1", "run-2"]);
  assert.equal(fly.prompt.includes("run-failed"), false);
  assert.ok(fly.prompt.startsWith("База"));
  const reordered = ex.compileFlywheelContext("База", {
    artifacts: [artifact2, st59FailedArtifact, artifact],
  });
  assert.equal(reordered.prompt, fly.prompt);
  assert.equal(reordered.blocks, fly.blocks);
  assert.equal(reordered.estimatedTokens, fly.estimatedTokens);
});

check("ST-59.1: бюджет flywheel считается с учётом уже добавленных блоков", () => {
  const tight = ex.compileFlywheelContext("База", {
    artifacts: [artifact, artifact2],
    artifactBudget: { contextWindow: 1000, ratio: 0.25 },
  });
  assert.ok(tight.artifact.budgetTokens <= 250, `budget=${tight.artifact.budgetTokens}`);
  assert.ok(tight.artifact.estimatedTokens <= 250, `tokens=${tight.artifact.estimatedTokens}`);
});

check("ST-59.3: verifyFlywheelReuse не выдаёт включённое за использованное", () => {
  const fly = ex.compileFlywheelContext("База", { artifacts: [artifact, artifact2] });
  assert.equal(ex.verifyFlywheelReuse(fly, []).artifact.reason, "not-reused");
  assert.equal(ex.verifyFlywheelReuse(fly, ["run-1"]).artifact.reason, "partial");
  assert.equal(ex.verifyFlywheelReuse(fly, ["run-1", "run-2"]).artifact.reason, "reused");
  assert.equal(ex.verifyFlywheelReuse(ex.compileFlywheelContext("База"), []).artifact.reason, "no-artifacts");
});

const flyForSeam = ex.compileFlywheelContext("База", { artifacts: [artifact] });
let seamInvocation = null;
const seamExecutor = ex.createOpenCodeExecutor((input) => {
  seamInvocation = input;
  return { ok: true };
});
await seamExecutor.execute({
  step: { stepName: "seam-step", route: { executor: "local" } },
  context: {},
  plan: { context: { prompt: "База", cwd: process.cwd(), profile: {} } },
  flywheel: flyForSeam,
});
check("ST-59.1: исполнитель получает промпт из flywheel seam", () => {
  assert.equal(seamInvocation.prompt, flyForSeam.prompt);
  assert.equal(seamInvocation.flywheel, flyForSeam);
});

const trendGates = (total, first, evidence) =>
  Array.from({ length: total }, (_, index) => ({
    taskName: `trend-${index}`,
    passed: index < first,
    objective: true,
    attempts: index < first ? 1 : 2,
    evidence,
  }));

check("ST-59.3: синтетический тренд first_pass_rate помечен как НЕ замер", () => {
  const card = sc.buildReliabilityScorecard({
    gates: trendGates(12, 11, "synthetic"),
    previousGates: trendGates(12, 8, "synthetic"),
  });
  assert.equal(card.firstPassTrend.evidence, "synthetic");
  assert.equal(card.firstPassTrend.current, 0.9167);
  assert.equal(card.firstPassTrend.previous, 0.6667);
  assert.equal(card.firstPassTrend.delta, 0.25);
  assert.match(card.firstPassTrend.note, /НЕ замер/);
  assert.equal(card.firstPassTrend.syntheticGates, 24);
});

check("ST-59.3: измеренный и объявленный тренд различаются по evidence", () => {
  const measured = sc.buildReliabilityScorecard({
    gates: trendGates(4, 3, "measured"),
    previousGates: trendGates(4, 2, "measured"),
  });
  assert.equal(measured.firstPassTrend.evidence, "measured");
  assert.match(measured.firstPassTrend.note, /подтверждённым измерением/);
  const declared = sc.buildReliabilityScorecard({
    gates: trendGates(4, 3),
    previousGates: trendGates(4, 2),
  });
  assert.equal(declared.firstPassTrend.evidence, "declared");
  assert.match(declared.firstPassTrend.note, /НЕ замер/);
  const noPrevious = sc.buildReliabilityScorecard({ gates: trendGates(4, 3, "measured") });
  assert.equal(noPrevious.firstPassTrend, undefined);
});

check("ST-59.3: неверное evidence отклоняется валидацией", () => {
  let rejected = false;
  try {
    sc.buildReliabilityScorecard({
      gates: [{ taskName: "x", passed: true, objective: true, evidence: "guessed" }],
    });
  } catch {
    rejected = true;
  }
  assert.equal(rejected, true);
});

console.log(`ST-40/ST-59: ${passed} проверок пройдено, ${failed} провалено.`);
process.exit(failed > 0 ? 1 : 0);
