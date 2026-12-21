// Спринт 36.5.b: Capability Map — слой 2 роутера (0 токенов).
//
// Проверяем:
//  - схема v7: таблица capability_map и индекс по success_rate;
//  - исходы гейта обновляют счётчики, success_rate и скользящие средние;
//  - last_10_runs хранит ровно 10 последних исходов, новые справа;
//  - решение по порогам: explore (мало данных) → review → local / cloud;
//  - фильтры и валидация входа;
//  - карта переживает переоткрытие БД;
//  - старая БД v5 поднимается миграцией и сразу работает с картой.
//
// Запуск: node test-capability-map.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sched-capability-"));
const dbPath = path.join(tempRoot, "scheduler.db");
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_DB = dbPath;

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exitCode = 1;
  } else {
    console.log("OK: " + msg);
  }
};

const assertThrows = (fn, msg) => {
  try {
    fn();
  } catch {
    assert(true, msg);
    return;
  }
  assert(false, msg);
};

const { initDb, closeDb, getDb } = await import("../../dist/db/index.js");
const { SCHEMA_VERSION, getSchemaVersion } = await import("../../dist/db/schema.js");
const capability = await import("../../dist/db/capability-repo.js");
const DatabaseSync = createRequire(import.meta.url)("node:sqlite").DatabaseSync;

initDb(dbPath);

// 1. Схема (capability_map с v6)
assert(SCHEMA_VERSION >= 6, `схема не ниже v6 (${SCHEMA_VERSION})`);
assert(getSchemaVersion(getDb()) === SCHEMA_VERSION, "PRAGMA user_version совпадает со SCHEMA_VERSION");
assert(capability.isCapabilityMapReady(), "таблица capability_map создана");
const columns = getDb()
  .prepare("PRAGMA table_info(capability_map)")
  .all()
  .map((column) => column.name);
for (const column of [
  "task_type",
  "model",
  "runs_total",
  "runs_passed",
  "first_pass_count",
  "success_rate",
  "avg_cost_usd",
  "avg_time_ms",
  "last_10_runs",
]) {
  assert(columns.includes(column), `колонка capability_map.${column} есть`);
}
const indexes = getDb()
  .prepare("PRAGMA index_list(capability_map)")
  .all()
  .map((index) => index.name);
assert(indexes.includes("idx_capability_success"), "индекс idx_capability_success есть");

// 2. Пустая карта честно говорит «нет данных»
assert(capability.getCapability("write_file") === null, "неизвестный тип: записи нет");
const emptyDecision = capability.decideCapabilityRoute("write_file");
assert(
  emptyDecision.target === "explore" && emptyDecision.reason === "no-data",
  "без данных решение — explore/no-data"
);
assert(emptyDecision.runsTotal === 0, "у explore runsTotal = 0");
assert(capability.listCapabilities().length === 0, "список пустой на чистой карте");

// 3. Первый успешный исход
const first = capability.recordCapabilityOutcome({
  taskType: "write_file",
  passed: true,
  costUsd: 0.02,
  timeMs: 1500,
});
assert(first.runsTotal === 1 && first.runsPassed === 1, "первый исход: 1 запуск, 1 успех");
assert(first.successRate === 1, "первый исход: success_rate = 1");
assert(first.avgCostUsd === 0.02, "первый исход: средняя стоимость 0.02");
assert(first.avgTimeMs === 1500, "первый исход: среднее время 1500 мс");
assert(first.last10Runs.length === 1 && first.last10Runs[0] === 1, "первый исход попал в last_10_runs");
assert(first.model === "local", "модель по умолчанию — local");

// 4. Второй исход — провал, средние пересчитываются
const second = capability.recordCapabilityOutcome({
  taskType: "write_file",
  passed: false,
  costUsd: 0.04,
  timeMs: 500,
});
assert(second.runsTotal === 2 && second.runsPassed === 1, "второй исход: 2 запуска, 1 успех");
assert(second.successRate === 0.5, "второй исход: success_rate = 0.5");
assert(
  Math.abs(second.avgCostUsd - 0.03) < 1e-9,
  `средняя стоимость — скользящее среднее (${second.avgCostUsd})`
);
assert(second.avgTimeMs === 1000, `среднее время — скользящее среднее (${second.avgTimeMs})`);
assert(
  JSON.stringify(second.last10Runs) === JSON.stringify([1, 0]),
  "last_10_runs: старые слева, новые справа"
);

// 4b. QA-HYB-8: исход без известной стоимости не разбавляет среднее нулём
const hyb8First = capability.recordCapabilityOutcome({ taskType: "qa_hyb8_probe", passed: true, costUsd: 0.06, timeMs: 100 });
const hyb8Second = capability.recordCapabilityOutcome({ taskType: "qa_hyb8_probe", passed: false, timeMs: 100 });
assert(hyb8First.avgCostUsd === 0.06 && hyb8Second.runsTotal === 2, "QA-HYB-8: счётчик запусков растёт и без цены");
assert(
  Math.abs(hyb8Second.avgCostUsd - 0.06) < 1e-9,
  `QA-HYB-8: unknown cost не разбавляет avg_cost_usd нулём (${hyb8Second.avgCostUsd})`
);

// 5. Мало данных — всё ещё explore
const twoRuns = capability.decideCapabilityRoute("write_file");
assert(
  twoRuns.target === "explore" && twoRuns.reason === "no-data",
  "2 исхода меньше minRuns: решение остаётся explore"
);

// 6. Третий исход — стабильности нет, решение review
const third = capability.recordCapabilityOutcome({
  taskType: "write_file",
  passed: true,
});
assert(third.runsTotal === 3, "третий исход: 3 запуска");
assert(Math.abs(third.successRate - 2 / 3) < 1e-9, "третий исход: success_rate = 2/3");
const review = capability.decideCapabilityRoute("write_file");
assert(review.target === "review" && review.reason === "review", "0.67 → review");
assert(review.runsTotal === 3 && review.capability !== null, "решение возвращает данные карты");

// 7. Надёжный тип уходит в локаль
for (let index = 0; index < 4; index += 1) {
  capability.recordCapabilityOutcome({ taskType: "write_file", passed: true });
}
const reliable = capability.getCapability("write_file");
assert(reliable.runsTotal === 7 && reliable.runsPassed === 6, "7 запусков, 6 успехов");
const localDecision = capability.decideCapabilityRoute("write_file");
assert(
  localDecision.target === "local" && localDecision.reason === "local-reliable",
  `success_rate ${localDecision.successRate.toFixed(3)} ≥ 0.85 → local`
);

// 8. Кастомные пороги меняют решение без обучения
const strict = capability.decideCapabilityRoute("write_file", { localSuccess: 0.95, cloudFailure: 0.9 });
assert(strict.target === "cloud", "строгий порог 0.95/0.9 при success_rate 0.857 → cloud");
const patient = capability.decideCapabilityRoute("write_file", { minRuns: 1 });
assert(patient.target === "local", "minRuns = 1 не мешает решению local");

// 9. Безнадёжный тип эскалируется в облако
capability.recordCapabilityOutcome({ taskType: "jira_update_task", passed: true, model: "cloud" });
for (let index = 0; index < 4; index += 1) {
  capability.recordCapabilityOutcome({ taskType: "jira_update_task", passed: false, model: "cloud" });
}
const escalate = capability.decideCapabilityRoute("jira_update_task");
assert(
  escalate.target === "cloud" && escalate.reason === "escalate",
  "success_rate 0.2 ≤ 0.30 → escalate"
);
assert(
  escalate.capability?.model === "cloud",
  "карта помнит последнего исполнителя (cloud)"
);

