/**
 * Слой 1 роутера — статические правила горячего пути (Спринт 36.5.a).
 *
 * Таблица «тип задачи → транспорт + исполнитель» отвечает на вопрос «как
 * выполнять шаг» без модели: 0 токенов, чистая функция, мгновенный ответ.
 * Модель (слой 3) сюда не заглядывает — она только разбивает миссию на шаги
 * с типами, а маршрут выбирается по этой таблице (и по Capability Map из
 * слоя 2, см. src/db/capability-repo.ts).
 *
 * Модуль намеренно не импортирует ничего: ни БД, ни локальную модель, ни
 * транспорт. Это гарантирует, что горячий путь не тянет за собой побочных
 * эффектов и не может случайно вызвать модель.
 */

/** Транспорт доставки шага. */
export type RouterTransport = "direct" | "mcp" | "cloud";

/** Исполнитель шага: локальный процесс или облачная модель. */
export type RouterExecutor = "local" | "cloud";

/** Правило статической маршрутизации для одного типа задачи. */
export interface StaticRouteRule {
  /** Тип шага в нормализованном виде (нижний регистр, подчёркивания). */
  taskType: string;
  transport: RouterTransport;
  executor: RouterExecutor;
  /** Почему правило выглядит именно так — для логов и отчётов. */
  description: string;
}

/**
 * Встроенная таблица слоя 1.
 *
 * Совпадает с docs/ARCHITECTURE.md → «Слой 1 — статические правила»: известные
 * операции обслуживаются локально и напрямую, внешние системы — через MCP,
 * облачная модель — только там, где локально сделать нельзя.
 */
export const STATIC_ROUTE_RULES: readonly StaticRouteRule[] = Object.freeze([
  {
    taskType: "read_file",
    transport: "direct",
    executor: "local",
    description: "Чтение файла — прямое обращение к ФС, модель не нужна.",
  },
  {
    taskType: "write_file",
    transport: "direct",
    executor: "local",
    description: "Запись файла — прямое обращение к ФС, модель не нужна.",
  },
  {
    taskType: "run_tests",
    transport: "direct",
    executor: "local",
    description: "Тесты запускаются локальным процессом.",
  },
  {
    taskType: "mission",
    transport: "direct",
    executor: "local",
    description: "Ad-hoc миссия исполняется локально через обёртку без регистрации в ОС.",
  },
  {
    taskType: "apply_diff",
    transport: "direct",
    executor: "local",
    description: "Патч применяется локально, без внешних вызовов.",
  },
  {
    taskType: "github_create_pr",
    transport: "mcp",
    executor: "local",
    description: "Внешняя система GitHub — транспорт MCP, исполнитель локальный.",
  },
  {
    taskType: "jira_update_task",
    transport: "mcp",
    executor: "cloud",
    description: "Jira доступна только через MCP и облачный исполнитель.",
  },
]);

const ROUTE_TABLE: ReadonlyMap<string, StaticRouteRule> = new Map(
  STATIC_ROUTE_RULES.map((rule) => [rule.taskType, rule]),
);

/**
 * Нормализует тип задачи: `Run Tests`, `run-tests`, ` RUN_TESTS ` → `run_tests`.
 * Нужна, потому что план миссии может прийти из модели в свободной форме.
 */
export function normalizeTaskType(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/_+/g, "_");
}

/** Возвращает правило слоя 1 для типа задачи или `undefined`, если тип неизвестен. */
export function routeStaticStep(taskType: string): StaticRouteRule | undefined {
  if (typeof taskType !== "string" || taskType.trim() === "") {
    return undefined;
  }
  return ROUTE_TABLE.get(normalizeTaskType(taskType));
}

/** Есть ли для типа задачи статическое правило (0 токенов, без БД). */
export function isStaticTaskType(taskType: string): boolean {
  return routeStaticStep(taskType) !== undefined;
}

/** Снимок таблицы слоя 1 — для отчётов, GUI и тестов. */
export function listStaticRouteRules(): readonly StaticRouteRule[] {
  return STATIC_ROUTE_RULES;
}

/* ------------------------------------------------------------------------- *
 * QW-1: декларативный реестр исполнителей (local / cloud_free / cloud_paid)
 * без зашитых имён моделей и офлайн-выбор по измеренной матрице класс×модель.
 * Модуль остаётся чистым: ни БД, ни сети, ни вызова модели.
 * ------------------------------------------------------------------------- */

export type ExecutorPriceTier = "local" | "cloud_free" | "cloud_paid";

/** Описание исполнителя в декларативном реестре (без имён моделей). */
export interface ExecutorRegistryEntry {
  id: string;
  kind: "local" | "cloud";
  tier: ExecutorPriceTier;
  enabled?: boolean;
  /** Меньше — выше приоритет в шаблоне по умолчанию. */
  priority?: number;
  /** Типы задач, которые обслуживает исполнитель; `["*"]` — любые. */
  classes?: readonly string[];
}

