/**
 * D16 (IM-15): отладочный режим с подробными логами.
 *
 * Включается флагом CLI `--debug` или переменной `AGENT_STEWARD_DEBUG=1`.
 * Все сообщения идут в stderr, ключи-секреты и Bearer-токены редактируются.
 * Модуль не читает часы и не имеет побочных эффектов при выключенном режиме.
 */

export const DEBUG_ENV = "AGENT_STEWARD_DEBUG";

let forced: boolean | undefined;

function envEnabled(): boolean {
  return (
    typeof process !== "undefined" &&
    typeof process.env === "object" &&
    /^(1|true|yes)$/i.test(String(process.env[DEBUG_ENV] ?? ""))
  );
}

/** Включён ли подробный вывод логов. */
export function isDebugEnabled(): boolean {
  return forced ?? envEnabled();
}

/** Явно задаёт режим (используется CLI и тестами). */
export function setDebugEnabled(value: boolean): void {
  forced = value;
}

/** Убирает `--debug` из argv и сообщает, был ли он задан. */
export function parseDebugArgs(args: readonly string[]): { args: string[]; debug: boolean } {
  const rest: string[] = [];
  let debug = false;
  for (const arg of args) {
    if (arg === "--debug") {
      debug = true;
      continue;
    }
    rest.push(arg);
  }
  return { args: rest, debug };
}

const SECRET_KEY = /(token|secret|password|api[_-]?key|authorization|cookie|credential)/i;
const SECRET_ASSIGNMENT =
  /\b(token|secret|password|api[_-]?key|authorization|cookie|credential)\b(\s*[:=]\s*)(["']?)[^\s"',;}]+/gi;
const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

/** Возвращает безопасный для лога текст: секреты заменены на `<redacted>`. */
export function redactDebug(value: unknown): string {
  const seen = new WeakSet<object>();
  const scrub = (input: unknown): unknown => {
    if (typeof input === "string") {
      return input
        .replace(BEARER, "Bearer <redacted>")
        .replace(SECRET_ASSIGNMENT, (_all, key, sep, quote) => `${key}${sep}${quote}<redacted>`);
    }
    if (Array.isArray(input)) return input.map(scrub);
    if (input && typeof input === "object") {
      if (seen.has(input)) return "<circular>";
      seen.add(input);
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>).map(([key, item]) => [
          key,
          SECRET_KEY.test(key) ? "<redacted>" : scrub(item),
        ]),
      );
    }
    return input;
  };
  const safe = scrub(value);
  return typeof safe === "string" ? safe : JSON.stringify(safe);
}

/** Пишет отладочную строку в stderr; в обычном режиме — no-op. */
export function debugLog(scope: string, message: string, details?: unknown): void {
  if (!isDebugEnabled()) return;
  const suffix = details === undefined ? "" : ` ${redactDebug(details)}`;
  const line = `[debug][${scope}] ${redactDebug(message)}${suffix}`;
  if (typeof process !== "undefined" && typeof process.stderr?.write === "function") {
    process.stderr.write(`${line}\n`);
  } else {
    console.debug(line);
  }
}

/* ------------------------------------------------------------------------- *
 * QW-6 / DX-1.1: детерминированные отладочные хелперы поверх debug-режима.
 * Ничего не читают из сети/часов, секреты маскируются, ввод/вывод REPL
 * инъектируется вызывающим.
 * ------------------------------------------------------------------------- */

export interface DebugPhaseTiming {
  name: string;
  durationMs: number;
  share: number;
  tier?: string;
}

export interface DebugTrace {
  phases: DebugPhaseTiming[];
  totalMs: number;
  slowestPhase: string | null;
  tierExplanation: string;
}

export interface DebugPhaseInput {
  name: string;
  durationMs: number;
  tier?: string;
}