// 10. Валидация входа
assertThrows(() => capability.recordCapabilityOutcome({ taskType: "", passed: true }), "пустой taskType отклоняется");
assertThrows(
  () => capability.recordCapabilityOutcome({ taskType: "x", passed: true, costUsd: -1 }),
  "отрицательная стоимость отклоняется"
);
assertThrows(
  () => capability.recordCapabilityOutcome({ taskType: "x", passed: "yes" }),
  "не-boolean passed отклоняется"
);
assertThrows(
  () => capability.decideCapabilityRoute("write_file", { localSuccess: 0.2, cloudFailure: 0.5 }),
  "localSuccess ≤ cloudFailure отклоняется"
);
assertThrows(() => capability.getCapability("  "), "пробельный taskType отклоняется");

// 11. last_10_runs ограничен десятью исходами
for (let index = 0; index < 12; index += 1) {
  capability.recordCapabilityOutcome({ taskType: "read_file", passed: index % 2 === 0 });
}
const recent = capability.getCapability("read_file");
assert(recent.runsTotal === 12, "last_10_runs: счётчик считает все 12 запусков");
assert(recent.last10Runs.length === 10, `last_10_runs хранит 10 исходов (${recent.last10Runs.length})`);
assert(recent.last10Runs.at(-1) === 0, "last_10_runs: последний исход справа");
assert(
  recent.last10Runs.filter((value) => value === 1).length === 5,
  "last_10_runs: пять успехов из десяти"
);

// 12. Нормализация типа и сортировка списка
capability.recordCapabilityOutcome({ taskType: "Run Tests", passed: true, costUsd: 0.01 });
assert(capability.getCapability(" run-tests ") !== null, "тип нормализуется при записи и чтении");
const listed = capability.listCapabilities();
assert(listed[0].taskType === "run_tests", `список сортирует по success_rate (${listed[0].taskType})`);
assert(
  listed.every((item, index) => index === 0 || listed[index - 1].successRate >= item.successRate),
  "список отсортирован по убыванию success_rate"
);
assert(capability.listCapabilities(1).length === 1, "limit работает");
assert(listed.some((item) => item.taskType === "run_tests"), "run_tests попал в список");

// 12b. B13.1: затухание успехов — свежие исходы весят больше старых
assert(capability.decayedSuccessRate([]) === 0, "decay: пустая история даёт 0");
assert(capability.decayedSuccessRate([1]) === 1, "decay: единственный свежий успех даёт 1");
const decayOldSuccess = capability.decayedSuccessRate([1, 1, 1, 0, 0, 0, 0, 0, 0, 0]);
const decayNewSuccess = capability.decayedSuccessRate([0, 0, 0, 0, 0, 1, 1, 1, 1, 1]);
assert(
  decayNewSuccess > decayOldSuccess,
  `decay: свежие успехи весят больше старых (${decayNewSuccess.toFixed(3)} > ${decayOldSuccess.toFixed(3)})`,
);

// 12c. B13.2: first_pass_rate считается по попыткам, а не по успеху
const firstPassOutcome1 = capability.recordCapabilityOutcome({
  taskType: "first_pass_audit",
  passed: true,
  attempts: 1,
});
assert(firstPassOutcome1.firstPassCount === 1, "first-pass: успех с attempt=1 засчитан");
assert(firstPassOutcome1.firstPassRate === 1, "first-pass: 1 из 1");
const firstPassOutcome2 = capability.recordCapabilityOutcome({
  taskType: "first_pass_audit",
  passed: true,
  attempts: 3,
});
assert(firstPassOutcome2.firstPassCount === 1, "first-pass: успех с attempt=3 не засчитан");
assert(firstPassOutcome2.successRate === 1, "first-pass: кумулятивный success_rate остаётся 1");
assert(firstPassOutcome2.firstPassRate === 0.5, "first-pass: 1 из 2 = 0.5");
const firstPassOutcome3 = capability.recordCapabilityOutcome({
  taskType: "first_pass_audit",
  passed: false,
});
assert(firstPassOutcome3.firstPassRate === 1 / 3, "first-pass: провал уменьшает долю до 1/3");
const firstPassOutcome4 = capability.recordCapabilityOutcome({
  taskType: "first_pass_audit",
  passed: true,
  attempts: 5,
  firstPass: true,
});
assert(firstPassOutcome4.firstPassCount === 2, "first-pass: явный firstPass=true засчитан");
assert(firstPassOutcome4.firstPassRate === 0.5, "first-pass: 2 из 4 = 0.5");
for (const [label, outcome] of [
  ["attempts=0", { taskType: "bad_attempts", passed: true, attempts: 0 }],
  ["firstPass=строка", { taskType: "bad_first_pass", passed: true, firstPass: "yes" }],
]) {
  let rejected = false;
  try {
    capability.recordCapabilityOutcome(outcome);
  } catch {
    rejected = true;
  }
  assert(rejected, `first-pass: невалидный ${label} отклонён`);
  assert(capability.getCapability(outcome.taskType) === null, `first-pass: ${label} не создал запись`);
}

// 12d. B13.4: старые успехи не перевешивают свежие провалы
for (let index = 0; index < 20; index += 1) {
  capability.recordCapabilityOutcome({
    taskType: "stale_success",
    passed: true,
    attempts: 1,
  });
}
for (let index = 0; index < 10; index += 1) {
  capability.recordCapabilityOutcome({
    taskType: "stale_success",
    passed: false,
  });
}
const stale = capability.getCapability("stale_success");
assert(stale.runsTotal === 30, "B13.4: 30 исходов в истории");
assert(stale.successRate > 0.6, "B13.4: кумулятивный success_rate всё ещё высокий");
assert(
  stale.last10Runs.length === 10 && stale.last10Runs.every((value) => value === 0),
  "B13.4: последние 10 исходов — провалы",
);
assert(stale.decayedSuccessRate < 0.5, "B13.4: затухающий success_rate ниже 0.5");
assert(stale.effectiveSuccessRate < 0.85, "B13.4: эффективная надёжность ниже 0.85");
const staleDecision = capability.decideCapabilityRoute("stale_success");
assert(staleDecision.target !== "local", "B13.4: свежие провалы не дают local-модель");
assert(
  staleDecision.effectiveSuccessRate === stale.effectiveSuccessRate,
  "B13.4: решение использует effectiveSuccessRate",
);

// 13. Карта переживает переоткрытие БД
closeDb();
initDb(dbPath);
const afterReopen = capability.getCapability("write_file");
assert(afterReopen?.runsTotal === 7, "после переоткрытия статистика на месте");
assert(
  capability.decideCapabilityRoute("write_file").target === "local",
  "после переоткрытия решение то же"
);

// 14. Старая БД v5 поднимается миграцией
closeDb();
const legacyPath = path.join(tempRoot, "legacy-v5.db");
const legacy = new DatabaseSync(legacyPath);
legacy.exec("PRAGMA user_version = 5");
legacy.close();
initDb(legacyPath);
assert(getSchemaVersion(getDb()) === SCHEMA_VERSION, `legacy v5 поднялась до v${SCHEMA_VERSION}`);
assert(capability.isCapabilityMapReady(), "миграция создала capability_map");
const legacyOutcome = capability.recordCapabilityOutcome({ taskType: "apply_diff", passed: true });
assert(legacyOutcome.runsTotal === 1, "карта работает сразу после миграции");
closeDb();

