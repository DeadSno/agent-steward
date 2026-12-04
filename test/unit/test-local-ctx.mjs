/**
 * ST-129.2: юнит-тесты предохранителя переполнения контекста.
 * Запуск: node test/unit/test-local-ctx.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const {
  LOCAL_CTX_DEFAULTS,
  resolveLocalCtxPolicy,
  estimatePromptTokens,
  parseOllamaShow,
  nextPowerOfTwo,
  evaluateCtxFit,
  formatCtxOverflowReason,
  preflightLocalContext,
} = await import("../../dist/core/local-ctx.js");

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

// --- оценка токенов -------------------------------------------------------
check("ASCII-текст оценивается по 4 символа на токен", () => {
  assert.equal(estimatePromptTokens("a".repeat(400)), 100);
  assert.equal(estimatePromptTokens(""), 0);
  assert.equal(estimatePromptTokens(undefined), 0);
});

check("кириллица не занижается", () => {
  const russian = "привет ".repeat(50); // 350 символов, 7 не-ASCII на слово
  assert.ok(estimatePromptTokens(russian) > estimatePromptTokens("x".repeat(russian.length)));
  assert.equal(estimatePromptTokens("абвг"), 2);
});

// --- /api/show ------------------------------------------------------------
check("num_ctx читается из parameters", () => {
  assert.deepEqual(parseOllamaShow({ parameters: "stop <|end|>\nnum_ctx 16384\ntemperature 0.2" }), {
    numCtx: 16384,
  });
  assert.deepEqual(parseOllamaShow(JSON.stringify({ parameters: "num_ctx 8192" })), { numCtx: 8192 });
});

check("num_ctx из Modelfile сильнее архитектурного максимума", () => {
  assert.deepEqual(
    parseOllamaShow({
      parameters: "num_ctx 16384",
      model_info: { "qwen35.context_length": 262144 },
    }),
    { numCtx: 16384 },
  );
  assert.deepEqual(parseOllamaShow({ model_info: { "qwen35.context_length": 262144 } }), {
    numCtx: 262144,
  });
});

check("num_ctx читается из model_info", () => {
  assert.deepEqual(parseOllamaShow({ model_info: { "llama.context_length": 32768 } }), { numCtx: 32768 });
  assert.deepEqual(parseOllamaShow({ model_info: { "qwen2.context_length": 4096, context_length: 8192 } }), {
    numCtx: 8192,
  });
});

check("мусор в /api/show не бросает", () => {
  for (const body of [null, undefined, "", "not json", 42, [], { parameters: "num_ctx abc" }]) {
    assert.deepEqual(parseOllamaShow(body), { numCtx: null });
  }
});

check("следующая степень двойки", () => {
  assert.equal(nextPowerOfTwo(1), 1);
  assert.equal(nextPowerOfTwo(9000), 16384);
  assert.equal(nextPowerOfTwo(16384), 16384);
  assert.equal(nextPowerOfTwo(16385), 32768);
});

// --- политика -------------------------------------------------------------
check("дефолты политики консервативны", () => {
  const policy = resolveLocalCtxPolicy({});
  assert.equal(policy.enabled, true);
  assert.equal(policy.systemTokens, 11000);
  assert.equal(policy.safetyTokens, 512);
  assert.equal(policy.autoRaise, false);
  assert.equal(policy.ollamaBaseUrl, "http://127.0.0.1:11434");
  assert.equal(policy.vramBytes, LOCAL_CTX_DEFAULTS.vramBytes);
});

check("env-оверрайды политики", () => {
  const policy = resolveLocalCtxPolicy({
    AGENT_STEWARD_CTX_GUARD: "0",
    AGENT_STEWARD_CTX_SYSTEM_TOKENS: "9000",
    AGENT_STEWARD_CTX_SAFETY_TOKENS: "100",
    AGENT_STEWARD_CTX_AUTORAISE: "1",
    AGENT_STEWARD_CTX_MIN: "4096",
    AGENT_STEWARD_CTX_MAX: "65536",
    AGENT_STEWARD_CTX_TIMEOUT_MS: "50",
    AGENT_STEWARD_OLLAMA_URL: "http://localhost:11434/",
    AGENT_STEWARD_VRAM_BYTES: "4294967296",
  });
  assert.equal(policy.enabled, false);
  assert.equal(policy.systemTokens, 9000);
  assert.equal(policy.safetyTokens, 100);
  assert.equal(policy.autoRaise, true);
  assert.equal(policy.minNumCtx, 4096);
  assert.equal(policy.maxNumCtx, 65536);
  assert.equal(policy.timeoutMs, 100);
  assert.equal(policy.ollamaBaseUrl, "http://localhost:11434");
  assert.equal(policy.vramBytes, 4294967296);
});

// --- evaluateCtxFit -------------------------------------------------------
const POLICY = resolveLocalCtxPolicy({});

check("облачная модель не проверяется", () => {
  const result = evaluateCtxFit({ model: "openai/gpt-5", prompt: "hello", show: null, policy: POLICY });
  assert.equal(result.status, "not_local");
});

check("контекст помещается", () => {
  const result = evaluateCtxFit({
    model: "ollama/mimo-v2.6:9b",
    prompt: "short task",
    show: { parameters: "num_ctx 16384" },
    policy: POLICY,
  });
  assert.equal(result.status, "ok");
  assert.equal(result.availableTokens, 16384);
  assert.equal(result.requiredTokens, result.promptTokens + 11000 + 512);
});

check("переполнение ловится до запуска и содержит числа", () => {
  const result = evaluateCtxFit({
    model: "ollama/mimo-v2.6:9b",
    prompt: "x".repeat(40000), // ~10000 токенов + 11512 резерва > 8192
    show: { parameters: "num_ctx 8192" },
    policy: POLICY,
  });
  assert.equal(result.status, "overflow");
  assert.equal(result.availableTokens, 8192);
  assert.ok(result.requiredTokens > 8192);
  assert.equal(result.suggestedNumCtx, 32768);
  const reason = formatCtxOverflowReason(result);
  assert.match(reason, /ST-129\.2: ctx_overflow/);
  assert.match(reason, /num_ctx=8192/);
  assert.match(reason, /Не хватает \d+ токенов/);
  assert.match(reason, /Поднимите num_ctx до 32768/);
});

check("context_length загруженной модели важнее Modelfile", () => {
  const result = evaluateCtxFit({
    model: "ollama/mimo-v2.6:9b",
    prompt: "short",
    show: { parameters: "num_ctx 8192" },
    ps: { models: [{ name: "mimo-v2.6:9b", size_vram: 5_749_111_519, context_length: 16384 }] },
    policy: POLICY,
  });
  assert.equal(result.status, "ok");
  assert.equal(result.availableTokens, 16384);
  assert.ok(result.estimatedVramBytes > 0);
  assert.equal(result.fitsVram, true);
});

check("нет num_ctx — unknown, запуск не блокируется", () => {
  const result = evaluateCtxFit({
    model: "ollama/unknown",
    prompt: "short",
    show: { parameters: "temperature 0.2" },
    policy: POLICY,
  });
  assert.equal(result.status, "unknown");
  assert.match(result.hint, /проверка контекста пропущена/);
});

check("guard можно отключить", () => {
  const policy = resolveLocalCtxPolicy({ AGENT_STEWARD_CTX_GUARD: "0" });
  const result = evaluateCtxFit({
    model: "ollama/mimo-v2.6:9b",
    prompt: "x".repeat(40000),
    show: { parameters: "num_ctx 8192" },
    policy,
  });
  assert.equal(result.status, "disabled");
});

check("VRAM-бюджет виден в результате", () => {
  const policy = resolveLocalCtxPolicy({ AGENT_STEWARD_VRAM_BYTES: String(4 * 1024 ** 3) });
  const result = evaluateCtxFit({
    model: "ollama/mimo-v2.6:9b",
    prompt: "x".repeat(40000),
    show: { parameters: "num_ctx 8192" },
    ps: { models: [{ name: "mimo-v2.6:9b", size_vram: 5_749_111_519, context_length: 8192 }] },
    policy,
  });
  assert.equal(result.status, "overflow");
  assert.equal(result.fitsVram, false);
  assert.match(formatCtxOverflowReason(result), /не помещается в бюджет/);
});

// --- сетевой preflight ----------------------------------------------------
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    for (const [suffix, handler] of routes) {
      if (url.endsWith(suffix)) {
        const body = await handler(init, calls);
        return { ok: true, status: 200, json: async () => body };
      }
    }
    throw new Error(`unexpected url ${url}`);
  };
  impl.calls = calls;
  return impl;
}

await checkAsync("preflight возвращает overflow по реальным ответам Ollama", async () => {
  const fetchImpl = fakeFetch([
    ["/api/show", async () => ({ parameters: "num_ctx 8192" })],
    ["/api/ps", async () => ({ models: [] })],
  ]);
  const result = await preflightLocalContext({
    model: "ollama/mimo-v2.6:9b",
    prompt: "x".repeat(40000),
    env: {},
    fetchImpl,
  });
  assert.equal(result.status, "overflow");
  assert.equal(fetchImpl.calls.length, 2);
});

await checkAsync("preflight авто-поднимает num_ctx и подтверждает по /api/ps", async () => {
  let psCalls = 0;
  const fetchImpl = fakeFetch([
    ["/api/show", async () => ({ parameters: "num_ctx 8192" })],
    [
      "/api/ps",
      async () => {
        psCalls++;
        return psCalls === 1
          ? { models: [] }
          : { models: [{ name: "mimo-v2.6:9b", size_vram: 6_000_000_000, context_length: 32768 }] };
      },
    ],
    ["/api/generate", async () => ({ done: true })],
  ]);
  const result = await preflightLocalContext({
    model: "ollama/mimo-v2.6:9b",
    prompt: "x".repeat(40000),
    env: { AGENT_STEWARD_CTX_AUTORAISE: "1" },
    fetchImpl,
  });
  assert.equal(result.status, "ok");
  assert.equal(result.raised, true);
  assert.equal(result.availableTokens, 32768);
  assert.equal(
    fetchImpl.calls.some((call) => call.url.endsWith("/api/generate")),
    true,
  );
});

await checkAsync("preflight fail-open при недоступной Ollama", async () => {
  const fetchImpl = async () => {
    throw new Error("ECONNREFUSED");
  };
  const result = await preflightLocalContext({
    model: "ollama/mimo-v2.6:9b",
    prompt: "short",
    env: {},
    fetchImpl,
  });
  assert.equal(result.status, "unknown");
  assert.match(result.hint, /проверка контекста пропущена/);
  assert.match(result.error, /ECONNREFUSED/);
});

await checkAsync("preflight не ходит в сеть для облачной модели", async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    throw new Error("should not be called");
  };
  const result = await preflightLocalContext({
    model: "openai/gpt-5",
    prompt: "hello",
    env: {},
    fetchImpl,
  });
  assert.equal(result.status, "not_local");
  assert.equal(called, false);
});

console.log(`\n${passed} checks passed`);
