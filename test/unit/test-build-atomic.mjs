// ST-125.3: атомарная сборка и проверка свежести dist.
// Запуск: node test/unit/test-build-atomic.mjs (после npm run build).
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DIST_STAMP_FILE,
  verifyDistFreshness,
} from "../../scripts/dist-manifest.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const buildScript = path.join(root, "scripts/build-atomic.mjs");
let passed = 0;
let failed = 0;

function check(name, condition) {
  if (condition) {
    passed += 1;
    console.log(`OK   ${name}`);
  } else {
    failed += 1;
    console.error(`FAIL ${name}`);
  }
}

function runBuild(fixtureRoot) {
  return spawnSync(process.execPath, [buildScript, "--root", fixtureRoot], {
    cwd: fixtureRoot,
    encoding: "utf8",
    env: process.env,
  });
}

function write(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

const fixture = mkdtempSync(path.join(tmpdir(), "st-1253-build-"));

try {
  write(
    path.join(fixture, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2023",
          module: "Node16",
          moduleResolution: "node16",
          rootDir: "./src",
          outDir: "./dist",
          strict: true,
          skipLibCheck: true,
        },
        include: ["src/**/*"],
      },
      null,
      2
    )}\n`
  );
  write(path.join(fixture, "src/a.ts"), "export const answer: number = 42;\n");

  const first = runBuild(fixture);
  check(
    "первая сборка: exit 0",
    first.status === 0
  );
  check(
    "первая сборка: stdout пуст для npm pack --json",
    first.stdout === "" && first.stderr.includes("ST-125.3: dist собран атомарно")
  );
  check(
    "первая сборка: dist/a.js создан",
    existsSync(path.join(fixture, "dist/a.js"))
  );
  check(
    `первая сборка: ${DIST_STAMP_FILE} создан`,
    existsSync(path.join(fixture, DIST_STAMP_FILE))
  );
  const firstVerify = verifyDistFreshness(fixture);
  check("первая сборка: verifyDistFreshness ok", firstVerify.ok);
  const stamp = JSON.parse(readFileSync(path.join(fixture, DIST_STAMP_FILE), "utf8"));
  check(
    "манифест содержит версию, sourceHash и outputs",
    stamp.stampVersion === 1 &&
      typeof stamp.sourceHash === "string" &&
      stamp.sourceHash.length === 64 &&
      Object.keys(stamp.outputs ?? {}).length === 1 &&
      typeof stamp.outputs["a.js"] === "string"
  );

  writeFileSync(
    path.join(fixture, "dist/a.js"),
    `${readFileSync(path.join(fixture, "dist/a.js"), "utf8")}\n// tampered\n`,
    "utf8"
  );
  const tampered = verifyDistFreshness(fixture);
  check(
    "изменённый dist/a.js: verify падает",
    !tampered.ok && tampered.errors.some((error) => error.includes("dist/a.js"))
  );

  check("повторная сборка после порчи dist: exit 0", runBuild(fixture).status === 0);
  check("повторная сборка после порчи dist: verify ok", verifyDistFreshness(fixture).ok);

  writeFileSync(
    path.join(fixture, "src/a.ts"),
    "export const answer: number = 43;\n",
    "utf8"
  );
  const changedSource = verifyDistFreshness(fixture);
  check(
    "изменённый исходник без сборки: verify падает по sourceHash",
    !changedSource.ok &&
      changedSource.errors.some((error) => error.includes("исходники изменились"))
  );

  check("сборка после изменения исходника: exit 0", runBuild(fixture).status === 0);
  check("сборка после изменения исходника: verify ok", verifyDistFreshness(fixture).ok);

  rmSync(path.join(fixture, "dist/a.js"));
  const missing = verifyDistFreshness(fixture);
  check(
    "удалённый dist/a.js: verify падает",
    !missing.ok && missing.errors.some((error) => error.includes("отсутствует"))
  );

  check("сборка после удаления выхода: exit 0", runBuild(fixture).status === 0);
  writeFileSync(path.join(fixture, "dist/extra.js"), "// extra\n", "utf8");
  const extra = verifyDistFreshness(fixture);
  check(
    "лишний dist/extra.js: verify падает",
    !extra.ok && extra.errors.some((error) => error.includes("лишний файл"))
  );

  check("сборка после лишнего файла: exit 0", runBuild(fixture).status === 0);
  check("сборка после лишнего файла: verify ok", verifyDistFreshness(fixture).ok);

  const distBeforeFailure = readFileSync(path.join(fixture, "dist/a.js"), "utf8");
  const stampBeforeFailure = readFileSync(path.join(fixture, DIST_STAMP_FILE), "utf8");
  write(path.join(fixture, "src/broken.ts"), "const broken = ;\n");
  const broken = runBuild(fixture);
  check(
    "ошибка tsc: сборка возвращает ненулевой код",
    broken.status !== 0
  );
  check(
    "ошибка tsc: старый dist не затёрт",
    readFileSync(path.join(fixture, "dist/a.js"), "utf8") === distBeforeFailure
  );
  check(
    "ошибка tsc: манифест не перезаписан",
    readFileSync(path.join(fixture, DIST_STAMP_FILE), "utf8") === stampBeforeFailure
  );
  rmSync(path.join(fixture, "src/broken.ts"));
  check(
    "после удаления сломанного файла: старый dist снова свежий",
    verifyDistFreshness(fixture).ok
  );

  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  check(
    "package.json: build вызывает атомарный скрипт",
    pkg.scripts?.build === "node scripts/build-atomic.mjs"
  );
  check(
    "package.json: test:build-atomic и команда в npm test",
    pkg.scripts?.["test:build-atomic"] === "node test/unit/test-build-atomic.mjs" &&
      pkg.scripts?.test?.includes("node test/unit/test-build-atomic.mjs")
  );
  const atomicSource = readFileSync(buildScript, "utf8");
  check(
    "build-atomic: tsc без incremental и staging-каталог",
    /"--incremental",\s*"false"/.test(atomicSource) &&
      atomicSource.includes(".dist-staging-") &&
      atomicSource.includes("writeDistStamp(")
  );
  const preflight = readFileSync(path.join(root, "scripts/check-dist-coherence.mjs"), "utf8");
  check(
    "preflight: check-dist-coherence проверяет verifyDistFreshness",
    preflight.includes("verifyDistFreshness(")
  );
  const gitignore = readFileSync(path.join(root, ".gitignore"), "utf8");
  check(
    ".gitignore: staging, backup и манифест игнорируются",
    gitignore.includes(".dist-staging-*") &&
      gitignore.includes(".dist-old-*") &&
      gitignore.includes(DIST_STAMP_FILE)
  );
} finally {
  rmSync(fixture, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

console.log(`ST-125.3 build atomic: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
