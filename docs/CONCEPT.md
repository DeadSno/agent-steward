# CONCEPT — Locally-first, verifiable orchestration of agent tasks

Translations: [English](CONCEPT.md) · [Русский](CONCEPT.ru.md) · [中文](CONCEPT.zh.md) · [Türkçe](CONCEPT.tr.md).

> Status: the north star of the **agent-steward** project. Any feature decision is checked against it.
> The system is hybrid: missions by trigger **or ad-hoc**, at the user's discretion.

## TL;DR

Local models are weak at open-ended creativity, but competent at limited,
verifiable work. Objective verification is cheap and reliable. Therefore: a cheap
local model attempts to do **the maximum verifiable work**; an objective gate
decides whether to accept or escalate to a costly cloud; every outcome teaches the
system — routing becomes more accurate, and local models become more capable
specifically for your tasks. Over time, the local setup becomes personal, private,
cheap, and increasingly intelligent labor.

This is the product. Everything else is peripheral, including the scheduler.

---

## 1. The Problem

For a developer who wants autonomous agent work, three bad options are available
today:

1. **Don't automate** — routine remains manual.
2. **Automate in the cloud** — tokens for every run, code leaves the premises,
   there is no control over what is executed and where it flows.
3. **Automate locally naively** — a weak model silently ships defects, crashes,
   duplicates; there is no trust, and the idea is abandoned.

The root of all three: **there is no layer that makes agent labor simultaneously
cheap, private, and verifiably reliable.**

- OpenCode gives agents, but not supervision: capability routing, objective gates,
  honest savings, a learning loop.
- Cloud orchestrators give scale, but not privacy and not local savings.
- Swarm frameworks give collaboration, but not reliability and not savings.
- Schedulers give scheduling, but not verification and not damage control.

The niche is empty: **locally-first, verifiable, compounding orchestration**.

## 2. Key Insight

The weakness of local models is not a verdict, but a limitation that architecture
circumvents:

- The local handles **limited, well-scaffolded, objectively verifiable**
  tasks. That is the bulk of real routine work.
- **Objective gate** (tests / lint / schema / diff-applies / command) is cheap and
  never lies. It lets the local take on the maximum number of tasks: defects are
  caught and escalated, not shipped to production.
- The gate's outcomes are **free annotation**: they teach routing and accumulate a
  gate-passed dataset for weight training.

Verification is not supervision, but an **economic and learning engine**.

## 3. What this is

**Framework-supervisor on top of OpenCode**: a local control plane that accepts
missions — **ad-hoc at the user's discretion or on a trigger/schedule** — breaks
them into steps with roles, assigns each step to **the cheapest capable executor**
(local → cloud only on gate failure), objectively verifies the result, honestly
accounts for savings, and compounds.

Metaphor: a foreman of a mixed crew. Cheap local apprentices do limited work under
inspection; expensive cloud specialists are called in only when the inspection
fails the apprentice; every inspection makes the apprentices better precisely in
your crafts.

You can summon the foreman by hand at any time — he does not live inside the
calendar.

## 4. Goal and acceptance criteria (north star)

Four pillars — **Reliable, Private, Cheap, Compounds** (table below). This is an
independent list of system properties, not a priority formula.

The priority formula in case of conflict is a different thing:
**reliable > private > cheap > short-term features**. Its last member is
**not the fourth pillar**: it is what is sacrificed first. The fourth pillar
"Compounds" is not opposed to "short-term features", but accumulates because
short-term features are deferred. `explore` is a controlled investment of
"cheap-today" into "compounding-tomorrow".

| Pillar | What it means | Metric |
|---|---|---|
| **Reliable** | zero silent failures / double runs / fake-done / repo corruption \| trust-инциденты = 0; гейт независим и tamper-evident; полнота аудита |
| **Private** | control plane, data, audit, triage are local | % of inference/data local; cloud-egress only explicit and logged |
| **Cheap** | local covers the maximum gate-able tasks | net savings (minus verification/escalation/overhead), local share, escalation rate |
| **Compounds** | success rate and savings grow under the user | local success_rate and first_pass_rate trend ↑, adapter eval-lift, scaffolding growth |

One-sentence goal: **the developer hands AI agents their routine — cheaply, privately, reliably, whenever they want or on a schedule — and their local setup works better and cheaper each week, specifically for their tasks.**

## 5. Capabilities (what it does)

- **Mission** = goal + scope + explicit acceptance criterion (gate). Without a criterion —
  not a mission, but a lottery.
- **Hybrid inputs**: ad-hoc (tool/CLI/GUI/RPC), internal (chain, DAG,
  retry, escalation), registered (cron, once, file, git, mcp-event, webhook).
  Registration in the OS scheduler is **optional**.
