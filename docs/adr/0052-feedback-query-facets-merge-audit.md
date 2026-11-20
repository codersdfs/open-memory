# ADR-0052: Explicit usefulness, query-side facets, merge, and the audit

Date: 2026-11-19

Status: Accepted

Follows ADR-0051 (rules promotion), ADR-0046 (facet index), ADR-0040 (curated writes),
ADR-0028 (PRF's measured null), and ADR-0048 (bucket prefilter). Implements improvements
1–6 from the 2026-11-19 recall review in one pass.

## Context

The store's remaining accuracy gap is multi-hop (34%, evidence reaches the context 13%
of the time) and, behind it, a measurement gap: nothing distinguished "gold row never
reached" from "gold row reached and cut by the gate/budget". In parallel, the only value
signal was `reinforce`, which fires because a row was *returned*, so decay, hotness and
promotion all treated exposure as usefulness. Triage listed duplicate groups but never
folded them, promotion was a manual command, and `doctor`/`stats` could not answer "why
doesn't it remember" without re-running LoCoMo.

## Decisions

### 1. Stage counts, not a new harness (`SearchResult.stages`)

`explain` now also returns `{candidates, relevant, passedGate, afterMmr, afterBudget,
returned}`. `candidates - relevant` is the query/arm loss; `relevant - passedGate` is
the floor's; the rest is MMR, budget and `k`. The bench reads this instead of guessing,
and the happy path pays nothing (the field is absent without `explain`).

### 2. A wider vocabulary on the query side only (`deriveQueryFacets`)

The facet arm measured null because 143/152 questions derived zero facets: the write
path's derivation is deliberately strict (backticks, handles, titles, CamelCase,
acronyms, paths). Queries now additionally mint entities from quoted phrases, capitalized
phrases and single capitalized words outside a question-word stoplist. The index is
unchanged — widening the *write* side would trade precision for reach on every row; a
query is a question, and a question naming "Memory Service" deserves to reach
`entity:memoryservice` without that entity being minted from prose.

### 3. Explicit feedback is its own table and its own signal

- `memory_feedback(id, memory_id, verdict, at)` — append-only, beside `curation_drops`
  rather than a fifth `memory_events` kind, because SQLite cannot widen a CHECK
  constraint in place and the history table is promised never to be rewritten.
- `useful` moves strength +0.03 and the use clock; `unhelpful` moves strength −0.05
  (floored at 0). Small on purpose: the vote is a *label*, the numbers are a nudge.
- Surfaces: `POST /memories/:id/feedback`, CLI `ai-memory feedback <id>
  --useful|--unhelpful`, MCP `memory_feedback`.
- Promotion reads it: one explicit `useful` is evidence for a single-use note, and
  `unhelpful > useful` vetoes a row the retrieval loop would otherwise promote.
  Retrieval stays a weak prior, never truth.

### 4. Promotion rides maintenance

`runMaintenancePass` runs decay, then `runPromotion({apply:true})` (additive: tag +
importance floor, never a kind rewrite or delete), logs the count, and records it in
`last_maintenance_result` (`"N archived, N pruned, N promoted"`). A failed promotion
costs one log line; the decay half already committed.

### 5. Merge is an explicit second opt-in

Triage still lists merge groups by default. `apply && merge` folds each group into its
oldest eligible row (never pinned, durable, draft, or knowledge), soft-deleting the
rest with a `merged:<keeper>` tag and a `triage:merge` history reason. Reversible by
`restore`; no text is rewritten and no row is purged. `--apply` alone does not merge:
sweeping junk and choosing which twin survives are different promises.

### 6. Retrieval health in `/stats?full=1`

`auditRetrieval` reports never-retrieved count/ratio, hot rows (`useCount ≥ 10`),
promoted rules, explicit useful/unhelpful totals, and rows retrieved but never voted
on. It reads the vote table, so "returned a lot" and "proven useful" stay distinct.

### 7. Query stopwords and the CI evidence ruler

The ruler and the stopword list landed together because the ruler found the
problem. `coverage`/`bm25Score` divide by the query's terms, and the question words
(`how`, `long`, `are`…) were in that denominator: "how long are staging logs
retained" asked five words, so a row holding the three that carry evidence covered
0.6 against a 0.75 floor and the question returned nothing. Matching the rest of
the evidence ruler was unaffected; adding interrogatives, auxiliaries, pronouns and
possessives to `LATIN_STOPWORDS` fixed it (10/12 → the two remaining misses are true
bridges: no shared content word between question and answer row). The list is
applied to the index and the query alike, so the subset invariant is unchanged.

`tests/evidence-ruler.test.ts` is the CI-sized `bench/evhit.mjs`: twelve fixture
questions over a decoy corpus, the shipped threshold/k/budget, and a floor on
"is any gold row in the returned context" (0.8 overall, 0.6 multi-hop). It also
asserts the stage counts are monotone and that `stages` is absent without
`explain`.

## What was deliberately not done

- **`MEMORY_BUCKET_PREFILTER` default-on.** The prefilter is exact, but enabling it by
  default also enables the write-path pending marker, which ADR-0048 measured as the
  feature's only cost ("off costs nothing"). Changing a documented default needs a
  write-path measurement first; the read-side remains opt-in.
- **A fourth candidate arm / graph store.** Decision 1 exists so the next arm is chosen
  from the actual loss split instead of another plausible-sounding experiment.
- **Auto-merge without `--merge`.** Direct duplicates are cheap to fold; "these two
  sentences are the same claim" is a judgement, and a judgement gets a second flag.

## Verification

`npm run lint` and `npm --prefix ui run typecheck` clean; `tests/feedback.test.ts`
covers vote movement/refusal, promotion veto and positive evidence, audit counts,
merge dry-run/apply/pin-skip, and query-side derivation; `tests/evidence-ruler.test.ts`
is the CI evidence gate. Full suite: 1014 passed, 7 skipped. The MCP tool-list pin and
the maintenance result string were updated to the new contracts.
