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
import http from "node:http";

const hb = await import("../../dist/core/hybrid-bench.js");
const hu = await import("../../dist/core/hybrid-usage.js");
const inv = await import("../../dist/invokers/agent-invoker.js");
const hf = await import("../../dist/core/hybrid-features.js");
const rt = await import("../../dist/router.js");
const v2 = await import("../../dist/core/hybrid-router-v2.js");
const hb2 = await import("../../dist/core/hybrid-bundle.js");
const esc = await import("../../dist/core/escalation-context.js");
const hp = await import("../../dist/core/hybrid-policy.js");
const ri = await import("../../dist/rpc.js");
const hw = await import("../../dist/core/hybrid-weekly.js");
const hp2 = await import("../../dist/core/hybrid-providers.js");
const ghi = await import("../../dist/invokers/generic-http-invoker.js");
const presets = await import("../../dist/core/hybrid-presets.js");
const failover = await import("../../dist/core/hybrid-failover.js");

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

check("TI-7: корпус содержит ноги build и summary", () => {
  const classes = new Set(hb.HYBRID_CORPUS.map((t) => t.taskClass));
  assert.ok(classes.has("build"), "нога build");
  assert.ok(classes.has("summary"), "нога summary");
  assert.equal(hb.HYBRID_CORPUS.filter((t) => t.taskClass === "summary" && t.language === "ru").length, 1);
});

check("TI-7: evaluateCloudPreflight пропускает только pass при пройденном gate", () => {
  assert.equal(hb.evaluateCloudPreflight({ verdict: "pass", gatePassed: true }).ok, true);
  const infra = hb.evaluateCloudPreflight({ verdict: "error", gatePassed: false, escalationReason: "infra", error: "model unavailable", model: "opencode/x" });
  assert.equal(infra.ok, false);
  assert.ok(infra.reason.includes("infra") && infra.reason.includes("model unavailable"));
  assert.equal(hb.evaluateCloudPreflight({ verdict: "fail", gatePassed: false }).ok, false);
  assert.equal(hb.evaluateCloudPreflight(null).ok, false);
  assert.equal(hb.evaluateCloudPreflight(undefined).ok, false);
});

check("TI-7: задача preflight вне корпуса, тривиальна и не считается задачей корпуса", () => {
  assert.ok(!hb.HYBRID_CORPUS.some((t) => t.id === hb.CLOUD_PREFLIGHT_TASK.id));
  assert.ok(hb.CLOUD_PREFLIGHT_TASK.prompt.length < 120);
  assert.ok(hb.CLOUD_PREFLIGHT_TASK.gateCommand.startsWith("node -e"));
});

