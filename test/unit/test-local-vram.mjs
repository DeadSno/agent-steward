/**
 * ST-129.3: single-flight очередь, арбитр VRAM и keep_alive.
 * Запуск: node test/unit/test-local-vram.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const {
  LOCAL_VRAM_DEFAULTS,
  PROTECTED_MODELS_DEFAULT,
  resolveLocalVramPolicy,
  parseProtectedModels,
  isProtectedModel,
  formatProtectedModelWarning,
  isLocalEndpoint,
  evaluateVramPressure,
  formatVramPressureWarning,
  LocalSingleFlight,
  LocalQueueTimeoutError,
  LocalQueueBusyError,
  chooseAuxiliaryModel,
  buildOllamaKeepAlive,
  isAuxiliaryCallBlocked,
  preflightVramPressure,
  unloadModel,
  isLocalCall,
} = await import("../../dist/core/local-vram.js");

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`OK   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}

const policy = (overrides = {}) => ({ ...LOCAL_VRAM_DEFAULTS, ...overrides });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await check("политика по умолчанию: 8 ГиБ, резерв 1 ГиБ, single-flight включён", () => {
  const resolved = resolveLocalVramPolicy({});
  assert.equal(resolved.vramBytes, 8 * 1024 ** 3);
  assert.equal(resolved.reserveBytes, 1 * 1024 ** 3);
  assert.equal(resolved.singleFlight, true);
  assert.equal(resolved.keepAlive, "5m");
  assert.deepEqual(resolved.protectedModels, ["mimo-v2.6:9b"]);
  assert.deepEqual([...PROTECTED_MODELS_DEFAULT], ["mimo-v2.6:9b"]);
});

await check("переменные окружения переопределяют политику", () => {
  const resolved = resolveLocalVramPolicy({
    AGENT_STEWARD_VRAM_BYTES: "17179869184",
    AGENT_STEWARD_VRAM_RESERVE_BYTES: "0",
    AGENT_STEWARD_LOCAL_SINGLE_FLIGHT: "0",
    AGENT_STEWARD_LOCAL_QUEUE_TIMEOUT_MS: "5000",
    AGENT_STEWARD_LOCAL_KEEP_ALIVE: "30m",
    AGENT_STEWARD_AUX_MODEL: "ollama/qwen3-light:latest",
    AGENT_STEWARD_AUX_KEEP_ALIVE: "0",
    AGENT_STEWARD_PROTECTED_MODELS: "ollama/mimo-v2.6:9b, qwen3-light",
    AGENT_STEWARD_OLLAMA_URL: "http://127.0.0.1:11434///",
    AGENT_STEWARD_VRAM_TIMEOUT_MS: "250",
  });
  assert.equal(resolved.vramBytes, 17179869184);
  assert.equal(resolved.reserveBytes, 0);
  assert.equal(resolved.singleFlight, false);
  assert.equal(resolved.queueTimeoutMs, 5000);
  assert.equal(resolved.keepAlive, "30m");
  assert.equal(resolved.auxiliaryModel, "ollama/qwen3-light:latest");
  assert.equal(resolved.auxiliaryKeepAlive, "0");
  assert.deepEqual(resolved.protectedModels, ["ollama/mimo-v2.6:9b", "qwen3-light"]);
  assert.equal(resolved.ollamaBaseUrl, "http://127.0.0.1:11434");
  assert.equal(resolved.timeoutMs, 250);
});

await check("локальный endpoint распознаётся, облачный — нет", () => {
  assert.equal(isLocalEndpoint("http://127.0.0.1:11434"), true);
  assert.equal(isLocalEndpoint("http://localhost:11434/v1"), true);
  assert.equal(isLocalEndpoint("http://host.docker.internal:1234/v1"), true);
  assert.equal(isLocalEndpoint("https://api.openai.com/v1"), false);
  assert.equal(isLocalEndpoint(""), false);
});

await check("давление VRAM: ok / warning / over", () => {
  const base = policy({ vramBytes: 1000, reserveBytes: 100 });
  assert.equal(evaluateVramPressure([{ name: "a", sizeVram: 100 }], base).status, "ok");
  assert.equal(evaluateVramPressure([{ name: "a", sizeVram: 800 }], base).status, "warning");
  assert.equal(evaluateVramPressure([{ name: "a", sizeVram: 950 }], base).status, "over");
  assert.equal(
    evaluateVramPressure(
      [
        { name: "a", sizeVram: 600 },
        { name: "b", sizeVram: 400 },
      ],
      base,
    ).status,
    "over",
  );
});

await check("предупреждение VRAM содержит резидентов и бюджет", () => {
  const pressure = evaluateVramPressure(
    [{ name: "mimo-v2.6:9b", sizeVram: 5.6 * 1024 ** 3 }],
    policy({ vramBytes: 8 * 1024 ** 3, reserveBytes: 1 * 1024 ** 3 }),
  );
  const text = formatVramPressureWarning(pressure);
  assert.match(text, /ST-129\.3/);
  assert.match(text, /mimo-v2\.6:9b/);
  assert.match(text, /5\.6 ГиБ/);
  assert.match(text, /8\.0 ГиБ/);
});

await check("single-flight выполняет вызовы строго по одному", async () => {
  const queue = new LocalSingleFlight();
  let active = 0;
  let maxActive = 0;
  const order = [];
  const task = (id) => async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push(`start-${id}`);
    await sleep(15);
    order.push(`end-${id}`);
    active--;
    return id;
  };
  const results = await Promise.all([queue.run(task(1)), queue.run(task(2)), queue.run(task(3))]);
  assert.deepEqual(results, [1, 2, 3]);
  assert.equal(maxActive, 1);
  assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2", "start-3", "end-3"]);
  assert.deepEqual(queue.stats(), { active: 0, pending: 0, maxConcurrent: 1 });
});

await check("ожидание в очереди ограничено таймаутом", async () => {
  const queue = new LocalSingleFlight();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const first = queue.run(() => gate, { timeoutMs: 1000 });
  await sleep(5);
  await assert.rejects(
    queue.run(() => Promise.resolve("late"), { timeoutMs: 20 }),
    (error) => error instanceof LocalQueueTimeoutError && /не дождался очереди/.test(error.message),
  );
  release("done");
  assert.equal(await first, "done");
});

await check("skipIfBusy не встаёт в очередь", async () => {
  const queue = new LocalSingleFlight();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const first = queue.run(() => gate, { timeoutMs: 1000 });
  await sleep(5);
  await assert.rejects(
    queue.run(() => Promise.resolve("no"), { skipIfBusy: true }),
    (error) => error instanceof LocalQueueBusyError,
  );
  release("done");
  await first;
});

await check("вспомогательная модель выбирается только когда нет чужого резидента", () => {
  const p = policy({ auxiliaryModel: "ollama/qwen3-light:latest" });
  assert.equal(chooseAuxiliaryModel(p, []), "ollama/qwen3-light:latest");
  assert.equal(chooseAuxiliaryModel(p, [{ name: "qwen3-light:latest", sizeVram: 1 }]), "ollama/qwen3-light:latest");
  assert.equal(chooseAuxiliaryModel(p, [{ name: "mimo-v2.6:9b", sizeVram: 5.6 * 1024 ** 3 }]), null);
  assert.equal(chooseAuxiliaryModel(policy({ auxiliaryModel: "" }), []), null);
});

await check("keep_alive различается для основной и вспомогательной модели", () => {
  const p = policy({ keepAlive: "5m", auxiliaryKeepAlive: "0" });
  assert.equal(buildOllamaKeepAlive(p), "5m");
  assert.equal(buildOllamaKeepAlive(p, "auxiliary"), "0");
});

await check("over-давление блокирует вспомогательный вызов", () => {
  const p = policy({ vramBytes: 1000, reserveBytes: 100 });
  assert.equal(isAuxiliaryCallBlocked(evaluateVramPressure([{ name: "a", sizeVram: 950 }], p)), true);
  assert.equal(isAuxiliaryCallBlocked(evaluateVramPressure([{ name: "a", sizeVram: 100 }], p)), false);
});

await check("preflight читает /api/ps и считает давление", async () => {
  const pressure = await preflightVramPressure({
    env: { AGENT_STEWARD_VRAM_BYTES: "1000", AGENT_STEWARD_VRAM_RESERVE_BYTES: "100" },
    fetchImpl: async (url) => {
      assert.match(String(url), /\/api\/ps$/);
      return {
        ok: true,
        status: 200,
        json: async () => ({ models: [{ name: "mimo-v2.6:9b", size_vram: 950 }] }),
      };
    },
  });
  assert.equal(pressure.status, "over");
  assert.equal(pressure.totalBytes, 950);
  assert.equal(pressure.models[0].name, "mimo-v2.6:9b");
});

await check("preflight fail-open при недоступной Ollama", async () => {
  const pressure = await preflightVramPressure({
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(pressure.status, "unknown");
  assert.match(pressure.error, /ECONNREFUSED/);
});

await check("unloadModel отправляет keep_alive 0 и снимает provider-префикс", async () => {
  let captured;
  const result = await unloadModel({
    model: "ollama/qwen3-light:latest",
    fetchImpl: async (url, init) => {
      captured = { url: String(url), body: JSON.parse(init.body) };
      return { ok: true, status: 200 };
    },
  });
  assert.deepEqual(result, { ok: true });
  assert.match(captured.url, /\/api\/generate$/);
  assert.equal(captured.body.model, "qwen3-light:latest");
  assert.equal(captured.body.keep_alive, 0);
});

await check("ST-129.15: protectedModels по умолчанию и из env", () => {
  assert.deepEqual(parseProtectedModels(undefined), ["mimo-v2.6:9b"]);
  assert.deepEqual(parseProtectedModels(" ollama/mimo-v2.6:9b, qwen3-light "), [
    "ollama/mimo-v2.6:9b",
    "qwen3-light",
  ]);
  assert.deepEqual(parseProtectedModels(""), []);
  assert.deepEqual(parseProtectedModels("none"), []);
  assert.deepEqual(resolveLocalVramPolicy({ AGENT_STEWARD_PROTECTED_MODELS: "none" }).protectedModels, []);
});

await check("ST-129.15: isProtectedModel учитывает префикс и :latest", () => {
  const p = policy({ protectedModels: ["mimo-v2.6:9b"] });
  assert.equal(isProtectedModel("ollama/mimo-v2.6:9b", p), true);
  assert.equal(isProtectedModel("MIMO-V2.6:9B", p), true);
  assert.equal(isProtectedModel("qwen3-light:latest", p), false);
  assert.equal(isProtectedModel(undefined, p), false);
  assert.equal(isProtectedModel("mimo-v2.6:9b", policy({ protectedModels: [] })), false);
});

await check("ST-129.15: protected-модель не получает keep_alive:0", () => {
  const p = policy({ keepAlive: "0", auxiliaryKeepAlive: "0", protectedModels: ["mimo-v2.6:9b"] });
  assert.equal(buildOllamaKeepAlive(p, "primary", "ollama/mimo-v2.6:9b"), "5m");
  assert.equal(buildOllamaKeepAlive(p, "primary", "qwen3-light:latest"), "0");
  assert.equal(buildOllamaKeepAlive(policy({ auxiliaryKeepAlive: "0" }), "auxiliary", "mimo-v2.6:9b"), "5m");
});

await check("ST-129.15: unloadModel блокирует защищённую модель и пишет предупреждение", async () => {
  let called = false;
  const result = await unloadModel({
    model: "ollama/mimo-v2.6:9b",
    log: false,
    fetchImpl: async () => {
      called = true;
      return { ok: true, status: 200 };
    },
  });
  assert.equal(called, false);
  assert.equal(result.ok, false);
  assert.equal(result.blocked, true);
  assert.match(result.reason, /ST-129\.15/);
  assert.match(result.reason, /защищена от выгрузки/);
  assert.match(result.reason, /protectedModels: mimo-v2\.6:9b/);
});

await check("ST-129.15: формат предупреждения называет модель и список пина", () => {
  const text = formatProtectedModelWarning("mimo-v2.6:9b", policy({ protectedModels: ["mimo-v2.6:9b"] }));
  assert.match(text, /ST-129\.15/);
  assert.match(text, /mimo-v2\.6:9b/);
  assert.match(text, /Modelfile не меняем/);
});

await check("ST-129.15: приоритетный вызов обгоняет обычную очередь", async () => {
  const queue = new LocalSingleFlight();
  const order = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const first = queue.run(async () => {
    await gate;
    order.push("first");
  });
  await sleep(5);
  const normal = queue.run(async () => {
    order.push("normal");
  });
  const priority = queue.run(
    async () => {
      order.push("priority");
    },
    { priority: true },
  );
  release();
  await Promise.all([first, normal, priority]);
  assert.deepEqual(order, ["first", "priority", "normal"]);
});

await check("isLocalCall объединяет модель и endpoint", () => {
  assert.equal(isLocalCall("ollama/mimo-v2.6:9b", undefined), true);
  assert.equal(isLocalCall("gpt-4", "http://127.0.0.1:11434/v1"), true);
  assert.equal(isLocalCall("gpt-4", "https://api.openai.com/v1"), false);
});

console.log(`\nLocal VRAM: ${passed} проверок пройдено.`);
