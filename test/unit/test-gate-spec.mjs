// PROD-7: Gate Spec 2.0 + каталог (волна B2).
//
// Проверяем:
//  1. Нормализацию: старая строка qualityGate, объект, слияние со старыми полями
//     задачи без миграции; неизвестные ключи и «hard»-семантика отклоняются;
//  2. Проекцию на legacy-поля (shell→qualityGate, answerContains→answerExpect,
//     filesExist→filesCreate) и стабильный gateTypeKey;
//  3. Жёсткие assertions (ответ/файлы) на инжектированной ФС;
//  4. Advisory-семантику: все статусы + инвариант «семантика не перебивает
//     объективный вердикт» + отдельная запись kind=semantic-advisory;
//  5. Каталог/детект по стеку (фейковая ФС + реальный репозиторий);
//  6. Pipeline: валидация gateSpec шага/defaults и маппинг в задачу;
//  7. Физический CLI на temp-каталоге: detect/spec/evaluate, exit-коды 0/1/2.
//
// Запуск: node test/unit/test-gate-spec.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "../..");
const cli = path.join(root, "dist", "cli.js");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-gate-spec-"));
process.env.OPENCODE_SCHEDULER_DB = path.join(tempRoot, "scheduler.db");
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "home");

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exitCode = 1;
  } else {
    console.log("OK: " + msg);
  }
};
const eq = (actual, expected, msg) =>
  assert(actual === expected, `${msg} (ожидалось ${JSON.stringify(expected)}, получено ${JSON.stringify(actual)})`);

const {
  GATE_SPEC_SCHEMA_VERSION,
  normalizeGateSpec,
  gateSpecFromLegacyFields,
  toLegacyGateFields,
  gateTypeKey,
  evaluateGateAssertions,
  evaluateSemanticAdvisory,
  combineGateVerdict,
  buildSemanticGateRecord,
  detectGateCatalog,
  buildGateSpecFromCatalog,
  listGateCatalog,
} = await import("../../dist/core/gate-spec.js");
const { validatePipelineSpec } = await import("../../dist/core/pipeline-spec.js");
const { pipelineSpecToTasks, tasksToPipelineSpec } = await import("../../dist/core/pipeline-map.js");
const { parseImportJson } = await import("../../dist/task-transfer.js");

// --- 1. Нормализация и обратная совместимость --------------------------------
{
  const fromString = normalizeGateSpec("npm test");
  assert(fromString.ok, "строка-гейт нормализуется");
  eq(fromString.ok && fromString.spec.shell, "npm test", "строка → shell");

  const empty = normalizeGateSpec(undefined);
  assert(empty.ok && Object.keys(empty.spec).length === 0, "undefined → пустая спека без ошибок");

  const merged = normalizeGateSpec(
    { assertions: { answerNotContains: ["SECRET"] }, semantic: { rubric: "без секретов" } },
    {
      qualityGate: "npm run lint",
      artifacts: [{ path: "report.json" }],
      answerExpect: ["готово"],
      filesCreate: ["out/report.json"],
    },
  );
  assert(merged.ok, "слияние новой спеки со старыми полями");
  if (merged.ok) {
    eq(merged.spec.shell, "npm run lint", "legacy qualityGate → shell");
    eq(merged.spec.assertions.answerContains[0], "готово", "legacy answerExpect → answerContains");
    eq(merged.spec.assertions.filesExist[0], "out/report.json", "legacy filesCreate → filesExist");
    eq(merged.spec.assertions.answerNotContains[0], "SECRET", "новая assertion сохранена");
    eq(merged.spec.artifacts[0].path, "report.json", "legacy artifacts сохранены");
    eq(merged.legacy.qualityGate, "npm run lint", "legacy-проекция: qualityGate");
    eq(merged.legacy.answerExpect[0], "готово", "legacy-проекция: answerExpect");
  }

  const unknown = normalizeGateSpec({ shell: "npm test", bogusKey: 1 });
  assert(!unknown.ok && unknown.errors.some((e) => e.includes("bogusKey")), "неизвестный ключ спеки отклоняется");

  const hardSemantic = normalizeGateSpec({ semantic: { rubric: "x", hard: true } });
  assert(!hardSemantic.ok, "semantic.hard запрещён (только advisory)");

  const badPath = normalizeGateSpec({ assertions: { filesExist: ["../etc/passwd"] } });
  assert(!badPath.ok, "filesExist с «..» отклоняется");

  const badArtifact = normalizeGateSpec({ artifacts: [{ format: "xml" }] });
  assert(!badArtifact.ok, "невалидный artifact (нет path, плохой format) отклоняется");

  const fromLegacy = gateSpecFromLegacyFields({ qualityGate: "make test", answerExpect: ["ok"] });
  eq(fromLegacy.shell, "make test", "gateSpecFromLegacyFields: shell");
  eq(toLegacyGateFields(fromLegacy).answerExpect[0], "ok", "обратная проекция answerExpect");
}

