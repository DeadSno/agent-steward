/**
 * P-3.1/P-3.3: единый контракт агент-инвокера.
 *
 * Инвокер отвечает только за сборку команды и запуск внешнего агента. Планировщик
 * (wrapper, quality gate, история) остаётся общим для всех harness-ов.
 *
 * ST-131.1 (WAVE-2f): probe-контракт adapter #1 (`claude-code`) зафиксирован живым
 * прогоном 2026-12-10 — headless Claude Code 2.1.337 против локального Anthropic
 * Messages endpoint Ollama 0.40.21 (`ANTHROPIC_BASE_URL=http://127.0.0.1:11434`,
 * `ANTHROPIC_AUTH_TOKEN=ollama`, модель `hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`):
 * `claude -p --output-format json --permission-mode bypassPermissions --model <m> <prompt>`
 * печатает в stdout ровно один JSON `{"type":"result","subtype":"success",...,
 * "result":<text>,"usage":{"input_tokens":N,"output_tokens":M},"total_cost_usd":X}`;
 * в stderr может быть строка warning (`unrecognized_model`) — stdout остаётся чистым.
 * Облачный режим — тот же контракт, меняется только endpoint/auth из env процесса;
 * на машине без ключей облачный смоук непроверяем (зафиксировано в WAVE-2f-report).
 *
 * ST-133.2 (WAVE-3b): adapter #2 (`codex`) зеркалит этот контракт — живой
 * локальный смоук 2026-12-10 (`codex exec --oss --local-provider ollama
 * -m mimo-v2.6:9b --json`, exit 0, usage в `turn.completed`;
 * reports/probe-codex-local-smoke-3b.json). В oss-режиме модель обязательна
 * явно: без неё codex тянет дефолтный gpt-oss:20b (12.85 ГБ).
 *
 * ST-122.4: adapter #3 (`gemini`, Gemini CLI) — контракт зафиксирован по
 * upstream-документации google-gemini/gemini-cli 11.12.2026 (headless:
 * `gemini -p <prompt> --output-format json --approval-mode yolo`;
 * usage в `stats.models.<m>.tokens.{prompt,candidates}`). 2026-12-11 бинарь
 * установлен на dev-машину (`npm i -g @google/gemini-cli` 0.73.0): живой
 * запуск через bundle-резолв доходит до CLI (без ключа — структурированная
 * ошибка авторизации в JSON); аутентифицированный смоук ждёт
 * `GEMINI_API_KEY`/`GOOGLE_API_KEY` (на машине отсутствует).
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { resolveRunner, type RunnerConfig } from "../core/runner.js";
import { isSessionScopedEnvName } from "../core/session.js";
import { normalizeInvocationUsage, type NormalizedUsage } from "../core/hybrid-usage.js";
import {
  countInvalidToolCallMarkers,
  IDENTICAL_TOOL_CALL_LOOP_MIN_OCCURRENCES,
  INVALID_TOOL_CALL_LOOP_MIN_OCCURRENCES,
  maxIdenticalToolCallRepeat,
} from "../core/local-progress.js";
import { stepFinishTokensInLine } from "./usage-parser.js";

/** Единственный источник правды для поля `harness` (схемы задач и импорт). */
export const HARNESS_VALUES = [
  "opencode",
  "dsh-headless",
  "acp",
  "cursor-cli",
  "claude-code",
  "codex",
  "gemini",
] as const;

export type HarnessName = (typeof HARNESS_VALUES)[number];

