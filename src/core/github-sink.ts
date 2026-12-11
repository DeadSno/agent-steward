import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileText, type ExecTextOptions } from "./async-shell.js";

/** ST-143.6: ограниченный GitHub-native sink/trigger. Без сети/сервера: только `gh` CLI. */

export interface GithubRef {
  owner: string;
  repo: string;
  number: number;
  kind: "issue" | "pull";
}

export type GithubExecFn = (command: string, args: string[], options?: ExecTextOptions) => Promise<string>;

const OWNER_REPO_RE = /^[A-Za-z0-9_.-]+$/;

function makeRef(owner: string, repo: string, number: number, kind: "issue" | "pull"): GithubRef | null {
  if (!OWNER_REPO_RE.test(owner) || !OWNER_REPO_RE.test(repo) || !Number.isInteger(number) || number <= 0) return null;
  return { owner, repo, number, kind };
}

/** Разбирает `owner/repo#123` и URL `https://github.com/o/r/issues|pull/123`. */
export function parseGithubRef(value: unknown): GithubRef | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const short = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/.exec(text);
  if (short) return makeRef(short[1], short[2], Number(short[3]), "issue");
  const url = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(issues|pull)\/(\d+)(?:[/?#].*)?$/.exec(
    text,
  );
  if (url) return makeRef(url[1], url[2], Number(url[4]), url[3] === "pull" ? "pull" : "issue");
  return null;
}

function parseRepoOnly(value: unknown): { owner: string; repo: string } | null {
  if (typeof value !== "string") return null;
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(value.trim());
  return m ? { owner: m[1], repo: m[2] } : null;
}

/**
 * Резолвит настройки sink: `issue` может быть полной ссылкой/URL или `#123`/`123`
 * рядом с `repo: "owner/repo"`; `repo` сам может быть полной ссылкой.
 */
export function resolveGithubRef(input: { repo?: string; issue?: string }): GithubRef | null {
  const fromIssue = parseGithubRef(input.issue);
  if (fromIssue) return fromIssue;
  const repoPart = parseRepoOnly(input.repo);
  if (!repoPart) return parseGithubRef(input.repo);
  const numRaw = (input.issue ?? "").trim().replace(/^#/, "");
  if (/^\d+$/.test(numRaw)) return makeRef(repoPart.owner, repoPart.repo, Number(numRaw), "issue");
  return null;
}

export interface GithubResultCommentInput {
  taskName: string;
  status: string;
  durationMs: number;
  error?: string | null;
  tokens?: number | null;
  costUsd?: number | null;
  runKey: string;
}

/** Markdown-комментарий итога; первая строка — скрытый маркер дедупликации. */
export function buildGithubResultComment(input: GithubResultCommentInput): string {
  const lines: string[] = [
    `<!-- agent-steward:result:${input.runKey} -->`,
    `## agent-steward: ${input.taskName} — ${input.status}`,
    "",
    `- Длительность: ${(input.durationMs / 1000).toFixed(1)} с`,
  ];
  if (typeof input.tokens === "number" && input.tokens > 0) lines.push(`- Токены: ${input.tokens}`);
  if (typeof input.costUsd === "number" && input.costUsd > 0) lines.push(`- Стоимость: $${input.costUsd.toFixed(4)}`);
  if (input.error) {
    const trimmed = String(input.error).slice(0, 500);
    lines.push("", "```", trimmed, "```");
  }
  lines.push("", "— agent-steward (ST-143.6)");
  return lines.join("\n");
}

export interface PublishGithubCommentInput {
  ref: GithubRef;
  body: string;
  cwd?: string;
  exec?: GithubExecFn;
}

export interface PublishGithubCommentResult {
  posted: boolean;
  reason?: string;
}

const defaultExec: GithubExecFn = (command, args, options) =>
  execFileText(command, args, { timeout: 15000, ...options });

/**
 * Публикует комментарий через `gh`; перед публикацией проверяет маркер в уже
 * оставленных комментариях (дедупликация повторной доставки). Никогда не бросает:
 * любая ошибка `gh`/сети возвращается как `{posted:false, reason}` (fail-open).
 */
export async function publishGithubComment(input: PublishGithubCommentInput): Promise<PublishGithubCommentResult> {
  const exec = input.exec ?? defaultExec;
  const { owner, repo, number } = input.ref;
  const repoSlug = `${owner}/${repo}`;
  const marker = input.body.split("\n")[0]?.trim() ?? "";
  let tmpFile: string | undefined;
  try {
    const existingRaw = await exec("gh", ["api", `repos/${repoSlug}/issues/${number}/comments`], { cwd: input.cwd });
    const existing: unknown = JSON.parse(existingRaw);
    if (Array.isArray(existing) && marker) {
      const duplicate = existing.some((row) => {
        const body = (row as { body?: unknown })?.body;
        return typeof body === "string" && body.includes(marker);
      });
      if (duplicate) return { posted: false, reason: "duplicate" };
    }
    tmpFile = path.join(os.tmpdir(), `agent-steward-gh-${randomUUID()}.md`);
    await writeFile(tmpFile, input.body, "utf8");
    await exec("gh", ["issue", "comment", String(number), "--repo", repoSlug, "--body-file", tmpFile], {
      cwd: input.cwd,
    });
    return { posted: true };
  } catch (err) {
    return { posted: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (tmpFile) await unlink(tmpFile).catch(() => undefined);
  }
}

export interface GithubIssueInfo {
  title: string;
  body: string;
  url: string;
}

export interface FetchGithubIssueResult {
  issue: GithubIssueInfo | null;
  reason: string | null;
}

/** Читает issue/PR через `gh api`; fail-open → `{issue:null, reason}`. */
export async function fetchGithubIssue(
  ref: GithubRef,
  exec: GithubExecFn = defaultExec,
  cwd?: string,
): Promise<FetchGithubIssueResult> {
  try {
    const raw = await exec("gh", ["api", `repos/${ref.owner}/${ref.repo}/issues/${ref.number}`], { cwd });
    const data = JSON.parse(raw) as { title?: unknown; body?: unknown; html_url?: unknown };
    return {
      issue: {
        title: typeof data.title === "string" ? data.title : "",
        body: typeof data.body === "string" ? data.body : "",
        url: typeof data.html_url === "string" ? data.html_url : "",
      },
      reason: null,
    };
  } catch (err) {
    return { issue: null, reason: err instanceof Error ? err.message : String(err) };
  }
}
