/**
 * PROD-13: scoped USD budgets, pre-run cost estimate and provider health.
 *
 * Лимиты задаёт владелец в settings `provider_budgets_v1`. Приоритет
 * (явный): task > workspace > taskClass > global (global — существующий
 * cloud-spend-cap TI-29/PROD-20). Проверяются ВСЕ применимые лимиты:
 * щедрый task-cap не обходит workspace/class/global — удержание при
 * нарушении любого. Оценка будущего запуска строится из ledger и всегда
 * отдаётся со знаменателем и статусом; строка без известной цены не
 * превращается в 0 (непроверяемый расход помечается `unverifiable`).
 * Health-вид строится поверх cooldown-ledger гибрида и всегда сохраняет
 * `lastError` (маскируя секреты): ложный cooldown не прячет причину.
 */
import { getSetting, setSetting } from "../db/settings-repo.js";
import { listAllGateOutcomes, listRuns } from "../db/runs-repo.js";
import type { GateOutcomeRecord, RunRecord } from "../db/runs-repo.js";
import { listHybridProviderCooldowns } from "../db/cooldown-ledger.js";
import type { HybridProviderCooldownRow } from "../db/cooldown-ledger.js";
import {
  evaluateCloudSpendCap,
  getCloudSpendCapConfig,
  sumCloudSpendUsd,
  type CloudSpendCapConfig,
  type CloudSpendCapEvaluation,
  type CloudSpendSummary,
} from "./cloud-spend-cap.js";
import { safeText } from "./routing-spend.js";

export const PROVIDER_BUDGETS_SCHEMA_VERSION = 1;
export const PROVIDER_BUDGETS_SETTING_KEY = "provider_budgets_v1";
/** PROD-20 зеркало: доля cloud-строк без цены внутри окна выше порога → hold. */
export const SCOPED_UNKNOWN_SHARE_MAX = 0.2;

export type ScopedBudgetScope = "task" | "workspace" | "taskClass";

export interface ScopedUsdLimit {
  scope: ScopedBudgetScope;
  key: string;
  usdCap: number;
  windowDays: number;
}

export interface ProviderBudgetsConfig {
  limits: ScopedUsdLimit[];
}

export const DEFAULT_PROVIDER_BUDGETS: ProviderBudgetsConfig = Object.freeze({ limits: [] });

const SCOPE_PRIORITY: Record<ScopedBudgetScope, number> = { task: 0, workspace: 1, taskClass: 2 };
const DAY_MS = 24 * 60 * 60 * 1000;
const round = (value: number): number => Math.round(value * 1e6) / 1e6;
const roundShare = (value: number): number => Math.round(value * 1e3) / 1e3;

export function normalizeProviderBudgetsConfig(
  raw: Partial<ProviderBudgetsConfig> | null | undefined,
): ProviderBudgetsConfig {
  if (!raw) return { limits: [] };
  if (!Array.isArray(raw.limits)) throw new Error("PROD-13: limits должны быть массивом.");
  const seen = new Set<string>();
  const limits: ScopedUsdLimit[] = raw.limits.map((item, index) => {
    const label = `limits[${index}]`;
    if (!item || typeof item !== "object") throw new Error(`PROD-13: ${label} должен быть объектом.`);
    const scope = item.scope;
    if (scope !== "task" && scope !== "workspace" && scope !== "taskClass") {
      throw new Error(`PROD-13: ${label}.scope должен быть task|workspace|taskClass.`);
    }
    const key = typeof item.key === "string" ? item.key.trim() : "";
    if (!key) throw new Error(`PROD-13: ${label}.key не должен быть пустым.`);
    const usdCap = Number(item.usdCap);
    if (!Number.isFinite(usdCap) || usdCap < 0) throw new Error(`PROD-13: ${label}.usdCap должен быть числом ≥0.`);
    const windowDaysRaw = item.windowDays === undefined ? 30 : Number(item.windowDays);
    if (!Number.isInteger(windowDaysRaw) || windowDaysRaw < 1 || windowDaysRaw > 90) {
      throw new Error(`PROD-13: ${label}.windowDays должен быть целым 1..90.`);
    }
    const id = `${scope}:${key}`;
    if (seen.has(id)) throw new Error(`PROD-13: дублирующий лимит ${id}.`);
    seen.add(id);
    return { scope, key, usdCap: round(usdCap), windowDays: windowDaysRaw };
  });
  limits.sort(
    (a, b) => SCOPE_PRIORITY[a.scope] - SCOPE_PRIORITY[b.scope] || a.key.localeCompare(b.key) || a.usdCap - b.usdCap,
  );
  return { limits };
}