export interface BuildCommandOptions {
  model?: string | null;
  sessionId?: string | null;
  sessionMode?: "reuse" | "last" | "new";
  prompt?: string;
  env?: NodeJS.ProcessEnv;
  /** D-2.1: локальный/docker/ssh runner; по умолчанию local, fail-open. */
  runner?: RunnerConfig;
  /**
   * ST-131.3: бюджет времени локального invoke в миллисекундах. По истечении
   * дочерний процесс завершается (SIGTERM, затем SIGKILL через 2 с), результат —
   * `timedOut: true` и `exitCode: 124`. Паритет с wrapper-семантикой ST-128.2.
   * Применяется в локальном runner-пути; docker/ssh runner исполняет команду сам
   * и по-прежнему ограничивается wrapper `timeoutSeconds`.
   */
  timeoutMs?: number;
  /**
   * QA-HYB-11: ранний abort локального invoke при петле невалидных tool-call
   * аргументов. Когда накопленный вывод (stdout+stderr) содержит не менее
   * стольких строк с маркером invalid tool-call (см.
   * `countInvalidToolCallMarkers` в core/local-progress.ts), дочерний процесс
   * завершается (SIGTERM, затем SIGKILL через 2 с), результат —
   * `abortedOnInvalidToolCall: true` без `timedOut`. `undefined` — дефолт
   * `INVALID_TOOL_CALL_LOOP_MIN_OCCURRENCES` (3, CR-18: проба
   * CRREV2FIX-L1-17B 2026-12-14 — локальная 1.7B-модель зацикливалась на
   * невалидных вызовах и без дефолта сжигала полный timeout); явный 0 —
   * выключено. Применяется в локальном runner-пути, как `timeoutMs`.
   */
  invalidToolCallAbortLimit?: number;
  /**
   * CR-10/CR-18: ранний abort при петле ОДИНАКОВЫХ валидных tool-call'ов. Когда
   * накопленный вывод содержит не менее стольких повторов одной сигнатуры
   * tool-call (см. `maxIdenticalToolCallRepeat` в core/local-progress.ts),
   * дочерний процесс завершается (SIGTERM, затем SIGKILL через 2 с), результат —
   * `abortedOnIdenticalToolCallLoop: true` без `timedOut`. `undefined` —
   * дефолт `IDENTICAL_TOOL_CALL_LOOP_MIN_OCCURRENCES` (5, CR-18: без дефолта
   * петля локальной 1.7B-модели сжигала полный timeout — проба L1, 28 повторов
   * Grep за 602 с); явный 0 — выключено. Проба L2 (13.12.2026): mimo
   * повторял валидный exec-вызов десятки раз и сжёг весь timeout (426 с).
   */
  identicalToolCallAbortLimit?: number;
  /**
   * TI-9: бюджет токенов на запуск. Когда накопленные токены событий
   * step_finish в stdout (см. `stepFinishTokensInLine` в usage-parser.ts)
   * достигают лимита, дочерний процесс завершается (SIGTERM, затем SIGKILL
   * через 2 с), результат — `abortedOnTokenBudget: true` без `timedOut`.
   * 0/undefined — выключено. По умолчанию выключено: включают вызывающие,
   * платящие за полный timeout (hybrid-bench ставит 100000 — остаток TI-9).
   * Применяется в локальном runner-пути, как `timeoutMs`; текстовый режим
   * без step_finish событий бюджет не видит (usage там unknown по построению).
   */
  tokenBudgetAbortLimit?: number;
  /**
   * QA-HYB-13: `--format json` для opencode: stdout — JSONL-события, а не
   * читаемый текст; usage/cost нормализуются из step_finish (см.
   * `parseOpencodeJsonlUsage`). Применяет только OpencodeCliInvoker;
   * явный AGENT_ARGS в override-пути уважается дословно (jsonOutput тогда
   * игнорируется). По умолчанию выключено: текстовый режим V2 usage не
   * печатает вовсе (tokens unknown в HYB-0.2 repeat 6/6), включают
   * вызывающие, которым нужен usage (hybrid-bench), а не текст ответа.
   */
  jsonOutput?: boolean;
  /**
   * TI-10: лимит шагов (turns) агента opencode. Применяется только
   * OpencodeCliInvoker и только когда `AGENT_ARGS` не задан явно: инвокер
   * собирает `OPENCODE_CONFIG_CONTENT` с ограниченным агентом
   * `agent-steward-limited` (см. `buildLimitedAgentConfigContent`) и добавляет
   * `--agent agent-steward-limited` в префикс. Замер 2026-12-13: облачный
   * harness на тривиальных классах пересобирал контекст на каждый шаг
   * (tokensIn 1.9–2.24M при tokensOut 17–23k) — лимит шагов режет хвост
   * бессмысленных ходов. 0/undefined — выключено (fail-open: существующий
   * конфиг не парсится — запуск идёт без `--agent` и без правки env).
   */
  agentStepsLimit?: number;
  /**
   * TI-10: allowlist инструментов ограниченного агента opencode (карта
   * `tools` в конфиге: перечисленные — true, остальные из вселенной
   * opencode — false). Только OpencodeCliInvoker, только без явного
   * `AGENT_ARGS`. Пустой/undefined — карта не строится.
   */
  agentToolAllowlist?: readonly string[];
  /**
   * ST-133.2 (WAVE-3b): локальный режим Codex (`codex exec --oss`).
   * oss=true или localProvider задают `--oss --local-provider <ollama|lmstudio>`;
   * env AGENT_CODEX_LOCAL_PROVIDER — fallback, если поля не заданы.
   * В oss-режиме модель обязательна явно: без неё codex тянет дефолт провайдера
   * (живой смоук 2026-12-10: gpt-oss:20b, 12.85 ГБ).
   */
  oss?: boolean;
  localProvider?: string;
}

export interface BuiltCommand {
  commandPath: string;
  args: string[];
  /** Дополнительные переменные, которые должна выставить обёртка. */
  env: Record<string, string>;
}

export interface InvocationResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** ST-131.3: true, когда invoke прерван по `timeoutMs` (exitCode тогда 124). */
  timedOut?: boolean;
  /** QA-HYB-11: true, когда invoke прерван ранним abort'ом по петле невалидных tool-call аргументов. */
  abortedOnInvalidToolCall?: boolean;
  /** CR-10: запуск остановлен по петле одинаковых валидных tool-call'ов. */
  abortedOnIdenticalToolCallLoop?: boolean;
  /** TI-9: запуск остановлен по бюджету токенов; used — накоплено к моменту abort'а. */
  abortedOnTokenBudget?: boolean;
  tokenBudgetTokensUsed?: number;
  /** HYB-0.3: нормализованный usage/cost запуска; unknown — null, никогда не $0. */
  usage?: NormalizedUsage;
}

export interface AgentInvoker {
  readonly name: HarnessName;
  buildCommand(options?: BuildCommandOptions): BuiltCommand;
  invoke(options?: BuildCommandOptions): Promise<InvocationResult>;
}

function commonArgs(options: BuildCommandOptions): string[] {
  const args: string[] = [];
  if (options.model) args.push("--model", options.model);
  if (options.sessionMode === "reuse" && options.sessionId) {
    args.push("--session", options.sessionId);
  } else if (options.sessionMode === "last") {
    args.push("--continue");
  }
  if (options.prompt) args.push("--", options.prompt);
  return args;
}

