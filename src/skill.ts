/**
 * Скилл плагина: `scheduled-job-best-practices`.
 *
 * Скилл — это markdown-инструкция, которую OpenCode показывает агенту и подгружает
 * по требованию через инструмент `skill`. Мы не полагаемся на ручную установку в
 * `.opencode/skills`: плагин сам регистрирует скилл в контексте сессии, поэтому он
 * доступен сразу после `opencode plugin add opencode-windows-scheduler`.
 *
 * Источник правды — каталог `skills/scheduled-job-best-practices` в пакете:
 *   - `SKILL.md` — тело инструкции;
 *   - `references/recipes.md` — готовые примеры, которые агент читает по ссылке.
 * Это даёт агенту базовую директорию с вспомогательными файлами.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DELEGATION_CONTINUATION_LIMIT,
  DELEGATION_REPORT_ENV,
  DEFAULT_DELEGATION_REPORT_FILE,
  delegationReportHint,
  STRUCTURED_OUTPUT_CONTRACT,
} from "./delegation-contract.js";

export const SCHEDULER_SKILL_ID = "scheduled-job-best-practices";
export const SCHEDULER_SKILL_NAME = "Scheduled Job Best Practices";

const FALLBACK_DESCRIPTION =
  "Use when the user wants recurring or event-driven automation (cron, file changes, MCP events), multi-repository fan-out, or agent pipelines. Covers safe defaults, prompt design, Quality Gates, matrix builds, DAG dependencies and post-incident diagnosis with the scheduler tools.";

const FALLBACK_CONTENT = [
  "# Scheduled Job Best Practices",
  "",
  "Use `list_tasks` before creating anything and prefer `update_task` over delete + create.",
  "Write self-contained prompts (goal, scope, constraints, verification, output).",
  "Always set `timeoutSeconds`, set `qualityGate` when success is machine-checkable, and",
  "limit tools with `allowedTools`/`deniedTools`. Validate with `dry_run`, then `run_task_now`,",
  "then inspect `get_history` and `get_task_logs`. For multi-repository work use `matrix` with",
  "a small `concurrency`; a matrix parent never runs itself and dependencies wait for all clones.",
  "A delegated sub-agent does not inherit the task's `workingDirectory`: put the absolute repo",
  "path into its prompt/config and require absolute paths or `cd` there before reading files",
  "(ST-57.2).",
  "A sub-agent with status `completed` but no textual report is NOT valid delegation: require",
  "the exact sections asked for (`FINDING:`/`VERDICT:`); a missing section is invalid (ST-65.17).",
  "verify every reported path/symbol with `glob`/`read` in the main agent before relying on it:",
  "a claimed created file that is absent, or any write in a read-only delegation, is a contract",
  "violation — record it and redo the work yourself; a follow-up may invent paths (ST-65.34).",
  "ST-65.46: a general sub-agent on a weak local model may return `completed` with empty text;",
  "treat it as partial, use a stronger model or require a structured report file (ST-65.46).",
  "ST-101.1: a delegated run must leave a machine-readable report with `FINDING 1..N`,",
  "`VERDICT:` and `READ:` plus the task-specific keys asked for in the prompt.",
  `Canonical contract: \`${STRUCTURED_OUTPUT_CONTRACT}\`; require`,
  "`read` before answering. Verify existence, non-emptiness, schema and relevance in the",
  "main agent before accepting it: absent, empty, off-topic or token-truncated reports are",
  "`partial` with a `delegationFailure` reason, never success/completed (ST-101.1/2).",
  `ST-114.1: the same file contract applies to a delegated sub-agent, a local model and an OS runner: ${delegationReportHint()}.`,
  `Set the path with ${DELEGATION_REPORT_ENV} or --file (default: ${DEFAULT_DELEGATION_REPORT_FILE} in the task cwd);`,
  `verify it with the machine-readable quality gate or verifyDelegationReportArtifact() in the main agent.`,
  `ST-109.1: not more than 20 FINDING lines, one finding per line (≤240 chars), exactly one VERDICT;`,
  `after ${DELEGATION_CONTINUATION_LIMIT} continuations stop and redo the work in the main agent (no further continuation).`,
].join("\n");

export interface SchedulerSkill {
  id: string;
  name: string;
  description: string;
  path: string;
  content: string;
}

/** Корень пакета: `dist/skill.js` → `..`, `src/skill.ts` → `..`. */
function packageRoot(): string {
  const moduleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  // QA-D319-1: в свежем worktree `dist/` — junction на dev-установку, поэтому
  // realpath модуля указывает в её `skills/`, где может быть старая копия скилла
  // (например, без описания `batch_call`). Рабочая директория — исходный
  // репозиторий, её `skills/` и есть актуальный источник. Кандидатура из cwd
  // принимается только в исходном чек-ауте; в GUI-бандле `process` отсутствует.
  try {
    if (typeof process !== "undefined" && typeof process.cwd === "function") {
      const cwd = process.cwd();
      const isDevCheckout =
        fs.existsSync(path.join(cwd, "src", "skill.ts")) &&
        fs.existsSync(path.join(cwd, "skills", SCHEDULER_SKILL_ID, "SKILL.md"));
      if (isDevCheckout) return cwd;
    }
  } catch {
    // Нет cwd — остаётся корень, вычисленный из расположения модуля.
  }
  return moduleRoot;
}

/**
 * Разбирает YAML-frontmatter простого вида (`key: value`).
 * Полноценный YAML не нужен: поддерживаем ровно те поля, которые пишем сами.
 */
function parseFrontmatter(raw: string): {
  meta: Record<string, string>;
  body: string;
} {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { meta: {}, body: normalized };
  }
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) return { meta: {}, body: normalized };

  const header = normalized.slice(4, end);
  const body = normalized.slice(end + 4).replace(/^\n+/, "");
  const meta: Record<string, string> = {};

  for (const line of header.split("\n")) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const value = match[2].trim().replace(/^["']|["']$/g, "");
    if (value) meta[match[1]] = value;
  }

  return { meta, body };
}

/**
 * Загружает скилл из пакета. Возвращает `undefined`, если файл недоступен —
 * плагин в этом случае просто не регистрирует скилл и продолжает работать.
 */
export function loadSchedulerSkill(): SchedulerSkill | undefined {
  const skillPath = path.join(packageRoot(), "skills", SCHEDULER_SKILL_ID, "SKILL.md");

  let raw: string;
  try {
    raw = fs.readFileSync(skillPath, "utf8");
  } catch {
    if (process.env.OPENCODE_SCHEDULER_DEBUG_SKILL) {
      console.error(`[agent-steward] Скилл не найден: ${skillPath}`);
    }
    return undefined;
  }

  const { meta, body } = parseFrontmatter(raw);
  const content = body.trim();
  if (!content) {
    return {
      id: SCHEDULER_SKILL_ID,
      name: meta.name || SCHEDULER_SKILL_NAME,
      description: meta.description || FALLBACK_DESCRIPTION,
      path: skillPath,
      content: FALLBACK_CONTENT,
    };
  }

  return {
    id: SCHEDULER_SKILL_ID,
    name: meta.name || SCHEDULER_SKILL_NAME,
    description: meta.description || FALLBACK_DESCRIPTION,
    path: skillPath,
    content,
  };
}
