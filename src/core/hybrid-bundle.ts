/**
 * HYB-2.1: escalation bundle v2 — кэш-дружественная сборка контекста эскалации.
 *
 * Надстройка над v1 (`escalation-context.ts`, ST-129.5): тот же сбор фактов
 * провала, но порядок секций — stable-prefix-first. Стабильный префикс
 * (заголовок, SCOPE, исходные ограничения, запретные маски, сводка прошлых
 * попыток) почти не меняется от попытки к попытке и может кешироваться
 * провайдером; изменчивая часть (причина, логи гейта, diff) идёт после него.
 * `stablePrefixText` отдаётся отдельно ровно для этого измерения.
 *
 * Дополнения к v1: bundleVersion, маски gate-файлов/write-scope, сводка
 * прошлых попыток, исходные ограничения, классификация причины эскалации и
 * структурированный audit-объект. Бюджеты размера — и по секциям (с явными
 * маркерами обрезки внутри секции), и общий по байтам. Секреты вырезаются
 * по всему тексту ДО общего усечения (как в v1), поэтому маскировка никогда
 * не режется посередине.
 *
 * Модуль чистый (кроме fail-open сбора git-контекста из v1): БД не трогает,
 * в execution loop не вшит — переключение прод-сборщика на v2 делает HYB-2.2.
 */

import {
  collectGitContext,
  extractScope,
  parseFailedTests,
  tailLines,
  type EscalationContextInput,
} from "./escalation-context.js";
import { redactSecretsInText } from "./secrets.js";
import { HYBRID_ESCALATION_REASONS, type HybridEscalationReason } from "./hybrid-bench.js";

/** Версия формата bundle (число в заголовке и в audit). */
export const HYBRID_BUNDLE_VERSION = 1;

/** Формат bundle для потребителей вне модуля. */
export const HYBRID_BUNDLE_FORMAT = "agent-steward.bundle.escalation";

/** Одна прошлая попытка для сводки (факты durable-попытки). */
export interface HybridPriorAttemptSummaryInput {
  attemptIndex?: number | null;
  verdict?: string | null;
  gatePassed?: boolean | null;
  error?: string | null;
  durationMs?: number | null;
}

/** Вход v2: факты v1 + маски, сводка попыток, ограничения, причина. */
export interface HybridEscalationBundleInput extends Omit<EscalationContextInput, "maxLines" | "maxBytes"> {
  /** Сколько последних строк stdout/stderr оставлять (по умолчанию 40). */
  maxLines?: number;
  /** Жёсткий предел размера бандла в байтах (по умолчанию 16 КиБ). */
  maxBytes?: number;
  /** Граница записи: всё вне writeScope запрещено (маски в стабильном префиксе). */
  writeScope?: string[];
  /** Явные запретные пути/глобы в дополнение к gate-файлам. */
  forbiddenPaths?: string[];
  /** Файлы гейта не трогать; по умолчанию выводятся из gateCommand. */
  gateFiles?: string[];
  /** Сводка прошлых попыток (в пак идут последние 5). */
  priorAttempts?: HybridPriorAttemptSummaryInput[];
  /** Исходные ограничения задачи (строки как есть, стабильный префикс). */
  constraints?: string[];
  /** Классификация причины эскалации (HYB-0.1); мусор → `unknown`. */
  escalationReason?: string | null;
}

/** Запретные маски бандла (очищены: trim, без дублей, сортировка). */
export interface HybridBundleMasks {
  gateFiles: string[];
  forbiddenPaths: string[];
  writeScope: string[];
}

export interface HybridBundleSection {
  name: string;
  /** Байты тела секции до redaction/общего усечения (семантика v1). */
  bytes: number;
  /** Попадает ли секция в стабильный префикс. */
  stable: boolean;
}

/** Аудит бандла: причина эскалации и состав — для записи в историю. */
export interface HybridEscalationBundleAudit {
  reason: HybridEscalationReason;
  taskName: string;
  stepName: string | null;
  target: string | null;
  gateCommand: string | null;
  gateExitCode: number | null;
  bundleVersion: number;
  sections: HybridBundleSection[];
  masks: HybridBundleMasks;
  truncated: boolean;
  generatedAt: string;
}

