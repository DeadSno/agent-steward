/**
 * Политика прав фоновых задач (Спринт 32 / релиз 1.6).
 *
 * OpenCode запускается с `--auto`, поэтому единственный барьер между
 * автономной задачей и файловой системой/шеллом — сгенерированный
 * OPENCODE_CONFIG_CONTENT. Здесь находится единый источник истины для
 * PowerShell- и bash-обёрток, чтобы они не расходились в трактовке
 * allowedTools/deniedTools.
 *
 * Важно: это политика на момент СОЗДАНИЯ/ОБНОВЛЕНИЯ задачи. Отдельный
 * процесс обёртки не имеет доступа к SQLite, поэтому аудит фиксирует
 * сгенерированную политику, а не попытки вызова инструментов.
 */
import { isAbsolute, resolve } from "node:path";
import { detectCompetingWriteClaims, type WriteClaimConflict, type WriteClaimInput } from "./worktree.js";

/** Действия OpenCode v2, которые понимает permissions. */
export const PERMISSION_ACTIONS = [
  "read",
  "edit",
  "glob",
  "grep",
  "shell",
  "execute",
  "subagent",
  "skill",
  "question",
  "webfetch",
  "websearch",
] as const;

export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

/** Имена инструментов, которые OpenCode отображает на действия. */
export const ACTION_ALIASES: Record<PermissionAction, readonly string[]> = {
  read: ["read"],
  edit: ["write", "edit", "apply_patch", "remove"],
  glob: ["glob"],
  grep: ["grep"],
  shell: ["bash", "shell"],
  // CR-32: `execute` — нативное действие хоста (ресурс `*`): без правила хост
  // трактует его как ask, а `--auto` одобряет. CR-31 alias execute→shell этого
  // не закрывал; deny execute теперь эмитит собственное правило + policy.
  execute: ["execute"],
  subagent: ["subagent"],
  skill: ["skill"],
  question: ["question"],
  webfetch: ["webfetch"],
  websearch: ["websearch"],
};

export const PERMISSION_POLICIES = ["hybrid", "secure", "legacy"] as const;
export type PermissionPolicy = (typeof PERMISSION_POLICIES)[number];
export const DEFAULT_PERMISSION_POLICY: PermissionPolicy = "hybrid";

/* ─── ARCH-2.1 / ARCH-2.2: класс риска и компиляция политики ─────────────── */

/** Класс риска запуска: R0 — минимальный scope, R3 — максимальный. */
export const RISK_CLASSES = ["R0", "R1", "R2", "R3"] as const;
export type RiskClass = (typeof RISK_CLASSES)[number];
export const DEFAULT_RISK_CLASS: RiskClass = "R2";

const READ_ONLY_TOOLS = ["read", "glob", "grep", "skill"] as const;
const EDIT_TOOLS = ["write", "edit", "apply_patch", "remove"] as const;
const SHELL_TOOLS = ["bash", "shell"] as const;
const NETWORK_TOOLS = ["webfetch", "websearch"] as const;
const SUBAGENT_TOOLS = ["subagent"] as const;
const QUESTION_TOOLS = ["question"] as const;

export function isRiskClass(value: unknown): value is RiskClass {
  return typeof value === "string" && (RISK_CLASSES as readonly string[]).includes(value);
}

/** Приводит произвольное значение к известному классу (для аудита/старых данных). */
export function normalizeRiskClass(value: unknown, fallback: RiskClass = DEFAULT_RISK_CLASS): RiskClass {
  return isRiskClass(value) ? value : fallback;
}

/* ─── ARCH-7.1: классы риска, требующие ручного одобрения ─────────────────── */

/**
 * ARCH-7.1 (связь с A-1, docs/ROADMAP.md §3): externally-visible риск.
 * R0/R1 — read-only/сетевой scope и проходят без одобрения;
 * R2 (edit/subagent) и R3 (shell/legacy) — только после approve.
 */
export const APPROVAL_REQUIRED_RISK_CLASSES: readonly RiskClass[] = ["R2", "R3"];

/** ARCH-7.1: единая проверка «нужен ли ручной approve» для execution loop. */
export function requiresApproval(riskClass: unknown): boolean {
  return isRiskClass(riskClass) && APPROVAL_REQUIRED_RISK_CLASSES.includes(riskClass);
}

/** Ограничения, которые компилятор связывает с классом риска. */
export interface PolicyLimits {
  /** Максимум шагов плана (совпадает с дефолтом планировщика для R2). */
  maxSteps: number;
  /** Таймаут Quality Gate по умолчанию, с. */
  gateTimeoutSeconds: number;
  /** Максимум попыток шага. */
  maxRetries: number;
  /** Требуется ли Quality Gate для этого класса. */
  requireGate: boolean;
}

/** Базовый (без явных переопределений) контракт класса риска. */
export interface RiskBaseline {
  policy: PermissionPolicy;
  allowedTools: string[];
  deniedTools: string[];
  limits: PolicyLimits;
}

/**
 * Таблица соответствия класс → политика + явные списки инструментов + лимиты.
 * Единственный источник истины для компилятора; без внешних движков политик
 * (OPA/Rego/Cedar отклонены в docs/PIPELINE.md §10).
 */
