// PROD-2: `agent-steward doctor` / `status --json`.
//
// Проверяем две вещи:
//  1. Чистую логику на внедряемых зависимостях — намеренно сломанные
//     компоненты дают понятную причину и правильный exit-код, секреты не
//     попадают в вывод;
//  2. Физический прогон собранного CLI (dist/cli.js) с реальными проверками.
//
// Запуск: node test/unit/test-doctor.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "../..");
const cli = path.join(root, "dist", "cli.js");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-doctor-"));

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exitCode = 1;
  } else {
    console.log("OK: " + msg);
  }
};

const { runDoctorChecks, formatDoctorReport, DOCTOR_SCHEMA_VERSION } = await import(
  "../../dist/core/doctor.js"
);

const baseDeps = () => ({
  nodeVersion: "v22.22.0",
  platform: "win32",
  cwd: tempRoot,
  env: { PATH: "" },
  configPath: path.join(tempRoot, "opencode.jsonc"),
  readConfig: () => '{"plugins":["agent-steward"]}',
  countSchedulerTasks: () => 3,
  localDoctor: async () => ({
    reachable: true,
    vramBytes: 8_000_000_000,
    recommendedTier: "q4",
    warnings: [],
    exitCode: 0,
  }),
  gateCommand: null,
  gateExists: () => true,
  loadPolicy: () => ({ retentionTarget: 0.95, enforce: false }),
  probeDb: () => ({ file: "scheduler.db", version: 22, expected: 22 }),
  probeDashboardPort: async () => true,
  loadPermissionSettings: () => ({
    defaultPolicy: "hybrid",
    egressConfigured: false,
    settingsPath: "settings.json",
    writable: true,
  }),
  listSecretNames: () => ["API_TOKEN"],
  version: "0.1.5",
  now: () => "2026-01-01T00:00:00.000Z",
});

// --- 1. Чистое окружение: стабильная схема, без ошибок -------------------
const clean = await runDoctorChecks(baseDeps());
assert(clean.schemaVersion === DOCTOR_SCHEMA_VERSION, "JSON: стабильная schemaVersion=1");
assert(clean.command === "doctor" && clean.version === "0.1.5", "JSON: command/version");
assert(clean.checks.length === 9, "doctor: 9 проверок (Node/конфиг/планировщик/LLM/гейт/SQLite/дашборд/права/секреты)");
assert(clean.summary.error === 0 && clean.exitCode === 0, "чистое окружение: exit 0");
assert(
  clean.checks.every((c) => typeof c.id === "string" && typeof c.status === "string" && typeof c.detail === "string"),
  "JSON: у каждой проверки есть id/status/detail",
);

// --- 2. Намеренно сломанные компоненты дают причину ----------------------
const brokenConfig = await runDoctorChecks({ ...baseDeps(), readConfig: () => null });
assert(
  brokenConfig.checks.find((c) => c.id === "opencode")?.status === "warn" &&
    /не найден/.test(brokenConfig.checks.find((c) => c.id === "opencode")?.detail ?? ""),
  "сломанный конфиг: warn с причиной",
);

const brokenGate = await runDoctorChecks({
  ...baseDeps(),
  gateCommand: "no-such-gate-binary",
  gateExists: () => false,
});
assert(
  brokenGate.checks.find((c) => c.id === "gate")?.status === "error" &&
    brokenGate.exitCode === 1 &&
    brokenGate.overall === "error",
  "отсутствующий гейт: error + exit 1",
);

const staleDb = await runDoctorChecks({
  ...baseDeps(),
  probeDb: () => ({ file: "scheduler.db", version: 21, expected: 22 }),
});
assert(
  staleDb.checks.find((c) => c.id === "sqlite")?.status === "error" && staleDb.exitCode === 1,
  "устаревшая схема SQLite: error + exit 1",
);

const brokenScheduler = await runDoctorChecks({
  ...baseDeps(),
  countSchedulerTasks: () => {
    throw new Error("schtasks: access denied");
  },
});
assert(
  brokenScheduler.checks.find((c) => c.id === "scheduler")?.status === "warn" &&
    /access denied/.test(brokenScheduler.checks.find((c) => c.id === "scheduler")?.detail ?? ""),
  "сломанный планировщик: warn с причиной, без падения",
);

