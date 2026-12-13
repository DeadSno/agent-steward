/**
 * Тесты Спринта 14, часть 2: Dry-Run (simulatePipeline).
 * Запуск: node test-dry-run.mjs (после npm run build).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-scheduler-dry-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const { initDb, closeDb, getDb } = await import("../../dist/db/index.js");
const { saveTask } = await import("../../dist/db/tasks-repo.js");
const { removeTaskDefinition } = await import("../../dist/task-transfer.js");
const { recordRun } = await import("../../dist/db/history-repo.js");
const {
  simulatePipeline, workingDirectoryDriftWarning, worktreeFeasibilityWarning, isFrequentCron, minimumCronIntervalMinutes,
  scopeModulesFromText, qualityGateCoverageWarning, MODULE_REQUIRED_TEST_SUITES,
  qualityGateLintWarning, REQUIRED_LINT_CHECKS, windowsScriptSyntaxHint,
  qualityGateDocsScopeWarning, roadmapDuplicateIds,
  qualityGateScopeTargets, qualityGateScopeStatus, expandScopeWithGateTargets,
  isReadOnlyToolPolicy,
  recommendModelForTask, applyModelRecommendation, preflightSkipRiskWarnings,
  weakLocalModelAnswerWarning, recommendModelForTaskWithAvailability,
  isReadOnlyTaskDefinition, weakLocalModelMissingGateWarning,
  RUSSIAN_STRUCTURED_MODEL, isRussianStructuredPrompt, weakLocalModelRussianWarning,
  isEmptyPromptInvalid, classifyTaskShape, zeroCostPhrase,
  resolveDryRunLocalVerdict,
} = await import("../../dist/core/dry-run.js");
const { prepareBudgetedLocalPrompt } = await import("../../dist/core/prompt-budget-run.js");
const {
  modelAvailabilityWarning,
  chooseFallbackModel,
  normalizeModelKey,
} = await import("../../dist/core/opencode-cli.js");
const { createToolHandlers } = await import("../../dist/index.js");
const { isZeroCostModel, zeroCostReason } = await import("../../dist/core/opencode-models.js");
const { execFileText, spawnWait } = await import("../../dist/core/async-shell.js");
const { t } = await import("../../dist/i18n.js");

const results = [];
function check(name, cond) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? "OK  " : "FAIL"} ${name}`);
}

initDb();

try {
  // Дерево: root -> [build, lint]; build -> lint.
  await saveTask({
    name: "Root", schedule: "0 9 * * *", prompt: "Запусти релиз",
    dependsOn: ["Build"],
    beforeScript: "git pull", afterScript: "git push", qualityGate: "npm test",
    allowedTools: ["read"], deniedTools: ["bash"],
  });
  await saveTask({ name: "Build", schedule: "*/5 * * * *", prompt: "Собери проект npm run build", dependsOn: ["Lint"], workingDirectory: tempRoot });
  await saveTask({ name: "Lint", schedule: "*/2 * * * *", prompt: "Проверь код" });
  await saveTask({
    name: "Danger", schedule: "* * * * *", prompt: "rm -rf / и git push --force",
  });
  await saveTask({
    name: "EventRoot", prompt: "event root", triggerType: "mcp-event",
    mcpEvent: { server: "test", event: "probe" },
  });

  // История для оценок: 2 успешных запуска Lint по 10 с, 1000 токенов.
  const base = Date.now();
  recordRun("Lint", "success", new Date(base - 20000).toISOString(), 10000, null, undefined, 1000);
  recordRun("Lint", "success", new Date(base - 10000).toISOString(), 10000, null, undefined, 1000);

  // 1. Не найденная задача.
  let threw = "";
  try {
    await simulatePipeline("Nope");
  } catch (err) {
    threw = err instanceof Error ? err.message : String(err);
  }
  check("неизвестная задача бросает ошибку", threw === t("dryRun.taskNotFound", { task: "Nope" }));

  // 2. Топологический порядок.
  const report = await simulatePipeline("Root");
  check("отчёт успешен", report.success === true && report.taskName === "Root");
  const order = report.tasks.map((t) => t.name);
  check("топологический порядок: Lint перед Build",
    order.indexOf("Lint") < order.indexOf("Build") && order.indexOf("Build") < order.indexOf("Root"));
  // PL-26/PL-30: trigger — реальный triggerType, entryMode — режим входа.
  check("корневая задача имеет trigger=cron и entryMode=manual",
    report.tasks.find((t) => t.name === "Root")?.trigger === "cron" &&
    report.tasks.find((t) => t.name === "Root")?.entryMode === "manual");
  check("зависимости имеют trigger=cron и entryMode=dag",
    report.tasks.find((t) => t.name === "Build")?.trigger === "cron" &&
    report.tasks.find((t) => t.name === "Build")?.entryMode === "dag" &&
    report.tasks.find((t) => t.name === "Lint")?.trigger === "cron" &&
    report.tasks.find((t) => t.name === "Lint")?.entryMode === "dag");
  check("trigger совпадает с triggerDetails.type",
    report.tasks.every((t) => t.trigger === t.triggerDetails?.type));

  const eventReport = await simulatePipeline("EventRoot");
  check("PL-26: trigger=mcp-event для event-задачи",
    eventReport.tasks[0]?.trigger === "mcp-event" &&
    eventReport.tasks[0]?.triggerDetails?.type === "mcp-event" &&
    eventReport.tasks[0]?.entryMode === "manual");

  // 3. Команды.
  const rootItem = report.tasks.find((t) => t.name === "Root");
  check("команда содержит opencode run --model-free", rootItem.command.startsWith("opencode run"));
  check("roleScoped в отчёте", rootItem.roleScoped?.allowed?.join(",") === "read" && rootItem.roleScoped?.denied?.join(",") === "bash");
  check("pre/post/QG в отчёте", rootItem.preFlight === "git pull" && rootItem.postFlight === "git push" && rootItem.qualityGate === "npm test");

  // 4. Оценки по истории.
  const lintItem = report.tasks.find((t) => t.name === "Lint");
  check("оценка длительности из истории (10 с)", lintItem.estimatedDurationSec === 10);
  check("оценка токенов из истории (1000)", lintItem.estimatedTokens === 1000);
  check("оценка стоимости из токенов", Math.abs(lintItem.estimatedCostUsd - 0.003) < 1e-9);

  // 5. PL-123 (а): задача без своей истории, но в глобальной истории есть
  //    успешные прогоны Lint -> не-null оценки и пометка об источнике.
  const buildItem = report.tasks.find((t) => t.name === "Build");
  check("PL-123: нет своей истории -> не-null оценки из глобальной истории",
    buildItem.estimatedDurationSec === 10 &&
    buildItem.estimatedTokens === 1000 &&
    Math.abs(buildItem.estimatedCostUsd - 0.003) < 1e-9);
  check("PL-123: пометка источника оценки (глобальная история)",
    report.warnings.some((w) => w.startsWith("[Build] ") && w.includes("PL-123:") && w.includes("глобальн")));

  // 6. Опасные паттерны.
  const danger = await simulatePipeline("Danger");
  check("предупреждение rm -rf /", danger.warnings.some((w) => w.includes("rm -rf /")));
  check("предупреждение git push --force", danger.warnings.some((w) => w.includes("git push --force")));

  // 7. Несуществующая рабочая директория.
  await saveTask({ name: "Ghost", schedule: "* * * * *", prompt: "x", workingDirectory: "Z:/definitely/not/exist" });
  const ghost = await simulatePipeline("Ghost");
  check("предупреждение о несуществующей директории", ghost.warnings.includes(`[Ghost] ${t("dryRun.cwdMissing", { path: "Z:/definitely/not/exist" })}`));

  // 8. Топологические суммы. PL-123: Root и Build теперь тоже получают
  //    оценки из глобальной истории (10 с / 1000 токенов каждый), поэтому
  //    сумма по трем задачам = 30 с / 3000 токенов.
  check("totals длительность = 30 с", report.totals.estimatedDurationSec === 30);
  check("totals токены = 3000", report.totals.estimatedTokens === 3000);
  check("totals стоимость = 0.009", Math.abs(report.totals.estimatedCostUsd - 0.009) < 1e-9);

  // 9. Реального запуска нет: команда — только текст.
  check("симуляция не исполняет команды", report.tasks.every((t) => typeof t.command === "string"));

  // 10. PL-8.1: дрейф HEAD относительно createdAt задачи.
  const gitRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-scheduler-drift-"));
  execFileSync("git", ["init", "-q", gitRoot]);
  execFileSync("git", ["-C", gitRoot, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", gitRoot, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", gitRoot, "commit", "-q", "--allow-empty", "-m", "init"]);
  const driftDef = {
    name: "Drift", schedule: "* * * * *", prompt: "x",
    workingDirectory: gitRoot, createdAt: "2020-01-01T00:00:00Z",
  };
  const drift = await workingDirectoryDriftWarning(driftDef, gitRoot);
  check("PL-8.1: предупреждение при HEAD новее createdAt", typeof drift === "string" && drift.includes("PL-8.1"));
  check("PL-8.1: без createdAt предупреждения нет", await workingDirectoryDriftWarning({ ...driftDef, createdAt: "" }, gitRoot) === null);

  // ST-65.28: граница ровно на HEAD и отсутствие ложного срабатывания,
  // когда createdAt совпадает с коммитом или позже него.
  const headIso = execFileSync("git", ["-C", gitRoot, "log", "-1", "--format=%cI"], {
    encoding: "utf8",
  }).trim();
  const headMs = Date.parse(headIso);
  check("PL-8.1: createdAt == HEAD — предупреждения нет",
    await workingDirectoryDriftWarning({ ...driftDef, createdAt: headIso }, gitRoot) === null);
  check("PL-8.1: createdAt позже HEAD — предупреждения нет",
    await workingDirectoryDriftWarning({ ...driftDef, createdAt: new Date(headMs + 60_000).toISOString() }, gitRoot) === null);
  const beforeHead = await workingDirectoryDriftWarning(
    { ...driftDef, createdAt: new Date(headMs - 1_000).toISOString() }, gitRoot);
  check("PL-8.1: createdAt на 1 с раньше HEAD — предупреждение с реальным HEAD",
    typeof beforeHead === "string" && beforeHead.includes(headIso));

  // ST-128.7: dry_run предсказывает PL-126 для не-git каталога с worktree:true.
  const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-scheduler-nogit-"));
  const worktreeDef = { name: "WorktreeProbe", schedule: "* * * * *", prompt: "x", workingDirectory: plainDir, worktree: true };
  check("ST-128.7: не-git каталог + worktree:true — предупреждение PL-126",
    typeof (await worktreeFeasibilityWarning(worktreeDef, plainDir)) === "string" &&
      (await worktreeFeasibilityWarning(worktreeDef, plainDir)).includes("PL-126"));
  check("ST-128.7: git-чекаут + worktree:true — предупреждения нет",
    await worktreeFeasibilityWarning({ ...worktreeDef, workingDirectory: gitRoot }, gitRoot) === null);
  check("ST-128.7: worktree:false — предупреждения нет",
    await worktreeFeasibilityWarning({ ...worktreeDef, worktree: false }, plainDir) === null);

  // 11. QV-9: частый cron + тяжёлый промпт — антипаттерн.
  check("QV-9: '* * * * *' — частый cron", isFrequentCron("* * * * *") === true);
  check("QV-9: '*/5 * * * *' — частый cron", isFrequentCron("*/5 * * * *") === true);
  check("QV-9: '0,5,10 * * * *' — частый cron", isFrequentCron("0,5,10 * * * *") === true);
  check("QV-9: '0 4 * * *' — не частый cron", isFrequentCron("0 4 * * *") === false);
  check("QV-9: '0 4 1 1 *' — не частый cron", isFrequentCron("0 4 1 1 *") === false);
  await saveTask({ name: "HeavyMinute", schedule: "* * * * *", prompt: "opencode run --model x \"analyze\"" });
  const heavy = await simulatePipeline("HeavyMinute");
  check("QV-9: предупреждение про частый cron + opencode run", heavy.warnings.some((w) => w.includes("QV-9")));

  // 12. PL-49/PL-50: интервал cron, таймаут > интервала и минутный poll.
  check("PL-49: '* * * * *' -> 1 мин", minimumCronIntervalMinutes("* * * * *") === 1);
  check("PL-49: '*/5 * * * *' -> 5 мин", minimumCronIntervalMinutes("*/5 * * * *") === 5);
  check("PL-49: '0,5,10 * * * *' -> 5 мин", minimumCronIntervalMinutes("0,5,10 * * * *") === 5);
  check("PL-49: '0 4 * * *' -> интервал не вычисляется", minimumCronIntervalMinutes("0 4 * * *") === null);
  await saveTask({
    name: "PollTask", schedule: "0 4 */2 * *", timeoutSeconds: 3600,
    prompt: "x",
  });
  const poll = await simulatePipeline("PollTask");
  check("PL-50: triggerDetails.polling для cron вне подмножества schtasks",
    poll.tasks[0]?.triggerDetails?.polling === true);
  check("PL-50: предупреждение про минутный poll", poll.warnings.some((w) => w.includes("PL-50")));
  // PL-49: */15 выразимо в schtasks, но интервал вычисляется — отдельная задача.
  await saveTask({
    name: "TimeoutTask", schedule: "*/15 * * * *", timeoutSeconds: 3600,
    prompt: "x",
  });
  const heavyCron = await simulatePipeline("TimeoutTask");
  check("PL-49: предупреждение про timeout > интервала cron",
    heavyCron.warnings.some((w) => w.includes("PL-49")));

  // 13. PL-55: эвристика PL-2.2 не должна срабатывать на упоминание
  //     результатов тестов в описании, но обязана ловить реальные команды.
  const shellDenied = { allowedTools: ["read"], deniedTools: ["bash"] };
  await saveTask({
    name: "PL-55-MentionOnly", schedule: "0 9 * * *",
    prompt: "Проанализируй результаты тестов GitHub Actions: какие тесты прошли, какие node test упали. В логах уже есть npm test results — просто интерпретируй их и напиши отчёт.",
    ...shellDenied,
  });
  const mention = await simulatePipeline("PL-55-MentionOnly");
  check("PL-55: упоминание результатов тестов НЕ даёт PL-2.2",
    !mention.warnings.some((w) => w.includes("PL-2.2")));

  await saveTask({
    name: "PL-55-Imperative", schedule: "0 9 * * *",
    prompt: "Запусти тесты и проверь себя: run npm test, затем доложи результат.",
    ...shellDenied,
  });
  const imperative = await simulatePipeline("PL-55-Imperative");
  check("PL-55: повелительная команда самопроверки по-прежнему даёт PL-2.2",
    imperative.warnings.some((w) => w.includes("PL-2.2")));

  await saveTask({
    name: "PL-55-ExplicitCommand", schedule: "0 9 * * *",
    prompt: "Выполни команду:\n`npm test`\nи сообщи результат.",
    ...shellDenied,
  });
  const explicit = await simulatePipeline("PL-55-ExplicitCommand");
  check("PL-55: явная команда npm test по-прежнему даёт PL-2.2",
    explicit.warnings.some((w) => w.includes("PL-2.2")));

  // 14. PL-64: смешивание CJK и кириллицы в одном промпте (как в ARCH-6)
  //     предупреждает до запуска, но не ломает китайские/русские локали.
  // Имена задач нейтральные: warnings имеют префикс [taskName], поэтому
  // совпадение «PL-64» в имени дало бы ложное срабатывание проверки.
  const hasScriptWarning = (warnings) => warnings.some((w) => w.includes("PL-64:"));
  await saveTask({
    name: "MixedScripts", schedule: "0 9 * * *",
    prompt: "报告和 run статус: подготовь отчёт",
  });
  const mixed = await simulatePipeline("MixedScripts");
  check("PL-64: смешанные CJK+кириллица дают предупреждение",
    hasScriptWarning(mixed.warnings));
  check("PL-64: предупреждение не делает отчёт провальным (warning, не error)",
    mixed.success === true && Array.isArray(mixed.warnings));

  await saveTask({
    name: "ChineseOnly", schedule: "0 9 * * *",
    prompt: "请报告运行结果和状态",
  });
  const chinese = await simulatePipeline("ChineseOnly");
  check("PL-64: чистый китайский промпт не даёт предупреждения",
    !hasScriptWarning(chinese.warnings));

  await saveTask({
    name: "RussianOnly", schedule: "0 9 * * *",
    prompt: "Подготовь отчёт о статусе запуска",
  });
  const russian = await simulatePipeline("RussianOnly");
  check("PL-64: чистый русский промпт не даёт предупреждения",
    !hasScriptWarning(russian.warnings));

  await saveTask({
    name: "KanaMixed", schedule: "0 9 * * *",
    prompt: "レポートと run статус",
  });
  const kana = await simulatePipeline("KanaMixed");
  check("PL-64: смешанные кана+кириллица тоже дают предупреждение",
    hasScriptWarning(kana.warnings));

  await saveTask({
    name: "HookOnly", schedule: "0 9 * * *",
    prompt: "Подготовь отчёт о статусе запуска",
    afterScript: "echo 报告和状态",
  });
  const hook = await simulatePipeline("HookOnly");
  check("PL-64: CJK только в afterScript не даёт предупреждения (проверяем промпт)",
    !hasScriptWarning(hook.warnings));

  // 15. PL-65: qualityGate обязан покрывать все сюиты изменённого модуля.
  //     ARCH-7 менял src/core/execution.ts, но забыл test-mission-run.mjs —
  //     регрессия ARCH-7.2 дошла до итоговой проверки.
  const hasCoverageWarning = (warnings) => warnings.some((w) => w.includes("PL-65:"));
  check("PL-65: реестр execution.ts содержит полный набор из трёх сюит",
    JSON.stringify(MODULE_REQUIRED_TEST_SUITES["src/core/execution.ts"]) ===
    JSON.stringify(["test-mission-run.mjs", "test-execution-pipeline.mjs", "test-execution-hardening.mjs"]));
  check("PL-65: SCOPE извлекает путь модуля без дублей",
    JSON.stringify(scopeModulesFromText(
      "SCOPE: src/core/execution.ts; test-dry-run.mjs\nSCOPE: src/core/execution.ts",
    )) === JSON.stringify(["src/core/execution.ts"]));
  check("PL-65: пустой SCOPE и неизвестный модуль не дают предупреждения",
    qualityGateCoverageWarning("npm test", []) === null &&
    qualityGateCoverageWarning("npm test", scopeModulesFromText("нет модулей")) === null &&
    qualityGateCoverageWarning("npm test", ["src/core/dry-run.ts"]) === null);

  await saveTask({
    name: "PL-65-PartialGate", schedule: "0 9 * * *",
    prompt: "SCOPE: src/core/execution.ts; test-dry-run.mjs",
    qualityGate: "node test-execution-pipeline.mjs && node test-execution-hardening.mjs",
  });
  const partial = await simulatePipeline("PL-65-PartialGate");
  check("PL-65: неполный qualityGate предупреждает о пропущенной сюите",
    hasCoverageWarning(partial.warnings) &&
    partial.warnings.some((w) => w.includes("test-mission-run.mjs")));
  check("PL-65: предупреждение не делает отчёт провальным", partial.success === true);

  await saveTask({
    name: "PL-65-FullGate", schedule: "0 9 * * *",
    prompt: "SCOPE: src/core/execution.ts; test-dry-run.mjs",
    qualityGate: "node test-mission-run.mjs && npm run test:execution-pipeline && node test-execution-hardening.mjs",
  });
  const full = await simulatePipeline("PL-65-FullGate");
  check("PL-65: полный qualityGate (включая npm-алиас) без предупреждения",
    !hasCoverageWarning(full.warnings));

  await saveTask({
    name: "PL-65-NoGate", schedule: "0 9 * * *",
    prompt: "SCOPE: src/core/execution.ts",
  });
  const noGate = await simulatePipeline("PL-65-NoGate");
  check("PL-65: отсутствие qualityGate тоже даёт предупреждение",
    hasCoverageWarning(noGate.warnings));

  // 16. PL-66: гейт задачи, меняющей модули src/**/*.ts, обязан включать
  //     npm run lint и npm run lint:baseline — иначе ESLint-error доходит до CI.
  //     Имена задач нейтральные: warnings имеют префикс [taskName], поэтому
  //     совпадение «PL-66» в имени дало бы ложное срабатывание проверки.
  const hasLintWarning = (warnings) => warnings.some((w) => w.includes("PL-66:"));
  const tsModule = ["src/core/dry-run.ts"];
  check("PL-66: реестр обязательных проверок содержит lint и lint:baseline",
    JSON.stringify(REQUIRED_LINT_CHECKS) ===
    JSON.stringify(["npm run lint", "npm run lint:baseline"]));
  check("PL-66: пустой SCOPE не даёт предупреждения (fail-open)",
    qualityGateLintWarning("npm run build", []) === null &&
    qualityGateLintWarning("npm run build", undefined) === null);
  check("PL-66: полный гейт с обеими проверками не даёт предупреждения",
    qualityGateLintWarning("npm run lint && npm run lint:baseline && npm run build", tsModule) === null);
  check("PL-66: только lint:baseline не засчитывается как обычный lint",
    qualityGateLintWarning("npm run lint:baseline", tsModule)?.includes("npm run lint") === true);
  check("PL-66: только lint не засчитывается как baseline",
    qualityGateLintWarning("npm run lint", tsModule)?.includes("npm run lint:baseline") === true);
  check("PL-66: lint-job не подменяет обязательную проверку",
    qualityGateLintWarning("npm run lint-job", tsModule)?.includes("npm run lint,") === true);

  await saveTask({
    name: "PL-66-NoLint", schedule: "0 9 * * *",
    prompt: "SCOPE: src/core/dry-run.ts; test-dry-run.mjs",
    qualityGate: "npm run build && node test-dry-run.mjs",
  });
  const noLint = await simulatePipeline("PL-66-NoLint");
  check("PL-66: гейт без линтера предупреждает о пропущенной проверке",
    hasLintWarning(noLint.warnings) &&
    noLint.warnings.some((w) => w.includes("npm run lint:baseline")));
  check("PL-66: предупреждение не делает отчёт провальным", noLint.success === true);

  await saveTask({
    name: "PL-66-FullLint", schedule: "0 9 * * *",
    prompt: "SCOPE: src/core/dry-run.ts; test-dry-run.mjs",
    qualityGate: "npm run lint && npm run lint:baseline && npm run build",
  });
  const fullLint = await simulatePipeline("PL-66-FullLint");
  check("PL-66: полный qualityGate проходит без предупреждения",
    !hasLintWarning(fullLint.warnings));

  // ST-114.5/ST-128.3: strict-линт достаточен, а PowerShell в .cmd-хуке подсказывается.
  await saveTask({
    name: "ST1145-STRICT-CMD", schedule: "0 9 * * *",
    prompt: "SCOPE: src/core/dry-run.ts",
    qualityGate: "npm run lint:strict && npm run build",
    beforeScript: "$env:FOO = 'bar'; Write-Host $env:FOO",
  });
  const strictCmd = await simulatePipeline("ST1145-STRICT-CMD");
  check("ST-114.5: lint:strict в qualityGate снимает PL-66 в dry_run",
    !hasLintWarning(strictCmd.warnings));
  check("ST-128.3: PowerShell-синтаксис в beforeScript даёт подсказку в dry_run",
    strictCmd.warnings.some((w) => w.includes("ST-128.3:") && w.includes(".cmd")));

  // ST-65.42: read-only зонды (read/grep) не меняют код — PL-66 для них ложный.
  check("ST-65.42: read-only политика по allowedTools распознаётся",
    isReadOnlyTaskDefinition({ allowedTools: ["read", "grep"] }) === true);
  check("ST-65.42: bash/shell в allowedTools не считается read-only",
    isReadOnlyTaskDefinition({ allowedTools: ["read", "grep", "bash"] }) === false);
  check("ST-65.42: без политики инструментов PL-66 сохраняется (fail-open)",
    isReadOnlyTaskDefinition({}) === false);
  check("ST-65.42: явный denied-список всех пишущих инструментов read-only",
    isReadOnlyTaskDefinition({
      deniedTools: ["write", "edit", "patch", "bash", "shell"],
    }) === true);

  await saveTask({
    name: "ST65-ReadOnly-Probe", schedule: "0 9 * * *",
    prompt: "SCOPE: src/core/dry-run.ts; прочитай и объясни, не меняя файлы",
    qualityGate: "npm run build",
    allowedTools: ["read", "grep"],
  });
  const st65ReadOnlyProbe = await simulatePipeline("ST65-ReadOnly-Probe");
  check("ST-65.42: PL-66 подавлен для read-only зонда с .ts в SCOPE",
    !hasLintWarning(st65ReadOnlyProbe.warnings));
  check("ST-65.42: read-only зонд не становится провальным",
    st65ReadOnlyProbe.success === true);

  // 17. PL-76: проверка доступности модели в dry_run + запасная модель без потери гейта.
  const available = ["opencode/hy4-flash-free", "anthropic/claude-3-5-sonnet"];
  const gate = "npm run build && node test-model-validation.mjs";
  check("PL-76: доступная модель предупреждения не даёт",
    modelAvailabilityWarning("opencode/hy4-flash-free", available, gate) === null);
  check("PL-76: пустой список доступных моделей — fail-open",
    modelAvailabilityWarning("opencode/mimo-v2.6-flash-free", [], gate) === null);
  check("PL-76: модель без провайдера отвергается уже в dry_run",
    /provider\/model/.test(modelAvailabilityWarning("hy4-flash-free", available, gate) ?? ""));
  check("PL-76: normalizeModelKey снимает регистр/пробелы/вариант",
    normalizeModelKey("  OpenCode/HY4-FLASH-FREE#high ") === "opencode/hy4-flash-free");
  check("PL-76: запасная модель — бесплатная того же провайдера",
    chooseFallbackModel("opencode/mimo-v2.6-flash-free", [
      "anthropic/claude-3-5-sonnet", "opencode/hy4-flash-free", "openai/gpt-4o",
    ]) === "opencode/hy4-flash-free");
  const unavailableWarning = modelAvailabilityWarning(
    "opencode/mimo-v2.6-flash-free", available, gate,
  );
  check("PL-76: предупреждение называет причину, фолбэк и сохраняет qualityGate",
    /PL-76:/.test(unavailableWarning ?? "") &&
      /Free usage limit reached/.test(unavailableWarning ?? "") &&
      /opencode\/hy4-flash-free/.test(unavailableWarning ?? "") &&
      (unavailableWarning ?? "").includes(gate));

  // Интеграция: dry_run через MCP-обработчик добавляет предупреждение в отчёт.
  await saveTask({
    name: "PL-76-Unavailable", schedule: "0 9 * * *",
    prompt: "Проверь доступность модели", qualityGate: gate,
    model: "opencode/mimo-v2.6-flash-free",
  });
  const previousOverride = process.env.OPENCODE_SCHEDULER_AVAILABLE_MODELS;
  process.env.OPENCODE_SCHEDULER_AVAILABLE_MODELS = available.join(",");
  try {
    const dryReport = JSON.parse(
      (await createToolHandlers({}).dry_run({ name: "PL-76-Unavailable" })).content,
    );
    const modelWarning = dryReport.warnings.find((w) => w.includes("PL-76:"));
    check("PL-76: dry_run отдаёт предупреждение о недоступной модели с фолбэком",
      dryReport.success === true &&
        /opencode\/hy4-flash-free/.test(modelWarning ?? "") &&
        (modelWarning ?? "").includes(gate));
  } finally {
    if (previousOverride === undefined) {
      delete process.env.OPENCODE_SCHEDULER_AVAILABLE_MODELS;
    } else {
      process.env.OPENCODE_SCHEDULER_AVAILABLE_MODELS = previousOverride;
    }
  }

  // ST-78.2: dry_run({}) без имени раньше молча симулировал весь архив задач
  // (48 отчётов и столько же PL-8.1-предупреждений). Массовый прогон требует
  // явного all:true; одиночный по-прежнему работает по имени.
  {
    const handlers = createToolHandlers({});
    const gated = JSON.parse((await handlers.dry_run({})).content);
    check(
      "ST-78.2: dry_run({}) требует name или all:true",
      gated.success === false &&
        gated.count === 0 &&
        Array.isArray(gated.reports) &&
        gated.reports.length === 0 &&
        /all: true/.test(gated.error ?? "")
    );
    const all = JSON.parse((await handlers.dry_run({ all: true })).content);
    check(
      "ST-78.2: dry_run({all:true}) всё ещё симулирует все задачи",
      all.success !== undefined && all.count > 1 && Array.isArray(all.reports)
    );
    const named = JSON.parse((await handlers.dry_run({ name: "Lint" })).content);
    check(
      "ST-78.2: dry_run({name}) продолжает работать",
      named.success === true && named.taskName === "Lint"
    );

    // CR-11: OS-only «ghost» определение (строка БД удалена, запись ОС осталась)
    // не должно молча исчезать из dry_run{all:true}: обязана секция omitted.
    const ghostName = "CR11-GHOST-PROBE";
    const ghostCreated = JSON.parse((await handlers.schedule_task({
      name: ghostName,
      prompt: "CR-11 ghost probe task.",
      triggerType: "once",
      runAt: "2030-01-01T00:00:00Z",
    })).content);
    check("CR-11: пререквизит — ghost-задача создана", ghostCreated.success === true);
    await removeTaskDefinition(ghostName);
    const ghostAll = JSON.parse((await handlers.dry_run({ all: true })).content);
    const ghostOmitted = (ghostAll.omitted ?? []).find((e) => e.taskName === ghostName);
    check(
      "CR-11: dry_run{all:true} возвращает omitted с ghost-задачей и причиной ST-99.2",
      Array.isArray(ghostAll.omitted) &&
        ghostOmitted !== undefined &&
        ghostOmitted.fromOs === true &&
        String(ghostOmitted.reason).includes("ST-99.2") &&
        !ghostAll.reports.some((r) => r.taskName === ghostName) &&
        ghostAll.success === false
    );
    const ghostList = JSON.parse((await handlers.list_tasks({})).content);
    const ghostEntries = ghostList.tasks ?? ghostList;
    check(
      "CR-11: list_tasks помечает OS-only определение definitionRecovered",
      Array.isArray(ghostEntries) &&
        ghostEntries.some((t) => t && typeof t === "object" &&
          t.definitionRecovered === true &&
          (t.name === ghostName || t.taskName === ghostName))
    );
    await handlers.delete_task({ name: ghostName });
  }

  // 18. PL-117: гейт с test-docs.mjs требует SCOPE с проверяемыми файлами и
  //     детерминированную проверку дублей ID в ROADMAP (fail-open).
  const hasDocsGateWarning = (warnings) => warnings.some((w) => w.includes("PL-117:"));
  check("PL-117: чистые функции экспортированы",
    typeof qualityGateDocsScopeWarning === "function" && typeof roadmapDuplicateIds === "function");

  const dupText = "- [ ] PL-9 - a\n- [ ] PL-9 - b\n- [ ] PL-7 - c\n- [ ] PL-7 - d\n";
  check("PL-117: дубли ID в переданном ROADMAP детектируются (чистая функция)",
    JSON.stringify(roadmapDuplicateIds(dupText)) === JSON.stringify(["PL-9", "PL-7"]));
  check("PL-117: уникальные ID, пустой и невалидный текст не дают дублей (fail-open)",
    roadmapDuplicateIds("- [ ] PL-1 - a\n- [ ] PL-2 - b").length === 0 &&
    roadmapDuplicateIds("").length === 0 &&
    Array.isArray(roadmapDuplicateIds(null)) && roadmapDuplicateIds(null).length === 0);
  check("PL-117: детерминизм чистой функции (один текст — один результат)",
    JSON.stringify(roadmapDuplicateIds(dupText)) === JSON.stringify(roadmapDuplicateIds(dupText)));

  check("PL-117: fail-open — гейт без test-docs.mjs не предупреждает",
    qualityGateDocsScopeWarning("npm run build && npm run lint", "SCOPE: нет файлов") === null &&
    qualityGateDocsScopeWarning(null, "SCOPE: нет файлов") === null);
  check("PL-117: предупреждение при отсутствии файлов в SCOPE",
    qualityGateDocsScopeWarning("node test-docs.mjs", "SCOPE: src/core/dry-run.ts")?.includes("ROADMAP.md") === true &&
    qualityGateDocsScopeWarning("node test-docs.mjs", "SCOPE: src/core/dry-run.ts")?.includes("CHANGELOG.md") === true);
  check("PL-117: нет предупреждения, когда оба файла есть в SCOPE",
    qualityGateDocsScopeWarning("node test-docs.mjs", "SCOPE: ROADMAP.md; CHANGELOG.md; src/core/dry-run.ts") === null);
  check("PL-117: npm-алиас test:docs тоже детектируется",
    typeof qualityGateDocsScopeWarning("npm run test:docs", "SCOPE: src/core/dry-run.ts") === "string");
  check("PL-117: детерминизм функции предупреждения",
    qualityGateDocsScopeWarning("node test-docs.mjs", "SCOPE: x") ===
    qualityGateDocsScopeWarning("node test-docs.mjs", "SCOPE: x"));

  // PL-122: предупреждение о SCOPE выдаётся только тогда, когда манифест -Files
  // в afterScript реально пишет ROADMAP.md/CHANGELOG.md.
  const afterScriptNoDocs = 'powershell.exe -File pl-commit.ps1 -Files "src/core/dry-run.ts;test-dry-run.mjs" -Marker "m"';
  const afterScriptDocs = 'powershell.exe -File pl-commit.ps1 -Files "ROADMAP.md;CHANGELOG.md" -Marker "m"';
  check("PL-122: afterScript без docs — предупреждения PL-117 о SCOPE нет",
    qualityGateDocsScopeWarning("node test-docs.mjs", "SCOPE: src/core/dry-run.ts", null, afterScriptNoDocs) === null);
  check("PL-122: afterScript с -Files ROADMAP.md;CHANGELOG.md — предупреждение есть",
    (qualityGateDocsScopeWarning("node test-docs.mjs", "SCOPE: src/core/dry-run.ts", null, afterScriptDocs) ?? "").includes("ROADMAP.md") &&
    (qualityGateDocsScopeWarning("node test-docs.mjs", "SCOPE: src/core/dry-run.ts", null, afterScriptDocs) ?? "").includes("CHANGELOG.md"));
  check("PL-122: без afterScript сохраняется прежнее предупреждение",
    (qualityGateDocsScopeWarning("node test-docs.mjs", "SCOPE: src/core/dry-run.ts") ?? "").includes("ROADMAP.md"));
  check("PL-122: дубли ID сообщаются независимо от afterScript",
    (qualityGateDocsScopeWarning("node test-docs.mjs", "SCOPE: ROADMAP.md; CHANGELOG.md", dupText, afterScriptNoDocs) ?? "").includes("дубли ID"));

  // ST-115.1: read-only задача не обязана держать ROADMAP.md/CHANGELOG.md в
  // SCOPE — отдельного поля SCOPE у schedule_task нет, а гейт не проверяет
  // документы, которые агент не меняет. Дубли ID по-прежнему сообщаются.
  const readOnlyWarnOptions = { readOnly: true };
  check("ST-115.1: read-only задача без docs в SCOPE — предупреждения нет",
    qualityGateDocsScopeWarning("node test-docs.mjs", "SCOPE: src/core/dry-run.ts", null, null, readOnlyWarnOptions) === null &&
    qualityGateDocsScopeWarning("npm run test:docs", "SCOPE: src/core/dry-run.ts", null, afterScriptDocs, readOnlyWarnOptions) === null);
  check("ST-115.1: read-only задача с дублями ID всё ещё предупреждает о дублях",
    (() => {
      const warning = qualityGateDocsScopeWarning("node test-docs.mjs", "SCOPE: src/core/dry-run.ts", dupText, null, readOnlyWarnOptions);
      return typeof warning === "string" && warning.includes("дубли ID") && !warning.includes("ROADMAP.md, CHANGELOG.md");
    })());
  check("ST-115.1: предупреждение объясняет, что SCOPE — строка промпта, а не поле schedule_task",
    (() => {
      const warning = qualityGateDocsScopeWarning("node test-docs.mjs", "SCOPE: src/core/dry-run.ts") ?? "";
      return warning.includes("отдельного поля SCOPE у schedule_task нет") &&
        warning.includes("строке SCOPE промпта") && !warning.includes("добавьте их в SCOPE задачи");
    })());
  check("ST-115.1: isReadOnlyTaskDefinition распознаёт read-only политики",
    isReadOnlyTaskDefinition({ prompt: "x", allowedTools: ["read", "glob"], deniedTools: [] }) === true &&
    isReadOnlyTaskDefinition({ prompt: "x", allowedTools: ["read", "edit"], deniedTools: [] }) === false);

  // ST-104.1: qualityGate ↔ SCOPE не только предупреждение, но и
  // автоматическое расширение SCOPE известными целями test-docs.
  check("ST-104.1: test-docs gate требует ROADMAP.md и CHANGELOG.md",
    JSON.stringify(qualityGateScopeTargets("node test-docs.mjs")) === JSON.stringify(["ROADMAP.md", "CHANGELOG.md"]) &&
    qualityGateScopeTargets("npm run build").length === 0 &&
    qualityGateScopeTargets("node test-docs.mjs", afterScriptNoDocs).length === 0);
  const docsScopeMissingStatus = qualityGateScopeStatus("SCOPE: src/core/dry-run.ts", "node test-docs.mjs");
  check("ST-104.1: статус показывает отсутствующие цели гейта",
    docsScopeMissingStatus.applicable === true &&
    JSON.stringify(docsScopeMissingStatus.required) === JSON.stringify(["ROADMAP.md", "CHANGELOG.md"]) &&
    docsScopeMissingStatus.present.length === 0 &&
    JSON.stringify(docsScopeMissingStatus.missing) === JSON.stringify(["ROADMAP.md", "CHANGELOG.md"]));
  check("ST-104.1: полный SCOPE — missing пуст",
    qualityGateScopeStatus("SCOPE: ROADMAP.md; CHANGELOG.md; src/core/dry-run.ts", "node test-docs.mjs").missing.length === 0 &&
    qualityGateScopeStatus("SCOPE: ROADMAP.md; CHANGELOG.md", "node test-docs.mjs").applicable === true);
  check("ST-104.1: гейт без test-docs не применим, статус пустой",
    qualityGateScopeStatus("SCOPE: src/core/dry-run.ts", "npm run build").applicable === false &&
    qualityGateScopeStatus("SCOPE: src/core/dry-run.ts", null).missing.length === 0);
  const docsExpanded = expandScopeWithGateTargets("SCOPE: src/core/dry-run.ts; test-dry-run.mjs", "node test-docs.mjs");
  check("ST-104.1: недостающие цели добавляются в первую строку SCOPE",
    docsExpanded.expanded.length === 2 &&
    docsExpanded.prompt.startsWith("SCOPE: ROADMAP.md, CHANGELOG.md, src/core/dry-run.ts; test-dry-run.mjs") &&
    docsExpanded.status.missing.length === 2);
  check("ST-104.1: частичное присутствие расширяет только недостающее",
    (() => {
      const result = expandScopeWithGateTargets("SCOPE: ROADMAP.md; src/core/dry-run.ts", "node test-docs.mjs");
      return result.expanded.length === 1 &&
        result.expanded[0] === "CHANGELOG.md" &&
        result.prompt.startsWith("SCOPE: CHANGELOG.md, ROADMAP.md; src/core/dry-run.ts");
    })());
  check("ST-104.1: без строки SCOPE создаётся новая первая строка",
    expandScopeWithGateTargets("Проверь гейт", "node test-docs.mjs").prompt.startsWith(
      "SCOPE: ROADMAP.md, CHANGELOG.md\nПроверь гейт"));
  check("ST-104.1: full SCOPE не мутируется",
    (() => {
      const prompt = "SCOPE: ROADMAP.md; CHANGELOG.md; src/core/dry-run.ts";
      const result = expandScopeWithGateTargets(prompt, "node test-docs.mjs");
      return result.prompt === prompt && result.expanded.length === 0;
    })());
  check("ST-104.1: read-only задача не расширяется",
    expandScopeWithGateTargets("SCOPE: src/core/dry-run.ts", "node test-docs.mjs", null, { readOnly: true }).prompt ===
      "SCOPE: src/core/dry-run.ts");
  check("ST-115.1: read-only статус не показывает missing для docs",
    (() => {
      const status = qualityGateScopeStatus("SCOPE: src/core/dry-run.ts", "node test-docs.mjs", null, {
        readOnly: true,
      });
      const expanded = expandScopeWithGateTargets("SCOPE: src/core/dry-run.ts", "node test-docs.mjs", null, {
        readOnly: true,
      });
      return status.applicable === false && status.required.length === 0 && status.missing.length === 0 &&
        expanded.status.missing.length === 0 && expanded.expanded.length === 0;
    })());
  check("ST-115.1: ответы schedule_task/run_task_now/истории передают read-only в статус",
    (() => {
      const source = fs.readFileSync(path.resolve(import.meta.dirname, "../../src/index.ts"), "utf8");
      return (source.match(/readOnly: isReadOnlyTaskDefinition\(definition\)/g) ?? []).length === 2;
    })());
  check("ST-104.1: read-only политика инструментов распознаётся до расширения",
    isReadOnlyToolPolicy(undefined, ["write", "edit", "patch", "bash", "shell"]) === true &&
    isReadOnlyToolPolicy(undefined, ["write"]) === false &&
    isReadOnlyToolPolicy(["read", "glob"], undefined) === true &&
    isReadOnlyToolPolicy(["read", "write"], undefined) === false);
  check("ST-104.1: afterScript без docs не расширяет SCOPE (PL-122)",
    expandScopeWithGateTargets("SCOPE: src/core/dry-run.ts", "node test-docs.mjs", afterScriptNoDocs).prompt ===
      "SCOPE: src/core/dry-run.ts");
  check("ST-104.1: упоминание доков вне SCOPE не считается присутствием",
    (() => {
      const prompt = "Goal: обновить ROADMAP.md и CHANGELOG.md\nSCOPE: src/core/dry-run.ts";
      const status = qualityGateScopeStatus(prompt, "node test-docs.mjs");
      const result = expandScopeWithGateTargets(prompt, "node test-docs.mjs");
      return status.present.length === 0 &&
        status.missing.length === 2 &&
        result.expanded.length === 2 &&
        result.prompt.includes("\nSCOPE: ROADMAP.md, CHANGELOG.md, src/core/dry-run.ts");
    })());

  const docsScopeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-scheduler-docs-"));
  await saveTask({
    name: "DocsScopeMissing", schedule: "0 9 * * *",
    prompt: "SCOPE: src/core/dry-run.ts; test-dry-run.mjs",
    qualityGate: "node test-docs.mjs", workingDirectory: docsScopeDir,
  });
  const missingScope = await simulatePipeline("DocsScopeMissing");
  check("PL-117: dry_run предупреждает, когда SCOPE не содержит ROADMAP.md и CHANGELOG.md",
    hasDocsGateWarning(missingScope.warnings) &&
    missingScope.warnings.some((w) => w.includes("ROADMAP.md") && w.includes("CHANGELOG.md")));
  check("PL-117: предупреждение не делает отчёт провальным", missingScope.success === true);

  await saveTask({
    name: "DocsScopeFull", schedule: "0 9 * * *",
    prompt: "SCOPE: ROADMAP.md; CHANGELOG.md; src/core/dry-run.ts; test-dry-run.mjs",
    qualityGate: "node test-docs.mjs", workingDirectory: docsScopeDir,
  });
  const fullScope = await simulatePipeline("DocsScopeFull");
  check("PL-117: при полном SCOPE предупреждения нет", !hasDocsGateWarning(fullScope.warnings));

  // PL-122: read-only зонд с afterScript, чей -Files не содержит docs, больше
  // не получает ложное PL-117 про неполный SCOPE.
  await saveTask({
    name: "DocsReadOnlyProbe", schedule: "0 9 * * *",
    prompt: "SCOPE: src/core/dry-run.ts; test-dry-run.mjs",
    qualityGate: "node test-docs.mjs",
    afterScript: afterScriptNoDocs, workingDirectory: docsScopeDir,
  });
  const readOnlyProbe = await simulatePipeline("DocsReadOnlyProbe");
  check("PL-122: read-only зонд с afterScript без docs — PL-117 в dry_run не выдаётся",
    !hasDocsGateWarning(readOnlyProbe.warnings) && readOnlyProbe.success === true);

  // ST-115.1: read-only задача (политика инструментов без write) с gated
  // test-docs.mjs и без docs в SCOPE не должна получать PL-117 в dry_run.
  await saveTask({
    name: "DocsReadOnlyPolicy", schedule: "0 9 * * *",
    prompt: "SCOPE: src/core/dry-run.ts; test-dry-run.mjs",
    qualityGate: "node test-docs.mjs", allowedTools: ["read", "glob", "grep"],
    workingDirectory: docsScopeDir,
  });
  const readOnlyPolicy = await simulatePipeline("DocsReadOnlyPolicy");
  check("ST-115.1: read-only политика инструментов подавляет PL-117 в dry_run",
    !hasDocsGateWarning(readOnlyPolicy.warnings) && readOnlyPolicy.success === true);

  fs.writeFileSync(path.join(docsScopeDir, "ROADMAP.md"),
    "- [ ] PL-1 - a\n- [ ] PL-1 - b\n- [ ] PL-2 - c\n");
  await saveTask({
    name: "DocsScopeDupIds", schedule: "0 9 * * *",
    prompt: "SCOPE: src/core/dry-run.ts",
    qualityGate: "npm run test:docs", workingDirectory: docsScopeDir,
  });
  const dupIds = await simulatePipeline("DocsScopeDupIds");
  check("PL-117: дубли ID в доступной ROADMAP задачи попадают в предупреждение",
    hasDocsGateWarning(dupIds.warnings) &&
    dupIds.warnings.some((w) => w.includes("дубли ID") && w.includes("PL-1")));

  // PL-122: подавление SCOPE-предупреждения не скрывает дубли ID в ROADMAP.
  await saveTask({
    name: "DocsProbeDupIds", schedule: "0 9 * * *",
    prompt: "SCOPE: src/core/dry-run.ts; test-dry-run.mjs",
    qualityGate: "node test-docs.mjs",
    afterScript: afterScriptNoDocs, workingDirectory: docsScopeDir,
  });
  const probeDupIds = await simulatePipeline("DocsProbeDupIds");
  check("PL-122: дубли ID сообщаются и при afterScript без docs",
    hasDocsGateWarning(probeDupIds.warnings) &&
    probeDupIds.warnings.some((w) => w.includes("дубли ID") && w.includes("PL-1")));

  // 19. T-7.1/T-7.2: preflight рисков пропуска и рекомендация модели.
  const sharedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "ws-scheduler-preflight-"));
  await saveTask({ name: "T7-Routine", schedule: "0 9 * * *", prompt: "Собери отчёт о статусе задач", workingDirectory: sharedCwd, dependsOn: ["T7-Complex"] });
  await saveTask({ name: "T7-Complex", schedule: "0 9 * * *", prompt: "Проведи аудит безопасности и рефакторинг ядра", workingDirectory: sharedCwd });
  const routineReport = await simulatePipeline("T7-Routine");
  check("T-7.1: общий checkout без worktree даёт preflight-предупреждение о lock-skip",
    routineReport.warnings.some((w) => w.includes("T-7.1:") && w.includes("T7-Complex")));
  check("T-7.1: рекомендация модели добавлена в каждую задачу отчёта",
    routineReport.tasks.every((task) => task.modelRecommendation && typeof task.modelRecommendation.tier === "string"));
  check("T-7.2: рутина получает free-модель, сложная — дорогую",
    recommendModelForTask("Собери отчёт").model === "opencode/hy4-flash-free" &&
    recommendModelForTask("Сделай аудит безопасности и рефакторинг").model === "anthropic/claude-3-5-sonnet");
  check("T-7.2: явная модель пользователя не подменяется",
    recommendModelForTask("Аудит", "opencode/hy4-flash-free").recommended === false &&
    recommendModelForTask("Аудит", "opencode/hy4-flash-free").currentModel === "opencode/hy4-flash-free");
  check("ST-65.6: локальная 0 USD-модель не меняется на платную с ценой «неизвестна»",
    (() => {
      const advice = recommendModelForTask("Проведи аудит безопасности", "ollama/qwen3-light:latest");
      return advice.model === "ollama/qwen3-light:latest" &&
        advice.recommended === false && advice.tier === "complex" &&
        advice.reason.includes("ST-65.6") && advice.reason.includes("0 USD") &&
        !advice.reason.includes("цена неизвестна");
    })());
  check("ST-98.1 (а): ST-65.6 честно называет облачную free-модель, а не локальную",
    (() => {
      const local = recommendModelForTask("Проведи аудит безопасности", "ollama/qwen3-light:latest");
      const cloud = recommendModelForTask("Проведи аудит безопасности", "opencode/hy4-flash-free");
      return local.reason.includes("локальная модель (0 USD)") &&
        cloud.reason.includes("ST-65.6") &&
        cloud.reason.includes("бесплатная модель провайдера (0 USD)") &&
        !cloud.reason.includes("локальная");
    })());
  check("T-7.1: worktree и уникальные cwd не дают ложного предупреждения",
    preflightSkipRiskWarnings([
      { name: "A", worktree: true, workingDirectory: sharedCwd },
      { name: "B", workingDirectory: path.join(sharedCwd, "b") },
    ]).length === 0);
  check("ST-65.40: предупреждение только для локальной модели с непустым answerExpect",
    (() => {
      const weak = weakLocalModelAnswerWarning("ollama/qwen3-light:latest", ["FINDING:"]);
      return typeof weak === "string" && weak.includes("ST-65.40:") &&
        weak.includes("answerExpect") && weak.includes("FINDING: 1..N") &&
        weak.includes("VERDICT: PASS|FAIL|PARTIAL") && weak.includes("READ: <paths>") &&
        weakLocalModelAnswerWarning("opencode/hy4-flash-free", ["FINDING:"]) === null &&
        weakLocalModelAnswerWarning("ollama/qwen3-light:latest", []) === null &&
        weakLocalModelAnswerWarning("ollama/qwen3-light:latest", ["  "]) === null &&
        weakLocalModelAnswerWarning(null, ["FINDING:"]) === null;
    })());
  await saveTask({
    name: "ST65-40-Weak",
    schedule: "0 9 * * *",
    prompt: "read-only probe: верни FINDING:",
    model: "ollama/qwen3-light:latest",
    answerExpect: ["FINDING:"],
    workingDirectory: sharedCwd,
  });
  const weakReport = await simulatePipeline("ST65-40-Weak");
  check("ST-65.40: dry_run показывает риск partial для локальной модели с answerExpect",
    weakReport.warnings.some((w) => w.includes("ST-65.40:") && w.includes("answerExpect")));

  // ST-65.41: та же локальная модель без гейта — мета-ответ станет success.
  check("ST-65.41: предупреждение только для локальной модели без гейта и answerExpect",
    weakLocalModelMissingGateWarning("ollama/qwen3-light:latest", [], null)?.includes("ST-65.41:") === true &&
    weakLocalModelMissingGateWarning("ollama/qwen3-light:latest", ["FINDING:"], null) === null &&
    weakLocalModelMissingGateWarning("ollama/qwen3-light:latest", [], "npm run build") === null &&
    weakLocalModelMissingGateWarning("opencode/hy4-flash-free", [], null) === null);
  await saveTask({
    name: "ST65-41-NoGate",
    schedule: "0 9 * * *",
    prompt: "read-only probe: посчитай файлы и верни FINDING:",
    model: "ollama/qwen3-light:latest",
    workingDirectory: sharedCwd,
  });
  const noGateReport = await simulatePipeline("ST65-41-NoGate");
  check("ST-65.41: dry_run предупреждает, что мета-ответ без гейта станет success",
    noGateReport.warnings.some((w) => w.includes("ST-65.41:") &&
      w.includes("qualityGate") && w.includes("success")));

  // ST-65.44 + ST-96.2: русский structured output. Раньше любая русская
  // структурированная проверка уходила на Qwen3-4B; теперь форма задачи и
  // факты прогонов важнее длины/ключевых слов.
  const ruPrompt = "Разбери §3 ROADMAP-STRATEGY и верни FINDING: и VERDICT: на русском";
  const longRuPrompt = `${ruPrompt} ${"подробный контекст проверки ".repeat(60)}`;
  const lightModel = "ollama/qwen3-light:latest";
  check("ST-65.44: русский structured prompt распознаётся",
    isRussianStructuredPrompt(ruPrompt) === true &&
    isRussianStructuredPrompt("Configure the MCP server") === false);
  check("ST-96.2: форма задачи различает тривиальную и нетривиальную проверку",
    (() => {
      const trivial = classifyTaskShape(ruPrompt, { answerExpect: ["FINDING:", "VERDICT:"] });
      const large = classifyTaskShape(longRuPrompt, { allowedTools: ["read"] });
      return trivial.taskSize === "trivial" && trivial.taskKind === "structured-check" &&
        large.taskSize === "large" && large.taskKind === "structured-check";
    })());
  check("ST-96.2: тривиальная structured-проверка не повышается до Qwen3-4B (явная модель)",
    (() => {
      const advice = recommendModelForTask(ruPrompt, lightModel);
      return advice.model === lightModel && advice.recommended === false &&
        advice.reason.includes("ST-96.2") && !advice.reason.includes(RUSSIAN_STRUCTURED_MODEL + ",");
    })());
  check("ST-96.2: без явной модели тривиальная structured-проверка получает free-модель",
    (() => {
      const advice = recommendModelForTask(ruPrompt, null);
      return advice.model === "opencode/hy4-flash-free" && advice.recommended === true &&
        advice.basis === "task-shape" && !advice.reason.includes(`Рекомендуем ${RUSSIAN_STRUCTURED_MODEL}`);
    })());
  check("ST-96.2: нетривиальный русский structured output по-прежнему идёт на Qwen3-4B",
    (() => {
      const advice = recommendModelForTask(longRuPrompt, null);
      return advice.model === RUSSIAN_STRUCTURED_MODEL && advice.recommended === true &&
        advice.basis === "prompt-heuristic";
    })());
  check("ST-65.44: явная сильная модель не подменяется и на нетривиальном промпте",
    recommendModelForTask(longRuPrompt, "anthropic/claude-3-5-sonnet").model ===
      "anthropic/claude-3-5-sonnet");
  check("ST-96.2: успешный прогон задачи важнее эвристики «аудит/сложность»",
    (() => {
      const advice = recommendModelForTask("Проведи аудит безопасности и обнови миграцию", null, {
        taskHistory: [{ status: "success", model: lightModel, durationMs: 26000, tokens: 164 }],
      });
      return advice.model === lightModel && advice.basis === "task-history" &&
        advice.evidence?.successes === 1 && advice.evidence?.avgTokens === 164;
    })());
  check("ST-96.2: глобальная история с успешной локальной моделью рекомендует её для тривиальной проверки",
    (() => {
      const advice = recommendModelForTask(ruPrompt, null, {
        globalHistory: [
          { status: "success", model: lightModel, durationMs: 26000, tokens: 164 },
          { status: "partial", model: RUSSIAN_STRUCTURED_MODEL, durationMs: 182000, tokens: 0 },
        ],
      });
      return advice.model === lightModel && advice.basis === "model-history" &&
        advice.evidence?.successes === 1;
    })());
  check("ST-96.2: при преобладании провалов локальная модель не рекомендуется",
    recommendModelForTask(ruPrompt, null, {
      globalHistory: [
        { status: "error", model: lightModel },
        { status: "partial", model: lightModel },
      ],
    }).basis === "task-shape");
  check("ST-96.2: предупреждение ST-65.44 подавлено для тривиальной проверки и успешной истории",
    weakLocalModelRussianWarning(lightModel, ruPrompt) === null &&
    weakLocalModelRussianWarning(lightModel, longRuPrompt, {
      taskHistory: [{ status: "success", model: lightModel }],
    }) === null &&
    weakLocalModelRussianWarning(lightModel, longRuPrompt)?.includes(RUSSIAN_STRUCTURED_MODEL) === true);
  check("ST-96.2: явная модель применена как есть через applyModelRecommendation",
    (() => {
      const applied = applyModelRecommendation(ruPrompt, lightModel, true);
      return applied.model === lightModel && applied.autoSelected === false && applied.warning === null;
    })());
  await saveTask({
    name: "ST65-44-RU-STRUCTURED",
    schedule: "0 9 * * *",
    prompt: ruPrompt,
    model: lightModel,
    answerExpect: ["FINDING:", "VERDICT:"],
    workingDirectory: sharedCwd,
  });
  recordRun("ST65-44-RU-STRUCTURED", "success", new Date(base).toISOString(), 26000,
    null, undefined, 164, 0, lightModel);
  const ruReport = await simulatePipeline("ST65-44-RU-STRUCTURED");
  const ruAdvice = ruReport.tasks.find((item) => item.name === "ST65-44-RU-STRUCTURED")
    ?.modelRecommendation;
  check("ST-96.2: dry_run рекомендует проверенную лёгкую модель и не предупреждает ST-65.44",
    ruAdvice?.model === lightModel && ruAdvice?.basis === "task-history" &&
    ruReport.warnings.some((w) => w.includes("ST65-44-RU-STRUCTURED") && w.includes("ST-65.44:")) === false);
  // История зонда нужна только этому чеку: последующие PL-123/PL-148 считают
  // среднее по всей глобальной истории и не должны видеть наш 26-секундный прогон.
  getDb().exec("DELETE FROM history WHERE task_name = 'ST65-44-RU-STRUCTURED'");

  // ST-96.6: оценка и подсказка модели опираются на успешный прогон конкретной
  // задачи. Если прогоны были на разных моделях, берём только текущую модель,
  // иначе локальный 26-секундный прогон размывается облачным и задача снова
  // выглядит «сложной».
  const heavyModel = "anthropic/claude-3-5-sonnet";
  await saveTask({
    name: "ST96-6-Model", schedule: "0 9 * * *", prompt: ruPrompt,
    model: lightModel, answerExpect: ["FINDING:", "VERDICT:"],
  });
  recordRun("ST96-6-Model", "success", new Date(base).toISOString(), 26000,
    null, undefined, 164, 0, lightModel);
  recordRun("ST96-6-Model", "success", new Date(base - 1000).toISOString(), 120000,
    null, undefined, 900, 0.003, heavyModel);
  const st966Report = await simulatePipeline("ST96-6-Model");
  const st966Item = st966Report.tasks.find((task) => task.name === "ST96-6-Model");
  check("ST-96.6: оценка по успешному прогону задачи на её модели (26 с / 164)",
    st966Item.estimatedDurationSec === 26 && st966Item.estimatedTokens === 164);
  check("ST-96.6: смешанные модели не усредняются, источник назван",
    st966Report.warnings.some((w) =>
      w.includes("[ST96-6-Model] ST-96.6:") &&
      w.includes(lightModel) && w.includes("не усредняются")));

  await saveTask({
    name: "ST96-6-Fallback", schedule: "0 9 * * *", prompt: "x", model: lightModel,
  });
  recordRun("ST96-6-Fallback", "success", new Date(base).toISOString(), 120000,
    null, undefined, 900, 0.003, heavyModel);
  const st966Fallback = await simulatePipeline("ST96-6-Fallback");
  const st966FallbackItem = st966Fallback.tasks.find((task) => task.name === "ST96-6-Fallback");
  check("ST-96.6: без прогонов на текущей модели — история задачи, не глобальная",
    st966FallbackItem.estimatedDurationSec === 120 &&
      st966FallbackItem.estimatedTokens === 900);
  check("ST-96.6: фолбэк на другую модель задачи явно назван",
    st966Fallback.warnings.some((w) =>
      w.includes("[ST96-6-Fallback] ST-96.6:") &&
      w.includes(`нет успешных прогонов на "${lightModel}"`)));
  getDb().exec(
    "DELETE FROM history WHERE task_name IN ('ST96-6-Model', 'ST96-6-Fallback')",
  );

  // B-2: actionable model routing — чистая функция применения рекомендации.
  const explicitModel = "opencode/hy4-flash-free";
  check("B-2.2: явная модель не переопределяется и не даёт предупреждение",
    (() => {
      const noFlag = applyModelRecommendation("Проведи аудит безопасности", explicitModel, false);
      const withFlag = applyModelRecommendation("Собери отчёт", explicitModel, true);
      return noFlag.model === explicitModel && noFlag.autoSelected === false &&
        noFlag.warning === null && withFlag.model === explicitModel &&
        withFlag.autoSelected === false && withFlag.warning === null;
    })());
  check("B-2.1: без явной модели warning содержит рекомендацию и подсказку",
    (() => {
      const advice = applyModelRecommendation("Проведи аудит безопасности", null, false);
      return advice.model === null && advice.autoSelected === false &&
        typeof advice.warning === "string" && advice.warning.includes("B-2.1:") &&
        advice.warning.includes("anthropic/claude-3-5-sonnet") &&
        advice.warning.includes("autoSelectModel");
    })());
  check("B-2.1: автоселект работает только при явном флаге",
    (() => {
      const complex = applyModelRecommendation("Проведи аудит безопасности", null, true);
      const routine = applyModelRecommendation("Собери отчёт", null, true);
      return complex.model === "anthropic/claude-3-5-sonnet" &&
        complex.autoSelected === true && complex.warning === null &&
        routine.model === "opencode/hy4-flash-free" && routine.autoSelected === true &&
        routine.warning === null;
    })());
  check("B-2.2: dry_run-совет по-прежнему рекомендует автоподбор",
    (() => {
      const advice = recommendModelForTask("Проведи аудит безопасности", null);
      return advice.recommended === true &&
        advice.model === "anthropic/claude-3-5-sonnet";
    })());

  // ST-53.5: рекомендация B-2.1 сверяется с реально доступными моделями.
  const availableSt53 = ["opencode/hy4-flash-free", "deepseek/deepseek-chat"];
  check("ST-53.5: warning не советует недоступную модель и предлагает запасную",
    (() => {
      const advice = applyModelRecommendation("Проведи аудит безопасности", null, false, availableSt53);
      return advice.model === null && advice.autoSelected === false &&
        typeof advice.warning === "string" &&
        !advice.warning.includes("Рекомендация: anthropic/claude-3-5-sonnet") &&
        advice.warning.includes("ST-53.5:") &&
        advice.warning.includes("opencode/hy4-flash-free") &&
        advice.warning.includes("autoSelectModel");
    })());
  check("ST-53.5: доступная сложная модель рекомендуется как есть",
    (() => {
      const advice = applyModelRecommendation(
        "Проведи аудит безопасности", null, false,
        ["anthropic/claude-3-5-sonnet", "opencode/hy4-flash-free"],
      );
      return advice.warning.includes("Рекомендация: anthropic/claude-3-5-sonnet") &&
        !advice.warning.includes("ST-53.5:");
    })());
  check("ST-53.5: автоселект берёт реально доступную запасную модель",
    (() => {
      const advice = applyModelRecommendation("Проведи аудит безопасности", null, true, availableSt53);
      return advice.model === "opencode/hy4-flash-free" &&
        advice.autoSelected === true && advice.warning === null;
    })());
  check("ST-53.5: пустой список доступных — fail-open (старое поведение)",
    (() => {
      const advice = applyModelRecommendation("Проведи аудит безопасности", null, false, []);
      return advice.warning.includes("Рекомендация: anthropic/claude-3-5-sonnet") &&
        !advice.warning.includes("ST-53.5:");
    })());
  check("ST-53.5: явная модель не переопределяется доступными моделями",
    (() => {
      const advice = applyModelRecommendation(
        "Проведи аудит", "custom/model-x", true, availableSt53,
      );
      return advice.model === "custom/model-x" &&
        advice.autoSelected === false && advice.warning === null;
    })());
  check("ST-53.5: dry_run-отчёт заменяет недоступную модель на доступную",
    (() => {
      const advice = recommendModelForTaskWithAvailability(
        "Проведи аудит безопасности", null, availableSt53,
      );
      return advice.model === "opencode/hy4-flash-free" &&
        advice.reason.includes("ST-53.5:") &&
        !advice.reason.includes("Рекомендация");
    })());
  check("ST-53.5: пустой список доступных в dry_run — fail-open",
    (() => {
      const advice = recommendModelForTaskWithAvailability(
        "Проведи аудит безопасности", null, [],
      );
      return advice.model === "anthropic/claude-3-5-sonnet" &&
        !advice.reason.includes("ST-53.5:");
    })());

  // 20. PL-123: детерминированные регрессии фолбэка оценки.
  // (а) задача без прогонов, но глобальная история непуста (2 успешных Lint
  //     по 10 с / 1000 токенов) -> не-null оценки и пометка источника.
  await saveTask({ name: "PL-123-Global", schedule: "0 9 * * *", prompt: "x" });
  const globalFallback = await simulatePipeline("PL-123-Global");
  const globalItem = globalFallback.tasks.find((t) => t.name === "PL-123-Global");
  check("PL-123 (а): не-null оценки из глобальной истории",
    globalItem.estimatedDurationSec === 10 &&
    globalItem.estimatedTokens === 1000 &&
    Math.abs(globalItem.estimatedCostUsd - 0.003) < 1e-9);
  check("PL-123 (а): пометка источника в выводе dry_run",
    globalFallback.warnings.some((w) => w.includes("PL-123:") && w.includes("глобальной истории")));
  check("PL-123 (а): старое noHistory-предупреждение больше не выдаётся",
    !globalFallback.warnings.some((w) => w.includes(t("dryRun.noHistory"))));

  // 21. PL-148: модель определяет стоимость — локальная/free-модель не должна
  //     наследовать цену чужих платных прогонов из глобальной истории.
  check("PL-148: локальный провайдер и free-модель — нулевая цена, платная — нет",
    isZeroCostModel("ollama/qwen3-light:latest") &&
      isZeroCostModel("opencode/hy4-flash-free") &&
      !isZeroCostModel("anthropic/claude-3-5-sonnet"));
  await saveTask({
    name: "PL-148-Local", schedule: "0 9 * * *", prompt: "x",
    model: "ollama/qwen3-light:latest",
  });
  const localFallback = await simulatePipeline("PL-148-Local");
  const localItem = localFallback.tasks.find((task) => task.name === "PL-148-Local");
  check("PL-148 (а): стоимость локальной модели = 0 USD",
    localItem.estimatedCostUsd === 0);
  check("PL-148 (б): длительность и токены сохранены",
    localItem.estimatedDurationSec === 10 && localItem.estimatedTokens === 1000);
  check("PL-148 (в): PL-123 о глобальной истории сохранён",
    localFallback.warnings.some((w) => w.includes("[PL-148-Local] PL-123:")));
  check("PL-148 (г): объяснение нулевой стоимости в предупреждении",
    localFallback.warnings.some((w) =>
      w.includes("[PL-148-Local] PL-148:") && w.includes("0 USD")));
  recordRun("PL-148-Local", "success", new Date(base).toISOString(), 10000, 0, undefined, 1000);
  const localOwn = await simulatePipeline("PL-148-Local");
  check("PL-148 (д): своя история локальной модели тоже даёт 0 USD",
    localOwn.tasks.find((task) => task.name === "PL-148-Local")?.estimatedCostUsd === 0);

  // ST-98.1: три причины нулевой стоимости различаются и в тексте, и в коде.
  check("ST-98.1 (б): причина local/free/paid различается",
    zeroCostReason("ollama/qwen3-light:latest") === "local" &&
      zeroCostReason("opencode/hy4-flash-free") === "free" &&
      zeroCostReason("anthropic/claude-3-5-sonnet") === null &&
      zeroCostPhrase("ollama/qwen3-light:latest") === "локальная модель (0 USD)" &&
      zeroCostPhrase("opencode/hy4-flash-free") === "бесплатная модель провайдера (0 USD)" &&
      zeroCostPhrase("anthropic/claude-3-5-sonnet") === null);
  const st98CatalogFile = path.join(tempRoot, "st98-models.json");
  fs.writeFileSync(st98CatalogFile, JSON.stringify({
    fixture: { models: { "zero-cost": { cost: { input: 0, output: 0 } } } },
  }));
  const st98PreviousCatalog = process.env.OPENCODE_SCHEDULER_MODELS_CACHE;
  process.env.OPENCODE_SCHEDULER_MODELS_CACHE = st98CatalogFile;
  try {
    check("ST-98.1 (в): нулевая цена каталога — отдельная причина и формулировка",
      zeroCostReason("fixture/zero-cost") === "catalog" &&
        zeroCostPhrase("fixture/zero-cost") === "модель с нулевой ценой в каталоге (0 USD)");
  } finally {
    if (st98PreviousCatalog === undefined) delete process.env.OPENCODE_SCHEDULER_MODELS_CACHE;
    else process.env.OPENCODE_SCHEDULER_MODELS_CACHE = st98PreviousCatalog;
  }
  await saveTask({
    name: "ST98-Free", schedule: "0 9 * * *", prompt: "x",
    model: "opencode/hy4-flash-free",
  });
  const freeFallback = await simulatePipeline("ST98-Free");
  check("ST-98.1 (г): PL-148 для облачной free-модели не называет её локальной",
    freeFallback.tasks.find((task) => task.name === "ST98-Free")?.estimatedCostUsd === 0 &&
      freeFallback.warnings.some((w) =>
        w.includes("[ST98-Free] PL-148:") &&
        w.includes("бесплатная модель провайдера (0 USD)") &&
        !w.includes("локальная модель")));

  // (б) пустая глобальная история -> старое поведение сохранено: null + noHistory.
  //     Чистим историю в конце прогона, чтобы не задеть предыдущие проверки.
  getDb().exec("DELETE FROM history");
  await saveTask({ name: "PL-123-Empty", schedule: "0 9 * * *", prompt: "x" });
  const emptyFallback = await simulatePipeline("PL-123-Empty");
  const emptyItem = emptyFallback.tasks.find((t) => t.name === "PL-123-Empty");
  check("PL-123 (б): пустая глобальная история -> null оценки",
    emptyItem.estimatedDurationSec == null &&
    emptyItem.estimatedTokens == null &&
    emptyItem.estimatedCostUsd == null);
  check("PL-123 (б): пустая глобальная история -> noHistory",
    emptyFallback.warnings.includes(`[PL-123-Empty] ${t("dryRun.noHistory")}`));
  check("PL-123 (б): пометки глобального фолбэка нет",
    !emptyFallback.warnings.some((w) => w.includes("PL-123:")));

  // ST-99.2: определение из ОС с пустым prompt (V009-PLUGIN-1) получало валидный
  // `opencode run --auto ""` и оценки по глобальной истории. История success
  // намеренно не пуста — проверяем, что фолбэк больше не срабатывает.
  recordRun("ST99-Success", "success", new Date(Date.now() - 5000).toISOString(), 5000, null, undefined, 1000);
  await saveTask({ name: "EmptyPrompt", schedule: "", prompt: "" });
  await saveTask({ name: "BlankPrompt", schedule: "", prompt: "   \n\t" });
  const emptyPromptReport = await simulatePipeline("EmptyPrompt");
  const emptyPromptItem = emptyPromptReport.tasks.find((task) => task.name === "EmptyPrompt");
  check("ST-99.2: пустой prompt делает отчёт неуспешным", emptyPromptReport.success === false);
  check("ST-99.2: задача помечена invalid с причиной",
    emptyPromptItem?.invalid === true &&
    typeof emptyPromptItem.invalidReason === "string" &&
    emptyPromptItem.invalidReason.includes("ST-99.2"));
  check("ST-99.2: предупреждение с префиксом задачи",
    emptyPromptReport.warnings.some((w) => w.startsWith("[EmptyPrompt] ") && w.includes("ST-99.2")));
  check("ST-99.2: команда запуска не предлагается", emptyPromptItem?.command === "");
  check("ST-99.2: оценки задачи обнулены, несмотря на глобальную историю",
    emptyPromptItem?.estimatedDurationSec == null &&
    emptyPromptItem?.estimatedCostUsd == null &&
    emptyPromptItem?.estimatedTokens == null);
  check("ST-99.2: итоговые оценки обнулены",
    emptyPromptReport.totals.estimatedDurationSec == null &&
    emptyPromptReport.totals.estimatedCostUsd == null &&
    emptyPromptReport.totals.estimatedTokens == null);
  check("ST-99.2: нет PL-123-фолбэка для пустого prompt",
    !emptyPromptReport.warnings.some((w) => w.includes("PL-123:")));
  const blankPromptReport = await simulatePipeline("BlankPrompt");
  check("ST-99.2: пробельный prompt тоже невалиден",
    blankPromptReport.success === false && blankPromptReport.tasks[0]?.invalid === true);
  check("ST-99.2: isEmptyPromptInvalid — чистая функция",
    isEmptyPromptInvalid("") === true &&
    isEmptyPromptInvalid("  \n ") === true &&
    isEmptyPromptInvalid(null) === true &&
    isEmptyPromptInvalid(undefined) === true &&
    isEmptyPromptInvalid("x") === false);

  // ST-85.1: регрессия на неблокируемость event loop серверных путей.
  {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const serverSources = ["src/index.ts", "src/core/dry-run.ts", "src/core/scheduler/run-now.ts"];
    for (const rel of serverSources) {
      const source = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      check(`ST-85.1: ${rel} без spawnSync/execFileSync`,
        !/\b(?:spawnSync|execFileSync)\s*\(/.test(source));
    }
    check("ST-85.1: асинхронные обёртки экспортированы",
      typeof execFileText === "function" && typeof spawnWait === "function");
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 25);
    const started = Date.now();
    const output = await execFileText(
      process.execPath, ["-e", "setTimeout(() => process.stdout.write('done'), 400)"], { timeout: 5000 });
    clearInterval(timer);
    check("ST-85.1: event loop тикает, пока ждёт дочерний процесс",
      ticks >= 3 && output.trim() === "done" && Date.now() - started >= 350);
    const code = await spawnWait(process.execPath, ["-e", "process.exit(7)"], { timeout: 5000 });
    check("ST-85.1: spawnWait возвращает код возврата", code === 7);
  }
  // ST-108.1: dry_run предупреждает, что явному docker/ssh/optOut-раннеру
  // нужна модель или autoSelectModel:true, — иначе запуск всё равно упадёт.
  await saveTask({
    name: "ST1081-RunnerModel",
    schedule: "0 9 * * *",
    prompt: "проверка dry_run для явного runner",
    runner: { kind: "docker", image: "alpine:3" },
  });
  const runnerModelReport = await simulatePipeline("ST1081-RunnerModel");
  check(
    "ST-108.1: dry_run предупреждает о явном runner без модели",
    runnerModelReport.warnings.some(
      (w) => w.includes("ST-108.1") && w.includes("autoSelectModel"),
    ),
    JSON.stringify(runnerModelReport.warnings),
  );
  await saveTask({
    name: "ST1081-RunnerModelOk",
    schedule: "0 9 * * *",
    prompt: "проверка dry_run для явного runner с моделью",
    model: "opencode/hy4-flash-free",
    runner: { kind: "docker", image: "alpine:3" },
  });
  const runnerModelOkReport = await simulatePipeline("ST1081-RunnerModelOk");
  check(
    "ST-108.1: с моделью предупреждения нет",
    !runnerModelOkReport.warnings.some((w) => w.includes("ST-108.1")),
    JSON.stringify(runnerModelOkReport.warnings),
  );
  // ST-129.2: dry_run показывает расчёт ctx и предупреждает до запуска.
  await saveTask({
    name: "ST1292-CtxOverflow",
    schedule: "0 9 * * *",
    prompt: "x".repeat(60000),
    model: "ollama/mimo-v2.6:9b",
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith("/api/show")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ parameters: "num_ctx 8192", model_info: { "qwen35.context_length": 262144 } }),
      };
    }
    if (target.endsWith("/api/ps")) {
      return { ok: true, status: 200, json: async () => ({ models: [] }) };
    }
    return realFetch(url);
  };
  try {
    const ctxReport = await simulatePipeline("ST1292-CtxOverflow");
    check(
      "ST-129.2: dry_run показывает расчёт ctx_overflow",
      ctxReport.warnings.some((w) => w.includes("ST-129.2: ctx_overflow") && w.includes("num_ctx=8192")),
    );
    // CR-12: причина отказа — на уровне отчёта, не только в tasks[0].invalidReason.
    check(
      "CR-12: simulatePipeline пробрасывает invalidReason в report.error",
      ctxReport.success === false &&
        typeof ctxReport.error === "string" &&
        ctxReport.error === ctxReport.tasks.find((t) => t.invalid)?.invalidReason,
    );
    const all12 = JSON.parse((await createToolHandlers({}).dry_run({ all: true })).content);
    const rep12 = all12.reports?.find((r) => r.taskName === "ST1292-CtxOverflow");
    check(
      "CR-12: dry_run{all:true} пробрасывает error на уровень отчёта",
      rep12?.success === false &&
        typeof rep12.error === "string" &&
        rep12.error === rep12.tasks.find((t) => t.invalid)?.invalidReason,
    );
    const ok12 = all12.reports?.find((r) => r.success === true);
    check("CR-12: успешный отчёт без error", ok12 !== undefined && ok12.error === undefined);
  } finally {
    globalThis.fetch = realFetch;
  }

  // ST-130.1: матрица dry_run × live для 1.7B и mimo × triage/read-only/patch.
  // Оба пути обязаны выдавать один вердикт: refusal/cap-warning в dry_run
  // и блокировка в live.
  const small = "ollama/hf.co/Qwen/Qwen3-1.7B-GGUF:Q8_0";
  const mimo = "ollama/mimo-v2.6:9b";
  const matrixCases = [
    { id: "W2C17-PATCH", model: small, allowedTools: undefined, taskClass: "patch" },
    { id: "W2C17-READ", model: small, allowedTools: ["read"], taskClass: "read-only" },
    { id: "W2C17-TRIAGE", model: small, allowedTools: undefined, taskClass: "triage" },
    { id: "W2CMIMO-PATCH", model: mimo, allowedTools: undefined, taskClass: "patch" },
    { id: "W2CMIMO-READ", model: mimo, allowedTools: ["read"], taskClass: "read-only" },
    { id: "W2CMIMO-TRIAGE", model: mimo, allowedTools: undefined, taskClass: "triage" },
  ];
  const probeFetch = async (url) => ({
    ok: true,
    status: 200,
    json: async () => ({ parameters: "num_ctx 8192", model_info: { "qwen35.context_length": 40960 } }),
  });
  const realFetch2 = globalThis.fetch;
  globalThis.fetch = probeFetch;
  try {
    for (const row of matrixCases) {
      await saveTask({
        name: row.id,
        schedule: "0 9 * * *",
        prompt: "Короткий зонд консистентности вердикта",
        model: row.model,
        ...(row.allowedTools ? { allowedTools: row.allowedTools } : {}),
      });
      // triage не выводится из allowedTools: для него сравниваем общую функцию
      // вердикта dry_run, которую simulatePipeline вызывает с вычисленным классом.
      const dryVerdict = await resolveDryRunLocalVerdict({
        model: row.model,
        prompt: "Короткий зонд консистентности вердикта",
        taskClass: row.taskClass,
      });
      const dry =
        row.taskClass === "triage" ? null : await simulatePipeline(row.id);
      const dryTask = dry?.tasks.find((item) => item.name === row.id);
      const live = await prepareBudgetedLocalPrompt({
        taskName: row.id,
        prompt: "Короткий зонд консистентности вердикта",
        model: row.model,
        allowedTools: row.allowedTools,
        taskClass: row.taskClass,
        env: process.env,
      });
      // QA-HYB-15: simulatePipeline не получает явного класса задачи — он
      // выводится из allowedTools и снижается под профиль до preflight.
      // Поэтому паритет dry_run×live сверяем с live без taskClass; явный
      // класс по-прежнему сверяет следующий check (dryVerdict × live).
      const liveInferred = await prepareBudgetedLocalPrompt({
        taskName: row.id,
        prompt: "Короткий зонд консистентности вердикта",
        model: row.model,
        allowedTools: row.allowedTools,
        env: process.env,
      });
      const dryReason = dry ? dryTask?.invalidReason ?? null : dryVerdict.blockReason;
      check(
        `ST-130.1: ${row.id} dry_run/live один вердикт`,
        !!dryReason === !!liveInferred.blocked &&
          (!liveInferred.blocked || dryReason === liveInferred.blocked),
      );
      check(
        `ST-130.1: ${row.id} класс ${row.taskClass} — тот же reason`,
        !!dryVerdict.blockReason === !!live.blocked &&
          (!live.blocked || dryVerdict.blockReason === live.blocked),
      );
      if (row.model === small && row.taskClass !== "triage") {
        check(`ST-130.1: ${row.id} refusal ST-129.10`, !!live.blocked?.includes("ST-129.10"), live.blocked ?? "");
      }
    }
    // TI-1: явный taskClass из определения не выводится заново и не капится:
    // triage при write-инструментах остаётся triage, а build на
    // неподдерживающем профиле получает честный отказ ST-129.10.
    await saveTask({
      name: "TI1-ExplicitTriage",
      schedule: "0 9 * * *",
      prompt: "Короткий зонд TI-1",
      model: mimo,
      allowedTools: ["read", "write"],
      taskClass: "triage",
    });
    const ti1Dry = await simulatePipeline("TI1-ExplicitTriage");
    const ti1Task = ti1Dry?.tasks.find((item) => item.name === "TI1-ExplicitTriage");
    check(
      "TI-1: явный taskClass triage не выводится из tools и не капится",
      ti1Task?.toolPolicy?.taskClass === "triage" &&
        ti1Task?.toolPolicy?.requestedTaskClass === "triage" &&
        ti1Task?.toolPolicy?.capped === false &&
        ti1Task?.toolPolicy?.preset === "triage",
      JSON.stringify(ti1Task?.toolPolicy ?? null),
    );
    await saveTask({
      name: "TI1-ExplicitBuild",
      schedule: "0 9 * * *",
      prompt: "Короткий зонд TI-1",
      model: small,
      allowedTools: ["read"],
      taskClass: "build",
    });
    const ti1BuildDry = await simulatePipeline("TI1-ExplicitBuild");
    const ti1BuildTask = ti1BuildDry?.tasks.find((item) => item.name === "TI1-ExplicitBuild");
    check(
      "TI-1: явный build на неподдерживающем профиле — отказ ST-129.10, не runnable downgrade",
      ti1BuildTask?.invalid === true &&
        (ti1BuildTask?.invalidReason ?? "").includes("ST-129.10") &&
        ti1BuildTask?.toolPolicy?.requestedTaskClass === "build" &&
        ti1BuildTask?.toolPolicy?.taskClass === "build" &&
        ti1BuildTask?.toolPolicy?.capped === false &&
        (ti1BuildTask?.toolPolicy?.reason ?? "").includes("ST-129.10"),
      JSON.stringify({
        invalid: ti1BuildTask?.invalid ?? null,
        invalidReason: ti1BuildTask?.invalidReason ?? null,
        toolPolicy: ti1BuildTask?.toolPolicy ?? null,
      }),
    );
    // QA-HYB-15: без явного taskClass класс выводится из allowedTools и
    // снижается под профиль ДО preflight в обоих путях (dry_run и live).
    // Отдельный stub с большим ctx: матричный probeFetch (num_ctx 8192)
    // иначе даёт легитимный ctx_overflow поверх cap на triage.
    const bigCtxFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        parameters: "num_ctx 65536",
        model_info: { "qwen35.context_length": 262144 },
      }),
    });
    globalThis.fetch = bigCtxFetch;
    try {
      const inferredDry = await resolveDryRunLocalVerdict({
        model: small,
        prompt: "Короткий зонд консистентности вердикта",
        allowedTools: ["read"],
      });
      check(
        "QA-HYB-15: inferred read-only на 1.7B в dry_run снижен до triage без блокировки",
        inferredDry.taskClass === "triage" && inferredDry.blockReason === null,
      );
      const inferredLive = await prepareBudgetedLocalPrompt({
        taskName: "W2C17-READ",
        prompt: "Короткий зонд консистентности вердикта",
        model: small,
        allowedTools: ["read"],
        env: process.env,
      });
      check(
        "QA-HYB-15: inferred read-only на 1.7B в live preflight не блокируется",
        inferredLive.blocked === undefined,
      );
    } finally {
      globalThis.fetch = probeFetch;
    }
  } finally {
    globalThis.fetch = realFetch2;
  }
} finally {
  closeDb();
}

