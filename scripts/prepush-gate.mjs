// Ручной инструмент (CR-7): не подключён в package.json scripts/CI, запуск только вручную.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * ST-63.14: локальный гейт перед push. `origin/dev` однажды получил коммит с
 * `TS18004` в `emitEventCore`, потому что гейт сборки был только в CI — локальный
 * push такого коммита никто не останавливал. Хук `pre-push` вызывает этот скрипт;
 * при ненулевом `npm run build` push отклоняется с внятным сообщением.
 */
export const PREPUSH_BUILD_COMMAND = "npm run build";

/** Чистое решение по коду сборки: 0 → push разрешён, всё остальное → отклонён. */
export function decidePrePushGate(buildExitCode) {
  const code = Number.isFinite(buildExitCode) ? Number(buildExitCode) : 1;
  const allowed = code === 0;
  return {
    allowed,
    code: allowed ? 0 : 1,
    message: allowed
      ? `ST-63.14: ${PREPUSH_BUILD_COMMAND} пройден, push разрешён.`
      : `ST-63.14: ${PREPUSH_BUILD_COMMAND} завершился с кодом ${code} — push отклонён.`,
  };
}

function defaultRunBuild() {
  // На Windows npm — это npm.cmd, а spawn с оболочкой и аргументами печатает
  // DEP0190. cmd.exe запускается напрямую, поэтому предупреждения нет и
  // команда передаётся одной строкой без неэкранированного массива argv.
  const result =
    process.platform === "win32"
      ? spawnSync("cmd", ["/d", "/c", PREPUSH_BUILD_COMMAND], { stdio: "inherit" })
      : spawnSync("npm", ["run", "build"], { stdio: "inherit" });
  return result.status ?? 1;
}

/** Выполняет сборку через переданную функцию (в тестах — заглушку) и решает. */
export function runPrePushGate(runBuild = defaultRunBuild) {
  const raw = runBuild();
  const code = typeof raw === "number" ? raw : raw?.status ?? 1;
  const decision = decidePrePushGate(code);
  if (decision.allowed) {
    console.log(decision.message);
  } else {
    console.error(decision.message);
  }
  return decision;
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  process.exitCode = runPrePushGate().code;
}
