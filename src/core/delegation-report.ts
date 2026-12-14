/**
 * ST-114.1/ST-116.1/ST-116.2/ST-109.1: единый файловый контракт делегирования.
 *
 * Один и тот же-machine-readable отчёт проверяется для субагента, локальной
 * модели и OS-раннера: либо quality gate запускает `dist/delegation-gate.js`,
 * либо главный агент вызывает `verifyDelegationReportArtifact()` перед тем,
 * как принять результат. Текст ответа сам по себе доказательством не считается.
 * Чистая проверка здесь читает файл и пути `READ:`; сериализация/классификация
 * причин живёт в `delegation-contract.ts`.
 */
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_DELEGATION_REPORT_FILE,
  DELEGATION_CONTINUATION_LIMIT,
  DELEGATION_REPORT_ENV,
  MAX_DELEGATION_FINDINGS,
  MAX_FINDING_LINE_CHARS,
  parseDelegationReport,
  STRUCTURED_OUTPUT_CONTRACT,
  type DelegationReport,
  type VerifyDelegationReportOptions,
} from "../delegation-contract.js";

export type DelegationReportGateCode =
  "artifact-missing" | "empty-completed" | "token-truncation" | "schema" | "limit" | "read-missing" | "value-mismatch";

export interface DelegationReportGateOptions extends VerifyDelegationReportOptions {
  /** Явный путь к файлу; приоритетнее переменной окружения. */
  reportPath?: string;
  /** Базовый каталог для относительных путей (по умолчанию process.cwd()). */
  cwd?: string;
  /** Окружение, из которого читается `AGENT_STEWARD_DELEGATION_REPORT`. */
  env?: Record<string, string | undefined>;
}

export interface DelegationReportGateResult {
  /** Абсолютный путь проверенного файла. */
  path: string;
  /** Файл найден и это обычный файл. */
  exists: boolean;
  /** Отчёт можно принимать как результат делегирования. */
  ok: boolean;
  /** Коды причин в порядке обнаружения; пусто при ok=true. */
  codes: DelegationReportGateCode[];
  /** Человекочитаемые причины, пригодные для `delegationFailure.detail`. */
  reasons: string[];
  /** Разбор контракта; null, когда файл не удалось прочитать. */
  report: DelegationReport | null;
}

const FINDING_LINE_RE = /^\s*FINDING\b\s*\d*\s*[:.)-]?\s*(.+)$/i;
const VERDICT_LINE_RE = /^\s*VERDICT\s*[:\-]\s*(PASS|FAIL|PARTIAL)\b/i;

/** Путь отчёта: явный аргумент → env → имя по умолчанию в cwd задачи. */
export function resolveDelegationReportPath(options: DelegationReportGateOptions = {}): string {
  const cwd = options.cwd ?? process.cwd();
  const raw = options.reportPath ?? options.env?.[DELEGATION_REPORT_ENV] ?? DEFAULT_DELEGATION_REPORT_FILE;
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(cwd, raw);
}

/** Готовый quality gate для registered/OS-задач и подсказки субагенту. */
export function delegationGateCommand(reportPath: string = DEFAULT_DELEGATION_REPORT_FILE): string {
  return `node dist/delegation-gate.js --file "${reportPath}"`;
}

