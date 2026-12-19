/**
 * A-2.1/A-2.2/A-3.1: env-профили, жёсткая изоляция сред, связь задачи и
 * запуска через профиль, а также детерминированная регистрация артефактов.
 *
 * Модуль намеренно чистый: никаких чтений системных часов, файлов, сети и
 * внешних процессов. Всё, что нужно вызывающему коду, — явные входы.
 */

import { createHash } from "node:crypto";

/** Допустимые профили окружения. */
export type EnvironmentName = "dev" | "staging" | "prod";

/** Без явного выбора используется dev. */
export const DEFAULT_ENVIRONMENT: EnvironmentName = "dev";

export const ENVIRONMENT_NAMES: readonly EnvironmentName[] = ["dev", "staging", "prod"];

/**
 * CROSS-ENV deny-список: эти ключи не имеют права переходить из одной среды
 * в другую (ни через ручной ввод, ни через наследование переменных).
 */
export const CROSS_ENV_DENY: readonly string[] = [
  "API_TOKEN",
  "DATABASE_URL",
  "SECRET_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "OPENCODE_API_KEY",
];

/** Один профиль environment: только свои переменные и общий deny-список. */
export interface EnvironmentProfile {
  readonly name: EnvironmentName;
  readonly description: string;
  /** Переменные этого профиля — без заимствований из других сред. */
  readonly variables: Readonly<Record<string, string>>;
  /** CROSS-ENV deny-список, обязательный для каждого профиля. */
  readonly deny: readonly string[];
}

/**
 * Жёсткая изоляция: у каждого профиля свой собственный набор переменных.
 * Общие ключи (APP_ENV, API_BASE_URL, LOG_LEVEL) имеют разные значения, а
 * уникальные ключи с префиксами DEV_, STAGING_ и PROD_ не встречаются в других
 * профилях.
 */
export const ENVIRONMENT_PROFILES: Readonly<Record<EnvironmentName, EnvironmentProfile>> = {
  dev: {
    name: "dev",
    description: "Локальная разработка",
    variables: {
      APP_ENV: "dev",
      API_BASE_URL: "http://localhost:3000",
      LOG_LEVEL: "debug",
      DEV_HOT_RELOAD: "true",
    },
    deny: CROSS_ENV_DENY,
  },
  staging: {
    name: "staging",
    description: "Предрелизный стенд",
    variables: {
      APP_ENV: "staging",
      API_BASE_URL: "https://staging.example.invalid",
      LOG_LEVEL: "info",
      STAGING_GATEWAY: "https://gateway.staging.example.invalid",
    },
    deny: CROSS_ENV_DENY,
  },
  prod: {
    name: "prod",
    description: "Продукционная среда",
    variables: {
      APP_ENV: "prod",
      API_BASE_URL: "https://api.example.invalid",
      LOG_LEVEL: "warn",
      PROD_REGION: "eu-central-1",
    },
    deny: CROSS_ENV_DENY,
  },
};

export function isEnvironmentName(value: unknown): value is EnvironmentName {
  return typeof value === "string" && (ENVIRONMENT_NAMES as readonly string[]).includes(value);
}

/** Явный выбор профиля; отсутствие или неизвестное значение → dev. */
export function resolveEnvironmentName(value?: unknown): EnvironmentName {
  return isEnvironmentName(value) ? value : DEFAULT_ENVIRONMENT;
}

export function resolveEnvironment(value?: unknown): EnvironmentProfile {
  return ENVIRONMENT_PROFILES[resolveEnvironmentName(value)];
}

/** Свежая копия только своих переменных профиля. */
export function environmentVariables(name?: unknown): Record<string, string> {
  return { ...resolveEnvironment(name).variables };
}

/**
 * Проверка CROSS-ENV: запрещённый ключ или переменная, принадлежащая другой
 * среде, не должна попасть в выбранный профиль. Возвращает причины (пусто — OK).
 */
