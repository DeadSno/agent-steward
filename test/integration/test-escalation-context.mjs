/**
 * ST-129.5: контекст-пак эскалации.
 *
 * Проверяет чистые функции сборки пака (SCOPE, хвосты, diff, упавшие тесты,
 * маскировка секретов, лимит размера) и интеграцию с execution loop: пак
 * попадает в промпт следующей ступени, пишется в каталог прогона и
 * фиксируется в аудите.
 *
 * Запуск: node test/integration/test-escalation-context.mjs (после npm run build).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let passed = 0;
let failures = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`OK   ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${name}`);
    console.error(error?.message ?? error);
  }
}

const ctx = await import("../../dist/core/escalation-context.js");

check("ST-129.5: tailLines оставляет последние N строк", () => {
  assert.equal(ctx.tailLines("a\nb\nc\nd", 2), "c\nd");
  assert.equal(ctx.tailLines("a\r\nb\r\n", 1), "b");
  assert.equal(ctx.tailLines(undefined, 5), "");
});

check("ST-129.5: extractScope берёт SCOPE до пустой строки", () => {
  const prompt = "Вступление\n\nSCOPE: только src/core/escalation-context.ts\nне трогать другие файлы\n\nДальше";
  assert.equal(ctx.extractScope(prompt), "SCOPE: только src/core/escalation-context.ts\nне трогать другие файлы");
  assert.equal(ctx.extractScope("без границ"), null);
});

check("ST-129.5: parseFailedTests понимает FAIL, ✗ и not ok", () => {
  const text = "FAIL test/a.mjs\n  ✗ падает b\nnot ok 3 - падает c\nFAIL test/a.mjs\n";
  assert.deepEqual(ctx.parseFailedTests(text), ["test/a.mjs", "падает b", "падает c"]);
});

check("ST-129.5: пак содержит секции и маскирует фейковый токен", () => {
  const pack = ctx.buildEscalationContextPack({
    taskName: "st1295-unit",
    stepName: "execute",
    target: "local → cloud",
    gateCommand: "npm test",
    gateExitCode: 1,
    stdout: "line1\nline2\nline3",
    stderr: "API_KEY=sk-fake-SECRET-1295\nboom",
    error: "GATE: 1 test failed",
    prompt: "SCOPE: только этот файл\nне менять остальное",
    diffStat: " src/a.ts | 2 +-",
    diff: "+ добавил\n- удалил",
    failedTests: ["test/a.mjs"],
    maxLines: 2,
  });
  const names = pack.sections.map((section) => section.name);
  assert.ok(names.includes("SCOPE"));
  assert.ok(names.includes("Ошибка"));
  assert.ok(names.includes("stdout (хвост, до 2 строк)"));
  assert.ok(names.includes("stderr (хвост, до 2 строк)"));
  assert.ok(names.includes("Упавшие тесты"));
  assert.ok(names.includes("git diff --stat"));
  assert.ok(names.includes("git diff (усечён)"));
  assert.ok(pack.text.includes("GATE: 1 test failed"));
  assert.ok(pack.text.includes("test/a.mjs"));
  assert.ok(pack.text.includes("API_KEY=***"));
  assert.ok(!pack.text.includes("sk-fake-SECRET-1295"));
  assert.ok(pack.totalBytes > 0);
  assert.equal(pack.truncated, false);
});

check("ST-129.5: лимит байт усекает пак и помечает truncated", () => {
  const pack = ctx.buildEscalationContextPack({
    taskName: "st1295-truncate",
    stdout: "x".repeat(5000),
    maxBytes: 400,
  });
  assert.equal(pack.truncated, true);
  assert.ok(pack.totalBytes <= 400);
  assert.ok(pack.text.includes("пак усечён"));
});

check("ST-129.5: writeEscalationContextPack пишет файл", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-st1295-pack-"));
  try {
    const pack = ctx.buildEscalationContextPack({ taskName: "st1295-write", stdout: "ok" });
    const file = ctx.writeEscalationContextPack(dir, pack, ctx.safePackFileName("execute: step/1", 2));
    assert.equal(path.basename(file), "escalation-context-execute-step-1-2.md");
    assert.equal(fs.readFileSync(file, "utf8"), pack.text);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Интеграция с execution loop -------------------------------------------
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-st1295-"));
const dbPath = path.join(tempRoot, "st1295.db");
const { initDb, closeDb } = await import("../../dist/db/index.js");
const ac1 = await import("../../dist/core/execution.js");
const audit = await import("../../dist/core/audit.js");
initDb(dbPath);

try {
  const scopeText = "SCOPE: только src/core/escalation-context.ts\nне менять остальные файлы";
  const mission = `${scopeText}\n\nИсправь падающий тест.`;
  const plan = await ac1.buildExecutionPlan(
    ac1.createAdHocRunContext(mission, {
      taskName: "st1295-escalate",
      cwd: tempRoot,
      taskType: "run_tests",
      riskClass: "R0",
      metadata: { qualityGate: "npm test -- test/a.mjs" },
    }),
  );

  let cloudPrompt = "";
  const localExecutor = {
    id: "local",
    supports: (route) => route.executor === "local",
    execute: () => ({
      output: "FAIL test/a.mjs\nожидалось 1, получено 2",
      error: "API_KEY=sk-fake-SECRET-1295\nстек вызова",
      exitCode: 1,
    }),
  };
  const cloudExecutor = {
    id: "cloud",
    supports: (route) => route.executor === "cloud",
    execute: ({ context }) => {
      cloudPrompt = context.prompt;
      return { output: "cloud fixed" };
    },
  };

  let gateCalls = 0;
  const run = await ac1.executeExecutionPlan(plan, {
    executors: [localExecutor, cloudExecutor],
    gate: ({ step }) => {
      gateCalls += 1;
      return step.route.executor === "cloud"
        ? { ok: true, verdict: "pass" }
        : { ok: false, verdict: "fail", reason: "GATE: test/a.mjs упал" };
    },
    escalation: { enabled: true },
  });

  check("ST-129.5: запуск passed после эскалации с паком", () => {
    assert.equal(run.status, "passed");
    assert.equal(run.steps[0].target, "cloud");
  });

  check("ST-129.5: промпт cloud содержит контекст-пак и SCOPE", () => {
    assert.ok(cloudPrompt.includes("# Контекст-пак эскалации"));
    assert.ok(cloudPrompt.includes("SCOPE: только src/core/escalation-context.ts"));
    assert.ok(cloudPrompt.includes("GATE: test/a.mjs упал"));
    assert.ok(cloudPrompt.includes("FAIL test/a.mjs"));
    assert.ok(cloudPrompt.includes("npm test -- test/a.mjs"));
    assert.ok(cloudPrompt.includes("---"));
  });

  check("ST-129.5: фейковый токен не попал в промпт cloud", () => {
    assert.ok(!cloudPrompt.includes("sk-fake-SECRET-1295"));
    assert.ok(cloudPrompt.includes("API_KEY=***"));
  });

  check("ST-129.5: аудит фиксирует секции и размер пака", () => {
    const log = audit.readAuditLog({
      action: "execution.escalation.context_pack",
      target: run.runId,
      limit: 10,
    });
    assert.equal(log.total, 1);
    const entry = log.records[0];
    const details = entry.details;
    assert.ok(Array.isArray(details.sections));
    assert.ok(details.sections.includes("SCOPE"));
    assert.ok(details.sections.includes("Причина эскалации"));
    assert.ok(details.sections.includes("Запретные маски"));
    assert.ok(details.totalBytes > 0);
    assert.equal(details.from, "local");
    assert.equal(details.to, "cloud");
  });

  check("ST-129.5: пак сохранён в каталог прогона", () => {
    const packDir = path.join(tempRoot, ".agent-steward", "escalation");
    const files = fs.readdirSync(packDir).filter((file) => file.startsWith("escalation-context-"));
    assert.equal(files.length, 1);
    const text = fs.readFileSync(path.join(packDir, files[0]), "utf8");
    assert.ok(text.includes("# Контекст-пак эскалации"));
    assert.ok(!text.includes("sk-fake-SECRET-1295"));
  });

  // HYB-2.2: fix-not-redo — эскалация собирает bundle v2, облако чинит артефакт
  // локальной попытки под тем же gate.
  check("HYB-2.2: промпт cloud несёт bundle v2 с масками и сводкой попыток", () => {
    assert.ok(cloudPrompt.includes("Bundle-версия: 1"));
    assert.ok(cloudPrompt.includes("Fix-not-redo"));
    assert.ok(cloudPrompt.includes("Запретные маски"));
    assert.ok(cloudPrompt.includes("- test/a.mjs"));
    assert.ok(cloudPrompt.includes("Сводка прошлых попыток"));
    assert.ok(cloudPrompt.includes("попытка 1"));
    assert.ok(cloudPrompt.includes("Классификация: infra"));
  });

  check("HYB-2.2: аудит фиксирует bundleVersion, причину, маски и fixNotRedo", () => {
    const log = audit.readAuditLog({
      action: "execution.escalation.context_pack",
      target: run.runId,
      limit: 10,
    });
    const details = log.records[0].details;
    assert.equal(details.bundleVersion, 1);
    assert.equal(details.fixNotRedo, true);
    assert.equal(details.escalationReason, "infra");
    assert.ok(Array.isArray(details.masks.gateFiles));
    assert.ok(details.masks.gateFiles.includes("test/a.mjs"));
  });

  check("HYB-2.2: тот же gate перепроверяется после облачной ступени", () => {
    assert.equal(gateCalls, 2);
  });

  check("HYB-2.2: файл пака — bundle v2", () => {
    const packDir = path.join(tempRoot, ".agent-steward", "escalation");
    const files = fs.readdirSync(packDir).filter((file) => file.startsWith("escalation-context-"));
    const text = fs.readFileSync(path.join(packDir, files[0]), "utf8");
    assert.ok(text.includes("Bundle-версия: 1"));
    assert.ok(text.includes("Запретные маски"));
  });
} finally {
  closeDb();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\nEscalation context: ${passed} passed, ${failures} failed.`);
  process.exit(1);
}
console.log(`\nEscalation context: ${passed} проверок пройдено.`);
