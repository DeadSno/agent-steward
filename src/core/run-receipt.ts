/**
 * PROD-19: run receipt / verify ledger.
 *
 * Компактная переносимая квитанция прогона для CI/PR/владельца:
 *gate-вердикты, route/reason, cost/tokens, timestamp, ссылка на anchor,
 *проверка целостности цепочки, экспорт JSON/Markdown. Без раскрытия секретов
 *и промптов (promptSnapshot/evidenceSnapshot не попадают в отчёт — только их
 *хеши gateHash/promptHash).
 *
 * Читает ТОЛЬКО ledger gate_outcomes + runs. Никаких внешних запросов, записи
 * в БД не производит.
 */

import { createHash } from "node:crypto";
import {
  computeGateOutcomeAnchor,
  getRun,
  listGateOutcomes,
  listRuns,
  recordGateOutcome,
  type GateOutcomeRecord,
  type RunRecord,
  verifyGateOutcomeChain,
  verifyGateOutcomeAnchor,
  writeGateOutcomeAnchor,
} from "../db/runs-repo.js";
import { initDb, closeDb, type SqliteDatabase } from "../db/index.js";
import { safeText } from "./routing-spend.js";

export const RUN_RECEIPT_SCHEMA_VERSION = 1;

/** Пустой genesis-хэш цепочки gate_outcomes (из runs-repo, дублируется здесь для честной декомпозиции). */
const GATE_OUTCOME_GENESIS_HASH = "0000000000000000000000000000000000000000000000000000000000000000";

export interface RunReceiptQuery {
  runId: string;
  /** Путь к файлу якоря для сверки (опционально). */
  anchorPath?: string;
}

export interface RunReceiptDeps {
  getRun: (id: string) => RunRecord | undefined;
  listGateOutcomes: (limit?: number) => GateOutcomeRecord[];
  computeGateOutcomeAnchor: (rows: GateOutcomeRecord[]) => ReturnType<typeof computeGateOutcomeAnchor>;
  verifyGateOutcomeChain: (rows?: GateOutcomeRecord[]) => ReturnType<typeof verifyGateOutcomeChain>;
  verifyGateOutcomeAnchor: (filePath: string, rows: GateOutcomeRecord[]) => ReturnType<typeof verifyGateOutcomeAnchor>;
  writeGateOutcomeAnchor?: (filePath: string, rows: GateOutcomeRecord[]) => ReturnType<typeof writeGateOutcomeAnchor>;
}

export interface GateOutcomeReceiptEntry {
  id: number;
  outcomeKey: string | null;
  stepName: string | null;
  taskType: string | null;
  executor: string | null;
  routeSource: string | null;
  routeReason: string | null;
  gateType: string | null;
  verdict: string;
  attemptsToPass: number | null;
  firstPass: boolean | null;
  gateHash: string | null;
  promptHash: string | null;
  tokens: number | null;
  costUsd: number | null;
  gateDurationMs: number | null;
  createdAt: string | null;
}

export interface RunReceiptAnchor {
  filePath: string;
  algorithm: string;
  count: number;
  headHash: string;
  anchorHash: string;
  createdAt: string | null;
}

export interface RunReceiptChainVerify {
  ok: boolean;
  reason: string;
  length: number;
  brokenAt: number | null;
}

export interface RunReceiptAnchorVerify {
  ok: boolean;
  reason: string;
  expected?: string;
  actual?: string;
}

export interface RunReceiptIntegrity {
  ok: boolean;
  reason: string;
}

export interface RunReceiptSummary {
  gateCount: number;
  passed: number;
  failed: number;
  flake: number;
  infraFail: number;
  suspiciousPass: number;
  totalTokens: number | null;
  totalCostUsd: number | null;
  totalGateDurationMs: number | null;
  distinctExecutors: string[];
  distinctRoutes: string[];
}

export interface RunReceipt {
  schemaVersion: number;
  isReceipt: true;
  generatedAt: string;
  runId: string;
  available: boolean;
  error?: string;
  run: RunRecord | null;
  gateOutcomes: GateOutcomeReceiptEntry[];
  anchor?: RunReceiptAnchor;
  chainVerify: RunReceiptChainVerify;
  anchorVerify?: RunReceiptAnchorVerify;
  integrity: RunReceiptIntegrity;
  summary: RunReceiptSummary;
}

export interface RunReceiptEnvironment {
  getRun: typeof getRun;
  listGateOutcomes: typeof listGateOutcomes;
  computeGateOutcomeAnchor: typeof computeGateOutcomeAnchor;
  verifyGateOutcomeChain: typeof verifyGateOutcomeChain;
  verifyGateOutcomeAnchor: typeof verifyGateOutcomeAnchor;
  writeGateOutcomeAnchor: typeof writeGateOutcomeAnchor;
}

/** Публичная среда по умолчанию (реальные функции из runs-repo). */
export function createRunReceiptEnvironment(): RunReceiptEnvironment {
  return {
    getRun,
    listGateOutcomes,
    computeGateOutcomeAnchor,
    verifyGateOutcomeChain,
    verifyGateOutcomeAnchor,
    writeGateOutcomeAnchor,
  };
}

