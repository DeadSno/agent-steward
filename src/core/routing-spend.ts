/**
 * PROD-4: read-only отчёты «Routing & Spend» для дашборда.
 *
 * Модуль живёт здесь, а не в `src/index.ts` (инвариант ST-88.1), и не знает
 * про HTTP: сервер только вызывает `buildRoutingReport` / `buildSpendReport`
 * и отдаёт результат как JSON. Все источники данных инъективны, чтобы
 * физически проверять отчёты на пустой/сломанной БД и на сегодняшней БД.
 *
 * Гарантии:
 *  - только чтение: никаких setSetting/saveTask/runTask;
 *  - `providerCacheMark` (произвольная строка владельца) не попадает в ответ —
 *    наружу идёт только булево `configured`;
 *  - произвольные строки (routeReason/taskType/modelVersion) урезаются и
 *    очищаются от похожих на секреты подстрок; UI дополнительно экранирует;
 *  - строки cloud с неизвестной ценой остаются `costUsd: null` и считаются
 *    отдельным счётчиком unknown (PROD-20), никогда не превращаясь в 0.
 */
import { getCloudSpendCapConfig, evaluateCloudSpendCap, sumCloudSpendUsd } from "./cloud-spend-cap.js";
import type { CloudSpendCapConfig, CloudSpendCapEvaluation, CloudSpendSummary } from "./cloud-spend-cap.js";
import { getRoutingConfig } from "./routing-config.js";
import type { RoutingConfig } from "./routing-config.js";
import { listAllGateOutcomes } from "../db/runs-repo.js";
import type { GateOutcomeRecord } from "../db/runs-repo.js";
import { listCapabilities } from "../db/capability-repo.js";
import type { CapabilityRecord } from "../db/capability-repo.js";
import { buildLedgerRouterV2Records } from "./dataset-export.js";
import { evaluateHybridRouterV2Calibration } from "./hybrid-router-v2.js";
import type { HybridRouterV2CalibrationRecommendation, HybridRouterV2CalibrationWeekRow } from "./hybrid-router-v2.js";

export const ROUTING_SPEND_SCHEMA_VERSION = 1;
const MAX_TEXT = 200;
const MAX_DECISIONS = 20;
const MAX_CAPABILITIES = 50;
const MAX_UNKNOWN_ROWS = 20;

interface SafeTextOptions {
  max?: number;
}

/** Урезает и маскирует произвольную строку из БД перед отдачей в API/UI. */
export function safeText(value: unknown, options: SafeTextOptions = {}): string | null {
  if (typeof value !== "string") return null;
  const max = options.max ?? MAX_TEXT;
  const masked = value
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/gi, "[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer [redacted]")
    .replace(/\b(api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,;]{4,}/gi, "$1=[redacted]")
    .replace(/[\u0000-\u001f\u007f]/g, " ");
  return masked.length > max ? `${masked.slice(0, max)}…` : masked;
}

function errorText(err: unknown): string {
  if (err instanceof Error) return safeText(err.message, { max: 200 }) ?? "ошибка";
  return "недоступно";
}

export interface RoutingSettingsView {
  exploreBudget: RoutingConfig["exploreBudget"];
  deadlineAware: boolean;
  uncertaintyAbstain: boolean;
  betaCiWidthMax: number | null;
  /** PROD-4: только факт наличия метки, не само значение. */
  providerCacheMarkConfigured: boolean;
  vramProbe: boolean;
}

export interface RoutingCapabilityView {
  taskType: string;
  model: string | null;
  runsTotal: number;
  successRate: number;
  effectiveSuccessRate: number;
  avgCostUsd: number | null;
  target: "local" | "cloud" | "review";
}

export interface RoutingDecisionView {
  runId: string | null;
  stepName: string | null;
  taskType: string | null;
  executor: string | null;
  routeReason: string | null;
  verdict: string | null;
  tokens: number | null;
  costUsd: number | null;
  createdAt: string | null;
}

export interface CalibrationProposalView {
  generatedAt: string;
  sampleCount: number;
  applicableSamples: number;
  recommendation: HybridRouterV2CalibrationRecommendation;
  /** Только предложение: never applied, requiresPolicy всегда true. */
  applied: false;
  requiresPolicy: true;
  weekly: HybridRouterV2CalibrationWeekRow[];
  caveats: string[];
}

