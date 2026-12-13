/**
 * TI-8 (2026-12-13): chaos-фаза harness-down.
 *
 * Воспроизводит инциденты «харнесс недоступен» из истории запусков
 * (model unavailable, отсутствующий бинарь агента, invalid tool-call
 * arguments, timeout) и проверяет, что классификатор эскалации относит
 * их к infra/tool-invalid, а не к честному провалу гейта; обратная
 * контрольная проверка — живой агент + упавший гейт = stable-fail.
 * Самостоятельный скрипт фазы chaos-program (spawn'ится процессом
 * node scripts/chaos-harness-down.mjs, exit 0 = PASS).
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { classifyEscalationReason } = await import(
  pathToFileURL(path.join(root, "dist", "core", "hybrid-bench.js")).href
);

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) {
    console.log(`OK   ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// Реальный spawn отсутствующего бинаря: настоящий ENOENT, не строка-симуляция.
const missing = spawnSync("agent-steward-nonexistent-binary-xyz", ["--version"], { encoding: "utf8" });
const enoentText = `${missing.error?.code ?? ""} ${missing.error?.message ?? ""} ${missing.stderr ?? ""}`;
check("harness-down: spawn отсутствующего бинаря даёт ENOENT", /ENOENT/.test(enoentText), enoentText.slice(0, 200));
check(
  "harness-down: ENOENT классифицируется как infra",
  classifyEscalationReason({ gatePassed: false, agentExitCode: 1, stderr: enoentText }) === "infra",
);

// Инцидент из истории: bare model id без провайдерного префикса.
check(
  "harness-down: model unavailable классифицируется как infra",
  classifyEscalationReason({
    gatePassed: false,
    agentExitCode: 1,
    stderr: "Error: Model unavailable: hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M",
  }) === "infra",
);

// invalid tool-call arguments — отдельный класс tool-invalid, не infra.
check(
  "harness-down: invalid tool call arguments — tool-invalid",
  classifyEscalationReason({
    gatePassed: false,
    agentExitCode: 1,
    stderr: 'llama-server returned invalid tool call arguments for "execute": unexpected end of JSON input',
  }) === "tool-invalid",
);

// Таймаут без текста — infra.
check(
  "harness-down: timeout классифицируется как infra",
  classifyEscalationReason({ gatePassed: false, timedOut: true, agentExitCode: null }) === "infra",
);

// Контроль: агент жив, гейт честно упал — stable-fail, НЕ infra.
check(
  "harness-down: упавший гейт при живом агенте — stable-fail (не infra)",
  classifyEscalationReason({
    gatePassed: false,
    agentExitCode: 0,
    gateExitCode: 1,
    stderr: "AssertionError: expected true to equal false",
  }) === "stable-fail",
);

// Контроль: gate-pass всегда none.
check(
  "harness-down: gate-pass — none",
  classifyEscalationReason({ gatePassed: true, agentExitCode: 1, stderr: "ENOENT" }) === "none",
);

console.log(failures === 0 ? "harness-down: PASS" : `harness-down: FAIL (${failures})`);
process.exitCode = failures === 0 ? 0 : 1;