check("HYB-0.2 prereq: evaluateLocalPreflight зеркалит облачную логику, локальная задача вне корпуса", () => {
  assert.equal(hb.evaluateLocalPreflight({ verdict: "pass", gatePassed: true }).ok, true);
  const infra = hb.evaluateLocalPreflight({ verdict: "error", gatePassed: false, escalationReason: "infra", error: "timeout", model: "ollama/qwen3-light:latest" });
  assert.equal(infra.ok, false);
  assert.ok(infra.reason.includes("local preflight") && infra.reason.includes("timeout"));
  assert.equal(hb.evaluateLocalPreflight(null).ok, false);
  assert.ok(!hb.HYBRID_CORPUS.some((t) => t.id === hb.LOCAL_PREFLIGHT_TASK.id));
  assert.equal(hb.LOCAL_PREFLIGHT_TASK.prompt, hb.CLOUD_PREFLIGHT_TASK.prompt);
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

check("HYB-0.2 prereq: classifyEscalationReason не путает payload инструментов с ошибками и видит token-budget abort", () => {
  // JSON-событие tool_use с содержимым файла, где встречается ctx_overflow:
  // это не ошибка провайдера, а текст, который агент прочитал.
  const toolUseLine = JSON.stringify({
    type: "tool_use",
    part: { type: "tool", tool: "read", state: { status: "completed", output: "infra-триггеры (stall/ctx_overflow/toolCallInvalid)" } },
  });
  assert.equal(
    hb.classifyEscalationReason({ gatePassed: false, gateExitCode: 1, agentExitCode: 0, stdout: toolUseLine }),
    "stable-fail",
    "payload инструмента не должен классифицироваться как ctx_overflow",
  );
  assert.equal(
    hb.classifyEscalationReason({ gatePassed: false, agentExitCode: 1, abortedOnTokenBudget: true, stdout: toolUseLine }),
    "token-budget",
    "прямой сигнал abort имеет приоритет над регулярками",
  );
  // Настоящая ошибка провайдера в error-поле JSON-события сохраняется.
  const errorLine = JSON.stringify({
    type: "error",
    error: { message: "maximum context length exceeded" },
  });
  assert.equal(
    hb.classifyEscalationReason({ gatePassed: false, agentExitCode: 1, stdout: errorLine }),
    "ctx_overflow",
    "error-поля JSON-событий остаются сигналами",
  );
  assert.ok(hb.HYBRID_ESCALATION_REASONS.includes("token-budget"), "token-budget входит в словарь причин");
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

  // HYB-0.6: per-class бюджет локальной ноги — флаг виден в справке, а битый
  // формат/нечисловой ms/неизвестный класс дают exit 2 до запуска агентов.
  assert.match(helpRun.stdout, /--local-timeout-by-class/);
  const malformedTimeout = spawnSync(process.execPath, [script, "run", "--local-timeout-by-class", "build"], { encoding: "utf8", cwd: root });
  assert.equal(malformedTimeout.status, 2, malformedTimeout.stderr);
  assert.match(malformedTimeout.stderr, /формат class=ms/);
  const badMsTimeout = spawnSync(process.execPath, [script, "run", "--local-timeout-by-class", "build=abc"], { encoding: "utf8", cwd: root });
  assert.equal(badMsTimeout.status, 2, badMsTimeout.stderr);
  assert.match(badMsTimeout.stderr, /положительный ms/);
  const unknownClassTimeout = spawnSync(process.execPath, [script, "run", "--local-timeout-by-class", "no-such-class=1000"], { encoding: "utf8", cwd: root });
  assert.equal(unknownClassTimeout.status, 2, unknownClassTimeout.stderr);
  assert.match(unknownClassTimeout.stderr, /отсутствует в корпусе/);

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

check("HYB-0.3: фикстура «usage нет» — unknown/null, никогда молчаливые 0/$0", () => {
  const fromNull = hu.normalizeParsedUsage(null, { latencyMs: 42 });
  assert.deepEqual(
    [fromNull.tokensIn, fromNull.tokensOut, fromNull.tokensTotal, fromNull.costUsd, fromNull.priceAsOf],
    [null, null, null, null, null],
  );
  assert.equal(fromNull.costSource, "unknown");
  assert.equal(fromNull.latencyMs, 42);
  const fromText = hu.normalizeInvocationUsage({ stdout: "just some agent prose, no usage here" }, "opencode");
  assert.equal(fromText.costSource, "unknown");
  assert.equal(fromText.tokensTotal, null);
  assert.equal(fromText.costUsd, null);
});

check("HYB-0.3: фикстура «usage нулевой» и cost-only отчёт", () => {
  const zero = hu.normalizeParsedUsage({ inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: null });
  assert.equal(zero.costSource, "unknown", "нулевой usage без цены — не «бесплатно»");
  assert.equal(zero.tokensTotal, null);
  const costOnly = hu.normalizeParsedUsage(
    { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.5 },
    { textFallback: true },
  );
  assert.equal(costOnly.costSource, "reported");
  assert.equal(costOnly.costUsd, 0.5);
  assert.equal(costOnly.tokensIn, null, "домысленные текстовым парсером нули не выдаются за токены");
  assert.equal(costOnly.tokensTotal, null);
});

check("HYB-0.3: фикстура «cost null» — codex JSONL сохраняет токены, цена unknown", () => {
  const jsonl = [
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1000, output_tokens: 500 } }),
  ].join("\n");
  const usage = hu.normalizeInvocationUsage({ stdout: jsonl }, "codex");
  assert.equal(usage.tokensIn, 1000);
  assert.equal(usage.tokensOut, 500);
  assert.equal(usage.tokensTotal, 1500);
  assert.equal(usage.costUsd, null);
  assert.equal(usage.costSource, "unknown");
});

check("HYB-0.3: claude-code structured JSON — reported cost и точные токены", () => {
  const json = JSON.stringify({
    type: "result",
    usage: { input_tokens: 1200, output_tokens: 300 },
    total_cost_usd: 0.0042,
  });
  const usage = hu.normalizeInvocationUsage({ stdout: json }, "claude-code");
  assert.equal(usage.costSource, "reported");
  assert.equal(usage.costUsd, 0.0042);
  assert.equal(usage.tokensIn, 1200);
  assert.equal(usage.tokensOut, 300);
  assert.equal(usage.tokensTotal, 1500);
});

check("HYB-0.3: текстовый fallback opencode — reported только при явной цене; доля unknown считается", () => {
  const text = "input tokens: 1,200\noutput tokens: 300\ncost $0.0042";
  const usage = hu.normalizeInvocationUsage({ stdout: text }, "opencode");
  assert.equal(usage.costSource, "reported");
  assert.equal(usage.tokensTotal, 1500);
  const noPrice = hu.normalizeInvocationUsage({ stdout: "input tokens: 10\noutput tokens: 5" }, "cursor-cli");
  assert.equal(noPrice.costUsd, null);
  assert.equal(noPrice.costSource, "unknown");
  const share = hu.costUnknownShare([usage, noPrice]);
  assert.deepEqual(share, { total: 2, unknown: 1, share: 0.5 });
  assert.equal(hu.costUnknownShare([]).share, null);
});

check("QA-HYB-13: opencode --format json — usage из step_finish; текстовый V2 — честный unknown", () => {
  // Физический контракт 13.12.2026 (V2 2.2.3): два step_finish суммируются;
  // tokensIn включает cache.read/write, tokensOut — reasoning; cost reported.
  const step = (tokens, cost) =>
    JSON.stringify({
      type: "step_finish",
      part: { type: "step-finish", tokens, ...(cost === undefined ? {} : { cost }) },
    });
  const jsonl = [
    JSON.stringify({ type: "step_start", part: { type: "step-start" } }),
    step({ input: 1, output: 161, reasoning: 0, cache: { read: 1025, write: 0 } }, 0),
    step({ input: 10, output: 5, reasoning: 2, cache: { read: 100, write: 3 } }, 0.002),
  ].join("\n");
  const usage = hu.normalizeInvocationUsage({ stdout: jsonl }, "opencode");
  assert.equal(usage.tokensIn, 1 + 1025 + 10 + 100 + 3);
  assert.equal(usage.tokensOut, 161 + 5 + 2);
  assert.equal(usage.tokensTotal, 1139 + 168);
  assert.equal(usage.costUsd, 0.002);
  assert.equal(usage.costSource, "reported");
  assert.equal(usage.methodology, "harness-structured");
  // Локальная структурная ноль-цена шага — reported 0, не unknown.
  const local = hu.normalizeInvocationUsage(
    { stdout: step({ input: 1, output: 161, reasoning: 0, cache: { read: 1025, write: 0 } }, 0) },
    "opencode",
  );
  assert.equal(local.costUsd, 0);
  assert.equal(local.costSource, "reported");
  assert.ok(local.tokensTotal > 0);
  // Текстовый V2-вывод usage не несёт (причина tokensUnknown 6/6) — null, не 0.
  const textV2 = hu.normalizeInvocationUsage({ stdout: "> build · qwen3-light:latest\nOK" }, "opencode");
  assert.equal(textV2.tokensTotal, null);
  assert.equal(textV2.costUsd, null);
  assert.equal(textV2.costSource, "unknown");
});

check("HYB-0.3: estimated — только по датированной книге цен HYB-3.5", () => {
  const entry = {
    modelId: "fake/model-1",
    inputPer1kUsd: 0.002,
    outputPer1kUsd: 0.004,
    priceAsOf: "2026-12-01",
    source: "fake official price list (test fixture)",
  };
  const book = { entries: [entry] };
  assert.deepEqual(hu.validateReferencePriceBook(book), []);
  const parsed = { inputTokens: 1000, outputTokens: 500, totalTokens: 1500, costUsd: null };
  const estimated = hu.normalizeParsedUsage(parsed, { modelId: "fake/model-1", priceBook: book });
  assert.equal(estimated.costSource, "estimated");
  assert.equal(estimated.costUsd, 0.004);
  assert.equal(estimated.priceAsOf, "2026-12-01");
  assert.match(estimated.methodology, /price-book:/);

  const undated = hu.normalizeParsedUsage(parsed, {
    modelId: "fake/model-1",
    priceBook: { entries: [{ ...entry, priceAsOf: "" }] },
  });
  assert.equal(undated.costSource, "unknown", "без даты оценки нет");
  assert.equal(undated.costUsd, null);
  const emptyBook = hu.normalizeParsedUsage(parsed, { modelId: "fake/model-1", priceBook: hu.DEFAULT_REFERENCE_PRICE_BOOK });
  assert.equal(emptyBook.costSource, "unknown", "пустой реестр до HYB-3.5 не оценивает");
  assert.ok(hu.validateReferencePriceBook({ entries: [{ ...entry, source: "" }] }).length > 0);
  assert.ok(hu.validateReferencePriceBook({ entries: [{ ...entry, inputPer1kUsd: -1 }] }).length > 0);
  assert.ok(hu.validateReferencePriceBook({ entries: [entry, entry] }).length > 0, "дубликат modelId запрещён");
});

check("HYB-0.2 modeled: override reported-$0 + cache-раздельный тариф", () => {
  const entry = {
    modelId: "fake/cloud-1",
    inputPer1kUsd: 0.002,
    outputPer1kUsd: 0.004,
    cacheReadPer1kUsd: 0.0002,
    priceAsOf: "2026-12-15",
    source: "modeled test price book",
  };
  const book = { entries: [entry] };
  assert.deepEqual(hu.validateReferencePriceBook(book), []);
  assert.ok(hu.validateReferencePriceBook({ entries: [{ ...entry, cacheReadPer1kUsd: -1 }] }).length > 0);
  // estimateCostFromBook с разделением: tokensIn=100000 (из них cache 90000), out=10000:
  // fresh 10000×0.002/1k=0.02 + cache 90000×0.0002/1k=0.018 + out 10000×0.004/1k=0.04 → 0.078.
  assert.equal(hu.estimateCostFromBook(100000, 10000, "fake/cloud-1", book, 90000).costUsd, 0.078);
  // Без разбивки кэша — прежняя формула целиком по input-цене: 0.2 + 0.04 = 0.24.
  assert.equal(hu.estimateCostFromBook(100000, 10000, "fake/cloud-1", book, null).costUsd, 0.24);
  // Проброс cacheReadTokens через нормализатор (без книги цена остаётся reported).
  const norm = hu.normalizeParsedUsage(
    { inputTokens: 100000, outputTokens: 10000, totalTokens: 110000, costUsd: 0, cacheReadTokens: 90000 },
    { modelId: "fake/cloud-1" },
  );
  assert.equal(norm.cacheReadTokens, 90000);
  assert.equal(norm.costSource, "reported");
  // Modeled override: reported $0 + токены → estimated по датированной книге.
  const modeled = hu.applyModeledPriceOverride(norm, "fake/cloud-1", book);
  assert.equal(modeled.costSource, "estimated");
  assert.equal(modeled.costUsd, 0.078);
  assert.equal(modeled.priceAsOf, "2026-12-15");
  assert.match(modeled.methodology, /modeled-price-book:/);
  // Reported ненулевая цена не трогается; unknown не трогается; чужая модель — без изменений.
  assert.equal(hu.applyModeledPriceOverride({ ...norm, costUsd: 0.5 }, "fake/cloud-1", book).costUsd, 0.5);
  assert.equal(hu.applyModeledPriceOverride({ ...norm, costUsd: null, costSource: "unknown" }, "fake/cloud-1", book).costSource, "unknown");
  assert.equal(hu.applyModeledPriceOverride(norm, "ollama/local-1", book).costUsd, 0);
  assert.equal(hu.applyModeledPriceOverride(norm, "fake/cloud-1", undefined).costUsd, 0);
});

check("HYB-0.3: матрица харнессов покрывает HARNESS_VALUES + generic-http", () => {
  const rows = new Map(hu.HARNESS_USAGE_MATRIX.map((row) => [row.harness, row]));
  for (const harness of inv.HARNESS_VALUES) {
    assert.ok(rows.has(harness), `нет строки матрицы для ${harness}`);
  }
  assert.equal(rows.get("generic-http").tokens, "pending", "generic-http появится в HYB-3.5");
  assert.equal(rows.get("claude-code").cost, "reported");
  assert.equal(rows.get("codex").cost, "none");
  assert.equal(rows.get("gemini").cost, "none");
  // Инвокерная сборка команды не пострадала от подключения нормализатора.
  // QA-HYB-3 follow-up: env:{} обязателен — без него на win32-хосте с реальным
  // PATH резолвер возвращает настоящий bin/opencode.exe, а не голое имя.
  const built = new inv.OpencodeCliInvoker().buildCommand({ prompt: "hi", env: {} });
  assert.equal(built.commandPath, "opencode");
});

check("HYB-0.3: нормализованный usage проходит строгую схему записи HYB-0.1", () => {
  const jsonl = JSON.stringify({ type: "turn.completed", usage: { input_tokens: 7, output_tokens: 3 } });
  const n = hu.normalizeInvocationUsage({ stdout: jsonl }, "codex");
  const record = attempt({
    taskId: "t1",
    tokensIn: n.tokensIn,
    tokensOut: n.tokensOut,
    totalTokens: n.tokensTotal,
    costUsd: n.costUsd,
    costSource: n.costSource,
  });
  assert.ok(hb.isHybridAttemptRecord(record));
  const report = hb.buildHybridBenchReport([record], { generatedAt: "2026-12-12T00:00:00.000Z" });
  const arm = report.arms.find((a) => a.arm === "always-local");
  assert.equal(arm.costUnknownAccepted, 1, "unknown исключён из полной стоимости, но виден");
  assert.equal(arm.avgFullCostUsd, null);
});

// ── HYB-1.1: снимок признаков (shadow, слой 2b) ──────────────────────────────

check("HYB-1.1: снимок-фикстура полна (все поля измерены)", () => {
  const snap = hf.buildHybridFeatureSnapshot(
    {
      taskType: "patch",
      repoIdentity: "C:\\agent-steward",
      languages: ["typescript"],
      toolPresetClass: "patch",
      budgeterContextTokens: 1200,
      gatePresent: true,
      gateType: "command",
      sensitivity: "internal",
      localOnly: false,
      deadlineMs: 600000,
      modelResident: true,
      freeVramMb: 9000,
      probeTtftMs: 120,
      probeTokPerSec: 42.5,
      harnessId: "opencode",
      providerId: "ollama",
      modelId: "ollama/mimo-v2.6:9b",
      egressAllowed: true,
      routedToCloud: false,
      providerCacheMark: "miss",
    },
    "2026-12-12T00:00:00.000Z",
  );
  const done = hf.hybridFeatureCompleteness(snap);
  assert.equal(done.missing.length, 0, `пропущено: ${done.missing.join(",")}`);
  assert.equal(done.present, 20);
  assert.match(snap.repoHash, /^[0-9a-f]{12}$/);
  assert.ok(hf.isHybridFeatureSnapshot(snap));
});

check("HYB-1.1: пустой вход — все null, полнота 0, неизвестное не ноль", () => {
  const snap = hf.buildHybridFeatureSnapshot({}, "2026-12-12T00:00:00.000Z");
  assert.equal(snap.schemaVersion, "1");
  assert.equal(snap.capturedAt, "2026-12-12T00:00:00.000Z");
  for (const name of hf.HYBRID_FEATURE_FIELD_NAMES) {
    assert.equal(snap[name], null, `${name} должно быть null`);
  }
  const done = hf.hybridFeatureCompleteness(snap);
  assert.equal(done.present, 0);
  assert.equal(done.total, 20);
  assert.equal(done.missing.length, 20);
});

check("HYB-1.1: санитайзеры отсекают мусор в null и округляют счётчики", () => {
  const snap = hf.buildHybridFeatureSnapshot({
    deadlineMs: -5,
    probeTokPerSec: 0,
    freeVramMb: Number.NaN,
    taskType: "   ",
    budgeterContextTokens: 12.7,
    gatePresent: "yes",
  });
  assert.equal(snap.deadlineMs, null);
  assert.equal(snap.probeTokPerSec, null);
  assert.equal(snap.freeVramMb, null);
  assert.equal(snap.taskType, null);
  assert.equal(snap.budgeterContextTokens, 13);
  assert.equal(snap.gatePresent, null);
});

check("HYB-1.1: языки по путям + хэш идентичности repo", () => {
  assert.deepEqual(hf.languagesFromPaths(["a.ts", "b.tsx", "c.py", "d.unknown", "README.md", "noext"]), [
    "markdown",
    "python",
    "typescript",
  ]);
  assert.deepEqual(hf.buildHybridFeatureSnapshot({ paths: ["src/main.go"] }).languages, ["go"]);
  const h1 = hf.hashRepoIdentity("C:/agent-steward");
  assert.match(h1, /^[0-9a-f]{12}$/);
  assert.equal(hf.hashRepoIdentity("C:/agent-steward"), h1);
  assert.notEqual(hf.hashRepoIdentity("C:\\agent-steward"), h1);
  assert.equal(hf.hashRepoIdentity("   "), null);
});

check("HYB-1.1: старые строки читаются толерантно, чужая версия отвергается", () => {
  const old = { schemaVersion: "1", capturedAt: "2026-01-01T00:00:00.000Z", taskType: "docs" };
  const norm = hf.normalizeHybridFeatureSnapshot(old);
  assert.ok(norm);
  assert.equal(norm.taskType, "docs");
  assert.equal(norm.gatePresent, null);
  const rec = hf.parseHybridFeatureRecord(old);
  assert.ok(rec);
  assert.equal(rec.outcome, null);
  const junky = { schemaVersion: "1", capturedAt: "2026-01-01T00:00:00.000Z", freeVramMb: "много" };
  assert.equal(hf.normalizeHybridFeatureSnapshot(junky).freeVramMb, null);
  assert.equal(hf.normalizeHybridFeatureSnapshot({ schemaVersion: "99", capturedAt: "x" }), null);
  assert.equal(hf.parseHybridFeatureRecord({ schemaVersion: "99", capturedAt: "x" }), null);
  const jsonl = [
    JSON.stringify(hf.attachHybridFeatureOutcome(norm, { gatePassed: true })),
    "not json",
    JSON.stringify({ schemaVersion: "99", capturedAt: "x" }),
  ].join("\n");
  const parsed = hf.parseHybridFeatureJsonl(jsonl);
  assert.equal(parsed.records.length, 1);
  assert.deepEqual(
    parsed.errors.map((e) => e.line),
    [2, 3],
  );
});

check("HYB-1.1: исход прикрепляется и санитизируется", () => {
  const snap = hf.buildHybridFeatureSnapshot({ taskType: "patch" });
  const rec = hf.attachHybridFeatureOutcome(snap, {
    gatePassed: true,
    firstPass: true,
    accepted: true,
    attempts: 1,
    durationMs: 500,
    escalationReason: "bogus-xyz",
  });
  assert.equal(rec.outcome.escalationReason, null);
  assert.equal(rec.outcome.gatePassed, true);
  assert.equal(rec.outcome.durationMs, 500);
  assert.equal(hf.attachHybridFeatureOutcome(snap, null).outcome, null);
  const round = hf.parseHybridFeatureRecord(JSON.parse(hf.serializeHybridFeatureRecord(rec)));
  assert.ok(round);
  assert.equal(round.outcome.durationMs, 500);
  assert.equal(round.snapshot.taskType, "patch");
});

check("HYB-1.1: shadow роутера не меняет решений; route() снимков не пишет", () => {
  const records = [];
  const withSink = rt.createCapabilityRouter({ featureSink: (r) => records.push(r) });
  const plain = rt.createCapabilityRouter({});
  for (const t of ["read_file", "patch", "unknown-xyz"]) {
    assert.deepEqual(withSink.route(t), plain.route(t));
  }
  assert.equal(records.length, 0, "route() не должен писать снимков");
  const d = withSink.learn({ taskType: "patch", model: "ollama/mimo-v2.6:9b", passed: true });
  assert.equal(records.length, 1);
  const rec = records[0];
  assert.equal(rec.snapshot.taskType, "patch");
  assert.equal(rec.snapshot.modelId, "ollama/mimo-v2.6:9b");
  assert.equal(rec.snapshot.routedToCloud, d.target === "cloud" ? true : d.target === "local" ? false : null);
  assert.equal(rec.outcome.gatePassed, true);
  assert.equal(rec.outcome.firstPass, true);
  assert.equal(rec.outcome.attempts, null);
  assert.equal(rec.outcome.durationMs, null);
  assert.equal(rec.outcome.escalationReason, "none");
  plain.learn({ taskType: "patch", model: "ollama/mimo-v2.6:9b", passed: true });
  assert.deepEqual(withSink.route("patch"), plain.route("patch"));
});

check("HYB-1.1: падающий sink проглатывается; без sink — no-op", () => {
  const throwing = rt.createCapabilityRouter({
    featureSink: () => {
      throw new Error("sink boom");
    },
  });
  const d = throwing.learn({ taskType: "read_file", passed: false });
  assert.equal(typeof d.target, "string");
  assert.ok(throwing.route("read_file"));
  assert.equal(hf.recordHybridFeature(undefined, { taskType: "x" }), null);
  assert.equal(
    hf.recordHybridFeature(
      () => {
        throw new Error("boom");
      },
      { taskType: "x" },
    ),
    null,
  );
});

check("HYB-1.1: bench-запись со снимком и хвостами валидна, с битым снимком — нет", () => {
  const feats = hf.buildHybridFeatureSnapshot({ taskType: "docs", harnessId: "opencode", routedToCloud: false });
  assert.ok(hb.isHybridAttemptRecord(attempt({ stdoutTail: "l1\nl2", stderrTail: null, features: feats })));
  assert.equal(hb.isHybridAttemptRecord(attempt({ features: { schemaVersion: "99" } })), false);
  assert.equal(hb.isHybridAttemptRecord(attempt({ stdoutTail: 42 })), false);
});

// ── HYB-1.2: shadow-предиктор Router v2 ─────────────────────────────────────

const v2Record = (overrides, features) => ({
  ...attempt(overrides),
  ...(features ? { features } : {}),
});
const v2Snap = (input) => hf.buildHybridFeatureSnapshot({ taskType: "patch", ...input }, "2026-12-12T00:00:00.000Z");

check("HYB-1.2: выборки — первая локальная попытка на задачу, класс из снимка", () => {
  const records = [
    v2Record({ taskId: "a", taskClass: "docs", arm: "always-local" }),
    v2Record({ taskId: "a", taskClass: "docs", arm: "router", attemptIndex: 1, verdict: "fail", gatePassed: false, firstPass: false }),
    v2Record({ taskId: "a", taskClass: "docs", arm: "router", attemptIndex: 2, harness: "claude-code", model: "claude-sonnet-4-5", costUsd: null, costSource: "unknown" }),
    v2Record({ taskId: "b", taskClass: "docs", arm: "router", attemptIndex: 1 }, v2Snap({ taskType: "patch" })),
  ];
  const samples = v2.collectHybridRouterV2Samples(records);
  assert.equal(samples.length, 2, "производная router-запись не двоит выборку");
  assert.equal(samples.find((s) => s.taskId === "a").firstPass, true);
  assert.equal(samples.find((s) => s.taskId === "b").taskClass, "patch", "класс берётся из снимка HYB-1.1");
});

check("HYB-1.5: повторы задачи в разных прогонах — отдельные выборки (ключ задача+recordedAt)", () => {
  const records = [
    v2Record({ taskId: "a", taskClass: "docs", arm: "always-local", recordedAt: "2026-12-20T10:00:00.000Z" }),
    v2Record({ taskId: "a", taskClass: "docs", arm: "always-local", recordedAt: "2026-12-20T11:00:00.000Z", firstPass: false, gatePassed: false }),
    v2Record({ taskId: "a", taskClass: "docs", arm: "always-local", recordedAt: "2026-12-20T12:00:00.000Z" }),
    // router-производная для той же задачи выборку не добавляет
    v2Record({ taskId: "a", taskClass: "docs", arm: "router", attemptIndex: 1, recordedAt: "2026-12-20T13:00:00.000Z" }),
    // задача без always-local: fallback на первую router-попытку сохраняется
    v2Record({ taskId: "b", taskClass: "docs", arm: "router", attemptIndex: 1, recordedAt: "2026-12-20T14:00:00.000Z" }),
  ];
  const samples = v2.collectHybridRouterV2Samples(records);
  assert.equal(samples.length, 4, "3 повтора + 1 fallback, без двоения router-записи");
  const stats = v2.buildHybridRouterV2ClassStats(samples);
  assert.equal(stats.get("docs").samples, 4);
  assert.equal(stats.get("docs").firstPassCount, 3);
});

check("HYB-1.2: класс с малым числом выборок — предиктор не применяется", () => {
  const samples = v2.collectHybridRouterV2Samples([v2Record({ taskId: "a" })]);
  const stats = v2.buildHybridRouterV2ClassStats(samples);
  const pred = v2.predictHybridRouterV2({ snapshot: null, taskClass: "docs" }, stats, 0.05);
  assert.equal(pred.applies, false);
  assert.equal(pred.pLocalFirstPass, null);
  assert.ok(Math.abs(pred.baselineRate - 2 / 3) < 1e-12, "базлайн виден даже при неприменимости");
  assert.equal(pred.expectedFullCostUsd, null);
});

check("HYB-1.2: сдвиги по признакам двигают P в обе стороны; P клампится", () => {
  const records = Array.from({ length: 10 }, (_, i) =>
    v2Record({ taskId: `p${i}`, taskClass: "patch" }),
  );
  const stats = v2.buildHybridRouterV2ClassStats(v2.collectHybridRouterV2Samples(records));
  assert.equal(stats.get("patch").samples, 10);
  const good = v2.predictHybridRouterV2(
    { snapshot: v2Snap({ gatePresent: true, modelResident: true, probeTokPerSec: 30 }), taskClass: "patch" },
    stats,
    0.05,
  );
  const bad = v2.predictHybridRouterV2(
    { snapshot: v2Snap({ gatePresent: false, modelResident: false, probeTokPerSec: 2 }), taskClass: "patch" },
    stats,
    0.05,
  );
  assert.equal(good.pLocalFirstPass, 0.99, "11/12 + 0.05 + 0.05 клампится в 0.99");
  assert.ok(good.adjustments.includes("gate+") && good.adjustments.includes("fast-probe"));
  assert.ok(bad.pLocalFirstPass < good.baselineRate, "плохие признаки снижают P ниже базлайна");
  assert.ok(bad.adjustments.includes("not-resident") && bad.adjustments.includes("slow-probe"));
});

check("HYB-1.2: ожидаемая стоимость честно null при неизвестных ценах", () => {
  const unknownRecords = Array.from({ length: 3 }, (_, i) =>
    v2Record({ taskId: `u${i}`, taskClass: "patch", costUsd: null, costSource: "unknown" }),
  );
  const unknownStats = v2.buildHybridRouterV2ClassStats(v2.collectHybridRouterV2Samples(unknownRecords));
  const predUnknown = v2.predictHybridRouterV2({ snapshot: null, taskClass: "patch" }, unknownStats, 0.05);
  assert.equal(predUnknown.applies, true);
  assert.equal(predUnknown.expectedFullCostUsd, null, "нет известных локальных цен — нет оценки, не $0");

  const knownRecords = Array.from({ length: 3 }, (_, i) =>
    v2Record({ taskId: `k${i}`, taskClass: "patch", costUsd: 0.002 }),
  );
  const knownStats = v2.buildHybridRouterV2ClassStats(v2.collectHybridRouterV2Samples(knownRecords));
  const noCloudMean = v2.predictHybridRouterV2({ snapshot: null, taskClass: "patch" }, knownStats, null);
  assert.equal(noCloudMean.expectedFullCostUsd, null, "без облачной средней оценки нет тоже");
  const stated = v2.predictHybridRouterV2({ snapshot: null, taskClass: "patch" }, knownStats, 0.05);
  assert.ok(stated.pLocalFirstPass !== null);
  assert.ok(Math.abs(stated.expectedFullCostUsd - (0.002 + (1 - stated.pLocalFirstPass) * 0.05)) < 1e-12);
});

check("HYB-1.2: синтетика с корреляцией признаков — выигрыш над базой L2", () => {
  const mk = (i, good) =>
    v2Record(
      {
        taskId: `s${i}`,
        taskClass: "patch",
        firstPass: good,
        verdict: good ? "pass" : "fail",
        gatePassed: good,
        gateExitCode: good ? 0 : 1,
        escalationReason: good ? "none" : "stable-fail",
        costUsd: null,
        costSource: "unknown",
      },
      v2Snap(
        good
          ? { gatePresent: true, modelResident: true, probeTokPerSec: 30 }
          : { gatePresent: false, modelResident: false, probeTokPerSec: 2 },
      ),
    );
  const records = [mk(0, true), mk(1, true), mk(2, true), mk(3, false), mk(4, false), mk(5, false)];
  const report = v2.evaluateHybridRouterV2Shadow(records);
  assert.equal(report.samples, 6);
  assert.equal(report.applicableSamples, 6);
  assert.equal(report.verdict, "win");
  assert.deepEqual(report.applicableClasses, ["patch"]);
  assert.equal(report.classes[0].win, true);
  assert.ok(report.classes[0].predictorBrier < report.classes[0].baselineBrier);
  assert.match(v2.formatHybridRouterV2Markdown(report), /ВЫИГРЫШ/);
});

checkAsync("HYB-1.2: реальные данные HYB-0.2 — недостаточно выборок, скрипт shadow работает", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const input = path.resolve(here, "../../docs/hybrid-0.2-attempts.jsonl");
  const parsed = hb.parseHybridBenchJsonl(fs.readFileSync(input, "utf8"));
  assert.equal(parsed.errors.length, 0);
  const before = JSON.stringify(parsed.records);
  const report = v2.evaluateHybridRouterV2Shadow(parsed.records);
  assert.equal(JSON.stringify(parsed.records), before, "оценка не мутирует вход");
  assert.equal(report.samples, 2);
  assert.equal(report.verdict, "insufficient-data");
  assert.deepEqual(report.applicableClasses, []);
  assert.equal(report.cloudMeanCostUsd, null, "облачные цены HYB-0.2 неизвестны — честный null");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hyb12-"));
  const out = path.join(tmp, "shadow.json");
  const script = path.resolve(here, "../../scripts/hybrid-bench.mjs");
  const run = spawnSync(process.execPath, [script, "shadow", "--input", input, "--out", out], {
    encoding: "utf8",
    timeout: 120000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /НЕДОСТАТОЧНО ДАННЫХ/);
  const written = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(written.verdict, "insufficient-data");
  assert.equal(written.format, v2.HYBRID_ROUTER_V2_FORMAT);
});

// ─── HYB-2.1: escalation bundle v2 ───
check("HYB-2.1: состав и stable-prefix-first порядок", () => {
  const bundle = hb2.buildHybridEscalationBundle({
    taskName: "demo",
    stepName: "s1",
    target: "patch",
    gateCommand: "node test/unit/test-docs.mjs",
    gateExitCode: 1,
    prompt: "SCOPE: src/a.ts",
    error: "gate failed",
    stdout: "out line",
    stderr: "err line",
    failedTests: ["test/unit/test-docs.mjs :: docs"],
    diffStat: " src/a.ts | 2 +-",
    diff: "+x",
    writeScope: ["src/**"],
    forbiddenPaths: ["docs/**"],
    constraints: ["не трогать lockfiles"],
    priorAttempts: [{ attemptIndex: 1, verdict: "fail", gatePassed: false, error: "boom", durationMs: 120 }],
    escalationReason: "stable-fail",
  });
  assert.equal(bundle.bundleVersion, 1);
  assert.ok(bundle.text.includes("Bundle-версия: 1"));
  assert.ok(bundle.text.indexOf("SCOPE") < bundle.text.indexOf("Причина эскалации"));
  assert.ok(bundle.text.indexOf("Запретные маски") < bundle.text.indexOf("Причина эскалации"));
  assert.ok(bundle.text.indexOf("Исходные ограничения") < bundle.text.indexOf(" stdout") || bundle.text.indexOf("Исходные ограничения") < bundle.text.indexOf("Причина"));
  assert.ok(bundle.text.startsWith(bundle.stablePrefixText), "stablePrefixText — префикс текста без обрезки");
  assert.ok(bundle.sections.some((s) => s.stable), "stable-секции помечены");
  assert.ok(bundle.sections.some((s) => !s.stable), "volatile-секции помечены");
  assert.ok(bundle.text.includes("не трогать lockfiles"));
  assert.ok(bundle.text.includes("попытка 1"));
  assert.ok(bundle.text.includes("test/unit/test-docs.mjs :: docs"), "имя падающего теста на месте");
});

check("HYB-2.1: маски выводятся из gate-команды, write-scope и явных запретов", () => {
  assert.deepEqual(hb2.hybridGateFilesFromCommand("node test/x.mjs && npm test"), ["test/x.mjs"]);
  assert.deepEqual(hb2.hybridGateFilesFromCommand("npm test"), []);
  const bundle = hb2.buildHybridEscalationBundle({
    taskName: "demo",
    gateCommand: "node test/unit/test-docs.mjs",
    error: "x",
    diffStat: "",
    diff: "",
    writeScope: ["src/**"],
    forbiddenPaths: ["docs/**", "docs/**", " a.md "],
  });
  assert.deepEqual(bundle.masks.gateFiles, ["test/unit/test-docs.mjs"]);
  assert.deepEqual(bundle.masks.forbiddenPaths, ["a.md", "docs/**"]);
  assert.deepEqual(bundle.masks.writeScope, ["src/**"]);
  assert.ok(bundle.text.includes("Не редактировать файлы гейта"));
  assert.ok(bundle.text.includes("Писать только внутри write-scope: src/**"));
});

check("HYB-2.1: бюджеты с явными маркерами обрезки; сводка прошлых попыток — последние 5", () => {
  const bigStdout = "x".repeat(60000);
  const priorAttempts = Array.from({ length: 8 }, (_, i) => ({ attemptIndex: i + 1, verdict: "fail" }));
  const bundle = hb2.buildHybridEscalationBundle({
    taskName: "demo",
    error: "boom",
    stdout: bigStdout,
    diffStat: "",
    diff: "",
    maxBytes: 32768,
    priorAttempts,
  });
  assert.ok(bundle.text.includes("секция «stdout» усечена"), "секционный маркер обрезки");
  assert.ok(bundle.truncated, "флаг truncated");
  const tight = hb2.buildHybridEscalationBundle({
    taskName: "demo",
    error: "boom",
    stdout: bigStdout,
    diffStat: "",
    diff: "",
    maxBytes: 4096,
    priorAttempts,
  });
  assert.ok(tight.totalBytes <= 4096, `totalBytes=${tight.totalBytes} <= 4096`);
  assert.ok(tight.text.includes("пак усечён до 4096 байт"), "глобальный маркер обрезки");
  const attemptLines = bundle.text.split("\n").filter((l) => l.includes("попытка"));
  assert.equal(attemptLines.length, 5);
});

check("HYB-2.1: секреты вырезаны везде, ${secret:...} ссылки сохранены", () => {
  const bundle = hb2.buildHybridEscalationBundle({
    taskName: "demo",
    error: "TOKEN=fake-secret-12345 boom",
    stdout: "API_KEY=zzz999secret",
    diffStat: "",
    diff: "",
    constraints: ["используй ${secret:MY_TOKEN} из хранилища"],
    priorAttempts: [{ attemptIndex: 1, verdict: "fail", error: "password: hunter2value" }],
  });
  assert.ok(!bundle.text.includes("fake-secret-12345"));
  assert.ok(!bundle.text.includes("zzz999secret"));
  assert.ok(!bundle.text.includes("hunter2value"));
  assert.ok(bundle.text.includes("***"), "маркер редакшена");
  assert.ok(bundle.text.includes("${secret:MY_TOKEN}"), "ссылка на секрет не тронута");
});

check("HYB-2.1: audit — причина эскалации валидируется, bundleVersion в audit", () => {
  const bogus = hb2.buildHybridEscalationBundle({
    taskName: "demo",
    error: "e",
    diffStat: "",
    diff: "",
    escalationReason: "nonsense",
  }, "2026-12-12T00:00:00.000Z");
  assert.equal(bogus.audit.reason, "unknown");
  assert.ok(bogus.text.includes("Классификация: unknown"));
  const valid = hb2.buildHybridEscalationBundle({
    taskName: "demo",
    error: "e",
    diffStat: "",
    diff: "",
    escalationReason: "flake",
  });
  assert.equal(valid.audit.reason, "flake");
  assert.equal(valid.audit.bundleVersion, 1);
  assert.equal(valid.audit.taskName, "demo");
  assert.equal(bogus.audit.generatedAt, "2026-12-12T00:00:00.000Z");
  assert.deepEqual(valid.audit.sections, valid.sections);
});

check("HYB-2.1: v1 pack цел и работает как раньше", () => {
  const pack = esc.buildEscalationContextPack({
    taskName: "demo",
    error: "e",
    stdout: "o",
    diffStat: "",
    diff: "",
  });
  assert.equal(typeof pack.text, "string");
  assert.ok(pack.text.length > 0);
  assert.ok(pack.sections.length > 0);
});

// --- HYB-2.4: cross-harness bundle compat -----------------------------------

const hyb24Bundle = hb2.buildHybridEscalationBundle({
  taskName: "hyb24-contract",
  stepName: "execute",
  target: "local → cloud",
  gateCommand: "node test/unit/test-hybrid.mjs",
  gateExitCode: 1,
  stdout: "FAIL test/unit/test-hybrid.mjs",
  stderr: "",
  error: "GATE: упал",
  prompt: "SCOPE: только src/core/example.ts\n\nИсправь тест.",
  diffStat: "",
  diff: "",
  writeScope: ["src/core/example.ts"],
  priorAttempts: [{ attemptIndex: 1, verdict: "fail", gatePassed: false, error: "GATE: упал" }],
  escalationReason: "stable-fail",
});

check("HYB-2.4: реестр адаптеров покрывает все harness + generic-http, режимы по приёмке", () => {
  const ids = hb2.HYBRID_BUNDLE_HARNESS_ADAPTERS.map((adapter) => adapter.harnessId);
  assert.equal(ids.length, 8);
  for (const harness of inv.HARNESS_VALUES) assert.ok(ids.includes(harness), `нет адаптера для ${harness}`);
  assert.ok(ids.includes("generic-http"));
  const mode = (id) => hb2.getHybridBundleHarnessAdapter(id).mode;
  assert.equal(mode("opencode"), "full");
  for (const harness of ["claude-code", "codex", "gemini", "cursor-cli"]) assert.equal(mode(harness), "headless-prompt");
  for (const harness of ["dsh-headless", "acp"]) assert.equal(mode(harness), "session");
  assert.equal(mode("generic-http"), "degrade-to-prompt");
  const generic = hb2.getHybridBundleHarnessAdapter("generic-http");
  assert.equal(generic.nativeTools, false);
  assert.equal(generic.stewardAppliesPatch, true);
  for (const adapter of hb2.HYBRID_BUNDLE_HARNESS_ADAPTERS) assert.ok(adapter.liveSmokeNote.length > 0, adapter.harnessId);
});

check("HYB-2.4: contract по каждому harness (fake-исполнители), stable-prefix одинаков", () => {
  const fakePrompts = {};
  for (const adapter of hb2.HYBRID_BUNDLE_HARNESS_ADAPTERS) {
    const fakeInvoker = {
      capture(prompt) {
        fakePrompts[adapter.harnessId] = prompt;
      },
    };
    const delivered = hb2.buildHybridBundleForHarness(hyb24Bundle, adapter.harnessId);
    fakeInvoker.capture(delivered.text);
    assert.equal(delivered.audit.harnessId, adapter.harnessId);
    assert.equal(delivered.audit.mode, adapter.mode);
    assert.equal(delivered.audit.bundleVersion, 1);
    assert.ok(delivered.text.includes("# Контекст-пак эскалации"), adapter.harnessId);
    assert.ok(delivered.text.includes("- Bundle-версия: 1"), adapter.harnessId);
    const scopeIdx = delivered.text.indexOf("SCOPE:");
    const reasonIdx = delivered.text.indexOf("Причина эскалации");
    assert.ok(scopeIdx >= 0 && reasonIdx > scopeIdx, `${adapter.harnessId}: порядок stable-prefix нарушен`);
    assert.equal(delivered.stablePrefixText, hyb24Bundle.stablePrefixText, adapter.harnessId);
    if (!delivered.audit.degradeToPrompt) assert.equal(delivered.text, hyb24Bundle.text, adapter.harnessId);
  }
  assert.equal(Object.keys(fakePrompts).length, 8);
});

check("HYB-2.4: degrade generic-http — PATCH-хвост после полного bundle, пометка в audit", () => {
  const delivered = hb2.buildHybridBundleForHarness(hyb24Bundle, "generic-http");
  assert.equal(delivered.audit.degradeToPrompt, true);
  assert.equal(delivered.audit.mode, "degrade-to-prompt");
  assert.ok(delivered.text.startsWith(hyb24Bundle.text));
  assert.ok(delivered.text.includes("Degrade-to-prompt (HYB-2.4)"));
  assert.ok(delivered.text.includes("PATCH-BEGIN"));
  assert.ok(delivered.text.includes("PATCH-END"));
  assert.ok(delivered.text.includes("Применяет diff"));
});

check("HYB-2.4: неизвестный harness — громкая ошибка, не молчаливый пропуск", () => {
  assert.throws(() => hb2.getHybridBundleHarnessAdapter("nope"), /HYB-2\.4/);
  assert.throws(() => hb2.buildHybridBundleForHarness(hyb24Bundle, "nope"), /HYB-2\.4/);
  assert.equal(hb2.isHybridBundleHarnessId("opencode"), true);
  assert.equal(hb2.isHybridBundleHarnessId("nope"), false);
});

check("HYB-2.4: bundleMode в bench-записи валиден, снимок generic-http на диске", () => {
  assert.equal(hb.isHybridAttemptRecord(attempt({ bundleMode: "degrade-to-prompt" })), true);
  assert.equal(hb.isHybridAttemptRecord(attempt({ bundleMode: 42 })), false);
  assert.equal(hb.isHybridAttemptRecord(attempt({})), true);
  const snapshotPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", "hybrid-2.4-generic-http-bundle.md");
  const snapshot = fs.readFileSync(snapshotPath, "utf8");
  assert.ok(snapshot.includes("degrade-to-prompt"));
  assert.ok(snapshot.includes("Bundle-версия: 1"));
  assert.ok(snapshot.includes("PATCH-BEGIN"));
});

// --- HYB-3.1: пользовательская hybrid-политика -------------------------------

check("HYB-3.1: пустой ввод нормализуется в дефолтную политику", () => {
  const res = hp.validateHybridPolicy({});
  assert.equal(res.ok, true);
  assert.equal(res.policy.retentionTarget, 0.95);
  assert.equal(res.policy.costTier, "balanced");
  assert.equal(res.policy.exploreShare, 0.05);
  assert.equal(res.policy.maxFullCostPerAcceptedUsd, null);
  assert.equal(res.policy.providerAllowlist, null);
  assert.equal(res.policy.approvalBeforeCloudEscalation, false);
  assert.deepEqual(hp.DEFAULT_HYBRID_POLICY, res.policy);
});

check("HYB-3.1: невалидные значения и неизвестные ключи отклоняются", () => {
  assert.equal(hp.validateHybridPolicy(null).ok, false);
  assert.equal(hp.validateHybridPolicy("policy").ok, false);
  assert.equal(hp.validateHybridPolicy([]).ok, false);
  assert.ok(hp.validateHybridPolicy({ retentionTarget: 0 }).errors.some((e) => e.includes("retentionTarget")));
  assert.ok(hp.validateHybridPolicy({ retentionTarget: 1.5 }).errors.some((e) => e.includes("retentionTarget")));
  assert.ok(hp.validateHybridPolicy({ nope: 1 }).errors.some((e) => e.includes("неизвестн")));
  assert.ok(hp.validateHybridPolicy({ costTier: "turbo" }).errors.some((e) => e.includes("costTier")));
  assert.ok(
    hp.validateHybridPolicy({ maxFullCostPerAcceptedUsd: -1 }).errors.some((e) =>
      e.includes("maxFullCostPerAcceptedUsd"),
    ),
  );
});

check("HYB-3.1: невалидные комбинации политики отклоняются", () => {
  const overlap = hp.validateHybridPolicy({ localOnlyClasses: ["patch"], sensitiveClasses: ["patch"], providerAllowlist: ["anthropic"] });
  assert.equal(overlap.ok, false);
  assert.ok(overlap.errors.some((e) => e.includes("local-only") && e.includes("sensitive")));
  const sensitiveNoAllow = hp.validateHybridPolicy({ sensitiveClasses: ["docs"] });
  assert.equal(sensitiveNoAllow.ok, false);
  assert.ok(sensitiveNoAllow.errors.some((e) => e.includes("providerAllowlist")));
  const egressNoProvider = hp.validateHybridPolicy({ egressAllowlist: ["*.example.com"], providerAllowlist: [] });
  assert.equal(egressNoProvider.ok, false);
  assert.ok(egressNoProvider.errors.some((e) => e.includes("egressAllowlist")));
  const undated = hp.validateHybridPolicy({
    referencePriceOverrides: [{ modelId: "m", inputPer1kUsd: 1, outputPer1kUsd: 2, priceAsOf: "", source: "x" }],
  });
  assert.equal(undated.ok, false);
  assert.ok(undated.errors.some((e) => e.includes("referencePriceOverrides")));
});

check("HYB-3.1: local-only класс полностью запрещает облачный egress", () => {
  const policy = hp.validateHybridPolicy({ localOnlyClasses: ["patch"] }).policy;
  const decision = hp.evaluateHybridPolicy(policy, { taskClass: "patch", providerId: "anthropic" });
  assert.equal(decision.target, "local");
  assert.equal(decision.egressAllowed, false);
  assert.ok(decision.reasons.some((r) => r.includes("local-only")));
  const other = hp.evaluateHybridPolicy(policy, { taskClass: "docs", providerId: "anthropic" });
  assert.equal(other.target, "cloud");
  assert.equal(other.egressAllowed, true);
});

check("HYB-3.1: sensitive-класс ходит только к allowlist-провайдеру", () => {
  const policy = hp.validateHybridPolicy({
    sensitiveClasses: ["docs"],
    providerAllowlist: ["anthropic"],
    egressAllowlist: ["*.anthropic.com"],
  }).policy;
  const allowed = hp.evaluateHybridPolicy(policy, {
    taskClass: "docs",
    providerId: "anthropic",
    endpointHost: "api.anthropic.com",
  });
  assert.equal(allowed.target, "cloud");
  assert.equal(allowed.egressAllowed, true);
  const wrongProvider = hp.evaluateHybridPolicy(policy, {
    taskClass: "docs",
    providerId: "openai",
    endpointHost: "api.openai.com",
  });
  assert.equal(wrongProvider.target, "local");
  assert.equal(wrongProvider.egressAllowed, false);
  const noProvider = hp.evaluateHybridPolicy(policy, { taskClass: "docs", endpointHost: "api.anthropic.com" });
  assert.equal(noProvider.egressAllowed, false);
});

check("HYB-3.1: потолок полной стоимости: превышение ведёт в local, unknown честно unverifiable", () => {
  const policy = hp.validateHybridPolicy({ maxFullCostPerAcceptedUsd: 0.05 }).policy;
  const over = hp.evaluateHybridPolicy(policy, { taskClass: "patch", expectedFullCostUsd: 0.2 });
  assert.equal(over.target, "local");
  assert.equal(over.costCeilingExceeded, true);
  const unknown = hp.evaluateHybridPolicy(policy, { taskClass: "patch", expectedFullCostUsd: null });
  assert.equal(unknown.costCeilingExceeded, null);
  assert.equal(unknown.ceilingUnverifiable, true);
  const under = hp.evaluateHybridPolicy(policy, { taskClass: "patch", expectedFullCostUsd: 0.01 });
  assert.equal(under.costCeilingExceeded, false);
  assert.equal(under.ceilingUnverifiable, false);
});

check("HYB-3.1: approval-флаг и retention-gap (null честно пробрасывается)", () => {
  const policy = hp.validateHybridPolicy({ approvalBeforeCloudEscalation: true }).policy;
  assert.equal(hp.evaluateHybridPolicy(policy, { taskClass: "docs" }).approvalRequired, true);
  const ceilingPolicy = hp.validateHybridPolicy({
    approvalBeforeCloudEscalation: true,
    maxFullCostPerAcceptedUsd: 0.05,
  }).policy;
  assert.equal(
    hp.evaluateHybridPolicy(ceilingPolicy, { taskClass: "docs", expectedFullCostUsd: 999 }).approvalRequired,
    false,
  );
  assert.ok(Math.abs(hp.retentionGapVsPolicy(policy, 0.9) + 0.05) < 1e-9);
  assert.equal(hp.retentionGapVsPolicy(policy, null), null);
  assert.equal(hp.meetsRetentionTarget(policy, 0.96), true);
  assert.equal(hp.meetsRetentionTarget(policy, 0.9), false);
  assert.equal(hp.meetsRetentionTarget(policy, null), null);
});

check("HYB-3.1: паритет схемы ядро ↔ RPC (один источник)", () => {
  assert.deepEqual(ri.HybridPolicySchema, hp.HYBRID_POLICY_JSON_SCHEMA);
});

await checkAsync("HYB-3.1: CLI policy режим физически валидирует файл политики", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyb-policy-"));
  try {
    const okFile = path.join(dir, "policy.json");
    fs.writeFileSync(okFile, JSON.stringify({ costTier: "economy" }), "utf8");
    const okRun = spawnSync(process.execPath, ["scripts/hybrid-bench.mjs", "policy", "--input", okFile], {
      encoding: "utf8",
    });
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.ok(okRun.stdout.includes('"retentionTarget": 0.95'));
    assert.ok(okRun.stdout.includes('"exploreShare": 0.02'));
    const badFile = path.join(dir, "bad-policy.json");
    fs.writeFileSync(badFile, JSON.stringify({ localOnlyClasses: ["patch"], sensitiveClasses: ["patch"] }), "utf8");
    const badRun = spawnSync(process.execPath, ["scripts/hybrid-bench.mjs", "policy", "--input", badFile], {
      encoding: "utf8",
    });
    assert.equal(badRun.status, 1);
    assert.ok(badRun.stderr.includes("hybrid-bench policy:"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- HYB-3.2: Pareto weekly report ------------------------------------------

check("HYB-3.2: пустой набор — нет недель, удержание/экономия честно null", () => {
  const report = hw.buildHybridParetoWeeklyReport([], { generatedAt: "2026-12-12T00:00:00.000Z" });
  assert.equal(report.format, hw.HYBRID_PARETO_WEEKLY_FORMAT);
  assert.deepEqual(report.totals, { records: 0, weeks: 0, invalidRecordedAt: 0 });
  assert.deepEqual(report.weeks, []);
  assert.equal(report.overall.retentionVsAlwaysCloud.router, null);
  assert.equal(report.overall.fullCostSavingVsAlwaysCloud.router, null);
  assert.ok(report.methodology.some((m) => m.includes("≠ бухгалтерская цифра")));
});

check("HYB-3.2: ISO-ключ недели на границе года и на мусоре", () => {
  assert.equal(hw.hybridIsoWeekKey("2023-01-01T00:00:00.000Z"), "2022-W52");
  assert.equal(hw.hybridIsoWeekKey("2026-12-12T10:00:00.000Z"), "2026-W50");
  assert.equal(hw.hybridIsoWeekKey("not-a-date"), null);
});

check("HYB-3.2: две недели — удержание и double-pay экономия по неделям", () => {
  const records = fixtureRecords().map((r) => ({
    ...r,
    recordedAt: r.taskId === "t1" ? "2026-12-07T10:00:00.000Z" : "2026-12-14T10:00:00.000Z",
  }));
  const report = hw.buildHybridParetoWeeklyReport(records);
  assert.deepEqual(
    report.weeks.map((w) => w.week),
    ["2026-W50", "2026-W51"],
  );
  const [w50, w51] = report.weeks;
  assert.equal(w50.retentionVsAlwaysCloud.cloudAccepted, 1);
  assert.equal(w50.retentionVsAlwaysCloud.router, 1);
  assert.ok(Math.abs(w50.fullCostSavingVsAlwaysCloud.router - 0.8) < 1e-9);
  assert.equal(w51.retentionVsAlwaysCloud.cloudAccepted, 1);
  assert.ok(Math.abs(w51.fullCostSavingVsAlwaysCloud.router) < 1e-9);
  const md = hw.formatHybridParetoWeeklyMarkdown(report);
  assert.ok(md.includes("2026-W50") && md.includes("2026-W51"));
  assert.ok(md.includes("Контрфактическая оценка ≠ бухгалтерская цифра"));
});

check("HYB-3.2: неизвестная стоимость — экономия null, средняя цена null, не $0", () => {
  const records = fixtureRecords().map((r) => ({ ...r, costUsd: null, costSource: "unknown" }));
  const report = hw.buildHybridParetoWeeklyReport(records);
  assert.equal(report.overall.fullCostSavingVsAlwaysCloud.router, null);
  assert.equal(report.overall.fullCostSavingVsAlwaysCloud.alwaysLocal, null);
  for (const arm of report.overall.arms) assert.equal(arm.avgFullCostUsd, null);
  assert.ok(hw.formatHybridParetoWeeklyMarkdown(report).includes("—"));
});

await checkAsync("HYB-3.2: реальные данные HYB-0.2 и CLI weekly работают физически", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const input = path.resolve(here, "../../docs/hybrid-0.2-attempts.jsonl");
  const parsed = hb.parseHybridBenchJsonl(fs.readFileSync(input, "utf8"));
  assert.equal(parsed.errors.length, 0);
  const report = hw.buildHybridParetoWeeklyReport(parsed.records);
  assert.equal(report.weeks.length, 1);
  assert.equal(report.weeks[0].week, "2026-W50");
  const cloud = report.overall.arms.find((a) => a.arm === "always-cloud");
  assert.equal(cloud.tasks, 6);
  assert.equal(cloud.accepted, 3);
  assert.equal(report.overall.fullCostSavingVsAlwaysCloud.router, null);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hyb32-"));
  try {
    const out = path.join(tmp, "weekly.json");
    const script = path.resolve(here, "../../scripts/hybrid-bench.mjs");
    const run = spawnSync(process.execPath, [script, "weekly", "--input", input, "--out", out], {
      encoding: "utf8",
      timeout: 120000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes("2026-W50"));
    assert.ok(run.stdout.includes("Контрфактическая оценка ≠ бухгалтерская цифра"));
    const written = JSON.parse(fs.readFileSync(out, "utf8"));
    assert.equal(written.weeks[0].week, "2026-W50");
    assert.equal(written.format, hw.HYBRID_PARETO_WEEKLY_FORMAT);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --- HYB-3.5: реестр провайдеров + generic HTTP-инвокер ---------------------
// Fake node:http сервер на loopback: оба compat-режима, probe, usage HYB-0.3,
// отказ по egress до первого запроса, секрет не попадает в результат/ошибки.
async function withFakeProviderServer(fn) {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      const json = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "GET" && req.url === "/models") {
        return json(200, { data: [{ id: "fake-1" }, { id: "fake-2" }] });
      }
      if (req.method === "POST" && req.url === "/chat/completions") {
        if (body.model === "echo-secret") {
          res.writeHead(500, { "content-type": "text/plain" });
          return res.end(`upstream saw ${req.headers.authorization ?? ""}`);
        }
        if (req.headers.authorization !== "Bearer sk-fake-SECRET-99") return json(401, { error: "unauthorized" });
        return json(200, {
          choices: [{ message: { content: "pong-openai" } }],
          usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
        });
      }
      if (req.method === "POST" && req.url === "/v1/messages") {
        const keyOk =
          req.headers["x-api-key"] === "sk-fake-SECRET-99" ||
          req.headers.authorization === "Bearer sk-fake-SECRET-99";
        if (!keyOk) return json(401, { error: "unauthorized" });
        return json(200, {
          content: [{ type: "text", text: "pong-anthropic" }],
          usage: { input_tokens: 5, output_tokens: 3 },
        });
      }
      return json(404, { error: "not found" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    await fn(port, () => hits);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function fakeLoopbackProvider(port, extra = {}) {
  return {
    providerId: "fake-local",
    displayName: "Fake Local",
    compatMode: "openai",
    baseUrl: `http://127.0.0.1:${port}`,
    models: ["fake-1", "fake-2"],
    secretRef: "${secret:FAKE_KEY}",
    authMode: "bearer",
    referencePrices: [],
    allowLoopback: true,
    ...extra,
  };
}

const fakeResolver = (name) => (name === "FAKE_KEY" ? "sk-fake-SECRET-99" : null);

check("HYB-3.5: пресеты DeepSeek/GigaChat, цены пресетов пусты сознательно", () => {
  const deepseek = hp2.getHybridProviderPreset("deepseek");
  assert.ok(deepseek);
  assert.deepEqual(deepseek.models, ["deepseek-chat", "deepseek-reasoner"]);
  assert.ok(deepseek.compatModes.includes("openai") && deepseek.compatModes.includes("anthropic"));
  assert.equal(deepseek.referencePrices.length, 0);
  assert.ok(deepseek.liveSmokeNote.includes("pending-auth"));
  const gigachat = hp2.getHybridProviderPreset("GIGACHAT");
  assert.ok(gigachat);
  assert.ok(gigachat.models.includes("GigaChat-2-Max"));
  assert.equal(gigachat.referencePrices.length, 0);
  assert.equal(hp2.HYBRID_PROVIDER_PRESETS.length, 2);
  assert.equal(hp2.getHybridProviderPreset("nope"), null);
});

check("HYB-3.5: валидация отклоняет http/metadata/плоский секрет/даты без priceAsOf", () => {
  const valid = fakeLoopbackProvider(1234);
  assert.equal(hp2.validateHybridProviderConfig(valid).ok, true);
  const negatives = [
    { ...valid, baseUrl: "http://example.com" },
    { ...valid, baseUrl: "https://169.254.169.254/latest/meta-data", allowLoopback: false },
    { ...valid, secretRef: "sk-plain-123" },
    { ...valid, compatMode: "grpc" },
    {
      ...valid,
      referencePrices: [{ modelId: "fake-1", inputPer1kUsd: 0.01, source: "official:fake" }],
    },
  ];
  for (const bad of negatives) {
    const result = hp2.validateHybridProviderConfig(bad);
    assert.equal(result.ok, false, JSON.stringify(bad));
    assert.ok(result.errors.length > 0);
  }
});

check("HYB-3.5: билдеры обоих режимов без секрета в выводе", () => {
  const openai = hp2.buildOpenAiChatCompletionRequest({
    baseUrl: "https://api.example.com/v1",
    model: "fake-1",
    prompt: "hi",
  });
  assert.ok(openai.url.endsWith("/chat/completions"));
  assert.equal(openai.body.model, "fake-1");
  assert.equal(openai.body.messages[0].role, "user");
  const anthropic = hp2.buildAnthropicMessagesRequest({
    baseUrl: "https://api.example.com",
    model: "fake-1",
    prompt: "hi",
  });
  assert.ok(anthropic.url.endsWith("/v1/messages"));
  assert.equal(anthropic.headers["anthropic-version"], "2023-06-01");
  assert.equal(anthropic.body.max_tokens, 1024);
  const serialized = JSON.stringify({ openai, anthropic });
  assert.ok(!serialized.includes("Bearer"));
  assert.ok(!serialized.includes("sk-fake"));
});

await checkAsync("HYB-3.5: fake-HTTP openai invoke — usage unknown без датированной книги", async () => {
  await withFakeProviderServer(async (port) => {
    const invoker = new ghi.GenericHttpInvoker({
      provider: fakeLoopbackProvider(port),
      secretResolver: fakeResolver,
    });
    const result = await invoker.invoke({ prompt: "hi", model: "fake-1" });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "pong-openai");
    assert.equal(result.usage.tokensIn, 11);
    assert.equal(result.usage.tokensOut, 7);
    assert.equal(result.usage.tokensTotal, 18);
    assert.equal(result.usage.costSource, "unknown");
    assert.equal(result.usage.costUsd, null);
    assert.ok(!JSON.stringify(result).includes("sk-fake"));
  });
});

await checkAsync("HYB-3.5: датированная книга реестра даёт estimated по HYB-0.3", async () => {
  await withFakeProviderServer(async (port) => {
    const provider = fakeLoopbackProvider(port, {
      referencePrices: [
        { modelId: "fake-1", inputPer1kUsd: 0.01, outputPer1kUsd: 0.02, priceAsOf: "2026-01-01", source: "official:fake" },
      ],
    });
    const invoker = new ghi.GenericHttpInvoker({ provider, secretResolver: fakeResolver });
    const result = await invoker.invoke({ prompt: "hi", model: "fake-1" });
    assert.equal(result.exitCode, 0);
    assert.equal(result.usage.costSource, "estimated");
    assert.equal(result.usage.priceAsOf, "2026-01-01");
    assert.ok(Math.abs(result.usage.costUsd - 0.00025) < 1e-9, String(result.usage.costUsd));
  });
});

await checkAsync("HYB-3.5: fake-HTTP anthropic invoke — текст и usage", async () => {
  await withFakeProviderServer(async (port) => {
    const provider = fakeLoopbackProvider(port, { compatMode: "anthropic", authMode: "api-key-header" });
    const invoker = new ghi.GenericHttpInvoker({ provider, secretResolver: fakeResolver });
    const result = await invoker.invoke({ prompt: "hi", model: "fake-1" });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, "pong-anthropic");
    assert.equal(result.usage.tokensIn, 5);
    assert.equal(result.usage.tokensOut, 3);
    assert.equal(result.usage.tokensTotal, 8);
    assert.equal(result.usage.costSource, "unknown");
  });
});

await checkAsync("HYB-3.5: probe моделей, честные null и свежесть кэша", async () => {
  await withFakeProviderServer(async (port) => {
    const provider = fakeLoopbackProvider(port);
    const probe = await hp2.probeHybridProvider({ provider, secret: "sk-fake-SECRET-99" });
    assert.equal(probe.ok, true);
    assert.deepEqual(probe.models, ["fake-1", "fake-2"]);
    assert.equal(probe.contextTokens, null);
    assert.equal(probe.toolCalling, null);
    assert.equal(probe.usageReturned, null);
    const pinged = await hp2.probeHybridProvider({
      provider,
      secret: "sk-fake-SECRET-99",
      withCompletionPing: true,
    });
    assert.equal(pinged.ok, true);
    assert.equal(pinged.usageReturned, true);
    assert.equal(hp2.isHybridProviderProbeFresh(probe, { now: probe.probedAt }), true);
    const later = new Date(Date.parse(probe.probedAt) + 30 * 24 * 3600 * 1000).toISOString();
    assert.equal(hp2.isHybridProviderProbeFresh(probe, { now: later }), false);
  });
});

await checkAsync("HYB-3.5: egress-отказ политики HYB-3.1 до первого запроса", async () => {
  await withFakeProviderServer(async (port, hits) => {
    const policyResult = hp.validateHybridPolicy({ localOnlyClasses: ["patch"] });
    assert.equal(policyResult.ok, true);
    const invoker = new ghi.GenericHttpInvoker({
      provider: fakeLoopbackProvider(port),
      secretResolver: fakeResolver,
      policy: policyResult.policy,
      taskClass: "patch",
    });
    const before = hits();
    const result = await invoker.invoke({ prompt: "hi", model: "fake-1" });
    assert.notEqual(result.exitCode, 0);
    assert.ok(result.stderr.includes("local-only"), result.stderr);
    assert.equal(hits(), before);
  });
});

await checkAsync("HYB-3.5: секрет не попадает в stderr при ошибке апстрима", async () => {
  await withFakeProviderServer(async (port) => {
    const invoker = new ghi.GenericHttpInvoker({
      provider: fakeLoopbackProvider(port),
      secretResolver: fakeResolver,
    });
    const result = await invoker.invoke({ prompt: "hi", model: "echo-secret" });
    assert.equal(result.exitCode, 500);
    assert.ok(!result.stderr.includes("sk-fake-SECRET-99"), result.stderr);
    assert.ok(result.stderr.includes("***"), result.stderr);
  });
});

await checkAsync("HYB-3.5: физический CLI providers (список exit0, невалидный конфиг exit1)", async () => {
  const list = spawnSync("node", ["scripts/hybrid-bench.mjs", "providers"], { encoding: "utf8" });
  assert.equal(list.status, 0, list.stderr);
  assert.ok(list.stdout.includes("deepseek"), list.stdout);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-hyb35-"));
  try {
    const badPath = path.join(dir, "bad-provider.json");
    fs.writeFileSync(badPath, JSON.stringify({ providerId: "Bad_ID" }), "utf8");
    const bad = spawnSync("node", ["scripts/hybrid-bench.mjs", "providers", "--input", badPath], {
      encoding: "utf8",
    });
    assert.equal(bad.status, 1);
    assert.ok(`${bad.stdout}\n${bad.stderr}`.includes("hybrid-bench providers"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// HYB-1.3: gated enforce Router v2 за политикой HYB-3.1.
check("HYB-1.3: текущий гейт закрыт (insufficient-data/true) — enforce выключен до shadow-win", () => {
  assert.deepEqual(v2.HYBRID_ROUTER_V2_CURRENT_GATE, { shadowVerdict: "insufficient-data", killGatePassed: true });
  const decision = v2.decideHybridRouterV2Enforce({
    policy: hp.DEFAULT_HYBRID_POLICY,
    gate: v2.HYBRID_ROUTER_V2_CURRENT_GATE,
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.002 },
    cloudMeanCostUsd: 0.05,
    taskClass: "patch",
  });
  assert.equal(decision.enforced, false);
  assert.equal(decision.gateOpen, false);
  assert.equal(decision.canaryShare, 0);
  assert.equal(decision.target, "cloud");
  assert.ok(decision.reasons.some((r) => r.includes("гейт закрыт")));
});

check("HYB-1.3: shadow-win без kill-gate — enforce всё ещё выключен", () => {
  const decision = v2.decideHybridRouterV2Enforce({
    policy: hp.DEFAULT_HYBRID_POLICY,
    gate: { shadowVerdict: "win", killGatePassed: false },
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.002 },
    cloudMeanCostUsd: 0.05,
    taskClass: "patch",
  });
  assert.equal(decision.enforced, false);
  assert.equal(decision.canaryShare, 0);
});

check("HYB-1.3: открытый гейт + ожидаемая стоимость ниже облачной — canary локально", () => {
  const decision = v2.decideHybridRouterV2Enforce({
    policy: hp.DEFAULT_HYBRID_POLICY,
    gate: { shadowVerdict: "win", killGatePassed: true },
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.002 },
    cloudMeanCostUsd: 0.05,
    taskClass: "patch",
    canarySlot: 0,
  });
  assert.equal(decision.enforced, true);
  assert.equal(decision.gateOpen, true);
  assert.equal(decision.target, "local");
  assert.equal(decision.canaryShare, 0.05);
  assert.equal(decision.canaryCohort, true);
  assert.equal(decision.approvalRequired, false);
});

check("HYB-1.3: ожидаемая стоимость выше облачной или неизвестна — облако", () => {
  const pricier = v2.decideHybridRouterV2Enforce({
    policy: hp.DEFAULT_HYBRID_POLICY,
    gate: { shadowVerdict: "win", killGatePassed: true },
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.09 },
    cloudMeanCostUsd: 0.05,
    taskClass: "patch",
    canarySlot: 0,
  });
  assert.equal(pricier.target, "cloud");
  assert.equal(pricier.enforced, true);
  const unknown = v2.decideHybridRouterV2Enforce({
    policy: hp.DEFAULT_HYBRID_POLICY,
    gate: { shadowVerdict: "win", killGatePassed: true },
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: null },
    cloudMeanCostUsd: 0.05,
    taskClass: "patch",
    canarySlot: 0,
  });
  assert.equal(unknown.target, "cloud");
  assert.ok(unknown.reasons.some((r) => /неизвестна/.test(r)));
});

check("HYB-1.3: rollback при удержании ниже цели политики", () => {
  const decision = v2.decideHybridRouterV2Enforce({
    policy: hp.DEFAULT_HYBRID_POLICY,
    gate: { shadowVerdict: "win", killGatePassed: true },
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.002 },
    cloudMeanCostUsd: 0.05,
    taskClass: "patch",
    observedRetention: 0.8,
  });
  assert.equal(decision.target, "cloud");
  assert.equal(decision.enforced, true);
  assert.equal(decision.rolledBack, true);
  assert.equal(decision.canaryShare, 0);
});

check("HYB-1.3: local-only жёстко локально; вне canary-доли и неприменимый предиктор — fallback по политике", () => {
  const localOnlyPolicy = hp.validateHybridPolicy({ localOnlyClasses: ["patch"] }).policy;
  const closed = v2.decideHybridRouterV2Enforce({
    policy: localOnlyPolicy,
    gate: v2.HYBRID_ROUTER_V2_CURRENT_GATE,
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.002 },
    cloudMeanCostUsd: 0.05,
    taskClass: "patch",
  });
  assert.equal(closed.target, "local");
  assert.equal(closed.enforced, false);
  const openLocal = v2.decideHybridRouterV2Enforce({
    policy: localOnlyPolicy,
    gate: { shadowVerdict: "win", killGatePassed: true },
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.002 },
    cloudMeanCostUsd: 0.05,
    taskClass: "patch",
  });
  assert.equal(openLocal.target, "local");
  const outsideCanary = v2.decideHybridRouterV2Enforce({
    policy: hp.DEFAULT_HYBRID_POLICY,
    gate: { shadowVerdict: "win", killGatePassed: true },
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.002 },
    cloudMeanCostUsd: 0.05,
    taskClass: "docs",
    canarySlot: 0.99,
  });
  assert.equal(outsideCanary.enforced, false);
  assert.equal(outsideCanary.canaryCohort, false);
  assert.equal(outsideCanary.canaryShare, 0.05);
  assert.equal(outsideCanary.target, "cloud");
  const notApplicable = v2.decideHybridRouterV2Enforce({
    policy: hp.DEFAULT_HYBRID_POLICY,
    gate: { shadowVerdict: "win", killGatePassed: true },
    prediction: { applies: false, pLocalFirstPass: null, expectedFullCostUsd: null },
    cloudMeanCostUsd: 0.05,
    taskClass: "docs",
  });
  assert.equal(notApplicable.enforced, false);
  assert.ok(notApplicable.reasons.some((r) => /не применим/.test(r)));
});

check("HYB-4.1: canary-гейт автоматически применяется к hybrid-политике без мутации входа", () => {
  const base = hp.DEFAULT_HYBRID_POLICY;
  const expanded = hp.applyCanaryGateToPolicy(base, { action: "expand", recommendedShare: 0.1 });
  assert.notEqual(expanded, base);
  assert.equal(expanded.exploreShare, 0.1);
  assert.equal(base.exploreShare, 0.05);
  assert.equal(expanded.retentionTarget, base.retentionTarget);
  assert.equal(expanded.costTier, base.costTier);
  assert.equal(hp.applyCanaryGateToPolicy(base, { action: "hold", recommendedShare: 0.05 }).exploreShare, 0.05);
  assert.equal(hp.applyCanaryGateToPolicy(base, { action: "rollback", recommendedShare: 0.1 }).exploreShare, 0);
  assert.throws(() => hp.applyCanaryGateToPolicy(base, { action: "expand", recommendedShare: 1.5 }));
  assert.throws(() => hp.applyCanaryGateToPolicy(base, { action: "expand", recommendedShare: Number.NaN }));

  const inside = v2.decideHybridRouterV2Enforce({
    policy: expanded,
    gate: { shadowVerdict: "win", killGatePassed: true },
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.002 },
    cloudMeanCostUsd: 0.05,
    taskClass: "patch",
    canarySlot: 0.07,
  });
  assert.equal(inside.enforced, true);
  assert.equal(inside.canaryShare, 0.1);
  assert.equal(inside.canaryCohort, true);
  assert.equal(inside.target, "local");
  const outside = v2.decideHybridRouterV2Enforce({
    policy: expanded,
    gate: { shadowVerdict: "win", killGatePassed: true },
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.002 },
    cloudMeanCostUsd: 0.05,
    taskClass: "patch",
    canarySlot: 0.12,
  });
  assert.equal(outside.enforced, false);
  assert.equal(outside.canaryShare, 0.1);
  assert.equal(outside.canaryCohort, false);
});

check("HYB-4.1: явно неспорный класс не идёт в canary/v2 — решение по политике", () => {
  const decision = v2.decideHybridRouterV2Enforce({
    policy: hp.DEFAULT_HYBRID_POLICY,
    gate: { shadowVerdict: "win", killGatePassed: true },
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.002 },
    cloudMeanCostUsd: 0.05,
    taskClass: "docs",
    canarySlot: 0.01,
    disputedClass: false,
  });
  assert.equal(decision.enforced, false);
  assert.equal(decision.canaryCohort, false);
  assert.equal(decision.target, "cloud");
  assert.equal(decision.canaryShare, 0.05);
  assert.ok(decision.reasons.some((r) => /не спорный/.test(r)));
});

check("HYB-4.2: авто-disputed из capability; отсутствие слота не включает canary на весь трафик", () => {
  // Явный boolean выигрывает у capability.
  assert.equal(v2.resolveDisputedClass({ disputedClass: false, capability: { effectiveSuccessRate: 0.5, runsTotal: 10 } }), false);
  assert.equal(v2.resolveDisputedClass({ disputedClass: true, capability: null }), true);
  // Авто: review-полоса — спорный; null/холодный/сильный — нет.
  assert.equal(v2.resolveDisputedClass({ capability: { effectiveSuccessRate: 0.5, runsTotal: 10 } }), true);
  assert.equal(v2.resolveDisputedClass({ capability: null }), false);
  assert.equal(v2.resolveDisputedClass({ capability: { effectiveSuccessRate: 0.5, runsTotal: 2 } }), false);
  assert.equal(v2.resolveDisputedClass({ capability: { effectiveSuccessRate: 0.95, runsTotal: 10 } }), false);
  // Совместимость: без capability и без флага прежнее поведение.
  assert.equal(v2.resolveDisputedClass({}), true);

  const autoDisputed = v2.decideHybridRouterV2Enforce({
    policy: hp.DEFAULT_HYBRID_POLICY,
    gate: { shadowVerdict: "win", killGatePassed: true },
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.002 },
    cloudMeanCostUsd: 0.05,
    taskClass: "patch",
    canarySlot: 0,
    capability: { effectiveSuccessRate: 0.5, runsTotal: 10 },
  });
  assert.equal(autoDisputed.enforced, true);
  assert.equal(autoDisputed.canaryCohort, true);

  const cold = v2.decideHybridRouterV2Enforce({
    policy: hp.DEFAULT_HYBRID_POLICY,
    gate: { shadowVerdict: "win", killGatePassed: true },
    prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.002 },
    cloudMeanCostUsd: 0.05,
    taskClass: "patch",
    canarySlot: 0,
    capability: { effectiveSuccessRate: 0.5, runsTotal: 1 },
  });
  assert.equal(cold.enforced, false);
  assert.ok(cold.reasons.some((r) => /не спорный/.test(r)));

  for (const missing of [undefined, null, Number.NaN, -0.1, 1.5]) {
    const noSlot = v2.decideHybridRouterV2Enforce({
      policy: hp.DEFAULT_HYBRID_POLICY,
      gate: { shadowVerdict: "win", killGatePassed: true },
      prediction: { applies: true, pLocalFirstPass: 0.8, expectedFullCostUsd: 0.002 },
      cloudMeanCostUsd: 0.05,
      taskClass: "patch",
      canarySlot: missing,
    });
    assert.equal(noSlot.enforced, false, `slot=${missing}`);
    assert.equal(noSlot.canaryCohort, false);
    assert.equal(noSlot.canaryShare, 0.05);
  }
});

