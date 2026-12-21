/**
 * PROD-21: материализация weekly-предложений калибровки в persisted политику.
 *
 * Модуль — чистый и офлайн: разбирает JSON отчёта `report weekly --json`,
 * строит diff текущей политики, проверяет целевую политику через
 * `validateHybridPolicy` и применяет её ТОЛЬКО при явном флаге `--apply`.
 * `dry-run` никогда не вызывает savePolicy/recordAudit (инъективные deps
 * позволяют доказать это тестом). Никаких LLM/сетевых вызовов, никаких
 * авто-применений из самого weekly-отчёта: отчёт всегда `applied:false`.
 *
 * `local-cloud-threshold` не имеет persisted-поля в HybridPolicy: предложение
 * показывается в diff, но честно помечается как не применяемое — порог живёт
 * в константах роутера, и тихо «применить» его нечем.
 *
 * Стабильный формат JSON: `schemaVersion: 1`, детерминированный порядок ключей
 * и изменений.
 */
import { DEFAULT_HYBRID_POLICY, saveHybridPolicy, validateHybridPolicy, type HybridPolicy } from "./hybrid-policy.js";
import { recordAudit } from "./audit.js";
import type { WeeklyCalibrationProposal } from "./weekly-compounding.js";

export const CALIBRATION_APPLY_SCHEMA_VERSION = 1;
export const CALIBRATION_APPLY_FORMAT = "agent-steward.calibration-apply";

export interface CalibrationApplyInput {
  ok: true;
  proposals: WeeklyCalibrationProposal[];
  /** Откуда взята дата отчёта: исходный weekly JSON или первый proposal. */
  generatedAt: string;
}

export interface CalibrationChange {
  kind: WeeklyCalibrationProposal["kind"];
  field: "exploreShare" | null;
  current: number | null;
  recommended: number | null;
  delta: number | null;
  /** Можно ли применить изменение к persisted политике. */
  applicable: boolean;
  reason: string;
  confidence: string;
  sampleCount: number;
  caveats: string[];
}

export interface CalibrationApplyPlan {
  schemaVersion: number;
  format: string;
  generatedAt: string;
  baseSource: "persisted" | "default";
  base: HybridPolicy;
  changes: CalibrationChange[];
  proposedPolicy: HybridPolicy;
  applicableCount: number;
  verdict: "no-changes" | "ready" | "partial";
}

export interface CalibrationApplyDeps {
  savePolicy?: (policy: HybridPolicy) => unknown;
  recordAudit?: (entry: {
    action: string;
    actor: string;
    source: string;
    targetType: string;
    target: string;
    details: unknown;
  }) => unknown;
}

export interface CalibrationApplyResult {
  schemaVersion: number;
  ok: boolean;
  /** true, если был явный --apply и изменение действительно записано. */
  applied: boolean;
  changed: boolean;
  errors: string[];
  savedPolicy: HybridPolicy | null;
  auditId: unknown;
}

