#!/usr/bin/env node
/**
 * HYB-0.1: hybrid-bench — измерительный контракт гибридного gate-роутера.
 *
 * Одна команда, три руки на одном фиксированном корпусе задач
 * (always-local-fit / always-cloud / текущий роутер), изоляция worktree
 * на попытку, сырые артефакты попыток в JSONL для HYB-0.3/HYB-3.2 и
 * воспроизводимый JSON+Markdown отчёт агрегации (src/core/hybrid-bench.ts).
 *
 * Режимы:
 *   corpus   — печать корпуса задач (JSON)
 *   report   — агрегация готового JSONL в отчёт без запуска агентов
 *   shadow   — HYB-1.2: shadow-оценка предиктора Router v2 по готовому JSONL
 *   run      — живой прогон рук по корпусу (нужен билд dist/)
 *
 * Примеры:
 *   node scripts/hybrid-bench.mjs corpus
 *   node scripts/hybrid-bench.mjs report --input hybrid-attempts.jsonl --out reports/hybrid-bench.json --md reports/hybrid-bench.md
 *   node scripts/hybrid-bench.mjs run --tasks ru-docs-drift --arms always-local \
 *     --local-model ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M --out hybrid-attempts.jsonl
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  HYBRID_ARMS,
  HYBRID_BENCH_SCHEMA_VERSION,
  HYBRID_CORPUS,
  CLOUD_PREFLIGHT_TASK,
  buildHybridBenchReport,
  evaluateCloudPreflight,
  evaluateLocalPreflight,
  LOCAL_PREFLIGHT_TASK,
  classifyEscalationReason,
  formatHybridBenchMarkdown,
  hashHybridPrompt,
  parseHybridBenchJsonl,
  serializeHybridAttempt,
  validateHybridCorpus,
} from "../dist/core/hybrid-bench.js";
import { createRunWorktree, isGitRepository, removeRunWorktree } from "../dist/core/worktree.js";
import { resolveInvoker } from "../dist/invokers/agent-invoker.js";
// HYB-0.3: нормализация usage/cost — единый путь для всех харнессов
// (инвокер отдаёт usage сам; здесь fallback тем же нормализатором).
import { normalizeInvocationUsage, applyModeledPriceOverride, validateReferencePriceBook } from "../dist/core/hybrid-usage.js";
// HYB-1.1: снимок признаков попытки (shadow) + языки по gate-команде.
import { buildHybridFeatureSnapshot, languagesFromPaths } from "../dist/core/hybrid-features.js";
import { getHybridBundleHarnessAdapter, isHybridBundleHarnessId } from "../dist/core/hybrid-bundle.js";
// TI-9: порог петли одинаковых валидных tool-call (CR-10) — единый источник с инвокером.
import { IDENTICAL_TOOL_CALL_LOOP_MIN_OCCURRENCES } from "../dist/core/local-progress.js";

/** HYB-2.4: режим доставки bundle для harness; неизвестный harness — null, не пропуск молча. */
function bundleModeOf(harness) {
  try {
    return isHybridBundleHarnessId(harness) ? getHybridBundleHarnessAdapter(harness).mode : null;
  } catch {
    return null;
  }
}
// HYB-1.2: shadow-предиктор Router v2 по готовому JSONL.
import {
  evaluateHybridRouterV2Shadow,
  formatHybridRouterV2Markdown,
  evaluateHybridRouterV2Calibration,
  formatHybridRouterV2CalibrationMarkdown,
} from "../dist/core/hybrid-router-v2.js";
// HYB-3.1: пользовательская hybrid-политика — CLI-паритет той же схемы ядра.
import { validateHybridPolicy } from "../dist/core/hybrid-policy.js";
// HYB-3.2: недельный Pareto-отчёт по готовому JSONL (без запуска агентов).
import { buildHybridParetoWeeklyReport, formatHybridParetoWeeklyMarkdown } from "../dist/core/hybrid-weekly.js";
// HYB-3.5: универсальный реестр провайдеров + валидация конфига (CLI-паритет ядра).
import { HYBRID_PROVIDER_PRESETS, validateHybridProviderConfig } from "../dist/core/hybrid-providers.js";

const DEFAULTS = {
  timeoutMs: 600_000,
  // HYB-0.2 prerequisite fix (2026-12-15): прежний дефолт 100000 абортил
  // нормальные облачные попытки на шаге ~4 (базовый контекст запроса ~14k,
  // успешная многошаговая попытка легитимно набирает 300-800k cumulative),
  // и большинство облачных попыток датированного прогона — именно эти
  // аборты, а не провалы модели. 2000000 — потолочный предохранитель от
  // зацикленных попыток, а не калибровка под задачу; 0 — выкл.
  // HYB-0.2 (2026-12-15): инвокер считает бюджет по свежим токенам
  // (cache.read исключён в stepFinishTokensInLine) — иначе бюджет на 2M
  // срабатывал на ~28 шагах здорового прогона (1,88M из 2,01M — кэш).
  tokenBudget: 2_000_000,
  // TI-10: лимит шагов ограниченного агента для тривиальных классов
  // (triage/summary/read-only); 0 — выкл полностью (ни шагов, ни allowlist).
  // Измерено 2026-12-14: критерий TI-10 не выполнен (см. CHANGELOG) — дефолт выкл.
  agentSteps: 0,
  out: "hybrid-attempts.jsonl",
  // HYB-0.2 prerequisite (2026-12-15): qwen3-light через opencode-провайдер
  // физически мёртв (тривиальный промпт — 0 событий за 369 с), хотя прямой
  // `ollama run` отвечает — проблема слоя провайдера, не модели. Дефолт
  // заменён на физически достижимую через харнесс Qwen3-4B (тривиальный
  // промпт отвечен за ~45 с). Сопоставимость с базлайном 2026-12-13
  // прервана осознанно (также фиксы классификатора и бюджета) — следующий
  // датированный повтор = новый бейзлайн, не сравнение со старым.
  localModel: "ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M",
  localHarness: "opencode",
  cloudModel: null,
  cloudHarness: "claude-code",
  // HYB-0.2 modeled-прогон: сценарная книга цен облачной руки (USD за 1k токенов).
  // null = modeled выкл (reported-цены как есть); пара input/output задана —
  // reported-$0 свободной модели заменяется estimated по этой книге.
  modeledInputPer1kUsd: null,
  modeledOutputPer1kUsd: null,
  modeledCacheReadPer1kUsd: null,
  modeledPriceSource: null,
  modeledPriceAsOf: null,
  arms: [...HYBRID_ARMS],
};

