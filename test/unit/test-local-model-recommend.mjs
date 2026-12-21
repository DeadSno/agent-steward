// PROD-12: local-model recommend + hardware-fit (волна B2).
//
// Проверяем:
//  1. подбор по stubbed-железу: tier doctor (32GiB→large, 16GiB→medium, 12GiB→small, 4GiB→below-minimum);
//  2. recommended — кандидат doctor того же tier; qualityPromise всегда false;
//  3. лимиты объяснены: нет VRAM → задайте явно; мало VRAM → AGENT_STEWARD_VRAM_BYTES; мало RAM → swap;
//  4. TI-30: patch при достаточной VRAM применяет large-выбор, triage — нет;
//  5. детерминизм при фиксированном generatedAt; runtime-фабрика с fake env/os;
//  6. физический CLI: recommend --json exit 0/1/2; HTTP-smoke hardware-fit (200/501, секция в HTML).
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createTestHomeSync, removeTestHomeSync } from "../../scripts/test-home.mjs";

const { root: tempRoot } = createTestHomeSync("agent-steward-local-model-recommend-");
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");
process.env.OPENCODE_SCHEDULER_DB = path.join(tempRoot, "scheduler.db");

let okCount = 0;
let failCount = 0;
function check(label, cond) {
  if (cond) {
    okCount++;
    console.log(`OK: ${label}`);
  } else {
    failCount++;
    console.error(`FAIL: ${label}`);
  }
}
function eq(label, actual, expected) {
  check(`${label} (ожидалось ${JSON.stringify(expected)}, получено ${JSON.stringify(actual)})`, actual === expected);
}

const GIB = 1024 ** 3;
const FIXED_AT = "2026-12-21T12:00:00.000Z";

const {
  LOCAL_MODEL_RECOMMEND_FORMAT,
  LOCAL_MODEL_RECOMMEND_SCHEMA_VERSION,
  buildLocalModelRecommendation,
  createLocalModelRecommendationRuntime,
  formatLocalModelRecommendationHuman,
} = await import("../../dist/core/local-model-recommend.js");
const {
  LOCAL_MODEL_DOCTOR_CANDIDATES,
  recommendedTierForVramDoctor,
} = await import("../../dist/core/local-model-probe.js");
const { startDashboardServer, closeDashboardServer } = await import("../../dist/server.js");

// ---------- 1) подбор по stubbed-железу ----------
const large = buildLocalModelRecommendation({
  hardware: { vramBytes: 32 * GIB, totalMemBytes: 64 * GIB, cpuCount: 16 },
  generatedAt: FIXED_AT,
});
eq("32GiB: tier large", large.tier, "large");
eq("32GiB: tier совпадает с doctor", large.tier, recommendedTierForVramDoctor(32 * GIB));
check("32GiB: recommended — кандидат doctor", LOCAL_MODEL_DOCTOR_CANDIDATES.some((c) => c.model === large.recommended?.model));
eq("32GiB: recommended.qwen3:32b", large.recommended?.model, "qwen3:32b");
eq("32GiB: vramSource input", large.hardware.vramSource, "input");

const medium = buildLocalModelRecommendation({
  hardware: { vramBytes: 16 * GIB, totalMemBytes: 32 * GIB },
  generatedAt: FIXED_AT,
});
eq("16GiB: tier medium", medium.tier, "medium");
eq("16GiB: recommended mimo-v2.6:9b", medium.recommended?.model, "mimo-v2.6:9b");
check("16GiB: профиль mimo с maxCtx 16384", medium.recommended?.profile?.maxCtx === 16384);
eq("16GiB: quantInName null (тег Ollama)", medium.recommended?.quantInName, null);
check("16GiB: объяснение про тег Ollama", medium.explanations.some((line) => line.includes("тег Ollama как есть")));

const small = buildLocalModelRecommendation({
  hardware: { vramBytes: 12 * GIB, totalMemBytes: 16 * GIB },
  generatedAt: FIXED_AT,
});
eq("12GiB: tier small", small.tier, "small");
eq("12GiB: recommended qwen3-light", small.recommended?.model, "qwen3-light:latest");