export const RISK_POLICY_BASELINE: Record<RiskClass, RiskBaseline> = {
  R0: {
    policy: "secure",
    allowedTools: [...READ_ONLY_TOOLS],
    deniedTools: [...EDIT_TOOLS, ...SHELL_TOOLS, ...SUBAGENT_TOOLS, ...QUESTION_TOOLS, ...NETWORK_TOOLS],
    limits: { maxSteps: 4, gateTimeoutSeconds: 120, maxRetries: 0, requireGate: false },
  },
  R1: {
    policy: "secure",
    allowedTools: [...READ_ONLY_TOOLS, ...NETWORK_TOOLS],
    deniedTools: [...EDIT_TOOLS, ...SHELL_TOOLS, ...SUBAGENT_TOOLS, ...QUESTION_TOOLS],
    limits: { maxSteps: 8, gateTimeoutSeconds: 180, maxRetries: 1, requireGate: false },
  },
  R2: {
    policy: "hybrid",
    allowedTools: [...READ_ONLY_TOOLS, "write", ...SUBAGENT_TOOLS, ...NETWORK_TOOLS],
    deniedTools: [...SHELL_TOOLS, ...QUESTION_TOOLS],
    limits: { maxSteps: 12, gateTimeoutSeconds: 300, maxRetries: 2, requireGate: true },
  },
  R3: {
    policy: "legacy",
    allowedTools: [
      ...READ_ONLY_TOOLS,
      ...EDIT_TOOLS,
      ...SHELL_TOOLS,
      "execute",
      ...SUBAGENT_TOOLS,
      ...QUESTION_TOOLS,
      ...NETWORK_TOOLS,
    ],
    deniedTools: [],
    limits: { maxSteps: 12, gateTimeoutSeconds: 600, maxRetries: 3, requireGate: true },
  },
};

/** Что известно о scope миссии на момент классификации. */
export interface RiskClassificationInput {
  /** Quality Gate (исполняемая команда) — часть scope миссии. */
  gate?: string | null;
  allowedTools?: readonly string[] | null;
  deniedTools?: readonly string[] | null;
  policy?: unknown;
  legacyShell?: boolean;
}

/**
 * ARCH-2.1: детерминированная классификация по фактически доступным
 * инструментам (учитывает политику и явные списки) и наличию гейта.
 * Гейт исполняет команду: он поднимает минимальный read-only класс R0 до R1,
 * но не снижает классы с уже расширенным tool scope.
 */
export function classifyRiskClass(input: RiskClassificationInput = {}): RiskClass {
  const effective = resolvePermissions({
    policy: normalizePolicy(input.policy),
    legacyShell: input.legacyShell === true,
    allowedTools: input.allowedTools,
    deniedTools: input.deniedTools,
  });
  const allows = (action: PermissionAction): boolean =>
    effective.permissions.some((entry) => entry.action === action && entry.effect === "allow");

  let klass: RiskClass;
  if (allows("shell")) klass = "R3";
  else if (allows("edit") || allows("subagent")) klass = "R2";
  else if (allows("webfetch") || allows("websearch")) klass = "R1";
  else klass = "R0";

  return klass === "R0" && input.gate ? "R1" : klass;
}

/** Вход компилятора: класс риска плюс необязательные явные переопределения. */
export interface CompilePermissionInput {
  riskClass?: unknown;
  policy?: unknown;
  allowedTools?: readonly string[] | null;
  deniedTools?: readonly string[] | null;
  /** ARCH-6.1: whitelist хостов/API в scoped-конфиге; отсутствие = fail-open. */
  egress?: unknown;
  /** SC-1.2: write-scope задачи; отсутствие = запись только в baseDir. */
  writeScope?: unknown;
  /** SC-1.2: базовый каталог задачи/worktree для относительных путей scope. */
  baseDir?: string;
}

/** Результат компиляции: то, что уходит в RunContext и обёртку. */
export interface CompiledPermissionPolicy extends RiskBaseline {
  riskClass: RiskClass;
  /** ARCH-6.1: нормализованная egress-политика или null (старое поведение). */
  egress: EgressPolicy | null;
  /** SC-1.2: нормализованный write-scope (deny по умолчанию). */
  writeScope: WriteScopePolicy;
}

/**
 * ARCH-2.2: детерминированный компилятор риск-класс → PermissionPolicy.
 * Приоритет: явный denylist > явный allowlist > базовая таблица риск-класса;
 * явная политика заменяет политику класса, но не расширяет список инструментов.
 */
export function compilePermissionPolicy(input: CompilePermissionInput = {}): CompiledPermissionPolicy {
  const riskClass = normalizeRiskClass(input.riskClass);
  const baseline = RISK_POLICY_BASELINE[riskClass];
  const policy = input.policy == null ? baseline.policy : normalizePolicy(input.policy, baseline.policy);

  const explicitAllowed =
    input.allowedTools && input.allowedTools.length > 0 ? normalizeToolList(input.allowedTools) : null;
  const explicitDenied =
    input.deniedTools && input.deniedTools.length > 0 ? normalizeToolList(input.deniedTools) : null;
  // При явном allowlist базовый denylist не применяется: он конфликтовал бы с
  // алиасами того же действия (например, bash/shell). Явный denylist всегда выигрывает.
  const deniedTools = explicitDenied ?? (explicitAllowed ? [] : [...baseline.deniedTools]);
  const deniedSet = new Set(explicitDenied ?? []);
  const allowedTools = (explicitAllowed ?? baseline.allowedTools).filter((tool) => !deniedSet.has(tool));

  return {
    riskClass,
    policy,
    allowedTools,
    deniedTools,
    limits: { ...baseline.limits },
    egress: normalizeEgressPolicy(input.egress),
    writeScope: normalizeWriteScopePolicy(input.writeScope, input.baseDir),
  };
}

/* ─── ARCH-6.1: egress-политика (whitelist хостов/API) ────────────────────── */

/**
 * Egress-политика scoped-конфига шага. Разрешено ровно то, что перечислено;
 * политика не задана (`null`) — подсистема необязательна и работает fail-open
 * (поведение 1.5.x/1.6 без ограничений).
 */
export interface EgressPolicy {
  /**
   * Разрешённые хосты. Точное имя (`api.github.com`), запись с ведущей точкой
   * (`.github.com` — сам домен и все поддомены) или с префиксом `*.`.
   */
  allowedHosts: string[];
  /** Разрешённые URL-префиксы API, например `https://api.github.com/repos/`. */
  allowedApis: string[];
}

/** Причина решения egress-политики — пишется в аудит и отчёт. */
export type EgressDecisionReason =
  "no-policy" | "allowed-host" | "allowed-api" | "blocked-host" | "invalid-destination";