// --- HYB-1.4: калибровка Router v2, sweep порогов, дрейф признаков ----------
check("HYB-1.4: bins/ECE на чистых парах (perfect <0.15, degenerate >0.5, пустой null)", () => {
  const perfect = [
    ...Array.from({ length: 9 }, () => ({ p: 0.9, y: 1 })),
    ...Array.from({ length: 9 }, () => ({ p: 0.1, y: 0 })),
  ];
  const ecePerfect = v2.hybridRouterV2Ece(v2.hybridRouterV2CalibrationBins(perfect), perfect.length);
  assert.ok(ecePerfect !== null && ecePerfect < 0.15, `ecePerfect=${ecePerfect}`);
  const degenerate = Array.from({ length: 10 }, () => ({ p: 0.9, y: 0 }));
  const eceDegenerate = v2.hybridRouterV2Ece(
    v2.hybridRouterV2CalibrationBins(degenerate),
    degenerate.length,
  );
  assert.ok(eceDegenerate !== null && eceDegenerate > 0.5, `eceDegenerate=${eceDegenerate}`);
  assert.equal(v2.hybridRouterV2Ece(v2.hybridRouterV2CalibrationBins([]), 0), null);
});

check("HYB-1.4: sweep на синтетике — рекомендация есть, политика не тронута", () => {
  const featuresPass = {
    taskType: "patch",
    gatePresent: true,
    modelResident: true,
    probeTokPerSec: 30,
    languages: ["typescript"],
    repoHash: "repo-a",
  };
  const featuresFail = {
    taskType: "patch",
    gatePresent: false,
    modelResident: false,
    probeTokPerSec: 2,
    languages: ["typescript"],
    repoHash: "repo-a",
  };
  const records = [];
  for (let i = 1; i <= 8; i += 1) {
    const pass = i <= 4;
    records.push(
      attempt({
        taskId: `hyb14-t${i}`,
        taskClass: "patch",
        arm: "always-local",
        attemptIndex: 1,
        recordedAt: "2026-12-07T10:00:00.000Z",
        verdict: pass ? "pass" : "fail",
        gatePassed: pass,
        gateExitCode: pass ? 0 : 1,
        firstPass: pass,
        escalationReason: pass ? "none" : "stable-fail",
        costUsd: 0.002,
        costSource: "reported",
        features: pass ? featuresPass : featuresFail,
      }),
    );
    records.push(
      attempt({
        taskId: `hyb14-t${i}`,
        taskClass: "patch",
        arm: "always-cloud",
        attemptIndex: 1,
        harness: "claude-code",
        providerId: "anthropic",
        model: "claude-code/fake",
        recordedAt: "2026-12-07T10:00:00.000Z",
        verdict: "pass",
        gatePassed: true,
        gateExitCode: 0,
        firstPass: true,
        costUsd: 0.05,
        costSource: "reported",
      }),
    );
  }
  const policyBefore = JSON.stringify(hp.DEFAULT_HYBRID_POLICY);
  const report = v2.evaluateHybridRouterV2Calibration(records);
  assert.equal(report.applicableSamples, 8);
  assert.equal(report.recommendation.confidence, "low");
  assert.ok(report.recommendation.recommendedThreshold !== null);
  assert.ok(
    v2.HYBRID_ROUTER_V2_THRESHOLD_GRID.includes(report.recommendation.recommendedThreshold),
  );
  assert.equal(report.recommendation.applied, false);
  assert.equal(report.recommendation.requiresPolicy, true);
  assert.equal(JSON.stringify(hp.DEFAULT_HYBRID_POLICY), policyBefore);
});

