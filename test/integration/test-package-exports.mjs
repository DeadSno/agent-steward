// P1-13: каждый путь из package.json#exports должен попадать в npm-тарбол.
// Иначе публикация из чистого клона даёт пакет с битым exports
// (require(".../gui-experimental") -> ERR_MODULE_NOT_FOUND).
//
// Проверяются оба пакета: корневой agent-steward и legacy-шим.
// Для корневого GUI-бандла допускается SKIP, если он ещё не собран:
// его генерирует prepublishOnly -> build:gui.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let failed = 0;

function check(name, ok, detail = "") {
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failed += 1;
}

/** Рекурсивно собирает строковые цели exports (без условий/массивов-обёрток). */
function collectExportTargets(value, acc = []) {
  if (typeof value === "string") {
    if (value.startsWith("./")) acc.push(value.slice(2));
    return acc;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectExportTargets(item, acc);
    return acc;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectExportTargets(item, acc);
  }
  return acc;
}

/** Возвращает Set путей, которые npm положит в тарбол. */
function packedFiles(packageDir) {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: packageDir,
    encoding: "utf8",
    // На Windows npm — это npm.cmd; Node 24 не запускает .cmd без shell.
    shell: process.platform === "win32",
  });
  const parsed = JSON.parse(out);
  const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  if (!entry || !Array.isArray(entry.files)) {
    throw new Error(`npm pack не вернул список files для ${packageDir}`);
  }
  return new Set(entry.files.map((file) => String(file.path).replace(/\\/g, "/")));
}

/**
 * QA-D319-2: в свежем worktree `dist/` часто junction/симлинк на основной
 * чек-аут. `npm pack` не упаковывает такие каталоги (QA-PORT-9), поэтому
 * проверку артефактов `dist/` оставляем CI, где dist — обычная папка.
 * Отсутствие dist/ не считается линком (graceful skip).
 */
function isLinkedDist(packageDir) {
  try {
    return fs.lstatSync(path.join(packageDir, "dist")).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Проверяет один пакет: all exports targets присутствуют в тарболе. */
function checkPackage(label, packageDir, { allowUnbuiltGui = false } = {}) {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(packageDir, "package.json"), "utf8"),
  );
  const targets = [...new Set(collectExportTargets(manifest.exports ?? {}))];
  check(`${label}: exports содержит пути`, targets.length > 0, targets.join(", "));

  const linkedDist = isLinkedDist(packageDir);
  if (linkedDist) {
    console.log(
      `SKIP ${label}: dist/ — junction/симлинк, npm pack локально не включает его файлы; проверка артефактов dist/ в CI (QA-D319-2/QA-PORT-9)`,
    );
  }
  const packed = packedFiles(packageDir);
  for (const target of targets) {
    if (linkedDist && target.startsWith("dist/")) continue;
    if (
      allowUnbuiltGui &&
      target === "gui-experimental.cjs" &&
      !fs.existsSync(path.join(packageDir, target))
    ) {
      console.log(
        `SKIP ${label}: ${target} не собран локально (генерируется npm run build:gui при publish)`,
      );
      continue;
    }
    check(`${label}: exports "${target}" есть в тарболе`, packed.has(target));
  }
}

// 1. Legacy-шим: файл должен быть и в git, и в тарболе.
const legacyFile = path.join(root, "legacy", "gui-experimental.cjs");
check("legacy/gui-experimental.cjs существует", fs.existsSync(legacyFile));
const tracked = execFileSync(
  "git",
  ["ls-files", "--", "legacy/gui-experimental.cjs"],
  { cwd: root, encoding: "utf8" },
).trim();
check("legacy/gui-experimental.cjs отслеживается git", tracked.length > 0, tracked);
checkPackage("legacy", path.join(root, "legacy"));

// 2. Корневой пакет: dist и остальные exports должны быть в тарболе.
checkPackage("root", root, { allowUnbuiltGui: true });

