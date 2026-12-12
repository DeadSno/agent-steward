/**
 * HYB-2.3: per-step hybrid presets.
 *
 * Pure resolver for the `hybrid: true` task/step routing flag (distinct from
 * the tool-permission policy also named "hybrid" in permissions.ts):
 *
 * - planner/explore steps → local read-only (preset `planner-explore-local-readonly`);
 * - edit steps → local patch, diff-first/schema-first (`edit-local-patch`);
 * - review steps (and unknown classes) → by HYB-3.1 policy.
 *
 * The gate is always objective. The degradation ladder is default-on only in
 * hybrid mode (outside it the previous explicit opt-in is unchanged). When
 * `hybrid` is not exactly true the resolver returns null and callers must
 * behave byte-identically to the pre-HYB-2.3 path.
 */

import { buildDegradationInstruction } from "./degradation-ladder.js";
import { DEFAULT_HYBRID_POLICY, evaluateHybridPolicy, type HybridPolicy } from "./hybrid-policy.js";
import { normalizeTaskType } from "./router/rules.js";

export const HYBRID_STEP_PRESET_GATE = "objective" as const;

export type HybridStepKind = "planner-explore" | "edit" | "review" | "other";
export type HybridStepPresetId =
  "planner-explore-local-readonly" | "edit-local-patch" | "review-policy" | "policy-fallback";
export type HybridStepToolsMode = "read-only" | "diff-first" | "policy";

export interface HybridStepPresetResolution {
  preset: HybridStepPresetId;
  kind: HybridStepKind;
  target: "local" | "cloud";
  toolsMode: HybridStepToolsMode;
  gate: typeof HYBRID_STEP_PRESET_GATE;
  degradationDefaultOn: true;
  rungHint: "local-readonly" | "local-full" | null;
  instruction: string;
  taskType: string | null;
  reason: string;
}

export interface HybridDryRunPlannedRoute {
  preset: HybridStepPresetId;
  target: "local" | "cloud";
  toolsMode: HybridStepToolsMode;
  gate: typeof HYBRID_STEP_PRESET_GATE;
  degradationDefaultOn: true;
  taskClass: string | null;
}

const EDIT_TASK_TYPES: ReadonlySet<string> = new Set(["write_file", "apply_diff", "mission", "run_tests"]);
const REVIEW_TASK_TYPES: ReadonlySet<string> = new Set(["review", "github_create_pr", "jira_update_task"]);

export function classifyHybridStepKind(taskTypeRaw: string | null | undefined): HybridStepKind {
  if (!taskTypeRaw) return "other";
  const normalized = normalizeTaskType(taskTypeRaw);
  if (normalized === "read_file" || normalized.includes("explore") || normalized.includes("planner")) {
    return "planner-explore";
  }
  if (EDIT_TASK_TYPES.has(normalized)) return "edit";
  if (REVIEW_TASK_TYPES.has(normalized)) return "review";
  return "other";
}

export interface ResolveHybridStepPresetInput {
  hybrid?: boolean | null;
  taskType?: string | null;
  taskClass?: string | null;
  policy?: HybridPolicy | null;
  providerId?: string | null;
  endpointHost?: string | null;
  expectedFullCostUsd?: number | null;
}

const EDIT_INSTRUCTION =
  "diff-first/schema-first: сначала минимальный diff или схема, затем правки; применяй патч, а не переписывай файл целиком.";

export function resolveHybridStepPreset(input: ResolveHybridStepPresetInput): HybridStepPresetResolution | null {
  if (input.hybrid !== true) return null;
  const taskType = input.taskType ?? input.taskClass ?? null;
  const kind = classifyHybridStepKind(taskType);
  if (kind === "planner-explore") {
    return {
      preset: "planner-explore-local-readonly",
      kind,
      target: "local",
      toolsMode: "read-only",
      gate: HYBRID_STEP_PRESET_GATE,
      degradationDefaultOn: true,
      rungHint: "local-readonly",
      instruction: buildDegradationInstruction("local-readonly"),
      taskType,
      reason: "planner/explore: локальный шаг только для чтения",
    };
  }
  if (kind === "edit") {
    return {
      preset: "edit-local-patch",
      kind,
      target: "local",
      toolsMode: "diff-first",
      gate: HYBRID_STEP_PRESET_GATE,
      degradationDefaultOn: true,
      rungHint: "local-full",
      instruction: EDIT_INSTRUCTION,
      taskType,
      reason: "edit: локальный патч в режиме diff-first/schema-first",
    };
  }
  const policy = input.policy ?? DEFAULT_HYBRID_POLICY;
  const policyEval = evaluateHybridPolicy(policy, {
    taskClass: taskType ?? "unknown",
    providerId: input.providerId ?? undefined,
    endpointHost: input.endpointHost ?? undefined,
    expectedFullCostUsd: input.expectedFullCostUsd ?? null,
  });
  const target: "local" | "cloud" = policyEval.target === "local" ? "local" : "cloud";
  const preset: HybridStepPresetId = kind === "review" ? "review-policy" : "policy-fallback";
  return {
    preset,
    kind,
    target,
    toolsMode: "policy",
    gate: HYBRID_STEP_PRESET_GATE,
    degradationDefaultOn: true,
    rungHint: null,
    instruction: "",
    taskType,
    reason: `${kind === "review" ? "review" : "unknown step kind"}: маршрут по политике HYB-3.1 (${target}); ${policyEval.reasons.join("; ")}`,
  };
}

/**
 * HYB-2.3: degradation ladder is default-on only in hybrid mode (with
 * escalation enabled). Outside hybrid mode the previous explicit opt-in
 * (`escalation.degradation.enabled`) is unchanged.
 */
export function hybridDegradationEnabled(input: {
  hybrid?: boolean | null;
  escalationEnabled?: boolean | null;
  degradationEnabled?: boolean | null;
}): boolean {
  if (input.degradationEnabled === true) return true;
  return input.hybrid === true && input.escalationEnabled === true;
}

export function toHybridDryRunPlannedRoute(
  resolution: HybridStepPresetResolution,
  taskClass: string | null,
): HybridDryRunPlannedRoute {
  return {
    preset: resolution.preset,
    target: resolution.target,
    toolsMode: resolution.toolsMode,
    gate: resolution.gate,
    degradationDefaultOn: resolution.degradationDefaultOn,
    taskClass,
  };
}