// ST-114.5/ST-128.3: чистые контракты (без БД).
check(
  "ST-114.5: lint:strict один удовлетворяет PL-66",
  qualityGateLintWarning("npm run lint:strict", ["src/core/dry-run.ts"]) === null);
check(
  "ST-114.5: lint:strict:foo не подменяет lint:strict (lookahead на :/-)",
  qualityGateLintWarning("npm run lint:strict:foo", ["src/core/dry-run.ts"]) !== null);
check(
  "ST-114.5: предупреждение предлагает lint:strict как альтернативу",
  qualityGateLintWarning("npm run build", ["src/core/dry-run.ts"])?.includes("lint:strict") === true);
check(
  "ST-128.3: PowerShell-синтаксис в afterScript обнаруживается",
  windowsScriptSyntaxHint(null, "Get-ChildItem | ConvertTo-Json")?.includes("cmd.exe") === true);
check(
  "ST-128.3: cmd-синтаксис подсказки не даёт",
  windowsScriptSyntaxHint("echo hello && node dist/cli.js", "if errorlevel 1 exit /b 1") === null);
check(
  "ST-128.3: пустые/null хуки не дают подсказки",
  windowsScriptSyntaxHint(null, null) === null && windowsScriptSyntaxHint("", "   ") === null);

const failed = results.filter((r) => !r.ok);
console.log(`\nDry-run: ${results.length - failed.length}/${results.length} проверок пройдено.`);
process.exit(failed.length > 0 ? 1 : 0);
