/**
 * PROD-14: interop с automations хоста — привязка gate/ledger/cap к уже
 * существующей automation хоста без дублирования расписания.
 *
 * Хост остаётся единственным владельцем расписания (`tools.automation.*`
 * доступны только сессии хоста — см. `src/core/automations-overlay.ts`).
 * Steward создаёт паузированную задачу-приёмник (definition без `schedule`
 * и `triggerType`) с gate-спецификацией, запись в карту overlay (shadow,
 * owner:host) и инструкцию писать вердикт в ledger. Никакого DSL, SaaS,
 * платных вызовов и новых инструментов. Вход — структурный снимок
 * `automation.list` хоста (JSON), секреты маскируются на границе.
 */
import { createHash } from "node:crypto";
import type { GateOutcomeRecord } from "../db/runs-repo.js";
import type { TaskDefinition } from "../task-transfer.js";
import {
  createOverlayBinding,
  deterministicHostAutomationName,
  overlayActionHash,
  overlayTriggerHash,
  type HostAction,
  type HostAutomationRecord as OverlayHostAutomationRecord,
  type HostTrigger,
  type OverlayBinding,
} from "./automations-overlay.js";
import { normalizeGateSpec, type GateSpec } from "./gate-spec.js";
import { redactSecretsInText } from "./secrets.js";
import { safeText } from "./routing-spend.js";

export const HOST_AUTOMATION_INTEROP_SCHEMA_VERSION = 1;
/** Такой же предел, что у diff в PROD-9 (QW-3): в промпт не кладём целый лог. */
const HOST_AUTOMATION_TEXT_MAX = 4000;

export type HostSnapshotStatus = "active" | "paused" | "done";
export type HostSnapshotTrigger = "at" | "every" | "cron" | "event";

/** Нормализованная запись снимка `automation.list` (не путать с record порта overlay). */
export interface HostAutomationSnapshotRecord {
  id: string;
  name: string;
  trigger: HostSnapshotTrigger;
  schedule: string | null;
  tz: string | null;
  status: HostSnapshotStatus;
  action: "prompt" | "code" | "shell" | "unknown";
  runCount: number;
  lastRunAt: string | null;
  lastOutcome: string | null;
  /** Маскированный текст действия (только для отображения/промпта). */
  actionText: string;
}

export interface HostAutomationAdoption {
  automationId: string;
  automationName: string;
  taskName: string;
  /** Расписание принадлежит хосту: пустая строка и пауза, без triggerType. */
  schedule: "";
  paused: true;
  scheduleOwner: "host";
  scheduleDuplicated: false;
  alreadyAdopted: boolean;
  gate: GateSpec | null;
  overlay: {
    hostName: string;
    triggerHash: string;
    actionHash: string;
    mode: "shadow";
    owner: "host";
  } | null;
  prompt: string;
  reasons: string[];
}

export interface HostAutomationEvidence {
  outcomeKey: string;
  verdict: string;
  gateType: string | null;
  routeReason: string | null;
  costUsd: number | null;
  tokens: number | null;
  createdAt: string;
  taskName: string | null;
}

export interface HostAutomationInteropReport {
  schemaVersion: typeof HOST_AUTOMATION_INTEROP_SCHEMA_VERSION;
  generatedAt: string;
  available: boolean;
  error: string | null;
  source: string;
  hostAutomationCount: number;
  readyCount: number;
  /** Сколько задач-приёмников реально создано этим вызовом adopt (0 для detect/plan). */
  adoptedCount: number;
  duplicateCount: number;
  entries: {
    automation: HostAutomationSnapshotRecord;
    adoption: HostAutomationAdoption;
    evidence: HostAutomationEvidence | null;
  }[];
}

