#!/usr/bin/env node
/**
 * CLI agent-steward (Спринт 32, Pipeline-as-code).
 *
 * Команды:
 *   agent-steward pipeline validate <file> [--json]
 *   agent-steward pipeline describe <file> [--json]
 *   agent-steward pipeline apply <file> [--dry-run] [--json]
 *   agent-steward pipeline export --pipeline <name> [--out <file>]
 *   agent-steward apply -f <file> [--dry-run] [--json]   # алиас pipeline apply
 *   agent-steward scorecard <file.json> [--json]          # S-3 метрика надёжности
 *   agent-steward recipes list [--task-type <type>] [--tag <tag>] [--json]  # S-4 библиотека рецептов
 *   agent-steward recipes verify [id] [--json]            # S-4 проверка доказательств гейтов
 *   agent-steward chat verify <file.json> [--json]        # S-5 ответ только с проверкой
 *   agent-steward scaffold <recipe-id> --out <dir> [--force] [--json]  # S-6 scaffolding из рецепта
 *   agent-steward install [--dry-run] [--json] [--line 1|2] [--config <path>]  # ST-52 установка одной командой
 *   agent-steward ab report --input <file.jsonl> [--doc <file>] [--json]  # ST-129.6 A/B-матрица
 *   agent-steward --version|-v|version [--json]                            # ST-137 версия пакета (npx-smoke)
 *
 * Exit-коды: 0 — успех, 1 — ошибки валидации/применения, 2 — неверные аргументы.
 */
import { spawn } from "node:child_process";
import { existsSync as fsExistsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { closeDb, initDb } from "./db/index.js";
import { getTask, listTasks } from "./db/tasks-repo.js";
import { loadPipelineFile } from "./core/pipeline-io.js";
import { toOpenPipelineSpec } from "./core/pipeline-open-spec.js";
import { buildReliabilityScorecard } from "./core/reliability-scorecard.js";
import { getRecipe, getRecipeLibrary, verifyAllRecipes, verifyRecipe } from "./core/recipes.js";
import { verifyChatAnswer } from "./core/verified-chat.js";
import { scaffoldFromRecipeId } from "./core/scaffold.js";
import { executePipelineApply, planPipelineApply } from "./core/pipeline-apply.js";
import { tasksToPipelineSpec } from "./core/pipeline-map.js";
import { saveTaskDefinition, type TaskDefinition } from "./task-transfer.js";
import { listWorkspaces } from "./workspaces.js";
import { runMission, type MissionSpec } from "./core/mission.js";
import { normalizeRunnerConfig, RUNNER_KINDS } from "./core/runner.js";
import {
  listSecrets,
  normalizeSecretBackend,
  readSecretAudit,
  resolveSecretFromBackend,
  rotateSecret,
} from "./core/secrets.js";
import { HARNESS_VALUES } from "./invokers/agent-invoker.js";
import { DEBUG_ENV, debugLog, parseDebugArgs, setDebugEnabled } from "./shared/debug.js";
import {
  applyConfigEntry,
  buildInstallPlan,
  detectOpenCodeLine,
  renderOneCommandInstall,
  type OpenCodeLine,
} from "./install-one-command.js";
import { formatModelProfile, formatModelProfileJson, resolveModelProfile } from "./core/model-profile.js";
import { parseOllamaShow, resolveLocalCtxPolicy } from "./core/local-ctx.js";
import { formatSetupReport, parseLocalModelSetupArgs, runLocalModelSetup } from "./core/local-model-setup.js";
import {
  createLocalModelRecommendationRuntime,
  formatLocalModelRecommendationHuman,
  type HardwareProfileInput,
} from "./core/local-model-recommend.js";
import {
  formatDoctorReport,
  formatProbeReport,
  parseLocalModelProbeArgs,
  runLocalModelDoctor,
  runLocalModelProbe,
  type LocalModelProbeOptions,
} from "./core/local-model-probe.js";
import {
  formatAbSummaryText,
  parseAbJsonl,
  renderAbTable,
  replaceAbTable,
  summarizeAbRecords,
} from "./core/ab-local.js";
import { listAllGateOutcomes, listRuns, verifyGateOutcomeAnchor, writeGateOutcomeAnchor } from "./db/runs-repo.js";
import { buildRunReceipt, buildRunReceiptMarkdown, createRunReceiptEnvironment } from "./core/run-receipt.js";
import {
  buildRunBisect,
  buildRunReplay,
  createRunReplayEnvironment,
  formatRunBisectHuman,
  formatRunReplayHuman,
  formatRunRestoreHuman,
  planOrExecuteRunRestore,
} from "./core/run-replay.js";
import { createInitEnvironment, initProject } from "./core/init-command.js";
import { listColdCapabilityClasses, listDisputedCapabilityClasses } from "./db/capability-repo.js";
import {
  clearHybridPolicy,
  isHybridRouterV2EnforceEnabled,
  loadHybridPolicy,
  saveHybridPolicy,
  setHybridRouterV2EnforceEnabled,
  validateHybridPolicy,
  DEFAULT_HYBRID_POLICY,
  type HybridPolicy,
} from "./core/hybrid-policy.js";
import { getHistoryForAnalytics } from "./db/history-repo.js";
import {
  buildDatasetExport,
  buildLedgerRouterV2Records,
  formatDatasetExportSummary,
  toDatasetJsonl,
} from "./core/dataset-export.js";
import { evaluateHybridRouterV2Calibration } from "./core/hybrid-router-v2.js";
import { clearCloudSpendCapConfig, getCloudSpendCapConfig, setCloudSpendCapConfig } from "./core/cloud-spend-cap.js";
import {
  buildProviderBudgetReport,
  clearProviderBudgetsConfig,
  createProviderBudgetEnvironment,
  removeScopedLimit,
  upsertScopedLimit,
  PROVIDER_BUDGETS_SCHEMA_VERSION,
  type ProviderBudgetIdentity,
  type ScopedBudgetScope,
} from "./core/provider-budgets.js";
import {
  buildWatchdogReport,
  createWatchdogEnvironment,
  clearWatchdogConfig,
  clearWatchdogHeartbeats,
  getWatchdogConfig,
  getWatchdogHeartbeats,
  setWatchdogHeartbeats,
  recordWatchdogHeartbeat,
  setWatchdogConfig,
  WATCHDOG_SCHEMA_VERSION,
} from "./core/dead-man-watchdog.js";
import {
  adoptHostAutomations,
  buildHostAutomationInteropReport,
  HOST_AUTOMATION_INTEROP_SCHEMA_VERSION,
} from "./core/host-automation-interop.js";
import { listOverlayBindings, upsertOverlayBinding } from "./db/automations-overlay-repo.js";
import {
  buildMemoryBrowserReport,
  compileVisibleMemoryContext,
  createMemoryBrowserEnvironment,
} from "./core/memory-browser.js";
import type { OverlayBinding } from "./core/automations-overlay.js";
import { clearRoutingConfig, getRoutingConfig, updateRoutingConfig } from "./core/routing-config.js";
import { buildWeeklyCompounding, formatWeeklyCompounding } from "./core/weekly-compounding.js";
import {
  buildCalibrationApplyPlan,
  executeCalibrationApply,
  formatCalibrationDiffHuman,
  parseWeeklyCalibrationInput,
} from "./core/calibration-apply.js";
import { fetchGithubIssue, parseGithubRef } from "./core/github-sink.js";
import {
  buildGithubLoopDraftPrPlan,
  buildGithubLoopGateComment,
  deriveGithubLoopReportKey,
  evaluateGithubLoopTrigger,
  maskGithubLoopText,
  publishGithubLoopReport,
  type GithubLoopConfig,
  type GithubLoopEvent,
  type GithubLoopTriggerKind,
} from "./core/github-loop.js";
import {
  createDoctorEnvironment,
  formatDoctorReport as formatEnvironmentReport,
  runDoctorChecks,
} from "./core/doctor.js";
import {
  createQuickstartEnvironment,
  formatQuickstartHuman,
  runDemoScenario,
  runQuickstartScenario,
} from "./core/quickstart.js";
import {
  buildRouteExplanation,
  buildRunExplanation,
  createRunInspectorEnvironment,
  formatInspectorHuman,
} from "./core/run-inspector.js";
import {
  GATE_SPEC_SCHEMA_VERSION,
  buildGateSpecFromCatalog,
  buildSemanticGateRecord,
  combineGateVerdict,
  detectGateCatalog,
  evaluateGateAssertions,
  evaluateSemanticAdvisory,
  listGateCatalog,
  normalizeGateSpec,
} from "./core/gate-spec.js";
import { parseHybridBenchJsonl } from "./core/hybrid-bench.js";
import {
  EVAL_SUITE_SCHEMA_VERSION,
  addEvalCase,
  buildEvalRunReport,
  compareEvalReports,
  createShellGateExecutor,
  emptyEvalCaseStore,
  evaluateEvalCases,
  formatEvalCompareHuman,
  formatEvalRunHuman,
  normalizeEvalCase,
  parseEvalCaseStore,
  parseEvalRunReport,
  promoteFailedRuns,
  serializeEvalCaseStore,
  type EvalCaseStore,
} from "./core/eval-suite.js";
import {
  buildEvalShadowWinReport,
  buildLedgerShadowWinRecords,
  formatEvalShadowWinHuman,
} from "./core/eval-shadow-win.js";

const USAGE = `agent-steward — планировщик agent jobs

Использование:
  agent-steward pipeline validate <file> [--json]
  agent-steward pipeline describe <file> [--json]
  agent-steward pipeline apply <file> [--dry-run] [--json]
  agent-steward pipeline export --pipeline <name> [--out <file>]
  agent-steward apply -f <file> [--dry-run] [--json]
  agent-steward scorecard <file.json> [--json]
  agent-steward init [--dir <path>] [--force] [--json]        # PROD-17: детект стека + рецепт, scaffold без перезаписи
  agent-steward recipes list [--task-type <type>] [--tag <tag>] [--json]
  agent-steward recipes verify [id] [--json]
  agent-steward chat verify <file.json> [--json]
  agent-steward scaffold <recipe-id> --out <dir> [--force] [--json]
  agent-steward run <prompt> [--cwd <dir>] [--runner local|docker|ssh] [--runner-sandbox] [--json]
  agent-steward run show <runId> [--json]
  agent-steward run receipt <runId> [--verify] [--anchor <path>] [--json|--markdown]
  agent-steward run replay <runId> [--json]                 # PROD-15: реконструкция прогона из журнала
  agent-steward run bisect <runId> [--json]                 # PROD-15: первый сломавшийся шаг/гейт
  agent-steward run restore [runId] [--repo <dir>] [--checkpoint <id>] [--apply] [--json]  # PROD-15: откат к checkpoint (без --apply — план)
  agent-steward route explain --task-type <type> [--json]
  agent-steward local-model profile <model> [--json]
  agent-steward local-model setup [--model <model>] [--ctx <n>] [--dry-run] [--json]
  agent-steward local-model probe [--model <model>] [--no-load] [--force] [--json]
  agent-steward local-model doctor [--model <model>] [--load] [--json]
  agent-steward local-model recommend [--vram-bytes <n>|--vram-gib <n>] [--ram-gib <n>] [--task-class <class>] [--json]
  agent-steward doctor [--json] [--skip-local-model] [--config <path>] [--gate <cmd>]
  agent-steward status [--json]
  agent-steward quickstart [--json] [--dir <path>] [--serve] [--port <n>]
  agent-steward demo [--json] [--dir <path>]
  agent-steward gate catalog [--json]
  agent-steward gate detect [--dir <path>] [--json]
  agent-steward gate recipe <id> [--json]
  agent-steward gate spec <file.json> [--json]
  agent-steward gate evaluate --spec <file.json> [--dir <path>] [--answer <file>] [--json]
  agent-steward eval add --title <t> [--task <name>] [--gate <shell>] [--expect pass|fail] [--tag <t>] [--file <store.json>] [--json]
  agent-steward eval list [--file <store.json>] [--json]
  agent-steward eval promote [--file <store.json>] [--days <n>] [--limit <n>] [--json]
  agent-steward eval run [--file <store.json>] [--records <attempts.jsonl>] [--dir <path>] [--execute] [--timeout <sec>] [--out <report.json>] [--json]
  agent-steward eval compare --baseline <report.json> --current <report.json> [--max-pass-drop <0..1>] [--max-cost-rise <ratio>] [--max-p95-rise <ratio>] [--json]
  agent-steward eval shadow-win [--distinct-tasks] [--records <attempts.jsonl>] [--days <n>] [--limit <n>] [--min-distinct <n>] [--out <report.json>] [--json]
  agent-steward ab report --input <jsonl> [--doc <md>] [--json]
  agent-steward dataset export [--out <jsonl>] [--days <n>] [--task <name>] [--model <model>] [--limit <n>] [--strict] [--json]
  agent-steward report weekly [--weeks <n>] [--out <md>] [--policy <file.json>] [--json]
  agent-steward calibration apply --from <weekly.json> [--dry-run|--apply] [--json]
  agent-steward hybrid-policy show [--json]
  agent-steward hybrid-policy set --input <policy.json> [--json]
  agent-steward hybrid-policy clear [--json]
  agent-steward hybrid-policy router-v2 [--enable|--disable] [--json]
  agent-steward hybrid-policy cloud-spend-cap [--weekly <usd>] [--monthly <usd>] [--unknown-share-max <0..1|none>] [--clear] [--json]
  agent-steward provider-budget status [--task <name>] [--step <name>] [--task-class <cls>] [--workspace <id>] [--repo-hash <hash>] [--provider <id>] [--json]
  agent-steward provider-budget set --scope task|workspace|taskClass --key <k> --usd <n> [--window-days <1..90>] [--json]
  agent-steward provider-budget clear [--scope task|workspace|taskClass --key <k>] [--json]
  agent-steward provider-budget estimate [--task <name>] [--step <name>] [--task-class <cls>] [--workspace <id>] [--repo-hash <hash>] [--provider <id>] [--window-days <n>] [--json]
  agent-steward provider-budget health [--json]

  agent-steward watchdog status [--json]
  agent-steward watchdog beat --key <name> [--json]
  agent-steward watchdog set --key <name> [--task <name>] [--workspace <id>] [--enabled on|off] [--heartbeat-timeout <min>] [--window <min>] [--min-items <n>] [--json]
  agent-steward watchdog remove --key <name> [--json]
  agent-steward watchdog clear [--json]
  agent-steward watchdog check [--notify] [--json]

  agent-steward host-automation detect --from <automation-list.json> [--json]
  agent-steward host-automation plan --from <automation-list.json> [--gate-shell <cmd>] [--json]
  agent-steward host-automation adopt --from <automation-list.json> --gate-shell <cmd> [--json]
  agent-steward host-automation evidence --from <automation-list.json> [--json]
  agent-steward memory-browser list [--scope <s>] [--key <k>] [--json]
  agent-steward memory-browser search --query <text> [--scope <s>] [--key <k>] [--top-k <n>] [--threshold <0..1>] [--json]
  agent-steward memory-browser inspect [--scope <s>] [--key <k>] [--json]
  agent-steward memory-browser inject --query <text> [--top-k <n>] [--threshold <0..1>] [--json]
  agent-steward hybrid-policy routing [--json] [--clear] [--explore on|off] [--explore-policy epsilon-greedy|thompson]
      [--epsilon <0..1>] [--max-runs <n>] [--window-runs <n>] [--max-tokens <n>] [--near-limit-runs <n>]
      [--max-cost-usd <usd|none>] [--deadline-aware on|off] [--abstain on|off]
      [--beta-ci-width-max <0..1|none>] [--provider-cache-mark <mark|none>] [--vram-probe on|off]
  agent-steward secret list [--json]
  agent-steward secret rotate --name <NAME> [--json]
  agent-steward secret audit [--limit <n>] [--json]
  agent-steward secret resolve --name <NAME> [--backend auto|local|env|vault|aws|gcp] [--json]
  agent-steward ledger anchor-write|anchor-verify --path <file.json> [--json]
  agent-steward github-issue <owner/repo#123|URL> [--task-name <name>] [--cwd <dir>]
  agent-steward github-loop plan|create --kind <issue-label|pr-review-comment|ci-failure> --ref <owner/repo#123|URL>
                        [--label <l>] [--author <login>] [--body <text>|--body-file <f>|--event <event.json>]
                        [--comment-id <id>] [--check-name <n>] [--check-run-id <id>] [--conclusion <c>]
                        [--quality-gate <cmd>] [--fetch] [--cwd <dir>] [--json]
  agent-steward github-loop report --ref <owner/repo#123|URL> (--outcome-key <k>|--run-id <id>|--latest-for-task <type>)
                        [--publish] [--publish-pr] [--cwd <dir>] [--json]
  agent-steward install [--dry-run] [--json] [--line 1|2] [--config <path>]
  agent-steward --version|-v|version [--json]
  agent-steward mcp
  agent-steward serve [--port <number>]

Команды:
  validate  проверить opencode.pipeline.yaml, не меняя задачи
  describe  открытое описание DAG, гейтов и бюджетов (S-1)
  apply     создать/обновить задачи из файла (идемпотентно)
  export    выгрузить задачи pipeline из БД обратно в YAML
  scorecard публичная метрика объективных гейтов и сэкономленных токенов (S-3)
  recipes   библиотека gate-passed рецептов и проверка их доказательств (S-4)
  chat      верифицированный ответ только с гейтом/источником (S-5)
  scaffold  развернуть проект из gate-passed рецепта одной командой (S-6)
  run       ad-hoc миссия без регистрации в ОС; единственный CLI-путь к --runner (AB-8.2)
            show: инспектор «почему выбран этот маршрут» по durable runId (PROD-5)
  route     explain: пороги, capability, cap и 최근ние решения по типу задачи (PROD-5)
  doctor    диагностика окружения: Node, конфиг, планировщик, локальная модель, гейт,
            SQLite v22, дашборд, права и секреты (только присутствие) (PROD-2)
  status    алиас doctor (удобно для --json)
  quickstart  первый gated-запуск за <10 мин: temp-пример, задача с гейтом, реальная gate-check (PROD-3)
  demo        офлайн-сценарий gate→эскалация→экономия с пометками реальных и синтетических стадий (PROD-3)
  gate        Gate Spec 2.0: каталог/детект рецептов по стеку, валидация спеки,
             evaluate assertions; семантика — только advisory-запись (PROD-7)
  eval        регрессионный набор поверх реальных прогонов: add/list/promote упавших,
             run с датированным отчётом и знаменателем, compare как CI-гейт (PROD-8)
  calibration apply: diff weekly-предложений с текущей политикой; dry-run по умолчанию,
              применение только с --apply и аудитом (PROD-21)
  local-model recommend подбор локальной модели под железо (VRAM/RAM/CPU) с объяснением лимитов (PROD-12)
  local-model профиль возможностей локальной модели: ctx, классы, tool-call (ST-129.10)
             setup: проверка Ollama, pull, ollama create с ctx, GPU/CPU-offload (ST-129.8)
             probe/doctor: канарейка ответа, GPU и ctx с понятной причиной (ST-129.14)
  ab        A/B-матрица локальных моделей: сводка JSONL и таблица (ST-129.6)
  dataset   JSONL (prompt, diff, verdict gate) из gate-passed прогонов (ST-121.3)
  report    weekly: временные ряды local success rate, эскалаций и экономии (ST-121.4)
  github-issue создать one-shot задачу из GitHub issue через gh (ST-143.6)
  github-loop план/создание задачи из GH-триггера (label/PR comment/CI) с worktree и gate;
              report: gate-report из ledger в комментарий и draft PR, без auto-merge (PROD-10)
  install   установить одной командой: npm --engine-strict + ключ в opencode.jsonc (ST-52)
  mcp       поднять 35 инструментов (34 агентских + batch_call) как MCP-сервер на stdio
  serve     поднять локальный дашборд без OpenCode

Опции:
  --json        машинный вывод
  --dry-run     показать план apply без изменений
  -f, --file    файл pipeline для алиаса apply
  --pipeline    имя pipeline для export
  --out         файл для export или каталог проекта для scaffold
  --input       JSONL-файл A/B для команды ab report (ST-129.6)
  --days        окно в днях для dataset export (по умолчанию 30)
  --task        фильтр dataset export по имени шага/задачи
  --model       фильтр dataset export по модели
  --limit       оставить последние N сэмплов dataset export
  --strict      dataset export: пропускать строки без промпта или diff
  --weeks       число недель для report weekly (по умолчанию 8)
  --task-name   имя создаваемой задачи для github-issue
  --cwd         рабочая директория задачи для github-issue (по умолчанию текущий каталог)
  --force       перезаписать существующие файлы при scaffold
  --task-type   фильтр рецептов по типу задачи (recipes list) и тип для route explain (PROD-5)
  --runner      транспорт local|docker|ssh для команды run (ST-65.33)
  --line        1 (V1, ключ plugin) или 2 (V2, ключ plugins) для install
  --config      путь к opencode.jsonc для install/doctor (по умолчанию ./opencode.jsonc)
  --gate        имя команды гейта для doctor (проверка в PATH; по умолчанию не задан)
  --skip-local-model  пропустить проверку Ollama/LM Studio в doctor
  --dir         каталог примера для quickstart/demo (по умолчанию temp-каталог; должен быть пуст)
  --serve       quickstart: поднять дашборд после создания примера (процесс остаётся жив)
  --port        порт дашборда для quickstart --serve
  --spec        JSON-файл Gate Spec 2.0 для gate evaluate
  --answer      текстовый файл ответа агента для gate evaluate
  --title       заголовок eval-кейса (eval add)
  --expect      ожидаемый вердикт eval-кейса: pass (по умолчанию) или fail
  --tag         тег eval-кейса (eval add; можно повторять)
  --records     JSONL попыток hybrid-bench для eval run
  --execute     eval run: реально выполнить shell-гейты кейсов в --dir
  --timeout     таймаут shell-гейта eval run в секундах (по умолчанию 120)
  --baseline    базовый датированный отчёт eval run для compare
  --current     текущий датированный отчёт eval run для compare
  --max-pass-drop  порог падения passRate для compare (по умолчанию 0)
  --max-cost-rise  порог роста суммарной стоимости для compare (ratio, по умолчанию 0)
  --max-p95-rise   порог роста p95 для compare (ratio, по умолчанию 0)
  --debug       подробные диагностические логи в stderr (без секретов)
  -v, --version показать версию пакета и выйти (ST-137; также version)
`;

/** ST-137: версия из package.json пакета (dist/cli.js -> ../package.json). */
function readPackageVersion(): string {
  try {
    const manifestPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (parsed && typeof parsed === "object" && typeof (parsed as { version?: unknown }).version === "string") {
      return (parsed as { version: string }).version;
    }
  } catch {
    // Не маскируем: вызывающий код напечатает unknown, тест свежести упадёт честно.
  }
  return "unknown";
}

interface PrintedIssue {
  path: string;
  message: string;
}

function printIssueList(label: string, issues: PrintedIssue[]): void {
  if (issues.length === 0) return;
  console.error(label);
  for (const issue of issues) {
    console.error(`  - ${issue.path}: ${issue.message}`);
  }
}

function requireFile(args: string[]): string {
  const flagIndex = args.findIndex((arg) => arg === "-f" || arg === "--file");
  if (flagIndex !== -1) {
    const flagged = args[flagIndex + 1];
    if (!flagged || flagged.startsWith("-")) {
      console.error("Опция -f/--file требует значение.");
      console.error(USAGE);
      process.exit(2);
    }
    return flagged;
  }
  // P-2.3: старый позиционный путь (pipeline apply <file>) остаётся рабочим.
  const file = args.find((arg) => !arg.startsWith("-"));
  if (!file) {
    console.error("Не указан файл pipeline.\n");
    console.error(USAGE);
    process.exit(2);
  }
  return file;
}

function flagValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) {
    console.error(`Опция ${name} требует значение.`);
    process.exit(2);
  }
  return value;
}

