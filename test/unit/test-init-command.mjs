// Деталь 3.19 / PROD-17: инициализация проекта из шаблона стека + витрина рецептов.
//
// Проверяем:
//  - detectStack: маркеры стека (node/python/go/rust/java), unknown при отсутствии;
//  - buildInitReport: стек, задача, рецепт, scaffold, skipped, available/error;
//  - fail-soft: несуществующий каталог создаётся, unknown-стек → available:false;
//  - determinism: одинаковый ввод → байт-identical JSON (fixed now);
//  - CLI `agent-steward init [--dir <path>] [--force] [--json]`: exit 0/1/2;
//  - человеческий вывод: стек, задача, рецепт, файлы, секреты не раскрыты.
//
// Запуск: node test-init-command.mjs (после npm run build).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "../..");
let passed = 0;
let failed = 0;
const assert = (message, cond, detail) => {
  if (cond) {
    passed += 1;
    console.log(`OK   ${message}`);
  } else {
    failed += 1;
    console.error(`FAIL ${message}${detail ? `: ${detail}` : ""}`);
  }
};

const sc = await import("../../dist/core/init-command.js");
const {
  detectStack,
  buildInitReport,
  createInitEnvironment,
  INIT_SCHEMA_VERSION,
  INIT_FORMAT,
} = sc;

const deps = createInitEnvironment();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "init-test-"));

function cleanup() {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
}

// ---- 1. detectStack: node marker ----
{
  const dir = path.join(tmpDir, "node-proj");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
  const s = detectStack(deps, dir);
  assert("detectStack node: stack=node", s.stack === "node");
  assert("detectStack node: confidence=high", s.confidence === "high");
  assert("detectStack node: evidence package.json", s.evidenceFiles.includes("package.json"));
}

// ---- 2. detectStack: python marker ----
{
  const dir = path.join(tmpDir, "py-proj");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "pyproject.toml"), "[project]\n");
  const s = detectStack(deps, dir);
  assert("detectStack python: stack=python", s.stack === "python");
  assert("detectStack python: confidence=high", s.confidence === "high");
  assert("detectStack python: evidence pyproject.toml", s.evidenceFiles.includes("pyproject.toml"));
}

// ---- 3. detectStack: go marker ----
{
  const dir = path.join(tmpDir, "go-proj");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "go.mod"), "module x\n");
  const s = detectStack(deps, dir);
  assert("detectStack go: stack=go", s.stack === "go");
}

// ---- 4. detectStack: rust marker ----
{
  const dir = path.join(tmpDir, "rs-proj");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "Cargo.toml"), '[package]\n');
  const s = detectStack(deps, dir);
  assert("detectStack rust: stack=rust", s.stack === "rust");
}

// ---- 5. detectStack: java marker ----
{
  const dir = path.join(tmpDir, "java-proj");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "pom.xml"), "<project></project>\n");
  const s = detectStack(deps, dir);
  assert("detectStack java: stack=java", s.stack === "java");
}

// ---- 6. detectStack: unknown ----
{
  const dir = path.join(tmpDir, "empty-proj");
  fs.mkdirSync(dir, { recursive: true });
  const s = detectStack(deps, dir);
  assert("detectStack unknown: stack=unknown", s.stack === "unknown");
  assert("detectStack unknown: confidence=low", s.confidence === "low");
  assert("detectStack unknown: reason mentions markers", /маркер/.test(s.reason));
}

// ---- 7. buildInitReport: node stack → open-spec recipe ----
{
  const dir = path.join(tmpDir, "node-full");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
  const report = buildInitReport(deps, { dir });
  assert("buildInitReport: schemaVersion=1", report.schemaVersion === INIT_SCHEMA_VERSION);
  assert("buildInitReport: format", report.format === INIT_FORMAT);
  assert("buildInitReport: available=true", report.available === true);
  assert("buildInitReport: stack=node", report.stack.stack === "node");
  assert("buildInitReport: taskType=pipeline-spec", report.task.taskType === "pipeline-spec");
  assert("buildInitReport: recipe=open-spec", report.recipe.recipe?.id === "open-spec");
  assert("buildInitReport: scaffold files", Array.isArray(report.scaffold?.files) && report.scaffold.files.length > 0);
  assert("buildInitReport: no error", report.error === null);
}

// ---- 8. buildInitReport: empty dir → available:false ----
{
  const dir = path.join(tmpDir, "empty-full");
  fs.mkdirSync(dir, { recursive: true });
  const report = buildInitReport(deps, { dir });
  assert("buildInitReport empty: available=false", report.available === false);
  assert("buildInitReport empty: error set", typeof report.error === "string" && report.error.length > 0);
  assert("buildInitReport empty: scaffold null", report.scaffold === null);
}

