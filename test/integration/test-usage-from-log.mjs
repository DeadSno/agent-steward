import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createTestHomeSync, removeTestHomeSync } from "../../scripts/test-home.mjs";

// QA-P1.3: legacy-режим пишет в БД, поэтому тест обязан использовать
// изолированный home. OPENCODE_SCHEDULER_DB плагином не читается — раньше
// тестовые строки «Legacy Usage/Explicit» попадали в рабочую БД профиля и
// создавали ложное ощущение ненулевого usage в аналитике.
const liveRoot = process.env.APPDATA ?? "";
const liveDbCandidates = [
  path.join(liveRoot, "opencode", "agent-steward", "scheduler.db"),
  path.join(liveRoot, "opencode", "windows-scheduler", "scheduler.db"),
];
const TEST_TASKS = ["Legacy Usage", "Legacy NoLog", "Legacy Explicit", "TI4 Zero Usage", "TI4 Free Usage"];
function countLiveUsageRows() {
  let total = 0;
  for (const file of liveDbCandidates) {
    if (!fs.existsSync(file)) continue;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const placeholders = TEST_TASKS.map(() => "?").join(", ");
      const row = db
        .prepare(`SELECT COUNT(*) AS n FROM history WHERE task_name IN (${placeholders})`)
        .get(...TEST_TASKS);
      total += Number(row?.n ?? 0);
    } catch {
      // Таблица истории может ещё не существовать — считаем 0 попаданий.
    } finally {
      db.close();
    }
  }
  return total;
}
const liveUsageBefore = countLiveUsageRows();