function workspaceResolver(): (value: string) => string | undefined {
  const workspaces = listWorkspaces();
  const byId = new Map(workspaces.map((ws) => [ws.id.toLowerCase(), ws.id]));
  const byName = new Map(workspaces.map((ws) => [ws.name.trim().toLowerCase(), ws.id]));
  return (value) => {
    const key = value.trim().toLowerCase();
    return byId.get(key) ?? byName.get(key);
  };
}

/** Создаёт задачу через общий путь schedulerCreateTask и сохраняет определение. */
async function persistDefinition(def: TaskDefinition): Promise<void> {
  const { schedulerCreateTask } = await import("./index.js");
  await schedulerCreateTask(
    def.name,
    def.schedule,
    def.prompt,
    def.timeoutSeconds,
    def.workingDirectory,
    def.retryCount,
    def.retryDelay,
    def.qualityGate,
    def.nextTaskOnSuccess,
    def.nextTaskOnError,
    def.triggerType,
    def.watchPath,
    def.dependsOn,
    def.model,
    def.priority,
    def.beforeScript,
    def.afterScript,
    def.mcpEvent,
    def.workspaceId,
    def.allowedTools,
    def.deniedTools,
    def.matrix,
    def.matrixParentId,
    "create",
    def.timezone,
    def.notBefore,
    def.notAfter,
    def.pausedUntil,
    def.runAt,
    def.session,
    def.sessionId,
    def.sessionMaxRuns,
    {
      activeDays: def.activeDays,
      windowPolicy: def.windowPolicy,
      watchGlobs: def.watchGlobs,
      watchIgnore: def.watchIgnore,
      gitBranch: def.gitBranch,
      gitPaths: def.gitPaths,
      gitIgnore: def.gitIgnore,
      gitPollSeconds: def.gitPollSeconds,
    },
    def.runWhenLoggedOff,
    def.paused,
    def.legacyShell,
    def.worktree,
    def.guards,
    def.tokenBudget,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    def.runner,
  );
  await saveTaskDefinition(def);
}

async function runValidate(args: string[]): Promise<number> {
  const file = requireFile(args);
  const json = args.includes("--json");
  const result = await loadPipelineFile(file);

  if (json) {
    console.log(
      JSON.stringify(
        {
          ok: result.ok,
          errors: result.errors,
          warnings: result.warnings,
          steps: result.spec?.steps.length ?? 0,
        },
        null,
        2,
      ),
    );
  } else {
    printIssueList("Ошибки:", result.errors);
    printIssueList("Предупреждения:", result.warnings);
    if (result.ok && result.spec) {
      console.log(`OK: «${result.spec.name}», шагов: ${result.spec.steps.length}`);
    }
  }

  return result.ok ? 0 : 1;
}

/** S-1: печатает открытый spec без изменений в БД и планировщике. */
async function runDescribe(args: string[]): Promise<number> {
  const file = requireFile(args);
  const json = args.includes("--json");
  const result = await loadPipelineFile(file);
  if (!result.ok || !result.spec) {
    printIssueList("Ошибки:", result.errors);
    printIssueList("Предупреждения:", result.warnings);
    return 1;
  }
  const open = toOpenPipelineSpec(result.spec);
  if (json) {
    console.log(JSON.stringify(open, null, 2));
    return 0;
  }
  console.log(`Pipeline: ${open.name} (${open.format} v${open.version})`);
  console.log(`DAG: ${open.dag.nodes.length} узлов, ${open.dag.edges.length} рёбер`);
  console.log(`Гейты: ${open.gates.length}, шагов: ${open.budgets.steps}`);
  console.log(
    `Бюджет: timeout ${open.budgets.totalTimeoutSeconds ?? "—"} с суммарно, ` +
      `максимум ${open.budgets.maxTimeoutSeconds ?? "—"} с на шаг, повторов ≤ ${open.budgets.maxRetries}`,
  );
  console.log(`Методика: ${open.methodologyUrl}`);
  return 0;
}

/** S-3: печатает scorecard по JSON-файлу со всеми исходными данными. */
async function runScorecard(args: string[]): Promise<number> {
  const file = requireFile(args);
  const json = args.includes("--json");
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    console.error(`Не удалось прочитать JSON «${file}»: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    console.error("scorecard ожидает JSON-объект с полями runs и gates.");
    return 1;
  }
  let card;
  try {
    card = buildReliabilityScorecard(input);
  } catch (err) {
    console.error(`Некорректные данные scorecard: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (json) {
    console.log(JSON.stringify(card, null, 2));
    return 0;
  }
  console.log(`Reliability scorecard ${card.format} v${card.version}`);
  console.log(
    `Гейты: ${card.gates.objective} объективных (${(card.gates.passRate * 100).toFixed(1)}% passed, ` +
      `${(card.gates.firstPassRate * 100).toFixed(1)}% с первой попытки); всего ${card.gates.total}`,
  );
  console.log(
    `Токены: ${card.tokens.counted} учтено, ${card.tokens.saved} сэкономлено ` +
      `(${(card.tokens.savedShare * 100).toFixed(1)}%), оценка $${card.savings.savedUsd.toFixed(4)}`,
  );
  console.log(
    `Score: ${card.score === null ? "n/a (мало объективных гейтов)" : `${card.score}/100`} ` +
      `[${card.confidence}; выборка ${card.sampleSize.gates} гейтов / ${card.sampleSize.runs} запусков]`,
  );
  console.log(
    `Эскалации: ${(card.escalationRate * 100).toFixed(1)}% объективных гейтов; ` +
      `проверки $${card.verificationCostUsd.toFixed(4)}, net $${card.netEconomyUsd.toFixed(4)}`,
  );
  console.log(`Методика: ${card.methodologyUrl}`);
  return 0;
}

/** S-4: список gate-passed рецептов и проверка их доказательств. */
async function runRecipes(args: string[]): Promise<number> {
  const [subcommand, ...rest] = args;
  const json = rest.includes("--json");
  if (!subcommand) {
    console.error("Не указана подкоманда recipes.\n");
    console.error(USAGE);
    return 2;
  }
  if (subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    console.log(USAGE);
    return 0;
  }

  if (subcommand === "list") {
    const taskType = flagValue(rest, "--task-type");
    const tag = flagValue(rest, "--tag");
    const library = getRecipeLibrary();
    const recipes = library.recipes.filter(
      (recipe) =>
        (!taskType || recipe.taskType === taskType) &&
        (!tag || recipe.tags.some((item) => item.toLowerCase() === tag.toLowerCase())),
    );
    if (json) {
      console.log(JSON.stringify({ ...library, recipeCount: recipes.length, recipes }, null, 2));
      return 0;
    }
    console.log(`${library.format} v${library.version}: ${recipes.length} рецептов`);
    for (const recipe of recipes) {
      const tags = recipe.tags.length > 0 ? ` теги: ${recipe.tags.join(", ")}` : "";
      console.log(`  ${recipe.id} [${recipe.taskType}] — ${recipe.title} (гейтов: ${recipe.gates.length};${tags})`);
    }
    console.log(`Методика: ${library.methodologyUrl}`);
    return 0;
  }

  if (subcommand === "verify") {
    const id = rest.find((arg) => !arg.startsWith("--"));
    if (id) {
      const recipe = getRecipe(id);
      if (!recipe) {
        console.error(`Рецепт «${id}» не найден.`);
        return 1;
      }
      const result = verifyRecipe(recipe);
      if (json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `${result.ok ? "OK" : "FAIL"} ${result.recipeId}: ` +
            `${result.verifiedGates}/${result.gateCount} гейтов подтверждено`,
        );
        for (const reason of result.reasons) console.error(`  - ${reason}`);
        console.log(`Методика: ${result.methodologyUrl}`);
      }
      return result.ok ? 0 : 1;
    }

    const results = verifyAllRecipes();
    if (json) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      for (const result of results) {
        console.log(
          `${result.ok ? "OK" : "FAIL"} ${result.recipeId}: ` +
            `${result.verifiedGates}/${result.gateCount} гейтов подтверждено`,
        );
        for (const reason of result.reasons) console.error(`  - ${reason}`);
      }
      console.log(`Всего: ${results.length}, подтверждено: ${results.filter((r) => r.ok).length}`);
    }
    return results.every((result) => result.ok) ? 0 : 1;
  }

  console.error(`Неизвестная подкоманда recipes «${subcommand}».\n`);
  console.error(USAGE);
  return 2;
}

/** PROD-17: `agent-steward init` — детект стека, подбор рецепта, запись pipeline без перезаписи. */
async function runInit(args: string[]): Promise<number> {
  const json = args.includes("--json");
  const force = args.includes("--force");
  const dir = flagValue(args, "--dir");

  if (args.includes("--help") || args.includes("-h") || args.includes("help")) {
    console.log(USAGE);
    return 0;
  }

  const deps = createInitEnvironment();
  const report = initProject(deps, { dir, force });

  if (!report.available) {
    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.error(`init: ${report.error ?? "неизвестная ошибка"}`);
      console.error(`Стек: ${report.stack.stack} (${report.stack.confidence}); ${report.stack.reason}`);
    }
    return 1;
  }

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`init: стек ${report.stack.stack} (${report.stack.confidence}) — ${report.stack.reason}`);
    console.log(`Тип задачи: ${report.task.taskType} (${report.task.taskName})`);
    console.log(`Гейт: ${report.task.qualityGate}`);
    if (report.recipe.recipe) {
      console.log(
        `Рецепт: ${report.recipe.recipe.id} [${report.recipe.recipe.taskType}] — ${report.recipe.recipe.title}`,
      );
      console.log(`  ${report.recipe.matchReason}`);
      if (report.scaffold) {
        console.log(`Записано файлов: ${report.scaffold.files.join(", ")}`);
      } else if (report.skipped.length > 0) {
        for (const s of report.skipped) console.error(`  - ${s}`);
      }
    } else {
      console.error(`  - ${report.error}`);
    }
    for (const alt of report.recipe.alternativeRecipes) {
      console.log(`  альтернатива: ${alt.id} [${alt.taskType}] — ${alt.title}`);
    }
    if (report.error) return 1;
  }
  return 0;
}

/** S-5: печатает ответ чата только если он подтверждён гейтом/источником. */
async function runChat(args: string[]): Promise<number> {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    console.log(USAGE);
    return subcommand ? 0 : 2;
  }
  if (subcommand !== "verify") {
    console.error(`Неизвестная подкоманда chat «${subcommand}».\n`);
    console.error(USAGE);
    return 2;
  }
  const file = requireFile(rest);
  const json = rest.includes("--json");
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    console.error(`Не удалось прочитать JSON «${file}»: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    console.error("chat verify ожидает JSON-объект с полями answer и evidence.");
    return 1;
  }
  let decision;
  try {
    decision = verifyChatAnswer(input as Parameters<typeof verifyChatAnswer>[0]);
  } catch (err) {
    console.error(`Некорректные данные чата: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (json) {
    console.log(JSON.stringify(decision, null, 2));
    return decision.delivered ? 0 : 1;
  }
  if (decision.delivered) {
    console.log(
      `OK ответ выдан (гейтов: ${decision.accepted.gates}, источников: ` +
        `${decision.accepted.sources}, рецептов: ${decision.accepted.recipes})`,
    );
    console.log(decision.answer ?? "");
  } else {
    console.error(`ОТКАЗ: ${decision.refusal ?? "ответ не подтверждён"}`);
    for (const reason of decision.reasons.slice(1)) console.error(`  - ${reason}`);
  }
  console.log(`Методика: ${decision.methodologyUrl}`);
  return decision.delivered ? 0 : 1;
}

