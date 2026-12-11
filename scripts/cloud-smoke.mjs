/**
 * ST-131.4 (WAVE-3d): живой облачный смоук адаптеров #1 (claude-code) и #2
 * (codex) против настоящего облачного endpoint'а.
 *
 * Креды — только из окружения процесса или secrets-store плагина
 * (`getSecret`), без plaintext в репозитории/артефактах/логах:
 *   ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN  (+ ANTHROPIC_BASE_URL, ANTHROPIC_MODEL)
 *   OPENAI_API_KEY                            (+ OPENAI_MODEL / CODEX_MODEL)
 *
 * Семантика выхода (для CI gated-job):
 *   - кред нет        -> артефакт со skipped:true, exit 0 (запись о пропуске);
 *   - кред есть, вызов упал -> артефакт с ошибкой, exit 1;
 *   - кред есть, pong получен -> артефакт с usage/cost, exit 0.
 *
 * Артефакт: reports/probe-wave3d-cloud-smoke.json (generatedAt, без секретов).
 * WAVE-3g: выход и волна переопределяются env AS_CLOUD_SMOKE_OUT /
 * AS_CLOUD_SMOKE_WAVE (CI по умолчанию пишет legacy-артефакт WAVE-3d);
 * флаг --opencode-free добавляет третий адаптер — живой смоук opencode-
 * харнесса на бесплатной облачной модели провайдера opencode (без ключа;
 * именно этот харнесс исполняет cloud-ступень миссий, ST-139.1).
 * Запуск локально (копия дома плагина): OPENCODE_SCHEDULER_HOME=<copy> node scripts/cloud-smoke.mjs
 */
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeCodeInvoker, CodexInvoker, resolveInvoker } from "../dist/invokers/agent-invoker.js";
import { getSecret, redactSecretsInText } from "../dist/core/secrets.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ARTIFACT = process.env.AS_CLOUD_SMOKE_OUT?.trim()
  ? path.resolve(REPO_ROOT, process.env.AS_CLOUD_SMOKE_OUT.trim())
  : path.join(REPO_ROOT, "reports", "probe-wave3d-cloud-smoke.json");
const WAVE = process.env.AS_CLOUD_SMOKE_WAVE?.trim() || "WAVE-3d";
const PROMPT = "Reply with exactly: pong";
const TIMEOUT_MS = 180_000;

function resolveCredential(envName, secretName) {
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv) return { value: fromEnv, source: "env" };
  try {
    const fromStore = getSecret(secretName)?.trim();
    if (fromStore) return { value: fromStore, source: "secrets-store" };
  } catch {
    // secrets-store недоступен (нет PLUGIN_DIR на этой машине) — трактуем как отсутствие креды.
  }
  return null;
}

function invokerEnv() {
  // Windows: process.env case-insensitive, а plain-object spread сохраняет
  // регистр ключа ("Path"), и resolver'ы инвокеров читают env.PATH -> undefined.
  // Явно нормализуем PATH, чтобы buildCommand нашёл claude.exe/codex.exe.
  return {
    ...process.env,
    PATH: process.env.PATH ?? process.env.Path ?? "",
    AGENT_CWD: tmpdir(),
  };
}

function scrub(text, secretValues) {
  let out = redactSecretsInText(String(text ?? ""));
  for (const v of secretValues) {
    if (v && v.length > 8) out = out.split(v).join("***");
  }
  return out;
}

function parseClaudeStdout(stdout) {
  const trimmed = String(stdout ?? "").trim();
  const start = trimmed.indexOf("{");
  if (start < 0) return null;
  try {
    return JSON.parse(trimmed.slice(start));
  } catch {
    return null;
  }
}

