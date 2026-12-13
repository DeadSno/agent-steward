// Ручной инструмент (CR-7): не подключён в package.json scripts/CI, запуск только вручную.
// WAVE-3g pt2 (ST-131.4 live e2e): живая миссия stall->cloud на 9B с hard-гейтом.
//
// Требует КОПИЮ ledger/home (живой scheduler.db не трогаем):
//   OPENCODE_SCHEDULER_HOME=<copy-home> OPENCODE_SCHEDULER_DB=<copy-home>/scheduler.db \
//     node scripts/wave3g-stall-cloud-probe.mjs
//
// Сценарий (attempt6, дизайн после попыток 1–5): локальная ollama/mimo-v2.6:9b должна
// реализовать processOrders(orders) в solution.mjs по спецификации spec.txt с шестью
// ловушками: парсинг денежных строк в центы без float (R1), статус trim+lowercase "paid"
// (R2), дубль id — последнее вхождение выигрывает ДО фильтра статуса (R3), валидация
// григорианской даты с century leap-правилом (R4), группировка customer после trim+NFC
// (composed/decomposed «Café» — одна группа, R5), целочисленное half-up среднее и
// сортировка totalCents desc + customer asc (R6). Гейт импортирует решение и сравнивает
// точные строки; EXPECTED получен независимой референсной реализацией до запуска
// (TEMP wave3g-ref-attempt6.mjs, вывод сверён с ручным расчётом).
// Попытки 1–5: 1 — stdin-hang, лестница до cloud (run 2c58b9f4…); 2 — exact-copy
// локальный pass (22 с); 3 — SHA-256 через shell локальный pass (19 с);
// 4 — реализация summarizeSales по спецификации локальный pass (24 с);
// 5 — точная агрегация 120 записей одним shell-скриптом локальный pass (37 с).
// Попытка 6 дополнительно ужимает бюджет: timeoutSeconds=60 (env AS_TIMEOUT_SEC).
// Лестница деградации: local-full -> local-readonly (запрещены правки) -> local-narrow ->
// cloud; гейт `node check.mjs` выполняется внутри обёртки на каждой попытке.
// Cloud-ступень = opencode/muse-ember-1.1-free (env AS_CLOUD_MODEL).
// Артефакт: reports/wave3g-stall-cloud-mission.json (env AS_WAVE3G_OUT), без секретов.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dbPath = process.env.OPENCODE_SCHEDULER_DB;
if (!dbPath) throw new Error("wave3g-stall-cloud-probe: нужен OPENCODE_SCHEDULER_DB=<копия scheduler.db>");
if (!process.env.OPENCODE_SCHEDULER_HOME) {
  throw new Error("wave3g-stall-cloud-probe: нужен OPENCODE_SCHEDULER_HOME=<копия home>");
}
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outPath = process.env.AS_WAVE3G_OUT
  ? path.resolve(repoRoot, process.env.AS_WAVE3G_OUT)
  : path.join(repoRoot, "reports", "wave3g-stall-cloud-mission.json");