function splitEnvArgs(value: string | undefined): string[] {
  return (value ?? "").split(/\s+/).filter(Boolean);
}

/**
 * QA-HYB-3: аргументы override-пути (`AGENT_COMMAND_PATH` задан).
 * `AGENT_ARGS` задан явно (включая пустую строку) — используем его как есть;
 * не задан — локальный spawn сохраняет harness-префикс. Раньше без
 * `AGENT_ARGS` spawn терял префикс (`run --auto` у opencode и т.п.), а
 * возвращаемый `env.AGENT_ARGS` при этом уже подставлял префикс — spawn и
 * wrapper-путь расходились.
 */
function overrideArgs(env: NodeJS.ProcessEnv, prefix: readonly string[]): string[] {
  return env.AGENT_ARGS !== undefined ? splitEnvArgs(env.AGENT_ARGS) : [...prefix];
}

abstract class BaseInvoker implements AgentInvoker {
  abstract readonly name: HarnessName;
  protected abstract readonly command: string;
  protected abstract readonly prefix: string[];

  /** QA-HYB-3: точка расширения резолва бинаря (по умолчанию — голое имя). */
  protected resolveCommandPath(env: NodeJS.ProcessEnv): string {
    void env;
    return this.command;
  }

  buildCommand(options: BuildCommandOptions = {}): BuiltCommand {
    const env = options.env ?? process.env;
    const override = env.AGENT_COMMAND_PATH;
    return {
      commandPath: override || this.resolveCommandPath(env),
      args: override
        ? [...overrideArgs(env, this.prefix), ...commonArgs(options)]
        : [...this.prefix, ...commonArgs(options)],
      env: override ? { AGENT_COMMAND_PATH: override, AGENT_ARGS: env.AGENT_ARGS ?? this.prefix.join(" ") } : {},
    };
  }