export interface HostAutomationInteropDeps {
  now: () => Date;
  /** Имена уже существующих задач steward — для идемпотентного adopt. */
  listTaskNames: () => string[];
  /** Ledger-строки для привязки доказательств (gate_outcomes). */
  listGateOutcomes: () => GateOutcomeRecord[];
  /** Существующие привязки overlay (если доступны) — вторая проверка дедупа. */
  listOverlayBindings?: () => OverlayBinding[];
  /** Сохраняет definition; true = реально создана, false = уже была. */
  saveAdoptedTask?: (definition: TaskDefinition) => boolean;
  /** Сохраняет карту привязки overlay. */
  saveOverlayBinding?: (binding: OverlayBinding) => void;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function maskText(value: unknown): string {
  const text = asText(value) ?? "";
  // safeText маскирует sk-/pk-/rk-, Bearer и key=value — redactSecretsInText
  // такие токены не трогает (проверено физически на sk-pilot-secret-*).
  const masked = safeText(text, { max: HOST_AUTOMATION_TEXT_MAX }) ?? "";
  return redactSecretsInText(masked).slice(0, HOST_AUTOMATION_TEXT_MAX);
}

/** Детерминированное имя задачи-приёмника: по id хоста, без секретов. */
export function adoptedTaskName(automationId: string): string {
  const hash = createHash("sha256").update(automationId).digest("hex").slice(0, 10);
  return `hostaut-${hash}`;
}

function parseHostTrigger(raw: unknown): { trigger: HostSnapshotTrigger; schedule: string | null } | null {
  const obj = asObject(raw);
  if (!obj) return null;
  const type = asText(obj.type);
  if (type === "at") return { trigger: "at", schedule: asText(obj.at) };
  if (type === "every") return { trigger: "every", schedule: asText(obj.every) };
  if (type === "cron") return { trigger: "cron", schedule: asText(obj.cron) };
  if (type === "event") return { trigger: "event", schedule: `${asText(obj.server) ?? ""}/${asText(obj.event) ?? ""}` };
  return null;
}

/** Strict-парсер снимка `automation.list`: неверные поля — ошибки, не подмена. */
export function parseHostAutomationSnapshot(
  input: unknown,
): { ok: true; automations: HostAutomationSnapshotRecord[] } | { ok: false; errors: string[] } {
  const root = asObject(input);
  const rawList = Array.isArray(input) ? input : root?.automations;
  if (!Array.isArray(rawList)) return { ok: false, errors: ["automation.list: ожидается массив automation"] };
  const errors: string[] = [];
  const automations: HostAutomationSnapshotRecord[] = [];
  for (const [index, item] of rawList.entries()) {
    const row = asObject(item);
    if (!row) {
      errors.push(`automation[${index}]: не объект`);
      continue;
    }
    const id = asText(row.id);
    const name = asText(row.name);
    const trigger = parseHostTrigger(row.trigger);
    const status = asText(row.status);
    if (!id || !id.startsWith("aut_")) errors.push(`automation[${index}]: неверный id`);
    if (!name) errors.push(`automation[${index}]: пустое имя`);
    if (!trigger) errors.push(`automation[${index}]: неизвестный trigger`);
    if (!status || !["active", "paused", "done"].includes(status)) errors.push(`automation[${index}]: неверный status`);
    if (!id || !name || !trigger || !status) continue;
    const actionRaw = asObject(row.action);
    const actionType = asText(actionRaw?.type);
    const action = actionType === "prompt" || actionType === "code" || actionType === "shell" ? actionType : "unknown";
    const runCount =
      typeof row.runCount === "number" && Number.isFinite(row.runCount) ? Math.max(0, Math.floor(row.runCount)) : 0;
    automations.push({
      id,
      name: maskText(name).slice(0, 200),
      trigger: trigger.trigger,
      schedule: trigger.schedule,
      tz: asText(row.tz),
      status: status as HostSnapshotStatus,
      action,
      runCount,
      lastRunAt: asText(row.lastRunAt),
      lastOutcome: asText(row.lastOutcome),
      actionText: maskText(actionRaw?.prompt ?? actionRaw?.code ?? actionRaw?.command ?? ""),
    });
  }
  return errors.length ? { ok: false, errors } : { ok: true, automations };
}

/** Конвертер снимка в record порта существующего `automations-overlay`. */
export function toOverlayAutomation(record: HostAutomationSnapshotRecord): OverlayHostAutomationRecord {
  const trigger: HostTrigger =
    record.trigger === "at"
      ? { kind: "at", at: record.schedule ?? "" }
      : record.trigger === "every"
        ? { kind: "every", everyMs: parseDurationMs(record.schedule) }
        : record.trigger === "cron"
          ? { kind: "cron", expr: record.schedule ?? "" }
          : { kind: "event", event: record.schedule?.split("/").slice(1).join("/") ?? "" };
  const action: HostAction =
    record.action === "prompt"
      ? { type: "prompt", prompt: record.actionText }
      : record.action === "shell"
        ? { type: "shell", command: record.actionText }
        : { type: "code", code: record.actionText };
  return {
    id: record.id,
    name: record.name,
    trigger,
    action,
    status: record.status,
    runCount: record.runCount,
    lastRunAt: record.lastRunAt,
    lastOutcome: record.lastOutcome,
  };
}

function parseDurationMs(value: string | null): number {
  // Хост отдаёт human-readable длительность ("10 minutes", "2 hours"),
  // поэтому поддерживаем и слова, и Compact-формы ("10m", "2h").
  const match = /^(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hour|hours|d|day|days)$/i.exec(
    (value ?? "").trim(),
  );
  if (!match) return 0;
  const unit = match[2].toLowerCase();
  const factor = unit.startsWith("s")
    ? 1000
    : unit.startsWith("m")
      ? 60_000
      : unit.startsWith("h")
        ? 3_600_000
        : 86_400_000;
  return Number(match[1]) * factor;
}

export function buildAdoptionPrompt(record: HostAutomationSnapshotRecord, gateShell: string | null): string {
  return [
    `PROD-14: приёмник хостовой automation ${record.id} (${record.name}).`,
    `Расписание принадлежит хосту (${record.trigger}: ${record.schedule ?? "не указано"}); steward НЕ регистрирует и не дублирует расписание.`,
    `Действие хоста (${record.action}, маскировано): ${record.actionText || "нет текста"}`,
    gateShell
      ? `Обязательный gate: ${maskText(gateShell)}`
      : "Gate не задан: verified-статус невозможен, нужно указать --gate-shell.",
    "Выполни проверку через gate и запиши вердикт, маршрут, токены и стоимость в steward ledger (gate_outcomes) с outcomeKey=hostaut-<id>.",
    "Auto-merge и запуск расписания запрещены: задача остаётся в паузе до явного решения владельца.",
  ].join("\n");
}

/** Паузированная задача-приёмник без расписания (scheduleOwner: host). */
export function buildAdoptedTaskDefinition(
  record: HostAutomationSnapshotRecord,
  gateShell: string | null,
): TaskDefinition {
  return {
    name: adoptedTaskName(record.id),
    schedule: "",
    prompt: buildAdoptionPrompt(record, gateShell),
    paused: true,
    priority: 5,
    ...(gateShell ? { qualityGate: gateShell } : {}),
  };
}

export function buildAdoptionPlan(
  record: HostAutomationSnapshotRecord,
  options: { gateShell?: string | null; existingTaskNames?: string[]; existingBindings?: OverlayBinding[] } = {},
): HostAutomationAdoption {
  const gateShell = options.gateShell ?? null;
  const gateResult = gateShell ? normalizeGateSpec({ shell: gateShell }) : null;
  const gate = gateResult && gateResult.ok ? gateResult.spec : null;
  const taskName = adoptedTaskName(record.id);
  const alreadyAdopted =
    (options.existingTaskNames ?? []).includes(taskName) ||
    (options.existingBindings ?? []).some((b) => b.hostId === record.id && !b.tombstone);
  const overlayRecord = toOverlayAutomation(record);
  const triggerHash = overlayTriggerHash(overlayRecord.trigger);
  const binding = createOverlayBinding(
    {
      taskName,
      trigger: overlayRecord.trigger,
      mode: "shadow",
      owner: "host",
    },
    { hostId: record.id, now: new Date(0) },
  );
  return {
    automationId: record.id,
    automationName: record.name,
    taskName,
    schedule: "",
    paused: true,
    scheduleOwner: "host",
    scheduleDuplicated: false,
    alreadyAdopted,
    gate,
    overlay: {
      hostName: deterministicHostAutomationName(taskName, triggerHash),
      triggerHash,
      actionHash: overlayActionHash(overlayRecord.action),
      mode: "shadow",
      owner: "host",
    },
    prompt: buildAdoptionPrompt(record, gateShell),
    reasons: [
      "расписание принадлежит хосту",
      alreadyAdopted
        ? "задача-приёмник уже существует (повторная adopция не требуется)"
        : "задача-приёмник создаётся в паузе",
      gate ? "gate задан" : "gate не задан — verified-статус невозможен",
    ],
  };
}

/** Ищет реальный ledger-вердикт приёмника (не изобретает gate). */
export function findHostAutomationEvidence(
  record: HostAutomationSnapshotRecord,
  outcomes: GateOutcomeRecord[],
): HostAutomationEvidence | null {
  const taskName = adoptedTaskName(record.id);
  const outcomeKey = `hostaut-${record.id}`;
  const match =
    outcomes.find((row) => row.outcomeKey === outcomeKey) ?? outcomes.find((row) => row.stepName === taskName);
  if (!match) return null;
  return {
    outcomeKey: match.outcomeKey,
    verdict: match.verdict,
    gateType: match.gateType ?? null,
    routeReason: match.routeReason ?? null,
    costUsd: match.costUsd ?? null,
    tokens: match.tokens ?? null,
    createdAt: match.createdAt,
    // gate_outcomes не хранит taskName (только runId → runs); честно null,
    // пока не сделан join — не изобретаем имя задачи.
    taskName: null,
  };
}

export function buildHostAutomationInteropReport(
  deps: HostAutomationInteropDeps,
  input: unknown,
  source: string,
  gateShell: string | null = null,
): HostAutomationInteropReport {
  const generatedAt = deps.now().toISOString();
  const empty = (error: string | null, count = 0): HostAutomationInteropReport => ({
    schemaVersion: HOST_AUTOMATION_INTEROP_SCHEMA_VERSION,
    generatedAt,
    available: error === null,
    error,
    source,
    hostAutomationCount: count,
    readyCount: 0,
    adoptedCount: 0,
    duplicateCount: 0,
    entries: [],
  });
  try {
    const parsed = parseHostAutomationSnapshot(input);
    if (!parsed.ok) return empty(parsed.errors.join("; "));
    const existing = new Set(deps.listTaskNames());
    const bindings = deps.listOverlayBindings?.() ?? [];
    const outcomes = deps.listGateOutcomes();
    const entries = parsed.automations.map((automation) => ({
      automation,
      adoption: buildAdoptionPlan(automation, {
        gateShell,
        existingTaskNames: [...existing],
        existingBindings: bindings,
      }),
      evidence: findHostAutomationEvidence(automation, outcomes),
    }));
    return {
      schemaVersion: HOST_AUTOMATION_INTEROP_SCHEMA_VERSION,
      generatedAt,
      available: true,
      error: null,
      source: maskText(source).slice(0, 200),
      hostAutomationCount: parsed.automations.length,
      readyCount: entries.filter((e) => e.adoption.gate !== null && !e.adoption.alreadyAdopted).length,
      adoptedCount: 0,
      duplicateCount: entries.filter((e) => e.adoption.alreadyAdopted).length,
      entries,
    };
  } catch (error) {
    return empty(safeText(error instanceof Error ? error.message : String(error)) ?? "host-automation: ошибка");
  }
}

/** Adopt только через инъекцию: доменный модуль не трогает БД и планировщик сам. */
export function adoptHostAutomations(
  deps: HostAutomationInteropDeps,
  input: unknown,
  gateShell: string | null,
): HostAutomationInteropReport {
  const report = buildHostAutomationInteropReport(deps, input, "adopt", gateShell);
  if (!report.available || !deps.saveAdoptedTask) return report;
  const saved = new Set(deps.listTaskNames());
  let adopted = 0;
  for (const entry of report.entries) {
    if (entry.adoption.alreadyAdopted || !entry.adoption.gate) continue;
    const definition = buildAdoptedTaskDefinition(entry.automation, gateShell);
    if (!deps.saveAdoptedTask(definition)) continue;
    saved.add(definition.name);
    adopted += 1;
    entry.adoption.alreadyAdopted = true;
    if (deps.saveOverlayBinding && entry.adoption.overlay) {
      const record = toOverlayAutomation(entry.automation);
      const binding = createOverlayBinding(
        {
          taskName: definition.name,
          trigger: record.trigger,
          mode: "shadow",
          owner: "host",
        },
        { hostId: entry.automation.id, now: deps.now() },
      );
      deps.saveOverlayBinding(binding);
    }
  }
  report.readyCount = adopted;
  report.adoptedCount = adopted;
  report.entries.forEach((e) => {
    e.adoption.alreadyAdopted = saved.has(e.adoption.taskName);
  });
  return report;
}