/** DX-1.1: сводка таймингов фаз + объяснение выбранного tier. */
export function generateDebugTrace(
  phases: readonly DebugPhaseInput[],
  options: { tier?: string; tierReason?: string } = {},
): DebugTrace {
  const clean = phases
    .map((phase) => ({
      name: String(phase.name ?? "").trim() || "unnamed",
      durationMs: Number.isFinite(phase.durationMs) && phase.durationMs > 0 ? phase.durationMs : 0,
      tier: phase.tier?.trim() || undefined,
    }))
    .filter((phase) => phase.name.length > 0);
  const totalMs = clean.reduce((sum, phase) => sum + phase.durationMs, 0);
  const timed = clean.map((phase) => ({
    name: phase.name,
    durationMs: phase.durationMs,
    share: totalMs > 0 ? Math.round((phase.durationMs / totalMs) * 10_000) / 10_000 : 0,
    tier: phase.tier,
  }));
  let slowest: DebugPhaseTiming | null = null;
  for (const phase of timed) {
    if (!slowest || phase.durationMs > slowest.durationMs) slowest = phase;
  }
  const tier = options.tier?.trim() || slowest?.tier || "unknown";
  const reason = options.tierReason?.trim() || (slowest ? `самая долгая фаза: ${slowest.name}` : "нет фаз");
  return {
    phases: timed,
    totalMs,
    slowestPhase: slowest?.name ?? null,
    tierExplanation: `tier=${tier}: ${reason}`,
  };
}

export interface DebugStepResult {
  step: string;
  at: number | null;
  paused: boolean;
  matchedBreakpoint: string | null;
}

/** DX-1.1: точка останова/шаг; чистая функция без побочных эффектов. */
export function debugStep(
  step: string,
  options: { at?: number; breakpoints?: readonly string[] } = {},
): DebugStepResult {
  const name = String(step ?? "").trim();
  const breakpoints = (options.breakpoints ?? []).map((item) => String(item).trim());
  const matched = breakpoints.includes(name) ? name : null;
  return {
    step: name,
    at: typeof options.at === "number" && Number.isFinite(options.at) ? options.at : null,
    paused: matched !== null,
    matchedBreakpoint: matched,
  };
}

export interface ReplayStepRecord {
  index: number;
  step: string;
  seed: number;
  value: number;
}

export interface ReplayResult {
  seed: number;
  records: ReplayStepRecord[];
  hash: string;
}

function replayValue(seed: number, index: number, step: string): number {
  let acc = (seed | 0) ^ Math.imul(index + 1, 2654435761);
  for (let i = 0; i < step.length; i++) acc = Math.imul(acc ^ step.charCodeAt(i), 16777619);
  return (acc >>> 0) % 1_000_000;
}

/** DX-1.1: детерминированный replay фиксированных шагов с данным seed. */
export function replayRun(steps: readonly string[], seed = 42): ReplayResult {
  const records = steps.map((step, index) => {
    const value = replayValue(seed, index, step);
    return { index, step, seed, value };
  });
  let hash = 2166136261;
  for (const record of records) {
    for (const ch of `${record.step}:${record.value};`) {
      hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
    }
  }
  return { seed, records, hash: (hash >>> 0).toString(16).padStart(8, "0") };
}

export interface ReplayDiff {
  index: number;
  left: ReplayStepRecord | undefined;
  right: ReplayStepRecord | undefined;
}

/** DX-1.1: построчный diff двух replay-прогонов. */
export function diffReplays(left: ReplayResult, right: ReplayResult): ReplayDiff[] {
  const max = Math.max(left.records.length, right.records.length);
  const diffs: ReplayDiff[] = [];
  for (let index = 0; index < max; index++) {
    const a = left.records[index];
    const b = right.records[index];
    if (!a || !b) {
      diffs.push({ index, left: a, right: b });
      continue;
    }
    if (a.step !== b.step || a.value !== b.value || a.seed !== b.seed) {
      diffs.push({ index, left: a, right: b });
    }
  }
  return diffs;
}

export interface InteractiveDebuggerOptions {
  steps: readonly string[];
  initialState?: Record<string, unknown>;
  breakpoints?: string[];
  /** Команды REPL: строка (по одной на строку) или массив строк. */
  input?: string | readonly string[];
  /** Куда писать вывод; по умолчанию console.log. */
  output?: (line: string) => void;
  maxCommands?: number;
}