  invoke(options: BuildCommandOptions = {}): Promise<InvocationResult> {
    const startedAt = Date.now();
    const cmd = this.buildCommand(options);
    const cwd = options.env?.AGENT_CWD ?? process.cwd();
    // ST-65.45: dsh-headless/acp/cursor-cli наследовали OPENCODE_SESSION_ID
    // интерактивной сессии. Сессионные переменные удаляются до spawn/runner.
    const inheritedEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !isSessionScopedEnvName(key)),
    );
    const env = { ...inheritedEnv, ...cmd.env, AGENT_STEWARD_CHILD_RUN: "1" } as NodeJS.ProcessEnv;
    // D-2.1: runner (local/docker/ssh) получает команду, spawn сохраняет cwd/env.
    const invoke = (command: string, args: readonly string[]) =>
      new Promise<InvocationResult>((resolve, reject) => {
        // QA-CONSOLE-1: windowsHide — no-op на POSIX, но убирает мигание
        // консоли при запуске дочернего агента на Windows.
        const child = spawn(command, args, { cwd, env, shell: false, windowsHide: true });
        // WAVE-3g pt1: промпт идёт аргументом, stdin не используется — закрываем pipe сразу.
        // Иначе CLI, читающие stdin до EOF (opencode run), висят до тайм-аута (exit 124).
        child.stdin?.on("error", () => undefined);
        child.stdin?.end();
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let abortedOnInvalidToolCall = false;
        let abortedOnIdenticalToolCallLoop = false;
        let abortedOnTokenBudget = false;
        let tokenBudgetTokensUsed = 0;
        let timer: NodeJS.Timeout | undefined;
        let killTimer: NodeJS.Timeout | undefined;
        const clearTimers = (): void => {
          if (timer) clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
        };
        // ST-131.3: timeout/kill как у OpenCode-wrapper пути (exitCode 124).
        const timeoutMs = options.timeoutMs;
        if (typeof timeoutMs === "number" && timeoutMs > 0) {
          timer = setTimeout(() => {
            timedOut = true;
            try {
              child.kill("SIGTERM");
            } catch {
              // процесс уже завершился между таймером и сигналом
            }
            killTimer = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                // процесс уже завершился между таймерами
              }
            }, 2000);
            killTimer.unref?.();
          }, timeoutMs);
          timer.unref?.();
        }
        // QA-HYB-11: ранний abort по петле невалидных tool-call аргументов.
        // Пересчёт по накопленному выводу — только на чанках с «invalid»,
        // чтобы не платить O(n²) на обычном потоке.
        const abortLimit =
          options.invalidToolCallAbortLimit === undefined
            ? INVALID_TOOL_CALL_LOOP_MIN_OCCURRENCES
            : typeof options.invalidToolCallAbortLimit === "number" && options.invalidToolCallAbortLimit > 0
              ? Math.trunc(options.invalidToolCallAbortLimit)
              : 0;
        const noteInvalidToolCallLoop = (chunkText: string): void => {
          if (abortLimit === 0 || abortedOnInvalidToolCall || abortedOnTokenBudget || timedOut) return;
          if (!/invalid/i.test(chunkText)) return;
          if (countInvalidToolCallMarkers(`${stdout}\n${stderr}`) < abortLimit) return;
          abortedOnInvalidToolCall = true;
          if (timer) clearTimeout(timer);
          try {
            child.kill("SIGTERM");
          } catch {
            // процесс уже завершился между чанком и сигналом
          }
          killTimer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // процесс уже завершился между таймерами
            }
          }, 2000);
          killTimer.unref?.();
        };
        // CR-10/CR-18: ранний abort по петле одинаковых валидных tool-call'ов.
        // Пересчёт по накопленному выводу — только на чанках с tool-call
        // сигнатурой (⚙ / ✱ / → / ? или tools.<name>()), чтобы не платить O(n²)
        // на обычном потоке. undefined — дефолт CR-18, явный 0 — выключено.
        const identicalAbortLimit =
          options.identicalToolCallAbortLimit === undefined
            ? IDENTICAL_TOOL_CALL_LOOP_MIN_OCCURRENCES
            : typeof options.identicalToolCallAbortLimit === "number" && options.identicalToolCallAbortLimit > 0
              ? Math.trunc(options.identicalToolCallAbortLimit)
              : 0;
        const noteIdenticalToolCallLoop = (chunkText: string): void => {
          if (
            identicalAbortLimit === 0 ||
            abortedOnIdenticalToolCallLoop ||
            abortedOnInvalidToolCall ||
            abortedOnTokenBudget ||
            timedOut
          )
            return;
          if (
            !chunkText.includes("⚙") &&
            !chunkText.includes("✱") &&
            !chunkText.includes("✗") &&
            !chunkText.includes("→") &&
            !/^\? /m.test(chunkText) &&
            !/tools\.[\w]+\(/.test(chunkText)
          )
            return;
          if (maxIdenticalToolCallRepeat(`${stdout}\n${stderr}`) < identicalAbortLimit) return;
          abortedOnIdenticalToolCallLoop = true;
          if (timer) clearTimeout(timer);
          try {
            child.kill("SIGTERM");
          } catch {
            // процесс уже завершился между чанком и сигналом
          }
          killTimer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // процесс уже завершился между таймерами
            }
          }, 2000);
          killTimer.unref?.();
        };
        // TI-9: бюджет токенов по step_finish событиям stdout. Строки могут
        // рваться между чанками — хвост без перевода строки буферизуется.
        const tokenBudgetLimit =
          typeof options.tokenBudgetAbortLimit === "number" && options.tokenBudgetAbortLimit > 0
            ? Math.trunc(options.tokenBudgetAbortLimit)
            : 0;
        let tokenBudgetBuffer = "";
        const noteTokenBudget = (chunkText: string): void => {
          if (
            tokenBudgetLimit === 0 ||
            abortedOnTokenBudget ||
            abortedOnInvalidToolCall ||
            abortedOnIdenticalToolCallLoop ||
            timedOut
          )
            return;
          tokenBudgetBuffer += chunkText;
          const lines = tokenBudgetBuffer.split(/\r?\n/);
          tokenBudgetBuffer = lines.pop() ?? "";
          for (const line of lines) tokenBudgetTokensUsed += stepFinishTokensInLine(line);
          if (tokenBudgetTokensUsed < tokenBudgetLimit) return;
          abortedOnTokenBudget = true;
          if (timer) clearTimeout(timer);
          try {
            child.kill("SIGTERM");
          } catch {
            // процесс уже завершился между чанком и сигналом
          }
          killTimer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // процесс уже завершился между таймерами
            }
          }, 2000);
          killTimer.unref?.();
        };
        child.stdout?.on("data", (chunk) => {
          const text = String(chunk);
          stdout += text;
          noteInvalidToolCallLoop(text);
          noteIdenticalToolCallLoop(text);
          noteTokenBudget(text);
        });
        child.stderr?.on("data", (chunk) => {
          const text = String(chunk);
          stderr += text;
          noteInvalidToolCallLoop(text);
          noteIdenticalToolCallLoop(text);
        });
        child.on("error", (err) => {
          clearTimers();
          reject(err);
        });
        child.on("close", (code) => {
          clearTimers();
          resolve({
            exitCode: timedOut ? 124 : (code ?? 1),
            stdout,
            stderr,
            ...(timedOut ? { timedOut: true } : {}),
            ...(abortedOnInvalidToolCall ? { abortedOnInvalidToolCall: true } : {}),
            ...(abortedOnIdenticalToolCallLoop ? { abortedOnIdenticalToolCallLoop: true } : {}),
            ...(abortedOnTokenBudget ? { abortedOnTokenBudget: true, tokenBudgetTokensUsed } : {}),
          });
        });
      });
    return resolveRunner(options.runner)
      .runner.execute({ command: cmd.commandPath, args: cmd.args, workdir: cwd, env }, invoke)
      .then((result) => {
        const stdout = result.stdout ?? "";
        const stderr = result.stderr ?? "";
        return {
          exitCode: result.exitCode,
          stdout,
          stderr,
          ...((result as InvocationResult).timedOut ? { timedOut: true } : {}),
          ...((result as InvocationResult).abortedOnInvalidToolCall ? { abortedOnInvalidToolCall: true } : {}),
          ...((result as InvocationResult).abortedOnIdenticalToolCallLoop
            ? { abortedOnIdenticalToolCallLoop: true }
            : {}),
          ...((result as InvocationResult).abortedOnTokenBudget
            ? {
                abortedOnTokenBudget: true,
                tokenBudgetTokensUsed: (result as InvocationResult).tokenBudgetTokensUsed,
              }
            : {}),
          // HYB-0.3: любой запуск отдаёт нормализованный usage/cost.
          usage: normalizeInvocationUsage({ stdout, stderr }, this.name, {
            modelId: options.model ?? undefined,
            latencyMs: Date.now() - startedAt,
          }),
        };
      });
  }
}

