/**
 * CR-15: сторож прогресса POSIX bash-обёртки — паритет PS-сторожа.
 * Запуск: node test-bash-watchdog.mjs (после npm run build).
 *
 * Статический контракт проверяется везде; e2e — при доступном GNU bash
 * (Git Bash на win32, системный bash на linux/macOS CI). Фейковый opencode
 * переключается env FAKE_MODE; рекордер выключен (recorderFile: ""), поэтому
 * вердикт наблюдаем по коду обёртки (126/0) и причинам в логе. Статус
 * partial в истории пишет тот же recorder-путь, что и suspicious-pass.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cr15-bash-watchdog-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");
delete process.env.AGENT_STEWARD_CHILD_RUN;

const { buildBashWrapperScript } = await import("../../dist/core/wrappers/bash.js");

const results = [];
let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  const ok = !!cond;
  results.push({ name, ok });
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${!ok && extra ? ` — ${extra}` : ""}`);
}

function toPosixPath(p) {
  if (process.platform !== "win32") return p;
  return p.replace(/\\/g, "/").replace(/^([A-Za-z]):/, "/$1").toLowerCase();
}

function resolveBash() {
  const candidates = [];
  if (process.env.AGENT_STEWARD_TEST_BASH) candidates.push(process.env.AGENT_STEWARD_TEST_BASH);
  if (process.platform === "win32") {
    candidates.push("C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\usr\\bin\\bash.exe");
  }
  candidates.push("bash");
  for (const bin of candidates) {
    try {
      const probe = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 15000 });
      if (probe.status === 0 && /GNU bash/.test(probe.stdout || "")) return bin;
    } catch {
      // пробуем следующего кандидата
    }
  }
  return null;
}

const baseOptions = {
  sanitizedName: "cr15-watchdog",
  taskName: "CR15 Watchdog",
  promptFile: path.join(tempRoot, "prompt.txt"),
  timeoutSeconds: 300,
  lockFile: path.join(tempRoot, "locks", "cr15.lock"),
  workdir: tempRoot,
  logFile: path.join(tempRoot, "logs", "cr15.log"),
  recorderFile: "",
  sessionMode: "new",
};
fs.writeFileSync(baseOptions.promptFile, "работай", "utf8");
const script = buildBashWrapperScript(baseOptions);

// --- Статический контракт ---
check("CR-15: маркер прогресса рядом с lock", script.includes("PROGRESS_MARKER=") && script.includes(".progress"));
check(
  "CR-15: env-пороги PS-паритета читаются с теми же именами",
  [
    "AGENT_STEWARD_PROGRESS_WATCH",
    "AGENT_STEWARD_PROGRESS_POLL_SEC",
    "AGENT_STEWARD_PROGRESS_STALL_SEC",
    "AGENT_STEWARD_PROGRESS_COLD_START_SEC",
    "AGENT_STEWARD_PROGRESS_FIRST_TOKEN_SEC",
  ].every((name) => script.includes(name)),
);
check("CR-15: минимум poll 2 и stall 30 как у PS", /PROGRESS_POLL" -lt 2/.test(script) && /PROGRESS_STALL" -lt 30/.test(script));
check("CR-15: QA-HYB-5 compaction-opener детект", script.includes("QA-HYB-5:") && script.includes("compressed the earlier context"));
check("CR-15: QA-HYB-11 невалидные tool-call, порог 3", script.includes("QA-HYB-11:") && /\$PW_INVALID" -ge 3/.test(script));
check("CR-15: CR-10 одинаковые tool-call, порог 5", script.includes("CR-10:") && /\$PW_REPMAX" -ge 5/.test(script));
check(
  "CR-15: сигнатура CR-10 — tools.<name>( строки с нормализацией пробелов",
  script.includes("tools\\.[A-Za-z0-9_]+\\(") && script.includes("uniq -c"),
);
check("CR-15: stall по wall-clock idle окна, не по тикам", script.includes("PW_IDLE") && /\$PW_IDLE" -lt "\$PROGRESS_STALL"/.test(script));
check(
  "CR-15: локальная модель — активность по Ollama /api/ps с grace",
  script.includes("/api/ps") && script.includes("PW_MODEL_PRESENT") && script.includes("waiting_first_token") && script.includes("loading"),
);
check("CR-15: хвост только текущего прогона (Run started scope)", script.includes("'=== Run started '") && script.includes("PW_MARK"));
check("CR-15: причина пишется в лог и маркер до kill группы", (() => {
  const anchor = script.indexOf("PW_START=$(date +%s)");
  if (anchor < 0) return false;
  const block = script.slice(anchor);
  const logAt = block.indexOf("PW_REASON\" >> \"$LOG_FILE\"");
  const markerAt = block.indexOf("PW_REASON\" > \"$PROGRESS_MARKER\"");
  const killAt = block.indexOf("kill -TERM -- \"-$CHILD\"");
  return logAt >= 0 && markerAt > logAt && killAt > markerAt;
})());
check(
  "CR-15: вердикт partial с EXIT_CODE=126 по маркеру",
  script.includes('elif [ "$PROGRESS_STALLED" -eq 1 ]; then STATUS="partial"') && script.includes("EXIT_CODE=126"),
);
check("CR-15: сторож гасится после wait CHILD", script.includes("PROGRESS_WATCH") && /kill "\$PROGRESS_WATCH"/.test(script));
check("CR-15: обёртка не содержит retry-петли (инвариант test-posix-e2e)", !/retry/i.test(script));

// --- E2E при доступном bash ---
const bashBin = resolveBash();
if (!bashBin) {
  console.log("CR-15 e2e: GNU bash не найден — e2e пропущен (статика выше).");
} else {
  const fakeBin = path.join(tempRoot, "fakebin");
  fs.mkdirSync(fakeBin, { recursive: true });
  const fakeOpencode = path.join(fakeBin, "opencode");
  fs.writeFileSync(
    fakeOpencode,
    [
      "#!/usr/bin/env bash",
      'case "$FAKE_MODE" in',
      "  silent) echo first-line; sleep 120 ;;",
      "  silent-short) echo first-line; sleep 34; echo done-silent ;;",
      "  identical)",
      "    for i in 1 2 3 4 5 6 7 8; do echo 'exec tools.exec_command({\"cmd\":\"pwd\"})'; sleep 1; done",
      "    sleep 120 ;;",
      "  invalid)",
      "    for i in 1 2 3 4; do echo 'returned invalid tool call arguments: unexpected end of JSON input'; sleep 1; done",
      "    sleep 120 ;;",
      "  active)",
      "    for i in 1 2 3 4 5 6 7 8 9; do echo \"tick $i\"; sleep 4; done ;;",
      "  *) echo FAKE-OK ;;",
      "esac",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.chmodSync(fakeOpencode, 0o755);

  function runScenario(name, mode, extraEnv) {
    const sanitized = `cr15-${name}`;
    const logFile = path.join(tempRoot, "logs", `${sanitized}.log`);
    const wrapperScript = buildBashWrapperScript({
      ...baseOptions,
      sanitizedName: sanitized,
      taskName: `CR15 ${name}`,
      promptFile: path.join(tempRoot, `prompt-${sanitized}.txt`),
      lockFile: path.join(tempRoot, "locks", `${sanitized}.lock`),
      logFile,
    });
    fs.writeFileSync(path.join(tempRoot, `prompt-${sanitized}.txt`), "работай", "utf8");
    const wrapperPath = path.join(tempRoot, `run-${sanitized}.sh`);
    fs.writeFileSync(wrapperPath, wrapperScript, "utf8");
    fs.chmodSync(wrapperPath, 0o755);
    const syntax = spawnSync(bashBin, ["-n", toPosixPath(wrapperPath)], { encoding: "utf8", timeout: 30000 });
    check(`CR-15 e2e ${name}: bash -n чистый`, syntax.status === 0, (syntax.stderr || "").slice(-200));
    const started = Date.now();
    const run = spawnSync(bashBin, [toPosixPath(wrapperPath)], {
      encoding: "utf8",
      timeout: 240000,
      env: {
        ...process.env,
        FAKE_MODE: mode,
        AGENT_COMMAND_PATH: toPosixPath(fakeOpencode),
        AGENT_STEWARD_PROGRESS_POLL_SEC: "2",
        AGENT_STEWARD_PROGRESS_STALL_SEC: "30",
        ...extraEnv,
      },
    });
    const elapsedSec = (Date.now() - started) / 1000;
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
    return { run, elapsedSec, log };
  }

  // 1. Тишина дольше stall-окна (30 с) при timeoutSeconds=300 → kill сторожем, не таймаутом.
  const silent = runScenario("silent", "silent", {});
  check(
    "CR-15 e2e silent: убит сторожем за ~30-60 с с кодом 126",
    silent.run.status === 126 && silent.elapsedSec >= 28 && silent.elapsedSec < 75,
    `status=${silent.run.status} elapsed=${silent.elapsedSec.toFixed(1)}s`,
  );
  check(
    "CR-15 e2e silent: в логе причина ST40-PLUGIN-1/STALL",
    /ST40-PLUGIN-1 \/ ST-82\.1/.test(silent.log),
    silent.log.slice(-300).replace(/\s+/g, " "),
  );

  // 2. Петля одинаковых валидных tool-call → CR-10 задолго до stall/timeout.
  const identical = runScenario("identical", "identical", {});
  check(
    "CR-15 e2e identical: CR-10 останавливает раньше 30 с с кодом 126",
    identical.run.status === 126 && identical.elapsedSec < 30,
    `status=${identical.run.status} elapsed=${identical.elapsedSec.toFixed(1)}s`,
  );
  check("CR-15 e2e identical: в логе причина CR-10", identical.log.includes("CR-10:"), identical.log.slice(-300).replace(/\s+/g, " "));

  // 3. Петля невалидных tool-call → QA-HYB-11.
  const invalid = runScenario("invalid", "invalid", {});
  check(
    "CR-15 e2e invalid: QA-HYB-11 останавливает раньше 30 с с кодом 126",
    invalid.run.status === 126 && invalid.elapsedSec < 30,
    `status=${invalid.run.status} elapsed=${invalid.elapsedSec.toFixed(1)}s`,
  );
  check("CR-15 e2e invalid: в логе причина QA-HYB-11", invalid.log.includes("QA-HYB-11:"), invalid.log.slice(-300).replace(/\s+/g, " "));

  // 4. Активный вывод дольше stall-окна → ложного kill нет.
  const active = runScenario("active", "active", {});
  check(
    "CR-15 e2e active: вывод каждые 4 с дольше stall не убит (exit 0)",
    active.run.status === 0 && active.log.includes("tick 9"),
    `status=${active.run.status} elapsed=${active.elapsedSec.toFixed(1)}s`,
  );

  // 5. AGENT_STEWARD_PROGRESS_WATCH=0 отключает сторожа: тишина 34 с > stall, но exit 0.
  const disabled = runScenario("disabled", "silent-short", { AGENT_STEWARD_PROGRESS_WATCH: "0" });
  check(
    "CR-15 e2e disabled: WATCH=0 не убивает тихий прогон (exit 0)",
    disabled.run.status === 0,
    `status=${disabled.run.status} elapsed=${disabled.elapsedSec.toFixed(1)}s`,
  );
}

console.log(`\n${passed}/${results.length} проверок CR-15 пройдено.`);
try {
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
} catch {
  // Временная папка может быть занята — не валим тест.
}
process.exit(failed === 0 ? 0 : 1);
