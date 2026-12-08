/**
 * ST-129.13: diff-first контракт для локальных моделей.
 *
 * Модель возвращает изменения только одним fenced-блоком: unified diff (`patch`)
 * или JSON-операции (`edit_ops`). Модуль сначала разбирает и валидирует ВСЁ,
 * затем применяет атомарно. Битая/неполная правка не должна менять файловую
 * систему: это главное отличие от свободного tool-call, где модель может
 * записать половину файлов и сломаться.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { checkWriteScope, normalizeWriteScopePolicy } from "./permissions.js";

export type PatchFormat = "patch" | "edit_ops";
export type PatchApplyStatus = "no_patch" | "applied" | "rejected" | "partial";
export type PatchAction = "create" | "update" | "write" | "delete";

export interface PatchFileResult {
  path: string;
  action: PatchAction;
  bytes: number;
}

export interface PatchApplyResult {
  status: PatchApplyStatus;
  format: PatchFormat | null;
  /** Разрешённые абсолютные пути, которые были применены. */
  files: string[];
  applied: PatchFileResult[];
  errors: string[];
  reason?: string;
  /** Готовый текст для одной repair-попытки. */
  repairPrompt?: string;
}

export interface PatchContractOptions {
  cwd: string;
  /** Уже нормализованная политика или сырое значение из scoped-конфига. */
  writeScope?: unknown;
  allowOutside?: boolean;
  maxFiles?: number;
  maxBytes?: number;
}

export interface PatchContractRunOptions {
  enabled?: boolean;
  /** Сколько repair-попыток после первой ошибки формата; по умолчанию 1. */
  repairRetry?: number;
  allowOutside?: boolean;
  maxFiles?: number;
  maxBytes?: number;
}

export interface PatchBlock {
  format: PatchFormat;
  body: string;
  language: string;
}

export const PATCH_PROMPT_MARKER = "ST-129.13: PATCH/EDIT_OPS";
export const DEFAULT_PATCH_MAX_FILES = 20;
export const DEFAULT_PATCH_MAX_BYTES = 1024 * 1024;

interface HunkLine {
  kind: " " | "-" | "+";
  text: string;
}

interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: HunkLine[];
}

interface DiffFile {
  path: string;
  action: PatchAction;
  hunks: DiffHunk[];
}

interface EditOperation {
  path: string;
  action: PatchAction;
  content?: string;
  replacements: { oldText: string; newText: string }[];
}

interface PlannedFile {
  path: string;
  action: PatchAction;
  content: string | null;
  original: string | null;
}