/**
 * QA-HYB-3: Windows npm-установка OpenCode кладёт в PATH только шимы
 * (`opencode.cmd`/`opencode.ps1`/extensionless), а `spawn(shell:false)`
 * их не запускает — живой смоук 2026-12-12 падал с ENOENT за миллисекунды.
 * Настоящий бинарь — `bin/opencode.exe` внутри пакета. Приоритет — V2
 * (`@opencode/cli`): бинарь V1 (`opencode-ai`) отклоняет V2-конфиг репозитория
 * с permissions error. Ищем по каталогам PATH в обеих npm-раскладках
 * (глобальный префикс и `node_modules/.bin`), приоритет V2 — глобальный (все
 * каталоги), затем прямой `opencode.exe`, затем V1; не найден — откат к
 * голому `"opencode"` (POSIX и оболочки, где он работает; пустой env
 * harness-matrix тоже даёт голое имя). Паттерн — соседние резолверы
 * claude/codex ниже.
 */
export function resolveOpencodeExecutable(env: NodeJS.ProcessEnv): string {
  if (process.platform !== "win32") return "opencode";
  // WAVE-3d pt2 P3: см. resolveClaudeExecutable (fallback env.Path).
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  const seg = (dir: string, ...rest: string[]): [string, ...string[]] => [dir, ...rest];
  const passes: [string, ...string[]][][] = [
    // V2: глобальный префикс `<npm>/node_modules/@opencode/cli/bin/opencode.exe`
    // и `node_modules/.bin` (`<npm>/node_modules/.bin/../@opencode/cli/...`).
    dirs.map((dir) => seg(dir, "node_modules", "@opencode", "cli", "bin", "opencode.exe")),
    dirs.map((dir) => seg(dir, "..", "@opencode", "cli", "bin", "opencode.exe")),
    // Прямой бинарь в каталоге PATH.
    dirs.map((dir) => seg(dir, "opencode.exe")),
    // V1 (`opencode-ai`): обе раскладки, только если V2 нигде нет.
    dirs.map((dir) => seg(dir, "node_modules", "opencode-ai", "bin", "opencode.exe")),
    dirs.map((dir) => seg(dir, "..", "opencode-ai", "bin", "opencode.exe")),
  ];
  for (const pass of passes) {
    for (const segments of pass) {
      const candidate = path.join(...segments);
      if (existsSync(candidate)) return candidate;
    }
  }
  return "opencode";
}

/**
 * QA-HYB-4: V2-бинарь `@opencode/cli` по пути установки (`@opencode/cli/` в
 * нормализованном пути — обе npm-раскладки QA-HYB-3). Экспортируется для
 * регистрации задач: запекание V2-дефолтов в обёртку делает только вызывающий,
 * кто знает, что бинарь настоящий, а не голое имя из пустого env.
 */
export function opencodeBinaryIsV2(commandPath: string): boolean {
  return commandPath.replace(/\\/g, "/").includes("@opencode/cli/");
}

/**
 * QA-HYB-4: нужен ли `--standalone` для этого бинаря. Физическая проба
 * 12.12.2026 (V2 2.2.3, пустой каталог, mimo-v2.6:9b): `run --auto` без флага
 * молча висит >90 с с нулевым выводом (run коннектится к background-service
 * хоста), с `--standalone` — exit 0 и `OK` за 17 с; qwen3-light:latest — 11 с.
 * Явный env `AGENT_OPENCODE_STANDALONE=1/0` побеждает автоопределение.
 */
function opencodeStandaloneWanted(commandPath: string, env: NodeJS.ProcessEnv): boolean {
  const flag = env.AGENT_OPENCODE_STANDALONE?.trim().toLowerCase();
  if (flag === "1" || flag === "true") return true;
  if (flag === "0" || flag === "false") return false;
  return opencodeBinaryIsV2(commandPath);
}

/** TI-10: имя встроенного ограниченного агента opencode (см. ниже). */
export const LIMITED_OPENCODE_AGENT_NAME = "agent-steward-limited";

