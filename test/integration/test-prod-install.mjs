// Регрессия упаковки и установки одной командой (ST-52).
// Воспроизводим установку пакета как у пользователя OpenCode — только
// production-зависимости, без devDependencies репозитория, с --engine-strict.
// Дополнительно проверяем план установки, идемпотентную правку opencode.jsonc
// и CLI `install --dry-run`, который не должен делать сети и записи.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let failed = 0;

function check(name, ok, detail = "") {
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failed += 1;
}

const npm = (args, cwd, env = process.env) =>
  execFileSync("npm", args, {
    cwd,
    env,
    encoding: "utf8",
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });

function runNode(script, args, cwd) {
  try {
    return {
      status: 0,
      stdout: execFileSync(process.execPath, [script, ...args], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
      stderr: "",
    };
  } catch (error) {
    return {
      status: error.status ?? 1,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
    };
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-prod-"));
try {
  // Собираем реальный тарбол (без скриптов — dist уже собран npm run build).
  npm(["pack", "--ignore-scripts", "--pack-destination", tmp], root);
  const tarball = fs
    .readdirSync(tmp)
    .find((name) => name.startsWith("agent-steward-") && name.endsWith(".tgz"));
  check("тарбол agent-steward создан", Boolean(tarball), tarball || "");
  if (!tarball) throw new Error("npm pack не создал тарбол");

  // Чистая установка: только prod-зависимости и жёсткая проверка engines.
  npm(
    [
      "install",
      "--engine-strict",
      "--omit=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--prefer-offline",
      path.join(tmp, tarball),
    ],
    tmp,
    { ...process.env, npm_config_engine_strict: "true" },
  );

  const installed = path.join(tmp, "node_modules", "agent-steward");
  const entry = path.join(installed, "dist", "index.js");
  check("установленный dist/index.js существует", fs.existsSync(entry));

  const source = fs.readFileSync(entry, "utf8");
  check(
    "точка входа не импортирует @opencode-ai/plugin",
    !source.includes('from "@opencode-ai/plugin"'),
  );
  check(
    "v1-пакет отсутствует в prod-дереве",
    !fs.existsSync(path.join(tmp, "node_modules", "@opencode-ai", "plugin")),
  );

  // ST-52: манифест должен объявлять нижнюю границу Node и CLI-бинарник.
  const pkg = JSON.parse(fs.readFileSync(path.join(installed, "package.json"), "utf8"));
  check("engines.node требует 22.22+ (CUT-2/ST-142.2)", pkg.engines?.node === ">=22.22.0", pkg.engines?.node);
  check("bin agent-steward указывает на CLI", pkg.bin?.["agent-steward"] === "dist/cli.js");

  // Импорт точки входа — именно тут раньше падал ERR_MODULE_NOT_FOUND.
  let module = null;
  let importError = null;
  try {
    module = await import(pathToFileURL(entry).href);
  } catch (error) {
    importError = error;
  }
  check(
    "импорт agent-steward без devDependencies",
    !importError,
    importError ? String(importError && importError.message) : "",
  );
  if (module) {
    const plugin = module.default ?? {};
    check("dual-export: V2 setup на месте", typeof plugin.setup === "function");
    check("dual-export: V1 server на месте", typeof plugin.server === "function");
  }

  // ST-52: модуль одной командой должен попадать в тарбол и работать без dev-зависимостей.
  const oneCommandPath = path.join(installed, "dist", "install-one-command.js");
  check("dist/install-one-command.js упакован", fs.existsSync(oneCommandPath));
  const one = await import(pathToFileURL(oneCommandPath).href);
  check(
    "экспорты модуля одной команды на месте",
    ["buildInstallPlan", "applyConfigEntry", "detectOpenCodeLine", "renderOneCommandInstall"].every(
      (name) => typeof one[name] === "function",
    ),
  );
  check("MIN_NODE_VERSION = 22.22.0 (ST-142.2)", one.MIN_NODE_VERSION === "22.22.0");

  const plan = one.buildInstallPlan({
    nodeVersion: "v22.22.0",
    opencodeLine: "v2",
    cwd: tmp,
  });
  check("план V2: ok", plan.ok === true);
  check(
    "план V2: каноничный вызов npm с --engine-strict",
    JSON.stringify(plan.command) === JSON.stringify(["npm", "install", "--engine-strict", "agent-steward"]),
    plan.displayCommand,
  );
  check("план V2: env npm_config_engine_strict", plan.env.npm_config_engine_strict === "true");
  check("план V2: ключ plugins", plan.configKey === "plugins");
  check(
    "одна команда для README",
    one.renderOneCommandInstall() === "npx -y agent-steward@latest install",
  );

  const planV1 = one.buildInstallPlan({ nodeVersion: "22.22.0", opencodeLine: "v1", cwd: tmp });
  check("план V1: ключ plugin", planV1.ok && planV1.configKey === "plugin");
  const planOld = one.buildInstallPlan({ nodeVersion: "22.21.0", cwd: tmp });
  check(
    "план отказывает Node 22.21.0 до обращения к npm",
    planOld.ok === false && /22\.22\.0/.test(planOld.reason ?? ""),
    planOld.reason ?? "",
  );
  check(
    "граница версии (ST-142.2): 22.21.9 — нет, 22.22.1 — да, 24.21.0/26.4.0 — да",
    !one.isNodeSupported("22.21.9") &&
      one.isNodeSupported("22.22.1") &&
      one.isNodeSupported("24.21.0") &&
      one.isNodeSupported("26.4.0"),
  );
  check(
    "определение линии по версии и по конфигу",
    one.detectOpenCodeLine("2.2.7") === "v2" &&
      one.detectOpenCodeLine("v1.19.5") === "v1" &&
      one.detectOpenCodeLine('{ "plugin": ["agent-steward"] }') === "v1",
  );

  const jsonc = `{\n  // пользовательский комментарий\n  "$schema": "https://opencode.ai/config.json",\n  "plugin": ["other"]\n}\n`;
  const patched = one.applyConfigEntry(jsonc, "plugins");
  check(
    "правка конфига: ключ другой линии заменён, комментарий сохранён",
    patched.includes('"plugins": ["other", "agent-steward"]') &&
      !patched.includes('"plugin"') &&
      patched.includes("// пользовательский комментарий"),
  );
  check("правка конфига идемпотентна", one.applyConfigEntry(patched, "plugins") === patched);

  const withComment = `{\n  "plugins": [\n    "other" // примечание\n  ]\n}\n`;
  const patchedComment = one.applyConfigEntry(withComment, "plugins");
  check(
    "пакет не попадает в строковый комментарий массива",
    patchedComment.includes('"agent-steward"') &&
      patchedComment.includes('"other", // примечание\n    "agent-steward"'),
    JSON.stringify(patchedComment),
  );
  check("идемпотентность с комментарием", one.applyConfigEntry(patchedComment, "plugins") === patchedComment);

  const absent = `{\n  // комментарий\n  "$schema": "https://opencode.ai/config.json"\n}\n`;
  const added = one.applyConfigEntry(absent, "plugin");
  check(
    "новый ключ добавлен в объект без потери комментария",
    added.includes('"plugin": ["agent-steward"]') && added.includes("// комментарий"),
  );

  const nested = `{\n  "theme": {\n    "mode": "dark"\n  },\n  "$schema": "https://opencode.ai/config.json"\n}\n`;
  const nestedAdded = one.applyConfigEntry(nested, "plugins");
  check(
    "новый ключ добавлен в верхний объект при вложенных",
    nestedAdded.includes('"plugins": ["agent-steward"]') &&
      nestedAdded.includes('"theme": {') &&
      nestedAdded.indexOf('"plugins"') < nestedAdded.indexOf('"theme"') &&
      nestedAdded.trimEnd().endsWith("}"),
    JSON.stringify(nestedAdded),
  );

  // CLI: help перечисляет команду, неверный --line даёт exit 2.
  const localCli = path.join(root, "dist", "cli.js");
  const help = runNode(localCli, ["install", "--help"], root);
  check("CLI: install --help показывает команду", help.status === 0 && help.stdout.includes("agent-steward install"));
  const badLine = runNode(localCli, ["install", "--line", "9", "--dry-run"], root);
  check("CLI: неверный --line → exit 2", badLine.status === 2, `exit ${badLine.status}`);

  // ST-114.3: npm в install запускается async spawn (не spawnSync), иначе
  // event loop CLI блокировался на всё время установки.
  const cliSource = fs.readFileSync(path.join(root, "src", "cli.ts"), "utf8");
  check(
    "ST-114.3: cli.ts без spawnSync, install переведён на async spawn",
    !cliSource.includes("spawnSync(") &&
      !/^import[^;]*\bspawnSync\b/m.test(cliSource) &&
      cliSource.includes("async function runInstall") &&
      cliSource.includes("spawnInherited(plan.command[0]"),
  );

  // Dry-run установленного пакета: не создаёт конфиг, не обращается к npm.
  const configPath = path.join(tmp, "fresh-machine", "opencode.jsonc");
  const dry = runNode(path.join(installed, "dist", "cli.js"), ["install", "--dry-run", "--json", "--config", configPath], tmp);
  check("CLI: install --dry-run --json → exit 0", dry.status === 0, `exit ${dry.status}: ${dry.stderr}`);
  let dryJson = null;
  try {
    dryJson = JSON.parse(dry.stdout);
  } catch {
    dryJson = null;
  }
  check(
    "CLI dry-run: план с --engine-strict и ключом plugins",
    dryJson?.success === true &&
      dryJson?.dryRun === true &&
      dryJson?.ok === true &&
      dryJson?.env?.npm_config_engine_strict === "true" &&
      dryJson?.configKey === "plugins",
    dry.stdout.slice(0, 200),
  );
  check("CLI dry-run: конфиг не создан", !fs.existsSync(configPath));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(`Production install: ${failed ? `${failed} FAIL` : "все проверки пройдены"}`);
process.exit(failed ? 1 : 0);
