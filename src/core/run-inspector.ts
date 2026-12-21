/**
 * PROD-5: инспектор «почему выбран этот маршрут».
 *
 * Чистый модуль (ST-88.1):_domain-логика не живёт в index.ts и не импортирует
 * CLI/сервер. Все чтения БД инъективны — это позволяет физически проверить
 * объяснение на реальном запуске и на намеренно пустых/сломанных данных.
 *
 * Гарантии: никаких мутаций, сетевых/платных вызовов; снимки промптов,
 * хеши и секреты наружу не попадают (safeText + явный белый список полей).
 */
import {
  CLOUD_FAILURE_THRESHOLD,
  LOCAL_SUCCESS_THRESHOLD,
  MIN_RUNS_FOR_DECISION,
  capabilityConfidence,
  decideCapabilityFallback,
} from "./router/capability-math.js";
import type { RoutingDecisionTrace } from "./router/dispatch.js";
import { evaluateCloudSpendCap, getCloudSpendCapConfig, sumCloudSpendUsd } from "./cloud-spend-cap.js";
import type { LedgerRouterRow } from "./dataset-export.js";
import { safeText } from "./routing-spend.js";
import { getCapability } from "../db/capability-repo.js";
import { getRun, listAllGateOutcomes, listGateOutcomes, listRunSteps, listRuns } from "../db/runs-repo.js";

export const RUN_INSPECTOR_SCHEMA_VERSION = 1;

export interface RouteExplanationView {
  taskType: string;
  target: string | null;
  transport: string | null;
  executor: string | null;
  source: string | null;
  reason: string | null;
  routingReason: string | null;
  decision: {
    target: string;
    reason: string;
    effectiveSuccessRate: number | null;
    runsTotal: number;
  } | null;
  exploreBandit: {
    target: string;
    reason: string;
    exploration: boolean;
    remainingRuns: number;
  } | null;
  routerV2: Record<string, string | number | boolean | null> | null;
  stepName: string | null;
}

export interface GateExplanationView {
  stepName: string | null;
  taskType: string | null;
  executor: string | null;
  routeSource: string | null;
  routeReason: string | null;
  verdict: string | null;
  attemptsToPass: number | null;
  firstPass: boolean | null;
  modelVersion: string | null;
  tokens: number | null;
  costUsd: number | null;
  gateDurationMs: number | null;
  createdAt: string | null;
}

export interface CapabilityExplanationView {
  taskType: string;
  model: string | null;
  runsTotal: number;
  runsPassed: number;
  successRate: number | null;
  effectiveSuccessRate: number | null;
  confidence: number;
  threshold: number;
  target: "local" | "cloud" | "review";
  evidence: string;
}

export interface CapView {
  enabled: boolean;
  weeklyCap: number | null;
  monthlyCap: number | null;
  spentWeekUsd: number;
  spentMonthUsd: number;
  unknownWeek: number;
  unknownMonth: number;
  alert80: boolean;
  alert100: boolean;
  holdCloud: boolean;
  reasons: string[];
}

export interface CostView {
  tokens: number;
  costUsd: number;
  unknownRows: number;
  source: "gate_outcomes" | "none";
}

export interface InspectorBase {
  schemaVersion: number;
  available: boolean;
  error?: string;
  notes: string[];
  capability: CapabilityExplanationView | null;
  cap: CapView | null;
  cost: CostView;
}

export interface RunExplanation extends InspectorBase {
  kind: "run";
  runId: string;
  taskName: string | null;
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  errorText: string | null;
  routing: RouteExplanationView[];
  steps: {
    stepId: string;
    stepName: string;
    position: number;
    status: string;
    attempt: number;
    startedAt: string | null;
    finishedAt: string | null;
    error: string | null;
    output: string | null;
  }[];
  gates: GateExplanationView[];
  outcome: { verdict: "pass" | "fail" | "partial" | "no-data"; summary: string };
  history: {
    correlated: boolean;
    records: {
      taskName: string | null;
      status: string | null;
      startedAt: string | null;
      durationMs: number | null;
      model: string | null;
      tokens: number | null;
      costUsd: number | null;
    }[];
  };
}

export interface RouteExplanation extends InspectorBase {
  kind: "route";
  taskType: string;
  thresholds: {
    localSuccess: number;
    cloudFailure: number;
    minRuns: number;
    confidence: number;
    decision: string;
    reason: string;
  };
  recent: GateExplanationView[];
}

