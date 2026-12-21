/**
 * PROD-3: `agent-steward quickstart` / `demo` — первый gated-запуск и офлайн-демо.
 *
 * Модуль намеренно живёт здесь, а не в `src/index.ts` (инвариант ST-88.1),
 * и не импортирует CLI/сервер. Все внешние эффекты (ФС, БД, запуск гейта)
 * вынесены в зависимости: сценарии можно физически проверить на чистой
 * temp-БД или с подменёнными зависимостями, не трогая живую базу.
 *
 * Честность стадий: каждая стадия помечена `real` (код действительно
 * выполнился: гейт запущен, строки записаны в БД) или `synthetic`
 * (модельный шаг/исправление/цена сымитированы детерминированно).
 * Гейт в обоих сценариях выполняется по-настоящему; токены и цены
 * синтетических шагов — фиксированные константы, а не выдумка «по факту».
 *
 * Гарантии:
 *  - никаких сетевых/платных вызовов: только локальный `node check.mjs`;
 *  - exit-коды: 0 — сценарий ок, 1 — ошибка сценария, 2 — неверные аргументы (CLI);
 *  - стабильная схема JSON (`schemaVersion: 1`).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createRun as createRunRepo,
  finishRun as finishRunRepo,
  finishStep as finishStepRepo,
  listGateOutcomes as listGateOutcomesRepo,
  listRuns as listRunsRepo,
  listRunSteps,
  recordGateOutcome as recordGateOutcomeRepo,
} from "../db/runs-repo.js";
import { recordRun } from "../db/history-repo.js";
import { saveTask } from "../db/tasks-repo.js";
import type { TaskDefinition } from "../task-transfer.js";
import { ledgerSavingsRecords } from "./savings-ledger.js";
import { CLOUD_REFERENCE_COST_PER_1K_TOKENS_USD, computeSavings, type SavingsReport } from "./savings.js";

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  if (typeof err === "number" || typeof err === "boolean" || typeof err === "bigint") {
    return String(err);
  }
  return "неизвестная ошибка";
}

export const QUICKSTART_SCHEMA_VERSION = 1;

export const DEMO_TASK_NAME = "demo-gated-fix";
export const QUICKSTART_TASK_NAME = "quickstart-gated-fix";
/** Детерминированные синтетические токены шагов демо. */
export const DEMO_LOCAL_TOKENS = 1200;
export const DEMO_ESCALATION_TOKENS = 800;
export const DEMO_ESCALATION_COST_USD = (DEMO_ESCALATION_TOKENS / 1000) * CLOUD_REFERENCE_COST_PER_1K_TOKENS_USD;

export type QuickstartStageKind = "real" | "synthetic";

export interface QuickstartStage {
  id: string;
  title: string;
  kind: QuickstartStageKind;
  detail?: string;
}

