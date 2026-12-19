/**
 * W-1 (0.0.6): одноразовый git worktree на запуск.
 *
 * Задача с `worktree: true` выполняется не в основном дереве репозитория, а в
 * отдельной рабочей копии на собственной ветке. Это даёт безопасный fan-out
 * (матрица, параллельные миссии) без Docker: агент может менять файлы, не
 * задевая основное дерево и другие запуски.
 *
 * Модуль чистый: не бросает исключений, возвращает структурированный результат.
 * W-2 добавляет удаление после прогона и уборку осиротевших worktree.
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { PLUGIN_DIR, sanitizeName } from "../types.js";

const execFileAsync = promisify(execFile);

/** Каталог одноразовых worktree. Лежит рядом с prompts/logs и вне репозитория. */
export const WORKTREE_ROOT_DIR = path.join(PLUGIN_DIR, "worktrees");

/** Таймаут git-операций: зависший git не должен держать обёртку. */
const GIT_TIMEOUT_MS = 30_000;

/**
 * W-1 (0.0.6): служебные git-вызовы не должны наследовать пользовательские
 * хуки — падающий `post-checkout` блокировал бы `git worktree add`, а
 * интерактивный запрос пароля мог бы повесить вызов. `/dev/null` (Windows:
 * `NUL`) — не каталог, поэтому git не находит ни одного хука.
 */
const GIT_SAFE_ARGS = ["-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`];
const GIT_SAFE_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

/** Описание созданного worktree. */
export interface RunWorktree {
  /** Абсолютный путь рабочей копии. */
  path: string;
  /** Ветка, созданная под запуск. */
  branch: string;
  /** Корень основного репозитория. */
  repoRoot: string;
  /** Коммит, от которого создан worktree. */
  baseCommit: string;
  /** Время создания (ISO-8601). */
  createdAt: string;
  /** Корень, в котором создан worktree (для безопасной очистки). */
  rootDir: string;
  /** QA-WORKTREE-DEPS: каталоги, линкованные из базового чек-аута. */
  linkedDependencies?: string[];
}

export type CreateWorktreeResult = { ok: true; worktree: RunWorktree } | { ok: false; error: string };

export interface CreateWorktreeOptions {
  /** Рабочая директория задачи: репозиторий (или его подкаталог). */
  repoDir: string;
  /** Имя задачи — основа для пути и ветки. */
  taskName: string;
  /** Куда создавать worktree. По умолчанию PLUGIN_DIR/worktrees. */
  rootDir?: string;
  /** Базовая ссылка (ветка/коммит). По умолчанию HEAD. */
  baseRef?: string;
}

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function git(cwd: string, args: string[]): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", ["-C", cwd, ...GIT_SAFE_ARGS, ...args], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      env: GIT_SAFE_ENV,
    });
    return { ok: true, stdout: String(stdout).trim(), stderr: String(stderr).trim() };
  } catch (err: unknown) {
    const source = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
    return {
      ok: false,
      stdout: typeof source.stdout === "string" ? source.stdout.trim() : "",
      stderr:
        (typeof source.stderr === "string" ? source.stderr.trim() : "") ||
        (typeof source.message === "string" ? source.message : String(err)),
    };
  }
}

/**
 * Возвращает корень git-репозитория для `dir` или null, если это не репозиторий.
 * Работает и для подкаталога, и для уже связанного worktree.
 */
export async function isGitRepository(dir: string): Promise<string | null> {
  if (!dir?.trim()) return null;
  const result = await git(dir, ["rev-parse", "--show-toplevel"]);
  if (!result.ok || !result.stdout) return null;
  return result.stdout;
}

/** Одна запись `git worktree list --porcelain`. */
export interface RepositoryWorktree {
  /** Абсолютный путь рабочей копии. */
  path: string;
  /** Коммит, на который указывает worktree. */
  head?: string;
  /** Короткое имя ветки (`refs/heads/` отброшен); нет при detached HEAD. */
  branch?: string;
  /** HEAD не указывает на ветку. */
  detached: boolean;
  /** «Голый» репозиторий без рабочей копии. */
  bare: boolean;
  /** Worktree заблокирован (`git worktree lock`). */
  locked: boolean;
  /** Запись устарела: каталога нет, поможет `git worktree prune`. */
  prunable: boolean;
}

export type ListWorktreesResult =
  { ok: true; repoRoot: string; worktrees: RepositoryWorktree[] } | { ok: false; error: string };

/**
 * ST-65.19: разбирает вывод `git worktree list --porcelain` в структуру.
 * Чистая функция — формат git проверяется тестом без запуска процессов.
 */