const FENCE_RE = /```([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g;
const HUNK_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/;

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function splitText(text: string): { lines: string[]; eol: string; trailing: boolean } {
  if (text === "") return { lines: [], eol: "\n", trailing: false };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const trailing = text.endsWith("\n");
  const lines = text.split(/\r?\n/);
  if (trailing) lines.pop();
  return { lines, eol, trailing };
}

function joinText(lines: string[], eol: string, trailing: boolean): string {
  return lines.join(eol) + (trailing ? eol : "");
}

function tryJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function isEditOpsShape(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return ["ops", "operations", "edits"].some((key) => Array.isArray(record[key]));
}

/** Все fenced-блоки, похожие на PATCH/EDIT_OPS. */
export function extractPatchBlocks(text: string): PatchBlock[] {
  const blocks: PatchBlock[] = [];
  let match: RegExpExecArray | null;
  FENCE_RE.lastIndex = 0;
  while ((match = FENCE_RE.exec(text)) !== null) {
    const language = (match[1] ?? "").toLowerCase();
    const body = match[2] ?? "";
    if (["patch", "diff"].includes(language)) {
      blocks.push({ format: "patch", body, language });
      continue;
    }
    if (["json", "edit_ops", "editops", "edits"].includes(language)) {
      const parsed = tryJson(body);
      if (isEditOpsShape(parsed)) blocks.push({ format: "edit_ops", body, language });
    }
  }
  return blocks;
}

/** Один блок; при отсутствии — эвристика по началу текста. */
export function extractPatchBlock(text: string): PatchBlock | null {
  const blocks = extractPatchBlocks(text);
  if (blocks.length > 0) return blocks[0];
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (/^(diff --git|---\s+\S+)[\s\S]*?^@@/m.test(trimmed)) {
    return { format: "patch", body: trimmed, language: "patch" };
  }
  const parsed = tryJson(trimmed);
  if (isEditOpsShape(parsed)) return { format: "edit_ops", body: trimmed, language: "edit_ops" };
  return null;
}

function cleanDiffPath(raw: string): string {
  const withoutTimestamp = raw.split("\t")[0].trim();
  if (withoutTimestamp === "/dev/null") return withoutTimestamp;
  if (withoutTimestamp.startsWith("a/") || withoutTimestamp.startsWith("b/")) return withoutTimestamp.slice(2);
  return withoutTimestamp;
}

/** Разбирает unified diff в памяти; пути ещё не валидируются. */
export function parseUnifiedDiff(body: string): { files: DiffFile[]; errors: string[] } {
  const lines = stripBom(body).split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const files: DiffFile[] = [];
  const errors: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.startsWith("diff --git ")) {
      index += 1;
      continue;
    }
    if (!line.startsWith("--- ")) {
      index += 1;
      continue;
    }
    const oldPath = cleanDiffPath(line.slice(4).trim());
    const plus = lines[index + 1];
    if (!plus?.startsWith("+++ ")) {
      errors.push(`строка ${index + 1}: после "---" ожидался "+++"`);
      index += 1;
      continue;
    }
    const newPath = cleanDiffPath(plus.slice(4).trim());
    const action: PatchAction = oldPath === "/dev/null" ? "create" : newPath === "/dev/null" ? "delete" : "update";
    const target = newPath === "/dev/null" ? oldPath : newPath;
    index += 2;
    const hunks: DiffHunk[] = [];
    while (index < lines.length && !lines[index].startsWith("--- ")) {
      const header = lines[index];
      if (header.startsWith("diff --git ")) break;
      if (!header.startsWith("@@")) {
        // Пустые строки между файлами допустимы, остальное — мусор.
        if (header.trim() !== "") {
          errors.push(`строка ${index + 1}: ожидался заголовок хунка @@, получено "${header.slice(0, 80)}"`);
        }
        index += 1;
        continue;
      }
      const parsed = HUNK_RE.exec(header);
      if (!parsed) {
        errors.push(`строка ${index + 1}: неверный заголовок хунка`);
        index += 1;
        continue;
      }
      const hunk: DiffHunk = {
        oldStart: Number(parsed[1]),
        oldCount: parsed[2] === undefined ? 1 : Number(parsed[2]),
        newStart: Number(parsed[3]),
        newCount: parsed[4] === undefined ? 1 : Number(parsed[4]),
        lines: [],
      };
      index += 1;
      while (index < lines.length && !lines[index].startsWith("@@") && !lines[index].startsWith("--- ")) {
        const hunkLine = lines[index];
        if (hunkLine.startsWith("diff --git ")) break;
        if (hunkLine.startsWith("\\ No newline")) {
          index += 1;
          continue;
        }
        const kind = hunkLine[0];
        if (kind === " " || kind === "-" || kind === "+") {
          hunk.lines.push({ kind, text: hunkLine.slice(1) });
          index += 1;
          continue;
        }
        if (hunkLine === "") {
          // Git иногда опускает пробел у пустой контекстной строки.
          hunk.lines.push({ kind: " ", text: "" });
          index += 1;
          continue;
        }
        errors.push(`строка ${index + 1}: неверная строка хунка "${hunkLine.slice(0, 80)}"`);
        index += 1;
      }
      const oldActual = hunk.lines.filter((item) => item.kind !== "+").length;
      const newActual = hunk.lines.filter((item) => item.kind !== "-").length;
      if (oldActual !== hunk.oldCount || newActual !== hunk.newCount) {
        errors.push(
          `хунк @@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@: ` +
            `фактически строк ${oldActual}/${newActual}`,
        );
      }
      hunks.push(hunk);
    }
    if (hunks.length === 0) errors.push(`файл ${target}: нет ни одного хунка`);
    files.push({ path: target, action, hunks });
  }
  if (files.length === 0) errors.push("в diff не найден ни один файл (---/+++)");
  return { files, errors };
}

function applyHunks(original: string, hunks: DiffHunk[]): { content: string | null; errors: string[] } {
  const split = splitText(original);
  const output: string[] = [];
  const errors: string[] = [];
  let cursor = 0;
  for (const hunk of hunks) {
    const start = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    if (start < cursor || start > split.lines.length) {
      errors.push(`хунк начинается на строке ${hunk.oldStart}, но файл уже на ${cursor + 1}`);
      continue;
    }
    while (cursor < start) output.push(split.lines[cursor++]);
    for (const line of hunk.lines) {
      if (line.kind === "+") {
        output.push(line.text);
        continue;
      }
      if (cursor >= split.lines.length) {
        errors.push(`хунк ссылается на строку ${cursor + 1}, которой нет в файле`);
        break;
      }
      if (split.lines[cursor] !== line.text) {
        errors.push(`строка ${cursor + 1}: ожидалось "${line.text}", получено "${split.lines[cursor]}"`);
        break;
      }
      if (line.kind === " ") output.push(line.text);
      cursor += 1;
    }
  }
  while (cursor < split.lines.length) output.push(split.lines[cursor++]);
  return { content: output.length === 0 ? "" : joinText(output, split.eol, split.trailing), errors };
}

/** Разбирает EDIT_OPS JSON в памяти; пути ещё не валидируются. */
export function parseEditOps(body: string): { ops: EditOperation[]; errors: string[] } {
  const parsed = tryJson(body);
  const errors: string[] = [];
  let rawOps: unknown = parsed;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    rawOps = record.ops ?? record.operations ?? record.edits;
  }
  if (!Array.isArray(rawOps) || rawOps.length === 0) {
    return { ops: [], errors: ["EDIT_OPS должен быть непустым массивом операций или объектом с полем ops"] };
  }
  const ops: EditOperation[] = [];
  rawOps.forEach((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`операция ${index + 1}: ожидался объект`);
      return;
    }
    const record = raw as Record<string, unknown>;
    const target = record.path ?? record.file ?? record.filename;
    if (typeof target !== "string" || !target.trim()) {
      errors.push(`операция ${index + 1}: отсутствует path`);
      return;
    }
    const rawAction = record.op ?? record.type ?? record.action;
    const actionRaw = (typeof rawAction === "string" ? rawAction : "").toLowerCase();
    const action = actionRaw === "modify" ? "update" : actionRaw;
    if (!["create", "update", "write", "delete"].includes(action)) {
      errors.push(`операция ${index + 1}: неизвестное действие "${actionRaw || "(пусто)"}"`);
      return;
    }
    const contentRaw = record.content ?? record.text ?? record.data ?? record.newContent;
    const content = typeof contentRaw === "string" ? contentRaw : undefined;
    const replacements: { oldText: string; newText: string }[] = [];
    if (Array.isArray(record.edits)) {
      for (const edit of record.edits) {
        if (!edit || typeof edit !== "object" || Array.isArray(edit)) continue;
        const item = edit as Record<string, unknown>;
        const oldText = item.oldText ?? item.old ?? item.find;
        const newText = item.newText ?? item.new ?? item.replace;
        if (typeof oldText === "string" && typeof newText === "string" && oldText.length > 0) {
          replacements.push({ oldText, newText });
        }
      }
    }
    const singleOld = record.oldText ?? record.old ?? record.find;
    const singleNew = record.newText ?? record.new ?? record.replace;
    if (typeof singleOld === "string" && typeof singleNew === "string" && singleOld.length > 0) {
      replacements.push({ oldText: singleOld, newText: singleNew });
    }
    if (action === "create" || action === "write") {
      if (content === undefined) {
        errors.push(`операция ${index + 1}: для ${action} нужен content`);
        return;
      }
    }
    if (action === "update" && content === undefined && replacements.length === 0) {
      errors.push(`операция ${index + 1}: для update нужен content или oldText/newText`);
      return;
    }
    ops.push({
      path: target.trim(),
      action: action as PatchAction,
      ...(content !== undefined ? { content } : {}),
      replacements,
    });
  });
  return { ops, errors };
}

function pathKey(value: string): string {
  return process.platform === "win32" ? value.replace(/\//g, "\\").toLowerCase() : value;
}

function validatePaths(
  items: { path: string }[],
  options: PatchContractOptions,
): { paths: string[]; errors: string[] } {
  const basePolicy = normalizeWriteScopePolicy(options.writeScope, options.cwd);
  const policy = options.allowOutside ? { ...basePolicy, allowOutside: true } : basePolicy;
  const paths: string[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const decision = checkWriteScope({ target: item.path, policy, baseDir: options.cwd });
    if (!decision.allowed || !decision.resolvedPath) {
      errors.push(`путь ${item.path}: ${decision.detail}`);
      continue;
    }
    const key = pathKey(decision.resolvedPath);
    if (seen.has(key)) {
      errors.push(`путь ${item.path}: дубликат в одном патче`);
      continue;
    }
    seen.add(key);
    paths.push(decision.resolvedPath);
  }
  return { paths, errors };
}

async function fileExists(target: string): Promise<boolean> {
  try {
    const stat = await fs.stat(target);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function planFiles(
  format: PatchFormat,
  body: string,
  options: PatchContractOptions,
): Promise<{ files: PlannedFile[]; errors: string[] }> {
  const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? DEFAULT_PATCH_MAX_FILES));
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_PATCH_MAX_BYTES));
  const errors: string[] = [];
  const files: PlannedFile[] = [];

  if (format === "patch") {
    const parsed = parseUnifiedDiff(body);
    errors.push(...parsed.errors);
    if (errors.length > 0) return { files, errors };
    if (parsed.files.length > maxFiles) {
      return { files, errors: [`файлов ${parsed.files.length}, максимум ${maxFiles}`] };
    }
    const validated = validatePaths(parsed.files, options);
    errors.push(...validated.errors);
    if (errors.length > 0) return { files, errors };
    for (let index = 0; index < parsed.files.length; index += 1) {
      const item = parsed.files[index];
      const target = validated.paths[index];
      const exists = await fileExists(target);
      if (item.action === "create" && exists) {
        errors.push(`create ${item.path}: файл уже существует`);
        continue;
      }
      if ((item.action === "update" || item.action === "delete") && !exists) {
        errors.push(`${item.action} ${item.path}: файл не найден`);
        continue;
      }
      let original = "";
      if (exists) original = await fs.readFile(target, "utf8");
      const applied = applyHunks(original, item.hunks);
      if (applied.errors.length > 0) {
        errors.push(...applied.errors.map((error) => `${item.path}: ${error}`));
        continue;
      }
      if (item.action === "delete" && applied.content !== "") {
        errors.push(`delete ${item.path}: после удаления остались строки`);
        continue;
      }
      const content = item.action === "delete" ? null : applied.content;
      if (content !== null && Buffer.byteLength(content, "utf8") > maxBytes) {
        errors.push(`${item.path}: больше ${maxBytes} байт`);
        continue;
      }
      if (content?.includes("\0")) {
        errors.push(`${item.path}: бинарный/NUL-контент запрещён`);
        continue;
      }
      files.push({ path: target, action: item.action, content, original: exists ? original : null });
    }
    return { files, errors };
  }

  const parsed = parseEditOps(body);
  errors.push(...parsed.errors);
  if (errors.length > 0) return { files, errors };
  if (parsed.ops.length > maxFiles) {
    return { files, errors: [`операций ${parsed.ops.length}, максимум ${maxFiles}`] };
  }
  const validated = validatePaths(parsed.ops, options);
  errors.push(...validated.errors);
  if (errors.length > 0) return { files, errors };
  for (let index = 0; index < parsed.ops.length; index += 1) {
    const op = parsed.ops[index];
    const target = validated.paths[index];
    const exists = await fileExists(target);
    if (op.action === "create" && exists) {
      errors.push(`create ${op.path}: файл уже существует`);
      continue;
    }
    if ((op.action === "update" || op.action === "delete") && !exists) {
      errors.push(`${op.action} ${op.path}: файл не найден`);
      continue;
    }
    const original: string | null = exists ? await fs.readFile(target, "utf8") : null;
    let content: string | null;
    if (op.action === "delete") {
      content = null;
    } else if (op.action === "create" || op.action === "write" || op.content !== undefined) {
      content = op.content ?? "";
    } else {
      content = original ?? "";
      for (const replacement of op.replacements) {
        const occurrences = content.split(replacement.oldText).length - 1;
        if (occurrences !== 1) {
          errors.push(`${op.path}: oldText должен встречаться ровно один раз, найдено ${occurrences}`);
          content = null;
          break;
        }
        content = content.replace(replacement.oldText, replacement.newText);
      }
      if (content === null) continue;
    }
    if (content !== null && Buffer.byteLength(content, "utf8") > maxBytes) {
      errors.push(`${op.path}: больше ${maxBytes} байт`);
      continue;
    }
    if (content?.includes("\0")) {
      errors.push(`${op.path}: бинарный/NUL-контент запрещён`);
      continue;
    }
    files.push({ path: target, action: op.action, content, original });
  }
  return { files, errors };
}

function tempPath(target: string, index: number): string {
  const dir = path.dirname(target);
  return path.join(dir, `.agent-steward-patch-${process.pid}-${Date.now()}-${index}.tmp`);
}

async function replaceFile(target: string, content: string, index: number): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const tmp = tempPath(target, index);
  await fs.writeFile(tmp, content, "utf8");
  try {
    await fs.rename(tmp, target);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    if (process.platform === "win32") {
      await fs.rm(target, { force: true });
      await fs.writeFile(target, content, "utf8");
      return;
    }
    throw error;
  }
}

async function applyPlanned(
  files: PlannedFile[],
): Promise<{ applied: PatchFileResult[]; errors: string[]; partial: boolean }> {
  const applied: PatchFileResult[] = [];
  const written: PlannedFile[] = [];
  try {
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      if (file.content === null) {
        await fs.rm(file.path, { force: false });
      } else {
        await replaceFile(file.path, file.content, index);
      }
      written.push(file);
      applied.push({
        path: file.path,
        action: file.action,
        bytes: file.content === null ? 0 : Buffer.byteLength(file.content, "utf8"),
      });
    }
    return { applied, errors: [], partial: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const rollbackErrors: string[] = [];
    for (const file of written.reverse()) {
      try {
        if (file.original === null) {
          await fs.rm(file.path, { force: true });
        } else {
          await replaceFile(file.path, file.original, 0);
        }
      } catch (rollbackError) {
        rollbackErrors.push(
          `${file.path}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        );
      }
    }
    const errors = [...rollbackErrors, `запись не удалась: ${message}`];
    return { applied, errors, partial: rollbackErrors.length > 0 };
  }
}

