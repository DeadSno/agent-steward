// P2-11: валидация идентификатора модели до подстановки в командную строку.
// Модель приходит из tool-аргументов и попадает в PowerShell/скрипты, поэтому
// в ней не должно быть символов подстановки ($, `, ;, кавычки, пробелы и т.п.).
//
// Запуск: node test-model-validation.mjs (после npm run build).
import { strict as assert } from "node:assert";

const { validateModelId } = await import("../../dist/types.js");
const { validateModelReference, MODEL_FORMAT_EXAMPLES } = await import(
  "../../dist/core/task-name.js"
);

const valid = [
  "anthropic/claude-sonnet-4",
  "openai/gpt-5",
  "openai/gpt-5#high",
  "google/gemini-2.5-pro",
  "local/llama3.2:8b",
  "provider/model_name.v1-beta",
];
for (const model of valid) {
  assert.strictEqual(
    validateModelId(model),
    null,
    `валидная модель «${model}» должна приниматься`
  );
}

const invalid = [
  "bad;calc",
  "$(calc.exe)",
  "`calc.exe`",
  "bad model",
  "a/b#c#d",
  'a"b',
  "a'b",
  "a\nb",
  "a\rb",
  "модель/тест",
  "a/b#",
  "#high",
  "a/b|c",
  "a/b&calc",
];
for (const model of invalid) {
  const error = validateModelId(model);
  assert.ok(
    error,
    `невалидная модель ${JSON.stringify(model)} должна отвергаться`
  );
  assert.ok(
    error.includes(model),
    "текст ошибки содержит исходное значение модели"
  );
}

// Пустая строка/пробелы означают «модель не задана» — это не ошибка.
assert.strictEqual(validateModelId(""), null);
assert.strictEqual(validateModelId("   "), null);

// PL-74/PL-88: общая валидация формата provider/model. Префикс провайдера
// обязателен — без него OpenCode падает «Invalid model reference: ...».
for (const model of [
  "opencode/hy4-flash-free",
  "anthropic/claude-sonnet-4",
  "openai/gpt-5#high",
  "local/llama3.2:8b",
]) {
  assert.strictEqual(
    validateModelReference(model),
    null,
    `PL-74/PL-88: модель «${model}» с префиксом провайдера допустима`
  );
}
assert.strictEqual(validateModelReference(""), null, "пустая модель = default");
assert.strictEqual(validateModelReference("   "), null, "пробелы = default");

for (const model of ["hy4-flash-free", "mimo-v2.6-flash-free", "gpt-4o", "/model", "provider/"]) {
  const error = validateModelReference(model);
  assert.ok(error, `PL-74/PL-88: модель без префикса «${model}» отвергается`);
  assert.ok(error.includes("provider/model"), "сообщение объясняет формат");
  assert.ok(error.includes("opencode models"), "сообщение подсказывает доступные модели");
  assert.ok(
    MODEL_FORMAT_EXAMPLES.every((example) => error.includes(example)),
    "подсказка содержит примеры доступных моделей, включая opencode/hy4-flash-free"
  );
}
const unsafeReference = validateModelReference("bad;calc");
assert.ok(unsafeReference && unsafeReference.includes("bad;calc"), "PL-74/PL-88: небезопасные символы отвергаются");

// P2-11.T1.2: свободный текст уходит в .cmd только в base64 — payload из
// model/workspaceName/списка инструментов не должен появляться в командной строке.
const fs = await import("node:fs");
const os = await import("node:os");
const path = await import("node:path");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-model-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(
  tempRoot,
  "opencode",
  "windows-scheduler"
);

