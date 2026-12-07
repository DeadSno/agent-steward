/**
 * ST-129.8: установка и проверка локальной модели одной командой.
 *
 * Модуль намеренно не удаляет модели: только pull/create/диагностика.
 * Планирование отделено от выполнения, чтобы CLI, скрипт и тесты использовали
 * один и тот же расчёт ctx/VRAM и одинаковые подсказки.
 */

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findRunningModel, modelNamesMatch, parseOllamaPs, stripProviderPrefix } from "./local-progress.js";
import { parseOllamaShow, resolveLocalCtxPolicy } from "./local-ctx.js";
import { evaluateGpuOffload, type GpuOffloadResult } from "./local-vram.js";
import { resolveModelProfile, type ModelProfile } from "./model-profile.js";
import { probeFromSetup, requiredCtxForModel } from "./local-model-probe.js";

export { evaluateGpuOffload };
export type { GpuOffloadResult };

export const DEFAULT_SETUP_MODEL = "mimo-v2.6:9b";
export const SETUP_ENV_HINTS = [
  "OLLAMA_FLASH_ATTENTION=1 — включает flash attention и снижает KV-cache",
  "OLLAMA_KV_CACHE_TYPE=q8_0 — квантует KV-cache, если не хватает VRAM",
  "OLLAMA_NUM_PARALLEL=1 — один локальный запрос за раз, без вытеснения модели",
];

export interface LocalModelSetupOptions {
  model?: string;
  ctx?: number;
  baseUrl?: string;
  dryRun?: boolean;
  skipPull?: boolean;
  fallbackModel?: string;
  createName?: string;
  createFrom?: string;
  timeoutMs?: number;
  json?: boolean;
}

export interface SetupCommand {
  command: string;
  args: string[];
  purpose: string;
}

export interface LocalModelSetupPlan {
  model: string;
  ctx: number;
  ctxSource: "cli" | "profile";
  profile: ModelProfile;
  pullCommands: SetupCommand[];
  createCommand: SetupCommand | null;
  modelfile: string | null;
  envHints: string[];
  warnings: string[];
}

export interface SetupStep {
  id: string;
  status: "ok" | "warn" | "error" | "skipped";
  detail: string;
}

export interface LocalModelSetupReport {
  status: "ok" | "warn" | "error" | "dry_run";
  plan: LocalModelSetupPlan;
  targetModel: string;
  steps: SetupStep[];
  actualNumCtx: number | null;
  generation: { ok: boolean; durationMs: number | null; response: string | null } | null;
  gpu: GpuOffloadResult | null;
  error?: string;
}

export interface SetupDeps {
  fetchImpl?: typeof fetch;
  runCommand?: (
    command: string,
    args: string[],
    timeoutMs: number,
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
  now?: () => number;
}

function positiveInt(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.floor(parsed);
}

/** Разбор аргументов CLI/скрипта: `--model`, `--ctx`, `--fallback`, `--create`, `--from`. */
export function parseLocalModelSetupArgs(argv: string[]): LocalModelSetupOptions {
  const options: LocalModelSetupOptions = { json: argv.includes("--json") };
  let model: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = (): string | undefined => {
      const value = argv[index + 1];
      if (value !== undefined && !value.startsWith("-")) {
        index += 1;
        return value;
      }
      return undefined;
    };
    if (arg === "--model") model = next() ?? model;
    else if (arg === "--ctx") {
      const value = positiveInt(next());
      if (value) options.ctx = value;
    } else if (arg === "--base-url") options.baseUrl = next();
    else if (arg === "--fallback") options.fallbackModel = next();
    else if (arg === "--create") options.createName = next();
    else if (arg === "--from") options.createFrom = next();
    else if (arg === "--timeout-ms") {
      const value = positiveInt(next());
      if (value) options.timeoutMs = value;
    } else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--skip-pull") options.skipPull = true;
    else if (!arg.startsWith("-") && !model) model = arg;
  }
  options.model = model;
  return options;
}

