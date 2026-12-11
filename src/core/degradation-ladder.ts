/**
 * ST-129.16: лестница деградации локальной модели.
 *
 * Малую локальную модель нельзя сразу отправлять в облако после первого
 * провала: часть отказов лечится сужением прав и объёма задачи. Лестница
 * детерминированная и конечная:
 *
 *   local-full → local-readonly → local-narrow → cloud
 *
 * Каждая ступень отличается не моделью, а контрактом шага: readonly запрещает
 * запись и команды, narrow ограничивает работу одним файлом/одной задачей.
 * Триггеры (`ctx_overflow`, `toolCallInvalid`, `stall`, `gate_fail`) выбирают
 * следующую ступень, счётчик попыток не даёт зациклиться, а переход в облако
 * использует контекст-пак ST-129.5, который собирает execution loop.
 */

export const DEGRADATION_RUNGS = ["local-full", "local-readonly", "local-narrow", "cloud"] as const;
export type DegradationRung = (typeof DEGRADATION_RUNGS)[number];

export const DEGRADATION_TRIGGERS = ["ctx_overflow", "toolCallInvalid", "stall", "gate_fail"] as const;
export type DegradationTrigger = (typeof DEGRADATION_TRIGGERS)[number];

export type DegradationAction = "retry-local" | "escalate-cloud" | "stop";

export const DEFAULT_DEGRADATION_MAX_ATTEMPTS = 3;

export interface DegradationState {
  rung: DegradationRung;
  /** Сколько переходов уже выполнено. */
  attempts: number;
  /** Максимум переходов; по умолчанию хватает на всю лестницу. */
  maxAttempts: number;
}

export interface DegradationDecision {
  from: DegradationRung;
  trigger: DegradationTrigger;
  /** Следующая ступень; `null` при остановке. */
  next: DegradationRung | null;
  action: DegradationAction;
  /** Счётчик после этого перехода. */
  attempts: number;
  reason: string;
  /** Дополнительный контракт для промпта (пусто для cloud/full). */
  instruction: string;
}

const RUNG_ORDER: Readonly<Record<DegradationRung, number>> = Object.freeze({
  "local-full": 0,
  "local-readonly": 1,
  "local-narrow": 2,
  cloud: 3,
});

/** Ступень, с которой начинается шаг на данном маршруте. */
export function rungForRouteTarget(target: "local" | "cloud" | "review" | "explore"): DegradationRung | null {
  if (target === "local") return "local-full";
  if (target === "cloud") return "cloud";
  return null;
}

/** Куда ведёт обычный (не ctx_overflow) провал. */
const NEXT_RUNG: Readonly<Record<Exclude<DegradationRung, "cloud">, DegradationRung>> = Object.freeze({
  "local-full": "local-readonly",
  "local-readonly": "local-narrow",
  "local-narrow": "cloud",
});

function assertRung(rung: string): asserts rung is DegradationRung {
  if (!(DEGRADATION_RUNGS as readonly string[]).includes(rung)) {
    throw new Error(`ST-129.16: неизвестная ступень деградации: ${rung}`);
  }
}

function assertTrigger(trigger: string): asserts trigger is DegradationTrigger {
  if (!(DEGRADATION_TRIGGERS as readonly string[]).includes(trigger)) {
    throw new Error(`ST-129.16: неизвестный триггер деградации: ${trigger}`);
  }
}

/** Текст контракта, который добавляется к промпту на ступени. */
export function buildDegradationInstruction(rung: DegradationRung): string {
  assertRung(rung);
  if (rung === "local-full") return "";
  if (rung === "local-readonly") {
    return (
      "ST-129.16: ступень local-readonly. Работай только в режиме чтения: не редактируй файлы, " +
      "не запускай команды и не пытайся обойти запрет. Верни FINDING/VERDICT с точной ссылкой на файл и строки."
    );
  }
  if (rung === "local-narrow") {
    return (
      "ST-129.16: ступень local-narrow. Одна задача — один файл. Не расширяй SCOPE, не делай " +
      "рефакторинг и не трогай соседние файлы. При неоднозначности остановись и верни причину."
    );
  }
  return (
    "ST-129.16: ступень cloud. Локальная модель исчерпала безопасные ступени; используй " +
    "контекст-пак предыдущего провала, чтобы не повторять диагностику с нуля."
  );
}

