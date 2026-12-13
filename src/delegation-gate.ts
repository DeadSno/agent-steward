/**
 * ST-116.2: machine-readable quality gate для отчёта делегирования.
 *
 * Использование (из каталога задачи/репозитория):
 *   node dist/delegation-gate.js --file reports/delegation-report.txt \
 *     --required-key BASE --expected-token ST101-PROBE --expect TOOLS=34
 *
 * CR-9: `--expect KEY=VALUE` — машинная проверка значений счётных ключей
 * (qualityGate задаёт пересчитанные числа; PASS по форме при неверных
 * значениях больше не проходит).
 *
 * Путь можно не передавать — тогда читается `AGENT_STEWARD_DELEGATION_REPORT`
 * или `delegation-report.txt` в cwd. Exit 0 = отчёт принят, exit 1 = partial.
 */
import { pathToFileURL } from "node:url";
import { DEFAULT_DELEGATION_REPORT_FILE, STRUCTURED_OUTPUT_CONTRACT } from "./delegation-contract.js";
import { delegationGateCommand, verifyDelegationReportArtifact } from "./core/delegation-report.js";

export interface DelegationGateArgv {
  file?: string;
  cwd?: string;
  requiredKeys: string[];
  expectedTokens: string[];
  /** CR-9: ожидаемые значения счётных ключей из `--expect KEY=VALUE`. */
  expectedValues: Record<string, string>;
  help: boolean;
}

export function parseDelegationGateArgv(argv: readonly string[]): DelegationGateArgv {
  const parsed: DelegationGateArgv = {
    requiredKeys: [],
    expectedTokens: [],
    expectedValues: {},
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = (): string => argv[(index += 1)] ?? "";
    if (arg === "--file" || arg === "-f") parsed.file = next();
    else if (arg === "--cwd") parsed.cwd = next();
    else if (arg === "--required-key") parsed.requiredKeys.push(next());
    else if (arg === "--expected-token") parsed.expectedTokens.push(next());
    else if (arg === "--expect") {
      const raw = next();
      const eq = raw.indexOf("=");
      if (eq > 0) parsed.expectedValues[raw.slice(0, eq)] = raw.slice(eq + 1);
      else parsed.expectedValues[raw] = "";
    } else if (arg === "--help" || arg === "-h") parsed.help = true;
  }
  return parsed;
}

function main(): void {
  const args = parseDelegationGateArgv(process.argv.slice(2));
  if (args.help) {
    console.log(`Delegation report gate. Contract: ${STRUCTURED_OUTPUT_CONTRACT}`);
    console.log(
      `Usage: ${delegationGateCommand(args.file ?? DEFAULT_DELEGATION_REPORT_FILE)} [--cwd DIR] [--required-key KEY] [--expected-token TOKEN] [--expect KEY=VALUE]`,
    );
    return;
  }
  const result = verifyDelegationReportArtifact({
    ...(args.file ? { reportPath: args.file } : {}),
    ...(args.cwd ? { cwd: args.cwd } : {}),
    env: process.env,
    requiredKeys: args.requiredKeys,
    expectedTokens: args.expectedTokens,
    ...(Object.keys(args.expectedValues).length > 0 ? { expectedValues: args.expectedValues } : {}),
  });
  console.log(`Delegation report gate: ${result.ok ? "PASS" : "FAIL"} ${result.path}`);
  for (const reason of result.reasons) console.log(`- ${reason}`);
  if (!result.ok) console.log(`Contract: ${STRUCTURED_OUTPUT_CONTRACT}`);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

export { main };
