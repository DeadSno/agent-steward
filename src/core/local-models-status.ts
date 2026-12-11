/**
 * ST-129.9: состояние локального инференса для дашборда.
 *
 * Чистая сборка статуса отделена от сетевых запросов: `buildLocalModelsStatus`
 * принимает уже полученные `/api/ps`, `/api/show`, историю и gate outcomes,
 * поэтому тестируется без Ollama. `loadLocalModelsStatus` — fail-open обёртка
 * с таймаутом: если Ollama недоступна, возвращается `available:false` иwarning.
 */
import {
  evaluateVramPressure,
  formatProtectedModelWarning,
  formatVramPressureWarning,
  isProtectedModel,
  localSingleFlight,
  resolveLocalVramPolicy,
  type LocalQueueStats,
  type LocalVramPolicy,
} from "./local-vram.js";
import { parseOllamaPs, type OllamaRunningModel } from "./local-progress.js";
import { resolveLocalCtxPolicy } from "./local-ctx.js";

export interface LocalModelStatus {
  name: string;
  size: number;
  sizeVram: number;
  contextLength: number | null;
  expiresAt: string | null;
  cpuOffload: boolean;
  protected: boolean;
}

export interface LocalPassRate {
  taskType: string;
  runs: number;
  passes: number;
  passRate: number;
}

export interface LocalModelsStatus {
  available: boolean;
  generatedAt: string;
  baseUrl: string;
  models: LocalModelStatus[];
  warnings: string[];
  passRates: LocalPassRate[];
  tokensPerSecond: number | null;
  error: string | null;
  /** ST-143.5: снимок внутрипроцессной очереди single-flight (этот процесс). */
  queue: LocalQueueStats;
  /** ST-143.5: защищённые от вытеснения модели из политики. */
  protectedModels: string[];
  /** ST-143.5: резиденты раннера Ollama из уже полученного `/api/ps` (межпроцессно). */
  runnerModels: string[];
}