// 15. Старая карта v9 получает first_pass_count с backfill из runs_passed
const legacyCapPath = path.join(tempRoot, "legacy-v9-capability.db");
const legacyCap = new DatabaseSync(legacyCapPath);
legacyCap.exec(`
  PRAGMA user_version = 9;
  CREATE TABLE capability_map (
    task_type TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    runs_total INTEGER NOT NULL DEFAULT 0,
    runs_passed INTEGER NOT NULL DEFAULT 0,
    success_rate REAL NOT NULL DEFAULT 0,
    avg_cost_usd REAL NOT NULL DEFAULT 0,
    avg_time_ms REAL NOT NULL DEFAULT 0,
    last_10_runs TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  INSERT INTO capability_map (
    task_type, model, runs_total, runs_passed, success_rate,
    avg_cost_usd, avg_time_ms, last_10_runs, created_at, updated_at
  ) VALUES (
    'legacy_cap', 'local', 5, 4, 0.8, 0, 0, '[1,1,0,1,1]',
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
  );
`);
legacyCap.close();
initDb(legacyCapPath);
assert(getSchemaVersion(getDb()) === SCHEMA_VERSION, `legacy v9 поднялась до v${SCHEMA_VERSION}`);
const migratedCap = capability.getCapability("legacy_cap");
assert(migratedCap !== null, "legacy v9: запись карты сохранена");
assert(migratedCap.firstPassCount === 4, "legacy v9: first_pass_count заполнен из runs_passed");
assert(migratedCap.firstPassRate === 0.8, "legacy v9: first_pass_rate = 4/5");
closeDb();

// 16. ARCH-3.1/3.2: flake/infra_fail не обучают карту; карантин с истечением.
const flakeDbPath = path.join(tempRoot, "flake-aware.db");
initDb(flakeDbPath);
const { recordGateOutcome, listGateOutcomes, verifyGateOutcomeChain } = await import(
  "../../dist/db/runs-repo.js"
);
const future = new Date(Date.now() + 25 * 60 * 60 * 1000);

const flakeResult = capability.recordGateVerdict(
  {
    outcomeKey: "flake-1",
    taskType: "flake_task",
    gateKey: "npm test",
    verdict: "flake",
    attemptsToPass: 2,
    firstPass: false,
    reason: "прошёл со второй попытки",
  },
  new Date(),
);
assert(flakeResult.verdict === "flake", "flake-вердикт записан");
assert(flakeResult.capabilityUpdated === false, "flake НЕ обновляет capability_map");
assert(capability.getCapability("flake_task") === null, "карта пуста после flake");
const flakeRows = listGateOutcomes();
assert(
  flakeRows.some(
    (row) => row.verdict === "flake" && row.attemptsToPass === 2 && row.firstPass === 0,
  ),
  "ledger: verdict=flake, attempts_to_pass=2, first_pass=0",
);
assert(verifyGateOutcomeChain().ok, "hash-цепочка ledger не разорвана");

const infraResult = capability.recordGateVerdict(
  {
    outcomeKey: "infra-1",
    taskType: "flake_task",
    gateKey: "npm test",
    verdict: "infra_fail",
    attemptsToPass: 2,
    firstPass: false,
    reason: "sqlite database is locked",
  },
  new Date(),
);
assert(infraResult.verdict === "infra_fail", "infra_fail записан отдельно от flake");
assert(infraResult.capabilityUpdated === false, "infra_fail НЕ обновляет capability_map");
assert(capability.getCapability("flake_task") === null, "карта по-прежнему пуста после infra_fail");
assert(
  infraResult.warning !== null && /инфраструктур/.test(infraResult.warning),
  "infra_fail даёт отдельное предупреждение пользователю",
);

capability.recordGateVerdict(
  {
    outcomeKey: "flake-2",
    taskType: "flake_task",
    gateKey: "npm test",
    verdict: "flake",
    attemptsToPass: 2,
    firstPass: false,
  },
  new Date(),
);
assert(capability.isGateQuarantined("npm test"), "стабильно флакующий гейт ушёл в карантин");
assert(
  capability.getGateQuarantineWarning("npm test") !== null,
  "карантин даёт предупреждение для отчёта",
);
assert(
  capability.listGateQuarantines().some(
    (q) => q.gateKey === "npm test" && q.quarantinedUntil !== null && !q.expired,
  ),
  "карантин виден в снимке",
);
assert(
  !capability.isGateQuarantined("npm test", future),
  "карантин истекает сам (не блокирует навсегда)",
);

const stablePass = capability.recordGateVerdict(
  {
    outcomeKey: "stable-pass-1",
    taskType: "stable_task",
    gateKey: "npm test",
    verdict: "pass",
    attemptsToPass: 1,
    firstPass: true,
    costUsd: 0.05,
    timeMs: 200,
  },
  new Date(),
);
assert(stablePass.capabilityUpdated === true, "стабильный pass обновляет capability_map");
assert(
  capability.getCapability("stable_task")?.runsPassed === 1 &&
    capability.getCapability("stable_task")?.firstPassCount === 1,
  "стабильный pass: first-pass статистика на месте",
);
assert(!capability.isGateQuarantined("npm test"), "стабильный pass снимает карантин гейта");
const stableFail = capability.recordGateVerdict(
  {
    outcomeKey: "stable-fail-1",
    taskType: "stable_task",
    gateKey: "npm test",
    verdict: "fail",
    attemptsToPass: 1,
    firstPass: false,
  },
  new Date(),
);
assert(stableFail.capabilityUpdated === true, "стабильный fail обновляет capability_map");
assert(
  capability.getCapability("stable_task")?.runsTotal === 2 &&
    capability.getCapability("stable_task")?.successRate === 0.5,
  "регрессия: обычные pass/fail считаются как раньше",
);
assert(
  recordGateOutcome !== undefined && listGateOutcomes().length >= 5,
  "все вердикты попали в общий ledger gate_outcomes",
);
closeDb();

// 17. PL-96: цепочка проверяется полностью, а не только первые 1000 строк.
const pl96DbPath = path.join(tempRoot, "pl96-chain.db");
initDb(pl96DbPath);
const { readGateOutcomeLedger } = await import("../../dist/db/runs-repo.js");
for (let i = 0; i < 1005; i += 1) {
  recordGateOutcome({
    outcomeKey: `pl96-${i}`,
    verdict: "pass",
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
  });
}
const fullChain = verifyGateOutcomeChain();
assert(fullChain.ok, "PL-96: цепочка из 1005 записей валидна");
assert(fullChain.length === 1005, "PL-96: проверены все 1005 записей, а не 1000");
const tailRow = listGateOutcomes(10000)[1004];
getDb()
  .prepare("UPDATE gate_outcomes SET evidence_path = ? WHERE id = ?")
  .run("forged-after-1000", tailRow.id);
const brokenChain = verifyGateOutcomeChain();
assert(!brokenChain.ok, "PL-96: подмена после 1000-й записи обнаруживается");
assert(brokenChain.brokenAt === 1004, "PL-96: разрыв найден в записи 1005");
assert(
  !readGateOutcomeLedger({ limit: 5 }).chain.ok,
  "PL-96: read-путь с limit=5 проверяет всю цепочку",
);
closeDb();

// 18. PL-98: автопроверка цепочки ledger-а пишется в аудит и доступна отчёту.
const pl98DbPath = path.join(tempRoot, "pl98-ledger.db");
initDb(pl98DbPath);
const { verifyGateLedgerIntegrity, getLastGateLedgerVerification } = await import(
  "../../dist/core/audit.js"
);
for (let i = 0; i < 5; i += 1) {
  recordGateOutcome({
    outcomeKey: `pl98-${i}`,
    verdict: "pass",
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
  });
}
const firstCheck = verifyGateLedgerIntegrity("startup");
assert(firstCheck.ok && firstCheck.length === 5, "PL-98: стартовая проверка нашла все 5 записей");
assert(firstCheck.source === "startup", "PL-98: источник проверки зафиксирован");
assert(firstCheck.auditId !== null, "PL-98: результат проверки записан в аудит");
assert(
  getLastGateLedgerVerification() === firstCheck,
  "PL-98: последний результат доступен без повторного чтения ledger-а",
);
const readVerifyAudit = () =>
  getDb()
    .prepare(
      "SELECT action, source, details_json FROM audit_log " +
        "WHERE action = 'gate_ledger.verify' ORDER BY id ASC",
    )
    .all();
