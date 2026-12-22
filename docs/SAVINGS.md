# The "Saved $" counter

Translations: [English](SAVINGS.md) · [Русский](SAVINGS.ru.md) · [中文](SAVINGS.zh.md) · [Türkçe](SAVINGS.tr.md).

The dashboard and `get_analytics` in 0.1.5 show a **"Saved"** KPI. It is an **estimate**,
not an accounting fact: the amount is labelled as an estimate and links to this
page.

> **Release boundary (0.1.5).** The target surface keeps the ledger-based estimate as
> a lightweight CLI/usage report (`get_usage`) for the cost ledger of delegated
> attempts. Dashboard, `get_analytics`, the dashboard What-If block and `self_analysis`
> are legacy 0.1.5 consumers removed in SCOPE-3/4; the formulas and honesty rules
> below stay authoritative for every kept consumer.

## Methodology

The counterfactual is built from the durable ledger (`runs` + `gate_outcomes`
in SQLite); run history (`history`) is used only for run counts and task names.

**B-2 — durable source (2026-12-09, live `agent-steward` DB; AUDIT-1.5 snapshot
2026-12-08).** Retention (`DEFAULT_RETENTION_DAYS = 30`,
`DEFAULT_MAX_RECORDS = 5000`, `src/core/retention.ts`) prunes only `history`.
On 2026-12-09 the live DB had `history=17`, `runs=559`, `gate_outcomes=402`, so
an estimate based on history alone is incomplete. `saved$`, `spent$` and
`netEconomyUsd` in ANALYTICS, weekly compounding and the local-models dashboard
card therefore come from `runs` joined to `gate_outcomes` (`tokens`, `cost_usd`,
`model_version`, `route_reason`). One run is one estimate record; tokens and
cost of all its gates are summed; gates whose `route_reason` matches
`/escalat/i` are excluded. Old gate rows with no tokens/cost are **not**
invented — they contribute nothing. The window is the same for all three
consumers; `sources.ledgerConsistency` reports `history / runs / gate_outcomes`
counts for that window.

```
ledgerSavingsRecords(runs, gateOutcomes, { days }) → SavingsRecord[]
buildLedgerConsistency({ runs, gateOutcomes, history, days }) → report
```

1. Records from the analysis window are taken, except unfinished ones
   (`status = "running"`).
2. A run enters the estimate when it **has tokens** (`tokens > 0`) and **has no
   recorded cost** (`costUsd` empty or `0`). Usually this is a local model (Ollama)
   or an already paid subscription: tokens were spent but no money was charged.
3. For each such run a hypothetical cloud cost is computed:

   ```
   saved = tokens / 1000 × referenceCostPer1kTokensUsd
   ```

4. The total is summed across every run in the window and broken down by task
   (top 10 by savings).
5. Objective gate/eval checks are a real cost. Each check is keyed by a stable
   SHA-256 hash of `gate + prompt + inputs`; identical inputs are charged once,
   different inputs are charged separately. The cache is bounded (256 entries,
   oldest-first eviction), so memory cannot grow without limit. The default
   estimate is **$0.002 per unique check** (`VERIFICATION_COST_PER_CHECK_USD`).

   ```
   netEconomyUsd = savedUsd - totalCostUsd - verificationCostUsd
   ```

   The old counter reported `savedUsd - totalCostUsd`, which overstated the
   benefit by ignoring verification. `netEconomyUsd` is now the honest figure:
   repeated checks with identical input are not double-charged, so caching
   improves the result instead of hiding a cost.

The default reference price is **$0.01 per 1k tokens** (a mix of input and output
from a mid-tier cloud provider), the constant
`CLOUD_REFERENCE_COST_PER_1K_TOKENS_USD` in `src/core/savings.ts`. Runs with a
recorded cost do not enter the savings: money was already charged for them, so
there is nothing to compare.

## What the estimate does not account for

- prompt caching, discounts and batch pricing;
- the difference between input and output token prices;
- runs without tokens (for example a pure shell run): there may be no savings at
  all;
