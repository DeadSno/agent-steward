/**
 * S-3: публичная метрика объективных гейтов и сэкономленных токенов.
 *
 * Принцип: оценка надёжности строится ТОЛЬКО по проверяемым фактам —
 * исходам гейтов, помеченным `objective: true`, и истории запусков (токены и
 * записанная стоимость). Самооценка модели (`objective: false`) попадает в
 * отчёт, но не в score. Экономия токенов — контрфактическая ОЦЕНКА по методике
 * `docs/SAVINGS.md`, поэтому метрика всегда несёт ссылку на методику и размер
 * выборки. Модуль чистый: без БД, HTTP, ОС и `@opencode-*`.
 */

import {
  computeSavings,
  type SavingsRecord,
  type SavingsReport,
  type VerificationCheck,
} from "./savings.js";

/** Версия формата — меняется при изменении формулы или semantics полей. */
export const RELIABILITY_SCORECARD_VERSION = "1.0";

/** Идентификатор формата для Machine-readable отчётов. */
export const RELIABILITY_SCORECARD_FORMAT = "agent-steward.reliability-scorecard";

/** Методика, которую показывают рядом с метрикой. */
export const RELIABILITY_SCORECARD_METHODOLOGY_URL =
  "https://github.com/DeadSno/agent-steward/blob/main/docs/RELIABILITY.md#methodology";

/** Минимум объективных гейтов, при котором score вообще публикуется. */
export const MIN_OBJECTIVE_GATES_FOR_SCORE = 3;

/** Вес объективных гейтов в итоговом score. */
export const GATE_WEIGHT = 0.7;

/** Вес доли сэкономленных токенов в итоговом score. */
export const TOKEN_WEIGHT = 0.3;

/**
 * Исход одного гейта. `objective: true` означает, что решение вынесено кодом
 * (команда/тест/проверка источника), а не текстом модели по её словам.
 */
/**
 * ST-59.3: откуда взят исход гейта. `measured` — реальный замер прогона,
 * `synthetic` — модельный/демо-корпус, `declared` — происхождение не указано.
 * По умолчанию считается `declared`: синтетику нельзя выдавать за измерение.
 */
export type GateEvidence = "measured" | "synthetic" | "declared";

/** ST-59.3: каково происхождение обоих окон тренда. */
export type FirstPassTrendEvidence = "measured" | "synthetic" | "mixed" | "declared";

export interface ReliabilityGateOutcome {
  taskName: string;
  passed: boolean;
  objective?: boolean;
  /** Попытки до успеха; 1 = успех с первой попытки. */
  attempts?: number;
  /** Произвольная метка источника для отладки (не влияет на score). */
  source?: string;
  /** ST-59.3: происхождение исхода; по умолчанию `declared`. */
  evidence?: GateEvidence;
  /**
   * ST-60.2: гейт потребовал эскалации (cloud / escalated-to в routeReason).
   * Флаг влияет только на `escalationRate`, не на `score`.
   */
  escalated?: boolean;
}

/** Входные данные.scorecards: история запусков и исходы гейтов. */
export interface ReliabilityScorecardInput {
  runs?: SavingsRecord[];
  gates?: ReliabilityGateOutcome[];
  /** ST-59.3: предыдущее окно для тренда first_pass_rate. */
  previousGates?: ReliabilityGateOutcome[];
}

/** ST-59.3: дельта first_pass_rate между двумя окнами объективных гейтов. */
export interface FirstPassTrend {
  kind: "first-pass-trend";
  current: number;
  /** null, если предыдущее окно не задано. */
  previous: number | null;
  /** null, если предыдущее окно не задано. */
  delta: number | null;
  sampleSize: { current: number; previous: number };
  evidence: FirstPassTrendEvidence;
  syntheticGates: number;
  /** Явная оговорка: объявленные исходы — не замер на реальных прогонах. */
  note: string;
}

export interface ReliabilityScorecardOptions {
  /** Эталонная цена $/1k токенов; по умолчанию как в savings.ts. */
  referenceCostPer1kTokensUsd?: number;
  /** Сколько строк разбивки по задачам оставить в каждой секции. */
  topLimit?: number;
  /** Порог выборки для publication score. */
  minObjectiveGates?: number;
  /** ST-60.2: уникальные проверки для стоимости верификации (как в savings.ts). */
  verificationChecks?: readonly VerificationCheck[];
  /** ST-60.2: цена одной уникальной проверки, USD. */
  verificationCostPerCheckUsd?: number;
  /** ST-60.2: лимит записей кэша проверок. */
  verificationCacheMaxEntries?: number;
}

export interface GateTaskRow {
  taskName: string;
  objective: number;
  passed: number;
  failed: number;
  passRate: number;
  firstPassRate: number;
}

export interface GateScorecard {
  total: number;
  objective: number;
  subjective: number;
  passed: number;
  failed: number;
  /** passed / objective; 0, если объективных гейтов нет. */
  passRate: number;
  /** Успехи с первой попытки / objective. */
  firstPassRate: number;
  byTask: GateTaskRow[];
}

