# ADR-0051 — Rules promotion, and making recall prefer proven knowledge

Status: accepted (2026-11-19)
Supersedes: nothing. Extends ADR-0016 (archive-first lifecycle), ADR-0021 (kind
decides retention), ADR-0037 (empty-search diagnostics) and ADR-0040/0041 (the write
gates).

## Context

The store had two independent judgements and no bridge between them:

- **At write time**, `kind` says why a row might deserve to survive (ADR-0021), and
  curation + the write gate price it (ADR-0040/0041). This is a guess from wording.
- **After write time**, `strength`, `useCount` and `lastUsedAt` accumulate on every
  retrieval (R2, ADR-0016 amendment). This is evidence of what actually helped.

Nothing consumed the evidence to change what a row *is*. A `note` that answered the same
question every week stayed a note, aged out on the note window, and never reached the
brief; a `decision` nobody ever read stayed durable by assertion. The recall side had the
mirror problem: among rows that matched a query, ordering by weighted coverage then the
hybrid score let a row the write gates had already demoted (`curation:*`) win on recency
and reinforcement, and gave no preference to the rows that had proven useful. That is the
"recall does not always pull useful info" report in its concrete form.

The constraints that shaped the answer: zero model calls, deterministic, additive, and
reversible. This repository has already measured what happens when a new arm widens the
candidate pool into a fixed token budget (ADR-0028: PRF lost 4 evidence points), so a new
retrieval arm was the wrong shape. The missing piece was a value signal on rows that were
already candidates.

## Decision

**1. Promotion is a lifecycle pass, not a write rule.** `src/core/lifecycle/promotion.ts`
scores every live, non-knowledge row from evidence that already exists:

| term | weight | why |
|---|---|---|
| usage (`log1p(useCount)` saturated at 5) | 0.40 | the strongest evidence; log-saturated so a hot week cannot bury a steady month |
| `strength` | 0.25 | reinforcement's own number, and the one decay reads |
| `importance` | 0.20 | the write-time judge keeps a minority vote |
| durable kind | 0.10 | the claim already survived write-time review |
| pin | 0.05 | an explicit human "keep this" |

Evidence gates admission to the diff before the score matters: a pin counts by itself, a
durable kind needs one retrieval, everything else needs `RULE_MIN_USES` (2). A row below
the floor is not a rule no matter how recently it was written.

**2. A promotion is a tag and an importance floor, never a rewording.** `apply: true`
appends the plain tag `rule:promoted` and raises `importance` to `RULE_IMPORTANCE` (0.8)
through `updateMeta`. The kind is not rewritten — a promoted `note` is still a note, it
just carries proof of use now. The tag is deliberately **not** a facet prefix: facets are
text-derived join keys and `rederiveTags` drops text-derived facets on a rewrite
(ADR-0046); a promotion is a decision about a row, not a property of its sentence, so it
must survive re-embedding. Removing the tag restores the old behaviour.

**3. Diff first, idempotent, never destructive.** The default run writes nothing, like
`triage` (ADR-0040 amendment). An already-tagged row is reported as `alreadyRules`, never
rewritten. The pass can read every partition (a rule is project knowledge, not a fact
about the agent that asked), or a caller can name a list/project.

**4. Recall consumes the tag as an ordering signal only.** `HybridRetriever.searchOne`
adds `RULE_RECALL_BOOST` (0.12) for `rule:promoted` rows and subtracts
`DEMOTED_RECALL_PENALTY` (0.08) for `curation:*` rows, after the relevance gate and
before MMR/budget. Both numbers are in `ScoreBreakdown` (`ruleBoost`, `junkPenalty`), so
`?explain=1` still names every term that moved the final score. **Neither may admit or
reject a row**: a rule still has to hold the query's words or clear the vector floor; a
demoted row can still answer a question that names it. This is the PRF lesson applied in
the cheap direction — change the ordering of an existing pool, never its size.

**5. The brief treats a promoted rule as conventions knowledge.** `assembleBrief` fetches
the conventions section without the kind filter (bounded at 500 rows) and keeps
`kind === "convention"` rows plus promoted rules. A promoted rule that was not already a
durable kind renders as `[rule]`; durable kinds keep their own label. This is what makes
promotion visible to an agent at session start without the agent knowing the feature
exists — the brief was already the query-less entry point (ADR-0022).

**6. Surfaces.** `MemoryService.promoteRules` / `.rules`, `POST /rules/promote`
(diff-first, `{apply: true}` writes), `GET /rules`, and `ai-memory rules` /
`ai-memory rules promote --apply`. The write runs inside the daemon when one answers, for
the same reason `triage` does: a tags/importance patch expires the decoded partition
snapshots per process (ADR-0034), and a promotion written from another process would
leave the daemon ranking by the old numbers until restart.

## Consequences

- Recall gains a value signal without changing recall's shape: no new candidate arm, no
  new query, no model call, and the token budget sees exactly the same number of rows.
- Promotion is explainable (`?explain=1` reports the lift; the diff reports the score and
  the uses behind it) and reversible (untag the row; importance can be patched back).
- A promoted row is slightly more durable: importance 0.8 is above decay's 0.6 floor, so
  the clock alone cannot archive it. That is intended — it is the same protection a
  write-time decision gets — and it is why the evidence gates exist.
- The rule set is a scan, not an index. That is honest for a short list and bounded at
  500 rows per page; if stores grow rule sets in the thousands, the next step is a
  `rule:` posting list, not a second truth.
- **Not yet measured on the evidence ruler.** The boost/penalty numbers are ordering
  constants chosen to be small relative to the 0.72 gate and the 0-1 score, not tuned on
  `bench/evhit.mjs`. The pass is opt-in (`rules promote --apply`); the recall signals are
  always on and are visible in `explain`. The measurement that would flip either number
  is the same evidence-hit audit ADR-0028 used.
- `GET /rules` defaults to every partition the store holds; a future multi-principal
  daemon must keep the principal filter (the route already applies it when one is bound).
