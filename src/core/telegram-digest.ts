/**
 * PROD-11: actionable-дайджест для Telegram/каналов уведомлений.
 *
 * Чистые строители actionable-секции дайджеста (ожидающие одобрения со
 * ссылкой на review, cap-статус 80/100, последний маршрут/стоимость) и
 * fail-open отправка через инъектируемый транспорт с дедупом по ключу
 * состояния. Реальный токен не требуется: транспорт инжектится вызывающим.
 * Единое состояние одобрений — `decideApprovalPanel` (PROD-6/9): модуль
 * только читает ожидающие запросы, решения не принимает и не дублирует.
 */
import { createHash } from "node:crypto";

import { redactSecretsInText } from "./secrets.js";

export const TELEGRAM_DIGEST_SCHEMA_VERSION = 1;
export const TELEGRAM_DIGEST_FORMAT = "agent-steward.telegram-digest";

/** Сколько карточек одобрений показываем строками, остальные — сводной строкой. */
export const TELEGRAM_DIGEST_MAX_PENDING_LINES = 10;

/** Минимальный вид ожидающего одобрения (структурное подмножество ApprovalRecord). */
export interface PendingApprovalDigestItem {
  requestId: string;
  taskName: string;
  riskClass: string;
  status: string;
  createdAt: string;
  expiresAt?: string | null;
  autoReject?: boolean;
}

/** Cap-статус облачного расхода (структурное подмножество CloudSpendCapEvaluation). */
export interface CloudCapDigestStatus {
  spentWeekUsd: number;
  spentMonthUsd: number;
  weeklyCap: number | null;
  monthlyCap: number | null;
  alert80: boolean;
  alert100: boolean;
  holdCloud: boolean;
}

/** Последний маршрут/стоимость из ledger (структурное подмножество GateOutcomeRecord). */
export interface LastRouteCostDigest {
  routeReason?: string | null;
  routeSource?: string | null;
  executor?: string | null;
  costUsd?: number | null;
  tokens?: number | null;
}

export interface TelegramDigestActions {
  schemaVersion: typeof TELEGRAM_DIGEST_SCHEMA_VERSION;
  format: typeof TELEGRAM_DIGEST_FORMAT;
  pendingCount: number;
  /** Есть ли actionable-строки (иначе дайджест остаётся базовым). */
  hasActions: boolean;
  lines: string[];
  reviewUrl: string | null;
  /** Стабильный ключ состояния для дедупа повторных дайджестов. */
  dedupKey: string;
}

/** PROD-13: scoped-бюджеты (task/workspace/taskClass) и cooldown провайдеров. */
export interface ProviderBudgetDigestStatus {
  primaryReason: string | null;
  alert80: boolean;
  alert100: boolean;
  holdCloud: boolean;
  holdUnknown: boolean;
  providersInCooldown?: readonly string[];
}

export interface TelegramDigestActionsInput {
  pendingApprovals?: readonly PendingApprovalDigestItem[];
  cap?: CloudCapDigestStatus | null;
  reviewUrl?: string | null;
  routeCost?: LastRouteCostDigest | null;
  providerBudget?: ProviderBudgetDigestStatus | null;
}

function maskDigestText(value: string): string {
  return redactSecretsInText(value, { genericPatterns: true });
}