/** Решение по одному исходящему обращению. */
export interface EgressDecision {
  allowed: boolean;
  host: string | null;
  reason: EgressDecisionReason;
  /** Человекочитаемая причина для лога/аудита/отчёта. */
  detail: string;
  /** true, только если политика заблокировала выход или адрес недоступен. */
  degraded: boolean;
  /** false = fail-open (политика не задана, старое поведение). */
  policyConfigured: boolean;
}

/**
 * ST-63.8: опции egress-guard у внутренних сетевых вызовов.
 * `egress` — сырая или уже нормализованная политика; `egressTask`/`egressSource`
 * попадают в аудит и не influencing решение. Без политики вызов fail-open.
 */
export interface EgressGuardOptions {
  egress?: unknown;
  egressTask?: string;
  egressSource?: string;
}

/** Результат выполнения действия под egress-guard в execute-пути. */
export interface EgressGuardedResult<T> {
  /** true, только если исходящее действие действительно выполнено. */
  ok: boolean;
  /** Раннер-статус: «ok» либо «degraded» (тихого успеха при блоке нет). */
  status: "ok" | "degraded";
  degraded: boolean;
  decision: EgressDecision;
  reason: string;
  value?: T;
}

function normalizeHostEntry(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let host = value.trim().toLowerCase();
  if (!host) return null;
  // Хост может быть записан как URL — тогда берём только hostname.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(host)) host = extractEgressHost(host) ?? "";
  // Убираем порт и путь, если они остались в «голой» записи; IPv6 в [] не трогаем.
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    host = end > 0 ? host.slice(1, end) : "";
  } else {
    host = host.split(/[:/?#]/, 1)[0] ?? "";
  }
  host = host.replace(/\.$/, "").trim();
  if (host.startsWith("*.")) host = `.${host.slice(2)}`;
  if (!host || host === ".") return null;
  return host;
}

/** Нормализует whitelist хостов (trim, lower-case, дедуп, без пустых). */
export function normalizeEgressHosts(value: readonly unknown[] | null | undefined): string[] {
  return Array.from(
    new Set((value ?? []).map(normalizeHostEntry).filter((host): host is string => host != null && host.length > 0)),
  );
}

function normalizeApiEntry(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const api = value.trim().toLowerCase();
  return api || null;
}

function normalizeApiList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" && value.trim() ? value.split(",") : [];
  return Array.from(new Set(raw.map(normalizeApiEntry).filter((api): api is string => api != null && api.length > 0)));
}

/**
 * Приводит scoped-конфиг egress к нормализованному whitelist.
 * `null`/отсутствие/пустые списки — политика НЕ задана (fail-open).
 * Поддерживаются: объект `{ allowedHosts, allowedApis }` (алиасы hosts/apis,
 * whitelist/allowlist), массив хостов и строка хостов через запятую.
 */
export function normalizeEgressPolicy(value: unknown): EgressPolicy | null {
  if (value == null) return null;
  let hostSource: unknown = value;
  let apiSource: unknown = null;
  if (typeof value === "string") {
    hostSource = value.split(",");
  } else if (typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    hostSource = obj.allowedHosts ?? obj.hosts ?? obj.whitelist ?? obj.allowlist;
    apiSource = obj.allowedApis ?? obj.apis;
  }
  const allowedHosts = normalizeEgressHosts(
    Array.isArray(hostSource) ? hostSource : typeof hostSource === "string" && hostSource.trim() ? [hostSource] : [],
  );
  const allowedApis = normalizeApiList(apiSource);
  if (allowedHosts.length === 0 && allowedApis.length === 0) return null;
  return { allowedHosts, allowedApis };
}

/** Извлекает hostname из URL, `host:port` или «голого» хоста. */
export function extractEgressHost(destination: string): string | null {
  if (typeof destination !== "string") return null;
  const trimmed = destination.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  try {
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
    const host = new URL(withScheme).hostname.toLowerCase().replace(/\.$/, "");
    return host || null;
  } catch {
    const match = /^([a-zA-Z0-9._-]+)/.exec(trimmed);
    return match ? match[1].toLowerCase().replace(/\.$/, "") : null;
  }
}

function hostMatches(host: string, allowed: string): boolean {
  if (host === allowed) return true;
  if (allowed.startsWith(".")) {
    return host === allowed.slice(1) || host.endsWith(allowed);
  }
  return false;
}

/**
 * ARCH-6.1: решение по одному выходу. Политика не задана → fail-open;
 * задана → всё, чего нет в whitelist, блокируется (fail-closed) с причиной.
 */
export function checkEgress(policy: unknown, destination: string): EgressDecision {
  const normalized = normalizeEgressPolicy(policy);
  const host = extractEgressHost(destination);
  if (!normalized) {
    return {
      allowed: true,
      host,
      reason: "no-policy",
      detail: "egress-политика не задана: fail-open, прежнее поведение без ограничений",
      degraded: false,
      policyConfigured: false,
    };
  }
  if (!host) {
    return {
      allowed: false,
      host: null,
      reason: "invalid-destination",
      detail: "не удалось разобрать адрес назначения egress-политикой",
      degraded: true,
      policyConfigured: true,
    };
  }
  const target = destination.trim().toLowerCase();
  for (const api of normalized.allowedApis) {
    if (target === api || target.startsWith(api)) {
      return {
        allowed: true,
        host,
        reason: "allowed-api",
        detail: `API-префикс ${api} разрешён egress-политикой`,
        degraded: false,
        policyConfigured: true,
      };
    }
  }
  for (const allowed of normalized.allowedHosts) {
    if (hostMatches(host, allowed)) {
      return {
        allowed: true,
        host,
        reason: "allowed-host",
        detail: `хост ${host} разрешён whitelist egress-политики`,
        degraded: false,
        policyConfigured: true,
      };
    }
  }
  return {
    allowed: false,
    host,
    reason: "blocked-host",
    detail: `хост ${host} отсутствует в whitelist egress-политики`,
    degraded: true,
    policyConfigured: true,
  };
}