function buildResult(
  status: PatchApplyStatus,
  format: PatchFormat | null,
  files: string[],
  applied: PatchFileResult[],
  errors: string[],
  reason?: string,
): PatchApplyResult {
  const result: PatchApplyResult = {
    status,
    format,
    files,
    applied,
    errors,
    ...(reason ? { reason } : {}),
  };
  if (status === "rejected" || status === "partial") result.repairPrompt = buildPatchRepairPrompt(result);
  return result;
}

/** Применяет PATCH/EDIT_OPS из текста модели. При ошибке FS не меняется. */
export async function applyPatchContractFromText(
  text: string,
  options: PatchContractOptions,
): Promise<PatchApplyResult> {
  const blocks = extractPatchBlocks(text);
  if (blocks.length === 0) {
    const fallback = extractPatchBlock(text);
    if (!fallback) return buildResult("no_patch", null, [], [], []);
    blocks.push(fallback);
  }
  if (blocks.length > 1) {
    return buildResult(
      "rejected",
      blocks[0].format,
      [],
      [],
      ["найден более одного PATCH/EDIT_OPS блока; верните ровно один"],
    );
  }
  const block = blocks[0];
  const planned = await planFiles(block.format, block.body, options);
  if (planned.errors.length > 0 || planned.files.length === 0) {
    return buildResult(
      "rejected",
      block.format,
      [],
      [],
      planned.errors.length > 0 ? planned.errors : ["патч не содержит изменений"],
    );
  }
  const written = await applyPlanned(planned.files);
  if (written.errors.length > 0) {
    return buildResult(
      written.partial ? "partial" : "rejected",
      block.format,
      written.applied.map((item) => item.path),
      written.applied,
      written.errors,
      written.partial
        ? "часть файлов не удалось откатить; проверьте рабочее дерево"
        : "изменения не применены, файлы восстановлены",
    );
  }
  return buildResult(
    "applied",
    block.format,
    written.applied.map((item) => item.path),
    written.applied,
    [],
  );
}