check("HYB-1.4: дрейф языка флагается на синтетическом сдвиге, стабильный — нет", () => {
  const mk = (taskId, recordedAt, lang) =>
    attempt({
      taskId,
      taskClass: "patch",
      arm: "always-local",
      attemptIndex: 1,
      recordedAt,
      verdict: "pass",
      gatePassed: true,
      firstPass: true,
      costUsd: 0.002,
      costSource: "reported",
      features: {
        taskType: "patch",
        gatePresent: true,
        modelResident: true,
        probeTokPerSec: 30,
        languages: [lang],
        repoHash: "repo-a",
      },
    });
  const flip = [
    mk("hyb14-d1", "2026-12-07T10:00:00.000Z", "typescript"),
    mk("hyb14-d2", "2026-12-07T10:00:00.000Z", "typescript"),
    mk("hyb14-d3", "2026-12-07T10:00:00.000Z", "typescript"),
    mk("hyb14-d4", "2026-12-14T10:00:00.000Z", "python"),
    mk("hyb14-d5", "2026-12-14T10:00:00.000Z", "python"),
    mk("hyb14-d6", "2026-12-14T10:00:00.000Z", "python"),
  ];
  const flipReport = v2.evaluateHybridRouterV2Calibration(flip);
  const langRow = flipReport.drift.find((row) => row.feature === "language");
  assert.ok(langRow?.flagged, `language drift row=${JSON.stringify(langRow)}`);
  assert.ok((langRow?.tvd ?? 0) > 0.9);
  const stable = [
    mk("hyb14-s1", "2026-12-07T10:00:00.000Z", "typescript"),
    mk("hyb14-s2", "2026-12-07T10:00:00.000Z", "typescript"),
    mk("hyb14-s3", "2026-12-14T10:00:00.000Z", "typescript"),
    mk("hyb14-s4", "2026-12-14T10:00:00.000Z", "typescript"),
  ];
  const stableReport = v2.evaluateHybridRouterV2Calibration(stable);
  assert.ok(stableReport.drift.every((row) => !row.flagged));
});

