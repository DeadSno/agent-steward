/* ------------------------------------------------------------------------- *
 * ST-85.1: асинхронные обёртки над child_process для серверных путей.
 *
 * Синхронные spawnSync/execFileSync блокируют event loop MCP-сервера и всего
 * процесса агента: пока выполняется `git log` или `taskkill`, не отвечают
 * другие инструменты и не доставляются события. Здесь — неблокирующие
 * аналоги с фиксированным таймаутом и fail-open поведением (ошибка → reject,
 * вызывающий решает, нужно ли предупреждать). CLI переведён на async spawn
 * в ST-114.3. Кэширующие читатели переведены на async-обёртки в ST-142.1
 * (`readGitRemoteAsync`/`readGitBranchAsync`, `resolveNodeExecutableAsync`,
 * `restrictWindowsAclAsync`); sync-версии сохранены как публичный API для
 * синхронных потребителей и тестов.
 * ------------------------------------------------------------------------- */

import { execFile, spawn } from "node:child_process";

export interface ExecTextOptions {
  cwd?: string;
  timeout?: number;
  maxBuffer?: number;
}

/** Результат execFile как строка; при ошибке — reject (прежний fail-open контракт). */
export function execFileText(command: string, args: string[], options: ExecTextOptions = {}): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        encoding: "utf8",
        windowsHide: true,
        timeout: options.timeout ?? 5000,
        maxBuffer: options.maxBuffer ?? 1024 * 1024,
      },
      (error, stdout) => {
        if (error) {
          reject(error instanceof Error ? error : new Error(`execFile ${command} failed`));
          return;
        }
        resolve(String(stdout ?? ""));
      },
    );
  });
}

export interface SpawnWaitOptions {
  cwd?: string;
  timeout?: number;
}

/** Ждёт завершения spawn, не блокируя event loop. Код возврата или null при ошибке. */
export function spawnWait(command: string, args: string[], options: SpawnWaitOptions = {}): Promise<number | null> {
  return new Promise<number | null>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(code);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { cwd: options.cwd, windowsHide: true, stdio: "ignore" });
    } catch {
      finish(null);
      return;
    }
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code ?? null));
    if (options.timeout && options.timeout > 0) {
      timer = setTimeout(() => {
        child.kill();
        finish(null);
      }, options.timeout);
    }
  });
}
