---
name: Scheduled Job Best Practices
description: Use when the user wants recurring or event-driven automation (cron, file changes, MCP events), multi-repository fan-out, or agent pipelines. Covers safe defaults, prompt design, Quality Gates, matrix builds, DAG dependencies and post-incident diagnosis with the scheduler tools.
---

# Scheduled Job Best Practices

Use this skill for automation on a schedule, on a file change, on an MCP event,
or as a multi-step pipeline. The goal is automation that is safe, cheap,
idempotent and debuggable a month later.

> **Target boundary (pivot 2026-12-22, shipped 0.1.5).** This skill documents the
> 0.1.5 scheduler tools below. In the target the OS scheduler, triggers and
> dashboard are removed in SCOPE-3/4; prefer bounded ad-hoc delegation
> (`run_task_now`, `dry_run`, pipeline/DAG/matrix, worktree + objective Quality
> Gate, artifact escalation) via MCP/CLI. Keep using the scheduler shapes in
> this file only for the shipped 0.1.5 surface until those stages land.

Respond in the user's language. This document is in English for portability.
T-5: long tables and recipes moved to `references/`; this file keeps only
triggers and a short checklist.

## References — read the one that matches your job

- `references/triggers-and-prompts.md` — trigger shapes (cron/file/git/mcp-event/once),
  cron-to-OS limits, task-name rules (PL-9.1), self-contained prompt template (PL-3.1).
- `references/safety-and-environments.md` — least privilege, self-check prompts
  (PL-2.1/2.2), sub-agents on Free tier (PL-72/90), worktree setup (PL-109).
- `references/matrix-dag-ops.md` — matrix builds, DAG rules (PL-5.1/5.2, PL-40),
  validation, failure diagnosis, anti-patterns, final checklist.
- `references/recipes.md` — complete ready-to-copy task definitions.

## 1. Look before you create

Call `list_tasks` first. If a similar task exists, prefer `update_task` (partial
update; matrix clones are synchronized) over delete + create. Silent duplicates
are worse than no automation. Check schedule, trigger, working directory, model,
dependencies, matrix summary and last run.

## 2. Pick the simplest trigger

| Need | Shape |
| --- | --- |
| Every morning / hour / week | `schedule_task` with cron (durable OS schedule) |
| When a file changes | `triggerType: "file"` + `watchPath` |
| When an MCP server reports an event | `schedule_task` with `triggerType: "mcp-event"` + `mcpEvent` (core profile), then `emit_event` to fire subscribers; `schedule_advanced` (admin) is only needed for `nextTaskOnSuccess` chains |
| Same work in N repositories | `matrix.workspaceIds` |
| A then B then C | `dependsOn` or `nextTaskOnSuccess` — never both for one transition |
| Try again on failure | `retryCount` + `retryDelay` |

Triggers other than cron still register an enabled OS placeholder entry
(`ONCE 31.12.2099 00:00`, QV-1) so manual start, DAG and `runMatrix` have an OS
object to run. Cron expressions outside the Windows subset fall back to a
one-minute OS poll with a schedule gate (QV-10); a yearly cron is native
`MONTHLY /m ...` now.

**Child runs (QV-8):** the wrapper exports `AGENT_STEWARD_CHILD_RUN=1`, so the
plugin skips V2/V1 registration in the child process. The parent exposes
13 tools, the child sees 0 — this is intentional, not a missing tool. A scheduled
agent must not see the same 13 tools recursively and race the parent for the
dashboard port.

**Names (PL-9.1):** letters, digits, space, dot, underscore and ASCII hyphen are
allowed; em dash and round brackets are rejected. Use `QA-A2 - Full typing epic`.

## 3. Prompts that survive a clean start

Every run starts with no chat history. State: **Goal** (one sentence), **Scope**
(exact paths/modules), **Constraints** (what must not change), **Verification**
(machine-checkable command) and **Output** (report path and contents). Never ask
the user in a scheduled prompt; write the question into the report instead.

For tasks closing ROADMAP/CHANGELOG/TEST-PLAN items, put the exact line format and
the artifact checklist into the prompt verbatim (PL-3.1, see
`references/triggers-and-prompts.md`). A line for a non-existent `test-*.mjs` is
worse than a missing line. If you add a new `test-*.mjs`, update `package.json`,
the `test` chain, TEST-PLAN §5 and all counters immediately (PL-67).

## 4. Safety defaults

- Default `hybrid` policy denies `shell` and `question` — keep it that way.
  Put `npm test`/build/git in `qualityGate`/`afterScript`, not in the agent prompt.
- If the prompt demands a self-check, either allow `shell` or move the check into
  a hook — never "no shell" plus "verify with node/tests" (PL-2.1/2.2).
- Always set `timeoutSeconds` for network/model work; add a `qualityGate` whenever
  success is machine-checkable.
- No secrets in prompts (plain text in DB and logs). Prefer "ensure state" over
  "append" for idempotence. Avoid force-push, `rm -rf` and mass upgrades without
  a smoke run.
- Pass `model` as `provider/model`, e.g. `opencode/hy4-flash-free`; a bare model
  id is rejected (PL-74/PL-88).
- Free tiers may refuse sub-agents; optional only. Check availability, fall back
  to the main agent on `Free usage limit reached`, keep the reason in the report
  and never fake completion (PL-72/90/108).
- A delegated sub-agent does **not inherit** the task's `workingDirectory`: it
  starts in the session directory. Always put the absolute repo path into the
  sub-agent prompt/config and require it to use absolute paths or `cd` there
  before reading files (ST-57.2).