export function parseWorktreePorcelain(stdout: string): RepositoryWorktree[] {
  const worktrees: RepositoryWorktree[] = [];
  let current: RepositoryWorktree | null = null;
  const flush = (): void => {
    if (current) worktrees.push(current);
    current = null;
  };

  for (const raw of String(stdout ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      current = {
        path: line.slice("worktree ".length).trim(),
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (line.startsWith("branch ")) {
      current.branch = line
        .slice("branch ".length)
        .trim()
        .replace(/^refs\/heads\//, "");
    } else if (line === "detached") {
      current.detached = true;
    } else if (line === "bare") {
      current.bare = true;
    } else if (line.startsWith("locked")) {
      current.locked = true;
    } else if (line.startsWith("prunable")) {
      current.prunable = true;
    }
  }
  flush();
  return worktrees;
}

/**
 * ST-65.19: все git-worktree репозитория, включая созданные вручную.
 *
 * В отличие от `opencode.worktree_list()` (инструмент ядра OpenCode, который
 * смотрит только проект текущей сессии), эта функция принимает явный каталог
 * репозитория и потому работает из любого места. Никогда не бросает:
 * отсутствие репозитория/недоступный git возвращаются как `{ok:false,error}`.
 */
export async function listRepositoryWorktrees(repoDir: string): Promise<ListWorktreesResult> {
  const dir = repoDir?.trim();
  if (!dir) return { ok: false, error: "Не задана рабочая директория." };

  const repoRoot = await isGitRepository(dir);
  if (!repoRoot) {
    return {
      ok: false,
      error: `Рабочая директория «${dir}» не является git-репозиторием.`,
    };
  }

  const result = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  if (!result.ok) {
    return {
      ok: false,
      error: `git worktree list завершился ошибкой: ${result.stderr || "неизвестная ошибка"}`,
    };
  }
  return { ok: true, repoRoot, worktrees: parseWorktreePorcelain(result.stdout) };
}

/** Уникальный суффикс: время + случайные байты, чтобы параллельные запуски не совпали. */
function uniqueSuffix(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
  return `${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

/**
 * git worktree add обновляет общие метаданные репозитория (refs, worktrees/).
 * На Windows параллельные вызовы в одном процессе иногда сталкиваются на
 * lock-файлах, поэтому сериализуем только создание каталога/ветки. сами
 * задачи продолжают выполняться параллельно — блокируется лишь операция git.
 */
let worktreeCreateTail: Promise<void> = Promise.resolve();
function serializeWorktreeCreate<T>(work: () => Promise<T>): Promise<T> {
  const result = worktreeCreateTail.then(work, work);
  worktreeCreateTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/**
 * Ошибки, которые стоит перепробовать: гонки lock-файлов и ANTIVIRUS/FS.
 *
 * W-2: общий `No such file` убран из списка. Он маскировал отсутствующий
 * `baseRef` и повреждённый репозиторий под транзиентную гонку: `addWorktree`
 * делал 3 попытки с задержками 50 + 100 мс, а затем возвращал ту же ошибку.
 * Гонки lock-файлов по-прежнему распознаются по `index.lock`, `cannot lock ref`
 * и `Unable to create` — `No such file` может встречаться внутри их текста,
 * но сам по себе больше не является признаком транзиентности.
 */
export function isTransientGitError(message: string): boolean {
  return /index\.lock|cannot lock ref|Unable to create|lock|File exists|already (exists|registered)|resource busy|EPERM|EBUSY/i.test(
    message,
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type AddWorktreeResult = { ok: true; branch: string; worktreePath: string } | { ok: false; error: string };

/** Создаёт каталог и ветку worktree с повторами на transient-ошибки git. */
async function addWorktree(
  rootDir: string,
  repoRoot: string,
  baseRef: string,
  segment: string,
): Promise<AddWorktreeResult> {
  return serializeWorktreeCreate(async () => {
    let lastError = "неизвестная ошибка";
    for (let attempt = 0; attempt < 3; attempt++) {
      const suffix = uniqueSuffix();
      const branch = `agent-steward/${segment}-${suffix}`;
      const worktreePath = path.join(rootDir, `${segment}-${suffix}`);

      try {
        await fs.mkdir(rootDir, { recursive: true });
      } catch (err: unknown) {
        return {
          ok: false,
          error: `Не удалось создать каталог worktree «${rootDir}»: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }

      // -b создаёт ветку, чтобы каждый запуск был независим.
      const add = await git(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseRef]);
      if (add.ok) return { ok: true, branch, worktreePath };

      lastError = add.stderr || "неизвестная ошибка";
      if (attempt < 2 && isTransientGitError(lastError)) {
        await delay(50 * (attempt + 1));
        continue;
      }
      break;
    }
    return { ok: false, error: `git worktree add завершился ошибкой: ${lastError}` };
  });
}

/**
 * Создаёт одноразовый worktree под запуск задачи.
 *
 * Никогда не бросает: ошибки git и файловой системы возвращаются как
 * `{ok:false, error}` — обёртка должна упасть fail-closed с понятным сообщением.
 */
/**
 * QA-WORKTREE-DEPS: свежий worktree не содержит `node_modules`/`dist`, поэтому
 * дочерний агент не может собрать плагин и quality gate падает с TS2591/TS2307.
 * Линкуем каталоги из базового чек-аута ДО возврата пути. Ошибки fail-open:
 * worktree остаётся пригодным для запуска, просто без ускорения.
 */
export async function linkRuntimeDependencies(sourceDir: string, worktreePath: string): Promise<string[]> {
  const linked: string[] = [];
  for (const name of ["node_modules", "dist"]) {
    const source = path.join(sourceDir, name);
    const target = path.join(worktreePath, name);
    try {
      const stat = await fs.stat(source);
      if (!stat.isDirectory()) continue;
    } catch {
      continue; // базовый чек-аут без зависимостей — не нашей вины
    }
    try {
      await fs.lstat(target);
      continue; // уже есть свой каталог/ссылка — не перезаписываем
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") continue;
    }
    try {
      await fs.symlink(source, target, process.platform === "win32" ? "junction" : "dir");
      linked.push(name);
    } catch {
      // Fail-open: линковка — оптимизация, а не условие создания worktree.
    }
  }
  return linked;
}

