/**
 * HYB-3.7: матрица возможностей харнессов и conformance-probe.
 *
 * Машиночитаемая матрица строится ИЗ реестра инвокеров
 * (`HARNESS_VALUES`/`resolveInvoker` в src/invokers/agent-invoker.ts):
 * binary и headless-аргументы выводятся из `buildCommand({env:{}})`,
 * usage/cost — из HARNESS_USAGE_MATRIX (HYB-0.3, источник один), а
 * семантические колонки (worktree/resume/structured/tool-policy) —
 * курируемые строки по верифицированным контрактам инвокеров. Тесты
 * сверяют таблицу с реестром: дрейф реестра ломает матрицу, а не наоборот.
 *
 * Conformance-probe запускает бинарь (`--version`, fallback `-v`) и
 * парсит версию; для `dsh-headless` дополнительно проверяется shape
 * хедлесс-интерфейса (`--headless run --help` содержит «headless»):
 * DeepSeek Harness v0.1 — developer preview с ожидаемыми breaking
 * changes, поэтому любая версия вне пиннинга 0.1.x или потерянный shape
 * честно даёт `known-incompatible` вместо тихого мис-парсинга.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { HARNESS_VALUES, resolveInvoker } from "../invokers/agent-invoker.js";
import { HARNESS_USAGE_MATRIX } from "./hybrid-usage.js";

export const HARNESS_MATRIX_SCHEMA_VERSION = 1;

/** Пиннинг проверяемой версии хедлесс-интерфейса dsh (HYB-3.7): только 0.1.x. */
export const DSH_PINNED_MAJOR_MINOR = "0.1";

/** Маркеры shape хедлесс-интерфейса dsh в выводе `--headless run --help`. */
export const DSH_SHAPE_MARKERS: readonly RegExp[] = [/headless/i];

export type HarnessConformanceVerdict = "compatible" | "known-incompatible" | "unverified" | "missing" | "unprobed";

export interface HarnessCapabilityRow {
  harness: string;
  binary: string;
  headlessArgs: string[];
  worktreeIsolation: string;
  sessionResume: string;
  structuredOutput: string;
  usageTokens: string;
  usageCost: string;
  toolPolicy: string;
  binaryVersion: string | null;
  conformance: HarnessConformanceVerdict;
}

interface HarnessSemantics {
  worktreeIsolation: string;
  sessionResume: string;
  structuredOutput: string;
  toolPolicy: string;
}

/**
 * Курируемые семантические колонки по верифицированным контрактам
 * инвокеров (src/invokers/agent-invoker.ts). Binary/headlessArgs/usage
 * здесь НЕ дублируются — они выводятся из реестра и HYB-0.3.
 */
const HARNESS_SEMANTICS: Record<string, HarnessSemantics> = {
  opencode: {
    worktreeIsolation: "steward worktree (cwd per step)",
    sessionResume: "--session <id> / --continue",
    structuredOutput: "text (no format flag)",
    toolPolicy: "--auto (auto-approve)",
  },
  "dsh-headless": {
    worktreeIsolation: "steward worktree (cwd per step)",
    sessionResume: "--session <id> / --continue",
    structuredOutput: "text (no format flag)",
    toolPolicy: "harness defaults (no policy flag)",
  },
  acp: {
    worktreeIsolation: "steward worktree (cwd per step)",
    sessionResume: "--session <id> / --continue",
    structuredOutput: "ACP stdio protocol",
    toolPolicy: "harness defaults (no policy flag)",
  },
  "cursor-cli": {
    worktreeIsolation: "steward worktree (cwd per step)",
    sessionResume: "--session <id> / --continue",
    structuredOutput: "text (--print)",
    toolPolicy: "harness defaults (no policy flag)",
  },
  "claude-code": {
    worktreeIsolation: "steward worktree (cwd per step)",
    sessionResume: "--resume <id> / --continue",
    structuredOutput: "JSON (one result object)",
    toolPolicy: "--permission-mode bypassPermissions",
  },
  codex: {
    worktreeIsolation: "steward worktree; harness sandbox OFF",
    sessionResume: "resume <id> / resume --last",
    structuredOutput: "JSONL events (--json)",
    toolPolicy: "--dangerously-bypass-approvals-and-sandbox",
  },
  gemini: {
    worktreeIsolation: "steward worktree (cwd per step)",
    sessionResume: "--resume <id> / --resume latest",
    structuredOutput: "JSON (response + stats)",
    toolPolicy: "--approval-mode yolo",
  },
};

const FALLBACK_SEMANTICS: HarnessSemantics = {
  worktreeIsolation: "steward worktree (cwd per step)",
  sessionResume: "harness default",
  structuredOutput: "text",
  toolPolicy: "harness defaults (no policy flag)",
};

