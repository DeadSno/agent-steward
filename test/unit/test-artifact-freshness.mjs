/**
 * ST-ART-1: проверка свежести артефакта, привязанной к run ID.
 * Запуск: node test/unit/test-artifact-freshness.mjs (после npm run build).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mod = await import("../../dist/core/artifact-freshness.js");
const cli = path.resolve("dist/core/artifact-freshness-cli.js");

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`OK   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-artifact-"));
const startedAt = new Date(Date.now() - 5000).toISOString();
const ledger = path.join(root, "ledger.json");
const reportFile = path.join(root, "report.json");

function writeReport(value) {
  fs.writeFileSync(reportFile, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function verify(specs, overrides = {}) {
  return mod.verifyArtifacts({ specs, runId: "run-1", startedAt, cwd: root, ledgerFile: ledger, ...overrides });
}

check("normalizeArtifactExpectations валидирует спецификацию", () => {
  const specs = mod.normalizeArtifactExpectations({
    artifacts: [
      { path: "report.json", format: "json", stampField: "meta.runId", periodField: "period", allowUnchangedHash: true },
    ],
  });
  assert.deepEqual(specs, [
    { path: "report.json", format: "json", stampField: "meta.runId", periodField: "period", allowUnchangedHash: true },
  ]);
  assert.throws(() => mod.normalizeArtifactExpectations({ artifacts: [{ path: "" }] }), /отсутствует path/);
  assert.throws(() => mod.normalizeArtifactExpectations({ artifacts: [{ path: "x", format: "yaml" }] }), /format/);
  assert.throws(() => mod.normalizeArtifactExpectations("report.json"), /ожидается массив/);
});

check("свежий JSON со штампом проходит и записывает ledger", () => {
  fs.rmSync(ledger, { force: true });
  writeReport({ runId: "run-1", period: "2026-12-18", body: "report" });
  const report = verify([{ path: "report.json", format: "json", stampField: "runId", periodField: "period" }]);
  assert.equal(report.ok, true);
  assert.equal(report.ledgerUpdated, true);
  assert.equal(JSON.parse(fs.readFileSync(ledger, "utf8")).version, 1);
});

check("отсутствующий файл — fail", () => {
  const report = verify([{ path: "missing.json" }]);
  assert.equal(report.ok, false);
  assert.equal(report.results[0].reason, "missing");
});

check("вчерашний mtime — fail даже при совпадающем штампе", () => {
  writeReport({ runId: "run-1", body: "old" });
  const old = new Date(Date.now() - 86_400_000);
  fs.utimesSync(reportFile, old, old);
  const report = verify([{ path: "report.json", format: "json", stampField: "runId" }]);
  assert.equal(report.ok, false);
  assert.equal(report.results[0].reason, "stale-mtime");
});

check("штамп previous run — fail", () => {
  writeReport({ runId: "run-0", period: "2026-12-18" });
  const report = verify([{ path: "report.json", format: "json", stampField: "runId" }]);
  assert.equal(report.ok, false);
  assert.equal(report.results[0].reason, "stamp-mismatch");
  assert.match(report.results[0].detail, /run-0/);
});

check("период сверяется при заданном --period", () => {
  writeReport({ runId: "run-1", period: "2026-12-17" });
  const report = verify(
    [{ path: "report.json", format: "json", stampField: "runId", periodField: "period" }],
    { period: "2026-12-18" },
  );
  assert.equal(report.ok, false);
  assert.equal(report.results[0].reason, "period-mismatch");
});

check("побайтово тот же отчёт блокируется, allowUnchangedHash разрешает", () => {
  fs.rmSync(ledger, { force: true });
  const textPath = path.join(root, "batch.txt");
  fs.writeFileSync(textPath, "runId: run-1\nrun: done\n", "utf8");
  const specs = [{ path: "batch.txt", format: "text", stampField: "runId", allowUnchangedHash: false }];
  const first = mod.verifyArtifacts({ specs, runId: "run-1", startedAt, cwd: root, ledgerFile: ledger });
  assert.equal(first.ok, true);
  const second = mod.verifyArtifacts({ specs, runId: "run-1", startedAt, cwd: root, ledgerFile: ledger });
  assert.equal(second.ok, false);
  assert.equal(second.results[0].reason, "hash-unchanged");
  const allowed = mod.verifyArtifacts({
    specs: [{ ...specs[0], allowUnchangedHash: true }],
    runId: "run-1",
    startedAt,
    cwd: root,
    ledgerFile: ledger,
  });
  assert.equal(allowed.ok, true);
});

check("текстовый штамп извлекается regex", () => {
  assert.equal(mod.extractArtifactStamp("runId: abc-123\nperiod: 2026-12-18\n", "text", "runId"), "abc-123");
  assert.equal(mod.extractArtifactStamp('{"meta":{"runId":"abc"}}', "json", "meta.runId"), "abc");
  assert.equal(mod.extractArtifactStamp("no stamp here", "text", "runId"), undefined);
});

check("CLI: 0 при свежем артефакте, 3 при stale, 2 при плохом spec", () => {
  const specFile = path.join(root, "spec.json");
  fs.writeFileSync(specFile, JSON.stringify([{ path: "report.json", format: "json", stampField: "runId" }]), "utf8");
  const base = [cli, "verify", "--spec", specFile, "--run-id", "run-1", "--started-at", startedAt, "--cwd", root, "--ledger", ledger];
  fs.rmSync(ledger, { force: true });
  writeReport({ runId: "run-1", period: "2026-12-18" });
  assert.equal(spawnSync(process.execPath, base, { encoding: "utf8" }).status, 0);
  writeReport({ runId: "run-0" });
  assert.equal(spawnSync(process.execPath, base, { encoding: "utf8" }).status, 3);
  fs.writeFileSync(specFile, "not-json", "utf8");
  assert.equal(spawnSync(process.execPath, base, { encoding: "utf8" }).status, 2);
});

check("пустой runId — fail closed", () => {
  assert.throws(
    () => mod.verifyArtifacts({ specs: [{ path: "report.json" }], runId: "", startedAt, cwd: root }),
    /пустой runId/,
  );
});

console.log(`\nВсе проверки пройдены: ${passed}`);
fs.rmSync(root, { recursive: true, force: true });
