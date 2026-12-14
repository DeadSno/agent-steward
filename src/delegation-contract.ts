/**
 * ST-101.2: единая таксономия отказов делегирования.
 *
 * Субагент, локальная модель и ОС-раннер могут «завершиться успешно» без
 * полезного результата: пустой `completed`, обрыв по лимиту токенов, off-topic
 * ответ, stall и отсутствие ожидаемого артефакта. Раньше каждый случай жил в
 * своём месте (ST-65.46/ST-80.1/ST-81.1/ST-82.1/ST-65.32) и в истории не было
 * одного машиночитаемого поля. Здесь — чистые функции без обращения к БД:
 * разбор отчёта по контракту ST-101.1, классификация причины отказа, сериализация
 * кода `delegationFailure` в текст ошибки и обратное чтение.
 *
 * Код встраивается в существующее поле `error` (без миграции схемы) и
 * разбирается на границе истории/результата запуска, поэтому старые записи
 * остаются совместимыми.
 */

export type DelegationFailureReason =
  | "empty-completed"
  | "token-truncation"
  | "off-topic"
  | "stall"
  | "timeout"
  | "artifact-missing"
  | "transport"
  | "provider-auth"
  | "agent-error";

export const DELEGATION_FAILURE_REASONS: readonly DelegationFailureReason[] = [
  "empty-completed",
  "token-truncation",
  "off-topic",
  "stall",
  "timeout",
  "artifact-missing",
  "transport",
  "provider-auth",
  "agent-error",
];

/**
 * ST-125.2: единый machine-readable контракт отчёта делегирования.
 *
 * Одна строка — источник правды для всех подсказок: PS-обёртка (`Get-RecordVerdict`,
 * pre-flight лог), TS-зеркало `resolveWrapperRecordVerdict()`, встроенный fallback
 * скилла и `dry_run`. Раньше подсказки называли только `FINDING:`/`VERDICT:` и
 * теряли `READ:`, поэтому агент возвращал отчёт без подтверждения прочитанных
 * файлов, а прогон снова уходил в `partial`/`off-topic` (повтор ST-113.4/ST-116.2
 * на зондах ST-118.1). Новые подсказки обязаны цитировать эту константу.
 */
export const STRUCTURED_OUTPUT_CONTRACT = "FINDING: 1..N, VERDICT: PASS|FAIL|PARTIAL, READ: <paths>" as const;

/** Готовая подсказка для логов и причин: `structured output (FINDING: …, …)`. */
export function structuredOutputHint(): string {
  return `structured output (${STRUCTURED_OUTPUT_CONTRACT})`;
}

/**
 * ST-114.1/ST-116.1/ST-109.1: единый контракт по файлу для всех режимов
 * делегирования (субагент, локальная модель, OS-раннер). Один и тот же путь и
 * один и тот же machine-readable формат использует и промпт, и quality gate,
 * и причина `partial`. Переменная окружения позволяет не менять имя файла в
 * каждом промпте; по умолчанию отчёт лежит рядом с рабочим каталогом задачи.
 */
export const DELEGATION_REPORT_ENV = "AGENT_STEWARD_DELEGATION_REPORT" as const;
export const DEFAULT_DELEGATION_REPORT_FILE = "delegation-report.txt" as const;
/** ST-109.1: после двух continuation ответ считается оборванным. */
export const DELEGATION_CONTINUATION_LIMIT = 2 as const;
/** ST-109.1: жёсткий лимит, чтобы отчёт не упирался в output-token лимит. */
export const MAX_DELEGATION_FINDINGS = 20 as const;
export const MAX_FINDING_LINE_CHARS = 240 as const;

/** Готовая подсказка: файл отчёта + каноническая схема + жёсткий лимит. */
export function delegationReportHint(reportPath: string = DEFAULT_DELEGATION_REPORT_FILE): string {
  return (
    `delegate report file ${reportPath} (${STRUCTURED_OUTPUT_CONTRACT}); ` +
    `not more than ${MAX_DELEGATION_FINDINGS} FINDING lines, one finding per line (≤${MAX_FINDING_LINE_CHARS} chars); ` +
    `verify with node dist/delegation-gate.js --file ${reportPath}`
  );
}

