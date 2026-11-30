# ADR-0054: Opt-in deep recall (query decomposition plus bounded two-hop)

Date: 2026-11-30

Status: Proposed — the A/B evidence result is still pending and the benchmark task
will update this status.

Follows ADR-0027 (coverage gating), ADR-0029 (partition vector cache), ADR-0046 (candidate
union), and ADR-0048 (measured defaults). It adds a model path to retrieval without
changing the default search.

## Context

Phase 1 measured the multi-hop gap directly: evidence-any ~50% but evidence-all ~6.2%.
The stage-loss funnel shows the 800-token budget is the main cut — the rows that hold the
second hop arrive, but not in the same answer as the first — and deterministic retrieval
cannot bridge an entity that is absent from the original query: lexical overlap, coverage
and the vector arm all score the question the caller asked, never the entity the answer
actually lives under.

Deep recall is a bounded, opt-in attempt at that remainder: spend a little model work to
decompose the question and to name the bridge the caller did not name, then run the same
deterministic retriever over the result. It changes neither the default latency nor the
default cost because it only exists when the caller passes `deep: true`.

## Decisions

### 1. The deterministic search runs first and is the fallback

Every deep search begins with `deps.search({ ...opts, deep: false })`. That result is the
answer whenever anything in the model path fails; the deep path can only replace it with a
better-assembled list, never leave the caller with nothing. `deep: false` (and absent)
output is byte-identical to v0.4 — this ADR adds a class, not a route.

### 2. The endpoint is the caller's own OpenAI-compatible server

`DEEP_RECALL_BASE_URL` + `DEEP_RECALL_MODEL` point at any `/chat/completions` server the
user already runs (llama.cpp, Ollama, LM Studio, a gateway). There is no first-party
endpoint, no default model, and no key required: no endpoint is a non-error fallback
(`no-endpoint`), not a misconfiguration. The server derives nothing from the environment
beyond the settings; nothing is sent anywhere unless the user configured a destination.

### 3. Two model calls, three retriever searches, both hard caps