export interface NormalizedExecutorRegistryEntry {
  id: string;
  kind: "local" | "cloud";
  tier: ExecutorPriceTier;
  enabled: boolean;
  priority: number;
  classes: readonly string[];
}

export interface ExecutorRegistryConfig {
  executors?: readonly ExecutorRegistryEntry[];
}

/** QW-1: шаблон по умолчанию — local → cloud_free → cloud_paid. */
export const DEFAULT_EXECUTOR_REGISTRY: readonly NormalizedExecutorRegistryEntry[] = Object.freeze([
  Object.freeze({
    id: "local",
    kind: "local" as const,
    tier: "local" as const,
    enabled: true,
    priority: 0,
    classes: Object.freeze(["*"]),
  }),
  Object.freeze({
    id: "cloud-free",
    kind: "cloud" as const,
    tier: "cloud_free" as const,
    enabled: true,
    priority: 1,
    classes: Object.freeze(["*"]),
  }),
  Object.freeze({
    id: "cloud-paid",
    kind: "cloud" as const,
    tier: "cloud_paid" as const,
    enabled: true,
    priority: 2,
    classes: Object.freeze(["*"]),
  }),
]);

const EXECUTOR_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const EXECUTOR_TIERS: readonly ExecutorPriceTier[] = ["local", "cloud_free", "cloud_paid"];

function isExecutorTier(value: unknown): value is ExecutorPriceTier {
  return typeof value === "string" && (EXECUTOR_TIERS as readonly string[]).includes(value);
}

/** Проверяет и нормализует декларативный реестр исполнителей. */
export function normalizeExecutorRegistry(
  input?: readonly ExecutorRegistryEntry[] | ExecutorRegistryConfig,
): readonly NormalizedExecutorRegistryEntry[] {
  let raw: readonly ExecutorRegistryEntry[];
  if (Array.isArray(input)) {
    raw = input as readonly ExecutorRegistryEntry[];
  } else if (input && typeof input === "object") {
    const configured = (input as ExecutorRegistryConfig).executors;
    raw = Array.isArray(configured) ? configured : DEFAULT_EXECUTOR_REGISTRY;
  } else {
    raw = DEFAULT_EXECUTOR_REGISTRY;
  }
  if (raw.length === 0) {
    throw new Error("QW-1: реестр исполнителей не может быть пустым.");
  }
  const ids = new Set<string>();
  return Object.freeze(
    raw.map((entry, index) => {
      const id = typeof entry?.id === "string" ? entry.id.trim() : "";
      if (!EXECUTOR_ID_RE.test(id)) {
        throw new Error(`QW-1: некорректный id исполнителя "${String(entry?.id ?? "")}".`);
      }
      if (ids.has(id)) throw new Error(`QW-1: дублирующийся id исполнителя "${id}".`);
      ids.add(id);
      const kind = entry.kind;
      if (kind !== "local" && kind !== "cloud") {
        throw new Error(`QW-1: исполнитель "${id}" должен иметь kind local или cloud.`);
      }
      const tier = entry.tier;
      if (!isExecutorTier(tier)) {
        throw new Error(`QW-1: исполнитель "${id}" должен иметь tier local, cloud_free или cloud_paid.`);
      }
      if (kind === "local" && tier !== "local") {
        throw new Error(`QW-1: локальный исполнитель "${id}" не может иметь tier ${tier}.`);
      }
      if (kind === "cloud" && tier === "local") {
        throw new Error(`QW-1: облачный исполнитель "${id}" не может иметь tier local.`);
      }
      const priority = entry.priority ?? index;
      if (typeof priority !== "number" || !Number.isFinite(priority) || priority < 0) {
        throw new Error(`QW-1: priority исполнителя "${id}" должен быть неотрицательным числом.`);
      }
      if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
        throw new Error(`QW-1: enabled исполнителя "${id}" должен быть boolean.`);
      }
      const rawClasses = entry.classes ?? ["*"];
      if (!Array.isArray(rawClasses) || rawClasses.length === 0) {
        throw new Error(`QW-1: classes исполнителя "${id}" должны быть непустым массивом.`);
      }
      const classes: string[] = [];
      for (const item of rawClasses) {
        if (typeof item !== "string" || !item.trim()) {
          throw new Error(`QW-1: пустой класс задачи у исполнителя "${id}".`);
        }
        const normalized = item.trim() === "*" ? "*" : normalizeTaskType(item);
        if (!classes.includes(normalized)) classes.push(normalized);
      }
      return Object.freeze({
        id,
        kind,
        tier,
        enabled: entry.enabled !== false,
        priority,
        classes: Object.freeze(classes),
      });
    }),
  );
}

/**
 * QW-1: вывод ценового tier по имени исполнителя и средней стоимости.
 * Имена вида `mission-wrapper-cloud`/`opencode` не содержат имён моделей.
 */
