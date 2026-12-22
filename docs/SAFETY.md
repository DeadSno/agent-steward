# SAFETY — mission security contract

Translations: [English](SAFETY.md) · [Русский](SAFETY.ru.md) · [中文](SAFETY.zh.md) · [Türkçe](SAFETY.tr.md).

> Step 1 of the v2.1 cycle. Principle: **product for humans** — don't break the repo, don't merge
> data, don't ruin it. Pillar order: reliable > private > cheap > features.
> The contract is the same for **ad-hoc**, internal, and registered launches.
> **Target boundary (pivot 2026-12-22, shipped 0.1.5).** Kept in the target: risk classes, compiled tool policy, per-step capability/secrets, worktree + write-scope guard, objective Quality Gates with gate-integrity checks, budget/circuit-breaker, artifact escalation (diff + gate log + failing tests, fix-not-redo), durable audit/ledger and kill switch for ad-hoc/delegated attempts. Legacy 0.1.5 periphery removed in SCOPE-3/4: OS scheduler/registered launches, `approval` gate/channels/notifications (`§8`), GUI/dashboard views, Docker/SSH runners (frozen). Approvals and deferred-effect intents below describe the shipped contract until their removal; the target relies on bounded worktree scope + objective gates + human review through the calling agent, not a notification center.

## 1. Risk classes

| Class | What it does | Examples | Default |
|-------|-----------|---------|---------|
| **R0** read-only | Read-only, no network and no writes | analysis, report, review | allowed |
| **R1** network-read | Reading plus `webfetch`/`websearch`; Quality Gate promotes R0 to R1 | document search, read-only API checks | allowed |
| **R2** edit / subagent | File writes and launching subagents; shell is forbidden | code editing, boilerplate, delegation | **approval + deferred ambiguous effects** |
| **R3** shell / legacy | Arbitrary shell commands (including destructive and egress) | `reset --hard`, deploy, sending outwards | **approval + explicit opt-in** |

The class is determined by the **actually available tools** (`classifyRiskClass`
in `src/core/permissions.ts`), not by the mission description. External effects, egress, and
blast-radius are an additional layer on top of tool-scope (sections 2 and 5).

## 2. Policy compilation (coercion, not declaration)

```
risk R2 → allowedTools:  [read, edit, glob, grep, webfetch, websearch, write, subagent]
          deniedTools:   [shell, question]
          egress:        runtime-allowlist (runEgressGuarded), не поле конфига OpenCode
          requiredGates: [tests, lint, approval]
          effects:       deferred (intents)
          budget:        из контракта
```

- Enforcement — existing `permissions` / `OPENCODE_CONFIG_CONTENT` for tool rights; `egress` is not an OpenCode schema field and applies only at the execution level (`runEgressGuarded`) and in auditing.
- `policy_hash` is written to the ledger; changing the policy mid-mission → `fail` + audit incident.
- External policy engines (OPA/Cedar) are not used at this stage: single local machine, few dependencies.

## 3. Capability issuance per step

- The agent receives **scoped config for exactly one step**, not for the mission.
- Secrets — short-lived injection of only those used (`collectSecretNames`), cleanup after the step.
- No long-lived tokens in the task environment.

## 4. Isolation levels

| Level | Mechanism | When |
|---------|----------|-------|
| 1 (opt-in: `worktree: true`) | git worktree | R0/R1, when enabled for the task |
| 2 | OS-jail: filesystem/process limits | R1 with untrusted content |
| 3 | Docker runner (0.1.5 opt-in, frozen) | R2/R3, untrusted dependencies; Docker/SSH runners are frozen in the target (HYB/SCOPE) |

**Worktree does not protect against network/API/database** — therefore the next section is mandatory.

## 5. Deferred external effects

1. Before the gate, the agent does **not perform** an irreversible action, but writes `effect_intents`.
2. The gate checks the artifact and the validity of intents (policy, egress, blast-radius).
3. `pass` → application, marking `effects_applied_at`.
4. `fail` → discard; partially applied — compensation (saga).

So "locality" really limits damage, not just file conflicts.

## 6. Blast radius

- Work in a worktree; the main tree is not touched until acceptance.
- A one-off worktree is deleted after the run; leftovers older than a day are purged, the sidecar without a working copy is cleaned, other people's directories and fresh runs are not touched.
- Push to protected branches is forbidden; limits on the number of files and diff size.
- Opt-in guards (W-3): shell `command` and/or `semantic` conditions (`filesExist`/`filesMissing`, `branch` glob, `changedPaths` in `changedSince..HEAD`); any error or unmet condition — the run is skipped (fail-closed), visible status `skipped` — in W-4.
- The reason for the skip (e.g., `PL-121: another task is already running in the checkout`) is preserved in durable history as `skipReason` and available via the run/history API and CLI report (`get_history` / `/api/history?skipReason=PL-121` and the dashboard badge are 0.1.5 legacy views). Fail-open-lock remains unchanged: a skip remains a skip, not a lock error.
- Egress only via an explicit allowlist; everything goes to the audit log.
- Destructive commands are forbidden without explicit permission in the contract.

## 7. Mission budget (live)

```yaml
budget:
  maxUsd: 0.50
  maxTokens: 200000
  maxMinutes: 30
  maxEscalations: 2
```

The counter is maintained in durable-run and accounts for **verification and escalations**. When approaching the limit, routing offers a cheaper model or `review`;
exceedance → circuit-breaker, status `review`, escalation artifact (0.1.5 also sent a notification; notifications are legacy and removed in SCOPE-3/4).

## 8. Approval matrix (0.1.5 legacy boundary)

