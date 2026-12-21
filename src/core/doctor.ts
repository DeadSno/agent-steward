/**
 * PROD-2: диагностика окружения `agent-steward doctor` / `status --json`.
 *
 * Модуль намеренно живёт здесь, а не в `src/index.ts` (инвариант ST-88.1),
 * и не импортирует CLI/сервер. Все внешние эффекты (файлы, сеть localhost,
 * планировщик ОС, БД) вынесены в зависимости: это позволяет физически
 * проверить диагноз на намеренно сломанных компонентах без реальной поломки.
 *
 * Гарантии:
 *  - никаких сетевых/платных вызовов; local-model — только localhost;
 *  - значения секретов NEVER не попадают ни в human-, ни в JSON-вывод;
 *  - стабильная схема JSON (schemaVersion: 1) и exit-коды: 0 — ok/warn/skip,
 *    1 — хотя бы одна error, 2 — неверные аргументы (это делает CLI).
 */
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { createRequire } from "node:module";
import { getDbFile } from "../db/index.js";
import { SCHEMA_VERSION } from "../db/schema.js";
import { getSettingsFilePath, loadSettings } from "../settings.js";
import { buildInstallPlan, detectOpenCodeLine, isNodeSupported, MIN_NODE_VERSION } from "../install-one-command.js";
import { createSchedulerBackend } from "./scheduler/index.js";
import { runLocalModelDoctor, type LocalModelDoctorReport } from "./local-model-probe.js";
import { DEFAULT_HYBRID_POLICY, isHybridRouterV2EnforceEnabled, loadHybridPolicy } from "./hybrid-policy.js";
import { listSecrets } from "./secrets.js";

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  if (typeof err === "number" || typeof err === "boolean" || typeof err === "bigint") {
    return String(err);
  }
  return "неизвестная ошибка";
}

export const DOCTOR_SCHEMA_VERSION = 1;
/** Порты дашборда совпадают с профилями сервера (src/server.ts). */
export const DASHBOARD_PORT_CANDIDATES = [3782, 4782, 5782] as const;

export type DoctorStatus = "ok" | "warn" | "error" | "skip";

export interface DoctorCheck {
  id: string;
  title: string;
  status: DoctorStatus;
  detail: string;
  hint?: string;
}

export interface DoctorSummary {
  ok: number;
  warn: number;
  error: number;
  skip: number;
}

export interface DoctorReport {
  schemaVersion: number;
  command: "doctor" | "status";
  version: string;
  generatedAt: string;
  overall: "ok" | "warn" | "error";
  exitCode: 0 | 1;
  checks: DoctorCheck[];
  summary: DoctorSummary;
}

export interface LocalDoctorSummary {
  reachable: boolean;
  vramBytes: number;
  recommendedTier: string;
  warnings: string[];
  exitCode: number;
}

export interface DoctorDbStatus {
  file: string;
  version: number;
  expected: number;
}

export interface DoctorSettingsStatus {
  defaultPolicy: string;
  egressConfigured: boolean;
  settingsPath: string;
  writable: boolean;
}

/**
 * Внедряемые зависимости. Каждая функция может бросить исключение — тогда
 * соответствующая проверка честно становится `error` с причиной, а не роняет
 * весь отчёт.
 */
export interface DoctorDeps {
  nodeVersion: string;
  platform: string;
  cwd: string;
  env: Record<string, string | undefined>;
  configPath: string;
  readConfig: () => string | null;
  countSchedulerTasks: () => number | Promise<number>;
  localDoctor: (() => Promise<LocalDoctorSummary>) | null;
  gateCommand: string | null;
  gateExists: (command: string) => boolean;
  loadPolicy: () => { retentionTarget: number; enforce: boolean };
  probeDb: () => DoctorDbStatus;
  probeDashboardPort: (port: number) => Promise<boolean>;
  loadPermissionSettings: () => DoctorSettingsStatus;
  listSecretNames: () => string[];
  version: string;
  now: () => string;
}

function checkError(id: string, title: string, err: unknown): DoctorCheck {
  return {
    id,
    title,
    status: "error",
    detail: `проверка не выполнена: ${err instanceof Error ? err.message : String(err)}`,
  };
}

