// Ручной инструмент (CR-7): не подключён в package.json scripts/CI, запуск только вручную.
// ST-64.3: проверка отчёта живых cold-start зондов локальной модели.
// Отчёт собирается вручную через Code Mode плагина; здесь проверяем только
// целостность свидетельства, не подменяем живой прогон синтетикой.
import fs from "node:fs";

const report = JSON.parse(
  fs.readFileSync(new URL("../reports/ST-64-coldstart.json", import.meta.url), "utf8"),
);
let failed = 0;
const check = (name, cond) => {
  if (cond) {
    console.log(`OK   ${name}`);
  } else {
    failed += 1;
    console.error(`FAIL ${name}`);
  }
};
const probe = (name) => report.probes.find((item) => item.name === name);

check("ST-64.3: формат и версия отчёта холодного старта", report.format === "agent-steward.coldstart-probe" && report.version === "1.0");
check("ST-64.3: зонды использовали локальную модель и локальный runner", report.model === "ollama/qwen3-light:latest" && report.runner === "local");
check("ST-64.3: зонд только read/grep, без записи и shell", JSON.stringify(report.allowedTools) === '["read","grep"]' && report.deniedTools.includes("write") && report.deniedTools.includes("shell"));
check("ST-64.3: оба режима представлены (event-only и os-bound)", report.probes.length === 2 && Boolean(probe("ST64-COLD-EVENT") && probe("ST64-COLD-OS")));
check("ST-64.3: event-only прогон завершён success, runId виден в отчёте", probe("ST64-COLD-EVENT")?.status === "success" && Number.isInteger(probe("ST64-COLD-EVENT")?.runId) && probe("ST64-COLD-EVENT")?.durationMs > 0);
check("ST-64.3: os-bound прогон пережил PL-121 и завершён success", probe("ST64-COLD-OS")?.firstRun?.status === "skipped" && String(probe("ST64-COLD-OS")?.firstRun?.reason).includes("PL-121") && probe("ST64-COLD-OS")?.secondRun?.status === "success");
check("ST-64.3: оба ответа помечены как непроверенное содержание", report.probes.every((item) => item.answerVerified === false) && report.probes.every((item) => String(item.answer).includes("403")));
check("ST-64.3: локальные прогоны не стоили денег", report.probes.every((item) => (item.costUsd ?? item.secondRun?.costUsd) === 0));
const ids = report.findings.map((item) => item.id);
check("ST-64.3: найденные баги зафиксированы в отчёте", ["ST-63.10", "ST-65.12", "ST-63.6", "ST-65.11"].every((id) => ids.includes(id)));
check("ST-64.3: зонды удалены и из БД, и из ОС", report.cleanup.deleted.length === 2 && report.cleanup.listTasksRemaining === 0 && report.cleanup.schtasksRemaining === 0);
check("ST-64.3: цикл не объявлен замкнутым при ложном success", String(report.closedLoopNote).includes("ST-63.6"));

console.log(`\n${failed ? "ST-64.3 cold-start: есть ошибки." : "ST-64.3 cold-start: свидетельство корректно."}`);
process.exit(failed ? 1 : 0);
