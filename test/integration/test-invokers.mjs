// P-3: контракт AgentInvoker, UsageParser, ToolPolicy и поля harness.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  HARNESS_VALUES, HARNESS_NAMES, resolveInvoker, OpencodeCliInvoker, DshHeadlessInvoker,
  AcpInvoker, CursorCliInvoker, ClaudeCodeInvoker, CodexInvoker, GeminiInvoker, opencodeBinaryIsV2,
  buildLimitedAgentConfigContent, LIMITED_OPENCODE_AGENT_NAME,
} from "../../dist/invokers/agent-invoker.js";
import {
  HARNESS_VALUES as PUBLIC_HARNESS_VALUES,
  resolveInvoker as publicResolveInvoker,
} from "../../dist/core-entry.js";
import {
  parseUsageFromText,
  parseCodexJsonlUsage,
  parseGeminiJsonUsage,
  parseOpencodeJsonlUsage,
  parseOpencodeExportUsage,
  stepFinishTokensInLine,
} from "../../dist/invokers/usage-parser.js";
import { ToolPolicy } from "../../dist/invokers/tool-policy.js";
import { scheduleTaskSchema, updateTaskSchema } from "../../dist/index.js";
import { buildBashWrapperScript } from "../../dist/core/wrappers/bash.js";
import { encodeRunnerAgentDefaults, RUNNER_BRIDGE_PATH } from "../../dist/core/runner.js";
import {
  buildHarnessCapabilityMatrix, formatHarnessMatrixMarkdown, parseHarnessVersion,
  assessHarnessConformance, probeHarnessConformance,
} from "../../dist/core/harness-matrix.js";
import { HARNESS_USAGE_MATRIX } from "../../dist/core/hybrid-usage.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
let checks = 0;
const check = (name, fn) => {
  try { fn(); checks++; }
  catch (err) { console.error(`FAIL ${name}: ${err.message}`); process.exitCode = 1; }
};
const checkAsync = async (name, fn) => {
  try { await fn(); checks++; }
  catch (err) { console.error(`FAIL ${name}: ${err.message}`); process.exitCode = 1; }
};

check("P-3.3/ST-131.1/ST-133.2/ST-122.4: семь инвокеров доступны и переключаются", () => {
  assert.deepEqual(HARNESS_NAMES.sort(), ["acp", "claude-code", "codex", "cursor-cli", "dsh-headless", "gemini", "opencode"]);
  assert.ok(resolveInvoker() instanceof OpencodeCliInvoker);
  assert.ok(resolveInvoker("dsh-headless") instanceof DshHeadlessInvoker);
  assert.ok(resolveInvoker("acp") instanceof AcpInvoker);
  assert.ok(resolveInvoker("cursor-cli") instanceof CursorCliInvoker);
  assert.ok(resolveInvoker("claude-code") instanceof ClaudeCodeInvoker);
  assert.ok(resolveInvoker("codex") instanceof CodexInvoker);
  assert.ok(resolveInvoker("gemini") instanceof GeminiInvoker);
  assert.ok(resolveInvoker("unknown") instanceof OpencodeCliInvoker);
});

check("P-3.1/P-3.2: buildCommand opencode совместим со старой командой", () => {
  // QA-HYB-3: env:{} обязателен — без него на Windows-хосте с реальным PATH
  // резолвер находит настоящий bin/opencode.exe, и голое имя здесь не гарантировано.
  const cmd = new OpencodeCliInvoker().buildCommand({ model: "opencode/hy4-flash-free", prompt: "hi", env: {} });
  assert.deepEqual(cmd.args, ["run", "--auto", "--model", "opencode/hy4-flash-free", "--", "hi"]);
  assert.equal(cmd.commandPath, "opencode");
});

check("P-3.2: env-переопределение AGENT_COMMAND_PATH/AGENT_ARGS", () => {
  const cmd = new OpencodeCliInvoker().buildCommand({
    prompt: "hi",
    env: { AGENT_COMMAND_PATH: "dsh", AGENT_ARGS: "--headless run" },
  });
  assert.equal(cmd.commandPath, "dsh");
  assert.deepEqual(cmd.args, ["--headless", "run", "--", "hi"]);
  assert.deepEqual(cmd.env, { AGENT_COMMAND_PATH: "dsh", AGENT_ARGS: "--headless run" });
});