> Target note: interactive approvals, pause/resume human comments and notification channels are **0.1.5 legacy** and removed in SCOPE-3/4. In the target, delegation is bounded by write-scope/worktree, objective Quality Gates and budget; stable failures escalate back to the main agent/caller with an artifact (diff + gate log + failing tests) instead of waiting on a notification approval. The table documents shipped 0.1.5 behavior for migration and for the still-supported legacy R2/R3 paths until removal.

| Condition | Required |
|-----------|----------|
| R0 / R1 in worktree | none |
| R2 (external effect) | approval + deferred effects |
| R3 (destructive / egress) | approval + explicit opt-in |
| Budget exceeded | stop + review |
| Capability map yields `review` | queue to a human with evidence |

`approval` is a **gate type**. Execution — on an existing pause with injections:
a paused mission **does not consume compute**, the human's comment is delivered to the step on resume.

## 9. Least privilege and untrusted content

- Task permission policy (`hybrid` by default) is a floor, not a ceiling.
- Gate files and gate command are outside the agent's write-scope.
- External content (web, issues, PR) is untrusted by default: prompt-injection is treated as a threat.
- Secrets are masked in logs, history, and audit.

## 10. Kill switch

- Mission stop at any time; the worktree rollback is clean, intents are discarded.
- A global scheduler pause stops new **registered** launches (0.1.5 legacy scheduler subsystem; removed in SCOPE-3/4);
  ad-hoc missions can be launched even during a scheduler pause (these are different subsystems) and are the only target launch path.

## 11. Ad-hoc missions (AB-8)

An ad-hoc/delegated launch (`run_mission` / target `run_task_now`, CLI `agent-steward run`, MCP primary; 0.1.5 also GUI/RPC) builds the same `RunContext` as a registered task: the `hybrid` policy by default,
`allowedTools` / `deniedTools`, Quality Gate, and timeout are passed to the wrapper,
and the result is written to `runs` / `run_steps` with `metadata.adHoc = true`. No entries are created in Task Scheduler, launchd, or crontab. One workspace — one active mission: a parallel launch in the same directory is rejected. `dryRun` shows the plan and route without creating a run. Stable objective failure returns an escalation artifact to the caller for a scoped fix pass instead of a blind redo.

## 12. Write-scope guard (SC-1.2)

Edit/write actions are allowed only within a **write-scope** task — by default this is the task's working directory/worktree (`process.cwd()` or an explicit `baseDir`). The guard in `src/core/permissions.ts` (`checkWriteScope`) resolves the path before checking and rejects any parent segments `..`: `path.resolve` could stitch them back into an allowed path and hide an attempt to escape.

- **Deny by default.** An absolute path outside `allowedRoot` and outside explicit
  `extraRoots` is forbidden (`reason: outside-denied`), even if the `hybrid`/`legacy`
  policy allows the `edit` tool.
- **Explicit opt-in.** Exit is allowed only if `allowOutside: true` is set in the
  scoped config (`reason: outside-allowed`) or the root is added to `extraRoots`. The
  policy is normalized once and flows into `compilePermissionPolicy` and
  `resolvePermissions`; it is **not** written to `OPENCODE_CONFIG_CONTENT` (there is
  only `$schema` and `permissions` per QW-4), because `writeScope` is not an OpenCode
  config key.
- **Audit of every decision.** `src/core/audit.ts` (`recordWriteScopeDecision`,
  `runWriteScopeGuarded`) writes to `audit_log` the actions `write_scope.denied`
  (refusal, `..` bypass, invalid path), `write_scope.allowed_outside` (explicit exit),
  `write_scope.allowed` (normal hit inside the scope) and
  `write_scope.conflict` (competing claims). Details pass through
  `redactAuditDetails`, so secrets in paths and parameters do not reach the log. On
  refusal the action is not executed (`status: "denied"`).
- **Parallel worktrees (DEEP-2).** A write claim is a triple
  `worktree/session/id`. `detectCompetingWriteClaims` in `src/core/worktree.ts`
  normalizes the worktree path, deduplicates claims and deterministically selects the
  first pair of distinct claims for one worktree; the order of delivery does not affect
  the result. `checkWriteScope` checks the conflict **before** path analysis and returns
  `reason: conflicting-claims` with both claims. A conflict is deny by default:
  `allowOutside`/`extraRoots` do not clear it. A repeat of the same claim is idempotent.
  The `write_scope.conflict` event contains `conflict.first`, `conflict.second`,
  `conflict.worktree`, `conflict.reason` and `claimIds` — by identifier of each side.
- Gate files and the gate command remain outside the write-scope task (§9): the guard
  does not replace process isolation, but makes an attempt to write outward visible.

Regression tests: `test-permissions-policy.mjs` (deny by default, explicit allow,
rejection of `..`, audit event, claim conflict and its audit).

## 13. Invariants (checked by tests)

1. A mission without a gate spec is not accepted.
2. A mission without a safety contract receives a safe-default (R1, worktree, budget).
3. R2/R3 do not start without approval.
4. The agent does not receive an instrument forbidden by the compiled policy.
5. Gate file/command substitution is detected: the wrapper verifies the snapshot and input hash of the gate before launch and fails closed (`gate-integrity.ts`). This is detection before the verdict, not absolute rights isolation: the gate catalog lies outside the task's write-scope, but files would not be protected from a user-privileged process.
6. An irreversible action is impossible before `pass`.
7. Exceeding the budget stops the mission.
8. Every verdict, escalation, and application of effects is recorded in the audit.
9. **An ad-hoc mission goes through the same policy, budget, and gate as a registered one.**
10. **An ad-hoc mission does not create records in the OS scheduler.**
11. **A write outside write-scope is forbidden by default; every exit is audited.**
12. **Competing write requests for the same worktree are forbidden by default; both sides of the conflict are recorded in `write_scope.conflict`.**
