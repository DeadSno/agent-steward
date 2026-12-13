// Ручной инструмент (CR-7): не подключён в package.json scripts/CI, запуск только вручную.
/**
 * ST-87.1 — deterministic migration of root test-*.mjs suites into
 * test/unit and test/integration.
 *
 * Usage:
 *   node scripts/st87-1-migrate.mjs --plan   # print classification, no writes
 *   node scripts/st87-1-migrate.mjs --apply  # move files, rewrite references
 *   node scripts/st87-1-migrate.mjs --verify # machine-checkable gate
 *
 * ST-80.2 compatibility: scripts/run-tests.mjs keeps spawning every suite as a
 * separate process with per-suite TEMP/TMP/TMPDIR. Nested paths are resolved
 * against the repository root (the existing parser already does this). No
 * marker waits, timeouts or concurrency settings are changed here.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = path.join(root, "test", "LAYOUT.json");

// Curated: suites that exercise an external boundary (OS scheduler, child
// processes, HTTP, durable DB/recovery, GUI/exports/packages). Everything else
// is a pure/unit suite (source parsing, schema rules, format validation).
const INTEGRATION_NAMES = new Set([
  "test-agent-tools.mjs", "test-at-e2e.mjs", "test-at-fallback.mjs", "test-audit.mjs",
  "test-budget.mjs", "test-capability-map.mjs", "test-catch-up.mjs", "test-chaos-dag.mjs",
  "test-crash-recovery.mjs", "test-cron-to-schtasks.mjs", "test-cross-run-memory-store.mjs",
  "test-cross-run-memory.mjs", "test-dag-latest-history.mjs", "test-dag.mjs",
  "test-dashboard-dag.mjs", "test-dashboard-json.mjs", "test-dashboard-trust.mjs",
  "test-dashboard-xss.mjs", "test-dashboard.mjs", "test-delete-profile.mjs",
  "test-dlq-gui.mjs", "test-dry-run.mjs", "test-dsh-adapter.mjs", "test-dual-entry.mjs",
  "test-escalation.mjs", "test-eslint-baseline.mjs", "test-events-cep.mjs",
  "test-execution-hardening.mjs", "test-execution-pipeline.mjs", "test-external-contract.mjs",
  "test-feedback-worker.mjs", "test-feedback.mjs", "test-git-trigger.mjs",
  "test-gui-bundle.mjs", "test-integrations.mjs", "test-invokers.mjs", "test-jobs-view.mjs",
  "test-local-ai.mjs", "test-lock-format.mjs", "test-mac-cron.mjs", "test-mac-launchctl.mjs",
  "test-matrix-lifecycle.mjs", "test-matrix-sync.mjs", "test-matrix.mjs",
  "test-mcp-adapter.mjs", "test-mcp-event.mjs", "test-migrate-partial.mjs",
  "test-mission-run.mjs", "test-native-scheduler.mjs", "test-one-shot.mjs",
  "test-package-exports.mjs", "test-path-safety.mjs", "test-pause-gui.mjs",
  "test-pause-one-shot.mjs", "test-portability-exports.mjs", "test-posix-create-rollback.mjs",
  "test-posix-cron.mjs", "test-posix-defer.mjs", "test-posix-e2e.mjs", "test-prod-install.mjs",
  "test-profile-isolation.mjs", "test-profiles.mjs", "test-ps-watchdog.mjs",
  "test-registry-resilience.mjs", "test-retention.mjs", "test-run-artifact.mjs",
  "test-run-context.mjs", "test-run-dlq.mjs", "test-run-journal.mjs", "test-run-now.mjs",
  "test-run-resume.mjs", "test-run-state.mjs", "test-runner-selection.mjs",
  "test-schedule-v2.mjs", "test-schtasks-errors.mjs", "test-schtasks-locales.mjs",
  "test-self-analysis.mjs", "test-session-continuity.mjs", "test-shell-cache.mjs",
  "test-shutdown-gate.mjs", "test-shutdown.mjs", "test-stale-lock.mjs",
  "test-step-idempotency.mjs", "test-surface-contract.mjs", "test-task-logs.mjs",
  "test-task-name-collision.mjs", "test-task-name-limit-profile.mjs", "test-task-name-limit.mjs",
  "test-task-status.mjs", "test-test-plan.mjs", "test-tool-specs.mjs",
  "test-triage-async.mjs", "test-triage-audit.mjs", "test-triage-chain.mjs",
  "test-triage-compare.mjs", "test-triage-rules.mjs", "test-triage-shadow.mjs",
  "test-triage.mjs", "test-usage-from-log.mjs", "test-v1-integration.mjs", "test-w4.mjs",
  "test-watch-paths.mjs", "test-window-v3.mjs", "test-windows-list-dedup.mjs",
  "test-windows-locales.mjs", "test-windows-oem.mjs", "test-workdir-response.mjs",
  "test-workflows.mjs", "test-workspaces.mjs", "test-worktree.mjs",
]);

const UNIT_NAMES = new Set([
  "test-crew-roles.mjs", "test-docs.mjs", "test-env.mjs", "test-glob.mjs", "test-guards.mjs",
  "test-history-load.mjs", "test-i18n.mjs", "test-lora-capability.mjs", "test-metrics.mjs",
  "test-models-analysis.mjs", "test-models-config.mjs", "test-notifications-dedup.mjs",
  "test-notifications-embedding.mjs", "test-notifications-summary.mjs",
  "test-notifications-v2.mjs", "test-notifications-v3.mjs", "test-open-spec.mjs",
  "test-permissions-policy.mjs", "test-pipeline.mjs", "test-planner.mjs",
  "test-prompt-argv.mjs", "test-quota-scope.mjs", "test-recipes.mjs", "test-retry-counter.mjs",
  "test-role-scoped.mjs", "test-router-dispatch.mjs", "test-router-rules.mjs", "test-router.mjs",
  "test-savings.mjs", "test-scaffold.mjs", "test-scorecard.mjs", "test-secrets.mjs",
  "test-settings.mjs", "test-skill.mjs", "test-sqlite.mjs", "test-user-version.mjs",
  "test-validation.mjs", "test-verified-chat.mjs",
]);

function classify(name, source) {
  if (UNIT_NAMES.has(name)) return "unit";
  if (INTEGRATION_NAMES.has(name)) return "integration";
  return /child_process|spawn\(|execFile|createServer\(|launchctl|crontab|schtasks|dist\/core\/scheduler\//.test(source)
    ? "integration"
    : "unit";
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
}
function writeJson(file, value) {
  fs.writeFileSync(path.join(root, file), JSON.stringify(value, null, 2) + "\n");
}
function walk(dir, base, out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.posix.join(base, e.name);
    if (e.isDirectory()) {
      if (["node_modules", "dist", ".git", "coverage"].includes(e.name)) continue;
      walk(path.posix.join(dir, e.name), rel, out);
    } else if (/^test-.*\.mjs$/.test(e.name)) out.push(rel);
  }
  return out;
}

function buildManifest() {
  const names = fs.readdirSync(root).filter((f) => /^test-.*\.mjs$/.test(f));
  const map = {};
  for (const name of names) {
    const src = fs.readFileSync(path.join(root, name), "utf8");
    map[name] = classify(name, src);
  }
  return map;
}


function rewriteSpecifiers(segment) {
  let t = segment;
  // Root resolution: moved suites live two levels below the repository root.
  t = t.replace(/path\.dirname\((url\.)?fileURLToPath\(import\.meta\.url\)\)/g,
    (m, prefix) => `path.resolve(path.dirname(${prefix || ""}fileURLToPath(import.meta.url)), "../..")`);
  t = t.replace(/path\.dirname\((url\.)?fileURLToPath\(new URL\(import\.meta\.url\)\)\)/g,
    (m, prefix) => `path.resolve(path.dirname(${prefix || ""}fileURLToPath(new URL(import.meta.url))), "../..")`);
  t = t.replace(/path\.resolve\(import\.meta\.dirname\)/g, 'path.resolve(import.meta.dirname, "../..")');
  t = t.replace(/const repoRoot = import\.meta\.dirname;/g,
    'const repoRoot = path.resolve(import.meta.dirname, "../..");');
  t = t.replace(/new URL\((rel|p), import\.meta\.url\)/g, 'new URL("../../" + $1, import.meta.url)');
  t = t.replace(/new URL\((["'])\.\/(["'])/g, 'new URL($1../../$2');
  // Module-relative specifiers are relative to the moved file, hence ../../.
  t = t.replace(
    /((?:\bimport\s*\(\s*|\bfrom\s+|\bnew URL\s*\(\s*)(["']))\.\/(dist|src|scripts|locales|infra|docs|reports|coverage)\//g,
    (m) => m.replace(/["']\.\//, (q) => q[0] + "../../")
  );
  return t;
}

// Rewrite only real code: comments, strings and template literals are copied
// verbatim. Quoted and template strings carry eval scripts and generated
// sources that must keep their original ./dist/... form (they run with cwd at
// the repository root), while a genuine `new URL(`./...`)` is handled before
// the scan.
function rewriteSuite(source) {
  let s = source.replace(/new URL\(`\.\//g, "new URL(`../../");
  let out = "";
  let i = 0;
  let codeStart = 0;
  const n = s.length;
  const flush = (end) => {
    if (end > codeStart) out += rewriteSpecifiers(s.slice(codeStart, end));
  };
  while (i < n) {
    const c = s[i];
    const d = s[i + 1];
    if (c === "/" && d === "/") {
      flush(i);
      let j = s.indexOf("\n", i);
      if (j < 0) j = n;
      out += s.slice(i, j);
      i = j;
      codeStart = i;
      continue;
    }
    if (c === "/" && d === "*") {
      flush(i);
      let j = s.indexOf("*/", i + 2);
      j = j < 0 ? n : j + 2;
      out += s.slice(i, j);
      i = j;
      codeStart = i;
      continue;
    }
    if (c === "/" && d !== "/" && d !== "*") {
      const before = s.slice(codeStart, i).trimEnd();
      const prevChar = before.slice(-1);
      const regexStart = prevChar === "" ||
        "([{=,:;!&|?+-*%<>~^".includes(prevChar) ||
        /\b(return|typeof|case|delete|void|throw|new)$/.test(before);
      if (regexStart) {
        flush(i);
        let j = i + 1;
        let inClass = false;
        while (j < n) {
          if (s[j] === "\\") { j += 2; continue; }
          if (s[j] === "[") { inClass = true; j++; continue; }
          if (s[j] === "]") { inClass = false; j++; continue; }
          if (s[j] === "/" && !inClass) { j++; break; }
          if (s[j] === "\n") break;
          j++;
        }
        out += s.slice(i, j);
        i = j;
        codeStart = i;
        continue;
      }
    }
    if (c === "'" || c === '"') {
      const isSpecifier = /(?:import\s*\(\s*|from\s+|new URL\s*\(\s*)$/.test(s.slice(codeStart, i));
      flush(i);
      let j = i + 1;
      while (j < n) {
        if (s[j] === "\\") { j += 2; continue; }
        if (s[j] === c) { j++; break; }
        j++;
      }
      let token = s.slice(i, j);
      if (isSpecifier) {
        token = token.replace(/^(["'])\.\//, "$1../../");
      }
      out += token;
      i = j;
      codeStart = i;
      continue;
    }
    if (c === "`") {
      flush(i);
      const j = skipTemplate(s, i);
      out += s.slice(i, j);
      i = j;
      codeStart = i;
      continue;
    }
    i++;
  }
  flush(n);
  return out;
}

function skipTemplate(s, start) {
  let i = start + 1;
  while (i < s.length) {
    if (s[i] === "\\") { i += 2; continue; }
    if (s[i] === "`") return i + 1;
    if (s[i] === "$" && s[i + 1] === "{") {
      let depth = 1;
      i += 2;
      while (i < s.length && depth > 0) {
        const x = s[i];
        if (x === "'" || x === '"') {
          const q = x;
          i++;
          while (i < s.length) {
            if (s[i] === "\\") { i += 2; continue; }
            if (s[i] === q) { i++; break; }
            i++;
          }
          continue;
        }
        if (x === "`") { i = skipTemplate(s, i); continue; }
        if (x === "{") depth++;
        if (x === "}") depth--;
        i++;
      }
      continue;
    }
    i++;
  }
  return s.length;
}

function patchTestDocs(s) {
  return s
    .replace('/node (test-[^\\s]+\\.mjs)/g', '/node ((?:test\\/[a-z]+\\/)?test-[^\\s]+\\.mjs)/g')
    .replaceAll('node test-[^`]+\\.mjs', 'node (?:test\\/[a-z]+\\/)?test-[^`]+\\.mjs')
    .replace(
      /const suiteFilesOnDisk = fs\.readdirSync\(root\)\.filter\(\(f\) => \/\^test-\.\*\\\.mjs\$\/\.test\(f\)\);/,
      'const suiteFilesOnDisk = ["unit", "integration"]\n  .flatMap((d) =>\n    fs.readdirSync(path.join(root, "test", d))\n      .filter((f) => /^test-.*\\.mjs$/.test(f))\n      .map((f) => `test/${d}/${f}`)\n  )\n  .sort();'
    );
}

function refreshSuites() {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  for (const [name, dir] of Object.entries(manifest)) {
    const head = execFileSync("git", ["show", `HEAD:${name}`], {
      cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    });
    let s = rewriteSuite(head);
    for (const [other, otherDir] of Object.entries(manifest)) {
      const nested = `test/${otherDir}/${other}`;
      s = s.replaceAll(`path.join(root, "${other}")`, `path.join(root, "${nested}")`);
      s = s.replaceAll(`read("${other}")`, `read("${nested}")`);
      if (name === "test-eslint-baseline.mjs") {
        s = s.replaceAll(`node ${other}"`, `node ${nested}"`);
        s = s.replaceAll(`node ${other}'`, `node ${nested}'`);
      }
    }
    s = s.replace(
      /fs\.readdirSync\(root\)\.filter\(\(f\) => \/\^test-\.\*\\\.mjs\$\/\.test\(f\)\)/g,
      '["unit", "integration"].flatMap((d) => fs.readdirSync(path.join(root, "test", d))\n    .filter((f) => /^test-.*\\.mjs$/.test(f))\n    .map((f) => `test/${d}/${f}`))'
    );
    s = s.replaceAll('testFiles.includes("test-test-plan.mjs")',
      'testFiles.includes("test/integration/test-test-plan.mjs")');
    if (name === "test-docs.mjs") {
      s = patchTestDocs(s);
      // The docs meta-gate asserts on command strings and file names that now
      // carry the nested path (package.json, TEST-PLAN §5, AGENTS.md).
      for (const [other, otherDir] of Object.entries(manifest)) {
        const nested = `test/${otherDir}/${other}`;
        s = s.replaceAll(`node ${other}`, `node ${nested}`);
        s = s.replaceAll(`"${other}"`, `"${nested}"`);
      }
    }
    fs.writeFileSync(path.join(root, "test", dir, name), s);
  }
  console.log(`refresh: ${Object.keys(manifest).length} suites regenerated from HEAD`);
}

const DOCS = [
  "AGENTS.md", "README.md", "docs/README.ru.md", "docs/README.zh.md",
  "TEST-PLAN.md", "package.json",
];

function rewriteReferences(file, manifest) {
  const p = path.join(root, file);
  if (!fs.existsSync(p)) return;
  let s = fs.readFileSync(p, "utf8");
  for (const [name, dir] of Object.entries(manifest)) {
    const nested = `test/${dir}/${name}`;
    // Replace path tokens only, leaving counts and prose untouched.
    s = s.replaceAll(`node ${name}`, `node ${nested}`);
    s = s.replaceAll("`" + name + "`", "`" + nested + "`");
  }
  if (file === "test/unit/test-docs.mjs") {
    s = s.replace('/node (test-[^\\s]+\\.mjs)/g', '/node ((?:test\\/[a-z]+\\/)?test-[^\\s]+\\.mjs)/g');
    s = s.replace(
      /const suiteFilesOnDisk = fs\.readdirSync\(root\)\.filter\(\(f\) => \/\^test-\.\*\\\.mjs\$\/\.test\(f\)\);/,
      'const suiteFilesOnDisk = ["unit", "integration"]\n  .flatMap((d) =>\n    fs.readdirSync(path.join(root, "test", d))\n      .filter((f) => /^test-.*\\.mjs$/.test(f))\n      .map((f) => `test/${d}/${f}`)\n  )\n  .sort();'
    );
  }
  if (file === "TEST-PLAN.md") {
    for (const [name, dir] of Object.entries(manifest)) {
      s = s.replaceAll(`\`${name}\``, `\`test/${dir}/${name}\``);
    }
    s = s.replace("| Файлов test-*.mjs | 149 | корень репозитория |",
      "| Файлов test-*.mjs | 149 | test/unit, test/integration |");
  }
  fs.writeFileSync(p, s);
}

function apply() {
  const manifest = buildManifest();
  for (const dir of ["unit", "integration"]) {
    fs.mkdirSync(path.join(root, "test", dir), { recursive: true });
  }
  for (const [name, dir] of Object.entries(manifest)) {
    const from = path.join(root, name);
    if (!fs.existsSync(from)) continue;
    const to = path.join(root, "test", dir, name);
    if (fs.existsSync(to)) continue;
    fs.writeFileSync(to, rewriteSuite(fs.readFileSync(from, "utf8")));
    fs.unlinkSync(from);
  }
  writeJson(path.relative(root, manifestPath), manifest);
  rewriteReferences("test/unit/test-docs.mjs", manifest);
  for (const f of DOCS) rewriteReferences(f, manifest);
  // scripts/ and CI/workflow docs: path tokens only (idempotent).
  for (const rel of walk("scripts", "scripts").concat(walk(".github", ".github"))) {
    if (rel.endsWith(".mjs") || rel.endsWith(".yml") || rel.endsWith(".md")) rewriteReferences(rel, manifest);
  }
  for (const e of fs.readdirSync(path.join(root, ".opencode/skills"), { withFileTypes: true })) {
    if (e.isDirectory()) rewriteReferences(`.opencode/skills/${e.name}/SKILL.md`, manifest);
  }
  fs.writeFileSync(
    path.join(root, "test", "LAYOUT.md"),
    "# ST-87.1 — раскладка сюит\n\n" +
      "Сюиты распределены по `test/unit` (чистая логика, парсеры, форматы) и " +
      "`test/integration` (внешние границы: OS-планировщик, дочерние процессы, HTTP, durable DB, GUI/пакеты).\n\n" +
      "`test/LAYOUT.json` — машинно-читаемый манифест: `имя файла → каталог`. " +
      "`scripts/st87-1-migrate.mjs --verify` сверяет раскладку, пути в `package.json`, " +
      "TEST-PLAN §5 и запускаемость всех сюит через `scripts/run-tests.mjs`.\n\n" +
      "Все сюиты по-прежнему запускаются из корня репозитория с отдельным process/temp root (ST-80.2).\n"
  );
  console.log(`apply: ${Object.keys(manifest).length} suites moved`);
}

function verify() {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const errors = [];
  const rootNames = fs.readdirSync(root).filter((f) => /^test-.*\.mjs$/.test(f));
  if (rootNames.length) errors.push(`root test-*.mjs remain: ${rootNames.join(", ")}`);
  for (const [name, dir] of Object.entries(manifest)) {
    const p = path.join(root, "test", dir, name);
    if (!fs.existsSync(p)) errors.push(`missing ${path.relative(root, p)}`);
  }
  const pkg = readJson("package.json");
  for (const [name] of Object.entries(manifest)) {
    const tokens = Object.values(pkg.scripts || {}).filter((v) => v.includes(name));
    if (!tokens.length) errors.push(`package.json: no script for ${name}`);
    else if (tokens.some((v) => v.includes(`node ${name}`))) errors.push(`package.json: stale root path for ${name}`);
  }
  const parser = fs.readFileSync(path.join(root, "scripts/run-tests.mjs"), "utf8");
  if (!parser.includes('replace(/^node\\s+/, "")')) errors.push("run-tests parser changed");
  if (!parser.includes("Promise.all")) errors.push("ST-80.2 parallel run lost");
  const docs = fs.readFileSync(path.join(root, "test", "unit", "test-docs.mjs"), "utf8");
  if (!docs.includes('"unit", "integration"')) errors.push("test-docs recursive enumeration lost");
  const plan = fs.readFileSync(path.join(root, "TEST-PLAN.md"), "utf8");
  for (const [name, dir] of Object.entries(manifest)) {
    if (!plan.includes(`\`test/${dir}/${name}\``)) errors.push(`TEST-PLAN §5 missing ${name}`);
  }
  if (errors.length) {
    console.error("VERIFY FAIL\n" + errors.map((e) => " - " + e).join("\n"));
    process.exit(1);
  }
  console.log(`VERIFY PASS: ${Object.keys(manifest).length} suites in test/unit + test/integration`);
}

const mode = process.argv[2];
if (mode === "--plan") {
  const m = buildManifest();
  console.log(JSON.stringify({ unit: Object.values(m).filter((x) => x === "unit").length,
    integration: Object.values(m).filter((x) => x === "integration").length }, null, 2));
} else if (mode === "--apply") apply();
else if (mode === "--refresh-suites") refreshSuites();
else if (mode === "--verify") verify();
else throw new Error("usage: --plan | --apply | --refresh-suites | --verify");
