# Local AI routing and Local Lab

Translations: [English](LOCAL-AI.md) · [Русский](LOCAL-AI.ru.md) · [中文](LOCAL-AI.zh.md) · [Türkçe](LOCAL-AI.tr.md).

Local Lab is the kept local-model surface for the Hybrid Gate Router: probe what
is installed locally, recommend a model for this machine, check context/VRAM
fit, and report honest pass rates and economics from the durable ledger. It
feeds routing decisions (local vs cloud vs review); it never certifies a run —
only the objective Quality Gate does.

> **Release boundary (0.1.5, pivot 2026-12-22).** Shipped 0.1.5 still bundles the
> local triage assistant (notification classification), message summaries and
> related tooling under `manage_local_ai` / notification settings. Triage,
> summaries and notification delivery are legacy periphery removed in SCOPE-3/4.
> The target keeps only the routing parts below — probe, setup, status,
> recommendation, VRAM/context fit and economics — behind
> `manage_local_ai` (probe/setup/status in the 13–15 tool surface). Historical
> triage rules, shadow mode and delivery-latency notes from 0.1.5 remain in git
> history and are not target behavior.

## Kept modules (target)

| Module | Role |
|---|---|
| `src/core/local-model-probe.ts` | probe a local endpoint (Ollama / OpenAI-compatible) without assuming a model is ready |
| `src/core/local-model-setup.ts` | one-command local model setup hints/commands (`DEFAULT_SETUP_MODEL`, env hints) |
| `src/core/local-model-recommend.ts` | hardware-aware recommendation (`agent-steward.local-model-recommend`, schema v1) |
| `src/core/local-models-status.ts` | installed/resident models, pass rates and tokens/sec estimate from ledger facts |
| `src/core/local-models-economics.ts` | per-model/per-class economics report: known vs unknown cost kept separate, never fabricated zeros |
| `src/core/local-ctx.ts` | context fit: estimate prompt tokens, parse `ollama show`, suggest the next power-of-two context, block overflow before dispatch |
| `src/core/local-vram.ts` | VRAM arbiter and single-flight queue: pressure warnings, protected models, auxiliary-model selection, keep-alive |
| `src/core/doctor.ts` (routing part) | diagnostics that include the local-model probe result |

## How routing uses it

1. **Probe first.** If no local endpoint/model answers, routing falls back to the
   rules/capability map and cloud legs; a missing local model is `unknown`, never
   a fabricated local success.
2. **Fit check.** Context overflow and VRAM pressure are evaluated before a local
   leg is dispatched. Overflow is blocked with the same verdict in dry-run and
   live runs.
3. **Capability map decides.** Local eligibility comes from durable gate outcomes
   (`first_pass_rate`, decayed success; see [ROUTER.md](ROUTER.md)), not from a
   model's self-report.
4. **Economics stay honest.** Savings are estimates with methodology (see
   [SAVINGS.md](SAVINGS.md)); unknown cost stays unknown and is excluded from
   claims.

## Tooling (0.1.5 → target)

In 0.1.5 `manage_local_ai` manages triage settings and probes the model
connection. In the target surface it narrows to **probe / setup / status** for
Local Lab routing; triage modes, notification rules and summary delivery are
removed with the notification periphery. Local model runs still execute through
the kept invokers (Ollama / LM Studio and other local runtimes) under the same
worktree, write-scope and Quality Gate contract as cloud legs — see
[SAFETY.md](SAFETY.md) and [PIPELINE.md](PIPELINE.md).

## Limits

- A local model that cannot follow tool formats fails the objective gate; routing
  records the failure and escalates with an artifact instead of trusting prose.
- VRAM/context numbers are machine-specific measurements, valid only for the
  probed host at probe time.
- No local-first promise for open-ended work: delegation stays bounded and
  verifiable (see [FEATURES.md](FEATURES.md) limits).
