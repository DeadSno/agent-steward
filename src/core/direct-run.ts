/**
 * Прямой старт обёртки задачи без OS-планировщика (SCOPE-3): пишет immediate-маркер
 * и запускает wrapper напрямую — тот же механизм, что ST-65.9 fallback в runTaskEntry.
 */
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { WRAPPER_DIR, sanitizeName } from "../types.js";
import { requestImmediateRun } from "./ps-wrapper.js";

export async function startWrapperDirectly(name: string): Promise<boolean> {
  const command = path.join(WRAPPER_DIR, `run-${sanitizeName(name)}.${process.platform === "win32" ? "cmd" : "sh"}`);
  if (!existsSync(command)) return false;
  try {
    if (process.platform === "win32") {
      // WAVE-3d pt3: тот же F1-R2 паттерн, что в mission.ts — встроенные кавычки
      // Node экранирует в \", а /s снимает закавычивание пути с пробелами.
      // Сырой путь с /d /c работает в обоих случаях.
      const child = spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", command], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref?.();
    } else {
      const child = spawn(command, [], {
        detached: true,
        stdio: "ignore",
      });
      child.unref?.();
    }
    return true;
  } catch {
    return false;
  }
}

/** Запуск задачи сейчас: immediate-маркер + прямой старт обёртки. */
export async function runTaskDirect(taskName: string): Promise<{ alreadyRunning: boolean }> {
  await requestImmediateRun(taskName);
  const started = await startWrapperDirectly(taskName);
  if (!started) throw new Error(`Wrapper for task "${taskName}" not found or could not be started`);
  return { alreadyRunning: false };
}
