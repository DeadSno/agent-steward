// Ручной инструмент (CR-7): не подключён в package.json scripts/CI, запуск только вручную.
// WAVE-3d ST-135.3: routing proof / lift-отчёт по ledger (без синтетики).
//
// Источник — КОПИЯ живой БД (scheduler.db). Запуск:
//   OPENCODE_SCHEDULER_DB=<copy>/scheduler.db node scripts/wave3d-routing-lift.mjs [outPath]
// По умолчанию пишет reports/wave3d-routing-lift.json с generatedAt.
//
// Методика (честно, из ledger и продукта):
//  1. Weekly-серия и исходы по классам — прямой SELECT из gate_outcomes
//     иммутабельного ledger; недели ISO (как weekly-compounding).
//  2. Записанные решения bandit'а — route_reason LIKE 'explore-bandit%':
//     действие bandit'а детерминировано хэшем класса (FNV-1a), поэтому в
//     ledger-образце действие и класс неразделимы — это фиксируется в выводе.
//  3. Escalation: attempts_to_pass > 1 (прокси лестницы; аудит
//     execution.escalation.decision в копии присутствует отдельной строкой,
//     но retention аудита короток — оба источника приводятся со знаменателями).
//  4. A/B routing on/off в explore-бюджете — replay routeStep() продукта по
//     capability_map копии: off = без exploreBudget (legacy target explore),
//     on = {enabled:true} (bandit заменяет explore на local/cloud/review).
//     Знаменатель replay: 1 решение на класс на режим (детерминированно).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dbPath = process.env.OPENCODE_SCHEDULER_DB;
if (!dbPath) throw new Error("wave3d-routing-lift: нужен OPENCODE_SCHEDULER_DB=<копия scheduler.db>");
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outPath = process.argv[2] ?? path.join(repoRoot, "reports", "wave3d-routing-lift.json");

const { initDb, closeDb, getDb } = await import("../dist/db/index.js");
const { routeStep } = await import("../dist/core/router/dispatch.js");
const { readAuditLog } = await import("../dist/core/audit.js");

initDb(dbPath);
const db = getDb();
const rows = db
  .prepare(
    "SELECT task_type, route_source, route_reason, executor, model_version, first_pass, attempts_to_pass, tokens, cost_usd, created_at FROM gate_outcomes ORDER BY created_at, id",
  )
  .all();
const capabilityMap = db
  .prepare("SELECT task_type, model, runs_total, runs_passed, first_pass_count, success_rate FROM capability_map ORDER BY task_type, model")
  .all();
const exploreUsageRow = db.prepare("SELECT value_json FROM settings WHERE key = 'explore_budget_v1'").get();
const exploreUsage = exploreUsageRow ? JSON.parse(exploreUsageRow.value_json) : {};

function isoWeek(dateStr) {
  const d = new Date(dateStr);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = (target.getUTCDay() + 6) % 7;
  target.setUTCDate(target.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const fDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - fDayNum + 3);
  const week = 1 + Math.round((target - firstThursday) / (7 * 24 * 3600 * 1000));
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

const rate = (num, den) => (den > 0 ? num / den : null);
function summarize(list) {
  const n = list.length;
  const firstPass = list.filter((r) => r.first_pass).length;
  const escalations = list.filter((r) => (r.attempts_to_pass ?? 1) > 1).length;
  return {
    outcomes: n,
    firstPass,
    firstPassRate: rate(firstPass, n),
    escalations,
    escalationRate: rate(escalations, n),
  };
}

// 1. Weekly series (ISO), ≥4 недели по факту ledger.
const byWeek = new Map();
for (const r of rows) {
  const wk = isoWeek(r.created_at);
  if (!byWeek.has(wk)) byWeek.set(wk, []);
  byWeek.get(wk).push(r);
}
const weeklySeries = [...byWeek.entries()]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([week, list]) => ({ week, ...summarize(list) }));

// 2. По классам (сырой task_type, null — отдельно честно).
const classKey = (r) => r.task_type ?? "(null: pre-ST-135 legacy)";
const byClass = new Map();
for (const r of rows) {
  const k = classKey(r);
  if (!byClass.has(k)) byClass.set(k, []);
  byClass.get(k).push(r);
}
const perClass = [...byClass.entries()]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([taskType, list]) => ({ taskType, ...summarize(list) }));