/** Текст модели → строка для парсера (объекты сериализуются). */
export function patchOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (output === undefined || output === null) return "";
  try {
    return JSON.stringify(output);
  } catch {
    return "[unserializable output]";
  }
}

/** Инструкция, которая добавляется в промпт при включённом diff-first. */
export function buildPatchContractInstruction(): string {
  return [
    `${PATCH_PROMPT_MARKER}: верни изменения ТОЛЬКО одним fenced-блоком, без текста после него.`,
    "",
    "Для правки существующих файлов используй unified diff:",
    "```patch",
    "--- a/src/file.ts",
    "+++ b/src/file.ts",
    "@@ -1,2 +1,2 @@",
    " старая строка",
    "-удаляемая строка",
    "+новая строка",
    "```",
    "",
    "Для создания/удаления/точечных замен допустим EDIT_OPS:",
    "```json",
    '{"ops":[{"op":"update","path":"src/file.ts","oldText":"старое","newText":"новое"}]}',
    "```",
    "",
    "Правила: только относительные пути внутри SCOPE; не более одного блока; не пиши объяснения вне блока.",
  ].join("\n");
}

/** Prompt одной repair-попытки после отклонённого патча. */
export function buildPatchRepairPrompt(result: PatchApplyResult): string {
  const errors = result.errors.length > 0 ? result.errors : ["неизвестная ошибка разбора"];
  return [
    "ST-129.13: предыдущий PATCH/EDIT_OPS отклонён, файлы не изменены.",
    "Исправь ошибки и верни ТОЛЬКО один корректный fenced-блок:",
    ...errors.map((error) => `- ${error}`),
    "",
    buildPatchContractInstruction(),
  ].join("\n");
}

/** Короткий человекочитаемый итог для лога/истории. */
export function formatPatchResult(result: PatchApplyResult): string {
  if (result.status === "no_patch") return "ST-129.13: PATCH/EDIT_OPS не найден";
  if (result.status === "applied") {
    return `ST-129.13: применён ${result.format} (${result.files.length} файл(ов))`;
  }
  const reason = result.reason ?? result.errors.join("; ") ?? "ошибка";
  return `ST-129.13: ${result.status} ${result.format ?? ""} — ${reason}`.trim();
}