/**
 * Execute-path choke point: действие выполняется ТОЛЬКО при разрешённом
 * выходе. При блоке действие не вызывается, `ok=false`, `status="degraded"` —
 * раннер не может сообщить об успехе «тихо».
 */
export async function runWithEgressDecision<T>(
  decision: EgressDecision,
  destination: string,
  action: (destination: string) => T | Promise<T>,
): Promise<EgressGuardedResult<T>> {
  if (!decision.allowed) {
    return {
      ok: false,
      status: "degraded",
      degraded: true,
      decision,
      reason: decision.detail,
    };
  }
  const value = await action(destination);
  return {
    ok: true,
    status: "ok",
    degraded: false,
    decision,
    reason: decision.detail,
    value,
  };
}

/** Удобная обёртка: checkEgress + execute-path guard в одном вызове. */
export async function runEgressGuarded<T>(
  policy: unknown,
  destination: string,
  action: (destination: string) => T | Promise<T>,
): Promise<EgressGuardedResult<T>> {
  return runWithEgressDecision(checkEgress(policy, destination), destination, action);
}

/* ─── SC-1.2: write-scope guard (deny по умолчанию) ─────────────────────────── */

/** Причина решения write-scope — пишется в аудит и отчёт. */
export const WRITE_SCOPE_REASONS = [
  "within-scope",
  "outside-denied",
  "outside-allowed",
  "traversal",
  "invalid-path",
  "conflicting-claims",
] as const;
export type WriteScopeReason = (typeof WRITE_SCOPE_REASONS)[number];

/**
 * Write-scope политики. По умолчанию запись разрешена только внутри
 * рабочей директории задачи/worktree; выход требует явного opt-in.
 */
export interface WriteScopePolicy {
  /** Корень scope (абсолютный после нормализации). */
  allowedRoot: string;
  /** Явное разрешение записи вне scope; по умолчанию false (deny). */
  allowOutside: boolean;
  /** Дополнительные явно разрешённые корни. */
  extraRoots: string[];
  /** true, если политика была задана явно (не дефолт). */
  configured: boolean;
}

/** Решение по одному пути записи. */
export interface WriteScopeDecision {
  allowed: boolean;
  reason: WriteScopeReason;
  /** Разрешённый (нормализованный) путь или null для невалидного входа. */
  resolvedPath: string | null;
  scopeRoot: string;
  detail: string;
  /** true, только если выход вне scope разрешён явным opt-in. */
  outsideAllowed: boolean;
  /** DEEP-2.2: conflicting-claims несёт обе стороны конфликта. */
  conflict?: WriteClaimConflict | null;
}

/** Вход проверки write-scope. */
export interface WriteScopeCheckInput {
  /** Целевой путь (относительный или абсолютный). */
  target: unknown;
  /** Политика из scoped-конфига; отсутствие = deny вне базового каталога. */
  policy?: unknown;
  /** Базовый каталог задачи/worktree (по умолчанию process.cwd()). */
  baseDir?: string;
  /** DEEP-2.2: заявки параллельных запусков; конфликт → deny до проверки пути. */
  claims?: readonly WriteClaimInput[];
}

function normalizeWriteScopeRoot(value: unknown, baseDir: string): string {
  if (typeof value === "string" && value.trim()) {
    const raw = value.trim();
    return isAbsolute(raw) ? resolve(raw) : resolve(baseDir, raw);
  }
  return resolve(baseDir);
}

function normalizeWriteScopeList(value: unknown, baseDir: string): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" && value.trim() ? value.split(/[;,]/) : [];
  return Array.from(
    new Set(raw.map((item) => normalizeWriteScopeRoot(item, baseDir)).filter((item) => item.length > 0)),
  );
}

/** Приводит scoped-конфиг write-scope к нормализованной политике. */
export function normalizeWriteScopePolicy(value: unknown, baseDir: string = process.cwd()): WriteScopePolicy {
  const root = resolve(baseDir);
  const fallback: WriteScopePolicy = {
    allowedRoot: root,
    allowOutside: false,
    extraRoots: [],
    configured: false,
  };
  if (value == null) return fallback;
  if (typeof value === "string" && value.trim()) {
    return { ...fallback, allowedRoot: normalizeWriteScopeRoot(value, root), configured: true };
  }
  if (typeof value === "boolean") {
    return { ...fallback, allowOutside: value, configured: true };
  }
  if (typeof value !== "object" || Array.isArray(value)) return fallback;
  const obj = value as Record<string, unknown>;
  const rootValue = obj.allowedRoot ?? obj.root ?? obj.scope ?? obj.cwd;
  const extraValue = obj.extraRoots ?? obj.allowedRoots ?? obj.alsoAllow;
  const outsideValue = obj.allowOutside ?? obj.allowOutsideWriteScope ?? obj.outsideAllowed;
  return {
    allowedRoot: normalizeWriteScopeRoot(rootValue, root),
    allowOutside: outsideValue === true || outsideValue === "true",
    extraRoots: normalizeWriteScopeList(extraValue, root),
    configured: true,
  };
}

function writeScopeKey(value: string): string {
  const native = process.platform === "win32" ? value.replace(/\\/g, "/").toLowerCase() : value;
  const trimmed = native.replace(/\/+$/, "");
  return trimmed || (process.platform === "win32" ? "c:/" : "/");
}

function isWithinWriteScope(candidate: string, root: string): boolean {
  const key = writeScopeKey(candidate);
  const base = writeScopeKey(root);
  return key === base || key.startsWith(`${base}/`);
}

/**
 * SC-1.2 + DEEP-2.2: denial-by-default guard для edit/write. Сначала проверяем
 * конкурирующие write-заявки (при конфликте deny не зависит от allowOutside),
 * затем отклоняем «..» в исходном пути, резолвим абсолютный путь и проверяем
 * вхождение в scope. Выход вне scope проходит только при явном
 * allowOutside/extraRoots.
 */
