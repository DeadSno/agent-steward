// ST-45: CEP + incoming events (схема, корреляция, идемпотентность).
//
// Проверяем чистые функции нового модуля event-correlation (re-export из execution).
// Запуск: node test-events-cep.mjs (после npm run build).
import assert from "node:assert/strict";

const check = (cond, msg, detail) => {
  if (!cond) {
    console.error("FAIL: " + msg + (detail ? " :: " + detail : ""));
    process.exitCode = 1;
  } else {
    console.log("OK: " + msg);
  }
};

const execMod = await import("../../dist/core/execution.js");

const {
  IncomingEventSchema,
  normalizeIncomingEvent,
  eventDeliveryKey,
  isDuplicateEventDelivery,
  recordEventDelivery,
  eventDeliveryKeyForTask,
  isDuplicateEventDeliveryForTask,
  recordEventDeliveryForTask,
  clearEventDelivery,
  resetEventDeliveryStore,
  deferredEventDeliveryKey,
  isDeferredEventDelivery,
  recordDeferredEventDelivery,
  clearDeferredEventDelivery,
  resetDeferredEventDeliveryStore,
  deferredEventDeliveryStoreSize,
  correlateIncomingEvents,
  eventMatchesPattern,
  normalizeEvent,
  correlateEvents,
  isDuplicateEvent,
  resetEventDedup,
  recordEvent,
  clearEvent,
  isDeferredEvent,
  recordDeferredEvent,
  clearDeferredEvent,
} = execMod;

// --- 1. Схема входящего события -------------------------------------------
const parsed = IncomingEventSchema.parse({ event: "deploy.finished", eventId: "e-1", payload: { value: 5 } });
check(parsed.event === "deploy.finished" && parsed.eventId === "e-1", "схема принимает каноническое событие");

const norm = normalizeIncomingEvent({ eventName: "build.done", id: "d-9", server: "ci" });
check(norm.ok === true && norm.event.event === "build.done" && norm.event.eventId === "d-9" && norm.event.server === "ci",
  "normalizeIncomingEvent: eventName->event, id->eventId");

const bad = normalizeIncomingEvent(null);
check(bad.ok === false && Array.isArray(bad.errors) && bad.errors.length > 0, "normalizeIncomingEvent: null -> ошибка");

const fromStr = normalizeIncomingEvent("ping");
check(fromStr.ok === true && fromStr.event.event === "ping", "normalizeIncomingEvent: строка -> event");

// --- 2. CEP-корреляция ----------------------------------------------------
const events = [
  { type: "start", value: 1 },
  { type: "cpu", value: 10 },
  { type: "cpu", value: 20 },
  { type: "finish", value: 3 },
];
const seq = correlateIncomingEvents(events, { kind: "sequence", sequence: ["cpu", "finish"] });
check(seq.matched === true && JSON.stringify(seq.indices) === "[2,3]", "CEP: последовательность cpu->finish");

const agg = correlateIncomingEvents(events, { kind: "aggregate", types: ["cpu"], aggregate: "sum", min: 25 });
check(agg.matched === true && agg.aggregate === 30, "CEP: агрегат sum cpu = 30");

check(eventMatchesPattern(events, { kind: "sequence", sequence: ["start", "finish"] }) === false,
  "CEP: отсутствующая последовательность не совпадает");

// --- 3. Ключ доставки -----------------------------------------------------
const key = eventDeliveryKey({ event: "deploy.finished", server: "ci", eventId: "e-1" });
check(key === "ci::deploy.finished::e-1", "eventDeliveryKey: scoped key", key);
check(eventDeliveryKey({ event: "deploy.finished" }) === "", "eventDeliveryKey: без eventId -> пусто");

// --- 4. Идемпотентность при повторной доставке ----------------------------
resetEventDeliveryStore();
const k = "ci::deploy.finished::dup-1";
check(isDuplicateEventDelivery(k).duplicate === false, "первый раз: не дубль");
recordEventDelivery(k);
check(isDuplicateEventDelivery(k).duplicate === true, "повтор: дубль");
clearEventDelivery(k);
check(isDuplicateEventDelivery(k).duplicate === false, "после clear: не дубль");

// alias names
resetEventDedup();
recordEventDelivery("a::b::c");
check(isDuplicateEvent("a::b::c").duplicate === true, "alias isDuplicateEvent работает");