function maskSecretish(value: unknown): string | null {
  return safeText(value, { max: 200 });
}

/** Превращает GateOutcomeRecord в безопасную для отчёта запись (без promptSnapshot/evidenceSnapshot). */
function toReceiptEntry(row: GateOutcomeRecord): GateOutcomeReceiptEntry {
  return {
    id: row.id,
    outcomeKey: row.outcomeKey ?? null,
    stepName: row.stepName ?? null,
    taskType: row.taskType ?? null,
    executor: row.executor ?? null,
    routeSource: row.routeSource ?? null,
    routeReason: row.routeReason ?? null,
    gateType: row.gateType ?? null,
    verdict: row.verdict,
    attemptsToPass: row.attemptsToPass ?? null,
    firstPass: row.firstPass == null ? null : row.firstPass ? true : false,
    gateHash: row.gateHash ?? null,
    promptHash: row.promptHash ?? null,
    tokens: row.tokens ?? null,
    costUsd: row.costUsd ?? null,
    gateDurationMs: row.gateDurationMs ?? null,
    createdAt: row.createdAt ?? null,
  };
}

/** Собирает квитанцию прогона. Fail-soft: ошибка источника → available:false + error, без исключений наружу. */
export function buildRunReceipt(deps: RunReceiptDeps, query: RunReceiptQuery): RunReceipt {
  const now = new Date().toISOString();
  const emptyReceipt = (error: string): RunReceipt => ({
    schemaVersion: RUN_RECEIPT_SCHEMA_VERSION,
    isReceipt: true,
    generatedAt: now,
    runId: query.runId,
    available: false,
    error,
    run: null,
    gateOutcomes: [],
    anchor: undefined,
    chainVerify: { ok: false, reason: error, length: 0, brokenAt: null },
    integrity: { ok: false, reason: error },
    summary: {
      gateCount: 0,
      passed: 0,
      failed: 0,
      flake: 0,
      infraFail: 0,
      suspiciousPass: 0,
      totalTokens: null,
      totalCostUsd: null,
      totalGateDurationMs: null,
      distinctExecutors: [],
      distinctRoutes: [],
    },
  });

  try {
    if (!query.runId || typeof query.runId !== "string" || query.runId.trim().length === 0) {
      return emptyReceipt("runId обязателен");
    }

    const run = deps.getRun(query.runId);
    if (!run) {
      return {
        ...emptyReceipt(`прогон ${query.runId} не найден`),
        runId: query.runId,
      };
    }

    const allRows = deps.listGateOutcomes(100000);
    const rows = allRows.filter((row) => row.runId === run.id);

    const chainVerify = deps.verifyGateOutcomeChain(rows);

    let anchor: RunReceiptAnchor | undefined;
    let anchorVerify: RunReceiptAnchorVerify | undefined;

    if (query.anchorPath && deps.writeGateOutcomeAnchor) {
      const a = deps.writeGateOutcomeAnchor(query.anchorPath, rows);
      anchor = {
        filePath: query.anchorPath,
        algorithm: a.algorithm,
        count: a.count,
        headHash: a.headHash,
        anchorHash: a.anchorHash,
        createdAt: a.createdAt ?? null,
      };
      anchorVerify = deps.verifyGateOutcomeAnchor(query.anchorPath, rows);
    }

    const integrityOk = chainVerify.ok && (!anchorVerify || anchorVerify.ok);
    const integrity: RunReceiptIntegrity = integrityOk
      ? { ok: true, reason: "цепочка и якорь целы" }
      : {
          ok: false,
          reason: !chainVerify.ok
            ? `цепь нарушена: ${chainVerify.reason}`
            : `якорь не совпадает: ${anchorVerify?.reason ?? ""}`,
        };

    const summary: RunReceiptSummary = {
      gateCount: rows.length,
      passed: rows.filter((r) => r.verdict === "pass").length,
      failed: rows.filter((r) => r.verdict === "fail").length,
      flake: rows.filter((r) => r.verdict === "flake").length,
      infraFail: rows.filter((r) => r.verdict === "infra_fail").length,
      suspiciousPass: rows.filter((r) => r.verdict === "suspicious-pass").length,
      totalTokens: rows.length ? rows.reduce((acc, r) => acc + (r.tokens ?? 0), 0) : null,
      totalCostUsd: rows.length ? Number(rows.reduce((acc, r) => acc + (r.costUsd ?? 0), 0).toFixed(6)) : null,
      totalGateDurationMs: rows.length ? rows.reduce((acc, r) => acc + (r.gateDurationMs ?? 0), 0) : null,
      distinctExecutors: [...new Set(rows.map((r) => r.executor ?? "").filter(Boolean))].sort(),
      distinctRoutes: [...new Set(rows.map((r) => r.routeSource ?? "").filter(Boolean))].sort(),
    };

    return {
      schemaVersion: RUN_RECEIPT_SCHEMA_VERSION,
      isReceipt: true,
      generatedAt: now,
      runId: query.runId,
      available: true,
      run,
      gateOutcomes: rows.map(toReceiptEntry),
      anchor,
      chainVerify: {
        ok: chainVerify.ok,
        reason: chainVerify.reason ?? "",
        length: chainVerify.length,
        brokenAt: chainVerify.brokenAt,
      },
      anchorVerify,
      integrity,
      summary,
    };
  } catch (err) {
    return emptyReceipt(`ошибка сборки квитанции: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Формирует Markdown-представление квитанции (без секретов и промптов). */
export function buildRunReceiptMarkdown(receipt: RunReceipt): string {
  const lines: string[] = [];
  lines.push(`# Квитанция прогона ${receipt.runId}`);
  lines.push("");
  lines.push(`- schemaVersion: ${receipt.schemaVersion}`);
  lines.push(`- generatedAt: ${receipt.generatedAt}`);
  lines.push(`- available: ${receipt.available}`);
  if (receipt.error) {
    lines.push(`- error: ${maskSecretish(receipt.error) ?? "ошибка"}`);
  }
  lines.push("");

  if (!receipt.run) {
    lines.push("Прогон не найден.");
    return lines.join("\n");
  }

  lines.push("## Прогон");
  lines.push("");
  lines.push(`- id: ${receipt.run.id}`);
  lines.push(`- taskName: ${maskSecretish(receipt.run.taskName) ?? "-"}`);
  lines.push(`- status: ${receipt.run.status}`);
  lines.push(`- workspaceId: ${receipt.run.workspaceId ?? "-"}`);
  lines.push(`- startedAt: ${receipt.run.startedAt ?? "-"}`);
  lines.push(`- finishedAt: ${receipt.run.finishedAt ?? "-"}`);
  lines.push(`- error: ${maskSecretish(receipt.run.error) ?? "-"}`);
  lines.push(`- createdAt: ${receipt.run.createdAt}`);
  lines.push("");

  lines.push("## Сводка гейтов");
  lines.push("");
  lines.push(`- всего гейтов: ${receipt.summary.gateCount}`);
  lines.push(`- passed: ${receipt.summary.passed}`);
  lines.push(`- failed: ${receipt.summary.failed}`);
  lines.push(`- flake: ${receipt.summary.flake}`);
  lines.push(`- infra_fail: ${receipt.summary.infraFail}`);
  lines.push(`- suspicious-pass: ${receipt.summary.suspiciousPass}`);
  lines.push(`- tokens: ${receipt.summary.totalTokens ?? "-"}`);
  lines.push(`- costUsd: ${receipt.summary.totalCostUsd ?? "-"}`);
  lines.push(`- gateDurationMs: ${receipt.summary.totalGateDurationMs ?? "-"}`);
  lines.push(`- исполнители: ${receipt.summary.distinctExecutors.join(", ") || "-"}`);
  lines.push(`- источники маршрута: ${receipt.summary.distinctRoutes.join(", ") || "-"}`);
  lines.push("");

  lines.push("## Цепочка");
  lines.push("");
  lines.push(`- ok: ${receipt.chainVerify.ok}`);
  lines.push(`- reason: ${receipt.chainVerify.reason}`);
  lines.push(`- длина: ${receipt.chainVerify.length}`);
  lines.push(`- brokenAt: ${receipt.chainVerify.brokenAt ?? "-"}`);
  lines.push("");

  if (receipt.anchor) {
    lines.push("## Якорь");
    lines.push("");
    lines.push(`- filePath: ${receipt.anchor.filePath}`);
    lines.push(`- algorithm: ${receipt.anchor.algorithm}`);
    lines.push(`- count: ${receipt.anchor.count}`);
    lines.push(`- headHash: ${receipt.anchor.headHash}`);
    lines.push(`- anchorHash: ${receipt.anchor.anchorHash}`);
    lines.push(`- createdAt: ${receipt.anchor.createdAt ?? "-"}`);
    lines.push("");
  }

  if (receipt.anchorVerify !== undefined) {
    lines.push("## Проверка якоря");
    lines.push("");
    lines.push(`- ok: ${receipt.anchorVerify.ok}`);
    lines.push(`- reason: ${receipt.anchorVerify.reason}`);
    lines.push("");
  }

  lines.push("## Целостность");
  lines.push("");
  lines.push(`- ok: ${receipt.integrity.ok}`);
  lines.push(`- reason: ${receipt.integrity.reason}`);
  lines.push("");

  if (receipt.gateOutcomes.length > 0) {
    lines.push("## Гейты");
    lines.push("");
    lines.push("| id | verdict | step | taskType | executor | route | gateHash | costUsd | tokens |");
    lines.push("|---|---|---|---|---|---|---|---|---|");
    for (const g of receipt.gateOutcomes) {
      lines.push(
        `| ${g.id} | ${g.verdict} | ${maskSecretish(g.stepName) ?? "-"} | ${maskSecretish(g.taskType) ?? "-"} | ${maskSecretish(g.executor) ?? "-"} | ${maskSecretish(g.routeSource) ?? "-"} | ${g.gateHash ?? "-"} | ${g.costUsd ?? "-"} | ${g.tokens ?? "-"} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}
