/**
 * PROD-8: eval/regression suite поверх реальных прогонов (eval add/run/compare/promote).
 *
 * До этого `dataset export`, `ab report` и `hybrid bench` жили по отдельности:
 * пользовательской eval-выборки не было, а упавшие прогоны не становились
 * регрессионными кейсами. Этот модуль собирает их в один офлайн-контур:
 *
 * - кейсы создаются вручную (`eval add`) или промоушном упавших строк ledger
 *   `gate_outcomes` (`eval promote`) — регрессия обязана проходить теперь;
 * - `run` исполняет shell-гейты кейсов (инжектируемый executor, по умолчанию
 *   реальный spawn в `--dir`) и/или сверяет кейсы с записями попыток
 *   hybrid-bench, а также группирует записи по arm×model (pass/cost/p95);
 * - `compare` — чистый CI-гейт: регрессии двух датированных отчётов по порогам.
 *
 * Честность: null-стоимость никогда не превращается в $0 (группа с любым
 * unknown получает totalCostUsd=null), пустой знаменатель печатается явно,
 * одинаковый вход даёт байт-в-байт одинаковый отчёт (сортировки стабильны,
 * generatedAt инжектируется). Агенты не запускаются, сеть и платные вызовы
 * отсутствуют, политики автоматически не применяются.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { evaluateGateAssertions, normalizeGateSpec, type GateSpec } from "./gate-spec.js";
import type { HybridAttemptRecord } from "./hybrid-bench.js";

export const EVAL_SUITE_SCHEMA_VERSION = 1;
export const EVAL_REPORT_FORMAT = "agent-steward.eval-report";

export type EvalVerdict = "pass" | "fail";
export type EvalCaseOrigin = "manual" | "failed-run" | "gate-outcome";

export interface EvalCase {
  id: string;
  title: string;
  taskName?: string;
  taskType?: string;
  /** gateType из ledger-источника (может быть не shell, а ключ/имя шага). */
  sourceGateType?: string;
  sourceRunId?: string;
  sourceGateHash?: string;
  gate?: GateSpec;
  /** Что гейт/исход ОБЯЗАНЫ дать теперь; у regression-кейсов — "pass". */
  expected: EvalVerdict;
  origin: EvalCaseOrigin;
  model?: string;
  arm?: string;
  createdAt: string;
  tags: string[];
}

export interface EvalCaseStore {
  schemaVersion: typeof EVAL_SUITE_SCHEMA_VERSION;
  cases: EvalCase[];
}

export type NormalizeEvalCaseResult = { ok: true; evalCase: EvalCase } | { ok: false; errors: string[] };

export interface PromoteRowLike {
  outcomeKey?: string | null;
  runId?: string | null;
  gateHash?: string | null;
  gateType?: string | null;
  verdict?: string | null;
  stepName?: string | null;
  taskType?: string | null;
  createdAt?: string | null;
  modelVersion?: string | null;
  executor?: string | null;
}

export interface EvalGroupSummary {
  key: string;
  arm: string;
  model: string;
  attempts: number;
  distinctTasks: number;
  passedAttempts: number;
  passRate: number | null;
  totalCostUsd: number | null;
  costUnknownAttempts: number;
  p95DurationMs: number | null;
}

export interface EvalCaseResult {
  id: string;
  expected: EvalVerdict;
  actual: EvalVerdict | null;
  ok: boolean;
  source: "gate-exec" | "records" | "none";
  detail: string;
}

export interface EvalRunReport {
  schemaVersion: typeof EVAL_SUITE_SCHEMA_VERSION;
  format: typeof EVAL_REPORT_FORMAT;
  generatedAt: string;
  denominator: { cases: number; distinctTasks: number; records: number };
  cases: EvalCaseResult[];
  groups: EvalGroupSummary[];
  verdict: EvalVerdict;
  ok: boolean;
}

export interface EvalCompareThresholds {
  maxPassRateDrop?: number;
  maxCostRiseRatio?: number;
  maxP95RiseRatio?: number;
}

export interface EvalRegression {
  key: string;
  metric: string;
  baseline: number | string | null;
  current: number | string | null;
  detail: string;
}