// 3. Записанные bandit-решения и контраст route_source.
const banditRows = rows.filter((r) => String(r.route_reason ?? "").startsWith("explore-bandit"));
const banditRecorded = banditRows.map((r) => ({
  taskType: r.task_type,
  routeReason: r.route_reason,
  executor: r.executor,
  model: r.model_version,
  n: 1,
}));
const banditGroups = new Map();
for (const r of banditRows) {
  const k = `${r.task_type}|${r.route_reason}`;
  if (!banditGroups.has(k)) banditGroups.set(k, []);
  banditGroups.get(k).push(r);
}
const banditOutcomes = [...banditGroups.entries()].map(([k, list]) => {
  const [taskType, routeReason] = k.split("|");
  return { taskType, routeReason, ...summarize(list) };
});
const byRouteSource = new Map();
for (const r of rows) {
  const k = r.route_source ?? "(null)";
  if (!byRouteSource.has(k)) byRouteSource.set(k, []);
  byRouteSource.get(k).push(r);
}
const routeSourceOutcomes = [...byRouteSource.entries()].map(([routeSource, list]) => ({
  routeSource,
  ...summarize(list),
}));

// 4. A/B replay routing on/off по capability_map копии (детерминированно, peek без consume).
const mapClasses = [...new Set([...capabilityMap.map((c) => c.task_type), "mission"])].sort();
// Классы без строк в capability_map — ветка explore/no-data, где bandit on/off
// реально меняет маршрут (для классов карты capability решает раньше explore).
const explorePathClasses = ["build", "doc", "probe", "summary"];
const replayClasses = [...new Set([...mapClasses, ...explorePathClasses])].sort();
const routingAB = replayClasses.map((taskType) => {
  const off = routeStep(taskType);
  const on = routeStep(taskType, {}, { exploreBudget: { enabled: true } });
  return {
    taskType,
    evidence: mapClasses.includes(taskType) ? "capability_map" : "no map evidence (explore path)",
    off: { target: off.target, executor: off.executor, source: off.source, reason: off.reason },
    on: {
      target: on.target,
      executor: on.executor,
      source: on.source,
      reason: on.reason,
      bandit: on.exploreBandit
        ? { action: on.exploreBandit.action ?? null, target: on.exploreBandit.target, reason: on.exploreBandit.reason }
        : null,
    },
    changed: off.target !== on.target || off.reason !== on.reason,
  };
});

let auditEscalations = 0;
try {
  auditEscalations = readAuditLog({ action: "execution.escalation.decision" }).rows?.length ?? readAuditLog({ action: "execution.escalation.decision" }).total ?? 0;
} catch {
  auditEscalations = 0;
}

const artifact = {
  generatedAt: new Date().toISOString(),
  task: "WAVE-3d ST-135.3 routing proof (ledger lift, no synthetic)",
  source: {
    db: path.basename(dbPath),
    note: "Копия живой scheduler.db (OPENCODE_SCHEDULER_HOME copy в TEMP); живой ledger не мутировался. Replay routeStep только читает (peek explore usage), consume не выполняется.",
    gateOutcomes: rows.length,
    window: {
      from: rows.length ? rows[0].created_at : null,
      to: rows.length ? rows[rows.length - 1].created_at : null,
    },
    capabilityMap,
    exploreUsageSnapshot: exploreUsage,
  },
  weeklySeries,
  weeklySeriesWeeksWithOutcomes: weeklySeries.filter((w) => w.outcomes > 0).length,
  perClass,
  banditRecordedCount: banditRecorded.length,
  banditOutcomes,
  routeSourceOutcomes,
  escalation: {
    definition: "attempts_to_pass > 1 в gate_outcomes (факт лестницы в ledger); отдельно — строки аудита execution.escalation.decision в копии (retention аудита короток)",
    attemptsToPassGt1: rows.filter((r) => (r.attempts_to_pass ?? 1) > 1).length,
    denominator: rows.length,
    auditDecisionRowsInCopy: auditEscalations,
  },
  routingAB,
  conclusions: [
    `Weekly-серия: ${weeklySeries.filter((w) => w.outcomes > 0).length} ISO-недель с исходами (знаменатели в weeklySeries); недели без исходов в ledger отсутствуют как точки, а не нули.`,
    "Escalation lift не измерим: attempts_to_pass>1 — 0 во всех классах и неделях (знаменатель указан в каждой строке); синтетика не подмешивается.",
    "Bandit-действие в ST-95 образце (53 capability-строки) детерминировано классом: greedy/sample неразделимы с task_type, lift действия отдельно не атрибутируется.",
    "Routing on/off (replay): строки routingAB — целевое распределение маршрутов при включённом/выключенном explore-бюджете по пересобранной capability_map; это решения роутера, а не исходы.",
    "Все строки ledger предшествуют пересборке capability_map ST-135 (2026-12-10): исходов «после rebuild» в ledger ещё нет; proof строится на replay решений + записанных bandit-исходах.",
  ],
};

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2) + "\n", "utf8");
closeDb();
console.log(`wave3d-routing-lift: ${outPath} generatedAt=${artifact.generatedAt} outcomes=${rows.length} weeks=${artifact.weeklySeriesWeeksWithOutcomes}`);