// --- 4b. ST-107.1: один eventId адресует несколько подписчиков -------------
resetEventDeliveryStore();
const sharedKey = eventDeliveryKey({ event: "deploy.finished", server: "ci", eventId: "shared-1" });
const subA = "subscriber-A";
const subB = "subscriber-B";
check(
  eventDeliveryKeyForTask(sharedKey, subA) === `${sharedKey}::task::${subA}` &&
    eventDeliveryKeyForTask(sharedKey, subA) !== eventDeliveryKeyForTask(sharedKey, subB),
  "ST-107.1: ключ доставки различает подписчиков",
);
check(
  isDuplicateEventDeliveryForTask(sharedKey, subA).duplicate === false &&
    isDuplicateEventDeliveryForTask(sharedKey, subB).duplicate === false,
  "ST-107.1: первый eventId не дубль ни для одного подписчика",
);
recordEventDeliveryForTask(sharedKey, subA);
check(
  isDuplicateEventDeliveryForTask(sharedKey, subA).duplicate === true &&
    isDuplicateEventDeliveryForTask(sharedKey, subB).duplicate === false,
  "ST-107.1: доставка подписчику A не делает дублем подписчика B",
);
recordEventDeliveryForTask(sharedKey, subB);
check(
  isDuplicateEventDeliveryForTask(sharedKey, subB).duplicate === true,
  "ST-107.1: повтор для того же подписчика — дубль",
);
resetEventDeliveryStore();
recordEventDelivery(sharedKey); // ключ, записанный до ST-107.1
const legacyDup = isDuplicateEventDeliveryForTask(sharedKey, subA);
check(
  legacyDup.duplicate === true && legacyDup.reason.includes("legacy key"),
  "ST-107.1: Legacy-глобальный ключ читается как дубль",
);
check(
  isDuplicateEventDeliveryForTask("", subA).duplicate === false && eventDeliveryKeyForTask("", subA) === "",
  "ST-107.1: пустой ключ не создаёт доставку",
);
resetEventDeliveryStore();

// --- 5. normalizeEvent alias ----------------------------------------------
const a2 = normalizeEvent({ event: "x", eventId: "y" });
check(a2.ok === true && a2.event.eventId === "y", "alias normalizeEvent");

// --- 6. ST-96.3: учёт отложенных доставок --------------------------------
resetDeferredEventDeliveryStore();
const pendingKey = deferredEventDeliveryKey("ci::deploy.finished::e-1", "deploy-task");
check(pendingKey === "ci::deploy.finished::e-1::deploy-task", "ST-96.3: deferred key scoped по подписчику", pendingKey);
check(deferredEventDeliveryKey("", "task") === "", "ST-96.3: пустой ключ не создаёт deferred-запись");
check(isDeferredEventDelivery(pendingKey).duplicate === false, "ST-96.3: первая отложенная доставка не дубль");
recordDeferredEventDelivery(pendingKey);
check(isDeferredEventDelivery(pendingKey).duplicate === true, "ST-96.3: повтор отложенной доставки — дубль");
check(deferredEventDeliveryStoreSize() === 1, "ST-96.3: deferred store содержит одну запись");
// Отложенная доставка не должна попадать в store доставленных событий:
// после освобождения чек-аута тот же eventId обязан запуститься.
check(isDuplicateEventDelivery("ci::deploy.finished::e-1").duplicate === false,
  "ST-96.3: deferred не считается доставленным событием");
check(isDeferredEventDelivery(pendingKey, Date.now() + 24 * 60 * 60 * 1000 + 1).duplicate === false,
  "ST-96.3: deferred-запись истекает по TTL");
clearDeferredEventDelivery(pendingKey);
check(isDeferredEventDelivery(pendingKey).duplicate === false, "ST-96.3: после clear повтор не дубль");
check(deferredEventDeliveryKey("k", "a") !== deferredEventDeliveryKey("k", "b"),
  "ST-96.3: разные подписчики не делят deferred-ключ");
resetDeferredEventDeliveryStore();
check(deferredEventDeliveryStoreSize() === 0, "ST-96.3: reset очищает deferred store");

// --- 7. CR-20: legacy-алиасы — документированная совместимость, запинены ---
// Решение 2026-12-14 (CR-20, вариант keep): короткие алиасы остаются публичной
// поверхностью через execution.ts export *; этот блок пинит identity, чтобы
// удаление/переименование не прошло молча.
check(recordEvent === recordEventDelivery, "CR-20: recordEvent === recordEventDelivery");
check(clearEvent === clearEventDelivery, "CR-20: clearEvent === clearEventDelivery");
check(normalizeEvent === normalizeIncomingEvent, "CR-20: normalizeEvent === normalizeIncomingEvent");
check(correlateEvents === correlateIncomingEvents, "CR-20: correlateEvents === correlateIncomingEvents");
check(isDuplicateEvent === isDuplicateEventDelivery, "CR-20: isDuplicateEvent === isDuplicateEventDelivery");
check(resetEventDedup === resetEventDeliveryStore, "CR-20: resetEventDedup === resetEventDeliveryStore");
check(isDeferredEvent === isDeferredEventDelivery, "CR-20: isDeferredEvent === isDeferredEventDelivery");
check(recordDeferredEvent === recordDeferredEventDelivery, "CR-20: recordDeferredEvent === recordDeferredEventDelivery");
check(clearDeferredEvent === clearDeferredEventDelivery, "CR-20: clearDeferredEvent === clearDeferredEventDelivery");
resetEventDeliveryStore();
recordEvent("cr20::alias");
check(isDuplicateEventDelivery("cr20::alias").duplicate === true, "CR-20: recordEvent пишет в тот же store дедупа");
clearEvent("cr20::alias");
check(isDuplicateEventDelivery("cr20::alias").duplicate === false, "CR-20: clearEvent очищает тот же store");
resetDeferredEventDeliveryStore();
recordDeferredEvent("cr20::pending");
check(isDeferredEvent("cr20::pending").duplicate === true, "CR-20: recordDeferredEvent/isDeferredEvent — тот же store");
clearDeferredEvent("cr20::pending");
check(isDeferredEvent("cr20::pending").duplicate === false, "CR-20: clearDeferredEvent очищает тот же store");

console.log("events-cep tests done");