- **Decomposition** into steps/roles (planner → implementer → reviewer …).
- **Capability-aware routing (3 layers)**:
  - **Layer 1 — static rules (0 tokens, instant):**
    ```json
    {
      "read_file": { "transport": "direct", "executor": "local" },
      "write_file": { "transport": "direct", "executor": "local" },
      "run_tests": { "transport": "direct", "executor": "local" },
      "apply_diff": { "transport": "direct", "executor": "local" },
      "github_create_pr": { "transport": "mcp", "executor": "local" },
      "jira_update_task": { "transport": "mcp", "executor": "cloud" }
    }
    ```
  - **Layer 2 — Capability Map (0 tokens):** SQLite `task_type → model /
    success_rate / first_pass_rate / avg_attempts / avg_cost / avg_time /
    last_10_runs`. Trained on gate outcomes, with decay of older data.
    High reliability → local; low → cloud or review.
  - **Layer 3 — local model (only decomposition and ambiguity):**
    the model does not route every step.
  - **Escalation on gate failure — by rule, without model involvement.**
- **Reliability instead of a binary outcome**: "passed on the first attempt" ≠ "on the third";
  first_pass_rate and average attempt count participate in routing.
- **Objective verification** (keystone): failure → escalation / retry / rollback;
  never "done" on the agent's word. The gate is **always hard**.
- **Gate integrity**: gate files and commands are outside the agent's write-scope; the snapshot and
  hash of gate inputs and policy are recorded at startup and verified before the verdict.
  Flake/infra outcomes do not train the map. Shadow/canary — for routes and adapters,
  not for artifact acceptance.
- **Artifact freshness**: an objective gate must prove the report belongs to *this* run —
  stamp (run id) and period in the artifact, freshness of the file, and a hash ledger that
  blocks yesterday's byte-identical copy. A green exit code without that proof is not success.
- **Deferred external effects**: before the gate the agent declares intents
  (`effect_intents`), rather than performing irreversible actions. Application — only
  after pass; on failure — discard or compensation.
- **Mission security contract**: the risk class is compiled into an executable
  policy (allow/deny, egress, mandatory gates, budget) **before** execution.
- **Honest economics**: savings ledger (net counterfactual accounting for escalations,
  verification, and overhead), tokens/cost per step and model.
- **Full audit**: who, which tool, which file, when, why escalated. Ledger — tamper-evident (hash chain), not a security boundary.
- **Learning loop**: capability map → scaffolding/few-shot from successful decisions →
  eval-harness → shadow → canary → (staged) LoRA on a gate-passed dataset.
- **Autonomy by choice**: ad-hoc or scheduled; survives a reboot; doesn't fork;
  doesn't hang; leases/locks/timeouts/budgets.

## 6. Execution loop (its tasks)

1. Accept the mission: goal + scope + gate spec + **security contract**;
   compile the policy (risk class → allow/deny + egress + mandatory
   gates + budget); approval, if the risk class requires it.
2. Break down into steps, assign roles (local model — only here).
3. **Step routing**: static rules → capability map accounting for reliability
   (first_pass_rate, attempts, decay), local-first, explore capped.
4. **Context compilation**: assemble a bundle for the window of the selected
   model and token budget — scaffolding/few-shot from ledger + repo-map.
   Rebuild on escalation.
5. Execute the step: capability issuance for the step (TTL), least privilege,
   worktree/sandbox; external effects — intents only.
6. Run a **hard, independent, tamper-evident, flake-aware** gate.
   - Pass → apply the intents → ledger (savings + example + provenance) →
     update the map.
   - Fail → escalation / retry / rollback within the live budget; escalation
     returns to step 3.
7. Assemble the mission artifact (diff/PR from worktree, report, audit trail).
8. Report honestly: net savings, success rate, first_pass_rate, escalation
   rate, overhead.
9. Update routing/eval; periodically — fine-tune the adapter (staged, opt-in).

Steps 3–6 — an internal loop for each step of the mission.
Cross-cutting layers: telemetry (span per step), live budget, audit, durable state.
Human review / approval — **a type of gate**, available at any step; a pause
does not consume compute.

## 7. Architecture (layers)