const PROPOSAL_KEYS = new Set([
  "kind",
  "current",
  "recommended",
  "delta",
  "confidence",
  "sampleCount",
  "applicableSamples",
  "overallBrier",
  "applied",
  "requiresPolicy",
  "generatedAt",
  "caveats",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function round(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Разбирает JSON weekly-отчёта (или голой пары proposals) без мутаций.
 * Принимает `{calibrationProposals:[...]}`, `{proposals:[...]}` и массив.
 */
export function parseWeeklyCalibrationInput(
  input: unknown,
): { ok: true; input: CalibrationApplyInput } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  let rawProposals: unknown;
  let root: Record<string, unknown> = {};
  if (Array.isArray(input)) {
    rawProposals = input;
  } else if (isPlainObject(input)) {
    root = input;
    rawProposals = input.calibrationProposals ?? input.proposals;
  } else {
    return { ok: false, errors: ["weekly: ожидается объект отчёта или массив предложений"] };
  }
  if (!Array.isArray(rawProposals) || rawProposals.length === 0) {
    return { ok: false, errors: ["weekly: нет предложений калибровки (calibrationProposals пусто или отсутствует)"] };
  }
  const proposals: WeeklyCalibrationProposal[] = [];
  rawProposals.forEach((raw, index) => {
    const prefix = `calibrationProposals[${index}]`;
    if (!isPlainObject(raw)) {
      errors.push(`${prefix}: ожидается объект`);
      return;
    }
    for (const key of Object.keys(raw)) {
      if (!PROPOSAL_KEYS.has(key)) errors.push(`${prefix}: неизвестное поле ${key}`);
    }
    if (raw.kind !== "explore-share" && raw.kind !== "local-cloud-threshold") {
      errors.push(`${prefix}: kind должен быть explore-share или local-cloud-threshold`);
    }
    if (!isNullableNumber(raw.current)) errors.push(`${prefix}: current должен быть числом или null`);
    if (!isNullableNumber(raw.recommended)) errors.push(`${prefix}: recommended должен быть числом или null`);
    if (!isNullableNumber(raw.delta)) errors.push(`${prefix}: delta должен быть числом или null`);
    if (typeof raw.confidence !== "string" || raw.confidence.length === 0) {
      errors.push(`${prefix}: confidence — непустая строка`);
    }
    if (!Number.isInteger(raw.sampleCount) || (raw.sampleCount as number) < 0) {
      errors.push(`${prefix}: sampleCount — неотрицательное целое`);
    }
    if (!Number.isInteger(raw.applicableSamples) || (raw.applicableSamples as number) < 0) {
      errors.push(`${prefix}: applicableSamples — неотрицательное целое`);
    }
    if (!isNullableNumber(raw.overallBrier)) errors.push(`${prefix}: overallBrier — число или null`);
    if (raw.applied !== false) errors.push(`${prefix}: applied должен быть false (report never applies)`);
    if (raw.requiresPolicy !== true) errors.push(`${prefix}: requiresPolicy должен быть true`);
    if (typeof raw.generatedAt !== "string" || raw.generatedAt.length === 0) {
      errors.push(`${prefix}: generatedAt — непустая строка`);
    }
    if (!Array.isArray(raw.caveats) || raw.caveats.some((item) => typeof item !== "string")) {
      errors.push(`${prefix}: caveats — массив строк`);
    }
    if (errors.length > 0 && errors.some((item) => item.startsWith(prefix))) return;
    proposals.push(raw as unknown as WeeklyCalibrationProposal);
  });
  if (errors.length > 0) return { ok: false, errors };
  const generatedAt =
    typeof root.generatedAt === "string" && root.generatedAt.length > 0
      ? root.generatedAt
      : (proposals[0]?.generatedAt ?? "");
  return { ok: true, input: { ok: true, proposals, generatedAt } };
}

/** Строит честный diff без записи в БД и без изменения политики. */
export function buildCalibrationApplyPlan(
  parsed: CalibrationApplyInput,
  currentPolicy: HybridPolicy | null,
): { ok: true; plan: CalibrationApplyPlan } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const base = currentPolicy ?? DEFAULT_HYBRID_POLICY;
  const changes: CalibrationChange[] = parsed.proposals.map((proposal) => {
    const common = {
      kind: proposal.kind,
      confidence: proposal.confidence,
      sampleCount: proposal.sampleCount,
      caveats: [...proposal.caveats].sort(),
    };
    if (proposal.kind === "local-cloud-threshold") {
      return {
        ...common,
        field: null,
        current: proposal.current,
        recommended: proposal.recommended,
        delta: proposal.delta,
        applicable: false,
        reason: "нет persisted-поля: порог живёт в константах роутера, а не в HybridPolicy",
      };
    }
    const current = base.exploreShare;
    const recommended = proposal.recommended;
    const delta = isFiniteNumber(recommended) ? round(recommended - current) : proposal.delta;
    if (!isFiniteNumber(recommended) || recommended < 0 || recommended > 1) {
      return {
        ...common,
        field: "exploreShare" as const,
        current,
        recommended,
        delta,
        applicable: false,
        reason: "рекомендованное значение вне диапазона [0, 1]",
      };
    }
    const candidate: HybridPolicy = { ...base, exploreShare: recommended };
    const validation = validateHybridPolicy(candidate);
    if (!validation.ok) {
      return {
        ...common,
        field: "exploreShare" as const,
        current,
        recommended,
        delta,
        applicable: false,
        reason: `целевая политика невалидна: ${validation.errors.join("; ")}`,
      };
    }
    return {
      ...common,
      field: "exploreShare" as const,
      current,
      recommended,
      delta,
      applicable: true,
      reason: "валидно: exploreShare ∈ [0, 1], остальные поля политики сохранены",
    };
  });
  if (errors.length > 0) return { ok: false, errors };
  const applicable = changes.filter((item) => item.applicable && item.field === "exploreShare");
  const proposedPolicy: HybridPolicy =
    applicable.length > 0 ? { ...base, exploreShare: applicable[applicable.length - 1].recommended! } : { ...base };
  const verdict = applicable.length === 0 ? "no-changes" : applicable.length === changes.length ? "ready" : "partial";
  return {
    ok: true,
    plan: {
      schemaVersion: CALIBRATION_APPLY_SCHEMA_VERSION,
      format: CALIBRATION_APPLY_FORMAT,
      generatedAt: parsed.generatedAt,
      baseSource: currentPolicy ? "persisted" : "default",
      base: { ...base },
      changes,
      proposedPolicy,
      applicableCount: applicable.length,
      verdict,
    },
  };
}

/**
 * `--dry-run` (apply=false) не вызывает запись и аудит — это контракт PROD-21.
 * При apply=true сохраняет только заранее провалидированную политику.
 */
export function executeCalibrationApply(
  plan: CalibrationApplyPlan,
  options: { apply: boolean },
  deps: CalibrationApplyDeps = {},
): CalibrationApplyResult {
  const base: CalibrationApplyResult = {
    schemaVersion: CALIBRATION_APPLY_SCHEMA_VERSION,
    ok: true,
    applied: false,
    changed: false,
    errors: [],
    savedPolicy: null,
    auditId: null,
  };
  if (!options.apply || plan.applicableCount === 0) {
    return {
      ...base,
      errors: options.apply && plan.applicableCount === 0 ? ["нет применимых изменений — политика не изменена"] : [],
    };
  }
  const validation = validateHybridPolicy(plan.proposedPolicy);
  if (!validation.ok || !validation.policy) {
    return { ...base, ok: false, errors: validation.errors.length > 0 ? validation.errors : ["политика невалидна"] };
  }
  let saved: unknown;
  try {
    saved = (deps.savePolicy ?? saveHybridPolicy)(validation.policy);
  } catch (error) {
    return { ...base, ok: false, errors: [`не удалось сохранить политику: ${String(error)}`] };
  }
  const appliedChanges = plan.changes.filter((change) => change.applicable && change.field === "exploreShare");
  let auditId: unknown = null;
  const audit = deps.recordAudit ?? recordAudit;
  try {
    auditId = audit({
      action: "calibration.apply",
      actor: "cli",
      source: "cli calibration apply",
      targetType: "hybrid-policy",
      target: "default",
      details: {
        generatedAt: plan.generatedAt,
        baseSource: plan.baseSource,
        changes: appliedChanges.map((change) => ({
          kind: change.kind,
          field: change.field,
          from: change.current,
          to: change.recommended,
        })),
      },
    });
  } catch {
    // Аудит best-effort: политика уже применена, откатывать её из-за лога нельзя.
  }
  return {
    ...base,
    applied: true,
    changed: true,
    savedPolicy: validation.policy,
    auditId: auditId ?? null,
  };
}

export function formatCalibrationDiffHuman(plan: CalibrationApplyPlan, result: CalibrationApplyResult | null): string {
  const lines = [
    `Калибровка от ${plan.generatedAt || "неизвестной даты"}: база — ${plan.baseSource === "persisted" ? "сохранённая политика" : "политика по умолчанию"}.`,
    `Изменений применимо: ${plan.applicableCount} из ${plan.changes.length} (${plan.verdict}).`,
  ];
  for (const change of plan.changes) {
    lines.push(
      `- ${change.kind}${change.field ? ` (${change.field})` : ""}: ${change.current ?? "?"} → ${change.recommended ?? "?"} (δ ${change.delta ?? "?"}) — ${
        change.applicable ? "применимо" : `не применяется: ${change.reason}`
      }`,
    );
  }
  lines.push(
    result === null
      ? "Режим просмотра: БД не изменялась. Для применения нужен явный --apply."
      : result.applied
        ? "Политика применена и записана."
        : result.errors.length > 0
          ? `Политика не изменена: ${result.errors.join("; ")}`
          : "Политика не изменена (dry-run).",
  );
  return lines.join("\n");
}
