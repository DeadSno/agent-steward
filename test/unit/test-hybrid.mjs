/**
 * HYB-0.1 (+ последующие HYB-задачи): юнит-тесты гибридного gate-роутера.
 * Запуск: node test/unit/test-hybrid.mjs (после npm run build).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const hb = await import("../../dist/core/hybrid-bench.js");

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
async function checkAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`OK   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}

function attempt(overrides = {}) {
  return {
    schemaVersion: hb.HYBRID_BENCH_SCHEMA_VERSION,
    recordedAt: "2026-12-12T10:00:00.000Z",
    taskId: "ru-docs-drift",
    taskClass: "docs",
    language: "ru",
    arm: "always-local",
    attemptIndex: 1,
    harness: "opencode",
    providerId: "ollama",
    model: "ollama/qwen3-light:latest",
    promptHash: "abc123def456",
    verdict: "pass",
    gatePassed: true,
    gateExitCode: 0,
    gateDurationMs: 50,
    durationMs: 100,
    tokensIn: 10,
    tokensOut: 20,
    totalTokens: 30,
    costUsd: 0,
    costSource: "reported",
    firstPass: true,
    escalationReason: "none",
    worktreePath: "C:\\tmp\\wt",
    worktreeIsolated: true,
    error: null,
    ...overrides,
  };
}

/** Три задачи × три руки с известными исходами для агрегатов. */
function fixtureRecords() {
  const t = (taskId, taskClass, arm, overrides = {}) =>
    attempt({ taskId, taskClass, language: taskId.startsWith("ru-") ? "ru" : "en", arm, ...overrides });
  return [
    // always-cloud: t1,t2 приняты, t3 нет; лишняя попытка после pass не в стоимость
    t("t1", "docs", "always-cloud", { harness: "claude-code", providerId: "anthropic", model: "claude-sonnet-4-5", costUsd: 0.05, durationMs: 100 }),
    t("t1", "docs", "always-cloud", { attemptIndex: 2, verdict: "fail", gatePassed: false, gateExitCode: 1, firstPass: false, costUsd: 0.99, durationMs: 999, escalationReason: "stable-fail" }),
    t("t2", "patch", "always-cloud", { harness: "claude-code", providerId: "anthropic", model: "claude-sonnet-4-5", costUsd: 0.05, durationMs: 100 }),
    t("t3", "patch", "always-cloud", { harness: "claude-code", providerId: "anthropic", model: "claude-sonnet-4-5", verdict: "fail", gatePassed: false, gateExitCode: 1, firstPass: false, costUsd: 0.05, escalationReason: "stable-fail" }),
    // router: t1 first-pass local, t2 local stable-fail → cloud pass (double-pay), t3 infra fail
    t("t1", "docs", "router", { costUsd: 0.01, durationMs: 100 }),
    t("t2", "patch", "router", { verdict: "fail", gatePassed: false, gateExitCode: 1, firstPass: false, costUsd: 0.01, durationMs: 100, escalationReason: "stable-fail", error: "gate exit 1" }),
    t("t2", "patch", "router", { attemptIndex: 2, harness: "claude-code", providerId: "anthropic", model: "claude-sonnet-4-5", costUsd: 0.04, durationMs: 200, firstPass: false }),
    t("t3", "patch", "router", { verdict: "error", gatePassed: false, gateExitCode: null, firstPass: false, costUsd: 0.01, escalationReason: "infra", error: "agent exit 1" }),
    // always-local: только t1 принят
    t("t1", "docs", "always-local", { costUsd: 0.002, durationMs: 80 }),
    t("t2", "patch", "always-local", { verdict: "fail", gatePassed: false, gateExitCode: 1, firstPass: false, costUsd: 0.002, escalationReason: "stable-fail" }),
    t("t3", "patch", "always-local", { verdict: "fail", gatePassed: false, gateExitCode: 1, firstPass: false, costUsd: 0.002, escalationReason: "ctx_overflow" }),
  ];
}

// --- HYB-0.1: измерительный контракт -------------------------------------

check("HYB-0.1: константы формата и рук стабильны", () => {
  assert.equal(hb.HYBRID_BENCH_SCHEMA_VERSION, "1");
  assert.equal(hb.HYBRID_BENCH_FORMAT, "agent-steward.report.hybrid-bench");
  assert.deepEqual([...hb.HYBRID_ARMS], ["always-local", "always-cloud", "router"]);
});

check("HYB-0.1: корпус валиден, содержит RU-класс и gate у каждой задачи", () => {
  assert.deepEqual(hb.validateHybridCorpus(hb.HYBRID_CORPUS), []);
  assert.ok(hb.HYBRID_CORPUS.filter((t) => t.language === "ru").length >= 1);
  assert.ok(hb.HYBRID_CORPUS.length >= 3);
  for (const task of hb.HYBRID_CORPUS) assert.ok(task.gateCommand.startsWith("node test"));
});

