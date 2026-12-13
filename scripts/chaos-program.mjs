// Ручной инструмент (CR-7): не подключён в package.json scripts/CI, запуск только вручную.
// ST-64.3: локальная chaos-программа без собственного sandbox и CI.
// Запускает уже существующие сценарии в изолированных temp-БД и проверяет
// свидетельство живых cold-start зондов; не подключает ST-44/45/47.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reportFile = path.join(root, "reports", "ST-64-chaos.json");
const phases = [
  // QA-HYB-12: раньше здесь были корневые имена без каталога — фазы падали
  // MODULE_NOT_FOUND (сюиты давно лежат в test/integration/). Пути исправлены,
  // добавлена фаза намеренно падающего qualityGate (QW-6/AU-1.2).
  { id: "lease-race", file: "test/integration/test-chaos-dag.mjs" },
  { id: "gate-failure", file: "test/integration/test-chaos-gate.mjs" },
  { id: "wal-soak-property", file: "test/integration/test-run-journal.mjs" },
  { id: "cold-start-evidence", file: path.join("scripts", "verify-coldstart.mjs") },
  // TI-8 (2026-12-13): инциденты истории — недоступный харнесс/модель
  // (infra-классификация) и сдвиг HEAD посреди прогона (run1280).
  { id: "harness-down", file: path.join("scripts", "chaos-harness-down.mjs") },
  { id: "head-change-mid-run", file: path.join("scripts", "chaos-head-change.mjs") },
];

const results = [];
for (const phase of phases) {
  const started = Date.now();
  const run = spawnSync(process.execPath, [phase.file], {
    cwd: root,
    encoding: "utf8",
    timeout: 240000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();
  results.push({
    id: phase.id,
    file: phase.file,
    code: run.status ?? 1,
    durationMs: Date.now() - started,
    ok: run.status === 0,
    outputTail: output.slice(-600),
  });
  console.log(`${phase.id}: ${run.status === 0 ? "PASS" : "FAIL"} (${Date.now() - started} мс)`);
}

const report = {
  format: "agent-steward.chaos-program",
  version: "1.0",
  generatedAt: new Date().toISOString(),
  sandbox: "none",
  ci: "none",
  closedLoop: false,
  closedLoopNote: "ST-44/45/47 не подключались: ST-63.6 ещё даёт ложный success локальной модели",
  phases: results,
  ok: results.every((item) => item.ok),
};
fs.mkdirSync(path.dirname(reportFile), { recursive: true });
fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(
  `\nChaos: ${report.ok ? "PASS" : "FAIL"} — ${results.filter((item) => item.ok).length}/${results.length} фаз, отчёт ${path.relative(root, reportFile)}`,
);
process.exit(report.ok ? 0 : 1);
