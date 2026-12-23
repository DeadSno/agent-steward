/**
 * PROD-6: агентские инструменты маршрутизации и одобрений.
 *
 * Доменная логика `manage_routing` / `list_approvals` / `decide_approval`
 * живёт здесь, а не в `src/index.ts` (инвариант ST-88.1): индекс только
 * подключает обёртки `wrapExecute`, спеки и RPC-обработчики.
 *
 * Гарантии:
 *  - `providerCacheMark` НИКОГДА не попадает в выдачу: только boolean
 *    `providerCacheMarkConfigured` (как в PROD-4);
 *  - мутации (`update`/`clear`) идут через валидацию `routing-config.ts`
 *    (`normalizeRoutingConfig` бросает честные ошибки диапазона);
 *  - неизвестные ключи аргументов отклоняются явно (QA-PORT-11: адаптеры
 *    не всегда гоняют Zod, поэтому обработчик проверяет сам);
 *  - строки записей одобрений проходят `safeText` (маскировка секретов);
 *  - `decideApprovalPanel` остаётся единственным путём решения: approve
 *    сохранённого плана автоисполняется тем же panel-api, что и GUI/RPC.
 */
import { listAllGateOutcomes } from "../db/runs-repo.js";
import {
  evaluateCloudSpendCap,
  getCloudSpendCapConfig,
  sumCloudSpendUsd,
  type CloudSpendCapEvaluation,
} from "./cloud-spend-cap.js";
import type { LedgerRouterRow } from "./dataset-export.js";
import {
  clearRoutingConfig,
  getRoutingConfig,
  updateRoutingConfig,
  type RoutingConfig,
  type RoutingConfigPatch,
} from "./routing-config.js";
import { safeText } from "./routing-spend.js";

export const ROUTING_TOOLS_SCHEMA_VERSION = 1;

/** Безопасный вид конфига маршрутизации: метка провайдера — только флаг наличия. */
export interface RoutingConfigView {
  exploreBudget: RoutingConfig["exploreBudget"];
  deadlineAware: boolean;
  uncertaintyAbstain: boolean;
  betaCiWidthMax: number | null;
  providerCacheMarkConfigured: boolean;
  vramProbe: boolean;
}

export interface RoutingCapView {
  enabled: boolean;
  holdCloud: boolean;
  holdUnknown: boolean;
  weeklyCap: number | null;
  monthlyCap: number | null;
  spentWeekUsd: number;
  spentMonthUsd: number;
  knownWeek: number;
  knownMonth: number;
  unknownWeek: number;
  unknownMonth: number;
  totalWeek: number;
  totalMonth: number;
  unknownShare: number;
  unknownShareMax: number | null;
  alert80: boolean;
  alert100: boolean;
  alertUnknown: boolean;
  reasons: string[];
}

export interface RoutingToolsDeps {
  getRoutingConfig: () => RoutingConfig;
  updateRoutingConfig: (patch: RoutingConfigPatch) => RoutingConfig;
  clearRoutingConfig: () => RoutingConfig;
  getCapConfig: () => ReturnType<typeof getCloudSpendCapConfig>;
  sumCloudSpend: (rows: readonly LedgerRouterRow[], now: Date) => ReturnType<typeof sumCloudSpendUsd>;
  evaluateCap: (input: Parameters<typeof evaluateCloudSpendCap>[0]) => CloudSpendCapEvaluation;
  listGateOutcomes: () => readonly LedgerRouterRow[];
  now: () => Date;
}

export function toRoutingConfigView(config: RoutingConfig): RoutingConfigView {
  return {
    exploreBudget: { ...config.exploreBudget },
    deadlineAware: config.deadlineAware,
    uncertaintyAbstain: config.uncertaintyAbstain,
    betaCiWidthMax: config.betaCiWidthMax,
    providerCacheMarkConfigured: config.providerCacheMark !== null && config.providerCacheMark !== "",
    vramProbe: config.vramProbe,
  };
}