export interface RoutingReport {
  schemaVersion: number;
  generatedAt: string;
  available: boolean;
  error: string | null;
  settings: RoutingSettingsView | null;
  capabilityMap: RoutingCapabilityView[];
  recentDecisions: RoutingDecisionView[];
  weeklyCalibration: CalibrationProposalView | null;
  empty: { capabilities: boolean; decisions: boolean; calibration: boolean };
}

export interface SpendReport {
  schemaVersion: number;
  generatedAt: string;
  available: boolean;
  error: string | null;
  config: CloudSpendCapConfig;
  summary: CloudSpendSummary | null;
  evaluation: CloudSpendCapEvaluation | null;
  /** PROD-20: cloud-строки без цены показываются как null, а не 0. */
  unknownCostRows: { taskType: string | null; routeReason: string | null; createdAt: string | null; costUsd: null }[];
  empty: boolean;
}

export interface RoutingSpendDeps {
  now: () => Date;
  getRoutingConfig: () => RoutingConfig;
  getCloudSpendCapConfig: () => CloudSpendCapConfig;
  listAllGateOutcomes: () => GateOutcomeRecord[];
  listCapabilities: (limit?: number) => CapabilityRecord[];
  buildCalibration: (
    rows: GateOutcomeRecord[],
    now: Date,
  ) => Pick<
    ReturnType<typeof evaluateHybridRouterV2Calibration>,
    "generatedAt" | "sampleCount" | "applicableSamples" | "recommendation" | "weekly"
  >;
}

/** Реальные источники данных: сервер использует именно их. */
export function createRoutingSpendEnvironment(): RoutingSpendDeps {
  return {
    now: () => new Date(),
    getRoutingConfig,
    getCloudSpendCapConfig,
    listAllGateOutcomes,
    listCapabilities,
    buildCalibration: (rows, now) => {
      const report = evaluateHybridRouterV2Calibration(buildLedgerRouterV2Records(rows), {
        generatedAt: now,
      });
      return {
        generatedAt: report.generatedAt,
        sampleCount: report.sampleCount,
        applicableSamples: report.applicableSamples,
        recommendation: report.recommendation,
        weekly: report.weekly,
      };
    },
  };
}

function capabilityTarget(record: CapabilityRecord): RoutingCapabilityView["target"] {
  if (record.runsTotal < 3) return "review";
  const rate = Number.isFinite(record.effectiveSuccessRate) ? record.effectiveSuccessRate : record.successRate;
  if (!Number.isFinite(rate)) return "review";
  // Пороги из capability-math: низкий success → cloud, высокий → local.
  if (rate < 0.6) return "cloud";
  if (rate > 0.9) return "local";
  return "review";
}

function safeCapability(record: CapabilityRecord): RoutingCapabilityView {
  return {
    taskType: safeText(record.taskType, { max: 80 }) ?? "unknown",
    model: safeText(record.model, { max: 120 }),
    runsTotal: Number.isFinite(record.runsTotal) ? record.runsTotal : 0,
    successRate: Number.isFinite(record.successRate) ? record.successRate : 0,
    effectiveSuccessRate: Number.isFinite(record.effectiveSuccessRate) ? record.effectiveSuccessRate : 0,
    avgCostUsd: typeof record.avgCostUsd === "number" && Number.isFinite(record.avgCostUsd) ? record.avgCostUsd : null,
    target: capabilityTarget(record),
  };
}

function safeDecision(row: GateOutcomeRecord): RoutingDecisionView {
  return {
    runId: safeText(row.runId, { max: 80 }),
    stepName: safeText(row.stepName, { max: 80 }),
    taskType: safeText(row.taskType, { max: 80 }),
    executor: safeText(row.executor, { max: 40 }),
    routeReason: safeText(row.routeReason, { max: 200 }),
    verdict: safeText(row.verdict, { max: 40 }),
    tokens: typeof row.tokens === "number" && Number.isFinite(row.tokens) ? row.tokens : null,
    costUsd: typeof row.costUsd === "number" && Number.isFinite(row.costUsd) ? row.costUsd : null,
    createdAt: safeText(row.createdAt, { max: 40 }),
  };
}