export interface LocalModelsStatusInput {
  ps: readonly OllamaRunningModel[];
  show?: Record<string, { numCtx: number | null }>;
  history?: readonly { durationMs?: number | null; tokens?: number | null; model?: string | null }[];
  gateOutcomes?: readonly { taskType?: string | null; verdict?: string | null }[];
  policy?: LocalVramPolicy;
  baseUrl?: string;
  now?: number;
  error?: string | null;
  queue?: LocalQueueStats;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Pass-rate по классам задач из ledger gate outcomes. */
export function summarizeLocalPassRates(
  rows: readonly { taskType?: string | null; verdict?: string | null }[],
): LocalPassRate[] {
  const groups = new Map<string, { runs: number; passes: number }>();
  for (const row of rows) {
    const taskType = row.taskType?.trim() || "unknown";
    const entry = groups.get(taskType) ?? { runs: 0, passes: 0 };
    entry.runs++;
    if (row.verdict === "pass") entry.passes++;
    groups.set(taskType, entry);
  }
  return [...groups.entries()]
    .map(([taskType, entry]) => ({
      taskType,
      runs: entry.runs,
      passes: entry.passes,
      passRate: Math.round((entry.passes / entry.runs) * 1000) / 1000,
    }))
    .sort((a, b) => a.taskType.localeCompare(b.taskType));
}

/** Средние токены/с из истории локальных запусков. */
export function estimateLocalTokensPerSecond(
  rows: readonly { durationMs?: number | null; tokens?: number | null }[],
): number | null {
  let tokens = 0;
  let ms = 0;
  for (const row of rows) {
    const duration = finiteNumber(row.durationMs);
    const count = finiteNumber(row.tokens);
    if (duration != null && count != null && duration > 0 && count > 0) {
      tokens += count;
      ms += duration;
    }
  }
  return ms > 0 && tokens > 0 ? Math.round((tokens / (ms / 1000)) * 10) / 10 : null;
}

/** Сборка статуса из уже полученных данных — без сетевых вызовов. */
export function buildLocalModelsStatus(input: LocalModelsStatusInput): LocalModelsStatus {
  const policy = input.policy ?? resolveLocalVramPolicy();
  const ps = input.ps ?? [];
  const show = input.show ?? {};
  const warnings: string[] = [];
  const models: LocalModelStatus[] = ps.map((running) => {
    const name = running.name || running.model || "unknown";
    const size = Math.max(0, finiteNumber(running.size) ?? 0);
    const sizeVram = Math.max(0, finiteNumber(running.sizeVram) ?? 0);
    const contextLength = show[name]?.numCtx ?? running.contextLength ?? null;
    if (size > 0 && sizeVram < size * 0.9) {
      warnings.push(`ST-129.9: ${name} частично на CPU (VRAM ${sizeVram} из ${size} байт).`);
    }
    if (isProtectedModel(name, policy)) {
      warnings.push(formatProtectedModelWarning(name, policy));
    }
    return {
      name,
      size,
      sizeVram,
      contextLength,
      expiresAt: running.expiresAt ?? null,
      cpuOffload: size > 0 && sizeVram < size * 0.9,
      protected: isProtectedModel(name, policy),
    };
  });
  const pressure = evaluateVramPressure([...ps], policy);
  if (pressure.status === "warning" || pressure.status === "over") {
    const warning = formatVramPressureWarning(pressure);
    if (warning) warnings.push(warning);
  }
  if (input.error) warnings.push(input.error);
  return {
    available: !input.error,
    generatedAt: new Date(input.now ?? Date.now()).toISOString(),
    baseUrl: input.baseUrl ?? policy.ollamaBaseUrl,
    models,
    warnings,
    passRates: summarizeLocalPassRates(input.gateOutcomes ?? []),
    tokensPerSecond: estimateLocalTokensPerSecond(input.history ?? []),
    error: input.error ?? null,
    // ST-143.5: видимость без новых проб — снимок очереди этого процесса,
    // защищённые модели из политики, резиденты из уже полученного ps.
    queue: input.queue ?? localSingleFlight.stats(),
    protectedModels: [...policy.protectedModels],
    runnerModels: models.map((model) => model.name),
  };
}

/** Fail-open загрузка статуса: сеть недоступна → available:false + warning. */
export async function loadLocalModelsStatus(
  options: {
    env?: Record<string, string | undefined>;
    fetchImpl?: typeof fetch;
    history?: readonly { durationMs?: number | null; tokens?: number | null; model?: string | null }[];
    gateOutcomes?: readonly { taskType?: string | null; verdict?: string | null }[];
    now?: number;
  } = {},
): Promise<LocalModelsStatus> {
  const policy = resolveLocalVramPolicy(options.env);
  const ctx = resolveLocalCtxPolicy(options.env);
  const baseUrl = ctx.ollamaBaseUrl || policy.ollamaBaseUrl;
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const psResponse = await fetchImpl(`${baseUrl}/api/ps`, {
      method: "GET",
      signal: AbortSignal.timeout(policy.timeoutMs),
    });
    if (!psResponse.ok) throw new Error(`/api/ps вернул HTTP ${psResponse.status}`);
    // ST-143.5: нормализуем snake_case живого ответа (`size_vram` и т.д.)
    // тем же парсером, что watchdog; сырой каст терял sizeVram.
    const ps = parseOllamaPs(await psResponse.json());
    const show: Record<string, { numCtx: number | null }> = {};
    for (const running of ps) {
      const name = running.name || running.model || "";
      if (!name || show[name]) continue;
      try {
        const response = await fetchImpl(`${baseUrl}/api/show`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name, verbose: false }),
          signal: AbortSignal.timeout(policy.timeoutMs),
        });
        if (response.ok) {
          const body = (await response.json()) as { parameters?: string };
          const match = /(?:^|\n)num_ctx\s+(\d+)/i.exec(body.parameters ?? "");
          show[name] = { numCtx: match ? Number(match[1]) : null };
        }
      } catch {
        show[name] = { numCtx: null };
      }
    }
    return buildLocalModelsStatus({
      ps,
      show,
      history: options.history,
      gateOutcomes: options.gateOutcomes,
      policy,
      baseUrl,
      now: options.now,
    });
  } catch (err) {
    return buildLocalModelsStatus({
      ps: [],
      history: options.history,
      gateOutcomes: options.gateOutcomes,
      policy,
      baseUrl,
      now: options.now,
      error: `ST-129.9: Ollama недоступна (${err instanceof Error ? err.message : String(err)}).`,
    });
  }
}

/** Текст для логов и карточки дашборда. */
export function formatLocalModelsStatus(status: LocalModelsStatus): string {
  const models = status.models.length
    ? status.models
        .map((model) => `${model.name}: ctx=${model.contextLength ?? "?"}, VRAM=${model.sizeVram}`)
        .join("; ")
    : "нет загруженных моделей";
  const rates = status.passRates
    .map((rate) => `${rate.taskType} ${Math.round(rate.passRate * 100)}% (${rate.runs})`)
    .join("; ");
  const queueLine = status.queue
    ? `ST-143.5: очередь single-flight активно ${status.queue.active}, ожидают ${status.queue.pending} (max ${status.queue.maxConcurrent}); раннер: ${(status.runnerModels ?? status.models.map((model) => model.name)).length} мод.; защищены: ${(status.protectedModels ?? []).join(", ") || "—"}`
    : null;
  return [
    `ST-129.9: локальные модели ${status.available ? "доступны" : "недоступны"}`,
    models,
    `токен/с: ${status.tokensPerSecond ?? "—"}`,
    `pass-rate: ${rates || "—"}`,
    ...(queueLine ? [queueLine] : []),
    ...status.warnings,
  ].join("\n");
}