export interface HybridEscalationBundle {
  bundleVersion: number;
  /** Полный markdown-текст для следующей ступени. */
  text: string;
  /** Стабильный префикс (подмножество text до глобального усечения). */
  stablePrefixText: string;
  sections: HybridBundleSection[];
  totalBytes: number;
  truncated: boolean;
  masks: HybridBundleMasks;
  audit: HybridEscalationBundleAudit;
}

const DEFAULT_MAX_LINES = 40;
const DEFAULT_MAX_BYTES = 16 * 1024;
const DIFF_CHAR_LIMIT = 6000;
const SECTION_CHAR_LIMIT = 4000;
const ERROR_CHAR_LIMIT = 2000;
const MAX_PRIOR_ATTEMPTS = 5;

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function fence(text: string): string {
  return ["```text", text, "```"].join("\n");
}

function cleanList(values: readonly string[] | undefined): string[] {
  if (!values) {
    return [];
  }
  const found = new Set<string>();
  for (const value of values) {
    const cleaned = typeof value === "string" ? value.trim() : "";
    if (cleaned) {
      found.add(cleaned);
    }
  }
  return [...found].sort();
}

/** Gate-файлы из команды гейта: пути вида `test/unit/test-docs.mjs`. */
export function hybridGateFilesFromCommand(gateCommand: string | null | undefined): string[] {
  if (!gateCommand) {
    return [];
  }
  const found = new Set<string>();
  for (const match of gateCommand.matchAll(/[\w./-]+\.[A-Za-z0-9]+/g)) {
    const candidate = match[0];
    if (candidate.includes("/") || candidate.includes("\\")) {
      found.add(candidate);
    }
  }
  return [...found].sort();
}

/** Сводка прошлых попыток: последние 5, по одной строке на попытку. */
export function summarizeHybridPriorAttempts(attempts: readonly HybridPriorAttemptSummaryInput[]): string {
  if (attempts.length === 0) {
    return "";
  }
  const last = attempts.slice(-MAX_PRIOR_ATTEMPTS);
  return last
    .map((attempt, index) => {
      const label = attempt.attemptIndex ?? index + 1;
      const verdict = typeof attempt.verdict === "string" && attempt.verdict.trim() ? attempt.verdict.trim() : "?";
      const gate =
        attempt.gatePassed === null || attempt.gatePassed === undefined ? "?" : attempt.gatePassed ? "pass" : "fail";
      const duration =
        typeof attempt.durationMs === "number" && Number.isFinite(attempt.durationMs) && attempt.durationMs >= 0
          ? ` ${Math.round(attempt.durationMs)}ms`
          : "";
      const error =
        typeof attempt.error === "string" && attempt.error.trim() ? ` — ${attempt.error.trim().slice(0, 160)}` : "";
      return `- попытка ${label}: verdict=${verdict} gate=${gate}${duration}${error}`;
    })
    .join("\n");
}

function validateReason(raw: string | null | undefined): HybridEscalationReason {
  return raw !== null && raw !== undefined && (HYBRID_ESCALATION_REASONS as readonly string[]).includes(raw)
    ? (raw as HybridEscalationReason)
    : "unknown";
}

/**
 * Собирает bundle v2: stable-prefix-first, маски, бюджеты с маркерами,
 * redaction по всему тексту, audit. Порядок сборки — как в v1: сначала
 * секционные усечения, затем redaction, затем общий лимит байт.
 */