check("HYB-0.1: валидация корпуса ловит дубли, пустой gate и отсутствие RU", () => {
  const dup = hb.validateHybridCorpus([hb.HYBRID_CORPUS[0], hb.HYBRID_CORPUS[0]]);
  assert.ok(dup.some((e) => e.includes("дубликат")));
  const noRu = hb.validateHybridCorpus(hb.HYBRID_CORPUS.filter((t) => t.language === "en"));
  assert.ok(noRu.some((e) => e.includes("RU-язычную")));
  const noGate = hb.validateHybridCorpus([{ ...hb.HYBRID_CORPUS[0], gateCommand: " " }]);
  assert.ok(noGate.some((e) => e.includes("gateCommand")));
});

check("HYB-0.1: isHybridAttemptRecord принимает валидную и отклоняет битые", () => {
  assert.equal(hb.isHybridAttemptRecord(attempt()), true);
  assert.equal(hb.isHybridAttemptRecord(attempt({ costUsd: null, costSource: "reported" })), false, "null-цена с reported — ложь");
  assert.equal(hb.isHybridAttemptRecord(attempt({ costUsd: null, costSource: "unknown" })), true);
  assert.equal(hb.isHybridAttemptRecord(attempt({ costUsd: 0.01, costSource: "unknown" })), false);
  assert.equal(hb.isHybridAttemptRecord(attempt({ arm: "sometimes" })), false);
  assert.equal(hb.isHybridAttemptRecord(attempt({ tokensIn: "10" })), false);
  assert.equal(hb.isHybridAttemptRecord(attempt({ escalationReason: "weather" })), false);
  assert.equal(hb.isHybridAttemptRecord(null), false);
});

check("HYB-0.1: serialize/parse JSONL сохраняют записи и сообщают битые строки", () => {
  const text = [hb.serializeHybridAttempt(attempt()), "", "not json", JSON.stringify({ schemaVersion: "1" })].join("\n");
  const parsed = hb.parseHybridBenchJsonl(text);
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.errors.length, 2);
  assert.equal(parsed.errors[0].line, 3);
  assert.equal(parsed.errors[1].line, 4);
});

check("HYB-0.1: classifyEscalationReason различает stable-fail/flake/infra/ctx/tool-invalid", () => {
  assert.equal(hb.classifyEscalationReason({ gatePassed: true }), "none");
  assert.equal(hb.classifyEscalationReason({ gatePassed: false, gateExitCode: 1, agentExitCode: 0 }), "stable-fail");
  assert.equal(hb.classifyEscalationReason({ gatePassed: false, gateExitCode: 1, agentExitCode: 0, hint: "flake" }), "flake");
  assert.equal(hb.classifyEscalationReason({ gatePassed: false, timedOut: true }), "infra");
  assert.equal(hb.classifyEscalationReason({ gatePassed: false, agentExitCode: 1, stderr: "HTTP 429 rate limited" }), "infra");
  assert.equal(hb.classifyEscalationReason({ gatePassed: false, agentExitCode: 1, stderr: "maximum context length exceeded" }), "ctx_overflow");
  assert.equal(hb.classifyEscalationReason({ gatePassed: false, agentExitCode: 1, stdout: "unknown tool: bashx" }), "tool-invalid");
  assert.equal(hb.classifyEscalationReason({ gatePassed: false }), "unknown");
});

check("HYB-0.1: исход пары — первая gate-pass попытка, double-pay в полной стоимости", () => {
  const outcomes = hb.buildHybridArmOutcomes(fixtureRecords());
  const routerT2 = outcomes.find((o) => o.arm === "router" && o.taskId === "t2");
  assert.equal(routerT2.accepted, true);
  assert.equal(routerT2.attempts, 2);
  assert.equal(routerT2.firstPass, false);
  assert.equal(routerT2.fullCostUsd, 0.05);
  assert.equal(routerT2.timeToAcceptedMs, 300);
  assert.deepEqual(routerT2.escalationReasons, ["stable-fail"]);
  const cloudT1 = outcomes.find((o) => o.arm === "always-cloud" && o.taskId === "t1");
  assert.equal(cloudT1.attempts, 1, "попытка после принятия не входит в исход");
  assert.equal(cloudT1.fullCostUsd, 0.05);
});

check("HYB-0.1: неизвестная цена не становится $0 в исходе и агрегате", () => {
  const records = [
    attempt({ taskId: "t1", costUsd: null, costSource: "unknown", totalTokens: null }),
  ];
  const outcomes = hb.buildHybridArmOutcomes(records);
  assert.equal(outcomes[0].accepted, true);
  assert.equal(outcomes[0].fullCostUsd, null);
  assert.equal(outcomes[0].knownCostUsd, 0);
  assert.equal(outcomes[0].costUnknownAttempts, 1);
  assert.equal(outcomes[0].totalTokens, null);
  const report = hb.buildHybridBenchReport(records, { generatedAt: "2026-12-12T00:00:00.000Z" });
  const arm = report.arms.find((a) => a.arm === "always-local");
  assert.equal(arm.avgFullCostUsd, null);
  assert.equal(arm.costUnknownAccepted, 1);
  assert.equal(arm.tokensUnknownAttempts, 1);
});

