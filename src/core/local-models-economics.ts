/**
 * ST-129.19: экономика локальных моделей для дашборда.
 *
 * Модуль чистый: получает уже прочитанные из БД `history` и `gate_outcomes`,
 * не обращается к Ollama и не требует ручного `ollama ps`. Отвечает на вопрос
 * «какая модель под какой класс задач и сколько экономит»: скорость (ток/с),
 * pass-rate по классам, доля отказов `ctx_overflow` / `toolCallInvalid` / `stall`,
 * оценка сэкономленных долларов против облака, распределение по моделям и
 * пресетам, тренд по дням и срезы за 7/30 дней.
 */
import { classifyExecutionPlace, recordDate, type AnalyticsRecord } from "./analytics.js";
import { CLOUD_REFERENCE_COST_PER_1K_TOKENS_USD, SAVINGS_METHODOLOGY_URL, type SavingsRecord } from "./savings.js";
import type { LedgerConsistencyReport } from "./savings-ledger.js";
import { classifyDegradationTrigger, type DegradationTrigger } from "./degradation-ladder.js";
import { inferTaskClassFromTools } from "./model-profile.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Запись истории, нужная экономике локальных моделей. */
export interface LocalEconomicsRecord extends AnalyticsRecord {
  /** Пресет инструментов (ST-129.12) сохраняется в истории как список инструментов. */
  allowedTools?: string[] | null;
}

/** Строка ledger-а gate_outcomes, нужная экономике локальных моделей. */
export interface LocalEconomicsGateOutcome {
  taskType?: string | null;
  modelVersion?: string | null;
  executor?: string | null;
  routeSource?: string | null;
  routeReason?: string | null;
  verdict?: string | null;
  attemptsToPass?: number | null;
  firstPass?: number | null;
  tokens?: number | null;
  costUsd?: number | null;
  gateDurationMs?: number | null;
  createdAt?: string | null;
}

export interface LocalModelEconomicsRow {
  model: string;
  runs: number;
  tokens: number;
  spentUsd: number;
  savedUsd: number;
  tokensPerSecond: number | null;
  /** Pass-rate из gate_outcomes по этой модели (0..1) или null, если замеров нет. */
  passRate: number | null;
  passRuns: number;
}

export interface LocalClassRow {
  taskType: string;
  runs: number;
  passes: number;
  passRate: number;
}

export interface LocalFailureShare {
  trigger: DegradationTrigger;
  count: number;
  /** Доля среди локальных провалов (0..1). */
  share: number;
}

export interface LocalPresetRow {
  preset: string;
  runs: number;
}

export interface LocalTrendPoint {
  date: string;
  localRuns: number;
  tokens: number;
  savedUsd: number;
  tokensPerSecond: number | null;
}

export interface LocalEconomicsWindow {
  days: number;
  localRuns: number;
  tokens: number;
  spentUsd: number;
  savedUsd: number;
  tokensPerSecond: number | null;
}

export interface LocalModelsEconomicsReport {
  generatedAt: string;
  windowDays: number;
  referenceCostPer1kTokensUsd: number;
  /** B-2: источник токенов для «saved$» — урезанная история или прочный ledger. */
  savingsSource: "history" | "gate_outcomes.ledger";
  /** Методика рядом с оценкой (та же, что в ANALYTICS и weekly). */
  methodologyUrl: string;
  /** B-2: согласованность history / runs / gate_outcomes за то же окно. */
  ledgerConsistency?: LedgerConsistencyReport;
  totals: {
    localRuns: number;
    cloudRuns: number;
    localTokens: number;
    localSpentUsd: number;
    savedUsd: number;
    tokensPerSecond: number | null;
    failureRuns: number;
    /** Локальные запуски с токенами и длительностью — база для ток/с. */
    measuredRuns: number;
  };
  windows: LocalEconomicsWindow[];
  models: LocalModelEconomicsRow[];
  classes: LocalClassRow[];
  failures: LocalFailureShare[];
  presets: LocalPresetRow[];
  trend: LocalTrendPoint[];
  warnings: string[];
}

export interface BuildLocalModelsEconomicsInput {
  history?: readonly LocalEconomicsRecord[];
  gateOutcomes?: readonly LocalEconomicsGateOutcome[];
  /** Окно анализа в днях (по умолчанию 30, clamp 1..365). */
  days?: number;
  /** Опорный момент (для тестов). */
  now?: Date;
  /** Эталонная облачная цена за 1k токенов; по умолчанию 0.01 USD (как в savings). */
  referenceCostPer1kTokensUsd?: number;
  /** B-2: строки runs — только для согласованности с ledger. */
  runs?: readonly { id?: string | null; status?: string | null; startedAt?: string | null }[];
  /** B-2: записи для «saved$» из runs + gate_outcomes вместо урезанной истории. */
  savingsRecords?: readonly SavingsRecord[];
  /** B-2: отчёт о согласованности источников за то же окно. */
  ledgerConsistency?: LedgerConsistencyReport;
}