export function checkWriteScope(input: WriteScopeCheckInput): WriteScopeDecision {
  const baseDir = resolve(input.baseDir ?? process.cwd());
  const policy = normalizeWriteScopePolicy(input.policy, baseDir);
  const scopeRoot = policy.allowedRoot;
  const decision = (
    allowed: boolean,
    reason: WriteScopeReason,
    resolvedPath: string | null,
    detail: string,
    outsideAllowed = false,
    conflict: WriteClaimConflict | null = null,
  ): WriteScopeDecision => ({ allowed, reason, resolvedPath, scopeRoot, detail, outsideAllowed, conflict });

  const conflict = detectCompetingWriteClaims(input.claims ?? []);
  if (conflict) {
    return decision(
      false,
      "conflicting-claims",
      null,
      `${conflict.detail}; запись запрещена по умолчанию`,
      false,
      conflict,
    );
  }

  if (typeof input.target !== "string" || !input.target.trim() || input.target.includes("\0")) {
    return decision(false, "invalid-path", null, "путь записи пуст или невалиден");
  }
  const raw = input.target.trim();
  // Явно запрещаем родительские сегменты ещё до резолва: path.resolve «склеил»
  // бы их обратно в допустимый путь и спрятал бы попытку выхода.
  if (raw.split(/[\\/]/).some((part) => part === "..")) {
    return decision(false, "traversal", null, "путь записи содержит родительский сегмент '..'");
  }
  const resolved = isAbsolute(raw) ? resolve(raw) : resolve(baseDir, raw);
  const roots = [scopeRoot, ...policy.extraRoots];
  if (roots.some((root) => isWithinWriteScope(resolved, root))) {
    return decision(true, "within-scope", resolved, "путь записи внутри write-scope");
  }
  if (policy.allowOutside) {
    return decision(true, "outside-allowed", resolved, "запись вне write-scope разрешена явным opt-in", true);
  }
  return decision(false, "outside-denied", resolved, `путь записи вне write-scope (${scopeRoot}) и не разрешён явно`);
}

/** Базовые политики: какие действия разрешены без учёта списков задачи. */
const POLICY_BASE: Record<PermissionPolicy, readonly PermissionAction[]> = {
  // Гибрид: агенту можно менять файлы, но не выполнять команды и не задавать
  // вопросы (автономная задача всё равно некому на них ответить).
  hybrid: ["read", "edit", "glob", "grep", "subagent", "skill", "webfetch", "websearch"],
  // Строгий режим: только чтение и анализ исходников.
  secure: ["read", "glob", "grep", "skill"],
  // Прежнее поведение 1.5.x: разрешено всё.
  legacy: [...PERMISSION_ACTIONS],
};

export interface PermissionInput {
  /** Глобальная политика из SchedulerSettings.permissions.defaultPolicy. */
  // QA-A2.7: PermissionPolicy — подмножество string, поэтому достаточно string.
  policy?: string | null;
  /** Переходный флаг задачи: вернуть shell в гибридной политике. */
  legacyShell?: boolean;
  /** Явный allowlist задачи (уже нормализованный или сырой). */
  allowedTools?: readonly string[] | null;
  /** Явный denylist задачи. */
  deniedTools?: readonly string[] | null;
  /** ARCH-6.1: egress-политика scoped-конфига; отсутствие = fail-open. */
  egress?: unknown;
  /** SC-1.2: write-scope задачи; отсутствие = запись только в baseDir. */
  writeScope?: unknown;
  /** Базовый каталог задачи/worktree для нормализации write-scope. */
  baseDir?: string;
}

export interface EffectivePermission {
  action: PermissionAction;
  resource: "*";
  effect: "allow" | "deny";
}

export interface DeniedByPolicy {
  action: PermissionAction;
  hint: string;
}

export interface EffectivePermissions {
  policy: PermissionPolicy;
  legacyShell: boolean;
  permissions: EffectivePermission[];
  /** ARCH-6.1: whitelist хостов/API или null (политика не задана). */
  egress: EgressPolicy | null;
  /** SC-1.2: нормализованный write-scope (deny по умолчанию). */
  writeScope: WriteScopePolicy;
  /**
   * Действия, запрещённые именно политикой по умолчанию (а не списками
   * задачи). Используется для аудита и подсказок в логе.
   */
  deniedByPolicy: DeniedByPolicy[];
}

/** Приводит произвольное значение к известной политике. */
export function normalizePolicy(
  value: unknown,
  fallback: PermissionPolicy = DEFAULT_PERMISSION_POLICY,
): PermissionPolicy {
  return typeof value === "string" && (PERMISSION_POLICIES as readonly string[]).includes(value)
    ? (value as PermissionPolicy)
    : fallback;
}

/** Нормализует список инструментов: trim, lower-case, без пустых и дублей. */
export function normalizeToolList(value: readonly string[] | null | undefined): string[] {
  return Array.from(new Set((value ?? []).map((tool) => String(tool).trim().toLowerCase()).filter(Boolean)));
}

function actionsForTools(tools: Iterable<string>): Set<PermissionAction> {
  const result = new Set<PermissionAction>();
  for (const tool of tools) {
    for (const action of PERMISSION_ACTIONS) {
      if (ACTION_ALIASES[action].includes(tool)) result.add(action);
    }
  }
  return result;
}

function hintFor(action: PermissionAction): string {
  switch (action) {
    case "shell":
      return "shell запрещён политикой: добавьте shell в allowedTools задачи либо вынесите команду в qualityGate/afterScript.";
    case "question":
      return "question запрещён политикой: автономная задача не может ответить на вопрос; уберите интерактивный шаг или добавьте question в allowedTools.";
    case "edit":
      return "edit запрещён политикой secure: добавьте edit/write в allowedTools или выберите политику hybrid/legacy.";
    default:
      return `${action} запрещён политикой secure: добавьте ${action} в allowedTools или выберите политику hybrid/legacy.`;
  }
}