export function crossEnvViolations(name: unknown, incoming: Readonly<Record<string, string>>): string[] {
  const profile = resolveEnvironment(name);
  const ownKeys = new Set(Object.keys(profile.variables));
  const deny = new Set(profile.deny);
  const foreignKeys = new Set<string>();
  for (const other of ENVIRONMENT_NAMES) {
    if (other === profile.name) continue;
    for (const key of Object.keys(ENVIRONMENT_PROFILES[other].variables)) {
      if (!ownKeys.has(key)) foreignKeys.add(key);
    }
  }
  const violations: string[] = [];
  for (const key of Object.keys(incoming).sort()) {
    if (deny.has(key)) violations.push(`CROSS-ENV deny: ${key}`);
    else if (foreignKeys.has(key)) violations.push(`CROSS-ENV: ${key} принадлежит другой среде`);
  }
  return violations;
}

/* ------------------------------------------------------------------------- *
 * A-2.2: связь профиля задачи и профиля запуска.
 * ------------------------------------------------------------------------- */

/** Вердикт проверки профилей: содержит обе среды и их описания (env). */
export interface EnvironmentVerdict {
  readonly ok: boolean;
  readonly reason: string;
  readonly taskEnvironment: EnvironmentName;
  readonly runEnvironment: EnvironmentName;
  readonly env: {
    readonly task: EnvironmentProfile;
    readonly run: EnvironmentProfile;
  };
}

/**
 * Запуск разрешён только когда профиль задачи совпадает с профилем запуска.
 * Оба входа неявно дефолтят в dev — «без явного выбора используется dev».
 */
export function checkEnvironmentCompatibility(task: unknown, run: unknown): EnvironmentVerdict {
  const taskEnvironment = resolveEnvironmentName(task);
  const runEnvironment = resolveEnvironmentName(run);
  const ok = taskEnvironment === runEnvironment;
  return {
    ok,
    reason: ok
      ? ""
      : `Профиль задачи "${taskEnvironment}" не совпадает с профилем запуска ` +
        `"${runEnvironment}": выполнение заблокировано`,
    taskEnvironment,
    runEnvironment,
    env: {
      task: ENVIRONMENT_PROFILES[taskEnvironment],
      run: ENVIRONMENT_PROFILES[runEnvironment],
    },
  };
}

/** Исключение для вызывающих кодов, которым нужен Structured verdict. */
export class EnvironmentMismatchError extends Error {
  readonly verdict: EnvironmentVerdict;

  constructor(verdict: EnvironmentVerdict) {
    super(verdict.reason);
    this.name = "EnvironmentMismatchError";
    this.verdict = verdict;
  }
}

/* ------------------------------------------------------------------------- *
 * A-3.1: артефакты запуска (reports/coverage) как детерминированный список.
 * ------------------------------------------------------------------------- */

export type ArtifactContent = string | Uint8Array;

/** Вход регистратора: путь и содержимое — реальные файлы не читаются. */
export interface RunArtifactInput {
  path: string;
  content: ArtifactContent;
}

/** Запись запуска: путь, SHA-256 содержимого и размер в байтах. */
export interface RunArtifactRecord {
  path: string;
  sha256: string;
  size: number;
}

export type ArtifactEntries = Readonly<Record<string, ArtifactContent>> | readonly RunArtifactInput[];

function isArtifactInputList(entries: ArtifactEntries): entries is readonly RunArtifactInput[] {
  return Array.isArray(entries);
}