function readPathExists(candidate: string, reportDir: string, cwd: string): boolean {
  const variants = path.isAbsolute(candidate)
    ? [candidate]
    : [path.resolve(reportDir, candidate), path.resolve(cwd, candidate)];
  return variants.some((variant) => {
    try {
      return fs.statSync(variant).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * Проверяет existence / non-emptiness / schema / relevance / жёсткий лимит
 * finding-строк и existence каждого `READ:`-пути. Никогда не бросает.
 */
export function verifyDelegationReportArtifact(options: DelegationReportGateOptions = {}): DelegationReportGateResult {
  const reportPath = resolveDelegationReportPath(options);
  const cwd = options.cwd ?? process.cwd();
  const codes: DelegationReportGateCode[] = [];
  const reasons: string[] = [];
  const add = (code: DelegationReportGateCode, reason: string): void => {
    codes.push(code);
    reasons.push(`${code}: ${reason}`);
  };

  let content: string;
  try {
    if (!fs.statSync(reportPath).isFile()) {
      add("artifact-missing", `ST-65.32: файл отчёта не найден: ${reportPath}`);
      return { path: reportPath, exists: false, ok: false, codes, reasons, report: null };
    }
    content = fs.readFileSync(reportPath, "utf8");
  } catch (error) {
    add(
      "artifact-missing",
      `ST-65.32: файл отчёта не прочитан: ${reportPath} (${error instanceof Error ? error.message : String(error)})`,
    );
    return { path: reportPath, exists: false, ok: false, codes, reasons, report: null };
  }

  const report = parseDelegationReport(content, options);
  const lines = content
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim());
  const findingLines = lines.filter((line) => FINDING_LINE_RE.test(line));

  if (report.empty) add("empty-completed", "completed without a text response: пустой файл отчёта");
  if (report.truncated) {
    add(
      "token-truncation",
      `Response still truncated after two output token limit continuations (лимит continuation: ${DELEGATION_CONTINUATION_LIMIT})`,
    );
  }
  if (findingLines.length === 0) add("schema", `нет ни одной строки FINDING (${STRUCTURED_OUTPUT_CONTRACT})`);
  if (findingLines.length > MAX_DELEGATION_FINDINGS) {
    add("limit", `превышён жёсткий лимит: ${findingLines.length} > ${MAX_DELEGATION_FINDINGS} FINDING`);
  }
  for (const line of findingLines) {
    if (line.length > MAX_FINDING_LINE_CHARS) {
      add("limit", `FINDING длиннее ${MAX_FINDING_LINE_CHARS} символов (одна строка на finding)`);
      break;
    }
    const body = FINDING_LINE_RE.exec(line)?.[1] ?? "";
    if (/\bFINDING\b/i.test(body)) {
      add("limit", "несколько finding в одной строке: одна строка на finding");
      break;
    }
  }
  const verdictLines = lines.filter((line) => VERDICT_LINE_RE.test(line));
  if (verdictLines.length !== 1 || report.verdict === null) {
    add("schema", `VERDICT должен ровно один раз быть PASS|FAIL|PARTIAL (${STRUCTURED_OUTPUT_CONTRACT})`);
  }
  if (report.read.length === 0) add("schema", "READ пуст: не подтверждено ни одного прочитанного файла");
  const reportDir = path.dirname(reportPath);
  for (const readPath of report.read) {
    if (!readPathExists(readPath, reportDir, cwd)) {
      add("read-missing", `READ-путь не существует: ${readPath}`);
    }
  }
  if (report.missingKeys.length > 0) {
    add("schema", `нет обязательных ключей задачи: ${report.missingKeys.join(", ")}`);
  }
  if (report.valueMismatches.length > 0) {
    add(
      "value-mismatch",
      `значения счётных ключей не совпали с машинным ожиданием (CR-9): ${report.valueMismatches.join("; ")}`,
    );
  }
  if (report.offTopic) add("schema", "ST-63.6: отчёт не отвечает на задачу (off-topic)");
  if (report.findings.length > 0 && report.findings.every((finding) => finding.trim().length === 0)) {
    add("schema", "FINDING есть, но все пустые");
  }
  if (reasons.length === 0 && !report.valid) add("schema", "отчёт не прошёл проверку контракта ST-101.1");

  return { path: reportPath, exists: true, ok: reasons.length === 0, codes, reasons, report };
}

/** CR-31: результат попытки восстановления файла отчёта из кандидатов-текстов. */
export interface DelegationReportRecoveryResult {
  recovered: boolean;
  path: string;
  reasons: string[];
}

/**
 * CR-31: восстанавливает отсутствующий файл отчёта из текстов-кандидатов
 * (транскрипт сессии / лог прогона), если модель ответила по контракту, но не
 * вызвала `write`. Кандидат принимается только после полной верификации:
 * сначала чистый текст (`parseDelegationReport().valid`), затем файл пишется
 * и перепроверяется `verifyDelegationReportArtifact` (схема, лимиты,
 * существование READ-путей); при провале файл удаляется. Никогда не бросает.
 */
export function recoverDelegationReportArtifact(options: {
  reportPath: string;
  cwd?: string;
  candidates: readonly string[];
}): DelegationReportRecoveryResult {
  const reasons: string[] = [];
  try {
    if (fs.existsSync(options.reportPath)) {
      return { recovered: false, path: options.reportPath, reasons: ["CR-31: файл отчёта уже существует"] };
    }
    for (const candidate of options.candidates) {
      if (!candidate?.trim()) continue;
      if (!parseDelegationReport(candidate).valid) continue;
      fs.mkdirSync(path.dirname(options.reportPath), { recursive: true });
      fs.writeFileSync(options.reportPath, `${candidate.trim()}\n`, "utf8");
      const checked = verifyDelegationReportArtifact({ reportPath: options.reportPath, cwd: options.cwd });
      if (checked.ok) return { recovered: true, path: options.reportPath, reasons: [] };
      reasons.push(...checked.reasons);
      try {
        fs.unlinkSync(options.reportPath);
      } catch {
        // Не удалось удалить отклонённый кандидат — не падаем, просто идём дальше.
      }
    }
  } catch (error) {
    reasons.push(error instanceof Error ? error.message : String(error));
  }
  return { recovered: false, path: options.reportPath, reasons };
}