check("HYB-0.1: отчёт считает retention, экономию, first-pass и p50/p95 по фикстуре", () => {
  const report = hb.buildHybridBenchReport(fixtureRecords(), { generatedAt: "2026-12-12T00:00:00.000Z" });
  assert.equal(report.format, hb.HYBRID_BENCH_FORMAT);
  assert.equal(report.corpus.ruTasks, hb.HYBRID_CORPUS.filter((t) => t.language === "ru").length);
  assert.equal(report.retentionVsAlwaysCloud.router, 1);
  assert.equal(report.retentionVsAlwaysCloud.alwaysLocal, 0.5);
  assert.equal(report.retentionVsAlwaysCloud.cloudAccepted, 2);
  assert.equal(report.fullCostSavingVsAlwaysCloud.router, 0.4);
  const router = report.arms.find((a) => a.arm === "router");
  assert.equal(router.tasks, 3);
  assert.equal(router.accepted, 2);
  assert.equal(router.firstPassRate, 0.333);
  assert.equal(router.avgFullCostUsd, 0.03);
  assert.equal(router.p50TimeToAcceptedMs, 100);
  assert.equal(router.p95TimeToAcceptedMs, 300);
  assert.equal(router.escalationDistribution["stable-fail"], 1);
  assert.equal(router.escalationDistribution.infra, 1);
  const local = report.arms.find((a) => a.arm === "always-local");
  assert.equal(local.escalationDistribution.ctx_overflow, 1);
  assert.ok(report.byClass.some((r) => r.taskClass === "docs" && r.arm === "router" && r.passRate === 1));
});

check("HYB-0.1: пустой отчёт честен (null, не 0) и Markdown не врёт", () => {
  const report = hb.buildHybridBenchReport([], { generatedAt: "2026-12-12T00:00:00.000Z" });
  assert.equal(report.arms.find((a) => a.arm === "router").passRate, null);
  assert.equal(report.retentionVsAlwaysCloud.router, null);
  const md = hb.formatHybridBenchMarkdown(report);
  assert.match(md, /—/);
  assert.match(md, /Методика/);
  assert.match(md, /молчаливое \$0 запрещено/);
});

check("HYB-0.1: Markdown фикстуры содержит руки, retention и причины эскалации", () => {
  const report = hb.buildHybridBenchReport(fixtureRecords(), { generatedAt: "2026-12-12T00:00:00.000Z" });
  const md = hb.formatHybridBenchMarkdown(report);
  assert.match(md, /always-cloud/);
  assert.match(md, /retention 100%/);
  assert.match(md, /ctx_overflow/);
  assert.match(md, /2026-12-12T00:00:00\.000Z/);
});

await checkAsync("HYB-0.1: scripts/hybrid-bench.mjs corpus и report работают физически", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const script = path.join(root, "scripts", "hybrid-bench.mjs");
  const corpusRun = spawnSync(process.execPath, [script, "corpus"], { encoding: "utf8", cwd: root });
  assert.equal(corpusRun.status, 0, corpusRun.stderr);
  const corpus = JSON.parse(corpusRun.stdout);
  assert.deepEqual(corpus.validationErrors, []);
  assert.ok(corpus.tasks.some((t) => t.language === "ru"));

  // Разбор режима run: --help не запускает агентов, но проходит parseArgs
  // (регресс: токен режима «run» раньше попадал в parseArgs как аргумент).
  const helpRun = spawnSync(process.execPath, [script, "run", "--help"], { encoding: "utf8", cwd: root });
  assert.equal(helpRun.status, 0, helpRun.stderr);
  assert.match(helpRun.stdout, /Запуск:/);
  const badTask = spawnSync(process.execPath, [script, "run", "--tasks", "no-such-task"], { encoding: "utf8", cwd: root });
  assert.equal(badTask.status, 2, badTask.stderr);
  assert.match(badTask.stderr, /задач нет в корпусе/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hybrid-bench-"));
  try {
    const input = path.join(tmp, "attempts.jsonl");
    const outJson = path.join(tmp, "report.json");
    const outMd = path.join(tmp, "report.md");
    fs.writeFileSync(input, `${fixtureRecords().map((r) => hb.serializeHybridAttempt(r)).join("\n")}\n`, "utf8");
    const run = spawnSync(process.execPath, [script, "report", "--input", input, "--out", outJson, "--md", outMd], {
      encoding: "utf8",
      cwd: root,
    });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(fs.readFileSync(outJson, "utf8"));
    assert.equal(report.format, hb.HYBRID_BENCH_FORMAT);
    assert.equal(report.retentionVsAlwaysCloud.router, 1);
    assert.match(fs.readFileSync(outMd, "utf8"), /Hybrid Bench/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\n${passed} checks passed`);