export interface EvalCompareReport {
  schemaVersion: typeof EVAL_SUITE_SCHEMA_VERSION;
  format: typeof EVAL_REPORT_FORMAT;
  generatedAt: string;
  baselineGeneratedAt: string | null;
  currentGeneratedAt: string | null;
  thresholds: { maxPassRateDrop: number; maxCostRiseRatio: number; maxP95RiseRatio: number };
  regressions: EvalRegression[];
  ok: boolean;
}

export interface EvalGateExecResult {
  exitCode: number;
  durationMs: number;
  error?: string;
}

export type EvalGateExecutor = (command: string) => Promise<EvalGateExecResult>;

export interface EvaluateEvalCasesDeps {
  execGate?: EvalGateExecutor;
  records?: readonly HybridAttemptRecord[];
  cwd?: string;
  existsSync?: (filePath: string) => boolean;
}

const CASE_KEYS = new Set([
  "id",
  "title",
  "taskName",
  "taskType",
  "sourceGateType",
  "sourceRunId",
  "sourceGateHash",
  "gate",
  "qualityGate",
  "expected",
  "expectedVerdict",
  "origin",
  "model",
  "arm",
  "createdAt",
  "tags",
]);

const MAX_TITLE_CHARS = 300;
const MAX_ID_CHARS = 200;
const MAX_TAGS = 50;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function sha256Short(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function percentile95(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return sorted[index] ?? null;
}

function optionalString(
  record: Record<string, unknown>,
  key: string,
  errors: string[],
  maxChars: number,
): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (!isNonEmptyString(value)) {
    errors.push(`${key}: должно быть непустой строкой`);
    return undefined;
  }
  if (value.trim().length > maxChars) {
    errors.push(`${key}: длиннее ${maxChars} символов`);
    return undefined;
  }
  return value.trim();
}

/**
 * Нормализует один кейс. `gate` может быть строкой (legacy shell) или GateSpec 2.0;
 * невалидная спека — ошибка кейса, а не молчаливый пропуск.
 */
