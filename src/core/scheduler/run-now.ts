import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { execFileText } from "../async-shell.js";
import { createHash } from "node:crypto";
import { requestImmediateRun, FORCE_FILE_TTL_MS } from "../ps-wrapper.js";
import { isProcessAlive, parseLockToken } from "../lock.js";
import type { LockToken } from "../lock.js";
import { LOCK_DIR, STALE_LOCK_MAX_AGE_MS, sanitizeName } from "../../types.js";
import { getTask } from "../../db/tasks-repo.js";
import { createSchedulerBackend } from "./index.js";
import type { RunTaskResult, SchedulerBackend } from "./types.js";
import { recordAudit } from "../audit.js";
import { planDelegationFallback, readDelegationFailure, type DelegationFailure } from "../../delegation-contract.js";
import type { StoredHistoryRecord } from "../../db/history-repo.js";
import { parseStallFallbackModels, planStallModelRetry } from "../local-progress.js";

/**
 * PL-79 / PL-82: достаём ВЕСЬ список SCOPE-путей из промпта задачи.
 *
 * Проверка делается до создания/обновления задачи (pre-flight), чтобы
 * post-flight `git add` не падал после зелёного quality gate из-за несуществующего
 * пути, которого на самом деле никогда не было в репозитории.
 */
