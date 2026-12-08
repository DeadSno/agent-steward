/**
 * ST-121.5: декларативные write-scope маски и post-run проверка по `git diff`.
 *
 * SC-1.2 проверяет путь записи до патча, но не отвечает на вопрос, что сделать
 * с файлами, которые уже изменились за прогон: маска Cardiff SCOPE может
 * разрешить только конкретные файлы, а агент мог затронуть чужие. Здесь мы
 * сверяем фактический `git diff --name-only` с политикой записи: всё внутри
 * scope уже разрешено, выход наружу проходит только по явно объявленным
 * glob-маскам. Нарушение — сигнал `suspicious-pass` (как в ST-119.1): прогон
 * не переворачивается в error, но diffuse уходит в карантин.
 */
import { isAbsolute, relative, resolve } from "node:path";
import { matchesGlob, normalizePath } from "./glob.js";
import {
  checkWriteScope,
  normalizeWriteScopePolicy,
  type WriteScopeDecision,
  type WriteScopeReason,
} from "./permissions.js";

export const WRITE_SCOPE_MASKS_ENV = "AGENT_STEWARD_WRITE_SCOPE_MASKS";

/** Политика post-run проверки: корни записи +declared-маски выхода. */
export interface WriteScopeMaskPolicy {
  readonly allowedRoot: string;
  readonly extraRoots: readonly string[];
  readonly masks: readonly string[];
  readonly allowOutside: boolean;
  readonly configured: boolean;
}

/** Один проверенный файл из diff. */
export interface WriteScopeDiffFile {
  /** Нормализованный путь из git (POSIX-вида). */
  readonly path: string;
  readonly allowed: boolean;
  readonly reason: WriteScopeReason;
  readonly resolvedPath: string | null;
  /** Маска, которая разрешила выход вне scope (только для outside-allowed). */
  readonly mask?: string;
  readonly detail: string;
}

/** Итог post-run проверки diff. */
export interface WriteScopeDiffReport {
  readonly ok: boolean;
  readonly dir: string;
  readonly checked: number;
  readonly allowedFiles: readonly string[];
  readonly violations: readonly WriteScopeDiffFile[];
  readonly masks: readonly string[];
  readonly reason?: string;
}

/** Входные данные проверки diff. */
export interface WriteScopeDiffInput {
  /** Каталог задачи/worktree; относительно него читаются пути из git. */
  dir?: string;
  /** Вывод `git diff --name-only` или уже размеченные пути. */
  diff?: string | readonly string[] | null;
  /** Политика из scoped-конфига; если не задана — читается env. */
  policy?: unknown;
  /** Переменные окружения (инъекция для тестов). */
  env?: NodeJS.ProcessEnv;
  /** Явно заданные маски (перекрывают env). */
  masks?: readonly string[] | string | null;
}

/** Маски из env (`|`, `;` или запятая). Пустой env — пустой список. */
export function writeScopeMasks(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[WRITE_SCOPE_MASKS_ENV]?.trim();
  if (!raw) return [];
  return Array.from(
    new Set(
      raw
        .split(/[|;,]/)
        .map((item) => normalizePath(item))
        .filter(Boolean),
    ),
  );
}

/** Приводит конфиг к политике масок. Deny by default. */
export function normalizeWriteScopeMaskPolicy(
  value: unknown,
  baseDir: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): WriteScopeMaskPolicy {
  const base = normalizeWriteScopePolicy(value, baseDir);
  let masks = writeScopeMasks(env);
  if (Array.isArray(value)) {
    masks = value.map((item) => normalizePath(item)).filter(Boolean);
  } else if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const raw = obj.masks ?? obj.writeScopeMasks ?? obj.allowedOutsideMasks;
    if (Array.isArray(raw)) masks = raw.map((item) => normalizePath(item)).filter(Boolean);
    else if (typeof raw === "string" && raw.trim()) {
      masks = raw
        .split(/[|;,]/)
        .map((item) => normalizePath(item))
        .filter(Boolean);
    }
  }
  return {
    allowedRoot: base.allowedRoot,
    extraRoots: base.extraRoots,
    masks: Array.from(new Set(masks)),
    allowOutside: base.allowOutside,
    configured: base.configured || masks.length > 0,
  };
}

/** Парсит `git diff --name-only` в нормализованныеRelative-пути. */
export function writeScopeDiffPaths(diff: string | readonly string[] | null | undefined): string[] {
  const lines = Array.isArray(diff) ? diff : String(diff ?? "").split(/\r?\n/);
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const line of lines) {
    const raw = typeof line === "string" ? line.trim() : "";
    if (!raw) continue;
    const path = normalizePath(raw.replace(/^"|"$/g, ""));
    if (!path || isAbsolute(path) || path.startsWith("../") || seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
  }
  return paths;
}