const firstAudit = readVerifyAudit();
assert(firstAudit.length === 1, "PL-98: в аудите ровно одна запись gate_ledger.verify");
assert(
  firstAudit[0].source === "startup" && JSON.parse(firstAudit[0].details_json).ok === true,
  "PL-98: аудит сохранил источник и успешный результат",
);
const pl98Rows = listGateOutcomes(10000);
getDb()
  .prepare("UPDATE gate_outcomes SET evidence_path = ? WHERE id = ?")
  .run("forged-pl98", pl98Rows[pl98Rows.length - 1].id);
const secondCheck = verifyGateLedgerIntegrity("self-analysis:rpc");
assert(!secondCheck.ok, "PL-98: повторная проверка ловит подмену последней записи");
assert(secondCheck.brokenAt === 4, "PL-98: разрыв найден в последней (5-й) записи");
assert(
  secondCheck.source === "self-analysis:rpc" &&
    getLastGateLedgerVerification() === secondCheck,
  "PL-98: данные отчёта берутся из свежей проверки",
);
const secondAudit = readVerifyAudit();
assert(secondAudit.length === 2, "PL-98: обе проверки зафиксированы в журнале аудита");
const failedDetails = JSON.parse(secondAudit[1].details_json);
assert(
  failedDetails.ok === false && failedDetails.brokenAt === 4,
  "PL-98: в аудите есть details повреждённой цепочки",
);
closeDb();

// 19. ST-60.1: экономика на уровне гейта — аддитивные колонки без разрыва цепочки.
const economyDbPath = path.join(tempRoot, "st60-economy.db");
initDb(economyDbPath);
assert(SCHEMA_VERSION >= 15, `схема не ниже v15 (${SCHEMA_VERSION})`);
assert(getSchemaVersion(getDb()) === SCHEMA_VERSION, "ST-60.1: PRAGMA user_version поднят до v16");
const gateColumns = getDb()
  .prepare("PRAGMA table_info(gate_outcomes)")
  .all()
  .map((column) => column.name);
assert(gateColumns.includes("tokens"), "ST-60.1: колонка gate_outcomes.tokens есть");
assert(gateColumns.includes("cost_usd"), "ST-60.1: колонка gate_outcomes.cost_usd есть");
const economyRow = recordGateOutcome({
  outcomeKey: "st60-economy-1",
  verdict: "pass",
  tokens: 1234,
  costUsd: 0.0123,
  createdAt: new Date(Date.UTC(2026, 0, 2, 0, 0, 1)).toISOString(),
});
assert(economyRow.tokens === 1234, "ST-60.1: tokens прочитан из ledger");
assert(economyRow.costUsd === 0.0123, "ST-60.1: cost_usd прочитан из ledger");
const legacyRow = recordGateOutcome({
  outcomeKey: "st60-economy-legacy",
  verdict: "pass",
  createdAt: new Date(Date.UTC(2026, 0, 2, 0, 0, 2)).toISOString(),
});
assert(
  legacyRow.tokens === null && legacyRow.costUsd === null,
  "ST-60.1: старая форма записи без экономики читается как null",
);
assert(verifyGateOutcomeChain().ok, "ST-60.1: цепочка валидна с новыми колонками");
getDb()
  .prepare("UPDATE gate_outcomes SET tokens = ?, cost_usd = ? WHERE outcome_key = ?")
  .run(999, 9.99, "st60-economy-1");
assert(
  verifyGateOutcomeChain().ok,
  "ST-60.1: экономика — аннотация, подмена tokens/cost_usd не ломает row_hash",
);
const sanitizedRow = recordGateOutcome({
  outcomeKey: "st60-economy-sanitized",
  verdict: "pass",
  tokens: -5,
  costUsd: Number.NaN,
  createdAt: new Date(Date.UTC(2026, 0, 2, 0, 0, 3)).toISOString(),
});
assert(
  sanitizedRow.tokens === 0 && sanitizedRow.costUsd === null,
  "ST-60.1: невалидные значения экономики нормализуются",
);
closeDb();

// 19b. CR-33/HYB-4.1: снапшоты prompt/evidence/features — аддитивные колонки v21, round-trip через ledger.
const snapshotDbPath = path.join(tempRoot, "cr33-snapshots.db");
initDb(snapshotDbPath);
const snapshotColumns = getDb()
  .prepare("PRAGMA table_info(gate_outcomes)")
  .all()
  .map((column) => column.name);
assert(snapshotColumns.includes("prompt_snapshot"), "CR-33: колонка prompt_snapshot есть");
assert(snapshotColumns.includes("evidence_snapshot"), "CR-33: колонка evidence_snapshot есть");
assert(snapshotColumns.includes("features_snapshot"), "HYB-4.1: колонка features_snapshot есть");
const featureSnapshot = JSON.stringify({
  schemaVersion: "1",
  capturedAt: new Date(Date.UTC(2026, 0, 2, 0, 0, 4)).toISOString(),
  taskType: "patch",
  gatePresent: true,
  gateType: "npm test",
  providerId: "ollama",
  modelId: "qwen3:4b",
  routedToCloud: false,
});
const snapshotRow = recordGateOutcome({
  outcomeKey: "cr33-snapshot-1",
  verdict: "pass",
  promptSnapshot: "prompt-text-123",
  evidenceSnapshot: "diff --git a/x b/x\n@@ -1 +1 @@\n-a\n+b",
  featuresSnapshot: featureSnapshot,
  createdAt: new Date(Date.UTC(2026, 0, 2, 0, 0, 4)).toISOString(),
});
assert(snapshotRow.promptSnapshot === "prompt-text-123", "CR-33: prompt_snapshot round-trip");
assert(snapshotRow.evidenceSnapshot?.includes("diff --git"), "CR-33: evidence_snapshot round-trip");
assert(snapshotRow.featuresSnapshot === featureSnapshot, "HYB-4.1: features_snapshot round-trip");
const noSnapshotRow = recordGateOutcome({
  outcomeKey: "cr33-snapshot-legacy",
  verdict: "pass",
  createdAt: new Date(Date.UTC(2026, 0, 2, 0, 0, 5)).toISOString(),
});
assert(
  noSnapshotRow.promptSnapshot === null &&
    noSnapshotRow.evidenceSnapshot === null &&
    noSnapshotRow.featuresSnapshot === null,
  "CR-33: без снапшотов — null, не пустая строка",
);
assert(verifyGateOutcomeChain().ok, "CR-33: цепочка валидна со снапшот-колонками");

// HYB-4.1: features_snapshot tamper-evident — подмена/удаление ломает row_hash.
getDb()
  .prepare("UPDATE gate_outcomes SET features_snapshot = ? WHERE outcome_key = ?")
  .run("forged", "cr33-snapshot-1");
assert(
  !verifyGateOutcomeChain().ok,
  "HYB-4.1: подмена features_snapshot ломает hash-цепочку",
);
getDb()
  .prepare("UPDATE gate_outcomes SET features_snapshot = ? WHERE outcome_key = ?")
  .run(featureSnapshot, "cr33-snapshot-1");
assert(verifyGateOutcomeChain().ok, "HYB-4.1: восстановленный features_snapshot возвращает цепочку");
getDb()
  .prepare("UPDATE gate_outcomes SET features_snapshot = NULL WHERE outcome_key = ?")
  .run("cr33-snapshot-1");
assert(!verifyGateOutcomeChain().ok, "HYB-4.1: удаление features_snapshot ломает hash-цепочку");
getDb()
  .prepare("UPDATE gate_outcomes SET features_snapshot = ? WHERE outcome_key = ?")
  .run(featureSnapshot, "cr33-snapshot-1");