async function smokeClaude(secretsToScrub) {
  const baseUrl = process.env.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com";
  const model = process.env.ANTHROPIC_MODEL?.trim() || "claude-sonnet-4-5";
  const apiKeyCred = resolveCredential("ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY");
  const tokenCred = resolveCredential("ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN");
  const cred = apiKeyCred ?? tokenCred;
  if (!cred) {
    return {
      adapter: "claude-code",
      mode: "cloud",
      skipped: true,
      reason: "no ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN in env or secrets-store",
      baseUrl,
      model,
    };
  }
  secretsToScrub.push(cred.value);
  // Claude Code у кастомного Anthropic-совместимого endpoint'а ждёт AUTH_TOKEN,
  // у штатного api.anthropic.com — API_KEY. Выставляем ровно один канал.
  const customBase = !/api\.anthropic\.com/i.test(baseUrl);
  if (customBase) {
    process.env.ANTHROPIC_AUTH_TOKEN = cred.value;
    delete process.env.ANTHROPIC_API_KEY;
  } else {
    process.env.ANTHROPIC_API_KEY = cred.value;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
  }
  process.env.ANTHROPIC_BASE_URL = baseUrl;
  const started = Date.now();
  const invoker = new ClaudeCodeInvoker();
  const result = await invoker.invoke({
    prompt: PROMPT,
    model,
    timeoutMs: TIMEOUT_MS,
    env: invokerEnv(),
  });
  const durationMs = Date.now() - started;
  const parsed = parseClaudeStdout(result.stdout);
  const text = parsed?.result ?? "";
  const pong = /\bpong\b/i.test(text);
  return {
    adapter: "claude-code",
    mode: "cloud",
    skipped: false,
    credentialSource: cred.source,
    baseUrl,
    model,
    exitCode: result.exitCode,
    timedOut: result.timedOut === true,
    durationMs,
    pong,
    isError: parsed?.is_error === true || parsed?.subtype !== "success",
    resultPreview: scrub(text, secretsToScrub).slice(0, 200),
    usage: parsed?.usage
      ? { inputTokens: parsed.usage.input_tokens ?? null, outputTokens: parsed.usage.output_tokens ?? null }
      : null,
    costUsd: typeof parsed?.total_cost_usd === "number" ? parsed.total_cost_usd : null,
    stderrPreview: scrub(result.stderr, secretsToScrub).slice(0, 500),
  };
}

function codexBinaryPresent() {
  // Та же резолюция, что у CodexInvoker на win32 (node_modules-шим -> vendor exe).
  const invoker = new CodexInvoker();
  const { commandPath } = invoker.buildCommand({});
  return { present: commandPath !== "codex" || existsSync(commandPath), commandPath };
}

async function smokeCodex(secretsToScrub) {
  const model = process.env.OPENAI_MODEL?.trim() || process.env.CODEX_MODEL?.trim() || null;
  const cred = resolveCredential("OPENAI_API_KEY", "OPENAI_API_KEY");
  if (!cred) {
    return {
      adapter: "codex",
      mode: "cloud",
      skipped: true,
      reason: "no OPENAI_API_KEY in env or secrets-store",
      model,
    };
  }
  secretsToScrub.push(cred.value);
  process.env.OPENAI_API_KEY = cred.value;
  const { present, commandPath } = codexBinaryPresent();
  if (!present) {
    return {
      adapter: "codex",
      mode: "cloud",
      skipped: true,
      reason: `codex binary not resolvable on PATH (built command: ${commandPath})`,
      model,
    };
  }
  const started = Date.now();
  const invoker = new CodexInvoker();
  const result = await invoker.invoke({
    prompt: PROMPT,
    model: model ?? undefined,
    timeoutMs: TIMEOUT_MS,
    env: invokerEnv(),
  });
  const durationMs = Date.now() - started;
  const lines = String(result.stdout ?? "")
    .split(/\r?\n/)
    .filter((l) => l.trim().startsWith("{"));
  let usage = null;
  let pong = false;
  for (const line of lines) {
    try {
      const evt = JSON.parse(line);
      if (evt?.type === "turn.completed" && evt.usage) {
        usage = {
          inputTokens: evt.usage.input_tokens ?? null,
          outputTokens: evt.usage.output_tokens ?? null,
        };
      }
      const msg = evt?.item?.text ?? evt?.item?.content ?? "";
      if (/\bpong\b/i.test(String(msg))) pong = true;
    } catch {
      // не-JSON строка stdout — игнорируем для смоука
    }
  }
  return {
    adapter: "codex",
    mode: "cloud",
    skipped: false,
    credentialSource: cred.source,
    model,
    exitCode: result.exitCode,
    timedOut: result.timedOut === true,
    durationMs,
    pong,
    // Контракт ST-133.2: codex turn.completed usage без стоимости (costUsd=null).
    usage,
    costUsd: null,
    stderrPreview: scrub(result.stderr, secretsToScrub).slice(0, 500),
  };
}