function utcDayKey(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

function positiveNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function roundUsd(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}

function roundRate(value: number): number {
  return Math.round(value * 1e3) / 1e3;
}

function computeTokensPerSecond(tokens: number, durationMs: number): number | null {
  return tokens > 0 && durationMs > 0 ? Math.round((tokens / (durationMs / 1000)) * 10) / 10 : null;
}

/** Итоги одного из срезов (7 или 30 дней) — накапливаются в общем проходе. */
interface WindowAccumulator extends LocalEconomicsWindow {
  startKey: string;
  tokens: number;
  durationMs: number;
}

function emptyWindow(days: number, startKey: string): WindowAccumulator {
  return {
    days,
    startKey,
    localRuns: 0,
    tokens: 0,
    spentUsd: 0,
    savedUsd: 0,
    tokensPerSecond: null,
    durationMs: 0,
  };
}

/** Локальный провал, который стоит объяснить триггером деградации. */
function isFailureStatus(status: string): boolean {
  return status !== "success" && status !== "partial" && status !== "skipped" && status !== "interrupted";
}

/**
 * Строит отчёт экономики локальных моделей.
 *
 * - Модели, токены, скорость и экономия — из `history` (записи с локальной моделью).
 * - Pass-rate по классам и пресетам — из `gate_outcomes` (вердикты гейта).
 * - «Сэкономлено» — контрфактика: те же токены по эталонной облачной цене минус
 *   фактически записанная стоимость. Это оценка, как и `computeSavings`.
 */
export function buildLocalModelsEconomics(input: BuildLocalModelsEconomicsInput = {}): LocalModelsEconomicsReport {
  const days = Math.max(1, Math.min(365, Math.floor(Number(input.days) || 30)));
  const now = input.now ?? new Date();
  const reference = positiveNumber(input.referenceCostPer1kTokensUsd) || CLOUD_REFERENCE_COST_PER_1K_TOKENS_USD;
  const startKey = utcDayKey(now.getTime() - (days - 1) * DAY_MS);

  const trendDays = Math.min(days, 30);
  const trendStartKey = utcDayKey(now.getTime() - (trendDays - 1) * DAY_MS);
  const trend = new Map<string, { localRuns: number; tokens: number; savedUsd: number; durationMs: number }>();
  for (let offset = trendDays - 1; offset >= 0; offset -= 1) {
    trend.set(utcDayKey(now.getTime() - offset * DAY_MS), {
      localRuns: 0,
      tokens: 0,
      savedUsd: 0,
      durationMs: 0,
    });
  }

  const windows = [7, 30]
    .filter((windowDays) => windowDays <= days || windowDays === 7)
    .map((windowDays) => emptyWindow(windowDays, utcDayKey(now.getTime() - (windowDays - 1) * DAY_MS)));

  const byModel = new Map<
    string,
    { runs: number; tokens: number; spentUsd: number; savedUsd: number; durationMs: number }
  >();
  const failures = new Map<DegradationTrigger, number>();
  const presetGroups = new Map<string, number>();

  let localRuns = 0;
  let cloudRuns = 0;
  let localTokens = 0;
  let localSpentUsd = 0;
  let savedUsd = 0;
  let failureRuns = 0;
  let measuredRuns = 0;
  let localDurationMs = 0;

  for (const record of input.history ?? []) {
    const status = String(record.status ?? "");
    if (status === "running") continue;
    const date = recordDate(record);
    if (!date || date < startKey) continue;

    if (classifyExecutionPlace(record) !== "local") {
      cloudRuns += 1;
      continue;
    }

    const tokens = positiveNumber(record.tokens);
    // Локальный прогон почти всегда без записанной стоимости: берём только факт,
    // чтобы оценка «сэкономлено» не вычитала синтетическую стоимость из analytics.
    const spent = positiveNumber(record.costUsd);
    const counterfactual = (tokens / 1000) * reference;
    // B-2: при ledger-источнике история участвует только в счётчиках прогонов,
    // а не в деньгах — иначе урезанные строки дали бы заниженную оценку.
    const recordSaved = input.savingsRecords ? 0 : Math.max(0, counterfactual - spent);
    const recordSpent = input.savingsRecords ? 0 : spent;
    const durationMs = positiveNumber(record.durationMs);

    localRuns += 1;
    localTokens += tokens;
    localSpentUsd += recordSpent;
    savedUsd += recordSaved;
    if (tokens > 0 && durationMs > 0) measuredRuns += 1;
    localDurationMs += durationMs;

    const modelName = String(record.model ?? "").trim() || "(default)";
    const model = byModel.get(modelName) ?? {
      runs: 0,
      tokens: 0,
      spentUsd: 0,
      savedUsd: 0,
      durationMs: 0,
    };
    model.runs += 1;
    model.tokens += tokens;
    model.spentUsd += recordSpent;
    model.savedUsd += recordSaved;
    model.durationMs += durationMs;
    byModel.set(modelName, model);

    // Пресет = класс задачи, выведенный из белого списка инструментов (ST-129.12).
    const preset = inferTaskClassFromTools(record.allowedTools);
    presetGroups.set(preset, (presetGroups.get(preset) ?? 0) + 1);

    if (date >= trendStartKey) {
      const point = trend.get(date);
      if (point) {
        point.localRuns += 1;
        point.tokens += tokens;
        point.savedUsd += recordSaved;
        point.durationMs += durationMs;
      }
    }

    for (const window of windows) {
      if (date < window.startKey) continue;
      window.localRuns += 1;
      window.tokens += tokens;
      window.spentUsd += recordSpent;
      window.savedUsd += recordSaved;
      window.durationMs += durationMs;
    }

    if (isFailureStatus(status)) {
      failureRuns += 1;
      const trigger = classifyDegradationTrigger({ error: record.error ?? "" });
      failures.set(trigger, (failures.get(trigger) ?? 0) + 1);
    }
  }

  // B-2: деньги считаются по прочному ledger-у (runs + gate_outcomes), а не по
  //history, которую чистит ретеншн. Та же методика, что в ANALYTICS и weekly.
  if (input.savingsRecords) {
    for (const record of input.savingsRecords) {
      if (String(record.status ?? "") === "running" || record.escalated === true) continue;
      const parsed = Date.parse(String(record.startedAt ?? ""));
      if (!Number.isFinite(parsed)) continue;
      const date = utcDayKey(parsed);
      if (date < startKey) continue;
      const tokens = positiveNumber(record.tokens);
      if (tokens <= 0) continue;
      const spent = positiveNumber(record.costUsd);
      const saved = Math.max(0, (tokens / 1000) * reference - spent);
      const modelName = String(record.model ?? "").trim() || "(default)";

      localSpentUsd += spent;
      savedUsd += saved;
      const model = byModel.get(modelName) ?? {
        runs: 0,
        tokens: 0,
        spentUsd: 0,
        savedUsd: 0,
        durationMs: 0,
      };
      model.spentUsd += spent;
      model.savedUsd += saved;
      byModel.set(modelName, model);

      if (date >= trendStartKey) {
        const point = trend.get(date);
        if (point) {
          point.savedUsd += saved;
          point.tokens += tokens;
        }
      }
      for (const window of windows) {
        if (date < window.startKey) continue;
        window.spentUsd += spent;
        window.savedUsd += saved;
        window.tokens += tokens;
      }
    }
  }

  const classGroups = new Map<string, { runs: number; passes: number }>();
  const modelPass = new Map<string, { runs: number; passes: number }>();

  for (const row of input.gateOutcomes ?? []) {
    const createdTime = Date.parse(String(row.createdAt ?? ""));
    if (Number.isFinite(createdTime) && utcDayKey(createdTime) < startKey) continue;

    const taskType = String(row.taskType ?? "").trim() || "unknown";
    const group = classGroups.get(taskType) ?? { runs: 0, passes: 0 };
    group.runs += 1;
    if (row.verdict === "pass") group.passes += 1;
    classGroups.set(taskType, group);

    const modelName = String(row.modelVersion ?? "").trim();
    if (modelName) {
      const pass = modelPass.get(modelName) ?? { runs: 0, passes: 0 };
      pass.runs += 1;
      if (row.verdict === "pass") pass.passes += 1;
      modelPass.set(modelName, pass);
    }
  }

  const modelRows = [...byModel.entries()]
    .map(([model, row]) => {
      const pass = modelPass.get(model) ?? lowerCaseLookup(modelPass, model);
      return {
        model,
        runs: row.runs,
        tokens: row.tokens,
        spentUsd: roundUsd(row.spentUsd),
        savedUsd: roundUsd(row.savedUsd),
        tokensPerSecond: computeTokensPerSecond(row.tokens, row.durationMs),
        passRate: pass && pass.runs > 0 ? roundRate(pass.passes / pass.runs) : null,
        passRuns: pass ? pass.runs : 0,
      };
    })
    .sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model));

  const classRows = [...classGroups.entries()]
    .map(([taskType, group]) => ({
      taskType,
      runs: group.runs,
      passes: group.passes,
      passRate: group.runs > 0 ? roundRate(group.passes / group.runs) : 0,
    }))
    .sort((a, b) => a.taskType.localeCompare(b.taskType));

  const failureRows = [...failures.entries()]
    .map(([trigger, count]) => ({
      trigger,
      count,
      share: failureRuns > 0 ? roundRate(count / failureRuns) : 0,
    }))
    .sort((a, b) => b.count - a.count || a.trigger.localeCompare(b.trigger));

  const presetRows = [...presetGroups.entries()]
    .map(([preset, runs]) => ({ preset, runs }))
    .sort((a, b) => b.runs - a.runs || a.preset.localeCompare(b.preset));

  const trendRows = [...trend.entries()]
    .map(([date, point]) => ({
      date,
      localRuns: point.localRuns,
      tokens: point.tokens,
      savedUsd: roundUsd(point.savedUsd),
      tokensPerSecond: computeTokensPerSecond(point.tokens, point.durationMs),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const warnings: string[] = [];
  if (localRuns === 0) warnings.push("ST-129.19: в окне нет локальных запусков — экономику считать не по чему.");
  if (localRuns > 0 && measuredRuns === 0) {
    warnings.push("ST-129.19: у локальных запусков нет токенов/длительности — ток/с недоступен.");
  }
  if (failureRuns > 0) {
    const top = failureRows[0];
    warnings.push(`ST-129.19: ${failureRuns} локальных провалов, чаще всего ${top.trigger} (${top.count}).`);
  }
  if (input.ledgerConsistency) warnings.push(...input.ledgerConsistency.warnings);

  return {
    generatedAt: new Date(now.getTime()).toISOString(),
    windowDays: days,
    referenceCostPer1kTokensUsd: reference,
    savingsSource: input.savingsRecords ? "gate_outcomes.ledger" : "history",
    methodologyUrl: SAVINGS_METHODOLOGY_URL,
    ledgerConsistency: input.ledgerConsistency,
    totals: {
      localRuns,
      cloudRuns,
      localTokens,
      localSpentUsd: roundUsd(localSpentUsd),
      savedUsd: roundUsd(savedUsd),
      tokensPerSecond: computeTokensPerSecond(localTokens, localDurationMs),
      failureRuns,
      measuredRuns,
    },
    windows: windows.map((window) => ({
      days: window.days,
      localRuns: window.localRuns,
      tokens: window.tokens,
      spentUsd: roundUsd(window.spentUsd),
      savedUsd: roundUsd(window.savedUsd),
      tokensPerSecond: computeTokensPerSecond(window.tokens, window.durationMs),
    })),
    models: modelRows,
    classes: classRows,
    failures: failureRows,
    presets: presetRows,
    trend: trendRows,
    warnings,
  };
}

/** Регистронезависимый поиск модели в map pass-rate. */
function lowerCaseLookup(
  source: Map<string, { runs: number; passes: number }>,
  model: string,
): { runs: number; passes: number } | undefined {
  const target = model.toLowerCase();
  for (const [key, value] of source) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

/** Текст для логов и проверки контракта. */
export function formatLocalModelsEconomics(report: LocalModelsEconomicsReport): string {
  const models = report.models
    .map(
      (row) =>
        `${row.model}: ${row.runs} зап., ${row.tokens} ток., ${row.tokensPerSecond ?? "—"} ток/с, ` +
        `${row.passRate != null ? Math.round(row.passRate * 100) + "%" : "—"}, $${row.savedUsd}`,
    )
    .join("; ");
  const failures = report.failures.map((row) => `${row.trigger} ${row.count}`).join("; ");
  return [
    `ST-129.19: локальные ${report.totals.localRuns} прогонов, ${report.totals.localTokens} токенов, ` +
      `${report.totals.tokensPerSecond ?? "—"} ток/с, сэкономлено $${report.totals.savedUsd}`,
    models || "моделей нет",
    `провалы: ${failures || "—"}`,
    ...report.warnings,
  ].join("\n");
}