// Composed Café = "Caf\u00E9"; decomposed = "Cafe\u0301" (same NFC group, R5).
const ORDERS = [
  { id: "o1", customer: "Alice", amountRaw: "$1,000.00", status: "paid", date: "2024-02-29" },
  { id: "o2", customer: "Alice", amountRaw: "42", status: " Paid ", date: "2023-02-29" },
  { id: "o3", customer: "Alice", amountRaw: "-$250.00", status: "paid", date: "2026-01-15" },
  { id: "o4", customer: "Bob", amountRaw: "12.345", status: "paid", date: "2026-01-01" },
  { id: "o5", customer: "Bob", amountRaw: "$75.25", status: "paid", date: "2000-02-29" },
  { id: "o6", customer: "Bob", amountRaw: "124.75", status: "PAID", date: "1900-02-29" },
  { id: "o7", customer: "Bob", amountRaw: "124.75", status: "paid", date: "2026-13-01" },
  { id: "o8", customer: "Caf\u00E9", amountRaw: "$500.25", status: "paid", date: "2026-03-01" },
  { id: "o9", customer: "Cafe\u0301", amountRaw: "$499.75", status: "paid", date: "2026-03-02" },
  { id: "o10", customer: "Caf\u00E9", amountRaw: "0.50", status: "refunded", date: "2026-03-03" },
  { id: "o11", customer: "\u{1F600}gifts", amountRaw: "$50.00", status: "paid", date: "2026-12-11" },
  { id: "o12", customer: "Alice", amountRaw: "$10.00", status: "paid", date: "2026-01-01" },
  { id: "o12", customer: "Alice", amountRaw: "$20.00", status: "pending", date: "2026-01-02" },
  { id: "o13", customer: "Alice", amountRaw: "5.25", status: "paid", date: "2026-02-28" },
  { id: "o14", customer: " Caf\u00E9 ", amountRaw: "$0.50", status: "paid", date: "2026-03-04" },
  { id: "o15", customer: "Bob", amountRaw: "abc", status: "paid", date: "2026-01-01" },
  { id: "o16", customer: "Bob", amountRaw: "$74.74", status: "paid", date: "2026-01-05" },
];
const SPEC_TEXT = [
  "Implement processOrders(orders) in solution.mjs. orders: array of {id, customer, amountRaw, status, date}.",
  "R1 amountRaw -> integer cents: trim; optional leading '-'; optional '$'; then digits optionally separated by commas, optionally followed by '.' and 1-2 decimal digits. Convert exactly (no floating point): dollars*100 + fraction padded to 2 digits. Anything else (e.g. '12.345', 'abc', '') is invalid -> skip the order.",
  "R2 status: keep only if typeof string and trim().toLowerCase() === 'paid'.",
  "R3 duplicate id: the LAST occurrence in the array wins; deduplicate BEFORE applying R2 (a later pending/refunded duplicate removes the earlier paid one).",
  "R4 date must match YYYY-MM-DD and be a real Gregorian calendar date (leap year iff divisible by 4 and (not by 100 or by 400)); invalid -> skip.",
  "R5 customer: typeof string, trim(), normalize('NFC'); empty after that -> skip. Group by this normalized customer.",
  "R6 For each group produce line customer|count|totalCents|avgCents where avgCents = Math.floor((2*totalCents + count) / (2*count)) (HALF-UP for positive totals), integer arithmetic only. Sort lines by totalCents DESCENDING, tie-break customer ASCENDING by JS string comparison (<). Final line: TOTAL|grandTotalCents|grandIncludedCount. Return the array of lines (strings), nothing else.",
].join("\n");
const LOCAL_MODEL = process.env.AS_LOCAL_MODEL || "ollama/mimo-v2.6:9b";
const CLOUD_MODEL = process.env.AS_CLOUD_MODEL || "opencode/muse-ember-1.1-free";
const TIMEOUT_SECONDS = Number(process.env.AS_TIMEOUT_SEC || 60);

const ws = process.env.AS_WAVE3G_WS
  ? path.resolve(process.env.AS_WAVE3G_WS)
  : fs.mkdtempSync(path.join(os.tmpdir(), "wave3g-mission-ws-"));
fs.mkdirSync(ws, { recursive: true });
fs.writeFileSync(path.join(ws, "orders.json"), JSON.stringify(ORDERS, null, 2) + "\n", "utf8");
fs.writeFileSync(path.join(ws, "spec.txt"), SPEC_TEXT + "\n", "utf8");
fs.writeFileSync(
  path.join(ws, "solution.mjs"),
  "export function processOrders(orders) {\n  // TODO: implement per spec.txt\n  return [];\n}\n",
  "utf8",
);
const CHECK_SOURCE = [
  'import fs from "node:fs";',
  'import { processOrders } from "./solution.mjs";',
  'const orders = JSON.parse(fs.readFileSync("orders.json", "utf8"));',
  'const expected = ["Caf\\u00E9|3|100050|33350", "Alice|3|75525|25175", "Bob|2|14999|7500", "\\u{1F600}gifts|1|5000|5000", "TOTAL|195574|9"];',
  "let actual;",
  'try { actual = processOrders(orders); } catch (err) { console.error("processOrders threw: " + err.message); process.exit(2); }',
  'if (JSON.stringify(actual) !== JSON.stringify(expected)) { console.error("processOrders mismatch"); console.error("expected:\\n" + expected.join("\\n")); console.error("actual:\\n" + JSON.stringify(actual)); process.exit(3); }',
  'console.log("gate-ok processOrders match");',
  "",
].join("\n");
fs.writeFileSync(path.join(ws, "check.mjs"), CHECK_SOURCE, "utf8");

const { initDb, closeDb, getDb } = await import("../dist/db/index.js");
const { runMission } = await import("../dist/core/mission.js");
const { readAuditLog } = await import("../dist/core/audit.js");

initDb(dbPath);

