# ADR-0056 — Word evidence is `coverage > 0`, not `bm25 > 0`

Date: 2026-12-11

Status: accepted

Extends ADR-0027 (coverage), ADR-0037 (empty-search diagnostics) and ADR-0052
(the stopword list). Changes no threshold.

## Context

The three floors (0.25 hook, 0.35 CLI/MCP, 0.72 HTTP/UI) are floors on relevance.
Under each of them the candidate pool said "shares a word" as `bm25Score > 0`.

`bm25Score` tokenizes the raw text (`tokenize`), function words included. The index
and `coverage` use `indexTerms`/`queryTerms`, which drop them. So a row that held
only `the`, `is` or `when` passed the candidate filter with a real number, and the
total (`0.6*relevance + 0.25*recency + 0.15*strength`) then carried it over the
loose floors.

Measured on a 14-row store, query "when does the billing deploy run?":

| floor | before | after |
|---|---|---|
| 0.25 | 4 rows, no shared content word, 0.62–0.76 | 0 |
| 0.35 | same 4 rows | 0 |
| 0.72 | 1 of them | 0 |

`coverage` was 0 for all of them. It was an extra way in, never a requirement.

## Decision

The candidate filter asks `coverageScore > 0` instead of `bm25Score > 0`:

```ts
const relevant = scored.filter(
  (s) =>
    s.coverageScore > 0 ||
    s.vectorScore >= VECTOR_FLOOR ||
    s.memory.pin === 1 ||
    s.memory.id === semanticTopId
);
```

`passes()` is left exactly as ADR-0037 wrote it.

## Why the filter, and not `passes()`

The first attempt put `&& s.coverageScore > 0` on the two numeric branches of
`passes()`. It fixed the same rows, but it also refused a row with **no shared word
and cosine 1.0** — vector evidence (`VECTOR_FLOOR = 0.95`) is a legitimate way to be
a match, and the numeric branch is where it lands. `tests/embedding.test.ts` caught
it: its fixture asks a zero-lexical query and reads the weight breakdown, and there
was no row to read.

Putting the test in the filter keeps the meaning of "is a match" in one place and
leaves every other admission path untouched: word evidence, strong cosine, pin, and
the partition's single best vector hit.

## The other candidate fix: filter function words inside `bm25Score`

That is where a function word *scores*: `bm25Score` tokenizes the raw text, and its
`df` map only holds terms `queryTerms` kept, so a stopword it does match gets the
maximum `idf` — the highest possible weight for the weakest possible evidence.
Filtering both sides there (`tokenize(q).filter(keep)`) is a two-line diff and
removes the defect at its source. It was measured before rejecting it:

- Every score moves. On the 778-row project store, five real queries: bm25
  0.923 → 0.359, 0.670 → 0.324, 0.970 → 0.404, and one row went 0.675 → 0.753.
  Dropping terms changes `tf` and the length normalisation at once, so the three
  floors no longer mean what they were calibrated to mean.
- The repo's own ruler falls. `tests/evidence-ruler.test.ts` — the CI gate for "is a
  gold row in the returned context" — goes from its 0.8 floor to **0.583** on the
  same fixture.
- It also rewrites the CJK denominator: `keep` drops `的`/`了` and the straddle
  bigrams ADR-0027 measured.

So that change is a rescoring of the whole index. It needs a full re-bench and new
floors, which is the opposite of a small gate fix. It stays open, on purpose, with
the divergence named: `bm25Score` scores function words, and admission does not
count them.

One consequence is accepted: a row that holds one real word *and* three stopwords
still scores above a row holding only the real word, because those stopwords carry
`idf` for a term the corpus never indexed. Admission is unaffected (the row must
hold the real word anyway); ranking among matching rows keeps the inflation. That is
a bench question, not a floor question.

## Consequences

- A row sharing only function words is no longer a candidate, so it is also no longer
  a near miss. The empty-search explanation then says "rows exist but none shared a
  term with this query", which is the true answer.
- The score path is unchanged for rows that do hold a query word: one row holding
  `run` still cleared 0.35 at score 0.47 in the measurement above, and still fails
  0.72. Recency and strength decide *rank* among matches, not admission.
- With a real embedder only the partition's best vector hit can carry zero-word
  evidence (the semantic-top margin). Two zero-overlap paraphrases still return one
  row, not two. Unchanged by this ADR, and measured on a NIM store: query "when do we
  push billing to production" reached "the invoice service is released on even
  Tuesdays" at bm25 0, vector 0.351.
- `tests/relevance.test.ts` pins the function-word case at 0.05/0.2/0.25/0.35 and
  asserts the real answer still returns. `tests/embedding.test.ts` keeps its
  zero-lexical query as the proof that vector evidence still admits.

## Also in this change

`NIM_DEFAULTS.model` moves from `nvidia/nemotron-3-embed-1b` to
`nvidia/nemotron-3.5-embed-1b`, same 2048 dims. NVIDIA retired the old model on
2026-11-23; every call answers `HTTP 410 Gone`, so a default naming it configured a
provider that could not embed. The Phase 0 benchmark numbers stay historical and are
not reproducible on the new model (docs/benchmarks.md already says so).