function toCapView(evaluation: CloudSpendCapEvaluation): RoutingCapView {
  return {
    enabled: evaluation.enabled,
    holdCloud: evaluation.holdCloud,
    holdUnknown: evaluation.holdUnknown,
    weeklyCap: evaluation.weeklyCap,
    monthlyCap: evaluation.monthlyCap,
    spentWeekUsd: evaluation.spentWeekUsd,
    spentMonthUsd: evaluation.spentMonthUsd,
    knownWeek: evaluation.knownWeek,
    knownMonth: evaluation.knownMonth,
    unknownWeek: evaluation.unknownWeek,
    unknownMonth: evaluation.unknownMonth,
    totalWeek: evaluation.totalWeek,
    totalMonth: evaluation.totalMonth,
    unknownShare: evaluation.unknownShare,
    unknownShareMax: evaluation.unknownShareMax,
    alert80: evaluation.alert80,
    alert100: evaluation.alert100,
    alertUnknown: evaluation.alertUnknown,
    reasons: evaluation.reasons.map((reason) => safeText(reason, { max: 200 }) ?? ""),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "неизвестная ошибка";
}

function asArgsRecord(args: unknown): Record<string, unknown> {
  return typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
}

function rejectUnknownKeys(tool: string, args: Record<string, unknown>, allowed: readonly string[]): string | null {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  return unknown.length > 0
    ? `${tool}: неизвестные аргументы: ${unknown.join(", ")}. Разрешены: ${allowed.join(", ")}.`
    : null;
}

const MANAGE_ROUTING_KEYS = [
  "action",
  "exploreBudget",
  "deadlineAware",
  "uncertaintyAbstain",
  "betaCiWidthMax",
  "providerCacheMark",
  "vramProbe",
] as const;

export function executeManageRouting(deps: RoutingToolsDeps, rawArgs: unknown): Record<string, unknown> {
  const args = asArgsRecord(rawArgs);
  const unknownError = rejectUnknownKeys("manage_routing", args, MANAGE_ROUTING_KEYS);
  if (unknownError) return { success: false, error: unknownError };
  const action = args.action;
  try {
    if (action === "get") {
      return { success: true, action: "get", config: toRoutingConfigView(deps.getRoutingConfig()) };
    }
    if (action === "status") {
      const now = deps.now();
      const summary = deps.sumCloudSpend(deps.listGateOutcomes(), now);
      const evaluation = deps.evaluateCap({
        config: deps.getCapConfig(),
        spentWeekUsd: summary.spentWeekUsd,
        spentMonthUsd: summary.spentMonthUsd,
        knownWeek: summary.knownWeek,
        knownMonth: summary.knownMonth,
        unknownWeek: summary.unknownWeek,
        unknownMonth: summary.unknownMonth,
        totalWeek: summary.totalWeek,
        totalMonth: summary.totalMonth,
      });
      return {
        success: true,
        action: "status",
        config: toRoutingConfigView(deps.getRoutingConfig()),
        cap: toCapView(evaluation),
      };
    }
    if (action === "update") {
      const patch: RoutingConfigPatch = {};
      if (args.exploreBudget !== undefined) {
        patch.exploreBudget = args.exploreBudget as RoutingConfigPatch["exploreBudget"];
      }
      if (args.deadlineAware !== undefined) patch.deadlineAware = args.deadlineAware as boolean;
      if (args.uncertaintyAbstain !== undefined) {
        patch.uncertaintyAbstain = args.uncertaintyAbstain as boolean;
      }
      if (args.betaCiWidthMax !== undefined) {
        patch.betaCiWidthMax = args.betaCiWidthMax as number | null;
      }
      if (args.providerCacheMark !== undefined) {
        patch.providerCacheMark = args.providerCacheMark as string | null;
      }
      if (args.vramProbe !== undefined) patch.vramProbe = args.vramProbe as boolean;
      if (Object.keys(patch).length === 0) {
        return {
          success: false,
          error:
            "manage_routing update: не передано ни одного поля маршрутизации (exploreBudget, deadlineAware, uncertaintyAbstain, betaCiWidthMax, providerCacheMark, vramProbe).",
        };
      }
      const updated = deps.updateRoutingConfig(patch);
      return { success: true, action: "update", config: toRoutingConfigView(updated) };
    }
    if (action === "clear") {
      const cleared = deps.clearRoutingConfig();
      return { success: true, action: "clear", config: toRoutingConfigView(cleared) };
    }
    return {
      success: false,
      error: `manage_routing: действие «${safeText(action, { max: 40 })}» не поддерживается; допустимы get, status, update, clear.`,
    };
  } catch (err) {
    return { success: false, error: errorMessage(err) };
  }
}

/** SCOPE-3: панель одобрений удалена; имена экспортов сохраняются как fail-closed заглушки. */
export function executeListApprovals(_deps: RoutingToolsDeps, _rawArgs: unknown): Record<string, unknown> {
  return { success: false, approvals: [], error: "approvals removed in SCOPE-3" };
}

export async function executeDecideApproval(
  _deps: RoutingToolsDeps,
  _rawArgs: unknown,
): Promise<Record<string, unknown>> {
  return { success: false, error: "approvals removed in SCOPE-3" };
}

/** Реальное окружение: БД-настройки и ledger gate_outcomes (одобрения удалены в SCOPE-3). */
export function createRoutingToolsEnvironment(): RoutingToolsDeps {
  return {
    getRoutingConfig,
    updateRoutingConfig,
    clearRoutingConfig,
    getCapConfig: getCloudSpendCapConfig,
    sumCloudSpend: (rows, now) => sumCloudSpendUsd(rows, now),
    evaluateCap: (input) => evaluateCloudSpendCap(input),
    listGateOutcomes: () => listAllGateOutcomes(),
    now: () => new Date(),
  };
}