/** Приводит путь к одному виду: прямые слеши, без ведущего `./`. */
export function normalizeArtifactPath(value: string): string {
  return String(value ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

/** Типовые пути отчётов и coverage — для фильтрации на стороне вызывающего кода. */
export function isRunArtifactPath(value: string): boolean {
  const p = normalizeArtifactPath(value).toLowerCase();
  return (
    p.startsWith("reports/") ||
    p.startsWith("coverage/") ||
    p.endsWith(".lcov") ||
    p.endsWith(".info") ||
    p.endsWith("coverage-final.json") ||
    p.endsWith("cobertura-coverage.xml")
  );
}

/**
 * Чистая регистрация артефактов: детерминированная сортировка по пути,
 * дедупликация, SHA-256 и размер содержимого. Не читает часы и файлы —
 * тесты передают пути вместе с содержимым.
 */
export function registerRunArtifacts(entries: ArtifactEntries): RunArtifactRecord[] {
  const normalized: RunArtifactInput[] = isArtifactInputList(entries)
    ? entries.map((entry) => ({
        path: normalizeArtifactPath(entry.path),
        content: entry.content,
      }))
    : Object.entries(entries).map(([entryPath, content]) => ({
        path: normalizeArtifactPath(entryPath),
        content,
      }));
  const sorted = normalized
    .filter((entry) => entry.path.length > 0 && entry.content !== undefined && entry.content !== null)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const seen = new Set<string>();
  const records: RunArtifactRecord[] = [];
  for (const entry of sorted) {
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    const bytes = typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : Buffer.from(entry.content);
    records.push({
      path: entry.path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
    });
  }
  return records;
}

/* ------------------------------------------------------------------------- *
 * QW-6 (DX-1.3): dev-окружение, детерминированные фикстуры, chaos-режим и
 * hot-reload. Модуль остаётся чистым: никаких реальных файлов/сети/процессов,
 * таймеры и снимки передаются вызывающим явно.
 * ------------------------------------------------------------------------- */

export interface DevEnvironmentSetupOptions {
  environment?: EnvironmentName;
  fixtures?: number;
  seed?: number;
  chaosFailureRate?: number;
}

export interface DevFixture {
  id: string;
  name: string;
  index: number;
  payload: { seed: number; index: number; hash: string };
}

export interface HotReloadHandle<T> {
  readonly running: boolean;
  readonly ticks: number;
  readonly reloads: number;
  readonly state: T;
  start(): void;
  stop(): void;
  tick(): T;
}

/** DX-1.3: `setupDevEnvironment` собирает профиль dev, фикстуры и chaos-настройки. */
export function setupDevEnvironment(options: DevEnvironmentSetupOptions = {}): {
  environment: EnvironmentName;
  variables: Record<string, string>;
  fixtures: DevFixture[];
  chaos: ChaosModeHandle;
  hotReload: boolean;
} {
  const environment = options.environment ?? DEFAULT_ENVIRONMENT;
  const fixtures = generateFixtures({ count: options.fixtures, seed: options.seed });
  return {
    environment,
    variables: environmentVariables(environment),
    fixtures,
    chaos: enableChaosMode({ failureRate: options.chaosFailureRate, seed: options.seed }),
    hotReload: environment === "dev",
  };
}

/** DX-1.3: детерминированные фикстуры (mulberry32, без случайности/времени). */
export function generateFixtures(options: { count?: number; seed?: number } = {}): DevFixture[] {
  const seed = typeof options.seed === "number" && Number.isFinite(options.seed) ? Math.trunc(options.seed) : 1;
  const count =
    typeof options.count === "number" && Number.isFinite(options.count)
      ? Math.max(0, Math.min(10_000, Math.trunc(options.count)))
      : 5;
  let state = seed >>> 0 || 1;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const fixtures: DevFixture[] = [];
  for (let index = 0; index < count; index++) {
    const token = Math.floor(next() * 0x1_0000_0000)
      .toString(16)
      .padStart(8, "0");
    const hash = createHash("sha256").update(`${seed}:${index}:${token}`).digest("hex").slice(0, 12);
    fixtures.push({ id: `fixture-${index + 1}`, name: `Fixture ${index + 1}`, index, payload: { seed, index, hash } });
  }
  return fixtures;
}

export interface ChaosModeHandle {
  enabled: boolean;
  failureRate: number;
  seed: number;
  config: { chaos: { failure_rate: number; seed: number } };
  shouldFail(stepKey: string | number): boolean;
}

/** DX-1.3: `enableChaosMode` с валидируемым `chaos.failure_rate` (0..1) и детерминированной пробой. */
export function enableChaosMode(options: { failureRate?: number; seed?: number } = {}): ChaosModeHandle {
  const failureRate = options.failureRate ?? 0;
  if (typeof failureRate !== "number" || !Number.isFinite(failureRate) || failureRate < 0 || failureRate > 1) {
    throw new Error("enableChaosMode: failureRate должен быть числом в диапазоне 0..1");
  }
  const seed = typeof options.seed === "number" && Number.isFinite(options.seed) ? Math.trunc(options.seed) : 0;
  return {
    enabled: failureRate > 0,
    failureRate,
    seed,
    config: { chaos: { failure_rate: failureRate, seed } },
    shouldFail(stepKey) {
      if (failureRate <= 0) return false;
      const digest = createHash("sha256")
        .update(`${seed}:${String(stepKey)}`)
        .digest();
      const sample = digest.readUInt32BE(0) / 0x1_0000_0000;
      return sample < failureRate;
    },
  };
}

export interface HotReloadOptions<T> {
  snapshot: () => T;
  onChange?: (next: T, previous: T) => T | void;
  initialState?: T;
  intervalMs?: number;
  /** Явный синхронный источник снимка вместо snapshot. */
  poll?: () => T;
  /** Максимум тиков для детерминированных тестов (0 = без лимита). */
  maxTicks?: number;
  /** Инъекция таймеров для тестов/встраивания. */
  timers?: {
    setInterval: (fn: () => void, ms: number) => unknown;
    clearInterval: (handle: unknown) => void;
  };
  onError?: (error: Error) => void;
}

/**
 * DX-1.3: `startHotReload` — опрос снимка, вызов `onChange` только при
 * изменении и сохранение состояния (initialState/предыдущее значение) между
 * перезагрузками. Реальный `setInterval` используется только в `start()`;
 * `tick()` доступен для детерминированной проверки.
 */
export function startHotReload<T>(options: HotReloadOptions<T>): HotReloadHandle<T> {
  if (typeof options.snapshot !== "function") throw new Error("startHotReload: snapshot обязателен");
  const source = options.poll ?? options.snapshot;
  const intervalMs =
    typeof options.intervalMs === "number" && Number.isFinite(options.intervalMs)
      ? Math.max(1, Math.trunc(options.intervalMs))
      : 500;
  const maxTicks =
    typeof options.maxTicks === "number" && Number.isFinite(options.maxTicks)
      ? Math.max(0, Math.trunc(options.maxTicks))
      : 0;
  const timers = options.timers ?? {
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>),
  };
  let current = options.initialState as T;
  let hasCurrent = options.initialState !== undefined;
  let running = false;
  let timer: unknown = null;
  let ticks = 0;
  let reloads = 0;

  const tick = (): T => {
    ticks++;
    let next: T;
    try {
      next = source();
    } catch (error: unknown) {
      options.onError?.(error instanceof Error ? error : new Error(String(error)));
      return current;
    }
    const changed = !hasCurrent || JSON.stringify(next) !== JSON.stringify(current);
    if (changed) {
      const applied = options.onChange ? options.onChange(next, current) : undefined;
      current = applied === undefined ? next : applied;
      hasCurrent = true;
      reloads++;
    }
    if (maxTicks > 0 && ticks >= maxTicks) stop();
    return current;
  };

  const schedule = (): void => {
    if (!running) return;
    timer = timers.setInterval(() => tick(), intervalMs);
    if (timer && typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref?: () => void }).unref?.();
    }
  };

  const stop = (): void => {
    if (!running) return;
    running = false;
    if (timer !== null) {
      timers.clearInterval(timer);
      timer = null;
    }
  };

  return {
    get running() {
      return running;
    },
    get ticks() {
      return ticks;
    },
    get reloads() {
      return reloads;
    },
    get state() {
      return current;
    },
    start() {
      if (running) return;
      running = true;
      tick();
      schedule();
    },
    stop,
    tick,
  };
}