export interface TokenScorecard {
  /** Завершённые запуски с токенами (включая оплаченные). */
  counted: number;
  /** Токены в контрфактике (стоимость не записана). */
  saved: number;
  /** Токены запусков с записанной стоимостью. */
  paid: number;
  /** saved / counted; 0 без данных. */
  savedShare: number;
}

export interface ReliabilityScorecard {
  kind: "scorecard";
  version: string;
  format: string;
  methodologyUrl: string;
  gates: GateScorecard;
  tokens: TokenScorecard;
  /** Контрфактическая оценка экономии из savings.ts (kind: "estimate"). */
  savings: SavingsReport;
  /**
   * ST-60.2: доля объективных гейтов, потребовавших эскалации.
   * 0, если объективных гейтов нет. Не входит в `score`.
   */
  escalationRate: number;
  /** ST-60.2: стоимость уникальных проверок из savings.ts (без пересчёта). */
  verificationCostUsd: number;
  /** ST-60.2: net-экономия из savings.ts — savedUsd - totalCostUsd - verificationCostUsd. */
  netEconomyUsd: number;
  /** ST-59.3: тренд first_pass_rate только при заданном previousGates. */
  firstPassTrend?: FirstPassTrend;
  /** 0..100 или null, если объективных гейтов меньше порога. */
  score: number | null;
  confidence: "low" | "medium" | "high";
  sampleSize: {
    gates: number;
    runs: number;
    tokens: number;
  };
}

function positiveNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function roundRate(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

function validateGate(gate: ReliabilityGateOutcome, index: number): void {
  if (gate === null || typeof gate !== "object") {
    throw new Error(`S-3: гейт #${index} должен быть объектом.`);
  }
  if (
    gate.evidence !== undefined &&
    gate.evidence !== "measured" &&
    gate.evidence !== "synthetic" &&
    gate.evidence !== "declared"
  ) {
    throw new Error(`S-3: у гейта #${index} неизвестное evidence.`);
  }
  if (typeof gate.taskName !== "string" || gate.taskName.trim() === "") {
    throw new Error(`S-3: у гейта #${index} пустой taskName.`);
  }
  if (typeof gate.passed !== "boolean") {
    throw new Error(`S-3: у гейта #${index} passed должен быть boolean.`);
  }
  if (gate.objective !== undefined && typeof gate.objective !== "boolean") {
    throw new Error(`S-3: у гейта #${index} objective должен быть boolean.`);
  }
  if (gate.escalated !== undefined && typeof gate.escalated !== "boolean") {
    throw new Error(`S-3: у гейта #${index} escalated должен быть boolean.`);
  }
  if (
    gate.attempts !== undefined &&
    (!Number.isInteger(gate.attempts) || gate.attempts < 1)
  ) {
    throw new Error(`S-3: у гейта #${index} attempts должен быть целым ≥ 1.`);
  }
}

/**
 * ST-59.3: считает first_pass_rate по объективным гейтам одного окна и
 * разделяет происхождение, чтобы синтетика не выдавалась за замер.
 */
function firstPassWindow(gates: readonly ReliabilityGateOutcome[]): {
  rate: number;
  objective: number;
  synthetic: number;
  measured: number;
} {
  const objective = gates.filter((gate) => gate.objective === true);
  const firstPass = objective.filter(
    (gate) => gate.passed && (gate.attempts === undefined || gate.attempts === 1),
  ).length;
  return {
    rate: objective.length > 0 ? roundRate(firstPass / objective.length) : 0,
    objective: objective.length,
    synthetic: objective.filter((gate) => gate.evidence === "synthetic").length,
    measured: objective.filter((gate) => gate.evidence === "measured").length,
  };
}

function buildFirstPassTrend(
  current: readonly ReliabilityGateOutcome[],
  previousGates: readonly ReliabilityGateOutcome[],
): FirstPassTrend {
  previousGates.forEach((gate, index) => validateGate(gate, index));
  const now = firstPassWindow(current);
  const before = firstPassWindow(previousGates);
  const syntheticGates = now.synthetic + before.synthetic;
  const allMeasured =
    now.objective > 0 &&
    before.objective > 0 &&
    now.measured === now.objective &&
    before.measured === before.objective;
  const allSynthetic =
    now.objective > 0 &&
    before.objective > 0 &&
    now.synthetic === now.objective &&
    before.synthetic === before.objective;
  const evidence: FirstPassTrendEvidence = allMeasured
    ? "measured"
    : allSynthetic
      ? "synthetic"
      : syntheticGates > 0
        ? "mixed"
        : "declared";
  return {
    kind: "first-pass-trend",
    current: now.rate,
    previous: before.rate,
    delta: roundRate(now.rate - before.rate),
    sampleSize: { current: now.objective, previous: before.objective },
    evidence,
    syntheticGates,
    note: allMeasured
      ? "Тренд посчитан по объективным гейтам с подтверждённым измерением прогонов."
      : "Тренд посчитан по объявленным исходам гейтов: это НЕ замер на реальных прогонах. Синтетические исходы не выдаются за измерение.",
  };
}

/**
 * Собирает публичный scorecard. Возвращает детерминированный JSON-объект:
 * оба входа не мутируются, порядок строк фиксирован сортировкой.
 */
export function buildReliabilityScorecard(
  input: ReliabilityScorecardInput,
  options: ReliabilityScorecardOptions = {},
): ReliabilityScorecard {
  if (input === null || typeof input !== "object") {
    throw new Error("S-3: нужен объект с полями runs и gates.");
  }
  const runs = input.runs ?? [];
  const gates = input.gates ?? [];
  const previousGates = input.previousGates ?? [];
  if (!Array.isArray(runs) || !Array.isArray(gates) || !Array.isArray(previousGates)) {
    throw new Error("S-3: runs, gates и previousGates должны быть массивами.");
  }
  gates.forEach(validateGate);

  const topLimit = Math.max(1, Math.floor(options.topLimit ?? 10));
  const minObjectiveGates = Number.isInteger(options.minObjectiveGates) &&
    (options.minObjectiveGates!) >= 1
    ? (options.minObjectiveGates!)
    : MIN_OBJECTIVE_GATES_FOR_SCORE;

  const savings = computeSavings(runs, {
    referenceCostPer1kTokensUsd: options.referenceCostPer1kTokensUsd,
    topLimit,
    verificationChecks: options.verificationChecks,
    verificationCostPerCheckUsd: options.verificationCostPerCheckUsd,
    verificationCacheMaxEntries: options.verificationCacheMaxEntries,
  });

  let counted = 0;
  let paid = 0;
  for (const record of runs) {
    if (String(record?.status ?? "") === "running") continue;
    const tokens = positiveNumber(record?.tokens);
    if (tokens <= 0) continue;
    counted += tokens;
    if (positiveNumber(record?.costUsd) > 0) paid += tokens;
  }
  const saved = savings.tokens;
  const savedShare = counted > 0 ? saved / counted : 0;
  const tokens: TokenScorecard = {
    counted,
    saved,
    paid,
    savedShare: roundRate(savedShare),
  };

  const objective = gates.filter((gate) => gate.objective === true);
  const passed = objective.filter((gate) => gate.passed).length;
  const firstPass = objective.filter(
    (gate) => gate.passed && (gate.attempts === undefined || gate.attempts === 1),
  ).length;
  const passRate = objective.length > 0 ? passed / objective.length : 0;
  const firstPassRate = objective.length > 0 ? firstPass / objective.length : 0;
  // ST-60.2: эскалации считаем по тем же объективным гейтам, что и passRate.
  const escalated = objective.filter((gate) => gate.escalated === true).length;
  const escalationRate = objective.length > 0 ? roundRate(escalated / objective.length) : 0;
  const byTask = new Map<string, GateTaskRow>();
  for (const gate of objective) {
    const key = gate.taskName.trim();
    const row = byTask.get(key) ?? {
      taskName: key,
      objective: 0,
      passed: 0,
      failed: 0,
      passRate: 0,
      firstPassRate: 0,
    };
    row.objective += 1;
    if (gate.passed) row.passed += 1;
    else row.failed += 1;
    byTask.set(key, row);
  }
  for (const gate of objective) {
    const row = byTask.get(gate.taskName.trim());
    if (!row) continue;
    row.firstPassRate = row.passed > 0
      ? roundRate(
        objective.filter(
          (item) =>
            item.taskName.trim() === row.taskName &&
              item.passed &&
              (item.attempts === undefined || item.attempts === 1),
        ).length / row.objective,
      )
      : 0;
    row.passRate = roundRate(row.passed / row.objective);
  }
  const gateRows = [...byTask.values()]
    .sort((a, b) => b.objective - a.objective || a.taskName.localeCompare(b.taskName))
    .slice(0, topLimit);

  const gatesScorecard: GateScorecard = {
    total: gates.length,
    objective: objective.length,
    subjective: gates.length - objective.length,
    passed,
    failed: objective.length - passed,
    passRate: roundRate(passRate),
    firstPassRate: roundRate(firstPassRate),
    byTask: gateRows,
  };

  const hasSample = objective.length >= minObjectiveGates;
  const score = hasSample
    ? roundScore(100 * (GATE_WEIGHT * passRate + TOKEN_WEIGHT * savedShare))
    : null;
  const confidence: ReliabilityScorecard["confidence"] = !hasSample
    ? "low"
    : objective.length >= 20 && savings.runs >= 20
      ? "high"
      : "medium";

  return {
    kind: "scorecard",
    version: RELIABILITY_SCORECARD_VERSION,
    format: RELIABILITY_SCORECARD_FORMAT,
    methodologyUrl: RELIABILITY_SCORECARD_METHODOLOGY_URL,
    gates: gatesScorecard,
    tokens,
    savings,
    escalationRate,
    verificationCostUsd: savings.verificationCostUsd,
    netEconomyUsd: savings.netEconomyUsd,
    ...(previousGates.length > 0
      ? { firstPassTrend: buildFirstPassTrend(gates, previousGates) }
      : {}),
    score,
    confidence,
    sampleSize: { gates: objective.length, runs: savings.runs, tokens: counted },
  };
}