/** Read-only отчёт по сохранённой конфигурации, capability map и решениям. */
export function buildRoutingReport(deps: RoutingSpendDeps): RoutingReport {
  const now = deps.now();
  const generatedAt = now.toISOString();
  const report: RoutingReport = {
    schemaVersion: ROUTING_SPEND_SCHEMA_VERSION,
    generatedAt,
    available: true,
    error: null,
    settings: null,
    capabilityMap: [],
    recentDecisions: [],
    weeklyCalibration: null,
    empty: { capabilities: true, decisions: true, calibration: true },
  };
  try {
    const config = deps.getRoutingConfig();
    report.settings = {
      exploreBudget: config.exploreBudget,
      deadlineAware: config.deadlineAware,
      uncertaintyAbstain: config.uncertaintyAbstain,
      betaCiWidthMax: config.betaCiWidthMax,
      providerCacheMarkConfigured:
        typeof config.providerCacheMark === "string" && config.providerCacheMark.trim().length > 0,
      vramProbe: config.vramProbe,
    };
  } catch (err) {
    report.error = errorText(err);
  }
  try {
    report.capabilityMap = deps.listCapabilities(MAX_CAPABILITIES).map(safeCapability);
    report.empty.capabilities = report.capabilityMap.length === 0;
  } catch (err) {
    report.available = false;
    report.error = report.error ?? errorText(err);
  }
  try {
    const rows = deps.listAllGateOutcomes();
    report.recentDecisions = rows
      .slice()
      .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")))
      .slice(0, MAX_DECISIONS)
      .map(safeDecision);
    report.empty.decisions = report.recentDecisions.length === 0;
    if (rows.length > 0) {
      const calibration = deps.buildCalibration(rows, now);
      report.weeklyCalibration = {
        generatedAt: calibration.generatedAt,
        sampleCount: calibration.sampleCount,
        applicableSamples: calibration.applicableSamples,
        recommendation: calibration.recommendation,
        applied: false,
        requiresPolicy: true,
        weekly: calibration.weekly,
        caveats: (calibration.recommendation.caveats ?? []).map((item) => safeText(item, { max: 200 }) ?? ""),
      };
      report.empty.calibration = calibration.sampleCount === 0;
    }
  } catch (err) {
    report.available = false;
    report.error = report.error ?? errorText(err);
  }
  return report;
}

/** Read-only отчёт по облачному расходу, лимитам и unknown-cost строкам. */
export function buildSpendReport(deps: RoutingSpendDeps): SpendReport {
  const now = deps.now();
  const report: SpendReport = {
    schemaVersion: ROUTING_SPEND_SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    available: true,
    error: null,
    config: { weeklyUsdCap: null, monthlyUsdCap: null, unknownShareMax: 0.2 },
    summary: null,
    evaluation: null,
    unknownCostRows: [],
    empty: true,
  };
  try {
    report.config = deps.getCloudSpendCapConfig();
  } catch (err) {
    report.error = errorText(err);
  }
  try {
    const rows = deps.listAllGateOutcomes();
    const summary = sumCloudSpendUsd(rows, now);
    // GateOutcomeRecord структурно совместим с LedgerRouterRow: лишние поля
    // (promptSnapshot, hashes) сюда не попадают — sums читает только цену/дату.
    const evaluation = evaluateCloudSpendCap({
      config: report.config,
      spentWeekUsd: summary.spentWeekUsd,
      spentMonthUsd: summary.spentMonthUsd,
      knownWeek: summary.knownWeek,
      knownMonth: summary.knownMonth,
      unknownWeek: summary.unknownWeek,
      unknownMonth: summary.unknownMonth,
      totalWeek: summary.totalWeek,
      totalMonth: summary.totalMonth,
    });
    report.summary = summary;
    report.evaluation = evaluation;
    report.unknownCostRows = rows
      .filter((row) => {
        const cost = row.costUsd;
        const cloud = row.executor === "cloud" || String(row.routeReason ?? "").includes("escalated-to:cloud");
        return cloud && !(typeof cost === "number" && Number.isFinite(cost));
      })
      .slice(0, MAX_UNKNOWN_ROWS)
      .map((row) => ({
        taskType: safeText(row.taskType, { max: 80 }),
        routeReason: safeText(row.routeReason, { max: 200 }),
        createdAt: safeText(row.createdAt, { max: 40 }),
        costUsd: null,
      }));
    report.empty = summary.totalWeek === 0 && summary.totalMonth === 0;
  } catch (err) {
    report.available = false;
    report.error = report.error ?? errorText(err);
  }
  return report;
}