- runs where the cost was not recorded by mistake rather than because it was zero —
  such records inflate the estimate.

Verification cost **is** accounted for (step 5), including the cache of repeated
checks; only its per-check price is an estimate. `honestEconomy` in
`self_analysis` uses the same `netEconomyUsd` formula as `report.savings`.

So the counter answers "how much would this cost in the cloud at the reference
price", not "how much money came back to the account".

## What-If models and prices

> **Legacy 0.1.5.** The dashboard "what if every run used model X" block and its
> `get_analytics` payload are removed with the dashboard in SCOPE-3/4. The price
> lookup below is kept as reference for the cost ledger and routing comparisons.

The dashboard block "what if every run used model X" in 0.1.5 does not rely on a fixed
model list any more. Both the list and the prices come from OpenCode itself:

1. **Available models** — `opencode models`, i.e. exactly the models configured
   on this machine (providers, keys, local Ollama models). Models that already
   appear in the run history go first; after them there is one model per
   distinct price level (cheapest, middle, most expensive), at most five
   entries in total.
2. **Prices** — the models.dev catalogue that OpenCode caches in
   `<cache>/opencode/models.json` (`cost.input` / `cost.output`, USD per 1M
   tokens). History does not split tokens into input and output, so the
   estimate uses the average of the two prices.

Price lookup order: `OPENCODE_SCHEDULER_MODEL_PRICES` (JSON) → OpenCode
catalogue → built-in table → $3 per 1M tokens. Local providers (Ollama,
LM Studio) and `*-free` models cost zero.

| Variable | Meaning |
| --- | --- |
| `OPENCODE_SCHEDULER_WHAT_IF_MODELS` | explicit JSON list, replaces the selection |
| `OPENCODE_SCHEDULER_MODEL_PRICES` | explicit prices, for example `{"openai/gpt-4o": 2.5}` |
| `OPENCODE_SCHEDULER_MODELS_CACHE` | path to another `models.json` |
| `OPENCODE_SCHEDULER_MODEL_SOURCE=static` | never call OpenCode, use built-in values only |

If OpenCode is not reachable, the block falls back to the built-in list and
prices, so the dashboard keeps working.

## API

In 0.1.5 `get_analytics` returns `report.savings`; the target `get_usage`/CLI report
reuses the same object shape. The target API is `get_usage`; `get_analytics` is the
0.1.5 legacy RPC name.

| Field | Value |
| --- | --- |
| `kind` | always `estimate` |
| `savedUsd` | estimated savings, USD |
| `runs` | runs in the counterfactual |
| `tokens` | tokens in those runs |
| `actualCostUsd` | recorded cost of the same runs (usually 0) |
| `totalCostUsd` | recorded cost of all runs in the window |
| `verificationCostUsd` | cost of unique gate/eval checks in the window |
| `verificationCache` | `{ checks, unique, hits, misses, evicted, costUsd, receipts, costPerCheckUsd, maxEntries }` |
| `netEconomyUsd` | `savedUsd - totalCostUsd - verificationCostUsd` |
| `referenceCostPer1kTokensUsd` | reference price |
| `methodologyUrl` | link to this page |
| `byTask` | breakdown `{ taskName, runs, tokens, savedUsd }` |

### Auditable receipts (DEEP-1)

Every check produces a `VerificationReceipt` in `verificationCache.receipts`:
`index` (order of submission), `key` (SHA-256 of canonical gate/prompt/inputs),
`decision` (`hit`, `miss` or `evicted`), `costUsd` (0 for a hit) and
`evictedKey` for an eviction. Both `verificationCache` and `netEconomyUsd`
are reproducible from these receipts via `recomputeSavingsFromReceipts()`;
`test-budget.mjs` asserts `recompute(receipts) === report.savings` on a fixed
fixture and that a tampered receipt breaks the invariant.

The methodology is verified against fixed data in `test-savings.mjs` (including
the verification cache and net-economy regressions) and `test-budget.mjs`
(ANALYTICS exposure and MCP/RPC wiring in 0.1.5).