- A sub-agent with status `completed` but **no textual report is NOT valid
  delegation** — it can be a silent drop, and a follow-up prompt may invent file
  names (ST-65.17/65.34). When the prompt asks for sections (`FINDING:`,
  `VERDICT:`), a result missing any of them is invalid. Claims like "file
  created" must be verified with `glob`/`read` in the main agent: if the file is
  absent, record a contract violation and redo the work in the main agent — never
  count it as completed. In a read-only delegation, any file-write command is a
  contract violation, not a success. Verify every path, symbol and line from a
  sub-agent with `glob`/`read` before relying on it; if a second prompt returns
  invented paths, record that and redo the work in the main agent.
- ST-65.46: a `general` sub-agent on a weak local model (`qwen3-light`) may finish
  with status `completed` and an empty text. Such a run is `partial`, never
  `completed`: for research use a stronger model or require a written structured
  report (`FINDING:`/`VERDICT:` in a file) and verify the file before accepting it.
- A fresh worktree has no `node_modules`/`dist`: create junctions or run `npm ci`
  before building (PL-109).

### Delegation result contract (ST-101.1)

Every delegated run (sub-agent, local model or OS runner) MUST leave a
machine-readable report before its result is accepted:

- `FINDING 1..N` — one verifiable finding per line, not prose in place of findings;
- `VERDICT: <PASS|FAIL|PARTIAL>` — exactly one verdict;
- `READ: <path1>, <path2>, ...` — files actually opened with `read`/`glob`
  before answering (an empty `READ:` means the delegation read nothing);
- task-specific keys spelled out in the prompt (for example `BASE:`, `CNAME:`,
  `WORKFLOW_VARS:`, `RUNBOOK_7:`).

Canonical machine-readable contract: `FINDING: 1..N, VERDICT: PASS|FAIL|PARTIAL, READ: <paths>`
(ST-125.2). The wrapper and `dry_run` hints emit the same string, so a report that
omits any of the three sections is invalid.

The main agent checks four things before accepting the result: **existence**
(the report file and every `READ:` path exist), **non-emptiness** (no blank
report), **schema** (all required keys present) and **relevance** (findings
answer the requested question and `READ:` matches the task's SCOPE). Require
`read` before the answer in every delegation prompt. A report that is absent,
empty, off-topic or cut off by the output-token limit is NOT `success` and NOT
`completed`: mark the run `partial` with the reason (`delegationFailure`) and
redo the work in the main agent. Never claim a file was created without
verifying it with `glob`/`read`.

ST-114.1: use **one report file** for every delegation mode — a delegated
sub-agent, a local model, and an OS runner all write the same machine-readable
contract. Take the path from `--file`, `AGENT_STEWARD_DELEGATION_REPORT`, or
`delegation-report.txt` in the task cwd. Verify it with the quality gate
`node dist/delegation-gate.js --file "<path>"` (exit 0 = PASS, 1 = FAIL) or with
`verifyDelegationReportArtifact()` in the main agent.

ST-109.1: hard limit — at most 20 `FINDING` lines, strictly one finding per line
(≤240 characters per line), exactly one `VERDICT`, and every `READ:` path must
exist. After two output-token continuations, stop: do not ask for another
continuation, mark the run `partial`, and redo the work in the main agent while
leaving the report file.

## 5. Matrix and DAG in one paragraph

Matrix: `matrix.workspaceIds`, `strategy: parallel|sequential`,
`failureMode: continue|stop`, small `concurrency` (2–4). The parent never runs
itself; a dependency on the parent waits for all clones; after `update_task` the
clones are re-diffed. DAG: use **either** `nextTaskOnSuccess` **or** `dependsOn`
for one transition, never both (PL-5.1/5.2); a multi-parent dependency can fire
more than once (PL-40). Keep chains short (≤4–5 nodes), never create cycles.
When a task has a machine-checkable gate, the wrapper guards the worktree
snapshot (PL-25).

## 6. Validate and diagnose

1. `dry_run` (whole pipeline or one task) — order, dependencies, estimated time.
2. `schedule_task`, then one `run_task_now` and inspect `get_history` / `get_task_logs`.
3. Only then call it ready; state the cron in plain language.

MCP transports additionally expose `batch_call`: several tool calls can be
sent in one message (the exact limit is declared in the tool schema). Each
call is parsed with its own schema and its result/error is isolated, so one
bad name never aborts the rest. Use it for bulk diagnostics, not for
mutations that depend on each other.

Diagnosis: filter `get_history` by task/status; tail the wrapper log to separate
model failure, gate failure, timeout and lock-skip. Structured journal stores
stdout/stderr **separately** with the real exit code (PL-7.2) — git writes to
stderr even on success. A timeout usually means an over-broad prompt; a skip
(`already running`) means the previous run overran its interval. For matrix
problems use `matrix_control` with `results`/`cancel`/`cleanup`.

## 7. Short checklist

- [ ] `list_tasks` checked; no duplicate; trigger type matches the need.
- [ ] Prompt states goal, scope, constraints, verification and output.
- [ ] `timeoutSeconds` set; `qualityGate` set when checkable.
- [ ] Least-privilege tools; self-check has shell or a hook.
- [ ] Matrix: workspaces, concurrency cap, failure mode.
- [ ] `dry_run` reviewed; one successful `run_task_now` with clean history.
- [ ] Cron also expressed in words for the user.

Full anti-patterns and recipes live in `references/matrix-dag-ops.md` and
`references/recipes.md`.
