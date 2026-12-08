#!/usr/bin/env node
/**
 * ST-129.6: A/B-прогон локальных моделей в изолированных worktree.
 *
 * Скрипт запускает один и тот же prompt и gate для каждой модели, пишет JSONL
 * и обновляет таблицу в docs/LOCAL-AI.md. Основной репозиторий не должен
 * меняться: до и после прогонов сверяется HEAD и `git status` без untracked.
 *
 * Пример:
 *   node scripts/ab-local.mjs --models qwen3:4b,mimo-v2.6:9b \
 *     --prompt "Прочитай README и верни FINDING/VERDICT" \
 *     --gate "node test/unit/test-docs.mjs" --runs 2
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  AB_SCHEMA_VERSION,
  formatAbSummaryText,
  hashPrompt,
  parseAbJsonl,
  renderAbTable,
  replaceAbTable,
  serializeAbRecord,
  summarizeAbRecords,
} from "../dist/core/ab-local.js";
import { createRunWorktree, isGitRepository, removeRunWorktree } from "../dist/core/worktree.js";

const DEFAULTS = {
  runs: 1,
  taskType: "general",
  timeoutMs: 180_000,
  out: "ab-local.jsonl",
  report: "docs/LOCAL-AI.md",
};

function usage() {
  return [
    "ST-129.6: A/B локальных моделей в изолированных worktree",
    "",
    "Запуск:",
    "  node scripts/ab-local.mjs --models <a,b> --prompt <text> --gate <command> [options]",
    "  node scripts/ab-local.mjs --models <a,b> --prompt-file <path> --gate <command> [options]",
    "",
    "Отчёт:",
    "  node scripts/ab-local.mjs report --input <jsonl> [--doc <markdown>] [--json]",
    "",
    "Опции запуска:",
    "  --repo <dir>          репозиторий (по умолчанию текущий каталог)",
    "  --models <a,b>        модели через запятую; без '/' добавляется ollama/",
    "  --prompt <text>       prompt для всех прогонов",
    "  --prompt-file <path>  прочитать prompt из файла",
    "  --gate <command>      команда gate, запускается в worktree",
    "  --runs <n>            прогонов на модель (по умолчанию 1)",
    "  --task-type <name>    класс задачи для агрегата (по умолчанию general)",
    "  --timeout <ms>        таймаут агента и gate (по умолчанию 180000)",
    "  --out <path>          JSONL-файл (по умолчанию ab-local.jsonl)",
    "  --report <path>       Markdown для таблицы (по умолчанию docs/LOCAL-AI.md)",
    "  --keep                не удалять worktree после прогона",
    "  --json                печатать итог в JSON",
    "  --help                эта справка",
    "",
    "Отчёт:",
    "  --input <path>        JSONL-файл прогонов (обязательно)",
    "  --doc <path>          обновить таблицу в Markdown-файле",
    "  --json                печатать сводку в JSON",
  ].join("\n");
}

function parseArgs(argv) {
  const options = { ...DEFAULTS, models: [], keep: false, json: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg}: нужно значение`);
      return value;
    };
    switch (arg) {
      case "--repo":
        options.repo = next();
        break;
      case "--models":
        options.models = next()
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean);
        break;
      case "--prompt":
        options.prompt = next();
        break;
      case "--prompt-file":
        options.promptFile = next();
        break;
      case "--gate":
        options.gate = next();
        break;
      case "--runs":
        options.runs = Number(next());
        break;
      case "--task-type":
        options.taskType = next();
        break;
      case "--timeout":
        options.timeoutMs = Number(next());
        break;
      case "--out":
        options.out = next();
        break;
      case "--report":
        options.report = next();
        break;
      case "--keep":
        options.keep = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`неизвестный аргумент: ${arg}`);
    }
  }
  return options;
}

function parseReportArgs(argv) {
  const options = { json: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg}: нужно значение`);
      return value;
    };
    switch (arg) {
      case "--input":
        options.input = next();
        break;
      case "--doc":
        options.doc = next();
        break;
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`неизвестный аргумент: ${arg}`);
    }
  }
  return options;
}

function normalizeModel(model) {
  return model.includes("/") ? model : `ollama/${model}`;
}

function safeTaskName(model, run) {
  const slug = model.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "model";
  return `ab-${slug}-${run}-${Date.now().toString(36)}`;
}

function git(repo, args) {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function repoSnapshot(repo) {
  const head = git(repo, ["rev-parse", "HEAD"]);
  const status = git(repo, ["status", "--porcelain", "--untracked-files=no"]);
  return { head: head.stdout.trim(), status: status.stdout };
}

function sameSnapshot(before, after) {
  return before.head === after.head && before.status === after.status;
}

function spawnTimed(command, args, options) {
  const started = Date.now();
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: options.timeoutMs,
    windowsHide: true,
    shell: options.shell ?? false,
    cwd: options.cwd,
    env: options.env,
  });
  const durationMs = Date.now() - started;
  const timedOut = result.error?.code === "ETIMEDOUT";
  return {
    status: result.status,
    signal: result.signal ?? null,
    durationMs,
    timedOut,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error?.message ?? null,
  };
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return { records: [], errors: [] };
  return parseAbJsonl(fs.readFileSync(file, "utf8"));
}

function updateReport(file, table) {
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, replaceAbTable(existing, table), "utf8");
}

async function runReport(argv) {
  const options = parseReportArgs(argv);
  if (options.help) {
    console.log(usage());
    return 0;
  }
  if (!options.input) {
    console.error("ab report: укажите --input <jsonl>");
    return 2;
  }
  const input = path.resolve(options.input);
  const parsed = readJsonl(input);
  const rows = summarizeAbRecords(parsed.records);
  const table = renderAbTable(rows);
  if (options.doc) {
    updateReport(path.resolve(options.doc), table);
  }
  if (options.json) {
    console.log(JSON.stringify({ records: parsed.records.length, errors: parsed.errors, rows }, null, 2));
  } else {
    console.log(table);
    if (parsed.errors.length > 0) {
      console.error(`ab report: ${parsed.errors.length} битых строк(и) в ${input}`);
    }
    console.log(`\n${formatAbSummaryText(rows)}`);
  }
  return parsed.errors.length > 0 ? 1 : 0;
}

async function runAb(argv) {
  if (argv[0] === "report") return runReport(argv.slice(1));
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`ab: ${error.message}`);
    return 2;
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }

  const repo = path.resolve(options.repo ?? process.cwd());
  if (!isGitRepository(repo)) {
    console.error(`ab: ${repo} не является git-репозиторием`);
    return 2;
  }
  if (options.models.length === 0) {
    console.error("ab: укажите --models <a,b>");
    return 2;
  }
  if (!Number.isInteger(options.runs) || options.runs < 1) {
    console.error("ab: --runs должен быть целым >= 1");
    return 2;
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    console.error("ab: --timeout должен быть положительным числом");
    return 2;
  }
  let prompt = options.prompt;
  if (options.promptFile) {
    prompt = fs.readFileSync(path.resolve(options.promptFile), "utf8");
  }
  if (!prompt || prompt.trim() === "") {
    console.error("ab: укажите --prompt или --prompt-file");
    return 2;
  }
  if (!options.gate || options.gate.trim() === "") {
    console.error("ab: укажите --gate <command>");
    return 2;
  }

  const outFile = path.resolve(repo, options.out);
  const reportFile = path.resolve(repo, options.report);
  const models = options.models.map(normalizeModel);
  const before = repoSnapshot(repo);
  const newRecords = [];
  const worktrees = [];

  try {
    for (const model of models) {
      for (let run = 1; run <= options.runs; run++) {
        const taskName = safeTaskName(model, run);
        const created = await createRunWorktree({ repoDir: repo, taskName });
        if (!created.ok) {
          console.error(`ab: не удалось создать worktree для ${model} run ${run}: ${created.error}`);
          newRecords.push({
            schemaVersion: AB_SCHEMA_VERSION,
            recordedAt: new Date().toISOString(),
            model,
            taskType: options.taskType,
            run,
            promptHash: hashPrompt(prompt),
            status: "error",
            gatePassed: false,
            gateExitCode: null,
            gateDurationMs: null,
            toolCallInvalid: 0,
            tokens: null,
            costUsd: null,
            error: `worktree: ${created.error}`,
          });
          continue;
        }
        worktrees.push(created.worktree);
        const worktreePath = created.worktree.path;
        const agent = spawnTimed("opencode", ["run", "--model", model, prompt], {
          cwd: worktreePath,
          timeoutMs: options.timeoutMs,
          shell: process.platform === "win32",
        });
        let gate = null;
        if (agent.status === 0) {
          gate = spawnTimed(options.gate, [], {
            cwd: worktreePath,
            timeoutMs: options.timeoutMs,
            shell: true,
          });
        }
        const gatePassed = gate?.status === 0;
        const failed = agent.status !== 0 || (gate !== null && !gatePassed);
        const errorParts = [];
        if (agent.timedOut) errorParts.push(`agent timeout ${options.timeoutMs} ms`);
        else if (agent.status !== 0) errorParts.push(`agent exit ${agent.status ?? "null"}`);
        if (gate?.timedOut) errorParts.push(`gate timeout ${options.timeoutMs} ms`);
        else if (gate && gate.status !== 0) errorParts.push(`gate exit ${gate.status ?? "null"}`);
        newRecords.push({
          schemaVersion: AB_SCHEMA_VERSION,
          recordedAt: new Date().toISOString(),
          model,
          taskType: options.taskType,
          run,
          promptHash: hashPrompt(prompt),
          status: agent.status !== 0 ? "error" : gatePassed ? "pass" : "fail",
          gatePassed,
          gateExitCode: gate?.status ?? null,
          gateDurationMs: gate?.durationMs ?? null,
          toolCallInvalid: 0,
          tokens: null,
          costUsd: null,
          error: errorParts.length > 0 ? errorParts.join("; ") : null,
        });
        const label = failed ? "FAIL" : "PASS";
        console.error(`ab: ${model} run ${run} → ${label} (agent ${agent.durationMs} ms, gate ${gate?.durationMs ?? "—"} ms)`);
      }
    }
  } finally {
    if (!options.keep) {
      for (const worktree of worktrees) {
        const removed = await removeRunWorktree({
          path: worktree.path,
          repoRoot: repo,
          branch: worktree.branch,
          deleteBranch: true,
        });
        if (!removed.ok) console.error(`ab: не удалось удалить worktree ${worktree.path}: ${removed.error}`);
      }
    } else if (worktrees.length > 0) {
      console.error(`ab: worktree сохранены: ${worktrees.map((worktree) => worktree.path).join(", ")}`);
    }
  }

  const after = repoSnapshot(repo);
  if (!sameSnapshot(before, after)) {
    console.error("ab: основной репозиторий изменился во время A/B; результаты не записаны");
    console.error(`HEAD до: ${before.head || "?"}, после: ${after.head || "?"}`);
    return 1;
  }

  const lines = newRecords.map(serializeAbRecord);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.appendFileSync(outFile, `${lines.join("\n")}\n`, "utf8");
  const parsed = readJsonl(outFile);
  const rows = summarizeAbRecords(parsed.records);
  updateReport(reportFile, renderAbTable(rows));

  const errors = newRecords.filter((record) => record.status === "error").length;
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: errors === 0,
          repo,
          out: outFile,
          report: reportFile,
          newRecords,
          rows,
          parseErrors: parsed.errors,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(renderAbTable(rows));
    console.log(`\n${formatAbSummaryText(rows)}`);
    console.error(`ab: JSONL ${outFile}; таблица ${reportFile}`);
  }
  return errors === 0 ? 0 : 1;
}

runAb(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`ab: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