getDb()
  .prepare("UPDATE gate_outcomes SET features_snapshot = ? WHERE outcome_key = ?")
  .run("forged", "cr33-snapshot-legacy");
assert(
  !verifyGateOutcomeChain().ok,
  "HYB-4.1: добавление features_snapshot в строку без него ломает hash-цепочку",
);
getDb()
  .prepare("UPDATE gate_outcomes SET features_snapshot = NULL WHERE outcome_key = ?")
  .run("cr33-snapshot-legacy");
assert(verifyGateOutcomeChain().ok, "HYB-4.1: цепочка снова валидна после восстановления NULL");

// Совместимость: legacy-строка до v21 (features_snapshot IS NULL) с прежним row_hash валидна;
// та же legacy-строка с подменённым features_snapshot — уже нет.
const legacyCanonical = JSON.stringify({
  outcomeKey: noSnapshotRow.outcomeKey,
  missionId: noSnapshotRow.missionId,
  runId: noSnapshotRow.runId,
  stepId: noSnapshotRow.stepId,
  stepName: noSnapshotRow.stepName,
  taskType: noSnapshotRow.taskType,
  triggerKind: noSnapshotRow.triggerKind,
  executor: noSnapshotRow.executor,
  routeSource: noSnapshotRow.routeSource,
  routeReason: noSnapshotRow.routeReason,
  gateType: noSnapshotRow.gateType,
  verdict: noSnapshotRow.verdict,
  attemptsToPass: noSnapshotRow.attemptsToPass,
  firstPass: noSnapshotRow.firstPass,
  evidencePath: noSnapshotRow.evidencePath,
  gateHash: noSnapshotRow.gateHash,
  policyHash: noSnapshotRow.policyHash,
  promptHash: noSnapshotRow.promptHash,
  modelVersion: noSnapshotRow.modelVersion,
  createdAt: noSnapshotRow.createdAt,
  prevHash: "0".repeat(64),
});
const legacyRecord = {
  ...noSnapshotRow,
  prevHash: "0".repeat(64),
  rowHash: createHash("sha256").update(legacyCanonical).digest("hex"),
  featuresSnapshot: null,
};
assert(verifyGateOutcomeChain([legacyRecord]).ok, "HYB-4.1: legacy-строка с features_snapshot=NULL валидна");
assert(
  !verifyGateOutcomeChain([{ ...legacyRecord, featuresSnapshot: "forged" }]).ok,
  "HYB-4.1: legacy-строка с подставленным features_snapshot невалидна",
);

getDb()
  .prepare("UPDATE gate_outcomes SET prompt_snapshot = ? WHERE outcome_key = ?")
  .run("forged", "cr33-snapshot-1");
assert(verifyGateOutcomeChain().ok, "CR-33: prompt-снапшот остаётся аннотацией вне row_hash");

// HYB-4.1: спорные классы — те, что capability-роутер относит к полосе review.
for (let index = 0; index < 3; index += 1) {
  capability.recordCapabilityOutcome({
    taskType: "disputed_probe",
    passed: index < 2,
    firstPass: index < 2,
  });
  capability.recordCapabilityOutcome({
    taskType: "strong_probe",
    passed: true,
    firstPass: true,
  });
}
const disputedClasses = capability.listDisputedCapabilityClasses();
assert(
  disputedClasses.includes("disputed_probe") && !disputedClasses.includes("strong_probe"),
  "HYB-4.1: listDisputedCapabilityClasses выделяет review-полосу capability map",
);

// HYB-4.2: авто-disputed и холодные классы из capability map.
capability.recordCapabilityOutcome({ taskType: "cold_probe", passed: true, firstPass: true });
assert(capability.isDisputedTaskClass("disputed_probe"), "HYB-4.2: isDisputedTaskClass — review-полоса");
assert(!capability.isDisputedTaskClass("strong_probe"), "HYB-4.2: isDisputedTaskClass — сильный класс не спорный");
assert(!capability.isDisputedTaskClass("cold_probe"), "HYB-4.2: isDisputedTaskClass — холодный класс не спорный");
assert(!capability.isDisputedTaskClass("never_seen_probe"), "HYB-4.2: isDisputedTaskClass — нет данных → false");
const coldClasses = capability.listColdCapabilityClasses();
assert(
  coldClasses.includes("cold_probe") && !coldClasses.includes("disputed_probe"),
  "HYB-4.2: listColdCapabilityClasses — только классы с малым числом прогонов",
);

// HYB-4.2: legacy row_hash допустим только как префикс цепочки; «понижение»
// хвоста после новой схемы (features_snapshot=NULL + legacy hash) ломает цепь.
{
  const runsRepo = await import("../../dist/db/runs-repo.js");
  const genesis = "0".repeat(64);
  const baseContent = { ...noSnapshotRow, featuresSnapshot: featureSnapshot };
  const firstRow = {
    ...baseContent,
    prevHash: genesis,
    rowHash: runsRepo.gateOutcomeRowHash({ ...baseContent, prevHash: genesis }, featureSnapshot),
    featuresSnapshot: featureSnapshot,
  };
  const downgraded = {
    ...baseContent,
    outcomeKey: "downgraded-tail",
    prevHash: firstRow.rowHash,
    featuresSnapshot: null,
  };
  const legacyKeys = [
    "outcomeKey", "missionId", "runId", "stepId", "stepName", "taskType", "triggerKind", "executor",
    "routeSource", "routeReason", "gateType", "verdict", "attemptsToPass", "firstPass", "evidencePath",
    "gateHash", "policyHash", "promptHash", "modelVersion", "createdAt", "prevHash",
  ];
  const legacyCanonical = JSON.stringify(Object.fromEntries(legacyKeys.map((key) => [key, downgraded[key]])));
  const downgradedRow = {
    ...downgraded,
    rowHash: createHash("sha256").update(legacyCanonical).digest("hex"),
  };
  assert(verifyGateOutcomeChain([firstRow]).ok, "HYB-4.2: новая схема верифицируется");
  assert(
    !verifyGateOutcomeChain([firstRow, downgradedRow]).ok,
    "HYB-4.2: downgrade хвоста до legacy после новой схемы ломает цепочку",
  );
}