/**
 * Следующая ступень по триггеру. `ctx_overflow` сразу переходит в narrow:
 * уменьшение прав без уменьшения объёма не спасает переполненный контекст.
 */
export function nextDegradationRung(
  current: DegradationRung,
  trigger: DegradationTrigger,
  state: Partial<Pick<DegradationState, "attempts" | "maxAttempts">> = {},
): DegradationDecision {
  assertRung(current);
  assertTrigger(trigger);
  const attempts = Math.max(0, Math.trunc(state.attempts ?? 0));
  const maxAttempts = Math.max(1, Math.trunc(state.maxAttempts ?? DEFAULT_DEGRADATION_MAX_ATTEMPTS));

  if (current === "cloud") {
    return {
      from: current,
      trigger,
      next: null,
      action: "stop",
      attempts,
      reason: "ST-129.16: облако — последняя ступень, автоматических переходов больше нет.",
      instruction: "",
    };
  }
  if (attempts >= maxAttempts) {
    return {
      from: current,
      trigger,
      next: null,
      action: "stop",
      attempts,
      reason: `ST-129.16: исчерпан лимит переходов (${maxAttempts}); остановка без зацикливания.`,
      instruction: "",
    };
  }

  const natural = NEXT_RUNG[current];
  const next = trigger === "ctx_overflow" && current !== "local-narrow" ? "local-narrow" : natural;
  // Инвариант: ступень только растёт. Это защита от ошибки в таблице/триггере.
  if (RUNG_ORDER[next] <= RUNG_ORDER[current]) {
    return {
      from: current,
      trigger,
      next: null,
      action: "stop",
      attempts,
      reason: "ST-129.16: переход не повышает ступень — остановка во избежание цикла.",
      instruction: "",
    };
  }
  return {
    from: current,
    trigger,
    next,
    action: next === "cloud" ? "escalate-cloud" : "retry-local",
    attempts: attempts + 1,
    reason: `ST-129.16: ${trigger} на ${current} → ${next}.`,
    instruction: buildDegradationInstruction(next),
  };
}

/**
 * Классифицирует причину провала. Явные флаги важнее текста: тексты моделей и
 * гейтов нестабильны, а `toolCallInvalidDelta` считается по счётчику ST-129.4.
 */
export function classifyDegradationTrigger(input: {
  error?: string | null;
  gateReason?: string | null;
  toolCallInvalidDelta?: number;
  stalled?: boolean;
  ctxOverflow?: boolean;
}): DegradationTrigger {
  const text = `${input.error ?? ""} ${input.gateReason ?? ""}`.toLowerCase();
  if (
    input.ctxOverflow === true ||
    /ctx[\s_-]*overflow|context (?:length|window)|num_ctx|too many tokens|превыш\w* контекст/.test(text)
  ) {
    return "ctx_overflow";
  }
  if (
    (input.toolCallInvalidDelta ?? 0) > 0 ||
    /tool[\s_-]*call|invalid tool|невалидн\w* (?:tool|инструмент)|неизвестн\w* инструмент/.test(text)
  ) {
    return "toolCallInvalid";
  }
  if (
    input.stalled === true ||
    /stall|watchdog|timeout|timed out|таймаут|завис|no first token|перв\w* токен|st-128|ожидание ответа|нет ответа/.test(
      text,
    )
  ) {
    return "stall";
  }
  return "gate_fail";
}

/** Поля для ledger/history: фиксируют ступень, триггер и счётчик. */
export function degradationHistoryFields(decision: DegradationDecision): {
  degradationFrom: DegradationRung;
  degradationRung: DegradationRung | null;
  degradationTrigger: DegradationTrigger;
  degradationAction: DegradationAction;
  degradationAttempts: number;
} {
  return {
    degradationFrom: decision.from,
    degradationRung: decision.next,
    degradationTrigger: decision.trigger,
    degradationAction: decision.action,
    degradationAttempts: decision.attempts,
  };
}

export function formatDegradationDecision(decision: DegradationDecision): string {
  if (decision.action === "stop") return decision.reason;
  return `${decision.reason} Действие: ${decision.action}, попытка ${decision.attempts}.`;
}
