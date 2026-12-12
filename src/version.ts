import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

let cached: string | null = null;

/** PL-150: идентификатор файла модуля на диске (mtime + размер). */
export interface ModuleStamp {
  mtimeMs: number;
  size: number;
}

function readModuleStamp(file: string): ModuleStamp | null {
  try {
    const stat = fs.statSync(file);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

/**
 * PL-150: метка загруженного модуля фиксируется в момент импорта. Если после
 * `npm run build` файл на диске изменился, а процесс не перезапускался,
 * загруженный код уже не совпадает с рабочим чек-аутом.
 */
const loadedModuleStamp = readModuleStamp(fileURLToPath(import.meta.url));

/** PL-150: сравнение метки загруженного модуля с файлом на диске. */
export function isDistStale(loaded: ModuleStamp | null, onDisk: ModuleStamp | null): boolean {
  if (!loaded || !onDisk) return false;
  return loaded.mtimeMs !== onDisk.mtimeMs || loaded.size !== onDisk.size;
}

interface PackageIdentity {
  name?: string;
  version?: string;
}

/** ST-65.24: идентичность пакета, участвующая в сравнении. */
export interface PackageIdentityRef {
  name: string | null;
  version: string | null;
  /** Корень пакета для загруженной копии / путь к manifest для workspace. */
  path: string;
}

/** ST-65.24: машиночитаемое уточнение причины staleInstallation. */
export type StaleDetail = "none" | "version-mismatch" | "name-mismatch" | "outside-workspace-no-manifest";

function readPackage(root: string): PackageIdentity | null {
  try {
    const raw = fs.readFileSync(path.join(root, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as PackageIdentity;
    return pkg && typeof pkg === "object" ? pkg : null;
  } catch {
    return null;
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * QA-HYB-1: домашний каталог — не выбранный пользователем проект, а cwd
 * харнесса по умолчанию (та же семантика, что у `resolveTaskDefaultDirectory`).
 */
function isHomeDirectory(dir: string): boolean {
  const resolved = path.resolve(dir);
  const home = path.resolve(os.homedir());
  if (resolved.toLowerCase() === home.toLowerCase()) {
    return true;
  }
  // macOS: process.cwd() возвращает физический путь (/private/var/...),
  // а os.homedir() — логический ($HOME с /var/...): сверяем realpath.
  try {
    return fs.realpathSync(resolved).toLowerCase() === fs.realpathSync(home).toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Версия плагина из package.json.
 *
 * Читается в рантайме из корня пакета рядом со скомпилированным модулем
 * (dist/version.js -> ../package.json). Если файл недоступен — «unknown».
 */
export function getPluginVersion(): string {
  if (cached) return cached;
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const raw = fs.readFileSync(path.join(here, "..", "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { version?: unknown };
    cached = typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "unknown";
  } catch {
    cached = "unknown";
  }
  return cached;
}

export interface PluginDiagnostics {
  /** Версия загруженного плагина (из его собственного package.json). */
  version: string;
  /** Абсолютный путь загруженного модуля (dist/version.js). */
  modulePath: string;
  /** Корень пакета загруженного плагина. */
  packageRoot: string;
  /** Текущий рабочий каталог харнесса (process.cwd()). */
  workspaceRoot: string;
  /** Версия package.json в рабочем каталоге, если он является чек-аутом плагина. */
  workspaceVersion: string | null;
  /** Загружен ли плагин из того же каталога, что и рабочий (или его подкаталога). */
  loadedFromWorkspace: boolean;
  /** PL-146: является ли рабочий каталог чек-аутом этого пакета (манифест найден). */
  workspaceIsCheckout: boolean;
  /** PL-150: `dist/version.js` на диске отличается от уже загруженного модуля. */
  distStale: boolean;
  /**
   * Признак рассинхрона установки: в рабочем каталоге лежит манифест того же
   * пакета, но с другой версией. Это ровно случай «OpenCode грузит старый
   * plugin по неактуальному пути» (см. P1 в ROADMAP).
   */
  staleInstallation: boolean;
  /** Машиночитаемая причина: "ok" | "identity-mismatch" | "no-workspace-manifest". */
  reason: "ok" | "identity-mismatch" | "no-workspace-manifest";
  /**
   * ST-65.24: ожидаемая идентичность — манифест загруженного плагина рядом с dist.
   */
  expectedIdentity: PackageIdentityRef;
  /**
   * ST-65.24: фактическая идентичность — манифест в рабочем каталоге,
   * `null`, если workspace не является чек-аутом пакета.
   */
  actualIdentity: PackageIdentityRef | null;
  /** ST-65.24: путь к проверенному manifest рабочего каталога, если он есть. */
  identityPath: string | null;
  /**
   * ST-65.24: было ли явное сравнение двух манифестов. `false` означает,
   * что `staleInstallation:true` — fail-open (QA-DEEP4-1), а не найденное расхождение версий.
   */
  identityCompared: boolean;
  /** ST-65.24: уточнение причины staleInstallation для живых зондов. */
  staleDetail: StaleDetail;
}

/**
 * Само-диагностика загруженного плагина для инструментов агента.
 * Позволяет увидеть, что запущенная копия не совпадает с чек-аутом, даже если
 * конфиг OpenCode ссылается на старый путь.
 *
 * PL-146: `workspaceDir` — явной рабочий каталог задачи (workingDirectory).
 * По умолчанию берётся `process.cwd()` харнесса, который может не быть
 * чек-аутом плагина; без аргумента поведение не меняется.
 *
 * PL-150: `modulePathOverride` нужен только тестам, чтобы смоделировать
 * пересобранный dist, не меняя файл загруженного модуля.
 */
export function getPluginDiagnostics(workspaceDir?: string, modulePathOverride?: string): PluginDiagnostics {
  const modulePath = path.resolve(modulePathOverride ?? fileURLToPath(import.meta.url));
  const packageRoot = path.dirname(path.dirname(modulePath));
  const workspaceRoot = path.resolve(workspaceDir ?? process.cwd());
  const loadedPkg = readPackage(packageRoot);
  const workspacePkg = readPackage(workspaceRoot);
  const version = getPluginVersion();

  const loadedFromWorkspace = isInside(packageRoot, workspaceRoot) || isInside(workspaceRoot, packageRoot);
  // PL-150: отдельно от рассинхрона версий отслеживаем пересобранный dist —
  // живой процесс Continue использует код, загруженный до npm run build.
  const distStale = isDistStale(loadedModuleStamp, readModuleStamp(modulePath));
  // QA-DEEP4-1: fail-open. Плагин загружен из каталога вне рабочего (например,
  // старый чек-аут), а манифеста в workspace нет — раньше это выглядело как
  // "норма" (no-workspace-manifest) и предупреждение не показывалось вовсе.
  // Помечаем как stale, чтобы get_dashboard_info/self-analysis честно сообщали
  // о возможном рассинхроне установки, вместо тихого использования чужой копии.
  const outsideWorkspace = !loadedFromWorkspace && !isInside(packageRoot, workspaceRoot);
  // QA-HYB-1: плагин загружен из собственного чек-аута (манифест рядом с модулем
  // читается), а workspaceRoot сессии — домашний каталог харнесса без манифеста.
  // Домашняя директория не является другим чек-аутом, с которым можно было бы
  // расходиться, поэтому fail-open здесь ложно помечал свою же установку как
  // stale (`identity-mismatch` без сравнения манифестов). Нейтральный каталог
  // вне чек-аута по-прежнему даёт fail-open (QA-DEEP4-1), а загруженная копия
  // без проверяемого манифеста — тоже.
  const homeWorkspace = isHomeDirectory(workspaceRoot);
  const failOpenStale = outsideWorkspace && workspacePkg === null && !(homeWorkspace && loadedPkg !== null);
  // PL-146: манифест в рабочем каталоге может быть как чек-аутом плагина,
  // так и чужим пакетом. Различаем эти случаи, чтобы не называть «расхождением
  // версий» ситуацию, когда каталог вообще не является чек-аутом.
  const workspaceIsCheckout =
    workspacePkg !== null &&
    (workspacePkg.name === undefined || loadedPkg?.name === undefined || workspacePkg.name === loadedPkg.name);
  const sameIdentity = workspaceIsCheckout && workspacePkg?.version === version;

  // ST-65.24: фиксируем обе стороны сравнения, чтобы живой зонд отличал
  // реальное расхождение версий от fail-open вне чек-аута (QA-DEEP4-1).
  const identityPath = workspacePkg ? path.join(workspaceRoot, "package.json") : null;
  const expectedIdentity: PackageIdentityRef = {
    name: loadedPkg?.name ?? null,
    version: loadedPkg?.version ?? version,
    path: packageRoot,
  };
  let actualIdentity: PackageIdentityRef | null = null;
  if (workspacePkg && identityPath) {
    actualIdentity = {
      name: workspacePkg.name ?? null,
      version: workspacePkg.version ?? null,
      path: identityPath,
    };
  }
  const identityCompared = workspacePkg !== null && loadedPkg !== null;
  const staleDetail: StaleDetail =
    workspacePkg === null
      ? failOpenStale
        ? "outside-workspace-no-manifest"
        : "none"
      : sameIdentity
        ? "none"
        : workspacePkg.name !== loadedPkg?.name
          ? "name-mismatch"
          : "version-mismatch";

  return {
    version,
    modulePath,
    packageRoot,
    workspaceRoot,
    workspaceVersion: workspacePkg?.version ?? null,
    loadedFromWorkspace,
    workspaceIsCheckout,
    distStale,
    staleInstallation: (workspacePkg !== null && !sameIdentity) || failOpenStale,
    reason:
      workspacePkg === null
        ? failOpenStale
          ? "identity-mismatch"
          : "no-workspace-manifest"
        : sameIdentity
          ? "ok"
          : "identity-mismatch",
    expectedIdentity,
    actualIdentity,
    identityPath,
    identityCompared,
    staleDetail,
  };
}

/**
 * ST-65.11: без явного `workingDirectory` харнесс может сообщить в качестве
 * проекта домашний каталог (например, когда агент запущен вне чек-аута). Тогда
 * локальный агент стартует вне plugin-проекта и не видит его ROADMAP/тестов.
 * Возвращаем корень загруженного плагина (из манифеста рядом с dist/version.js),
 * если кандидат отсутствует или это домашний каталог; любой другой проект
 * (включая stale-чек-аут) сохраняется как есть — явный выбор пользователя
 * и диагностика рассинхрона должны продолжать работать.
 */
export function resolveTaskDefaultDirectory(candidate?: string): string {
  const pluginRoot = getPluginDiagnostics().packageRoot;
  const raw = candidate?.trim() || process.cwd();
  const resolved = path.resolve(raw);
  return isHomeDirectory(resolved) ? pluginRoot : resolved;
}