// HYB-4.2: persisted hybrid-политика + CLI (show/set/clear, weekly --policy/persisted).
{
  const hpersist = await import("../../dist/core/hybrid-policy.js");
  const settings = await import("../../dist/db/settings-repo.js");
  const saved = hpersist.saveHybridPolicy({ retentionTarget: 0.9, costTier: "quality" });
  assert(saved.retentionTarget === 0.9 && saved.exploreShare === 0.1, "HYB-4.2: saveHybridPolicy нормализует");
  assert(hpersist.loadHybridPolicy()?.retentionTarget === 0.9, "HYB-4.2: loadHybridPolicy читает persisted");
  assertThrows(() => hpersist.saveHybridPolicy({ retentionTarget: 2 }), "HYB-4.2: saveHybridPolicy отклоняет невалидную");
  settings.setSetting(hpersist.HYBRID_POLICY_SETTING_KEY, { retentionTarget: 5 });
  assertThrows(() => hpersist.loadHybridPolicy(), "HYB-4.2: битая persisted политика — fail closed");
  hpersist.clearHybridPolicy();
  assert(hpersist.loadHybridPolicy() === null, "HYB-4.2: clearHybridPolicy удаляет persisted");

  const { spawnSync } = await import("node:child_process");
  const policyPath = path.join(tempRoot, "hybrid-policy.json");
  fs.writeFileSync(policyPath, JSON.stringify({ retentionTarget: 0.9, costTier: "quality" }), "utf8");
  const cliEnv = { ...process.env, OPENCODE_SCHEDULER_DB: snapshotDbPath, APPDATA: tempRoot };
  const runCli = (args) => spawnSync("node", ["dist/cli.js", ...args], { encoding: "utf8", env: cliEnv });
  closeDb();
  try {
    const setOut = runCli(["hybrid-policy", "set", "--input", policyPath, "--json"]);
    assert(setOut.status === 0 && setOut.stdout.includes('"retentionTarget": 0.9'), "HYB-4.2: CLI hybrid-policy set");
    const showOut = runCli(["hybrid-policy", "show", "--json"]);
    assert(showOut.status === 0 && showOut.stdout.includes('"persisted"'), "HYB-4.2: CLI hybrid-policy show");
    const weeklyOut = runCli(["report", "weekly", "--weeks", "3", "--json"]);
    const weekly = JSON.parse(weeklyOut.stdout);
    assert(weeklyOut.status === 0, "HYB-4.2: CLI report weekly exit 0");
    assert(
      weekly.canaryPolicy?.retentionTarget === 0.9,
      "HYB-4.2: weekly применяет persisted политику (canaryPolicy)",
    );
    assert(Array.isArray(weekly.canaryGate.coldClasses), "HYB-4.2: weekly отдаёт coldClasses");
    const weeklyExplicit = runCli(["report", "weekly", "--weeks", "3", "--policy", policyPath, "--json"]);
    assert(JSON.parse(weeklyExplicit.stdout).canaryPolicy?.retentionTarget === 0.9, "HYB-4.2: weekly --policy файл");
    const clearOut = runCli(["hybrid-policy", "clear", "--json"]);
    assert(clearOut.status === 0, "HYB-4.2: CLI hybrid-policy clear");
    const showAfter = runCli(["hybrid-policy", "show", "--json"]);
    assert(showAfter.stdout.includes('"none"'), "HYB-4.2: после clear persisted отсутствует");

    const enableOut = runCli(["hybrid-policy", "router-v2", "--enable", "--json"]);
    assert(
      enableOut.status === 0 && JSON.parse(enableOut.stdout).enabled === true,
      "FAZA-A: CLI hybrid-policy router-v2 --enable",
    );
    const enabledFlag = hpersist.isHybridRouterV2EnforceEnabled();
    assert(enabledFlag === true, "FAZA-A: флаг enforce читается из SQLite");
    const badFlags = runCli(["hybrid-policy", "router-v2", "--enable", "--disable", "--json"]);
    assert(badFlags.status === 2, "FAZA-A: router-v2 отвергает оба флага сразу");
    const disableOut = runCli(["hybrid-policy", "router-v2", "--disable", "--json"]);
    assert(
      disableOut.status === 0 &&
        JSON.parse(disableOut.stdout).enabled === false &&
        hpersist.isHybridRouterV2EnforceEnabled() === false,
      "FAZA-A: CLI hybrid-policy router-v2 --disable",
    );

    const routingSet = runCli([
      "hybrid-policy",
      "routing",
      "--explore-policy",
      "thompson",
      "--max-cost-usd",
      "0.25",
      "--deadline-aware",
      "on",
      "--abstain",
      "on",
      "--beta-ci-width-max",
      "0.4",
      "--provider-cache-mark",
      "cli-mark",
      "--vram-probe",
      "off",
      "--json",
    ]);
    const routingCfg = routingSet.status === 0 ? JSON.parse(routingSet.stdout).config : null;
    assert(
      routingSet.status === 0 &&
        routingCfg?.exploreBudget?.policy === "thompson" &&
        routingCfg?.exploreBudget?.maxCostUsd === 0.25 &&
        routingCfg?.deadlineAware === true &&
        routingCfg?.uncertaintyAbstain === true &&
        routingCfg?.betaCiWidthMax === 0.4 &&
        routingCfg?.providerCacheMark === "cli-mark" &&
        routingCfg?.vramProbe === false,
      "R5: CLI hybrid-policy routing сохраняет persisted-конфиг",
    );
    const routingShow = runCli(["hybrid-policy", "routing", "--json"]);
    assert(
      routingShow.status === 0 && JSON.parse(routingShow.stdout).config?.deadlineAware === true,
      "R5: CLI hybrid-policy routing показывает конфиг",
    );
    const routingClear = runCli(["hybrid-policy", "routing", "--clear", "--json"]);
    const routingDefault = routingClear.status === 0 ? JSON.parse(routingClear.stdout).config : null;
    assert(
      routingClear.status === 0 &&
        routingDefault?.deadlineAware === false &&
        routingDefault?.exploreBudget?.policy === "epsilon-greedy" &&
        routingDefault?.exploreBudget?.enabled === true,
      "R5: CLI hybrid-policy routing --clear возвращает дефолты",
    );

    const capSet = runCli([
      "hybrid-policy",
      "cloud-spend-cap",
      "--weekly",
      "10",
      "--monthly",
      "40",
      "--unknown-share-max",
      "0.05",
      "--json",
    ]);
    const capCfg = capSet.status === 0 ? JSON.parse(capSet.stdout).config : null;
    assert(
      capSet.status === 0 && capCfg?.weeklyUsdCap === 10 && capCfg?.unknownShareMax === 0.05,
      "PROD-20: CLI cloud-spend-cap сохраняет unknownShareMax",
    );
    const capIgnore = runCli(["hybrid-policy", "cloud-spend-cap", "--unknown-share-max", "none", "--json"]);
    const ignoreCfg = capIgnore.status === 0 ? JSON.parse(capIgnore.stdout).config : null;
    assert(
      capIgnore.status === 0 &&
        ignoreCfg?.unknownShareMax === null &&
        ignoreCfg?.weeklyUsdCap === 10 &&
        ignoreCfg?.monthlyUsdCap === 40,
      "PROD-20: CLI cloud-spend-cap --unknown-share-max none — явный opt-out",
    );
    const capClear = runCli(["hybrid-policy", "cloud-spend-cap", "--clear", "--json"]);
    const clearCfg = capClear.status === 0 ? JSON.parse(capClear.stdout).config : null;
    assert(
      capClear.status === 0 && clearCfg?.unknownShareMax === 0.2 && clearCfg?.weeklyUsdCap === null,
      "PROD-20: CLI cloud-spend-cap --clear возвращает консервативный дефолт 0.2",
    );
  } finally {
    initDb(snapshotDbPath);
  }
}
closeDb();

// 20. ST-44.3: победитель турнира попадает в capability map только после гейта.
const {
  runTournamentWithBudget,
  shouldPromoteTournamentWinner,
} = await import("../../dist/core/agents-advanced.js");
const st44DbPath = path.join(tempRoot, "st44-tournament.db");
initDb(st44DbPath);
const duel = runTournamentWithBudget(["alpha", "beta"], (candidate) => {
  return candidate === "alpha" ? 0.9 : 0.6;
}, { maxRunsPerCandidate: 1, minRunsPerCandidate: 1 });
assert(duel.winner === "alpha" && duel.stopReason === "complete", "ST-44.3: турнир выбрал победителя");
assert(
  duel.artifacts.candidates.every((entry) => entry.path.startsWith(`${duel.artifacts.root}/`)) &&
    duel.artifacts.manifest.winner === "alpha",
  "ST-44.3: артефакты изолированы по кандидатам и winner зафиксирован в manifest",
);

const flakeVerdict = capability.recordGateVerdict(
  {
    outcomeKey: "st44-flake",
    taskType: "st44_task",
    gateKey: "npm test",
    verdict: "flake",
    attemptsToPass: 2,
    firstPass: false,
  },
  new Date(),
);
const flakeDecision = shouldPromoteTournamentWinner({ result: duel, gateVerdict: flakeVerdict });
assert(
  flakeVerdict.capabilityUpdated === false &&
    capability.getCapability("st44_task") === null &&
    flakeDecision.promote === false &&
    flakeDecision.reason === "gate-not-stable",
  "ST-44.3: flake не обновляет карту и не продвигает победителя",
);
assert(
  shouldPromoteTournamentWinner({ result: duel }).reason === "no-verdict",
  "ST-44.3: без вердикта гейта продвижение запрещено",
);