export interface GateRunResult {
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface QuickstartGateResult extends GateRunResult {
  stageId: string;
}

export interface QuickstartGateOutcomeInput {
  outcomeKey: string;
  runId: string;
  stepId: string | null;
  stepName: string;
  taskType: string;
  executor: string;
  routeSource: string;
  routeReason: string;
  gateType: string;
  verdict: "pass" | "fail";
  attemptsToPass: number;
  firstPass: boolean;
  modelVersion: string | null;
  tokens: number | null;
  costUsd: number | null;
  gateDurationMs: number | null;
}

export interface QuickstartHistoryInput {
  taskName: string;
  status: "success" | "error" | "partial";
  startedAt: string;
  durationMs: number;
  error: string | null;
  tokens?: number;
  costUsd?: number;
  model?: string;
  gateDurationMs?: number | null;
}

/** Минимальная строка runs для ledger (совместима с LedgerRunRow). */
export interface QuickstartRunRow {
  id: string;
  taskName: string;
  status: string;
  startedAt: string | null;
  createdAt: string;
}

/** Минимальная строка gate_outcomes для ledger (совместима с LedgerGateRow). */
export interface QuickstartGateRow {
  runId: string | null;
  tokens: number | null;
  costUsd: number | null;
  modelVersion: string | null;
  routeReason: string | null;
  createdAt: string;
}

/**
 * Внедряемые зависимости. Исключения из любой функции превращают сценарий
 * в честный неуспешный отчёт (ok=false, exitCode=1), а не в падение CLI.
 */
export interface QuickstartDeps {
  nowIso: () => string;
  nowMs: () => number;
  makeExampleDir: (prefix: string) => string;
  ensureDir: (dir: string) => void;
  writeExampleFile: (filePath: string, content: string) => void;
  dirHasEntries: (dir: string) => boolean;
  runGate: (cwd: string) => Promise<GateRunResult>;
  createRun: (input: { taskName: string; metadata: unknown; stepName: string; stepMetadata: unknown }) => {
    runId: string;
    stepId: string | null;
  };
  finishStep: (stepId: string | null, status: "passed" | "failed", error?: string) => void;
  finishRun: (runId: string, status: "passed" | "failed", error?: string) => void;
  recordGateOutcome: (outcome: QuickstartGateOutcomeInput) => string;
  recordHistoryRun: (input: QuickstartHistoryInput) => void;
  saveExampleTask: (definition: TaskDefinition) => void;
  listRuns: (taskName: string) => QuickstartRunRow[];
  listGateOutcomes: () => QuickstartGateRow[];
}

export interface QuickstartReport {
  schemaVersion: number;
  command: "demo" | "quickstart";
  generatedAt: string;
  elapsedMs: number;
  ok: boolean;
  exitCode: 0 | 1;
  exampleDir: string;
  taskName: string;
  runIds: string[];
  stages: QuickstartStage[];
  gateResults: QuickstartGateResult[];
  /** Только demo: оценка экономии по записанным ledger-строкам. */
  savings: SavingsReport | null;
  artifacts: {
    gateOutcomeKeys: string[];
    historyTaskName: string;
  };
  dashboard: {
    urlHint: string;
    serveCommand: string;
  };
  nextSteps: string[];
  error?: string;
}

export interface QuickstartScenarioOptions {
  dir?: string;
}

const ANSWER_BROKEN = "41\n";
const ANSWER_FIXED = "42\n";
const GATE_SCRIPT_NAME = "check.mjs";
const ANSWER_FILE_NAME = "answer.txt";
const README_FILE_NAME = "README-quickstart.md";

function buildCheckScript(): string {
  return [
    'import { readFileSync } from "node:fs";',
    'const raw = readFileSync(new URL("./answer.txt", import.meta.url), "utf8");',
    'if (raw.trim() === "42") {',
    '  console.log("OK: answer.txt == 42, gate passed");',
    "  process.exit(0);",
    "}",
    'console.error(`FAIL: answer.txt == ${JSON.stringify(raw.trim())}, expected "42"`);',
    "process.exit(1);",
    "",
  ].join("\n");
}

function buildReadme(command: "demo" | "quickstart", dir: string): string {
  const lines = [
    `# ${command === "demo" ? "Demo" : "Quickstart"}: первый gated-прогон (PROD-3)`,
    "",
    `Папка примера: ${dir}`,
    "",
    "- `answer.txt` — файл, который нужно исправить (сейчас намеренно `41`).",
    "- `check.mjs` — объективный гейт: `node check.mjs` проходит только при содержимом `42`.",
    "",
  ];
  if (command === "quickstart") {
    lines.push(
      "## Что сделать",
      "",
      `1. Запустите задачу «${QUICKSTART_TASK_NAME}» из дашборда (agent-steward serve) или через плагин.`,
      "2. Агент исправит `answer.txt`, затем выполнится гейт `node check.mjs`.",
      "3. Или вручную: измените `answer.txt` на `42` и выполните `node check.mjs`.",
      "",
      "Команда `agent-steward quickstart` уже выполнила реальную gate-check:",
      "на сломанной фикстуре гейт ожидаемо не проходит — это записано в ledger как partial.",
      "Агент в `--gate-check` не запускался, экономия не выдумывается.",
      "",
    );
  } else {
    lines.push(
      "## Что произошло в demo",
      "",
      "1. Синтетическая локальная попытка (1200 токенов, $0) оставила `answer.txt=41`.",
      "2. Гейт `node check.mjs` выполнен реально и не прошёл.",
      "3. Синтетическое исправление `answer.txt=42` (в жизни это делает агент).",
      "4. Синтетическая эскалация в облако: 800 токенов по эталонной цене $0.01/1k = $0.008.",
      "5. Гейт выполнен реально и прошёл. Экономия пересчитана по ledger-записям.",
      "",
      "Стадии с пометкой «реально» действительно выполнялись; «синтетика» — детерминированная имитация.",
      "",
    );
  }
  return lines.join("\n");
}

interface ScenarioState {
  exampleDir: string;
  runIds: string[];
  stages: QuickstartStage[];
  gateResults: QuickstartGateResult[];
  gateOutcomeKeys: string[];
}

function newState(exampleDir: string): ScenarioState {
  return { exampleDir, runIds: [], stages: [], gateResults: [], gateOutcomeKeys: [] };
}

function pushStage(state: ScenarioState, stage: QuickstartStage): void {
  state.stages.push(stage);
}

function resolveExampleDir(deps: QuickstartDeps, options: QuickstartScenarioOptions, prefix: string): string {
  if (options.dir) {
    if (deps.dirHasEntries(options.dir)) {
      throw new Error(
        `каталог ${options.dir} не пуст: quickstart/demo не перезаписывает чужие файлы, укажите пустой каталог или опустите --dir`,
      );
    }
    deps.ensureDir(options.dir);
    return options.dir;
  }
  return deps.makeExampleDir(prefix);
}

function writeFixture(deps: QuickstartDeps, state: ScenarioState, command: "demo" | "quickstart"): void {
  deps.writeExampleFile(path.join(state.exampleDir, ANSWER_FILE_NAME), ANSWER_BROKEN);
  deps.writeExampleFile(path.join(state.exampleDir, GATE_SCRIPT_NAME), buildCheckScript());
  deps.writeExampleFile(path.join(state.exampleDir, README_FILE_NAME), buildReadme(command, state.exampleDir));
}

function gateExitText(result: GateRunResult): string {
  return result.exitCode === 0 ? "PASS" : `FAIL (код ${result.exitCode})`;
}

function baseReport(
  command: "demo" | "quickstart",
  taskName: string,
  generatedAt: string,
  state: ScenarioState,
): QuickstartReport {
  return {
    schemaVersion: QUICKSTART_SCHEMA_VERSION,
    command,
    generatedAt,
    elapsedMs: 0,
    ok: false,
    exitCode: 1,
    exampleDir: state.exampleDir,
    taskName,
    runIds: state.runIds,
    stages: state.stages,
    gateResults: state.gateResults,
    savings: null,
    artifacts: {
      gateOutcomeKeys: state.gateOutcomeKeys,
      historyTaskName: taskName,
    },
    dashboard: {
      urlHint: "http://localhost:3782",
      serveCommand: "agent-steward serve",
    },
    nextSteps: [],
  };
}

function errorStage(err: unknown): QuickstartStage {
  return {
    id: "error",
    title: `Сценарий прерван ошибкой: ${errorMessage(err)}`,
    kind: "real",
  };
}

/**
 * Demo: детерминированный офлайн-сценарий «гейт ловит плохую локальную
 * попытку → синтетическая эскалация → гейт проходит → экономия по ledger».
 * Гейты выполняются реально; модельные шаги — синтетика с фиксированными
 * токенами/ценами. Сетевых и платных вызовов нет.
 */
export async function runDemoScenario(
  deps: QuickstartDeps,
  options: QuickstartScenarioOptions = {},
): Promise<QuickstartReport> {
  const startedMs = deps.nowMs();
  const generatedAt = deps.nowIso();
  let state: ScenarioState = newState("");
  try {
    state = newState(resolveExampleDir(deps, options, "agent-steward-demo-"));
    writeFixture(deps, state, "demo");
    pushStage(state, {
      id: "fixture",
      title: `Пример создан: ${state.exampleDir} (answer.txt=41 — намеренно сломанная фикстура, check.mjs)`,
      kind: "real",
    });

    deps.saveExampleTask({
      name: DEMO_TASK_NAME,
      schedule: "",
      prompt:
        "Демо-сценарий PROD-3 (gate→эскалация→экономия), создан командой `agent-steward demo`. " +
        "Не запускается автоматически: задача существует, чтобы её карточка и история были видны в дашборде.",
      qualityGate: "node check.mjs",
      workingDirectory: state.exampleDir,
      priority: 5,
      triggerType: "once",
      runAt: "2030-01-01T00:00:00Z",
    });

    // --- Прогон 1: синтетическая локальная попытка, реальный гейт FAIL. ---
    const localTrace = {
      taskType: "patch",
      target: "local",
      transport: "local",
      executor: "demo-local",
      source: "quickstart-demo",
      reason: "demo: локальный уровень первым",
      routingReason: "local-first (demo)",
    };
    const run1 = deps.createRun({
      taskName: DEMO_TASK_NAME,
      metadata: { origin: "quickstart-demo", routes: [{ stepName: "local-attempt", ...localTrace }] },
      stepName: "local-attempt",
      stepMetadata: localTrace,
    });
    state.runIds.push(run1.runId);
    pushStage(state, {
      id: "local-attempt",
      title: `Локальная попытка (синтетика): ${DEMO_LOCAL_TOKENS} токенов, $0 — в жизни это локальная модель`,
      kind: "synthetic",
    });
    const started1 = deps.nowIso();
    const gate1 = await deps.runGate(state.exampleDir);
    state.gateResults.push({ stageId: "local-attempt", ...gate1 });
    const verdict1: "pass" | "fail" = gate1.exitCode === 0 ? "pass" : "fail";
    pushStage(state, {
      id: "gate-local",
      title: `Гейт выполнен реально: node check.mjs → ${gateExitText(gate1)} (${gate1.durationMs} ms)`,
      kind: "real",
      detail: gate1.stderr.trim() || gate1.stdout.trim() || undefined,
    });
    const key1 = `${run1.runId}:local-attempt:${verdict1}:1`;
    deps.recordGateOutcome({
      outcomeKey: key1,
      runId: run1.runId,
      stepId: run1.stepId,
      stepName: "local-attempt",
      taskType: "patch",
      executor: "demo-local",
      routeSource: "quickstart-demo",
      routeReason: "demo-local: local tier attempt",
      gateType: "quickstart-check",
      verdict: verdict1,
      attemptsToPass: 1,
      firstPass: verdict1 === "pass",
      modelVersion: "demo-local (synthetic)",
      tokens: DEMO_LOCAL_TOKENS,
      costUsd: 0,
      gateDurationMs: gate1.durationMs,
    });
    state.gateOutcomeKeys.push(key1);
    const run1Error =
      verdict1 === "pass" ? null : "demo: гейт не пройден на локальной попытке (ожидаемо — answer.txt=41)";
    deps.finishStep(run1.stepId, verdict1 === "pass" ? "passed" : "failed", run1Error ?? undefined);
    deps.finishRun(run1.runId, verdict1 === "pass" ? "passed" : "failed", run1Error ?? undefined);
    deps.recordHistoryRun({
      taskName: DEMO_TASK_NAME,
      status: verdict1 === "pass" ? "success" : "error",
      startedAt: started1,
      durationMs: gate1.durationMs,
      error: run1Error,
      tokens: DEMO_LOCAL_TOKENS,
      costUsd: 0,
      model: "demo-local (synthetic)",
      gateDurationMs: gate1.durationMs,
    });

    // --- Синтетическое исправление (в жизни файл правит агент). ---
    deps.writeExampleFile(path.join(state.exampleDir, ANSWER_FILE_NAME), ANSWER_FIXED);
    pushStage(state, {
      id: "synthetic-fix",
      title: "Исправление (синтетика): answer.txt=42 — в жизни файл правит агент",
      kind: "synthetic",
    });

    // --- Прогон 2: синтетическая облачная эскалация, реальный гейт PASS. ---
    const cloudTrace = {
      taskType: "patch",
      target: "cloud",
      transport: "cloud",
      executor: "demo-cloud",
      source: "quickstart-demo",
      reason: "demo: эскалация после провала гейта",
      routingReason: "escalated after gate fail (demo)",
    };
    const run2 = deps.createRun({
      taskName: DEMO_TASK_NAME,
      metadata: { origin: "quickstart-demo", routes: [{ stepName: "cloud-escalation", ...cloudTrace }] },
      stepName: "cloud-escalation",
      stepMetadata: cloudTrace,
    });
    state.runIds.push(run2.runId);
    pushStage(state, {
      id: "cloud-escalation",
      title: `Эскалация в облако (синтетика): ${DEMO_ESCALATION_TOKENS} токенов × $${CLOUD_REFERENCE_COST_PER_1K_TOKENS_USD}/1k = $${DEMO_ESCALATION_COST_USD} по эталонной цене`,
      kind: "synthetic",
    });
    const started2 = deps.nowIso();
    const gate2 = await deps.runGate(state.exampleDir);
    state.gateResults.push({ stageId: "cloud-escalation", ...gate2 });
    const verdict2: "pass" | "fail" = gate2.exitCode === 0 ? "pass" : "fail";
    pushStage(state, {
      id: "gate-cloud",
      title: `Гейт выполнен реально: node check.mjs → ${gateExitText(gate2)} (${gate2.durationMs} ms)`,
      kind: "real",
      detail: gate2.stdout.trim() || gate2.stderr.trim() || undefined,
    });
    const key2 = `${run2.runId}:cloud-escalation:${verdict2}:2`;
    deps.recordGateOutcome({
      outcomeKey: key2,
      runId: run2.runId,
      stepId: run2.stepId,
      stepName: "cloud-escalation",
      taskType: "patch",
      executor: "demo-cloud",
      routeSource: "quickstart-demo",
      routeReason: "demo-escalated: cloud after local gate fail",
      gateType: "quickstart-check",
      verdict: verdict2,
      attemptsToPass: 2,
      firstPass: false,
      modelVersion: "demo-cloud (synthetic)",
      tokens: DEMO_ESCALATION_TOKENS,
      costUsd: DEMO_ESCALATION_COST_USD,
      gateDurationMs: gate2.durationMs,
    });
    state.gateOutcomeKeys.push(key2);
    const run2Error = verdict2 === "pass" ? null : "demo: гейт не пройден после синтетической эскалации";
    deps.finishStep(run2.stepId, verdict2 === "pass" ? "passed" : "failed", run2Error ?? undefined);
    deps.finishRun(run2.runId, verdict2 === "pass" ? "passed" : "failed", run2Error ?? undefined);
    deps.recordHistoryRun({
      taskName: DEMO_TASK_NAME,
      status: verdict2 === "pass" ? "success" : "error",
      startedAt: started2,
      durationMs: gate2.durationMs,
      error: run2Error,
      tokens: DEMO_ESCALATION_TOKENS,
      costUsd: DEMO_ESCALATION_COST_USD,
      model: "demo-cloud (synthetic)",
      gateDurationMs: gate2.durationMs,
    });
    pushStage(state, {
      id: "ledger",
      title: `Ledger и история записаны в БД: ${state.runIds.length} запуска, ${state.gateOutcomeKeys.length} gate_outcomes`,
      kind: "real",
    });

    // --- Экономия пересчитывается из записанных строк, а не из констант. ---
    // Окно ledger по умолчанию — строгий полуинтервал [now-14d, now): записи,
    // созданные в ту же миллисекунду, что и вызов, выпадали бы из окна.
    // Сценарий считает ровно свои запуски, поэтому окно задаём явно от старта.
    const runs = deps.listRuns(DEMO_TASK_NAME);
    const gates = deps.listGateOutcomes().filter((gate) => state.runIds.includes(String(gate.runId ?? "")));
    const savings = computeSavings(ledgerSavingsRecords(runs, gates, { now: new Date(startedMs + 60_000), days: 1 }));
    pushStage(state, {
      id: "savings",
      title: `Экономия пересчитана по ledger: saved $${savings.savedUsd.toFixed(4)}, эскалация $${savings.escalationCostUsd.toFixed(4)}, net $${savings.netEconomyUsd.toFixed(4)}`,
      kind: "real",
    });

    const report = baseReport("demo", DEMO_TASK_NAME, generatedAt, state);
    report.savings = savings;
    report.nextSteps = [
      "Откройте дашборд: agent-steward serve — карточка demo-gated-fix и её история видны на http://localhost:3782",
      "Повторить сценарий: agent-steward demo --json",
    ];
    const expected = gate1.exitCode !== 0 && gate2.exitCode === 0 && state.runIds.length === 2 && savings.runs >= 1;
    report.ok = expected;
    report.exitCode = expected ? 0 : 1;
    if (!expected) {
      report.error =
        "гейты дали неожиданный результат: локальная попытка должна упасть (код != 0), эскалация — пройти (код 0)";
    }
    report.elapsedMs = Math.max(0, deps.nowMs() - startedMs);
    return report;
  } catch (err) {
    const report = baseReport("demo", DEMO_TASK_NAME, generatedAt, state);
    pushStage(state, errorStage(err));
    report.error = errorMessage(err);
    report.elapsedMs = Math.max(0, deps.nowMs() - startedMs);
    return report;
  }
}

/**
 * Quickstart: создаёт пример в temp-каталоге (или --dir), сохраняет задачу
 * с объективным гейтом и выполняет реальную gate-check без запуска агента:
 * на сломанной фикстуре гейт ожидаемо падает, это честно пишется в ledger
 * как partial. Первый gated-прогон укладывается в секунды (критерий <10 мин).
 */
export async function runQuickstartScenario(
  deps: QuickstartDeps,
  options: QuickstartScenarioOptions = {},
): Promise<QuickstartReport> {
  const startedMs = deps.nowMs();
  const generatedAt = deps.nowIso();
  let state: ScenarioState = newState("");
  try {
    state = newState(resolveExampleDir(deps, options, "agent-steward-quickstart-"));
    writeFixture(deps, state, "quickstart");
    pushStage(state, {
      id: "fixture",
      title: `Пример создан: ${state.exampleDir} (answer.txt=41, check.mjs, README-quickstart.md)`,
      kind: "real",
    });

    deps.saveExampleTask({
      name: QUICKSTART_TASK_NAME,
      schedule: "",
      prompt:
        "Ты в каталоге примера agent-steward quickstart. Исправь файл answer.txt так, чтобы проверка " +
        "`node check.mjs` проходила (ожидается содержимое: 42). После исправления гейт задачи проверит результат.",
      qualityGate: "node check.mjs",
      workingDirectory: state.exampleDir,
      priority: 5,
      triggerType: "once",
      runAt: "2030-01-01T00:00:00Z",
    });
    pushStage(state, {
      id: "task-saved",
      title: `Задача «${QUICKSTART_TASK_NAME}» сохранена с qualityGate=node check.mjs`,
      kind: "real",
    });

    const trace = {
      taskType: "patch",
      target: "gate-check",
      transport: "local",
      executor: "quickstart-gate-check",
      source: "quickstart",
      reason: "quickstart: только проверка гейта, агент не запускался",
      routingReason: "quickstart: только проверка гейта",
    };
    const run = deps.createRun({
      taskName: QUICKSTART_TASK_NAME,
      metadata: {
        origin: "quickstart-gate-check",
        agentStep: "not-executed",
        routes: [{ stepName: "gate-check", ...trace }],
      },
      stepName: "gate-check",
      stepMetadata: trace,
    });
    state.runIds.push(run.runId);
    const startedAt = deps.nowIso();
    const gate = await deps.runGate(state.exampleDir);
    state.gateResults.push({ stageId: "gate-check", ...gate });
    const verdict: "pass" | "fail" = gate.exitCode === 0 ? "pass" : "fail";
    const expectedFail = verdict === "fail";
    pushStage(state, {
      id: "gate-check",
      title: `Гейт выполнен реально: node check.mjs → ${gateExitText(gate)} (${gate.durationMs} ms)${
        expectedFail ? " — ожидаемо на сломанной фикстуре" : " — неожиданно: фикстура сломана, гейт должен падать"
      }`,
      kind: "real",
      detail: gate.stderr.trim() || gate.stdout.trim() || undefined,
    });
    const key = `${run.runId}:gate-check:${verdict}:1`;
    deps.recordGateOutcome({
      outcomeKey: key,
      runId: run.runId,
      stepId: run.stepId,
      stepName: "gate-check",
      taskType: "patch",
      executor: "quickstart-gate-check",
      routeSource: "quickstart",
      routeReason: "quickstart-gate-check: агент не запускался",
      gateType: "quickstart-check",
      verdict,
      attemptsToPass: 1,
      firstPass: verdict === "pass",
      modelVersion: null,
      tokens: null,
      costUsd: null,
      gateDurationMs: gate.durationMs,
    });
    state.gateOutcomeKeys.push(key);
    const runError = expectedFail
      ? "quickstart gate-check: гейт выполнен реально и не пройден на сломанной фикстуре (ожидаемо); агент не запускался"
      : "quickstart gate-check: гейт внезапно прошёл на сломанной фикстуре — проверьте check.mjs";
    deps.finishStep(run.stepId, verdict === "pass" ? "passed" : "failed", runError);
    deps.finishRun(run.runId, verdict === "pass" ? "passed" : "failed", runError);
    deps.recordHistoryRun({
      taskName: QUICKSTART_TASK_NAME,
      status: expectedFail ? "partial" : "error",
      startedAt,
      durationMs: gate.durationMs,
      error: runError,
      gateDurationMs: gate.durationMs,
    });
    pushStage(state, {
      id: "ledger",
      title: "Gate-check записан в ledger/history (partial); агент не запускался, экономия не выдумывается",
      kind: "real",
    });

    const report = baseReport("quickstart", QUICKSTART_TASK_NAME, generatedAt, state);
    report.nextSteps = [
      `Откройте папку примера: ${state.exampleDir}`,
      `Запустите задачу «${QUICKSTART_TASK_NAME}» из дашборда или через плагин — агент исправит answer.txt, гейт node check.mjs подтвердит результат`,
      `Вручную: node check.mjs в ${state.exampleDir} (сейчас FAIL — фикстура сломана намеренно)`,
      "Дашборд: agent-steward serve (http://localhost:3782) или agent-steward quickstart --serve",
    ];
    report.ok = expectedFail;
    report.exitCode = expectedFail ? 0 : 1;
    if (!expectedFail) {
      report.error = "гейт внезапно прошёл на сломанной фикстуре (answer.txt=41) — проверьте check.mjs";
    }
    report.elapsedMs = Math.max(0, deps.nowMs() - startedMs);
    return report;
  } catch (err) {
    const report = baseReport("quickstart", QUICKSTART_TASK_NAME, generatedAt, state);
    pushStage(state, errorStage(err));
    report.error = errorMessage(err);
    report.elapsedMs = Math.max(0, deps.nowMs() - startedMs);
    return report;
  }
}

function formatUsd(value: number): string {
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(4)}`;
}

const STAGE_KIND_LABEL: Record<QuickstartStageKind, string> = {
  real: "[реально]",
  synthetic: "[синтетика]",
};

/** Человеческий вывод сценария: стадии с честными пометками реальное/синтетика. */
export function formatQuickstartHuman(report: QuickstartReport): string {
  const lines: string[] = [];
  const headline = report.command === "demo" ? "офлайн-демо gate→эскалация→экономия" : "первый gated-запуск за <10 мин";
  lines.push(`agent-steward ${report.command}: ${report.ok ? "OK" : "ОШИБКА"} (${report.elapsedMs} ms) — ${headline}`);
  lines.push(`Пример: ${report.exampleDir}`);
  lines.push(`Задача: ${report.taskName}; запуски: ${report.runIds.length > 0 ? report.runIds.join(", ") : "(нет)"}`);
  lines.push("Стадии:");
  for (const stage of report.stages) {
    lines.push(`  ${STAGE_KIND_LABEL[stage.kind]} ${stage.title}`);
    if (stage.detail) lines.push(`      ${stage.detail}`);
  }
  if (report.gateResults.length > 0) {
    lines.push("Гейты (node check.mjs, реально):");
    for (const gate of report.gateResults) {
      lines.push(`  ${gate.stageId}: код ${gate.exitCode}, ${gate.durationMs} ms`);
    }
  }
  if (report.savings) {
    const savings = report.savings;
    lines.push(
      `Экономия (оценка по эталонной цене $${savings.referenceCostPer1kTokensUsd}/1k): ` +
        `saved ${formatUsd(savings.savedUsd)}, эскалация ${formatUsd(savings.escalationCostUsd)} ` +
        `(${savings.escalatedRuns} прогон.), net ${formatUsd(savings.netEconomyUsd)}`,
    );
  }
  lines.push(
    `Ledger: gate_outcomes=${report.artifacts.gateOutcomeKeys.length}, history=${report.artifacts.historyTaskName}`,
  );
  if (report.error) lines.push(`Ошибка: ${report.error}`);
  lines.push("Далее:");
  for (const step of report.nextSteps) lines.push(`  - ${step}`);
  return lines.join("\n");
}

function runGateProcess(cwd: string): Promise<GateRunResult> {
  const startedAt = Date.now();
  const scriptPath = path.join(cwd, GATE_SCRIPT_NAME);
  return new Promise<GateRunResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: GateRunResult): void => {
      if (settled) return;
      settled = true;
      resolve({ ...result, durationMs: Math.max(0, Date.now() - startedAt) });
    };
    try {
      const child = spawn(process.execPath, [scriptPath], { cwd, windowsHide: true });
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Процесс уже завершён; таймер просто подстраховывает.
        }
        finish({ exitCode: -1, durationMs: 0, stdout, stderr, error: "gate timeout (30s)" });
      }, 30_000);
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout = (stdout + chunk.toString("utf8")).slice(-65_536);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-65_536);
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        finish({ exitCode: -1, durationMs: 0, stdout, stderr, error: errorMessage(err) });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        finish({ exitCode: typeof code === "number" ? code : -1, durationMs: 0, stdout, stderr });
      });
    } catch (err) {
      finish({ exitCode: -1, durationMs: 0, stdout, stderr, error: errorMessage(err) });
    }
  });
}

/** Реальное окружение: temp-каталог, spawn гейта, живые репозитории БД. */
export function createQuickstartEnvironment(): QuickstartDeps {
  return {
    nowIso: () => new Date().toISOString(),
    nowMs: () => Date.now(),
    makeExampleDir: (prefix: string) => mkdtempSync(path.join(tmpdir(), prefix)),
    ensureDir: (dir: string) => {
      mkdirSync(dir, { recursive: true });
    },
    writeExampleFile: (filePath: string, content: string) => {
      writeFileSync(filePath, content, "utf8");
    },
    dirHasEntries: (dir: string) => {
      try {
        return existsSync(dir) && readdirSync(dir).length > 0;
      } catch {
        return false;
      }
    },
    runGate: runGateProcess,
    createRun: (input) => {
      const run = createRunRepo({
        taskName: input.taskName,
        status: "running",
        metadata: input.metadata,
        steps: [{ stepName: input.stepName, status: "running", metadata: input.stepMetadata }],
      });
      const steps = listRunSteps(run.id);
      return { runId: run.id, stepId: steps[0]?.id ?? null };
    },
    finishStep: (stepId, status, error) => {
      if (stepId) finishStepRepo(stepId, status, { error: error ?? null });
    },
    finishRun: (runId, status, error) => {
      finishRunRepo(runId, status, { error: error ?? null });
    },
    recordGateOutcome: (outcome) => recordGateOutcomeRepo(outcome).outcomeKey,
    recordHistoryRun: (input) => {
      recordRun(
        input.taskName,
        input.status,
        input.startedAt,
        input.durationMs,
        input.error ?? null,
        null,
        input.tokens,
        input.costUsd,
        input.model,
        undefined,
        undefined,
        undefined,
        null,
        null,
        null,
        input.gateDurationMs ?? null,
      );
    },
    saveExampleTask: (definition) => {
      saveTask(definition);
    },
    listRuns: (taskName) =>
      listRunsRepo(taskName).map((run) => ({
        id: run.id,
        taskName: run.taskName,
        status: run.status,
        startedAt: run.startedAt,
        createdAt: run.createdAt,
      })),
    listGateOutcomes: () =>
      listGateOutcomesRepo(1000).map((gate) => ({
        runId: gate.runId,
        tokens: gate.tokens,
        costUsd: gate.costUsd,
        modelVersion: gate.modelVersion,
        routeReason: gate.routeReason,
        createdAt: gate.createdAt,
      })),
  };
}