export function getProviderBudgetsConfig(): ProviderBudgetsConfig {
  try {
    const raw = getSetting<Partial<ProviderBudgetsConfig> | null>(PROVIDER_BUDGETS_SETTING_KEY, null);
    return normalizeProviderBudgetsConfig(raw);
  } catch {
    return { limits: [] };
  }
}

export function setProviderBudgetsConfig(config: Partial<ProviderBudgetsConfig>): ProviderBudgetsConfig {
  const normalized = normalizeProviderBudgetsConfig(config);
  setSetting(PROVIDER_BUDGETS_SETTING_KEY, normalized);
  return normalized;
}

export function clearProviderBudgetsConfig(): ProviderBudgetsConfig {
  setSetting(PROVIDER_BUDGETS_SETTING_KEY, { limits: [] });
  return { limits: [] };
}

/** Upsert одного лимита (тот же scope+key заменяется); валидация до записи. */
export function upsertScopedLimit(limit: ScopedUsdLimit, current?: ProviderBudgetsConfig): ProviderBudgetsConfig {
  const base = current ?? getProviderBudgetsConfig();
  const next = normalizeProviderBudgetsConfig({
    limits: [...base.limits.filter((l) => !(l.scope === limit.scope && l.key === limit.key.trim())), limit],
  });
  return setProviderBudgetsConfig(next);
}

export function removeScopedLimit(scope: ScopedBudgetScope, key: string): ProviderBudgetsConfig {
  const base = getProviderBudgetsConfig();
  return setProviderBudgetsConfig({
    limits: base.limits.filter((l) => !(l.scope === scope && l.key === key.trim())),
  });
}

/* ------------------------------------------------------------------ */
/* Идентичность строк ledger                                           */
/* ------------------------------------------------------------------ */

export interface ProviderBudgetLedgerRow {
  taskName?: string | null;
  stepName?: string | null;
  taskClass?: string | null;
  taskType?: string | null;
  workspaceId?: string | null;
  repoHash?: string | null;
  featuresSnapshot?: string | null;
  executor?: string | null;
  routeReason?: string | null;
  costUsd?: number | null;
  createdAt?: string | null;
  providerId?: string | null;
  modelVersion?: string | null;
  promptHash?: string | null;
  runId?: string | null;
}

export interface ProviderBudgetIdentity {
  taskName?: string | null;
  stepName?: string | null;
  taskClass?: string | null;
  workspaceId?: string | null;
  repoHash?: string | null;
  providerId?: string | null;
}

function snapshotOf(row: ProviderBudgetLedgerRow): Record<string, unknown> {
  const raw = row.featuresSnapshot;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const obj = parsed as Record<string, unknown>;
    const nested = obj.snapshot;
    if (nested && typeof nested === "object" && !Array.isArray(nested)) return nested as Record<string, unknown>;
    return obj;
  } catch {
    return {};
  }
}

function textValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function rowTaskKeys(row: ProviderBudgetLedgerRow): string[] {
  return [textValue(row.taskName), textValue(row.stepName)].filter((v): v is string => v !== null);
}

export function rowClassKeys(row: ProviderBudgetLedgerRow): string[] {
  const snap = snapshotOf(row);
  return [textValue(row.taskClass), textValue(row.taskType), textValue(snap.taskType)].filter(
    (v): v is string => v !== null,
  );
}