/** S-6: разворачивает проект из gate-passed рецепта одной командой. */
async function runScaffold(args: string[]): Promise<number> {
  const [recipeId, ...rest] = args;
  if (!recipeId || recipeId === "--help" || recipeId === "-h" || recipeId === "help") {
    console.log(USAGE);
    return recipeId ? 0 : 2;
  }
  const out = flagValue(rest, "--out");
  if (!out) {
    console.error("Для scaffold укажите --out <dir>.\n");
    console.error(USAGE);
    return 2;
  }
  const json = rest.includes("--json");
  const overwrite = rest.includes("--force");
  let result;
  try {
    result = scaffoldFromRecipeId(recipeId, out, { overwrite });
  } catch (err) {
    console.error(`Scaffolding не выполнен: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  console.log(`OK рецепт «${result.recipeId}» развёрнут в ${result.targetDir}`);
  for (const file of result.files) console.log(`  ${file}`);
  console.log(`Гейты: ${result.verifiedGates}/${result.gateCount} подтверждено; методика: ${result.methodologyUrl}`);
  return 0;
}

async function runExport(args: string[]): Promise<number> {
  const pipelineName = flagValue(args, "--pipeline");
  if (!pipelineName) {
    console.error("Для export укажите --pipeline <name>.\n");
    console.error(USAGE);
    return 2;
  }
  const out = flagValue(args, "--out");

  initDb();
  try {
    const exported = tasksToPipelineSpec(listTasks(), pipelineName);
    if (exported.spec.steps.length === 0) {
      console.error(`Pipeline «${pipelineName}» не найден в БД.`);
      return 1;
    }
    for (const warning of exported.warnings) console.error(`Предупреждение: ${warning}`);
    const yaml = stringify(exported.spec, { lineWidth: 0 });
    if (out) {
      writeFileSync(out, yaml, "utf8");
      console.log(`Записано: ${out} (шагов: ${exported.spec.steps.length})`);
    } else {
      process.stdout.write(yaml);
    }
    return 0;
  } finally {
    closeDb();
  }
}

async function runApply(args: string[]): Promise<number> {
  const file = requireFile(args);
  const dryRun = args.includes("--dry-run");
  const json = args.includes("--json");

  const parsed = await loadPipelineFile(file);
  if (!parsed.ok || !parsed.spec) {
    printIssueList("Ошибки:", parsed.errors);
    printIssueList("Предупреждения:", parsed.warnings);
    return 1;
  }

  initDb();
  try {
    const plan = planPipelineApply(parsed.spec, listTasks(), {
      resolveWorkspaceId: workspaceResolver(),
    });
    for (const warning of plan.warnings) console.error(`Предупреждение: ${warning}`);

    if (!dryRun) {
      await executePipelineApply(plan, {
        create: persistDefinition,
        update: persistDefinition,
      });
    }

    const summary = {
      pipeline: parsed.spec.name,
      dryRun,
      creates: plan.creates.map((task) => task.name),
      updates: plan.updates.map((entry) => entry.task.name),
      unchanged: plan.unchanged.map((task) => task.name),
      stale: plan.stale.map((task) => task.name),
    };
    if (json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      const verb = dryRun ? "Будет создано" : "Создано";
      console.log(`${verb}: ${summary.creates.length}`);
      console.log(`Обновлено: ${summary.updates.length}`);
      console.log(`Без изменений: ${summary.unchanged.length}`);
      if (summary.stale.length > 0) {
        console.log(`Устаревшие (не удалены): ${summary.stale.join(", ")}`);
      }
      for (const name of summary.creates) console.log(`  + ${name}`);
      for (const name of summary.updates) console.log(`  ~ ${name}`);
    }
    return 0;
  } catch (err) {
    console.error(`Ошибка apply: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    closeDb();
  }
}

function listFlag(args: string[], name: string): string[] | undefined {
  const value = flagValue(args, name);
  if (value === undefined) return undefined;
  const list = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return list.length > 0 ? list : undefined;
}

/**
 * AB-8.2: `agent-steward run <prompt>` — ad-hoc миссия без регистрации в ОС.
 * Проходит тот же runtime, что и задачи: план → маршрут → GATE → ledger.
 */
async function runAdHoc(args: string[]): Promise<number> {
  const valueFlags = new Set([
    "--cwd",
    "--gate",
    "--task-type",
    "--model",
    "--cloud-model",
    "--token-budget",
    "--timeout",
    "--deadline-ms",
    "--policy",
    "--allow-tools",
    "--deny-tools",
    "--session",
    "--session-id",
    "--name",
    "--runner",
    "--runner-image",
    "--runner-host",
    "--runner-user",
    "--runner-sandbox-pids",
    "--runner-sandbox-memory",
    "--runner-sandbox-cpus",
    "--harness",
  ]);
  let prompt: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg.startsWith("--")) {
      if (valueFlags.has(arg)) index++;
      continue;
    }
    prompt = arg;
    break;
  }
  if (!prompt?.trim()) {
    console.error(
      "agent-steward run <prompt> [--cwd <dir>] [--gate <cmd>] [--task-type <type>] " +
        "[--model <model>] [--cloud-model <model>] [--token-budget <n>] [--timeout <sec>] [--deadline-ms <ms>] [--policy hybrid|secure|legacy] " +
        "[--allow-tools a,b] [--deny-tools a,b] [--session new|reuse|last] " +
        "[--session-id ses_...] [--runner local|docker|ssh] [--runner-image <img>] " +
        "[--runner-host <host>] [--runner-user <user>] [--runner-opt-out] [--runner-sandbox] " +
        "[--harness <opencode|dsh-headless|acp|cursor-cli|claude-code|codex|gemini>] " +
        "[--name <name>] [--dry-run] [--json]",
    );
    return 2;
  }

  const json = args.includes("--json");
  const timeoutRaw = flagValue(args, "--timeout");
  const timeoutSeconds = timeoutRaw === undefined ? undefined : Number(timeoutRaw);
  if (timeoutSeconds !== undefined && (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0)) {
    console.error("--timeout должен быть целым положительным числом секунд.");
    return 2;
  }
  // ST-139.1: бюджет токенов миссии (гейтит cloud-эскалацию).
  const tokenBudgetRaw = flagValue(args, "--token-budget");
  const tokenBudget = tokenBudgetRaw === undefined ? undefined : Number(tokenBudgetRaw);
  if (tokenBudget !== undefined && (!Number.isInteger(tokenBudget) || tokenBudget <= 0)) {
    console.error("--token-budget должен быть целым положительным числом.");
    return 2;
  }
  // TI-26 (R5): дедлайн миссии в миллисекундах (deadline-aware cloud-first).
  const deadlineRaw = flagValue(args, "--deadline-ms");
  const deadlineMs = deadlineRaw === undefined ? undefined : Number(deadlineRaw);
  if (deadlineMs !== undefined && (!Number.isFinite(deadlineMs) || deadlineMs <= 0)) {
    console.error("--deadline-ms должен быть положительным числом миллисекунд.");
    return 2;
  }
  const policyRaw = flagValue(args, "--policy");
  if (policyRaw && !["hybrid", "secure", "legacy"].includes(policyRaw)) {
    console.error("--policy должен быть hybrid, secure или legacy.");
    return 2;
  }
  const sessionRaw = flagValue(args, "--session");
  if (sessionRaw && !["new", "reuse", "last"].includes(sessionRaw)) {
    console.error("--session должен быть new, reuse или last.");
    return 2;
  }
  // EX-1.1: выбор транспорта для ad-hoc миссии; неполная конфигурация
  // нормализуется в local через resolveRunner (fail-open, без ошибки).
  const runnerRaw = flagValue(args, "--runner");
  if (runnerRaw && !(RUNNER_KINDS as readonly string[]).includes(runnerRaw)) {
    console.error(`--runner должен быть ${RUNNER_KINDS.join(" | ")}.`);
    return 2;
  }
  // ST-131.2: харнесс ad-hoc миссии; неизвестное значение — ошибка входа (exit 2).
  const harnessRaw = flagValue(args, "--harness");
  if (harnessRaw && !(HARNESS_VALUES as readonly string[]).includes(harnessRaw)) {
    console.error(`--harness должен быть ${HARNESS_VALUES.join(" | ")}.`);
    return 2;
  }
  // SE-1.1: --runner-sandbox включает детерминированный жёсткий профиль
  // (network=none, read-only, cap-drop, no-new-privileges, pids/memory/cpu).
  const sandboxRaw = args.includes("--runner-sandbox");
  const sandboxPidsRaw = flagValue(args, "--runner-sandbox-pids");
  const sandboxMemoryRaw = flagValue(args, "--runner-sandbox-memory");
  const sandboxCpusRaw = flagValue(args, "--runner-sandbox-cpus");
  const sandboxPids = sandboxPidsRaw === undefined ? 256 : Number(sandboxPidsRaw);
  const sandboxCpus = sandboxCpusRaw === undefined ? 1 : Number(sandboxCpusRaw);
  if (sandboxRaw && (!Number.isInteger(sandboxPids) || sandboxPids < 1 || sandboxPids > 4096)) {
    console.error("--runner-sandbox-pids должен быть целым 1..4096.");
    return 2;
  }
  if (sandboxRaw && (!Number.isFinite(sandboxCpus) || sandboxCpus <= 0 || sandboxCpus > 128)) {
    console.error("--runner-sandbox-cpus должен быть числом 0..128.");
    return 2;
  }
  if (sandboxRaw && sandboxMemoryRaw !== undefined && !/^\d+[kmg]$/i.test(sandboxMemoryRaw)) {
    console.error("--runner-sandbox-memory должен быть docker-формата (например 512m).");
    return 2;
  }
  const runner = normalizeRunnerConfig({
    kind: runnerRaw,
    image: flagValue(args, "--runner-image"),
    host: flagValue(args, "--runner-host"),
    user: flagValue(args, "--runner-user"),
    optOut: args.includes("--runner-opt-out") ? true : undefined,
    sandbox: sandboxRaw
      ? {
          network: "none",
          readOnly: true,
          capDropAll: true,
          noNewPrivileges: true,
          pidsLimit: sandboxPids,
          memory: (sandboxMemoryRaw ?? "512m").toLowerCase(),
          cpus: sandboxCpus,
        }
      : undefined,
  });

  const spec: MissionSpec = {
    prompt,
    cwd: flagValue(args, "--cwd"),
    taskName: flagValue(args, "--name"),
    taskType: flagValue(args, "--task-type"),
    model: flagValue(args, "--model"),
    cloudModel: flagValue(args, "--cloud-model"),
    tokenBudget,
    session: sessionRaw as MissionSpec["session"],
    sessionId: flagValue(args, "--session-id"),
    timeoutSeconds,
    deadlineMs,
    gate: flagValue(args, "--gate"),
    gateTimeoutSeconds: undefined,
    policy: policyRaw as MissionSpec["policy"],
    allowedTools: listFlag(args, "--allow-tools"),
    deniedTools: listFlag(args, "--deny-tools"),
    dryRun: args.includes("--dry-run"),
    runner,
    harness: harnessRaw as MissionSpec["harness"],
  };

  initDb();
  try {
    const result = await runMission(spec);
    if (json) {
      console.log(
        JSON.stringify(
          {
            success: result.success,
            dryRun: result.dryRun,
            runId: result.runId,
            status: result.status,
            description: result.description,
            error: result.error,
            logFile: result.logFile,
            steps: result.steps,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(result.description);
      for (const step of result.steps) {
        console.log(`  ${step.stepName}: ${step.status} (attempt ${step.attempt})`);
      }
      if (result.error) console.error(`Ошибка: ${result.error}`);
      if (result.logFile) console.log(`Лог: ${result.logFile}`);
      if (result.runId) console.log(`Запуск: ${result.runId}`);
    }
    return result.success ? 0 : 1;
  } catch (err) {
    console.error(`Ошибка миссии: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    closeDb();
  }
}

/**
 * ST-114.3: запуск npm-установщика без блокировки event loop: прежний
 * `spawnSync` с `stdio:"inherit"` вешал процесс CLI на всё время npm install.
 * Семантика прежняя — тот же вывод в терминал и shell на Windows; наружу
 * возвращаются только статус и ошибка, вызывающий решает про exit code.
 */
function spawnInherited(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ status: number | null; error?: Error }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: "inherit",
        shell: process.platform === "win32",
      });
    } catch (err) {
      resolve({ status: null, error: err instanceof Error ? err : new Error(String(err)) });
      return;
    }
    child.once("error", (err) => resolve({ status: null, error: err }));
    child.once("close", (code) => resolve({ status: code }));
  });
}

/**
 * ST-52: `agent-steward install` — одна команда вместо ручного редактирования
 * конфига. Dry-run не делает сети и не пишет файлы; exit 2 — неверные аргументы,
 * exit 1 — неподдерживаемая версия Node или провал npm, exit 0 — успех.
 * ST-114.3: npm запускается асинхронно (`spawnInherited`).
 */
async function runInstall(args: string[]): Promise<number> {
  const json = args.includes("--json");
  const dryRun = args.includes("--dry-run");
  const lineArg = flagValue(args, "--line");
  const configArg = flagValue(args, "--config");

  let explicitLine: OpenCodeLine | undefined;
  if (lineArg === "1" || lineArg === "v1") explicitLine = "v1";
  else if (lineArg === "2" || lineArg === "v2") explicitLine = "v2";
  else if (lineArg) {
    console.error(`Опция --line принимает 1 (V1) или 2 (V2), получено «${lineArg}».`);
    return 2;
  }

  const cwd = process.cwd();
  const configPath = path.resolve(cwd, configArg ?? "opencode.jsonc");
  let configText: string | null = null;
  try {
    configText = readFileSync(configPath, "utf8");
  } catch {
    configText = null;
  }
  const line: OpenCodeLine = explicitLine ?? detectOpenCodeLine(configText ?? "2");
  const plan = buildInstallPlan({
    nodeVersion: process.version,
    opencodeLine: line,
    configPath,
    cwd,
  });

  if (!plan.ok) {
    if (json) {
      console.log(JSON.stringify({ success: false, exitCode: 1, ...plan }, null, 2));
    } else {
      console.error(plan.reason);
      console.error("Exit code 1: установка прервана до обращения к npm.");
    }
    return 1;
  }

  if (dryRun) {
    const preview = { success: true, exitCode: 0, dryRun: true, ...plan };
    if (json) {
      console.log(JSON.stringify(preview, null, 2));
    } else {
      console.log(renderOneCommandInstall({ line, config: configArg ?? undefined, dryRun: true }));
      for (const check of plan.checks) console.log(`  - ${check}`);
      console.log("Изменения не внесены (--dry-run).");
    }
    return 0;
  }

  const npmRun = await spawnInherited(plan.command[0], plan.command.slice(1), {
    cwd,
    env: { ...process.env, ...plan.env },
  });
  if (npmRun.error || npmRun.status !== 0) {
    const error = npmRun.error?.message ?? `npm завершился с кодом ${npmRun.status ?? "unknown"}`;
    if (json) {
      console.log(JSON.stringify({ success: false, exitCode: 1, error, plan }, null, 2));
    } else {
      console.error(`Exit code 1: установка npm не удалась: ${error}`);
    }
    return 1;
  }

  const before = configText ?? "{\n}\n";
  const after = applyConfigEntry(before, plan.configKey);
  let configUpdated = false;
  if (after !== before) {
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(configPath, after, "utf8");
    configUpdated = true;
  }
  const result = {
    success: true,
    exitCode: 0,
    dryRun: false,
    command: plan.displayCommand,
    configKey: plan.configKey,
    configPath: plan.configPath,
    configCreated: configText === null,
    configUpdated,
    nextSteps: plan.nextSteps,
    oneCommand: renderOneCommandInstall({ line }),
  };
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Exit code 0: ${INSTALL_RESULT_MESSAGE}`);
    console.log(`  npm: ${plan.displayCommand}`);
    console.log(
      `  ${plan.configPath}: "${plan.configKey}": ["agent-steward"]${configUpdated ? "" : " (уже настроено)"}`,
    );
    for (const step of plan.nextSteps) console.log(`  - ${step}`);
  }
  return 0;
}

const INSTALL_RESULT_MESSAGE = "плагин установлен одной командой (ST-52).";

/**
 * ST-129.10: `agent-steward local-model profile <model>`.
 * Профиль строится из встроенного реестра, а живой `/api/show` только уточняет
 * фактический `num_ctx`. Недоступная Ollama не блокирует команду.
 */
async function runLocalModel(args: string[]): Promise<number> {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    console.log(USAGE);
    return subcommand ? 0 : 2;
  }
  if (subcommand === "setup") {
    const setupOptions = parseLocalModelSetupArgs(rest);
    const report = await runLocalModelSetup(setupOptions);
    console.log(setupOptions.json ? JSON.stringify(report, null, 2) : formatSetupReport(report));
    return report.status === "error" ? 1 : 0;
  }
  if (subcommand === "doctor") {
    const probeOptions: LocalModelProbeOptions = parseLocalModelProbeArgs(
      rest.filter((arg) => arg !== "--tools-smoke"),
    );
    if (!rest.includes("--load")) probeOptions.load = false;
    const report = await runLocalModelDoctor({ ...probeOptions, toolsSmoke: rest.includes("--tools-smoke") });
    console.log(probeOptions.json ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
    return report.exitCode;
  }
  if (subcommand === "probe") {
    const probeOptions: LocalModelProbeOptions = parseLocalModelProbeArgs(rest);
    const report = await runLocalModelProbe(probeOptions);
    console.log(probeOptions.json ? JSON.stringify(report, null, 2) : formatProbeReport(report));
    return report.status === "ok" || report.status === "not_loaded" ? 0 : 1;
  }
  if (subcommand === "recommend") {
    // PROD-12: подбор модели под железо; без сети и без обещаний качества.
    // VRAM по умолчанию — бюджет политики; флаги задают подставленное железо.
    const flagOf = (name: string): string | undefined => {
      const index = rest.indexOf(name);
      if (index === -1) return undefined;
      const value = rest[index + 1];
      return value && !value.startsWith("-") ? value : undefined;
    };
    const positiveNumber = (raw: string | undefined): number | null => {
      if (raw === undefined) return null;
      const parsed = Number(raw);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    };
    const vramBytesFlag = flagOf("--vram-bytes");
    const vramGibFlag = flagOf("--vram-gib");
    const ramGibFlag = flagOf("--ram-gib");
    const vramBytes = vramBytesFlag !== undefined ? positiveNumber(vramBytesFlag) : null;
    const vramGib = vramGibFlag !== undefined ? positiveNumber(vramGibFlag) : null;
    const ramGib = ramGibFlag !== undefined ? positiveNumber(ramGibFlag) : null;
    if (
      (vramBytesFlag !== undefined && vramBytes === null) ||
      (vramGibFlag !== undefined && vramGib === null) ||
      (ramGibFlag !== undefined && ramGib === null)
    ) {
      console.error("local-model recommend: --vram-bytes/--vram-gib/--ram-gib требуют положительного числа.\n");
      console.error(USAGE);
      return 2;
    }
    const input: HardwareProfileInput = {};
    if (vramBytes !== null) input.vramBytes = Math.floor(vramBytes);
    else if (vramGib !== null) input.vramBytes = Math.floor(vramGib * 1024 ** 3);
    if (ramGib !== null) input.totalMemBytes = Math.floor(ramGib * 1024 ** 3);
    input.taskClass = flagOf("--task-class") ?? null;
    const report = await createLocalModelRecommendationRuntime({ env: process.env }).getHardwareFit(input);
    console.log(
      rest.includes("--json") ? JSON.stringify(report, null, 2) : formatLocalModelRecommendationHuman(report),
    );
    return report.recommended ? 0 : 1;
  }
  if (subcommand !== "profile") {
    console.error(
      `Неизвестная подкоманда local-model «${subcommand}». Доступно: profile, setup, probe, doctor, recommend.\n`,
    );
    console.error(USAGE);
    return 2;
  }
  const model = rest.find((arg) => !arg.startsWith("-"));
  if (!model) {
    console.error("Для local-model profile укажите модель, например ollama/mimo-v2.6:9b.\n");
    console.error(USAGE);
    return 2;
  }

  const policy = resolveLocalCtxPolicy(process.env);
  const showName = /^(ollama|lmstudio|local|llamacpp|vllm)\//i.test(model) ? model.replace(/^[^/]+\//, "") : model;
  let numCtx: number | null = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), policy.timeoutMs);
  try {
    const response = await fetch(`${policy.ollamaBaseUrl}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: showName }),
      signal: controller.signal,
    });
    if (response.ok) numCtx = parseOllamaShow(await response.json()).numCtx;
  } catch {
    // Fail-open: встроенный профиль остаётся доступен без Ollama.
  } finally {
    clearTimeout(timer);
  }

  const profile = resolveModelProfile(model, { numCtx });
  if (!profile) {
    console.error(`Не удалось построить профиль для «${model}».`);
    return 1;
  }
  if (rest.includes("--json")) {
    console.log(JSON.stringify(formatModelProfileJson(profile), null, 2));
  } else {
    console.log(formatModelProfile(profile));
  }
  return 0;
}

/** ST-129.6: сводка JSONL и обновление таблицы без запуска моделей. */
async function runAb(args: string[]): Promise<number> {
  const command = args[0];
  const rest = args.slice(1);
  if (command !== "report") {
    console.error("ab: поддерживается только `agent-steward ab report --input <jsonl> [--doc <md>] [--json]`.");
    console.error(USAGE);
    return 2;
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const input = flagValue(rest, "--input");
  if (!input) {
    console.error("ab report: укажите --input <jsonl>.");
    return 2;
  }
  let text: string;
  try {
    text = readFileSync(input, "utf8");
  } catch (err) {
    console.error(`ab report: не удалось прочитать «${input}»: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const parsed = parseAbJsonl(text);
  const rows = summarizeAbRecords(parsed.records);
  const table = renderAbTable(rows);
  const doc = flagValue(rest, "--doc");
  if (doc) {
    try {
      let markdown = "";
      try {
        markdown = readFileSync(doc, "utf8");
      } catch {
        markdown = "";
      }
      mkdirSync(path.dirname(path.resolve(doc)), { recursive: true });
      writeFileSync(doc, replaceAbTable(markdown, table), "utf8");
    } catch (err) {
      console.error(`ab report: не удалось обновить «${doc}»: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
  if (rest.includes("--json")) {
    console.log(JSON.stringify({ records: parsed.records.length, errors: parsed.errors, rows }, null, 2));
  } else {
    console.log(table);
    if (parsed.errors.length > 0) {
      console.error(`ab report: ${parsed.errors.length} битых строк(и) в ${input}.`);
    }
    console.log(`\n${formatAbSummaryText(rows)}`);
  }
  return parsed.errors.length > 0 ? 1 : 0;
}

/** ST-121.3: экспорт gate-passed прогонов в JSONL для локального дообучения. */
function runDataset(args: string[]): number {
  const command = args[0];
  const rest = args.slice(1);
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(USAGE);
    return 0;
  }
  if (command !== "export") {
    console.error("dataset: поддерживается только `agent-steward dataset export ...` (ST-121.3).");
    console.error(USAGE);
    return 2;
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const rawDays = flagValue(rest, "--days");
  const rawLimit = flagValue(rest, "--limit");
  const days = rawDays === undefined ? undefined : Math.floor(Number(rawDays));
  const limit = rawLimit === undefined ? undefined : Math.floor(Number(rawLimit));
  if (days !== undefined && (!Number.isFinite(days) || days < 1)) {
    console.error("dataset export: --days должен быть положительным числом.");
    return 2;
  }
  if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
    console.error("dataset export: --limit должен быть положительным числом.");
    return 2;
  }
  const out = flagValue(rest, "--out");
  const strict = rest.includes("--strict");
  let gateOutcomes: ReturnType<typeof listAllGateOutcomes> = [];
  let tasks: { name: string; prompt: string }[] = [];
  let opened = false;
  try {
    initDb();
    opened = true;
    gateOutcomes = listAllGateOutcomes();
    tasks = listTasks()
      .filter((task) => Boolean(task.prompt?.trim()))
      .map((task) => ({ name: task.name, prompt: task.prompt }));
  } catch (err) {
    console.error(`dataset export: не удалось прочитать БД: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    if (opened) closeDb();
  }
  const result = buildDatasetExport({
    gateOutcomes,
    tasks,
    options: {
      days,
      limit,
      taskName: flagValue(rest, "--task"),
      model: flagValue(rest, "--model"),
      strict,
      readEvidence: (file) => {
        try {
          return readFileSync(file, "utf8");
        } catch {
          return null;
        }
      },
    },
  });
  const jsonl = toDatasetJsonl(result.samples);
  const summary = formatDatasetExportSummary(result);
  if (out) {
    const target = path.resolve(out);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, jsonl, "utf8");
    if (rest.includes("--json")) {
      console.log(JSON.stringify({ ...result, samples: undefined, out: target }, null, 2));
    } else {
      console.error(`${summary}\nфайл: ${target}`);
    }
  } else if (rest.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    process.stdout.write(jsonl);
    console.error(summary);
  }
  return 0;
}

/** PROD-13: scoped USD-бюджеты, оценка и provider health (CLI). */
function runProviderBudget(args: string[]): number {
  const command = args[0];
  const rest = args.slice(1);
  if (command === "--help" || command === "-h" || command === "help" || command === undefined) {
    console.log(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (!["status", "set", "clear", "estimate", "health"].includes(command)) {
    console.error(`provider-budget: неизвестная подкоманда «${command}».`);
    console.error(USAGE);
    return 2;
  }
  const json = rest.includes("--json");
  const identity = (): ProviderBudgetIdentity => ({
    taskName: flagValue(rest, "--task") ?? null,
    stepName: flagValue(rest, "--step") ?? null,
    taskClass: flagValue(rest, "--task-class") ?? null,
    workspaceId: flagValue(rest, "--workspace") ?? null,
    repoHash: flagValue(rest, "--repo-hash") ?? null,
    providerId: flagValue(rest, "--provider") ?? null,
  });
  let opened = false;
  try {
    initDb();
    opened = true;
    if (command === "set") {
      const scopeRaw = flagValue(rest, "--scope");
      const key = flagValue(rest, "--key");
      const usdRaw = flagValue(rest, "--usd");
      const windowRaw = flagValue(rest, "--window-days");
      if (!scopeRaw || !key || usdRaw === undefined) {
        console.error("provider-budget set: нужны --scope, --key и --usd.");
        return 2;
      }
      if (scopeRaw !== "task" && scopeRaw !== "workspace" && scopeRaw !== "taskClass") {
        console.error("provider-budget set: --scope должен быть task|workspace|taskClass.");
        return 2;
      }
      const usdCap = Number(usdRaw);
      if (!Number.isFinite(usdCap) || usdCap < 0) {
        console.error("provider-budget set: --usd должно быть числом ≥0.");
        return 2;
      }
      const windowDays = windowRaw === undefined ? 30 : Number(windowRaw);
      if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > 90) {
        console.error("provider-budget set: --window-days должно быть целым 1..90.");
        return 2;
      }
      let config;
      try {
        config = upsertScopedLimit({ scope: scopeRaw, key, usdCap, windowDays });
      } catch (err) {
        console.error(`provider-budget set: ${err instanceof Error ? err.message : String(err)}`);
        return 2;
      }
      if (json) console.log(JSON.stringify({ schemaVersion: PROVIDER_BUDGETS_SCHEMA_VERSION, config }, null, 2));
      else console.log(`Scoped USD-лимит задан: ${scopeRaw} ${key} ≤ ${usdCap} USD за ${windowDays} дн.`);
      return 0;
    }
    if (command === "clear") {
      const scopeRaw = flagValue(rest, "--scope");
      const key = flagValue(rest, "--key");
      if ((scopeRaw && !key) || (key && !scopeRaw)) {
        console.error("provider-budget clear: --scope и --key указываются вместе (или ничего).");
        return 2;
      }
      if (scopeRaw && scopeRaw !== "task" && scopeRaw !== "workspace" && scopeRaw !== "taskClass") {
        console.error("provider-budget clear: --scope должен быть task|workspace|taskClass.");
        return 2;
      }
      const config =
        scopeRaw && key ? removeScopedLimit(scopeRaw as ScopedBudgetScope, key) : clearProviderBudgetsConfig();
      if (json) console.log(JSON.stringify({ schemaVersion: PROVIDER_BUDGETS_SCHEMA_VERSION, config }, null, 2));
      else console.log(`Scoped USD-лимиты очищены${scopeRaw && key ? `: ${scopeRaw} ${key}` : ""}.`);
      return 0;
    }
    if (command === "health") {
      const report = buildProviderBudgetReport(createProviderBudgetEnvironment());
      if (json) {
        console.log(
          JSON.stringify(
            {
              schemaVersion: PROVIDER_BUDGETS_SCHEMA_VERSION,
              providers: report.providers,
              available: report.available,
              error: report.error,
            },
            null,
            2,
          ),
        );
      } else if (report.providers.length === 0) {
        console.log("Provider health: провайдеров в ledger/cooldown нет.");
      } else {
        for (const p of report.providers) {
          console.log(
            `${p.providerId}: ${p.status} · ошибок подряд ${p.consecutiveErrors}` +
              `${p.cooldownUntil ? ` · cooldown до ${p.cooldownUntil}` : ""}` +
              `${p.lastError ? ` · последняя ошибка: ${p.lastError}` : ""}`,
          );
        }
      }
      return report.providers.some((p) => p.status === "cooldown") ? 1 : 0;
    }
    if (command === "estimate") {
      const report = buildProviderBudgetReport(createProviderBudgetEnvironment(), identity());
      const est = report.estimate;
      if (!est) {
        console.error("provider-budget estimate: укажите хотя бы один фильтр (--task/--task-class/--workspace/…).");
        return 2;
      }
      if (json) console.log(JSON.stringify(est, null, 2));
      else {
        const iv = est.intervalUsd;
        console.log(
          `Оценка (${est.status}, уверенность ${est.confidence}, окно ${est.windowDays} дн.): ` +
            (iv ? `$${iv.min}…$${iv.max} (медиана $${iv.median}, p75 $${iv.p75})` : "данных нет") +
            ` · знаменатель: cloud ${est.denominator.cloudRowsInWindow}, с ценой ${est.denominator.knownCostRows}, без цены ${est.denominator.unknownCostRows}, выборка ${est.denominator.sampleCount}. Оценка — не факт.`,
        );
      }
      return est.status === "estimated" ? 0 : 1;
    }
    // status
    const report = buildProviderBudgetReport(createProviderBudgetEnvironment(), identity());
    if (json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(
        `Scoped-лимитов: ${report.config.limits.length} · global: неделя ${report.global.summary?.spentWeekUsd ?? "—"}/${report.global.config.weeklyUsdCap ?? "—"} USD, месяц ${report.global.summary?.spentMonthUsd ?? "—"}/${report.global.config.monthlyUsdCap ?? "—"} USD` +
          `${report.global.evaluation?.holdCloud ? " (удержание)" : ""}`,
      );
      for (const c of report.scopedChecks) {
        console.log(
          `${c.scope} ${c.key}: ${c.totalUsd}/${c.usdCap} USD за ${c.windowDays} дн.` +
            `${c.reason ? ` · ${c.reason}` : ""}${c.unverifiable ? ` · непроверяемо: ${c.unknownCount} строк без цены` : ""}`,
        );
      }
      for (const p of report.providers) {
        if (p.status === "cooldown" || p.status === "half-open") {
          console.log(`Provider ${p.providerId}: ${p.status}${p.lastError ? ` · ${p.lastError}` : ""}`);
        }
      }
      console.log(
        `Знаменатель: gate-строк ${report.denominator.gateRows}, cloud ${report.denominator.cloudRows}, joined с run ${report.denominator.runJoinedRows}.`,
      );
      if (report.error) console.log(`Ошибка источника: ${report.error}`);
    }
    const held =
      report.global.evaluation?.holdCloud === true || report.scopedChecks.some((c) => c.hold || c.holdUnknown);
    return report.available && !held ? 0 : 1;
  } catch (err) {
    console.error(`provider-budget ${command}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    if (opened) closeDb();
  }
}

/** PROD-14: минимальная проверка shell-строки гейта — незакрытые кавычки не должны попадать в задачу. */
function gateShellHasBalancedQuotes(shell: string): boolean {
  let single = 0;
  let double = 0;
  for (let i = 0; i < shell.length; i += 1) {
    if (shell[i] === "\\") {
      i += 1;
    } else if (shell[i] === "'") {
      single += 1;
    } else if (shell[i] === '"') {
      double += 1;
    }
  }
  return single % 2 === 0 && double % 2 === 0;
}

/** PROD-16: read-only браузер cross-run памяти — источник, дата, вес, порог. */
async function runMemoryBrowser(args: string[]): Promise<number> {
  const command = args[0];
  const rest = args.slice(1);
  if (command === "--help" || command === "-h" || command === "help" || command === undefined) {
    console.log(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (!["list", "search", "inspect", "inject"].includes(command)) {
    console.error(`memory-browser: неизвестная подкоманда «${command}».`);
    return 2;
  }
  const json = rest.includes("--json");
  const scope = flagValue(rest, "--scope");
  const key = flagValue(rest, "--key");
  const query = flagValue(rest, "--query");
  if (scope !== undefined && (!scope.trim() || scope.length > 64)) {
    console.error("memory-browser: --scope должен быть непустой строкой до 64 символов.");
    return 2;
  }
  if (key !== undefined && (!key.trim() || key.length > 64)) {
    console.error("memory-browser: --key должен быть непустой строкой до 64 символов.");
    return 2;
  }
  if ((command === "search" || command === "inject") && (!query || !query.trim())) {
    console.error(`memory-browser ${command}: нужен --query <text>.`);
    return 2;
  }
  const readNumber = (name: string, min: number, max: number, integer: boolean): number | undefined => {
    const raw = flagValue(rest, name);
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
      throw new Error(`${name}: ожидается ${integer ? "целое " : ""}в диапазоне ${min}..${max}`);
    }
    return value;
  };
  let topK: number | undefined;
  let threshold: number | undefined;
  try {
    topK = readNumber("--top-k", 1, 50, true);
    threshold = readNumber("--threshold", 0, 1, false);
  } catch (err) {
    console.error(`memory-browser ${command}: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const deps = createMemoryBrowserEnvironment();
  const report = buildMemoryBrowserReport(deps, { scope, key, query, topK, threshold });
  if (!report.available) {
    if (json) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: report.schemaVersion,
            generatedAt: report.generatedAt,
            available: false,
            error: report.error,
          },
          null,
          2,
        ),
      );
    } else {
      console.error(`memory-browser ${command}: ${report.error ?? "хранилище недоступно"}`);
    }
    return 1;
  }
  if (command === "inspect") {
    const context = compileVisibleMemoryContext(deps, { scope, key });
    if (json) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: report.schemaVersion,
            generatedAt: report.generatedAt,
            available: true,
            storePath: report.storePath,
            total: report.total,
            valid: report.valid,
            invalid: report.invalid,
            entries: report.entries,
            invalidEntries: report.invalidEntries,
            context,
            denominator: report.denominator,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`Память: ${report.entries.length} показано из ${report.valid} валидных (всего ${report.total})`);
      console.log(`Хранилище: ${report.storePath}`);
      for (const entry of report.entries) {
        console.log(
          `- ${entry.scope}/${entry.key} [${entry.memoryKind}] ${entry.value} — источник ${entry.sourceRunId}, обновлено ${entry.updatedAt}, hits=${entry.hits}, gatePassed=${entry.gatePassed}, вес=${entry.weight}${entry.weightStale ? " (низкий)" : ""}`,
        );
      }
      for (const bad of report.invalidEntries) {
        console.log(`- невалидно: ${bad.key} — ${bad.reason}`);
      }
      console.log(`Контекст памяти: записей=${context.entries.length}, пропущено=${context.skipped.length}`);
    }
    return report.entries.length > 0 ? 0 : 1;
  }
  const injectionOk = report.injection !== null && report.injection.entries.length > 0;
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return command === "inject" ? (injectionOk ? 0 : 1) : 0;
  }
  console.log(
    `Память: показано ${report.entries.length}, валидных ${report.valid}, невалидных ${report.invalid} (всего ${report.total}); хранилище ${report.storePath}`,
  );
  for (const entry of report.entries) {
    console.log(
      `- ${entry.scope}/${entry.key} [${entry.memoryKind}] ${entry.value} — источник ${entry.sourceRunId}, обновлено ${entry.updatedAt}, hits=${entry.hits}, gatePassed=${entry.gatePassed}, вес=${entry.weight}`,
    );
  }
  for (const bad of report.invalidEntries) {
    console.log(`- невалидно: ${bad.key} — ${bad.reason}`);
  }
  if (command === "search") {
    console.log(
      `Поиск «${query ?? ""}»: совпадений ${report.matches.length} из ${report.denominator.searchCandidates} (порог ${report.denominator.threshold}, topK ${report.denominator.topK})`,
    );
    for (const match of report.matches) {
      console.log(`- ${match.id} score=${match.score} термины=${match.matchedTerms.join(",") || "—"}`);
    }
  }
  if (command === "inject") {
    const ctx = report.injection;
    console.log(
      `Инъекция «${query ?? ""}»: записей ${ctx?.entries.length ?? 0} из ${report.denominator.searchCandidates} кандидатов (порог ${report.denominator.threshold}, пропущено ${ctx?.skipped.length ?? 0}) — оценка, не факт.`,
    );
    if (ctx) console.log(ctx.prompt);
    return injectionOk ? 0 : 1;
  }
  return 0;
}