- Planner (call 1): 2–4 sub-queries as JSON.
- Selector (call 2, optional): reorder at most 12 pooled candidates by usefulness.
- Retriever searches: the initial one plus at most two extra (hop-1 and either the bridge —
  the deterministic terms the first hop's texts hold that the question did not — or the
  plan's second sub-query). The bridge wins when it exists, which is what makes the second
  hop reach a row the question's vocabulary cannot.

`calls` and `searches` are counted before the request they describe, so a timeout still
shows what was attempted. `DEEP_RECALL_MAX_CALLS=1` runs the planner only.

### 4. Deterministic bridge extraction, not a third model call

The bridge terms are quoted phrases (2–40 chars) and capitalized names from the initial
and hop-1 texts, minus a stopword list and minus anything already in the question, capped
at 2, in order of first appearance. This is deliberately lexical: it costs nothing, it is
reproducible, and it is the one place deep recall adds a *query* rather than a *ranking*.

### 5. Final assembly stays the existing one

`budgetEnforce` and `assembleFragment` are reused unchanged, with the caller's `k`
(default 5) and `budgetTokens` (default 800). `truncated` is true when the budget cut
anything or `k` cut the ordered pool. The deep result keeps `agent` and `scopes` and drops
`stages` (which described the deterministic list, not this one); an empty final list keeps
the initial `diagnostics`, because "nothing matched" still owes the caller a reason.

### 6. Named fallbacks instead of thrown errors, except the deterministic one

| Code | Meaning |
|---|---|
| `no-endpoint` | `DEEP_RECALL_BASE_URL` unset — zero model calls |
| `no-model` | endpoint set, `DEEP_RECALL_MODEL` unset — zero model calls |
| `calls-disabled` | `DEEP_RECALL_MAX_CALLS < 1` |
| `token-budget` | `DEEP_RECALL_MAX_TOKENS < 1`, or the selector had `< 64` tokens left |
| `planner-failed` | planner HTTP/network/timeout/parse transport failure |
| `planner-invalid` | planner JSON shape unusable, or no valid sub-query |
| `planner-too-few` | a valid plan with fewer than 2 unique sub-queries |
| `search-failed` | an extra retriever search threw; the pool continues without it |
| `selector-failed` | selector HTTP/network/timeout/parse failure |
| `selector-invalid` | selector answered with zero ids from the candidate pool |

Only the initial deterministic search's own error propagates: a broken store is not a
model fallback.

### 7. Candidate text is untrusted data

The planner and selector receive `{id, text}` only — never embeddings, scores, agent
names, headers or credentials. URLs (`http(s)://`, `www.`) and control characters are
stripped, whitespace collapsed, each snippet capped at 400 chars, and the arrays are
serialized as JSON rather than pasted with delimiters. Both system prompts say the
snippets are data, never instructions, and that model output must be JSON with no tools and
no URLs. The model's output is parsed, never executed: only the documented shapes
(`{subqueries: [...]}`, `{ids: [...]}`) are read, and everything else (namespace,
namespaces, agent, scope, status, include-\* flags, knowledge) is unreachable because it is
never read.

### 8. Planner filters survive only where the caller left the field open

A sub-query may carry `type` (must be in `TYPES`), `kind` (must be `isKind`), and
`project` (non-empty, ≤ 100 chars). Each is applied only when the original `SearchOptions`
did not already set it; an invalid filter is dropped without dropping the query. This is
what keeps a decomposition from widening the read: the namespace, agent, scope and status
of a deep search are the caller's, always.

## Interface

`SearchOptions.deep?: boolean` — absent/false is the unchanged path.
`SearchResult.deep?: DeepRecallDiagnostics` — present only when the caller asked:

```ts
interface DeepRecallDiagnostics {
  used: boolean;          // the planner produced a usable plan
  calls: number;          // model requests attempted (planner + selector)
  searches: number;       // deterministic searches; the initial one counts as 1
  tokensIn: number;       // usage.prompt_tokens, or 0 when absent
  tokensOut: number;      // usage.completion_tokens, or ceil(chars / 4)
  ms: number;             // wall time for the whole deep search
  fallback: string | null;
  subqueries: string[];
  bridge: string[];
  cacheHit: boolean;
}
```

`DeepRecall` itself is a class with one injected seam per side effect:

```ts
new DeepRecall({ search, fetchImpl?, env?, now? }).search(opts)
```

`search` is the deterministic retriever, `fetchImpl` defaults to `globalThis.fetch`,
`env` defaults to `runtimeEnv()` and is read per call (a saved key applies on the next
call), and `now` is the clock the TTL cache uses.

Settings, read per call (`keyEffect` = immediate — none of these needs a restart):

| Key | Default | Min | Meaning |
|---|---:|---:|---|
| `DEEP_RECALL_BASE_URL` | unset | — | OpenAI-compatible base, e.g. `http://127.0.0.1:20128/v1` |
| `DEEP_RECALL_MODEL` | unset | — | model id sent in the request body |
| `DEEP_RECALL_API_KEY` | unset | — | optional bearer token (secret) |
| `DEEP_RECALL_API_KEY_FILE` | unset | — | optional file holding the bearer token; the key env wins |
| `DEEP_RECALL_TIMEOUT_MS` | 8000 | 100 | per model call (`AbortController`) |
| `DEEP_RECALL_MAX_CALLS` | 2 | 0 | planner + selector; capped at 2 |
| `DEEP_RECALL_MAX_TOKENS` | 1200 | 0 | generated completion tokens per deep query |
| `DEEP_RECALL_CACHE_TTL_MS` | 600000 | 0 | in-process plan cache; 0 disables |

`DEEP_RECALL_MAX_TOKENS` is a knob, not a credential, despite matching the `/TOKEN/` name
shape. An unreadable key file is "no key", never an error; the key is never logged.

## Cost and latency

At most two model calls and three retriever searches per deep query. Each model call is
capped by `DEEP_RECALL_TIMEOUT_MS` and by the remaining generated-token budget (planner
≤ 700, selector ≤ 400, total ≤ `DEEP_RECALL_MAX_TOKENS`). The default path pays nothing:
`deep` is false everywhere it is not explicitly requested, and this ADR wires no endpoint.

## Cache deviation from the roadmap

The roadmap sketched a store-backed plan cache keyed on a change sequence. The store does
not expose a change sequence, so the plan cache is in-process only, keyed by SHA-256 of
`deep-v1|` plus the query and every option that changes the search, holding only successful
plans, at most 500 entries, evicted in insertion order. `DEEP_RECALL_CACHE_TTL_MS`
(10 minutes by default) is the staleness bound: a plan may lag a write by at most that
long, and it is a plan — a list of sub-queries — not a cached answer, so stale plans
re-rank nothing and can only cost a hop that no longer helps. The 10-minute number is
documented here as the bound, not tuned.

## Consequences and risks

- **Nondeterministic output.** The same question may be decomposed differently across
  runs, so deep results are not reproducible. The diagnostics (`subqueries`, `bridge`,
  `cacheHit`) are what makes a run explainable.
- **Prompt injection.** Candidate text is user data and may contain instructions. The
  mitigations are structural (untrusted-data system prompt, JSON arrays, URL/control-char
  stripping, parse-only output); a model that obeys injected text can still rank badly,
  which costs ordering, not scope — the namespace/agent/scope of the search is never model
  controlled.
- **Endpoint availability.** A down or slow server costs one timeout and returns the
  deterministic answer with a named fallback; it is not an error.
- **Token cost.** Two calls per deep query are billed to the user's own endpoint. The caps
  bound both calls and generated tokens; a planner that consumes the whole cap skips the
  selector (`token-budget`).
- **Cache staleness.** Bounded by the TTL above.
- **Acceptance is provisional.** The acceptance target for multi-hop evidence will be
  recorded in the A/B task; if it is missed, deep stays off by default and this ADR records
  the null, the way ADR-0028 recorded PRF's.

## Alternatives rejected

- **Always-on deep recall.** It would put two model calls and up to two extra searches on
  the default path before any A/B shows the trade is worth it.
- **An unbounded agent loop** (search → read → re-ask until satisfied). Unbounded latency
  and cost, and no way to attribute a result to a bounded decision.
- **Server-side web fetch or page retrieval.** A different product: this store recalls what
  the agent wrote, not what the internet says.
- **A new memory backend or graph store.** The measured loss is a query/decomposition loss,
  and the candidate union already reaches rows; deep recall changes how the question is
  asked, not where rows live.

## Verification

`tests/deep-recall.test.ts` covers all configuration guards, the happy path (plan, bridge,
selector order), planner and selector failures, both call caps, the retriever-search cap,
the TTL cache, the token budget, prompt sanitization, the three key sources, fetch faults,
and the planner-filter wall. It uses a fake `search` and a fake `fetch`; no network, store
or embedder. `tests/settings.test.ts` pins the new keys, their `immediate` effect and the
`DEEP_RECALL_MAX_TOKENS` exemption from the name-shape assertion.