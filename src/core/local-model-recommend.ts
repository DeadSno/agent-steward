/**
 * PROD-12: `local-model recommend` — подбор локальной модели/кванта/контекста
 * под железо с объяснением ограничений.
 *
 * Источники правды переиспользуются, а не дублируются:
 * - тиры и кандидаты doctor (`LOCAL_MODEL_DOCTOR_CANDIDATES`,
 *   `recommendedTierForVramDoctor` из local-model-probe.ts) — те же модели,
 *   которые проверяет `local-model doctor`, поэтому установка из рекомендации
 *   проходит doctor штатным путём;
 * - профили возможностей (`resolveModelProfile` из model-profile.ts) —
 *   num_ctx/классы задач/надёжность tool-call;
 * - VRAM-бюджет политики (`resolveLocalVramPolicy` из local-vram.ts,
 *   AGENT_STEWARD_VRAM_BYTES) и TI-30 выбор по свободной VRAM
 *   (`selectLocalModelByVram` из hybrid-router-v2.ts).
 *
 * Честные границы: размеры весов моделей и скорость на конкретном CPU/GPU не
 * замеряются — рекомендация строится по VRAM-тирам doctor и профилям, а не по
 * фактическому размеру файла модели. Качество без eval-замера на собственных
 * промптах не обещается (`qualityPromise: false`). Облачных вызовов нет:
 * вход — только подставленные/локальные данные железа.
 */

import os from "node:os";
import {
  LOCAL_MODEL_DOCTOR_CANDIDATES,
  LOCAL_MODEL_DOCTOR_TIER_VRAM_BYTES,
  recommendedTierForVramDoctor,
  type LocalModelDoctorTier,
} from "./local-model-probe.js";
import { resolveLocalVramPolicy } from "./local-vram.js";
import { resolveModelProfile } from "./model-profile.js";
import { selectLocalModelByVram } from "./hybrid-router-v2.js";

export const LOCAL_MODEL_RECOMMEND_SCHEMA_VERSION = 1;
export const LOCAL_MODEL_RECOMMEND_FORMAT = "agent-steward.local-model-recommend";

export interface HardwareProfileInput {
  /** VRAM в байтах; null/undefined — брать из политики, если политика задана. */
  vramBytes?: number | null;
  totalMemBytes?: number | null;
  freeMemBytes?: number | null;
  cpuCount?: number | null;
  cpuModel?: string | null;
  /** Желаемый класс задач для TI-30 заметки (patch/build включают выбор по VRAM). */
  taskClass?: string | null;
}

export interface RecommendedModelSummary {
  model: string;
  tier: Exclude<LocalModelDoctorTier, "below-minimum">;
  roles: string[];
  /** Квант, закодированный в имени модели (например, Q4_K_M); null — тег Ollama как есть. */
  quantInName: string | null;
  profile: {
    maxCtx: number;
    recommendedNumCtx: number;
    safePromptTokens: number;
    supportedClasses: string[];
    toolCallReliability: string;
    source: string;
  } | null;
}

export interface LocalModelRecommendation {
  schemaVersion: typeof LOCAL_MODEL_RECOMMEND_SCHEMA_VERSION;
  format: typeof LOCAL_MODEL_RECOMMEND_FORMAT;
  generatedAt: string;
  hardware: {
    vramBytes: number | null;
    vramSource: "input" | "policy" | "policy-default" | "unknown";
    totalMemBytes: number | null;
    freeMemBytes: number | null;
    cpuCount: number | null;
    cpuModel: string | null;
  };
  tier: LocalModelDoctorTier;
  recommended: RecommendedModelSummary | null;
  alternatives: RecommendedModelSummary[];
  ti30: { applies: boolean; model: string; reason: string } | null;
  explanations: string[];
  limits: string[];
  /** Рекомендация не является оценкой качества: без eval обещаний нет. */
  qualityPromise: false;
  doctor: {
    tierVramBytes: { small: number; medium: number; large: number };
    pullList: string[];
  };
  setupHints: string[];
}

const GIB = 1024 ** 3;

function gib(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "—";
  return `${(bytes / GIB).toFixed(1)} ГиБ`;
}

function quantFromName(model: string): string | null {
  const match = /:(Q\d(?:_K_M|_K_S|_KM|_KS)?|F16|F32)$/i.exec(model.trim());
  if (match?.[1]) return match[1].toUpperCase();
  const embedded = /-(Q4_K_M|Q8_0|Q5_K_M|Q3_K_M)(?:[:\-]|$)/i.exec(model);
  return embedded?.[1] ? embedded[1].toUpperCase() : null;
}

function positiveOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function summarizeCandidate(candidate: (typeof LOCAL_MODEL_DOCTOR_CANDIDATES)[number]): RecommendedModelSummary {
  const profile = resolveModelProfile(candidate.model);
  return {
    model: candidate.model,
    tier: candidate.tier,
    roles: [...candidate.roles],
    quantInName: quantFromName(candidate.model),
    profile: profile
      ? {
          maxCtx: profile.maxCtx,
          recommendedNumCtx: profile.recommendedNumCtx,
          safePromptTokens: profile.safePromptTokens,
          supportedClasses: [...profile.supportedClasses],
          toolCallReliability: profile.toolCallReliability,
          source: profile.source,
        }
      : null,
  };
}