export async function createRunWorktree(options: CreateWorktreeOptions): Promise<CreateWorktreeResult> {
  const repoDir = options.repoDir?.trim();
  const taskName = options.taskName?.trim();
  if (!repoDir) {
    return { ok: false, error: "Не задана рабочая директория задачи." };
  }
  if (!taskName) {
    return { ok: false, error: "Не задано имя задачи." };
  }

  const repoRoot = await isGitRepository(repoDir);
  if (!repoRoot) {
    return {
      ok: false,
      error: `Рабочая директория «${repoDir}» не является git-репозиторием.`,
    };
  }

  const rootDir = options.rootDir?.trim() || WORKTREE_ROOT_DIR;
  const baseRef = options.baseRef?.trim() || "HEAD";
  const segment = sanitizeName(taskName).slice(0, 48) || "task";

  // Сериализуем только git-операцию: параллельный fan-out не должен биться
  // об общие lock-файлы .git/refs и .git/worktrees на Windows.
  const added = await addWorktree(rootDir, repoRoot, baseRef, segment);
  if (!added.ok) return { ok: false, error: added.error };
  const { branch, worktreePath } = added;

  const head = await git(worktreePath, ["rev-parse", "HEAD"]);
  if (!head.ok || !head.stdout) {
    // Worktree уже создан — не оставляем мусор, но не маскируем ошибку.
    await git(repoRoot, ["worktree", "remove", "--force", worktreePath]).catch(() => undefined);
    return {
      ok: false,
      error: `Не удалось определить базовый коммит worktree: ${head.stderr || "неизвестная ошибка"}`,
    };
  }

  const linkedDependencies = await linkRuntimeDependencies(repoRoot, worktreePath);
  const worktree: RunWorktree = {
    path: worktreePath,
    branch,
    repoRoot,
    baseCommit: head.stdout,
    createdAt: new Date().toISOString(),
    rootDir,
    linkedDependencies,
  };

  // Sidecar для будущей очистки (W-2): путь, ветка, репозиторий и время.
  // Лежит рядом с worktree каталогом, а не внутри рабочей копии.
  try {
    await fs.writeFile(`${worktreePath}.json`, JSON.stringify({ ...worktree, taskName }, null, 2), "utf8");
  } catch {
    // Метаданные не критичны для запуска: worktree уже готов.
  }

  return { ok: true, worktree };
}

// ---------------------------------------------------------------------------
// W-2: очистка после прогона и уборка осиротевших worktree.

/** Результат удаления одного worktree. */
export type RemoveWorktreeResult = { ok: true } | { ok: false; error: string };

export interface RemoveWorktreeOptions {
  /** Абсолютный путь рабочей копии. */
  path: string;
  /** Корень основного репозитория (иначе берётся из sidecar). */
  repoRoot?: string;
  /** Ветка запуска (иначе берётся из sidecar). */
  branch?: string;
  /** Корень worktree (иначе берётся из sidecar или WORKTREE_ROOT_DIR). */
  rootDir?: string;
  /** Удалять ли ветку запуска. По умолчанию true. */
  deleteBranch?: boolean;
}

interface SidecarData extends Partial<RunWorktree> {
  taskName?: string;
}