const offlineLocal = await runDoctorChecks({
  ...baseDeps(),
  localDoctor: async () => ({
    reachable: false,
    vramBytes: 0,
    recommendedTier: "unknown",
    warnings: ["Ollama не отвечает"],
    exitCode: 1,
  }),
});
assert(
  offlineLocal.checks.find((c) => c.id === "local-model")?.status === "warn" &&
    /Ollama не отвечает/.test(offlineLocal.checks.find((c) => c.id === "local-model")?.detail ?? ""),
  "недоступная локальная модель: warn с причиной",
);

const skipped = await runDoctorChecks({ ...baseDeps(), localDoctor: null });
assert(
  skipped.checks.find((c) => c.id === "local-model")?.status === "skip" && skipped.exitCode === 0,
  "--skip-local-model: skip без ошибки",
);

// --- 3. Секреты: только имена, никаких значений --------------------------
const secretValue = "sk-super-secret-value-1234";
const secretReport = await runDoctorChecks({ ...baseDeps(), listSecretNames: () => ["API_TOKEN"] });
const human = formatDoctorReport(secretReport);
const json = JSON.stringify(secretReport);
assert(
  /API_TOKEN/.test(human) && !human.includes(secretValue),
  "human: имя секрета есть, значения нет",
);
assert(!json.includes(secretValue) && !/preview/.test(json), "JSON: секреты не печатаются (только имена)");
assert(/\[ERROR\]/.test(formatDoctorReport(brokenGate)), "human: маркер ERROR виден");

// --- 4. Физический прогон собранного CLI --------------------------------
const runCli = (args, extraEnv = {}) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
    timeout: 60_000,
  });

const physical = runCli(["doctor", "--json", "--skip-local-model"]);
const physicalJson = physical.status === 0 ? JSON.parse(physical.stdout) : null;
assert(physical.status === 0, `CLI doctor --json: exit 0 (получен ${physical.status})`);
assert(physicalJson?.schemaVersion === 1 && physicalJson.checks.length === 9, "CLI doctor: JSON читается, 9 проверок");
assert(physicalJson?.checks.some((c) => c.id === "sqlite" && c.status === "ok"), "CLI doctor: реальная БД v22 определена как ok");

const statusRun = runCli(["status", "--json", "--skip-local-model"]);
const statusJson = statusRun.status === 0 ? JSON.parse(statusRun.stdout) : null;
assert(statusRun.status === 0 && statusJson?.command === "status", "CLI status --json: алиас работает");

const gateRun = runCli(["doctor", "--json", "--skip-local-model", "--gate", "no-such-gate-binary-42"]);
const gateJson = gateRun.status === 1 ? JSON.parse(gateRun.stdout) : null;
assert(
  gateRun.status === 1 && gateJson?.checks.find((c) => c.id === "gate")?.status === "error",
  "CLI doctor --gate <отсутствует>: exit 1",
);

const badConfig = path.join(tempRoot, "broken-opencode.jsonc");
fs.writeFileSync(badConfig, '{"someOtherKey": 1}\n', "utf8");
const configRun = runCli(["doctor", "--json", "--skip-local-model", "--config", badConfig]);
const configJson = configRun.status === 0 ? JSON.parse(configRun.stdout) : null;
assert(
  configJson?.checks.find((c) => c.id === "opencode")?.status === "warn",
  "CLI doctor --config <без ключа>: warn с причиной",
);

const brokenDbPath = path.join(tempRoot, "stale", "scheduler.db");
fs.mkdirSync(path.dirname(brokenDbPath), { recursive: true });
const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite");
const staleHandle = new DatabaseSync(brokenDbPath);
staleHandle.exec("PRAGMA user_version = 21;");
staleHandle.close();
const dbRun = runCli(["doctor", "--json", "--skip-local-model"], {
  OPENCODE_SCHEDULER_DB: brokenDbPath,
});
const dbJson = dbRun.status === 1 ? JSON.parse(dbRun.stdout) : null;
assert(
  dbRun.status === 1 && dbJson?.checks.find((c) => c.id === "sqlite")?.status === "error",
  "CLI doctor с БД user_version=21: exit 1, причина видна",
);

const badArgs = runCli(["doctor", "--unknown-flag"]);
assert(badArgs.status === 2 && /Неизвестная опция/.test(badArgs.stderr), "CLI doctor: неверный флаг = exit 2");

const humanRun = runCli(["doctor", "--skip-local-model"]);
assert(
  humanRun.status === 0 && /\[OK\]|\[WARN\]/.test(humanRun.stdout),
  "CLI doctor без --json: human-вывод читается",
);

console.log(`doctor: физическая проверка завершена (${DOCTOR_SCHEMA_VERSION} schema, temp=${tempRoot})`);