```
[ ВХОДЫ-АДАПТЕРЫ ]
  ad-hoc:      run_mission / CLI / GUI / RPC        ← без регистрации в ОС
  внутренние:  chain / DAG / retry / escalation     ← без регистрации в ОС
  registered:  cron / once / file / git / mcp / webhook
        │
        ▼
[ MISSION RUNTIME — ядро ]
  intake: цель + scope + gate-спека + safety → компиляция политики + бюджет
        │
  createRun (durable, trigger_kind)
        │
  planner: декомпозиция на шаги/роли
        │
  router: capability-карта + reliability → локаль first; explore capped
        │        │ эскалация → возврат к router
        │        ▼
        │   [ облачные модели (fallback) ]
        ▼
  context compilation: окно модели + бюджет токенов (scaffolding + repo-map)
        │
  executor: OpenCode-агенты, capability issuance (TTL), worktree/sandbox
            внешние эффекты → intents (не применяются)
        │
  GATE: hard, независимый, tamper-evident, flake-aware   ← keystone
        │ pass                          │ fail
        ▼                               ▼
  применить intents → ledger      escalate / retry / rollback
        │
  learning: карта → scaffolding → eval → shadow/canary → LoRA (staged)
        │
  control plane: локальный, приватный, аудит, dashboard

[ РЕГИСТРАЦИЯ ТРИГГЕРА — опционально ]
  Task Scheduler / crontab / launchd — только для registered-входа
```

Objects: **mission** — a unit of work; **task** — a mission template + trigger (optional); **launch** — a durable execution of a mission.

The same lifecycle as an event storm — actors, domain events from `MissionRequested` to `MissionPassed`/`MissionFailed`, and the escalation/budget hotspots — is mapped in [EVENT-STORMING](./EVENT-STORMING.md).

Local-first means **control plane and routing**; inference is a hybrid.
Privacy = data/audit/management are local, not "no cloud tokens at all."

## 8. Boundaries (what it is NOT)

- Not an open-ended AGI-swarm: missions are bounded, with an explicit acceptance criterion.
- Not a replacement for a capable cloud model on hard problems: the cloud is an escalation.
- Not a cancellation of human review of critical work: the gate raises the floor, not the ceiling.
- Not cloud SaaS and not multi-machine: a local control plane, one machine.
- Not a "planner plugin": scheduler/notifications/analytics are triggers and plumbing.
- **Not "just a planner"**: an ad-hoc mission without a schedule is a full-fledged entry.
  Registration in the scheduler OS is optional; its unavailability does not block the core.

## 9. Soul: flywheel

More tasks → more local attempts → more gate outcomes → a more accurate
capability map and more examples → **examples are injected into context** → higher
local first_pass_rate → more savings and stronger adapters → even more tasks
worth driving through local.

The key link: examples don't just accumulate, they are **used** (context compilation).
Without it, the flywheel doesn't turn.

## 10. Hardware reality (a constraint accounted for in the design)

The target starting configuration is consumer-grade (e.g., RTX 3050 8 GB,
16 GB RAM). Hence:
- inference locally: QLoRA/quantized 3–8B;
- training: only QLoRA 3–4B, low-rank, on an accumulated gate-passed dataset,
  in batches, not online;
- staged upgrade: first scaffolding/routing (cheap, immediately), weights — when
  the dataset and hardware allow;
- context compilation is mandatory: a small window is not a reason to decline a task.

LP-1.1/1.2 fix the dataset criteria and the mandatory offline-eval: the repository
stores a versioned snapshot and a symbolic reference to the weights of the external pipeline.
Online training is forbidden at the format level; adapter inclusion is possible only
after comparing metrics with a previously fixed baseline.

The design does not depend on specific hardware: the capability map and gates work on
both weak and strong local machines; only the share of tasks that local handles changes.

## 11. How we'll know we've arrived (definition of done for concepts)

The vertical slice works end-to-end and is measurable:

1. **ad-hoc** mission with an explicit gate and safety contract is accepted, the policy is compiled, and the mission is decomposed — **without registering in the OS scheduler**;
2. steps are routed locally-first via the capability map, taking reliability into account;
3. the gate objectively verified; a failure was escalated/rolled back without silent failures; irreversible did not occur before pass;
4. the ledger showed honest net-economics and escalation rate;
5. the learning-loop updated the capability map, stored an example, and **reused** it;
6. parity: the same spec through the registered entry yields the same route and verdict;
7. over a fixed set of tasks over N weeks: local success_rate and first_pass_rate ↑, net-economics ↑ with unchanged quality (eval did not degrade).

When 1–7 is reproducible — the concept is achieved; everything further = scale.

## 12. Open questions / risks (honestly)

- Quality of the local verdict on borderline tasks → rules/thresholds and
  shadow mode, not blind trust in the model.