const { root: tmpDir } = createTestHomeSync("ws-scheduler-usage-log-");
process.env.APPDATA = tmpDir;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tmpDir, "opencode", "windows-scheduler");
const { parseUsageFromLog, normalizeRecordedUsage } = await import("../../dist/core/record-history.js");
const { classifyDelegationFailure, sanitizeModelName } = await import("../../dist/delegation-contract.js");
const { extractOpencodeExportError } = await import("../../dist/invokers/usage-parser.js");
const { collectOpenCodeUsage, findOpenCodeDb } = await import("../../dist/core/opencode-usage.js");

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ❌ ${name}: ${err instanceof Error ? err.message : String(err)}`);
    failed++;
  }
}

function writeLog(name, content) {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, content, "utf8");
  return p;
}

// TI-4: 0 трактуется как «не сообщено», известное free ($0 при tokens>0) сохраняется.
check("TI-4: normalizeRecordedUsage различает unknown-0 и known-free", () => {
  assert.deepStrictEqual(normalizeRecordedUsage(0, 0), { tokens: undefined, costUsd: undefined });
  assert.deepStrictEqual(normalizeRecordedUsage(0, 5), { tokens: undefined, costUsd: 5 });
  assert.deepStrictEqual(normalizeRecordedUsage(100, 0), { tokens: 100, costUsd: 0 });
  assert.deepStrictEqual(normalizeRecordedUsage(undefined, 0), { tokens: undefined, costUsd: undefined });
  assert.deepStrictEqual(normalizeRecordedUsage(undefined, undefined), { tokens: undefined, costUsd: undefined });
});

// CR-16: фрагмент предложения из текста provider-ошибки не становится моделью.
check("CR-16: sanitizeModelName отвергает мусор и пропускает валидные имена", () => {
  assert.strictEqual(sanitizeModelName("connect."), undefined);
  assert.strictEqual(sanitizeModelName("failed to connect."), undefined);
  assert.strictEqual(sanitizeModelName(""), undefined);
  assert.strictEqual(sanitizeModelName(undefined), undefined);
  assert.strictEqual(sanitizeModelName("opencode/muse-ember-1.1-free"), "opencode/muse-ember-1.1-free");
  assert.strictEqual(sanitizeModelName("ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M"), "ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M");
  assert.strictEqual(sanitizeModelName("qwen3-light:latest"), "qwen3-light:latest");
});
check("CR-16: классификация transport с мусорной моделью даёт unknown", () => {
  const failure = classifyDelegationFailure("Error: connect. ECONNREFUSED 127.0.0.1:11434", { model: "connect." });
  assert.strictEqual(failure?.reason, "transport");
  assert.strictEqual(failure?.model, "unknown");
  const ok = classifyDelegationFailure("Error: ECONNREFUSED", { model: "ollama/qwen3-light:latest" });
  assert.strictEqual(ok?.model, "ollama/qwen3-light:latest");
});

// CR-17: QA loop падал exit=1 с пустым stdout; причина (403 RegionError)
// жила только в событиях сессии. Класс provider-auth не должен маскироваться
// agent-error/off-topic, а ECONNREFUSED остаётся transport.
check("CR-17: provider.auth/RegionError в тексте и sessionError классифицируется provider-auth", () => {
  const fromText = classifyDelegationFailure(
    'run failed {"type":"provider.auth","status":403,"message":"This model is not available in your country"}',
    { model: "opencode/muse-ember-1.1-free", exitCode: 1 },
  );
  assert.strictEqual(fromText?.reason, "provider-auth");
  assert.strictEqual(fromText?.exitCode, 1);
  const fromSession = classifyDelegationFailure("ST-63.6 content gate: нет FINDING", {
    model: "opencode/muse-ember-1.1-free",
    exitCode: 1,
    sessionError: "provider.auth 403 This model is not available in your country",
  });
  assert.strictEqual(fromSession?.reason, "provider-auth");
  assert.match(String(fromSession?.detail ?? ""), /403/);
  const region = classifyDelegationFailure("RegionError: model unavailable", {});
  assert.strictEqual(region?.reason, "provider-auth");
});
check("CR-17: extractOpencodeExportError достаёт ошибку из export-JSON и молчит без неё", () => {
  const withError = JSON.stringify({
    info: { id: "ses_x", tokens: { input: 0, output: 0 } },
    messages: [
      { type: "user", content: "hi" },
      {
        type: "assistant",
        finish: "error",
        error: { type: "provider.auth", status: 403, message: "This model is not available in your country" },
      },
    ],
  });
  assert.strictEqual(
    extractOpencodeExportError(withError),
    "provider.auth 403 This model is not available in your country",
  );
  assert.strictEqual(extractOpencodeExportError(JSON.stringify({ info: {}, messages: [{ type: "assistant" }] })), null);
  assert.strictEqual(extractOpencodeExportError("not json"), null);
});
check("CR-17: guards — ECONNREFUSED остаётся transport, голый exit=1 остаётся agent-error", () => {
  assert.strictEqual(
    classifyDelegationFailure("ECONNREFUSED connect", { exitCode: 1 })?.reason,
    "transport",
  );
  assert.strictEqual(
    classifyDelegationFailure("ST-63.6 content gate", { exitCode: 1 })?.reason,
    "agent-error",
  );
});

// 1. Простое извлечение токенов и стоимости
check("извлекает Tokens и cost из хвоста лога", () => {
  const log = writeLog("task1.log", `[2026-11-16 10:00:01] Запуск задачи...\nTokens: 1234\ncost: $0.012\n`);
  const u = parseUsageFromLog(log);
  assert.strictEqual(u.tokens, 1234);
  assert.strictEqual(u.costUsd, 0.012);
});

// 2. Якорные паттерны: не ловит token= внутри конфиг-дампа (opencode.json)
check("пропускает строки с opencode.json / OPENCODE_CONFIG", () => {
  const log = writeLog("task2.log", `OPENCODE_CONFIG_CONTENT={...}\n"tokens": 99999\nTokens: 42\ncost: $1.00\n`);
  const u = parseUsageFromLog(log);
  assert.strictEqual(u.tokens, 42);
  assert.strictEqual(u.costUsd, 1.00);
});

// 3. Идёт с конца: берёт последнее значение токенов
check("берёт последнее вхождение токенов (идет с конца)", () => {
  const log = writeLog("task3.log", `Tokens: 100\n...\nTokens: 777\ncost: $0.50\n`);
  const u = parseUsageFromLog(log);
  assert.strictEqual(u.tokens, 777);
});

// 4. Суффикс k/m
check("понимает суффиксы k и m", () => {
  const logK = writeLog("task4k.log", `Token usage: 5k\ncost: $0.01\n`);
  const uK = parseUsageFromLog(logK);
  assert.strictEqual(uK.tokens, 5000);

  const logM = writeLog("task4m.log", `tokens: 2.5M\ncost: $0.02\n`);
  const uM = parseUsageFromLog(logM);
  assert.strictEqual(uM.tokens, 2500000);
});

// 5. Запятая как разделитель дробной части
check("запятую в числах заменяет на точку", () => {
  const log = writeLog("task5.log", `Tokens: 1,5\ncost: $0,75\n`);
  const u = parseUsageFromLog(log);
  assert.strictEqual(u.tokens, 2); // 1.5 → Math.round(1.5) = 2
  assert.strictEqual(u.costUsd, 0.75);
});

// 6. Альтернативные формулировки
check("распознаёт альтернативные формулировки токенов/стоимости", () => {
  const log = writeLog("task6.log", `input tokens: 100\nTotal cost: $5.00\n`);
  const u = parseUsageFromLog(log);
  assert.strictEqual(u.tokens, 100);
  assert.strictEqual(u.costUsd, 5.00);
});

// 7. Пустой файл
check("пустой файл → пустой результат", () => {
  const log = writeLog("task7.log", "");
  const u = parseUsageFromLog(log);
  assert.strictEqual(u.tokens, undefined);
  assert.strictEqual(u.costUsd, undefined);
});

// 8. Несуществующий файл
check("несуществующий файл → пустой результат", () => {
  const u = parseUsageFromLog(path.join(tmpDir, "no-such-file.log"));
  assert.strictEqual(u.tokens, undefined);
  assert.strictEqual(u.costUsd, undefined);
});

// 9. Пустой путь
check("пустой путь к логу → пустой результат", () => {
  const u = parseUsageFromLog("");
  assert.strictEqual(u.tokens, undefined);
  assert.strictEqual(u.costUsd, undefined);
});

// 10. Только токены, без стоимости
check("только токены → cost остаётся undefined", () => {
  const log = writeLog("task10.log", `Tokens: 999\n`);
  const u = parseUsageFromLog(log);
  assert.strictEqual(u.tokens, 999);
  assert.strictEqual(u.costUsd, undefined);
});

// 11. Префикс времени лога в начале строки допускается
check("префикс времени лога не мешает якорю", () => {
  const log = writeLog("task11.log", `[2026-11-16 10:00:01] Tokens: 555\n[2026-11-16 10:00:02] cost: $3.33\n`);
  const u = parseUsageFromLog(log);
  assert.strictEqual(u.tokens, 555);
  assert.strictEqual(u.costUsd, 3.33);
});

// 12. Kosten без знака $ (только цифры + usd)
check("распознаёт cost с usd без знака $", () => {
  const log = writeLog("task12.log", `cost: 12.50 usd\n`);
  const u = parseUsageFromLog(log);
  assert.strictEqual(u.costUsd, 12.50);
});

// 13. Только cost, без токенов
check("только стоимость → tokens остаётся undefined", () => {
  const log = writeLog("task13.log", `cost: $7.77\n`);
  const u = parseUsageFromLog(log);
  assert.strictEqual(u.tokens, undefined);
  assert.strictEqual(u.costUsd, 7.77);
});

// QA-F.1: OpenCode печатает стоимость без валютного знака.
check("costUsd=0.1 без знака валюты распознаётся", () => {
  const u = parseUsageFromLog(writeLog("task-f1a.log", `tokens=50\ncostUsd=0.1\n`));
  assert.strictEqual(u.tokens, 50);
  assert.strictEqual(u.costUsd, 0.1);
});
check("cost: 0.25 / cost=0.1 USD распознаются без $ перед числом", () => {
  assert.strictEqual(parseUsageFromLog(writeLog("task-f1b.log", `cost: 0.25\n`)).costUsd, 0.25);
  assert.strictEqual(parseUsageFromLog(writeLog("task-f1c.log", `cost=0.1 USD\n`)).costUsd, 0.1);
});
check("cost_usd=0.75 распознаётся", () => {
  assert.strictEqual(parseUsageFromLog(writeLog("task-f1d.log", `cost_usd=0.75\n`)).costUsd, 0.75);
});

// QA-P1.3: PowerShell-обёртка должна распознавать те же формы стоимости,
// что и TS-парсер. Раньше в Get-UsageFromLog были только старые шаблоны с `$`.
check("QA-F.1: PS-обёртка распознаёт costUsd/cost_usd без знака валюты", () => {
  const source = fs.readFileSync(path.resolve("src/core/ps-wrapper.ts"), "utf8");
  assert.ok(
    source.includes("costUsd|cost_usd|cost(?:\\\\s*usd)?"),
    "в Get-UsageFromLog должны быть QA-F.1-шаблоны стоимости",
  );
});

// --- B10: legacy-режим (без --start/--finish) читает usage из 11-го аргумента ---
{
  const recorder = path.resolve("dist/core/record-history.js");
  const runLegacy = (taskName, logFile, tokens = "-", cost = "-", extraEnv = {}, model = "-") => {
    const result = spawnSync(
      process.execPath,
      [
        recorder,
        taskName,
        "success",
        new Date().toISOString(),
        "1000",
        "-", // error
        tokens,
        cost,
        model, // model (CR-16: мусор очищается рекордером)
        "-", // pre-flight
        "-", // post-flight
        logFile,
      ],
      { encoding: "utf8", env: { ...process.env, ...extraEnv }, timeout: 30000 },
    );
    return result;
  };

  try {
    const legacyLog = writeLog("legacy.log", `[2026-11-18 10:00:00] Tokens: 4321\ncost: $0.21\n`);
    const res = runLegacy("Legacy Usage", legacyLog);
    assert.strictEqual(res.status, 0, `recorder exit ${res.status}: ${res.stderr}`);

    // Путь к несуществующему логу — graceful fallback, запись не падает.
    const missing = runLegacy("Legacy NoLog", path.join(tmpDir, "missing.log"));
    assert.strictEqual(missing.status, 0, `recorder exit ${missing.status}: ${missing.stderr}`);

    const { initDb, getDb } = await import("../../dist/db/index.js");
    initDb();
    const row = getDb()
      .prepare("SELECT tokens, cost_usd FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
      .get("Legacy Usage");
    assert.strictEqual(Number(row.tokens), 4321);
    assert.strictEqual(Number(row.cost_usd), 0.21);

    const noLogRow = getDb()
      .prepare("SELECT tokens, cost_usd FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
      .get("Legacy NoLog");
    assert.strictEqual(noLogRow.tokens, null);
    assert.strictEqual(noLogRow.cost_usd, null);

    // Явно переданные значения сильнее лога.
    const explicit = runLegacy("Legacy Explicit", legacyLog, "50", "0.1");
    assert.strictEqual(explicit.status, 0, `recorder exit ${explicit.status}: ${explicit.stderr}`);
    const explicitRow = getDb()
      .prepare("SELECT tokens, cost_usd FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
      .get("Legacy Explicit");
    assert.strictEqual(Number(explicitRow.tokens), 50);
    assert.strictEqual(Number(explicitRow.cost_usd), 0.1);

    // TI-4: лог с явными нулями — unknown, пишется NULL, а не 0.
    const zeroLog = writeLog("ti4-zero.log", `[2026-12-13 10:00:00] Tokens: 0\ncostUsd=0\n`);
    const zeroRun = runLegacy("TI4 Zero Usage", zeroLog);
    assert.strictEqual(zeroRun.status, 0, `recorder exit ${zeroRun.status}: ${zeroRun.stderr}`);
    const zeroRow = getDb()
      .prepare("SELECT tokens, cost_usd FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
      .get("TI4 Zero Usage");
    assert.strictEqual(zeroRow.tokens, null);
    assert.strictEqual(zeroRow.cost_usd, null);

    // TI-4: $0 при известных токенах — known free/local, сохраняется как 0.
    const freeLog = writeLog("ti4-free.log", `[2026-12-13 10:00:00] Tokens: 500\ncostUsd=0\n`);
    const freeRun = runLegacy("TI4 Free Usage", freeLog);
    assert.strictEqual(freeRun.status, 0, `recorder exit ${freeRun.status}: ${freeRun.stderr}`);
    const freeRow = getDb()
      .prepare("SELECT tokens, cost_usd FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
      .get("TI4 Free Usage");
    assert.strictEqual(Number(freeRow.tokens), 500);
    assert.strictEqual(Number(freeRow.cost_usd), 0);

    // CR-16: модель «connect.» от обёртки (фрагмент provider-ошибки) не пишется
    // в историю; валидное имя проходит как есть.
    const garbageModelRun = runLegacy("CR16 Garbage Model", freeLog, "-", "-", {}, "connect.");
    assert.strictEqual(garbageModelRun.status, 0, `recorder exit ${garbageModelRun.status}: ${garbageModelRun.stderr}`);
    const garbageModelRow = getDb()
      .prepare("SELECT model FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
      .get("CR16 Garbage Model");
    assert.strictEqual(garbageModelRow.model, null);
    const validModelRun = runLegacy("CR16 Valid Model", freeLog, "-", "-", {}, "ollama/qwen3-light:latest");
    assert.strictEqual(validModelRun.status, 0, `recorder exit ${validModelRun.status}: ${validModelRun.stderr}`);
    const validModelRow = getDb()
      .prepare("SELECT model FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
      .get("CR16 Valid Model");
    assert.strictEqual(validModelRow.model, "ollama/qwen3-light:latest");

    // PL-38: когда лог пуст, токены приходят из opencode.db.
    const usageDbPath = path.join(tmpDir, "opencode-recorder.db");
    const usageDb = new DatabaseSync(usageDbPath);
    usageDb.exec(
      "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
    );
    usageDb
      .prepare(
        "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        "msg_db_usage",
        "ses_test",
        Date.now(),
        Date.now(),
        JSON.stringify({
          role: "assistant",
          cost: 0.05,
          tokens: { total: 321 },
          providerID: "opencode",
          path: { cwd: tmpDir },
        }),
      );
    usageDb.close();
    const fromDb = runLegacy("DB Usage Task", path.join(tmpDir, "empty.log"), "-", "-", {
      OPENCODE_USAGE_DB: usageDbPath,
    });
    assert.strictEqual(fromDb.status, 0, `recorder exit ${fromDb.status}: ${fromDb.stderr}`);
    const dbRow = getDb()
      .prepare("SELECT tokens, cost_usd FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
      .get("DB Usage Task");
    assert.strictEqual(Number(dbRow.tokens), 321);
    assert.strictEqual(Number(dbRow.cost_usd), 0.05);

    console.log("  ✅ B10: legacy-режим пишет usage из лога и не падает без него");
    passed++;
  } catch (err) {
    console.log(`  ❌ B10: legacy-режим usage: ${err instanceof Error ? err.message : String(err)}`);
    failed++;
  }
}

// --- T-6.2: офлайн-оценка, когда free-провайдер не пишет usage ---
{
  const { estimateRunUsage } = await import("../../dist/core/usage-surface.js");
  check("T-6.2: estimateRunUsage считает вход+выход и цену за 1M", () => {
    const estimate = estimateRunUsage({
      prompt: "a".repeat(400),
      logText: "b".repeat(800),
      pricePerMillion: 3,
    });
    assert.strictEqual(estimate.tokens, 300);
    assert.strictEqual(estimate.inputTokens, 100);
    assert.strictEqual(estimate.outputTokens, 200);
    assert.strictEqual(estimate.costUsd, 0.0009);
    assert.strictEqual(estimate.source, "offline");
  });
  check("T-6.2: неизвестная цена не выдумывает стоимость", () => {
    const estimate = estimateRunUsage({ prompt: "abcd", logText: "efgh" });
    assert.strictEqual(estimate.tokens, 2);
    assert.strictEqual(estimate.costUsd, undefined);
  });
  // QA-HYB-8: цена каталога 0 для облачной модели — не «бесплатно», а unknown.
  check("QA-HYB-8: estimateRunUsage при pricePerMillion=0 не пишет молчаливое $0", () => {
    const estimate = estimateRunUsage({ prompt: "a".repeat(400), logText: "b".repeat(800), pricePerMillion: 0 });
    assert.strictEqual(estimate.tokens, 300);
    assert.strictEqual(estimate.costUsd, undefined);
  });

  const recorder = path.resolve("dist/core/record-history.js");
  const runRecorder = (taskName, logFile, extraEnv = {}) =>
    spawnSync(
      process.execPath,
      [
        recorder,
        taskName,
        "success",
        new Date().toISOString(),
        "1000",
        "-",
        "-",
        "-",
        "-",
        "-",
        "-",
        logFile,
      ],
      { encoding: "utf8", env: { ...process.env, ...extraEnv }, timeout: 30000 },
    );

  const { saveTask } = await import("../../dist/db/tasks-repo.js");
  saveTask({
    name: "Offline Usage Task",
    schedule: "0 0 1 * *",
    prompt: "a".repeat(400),
    model: "opencode/hy4-flash-free",
  });
  const offlineLog = writeLog("offline-usage.log", "b".repeat(800));
  const res = runRecorder("Offline Usage Task", offlineLog, {
    OPENCODE_USAGE_DB: path.join(tmpDir, "no-opencode-for-offline.db"),
  });
  assert.strictEqual(res.status, 0, `recorder exit ${res.status}: ${res.stderr}`);
  const { getDb } = await import("../../dist/db/index.js");
  const row = getDb()
    .prepare("SELECT tokens, cost_usd FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
    .get("Offline Usage Task");
  check("T-6.2: legacy-рекордер пишет офлайн-оценку в историю", () => {
    assert.strictEqual(Number(row.tokens), 300);
    // QA-HYB-8: hy4-flash-free — облачная модель; офлайн-оценка больше не
    // пишет молчаливое $0 (цена каталога 0 = unknown → NULL в истории).
    assert.strictEqual(row.cost_usd, null);
  });
  // QA-HYB-8: структурный локальный ноль сохраняется только для ollama.
  saveTask({
    name: "Offline Usage Local",
    schedule: "0 0 1 * *",
    prompt: "a".repeat(400),
    model: "ollama/mimo-v2.6:9b",
  });
  const resLocal = runRecorder("Offline Usage Local", offlineLog, {
    OPENCODE_USAGE_DB: path.join(tmpDir, "no-opencode-for-offline.db"),
  });
  assert.strictEqual(resLocal.status, 0, `recorder exit ${resLocal.status}: ${resLocal.stderr}`);
  const localRow = getDb()
    .prepare("SELECT tokens, cost_usd FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
    .get("Offline Usage Local");
  check("QA-HYB-8: локальная модель пишет структурный $0 в офлайн-оценке", () => {
    assert.strictEqual(Number(localRow.tokens), 300);
    assert.strictEqual(Number(localRow.cost_usd), 0);
  });

  // QA-HYB-9: обрезанный/пустой ответ при success-коде обёртки — partial с вердиктом.
  saveTask({ name: "Truncated Answer Task", schedule: "0 0 1 * *", prompt: "a".repeat(400), model: "ollama/mimo-v2.6:9b" });
  const truncLog9 = writeLog(
    "truncated-answer.log",
    "[stage:run] Ответ модели получен: код=0\n" +
      "partial answer ".repeat(30) +
      "\nresponse still truncated after two output token limit continuations\n",
  );
  const resTrunc = runRecorder("Truncated Answer Task", truncLog9, {
    OPENCODE_USAGE_DB: path.join(tmpDir, "no-opencode-for-offline.db"),
  });
  assert.strictEqual(resTrunc.status, 0, `recorder exit ${resTrunc.status}: ${resTrunc.stderr}`);
  const truncRow = getDb()
    .prepare("SELECT status, error FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
    .get("Truncated Answer Task");
  check("QA-HYB-9: обрезанный ответ понижается success -> partial с token-truncation", () => {
    assert.strictEqual(truncRow.status, "partial");
    assert.match(String(truncRow.error), /QA-HYB-9/);
    assert.match(String(truncRow.error), /"reason":"token-truncation"/);
  });

  saveTask({ name: "Empty Answer Task", schedule: "0 0 1 * *", prompt: "a".repeat(400), model: "ollama/mimo-v2.6:9b" });
  const emptyLog9 = writeLog(
    "empty-answer.log",
    "[stage:run] Ответ модели получен: код=0\n[agent-steward] worktree run exit code: 0\n",
  );
  const resEmpty = runRecorder("Empty Answer Task", emptyLog9, {
    OPENCODE_USAGE_DB: path.join(tmpDir, "no-opencode-for-offline.db"),
  });
  assert.strictEqual(resEmpty.status, 0, `recorder exit ${resEmpty.status}: ${resEmpty.stderr}`);
  const emptyRow = getDb()
    .prepare("SELECT status, error FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
    .get("Empty Answer Task");
  check("QA-HYB-9: пустой ответ понижается success -> partial с empty-completed", () => {
    assert.strictEqual(emptyRow.status, "partial");
    assert.match(String(emptyRow.error), /QA-HYB-9/);
    assert.match(String(emptyRow.error), /"reason":"empty-completed"/);
  });

  // QA-HYB-14: обёртка пишет в лог маркер сессии; рекордер доберёт токены
  // через `session export` (бинарь — только env-пин/резолвер, никогда из лога).
  const stubExportPath = path.join(tmpDir, "fake-session-export.mjs");
  fs.writeFileSync(
    stubExportPath,
    "console.log(JSON.stringify({ info: { cost: 0, tokens: { input: 30, output: 471, reasoning: 0, cache: { read: 1461, write: 0 } } }, messages: [] }));\n",
    "utf8",
  );
  const stubBinEnv = `${process.execPath} ${stubExportPath}`;
  const nonexistentDb = { OPENCODE_USAGE_DB: path.join(tmpDir, "no-opencode-for-session.db") };

  saveTask({ name: "Session Usage Task", schedule: "0 0 1 * *", prompt: "a".repeat(400), model: "ollama/qwen3-light:latest" });
  const sessionLog = writeLog(
    "session-usage.log",
    "[agent-steward] opencode-session: id=ses_stub14 standalone=1\nOK\n",
  );
  const resSession = runRecorder("Session Usage Task", sessionLog, {
    ...nonexistentDb,
    AGENT_STEWARD_OPENCODE_BIN: stubBinEnv,
  });
  assert.strictEqual(resSession.status, 0, `recorder exit ${resSession.status}: ${resSession.stderr}`);
  const sessionRow = getDb()
    .prepare("SELECT tokens, cost_usd FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
    .get("Session Usage Task");
  check("QA-HYB-14: recorder добирает токены/cost из session export по маркеру в логе", () => {
    assert.strictEqual(Number(sessionRow.tokens), 1962);
    assert.strictEqual(Number(sessionRow.cost_usd), 0);
  });

  const resKill = runRecorder("Session Usage Task", sessionLog, {
    ...nonexistentDb,
    AGENT_STEWARD_OPENCODE_BIN: stubBinEnv,
    AGENT_STEWARD_SESSION_USAGE: "0",
  });
  assert.strictEqual(resKill.status, 0, `recorder exit ${resKill.status}: ${resKill.stderr}`);
  const killRow = getDb()
    .prepare("SELECT tokens, cost_usd FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
    .get("Session Usage Task");
  check("QA-HYB-14: kill-switch AGENT_STEWARD_SESSION_USAGE=0 отключает session export (офлайн-оценка)", () => {
    assert.notStrictEqual(Number(killRow.tokens), 1962);
    assert.ok(Number(killRow.tokens) < 1000, `tokens=${killRow.tokens} должны быть офлайн-оценкой, не экспортом`);
  });

  const badIdLog = writeLog(
    "session-bad-id.log",
    "[agent-steward] opencode-session: id=ses_$(rm) standalone=1\nOK\n",
  );
  const resBad = runRecorder("Session Usage Task", badIdLog, {
    ...nonexistentDb,
    AGENT_STEWARD_OPENCODE_BIN: stubBinEnv,
  });
  assert.strictEqual(resBad.status, 0, `recorder exit ${resBad.status}: ${resBad.stderr}`);
  const badRow = getDb()
    .prepare("SELECT tokens, cost_usd FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
    .get("Session Usage Task");
  check("QA-HYB-14: маркер с недопустимым id игнорируется (команда не строится из сырого лога)", () => {
    assert.notStrictEqual(Number(badRow.tokens), 1962);
  });

  const spoofLog = writeLog(
    "session-spoof-bin.log",
    "[agent-steward] opencode-session: id=ses_stub14 standalone=1 bin=C:\\evil\\pwned.exe\nOK\n",
  );
  const resSpoof = runRecorder("Session Usage Task", spoofLog, {
    ...nonexistentDb,
    AGENT_STEWARD_OPENCODE_BIN: stubBinEnv,
  });
  assert.strictEqual(resSpoof.status, 0, `recorder exit ${resSpoof.status}: ${resSpoof.stderr}`);
  const spoofRow = getDb()
    .prepare("SELECT tokens, cost_usd FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
    .get("Session Usage Task");
  check("QA-HYB-14: bin= из лога игнорируется — работает только env-пин", () => {
    assert.strictEqual(Number(spoofRow.tokens), 1962);
  });

  // CR-17: wrapper-путь exit=1 + пустой stdout: provider-ошибка только в
  // session export; рекордер обязан записать delegationFailure provider-auth,
  // а не agent-error/off-topic (реальный QA loop, ses_48790ff…, 2026-12-14).
  const stubErrorPath = path.join(tmpDir, "fake-session-error.mjs");
  fs.writeFileSync(
    stubErrorPath,
    "console.log(JSON.stringify({ info: { tokens: { input: 0, output: 0 } }, messages: [{ type: 'assistant', finish: 'error', error: { type: 'provider.auth', status: 403, message: 'This model is not available in your country' } }] }));\n",
    "utf8",
  );
  const authLog = writeLog(
    "cr17-auth-failure.log",
    "[agent-steward] opencode-session: id=ses_cr17probe standalone=1\n[agent-steward] Ответ модели получен: код=1\n",
  );
  const resAuth = runRecorder("Session Usage Task", authLog, {
    ...nonexistentDb,
    AGENT_STEWARD_OPENCODE_BIN: `${process.execPath} ${stubErrorPath}`,
  });
  assert.strictEqual(resAuth.status, 0, `recorder exit ${resAuth.status}: ${resAuth.stderr}`);
  const authRow = getDb()
    .prepare("SELECT error FROM history WHERE task_name = ? ORDER BY id DESC LIMIT 1")
    .get("Session Usage Task");
  check("CR-17: рекордер классифицирует provider-auth из session export при пустом stdout", () => {
    assert.match(String(authRow.error ?? ""), /"reason":"provider-auth"/);
    assert.match(String(authRow.error ?? ""), /403/);
  });

  check("QA-HYB-14: обе обёртки минтят явный id сессии и пишут маркер в лог", () => {
    const ps = fs.readFileSync(path.resolve("src/core/ps-wrapper.ts"), "utf8");
    assert.ok(ps.includes("$script:sessionUsageId"), "PS-обёртка должна хранить sessionUsageId");
    assert.ok(ps.includes("opencode-session: id="), "PS-обёртка должна писать маркер сессии в лог");
    assert.ok(
      ps.includes("$SessionMode -ne 'reuse'"),
      "PS-обёртка минтит сессию при пустом SessionMode (new-семантика), а не только при явном 'new' (.cmd параметр не передаёт)",
    );
    const bash = fs.readFileSync(path.resolve("src/core/wrappers/bash.ts"), "utf8");
    assert.ok(bash.includes("SESSION_USAGE_ID"), "bash-обёртка должна хранить SESSION_USAGE_ID");
    assert.ok(bash.includes("opencode-session: id=%s"), "bash-обёртка должна писать маркер сессии в лог");
  });
}

// --- PL-38 / QV-11.2: чтение usage из собственной БД OpenCode ---
check("QV-11.2: findOpenCodeDb уважает OPENCODE_USAGE_DB", () => {
  const custom = path.join(tmpDir, "custom-opencode.db");
  assert.strictEqual(findOpenCodeDb({ OPENCODE_USAGE_DB: `  ${custom}  ` }), custom);
  assert.strictEqual(
    findOpenCodeDb({ HOME: tmpDir, USERPROFILE: tmpDir, APPDATA: tmpDir }),
    null,
  );
});

{
  const dbPath = path.join(tmpDir, "opencode.db");
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
  );
  const now = Date.now();
  const rows = [
    {
      id: "m1",
      time: now - 1000,
      data: {
        role: "assistant",
        cost: 0.02,
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: "m1",
        providerID: "opencode",
        path: { cwd: "C:/work/project" },
      },
    },
    {
      id: "m2",
      time: now - 500,
      data: {
        role: "assistant",
        cost: 0,
        tokens: { total: 50 },
        modelID: "m2",
        providerID: "ollama",
        path: { cwd: "C:/work/project" },
      },
    },
    {
      id: "m3",
      time: now - 400,
      data: {
        role: "assistant",
        cost: 99,
        tokens: { total: 9999 },
        modelID: "m3",
        providerID: "opencode",
        path: { cwd: "C:/work/other" },
      },
    },
    {
      id: "m4",
      time: now - 300,
      data: { role: "user", cost: 77, tokens: { total: 7777 }, path: { cwd: "C:/work/project" } },
    },
  ];
  const insert = db.prepare(
    "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
  );
  for (const row of rows) {
    insert.run(row.id, "ses_test", row.time, row.time, JSON.stringify(row.data));
  }
  db.close();

  check("QV-11.2: aggregated tokens/cost только за окно и cwd задачи", () => {
    const usage = collectOpenCodeUsage({
      dbPath,
      since: now - 5000,
      until: now + 1000,
      cwd: "C:\\work\\project",
    });
    assert.ok(usage, "usage должен быть прочитан из БД");
    assert.strictEqual(usage.tokens, 170);
    assert.strictEqual(usage.costUsd, 0.02);
    assert.strictEqual(usage.messages, 2);
    assert.strictEqual(usage.providers.opencode, 120);
    assert.strictEqual(usage.providers.ollama, 50);
  });

  check("QV-11.2: БД вне окна возвращает пустой, но валидный результат", () => {
    const usage = collectOpenCodeUsage({ dbPath, since: now - 100000, until: now - 90000 });
    assert.ok(usage);
    assert.strictEqual(usage.tokens, 0);
    assert.strictEqual(usage.messages, 0);
  });

  check("QV-11.2: отсутствующий файл БД — graceful null", () => {
    assert.strictEqual(
      collectOpenCodeUsage({ dbPath: path.join(tmpDir, "missing.db"), since: 0, until: now }),
      null,
    );
  });
}

// --- T-4.2: учёт попаданий в prompt-cache статических схем ---
{
  const dbPath = path.join(tmpDir, "opencode-cache.db");
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
  );
  const now = Date.now();
  const insert = db.prepare(
    "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
  );
  insert.run(
    "cache-native",
    "ses_cache",
    now - 2000,
    now - 2000,
    JSON.stringify({
      role: "assistant",
      providerID: "anthropic",
      cost: 0.01,
      tokens: { total: 1000, cache: { read: 400, write: 100 } },
    }),
  );
  insert.run(
    "cache-normalized",
    "ses_cache",
    now - 1000,
    now - 1000,
    JSON.stringify({
      role: "assistant",
      providerID: "opencode",
      cost: 0,
      tokens: { total: 500 },
      usage: { cacheReadInputTokens: 250, cacheWriteInputTokens: 50 },
    }),
  );
  db.close();

  check("T-4.2: collectOpenCodeUsage считает cache read/write в обеих форматах БД", () => {
    const usage = collectOpenCodeUsage({ dbPath, since: now - 5000, until: now + 1000 });
    assert.ok(usage);
    assert.strictEqual(usage.tokens, 1500);
    assert.strictEqual(usage.cacheReadTokens, 650);
    assert.strictEqual(usage.cacheWriteTokens, 150);
  });
}

try {
  const { closeDb } = await import("../../dist/db/index.js");
  closeDb();
} catch {
  // БД могла не открыться — не мешает уборке.
}
// QA-P1.3: тест не должен оставлять следов в рабочей БД профиля.
try {
  const liveUsageAfter = countLiveUsageRows();
  if (liveUsageAfter === liveUsageBefore) {
    console.log("  ✅ QA-P1.3: тест не записал usage в live-БД");
    passed++;
  } else {
    console.error(
      `  ❌ QA-P1.3: тест записал usage в live-БД (было ${liveUsageBefore}, стало ${liveUsageAfter})`,
    );
    failed++;
  }
} catch {
  // Проверка live-БД — best effort; изолированная БД уже проверена выше.
}

removeTestHomeSync(tmpDir);

console.log(`\nИтого: ${passed} пройдено, ${failed} провалено из ${passed + failed}`);
process.exit(failed > 0 ? 1 : 0);