/**
 * Чистое построение рекомендации по подставленному железу.
 * `policyVramBytes` — VRAM-бюджет политики (уже зарезолвленный вызывающим);
 * null → VRAM неизвестна, тир below-minimum с честными лимитами.
 */
export function buildLocalModelRecommendation(input: {
  hardware: HardwareProfileInput;
  policyVramBytes?: number | null;
  policyVramSource?: "policy" | "policy-default";
  generatedAt?: string;
}): LocalModelRecommendation {
  const hw = input.hardware;
  const inputVram = positiveOrNull(hw.vramBytes);
  const policyVram = positiveOrNull(input.policyVramBytes);
  const vramBytes = inputVram ?? policyVram;
  const vramSource: LocalModelRecommendation["hardware"]["vramSource"] =
    inputVram !== null ? "input" : policyVram !== null ? (input.policyVramSource ?? "policy") : "unknown";

  const tier = vramBytes !== null ? recommendedTierForVramDoctor(vramBytes) : "below-minimum";
  const candidates = LOCAL_MODEL_DOCTOR_CANDIDATES.map(summarizeCandidate);
  const fitting = tier === "below-minimum" ? [] : candidates.filter((candidate) => candidate.tier === tier);
  const recommended = fitting[0] ?? null;
  const alternatives = candidates.filter((candidate) => candidate.model !== recommended?.model);

  const explanations: string[] = [];
  const limits: string[] = [
    "Качество не оценивается: рекомендация не содержит eval-замера на ваших промптах и не обещает качество.",
    "Размер весов моделей не замерялся: подбор — по VRAM-тирам doctor (8/16/24 ГиБ) и встроенным профилям, а не по фактическому размеру файла.",
  ];

  if (vramBytes === null) {
    explanations.push(
      "VRAM не задана ни входом, ни политикой: тир определить нельзя, поэтому модель не рекомендуется.",
    );
    limits.push(
      "Задайте VRAM явно (--vram-bytes/--vram-gib) или через AGENT_STEWARD_VRAM_BYTES, затем повторите подбор.",
    );
  } else if (tier === "below-minimum") {
    explanations.push(
      `VRAM ${gib(vramBytes)} ниже минимума doctor (${gib(LOCAL_MODEL_DOCTOR_TIER_VRAM_BYTES.small)}): локальный тир не рекомендуется.`,
    );
    limits.push(
      "Поднимите бюджет AGENT_STEWARD_VRAM_BYTES до реального объёма видеокарты или используйте большую карту.",
    );
  } else {
    const threshold =
      tier === "large"
        ? LOCAL_MODEL_DOCTOR_TIER_VRAM_BYTES.large
        : tier === "medium"
          ? LOCAL_MODEL_DOCTOR_TIER_VRAM_BYTES.medium
          : LOCAL_MODEL_DOCTOR_TIER_VRAM_BYTES.small;
    explanations.push(
      `VRAM ${gib(vramBytes)} (${vramSource === "input" ? "задана явно" : "бюджет политики"}) достигает тира ${tier} (порог ${gib(threshold)}).`,
    );
    if (recommended) {
      explanations.push(
        `Рекомендуется ${recommended.model} — кандидат doctor тира ${tier} (роли: ${recommended.roles.join(", ")}).`,
      );
      if (recommended.profile) {
        explanations.push(
          `Профиль: num_ctx ${recommended.profile.recommendedNumCtx} (safe prompt ~${recommended.profile.safePromptTokens} ток.), классы: ${recommended.profile.supportedClasses.join(", ")}; источник профиля: ${recommended.profile.source}.`,
        );
      }
      explanations.push(
        recommended.quantInName
          ? `Квант модели задан тегом: ${recommended.quantInName}; другие кванты не проверялись.`
          : "Квант — тег Ollama как есть; альтернативные кванты не проверялись.",
      );
    }
  }

  const totalMem = positiveOrNull(hw.totalMemBytes);
  const freeMem = positiveOrNull(hw.freeMemBytes);
  if (totalMem !== null && totalMem < 4 * GIB) {
    limits.push(
      `Системной RAM всего ${gib(totalMem)}: часть весов и KV-cache могут уйти в swap/CPU-offload — замерьте doctor после установки.`,
    );
  } else if (totalMem !== null) {
    explanations.push(`Системная RAM: ${gib(totalMem)}${freeMem !== null ? ` (свободно ${gib(freeMem)})` : ""}.`);
  } else {
    limits.push("Системная RAM не сообщалась: влияние свопа/CPU-offload при полном GPU-размещении не оценивается.");
  }

  const cpuCount = positiveOrNull(hw.cpuCount);
  if (cpuCount !== null) {
    explanations.push(
      `CPU: ядер ${cpuCount}${hw.cpuModel ? ` (${hw.cpuModel})` : ""} — влияет на prompt-processing при CPU-offload, но не на выбор тира.`,
    );
  }

  let ti30: LocalModelRecommendation["ti30"] = null;
  const taskClass = (hw.taskClass ?? "").trim();
  if (taskClass && recommended && vramBytes !== null) {
    const small = candidates.find((candidate) => candidate.tier === "small")?.model ?? recommended.model;
    const result = selectLocalModelByVram({
      freeVramMb: Math.round(vramBytes / 1024 ** 2),
      taskClass,
      smallModel: small,
      largeModel: recommended.model,
    });
    ti30 = { applies: result.applies, model: result.model, reason: result.reason };
    explanations.push(`TI-30 для класса ${taskClass}: ${result.model} (${result.reason}).`);
  }

  return {
    schemaVersion: LOCAL_MODEL_RECOMMEND_SCHEMA_VERSION,
    format: LOCAL_MODEL_RECOMMEND_FORMAT,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    hardware: {
      vramBytes,
      vramSource,
      totalMemBytes: totalMem,
      freeMemBytes: freeMem,
      cpuCount,
      cpuModel: hw.cpuModel?.trim() ? hw.cpuModel.trim() : null,
    },
    tier,
    recommended,
    alternatives,
    ti30,
    explanations,
    limits,
    qualityPromise: false,
    doctor: {
      tierVramBytes: { ...LOCAL_MODEL_DOCTOR_TIER_VRAM_BYTES },
      pullList: candidates.map((candidate) => candidate.model),
    },
    setupHints: [
      "Установка и проверка: agent-steward local-model setup --model <модель> --dry-run, затем без --dry-run.",
      "Проверка после установки: agent-steward local-model doctor (тир подтверждается probe, CPU-spill виден отдельно).",
      "Если VRAM не хватает на выбранный контекст: OLLAMA_KV_CACHE_TYPE=q8_0 и OLLAMA_FLASH_ATTENTION=1 (подсказки setup).",
    ],
  };
}

