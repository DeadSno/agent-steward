/**
 * ST-134.2 (WAVE-3c): overlay host-автоматизаций по утверждённому набору
 * семантик (WAVE-3a §3, 7 пунктов). Плагин НЕ ходит в host API сам: инструменты
 * `tools.automation.*` доступны только сессии хоста. Этот модуль — чистые
 * функции планирования/сверки поверх порта {@link HostAutomationPort} и
 * payload-билдеры; реальный вызов хоста делает вызывающий код сессии.
 *
 * Семантики (кратко):
 * 1. Режимы shadow (по умолчанию, хост ничего не исполняет) и enforce
 *    (только явный allowlist; хост владеет расписанием).
 * 2. Карта привязки в БД steward: задача, host_id, хэши триггера/действия,
 *    режим, владелец, tombstone. Имя хоста детерминировано.
 * 3. Пауза — только владелец; ручная пауза хоста на steward-объекте = drift.
 * 4. Дедуп до создания (adopt, не duplicate); идемпотентность слота
 *    задача+triggerHash+slot, курсор в карте и в state хоста.
 * 5. Удаление задачи → удаление host-записи + tombstone; обратное удаление
 *    нативной записи → задача orphaned/paused, определение не трогаем.
 * 6. Статусы хоста мапятся в аннотации истории steward.
 * 7. Безопасность: секретов в действиях нет, shell — только allowlist,
 *    shadow code-action не вызывает steward-инструменты.
 */

import { createHash } from "node:crypto";

/** Режим overlay (семантика 1). */
export type OverlayMode = "shadow" | "enforce";

/** Владелец объекта автоматизации (семантика 3). */
export type OverlayOwner = "steward" | "host";

/** Триггер host-автоматизации (ST-134.1 probe host API). */
export type HostTrigger =
  | { kind: "at"; at: string }
  | { kind: "every"; everyMs: number }
  | { kind: "cron"; expr: string }
  | { kind: "event"; event: string; args?: unknown };

/** Действие host-автоматизации (ST-134.1 probe host API). */
export type HostAction =
  | { type: "prompt"; prompt: string; mode?: "session" | "subagent"; model?: string }
  | { type: "code"; code: string }
  | { type: "shell"; command: string };

/** Запись host-автоматизации как её видит `list()` (ST-134.1 probe). */
export interface HostAutomationRecord {
  id: string;
  name?: string;
  trigger: HostTrigger;
  action: HostAction;
  status?: "active" | "paused" | "done";
  nextDueAt?: string | null;
  runCount?: number;
  lastRunAt?: string | null;
  lastOutcome?: string | null;
  expires?: string | null;
  state?: unknown;
}

/** Вход создания host-автоматизации. */
export interface HostAutomationCreateInput {
  name: string;
  trigger: HostTrigger;
  action: HostAction;
  expires?: string | null;
}

/**
 * Порт хоста: реализация живёт в коде сессии хоста (инструменты
 * `tools.automation.*`), плагин импортировать их не может.
 */
export interface HostAutomationPort {
  list(): Promise<HostAutomationRecord[]>;
  create(input: HostAutomationCreateInput): Promise<HostAutomationRecord>;
  pause(id: string): Promise<unknown>;
  resume(id: string): Promise<unknown>;
  delete(id: string): Promise<{ removed?: boolean }>;
}

