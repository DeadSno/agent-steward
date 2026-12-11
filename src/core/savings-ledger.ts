/**
 * B-2: экономия по прочной паре `runs` + `gate_outcomes` (без урезанной истории).
 *
 * Проблема (AUDIT-1.5, снимок БД 08.12.2026): ретеншн чистит только `history`.
 * В живой БД 09.12.2026: history=17, runs=559, gate_outcomes=402. История,
 * из которой раньше брались токены для `saved$`, поэтому неполна. Здесь токены
 * и стоимость берутся из строк гейта (поле B-1), а дата/статус/задача — из
 * `runs`. При отсутствии токенов в гейте строка не попадает в оценку: старые
 * строки не выдумываются.
 *
 * Модуль чистый (без БД и HTTP) — методика проверяется тестом на фиксированных
 * данных и используется аналитикой, weekly и дашбордом.
 */
import type { SavingsRecord } from "./savings.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Минимальная строка `runs`, нужная для оценки. */
export interface LedgerRunRow {
  id?: string | null;
  taskName?: string | null;
  status?: string | null;
  startedAt?: string | null;
  createdAt?: string | null;
}

/** Минимальная строка `gate_outcomes`, нужная для оценки. */
export interface LedgerGateRow {
  runId?: string | null;
  tokens?: number | null;
  costUsd?: number | null;
  modelVersion?: string | null;
  routeReason?: string | null;
  createdAt?: string | null;
}

/** Окно подсчёта: либо `days` от `now`, либо явные границы в мс. */
export interface LedgerWindowOptions {
  days?: number;
  now?: Date;
  fromMs?: number;
  toMs?: number;
}

/** Вход отчёта о согласованности трёх источников за одно окно. */
export interface LedgerConsistencyInput extends LedgerWindowOptions {
  runs?: readonly LedgerRunRow[];
  gates?: readonly LedgerGateRow[];
  history?: readonly { startedAt?: string | null }[];
}

/** Отчёт о согласованности history / runs / gate_outcomes за одно окно. */
export interface LedgerConsistencyReport {
  kind: "ledger-consistency";
  windowDays: number;
  from: string;
  to: string;
  savingsSource: "gate_outcomes.ledger";
  history: number;
  runs: number;
  gateOutcomes: number;
  gateOutcomesWithUsage: number;
  runsWithGates: number;
  runsWithUsage: number;
  savingsRecords: number;
  warnings: string[];
}

function positive(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function bounds(options: LedgerWindowOptions): { fromMs: number; toMs: number } {
  if (Number.isFinite(options.fromMs) && Number.isFinite(options.toMs)) {
    return { fromMs: Number(options.fromMs), toMs: Number(options.toMs) };
  }
  const toMs = (options.now ?? new Date()).getTime();
  const days = Math.min(365, Math.max(1, Math.floor(Number(options.days) || 14)));
  return { fromMs: toMs - days * DAY_MS, toMs };
}

/** Строка без разбираемой даты считается в окне (старые данные безtimestamp). */
function inWindow(timestamp: unknown, fromMs: number, toMs: number): boolean {
  const value = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  if (!Number.isFinite(value)) return true;
  return value >= fromMs && value < toMs;
}

interface Aggregate {
  tokens: number;
  costUsd: number;
  model: string;
  escalated: boolean;
  createdAt: string;
}

/**
 * Сводит токены/стоимость гейтов к запускам и возвращает записи в формате
 * `computeSavings`. Один запуск = одна запись, даже если у него несколько
 * гейтов: сумма токенов и стоимости по всем строкам ledger-а.
 */
export function ledgerSavingsRecords(
  runs: readonly LedgerRunRow[] = [],
  gates: readonly LedgerGateRow[] = [],
  options: LedgerWindowOptions = {},
): SavingsRecord[] {
  const { fromMs, toMs } = bounds(options);
  const byRun = new Map<string, Aggregate>();
  for (const gate of gates) {
    if (!inWindow(gate.createdAt, fromMs, toMs)) continue;
    const id = String(gate.runId ?? "").trim();
    if (!id) continue;
    const previous = byRun.get(id) ?? {
      tokens: 0,
      costUsd: 0,
      model: "",
      escalated: false,
      createdAt: String(gate.createdAt ?? ""),
    };
    const model = String(gate.modelVersion ?? "").trim();
    if (previous.model === "" && model) previous.model = model;
    if (/escalat/i.test(String(gate.routeReason ?? ""))) previous.escalated = true;
    previous.tokens += positive(gate.tokens);
    previous.costUsd += positive(gate.costUsd);
    byRun.set(id, previous);
  }

  const result: SavingsRecord[] = [];
  for (const run of runs) {
    const id = String(run.id ?? "").trim();
    if (!id || !inWindow(run.startedAt ?? run.createdAt, fromMs, toMs)) continue;
    const aggregate = byRun.get(id);
    if (!aggregate || (aggregate.tokens <= 0 && aggregate.costUsd <= 0)) continue;
    const numericId = Number(id);
    result.push({
      taskName: String(run.taskName ?? "").trim() || id,
      status: String(run.status ?? "").trim() || "success",
      startedAt: String(run.startedAt ?? run.createdAt ?? aggregate.createdAt),
      tokens: aggregate.tokens,
      costUsd: aggregate.costUsd,
      model: aggregate.model || "unknown",
      id: Number.isFinite(numericId) ? numericId : undefined,
      escalated: aggregate.escalated,
    });
  }
  return result.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
}

/** Согласованность history / runs / gate_outcomes за одно и то же окно. */
export function buildLedgerConsistency(input: LedgerConsistencyInput = {}): LedgerConsistencyReport {
  const { fromMs, toMs } = bounds(input);
  const history = (input.history ?? []).filter((row) => inWindow(row.startedAt, fromMs, toMs)).length;
  const runs = (input.runs ?? []).filter((row) => inWindow(row.startedAt ?? row.createdAt, fromMs, toMs)).length;
  const gates = (input.gates ?? []).filter((row) => inWindow(row.createdAt, fromMs, toMs));
  const records = ledgerSavingsRecords(input.runs, input.gates, { fromMs, toMs });
  const warnings: string[] = [];
  if (runs > 0 && history < runs) {
    warnings.push(`B-2: history=${history} < runs=${runs}: история очищена ретеншном, оценка считается по ledger.`);
  }
  if (gates.length > 0 && history === 0) {
    warnings.push("B-2: в окне нет записей history, но есть гейты — токены берутся только из gate_outcomes.");
  }
  const usage = gates.filter((row) => positive(row.tokens) > 0 || positive(row.costUsd) > 0).length;
  if (usage < gates.length) {
    warnings.push(
      `B-2: только ${usage}/${gates.length} гейтов окна имеют токены/стоимость; остальные в оценку не попадают.`,
    );
  }
  return {
    kind: "ledger-consistency",
    windowDays: Math.min(365, Math.max(1, Math.floor(Number(input.days) || 14))),
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    savingsSource: "gate_outcomes.ledger",
    history,
    runs,
    gateOutcomes: gates.length,
    gateOutcomesWithUsage: usage,
    runsWithGates: records.length,
    runsWithUsage: records.filter((row) => positive(row.tokens) > 0).length,
    savingsRecords: records.length,
    warnings,
  };
}
