/**
 * Параллельный прогон того же набора сюит, что `npm test`.
 *
 * Читает `scripts.test` из package.json, разбивает цепочку по `&&` и запускает
 * наборы пулом воркеров. Последовательный `npm test` остаётся как есть — он
 * нужен для воспроизводимости и отладки.
 *
 * Запуск:
 *   node scripts/run-tests.mjs
 *   node scripts/run-tests.mjs --concurrency=2
 *   node scripts/run-tests.mjs --locale=en
 *   node scripts/run-tests.mjs --only=dashboard
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const options = {
    concurrency: Math.max(1, Math.min(8, os.cpus().length || 4)),
    locale: null,
    only: null,
    timeoutMs: 15 * 60 * 1000,
  };

  for (const arg of argv) {
    if (arg === "--serial") options.concurrency = 1;
    else if (arg.startsWith("--concurrency=")) {
      const value = Number(arg.slice("--concurrency=".length));
      if (!Number.isInteger(value) || value < 1) {
        console.error(`Некорректная конкурентность: ${arg}`);
        process.exit(2);
      }
      options.concurrency = Math.min(8, value);
    } else if (arg.startsWith("--locale=")) {
      options.locale = arg.slice("--locale=".length);
      if (!["ru", "en", "zh", "tr"].includes(options.locale)) {
        console.error(`Неизвестная локаль: ${options.locale}. Ожидается ru, en, zh или tr.`);
        process.exit(2);
      }
    } else if (arg.startsWith("--only=")) {
      options.only = arg.slice("--only=".length);
    } else if (arg.startsWith("--timeout=")) {
      const seconds = Number(arg.slice("--timeout=".length));
      if (!Number.isFinite(seconds) || seconds <= 0) {
        console.error(`Некорректный таймаут: ${arg}`);
        process.exit(2);
      }
      options.timeoutMs = seconds * 1000;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "node scripts/run-tests.mjs [--concurrency=N] [--serial] [--locale=ru|en|zh|tr]",
          "                            [--only=substring] [--timeout=seconds]",
        ].join("\n")
      );
      process.exit(0);
    } else {
      console.error(`Неизвестный аргумент: ${arg}`);
      process.exit(2);
    }
  }

  return options;
}

const options = parseArgs(process.argv.slice(2));

// ST-53.8: каждый набор получает собственный temp root. Сюиты создают
// temp-каталоги через os.tmpdir() (TEMP/TMP на Windows, TMPDIR на POSIX),
// поэтому общий корень давал гонку за gate-snapshots PL-59 между воркерами.
// Имена намеренно короткие: путь уходит в schtasks /tr, где лимит 261 символ
// (QA-CI-261 в test-execution-hardening.mjs), — длинный префикс его пробивает.
const parallelRoot = fs.mkdtempSync(path.join(os.tmpdir(), "st-"));

function suiteTempDir(index) {
  const dir = path.join(parallelRoot, String(index));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function removeTempDir(dir) {
  try {
    // ST-53.7/ST-65.25: SQLite на Windows может ненадолго удерживать каталог
    // после выхода процесса; ретраи переживают transient EPERM.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (error) {
    console.error(`ST-53.8: не удалось удалить ${dir}: ${error instanceof Error ? error.message : error}`);
  }
}

// QA-DIST: до старта сюит убеждаемся, что dist не рассинхронизирован между
// worktree (иначе падение при загрузке модуля маскируется как провал теста).
const distCheck = spawnSync(process.execPath, [path.join(root, "scripts/check-dist-coherence.mjs")], {
  cwd: root,
  stdio: "inherit",
});
if (distCheck.status !== 0) {
  console.error("QA-DIST: предпроверка согласованности dist не пройдена — прогон сюит отменён.");
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
let suites = pkg.scripts.test
  .split("&&")
  .map((part) => part.trim().replace(/^node\s+/, ""))
  .filter(Boolean);

if (options.only) {
  suites = suites.filter((suite) => suite.includes(options.only));
}

if (suites.length === 0) {
  console.error("Не найдено ни одного набора для запуска.");
  process.exit(1);
}

const total = suites.length;
const results = new Array(total);
let completed = 0;
let failed = 0;

const startedAt = Date.now();

function formatDuration(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function runSuite(suite, index) {
  return new Promise((resolve) => {
    const suiteStartedAt = Date.now();
    const tempDir = suiteTempDir(index);
    let tempRemoved = false;
    const cleanup = () => {
      if (tempRemoved) return;
      tempRemoved = true;
      removeTempDir(tempDir);
    };
    const child = spawn(process.execPath, [suite], {
      cwd: root,
      env: {
        ...process.env,
        TEMP: tempDir,
        TMP: tempDir,
        TMPDIR: tempDir,
        ...(options.locale ? { OPENCODE_SCHEDULER_LOCALE: options.locale } : {}),
      },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let forceTimer = null;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      cleanup();
      finish(result);
      resolve(result);
    };

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    const killTree = () => {
      // Windows: SIGKILL бьёт только прямой процесс; внуки (серверы/вотчеры сюиты)
      // удерживают stdout-pipe, и close не наступает. taskkill /T валит всё дерево.
      if (process.platform === "win32" && child.pid) {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } else {
        child.kill("SIGKILL");
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
      // Grace-период: если close так и не наступил (pipe держит уцелевший внук),
      // принудительно закрываем сюиту, чтобы пул не встал до таймаута джоба CI.
      forceTimer = setTimeout(() => {
        try {
          child.stdout.destroy();
          child.stderr.destroy();
        } catch {
          // streams may already be closed
        }
        settle({
          suite,
          index,
          ok: false,
          code: null,
          durationMs: Date.now() - suiteStartedAt,
          stdout,
          stderr: `${stderr}\nТаймаут ${options.timeoutMs} мс: процесс не завершился после kill (grace 30s), сюита закрыта принудительно`,
          timedOut: true,
        });
      }, 30_000);
      forceTimer.unref?.();
    }, options.timeoutMs);

    child.on("error", (error) => {
      settle({
        suite,
        index,
        ok: false,
        code: null,
        durationMs: Date.now() - suiteStartedAt,
        stdout,
        stderr: `${stderr}\n${error instanceof Error ? error.message : String(error)}`,
        timedOut,
      });
    });

    child.on("close", (code) => {
      settle({
        suite,
        index,
        ok: code === 0 && !timedOut,
        code,
        durationMs: Date.now() - suiteStartedAt,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

function finish(result) {
  results[result.index] = result;
  completed++;
  if (!result.ok) failed++;

  const status = result.ok ? "OK  " : result.timedOut ? "TIME" : "FAIL";
  console.log(
    `[${String(completed).padStart(3)}/${total}] ${status} ${result.suite} (${formatDuration(
      result.durationMs
    )})`
  );

  if (!result.ok) {
    const output = `${result.stdout}${result.stderr}`.trim();
    if (output) {
      console.error(`--- вывод ${result.suite} ---`);
      console.error(output);
      console.error(`--- конец ${result.suite} ---`);
    }
    if (result.timedOut) {
      console.error(`Таймаут ${formatDuration(options.timeoutMs)}: ${result.suite}`);
    }
    // GitHub Actions: логи job недоступны анонимно, поэтому дублируем хвост
    // вывода в аннотацию. Она читается через публичный check-runs API.
    if (process.env.GITHUB_ACTIONS === "true") {
      const escape = (value) =>
        value.replace(/%/g, "%25").replace(/\r/g, "").replace(/\n/g, "%0A");
      const tail = output.split(/\r?\n/).slice(-20).join("\n");
      const detail = `${result.timedOut ? "timeout " : ""}${tail}`.slice(0, 4000);
      console.log(`::error title=${escape(result.suite)}::${escape(detail)}`);
    }
  }
}

async function main() {
  console.log(
    `Параллельный прогон: ${total} наборов, конкурентность ${options.concurrency}${
      options.locale ? `, локаль ${options.locale}` : ""
    }`
  );

  // QA-CI-DIST (WAVE-3c follow-up): сюиты с `npm pack` из корня репозитория
  // запускают `prepare` → `npm run build` → build-atomic может заменить dist/
  // посреди параллельного прогона, и стартующая сюита ловит ERR_MODULE_NOT_FOUND
  // на случайном файле (CI attempt 1 на 5e54b92: dev 48602838885 —
  // dist/core/native-scheduler.js, main 48602851197 — dist/history.js, только
  // ubuntu/Node 22.22: npm на Node 22 выполняет prepare даже с --ignore-scripts,
  // см. QA-D316-34/36 в test-portability-exports). Такие сюиты идут барьером
  // после пула, строго по одной: в этот момент никто dist не импортирует.
  const EXCLUSIVE_SUITE = /(?:test-portability-exports|test-package-exports|test-prod-install)\.mjs$/;
  const regularIndexes = [];
  const exclusiveIndexes = [];
  suites.forEach((suite, index) => {
    (EXCLUSIVE_SUITE.test(suite) ? exclusiveIndexes : regularIndexes).push(index);
  });

  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(options.concurrency, regularIndexes.length) },
    async () => {
      while (true) {
        const slot = nextIndex++;
        if (slot >= regularIndexes.length) return;
        const index = regularIndexes[slot];
        await runSuite(suites[index], index);
      }
    }
  );

  await Promise.all(workers);
  for (const index of exclusiveIndexes) {
    await runSuite(suites[index], index);
  }
  removeTempDir(parallelRoot);

  const durationMs = Date.now() - startedAt;
  const failedSuites = results.filter((result) => !result.ok);

  console.log("");
  console.log(
    `Итого: ${total - failedSuites.length}/${total} наборов за ${formatDuration(durationMs)}`
  );

  if (failedSuites.length > 0) {
    console.error("Провалены:");
    for (const result of failedSuites) {
      console.error(`  - ${result.suite}${result.timedOut ? " (таймаут)" : ""}`);
    }
    process.exit(1);
  }

  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
