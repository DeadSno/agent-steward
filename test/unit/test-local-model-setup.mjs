/**
 * ST-129.8: юнит-тесты установки локальной модели.
 * Запуск: node test/unit/test-local-model-setup.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const {
  DEFAULT_SETUP_MODEL,
  SETUP_ENV_HINTS,
  buildLocalModelSetupPlan,
  parseLocalModelSetupArgs,
  evaluateGpuOffload,
  formatSetupTable,
  formatSetupReport,
  runLocalModelSetup,
} = await import("../../dist/core/local-model-setup.js");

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

function response(body, ok = true, status = 200) {
  return { ok, status, json: async () => body };
}

check("план по умолчанию берёт mimo и рекомендованный ctx", () => {
  const plan = buildLocalModelSetupPlan();
  assert.equal(plan.model, DEFAULT_SETUP_MODEL);
  assert.equal(plan.ctx, 16384);
  assert.equal(plan.ctxSource, "profile");
  assert.equal(plan.pullCommands.length, 1);
  assert.deepEqual(plan.pullCommands[0].args, ["pull", "mimo-v2.6:9b"]);
  assert.equal(plan.createCommand, null);
  assert.deepEqual(plan.envHints, SETUP_ENV_HINTS);
  assert.ok(plan.envHints.some((hint) => hint.includes("OLLAMA_FLASH_ATTENTION")));
  assert.ok(plan.envHints.some((hint) => hint.includes("OLLAMA_KV_CACHE_TYPE")));
});

check("qwen3-light предупреждает о низком ctx", () => {
  const plan = buildLocalModelSetupPlan({ model: "qwen3-light:latest", ctx: 2048 });
  assert.equal(plan.ctx, 2048);
  assert.equal(plan.ctxSource, "cli");
  assert.ok(plan.warnings.some((warning) => warning.includes("qwen3-light")));
  assert.ok(plan.warnings.some((warning) => warning.includes("4096")));
});

check("ctx выше безопасного максимума предупреждает, но не блокирует план", () => {
  const plan = buildLocalModelSetupPlan({ model: "mimo-v2.6:9b", ctx: 32768 });
  assert.equal(plan.ctx, 32768);
  assert.ok(plan.warnings.some((warning) => warning.includes("безопасного максимума")));
});

check("HF-fallback и --skip-pull попадают в план", () => {
  const withFallback = buildLocalModelSetupPlan({
    model: "some-model:7b",
    fallbackModel: "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M",
  });
  assert.deepEqual(
    withFallback.pullCommands.map((command) => command.args),
    [
      ["pull", "some-model:7b"],
      ["pull", "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M"],
    ],
  );
  const skipped = buildLocalModelSetupPlan({ skipPull: true });
  assert.equal(skipped.pullCommands.length, 0);
});

check("ollama create получает Modelfile с num_ctx и не удаляет исходник", () => {
  const plan = buildLocalModelSetupPlan({
    model: "qwen3-light:latest",
    ctx: 4096,
    createName: "qwen3-light:4k",
    createFrom: "qwen3-light:latest",
  });
  assert.match(plan.modelfile, /^FROM qwen3-light:latest/m);
  assert.match(plan.modelfile, /PARAMETER num_ctx 4096/);
  assert.deepEqual(plan.createCommand.args, ["create", "qwen3-light:4k", "-f", "<modelfile>"]);
  assert.match(plan.createCommand.purpose, /не удаляется/);
});

check("parseLocalModelSetupArgs разбирает флаги и позиционную модель", () => {
  assert.deepEqual(parseLocalModelSetupArgs(["mimo-v2.6:9b", "--ctx", "8192", "--dry-run"]), {
    model: "mimo-v2.6:9b",
    ctx: 8192,
    dryRun: true,
    json: false,
  });
  const parsed = parseLocalModelSetupArgs([
    "--model",
    "qwen3-light",
    "--create",
    "qwen3-light:4k",
    "--from",
    "qwen3-light",
    "--fallback",
    "hf.co/x",
    "--base-url",
    "http://127.0.0.1:1234",
    "--json",
  ]);
  assert.equal(parsed.model, "qwen3-light");
  assert.equal(parsed.createName, "qwen3-light:4k");
  assert.equal(parsed.createFrom, "qwen3-light");
  assert.equal(parsed.fallbackModel, "hf.co/x");
  assert.equal(parsed.baseUrl, "http://127.0.0.1:1234");
  assert.equal(parsed.json, true);
});

check("GPU-offload считается по size/size_vram", () => {
  const full = evaluateGpuOffload({ size: 6_000, sizeVram: 6_000 });
  assert.equal(full.gpuPercent, 100);
  assert.equal(full.cpuOffloadBytes, 0);
  assert.equal(full.fullyOnGpu, true);

  const partial = evaluateGpuOffload({ size: 6_000, sizeVram: 3_000 });
  assert.equal(partial.gpuPercent, 50);
  assert.equal(partial.cpuOffloadBytes, 3_000);
  assert.equal(partial.fullyOnGpu, false);

  assert.equal(evaluateGpuOffload(null), null);
  assert.equal(evaluateGpuOffload({ size: 0, sizeVram: 0 }).gpuPercent, null);
});

const OLLAMA_OK = async (url) => {
  if (url.endsWith("/api/version")) return response({ version: "0.5.0" });
  if (url.endsWith("/api/tags")) return response({ models: [{ name: "mimo-v2.6:9b" }] });
  if (url.endsWith("/api/show")) return response({ parameters: "num_ctx 16384" });
  if (url.endsWith("/api/generate")) return response({ response: "ok" });
  if (url.endsWith("/api/ps")) {
    return response({ models: [{ name: "mimo-v2.6:9b", size: 6_000, size_vram: 6_000 }] });
  }
  return response({}, false, 404);
};

await checkAsync("успешный setup: версия, pull не нужен, ctx, генерация, 100% GPU", async () => {
  const calls = [];
  const report = await runLocalModelSetup(
    { model: "mimo-v2.6:9b", json: true },
    {
      fetchImpl: OLLAMA_OK,
      runCommand: async (command, args) => {
        calls.push([command, ...args]);
        return { code: 0, stdout: "", stderr: "" };
      },
      now: (() => {
        let value = 0;
        return () => (value += 15);
      })(),
    },
  );
  assert.equal(report.status, "ok");
  assert.equal(report.targetModel, "mimo-v2.6:9b");
  assert.equal(report.actualNumCtx, 16384);
  assert.equal(report.generation.ok, true);
  assert.equal(report.generation.durationMs, 15);
  assert.equal(report.gpu.fullyOnGpu, true);
  assert.equal(calls.length, 0, "pull не должен вызываться для установленной модели");
  const table = formatSetupTable(report);
  assert.match(table, /\| ollama \| ok \|/);
  assert.match(table, /\| GPU \| ok \|/);
  assert.match(formatSetupReport(report), /Env-подсказки/);
});

await checkAsync("pull с HF-fallback используется, если основная модель отсутствует", async () => {
  const commands = [];
  const fetchImpl = async (url) => {
    if (url.endsWith("/api/version")) return response({ version: "0.5.0" });
    if (url.endsWith("/api/tags")) return response({ models: [] });
    if (url.endsWith("/api/show")) return response({ parameters: "num_ctx 4096" });
    if (url.endsWith("/api/generate")) return response({ response: "ok" });
    if (url.endsWith("/api/ps")) {
      return response({ models: [{ name: "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M", size: 4_000, size_vram: 4_000 }] });
    }
    return response({}, false, 404);
  };
  const report = await runLocalModelSetup(
    { model: "some-model:7b", fallbackModel: "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M" },
    {
      fetchImpl,
      runCommand: async (command, args) => {
        commands.push([command, ...args]);
        return args[0] === "pull" && args[1] === "some-model:7b"
          ? { code: 1, stdout: "", stderr: "not found" }
          : { code: 0, stdout: "", stderr: "" };
      },
    },
  );
  assert.deepEqual(commands, [
    ["ollama", "pull", "some-model:7b"],
    ["ollama", "pull", "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M"],
  ]);
  assert.equal(report.targetModel, "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M");
  assert.equal(report.status, "warn");
  assert.ok(report.steps.some((step) => step.id === "pull" && step.status === "warn"));
  assert.ok(report.steps.some((step) => step.id === "pull" && step.status === "ok"));
});

await checkAsync("dry-run не ходит в сеть и не запускает команды", async () => {
  let touched = false;
  const report = await runLocalModelSetup(
    { model: "mimo-v2.6:9b", dryRun: true },
    {
      fetchImpl: async () => {
        touched = true;
        return response({});
      },
      runCommand: async () => {
        touched = true;
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  );
  assert.equal(touched, false);
  assert.equal(report.status, "dry_run");
  assert.ok(report.steps.some((step) => step.status === "skipped"));
});

await checkAsync("недоступная Ollama даёт error без падения", async () => {
  const report = await runLocalModelSetup(
    { model: "mimo-v2.6:9b" },
    {
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    },
  );
  assert.equal(report.status, "error");
  assert.match(report.steps[0].detail, /Ollama недоступна/);
});

await checkAsync("--create создаёт вариант и не вызывает удаление", async () => {
  const commands = [];
  const report = await runLocalModelSetup(
    {
      model: "qwen3-light:latest",
      ctx: 4096,
      createName: "qwen3-light:4k",
      createFrom: "qwen3-light:latest",
      skipPull: true,
    },
    {
      fetchImpl: async (url) => {
        if (url.endsWith("/api/version")) return response({ version: "0.5.0" });
        if (url.endsWith("/api/tags")) return response({ models: [{ name: "qwen3-light:latest" }] });
        if (url.endsWith("/api/show")) return response({ parameters: "num_ctx 4096" });
        if (url.endsWith("/api/generate")) return response({ response: "ok" });
        if (url.endsWith("/api/ps")) {
          return response({ models: [{ name: "qwen3-light:4k", size: 2_000, size_vram: 2_000 }] });
        }
        return response({}, false, 404);
      },
      runCommand: async (command, args) => {
        commands.push([command, ...args]);
        return { code: 0, stdout: "", stderr: "" };
      },
    },
  );
  assert.equal(report.targetModel, "qwen3-light:4k");
  assert.equal(commands[0][0], "ollama");
  assert.equal(commands[0][1], "create");
  assert.equal(commands[0][2], "qwen3-light:4k");
  assert.ok(commands[0][4].endsWith("Modelfile"));
  assert.ok(!commands.some((command) => command.includes("rm") || command.includes("delete")));
  assert.ok(report.steps.some((step) => step.id === "create" && step.status === "ok"));
});

console.log(`\n${passed} checks passed`);