export interface RunInspectorDeps {
  getRun: (id: string) => unknown;
  listRunSteps: (runId: string) => unknown[];
  listGateOutcomes: (limit?: number) => unknown[];
  listAllGateOutcomes: () => unknown[];
  listRuns: (taskName?: string | null, limit?: number) => unknown[];
  getCapability: (taskType: string) => unknown;
  getCapConfig: () => unknown;
  now: () => Date;
  getHistory?: (taskName?: string, limit?: number) => unknown[];
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const asText = (value: unknown, max = 300): string | null => {
  if (typeof value !== "string" || value.length === 0) return null;
  return safeText(value, { max });
};

const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const asBoolean = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

function routeView(raw: unknown, stepName: string | null): RouteExplanationView | null {
  const t = asRecord(raw);
  if (!asText(t.taskType, 120)) return null;
  const decision = asRecord(t.decision);
  const bandit = asRecord(t.exploreBandit);
  const routerV2 = asRecord(t.routerV2);
  const router: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(routerV2).slice(0, 12)) {
    if (typeof value === "string") router[key] = safeText(value, { max: 200 });
    else if (typeof value === "number" || typeof value === "boolean") router[key] = value;
    else if (value === null) router[key] = null;
  }
  return {
    taskType: String(t.taskType),
    target: asText(t.target, 120),
    transport: asText(t.transport, 120),
    executor: asText(t.executor, 120),
    source: asText(t.source, 120),
    reason: asText(t.reason, 300),
    routingReason: asText(t.routingReason, 300),
    decision: asText(decision.target, 120)
      ? {
          target: String(decision.target),
          reason: safeText(String(decision.reason ?? ""), { max: 300 }) ?? "",
          effectiveSuccessRate: asNumber(decision.effectiveSuccessRate),
          runsTotal: asNumber(decision.runsTotal) ?? 0,
        }
      : null,
    exploreBandit: asText(bandit.target, 120)
      ? {
          target: String(bandit.target),
          reason: safeText(String(bandit.reason ?? ""), { max: 300 }) ?? "",
          exploration: asBoolean(bandit.exploration) ?? false,
          remainingRuns: asNumber(bandit.remainingRuns) ?? 0,
        }
      : null,
    routerV2: Object.keys(router).length > 0 ? router : null,
    stepName,
  };
}

function gateView(raw: unknown): GateExplanationView {
  const g = asRecord(raw);
  return {
    stepName: asText(g.stepName, 120),
    taskType: asText(g.taskType, 120),
    executor: asText(g.executor, 120),
    routeSource: asText(g.routeSource, 120),
    routeReason: asText(g.routeReason, 300),
    verdict: asText(g.verdict, 60),
    attemptsToPass: asNumber(g.attemptsToPass),
    firstPass: asBoolean(g.firstPass),
    modelVersion: asText(g.modelVersion, 120),
    tokens: asNumber(g.tokens),
    costUsd: asNumber(g.costUsd),
    gateDurationMs: asNumber(g.gateDurationMs),
    createdAt: asText(g.createdAt, 60),
  };
}

function capabilityView(raw: unknown, taskType: string): CapabilityExplanationView | null {
  const c = asRecord(raw);
  if (Object.keys(c).length === 0) return null;
  const runsTotal = asNumber(c.runsTotal) ?? 0;
  const effective = asNumber(c.effectiveSuccessRate) ?? asNumber(c.successRate);
  const confidence = capabilityConfidence(
    { effectiveSuccessRate: effective ?? 0, runsTotal } as never,
    MIN_RUNS_FOR_DECISION,
  );
  const target: CapabilityExplanationView["target"] =
    runsTotal < MIN_RUNS_FOR_DECISION || effective === null
      ? "review"
      : effective >= LOCAL_SUCCESS_THRESHOLD
        ? "local"
        : effective <= CLOUD_FAILURE_THRESHOLD
          ? "cloud"
          : "review";
  return {
    taskType,
    model: asText(c.model, 120),
    runsTotal,
    runsPassed: asNumber(c.runsPassed) ?? 0,
    successRate: asNumber(c.successRate),
    effectiveSuccessRate: effective,
    confidence,
    threshold: LOCAL_SUCCESS_THRESHOLD,
    target,
    evidence:
      runsTotal < MIN_RUNS_FOR_DECISION
        ? `Мало доказательств: ${runsTotal} из ${MIN_RUNS_FOR_DECISION} запусков — решение не считается уверенным.`
        : `Эффективная успешность ${(effective ?? 0).toFixed(3)} при ${runsTotal} запусках.`,
  };
}