/**
 * Вычисляет эффективные права задачи.
 *
 * Порядок:
 * 1. базовая политика (hybrid/secure/legacy), legacyShell возвращает shell;
 * 2. deniedTools переводит действие в deny (выигрывает всегда);
 * 3. непустой allowedTools превращается в allowlist и может явно вернуть
 *    действие, запрещённое политикой (кроме явно запрещённых deniedTools);
 *    при этом безопасные read-only действия read/glob/grep/skill
 *    (READ_ONLY_TOOLS) разрешаются дополнительно, даже если их нет в списке, —
 *    PL-133: shell-only задача всё равно может читать код и загружать скиллы
 *    репозитория; явный deniedTools по-прежнему запрещает любое из них.
 */
export function resolvePermissions(input: PermissionInput = {}): EffectivePermissions {
  const policy = normalizePolicy(input.policy);
  const legacyShell = input.legacyShell === true;
  const allowedTools = normalizeToolList(input.allowedTools);
  const denied = actionsForTools(normalizeToolList(input.deniedTools));
  const allowed = actionsForTools(allowedTools);
  // PL-133: shell-only allowlist не должен блокировать чтение кода и скиллов.
  if (allowedTools.length > 0) {
    for (const action of actionsForTools(READ_ONLY_TOOLS)) allowed.add(action);
  }

  const base = new Set<PermissionAction>(POLICY_BASE[policy]);
  if (policy === "hybrid" && legacyShell) base.add("shell");

  const permissions: EffectivePermission[] = PERMISSION_ACTIONS.map((action) => {
    let effect: "allow" | "deny" = base.has(action) ? "allow" : "deny";
    if (denied.has(action)) effect = "deny";
    else if (allowed.size > 0) effect = allowed.has(action) ? "allow" : "deny";
    return { action, resource: "*", effect };
  });

  const deniedByPolicy: DeniedByPolicy[] = [];
  for (const entry of permissions) {
    if (entry.effect !== "deny") continue;
    if (denied.has(entry.action)) continue;
    // Если список allowedTools непустой, запрет мог быть вызван им.
    if (allowed.size > 0) continue;
    deniedByPolicy.push({
      action: entry.action,
      hint: hintFor(entry.action),
    });
  }

  return {
    policy,
    legacyShell,
    permissions,
    deniedByPolicy,
    egress: normalizeEgressPolicy(input.egress),
    writeScope: normalizeWriteScopePolicy(input.writeScope, input.baseDir),
  };
}

export interface OpencodeHardDenyPolicy {
  action: "tool.use" | "skill.use";
  resource: string;
  effect: "deny";
}

/**
 * CR-32/QW-3: hard-deny `policies` для OPENCODE_CONFIG_CONTENT. OpenCode
 * применяет этот слой ПОСЛЕ правил агента и сохранённых одобрений, поэтому
 * запрет нельзя обойти project-конфигом или дочерним агентом.
 */
export function buildHardDenyPolicies(effective: Pick<EffectivePermissions, "permissions">): OpencodeHardDenyPolicy[] {
  const denied = effective.permissions.filter((permission) => permission.effect === "deny");
  const policies: OpencodeHardDenyPolicy[] = denied.map((permission) => ({
    action: "tool.use",
    resource: `${permission.action}:*`,
    effect: "deny",
  }));
  // CR-32: `tool.use skill:*` не убирает сам скилл — физическая нога run1317
  // показала вызов `Skill "nonexistent-probe"` (loader-ошибка, не policy-block),
  // хотя shell/execute были недоступны. Удаление скилла — отдельный action
  // `skill.use`; без него read-only задача сохраняет доступ к скиллам.
  // QW-3: ID скилла из MCP имеет формат `<server>:<skill>`, поэтому нужен и
  // шаблон `*:*`, а не только `*`.
  if (denied.some((permission) => permission.action === "skill")) {
    policies.push({ action: "skill.use", resource: "*", effect: "deny" });
    policies.push({ action: "skill.use", resource: "*:*", effect: "deny" });
  }
  return policies;
}

/** Готовый OPENCODE_CONFIG_CONTENT для обёрток. */
export function buildOpencodeConfig(input: PermissionInput = {}): string {
  const effective = resolvePermissions(input);
  // QW-4: https://opencode.ai/config.json объявляет additionalProperties: false
  // и не знает корневых ключей egress / writeScope. Строгая валидация хостом
  // отвергла бы весь конфиг (fail-open), мягкая — проигнорировала ограничение.
  // Egress и write-scope живут только в compilePermissionPolicy/resolvePermissions
  // (execute-путь) и в аудите; в OPENCODE_CONFIG_CONTENT их нет.
  // CR-32/QW-3: одного `permissions`-массива недостаточно — в дочерней сессии
  // правила агентов добавляются последними и выигрывают при last-match-wins.
  // Hard-deny гарантируют только `policies` tool.use/skill.use, которые
  // применяются после правил агента и сохранённых одобрений.
  const policies = buildHardDenyPolicies(effective);
  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    permissions: effective.permissions,
    ...(policies.length > 0 ? { policies } : {}),
  };
  return JSON.stringify(config, null, 2);
}

/** Краткое описание политики для лога задачи. */
export function formatPolicyLog(effective: EffectivePermissions): string {
  const denied = effective.permissions.filter((p) => p.effect === "deny").map((p) => p.action);
  const legacyShell = effective.legacyShell ? ", legacyShell=true" : "";
  return `policy=${effective.policy}${legacyShell}, denied=${denied.length > 0 ? denied.join(",") : "none"}`;
}

/* ------------------------------------------------------------------------- *
 * QW-6 (SE-1.2): glob-проверки путей и окружения поверх существующих
 * egress/write-scope политик. Deny всегда сильнее allow; аналитика
 * проверок ведётся in-process и может писаться вызывающим в аудит.
 * ------------------------------------------------------------------------- */

