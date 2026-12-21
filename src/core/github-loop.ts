import { createHash, randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileText } from "./async-shell.js";
import { redactSecretsInText } from "./secrets.js";
import { sanitizeName } from "../types.js";
import { parseGithubRef, publishGithubComment, type GithubExecFn, type GithubRef } from "./github-sink.js";

/**
 * GitHub loop (PROD-10): триггеры через `gh` (issue label, PR review comment,
 * failed CI) → задача с worktree и gate; обратная запись — комментарий с
 * gate-report из ledger и draft PR. Чистые планировщики не ходят в БД и сеть:
 * публикация идёт через существующий github-sink (дедуп по маркеру, fail-open).
 * Auto-merge запрещён по карточке задачи: планы всегда несут `autoMerge: false`,
 * а команды `gh pr merge` нигде не формируются.
 */

export const GITHUB_LOOP_SCHEMA_VERSION = 1;
export const GITHUB_LOOP_FORMAT = "agent-steward.github-loop";
export const GITHUB_LOOP_DEFAULT_LABEL = "agent-steward";
export const GITHUB_LOOP_DEFAULT_COMMAND = "/agent-steward";
/** Предел тела триггера в промпте задачи (после маскировки секретов). */
export const GITHUB_LOOP_BODY_MAX_CHARS = 8000;

export type GithubLoopTriggerKind = "issue-label" | "pr-review-comment" | "ci-failure";

export type GithubLoopSkipReason = "invalid-ref" | "label-mismatch" | "no-command" | "not-failure" | "self-authored";

export interface GithubLoopEvent {
  kind: GithubLoopTriggerKind;
  /** `owner/repo#123` или URL github.com — разбирается parseGithubRef. */
  ref: string;
  label?: string | null;
  authorLogin?: string | null;
  body?: string | null;
  commentId?: string | number | null;
  checkName?: string | null;
  checkRunId?: string | number | null;
  conclusion?: string | null;
  url?: string | null;
}

export interface GithubLoopConfig {
  /** Метка issue, активирующая триггер. По умолчанию `agent-steward`. */
  label?: string;
  /** Команда в начале строки PR review comment. По умолчанию `/agent-steward`. */
  command?: string;
  /** Логин бота: свои комментарии/отчёты триггером не считаются (loop-guard). */
  botLogin?: string | null;
  /** Quality gate создаваемой задачи, если задан вызывающим кодом/CLI. */
  qualityGate?: string | null;
}

export interface GithubLoopTaskSpec {
  name: string;
  prompt: string;
  worktree: true;
  qualityGate?: string;
  autoMerge: false;
}

export interface GithubLoopDraftPrPlan {
  branch: string;
  title: string;
  body: string;
  draft: true;
  autoMerge: false;
}

export interface GithubLoopPlan {
  schemaVersion: typeof GITHUB_LOOP_SCHEMA_VERSION;
  format: typeof GITHUB_LOOP_FORMAT;
  action: "create" | "skip";
  reason?: GithubLoopSkipReason;
  kind: GithubLoopTriggerKind;
  ref: GithubRef | null;
  refText: string;
  dedupKey: string | null;
  marker: string | null;
  label: string;
  command: string;
  task: GithubLoopTaskSpec | null;
  draftPr: GithubLoopDraftPrPlan | null;
}

/** Структурный вид gate-исхода (GateOutcomeRecord из db/runs-repo.ts). */
export interface GithubLoopGateOutcomeLike {
  outcomeKey?: string | null;
  runId?: string | null;
  taskType?: string | null;
  stepName?: string | null;
  verdict?: string | null;
  gateType?: string | null;
  /** В ledger хранится числом 0/1, в памяти может быть boolean — нормализуем при выводе. */
  firstPass?: boolean | number | null;
  routeReason?: string | null;
  routeSource?: string | null;
  executor?: string | null;
  modelVersion?: string | null;
  tokens?: number | null;
  costUsd?: number | null;
  gateDurationMs?: number | null;
}

const KIND_SHORT: Record<GithubLoopTriggerKind, string> = {
  "issue-label": "label",
  "pr-review-comment": "review",
  "ci-failure": "ci",
};

