/**
 * ST-52: установка плагина одной командой.
 *
 * Модуль намеренно живёт в `src/`, а не в `src/core/`: он не меняет ядро и не
 * попадает под счётчики модулей в docs/ARCHITECTURE-DIAGRAMS.md (DS-5.3).
 * Логика чистая: ни сети, ни записи, ни чтения process.env внутри — всё это
 * делает CLI, а здесь только план, проверка версии Node и идемпотентная правка
 * opencode.jsonc с сохранением комментариев.
 */
import path from "node:path";

/** Нижняя граница совпадает с package.json#engines.node и CI-пином 26.4.0. */
export const MIN_NODE_VERSION = "26.4.0";
/** npm-имя пакета; его же пишем в конфиг OpenCode. */
export const INSTALL_PACKAGE = "agent-steward";
/** Команда, которую пользователь вводит в терминале. */
export const ONE_COMMAND = "npx -y agent-steward@latest install";

export type OpenCodeLine = "v1" | "v2";
export type ConfigKey = "plugin" | "plugins";

export interface InstallPlanOptions {
  nodeVersion?: string;
  opencodeLine?: OpenCodeLine;
  configPath?: string;
  cwd?: string;
}

export interface InstallPlan {
  ok: boolean;
  /** Канонический вызов npm — именно он исполняется в не-dry-run режиме. */
  command: string[];
  displayCommand: string;
  oneCommand: string;
  env: { npm_config_engine_strict: string };
  configKey: ConfigKey;
  configPath: string;
  nodeVersion: string;
  checks: string[];
  nextSteps: string[];
  reason?: string;
}

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
}