export function formatLocalModelRecommendationHuman(report: LocalModelRecommendation): string {
  const lines: string[] = [
    `Локальная модель под это железо (тир ${report.tier}, VRAM ${gib(report.hardware.vramBytes)}):`,
  ];
  if (report.recommended) {
    const rec = report.recommended;
    lines.push(`  Рекомендация: ${rec.model} (тир ${rec.tier}; роли: ${rec.roles.join(", ")})`);
    if (rec.profile) {
      lines.push(
        `                    num_ctx ${rec.profile.recommendedNumCtx}, классы: ${rec.profile.supportedClasses.join(", ")}`,
      );
    }
  } else {
    lines.push("  Рекомендации нет: VRAM ниже минимума doctor или не задана (см. лимиты ниже).");
  }
  if (report.alternatives.length > 0) {
    lines.push(`  Альтернативы: ${report.alternatives.map((alt) => `${alt.model} [${alt.tier}]`).join(", ")}`);
  }
  for (const explanation of report.explanations) lines.push(`  • ${explanation}`);
  lines.push("  Лимиты:");
  for (const limit of report.limits) lines.push(`    - ${limit}`);
  return lines.join("\n");
}

export interface LocalModelRecommendationRuntimeDeps {
  env?: NodeJS.ProcessEnv;
  totalMemBytes?: () => number;
  freeMemBytes?: () => number;
  cpuCount?: () => number;
  cpuModel?: () => string;
  now?: () => Date;
}

/**
 * Runtime для CLI и дашборда (PROD-12): собирает железо из политики/env и
 * локальной ОС. Все значения — локальные, сетевых вызовов нет.
 */
export function createLocalModelRecommendationRuntime(deps: LocalModelRecommendationRuntimeDeps = {}) {
  const env = deps.env ?? process.env;
  return {
    getHardwareFit: async (input: HardwareProfileInput = {}) => {
      const policy = resolveLocalVramPolicy(env);
      const explicit = typeof env.AGENT_STEWARD_VRAM_BYTES === "string" && env.AGENT_STEWARD_VRAM_BYTES.trim() !== "";
      const cpus = os.cpus();
      return buildLocalModelRecommendation({
        hardware: {
          totalMemBytes: deps.totalMemBytes ? deps.totalMemBytes() : os.totalmem(),
          freeMemBytes: deps.freeMemBytes ? deps.freeMemBytes() : os.freemem(),
          cpuCount: deps.cpuCount ? deps.cpuCount() : cpus.length,
          cpuModel: deps.cpuModel ? deps.cpuModel() : (cpus[0]?.model ?? null),
          ...input,
        },
        policyVramBytes: policy.vramBytes,
        policyVramSource: explicit ? "policy" : "policy-default",
        generatedAt: (deps.now ? deps.now() : new Date()).toISOString(),
      });
    },
  };
}
