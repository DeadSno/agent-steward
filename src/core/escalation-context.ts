/**
 * ST-129.5: контекст-пак эскалации.
 *
 * Слабая локальная модель часто проваливает гейт и затем просит облачную
 * модель «начать с диагностики», тратя дорогие токены на повторный сбор того,
 * что уже известно execution loop. Пак собирает факты провала (команда и
 * exit-код гейта, хвосты stdout/stderr, diff, имена упавших тестов, SCOPE) в
 * один ограниченный по размеру markdown-блок.
 *
 * Модуль намеренно не зависит от БД и не пишет в неё: сборка и маскировка
 * секретов — чистые функции, запись в каталог прогона — отдельная операция.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { redactSecretsInText } from "./secrets.js";

/** Вход для сборки пака: только факты, которые уже есть у execution loop. */
export interface EscalationContextInput {
  taskName: string;
  stepName?: string;
  /** Например, `local → cloud`: откуда и куда идёт эскалация. */
  target?: string;
  /** Команда Quality Gate из `metadata.qualityGate`. */
  gateCommand?: string | null;
  /** Код возврата агента/гейта, если известен. */
  gateExitCode?: number | null;
  stdout?: string;
  stderr?: string;
  /** Причина отказа гейта или ошибка исполнителя. */
  error?: string;
  /** Полный промпт задачи — нужен для извлечения SCOPE. */
  prompt?: string;
  cwd?: string;
  /** Готовый `git diff --stat`; если не передан и есть cwd — собирается сам. */
  diffStat?: string;
  /** Готовый diff; если не передан и есть cwd — собирается сам. */
  diff?: string;
  failedTests?: string[];
  /** Сколько последних строк stdout/stderr оставлять (по умолчанию 40). */
  maxLines?: number;
  /** Жёсткий предел размера пака в байтах (по умолчанию 16 КиБ). */
  maxBytes?: number;
}

export interface EscalationContextSection {
  name: string;
  bytes: number;
}

export interface EscalationContextPack {
  /** Готовый markdown для промпта следующей ступени. */
  text: string;
  /** Секции и их размер после маскировки/усечения — для истории эскалации. */
  sections: EscalationContextSection[];
  totalBytes: number;
  truncated: boolean;
}

const DEFAULT_MAX_LINES = 40;
const DEFAULT_MAX_BYTES = 16 * 1024;
const DIFF_CHAR_LIMIT = 6000;
const MAX_FAILED_TESTS = 20;

/** Последние `n` строк текста; пустой хвост не создаёт секцию. */
export function tailLines(text: string | undefined, n: number): string {
  if (!text) return "";
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(Math.max(0, lines.length - n)).join("\n");
}

/**
 * Достаёт SCOPE из промпта: строку с `SCOPE` и следующие непустые строки до
 * заголовка или пустой строки. Это не парсер markdown, а защита от потери
 * границ задачи при передаче контекста наверх.
 */
export function extractScope(prompt: string | undefined): string | null {
  if (!prompt) return null;
  const lines = prompt.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => /(^|\s)SCOPE\b/i.test(line));
  if (start < 0) return null;
  const out: string[] = [lines[start].trim()];
  for (let i = start + 1; i < lines.length && out.length < 12; i += 1) {
    const line = lines[i];
    if (!line.trim()) break;
    if (/^#{1,4}\s/.test(line)) break;
    out.push(line.trimEnd());
  }
  return out.join("\n");
}

/**
 * Имена упавших тестов из типовых форматов: `FAIL path`, `✗ name`,
 * `not ok 1 - name`, `AssertionError: ...`. Дубликаты убираются.
 */
export function parseFailedTests(text: string | undefined): string[] {
  if (!text) return [];
  const found = new Set<string>();
  const patterns = [/^\s*FAIL\s+(.+?)\s*$/gm, /^\s*✗\s+(.+?)\s*$/gm, /^\s*not ok\s+\d+\s*-\s*(.+?)\s*$/gm];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1]?.trim();
      if (name) found.add(name.slice(0, 200));
      if (found.size >= MAX_FAILED_TESTS) break;
    }
  }
  return [...found].slice(0, MAX_FAILED_TESTS);
}

/**
 * Собирает `git diff --stat` и усечённый `git diff` из рабочего каталога.
 * Fail-open: не git-репозиторий, отсутствие git или таймаут дают пустые строки.
 */
export function collectGitContext(cwd: string | undefined): { diffStat: string; diff: string } {
  if (!cwd || !fs.existsSync(cwd)) return { diffStat: "", diff: "" };
  const run = (args: string[]): string => {
    try {
      return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return "";
    }
  };
  return {
    diffStat: run(["diff", "--stat"]),
    diff: run(["diff", "--no-color", "--unified=2"]).slice(0, DIFF_CHAR_LIMIT),
  };
}

