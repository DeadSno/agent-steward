/**
 * ST-129.14: юнит-тесты канарейки локальной модели.
 * Запуск: node test/unit/test-local-model-probe.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const {
  PROBE_CACHE_TTL_MS,
  PROBE_PROMPT,
  clearProbeCache,
  evaluateProbeState,
  formatProbeReport,
  parseLocalModelProbeArgs,
  probeFromSetup,
  requiredCtxForModel,
  runLocalModelProbe,
  LOCAL_MODEL_DOCTOR_CANDIDATES,
  LOCAL_MODEL_DOCTOR_CTX_MARGIN_TOKENS,
  LOCAL_MODEL_DOCTOR_TIER_VRAM_BYTES,
  buildSuggestedModelfile,
  doctorExitCode,
  formatDoctorReport,
  recommendedTierForVramDoctor,
  runLocalModelDoctor,
  suggestDoctorNumCtx,
} = await import("../../dist/core/local-model-probe.js");
const { runLocalModelSetup } = await import("../../dist/core/local-model-setup.js");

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

const GPU_OK = { size: 100, sizeVram: 100, gpuPercent: 100, cpuOffloadBytes: 0, fullyOnGpu: true };
const GPU_OFFLOAD = {
  size: 100,
  sizeVram: 40,
  gpuPercent: 40,
  cpuOffloadBytes: 60,
  fullyOnGpu: false,
};
const GEN_OK = { ok: true, durationMs: 15, response: "OK" };

function base(overrides = {}) {
  return {
    model: "mimo-v2.6:9b",
    installed: true,
    loaded: true,
    loadRequested: true,
    numCtx: 16384,
    requiredNumCtx: 4096,
    gpu: GPU_OK,
    generation: GEN_OK,
    generateAttempted: true,
    ...overrides,
  };
}

check("константы канарейки заданы", () => {
  assert.match(PROBE_PROMPT, /OK/);
  assert.equal(PROBE_CACHE_TTL_MS, 10 * 60 * 1000);
});

check("аргументы probe: по умолчанию загружает, --no-load отключает", () => {
  const defaults = parseLocalModelProbeArgs(["--model", "mimo-v2.6:9b"]);
  assert.equal(defaults.model, "mimo-v2.6:9b");
  assert.equal(defaults.load, true);
  assert.equal(defaults.ctx, undefined);

  const noLoad = parseLocalModelProbeArgs(["qwen3-light", "--no-load", "--force", "--ctx", "4096", "--json"]);
  assert.equal(noLoad.model, "qwen3-light");
  assert.equal(noLoad.load, false);
  assert.equal(noLoad.force, true);
  assert.equal(noLoad.ctx, 4096);
  assert.equal(noLoad.json, true);
});

check("requiredCtx берётся из профиля или явного --ctx", () => {
  assert.equal(requiredCtxForModel("mimo-v2.6:9b"), 16384);
  assert.equal(requiredCtxForModel("qwen3-light:latest"), 4096);
  assert.equal(requiredCtxForModel("qwen3-light:latest", 8192), 8192);
});

check("отсутствующая модель даёт model_missing", () => {
  const result = evaluateProbeState(base({ installed: false, loaded: false, generateAttempted: false }));
  assert.equal(result.status, "model_missing");
  assert.equal(result.reason, "model_missing");
});

check("установленная, но не загруженная модель даёт not_loaded", () => {
  const result = evaluateProbeState(base({ loaded: false, loadRequested: false, generation: null, generateAttempted: false }));
  assert.equal(result.status, "not_loaded");
  assert.equal(result.reason, null);
  assert.match(result.message, /готова к загрузке/);
});

check("маленький num_ctx проверяется до генерации", () => {
  const result = evaluateProbeState(base({ numCtx: 2048, requiredNumCtx: 4096, generation: null, generateAttempted: false }));
  assert.equal(result.status, "ctx_too_small");
  assert.match(result.message, /2048/);
  assert.match(result.message, /4096/);
});

check("частичный GPU-offload даёт cpu_offload", () => {
  const result = evaluateProbeState(base({ gpu: GPU_OFFLOAD, generation: null, generateAttempted: false }));
  assert.equal(result.status, "cpu_offload");
  assert.match(result.message, /40\.0% GPU/);
});

check("пустой ответ модели даёт no_first_token", () => {
  const result = evaluateProbeState(base({ generation: { ok: true, durationMs: 5, response: " " } }));
  assert.equal(result.status, "no_first_token");
});

check("полностью GPU-модель с ответом даёт ok", () => {
  const result = evaluateProbeState(base());
  assert.equal(result.status, "ok");
  assert.equal(result.reason, null);
  assert.equal(result.firstTokenMs, 15);
});

check("ответ без подтверждения /api/ps даёт unknown", () => {
  const result = evaluateProbeState(base({ gpu: null }));
  assert.equal(result.status, "unknown");
  assert.match(result.message, /не подтвердил 100% GPU/);
});

check("probeFromSetup переиспользует генерацию setup", () => {
  const result = probeFromSetup({ model: "mimo-v2.6:9b", numCtx: 16384, requiredNumCtx: 4096, gpu: GPU_OK, generation: GEN_OK });
  assert.equal(result.status, "ok");
  assert.equal(result.firstTokenMs, 15);
});

check("человеческий отчёт различает состояния", () => {
  assert.match(formatProbeReport(evaluateProbeState(base())), /готова к работе/);
  assert.match(
    formatProbeReport(evaluateProbeState(base({ loaded: false, loadRequested: false, generation: null, generateAttempted: false }))),
    /установлена, но не загружена/,
  );
  assert.match(
    formatProbeReport(evaluateProbeState(base({ generation: { ok: false, durationMs: 1, response: null } }))),
    /не отвечает/,
  );
  assert.match(
    formatProbeReport(evaluateProbeState(base({ installed: false, generation: null, generateAttempted: false }))),
    /local-model setup/,
  );
});

function jsonResponse(body, ok = true, status = 200) {
  return { ok, status, json: async () => body };
}

function runtimeFetch(handlers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const text = String(url);
    calls.push({ url: text, init });
    for (const [suffix, handler] of handlers) {
      if (text.endsWith(suffix)) return handler(text, init);
    }
    throw new Error(`unexpected fetch ${text}`);
  };
  return { calls, fetchImpl };
}

await checkAsync("runtime: отсутствующая модель", async () => {
  clearProbeCache();
  const { fetchImpl } = runtimeFetch([
    ["/api/version", () => jsonResponse({ version: "0.12" })],
    ["/api/tags", () => jsonResponse({ models: [] })],
  ]);
  const result = await runLocalModelProbe({ model: "missing:latest", force: true }, { fetchImpl });
  assert.equal(result.status, "model_missing");
});

await checkAsync("runtime: doctor не загружает модель и не тратит генерацию", async () => {
  clearProbeCache();
  const { calls, fetchImpl } = runtimeFetch([
    ["/api/version", () => jsonResponse({ version: "0.12" })],
    ["/api/tags", () => jsonResponse({ models: [{ name: "doctor-model:latest" }] })],
    ["/api/show", () => jsonResponse({ parameters: "num_ctx 8192" })],
    ["/api/ps", () => jsonResponse({ models: [] })],
  ]);
  const result = await runLocalModelProbe({ model: "doctor-model:latest", load: false, force: true }, { fetchImpl });
  assert.equal(result.status, "not_loaded");
  assert.equal(result.loaded, false);
  assert.equal(calls.some((call) => call.url.endsWith("/api/generate")), false);
});

await checkAsync("runtime: probe загружает модель и измеряет первый токен", async () => {
  clearProbeCache();
  let psCalls = 0;
  const { calls, fetchImpl } = runtimeFetch([
    ["/api/version", () => jsonResponse({ version: "0.12" })],
    ["/api/tags", () => jsonResponse({ models: [{ name: "ok-model:latest" }] })],
    ["/api/show", () => jsonResponse({ parameters: "num_ctx 8192" })],
    [
      "/api/ps",
      () => {
        psCalls += 1;
        return jsonResponse(
          psCalls === 1 ? { models: [] } : { models: [{ name: "ok-model:latest", size: 100, size_vram: 100 }] },
        );
      },
    ],
    ["/api/generate", () => jsonResponse({ response: "OK" })],
  ]);
  const result = await runLocalModelProbe({ model: "ok-model:latest", load: true, force: true, ctx: 4096 }, { fetchImpl });
  assert.equal(result.status, "ok");
  assert.equal(result.loaded, true);
  assert.ok(result.firstTokenMs !== null && result.firstTokenMs >= 0);
  assert.equal(calls.some((call) => call.url.endsWith("/api/generate")), true);
});

await checkAsync("runtime: маленький ctx не доходит до генерации", async () => {
  clearProbeCache();
  const { calls, fetchImpl } = runtimeFetch([
    ["/api/version", () => jsonResponse({ version: "0.12" })],
    ["/api/tags", () => jsonResponse({ models: [{ name: "qwen3-light:latest" }] })],
    ["/api/show", () => jsonResponse({ parameters: "num_ctx 2048" })],
    ["/api/ps", () => jsonResponse({ models: [] })],
  ]);
  const result = await runLocalModelProbe({ model: "qwen3-light:latest", load: true, force: true }, { fetchImpl });
  assert.equal(result.status, "ctx_too_small");
  assert.equal(calls.some((call) => call.url.endsWith("/api/generate")), false);
});

await checkAsync("runtime: кэш 10 минут и --force", async () => {
  clearProbeCache();
  let generateCalls = 0;
  const { calls, fetchImpl } = runtimeFetch([
    ["/api/version", () => jsonResponse({ version: "0.12" })],
    ["/api/tags", () => jsonResponse({ models: [{ name: "cache-model:latest" }] })],
    ["/api/show", () => jsonResponse({ parameters: "num_ctx 8192" })],
    ["/api/ps", () => jsonResponse({ models: [{ name: "cache-model:latest", size: 100, size_vram: 100 }] })],
    [
      "/api/generate",
      () => {
        generateCalls += 1;
        return jsonResponse({ response: "OK" });
      },
    ],
  ]);
  const first = await runLocalModelProbe({ model: "cache-model:latest", force: true, ctx: 4096 }, { fetchImpl });
  const fetchCount = calls.length;
  const second = await runLocalModelProbe({ model: "cache-model:latest", ctx: 4096 }, { fetchImpl });
  assert.equal(first.status, "ok");
  assert.equal(second.status, "ok");
  assert.equal(second.cached, true);
  assert.equal(calls.length, fetchCount);
  assert.equal(generateCalls, 1);

  await runLocalModelProbe({ model: "cache-model:latest", force: true, ctx: 4096 }, { fetchImpl });
  assert.equal(generateCalls, 2);
});

await checkAsync("setup добавляет шаг probe без второго generate", async () => {
  let generateCalls = 0;
  const fetchImpl = async (url) => {
    const text = String(url);
    if (text.endsWith("/api/version")) return jsonResponse({ version: "0.12" });
    if (text.endsWith("/api/tags")) return jsonResponse({ models: [{ name: "setup-probe:latest" }] });
    if (text.endsWith("/api/show")) return jsonResponse({ parameters: "num_ctx 4096" });
    if (text.endsWith("/api/ps")) {
      return jsonResponse({ models: [{ name: "setup-probe:latest", size: 100, size_vram: 100 }] });
    }
    if (text.endsWith("/api/generate")) {
      generateCalls += 1;
      return jsonResponse({ response: "OK" });
    }
    throw new Error(`unexpected ${text}`);
  };
  const report = await runLocalModelSetup(
    { model: "setup-probe:latest", ctx: 4096, skipPull: true },
    { fetchImpl },
  );
  assert.equal(report.status, "ok");
  assert.equal(generateCalls, 1);
  assert.equal(report.steps.some((step) => step.id === "probe" && step.status === "ok"), true);
});

check("HYB-3.3: тиеры VRAM и подсказка num_ctx (чистые функции)", () => {
  const { small, medium, large } = LOCAL_MODEL_DOCTOR_TIER_VRAM_BYTES;
  assert.equal(recommendedTierForVramDoctor(small - 1), "below-minimum");
  assert.equal(recommendedTierForVramDoctor(small), "small");
  assert.equal(recommendedTierForVramDoctor(medium), "medium");
  assert.equal(recommendedTierForVramDoctor(large), "large");
  assert.equal(LOCAL_MODEL_DOCTOR_CTX_MARGIN_TOKENS, 4096);
  assert.equal(suggestDoctorNumCtx(1234), 6144);
  assert.equal(suggestDoctorNumCtx(null), null);
  assert.equal(suggestDoctorNumCtx(0), null);
  const modelfile = buildSuggestedModelfile("mimo-v2.6:9b", 6144);
  assert.ok(modelfile !== null && modelfile.includes("PARAMETER num_ctx 6144"));
  assert.equal(buildSuggestedModelfile("mimo-v2.6:9b", null), null);
  assert.equal(LOCAL_MODEL_DOCTOR_CANDIDATES.length, 4);
});

await checkAsync("HYB-3.3: doctor ok-путь на fake Ollama (16 GiB, tool smoke)", async () => {
  clearProbeCache();
  const prevVram = process.env.AGENT_STEWARD_VRAM_BYTES;
  process.env.AGENT_STEWARD_VRAM_BYTES = String(16 * 1024 ** 3);
  try {
    const { fetchImpl } = runtimeFetch([
      ["/api/version", () => jsonResponse({ version: "0.12" })],
      [
        "/api/tags",
        () => jsonResponse({ models: [{ name: "mimo-v2.6:9b" }, { name: "qwen3-light:latest" }] }),
      ],
      ["/api/show", () => jsonResponse({ parameters: "num_ctx 16384" })],
      [
        "/api/ps",
        () =>
          jsonResponse({
            models: [
              { name: "mimo-v2.6:9b", size: 100, size_vram: 100 },
              { name: "qwen3-light:latest", size: 100, size_vram: 100 },
            ],
          }),
      ],
      [
        "/api/generate",
        () =>
          jsonResponse({
            response: "OK",
            prompt_eval_count: 1234,
            eval_count: 2,
            eval_duration: 1000000000,
          }),
      ],
      [
        "/api/chat",
        () => jsonResponse({ message: { role: "assistant", content: "", tool_calls: [{ id: "1" }] } }),
      ],
    ]);
    const report = await runLocalModelDoctor({ load: true, force: true, toolsSmoke: true }, { fetchImpl });
    assert.equal(report.reachable, true);
    assert.equal(report.recommendedTier, "medium");
    assert.equal(report.exitCode, 0);
    assert.equal(doctorExitCode(report), 0);
    const mimo = report.models.find((row) => row.model === "mimo-v2.6:9b");
    assert.ok(mimo);
    assert.equal(mimo.status, "ok");
    assert.equal(mimo.cpuSpill, false);
    assert.equal(mimo.suggestedNumCtx, 6144);
    assert.ok(mimo.modelfile !== null && mimo.modelfile.includes("PARAMETER num_ctx 6144"));
    assert.equal(mimo.tokPerSec, 2);
    assert.ok(mimo.ttftMs !== null);
    assert.equal(mimo.toolCallSmoke, true);
    assert.equal(report.tierConfirmed, true);
    assert.ok(report.pullList.includes("ollama pull qwen3:32b"));
    const text = formatDoctorReport(report);
    assert.ok(text.includes("HYB-3.3"));
    assert.ok(text.includes("mimo-v2.6:9b"));
  } finally {
    if (prevVram === undefined) delete process.env.AGENT_STEWARD_VRAM_BYTES;
    else process.env.AGENT_STEWARD_VRAM_BYTES = prevVram;
  }
});

await checkAsync("HYB-3.3: doctor cpu-spill и unreachable", async () => {
  clearProbeCache();
  const spill = runtimeFetch([
    ["/api/version", () => jsonResponse({ version: "0.12" })],
    [
      "/api/tags",
      () => jsonResponse({ models: [{ name: "mimo-v2.6:9b" }, { name: "qwen3-light:latest" }] }),
    ],
    ["/api/show", () => jsonResponse({ parameters: "num_ctx 16384" })],
    [
      "/api/ps",
      () =>
        jsonResponse({
          models: [
            { name: "mimo-v2.6:9b", size: 100, size_vram: 40 },
            { name: "qwen3-light:latest", size: 100, size_vram: 40 },
          ],
        }),
    ],
    [
      "/api/generate",
      () => jsonResponse({ response: "OK", prompt_eval_count: 10, eval_count: 1, eval_duration: 1000000 }),
    ],
  ]);
  const spillReport = await runLocalModelDoctor({ load: true, force: true }, { fetchImpl: spill.fetchImpl });
  const mimoSpill = spillReport.models.find((row) => row.model === "mimo-v2.6:9b");
  assert.ok(mimoSpill);
  assert.equal(mimoSpill.cpuSpill, true);
  assert.equal(mimoSpill.status, "cpu_offload");
  assert.equal(spillReport.exitCode, 1);
  assert.ok(spillReport.warnings.some((warning) => warning.includes("CPU-spill")));

  clearProbeCache();
  const downReport = await runLocalModelDoctor(
    { load: true, force: true },
    {
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    },
  );
  assert.equal(downReport.reachable, false);
  assert.equal(downReport.exitCode, 2);
  assert.equal(doctorExitCode(downReport), 2);
  assert.equal(downReport.pullList.length, 4);
});

console.log(`\n${passed} checks passed`);