// --- 2. gateTypeKey ------------------------------------------------------------
{
  eq(gateTypeKey({ shell: "npm test" }), "npm test", "gateTypeKey = shell (как раньше в ledger)");
  eq(gateTypeKey({}, "ci lint"), "ci lint", "gateTypeKey fallback = имя шага");
  eq(gateTypeKey({ artifacts: [{ path: "r.json" }] }), "artifacts:r.json", "gateTypeKey по артефактам");
}

// --- 3. Жёсткие assertions ------------------------------------------------------
{
  const spec = {
    assertions: {
      answerContains: ["готово"],
      answerNotContains: ["секрет"],
      filesExist: ["out.txt"],
      filesMissing: ["tmp.txt"],
    },
  };
  const exists = (candidate) => candidate.endsWith("out.txt");
  const pass = evaluateGateAssertions(spec, { cwd: tempRoot, answerText: "всё готово", existsSync: exists });
  assert(pass.ok && pass.checks.length === 4, "assertions: все проверки проходят");

  const failAnswer = evaluateGateAssertions(spec, { cwd: tempRoot, answerText: "ничего не сделано", existsSync: exists });
  assert(!failAnswer.ok, "assertions: нет подстроки ответа → fail");

  const noAnswer = evaluateGateAssertions(spec, { cwd: tempRoot, existsSync: exists });
  assert(!noAnswer.ok, "assertions: ответ не предоставлен → fail, а не молчаливый pass");

  const failFile = evaluateGateAssertions(spec, {
    cwd: tempRoot,
    answerText: "готово",
    existsSync: () => false,
  });
  assert(!failFile.ok, "assertions: нет файла → fail");
}

// --- 4. Advisory-семантика ------------------------------------------------------
{
  const noSemantic = evaluateSemanticAdvisory({});
  eq(noSemantic.status, "not-configured", "без рубрики: not-configured");
  eq(noSemantic.overridesObjective, false, "overridesObjective всегда false");

  const spec = { semantic: { rubric: "отчёт полон", expectContains: ["итог", "риски"] } };
  eq(evaluateSemanticAdvisory(spec, {}).status, "insufficient-evidence", "рубрика без текста: insufficient-evidence");
  eq(
    evaluateSemanticAdvisory(spec, { answerText: "итог и риски перечислены" }).status,
    "advisory-pass",
    "все термины рубрики: advisory-pass",
  );
  const fail = evaluateSemanticAdvisory(spec, { answerText: "только итог" });
  eq(fail.status, "advisory-fail", "нет термина: advisory-fail");
  eq(fail.missingTerms[0], "риски", "advisory-fail перечисляет отсутствующие термины");

  // Инвариант PROD-7: семантика никогда не меняет объективный вердикт.
  eq(combineGateVerdict(false, evaluateSemanticAdvisory(spec, { answerText: "итог риски" })), false, "objective fail + advisory pass = fail");
  eq(combineGateVerdict(true, fail), true, "objective pass + advisory fail = pass");

  const record = buildSemanticGateRecord(fail, "2026-12-21T00:00:00.000Z");
  eq(record.kind, "semantic-advisory", "запись: kind");
  eq(record.advisoryOnly, true, "запись: advisoryOnly");
  eq(record.rubric, "отчёт полон", "запись: рубрика сохранена отдельно от gate_outcome");
  eq(GATE_SPEC_SCHEMA_VERSION, 1, "schemaVersion = 1");
}

