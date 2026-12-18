/**
 * ST-ART-1: CLI проверки свежести артефакта после quality gate.
 *
 *   node artifact-freshness-cli.js verify --spec <file> --run-id <id>
 *     --started-at <iso> --cwd <dir> [--ledger <file>] [--period <value>]
 *
 * Код 0 — артефакты свежие; 3 — stale/mismatch (suspicious-pass);
 * 2 — ошибка конфигурации/IO (fail closed).
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ArtifactConfigError,
  formatArtifactReport,
  readArtifactSpecFile,
  verifyArtifacts,
} from "./artifact-freshness.js";

function optionValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0 || index + 1 >= argv.length) return undefined;
  const value = argv[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] !== "verify" && argv[0] !== "check") {
    console.error("artifact-freshness: поддерживаются verify, check");
    return 2;
  }
  const specFile = optionValue(argv, "--spec");
  const runId = optionValue(argv, "--run-id");
  const startedAt = optionValue(argv, "--started-at");
  const cwd = optionValue(argv, "--cwd");
  if (!specFile || !runId || !startedAt || !cwd) {
    console.error("artifact-freshness: нужны --spec, --run-id, --started-at, --cwd");
    return 2;
  }

  try {
    const specs = readArtifactSpecFile(specFile);
    const report = verifyArtifacts({
      specs,
      runId,
      startedAt,
      cwd,
      ledgerFile: optionValue(argv, "--ledger"),
      period: optionValue(argv, "--period"),
    });
    const text = formatArtifactReport(report);
    if (report.ok) {
      console.log(text);
      return 0;
    }
    console.log(text);
    return 3;
  } catch (err) {
    const message = err instanceof ArtifactConfigError ? err.message : String(err);
    console.error(`artifact-freshness: ${message}`);
    return 2;
  }
}

const cliPath = process.argv[1] ? resolve(process.argv[1]) : "";
const modulePath = resolve(fileURLToPath(import.meta.url));
if (cliPath && cliPath === modulePath) {
  process.exitCode = await main();
}