/** Разбирает `v26.4.0`, `26.4.0-rc.1` и `26.4.0+build`; возвращает null для мусора. */
export function parseNodeVersion(value: string | null | undefined): ParsedVersion | null {
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?\s*$/.exec(value ?? "");
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

/** Node 26.4.0 и новее подходят; неразбираемая версия честно не проходит. */
export function isNodeSupported(value: string | null | undefined): boolean {
  const parsed = parseNodeVersion(value);
  if (!parsed) return false;
  const min = parseNodeVersion(MIN_NODE_VERSION)!;
  if (parsed.major !== min.major) return parsed.major > min.major;
  if (parsed.minor !== min.minor) return parsed.minor > min.minor;
  return parsed.patch >= min.patch;
}

/**
 * Определяет линию OpenCode по версии (`2.2.7`, `v1.19.5`) или по уже
 * существующему ключу в тексте конфига. Неизвестный ввод считается V2 —
 * это текущая линия; `--line 1` в CLI позволяет явно выбрать V1.
 */
export function detectOpenCodeLine(input: string | null | undefined): OpenCodeLine {
  const text = String(input ?? "").trim();
  const version = /^v?(\d+)\.\d+(?:\.\d+)?(?:[-+].*)?$/.exec(text);
  if (version) return Number(version[1]) >= 2 ? "v2" : "v1";
  if (/"plugins"\s*:/.test(text)) return "v2";
  if (/"plugin"\s*:/.test(text)) return "v1";
  return "v2";
}

function configKeyFor(line: OpenCodeLine): ConfigKey {
  return line === "v1" ? "plugin" : "plugins";
}

/**
 * План установки: `--engine-strict` задаётся и флагом, и env-переменной,
 * чтобы npm не «смягчил» требование Node через пользовательский .npmrc.
 */
export function buildInstallPlan(options: InstallPlanOptions = {}): InstallPlan {
  const cwd = options.cwd ?? process.cwd();
  const nodeVersion = options.nodeVersion ?? process.version;
  const opencodeLine = options.opencodeLine ?? "v2";
  const configKey = configKeyFor(opencodeLine);
  const configPath = path.resolve(cwd, options.configPath ?? "opencode.jsonc");
  const ok = isNodeSupported(nodeVersion);
  const command = ["npm", "install", "--engine-strict", INSTALL_PACKAGE];
  const checks = [
    `Node.js ${nodeVersion}: ${ok ? `>= ${MIN_NODE_VERSION}` : `< ${MIN_NODE_VERSION}`}`,
    `npm install --engine-strict ${INSTALL_PACKAGE} (npm_config_engine_strict=true)`,
    `${path.basename(configPath)}: "${configKey}": ["${INSTALL_PACKAGE}"]`,
  ];
  const nextSteps = [
    opencodeLine === "v2"
      ? "V2: выполните /reload в OpenCode, если плагин не подхватился автоматически."
      : "V1: перезапустите OpenCode после правки конфигурации.",
    `Проверьте установку: npx -y ${INSTALL_PACKAGE}@latest install --dry-run`,
  ];
  return {
    ok,
    command,
    displayCommand: command.join(" "),
    oneCommand: ONE_COMMAND,
    env: { npm_config_engine_strict: "true" },
    configKey,
    configPath,
    nodeVersion,
    checks,
    nextSteps,
    reason: ok
      ? undefined
      : `Требуется Node.js >= ${MIN_NODE_VERSION}, обнаружен ${nodeVersion}. Обновите Node и повторите команду.`,
  };
}

function escaped(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function arrayHasPackage(arrayBody: string, pkg: string): boolean {
  return new RegExp(`["']${escaped(pkg)}["']`).test(arrayBody);
}

/** Добавляет пакет в уже найденный массив ключа, не трогая остальной текст. */
function addToArray(matchText: string, pkg: string): string {
  const close = matchText.lastIndexOf("]");
  if (close === -1) return matchText;
  const before = matchText.slice(0, close);
  if (arrayHasPackage(before, pkg)) return matchText;
  const trimmed = before.replace(/\s+$/, "");
  const trailing = before.slice(trimmed.length);
  const lastLine = trimmed.split("\n").pop() ?? "";
  const commentAt = Math.min(
    ...[lastLine.indexOf("//"), lastLine.indexOf("/*")].filter((index) => index >= 0),
  );
  // Не дописываем пакет в строковый комментарий: закрываем предыдущий элемент
  // запятой до комментария и переносим пакет на новую строку с тем же отступом.
  if (Number.isFinite(commentAt)) {
    const indent = /^[ \t]*/.exec(lastLine)?.[0] ?? "  ";
    const head = trimmed.slice(0, trimmed.length - lastLine.length);
    const lineCode = lastLine.slice(0, commentAt).replace(/\s+$/, "");
    const lineComment = lastLine.slice(commentAt);
    if (!lineCode) return `${trimmed}\n${indent}"${pkg}"${trailing}]`;
    const separator = lineCode.endsWith(",") ? "" : ",";
    return `${head}${lineCode}${separator} ${lineComment}\n${indent}"${pkg}"${trailing}]`;
  }
  const withPackage = trimmed.endsWith("[") ? `${trimmed}"${pkg}"` : `${trimmed}, "${pkg}"`;
  return `${withPackage}]`;
}

function replaceRange(text: string, start: number, end: number, value: string): string {
  return `${text.slice(0, start)}${value}${text.slice(end)}`;
}

/** Находит закрывающую скобку верхнего объекта, пропуская строки и комментарии. */
function findTopLevelCloseBrace(text: string, openBrace: number): number {
  let depth = 0;
  let quote: string | null = null;
  let lineComment = false;
  let blockComment = false;
  for (let index = openBrace; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (lineComment) {
      if (char === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "/" && next === "/") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** Вставляет новый ключ сразу после взаимной скобки верхнего объекта. */
function insertKey(text: string, key: ConfigKey, pkg: string): string {
  const brace = text.indexOf("{");
  if (brace === -1) return text;
  const close = findTopLevelCloseBrace(text, brace);
  const entry = `"${key}": ["${pkg}"]`;
  if (close === -1) return `${text.slice(0, brace + 1)}\n  ${entry}\n${text.slice(brace + 1)}`;
  const inner = text.slice(brace + 1, close);
  if (inner.trim() === "") {
    return `${text.slice(0, brace + 1)}\n  ${entry}\n${text.slice(close)}`;
  }
  return `${text.slice(0, brace + 1)}\n  ${entry},${inner}${text.slice(close)}`;
}

/**
 * Идемпотентно добавляет пакет в `opencode.jsonc`.
 *
 * - если ключ нужной линии уже есть — дописываем пакет в его массив;
 * - если есть только ключ другой линии — переименовываем его (комментарии
 *   вокруг сохраняются) и добавляем пакет;
 * - если ключей нет — вставляем новый ключ в верхний объект.
 * Повторный вызов на уже изменённом тексте возвращает его без изменений.
 */
export function applyConfigEntry(
  jsoncText: string,
  key: ConfigKey,
  pkg: string = INSTALL_PACKAGE,
): string {
  if (typeof jsoncText !== "string" || !jsoncText.includes("{")) return jsoncText;
  const pattern = /"(plugins|plugin)"\s*:\s*\[([^\]]*)\]/g;
  const matches = [...jsoncText.matchAll(pattern)];
  const target = matches.find((match) => match[1] === key);
  if (target) {
    const start = target.index ?? 0;
    return replaceRange(
      jsoncText,
      start,
      start + target[0].length,
      addToArray(target[0], pkg),
    );
  }
  const other = matches.find((match) => match[1] !== key);
  if (other) {
    const start = other.index ?? 0;
    const renamed = other[0].replace(`"${other[1]}"`, `"${key}"`);
    return replaceRange(jsoncText, start, start + other[0].length, addToArray(renamed, pkg));
  }
  return insertKey(jsoncText, key, pkg);
}

function quotePath(value: string): string {
  return /\s/.test(value) ? JSON.stringify(value) : value;
}

/** Человекочитаемая команда для README и вывода CLI. */
export function renderOneCommandInstall(
  options: { line?: OpenCodeLine; config?: string; dryRun?: boolean } = {},
): string {
  const parts = [ONE_COMMAND];
  if (options.line) parts.push(`--line ${options.line === "v1" ? "1" : "2"}`);
  if (options.config) parts.push(`--config ${quotePath(options.config)}`);
  if (options.dryRun) parts.push("--dry-run");
  return parts.join(" ");
}