/**
 * Binary + headless-префикс из реестра. Инвокеры с override-buildCommand
 * (claude/codex/gemini) могут требовать prompt — тогда пробуем с
 * фиктивным токеном и вырезаем его из аргументов.
 */
function registryBinaryAndArgs(harness: string): { binary: string; headlessArgs: string[] } {
  const invoker = resolveInvoker(harness);
  try {
    const built = invoker.buildCommand({ env: {} });
    return { binary: built.commandPath, headlessArgs: [...built.args] };
  } catch {
    const built = invoker.buildCommand({ env: {}, prompt: "harness-matrix-probe" });
    return {
      binary: built.commandPath,
      headlessArgs: built.args.filter((arg) => arg !== "harness-matrix-probe"),
    };
  }
}

/** Матрица по реестру: порядок HARNESS_VALUES, без проб (binaryVersion=null). */
export function buildHarnessCapabilityMatrix(): HarnessCapabilityRow[] {
  return HARNESS_VALUES.map((harness) => {
    const { binary, headlessArgs } = registryBinaryAndArgs(harness);
    const usage = HARNESS_USAGE_MATRIX.find((row) => row.harness === harness);
    const semantics = HARNESS_SEMANTICS[harness] ?? FALLBACK_SEMANTICS;
    return {
      harness,
      binary,
      headlessArgs,
      worktreeIsolation: semantics.worktreeIsolation,
      sessionResume: semantics.sessionResume,
      structuredOutput: semantics.structuredOutput,
      usageTokens: usage?.tokens ?? "unknown",
      usageCost: usage?.cost ?? "unknown",
      toolPolicy: semantics.toolPolicy,
      binaryVersion: null,
      conformance: "unprobed",
    };
  });
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|");
}

function binaryDisplayName(binary: string): string {
  const parts = binary.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? binary;
}

/** Датированная markdown-таблица матрицы (генерируемая область в COMPATIBILITY.md). */
export function formatHarnessMatrixMarkdown(rows: readonly HarnessCapabilityRow[], dateIso: string): string {
  const lines: string[] = [
    `Generated ${dateIso} from the invoker registry (\`src/core/harness-matrix.ts\`, HYB-3.7) — regenerate with \`node scripts/harness-matrix.mjs\` (add \`--probe\` to refresh binary versions). Binary/headless columns are derived from \`resolveInvoker().buildCommand()\`; usage/cost from \`HARNESS_USAGE_MATRIX\` (HYB-0.3).`,
    "",
    "| Harness | Binary | Headless invocation | Worktree isolation | Session resume | Structured output | Usage tokens / cost (HYB-0.3) | Tool policy | Binary version (probe) |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const row of rows) {
    const versionCell =
      row.binaryVersion !== null
        ? `${row.binaryVersion} (${row.conformance})`
        : row.conformance === "missing"
          ? "missing"
          : "not probed";
    lines.push(
      `| ${row.harness} | ${escapeCell(binaryDisplayName(row.binary))} | \`${escapeCell(row.headlessArgs.join(" "))}\` | ${escapeCell(row.worktreeIsolation)} | ${escapeCell(row.sessionResume)} | ${escapeCell(row.structuredOutput)} | ${row.usageTokens} / ${row.usageCost} | ${escapeCell(row.toolPolicy)} | ${escapeCell(versionCell)} |`,
    );
  }
  return lines.join("\n");
}

// --- Conformance-probe -----------------------------------------------------------

export interface HarnessProbeRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  spawnError?: string;
}

export type HarnessProbeRunner = (file: string, args: string[]) => HarnessProbeRunResult;

/**
 * Резолв бинаря пробы по PATH. Registry даёт голые имена (`claude`),
 * а Node без shell не запускает Windows `.cmd`-шимы (npm-бинарники) —
 * поэтому ищем по PATH включая .exe/.cmd/.bat; `.cmd/.bat` запускаются
 * через cmd.exe (аргументы пробы — константы, поверхности инъекции нет).
 * Путь с разделителями возвращается как есть. Не найден → null (missing).
 */
function resolveProbeBinary(file: string): { file: string; viaCmd: boolean } | null {
  if (/[\\/]/.test(file)) {
    return existsSync(file) ? { file, viaCmd: /\.(cmd|bat)$/i.test(file) } : null;
  }
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    // .exe/.com раньше голого имени: npm кладёт рядом extensionless-шим,
    // который CreateProcess запустить не может (виден existsSync, но spawn — ENOENT).
    for (const candidate of [`${file}.exe`, `${file}.com`, `${file}.cmd`, `${file}.bat`, file]) {
      const full = path.join(dir, candidate);
      if (existsSync(full)) return { file: full, viaCmd: /\.(cmd|bat)$/i.test(candidate) };
    }
  }
  return null;
}