// --- 5. Каталог и детект ----------------------------------------------------------
{
  const catalog = listGateCatalog();
  assert(catalog.recipes.some((r) => r.id === "node-test"), "каталог: node-test есть");
  assert(catalog.recipes.some((r) => r.id === "python-pytest"), "каталог: python-pytest есть");
  assert(catalog.recipes.some((r) => r.id === "go-test"), "каталог: go-test есть");
  assert(catalog.recipes.some((r) => r.id === "rust-test"), "каталог: rust-test есть");
  eq(buildGateSpecFromCatalog("go-test").shell, "go test ./...", "рецепт → GateSpec{shell}");

  const fakeFiles = new Set(["package.json", "package-lock.json"]);
  const fake = detectGateCatalog("/fake/repo", {
    existsSync: (candidate) => fakeFiles.has(candidate.replace(/\\/g, "/").split("/").slice(-1)[0]),
    readFileSync: (candidate) =>
      candidate.endsWith("package.json") ? JSON.stringify({ scripts: { test: "node --test" } }) : undefined,
  });
  assert(fake.stacks.includes("node"), "fake FS: стек node детектирован");
  assert(fake.recipes.some((r) => r.id === "node-test"), "fake FS: node-test применим (скрипт test есть)");
  assert(!fake.recipes.some((r) => r.id === "node-lint"), "fake FS: node-lint исключён (скрипта lint нет)");
  assert(!fake.recipes.some((r) => r.id === "python-pytest"), "fake FS: python не детектирован");

  const real = detectGateCatalog(root);
  assert(real.stacks.includes("node"), "реальный репозиторий: стек node");
  assert(real.packageScripts.includes("test"), "реальный репозиторий: скрипты прочитаны из package.json");
  assert(real.recipes.some((r) => r.id === "node-test"), "реальный репозиторий: node-test применим");
}

// --- 6. Pipeline -------------------------------------------------------------------
{
  const spec = {
    version: 1,
    name: "ci",
    defaults: { gateSpec: { shell: "npm test", semantic: { rubric: "зелёно", expectContains: ["pass"] } } },
    steps: [
      { id: "lint", prompt: "lint", schedule: "0 2 * * *", gateSpec: { assertions: { answerContains: ["lint ok"] }, writeScope: ["src/**"] } },
      { id: "build", prompt: "build", schedule: "0 3 * * *" },
    ],
  };
  const validated = validatePipelineSpec(spec);
  assert(validated.ok, `pipeline с gateSpec валиден (${validated.errors.map((e) => e.message).join("; ")})`);

  const { tasks } = pipelineSpecToTasks(spec);
  const lintTask = tasks.find((t) => t.pipelineStepId === "lint");
  eq(lintTask.gateSpec.assertions.answerContains[0], "lint ok", "pipeline-map: gateSpec шага");
  eq(lintTask.answerExpect[0], "lint ok", "pipeline-map: answerContains → answerExpect");
  eq(lintTask.writeScope, undefined, "pipeline-map: writeScope остаётся внутри gateSpec, не отдельным полем");
  const buildTask = tasks.find((t) => t.pipelineStepId === "build");
  eq(buildTask.qualityGate, "npm test", "pipeline-map: defaults.gateSpec.shell → qualityGate");
  assert(buildTask.gateSpec.semantic, "pipeline-map: defaults.gateSpec.semantic унаследована");

  const bad = validatePipelineSpec({
    version: 1,
    name: "ci",
    steps: [{ id: "x", prompt: "x", schedule: "0 2 * * *", gateSpec: { semantic: { rubric: "r", hard: true } } }],
  });
  assert(!bad.ok, "pipeline: semantic.hard отклоняется валидатором");

  const exported = tasksToPipelineSpec(tasks, "ci");
  const exportedLint = exported.spec.steps.find((s) => s.id === "lint");
  assert(exportedLint.gateSpec?.assertions, "pipeline export: gateSpec возвращается в YAML-форму");
}

// --- 7. Импорт/экспорт задачи (round-trip без миграции полей) -----------------------
{
  const parsed = parseImportJson(
    JSON.stringify([
      {
        name: "gate-task",
        schedule: "0 2 * * *",
        prompt: "сделай отчёт",
        gateSpec: {
          shell: "npm test",
          assertions: { answerContains: ["итог"], filesExist: ["report.md"] },
          semantic: { rubric: "отчёт полон", expectContains: ["итог"] },
        },
      },
      { name: "legacy-task", schedule: "0 3 * * *", prompt: "старая задача", qualityGate: "make test", answerExpect: ["ok"] },
    ]),
  );
  const gateTask = parsed.tasks.find((t) => t.name === "gate-task");
  eq(gateTask.qualityGate, "npm test", "import: gateSpec.shell → qualityGate");
  eq(gateTask.answerExpect[0], "итог", "import: answerContains → answerExpect");
  eq(gateTask.filesCreate[0], "report.md", "import: filesExist → filesCreate");
  assert(gateTask.gateSpec.semantic, "import: gateSpec сохранён целиком");

  const legacyTask = parsed.tasks.find((t) => t.name === "legacy-task");
  eq(legacyTask.gateSpec.shell, "make test", "import старого формата: qualityGate → gateSpec.shell");
  eq(legacyTask.gateSpec.assertions.answerContains[0], "ok", "import старого формата: answerExpect → answerContains");
}