function formatUsd(value: number | null | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(4)}` : "—";
}

function pendingPrefix(requestId: string): string {
  return String(requestId ?? "").slice(0, 24);
}

/**
 * Строит actionable-строки дайджеста. Ожидающие одобрения сортируются по
 * возрастанию createdAt (самое срочное — первым), при равенстве — по
 * requestId. Кап-строки появляются только при заданном cap; маршрутный
 * контекст — только при наличии данных ledger. Ничего не выдумывается:
 * отсутствующие данные просто не печатаются.
 */
export function buildTelegramDigestActions(input: TelegramDigestActionsInput = {}): TelegramDigestActions {
  const pending = (input.pendingApprovals ?? [])
    .filter((item) => item.status === "pending")
    .slice()
    .sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.requestId.localeCompare(b.requestId),
    );
  const reviewUrl = (input.reviewUrl ?? "").trim() || null;
  const lines: string[] = [];

  if (pending.length > 0) {
    lines.push(`⏳ Ожидают решения: ${pending.length}`);
    for (const item of pending.slice(0, TELEGRAM_DIGEST_MAX_PENDING_LINES)) {
      const deadline = item.expiresAt ? ` · дедлайн ${item.expiresAt}` : "";
      const auto = item.autoReject ? " (автоотклонение по таймауту)" : "";
      lines.push(
        `- ${maskDigestText(item.taskName)} [${item.riskClass}] запрос ${pendingPrefix(item.requestId)}…${deadline}${auto}`,
      );
    }
    if (pending.length > TELEGRAM_DIGEST_MAX_PENDING_LINES) {
      lines.push(`- …и ещё ${pending.length - TELEGRAM_DIGEST_MAX_PENDING_LINES} (полный список — в review)`);
    }
    lines.push("Действие: кнопки Approve/Reject в сообщении одобрения или команды /approve и /reject.");
  }

  const cap = input.cap ?? null;
  if (cap && (cap.alert80 || cap.alert100 || cap.holdCloud)) {
    const week = `неделя ${formatUsd(cap.spentWeekUsd)}/${formatUsd(cap.weeklyCap)}`;
    const month = `месяц ${formatUsd(cap.spentMonthUsd)}/${formatUsd(cap.monthlyCap)}`;
    if (cap.alert100 || cap.holdCloud) {
      lines.push(`🔴 Cloud cap 100%: лимит достигнут, cloud-удержание активно (${week}, ${month}).`);
    } else {
      lines.push(`🟠 Cloud cap 80%: расход приближается к лимиту (${week}, ${month}).`);
    }
  } else if (cap && (cap.weeklyCap !== null || cap.monthlyCap !== null)) {
    lines.push(
      `Cloud cap: неделя ${formatUsd(cap.spentWeekUsd)}/${formatUsd(cap.weeklyCap)}, ` +
        `месяц ${formatUsd(cap.spentMonthUsd)}/${formatUsd(cap.monthlyCap)} (алерты 80/100 не сработали).`,
    );
  }

  const providerBudget = input.providerBudget ?? null;
  if (providerBudget && (providerBudget.holdCloud || providerBudget.alert100 || providerBudget.alert80)) {
    const level = providerBudget.holdCloud || providerBudget.alert100 ? "🔴" : "🟠";
    const reason = providerBudget.primaryReason ? ` (${maskDigestText(providerBudget.primaryReason)})` : "";
    lines.push(`${level} Scoped USD-бюджет: удержание/алерт${reason}.`);
  }
  if (providerBudget && providerBudget.providersInCooldown && providerBudget.providersInCooldown.length > 0) {
    lines.push(
      `Provider cooldown: ${providerBudget.providersInCooldown.map((p) => maskDigestText(p)).join(", ")} (последняя ошибка — в Routing & Spend).`,
    );
  }

  const route = input.routeCost ?? null;
  if (route && (route.routeReason || route.routeSource || route.executor)) {
    const routeText = route.routeReason || route.routeSource || route.executor || "—";
    const executor = route.executor && route.executor !== routeText ? `, исполнитель ${route.executor}` : "";
    lines.push(
      `Последний маршрут: ${maskDigestText(routeText)}${executor}, стоимость ${formatUsd(route.costUsd ?? null)}, токены ${route.tokens ?? "—"}.`,
    );
  }

  if (reviewUrl) {
    lines.push(`Ревью: ${reviewUrl}/#missions`);
  }

  const dedupSource = JSON.stringify({
    pending: pending.map((item) => item.requestId).sort(),
    cap: cap ? [cap.alert80, cap.alert100, cap.holdCloud, cap.spentWeekUsd, cap.spentMonthUsd] : null,
    route: route ? [route.routeReason ?? null, route.costUsd ?? null] : null,
    providerBudget: providerBudget
      ? [providerBudget.primaryReason, providerBudget.alert80, providerBudget.alert100, providerBudget.holdCloud]
      : null,
    reviewUrl,
  });
  const dedupKey = createHash("sha256").update(dedupSource).digest("hex").slice(0, 16);

  return {
    schemaVersion: TELEGRAM_DIGEST_SCHEMA_VERSION,
    format: TELEGRAM_DIGEST_FORMAT,
    pendingCount: pending.length,
    hasActions: lines.length > 0,
    lines,
    reviewUrl,
    dedupKey,
  };
}

/** Дописывает actionable-секцию к базовому тексту дайджеста (no-op без действий). */
export function formatActionableDigestMessage(baseText: string, actions: TelegramDigestActions): string {
  if (!actions.hasActions || actions.lines.length === 0) return baseText;
  return `${baseText}\n\n${actions.lines.join("\n")}`;
}

export type TelegramDigestTransport = (text: string) => Promise<boolean>;

export interface SendActionableDigestInput {
  transport: TelegramDigestTransport;
  enabled: boolean;
  text: string;
  dedupKey: string;
  /** Ключи уже отправленных дайджестов этого процесса (дедуп повторных отправок). */
  seen?: Set<string>;
}

export interface SendActionableDigestResult {
  sent: boolean;
  reason?: "disabled" | "duplicate" | "transport-failed";
}

/**
 * Fail-open отправка actionable-дайджеста: отключённые уведомления,
 * дубли по dedupKey и отказ транспорта не бросают наружу и не ломают
 * вызывающий путь (дайджест — не критический гейт).
 */
export async function sendActionableDigest(input: SendActionableDigestInput): Promise<SendActionableDigestResult> {
  if (!input.enabled) return { sent: false, reason: "disabled" };
  const seen = input.seen ?? new Set<string>();
  if (input.dedupKey && seen.has(input.dedupKey)) return { sent: false, reason: "duplicate" };
  try {
    const ok = await input.transport(input.text);
    if (!ok) return { sent: false, reason: "transport-failed" };
    if (input.dedupKey) seen.add(input.dedupKey);
    return { sent: true };
  } catch {
    return { sent: false, reason: "transport-failed" };
  }
}