export interface DelegationFailure {
  reason: DelegationFailureReason;
  /** Модель, на которой выполнялось делегирование (или "unknown"). */
  model: string;
  /** Владелец запуска: имя задачи/субагента (или "unknown"). */
  owner: string;
  /** Ожидавшиеся, но не найденные артефакты (для reason="artifact-missing"). */
  artifactExpected: string[];
  /** Короткая сигнатура из лога/ошибки, по которой сработала классификация. */
  detail?: string;
  /** Ненулевой код возврата процесса (для reason="agent-error"). */
  exitCode?: number;
}

export interface DelegationFailureContext {
  model?: string | null;
  owner?: string | null;
  artifactExpected?: readonly string[];
  detail?: string | null;
  /** Хвост лога запуска: используется для detail у agent-error (ST-101.4). */
  logTail?: string | null;
  /**
   * ST-116.4: явный ненулевой код возврата из обёртки/лога. Приоритетнее
   * текста ошибки: `код=1` в логе не должен теряться, если content gate
   * перекрыл последние строки и хвост лога его не содержит.
   */
  exitCode?: number | null;
  /** ST-116.4: явный stderr-хвост процесса (например, отказ runner'а). */
  stderr?: string | null;
  /**
   * CR-17: provider-ошибка, поднятая рекордером из `opencode session export`
   * (например, `provider.auth 403 This model is not available in your country`).
   * Обёртка может не печатать её в лог (exit=1 и пустой stdout), поэтому это
   * единственный источник класса provider-auth для wrapper-пути.
   */
  sessionError?: string | null;
}

export interface DelegationReport {
  /** В отчёте нет осмысленного текста. */
  empty: boolean;
  /** Текст оборван по лимиту токенов. */
  truncated: boolean;
  /** Строки `FINDING n: ...` в порядке появления. */
  findings: string[];
  /** Единственный `VERDICT: PASS|FAIL|PARTIAL` (верхний регистр) или null. */
  verdict: string | null;
  /** Пути из `READ:` (в порядке появления, без пустых). */
  read: string[];
  /** Верхнеуровневые ключи вида `BASE:`, `CNAME:`, `RUNBOOK_7:`. */
  presentKeys: string[];
  /** Запрошенные задачные ключи, которых нет в отчёте. */
  missingKeys: string[];
  /** CR-9: значения ключей из строк `KEY: value` (первое вхождение, trim). */
  keyValues: Record<string, string>;
  /** CR-9: ожидаемые значения, не совпавшие с отчётом (`KEY: expected "X", got "Y"`). */
  valueMismatches: string[];
  /** Отчёт не отвечает на задачу (нет маркеров или нет ожидаемых токенов). */
  offTopic: boolean;
  /** Итог: отчёт можно принимать без понижения статуса. */
  valid: boolean;
}

export interface VerifyDelegationReportOptions {
  /** Задачные ключи, которые обязаны присутствовать (например BASE/CNAME). */
  requiredKeys?: readonly string[];
  /** Токены, хотя бы один из которых должен встретиться в отчёте. */
  expectedTokens?: readonly string[];
  /**
   * CR-9: ожидаемые ЗНАЧЕНИЯ задачных ключей. Для счётных задач qualityGate
   * задаёт машинно пересчитанные значения (например, число инструментов из
   * реестра), а модель обязана вернуть строку `KEY: <значение>` точно.
   * Раньше проверялась только форма (presence + VERDICT): проба L1 вернула
   * `VERDICT: PASS` с неверными числами, и структурный gate это пропускал.
   * Сравнение — точное после trim, ключ регистронезависим.
   */
  expectedValues?: Record<string, string>;
}

const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/g;
const FINDING_RE = /^\s*FINDING\b\s*(\d+)?\s*[:.)-]?\s*(.+)$/i;
const VERDICT_RE = /^\s*VERDICT\s*[:\-]\s*(PASS|FAIL|PARTIAL)\b/i;
const READ_RE = /^\s*READ\s*[:\-]\s*(.*)$/i;
const KEY_RE = /^\s*([A-Z][A-Z0-9_]{0,63})\s*:/;
const TRUNCATION_RE =
  /(?:response still truncated|truncated after two output token limit|output token limit|token limit (?:reached|exceeded)|обрезан[а-яё]*|обрыв[а-яё]*\s+по\s+токен)/i;