export interface InteractiveDebuggerResult {
  state: Record<string, unknown>;
  executedSteps: string[];
  history: string[];
  exit: "quit" | "eof" | "max-commands";
}

function parseReplValue(raw: string): unknown {
  const text = raw.trim();
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("{") && text.endsWith("}"))) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

/**
 * DX-1.1: минимальный интерактивный REPL отладчика. Поддерживает `step`,
 * `run`, `break <step>`, `inspect [key]`, `set <key> <value>`, `help`, `quit`.
 * Вся среда ввода/вывода инъектируется, поэтому тесты не открывают stdin.
 */
export function startInteractiveDebugger(options: InteractiveDebuggerOptions): InteractiveDebuggerResult {
  const steps = [...options.steps];
  const state: Record<string, unknown> = { ...(options.initialState ?? {}) };
  const breakpoints = new Set((options.breakpoints ?? []).map((item) => String(item).trim()));
  const write = options.output ?? ((line: string) => console.log(line));
  const lines =
    typeof options.input === "string"
      ? options.input.split(/\r?\n/)
      : Array.isArray(options.input)
        ? options.input.map((item) => String(item))
        : [];
  const maxCommands =
    typeof options.maxCommands === "number" && Number.isFinite(options.maxCommands) && options.maxCommands > 0
      ? Math.trunc(options.maxCommands)
      : lines.length + 1;
  let cursor = 0;
  let commands = 0;
  const executedSteps: string[] = [];
  const history: string[] = [];
  let exit: InteractiveDebuggerResult["exit"] = "eof";

  const runSteps = (limit?: number): void => {
    let count = 0;
    while (cursor < steps.length) {
      if (cursor > 0 && breakpoints.has(steps[cursor]) && count > 0) break;
      if (limit !== undefined && count >= limit) break;
      const step = steps[cursor];
      cursor++;
      executedSteps.push(step);
      state.lastStep = step;
      state.stepIndex = cursor;
      history.push(`step ${step}`);
      write(`step ${cursor}/${steps.length}: ${step}`);
      count++;
      if (cursor < steps.length && breakpoints.has(steps[cursor])) {
        write(`breakpoint: ${steps[cursor]}`);
        break;
      }
    }
    if (cursor >= steps.length) write("program finished");
  };

  for (const raw of lines) {
    if (commands >= maxCommands) {
      exit = "max-commands";
      break;
    }
    commands++;
    const line = raw.trim();
    if (!line) continue;
    if (line === "quit" || line === "q") {
      exit = "quit";
      break;
    }
    if (line === "help" || line === "h") {
      write("commands: step | run | break <step> | inspect [key] | set <key> <value> | quit");
      continue;
    }
    if (line === "step" || line === "s") {
      runSteps(1);
      continue;
    }
    if (line === "run" || line === "continue" || line === "c") {
      runSteps();
      continue;
    }
    if (line.startsWith("break ")) {
      const name = line.slice(6).trim();
      if (name) breakpoints.add(name);
      write(`breakpoints: ${[...breakpoints].sort().join(", ") || "(none)"}`);
      continue;
    }
    if (line.startsWith("inspect")) {
      const key = line.slice("inspect".length).trim();
      if (key) {
        const value = state[key];
        write(`inspect ${key} = ${redactDebug(value === undefined ? null : value)}`);
      } else {
        write(`state = ${redactDebug(state)}`);
      }
      continue;
    }
    if (line.startsWith("set ")) {
      const rest = line.slice(4).trim();
      const space = rest.indexOf(" ");
      if (space > 0) {
        const key = rest.slice(0, space).trim();
        const value = parseReplValue(rest.slice(space + 1));
        state[key] = value;
        write(`set ${key} = ${redactDebug(value)}`);
      }
      continue;
    }
    write(`unknown command: ${line} (try help)`);
  }
  if (cursor >= steps.length && exit === "eof") {
    // Не выполняем шаги автоматически: REPL ждёт явных `step`/`run`.
  }
  return { state, executedSteps, history, exit };
}