function capView(config: unknown, gates: unknown[], now: Date): CapView {
  const cfg = asRecord(config);
  const summary = sumCloudSpendUsd(gates as LedgerRouterRow[], now);
  const evaluation = evaluateCloudSpendCap({
    config: cfg as never,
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
    enabled: evaluation.enabled,
    weeklyCap: evaluation.weeklyCap,
    monthlyCap: evaluation.monthlyCap,
    spentWeekUsd: evaluation.spentWeekUsd,
    spentMonthUsd: evaluation.spentMonthUsd,
    unknownWeek: evaluation.unknownWeek,
    unknownMonth: evaluation.unknownMonth,
    alert80: evaluation.alert80,
    alert100: evaluation.alert100,
    holdCloud: evaluation.holdCloud,
    reasons: evaluation.reasons.map((r) => safeText(r, { max: 200 }) ?? ""),
  };
}

function costView(gates: unknown[]): CostView {
  let tokens = 0;
  let costUsd = 0;
  let unknownRows = 0;
  for (const raw of gates) {
    const g = asRecord(raw);
    const t = asNumber(g.tokens);
    const c = asNumber(g.costUsd);
    if (t !== null) tokens += t;
    if (c !== null) costUsd += c;
    else unknownRows += 1;
  }
  return {
    tokens,
    costUsd: Math.round(costUsd * 1e6) / 1e6,
    unknownRows,
    source: gates.length > 0 ? "gate_outcomes" : "none",
  };
}

function baseFrom(deps: RunInspectorDeps, taskType: string, gates: unknown[]): InspectorBase {
  const notes: string[] = [];
  let capability: CapabilityExplanationView | null = null;
  let cap: CapView | null = null;
  let error: string | undefined;
  try {
    capability = capabilityView(deps.getCapability(taskType), taskType);
    if (!capability) notes.push(`Capability-карта для «${taskType}» отсутствует — порог применить не к чему.`);
  } catch (err) {
    error = err instanceof Error ? err.message : "capability недоступна";
    notes.push("Capability-карта недоступна: показан честный простой.");
  }
  try {
    cap = capView(deps.getCapConfig(), gates, deps.now());
    if (!cap.enabled) notes.push("Лимиты расхода не заданы: удержание по cap не применялось.");
    if (cap.unknownWeek + cap.unknownMonth > 0) {
      notes.push("Есть облачные строки с неизвестной ценой: они показаны как null, а не 0.");
    }
  } catch (err) {
    error = error ?? (err instanceof Error ? err.message : "cap недоступен");
    notes.push("Конфигурация лимитов недоступна: влияние cap не определено.");
  }
  const cost = costView(gates);
  if (cost.source === "none") notes.push("Записей гейта нет — стоимость и токены не известны.");
  return {
    schemaVersion: RUN_INSPECTOR_SCHEMA_VERSION,
    available: error === undefined,
    ...(error ? { error: safeText(error, { max: 300 }) ?? undefined } : {}),
    notes,
    capability,
    cap,
    cost,
  };
}

export function buildRunExplanation(deps: RunInspectorDeps, runId: string): RunExplanation {
  let raw: unknown;
  try {
    raw = deps.getRun(runId);
  } catch (err) {
    const message = err instanceof Error ? err.message : "БД недоступна";
    return {
      schemaVersion: RUN_INSPECTOR_SCHEMA_VERSION,
      kind: "run",
      runId: safeText(runId, { max: 200 }) ?? "",
      taskName: null,
      status: "no-data",
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      errorText: safeText(message, { max: 300 }),
      routing: [],
      steps: [],
      gates: [],
      outcome: { verdict: "no-data", summary: `Запуск не прочитан: ${safeText(message, { max: 200 })}` },
      history: { correlated: false, records: [] },
      available: false,
      error: safeText(message, { max: 300 }) ?? undefined,
      notes: [],
      capability: null,
      cap: null,
      cost: { tokens: 0, costUsd: 0, unknownRows: 0, source: "none" },
    };
  }
  const run = asRecord(raw);
  if (Object.keys(run).length === 0) {
    return {
      schemaVersion: RUN_INSPECTOR_SCHEMA_VERSION,
      kind: "run",
      runId: safeText(runId, { max: 200 }) ?? "",
      taskName: null,
      status: "no-data",
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      errorText: null,
      routing: [],
      steps: [],
      gates: [],
      outcome: { verdict: "no-data", summary: `Запуск ${safeText(runId, { max: 120 })} не найден.` },
      history: { correlated: false, records: [] },
      available: true,
      notes: ["Данных нет: маршрут, гейты и стоимость не известны."],
      capability: null,
      cap: null,
      cost: { tokens: 0, costUsd: 0, unknownRows: 0, source: "none" },
    };
  }

  const id = String(run.id ?? runId);
  const taskName = asText(run.taskName, 200);
  const stepsRaw = deps.listRunSteps(id);
  const gatesRaw = deps.listGateOutcomes(1000).filter((g) => asRecord(g).runId === id);
  const routing: RouteExplanationView[] = [];
  const meta = asRecord(run.metadata);
  if (Array.isArray(meta.routes)) {
    for (const item of meta.routes) {
      const view = routeView(item, null);
      if (view) routing.push(view);
    }
  }
  const steps: RunExplanation["steps"] = [];
  for (const rawStep of stepsRaw) {
    const s = asRecord(rawStep);
    const stepId = String(s.id ?? "");
    const stepName = asText(s.stepName, 200) ?? "";
    const metadata = asRecord(s.metadata);
    const trace = metadata.trace ?? metadata.routingTrace ?? metadata;
    const view = routeView(trace, stepName);
    if (view) routing.push(view);
    steps.push({
      stepId,
      stepName,
      position: asNumber(s.position) ?? 0,
      status: asText(s.status, 60) ?? "unknown",
      attempt: asNumber(s.attempt) ?? 1,
      startedAt: asText(s.startedAt, 60),
      finishedAt: asText(s.finishedAt, 60),
      error: asText(s.error, 300),
      output: asText(s.output, 400),
    });
  }
  const gates = gatesRaw.map(gateView);
  const taskType = routing[0]?.taskType ?? gates[0]?.taskType ?? taskName ?? "unknown";
  const base = baseFrom(deps, taskType, gatesRaw);
  const start = Date.parse(String(run.startedAt ?? ""));
  const finish = Date.parse(String(run.finishedAt ?? ""));
  const durationMs = Number.isFinite(start) && Number.isFinite(finish) ? Math.max(0, finish - start) : null;
  const verdicts = gates.map((g) => g.verdict);
  const outcome: RunExplanation["outcome"] =
    verdicts.length === 0
      ? { verdict: "no-data", summary: "Нет записей гейтов — исход маршрута не подтверждён." }
      : verdicts.includes("pass")
        ? { verdict: "pass", summary: "Гейт пройден: эскалация завершилась сохранением результата." }
        : { verdict: "fail", summary: "Гейт не пройден: локальная попытка не дала объективного доказательства." };

  const historyRecords: RunExplanation["history"]["records"] = [];
  let correlated = false;
  if (deps.getHistory && taskName) {
    try {
      for (const row of deps.getHistory(taskName, 5)) {
        const h = asRecord(row);
        if (asText(h.runId, 200) === id || asText(h.durableRunId, 200) === id) correlated = true;
        historyRecords.push({
          taskName: asText(h.taskName, 200),
          status: asText(h.status, 60),
          startedAt: asText(h.startedAt, 60),
          durationMs: asNumber(h.durationMs),
          model: asText(h.model, 120),
          tokens: asNumber(h.tokens),
          costUsd: asNumber(h.costUsd),
        });
      }
    } catch {
      historyRecords.length = 0;
    }
  }
  base.notes.push(
    correlated
      ? "История связана с запуском по durable runId."
      : "История планировщика не имеет durable runId: связь с запуском не доказана (показаны соседние записи).",
  );

  return {
    ...base,
    kind: "run",
    runId: id,
    taskName,
    status: asText(run.status, 60) ?? "unknown",
    startedAt: asText(run.startedAt, 60),
    finishedAt: asText(run.finishedAt, 60),
    durationMs,
    errorText: asText(run.error, 300),
    routing,
    steps,
    gates,
    outcome,
    history: { correlated, records: historyRecords },
  };
}

export function buildRouteExplanation(deps: RunInspectorDeps, taskType: string): RouteExplanation {
  const safeType = safeText(taskType, { max: 120 }) ?? "";
  const all = deps.listAllGateOutcomes();
  const recentRaw = all.filter((g) => asRecord(g).taskType === taskType).slice(0, 20);
  const gates = recentRaw.map(gateView);
  const base = baseFrom(deps, taskType, recentRaw);
  let decision = decideCapabilityFallback({ taskType, record: null, available: [] });
  try {
    const record = deps.getCapability(taskType);
    if (record) decision = decideCapabilityFallback({ taskType, record: record as never, available: [] });
  } catch {
    base.notes.push("Capability-карта недоступна: решение показано по порогам без доказательств.");
  }
  base.notes.push("Альтернативы не заданы конфигурацией: fallback не применялся.");
  if (gates.length === 0) base.notes.push("Решений по этому типу задачи ещё нет — показан только порог.");
  return {
    ...base,
    kind: "route",
    taskType: safeType,
    thresholds: {
      localSuccess: LOCAL_SUCCESS_THRESHOLD,
      cloudFailure: CLOUD_FAILURE_THRESHOLD,
      minRuns: MIN_RUNS_FOR_DECISION,
      confidence: decision.confidence,
      decision: decision.selected ?? "не выбрана",
      reason: decision.reason,
    },
    recent: gates,
  };
}

export function formatInspectorHuman(report: RunExplanation | RouteExplanation): string {
  const lines: string[] = [`Схема: ${report.schemaVersion}`];
  if (report.kind === "run") {
    lines.push(`Запуск: ${report.runId} · задача: ${report.taskName ?? "н/д"} · статус: ${report.status}`);
    lines.push(`Исход: ${report.outcome.summary}`);
    if (report.routing.length === 0) lines.push("Маршрут: данных нет.");
    for (const route of report.routing) {
      lines.push(
        `Маршрут [${route.stepName ?? "run"}]: ${route.target ?? "н/д"} / ${route.executor ?? "н/д"} — ${route.routingReason ?? route.reason ?? "без причины"}`,
      );
      if (route.decision) {
        lines.push(
          `  порог: successRate=${route.decision.effectiveSuccessRate ?? "н/д"} runs=${route.decision.runsTotal} (${route.decision.reason})`,
        );
      }
    }
    for (const gate of report.gates) {
      lines.push(
        `Гейт [${gate.stepName ?? "н/д"}]: ${gate.verdict ?? "н/д"} · ${gate.tokens ?? "н/д"} токенов · $${gate.costUsd ?? "н/д"} · ${gate.routeReason ?? "причина не записана"}`,
      );
    }
  } else {
    lines.push(`Тип задачи: ${report.taskType}`);
    lines.push(
      `Пороги: local≥${report.thresholds.localSuccess}, cloud≤${report.thresholds.cloudFailure}, мин. запусков=${report.thresholds.minRuns}`,
    );
    lines.push(
      `Решение: ${report.thresholds.decision} (${report.thresholds.reason}), confidence=${report.thresholds.confidence}`,
    );
    lines.push(`Речений записано: ${report.recent.length}`);
  }
  if (report.capability) {
    lines.push(
      `Capability: ${report.capability.taskType} → ${report.capability.target}, ${report.capability.runsTotal} запусков (${report.capability.evidence})`,
    );
  }
  if (report.cap) {
    lines.push(
      `Cap: неделя $${report.cap.spentWeekUsd}/${report.cap.weeklyCap ?? "не задан"}, месяц $${report.cap.spentMonthUsd}/${report.cap.monthlyCap ?? "не задан"}, alert80=${report.cap.alert80}, alert100=${report.cap.alert100}`,
    );
  }
  lines.push(
    `Стоимость: ${report.cost.tokens} токенов, $${report.cost.costUsd}, строк с неизвестной ценой: ${report.cost.unknownRows}`,
  );
  for (const note of report.notes) lines.push(`Примечание: ${note}`);
  if (!report.available) lines.push(`Ошибка: ${report.error ?? "неизвестная"}`);
  return lines.join("\n");
}

export function createRunInspectorEnvironment(): RunInspectorDeps {
  return {
    getRun,
    listRunSteps,
    listGateOutcomes,
    listAllGateOutcomes,
    listRuns,
    getCapability,
    getCapConfig: getCloudSpendCapConfig,
    now: () => new Date(),
  };
}

// Реэкспорт для физических проверок: тест может подставить свои данные,
// не открывая реальную БД.
export { listRuns as listInspectorRuns };