// 2a. QA-D319-2: guard на линкованный dist и его graceful-поведение.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "steward-linked-dist-"));
  const realDist = path.join(tmp, "real-dist");
  const plain = path.join(tmp, "plain");
  const link = path.join(tmp, "dist");
  try {
    check("QA-D319-2: отсутствующий dist не считается линком", isLinkedDist(tmp) === false);
    fs.mkdirSync(realDist);
    fs.mkdirSync(path.join(plain, "dist"), { recursive: true });
    check("QA-D319-2: обычная папка dist не считается линком", isLinkedDist(plain) === false);
    try {
      // На Windows junction не требует прав администратора; на POSIX — dir-симлинк.
      fs.symlinkSync(realDist, link, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      console.log(`SKIP QA-D319-2: нет прав на junction/symlink dist (${err.code})`);
    }
    if (fs.existsSync(link)) {
      check("QA-D319-2: junction/symlink dist детектируется guard-ом", isLinkedDist(tmp) === true);
    }
  } finally {
    // Удаляем junction явно: rm -recursive не должен зайти в реальный dist/.
    try { fs.unlinkSync(link); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

// 3. RPC-контракт — публичный экспорт: другие плагины/клиенты импортируют
//    `agent-steward/rpc`, не загружая реализацию плагина.
const rootManifest = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);
check(
  "root: ./rpc экспортируется как публичный контракт",
  Boolean(rootManifest.exports?.["./rpc"]),
);
check(
  "root: ./rpc указывает на dist/rpc.js и dist/rpc.d.ts",
  collectExportTargets(rootManifest.exports?.["./rpc"]).join(",") ===
    "dist/rpc.d.ts,dist/rpc.js",
  collectExportTargets(rootManifest.exports?.["./rpc"]).join(","),
);

// 4. ST-137: npx-shim на Windows (`npx -y agent-steward --version`).
//    npm создаёт шимы только для bin-цели, присутствующей в тарболе, и только
//    если у неё есть shebang; а сама команда `--version` обязана завершаться 0.
{
  const binTarget = rootManifest.bin?.["agent-steward"];
  check("ST-137: package.json#bin.agent-steward объявлен", typeof binTarget === "string" && binTarget.length > 0, String(binTarget));
  const cliPath = path.join(root, String(binTarget ?? "dist/cli.js"));
  const cliExists = fs.existsSync(cliPath);
  check("ST-137: bin-цель dist/cli.js собрана", cliExists, String(binTarget));
  if (cliExists) {
    const firstLine = fs.readFileSync(cliPath, "utf8").split(/\r?\n/, 1)[0];
    check("ST-137: dist/cli.js начинается с shebang", firstLine === "#!/usr/bin/env node", firstLine);
  }
  const linked = isLinkedDist(root);
  if (!linked && typeof binTarget === "string") {
    const packed = packedFiles(root);
    check("ST-137: bin-цель есть в npm-тарболе", packed.has(binTarget.replace(/\\/g, "/")), binTarget);
  } else {
    console.log("SKIP ST-137: linked dist — проверка тарбола остаётся за CI (QA-D319-2)");
  }
  if (cliExists) {
    const run = (args) =>
      spawnSync(process.execPath, [cliPath, ...args], { cwd: root, encoding: "utf8" });
    const versionRun = run(["--version"]);
    check(
      "ST-137: `node dist/cli.js --version` exit 0 и печатает версию пакета",
      versionRun.status === 0 &&
        versionRun.stdout.trim() === `agent-steward ${rootManifest.version}`,
      `status=${versionRun.status} stdout=${JSON.stringify(versionRun.stdout.trim())}`,
    );
    const shortRun = run(["-v"]);
    check("ST-137: `node dist/cli.js -v` exit 0", shortRun.status === 0, `status=${shortRun.status}`);
    const jsonRun = run(["--version", "--json"]);
    let jsonOk = false;
    try {
      const parsed = JSON.parse(jsonRun.stdout);
      jsonOk = jsonRun.status === 0 && parsed?.name === "agent-steward" && parsed?.version === rootManifest.version;
    } catch {}
    check("ST-137: `--version --json` печатает {name,version}", jsonOk, `status=${jsonRun.status}`);
  }
}

process.exit(failed ? 1 : 0);
