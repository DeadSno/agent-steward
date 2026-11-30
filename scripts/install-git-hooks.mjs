import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** ST-63.14: включает локальные гейты репозитория без ручных шагов. */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const gitArgs = ["config", "core.hooksPath", ".githooks"];
// git.exe обычно доступен напрямую; shell:true на Windows только как запасной путь,
// иначе Node печатает DEP0190 и не экранирует аргументы.
let result = spawnSync("git", gitArgs, { cwd: root, stdio: "inherit" });
if (result.error?.code === "ENOENT") {
  result = spawnSync("git", gitArgs, { cwd: root, stdio: "inherit", shell: true });
}
if (result.status !== 0) {
  console.error("ST-63.14: не удалось установить core.hooksPath=.githooks");
  process.exit(1);
}
console.log("ST-63.14: pre-push гейт сборки установлен (core.hooksPath=.githooks).");