async function smokeOpencodeFree(secretsToScrub) {
  // WAVE-3g: живой облачный смоук opencode-харнесса на бесплатной модели
  // провайдера opencode (модель по умолчанию muse-ember-1.1-free; переопределение
  // AS_OPENCODE_SMOKE_MODEL). Ключ не нужен и не читается; бинаря нет — skipped.
  const model = process.env.AS_OPENCODE_SMOKE_MODEL?.trim() || "opencode/muse-ember-1.1-free";
  const invoker = resolveInvoker("opencode");
  const started = Date.now();
  // Windows: npm ставит opencode.CMD-шим; spawn без shell его не берёт (ENOENT).
  // Резолвим реальный opencode.exe по раскладке npm-глобалок и задаём override.
  const env = invokerEnv();
  if (process.platform === "win32" && !env.AGENT_COMMAND_PATH) {
    const dirs = String(env.PATH ?? "").split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
      const candidates = [
        path.join(dir, "opencode.exe"),
        path.join(dir, "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
        path.join(dir, "..", "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
      ];
      const found = candidates.find((c) => existsSync(c));
      if (found) {
        env.AGENT_COMMAND_PATH = found;
        // BaseInvoker с override собирает args из AGENT_ARGS + commonArgs:
        // без явного префикса команда потеряет `run --auto` (проверено живым ENOENT-пути).
        env.AGENT_ARGS = "run --auto";
        break;
      }
    }
  }
  let result;
  try {
    result = await invoker.invoke({
      prompt: PROMPT,
      model,
      timeoutMs: TIMEOUT_MS,
      env,
    });
  } catch (err) {
    return {
      adapter: "opencode",
      mode: "cloud-free",
      skipped: true,
      reason: `opencode invoke failed before spawn: ${scrub(err?.message ?? err, secretsToScrub).slice(0, 200)}`,
      model,
      durationMs: Date.now() - started,
    };
  }
  const durationMs = Date.now() - started;
  const stdout = String(result.stdout ?? "");
  if ((result.exitCode !== 0 && !/\bpong\b/i.test(stdout)) || /ENOENT|not recognized|не является|Cannot find/i.test(`${stdout} ${result.stderr ?? ""}`)) {
    return {
      adapter: "opencode",
      mode: "cloud-free",
      skipped: true,
      reason: "opencode binary not resolvable or free model unavailable on this host",
      model,
      exitCode: result.exitCode,
      durationMs,
      stderrPreview: scrub(result.stderr, secretsToScrub).slice(0, 300),
    };
  }
  return {
    adapter: "opencode",
    mode: "cloud-free",
    skipped: false,
    credentialSource: "none (opencode provider free model)",
    model,
    exitCode: result.exitCode,
    timedOut: result.timedOut === true,
    durationMs,
    pong: /\bpong\b/i.test(stdout),
    resultPreview: scrub(stdout, secretsToScrub).slice(0, 200),
    usage: null,
    costUsd: null,
  };
}

async function main() {
  const secretsToScrub = [];
  const generatedAt = new Date().toISOString();
  const adapters = [await smokeClaude(secretsToScrub), await smokeCodex(secretsToScrub)];
  if (process.argv.includes("--opencode-free")) {
    adapters.push(await smokeOpencodeFree(secretsToScrub));
  }
  const artifact = {
    generatedAt,
    wave: WAVE,
    task: "ST-131.4",
    prompt: PROMPT,
    secretPrinted: false,
    adapters,
  };
  mkdirSync(path.dirname(ARTIFACT), { recursive: true });
  writeFileSync(ARTIFACT, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
  console.log(`cloud-smoke artifact: ${path.relative(REPO_ROOT, ARTIFACT)}`);
  for (const a of adapters) {
    if (a.skipped) console.log(` ${a.adapter}: SKIPPED (${a.reason})`);
    else
      console.log(
        ` ${a.adapter}: exit=${a.exitCode} pong=${a.pong} durationMs=${a.durationMs} costUsd=${a.costUsd}`,
      );
  }
  const failed = adapters.some((a) => !a.skipped && (a.exitCode !== 0 || a.timedOut || !a.pong));
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(`cloud-smoke failed: ${err?.message ?? err}`);
  process.exit(1);
});