/** Маскирует секреты в тексте триггера и ограничивает длину тела для промпта. */
export function maskGithubLoopText(text: unknown): string {
  const raw = typeof text === "string" ? text : "";
  const masked = redactSecretsInText(raw, { genericPatterns: true });
  return masked.length > GITHUB_LOOP_BODY_MAX_CHARS ? `${masked.slice(0, GITHUB_LOOP_BODY_MAX_CHARS)}…` : masked;
}

function sha256Hex16(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

function discriminator(event: GithubLoopEvent): string {
  if (event.kind === "issue-label") return event.label ?? "";
  if (event.kind === "pr-review-comment") return event.commentId != null ? String(event.commentId) : "";
  return event.checkRunId != null ? String(event.checkRunId) : (event.checkName ?? "");
}

/** Детерминированный ключ дедупликации одного триггера (kind|ref|дискриминатор). */
export function deriveGithubLoopDedupKey(
  event: GithubLoopEvent,
  ref: { owner: string; repo: string; number: number },
): string {
  return sha256Hex16(`${event.kind}|${ref.owner}/${ref.repo}#${ref.number}|${discriminator(event)}`);
}

/** Ключ отчёта по строке ledger: стабилен для одного исхода гейта и ref. */
export function deriveGithubLoopReportKey(
  ref: { owner: string; repo: string; number: number },
  gate: GithubLoopGateOutcomeLike,
): string {
  const subject = gate.outcomeKey ?? gate.runId ?? gate.taskType ?? "";
  return sha256Hex16(`report|${ref.owner}/${ref.repo}#${ref.number}|${subject}`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Команда триггера должна стоять в начале строки комментария, не внутри прозы. */
function bodyHasCommand(body: string, command: string): boolean {
  const re = new RegExp(`^\\s*${escapeRegExp(command)}(?:\\s|$)`, "m");
  return re.test(body);
}

function isSelfAuthored(event: GithubLoopEvent, config: GithubLoopConfig): boolean {
  const bot = config.botLogin?.trim().toLowerCase();
  if (bot && event.authorLogin?.trim().toLowerCase() === bot) return true;
  const body = typeof event.body === "string" ? event.body : "";
  // Loop-guard: наши собственные отчёты/комментарии не должны снова становиться триггерами.
  return body.includes("<!-- agent-steward:loop:") || body.includes("<!-- agent-steward:result:");
}

function canonicalUrl(event: GithubLoopEvent, ref: GithubRef): string {
  const fromEvent = typeof event.url === "string" ? event.url.trim() : "";
  if (fromEvent) return fromEvent;
  const segment = ref.kind === "pull" ? "pull" : "issues";
  return `https://github.com/${ref.owner}/${ref.repo}/${segment}/${ref.number}`;
}

function buildPrompt(event: GithubLoopEvent, ref: GithubRef, marker: string): string {
  const lines: string[] = [
    `Задача из GitHub-триггера (PROD-10): ${event.kind} ${ref.owner}/${ref.repo}#${ref.number}`,
    `Ссылка: ${canonicalUrl(event, ref)}`,
    `Маркер дедупликации: ${marker}`,
    "",
  ];
  if (event.kind === "issue-label") {
    lines.push(`Метка issue: ${event.label ?? "—"}`);
  } else if (event.kind === "pr-review-comment") {
    lines.push(
      `PR review comment: ${event.commentId != null ? `#${event.commentId}` : "—"}${event.authorLogin ? ` (автор ${event.authorLogin})` : ""}`,
    );
  } else {
    lines.push(
      `Failed CI check: ${event.checkName ?? "—"}${event.checkRunId != null ? ` (run ${event.checkRunId})` : ""}, conclusion: ${event.conclusion ?? "—"}`,
    );
  }
  lines.push("", maskGithubLoopText(event.body) || "(тело триггера отсутствует)", "");
  lines.push(
    "Инструкции:",
    "- Задача настроена на изолированный worktree (worktree:true): работайте только в нём.",
    "- По завершении запустите quality gate; gate-отчёт пишется в ledger (gate_outcomes).",
    "- Обратная запись в GitHub — комментарий с gate-report и/или draft PR через `agent-steward github-loop report`; auto-merge запрещён, ветку не мержить.",
    "- Повторная доставка того же триггера дедуплицируется по маркеру выше; собственный отчёт триггером не является (loop-guard).",
    "- Секреты не публикуйте: токены берутся только из env/gh.",
  );
  return lines.join("\n");
}

/**
 * Оценивает событие триггера: либо план создания задачи (worktree, без merge),
 * либо честный skip с причиной. Один и тот же вход даёт одинаковый план
 * (имя задачи, dedupKey и маркер детерминированы).
 */
export function evaluateGithubLoopTrigger(event: GithubLoopEvent, config: GithubLoopConfig = {}): GithubLoopPlan {
  const label = config.label?.trim() ? config.label : GITHUB_LOOP_DEFAULT_LABEL;
  const command = config.command?.trim() ? config.command : GITHUB_LOOP_DEFAULT_COMMAND;
  const refText = typeof event.ref === "string" ? event.ref.trim() : "";
  const ref = parseGithubRef(refText);
  const base: Omit<GithubLoopPlan, "action" | "task" | "draftPr" | "reason"> = {
    schemaVersion: GITHUB_LOOP_SCHEMA_VERSION,
    format: GITHUB_LOOP_FORMAT,
    kind: event.kind,
    ref,
    refText,
    dedupKey: ref ? deriveGithubLoopDedupKey(event, ref) : null,
    marker: null,
    label,
    command,
  };
  base.marker = base.dedupKey ? `<!-- agent-steward:loop:${base.dedupKey} -->` : null;

  const skip = (reason: GithubLoopSkipReason): GithubLoopPlan => ({
    ...base,
    action: "skip",
    reason,
    task: null,
    draftPr: null,
  });

  if (!ref || !base.dedupKey || !base.marker) return skip("invalid-ref");
  if (isSelfAuthored(event, config)) return skip("self-authored");
  if (event.kind === "issue-label" && (event.label ?? null) !== label) return skip("label-mismatch");
  if (
    event.kind === "pr-review-comment" &&
    !bodyHasCommand(typeof event.body === "string" ? event.body : "", command)
  ) {
    return skip("no-command");
  }
  if (event.kind === "ci-failure" && (event.conclusion ?? "").trim().toLowerCase() !== "failure") {
    return skip("not-failure");
  }

  const name = sanitizeName(
    `ghloop-${ref.owner}-${ref.repo}-${ref.number}-${KIND_SHORT[event.kind]}-${base.dedupKey.slice(0, 8)}`,
  );
  const task: GithubLoopTaskSpec = {
    name,
    prompt: buildPrompt(event, ref, base.marker),
    worktree: true,
    autoMerge: false,
  };
  const gate = config.qualityGate?.trim();
  if (gate) task.qualityGate = gate;
  return { ...base, action: "create", task, draftPr: null };
}

function firstPassText(value: boolean | number | null | undefined): string {
  if (value === true || value === 1) return "да";
  if (value === false || value === 0) return "нет";
  return "—";
}

function dash(value: string | number | null | undefined): string {
  return value === null || value === undefined || value === "" ? "—" : String(value);
}

/**
 * Gate-report для writeback: первая строка — маркер дедупликации, далее поля
 * строки ledger как есть (verdict/route/cost — ровно из gate_outcomes).
 */
export function buildGithubLoopGateComment(input: { dedupKey: string; gate: GithubLoopGateOutcomeLike }): string {
  const g = input.gate;
  const lines: string[] = [
    `<!-- agent-steward:loop:${input.dedupKey} -->`,
    `## agent-steward: gate-report — ${dash(g.verdict)}`,
    "",
    `- Gate: ${dash(g.gateType)} (first pass: ${firstPassText(g.firstPass)})`,
    `- Маршрут: ${dash(g.routeReason)} (source: ${dash(g.routeSource)})`,
    `- Исполнитель: ${dash(g.executor)}; модель: ${dash(g.modelVersion)}`,
    `- Задача/шаг: ${dash(g.taskType)} / ${dash(g.stepName)}`,
  ];
  if (typeof g.tokens === "number" && g.tokens > 0) lines.push(`- Токены: ${g.tokens}`);
  if (typeof g.costUsd === "number" && g.costUsd > 0) lines.push(`- Стоимость: $${g.costUsd.toFixed(4)}`);
  if (typeof g.gateDurationMs === "number" && g.gateDurationMs > 0) {
    lines.push(`- Длительность гейта: ${(g.gateDurationMs / 1000).toFixed(1)} с`);
  }
  lines.push("", "Gate-report из ledger (gate_outcomes); auto-merge не выполняется.", "", "— agent-steward (PROD-10)");
  return lines.join("\n");
}

/** План draft PR с gate-report: ветка и заголовок детерминированы, merge запрещён. */
export function buildGithubLoopDraftPrPlan(input: {
  ref: GithubRef;
  dedupKey: string;
  gateComment: string;
}): GithubLoopDraftPrPlan {
  const { ref } = input;
  return {
    branch: `agent-steward/ghloop-${ref.number}-${input.dedupKey.slice(0, 8)}`,
    title: `[agent-steward] Gate report ${ref.owner}/${ref.repo}#${ref.number}`,
    body: input.gateComment,
    draft: true,
    autoMerge: false,
  };
}

const defaultPrExec: GithubExecFn = (command, args, options) =>
  execFileText(command, args, { timeout: 30000, ...options });

export interface PublishGithubLoopReportInput {
  ref: GithubRef;
  gate: GithubLoopGateOutcomeLike;
  dedupKey: string;
  cwd?: string;
  exec?: GithubExecFn;
  /** Создавать draft PR (по умолчанию false: только план, ноль вызовов gh). */
  publishPr?: boolean;
  prPlan?: GithubLoopDraftPrPlan | null;
}

export interface PublishGithubLoopReportResult {
  posted: boolean;
  reason?: string;
  prPublished: boolean;
  prReason?: string;
  prPlan: GithubLoopDraftPrPlan;
  comment: string;
}

/**
 * Публикует gate-report: комментарий через github-sink (дедуп по маркеру) и,
 * только при явном publishPr, draft PR через `gh pr create --draft`.
 * Команд merge не формирует; любая ошибка возвращается причиной, не исключением.
 */
export async function publishGithubLoopReport(
  input: PublishGithubLoopReportInput,
): Promise<PublishGithubLoopReportResult> {
  const comment = buildGithubLoopGateComment({ dedupKey: input.dedupKey, gate: input.gate });
  const prPlan =
    input.prPlan ?? buildGithubLoopDraftPrPlan({ ref: input.ref, dedupKey: input.dedupKey, gateComment: comment });
  const published = await publishGithubComment({ ref: input.ref, body: comment, cwd: input.cwd, exec: input.exec });

  if (!input.publishPr) {
    return {
      posted: published.posted,
      reason: published.reason,
      prPublished: false,
      prReason: "dry-run",
      prPlan,
      comment,
    };
  }

  const exec = input.exec ?? defaultPrExec;
  const { owner, repo } = input.ref;
  const repoSlug = `${owner}/${repo}`;
  let tmpFile: string | undefined;
  try {
    tmpFile = path.join(os.tmpdir(), `agent-steward-ghloop-pr-${randomUUID()}.md`);
    await writeFile(tmpFile, prPlan.body, "utf8");
    await exec(
      "gh",
      [
        "pr",
        "create",
        "--draft",
        "--repo",
        repoSlug,
        "--head",
        prPlan.branch,
        "--title",
        prPlan.title,
        "--body-file",
        tmpFile,
      ],
      { cwd: input.cwd },
    );
    return { posted: published.posted, reason: published.reason, prPublished: true, prPlan, comment };
  } catch (err) {
    return {
      posted: published.posted,
      reason: published.reason,
      prPublished: false,
      prReason: err instanceof Error ? err.message : String(err),
      prPlan,
      comment,
    };
  } finally {
    if (tmpFile) await unlink(tmpFile).catch(() => undefined);
  }
}
