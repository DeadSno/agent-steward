/**
 * ST-129.1: юнит-тесты классификации прогресса локального инференса.
 * Запуск: node test/unit/test-local-progress.mjs (после npm run build).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const {
  isLocalModelRef,
  stripProviderPrefix,
  modelNamesMatch,
  parseOllamaPs,
  findRunningModel,
  resolveLocalProgressPolicy,
  classifyLocalProgress,
  formatLocalProgressReason,
  parseStallFallbackModels,
  planStallModelRetry,
  hasCompactionOpenerTail,
  compactionOpenerStallTicksRequired,
  countInvalidToolCallMarkers,
  hasInvalidToolCallLoop,
  hasIdenticalToolCallLoop,
  maxIdenticalToolCallRepeat,
  LOCAL_PROGRESS_DEFAULTS,
} = await import("../../dist/core/local-progress.js");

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

// --- распознавание локальных моделей -------------------------------------
check("локальные провайдеры распознаются", () => {
  for (const model of ["ollama/mimo-v2.6:9b", "lmstudio/qwen", "local/qwen3", "llamacpp/foo", "vllm/bar"]) {
    assert.equal(isLocalModelRef(model), true, model);
  }
});

check("облачные провайдеры не считаются локальными", () => {
  for (const model of ["anthropic/claude-sonnet-4", "openai/gpt-5", "opencode/big-pickle", undefined, null, ""]) {
    assert.equal(isLocalModelRef(model), false, String(model));
  }
});

check("префикс провайдера снимается", () => {
  assert.equal(stripProviderPrefix("ollama/mimo-v2.6:9b"), "mimo-v2.6:9b");
  assert.equal(stripProviderPrefix("mimo-v2.6:9b"), "mimo-v2.6:9b");
});

check("ST-141.1: реестровое имя hf.co не теряет первый сегмент", () => {
  assert.equal(
    stripProviderPrefix("ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M"),
    "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M",
  );
  assert.equal(
    stripProviderPrefix("hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M"),
    "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M",
  );
});

check("имена моделей сравниваются с учётом :latest", () => {
  assert.equal(modelNamesMatch("ollama/mimo-v2.6:9b", "mimo-v2.6:9b"), true);
  assert.equal(modelNamesMatch("ollama/qwen3", "qwen3:latest"), true);
  assert.equal(modelNamesMatch("ollama/qwen3:4b", "qwen3:8b"), false);
});

check("ST-141.1: ollama/-префикс матчится с hf.co-именем и наоборот", () => {
  const hf = "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M";
  assert.equal(modelNamesMatch(`ollama/${hf}`, hf), true);
  assert.equal(modelNamesMatch(hf, hf), true);
  assert.equal(modelNamesMatch(hf, "hf.co/Qwen/Qwen3-1.7B-GGUF:Q8_0"), false);
  assert.equal(modelNamesMatch("ollama/qwen3:4b", "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M"), false);
});

// --- разбор /api/ps -------------------------------------------------------
const PS_BODY = JSON.stringify({
  models: [
    {
      name: "mimo-v2.6:9b",
      model: "mimo-v2.6:9b",
      size: 5749111519,
      size_vram: 5749111519,
      expires_at: "2026-12-04T14:58:15.2278699+03:00",
      context_length: 16384,
    },
  ],
});

check("parseOllamaPs разбирает строку и object", () => {
  const fromString = parseOllamaPs(PS_BODY);
  const fromObject = parseOllamaPs(JSON.parse(PS_BODY));
  assert.equal(fromString.length, 1);
  assert.equal(fromObject.length, 1);
  assert.equal(fromString[0].name, "mimo-v2.6:9b");
  assert.equal(fromString[0].sizeVram, 5749111519);
  assert.equal(fromString[0].contextLength, 16384);
});

check("parseOllamaPs не бросает на мусоре", () => {
  assert.deepEqual(parseOllamaPs("not json"), []);
  assert.deepEqual(parseOllamaPs(null), []);
  assert.deepEqual(parseOllamaPs({}), []);
  assert.deepEqual(parseOllamaPs({ models: "nope" }), []);
});

check("findRunningModel находит модель по конфигу", () => {
  const models = parseOllamaPs(PS_BODY);
  assert.equal(findRunningModel(models, "ollama/mimo-v2.6:9b")?.name, "mimo-v2.6:9b");
  assert.equal(findRunningModel(models, "ollama/qwen3:4b"), undefined);
});

// --- политика -------------------------------------------------------------
check("политика по умолчанию консервативна", () => {
  const policy = resolveLocalProgressPolicy({}, "ollama/mimo-v2.6:9b");
  assert.equal(policy.local, true);
  assert.equal(policy.stallSec, 180);
  assert.equal(policy.coldStartSec, 180);
  assert.equal(policy.firstTokenSec, 120);
  assert.equal(policy.ollamaBaseUrl, "http://127.0.0.1:11434");
});

check("env-оверрайды применяются и зажимаются снизу", () => {
  const policy = resolveLocalProgressPolicy(
    {
      AGENT_STEWARD_PROGRESS_STALL_SEC: "600",
      AGENT_STEWARD_PROGRESS_COLD_START_SEC: "5",
      AGENT_STEWARD_PROGRESS_FIRST_TOKEN_SEC: "10",
      AGENT_STEWARD_OLLAMA_URL: "http://localhost:11434/",
    },
    "ollama/mimo",
  );
  assert.equal(policy.stallSec, 600);
  assert.equal(policy.coldStartSec, 30);
  assert.equal(policy.firstTokenSec, 30);
  assert.equal(policy.ollamaBaseUrl, "http://localhost:11434");
});

// --- классификация --------------------------------------------------------
const base = {
  startedAtMs: 0,
  lastActivityAtMs: null,
  modelLoadedAtMs: null,
  modelPresent: false,
  sizeVram: 0,
  nowMs: 0,
};
const policy = resolveLocalProgressPolicy({}, "ollama/mimo-v2.6:9b");

check("не локальная модель → not_local", () => {
  const verdict = classifyLocalProgress("anthropic/claude", base, policy);
  assert.equal(verdict.phase, "not_local");
  assert.equal(verdict.stalled, false);
});

check("холодная загрузка в пределах grace → loading", () => {
  const verdict = classifyLocalProgress("ollama/mimo", { ...base, nowMs: 60_000 }, policy);
  assert.equal(verdict.phase, "loading");
  assert.equal(verdict.stalled, false);
});

check("модель так и не появилась → stalled после cold grace", () => {
  const verdict = classifyLocalProgress("ollama/mimo", { ...base, nowMs: 181_000 }, policy);
  assert.equal(verdict.phase, "stalled");
  assert.equal(verdict.stalled, true);
});

check("модель загружена, но первый токен не пришёл → waiting_first_token", () => {
  const verdict = classifyLocalProgress(
    "ollama/mimo",
    { ...base, modelPresent: true, sizeVram: 1_000, modelLoadedAtMs: 10_000, nowMs: 60_000 },
    policy,
  );
  assert.equal(verdict.phase, "waiting_first_token");
  assert.equal(verdict.stalled, false);
});

check("после grace первого токена без активности → stalled", () => {
  const verdict = classifyLocalProgress(
    "ollama/mimo",
    { ...base, modelPresent: true, sizeVram: 1_000, modelLoadedAtMs: 10_000, nowMs: 131_000 },
    policy,
  );
  assert.equal(verdict.phase, "stalled");
  assert.equal(verdict.stalled, true);
});

check("активная GPU-генерация не считается зависанием и за 10 минут", () => {
  const verdict = classifyLocalProgress(
    "ollama/mimo",
    {
      ...base,
      modelPresent: true,
      sizeVram: 5_700_000_000,
      modelLoadedAtMs: 0,
      lastActivityAtMs: 599_000,
      nowMs: 600_000,
    },
    policy,
  );
  assert.equal(verdict.phase, "generating");
  assert.equal(verdict.stalled, false);
});

check("нет активности дольше stall → stalled с причиной", () => {
  const verdict = classifyLocalProgress(
    "ollama/mimo",
    {
      ...base,
      modelPresent: true,
      sizeVram: 5_700_000_000,
      modelLoadedAtMs: 0,
      lastActivityAtMs: 10_000,
      nowMs: 191_000,
    },
    policy,
  );
  assert.equal(verdict.phase, "stalled");
  assert.equal(verdict.stalled, true);
  assert.match(verdict.reason, /180/);
});

check("модель на CPU: причина cpu_offload, но не мгновенный kill", () => {
  const verdict = classifyLocalProgress(
    "ollama/mimo",
    {
      ...base,
      modelPresent: true,
      sizeVram: 0,
      modelLoadedAtMs: 0,
      lastActivityAtMs: 59_000,
      nowMs: 60_000,
    },
    policy,
  );
  assert.equal(verdict.phase, "cpu_offload");
  assert.equal(verdict.stalled, false);
});

check("formatLocalProgressReason содержит ID задачи и фазу", () => {
  const verdict = classifyLocalProgress(
    "ollama/mimo",
    { ...base, modelPresent: true, sizeVram: 1, lastActivityAtMs: 0, nowMs: 200_000 },
    policy,
  );
  const reason = formatLocalProgressReason(verdict, { model: "mimo" });
  assert.match(reason, /ST-129\.1/);
  assert.match(reason, /stalled/);
  assert.match(reason, /mimo/);
});

check("дефолты экспортированы и не меняются случайно", () => {
  assert.equal(LOCAL_PROGRESS_DEFAULTS.stallSec, 180);
  assert.equal(LOCAL_PROGRESS_DEFAULTS.coldStartSec, 180);
});

// ST-102.2: повтор другой моделью только после stall/timeout без токенов.
check("ST-102.2: список кандидатов читается из env и пуст по умолчанию", () => {
  assert.deepEqual(parseStallFallbackModels(undefined), []);
  assert.deepEqual(parseStallFallbackModels(" ollama/qwen3-4b , # comment\nopencode/hy4-flash-free "), [
    "ollama/qwen3-4b",
    "opencode/hy4-flash-free",
  ]);
});

check("ST-102.2: stall без токенов даёт план повтора другой моделью", () => {
  const plan = planStallModelRetry({
    failureReason: "stall",
    attemptedModel: "ollama/mimo-v2.6:9b",
    candidates: ["opencode/hy4-flash-free", "ollama/qwen3-4b"],
  });
  assert.equal(plan?.action, "retry-other-model");
  assert.equal(plan?.reason, "stall");
  assert.equal(plan?.to, "opencode/hy4-flash-free");
  assert.match(plan?.instruction ?? "", /ST-102\.2/);
});

check("ST-102.2: частичный ответ и не-stall не дают повтор", () => {
  assert.equal(
    planStallModelRetry({
      failureReason: "stall",
      attemptedModel: "a",
      candidates: ["b"],
      tokens: 1,
    }),
    null,
  );
  assert.equal(
    planStallModelRetry({ failureReason: "off-topic", attemptedModel: "a", candidates: ["b"] }),
    null,
  );
  assert.equal(
    planStallModelRetry({ failureReason: "stall", attemptedModel: "a", candidates: ["a", "ollama/a:latest"] }),
    null,
  );
});

// QA-HYB-5: compaction-opener вместо работы — сторож не должен ждать timeoutSeconds.
check("QA-HYB-5: хвост с compaction-opener без вывода после детектируется", () => {
  const tail =
    "[agent-steward] === Run started ===\n" +
    "[stage:run][run:42] Ответ модели получен: код=0\n" +
    "I've compressed the earlier context into a summary. What would you like to work on?\n";
  assert.equal(hasCompactionOpenerTail(tail), true);
});

check("QA-HYB-5: содержательный вывод после opener и обычный ответ не детектятся", () => {
  assert.equal(
    hasCompactionOpenerTail("I've compressed the earlier context.\nНастоящий ответ с FINDING: x\nVERDICT: PASS\n"),
    false,
  );
  assert.equal(hasCompactionOpenerTail("[agent-steward] работа идёт\nFINDING: готово\n"), false);
  assert.equal(hasCompactionOpenerTail(""), false);
  assert.equal(hasCompactionOpenerTail("[agent-steward] только служебное\n[stage:run] ещё служебное\n"), false);
});

check("QA-HYB-5: порог тиков opener — 60 с grace при polling 10 с, минимум 3", () => {
  assert.equal(compactionOpenerStallTicksRequired(10), 6);
  assert.equal(compactionOpenerStallTicksRequired(30), 3);
  assert.equal(compactionOpenerStallTicksRequired(0), 6);
});

check("QA-HYB-5: PS-сторож зеркалит opener-детект (regex + тики + forcedReason)", () => {
  const ps = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../..", "src/core/ps-wrapper.ts"),
    "utf8",
  );
  assert.match(ps, /compressed the earlier context\|What would you like to work on\\\?/);
  assert.match(ps, /\$openerTicks/);
  assert.match(ps, /QA-HYB-5:/);
});

// QA-HYB-11: петля невалидных tool-call аргументов должна детектиться рано,
// а не сжигать весь timeout (физическая проба mimo: 300028 мс до tool-invalid).
const INVALID_TOOL_LINE =
  'llama-server returned invalid tool call arguments for "shell": unexpected end of JSON input';

check("QA-HYB-11: три маркера петли в выводе детектятся, счётчик точен", () => {
  const text = [INVALID_TOOL_LINE, "narration", INVALID_TOOL_LINE, INVALID_TOOL_LINE].join("\n");
  assert.equal(countInvalidToolCallMarkers(text), 3);
  assert.equal(hasInvalidToolCallLoop(text), true);
});

check("QA-HYB-11: один-два маркера — транзиентный шум, не петля", () => {
  assert.equal(hasInvalidToolCallLoop(INVALID_TOOL_LINE), false);
  assert.equal(hasInvalidToolCallLoop([INVALID_TOOL_LINE, INVALID_TOOL_LINE].join("\n")), false);
  assert.equal(hasInvalidToolCallLoop([INVALID_TOOL_LINE, INVALID_TOOL_LINE].join("\n"), 2), true);
  assert.equal(hasInvalidToolCallLoop(""), false);
  assert.equal(hasInvalidToolCallLoop("JSON parse error: unexpected end of JSON input"), false);
  assert.equal(countInvalidToolCallMarkers("обычный вывод\nбез маркеров"), 0);
});

check("CR-18/QA-HYB-11: standalone-форма 'Invalid arguments for tool' детектится (проба CRREV2FIX-L1-17B)", () => {
  const standalone = 'Error: Invalid arguments for tool "grep":';
  const text = [standalone, "pattern: Missing key", standalone, standalone].join("\n");
  assert.equal(countInvalidToolCallMarkers(text), 3);
  assert.equal(hasInvalidToolCallLoop(text), true);
});

check("QA-HYB-11: PS-сторож зеркалит детект петли (regex + счётчик + forcedReason)", () => {
  const ps = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../..", "src/core/ps-wrapper.ts"),
    "utf8",
  );
  assert.match(ps, /returned invalid tool \?call/);
  assert.match(ps, /invalid arguments\? for tool/);
  assert.match(ps, /\$invalidToolCalls/);
  assert.match(ps, /QA-HYB-11:/);
});

// CR-10: петля одинаковых валидных tool-call'ов (проба L2 13.12.2026: ⚙ execute…
// повторялся байт-в-байт десятки раз; QA-HYB-11 молчит — аргументы валидны).
const IDENTICAL_TOOL_LINE =
  '⚙ execute {"code":"const r = await tools.exec_command({cmd:\\"pwd; ls -la\\"}); text(r.output);"}';

check("CR-10: пять одинаковых tool-call строк — петля, счётчик точен", () => {
  const text = [
    IDENTICAL_TOOL_LINE,
    "narration",
    IDENTICAL_TOOL_LINE,
    IDENTICAL_TOOL_LINE,
    IDENTICAL_TOOL_LINE,
    IDENTICAL_TOOL_LINE,
  ].join("\n");
  assert.equal(maxIdenticalToolCallRepeat(text), 5);
  assert.equal(hasIdenticalToolCallLoop(text), true);
});

check("CR-10: четыре повтора, разные вызовы и обычный текст — не петля", () => {
  assert.equal(hasIdenticalToolCallLoop(Array(4).fill(IDENTICAL_TOOL_LINE).join("\n")), false);
  const distinct = [1, 2, 3, 4, 5]
    .map((i) => `⚙ execute {"code":"tools.exec_command({cmd:\\"ls ${i}\\"})"}`)
    .join("\n");
  assert.equal(hasIdenticalToolCallLoop(distinct), false);
  assert.equal(maxIdenticalToolCallRepeat(""), 0);
  assert.equal(hasIdenticalToolCallLoop(Array(6).fill("обычная строка").join("\n")), false);
});

check("CR-18/CR-10: standalone-префиксы ✗ и ✱ — сигнатуры повторов (проба CRREV2FIX-L1-17B)", () => {
  const failedGrep = '✗ Grep "" failed';
  const failedText = Array(5).fill(failedGrep).join("\n");
  assert.equal(maxIdenticalToolCallRepeat(failedText), 5);
  assert.equal(hasIdenticalToolCallLoop(failedText), true);
  const starGrep = '✱ Grep "TODO|FIXME" in src · 0 matches';
  const starText = Array(5).fill(starGrep).join("\n");
  assert.equal(maxIdenticalToolCallRepeat(starText), 5);
  assert.equal(hasIdenticalToolCallLoop(starText), true);
  // CR-18: прямой spawn инвокера несёт ANSI CSI перед маркером — сигнатура обязана видеть и его.
  const ansiFailed = "\u001b[0m✗ Grep \"\" failed\u001b[0m";
  const ansiText = Array(5).fill(ansiFailed).join("\n");
  assert.equal(maxIdenticalToolCallRepeat(ansiText), 5);
  assert.equal(hasIdenticalToolCallLoop(ansiText), true);
});

check("CR-10: PS-сторож зеркалит детект одинаковых повторов (счётчик + forcedReason)", () => {
  const ps = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../..", "src/core/ps-wrapper.ts"),
    "utf8",
  );
  assert.match(ps, /\$toolCallSigCounts/);
  assert.match(ps, /\$toolCallRepeatMax -ge 5/);
  assert.match(ps, /✱/);
  assert.match(ps, /✗/);
  assert.match(ps, /CR-10:/);
});

console.log(`\nST-129.1/ST-102.2 local-progress: ${passed} checks passed`);