// --- 8. Физический CLI ----------------------------------------------------------------
function runCli(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd: tempRoot, env: process.env });
}
{
  const project = path.join(tempRoot, "proj");
  fs.mkdirSync(path.join(project, "out"), { recursive: true });
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ scripts: { test: "node --test", lint: "eslint ." } }));
  fs.writeFileSync(path.join(project, "out", "report.md"), "# отчёт\n");

  const detect = runCli(["gate", "detect", "--dir", project, "--json"]);
  eq(detect.status, 0, "CLI gate detect: exit 0");
  const detectJson = JSON.parse(detect.stdout);
  eq(detectJson.schemaVersion, 1, "CLI gate detect: schemaVersion");
  assert(detectJson.recipes.some((r) => r.id === "node-test"), "CLI gate detect: node-test");
  assert(detectJson.recipes.some((r) => r.id === "node-lint"), "CLI gate detect: node-lint (скрипт есть)");

  const goodSpec = path.join(project, "gate.json");
  fs.writeFileSync(
    goodSpec,
    JSON.stringify({
      shell: "npm test",
      assertions: { answerContains: ["итог"], filesExist: ["out/report.md"] },
      semantic: { rubric: "отчёт полон", expectContains: ["итог"] },
    }),
  );
  const specOk = runCli(["gate", "spec", goodSpec, "--json"]);
  eq(specOk.status, 0, "CLI gate spec (валидная): exit 0");
  eq(JSON.parse(specOk.stdout).legacy.qualityGate, "npm test", "CLI gate spec: legacy-проекция в выводе");

  const badSpec = path.join(project, "bad.json");
  fs.writeFileSync(badSpec, JSON.stringify({ semantic: { rubric: "r", blocking: true } }));
  const specBad = runCli(["gate", "spec", badSpec, "--json"]);
  eq(specBad.status, 1, "CLI gate spec (невалидная): exit 1");

  const missing = runCli(["gate", "spec", path.join(project, "nope.json"), "--json"]);
  eq(missing.status, 2, "CLI gate spec (нет файла): exit 2");

  const answerFile = path.join(project, "answer.txt");
  fs.writeFileSync(answerFile, "итог: всё хорошо");
  const evaluate = runCli([
    "gate", "evaluate", "--spec", goodSpec, "--dir", project, "--answer", answerFile, "--json",
  ]);
  eq(evaluate.status, 0, "CLI gate evaluate (pass): exit 0");
  const evaluateJson = JSON.parse(evaluate.stdout);
  eq(evaluateJson.hardVerdict, "pass", "CLI gate evaluate: hardVerdict из assertions");
  eq(evaluateJson.semanticRecord.kind, "semantic-advisory", "CLI gate evaluate: отдельная semantic-запись");

  fs.writeFileSync(answerFile, "без нужной подстроки");
  const evaluateFail = runCli([
    "gate", "evaluate", "--spec", goodSpec, "--dir", project, "--answer", answerFile, "--json",
  ]);
  eq(evaluateFail.status, 1, "CLI gate evaluate (нет подстроки): exit 1");
  const evaluateFailJson = JSON.parse(evaluateFail.stdout);
  eq(evaluateFailJson.hardVerdict, "fail", "CLI gate evaluate: fail именно по assertions");
  eq(evaluateFailJson.semanticAdvisory.status, "advisory-fail", "CLI gate evaluate: advisory параллельно, не вместо");
}

console.log(
  process.exitCode
    ? "\nRESULT: FAIL (см. строки FAIL выше)"
    : "\nRESULT: PASS — Gate Spec 2.0, каталог, advisory-семантика и CLI работают; старые гейты без миграции.",
);