export function buildHybridEscalationBundle(
  input: HybridEscalationBundleInput,
  now: Date | string = new Date(),
): HybridEscalationBundle {
  const maxLines = Math.max(1, Math.floor(input.maxLines ?? DEFAULT_MAX_LINES));
  const maxBytes = Math.max(256, Math.floor(input.maxBytes ?? DEFAULT_MAX_BYTES));
  const git =
    input.diffStat !== undefined || input.diff !== undefined
      ? { diffStat: input.diffStat ?? "", diff: input.diff ?? "" }
      : collectGitContext(input.cwd);
  const failedTests = input.failedTests?.length
    ? input.failedTests
    : parseFailedTests([input.stdout, input.stderr, input.error].filter(Boolean).join("\n"));
  const scope = extractScope(input.prompt);
  const reason = validateReason(input.escalationReason);
  const masks: HybridBundleMasks = {
    gateFiles: cleanList(input.gateFiles ?? hybridGateFilesFromCommand(input.gateCommand)),
    forbiddenPaths: cleanList(input.forbiddenPaths),
    writeScope: cleanList(input.writeScope),
  };

  let sectionTruncated = false;
  const capBody = (name: string, body: string, limit: number): string => {
    if (body.length <= limit) {
      return body;
    }
    sectionTruncated = true;
    return `${body.slice(0, limit)}\n… (секция «${name}» усечена: показано ${limit} из ${body.length} символов)`;
  };

  const header = [
    "# Контекст-пак эскалации",
    "",
    `- Задача: ${input.taskName}`,
    input.stepName ? `- Шаг: ${input.stepName}` : "",
    input.target ? `- Маршрут: ${input.target}` : "",
    input.gateCommand ? `- Gate: \`${input.gateCommand}\`` : "",
    input.gateExitCode === undefined || input.gateExitCode === null ? "" : `- Exit-код: ${input.gateExitCode}`,
    `- Bundle-версия: ${HYBRID_BUNDLE_VERSION}`,
  ].filter(Boolean);

  const sections: HybridBundleSection[] = [];
  const stableBlocks: string[] = [header.join("\n")];
  const volatileBlocks: string[] = [];

  const add = (stable: boolean, name: string, body: string): void => {
    const clean = body.trim();
    if (!clean) {
      return;
    }
    sections.push({ name, bytes: byteLength(clean), stable });
    (stable ? stableBlocks : volatileBlocks).push(`## ${name}\n\n${clean}`);
  };

  // ── Стабильный префикс: почти не меняется между попытками ──
  add(true, "SCOPE", scope ?? "");
  const constraints = cleanList(input.constraints);
  if (constraints.length > 0) {
    add(true, "Исходные ограничения", constraints.map((line) => `- ${line}`).join("\n"));
  }
  const maskLines: string[] = [];
  if (masks.gateFiles.length > 0) {
    maskLines.push("Не редактировать файлы гейта:", ...masks.gateFiles.map((file) => `- ${file}`));
  }
  if (masks.writeScope.length > 0) {
    maskLines.push(`Писать только внутри write-scope: ${masks.writeScope.join(", ")}; всё вне — запрещено.`);
  }
  if (masks.forbiddenPaths.length > 0) {
    maskLines.push("Запрещено трогать:", ...masks.forbiddenPaths.map((file) => `- ${file}`));
  }
  if (maskLines.length > 0) {
    add(true, "Запретные маски", maskLines.join("\n"));
  }
  const priorSummary = summarizeHybridPriorAttempts(input.priorAttempts ?? []);
  if (priorSummary) {
    add(true, "Сводка прошлых попыток", priorSummary);
  }

  // ── Изменчивая часть: текущая попытка ──
  if (input.error || input.escalationReason) {
    const errorBody = [`Классификация: ${reason}`, capBody("Причина эскалации", input.error ?? "", ERROR_CHAR_LIMIT)]
      .filter(Boolean)
      .join("\n");
    add(false, "Причина эскалации", errorBody);
  }
  const stdout = tailLines(input.stdout ?? "", maxLines);
  if (stdout) {
    add(false, `stdout (хвост, до ${maxLines} строк)`, fence(capBody("stdout", stdout, SECTION_CHAR_LIMIT)));
  }
  const stderr = tailLines(input.stderr ?? "", maxLines);
  if (stderr) {
    add(false, `stderr (хвост, до ${maxLines} строк)`, fence(capBody("stderr", stderr, SECTION_CHAR_LIMIT)));
  }
  if (failedTests.length > 0) {
    add(false, "Упавшие тесты", failedTests.map((name) => `- ${name}`).join("\n"));
  }
  if (git.diffStat) {
    add(false, "git diff --stat", fence(git.diffStat));
  }
  if (git.diff) {
    const body =
      git.diff.length > DIFF_CHAR_LIMIT
        ? `${git.diff.slice(0, DIFF_CHAR_LIMIT)}\n… (diff усечён: показано ${DIFF_CHAR_LIMIT} из ${git.diff.length} символов)`
        : git.diff;
    if (git.diff.length > DIFF_CHAR_LIMIT) {
      sectionTruncated = true;
    }
    add(false, "git diff (усечён)", fence(body));
  }

  const stablePrefixText = redactSecretsInText(stableBlocks.join("\n\n"));
  let text = redactSecretsInText([...stableBlocks, ...volatileBlocks].join("\n\n"));
  let truncated = sectionTruncated;
  if (byteLength(text) > maxBytes) {
    const suffix = `\n\n... (пак усечён до ${maxBytes} байт)`;
    const budget = Math.max(0, maxBytes - byteLength(suffix));
    let cut = text.slice(0, budget);
    while (byteLength(cut) > budget) cut = cut.slice(0, -1);
    text = `${cut}${suffix}`;
    truncated = true;
  }

  const bundle: HybridEscalationBundle = {
    bundleVersion: HYBRID_BUNDLE_VERSION,
    text,
    stablePrefixText,
    sections,
    totalBytes: byteLength(text),
    truncated,
    masks,
    audit: {
      reason,
      taskName: input.taskName,
      stepName: input.stepName ?? null,
      target: input.target ?? null,
      gateCommand: input.gateCommand ?? null,
      gateExitCode: input.gateExitCode ?? null,
      bundleVersion: HYBRID_BUNDLE_VERSION,
      sections,
      masks,
      truncated,
      generatedAt: now instanceof Date ? now.toISOString() : now,
    },
  };
  return bundle;
}