// TI-10: allowlist инструментов ограниченного агента по тривиальным классам.
// Гипотеза: на triage/summary/read-only облачный harness пересобирает контекст
// на каждый шаг сторонних инструментов (tokensIn 1.9–2.24M в снапшоте
// 2026-12-13) — шаги+allowlist режут tokensIn ≥80% без потери gate-pass.
// patch/build/test-fix/docs сюда не входят намеренно: там шаги нужны по делу.
// Измерено 2026-12-14 (ru-triage-classify, muse-ember-1.1-free): steps=8 дал
// tokensIn 362k (−84%), но агент не завершается — PROVIDER 400 на границе
// лимита (tool_choice), гейт не оценивается; steps=16 — то же при −68%;
// allowlist-only — PASS 234s один раз и timeout 300s другой раз, токены не
// зафиксированы (guard репозитория съел записи). Критерий не выполнен:
// overhead = неустранимая кумулятивная бухгалтерия, закрывается TI-9 cap.
const TRIVIAL_AGENT_TOOLS = {
  triage: ["read", "glob", "grep", "write", "edit"],
  summary: ["read", "glob", "grep", "write"],
  "read-only": ["read", "glob", "grep", "write"],
};

function usage() {
  return [
    "HYB-0.1: hybrid-bench — always-local / always-cloud / router на одном корпусе",
    "",
    "Запуск:",
    "  node scripts/hybrid-bench.mjs corpus",
    "  node scripts/hybrid-bench.mjs report --input <jsonl> [--out <report.json>] [--md <report.md>]",
    "  node scripts/hybrid-bench.mjs shadow --input <jsonl> [--out <shadow.json>]",
    "  node scripts/hybrid-bench.mjs policy --input <policy.json>",
    "  node scripts/hybrid-bench.mjs weekly --input <jsonl> [--out <weekly.json>]",
    "  node scripts/hybrid-bench.mjs calibrate --input <jsonl> [--out <calibration.json>]",

    "  node scripts/hybrid-bench.mjs run [--tasks <id,id>] [--arms <arm,arm>] [options]",
    "",
    "Опции run:",
    "  --repo <dir>            репозиторий (по умолчанию текущий каталог)",
    "  --tasks <id,id>         подмножество корпуса (по умолчанию весь)",
    "  --arms <a,b>            руки: always-local, always-cloud, router (по умолчанию все)",
    "  --local-model <m>       провайдер/модель локальной руки (по умолчанию ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M)",
    "  --local-harness <h>     харнесс локальной руки (по умолчанию opencode)",
    "  --cloud-model <m>       провайдер/модель облачной руки (без неё облачные руки — честный error)",
    "  --cloud-harness <h>     харнесс облачной руки (по умолчанию claude-code)",
    "  --timeout <ms>          таймаут агента и gate (по умолчанию 600000)",
    "  --local-timeout-by-class <class=ms,...>  HYB-0.6: таймаут локальной ноги по классам (напр. build=300000,patch=300000,docs=300000); облачная нога и preflight не затрагиваются; классы без записи — глобальный --timeout",
    "  --token-budget <n>      бюджет токенов попытки: abort при накопленных ≥ n (по умолчанию 2000000 — предохранитель от петель; успешная задача набирает 300-800k; 0 — выкл; TI-9)",
    "  --modeled-input-per-1k <n>  HYB-0.2 modeled: сценарная цена входа облачной руки, USD/1k (только парой с --modeled-output-per-1k)",
    "  --modeled-output-per-1k <n> HYB-0.2 modeled: сценарная цена выхода облачной руки, USD/1k",
    "  --modeled-cache-read-per-1k <n> HYB-0.2 modeled: цена cache.read, USD/1k (опционально; без неё кэш считается по входной цене)",
    "  --modeled-price-source <txt> HYB-0.2 modeled: источник цен для methodology отчёта",
    "  --modeled-price-as-of <YYYY-MM-DD> HYB-0.2 modeled: дата среза цены (по умолчанию сегодня)",
    "  --agent-steps <n>       TI-10: ограниченный агент opencode (шаги+allowlist) для triage/summary/read-only (по умолчанию 0 — выкл; эксперимент 2026-12-14 критерий не подтвердил, см. CHANGELOG)",
    "  --out <path>            JSONL сырых артефактов попыток (по умолчанию hybrid-attempts.jsonl)",
    "  --report-out <path>     JSON-отчёт агрегации после прогона",
    "  --md-out <path>         Markdown-отчёт агрегации после прогона",
    "  --keep                  не удалять worktree после попыток",
    "  --skip-cloud-preflight  пропустить облачный preflight (только отладка)",
    "  --skip-local-preflight  пропустить локальный preflight (только отладка)",
    "  --help                  эта справка",
  ].join("\n");
}

// HYB-0.6: per-class бюджет локальной ноги (эксперимент по атласу отказов
// docs/hybrid-0.5-failure-atlas-2026-12-20.md): flip-классам ранняя эскалация
// вместо сжигания глобальных 600 s. Только локальные ноги (always-local и
// router-local); облако/preflight — глобальный --timeout без изменений.
function parseLocalTimeoutByClass(value) {
  const map = {};
  for (const part of value.split(",").map((v) => v.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq <= 0) throw new Error(`--local-timeout-by-class: нужен формат class=ms (получено «${part}»)`);
    const cls = part.slice(0, eq).trim();
    const ms = Number(part.slice(eq + 1).trim());
    if (!Number.isFinite(ms) || ms <= 0) throw new Error(`--local-timeout-by-class: для класса «${cls}» нужен положительный ms`);
    map[cls] = ms;
  }
  if (Object.keys(map).length === 0) throw new Error("--local-timeout-by-class: нужен хотя бы один класс=ms");
  return map;
}

function localTimeoutForClass(options, taskClass) {
  return options.localTimeoutByClass?.[taskClass] ?? options.timeoutMs;
}