/** Ветки, созданные плагином, — единственные, которые разрешено удалять. */
const BRANCH_PREFIX = "agent-steward/";

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** realpath может отсутствовать для уже удалённого пути — тогда берём resolve. */
async function realPathOrResolved(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * git возвращает канонический путь: на macOS /var/... превращается в
 * /private/var/..., на Windows может измениться регистр или короткое имя.
 * Сравниваем и нормализованные, и реальные пути.
 */
async function samePath(left: string, right: string): Promise<boolean> {
  const a = path.resolve(left);
  const b = path.resolve(right);
  const equal = (x: string, y: string): boolean =>
    process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
  if (equal(a, b)) return true;
  const [realA, realB] = await Promise.all([realPathOrResolved(a), realPathOrResolved(b)]);
  return equal(realA, realB);
}

function isSidecarData(value: unknown): value is SidecarData {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function readSidecar(worktreePath: string): Promise<SidecarData | null> {
  try {
    const raw = await fs.readFile(`${worktreePath}.json`, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isSidecarData(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function removeSidecar(worktreePath: string): Promise<void> {
  try {
    await fs.rm(`${worktreePath}.json`, { force: true });
  } catch {
    // Sidecar не критичен: каталог worktree уже удалён.
  }
}

/** QA-D316-24: задержки между повторами удаления каталога на Windows. */
export const RM_RETRY_DELAYS_MS = [100, 200, 400];

/**
 * QA-D316-24: на Windows антивирус/ещё не отпущенный дескриптор удерживает
 * каталог сотни миллисекунд после выхода git. EPERM/EBUSY ретраим 4 попытками
 * с задержками 100/200/400 мс; остальные ошибки (и EPERM/EBUSY после
 * исчерпания попыток) пробрасываются сразу. `remove` параметризован для
 * детерминированной регрессии в test-worktree.mjs.
 */
export async function removeDirectoryWithRetry(
  target: string,
  options: {
    remove?: (target: string) => void | Promise<void>;
    delays?: number[];
    onRetry?: (info: { attempt: number; delay: number; error: unknown }) => void;
  } = {},
): Promise<void> {
  const {
    remove = (dir) => fs.rm(dir, { recursive: true, force: true }),
    delays = RM_RETRY_DELAYS_MS,
    onRetry = () => undefined,
  } = options;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await remove(target);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EPERM" && code !== "EBUSY") throw err;
      if (attempt >= delays.length) throw err;
      const wait = delays[attempt];
      onRetry({ attempt: attempt + 1, delay: wait, error: err });
      await delay(wait);
    }
  }
}

/** Имя созданного плагином worktree всегда заканчивается `-<stamp>-<hex6>`. */
function isGeneratedWorktreePath(target: string): boolean {
  return /-\d{8}T\d{6}-[0-9a-f]{6}$/.test(path.basename(target));
}

/** Без регистрации и sidecar удаляем только пустой каталог. */
async function isEmptyDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.readdir(target)).length === 0;
  } catch {
    return false;
  }
}

/**
 * Удаляет созданный плагином worktree и его ветку.
 *
 * Защита W-2.2: удаляется только путь внутри каталога worktree, только
 * зарегистрированный в git (или оставшийся каталог со sidecar) и только
 * ветка с префиксом `agent-steward/`. Повторный вызов идемпотентен.
 */
export async function removeRunWorktree(options: RemoveWorktreeOptions): Promise<RemoveWorktreeResult> {
  const requested = options.path?.trim();
  if (!requested) {
    return { ok: false, error: "Не задан путь worktree." };
  }

  const target = path.resolve(requested);
  const sidecar = await readSidecar(target);
  const rootDir = options.rootDir?.trim() || sidecar?.rootDir || WORKTREE_ROOT_DIR;
  if (!isInside(rootDir, target)) {
    return {
      ok: false,
      error: `Путь «${target}» находится вне каталога worktree «${rootDir}» — удаление отменено.`,
    };
  }

  // Идемпотентность: каталога уже нет — удалять нечего (sidecar мог остаться).
  // Registration в git мог остаться после прошлого падения — снимаем его тоже.
  if (!(await pathExists(target))) {
    const knownRepo = options.repoRoot?.trim() || sidecar?.repoRoot;
    if (knownRepo) await git(knownRepo, ["worktree", "prune", "--expire=now"]);
    await removeSidecar(target);
    // QA-D316-24: после prune и sidecar убираем и саму директорию. Для уже
    // отсутствующего пути fs.rm(force) — no-op, поэтому повторный вызов
    // остаётся идемпотентным (ok:true).
    try {
      await removeDirectoryWithRetry(target);
    } catch (err: unknown) {
      return {
        ok: false,
        error: `Не удалось удалить остаточную директорию «${target}»: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
    return { ok: true };
  }

  const repoRoot = options.repoRoot?.trim() || sidecar?.repoRoot;
  if (!repoRoot) {
    return { ok: false, error: "Не известен репозиторий worktree — удаление отменено." };
  }
  const branch = options.branch?.trim() || sidecar?.branch;
  if (branch && !branch.startsWith(BRANCH_PREFIX)) {
    return {
      ok: false,
      error: `Ветка «${branch}» создана не плагином — удаление отменено.`,
    };
  }

  const list = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  let registered = false;
  if (list.ok) {
    for (const line of list.stdout.split(/\r?\n/)) {
      if (!line.startsWith("worktree ")) continue;
      if (await samePath(line.slice("worktree ".length).trim(), target)) {
        registered = true;
        break;
      }
    }
  }

  if (!registered && !sidecar) {
    // QA-D316-24: у event-driven запуска cleanup мог застать каталог уже без
    // git-регистрации и без sidecar, но с пустой директорией на диске.
    // Удаляем такой остаток только если он похож на worktree плагина (имя
    // вида `<segment>-<stamp>-<hex6>` либо явная ветка `agent-steward/`) и
    // пуст: чужие каталоги внутри rootDir по-прежнему не трогаем.
    const ownedByPlugin = Boolean(branch?.startsWith(BRANCH_PREFIX)) || isGeneratedWorktreePath(target);
    if (!ownedByPlugin || !(await isEmptyDirectory(target))) {
      return {
        ok: false,
        error: "Worktree не зарегистрирован в git и не имеет sidecar — удаление отменено.",
      };
    }
  }

  if (registered) {
    const removed = await git(repoRoot, ["worktree", "remove", "--force", target]);
    if (!removed.ok) {
      // Осиротевший каталог (например, git потерял запись) убираем вручную и
      // чистим служебные ссылки. Это безопасно: путь проверен выше.
      try {
        await removeDirectoryWithRetry(target);
      } catch (err: unknown) {
        return {
          ok: false,
          error: `Не удалось удалить worktree «${target}»: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  } else {
    try {
      await removeDirectoryWithRetry(target);
    } catch (err: unknown) {
      return {
        ok: false,
        error: `Не удалось удалить каталог worktree «${target}»: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // Канонический путь git может не совпадать с запрошенным (macOS /var ->
  // /private/var, Windows-регистр). Тогда ветка \"remove\" не срабатывала и
  // registration оставался в .git/worktrees — из-за этого `git branch -D`
  // падала даже после успешного удаления каталога. prune --expire=now снимает
  // registration в любом случае; для живых worktree он безвреден.
  await git(repoRoot, ["worktree", "prune", "--expire=now"]);

  // Ветка одноразовая: после удаления рабочей копии она больше не нужна.
  if (options.deleteBranch !== false && branch?.startsWith(BRANCH_PREFIX)) {
    await git(repoRoot, ["branch", "-D", branch]);
  }

  await removeSidecar(target);
  return { ok: true };
}

/** ST-143.8: opt-in merge-back ветки worktree в базовую ветку после успешного запуска. */
export interface MergeRunWorktreeOptions {
  path: string;
  repoRoot?: string;
  branch?: string;
  rootDir?: string;
}

export type MergeRunWorktreeResult =
  { ok: true; merged: boolean; reason?: string; base: string; branch: string } | { ok: false; error: string };

/**
 * ST-143.8: вливает ветку worktree в текущую ветку базового репозитория.
 * Fail-closed отказы (worktree и ветка сохраняются): неопределённые
 * repoRoot/branch, чужая ветка (не префикс agent-steward/), detached HEAD
 * базы, грязное дерево базы, конфликт слияния (merge --abort).
 * Пустая ветка (нет коммитов поверх базы) — успешный no-op merged:false.
 * Сам worktree НЕ удаляет: удаление — у вызывающего (removeRunWorktree).
 */
export async function mergeRunWorktree(options: MergeRunWorktreeOptions): Promise<MergeRunWorktreeResult> {
  const sidecar = await readSidecar(options.path);
  const repoRoot = options.repoRoot || sidecar?.repoRoot;
  const branch = options.branch || sidecar?.branch;
  if (!repoRoot) return { ok: false, error: "ST-143.8: не определён базовый репозиторий (нет repoRoot и sidecar)" };
  if (!branch) return { ok: false, error: "ST-143.8: не определена ветка worktree (нет branch и sidecar)" };
  if (!branch.startsWith(BRANCH_PREFIX)) {
    return { ok: false, error: `ST-143.8: ветка '${branch}' не принадлежит agent-steward (префикс ${BRANCH_PREFIX})` };
  }
  const baseResult = await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!baseResult.ok || !baseResult.stdout) {
    return {
      ok: false,
      error: `ST-143.8: не удалось определить базовую ветку: ${baseResult.stderr || "пустой ответ git"}`,
    };
  }
  const base = baseResult.stdout;
  if (base === "HEAD") {
    return { ok: false, error: "ST-143.8: базовый репозиторий в detached HEAD — merge-back отклонён" };
  }
  const status = await git(repoRoot, ["status", "--porcelain"]);
  if (!status.ok) return { ok: false, error: `ST-143.8: git status базы не выполнен: ${status.stderr}` };
  if (status.stdout) {
    return {
      ok: false,
      error: "ST-143.8: дерево базового репозитория грязное (есть незакоммиченные изменения) — merge-back отклонён",
    };
  }
  const ahead = await git(repoRoot, ["rev-list", "--count", `${base}..${branch}`]);
  if (!ahead.ok) return { ok: false, error: `ST-143.8: rev-list ${base}..${branch} не выполнен: ${ahead.stderr}` };
  if (ahead.stdout === "0") return { ok: true, merged: false, reason: "empty", base, branch };
  const ff = await git(repoRoot, ["merge", "--ff-only", branch]);
  if (ff.ok) return { ok: true, merged: true, base, branch };
  const merged = await git(repoRoot, ["merge", "--no-edit", branch]);
  if (!merged.ok) {
    await git(repoRoot, ["merge", "--abort"]);
    const detail = (merged.stderr || ff.stderr || "merge failed").slice(0, 300);
    return {
      ok: false,
      error: `ST-143.8: merge ветки '${branch}' в '${base}' отклонён (конфликт или ошибка): ${detail}`,
    };
  }
  return { ok: true, merged: true, base, branch };
}

/** Сколько живёт lock уборки, прежде чем считать его осиротевшим. */
export const CLEANUP_LOCK_STALE_MS = 10 * 60 * 1000;

/** По умолчанию осиротевшим считается worktree старше суток. */
export const DEFAULT_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export interface StaleCleanupOptions {
  rootDir?: string;
  /** Возраст, после которого worktree считается остатком. */
  maxAgeMs?: number;
  /** Текущее время (для тестов). */
  now?: number;
}

export interface StaleCleanupResult {
  /** Удалённые рабочие копии. */
  removed: string[];
  /** Свежие worktree, которые трогать нельзя. */
  skipped: string[];
  /** Sidecar без рабочей копии — убраны. */
  pruned: string[];
  errors: string[];
  /** Уборку уже выполняет другой процесс. */
  locked: boolean;
}

async function acquireCleanupLock(rootDir: string): Promise<boolean> {
  const lockDir = path.join(rootDir, ".cleanup-lock");
  try {
    await fs.mkdir(rootDir, { recursive: true });
    await fs.mkdir(lockDir);
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
    try {
      const stat = await fs.stat(lockDir);
      if (Date.now() - stat.mtimeMs > CLEANUP_LOCK_STALE_MS) {
        await fs.rm(lockDir, { recursive: true, force: true });
        await fs.mkdir(lockDir);
        return true;
      }
    } catch {
      // Гонка с другим уборщиком: уступаем ему.
    }
    return false;
  }
}

async function releaseCleanupLock(rootDir: string): Promise<void> {
  try {
    await fs.rm(path.join(rootDir, ".cleanup-lock"), { recursive: true, force: true });
  } catch {
    // Lock истечёт сам; ошибка не должна ломать запуск.
  }
}

/**
 * Убирает осиротевшие worktree старше `maxAgeMs` и sidecar без рабочей копии.
 *
 * Гонки W-2.2: уборка сериализуется каталогом `.cleanup-lock`; свежие worktree
 * (моложе порога) не трогаются, поэтому активный запуск не будет удалён.
 * Каталоги без sidecar не удаляются — это чужие данные.
 */
export async function cleanupStaleWorktrees(options: StaleCleanupOptions = {}): Promise<StaleCleanupResult> {
  const rootDir = options.rootDir?.trim() || WORKTREE_ROOT_DIR;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_STALE_AFTER_MS;
  const now = options.now ?? Date.now();
  const result: StaleCleanupResult = { removed: [], skipped: [], pruned: [], errors: [], locked: false };

  if (!(await pathExists(rootDir))) return result;
  if (!(await acquireCleanupLock(rootDir))) {
    return { ...result, locked: true };
  }

  try {
    const entries = await fs.readdir(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const sidecarPath = path.join(rootDir, entry.name);
      let sidecar: SidecarData;
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(sidecarPath, "utf8"));
        if (!isSidecarData(parsed)) {
          throw new Error("sidecar не является объектом");
        }
        sidecar = parsed;
      } catch (err: unknown) {
        result.errors.push(`Повреждённый sidecar «${entry.name}»: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }

      const target = sidecar.path?.trim();
      if (!target) {
        result.errors.push(`Sidecar «${entry.name}» без пути worktree.`);
        continue;
      }

      if (!(await pathExists(target))) {
        await removeSidecar(target);
        result.pruned.push(target);
        continue;
      }

      let ageMs = typeof sidecar.createdAt === "string" ? now - Date.parse(sidecar.createdAt) : NaN;
      if (!Number.isFinite(ageMs)) {
        try {
          const stat = await fs.stat(target);
          ageMs = now - stat.mtimeMs;
        } catch {
          ageMs = 0;
        }
      }
      if (ageMs < maxAgeMs) {
        result.skipped.push(target);
        continue;
      }

      const removed = await removeRunWorktree({
        path: target,
        repoRoot: sidecar.repoRoot,
        branch: sidecar.branch,
        rootDir,
        deleteBranch: true,
      });
      if (removed.ok) result.removed.push(target);
      else result.errors.push(removed.error);
    }
  } catch (err: unknown) {
    result.errors.push(
      `Не удалось прочитать каталог worktree «${rootDir}»: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    await releaseCleanupLock(rootDir);
  }

  return result;
}

/* ─── DEEP-2.1: identity write-заявок между параллельными worktree ─────────── */

/** Идентификатор write-заявки: кто и в каком worktree собирается писать. */
export interface WriteClaimInput {
  /** Рабочий каталог/worktree заявки (относительный резолвится через cwd). */
  worktree?: unknown;
  /** Идентификатор сессии OpenCode (например, `ses_...`). */
  session?: unknown;
  /** Идентификатор самой заявки/запуска. */
  id?: unknown;
}

/** Нормализованная write-заявка: все поля — строки, путь каноничен. */
export interface WriteClaim {
  worktree: string;
  session: string;
  id: string;
}

export type WriteClaimConflictReason = "different-session" | "different-id";

/** Две разные заявки, претендующие на один и тот же worktree. */
export interface WriteClaimConflict {
  /** Канонический ключ спорного worktree. */
  worktree: string;
  reason: WriteClaimConflictReason;
  /** Первая заявка в детерминированном порядке сортировки. */
  first: WriteClaim;
  /** Вторая заявка в детерминированном порядке сортировки. */
  second: WriteClaim;
  detail: string;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeClaimWorktree(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) return null;
  let key = path.resolve(value.trim());
  if (process.platform === "win32") key = key.toLowerCase();
  key = key.replace(/\/+$/, "");
  return key || (process.platform === "win32" ? "c:/" : "/");
}

function normalizeClaimText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Приводит заявку к нормализованному виду; невалидный worktree → null. */
export function normalizeWriteClaim(input: WriteClaimInput): WriteClaim | null {
  if (input == null || typeof input !== "object" || Array.isArray(input)) return null;
  const worktree = normalizeClaimWorktree(input.worktree);
  if (!worktree) return null;
  return {
    worktree,
    session: normalizeClaimText(input.session),
    id: normalizeClaimText(input.id),
  };
}

/** Стабильный ключ заявки — используется для дедупликации и сортировки. */
export function writeClaimKey(claim: WriteClaim): string {
  return JSON.stringify([claim.worktree, claim.session, claim.id]);
}

function claimLabel(claim: WriteClaim): string {
  const session = claim.session || "anonymous";
  const id = claim.id || "no-id";
  return `${session}@${claim.worktree}#${id}`;
}

/**
 * DEEP-2.1: детерминированное обнаружение конкурирующих write-заявок.
 *
 * Конкуренция — две РАЗНЫЕ заявки (по session/id) на один нормализованный
 * worktree. Повтор той же заявки идемпотентен и конфликтом не считается.
 * Заявки сортируются по каноническому ключу, поэтому результат не зависит от
 * порядка передачи: первая пара в первом по алфавиту спорном worktree всегда
 * одна и та же. Функция чистая — вход не меняется, исключения не бросает.
 */
export function detectCompetingWriteClaims(claims: readonly WriteClaimInput[]): WriteClaimConflict | null {
  const byWorktree = new Map<string, WriteClaim[]>();
  for (const raw of claims) {
    const claim = normalizeWriteClaim(raw);
    if (!claim) continue;
    const group = byWorktree.get(claim.worktree) ?? [];
    const key = writeClaimKey(claim);
    if (!group.some((item) => writeClaimKey(item) === key)) group.push(claim);
    byWorktree.set(claim.worktree, group);
  }
  const worktrees = [...byWorktree.keys()].sort(compareText);
  for (const worktree of worktrees) {
    const group = [...(byWorktree.get(worktree) ?? [])].sort((a, b) => compareText(writeClaimKey(a), writeClaimKey(b)));
    if (group.length < 2) continue;
    const first = group[0];
    const second = group[1];
    const reason: WriteClaimConflictReason = first.session !== second.session ? "different-session" : "different-id";
    return {
      worktree,
      reason,
      first,
      second,
      detail: `Конкурирующие write-заявки на worktree ${worktree}: ${claimLabel(first)} и ${claimLabel(second)}`,
    };
  }
  return null;
}

/* ------------------------------------------------------------------------- *
 * QW-3 (RF-1.3): git-checkpoint для запусков без выделенного worktree.
 * Снимок делается через `git stash create` (не меняет рабочее дерево и
 * индекс), затем фиксируется в стеке stash с маркером `[steward-checkpoint]`.
 * Реальные операции идут только через git helper; без репозитория/изменений
 * возвращается структурированный отказ, исключений наружу нет.
 * ------------------------------------------------------------------------- */

export const CHECKPOINT_MARKER = "[steward-checkpoint]";

export interface CheckpointInfo {
  /** SHA stash-коммита (снимок отслеживаемых изменений). */
  id: string;
  /** Селектор в стеке stash на момент листинга, например `stash@{0}`. */
  stashRef: string;
  /** Сообщение с маркером. */
  message: string;
  /** ISO-время снимка. */
  createdAt: string;
  /** Unix-время снимка (секунды), для сортировки/очистки. */
  unix: number;
}

export type CreateCheckpointResult =
  | { ok: true; checkpoint: CheckpointInfo }
  | { ok: false; error: string; reason: "not-a-git-repo" | "clean" | "git-failed" | "disabled" | "linked-worktree" };

export interface CheckpointOptions {
  repoDir: string;
  label?: string;
  taskName?: string;
  runId?: string;
}

function normalizeCheckpointLabel(options: CheckpointOptions): string {
  const parts = [options.taskName, options.runId, options.label]
    .map((part) => (typeof part === "string" ? part.trim().replace(/[\r\n\t]+/g, " ") : ""))
    .filter(Boolean);
  return (parts.join(" ").trim() || "manual").slice(0, 200);
}

export function parseCheckpointList(stdout: string): CheckpointInfo[] {
  const result: CheckpointInfo[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 4) continue;
    const stashRef = parts[0].trim();
    const id = parts[1].trim();
    const unix = Number(parts[2]);
    const message = parts.slice(3).join("\t").trim();
    if (!id || !message.includes(CHECKPOINT_MARKER)) continue;
    result.push({
      id,
      stashRef,
      message,
      createdAt: Number.isFinite(unix) ? new Date(unix * 1000).toISOString() : new Date(0).toISOString(),
      unix: Number.isFinite(unix) ? unix : 0,
    });
  }
  return result;
}

/** QW-3: список checkpoint-снимков стека stash (новые первыми). */
export async function listCheckpoints(repoDir: string): Promise<CheckpointInfo[]> {
  const root = await isGitRepository(repoDir);
  if (!root) return [];
  const listed = await git(root, ["stash", "list", "--format=%gd%x09%H%x09%ct%x09%gs"]);
  if (!listed.ok) return [];
  return parseCheckpointList(listed.stdout);
}

/**
 * QW-3: создаёт снимок незакоммиченных изменений без изменения рабочего
 * дерева. Чистое дерево → `{ok:false, reason:"clean"}`.
 */
export async function createCheckpoint(options: CheckpointOptions): Promise<CreateCheckpointResult> {
  const root = await isGitRepository(options?.repoDir);
  if (!root) return { ok: false, reason: "not-a-git-repo", error: "Каталог не является git-репозиторием" };
  const label = normalizeCheckpointLabel(options);
  const message = `${CHECKPOINT_MARKER} ${label}`;
  const created = await git(root, [
    "-c",
    "user.name=agent-steward",
    "-c",
    "user.email=steward@localhost",
    "stash",
    "create",
    message,
  ]);
  if (!created.ok) return { ok: false, reason: "git-failed", error: created.stderr || "git stash create failed" };
  const sha = created.stdout.split(/\r?\n/)[0]?.trim() ?? "";
  if (!sha) return { ok: false, reason: "clean", error: "Нет отслеживаемых изменений для checkpoint" };
  const stored = await git(root, ["stash", "store", "-m", message, sha]);
  if (!stored.ok) return { ok: false, reason: "git-failed", error: stored.stderr || "git stash store failed" };
  const checkpoints = await listCheckpoints(root);
  const checkpoint =
    checkpoints.find((item) => item.id === sha) ??
    ({
      id: sha,
      stashRef: "stash@{0}",
      message,
      createdAt: new Date().toISOString(),
      unix: Math.floor(Date.now() / 1000),
    } satisfies CheckpointInfo);
  return { ok: true, checkpoint };
}

async function isLinkedWorktree(root: string): Promise<boolean> {
  const result = await git(root, ["rev-parse", "--git-dir", "--git-common-dir"]);
  if (!result.ok) return false;
  const lines = result.stdout.split(/\r?\n/).map((line) => line.trim());
  if (lines.length < 2) return false;
  const normalize = (value: string): string => {
    const resolved = path.resolve(root, value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(lines[0]) !== normalize(lines[1]);
}

/**
 * QW-3: авто-checkpoint для запуска без worktree. По умолчанию пропускает
 * связанные worktree (у них своя ветка) и выключенный режим.
 */
export async function autoCheckpoint(
  options: CheckpointOptions & { enabled?: boolean; skipLinkedWorktree?: boolean },
): Promise<CreateCheckpointResult> {
  if (options?.enabled === false) {
    return { ok: false, reason: "disabled", error: "Авто-checkpoint выключен" };
  }
  const root = await isGitRepository(options?.repoDir);
  if (!root) return { ok: false, reason: "not-a-git-repo", error: "Каталог не является git-репозиторием" };
  if (options.skipLinkedWorktree !== false && (await isLinkedWorktree(root))) {
    return { ok: false, reason: "linked-worktree", error: "Запуск выполняется в отдельном worktree" };
  }
  return createCheckpoint(options);
}

export interface ResetCheckpointResult {
  ok: boolean;
  checkpointId?: string;
  error?: string;
}

/** QW-3: откатывает отслеживаемые изменения к checkpoint и применяет снимок. */
export async function resetToCheckpoint(repoDir: string, checkpointId: string): Promise<ResetCheckpointResult> {
  const root = await isGitRepository(repoDir);
  if (!root) return { ok: false, error: "Каталог не является git-репозиторием" };
  const id = typeof checkpointId === "string" ? checkpointId.trim() : "";
  if (!id) return { ok: false, error: "checkpointId обязателен" };
  const valid = /^(stash@\{\d+\}|[0-9a-f]{7,64})$/i.test(id);
  if (!valid) return { ok: false, error: "Некорректный checkpointId" };
  const reset = await git(root, ["reset", "--hard", "HEAD"]);
  if (!reset.ok) return { ok: false, checkpointId: id, error: reset.stderr || "git reset failed" };
  const applied = await git(root, ["stash", "apply", "--index", id]);
  if (!applied.ok) return { ok: false, checkpointId: id, error: applied.stderr || "git stash apply failed" };
  return { ok: true, checkpointId: id };
}

export interface CleanupCheckpointsOptions {
  repoDir: string;
  keep?: number;
  maxAgeMs?: number;
  now?: number;
}

export interface CleanupCheckpointsResult {
  ok: boolean;
  removed: string[];
  kept: number;
  error?: string;
}

/**
 * QW-3: удаляет старые checkpoint-снимки, сохраняя `keep` новейших и не
 * трогая снимки моложе `maxAgeMs`. Не-checkpoint записи stash не удаляются.
 */
export async function cleanupOldCheckpoints(options: CleanupCheckpointsOptions): Promise<CleanupCheckpointsResult> {
  const root = await isGitRepository(options?.repoDir);
  if (!root) return { ok: false, removed: [], kept: 0, error: "Каталог не является git-репозиторием" };
  const keep =
    typeof options.keep === "number" && Number.isInteger(options.keep) && options.keep >= 0 ? options.keep : 10;
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const maxAgeMs =
    typeof options.maxAgeMs === "number" && Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0
      ? options.maxAgeMs
      : null;
  const all = await listCheckpoints(root);
  const sorted = [...all].sort((a, b) => b.unix - a.unix || a.id.localeCompare(b.id));
  const keepIds = new Set<string>();
  sorted.forEach((item, index) => {
    const tooOld = maxAgeMs !== null && now - item.unix * 1000 > maxAgeMs;
    if (index < keep || (maxAgeMs !== null && !tooOld)) keepIds.add(item.id);
  });
  const toDrop = all
    .filter((item) => !keepIds.has(item.id))
    .map((item) => ({ item, index: Number(/^stash@\{(\d+)\}$/.exec(item.stashRef)?.[1] ?? Number.NaN) }))
    .filter((entry) => Number.isInteger(entry.index))
    .sort((a, b) => b.index - a.index);
  const removed: string[] = [];
  for (const { item, index } of toDrop) {
    const dropped = await git(root, ["stash", "drop", `stash@{${index}}`]);
    if (dropped.ok) removed.push(item.id);
  }
  return { ok: true, removed, kept: all.length - removed.length };
}