// QA-HYB-3: Windows-резолв настоящего opencode.exe (V2 в приоритете — бинарь V1
// отклоняет V2-конфиг репозитория с permissions error) и семантика override без
// AGENT_ARGS (harness-префикс не теряется в локальном spawn).
check("QA-HYB-3: opencode резолвит bin/opencode.exe (V2 > прямой > V1), override без AGENT_ARGS сохраняет префикс", () => {
  const invoker = new OpencodeCliInvoker();
  // Override без AGENT_ARGS: spawn сохраняет префикс (раньше оставался только prompt).
  const overridden = invoker.buildCommand({ prompt: "hi", env: { AGENT_COMMAND_PATH: "/custom/opencode" } });
  assert.deepEqual(overridden.args.slice(0, 2), ["run", "--auto"]);
  assert.equal(overridden.env.AGENT_ARGS, "run --auto");
  // Явный пустой AGENT_ARGS — намеренная голая команда, префикс не выдумываем.
  const bare = invoker.buildCommand({ prompt: "hi", env: { AGENT_COMMAND_PATH: "/custom/opencode", AGENT_ARGS: "" } });
  assert.deepEqual(bare.args, ["--", "hi"]);
  // Та же семантика у остальных override-инвокеров.
  assert.deepEqual(
    new ClaudeCodeInvoker().buildCommand({ prompt: "x", env: { AGENT_COMMAND_PATH: "/fake/claude" } }).args.slice(0, 3),
    ["-p", "--output-format", "json"],
  );
  assert.deepEqual(
    new CodexInvoker().buildCommand({ prompt: "x", env: { AGENT_COMMAND_PATH: "/fake/codex" } }).args.slice(0, 2),
    ["exec", "--json"],
  );
  assert.deepEqual(
    new GeminiInvoker().buildCommand({ prompt: "x", env: { AGENT_COMMAND_PATH: "/fake/gemini" } }).args.slice(0, 2),
    ["--output-format", "json"],
  );
  // Пустой env (контракт harness-matrix): голое имя, резолвер не выдумывает путь.
  assert.equal(invoker.buildCommand({ prompt: "hi", env: {} }).commandPath, "opencode");
  if (process.platform !== "win32") return;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "qa-hyb3-opencode-shim-"));
  try {
    const mkExe = (...segments) => {
      const file = path.join(...segments);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
      return file;
    };
    // V2+V1 в одной раскладке → побеждает V2 (@opencode/cli).
    const both = path.join(base, "both");
    const bothV2 = mkExe(both, "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    mkExe(both, "node_modules", "opencode-ai", "bin", "opencode.exe");
    assert.equal(invoker.buildCommand({ prompt: "hi", env: { PATH: both } }).commandPath, bothV2);
    // Только V1 → откат к opencode-ai/bin.
    const v1Only = path.join(base, "v1-only");
    const v1Exe = mkExe(v1Only, "node_modules", "opencode-ai", "bin", "opencode.exe");
    assert.equal(invoker.buildCommand({ prompt: "hi", env: { PATH: v1Only } }).commandPath, v1Exe);
    // Прямой opencode.exe в каталоге PATH.
    const direct = path.join(base, "direct");
    const directExe = mkExe(direct, "opencode.exe");
    assert.equal(invoker.buildCommand({ prompt: "hi", env: { PATH: direct } }).commandPath, directExe);
    // Ключ "Path" вместо "PATH" (plain-object spread на Windows).
    const pathCase = path.join(base, "path-case");
    const pathCaseV2 = mkExe(pathCase, "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    assert.equal(invoker.buildCommand({ prompt: "hi", env: { Path: pathCase } }).commandPath, pathCaseV2);
    // Раскладка node_modules/.bin → ../@opencode/cli/bin.
    const dotbinRoot = path.join(base, "dotbin");
    const dotbinV2 = mkExe(dotbinRoot, "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    const dotbinDir = path.join(dotbinRoot, "node_modules", ".bin");
    fs.mkdirSync(dotbinDir, { recursive: true });
    assert.equal(invoker.buildCommand({ prompt: "hi", env: { PATH: dotbinDir } }).commandPath, dotbinV2);
    // Приоритет V2 глобальный: V2 в позднем каталоге бьёт V1 в раннем.
    const earlyV1 = path.join(base, "early-v1");
    mkExe(earlyV1, "node_modules", "opencode-ai", "bin", "opencode.exe");
    const lateV2 = path.join(base, "late-v2");
    const lateV2Exe = mkExe(lateV2, "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    assert.equal(
      invoker.buildCommand({ prompt: "hi", env: { PATH: earlyV1 + path.delimiter + lateV2 } }).commandPath,
      lateV2Exe,
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// QA-HYB-4: V2 `opencode run --auto` без --standalone молча виснет на
// background-service хоста (физическая проба 12.12.2026: >90 с, ноль байт,
// с --standalone — OK за 17 с). Инвокер добавляет --standalone только для
// настоящего V2-бинаря (@opencode/cli); явный env побеждает автоопределение,
// явный AGENT_ARGS уважается как есть.
check("QA-HYB-4: V2-бинарь получает run --standalone --auto, V1/голое имя — нет; env AGENT_OPENCODE_STANDALONE форсит", () => {
  const invoker = new OpencodeCliInvoker();
  assert.equal(opencodeBinaryIsV2("C:\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe"), true);
  assert.equal(opencodeBinaryIsV2("C:/npm/node_modules/opencode-ai/bin/opencode.exe"), false);
  assert.equal(opencodeBinaryIsV2("opencode"), false);
  const v2Override = "C:/npm/node_modules/@opencode/cli/bin/opencode.exe";
  // Override на V2 без AGENT_ARGS: standalone в args И в env.AGENT_ARGS.
  const v2 = invoker.buildCommand({ prompt: "hi", env: { AGENT_COMMAND_PATH: v2Override } });
  assert.deepEqual(v2.args.slice(0, 3), ["run", "--standalone", "--auto"]);
  assert.equal(v2.env.AGENT_ARGS, "run --standalone --auto");
  // Override на посторонний бинарь: прежний префикс без standalone.
  const other = invoker.buildCommand({ prompt: "hi", env: { AGENT_COMMAND_PATH: "/custom/opencode" } });
  assert.deepEqual(other.args.slice(0, 2), ["run", "--auto"]);
  assert.ok(!other.args.includes("--standalone"));
  // Явный AGENT_ARGS уважается дословно даже для V2.
  const explicit = invoker.buildCommand({ prompt: "hi", env: { AGENT_COMMAND_PATH: v2Override, AGENT_ARGS: "run --auto" } });
  assert.deepEqual(explicit.args.slice(0, 2), ["run", "--auto"]);
  assert.ok(!explicit.args.includes("--standalone"));
  // Env-форс: =1 включает standalone даже для голого имени; =0 выключает для V2.
  const forced = invoker.buildCommand({ prompt: "hi", env: { AGENT_OPENCODE_STANDALONE: "1" } });
  assert.deepEqual(forced.args.slice(0, 3), ["run", "--standalone", "--auto"]);
  const unforced = invoker.buildCommand({ prompt: "hi", env: { AGENT_COMMAND_PATH: v2Override, AGENT_OPENCODE_STANDALONE: "0" } });
  assert.ok(!unforced.args.includes("--standalone"));
  assert.equal(unforced.env.AGENT_ARGS, "run --auto");
  if (process.platform !== "win32") return;
  // PATH-резолв: V2-раскладка → standalone; только V1 → без него.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "qa-hyb4-opencode-"));
  try {
    const mkExe = (...segments) => {
      const file = path.join(...segments);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
      return file;
    };
    const v2Root = path.join(base, "v2");
    mkExe(v2Root, "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    assert.deepEqual(
      invoker.buildCommand({ prompt: "hi", env: { PATH: v2Root } }).args.slice(0, 3),
      ["run", "--standalone", "--auto"],
    );
    const v1Root = path.join(base, "v1");
    mkExe(v1Root, "node_modules", "opencode-ai", "bin", "opencode.exe");
    const v1Args = invoker.buildCommand({ prompt: "hi", env: { PATH: v1Root } }).args;
    assert.deepEqual(v1Args.slice(0, 2), ["run", "--auto"]);
    assert.ok(!v1Args.includes("--standalone"));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// QA-HYB-13: jsonOutput добавляет `--format json` только opencode-инвокеру
// и только когда AGENT_ARGS не задан явно; usage тогда идёт из step_finish.
check("QA-HYB-13: buildCommand jsonOutput — --format json для opencode, явный AGENT_ARGS дословно, чужие харнессы без изменений", () => {
  const invoker = new OpencodeCliInvoker();
  const v2Override = "C:/npm/node_modules/@opencode/cli/bin/opencode.exe";
  const json = invoker.buildCommand({ prompt: "hi", jsonOutput: true, env: { AGENT_COMMAND_PATH: v2Override } });
  assert.deepEqual(json.args.slice(0, 5), ["run", "--standalone", "--auto", "--format", "json"]);
  assert.equal(json.env.AGENT_ARGS, "run --standalone --auto --format json");
  // Без jsonOutput префикс прежний (текстовый режим по умолчанию).
  const plain = invoker.buildCommand({ prompt: "hi", env: { AGENT_COMMAND_PATH: v2Override } });
  assert.ok(!plain.args.includes("--format"));
  // Явный AGENT_ARGS побеждает jsonOutput: --format json не подмешивается.
  const explicit = invoker.buildCommand({
    prompt: "hi",
    jsonOutput: true,
    env: { AGENT_COMMAND_PATH: v2Override, AGENT_ARGS: "run --auto" },
  });
  assert.deepEqual(explicit.args.slice(0, 2), ["run", "--auto"]);
  assert.ok(!explicit.args.includes("--format"));
  // Прочие харнессы опцию игнорируют.
  const claude = resolveInvoker("claude-code").buildCommand({ prompt: "hi", jsonOutput: true, env: {} });
  assert.ok(!claude.args.includes("--format"));
});

check("P-3.2: оба wrapper'а параметризованы, дефолт сохранён", () => {
  const ps = read("src/core/ps-wrapper.ts");
  const bash = read("src/core/wrappers/bash.ts");
  assert.match(ps, /AGENT_COMMAND_PATH/);
  assert.match(ps, /@\("run", "--auto"\)/);
  assert.match(bash, /AGENT_COMMAND_PATH=/);
  assert.match(bash, /read -r -a ARG_ARRAY/);
  assert.match(bash, /ARG_ARRAY=\( "\$\{HARNESS_ARGS\[@\]\}" \)/);
  assert.ok(!bash.includes("exec opencode run --auto"));
});

check("P-3.3: не-opencode инвокеры собирают свои команды", () => {
  assert.deepEqual(new DshHeadlessInvoker().buildCommand().args, ["--headless", "run"]);
  assert.deepEqual(new AcpInvoker().buildCommand().args, ["run", "--stdio"]);
  assert.deepEqual(new CursorCliInvoker().buildCommand().args, ["agent", "--print"]);
});

check("P-3.1: единый источник правды HARNESS_VALUES и публичный контракт ./core", () => {
  assert.deepEqual([...HARNESS_VALUES].sort(), [...HARNESS_NAMES].sort());
  assert.deepEqual([...PUBLIC_HARNESS_VALUES], [...HARNESS_VALUES]);
  assert.ok(publicResolveInvoker("acp") instanceof AcpInvoker);
  // Схемы задач принимают ровно те значения, что объявляет контракт.
  const base = { name: "P3", schedule: "0 9 * * *", prompt: "test", triggerType: "cron" };
  for (const harness of HARNESS_VALUES) {
    assert.equal(scheduleTaskSchema.parse({ ...base, harness }).harness, harness);
    assert.equal(updateTaskSchema.parse({ name: "P3", harness }).harness, harness);
  }
});

check("P-3.1: UsageParser разбирает токены и стоимость", () => {
  const usage = parseUsageFromText("input tokens: 1,200\noutput tokens: 300\ncost $0.0042");
  assert.deepEqual(usage, { inputTokens: 1200, outputTokens: 300, totalTokens: 1500, costUsd: 0.0042 });
  assert.equal(parseUsageFromText(""), null);
});

// ST-131.3: JSON-ответ Claude Code (--output-format json) — поля usage/total_cost_usd.
check("ST-131.3: UsageParser разбирает JSON Claude Code", () => {
  const json = JSON.stringify({
    type: "result", subtype: "success", is_error: false, result: "OK131",
    usage: { input_tokens: 13683, output_tokens: 225 }, total_cost_usd: 0.059232,
  });
  assert.deepEqual(parseUsageFromText(json), {
    inputTokens: 13683, outputTokens: 225, totalTokens: 13908, costUsd: 0.059232,
  });
  // Не-JSON и битый JSON не должны падать и не должны давать ложный usage.
  assert.equal(parseUsageFromText("{broken"), null);
  assert.equal(parseUsageFromText('{"type":"result","usage":{}}'), null);
});

// ST-133.2: JSONL-поток Codex (--json): usage берётся из последнего turn.completed.
check("ST-133.2: UsageParser разбирает Codex JSONL (turn.completed)", () => {
  const jsonl = [
    JSON.stringify({ type: "thread.started", thread_id: "01a26001-f256-7372-bcf0-11d2d16abcb3" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "pong" } }),
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 11603, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 4, reasoning_output_tokens: 0 },
    }),
  ].join("\n");
  const expected = { inputTokens: 11603, outputTokens: 4, totalTokens: 11607, costUsd: null };
  assert.deepEqual(parseCodexJsonlUsage(jsonl), expected);
  assert.deepEqual(parseUsageFromText(jsonl), expected);
  assert.equal(parseCodexJsonlUsage("not jsonl at all"), null);
  assert.equal(parseCodexJsonlUsage(""), null);
});

// ST-122.4: JSON Gemini CLI (--output-format json): usage в stats.models.*.tokens.
check("ST-122.4: UsageParser разбирает Gemini JSON (stats.models.tokens)", () => {
  const json = JSON.stringify({
    response: "ok",
    stats: { models: { "gemini-2.5-flash": { tokens: { prompt: 8965, candidates: 10, cached: 0, thoughts: 30 } } } },
  });
  const expected = { inputTokens: 8965, outputTokens: 10, totalTokens: 8975, costUsd: null };
  assert.deepEqual(parseGeminiJsonUsage(json), expected);
  assert.deepEqual(parseUsageFromText(json), expected);
  // Несколько моделей суммируются.
  const multi = JSON.stringify({
    response: "ok",
    stats: {
      models: {
        a: { tokens: { prompt: 100, candidates: 5 } },
        b: { tokens: { prompt: 50, candidates: 7 } },
      },
    },
  });
  assert.deepEqual(parseGeminiJsonUsage(multi), { inputTokens: 150, outputTokens: 12, totalTokens: 162, costUsd: null });
  assert.equal(parseGeminiJsonUsage("not json"), null);
  assert.equal(parseGeminiJsonUsage(""), null);
  assert.equal(parseGeminiJsonUsage('{"response":"ok","stats":{}}'), null);
});

// QA-HYB-13: JSONL opencode (--format json): usage суммируется по всем
// step_finish; tokensIn включает cache.read/write, tokensOut — reasoning.
check("QA-HYB-13: UsageParser разбирает opencode JSONL (step_finish tokens+cost)", () => {
  const step = (tokens, cost) =>
    JSON.stringify({
      type: "step_finish",
      part: { type: "step-finish", tokens, ...(cost === undefined ? {} : { cost }) },
    });
  const jsonl = [
    JSON.stringify({ type: "step_start", part: { type: "step-start" } }),
    JSON.stringify({ type: "text", part: { type: "text", text: "OK" } }),
    step({ input: 1, output: 161, reasoning: 0, cache: { read: 1025, write: 0 } }, 0),
    step({ input: 10, output: 5, reasoning: 2, cache: { read: 100, write: 3 } }, 0.002),
  ].join("\n");
  // HYB-0.2 modeled: cacheReadTokens = 1025 + 100 (только read, write — свежий input).
  const expected = { inputTokens: 1139, outputTokens: 168, totalTokens: 1307, costUsd: 0.002, cacheReadTokens: 1125 };
  assert.deepEqual(parseOpencodeJsonlUsage(jsonl), expected);
  assert.deepEqual(parseUsageFromText(jsonl), expected);
  // Шаг без cost: токены есть, цены нет — costUsd null (не выдуманный 0).
  assert.deepEqual(parseOpencodeJsonlUsage(step({ input: 5, output: 7, reasoning: 0, cache: { read: 0, write: 0 } })), {
    inputTokens: 5,
    outputTokens: 7,
    totalTokens: 12,
    costUsd: null,
    cacheReadTokens: 0,
  });
  assert.equal(parseOpencodeJsonlUsage("not jsonl at all"), null);
  assert.equal(parseOpencodeJsonlUsage(""), null);
  assert.equal(parseOpencodeJsonlUsage("> build · qwen3-light:latest\nOK"), null);
});

// TI-9: построчный счётчик токенов step_finish для бюджетного abort'а инвокера —
// та же арифметика, что у суммарного парсера QA-HYB-13.
check("TI-9: stepFinishTokensInLine считает только step_finish одной строкой", () => {
  const step = (tokens) => JSON.stringify({ type: "step_finish", part: { type: "step-finish", tokens } });
  // HYB-0.2: cache.read (100) в бюджет не входит — только свежие токены.
  assert.equal(stepFinishTokensInLine(step({ input: 10, output: 5, reasoning: 2, cache: { read: 100, write: 3 } })), 20);
  assert.equal(stepFinishTokensInLine(step({ input: 30000, output: 1000 })), 31000);
  assert.equal(stepFinishTokensInLine(JSON.stringify({ type: "step_start", part: { type: "step-start" } })), 0);
  assert.equal(stepFinishTokensInLine(JSON.stringify({ type: "step_finish", part: { type: "other", tokens: { input: 9 } } })), 0);
  assert.equal(stepFinishTokensInLine("not json"), 0);
  assert.equal(stepFinishTokensInLine(""), 0);
});

// QA-HYB-14: session export opencode (V2): usage берётся из агрегатов info
// (как в физической пробе 13.12.2026), иначе суммируется по assistant-сообщениям.
check("QA-HYB-14: UsageParser разбирает opencode session export (info-агрегаты и messages fallback)", () => {
  const infoFixture = JSON.stringify({
    info: {
      id: "ses_probe",
      cost: 0,
      tokens: { input: 30, output: 471, reasoning: 0, cache: { read: 1461, write: 0 } },
    },
    messages: [{ type: "assistant", cost: 99, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }],
  });
  assert.deepEqual(parseOpencodeExportUsage(infoFixture), {
    inputTokens: 1491,
    outputTokens: 471,
    totalTokens: 1962,
    costUsd: 0,
  });
  // Префикс лога до JSON допустим: парсинг стартует с первого '{'.
  assert.deepEqual(parseOpencodeExportUsage("noise line\n" + infoFixture), {
    inputTokens: 1491,
    outputTokens: 471,
    totalTokens: 1962,
    costUsd: 0,
  });
  const messagesFixture = JSON.stringify({
    messages: [
      { type: "user", tokens: { input: 999, output: 999, reasoning: 0, cache: { read: 0, write: 0 } } },
      { type: "assistant", cost: 0, tokens: { input: 2, output: 581, reasoning: 0, cache: { read: 0, write: 0 } } },
      { role: "assistant", cost: 0, tokens: { input: 1, output: 100, reasoning: 0, cache: { read: 10, write: 0 } } },
    ],
  });
  assert.deepEqual(parseOpencodeExportUsage(messagesFixture), {
    inputTokens: 13,
    outputTokens: 681,
    totalTokens: 694,
    costUsd: 0,
  });
  assert.equal(parseOpencodeExportUsage("not json at all"), null);
  assert.equal(parseOpencodeExportUsage(""), null);
  assert.equal(
    parseOpencodeExportUsage(JSON.stringify({ info: { tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } } })),
    null,
  );
});

check("P-3.1: ToolPolicy.toHarnessConfig() сериализуем и полон", () => {
  const policy = ToolPolicy.forHarness("opencode");
  const config = policy.toHarnessConfig();
  assert.equal(config.allowedTools.length, 13);
  assert.equal(config.deniedTools.length, 0);
  assert.equal(JSON.parse(JSON.stringify(config)).harness, "opencode");
  const cursor = ToolPolicy.forHarness("cursor-cli").toHarnessConfig();
  assert.ok(cursor.allowedTools.includes("get_run"));
  assert.ok(cursor.deniedTools.includes("run_task_now"));
  assert.equal(cursor.allowedTools.length + cursor.deniedTools.length, 13);
  // ST-131.3: permissions-паритет claude-code с cursor-cli (restricted-профиль).
  const claude = ToolPolicy.forHarness("claude-code").toHarnessConfig();
  assert.equal(claude.harness, "claude-code");
  assert.equal(claude.profile, "restricted");
  assert.deepEqual(claude.allowedTools, [...cursor.allowedTools].sort());
  assert.equal(claude.allowedTools.length + claude.deniedTools.length, 13);
  assert.ok(claude.deniedTools.includes("run_task_now"));
  assert.ok(ToolPolicy.forHarness("claude-code").isAllowed("dry_run"));
  assert.ok(!ToolPolicy.forHarness("claude-code").isAllowed("run_task_now"));
  // ST-133.2: permissions-паритет codex с cursor-cli (restricted-профиль).
  const codex = ToolPolicy.forHarness("codex").toHarnessConfig();
  assert.equal(codex.harness, "codex");
  assert.equal(codex.profile, "restricted");
  assert.deepEqual(codex.allowedTools, [...cursor.allowedTools].sort());
  assert.equal(codex.allowedTools.length + codex.deniedTools.length, 13);
  assert.ok(codex.deniedTools.includes("run_task_now"));
  assert.ok(ToolPolicy.forHarness("codex").isAllowed("dry_run"));
  assert.ok(!ToolPolicy.forHarness("codex").isAllowed("run_task_now"));
  // ST-122.4: permissions-паритет gemini с cursor-cli (restricted-профиль).
  const gemini = ToolPolicy.forHarness("gemini").toHarnessConfig();
  assert.equal(gemini.harness, "gemini");
  assert.equal(gemini.profile, "restricted");
  assert.deepEqual(gemini.allowedTools, [...cursor.allowedTools].sort());
  assert.equal(gemini.allowedTools.length + gemini.deniedTools.length, 13);
  assert.ok(gemini.deniedTools.includes("run_task_now"));
  assert.ok(ToolPolicy.forHarness("gemini").isAllowed("dry_run"));
  assert.ok(!ToolPolicy.forHarness("gemini").isAllowed("run_task_now"));
});

check("P-3.4: поле harness принимается схемами и обратно совместимо", () => {
  const base = { name: "P3", schedule: "0 9 * * *", prompt: "test", triggerType: "cron" };
  assert.equal(scheduleTaskSchema.parse({ ...base, harness: "acp" }).harness, "acp");
  assert.equal(scheduleTaskSchema.parse(base).harness, undefined);
  assert.equal(updateTaskSchema.parse({ name: "P3", harness: "dsh-headless" }).harness, "dsh-headless");
  assert.throws(() => scheduleTaskSchema.parse({ ...base, harness: "bogus" }));
});

check("P-3.4: harness сохраняется в definition и импорте", () => {
  const tt = read("src/task-transfer.ts");
  assert.match(tt, /harness\?: HarnessName/);
  assert.match(tt, /HARNESS_VALUES/);
});

check("P-3.2: harness доходит до definition и обёрток", () => {
  const idx = read("src/index.ts");
  assert.match(idx, /\.\.\.\(harness \? \{ harness \} : \{\}\)/);
  assert.match(idx, /input\.harness \?\? previous\.harness/);
  assert.match(idx, /harnessDefaults/);
  const ps = read("src/core/ps-wrapper.ts");
  assert.match(ps, /HarnessCommandB64/);
  assert.match(ps, /HarnessArgsBaked/);
  const bash = read("src/core/wrappers/bash.ts");
  assert.match(bash, /HARNESS_COMMAND_PATH/);
  assert.match(bash, /HARNESS_ARGS/);
});

check("P-3.2: не-opencode харнесс запекает только префикс команды", () => {
  const cmd = resolveInvoker("dsh-headless").buildCommand({ env: {} });
  assert.equal(cmd.commandPath, "dsh");
  assert.deepEqual(cmd.args, ["--headless", "run"]);
  assert.ok(!cmd.args.some((arg) => arg === "--model" || arg === "--"));
});

check("P-3.2: runner.ts подключён к AgentInvoker.invoke", () => {
  const src = read("src/invokers/agent-invoker.ts");
  assert.match(src, /resolveRunner\(options\.runner\)/);
  assert.match(src, /\.runner\.execute\(/);
});

check("P-3.3: смена харнесса меняет обёртку без правки ядра", () => {
  const base = {
    sanitizedName: "p33-contract",
    taskName: "P3.3 contract",
    promptFile: "/tmp/p33-contract.prompt",
    timeoutSeconds: 60,
    lockFile: "/tmp/p33-contract.lock",
  };
  const scriptFor = (harness) => {
    const built = resolveInvoker(harness).buildCommand({ env: {} });
    return buildBashWrapperScript({
      ...base,
      ...(harness === "opencode"
        ? {}
        : { harnessDefaults: { commandPath: built.commandPath, args: built.args } }),
    });
  };
  const opencode = scriptFor("opencode");
  const dsh = scriptFor("dsh-headless");
  const cursor = scriptFor("cursor-cli");
  // Исходный харнесс остаётся буквально прежним.
  assert.match(opencode, /HARNESS_COMMAND_PATH=''/);
  // ST-63.11: запечённые дефолты — массив argv, а не joined-строка.
  assert.match(opencode, /HARNESS_ARGS=\('run' '--auto'\)/);
  assert.match(opencode, /AGENT_COMMAND_PATH="\$\{AGENT_COMMAND_PATH:-opencode\}"/);
  assert.match(opencode, /read -r -a ARG_ARRAY/);
  // Другой харнесс подставляется только через публичный контракт инвокера.
  assert.match(dsh, /HARNESS_COMMAND_PATH='dsh'/);
  assert.match(dsh, /HARNESS_ARGS=\('--headless' 'run'\)/);
  assert.match(cursor, /HARNESS_COMMAND_PATH='cursor'/);
  assert.match(cursor, /HARNESS_ARGS=\('agent' '--print'\)/);
  assert.ok(!dsh.includes("HARNESS_COMMAND_PATH='opencode'"));
  assert.ok(!dsh.includes("--model") || !dsh.includes("HARNESS_ARGS='--model"));
});

check("ST-63.11: аргументы с пробелами не разбиваются обёртками", () => {
  const spaced = "/opt/My Agent/runners/runner-run.js";
  const token = "eyJydW5uZXIiOnsia2luZCI6ImRvY2tlciJ9fQ==";
  const defaults = { commandPath: "/usr/local/bin/node", args: [spaced, token] };
  const bash = buildBashWrapperScript({
    sanitizedName: "st63-args",
    taskName: "ST63R args",
    promptFile: "/tmp/st63-args.prompt",
    timeoutSeconds: 60,
    lockFile: "/tmp/st63-args.lock",
    harnessDefaults: defaults,
  });
  // Массив argv: путь с пробелом остаётся одним элементом.
  assert.ok(bash.includes(`HARNESS_ARGS=('${spaced}' '${token}')`), "bash HARNESS_ARGS должен быть массивом");
  assert.ok(bash.includes('"${ARG_ARRAY[@]}"'), "exec должен передавать массив как argv");
  assert.ok(!bash.includes("$AGENT_ARGS --"), "нельзя оставлять unquoted $AGENT_ARGS в exec");
  const ps = read("src/core/ps-wrapper.ts");
  assert.ok(
    ps.includes("JSON.stringify(harnessDefaults.args.map((arg) => String(arg)))"),
    "PowerShell-генератор должен кодировать JSON-массив",
  );
  assert.ok(ps.includes("$decodedArgs = ConvertFrom-B64Text $HarnessArgsB64 | ConvertFrom-Json"));
  assert.ok(ps.includes("$opencodeArgs = @($HarnessArgsBaked)"));
  // Реальный encodeRunnerAgentDefaults тоже даёт путь с пробелом в этом чек-ауте.
  const encoded = encodeRunnerAgentDefaults({
    runner: { kind: "docker", image: "node:20" },
    harness: { commandPath: "opencode", args: ["run", "--auto"] },
  });
  assert.equal(encoded.args[0], RUNNER_BRIDGE_PATH);
  assert.match(encoded.args[1], /^[A-Za-z0-9+/=]+$/, "токен не содержит пробелов");
});

await checkAsync("P-3.2: invoke_execution через local runner", async () => {
  const result = await new OpencodeCliInvoker().invoke({
    env: { AGENT_COMMAND_PATH: process.execPath, AGENT_ARGS: "--version" },
    runner: { kind: "local" },
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /^v\d+\.\d+\.\d+/);
});

// ST-65.45: дочерний агент не должен наследовать OPENCODE_SESSION_ID
// интерактивной сессии, иначе opencode/dsh/acp продолжат её контекст.
await checkAsync("ST-65.45: invoke удаляет session-scoped env перед spawn", async () => {
  const probe = path.join(os.tmpdir(), `st65-45-env-${process.pid}.mjs`);
  fs.writeFileSync(probe, 'process.stdout.write(String(process.env.OPENCODE_SESSION_ID ?? "MISSING"));');
  const previous = process.env.OPENCODE_SESSION_ID;
  process.env.OPENCODE_SESSION_ID = "ses_parentsession1234567890";
  try {
    const result = await new DshHeadlessInvoker().invoke({
      env: { AGENT_COMMAND_PATH: process.execPath, AGENT_ARGS: probe },
      runner: { kind: "local" },
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "MISSING");
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_SESSION_ID;
    else process.env.OPENCODE_SESSION_ID = previous;
    fs.rmSync(probe, { force: true });
  }
});

// ST-131.1: контракт Claude Code — prompt позиционный (без `--`), reuse = --resume,
// last = --continue, префикс -p/--output-format json/--permission-mode bypassPermissions.
check("ST-131.1: ClaudeCodeInvoker.buildCommand соответствует probe-контракту", () => {
  const invoker = new ClaudeCodeInvoker();
  const base = invoker.buildCommand({ prompt: "Reply OK", env: {} });
  assert.equal(base.commandPath, "claude");
  assert.deepEqual(base.args, ["-p", "--output-format", "json", "--permission-mode", "bypassPermissions", "Reply OK"]);
  assert.ok(!base.args.includes("--"), "prompt не должен идти после --");
  const withModel = invoker.buildCommand({ prompt: "hi", model: "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M", env: {} });
  assert.deepEqual(withModel.args.slice(5), ["--model", "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M", "hi"]);
  const reuse = invoker.buildCommand({ prompt: "hi", sessionMode: "reuse", sessionId: "abc-123", env: {} });
  assert.deepEqual(reuse.args.slice(5), ["--resume", "abc-123", "hi"]);
  assert.ok(!reuse.args.includes("--session"), "claude не принимает --session");
  const last = invoker.buildCommand({ prompt: "hi", sessionMode: "last", env: {} });
  assert.deepEqual(last.args.slice(5), ["--continue", "hi"]);
  // env-override: AGENT_ARGS токены идут перед claude-аргументами.
  const override = invoker.buildCommand({
    prompt: "hi",
    env: { AGENT_COMMAND_PATH: "/fake/claude", AGENT_ARGS: "--print" },
  });
  assert.equal(override.commandPath, "/fake/claude");
  assert.deepEqual(override.args, ["--print", "hi"]);
  assert.equal(override.env.AGENT_ARGS, "--print");
  // Windows npm-раскладка: в PATH только шимы — резолвим настоящий bin/claude.exe.
  if (process.platform === "win32") {
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "st131-claude-shim-"));
    const exeDir = path.join(shimDir, "node_modules", "@anthropic-ai", "claude-code", "bin");
    fs.mkdirSync(exeDir, { recursive: true });
    const fakeExe = path.join(exeDir, "claude.exe");
    fs.writeFileSync(fakeExe, "");
    const resolved = invoker.buildCommand({ prompt: "hi", env: { PATH: shimDir } });
    assert.equal(resolved.commandPath, fakeExe);
    // WAVE-3d pt2 P3: plain-object spread несёт ключ "Path", не "PATH" — резолвер
    // обязан находить бинарь по резервному регистру (иначе ENOENT на Windows).
    const resolvedPathCase = invoker.buildCommand({ prompt: "hi", env: { Path: shimDir } });
    assert.equal(resolvedPathCase.commandPath, fakeExe);
    fs.rmSync(shimDir, { recursive: true, force: true });
  }
});

// ST-133.2: контракт Codex — exec неинтерактивно, prompt позиционный (без `--`),
// reuse = resume <id>, last = resume --last, --json JSONL + bypass approvals.
check("ST-133.2: CodexInvoker.buildCommand соответствует probe-контракту", () => {
  const invoker = new CodexInvoker();
  const base = invoker.buildCommand({ prompt: "Reply OK", env: {} });
  assert.equal(base.commandPath, "codex");
  assert.deepEqual(base.args, ["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "Reply OK"]);
  assert.ok(!base.args.includes("--"), "prompt позиционный, без --");
  const withModel = invoker.buildCommand({ prompt: "hi", model: "mimo-v2.6:9b", env: {} });
  assert.deepEqual(withModel.args.slice(3), ["--model", "mimo-v2.6:9b", "hi"]);
  // oss-режим: явная модель обязательна (без неё codex тянет gpt-oss:20b, смоук ST-133.3).
  const oss = invoker.buildCommand({ prompt: "hi", model: "mimo-v2.6:9b", oss: true, localProvider: "ollama", env: {} });
  const ossIdx = oss.args.indexOf("--oss");
  assert.ok(ossIdx >= 0 && oss.args[ossIdx + 1] === "--local-provider" && oss.args[ossIdx + 2] === "ollama");
  const ossEnv = invoker.buildCommand({ prompt: "hi", model: "mimo-v2.6:9b", env: { AGENT_CODEX_LOCAL_PROVIDER: "ollama" } });
  assert.ok(ossEnv.args.includes("--oss") && ossEnv.args.includes("ollama"));
  // WAVE-3c pt2 fail-closed: локальный режим без явной модели отклоняется
  // до построения команды (иначе codex тянет gpt-oss:20b по умолчанию).
  assert.throws(
    () => invoker.buildCommand({ prompt: "hi", oss: true, env: {} }),
    /явную модель/,
    "oss без модели должен падать fail-closed",
  );
  assert.throws(
    () => invoker.buildCommand({ prompt: "hi", env: { AGENT_CODEX_LOCAL_PROVIDER: "ollama" } }),
    /gpt-oss:20b/,
    "env-oss без модели должен падать fail-closed",
  );
  // cloud-режим без модели по-прежнему допустим (модель хоста по умолчанию).
  const cloudNoModel = invoker.buildCommand({ prompt: "hi", env: {} });
  assert.ok(!cloudNoModel.args.includes("--oss") && !cloudNoModel.args.includes("--model"));
  const reuse = invoker.buildCommand({ prompt: "hi", sessionMode: "reuse", sessionId: "abc-123", env: {} });
  assert.deepEqual(reuse.args.slice(3), ["resume", "abc-123", "hi"]);
  const last = invoker.buildCommand({ prompt: "hi", sessionMode: "last", env: {} });
  assert.deepEqual(last.args.slice(3), ["resume", "--last", "hi"]);
  // env-override: AGENT_ARGS токены идут перед аргументами команды.
  const override = invoker.buildCommand({
    prompt: "hi",
    env: { AGENT_COMMAND_PATH: "/fake/codex", AGENT_ARGS: "--print" },
  });
  assert.equal(override.commandPath, "/fake/codex");
  assert.deepEqual(override.args, ["--print", "hi"]);
  assert.equal(override.env.AGENT_ARGS, "--print");
  // Windows npm-раскладка: резолвим настоящий codex.exe из @openai/codex-win32-x64.
  if (process.platform === "win32") {
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "st133-codex-shim-"));
    const exeDir = path.join(shimDir, "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin");
    fs.mkdirSync(exeDir, { recursive: true });
    const fakeExe = path.join(exeDir, "codex.exe");
    fs.writeFileSync(fakeExe, "");
    const resolved = invoker.buildCommand({ prompt: "hi", env: { PATH: shimDir } });
    assert.equal(resolved.commandPath, fakeExe);
    fs.rmSync(shimDir, { recursive: true, force: true });
  }
});

// ST-122.4: контракт Gemini CLI — prompt как значение -p (без --), reuse = --resume <id>,
// last = --resume latest, --output-format json + --approval-mode yolo (unattended).
check("ST-122.4: GeminiInvoker.buildCommand соответствует headless-контракту CLI", () => {
  const invoker = new GeminiInvoker();
  const base = invoker.buildCommand({ prompt: "Reply OK", env: {} });
  assert.equal(base.commandPath, "gemini");
  assert.deepEqual(base.args, ["--output-format", "json", "--approval-mode", "yolo", "-p", "Reply OK"]);
  assert.ok(!base.args.includes("--"), "prompt идёт значением -p, без --");
  const withModel = invoker.buildCommand({ prompt: "hi", model: "gemini-2.5-flash", env: {} });
  assert.deepEqual(withModel.args.slice(4), ["--model", "gemini-2.5-flash", "-p", "hi"]);
  const reuse = invoker.buildCommand({ prompt: "hi", sessionMode: "reuse", sessionId: "abc-123", env: {} });
  assert.deepEqual(reuse.args.slice(4), ["--resume", "abc-123", "-p", "hi"]);
  const last = invoker.buildCommand({ prompt: "hi", sessionMode: "last", env: {} });
  assert.deepEqual(last.args.slice(4), ["--resume", "latest", "-p", "hi"]);
  // env-override: AGENT_ARGS токены идут перед аргументами команды.
  const override = invoker.buildCommand({
    prompt: "hi",
    env: { AGENT_COMMAND_PATH: "/fake/gemini", AGENT_ARGS: "--print" },
  });
  assert.equal(override.commandPath, "/fake/gemini");
  assert.deepEqual(override.args, ["--print", "-p", "hi"]);
  assert.equal(override.env.AGENT_ARGS, "--print");
  // Windows npm-раскладка (проверено живой установкой 0.73.0): настоящий вход —
  // bundle/gemini.js, запуск через node; .cmd-шим spawn(shell:false) не тянет.
  if (process.platform === "win32") {
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "st1224-gemini-shim-"));
    const bundleDir = path.join(shimDir, "node_modules", "@google", "gemini-cli", "bundle");
    fs.mkdirSync(bundleDir, { recursive: true });
    const fakeBundle = path.join(bundleDir, "gemini.js");
    fs.writeFileSync(fakeBundle, "// fake bundle for resolver test\n");
    const resolved = invoker.buildCommand({ prompt: "hi", env: { PATH: shimDir } });
    assert.equal(resolved.commandPath, "node");
    assert.equal(resolved.args[0], fakeBundle);
    assert.deepEqual(resolved.args.slice(1), ["--output-format", "json", "--approval-mode", "yolo", "-p", "hi"]);
    fs.rmSync(shimDir, { recursive: true, force: true });
  }
});

// ST-131.3: timeout/kill в invoke — долгий дочерний процесс прерывается за бюджет,
// результат timedOut + exitCode 124 (паритет с wrapper/ST-128.2).
await checkAsync("ST-131.3: invoke timeoutMs убивает зависший процесс (124)", async () => {
  const probe = path.join(os.tmpdir(), `st131-timeout-${process.pid}.mjs`);
  fs.writeFileSync(probe, "setTimeout(() => {}, 30000);");
  try {
    const started = Date.now();
    const result = await new ClaudeCodeInvoker().invoke({
      prompt: "hang",
      env: { AGENT_COMMAND_PATH: process.execPath, AGENT_ARGS: probe },
      runner: { kind: "local" },
      timeoutMs: 300,
    });
    const elapsed = Date.now() - started;
    assert.equal(result.timedOut, true, JSON.stringify(result));
    assert.equal(result.exitCode, 124);
    assert.ok(elapsed < 10000, `timeout сработал поздно: ${elapsed}ms`);
  } finally {
    fs.rmSync(probe, { force: true });
  }
});

// ST-131.3: fake claude (JSON в stdout, как живой probe) — invoke + usage-парсер сквозняком.
await checkAsync("ST-131.3: invoke fake-claude JSON разбирается UsageParser", async () => {
  const probe = path.join(os.tmpdir(), `st131-fake-claude-${process.pid}.mjs`);
  fs.writeFileSync(
    probe,
    'process.stdout.write(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"OK131",' +
      'usage:{input_tokens:13683,output_tokens:225},total_cost_usd:0.059232}));',
  );
  try {
    const result = await new ClaudeCodeInvoker().invoke({
      prompt: "Reply with exactly: OK131",
      env: { AGENT_COMMAND_PATH: process.execPath, AGENT_ARGS: probe },
      runner: { kind: "local" },
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(parseUsageFromText(result.stdout), {
      inputTokens: 13683, outputTokens: 225, totalTokens: 13908, costUsd: 0.059232,
    });
  } finally {
    fs.rmSync(probe, { force: true });
  }
});

// WAVE-3g pt1 (P2): BaseInvoker обязан закрывать stdin дочернего процесса сразу после
// spawn — CLI, читающие stdin до EOF (opencode run), иначе висят до timeout (live probe:
// pipe-open = тайм-аут 25с, stdin-ended = pong за 1.7с). Fake-команда читает stdin до EOF.
await checkAsync("WAVE-3g pt1: invoke закрывает stdin — команда, читающая до EOF, завершается", async () => {
  const probe = path.join(os.tmpdir(), `wave3g-stdin-${process.pid}.mjs`);
  fs.writeFileSync(
    probe,
    'let d="";process.stdin.on("data",(c)=>{d+=c;});process.stdin.on("end",()=>process.stdout.write(`pong:${d.length}`));',
  );
  try {
    const result = await new OpencodeCliInvoker().invoke({
      prompt: "Reply with exactly: pong",
      env: { AGENT_COMMAND_PATH: process.execPath, AGENT_ARGS: probe },
      runner: { kind: "local" },
      timeoutMs: 15000,
    });
    assert.equal(result.timedOut, undefined, `stdin не закрыт, команда зависла: ${JSON.stringify(result)}`);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, "pong:0");
  } finally {
    fs.rmSync(probe, { force: true });
  }
});

// QA-HYB-11: петля невалидных tool-call аргументов у локальной модели не
// должна сжигать весь timeoutMs. Fake-цикл: маркер каждые 50 мс бесконечно.
// С лимитом 3 — ранний abort; без лимита тот же цикл упирается в timeoutMs.
await checkAsync("QA-HYB-11: invoke абортит петлю невалидных tool-call по лимиту, а не по timeout", async () => {
  const probe = path.join(os.tmpdir(), `qahyb11-loop-${process.pid}.mjs`);
  fs.writeFileSync(
    probe,
    `setInterval(() => { console.error('llama-server returned invalid tool call arguments for "shell": unexpected end of JSON input'); }, 50);`,
  );
  try {
    const started = Date.now();
    const aborted = await new OpencodeCliInvoker().invoke({
      prompt: "loop",
      env: { AGENT_COMMAND_PATH: process.execPath, AGENT_ARGS: probe },
      runner: { kind: "local" },
      timeoutMs: 30000,
      invalidToolCallAbortLimit: 3,
    });
    const abortedElapsed = Date.now() - started;
    assert.equal(aborted.abortedOnInvalidToolCall, true, `нет abort-флага: ${JSON.stringify(aborted)}`);
    assert.equal(aborted.timedOut, undefined, "abort не должен маскироваться под timeout");
    assert.ok(abortedElapsed < 15000, `abort сработал поздно: ${abortedElapsed} мс`);
    assert.match(aborted.stderr, /invalid tool call arguments/);

    const plain = await new OpencodeCliInvoker().invoke({
      prompt: "loop",
      env: { AGENT_COMMAND_PATH: process.execPath, AGENT_ARGS: probe },
      runner: { kind: "local" },
      timeoutMs: 1200,
      invalidToolCallAbortLimit: 0,
    });
    assert.equal(plain.timedOut, true, "лимит выключен явно (0) — цикл обязан упереться в timeoutMs");
    assert.equal(plain.abortedOnInvalidToolCall, undefined);
  } finally {
    fs.rmSync(probe, { force: true });
  }
});

// CR-10: петля одинаковых валидных tool-call'ов (проба L2: mimo повторял
// ⚙ execute …tools.exec_command({cmd:"pwd; ls -la"}) десятки раз, аргументы
// валидны — QA-HYB-11 не срабатывает). Fake-цикл: та же строка каждые 50 мс.
// С лимитом 5 — ранний abort; без лимита тот же цикл упирается в timeoutMs.
await checkAsync("CR-10: invoke абортит петлю одинаковых tool-call по лимиту, а не по timeout", async () => {
  const probe = path.join(os.tmpdir(), `cr10-loop-${process.pid}.mjs`);
  const line = `⚙ execute {"code":"const r = await tools.exec_command({cmd:\\"pwd; ls -la\\"}); text(r.output);"}`;
  fs.writeFileSync(probe, `setInterval(() => { console.log(${JSON.stringify(line)}); }, 50);`);
  try {
    const started = Date.now();
    const aborted = await new OpencodeCliInvoker().invoke({
      prompt: "loop",
      env: { AGENT_COMMAND_PATH: process.execPath, AGENT_ARGS: probe },
      runner: { kind: "local" },
      timeoutMs: 30000,
      identicalToolCallAbortLimit: 5,
    });
    const abortedElapsed = Date.now() - started;
    assert.equal(
      aborted.abortedOnIdenticalToolCallLoop,
      true,
      `нет abort-флага: ${JSON.stringify(aborted)}`,
    );
    assert.equal(aborted.timedOut, undefined, "abort не должен маскироваться под timeout");
    assert.ok(abortedElapsed < 15000, `abort сработал поздно: ${abortedElapsed} мс`);

    const plain = await new OpencodeCliInvoker().invoke({
      prompt: "loop",
      env: { AGENT_COMMAND_PATH: process.execPath, AGENT_ARGS: probe },
      runner: { kind: "local" },
      timeoutMs: 1200,
      // CR-18: без явного 0 теперь работает дефолт 5 — явное отключение
      // сохраняет исходную проверку «цикл упирается в timeoutMs».
      identicalToolCallAbortLimit: 0,
    });
    assert.equal(plain.timedOut, true, "без лимита цикл обязан упереться в timeoutMs");
    assert.equal(plain.abortedOnIdenticalToolCallLoop, undefined);
  } finally {
    fs.rmSync(probe, { force: true });
  }
});

// CR-18: дефолтный loop-guard без явной опции + standalone-сигнатура ✱.
// Проба CRREV2-L1-17B (2026-12-14): 1.7B 28 раз повторяла
// `✱ Grep "TODO|FIXME" in src · 0 matches` и сжигала полный timeout —
// детектор не видел ✱-маркера и лимит был opt-in без вызывающих.
await checkAsync("CR-18: invoke без опции абортит ✱-петлю по дефолтному лимиту", async () => {
  const probe = path.join(os.tmpdir(), `cr18-loop-${process.pid}.mjs`);
  const line = `✱ Grep "TODO|FIXME" in src · 0 matches`;
  fs.writeFileSync(probe, `setInterval(() => { console.log(${JSON.stringify(line)}); }, 50);`);
  try {
    const started = Date.now();
    const aborted = await new OpencodeCliInvoker().invoke({
      prompt: "loop",
      env: { AGENT_COMMAND_PATH: process.execPath, AGENT_ARGS: probe },
      runner: { kind: "local" },
      timeoutMs: 30000,
    });
    const elapsed = Date.now() - started;
    assert.equal(
      aborted.abortedOnIdenticalToolCallLoop,
      true,
      `нет abort-флага по дефолту/✱-сигнатуре: ${JSON.stringify(aborted)}`,
    );
    assert.equal(aborted.timedOut, undefined, "abort не должен маскироваться под timeout");
    assert.ok(elapsed < 15000, `abort сработал поздно: ${elapsed} мс`);
  } finally {
    fs.rmSync(probe, { force: true });
  }
});

// TI-9: бюджет токенов по step_finish событиям stdout. Fake-поток строк по
// 31000 токенов каждые 50 мс: с бюджетом 100000 — abort на 4-й строке (~200 мс);
// недолет (2 строки, exit 0) завершается штатно без флага; без бюджета тот же
// поток упирается в timeoutMs.
await checkAsync("TI-9: invoke абортит запуск по бюджету токенов, недолет не абортит", async () => {
  const bigLine = JSON.stringify({
    type: "step_finish",
    part: { type: "step-finish", tokens: { input: 30000, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } } },
  });
  const overflowProbe = path.join(os.tmpdir(), `ti9-overflow-${process.pid}.mjs`);
  const underProbe = path.join(os.tmpdir(), `ti9-under-${process.pid}.mjs`);
  fs.writeFileSync(overflowProbe, `setInterval(() => { console.log(${JSON.stringify(bigLine)}); }, 50);`);
  fs.writeFileSync(
    underProbe,
    `console.log(${JSON.stringify(bigLine)}); console.log(${JSON.stringify(bigLine)}); setTimeout(() => process.exit(0), 300);`,
  );
  try {
    const started = Date.now();
    const aborted = await new OpencodeCliInvoker().invoke({
      prompt: "loop",
      env: { AGENT_COMMAND_PATH: process.execPath, AGENT_ARGS: overflowProbe },
      runner: { kind: "local" },
      timeoutMs: 30000,
      tokenBudgetAbortLimit: 100000,
    });
    const abortedElapsed = Date.now() - started;
    assert.equal(aborted.abortedOnTokenBudget, true, `нет abort-флага: ${JSON.stringify(aborted)}`);
    assert.equal(aborted.timedOut, undefined, "abort не должен маскироваться под timeout");
    assert.ok(
      (aborted.tokenBudgetTokensUsed ?? 0) >= 100000,
      `used=${aborted.tokenBudgetTokensUsed} обязан быть ≥ бюджета`,
    );
    assert.ok(abortedElapsed < 15000, `abort сработал поздно: ${abortedElapsed} мс`);

    const under = await new OpencodeCliInvoker().invoke({
      prompt: "short",
      env: { AGENT_COMMAND_PATH: process.execPath, AGENT_ARGS: underProbe },
      runner: { kind: "local" },
      timeoutMs: 30000,
      tokenBudgetAbortLimit: 100000,
    });
    assert.equal(under.exitCode, 0, `недолет не должен абортиться: ${JSON.stringify(under)}`);
    assert.equal(under.abortedOnTokenBudget, undefined);

    const plain = await new OpencodeCliInvoker().invoke({
      prompt: "loop",
      env: { AGENT_COMMAND_PATH: process.execPath, AGENT_ARGS: overflowProbe },
      runner: { kind: "local" },
      timeoutMs: 1200,
    });
    assert.equal(plain.timedOut, true, "без лимита поток обязан упереться в timeoutMs");
    assert.equal(plain.abortedOnTokenBudget, undefined);
  } finally {
    fs.rmSync(overflowProbe, { force: true });
    fs.rmSync(underProbe, { force: true });
  }
});

// TI-10: ограниченный агент opencode (steps + allowlist инструментов) —
// префикс --agent до "--", OPENCODE_CONFIG_CONTENT мёржится, fail-open на
// непарсибельном конфиге, явный AGENT_ARGS уважается, прочие харнессы игнорят.
check("TI-10: buildLimitedAgentConfigContent — steps/tools, сохранение ключей, null-кейсы", () => {
  assert.equal(buildLimitedAgentConfigContent(undefined, 0, undefined), null);
  assert.equal(buildLimitedAgentConfigContent(undefined, undefined, []), null);
  assert.equal(buildLimitedAgentConfigContent("[]", 8, undefined), null);
  assert.equal(buildLimitedAgentConfigContent("{broken", 8, undefined), null);
  assert.equal(buildLimitedAgentConfigContent('{"agent":"nope"}', 8, undefined), null);
  const fresh = JSON.parse(buildLimitedAgentConfigContent(undefined, 8, ["read", "write"]));
  assert.equal(fresh.agent[LIMITED_OPENCODE_AGENT_NAME].steps, 8);
  assert.equal(fresh.agent[LIMITED_OPENCODE_AGENT_NAME].tools.read, true);
  assert.equal(fresh.agent[LIMITED_OPENCODE_AGENT_NAME].tools.write, true);
  assert.equal(fresh.agent[LIMITED_OPENCODE_AGENT_NAME].tools.bash, false);
  assert.equal(fresh.agent[LIMITED_OPENCODE_AGENT_NAME].tools.task, false);
  const merged = JSON.parse(
    buildLimitedAgentConfigContent('{"theme":"x","agent":{"other":{"steps":3}}}', undefined, ["glob"]),
  );
  assert.equal(merged.theme, "x");
  assert.equal(merged.agent.other.steps, 3);
  assert.equal(merged.agent[LIMITED_OPENCODE_AGENT_NAME].steps, undefined);
  assert.equal(merged.agent[LIMITED_OPENCODE_AGENT_NAME].tools.glob, true);
});

check("TI-10: OpencodeCliInvoker ставит --agent и OPENCODE_CONFIG_CONTENT; fail-open и явный AGENT_ARGS", () => {
  const invoker = new OpencodeCliInvoker();
  const limited = invoker.buildCommand({
    prompt: "hi",
    env: {},
    agentStepsLimit: 8,
    agentToolAllowlist: ["read", "glob", "grep", "write", "edit"],
  });
  const agentIdx = limited.args.indexOf("--agent");
  assert.ok(agentIdx >= 0, JSON.stringify(limited.args));
  assert.equal(limited.args[agentIdx + 1], LIMITED_OPENCODE_AGENT_NAME);
  assert.ok(agentIdx < limited.args.indexOf("--"), JSON.stringify(limited.args));
  const cfg = JSON.parse(limited.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(cfg.agent[LIMITED_OPENCODE_AGENT_NAME].steps, 8);
  assert.equal(cfg.agent[LIMITED_OPENCODE_AGENT_NAME].tools.edit, true);
  assert.equal(cfg.agent[LIMITED_OPENCODE_AGENT_NAME].tools.bash, false);

  const broken = invoker.buildCommand({
    prompt: "hi",
    env: { OPENCODE_CONFIG_CONTENT: "{broken" },
    agentStepsLimit: 8,
  });
  assert.ok(!broken.args.includes("--agent"), JSON.stringify(broken.args));
  assert.equal(broken.env.OPENCODE_CONFIG_CONTENT, undefined);

  const explicit = invoker.buildCommand({
    prompt: "hi",
    env: { AGENT_COMMAND_PATH: "/fake/oc", AGENT_ARGS: "run --auto" },
    agentStepsLimit: 8,
    agentToolAllowlist: ["read"],
  });
  assert.ok(!explicit.args.includes("--agent"), JSON.stringify(explicit.args));
  assert.equal(explicit.env.OPENCODE_CONFIG_CONTENT, undefined);

  const overridePrefix = invoker.buildCommand({
    prompt: "hi",
    env: { AGENT_COMMAND_PATH: "/fake/oc" },
    agentStepsLimit: 5,
  });
  assert.ok(overridePrefix.args.includes("--agent"), JSON.stringify(overridePrefix.args));
  assert.ok(overridePrefix.env.AGENT_ARGS.includes(`--agent ${LIMITED_OPENCODE_AGENT_NAME}`), overridePrefix.env.AGENT_ARGS);
  assert.ok(overridePrefix.env.OPENCODE_CONFIG_CONTENT);

  const claude = new ClaudeCodeInvoker().buildCommand({
    prompt: "x",
    env: {},
    agentStepsLimit: 8,
    agentToolAllowlist: ["read"],
  });
  assert.ok(!claude.args.includes("--agent"), JSON.stringify(claude.args));
  assert.equal(claude.env.OPENCODE_CONFIG_CONTENT, undefined);
});

// HYB-3.7: матрица возможностей харнессов обязана выводиться ИЗ реестра —
// binary/headlessArgs из resolveInvoker().buildCommand(), usage/cost из
// HARNESS_USAGE_MATRIX (HYB-0.3); дрейф реестра ломает матрицу, а не наоборот.
check("HYB-3.7: матрица = реестр (binary/headless из buildCommand, usage из HYB-0.3)", () => {
  const rows = buildHarnessCapabilityMatrix();
  assert.deepEqual(rows.map((row) => row.harness), [...HARNESS_VALUES]);
  for (const row of rows) {
    const built = resolveInvoker(row.harness).buildCommand({ env: {} });
    assert.equal(row.binary, built.commandPath, row.harness);
    assert.deepEqual(row.headlessArgs, built.args, row.harness);
    const usage = HARNESS_USAGE_MATRIX.find((entry) => entry.harness === row.harness);
    assert.ok(usage, `usage-строка реестра для ${row.harness}`);
    assert.equal(row.usageTokens, usage.tokens, row.harness);
    assert.equal(row.usageCost, usage.cost, row.harness);
    assert.equal(row.binaryVersion, null, row.harness);
    assert.equal(row.conformance, "unprobed", row.harness);
  }
});

check("HYB-3.7: parseHarnessVersion + assessHarnessConformance (пиннинг dsh 0.1.x)", () => {
  assert.equal(parseHarnessVersion("claude-code 2.1.337"), "2.1.337");
  assert.equal(parseHarnessVersion("codex-cli 0.175.0"), "0.175.0");
  assert.equal(parseHarnessVersion("gemini 0.73.0\nmore"), "0.73.0");
  assert.equal(parseHarnessVersion("version unknown"), null);
  assert.equal(assessHarnessConformance("dsh-headless", "0.1.9", true), "compatible");
  assert.equal(assessHarnessConformance("dsh-headless", "0.1.9", false), "known-incompatible");
  assert.equal(assessHarnessConformance("dsh-headless", "0.2.0", true), "known-incompatible");
  assert.equal(assessHarnessConformance("dsh-headless", "0.10.0", true), "known-incompatible");
  assert.equal(assessHarnessConformance("dsh-headless", null, true), "known-incompatible");
  assert.equal(assessHarnessConformance("claude-code", "2.1.337", null), "compatible");
  assert.equal(assessHarnessConformance("codex", null, null), "unverified");
});

check("HYB-3.7: markdown-таблица полна (все харнессы, дата)", () => {
  const markdown = formatHarnessMatrixMarkdown(buildHarnessCapabilityMatrix(), "2026-12-12");
  assert.ok(markdown.includes("2026-12-12"));
  for (const harness of HARNESS_VALUES) assert.ok(markdown.includes(`| ${harness} |`), harness);
});

await checkAsync("HYB-3.7: conformance-probe на fake-бинах каждого харнесса", async () => {
  const fakes = [];
  const makeFakeBin = (versionText, helpText) => {
    const script = path.join(os.tmpdir(), `hyb37-fake-${process.pid}-${fakes.length}.mjs`);
    fs.writeFileSync(
      script,
      `const a = process.argv.slice(2); process.stdout.write(a.includes("--help") ? ${JSON.stringify(helpText)} : ${JSON.stringify(versionText)});`,
    );
    fakes.push(script);
    return script;
  };
  try {
    const cases = [
      ["claude-code", "claude-code 2.1.337", "", "compatible", "2.1.337"],
      ["codex", "codex-cli 0.175.0", "", "compatible", "0.175.0"],
      ["gemini", "0.73.0", "", "compatible", "0.73.0"],
      ["opencode", "1.2.3", "", "compatible", "1.2.3"],
      ["dsh-headless", "dsh 0.1.9", "usage: dsh --headless run <prompt>", "compatible", "0.1.9"],
      ["dsh-headless", "dsh 0.2.0", "usage: dsh --headless run <prompt>", "known-incompatible", "0.2.0"],
      ["dsh-headless", "dsh 0.1.9", "usage: dsh run <prompt>", "known-incompatible", "0.1.9"],
    ];
    for (const [harness, versionText, helpText, verdict, version] of cases) {
      const result = probeHarnessConformance(harness, {
        binary: process.execPath,
        argvPrefix: [makeFakeBin(versionText, helpText)],
      });
      assert.equal(result.verdict, verdict, `${harness} (${versionText})`);
      assert.equal(result.version, version, `${harness} (${versionText})`);
    }
    const missing = probeHarnessConformance("dsh-headless", { binary: "definitely-absent-harness-bin-37xyz" });
    assert.equal(missing.verdict, "missing");
    assert.equal(missing.version, null);
  } finally {
    for (const script of fakes) fs.rmSync(script, { force: true });
  }
});

console.log(`test-invokers: ${checks} checks passed`);