/** Чистый план установки: команды, Modelfile, ctx и предупреждения. */
export function buildLocalModelSetupPlan(options: LocalModelSetupOptions = {}): LocalModelSetupPlan {
  const model = (options.model?.trim() || DEFAULT_SETUP_MODEL).replace(/^ollama\//i, "");
  const profile = resolveModelProfile(model) ?? resolveModelProfile(DEFAULT_SETUP_MODEL)!;
  const ctx = options.ctx && options.ctx > 0 ? Math.floor(options.ctx) : profile.recommendedNumCtx;
  const ctxSource = options.ctx && options.ctx > 0 ? "cli" : "profile";
  const warnings: string[] = [];
  if (ctx < profile.recommendedNumCtx) {
    warnings.push(
      `ST-129.8: num_ctx=${ctx} меньше рекомендованного ${profile.recommendedNumCtx} для ${profile.model}; ` +
        "промпты могут обрезаться.",
    );
  }
  if (ctx > Math.max(profile.maxCtx, profile.recommendedNumCtx)) {
    warnings.push(
      `ST-129.8: num_ctx=${ctx} выше безопасного максимума ${Math.max(profile.maxCtx, profile.recommendedNumCtx)} ` +
        `для ${profile.model}; Ollama может не загрузить модель.`,
    );
  }
  if (modelNamesMatch(model, "qwen3-light:latest") && ctx < 4096) {
    warnings.push(
      "ST-129.8: qwen3-light с num_ctx < 4096 может обрезать дедуп-промпты; " +
        "пересоздайте вариант с --ctx 4096, не удаляя исходную модель.",
    );
  }

  const pullCommands: SetupCommand[] = [];
  if (!options.skipPull) {
    pullCommands.push({
      command: "ollama",
      args: ["pull", model],
      purpose: `загрузить ${model} из реестра Ollama`,
    });
    if (options.fallbackModel?.trim()) {
      pullCommands.push({
        command: "ollama",
        args: ["pull", options.fallbackModel.trim()],
        purpose: "HF-fallback, если основной pull не удался",
      });
    }
  }

  let modelfile: string | null = null;
  let createCommand: SetupCommand | null = null;
  if (options.createName?.trim()) {
    const from = options.createFrom?.trim() || model;
    modelfile = `FROM ${from}\nPARAMETER num_ctx ${ctx}\n`;
    createCommand = {
      command: "ollama",
      args: ["create", options.createName.trim(), "-f", "<modelfile>"],
      purpose: `создать вариант ${options.createName.trim()} с num_ctx=${ctx} (исходная модель не удаляется)`,
    };
  }

  return {
    model,
    ctx,
    ctxSource,
    profile,
    pullCommands,
    createCommand,
    modelfile,
    envHints: [...SETUP_ENV_HINTS],
    warnings,
  };
}

/** Итоговая таблица для терминала и CI-лога. */
export function formatSetupTable(report: LocalModelSetupReport): string {
  const rows = report.steps.map((step) => `| ${step.id} | ${step.status} | ${step.detail} |`);
  const gpu = report.gpu
    ? report.gpu.gpuPercent === null
      ? "GPU: неизвестно"
      : `GPU: ${report.gpu.gpuPercent.toFixed(1)}% (CPU-offload ${(report.gpu.cpuOffloadBytes / 1024 ** 3).toFixed(1)} ГиБ)`
    : "GPU: нет данных /api/ps";
  if (report.status === "dry_run") {
    return ["| Шаг | Статус | Детали |", "| --- | --- | --- |", ...rows, "", "Итог: dry_run"].join("\n");
  }
  return [
    "| Шаг | Статус | Детали |",
    "| --- | --- | --- |",
    ...rows,
    `| ctx | ${report.actualNumCtx === report.plan.ctx ? "ok" : "warn"} | запрошено ${report.plan.ctx}, фактически ${report.actualNumCtx ?? "?"} |`,
    `| GPU | ${report.gpu?.fullyOnGpu ? "ok" : "warn"} | ${gpu} |`,
    `| generate | ${report.generation?.ok ? "ok" : "warn"} | ${report.generation?.durationMs ?? "?"} мс |`,
    "",
    `Итог: ${report.status}`,
  ].join("\n");
}

export function formatSetupReport(report: LocalModelSetupReport): string {
  const lines = [
    "ST-129.8: local-model setup",
    `Модель: ${report.targetModel}`,
    `ctx: ${report.plan.ctx} (${report.plan.ctxSource})`,
    "",
    "Шаги:",
  ];
  for (const step of report.steps) {
    lines.push(`  [${step.status}] ${step.id}: ${step.detail}`);
  }
  lines.push("", formatSetupTable(report));
  if (report.plan.envHints.length > 0) {
    lines.push("", "Env-подсказки (сервер Ollama, не Modelfile):");
    for (const hint of report.plan.envHints) lines.push(`  - ${hint}`);
  }
  if (report.plan.warnings.length > 0) {
    lines.push("", "Предупреждения:");
    for (const warning of report.plan.warnings) lines.push(`  - ${warning}`);
  }
  return lines.join("\n");
}

function defaultRunCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

interface TagsBody {
  models?: { name?: string }[];
}

function tagNames(body: unknown): string[] {
  const models = (body as TagsBody | null)?.models;
  if (!Array.isArray(models)) return [];
  return models.map((model) => model?.name ?? "").filter(Boolean);
}

/**
 * Выполняет setup. Все внешние эффекты инжектируются, поэтому тесты не трогают
 * реальную Ollama и не запускают `ollama pull`.
 */
export async function runLocalModelSetup(
  options: LocalModelSetupOptions = {},
  deps: SetupDeps = {},
): Promise<LocalModelSetupReport> {
  const plan = buildLocalModelSetupPlan(options);
  const policy = resolveLocalCtxPolicy({
    ...process.env,
    AGENT_STEWARD_OLLAMA_URL: options.baseUrl ?? process.env.AGENT_STEWARD_OLLAMA_URL,
  });
  const baseUrl = (options.baseUrl ?? policy.ollamaBaseUrl).replace(/\/+$/, "");
  const timeoutMs = Math.max(500, options.timeoutMs ?? Math.max(policy.timeoutMs, 5_000));
  const fetchImpl = deps.fetchImpl ?? fetch;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const now = deps.now ?? Date.now;
  const steps: SetupStep[] = [];
  let targetModel = plan.model;
  let actualNumCtx: number | null = null;
  let generation: LocalModelSetupReport["generation"] = null;
  let gpu: GpuOffloadResult | null = null;
  let error: string | undefined;

  if (options.dryRun) {
    for (const command of plan.pullCommands) {
      steps.push({ id: "pull", status: "skipped", detail: `${command.command} ${command.args.join(" ")} (dry-run)` });
    }
    if (plan.createCommand) {
      steps.push({
        id: "create",
        status: "skipped",
        detail: `${plan.createCommand.command} ${plan.createCommand.args.join(" ")} (dry-run)`,
      });
    }
    steps.push({ id: "generate", status: "skipped", detail: "короткая генерация и /api/ps не выполнялись (dry-run)" });
    return { status: "dry_run", plan, targetModel, steps, actualNumCtx, generation, gpu };
  }

  try {
    const version = await fetchJson(fetchImpl, `${baseUrl}/api/version`, { method: "GET" }, timeoutMs);
    if (version.ok) {
      steps.push({ id: "ollama", status: "ok", detail: `Ollama доступна: ${baseUrl}` });
    } else {
      steps.push({ id: "ollama", status: "error", detail: `Ollama /api/version: HTTP ${version.status}` });
      return {
        status: "error",
        plan,
        targetModel,
        steps,
        actualNumCtx,
        generation,
        gpu,
        error: `HTTP ${version.status}`,
      };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    steps.push({ id: "ollama", status: "error", detail: `Ollama недоступна: ${message}. Запустите ollama serve.` });
    return { status: "error", plan, targetModel, steps, actualNumCtx, generation, gpu, error: message };
  }

  try {
    const tags = await fetchJson(fetchImpl, `${baseUrl}/api/tags`, { method: "GET" }, timeoutMs);
    const present = tagNames(tags.body).some((name) => modelNamesMatch(name, plan.model));
    if (present) {
      steps.push({ id: "pull", status: "ok", detail: `${plan.model} уже установлена, pull не нужен` });
    } else if (!options.skipPull) {
      let pulled = false;
      for (const command of plan.pullCommands) {
        const result = await runCommand(command.command, command.args, Math.max(timeoutMs, 600_000));
        if (result.code === 0) {
          targetModel = command.args[1] ?? targetModel;
          steps.push({ id: "pull", status: "ok", detail: `${command.command} ${command.args.join(" ")}` });
          pulled = true;
          break;
        }
        steps.push({
          id: "pull",
          status: "warn",
          detail: `${command.command} ${command.args.join(" ")}: код ${result.code}${result.stderr ? ` — ${result.stderr.trim().slice(0, 300)}` : ""}`,
        });
      }
      if (!pulled) {
        error = "pull не удался ни для основной модели, ни для HF-fallback";
        steps.push({ id: "pull", status: "error", detail: error });
        return { status: "error", plan, targetModel, steps, actualNumCtx, generation, gpu, error };
      }
    } else {
      steps.push({ id: "pull", status: "skipped", detail: "pull отключён (--skip-pull)" });
    }
  } catch (err) {
    steps.push({
      id: "pull",
      status: "error",
      detail: `не удалось проверить /api/tags: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  if (plan.createCommand && plan.modelfile) {
    try {
      const modelfilePath = path.join(os.tmpdir(), `agent-steward-${Date.now()}-Modelfile`);
      await fs.writeFile(modelfilePath, plan.modelfile, "utf8");
      const args = plan.createCommand.args.map((arg) => (arg === "<modelfile>" ? modelfilePath : arg));
      const result = await runCommand(plan.createCommand.command, args, Math.max(timeoutMs, 600_000));
      if (result.code === 0) {
        targetModel = options.createName!.trim();
        steps.push({ id: "create", status: "ok", detail: `создан ${targetModel} с num_ctx=${plan.ctx}` });
      } else {
        steps.push({
          id: "create",
          status: "error",
          detail: `ollama create: код ${result.code} — ${result.stderr.trim().slice(0, 300)}`,
        });
      }
    } catch (err) {
      steps.push({
        id: "create",
        status: "error",
        detail: `ollama create: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else {
    steps.push({ id: "create", status: "skipped", detail: "вариант с num_ctx не запрошен (--create не указан)" });
  }

  try {
    const show = await fetchJson(
      fetchImpl,
      `${baseUrl}/api/show`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: stripProviderPrefix(targetModel) }),
      },
      timeoutMs,
    );
    actualNumCtx = parseOllamaShow(show.body).numCtx;
    steps.push({
      id: "ctx",
      status: actualNumCtx === null || actualNumCtx === plan.ctx ? "ok" : "warn",
      detail: `num_ctx запрошен ${plan.ctx}, в модели ${actualNumCtx ?? "не найден"}`,
    });
    if (actualNumCtx !== null && actualNumCtx < plan.ctx) {
      plan.warnings.push(
        `ST-129.8: фактический num_ctx=${actualNumCtx} меньше запрошенного ${plan.ctx}; ` +
          `пересоздайте модель: --create ${plan.model}-ctx${plan.ctx} --from ${plan.model} --ctx ${plan.ctx}`,
      );
    }
  } catch (err) {
    steps.push({
      id: "ctx",
      status: "warn",
      detail: `не удалось прочитать num_ctx: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  const started = now();
  try {
    const generate = await fetchJson(
      fetchImpl,
      `${baseUrl}/api/generate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: stripProviderPrefix(targetModel),
          prompt: "Ответь ровно одним словом: ok",
          stream: false,
          keep_alive: "5m",
          options: { num_predict: 8, temperature: 0, num_ctx: plan.ctx },
        }),
      },
      Math.max(timeoutMs, 120_000),
    );
    const body = generate.body as { response?: string } | null;
    generation = {
      ok: generate.ok,
      durationMs: Math.max(0, now() - started),
      response: body?.response?.trim() ?? null,
    };
    steps.push({
      id: "generate",
      status: generate.ok ? "ok" : "error",
      detail: generate.ok ? `ответ: ${generation.response ?? "(пусто)"}` : `HTTP ${generate.status}`,
    });
  } catch (err) {
    generation = { ok: false, durationMs: Math.max(0, now() - started), response: null };
    steps.push({
      id: "generate",
      status: "error",
      detail: `генерация не удалась: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  try {
    const ps = await fetchJson(fetchImpl, `${baseUrl}/api/ps`, { method: "GET" }, timeoutMs);
    const running = findRunningModel(parseOllamaPs(ps.body), targetModel);
    gpu = evaluateGpuOffload(running ?? null);
    steps.push({
      id: "gpu",
      status: gpu?.fullyOnGpu ? "ok" : "warn",
      detail: gpu
        ? gpu.gpuPercent === null
          ? "нет size/size_vram в /api/ps"
          : `${gpu.gpuPercent.toFixed(1)}% GPU, CPU-offload ${(gpu.cpuOffloadBytes / 1024 ** 3).toFixed(2)} ГиБ`
        : "модель не найдена в /api/ps после генерации",
    });
    if (gpu && !gpu.fullyOnGpu) {
      plan.warnings.push(
        "ST-129.8: модель загружена не полностью на GPU; уменьшите num_ctx или закройте другие модели. " +
          "Модель не удаляется автоматически.",
      );
    }
  } catch (err) {
    steps.push({
      id: "gpu",
      status: "warn",
      detail: `не удалось проверить /api/ps: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  if (generation) {
    const probe = probeFromSetup({
      model: targetModel,
      numCtx: actualNumCtx,
      requiredNumCtx: requiredCtxForModel(targetModel, plan.ctx),
      gpu,
      generation: { ...generation, durationMs: generation.durationMs ?? 0 },
    });
    steps.push({
      id: "probe",
      status:
        probe.status === "ok"
          ? "ok"
          : probe.status === "model_missing" || probe.status === "no_first_token"
            ? "error"
            : "warn",
      detail: probe.message,
    });
  }

  const hasError = steps.some((step) => step.status === "error");
  const hasWarn = steps.some((step) => step.status === "warn") || plan.warnings.length > 0;
  const status = hasError ? "error" : hasWarn ? "warn" : "ok";
  return { status, plan, targetModel, steps, actualNumCtx, generation, gpu, error };
}