- Cost of verification → take into account in net economics, cache it.
- Explore can waste effort → capped explore budget, bandit by task type.
- The dataset for weights accumulates slowly → staged training, don't promise
  online-LoRA.
  LP-1.2 adds an offline candidate (`buildLoraAdapterCandidate`,
  `evaluateLoraAdapter`, `promoteLoraAdapter`): a drop in success_rate or
  first_pass_rate of more than 0.02 or in net economics of more than 1 USD
  blocks inclusion. Weights are created by an external pipeline; the repository
  stores only a reference and the gate decisions.
- LP-1.3 adds a shadow mode: inclusion is recorded with a zero traffic share
  (`LORA_SHADOW_TRAFFIC_SHARE`), moving to canary mode with a 5% share requires
  comparing metrics against the baseline, and a rollback zeroes both shares and
  restores the baseline snapshot. Based on the measured snapshot from 25.11.2026
  (183 rows, 122 cases, success_rate 0.2593, first_pass_rate 0.4208, net 2.3389
  USD including the cost of verifications $0.244) full traffic was not
  enabled: training remains staged, online learning is prohibited.
- ST-51 links this rollout to the capability map: adapter records live under the
  key `adapter:<id>` with a reference `offline://adapter/<id>`, and eval-lift
  affects the route only through the shadow mode — the base goal and 0% traffic
  remain unchanged. The transition shadow 0% → canary 5% goes through
  `gateLoraCanary`, and a gate failure gives a rollback and a saved command to
  restore the baseline (CONCEPT §10).
- Prompt-injection even with a gate → gate + audit + allowedTools as the floor;
  external content is untrusted by default; critical — to a human.
- **Reward hacking**: the agent edits tests/gate → when creating a task
  `src/core/gate-integrity.ts` records a snapshot of gate inputs (hook
  command/file, prompt, timeout) in `PLUGIN_DIR/gate-snapshots/` with SHA-256;
  both wrappers check the hash immediately before the gate runs. A mismatch or a
  missing snapshot → fail-closed: the gate is not executed, the launch is
  considered an error.
  A mandatory test attack (gate command/hook substitution) is in `npm test` and
  in CI on Windows, macOS and Linux. The measure protects the **gate
  definition**, not the repository sources that the gate checks. Therefore ST-119
  adds a second layer: both wrappers take SHA-256 of all gate files by masks
  (tests, `*.test.*`, `*.spec.*`, ESLint/Biome/TS/Vitest/Jest/Playwright
  configs) before the gate starts and compare them again after a successful gate
  via `gate-integrity.ts gate-files-verify`. Changing any file from the masks
  gives the verdict `suspicious-pass`: history remains `partial` with an explicit
  marker, the ledger `gate_outcomes` receives a separate verdict (it does not
  fall into the objective metrics `pass`/`fail`), the dashboard and
  `get_analytics` show the flag, and the diff is written to quarantine
  `PLUGIN_DIR/gate-quarantine/` and is never applied automatically. Masks are
  overridden by `AGENT_STEWARD_GATE_FILE_MASKS`; allow-paths
  `AGENT_STEWARD_GATE_ALLOW_PATHS` do not apply to this check, otherwise an
  own test edit would again pass unnoticed. Rights outside write-scope remain a
  plan; `gate_outcomes` with a hash chain is implemented
  (ARCH-1.2/1.3: `prev_hash` + `row_hash`, `verifyGateOutcomeChain()`), this is a
  tamper-evident audit, not a security boundary. Status: ✅ (gate snapshot,
  gate-files snapshot, `suspicious-pass` + quarantine, ledger chain).
- **Irreversible before verdict** → deferred effects (intents) and compensation.
- **Hash-chain ledger** — tamper-evident audit, **not** a security boundary;
  the boundary is rights and isolation.
- **Dependencies under hypotheses** → reuse existing things first; a new
  engine/DB only with proven necessity.

## 13. Development strategy: from plugin to framework

### 13.1 Local intelligence

Maximum verifiable work on local models with companionship. The objective gate is cheap and does not lie, so local is directed to the maximum number of tasks: defects are caught and escalated. Gate outcomes — free labeling.

### 13.2 Multi-agent orchestration

Role-based decomposition of missions into steps. Each step goes to the cheapest capable executor; the cloud only when the gate fails.

### 13.3 Continuous improvement of the Control Plane

Existing functionality (scheduler, DAG, matrices, Quality Gates, GUI, audit) — a foundation of trust, not a separate product. It is developed alongside the core.

### 13.4 Path to universality

- **Stage 1 (current):** deep integration with OpenCode V1 and V2 — one package, dual export, shared core.
- **Stage 2:** extraction of the mission runtime, independent of the OS scheduler, and an execution layer abstraction (Agent Executor Interface).
- **Stage 3:** a universal orchestration framework, compatible with any agent via MCP or standard APIs; interoperability — through stable formats (pipeline YAML, SQLite ledger) and MCP, not through conformance to others' layer schemas.