/** TI-10: вселенная инструментов opencode для карты `tools` ограниченного агента. */
const OPENCODE_TOOL_UNIVERSE = [
  "bash",
  "edit",
  "write",
  "read",
  "glob",
  "grep",
  "list",
  "patch",
  "task",
  "webfetch",
  "websearch",
  "codesearch",
  "question",
  "todowrite",
  "todoread",
  "skill",
  // CR-31: без execute в карте limited-agent Code Mode инструмент нельзя запретить.
  "execute",
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * TI-10: собирает `OPENCODE_CONFIG_CONTENT` с ограниченным агентом
 * `agent-steward-limited`: `steps` (если задан валидный лимит) и карта
 * `tools` по allowlist (вселенная opencode: true только перечисленным).
 * Остальные ключи существующего конфига и поля других агентов сохраняются.
 * Возвращает null (вызывающий fail-open: без `--agent`, env не трогаем),
 * если существующий конфиг не парсится, не является объектом, его ключ
 * `agent` не объект, либо не задан ни лимит шагов, ни allowlist.
 */
export function buildLimitedAgentConfigContent(
  existing: string | undefined,
  stepsLimit: number | undefined,
  toolAllowlist: readonly string[] | undefined,
): string | null {
  const steps =
    stepsLimit !== undefined && Number.isFinite(stepsLimit) && stepsLimit > 0 ? Math.floor(stepsLimit) : undefined;
  const allowlist = toolAllowlist && toolAllowlist.length > 0 ? new Set(toolAllowlist) : undefined;
  if (steps === undefined && allowlist === undefined) return null;
  let config: Record<string, unknown> = {};
  if (existing !== undefined && existing.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      return null;
    }
    if (!isPlainRecord(parsed)) return null;
    config = parsed;
  }
  const agentsRaw = config.agent;
  if (agentsRaw !== undefined && !isPlainRecord(agentsRaw)) return null;
  const agents: Record<string, unknown> = agentsRaw ? { ...agentsRaw } : {};
  const limitedRaw = agents[LIMITED_OPENCODE_AGENT_NAME];
  const limited: Record<string, unknown> = isPlainRecord(limitedRaw) ? { ...limitedRaw } : {};
  if (steps !== undefined) limited.steps = steps;
  if (allowlist !== undefined) {
    const tools: Record<string, boolean> = {};
    for (const tool of OPENCODE_TOOL_UNIVERSE) tools[tool] = allowlist.has(tool);
    limited.tools = tools;
  }
  agents[LIMITED_OPENCODE_AGENT_NAME] = limited;
  config.agent = agents;
  return JSON.stringify(config);
}

/** OpenCode CLI — поведение по умолчанию, полностью совместимое с wrapper'ом. */
export class OpencodeCliInvoker extends BaseInvoker {
  readonly name = "opencode" as const;
  protected readonly command = "opencode";
  protected readonly prefix = ["run", "--auto"];

  protected override resolveCommandPath(env: NodeJS.ProcessEnv): string {
    return resolveOpencodeExecutable(env);
  }

  override buildCommand(options: BuildCommandOptions = {}): BuiltCommand {
    const env = options.env ?? process.env;
    const override = env.AGENT_COMMAND_PATH;
    const commandPath = override || this.resolveCommandPath(env);
    // QA-HYB-4: V2-бинарь получает `run --standalone --auto` (см. выше);
    // явный AGENT_ARGS пользователя уважается как есть (overrideArgs).
    const basePrefix = opencodeStandaloneWanted(commandPath, env) ? ["run", "--standalone", "--auto"] : this.prefix;
    // QA-HYB-13: jsonOutput добавляет `--format json` в префикс, только
    // когда AGENT_ARGS не задан явно (overrideArgs тогда возвращает префикс
    // как есть и --format json не подмешивается в чужие аргументы).
    const explicitArgs = override !== undefined && env.AGENT_ARGS !== undefined;
    let prefix = options.jsonOutput && !explicitArgs ? [...basePrefix, "--format", "json"] : basePrefix;
    // TI-10: ограниченный агент (steps/tools) — только без явного AGENT_ARGS,
    // как --format json выше. OPENCODE_CONFIG_CONTENT мёржится с существующим;
    // непарсибельный конфиг — fail-open (без --agent, env без изменений).
    let limitedEnv: Record<string, string> = {};
    const stepsRequested =
      options.agentStepsLimit !== undefined && Number.isFinite(options.agentStepsLimit) && options.agentStepsLimit > 0;
    const toolsRequested = options.agentToolAllowlist !== undefined && options.agentToolAllowlist.length > 0;
    if ((stepsRequested || toolsRequested) && !explicitArgs) {
      const merged = buildLimitedAgentConfigContent(
        env.OPENCODE_CONFIG_CONTENT,
        options.agentStepsLimit,
        options.agentToolAllowlist,
      );
      if (merged !== null) {
        prefix = [...prefix, "--agent", LIMITED_OPENCODE_AGENT_NAME];
        limitedEnv = { OPENCODE_CONFIG_CONTENT: merged };
      }
    }
    return {
      commandPath,
      args: override ? [...overrideArgs(env, prefix), ...commonArgs(options)] : [...prefix, ...commonArgs(options)],
      env: {
        ...(override ? { AGENT_COMMAND_PATH: override, AGENT_ARGS: env.AGENT_ARGS ?? prefix.join(" ") } : {}),
        ...limitedEnv,
      },
    };
  }
}

/** DeepSeek Harness в headless-режиме. */
export class DshHeadlessInvoker extends BaseInvoker {
  readonly name = "dsh-headless" as const;
  protected readonly command = "dsh";
  protected readonly prefix = ["--headless", "run"];
}

/** Agent Client Protocol. */
export class AcpInvoker extends BaseInvoker {
  readonly name = "acp" as const;
  protected readonly command = "acp";
  protected readonly prefix = ["run", "--stdio"];
}

/** Cursor CLI в неинтерактивном режиме. */
export class CursorCliInvoker extends BaseInvoker {
  readonly name = "cursor-cli" as const;
  protected readonly command = "cursor";
  protected readonly prefix = ["agent", "--print"];
}