// ── HYB-2.4: кросс-харнессовая совместимость ────────────────────────────────

/** Харнессы, для которых собирается escalation bundle. */
export type HybridBundleHarnessId =
  "opencode" | "claude-code" | "codex" | "gemini" | "cursor-cli" | "dsh-headless" | "acp" | "generic-http";

/** Способ доставки bundle исполнителю. */
export type HybridBundleDeliveryMode = "full" | "headless-prompt" | "session" | "degrade-to-prompt";

/** Адаптер доставки bundle на конкретный харнесс. */
export interface HybridBundleHarnessAdapter {
  harnessId: HybridBundleHarnessId;
  mode: HybridBundleDeliveryMode;
  /** Есть ли у харнесса нативные tool-вызовы в рантайме агента. */
  nativeTools: boolean;
  /** Правки применяет steward (plain-HTTP провайдер правит только текстом). */
  stewardAppliesPatch: boolean;
  /** Честная пометка live-smoke на 2026-12-12; пустой строки быть не должно. */
  liveSmokeNote: string;
}

/**
 * Реестр адаптеров HYB-2.4. generic-http активируется инвокером HYB-3.5:
 * здесь только снимок bundle и режим деградации, живого вызова ещё нет.
 */
export const HYBRID_BUNDLE_HARNESS_ADAPTERS: readonly HybridBundleHarnessAdapter[] = [
  {
    harnessId: "opencode",
    mode: "full",
    nativeTools: true,
    stewardAppliesPatch: false,
    liveSmokeNote: "live: plugin-wrapper путь работает (пробы HYB-0.2); прямой exe висит — QA-HYB-4",
  },
  {
    harnessId: "claude-code",
    mode: "headless-prompt",
    nativeTools: true,
    stewardAppliesPatch: false,
    liveSmokeNote: "pending-auth: бинарь на машине есть, логина нет (HYB-0.2)",
  },
  {
    harnessId: "codex",
    mode: "headless-prompt",
    nativeTools: true,
    stewardAppliesPatch: false,
    liveSmokeNote: "pending-auth: ключей нет, live не проверялся",
  },
  {
    harnessId: "gemini",
    mode: "headless-prompt",
    nativeTools: true,
    stewardAppliesPatch: false,
    liveSmokeNote: "pending-auth (прецедент): live не проверялся",
  },
  {
    harnessId: "cursor-cli",
    mode: "headless-prompt",
    nativeTools: true,
    stewardAppliesPatch: false,
    liveSmokeNote: "not-attempted: live не проверялся",
  },
  {
    harnessId: "dsh-headless",
    mode: "session",
    nativeTools: true,
    stewardAppliesPatch: false,
    liveSmokeNote: "not-attempted: live не проверялся",
  },
  {
    harnessId: "acp",
    mode: "session",
    nativeTools: true,
    stewardAppliesPatch: false,
    liveSmokeNote: "not-attempted: live не проверялся",
  },
  {
    harnessId: "generic-http",
    mode: "degrade-to-prompt",
    nativeTools: false,
    stewardAppliesPatch: true,
    liveSmokeNote: "pending HYB-3.5: инвокера ещё нет, только снимок bundle (HYB-2.4)",
  },
];