check("HYB-1.4: реальные HYB-0.2 данные — insufficient-data, рекомендации null", () => {
  const raw = fs.readFileSync(new URL("../../docs/hybrid-0.2-attempts.jsonl", import.meta.url), "utf8");
  const parsed = hb.parseHybridBenchJsonl(raw);
  assert.deepEqual(parsed.errors, []);
  const report = v2.evaluateHybridRouterV2Calibration(parsed.records);
  assert.equal(report.sampleCount, 2);
  assert.equal(report.recommendation.confidence, "insufficient-data");
  assert.equal(report.recommendation.recommendedThreshold, null);
  assert.equal(report.recommendation.recommendedExploreShare, null);
  assert.equal(report.recommendation.applied, false);
});

await checkAsync("HYB-1.4: физический CLI calibrate по HYB-0.2 данным", async () => {
  const outPath = path.join(os.tmpdir(), `hybrid-1.4-calibration-${process.pid}.json`);
  const res = spawnSync(
    process.execPath,
    ["scripts/hybrid-bench.mjs", "calibrate", "--input", "docs/hybrid-0.2-attempts.jsonl", "--out", outPath],
    { encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes("insufficient-data"));
  assert.ok(res.stdout.includes("Brier") && res.stdout.includes("ECE"));
  const written = JSON.parse(fs.readFileSync(outPath, "utf8"));
  assert.equal(written.format, v2.HYBRID_ROUTER_V2_CALIBRATION_FORMAT);
  fs.rmSync(outPath, { force: true });
});

// --- HYB-2.3: per-step hybrid presets ---------------------------------------

check("HYB-2.3: не-hybrid всегда null (регресс неизменности)", () => {
  for (const taskType of ["read_file", "write_file", "review", "mission"]) {
    assert.equal(presets.resolveHybridStepPreset({ hybrid: false, taskType }), null);
    assert.equal(presets.resolveHybridStepPreset({ hybrid: undefined, taskType }), null);
  }
});

check("HYB-2.3: planner/explore — local read-only, gate объективный", () => {
  const r = presets.resolveHybridStepPreset({ hybrid: true, taskType: "read_file" });
  assert.ok(r);
  assert.equal(r.preset, "planner-explore-local-readonly");
  assert.equal(r.kind, "planner-explore");
  assert.equal(r.target, "local");
  assert.equal(r.toolsMode, "read-only");
  assert.equal(r.gate, "objective");
  assert.equal(r.gate, presets.HYBRID_STEP_PRESET_GATE);
  assert.equal(r.degradationDefaultOn, true);
  assert.equal(r.rungHint, "local-readonly");
  assert.ok(r.instruction.length > 0);
  assert.equal(presets.classifyHybridStepKind("explore"), "planner-explore");
  assert.equal(presets.classifyHybridStepKind("planner"), "planner-explore");
});

check("HYB-2.3: edit-классы — local patch diff-first", () => {
  for (const taskType of ["write_file", "apply_diff", "mission", "run_tests"]) {
    const r = presets.resolveHybridStepPreset({ hybrid: true, taskType });
    assert.ok(r, taskType);
    assert.equal(r.preset, "edit-local-patch");
    assert.equal(r.kind, "edit");
    assert.equal(r.target, "local");
    assert.equal(r.toolsMode, "diff-first");
    assert.equal(r.gate, "objective");
  }
});

check("HYB-2.3: review — по политике, unknown — policy-fallback", () => {
  const review = presets.resolveHybridStepPreset({ hybrid: true, taskType: "review" });
  assert.ok(review);
  assert.equal(review.preset, "review-policy");
  assert.equal(review.kind, "review");
  assert.equal(review.target, "cloud");
  assert.equal(review.toolsMode, "policy");
  const gh = presets.resolveHybridStepPreset({ hybrid: true, taskType: "github_create_pr" });
  assert.ok(gh);
  assert.equal(gh.kind, "review");
  const unknown = presets.resolveHybridStepPreset({ hybrid: true, taskType: "zzz-custom" });
  assert.ok(unknown);
  assert.equal(unknown.preset, "policy-fallback");
  assert.equal(unknown.kind, "other");
  assert.equal(unknown.target, "cloud");
});

check("HYB-2.3: лестница деградации по умолчанию — только hybrid", () => {
  assert.equal(presets.hybridDegradationEnabled({ hybrid: true, escalationEnabled: true, degradationEnabled: false }), true);
  assert.equal(presets.hybridDegradationEnabled({ hybrid: true, escalationEnabled: false, degradationEnabled: false }), false);
  assert.equal(presets.hybridDegradationEnabled({ hybrid: false, escalationEnabled: true, degradationEnabled: true }), true);
  assert.equal(presets.hybridDegradationEnabled({ hybrid: false, escalationEnabled: false, degradationEnabled: false }), false);
});

await checkAsync("HYB-2.3: dry_run preview plannedRoute (hybrid vs нет)", async () => {
  const db = await import("../../dist/db/index.js");
  const dryRun = await import("../../dist/core/dry-run.js");
  const dbPath = path.join(os.tmpdir(), `hybrid-23-dryrun-${process.pid}.db`);
  db.initDb(dbPath);
  try {
    const baseDef = {
      name: "hyb23-task",
      schedule: "0 9 * * *",
      prompt: "Прочитай файл README и выпиши заголовки",
    };
    const withHybrid = await dryRun.simulatePipeline("hyb23-task", [{ ...baseDef, hybrid: true }]);
    const itemH = withHybrid.tasks.find((t) => t.name === "hyb23-task");
    assert.ok(itemH, "задача hyb23-task в dry-run отчёте");
    assert.ok(itemH.plannedRoute, "plannedRoute присутствует при hybrid:true");
    assert.equal(itemH.plannedRoute.gate, "objective");
    assert.equal(itemH.plannedRoute.degradationDefaultOn, true);
    const withoutHybrid = await dryRun.simulatePipeline("hyb23-task", [{ ...baseDef }]);
    const itemN = withoutHybrid.tasks.find((t) => t.name === "hyb23-task");
    assert.ok(itemN, "задача hyb23-task в dry-run отчёте (без hybrid)");
    assert.equal(itemN.plannedRoute, undefined);
  } finally {
    db.closeDb();
    fs.rmSync(dbPath, { force: true });
  }
});

// --- HYB-3.6: failover-цепочки провайдеров и cooldown-леджер -------------------------
check("HYB-3.6: classifyHybridTransportFailure таблица", () => {
  const { classifyHybridTransportFailure: classify } = failover;
  assert.equal(classify({ exitCode: 402, stderr: "HTTP 402: Insufficient Balance" }), "transport");
  assert.equal(classify({ exitCode: 429 }), "transport");
  assert.equal(classify({ exitCode: 503 }), "transport");
  assert.equal(classify({ exitCode: 124, timedOut: true }), "transport");
  assert.equal(classify({ exitCode: 1, stderr: "ECONNREFUSED 127.0.0.1:11434" }), "transport");
  assert.equal(classify({ exitCode: 1, error: "fetch failed: socket hang up" }), "transport");
  assert.equal(classify({ exitCode: 2, error: "generic-http egress запрещён" }), "local-refusal");
  assert.equal(classify({ exitCode: 1, error: "ответ провайдера не является JSON" }), "none");
  assert.equal(classify({ exitCode: 0 }), "none");
});

check("HYB-3.6: resolveHybridFailoverChain порядок реестра + allowlist", () => {
  assert.deepEqual(failover.resolveHybridFailoverChain(null), ["deepseek", "gigachat"]);
  assert.deepEqual(failover.resolveHybridFailoverChain({ providerAllowlist: ["gigachat"] }), ["gigachat"]);
  assert.deepEqual(failover.resolveHybridFailoverChain(null, ["custom-x"]), ["deepseek", "gigachat", "custom-x"]);
  assert.deepEqual(failover.resolveHybridFailoverChain({ providerAllowlist: [] }), []);
});

check("HYB-3.6: cooldown чистые переходы (closed/open/half-open)", () => {
  const t0 = new Date("2026-12-12T10:00:00.000Z");
  let row = null;
  row = failover.nextHybridCooldownAfterFailure(row, "HTTP 402", t0);
  row.providerId = "deepseek";
  assert.equal(failover.hybridCooldownStatus(row, t0), "closed");
  row = failover.nextHybridCooldownAfterFailure(row, "HTTP 402", t0);
  row.providerId = "deepseek";
  assert.equal(failover.hybridCooldownStatus(row, t0), "closed");
  row = failover.nextHybridCooldownAfterFailure(row, "HTTP 429", t0);
  row.providerId = "deepseek";
  assert.equal(row.consecutiveErrors, 3);
  assert.equal(failover.hybridCooldownStatus(row, t0), "open");
  const after = new Date(t0.getTime() + failover.DEFAULT_HYBRID_FAILOVER_COOLDOWN_MS + 1);
  assert.equal(failover.hybridCooldownStatus(row, after), "half-open");
  const reset = failover.nextHybridCooldownAfterSuccess(row, after);
  assert.equal(reset.consecutiveErrors, 0);
  assert.equal(reset.cooldownUntil, null);
  assert.equal(failover.hybridCooldownStatus(reset, after), "closed");
});

await checkAsync("HYB-3.6: invokeWithHybridFailover 402 → следующий работает", async () => {
  const storeRows = new Map();
  const store = {
    get: (id) => storeRows.get(id) ?? null,
    set: (row) => storeRows.set(row.providerId, row),
  };
  const switches = [];
  const outcome = await failover.invokeWithHybridFailover(
    [
      { providerId: "p1", invoke: async () => ({ exitCode: 402, stdout: "", stderr: "HTTP 402: Insufficient Balance" }) },
      { providerId: "p2", invoke: async () => ({ exitCode: 0, stdout: "ok-p2", stderr: "" }) },
    ],
    {
      store,
      now: () => new Date("2026-12-12T10:00:00.000Z"),
      onSwitch: (s) => switches.push(s),
    },
  );
  assert.equal(outcome.providerId, "p2");
  assert.equal(outcome.infraFail, false);
  assert.equal(outcome.exhausted, false);
  assert.equal(outcome.result.stdout, "ok-p2");
  assert.equal(outcome.attempts.length, 2);
  assert.equal(switches.length, 1);
  assert.equal(switches[0].providerId, "p1");
  assert.equal(switches[0].nextProviderId, "p2");
  assert.equal(storeRows.get("p1").consecutiveErrors, 1);
});

await checkAsync("HYB-3.6: все легли → infraFail, gate-fail/local-refusal цепочку не двигают", async () => {
  const storeRows = new Map();
  const store = {
    get: (id) => storeRows.get(id) ?? null,
    set: (row) => storeRows.set(row.providerId, row),
  };
  const down = await failover.invokeWithHybridFailover(
    [
      { providerId: "p1", invoke: async () => ({ exitCode: 402, stdout: "", stderr: "HTTP 402" }) },
      { providerId: "p2", invoke: async () => ({ exitCode: 503, stdout: "", stderr: "HTTP 503" }) },
    ],
    { store, now: () => new Date("2026-12-12T10:00:00.000Z") },
  );
  assert.equal(down.infraFail, true);
  assert.equal(down.exhausted, true);
  assert.equal(down.result.exitCode, 503);

  let secondCalls = 0;
  const refused = await failover.invokeWithHybridFailover(
    [
      { providerId: "p1", invoke: async () => ({ exitCode: 2, stdout: "", stderr: "egress запрещён" }) },
      {
        providerId: "p2",
        invoke: async () => {
          secondCalls += 1;
          return { exitCode: 0, stdout: "ok", stderr: "" };
        },
      },
    ],
    { store, now: () => new Date("2026-12-12T10:00:00.000Z") },
  );
  assert.equal(secondCalls, 0, "local-refusal не двигает цепочку");
  assert.equal(refused.providerId, "p1");
  assert.equal(refused.infraFail, false);

  // Executor-обёртка: результат без error (gate-fail обрабатывается вызывающим) не двигает цепочку.
  const calls = [];
  const executor = failover.createHybridFailoverExecutor(
    [
      {
        providerId: "p1",
        executor: {
          id: "fake-p1",
          supports: () => true,
          execute: async () => {
            calls.push("p1");
            return { output: "gate-failed-output" };
          },
        },
      },
      {
        providerId: "p2",
        executor: {
          id: "fake-p2",
          supports: () => true,
          execute: async () => {
            calls.push("p2");
            return { output: "ok-p2" };
          },
        },
      },
    ],
    { store, now: () => new Date("2026-12-12T10:00:00.000Z") },
  );
  const routed = await executor.execute({ step: {}, context: {}, plan: {}, compiledContext: undefined });
  assert.deepEqual(calls, ["p1"]);
  assert.equal(routed.output, "gate-failed-output");
});

await checkAsync("HYB-3.6: SQLite cooldown-леджер roundtrip на temp db", async () => {
  const db = await import("../../dist/db/index.js");
  const ledger = await import("../../dist/db/cooldown-ledger.js");
  const dbPath = path.join(os.tmpdir(), `agent-steward-hyb36-${Date.now()}.db`);
  db.initDb(dbPath);
  try {
    assert.equal(ledger.getHybridProviderCooldown("deepseek"), null);
    ledger.upsertHybridProviderCooldown({
      providerId: "deepseek",
      consecutiveErrors: 3,
      cooldownUntil: "2026-12-12T10:05:00.000Z",
      lastError: "HTTP 402",
      updatedAt: "2026-12-12T10:00:00.000Z",
    });
    const row = ledger.getHybridProviderCooldown("deepseek");
    assert.ok(row, "строка леджера читается");
    assert.equal(row.consecutiveErrors, 3);
    assert.equal(row.cooldownUntil, "2026-12-12T10:05:00.000Z");
    assert.equal(row.lastError, "HTTP 402");
    assert.equal(ledger.listHybridProviderCooldowns().length, 1);
    ledger.upsertHybridProviderCooldown({ ...row, consecutiveErrors: 0, cooldownUntil: null, lastError: "" });
    assert.equal(ledger.getHybridProviderCooldown("deepseek").consecutiveErrors, 0);
  } finally {
    db.closeDb();
    fs.rmSync(dbPath, { force: true });
  }
});

check("TI-25/26/30/32: чистые механизмы R5 в hybrid-router-v2", () => {
  const snap = (over) =>
    hf.buildHybridFeatureSnapshot({ taskType: "patch", gatePresent: true, ...over }, new Date("2026-12-20T00:00:00Z"));
  // TI-26: probe 10 tok/s × 20000 tok = 2000 c > deadline 1000 → cloud-first.
  const slow = snap({ probeTokPerSec: 10, budgeterContextTokens: 20000, deadlineMs: 1000 });
  const dl = v2.evaluateDeadlineAwareRouting(slow);
  assert.equal(dl.wouldCloudFirst, true);
  assert.equal(dl.expectedLocalMs, 2000000);
  assert.equal(v2.evaluateDeadlineAwareRouting(snap({ deadlineMs: null })).applies, false);
  // TI-30: большая модель только на patch/build при достаточной VRAM.
  assert.equal(
    v2.selectLocalModelByVram({ freeVramMb: 16384, taskClass: "patch", smallModel: "s", largeModel: "l" }).model,
    "l",
  );
  assert.equal(
    v2.selectLocalModelByVram({ freeVramMb: 4096, taskClass: "patch", smallModel: "s", largeModel: "l" }).model,
    "s",
  );
  assert.equal(
    v2.selectLocalModelByVram({ freeVramMb: null, taskClass: "patch", smallModel: "s", largeModel: "l" }).reason,
    "vram-unknown",
  );
  // TI-32: длинный контекст + тёплый кэш → cloud в shadow; без метки — нет.
  assert.equal(
    v2.evaluateCacheAwareRouting({ contextTokens: 200000, providerCacheMark: "bm-1" }).wouldRouteCloud,
    true,
  );
  assert.equal(
    v2.evaluateCacheAwareRouting({ contextTokens: 200000, providerCacheMark: null }).wouldRouteCloud,
    false,
  );
  const cached = v2.costWithCacheUsd({
    tokensIn: 100000,
    cacheReadTokens: 80000,
    inputPer1kUsd: 0.15,
    cacheReadPer1kUsd: 0.003,
  });
  assert.ok(cached !== null && cached < 4, "cache-read должен удешевлять длинную ногу vs $15 без кэша");
  // TI-25: на малом объёме — честный insufficient-data, фит — null.
  assert.equal(v2.evaluateTrainedVsConstant([]).verdict, "insufficient-data");
  assert.equal(v2.fitTrainedHybridPredictor([]), null);
});

check("TI-24/TI-31: Thompson, денежный потолок explore и abstain", () => {
  const record = rt.emptyLearningRecord("patch");
  record.runsTotal = 3;
  record.runsPassed = 3;
  record.successRate = 1;
  record.effectiveSuccessRate = 1;
  record.firstPassRate = 1;
  const usage = { runs: 0, tokens: 0, windowStart: "" };
  const thompson = rt.decideExploreBandit("patch", record, usage, {
    enabled: true,
    policy: "thompson",
    nearLimitRuns: 0,
  });
  assert.equal(thompson.reason, "explore-thompson-sample");
  assert.equal(thompson.policy, "thompson");
  assert.ok(thompson.thompsonSample >= 0 && thompson.thompsonSample <= 1);
  const capped = rt.decideExploreBandit("patch", record, { ...usage, costUsd: 2 }, {
    enabled: true,
    maxCostUsd: 1,
    nearLimitRuns: 0,
  });
  assert.equal(capped.target, "review");
  assert.equal(capped.reason, "explore-cost-cap-exhausted");
  // TI-31: 3/3 успехов — интервал ещё широк → abstain/review только с флагом.
  const wide = rt.decideLearningRoute("patch", record, { uncertaintyAbstain: true });
  assert.equal(wide.target, "review");
  assert.equal(wide.abstain, true);
  assert.ok(wide.uncertaintyWidth > 0.5);
  const plain = rt.decideLearningRoute("patch", record, {});
  assert.equal(plain.target, "local");
  assert.equal(plain.abstain, undefined);
  assert.ok(rt.betaPosteriorInterval(0, 0).width === 1);
});

await checkAsync("TI-29: лимитер облачного расхода держит при cap", async () => {
  const cap = await import("../../dist/core/cloud-spend-cap.js");
  const config = cap.normalizeCloudSpendCap({ weeklyUsdCap: 10, monthlyUsdCap: 40 });
  const under = cap.evaluateCloudSpendCap({ config, spentWeekUsd: 5, spentMonthUsd: 10 });
  assert.equal(under.holdCloud, false);
  const alert = cap.evaluateCloudSpendCap({ config, spentWeekUsd: 8.5, spentMonthUsd: 10 });
  assert.equal(alert.alert80, true);
  assert.equal(alert.holdCloud, false);
  const over = cap.evaluateCloudSpendCap({ config, spentWeekUsd: 10, spentMonthUsd: 10 });
  assert.equal(over.holdCloud, true);
  assert.equal(over.alert100, true);
  const rows = [
    { executor: "cloud", costUsd: 1.5, createdAt: new Date().toISOString() },
    { executor: "local", costUsd: 9, createdAt: new Date().toISOString() },
    { executor: "cloud", costUsd: null, createdAt: new Date().toISOString() },
  ];
  const sum = cap.sumCloudSpendUsd(rows);
  assert.equal(sum.spentWeekUsd, 1.5);
  assert.equal(sum.knownWeek, 1);
  assert.equal(sum.unknownWeek, 1);
  assert.equal(sum.totalWeek, 2);
  assert.equal(sum.unknownShareWeek, 0.5);
  assert.equal(config.unknownShareMax, 0.2);
  const unknownEval = cap.evaluateCloudSpendCap({
    config,
    spentWeekUsd: sum.spentWeekUsd,
    spentMonthUsd: sum.spentMonthUsd,
    ...sum,
  });
  assert.equal(unknownEval.holdCloud, true);
  assert.equal(unknownEval.holdUnknown, true);
  assert.equal(unknownEval.alertUnknown, true);
  assert.equal(unknownEval.unknownShare, 0.5);
  assert.match(unknownEval.reasons.join(","), /cloud-cost-unknown:0\.5/);
  const ignored = cap.evaluateCloudSpendCap({
    config: cap.normalizeCloudSpendCap({ weeklyUsdCap: 10, monthlyUsdCap: 40, unknownShareMax: null }),
    spentWeekUsd: sum.spentWeekUsd,
    spentMonthUsd: sum.spentMonthUsd,
    ...sum,
  });
  assert.equal(ignored.holdCloud, false);
  assert.equal(ignored.holdUnknown, false);
  const below = cap.evaluateCloudSpendCap({
    config,
    spentWeekUsd: 1.5,
    spentMonthUsd: 1.5,
    knownWeek: 9,
    knownMonth: 9,
    unknownWeek: 1,
    unknownMonth: 1,
    totalWeek: 10,
    totalMonth: 10,
  });
  assert.equal(below.holdCloud, false);
  assert.equal(below.unknownShare, 0.1);
});

console.log(`\n${passed} checks passed`);