/** Glob `*` (внутри сегмента), `**` (через сегменты), `?` (один символ). */
export function matchGlob(pattern: string, value: string): boolean {
  const pat = String(pattern ?? "").replace(/\\/g, "/");
  const val = String(value ?? "").replace(/\\/g, "/");
  let regex = "^";
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        regex += ".*";
        i++;
        if (pat[i + 1] === "/") i++;
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  regex += "$";
  return new RegExp(regex).test(val);
}

export const FILE_PERMISSION_REASONS = ["glob-allow", "glob-deny", "no-match", "invalid-path"] as const;
export type FilePermissionReason = (typeof FILE_PERMISSION_REASONS)[number];

export interface FilePermissionDecision {
  allowed: boolean;
  reason: FilePermissionReason;
  path: string;
  matchedPattern: string | null;
}

export interface FilePermissionInput {
  path: unknown;
  allow?: readonly string[];
  deny?: readonly string[];
  baseDir?: string;
}

function normalizePermissionPath(value: unknown, baseDir?: string): string | null {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) return null;
  const raw = value.trim().replace(/\\/g, "/");
  const resolved = baseDir ? resolve(baseDir, raw).replace(/\\/g, "/") : raw.replace(/^\.\//, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * SE-1.2: `checkFilePathPermission` — glob `*`/`**`/`?` по нормализованному
 * пути. Сначала deny-список, затем allow; пустой allow = только deny решает
 * (совместимость с write-scope defaults вызывающего кода).
 */
export function checkFilePathPermission(input: FilePermissionInput): FilePermissionDecision {
  const path = normalizePermissionPath(input.path, input.baseDir);
  if (path === null) {
    return { allowed: false, reason: "invalid-path", path: "", matchedPattern: null };
  }
  const normalizePattern = (pattern: unknown): string => {
    const raw = (typeof pattern === "string" ? pattern : "").trim().replace(/\\/g, "/");
    const resolved =
      input.baseDir && !/[*?]/.test(raw) && !isAbsolute(raw) ? resolve(input.baseDir, raw).replace(/\\/g, "/") : raw;
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  for (const pattern of input.deny ?? []) {
    if (matchGlob(normalizePattern(pattern), path)) {
      return { allowed: false, reason: "glob-deny", path, matchedPattern: String(pattern) };
    }
  }
  const allow = input.allow ?? [];
  for (const pattern of allow) {
    if (matchGlob(normalizePattern(pattern), path)) {
      return { allowed: true, reason: "glob-allow", path, matchedPattern: String(pattern) };
    }
  }
  return { allowed: allow.length === 0, reason: "no-match", path, matchedPattern: null };
}

export const ENV_PERMISSION_REASONS = ["glob-allow", "glob-deny", "no-match", "invalid-name"] as const;
export type EnvPermissionReason = (typeof ENV_PERMISSION_REASONS)[number];

export interface EnvPermissionDecision {
  allowed: boolean;
  reason: EnvPermissionReason;
  name: string;
  matchedPattern: string | null;
  sensitive: boolean;
}

export interface EnvPermissionInput {
  name: unknown;
  allowNames?: readonly string[];
  denyNames?: readonly string[];
  allowPatterns?: readonly string[];
  denyPatterns?: readonly string[];
}

const SENSITIVE_ENV_RE = /(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH)/i;

export function isSensitiveEnvName(name: string): boolean {
  return SENSITIVE_ENV_RE.test(String(name ?? ""));
}

/**
 * SE-1.2: `checkEnvPermission` по имени переменной. Deny (имена или
 * паттерны) сильнее allow; если allow задан и имя не совпало — deny.
 * Чувствительность имени возвращается для аудита, но сама по себе не решает.
 */
export function checkEnvPermission(input: EnvPermissionInput): EnvPermissionDecision {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.includes("=") || name.includes("\0")) {
    return { allowed: false, reason: "invalid-name", name, matchedPattern: null, sensitive: false };
  }
  const sensitive = isSensitiveEnvName(name);
  const denyNames = new Set((input.denyNames ?? []).map((item) => String(item).toUpperCase()));
  if (denyNames.has(name.toUpperCase())) {
    return { allowed: false, reason: "glob-deny", name, matchedPattern: name, sensitive };
  }
  for (const pattern of input.denyPatterns ?? []) {
    if (matchGlob(String(pattern), name)) {
      return { allowed: false, reason: "glob-deny", name, matchedPattern: String(pattern), sensitive };
    }
  }
  const allowNames = new Set((input.allowNames ?? []).map((item) => String(item).toUpperCase()));
  const allowPatterns = input.allowPatterns ?? [];
  const hasAllow = allowNames.size > 0 || allowPatterns.length > 0;
  if (allowNames.has(name.toUpperCase())) {
    return { allowed: true, reason: "glob-allow", name, matchedPattern: name, sensitive };
  }
  for (const pattern of allowPatterns) {
    if (matchGlob(String(pattern), name)) {
      return { allowed: true, reason: "glob-allow", name, matchedPattern: String(pattern), sensitive };
    }
  }
  return { allowed: !hasAllow, reason: "no-match", name, matchedPattern: null, sensitive };
}

export interface PermissionCheckAuditEntry {
  at: string;
  kind: "file" | "env" | "port" | "protocol";
  allowed: boolean;
  reason: string;
  target: string;
  sensitive?: boolean;
}

const permissionCheckLog: PermissionCheckAuditEntry[] = [];
const MAX_PERMISSION_CHECK_LOG = 1000;

/** SE-1.2: `auditPermissionCheck` — in-process журнал + опциональный внешний sink (напр. audit-log плагина). */
export function auditPermissionCheck(
  decision: FilePermissionDecision | EnvPermissionDecision | PortPermissionDecision | ProtocolPermissionDecision,
  sink?: (entry: PermissionCheckAuditEntry) => void,
): PermissionCheckAuditEntry {
  let kind: PermissionCheckAuditEntry["kind"] = "env";
  let target = "";
  let sensitive: boolean | undefined;
  if ("path" in decision) {
    kind = "file";
    target = decision.path;
  } else if ("port" in decision) {
    kind = "port";
    target = decision.port === null ? "" : String(decision.port);
  } else if ("protocol" in decision) {
    kind = "protocol";
    target = decision.protocol;
  } else {
    kind = "env";
    target = decision.name;
    sensitive = decision.sensitive;
  }
  const entry: PermissionCheckAuditEntry = {
    at: new Date().toISOString(),
    kind,
    allowed: decision.allowed,
    reason: decision.reason,
    target,
    sensitive,
  };
  permissionCheckLog.push(entry);
  while (permissionCheckLog.length > MAX_PERMISSION_CHECK_LOG) permissionCheckLog.shift();
  sink?.(entry);
  return entry;
}

export interface PermissionCheckAnalytics {
  total: number;
  allowed: number;
  denied: number;
  sensitiveDenied: number;
  byReason: Record<string, number>;
  byKind: Record<string, { total: number; allowed: number; denied: number }>;
}

/** SE-1.2: аналитика использований проверок прав за процесс. */
export function getPermissionCheckAnalytics(): PermissionCheckAnalytics {
  const byReason: Record<string, number> = {};
  const byKind: PermissionCheckAnalytics["byKind"] = {};
  let allowed = 0;
  let sensitiveDenied = 0;
  for (const entry of permissionCheckLog) {
    if (entry.allowed) allowed++;
    else if (entry.sensitive) sensitiveDenied++;
    byReason[entry.reason] = (byReason[entry.reason] ?? 0) + 1;
    const kind = (byKind[entry.kind] ??= { total: 0, allowed: 0, denied: 0 });
    kind.total++;
    if (entry.allowed) kind.allowed++;
    else kind.denied++;
  }
  return {
    total: permissionCheckLog.length,
    allowed,
    denied: permissionCheckLog.length - allowed,
    sensitiveDenied,
    byReason,
    byKind,
  };
}

export function resetPermissionCheckAnalytics(): void {
  permissionCheckLog.length = 0;
}

/* ------------------------------------------------------------------------- *
 * QW-6 (SE-1.2): проверки сетевых портов и протоколов. Deny сильнее allow;
 * диапазоны портов задаются строкой `8000-8100` или числом.
 * ------------------------------------------------------------------------- */

export const PORT_PERMISSION_REASONS = ["allow-port", "deny-port", "no-match", "invalid-port"] as const;
export type PortPermissionReason = (typeof PORT_PERMISSION_REASONS)[number];

export interface PortPermissionDecision {
  allowed: boolean;
  reason: PortPermissionReason;
  port: number | null;
  matchedRule: string | null;
}

export interface PortPermissionInput {
  port: unknown;
  allow?: readonly (number | string)[];
  deny?: readonly (number | string)[];
}

export const PROTOCOL_PERMISSION_REASONS = ["allow-protocol", "deny-protocol", "no-match", "invalid-protocol"] as const;
export type ProtocolPermissionReason = (typeof PROTOCOL_PERMISSION_REASONS)[number];

export interface ProtocolPermissionDecision {
  allowed: boolean;
  reason: ProtocolPermissionReason;
  protocol: string;
  matchedRule: string | null;
}

export interface ProtocolPermissionInput {
  protocol: unknown;
  allow?: readonly string[];
  deny?: readonly string[];
}

export function normalizePort(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function portRuleMatches(rule: number | string, port: number): { matched: boolean; rule: string } | null {
  if (typeof rule === "number") {
    if (!Number.isInteger(rule) || rule < 1 || rule > 65535) return null;
    return { matched: rule === port, rule: String(rule) };
  }
  if (typeof rule !== "string") return null;
  const text = rule.trim();
  if (!text) return null;
  if (text === "*") return { matched: true, rule: "*" };
  const range = /^(\d{1,5})\s*-\s*(\d{1,5})$/.exec(text);
  if (range) {
    const from = normalizePort(range[1]);
    const to = normalizePort(range[2]);
    if (from === null || to === null || from > to) return null;
    return { matched: port >= from && port <= to, rule: text };
  }
  const single = normalizePort(text);
  if (single === null) return null;
  return { matched: single === port, rule: text };
}

/** SE-1.2: allow/deny портов (число, строка, диапазон или `*`); deny первым. */
export function checkPortPermission(input: PortPermissionInput): PortPermissionDecision {
  const port = normalizePort(input.port);
  if (port === null) return { allowed: false, reason: "invalid-port", port: null, matchedRule: null };
  for (const rule of input.deny ?? []) {
    const result = portRuleMatches(rule, port);
    if (result?.matched) return { allowed: false, reason: "deny-port", port, matchedRule: result.rule };
  }
  const allow = input.allow ?? [];
  for (const rule of allow) {
    const result = portRuleMatches(rule, port);
    if (result?.matched) return { allowed: true, reason: "allow-port", port, matchedRule: result.rule };
  }
  return { allowed: allow.length === 0, reason: "no-match", port, matchedRule: null };
}

/** SE-1.2: allow/deny протоколов (нижний регистр); deny первым. */
export function checkProtocolPermission(input: ProtocolPermissionInput): ProtocolPermissionDecision {
  const protocol = typeof input.protocol === "string" ? input.protocol.trim().toLowerCase() : "";
  if (!protocol || !/^[a-z][a-z0-9+.-]*$/.test(protocol)) {
    return { allowed: false, reason: "invalid-protocol", protocol, matchedRule: null };
  }
  const matches = (pattern: string): boolean => {
    const rule = pattern.trim().toLowerCase();
    return rule === "*" || rule === protocol || matchGlob(rule, protocol);
  };
  for (const rule of input.deny ?? []) {
    if (matches(rule)) return { allowed: false, reason: "deny-protocol", protocol, matchedRule: String(rule) };
  }
  const allow = input.allow ?? [];
  for (const rule of allow) {
    if (matches(rule)) return { allowed: true, reason: "allow-protocol", protocol, matchedRule: String(rule) };
  }
  return { allowed: allow.length === 0, reason: "no-match", protocol, matchedRule: null };
}