export function normalizeEvalCase(input: unknown, options: { nowIso?: string } = {}): NormalizeEvalCaseResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) return { ok: false, errors: ["кейс: ожидается объект"] };
  for (const key of Object.keys(input)) {
    if (!CASE_KEYS.has(key)) errors.push(`неизвестное поле кейса: ${key}`);
  }
  const title = optionalString(input, "title", errors, MAX_TITLE_CHARS);
  if (!title) errors.push("title: обязательное непустое поле");
  const idInput = optionalString(input, "id", errors, MAX_ID_CHARS);
  const taskName = optionalString(input, "taskName", errors, MAX_ID_CHARS);
  const taskType = optionalString(input, "taskType", errors, MAX_ID_CHARS);
  const sourceGateType = optionalString(input, "sourceGateType", errors, 4000);
  const sourceRunId = optionalString(input, "sourceRunId", errors, MAX_ID_CHARS);
  const sourceGateHash = optionalString(input, "sourceGateHash", errors, 128);
  const model = optionalString(input, "model", errors, MAX_ID_CHARS);
  const arm = optionalString(input, "arm", errors, MAX_ID_CHARS);

  const expectedRaw = input.expected ?? input.expectedVerdict ?? "pass";
  let expected: EvalVerdict = "pass";
  if (expectedRaw === "pass" || expectedRaw === "fail") {
    expected = expectedRaw;
  } else {
    errors.push('expected: ожидается "pass" или "fail"');
  }

  const originRaw = input.origin ?? "manual";
  let origin: EvalCaseOrigin = "manual";
  if (originRaw === "manual" || originRaw === "failed-run" || originRaw === "gate-outcome") {
    origin = originRaw;
  } else {
    errors.push('origin: ожидается "manual", "failed-run" или "gate-outcome"');
  }

  let tags: string[] = [];
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags) || input.tags.length > MAX_TAGS || input.tags.some((t) => !isNonEmptyString(t))) {
      errors.push(`tags: массив непустых строк, максимум ${MAX_TAGS}`);
    } else {
      tags = [...new Set(input.tags.map((t) => String(t).trim()))].sort();
    }
  }

  let gate: GateSpec | undefined;
  const gateInput = input.gate ?? input.qualityGate;
  if (gateInput !== undefined && gateInput !== null) {
    const normalized = normalizeGateSpec(gateInput);
    if (!normalized.ok) {
      for (const err of normalized.errors) errors.push(`gate: ${err}`);
    } else if (Object.keys(normalized.spec).length > 0) {
      gate = normalized.spec;
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  const shell = gate?.shell ?? "";
  const id = idInput ?? `eval-${sha256Short(`${title ?? ""}|${taskName ?? ""}|${shell}`)}`;
  const evalCase: EvalCase = {
    id,
    title: title ?? "",
    ...(taskName ? { taskName } : {}),
    ...(taskType ? { taskType } : {}),
    ...(sourceGateType ? { sourceGateType } : {}),
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(sourceGateHash ? { sourceGateHash } : {}),
    ...(gate ? { gate } : {}),
    expected,
    origin,
    ...(model ? { model } : {}),
    ...(arm ? { arm } : {}),
    createdAt: isNonEmptyString(input.createdAt) ? input.createdAt : (options.nowIso ?? new Date().toISOString()),
    tags,
  };
  return { ok: true, evalCase };
}

export function emptyEvalCaseStore(): EvalCaseStore {
  return { schemaVersion: EVAL_SUITE_SCHEMA_VERSION, cases: [] };
}

export function parseEvalCaseStore(
  input: unknown,
): { ok: true; store: EvalCaseStore } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  let rawCases: unknown[] = [];
  if (Array.isArray(input)) {
    rawCases = input;
  } else if (isPlainObject(input)) {
    if (input.schemaVersion !== undefined && input.schemaVersion !== EVAL_SUITE_SCHEMA_VERSION) {
      errors.push(`schemaVersion: поддерживается только ${EVAL_SUITE_SCHEMA_VERSION}`);
    }
    if (!Array.isArray(input.cases)) {
      errors.push("cases: ожидается массив");
    } else {
      rawCases = input.cases;
    }
  } else {
    errors.push("стор: ожидается объект {schemaVersion, cases} или массив кейсов");
  }
  if (errors.length > 0) return { ok: false, errors };

  const cases: EvalCase[] = [];
  const seen = new Set<string>();
  rawCases.forEach((raw, index) => {
    const normalized = normalizeEvalCase(raw);
    if (!normalized.ok) {
      for (const err of normalized.errors) errors.push(`cases[${index}]: ${err}`);
      return;
    }
    if (seen.has(normalized.evalCase.id)) {
      errors.push(`cases[${index}]: дубликат id ${normalized.evalCase.id}`);
      return;
    }
    seen.add(normalized.evalCase.id);
    cases.push(normalized.evalCase);
  });
  if (errors.length > 0) return { ok: false, errors };
  cases.sort((a, b) => a.id.localeCompare(b.id) || a.createdAt.localeCompare(b.createdAt));
  return { ok: true, store: { schemaVersion: EVAL_SUITE_SCHEMA_VERSION, cases } };
}

/** Стабильная сериализация: кейсы по id, поля в фиксированном порядке объекта. */
export function serializeEvalCaseStore(store: EvalCaseStore): string {
  const cases = [...store.cases].sort((a, b) => a.id.localeCompare(b.id) || a.createdAt.localeCompare(b.createdAt));
  return `${JSON.stringify({ schemaVersion: EVAL_SUITE_SCHEMA_VERSION, cases }, null, 2)}\n`;
}

export function addEvalCase(store: EvalCaseStore, evalCase: EvalCase): { store: EvalCaseStore; added: boolean } {
  if (store.cases.some((c) => c.id === evalCase.id)) return { store, added: false };
  const cases = [...store.cases, evalCase].sort(
    (a, b) => a.id.localeCompare(b.id) || a.createdAt.localeCompare(b.createdAt),
  );
  return { store: { schemaVersion: EVAL_SUITE_SCHEMA_VERSION, cases }, added: true };
}

const EXECUTABLE_GATE_RE = /^(npm|npx|node|python3?|go|cargo|make|pnpm|yarn|bun|deno|\.\/|bash|sh)(\s|$)/;

function isExecutableGateType(gateType: string | null | undefined): gateType is string {
  return isNonEmptyString(gateType) && EXECUTABLE_GATE_RE.test(gateType.trim());
}