/** Дефолтный раннер пробы: прямой spawn без shell (fail-closed на отсутствующем бинаре). */
export function runHarnessProbeCommand(file: string, args: string[]): HarnessProbeRunResult {
  const resolved = resolveProbeBinary(file);
  if (!resolved) {
    return { exitCode: null, stdout: "", stderr: "", spawnError: `ENOENT: ${file} not found on PATH` };
  }
  const spawned = resolved.viaCmd
    ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", resolved.file, ...args], {
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      })
    : spawnSync(resolved.file, args, { encoding: "utf8", timeout: 15_000, windowsHide: true });
  return {
    exitCode: typeof spawned.status === "number" ? spawned.status : null,
    stdout: spawned.stdout ?? "",
    stderr: spawned.stderr ?? "",
    ...(spawned.error ? { spawnError: spawned.error.message } : {}),
  };
}

/** Первая semver-подобная версия в выводе (`2.1.337`, `0.175.0`, `0.73.0`…). */
export function parseHarnessVersion(output: string): string | null {
  const match = /\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?|\d+\.\d+/.exec(output);
  return match ? match[0] : null;
}

function isPinnedDshVersion(version: string): boolean {
  const [major, minor] = version.split(".");
  const [pinMajor, pinMinor] = DSH_PINNED_MAJOR_MINOR.split(".");
  return major === pinMajor && minor === pinMinor;
}

/**
 * Вердикт conformance: для dsh — только пиннинг 0.1.x + подтверждённый
 * shape; иное у отвечающего бинаря — `known-incompatible` (честный fail
 * вместо тихого мис-парсинга). Прочие харнессы: версия распарсилась →
 * `compatible`, нет → `unverified`.
 */
export function assessHarnessConformance(
  harness: string,
  version: string | null,
  shapeOk: boolean | null,
): HarnessConformanceVerdict {
  if (harness === "dsh-headless") {
    if (version !== null && isPinnedDshVersion(version) && shapeOk === true) return "compatible";
    return "known-incompatible";
  }
  return version !== null ? "compatible" : "unverified";
}

export interface HarnessProbeOptions {
  binary?: string;
  argvPrefix?: readonly string[];
  run?: HarnessProbeRunner;
  env?: Record<string, string | undefined>;
}

export interface HarnessProbeResult {
  harness: string;
  binary: string;
  version: string | null;
  shapeOk: boolean | null;
  verdict: HarnessConformanceVerdict;
}

/**
 * Проба одного харнесса: `--version` (fallback `-v`), для dsh — shape
 * `--headless run --help`. Бинарь не запускается (spawn error) → `missing`.
 * Раннер и бинарь инжектируются: тесты гоняют probe на fake-бинах.
 */
export function probeHarnessConformance(harness: string, options: HarnessProbeOptions = {}): HarnessProbeResult {
  const binary = options.binary ?? registryBinaryAndArgs(harness).binary;
  const prefix = [...(options.argvPrefix ?? [])];
  const run = options.run ?? runHarnessProbeCommand;
  let version: string | null = null;
  let spawnFailed = false;
  for (const versionArg of ["--version", "-v"]) {
    const attempt = run(binary, [...prefix, versionArg]);
    if (attempt.spawnError) {
      spawnFailed = true;
      break;
    }
    version = parseHarnessVersion(`${attempt.stdout}\n${attempt.stderr}`);
    if (version !== null) break;
  }
  if (spawnFailed) {
    return { harness, binary, version: null, shapeOk: null, verdict: "missing" };
  }
  let shapeOk: boolean | null = null;
  if (harness === "dsh-headless") {
    const help = run(binary, [...prefix, "--headless", "run", "--help"]);
    if (help.spawnError) {
      return { harness, binary, version, shapeOk: null, verdict: "missing" };
    }
    const text = `${help.stdout}\n${help.stderr}`;
    shapeOk = DSH_SHAPE_MARKERS.every((marker) => marker.test(text));
  }
  return { harness, binary, version, shapeOk, verdict: assessHarnessConformance(harness, version, shapeOk) };
}

/** Пробы по всем харнессам реестра (порядок HARNESS_VALUES). */
export function probeAllHarnesses(options: HarnessProbeOptions = {}): HarnessProbeResult[] {
  return HARNESS_VALUES.map((harness) => probeHarnessConformance(harness, options));
}

/** Подмешивание результатов проб в строки матрицы (по harness). */
export function applyHarnessProbeResults(
  rows: readonly HarnessCapabilityRow[],
  results: readonly HarnessProbeResult[],
): HarnessCapabilityRow[] {
  const byHarness = new Map(results.map((result) => [result.harness, result]));
  return rows.map((row) => {
    const probe = byHarness.get(row.harness);
    if (!probe) return row;
    return { ...row, binaryVersion: probe.version, conformance: probe.verdict };
  });
}