The 1.0.0 scope horizon and the v0.1.0 release definition of done are fixed in [VISION-SCOPE.md](../VISION-SCOPE.md);
the current-state snapshot against that scope is recorded in [CHANGELOG.md](../CHANGELOG.md).

### 13.5 Hybrid Gate Router — the adopted bet (2026-12-12)

The product bet, accepted by the owner on 2026-12-12, is a **hybrid gate router** between local and cloud models — not a scheduler, and not an all-in-one agent product. The core loop:

1. **Local attempt first**, in an isolated worktree of the target repository, with the cheapest executor that plausibly fits the task class.
2. **Objective gate decides.** The verdict taxonomy is `pass | fail | flake | infra_fail`; only a stable `fail` escalates. The local model never suppresses, never self-certifies.
3. **Cloud escalation by artifact.** The cloud step receives the attempt bundle — bounded diff, gate log excerpt with failing test names, forbidden gate-file/write-scope masks, prior attempts summary — and **fixes the artifact** instead of re-solving the task. The same gate re-verifies.
4. **Every outcome teaches the router.** Features of the attempt (repository, languages, tool preset, context size, VRAM residency, gate presence, sensitivity, deadline) are recorded with the verdict; the next route is chosen from measured first-pass rates and *full* cost, not from a prompt classifier.

Success is a Pareto claim against the always-cloud baseline on the owner's own task corpus: retain ≥95% of the always-cloud gate-pass quality at lower **full cost** — tokens plus gate compute plus retries plus the double-pay of escalated attempts. Measuring that curve is phase HYB-0 of the roadmap; if it does not converge, the hybrid thesis is narrowed to the task classes where it does, or paused. Scheduling, notifications and dashboards are triggers and plumbing around this loop (§8), and their expansion is frozen until the HYB-0.2 baseline exists. The flywheel (replayable gate-passed dataset, staged offline LoRA with shadow → canary → rollback) is phase HYB-4 and is gated on the measured Pareto result — never on benchmark marketing. Executors are universal: OpenCode is one harness among CLI harnesses (claude-code/codex/gemini/cursor), dsh/ACP, local Ollama/LM Studio and generic HTTP providers (DeepSeek, GigaChat, any compatible endpoint via HYB-3.5); no HYB task may hard-depend on a single vendor.

## 14. Product for people (not for sale)

- **User sovereignty.** Data is local and exportable; routing is overridable; training is disableable; no accounts, SaaS, or telemetry.
- **Scenario freedom.** You can live without schedules, you can live with schedules, you can mix. One-off work does not require task registration.
- **Honesty.** "Saved $X" — a conservative estimate with methodology alongside; metrics are reproducible from the ledger. The term is tamper-evident, not tamper-proof.
- **Low barrier.** Runs on modest hardware, safe by default, understandable defaults, documentation in several languages.
- **Durability.** Boring technologies, few dependencies, stable formats, migration discipline: after years it still runs.
- **Openness.** Open pipeline and ledger formats, a recipe library, a skill ecosystem — the community expands without a maintainer.
- **A floor, not a ceiling.** The gate and approval raise the minimum bar of quality and security; critical decisions remain with a human.

---

### 14.1 Evidence baseline (live API, ST-104.3)

Project health metrics must never be quoted without a count, a date and a source.
Verified 2026-12-10T08:58:13+03:00 with `gh api` against the GitHub REST API for
`DeadSno/agent-steward` (source: `GET /repos/DeadSno/agent-steward/pulls?state=closed`
and `GET /repos/DeadSno/agent-steward/issues?state=open`, paginated):

| Metric | Verified value | Source / date |
| --- | --- | --- |
| Merged pull requests | 12 | GitHub REST API, 2026-12-10 |
| Merged by external contributors | 10 (`dependabot[bot]`, `giftofsky`) | GitHub REST API, 2026-12-10 |
| Open issues (excluding PRs) | 0 | GitHub REST API, 2026-12-10 |
| `open_issues_count` | 2 — both are open PRs #19 and #21, not issues | GitHub REST API, 2026-12-10 |

Earlier snapshots reported 11 merged / 9 external and `open_issues_count=1`
(PR #18); that window ended before PR #18 was merged (2026-12-02) and before
PRs #19/#21 were opened. Compare only matching periods; `open_issues_count`
includes pull requests on GitHub and must not be read as an issue count.

---

*Any change in the repository that does not move at least one pillar of §4 and
does not align with §8 — is not a goal, but noise.*