/**
 * Windows npm-установка Claude Code кладёт в PATH только шимы
 * (`claude.cmd`/`claude.ps1`), а `spawn(shell:false)` их не запускает (ENOENT/EINVAL).
 * Настоящий бинарь — `bin/claude.exe` внутри пакета `@anthropic-ai/claude-code`.
 * Ищем его по каталогам PATH в обеих npm-раскладках (глобальный префикс и
 * `node_modules/.bin`); не найден — откат к голому `"claude"` (POSIX и оболочки, где он работает).
 */
function resolveClaudeExecutable(env: NodeJS.ProcessEnv): string {
  if (process.platform !== "win32") return "claude";
  // WAVE-3d pt2 P3: plain-object spread сохраняет регистр ключа ("Path" на
  // Windows), а не "PATH" — без fallback резолвер не находит бинарь (ENOENT).
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidates = [
      path.join(dir, "claude.exe"),
      path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
      path.join(dir, "..", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return "claude";
}

/**
 * ST-131.1: Claude Code в headless-режиме (`-p`).
 * Контракт CLI не совпадает с общим `commonArgs`: prompt — позиционный аргумент
 * без `--`, reuse-сессия — `--resume <id>` (не `--session`), last — `--continue`.
 * `--permission-mode bypassPermissions` зеркалит unattended-семантику `opencode --auto`;
 * steward-инструменты по-прежнему гейтятся `ToolPolicy` на стороне steward.
 * Endpoint/auth (облако или локальный Ollama) берутся из env процесса — инвокер
 * их не подменяет. Известное ограничение: OS-wrapper путь (bash/ps-шаблоны)
 * дописывает общий хвост `--session/--model/-- prompt`, который для claude в
 * reuse-режиме невалиден; корректный путь — mission/runner invoke (см. WAVE-2f-report).
 */
export class ClaudeCodeInvoker extends BaseInvoker {
  readonly name = "claude-code" as const;
  protected readonly command = "claude";
  protected readonly prefix = ["-p", "--output-format", "json", "--permission-mode", "bypassPermissions"];

  override buildCommand(options: BuildCommandOptions = {}): BuiltCommand {
    const env = options.env ?? process.env;
    const override = env.AGENT_COMMAND_PATH;
    const claudeArgs: string[] = [];
    if (options.model) claudeArgs.push("--model", options.model);
    if (options.sessionMode === "reuse" && options.sessionId) {
      claudeArgs.push("--resume", options.sessionId);
    } else if (options.sessionMode === "last") {
      claudeArgs.push("--continue");
    }
    if (options.prompt) claudeArgs.push(options.prompt);
    return {
      commandPath: override || resolveClaudeExecutable(env),
      args: override ? [...overrideArgs(env, this.prefix), ...claudeArgs] : [...this.prefix, ...claudeArgs],
      env: override ? { AGENT_COMMAND_PATH: override, AGENT_ARGS: env.AGENT_ARGS ?? this.prefix.join(" ") } : {},
    };
  }
}

/**
 * Windows npm-установка Codex (`@openai/codex`) кладёт в PATH только шимы
 * (`codex.cmd`/`codex.ps1`), а `spawn(shell:false)` их не запускает.
 * Настоящий бинарь — `vendor/<triple>/bin/codex.exe` внутри платформного
 * пакета `@openai/codex-win32-x64` (живой смоук 2026-12-10, codex-cli 0.175.0).
 */
function resolveCodexExecutable(env: NodeJS.ProcessEnv): string {
  if (process.platform !== "win32") return "codex";
  // WAVE-3d pt2 P3: см. resolveClaudeExecutable (fallback env.Path).
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  const triple = "x86_64-pc-windows-msvc";
  for (const dir of dirs) {
    const candidates = [
      path.join(dir, "codex.exe"),
      path.join(dir, "node_modules", "@openai", "codex-win32-x64", "vendor", triple, "bin", "codex.exe"),
      path.join(dir, "..", "@openai", "codex-win32-x64", "vendor", triple, "bin", "codex.exe"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return "codex";
}

/**
 * ST-133.2 (WAVE-3b): Codex CLI в headless-режиме (`codex exec --json`).
 * Контракт зеркалит claude-code (ST-131.1): prompt — позиционный аргумент
 * без `--`; reuse-сессия — подкоманда `resume <id>`, last — `resume --last`.
 * `--dangerously-bypass-approvals-and-sandbox` зеркалит unattended-семантику
 * `bypassPermissions` claude-code: живой смоук 2026-12-10 показал, что exec
 * в неинтерактивном режиме отклоняет approval-запросы без этого флага;
 * steward-инструменты по-прежнему гейтятся `ToolPolicy` на стороне steward.
 * Локальный режим: `--oss --local-provider <ollama|lmstudio>` из options
 * (или env AGENT_CODEX_LOCAL_PROVIDER); модель в oss-режиме обязательна явно.
 */
export class CodexInvoker extends BaseInvoker {
  readonly name = "codex" as const;
  protected readonly command = "codex";
  protected readonly prefix = ["exec", "--json", "--dangerously-bypass-approvals-and-sandbox"];

  override buildCommand(options: BuildCommandOptions = {}): BuiltCommand {
    const env = options.env ?? process.env;
    const override = env.AGENT_COMMAND_PATH;
    const codexArgs: string[] = [];
    const localProvider = options.localProvider ?? env.AGENT_CODEX_LOCAL_PROVIDER;
    const localMode = options.oss === true || Boolean(localProvider);
    // WAVE-3c pt2 (ST-82.2-стиль, fail-closed): локальный Codex без явной
    // модели молча тянет дефолт gpt-oss:20b (12.85 ГБ, смоук WAVE-3b) —
    // такой режим отклоняем до построения команды, а не после загрузки.
    if (localMode && !options.model?.trim()) {
      throw new Error(
        "CodexInvoker: локальный режим (--oss) требует явную модель (--model); без неё Codex скачает " +
          "gpt-oss:20b по умолчанию. Укажите модель миссии/задачи явно.",
      );
    }
    if (localMode) {
      codexArgs.push("--oss");
      if (localProvider) codexArgs.push("--local-provider", localProvider);
    }
    if (options.model) codexArgs.push("--model", options.model);
    if (options.sessionMode === "reuse" && options.sessionId) {
      codexArgs.push("resume", options.sessionId);
    } else if (options.sessionMode === "last") {
      codexArgs.push("resume", "--last");
    }
    if (options.prompt) codexArgs.push(options.prompt);
    return {
      commandPath: override || resolveCodexExecutable(env),
      args: override ? [...overrideArgs(env, this.prefix), ...codexArgs] : [...this.prefix, ...codexArgs],
      env: override ? { AGENT_COMMAND_PATH: override, AGENT_ARGS: env.AGENT_ARGS ?? this.prefix.join(" ") } : {},
    };
  }
}

/**
 * Windows npm-установка Gemini CLI (`@google/gemini-cli` 0.73.0, проверено
 * 2026-12-11 живой установкой) кладёт в PATH только шимы (`.cmd`/`.ps1`),
 * которые `spawn(shell:false)` не запускает; настоящего `.exe` нет — точка
 * входа пакета: `node_modules/@google/gemini-cli/bundle/gemini.js` (её и
 * дёргает `.cmd`-шим через node). Ищем bundle в глобальном префиксе
 * (каталоги PATH) и запускаем через `node`; не найден — откат к голому
 * `"gemini"` (POSIX spawn найдёт симлинк с shebang сам).
 */
function resolveGeminiBundlePath(env: NodeJS.ProcessEnv): string | undefined {
  if (process.platform !== "win32") return undefined;
  // WAVE-3d pt2 P3: см. resolveClaudeExecutable (fallback env.Path).
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidates = [
      path.join(dir, "node_modules", "@google", "gemini-cli", "bundle", "gemini.js"),
      path.join(dir, "@google", "gemini-cli", "bundle", "gemini.js"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * ST-122.4: Gemini CLI в headless-режиме. Контракт upstream (11.12.2026):
 * prompt — значение `-p` (не позиционный, не после `--`); reuse-сессия —
 * `--resume <id>`, last — `--resume latest`; `--output-format json` печатает
 * один объект `{response, stats:{models:{<m>:{tokens:{prompt,candidates,...}}}}}`;
 * `--approval-mode yolo` зеркалит unattended-семантику `bypassPermissions`
 * claude-code (без него headless отклоняет tool-вызовы). steward-инструменты
 * по-прежнему гейтятся `ToolPolicy` на стороне steward. Windows: настоящий
 * бинарь — `bundle/gemini.js`, запуск через `node`
 * (`resolveGeminiBundlePath`, раскладка проверена живой установкой).
 */
export class GeminiInvoker extends BaseInvoker {
  readonly name = "gemini" as const;
  protected readonly command = "gemini";
  protected readonly prefix = ["--output-format", "json", "--approval-mode", "yolo"];

  override buildCommand(options: BuildCommandOptions = {}): BuiltCommand {
    const env = options.env ?? process.env;
    const override = env.AGENT_COMMAND_PATH;
    const geminiArgs: string[] = [];
    if (options.model) geminiArgs.push("--model", options.model);
    if (options.sessionMode === "reuse" && options.sessionId) {
      geminiArgs.push("--resume", options.sessionId);
    } else if (options.sessionMode === "last") {
      geminiArgs.push("--resume", "latest");
    }
    if (options.prompt) geminiArgs.push("-p", options.prompt);
    const bundle = override ? undefined : resolveGeminiBundlePath(env);
    return {
      commandPath: override || (bundle ? "node" : "gemini"),
      args: override
        ? [...overrideArgs(env, this.prefix), ...geminiArgs]
        : [...(bundle ? [bundle] : []), ...this.prefix, ...geminiArgs],
      env: override ? { AGENT_COMMAND_PATH: override, AGENT_ARGS: env.AGENT_ARGS ?? this.prefix.join(" ") } : {},
    };
  }
}

export const INVOKERS: Record<HarnessName, () => AgentInvoker> = {
  opencode: () => new OpencodeCliInvoker(),
  "dsh-headless": () => new DshHeadlessInvoker(),
  acp: () => new AcpInvoker(),
  "cursor-cli": () => new CursorCliInvoker(),
  "claude-code": () => new ClaudeCodeInvoker(),
  codex: () => new CodexInvoker(),
  gemini: () => new GeminiInvoker(),
};

/** P-3.4: неизвестное/отсутствующее значение всегда деградирует в opencode. */
export function resolveInvoker(harness?: string | null): AgentInvoker {
  const key = (harness ?? "opencode") as HarnessName;
  return (INVOKERS[key] ?? INVOKERS.opencode)();
}

export const HARNESS_NAMES = Object.keys(INVOKERS) as HarnessName[];