/** Выполняет все проверки; никогда не бросает — сломанная зависимость становится результатом. */
export async function runDoctorChecks(deps: DoctorDeps): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  // 1. Node.js >= 22.22.0 ( node:sqlite / chokidar 6 ).
  checks.push(
    isNodeSupported(deps.nodeVersion)
      ? {
          id: "node",
          title: "Node.js",
          status: "ok",
          detail: `${deps.nodeVersion} >= ${MIN_NODE_VERSION}`,
        }
      : {
          id: "node",
          title: "Node.js",
          status: "error",
          detail: `${deps.nodeVersion} < ${MIN_NODE_VERSION}`,
          hint: `Обновите Node.js до ${MIN_NODE_VERSION} или новее (engine-strict).`,
        },
  );

  // 2. OpenCode V1/V2 + ключ конфига.
  try {
    const text = deps.readConfig();
    if (text === null) {
      checks.push({
        id: "opencode",
        title: "OpenCode / конфиг",
        status: "warn",
        detail: `${deps.configPath}: файл не найден`,
        hint: "Выполните: npx -y agent-steward@latest install",
      });
    } else {
      const line = detectOpenCodeLine(text);
      const expectedKey = line === "v1" ? "plugin" : "plugins";
      const plan = buildInstallPlan({
        nodeVersion: deps.nodeVersion,
        opencodeLine: line,
        configPath: deps.configPath,
        cwd: deps.cwd,
      });
      checks.push(
        new RegExp(`["']${expectedKey}["']\\s*:`).test(text)
          ? {
              id: "opencode",
              title: "OpenCode / конфиг",
              status: "ok",
              detail: `${deps.configPath}: линия ${line}, ключ "${plan.configKey}" зарегистрирован`,
            }
          : {
              id: "opencode",
              title: "OpenCode / конфиг",
              status: "warn",
              detail: `${deps.configPath}: линия ${line}, ключ "${expectedKey}" не найден`,
              hint: "Выполните install или добавьте агента в ключ plugin (V1) / plugins (V2).",
            },
      );
    }
  } catch (err) {
    checks.push(checkError("opencode", "OpenCode / конфиг", err));
  }

  // 3. Планировщик ОС (недоступность = fail-open на polling, но причина видна).
  try {
    const count = await deps.countSchedulerTasks();
    checks.push({
      id: "scheduler",
      title: "Планировщик ОС",
      status: "ok",
      detail: `${deps.platform}: backend доступен, задач ${count}`,
    });
  } catch (err) {
    checks.push({
      id: "scheduler",
      title: "Планировщик ОС",
      status: "warn",
      detail: `backend недоступен (${err instanceof Error ? err.message : String(err)})`,
      hint: "Планировщик перейдёт на polling; проверьте права schtasks/crontab/launchd.",
    });
  }

  // 4. Ollama / LM Studio + VRAM (опциональный компонент).
  if (deps.localDoctor === null) {
    checks.push({
      id: "local-model",
      title: "Локальная модель",
      status: "skip",
      detail: "пропущено (--skip-local-model)",
    });
  } else {
    try {
      const local: LocalDoctorSummary = await deps.localDoctor();
      if (local.reachable) {
        checks.push({
          id: "local-model",
          title: "Локальная модель",
          status: "ok",
          detail:
            `localhost доступен, VRAM ${local.vramBytes} байт, tier ${local.recommendedTier}` +
            (local.warnings.length ? `; warnings: ${local.warnings.join("; ")}` : ""),
        });
      } else {
        checks.push({
          id: "local-model",
          title: "Локальная модель",
          status: "warn",
          detail:
            `localhost недоступен (exit ${local.exitCode})` +
            (local.warnings.length ? `: ${local.warnings.join("; ")}` : ""),
          hint: "Это опциональный компонент: включите Ollama/LM Studio для локального роутинга.",
        });
      }
    } catch (err) {
      checks.push({
        id: "local-model",
        title: "Локальная модель",
        status: "warn",
        detail: `проверка не выполнена: ${err instanceof Error ? err.message : String(err)}`,
        hint: "Опциональный компонент; остальные проверки продолжаются.",
      });
    }
  }

  // 5. Выбранный гейт (политика роутинга + опциональная проверка бинаря).
  try {
    const policy = deps.loadPolicy();
    const parts = [`retentionTarget=${policy.retentionTarget}`, `routerV2 enforce=${policy.enforce ? "on" : "off"}`];
    if (deps.gateCommand === null) {
      parts.push("гейт задаётся пер-задачно (глобально не настроен)");
      checks.push({
        id: "gate",
        title: "Выбранный гейт",
        status: "warn",
        detail: parts.join("; "),
        hint: "Передайте --gate <команда>, чтобы проверить доступность конкретного гейта.",
      });
    } else if (deps.gateExists(deps.gateCommand)) {
      parts.push(`команда "${deps.gateCommand}" найдена в PATH`);
      checks.push({
        id: "gate",
        title: "Выбранный гейт",
        status: "ok",
        detail: parts.join("; "),
      });
    } else {
      parts.push(`команда "${deps.gateCommand}" не найдена в PATH`);
      checks.push({
        id: "gate",
        title: "Выбранный гейт",
        status: "error",
        detail: parts.join("; "),
        hint: "Установите гейт или уберите --gate; без гейта эскалация невозможна.",
      });
    }
  } catch (err) {
    checks.push(checkError("gate", "Выбранный гейт", err));
  }

  // 6. SQLite: версия схемы PRAGMA user_version.
  try {
    const db = deps.probeDb();
    if (db.version === db.expected) {
      checks.push({
        id: "sqlite",
        title: "SQLite / схема",
        status: "ok",
        detail: `${db.file}: user_version=${db.version} (ожидается ${db.expected})`,
      });
    } else if (db.version === 0) {
      checks.push({
        id: "sqlite",
        title: "SQLite / схема",
        status: "warn",
        detail: `${db.file}: user_version=0 (БД ещё не инициализирована)`,
        hint: "Инициализация произойдёт при первом запуске задачи/дашборда.",
      });
    } else {
      checks.push({
        id: "sqlite",
        title: "SQLite / схема",
        status: "error",
        detail: `${db.file}: user_version=${db.version}, ожидается ${db.expected}`,
        hint:
          db.version > db.expected
            ? "БД новее плагина: обновите agent-steward."
            : "Требуется миграция: откройте дашборд или выполните задачу.",
      });
    }
  } catch (err) {
    checks.push(checkError("sqlite", "SQLite / схема", err));
  }

  // 7. Дашборд: TCP-probe известных портов (локальный процесс).
  try {
    let found: number | null = null;
    for (const port of DASHBOARD_PORT_CANDIDATES) {
      if (await deps.probeDashboardPort(port)) {
        found = port;
        break;
      }
    }
    checks.push(
      found === null
        ? {
            id: "dashboard",
            title: "Дашборд",
            status: "warn",
            detail: `порты ${DASHBOARD_PORT_CANDIDATES.join(", ")} не отвечают`,
            hint: "Запустите: agent-steward serve",
          }
        : {
            id: "dashboard",
            title: "Дашборд",
            status: "ok",
            detail: `дашборд отвечает на порту ${found}`,
          },
    );
  } catch (err) {
    checks.push({
      id: "dashboard",
      title: "Дашборд",
      status: "warn",
      detail: `probing не выполнен: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 8. Права / write-scope.
  try {
    const settings = deps.loadPermissionSettings();
    checks.push(
      settings.writable
        ? {
            id: "permissions",
            title: "Права / write-scope",
            status: "ok",
            detail: `policy=${settings.defaultPolicy}, egress=${settings.egressConfigured ? "configured" : "off"}, ${settings.settingsPath}: доступен для записи`,
          }
        : {
            id: "permissions",
            title: "Права / write-scope",
            status: "error",
            detail: `${settings.settingsPath}: каталог недоступен для записи (policy=${settings.defaultPolicy})`,
            hint: "Проверьте права пользователя на каталог плагина.",
          },
    );
  } catch (err) {
    checks.push(checkError("permissions", "Права / write-scope", err));
  }

  // 9. Секреты: только присутствие и имена. Никаких значений.
  try {
    const names = deps.listSecretNames();
    checks.push(
      names.length === 0
        ? {
            id: "secrets",
            title: "Секреты",
            status: "warn",
            detail: "секреты не настроены (значения не запрашивались)",
            hint: "Опционально: agent-steward secret list (выводит только маски).",
          }
        : {
            id: "secrets",
            title: "Секреты",
            status: "ok",
            detail: `найдено ${names.length}: ${names.join(", ")} (значения не выводятся)`,
          },
    );
  } catch (err) {
    checks.push(checkError("secrets", "Секреты", err));
  }

  const summary: DoctorSummary = { ok: 0, warn: 0, error: 0, skip: 0 };
  for (const item of checks) summary[item.status] += 1;
  const overall: DoctorReport["overall"] = summary.error > 0 ? "error" : summary.warn > 0 ? "warn" : "ok";

  return {
    schemaVersion: DOCTOR_SCHEMA_VERSION,
    command: "doctor",
    version: deps.version,
    generatedAt: deps.now(),
    overall,
    exitCode: summary.error > 0 ? 1 : 0,
    checks,
    summary,
  };
}

const STATUS_MARK: Record<DoctorStatus, string> = {
  ok: "[OK]",
  warn: "[WARN]",
  error: "[ERROR]",
  skip: "[SKIP]",
};

/** Human-форматтер: читаемый вывод без утечки секретов и без ANSI-кодов. */
export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [`agent-steward doctor ${report.version} — ${report.overall} (exit ${report.exitCode})`];
  for (const item of report.checks) {
    lines.push(`${STATUS_MARK[item.status]} ${item.title}: ${item.detail}`);
    if (item.hint) lines.push(`      -> ${item.hint}`);
  }
  lines.push(
    `Итого: ok=${report.summary.ok}, warn=${report.summary.warn}, ` +
      `error=${report.summary.error}, skip=${report.summary.skip}`,
  );
  return lines.join("\n");
}

/** Открывает БД только для чтения: doctor не должен мигрировать/создавать её. */
function defaultProbeDb(): DoctorDbStatus {
  const file = getDbFile();
  if (!existsSync(file)) return { file, version: 0, expected: SCHEMA_VERSION };
  const nodeRequire = createRequire(import.meta.url);
  const { DatabaseSync } = nodeRequire("node:sqlite") as {
    DatabaseSync: new (
      location: string,
      options?: Record<string, unknown>,
    ) => {
      prepare(sql: string): { all(): unknown[] };
      close(): void;
    };
  };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare("PRAGMA user_version").all() as { user_version?: number }[];
    const raw = rows[0]?.user_version;
    return {
      file,
      version: typeof raw === "number" ? raw : 0,
      expected: SCHEMA_VERSION,
    };
  } finally {
    db.close();
  }
}

function defaultGateExists(command: string): boolean {
  if (command.includes("/") || command.includes("\\")) {
    try {
      accessSync(command, constants.X_OK);
      return true;
    } catch {
      return existsSync(command);
    }
  }
  const extensions = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat", ".ps1"] : [""];
  const dirs = String(process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean);
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${command}${ext}`);
      if (existsSync(candidate)) return true;
    }
  }
  return false;
}

function probeTcpPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const finish = (value: boolean): void => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(300);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(port, "127.0.0.1");
  });
}

function toLocalSummary(report: LocalModelDoctorReport): LocalDoctorSummary {
  return {
    reachable: report.reachable,
    vramBytes: report.vramBytes,
    recommendedTier: report.recommendedTier,
    warnings: report.warnings,
    exitCode: report.exitCode,
  };
}

export interface DoctorEnvironmentOptions {
  version: string;
  configPath?: string;
  gateCommand?: string | null;
  skipLocalModel?: boolean;
  overrides?: Partial<DoctorDeps>;
}

/** Реальное окружение: всё, что делает CLI, собрано здесь. */
export async function createDoctorEnvironment(options: DoctorEnvironmentOptions): Promise<DoctorDeps> {
  // PROD-2: loadSettings()/loadHybridPolicy() открывают SQLite и могут
  // применить миграции. Версию схемы фиксируем ДО них, иначе doctor сам
  // «починит» сломанную БД и честно сообщит об ошибке не сможет.
  const dbStatusBeforeSettings = defaultProbeDb();
  const configPath = options.configPath
    ? path.resolve(process.cwd(), options.configPath)
    : path.resolve(process.cwd(), "opencode.jsonc");
  let settings: Awaited<ReturnType<typeof loadSettings>> | null = null;
  let settingsError: unknown = null;
  try {
    settings = await loadSettings();
  } catch (err) {
    settingsError = err;
  }
  let policy: ReturnType<typeof loadHybridPolicy> = null;
  let policyError: unknown = null;
  try {
    policy = loadHybridPolicy();
  } catch (err) {
    policyError = err;
  }
  const settingsPath = getSettingsFilePath();
  let writable = true;
  try {
    accessSync(path.dirname(settingsPath), constants.W_OK);
  } catch {
    writable = false;
  }
  const env = typeof process !== "undefined" && typeof process.env === "object" ? { ...process.env } : {};

  const base: DoctorDeps = {
    nodeVersion: process.version,
    platform: process.platform,
    cwd: process.cwd(),
    env,
    configPath,
    readConfig: () => {
      try {
        return readFileSync(configPath, "utf8");
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return null;
        throw err;
      }
    },
    countSchedulerTasks: async () => (await createSchedulerBackend().listTasks()).length,
    localDoctor: options.skipLocalModel ? null : async () => toLocalSummary(await runLocalModelDoctor({ load: false })),
    gateCommand: options.gateCommand ?? null,
    gateExists: (command: string) => {
      const fromEnv = env.AGENT_STEWARD_GATE?.trim();
      return defaultGateExists(fromEnv && fromEnv.length > 0 ? fromEnv : command);
    },
    loadPolicy: () => {
      if (policyError) {
        throw new Error(errorMessage(policyError));
      }
      return {
        retentionTarget: (policy ?? DEFAULT_HYBRID_POLICY).retentionTarget,
        enforce: isHybridRouterV2EnforceEnabled(),
      };
    },
    probeDb: () => dbStatusBeforeSettings,
    probeDashboardPort: probeTcpPort,
    loadPermissionSettings: () => {
      if (settingsError !== null || settings === null) {
        throw settingsError !== null ? new Error(errorMessage(settingsError)) : new Error("настройки недоступны");
      }
      return {
        defaultPolicy: settings.permissions.defaultPolicy,
        egressConfigured: settings.permissions.egress !== null,
        settingsPath,
        writable,
      };
    },
    listSecretNames: () => listSecrets().map((item) => item.name),
    version: options.version,
    now: () => new Date().toISOString(),
  };
  return { ...base, ...options.overrides };
}
