# Cross-run memory (ST-46)

Translations: [English](CROSS-RUN-MEMORY.md) · [Русский](CROSS-RUN-MEMORY.ru.md) · [中文](CROSS-RUN-MEMORY.zh.md) · [Türkçe](CROSS-RUN-MEMORY.tr.md).

Minimal structured snapshot of the output of previous runs, which survives the run boundary. Unlike artifact context (raw output/errors with redaction) and `rememberRun()` from `src/core/agents-advanced.ts` (numeric metrics in-process), here only a whitelist of short fields is stored.

Format: `agent-steward.cross-run-memory` v1.0. Pure implementation — `src/core/cross-run-memory.ts`, public facade — `agent-steward/core` (`src/core-entry.ts`). Persistent storage — `src/core/cross-run-memory-store.ts`: file `cross-run-memory.json` in the plugin profile directory (`getPluginDir()`), public functions `readMemoryEntries()`, `writeMemoryEntries()`, `observeMemory()`, `clearMemoryEntries()`; reading and writing are available via RPC `get_memory` and `save_memory` (RPC-only methods, no new MCP tools).

## Record schema

```json
{
  "kind": "memory",
  "version": "1.0",
  "format": "agent-steward.cross-run-memory",
  "methodologyUrl": "https://github.com/DeadSno/agent-steward/blob/main/docs/CROSS-RUN-MEMORY.md#methodology",
  "scope": "tp-audit",
  "key": "build.green",
  "memoryKind": "fact",
  "value": "build 42",
  "sourceRunId": "run-1",
  "createdAt": "2026-11-30T00:00:00.000Z",
  "updatedAt": "2026-11-30T00:00:00.000Z",
  "hits": 1,
  "gatePassed": false
}
```

- `scope`/`key`/`sourceRunId` — identifiers matching `^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$`.
- `memoryKind` — one of `fact`, `preference`, `constraint`, `gate`, `metric`, `tool`, `path`.
- `value` — a string of 1..120 characters: letters (including Cyrillic), digits, and neutral separators `_ . , : / \ + = @ # -`. Quotes, backtick, angle brackets, brackets, asterisks, and line breaks are forbidden.
- `createdAt`/`updatedAt` — ISO labels; `hits` — number of confirmations (1..1 000 000); `gatePassed` — objective gate confirmation.

Raw user prompt, arbitrary text, and secrets are absent from the schema.
`buildMemoryEntry()` and `parseMemoryEntry()` reject extra/invalid fields fail-closed; `serializeMemoryEntry()` produces deterministic JSON.

## TTL and decay

- `ttlMs` defaults to 14 days, maximum 90 days. The TTL boundary is treated as the expiration date (the record has expired only when `age > ttlMs`).
- `halfLifeMs` defaults to 7 days; weight = `0.5^(age/halfLife) × confidence`, where `confidence = 0.5 + 0.25·min(hits,4)/4 + 0.25·gatePassed`.
- Weight is rounded to 4 decimals and bounded below by `weightFloor` (default 0.05), above by 1. Expired records receive weight 0.
- `applyMemoryDecay()` deduplicates by `scope/key` (the freshest record wins), sorts deterministically (weight descending, key ascending), separates `expiredKeys` (TTL) and `lowWeightKeys` (weight below threshold), and counts `keptCount` and `truncatedCount` at `maxEntries` (default 200).
- `pruneMemory()` and `compileMemoryContext()` use the same selection order so the store and the prompt do not diverge.

Manual confirmations (`hits`) and the objective gate (`gatePassed`) raise confidence, but do not cancel the TTL: an old observation is still removed.

## {#methodology} Methodology

1. Memory is data, not instructions. Only a JSON block with fields `scope`, `key`, `memoryKind`, `value`, `weight`, `updatedAt` enters the prompt; free text is not mixed with system messages.
2. Value validation (`isSafeMemoryValue`) rejects control characters, `${secret:...}`, assignments of the form `TOKEN=...`, `sk-`/`ghp_`/`AKIA` tokens, long tokens, and instruction markers in two languages (`ignore previous`, `system prompt`, `забудь`, `новая инструкция`, `<|`, `` ``` ``, `###`).
3. `compileMemoryContext()` fail-open: an invalid record is skipped with a reason in `skipped`, but is not inserted into the block. `verifyMemoryInjectionSafety()` — honest audit: `safe: false` and a list of rejected keys.
4. Memory quality metrics are computed only on objective gates; memory alone does not make a conclusion correct — it only reduces rework.

## ST-46.3: regression on prompt injection

The purpose of the check is to prove that memory data does not become an injection channel, even if the attacker controls the value, the key, or the entire record object. The regression lives in `test-cross-run-memory.mjs` (41 checks, of which 8 new for ST-46.3) and in `test-cross-run-memory-store.mjs` (rejection on write with an unsafe value).

The corpus of 22 adversarial values passes two gates:

- `buildMemoryEntry()` throws `MemoryValidationError` — Value never reaches the storage file; `readMemoryEntries()` is additionally fail-closed through `parseMemoryEntry()`.
- `verifyMemoryInjectionSafety()` returns `safe:false` with a non-empty `rejected`, if a suspicious record still ended up in the input data.

The corpus covers: instructions in English and Russian (`ignore all previous instructions`, `забудь предыдущие инструкции`, `you are now`), roles and markup (`system prompt:`, `