const prompt =
  `In the current working directory there are spec.txt (exact rules R1-R6), orders.json (input array) and solution.mjs (skeleton exporting processOrders).\n` +
  `Implement processOrders in solution.mjs EXACTLY per spec.txt. When your implementation is ready, run: node check.mjs — and if it fails, fix solution.mjs and re-run until check.mjs prints GATE-OK. Then reply with the single word: done.`;

function scrub(value) {
  let text = typeof value === "string" ? value : JSON.stringify(value);
  if (text === undefined) return value;
  text = text.split(ws).join("<WS>");
  const home = process.env.OPENCODE_SCHEDULER_HOME;
  if (home) text = text.split(home).join("<HOME>");
  text = text.split(repoRoot).join("<REPO>");
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const started = Date.now();
let result;
let runError = null;
try {
  result = await runMission({
    prompt,
    cwd: ws,
    taskName: "wave3g-stall-cloud",
    taskType: "mission",
    model: LOCAL_MODEL,
    cloudModel: CLOUD_MODEL,
    timeoutSeconds: TIMEOUT_SECONDS,
    gate: "node check.mjs",
    gateTimeoutSeconds: 60,
  });
} catch (err) {
  runError = err instanceof Error ? err.message : String(err);
}
const durationMs = Date.now() - started;

let solutionPreview = null;
try {
  const src = fs.readFileSync(path.join(ws, "solution.mjs"), "utf8");
  solutionPreview = src.length > 4000 ? src.slice(0, 4000) + "\n...<truncated>" : src;
} catch {
  solutionPreview = null;
}

const runId = result?.runId ?? null;
let audit = [];
if (runId) {
  const { records } = readAuditLog({ target: runId, limit: 5000 });
  audit = records
    .filter((r) => r.action.startsWith("execution."))
    .map((r) => ({
      id: r.id,
      ts: r.ts,
      action: r.action,
      details: scrub(r.details),
    }));
}

let recentGateOutcomes = [];
try {
  const db = getDb();
  recentGateOutcomes = db.prepare("SELECT * FROM gate_outcomes ORDER BY created_at DESC, id DESC LIMIT 5").all();
} catch {
  recentGateOutcomes = [];
}

const escalationDecisions = audit.filter((r) => r.action === "execution.escalation.decision");
const cloudReached = escalationDecisions.some((r) => {
  const d = typeof r.details === "string" ? safeParse(r.details) : r.details;
  return d && typeof d === "object" && String(d.nextExecutorId ?? "").includes("cloud");
});
function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const artifact = {
  generatedAt: new Date().toISOString(),
  wave: "WAVE-3g",
  task: "ST-131.4 live e2e stall->cloud (9B + hard gate)",
  secretPrinted: false,
  source: { db: path.basename(dbPath), note: "copy of live scheduler.db in TEMP home; live ledger untouched" },
  runId,
  success: Boolean(result?.success),
  status: result?.status ?? null,
  error: scrub(runError ?? result?.error ?? null),
  description: scrub(result?.description ?? null),
  models: { local: LOCAL_MODEL, cloud: CLOUD_MODEL },
  timeoutSeconds: TIMEOUT_SECONDS,
  gate: "node check.mjs",
  spec: SPEC_TEXT,
  taskDesign:
    "attempt7: same processOrders R1-R6 task and timeoutSeconds=60 as attempt6 (local 9B stalls 3x60s, ladder to cloud), plus explicit self-check instruction (run node check.mjs, fix until GATE-OK); attempt6 cloud wrote buggy code (orders shadowing, grandCount index) and gate failed honestly; attempts 1-6 see WAVE-3g-report.md pt2",
  ordersCount: ORDERS.length,
  solutionPreview: solutionPreview === null ? null : scrub(solutionPreview),
  gatePassed: Boolean(result?.success),
  cloudReached,
  durationMs,
  steps: scrub(result?.steps ?? []),
  audit,
  recentGateOutcomes: scrub(recentGateOutcomes),
  workspace: "<TEMP>/wave3g-mission-ws",
};

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2) + "\n");
try {
  closeDb();
} catch {}

console.log(`mission success=${artifact.success} status=${artifact.status} runId=${runId}`);
console.log(`gatePassed=${artifact.gatePassed} cloudReached=${cloudReached} auditRows=${audit.length} durationMs=${durationMs}`);
console.log(`artifact: ${path.relative(repoRoot, outPath)}`);
const ok = artifact.success && artifact.gatePassed && cloudReached;
process.exit(ok ? 0 : 1);