function relativeToRoots(target: string, dir: string, policy: WriteScopeMaskPolicy): string | null {
  // Маски декларируются относительно каталога задачи (worktree), поэтому
  // сначала пробуем его; корни scope нужны только для их собственных файлов.
  for (const root of [dir, policy.allowedRoot, ...policy.extraRoots]) {
    const rel = normalizePath(relative(root, target));
    if (rel && !rel.startsWith("../") && !isAbsolute(rel)) return rel;
  }
  return null;
}

function decide(
  path: string,
  decision: WriteScopeDecision,
  policy: WriteScopeMaskPolicy,
  dir: string,
): WriteScopeDiffFile {
  if (decision.allowed) {
    return {
      path,
      allowed: true,
      reason: decision.reason,
      resolvedPath: decision.resolvedPath,
      detail: decision.detail,
    };
  }
  if (policy.allowOutside) {
    return {
      path,
      allowed: true,
      reason: "outside-allowed",
      resolvedPath: decision.resolvedPath,
      detail: "выход вне scope разрешён явным allowOutside",
    };
  }
  const target = resolve(dir, path);
  const rel = relativeToRoots(target, dir, policy);
  const mask = rel && rel !== ".." ? findMask(rel, policy.masks) : undefined;
  if (mask) {
    return {
      path,
      allowed: true,
      reason: "outside-allowed",
      resolvedPath: decision.resolvedPath,
      mask,
      detail: `выход вне scope разрешён маской '${mask}'`,
    };
  }
  return {
    path,
    allowed: false,
    reason: decision.reason,
    resolvedPath: decision.resolvedPath,
    detail: rel && rel !== ".." ? `${decision.detail}; маска для '${rel}' не объявлена` : decision.detail,
  };
}

function findMask(path: string, masks: readonly string[]): string | undefined {
  for (let index = 0; index < masks.length; index++) {
    const mask = masks[index];
    if (!mask || mask.startsWith("!") || !matchesGlob(path, mask)) continue;
    const excluded = masks.slice(index + 1).some((item) => item.startsWith("!") && matchesGlob(path, item.slice(1)));
    if (!excluded) return mask;
  }
  return undefined;
}

/**
 * Post-run проверка фактического diff. Чистая функция: никаких git-процессов
 * и записи файлов — diff передаётся вызывающей стороной.
 */
export function checkWriteScopeDiff(input: WriteScopeDiffInput): WriteScopeDiffReport {
  const dir = resolve(input.dir ?? process.cwd());
  const basePolicy =
    input.policy && typeof input.policy === "object" && !Array.isArray(input.policy) ? input.policy : undefined;
  const policy = normalizeWriteScopeMaskPolicy(
    input.masks != null ? { ...basePolicy, masks: input.masks } : (basePolicy ?? input.policy),
    dir,
    input.env ?? process.env,
  );
  const paths = writeScopeDiffPaths(input.diff);
  const files = paths.map((path) =>
    decide(
      path,
      checkWriteScope({
        target: path,
        policy: {
          allowedRoot: policy.allowedRoot,
          extraRoots: [...policy.extraRoots],
          allowOutside: false,
        },
        baseDir: dir,
      }),
      policy,
      dir,
    ),
  );
  const violations = files.filter((file) => !file.allowed);
  const allowedFiles = files.filter((file) => file.allowed).map((file) => file.path);
  const reason = violations.length
    ? `ST-121.5: изменены файлы вне write-scope без маски: ${violations
        .slice(0, 20)
        .map((file) => file.path)
        .join(", ")}${violations.length > 20 ? ` и ещё ${violations.length - 20}` : ""}`
    : undefined;
  return {
    ok: violations.length === 0,
    dir,
    checked: files.length,
    allowedFiles,
    violations,
    masks: [...policy.masks],
    ...(reason ? { reason } : {}),
  };
}

/** Текстовый отчёт для логов и карточки задачи. */
export function formatWriteScopeDiffReport(report: WriteScopeDiffReport): string {
  const lines = [
    "ST-121.5: post-run write-scope проверка git diff",
    `Каталог: ${report.dir}`,
    `Проверено файлов: ${report.checked}`,
    `Статус: ${report.ok ? "ok" : "suspicious-pass"}`,
  ];
  if (report.masks.length) lines.push(`Маски выхода: ${report.masks.join(", ")}`);
  if (report.violations.length) {
    lines.push("Нарушения:");
    for (const file of report.violations) lines.push(`  - ${file.path}: ${file.detail} (${file.reason})`);
  }
  if (report.reason) lines.push(report.reason);
  return lines.join("\n");
}
