import http from "node:http";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadHistory, loadMetrics, type HistoryRecord } from "./history.js";
import { countRunsFromHistory } from "./shared/jobs-view.js";
import { getHistory, getHistoryForAnalytics, countRunningRecords } from "./db/history-repo.js";
import { listAllGateOutcomes, listRuns } from "./db/runs-repo.js";
import { loadLocalModelsStatus } from "./core/local-models-status.js";
import { buildLocalModelsEconomics } from "./core/local-models-economics.js";
import { buildLedgerConsistency, ledgerSavingsRecords } from "./core/savings-ledger.js";
import { buildAnalytics, historyToCsv } from "./core/analytics.js";
import { buildRoutingReport, buildSpendReport, createRoutingSpendEnvironment } from "./core/routing-spend.js";
import { buildProviderBudgetReport, createProviderBudgetEnvironment } from "./core/provider-budgets.js";
import { buildWatchdogReport, createWatchdogEnvironment } from "./core/dead-man-watchdog.js";
import { buildRouteExplanation, buildRunExplanation, createRunInspectorEnvironment } from "./core/run-inspector.js";
import { getContextCacheStats } from "./core/context-cache.js";
import { decideWorktreeSnapshot } from "./core/execution.js";
import { getSchedulerTitle } from "./core/scheduler/index.js";
import { getPluginVersion } from "./version.js";
import { checkpointDb, getDbFile, getDbStatus } from "./db/index.js";
import { listWorkspaces } from "./workspaces.js";
import { DEFAULT_PROFILE, getProfileName, getProfilePort } from "./profiles.js";
import { simulatePipeline } from "./core/dry-run.js";
import { loadSettings } from "./settings.js";
import {
  DEFAULT_MODEL_PRICE_PER_MILLION,
  DEFAULT_PRICE_PER_MILLION,
  catalogPricePerMillion,
  normalizeModelId,
  resolveWhatIfModels,
  selectWhatIfModels,
} from "./core/opencode-models.js";
import type { WhatIfSelection } from "./core/opencode-models.js";
import { authenticateHookRequest, extractHookSignature, extractHookToken, readRequestBody } from "./integrations.js";
import { appendStructuredLog, readStructuredLogs } from "./core/structured-log.js";
import { PROMETHEUS_CONTENT_TYPE, renderPrometheusMetrics } from "./core/prometheus.js";
import { buildOtlpExport } from "./core/otel.js";
import { auditDateFilterError, readAuditLog, recordAudit } from "./core/audit.js";
import { getLocale, t } from "./i18n.js";
import { localizeDashboardHtml } from "./dashboard-i18n.js";
import { validateMissionComment, type MissionBoard } from "./core/mission-board.js";
import type { HardwareProfileInput, LocalModelRecommendation } from "./core/local-model-recommend.js";

/**
 * Локальный веб-дашборд (Спринт 5).
 * Встроенный модуль http из Node.js — без внешних зависимостей.
 * Слушает только 127.0.0.1 (localhost): 3782 → 4782 → 5782 → свободный порт ОС.
 * Порты 3000/3777 больше не используются: антивирусы часто перехватывают 3000
 * и возвращают вместо JSON свою HTML/PNG-заглушку.
 */

const execFileAsync = promisify(execFile);

/** Порт по умолчанию и запасной, если 3782 занят. */
const PREFERRED_PORT = 3782;
const FALLBACK_PORT = 4782;

/** Дополнительный порт, если и 3782, и 4782 заняты чужими процессами. */
const EXTRA_PORTS = [5782];

const IS_WINDOWS = process.platform === "win32";

/**
 * Имена процессов, которые считаем «зомби» от прошлых запусков плагина.
 * На Windows процессы называются node.exe / bun.exe, на POSIX — node / bun.
 * Ayrıca принимаем versioned-бинарники (node22, bun1.2 и т.п.) —
 * они нормализуются в normalizeProcessName перед проверкой.
 */
const ZOMBIE_IMAGE_NAMES = new Set(["node", "nodejs", "node.exe", "bun", "bun.exe"]);

/** Нормализует имя процесса: node22 → node, bun1.2 → bun, остальные без изменений. */
function normalizeProcessName(name: string): string {
  if (/^node\d+(\.\d+)*$/i.test(name)) return "node";
  if (/^bun\d+(\.\d+)*$/i.test(name)) return "bun";
  return name;
}

/**
 * Type guard для ошибок с полем `code` (например, `EADDRINUSE` от listen()).
 * Сужает `unknown` из catch до безопасного чтения поля без `as any`.
 */
function hasErrorCode(err: unknown): err is { code?: unknown } {
  return err !== null && (typeof err === "object" || typeof err === "function") && "code" in err;
}

/** Маркер-заголовок: по нему узнаём «свой» дашборд, уже слушающий порт. */
const DASHBOARD_HEADER = "x-plugin-dashboard";
const DASHBOARD_MARKER = "agent-steward";

/**
 * Профиль, которому принадлежит ответившее приложение (B4).
 * Маркер DASHBOARD_MARKER одинаков у всех профилей, поэтому без этого
 * заголовка второй профиль принимал чужой дашборд за свой: переиспользовал
 * чужой порт и показывал данные другого профиля.
 */
const PROFILE_HEADER = "x-plugin-profile";

/** Переопределение портов (используется в тестах; по умолчанию 3782/4782). */
export interface DashboardPorts {
  preferred?: number;
  fallback?: number;
}

/** Минимальный интерфейс зависимостей, которые плагин передаёт серверу. */
export interface DashboardDeps {
  /** Список задач плагина (тот же вид, что отдаёт get_tasks / list_tasks). */
  getTasks: () => Promise<
    {
      name: string;
      schedule: string;
      status: string;
      nextRun: string | null;
      /** ST-126.1: единое поле ближайшего запуска (то же значение, что nextRun). */
      nextRunAt?: string | null;
      triggerType?: string;
      watchPath?: string | null;
      /** LLM-модель задачи (null/undefined — модель OpenCode по умолчанию). */
      model?: string | null;
      /** Приоритет задачи 0..10 (10 — наивысший). */
      priority?: number | null;
      /** DAG-зависимости задачи (из tasks.json). */
      dependsOn?: string[] | null;
      /** Multi-repo workspace (если задача привязана). */
      workspaceId?: string | null;
      workspaceName?: string | null;
      workspaceColor?: string | null;
      /** Matrix (Спринт 15): настройки родителя; null/undefined у обычных задач. */
      matrix?: {
        workspaceIds: string[];
        strategy?: string;
        failureMode?: string;
        aggregation?: string;
        /** Лимит одновременных клонов (Спринт 17). */
        concurrency?: number;
        /** Per-workspace переопределения (Спринт 17). */
        overrides?: Record<
          string,
          {
            prompt?: string;
            model?: string;
            qualityGate?: string;
            beforeScript?: string;
            afterScript?: string;
          }
        >;
      } | null;
      /** Для клона матрицы — имя родительской задачи. */
      matrixParentId?: string | null;
      /** Экономика v2 (E-2): лимит токенов на запуск (null — без лимита). */
      tokenBudget?: number | null;
      /** true — задача является родителем матрицы (шаблоном). */
      isMatrixParent?: boolean;
      /** Агрегат по клонам матрицы (только у родителя). */
      matrixSummary?: {
        totalCount: number;
        successCount: number;
        errorCount: number;
        pendingCount: number;
        status: string;
        message: string;
      } | null;
    }[]
  >;
  /** Немедленный запуск задачи (schtasks /run через обёртку плагина). */
  runTask: (name: string) => Promise<{ alreadyRunning?: boolean }>;
  /** Удаление задачи по имени (каскадно для матрицы-родителя). */
  deleteTask: (name: string) => Promise<void>;
  /** Отмена выполняющейся матрицы (Спринт 16). */
  cancelMatrix?: (name: string) => Promise<{
    cancelled: string[];
    running: string[];
    message: string;
    warnings: string[];
  }>;
  /** Очистка клонов/агрегаторов, чьи матрицы удалены (Спринт 16). */
  cleanupMatrixOrphans?: () => Promise<string[]>;
  /** PROD-9: доска миссий — карточки одобрений с gate-отчётом, маршрутом и стоимостью. */
  getMissions?: () => Promise<MissionBoard>;
  /** PROD-9: approve/reject через общий approval-api (аудит + restart-семантика). */
  decideMission?: (
    requestId: string,
    decision: "approve" | "reject",
    decidedBy: string,
  ) => Promise<{ success: boolean; error?: string; restart?: string }>;
  /** PROD-9: follow-up задача из inline-комментария (создаётся на паузе; auto-merge запрещён). */
  createMissionFollowUp?: (input: {
    requestId: string;
    comment: string;
    author?: string | null;
  }) => Promise<{ taskName: string; paused: boolean }>;
  /** PROD-12: hardware-fit рекомендация локальной модели (без обещаний качества и облачных вызовов). */
  getHardwareFit?: (input?: HardwareProfileInput) => Promise<LocalModelRecommendation>;
}

/** Метрики конкретной задачи, собранные из history.json. */
export interface TaskMetrics {
  total: number;
  success: number;
  error: number;
  /** Частичные выполнения: ответ получен, но проверка не прошла. */
  partial: number;
  /** Запуски в процессе (последняя запись — running, ещё не завершились). */
  running: number;
}

/** Агрегированная статистика по одной LLM-модели. */
export interface ModelAnalysis {
  model: string;
  totalRuns: number;
  totalTokens: number;
  totalCost: number;
  avgDuration: number;
  successRate: number;
}

/** Чтение JSON из переменной окружения с фолбэком на значение по умолчанию. */
function envJson<T>(name: string, fallback: T): T {
  const raw = process.env[name];
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    console.warn(`[scheduler] Неверный JSON в переменной ${name}, используются значения по умолчанию.`);
    return fallback;
  }
}

/** Ручное переопределение цен: OPENCODE_SCHEDULER_MODEL_PRICES (JSON). */
const envModelPrices = envJson<Record<string, number>>("OPENCODE_SCHEDULER_MODEL_PRICES", {});

/**
 * Цена модели за 1M токенов.
 *
 * Порядок: ручное переопределение → каталог цен OpenCode (models.dev) →
 * встроенная таблица → средняя оценка.
 */
export function modelPrice(model: string | undefined): number {
  const key = normalizeModelId(model);

  const override = envModelPrices[key];
  if (typeof override === "number" && Number.isFinite(override)) return override;

  const fromOpencode = catalogPricePerMillion(key);
  if (fromOpencode !== null) return fromOpencode;

  return DEFAULT_MODEL_PRICE_PER_MILLION[key] ?? DEFAULT_PRICE_PER_MILLION;
}

/** Оценка стоимости запуска по токенам (если точная цена неизвестна). */
function estimateCost(tokens: number, model: string | undefined): number {
  return (tokens * modelPrice(model)) / 1_000_000;
}

/**
 * ST-136.2: поля сортировки истории дашборда. Белый список закрыт —
 * произвольное имя поля из query никогда не уходит в компаратор как есть.
 */
export const HISTORY_SORT_FIELDS = [
  "startedAt",
  "taskName",
  "status",
  "durationMs",
  "model",
  "tokens",
  "costUsd",
] as const;
export type HistorySortField = (typeof HISTORY_SORT_FIELDS)[number];
export type HistorySortOrder = "asc" | "desc";

export function isHistorySortField(value: string): value is HistorySortField {
  return (HISTORY_SORT_FIELDS as readonly string[]).includes(value);
}

/** Минимальный контракт записи для сортировки истории (ST-136.2). */
export interface HistorySortableRecord {
  taskName?: string | null;
  status?: string | null;
  startedAt?: string | null;
  durationMs?: number | null;
  model?: string | null;
  tokens?: number | null;
  costUsd?: number | null;
}