/** PROD-14: interop с automations хоста — расписание остаётся у хоста. */
async function runHostAutomation(args: string[]): Promise<number> {
  const command = args[0];
  const rest = args.slice(1);
  if (command === "--help" || command === "-h" || command === "help" || command === undefined) {
    console.log(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (!["detect", "plan", "adopt", "evidence"].includes(command)) {
    console.error(`host-automation: неизвестная подкоманда «${command}».`);
    return 2;
  }
  const json = rest.includes("--json");
  const from = flagValue(rest, "--from");
  if (!from) {
    console.error("host-automation: нужен --from <automation-list.json> (снимок automation.list хоста).");
    return 2;
  }
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(readFileSync(from, "utf8"));
  } catch (err) {
    console.error(`host-automation: не удалось прочитать ${from}: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const gateShell = flagValue(rest, "--gate-shell") ?? null;
  if ((command === "plan" || command === "adopt") && gateShell) {
    const gate = normalizeGateSpec({ shell: gateShell });
    if (!gate.ok || !gateShellHasBalancedQuotes(gateShell)) {
      const details = "errors" in gate ? gate.errors.join("; ") : "";
      console.error(`host-automation: неверный --gate-shell: ${details || "незакрытая кавычка"}`);
      return 2;
    }
  }
  if (command === "adopt" && !gateShell) {
    console.error("host-automation adopt: нужен --gate-shell (иначе verified-статус невозможен).");
    return 2;
  }
  let opened = false;
  try {
    initDb();
    opened = true;
    const deps = {
      now: () => new Date(),
      listTaskNames: () => listTasks().map((task) => task.name),
      listGateOutcomes: () => listAllGateOutcomes(),
      listOverlayBindings,
      saveAdoptedTask: (definition: TaskDefinition): boolean => {
        if (getTask(definition.name)) return false;
        void saveTaskDefinition(definition);
        return true;
      },
      saveOverlayBinding: (binding: OverlayBinding): void => upsertOverlayBinding(binding),
    };
    const report =
      command === "adopt"
        ? adoptHostAutomations(deps, snapshot, gateShell)
        : buildHostAutomationInteropReport(deps, snapshot, from, gateShell);
    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `host-automation ${command}: schemaVersion=${HOST_AUTOMATION_INTEROP_SCHEMA_VERSION} хостов=${report.hostAutomationCount} готово=${report.readyCount} дублей=${report.duplicateCount}${report.available ? "" : ` ошибка=${report.error ?? "неизвестно"}`}`,
      );
      for (const entry of report.entries) {
        const a = entry.adoption;
        const evidence = entry.evidence ? `${entry.evidence.verdict}/${entry.evidence.outcomeKey}` : "нет";
        console.log(
          `  ${entry.automation.id} ${entry.automation.name} → ${a.taskName} [расписание: хост, ${a.scheduleOwner}] [gate: ${a.gate ? "есть" : "нет"}] [adopt: ${a.alreadyAdopted ? "есть" : "нет"}] [ledger: ${evidence}]`,
        );
      }
      console.log("Расписание принадлежит хосту: steward не создаёт scheduler-задачи и не дублирует триггеры.");
    }
    return report.available ? 0 : 1;
  } catch (err) {
    console.error(`host-automation ${command}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    if (opened) closeDb();
  }
}

/** PROD-23: watchdog «dead man's switch» (heartbeat/ноль элементов). */
async function runWatchdog(args: string[]): Promise<number> {
  const command = args[0];
  const rest = args.slice(1);
  if (command === "--help" || command === "-h" || command === "help" || command === undefined) {
    console.log(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (!["status", "beat", "set", "remove", "clear", "check"].includes(command)) {
    console.error(`watchdog: неизвестная подкоманда «${command}».`);
    console.error(USAGE);
    return 2;
  }
  const json = rest.includes("--json");
  let opened = false;
  try {
    initDb();
    opened = true;
    if (command === "beat") {
      const key = flagValue(rest, "--key");
      if (!key) {
        console.error("watchdog beat: нужен --key.");
        return 2;
      }
      const state = recordWatchdogHeartbeat(key);
      if (json) console.log(JSON.stringify({ schemaVersion: WATCHDOG_SCHEMA_VERSION, key, state }, null, 2));
      else console.log(`Heartbeat записан: ${key} (всего ${state.beats}).`);
      return 0;
    }
    if (command === "set") {
      const key = flagValue(rest, "--key");
      if (!key) {
        console.error("watchdog set: нужен --key.");
        return 2;
      }
      const current = getWatchdogConfig();
      const enabledRaw = flagValue(rest, "--enabled");
      if (enabledRaw !== undefined && enabledRaw !== "on" && enabledRaw !== "off") {
        console.error("watchdog set: --enabled должен быть on|off.");
        return 2;
      }
      const watcher = {
        key,
        taskName: flagValue(rest, "--task") ?? null,
        workspaceId: flagValue(rest, "--workspace") ?? null,
      };
      const existing = current.watchers.filter((w) => w.key !== key);
      existing.push(watcher);
      const config = setWatchdogConfig({
        enabled: enabledRaw === undefined ? true : enabledRaw === "on",
        heartbeatTimeoutMinutes: Number(flagValue(rest, "--heartbeat-timeout") ?? current.heartbeatTimeoutMinutes),
        zeroItemsWindowMinutes: Number(flagValue(rest, "--window") ?? current.zeroItemsWindowMinutes),
        minProcessedItems: Number(flagValue(rest, "--min-items") ?? current.minProcessedItems),
        watchers: existing,
      });
      if (json) console.log(JSON.stringify({ schemaVersion: WATCHDOG_SCHEMA_VERSION, config }, null, 2));
      else console.log(`Watchdog: задача «${key}» под наблюдением (включено: ${config.enabled}).`);
      return 0;
    }
    if (command === "remove") {
      const key = flagValue(rest, "--key");
      if (!key) {
        console.error("watchdog remove: нужен --key.");
        return 2;
      }
      const current = getWatchdogConfig();
      const config = setWatchdogConfig({ ...current, watchers: current.watchers.filter((w) => w.key !== key) });
      const states = getWatchdogHeartbeats();
      if (states[key]) {
        delete states[key];
        setWatchdogHeartbeats(states);
      }
      if (json) console.log(JSON.stringify({ schemaVersion: WATCHDOG_SCHEMA_VERSION, config }, null, 2));
      else console.log(`Watchdog: задача «${key}» снята с наблюдения.`);
      return 0;
    }
    if (command === "clear") {
      const config = clearWatchdogConfig();
      clearWatchdogHeartbeats();
      if (json) console.log(JSON.stringify({ schemaVersion: WATCHDOG_SCHEMA_VERSION, config }, null, 2));
      else console.log("Watchdog: конфиг и heartbeat очищены.");
      return 0;
    }
    // status / check
    const report = buildWatchdogReport(createWatchdogEnvironment());
    if (json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(
        `Watchdog: ${report.enabled ? (report.healthy ? "здорово" : "ТРЕВОГА") : "выключен"} · ` +
          `heartbeat ${report.config.heartbeatTimeoutMinutes} мин · окно ${report.config.zeroItemsWindowMinutes} мин · ` +
          `минимум ${report.config.minProcessedItems} элементов.`,
      );
      for (const w of report.watchers) {
        console.log(
          `  ${w.key}: ${w.healthy ? "жив" : "алерт"} · heartbeat ` +
            `${w.secondsSinceBeat === null ? "никогда" : `${w.secondsSinceBeat} с назад`}` +
            ` · обработано ${w.processedCount}/${w.minProcessedItems}` +
            `${w.primaryReason ? ` · ${w.primaryReason}` : ""}`,
        );
      }
      if (report.error) console.log(`Ошибка источника: ${report.error}`);
    }
    if (command === "check" && rest.includes("--notify") && report.alertNeeded) {
      try {
        const { notifyWatchdog } = await import("./notifications.js");
        await Promise.all(
          report.watchers
            .filter((w) => w.alertNeeded)
            .map((w) =>
              notifyWatchdog({
                primaryReason: w.primaryReason,
                reasons: w.reasons,
                key: w.key,
                secondsSinceBeat: w.secondsSinceBeat,
                processedCount: w.processedCount,
                minProcessedItems: w.minProcessedItems,
                zeroItemsWindowMinutes: w.zeroItemsWindowMinutes,
              }),
            ),
        );
      } catch (err) {
        // fail-open: недоступность канала уведомлений не ломает проверку.
        console.error(`watchdog check: алерт не доставлен: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return report.available && !report.alertNeeded ? 0 : 1;
  } catch (err) {
    console.error(`watchdog ${command}: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  } finally {
    if (opened) closeDb();
  }
}

/** HYB-4.2: persisted hybrid-политика (show/set/clear) в SQLite settings. */
function runHybridPolicy(args: string[]): number {
  const command = args[0];
  const rest = args.slice(1);
  if (command === "--help" || command === "-h" || command === "help" || command === undefined) {
    console.log(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (
    command !== "show" &&
    command !== "set" &&
    command !== "clear" &&
    command !== "router-v2" &&
    command !== "cloud-spend-cap" &&
    command !== "routing"
  ) {
    console.error(`hybrid-policy: неизвестная подкоманда «${command}».`);
    console.error(USAGE);
    return 2;
  }
  const json = rest.includes("--json");
  let opened = false;
  try {
    initDb();
    opened = true;
    if (command === "router-v2") {
      const enable = rest.includes("--enable");
      const disable = rest.includes("--disable");
      if (enable === disable) {
        console.error("hybrid-policy router-v2: укажите ровно один флаг --enable или --disable.");
        return 2;
      }
      setHybridRouterV2EnforceEnabled(enable);
      const enabled = isHybridRouterV2EnforceEnabled();
      if (json) console.log(JSON.stringify({ enabled }));
      else
        console.log(`Router v2 enforce: ${enabled ? "включён" : "выключен"} (гейт остаётся закрытым до shadow-win).`);
      return 0;
    }
    if (command === "cloud-spend-cap") {
      // TI-29: владелец задаёт денежные cap; без флагов — показать текущий.
      let config = getCloudSpendCapConfig();
      if (rest.includes("--clear")) {
        config = clearCloudSpendCapConfig();
      } else if (
        flagValue(rest, "--weekly") !== undefined ||
        flagValue(rest, "--monthly") !== undefined ||
        flagValue(rest, "--unknown-share-max") !== undefined
      ) {
        const weeklyRaw = flagValue(rest, "--weekly");
        const monthlyRaw = flagValue(rest, "--monthly");
        const unknownRaw = flagValue(rest, "--unknown-share-max");
        const unknownShareMax =
          unknownRaw === undefined
            ? config.unknownShareMax
            : ["none", "null", "off"].includes(unknownRaw.toLowerCase())
              ? null
              : Number(unknownRaw);
        if (
          typeof unknownShareMax === "number" &&
          (!Number.isFinite(unknownShareMax) || unknownShareMax < 0 || unknownShareMax > 1)
        ) {
          throw new Error("--unknown-share-max: ожидается число 0..1 или none.");
        }
        config = setCloudSpendCapConfig({
          weeklyUsdCap: weeklyRaw === undefined ? config.weeklyUsdCap : Number(weeklyRaw),
          monthlyUsdCap: monthlyRaw === undefined ? config.monthlyUsdCap : Number(monthlyRaw),
          unknownShareMax,
        });
      }
      if (json) console.log(JSON.stringify({ config }, null, 2));
      else console.log(JSON.stringify(config, null, 2));
      return 0;
    }
    if (command === "routing") {
      // R5: persisted-конфиг explore/abstain/deadline/cache/vram. Без флагов — показать.
      const parseBool = (name: string): boolean | undefined => {
        const raw = flagValue(rest, name);
        if (raw === undefined) return undefined;
        if (["on", "true", "1", "enable", "enabled", "yes"].includes(raw.toLowerCase())) return true;
        if (["off", "false", "0", "disable", "disabled", "no"].includes(raw.toLowerCase())) return false;
        throw new Error(`${name}: ожидается on или off.`);
      };
      const parseNumber = (name: string): number | undefined => {
        const raw = flagValue(rest, name);
        if (raw === undefined) return undefined;
        const n = Number(raw);
        if (!Number.isFinite(n)) throw new Error(`${name}: ожидается число.`);
        return n;
      };
      const parseNullableNumber = (name: string): number | null | undefined => {
        const raw = flagValue(rest, name);
        if (raw === undefined) return undefined;
        if (["none", "null", "off"].includes(raw.toLowerCase())) return null;
        const n = Number(raw);
        if (!Number.isFinite(n)) throw new Error(`${name}: ожидается число или none.`);
        return n;
      };
      let config = getRoutingConfig();
      if (rest.includes("--clear")) {
        config = clearRoutingConfig();
      } else {
        const exploreEnabled = parseBool("--explore");
        const explorePolicy = flagValue(rest, "--explore-policy");
        if (explorePolicy !== undefined && explorePolicy !== "epsilon-greedy" && explorePolicy !== "thompson") {
          throw new Error("--explore-policy: ожидается epsilon-greedy или thompson.");
        }
        const epsilon = parseNumber("--epsilon");
        const maxRuns = parseNumber("--max-runs");
        const windowRuns = parseNumber("--window-runs");
        const maxTokens = parseNumber("--max-tokens");
        const nearLimitRuns = parseNumber("--near-limit-runs");
        const maxCostUsd = parseNullableNumber("--max-cost-usd");
        const deadlineAware = parseBool("--deadline-aware");
        const abstain = parseBool("--abstain");
        const betaCiWidthMax = parseNullableNumber("--beta-ci-width-max");
        const cacheMarkRaw = flagValue(rest, "--provider-cache-mark");
        const providerCacheMark =
          cacheMarkRaw === undefined
            ? undefined
            : ["none", "null"].includes(cacheMarkRaw.toLowerCase())
              ? null
              : cacheMarkRaw;
        const vramProbe = parseBool("--vram-probe");
        const hasUpdate =
          exploreEnabled !== undefined ||
          explorePolicy !== undefined ||
          epsilon !== undefined ||
          maxRuns !== undefined ||
          windowRuns !== undefined ||
          maxTokens !== undefined ||
          nearLimitRuns !== undefined ||
          maxCostUsd !== undefined ||
          deadlineAware !== undefined ||
          abstain !== undefined ||
          betaCiWidthMax !== undefined ||
          providerCacheMark !== undefined ||
          vramProbe !== undefined;
        if (hasUpdate) {
          config = updateRoutingConfig({
            exploreBudget: {
              ...(exploreEnabled !== undefined ? { enabled: exploreEnabled } : {}),
              ...(explorePolicy !== undefined ? { policy: explorePolicy } : {}),
              ...(epsilon !== undefined ? { epsilon } : {}),
              ...(maxRuns !== undefined ? { maxRuns } : {}),
              ...(windowRuns !== undefined ? { windowRuns } : {}),
              ...(maxTokens !== undefined ? { maxTokens } : {}),
              ...(nearLimitRuns !== undefined ? { nearLimitRuns } : {}),
              ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
            },
            ...(deadlineAware !== undefined ? { deadlineAware } : {}),
            ...(abstain !== undefined ? { uncertaintyAbstain: abstain } : {}),
            ...(betaCiWidthMax !== undefined ? { betaCiWidthMax } : {}),
            ...(providerCacheMark !== undefined ? { providerCacheMark } : {}),
            ...(vramProbe !== undefined ? { vramProbe } : {}),
          });
        }
      }
      if (json) console.log(JSON.stringify({ config }, null, 2));
      else console.log(JSON.stringify(config, null, 2));
      return 0;
    }
    if (command === "show") {
      const policy = loadHybridPolicy();
      if (json) console.log(JSON.stringify({ policy, source: policy ? "persisted" : "none" }, null, 2));
      else if (policy) console.log(JSON.stringify(policy, null, 2));
      else console.log("hybrid-политика не задана (persisted отсутствует; weekly использует дефолт).");
      return 0;
    }
    if (command === "clear") {
      clearHybridPolicy();
      if (json) console.log(JSON.stringify({ cleared: true }));
      else console.log("hybrid-политика очищена.");
      return 0;
    }
    // set
    const input = flagValue(rest, "--input");
    if (!input) {
      console.error("hybrid-policy set: нужен --input <policy.json>.");
      return 2;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path.resolve(input), "utf8"));
    } catch (err) {
      console.error(
        `hybrid-policy set: не удалось прочитать ${input}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 1;
    }
    const saved = saveHybridPolicy(raw);
    if (json) console.log(JSON.stringify({ policy: saved }, null, 2));
    else console.log(JSON.stringify(saved, null, 2));
    return 0;
  } catch (err) {
    console.error(`hybrid-policy ${command}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    if (opened) closeDb();
  }
}

/** ST-121.4: еженедельный отчёт о компаундинге локальной модели. */
function runReport(args: string[]): number {
  const command = args[0];
  const rest = args.slice(1);
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(USAGE);
    return 0;
  }
  if (command !== "weekly") {
    console.error("report: поддерживается только `agent-steward report weekly ...` (ST-121.4).");
    console.error(USAGE);
    return 2;
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const rawWeeks = flagValue(rest, "--weeks");
  const weeks = rawWeeks === undefined ? undefined : Math.floor(Number(rawWeeks));
  if (weeks !== undefined && (!Number.isFinite(weeks) || weeks < 1)) {
    console.error("report weekly: --weeks должен быть положительным числом.");
    return 2;
  }
  const out = flagValue(rest, "--out");
  // HYB-4.2: явная политика из файла важнее persisted и дефолта.
  const policyFile = flagValue(rest, "--policy") ?? flagValue(rest, "--policy-file");
  let explicitPolicy: HybridPolicy | null = null;
  if (policyFile) {
    try {
      const raw: unknown = JSON.parse(readFileSync(path.resolve(policyFile), "utf8"));
      const validated = validateHybridPolicy(raw);
      if (!validated.ok || !validated.policy) {
        console.error(`report weekly: невалидная hybrid-политика в ${policyFile}: ${validated.errors.join("; ")}`);
        return 1;
      }
      explicitPolicy = validated.policy;
    } catch (err) {
      console.error(
        `report weekly: не удалось прочитать политику ${policyFile}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 1;
    }
  }
  let history: ReturnType<typeof getHistoryForAnalytics> = [];
  let gateOutcomes: ReturnType<typeof listAllGateOutcomes> = [];
  let runs: ReturnType<typeof listRuns> = [];
  let disputedClasses: string[] = [];
  let coldClasses: string[] = [];
  let policy: HybridPolicy = DEFAULT_HYBRID_POLICY;
  // TI-27: калибровка Router v2 по prod-ledger (все вердикты) для предложений владельцу.
  let calibration: ReturnType<typeof evaluateHybridRouterV2Calibration> | null = null;
  let opened = false;
  try {
    initDb();
    opened = true;
    history = getHistoryForAnalytics((weeks ?? 8) * 7 + 7);
    gateOutcomes = listAllGateOutcomes();
    // B-2: runs нужны weekly для оценки saved$ по ledger, а не по урезанной истории.
    runs = listRuns(undefined, 10_000);
    // HYB-4.1: canary-гейт считает сигналы только по спорным классам (review-полоса).
    disputedClasses = listDisputedCapabilityClasses();
    // HYB-4.2: холодные классы явно вне canary-скоупа.
    coldClasses = listColdCapabilityClasses();
    // HYB-4.2: persisted политика, если нет явной --policy.
    policy = explicitPolicy ?? loadHybridPolicy() ?? DEFAULT_HYBRID_POLICY;
    calibration = evaluateHybridRouterV2Calibration(buildLedgerRouterV2Records(gateOutcomes));
  } catch (err) {
    console.error(`report weekly: не удалось прочитать БД: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    if (opened) closeDb();
  }
  const report = buildWeeklyCompounding({
    history,
    gateOutcomes,
    runs,
    weeks,
    disputedClasses,
    coldClasses,
    policy,
    calibration,
  });
  const text = formatWeeklyCompounding(report);
  if (out) {
    const target = path.resolve(out);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text, "utf8");
    if (rest.includes("--json")) console.log(JSON.stringify(report, null, 2));
    else console.error(`${text}\nфайл: ${target}`);
  } else if (rest.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(text);
  }
  return 0;
}

/**
 * ST-143.6: явный триггер issue→задача ограниченного объёма. Читает issue через
 * `gh api` (fail-open с причиной) и создаёт one-shot задачу (once, runAt ≈ +60 с)
 * с промптом из тела issue. Поллинга и вебхук-сервера нет: периодический вызов —
 * существующие триггеры снаружи.
 */
async function runGithubIssue(args: string[]): Promise<number> {
  const refArg = args.find((value) => !value.startsWith("--"));
  const parsed = refArg ? parseGithubRef(refArg) : null;
  if (!parsed) {
    console.error("github-issue: нужен ref вида owner/repo#123 или https://github.com/owner/repo/issues/123");
    return 2;
  }
  const fetched = await fetchGithubIssue(parsed);
  if (!fetched.issue) {
    console.error(`GitHub issue недоступен: ${fetched.reason ?? "неизвестная ошибка"}`);
    return 1;
  }
  const name = flagValue(args, "--task-name") ?? `gh-${parsed.owner}-${parsed.repo}-${parsed.number}`;
  const def: TaskDefinition = {
    name,
    schedule: "",
    triggerType: "once",
    runAt: new Date(Date.now() + 60_000).toISOString(),
    prompt: `GitHub issue ${fetched.issue.url}\n\n${fetched.issue.title}\n\n${fetched.issue.body}`,
    workingDirectory: flagValue(args, "--cwd") ?? process.cwd(),
  };
  initDb();
  try {
    await persistDefinition(def);
    console.log(`Создана задача ${name} из ${fetched.issue.url} — запуск once через ~1 мин`);
    return 0;
  } catch (err) {
    console.error(`Не удалось создать задачу из issue: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    closeDb();
  }
}

/**
 * PROD-10: GitHub loop — план/создание задачи из триггера `gh` (issue label,
 * PR review comment, failed CI) → задача с worktree и gate; обратная запись —
 * gate-report из ledger в комментарий и draft PR. Сеть вызывается только при
 * явных --fetch/--publish; auto-merge запрещён (mergeBack не выставляется).
 */
function parseGithubLoopEventArgs(
  rest: string[],
  flag: (name: string) => string | undefined,
): { event: GithubLoopEvent; config: GithubLoopConfig } | null {
  let fromFile: Record<string, unknown> = {};
  const eventFile = flag("--event");
  if (eventFile) {
    try {
      fromFile = JSON.parse(readFileSync(eventFile, "utf8")) as Record<string, unknown>;
    } catch (err) {
      console.error(
        `github-loop: не удалось прочитать --event ${eventFile}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }
  let bodyFromFile: string | undefined;
  const bodyFile = flag("--body-file");
  if (bodyFile) {
    try {
      bodyFromFile = readFileSync(bodyFile, "utf8");
    } catch (err) {
      console.error(
        `github-loop: не удалось прочитать --body-file ${bodyFile}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }
  const asText = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
  const asId = (value: unknown): string | null =>
    typeof value === "string" || typeof value === "number" ? String(value) : null;
  const kindRaw = flag("--kind") ?? asText(fromFile.kind);
  const kind = kindRaw as GithubLoopTriggerKind | undefined;
  if (!kind || (kind !== "issue-label" && kind !== "pr-review-comment" && kind !== "ci-failure")) {
    console.error("github-loop: нужен --kind issue-label|pr-review-comment|ci-failure");
    return null;
  }
  const ref = flag("--ref") ?? asText(fromFile.ref);
  if (!ref) {
    console.error("github-loop: нужен --ref owner/repo#123 или https://github.com/owner/repo/issues/123");
    return null;
  }
  const event: GithubLoopEvent = {
    kind,
    ref,
    label: flag("--label") ?? asText(fromFile.label) ?? null,
    authorLogin: flag("--author") ?? asText(fromFile.authorLogin) ?? null,
    body: bodyFromFile ?? flag("--body") ?? asText(fromFile.body) ?? null,
    commentId: flag("--comment-id") ?? asId(fromFile.commentId),
    checkName: flag("--check-name") ?? asText(fromFile.checkName) ?? null,
    checkRunId: flag("--check-run-id") ?? asId(fromFile.checkRunId),
    conclusion: flag("--conclusion") ?? asText(fromFile.conclusion) ?? null,
    url: flag("--url") ?? asText(fromFile.url) ?? null,
  };
  const config: GithubLoopConfig = {
    label: flag("--label-config"),
    command: flag("--command"),
    botLogin: flag("--bot-login"),
    qualityGate: flag("--quality-gate"),
  };
  return { event, config };
}

async function runGithubLoop(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  const json = rest.includes("--json");
  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.error(
      "agent-steward github-loop plan|create|report --kind <issue-label|pr-review-comment|ci-failure> --ref <owner/repo#123|URL> [--json]",
    );
    return command ? 0 : 2;
  }
  const flag = (name: string): string | undefined => {
    const index = rest.indexOf(name);
    if (index === -1) return undefined;
    const value = rest[index + 1];
    return value && !value.startsWith("--") ? value : undefined;
  };

  if (command === "plan") {
    const built = parseGithubLoopEventArgs(rest, flag);
    if (!built) return 2;
    const plan = evaluateGithubLoopTrigger(built.event, built.config);
    if (json) {
      console.log(JSON.stringify(plan, null, 2));
    } else if (plan.action === "create") {
      console.log(`github-loop: create задача ${plan.task?.name ?? "?"} (marker ${plan.marker ?? "?"})`);
    } else {
      console.log(`github-loop: skip (${plan.reason ?? "skip"}) kind=${plan.kind} ref=${plan.refText}`);
    }
    return 0;
  }

  if (command === "create") {
    const built = parseGithubLoopEventArgs(rest, flag);
    if (!built) return 2;
    const plan = evaluateGithubLoopTrigger(built.event, built.config);
    if (plan.action === "skip" || !plan.task || !plan.ref) {
      if (json) {
        console.log(JSON.stringify({ created: false, reason: plan.reason ?? "skip", plan }, null, 2));
      } else {
        console.log(`github-loop: skip (${plan.reason ?? "skip"}) — задача не создана`);
      }
      return 0;
    }
    const cwd = flag("--cwd") ?? process.cwd();
    let prompt = plan.task.prompt;
    initDb();
    try {
      if (getTask(plan.task.name)) {
        if (json) {
          console.log(JSON.stringify({ created: false, reason: "duplicate", taskName: plan.task.name }, null, 2));
        } else {
          console.log(`github-loop: задача ${plan.task.name} уже существует (duplicate), новая не создана`);
        }
        return 0;
      }
      if (rest.includes("--fetch")) {
        const fetched = await fetchGithubIssue(plan.ref, undefined, cwd);
        if (!fetched.issue) {
          console.error(
            `github-loop: GitHub недоступен для обогащения промпта: ${fetched.reason ?? "неизвестная ошибка"}`,
          );
          return 1;
        }
        prompt = `${prompt}\n\n---\nIssue/PR (${fetched.issue.url}):\n${maskGithubLoopText(fetched.issue.title)}\n\n${maskGithubLoopText(fetched.issue.body)}`;
      }
      const def: TaskDefinition = {
        name: plan.task.name,
        schedule: "",
        triggerType: "once",
        runAt: new Date(Date.now() + 60_000).toISOString(),
        prompt,
        workingDirectory: cwd,
        worktree: true,
        qualityGate: plan.task.qualityGate,
      };
      await persistDefinition(def);
      if (json) {
        console.log(
          JSON.stringify(
            { created: true, taskName: def.name, worktree: true, autoMerge: false, marker: plan.marker },
            null,
            2,
          ),
        );
      } else {
        console.log(
          `Создана задача ${def.name} из триггера ${plan.kind} ${plan.refText} (worktree, запуск once через ~1 мин; auto-merge запрещён)`,
        );
      }
      return 0;
    } catch (err) {
      console.error(`github-loop: не удалось создать задачу: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    } finally {
      closeDb();
    }
  }

  if (command === "report") {
    const refText = flag("--ref");
    const ref = refText ? parseGithubRef(refText) : null;
    if (!ref) {
      console.error("github-loop report: нужен --ref owner/repo#123|URL");
      return 2;
    }
    const outcomeKey = flag("--outcome-key");
    const runIdSelector = flag("--run-id");
    const latestForTask = flag("--latest-for-task");
    const selectors = [outcomeKey, runIdSelector, latestForTask].filter(Boolean);
    if (selectors.length !== 1) {
      console.error("github-loop report: укажите ровно один селектор --outcome-key|--run-id|--latest-for-task");
      return 2;
    }
    let gate: ReturnType<typeof listAllGateOutcomes>[number] | undefined;
    initDb();
    try {
      const rows = listAllGateOutcomes();
      if (outcomeKey) {
        gate = rows.find((row) => row.outcomeKey === outcomeKey);
      } else if (runIdSelector) {
        gate = rows.find((row) => row.runId === runIdSelector);
      } else {
        gate = rows
          .filter((row) => row.taskType === latestForTask)
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
      }
    } catch (err) {
      console.error(`github-loop report: ledger недоступен: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    } finally {
      closeDb();
    }
    if (!gate) {
      console.error("github-loop report: запись gate_outcomes не найдена по селектору");
      return 1;
    }
    const dedupKey = deriveGithubLoopReportKey(ref, gate);
    const cwd = flag("--cwd") ?? process.cwd();
    if (!rest.includes("--publish")) {
      const comment = buildGithubLoopGateComment({ dedupKey, gate });
      const draftPr = buildGithubLoopDraftPrPlan({ ref, dedupKey, gateComment: comment });
      if (json) {
        console.log(
          JSON.stringify(
            { ref, dedupKey, marker: `<!-- agent-steward:loop:${dedupKey} -->`, comment, draftPr, published: false },
            null,
            2,
          ),
        );
      } else {
        console.log(comment);
      }
      return 0;
    }
    const result = await publishGithubLoopReport({
      ref,
      gate,
      dedupKey,
      cwd,
      publishPr: rest.includes("--publish-pr"),
    });
    if (json) {
      console.log(
        JSON.stringify(
          {
            ref,
            dedupKey,
            posted: result.posted,
            reason: result.reason ?? null,
            prPublished: result.prPublished,
            prReason: result.prReason ?? null,
            prPlan: result.prPlan,
            comment: result.comment,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        result.posted
          ? `github-loop: gate-report опубликован в ${ref.owner}/${ref.repo}#${ref.number}`
          : `github-loop: комментарий не опубликован (${result.reason ?? "unknown"})`,
      );
    }
    if (!result.posted && result.reason !== "duplicate") {
      console.error(`github-loop: gh отказал в комментарии: ${result.reason ?? "unknown"}`);
      return 1;
    }
    if (rest.includes("--publish-pr") && !result.prPublished) {
      console.error(`github-loop: gh отказал в draft PR: ${result.prReason ?? "unknown"}`);
      return 1;
    }
    return 0;
  }

  console.error(`Неизвестная подкоманда github-loop: ${command}`);
  return 2;
}

/** SE-1.3: внешний якорь цепочки gate_outcomes в отдельном файле. */
async function runLedger(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  const json = rest.includes("--json");
  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.error("agent-steward ledger anchor-write|anchor-verify --path <file.json> [--json]");
    return command ? 0 : 2;
  }
  if (command !== "anchor-write" && command !== "anchor-verify") {
    console.error(`Неизвестная подкоманда ledger: ${command}`);
    return 2;
  }
  const filePath = flagValue(rest, "--path");
  if (!filePath) {
    console.error("--path обязателен для ledger anchor-write|anchor-verify.");
    return 2;
  }
  initDb();
  try {
    const rows = listAllGateOutcomes();
    if (command === "anchor-write") {
      const anchor = writeGateOutcomeAnchor(path.resolve(filePath), rows);
      if (json) console.log(JSON.stringify(anchor));
      else console.log(`Якорь записан: count=${anchor.count}, head=${anchor.headHash.slice(0, 12)}…`);
      return 0;
    }
    const verdict = verifyGateOutcomeAnchor(path.resolve(filePath), rows);
    if (json) console.log(JSON.stringify(verdict));
    else console.log(verdict.ok ? `Якорь совпадает: ${verdict.reason}` : `Якорь НЕ совпадает: ${verdict.reason}`);
    return verdict.ok ? 0 : 1;
  } catch (err) {
    console.error(`ledger: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    closeDb();
  }
}

/**
 * SE-1.3: управление секретами без вывода значений. `secret resolve` печатает
 * только факт резолва и бэкенд — само значение в CLI не попадает.
 */
async function runSecret(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  const json = rest.includes("--json");
  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.error(
      "agent-steward secret list [--json] | rotate --name <NAME> [--json] | " +
        "audit [--limit <n>] [--json] | resolve --name <NAME> [--backend <auto|local|env|vault|aws|gcp>] [--json]",
    );
    return command ? 0 : 2;
  }
  try {
    if (command === "list") {
      const items = listSecrets();
      if (json) console.log(JSON.stringify(items));
      else
        console.log(
          items.length
            ? items.map((item) => `${item.name}\t${item.preview}\t${item.updatedAt}`).join("\n")
            : "Секретов нет.",
        );
      return 0;
    }
    if (command === "rotate") {
      const name = flagValue(rest, "--name");
      if (!name) {
        console.error("--name обязателен для secret rotate.");
        return 2;
      }
      const item = rotateSecret(name);
      if (json) console.log(JSON.stringify({ name: item.name, rotated: true, updatedAt: item.updatedAt }));
      else console.log(`Секрет ${item.name} ротирован (значение не отображается).`);
      return 0;
    }
    if (command === "audit") {
      const raw = flagValue(rest, "--limit");
      const limit = raw === undefined ? 100 : Number(raw);
      if (!Number.isInteger(limit) || limit < 1) {
        console.error("--limit должен быть целым положительным числом.");
        return 2;
      }
      const entries = readSecretAudit(limit);
      if (json) console.log(JSON.stringify(entries));
      else
        console.log(entries.length ? entries.map((e) => `${e.at}\t${e.action}\t${e.name}`).join("\n") : "Журнал пуст.");
      return 0;
    }
    if (command === "resolve") {
      const name = flagValue(rest, "--name");
      if (!name) {
        console.error("--name обязателен для secret resolve.");
        return 2;
      }
      const backend = normalizeSecretBackend(flagValue(rest, "--backend") ?? "auto");
      const resolved = resolveSecretFromBackend(name, backend) !== undefined;
      if (json) console.log(JSON.stringify({ name, backend, resolved }));
      else console.log(`${name}: ${resolved ? "найден" : "не найден"} (${backend}), значение не выводится.`);
      return 0;
    }
    console.error(`Неизвестная подкоманда secret: ${command}`);
    return 2;
  } catch (err) {
    console.error(`secret: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

interface DoctorCliOptions {
  json: boolean;
  skipLocalModel: boolean;
  configPath?: string;
  gateCommand?: string;
}

function parseDoctorCliArgs(args: string[]): DoctorCliOptions | null {
  const result: DoctorCliOptions = { json: false, skipLocalModel: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") result.json = true;
    else if (arg === "--skip-local-model") result.skipLocalModel = true;
    else if (arg === "--config" || arg === "--gate") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) {
        console.error(`Опция ${arg} требует значение.`);
        return null;
      }
      index += 1;
      if (arg === "--config") result.configPath = value;
      else result.gateCommand = value;
    } else {
      console.error(`Неизвестная опция doctor: ${arg}.`);
      return null;
    }
  }
  return result;
}

/** PROD-2: `doctor` и его алиас `status` — диагностика без сети и без печати секретов. */
async function runDoctor(args: string[], mode: "doctor" | "status" = "doctor"): Promise<number> {
  const options = parseDoctorCliArgs(args);
  if (options === null) return 2;
  try {
    const deps = await createDoctorEnvironment({
      version: readPackageVersion(),
      configPath: options.configPath,
      gateCommand: options.gateCommand ?? null,
      skipLocalModel: options.skipLocalModel,
    });
    const computed = await runDoctorChecks(deps);
    const report = { ...computed, command: mode };
    console.log(options.json ? JSON.stringify(report, null, 2) : formatEnvironmentReport(report));
    return report.exitCode;
  } catch (err) {
    console.error(`doctor: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

/** PROD-5: разбор аргументов `run show` и `route explain`. */
function parseInspectorCliArgs(args: string[], mode: "show" | "explain"): { json: boolean; value: string } | null {
  let json = false;
  let value: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") json = true;
    else if (mode === "explain" && arg === "--task-type") {
      const next = args[index + 1];
      if (!next || next.startsWith("--")) {
        console.error("Опция --task-type требует значение.");
        return null;
      }
      index += 1;
      value = next;
    } else if (!arg.startsWith("--") && value === null) {
      value = arg;
    } else {
      console.error(`Неизвестная опция инспектора: ${arg}.`);
      return null;
    }
  }
  if (!value) {
    console.error(mode === "show" ? "Укажите runId: agent-steward run show <runId>" : "Укажите --task-type <type>.");
    return null;
  }
  return { json, value };
}

async function runInspectorCommand(args: string[], mode: "show" | "explain"): Promise<number> {
  const parsed = parseInspectorCliArgs(args, mode);
  if (parsed === null) return 2;
  initDb();
  try {
    const deps = createRunInspectorEnvironment();
    const report =
      mode === "show" ? buildRunExplanation(deps, parsed.value) : buildRouteExplanation(deps, parsed.value);
    console.log(parsed.json ? JSON.stringify(report, null, 2) : formatInspectorHuman(report));
    return report.available ? 0 : 1;
  } catch (err) {
    console.error(`route/run inspector: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    closeDb();
  }
}

/** PROD-19: `run receipt <runId>` — компактная квитанция прогона для CI/PR/владельца. */
async function runRunReceipt(args: string[]): Promise<number> {
  const json = args.includes("--json");
  const markdown = args.includes("--markdown");
  const verify = args.includes("--verify");
  const anchorPath = flagValue(args, "--anchor");

  const runId = args.find((a) => a && !a.startsWith("--"));
  if (!runId) {
    console.error("agent-steward run receipt <runId> [--verify] [--anchor <path>] [--json|--markdown]");
    return 2;
  }

  initDb();
  try {
    const deps = createRunReceiptEnvironment();
    const receipt = buildRunReceipt(deps, { runId, anchorPath });

    if (json) {
      console.log(JSON.stringify(receipt, null, 2));
    } else if (markdown) {
      console.log(buildRunReceiptMarkdown(receipt));
    } else {
      console.log(JSON.stringify(receipt, null, 2));
    }

    if (!receipt.available) {
      return 1;
    }
    if (verify && !receipt.integrity.ok) {
      return 1;
    }
    return 0;
  } catch (err) {
    console.error(`run receipt: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    closeDb();
  }
}

/** PROD-15: `run replay|bisect <runId>` — воспроизведение прогона из журнала и поиск сломавшего шага. */
async function runRunReplayCommand(args: string[], mode: "replay" | "bisect"): Promise<number> {
  const json = args.includes("--json");
  const runId = args.find((a) => a && !a.startsWith("--"));
  if (!runId) {
    console.error(`agent-steward run ${mode} <runId> [--json]`);
    return 2;
  }
  initDb();
  try {
    const deps = createRunReplayEnvironment();
    if (mode === "replay") {
      const report = buildRunReplay(deps, runId);
      console.log(json ? JSON.stringify(report, null, 2) : formatRunReplayHuman(report));
      return report.available ? 0 : 1;
    }
    const report = buildRunBisect(deps, runId);
    console.log(json ? JSON.stringify(report, null, 2) : formatRunBisectHuman(report));
    return report.available ? 0 : 1;
  } catch (err) {
    console.error(`run ${mode}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    closeDb();
  }
}

/** PROD-15: `run restore [runId] [--repo <dir>] [--checkpoint <id>] [--apply]` — откат к checkpoint; без --apply только план. */
async function runRunRestoreCommand(args: string[]): Promise<number> {
  const json = args.includes("--json");
  const apply = args.includes("--apply");
  const repoDir = flagValue(args, "--repo") ?? process.cwd();
  const checkpointId = flagValue(args, "--checkpoint") ?? null;
  let runId: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--repo" || a === "--checkpoint") {
      i += 1;
      continue;
    }
    if (a && !a.startsWith("--") && runId === null) runId = a;
  }
  initDb();
  try {
    const deps = createRunReplayEnvironment();
    const plan = await planOrExecuteRunRestore(deps, { repoDir, runId, checkpointId, apply });
    console.log(json ? JSON.stringify(plan, null, 2) : formatRunRestoreHuman(plan));
    return plan.available ? 0 : 1;
  } catch (err) {
    console.error(`run restore: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    closeDb();
  }
}

interface QuickstartCliOptions {
  json: boolean;
  dir?: string;
  serve: boolean;
  port?: number;
}

function parseQuickstartCliArgs(args: string[], mode: "demo" | "quickstart"): QuickstartCliOptions | null {
  const result: QuickstartCliOptions = { json: false, serve: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") {
      result.json = true;
    } else if (arg === "--serve") {
      if (mode !== "quickstart") {
        console.error("Опция --serve доступна только команде quickstart.");
        return null;
      }
      result.serve = true;
    } else if (arg === "--dir" || arg === "--port") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) {
        console.error(`Опция ${arg} требует значение.`);
        return null;
      }
      index += 1;
      if (arg === "--dir") {
        result.dir = value;
      } else {
        if (mode !== "quickstart") {
          console.error("Опция --port доступна только команде quickstart.");
          return null;
        }
        const port = Number(value);
        if (!Number.isInteger(port) || port <= 0 || port >= 65536) {
          console.error(`Некорректный порт: ${value}.`);
          return null;
        }
        result.port = port;
      }
    } else {
      console.error(`Неизвестная опция ${mode}: ${arg}.`);
      return null;
    }
  }
  return result;
}

/** PROD-3: `quickstart` (первый gated-запуск) и `demo` (офлайн-сценарий) без сети и платных вызовов. */
async function runQuickstartCommand(args: string[], mode: "demo" | "quickstart"): Promise<number> {
  const options = parseQuickstartCliArgs(args, mode);
  if (options === null) return 2;
  initDb();
  let serveStarted = false;
  try {
    const deps = createQuickstartEnvironment();
    const report =
      mode === "demo"
        ? await runDemoScenario(deps, { dir: options.dir })
        : await runQuickstartScenario(deps, { dir: options.dir });
    console.log(options.json ? JSON.stringify(report, null, 2) : formatQuickstartHuman(report));
    if (mode === "quickstart" && options.serve) {
      serveStarted = true;
      const { startStandaloneDashboard } = await import("./serve.js");
      const serveArgs = options.port ? ["--port", String(options.port)] : [];
      await startStandaloneDashboard(serveArgs);
    }
    return report.exitCode;
  } catch (err) {
    console.error(`${mode}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    if (!serveStarted) closeDb();
  }
}

interface GateCliOptions {
  json: boolean;
  dir?: string;
  specFile?: string;
  answerFile?: string;
  positional: string[];
}

function parseGateCliArgs(args: string[]): GateCliOptions | null {
  const result: GateCliOptions = { json: false, positional: [] };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") {
      result.json = true;
    } else if (arg === "--dir" || arg === "--spec" || arg === "--answer") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) {
        console.error(`Опция ${arg} требует значение.`);
        return null;
      }
      index += 1;
      if (arg === "--dir") result.dir = value;
      else if (arg === "--spec") result.specFile = value;
      else result.answerFile = value;
    } else if (arg.startsWith("--")) {
      console.error(`Неизвестная опция gate: ${arg}.`);
      return null;
    } else {
      result.positional.push(arg);
    }
  }
  return result;
}

function readGateJsonFile(file: string): { ok: true; value: unknown } | { ok: false; error: string } {
  let rawText: string;
  try {
    rawText = readFileSync(file, "utf8");
  } catch (err) {
    return {
      ok: false,
      error: `gate: не удалось прочитать ${file}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  try {
    return { ok: true, value: JSON.parse(rawText) as unknown };
  } catch (err) {
    return {
      ok: false,
      error: `gate: ${file} не является валидным JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** PROD-7: `gate catalog|detect|recipe|spec|evaluate` — офлайн, без выполнения команд рецептов. */
function runGateCommand(args: string[]): number {
  const [subcommand, ...subArgs] = args;
  const options = parseGateCliArgs(subArgs);
  if (options === null) return 2;
  const print = (payload: unknown, human: string): void => {
    console.log(options.json ? JSON.stringify(payload, null, 2) : human);
  };

  if (subcommand === "catalog") {
    const catalog = listGateCatalog();
    print(
      catalog,
      catalog.recipes.map((recipe) => `${recipe.id} [${recipe.stack}/${recipe.kind}] ${recipe.command}`).join("\n"),
    );
    return 0;
  }
  if (subcommand === "detect") {
    const dir = path.resolve(options.dir ?? process.cwd());
    if (!fsExistsSync(dir) || !statSync(dir).isDirectory()) {
      console.error(`gate detect: каталог не найден: ${dir}.`);
      return 2;
    }
    const report = detectGateCatalog(dir);
    const human = [
      `Стек: ${report.stacks.join(", ") || "—"}`,
      `Скрипты package.json: ${report.packageScripts.join(", ") || "—"}`,
      ...report.recipes.map((recipe) => `${recipe.id}: ${recipe.command} (маркеры: ${recipe.matchedFiles.join(", ")})`),
    ].join("\n");
    print(report, human);
    return 0;
  }
  if (subcommand === "recipe") {
    const recipeId = options.positional[0];
    if (!recipeId) {
      console.error("gate recipe: укажите id рецепта (см. gate catalog).");
      return 2;
    }
    try {
      const spec = buildGateSpecFromCatalog(recipeId);
      print({ schemaVersion: GATE_SPEC_SCHEMA_VERSION, id: recipeId, spec }, JSON.stringify(spec, null, 2));
      return 0;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 2;
    }
  }
  if (subcommand === "spec" || subcommand === "evaluate") {
    const specFile = subcommand === "spec" ? options.positional[0] : options.specFile;
    if (!specFile) {
      console.error(
        subcommand === "spec" ? "gate spec: укажите JSON-файл спеки." : "gate evaluate: укажите --spec <file.json>.",
      );
      return 2;
    }
    const read = readGateJsonFile(specFile);
    if (!read.ok) {
      console.error(read.error);
      return 2;
    }
    const normalized = normalizeGateSpec(read.value);
    if (!normalized.ok) {
      print(
        { schemaVersion: GATE_SPEC_SCHEMA_VERSION, ok: false, errors: normalized.errors },
        `Gate Spec невалиден:\n${normalized.errors.join("\n")}`,
      );
      return 1;
    }
    if (subcommand === "spec") {
      print(
        {
          schemaVersion: GATE_SPEC_SCHEMA_VERSION,
          ok: true,
          spec: normalized.spec,
          legacy: normalized.legacy,
        },
        JSON.stringify(normalized.spec, null, 2),
      );
      return 0;
    }
    const dir = path.resolve(options.dir ?? process.cwd());
    let answerText: string | undefined;
    if (options.answerFile) {
      try {
        answerText = readFileSync(options.answerFile, "utf8");
      } catch (err) {
        console.error(
          `gate evaluate: не удалось прочитать ответ ${options.answerFile}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return 2;
      }
    }
    const assertions = evaluateGateAssertions(normalized.spec, { cwd: dir, answerText });
    const advisory = evaluateSemanticAdvisory(normalized.spec, { answerText });
    const hardOk = combineGateVerdict(assertions.ok, advisory);
    const report = {
      schemaVersion: GATE_SPEC_SCHEMA_VERSION,
      ok: hardOk,
      hardVerdict: hardOk ? "pass" : "fail",
      hardVerdictSource: "assertions",
      overridesObjective: false,
      assertions,
      semanticAdvisory: advisory,
      semanticRecord: buildSemanticGateRecord(advisory),
    };
    print(
      report,
      [
        `assertions: ${assertions.ok ? "pass" : "fail"}`,
        ...assertions.checks.map((check) => `${check.ok ? "ok" : "FAIL"} ${check.id} — ${check.detail}`),
        `semantic (advisory): ${advisory.status}${advisory.missingTerms.length ? `, нет терминов: ${advisory.missingTerms.join(", ")}` : ""}`,
      ].join("\n"),
    );
    return hardOk ? 0 : 1;
  }
  console.error(
    `Неизвестная подкоманда gate «${subcommand ?? ""}». Доступно: catalog, detect, recipe, spec, evaluate.\n`,
  );
  console.error(USAGE);
  return 2;
}

interface EvalCliOptions {
  json: boolean;
  execute: boolean;
  distinctTasks: boolean;
  file?: string;
  title?: string;
  task?: string;
  gate?: string;
  expect?: string;
  model?: string;
  arm?: string;
  tags: string[];
  days?: string;
  limit?: string;
  records?: string;
  dir?: string;
  out?: string;
  timeout?: string;
  baseline?: string;
  current?: string;
  maxPassDrop?: string;
  maxCostRise?: string;
  maxP95Rise?: string;
  minDistinct?: string;
}

type EvalStringOptionKey = {
  [K in keyof EvalCliOptions]: EvalCliOptions[K] extends string | undefined ? K : never;
}[keyof EvalCliOptions];

const EVAL_VALUE_FLAGS: Record<string, EvalStringOptionKey> = {
  "--file": "file",
  "--title": "title",
  "--task": "task",
  "--gate": "gate",
  "--expect": "expect",
  "--model": "model",
  "--arm": "arm",
  "--days": "days",
  "--limit": "limit",
  "--records": "records",
  "--dir": "dir",
  "--out": "out",
  "--timeout": "timeout",
  "--baseline": "baseline",
  "--current": "current",
  "--max-pass-drop": "maxPassDrop",
  "--max-cost-rise": "maxCostRise",
  "--max-p95-rise": "maxP95Rise",
  "--min-distinct": "minDistinct",
};

function parseEvalCliArgs(args: string[]): EvalCliOptions | null {
  const result: EvalCliOptions = { json: false, execute: false, distinctTasks: false, tags: [] };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") {
      result.json = true;
    } else if (arg === "--execute") {
      result.execute = true;
    } else if (arg === "--distinct-tasks") {
      result.distinctTasks = true;
    } else if (arg === "--tag") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) {
        console.error("Опция --tag требует значение.");
        return null;
      }
      index += 1;
      result.tags.push(value);
    } else if (arg in EVAL_VALUE_FLAGS) {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) {
        console.error(`Опция ${arg} требует значение.`);
        return null;
      }
      const key = EVAL_VALUE_FLAGS[arg];
      if (!key) {
        console.error(`Неизвестная опция eval: ${arg}.`);
        return null;
      }
      index += 1;
      result[key] = value;
    } else if (arg.startsWith("--")) {
      console.error(`Неизвестная опция eval: ${arg}.`);
      return null;
    } else {
      console.error(`Неизвестный аргумент eval: ${arg}.`);
      return null;
    }
  }
  return result;
}

function defaultEvalStoreFile(): string {
  return path.join(process.cwd(), ".agent-steward", "eval-cases.json");
}

function loadEvalStore(file: string): { ok: true; store: EvalCaseStore } | { ok: false; code: number; error: string } {
  if (!fsExistsSync(file)) return { ok: true, store: emptyEvalCaseStore() };
  let rawText: string;
  try {
    rawText = readFileSync(file, "utf8");
  } catch (err) {
    return {
      ok: false,
      code: 2,
      error: `eval: не удалось прочитать ${file}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (err) {
    return {
      ok: false,
      code: 2,
      error: `eval: ${file} не является валидным JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const store = parseEvalCaseStore(parsed);
  if (!store.ok) return { ok: false, code: 2, error: `eval: стор ${file} невалиден:\n${store.errors.join("\n")}` };
  return { ok: true, store: store.store };
}

function saveEvalStore(file: string, store: EvalCaseStore): void {
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  writeFileSync(file, serializeEvalCaseStore(store), "utf8");
}

function readEvalJsonFile(file: string): { ok: true; value: unknown } | { ok: false; error: string } {
  let rawText: string;
  try {
    rawText = readFileSync(file, "utf8");
  } catch (err) {
    return {
      ok: false,
      error: `eval: не удалось прочитать ${file}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  try {
    return { ok: true, value: JSON.parse(rawText) as unknown };
  } catch (err) {
    return {
      ok: false,
      error: `eval: ${file} не является валидным JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function parseEvalThreshold(value: string | undefined, flag: string): number | undefined | null {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    console.error(`eval compare: ${flag} должен быть неотрицательным числом.`);
    return null;
  }
  return parsed;
}

/** PROD-8: `eval add|list|promote|run|compare` — офлайн, без запуска агентов и auto-apply политик. */
async function runEvalCommand(args: string[]): Promise<number> {
  const [subcommand, ...subArgs] = args;
  const options = parseEvalCliArgs(subArgs);
  if (options === null) return 2;
  const print = (payload: unknown, human: string): void => {
    console.log(options.json ? JSON.stringify(payload, null, 2) : human);
  };
  const storeFile = path.resolve(options.file ?? defaultEvalStoreFile());

  if (subcommand === "add") {
    if (!options.title) {
      console.error("eval add: укажите --title <t>.");
      return 2;
    }
    if (options.expect !== undefined && options.expect !== "pass" && options.expect !== "fail") {
      console.error('eval add: --expect ожидается "pass" или "fail".');
      return 2;
    }
    const loaded = loadEvalStore(storeFile);
    if (!loaded.ok) {
      console.error(loaded.error);
      return loaded.code;
    }
    const normalized = normalizeEvalCase({
      title: options.title,
      taskName: options.task,
      gate: options.gate,
      expected: options.expect ?? "pass",
      model: options.model,
      arm: options.arm,
      tags: options.tags,
      origin: "manual",
    });
    if (!normalized.ok) {
      print(
        { schemaVersion: EVAL_SUITE_SCHEMA_VERSION, ok: false, errors: normalized.errors },
        `Кейс невалиден:\n${normalized.errors.join("\n")}`,
      );
      return 1;
    }
    const result = addEvalCase(loaded.store, normalized.evalCase);
    if (result.added) saveEvalStore(storeFile, result.store);
    print(
      {
        schemaVersion: EVAL_SUITE_SCHEMA_VERSION,
        ok: true,
        added: result.added,
        case: normalized.evalCase,
        file: storeFile,
      },
      result.added
        ? `eval add: ${normalized.evalCase.id} (ожид. ${normalized.evalCase.expected}) добавлен в ${storeFile}`
        : `eval add: кейс ${normalized.evalCase.id} уже есть в ${storeFile}`,
    );
    return 0;
  }

  if (subcommand === "list") {
    const loaded = loadEvalStore(storeFile);
    if (!loaded.ok) {
      console.error(loaded.error);
      return loaded.code;
    }
    print(
      {
        schemaVersion: EVAL_SUITE_SCHEMA_VERSION,
        ok: true,
        total: loaded.store.cases.length,
        cases: loaded.store.cases,
        file: storeFile,
      },
      loaded.store.cases.length === 0
        ? "eval list: кейсов нет"
        : loaded.store.cases.map((c) => `- ${c.id} [ожид. ${c.expected}] ${c.title}`).join("\n"),
    );
    return 0;
  }

  if (subcommand === "promote") {
    const days = options.days === undefined ? undefined : Math.floor(Number(options.days));
    if (days !== undefined && (!Number.isFinite(days) || days < 1)) {
      console.error("eval promote: --days должен быть положительным числом.");
      return 2;
    }
    const limit = options.limit === undefined ? undefined : Math.floor(Number(options.limit));
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
      console.error("eval promote: --limit должен быть положительным числом.");
      return 2;
    }
    const loaded = loadEvalStore(storeFile);
    if (!loaded.ok) {
      console.error(loaded.error);
      return loaded.code;
    }
    let rows: ReturnType<typeof listAllGateOutcomes> = [];
    let opened = false;
    try {
      initDb();
      opened = true;
      rows = listAllGateOutcomes();
    } catch (err) {
      console.error(`eval promote: не удалось прочитать БД: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    } finally {
      if (opened) closeDb();
    }
    const cutoff = days !== undefined ? new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000).toISOString() : null;
    const failed = rows
      .filter((row) => row.verdict !== "pass")
      .filter((row) => !cutoff || !row.createdAt || row.createdAt >= cutoff)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.outcomeKey.localeCompare(b.outcomeKey));
    const scoped = limit !== undefined && failed.length > limit ? failed.slice(failed.length - limit) : failed;
    const promoted = promoteFailedRuns(loaded.store, scoped);
    if (promoted.added.length > 0) saveEvalStore(storeFile, promoted.store);
    print(
      {
        schemaVersion: EVAL_SUITE_SCHEMA_VERSION,
        ok: true,
        considered: promoted.considered,
        promoted: promoted.added.map((c) => c.id),
        skipped: promoted.skipped,
        total: promoted.store.cases.length,
        file: storeFile,
      },
      `eval promote: добавлено ${promoted.added.length} regression-кейсов, пропущено дублей ${promoted.skipped}; всего кейсов: ${promoted.store.cases.length}`,
    );
    return 0;
  }

  if (subcommand === "run") {
    const loaded = loadEvalStore(storeFile);
    if (!loaded.ok) {
      console.error(loaded.error);
      return loaded.code;
    }
    const dir = path.resolve(options.dir ?? process.cwd());
    if (!fsExistsSync(dir) || !statSync(dir).isDirectory()) {
      console.error(`eval run: каталог не найден: ${dir}.`);
      return 2;
    }
    const timeoutSeconds = options.timeout === undefined ? 120 : Number(options.timeout);
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) {
      console.error("eval run: --timeout должен быть от 1 до 3600 секунд.");
      return 2;
    }
    let records: ReturnType<typeof parseHybridBenchJsonl>["records"] = [];
    if (options.records) {
      let text: string;
      try {
        text = readFileSync(options.records, "utf8");
      } catch (err) {
        console.error(
          `eval run: не удалось прочитать записи ${options.records}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return 2;
      }
      const parsed = parseHybridBenchJsonl(text);
      for (const issue of parsed.errors) console.error(`eval run: записи строка ${issue.line}: ${issue.message}`);
      records = parsed.records;
    }
    const caseResults = await evaluateEvalCases(loaded.store.cases, {
      ...(options.execute ? { execGate: createShellGateExecutor(dir, Math.floor(timeoutSeconds * 1000)) } : {}),
      ...(records.length > 0 ? { records } : {}),
      cwd: dir,
      existsSync: fsExistsSync,
    });
    const report = buildEvalRunReport({ cases: caseResults, records });
    if (options.out) {
      const target = path.resolve(options.out);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    print(report, formatEvalRunHuman(report));
    return report.ok ? 0 : 1;
  }

  if (subcommand === "compare") {
    if (!options.baseline || !options.current) {
      console.error("eval compare: укажите --baseline <report.json> и --current <report.json>.");
      return 2;
    }
    const maxPassRateDrop = parseEvalThreshold(options.maxPassDrop, "--max-pass-drop");
    const maxCostRiseRatio = parseEvalThreshold(options.maxCostRise, "--max-cost-rise");
    const maxP95RiseRatio = parseEvalThreshold(options.maxP95Rise, "--max-p95-rise");
    if (maxPassRateDrop === null || maxCostRiseRatio === null || maxP95RiseRatio === null) return 2;
    const baselineRead = readEvalJsonFile(options.baseline);
    if (!baselineRead.ok) {
      console.error(baselineRead.error);
      return 2;
    }
    const currentRead = readEvalJsonFile(options.current);
    if (!currentRead.ok) {
      console.error(currentRead.error);
      return 2;
    }
    const baseline = parseEvalRunReport(baselineRead.value);
    if (!baseline.ok) {
      print(
        { schemaVersion: EVAL_SUITE_SCHEMA_VERSION, ok: false, errors: baseline.errors },
        `eval compare: базовый отчёт невалиден:\n${baseline.errors.join("\n")}`,
      );
      return 1;
    }
    const current = parseEvalRunReport(currentRead.value);
    if (!current.ok) {
      print(
        { schemaVersion: EVAL_SUITE_SCHEMA_VERSION, ok: false, errors: current.errors },
        `eval compare: текущий отчёт невалиден:\n${current.errors.join("\n")}`,
      );
      return 1;
    }
    const report = compareEvalReports(baseline.report, current.report, {
      ...(maxPassRateDrop !== undefined ? { maxPassRateDrop } : {}),
      ...(maxCostRiseRatio !== undefined ? { maxCostRiseRatio } : {}),
      ...(maxP95RiseRatio !== undefined ? { maxP95RiseRatio } : {}),
    });
    print(report, formatEvalCompareHuman(report));
    return report.ok ? 0 : 1;
  }

  if (subcommand === "shadow-win") {
    const days = options.days === undefined ? undefined : Math.floor(Number(options.days));
    if (days !== undefined && (!Number.isFinite(days) || days < 1)) {
      console.error("eval shadow-win: --days должен быть положительным числом.");
      return 2;
    }
    const limit = options.limit === undefined ? undefined : Math.floor(Number(options.limit));
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
      console.error("eval shadow-win: --limit должен быть положительным числом.");
      return 2;
    }
    const minDistinct = options.minDistinct === undefined ? undefined : Math.floor(Number(options.minDistinct));
    if (minDistinct !== undefined && (!Number.isFinite(minDistinct) || minDistinct < 1)) {
      console.error("eval shadow-win: --min-distinct должен быть положительным числом.");
      return 2;
    }
    let records: ReturnType<typeof parseHybridBenchJsonl>["records"] = [];
    if (options.records) {
      let text: string;
      try {
        text = readFileSync(options.records, "utf8");
      } catch (err) {
        console.error(
          `eval shadow-win: не удалось прочитать записи ${options.records}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return 2;
      }
      const parsed = parseHybridBenchJsonl(text);
      for (const issue of parsed.errors)
        console.error(`eval shadow-win: записи строка ${issue.line}: ${issue.message}`);
      records = parsed.records;
    } else {
      let rows: ReturnType<typeof listAllGateOutcomes> = [];
      let opened = false;
      try {
        initDb();
        opened = true;
        rows = listAllGateOutcomes();
      } catch (err) {
        console.error(`eval shadow-win: не удалось прочитать БД: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      } finally {
        if (opened) closeDb();
      }
      records = buildLedgerShadowWinRecords(rows);
    }
    const cutoff = days !== undefined ? new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000).toISOString() : null;
    const scoped = records
      .filter((r) => !cutoff || !r.recordedAt || r.recordedAt >= cutoff)
      .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.taskId.localeCompare(b.taskId));
    const limited = limit !== undefined && scoped.length > limit ? scoped.slice(scoped.length - limit) : scoped;
    const report = buildEvalShadowWinReport({
      records: limited,
      ...(minDistinct !== undefined ? { minDistinctPerClass: minDistinct } : {}),
    });
    if (options.out) {
      const target = path.resolve(options.out);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
    print(report, formatEvalShadowWinHuman(report));
    return report.ok ? 0 : 1;
  }

  console.error(
    `Неизвестная подкоманда eval «${subcommand ?? ""}». Доступно: add, list, promote, run, compare, shadow-win.\n`,
  );
  console.error(USAGE);
  return 2;
}

/** PROD-21: weekly-предложения → diff политик; применение только по --apply. */
function runCalibrationApplyCommand(args: string[]): number {
  if (args[0] !== "apply") {
    console.error(`Неизвестная подкоманда calibration «${args[0] ?? ""}». Доступно: apply.\n`);
    console.error(USAGE);
    return 2;
  }
  const from = flagValue(args, "--from");
  const apply = args.includes("--apply");
  const dryRun = args.includes("--dry-run");
  const json = args.includes("--json");
  if (!from || (apply && dryRun)) {
    console.error("calibration apply: нужен --from <weekly.json> и не одновременно --dry-run и --apply.");
    return 2;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(from, "utf8"));
  } catch (error) {
    console.error(`calibration apply: не удалось прочитать ${from}: ${String(error)}`);
    return 1;
  }
  const parsed = parseWeeklyCalibrationInput(raw);
  if (!parsed.ok) {
    console.log(JSON.stringify({ schemaVersion: 1, ok: false, errors: parsed.errors }));
    return 1;
  }
  let opened = false;
  try {
    initDb();
    opened = true;
    const planned = buildCalibrationApplyPlan(parsed.input, loadHybridPolicy());
    if (!planned.ok) {
      console.log(JSON.stringify({ schemaVersion: 1, ok: false, errors: planned.errors }));
      return 1;
    }
    const result = executeCalibrationApply(planned.plan, { apply });
    if (json) {
      console.log(JSON.stringify({ schemaVersion: 1, ok: result.ok, plan: planned.plan, result }));
    } else {
      console.log(formatCalibrationDiffHuman(planned.plan, result));
    }
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(`calibration apply: ${String(error)}`);
    return 1;
  } finally {
    if (opened) closeDb();
  }
}

async function main(rawArgv: string[]): Promise<number> {
  // D16 (IM-15): `--debug` снимается до разбора команд, чтобы флаг можно было
  // передать в любой подкоманде; env дублируется для дочерних процессов.
  const parsedArgs = parseDebugArgs(rawArgv);
  const argv = parsedArgs.args;
  if (parsedArgs.debug) {
    setDebugEnabled(true);
    if (typeof process !== "undefined" && typeof process.env === "object") {
      process.env[DEBUG_ENV] = "1";
    }
  }
  debugLog("cli", "start", { argv, cwd: typeof process !== "undefined" ? process.cwd() : undefined });
  const [group, command, ...rest] = argv;
  if (group === "--help" || group === "-h" || group === "help" || !group) {
    console.log(USAGE);
    return group ? 0 : 2;
  }
  // ST-137: npx-smoke `agent-steward --version` должен завершаться 0, а не
  // «Неизвестная команда» (exit 2): shim на Windows к этому моменту уже создан npm.
  if (group === "--version" || group === "-v" || group === "version") {
    const version = readPackageVersion();
    if (command === "--json" || rest.includes("--json")) {
      console.log(JSON.stringify({ name: "agent-steward", version }));
    } else {
      console.log(`agent-steward ${version}`);
    }
    return 0;
  }
  if (group === "run" && command === "show") {
    const args = rest.filter((value): value is string => Boolean(value));
    if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
      console.log(USAGE);
      return 0;
    }
    return runInspectorCommand(args, "show");
  }
  if (group === "run" && command === "receipt") {
    const args = rest.filter((value): value is string => Boolean(value));
    if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
      console.log(USAGE);
      return 0;
    }
    return runRunReceipt(args);
  }
  if (group === "run" && (command === "replay" || command === "bisect")) {
    const args = rest.filter((value): value is string => Boolean(value));
    if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
      console.log(USAGE);
      return 0;
    }
    return runRunReplayCommand(args, command);
  }
  if (group === "run" && command === "restore") {
    const args = rest.filter((value): value is string => Boolean(value));
    if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
      console.log(USAGE);
      return 0;
    }
    return runRunRestoreCommand(args);
  }
  if (group === "route") {
    const args = [command, ...rest].filter((value): value is string => Boolean(value));
    if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
      console.log(USAGE);
      return 0;
    }
    if (command !== "explain") {
      console.error(`Неизвестная подкоманда route: ${command ?? ""}. Доступно: explain.`);
      return 2;
    }
    return runInspectorCommand(
      rest.filter((value): value is string => Boolean(value)),
      "explain",
    );
  }
  if (group === "run") {
    return runAdHoc([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "install") {
    if (command === "--help" || command === "-h" || command === "help") {
      console.log(USAGE);
      return 0;
    }
    return runInstall([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "mcp") {
    const { startMcpServer } = await import("./mcp.js");
    await startMcpServer();
    return 0;
  }
  if (group === "serve") {
    const { startStandaloneDashboard } = await import("./serve.js");
    // P-5.1: `command` — это первый аргумент после `serve` (например, --port),
    // а не подкоманда; терять его нельзя, иначе --port игнорируется.
    await startStandaloneDashboard([command, ...rest].filter((value): value is string => Boolean(value)));
    return 0;
  }
  // P-2.3: GitOps-алиас `agent-steward apply -f pipeline.yaml`.
  if (group === "apply") {
    if (command === "--help" || command === "-h" || command === "help") {
      console.log(USAGE);
      return 0;
    }
    return runApply([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "scorecard") {
    if (command === "--help" || command === "-h" || command === "help") {
      console.log(USAGE);
      return 0;
    }
    return runScorecard([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "chat") {
    return runChat([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "scaffold") {
    if (command === "--help" || command === "-h" || command === "help") {
      console.log(USAGE);
      return 0;
    }
    return runScaffold([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "recipes") {
    return runRecipes([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "local-model") {
    return runLocalModel([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "doctor" || group === "status") {
    const args = [command, ...rest].filter((value): value is string => Boolean(value));
    if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
      console.log(USAGE);
      return 0;
    }
    return runDoctor(args, group);
  }
  if (group === "calibration") {
    const args = [command, ...rest].filter((value): value is string => Boolean(value));
    if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
      console.log(USAGE);
      return 0;
    }
    return runCalibrationApplyCommand(args);
  }
  if (group === "eval") {
    const args = [command, ...rest].filter((value): value is string => Boolean(value));
    if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
      console.log(USAGE);
      return 0;
    }
    return runEvalCommand(args);
  }
  if (group === "gate") {
    const args = [command, ...rest].filter((value): value is string => Boolean(value));
    if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
      console.log(USAGE);
      return 0;
    }
    return runGateCommand(args);
  }
  if (group === "demo" || group === "quickstart") {
    const args = [command, ...rest].filter((value): value is string => Boolean(value));
    if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
      console.log(USAGE);
      return 0;
    }
    return runQuickstartCommand(args, group);
  }
  if (group === "init") {
    return await runInit([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "ab") {
    return runAb([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "dataset") {
    return runDataset([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "report") {
    return runReport([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "hybrid-policy") {
    return runHybridPolicy([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "provider-budget") {
    return runProviderBudget([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "watchdog") {
    return await runWatchdog([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "host-automation") {
    return await runHostAutomation([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "memory-browser") {
    return await runMemoryBrowser([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "secret") {
    return runSecret([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "ledger") {
    return runLedger([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "github-issue") {
    if (command === "--help" || command === "-h" || command === "help") {
      console.log(USAGE);
      return 0;
    }
    return runGithubIssue([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group === "github-loop") {
    if (command === "--help" || command === "-h" || command === "help") {
      console.log(USAGE);
      return 0;
    }
    return runGithubLoop([command, ...rest].filter((value): value is string => Boolean(value)));
  }
  if (group !== "pipeline") {
    console.error(`Неизвестная команда «${group}».\n`);
    console.error(USAGE);
    return 2;
  }
  switch (command) {
    case "--help":
    case "-h":
    case "help":
      console.log(USAGE);
      return 0;
    case "validate":
      return runValidate(rest);
    case "describe":
      return runDescribe(rest);
    case "apply":
      return runApply(rest);
    case "export":
      return runExport(rest);
    default:
      console.error(`Неизвестная команда pipeline «${command ?? ""}».\n`);
      console.error(USAGE);
      return 2;
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`Ошибка: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