export function rowWorkspaceKeys(row: ProviderBudgetLedgerRow): string[] {
  const snap = snapshotOf(row);
  return [textValue(row.workspaceId), textValue(row.repoHash), textValue(snap.repoHash)].filter(
    (v): v is string => v !== null,
  );
}

export function rowProviderId(row: ProviderBudgetLedgerRow): string | null {
  const explicit = textValue(row.providerId);
  if (explicit) return explicit;
  const snap = snapshotOf(row);
  const fromSnap = textValue(snap.providerId);
  if (fromSnap) return fromSnap;
  const model = textValue(row.modelVersion) ?? textValue(snap.modelId);
  if (model && model.includes("/")) return model.slice(0, model.indexOf("/"));
  return null;
}

export function isCloudLedgerRow(row: ProviderBudgetLedgerRow): boolean {
  return row.executor === "cloud" || (row.routeReason ?? "").includes("escalated-to:cloud");
}

/** Обогащает строки ledger run-идентичностью (taskName/workspaceId по runId). */
export function enrichRowsWithRuns(
  gateRows: readonly GateOutcomeRecord[],
  runs: readonly Pick<RunRecord, "id" | "taskName" | "workspaceId">[],
): { rows: ProviderBudgetLedgerRow[]; runJoinedRows: number } {
  const byId = new Map(runs.map((run) => [run.id, run]));
  let runJoinedRows = 0;
  const rows = gateRows.map((row) => {
    const run = row.runId ? byId.get(row.runId) : undefined;
    if (run) runJoinedRows++;
    return {
      ...row,
      taskName: run?.taskName ?? null,
      workspaceId: run?.workspaceId ?? null,
    };
  });
  return { rows, runJoinedRows };
}

export function rowMatchesLimit(row: ProviderBudgetLedgerRow, limit: ScopedUsdLimit): boolean {
  if (limit.scope === "task") return rowTaskKeys(row).includes(limit.key);
  if (limit.scope === "workspace") return rowWorkspaceKeys(row).includes(limit.key);
  return rowClassKeys(row).includes(limit.key);
}

export function rowMatchesIdentity(row: ProviderBudgetLedgerRow, identity: ProviderBudgetIdentity): boolean {
  const checks: [string | null | undefined, string[]][] = [
    [identity.taskName, rowTaskKeys(row)],
    [identity.stepName, rowTaskKeys(row)],
    [identity.taskClass, rowClassKeys(row)],
    [identity.workspaceId, rowWorkspaceKeys(row)],
    [identity.repoHash, rowWorkspaceKeys(row)],
  ];
  for (const [wanted, keys] of checks) {
    const w = textValue(wanted);
    if (w !== null && !keys.includes(w)) return false;
  }
  const provider = textValue(identity.providerId);
  if (provider !== null && rowProviderId(row) !== provider) return false;
  return true;
}

function limitAppliesToIdentity(limit: ScopedUsdLimit, identity: ProviderBudgetIdentity): boolean {
  if (limit.scope === "task") {
    return [textValue(identity.taskName), textValue(identity.stepName)].includes(limit.key);
  }
  if (limit.scope === "workspace") {
    return [textValue(identity.workspaceId), textValue(identity.repoHash)].includes(limit.key);
  }
  return textValue(identity.taskClass) === limit.key;
}

/* ------------------------------------------------------------------ */
/* Суммы и оценка лимитов                                              */
/* ------------------------------------------------------------------ */

export interface ScopedSpendSum {
  spentUsd: number;
  knownCount: number;
  unknownCount: number;
  totalCount: number;
  windowStartISO: string;
}