function sanitizeSectionBody(text: string, maxLines: number, charLimit?: number): string {
  const tail = tailLines(text, maxLines);
  return charLimit === undefined ? tail : tail.slice(0, charLimit);
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function fence(text: string): string {
  return ["```text", text, "```"].join("\n");
}

/**
 * Собирает контекст-пак, маскирует секреты и ограничивает размер.
 *
 * Порядок важен: сначала секции усекаются по строкам/символам, затем весь текст
 * проходит через `redactSecretsInText`, и только потом применяется общий лимит
 * байт. Так маскировка не режется посередине, а `totalBytes` отражает реальный
 * размер для истории.
 */
export function buildEscalationContextPack(input: EscalationContextInput): EscalationContextPack {
  const maxLines = Math.max(1, Math.floor(input.maxLines ?? DEFAULT_MAX_LINES));
  const maxBytes = Math.max(256, Math.floor(input.maxBytes ?? DEFAULT_MAX_BYTES));
  const git =
    input.diffStat !== undefined || input.diff !== undefined
      ? { diffStat: input.diffStat ?? "", diff: input.diff ?? "" }
      : collectGitContext(input.cwd);
  const failedTests = input.failedTests?.length
    ? input.failedTests
    : parseFailedTests([input.stdout, input.stderr, input.error].filter(Boolean).join("\n"));
  const scope = extractScope(input.prompt);

  const header = [
    "# Контекст-пак эскалации",
    "",
    `- Задача: ${input.taskName}`,
    input.stepName ? `- Шаг: ${input.stepName}` : "",
    input.target ? `- Маршрут: ${input.target}` : "",
    input.gateCommand ? `- Gate: \`${input.gateCommand}\`` : "",
    input.gateExitCode === undefined || input.gateExitCode === null ? "" : `- Exit-код: ${input.gateExitCode}`,
  ].filter(Boolean);

  const sections: EscalationContextSection[] = [];
  const blocks: string[] = [header.join("\n")];

  const add = (name: string, body: string): void => {
    const clean = body.trim();
    if (!clean) return;
    sections.push({ name, bytes: byteLength(clean) });
    blocks.push(`## ${name}\n\n${clean}`);
  };

  add("SCOPE", scope ?? "");
  add("Ошибка", input.error ?? "");
  const stdout = sanitizeSectionBody(input.stdout ?? "", maxLines);
  if (stdout) add(`stdout (хвост, до ${maxLines} строк)`, fence(stdout));
  const stderr = sanitizeSectionBody(input.stderr ?? "", maxLines);
  if (stderr) add(`stderr (хвост, до ${maxLines} строк)`, fence(stderr));
  if (failedTests.length > 0) add("Упавшие тесты", failedTests.map((name) => `- ${name}`).join("\n"));
  if (git.diffStat) add("git diff --stat", fence(git.diffStat));
  if (git.diff)
    add("git diff (усечён)", fence(sanitizeSectionBody(git.diff, Number.MAX_SAFE_INTEGER, DIFF_CHAR_LIMIT)));

  let text = redactSecretsInText(blocks.join("\n\n"));
  let truncated = false;
  if (byteLength(text) > maxBytes) {
    // Режем по символам, затем отступаем до границы UTF-8, чтобы не породить
    // битую последовательность в файле пака. Суффикс входит в лимит, поэтому
    // итоговый totalBytes не превышает maxBytes.
    const suffix = `\n\n... (пак усечён до ${maxBytes} байт)`;
    const budget = Math.max(0, maxBytes - byteLength(suffix));
    let cut = text.slice(0, budget);
    while (byteLength(cut) > budget) cut = cut.slice(0, -1);
    text = `${cut}${suffix}`;
    truncated = true;
  }

  return { text, sections, totalBytes: byteLength(text), truncated };
}

/** Безопасное имя файла из имени шага. */
export function safePackFileName(stepName: string, attempt: number): string {
  const safe =
    stepName
      .replace(/[^\w.-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "step";
  return `escalation-context-${safe}-${attempt}.md`;
}

/**
 * Кладёт пак в каталог прогона для аудита. Возвращает путь; ошибки записи не
 * должны ломать эскалацию, поэтому вызывающий может обработать исключение.
 */
export function writeEscalationContextPack(dir: string, pack: EscalationContextPack, fileName: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, fileName);
  fs.writeFileSync(file, pack.text, "utf8");
  return file;
}
