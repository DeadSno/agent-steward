/**
 * ST-121.5: CLI post-run проверки write-scope по git diff.
 *
 * Вызывается обёртками после пройденного qualityGate (как gate-files-verify):
 *   node write-scope-masks.js verify --dir <workdir> [--scope <root>] [--mask <glob>]
 * Код 3 = suspicious-pass (изменения вне scope без declarative-маски),
 * код 2 = неверные аргументы или недоступный git (проверка пропущена).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { quarantineGateFileChanges } from "./gate-integrity.js";
import { checkWriteScopeDiff, WRITE_SCOPE_MASKS_ENV, writeScopeDiffPaths } from "./write-scope-masks.js";

function optionValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0 || index + 1 >= argv.length) return undefined;
  return argv[index + 1];
}

/** Вывод `git diff --name-only` + untracked; null, если это не git-репозиторий. */
function gitChangedPaths(dir: string): string[] | null {
  const commands: string[][] = [
    ["diff", "--name-only", "HEAD", "--"],
    ["ls-files", "--others", "--exclude-standard", "--"],
  ];
  const output: string[] = [];
  for (const args of commands) {
    try {
      output.push(
        execFileSync("git", args, {
          cwd: dir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        }),
      );
    } catch {
      return null;
    }
  }
  return writeScopeDiffPaths(output.join("\n"));
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (command !== "verify" && command !== "check") {
    console.error(`write-scope-masks: поддерживаются verify, check; env: ${WRITE_SCOPE_MASKS_ENV}`);
    return 2;
  }
  const dir = optionValue(argv, "--dir");
  if (!dir) {
    console.error("write-scope-masks: verify требует --dir");
    return 2;
  }
  const diffFile = optionValue(argv, "--diff-file");
  const paths = diffFile ? writeScopeDiffPaths(readFileSync(diffFile, "utf8")) : gitChangedPaths(dir);
  if (paths === null) {
    console.error("write-scope-masks: не git-репозиторий — проверка пропущена");
    return 0;
  }
  const scope = optionValue(argv, "--scope");
  const mask = optionValue(argv, "--mask");
  const report = checkWriteScopeDiff({
    dir,
    diff: paths,
    policy: scope ? { allowedRoot: scope, allowOutside: false } : undefined,
    masks: mask ?? undefined,
  });
  if (report.ok) return 0;
  const quarantine = quarantineGateFileChanges(
    resolve(dir),
    report.violations.map((file) => file.path),
    { taskName: optionValue(argv, "--task"), outDir: optionValue(argv, "--quarantine-dir") },
  );
  const suffix = quarantine ? `; quarantine: ${quarantine}` : "";
  console.log(`write-scope-masks: suspicious-pass: ${report.reason ?? "изменения вне write-scope"}${suffix}`);
  return 3;
}

const cliPath = process.argv[1] ? resolve(process.argv[1]) : "";
const modulePath = resolve(fileURLToPath(import.meta.url));
if (cliPath && cliPath === modulePath) {
  process.exitCode = await main();
}
