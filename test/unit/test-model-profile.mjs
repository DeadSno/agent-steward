/**
 * ST-129.10: юнит-тесты профиля возможностей локальной модели.
 * Запуск: node test/unit/test-model-profile.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const {
  LOCAL_TASK_CLASSES,
  BUILTIN_MODEL_PROFILES,
  UNKNOWN_MODEL_PROFILE,
  findBuiltinModelProfile,
  resolveModelProfile,
  supportsTaskClass,
  profileRefusal,
  capTaskClassForProfile,
  inferTaskClassFromTools,
  assessToolCallReliability,
  withToolCallStats,
  formatModelProfile,
  formatModelProfileJson,
} = await import("../../dist/core/model-profile.js");

const { evaluateCtxFit, preflightLocalContext, resolveLocalCtxPolicy, formatCtxBlockReason } = await import(
  "../../dist/core/local-ctx.js"
);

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

check("классы задач объявлены в фиксированном порядке", () => {
  assert.deepEqual([...LOCAL_TASK_CLASSES], ["triage", "summary", "read-only", "patch", "build"]);
});

check("встроенный профиль находится по провайдерскому префиксу и :latest", () => {
  const profile = findBuiltinModelProfile("ollama/mimo-v2.6:9b");
  assert.ok(profile);
  assert.equal(profile.maxCtx, 16384);
  assert.equal(profile.recommendedNumCtx, 16384);
  assert.equal(profile.source, "builtin");
  assert.equal(profile.measuredAt, "2026-12-13");
  assert.deepEqual(profile.supportedClasses, ["triage", "summary", "read-only", "patch", "build"]);

  assert.ok(findBuiltinModelProfile("qwen3-light"));
  assert.ok(findBuiltinModelProfile("hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M"));
});

check("ST-141.1: builtin-профиль 4B находится и с ollama/-префиксом", () => {
  const profile = findBuiltinModelProfile("ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M");
  assert.ok(profile, "builtin profile for ollama/hf.co/... must be found");
  assert.equal(profile.maxCtx, 40960);
  assert.equal(profile.source, "builtin");
  assert.ok(profile.supportedClasses.includes("read-only"));

  const resolved = resolveModelProfile("ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M");
  assert.ok(resolved);
  assert.equal(resolved.source, "builtin");
  assert.ok(resolved.supportedClasses.includes("read-only"));
});

check("встроенные профили содержат дату, метод и бюджет промпта", () => {
  for (const profile of BUILTIN_MODEL_PROFILES) {
    assert.match(profile.measuredAt, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(profile.method.length > 10);
    assert.ok(profile.safePromptTokens > 0);
    assert.ok(profile.maxCtx >= profile.safePromptTokens);
    // TI-2: recommendedNumCtx не должен превышать maxCtx (qwen3-light 4096>2048 нарушал инвариант).
    assert.ok(
      profile.recommendedNumCtx <= profile.maxCtx,
      `${profile.model}: recommendedNumCtx ${profile.recommendedNumCtx} > maxCtx ${profile.maxCtx} (TI-2)`,
    );
  }
});

check("неизвестная локальная модель получает консервативный профиль", () => {
  const profile = resolveModelProfile("ollama/some-new-model:7b");
  assert.ok(profile);
  assert.equal(profile.source, "estimated");
  assert.equal(profile.maxCtx, UNKNOWN_MODEL_PROFILE.maxCtx);
  assert.deepEqual(profile.supportedClasses, ["triage", "summary"]);
  assert.equal(supportsTaskClass(profile, "triage"), true);
  assert.equal(supportsTaskClass(profile, "patch"), false);
});

check("/api/show уточняет num_ctx неизвестной модели", () => {
  const profile = resolveModelProfile("ollama/some-new-model:7b", { numCtx: 32768, measuredAt: "2026-12-07" });
  assert.ok(profile);
  assert.equal(profile.source, "measured");
  assert.equal(profile.maxCtx, 32768);
  assert.equal(profile.recommendedNumCtx, 32768);
  assert.equal(profile.safePromptTokens, 32768 - (11000 + 512));
  assert.equal(profile.measuredAt, "2026-12-07");
});

check("/api/show не расширяет безопасный промпт выше встроенного", () => {
  const profile = resolveModelProfile("ollama/mimo-v2.6:9b", { numCtx: 8192 });
  assert.ok(profile);
  assert.equal(profile.maxCtx, 8192);
  assert.equal(profile.recommendedNumCtx, 8192);
  assert.equal(profile.safePromptTokens, 0);
  assert.equal(profile.source, "measured");
});

check("профиль отказывает в неподдержанном классе задачи", () => {
  const light = findBuiltinModelProfile("qwen3-light");
  assert.ok(light);
  assert.equal(profileRefusal(light, "summary"), null);
  const refusal = profileRefusal(light, "patch");
  assert.match(refusal, /ST-129\.10/);
  assert.match(refusal, /не поддерживает класс задачи patch/);
  assert.match(refusal, /поддержано: triage, summary/);
  assert.equal(profileRefusal(findBuiltinModelProfile("mimo-v2.6:9b"), "build"), null);
});

check("класс задачи выводится из белого списка инструментов", () => {
  assert.equal(inferTaskClassFromTools(["read", "glob", "grep"]), "read-only");
  assert.equal(inferTaskClassFromTools(["read", "bash"]), "build");
  assert.equal(inferTaskClassFromTools(["read", "edit"]), "patch");
  assert.equal(inferTaskClassFromTools(["write"]), "patch");
  assert.equal(inferTaskClassFromTools(undefined), "patch");
  assert.equal(inferTaskClassFromTools([]), "patch");
  assert.equal(inferTaskClassFromTools([], "summary"), "summary");
});

check("QA-HYB-15: выведенный класс снижается под профиль; неподдерживаемый пустой профиль — нет", () => {
  const light = findBuiltinModelProfile("qwen3-light");
  assert.ok(light);
  assert.equal(capTaskClassForProfile(light, "read-only"), "triage");
  assert.equal(capTaskClassForProfile(light, "patch"), "triage");
  assert.equal(capTaskClassForProfile(light, "triage"), "triage");
  assert.equal(capTaskClassForProfile(findBuiltinModelProfile("mimo-v2.6:9b"), "patch"), "patch");
  assert.equal(capTaskClassForProfile(null, "patch"), "patch");
  const noSupport = { ...light, supportedClasses: [] };
  assert.equal(capTaskClassForProfile(noSupport, "patch"), "patch");
  assert.match(profileRefusal(noSupport, capTaskClassForProfile(noSupport, "patch")), /ST-129\.10/);
});

check("надёжность tool-call считается по истории", () => {
  assert.deepEqual(assessToolCallReliability({ total: 0 }), {
    level: "unknown",
    invalid: 0,
    calls: null,
    rate: null,
  });
  assert.equal(assessToolCallReliability({ total: 3 }).level, "low");
  assert.equal(assessToolCallReliability({ total: 1, calls: 100 }).level, "high");
  assert.equal(assessToolCallReliability({ total: 10, calls: 100 }).level, "medium");
  assert.equal(assessToolCallReliability({ total: 40, calls: 100 }).level, "low");
  const assessment = assessToolCallReliability({ total: 5, calls: 50 });
  assert.equal(assessment.rate, 0.1);
});

check("withToolCallStats обновляет профиль, не мутируя исходный", () => {
  const profile = findBuiltinModelProfile("mimo-v2.6:9b");
  assert.ok(profile);
  const updated = withToolCallStats(profile, { total: 4, calls: 40 });
  assert.equal(updated.toolCallReliability, "medium");
  assert.equal(updated.toolCallInvalid.invalid, 4);
  assert.equal(updated.toolCallInvalid.calls, 40);
  assert.equal(profile.toolCallReliability, "unknown");
  assert.match(updated.method, /toolCallInvalid 4\/40/);
});

check("человеческий и машинный форматы содержат ключевые поля", () => {
  const profile = findBuiltinModelProfile("mimo-v2.6:9b");
  assert.ok(profile);
  const human = formatModelProfile(profile);
  assert.match(human, /max_ctx: 16384/);
  assert.match(human, /safe_prompt_tokens: 4096/);
  assert.match(human, /toolCallReliability: unknown/);
  assert.match(human, /Замер: 2026-12-13/);

  const json = formatModelProfileJson(profile);
  assert.equal(json.model, "mimo-v2.6:9b");
  assert.equal(json.max_ctx, 16384);
  assert.equal(json.safe_prompt_tokens, 4096);
  assert.equal(json.toolCallReliability, "unknown");
  assert.deepEqual(json.supported_classes, ["triage", "summary", "read-only", "patch", "build"]);
  assert.equal(json.recommended_num_ctx, 16384);
  assert.equal(json.keep_alive, "5m");
  assert.equal(json.measured_at, "2026-12-13");
});

check("пустая модель не даёт профиль", () => {
  assert.equal(resolveModelProfile(""), null);
  assert.equal(resolveModelProfile(undefined), null);
  assert.equal(resolveModelProfile(null), null);
});

// --- интеграция с preflight контекста ------------------------------------
const POLICY = resolveLocalCtxPolicy({});

check("evaluateCtxFit отказывает до расчёта ctx, если класс не поддержан", () => {
  const result = evaluateCtxFit({
    model: "ollama/qwen3-light:latest",
    prompt: "short",
    show: { parameters: "num_ctx 2048" },
    policy: POLICY,
    taskClass: "patch",
  });
  assert.equal(result.status, "unsupported");
  assert.equal(result.profile.model, "qwen3-light:latest");
  assert.match(result.hint, /не поддерживает класс задачи patch/);
  assert.equal(formatCtxBlockReason(result), result.hint);
});

check("evaluateCtxFit разрешает поддержанный класс", () => {
  const result = evaluateCtxFit({
    model: "ollama/mimo-v2.6:9b",
    prompt: "short",
    show: { parameters: "num_ctx 16384" },
    policy: POLICY,
    taskClass: "patch",
  });
  assert.equal(result.status, "ok");
  assert.equal(result.taskClass, "patch");
  assert.equal(result.profile.maxCtx, 16384);
});

check("без taskClass профиль не добавляет новую блокировку", () => {
  const result = evaluateCtxFit({
    model: "ollama/qwen3-light:latest",
    prompt: "short",
    show: { parameters: "num_ctx 2048" },
    policy: POLICY,
  });
  // Переполнение ctx есть штатная проверка ST-129.2; новый профиль её не меняет.
  assert.equal(result.status, "overflow");
  assert.equal(result.taskClass, undefined);
  assert.equal(result.profile.model, "qwen3-light:latest");
});

await checkAsync("preflight сохраняет unsupported даже при недоступной Ollama", async () => {
  const fetchImpl = async () => {
    throw new Error("ECONNREFUSED");
  };
  const result = await preflightLocalContext({
    model: "ollama/qwen3-light:latest",
    prompt: "short",
    env: {},
    fetchImpl,
    taskClass: "build",
  });
  assert.equal(result.status, "unsupported");
  assert.match(result.hint, /не поддерживает класс задачи build/);
});

console.log(`\n${passed} checks passed`);