const tiny = buildLocalModelRecommendation({
  hardware: { vramBytes: 4 * GIB, totalMemBytes: 16 * GIB },
  generatedAt: FIXED_AT,
});
eq("4GiB: tier below-minimum", tiny.tier, "below-minimum");
eq("4GiB: recommended null", tiny.recommended, null);
check("4GiB: лимит про AGENT_STEWARD_VRAM_BYTES", tiny.limits.some((line) => line.includes("AGENT_STEWARD_VRAM_BYTES")));

const unknown = buildLocalModelRecommendation({
  hardware: { totalMemBytes: 16 * GIB },
  generatedAt: FIXED_AT,
});
eq("без VRAM: tier below-minimum", unknown.tier, "below-minimum");
eq("без VRAM: recommended null", unknown.recommended, null);
eq("без VRAM: vramSource unknown", unknown.hardware.vramSource, "unknown");
check("без VRAM: лимит «Задайте VRAM явно»", unknown.limits.some((line) => line.includes("Задайте VRAM явно")));

// ---------- 2) качество не обещается ----------
for (const [label, report] of [["large", large], ["medium", medium], ["small", small], ["tiny", tiny], ["unknown", unknown]]) {
  eq(`${label}: qualityPromise false`, report.qualityPromise, false);
  check(`${label}: лимит про eval`, report.limits.some((line) => line.includes("eval-замера")));
  check(`${label}: схема/формат`, report.schemaVersion === LOCAL_MODEL_RECOMMEND_SCHEMA_VERSION && report.format === LOCAL_MODEL_RECOMMEND_FORMAT);
}

// ---------- 3) лимиты по RAM ----------
const lowRam = buildLocalModelRecommendation({
  hardware: { vramBytes: 16 * GIB, totalMemBytes: 2 * GIB },
  generatedAt: FIXED_AT,
});
check("RAM 2GiB: лимит про swap", lowRam.limits.some((line) => line.includes("swap")));
check("RAM 2GiB: tier всё равно medium", lowRam.tier === "medium");

// ---------- 4) TI-30 ----------
const patch = buildLocalModelRecommendation({
  hardware: { vramBytes: 16 * GIB, totalMemBytes: 32 * GIB, taskClass: "patch" },
  generatedAt: FIXED_AT,
});
check("TI-30 patch: applies", patch.ti30?.applies === true);
eq("TI-30 patch: модель = recommended", patch.ti30?.model, patch.recommended?.model);

const triage = buildLocalModelRecommendation({
  hardware: { vramBytes: 16 * GIB, totalMemBytes: 32 * GIB, taskClass: "triage" },
  generatedAt: FIXED_AT,
});
check("TI-30 triage: не applies", triage.ti30?.applies === false);
check("без taskClass: ti30 null", medium.ti30 === null);

// ---------- 5) детерминизм + runtime-фабрика ----------
const again = buildLocalModelRecommendation({
  hardware: { vramBytes: 32 * GIB, totalMemBytes: 64 * GIB, cpuCount: 16 },
  generatedAt: FIXED_AT,
});
check("детерминизм: JSON байт-в-байт", JSON.stringify(again) === JSON.stringify(large));

const human = formatLocalModelRecommendationHuman(medium);
check("human: содержит модель и tier", human.includes("mimo-v2.6:9b") && human.includes("medium"));
check("human: содержит лимит про eval", human.includes("eval"));

const runtime = createLocalModelRecommendationRuntime({
  env: { AGENT_STEWARD_VRAM_BYTES: String(32 * GIB) },
  totalMemBytes: () => 64 * GIB,
  freeMemBytes: () => 40 * GIB,
  cpuCount: () => 16,
  cpuModel: () => "Fake CPU 9000",
  now: () => new Date(FIXED_AT),
});
const fromPolicy = await runtime.getHardwareFit();
eq("runtime: vramSource policy", fromPolicy.hardware.vramSource, "policy");
eq("runtime: tier large", fromPolicy.tier, "large");
eq("runtime: cpu из deps", fromPolicy.hardware.cpuCount, 16);