export function sumScopedSpendUsd(
  rows: readonly ProviderBudgetLedgerRow[],
  limit: ScopedUsdLimit,
  now: Date = new Date(),
): ScopedSpendSum {
  const startMs = now.getTime() - limit.windowDays * DAY_MS;
  let spent = 0;
  let known = 0;
  let unknown = 0;
  for (const row of rows) {
    if (!isCloudLedgerRow(row) || !rowMatchesLimit(row, limit)) continue;
    const t = Date.parse(row.createdAt ?? "");
    if (Number.isNaN(t) || t < startMs) continue;
    if (typeof row.costUsd === "number" && Number.isFinite(row.costUsd)) {
      spent += row.costUsd;
      known++;
    } else {
      unknown++;
    }
  }
  return {
    spentUsd: round(spent),
    knownCount: known,
    unknownCount: unknown,
    totalCount: known + unknown,
    windowStartISO: new Date(startMs).toISOString(),
  };
}

export interface ScopedBudgetCheck {
  scope: ScopedBudgetScope;
  key: string;
  usdCap: number;
  windowDays: number;
  spentUsd: number;
  estimatedCostUsd: number;
  totalUsd: number;
  remainingUsd: number;
  percentOfCap: number | null;
  knownCount: number;
  unknownCount: number;
  totalCount: number;
  unknownShare: number;
  alert80: boolean;
  alert100: boolean;
  hold: boolean;
  holdUnknown: boolean;
  /** Есть строки без цены: spent — нижняя граница, а не факт. */
  unverifiable: boolean;
  reason: string | null;
  windowStartISO: string;
}

export interface ScopedBudgetEvaluation {
  enabled: boolean;
  holdCloud: boolean;
  holdUnknown: boolean;
  alert80: boolean;
  alert100: boolean;
  primaryReason: string | null;
  checks: ScopedBudgetCheck[];
  reasons: string[];
}

function evaluateOneLimit(
  rows: readonly ProviderBudgetLedgerRow[],
  limit: ScopedUsdLimit,
  estimatedCostUsd: number,
  now: Date,
): ScopedBudgetCheck {
  const sum = sumScopedSpendUsd(rows, limit, now);
  const est = Number.isFinite(estimatedCostUsd) && estimatedCostUsd > 0 ? estimatedCostUsd : 0;
  const total = round(sum.spentUsd + est);
  const unknownShare = sum.totalCount > 0 ? roundShare(sum.unknownCount / sum.totalCount) : 0;
  const holdUnknown = unknownShare > SCOPED_UNKNOWN_SHARE_MAX && sum.totalCount > 0;
  const atCap = total >= limit.usdCap;
  const alert80 = !atCap && limit.usdCap > 0 && total >= 0.8 * limit.usdCap;
  let reason: string | null = null;
  if (atCap) reason = `${limit.scope}-cap-reached:${limit.key}`;
  else if (holdUnknown) reason = `${limit.scope}-cost-unknown:${limit.key}:${unknownShare}`;
  else if (alert80) reason = `${limit.scope}-at-80pct:${limit.key}`;
  return {
    scope: limit.scope,
    key: limit.key,
    usdCap: limit.usdCap,
    windowDays: limit.windowDays,
    spentUsd: sum.spentUsd,
    estimatedCostUsd: round(est),
    totalUsd: total,
    remainingUsd: round(limit.usdCap - total),
    percentOfCap: limit.usdCap > 0 ? roundShare((total / limit.usdCap) * 100) : null,
    knownCount: sum.knownCount,
    unknownCount: sum.unknownCount,
    totalCount: sum.totalCount,
    unknownShare,
    alert80,
    alert100: atCap,
    hold: atCap,
    holdUnknown,
    unverifiable: sum.unknownCount > 0,
    reason,
    windowStartISO: sum.windowStartISO,
  };
}

/**
 * Приоритет task > workspace > taskClass > global: проверяются все
 * применимые к identity лимиты; primaryReason — первое удержание в порядке
 * приоритета, иначе первый 80%-алерт.
 */
