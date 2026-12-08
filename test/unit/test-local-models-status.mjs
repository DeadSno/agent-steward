/**
 * ST-129.9: статус локальных моделей для дашборда.
 * Запуск: node test/unit/test-local-models-status.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const mod = await import("../../dist/core/local-models-status.js");
const vram = await import("../../dist/core/local-vram.js");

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

const policy = vram.resolveLocalVramPolicy({
  AGENT_STEWARD_LOCAL_VRAM_BYTES: "10000",
  AGENT_STEWARD_LOCAL_VRAM_RESERVE_BYTES: "1000",
  AGENT_STEWARD_PROTECTED_MODELS: "mimo-v2.6:9b",
  OLLAMA_BASE_URL: "http://127.0.0.1:11434",
});

check("summarizeLocalPassRates считает pass-rate по taskType", () => {
  const rates = mod.summarizeLocalPassRates([
    { taskType: "triage", verdict: "pass" },
    { taskType: "triage", verdict: "fail" },
    { taskType: "patch", verdict: "pass" },
    { taskType: "patch", verdict: "pass" },
  ]);
  assert.deepEqual(rates, [
    { taskType: "patch", runs: 2, passes: 2, passRate: 1 },
    { taskType: "triage", runs: 2, passes: 1, passRate: 0.5 },
  ]);
});

check("estimateLocalTokensPerSecond считает среднюю скорость", () => {
  const tps = mod.estimateLocalTokensPerSecond([
    { tokens: 100, durationMs: 2000 },
    { tokens: 50, durationMs: 1000 },
  ]);
  assert.equal(tps, 50);
});

check("buildLocalModelsStatus показывает CPU-offload и защиту", () => {
  const status = mod.buildLocalModelsStatus({
    ps: [
      { name: "mimo-v2.6:9b", size: 10000, sizeVram: 7000, contextLength: 8192, expiresAt: "2099-01-01T00:00:00Z" },
    ],
    show: { "mimo-v2.6:9b": { numCtx: 8192 } },
    policy,
    now: Date.parse("2026-12-08T00:00:00Z"),
  });
  assert.equal(status.available, true);
  assert.equal(status.models[0].cpuOffload, true);
  assert.equal(status.models[0].protected, true);
  assert.equal(status.models[0].contextLength, 8192);
  assert.match(status.warnings.join("\n"), /частично на CPU/);
  assert.match(status.warnings.join("\n"), /защищена/);
});

check("buildLocalModelsStatus fail-open для ошибки Ollama", () => {
  const status = mod.buildLocalModelsStatus({
    ps: [],
    policy,
    error: "ST-129.9: Ollama недоступна (connect ECONNREFUSED).",
    now: Date.parse("2026-12-08T00:00:00Z"),
  });
  assert.equal(status.available, false);
  assert.deepEqual(status.models, []);
  assert.match(status.error ?? "", /Ollama недоступна/);
  assert.match(status.warnings.join("\n"), /Ollama недоступна/);
});

check("formatLocalModelsStatus содержит ключевые поля", () => {
  const text = mod.formatLocalModelsStatus({
    available: true,
    generatedAt: "2026-12-08T00:00:00Z",
    baseUrl: "http://127.0.0.1:11434",
    models: [{ name: "qwen3:4b", size: 100, sizeVram: 100, contextLength: 4096, expiresAt: null, cpuOffload: false, protected: false }],
    warnings: [],
    passRates: [{ taskType: "triage", runs: 2, passes: 1, passRate: 0.5 }],
    tokensPerSecond: 12.3,
    error: null,
  });
  assert.match(text, /ST-129.9/);
  assert.match(text, /qwen3:4b/);
  assert.match(text, /токен\/с: 12.3/);
  assert.match(text, /triage 50%/);
});

check("loadLocalModelsStatus fail-open при сетевой ошибке", async () => {
  const status = await mod.loadLocalModelsStatus({
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
    now: Date.parse("2026-12-08T00:00:00Z"),
  });
  assert.equal(status.available, false);
  assert.deepEqual(status.models, []);
  assert.match(status.error ?? "", /ECONNREFUSED/);
});

console.log(`\n${passed} checks passed`);