const HYBRID_BUNDLE_HARNESS_IDS: readonly string[] = HYBRID_BUNDLE_HARNESS_ADAPTERS.map((adapter) => adapter.harnessId);

/** Проверка принадлежности строки к реестру харнессов HYB-2.4. */
export function isHybridBundleHarnessId(value: unknown): value is HybridBundleHarnessId {
  return typeof value === "string" && HYBRID_BUNDLE_HARNESS_IDS.includes(value);
}

/**
 * Адаптер харнесса. Неизвестный id — громкая ошибка, а не молчаливая
 * деградация: отсутствие адаптера ≠ тихий пропуск (HYB-2.4).
 */
export function getHybridBundleHarnessAdapter(harnessId: string): HybridBundleHarnessAdapter {
  const adapter = HYBRID_BUNDLE_HARNESS_ADAPTERS.find((entry) => entry.harnessId === harnessId);
  if (!adapter) {
    throw new Error(
      `HYB-2.4: неизвестный harness bundle: ${JSON.stringify(harnessId)}; ` +
        `допустимые: ${HYBRID_BUNDLE_HARNESS_IDS.join(", ")}`,
    );
  }
  return adapter;
}

/**
 * Инструкция degrade-to-prompt: plain-HTTP провайдер без tool-вызовов правит
 * артефакт только текстом (diff-секции), а применяет и гейтит steward.
 */
export const HYBRID_BUNDLE_PATCH_INSTRUCTION = [
  "Режим degrade-to-prompt (HYB-2.4): у этого провайдера нет tool-вызовов, поэтому правь артефакт только текстом ответа.",
  "Верни unified diff между маркерами PATCH-BEGIN и PATCH-END (или секции EDIT_OPS), не перерешай задачу целиком:",
  "PATCH-BEGIN",
  "<unified diff>",
  "PATCH-END",
  "Применяет diff и повторно прогоняет тот же gate steward, а не агент; правки вне write-scope и gate-файлов будут отклонены.",
].join("\n");

/** Bundle, собранный под конкретный харнесс. */
export interface HybridBundleForHarness {
  harnessId: HybridBundleHarnessId;
  mode: HybridBundleDeliveryMode;
  bundleVersion: number;
  /** Текст для харнесса (stable prefix — префикс текста во всех режимах). */
  text: string;
  stablePrefixText: string;
  degradeToPrompt: boolean;
  audit: {
    harnessId: HybridBundleHarnessId;
    mode: HybridBundleDeliveryMode;
    bundleVersion: number;
    degradeToPrompt: boolean;
    reason: HybridEscalationReason;
  };
}

/**
 * Адаптирует выбранный bundle под харнесс. Stable-prefix порядок сохраняется
 * во всех адаптерах: деградация только дописывает volatile-хвост (инструкция
 * PATCH) после полного текста bundle, префикс не трогает.
 */
export function buildHybridBundleForHarness(bundle: HybridEscalationBundle, harnessId: string): HybridBundleForHarness {
  const adapter = getHybridBundleHarnessAdapter(harnessId);
  const degradeToPrompt = adapter.mode === "degrade-to-prompt";
  const text = degradeToPrompt
    ? `${bundle.text}\n\n## Degrade-to-prompt (HYB-2.4)\n\n${HYBRID_BUNDLE_PATCH_INSTRUCTION}`
    : bundle.text;
  return {
    harnessId: adapter.harnessId,
    mode: adapter.mode,
    bundleVersion: bundle.bundleVersion,
    text,
    stablePrefixText: bundle.stablePrefixText,
    degradeToPrompt,
    audit: {
      harnessId: adapter.harnessId,
      mode: adapter.mode,
      bundleVersion: bundle.bundleVersion,
      degradeToPrompt,
      reason: bundle.audit.reason,
    },
  };
}