export function evaluateScopedBudgets(input: {
  config: ProviderBudgetsConfig;
  rows: readonly ProviderBudgetLedgerRow[];
  identity: ProviderBudgetIdentity;
  estimatedCostUsd?: number | null;
  now?: Date;
}): ScopedBudgetEvaluation {
  const now = input.now ?? new Date();
  const config = normalizeProviderBudgetsConfig(input.config);
  const est =
    typeof input.estimatedCostUsd === "number" && Number.isFinite(input.estimatedCostUsd) ? input.estimatedCostUsd : 0;
  const applicable = config.limits.filter((limit) => limitAppliesToIdentity(limit, input.identity));
  const checks = applicable.map((limit) => evaluateOneLimit(input.rows, limit, est, now));
  const holdCheck = checks.find((c) => c.hold || c.holdUnknown);
  const alertCheck = checks.find((c) => c.alert80);
  return {
    enabled: applicable.length > 0,
    holdCloud: checks.some((c) => c.hold || c.holdUnknown),
    holdUnknown: checks.some((c) => c.holdUnknown),
    alert80: checks.some((c) => c.alert80),
    alert100: checks.some((c) => c.alert100),
    primaryReason: holdCheck?.reason ?? alertCheck?.reason ?? null,
    checks,
    reasons: checks.flatMap((c) => (c.reason ? [c.reason] : [])),
  };
}

/** Оценка одного лимита по всем строкам (для отчёта без конкретной identity). */
export function evaluateSingleLimit(
  rows: readonly ProviderBudgetLedgerRow[],
  limit: ScopedUsdLimit,
  now: Date = new Date(),
): ScopedBudgetCheck {
  return evaluateOneLimit(rows, normalizeProviderBudgetsConfig({ limits: [limit] }).limits[0], 0, now);
}

/* ------------------------------------------------------------------ */
/* Предварительная оценка стоимости                                    */
/* ------------------------------------------------------------------ */