/**
 * Промоушн упавших строк ledger в regression-кейсы. Идемпотентно: id выводится
 * из источника, повторный промоушн тех же строк ничего не добавляет.
 * expected всегда "pass" — кейс фиксирует, что ранее падавший гейт теперь обязан проходить.
 */
export function promoteFailedRuns(
  store: EvalCaseStore,
  rows: readonly PromoteRowLike[],
): { store: EvalCaseStore; added: EvalCase[]; skipped: number; considered: number } {
  let current = store;
  const added: EvalCase[] = [];
  let skipped = 0;
  const sorted = [...rows].sort(
    (a, b) =>
      String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")) ||
      String(a.outcomeKey ?? "").localeCompare(String(b.outcomeKey ?? "")),
  );
  for (const row of sorted) {
    if (row.verdict === "pass") continue;
    const label = row.stepName ?? row.taskType ?? "unknown-task";
    const verdict = row.verdict ?? "fail";
    const normalized = normalizeEvalCase(
      {
        id: `regr-${sha256Short(`${row.runId ?? ""}|${row.gateHash ?? ""}|${row.gateType ?? ""}|${row.outcomeKey ?? ""}`)}`,
        title: `regression: ${label} (${verdict})`,
        taskName: row.stepName ?? undefined,
        taskType: row.taskType ?? undefined,
        sourceGateType: row.gateType ?? undefined,
        sourceRunId: row.runId ?? undefined,
        sourceGateHash: row.gateHash ?? undefined,
        gate: isExecutableGateType(row.gateType) ? row.gateType : undefined,
        expected: "pass",
        origin: "failed-run",
        model: row.modelVersion ?? undefined,
        createdAt: row.createdAt ?? undefined,
        tags: ["regression", verdict],
      },
      {},
    );
    if (!normalized.ok) {
      skipped += 1;
      continue;
    }
    const result = addEvalCase(current, normalized.evalCase);
    if (result.added) {
      added.push(normalized.evalCase);
      current = result.store;
    } else {
      skipped += 1;
    }
  }
  return { store: current, added, skipped, considered: rows.length };
}

/**
 * Группировка записей попыток по arm×model. Агрегаты считаются по попыткам
 * (не по принятым задачам — для этого есть hybrid-bench); unknown-стоимость
 * любой попытки группы обнуляет totalCostUsd в null, а не в $0.
 */
export function summarizeEvalRecords(records: readonly HybridAttemptRecord[]): EvalGroupSummary[] {
  const groups = new Map<string, HybridAttemptRecord[]>();
  for (const record of records) {
    const key = `${record.arm}|${record.model}`;
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }
  const summaries: EvalGroupSummary[] = [];
  for (const [key, group] of groups) {
    const [arm, model] = key.split("|");
    const distinctTasks = new Set(group.map((r) => r.taskId)).size;
    const passedAttempts = group.filter((r) => r.verdict === "pass" || r.gatePassed).length;
    const costUnknownAttempts = group.filter((r) => r.costUsd === null).length;
    const durations = group
      .map((r) => r.durationMs ?? r.gateDurationMs)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    summaries.push({
      key,
      arm: arm ?? "",
      model: model ?? "",
      attempts: group.length,
      distinctTasks,
      passedAttempts,
      passRate: group.length > 0 ? round(passedAttempts / group.length, 6) : null,
      totalCostUsd:
        costUnknownAttempts === 0
          ? round(
              group.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
              6,
            )
          : null,
      costUnknownAttempts,
      p95DurationMs: percentile95(durations),
    });
  }
  summaries.sort((a, b) => a.key.localeCompare(b.key));
  return summaries;
}

/**
 * Сверяет кейсы с доказательствами: shell-гейт через инжектируемый executor,
 * assertions спеки через evaluateGateAssertions, иначе — записи попыток по
 * taskId. Кейс без доказательств получает actual=null и ok=false: молчаливого
 * pass без evidence не существует.
 */