export function inferExecutorPriceTier(executor: string, avgCostUsd?: number | null): ExecutorPriceTier | "unknown" {
  const value = String(executor ?? "")
    .trim()
    .toLowerCase();
  if (!value) return "unknown";
  const paid = typeof avgCostUsd === "number" && Number.isFinite(avgCostUsd) && avgCostUsd > 0;
  if (value.includes("cloud")) return paid ? "cloud_paid" : "cloud_free";
  if (paid) return "cloud_paid";
  if (
    value.includes("local") ||
    value === "opencode" ||
    value.includes("mission-wrapper") ||
    value.includes("registered")
  ) {
    return "local";
  }
  return "unknown";
}

/** Строка измеренной матрицы класс×исполнитель×модель (из gate_outcomes). */
export interface ExecutorPerformanceSample {
  taskType: string;
  executor: string;
  tier?: ExecutorPriceTier | "unknown" | null;
  modelVersion?: string | null;
  signals: number;
  passed?: number;
  firstPassSignals?: number;
  firstPassRate: number;
  avgCostUsd?: number | null;
}

export interface SelectExecutorForTaskOptions {
  registry?: readonly ExecutorRegistryEntry[] | ExecutorRegistryConfig;
  performance?: readonly ExecutorPerformanceSample[];
  /** Минимум исходов, чтобы доверять измеренной матрице; по умолчанию 3. */
  minSignals?: number;
}

export interface ExecutorSelection {
  taskType: string;
  executorId: string;
  kind: "local" | "cloud";
  tier: ExecutorPriceTier;
  modelVersion: string | null;
  source: "measured" | "registry-template";
  reason: string;
  signals: number;
  firstPassRate: number | null;
}

/**
 * QW-1: выбирает исполнителя для типа задачи. При наличии достаточной
 * измеренной матрицы класс×модель побеждает лучший `firstPassRate`; иначе
 * действует приоритет реестра (local → cloud_free → cloud_paid). Решение
 * советующее (advisory): горячий статический роутер оно не меняет.
 */
export function selectExecutorForTask(taskType: string, options: SelectExecutorForTaskOptions = {}): ExecutorSelection {
  const key = normalizeTaskType(String(taskType ?? ""));
  if (!key) throw new Error("QW-1: taskType обязателен.");
  const registry = normalizeExecutorRegistry(options.registry);
  const minSignalsRaw = options.minSignals ?? 3;
  if (!Number.isFinite(minSignalsRaw) || minSignalsRaw < 1) {
    throw new Error("QW-1: minSignals должен быть положительным числом.");
  }
  const minSignals = Math.floor(minSignalsRaw);
  const candidates = registry.filter(
    (entry) => entry.enabled && (entry.classes.includes("*") || entry.classes.includes(key)),
  );
  if (candidates.length === 0) {
    throw new Error(`QW-1: нет включённых исполнителей для типа задачи "${key}".`);
  }

  let best: {
    entry: NormalizedExecutorRegistryEntry;
    sample: ExecutorPerformanceSample;
    rate: number;
    signals: number;
  } | null = null;
  for (const sample of options.performance ?? []) {
    if (!sample || typeof sample !== "object") continue;
    if (normalizeTaskType(String(sample.taskType ?? "")) !== key) continue;
    const signals = Number(sample.signals);
    const rate = Number(sample.firstPassRate);
    if (!Number.isFinite(signals) || signals < minSignals) continue;
    if (!Number.isFinite(rate) || rate < 0 || rate > 1) continue;
    const sampleTier = isExecutorTier(sample.tier)
      ? sample.tier
      : inferExecutorPriceTier(sample.executor, sample.avgCostUsd ?? null);
    const exact = candidates.filter((entry) => entry.id === sample.executor);
    const matches =
      exact.length > 0
        ? exact
        : sampleTier !== "unknown"
          ? candidates.filter((entry) => entry.tier === sampleTier)
          : [];
    for (const entry of matches) {
      const better =
        !best ||
        rate > best.rate ||
        (rate === best.rate && signals > best.signals) ||
        (rate === best.rate && signals === best.signals && entry.priority < best.entry.priority) ||
        (rate === best.rate &&
          signals === best.signals &&
          entry.priority === best.entry.priority &&
          entry.id.localeCompare(best.entry.id) < 0);
      if (better) best = { entry, sample, rate, signals };
    }
  }

  if (best) {
    const model =
      typeof best.sample.modelVersion === "string" && best.sample.modelVersion.trim()
        ? best.sample.modelVersion.trim()
        : null;
    return {
      taskType: key,
      executorId: best.entry.id,
      kind: best.entry.kind,
      tier: best.entry.tier,
      modelVersion: model,
      source: "measured",
      reason: `measured-performance: ${best.signals} signals, firstPassRate=${best.rate.toFixed(3)}`,
      signals: best.signals,
      firstPassRate: best.rate,
    };
  }

  const chosen = [...candidates].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))[0];
  return {
    taskType: key,
    executorId: chosen.id,
    kind: chosen.kind,
    tier: chosen.tier,
    modelVersion: null,
    source: "registry-template",
    reason: `registry-template: ${chosen.tier}`,
    signals: 0,
    firstPassRate: null,
  };
}
