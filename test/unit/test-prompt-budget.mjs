/**
 * ST-129.11: юнит-тесты бюджетера промпта локальной модели.
 * Запуск: node test/unit/test-prompt-budget.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const {
  parsePromptSections,
  isRequiredPromptSection,
  applyPromptBudget,
  promptBudgetFromProfile,
  promptBudgetHistoryFields,
  formatPromptBudgetResult,
  allocateContextBudget,
  truncateContext,
  summarizeContext,
  evaluateContextBudgetAlert,
  normalizeContextRetentionPolicy,
  summarizeContextWithLocalModel,
} = await import("../../dist/core/prompt-budget.js");

const { findBuiltinModelProfile, resolveModelProfile } = await import("../../dist/core/model-profile.js");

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

const PROMPT = [
  "## TASK",
  "Исправить баг",
  "",
  "## SCOPE",
  "src/core/prompt-budget.ts",
  "",
  "## FILES",
  "src/index.ts",
  "",
  "## GATE",
  "npm run build && npm test -- --runInBand",
  "",
  "## HISTORY",
  "old line one\nold line two\nold line three\nold line four\nold line five",
  "",
  "## EXAMPLES",
  "example 1\nexample 2\nexample 3",
  "",
  "## TOOLS",
  "read(path) — читает файл\nglob(pattern) — ищет файлы\ngrep(pattern) — ищет текст",
].join("\n");

check("секции разбираются по заголовкам", () => {
  const sections = parsePromptSections(PROMPT);
  assert.deepEqual(
    sections.map((section) => section.id),
    ["task", "scope", "files", "gate", "history", "examples", "tools"],
  );
  assert.equal(sections[0].kind, "task");
  assert.equal(sections[4].kind, "history");
  assert.equal(sections[4].priority, "low");
  assert.equal(sections[6].kind, "tools");
  assert.equal(sections[6].priority, "high");
});

check("обязательные секции SCOPE/файлы/gate/task не трогаются", () => {
  const sections = parsePromptSections(PROMPT);
  assert.equal(isRequiredPromptSection(sections[0]), true);
  assert.equal(isRequiredPromptSection(sections[1]), true);
  assert.equal(isRequiredPromptSection(sections[2]), true);
  assert.equal(isRequiredPromptSection(sections[3]), true);
  assert.equal(isRequiredPromptSection(sections[4]), false);
  assert.equal(isRequiredPromptSection(sections[6]), false);
});

check("промпт без заголовков остаётся одной обязательной секцией", () => {
  const sections = parsePromptSections("Просто короткая задача");
  assert.equal(sections.length, 1);
  assert.equal(sections[0].priority, "required");
});

check("бюджет без давления не меняет промпт", () => {
  const result = applyPromptBudget({ prompt: PROMPT, promptBudget: 10000 });
  assert.equal(result.status, "ok");
  assert.equal(result.prompt, PROMPT);
  assert.equal(result.removedTokens, 0);
  assert.deepEqual(result.compactedSections, []);
});

check("низкоприоритетные секции удаляются первыми", () => {
  const result = applyPromptBudget({ prompt: PROMPT, promptBudget: 50 });
  assert.equal(result.status, "compacted");
  assert.ok(result.compactedSections.includes("history"));
  assert.ok(result.compactedSections.includes("examples"));
  assert.match(result.prompt, /## SCOPE/);
  assert.match(result.prompt, /src\/core\/prompt-budget\.ts/);
  assert.match(result.prompt, /## FILES/);
  assert.match(result.prompt, /## GATE/);
  assert.doesNotMatch(result.prompt, /old line one/);
  assert.ok(result.promptTokens <= 50);
  assert.ok(result.removedTokens > 0);
});

check("SECTIONS можно передать явно и сохранить по preserveIds", () => {
  const sections = parsePromptSections(PROMPT);
  const result = applyPromptBudget({
    prompt: PROMPT,
    sections,
    promptBudget: 60,
    preserveIds: ["history"],
  });
  assert.equal(result.status, "compacted");
  assert.ok(result.compactedSections.includes("examples"));
  assert.equal(result.compactedSections.includes("history"), false);
});

check("нет места даже обязательным секциям — fail-fast ctx_overflow", () => {
  const result = applyPromptBudget({ prompt: PROMPT, promptBudget: 3 });
  assert.equal(result.status, "overflow");
  assert.match(result.reason, /ST-129\.11: ctx_overflow/);
  assert.match(result.reason, /SCOPE\/файлы\/gate/);
  assert.match(result.reason, /поднимите num_ctx/i);
  assert.equal(result.prompt, PROMPT);
});

check("сжатие обязательных секций не помогает — честный overflow", () => {
  const result = applyPromptBudget({ prompt: PROMPT, promptBudget: 80 });
  // 80 токенов достаточно после удаления истории.
  assert.equal(result.status, "compacted");
  const tighter = applyPromptBudget({ prompt: PROMPT, promptBudget: 1, estimate: () => 5 });
  assert.equal(tighter.status, "overflow");
});

check("средние секции сжимаются с маркером, а не удаляются целиком", () => {
  const longTools = `## TOOLS\n${Array.from({ length: 6 }, (_, i) => `tool-${i} — описание номер ${i}`).join("\n")}`;
  const result = applyPromptBudget({ prompt: longTools, promptBudget: 30 });
  // TOOLS не помечена required, priority high, поэтому сжимается.
  assert.equal(result.status, "compacted");
  assert.match(result.prompt, /ST-129\.11: сжата секция tools/);
  assert.ok(result.compactionDetails.some((detail) => detail.action === "compacted"));
});

check("бюджет из профиля = safe_prompt_tokens", () => {
  const profile = findBuiltinModelProfile("mimo-v2.6:9b");
  assert.ok(profile);
  assert.equal(promptBudgetFromProfile(profile), 4096);
  assert.equal(promptBudgetFromProfile(profile, 500), 3596);
  const light = findBuiltinModelProfile("qwen3-light");
  assert.ok(light);
  assert.equal(promptBudgetFromProfile(light), 512);
});

check("неизвестная модель с /api/show даёт budget = num_ctx - резерв", () => {
  const profile = resolveModelProfile("ollama/new-model:7b", { numCtx: 32768 });
  assert.ok(profile);
  assert.equal(promptBudgetFromProfile(profile), 32768 - 11512);
});

check("поля для истории содержат ровно имена из.acceptance", () => {
  const result = applyPromptBudget({ prompt: PROMPT, promptBudget: 50 });
  const fields = promptBudgetHistoryFields(result);
  assert.equal(fields.promptTokens, result.promptTokens);
  assert.equal(fields.promptBudget, 50);
  assert.deepEqual(fields.compactedSections, result.compactedSections);
  assert.equal(fields.promptBudgetStatus, result.status);
  assert.equal(fields.promptBudgetRemovedTokens, result.removedTokens);
});

check("формат причины human-readable", () => {
  const result = applyPromptBudget({ prompt: PROMPT, promptBudget: 50 });
  assert.equal(formatPromptBudgetResult(result), result.reason);
  assert.match(result.reason, /удалено/);
});

check("интеграция с профилем: mimo получает сжатие вместоivated overflow", () => {
  const profile = findBuiltinModelProfile("mimo-v2.6:9b");
  assert.ok(profile);
  const long = `${PROMPT}\n\n## HISTORY\n${"старый ход ".repeat(5000)}`;
  const result = applyPromptBudget({
    prompt: long,
    promptBudget: promptBudgetFromProfile(profile),
    taskClass: "patch",
    model: "ollama/mimo-v2.6:9b",
  });
  assert.equal(result.status, "compacted");
  assert.ok(result.compactedSections.length > 0);
  assert.match(result.prompt, /## SCOPE/);
  assert.match(result.prompt, /## GATE/);
});

// QW-6/AF-1.2: распределение бюджета, TF-IDF-сжатие и алерт.
check("QW-6: allocateContextBudget отдаёт обязательные первыми и делит остаток по приоритету", () => {
  const plan = allocateContextBudget(100, [
    { id: "scope", estimatedTokens: 40, priority: "required" },
    { id: "tools", estimatedTokens: 100, priority: "high" },
    { id: "history", estimatedTokens: 100, priority: "low" },
  ]);
  assert.equal(plan.overBudget, false);
  assert.equal(plan.allocations.find((a) => a.id === "scope").allocatedTokens, 40);
  const tools = plan.allocations.find((a) => a.id === "tools").allocatedTokens;
  const history = plan.allocations.find((a) => a.id === "history").allocatedTokens;
  assert.ok(tools > history, `high ${tools} > low ${history}`);
  assert.ok(plan.allocations.reduce((s, a) => s + a.allocatedTokens, 0) <= 100);
});

check("QW-6: allocateContextBudget честно помечает overBudget, не урезая обязательное", () => {
  const plan = allocateContextBudget(10, [{ id: "scope", estimatedTokens: 50, priority: "required" }]);
  assert.equal(plan.overBudget, true);
  assert.equal(plan.allocations[0].allocatedTokens, 50);
});

check("QW-6: truncateContext укладывается в бюджет и сохраняет порядок", () => {
  const text = Array.from({ length: 40 }, (_v, i) => `Предложение номер ${i} про тесты и гейты качества.`).join(" ");
  const cut = truncateContext(text, 30);
  assert.ok(cut.length > 0);
  assert.ok(cut.length < text.length);
  const indexes = cut.split("\n").map((line) => Number(/номер (\d+)/.exec(line)?.[1] ?? -1));
  assert.ok(indexes.every((v, i) => i === 0 || v > indexes[i - 1]), "порядок сохранён");
  assert.equal(summarizeContext(text, 30), cut);
});

check("QW-6: evaluateContextBudgetAlert различает ok/warning/overflow", () => {
  assert.equal(evaluateContextBudgetAlert(10, 100).level, "ok");
  assert.equal(evaluateContextBudgetAlert(95, 100).level, "warning");
  assert.equal(evaluateContextBudgetAlert(150, 100).level, "overflow");
});

check("QW-6: normalizeContextRetentionPolicy применяет дефолты и секунды", () => {
  assert.deepEqual(normalizeContextRetentionPolicy({ ttlSeconds: 30, maxEntries: 5 }), { ttlMs: 30000, maxEntries: 5 });
  assert.equal(normalizeContextRetentionPolicy(null).ttlMs, 600000);
});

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

await checkAsync("QW-6: summarizeContextWithLocalModel использует инъектированный транспорт", async () => {
  let seen = null;
  const result = await summarizeContextWithLocalModel("длинный контекст про сборку и тесты", {
    maxTokens: 20,
    model: "local/test-model",
    invoke: async (request) => {
      seen = request;
      return "кратко";
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.usedFallback, false);
  assert.equal(result.text, "кратко");
  assert.equal(seen.model, "local/test-model");
  assert.ok(seen.prompt.includes("сборку"));
});

await checkAsync("QW-6: summarizeContextWithLocalModel при ошибке даёт детерминированный fallback", async () => {
  const input = "контекст ".repeat(20);
  const result = await summarizeContextWithLocalModel(input, {
    maxTokens: 10,
    model: "local/test-model",
    invoke: async () => {
      throw new Error("ollama недоступна");
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.usedFallback, true);
  assert.equal(result.text, summarizeContext(input, 10));
  assert.match(result.error, /ollama недоступна/);
  const noModel = await summarizeContextWithLocalModel(input, { maxTokens: 10 });
  assert.equal(noModel.usedFallback, true);
  assert.match(noModel.error, /model обязателен/);
});

console.log(`\n${passed} checks passed`);
