/**
 * ST-121.5: декларативные write-scope маски и post-run проверка git diff.
 * Запуск: node test/unit/test-write-scope-masks.mjs (после npm run build).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mod = await import("../../dist/core/write-scope-masks.js");
const cli = path.resolve("dist/core/write-scope-masks-cli.js");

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

// ST-129.4/CI-POSIX: normalizeWriteScopePolicy решает корень через path.resolve,
// поэтому литерал "C:/repo" на Linux/macOS превращался в <cwd>/C:/repo.
// Используем платформо-нейтральный абсолютный путь — одинаково корректен на 3 ОС.
const root = path.resolve("repo").replace(/\\/g, "/").replace(/\/+$/, "");
// CI-POSIX: абсолютный путь вне репо тоже должен быть платформонезависимым —
// литерал "C:/abs/x" на Linux/macOS не считается абсолютным и попадал в diff.
const absOutside = path.resolve(path.join(path.sep, "abs", "x")).replace(/\\/g, "/");

check("writeScopeMasks разбирает env-разделители и убирает дубли", () => {
  assert.deepEqual(
    mod.writeScopeMasks({ AGENT_STEWARD_WRITE_SCOPE_MASKS: "docs/**|CHANGELOG.md; docs/**" }),
    ["docs/**", "CHANGELOG.md"],
  );
  assert.deepEqual(mod.writeScopeMasks({}), []);
});

check("normalizeWriteScopeMaskPolicy: deny по умолчанию, конфиг и env объединяются", () => {
  const fallback = mod.normalizeWriteScopeMaskPolicy(undefined, root, {});
  assert.equal(fallback.configured, false);
  assert.deepEqual(fallback.masks, []);
  const policy = mod.normalizeWriteScopeMaskPolicy({ allowedRoot: root, masks: ["docs/**"] }, root, {
    AGENT_STEWARD_WRITE_SCOPE_MASKS: "ROADMAP.md",
  });
  assert.deepEqual(policy.masks, ["docs/**"]);
  assert.equal(policy.allowedRoot.replace(/\\/g, "/"), root);
});

check("checkWriteScopeDiff пускает внутренние файлы и блокирует выход без маски", () => {
  const report = mod.checkWriteScopeDiff({
    dir: root,
    diff: ["app/a.ts", "docs/guide.md"],
    policy: { allowedRoot: `${root}/app`, masks: [] },
    env: {},
  });
  assert.equal(report.ok, false);
  assert.deepEqual(report.allowedFiles, ["app/a.ts"]);
  assert.equal(report.violations.length, 1);
  assert.equal(report.violations[0].path, "docs/guide.md");
  assert.equal(report.violations[0].reason, "outside-denied");
  assert.match(report.reason, /docs\/guide\.md/);
});

check("checkWriteScopeDiff применяет позитивные и негативные маски", () => {
  const base = { dir: root, policy: { allowedRoot: `${root}/app`, masks: ["docs/**", "!docs/secret.md"] }, env: {} };
  const ok = mod.checkWriteScopeDiff({ ...base, diff: ["docs/guide.md"] });
  assert.equal(ok.ok, true);
  assert.equal(ok.violations.length, 0);
  assert.equal(ok.allowedFiles[0], "docs/guide.md");
  const denied = mod.checkWriteScopeDiff({ ...base, diff: ["docs/secret.md"] });
  assert.equal(denied.ok, false);
  assert.equal(denied.violations[0].path, "docs/secret.md");
});

check("checkWriteScopeDiff учитывает extraRoots и allowOutside", () => {
  const extra = mod.checkWriteScopeDiff({
    dir: root,
    diff: ["gen/out.ts"],
    policy: { allowedRoot: root, extraRoots: ["C:/generated"], masks: [] },
    env: {},
  });
  assert.equal(extra.ok, true);
  const outside = mod.checkWriteScopeDiff({
    dir: root,
    diff: ["anything.txt"],
    policy: { allowedRoot: root, allowOutside: true, masks: [] },
    env: {},
  });
  assert.equal(outside.ok, true);
});

check("writeScopeDiffPaths нормализует вывод git и отбрасывает unsafe-пути", () => {
  assert.deepEqual(
    mod.writeScopeDiffPaths(['"docs/a.md"', "src\\b.ts", "./src/b.ts", "", absOutside, "../up.md", "docs/a.md"]),
    ["docs/a.md", "src/b.ts"],
  );
});

check("formatWriteScopeDiffReport печатает статус, маски и нарушения", () => {
  const report = mod.checkWriteScopeDiff({
    dir: root,
    diff: ["docs/guide.md"],
    policy: { allowedRoot: `${root}/app`, masks: [] },
    env: {},
  });
  const text = mod.formatWriteScopeDiffReport(report);
  assert.match(text, /ST-121\.5/);
  assert.match(text, /suspicious-pass/);
  assert.match(text, /docs\/guide\.md/);
});

check("CLI verify: выход вне scope → 3 и карантин, маска → 0", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "as-st1215-"));
  const quarantineDir = `${tmp}-quarantine`;
  try {
    const git = (args) =>
      spawnSync("git", args, { cwd: tmp, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
    assert.equal(git(["init", "-q"]).status, 0);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    fs.mkdirSync(path.join(tmp, "app"));
    fs.mkdirSync(path.join(tmp, "docs"));
    fs.writeFileSync(path.join(tmp, "app", "a.ts"), "old\n");
    fs.writeFileSync(path.join(tmp, "docs", "guide.md"), "old\n");
    assert.equal(git(["add", "-A"]).status, 0);
    assert.equal(git(["commit", "-qm", "base"]).status, 0);
    fs.writeFileSync(path.join(tmp, "docs", "guide.md"), "new\n");

    const env = { ...process.env, AGENT_STEWARD_WRITE_SCOPE_MASKS: "" };
    const bad = spawnSync(
      process.execPath,
      [cli, "verify", "--dir", tmp, "--scope", path.join(tmp, "app"), "--task", "demo", "--quarantine-dir", quarantineDir],
      { encoding: "utf8", env },
    );
    assert.equal(bad.status, 3, bad.stdout + bad.stderr);
    assert.match(bad.stdout, /write-scope-masks: suspicious-pass/);
    assert.match(bad.stdout, /docs\/guide\.md/);
    assert.ok(fs.readdirSync(quarantineDir).length > 0);

    const good = spawnSync(
      process.execPath,
      [cli, "verify", "--dir", tmp, "--scope", path.join(tmp, "app"), "--mask", "docs/**", "--task", "demo"],
      { encoding: "utf8", env },
    );
    assert.equal(good.status, 0, good.stdout + good.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(quarantineDir, { recursive: true, force: true });
  }
});

console.log(`\n${passed} checks passed`);