function historySortKey(record: HistorySortableRecord, field: HistorySortField): number | string | null {
  if (field === "durationMs" || field === "tokens" || field === "costUsd") {
    const value = record[field];
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  if (field === "startedAt") {
    const raw = String(record.startedAt ?? "");
    if (!raw) return null;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const raw = record[field];
  if (raw === undefined || raw === null || String(raw) === "") return null;
  return String(raw).toLowerCase();
}

/**
 * ST-136.2: стабильная сортировка истории по белому списку полей.
 * Отсутствующие значения (нет токенов/цены/модели) всегда в хвосте —
 * независимо от направления, иначе desc-выдача «прятала» бы хвост в середину.
 */
export function sortHistoryRecords<T extends HistorySortableRecord>(
  records: readonly T[],
  sort: HistorySortField,
  order: HistorySortOrder,
): T[] {
  const direction = order === "asc" ? 1 : -1;
  return [...records].sort((a, b) => {
    const ka = historySortKey(a, sort);
    const kb = historySortKey(b, sort);
    if (ka === null && kb === null) return 0;
    if (ka === null) return 1;
    if (kb === null) return -1;
    if (ka < kb) return -direction;
    if (ka > kb) return direction;
    return 0;
  });
}

export type { HistoryRecord };

/**
 * Агрегирует историю по моделям и считает сценарии What-If.
 * Возвращает данные для GET /api/models-analysis и блока дашборда.
 */
export function aggregateModels(
  history: {
    status: string;
    durationMs: number;
    tokens?: number;
    costUsd?: number;
    model?: string;
  }[],
  /** Готовая What-If выборка. Без неё CLI не вызывается: только история и встроенный список. */
  whatIfSelection?: WhatIfSelection,
) {
  const map = new Map<string, { runs: number; success: number; tokens: number; cost: number; duration: number }>();

  let totalTokens = 0;
  let totalCost = 0;
  let totalRuns = 0;

  for (const record of history) {
    const model = (record.model ?? "").trim() || "по умолчанию";
    const tokens = Number(record.tokens) || 0;
    const cost =
      typeof record.costUsd === "number" && record.costUsd > 0
        ? record.costUsd
        : estimateCost(tokens, model === "по умолчанию" ? undefined : model);
    const duration = Number(record.durationMs) || 0;

    const item = map.get(model) ?? { runs: 0, success: 0, tokens: 0, cost: 0, duration: 0 };
    item.runs += 1;
    if (record.status === "success") item.success += 1;
    item.tokens += tokens;
    item.cost += cost;
    item.duration += duration;
    map.set(model, item);

    totalRuns += 1;
    totalTokens += tokens;
    totalCost += cost;
  }

  const models: ModelAnalysis[] = [...map.entries()]
    .map(([model, item]) => ({
      model,
      totalRuns: item.runs,
      totalTokens: item.tokens,
      totalCost: Number(item.cost.toFixed(6)),
      avgDuration: item.runs > 0 ? Math.round(item.duration / item.runs) : 0,
      successRate: item.runs > 0 ? Math.round((item.success / item.runs) * 100) : 0,
    }))
    .sort((a, b) => b.totalRuns - a.totalRuns);

  // What-If: сначала модели, которые реально запускались, затем по одной
  // модели на каждую цену из доступных в OpenCode. Явный список из
  // окружения главнее.
  const usedModels = models.map((item) => item.model).filter((model) => model !== "по умолчанию");
  const envWhatIfModels = envJson<string[] | null>("OPENCODE_SCHEDULER_WHAT_IF_MODELS", null);
  const selection =
    Array.isArray(envWhatIfModels) && envWhatIfModels.length > 0
      ? { models: envWhatIfModels, source: "env" as const }
      : (whatIfSelection ?? selectWhatIfModels(usedModels, []));

  const whatIf = selection.models.map((model) => ({
    model,
    pricePerMillion: modelPrice(model),
    cost: Number(((totalTokens * modelPrice(model)) / 1_000_000).toFixed(4)),
  }));

  return {
    models,
    totals: { totalRuns, totalTokens, totalCost: Number(totalCost.toFixed(6)) },
    whatIf,
    whatIfSource: selection.source,
  };
}

/** Единственный активный экземпляр сервера (защита от двойного запуска). */
let running: { server: http.Server; port: number } | null = null;

/**
 * QA-P3.5: порт дашборда, найденного в другом экземпляре плагина/процессе.
 * При переиспользовании чужого дашборда у нас нет его `http.Server`, но
 * reporting-инструменты должны видеть реальный порт, а не null.
 */
let observedPort: number | null = null;

/** Незавершённый запуск стартовой логики — повторные вызовы делят его между собой. */
let starting: Promise<{ port: number } | null> | null = null;

/** Запущен ли дашборд прямо сейчас (локальный сервер этого процесса). */
export function isDashboardRunning(): boolean {
  return running !== null;
}

/** Порт, на котором слушает дашборд (или null, если не запущен). */
export function getDashboardPort(): number | null {
  return running?.port ?? observedPort ?? null;
}

/** Запоминает порт найденного дашборда (используется и при переиспользовании). */
function rememberDashboardPort(port: number): void {
  if (Number.isInteger(port) && port > 0) observedPort = port;
}

/**
 * QA-P3.5: кандидаты для поиска живого дашборда. Порт профиля может быть
 * «бумажным» (например, 4782 в env/profile.json), а реально сервер слушает
 * 3782 — поэтому проверяем все стандартные порты зондированием маркера.
 */
export function dashboardPortCandidates(): number[] {
  const preferred = getProfilePort(getProfileName());
  return Array.from(
    new Set(
      [getDashboardPort(), preferred, PREFERRED_PORT, FALLBACK_PORT, ...EXTRA_PORTS].filter(
        (port): port is number => Number.isInteger(port) && port! > 0,
      ),
    ),
  );
}

/** Находит живой дашборд среди стандартных портов и запоминает его порт. */
export async function discoverDashboardPort(): Promise<number | null> {
  for (const port of dashboardPortCandidates()) {
    if ((await probeDashboardOn(port)).dashboard) {
      rememberDashboardPort(port);
      return port;
    }
  }
  return null;
}

/** Локальные имена, которым разрешено обращаться к дашборду. */
const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Извлекает hostname из значения заголовка Host/Origin.
 * Понимает `http://host:port`, `host:port`, `[::1]:port`, userinfo.
 */
function parseLocalHostname(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let raw = value.trim();
  if (!raw) return undefined;
  // Отбрасываем схему и userinfo.
  raw = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const at = raw.lastIndexOf("@");
  if (at >= 0) raw = raw.slice(at + 1);
  // Путь/query в Origin не входят, но на всякий случай отрезаем.
  raw = raw.split(/[/?#]/)[0];
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end > 0) return raw.slice(0, end + 1).toLowerCase();
  }
  const colon = raw.lastIndexOf(":");
  const host = (colon > 0 ? raw.slice(0, colon) : raw).replace(/\.$/, "");
  return host.toLowerCase();
}

/**
 * QW-13: извлекает порт из Origin. Возвращает null для Origin без явного порта,
 * не-HTTP-схемы и некорректного значения — такие Origin не доверяются.
 */
function parseOriginPort(value: string): number | null {
  const raw = value.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw);
  if (!scheme || !/^https?$/i.test(scheme[1])) return null;
  let rest = raw.slice(scheme[0].length);
  const at = rest.lastIndexOf("@");
  if (at >= 0) rest = rest.slice(at + 1);
  rest = rest.split(/[/?#]/)[0];
  let portText: string;
  if (rest.startsWith("[")) {
    const end = rest.indexOf("]");
    if (end < 0) return null;
    portText = rest.slice(end + 1).replace(/^:/, "");
  } else {
    const colon = rest.lastIndexOf(":");
    if (colon < 0) return null;
    portText = rest.slice(colon + 1);
  }
  if (!/^\d+$/.test(portText)) return null;
  const port = Number(portText);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

/**
 * Проверяет, что запрос к дашборду исходит из доверенного источника,
 * чтобы защититься от CSRF и DNS-ребиндинга.
 *
 * Правила:
 *  - при наличии Origin он ОБЯЗАН быть локальным и иметь порт самого дашборда
 *    (QW-13): любой другой localhost-порт — чужой dev-сервер, который иначе
 *    мог бы читать /api/export-db и создавать задачи в обход CSP;
 *  - без Origin (не-браузерный клиент, curl, свои fetch) требуется локальный Host —
 *    это защита от DNS-rebinding;
 *  - Origin: null, чужие схемы, чужие хосты и порты отклоняются;
 *  - X-Scheduler-Client — только дополнительное подтверждение: он не обходит
 *    проверку Origin и не превращает внешний запрос в доверенный.
 */
export function isDashboardRequestTrusted(req: http.IncomingMessage): boolean {
  const headers = req.headers ?? {};

  const origin = typeof headers.origin === "string" ? headers.origin : undefined;
  if (origin !== undefined) {
    // "null" (sandbox/file://) и любые не-localhost Origin — не доверяем.
    // X-Scheduler-Client НЕ обходит эту проверку: заголовок можно подделать
    // через CORS с ошибкой в конфиге или XSS на странице дашборда.
    const originHost = parseLocalHostname(origin);
    if (!originHost || !LOCAL_HOSTNAMES.has(originHost)) return false;
    // QW-13: даже localhost Origin обязан прийти с порта самого дашборда.
    // Иначе любой локальный dev-сервер может дергать /api/* со своей страницы.
    const originPort = parseOriginPort(origin);
    if (originPort === null) return false;
    const livePort = getDashboardPort();
    const allowed = livePort !== null ? originPort === livePort : dashboardPortCandidates().includes(originPort);
    if (!allowed) return false;
    return true;
  }

  // Origin отсутствует — не браузерный cross-origin запрос. Проверяем Host,
  // чтобы запрос не пришёл через DNS-rebinding на чужое имя.
  const hostHost = parseLocalHostname(typeof headers.host === "string" ? headers.host : undefined);
  const localHost = Boolean(hostHost && LOCAL_HOSTNAMES.has(hostHost));
  if (!localHost) return false;
  // Без Origin, но локальный Host — доверяем; X-Scheduler-Client — бонус.
  return true;
}

/**
 * Путь защищён проверкой источника: весь /api/*, кроме /api/hooks/*
 * (hooks аутентифицируются HMAC и должны принимать внешние вызовы),
 * и Prometheus /metrics — он отдаёт те же данные о задачах (имена, runs,
 * токены, стоимость, длительности) вне /api/*.
 */
export function needsDashboardSourceCheck(pathname: string): boolean {
  if (pathname === "/metrics") return true;
  if (!/^\/api(?:\/|$)/.test(pathname)) return false;
  if (pathname === "/api/hooks" || pathname.startsWith("/api/hooks/")) return false;
  return true;
}

/**
 * Запускает сервер на первом свободном порту.
 * Если порт занят не нашим дашбордом, сначала пытается снять зомби-процесс
 * (node/bun, оставшийся от прошлого запуска), затем пробует следующий порт.
 * Повторный вызов не создаёт второй сервер — возвращается уже запущенный.
 */
export async function startDashboardServer(
  deps: DashboardDeps,
  ports?: DashboardPorts,
): Promise<{ port: number } | null> {
  if (running) return { port: running.port };
  if (starting) return starting;

  // Спринт 21: у профиля может быть свой порт (profile.json / OPENCODE_SCHEDULER_PORT).
  const preferred = ports?.preferred ?? getProfilePort(getProfileName()) ?? PREFERRED_PORT;
  const fallback = ports?.fallback ?? FALLBACK_PORT;
  // Последний кандидат — порт 0: ОС сама выдаст гарантированно свободный порт.
  const candidates = ports
    ? Array.from(new Set([preferred, fallback]))
    : Array.from(new Set([preferred, fallback, ...EXTRA_PORTS, 0]));

  starting = (async () => {
    for (const port of candidates) {
      try {
        const server = await listenOn(port, deps);
        const actualPort = resolveServerPort(server, port);
        running = { server, port: actualPort };
        console.log(`[agent-steward] Веб-дашборд запущен: http://localhost:${actualPort}`);
        return { port: actualPort };
      } catch (err: unknown) {
        if (!(hasErrorCode(err) && err.code === "EADDRINUSE")) {
          console.error(
            `[agent-steward] Не удалось запустить дашборд на порту ${port}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          return null;
        }

        // Порт занят: если это уже наш дашборд того же профиля (другой
        // экземпляр плагина в том же процессе/сессии), переиспользуем его,
        // а не вешаем второй порт. Дашборд другого профиля не наш: его нельзя
        // ни переиспользовать (покажет чужие данные), ни снимать как зомби.
        const probe = port !== 0 ? await probeDashboardOn(port) : null;
        if (probe?.dashboard && probe.profile === getProfileName()) {
          // QA-P3.5: чужой дашборд не даёт нам http.Server, но его порт должен
          // быть виден через getDashboardPort()/get_dashboard_info.
          rememberDashboardPort(port);
          console.log(`[agent-steward] Дашборд уже запущен на http://localhost:${port} — переиспользуем его.`);
          return { port };
        }
        if (probe?.dashboard && probe.profile !== getProfileName()) {
          console.warn(
            `[agent-steward] Порт ${port} занят дашбордом профиля "${probe.profile}" — не трогаем, пробуем другой порт.`,
          );
          continue;
        }

        // Порт занят чужим или старым процессом: пробуем снять зомби
        // (только node/bun этого плагина) и повторить bind.
        if (port !== 0 && (await tryFreeZombiePort(port))) {
          // SIGKILL асинхронный: на POSIX процесс может ещё какое-то время
          // держать сокет, поэтому сначала ждём освобождения порта.
          const freed = await waitForPortFree(port, 3000);
          if (freed) {
            try {
              const server = await listenOn(port, deps);
              running = { server, port };
              console.log(`[agent-steward] Веб-дашборд запущен: http://localhost:${port}`);
              return { port };
            } catch {
              // Не вышло — идём к следующему порту.
            }
          }
        }
        // Чужой сервис — пробуем запасной порт.
      }
    }
    console.error("[agent-steward] Не удалось подобрать свободный порт — веб-дашборд не запущен.");
    return null;
  })();

  const result = await starting;
  starting = null;
  return result;
}

/** Узнаёт фактический порт после bind (актуально для порта 0). */
function resolveServerPort(server: http.Server, requested: number): number {
  if (requested !== 0) return requested;
  const address = server.address();
  return typeof address === "object" && address ? address.port : requested;
}

/**
 * Пытается снять процесс, который держит порт и похож на зомби прошлого
 * запуска плагина. Чужие приложения (браузер, IDE, другой сервис) не трогаем.
 */
async function tryFreeZombiePort(port: number): Promise<boolean> {
  const pids = await findListeningPids(port);
  let killed = false;

  for (const pid of pids) {
    if (pid === process.pid) continue;

    const info = await getProcessInfo(pid);
    if (!info) continue;

    const normName = normalizeProcessName(info.name.toLowerCase());
    if (!ZOMBIE_IMAGE_NAMES.has(normName)) {
      console.warn(
        `[agent-steward] Порт ${port} занят процессом ${info.name} (PID ${pid}) — не трогаем, пробуем другой порт.`,
      );
      continue;
    }

    const cmd = (info.commandLine || "").toLowerCase();
    const looksLikeOurs =
      cmd.includes("agent-steward") ||
      cmd.includes("opencode-windows-scheduler") || // legacy name — старые зомби-процессы
      cmd.includes("dist/server") ||
      cmd.includes("dist\\server");
    if (!looksLikeOurs) {
      console.warn(`[agent-steward] Порт ${port} занят node/bun (PID ${pid}), но это не процесс плагина — не трогаем.`);
      continue;
    }

    try {
      if (IS_WINDOWS) {
        await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
      } else {
        process.kill(pid, "SIGKILL");
      }
      console.log(`[agent-steward] Снят зомби-процесс ${info.name} (PID ${pid}), державший порт ${port}.`);
      killed = true;
    } catch (err: unknown) {
      console.warn(
        `[agent-steward] Не удалось снять процесс PID ${pid}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return killed;
}

/** Ждёт, пока порт освободится (POSIX: убитый процесс отпускает сокет не синхронно). */
async function waitForPortFree(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pids = await findListeningPids(port);
    if (pids.length === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

/** Возвращает PID'ы процессов, слушающих указанный TCP-порт. */
async function findListeningPids(port: number): Promise<number[]> {
  if (IS_WINDOWS) return findListeningPidsWindows(port);
  return findListeningPidsPosix(port);
}

/** Windows: netstat -ano, состояния LISTENING. */
async function findListeningPidsWindows(port: number): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync("netstat", ["-ano", "-p", "TCP"], {
      windowsHide: true,
    });
    const pids = new Set<number>();
    const needle = `:${port}`;
    for (const line of stdout.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 5) continue;
      if (parts[0].toUpperCase() !== "TCP") continue;
      if (parts[3].toUpperCase() !== "LISTENING") continue;
      if (!parts[1].endsWith(needle)) continue;
      const pid = Number(parts[4]);
      if (Number.isInteger(pid) && pid > 0) pids.add(pid);
    }
    return Array.from(pids);
  } catch {
    return [];
  }
}

/**
 * macOS/Linux: lsof (есть в macOS и на большинстве Linux-образов),
 * на Linux — запасной вариант через ss из iproute2.
 */
async function findListeningPidsPosix(port: number): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
      windowsHide: true,
    });
    const pids = stdout
      .split(/\s+/)
      .map(Number)
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    if (pids.length > 0) return Array.from(new Set(pids));
  } catch {
    // lsof может отсутствовать или не быть в PATH — пробуем ss.
  }

  if (process.platform === "linux") {
    try {
      const { stdout } = await execFileAsync("ss", ["-ltnp", `sport = :${port}`], {
        windowsHide: true,
      });
      const pids = new Set<number>();
      for (const match of stdout.matchAll(/pid=(\d+)/g)) {
        const pid = Number(match[1]);
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
      }
      return Array.from(pids);
    } catch {
      // ss тоже недоступен — считаем, что владельца порта не знаем.
    }
  }

  return [];
}

/** Имя процесса и командная строка. */
async function getProcessInfo(pid: number): Promise<{ name: string; commandLine: string } | null> {
  if (IS_WINDOWS) return getProcessInfoWindows(pid);
  return getProcessInfoPosix(pid);
}

/** Имя процесса и командная строка через CIM (Windows PowerShell). */
async function getProcessInfoWindows(pid: number): Promise<{ name: string; commandLine: string } | null> {
  try {
    const script =
      '$p = Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '"; if ($p) { $p.Name + "|" + $p.CommandLine }';
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
    });
    const line = stdout.trim();
    if (!line) return null;
    const idx = line.indexOf("|");
    if (idx < 0) return { name: line, commandLine: "" };
    return { name: line.slice(0, idx), commandLine: line.slice(idx + 1) };
  } catch {
    return null;
  }
}

/** Имя процесса и командная строка через ps (macOS/Linux). */
async function getProcessInfoPosix(pid: number): Promise<{ name: string; commandLine: string } | null> {
  try {
    // NOTE: на Linux у Node главный поток помечен как "MainThread", поэтому
    // имя берём из argv[0] командной строки (это полный путь к бинарнику),
    // а comm используем только как запасной вариант.
    const { stdout: argsOut } = await execFileAsync("ps", ["-p", String(pid), "-o", "args="], {
      windowsHide: true,
    });
    const args = argsOut.trim();
    const argv0 = args.split(/\s+/)[0]?.replace(/^["']|["']$/g, "") ?? "";
    let name = argv0.split(/[\\/]/).pop() ?? "";

    if (!name) {
      const { stdout: commOut } = await execFileAsync("ps", ["-p", String(pid), "-o", "comm="], {
        windowsHide: true,
      });
      const comm = commOut.trim();
      if (!comm) return null;
      name = comm.split(/[\\/]/).pop() || comm;
    }

    return { name, commandLine: args };
  } catch {
    return null;
  }
}

export interface DashboardProbe {
  /** На порту отвечает наш дашборд (маркер-заголовок совпал). */
  dashboard: boolean;
  /** Профиль ответившего дашборда; null, если это не дашборд. */
  profile: string | null;
}

/**
 * Проверяет по маркер-заголовку, что на порту отвечает наш дашборд,
 * и определяет его профиль (B4.1).
 *
 * Заголовок профиля появился в B4.1. Более старые сборки его не отдают —
 * таких считаем профилем `default`: до появления профилей база была одна,
 * а значит старый процесс работал именно с default.
 */
export async function probeDashboardOn(port: number): Promise<DashboardProbe> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: "GET",
      signal: AbortSignal.timeout(1500),
    });
    if (res.headers.get(DASHBOARD_HEADER) !== DASHBOARD_MARKER) {
      return { dashboard: false, profile: null };
    }
    const profile = res.headers.get(PROFILE_HEADER)?.trim() || DEFAULT_PROFILE;
    return { dashboard: true, profile };
  } catch {
    return { dashboard: false, profile: null };
  }
}

/**
 * Останавливает сервер (вызывается при выгрузке плагина).
 * Возвращает true, если сервер действительно работал и был закрыт.
 */
export async function closeDashboardServer(): Promise<boolean> {
  if (!running) return false;
  const { server, port } = running;
  running = null;
  // QA-P3.5: не оставлять «фантомный» порт после закрытия нашего сервера.
  if (observedPort === port) observedPort = null;
  return new Promise((resolve) => {
    server.close(() => resolve(true));
    // Закрываем и keep-alive соединения, чтобы порт освобождался сразу
    // и следующий запуск не получал ECONNRESET от «протухшего» сокета.
    server.closeAllConnections?.();
  });
}

/** Создаёт сервер и возвращает промис, который резолвится после bind на порт. */
function listenOn(port: number, deps: DashboardDeps): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    void handleRequest(req, res, deps);
  });
  return new Promise((resolve, reject) => {
    const onError = (err: Error & { code?: string }) => {
      server.close();
      reject(err);
    };
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      resolve(server);
    });
  });
}

/** Обработчик входящего HTTP-запроса: маршрутизация и JSON/HTML-ответы. */
async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse, deps: DashboardDeps): Promise<void> {
  try {
    let url: URL;
    try {
      url = new URL(req.url || "/", `http://127.0.0.1:${getDashboardPort() ?? PREFERRED_PORT}`);
    } catch {
      sendJson(res, 400, { error: "Некорректный URL запроса." });
      return;
    }

    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      sendJson(res, 400, { error: "Некорректная кодировка пути запроса." });
      return;
    }

    // Проверка метода для известных маршрутов: никаких HTML/картинок в ответе.
    const knownGet =
      pathname === "/api/tasks" ||
      pathname === "/api/history" ||
      pathname === "/api/metrics" ||
      pathname === "/api/summary" ||
      pathname === "/api/models-analysis" ||
      pathname === "/api/analytics" ||
      pathname === "/api/analytics/local-models" ||
      pathname === "/api/routing" ||
      pathname === "/api/spend" ||
      pathname === "/api/provider-budgets" ||
      pathname === "/api/watchdog" ||
      pathname === "/api/run" ||
      pathname === "/api/route" ||
      pathname === "/api/history/export" ||
      pathname === "/api/export-db" ||
      pathname === "/api/workspaces" ||
      pathname === "/api/audit" ||
      pathname === "/api/missions" ||
      pathname === "/api/hardware-fit" ||
      pathname === "/api/health" ||
      pathname === "/api/logs" ||
      pathname === "/metrics" ||
      pathname.startsWith("/api/dry-run/") ||
      pathname.startsWith("/api/matrix/");
    if (knownGet && req.method !== "GET") {
      sendJson(res, 405, { error: t("server.methodNotAllowed") });
      return;
    }
    const knownPost =
      /^\/api\/(run|delete|hooks|cancel-matrix|missions)\//.test(pathname) || pathname === "/api/matrix-cleanup";
    if (knownPost && req.method !== "POST") {
      sendJson(res, 405, { error: t("server.methodNotAllowed") });
      return;
    }

    // Браузер всегда просит иконку. Отвечаем 204, чтобы не засорять консоль 404.
    if (req.method === "GET" && pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    // --- CSRF / DNS-rebinding защита для всего /api/* (кроме /api/hooks) и /metrics --- //
    // Требуем либо кастомный заголовок X-Scheduler-Client (браузер не отправит
    // его межсайтово без ответа на preflight, которого сервер не даёт),
    // либо локальный Origin, либо (для не-браузерных клиентов) локальный Host.
    // GET-запросы защищены тоже: иначе DNS-rebinding позволяет прочитать
    // /api/export-db (вся SQLite-база), историю, аудит, настройки и Prometheus-метрики.
    // POST /api/hooks остаётся без этой проверки: он защищён HMAC отдельно.
    if (needsDashboardSourceCheck(pathname) && !isDashboardRequestTrusted(req)) {
      sendJson(res, 403, { error: "Запрос не прошёл проверку источника (CSRF/DNS-rebinding)." });
      return;
    }

    // Статический HTML-файл — страница дашборда.
    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const nonce = randomBytes(16).toString("base64");
      send(res, 200, "text/html; charset=utf-8", renderPage(nonce), {
        "Content-Security-Policy": dashboardCsp(nonce),
      });
      return;
    }

    // JSON-API.
    if (req.method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        app: DASHBOARD_MARKER,
        port: getDashboardPort(),
        version: getPluginVersion(),
        scheduler: getSchedulerTitle(),
        profile: getProfileName(),
        queueDepth: countRunningRecords(),
        db: getDbStatus(),
      });
      return;
    }

    if (req.method === "GET" && pathname === "/metrics") {
      send(res, 200, PROMETHEUS_CONTENT_TYPE, renderPrometheusMetrics());
      return;
    }

    // Машиночитаемые логи запусков (Спринт 22): JSONL + фильтры.
    if (req.method === "GET" && pathname === "/api/logs") {
      const task = url.searchParams.get("task") ?? undefined;
      const status = url.searchParams.get("status") ?? undefined;
      const event = url.searchParams.get("event") ?? undefined;
      // D13/IM-12: корреляция всех событий одного запуска по runId.
      const runIdRaw = url.searchParams.get("runId")?.trim() || undefined;
      if (runIdRaw && !/^\d+$/.test(runIdRaw)) {
        sendJson(res, 400, { error: "Некорректный параметр runId: ожидается целое число." });
        return;
      }
      const since = url.searchParams.get("since") ?? undefined;
      const until = url.searchParams.get("until") ?? undefined;
      const limitRaw = Number(url.searchParams.get("limit") ?? 200);
      if (since && Number.isNaN(Date.parse(since))) {
        sendJson(res, 400, { error: "Некорректный параметр since: ожидается ISO-дата." });
        return;
      }
      if (until && Number.isNaN(Date.parse(until))) {
        sendJson(res, 400, { error: "Некорректный параметр until: ожидается ISO-дата." });
        return;
      }
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(5000, Math.floor(limitRaw))) : 200;
      const result = readStructuredLogs({ task, status, event, runId: runIdRaw, since, until, limit });
      if ((url.searchParams.get("format") || "").toLowerCase() === "jsonl") {
        const body = result.records.map((record) => JSON.stringify(record)).join("\n");
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        sendAttachment(res, 200, "application/x-ndjson; charset=utf-8", body ? `${body}\n` : "", `logs-${stamp}.jsonl`);
        return;
      }
      sendJson(res, 200, {
        records: result.records,
        total: result.total,
        malformed: result.malformed,
        limit,
        filters: {
          task: task ?? null,
          status: status ?? null,
          event: event ?? null,
          runId: runIdRaw ?? null,
          since: since ?? null,
          until: until ?? null,
        },
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/tasks") {
      const tasks = await collectTasksWithMetrics(deps);
      sendJson(res, 200, { tasks });
      return;
    }

    // PROD-9: доска миссий (карточки одобрений с gate-отчётом/маршрутом/стоимостью).
    if (req.method === "GET" && pathname === "/api/missions") {
      if (!deps.getMissions) {
        sendJson(res, 501, { success: false, error: "Доска миссий не подключена." });
        return;
      }
      try {
        const board = await deps.getMissions();
        sendJson(res, 200, { success: true, board });
      } catch (err: unknown) {
        sendJson(res, 500, { success: false, error: sanitizeError(err) });
      }
      return;
    }

    // PROD-12: hardware-fit рекомендация локальной модели по железу (tier doctor).
    if (req.method === "GET" && pathname === "/api/hardware-fit") {
      if (!deps.getHardwareFit) {
        sendJson(res, 501, { success: false, error: "Hardware-fit не подключено." });
        return;
      }
      try {
        const fit = await deps.getHardwareFit({});
        sendJson(res, 200, { success: true, fit });
      } catch (err: unknown) {
        sendJson(res, 500, { success: false, error: sanitizeError(err) });
      }
      return;
    }

    if (req.method === "GET" && pathname === "/api/workspaces") {
      sendJson(res, 200, { workspaces: listWorkspaces() });
      return;
    }

    // Matrix (Спринт 15): детальный отчёт по клонам матрицы.
    if (req.method === "GET" && pathname.startsWith("/api/matrix/")) {
      const parentId = pathname.slice("/api/matrix/".length).trim();
      if (!parentId) {
        sendJson(res, 400, { error: "Не указано имя матрицы." });
        return;
      }
      const tasks = await collectTasksWithMetrics(deps);
      const key = parentId.toLowerCase();
      const parent = tasks.find((t) => String(t.name).toLowerCase() === key);
      if (!parent) {
        sendJson(res, 404, { error: t("server.matrixNotFound", { parentId }) });
        return;
      }
      const clones = tasks
        .filter((t) => String(t.matrixParentId ?? "").toLowerCase() === key)
        .map((t) => ({
          name: t.name,
          workspaceId: t.workspaceId ?? null,
          workspaceName: t.workspaceName ?? null,
          status: t.status,
          metrics: t.metrics,
        }));
      const totalCount = clones.length;
      const successCount = clones.filter((c) => c.status === "success").length;
      const errorCount = clones.filter((c) => c.status === "error").length;
      const pendingCount = totalCount - successCount - errorCount;
      const failureMode = parent.matrix?.failureMode ?? "continue";
      let status: string;
      if (totalCount === 0) status = "empty";
      else if (pendingCount > 0) status = "running";
      else if (errorCount === 0) status = "success";
      else status = failureMode === "stop" ? "error" : "partial";
      sendJson(res, 200, {
        success: true,
        report: {
          parentId: parent.name,
          totalCount,
          successCount,
          errorCount,
          pendingCount,
          status,
          message: parent.matrixSummary?.message ?? "",
          clones,
        },
      });
      return;
    }

    // Dry-Run (Спринт 14): симуляция конвейера без реального запуска.
    if (req.method === "GET" && pathname.startsWith("/api/dry-run/")) {
      const taskName = decodeURIComponent(pathname.slice("/api/dry-run/".length)).trim();
      if (!taskName) {
        sendJson(res, 400, { error: "Не указано имя задачи." });
        return;
      }
      try {
        const report = await simulatePipeline(taskName);
        sendJson(res, 200, report);
      } catch (err: unknown) {
        sendJson(res, 404, {
          success: false,
          taskName,
          tasks: [],
          totals: { estimatedDurationSec: null, estimatedCostUsd: null, estimatedTokens: null },
          warnings: [],
          error: sanitizeError(err),
        });
      }
      return;
    }

    if (req.method === "GET" && pathname === "/api/history") {
      // Фильтры как у RPC get_history: имя задачи и статус. limit — необязательный.
      const taskFilter = (url.searchParams.get("taskName") ?? url.searchParams.get("task") ?? "").trim().toLowerCase();
      const statusFilter = (url.searchParams.get("status") ?? "").trim().toLowerCase();
      // QA-FULL-06: причина пропуска (PL-121) доступна в истории для дашборда.
      const skipReasonFilter = (url.searchParams.get("skipReason") ?? "").trim().toLowerCase();
      const limitRaw = Number(url.searchParams.get("limit") ?? 200);
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(10000, Math.floor(limitRaw))) : 200;
      // ST-136.2: сортировка колонок + пагинация истории (обратно совместимо:
      // без новых параметров поведение прежнее — startedAt desc, первая страница).
      const sortRaw = (url.searchParams.get("sort") ?? url.searchParams.get("sortBy") ?? "startedAt").trim();
      if (!isHistorySortField(sortRaw)) {
        sendJson(res, 400, {
          error: `Недопустимое поле сортировки «${sortRaw}». Допустимые: ${HISTORY_SORT_FIELDS.join(", ")}.`,
        });
        return;
      }
      const orderRaw = (url.searchParams.get("order") ?? "desc").trim().toLowerCase();
      if (orderRaw !== "asc" && orderRaw !== "desc") {
        sendJson(res, 400, { error: `Недопустимое направление сортировки «${orderRaw}». Допустимые: asc, desc.` });
        return;
      }
      const pageParam = url.searchParams.get("page");
      const pageRaw = pageParam === null ? 1 : Number(pageParam);
      if (!Number.isFinite(pageRaw) || pageRaw < 1) {
        sendJson(res, 400, { error: "Недопустимый номер страницы: ожидается целое число >= 1." });
        return;
      }
      const offsetParam = url.searchParams.get("offset");
      const offsetRaw = offsetParam === null ? null : Number(offsetParam);
      if (offsetRaw !== null && (!Number.isFinite(offsetRaw) || offsetRaw < 0)) {
        sendJson(res, 400, { error: "Недопустимый offset: ожидается целое число >= 0." });
        return;
      }
      // PL-59: к записям истории прикрепляем причину пропуска снимка дерева,
      // чтобы `skipped` больше не был безмолвным. Грузим до 10000 записей:
      // прежний loadHistory() без аргументов резал выдачу на 200 ещё до фильтров.
      let records = annotateHistoryWithSnapshotPolicy(
        await loadHistory(undefined, 10000, undefined, 0),
        await deps.getTasks(),
      );
      if (taskFilter) {
        records = records.filter((record) => record.taskName.toLowerCase() === taskFilter);
      }
      if (statusFilter) {
        records = records.filter((record) => String(record.status).toLowerCase() === statusFilter);
      }
      if (skipReasonFilter) {
        records = records.filter((record) =>
          String(record.skipReason ?? "")
            .toLowerCase()
            .includes(skipReasonFilter),
        );
      }
      const sorted = sortHistoryRecords(records, sortRaw, orderRaw);
      const total = sorted.length;
      const offset = offsetRaw !== null ? Math.floor(offsetRaw) : (Math.floor(pageRaw) - 1) * limit;
      const page = Math.floor(offset / limit) + 1;
      const pages = Math.max(1, Math.ceil(total / limit));
      sendJson(res, 200, {
        records: sorted.slice(offset, offset + limit),
        total,
        limit,
        page,
        pages,
        offset,
        hasMore: offset + limit < total,
        sort: sortRaw,
        order: orderRaw,
      });
      return;
    }

    if (req.method === "GET" && pathname === "/api/models-analysis") {
      const history = await loadHistory();
      // Список моделей OpenCode берём асинхронно: синхронный спавн CLI вешал
      // event loop сервера и приводил к его перезапуску (см. opencode-models.ts).
      const usedModels = history
        .map((record) => (record.model ?? "").trim())
        .filter((model) => model !== "" && model !== "по умолчанию");
      const selection = await resolveWhatIfModels(usedModels);
      sendJson(res, 200, aggregateModels(history, selection));
      return;
    }

    // ST-129.9: состояние локальной модели для карточки дашборда.
    if (req.method === "GET" && pathname === "/api/local-models") {
      const status = await loadLocalModelsStatus({
        fetchImpl: fetch,
        history: getHistoryForAnalytics(14),
        gateOutcomes: listAllGateOutcomes(),
      });
      sendJson(res, 200, status);
      return;
    }

    // ST-129.19: экономика локальных моделей — ток/с, pass-rate, отказы, экономия.
    if (req.method === "GET" && pathname === "/api/analytics/local-models") {
      const days = Math.min(365, Math.max(1, Math.floor(Number(url.searchParams.get("days")) || 30)));
      const history = getHistoryForAnalytics(days);
      const gates = listAllGateOutcomes();
      const runs = listRuns(undefined, 10_000);
      // B-2: дашборд и ANALYTICS считают «saved$» по одному и тому же ledger-у.
      const savingsRecords = ledgerSavingsRecords(runs, gates, { days });
      const ledgerConsistency = buildLedgerConsistency({ runs, gates, history, days });
      const report = buildLocalModelsEconomics({
        history,
        gateOutcomes: gates,
        runs,
        savingsRecords,
        ledgerConsistency,
        days,
      });
      sendJson(res, 200, report);
      return;
    }

    // Аналитика за период (Спринт 18): итоги, дневные бакеты, топ по стоимости.
    if (req.method === "GET" && pathname === "/api/analytics") {
      const days = Math.min(365, Math.max(1, Math.floor(Number(url.searchParams.get("days")) || 14)));
      const topLimit = Math.max(1, Math.floor(Number(url.searchParams.get("top")) || 10));
      const records = getHistoryForAnalytics(days);
      const ledgerGates = listAllGateOutcomes();
      const ledgerRuns = listRuns(undefined, 10_000);
      const ledgerRecords = ledgerSavingsRecords(ledgerRuns, ledgerGates, { days });
      const ledgerConsistency = buildLedgerConsistency({
        runs: ledgerRuns,
        gates: ledgerGates,
        history: records,
        days,
      });
      const tasks = await deps.getTasks();
      const report = buildAnalytics(records, {
        days,
        topLimit,
        savingsRecords: ledgerRecords,
        ledgerConsistency,
        tasks: tasks.map((task) => ({
          name: task.name,
          matrixParentId: task.matrixParentId ?? null,
          tokenBudget: task.tokenBudget ?? undefined,
        })),
      });
      sendJson(res, 200, { ...report, contextCache: getContextCacheStats() });
      return;
    }

    // PROD-4: read-only отчёты «Routing & Spend». Никаких мутаций:
    // конфиг меняется владельцем через PROD-6/hybrid-policy, не через дашборд.
    if (req.method === "GET" && (pathname === "/api/routing" || pathname === "/api/spend")) {
      try {
        const deps = createRoutingSpendEnvironment();
        const report = pathname === "/api/routing" ? buildRoutingReport(deps) : buildSpendReport(deps);
        sendJson(res, report.available ? 200 : 500, report);
      } catch (err: unknown) {
        sendJson(res, 500, { error: `Не удалось собрать отчёт: ${sanitizeError(err)}` });
      }
      return;
    }

    // PROD-13: scoped USD-бюджеты, оценка и provider health (read-only).
    if (req.method === "GET" && pathname === "/api/provider-budgets") {
      const query: Record<string, string> = {};
      for (const name of ["task", "step", "taskClass", "workspace", "repoHash", "provider"] as const) {
        const value = (url.searchParams.get(name) ?? "").trim();
        if (value.length > 120) {
          sendJson(res, 400, { error: `Параметр ${name} длиннее 120 символов.` });
          return;
        }
        if (value) query[name] = value;
      }
      try {
        const report = buildProviderBudgetReport(createProviderBudgetEnvironment(), {
          taskName: query.task ?? null,
          stepName: query.step ?? null,
          taskClass: query.taskClass ?? null,
          workspaceId: query.workspace ?? null,
          repoHash: query.repoHash ?? null,
          providerId: query.provider ?? null,
        });
        sendJson(res, report.available ? 200 : 500, report);
      } catch (err: unknown) {
        sendJson(res, 500, { error: `Не удалось собрать бюджеты провайдеров: ${sanitizeError(err)}` });
      }
      return;
    }

    // PROD-23: watchdog «dead man's switch» (read-only, без сети).
    if (req.method === "GET" && pathname === "/api/watchdog") {
      try {
        const report = buildWatchdogReport(createWatchdogEnvironment());
        sendJson(res, report.available ? 200 : 500, report);
      } catch (err: unknown) {
        sendJson(res, 500, { error: `Не удалось собрать watchdog: ${sanitizeError(err)}` });
      }
      return;
    }

    // PROD-5: read-only инспектор «почему этот маршрут». runId — строка UUID;
    // объяснение строится тем же модулем, что и CLI (без мутаций и секретов).
    if (req.method === "GET" && pathname === "/api/run") {
      const runId = (url.searchParams.get("runId") ?? "").trim();
      if (!runId || runId.length > 200) {
        sendJson(res, 400, { error: "Укажите runId (строка до 200 символов)." });
        return;
      }
      try {
        const report = buildRunExplanation(createRunInspectorEnvironment(), runId);
        sendJson(res, 200, report);
      } catch (err: unknown) {
        sendJson(res, 500, { error: `Не удалось объяснить запуск: ${sanitizeError(err)}` });
      }
      return;
    }
    if (req.method === "GET" && pathname === "/api/route") {
      const taskType = (url.searchParams.get("taskType") ?? "").trim();
      if (!taskType || taskType.length > 120) {
        sendJson(res, 400, { error: "Укажите taskType (строка до 120 символов)." });
        return;
      }
      try {
        const report = buildRouteExplanation(createRunInspectorEnvironment(), taskType);
        sendJson(res, 200, report);
      } catch (err: unknown) {
        sendJson(res, 500, { error: `Не удалось объяснить маршрут: ${sanitizeError(err)}` });
      }
      return;
    }

    // Экспорт истории: CSV (для Excel), JSON (для скриптов) или OTLP/JSON.
    if (req.method === "GET" && pathname === "/api/history/export") {
      const format = (url.searchParams.get("format") || "csv").toLowerCase();
      if (format !== "csv" && format !== "json" && format !== "otlp") {
        sendJson(res, 400, {
          error: "Неподдерживаемый формат экспорта. Допустимые: csv, json, otlp.",
        });
        return;
      }
      const records = getHistory(null, 100000);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      if (format === "otlp") {
        sendAttachment(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify(buildOtlpExport(records), null, 2),
          `history-${stamp}.otlp.json`,
        );
      } else if (format === "json") {
        sendAttachment(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify({ exportedAt: new Date().toISOString(), records }, null, 2),
          `history-${stamp}.json`,
        );
      } else {
        sendAttachment(res, 200, "text/csv; charset=utf-8", historyToCsv(records), `history-${stamp}.csv`);
      }
      return;
    }

    if (req.method === "GET" && (pathname === "/api/metrics" || pathname === "/api/summary")) {
      const metrics = await loadMetrics();
      // QA-HYB-8 + CR-14: в сумму идёт только известная стоимость (явный
      // costUsd, включая 0); оценка по токенам не подмешивается молча.
      // Суммы и бакеты отдаёт getTotals() по всей истории одним SQL-запросом;
      // прежний пересчёт через loadHistory() молча резал выдачу на 200
      // записей и терял записи без токенов и цены из обоих бакетов.
      sendJson(res, 200, { ...metrics });
      return;
    }

    // Бэкап БД: перед чтением файла сбрасываем WAL в основной .db-файл,
    // чтобы скачанный файл содержал все зафиксированные транзакции.
    if (req.method === "GET" && pathname === "/api/export-db") {
      try {
        checkpointDb();
        const file = getDbFile();
        const data = await fs.readFile(file);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        sendBuffer(res, 200, "application/octet-stream", data, `scheduler-${stamp}.db`);
      } catch (err: unknown) {
        sendJson(res, 500, {
          error: `Не удалось экспортировать БД: ${sanitizeError(err)}`,
        });
      }
      return;
    }

    // Журнал аудита (Спринт 26): GET /api/audit?action=…&actor=…&limit=…
    if (req.method === "GET" && pathname === "/api/audit") {
      try {
        const sinceRaw = url.searchParams.get("since") ?? undefined;
        const untilRaw = url.searchParams.get("until") ?? undefined;
        const dateError = auditDateFilterError(sinceRaw, "since") ?? auditDateFilterError(untilRaw, "until");
        if (dateError) {
          sendJson(res, 400, { error: dateError });
          return;
        }
        const limitRaw = Number(url.searchParams.get("limit"));
        const result = readAuditLog({
          action: url.searchParams.get("action") ?? undefined,
          target: url.searchParams.get("target") ?? undefined,
          actor: url.searchParams.get("actor") ?? undefined,
          since: url.searchParams.get("since") ?? undefined,
          until: url.searchParams.get("until") ?? undefined,
          limit: Number.isFinite(limitRaw) ? limitRaw : undefined,
        });
        sendJson(res, 200, { success: true, ...result });
      } catch (err: unknown) {
        sendJson(res, 500, {
          error: sanitizeError(err),
        });
      }
      return;
    }

    // Входящий webhook-триггер (Спринт 22): POST /api/hooks/:task?token=…
    const hookMatch = req.method === "POST" && /^\/api\/hooks\/(.+)$/.exec(pathname);
    if (hookMatch) {
      const taskName = hookMatch[1].replace(/\/+$/, "").trim();
      const remote = req.socket.remoteAddress ?? null;
      const declaredBytes = Number(req.headers["content-length"]) || 0;
      const timestampHeader = req.headers["x-scheduler-timestamp"];
      const timestamp = Array.isArray(timestampHeader) ? (timestampHeader[0] ?? null) : (timestampHeader ?? null);
      const logHook = (
        httpStatus: number,
        status: "accepted" | "rejected",
        reason?: string,
        payloadBytes = declaredBytes,
      ) => {
        appendStructuredLog({
          event: "hook.received",
          task: taskName || undefined,
          status,
          source: "hook",
          httpStatus,
          remote,
          payloadBytes,
          reason,
        });
      };

      if (!taskName) {
        logHook(400, "rejected", "Не передано имя задачи.");
        sendJson(res, 400, { success: false, error: "Не передано имя задачи." });
        return;
      }

      const settings = await loadSettings();
      const hooks = settings.integrations.hooks;
      if (!hooks.enabled) {
        logHook(403, "rejected", "Входящие webhook-триггеры отключены.");
        sendJson(res, 403, { success: false, error: "Входящие webhook-триггеры отключены." });
        return;
      }

      const bodyResult = await readRequestBody(req, hooks.maxBodyBytes);
      if (!bodyResult.ok) {
        logHook(bodyResult.status, "rejected", bodyResult.error, declaredBytes);
        sendJson(res, bodyResult.status, { success: false, error: bodyResult.error });
        return;
      }

      const token = url.searchParams.get("token") ?? extractHookToken(req.headers);
      const signature = extractHookSignature(req.headers);
      const auth = authenticateHookRequest({
        settings: hooks,
        token,
        signature,
        timestamp,
        body: bodyResult.body,
      });
      if (!auth.ok) {
        logHook(auth.status, "rejected", auth.error, bodyResult.body.length);
        sendJson(res, auth.status, { success: false, error: auth.error });
        return;
      }

      let tasks: Awaited<ReturnType<DashboardDeps["getTasks"]>>;
      try {
        tasks = await deps.getTasks();
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        logHook(500, "rejected", `Не удалось получить список задач: ${message}`, bodyResult.body.length);
        sendJson(res, 500, { success: false, error: sanitizeError(err) });
        return;
      }
      const key = taskName.toLowerCase();
      const task = tasks.find((item) => String(item.name).toLowerCase() === key);
      if (!task) {
        logHook(404, "rejected", t("server.hookTaskMissing", { task: taskName }), bodyResult.body.length);
        sendJson(res, 404, {
          success: false,
          error: t("server.taskNotFound", { task: taskName }),
        });
        return;
      }

      try {
        const result = await deps.runTask(task.name);
        const message = result?.alreadyRunning
          ? `Задача "${task.name}" уже выполняется.`
          : `Задача "${task.name}" запущена по webhook.`;
        logHook(202, "accepted", undefined, bodyResult.body.length);
        recordAudit({
          action: "task.run",
          targetType: "task",
          target: task.name,
          actor: "http",
          source: "POST /api/hooks/:name",
          remote,
          details: { trigger: "hook" },
        });
        sendJson(res, 202, {
          success: true,
          task: task.name,
          alreadyRunning: Boolean(result?.alreadyRunning),
          message,
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        logHook(500, "rejected", message, bodyResult.body.length);
        sendJson(res, 500, { success: false, error: sanitizeError(err) });
      }
      return;
    }

    // Запуск задачи: POST /api/run/:name (имя URL-кодируется на клиенте).
    const runMatch = req.method === "POST" && /^\/api\/run\/(.+)$/.exec(pathname);
    if (runMatch) {
      const name = runMatch[1].replace(/\/+$/, "");
      if (!name) {
        sendJson(res, 400, { success: false, error: "Не передано имя задачи." });
        return;
      }
      try {
        const result = await deps.runTask(name);
        recordAudit({
          action: "task.run",
          targetType: "task",
          target: name,
          actor: "http",
          source: "POST /api/run/:name",
          remote: req.socket.remoteAddress ?? null,
          details: { alreadyRunning: Boolean(result?.alreadyRunning) },
        });
        sendJson(res, 200, {
          success: true,
          message: result?.alreadyRunning ? `Задача "${name}" уже выполняется.` : `Задача "${name}" запущена.`,
        });
      } catch (err: unknown) {
        sendJson(res, 500, {
          success: false,
          error: sanitizeError(err),
        });
      }
      return;
    }

    // Lifecycle матриц (Спринт 16): отмена выполняющейся матрицы.
    const cancelMatrixMatch = req.method === "POST" && /^\/api\/cancel-matrix\/(.+)$/.exec(pathname);
    if (cancelMatrixMatch) {
      const name = decodeURIComponent(cancelMatrixMatch[1]).replace(/\/+$/, "");
      if (!name) {
        sendJson(res, 400, { success: false, error: "Не передано имя задачи." });
        return;
      }
      if (!deps.cancelMatrix) {
        sendJson(res, 501, { success: false, error: "Отмена матриц не поддерживается." });
        return;
      }
      try {
        const result = await deps.cancelMatrix(name);
        recordAudit({
          action: "matrix.cancel",
          targetType: "matrix",
          target: name,
          actor: "http",
          source: "POST /api/cancel-matrix/:name",
          remote: req.socket.remoteAddress ?? null,
          details: { cancelled: result.cancelled },
        });
        sendJson(res, 200, {
          success: true,
          message: result.message,
          cancelled: result.cancelled,
        });
      } catch (err: unknown) {
        sendJson(res, 500, {
          success: false,
          error: sanitizeError(err),
        });
      }
      return;
    }

    // Lifecycle матриц (Спринт 16): чистка осиротевших клонов/агрегаторов.
    if (req.method === "POST" && pathname === "/api/matrix-cleanup") {
      if (!deps.cleanupMatrixOrphans) {
        sendJson(res, 501, { success: false, error: "Очистка не поддерживается." });
        return;
      }
      try {
        const removed = await deps.cleanupMatrixOrphans();
        recordAudit({
          action: "matrix.cleanup",
          targetType: "matrix",
          target: "orphans",
          actor: "http",
          source: "POST /api/matrix-cleanup",
          remote: req.socket.remoteAddress ?? null,
          details: { removed: removed.length },
        });
        sendJson(res, 200, {
          success: true,
          removed,
          message:
            removed.length > 0 ? `Удалено осиротевших задач: ${removed.length}.` : "Осиротевших задач не найдено.",
        });
      } catch (err: unknown) {
        sendJson(res, 500, {
          success: false,
          error: sanitizeError(err),
        });
      }
      return;
    }

    // Удаление задачи: POST /api/delete/:name (кнопка «Удалить» в таблице).
    const deleteMatch = req.method === "POST" && /^\/api\/delete\/(.+)$/.exec(pathname);
    if (deleteMatch) {
      const name = deleteMatch[1].replace(/\/+$/, "");
      if (!name) {
        sendJson(res, 400, { success: false, error: "Не передано имя задачи." });
        return;
      }
      try {
        await deps.deleteTask(name);
        recordAudit({
          action: "task.delete",
          targetType: "task",
          target: name,
          actor: "http",
          source: "POST /api/delete/:name",
          remote: req.socket.remoteAddress ?? null,
        });
        sendJson(res, 200, { success: true, message: `Задача "${name}" удалена.` });
      } catch (err: unknown) {
        sendJson(res, 500, {
          success: false,
          error: sanitizeError(err),
        });
      }
      return;
    }

    // PROD-9: решение по одобрению — POST /api/missions/decide/:requestId/:decision.
    // Идёт через общий approval-api: первое решение фиксируется аудитом и не
    // перезаписывается; approve с сохранённым планом запускает restart.
    const missionDecideMatch = req.method === "POST" && /^\/api\/missions\/decide\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (missionDecideMatch) {
      const requestId = decodeURIComponent(missionDecideMatch[1]).replace(/\/+$/, "");
      const decision = decodeURIComponent(missionDecideMatch[2]).replace(/\/+$/, "");
      if (!requestId) {
        sendJson(res, 400, { success: false, error: "Не передан requestId одобрения." });
        return;
      }
      if (decision !== "approve" && decision !== "reject") {
        sendJson(res, 400, { success: false, error: "Решение должно быть approve или reject." });
        return;
      }
      if (!deps.decideMission) {
        sendJson(res, 501, { success: false, error: "Решения по одобрениям не подключены." });
        return;
      }
      try {
        const result = await deps.decideMission(requestId, decision, "dashboard");
        if (!result.success) {
          const notFound = /не найд|not found/i.test(result.error ?? "");
          sendJson(res, notFound ? 404 : 409, {
            success: false,
            error: result.error ?? "Решение не применено.",
          });
          return;
        }
        recordAudit({
          action: "mission.decide",
          targetType: "approval",
          target: requestId,
          actor: "http",
          source: "POST /api/missions/decide/:requestId/:decision",
          remote: req.socket.remoteAddress ?? null,
          details: { decision, restart: result.restart ?? null },
        });
        sendJson(res, 200, {
          success: true,
          message:
            decision === "approve"
              ? "Одобрение принято. Перезапуск: " + (result.restart ?? "manual") + "."
              : "Одобрение отклонено, выполнение остановлено.",
          restart: result.restart ?? null,
        });
      } catch (err: unknown) {
        sendJson(res, 500, { success: false, error: sanitizeError(err) });
      }
      return;
    }

    // PROD-9: inline-комментарий → follow-up задача на паузе.
    // POST /api/missions/comment/:requestId, тело JSON {comment, author?}.
    // Текст комментария в аудит не пишем — только длину и имя созданной задачи.
    const missionCommentMatch = req.method === "POST" && /^\/api\/missions\/comment\/([^/]+)$/.exec(pathname);
    if (missionCommentMatch) {
      const requestId = decodeURIComponent(missionCommentMatch[1]).replace(/\/+$/, "");
      if (!requestId) {
        sendJson(res, 400, { success: false, error: "Не передан requestId одобрения." });
        return;
      }
      if (!deps.createMissionFollowUp) {
        sendJson(res, 501, { success: false, error: "Создание follow-up задач не подключено." });
        return;
      }
      const bodyResult = await readRequestBody(req, 16384);
      if (!bodyResult.ok) {
        sendJson(res, bodyResult.status, { success: false, error: bodyResult.error });
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyResult.body.toString("utf-8"));
      } catch {
        sendJson(res, 400, { success: false, error: "Тело запроса должно быть валидным JSON." });
        return;
      }
      const body =
        parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      const validated = validateMissionComment(body.comment);
      if (!validated.ok) {
        sendJson(res, 400, { success: false, error: validated.error });
        return;
      }
      const author = typeof body.author === "string" && body.author.trim() ? body.author.trim() : null;
      try {
        const result = await deps.createMissionFollowUp({
          requestId,
          comment: validated.comment,
          author,
        });
        recordAudit({
          action: "mission.comment",
          targetType: "approval",
          target: requestId,
          actor: "http",
          source: "POST /api/missions/comment/:requestId",
          remote: req.socket.remoteAddress ?? null,
          details: { followUpTask: result.taskName, commentLength: validated.comment.length },
        });
        sendJson(res, 201, {
          success: true,
          taskName: result.taskName,
          paused: result.paused,
          message: `Follow-up задача "${result.taskName}" создана и поставлена на паузу.`,
        });
      } catch (err: unknown) {
        sendJson(res, 500, { success: false, error: sanitizeError(err) });
      }
      return;
    }

    // Любой неизвестный путь — строго JSON, чтобы клиент не пытался
    // разобрать HTML/картинку как JSON.
    sendJson(res, 404, { error: t("server.notFound") });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[agent-steward] Ошибка обработки запроса ${req.url}: ${message}`);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    sendJson(res, 500, { error: sanitizeError(err) });
  }
}

const JSON_TYPE = "application/json; charset=utf-8";

/** Отправляет JSON-ответ (гарантирует Content-Type и корректный статус). */
function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  // JSON-ответы не локализуем: подстроковый перевод искажал пользовательские
  // строки (имена задач, тексты ошибок) в ответах — кнопки дашборда получали
  // имя, которого нет в планировщике, и работали с 404. Переводится только HTML
  // оболочки (см. localizeDashboardHtml в HTML-ответах).
  send(res, status, JSON_TYPE, JSON.stringify(payload));
}

/** Санитизирует сообщение об ошибке для клиентского ответа.
 * Подробности стека/пути/токенов не утекают наружу — пишем только в лог. */
function sanitizeError(err: unknown): string {
  if (err instanceof Error) {
    const msg = err.message;
    // Убираем внутренние пути и стеки
    return msg
      .replace(/[A-Z]:\\/g, "")
      .replace(/\\/g, "/")
      .replace(/\s+at\s+/g, " ")
      .slice(0, 300);
  }
  return String(err).slice(0, 300);
}

/** Отправляет ответ с телом и закрывает соединение. */
function send(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  body: string,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    [DASHBOARD_HEADER]: DASHBOARD_MARKER,
    [PROFILE_HEADER]: getProfileName(),
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * CSP страницы дашборда: defense in depth к экранированию (B3.4).
 * Единственный инлайн-скрипт помечается nonce, внешние скрипты запрещены;
 * инлайн-стили остаются разрешёнными, потому что разметка использует style="…".
 */
function dashboardCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
}

/** Отправляет бинарный файл (скачивание .db-бэкапа). */
function sendBuffer(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  body: Buffer,
  filename: string,
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": String(body.byteLength),
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    [DASHBOARD_HEADER]: DASHBOARD_MARKER,
    [PROFILE_HEADER]: getProfileName(),
  });
  res.end(body);
}

/** Отправляет текстовый файл (CSV/JSON-экспорт истории). */
function sendAttachment(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  body: string,
  filename: string,
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    [DASHBOARD_HEADER]: DASHBOARD_MARKER,
    [PROFILE_HEADER]: getProfileName(),
  });
  res.end(body);
}

/**
 * Список задач + метрики по каждой задаче, посчитанные из history.json
 * (колонка «Метрики» в таблице дашборда).
 */
/** Минимальный контракт задачи для PL-59 (есть и в DashboardDeps). */
export interface SnapshotTaskLike {
  name: string;
  qualityGate?: string | null;
  workingDirectory?: string | null;
  workdir?: string | null;
}

/**
 * PL-59: объясняет `preFlightStatus=skipped` в истории запусков.
 * Раньше причина пропуска worktree-snapshot нигде не фиксировалась — в
 * get_history оставался голый `skipped`. Теперь каждая запись несёт
 * `preFlightReason` и флаг обязательности снимка.
 */
export function annotateHistoryWithSnapshotPolicy<
  T extends { taskName?: string | null; preFlightStatus?: string | null },
>(
  records: readonly T[],
  tasks: readonly SnapshotTaskLike[],
  env: NodeJS.ProcessEnv = process.env,
  exists?: (file: string) => boolean,
): (T & { preFlightReason: string; gateSnapshotRequired: boolean })[] {
  const byName = new Map<string, SnapshotTaskLike>();
  for (const task of tasks) {
    byName.set(String(task.name ?? "").toLowerCase(), task);
  }
  return records.map((record) => {
    const task = byName.get(String(record.taskName ?? "").toLowerCase());
    let preFlightReason = "";
    let gateSnapshotRequired = false;
    if (task) {
      const decision = decideWorktreeSnapshot({
        taskName: String(task.name),
        qualityGate: task.qualityGate ?? null,
        workdir: task.workingDirectory ?? task.workdir ?? null,
        env,
        exists,
      });
      gateSnapshotRequired = decision.required;
      if (record.preFlightStatus === "skipped") {
        if (decision.skipReason) {
          preFlightReason = decision.skipReason;
        } else if (decision.required && decision.taken) {
          preFlightReason = "preFlight пропущен (нет BeforeScript); worktree-snapshot снят — qualityGate проверен";
        } else {
          preFlightReason = "preFlight пропущен (нет BeforeScript) — причина пропуска снимка неизвестна";
        }
      } else if (decision.required && !decision.taken) {
        preFlightReason = decision.skipReason;
      }
    } else if (record.preFlightStatus === "skipped") {
      preFlightReason = "definition задачи не найден — причина пропуска снимка неизвестна";
    }
    return { ...record, preFlightReason, gateSnapshotRequired };
  });
}

async function collectTasksWithMetrics(deps: DashboardDeps) {
  const [history, tasks] = await Promise.all([loadHistory(), deps.getTasks()]);

  // PL-61: общий helper считает только завершённые записи; `running` живёт
  // отдельно и больше не попадает в error (раньше его ловил ветка `else`).
  const byTask = countRunsFromHistory(history);
  const emptyMetrics: TaskMetrics = {
    total: 0,
    success: 0,
    error: 0,
    partial: 0,
    running: 0,
  };

  return tasks.map((t) => {
    const counts = byTask.get(String(t.name ?? "").toLowerCase()) ?? emptyMetrics;
    const metrics: TaskMetrics = { ...counts };
    // get_tasks/list_tasks во время прогона могли отдать runsError=1 для
    // незавершённой записи (её ещё нет в таблице метрик, а history-fallback
    // считал её ошибкой). Пока есть незавершённый запуск, пересчитываем
    // счётчики по завершённым записям — задача не выглядит упавшей.
    const runningPatch: Record<string, number> = {};
    if (counts.running > 0) {
      runningPatch.runsTotal = counts.total;
      runningPatch.runsSuccess = counts.success;
      runningPatch.runsError = counts.error;
      runningPatch.runsPartial = counts.partial;
    }
    return { ...t, ...runningPatch, metrics };
  });
}

/**
 * HTML-страница дашборда: тёмная тема + зимнее оформление (снежинки ❄).
 * Данные тянутся fetch'ем с JSON-API и перерисовываются каждые 5 секунд.
 * Внутри строковой константы не используются бэктики и ${}, чтобы не экранировать.
 */
function renderPage(nonce: string): string {
  const html = `<!DOCTYPE html>
<html lang="${getLocale()}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${t("app.dashboardMetaDescription")}">
<title>${getSchedulerTitle()} — ${t("app.dashboardTitle")}</title>
<style>
  :root {
    color-scheme: dark;
    --bg1: #0f172a; --bg2: #000000; --panel: #141c2b; --panel2: #1b2436;
    --border: #24314a; --text: #e6ecf5; --muted: #8fa0b8;
    --accent: #7ec8fa; --ok: #34c759; --err: #ff5a5f; --run: #f5a623;
  }
  * { box-sizing: border-box; }
  /* Фон задаём и на html: иначе при короткой странице снизу видна белая полоса. */
  html { background: var(--bg2); }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: 'Segoe UI', -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
    color: var(--text);
    background: linear-gradient(180deg, var(--bg1) 0%, var(--bg2) 100%);
    min-height: 100vh;
    overflow-x: hidden;
  }
  .snow { position: fixed; top: -40px; color: #cfe8ff; opacity: .55; pointer-events: none; z-index: 0;
    animation: fall linear infinite; user-select: none; }
  @keyframes fall {
    0% { transform: translateY(-40px) rotate(0deg); }
    100% { transform: translateY(110vh) rotate(360deg); }
  }
  .wrap { position: relative; z-index: 1; max-width: 1740px; margin: 0 auto; padding: 28px 20px 60px; }
  .table-scroll {
    overflow-x: auto;
    border: 1px solid var(--border);
    border-radius: 10px;
    scrollbar-width: thin;
    scrollbar-color: var(--border) transparent;
  }
  /* Полоса прокрутки всегда видна (в overlay-режиме её не замечают):
     подсказываем, что справа есть ещё колонки. */
  .table-scroll::-webkit-scrollbar { height: 10px; }
  .table-scroll::-webkit-scrollbar-track { background: transparent; }
  .table-scroll::-webkit-scrollbar-thumb {
    background: var(--border);
    border-radius: 6px;
  }
  .table-scroll::-webkit-scrollbar-thumb:hover { background: var(--muted); }
  /* Рамку и скругление держит контейнер: overflow:hidden на самой таблице
     ломает position:sticky у первой колонки. */
  /* Первая колонка (имя задачи) закреплена: при горизонтальной прокрутке
     видно, к какой задаче относятся остальные ячейки. */
  .table-scroll thead th:first-child,
  .table-scroll tbody td:first-child {
    position: sticky; left: 0; z-index: 2;
    background: var(--panel);
    box-shadow: 1px 0 0 var(--border);
  }
  .table-scroll thead th:first-child { background: var(--panel2); z-index: 3; }
  /* Подсказка о горизонтальном скролле: скрываем только на очень широких экранах. */
  .scroll-hint { margin-top: 6px; font-size: 11px; color: var(--muted); }
  @media (min-width: 1320px) { .scroll-hint { display: none; } }
  header { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 22px; }
  h1 { margin: 0; font-size: 24px; font-weight: 800; letter-spacing: .2px; }
  .sub { margin-top: 5px; font-size: 11px; font-weight: 600; letter-spacing: 1.2px; text-transform: uppercase; color: var(--muted); }
  /* auto-fill: карточки одинаковой ширины, последний ряд не растягивается. */
  .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 12px; margin-bottom: 22px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; min-width: 0; }
  .card .num { font-size: 26px; font-weight: 800; }
  .card .lbl { margin-top: 2px; font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 1px; }
  .ok { color: var(--ok); } .err { color: var(--err); } .neu { color: var(--accent); } .run { color: var(--run); }
  table { width: 100%; border-collapse: collapse; background: var(--panel); }
  th, td { padding: 9px 9px; text-align: left; font-size: 13px; border-bottom: 1px solid var(--border); vertical-align: middle; }
  th { background: var(--panel2); color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .8px; }
  tr:last-child td { border-bottom: none; }
  tbody tr { transition: background .15s ease; }
  tbody tr:hover { background: rgba(126, 200, 250, 0.06); }
  .name { font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 200px; }
  .cron { font-family: Consolas, Menlo, monospace; color: var(--accent); white-space: nowrap; }
  .badge { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font-size: 11px; font-weight: 700; white-space: nowrap; }
  .badge.run { background: rgba(245, 166, 35, .14); color: var(--run); }
  .badge.okb { background: rgba(52, 199, 89, .14); color: var(--ok); }
  .badge.errb { background: rgba(255, 90, 95, .14); color: var(--err); }
  .badge.unk { background: rgba(143, 160, 184, .14); color: var(--muted); }
  .badge.part { background: rgba(255, 159, 10, .14); color: var(--run); }
  .matrix-toggle { background: transparent; border: none; color: var(--muted); cursor: pointer; padding: 0 2px; font-size: 12px; }
  .matrix-toggle:hover { color: var(--accent); }
  .matrix-badge { font-size: 11px; color: var(--run); white-space: nowrap; }
  .matrix-progress { margin-top: 3px; width: 130px; height: 5px; border-radius: 3px; background: rgba(143,160,184,.18); overflow: hidden; }
  .matrix-progress > i { display: block; height: 100%; background: var(--run); transition: width .3s ease; }
  .matrix-progress.done > i { background: var(--ok); }
  .matrix-progress.failed > i { background: var(--err); }
  .clone-badge { font-size: 11px; color: var(--muted); white-space: nowrap; }
  tr.clone-row td { background: rgba(126, 200, 250, 0.03); }
  tr.clone-row .name { padding-left: 26px; font-weight: 500; color: #cfd7e3; }
  .metrics { font-size: 12px; color: var(--muted); white-space: nowrap; }
  .metrics b { color: var(--text); }
  .deps { font-size: 12px; color: var(--accent); white-space: nowrap; }
  .model { font-size: 12px; color: #c084fc; white-space: nowrap; max-width: 165px; overflow: hidden; text-overflow: ellipsis; display: inline-block; vertical-align: bottom; }
  .prio { font-size: 12px; color: #f5a623; white-space: nowrap; }
  .hist { margin-top: 18px; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 18px; }
  .hist h2 { margin: 0 0 10px; font-size: 14px; font-weight: 600; }
  .an-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .an-actions { display: flex; gap: 6px; }
  .an-actions .btn { padding: 3px 8px; font-size: 11px; }
  .an-kpis { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 12px; font-size: 12px; color: var(--muted); }
  .an-kpis b { color: var(--text); font-size: 14px; }
  .an-partial { font-size: 11px; color: var(--muted); }
  .an-chart { display: flex; align-items: flex-end; gap: 4px; height: 132px; padding: 6px 0 0; border-bottom: 1px solid var(--border); overflow-x: auto; }
  /* min-width: подпись даты "MM-DD" не наезжает на соседнюю; на узком экране график скроллится. */
  .an-bar { flex: 1 1 0; min-width: 34px; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; height: 100%; cursor: default; }
  .an-bar-fill { width: 100%; border-radius: 3px 3px 0 0; background: var(--accent); opacity: .85; }
  /* Значение над столбцом: график читается без наведения на tooltip. */
  .an-value { font-size: 9px; line-height: 1; color: var(--muted); margin-bottom: 2px; min-height: 9px; }
  .an-label { font-size: 9px; color: var(--muted); margin-top: 4px; white-space: nowrap; }
  .an-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 16px; margin-top: 14px; }
  .an-grid h3 { margin: 0 0 6px; font-size: 12px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: .5px; }
  /* table-layout: fixed + ellipsis: длинные имена не рвутся посреди слова. */
  .an-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 12px; }
  .an-table th { text-align: left; color: var(--muted); font-weight: 600; padding: 3px 6px; border-bottom: 1px solid var(--border); }
  .an-table td { padding: 3px 6px; border-bottom: 1px solid var(--border); color: var(--text); }
  .an-table td:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .an-table tr:last-child td { border-bottom: none; }
  .an-rate.okr { color: var(--ok); }
  .an-rate.midr { color: var(--run); }
  .an-rate.errr { color: var(--err); }
  .hist-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 10px; padding: 5px 0; border-bottom: 1px solid var(--border); font-size: 12px; }
  .hist-row:last-child { border-bottom: none; }
  .hist-time { color: var(--muted); white-space: nowrap; }
  .hist-task { color: var(--text); font-weight: 600; }
  .hist-model { color: #c084fc; }
  .hist-hook { white-space: nowrap; }
  .hist-hook.okh { color: #34c759; }
  .hist-hook.errh { color: #ff3b30; }
  .hist-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 0 2px; font-size: 12px; }
  .hist-tools select { background: var(--panel); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 3px 6px; font-size: 12px; }
  .hist-sortbtn.btn { background: var(--panel2); color: var(--text); border: 1px solid var(--border); }
  .hist-sortbtn[aria-pressed="true"] { color: var(--accent); font-weight: 700; }
  .th-sortbtn { background: none; border: none; color: inherit; font: inherit; cursor: pointer; padding: 0; }
  .th-sortbtn:hover { text-decoration: underline; }
  .th-sortbtn[aria-pressed="true"] { color: var(--accent); font-weight: 700; }
  .tsort-arrow { margin-left: 4px; }
  .hist-pageinfo { color: var(--muted); }
  .whatif-text { margin-top: 10px; font-size: 12px; color: var(--muted); line-height: 1.5; }  .whatif-text b { color: var(--text); }
  .wi-table { width: 100%; border-collapse: collapse; font-size: 12px; }
  .wi-table th { text-align: left; color: var(--muted); font-weight: 600; padding: 4px 8px; border-bottom: 1px solid var(--border); }
  .wi-table td { padding: 4px 8px; border-bottom: 1px solid var(--border); color: var(--text); }
  .wi-table tr:last-child td { border-bottom: none; }
  .wi-table .wi-model { color: #c084fc; }
  .graph { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 12px 16px; margin-bottom: 16px; }
  .graph-title { font-size: 11px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color: var(--muted); margin-bottom: 6px; }
  .graph-hint { font-size: 11px; color: var(--muted); margin-bottom: 8px; }
  .graph-scroll { overflow-x: auto; overflow-y: hidden; padding-bottom: 4px; }
  .graph-canvas { position: relative; }
  .graph-node { position: absolute; box-sizing: border-box; display: flex; flex-direction: column; justify-content: center; gap: 2px; padding: 6px 9px; background: var(--bg2); border: 1px solid var(--border); border-left: 3px solid var(--muted); border-radius: 8px; font-size: 12px; overflow: hidden; }
  .graph-node .g-name { max-width: 100%; color: var(--text); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .graph-node .g-meta { max-width: 100%; color: var(--muted); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .graph-node.okg { border-left-color: #3fb950; }
  .graph-node.errg { border-left-color: #ff3b30; }
  .graph-node.partg { border-left-color: #f5a623; }
  .graph-node.rung { border-left-color: #58a6ff; }
  .graph-node.criticalg { border: 2px solid #f5a623; background: rgba(245,166,35,0.12); box-shadow: 0 0 8px rgba(245,166,35,0.25); }
  .graph-node .g-critical { color: #f5a623; font-weight: 700; }
  .graph-edge { fill: none; stroke: var(--border); stroke-width: 1.5; }
  .graph-edge.criticalg { stroke: #f5a623; stroke-width: 2.5; }
  .chain-line { font-size: 13px; padding: 3px 0; }
  .chain-line .dep { color: var(--accent); }
  .chain-line .arrow { color: var(--muted); margin: 0 6px; }
  .chain-line .target { color: var(--text); font-weight: 700; }
  .btn { border: none; border-radius: 6px; padding: 6px 12px; font-size: 12px; font-weight: 600; cursor: pointer; transition: opacity .15s ease, background .15s ease; }
  /* Действия держим в одну строку: иначе колонка сжимается и строки раздуваются. */
  td.actions { white-space: nowrap; }
  td.actions .btn { margin-right: 4px; padding: 6px 9px; }
  td.actions .btn:last-child { margin-right: 0; }
  .btn:disabled { opacity: .5; cursor: not-allowed; }
  .btn-run { background: #1f6f43; color: #d6ffe4; }
  .btn-run:hover { background: #278a53; }
  .btn-del { background: #5a1d21; color: #ffd4d6; }
  .btn-dry { background: #1d3a5a; color: #d4e6ff; }
  .btn-cancel { background: #5a3a1d; color: #ffe8cc; }
  .btn-cancel:hover { background: #734c26; }
  .btn-del:hover { background: #73262b; }
  .btn-db { display: inline-block; text-decoration: none; background: #1d3a5f; color: #cfe6ff; }
  .btn-db:hover { background: #264b78; }
  .db-badge { color: #8fe3a8; white-space: nowrap; }
  .ws-badge { display: inline-block; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); font-size: 11px; font-weight: 700; white-space: nowrap; }
  .ws-summary { margin-bottom: 12px; font-size: 12px; color: var(--muted); }
  .ws-tabs { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 10px; }
  .ws-tab { border: 1px solid var(--border); background: var(--panel2); color: var(--text); border-radius: 999px; padding: 4px 10px; font-size: 11px; cursor: pointer; }
  .ws-tab.active { border-color: var(--accent); color: var(--accent); }
  .empty { padding: 40px 16px; text-align: center; color: var(--muted); font-size: 13px; }
  .warn { margin-bottom: 16px; padding: 10px 14px; border: 1px solid rgba(255,90,95,.55); border-radius: 8px; background: rgba(255,90,95,.12); color: #ffd4d6; font-size: 12px; line-height: 1.45; }
  footer { margin-top: 18px; font-size: 11px; color: var(--muted); text-align: center; }
  #toast { position: fixed; right: 18px; bottom: 18px; z-index: 10; display: flex; flex-direction: column; gap: 8px; }
  .toast { background: var(--panel2); border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px; font-size: 12px; box-shadow: 0 6px 18px rgba(0,0,0,.4); }
  .toast.ok2 { border-color: rgba(52,199,89,.5); }
  .toast.err2 { border-color: rgba(255,90,95,.5); }
  /* Светлая тема: переменные темы + точечные правки для цветов, которые
     заданы не через var(). Тёмная остаётся по умолчанию. */
  @media (prefers-color-scheme: light) {
    :root {
      color-scheme: light;
      --bg1: #f5f8fc; --bg2: #ffffff; --panel: #ffffff; --panel2: #eef3f9;
      --border: #cbd6e2; --text: #17202b; --muted: #56667a;
      --accent: #0b6ea8; --ok: #167a37; --err: #bc2c22; --run: #9a5a00;
    }
    html { background: var(--bg2); }
    .snow { color: #9cc7ea; opacity: .4; }
    tr.clone-row .name { color: #3c4b5e; }
    .model, .hist-model, .wi-table .wi-model { color: #7b3fb0; }
    .graph-node { background: var(--panel2); }
    .toast { box-shadow: 0 6px 18px rgba(20, 40, 70, .18); }
  }
  a:focus-visible, button:focus-visible, [tabindex]:focus-visible {
    outline: 2px solid var(--accent); outline-offset: 2px;
  }
  @media (prefers-reduced-motion: reduce) {
    .snow { display: none; }
  }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>❄️ ${getSchedulerTitle()} ❄️</h1>
        <div class="sub">Локальный веб-дашборд · Local AI CI/CD Orchestrator · профиль <b>${getProfileName()}</b></div>
      </div>
      <div style="text-align:right">
        <a class="btn btn-db" href="/api/export-db" download>💾 Скачать БД</a>
        <button class="btn" data-act="cleanup-orphans" title="Удалить клоны и агрегаторы матриц, чьи родители уже удалены">🧹 Осиротевшие клоны</button>
        <div class="sub" id="updated" style="margin-top:8px"></div>
      </div>
    </header>

    <main>
    <div class="warn" id="server-warn" style="display:none"></div>

    <div class="cards">
      <div class="card"><div class="num neu" id="m-total">—</div><div class="lbl">Всего запусков</div></div>
      <div class="card"><div class="num ok" id="m-success">—</div><div class="lbl">Успешных</div></div>
      <div class="card" title="Ошибки и таймауты. Частичные выполнения считаются отдельно."><div class="num err" id="m-error">—</div><div class="lbl">Ошибок</div></div>
      <div class="card" title="Частичные выполнения (partial): ответ получен, но проверка не прошла"><div class="num run" id="m-partial">—</div><div class="lbl">Частичных</div></div>
      <div class="card"><div class="num" id="m-tasks">—</div><div class="lbl">Задач в системе</div></div>
      <div class="card"><div class="num neu" id="m-tokens">—</div><div class="lbl">Всего токенов</div></div>
      <div class="card"><div class="num" id="m-cost">—</div><div class="lbl">Примерная стоимость</div></div>
    </div>

    <div class="graph" id="graph" style="display:none">
      <div class="graph-title">🔗 Граф зависимостей (DAG)</div>
      <div class="graph-hint">Слева — задачи без зависимостей, справа — задачи, которые ждут их успешного завершения. Граф можно прокручивать по горизонтали. <span id="graph-critical-hint">Критический путь выделен оранжевым (★).</span></div>
      <div class="graph-scroll" id="graph-scroll" role="region" aria-label="Граф зависимостей задач" tabindex="0">
        <div id="graph-lines"></div>
      </div>
    </div>

    <div class="ws-summary" id="ws-summary">📦 0 workspace · 0 задач</div>
    <div class="ws-tabs" id="ws-tabs" role="group" aria-label="Фильтр задач по workspace"></div>

    <div class="table-scroll">
    <table aria-label="Задачи планировщика">
      <thead>
        <tr>
          <th scope="col"><button type="button" class="th-sortbtn" data-tsort="name">Имя<span class="tsort-arrow" aria-hidden="true"></span></button></th><th scope="col"><button type="button" class="th-sortbtn" data-tsort="status">Статус<span class="tsort-arrow" aria-hidden="true"></span></button></th><th scope="col">Cron</th><th scope="col"><button type="button" class="th-sortbtn" data-tsort="workspace">📦 Workspace<span class="tsort-arrow" aria-hidden="true"></span></button></th><th scope="col"><button type="button" class="th-sortbtn" data-tsort="model">Модель<span class="tsort-arrow" aria-hidden="true"></span></button></th><th scope="col"><button type="button" class="th-sortbtn" data-tsort="priority">Приоритет<span class="tsort-arrow" aria-hidden="true"></span></button></th><th scope="col">Зависимости</th><th scope="col">Метрики</th><th scope="col">Действия</th>
        </tr>
      </thead>
      <tbody id="rows"><tr><td colspan="9" class="empty">Загрузка…</td></tr></tbody>
    </table>
    </div>
    <div class="scroll-hint">↔ Таблица шире экрана — прокрутите её влево-вправо.</div>

    <div class="hist">
      <h2>📜 История выполнений</h2>
      <div id="history" aria-live="polite"><div class="empty">Загрузка…</div></div>
    </div>

    <div class="hist">
      <h2>🧭 Миссии и ревью</h2>
      <div id="missions" aria-live="polite"><div class="empty">Загрузка…</div></div>
    </div>

    <div class="hist">
      <h2>🖥 Железо и локальная модель</h2>
      <div id="hardware-fit" aria-live="polite"><div class="empty">Загрузка…</div></div>
    </div>

    <div class="hist">
      <div class="an-head">
        <h2>📊 Аналитика за период</h2>
        <div class="an-actions">
          <a class="btn" href="/api/history/export?format=csv" download>⬇️ CSV</a>
          <a class="btn" href="/api/history/export?format=json" download>⬇️ JSON</a>
        </div>
      </div>
      <div class="an-kpis" id="an-kpis"><span>Загрузка…</span></div>
      <div class="an-chart" id="an-chart" role="img" aria-label="Количество запусков по дням за период"></div>
      <div class="an-grid">
        <div><h3>Топ задач по стоимости</h3><div id="an-top"></div></div>
        <div><h3>Матрицы</h3><div id="an-matrices"></div></div>
      </div>
    </div>

    <div class="hist">
      <div class="an-head">
        <h2>🧭 Маршрутизация и расход (Routing &amp; Spend)</h2>
        <div class="an-actions"><span class="an-partial" title="Только чтение: конфиг меняет владелец, не дашборд">read-only</span></div>
      </div>
      <div class="an-kpis" id="rs-kpis"><span>Загрузка…</span></div>
      <div class="an-grid">
        <div><h3>Capability Map</h3><div id="rs-capabilities"></div></div>
        <div><h3>Последние решения маршрутизации</h3><div id="rs-decisions"></div></div>
        <div><h3>Расход облака и лимиты</h3><div id="rs-spend"></div></div>
        <div><h3>Недельные предложения калибровки</h3><div id="rs-calibration"></div></div>
        <div><h3>Scoped USD-бюджеты (PROD-13)</h3><div id="rs-scoped-budgets"></div></div>
        <div><h3>Здоровье провайдеров</h3><div id="rs-provider-health"></div></div>
        <div><h3>Watchdog «dead man's switch» (PROD-23)</h3><div id="rs-watchdog"></div></div>
      </div>
      <div class="an-grid">
        <div>
          <h3>Предварительная оценка стоимости</h3>
          <input id="rs-est-task" type="text" maxlength="120" placeholder="задача" aria-label="задача для оценки" />
          <input id="rs-est-class" type="text" maxlength="120" placeholder="класс задачи" aria-label="класс задачи для оценки" />
          <input id="rs-est-workspace" type="text" maxlength="120" placeholder="workspace / repoHash" aria-label="workspace для оценки" />
          <button id="rs-estimate-btn" class="btn" type="button">Оценить</button>
          <div id="rs-estimate" aria-live="polite"><div class="empty">Оценка строится из ledger и всегда показывает знаменатель.</div></div>
        </div>
      </div>
    </div>

    <div class="hist">
      <div class="an-head">
        <h2>🔎 Инспектор запуска (why this route)</h2>
        <div class="an-actions"><span class="an-partial" title="Только чтение: объяснение по сохранённому запуску">read-only</span></div>
      </div>
      <div class="an-grid">
        <div>
          <h3>Запуск по runId</h3>
          <input id="ri-run-id" type="text" maxlength="200" placeholder="durable runId" aria-label="runId запуска" />
          <button id="ri-run-btn" class="btn" type="button">Объяснить запуск</button>
        </div>
        <div>
          <h3>Маршрут по типу задачи</h3>
          <input id="ri-task-type" type="text" maxlength="120" placeholder="patch, triage…" aria-label="тип задачи" />
          <button id="ri-route-btn" class="btn" type="button">Объяснить тип</button>
        </div>
      </div>
      <div id="ri-result" aria-live="polite"><div class="empty">Введите runId или тип задачи — объяснение появится здесь.</div></div>
    </div>

    <div class="hist">
      <div class="an-head">
        <h2>🧮 Экономика локальных моделей</h2>
        <div class="an-actions"><span class="an-partial" title="Сэкономленные доллары — оценка против эталонной облачной цены">ST-129.19 · оценка</span></div>
      </div>
      <div class="an-kpis" id="lm-kpis"><span>Загрузка…</span></div>
      <div class="an-chart" id="lm-trend" role="img" aria-label="Сэкономленные доллары по дням"></div>
      <div class="an-grid">
        <div><h3>Модели и скорость</h3><div id="lm-models"></div></div>
        <div><h3>Pass-rate по классам</h3><div id="lm-classes"></div></div>
        <div><h3>Доля провалов</h3><div id="lm-failures"></div></div>
        <div><h3>Пресеты</h3><div id="lm-presets"></div></div>
      </div>
    </div>

    <div class="hist">
      <h2>📊 What-If: Анализ моделей</h2>
      <div id="whatif-table"><div class="empty">Загрузка…</div></div>
      <div class="whatif-text" id="whatif-text"></div>
    </div>

    </main>

    <footer>Данные обновляются автоматически каждые 5 секунд · <span id="server-url">http://localhost:3782</span> · <span class="db-badge">БД: ✅ SQLite (WAL)</span></footer>
  </div>
  <div id="toast" role="status" aria-live="polite"></div>

<script nonce="${nonce}">
(function () {
  'use strict';

  var rows = document.getElementById('rows');
  var updated = document.getElementById('updated');
  var allTasks = [];
  var allWorkspaces = [];
  var allAnalytics = null;
  var activeWorkspace = 'all';
  /** Раскрытые родители матриц (имя → true). */
  var expandedMatrixParents = {};
  /** ST-136.2: состояние сортировки и пагинации истории (серверные параметры). */
  var historyPage = 1;
  var historyPageSize = 10;
  var historySort = 'startedAt';
  var historyOrder = 'desc';
  var lastHistoryData = null;
  /** ST-136.2: клиентская сортировка колонок таблицы задач ('' — исходный порядок). */
  var taskSortField = '';
  var taskSortOrder = 'asc';
  // /api/metrics и /api/summary отдают один и тот же обработчик. По умолчанию
  // используем summary: некоторые антивирусы блокируют именно /api/metrics
  // (HTTP 499), и тогда в консоли появляется ошибка при каждой загрузке.
  var preferSummaryMetrics = true;
  var metricsFallbackLogged = false;
  // P3-29: тяжёлая аналитика обновляется реже остальных блоков.
  var ANALYTICS_INTERVAL_MS = 60000;

  // Экранирование для текстового и атрибутного контекста.
  // Раньше использовался div.innerHTML: он превращает & < > в сущности,
  // но оставляет кавычки как есть, а результат подставляется в
  // title="…", style="…", data-*="…" и href="…" — это и был вектор XSS.
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function toast(msg, kind) {
    var box = document.getElementById('toast');
    var el = document.createElement('div');
    el.className = 'toast ' + (kind || '');
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(function () { el.remove(); }, 3500);
  }

  function showServerWarn(msg) {
    var el = document.getElementById('server-warn');
    if (!el) return;
    if (!msg) {
      el.style.display = 'none';
      el.textContent = '';
      return;
    }
    el.style.display = 'block';
    el.textContent = msg;
  }

  // Читает ответ как JSON и никогда не пытается парсить HTML/PNG.
  // Всегда читает тело как текст, чтобы при ошибке показать его в консоли.
  function readJson(res) {
    var ct = (res.headers.get('content-type') || '').toLowerCase();
    var marker = res.headers.get('x-plugin-dashboard');
    return res.text().then(function (text) {
      // Антивирусные прокси часто отвечают статусом 499 или картинкой вместо JSON.
      var avBlocked = res.status === 499 || ct.indexOf('image/') === 0;
      if (avBlocked) {
        console.error(
          'Похоже, соединение перехвачено антивирусом. URL: ' + res.url +
          ' | статус: ' + res.status +
          ' | Content-Type: ' + (ct || '(пусто)') +
          '\\nПервые 2000 символов ответа:\\n' + text.slice(0, 2000)
        );
        throw new Error(
          'Похоже, ваш антивирус блокирует соединение. ' +
          'Добавьте localhost в исключения или смените порт.'
        );
      }
      if (ct.indexOf('application/json') === -1) {
        console.error(
          'Сервер вернул не JSON. URL: ' + res.url +
          ' | статус: ' + res.status +
          ' | Content-Type: ' + (ct || '(пусто)') +
          '\\nПервые 2000 символов ответа:\\n' + text.slice(0, 2000)
        );
        if (marker !== 'agent-steward' && marker !== 'opencode-windows-scheduler') {
          console.error(
            'Ответ пришёл не от дашборда плагина: нет заголовка x-plugin-dashboard. ' +
            'Похоже, на этом порту работает другой сервис.'
          );
        }
        throw new Error('Сервер вернул не JSON. Проверьте консоль.');
      }
      var data;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (parseErr) {
        console.error(
          'Сервер прислал невалидный JSON. URL: ' + res.url +
          ' | статус: ' + res.status +
          '\\nПервые 2000 символов ответа:\\n' + text.slice(0, 2000)
        );
        throw new Error('Сервер вернул не JSON. Проверьте консоль.');
      }
      if (marker !== 'agent-steward' && marker !== 'opencode-windows-scheduler') {
        console.warn(
          'В ответе нет заголовка x-plugin-dashboard — возможно, это не дашборд плагина.'
        );
      }
      if (!res.ok) {
        var message = data && data.error ? data.error : 'HTTP ' + res.status;
        throw new Error(message);
      }
      return data;
    });
  }

  function badge(status, task, historyMode) {
    if (task && task.orphaned) {
      return '<span class="badge unk" title="Определение есть в БД, но задачи нет в планировщике ОС">🧟 Нет в планировщике</span>';
    }
    if (task && task.paused) {
      return '<span class="badge unk" title="Задача поставлена на паузу">⏸ Пауза</span>';
    }
    if (status === 'running') return '<span class="badge run">🟡 Выполняется</span>';
    if (status === 'success') {
      return historyMode
        ? '<span class="badge okb">✅ Успех</span>'
        : '<span class="badge okb">🟢 Готова</span>';
    }
    if (status === 'error') return '<span class="badge errb">🔴 Ошибка</span>';
    if (status === 'partial') {
      // ST-119.2: подмена гейт-файлов при пройденном гейте видна сразу.
      if (task && task.suspiciousPass) {
        return '<span class="badge part" title="ST-119.2: гейт прошёл, но тесты или конфиг линтера изменены; дифф в карантине">⚠ suspicious-pass</span>';
      }
      return '<span class="badge part">🟠 Частично</span>';
    }
    if (status === 'idle') {
      return '<span class="badge unk" title="Задача создана, но ещё ни разу не запускалась">⚪ Не запускалась</span>';
    }
    return '<span class="badge unk">⚪ Неизвестно</span>';
  }

  /** Агрегат матрицы для родителя (Спринт 15). */
  function matrixSummaryHtml(t) {
    var s = t.matrixSummary;
    if (!t.isMatrixParent || !s) return '';
    var color = s.status === 'success' ? 'var(--ok)'
      : s.status === 'error' ? 'var(--err)'
      : s.status === 'partial' ? 'var(--run)'
      : 'var(--run)';
    return '<div class="matrix-badge" data-matrix-progress="' + esc(t.name) + '" style="color:' + color + '" title="' + esc(s.message) + '">' +
      '📦 Matrix: ' + s.successCount + '/' + s.totalCount + ' успешных' +
      (s.errorCount ? ' · ❌ ошибок: ' + s.errorCount : '') +
      (s.pendingCount ? ' · ⏳ в работе: ' + s.pendingCount : '') +
      '</div>';
  }

  /** D06 (IM-6): живой прогресс матрицы по данным /api/matrix/:name. */
  function matrixProgressHtml(report) {
    if (!report || !report.totalCount) return '';
    var done = Number(report.successCount) + Number(report.errorCount);
    var pct = Math.round(done * 100 / report.totalCount);
    var cls = report.status === 'success' ? ' done' : report.status === 'error' ? ' failed' : '';
    return '<div class="matrix-badge" style="color:' + (report.status === 'success' ? 'var(--ok)' : report.status === 'error' ? 'var(--err)' : 'var(--run)') + '">' +
      '📦 Matrix: ' + report.successCount + '/' + report.totalCount + ' · ' + pct + '%' +
      (report.pendingCount ? ' · ⏳ ' + report.pendingCount : '') +
      '</div><div class="matrix-progress' + cls + '" title="' + esc(report.message || '') + '"><i style="width:' + pct + '%"></i></div>';
  }

  /** OP-6: обновляем только матричные ячейки, не перезагружая страницу и не дёргая /api/tasks. */
  async function loadMatrixProgress() {
    var parents = allTasks.filter(function (t) { return t.isMatrixParent; });
    if (parents.length === 0) return;
    await Promise.all(parents.map(async function (t) {
      var node = document.querySelector('[data-matrix-progress="' + CSS.escape(t.name) + '"]');
      if (!node) return;
      try {
        var data = await safeJson('/api/matrix/' + encodeURIComponent(t.name), null);
        if (data && data.success && data.report) {
          node.innerHTML = matrixProgressHtml(data.report);
        }
      } catch (err) {
        // Ошибки отдельного опроса не ломают остальной дашборд.
      }
    }));
  }

  function metricsHtml(m) {
    var mm = m || { total: 0, success: 0, error: 0, partial: 0 };
    return 'Всего: <b>' + mm.total + '</b> · ✅ <b>' + mm.success + '</b>' +
      ' · <span title="Частичные выполнения (partial)" style="color:var(--run)">🟠 <b>' + (mm.partial || 0) + '</b></span>' +
      ' · <span title="Ошибки и таймауты" style="color:var(--err)">⚠️ <b>' + mm.error + '</b></span>';
  }

  function depsHtml(t) {
    var deps = Array.isArray(t.dependsOn) ? t.dependsOn : [];
    if (deps.length === 0) return '<span class="metrics">—</span>';
    var parts = [];
    for (var i = 0; i < deps.length; i++) parts.push('[' + esc(deps[i]) + ']');
    return '<span class="deps" title="Зависит от: ' + esc(deps.join(', ')) + '">🔗 ' + parts.join(' + ') + '</span>';
  }

  function modelHtml(t) {
    if (!t.model) return '<span class="metrics">—</span>';
    return '<span class="model" title="Модель: ' + esc(t.model) + '">🧠 ' + esc(t.model) + '</span>';
  }

  function priorityLabel(value) {
    if (value >= 10) return 'Критический';
    if (value >= 8) return 'Высокий';
    if (value <= 3) return 'Низкий';
    return 'Обычный';
  }

  function priorityHtml(t) {
    var p = typeof t.priority === 'number' ? t.priority : 5;
    if (p === 5) return '<span class="metrics">—</span>';
    return '<span class="prio" title="Приоритет: ' + p + ' из 10">🚀 ' + priorityLabel(p) + '</span>';
  }

  // ST-136.2: колонки истории, доступные для сортировки на сервере.
  function historySortColumns() {
    return [
      ['startedAt', 'Время'],
      ['taskName', 'Задача'],
      ['status', 'Статус'],
      ['durationMs', 'Длительность'],
      ['model', 'Модель'],
      ['tokens', 'Токены'],
      ['costUsd', 'Цена']
    ];
  }

  function historyQuery() {
    return '/api/history?limit=' + historyPageSize + '&page=' + historyPage +
      '&sort=' + encodeURIComponent(historySort) + '&order=' + encodeURIComponent(historyOrder);
  }

  async function loadHistoryPage() {
    var data = await safeJson(historyQuery(), {
      records: [], total: 0, limit: historyPageSize, page: historyPage, pages: 1,
      offset: (historyPage - 1) * historyPageSize, hasMore: false, sort: historySort, order: historyOrder
    });
    // Страница могла устареть после чистки/удаления — отъезжаем на последнюю.
    if (data && data.page && data.pages && data.page > data.pages && data.total > 0) {
      historyPage = data.pages;
      return loadHistoryPage();
    }
    if (data && data.sort) historySort = data.sort;
    if (data && data.order) historyOrder = data.order;
    if (data && data.page) historyPage = data.page;
    renderHistoryPage(data);
  }

  function renderHistoryPage(data) {
    var box = document.getElementById('history');
    if (!box) return;
    if (Array.isArray(data)) {
      data = { records: data, total: data.length, limit: data.length || historyPageSize, page: historyPage, pages: 1, offset: 0, hasMore: false, sort: historySort, order: historyOrder };
    }
    data = data || { records: [] };
    lastHistoryData = data;
    var records = data.records || [];
    var total = typeof data.total === 'number' ? data.total : records.length;
    var pages = typeof data.pages === 'number' && data.pages > 0 ? data.pages : 1;
    var page = typeof data.page === 'number' && data.page > 0 ? data.page : historyPage;
    var html = '<div class="hist-tools" role="group" aria-label="Сортировка истории">';
    var cols = historySortColumns();
    for (var c = 0; c < cols.length; c++) {
      var field = cols[c][0];
      var active = field === historySort;
      html += '<button type="button" class="btn hist-sortbtn" data-hsort="' + esc(field) + '" aria-pressed="' + (active ? 'true' : 'false') + '">' +
        esc(cols[c][1]) + (active ? (historyOrder === 'asc' ? ' ↑' : ' ↓') : '') + '</button>';
    }
    html += '</div>';
    if (!records || records.length === 0) {
      html += '<div class="empty" style="padding:16px">Запусков пока нет.</div>';
    }
    var limit = records.length;
    for (var i = 0; i < limit; i++) {
      var r = records[i];
      html += '<div class="hist-row">' +
        '<span class="hist-time">' + esc(new Date(r.startedAt).toLocaleString('ru-RU')) + '</span>' +
        '<span class="hist-task">' + esc(r.taskName) + '</span>' +
        badge(r.status, null, true) +
        '<span class="metrics">' + durationText(r.durationMs) + '</span>' +
        (r.model ? '<span class="hist-model" title="Модель">🧠 ' + esc(r.model) + '</span>' : '') +
        (r.preFlightStatus && r.preFlightStatus !== 'skipped'
          ? '<span class="hist-hook ' + (r.preFlightStatus === 'success' ? 'okh' : 'errh') + '" title="Pre-flight: ' + esc(r.preFlightStatus) + '">⚡ pre: ' + (r.preFlightStatus === 'success' ? '✅' : '❌') + '</span>'
          : '') +
        (r.preFlightStatus === 'skipped' && r.preFlightReason
          ? '<span class="hist-hook" title="Pre-flight: ' + esc(r.preFlightReason) + '">⚡ pre: ⏭ ' + esc(String(r.preFlightReason).slice(0, 40)) + '</span>'
          : '') +
        (r.postFlightStatus && r.postFlightStatus !== 'skipped'
          ? '<span class="hist-hook ' + (r.postFlightStatus === 'success' ? 'okh' : 'errh') + '" title="Post-flight: ' + esc(r.postFlightStatus) + '">⚡ post: ' + (r.postFlightStatus === 'success' ? '✅' : '❌') + '</span>'
          : '') +
        (r.allowedTools && r.allowedTools.length ? '<span class="hist-hook" title="allowedTools: ' + esc(r.allowedTools.join(', ')) + '">🔒 allowed=' + esc(r.allowedTools.join(',')) + '</span>' : '') +
        (r.deniedTools && r.deniedTools.length ? '<span class="hist-hook" title="deniedTools: ' + esc(r.deniedTools.join(', ')) + '">🔒 denied=' + esc(r.deniedTools.join(',')) + '</span>' : '') +
        // QA-FULL-06: PL-121 и другие пропуски показываем отдельным бейджем.
        (r.status === 'skipped' && r.skipReason
          ? '<span class="hist-hook" title="' + esc(r.skipReason) + '">⏭ ' + esc(String(r.skipReason).slice(0, 80)) + '</span>'
          : '') +
        (r.error && !(r.status === 'skipped' && r.skipReason)
          ? '<span class="metrics" title="' + esc(r.error) + '">⚠ ' + esc(String(r.error).slice(0, 80)) + '</span>'
          : '') +
        (typeof r.tokens === 'number' ? '<span class="metrics" title="Токены">💭 ' + Number(r.tokens).toLocaleString('ru-RU') + '</span>' : '') +
        (typeof r.costUsd === 'number' ? '<span class="metrics" title="Цена">$' + Number(r.costUsd).toFixed(4) + '</span>' : '') +
        '</div>';
    }
    html += '<div class="hist-tools">' +
      '<button type="button" class="btn" data-act="history-prev"' + (page <= 1 ? ' disabled' : '') + '>← Назад</button>' +
      '<span class="hist-pageinfo">Страница ' + page + ' из ' + pages + ' · всего ' + total + '</span>' +
      '<button type="button" class="btn" data-act="history-next"' + (page >= pages ? ' disabled' : '') + '>Вперёд →</button>' +
      '<label>На странице: <select id="history-page-size" aria-label="Записей истории на странице">' +
      [10, 25, 50].map(function (n) {
        return '<option value="' + n + '"' + (n === historyPageSize ? ' selected' : '') + '>' + n + '</option>';
      }).join('') +
      '</select></label>' +
      '</div>';
    box.innerHTML = html;
    var pageSizeSelect = document.getElementById('history-page-size');
    if (pageSizeSelect) {
      pageSizeSelect.addEventListener('change', function () {
        var next = Number(pageSizeSelect.value);
        if (next > 0) {
          historyPageSize = next;
          historyPage = 1;
          void loadHistoryPage();
        }
      });
    }
  }

  function rateClass(rate) {
    if (rate >= 90) return 'okr';
    if (rate >= 60) return 'midr';
    return 'errr';
  }

  function money(value) {
    var n = Number(value) || 0;
    return '$' + n.toFixed(n >= 0.01 ? 2 : 4);
  }

  function durationText(ms) {
    var n = Number(ms) || 0;
    if (n <= 0) return '—';
    if (n < 1000) return Math.round(n) + ' мс';
    if (n < 60000) {
      // 46.0 с → «46 с», но 31.5 с остаётся «31.5 с».
      return (n / 1000).toFixed(1).replace(/\.0$/, '') + ' с';
    }
    var minutes = n / 60000;
    // До 10 минут показываем десятые (76125 мс → 1.3 мин), дальше — целые.
    if (minutes < 10) return minutes.toFixed(1).replace(/\.0$/, '') + ' мин';
    return Math.round(minutes) + ' мин';
  }

  function renderAnalytics(an) {
    var kpis = document.getElementById('an-kpis');
    var chart = document.getElementById('an-chart');
    var top = document.getElementById('an-top');
    var matrices = document.getElementById('an-matrices');
    if (!kpis || !chart || !top || !matrices) return;

    if (!an || !an.totals) {
      kpis.innerHTML = '<span>Аналитика недоступна.</span>';
      chart.innerHTML = '';
      top.innerHTML = '<div class="empty" style="padding:10px">—</div>';
      matrices.innerHTML = '<div class="empty" style="padding:10px">—</div>';
      return;
    }

    var t = an.totals;
    var savings = an.savings || null;
    var savingsChip = '';
    if (savings && savings.savedUsd > 0) {
      var savingsTip = 'Оценка: ' + Number(savings.runs) + ' запусков, ' +
        Number(savings.tokens || 0).toLocaleString('ru-RU') + ' токенов без записанной стоимости, ' +
        'по эталонной цене $' + Number(savings.referenceCostPer1kTokensUsd || 0) + ' за 1k токенов.';
      savingsChip = '<span title="' + esc(savingsTip) + '">Сэкономлено: <b>' +
        money(savings.savedUsd) + '</b> <span class="an-partial">оценка</span> <a href="' +
        esc(savings.methodologyUrl) + '" target="_blank" rel="noopener noreferrer">методика</a></span>';
    }
    kpis.innerHTML =
      '<span>Запусков: <b>' + t.total + '</b></span>' +
      '<span>Успех: <b class="an-rate ' + rateClass(t.successRate) + '">' + t.successRate + '%</b>' +
        (t.partial ? ' <span class="an-partial">· частично: ' + t.partial + '</span>' : '') + '</span>' +
      '<span>Ср. длительность: <b>' + durationText(t.avgDurationMs) + '</b></span>' +
      '<span>Токены: <b>' + Number(t.tokens || 0).toLocaleString('ru-RU') + '</b></span>' +
      '<span>Стоимость: <b>' + money(t.costUsd) + '</b></span>' +
      savingsChip +
      '<span>Окно: <b>' + an.windowDays + ' дн.</b></span>';

    var daily = an.daily || [];
    var max = 1;
    for (var i = 0; i < daily.length; i++) {
      if (daily[i].total > max) max = daily[i].total;
    }
    var bars = '';
    for (var j = 0; j < daily.length; j++) {
      var d = daily[j];
      // 78% — оставляем место под значение и подпись даты внутри 132px.
      var h = d.total > 0 ? Math.max(3, Math.round((d.total / max) * 78)) : 2;
      var isPartialOnly = d.error === 0 && d.partial > 0;
      var color = d.total === 0 ? 'var(--border)' : (d.error > 0 ? 'var(--err)' : (isPartialOnly ? 'var(--run)' : 'var(--ok)'));
      var tip = d.date + ': всего ' + d.total + ', успех ' + d.success + ', ошибок ' + d.error + ', частично ' + d.partial + ', ' + money(d.costUsd);
      bars += '<div class="an-bar" title="' + esc(tip) + '">' +
        '<div class="an-value">' + (d.total > 0 ? d.total : '') + '</div>' +
        '<div class="an-bar-fill" style="height:' + h + '%' + ';background:' + esc(color) + '"></div>' +
        '<div class="an-label">' + esc(String(d.date).slice(5)) + '</div>' +
        '</div>';
    }
    chart.innerHTML = bars || '<div class="empty" style="padding:10px">Нет данных за период.</div>';
    // На узком экране график скроллится по горизонтали: показываем свежие дни,
    // а не пустую левую часть окна.
    chart.scrollLeft = chart.scrollWidth;

    var topRows = an.topByCost || [];
    if (topRows.length === 0) {
      top.innerHTML = '<div class="empty" style="padding:10px">Нет запусков за период.</div>';
    } else {
      var html = '<table class="an-table"><thead><tr><th scope="col" style="width:46%">Задача</th><th scope="col" style="width:18%">Запусков</th><th scope="col" style="width:18%">Успех</th><th scope="col" style="width:18%">Стоимость</th></tr></thead><tbody>';
      for (var k = 0; k < topRows.length; k++) {
        var row = topRows[k];
        html += '<tr>' +
          '<td title="' + esc(row.taskName) + '">' + (row.isMatrixClone ? '↳ ' : '') + esc(row.taskName) + '</td>' +
          '<td>' + row.total + '</td>' +
          '<td class="an-rate ' + rateClass(row.successRate) + '">' + row.successRate + '%</td>' +
          '<td>' + money(row.costUsd) + '</td>' +
          '</tr>';
      }
      top.innerHTML = html + '</tbody></table>';
    }

    var matrixRows = an.matrices || [];
    if (matrixRows.length === 0) {
      matrices.innerHTML = '<div class="empty" style="padding:10px">Матриц за период не запускалось.</div>';
    } else {
      var mhtml = '<table class="an-table"><thead><tr><th scope="col" style="width:40%">Матрица</th><th scope="col" style="width:15%">Клонов</th><th scope="col" style="width:15%">Запусков</th><th scope="col" style="width:15%">Успех</th><th scope="col" style="width:15%">Стоимость</th></tr></thead><tbody>';
      for (var q = 0; q < matrixRows.length; q++) {
        var m = matrixRows[q];
        mhtml += '<tr>' +
          '<td title="' + esc(m.parentId) + '">📦 ' + esc(m.parentId) + '</td>' +
          '<td>' + m.clones + '</td>' +
          '<td>' + m.total + '</td>' +
          '<td class="an-rate ' + rateClass(m.successRate) + '">' + m.successRate + '%</td>' +
          '<td>' + money(m.costUsd) + '</td>' +
          '</tr>';
      }
      matrices.innerHTML = mhtml + '</tbody></table>';
    }
  }

  function lmTable(headers, rows) {
    if (!rows.length) return '<div class="empty" style="padding:10px">Нет данных.</div>';
    var html = '<table class="an-table"><thead><tr>';
    for (var h = 0; h < headers.length; h++) html += '<th scope="col">' + esc(headers[h]) + '</th>';
    html += '</tr></thead><tbody>';
    for (var r = 0; r < rows.length; r++) {
      html += '<tr>';
      for (var c = 0; c < rows[r].length; c++) html += '<td>' + rows[r][c] + '</td>';
      html += '</tr>';
    }
    return html + '</tbody></table>';
  }

  function renderLocalEconomics(report) {
    var kpis = document.getElementById('lm-kpis');
    var trend = document.getElementById('lm-trend');
    var models = document.getElementById('lm-models');
    var classes = document.getElementById('lm-classes');
    var failures = document.getElementById('lm-failures');
    var presets = document.getElementById('lm-presets');
    if (!kpis || !trend || !models || !classes || !failures || !presets) return;

    if (!report || !report.totals) {
      kpis.innerHTML = '<span>Экономика локальных моделей недоступна.</span>';
      trend.innerHTML = '';
      models.innerHTML = classes.innerHTML = failures.innerHTML = presets.innerHTML = '<div class="empty" style="padding:10px">—</div>';
      return;
    }

    var t = report.totals;
    var windows = report.windows || [];
    var chips = '';
    for (var w = 0; w < windows.length; w++) {
      chips += '<span>' + windows[w].days + ' дн.: <b>' + windows[w].localRuns + '</b> · ' + money(windows[w].savedUsd) + '</span>';
    }
    kpis.innerHTML =
      '<span>Локальных: <b>' + t.localRuns + '</b> из ' + (t.localRuns + t.cloudRuns) + '</span>' +
      '<span>Токены: <b>' + Number(t.localTokens || 0).toLocaleString('ru-RU') + '</b></span>' +
      '<span>Скорость: <b>' + (t.tokensPerSecond != null ? t.tokensPerSecond + ' ток/с' : '—') + '</b></span>' +
      '<span>Сэкономлено: <b>' + money(t.savedUsd) + '</b> <span class="an-partial">оценка</span></span>' +
      (t.failureRuns ? '<span>Провалов: <b class="an-rate errr">' + t.failureRuns + '</b></span>' : '') +
      chips;

    var points = report.trend || [];
    var max = 0;
    for (var i = 0; i < points.length; i++) if (points[i].savedUsd > max) max = points[i].savedUsd;
    var bars = '';
    for (var j = 0; j < points.length; j++) {
      var p = points[j];
      var h = p.savedUsd > 0 ? Math.max(3, Math.round((p.savedUsd / max) * 78)) : 2;
      var tip = p.date + ': ' + p.localRuns + ' зап., ' + Number(p.tokens || 0).toLocaleString('ru-RU') +
        ' ток., сэкономлено ' + money(p.savedUsd);
      bars += '<div class="an-bar" title="' + esc(tip) + '">' +
        '<div class="an-value">' + (p.savedUsd > 0 ? money(p.savedUsd) : '') + '</div>' +
        '<div class="an-bar-fill" style="height:' + h + '%;background:' + (p.savedUsd > 0 ? 'var(--ok)' : 'var(--border)') + '"></div>' +
        '<div class="an-label">' + esc(String(p.date).slice(5)) + '</div>' +
        '</div>';
    }
    trend.innerHTML = bars || '<div class="empty" style="padding:10px">Нет данных за период.</div>';
    trend.scrollLeft = trend.scrollWidth;

    var modelRows = (report.models || []).map(function (row) {
      var rate = row.passRate != null ? '<span class="an-rate ' + rateClass(row.passRate * 100) + '">' + Math.round(row.passRate * 100) + '%</span>' : '—';
      return ['🧠 ' + esc(row.model), row.runs, Number(row.tokens || 0).toLocaleString('ru-RU'),
        row.tokensPerSecond != null ? row.tokensPerSecond + ' ток/с' : '—', rate, money(row.savedUsd)];
    });
    models.innerHTML = lmTable(['Модель', 'Запусков', 'Токенов', 'Скорость', 'Pass-rate', 'Экономия'], modelRows);

    var classRows = (report.classes || []).map(function (row) {
      return [esc(row.taskType), row.runs,
        '<span class="an-rate ' + rateClass(row.passRate * 100) + '">' + Math.round(row.passRate * 100) + '%</span>'];
    });
    classes.innerHTML = lmTable(['Класс', 'Замеров', 'Pass-rate'], classRows);

    var failureRows = (report.failures || []).map(function (row) {
      return [esc(row.trigger), row.count, Math.round(row.share * 100) + '%'];
    });
    failures.innerHTML = lmTable(['Триггер', 'Провалов', 'Доля'], failureRows);

    var presetRows = (report.presets || []).map(function (row) {
      return [esc(row.preset), row.runs];
    });
    presets.innerHTML = lmTable(['Пресет', 'Запусков'], presetRows);
  }

  function renderModelsAnalysis(data) {    var box = document.getElementById('whatif-table');
    var text = document.getElementById('whatif-text');
    if (!box || !text) return;
    var models = (data && data.models) || [];
    var totals = (data && data.totals) || { totalRuns: 0, totalTokens: 0, totalCost: 0 };
    var whatIf = (data && data.whatIf) || [];

    if (models.length === 0) {
      box.innerHTML = '<div class="empty" style="padding:16px">Пока нет запусков с данными о модели.</div>';
      text.innerHTML = '';
      return;
    }

    var html = '<table class="wi-table"><thead><tr>' +
      '<th scope="col">Модель</th><th scope="col">Запусков</th><th scope="col">Токенов</th><th scope="col">Стоимость</th><th scope="col">Средняя длительность</th><th scope="col">Успешных</th>' +
      '</tr></thead><tbody>';
    for (var i = 0; i < models.length; i++) {
      var m = models[i];
      html += '<tr>' +
        '<td class="wi-model">🧠 ' + esc(m.model) + '</td>' +
        '<td>' + m.totalRuns + '</td>' +
        '<td>' + Number(m.totalTokens || 0).toLocaleString('ru-RU') + '</td>' +
        '<td>' + money(m.totalCost) + '</td>' +
        '<td>' + durationText(m.avgDuration) + '</td>' +
        '<td>' + (m.successRate != null ? m.successRate + '%' : '—') + '</td>' +
        '</tr>';
    }
    html += '</tbody></table>';
    box.innerHTML = html;

    var parts = [];
    var source = data && data.whatIfSource;
    if (source === 'opencode') {
      parts.push('Модели и цены — из OpenCode (ваши доступные модели):');
    } else if (source === 'history') {
      parts.push('Модели для сравнения — те, что уже запускались:');
    } else if (source === 'default') {
      parts.push('OpenCode недоступен, показаны модели по умолчанию:');
    }
    for (var j = 0; j < whatIf.length; j++) {
      var w = whatIf[j];
      parts.push('Если бы все запуски выполнялись через <b>' + esc(w.model) + '</b>, это стоило бы ~<b>' + money(w.cost) + '</b> (' + w.pricePerMillion + ' $/1M токенов).');
    }
    parts.push('Всего запусков: <b>' + totals.totalRuns + '</b>, токенов: <b>' + Number(totals.totalTokens || 0).toLocaleString('ru-RU') + '</b>, фактическая стоимость: <b>' + money(totals.totalCost) + '</b>.');
    text.innerHTML = parts.join(' ');
  }

  function renderGraph(tasks) {
    var graph = document.getElementById('graph');
    var box = document.getElementById('graph-lines');
    if (!graph || !box) return;
    if (!tasks || tasks.length === 0) { graph.style.display = 'none'; return; }

    var known = {};
    for (var i = 0; i < tasks.length; i++) {
      known[String(tasks[i].name).toLowerCase()] = tasks[i];
    }

    // В граф включаем только задачи, связанные зависимостями, и все их
    // транзитивные предки. Одиночные задачи не превращают блок в свалку.
    var involved = {};
    function collect(name, depth) {
      var key = String(name).toLowerCase();
      if (depth > 40 || involved[key] || !known[key]) return;
      involved[key] = known[key];
      var deps = Array.isArray(known[key].dependsOn) ? known[key].dependsOn : [];
      for (var d = 0; d < deps.length; d++) collect(deps[d], depth + 1);
    }
    var hasEdges = false;
    for (var t = 0; t < tasks.length; t++) {
      var direct = Array.isArray(tasks[t].dependsOn) ? tasks[t].dependsOn : [];
      if (direct.length > 0) {
        hasEdges = true;
        collect(tasks[t].name, 0);
      }
    }
    if (!hasEdges) { graph.style.display = 'none'; return; }

    // Слои: уровень задачи = максимум по уровню зависимостей + 1.
    // visiting защищает от циклов в ошибочно настроенном DAG.
    var levels = {};
    var visiting = {};
    function levelOf(name) {
      var key = String(name).toLowerCase();
      if (levels[key] != null) return levels[key];
      if (visiting[key]) return 0;
      visiting[key] = true;
      var own = 0;
      var deps = Array.isArray(known[key] && known[key].dependsOn) ? known[key].dependsOn : [];
      for (var d = 0; d < deps.length; d++) {
        var depKey = String(deps[d]).toLowerCase();
        if (!known[depKey]) continue;
        own = Math.max(own, levelOf(depKey) + 1);
      }
      visiting[key] = false;
      levels[key] = own;
      return own;
    }

    // IM-5 / D05: критический путь — самая длинная цепочка зависимостей.
    // Строим обратные рёбра, находим конечную вершину максимального уровня
    // и возвращаемся по зависимостям, уровень которых ровно на 1 меньше.
    var children = {};
    for (var ti = 0; ti < tasks.length; ti++) {
      var tdeps = Array.isArray(tasks[ti].dependsOn) ? tasks[ti].dependsOn : [];
      var tkey = String(tasks[ti].name).toLowerCase();
      for (var dj = 0; dj < tdeps.length; dj++) {
        var depKey = String(tdeps[dj]).toLowerCase();
        if (!known[depKey]) continue;
        if (!children[depKey]) children[depKey] = [];
        if (children[depKey].indexOf(tkey) < 0) children[depKey].push(tkey);
      }
    }
    var critical = {};
    var endKey = null;
    for (var sinkKey in involved) {
      if (!Object.prototype.hasOwnProperty.call(involved, sinkKey)) continue;
      var kids = children[sinkKey] || [];
      var hasNext = false;
      for (var ki = 0; ki < kids.length; ki++) {
        if (levels[kids[ki]] === levels[sinkKey] + 1) { hasNext = true; break; }
      }
      if (!hasNext && (endKey === null || levels[sinkKey] > levels[endKey])) endKey = sinkKey;
    }
    while (endKey != null) {
      critical[endKey] = true;
      var currentLevel = levels[endKey] || 0;
      var endDeps = Array.isArray(known[endKey].dependsOn) ? known[endKey].dependsOn : [];
      var nextKey = null;
      for (var ei = 0; ei < endDeps.length; ei++) {
        var candidate = String(endDeps[ei]).toLowerCase();
        if (nextKey === null && known[candidate] && levels[candidate] === currentLevel - 1) {
          nextKey = candidate;
        }
      }
      endKey = nextKey;
    }

    var byLevel = {};
    var maxLevel = 0;
    for (var key in involved) {
      if (!Object.prototype.hasOwnProperty.call(involved, key)) continue;
      var level = levelOf(key);
      maxLevel = Math.max(maxLevel, level);
      if (!byLevel[level]) byLevel[level] = [];
      byLevel[level].push(involved[key]);
    }
    for (var l = 0; l <= maxLevel; l++) {
      if (byLevel[l]) byLevel[l].sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); });
    }

    var NODE_W = 180;
    var NODE_H = 46;
    var GAP_X = 64;
    var GAP_Y = 18;
    var PAD = 10;
    var maxRows = 1;
    for (var rowLevel in byLevel) {
      if (byLevel[rowLevel].length > maxRows) maxRows = byLevel[rowLevel].length;
    }
    var width = PAD * 2 + (maxLevel + 1) * NODE_W + maxLevel * GAP_X;
    var height = PAD * 2 + maxRows * (NODE_H + GAP_Y) - GAP_Y;

    var pos = {};
    for (var lv = 0; lv <= maxLevel; lv++) {
      var nodes = byLevel[lv] || [];
      for (var n = 0; n < nodes.length; n++) {
        pos[String(nodes[n].name).toLowerCase()] = {
          x: PAD + lv * (NODE_W + GAP_X),
          y: PAD + n * (NODE_H + GAP_Y),
          task: nodes[n]
        };
      }
    }

    function shortLabel(value, max) {
      var text = String(value == null ? '' : value);
      return text.length > max ? text.slice(0, max - 1) + '…' : text;
    }
    // esc() уже экранирует кавычки, отдельная подмена " больше не нужна.
    function attr(value) {
      return esc(value);
    }
    function statusClass(status) {
      if (status === 'success') return ' okg';
      if (status === 'error' || status === 'timeout') return ' errg';
      if (status === 'partial') return ' partg';
      if (status === 'running') return ' rung';
      return '';
    }

    var svg = '<svg width="' + width + '" height="' + height + '" style="position:absolute;left:0;top:0;pointer-events:none" aria-hidden="true">' +
      '<defs><marker id="dag-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">' +
      '<path d="M0,0 L8,4 L0,8 z" fill="#8b949e"></path></marker></defs>';
    for (var targetKey in pos) {
      if (!Object.prototype.hasOwnProperty.call(pos, targetKey)) continue;
      var target = pos[targetKey];
      var deps = Array.isArray(target.task.dependsOn) ? target.task.dependsOn : [];
      for (var di = 0; di < deps.length; di++) {
        var from = pos[String(deps[di]).toLowerCase()];
        if (!from || from.x >= target.x) continue;
        var x1 = from.x + NODE_W;
        var y1 = from.y + NODE_H / 2;
        var x2 = target.x;
        var y2 = target.y + NODE_H / 2;
        var bend = Math.max(24, (x2 - x1) / 2);
        var isCriticalEdge = critical[targetKey] && critical[String(deps[di]).toLowerCase()];
        svg += '<path class="graph-edge' + (isCriticalEdge ? ' criticalg' : '') + '" d="M' + x1 + ',' + y1 +
          ' C' + (x1 + bend) + ',' + y1 + ' ' + (x2 - bend) + ',' + y2 + ' ' + x2 + ',' + y2 +
          '" marker-end="url(#dag-arrow)"></path>';
      }
    }
    svg += '</svg>';

    var nodesHtml = '';
    for (var pKey in pos) {
      if (!Object.prototype.hasOwnProperty.call(pos, pKey)) continue;
      var node = pos[pKey];
      var nodeDeps = Array.isArray(node.task.dependsOn) ? node.task.dependsOn : [];
      var isCritical = !!critical[pKey];
      var meta = isCritical
        ? '★ критический путь'
        : nodeDeps.length > 0
          ? '← ' + shortLabel(nodeDeps.join(', '), 30)
          : 'начальная задача';
      nodesHtml += '<div class="graph-node' + statusClass(node.task.status) + (isCritical ? ' criticalg' : '') + '" style="left:' + node.x +
        'px;top:' + node.y + 'px;width:' + NODE_W + 'px;height:' + NODE_H + 'px" title="' +
        attr(node.task.name + (nodeDeps.length ? ' · зависит от: ' + nodeDeps.join(', ') : '')) + '">' +
        '<span class="g-name">' + esc(shortLabel(node.task.name, 26)) + '</span>' +
        '<span class="g-meta">' + esc(meta) + '</span></div>';
    }

    var scroll = document.getElementById('graph-scroll');
    var scrollLeft = scroll ? scroll.scrollLeft : 0;
    box.innerHTML = '<div class="graph-canvas" style="width:' + width + 'px;height:' + height + 'px">' +
      svg + nodesHtml + '</div>';
    if (scroll) scroll.scrollLeft = scrollLeft;
    graph.style.display = 'block';
  }

  function actionButtons(t) {
    var isClone = !!t.matrixParentId;
    var cancel = t.isMatrixParent
      ? '<button class="btn btn-cancel" data-act="cancel" data-name="' + esc(t.name) + '" title="Отменить выполняющиеся клоны матрицы">⛔ Отменить</button> '
      : '';
    var remove = isClone
      ? '<button class="btn btn-del" disabled title="Клон удаляется только вместе с матрицей">🗑 Удалить</button>'
      : '<button class="btn btn-del" data-act="del" data-name="' + esc(t.name) + '"' +
        (t.isMatrixParent ? ' title="Удалить матрицу вместе со всеми клонами"' : '') + '>🗑 Удалить</button>';
    return '<button class="btn btn-run" data-act="run" data-name="' + esc(t.name) + '">▶ Запустить</button> ' +
           '<button class="btn btn-dry" data-act="simulate" data-name="' + esc(t.name) + '" title="Dry-Run: симуляция конвейера без запуска">🧪 Симуляция</button> ' +
           cancel + remove;
  }

  function workspaceHtml(t) {
    if (!t.workspaceName) return '<span class="metrics">—</span>';
    var color = t.workspaceColor || '#8b949e';
    return '<span class="ws-badge" style="color:' + esc(color) + ';border-color:' + esc(color) + '" title="Workspace: ' + esc(t.workspaceName) + '">📦 ' + esc(t.workspaceName) + '</span>';
  }

  function renderWorkspaceTabs(workspaces, tasks) {
    var box = document.getElementById('ws-tabs');
    var summary = document.getElementById('ws-summary');
    if (summary) {
      var matrixCount = 0;
      for (var m = 0; m < (tasks || []).length; m++) {
        if (tasks[m].isMatrixParent) matrixCount++;
      }
      summary.textContent = '📦 ' + workspaces.length + ' workspace · ' + tasks.length + ' задач' +
        (matrixCount ? ' · 📦 матриц: ' + matrixCount : '');
    }
    if (!box) return;
    var html = '<button class="ws-tab' + (activeWorkspace === 'all' ? ' active' : '') + '" data-ws="all" aria-pressed="' + (activeWorkspace === 'all') + '">Все</button>';
    for (var i = 0; i < workspaces.length; i++) {
      var w = workspaces[i];
      var color = w.color || '#8b949e';
      html += '<button class="ws-tab' + (activeWorkspace === w.id ? ' active' : '') + '" data-ws="' + esc(w.id) + '" aria-pressed="' + (activeWorkspace === w.id) + '" style="border-color:' + esc(color) + '">📦 ' + esc(w.name) + '</button>';
    }
    html += '<button class="ws-tab' + (activeWorkspace === 'matrix' ? ' active' : '') + '" data-ws="matrix" aria-pressed="' + (activeWorkspace === 'matrix') + '" title="Только родители матриц и их клоны">📦 Матрицы</button>';
    html += '<button class="ws-tab' + (activeWorkspace === 'none' ? ' active' : '') + '" data-ws="none" aria-pressed="' + (activeWorkspace === 'none') + '">Без workspace</button>';
    box.innerHTML = html;
  }

  // BN-6: обновляем только изменившиеся строки таблицы задач. Раньше каждый
  // опрос (раз в 5 с) перезаписывал rows.innerHTML целиком — это уничтожало
  // DOM-узлы, сбрасывало фокус/скролл и заставляло браузер пересчитывать
  // всю таблицу даже тогда, когда статус ни одной задачи не изменился.
  function parseTaskRow(html) {
    var tpl = document.createElement('template');
    tpl.innerHTML = html;
    return tpl.content.firstElementChild;
  }

  function reconcileTaskRows(desired) {
    var children = rows.children;
    for (var i = 0; i < desired.length; i++) {
      var item = desired[i];
      var node = children[i];
      if (!node || node.nodeName !== 'TR' || node.getAttribute('data-row-key') !== item.key) {
        var fresh = parseTaskRow(item.html);
        if (!fresh) continue;
        fresh.setAttribute('data-row-key', item.key);
        fresh._bn6Html = item.html;
        if (node) rows.replaceChild(fresh, node); else rows.appendChild(fresh);
        continue;
      }
      if (node._bn6Html === item.html) continue;
      var next = parseTaskRow(item.html);
      if (!next) continue;
      var oldCells = node.cells;
      var newCells = next.cells;
      for (var c = 0; c < newCells.length; c++) {
        if (!oldCells[c]) {
          node.appendChild(newCells[c].cloneNode(true));
        } else if (oldCells[c].innerHTML !== newCells[c].innerHTML) {
          oldCells[c].innerHTML = newCells[c].innerHTML;
        }
      }
      if (node.className !== next.className) node.className = next.className;
      node._bn6Html = item.html;
    }
    while (rows.children.length > desired.length) rows.removeChild(rows.lastElementChild);
  }

  // ST-136.2: ключ сортировки задачи; отсутствующие значения — в хвосте при любом направлении.
  function taskSortValue(t, field) {
    if (field === 'priority') {
      return typeof t.priority === 'number' && isFinite(t.priority) ? t.priority : null;
    }
    var raw = field === 'name' ? String(t.name || '')
      : field === 'status' ? String(t.status || '')
      : field === 'workspace' ? String(t.workspaceName || '')
      : field === 'model' ? String(t.model || '')
      : '';
    return raw === '' ? null : raw.toLowerCase();
  }

  function compareTasksForSort(a, b) {
    var ka = taskSortValue(a, taskSortField);
    var kb = taskSortValue(b, taskSortField);
    if (ka === null && kb === null) return 0;
    if (ka === null) return 1;
    if (kb === null) return -1;
    var dir = taskSortOrder === 'asc' ? 1 : -1;
    if (ka < kb) return -dir;
    if (ka > kb) return dir;
    return 0;
  }

  function updateTaskSortHeaders() {
    var btns = document.querySelectorAll('button[data-tsort]');
    for (var i = 0; i < btns.length; i++) {
      var btn = btns[i];
      var active = btn.getAttribute('data-tsort') === taskSortField && taskSortField !== '';
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      var arrow = btn.querySelector('.tsort-arrow');
      if (arrow) arrow.textContent = active ? (taskSortOrder === 'asc' ? '↑' : '↓') : '';
    }
  }

  function renderTasks(tasks) {
    var all = tasks || [];
    var clonesByParent = {};
    for (var c = 0; c < all.length; c++) {
      var parentKey = all[c].matrixParentId ? String(all[c].matrixParentId).toLowerCase() : '';
      if (!parentKey) continue;
      if (!clonesByParent[parentKey]) clonesByParent[parentKey] = [];
      clonesByParent[parentKey].push(all[c]);
    }

    var visible = [];
    for (var k = 0; k < all.length; k++) {
      var candidate = all[k];
      var isMatrix = !!(candidate.isMatrixParent || candidate.matrixParentId);
      if (activeWorkspace === 'matrix' ? isMatrix :
          activeWorkspace === 'all' ||
          (activeWorkspace === 'none' && !candidate.workspaceId) ||
          candidate.workspaceId === activeWorkspace) {
        visible.push(candidate);
      }
    }

    // Если родитель виден, его клоны рисуются внутри сворачиваемого блока.
    var visibleParents = {};
    for (var p = 0; p < visible.length; p++) {
      if (visible[p].isMatrixParent) visibleParents[String(visible[p].name).toLowerCase()] = true;
    }

    // ST-136.2: сортировка строк верхнего уровня. Клоны всё равно пропускаются
    // в цикле ниже и рисуются под родителем в исходном порядке — соседство не ломается.
    updateTaskSortHeaders();
    if (taskSortField) {
      visible = visible.slice().sort(compareTasksForSort);
    }

    if (visible.length === 0) {
      reconcileTaskRows([{ key: '__empty__', html: '<tr><td colspan="9" class="empty">' + EMPTY_TASKS_HTML + '</td></tr>' }]);
      return;
    }
    var desired = [];
    var shown = 0;
    for (var i = 0; i < visible.length; i++) {
      var t = visible[i];
      if (t.matrixParentId && visibleParents[String(t.matrixParentId).toLowerCase()]) continue;
      var key = String(t.name).toLowerCase();
      var clones = clonesByParent[key] || [];
      var expanded = !!expandedMatrixParents[key];
      desired.push({ key: 'task:' + key, html: taskRow(t, false, clones.length, expanded) });
      shown++;
      if (clones.length > 0 && expanded) {
        for (var j = 0; j < clones.length; j++) {
          desired.push({
            key: 'clone:' + key + ':' + String(clones[j].name).toLowerCase(),
            html: taskRow(clones[j], true, 0, false),
          });
          shown++;
        }
      }
    }
    if (shown === 0) {
      reconcileTaskRows([{ key: '__empty__', html: '<tr><td colspan="9" class="empty">' + EMPTY_TASKS_HTML + '</td></tr>' }]);
      return;
    }
    reconcileTaskRows(desired);
  }

  /** Строка таблицы задач; клоны матрицы помечаются ↳ matrix <parent>. */
  function taskRow(t, isClone, cloneCount, expanded) {
    var sessionBadge = t.session === 'reuse' || t.session === 'last'
      ? '<span title="' + (t.session === 'reuse'
          ? 'Переиспользуемая сессия OpenCode' + (t.sessionId ? ': ' + esc(t.sessionId) : '')
          : 'Продолжение последней сессии OpenCode (--continue)') +
        '" style="margin-left:6px;padding:1px 6px;border-radius:999px;border:1px solid #30d158;color:#30d158;font-size:11px">' +
        (t.session === 'reuse' ? '⟳ сессия' : '↪ продолжение') + '</span>'
      : '';
    var cron = t.triggerType === 'file'
      ? '👁️ файл: ' + (t.watchPath || '')
      : t.triggerType === 'mcp-event'
      ? '📡 ' + ((t.mcpEvent && t.mcpEvent.event) || 'MCP Event')
      : t.triggerType === 'once'
      ? '⏱ ' + (function () {
          if (!t.runAt) return '—';
          var d = new Date(t.runAt);
          return isNaN(d.getTime()) ? t.runAt : d.toLocaleString('ru-RU');
        })()
      : (t.schedule || '—');
    var nameHtml = esc(t.name);
    var matrixLimit = t.matrix && t.matrix.concurrency
      ? ' ⚙' + esc(String(t.matrix.concurrency))
      : '';
    var matrixOverridden = t.matrix && t.matrix.overrides
      ? Object.keys(t.matrix.overrides).length
      : 0;
    var matrixTitle = t.matrix
      ? ' Matrix fan-out: ' + (t.matrix.workspaceIds ? t.matrix.workspaceIds.length : 0) +
        ' клонов, стратегия: ' + (t.matrix.strategy || 'parallel') +
        (t.matrix.concurrency ? ', одновременно: ' + t.matrix.concurrency : '') +
        (matrixOverridden ? ', переопределено workspace: ' + matrixOverridden : '')
      : '';
    if (isClone) {
      nameHtml = '<span class="clone-badge">↳ matrix ' + esc(t.matrixParentId || '') + '</span><br>' + esc(t.name);
    } else if (cloneCount > 0) {
      nameHtml = '<button class="matrix-toggle" data-matrix="' + esc(t.name) + '" title="Показать/скрыть клоны" aria-label="Показать/скрыть клоны матрицы ' + esc(t.name) + '" aria-expanded="' + (!!expanded) + '">' +
        (expanded ? '▾' : '▸') + '</button> ' + esc(t.name) +
        '<div class="matrix-badge" title="' + esc(matrixTitle) + '">📦 Matrix (' + cloneCount + ')' + matrixLimit + '</div>';
    }
    return '<tr' + (isClone ? ' class="clone-row"' : '') + '>' +
      '<td class="name" title="' + esc(t.name) + '">' + nameHtml + '</td>' +
      '<td>' + badge(t.status, t) + matrixSummaryHtml(t) + '</td>' +
      '<td class="cron">' + esc(cron) + sessionBadge + '</td>' +
      '<td>' + workspaceHtml(t) + '</td>' +
      '<td>' + modelHtml(t) + '</td>' +
      '<td>' + priorityHtml(t) + '</td>' +
      '<td>' + depsHtml(t) + '</td>' +
      '<td class="metrics">' + metricsHtml(t.metrics) + '</td>' +
      '<td class="actions">' + actionButtons(t) + '</td>' +
      '</tr>';
  }

  // Заголовок, подтверждающий, что запрос отправлен самим дашбордом.
  // Без него кросс-сайтовый fetch не пройдёт (нужен CORS-preflight, которого нет).
  var CLIENT_HEADERS = { 'X-Scheduler-Client': 'dashboard' };

  // PROD-9: доска миссий — карточки одобрений с diff/gate/маршрутом/стоимостью,
  // inline decide и комментарий → follow-up задача. Auto-merge здесь нет и не будет.
  var lastMissions = [];

  function missionCardHtml(card, idx) {
    var gate = card.gate;
    var gateText = gate
      ? 'gate: ' + esc(gate.verdict || '—') + ' · ' + esc(gate.gateType || '—') +
        (gate.routeReason ? ' · маршрут: ' + esc(gate.routeReason) : (gate.routeSource ? ' · источник: ' + esc(gate.routeSource) : '')) +
        (gate.firstPass === true ? ' · с 1-го раза ✅' : gate.firstPass === false ? ' · не с 1-го раза ⚠' : '') +
        (gate.executor ? ' · ' + esc(gate.executor) : '') +
        (gate.modelVersion ? ' · ' + esc(gate.modelVersion) : '') +
        (card.gateMatch === 'taskType' ? ' · (подбор по имени задачи)' : card.gateMatch === 'runRef' ? ' · (подбор по запуску)' : '')
      : 'gate: нет данных';
    var costText = card.cost
      ? (card.cost.tokens != null ? '💭 ' + Number(card.cost.tokens).toLocaleString('ru-RU') : '') +
        (card.cost.costUsd != null ? ' · $' + Number(card.cost.costUsd).toFixed(4) : '')
      : '';
    var wtText = card.worktree
      ? '<div class="metrics">worktree: ' + esc(card.worktree.branch || '—') +
        (card.worktree.baseCommit ? ' · база ' + esc(String(card.worktree.baseCommit).slice(0, 12)) : '') +
        (card.worktree.path ? ' · ' + esc(card.worktree.path) : '') + '</div>'
      : '';
    var decidedText = card.status !== 'pending'
      ? '<div class="metrics">Решение: ' + esc(card.status) +
        (card.decidedBy ? ' · ' + esc(card.decidedBy) : '') +
        (card.decidedAt ? ' · ' + esc(new Date(card.decidedAt).toLocaleString('ru-RU')) : '') + '</div>'
      : '';
    var actions = card.status === 'pending'
      ? '<div class="hist-tools">' +
        '<button type="button" class="btn" data-mission-decide="approve" data-mission-idx="' + idx + '">✅ Одобрить</button>' +
        '<button type="button" class="btn" data-mission-decide="reject" data-mission-idx="' + idx + '">⛔ Отклонить</button>' +
        '</div>' +
        '<div><textarea id="mission-comment-' + idx + '" rows="2" style="width:100%" placeholder="Комментарий ревьюера → follow-up задача (на паузе)" aria-label="Комментарий ревьюера"></textarea>' +
        '<button type="button" class="btn" data-mission-comment="1" data-mission-idx="' + idx + '">💬 Создать follow-up из комментария</button></div>'
      : '';
    var diffHtml = card.diff
      ? '<details><summary>Diff прогона</summary><pre style="white-space:pre-wrap;word-break:break-word;max-height:320px;overflow:auto">' + esc(card.diff) + '</pre></details>'
      : '';
    return '<div class="hist-row" style="display:block;padding:10px 12px">' +
      '<div><span class="hist-task">' + esc(card.taskName) + '</span>' +
      ' <span class="metrics">' + esc(card.riskClass) + '</span>' +
      ' <span class="metrics" title="Запрос одобрения">' + esc(card.requestId) + '</span>' +
      ' <span class="metrics">' + esc(new Date(card.createdAt).toLocaleString('ru-RU')) + '</span></div>' +
      (card.reason ? '<div class="metrics">' + esc(card.reason) + '</div>' : '') +
      '<div class="metrics">' + gateText + (costText ? ' · ' + costText : '') + '</div>' +
      wtText + decidedText + diffHtml + actions +
      '</div>';
  }

  function renderMissions(board) {
    var box = document.getElementById('missions');
    if (!box) return;
    var cards = (board && board.cards) || [];
    lastMissions = cards;
    if (!cards.length) {
      box.innerHTML = '<div class="empty" style="padding:16px">Одобрений пока нет — карточки появятся после запуска задач с approval-gate или риск-классом R2/R3.</div>';
      return;
    }
    var html = '<div class="metrics" style="padding:4px 0 8px">Всего: ' + cards.length +
      ' · ожидает решения: ' + ((board && board.pendingCount) || 0) + '</div>';
    for (var i = 0; i < cards.length; i++) html += missionCardHtml(cards[i], i);
    box.innerHTML = html;
  }

  async function loadMissions() {
    // Не затираем комментарий, который ревьюер сейчас печатает.
    var active = document.activeElement;
    if (active && active.id && active.id.indexOf('mission-comment-') === 0 && active.value && active.value.trim()) return;
    try {
      var res = await fetch('/api/missions', { cache: 'no-store', headers: CLIENT_HEADERS });
      var data = await readJson(res);
      renderMissions(data && data.success ? data.board : null);
    } catch (err) {
      console.error('Дашборд: не удалось загрузить миссии', err);
    }
  }

  // PROD-12: hardware-fit карточка. Железо статично — грузится один раз при init.
  function renderHardwareFit(fit) {
    var box = document.getElementById('hardware-fit');
    if (!box) return;
    if (!fit) { box.innerHTML = '<div class="empty">Hardware-fit недоступен</div>'; return; }
    var html = '<div>';
    if (fit.recommended && fit.recommended.model) {
      html += '<div><strong>' + esc(fit.recommended.model) + '</strong> · tier ' + esc(fit.tier) + '</div>';
    } else {
      html += '<div><strong>Рекомендации нет</strong> · tier ' + esc(fit.tier) + '</div>';
    }
    (fit.limits || []).forEach(function (line) { html += '<div>' + esc(line) + '</div>'; });
    html += '</div>';
    box.innerHTML = html;
  }
  async function loadHardwareFit() {
    try {
      var res = await fetch('/api/hardware-fit', { cache: 'no-store', headers: CLIENT_HEADERS });
      var data = await readJson(res);
      renderHardwareFit(data && data.success ? data.fit : null);
    } catch (err) {
      console.error('Дашборд: не удалось загрузить hardware-fit', err);
    }
  }

  document.addEventListener('click', async function (e) {
    var decideBtn = e.target && e.target.closest ? e.target.closest('button[data-mission-decide]') : null;
    var commentBtn = e.target && e.target.closest ? e.target.closest('button[data-mission-comment]') : null;
    if (!decideBtn && !commentBtn) return;
    var btn = decideBtn || commentBtn;
    var idx = Number(btn.getAttribute('data-mission-idx'));
    var card = lastMissions[idx];
    if (!card) return;
    btn.disabled = true;
    try {
      if (decideBtn) {
        var decision = btn.getAttribute('data-mission-decide');
        var res = await fetch('/api/missions/decide/' + encodeURIComponent(card.requestId) + '/' + encodeURIComponent(decision), { method: 'POST', cache: 'no-store', headers: CLIENT_HEADERS });
        var data = await readJson(res);
        toast(data.success ? (data.message || 'Готово') : (data.error || 'Не удалось применить решение'), data.success ? 'ok2' : 'err2');
      } else {
        var ta = document.getElementById('mission-comment-' + idx);
        var text = ta ? ta.value.trim() : '';
        if (!text) {
          toast('Комментарий пустой — впишите текст перед созданием follow-up.', 'err2');
          btn.disabled = false;
          return;
        }
        var res2 = await fetch('/api/missions/comment/' + encodeURIComponent(card.requestId), {
          method: 'POST', cache: 'no-store',
          headers: Object.assign({ 'Content-Type': 'application/json' }, CLIENT_HEADERS),
          body: JSON.stringify({ comment: text })
        });
        var data2 = await readJson(res2);
        toast(data2.success ? (data2.message || 'Follow-up создана') : (data2.error || 'Не удалось создать follow-up'), data2.success ? 'ok2' : 'err2');
      }
    } catch (err) {
      toast('Ошибка: ' + (err.message || err), 'err2');
    }
    btn.disabled = false;
    await loadMissions();
  });

  // P3-29: новогоднее оформление (снежинки и «украсить ёлку») — только по
  // явному флагу ?snow=1, чтобы не крутить 18 анимаций круглый год.
  var FESTIVE = false;
  try {
    FESTIVE = new URLSearchParams(location.search).get('snow') === '1';
  } catch (_) {}
  var EMPTY_TASKS_HTML = FESTIVE
    ? '🎄 Задач пока нет. Самое время украсить ёлку!'
    : 'Задач пока нет. Самое время создать!';

  // Устойчивая загрузка: антивирусы иногда блокируют отдельные URL
  // (например, /api/metrics) статусом 499 и картинкой вместо JSON.
  // Один сбой не должен ломать весь дашборд.
  function safeJson(url, fallback) {
    return fetch(url, { cache: 'no-store' })
      .then(readJson)
      .catch(function (err) {
        console.error('Дашборд: не удалось загрузить ' + url, err);
        return fallback;
      });
  }

  // /api/metrics может быть перехвачен антивирусом; /api/summary — тот же
  // обработчик на случай, если блокировка привязана к имени URL.
  function loadMetricsJson() {
    var primary = preferSummaryMetrics ? '/api/summary' : '/api/metrics';
    var fallback = preferSummaryMetrics ? '/api/metrics' : '/api/summary';
    return fetch(primary, { cache: 'no-store' })
      .then(readJson)
      .catch(function () {
        // Переключаемся на второй URL того же обработчика и запоминаем выбор,
        // чтобы следующие обновления не повторяли заблокированный запрос.
        preferSummaryMetrics = !preferSummaryMetrics;
        if (!metricsFallbackLogged) {
          metricsFallbackLogged = true;
          console.info('Дашборд: ' + primary + ' недоступен, использую ' + fallback);
        }
        return fetch(fallback, { cache: 'no-store' })
          .then(readJson)
          .catch(function (err) {
            // Логируем только первый сбой, чтобы не засорять консоль каждые 5 секунд.
            if (!metricsFallbackLogged) {
              metricsFallbackLogged = true;
              console.error('Дашборд: метрики недоступны', err);
            }
            return {};
          });
      });
  }

  async function loadAll() {
    try {
      var results = await Promise.all([
        safeJson('/api/tasks', null),
        loadMetricsJson(),
        safeJson('/api/models-analysis', { models: [], totals: {}, whatIf: [] }),
        safeJson('/api/workspaces', { workspaces: [] })
      ]);
      var tasks = (results[0] && results[0].tasks) || [];
      var m = results[1] || {};
      var modelsAnalysis = results[2] || { models: [], totals: {}, whatIf: [] };
      allTasks = tasks;
      allWorkspaces = (results[3] && results[3].workspaces) || [];
      renderWorkspaceTabs(allWorkspaces, allTasks);
      document.getElementById('m-total').textContent = m.total != null ? m.total : '—';
      document.getElementById('m-success').textContent = m.success != null ? m.success : '—';
      document.getElementById('m-error').textContent = m.error != null ? m.error : '—';
      document.getElementById('m-partial').textContent = m.partial != null ? m.partial : '—';
      document.getElementById('m-tasks').textContent = String(tasks.length);
      document.getElementById('m-tokens').textContent = m.tokens != null ? Number(m.tokens).toLocaleString('ru-RU') : '—';
      document.getElementById('m-cost').textContent = m.costUsd != null ? '$' + Number(m.costUsd).toFixed(2) : '—';
      renderTasks(tasks);
      void loadMatrixProgress();
      renderGraph(tasks);
      // ST-136.2: история — отдельной серверной страницей с текущими
      // сортировкой/пагинацией; 5-секундный refresh их не сбрасывает.
      void loadHistoryPage();
      renderModelsAnalysis(modelsAnalysis);
      renderAnalytics(allAnalytics);
      showServerWarn(results[0] ? null : 'Не удалось загрузить список задач — остальные блоки обновлены. Подробности в консоли (F12).');
      updated.textContent = 'Обновлено: ' + new Date().toLocaleTimeString();
    } catch (err) {
      var msg = err && err.message ? err.message : String(err);
      showServerWarn('Не удалось получить данные дашборда: ' + msg + ' Откройте консоль браузера (F12) — там тело ответа сервера.');
      rows.innerHTML = '<tr><td colspan="9" class="empty">❌ Ошибка загрузки данных: ' + esc(msg) + '</td></tr>';
    }
  }

  // P3-29: аналитика — тяжёлая агрегация SQLite, грузим реже основных блоков
  // и используем ETag/If-None-Match, чтобы не перезапрашивать неизменённые данные.
  var analyticsEtag = null;
  async function loadAnalytics() {
    try {
      var headers = { 'X-Scheduler-Client': 'dashboard' };
      if (analyticsEtag) headers['If-None-Match'] = analyticsEtag;
      var res = await fetch('/api/analytics?days=14', { cache: 'no-store', headers: headers });
      if (res.status === 304) return; // не изменилось с прошлого раза
      analyticsEtag = res.headers.get('ETag');
      allAnalytics = await readJson(res);
      if (allAnalytics && allAnalytics.totals) {
        renderAnalytics(allAnalytics);
      }
    } catch (err) {
      console.error('Аналитика недоступна:', err);
    }
  }

  // ST-129.19: экономика локальных моделей — та же тяжёлая агрегация SQLite.
  async function loadLocalEconomics() {
    try {
      var res = await fetch('/api/analytics/local-models?days=30', {
        cache: 'no-store',
        headers: { 'X-Scheduler-Client': 'dashboard' }
      });
      renderLocalEconomics(await readJson(res));
      // ST-143.5: видимость очереди/раннера — отдельный status-запрос по кнопке
      // обновления аналитики (не горячий путь запусков), fail-silent при недоступности.
      try {
        var lmRes = await fetch('/api/local-models', {
          cache: 'no-store',
          headers: { 'X-Scheduler-Client': 'dashboard' }
        });
        var lmStatus = await readJson(lmRes);
        var lmKpis = document.getElementById('lm-kpis');
        if (lmKpis && lmStatus && lmStatus.queue) {
          var lmProtected = (lmStatus.protectedModels || []).join(', ');
          lmKpis.innerHTML +=
            '<span>Очередь: активно <b>' + lmStatus.queue.active + '</b>, ожидают <b>' + lmStatus.queue.pending + '</b></span>' +
            '<span>Раннер: <b>' + ((lmStatus.runnerModels || []).length) + '</b> мод.</span>' +
            (lmProtected ? '<span>Защищены: <b>' + esc(lmProtected) + '</b></span>' : '');
        }
      } catch (lmErr) {
        console.error('Статус очереди локальных моделей недоступен:', lmErr);
      }
    } catch (err) {
      console.error('Экономика локальных моделей недоступна:', err);
    }
  }

  // PROD-4: маршрутизация и расход — только чтение, как и аналитика.
  function renderRouting(routing) {
    var kpis = document.getElementById('rs-kpis');
    var caps = document.getElementById('rs-capabilities');
    var decisions = document.getElementById('rs-decisions');
    var calibration = document.getElementById('rs-calibration');
    if (!kpis || !caps || !decisions || !calibration) return;
    if (!routing || routing.schemaVersion !== 1) {
      var unavailable = '<div class="empty">Данные маршрутизации недоступны.</div>';
      kpis.innerHTML = unavailable;
      caps.innerHTML = unavailable;
      decisions.innerHTML = unavailable;
      calibration.innerHTML = unavailable;
      return;
    }
    var settings = routing.settings || {};
    var budget = settings.exploreBudget || {};
    kpis.innerHTML =
      '<span>Конфиг: <b>' + (settings.deadlineAware ? 'deadline-aware' : 'обычный') + '</b></span>' +
      '<span>Explore: <b>' + (budget.enabled ? 'вкл' : 'выкл') + '</b>' +
        (budget.policy ? ' · ' + esc(budget.policy) : '') + '</span>' +
      '<span>Лимит explore: <b>' + esc(budget.maxRuns == null ? '—' : budget.maxRuns) + '</b></span>' +
      '<span>Abstain: <b>' + (settings.uncertaintyAbstain ? 'вкл' : 'выкл') + '</b></span>' +
      '<span>Кэш провайдера: <b>' + (settings.providerCacheMarkConfigured ? 'задан' : 'нет') + '</b></span>' +
      '<span>VRAM-проба: <b>' + (settings.vramProbe ? 'вкл' : 'выкл') + '</b></span>' +
      (routing.error ? '<span class="an-partial">Ошибка источника: ' + esc(routing.error) + '</span>' : '');

    var map = routing.capabilityMap || [];
    if (map.length === 0) {
      caps.innerHTML = '<div class="empty">Нет данных capability map — классы задач ещё не накапливались.</div>';
    } else {
      var mapRows = '';
      for (var i = 0; i < map.length; i++) {
        var c = map[i];
        mapRows += '<tr><td>' + esc(c.taskType) + '</td><td>' + esc(c.model || '—') + '</td><td>' +
          Number(c.runsTotal || 0) + '</td><td>' + Number(c.successRate || 0) + '</td><td>' +
          esc(c.target) + '</td></tr>';
      }
      caps.innerHTML = '<table><thead><tr><th>Класс</th><th>Модель</th><th>Прогонов</th><th>Успех</th><th>Цель</th></tr></thead><tbody>' +
        mapRows + '</tbody></table>';
    }

    var recent = routing.recentDecisions || [];
    if (recent.length === 0) {
      decisions.innerHTML = '<div class="empty">Решений маршрутизации пока нет — запустите задачу с гейтом.</div>';
    } else {
      var decisionRows = '';
      for (var j = 0; j < recent.length; j++) {
        var d = recent[j];
        decisionRows += '<tr><td>' + esc(d.createdAt || '—') + '</td><td>' + esc(d.taskType || '—') +
          '</td><td>' + esc(d.executor || '—') + '</td><td>' + esc(d.routeReason || '—') +
          '</td><td>' + esc(d.verdict || '—') + '</td><td>' + esc(d.costUsd == null ? 'неизвестно' : '$' + d.costUsd) +
          '</td></tr>';
      }
      decisions.innerHTML = '<table><thead><tr><th>Время</th><th>Класс</th><th>Исполнитель</th><th>Причина</th><th>Вердикт</th><th>Цена</th></tr></thead><tbody>' +
        decisionRows + '</tbody></table>';
    }

    var proposal = routing.weeklyCalibration;
    if (!proposal || routing.empty.calibration) {
      calibration.innerHTML = '<div class="empty">Недостаточно данных для недельной калибровки — предложений нет.</div>';
    } else {
      var rec = proposal.recommendation || {};
      calibration.innerHTML =
        '<div>Образцов: <b>' + Number(proposal.sampleCount || 0) + '</b>, применимых: <b>' +
          Number(proposal.applicableSamples || 0) + '</b></div>' +
        '<div>Порог: <b>' + esc(rec.recommendedThreshold == null ? '—' : rec.recommendedThreshold) +
          '</b> · Explore: <b>' + esc(rec.recommendedExploreShare == null ? '—' : rec.recommendedExploreShare) + '</b></div>' +
        '<div>Уверенность: <b>' + esc(rec.confidence || 'insufficient-data') + '</b> · недельных строк: <b>' +
          Number((proposal.weekly || []).length) + '</b></div>' +
        '<div class="an-partial">Предложение не применено; требуется политика владельца.</div>' +
        (proposal.caveats && proposal.caveats.length
          ? '<div class="empty">' + esc(proposal.caveats.join('; ')) + '</div>' : '');
    }
  }

  function renderSpend(spend) {
    var box = document.getElementById('rs-spend');
    if (!box) return;
    if (!spend || spend.schemaVersion !== 1) {
      box.innerHTML = '<div class="empty">Данные о расходе недоступны.</div>';
      return;
    }
    var s = spend.summary || {};
    var e = spend.evaluation || {};
    var cfg = spend.config || {};
    var capWeek = cfg.weeklyUsdCap == null ? 'не задан' : '$' + cfg.weeklyUsdCap;
    var capMonth = cfg.monthlyUsdCap == null ? 'не задан' : '$' + cfg.monthlyUsdCap;
    if (spend.empty) {
      box.innerHTML = '<div class="empty">Облачных строк за 7/30 дней нет — расход не накоплен.</div>' +
        '<div>Лимиты: неделя <b>' + esc(capWeek) + '</b>, месяц <b>' + esc(capMonth) + '</b>.</div>';
      return;
    }
    var alerts = [];
    if (e.alert80) alerts.push('80% лимита');
    if (e.alert100) alerts.push('100% лимита');
    if (e.alertUnknown) alerts.push('много строк без цены');
    var unknownRows = spend.unknownCostRows || [];
    box.innerHTML =
      '<div>7 дней: <b>' + money(s.spentWeekUsd || 0) + '</b> / ' + esc(capWeek) +
        ' (известно ' + Number(s.knownWeek || 0) + ', без цены <b>' + Number(s.unknownWeek || 0) + '</b>)</div>' +
      '<div>30 дней: <b>' + money(s.spentMonthUsd || 0) + '</b> / ' + esc(capMonth) +
        ' (известно ' + Number(s.knownMonth || 0) + ', без цены <b>' + Number(s.unknownMonth || 0) + '</b>)</div>' +
      '<div>Облачная нога: <b>' + (e.holdCloud ? 'удержана' : 'разрешена') + '</b>' +
        (e.holdUnknown ? ' (причина: неизвестная стоимость)' : '') + '</div>' +
      (alerts.length ? '<div class="an-partial">Сигналы: ' + esc(alerts.join(', ')) + '</div>' : '') +
      (unknownRows.length
        ? '<div class="empty">Строки без известной цены (не ноль): ' + unknownRows.length +
          ' · ' + esc(unknownRows[0].routeReason || 'причина не записана') + '</div>'
        : '') +
      (spend.error ? '<div class="empty">Ошибка источника: ' + esc(spend.error) + '</div>' : '');
  }

  function renderScopedBudgets(report) {
    var box = document.getElementById('rs-scoped-budgets');
    if (!box) return;
    if (!report || report.schemaVersion !== 1) {
      box.innerHTML = '<div class="empty">Scoped-бюджеты недоступны.</div>';
      return;
    }
    var checks = report.scopedChecks || [];
    if (!checks.length) {
      box.innerHTML = '<div class="empty">Scoped-лимитов не задано (глобальный cap выше — в «Расход облака»).</div>';
      return;
    }
    box.innerHTML = checks.map(function (c) {
      var flags = [];
      if (c.alert100 || c.hold) flags.push('100%/hld');
      else if (c.alert80) flags.push('80%');
      if (c.holdUnknown) flags.push('unknown-cost hold');
      if (c.unverifiable) flags.push('непроверяемо (строки без цены: ' + Number(c.unknownCount || 0) + ')');
      return '<div>' + esc(c.scope) + ' <b>' + esc(c.key) + '</b>: ' +
        money(c.spentUsd || 0) + ' / $' + esc(String(c.usdCap)) +
        ' · окно ' + Number(c.windowDays || 0) + ' дн.' +
        (c.reason ? ' · ' + esc(c.reason) : '') +
        (flags.length ? ' · <span class="an-partial">' + esc(flags.join(', ')) + '</span>' : '') + '</div>';
    }).join('');
  }

  function renderProviderHealth(report) {
    var box = document.getElementById('rs-provider-health');
    if (!box) return;
    if (!report || report.schemaVersion !== 1) {
      box.innerHTML = '<div class="empty">Provider health недоступен.</div>';
      return;
    }
    var providers = report.providers || [];
    if (!providers.length) {
      box.innerHTML = '<div class="empty">Провайдеров в ledger/cooldown нет.</div>';
      return;
    }
    box.innerHTML = providers.map(function (p) {
      return '<div><b>' + esc(p.providerId) + '</b>: ' + esc(p.status) +
        ' · ошибок подряд: ' + Number(p.consecutiveErrors || 0) +
        (p.cooldownUntil ? ' · до ' + esc(p.cooldownUntil) : '') +
        (p.lastError ? ' · последняя ошибка: ' + esc(p.lastError) : '') + '</div>';
    }).join('');
  }

  function renderWatchdog(report) {
    var box = document.getElementById('rs-watchdog');
    if (!box) return;
    if (!report || report.schemaVersion !== 1 || !report.available) {
      box.innerHTML = '<div class="empty">Watchdog недоступен.</div>';
      return;
    }
    if (!report.enabled) {
      box.innerHTML = '<div class="empty">Watchdog выключен (наблюдаемых задач нет).</div>';
      return;
    }
    var watchers = report.watchers || [];
    box.innerHTML = '<div>Состояние: <b>' + (report.healthy ? 'здорово' : 'ТРЕВОГА') + '</b> · ' +
      'heartbeat ' + Number(report.config.heartbeatTimeoutMinutes || 0) + ' мин · окно ' +
      Number(report.config.zeroItemsWindowMinutes || 0) + ' мин · минимум ' +
      Number(report.config.minProcessedItems || 0) + ' элементов</div>' +
      watchers.map(function (w) {
        return '<div><b>' + esc(w.key) + '</b>: ' + (w.healthy ? 'жив' : '<span class="an-partial">алерт</span>') +
          ' · heartbeat ' + (w.secondsSinceBeat === null ? 'никогда' : Number(w.secondsSinceBeat) + ' с назад') +
          ' · обработано ' + Number(w.processedCount || 0) + '/' + Number(w.minProcessedItems || 0) +
          (w.primaryReason ? ' · ' + esc(w.primaryReason) : '') + '</div>';
      }).join('');
  }

  function renderEstimate(report) {
    var box = document.getElementById('rs-estimate');
    if (!box) return;
    var est = report && report.estimate;
    if (!est) {
      box.innerHTML = '<div class="empty">Оценка недоступна.</div>';
      return;
    }
    var d = est.denominator || {};
    var iv = est.intervalUsd;
    var interval = iv
      ? 'интервал $' + esc(String(iv.min)) + '…$' + esc(String(iv.max)) +
        ' (p25 $' + esc(String(iv.p25)) + ', медиана $' + esc(String(iv.median)) +
        ', p75 $' + esc(String(iv.p75)) + ', среднее $' + esc(String(iv.mean)) + ')'
      : 'интервала нет';
    box.innerHTML = '<div>Статус: <b>' + esc(est.status) + '</b> · уверенность ' + esc(est.confidence || 'none') +
      ' · окно ' + Number(est.windowDays || 0) + ' дн.</div>' +
      '<div>' + interval + '</div>' +
      '<div class="empty">Знаменатель: cloud-строк ' + Number(d.cloudRowsInWindow || 0) +
      ', с известной ценой ' + Number(d.knownCostRows || 0) +
      ', без цены ' + Number(d.unknownCostRows || 0) +
      ', выборка ' + Number(d.sampleCount || 0) +
      ', различных задач (promptHash) ' + Number(d.distinctTasks || 0) + '. Оценка — не факт.</div>';
  }

  async function loadProviderBudgetEstimate() {
    var taskEl = document.getElementById('rs-est-task');
    var classEl = document.getElementById('rs-est-class');
    var wsEl = document.getElementById('rs-est-workspace');
    var params = new URLSearchParams();
    if (taskEl && taskEl.value.trim()) params.set('task', taskEl.value.trim());
    if (classEl && classEl.value.trim()) params.set('taskClass', classEl.value.trim());
    if (wsEl && wsEl.value.trim()) params.set('workspace', wsEl.value.trim());
    try {
      var res = await fetch('/api/provider-budgets?' + params.toString(), {
        cache: 'no-store', headers: { 'X-Scheduler-Client': 'dashboard' }
      });
      var report = await readJson(res);
      renderEstimate(report);
      renderScopedBudgets(report);
      renderProviderHealth(report);
    } catch (err) {
      console.error('Оценка PROD-13 недоступна:', err);
      renderEstimate(null);
    }
  }

  async function loadRoutingSpend() {
    try {
      var routingRes = await fetch('/api/routing', {
        cache: 'no-store',
        headers: { 'X-Scheduler-Client': 'dashboard' }
      });
      renderRouting(await readJson(routingRes));
    } catch (err) {
      console.error('Маршрутизация недоступна:', err);
      renderRouting(null);
    }
    try {
      var spendRes = await fetch('/api/spend', {
        cache: 'no-store',
        headers: { 'X-Scheduler-Client': 'dashboard' }
      });
      renderSpend(await readJson(spendRes));
    } catch (err) {
      console.error('Расход недоступен:', err);
      renderSpend(null);
    }
    try {
      var budgetsRes = await fetch('/api/provider-budgets', {
        cache: 'no-store',
        headers: { 'X-Scheduler-Client': 'dashboard' }
      });
      var budgetsReport = await readJson(budgetsRes);
      renderScopedBudgets(budgetsReport);
      renderProviderHealth(budgetsReport);
    } catch (err) {
      console.error('PROD-13 бюджеты недоступны:', err);
      renderScopedBudgets(null);
      renderProviderHealth(null);
    }
    try {
      var watchdogRes = await fetch('/api/watchdog', {
        cache: 'no-store',
        headers: { 'X-Scheduler-Client': 'dashboard' }
      });
      renderWatchdog(await readJson(watchdogRes));
    } catch (err) {
      console.error('PROD-23 watchdog недоступен:', err);
      renderWatchdog(null);
    }
  }

  function renderInspector(report) {
    var box = document.getElementById('ri-result');
    if (!box) return;
    if (!report || !report.available) {
      box.innerHTML = '<div class="empty">Данных нет: ' + esc((report && report.error) || 'запуск или тип задачи не найден') + '</div>';
      return;
    }
    var meta = report.kind === 'run'
      ? 'Запуск ' + esc(report.runId) + ' · ' + esc(report.taskName || 'н/д') + ' · ' + esc(report.status) +
        ' · исход: ' + esc(report.outcome.summary)
      : 'Тип ' + esc(report.taskType) + ' · порог local≥' + esc(String(report.thresholds.localSuccess)) +
        ' · cloud≤' + esc(String(report.thresholds.cloudFailure)) + ' · решение: ' +
        esc(report.thresholds.decision) + ' (' + esc(report.thresholds.reason) + ')';
    var routes = (report.routing || []).map(function (r) {
      var reason = r.routingReason || r.reason || 'без причины';
      var threshold = r.decision
        ? ' · successRate=' + esc(String(r.decision.effectiveSuccessRate)) + ' runs=' + esc(String(r.decision.runsTotal))
        : '';
      return '<li>' + esc(r.stepName || 'run') + ': ' + esc(r.target || 'н/д') + ' / ' +
        esc(r.executor || 'н/д') + ' — ' + esc(reason) + threshold + '</li>';
    }).join('');
    var gates = (report.gates || []).map(function (g) {
      return '<li>' + esc(g.stepName || 'н/д') + ': ' + esc(g.verdict || 'н/д') +
        ' · ' + esc(String(g.tokens === null ? 'н/д' : g.tokens)) + ' токенов · $' +
        esc(String(g.costUsd === null ? 'н/д' : g.costUsd)) + ' · ' +
        esc(g.routeReason || 'причина не записана') + '</li>';
    }).join('');
    var cap = report.cap
      ? '<div>Лимиты: неделя $' + esc(String(report.cap.spentWeekUsd)) + '/' +
        esc(String(report.cap.weeklyCap === null ? 'не задан' : report.cap.weeklyCap)) +
        ' · alert80=' + esc(String(report.cap.alert80)) + ' · alert100=' + esc(String(report.cap.alert100)) +
        ' · удержание=' + esc(String(report.cap.holdCloud)) +
        ' · строк с неизвестной ценой=' + esc(String(report.cap.unknownWeek + report.cap.unknownMonth)) + '</div>'
      : '<div class="empty">Лимиты недоступны.</div>';
    box.innerHTML = '<div>' + meta + '</div>' +
      (routes ? '<h3>Маршрут</h3><ul>' + routes + '</ul>' : '<div class="empty">Следа маршрута нет — причина не записана.</div>') +
      (gates ? '<h3>Гейты и эскалация</h3><ul>' + gates + '</ul>' : '') +
      '<div>Стоимость: ' + esc(String(report.cost.tokens)) + ' токенов · $' + esc(String(report.cost.costUsd)) +
      ' · неизвестных строк: ' + esc(String(report.cost.unknownRows)) + '</div>' + cap +
      (report.capability ? '<div>Capability: ' + esc(report.capability.taskType) + ' → ' +
        esc(report.capability.target) + ' · ' + esc(report.capability.evidence) + '</div>' : '') +
      (report.notes || []).map(function (n) { return '<div class="empty">' + esc(n) + '</div>'; }).join('');
  }

  async function loadRunInspection(runId) {
    var box = document.getElementById('ri-result');
    if (!box) return;
    box.innerHTML = '<div class="empty">Загрузка…</div>';
    try {
      var res = await fetch('/api/run?runId=' + encodeURIComponent(runId), {
        cache: 'no-store', headers: { 'X-Scheduler-Client': 'dashboard' }
      });
      renderInspector(await readJson(res));
    } catch (err) {
      console.error('Инспектор запуска недоступен:', err);
      renderInspector(null);
    }
  }

  async function loadRouteExplanation(taskType) {
    var box = document.getElementById('ri-result');
    if (!box) return;
    box.innerHTML = '<div class="empty">Загрузка…</div>';
    try {
      var res = await fetch('/api/route?taskType=' + encodeURIComponent(taskType), {
        cache: 'no-store', headers: { 'X-Scheduler-Client': 'dashboard' }
      });
      renderInspector(await readJson(res));
    } catch (err) {
      console.error('Инспектор маршрута недоступен:', err);
      renderInspector(null);
    }
  }

  document.addEventListener('click', function (e) {
    if (e.target && e.target.id === 'ri-run-btn') {
      var input = document.getElementById('ri-run-id');
      var id = input ? input.value.trim() : '';
      if (id) loadRunInspection(id);
    }
    if (e.target && e.target.id === 'ri-route-btn') {
      var typeInput = document.getElementById('ri-task-type');
      var type = typeInput ? typeInput.value.trim() : '';
      if (type) loadRouteExplanation(type);
    }
    if (e.target && e.target.id === 'rs-estimate-btn') {
      loadProviderBudgetEstimate();
    }
    var matrixBtn = e.target && e.target.closest ? e.target.closest('button[data-matrix]') : null;
    if (!matrixBtn) return;
    var matrixName = matrixBtn.getAttribute('data-matrix') || '';
    var matrixKey = matrixName.toLowerCase();
    if (expandedMatrixParents[matrixKey]) delete expandedMatrixParents[matrixKey];
    else expandedMatrixParents[matrixKey] = true;
    renderTasks(allTasks);
  });

  document.addEventListener('click', function (e) {
    var tab = e.target && e.target.closest ? e.target.closest('button[data-ws]') : null;
    if (!tab) return;
    activeWorkspace = tab.getAttribute('data-ws') || 'all';
    renderWorkspaceTabs(allWorkspaces, allTasks);
    renderTasks(allTasks);
  });

  document.addEventListener('click', async function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('button[data-act]') : null;
    if (!btn) return;
    var act = btn.getAttribute('data-act');
    var name = btn.getAttribute('data-name');

    // Спринт 16: чистка осиротевших клонов (кнопка в шапке, без имени задачи).
    if (act === 'cleanup-orphans') {
      btn.disabled = true;
      try {
        var cleanRes = await fetch('/api/matrix-cleanup', { method: 'POST', cache: 'no-store', headers: CLIENT_HEADERS });
        var cleanData = await readJson(cleanRes);
        toast(cleanData.success ? (cleanData.message || 'Готово') : (cleanData.error || 'Ошибка очистки'), cleanData.success ? 'ok2' : 'err2');
      } catch (err) {
        toast('Ошибка: ' + (err.message || err), 'err2');
      }
      btn.disabled = false;
      await loadAll();
      return;
    }

    // ST-136.2: пагинация истории на сервере.
    if (act === 'history-prev') {
      if (historyPage > 1) historyPage -= 1;
      await loadHistoryPage();
      return;
    }
    if (act === 'history-next') {
      historyPage += 1;
      await loadHistoryPage();
      return;
    }

    if (!name) return;
    if (act === 'simulate') {
      await showDryRun(name);
      return;
    }

    var task = null;
    for (var ti = 0; ti < (allTasks || []).length; ti++) {
      if (allTasks[ti].name === name) { task = allTasks[ti]; break; }
    }

    btn.disabled = true;
    try {
      var url = act === 'run' ? '/api/run/' + encodeURIComponent(name)
        : act === 'cancel' ? '/api/cancel-matrix/' + encodeURIComponent(name)
        : '/api/delete/' + encodeURIComponent(name);
      if (act === 'del') {
        var msg = task && task.isMatrixParent
          ? 'Удалить матрицу "' + name + '" вместе со всеми клонами и агрегатором?'
          : 'Удалить задачу "' + name + '"?';
        if (!window.confirm(msg)) {
          btn.disabled = false;
          return;
        }
      }
      if (act === 'cancel' && !window.confirm('Отменить выполняющиеся клоны матрицы "' + name + '"?')) {
        btn.disabled = false;
        return;
      }
      var res = await fetch(url, { method: 'POST', cache: 'no-store', headers: CLIENT_HEADERS });
      var data = await readJson(res);
      if (data.success) {
        toast(data.message || 'Готово', 'ok2');
      } else {
        toast(data.error || 'Не удалось выполнить действие', 'err2');
      }
    } catch (err) {
      toast('Ошибка: ' + (err.message || err), 'err2');
    }
    btn.disabled = false;
    await loadAll();
  });

  // ST-136.2: сортировка колонок истории. Повторный клик меняет направление,
  // новый столбец получает естественное направление (текст — asc, числа/время — desc).
  document.addEventListener('click', async function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('button[data-hsort]') : null;
    if (!btn) return;
    var field = btn.getAttribute('data-hsort') || '';
    if (!field) return;
    if (field === historySort) {
      historyOrder = historyOrder === 'asc' ? 'desc' : 'asc';
    } else {
      historySort = field;
      historyOrder = field === 'taskName' || field === 'status' || field === 'model' ? 'asc' : 'desc';
    }
    historyPage = 1;
    await loadHistoryPage();
  });

  // ST-136.2: заголовки таблицы задач — те же правила направления, что у истории.
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('button[data-tsort]') : null;
    if (!btn) return;
    var field = btn.getAttribute('data-tsort') || '';
    if (!field) return;
    if (field === taskSortField) {
      taskSortOrder = taskSortOrder === 'asc' ? 'desc' : 'asc';
    } else {
      taskSortField = field;
      taskSortOrder = field === 'priority' ? 'desc' : 'asc';
    }
    renderTasks(allTasks);
  });

  // ===== Dry-Run модалка (Спринт 14) =====
  function ensureDryModal() {
    var existing = document.getElementById('dry-modal');
    if (existing) return existing;
    var overlay = document.createElement('div');
    overlay.id = 'dry-modal';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;z-index:1000;padding:24px;';
    overlay.innerHTML = '<div class="card" style="max-width:820px;width:100%;max-height:85vh;overflow:auto;position:relative">' +
      '<button id="dry-close" style="position:absolute;top:8px;right:8px">✕</button>' +
      '<h3 style="margin-top:4px">🧪 Dry-Run: <span id="dry-title"></span></h3>' +
      '<div id="dry-body"></div>' +
      '</div>';
    document.body.appendChild(overlay);
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay || (e.target && e.target.id === 'dry-close')) overlay.remove();
    });
    return overlay;
  }

  async function showDryRun(name) {
    var overlay = ensureDryModal();
    var body = document.getElementById('dry-body');
    var title = document.getElementById('dry-title');
    if (title) title.textContent = name;
    if (body) body.innerHTML = '<div class="empty">Симуляция…</div>';
    try {
      var res = await fetch('/api/dry-run/' + encodeURIComponent(name), { cache: 'no-store' });
      var report = await readJson(res);
      if (!report.success) {
        if (body) body.innerHTML = '<div class="warn">❌ ' + esc(report.error || 'Симуляция не удалась') + '</div>';
        return;
      }
      var html = '';
      if (report.warnings && report.warnings.length) {
        html += '<div class="warn" style="margin-bottom:8px">⚠ Предупреждения:<br>' + report.warnings.map(function (w) { return '· ' + esc(w); }).join('<br>') + '</div>';
      }
      html += '<table class="wi-table"><thead><tr><th scope="col">#</th><th scope="col">Задача</th><th scope="col">Триггер</th><th scope="col">Workspace</th><th scope="col">cwd</th><th scope="col">Команда</th><th scope="col">Оценка</th></tr></thead><tbody>';
      for (var i = 0; i < report.tasks.length; i++) {
        var t = report.tasks[i];
        var est = '—';
        if (t.estimatedDurationSec != null || t.estimatedTokens != null) {
          est = (t.estimatedDurationSec != null ? t.estimatedDurationSec + ' с' : '') +
            (t.estimatedTokens != null ? ' · ' + t.estimatedTokens + ' ток.' : '') +
            (t.estimatedCostUsd != null ? ' · ' + money(t.estimatedCostUsd) : '');
        }
        var ws = t.workspace ? '📦 ' + esc(t.workspace.name) : '—';
        var matrixParent = t.matrixParent ? '<div class="matrix-badge">↳ matrix ' + esc(t.matrixParent) + '</div>' : '';
        var lock = t.roleScoped ? '<span class="hist-hook" title="allowed=' + esc((t.roleScoped.allowed || []).join(',')) + '; denied=' + esc((t.roleScoped.denied || []).join(',')) + '">🔒</span>' : '';
        html += '<tr><td>' + (i + 1) + '</td>' +
          '<td><b>' + esc(t.name) + '</b> ' + lock + matrixParent + '</td>' +
          '<td>' + esc(t.trigger) + '</td>' +
          '<td>' + ws + '</td>' +
          '<td class="metrics">' + esc(t.cwd || '(папка проекта)') + '</td>' +
          '<td class="metrics" style="max-width:260px;overflow-wrap:anywhere">' + esc(t.command) + '</td>' +
          '<td class="metrics">' + est + '</td></tr>';
      }
      html += '</tbody></table>';
      var totals = report.totals || {};
      if (totals.estimatedDurationSec != null || totals.estimatedTokens != null) {
        html += '<div class="metrics" style="margin-top:8px">Σ Оценка конвейера: ' +
          (totals.estimatedDurationSec != null ? totals.estimatedDurationSec + ' с · ' : '') +
          (totals.estimatedTokens != null ? totals.estimatedTokens + ' токенов · ' : '') +
          (totals.estimatedCostUsd != null ? '~' + money(totals.estimatedCostUsd) : '') + '</div>';
      }
      if (body) body.innerHTML = html;
    } catch (err) {
      if (body) body.innerHTML = '<div class="warn">Ошибка: ' + esc(err.message || err) + '</div>';
    }
  }

  var serverUrl = document.getElementById('server-url');
  if (serverUrl) serverUrl.textContent = location.origin;

  loadAll();
  setInterval(loadAll, 5000);
  // PROD-9: миссии грузятся отдельно от loadAll, чтобы 5-секундный refresh
  // не затирал комментарий ревьюера; обновление — раз в минуту (с гардом в loadMissions).
  loadMissions();
  setInterval(loadMissions, ANALYTICS_INTERVAL_MS);
  // PROD-12: hardware-fit статичен — одна загрузка при старте страницы.
  loadHardwareFit();
  // IM-6: прогресс матрицы обновляется чаще, чем общий список задач.
  setInterval(loadMatrixProgress, 2000);
  loadAnalytics();
  setInterval(loadAnalytics, ANALYTICS_INTERVAL_MS);
  loadLocalEconomics();
  setInterval(loadLocalEconomics, ANALYTICS_INTERVAL_MS);
  loadRoutingSpend();
  setInterval(loadRoutingSpend, ANALYTICS_INTERVAL_MS);
})();
</script>

<script nonce="${nonce}">
(function () {
  var flakes = ['❄', '❅', '❆'];
  for (var i = 0; i < 18; i++) {
    var s = document.createElement('span');
    s.className = 'snow';
    s.textContent = flakes[i % flakes.length];
    s.style.left = (Math.random() * 100) + 'vw';
    s.style.fontSize = (10 + Math.random() * 16) + 'px';
    s.style.animationDuration = (7 + Math.random() * 9) + 's';
    s.style.animationDelay = (-Math.random() * 12) + 's';
    document.body.appendChild(s);
  }
})();
</script>
</body>
</html>`;
  // Язык интерфейса: русский остаётся как есть, остальные локали получают
  // переведённую разметку (см. src/dashboard-i18n.ts).
  return localizeDashboardHtml(html, getLocale());
}