export function extractScopePaths(text: string): string[] {
  const line = /(?:^|\n)[^\n]*\bSCOPE\s*:\s*([^\n]*)/i.exec(text);
  if (!line) return [];
  // PL-120 / PL-144: путь — это ведущая последовательность path-подобных
  // символов (буквы/цифры/_, @, ., +, /, \, -, плюс * для glob). Кириллица
  // НЕ входит в алфавит пути: русская проза («только TEST-PLAN.md») не должна
  // трактоваться как путь и ломать pre-flight. Всё, что идёт после первого
  // иного символа (пробел, тире, кириллица), — не путь. Отсекаем хвост вида
  // "docs/FEATURES.md. Файл src/core/agents.ts — заглушка" и прекращаем разбор:
  // дальше в SCOPE путей уже нет.
  const pathRun = /^[A-Za-z0-9_@.+\/\-\\*]+/;
  // QA-PORT-17: «голые» слова в SCOPE — это проза («tp-audit-dev, branch dev.»),
  // а не пути. Путь должен содержать разделитель (/ или \) либо расширение
  // файла; иначе префлайт PL-79/PL-82 ошибочно объявляет прозу missing.
  const looksLikePath = (value: string): boolean =>
    value.includes("/") || value.includes("\\") || /\.[A-Za-z0-9]{1,8}$/.test(value);
  // ST-113.2: голый ID задачи в SCOPE (ST-86.2, PL-79, QA-D316-3) — это
  // ссылка на находку, а не путь. Раньше `.2` в `ST-86.2` проходил проверку
  // расширения, и pre-flight отклонял задачу как «несуществующий путь».
  // ID распознаём только без разделителей каталогов, чтобы `docs/ST-86.2`
  // оставался обычным (пусть и странным) путём.
  const bareTaskIdRe = /^[A-Za-z]{2,8}-(?:[A-Za-z0-9]+-)*\d+(?:\.\d+)*$/;
  const isBareTaskId = (value: string): boolean =>
    !value.includes("/") && !value.includes("\\") && bareTaskIdRe.test(value);
  const result: string[] = [];
  for (const raw of line[1].split(/[,;]/)) {
    const value = raw
      .trim()
      .replace(/^[`"'\[\]]+|[`"'\[\].]+$/g, "")
      .trim();
    const lead = pathRun.exec(value);
    if (!lead) continue;
    const candidate = lead[0].replace(/[`"'\[\].]+$/g, "").trim();
    if (candidate && looksLikePath(candidate) && !isBareTaskId(candidate)) {
      // SCOPE может содержать директории вида src/core/scheduler/*.
      result.push(candidate.endsWith("/*") || candidate.endsWith("\\*") ? candidate.slice(0, -2) : candidate);
    }
    if (lead[0] !== value) break;
  }
  return result;
}

/** PL-79 / PL-82: результат проверки SCOPE-путей на существование. */
export interface ScopeCheck {
  ok: boolean;
  /** Нормализованные пути из SCOPE. */
  paths: string[];
  /** Пути, которых нет на диске. */
  missing: string[];
  /** QA-D316-3: абсолютные пути, по которым проверялись `missing` (параллельно `missing`). */
  resolved: string[];
}

/**
 * PL-119: опции pre-flight проверки SCOPE.
 *
 * `filesCreate` — файлы, которые задача создаст в ходе выполнения. Такие пути
 * не считаются missing: требовать их существования на этапе планирования
 * бессмысленно, но после запуска `git add` их уже нужно добавлять в SCOPE.
 * Для обратной совместимости вместо объекта можно передать сразу массив —
 * он трактуется как `filesCreate`.
 */
export interface ScopeCheckOptions {
  filesCreate?: string[];
  /**
   * QA-PORT-2: явный флаг «все SCOPE-пути могут быть созданы задачей».
   * Полезен, когда намерение создания выражено не текстом промпта.
   */
  allowCreate?: boolean;
  /**
   * QA-PORT-2: распознавать в промпте фразы «создай файл X» / «new file X»
   * и считать такой SCOPE-путь ожидаемо создаваемым. По умолчанию включено;
   * `false` возвращает строгое поведение PL-79/PL-82.
   */
  recognizeCreateIntent?: boolean;
}

/**
 * QA-PORT-2: цель создания файла, прямо выраженная в промпте.
 *
 * Разбираем только предложения с явным глаголом создания; пути берём из того
 * же предложения, чтобы «создай docs/new.md» работало, а случайное упоминание
 * SCOPE без глагола — нет. Отрицания («не создавай», "do not create") не
 * считаются намерением создать файл.
 */
export function extractCreateIntentPaths(prompt: string): string[] {
  const createVerb =
    /(?:созда(?:й|ть|ём|ете|л|ли|в)?|нов(?:ый|ая|ое)\s+файл|добав(?:ь|ить)\s+файл|create|new\s+file)(?=\s|$|[.,:;!?])/iu;
  const negation = /(?:^|\s)(?:не|not|never|dont|don't)\s+(?:созда|добав|create|add)/iu;
  const pathLike = /[A-Za-z0-9_@.+\/\\-]+/g;
  // QA-HYB-2: shell fragments in a create segment (/c, /J from `mklink /J`,
  // \node_modules, node_modules/dist) were taken for expected files and
  // downgraded a successful run to partial (ST-65.32). An explicit path is
  // one with an extension in the last segment, or an absolute path; a
  // relative path without an extension is too often environment prose, not
  // a creation target. Extensionless targets can still be passed explicitly
  // via filesCreate.
  const isExplicitPath = (token: string): boolean => {
    if (!token || token.startsWith("-")) return false;
    const segments = token.split(/[/\\]+/).filter(Boolean);
    if (segments.length === 0) return false;
    const rooted = token.startsWith("/") || token.startsWith("\\");
    if (rooted && (segments.length < 2 || segments[0].length === 1)) return false;
    const windowsAbsolute = /^[A-Za-z]:[/\\]/.test(token);
    const base = segments[segments.length - 1];
    if (/^.+\.[A-Za-z0-9]{1,8}$/.test(base)) return true;
    return windowsAbsolute || rooted;
  };
  const result: string[] = [];
  // Точку НЕ используем как разделитель: она часть расширения файла (foo.md).
  for (const segment of prompt.split(/[\r\n]+|[!?;]+/)) {
    if (!createVerb.test(segment) || negation.test(segment)) continue;
    for (const match of segment.matchAll(pathLike)) {
      const token = match[0].replace(/^[.]+|[.]+$/g, "");
      // Путь должен быть явным: расширение в последнем сегменте или абсолютный.
      if (!isExplicitPath(token)) continue;
      if (!result.includes(token)) result.push(token);
    }
  }
  return result;
}

/** PL-119: один и тот же ключ для SCOPE-пути и создаваемого файла. */
function scopePathKey(item: string, root: string): string {
  const resolved = path.isAbsolute(item) ? item : path.resolve(root || process.cwd(), item);
  return path.normalize(resolved).split(path.sep).join("/");
}

export function validateScopePaths(paths: string[], root: string, opts?: ScopeCheckOptions | string[]): ScopeCheck {
  // QA-PORT-2: явный флаг разрешает любые отсутствующие SCOPE-пути (например,
  // намерение создания expressed не текстом промпта).
  if (!Array.isArray(opts) && opts?.allowCreate === true) {
    return { ok: true, paths, missing: [], resolved: [] };
  }
  const filesCreate = Array.isArray(opts) ? opts : opts?.filesCreate;
  const created = new Set((filesCreate ?? []).map((item) => scopePathKey(item, root)));
  // QA-D316-3: тот же резолв, что и при проверке существования, чтобы `resolved`
  // показывал именно тот абсолютный путь, по которому файл искался.
  const resolvePath = (item: string): string =>
    path.isAbsolute(item) ? item : path.resolve(root || process.cwd(), item);
  const missing = paths.filter((item) => {
    // PL-119: create-intent — файл ещё не существует, но это ожидаемо.
    if (created.has(scopePathKey(item, root))) return false;
    return !fsSync.existsSync(resolvePath(item));
  });
  return { ok: missing.length === 0, paths, missing, resolved: missing.map(resolvePath) };
}

/** PL-79 / PL-82 / PL-119: pre-flight проверка SCOPE из промпта задачи. */
export function preflightScope(prompt: string, root: string, opts?: ScopeCheckOptions | string[]): ScopeCheck {
  const options: ScopeCheckOptions = Array.isArray(opts) ? { filesCreate: opts } : (opts ?? {});
  // QA-PORT-2: «создай новый файл X» + «SCOPE: X» — X ещё не существует, но
  // это ожидаемо. Объединяем с явным filesCreate; strict-режим можно вернуть
  // через recognizeCreateIntent: false.
  const inferred = options.recognizeCreateIntent === false ? [] : extractCreateIntentPaths(prompt);
  return validateScopePaths(extractScopePaths(prompt), root, {
    ...options,
    filesCreate: [...(options.filesCreate ?? []), ...inferred],
  });
}

/** PL-77: решение о параллельном запуске и изоляции worktree. */
export interface ParallelPlan {
  allowed: boolean;
  reason: string | null;
  /** true — каждый агент работает в собственном worktree. */
  worktree: boolean;
  /** Стабильный ключ worktree задачи. */
  worktreeKey: string;
}

/**
 * PL-77: не даём нескольким агентам писать в один worktree и держим
 * maxConcurrent. При maxConcurrent !== 1 (параллель возможна) worktree
 * включается принудительно: в general worktree агенты перезаписывают правки
 * друг друга и post-flight видит чужой diff.
 */
export function planParallelExecution(input: {
  maxConcurrent?: number;
  runningCount?: number;
  worktree?: boolean;
  taskName: string;
}): ParallelPlan {
  const max = Number.isFinite(input.maxConcurrent) ? Number(input.maxConcurrent) : undefined;
  const running = Math.max(0, Number(input.runningCount) || 0);
  const worktreeKey =
    input.taskName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9а-яё_-]+/gi, "-")
      .replace(/^-+|-+$/g, "") || "task";
  const allowed = !(max !== undefined && max > 0 && running >= max);
  const parallel = max === 0 || (max !== undefined && max > 1);
  return {
    allowed,
    // ST-128.7: явный worktree:false больше не переопределяется набором
    // maxConcurrent. Параллель допускается только через PL-106 в точке запуска:
    // planRuntimeIsolation() не пустит два не-изолированных прогона в один
    // checkout. undefined сохраняет старое поведение (авто-worktree).
    worktree: input.worktree === false ? false : input.worktree === true || parallel,
    worktreeKey,
    reason: allowed ? null : `maxConcurrent=${max} достигнут: запущено ${running}. Задача пропущена.`,
  };
}

/** PL-106: решение о запуске, когда в одном чек-ауте уже идёт агент. */
export interface RuntimeIsolationPlan {
  allowed: boolean;
  reason: string | null;
  isolated: boolean;
}

/**
 * PL-106: несколько задач, запущенных одновременно без worktree, пишут в
 * один и тот же checkout (реальный случай 23.11.2026 — 4 агента, 585с смерти
 * и loss правок). Creation-time план учитывает только maxConcurrent и не
 * защищает от ручных запусков и кэтч-апа, поэтому проверка повторяется в
 * точке запуска. Задача с worktree: true изолирована и может идти вместе
 * с другими; остальные — только по одной на чек-аут (каталог задачи).
 */
export function planRuntimeIsolation(input: {
  activeNonIsolated: number;
  worktree?: boolean;
  taskName: string;
}): RuntimeIsolationPlan {
  const isolated = input.worktree === true;
  const active = Math.max(0, Number(input.activeNonIsolated) || 0);
  const allowed = isolated || active === 0;
  return {
    allowed,
    isolated,
    reason: allowed
      ? null
      : "PL-106: уже запущена другая задача без worktree в этом чек-ауте. " +
        "Дождитесь её завершения или создайте задачу с worktree: true (" +
        input.taskName +
        ").",
  };
}

/**
 * QA-ERROR-STREAK: терминальная серия ошибок снимает задачу с расписания.
 * Порог по умолчанию — 3 подряд; 0 отключает авто-паузу (fail-open для
 * пользовательских сценариев, где cron должен продолжать попытки).
 */
export const DEFAULT_ERROR_STREAK_PAUSE = 3;

export function shouldPauseAfterConsecutiveErrors(
  streak: number,
  threshold: number = DEFAULT_ERROR_STREAK_PAUSE,
): boolean {
  const limit = Number.isFinite(threshold) ? Math.floor(threshold) : DEFAULT_ERROR_STREAK_PAUSE;
  if (limit <= 0) return false;
  return Number.isFinite(streak) && streak >= limit;
}

/** PL-99: признак уже закрытой находки. */
export interface StaleVerdict {
  stale: boolean;
  reason: string;
  action: "disable" | "reschedule" | null;
}

/**
 * PL-99: находка считается stale, если её ID есть в CHANGELOG (или в git diff
 * CHANGELOG/ROADMAP) и её больше нет в открытом ROADMAP. Такую задачу нужно
 * отключить/перепланировать до запуска, а не после зелёного гейта.
 */
export function detectStaleTask(input: {
  id: string;
  roadmap?: string;
  changelog?: string;
  gitDiff?: string;
}): StaleVerdict {
  const id = input.id.trim().toUpperCase();
  if (!/^PL-\d+$/.test(id)) {
    return { stale: false, reason: "ID находки не распознан", action: null };
  }
  const roadmap = input.roadmap ?? "";
  const changelog = input.changelog ?? "";
  const gitDiff = input.gitDiff ?? "";
  // QW-8: includes("PL-1") матчился внутри PL-10/PL-100, из-за чего закрытая
  // находка считалась открытой. Ищем ID только по границам слова.
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const idPattern = new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`);
  const inRoadmap = idPattern.test(roadmap);
  const inChangelog = idPattern.test(changelog);
  const inDiff = idPattern.test(gitDiff);
  if (!inRoadmap && (inChangelog || inDiff)) {
    return {
      stale: true,
      reason: `${id} закрыт(а) в CHANGELOG/diff и отсутствует в ROADMAP`,
      action: "disable",
    };
  }
  return { stale: false, reason: "находка всё ещё открыта", action: null };
}

/** PL-99: читает ROADMAP/CHANGELOG и git diff задачи перед запуском. */
async function checkStaleTaskBeforeRun(taskName: string, checkoutRoot?: string): Promise<StaleVerdict | null> {
  let definition: ReturnType<typeof getTask>;
  try {
    definition = getTask(taskName);
  } catch {
    return null;
  }
  if (!definition) return null;
  const id = [definition.name, definition.prompt].map((text) => /\bPL-\d+\b/i.exec(text ?? "")?.[0]).find(Boolean);
  if (!id) return null;
  const root = checkoutRoot || definition.workingDirectory?.trim() || process.cwd();
  const [roadmap, changelog] = await Promise.all([
    fs.readFile(path.join(root, "ROADMAP.md"), "utf8").catch(() => ""),
    fs.readFile(path.join(root, "CHANGELOG.md"), "utf8").catch(() => ""),
  ]);
  let gitDiff = "";
  try {
    // ST-85.1: асинхронный git diff не блокирует event loop сервера.
    gitDiff = await execFileText("git", ["diff", "--", "ROADMAP.md", "CHANGELOG.md"], {
      cwd: root,
      timeout: 5000,
    });
  } catch {
    // git может отсутствовать — достаточно самих файлов.
  }
  return detectStaleTask({ id, roadmap, changelog, gitDiff });
}

/**
 * QA-D316-18: путь checkout-lock'а, который PowerShell-обёртка создаёт перед
 * запуском агента. Ключ — первые 16 hex-символов SHA256 от корня чек-аута
 * (точная формула из `ps-wrapper.ts`), иначе Node не сможет увидеть пропуск.
 */
export function checkoutLockPath(checkoutRoot: string): string {
  const key = createHash("sha256").update(checkoutRoot, "utf8").digest("hex").slice(0, 16);
  return path.join(LOCK_DIR, `checkout-${key}.lock`);
}

/**
 * ST-65.22: окно, в котором lock без разобранного токена считается только что
 * созданным другим воркером и не трогается (между create и записью PID есть
 * короткое окно с пустым содержимым).
 */
const LOCK_TOKEN_GRACE_MS = 5_000;

/**
 * ST-83.2/ST-96.5: единый текст причины занятого чек-аута для PowerShell,
 * `run_task_now` и `emit_event`. Точная подстрока `PL-121: в чек-ауте <root>
 * уже идёт другая задача` сохраняется для существующих регрессий; новые
 * владелец, PID и подсказка про worktree идут после неё.
 */
export function checkoutBusyReason(checkoutRoot: string, token?: LockToken | null): string {
  const base = `PL-121: в чек-ауте ${checkoutRoot} уже идёт другая задача — запуск пропущен`;
  const details: string[] = [];
  const owner = token?.owner?.trim();
  if (owner) details.push(`владелец лока: задача «${owner}»`);
  if (token?.pid != null && token.pid > 0) details.push(`PID ${token.pid}`);
  details.push("чтобы не делить checkout, запустите задачу в отдельном worktree");
  return `${base}. ${details.join("; ")}`;
}

/**
 * ST-65.22: физически снимает lock-артефакты осиротевшего запуска.
 *
 * PL-138 финализирует запись и убивает дерево процесса, но файловый лок задачи
 * и общий checkout-lock PL-121 остаются на диске. Если PID-владелец мёртв (или
 * совпадает с владельцем снятого запуска), обёртка при следующем запуске видит
 * существующий файл и пропускает задачу — даже после явного `run_task_now`.
 * Удаление делается через атомарный rename в уникальное `.stale-…` имя, чтобы
 * не снести lock, который успел захватить другой живой запуск.
 */
export async function releaseOrphanedRunLocks(input: {
  taskName: string;
  checkoutRoot?: string | null;
  ownerPid?: number | null;
}): Promise<string[]> {
  const stem = sanitizeName(input.taskName);
  const candidates = [path.join(LOCK_DIR, `${stem}.lock`), path.join(LOCK_DIR, `${stem}.lock.d`)];
  const checkoutRoot = input.checkoutRoot?.trim();
  if (checkoutRoot) {
    const checkout = checkoutLockPath(checkoutRoot);
    candidates.push(checkout, `${checkout}.d`);
  }
  const released: string[] = [];
  for (const lockPath of candidates) {
    const isDir = lockPath.endsWith(".lock.d");
    let stat: fsSync.Stats;
    try {
      stat = await fs.stat(lockPath);
    } catch {
      continue;
    }
    if (!stat.isFile() && !stat.isDirectory()) continue;
    let content = "";
    try {
      content = await fs.readFile(isDir ? path.join(lockPath, "pid") : lockPath, "utf8");
    } catch {
      // Нет токена — решение принимаем по времени изменения файла.
    }
    const token = parseLockToken(content);
    if (token.pid !== null) {
      const ownPid = typeof input.ownerPid === "number" && input.ownerPid > 0 && token.pid === input.ownerPid;
      // Чужой живой владелец — не трогаем его критическую секцию.
      if (!ownPid && isProcessAlive(token.pid)) continue;
    } else if (Date.now() - stat.mtimeMs < LOCK_TOKEN_GRACE_MS) {
      // Только что созданный lock, токен ещё может быть не записан.
      continue;
    }
    const stalePath = `${lockPath}.stale-${process.pid}-${Date.now()}-${released.length}`;
    try {
      await fs.rename(lockPath, stalePath);
    } catch {
      // Другой воркер вытеснил lock первым — его решение имеет приоритет.
      continue;
    }
    await fs.rm(stalePath, { recursive: true, force: true }).catch(() => undefined);
    released.push(lockPath);
  }
  return released;
}

/** QA-D316-18: активный checkout-lock и причина пропуска. */
export interface CheckoutLockVerdict {
  path: string;
  reason: string;
  /** ST-96.5: имя задачи-владельца из токена (`-owner=`), если оно есть. */
  owner: string | null;
  /** ST-96.5: PID процесса, удерживающего чек-аут. */
  pid: number | null;
}

/**
 * QA-D316-18: определяет, удерживается ли checkout-lock другой задачей.
 *
 * Логика повторяет ps-wrapper: живой PID-владелец означает активный запуск;
 * мёртвый PID (или age > STALE_LOCK_MAX_AGE_MS без PID) — осиротевший lock,
 * который обёртка всё равно вытеснит, поэтому пропускать запуск не нужно.
 * Ошибки чтения трактуем fail-open: обёртка остаётся последней защитой.
 */
export async function activeCheckoutLock(checkoutRoot: string): Promise<CheckoutLockVerdict | null> {
  const lockPath = checkoutLockPath(checkoutRoot);
  let stat: fsSync.Stats;
  try {
    stat = await fs.stat(lockPath);
  } catch {
    return null;
  }
  if (!stat.isFile() && !stat.isDirectory()) return null;
  let content = "";
  try {
    content = await fs.readFile(stat.isDirectory() ? path.join(lockPath, "pid") : lockPath, "utf8");
  } catch {
    // Нет токена — решение принимаем по времени изменения файла.
  }
  const token = parseLockToken(content);
  const reason = checkoutBusyReason(checkoutRoot, token);
  const verdict: CheckoutLockVerdict = {
    path: lockPath,
    reason,
    owner: token.owner,
    pid: token.pid,
  };
  if (token.pid !== null) {
    return isProcessAlive(token.pid) ? verdict : null;
  }
  const fromToken = token.createdAt ? Date.parse(token.createdAt) : NaN;
  const age = Number.isFinite(fromToken) ? Date.now() - fromToken : Date.now() - stat.mtimeMs;
  return age <= STALE_LOCK_MAX_AGE_MS ? verdict : null;
}

/**
 * Немедленный запуск задачи в обход schedule-gate.
 *
 * Зачем: для poll-режима (расширенный cron / чужая IANA-таймзона / окно
 * запуска) обёртка всегда прогоняет schedule-gate, и запуск вне cron-окна
 * молча завершается с exit 3. Это касается не только `run_task_now`, но и
 * цепочек (nextTaskOnSuccess / nextTaskOnError), DAG-зависимостей и retry:
 * они тоже запускают задачу «сейчас», а не «по расписанию».
 *
 * Маркер `requestImmediateRun` снимает проверку расписания внутри обёртки.
 * Если планировщик не принял запуск, маркер удаляется, чтобы он не «разрешил»
 * следующий плановый тик в обход расписания.
 */
export async function runTaskNow(
  taskName: string,
  backend: SchedulerBackend = createSchedulerBackend(),
  /** ST-128.6: явный checkout-root делает тест герметичным под чужим lock'ом. */
  options: { checkoutRoot?: string } = {},
): Promise<RunTaskResult> {
  // QA-D316-18: корень чек-аута совпадает с рабочим каталогом задачи — именно
  // его хеширует обёртка. Для worktree-задач это тоже репозиторий (обёртка
  // выставляет AGENT_STEWARD_WORKTREE_REPO = effectiveWorkdir).
  // ST-128.6: явный checkoutRoot перекрывает и cwd, и workingDirectory задачи —
  // иначе тест в qualityGate собственного прогона видит lock текущего чек-аута.
  const explicitRoot = options.checkoutRoot?.trim();
  let checkoutRoot = explicitRoot || process.cwd();
  if (!explicitRoot) {
    try {
      checkoutRoot = getTask(taskName)?.workingDirectory?.trim() || checkoutRoot;
    } catch {
      // Диагностика не должна ломать сам запуск.
    }
  }

  // PL-99: до запуска отсекаем задачи по уже закрытым находкам.
  try {
    const stale = await checkStaleTaskBeforeRun(taskName, checkoutRoot);
    if (stale?.stale) {
      return {
        alreadyRunning: false,
        skipped: true,
        reason: `PL-99: ${stale.reason}. Задача отключена (перепланируйте её).`,
      };
    }
  } catch {
    // Диагностика не должна ломать сам запуск.
  }

  // QA-D316-18: обёртка могла пропустить запуск из-за чужого checkout-lock и
  // вернуть exit 0 — бэкенд ОС при этом доложил об успехе. Проверяем lock в
  // Node-слое ДО `/run`, чтобы skipped/reason дошли до run_task_now.
  try {
    const locked = await activeCheckoutLock(checkoutRoot);
    if (locked) {
      return { alreadyRunning: false, skipped: true, reason: locked.reason };
    }
  } catch {
    // Fail-open: последняя защита остаётся в PowerShell-обёртке.
  }

  const forceFile = await requestImmediateRun(taskName);
  try {
    return await backend.runTask(taskName);
  } catch (err) {
    await fs.unlink(forceFile).catch(() => {
      /* маркер мог быть уже поглощён gate'ом или удалён по TTL */
    });
    throw err;
  }
}

/**
 * ST-80.3: объяснение отложенного запуска для `run_task_now`.
 *
 * Планировщик ОС принимает `/run` асинхронно: обёртка может ещё пересоздавать
 * задание, стоять в очереди или просто не успеть записать history за короткое
 * окно опроса. Раньше ответ содержал только `runIdDeferred: true` без причины,
 * из-за чего вызывающий не понимал, запуск действительно отложен или потерян.
 * Возвращаем машиночитаемые `deferred`/`nextRun` и человеческую причину с
 * подсказкой, как проверить фактический старт.
 */
export interface DeferredRunDescription {
  deferred: true;
  reason: string;
  nextRun: string | null;
  /** QA-HYB-7: обёртка подтвердила старт (force-маркер поглощён или лог продвинулся). */
  startConfirmed?: boolean;
  /** Откуда пришло подтверждение: history / durable / force-marker / task-log. */
  confirmationSource?: string;
  /** QA-HYB-7: после этого времени отсутствие истории/лога = запуск потерян. */
  lostAfter?: string;
}

export function describeDeferredRun(input: {
  taskName: string;
  triggerType?: string;
  nextRun?: string | null;
  pollMs?: number;
  startConfirmed?: boolean;
  confirmationSource?: string;
  confirmWindowMs?: number;
  now?: Date;
}): DeferredRunDescription {
  const pollMs = typeof input.pollMs === "number" && Number.isFinite(input.pollMs) ? Math.max(0, input.pollMs) : 2500;
  const seconds = Math.max(0.1, pollMs / 1000);
  const windowLabel = Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1);
  const trigger = input.triggerType?.trim() || "cron";
  const nextRun = input.nextRun?.trim() || null;
  const scheduled = nextRun ? ` Ближайший запланированный запуск: ${nextRun}.` : "";
  const reason =
    `Планировщик принял запуск задачи "${input.taskName}" (тип триггера: ${trigger}), ` +
    `но запись в истории не появилась за ${windowLabel} с — обёртка ещё не дошла до ` +
    `маркера Run started (пересоздание задания ОС, очередь или гонка старта).${scheduled} ` +
    "Проверьте get_history и get_task_logs по имени задачи; если запуск так и не " +
    "появился, повторите run_task_now.";
  const result: DeferredRunDescription = { deferred: true, reason, nextRun };
  // QA-HYB-7: фаза подтверждения отделяет «стартовал, но история не успела»
  // от «потерян»: без подтверждения называем явный горизонт потери.
  if (input.startConfirmed === true) {
    result.startConfirmed = true;
    result.confirmationSource = input.confirmationSource?.trim() || "history";
    result.reason =
      reason +
      ` Старт обёртки подтверждён (${result.confirmationSource}), запись истории ещё не появилась — ` +
      "подождите и проверьте get_history; повторный run_task_now не нужен.";
  } else if (input.startConfirmed === false) {
    const confirmMs =
      typeof input.confirmWindowMs === "number" && Number.isFinite(input.confirmWindowMs)
        ? Math.max(0, input.confirmWindowMs)
        : 0;
    const confirmSeconds = Math.max(0.1, confirmMs / 1000);
    const confirmLabel = Number.isInteger(confirmSeconds) ? String(confirmSeconds) : confirmSeconds.toFixed(1);
    const now = input.now ?? new Date();
    const lostAfter = new Date(now.getTime() + FORCE_FILE_TTL_MS).toISOString();
    result.startConfirmed = false;
    result.lostAfter = lostAfter;
    result.reason =
      reason +
      ` Подтверждения старта обёртки нет: force-маркер не поглощён и лог не продвинулся за окно подтверждения ${confirmLabel} с. ` +
      `Если до ${lostAfter} не появятся ни история, ни лог, запуск потерян — после этого времени повторите run_task_now ` +
      "(прежний force-маркер к нему истечёт, дубля не будет).";
  }
  return result;
}

/**
 * QA-HYB-7 / ST-88.1: окно фазы подтверждения старта `run_task_now`.
 * Вынесено из хендлера в index.ts, чтобы тот не превышал бюджет строк (ST-88.1).
 */
export function parseRunStartConfirmMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.AGENT_STEWARD_RUN_START_CONFIRM_MS);
  return Number.isFinite(raw) ? Math.min(60_000, Math.max(0, Math.floor(raw))) : 10_000;
}

/** Результат фазы подтверждения старта deferred-запуска. */
export interface DeferredRunStartConfirmation<T> {
  runInfo: T | null;
  startConfirmed: boolean;
  /** Источник подтверждения: history / force-marker / task-log. */
  confirmationSource?: string;
  confirmMsUsed: number;
}

/**
 * QA-HYB-7: подтвердить старт обёртки после короткого окна опроса истории.
 * Короткое окно (2,5 с) не отличает «обёртка ещё не дошла» от «запуск потерян»
 * (инцидент: два deferred-принятия без обёртки, истории и лога). Старт
 * подтверждается по трём сигналам в порядке опроса: новая запись истории
 * (pollRun), поглощённый force-маркер, продвинувшийся mtime лога задачи.
 * Если initialRunInfo уже найден или задача уже была running — фаза пропускается.
 */
export async function confirmDeferredRunStart<T>(options: {
  initialRunInfo: T | null;
  alreadyRunning: boolean;
  pollRun: () => T | null;
  forceMarkerPath: string;
  logPathBefore?: string;
  logMtimeBefore: number | null;
  confirmWindowMs: number;
}): Promise<DeferredRunStartConfirmation<T>> {
  let runInfo = options.initialRunInfo;
  if (runInfo !== null || options.alreadyRunning) {
    return { runInfo, startConfirmed: false, confirmMsUsed: 0 };
  }
  const deadline = Date.now() + options.confirmWindowMs;
  while (Date.now() < deadline) {
    runInfo = options.pollRun();
    if (runInfo) {
      return { runInfo, startConfirmed: true, confirmationSource: "history", confirmMsUsed: options.confirmWindowMs };
    }
    if (!fsSync.existsSync(options.forceMarkerPath)) {
      return {
        runInfo,
        startConfirmed: true,
        confirmationSource: "force-marker",
        confirmMsUsed: options.confirmWindowMs,
      };
    }
    if (options.logMtimeBefore !== null && options.logPathBefore) {
      const mtimeNow = await fs
        .stat(options.logPathBefore)
        .then((s) => s.mtimeMs)
        .catch(() => null);
      if (mtimeNow !== null && mtimeNow > options.logMtimeBefore) {
        return {
          runInfo,
          startConfirmed: true,
          confirmationSource: "task-log",
          confirmMsUsed: options.confirmWindowMs,
        };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return { runInfo, startConfirmed: false, confirmMsUsed: options.confirmWindowMs };
}

/** QA-HYB-7: неподтверждённый старт виден в аудите, а не только в ответе. */
export function recordUnconfirmedRunStart(taskName: string): void {
  try {
    recordAudit({
      action: "run.start_unconfirmed",
      targetType: "task",
      target: taskName,
      actor: "agent",
      source: "run_task_now",
    });
  } catch {
    // Аудит не должен ломать ответ вызывающему.
  }
}

/** Форма записи запуска, которую возвращает поиск по истории (ST-65.35). */
export interface StartedRunInfoLike {
  runId: number;
  status: string;
  startedAt?: string;
  /** ST-101.2: код отказа делегирования, если запуск его содержит. */
  delegationFailure?: DelegationFailure;
}

/**
 * ST-65.35 / ST-101.2: поля подтверждённого запуска для ответа run_task_now —
 * runId/status позволяют сразу звать get_history/get_task_logs без опроса по
 * имени; отказ делегирования и план fallback/автоповтора видны прямо в результате.
 */
export function startedRunFields(
  runInfo: StartedRunInfoLike,
  startConfirmed: boolean,
  confirmationSource?: string,
): Record<string, unknown> {
  const fields: Record<string, unknown> = { runId: runInfo.runId, status: runInfo.status };
  if (startConfirmed) {
    fields.startConfirmed = true;
    fields.confirmationSource = confirmationSource;
  }
  if (runInfo.startedAt) fields.startedAt = runInfo.startedAt;
  if (runInfo.delegationFailure) {
    fields.delegationFailure = runInfo.delegationFailure;
    fields.delegationFallback = planDelegationFallback(runInfo.delegationFailure);
    // ST-102.2: автоповтор другой моделью предлагается только при явном
    // списке кандидатов; pinned mimo v2.6 и default не меняются.
    const stallModelRetry = planStallModelRetry({
      failureReason: runInfo.delegationFailure.reason,
      attemptedModel: runInfo.delegationFailure.model,
      candidates: parseStallFallbackModels(process.env.AGENT_STEWARD_STALL_FALLBACK_MODELS),
    });
    if (stallModelRetry) fields.stallModelRetry = stallModelRetry;
  }
  return fields;
}

/**
 * ST-65.1: `emit_event` раньше возвращал только имя подписчика, поэтому
 * результат нельзя было связать с конкретной записью истории (точку видно
 * было только через `running` → `success` спустя минуты). Ищем новую запись
 * по числовому `id` снимков до/после старта — в отличие от fingerprint'а
 * `findNewSkipSince` это настоящий идентификатор запуска.
 * (ST-88.1: перенесено из src/index.ts без изменения поведения.)
 */
export function findNewRunSince(
  before: readonly StoredHistoryRecord[],
  after: readonly StoredHistoryRecord[],
  taskName: string,
): {
  runId: number;
  status: string;
  startedAt?: string;
  /** ST-101.2: код отказа делегирования, если запуск его содержит. */
  delegationFailure?: DelegationFailure;
} | null {
  const seen = new Set(before.map((record) => record.id).filter((id): id is number => id !== undefined));
  for (const record of after) {
    if (record.id === undefined || record.taskName !== taskName || seen.has(record.id)) continue;
    // ST-101.2: код разбирается на границе результата запуска — из явной записи
    // в error либо классификацией старого текста; схема БД не меняется.
    const delegationFailure = readDelegationFailure(record.error, {
      model: record.model,
      owner: record.taskName,
    });
    // ST-65.35: startedAt нужен вызывающим run_task_now, чтобы связать ответ с
    // конкретной записью без опроса по имени задачи.
    return {
      runId: record.id,
      status: record.status,
      ...(record.startedAt ? { startedAt: record.startedAt } : {}),
      ...(delegationFailure ? { delegationFailure } : {}),
    };
  }
  return null;
}

/**
 * ST-113.1: история — не единственный подтверждающий источник запуска.
 *
 * Обёртка ОС может записать `running` позже окна опроса (пересоздание задания,
 * очередь), из-за чего `run_task_now` отвечал `runIdDeferred:true`, хотя запуск
 * уже жив. Снимок `listRunningRecords()` делает тот же самый id, но без лимита
 * `EVENT_HISTORY_SNAPSHOT_LIMIT`, поэтому служит вторым источником правды и
 * не даёт вызывающему повторить запуск вслепую.
 * (ST-88.1: перенесено из src/index.ts без изменения поведения.)
 */
export function findNewRunningRunSince(
  before: readonly { id: number }[],
  after: readonly { id: number; taskName: string; startedAt: string }[],
  taskName: string,
): { runId: number; status: "running"; startedAt?: string } | null {
  const seen = new Set(before.map((record) => record.id));
  for (const record of after) {
    if (record.taskName !== taskName || seen.has(record.id)) continue;
    return {
      runId: record.id,
      status: "running",
      ...(record.startedAt ? { startedAt: record.startedAt } : {}),
    };
  }
  return null;
}