export async function evaluateEvalCases(
  cases: readonly EvalCase[],
  deps: EvaluateEvalCasesDeps = {},
): Promise<EvalCaseResult[]> {
  const results: EvalCaseResult[] = [];
  const sorted = [...cases].sort((a, b) => a.id.localeCompare(b.id));
  for (const evalCase of sorted) {
    let actual: EvalVerdict | null = null;
    let source: EvalCaseResult["source"] = "none";
    let detail = "нет доказательств: нужен shell-гейт с --execute или записи попыток";

    const gate = evalCase.gate;
    if (gate?.shell && deps.execGate) {
      const exec = await deps.execGate(gate.shell);
      actual = exec.exitCode === 0 ? "pass" : "fail";
      source = "gate-exec";
      detail = exec.error
        ? `gate exit=${exec.exitCode} (${exec.error})`
        : `gate exit=${exec.exitCode} за ${exec.durationMs} мс`;
    }
    if (gate?.assertions && actual !== "fail") {
      const assertions = evaluateGateAssertions(gate, {
        cwd: deps.cwd ?? process.cwd(),
        ...(deps.existsSync ? { existsSync: deps.existsSync } : {}),
      });
      if (!assertions.ok) {
        const failed = assertions.checks
          .filter((c) => !c.ok)
          .map((c) => c.id)
          .join(", ");
        // Assertions — жёсткая часть объективного гейта: провал перебивает shell-pass.
        actual = "fail";
        source = "gate-exec";
        detail = `${detail}; assertions провалены: ${failed}`;
      } else if (actual === null) {
        actual = "pass";
        source = "gate-exec";
        detail = "assertions пройдены";
      }
    }
    if (actual === null && deps.records && deps.records.length > 0) {
      const matched = deps.records.filter(
        (r) => r.taskId === evalCase.id || (evalCase.taskName !== undefined && r.taskId === evalCase.taskName),
      );
      if (matched.length > 0) {
        actual = matched.some((r) => r.gatePassed || r.verdict === "pass") ? "pass" : "fail";
        source = "records";
        detail = `записей: ${matched.length}, pass: ${matched.filter((r) => r.gatePassed || r.verdict === "pass").length}`;
      }
    }
    results.push({
      id: evalCase.id,
      expected: evalCase.expected,
      actual,
      ok: actual !== null && actual === evalCase.expected,
      source,
      detail,
    });
  }
  return results;
}

export function buildEvalRunReport(input: {
  cases: readonly EvalCaseResult[];
  records?: readonly HybridAttemptRecord[];
  generatedAt?: string;
}): EvalRunReport {
  const records = input.records ?? [];
  const groups = records.length > 0 ? summarizeEvalRecords(records) : [];
  const distinctTasks = new Set(records.map((r) => r.taskId)).size;
  const ok = input.cases.every((c) => c.ok);
  return {
    schemaVersion: EVAL_SUITE_SCHEMA_VERSION,
    format: EVAL_REPORT_FORMAT,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    denominator: { cases: input.cases.length, distinctTasks, records: records.length },
    cases: [...input.cases].sort((a, b) => a.id.localeCompare(b.id)),
    groups,
    verdict: ok ? "pass" : "fail",
    ok,
  };
}

