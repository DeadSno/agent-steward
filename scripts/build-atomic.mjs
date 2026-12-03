/**
 * ST-125.3: атомарная сборка `dist/`.
 *
 * Почему не просто `tsc`: при `incremental: true` и актуальном `.tsbuildinfo`
 * TypeScript возвращает 0, не переэмитя файлы. Если `dist/` уже был испорчен
 * или устарел, зелёная сборка это не замечает. Здесь tsc всегда собирает в
 * отдельный staging-каталог с `--incremental false`, после чего `dist/`
 * подменяется целиком (или синхронизируется, если это junction/каталог занят
 * запущенным плагином).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DIST_STAMP_FILE,
  collectDistFiles,
  computeSourceHash,
  writeDistStamp,
} from "./dist-manifest.mjs";

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  let root = process.cwd();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--root") {
      const value = argv[index + 1];
      if (!value) throw new Error("--root требует путь к каталогу");
      root = path.resolve(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--root=")) {
      root = path.resolve(arg.slice("--root=".length));
      continue;
    }
    throw new Error(`неизвестный аргумент: ${arg}`);
  }
  return { root };
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isRetryable(error) {
  return ["EPERM", "EACCES", "EBUSY"].includes(error?.code);
}

function renameWithRetry(from, to) {
  let lastError;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!isRetryable(error)) throw error;
      sleepSync(100);
    }
  }
  throw lastError;
}

function copyFileWithRetry(from, to) {
  let lastError;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!isRetryable(error)) throw error;
      sleepSync(100);
    }
  }
  throw lastError;
}

function removeWithRetry(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    return true;
  } catch (error) {
    console.warn(
      `ST-125.3: не удалось удалить ${target}: ${error instanceof Error ? error.message : String(error)}`
    );
    return false;
  }
}

function removeEmptyDirectories(directory) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const child = path.join(directory, entry.name);
    removeEmptyDirectories(child);
    if (fs.readdirSync(child).length === 0) fs.rmdirSync(child);
  }
}

function syncDirectory(source, destination, rollbackDirectory) {
  const sourceFiles = collectDistFiles(source);
  const destinationFiles = collectDistFiles(destination);
  const changed = [];
  const added = [];
  const removed = [];
  fs.mkdirSync(rollbackDirectory, { recursive: true });

  try {
    for (const relative of Object.keys(sourceFiles)) {
      const target = path.join(destination, relative);
      if (!(relative in destinationFiles)) {
        copyFileWithRetry(path.join(source, relative), target);
        added.push(relative);
      } else if (destinationFiles[relative] !== sourceFiles[relative]) {
        copyFileWithRetry(target, path.join(rollbackDirectory, "files", relative));
        copyFileWithRetry(path.join(source, relative), target);
        changed.push(relative);
      }
    }
    for (const relative of Object.keys(destinationFiles)) {
      if (relative in sourceFiles) continue;
      const target = path.join(destination, relative);
      copyFileWithRetry(target, path.join(rollbackDirectory, "removed", relative));
      fs.rmSync(target, { force: true, maxRetries: 20, retryDelay: 100 });
      removed.push(relative);
    }
    removeEmptyDirectories(destination);
    removeWithRetry(rollbackDirectory);
  } catch (error) {
    for (const relative of added) {
      fs.rmSync(path.join(destination, relative), { force: true });
    }
    for (const relative of [...changed, ...removed]) {
      const kind = changed.includes(relative) ? "files" : "removed";
      const backup = path.join(rollbackDirectory, kind, relative);
      if (fs.existsSync(backup)) copyFileWithRetry(backup, path.join(destination, relative));
    }
    removeWithRetry(rollbackDirectory);
    throw error;
  }
}

function linkTarget(link) {
  const value = fs.readlinkSync(link);
  return path.resolve(path.dirname(link), value);
}

function installStaging(staging, distDirectory, backupDirectory, rollbackDirectory) {
  let distStat;
  try {
    distStat = fs.lstatSync(distDirectory);
  } catch {
    distStat = null;
  }

  if (distStat?.isSymbolicLink()) {
    const target = linkTarget(distDirectory);
    if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
    if (!fs.statSync(target).isDirectory()) {
      throw new Error(`dist — symlink не на каталог: ${target}`);
    }
    syncDirectory(staging, target, rollbackDirectory);
    return "junction";
  }

  if (distStat?.isDirectory()) {
    try {
      renameWithRetry(distDirectory, backupDirectory);
    } catch (error) {
      if (!isRetryable(error)) throw error;
      // Windows не даёт переименовать каталог, который держит запущенный
      // плагин/наблюдатель. Файлы при этом заменить можно, поэтому делаем
      // полную синхронизацию с резервной копией для отката.
      syncDirectory(staging, distDirectory, rollbackDirectory);
      return "sync";
    }
    try {
      renameWithRetry(staging, distDirectory);
    } catch (error) {
      renameWithRetry(backupDirectory, distDirectory);
      throw error;
    }
    removeWithRetry(backupDirectory);
    return "replace";
  }

  if (distStat) {
    throw new Error(`dist существует, но это не каталог: ${distDirectory}`);
  }
  renameWithRetry(staging, distDirectory);
  return "create";
}

function main() {
  const { root } = parseArgs(process.argv.slice(2));
  const distDirectory = path.join(root, "dist");
  const unique = `${process.pid}-${Date.now()}`;
  const staging = path.join(root, `.dist-staging-${unique}`);
  const backup = path.join(root, `.dist-old-${unique}`);
  const rollback = path.join(root, `.dist-rollback-${unique}`);

  if (!fs.existsSync(path.join(root, "tsconfig.json"))) {
    throw new Error(`нет tsconfig.json в ${root}`);
  }
  const tsc = path.join(scriptRoot, "node_modules/typescript/bin/tsc");
  if (!fs.existsSync(tsc)) {
    throw new Error(`не найден TypeScript: ${tsc} (нужен npm install)`);
  }

  const sourceHash = computeSourceHash(root);
  fs.mkdirSync(staging);

  try {
    const result = spawnSync(
      process.execPath,
      [
        tsc,
        "--project",
        path.join(root, "tsconfig.json"),
        "--incremental",
        "false",
        "--outDir",
        staging,
      ],
      { cwd: root, stdio: "inherit", env: process.env }
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`tsc завершился с кодом ${result.status ?? "unknown"}`);
    }

    const stagedFiles = collectDistFiles(staging);
    if (Object.keys(stagedFiles).length === 0) {
      throw new Error("tsc не создал ни одного файла в staging");
    }
    if (fs.existsSync(path.join(root, "src/index.ts")) && !fs.existsSync(path.join(staging, "index.js"))) {
      throw new Error("tsc не создал staging/index.js");
    }

    const mode = installStaging(staging, distDirectory, backup, rollback);
    if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
    fs.rmSync(path.join(root, ".tsbuildinfo"), { force: true });
    writeDistStamp(root, sourceHash);

    // stdout должен оставаться машинно-читаемым: `npm pack --json` запускает
    // prepare → этот скрипт и парсит весь stdout как JSON.
    console.error(
      `ST-125.3: dist собран атомарно (${mode}, ${Object.keys(stagedFiles).length} файлов), ${DIST_STAMP_FILE} записан`
    );
  } finally {
    removeWithRetry(staging);
    removeWithRetry(rollback);
  }
}

try {
  main();
} catch (error) {
  console.error(`ST-125.3: сборка отменена: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