function parseArgs(argv) {
  const options = { ...DEFAULTS, keep: false, localTimeoutByClass: {} };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg}: нужно значение`);
      return value;
    };
    switch (arg) {
      case "--repo": options.repo = next(); break;
      case "--tasks":
        options.tasks = next().split(",").map((v) => v.trim()).filter(Boolean);
        break;
      case "--arms":
        options.arms = next().split(",").map((v) => v.trim()).filter(Boolean);
        break;
      case "--local-model": options.localModel = next(); break;
      case "--local-harness": options.localHarness = next(); break;
      case "--cloud-model": options.cloudModel = next(); break;
      case "--cloud-harness": options.cloudHarness = next(); break;
      case "--timeout": options.timeoutMs = Number(next()); break;
      case "--local-timeout-by-class": options.localTimeoutByClass = parseLocalTimeoutByClass(next()); break;
      case "--token-budget": options.tokenBudget = Number(next()); break;
      case "--agent-steps": options.agentSteps = Number(next()); break;
      case "--modeled-input-per-1k": options.modeledInputPer1kUsd = Number(next()); break;
      case "--modeled-output-per-1k": options.modeledOutputPer1kUsd = Number(next()); break;
      case "--modeled-cache-read-per-1k": options.modeledCacheReadPer1kUsd = Number(next()); break;
      case "--modeled-price-source": options.modeledPriceSource = next(); break;
      case "--modeled-price-as-of": options.modeledPriceAsOf = next(); break;
      case "--out": options.out = next(); break;
      case "--input": options.input = next(); break;
      case "--report-out": options.reportOut = next(); break;
      case "--md-out": options.mdOut = next(); break;
      case "--md": options.mdOut = next(); break;
      case "--keep": options.keep = true; break;
      case "--skip-cloud-preflight": options.skipCloudPreflight = true; break;
      case "--skip-local-preflight": options.skipLocalPreflight = true; break;
      case "--help":
      case "-h": options.help = true; break;
      default: throw new Error(`неизвестный аргумент: ${arg}`);
    }
  }
  return options;
}

function writeText(file, text) {
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text, "utf8");
  return target;
}

function runCorpus() {
  const errors = validateHybridCorpus(HYBRID_CORPUS);
  console.log(JSON.stringify({ tasks: HYBRID_CORPUS, validationErrors: errors }, null, 2));
  return errors.length > 0 ? 1 : 0;
}

function runReport(options) {
  if (!options.input) {
    console.error("hybrid-bench report: укажите --input <jsonl>");
    return 2;
  }
  const input = path.resolve(options.input);
  if (!fs.existsSync(input)) {
    console.error(`hybrid-bench report: файл не найден: ${input}`);
    return 2;
  }
  const parsed = parseHybridBenchJsonl(fs.readFileSync(input, "utf8"));
  const report = buildHybridBenchReport(parsed.records);
  if (options.out) console.error(`hybrid-bench: JSON-отчёт ${writeText(options.out, `${JSON.stringify(report, null, 2)}\n`)}`);
  const markdown = formatHybridBenchMarkdown(report);
  if (options.mdOut) console.error(`hybrid-bench: Markdown-отчёт ${writeText(options.mdOut, markdown)}`);
  if (!options.out && !options.mdOut) console.log(markdown);
  else console.log(formatHybridBenchMarkdown(report));
  if (parsed.errors.length > 0) {
    console.error(`hybrid-bench report: ${parsed.errors.length} битых строк(и) в ${input}`);
    return 1;
  }
  return parsed.records.length > 0 ? 0 : 2;
}

/** HYB-1.2: shadow-предиктор Router v2 по готовому JSONL (без запуска агентов). */
function runShadow(options) {
  if (!options.input) {
    console.error("hybrid-bench shadow: укажите --input <jsonl>");
    return 2;
  }
  const input = path.resolve(options.input);
  if (!fs.existsSync(input)) {
    console.error(`hybrid-bench shadow: файл не найден: ${input}`);
    return 2;
  }
  const parsed = parseHybridBenchJsonl(fs.readFileSync(input, "utf8"));
  const report = evaluateHybridRouterV2Shadow(parsed.records);
  if (options.out) console.error(`hybrid-bench: shadow-отчёт ${writeText(options.out, `${JSON.stringify(report, null, 2)}\n`)}`);
  console.log(formatHybridRouterV2Markdown(report));
  if (parsed.errors.length > 0) {
    console.error(`hybrid-bench shadow: ${parsed.errors.length} битых строк(и) в ${input}`);
    return 1;
  }
  return 0;
}

/** HYB-3.2: недельный Pareto-отчёт по готовому JSONL (CLI = тот же билдер ядра). */
function runWeekly(options) {
  if (!options.input) {
    console.error("hybrid-bench weekly: укажите --input <jsonl>");
    return 2;
  }
  const input = path.resolve(options.input);
  if (!fs.existsSync(input)) {
    console.error(`hybrid-bench weekly: файл не найден: ${input}`);
    return 2;
  }
  const parsed = parseHybridBenchJsonl(fs.readFileSync(input, "utf8"));
  const report = buildHybridParetoWeeklyReport(parsed.records);
  if (options.out) console.error(`hybrid-bench: weekly-отчёт ${writeText(options.out, `${JSON.stringify(report, null, 2)}\n`)}`);
  console.log(formatHybridParetoWeeklyMarkdown(report));
  if (parsed.errors.length > 0) {
    console.error(`hybrid-bench weekly: ${parsed.errors.length} битых строк(и) в ${input}`);
    return 1;
  }
  return 0;
}

/** HYB-1.4: калибровка Router v2, sweep порогов и дрейф признаков (CLI = тот же билдер ядра). */
function runCalibrate(options) {
  if (!options.input) {
    console.error("hybrid-bench calibrate: укажите --input <jsonl>");
    return 2;
  }
  const input = path.resolve(options.input);
  if (!fs.existsSync(input)) {
    console.error(`hybrid-bench calibrate: файл не найден: ${input}`);
    return 2;
  }
  const parsed = parseHybridBenchJsonl(fs.readFileSync(input, "utf8"));
  const report = evaluateHybridRouterV2Calibration(parsed.records);
  if (options.out) console.error(`hybrid-bench: калибровка ${writeText(options.out, `${JSON.stringify(report, null, 2)}\n`)}`);
  console.log(formatHybridRouterV2CalibrationMarkdown(report));
  if (parsed.errors.length > 0) {
    console.error(`hybrid-bench calibrate: ${parsed.errors.length} битых строк(и) в ${input}`);
    return 1;
  }
  return 0;
}

/** HYB-3.1: валидация пользовательской hybrid-политики (CLI = та же схема ядра, что RPC/ядро). */
function runPolicy(options) {
  if (!options.input) {
    console.error("hybrid-bench policy: укажите --input <policy.json>");
    return 2;
  }
  const input = path.resolve(options.input);
  if (!fs.existsSync(input)) {
    console.error(`hybrid-bench policy: файл не найден: ${input}`);
    return 2;
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(input, "utf8"));
  } catch (error) {
    console.error(`hybrid-bench policy: невалидный JSON в ${input}: ${error?.message ?? error}`);
    return 1;
  }
  const result = validateHybridPolicy(raw);
  if (!result.ok || !result.policy) {
    for (const problem of result.errors) console.error(`hybrid-bench policy: ${problem}`);
    return 1;
  }
  console.log(JSON.stringify(result.policy, null, 2));
  return 0;
}

/** HYB-3.5: реестр провайдеров (список пресетов) или валидация одного конфига из файла. */
function runProviders(options) {
  if (options.input) {
    const input = path.resolve(options.input);
    if (!fs.existsSync(input)) {
      console.error(`hybrid-bench providers: файл не найден: ${input}`);
      return 2;
    }
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(input, "utf8"));
    } catch (error) {
      console.error(`hybrid-bench providers: невалидный JSON в ${input}: ${error?.message ?? error}`);
      return 1;
    }
    const result = validateHybridProviderConfig(raw);
    if (!result.ok || !result.provider) {
      for (const problem of result.errors) console.error(`hybrid-bench providers: ${problem}`);
      return 1;
    }
    console.log(JSON.stringify(result.provider, null, 2));
    return 0;
  }
  const presets = HYBRID_PROVIDER_PRESETS.map((preset) => ({
    providerId: preset.providerId,
    displayName: preset.displayName,
    compatModes: preset.compatModes,
    baseUrls: preset.baseUrls,
    models: preset.models,
    authModes: preset.authModes,
    referencePricesCount: preset.referencePrices.length,
    liveSmokeNote: preset.liveSmokeNote,
  }));
  console.log(JSON.stringify(presets, null, 2));
  return 0;
}

/**
 * HYB-0.1 физическая находка: на Windows `opencode` в PATH часто только
 * npm-шимы (.ps1/.cmd) — spawn(shell:false) даёт ENOENT. Если настоящий
 * бинарь лежит в npm-пакете opencode-ai, подставляем его через
 * AGENT_COMMAND_PATH. Явный AGENT_COMMAND_PATH пользователя не трогаем.
 * QA-HYB-4 (12.12.2026): явный AGENT_ARGS="run --auto" здесь больше НЕ
 * ставим — он обходил V2-детект инвокера, а голый `run --auto` у V2
 * молча виснет на background-service (>90 с, ноль байт); инвокер сам
 * добавляет `--standalone` для бинаря `@opencode/cli`.
 */
function binaryOverrideEnv(harness, env) {
  if (env.AGENT_COMMAND_PATH) return {};
  if (process.platform !== "win32" || harness !== "opencode") return {};
  const appdata = env.APPDATA ?? process.env.APPDATA;
  if (!appdata) return {};
  // V2-бинарь (@opencode/cli, шим opencode2) в приоритете: V1-бинарь
  // (opencode-ai/bin) отвергает V2-конфиги репозитория (Permissions V2).
  const candidates = [
    path.join(appdata, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
    path.join(appdata, "npm", "node_modules", "opencode-ai", "bin", "opencode.exe"),
  ];
  const exe = candidates.find((c) => fs.existsSync(c));
  return exe ? { AGENT_COMMAND_PATH: exe } : {};
}

function providerOf(model, harness) {
  if (!model) return harness;
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : harness;
}

/**
 * HYB-0.2 modeled-прогон: сценарная датированная книга цен облачной руки
 * из CLI-флагов. {book:null} — modeled выкл; {error} — частичная пара цен
 * или невалидная книга (runBench завершается кодом 2 до preflight'ов).
 */
function buildModeledPriceBook(options) {
  const input = options.modeledInputPer1kUsd;
  const output = options.modeledOutputPer1kUsd;
  if (input === null && output === null) return { book: null, error: null };
  if (input === null || output === null) {
    return {
      book: null,
      error: "HYB-0.2 modeled: цены входа и выхода задаются только парой (--modeled-input-per-1k/--modeled-output-per-1k)",
    };
  }
  const book = {
    entries: [
      {
        modelId: options.cloudModel,
        inputPer1kUsd: input,
        outputPer1kUsd: output,
        cacheReadPer1kUsd: options.modeledCacheReadPer1kUsd ?? null,
        priceAsOf: options.modeledPriceAsOf ?? new Date().toISOString().slice(0, 10),
        source: options.modeledPriceSource ?? "CLI modeled prices",
      },
    ],
  };
  const errors = validateReferencePriceBook(book);
  if (errors.length > 0) return { book: null, error: `HYB-0.2 modeled: книга цен невалидна: ${errors.join("; ")}` };
  return { book, error: null };
}

function extractUsage(harness, stdout, model, preNormalized, modeledBook = null) {
  // HYB-0.3: полная стоимость считается только по нормализованным полям.
  let normalized = preNormalized ?? null;
  if (!normalized) {
    try {
      normalized = normalizeInvocationUsage({ stdout: String(stdout ?? "") }, harness, { modelId: model });
    } catch {
      normalized = null;
    }
  }
  if (!normalized) {
    return { tokensIn: null, tokensOut: null, totalTokens: null, cacheReadTokens: null, costUsd: null, costSource: "unknown" };
  }
  // HYB-0.2 modeled: reported-$0 облачной руки заменяется датированной
  // оценкой, только если modeled-книга задана явно (сценарий, не списание).
  const effective = applyModeledPriceOverride(normalized, model, modeledBook);
  return {
    tokensIn: effective.tokensIn,
    tokensOut: effective.tokensOut,
    totalTokens: effective.tokensTotal,
    cacheReadTokens: effective.cacheReadTokens ?? null,
    costUsd: effective.costUsd,
    costSource: effective.costSource,
  };
}

function runGate(worktreePath, gateCommand, timeoutMs) {
  const started = Date.now();
  const result = spawnSync(gateCommand, {
    cwd: worktreePath,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    shell: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    exitCode: result.status ?? null,
    durationMs: Date.now() - started,
    timedOut: result.error?.code === "ETIMEDOUT",
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

// HYB-1.1: хвост вывода попытки — последние строки с капом; пусто → null.
function tailOf(text, maxLines = 20, maxChars = 2000) {
  const t = String(text ?? "");
  if (t.trim() === "") return null;
  const lines = t.split(/\r?\n/).slice(-maxLines).join("\n");
  return lines.length > maxChars ? lines.slice(-maxChars) : lines;
}

// HYB-1.1: снимок признаков на момент попытки. Что не измерено — честный null
// (budgeter/VRAM/probe/egress здесь недоступны и домыслами не заполняются).
function buildAttemptFeatures({ task, harness, model, timeoutMs, isCloud, repoIdentity }) {
  const gatePaths = [...String(task.gateCommand ?? "").matchAll(/[\w./-]+\.[a-z]+/g)].map((m) => m[0]);
  return buildHybridFeatureSnapshot({
    taskType: task.taskClass,
    toolPresetClass: task.taskClass,
    repoIdentity: repoIdentity ?? null,
    languages: languagesFromPaths(gatePaths),
    gatePresent: true,
    gateType: "command",
    deadlineMs: timeoutMs,
    harnessId: harness,
    providerId: model ? providerOf(model, harness) : null,
    modelId: model ?? null,
    routedToCloud: isCloud === true,
  });
}

async function runAttempt({ task, arm, attemptIndex, harness, model, worktreePath, timeoutMs, tokenBudget = 0, agentSteps = 0, isCloud = false, repoIdentity = null, modeledBook = null }) {
  const started = Date.now();
  // TI-10: ограниченный агент — только opencode-harness и только тривиальные
  // классы (allowlist задан). Применённые значения пишутся в запись попытки.
  // TI-10: механизм активен только при явном --agent-steps > 0 (steps И allowlist);
  // дефолт 0 = байт-в-байт прежний bench без --agent.
  const trivialAllowlist = agentSteps > 0 && harness === "opencode" ? TRIVIAL_AGENT_TOOLS[task.taskClass] : undefined;
  const agentStepsLimit = trivialAllowlist && agentSteps > 0 ? agentSteps : undefined;
  const agentToolAllowlist = trivialAllowlist;
  const promptHash = hashHybridPrompt(task.prompt);
  if (!model) {
    return {
      schemaVersion: HYBRID_BENCH_SCHEMA_VERSION,
      recordedAt: new Date().toISOString(),
      taskId: task.id, taskClass: task.taskClass, language: task.language,
      arm, attemptIndex, harness, providerId: null, model: "unknown",
      promptHash, verdict: "error", gatePassed: false, gateExitCode: null,
      gateDurationMs: null, durationMs: Date.now() - started,
      tokensIn: null, tokensOut: null, totalTokens: null,
      cacheReadTokens: null,
      costUsd: null, costSource: "unknown",
      firstPass: false, escalationReason: "infra",
      worktreePath, worktreeIsolated: worktreePath !== null,
      agentStepsLimit: agentStepsLimit ?? null,
      agentToolAllowlist: agentToolAllowlist ?? null,
      error: "модель не задана для этой руки (--cloud-model / --local-model)",
      stdoutTail: null, stderrTail: null,
      features: buildAttemptFeatures({ task, harness, model: null, timeoutMs, isCloud, repoIdentity }),
      bundleMode: bundleModeOf(harness),
    };
  }
  const invoker = resolveInvoker(harness);
  const env = {
    ...process.env,
    PATH: process.env.PATH ?? process.env.Path ?? "",
    AGENT_CWD: worktreePath ?? process.cwd(),
    ...binaryOverrideEnv(harness, process.env),
    // HYB-0.2 repeat 2026-12-16: свежий --standalone сервер потерял маршрут
    // free-модели (provider.no-route в cloud preflight при рабочем service-пути),
    // а локальная рука на service-пути зависает (QA-HYB-4) — облако на service,
    // локаль на авто-выборе инвокера. Явный env владельца старше этого дефолта.
    ...(harness === "opencode" && isCloud && process.env.AGENT_OPENCODE_STANDALONE === undefined
      ? { AGENT_OPENCODE_STANDALONE: "0" }
      : {}),
  };
  let agent;
  try {
    // QA-HYB-11: петля невалидных tool-call аргументов у локальной модели
    // не должна сжигать весь timeout попытки — ранний abort по 3 маркерам.
    // QA-HYB-13: opencode в текстовом режиме usage не печатает (токены
    // unknown 6/6 в HYB-0.2 repeat) — для opencode просим --format json,
    // usage/cost тогда нормализуются из step_finish событий.
    agent = await invoker.invoke({
      prompt: task.prompt,
      model,
      timeoutMs,
      env,
      invalidToolCallAbortLimit: 3,
      // TI-9 (CR-10): петля одинаковых валидных вызовов без лимита сжигала
      // 1–2M токенов за попытку (снапшот 2026-12-13) — ранний abort по порогу 5.
      identicalToolCallAbortLimit: IDENTICAL_TOOL_CALL_LOOP_MIN_OCCURRENCES,
      // TI-9: бюджет токенов попытки — раздутый контекст/петля без повторов
      // сигнатур не должна сжигать весь timeout (остаток TI-9).
      tokenBudgetAbortLimit: tokenBudget,
      // TI-10: ограниченный агент opencode для тривиальных классов (см. выше).
      agentStepsLimit,
      agentToolAllowlist,
      jsonOutput: harness === "opencode",
    });
  } catch (error) {
    agent = { exitCode: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error), timedOut: false };
  }
  const agentDurationMs = Date.now() - started;
  let gate = null;
  if (agent.exitCode === 0 && worktreePath) {
    gate = runGate(worktreePath, task.gateCommand, timeoutMs);
  }
  const gatePassed = gate !== null && gate.exitCode === 0;
  const escalationReason = classifyEscalationReason({
    gatePassed,
    agentExitCode: agent.exitCode,
    gateExitCode: gate?.exitCode ?? null,
    timedOut: agent.timedOut === true || gate?.timedOut === true,
    abortedOnTokenBudget: agent.abortedOnTokenBudget === true,
    stdout: `${agent.stdout ?? ""}\n${gate?.stdout ?? ""}`,
    stderr: `${agent.stderr ?? ""}\n${gate?.stderr ?? ""}`,
  });
  const usage = extractUsage(harness, agent.stdout, model, agent.usage, modeledBook);
  const errorParts = [];
  if (agent.timedOut) errorParts.push(`agent timeout ${timeoutMs} ms`);
  else if (agent.abortedOnInvalidToolCall) errorParts.push("agent aborted: repeated invalid tool call (QA-HYB-11)");
  else if (agent.abortedOnTokenBudget) errorParts.push(`agent aborted: token budget exceeded (${agent.tokenBudgetTokensUsed ?? "?"} >= ${tokenBudget}, TI-9)`);
  else if (agent.exitCode !== 0) errorParts.push(`agent exit ${agent.exitCode ?? "null"}`);
  if (agent.exitCode !== 0) {
    const tail = String(agent.stderr ?? "").trim().split(/\r?\n/).slice(-5).join(" | ");
    if (tail) console.error(`hybrid-bench: ${task.id}/${arm} agent stderr tail: ${tail.slice(0, 400)}`);
  }
  if (gate && gate.exitCode !== 0) errorParts.push(`gate exit ${gate.exitCode ?? "null"}`);
  return {
    schemaVersion: HYBRID_BENCH_SCHEMA_VERSION,
    recordedAt: new Date().toISOString(),
    taskId: task.id, taskClass: task.taskClass, language: task.language,
    arm, attemptIndex, harness, providerId: providerOf(model, harness), model,
    promptHash,
    verdict: agent.exitCode !== 0 ? "error" : gatePassed ? "pass" : "fail",
    gatePassed,
    gateExitCode: gate?.exitCode ?? null,
    gateDurationMs: gate?.durationMs ?? null,
    durationMs: agentDurationMs + (gate?.durationMs ?? 0),
    ...usage,
    firstPass: attemptIndex === 1 && gatePassed,
    escalationReason,
    worktreePath,
    worktreeIsolated: worktreePath !== null,
    error: errorParts.length > 0 ? errorParts.join("; ") : null,
    abortedOnTokenBudget: agent.abortedOnTokenBudget === true,
    tokenBudgetTokensUsed: agent.tokenBudgetTokensUsed ?? null,
    agentStepsLimit: agentStepsLimit ?? null,
    agentToolAllowlist: agentToolAllowlist ?? null,
    stdoutTail: tailOf(agent.stdout),
    stderrTail: tailOf(agent.stderr),
    features: buildAttemptFeatures({ task, harness, model, timeoutMs, isCloud, repoIdentity }),
    bundleMode: bundleModeOf(harness),
  };
}

function repoSnapshot(repo) {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8", windowsHide: true });
  const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: repo, encoding: "utf8", windowsHide: true });
  return { head: (head.stdout ?? "").trim(), status: status.stdout ?? "" };
}

// B1 hygiene (2026-12-15): kill прерванного прогона (taskkill по дереву процесса)
// не даёт finally-очистке сработать — E1 оставил 7 bench-worktree и веток.
// Sweep на старте run убирает ТОЛЬКО bench-именованные worktree (шаблон
// hybrid-<task>-<arm>-… / hybrid-(cloud|local)-preflight-… на ветке
// agent-steward/hybrid-…) старше 120 с: свежие не трогаем (возможен параллельный
// bench), locked не трогаем, чужие probe-worktree шаблону не совпадают. Ошибки
// уборки не фатальны — прогон важнее гигиены.
const BENCH_WORKTREE_TYPED = [/-always-local-/, /-always-cloud-/, /-router-/, /-cloud-preflight-/, /-local-preflight-/];
async function sweepStaleBenchWorktrees(repo) {
  const listed = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8", windowsHide: true });
  if (listed.status !== 0) return;
  const entries = [];
  let cur = null;
  for (const line of (listed.stdout ?? "").split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice("worktree ".length).trim(), branch: null, locked: false };
      entries.push(cur);
    } else if (cur && line.startsWith("branch ")) {
      cur.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (cur && line.startsWith("locked")) {
      cur.locked = true;
    } else if (!line.trim()) {
      cur = null;
    }
  }
  for (const e of entries) {
    const base = path.basename(e.path);
    if (!base.startsWith("hybrid-") || !BENCH_WORKTREE_TYPED.some((re) => re.test(base))) continue;
    if (!e.branch || !e.branch.startsWith("agent-steward/hybrid-") || e.locked) continue;
    let mtimeMs;
    try {
      mtimeMs = fs.statSync(e.path).mtimeMs;
    } catch {
      continue; // каталога нет — мёртвую регистрацию чистят другие инструменты
    }
    if (Date.now() - mtimeMs < 120_000) continue; // свежий: возможен живой параллельный bench
    const removed = await removeRunWorktree({ path: e.path, repoRoot: repo, branch: e.branch, deleteBranch: true });
    if (removed.ok) console.error(`hybrid-bench: убрал stale worktree ${e.path} (branch ${e.branch})`);
    else console.error(`hybrid-bench: не удалось убрать stale worktree ${e.path}: ${removed.error}`);
  }
}

async function runBench(options) {
  const corpusErrors = validateHybridCorpus(HYBRID_CORPUS);
  if (corpusErrors.length > 0) {
    console.error(`hybrid-bench: корпус невалиден: ${corpusErrors.join("; ")}`);
    return 2;
  }
  for (const arm of options.arms) {
    if (!HYBRID_ARMS.includes(arm)) {
      console.error(`hybrid-bench: неизвестная рука ${arm}`);
      return 2;
    }
  }
  const tasks = options.tasks
    ? HYBRID_CORPUS.filter((t) => options.tasks.includes(t.id))
    : [...HYBRID_CORPUS];
  if (options.tasks && tasks.length !== options.tasks.length) {
    const missing = options.tasks.filter((id) => !tasks.some((t) => t.id === id));
    console.error(`hybrid-bench: задач нет в корпусе: ${missing.join(", ")}`);
    return 2;
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    console.error("hybrid-bench: --timeout должен быть положительным числом");
    return 2;
  }
  // HYB-0.6: класс в --local-timeout-by-class обязан существовать в корпусе —
  // опечатка не должна тихо превращаться в глобальный таймаут на всём прогоне.
  const corpusClasses = new Set(HYBRID_CORPUS.map((t) => t.taskClass));
  const unknownTimeoutClass = Object.keys(options.localTimeoutByClass ?? {}).find((c) => !corpusClasses.has(c));
  if (unknownTimeoutClass) {
    console.error(`hybrid-bench: --local-timeout-by-class: класс «${unknownTimeoutClass}» отсутствует в корпусе (${[...corpusClasses].join(", ")})`);
    return 2;
  }
  const { book: modeledBook, error: modeledError } = buildModeledPriceBook(options);
  if (modeledError) {
    console.error(`hybrid-bench: ${modeledError}`);
    return 2;
  }
  if (modeledBook) {
    const e = modeledBook.entries[0];
    console.error(
      `hybrid-bench: HYB-0.2 modeled prices для ${e.modelId}: input $${e.inputPer1kUsd}/1k, output $${e.outputPer1kUsd}/1k, cache_read $${e.cacheReadPer1kUsd ?? "—"}/1k (${e.source}, ${e.priceAsOf})`,
    );
  }
  const repo = path.resolve(options.repo ?? process.cwd());
  const gitRoot = await isGitRepository(repo);
  if (!gitRoot) {
    console.error(`hybrid-bench: ${repo} не является git-репозиторием`);
    return 2;
  }
  // B1: stale bench-worktree убираем ДО снапшота — иначе уборка во время
  // прогона выглядела бы для guard'а изменением репозитория.
  await sweepStaleBenchWorktrees(gitRoot);
  const before = repoSnapshot(gitRoot);
  const records = [];
  const worktrees = [];
  try {
    // TI-7: облачный preflight ДО основного цикла. Снапшот 2026-12-12 показал
    // always-cloud 0/6 (все infra) и retention=null — bench с мёртвой облачной
    // ногой не должен жечь попытки: крошечная проба обязана пройти, иначе
    // явный abort (код 3) без единой записи попыток.
    if ((options.arms.includes("always-cloud") || options.arms.includes("router")) && !options.skipCloudPreflight) {
      if (!options.cloudModel) {
        console.error("hybrid-bench: cloud preflight abort: --cloud-model не задан, облачная рука недостижима; bench не запущен, записи не пишутся");
        return 3;
      }
      const preflightName = `hybrid-cloud-preflight-${Date.now().toString(36)}`;
      const createdPreflight = await createRunWorktree({ repoDir: gitRoot, taskName: preflightName });
      if (!createdPreflight.ok) {
        console.error(`hybrid-bench: cloud preflight abort: worktree не создан: ${createdPreflight.error}`);
        return 3;
      }
      worktrees.push(createdPreflight.worktree);
      const probe = await runAttempt({ task: CLOUD_PREFLIGHT_TASK, arm: "preflight", attemptIndex: 1, harness: options.cloudHarness, model: options.cloudModel, worktreePath: createdPreflight.worktree.path, timeoutMs: Math.min(options.timeoutMs, 120_000), tokenBudget: options.tokenBudget, agentSteps: options.agentSteps, isCloud: true, repoIdentity: gitRoot, modeledBook });
      const preflight = evaluateCloudPreflight(probe);
      if (!preflight.ok) {
        const tailLines = [probe?.stderrTail, probe?.stdoutTail]
          .flatMap((value) => (typeof value === 'string' ? value.split(/\r?\n/) : []))
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(-2);
        const tailText = tailLines.length ? `; agent tail: ${tailLines.join(' | ').slice(0, 800)}` : '';
        console.error(`hybrid-bench: cloud preflight abort: ${preflight.reason}${tailText}`);
        return 3;
      }
      console.log(`hybrid-bench: cloud preflight ok (${probe.durationMs ?? "—"} ms, ${options.cloudModel})`);
    }
    // HYB-0.2 prerequisite fix (2026-12-15): локальный preflight по той же
    // схеме. Прежняя дефолтная локальная модель (ollama/qwen3-light) через
    // opencode-харнесс физически не отвечает (0 событий за 369 с на
    // тривиальном промпте при рабочем прямом ollama) — без пробы
    // датированный прогон выжигал 300 с × N попыток локальной руки.
    // Дефолт с тех пор заменён на достижимую Qwen3-4B (см. DEFAULTS).
    if ((options.arms.includes("always-local") || options.arms.includes("router")) && !options.skipLocalPreflight) {
      const localPreflightName = `hybrid-local-preflight-${Date.now().toString(36)}`;
      const createdLocalPreflight = await createRunWorktree({ repoDir: gitRoot, taskName: localPreflightName });
      if (!createdLocalPreflight.ok) {
        console.error(`hybrid-bench: local preflight abort: worktree не создан: ${createdLocalPreflight.error}`);
        return 3;
      }
      worktrees.push(createdLocalPreflight.worktree);
      // HYB-0.2 repeat 2026-12-16: кап локального preflight 600 c вместо 300 c —
      // ручная проба той же standalone-командой инвокера в пустом каталоге
      // завершилась exit 0 за 313 c (генерация шага 311 c; прямой ollama при
      // этом отвечает за ~4 c), а worktree-preflight дважды абортился на 300 c.
      // Кап 300 c — ложный abort здоровой, но медленной руки. Preflight в
      // корпус/отчёт не входит; таймаут попыток (--timeout) не меняется.
      const localProbe = await runAttempt({ task: LOCAL_PREFLIGHT_TASK, arm: "preflight", attemptIndex: 1, harness: options.localHarness, model: options.localModel, worktreePath: createdLocalPreflight.worktree.path, timeoutMs: Math.min(options.timeoutMs, 600_000), tokenBudget: options.tokenBudget, agentSteps: options.agentSteps, isCloud: false, repoIdentity: gitRoot, modeledBook });
      const localPreflight = evaluateLocalPreflight(localProbe);
      if (!localPreflight.ok) {
        const tailLines = [localProbe?.stderrTail, localProbe?.stdoutTail]
          .flatMap((value) => (typeof value === 'string' ? value.split(/\r?\n/) : []))
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(-2);
        const tailText = tailLines.length ? `; agent tail: ${tailLines.join(' | ').slice(0, 800)}` : '';
        console.error(`hybrid-bench: local preflight abort: ${localPreflight.reason}${tailText}; подсказка: нужна рабочая через opencode-харнесс локальная модель (--local-model)`);
        return 3;
      }
      console.log(`hybrid-bench: local preflight ok (${localProbe.durationMs ?? "—"} ms, ${options.localModel})`);
    }
    for (const task of tasks) {
      for (const arm of options.arms) {
        const taskName = `hybrid-${task.id}-${arm}-${Date.now().toString(36)}`;
        const created = await createRunWorktree({ repoDir: gitRoot, taskName });
        if (!created.ok) {
          console.error(`hybrid-bench: worktree не создан для ${task.id}/${arm}: ${created.error}`);
          records.push({
            schemaVersion: HYBRID_BENCH_SCHEMA_VERSION,
            recordedAt: new Date().toISOString(),
            taskId: task.id, taskClass: task.taskClass, language: task.language,
            arm, attemptIndex: 1, harness: options.localHarness, providerId: null, model: "unknown",
            promptHash: hashHybridPrompt(task.prompt), verdict: "error", gatePassed: false,
            gateExitCode: null, gateDurationMs: null, durationMs: null,
            tokensIn: null, tokensOut: null, totalTokens: null,
            cacheReadTokens: null,
            costUsd: null, costSource: "unknown", firstPass: false,
            escalationReason: "infra", worktreePath: null, worktreeIsolated: false,
            error: `worktree: ${created.error}`,
            stdoutTail: null, stderrTail: null,
            features: buildAttemptFeatures({ task, harness: options.localHarness, model: null, timeoutMs: arm === "always-cloud" ? options.timeoutMs : localTimeoutForClass(options, task.taskClass), isCloud: arm === "always-cloud", repoIdentity: gitRoot }),
            bundleMode: bundleModeOf(options.localHarness),
          });
          continue;
        }
        worktrees.push(created.worktree);
        const worktreePath = created.worktree.path;
        // HYB-0.6: эффективный бюджет локальной ноги этого класса; features
        // попытки получают его же через timeoutMs (deadlineMs в записи).
        const localTimeoutMs = localTimeoutForClass(options, task.taskClass);
        if (arm === "always-local") {
          records.push(await runAttempt({ task, arm, attemptIndex: 1, harness: options.localHarness, model: options.localModel, worktreePath, timeoutMs: localTimeoutMs, tokenBudget: options.tokenBudget, agentSteps: options.agentSteps, isCloud: false, repoIdentity: gitRoot, modeledBook }));
        } else if (arm === "always-cloud") {
          records.push(await runAttempt({ task, arm, attemptIndex: 1, harness: options.cloudHarness, model: options.cloudModel, worktreePath, timeoutMs: options.timeoutMs, tokenBudget: options.tokenBudget, agentSteps: options.agentSteps, isCloud: true, repoIdentity: gitRoot, modeledBook }));
        } else {
          // router: локальная попытка в worktree, при gate-fail — облачная
          // ступень по тому же артефакту (fix-not-redo — HYB-2.2, здесь только замер).
          const local = await runAttempt({ task, arm, attemptIndex: 1, harness: options.localHarness, model: options.localModel, worktreePath, timeoutMs: localTimeoutMs, tokenBudget: options.tokenBudget, agentSteps: options.agentSteps, isCloud: false, repoIdentity: gitRoot, modeledBook });
          records.push(local);
          if (!local.gatePassed) {
            records.push(await runAttempt({ task, arm, attemptIndex: 2, harness: options.cloudHarness, model: options.cloudModel, worktreePath, timeoutMs: options.timeoutMs, tokenBudget: options.tokenBudget, agentSteps: options.agentSteps, isCloud: true, repoIdentity: gitRoot, modeledBook }));
          }
        }
        const last = records[records.length - 1];
        console.error(`hybrid-bench: ${task.id} ${arm} → ${last.gatePassed ? "PASS" : "FAIL"} (${last.durationMs ?? "—"} ms${last.escalationReason !== "none" ? `, ${last.escalationReason}` : ""})`);
      }
    }
  } finally {
    if (!options.keep) {
      for (const worktree of worktrees) {
        const removed = await removeRunWorktree({ path: worktree.path, repoRoot: worktree.repoRoot, branch: worktree.branch, deleteBranch: true });
        if (!removed.ok) console.error(`hybrid-bench: не удалось удалить worktree ${worktree.path}: ${removed.error}`);
      }
    }
  }
  const after = repoSnapshot(gitRoot);
  if (before.head !== after.head || before.status !== after.status) {
    console.error("hybrid-bench: основной репозиторий изменился во время прогона; результаты не записаны");
    return 1;
  }
  const outFile = path.resolve(gitRoot, options.out);
  const lines = records.map(serializeHybridAttempt);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.appendFileSync(outFile, `${lines.join("\n")}\n`, "utf8");
  const report = buildHybridBenchReport(records);
  if (modeledBook) {
    const e = modeledBook.entries[0];
    report.methodology.push(
      `HYB-0.2 modeled-прогон: облачная рука оценена по сценарной датированной книге цен (${e.source}; priceAsOf=${e.priceAsOf}; input $${e.inputPer1kUsd}/1k, output $${e.outputPer1kUsd}/1k, cache_read $${e.cacheReadPer1kUsd ?? "—"}/1k). costSource=estimated у облачных попыток с reported $0 — модель платного тарифа той же модели, не фактическое списание free-tier; экономия ниже считается по modeled-ценам единообразно для always-cloud и router-эскалаций.`,
    );
  }
  if (options.reportOut) console.error(`hybrid-bench: JSON-отчёт ${writeText(options.reportOut, `${JSON.stringify(report, null, 2)}\n`)}`);
  if (options.mdOut) console.error(`hybrid-bench: Markdown-отчёт ${writeText(options.mdOut, formatHybridBenchMarkdown(report))}`);
  console.log(formatHybridBenchMarkdown(report));
  console.error(`hybrid-bench: сырые артефакты ${outFile} (${records.length} попыток)`);
  return records.some((r) => r.verdict === "error") ? 1 : 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const hasMode = argv[0] && !argv[0].startsWith("--");
  const mode = hasMode ? argv[0] : "run";
  const rest = hasMode ? argv.slice(1) : argv;
  let options;
  try {
    options = parseArgs(rest);
  } catch (error) {
    console.error(`hybrid-bench: ${error.message}`);
    return 2;
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }
  if (mode === "corpus") return runCorpus();
  if (mode === "report") return runReport(options);
  if (mode === "run") return runBench(options);
  if (mode === "shadow") return runShadow(options);
  if (mode === "policy") return runPolicy(options);
  if (mode === "weekly") return runWeekly(options);
  if (mode === "calibrate") return runCalibrate(options);
  if (mode === "providers") return runProviders(options);
  console.error(`hybrid-bench: неизвестный режим ${mode}`);
  return 2;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`hybrid-bench failed: ${error?.message ?? error}`);
    process.exit(1);
  });
