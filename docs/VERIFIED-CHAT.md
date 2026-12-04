# Verified chat (S-5, Detail 3.19)

Translations: [English](VERIFIED-CHAT.md) · [Русский](VERIFIED-CHAT.ru.md) · [中文](VERIFIED-CHAT.zh.md) · [Türkçe](VERIFIED-CHAT.tr.md).

A chat answer is delivered to the user **only** if it comes with verifiable
evidence. Without evidence — a polite refusal, and the answer text does not go
into the result or the CLI output. This is a "respond only with proof" policy, not
an attempt to make the model be honest by promise.

Public API: `verifyChatAnswer(input, options?)` from `agent-steward/core`
(source — `src/core/verified-chat.ts`). The module is pure: it does not read a DB, disk,
network, does not run commands and does not import `@opencode-*`.

## Decision format

```json
{
  "kind": "verified-chat",
  "version": "1.0",
  "format": "agent-steward.verified-chat",
  "methodologyUrl": "https://github.com/DeadSno/agent-steward/blob/main/docs/VERIFIED-CHAT.md#methodology",
  "delivered": true,
  "answer": "The answer that can be shown",
  "refusal": null,
  "accepted": { "gates": 1, "sources": 0, "recipes": 0 },
  "evidenceCount": 1,
  "reasons": []
}
```

| Field | Meaning |
| --- | --- |
| `delivered` | `true` only when the answer is delivered |
| `answer` | The answer text or `null` on refusal |
| `refusal` | The refusal reason or `null` |
| `accepted.gates` | Accepted objective gates |
| `accepted.sources` | Accepted source references |
| `accepted.recipes` | Accepted gate-passed recipes (S-4) |
| `evidenceCount` | How much evidence was presented |
| `reasons` | Why evidence was accepted/rejected; empty on success |

## Evidence kinds

### `gate` — objective gate

```json
{
  "kind": "gate",
  "source": "test-open-spec.mjs",
  "command": "node test-open-spec.mjs",
  "passed": true,
  "objective": true,
  "recordedAt": "2026-11-24T10:00:00.000Z",
  "commit": "9db0d75"
}
```

Only `passed: true` **and** `objective: true` are accepted, with non-empty
`source`/`command`, a valid ISO date and (if provided) a hex commit of at least 7
characters. This is the strongest evidence kind: the decision was made by code.

### `source` — source reference

```json
{
  "kind": "source",
  "source": "docs/OPEN-SPEC.md",
  "locator": "#methodology",
  "quote": "The verbatim quote the answer is based on.",
  "checkedAt": "2026-11-24T10:05:00.000Z"
}
```

Requires a path/URL, an anchor or line number, a verbatim quote and an ISO check date.

### `recipeId` — gate-passed recipe

If `recipeId` is provided, `verifyRecipe()` from the S-4 library is called. A recipe
counts as evidence only when its YAML is valid and the declared gates
have objective confirmations. Example: `recipeId: "open-spec"`.

## Refusal policy

- no accepted evidence at all — refusal;
- **any** presented evidence is invalid — a full refusal (no partial
  trust in unverified input);
- `objective: false` (the model's self-assessment) is not counted as evidence;
- an unknown evidence kind, an empty recipe, a broken date or an incorrect
  commit — refusal;
- `options.minEvidence` (default `1`) sets the threshold for the number of accepted
  evidence items; an invalid value is a validation error.

On refusal `answer` is `null`, and the reason comes from the first `reasons`. In the CLI
the reason is printed to `stderr`, and the answer text is not printed at all.

<a id="methodology"></a>

## Methodology

1. The answer is formulated and the evidence it is based on is listed.
2. Each evidence item is checked by form and by objectivity (gate),
   or by the presence of a path/anchor/quote (source), or via `verifyRecipe()`.
3. If all evidence is accepted and their number is not below the threshold — the answer
   is delivered; otherwise — a reasoned refusal without the answer text.

### Honest limitations

- The verifier **does not re-read the source** and does not prove that the quote
  actually exists in the file at the specified anchor. It checks the structure of
  the evidence. That is the caller's responsibility; for a hard check
  use an objective gate with a command.
- Evidence is a snapshot as of the `recordedAt`/`checkedAt` date, not a guarantee that
  the code from that commit is still current.
- A recipe from S-4 is verified against the recorded evidence, not by
  re-running its gate command.
- The module does not call the model and does not know whether the answer text is substantively true:
  it checks the presence and quality of **justifications**, not the semantics.

## CLI

```bash
agent-steward chat verify answer.json --json
agent-steward chat verify answer.json
```

Exit codes: `0` — the answer is delivered, `1` — refusal/broken data, `2` — invalid
arguments. The file is a JSON object with the fields `answer`, `evidence` and an optional
`recipeId`.
