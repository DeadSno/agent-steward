// Ручной инструмент (CR-7): не подключён в package.json scripts/CI, запуск только вручную.
/**
 * ST-122.3: внешний conformance-набор для OPEN-SPEC / external contract 1.0.
 *
 * Структурная проверка дескриптора `agent-steward.external-contract@1.0`
 * (см. src/core/external-contract.ts и docs/CONFORMANCE.md): формат и версия,
 * pipeline-формат, ledger (файл, версия схемы, таблицы), входы каналов,
 * preserved-инварианты и execution loop. Набор НЕ проверяет семантическое
 * поведение реализации (исполнение, гейты, запись в ledger) — только форму
 * и состав дескриптора; это честно зафиксировано в docs/CONFORMANCE.md.
 *
 * Использование:
 *   node scripts/conformance-external.mjs --self
 *   node scripts/conformance-external.mjs --descriptor <file.json>
 *
 * Exit 0 — все проверки пройдены; 1 — есть FAIL или ошибка входа; 2 — usage.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const EXPECTED_FORMAT = "agent-steward.external-contract";
const EXPECTED_VERSION = "1.0";
const EXPECTED_PIPELINE_FORMAT = "opencode.pipeline.yaml";
const EXPECTED_LEDGER_FILE = "scheduler.db";
const EXPECTED_LOOP = "RunContext -> buildExecutionPlan -> executeExecutionPlan";
const CHANNELS = new Set(["mcp", "api", "pipeline", "scheduler"]);
const REQUIRED_TABLES = ["tasks", "history", "runs", "run_steps", "run_dlq", "gate_outcomes", "audit_log", "settings"];

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isNonemptyString = (value) => typeof value === "string" && value.trim().length > 0;
const isStringArray = (value) => Array.isArray(value) && value.length > 0 && value.every((item) => isNonemptyString(item));

/** Возвращает список {name, ok, detail} без исключений на битом входе. */
export function checkExternalDescriptor(descriptor) {
  const checks = [];
  const add = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail });

  add("descriptor is an object", isObject(descriptor));
  if (!isObject(descriptor)) return checks;

  add("format is agent-steward.external-contract", descriptor.format === EXPECTED_FORMAT, `got ${JSON.stringify(descriptor.format)}`);
  add("version is 1.0", descriptor.version === EXPECTED_VERSION, `got ${JSON.stringify(descriptor.version)}`);

  add("pipeline is an object", isObject(descriptor.pipeline));
  if (isObject(descriptor.pipeline)) {
    add("pipeline.format is opencode.pipeline.yaml", descriptor.pipeline.format === EXPECTED_PIPELINE_FORMAT, `got ${JSON.stringify(descriptor.pipeline.format)}`);
    add("pipeline.version is a positive integer", Number.isInteger(descriptor.pipeline.version) && descriptor.pipeline.version > 0, `got ${JSON.stringify(descriptor.pipeline.version)}`);
  }

  add("ledger is an object", isObject(descriptor.ledger));
  if (isObject(descriptor.ledger)) {
    add("ledger.database is scheduler.db", descriptor.ledger.database === EXPECTED_LEDGER_FILE, `got ${JSON.stringify(descriptor.ledger.database)}`);
    add("ledger.schemaVersion is a positive integer", Number.isInteger(descriptor.ledger.schemaVersion) && descriptor.ledger.schemaVersion > 0, `got ${JSON.stringify(descriptor.ledger.schemaVersion)}`);
    const tables = Array.isArray(descriptor.ledger.tables) ? descriptor.ledger.tables : [];
    add("ledger.tables is a nonempty string array", isStringArray(descriptor.ledger.tables));
    const missing = REQUIRED_TABLES.filter((table) => !tables.includes(table));
    add("ledger.tables contains all contract tables", missing.length === 0, missing.length ? `missing: ${missing.join(", ")}` : `${tables.length} tables`);
  }

  add("entries is a nonempty array", Array.isArray(descriptor.entries) && descriptor.entries.length > 0);
  if (Array.isArray(descriptor.entries)) {
    descriptor.entries.forEach((entry, index) => {
      const label = `entries[${index}]`;
      if (!isObject(entry)) {
        add(`${label} is an object`, false);
        return;
      }
      add(`${label}.channel in {mcp,api,pipeline,scheduler}`, CHANNELS.has(entry.channel), `got ${JSON.stringify(entry.channel)}`);
      add(`${label}.name is a nonempty string`, isNonemptyString(entry.name));
      add(`${label}.trigger is a nonempty string`, isNonemptyString(entry.trigger));
      add(`${label}.loop is the shared execution loop`, entry.loop === EXPECTED_LOOP, `got ${JSON.stringify(entry.loop)}`);
    });
  }

  add("preserved is a nonempty string array", isStringArray(descriptor.preserved), Array.isArray(descriptor.preserved) ? descriptor.preserved.join(", ") : "");

  add("executionLoop is an object", isObject(descriptor.executionLoop));
  if (isObject(descriptor.executionLoop)) {
    add("executionLoop.context is RunContext", descriptor.executionLoop.context === "RunContext", `got ${JSON.stringify(descriptor.executionLoop.context)}`);
    add("executionLoop.plan is buildExecutionPlan", descriptor.executionLoop.plan === "buildExecutionPlan", `got ${JSON.stringify(descriptor.executionLoop.plan)}`);
    add("executionLoop.execute is executeExecutionPlan", descriptor.executionLoop.execute === "executeExecutionPlan", `got ${JSON.stringify(descriptor.executionLoop.execute)}`);
    add("executionLoop.gates is a nonempty string array", isStringArray(descriptor.executionLoop.gates), Array.isArray(descriptor.executionLoop.gates) ? descriptor.executionLoop.gates.join(", ") : "");
  }

  return checks;
}

function printChecks(checks) {
  let failed = 0;
  for (const check of checks) {
    if (!check.ok) failed++;
    console.log(`${check.ok ? "PASS" : "FAIL"} ${check.name}${check.detail ? ` — ${check.detail}` : ""}`);
  }
  console.log(`conformance-external: ${checks.length - failed}/${checks.length} checks passed`);
  return failed === 0;
}

async function loadSelfDescriptor() {
  const modulePath = path.join(root, "dist", "core", "external-contract.js");
  if (!fs.existsSync(modulePath)) {
    console.error(`FAIL dist/core/external-contract.js not found — run npm run build first`);
    process.exit(1);
  }
  const mod = await import(pathToFileURL(modulePath).href);
  if (typeof mod.externalContractDescriptor !== "function") {
    console.error("FAIL dist/core/external-contract.js does not export externalContractDescriptor()");
    process.exit(1);
  }
  return mod.externalContractDescriptor();
}

// Прямой запуск как CLI (импорт из тестов не должен запускать main).
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  let descriptor = null;
  if (args.length === 1 && args[0] === "--self") {
    descriptor = await loadSelfDescriptor();
  } else if (args.length === 2 && args[0] === "--descriptor") {
    let raw;
    try {
      raw = fs.readFileSync(path.resolve(args[1]), "utf8");
    } catch (err) {
      console.error(`FAIL cannot read descriptor ${args[1]}: ${err.message}`);
      process.exit(1);
    }
    try {
      descriptor = JSON.parse(raw);
    } catch (err) {
      console.error(`FAIL descriptor is not valid JSON: ${err.message}`);
      process.exit(1);
    }
  } else {
    console.error("Usage: node scripts/conformance-external.mjs --self | --descriptor <file.json>");
    process.exit(2);
  }
  process.exit(printChecks(checkExternalDescriptor(descriptor)) ? 0 : 1);
}