const passVerdict = capability.recordGateVerdict(
  {
    outcomeKey: "st44-pass",
    taskType: "st44_task",
    gateKey: "npm test",
    verdict: "pass",
    attemptsToPass: 1,
    firstPass: true,
  },
  new Date(),
);
const passDecision = shouldPromoteTournamentWinner({ result: duel, gateVerdict: passVerdict });
assert(
  passVerdict.capabilityUpdated === true &&
    capability.getCapability("st44_task") !== null &&
    passDecision.promote === true &&
    passDecision.capabilityUpdated === true,
  "ST-44.3: стабильный pass обновляет карту и разрешает продвижение",
);

const failVerdict = capability.recordGateVerdict(
  {
    outcomeKey: "st44-fail",
    taskType: "st44_task",
    gateKey: "npm test",
    verdict: "fail",
    attemptsToPass: 1,
    firstPass: false,
  },
  new Date(),
);
const failDecision = shouldPromoteTournamentWinner({ result: duel, gateVerdict: failVerdict });
assert(
  capability.getCapability("st44_task").runsTotal === 2 &&
    failDecision.promote === false &&
    failDecision.reason === "gate-failed",
  "ST-44.3: стабильный fail обновляет статистику, но не продвигает победителя",
);
assert(
  shouldPromoteTournamentWinner({
    result: { ...duel, stopReason: "budget-exhausted" },
    gateVerdict: passVerdict,
  }).reason === "budget-exhausted",
  "ST-44.3: остановка по бюджету запрещает продвижение даже при pass",
);
assert(
  shouldPromoteTournamentWinner({ result: duel, gateVerdict: passVerdict, scoreFloor: 0.95 })
    .reason === "score-below-floor",
  "ST-44.3: балл ниже порога не продвигает победителя",
);
// 21. ST-132.1: идемпотентный feed capability_map — replay не пересчитывает агрегаты,
// два производных типа дают две строки, решение слоя 2 меняется после feed.
const st132Before = capability.decideCapabilityRoute("os_feed_alpha");
assert(st132Before.target === "explore", "ST-132.1: до feed решение слоя 2 — explore (нет данных)");

const st132First = capability.recordGateVerdict(
  {
    outcomeKey: "st132-replay-1",
    taskType: "os_feed_alpha",
    gateKey: "st132-gate",
    verdict: "pass",
    attemptsToPass: 1,
    firstPass: true,
  },
  new Date(),
);
assert(st132First.capabilityUpdated === true, "ST-132.1: первый pass обновляет карту");
assert(capability.getCapability("os_feed_alpha").runsTotal === 1, "ST-132.1: runs_total = 1 после первого feed");

for (let i = 0; i < 2; i++) {
  const replay = capability.recordGateVerdict(
    {
      outcomeKey: "st132-replay-1",
      taskType: "os_feed_alpha",
      gateKey: "st132-gate",
      verdict: "pass",
      attemptsToPass: 1,
      firstPass: true,
    },
    new Date(),
  );
  assert(
    replay.capabilityUpdated === false && replay.ledgerId === st132First.ledgerId,
    "ST-132.1: replay того же outcome_key — no-op (ledgerId тот же)",
  );
}
assert(
  capability.getCapability("os_feed_alpha").runsTotal === 1,
  "ST-132.1: replay не увеличил runs_total (двойной счёт исключён)",
);

capability.recordGateVerdict(
  {
    outcomeKey: "st132-beta-1",
    taskType: "os_feed_beta",
    gateKey: "st132-gate",
    verdict: "pass",
    attemptsToPass: 1,
    firstPass: true,
  },
  new Date(),
);
for (const key of ["st132-alpha-2", "st132-alpha-3", "st132-alpha-4", "st132-alpha-5"]) {
  capability.recordGateVerdict(
    {
      outcomeKey: key,
      taskType: "os_feed_alpha",
      gateKey: "st132-gate",
      verdict: "pass",
      attemptsToPass: 1,
      firstPass: true,
    },
    new Date(),
  );
}
const st132Types = capability.listCapabilities().map((row) => row.taskType);
assert(
  st132Types.includes("os_feed_alpha") && st132Types.includes("os_feed_beta"),
  "ST-132.1: две строки карты для двух типов feed (rows > 1)",
);
assert(
  capability.getCapability("os_feed_alpha").runsTotal === 5,
  "ST-132.1: alpha runs_total = 5 (replay-ключ посчитан ровно один раз)",
);
const st132After = capability.decideCapabilityRoute("os_feed_alpha");
assert(
  st132After.target === "local",
  `ST-132.1: после feed решение слоя 2 — local (получен ${st132After.target})`,
);

const st132Flake = {
  outcomeKey: "st132-flake-1",
  taskType: "os_feed_alpha",
  gateKey: "st132-flake-gate",
  verdict: "flake",
  attemptsToPass: 2,
  firstPass: false,
};
capability.recordGateVerdict(st132Flake, new Date());
capability.recordGateVerdict(st132Flake, new Date());
capability.recordGateVerdict(st132Flake, new Date());
const st132Quarantine = capability.listGateQuarantines().find((row) => row.gateKey === "st132-flake-gate");
assert(
  st132Quarantine && st132Quarantine.flakeCount === 1,
  "ST-132.1: flake-replay ×3 засчитан один раз (flakeCount = 1)",
);

// Registered-паттерн (ST-58): сначала writeGateOutcome пишет ledger-строку,
// затем recordGateVerdict с ledgerAlreadyWritten — capability ОБНОВЛЯЕТСЯ
// (строка не replay). Повтор того же ключа без флага — no-op.
recordGateOutcome({ outcomeKey: "st132-registered-1", verdict: "pass" });
const st132Registered = capability.recordGateVerdict(
  {
    outcomeKey: "st132-registered-1",
    taskType: "os_feed_beta",
    gateKey: "st132-gate",
    verdict: "pass",
    attemptsToPass: 1,
    firstPass: true,
    ledgerAlreadyWritten: true,
  },
  new Date(),
);
assert(
  st132Registered.capabilityUpdated === true && capability.getCapability("os_feed_beta").runsTotal === 2,
  "ST-132.1: registered-паттерн (ledger уже записан) обновляет capability ровно один раз",
);
const st132RegisteredReplay = capability.recordGateVerdict(
  {
    outcomeKey: "st132-registered-1",
    taskType: "os_feed_beta",
    gateKey: "st132-gate",
    verdict: "pass",
    attemptsToPass: 1,
    firstPass: true,
  },
  new Date(),
);
assert(
  st132RegisteredReplay.capabilityUpdated === false && capability.getCapability("os_feed_beta").runsTotal === 2,
  "ST-132.1: тот же ключ без ledgerAlreadyWritten — replay no-op, без двойного счёта",
);

