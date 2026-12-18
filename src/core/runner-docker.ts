import type { CommandInvoke, Runner, RunnerCommand, RunnerDeps, RunnerLaunch, RunnerResult } from "./runner.js";
import { binaryAvailable, spawnInvoke, validateLaunch } from "./runner.js";

export const DEFAULT_DOCKER_BINARY = "docker";

/**
 * SE-1.1: параметры песочницы для quality gate / ad-hoc runner.
 * Все поля опциональны; без `sandbox` команда собирается как раньше
 * (обратная совместимость). Это ограничения контейнера, а не изоляция хоста:
 * Docker daemon не запущен — физический smoke невозможен, проверяется
 * детерминированная сборка argv через fake binary.
 */
export interface DockerSandboxOptions {
  /** Сеть контейнера; поддерживается только `none` (полная изоляция). */
  network?: "none";
  /** Только для чтения корневой FS (volumes монтируются отдельно). */
  readOnly?: boolean;
  /** Сброс всех Linux capabilities. */
  capDropAll?: boolean;
  /** Запрет privilege escalation. */
  noNewPrivileges?: boolean;
  /** Жёсткий лимит процессов (1..4096). */
  pidsLimit?: number;
  /** Лимит памяти docker-формата, например `512m`. */
  memory?: string;
  /** Лимит CPU, например `0.5`. */
  cpus?: number;
  /**
   * QW-6/SE-1.1: хосты, которым gate-команда вправе ходить в сеть. При
   * `network: "none"` непустой список — ошибка (нужен прокси, а не тихий
   * ignore): allowlist доменов честно несовместим с полной изоляцией.
   */
  allowedDomains?: string[];
  /** QW-6/SE-1.1: каталоги хоста, монтируемые в контейнер как writable. */
  writablePaths?: string[];
  /** QW-6/SE-1.1: каталоги хоста, монтируемые read-only поверх writable. */
  readOnlyPaths?: string[];
}

export const DEFAULT_DOCKER_SANDBOX: Required<
  Omit<DockerSandboxOptions, "allowedDomains" | "writablePaths" | "readOnlyPaths">
> = {
  network: "none",
  readOnly: true,
  capDropAll: true,
  noNewPrivileges: true,
  pidsLimit: 256,
  memory: "512m",
  cpus: 1,
};

/** Нормализует песочницу; только whitelisted поля, без мутации входа. */
export function normalizeDockerSandbox(value: unknown): DockerSandboxOptions | undefined {
  if (value === undefined || value === null || value === false) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Docker sandbox: ожидается объект с опциями песочницы");
  }
  const raw = value as Record<string, unknown>;
  const result: DockerSandboxOptions = {};
  if (raw.network !== undefined && raw.network !== "none") {
    throw new Error("Docker sandbox: поддерживается только network=none");
  }
  if (raw.network === "none") result.network = "none";
  for (const key of ["readOnly", "capDropAll", "noNewPrivileges"] as const) {
    const flag = raw[key];
    if (flag !== undefined && typeof flag !== "boolean") {
      throw new Error(`Docker sandbox: ${key} должен быть boolean`);
    }
    if (typeof flag === "boolean") result[key] = flag;
  }
  if (raw.pidsLimit !== undefined) {
    const limit = Number(raw.pidsLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 4096) {
      throw new Error("Docker sandbox: pidsLimit должен быть целым 1..4096");
    }
    result.pidsLimit = limit;
  }
  if (raw.memory !== undefined) {
    if (typeof raw.memory !== "string") {
      throw new Error("Docker sandbox: memory должен быть строкой docker-формата (например 512m)");
    }
    const memory = raw.memory.trim();
    if (!/^\d+[kmg]$/i.test(memory)) {
      throw new Error("Docker sandbox: memory должен быть docker-формата (например 512m)");
    }
    result.memory = memory.toLowerCase();
  }
  if (raw.cpus !== undefined) {
    const cpus = Number(raw.cpus);
    if (!Number.isFinite(cpus) || cpus <= 0 || cpus > 128) {
      throw new Error("Docker sandbox: cpus должен быть числом 0..128");
    }
    result.cpus = cpus;
  }
  const stringList = (value: unknown, field: string): string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
      throw new Error(`Docker sandbox: ${field} должен быть массивом непустых строк`);
    }
    return [...new Set(value.map((item) => String(item).trim()))];
  };
  const allowedDomains = stringList(raw.allowedDomains, "allowedDomains");
  if (allowedDomains !== undefined) {
    for (const domain of allowedDomains) {
      if (
        !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/i.test(domain) ||
        domain.includes("://") ||
        domain.includes("/")
      ) {
        throw new Error(`Docker sandbox: allowedDomains: невалидный хост «${domain}»`);
      }
    }
    result.allowedDomains = allowedDomains;
  }
  const writablePaths = stringList(raw.writablePaths, "writablePaths");
  if (writablePaths !== undefined) result.writablePaths = writablePaths;
  const readOnlyPaths = stringList(raw.readOnlyPaths, "readOnlyPaths");
  if (readOnlyPaths !== undefined) result.readOnlyPaths = readOnlyPaths;
  return result;
}

/**
 * SE-1.1: детерминированные docker-флаги песочницы. Порядок зафиксирован,
 * чтобы команду можно было сравнивать в тестах без запуска контейнера.
 */