// ST-101.4/ST-116.4: ненулевой exit без известной сигнатуры раньше терялся
// (null) или маскировался off-topic. Обёртка пишет его как «Ответ модели
// получен: код=1», поэтому распознаём и «Код возврата N», и «код=N».
const NONZERO_EXIT_RE =
  /(?:Код возврата|Код выхода|exit(?:ed)?(?:\s+with)?\s+code|exitCode)\s*[:=]?\s*(-?\d+)|Ответ модели получен[^\r\n]*?код\s*=\s*(-?\d+)/gi;

function findNonZeroExit(text: string): number | null {
  if (!text) return null;
  NONZERO_EXIT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NONZERO_EXIT_RE.exec(text)) !== null) {
    const code = Number(match[1] ?? match[2]);
    if (Number.isFinite(code) && code !== 0) return code;
  }
  return null;
}

function lastLogLine(text: string | null | undefined): string {
  if (!text) return "";
  const lines = stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 0 ? lines[lines.length - 1].slice(0, 180) : "";
}

/** ST-113.4: detail должен содержать не только последнюю строку лога. */
function logTailDetail(text: string | null | undefined, maxLines = 3): string {
  if (!text) return "";
  const lines = stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines
    .slice(-maxLines)
    .map((line) => line.slice(0, 180))
    .join(" | ");
}

function stripAnsi(text: string): string {
  return String(text ?? "").replace(ANSI_RE, "");
}

/** ST-116.4: последняя явная stderr-строка (`stderr: ...` / `stderr=...`). */
function extractStderr(text: string | null | undefined): string {
  if (!text) return "";
  const match = /\bstderr\s*[:=]\s*([^\r\n;]+)/i.exec(stripAnsi(text));
  return match ? match[1].trim().slice(0, 180) : "";
}

function explicitNonZeroExit(context: DelegationFailureContext): number | null {
  const value = context.exitCode;
  return typeof value === "number" && Number.isFinite(value) && value !== 0 ? value : null;
}

export interface DelegationLogDiagnostics {
  /** Последние строки последнего прогона. */
  logTail: string | null;
  /** Последний ненулевой код возврата, найденный в логе. */
  exitCode: number | null;
  /** Последняя stderr-строка, которую обёртка записала в лог. */
  stderr: string | null;
  /** CR-17: provider-ошибка из session export (заполняет рекордер, не парсер лога). */
  sessionError: string | null;
}

// ST-116.4: обёртка пишет «Ответ модели получен: код=1»; общий «код=1» из
// ответа модели не считаем кодом возврата, чтобы не ловить ложные срабатывания.
const WRAPPER_EXIT_RE =
  /(?:Код возврата|Код выхода|exit(?:ed)?(?:\s+with)?\s+code|exitCode)\s*[:=]?\s*(-?\d+)|Ответ модели получен[^\r\n]*?код\s*=\s*(-?\d+)/gi;
const STDERR_LINE_RE = /\[agent-steward\][^\r\n]*?\bstderr:\s*([^\r\n]+)/gi;

/**
 * ST-116.4: извлекает из последнего прогона exit-код и stderr, чтобы
 * `delegationFailure.detail` не зависел от того, попали ли они в 8-строчный
 * хвост лога. Чистая функция: файл читает вызывающий.
 */
export function extractDelegationLogDiagnostics(
  content: string | null | undefined,
  maxLines = 8,
): DelegationLogDiagnostics {
  const text = stripAnsi(String(content ?? ""));
  if (!text.trim()) return { logTail: null, exitCode: null, stderr: null, sessionError: null };
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const logTail = lines.slice(-maxLines).join("\n") || null;

  let exitCode: number | null = null;
  WRAPPER_EXIT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WRAPPER_EXIT_RE.exec(text)) !== null) {
    const code = Number(match[1] ?? match[2]);
    if (Number.isFinite(code) && code !== 0) exitCode = code;
  }

  let stderr: string | null = null;
  STDERR_LINE_RE.lastIndex = 0;
  while ((match = STDERR_LINE_RE.exec(text)) !== null) {
    const line = match[1].trim();
    if (line) stderr = line.slice(0, 180);
  }

  return { logTail, exitCode, stderr, sessionError: null };
}