export interface PreRunEstimate {
  schemaVersion: number;
  isEstimate: true;
  status: "no-data" | "insufficient-data" | "estimated";
  confidence: "none" | "low" | "high";
  generatedAt: string;
  windowDays: number;
  matchCriteria: Record<string, string>;
  denominator: {
    cloudRowsInWindow: number;
    knownCostRows: number;
    unknownCostRows: number;
    sampleCount: number;
    distinctTasks: number;
  };
  intervalUsd: { min: number; p25: number; median: number; mean: number; p75: number; max: number } | null;
  sampleCount: number;
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function buildPreRunEstimate(
  rows: readonly ProviderBudgetLedgerRow[],
  query: ProviderBudgetIdentity,
  now: Date = new Date(),
  options: { windowDays?: number } = {},
): PreRunEstimate {
  const windowDays = options.windowDays ?? 90;
  const startMs = now.getTime() - windowDays * DAY_MS;
  const criteria: Record<string, string> = {};
  for (const [name, value] of Object.entries(query)) {
    const v = textValue(value);
    if (v !== null) criteria[name] = v;
  }
  let cloudRows = 0;
  let unknown = 0;
  const knownCosts: number[] = [];
  const distinct = new Set<string>();
  for (const row of rows) {
    if (!isCloudLedgerRow(row)) continue;
    const t = Date.parse(row.createdAt ?? "");
    if (Number.isNaN(t) || t < startMs) continue;
    if (!rowMatchesIdentity(row, query)) continue;
    cloudRows++;
    if (typeof row.costUsd === "number" && Number.isFinite(row.costUsd)) {
      knownCosts.push(row.costUsd);
      distinct.add(textValue(row.promptHash) ?? rowTaskKeys(row)[0] ?? rowClassKeys(row)[0] ?? "unknown");
    } else {
      unknown++;
    }
  }
  knownCosts.sort((a, b) => a - b);
  const sampleCount = knownCosts.length;
  const status: PreRunEstimate["status"] =
    sampleCount === 0 ? "no-data" : sampleCount < 3 ? "insufficient-data" : "estimated";
  const confidence: PreRunEstimate["confidence"] =
    status === "estimated" ? (sampleCount >= 10 ? "high" : "low") : status === "insufficient-data" ? "low" : "none";
  const intervalUsd =
    sampleCount > 0
      ? {
          min: round(knownCosts[0]),
          p25: round(percentile(knownCosts, 25)),
          median: round(percentile(knownCosts, 50)),
          mean: round(knownCosts.reduce((s, v) => s + v, 0) / sampleCount),
          p75: round(percentile(knownCosts, 75)),
          max: round(knownCosts[sampleCount - 1]),
        }
      : null;
  return {
    schemaVersion: PROVIDER_BUDGETS_SCHEMA_VERSION,
    isEstimate: true,
    status,
    confidence,
    generatedAt: now.toISOString(),
    windowDays,
    matchCriteria: criteria,
    denominator: {
      cloudRowsInWindow: cloudRows,
      knownCostRows: sampleCount,
      unknownCostRows: unknown,
      sampleCount,
      distinctTasks: distinct.size,
    },
    intervalUsd,
    sampleCount,
  };
}

/* ------------------------------------------------------------------ */
/* Provider health                                                     */
/* ------------------------------------------------------------------ */

export type ProviderHealthStatus = "cooldown" | "half-open" | "degraded" | "healthy" | "unknown";

export interface ProviderHealthView {
  providerId: string;
  status: ProviderHealthStatus;
  consecutiveErrors: number;
  cooldownUntil: string | null;
  cooldownRemainingMs: number;
  lastError: string | null;
  lastErrorPresent: boolean;
  reasons: string[];
}

export function buildProviderHealthView(
  cooldownRows: readonly HybridProviderCooldownRow[],
  gateRows: readonly ProviderBudgetLedgerRow[],
  now: Date = new Date(),
): ProviderHealthView[] {
  const providers = new Map<string, ProviderHealthView>();
  const seenInLedger = new Set<string>();
  for (const row of gateRows) {
    const pid = rowProviderId(row);
    if (pid) seenInLedger.add(pid);
  }
  for (const row of cooldownRows) {
    const pid = row.providerId;
    const errors = Number.isFinite(row.consecutiveErrors) ? Math.max(0, Math.floor(row.consecutiveErrors)) : 0;
    const untilMs = row.cooldownUntil ? Date.parse(row.cooldownUntil) : NaN;
    const active = !Number.isNaN(untilMs) && untilMs > now.getTime();
    const reasons: string[] = [];
    let status: ProviderHealthStatus;
    if (active) {
      status = "cooldown";
      reasons.push("cooldown-active");
    } else if (!Number.isNaN(untilMs) && errors >= 3) {
      status = "half-open";
      reasons.push("cooldown-expired-half-open");
    } else if (errors >= 1) {
      status = "degraded";
      reasons.push("consecutive-errors");
    } else {
      status = "healthy";
      reasons.push("no-errors");
    }
    const lastError = safeText(row.lastError, { max: 200 });
    providers.set(pid, {
      providerId: safeText(pid, { max: 120 }) ?? pid,
      status,
      consecutiveErrors: errors,
      cooldownUntil: row.cooldownUntil ?? null,
      cooldownRemainingMs: active ? untilMs - now.getTime() : 0,
      lastError,
      lastErrorPresent: typeof row.lastError === "string" && row.lastError.trim().length > 0,
      reasons,
    });
  }
  for (const pid of seenInLedger) {
    if (providers.has(pid)) continue;
    providers.set(pid, {
      providerId: safeText(pid, { max: 120 }) ?? pid,
      status: "unknown",
      consecutiveErrors: 0,
      cooldownUntil: null,
      cooldownRemainingMs: 0,
      lastError: null,
      lastErrorPresent: false,
      reasons: ["no-cooldown-recorded"],
    });
  }
  return [...providers.values()].sort((a, b) => a.providerId.localeCompare(b.providerId));
}

/* ------------------------------------------------------------------ */
/* Отчёт                                                               */
/* ------------------------------------------------------------------ */

export interface ProviderBudgetDeps {
  now: () => Date;
  getProviderBudgetsConfig: () => ProviderBudgetsConfig;
  getCloudSpendCapConfig: () => CloudSpendCapConfig;
  listAllGateOutcomes: () => GateOutcomeRecord[];
  listRuns: (limit?: number) => RunRecord[];
  listHybridProviderCooldowns: () => HybridProviderCooldownRow[];
}

export function createProviderBudgetEnvironment(): ProviderBudgetDeps {
  return {
    now: () => new Date(),
    getProviderBudgetsConfig,
    getCloudSpendCapConfig,
    listAllGateOutcomes,
    listRuns: (limit) => listRuns(null, limit ?? 10000),
    listHybridProviderCooldowns,
  };
}

export interface ProviderBudgetReport {
  schemaVersion: number;
  generatedAt: string;
  available: boolean;
  error: string | null;
  config: ProviderBudgetsConfig;
  global: {
    config: CloudSpendCapConfig;
    summary: CloudSpendSummary | null;
    evaluation: CloudSpendCapEvaluation | null;
  };
  scopedChecks: ScopedBudgetCheck[];
  providers: ProviderHealthView[];
  estimate: PreRunEstimate | null;
  denominator: {
    gateRows: number;
    cloudRows: number;
    runJoinedRows: number;
    ledgerOnlyRows: number;
  };
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return safeText(err.message, { max: 200 }) ?? "ошибка";
  return "недоступно";
}

export function buildProviderBudgetReport(
  deps: ProviderBudgetDeps,
  query: ProviderBudgetIdentity = {},
): ProviderBudgetReport {
  const now = deps.now();
  const report: ProviderBudgetReport = {
    schemaVersion: PROVIDER_BUDGETS_SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    available: true,
    error: null,
    config: { limits: [] },
    global: {
      config: { weeklyUsdCap: null, monthlyUsdCap: null, unknownShareMax: 0.2 },
      summary: null,
      evaluation: null,
    },
    scopedChecks: [],
    providers: [],
    estimate: null,
    denominator: { gateRows: 0, cloudRows: 0, runJoinedRows: 0, ledgerOnlyRows: 0 },
  };
  try {
    report.config = deps.getProviderBudgetsConfig();
  } catch (err) {
    report.error = errorMessage(err);
  }
  try {
    report.global.config = deps.getCloudSpendCapConfig();
  } catch (err) {
    report.error = report.error ?? errorMessage(err);
  }
  let gateRows: GateOutcomeRecord[] = [];
  try {
    gateRows = deps.listAllGateOutcomes();
  } catch (err) {
    report.available = false;
    report.error = report.error ?? errorMessage(err);
  }
  let runs: RunRecord[] = [];
  try {
    runs = deps.listRuns(10000);
  } catch {
    runs = [];
  }
  const { rows, runJoinedRows } = enrichRowsWithRuns(gateRows, runs);
  report.denominator = {
    gateRows: rows.length,
    cloudRows: rows.filter(isCloudLedgerRow).length,
    runJoinedRows,
    ledgerOnlyRows: rows.length - runJoinedRows,
  };
  try {
    const summary = sumCloudSpendUsd(gateRows, now);
    report.global.summary = summary;
    report.global.evaluation = evaluateCloudSpendCap({
      config: report.global.config,
      spentWeekUsd: summary.spentWeekUsd,
      spentMonthUsd: summary.spentMonthUsd,
      knownWeek: summary.knownWeek,
      knownMonth: summary.knownMonth,
      unknownWeek: summary.unknownWeek,
      unknownMonth: summary.unknownMonth,
      totalWeek: summary.totalWeek,
      totalMonth: summary.totalMonth,
    });
  } catch (err) {
    report.available = false;
    report.error = report.error ?? errorMessage(err);
  }
  report.scopedChecks = report.config.limits.map((limit) => evaluateOneLimit(rows, limit, 0, now));
  try {
    report.providers = buildProviderHealthView(deps.listHybridProviderCooldowns(), rows, now);
  } catch (err) {
    report.available = false;
    report.error = report.error ?? errorMessage(err);
  }
  const hasQuery = Object.values(query).some((v) => textValue(v) !== null);
  report.estimate = hasQuery ? buildPreRunEstimate(rows, query, now) : null;
  return report;
}