export function buildDockerSandboxArgs(value?: DockerSandboxOptions | null): string[] {
  if (!value) return [];
  const options = { ...DEFAULT_DOCKER_SANDBOX, ...value };
  const args: string[] = [];
  if (options.network === "none") args.push("--network=none");
  if (options.readOnly) args.push("--read-only");
  if (options.capDropAll) args.push("--cap-drop=ALL");
  if (options.noNewPrivileges) args.push("--security-opt=no-new-privileges");
  if (options.pidsLimit !== undefined) args.push(`--pids-limit=${options.pidsLimit}`);
  if (options.memory !== undefined) args.push(`--memory=${options.memory}`);
  if (options.cpus !== undefined) args.push(`--cpus=${options.cpus}`);
  return args;
}

export interface DockerRunnerOptions {
  /** Образ контейнера, например `alpine:3.20`. */
  image: string;
  deps?: RunnerDeps;
  /** SE-1.1: опциональная песочница gate/runner. */
  sandbox?: DockerSandboxOptions;
}

/**
 * D-1.2: адаптер docker CLI. Команда собирается детерминированно (фиксированный
 * порядок флагов, сортировка env) и никогда не выполняется при resolve/dry-run;
 * выполнение происходит только в execute через явный транспорт.
 */
export function createDockerRunner(options: DockerRunnerOptions): Runner {
  const image = (options.image ?? "").trim();
  const deps = options.deps;
  const binary = deps?.dockerBinary ?? DEFAULT_DOCKER_BINARY;

  const runner: Runner = {
    name: "docker",
    available: () => Boolean(image) && binaryAvailable(binary, deps),
    buildCommand: (launch: RunnerLaunch): RunnerCommand => {
      if (!image) throw new Error("Docker runner: image is required");
      validateLaunch(launch);
      const args: string[] = ["run", "--rm", ...buildDockerSandboxArgs(options.sandbox)];
      if (launch.workdir) args.push("--workdir", launch.workdir);
      // QW-12: --workdir сам по себе не монтирует хост-каталог. Явные monтирования
      // дают возможность пробросить репозиторий в контейнер.
      for (const volume of launch.volumes ?? []) args.push("-v", volume);
      // QW-12: --env K=V виден в argv и docker inspect. envFile уводит секреты
      // в файл с правами 0600; simultанная передача env запрещена, чтобы не
      // получить тихую рассинхронизацию двух источников.
      if (launch.envFile && launch.env && Object.keys(launch.env).length > 0) {
        throw new Error("Docker runner: env and envFile are mutually exclusive");
      }
      if (launch.envFile) {
        args.push("--env-file", launch.envFile);
      } else {
        const env = launch.env ?? {};
        const keys = Object.keys(env)
          .filter((key) => env[key] !== undefined)
          .sort();
        for (const key of keys) args.push("--env", `${key}=${env[key] ?? ""}`);
      }
      args.push(image, launch.command, ...launch.args);
      return { command: binary, args };
    },
    execute: (launch, invoke: CommandInvoke = spawnInvoke): Promise<RunnerResult> => {
      const built = runner.buildCommand(launch);
      return invoke(built.command, built.args);
    },
  };
  return runner;
}

/* ------------------------------------------------------------------------- *
 * QW-6 (SE-1.1): `executeInSandbox` — выполнение quality-gate команды в
 * Docker-песочнице поверх runner-инвокера. Реальный контейнер требует
 * Docker daemon; здесь проверяется детерминированная сборка команды и
 * честная ошибка при несовместимых опциях, без запуска при resolve.
 * ------------------------------------------------------------------------- */

export interface SandboxGateLaunch {
  command: string;
  args?: string[];
  workdir?: string;
  env?: Record<string, string | undefined>;
  envFile?: string;
}

export interface ExecuteInSandboxOptions {
  image: string;
  sandbox?: DockerSandboxOptions;
  deps?: RunnerDeps;
  invoke?: CommandInvoke;
}

/** SE-1.1: volumes из sandbox-путей: writable — rw, readOnlyPaths с `:ro`. */
export function buildSandboxVolumes(value?: DockerSandboxOptions | null): string[] {
  if (!value) return [];
  const volumes: string[] = [];
  for (const path of value.writablePaths ?? []) volumes.push(`${path}:${path}`);
  for (const path of value.readOnlyPaths ?? []) volumes.push(`${path}:${path}:ro`);
  return volumes;
}

/**
 * SE-1.1: исполняет quality-gate команду в песочнице. Непустой
 * `allowedDomains` при `network: "none"` — явная ошибка: доменный allowlist
 * требует прокси/фильтра, а не молчаливого включения сети.
 */
export async function executeInSandbox(
  launch: SandboxGateLaunch,
  options: ExecuteInSandboxOptions,
): Promise<RunnerResult> {
  const sandbox = normalizeDockerSandbox(options.sandbox) ?? options.sandbox;
  if (sandbox?.allowedDomains && sandbox.allowedDomains.length > 0) {
    throw new Error(
      "Docker sandbox: allowedDomains несовместим с network=none — нужен явный egress-proxy; сеть не включается молча",
    );
  }
  const runner = createDockerRunner({ image: options.image, sandbox, deps: options.deps });
  const volumes = buildSandboxVolumes(sandbox);
  return runner.execute(
    {
      command: launch.command,
      args: launch.args ?? [],
      workdir: launch.workdir,
      env: launch.env,
      envFile: launch.envFile,
      volumes: [...(volumes ?? [])],
    },
    options.invoke ?? spawnInvoke,
  );
}