function resolveThresholds(thresholds: EvalCompareThresholds): EvalCompareReport["thresholds"] {
  const clamp = (value: number | undefined, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
  return {
    maxPassRateDrop: clamp(thresholds.maxPassRateDrop, 0),
    maxCostRiseRatio: clamp(thresholds.maxCostRiseRatio, 0),
    maxP95RiseRatio: clamp(thresholds.maxP95RiseRatio, 0),
  };
}

/**
 * CI-гейт сравнения двух датированных отчётов. Регрессия: падение passRate
 * сверх порога, рост стоимости/p95 сверх отношения, пропавшая группа или
 * кейс, бывший ok и ставший не-ok/отсутствующим. Пороги по умолчанию 0 —
 * любая регрессия ловится; вызывающий может ослабить явно.
 */
export function compareEvalReports(
  baseline: EvalRunReport,
  current: EvalRunReport,
  thresholds: EvalCompareThresholds = {},
  generatedAt?: string,
): EvalCompareReport {
  const resolved = resolveThresholds(thresholds);
  const regressions: EvalRegression[] = [];

  const currentById = new Map(current.cases.map((c) => [c.id, c]));
  for (const base of baseline.cases) {
    if (!base.ok) continue;
    const cur = currentById.get(base.id);
    if (!cur) {
      regressions.push({
        key: base.id,
        metric: "case-missing",
        baseline: "pass",
        current: null,
        detail: "кейс был ok в базе и отсутствует в текущем отчёте",
      });
    } else if (!cur.ok) {
      regressions.push({
        key: base.id,
        metric: "case-verdict",
        baseline: "pass",
        current: cur.actual ?? "fail",
        detail: `кейс перестал проходить (${cur.detail})`,
      });
    }
  }

  const currentGroups = new Map(current.groups.map((g) => [g.key, g]));
  for (const base of baseline.groups) {
    const cur = currentGroups.get(base.key);
    if (!cur) {
      regressions.push({
        key: base.key,
        metric: "group-missing",
        baseline: base.passRate,
        current: null,
        detail: "группа arm×model была в базе и отсутствует в текущем отчёте",
      });
      continue;
    }
    if (base.passRate !== null && cur.passRate !== null) {
      const drop = round(base.passRate - cur.passRate, 6);
      if (drop > resolved.maxPassRateDrop) {
        regressions.push({
          key: base.key,
          metric: "passRate",
          baseline: base.passRate,
          current: cur.passRate,
          detail: `passRate упал на ${drop} > порога ${resolved.maxPassRateDrop}`,
        });
      }
    }
    if (base.totalCostUsd !== null && cur.totalCostUsd !== null && base.totalCostUsd > 0) {
      const rise = round(cur.totalCostUsd / base.totalCostUsd - 1, 6);
      if (rise > resolved.maxCostRiseRatio) {
        regressions.push({
          key: base.key,
          metric: "totalCostUsd",
          baseline: base.totalCostUsd,
          current: cur.totalCostUsd,
          detail: `стоимость выросла на ${(rise * 100).toFixed(1)}% > порога ${(resolved.maxCostRiseRatio * 100).toFixed(1)}%`,
        });
      }
    }
    if (base.p95DurationMs !== null && cur.p95DurationMs !== null && base.p95DurationMs > 0) {
      const rise = round(cur.p95DurationMs / base.p95DurationMs - 1, 6);
      if (rise > resolved.maxP95RiseRatio) {
        regressions.push({
          key: base.key,
          metric: "p95DurationMs",
          baseline: base.p95DurationMs,
          current: cur.p95DurationMs,
          detail: `p95 вырос на ${(rise * 100).toFixed(1)}% > порога ${(resolved.maxP95RiseRatio * 100).toFixed(1)}%`,
        });
      }
    }
  }

  regressions.sort((a, b) => a.key.localeCompare(b.key) || a.metric.localeCompare(b.metric));
  return {
    schemaVersion: EVAL_SUITE_SCHEMA_VERSION,
    format: EVAL_REPORT_FORMAT,
    generatedAt: generatedAt ?? new Date().toISOString(),
    baselineGeneratedAt: baseline.generatedAt ?? null,
    currentGeneratedAt: current.generatedAt ?? null,
    thresholds: resolved,
    regressions,
    ok: regressions.length === 0,
  };
}

/** HTTP-подобная граница отчёта для compare: минимальная форма, терпимая к старым артефактам. */
export function parseEvalRunReport(
  input: unknown,
): { ok: true; report: EvalRunReport } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(input)) return { ok: false, errors: ["отчёт: ожидается объект"] };
  const casesRaw = Array.isArray(input.cases) ? input.cases : [];
  const cases: EvalCaseResult[] = [];
  casesRaw.forEach((raw, index) => {
    if (!isPlainObject(raw) || !isNonEmptyString(raw.id)) {
      errors.push(`cases[${index}]: ожидается объект с id`);
      return;
    }
    const expected = raw.expected === "fail" ? "fail" : "pass";
    const actual = raw.actual === "pass" || raw.actual === "fail" ? raw.actual : null;
    cases.push({
      id: raw.id,
      expected,
      actual,
      ok: raw.ok === true,
      source: raw.source === "records" || raw.source === "gate-exec" ? raw.source : "none",
      detail: isNonEmptyString(raw.detail) ? raw.detail : "",
    });
  });
  const groupsRaw = Array.isArray(input.groups) ? input.groups : [];
  const groups: EvalGroupSummary[] = [];
  groupsRaw.forEach((raw, index) => {
    if (!isPlainObject(raw) || !isNonEmptyString(raw.key)) {
      errors.push(`groups[${index}]: ожидается объект с key`);
      return;
    }
    const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    groups.push({
      key: raw.key,
      arm: isNonEmptyString(raw.arm) ? raw.arm : "",
      model: isNonEmptyString(raw.model) ? raw.model : "",
      attempts: num(raw.attempts) ?? 0,
      distinctTasks: num(raw.distinctTasks) ?? 0,
      passedAttempts: num(raw.passedAttempts) ?? 0,
      passRate: num(raw.passRate),
      totalCostUsd: num(raw.totalCostUsd),
      costUnknownAttempts: num(raw.costUnknownAttempts) ?? 0,
      p95DurationMs: num(raw.p95DurationMs),
    });
  });
  if (errors.length > 0) return { ok: false, errors };
  const denominatorRaw = isPlainObject(input.denominator) ? input.denominator : {};
  const denomNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    ok: true,
    report: {
      schemaVersion: EVAL_SUITE_SCHEMA_VERSION,
      format: EVAL_REPORT_FORMAT,
      generatedAt: isNonEmptyString(input.generatedAt) ? input.generatedAt : "",
      denominator: {
        cases: denomNum(denominatorRaw.cases),
        distinctTasks: denomNum(denominatorRaw.distinctTasks),
        records: denomNum(denominatorRaw.records),
      },
      cases,
      groups,
      verdict: input.verdict === "fail" ? "fail" : "pass",
      ok: input.ok === true,
    },
  };
}