function splitReadPaths(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim().replace(/^["'`]|["'`]$/g, ""))
    .filter((item) => item.length > 0);
}

/**
 * Разбирает отчёт делегирования по контракту ST-101.1. Не бросает исключений и
 * не зависит от файловой системы: проверка существования `READ:`-путей — забота
 * вызывающего агента.
 */
export function parseDelegationReport(text: string, options: VerifyDelegationReportOptions = {}): DelegationReport {
  const plain = stripAnsi(text);
  const lines = plain.split(/\r?\n/);
  const findings: string[] = [];
  const read: string[] = [];
  const presentKeys: string[] = [];
  const keyValues: Record<string, string> = {};
  let verdict: string | null = null;

  for (const line of lines) {
    const finding = FINDING_RE.exec(line);
    if (finding) {
      const body = finding[2].trim();
      if (body.length > 0) findings.push(body);
      continue;
    }
    if (verdict === null) {
      const match = VERDICT_RE.exec(line);
      if (match) verdict = match[1].toUpperCase();
    }
    const readMatch = READ_RE.exec(line);
    if (readMatch) {
      read.push(...splitReadPaths(readMatch[1]));
    }
    const keyMatch = KEY_RE.exec(line);
    if (keyMatch) {
      const key = keyMatch[1];
      if (!presentKeys.includes(key)) presentKeys.push(key);
      if (!(key in keyValues)) keyValues[key] = line.slice(keyMatch[0].length).trim();
    }
  }

  const requiredKeys = (options.requiredKeys ?? []).map((key) => key.replace(/:$/, "").toUpperCase());
  const missingKeys = requiredKeys.filter((key) => !presentKeys.includes(key));

  // CR-9: машинная проверка ЗНАЧЕНИЙ для счётных задач (форма без значений
  // пропускала PASS с неверными числами — проба L1).
  const valueMismatches: string[] = [];
  for (const [rawKey, expectedRaw] of Object.entries(options.expectedValues ?? {})) {
    const key = rawKey.replace(/:$/, "").toUpperCase();
    const expected = String(expectedRaw).trim();
    const actual = keyValues[key];
    if (actual === undefined) valueMismatches.push(`${key}: expected "${expected}", got <missing>`);
    else if (actual !== expected) valueMismatches.push(`${key}: expected "${expected}", got "${actual}"`);
  }

  const trimmed = plain.trim();
  const empty = trimmed.length === 0 || /^empty agent answer\b/i.test(trimmed);
  const truncated = TRUNCATION_RE.test(plain);

  let offTopic = false;
  if (!empty && findings.length === 0 && verdict === null) {
    // Текст вместо отчёта: ни FINDING, ни VERDICT.
    offTopic = true;
  }
  const expectedTokens = (options.expectedTokens ?? []).filter((token) => token.length > 0);
  if (!offTopic && expectedTokens.length > 0) {
    const lower = plain.toLowerCase();
    offTopic = !expectedTokens.some((token) => lower.includes(token.toLowerCase()));
  }

  const valid =
    !empty &&
    !truncated &&
    !offTopic &&
    findings.length > 0 &&
    verdict !== null &&
    read.length > 0 &&
    missingKeys.length === 0 &&
    valueMismatches.length === 0;

  return {
    empty,
    truncated,
    findings,
    verdict,
    read,
    presentKeys,
    missingKeys,
    keyValues,
    valueMismatches,
    offTopic,
    valid,
  };
}

/** Удобный алиас: проверить отчёт и получить разбор. */
export function verifyDelegationReport(text: string, options: VerifyDelegationReportOptions = {}): DelegationReport {
  return parseDelegationReport(text, options);
}

function extractArtifactExpected(text: string): string[] {
  const match = /ST-65\.32:[^:]*:\s*(.+)$/im.exec(text);
  if (!match) return [];
  return splitReadPaths(match[1]);
}

/**
 * CR-16: валидирует имя модели из недоверенного текста (ошибка провайдера,
 * лог, аргумент рекордера от обёртки). Фрагмент предложения вида «connect.»
 * из provider-ошибки ECONNREFUSED физически попал в историю как model и
 * отравил аналитику по моделям. Валидное имя: без пробелов и управляющих
 * символов, без хвостовой пунктуации предложения, ≤200 символов.
 */
export function sanitizeModelName(model: unknown): string | undefined {
  if (typeof model !== "string") return undefined;
  const trimmed = model.trim();
  if (!trimmed || trimmed.length > 200) return undefined;
  if (/\s/.test(trimmed)) return undefined;
  if (/[\u0000-\u001f\u007f<>()[\]{}"]/.test(trimmed)) return undefined;
  if (/[.,;:!?]$/.test(trimmed)) return undefined;
  if (trimmed.startsWith("/") || trimmed.startsWith("-")) return undefined;
  return trimmed;
}

function failure(
  reason: DelegationFailureReason,
  text: string,
  context: DelegationFailureContext,
  detail?: string,
  exitCode?: number,
): DelegationFailure {
  return {
    reason,
    model: sanitizeModelName(context.model) || "unknown",
    owner: (context.owner ?? "").trim() || "unknown",
    artifactExpected:
      reason === "artifact-missing"
        ? [...(context.artifactExpected ?? []), ...extractArtifactExpected(text)]
        : [...(context.artifactExpected ?? [])],
    ...(detail ? { detail: detail.slice(0, 240) } : {}),
    ...(typeof exitCode === "number" && Number.isFinite(exitCode) ? { exitCode } : {}),
  };
}

/**
 * Классифицирует текст ошибки/лога в один код таксономии. Порядок важен:
 * транспорт и отсутствие артефакта не должны маскироваться общим off-topic,
 * а обрыв по токенам — пустым `completed`.
 */
export function classifyDelegationFailure(
  errorText: string | null | undefined,
  context: DelegationFailureContext = {},
): DelegationFailure | null {
  const plain = stripAnsi(String(errorText ?? "")).trim();
  if (!plain) return null;

  if (/\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b/i.test(plain)) {
    return failure(
      "transport",
      plain,
      context,
      firstMatch(plain, /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b/i),
    );
  }
  if (/Insufficient Balance|Free usage limit reached|quota is the root cause|PL-114/i.test(plain)) {
    return failure(
      "transport",
      plain,
      context,
      firstMatch(plain, /Insufficient Balance|Free usage limit reached|quota is the root cause|PL-114/i),
    );
  }
  // CR-17: отказ провайдера по авторизации/региону (403 RegionError, 401
  // invalid api key) — не транспорт и не вина промпта: повтор тем же
  // маршрутом бесполезен. Источник — текст ошибки, stderr/лог или
  // provider-ошибка из session export (context.sessionError): wrapper-путь
  // может дать exit=1 при пустом stdout, и ошибка живёт только в сессии.
  const authHaystack = [plain, context.sessionError ?? "", context.stderr ?? "", context.logTail ?? ""].join("\n");
  const authRe =
    /RegionError|not available in your country|provider\.auth|invalid (?:api key|x-api-key)|incorrect api key|authentication failed|unauthorized/i;
  const authStatusRe = /"status"\s*:\s*(?:401|403)\b/;
  if (authRe.test(authHaystack) || (/provider/i.test(authHaystack) && authStatusRe.test(authHaystack))) {
    const detail =
      (context.sessionError ?? "").trim().slice(0, 240) ||
      firstMatch(authHaystack, authRe) ||
      firstMatch(authHaystack, authStatusRe);
    return failure("provider-auth", plain, context, detail, explicitNonZeroExit(context) ?? undefined);
  }
  if (/ST-65\.32|ожидаемые файлы не найдены|artifact(?:s)? (?:is|are|was|were)? ?missing/i.test(plain)) {
    return failure("artifact-missing", plain, context, firstMatch(plain, /ST-65\.32[^\r\n]*/i));
  }
  // ST-102.3: таймаут обёртки — отдельная причина. Раньше exit 124 вместе с
  // content gate превращался в off-topic, а сам код терялся.
  const explicitExit = explicitNonZeroExit(context);
  const timeoutCode = explicitExit ?? findNonZeroExit(plain) ?? findNonZeroExit(context.logTail ?? "");
  if (/Таймаут:|\btimed?\s*out\b|\btimeout\b/i.test(plain) || timeoutCode === 124) {
    const code = timeoutCode ?? 124;
    const stderrLine = extractStderr(context.stderr) || extractStderr(context.logTail);
    const tail = [logTailDetail(context.logTail), stderrLine].filter(Boolean).join(" | ");
    const detail = tail ? `timeout; exitCode=${code}; ${tail}` : `timeout; exitCode=${code}`;
    return failure("timeout", plain, context, detail, code);
  }
  if (TRUNCATION_RE.test(plain)) {
    return failure("token-truncation", plain, context, firstMatch(plain, TRUNCATION_RE));
  }
  if (
    /ST40-PLUGIN-1|сторожем прогресса|stall(?:ed)?\b|PL-134|PL-160|PL-138|осиротевш|превышен лимит времени/i.test(plain)
  ) {
    return failure(
      "stall",
      plain,
      context,
      firstMatch(plain, /ST40-PLUGIN-1[^\r\n]*|PL-134[^\r\n]*|PL-160[^\r\n]*|PL-138[^\r\n]*|Таймаут:[^\r\n]*/i),
    );
  }
  if (
    /completed without a text response|empty agent answer|completed[^\r\n]{0,80}(?:empty|пуст)|субагент[^\r\n]{0,80}(?:без текста|пуст)/i.test(
      plain,
    )
  ) {
    return failure(
      "empty-completed",
      plain,
      context,
      firstMatch(plain, /completed without a text response|empty agent answer[^\r\n]*/i),
    );
  }
  // ST-101.4/ST-116.4: ненулевой exit — самостоятельная причина. Проверяем
  // после известных сигнатур, но до off-topic: иначе «Код возврата 1» вместе
  // с ST-63.6 маскировался как off-topic (ST-113.4). Явный exitCode из
  // обёртки приоритетнее текста: content gate может перекрыть хвост лога.
  const exitCode = explicitNonZeroExit(context) ?? findNonZeroExit(plain) ?? findNonZeroExit(context.logTail ?? "");
  if (exitCode !== null) {
    const tail = logTailDetail(context.logTail) || lastLogLine(plain);
    const stderr = (context.stderr ?? "").trim() || extractStderr(context.logTail) || extractStderr(plain);
    const parts = [`exitCode=${exitCode}`];
    if (stderr && !tail.includes(stderr)) parts.push(`stderr: ${stderr}`);
    if (tail) parts.push(tail);
    return failure("agent-error", plain, context, parts.join("; "), exitCode);
  }
  if (/ST-63\.6|ST-65\.41|не подтверждён content gate|off-topic|не содержит результата|content gate/i.test(plain)) {
    return failure("off-topic", plain, context, firstMatch(plain, /ST-63\.6[^\r\n]*|ST-65\.41[^\r\n]*/i));
  }
  return null;
}

function firstMatch(text: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(text);
  return match ? match[0] : undefined;
}

/** Сериализует код отказа в одну строку, безопасную для поля `error`. */
export function formatDelegationFailure(value: DelegationFailure): string {
  const payload: Record<string, unknown> = {
    reason: value.reason,
    model: value.model,
    owner: value.owner,
    artifactExpected: value.artifactExpected,
  };
  if (value.detail) payload.detail = value.detail;
  if (typeof value.exitCode === "number" && Number.isFinite(value.exitCode)) payload.exitCode = value.exitCode;
  return `delegationFailure:${JSON.stringify(payload)}`;
}

function isDelegationFailureReason(value: unknown): value is DelegationFailureReason {
  return typeof value === "string" && (DELEGATION_FAILURE_REASONS as readonly string[]).includes(value);
}

/**
 * Читает код `delegationFailure:{...}` из текста ошибки; если кода нет —
 * классифицирует сам текст. Контекст (model/owner) подставляется только в
 * пустые поля, чтобы сохранённый код оставался авторитетным.
 */
export function readDelegationFailure(
  errorText: string | null | undefined,
  context: DelegationFailureContext = {},
): DelegationFailure | null {
  const plain = stripAnsi(String(errorText ?? ""));
  const match = /delegationFailure\s*:\s*(\{[\s\S]*?\})/.exec(plain);
  if (match) {
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown>;
      if (isDelegationFailureReason(parsed.reason)) {
        const artifactExpected = Array.isArray(parsed.artifactExpected)
          ? parsed.artifactExpected.filter((item): item is string => typeof item === "string")
          : [];
        return {
          reason: parsed.reason,
          model: sanitizeModelName(parsed.model) || sanitizeModelName(context.model) || "unknown",
          owner: (typeof parsed.owner === "string" && parsed.owner.trim()) || (context.owner ?? "").trim() || "unknown",
          artifactExpected: artifactExpected.length > 0 ? artifactExpected : [...(context.artifactExpected ?? [])],
          ...(typeof parsed.detail === "string" && parsed.detail ? { detail: parsed.detail } : {}),
          ...(typeof parsed.exitCode === "number" && Number.isFinite(parsed.exitCode)
            ? { exitCode: parsed.exitCode }
            : {}),
        };
      }
    } catch {
      // Битый JSON — падаем в обычную классификацию ниже.
    }
  }
  return classifyDelegationFailure(plain, context);
}

export type DelegationFallbackAction = "redo-in-main" | "retry-transport" | "collect-artifact";

export interface DelegationFallbackPlan {
  action: DelegationFallbackAction;
  reason: DelegationFailureReason;
  owner: string;
  artifactExpected: string[];
  /** Человекочитаемая инструкция главному агенту. */
  instruction: string;
}

/**
 * ST-104.2: preflight positive control для точного answerExpect. Перед
 * делегированием прогоняем известный-хороший пример (positive control) и
 * проверяем, что модель вообще способна дать ожидаемый ответ; если нет —
 * проблема в модели/провайдере, а не в промпте.
 */
export function positiveControlHint(answerExpect: string): string {
  const expected = (answerExpect ?? "").trim();
  return (
    `ST-104.2: preflight positive control — перед делегированием проверьте точный ответ ` +
    `(answerExpect: ${expected || "<не задан>"}): прогоните известный-хороший пример и сравните его с expectation; ` +
    "если локальная модель не воспроизводит точный ответ, не переделегируйте — переключитесь на cloud-модель."
  );
}

/**
 * ST-101.2: что главный агент делает после отказа делегирования. Молчаливое
 * продолжение запрещено: пока отчёт невалиден, план всегда требует действия.
 * ST-105.1: транспортный отказ НЕ повторяется — второго субагента не пускаем,
 * сначала диагностируем провайдера. Отсутствие артефакта — собрать, всё
 * остальное главный агент переделывает сам.
 * ST-104.2: при off-topic и точном answerExpect добавляем positive control и
 * cloud-fallback в инструкцию.
 */
export function planDelegationFallback(
  failure: DelegationFailure | null | undefined,
  answerExpect?: string,
): DelegationFallbackPlan | null {
  if (!failure) return null;
  if (failure.reason === "transport") {
    return {
      action: "redo-in-main",
      reason: failure.reason,
      owner: failure.owner,
      artifactExpected: [...failure.artifactExpected],
      instruction:
        "ST-105.1: REFUSE retry — не повторять делегирование и не запускать второго субагента: " +
        "диагностируйте доступность провайдера (проверьте endpoint/health через curl или `ollama ps`), " +
        "затем выполните работу в основном агенте. Повторная отправка того же запроса транспорт не лечит.",
    };
  }
  if (failure.reason === "provider-auth") {
    return {
      action: "redo-in-main",
      reason: failure.reason,
      owner: failure.owner,
      artifactExpected: [...failure.artifactExpected],
      instruction:
        "CR-17: REFUSE retry тем же маршрутом — отказ провайдера по авторизации/региону (401/403) " +
        "повтором того же запроса не лечится: проверьте доступность модели для этих credentials " +
        "(регион, ключи, тариф), при необходимости смените модель/маршрут и выполните работу в основном агенте.",
    };
  }
  if (failure.reason === "artifact-missing") {
    return {
      action: "collect-artifact",
      reason: failure.reason,
      owner: failure.owner,
      artifactExpected: [...failure.artifactExpected],
      instruction:
        "Проверить ожидаемые файлы и собрать отсутствующий артефакт в основном агенте; не считать запуск успешным.",
    };
  }
  // ST-109.1/ST-116.1: обрыв по токенам и пустой completed не лечатся
  // повторными continuation. Оба режима делегирования переделываются в
  // основном агенте по файловому контракту с жёстким лимитом finding-строк.
  if (failure.reason === "token-truncation" || failure.reason === "empty-completed") {
    return {
      action: "redo-in-main",
      reason: failure.reason,
      owner: failure.owner,
      artifactExpected: [...failure.artifactExpected],
      instruction:
        `ST-109.1/ST-116.1: не повторять continuation после ${DELEGATION_CONTINUATION_LIMIT} обрывов; ` +
        "переделать работу в основном агенте и оставить файл отчёта: " +
        delegationReportHint(),
    };
  }
  const baseInstruction =
    "Переделать работу в основном агенте по контракту ST-101.1; делегированный результат не принимать.";
  const exactAnswer = (answerExpect ?? "").trim();
  if (failure.reason === "off-topic" && exactAnswer) {
    return {
      action: "redo-in-main",
      reason: failure.reason,
      owner: failure.owner,
      artifactExpected: [...failure.artifactExpected],
      instruction:
        `${baseInstruction} ${positiveControlHint(exactAnswer)} ` +
        "ST-104.2 cloud fallback: при точном answerExpect и off-topic локальной модели " +
        "переключитесь на cloud-модель и переделайте работу в основном агенте, не повторяя тот же локальный прогон.",
    };
  }
  return {
    action: "redo-in-main",
    reason: failure.reason,
    owner: failure.owner,
    artifactExpected: [...failure.artifactExpected],
    instruction: baseInstruction,
  };
}

/**
 * ST-104.2: отдельный план для off-topic с точным answerExpect: positive
 * control + cloud fallback. Для остальных причин (и без answerExpect) —
 * обычный `planDelegationFallback`.
 */
export function planAnswerExpectFallback(
  failure: DelegationFailure | null | undefined,
  answerExpect?: string,
): DelegationFallbackPlan | null {
  return planDelegationFallback(failure, answerExpect);
}

/**
 * ST-112.3: локальная модель stall/timeout с 0 токенов при точном answerExpect —
 * переключаемся на cloud. Всегда redo-in-main: повтор локального delegates
 * не лечит отсутствие токенов.
 */
export function planCloudFallback(reason: string, answerExpect?: string): DelegationFallbackPlan {
  const exactAnswer = (answerExpect ?? "").trim();
  return {
    action: "redo-in-main",
    reason: isDelegationFailureReason(reason) ? reason : "stall",
    owner: "main",
    artifactExpected: [],
    instruction:
      `ST-112.3 cloud fallback: локальная модель stall/timeout с 0 токенов при точном answerExpect ` +
      `(${exactAnswer || "<не задан>"}) — не повторяйте делегирование; диагностируйте локальный провайдер ` +
      "и переключитесь на cloud-модель, выполнив работу в основном агенте; " +
      "критерий готовности — точное совпадение с answerExpect.",
  };
}

/**
 * Дописывает код отказа в текст ошибки, если он ещё не записан. Возвращает
 * исходный текст, когда классификация не сработала, — молчаливое продолжение
 * не превращается в выдуманный отказ.
 */
export function annotateDelegationFailure(
  errorText: string | null | undefined,
  context: DelegationFailureContext = {},
): string | null {
  if (errorText === null || errorText === undefined) return null;
  const plain = String(errorText);
  if (/delegationFailure\s*:\s*\{/.test(plain)) return plain;
  const classified = classifyDelegationFailure(plain, context);
  if (!classified) return plain;
  return `${plain}; ${formatDelegationFailure(classified)}`;
}