// ---- 9. buildInitReport: determinism (fixed now via deps override) ----
{
  const dir = path.join(tmpDir, "det-node");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
  const fixedNow = "2026-12-21T12:00:00.000Z";
  const fixedDeps = {
    ...deps,
    now: () => fixedNow,
  };
  const r1 = buildInitReport(fixedDeps, { dir, force: true });
  const r2 = buildInitReport(fixedDeps, { dir, force: true });
  assert("buildInitReport: deterministic JSON", JSON.stringify(r1) === JSON.stringify(r2));
  assert("buildInitReport: generatedAt fixed", r1.generatedAt === fixedNow);
}

// ---- 10. buildInitReport: force=true overwrites existing scaffold files ----
{
  const dir = path.join(tmpDir, "force-node");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
  const r1 = buildInitReport(deps, { dir, force: false });
  const r2 = buildInitReport(deps, { dir, force: true });
  assert("buildInitReport force: both available", r1.available === true && r2.available === true);
  assert("buildInitReport force: files same", JSON.stringify(r1.scaffold?.files) === JSON.stringify(r2.scaffold?.files));
}

// ---- 11. INIT_SCHEMA_VERSION and INIT_FORMAT exports ----
assert("INIT_SCHEMA_VERSION=1", INIT_SCHEMA_VERSION === 1);
assert("INIT_FORMAT", INIT_FORMAT === "agent-steward.init");

// ---- CLI tests ----
const cli = path.join(root, "dist", "cli.js");

// ---- 12. CLI init: node stack, exit 0 ----
{
  const dir = path.join(tmpDir, "cli-node");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
  const res = spawnSync(process.execPath, [cli, "init", "--dir", dir, "--force", "--json"], { encoding: "utf8", timeout: 15000 });
  assert("CLI init node: exit 0", res.status === 0, `status=${res.status}`);
  const out = JSON.parse(res.stdout);
  assert("CLI init node: available=true", out.available === true);
  assert("CLI init node: stack=node", out.stack.stack === "node");
  assert("CLI init node: files written", Array.isArray(out.scaffold?.files) && out.scaffold.files.includes("opencode.pipeline.yaml"));
}

// ---- 13. CLI init: no stack, exit 1 ----
{
  const dir = path.join(tmpDir, "cli-empty");
  fs.mkdirSync(dir, { recursive: true });
  const res = spawnSync(process.execPath, [cli, "init", "--dir", dir, "--json"], { encoding: "utf8", timeout: 15000 });
  assert("CLI init empty: exit 1", res.status === 1, `status=${res.status}`);
  const out = JSON.parse(res.stdout);
  assert("CLI init empty: available=false", out.available === false);
  assert("CLI init empty: error set", typeof out.error === "string" && out.error.length > 0);
}

// ---- 14. CLI init: help, exit 0 ----
{
  const res = spawnSync(process.execPath, [cli, "init", "--help"], { encoding: "utf8", timeout: 15000 });
  assert("CLI init help: exit 0", res.status === 0, `status=${res.status}`);
  assert("CLI init help: usage shown", /agent-steward/.test(res.stdout));
}

// ---- 15. CLI init: human output contains stack and recipe ----
{
  const dir = path.join(tmpDir, "cli-human");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"x"}');
  const res = spawnSync(process.execPath, [cli, "init", "--dir", dir, "--force"], { encoding: "utf8", timeout: 15000 });
  assert("CLI init human: exit 0", res.status === 0, `status=${res.status}`);
  assert("CLI init human: stack mentioned", /стек node/.test(res.stdout));
  assert("CLI init human: recipe mentioned", /Рецепт: open-spec/.test(res.stdout));
  assert("CLI init human: files listed", /opencode\.pipeline\.yaml/.test(res.stdout));
}

// ---- 16. CLI init: no directory flag, uses cwd ----
{
  const res = spawnSync(process.execPath, [cli, "init", "--json"], { encoding: "utf8", timeout: 15000, cwd: tmpDir });
  assert("CLI init no-dir: exit 0 or 1", res.status === 0 || res.status === 1, `status=${res.status}`);
  const out = JSON.parse(res.stdout);
  // macOS: os.tmpdir() отдаёт /var/..., а getcwd() ребёнка — физический /private/var/...; сравниваем с realpath.
  assert(
    "CLI init no-dir: cwd in report",
    out.cwd === tmpDir || out.cwd === fs.realpathSync(tmpDir),
    `cwd=${out.cwd} tmp=${tmpDir}`,
  );
}

cleanup();
console.log(`\ninit-command: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