/** Строка карты привязки (семантика 2; персистится репозиторием БД). */
export interface OverlayBinding {
  taskName: string;
  triggerHash: string;
  actionHash: string;
  hostId: string | null;
  hostName: string;
  mode: OverlayMode;
  owner: OverlayOwner;
  tombstone: boolean;
  orphaned: boolean;
  lastSlot: string | null;
  lastOutcome: string | null;
  runCount: number;
  lastRunAt: string | null;
  expires: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Желаемая привязка на входе импорта/сверки. */
export interface OverlayDesiredBinding {
  taskName: string;
  trigger: HostTrigger;
  mode: OverlayMode;
  owner?: OverlayOwner;
  expires?: string | null;
  /** enforce: prompt host-действия (запускает миссию в subagent). */
  enforcePrompt?: string;
  enforceModel?: string;
  /** shell-actions — только allowlist (семантика 7). */
  shellAllowlist?: readonly string[];
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Нормализованный триггер: каноническая форма для хэша и сравнения
 * (семантика 4 — normalized trigger hash). Невалидные входные данные
 * отклоняются явно, а не хэшируются в мусор.
 */
export function normalizeOverlayTrigger(trigger: HostTrigger): HostTrigger {
  switch (trigger.kind) {
    case "at": {
      const at = trigger.at?.trim();
      const parsed = at ? new Date(at) : new Date(NaN);
      if (!at || Number.isNaN(parsed.getTime())) {
        throw new Error(`ST-134.2: триггер at требует валидную дату, получено ${JSON.stringify(trigger.at)}`);
      }
      return { kind: "at", at: parsed.toISOString() };
    }
    case "every": {
      if (!Number.isInteger(trigger.everyMs) || trigger.everyMs <= 0) {
        throw new Error(`ST-134.2: триггер every требует everyMs > 0, получено ${String(trigger.everyMs)}`);
      }
      return { kind: "every", everyMs: trigger.everyMs };
    }
    case "cron": {
      const expr = trigger.expr?.trim().replace(/\s+/g, " ");
      if (!expr) throw new Error("ST-134.2: триггер cron требует непустое выражение");
      return { kind: "cron", expr };
    }
    case "event": {
      const event = trigger.event?.trim();
      if (!event) throw new Error("ST-134.2: триггер event требует имя события");
      return trigger.args === undefined ? { kind: "event", event } : { kind: "event", event, args: trigger.args };
    }
    default:
      throw new Error(`ST-134.2: неизвестный вид триггера ${JSON.stringify(trigger)}`);
  }
}

/** Хэш нормализованного триггера (семантики 2 и 4). */
export function overlayTriggerHash(trigger: HostTrigger): string {
  return sha256Hex(canonicalJson(normalizeOverlayTrigger(trigger)));
}

/** Хэш действия: смена prompt/model/code меняет хэш, порядок ключей — нет. */
export function overlayActionHash(action: HostAction): string {
  return sha256Hex(canonicalJson(action));
}

/** Детерминированное имя host-объекта (семантика 2). */
export function deterministicHostAutomationName(taskName: string, triggerHash: string): string {
  const task = taskName.trim();
  if (!task) throw new Error("ST-134.2: имя задачи пусто — детерминированное имя не построить");
  return `as::${task}::${triggerHash}`;
}

/**
 * Shadow code-action (семантика 1): безвредный код, который только возвращает
 * состояние-со-счётчиком. Никаких steward-инструментов и внешних вызовов.
 */
export const SHADOW_CODE_ACTION =
  "async (input) => { const runs = (input?.runs ?? 0) + 1; return { state: { runs, shadow: true } }; }";

const SECRET_PATTERNS: readonly RegExp[] = [
  /(api[_-]?key|secret|password|passwd|token)\s*[:=]\s*['"]?[^\s'"]{8,}/i,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bghp_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}/,
];

/** Содержит ли текст признаки секрета (семантика 7). */
export function containsSecretMaterial(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Валидация безопасности действия (семантика 7): секретов в prompt/code/command
 * быть не должно; shell — только точные команды из allowlist; code-action не
 * вызывает steward-инструменты.
 */
export function validateOverlayActionSafety(action: HostAction, shellAllowlist: readonly string[] = []): void {
  const texts: string[] = [];
  if (action.type === "prompt") texts.push(action.prompt);
  if (action.type === "code") texts.push(action.code);
  if (action.type === "shell") texts.push(action.command);
  for (const text of texts) {
    if (containsSecretMaterial(text)) {
      throw new Error("ST-134.2: в действии overlay найден материал секрета — секреты в host-действия не пишем");
    }
  }
  if (action.type === "shell" && !shellAllowlist.includes(action.command.trim())) {
    throw new Error(`ST-134.2: shell-команда ${JSON.stringify(action.command)} не в allowlist overlay`);
  }
  if (action.type === "code" && /schedule_task|run_mission|run_task_now|agent-steward/.test(action.code)) {
    throw new Error("ST-134.2: code-action overlay не должен вызывать steward-инструменты");
  }
}

/** Payload shadow-зеркала (семантика 1): создаётся и сразу ставится на паузу вызывающим. */
export function buildShadowOverlayPayload(desired: OverlayDesiredBinding): HostAutomationCreateInput {
  const trigger = normalizeOverlayTrigger(desired.trigger);
  const action: HostAction = { type: "code", code: SHADOW_CODE_ACTION };
  validateOverlayActionSafety(action);
  return {
    name: deterministicHostAutomationName(desired.taskName, overlayTriggerHash(trigger)),
    trigger,
    action,
    expires: desired.expires ?? null,
  };
}

/** Payload enforce-объекта (семантика 1): host запускает миссию в subagent. */
export function buildEnforceOverlayPayload(desired: OverlayDesiredBinding): HostAutomationCreateInput {
  const prompt = desired.enforcePrompt?.trim();
  if (!prompt) {
    throw new Error(`ST-134.2: enforce для задачи ${desired.taskName} требует enforcePrompt`);
  }
  const trigger = normalizeOverlayTrigger(desired.trigger);
  const action: HostAction = {
    type: "prompt",
    prompt,
    mode: "subagent",
    ...(desired.enforceModel?.trim() ? { model: desired.enforceModel.trim() } : {}),
  };
  validateOverlayActionSafety(action, desired.shellAllowlist);
  return {
    name: deterministicHostAutomationName(desired.taskName, overlayTriggerHash(trigger)),
    trigger,
    action,
    expires: desired.expires ?? null,
  };
}

/** Payload по режиму желаемой привязки. */
export function buildOverlayPayload(desired: OverlayDesiredBinding): HostAutomationCreateInput {
  return desired.mode === "enforce" ? buildEnforceOverlayPayload(desired) : buildShadowOverlayPayload(desired);
}

/** Действие плана сверки (семантики 4–5). */
export type OverlayPlanAction =
  | { kind: "create"; taskName: string; triggerHash: string; payload: HostAutomationCreateInput }
  | { kind: "adopt"; taskName: string; triggerHash: string; hostId: string }
  | { kind: "skip-tombstoned"; taskName: string; triggerHash: string }
  | { kind: "conflict-manual"; taskName: string; triggerHash: string; hostId: string };

/**
 * Планировщик импорта (семантика 4): идемпотентная сверка желаемых привязок с
 * картой и текущим списком хоста. Совпадение по детерминированному имени или
 * по host_id из карты = adopt (не duplicate). Ручной host-объект с тем же
 * триггером, но чужим именем, НЕ усыновляется без явной команды (конфликт).
 * Tombstone блокирует пересоздание (семантика 5).
 */
export function planOverlayImport(input: {
  desired: readonly OverlayDesiredBinding[];
  bindings: readonly OverlayBinding[];
  hostRecords: readonly HostAutomationRecord[];
}): OverlayPlanAction[] {
  const actions: OverlayPlanAction[] = [];
  for (const want of input.desired) {
    const triggerHash = overlayTriggerHash(want.trigger);
    const hostName = deterministicHostAutomationName(want.taskName, triggerHash);
    const existing = input.bindings.find((b) => b.taskName === want.taskName && b.triggerHash === triggerHash);
    if (existing?.tombstone) {
      actions.push({ kind: "skip-tombstoned", taskName: want.taskName, triggerHash });
      continue;
    }
    const byName = input.hostRecords.find((r) => r.name === hostName);
    const byId = existing?.hostId ? input.hostRecords.find((r) => r.id === existing.hostId) : undefined;
    const adopted = byName ?? byId;
    if (adopted) {
      actions.push({ kind: "adopt", taskName: want.taskName, triggerHash, hostId: adopted.id });
      continue;
    }
    const sameTrigger = input.hostRecords.find((r) => overlayTriggerHash(r.trigger) === triggerHash);
    if (sameTrigger) {
      actions.push({ kind: "conflict-manual", taskName: want.taskName, triggerHash, hostId: sameTrigger.id });
      continue;
    }
    actions.push({ kind: "create", taskName: want.taskName, triggerHash, payload: buildOverlayPayload(want) });
  }
  return actions;
}

/** Статусная аннотация host-записи для истории steward (семантика 6). */
export interface OverlayStatusAnnotation {
  lastOutcome: string | null;
  runCount: number;
  lastRunAt: string | null;
  expires: string | null;
}

const KNOWN_OUTCOMES: ReadonlySet<string> = new Set(["fired", "late", "skipped", "disabled", "failed", "expired"]);

/** Маппинг lastOutcome/runCount/lastRunAt/expires host-записи (семантика 6). */
export function mapHostStatusAnnotation(record: HostAutomationRecord): OverlayStatusAnnotation {
  const outcome = record.lastOutcome?.trim().toLowerCase();
  return {
    lastOutcome: outcome && KNOWN_OUTCOMES.has(outcome) ? outcome : null,
    runCount: typeof record.runCount === "number" && record.runCount >= 0 ? Math.trunc(record.runCount) : 0,
    lastRunAt: record.lastRunAt ?? null,
    expires: record.expires ?? null,
  };
}

/** Вердикт сверки одной привязки с живым списком хоста (семантики 3 и 5). */
export type OverlayDriftVerdict =
  | { kind: "ok"; annotation: OverlayStatusAnnotation }
  | { kind: "drift-paused"; hostId: string; annotation: OverlayStatusAnnotation }
  | { kind: "orphaned"; reason: "host-record-missing" | "host-record-done" | "host-record-expired" };

/**
 * Drift/orphan-проверка (семантики 3 и 5):
 * - записи нет, она `done` или истекла → привязка orphaned (steward-определение
 *   не удаляем — решает пользователь);
 * - ручная пауза хоста на enforce-объекте steward → drift: steward ставит своё
 *   исполнение на паузу и алертит, молча обратно НЕ восстанавливает;
 * - shadow-объект на паузе — норма по построению (семантика 1).
 */
export function detectOverlayDrift(
  binding: OverlayBinding,
  hostRecords: readonly HostAutomationRecord[],
): OverlayDriftVerdict {
  if (!binding.hostId) return { kind: "ok", annotation: emptyAnnotation(binding) };
  const record = hostRecords.find((r) => r.id === binding.hostId);
  if (!record) return { kind: "orphaned", reason: "host-record-missing" };
  if (record.status === "done") return { kind: "orphaned", reason: "host-record-done" };
  const annotation = mapHostStatusAnnotation(record);
  if (record.expires && new Date(record.expires).getTime() <= Date.now() && record.status !== "active") {
    return { kind: "orphaned", reason: "host-record-expired" };
  }
  if (binding.mode === "enforce" && binding.owner === "steward" && record.status === "paused") {
    return { kind: "drift-paused", hostId: record.id, annotation };
  }
  return { kind: "ok", annotation };
}

function emptyAnnotation(binding: OverlayBinding): OverlayStatusAnnotation {
  return {
    lastOutcome: binding.lastOutcome,
    runCount: binding.runCount,
    lastRunAt: binding.lastRunAt,
    expires: binding.expires,
  };
}

/** Привязку с помеченным orphaned (семантика 5, обратное направление). */
export function markOverlayOrphaned(binding: OverlayBinding): OverlayBinding {
  return { ...binding, orphaned: true, updatedAt: new Date().toISOString() };
}

/** План удаления задачи steward (семантика 5, прямое направление). */
export interface OverlayDeletionPlan {
  hostDeleteId: string | null;
  tombstone: {
    taskName: string;
    triggerHash: string;
    hostName: string;
    hostId: string | null;
    deletedAt: string;
  };
}

/** Удаление задачи: удалить host-запись и оставить tombstone от молчаливого пересоздания. */
export function planOverlayTaskDeletion(binding: OverlayBinding, now: Date = new Date()): OverlayDeletionPlan {
  return {
    hostDeleteId: binding.hostId,
    tombstone: {
      taskName: binding.taskName,
      triggerHash: binding.triggerHash,
      hostName: binding.hostName,
      hostId: binding.hostId,
      deletedAt: now.toISOString(),
    },
  };
}

/** Владение паузой (семантика 3): steward паузит только свои объекты; resume — владелец или мейнтейнер. */
export function canPauseOverlay(binding: OverlayBinding, actor: OverlayOwner | "maintainer"): boolean {
  if (binding.tombstone) return false;
  if (actor === "maintainer") return true;
  return actor === binding.owner;
}

/** Resume — только владелец объекта или явное действие мейнтейнера (семантика 3). */
export function canResumeOverlay(binding: OverlayBinding, actor: OverlayOwner | "maintainer"): boolean {
  if (binding.tombstone) return false;
  if (actor === "maintainer") return true;
  return actor === binding.owner;
}

/** Ключ слота исполнения (семантика 4): задача + триггер + слот (nextDueAt/явный слот). */
export function overlaySlotKey(binding: Pick<OverlayBinding, "taskName" | "triggerHash">, slot: string): string {
  const value = slot.trim();
  if (!value) throw new Error("ST-134.2: слот исполнения пуст");
  return `${binding.taskName}:${binding.triggerHash}:${value}`;
}

/** Решение о слоте: дедуп повторной доставки и budget kill (семантика 4 + регресс WAVE-3c п.3). */
export interface OverlaySlotDecision {
  execute: boolean;
  reason: "ok" | "duplicate-slot" | "budget-exceeded";
  slotKey: string;
}

/**
 * Повторная доставка того же слота — не второй запуск. Превышение tokenBudget
 * по накопленному использованию — budget kill: слот не исполняем и курсор не
 * двигаем (повторная доставка того же слота на убитом бюджете тоже не бежит).
 */
export function decideOverlaySlotExecution(input: {
  binding: OverlayBinding;
  slot: string;
  usageTokens?: number;
  tokenBudget?: number;
}): OverlaySlotDecision {
  const slotKey = overlaySlotKey(input.binding, input.slot);
  if (input.binding.lastSlot === slotKey) return { execute: false, reason: "duplicate-slot", slotKey };
  if (
    typeof input.tokenBudget === "number" &&
    input.tokenBudget > 0 &&
    typeof input.usageTokens === "number" &&
    input.usageTokens > input.tokenBudget
  ) {
    return { execute: false, reason: "budget-exceeded", slotKey };
  }
  return { execute: true, reason: "ok", slotKey };
}

/** Привязка после исполнения слота: курсор продвинут (вызывать только при execute=true). */
export function advanceOverlaySlot(binding: OverlayBinding, slotKey: string): OverlayBinding {
  return { ...binding, lastSlot: slotKey, updatedAt: new Date().toISOString() };
}

/** Фабрика новой привязки карты из желаемой (для репозитория и тестов). */
export function createOverlayBinding(
  desired: OverlayDesiredBinding,
  options: { hostId?: string | null; now?: Date } = {},
): OverlayBinding {
  const triggerHash = overlayTriggerHash(desired.trigger);
  const action = buildOverlayPayload(desired).action;
  const now = (options.now ?? new Date()).toISOString();
  return {
    taskName: desired.taskName,
    triggerHash,
    actionHash: overlayActionHash(action),
    hostId: options.hostId ?? null,
    hostName: deterministicHostAutomationName(desired.taskName, triggerHash),
    mode: desired.mode,
    owner: desired.owner ?? "steward",
    tombstone: false,
    orphaned: false,
    lastSlot: null,
    lastOutcome: null,
    runCount: 0,
    lastRunAt: null,
    expires: desired.expires ?? null,
    createdAt: now,
    updatedAt: now,
  };
}