/** Реальный офлайн-executor shell-гейтов: spawn с shell, таймаут, без сети по построению команды. */
export function createShellGateExecutor(cwd: string, timeoutMs = 120_000): EvalGateExecutor {
  return (command) =>
    new Promise<EvalGateExecResult>((resolve) => {
      const startedAt = Date.now();
      let settled = false;
      const finish = (result: EvalGateExecResult): void => {
        if (settled) return;
        settled = true;
        resolve({ ...result, durationMs: Math.max(0, Date.now() - startedAt) });
      };
      try {
        const child = spawn(command, { cwd, shell: true, windowsHide: true });
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // Таймер — страховка; close/error позже игнорируется settled-флагом.
          }
          finish({ exitCode: -1, durationMs: 0, error: `timeout (${timeoutMs} мс)` });
        }, timeoutMs);
        child.stdout?.on("data", () => undefined);
        child.stderr?.on("data", () => undefined);
        child.on("error", (err) => {
          clearTimeout(timer);
          finish({ exitCode: -1, durationMs: 0, error: err.message });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          finish({ exitCode: typeof code === "number" ? code : -1, durationMs: 0 });
        });
      } catch (err) {
        finish({ exitCode: -1, durationMs: 0, error: err instanceof Error ? err.message : String(err) });
      }
    });
}

export function formatEvalRunHuman(report: EvalRunReport): string {
  const lines = [
    `eval (${report.generatedAt}): ${report.verdict} — кейсов ${report.denominator.cases}, различных задач ${report.denominator.distinctTasks}, записей ${report.denominator.records}`,
    ...report.cases.map(
      (c) => `${c.ok ? "ok" : "FAIL"} ${c.id} — ожид. ${c.expected}, факт ${c.actual ?? "нет данных"}; ${c.detail}`,
    ),
    ...report.groups.map(
      (g) =>
        `${g.key}: попыток ${g.attempts}, задач ${g.distinctTasks}, passRate ${g.passRate ?? "—"}, cost ${g.totalCostUsd ?? "unknown"}, p95 ${g.p95DurationMs ?? "—"} мс`,
    ),
  ];
  return lines.join("\n");
}

export function formatEvalCompareHuman(report: EvalCompareReport): string {
  if (report.ok) return "eval compare: регрессий не найдено";
  return [
    "eval compare: регрессии:",
    ...report.regressions.map((r) => `- ${r.key} [${r.metric}] ${r.baseline} → ${r.current}: ${r.detail}`),
  ].join("\n");
}