const overridden = await runtime.getHardwareFit({ vramBytes: 16 * GIB });
eq("runtime: input перекрывает политику", overridden.hardware.vramSource, "input");
eq("runtime: tier medium по input", overridden.tier, "medium");

// ---------- 6) физический CLI ----------
const cliPath = path.join(process.cwd(), "dist", "cli.js");
function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, OPENCODE_SCHEDULER_DB: process.env.OPENCODE_SCHEDULER_DB },
  });
}

const cliLarge = runCli(["local-model", "recommend", "--vram-gib", "32", "--json"]);
eq("cli: 32GiB exit 0", cliLarge.status, 0);
let cliLargeJson = null;
try { cliLargeJson = JSON.parse(cliLarge.stdout); } catch { cliLargeJson = null; }
check("cli: 32GiB JSON с recommended", cliLargeJson?.recommended?.model === "qwen3:32b" && cliLargeJson?.qualityPromise === false);

const cliTiny = runCli(["local-model", "recommend", "--vram-gib", "1", "--json"]);
eq("cli: 1GiB exit 1", cliTiny.status, 1);
let cliTinyJson = null;
try { cliTinyJson = JSON.parse(cliTiny.stdout); } catch { cliTinyJson = null; }
check("cli: 1GiB recommended null", cliTinyJson?.recommended === null && cliTinyJson?.tier === "below-minimum");

const cliBad = runCli(["local-model", "recommend", "--vram-gib", "abc"]);
eq("cli: --vram-gib abc exit 2", cliBad.status, 2);

const cliHuman = runCli(["local-model", "recommend", "--vram-gib", "16"]);
eq("cli: human 16GiB exit 0", cliHuman.status, 0);
check("cli: human содержит mimo-v2.6:9b", cliHuman.stdout.includes("mimo-v2.6:9b"));

// ---------- 7) HTTP-smoke hardware-fit ----------
const fakeFit = buildLocalModelRecommendation({
  hardware: { vramBytes: 32 * GIB, totalMemBytes: 64 * GIB },
  generatedAt: FIXED_AT,
});
const started = await startDashboardServer(
  {
    getTasks: async () => [],
    runTask: async () => ({}),
    deleteTask: async () => {},
    getHardwareFit: async () => fakeFit,
  },
  { preferred: 4341, fallback: 4342 },
);
check("http: сервер стартовал", Boolean(started?.port));
const base = `http://localhost:${started.port}`;
const origin = { Origin: `http://localhost:${started.port}` };

const fitRes = await fetch(`${base}/api/hardware-fit`, { headers: origin });
const fitJson = await fitRes.json();
check("http: GET /api/hardware-fit 200", fitRes.status === 200 && fitJson.success === true);
check("http: fit.recommended.model", fitJson.fit?.recommended?.model === "qwen3:32b");
check("http: fit.qualityPromise false", fitJson.fit?.qualityPromise === false);

const pageRes = await fetch(`${base}/`, { headers: origin });
const pageHtml = await pageRes.text();
check("http: HTML содержит секцию hardware-fit", pageHtml.includes('id="hardware-fit"'));
check("http: HTML грузит /api/hardware-fit", pageHtml.includes("/api/hardware-fit"));
await closeDashboardServer();

// Сервер без hardware-fit dep: честный 501.
const started2 = await startDashboardServer(
  { getTasks: async () => [], runTask: async () => ({}), deleteTask: async () => {} },
  { preferred: 4343, fallback: 4344 },
);
check("http: второй сервер (без deps) стартовал", Boolean(started2?.port));
const base2 = `http://localhost:${started2.port}`;
const noDepsRes = await fetch(`${base2}/api/hardware-fit`, { headers: { Origin: `http://localhost:${started2.port}` } });
check("http: GET /api/hardware-fit без deps → 501", noDepsRes.status === 501);
await closeDashboardServer();

removeTestHomeSync(tempRoot);

console.log(`\nlocal-model-recommend: ${okCount} OK, ${failCount} FAIL`);
if (failCount > 0) process.exitCode = 1;
