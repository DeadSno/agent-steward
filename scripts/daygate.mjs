#!/usr/bin/env node
/**
 * ST-129.7: `test:daygate` с таймингами и проверкой бюджета.
 *
 * Запускает четыре сьюта последовательно, печатает длительность каждого и
 * падает, если общий бюджет (по умолчанию 180 с) превышен. Это делает
 * регрессию бюджета машинно проверяемой.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DAYGATE_SUITES,
  evaluateDaygateBudget,
  formatDaygateJson,
  formatDaygateReport,
  resolveDaygateBudgetMs,
} from "../dist/core/daygate.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function usage() {
  return [
    "agent-steward daygate — тайминги и бюджет дневного gate (ST-129.7)",
    "",
    "Usage: node scripts/daygate.mjs [--budget <ms>] [--json] [--help]",
    "",
    `  --budget <ms>   общий бюджет, по умолчанию ${180000} (env ST1297_DAYGATE_BUDGET_MS)`,
    "  --json          вывести отчёт JSON вместо текста",
    "  --help          эта справка",
    "",
    `Сьюты: ${DAYGATE_SUITES.join(", ")}`,
  ].join("\n");
}

function parseArgs(argv) {
  const options = { budget: process.env.ST1297_DAYGATE_BUDGET_MS ?? null, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--budget") {
      options.budget = argv[index + 1] ?? null;
      index += 1;
    } else {
      console.error(`daygate: неизвестный аргумент ${arg}`);
      process.exit(2);
    }
  }
  return options;
}

function runSuite(suite, budgetMs) {
  const startedAt = Date.now();
  const result = spawnSync("npm", ["run", `test:${suite}`], {
    cwd: REPO_ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
    timeout: budgetMs + 60_000,
    windowsHide: true,
  });
  const durationMs = Date.now() - startedAt;
  const exitCode = result.error ? 1 : (result.status ?? 1);
  return { suite, exitCode, durationMs };
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  console.log(usage());
  process.exit(0);
}

const budgetMs = resolveDaygateBudgetMs(options.budget);
const results = [];
for (const suite of DAYGATE_SUITES) {
  results.push(runSuite(suite, budgetMs));
}

const report = evaluateDaygateBudget(results, budgetMs);
console.log(options.json ? formatDaygateJson(report) : formatDaygateReport(report));
process.exit(report.passed && !report.overBudget ? 0 : 1);
