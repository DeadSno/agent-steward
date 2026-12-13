// Ручной инструмент (CR-7): не подключён в package.json scripts/CI, запуск только вручную.
/**
 * ST-125.3: манифест свежести `dist/`.
 *
 * `tsc` с `incremental: true` может вернуть 0 и не переэмитить файлы, если
 * `.tsbuildinfo` считает проект актуальным. `dist/` при этом остаётся старым
 * (и он gitignored), поэтому зелёный `npm run build` не доказывает свежесть.
 *
 * Здесь хранится отпечаток входов (src + tsconfig) и хэши всех выходов.
 * Атомарная сборка пишет `.dist-stamp.json`, а preflight проверяет, что
 * источники не менялись и `dist/` побайтово совпадает с собранным состоянием.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DIST_STAMP_FILE = ".dist-stamp.json";
export const DIST_STAMP_VERSION = 1;

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".json"]);
const EXCLUDED_SOURCE_FILES = new Set(["src/tui.tsx", "src/tui-v1.tsx", "src/gui.tsx"]);
const OS_JUNK_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function sha256File(file) {
  return sha256Buffer(fs.readFileSync(file));
}

function walkFiles(directory, visit) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walkFiles(absolute, visit);
    } else if (entry.isFile()) {
      visit(absolute);
    }
  }
}

export function listSourceFiles(root) {
  const files = [];
  walkFiles(path.join(root, "src"), (absolute) => {
    const relative = toPosix(path.relative(root, absolute));
    if (EXCLUDED_SOURCE_FILES.has(relative)) return;
    if (!SOURCE_EXTENSIONS.has(path.extname(absolute))) return;
    files.push(relative);
  });
  return files.sort();
}

export function computeSourceHash(root) {
  const hash = createHash("sha256");
  hash.update(`agent-steward-dist-source-v${DIST_STAMP_VERSION}\n`);
  const tsconfigPath = path.join(root, "tsconfig.json");
  hash.update(`tsconfig.json\0${sha256File(tsconfigPath)}\n`);
  for (const relative of listSourceFiles(root)) {
    hash.update(`${relative}\0${sha256File(path.join(root, relative))}\n`);
  }
  return hash.digest("hex");
}

export function collectDistFiles(distDirectory) {
  const outputs = {};
  walkFiles(distDirectory, (absolute) => {
    if (OS_JUNK_FILES.has(path.basename(absolute))) return;
    const relative = toPosix(path.relative(distDirectory, absolute));
    outputs[relative] = sha256File(absolute);
  });
  return outputs;
}

function readTypeScriptVersion(root) {
  const packageFile = path.join(root, "node_modules/typescript/package.json");
  if (!fs.existsSync(packageFile)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(packageFile, "utf8"));
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

export function writeDistStamp(root, sourceHash = computeSourceHash(root)) {
  const stamp = {
    stampVersion: DIST_STAMP_VERSION,
    builtAt: new Date().toISOString(),
    sourceHash,
    outputs: collectDistFiles(path.join(root, "dist")),
  };
  const typescript = readTypeScriptVersion(root);
  if (typescript) stamp.typescript = typescript;
  fs.writeFileSync(
    path.join(root, DIST_STAMP_FILE),
    `${JSON.stringify(stamp, null, 2)}\n`,
    "utf8"
  );
  return stamp;
}

export function readDistStamp(root) {
  const stampFile = path.join(root, DIST_STAMP_FILE);
  if (!fs.existsSync(stampFile)) return null;
  return JSON.parse(fs.readFileSync(stampFile, "utf8"));
}

export function verifyDistFreshness(root) {
  const errors = [];
  let stamp;
  try {
    stamp = readDistStamp(root);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      errors: [`${DIST_STAMP_FILE}: не читается (${reason}) — запустите npm run build`],
      stamp: null,
    };
  }
  if (!stamp) {
    return {
      ok: false,
      errors: [`нет ${DIST_STAMP_FILE} — запустите npm run build`],
      stamp: null,
    };
  }
  if (stamp.stampVersion !== DIST_STAMP_VERSION) {
    errors.push(
      `${DIST_STAMP_FILE}: версия ${String(stamp.stampVersion)} вместо ${DIST_STAMP_VERSION} — запустите npm run build`
    );
  }

  let actualSourceHash;
  try {
    actualSourceHash = computeSourceHash(root);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    errors.push(`не удалось прочитать исходники: ${reason}`);
  }
  if (typeof stamp.sourceHash !== "string") {
    errors.push(`${DIST_STAMP_FILE}: нет sourceHash — запустите npm run build`);
  } else if (actualSourceHash && actualSourceHash !== stamp.sourceHash) {
    errors.push("исходники изменились после сборки — запустите npm run build");
  }

  const expected =
    stamp.outputs && typeof stamp.outputs === "object" && !Array.isArray(stamp.outputs)
      ? stamp.outputs
      : null;
  if (!expected) {
    errors.push(`${DIST_STAMP_FILE}: нет карты outputs — запустите npm run build`);
    return { ok: false, errors, stamp };
  }

  const actual = collectDistFiles(path.join(root, "dist"));
  for (const [relative, expectedHash] of Object.entries(expected)) {
    if (typeof expectedHash !== "string") {
      errors.push(`dist/${relative}: некорректный хэш в манифесте`);
    } else if (!(relative in actual)) {
      errors.push(`dist/${relative}: отсутствует — запустите npm run build`);
    } else if (actual[relative] !== expectedHash) {
      errors.push(`dist/${relative}: изменён после сборки — запустите npm run build`);
    }
  }
  for (const relative of Object.keys(actual)) {
    if (!(relative in expected)) {
      errors.push(`dist/${relative}: лишний файл — запустите npm run build`);
    }
  }

  return { ok: errors.length === 0, errors, stamp };
}