try {
  const { writeWrapperCmd, writePromptFile, ensureWrapper } = await import(
    "../../dist/core/ps-wrapper.js"
  );
  const promptFile = await writePromptFile("ModelGuard", "test");
  await ensureWrapper();

  const payloadModel = "m$(calc.exe)";
  const payloadWorkspace = "ws`$(calc.exe)%PATH%";
  const payloadTool = "read$(calc.exe)";
  const cmdFile = await writeWrapperCmd(
    "ModelGuard",
    "ModelGuard",
    promptFile,
    60,
    path.join(tempRoot, "lock"),
    tempRoot,
    undefined,
    undefined,
    undefined,
    payloadModel,
    undefined,
    undefined,
    payloadWorkspace,
    [payloadTool],
    []
  );
  const cmdText = fs.readFileSync(cmdFile, "utf8");

  assert.ok(!cmdText.includes("calc.exe"), "payload не попадает в .cmd");
  assert.ok(!cmdText.includes("%PATH%"), "%PATH% не попадает в .cmd");

  const decode = (flag) => {
    const match = cmdText.match(new RegExp(`${flag} "([^"]+)"`));
    assert.ok(match, `в .cmd есть ${flag}`);
    return Buffer.from(match[1], "base64").toString("utf8");
  };
  assert.strictEqual(decode("-ModelB64"), payloadModel);
  assert.strictEqual(decode("-WorkspaceNameB64"), payloadWorkspace);
  assert.strictEqual(decode("-AllowedToolsB64"), payloadTool);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

const { isLocalModelProvider, modelAvailabilityIssue } = await import(
  "../../dist/core/opencode-cli.js"
);

// ST-65.25: структурированный диагноз недоступной модели.
assert.strictEqual(isLocalModelProvider("ollama"), true);
assert.strictEqual(isLocalModelProvider(" LMStudio "), true);
assert.strictEqual(isLocalModelProvider("llamacpp"), true);
assert.strictEqual(isLocalModelProvider("vllm"), true);
assert.strictEqual(isLocalModelProvider("local"), true);
assert.strictEqual(isLocalModelProvider("opencode"), false);
assert.strictEqual(isLocalModelProvider("anthropic"), false);
assert.strictEqual(isLocalModelProvider(""), false);

const available = ["opencode/hy4-flash-free", "deepseek/deepseek-flash"];
assert.strictEqual(
  modelAvailabilityIssue("opencode/hy4-flash-free", available),
  null,
  "ST-65.25: доступная модель не даёт диагноза"
);
assert.strictEqual(
  modelAvailabilityIssue("ollama/qwen3-light:latest", []),
  null,
  "ST-65.25: пустой список моделей — fail-open"
);
assert.strictEqual(
  modelAvailabilityIssue("ollama", available, "npm test"),
  null,
  "ST-65.25: неверный формат проверяет PL-74/PL-88, не этот хелпер"
);

const localMissing = modelAvailabilityIssue("ollama/qwen3-light:latest", available, "npm test");
assert.ok(localMissing, "ST-65.25: отсутствующий локальный провайдер диагностируется");
assert.strictEqual(localMissing.code, "MODEL_PROVIDER_UNAVAILABLE");
assert.strictEqual(localMissing.provider, "ollama");
assert.strictEqual(localMissing.fallbackModel, "opencode/hy4-flash-free");
assert.strictEqual(localMissing.retryable, true);
assert.ok(localMissing.message.includes("ST-65.25"));
assert.ok(localMissing.message.includes("opencode/hy4-flash-free"));
assert.ok(localMissing.hint.includes("ollama"));
assert.ok(localMissing.hint.includes("npm test"), "Quality Gate сохраняется в подсказке");
assert.ok(localMissing.availableModels.includes("deepseek/deepseek-flash"));

const localModelMissing = modelAvailabilityIssue(
  "ollama/qwen3:32b",
  ["ollama/qwen3-light:latest", "opencode/hy4-flash-free"]
);
assert.ok(localModelMissing, "ST-65.25: модель отсутствует, но локальный провайдер есть");
assert.strictEqual(localModelMissing.code, "MODEL_UNAVAILABLE");
assert.strictEqual(localModelMissing.fallbackModel, "ollama/qwen3-light:latest");

const remoteMissing = modelAvailabilityIssue("deepseek/deepseek-v9", [
  "deepseek/deepseek-flash",
  "opencode/hy4-flash-free",
]);
assert.ok(remoteMissing, "ST-65.25: отсутствующая удалённая модель диагностируется");
assert.strictEqual(remoteMissing.code, "MODEL_UNAVAILABLE");
assert.strictEqual(remoteMissing.fallbackModel, "deepseek/deepseek-flash");
assert.ok(remoteMissing.message.includes("Модель сохранена"));

console.log(
  `ST-65.25: модель — ${localMissing.code}/${remoteMissing.code}, fallback ` +
    `${localMissing.fallbackModel}; локальные провайдеры и fail-open проверены.`
);

console.log(
  `Model validation: ${valid.length + invalid.length + 2} базовых проверок + PL-74/PL-88 (формат provider/model) и base64-обёртка пройдены.`
);