// ST-135 (WAVE-3b): rebuildCapabilityMapFromLedger — replay из ledger.
{
  const db135 = getDb();
  const now135 = new Date().toISOString();
  capability.recordGateVerdict({ outcomeKey: "st135-rebuild-1", taskType: "patch135", gateKey: "st135-gate", verdict: "pass", attemptsToPass: 1, firstPass: true, model: "ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M", costUsd: 0.1, timeMs: 5, runId: "st135-run-1" });
  capability.recordGateVerdict({ outcomeKey: "st135-rebuild-2", taskType: "patch_lookalike", gateKey: "st135-gate", verdict: "pass", attemptsToPass: 1, firstPass: true, runId: "st135-run-2" });
  db135.prepare("UPDATE gate_outcomes SET executor = 'w2d-local-opencode' WHERE outcome_key = 'st135-rebuild-1'").run();
  db135.prepare("UPDATE gate_outcomes SET executor = 'registered-recorder' WHERE outcome_key = 'st135-rebuild-2'").run();
  db135.prepare("INSERT INTO history (task_name, status, started_at, allowed_tools) VALUES ('patch-lookalike-readonly', 'passed', ?, '[\"read\",\"glob\",\"grep\"]')").run(now135);
  const hid135 = db135.prepare("SELECT last_insert_rowid() AS id").get().id;
  db135.prepare("INSERT INTO runs (id, task_name, status, started_at, metadata_json, created_at, updated_at) VALUES ('st135-run-2', 'patch-lookalike-readonly', 'passed', ?, ?, ?, ?)").run(now135, JSON.stringify({ registeredHistoryId: Number(hid135) }), now135, now135);
  db135.prepare("INSERT INTO capability_map (task_type, model, runs_total, runs_passed, first_pass_count, success_rate, avg_cost_usd, avg_time_ms, last_10_runs, created_at, updated_at) VALUES ('adapter:st135_test', 'adapter-model', 7, 7, 7, 1, 0, 0, '[]', ?, ?)").run(now135, now135);
  db135.prepare("UPDATE capability_map SET runs_total = 999, model = 'phantom/model' WHERE task_type = 'patch135'").run();
  const countOf135 = (sql) => db135.prepare(sql).get().c;
  const ledgerBefore135 = countOf135("SELECT COUNT(*) AS c FROM gate_outcomes");
  const patchLedger135 = countOf135("SELECT COUNT(*) AS c FROM gate_outcomes WHERE verdict IN ('pass','fail') AND task_type = 'patch135' AND executor <> 'registered-recorder'");
  const readOnlyBefore135 = capability.getCapability("read_only")?.runsTotal ?? 0;
  capability.rebuildCapabilityMapFromLedger();
  assert(capability.getCapability("patch135")?.model === "ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M", "ST-135: rebuild заменил phantom patch135-строку ledger-моделью");
  assert(capability.getCapability("patch135")?.runsTotal === patchLedger135, "ST-135: patch135 runsTotal равен ledger-счёту");
  assert((capability.getCapability("read_only")?.runsTotal ?? 0) === readOnlyBefore135 + 1, "ST-135: registered-recorder класс пере-выведен из history.allowed_tools (read_only)");
  assert(capability.getCapability("adapter:st135_test")?.runsTotal === 7, "ST-135: adapter:* строка сохранена rebuild-ом");
  assert(countOf135("SELECT COUNT(*) AS c FROM gate_outcomes") === ledgerBefore135, "ST-135: ledger gate_outcomes не изменён rebuild-ом");
  const snapshot135 = () => JSON.stringify(db135.prepare("SELECT task_type, model, runs_total, runs_passed, first_pass_count, success_rate, avg_cost_usd, avg_time_ms, last_10_runs FROM capability_map ORDER BY task_type").all());
  const snap1 = snapshot135();
  capability.rebuildCapabilityMapFromLedger();
  assert(snapshot135() === snap1, "ST-135: rebuild идемпотентен (второй прогон идентичен)");
}

// SE-1.3: внешний якорь цепочки gate_outcomes (integrity, не authenticity).
{
  const runsAnchor = await import("../../dist/db/runs-repo.js");
  const anchorFile = path.join(tempRoot, "ledger-anchor.json");
  const rowsA = runsAnchor.listAllGateOutcomes();
  const anchor = runsAnchor.writeGateOutcomeAnchor(anchorFile, rowsA);
  assert(anchor.algorithm === "sha256-chain-v1" && anchor.count === rowsA.length, "SE-1.3: anchor содержит алгоритм и длину цепочки");
  assert(runsAnchor.verifyGateOutcomeAnchor(anchorFile, rowsA).ok === true, "SE-1.3: неизменённая цепочка совпадает с якорем");
  const stored = JSON.parse(fs.readFileSync(anchorFile, "utf8"));
  stored.headHash = "forged";
  fs.writeFileSync(anchorFile, JSON.stringify(stored), "utf8");
  assert(runsAnchor.verifyGateOutcomeAnchor(anchorFile, rowsA).ok === false, "SE-1.3: подмена якоря обнаруживается");
  assert(runsAnchor.verifyGateOutcomeAnchor(path.join(tempRoot, "missing-anchor.json"), rowsA).ok === false, "SE-1.3: отсутствующий якорь — честный ok:false");
}

// QW-1: измеренная матрица класс×модель из gate_outcomes и авто-выбор исполнителя.
{
  recordGateOutcome({ outcomeKey: "qw1-local-1", taskType: "qw1_matrix_probe", executor: "mission-wrapper-local", modelVersion: "local-a", verdict: "pass", firstPass: true, costUsd: 0 });
  recordGateOutcome({ outcomeKey: "qw1-local-2", taskType: "qw1_matrix_probe", executor: "mission-wrapper-local", modelVersion: "local-a", verdict: "pass", firstPass: true, costUsd: 0 });
  recordGateOutcome({ outcomeKey: "qw1-local-3", taskType: "qw1_matrix_probe", executor: "mission-wrapper-local", modelVersion: "local-a", verdict: "fail", firstPass: false, costUsd: 0 });
  recordGateOutcome({ outcomeKey: "qw1-local-4", taskType: "qw1_matrix_probe", executor: "mission-wrapper-local", modelVersion: "local-a", verdict: "fail", firstPass: false, costUsd: 0 });
  for (let index = 1; index <= 4; index += 1) {
    recordGateOutcome({ outcomeKey: `qw1-cloud-${index}`, taskType: "qw1_matrix_probe", executor: "mission-wrapper-cloud", modelVersion: "cloud-b", verdict: "pass", firstPass: true, costUsd: 0.05 });
  }
  const matrix = capability.listExecutorPerformance(500);
  const localRow = matrix.find((row) => row.taskType === "qw1_matrix_probe" && row.executor === "mission-wrapper-local");
  const cloudRow = matrix.find((row) => row.taskType === "qw1_matrix_probe" && row.executor === "mission-wrapper-cloud");
  assert(localRow && localRow.signals === 4 && localRow.firstPassRate === 0.5 && localRow.tier === "local", "QW-1: локальная строка матрицы агрегирована из ledger");
  assert(cloudRow && cloudRow.signals === 4 && cloudRow.firstPassRate === 1 && cloudRow.tier === "cloud_paid" && Math.abs(cloudRow.avgCostUsd - 0.05) < 1e-9, "QW-1: облачная строка матрицы и tier cloud_paid по стоимости");
  const selected = capability.selectExecutorFromLedger("qw1_matrix_probe");
  assert(selected.source === "measured" && selected.executorId === "cloud-paid" && selected.modelVersion === "cloud-b" && selected.firstPassRate === 1, "QW-1: авто-выбор по измеренной матрице выбирает cloud-paid");
  const noData = capability.selectExecutorFromLedger("qw1_no_data_task");
  assert(noData.source === "registry-template" && noData.executorId === "local", "QW-1: без данных действует шаблон local → cloud_free → cloud_paid");
  const onlyLocal = capability.selectExecutorFromLedger("qw1_matrix_probe", {
    registry: [{ id: "local", kind: "local", tier: "local", enabled: true }],
  });
  assert(onlyLocal.executorId === "local" && onlyLocal.source === "measured" && onlyLocal.firstPassRate === 0.5, "QW-1: выбор учитывает включённых исполнителей реестра");
}

closeDb();

console.log(process.exitCode ? "\nЕсть провалы." : "\nВсе проверки Capability Map пройдены.");

