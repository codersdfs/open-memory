# ADR-0055: The evaluation protocol — four rulers, a fixed sample, a private holdout

Date: 2026-11-30

Status: Accepted

Follows ADR-0052 (stage counts, the CI evidence ruler), ADR-0024 (the realtime
benchmark), ADR-0028 (measured nulls are recorded, not hidden), and ADR-0049 (the
principal, which every bench now spawns a store for).

## Context

Phase 0 produced one number — 69.48% on full LoCoMo, 1070/1540 — and that number is
not a ruler. It answers "is the answer right under one reader and one judge", which is
the slowest, most expensive and most model-dependent question we can ask. It says
nothing about whether the gold row reached the context, nothing about long-horizon
questions or abstention, and nothing about what the service does under load. A change
that fixes retrieval can move it by a point; a provider that silently swaps a reader
can move it by ten.

So the Phase 0 numbers are a baseline to compare against, not a target to hit. The
protocol below is how a later change is judged, and it is fixed before the changes it
will judge.

The second problem is the dataset. LoCoMo and LongMemEval are public; every hour spent
tuning against them is an hour spent overfitting to a public test set. A number that
only goes up on public data is not evidence of a better memory system.

## Decisions

### 1. Four rulers, each with one job

- **Full LoCoMo, 10 conversations, 1540 questions** (`bench/run-locomo.mjs`) — answer
  accuracy under a pinned reader and judge. The release headline, run manually.
- **Evidence ruler on conv-26** (`bench/evhit.mjs`) — model-free: does the retrieved
  context hold the gold `[Dx:y]` markers. Fast, deterministic, and the only ruler that
  can run on every PR.
- **LongMemEval-100** (`bench/run-longmemeval.mjs`) — five abilities including
  abstention, one haystack per question, 100 questions at a fixed seed. The long-horizon
  ruler and the per-release check.
- **Realtime** (`scripts/realtime-bench.mjs`) — open-loop mixed traffic against the
  real stack: throughput, tail latency, drops, recall under churn.

A number from one ruler is never substituted for another. "Retrieval improved" means
the evidence ruler or the stage funnel; "answers improved" means LoCoMo; "it got
slower" means realtime.

### 2. LongMemEval runs a fixed 100-question sample

The sample is selected by seed `20261120`: 20 questions per ability. Information
extraction is stratified across its three subtypes — each subtype sorted by a hash of
its id, then round-robin user → assistant → preference — so one subtype cannot fill the
bucket. The selection prints a `set_sha256`; two releases that print the same value were
measured on the identical 100 questions. `--retrieval-only` skips reader and judge when
only the retrieval half has changed.

100 and not the full 500 because every question ingests its own haystack and makes two
model calls. The 500-question set is a scheduled run for a paper-shaped claim; the 100
is the release one.

The reader is conditioned on the retrieved blocks — k 5, budget 800 — not on the full
haystack, which is what published LongMemEval numbers give their reader. This ruler is
therefore retrieval-bounded: it prices this project's production window, and its score
is not comparable to a leaderboard number. Accuracy is reported over n (an error counts
wrong, the Phase 0 convention) and over answered rows (`accuracy_answered`), so a
flaky gateway cannot improve a score by refusing to answer.

### 3. Datasets are fetched and verified, never vendored

`bench/data/` holds no dataset in git. `run-longmemeval.mjs --download` downloads the
cleaned split, checks its byte count and SHA-256, and refuses a mismatch;
`--verify` re-checks a local copy without a server. LoCoMo's file is identified by
SHA-256 in the artifact and in `docs/benchmarks.md`. A number whose artifact does not
name a dataset hash is not comparable to anything.

### 4. Official reader and judge protocol, no chain of thought

Both model rulers use the dataset's own prompts: the non-CoT generation prompt for the
reader and the official yes/no prompt for the judge, temperature 0, with the official
parser (`yes` as a lowercase substring). The reasoning-model failure of Phase 0 — 502
empty replies because a 1500-token cap was spent on reasoning — is why the cap is 4000
with an 8000 fallback and why CoT is not asked for. The prompts are constants in
`bench/lib/harness.mjs` and `bench/lib/longmemeval.mjs`; the LongMemEval ones are
pinned by selftest so a drive-by edit cannot silently change a historical number's
meaning.

### 5. Stage loss, so "never reached" and "reached and cut" stay separate

`evhit` calls search with `explain: true` and records
`candidates → relevant → passedGate → afterMmr → afterBudget → returned` per question.
Loss at `candidateToRelevant` is a query/arm problem; loss after `passedGate` is a gate,
MMR, budget or k problem. An aggregate that only reports "gold in context" cannot say
which of the two a change improved. A funnel that goes back up is reported as a
violation, not clamped.

Measured on conv-26 (152 questions, NIM `nvidia/nemotron-3.5-embed-1b`), the average
funnel is 30.92 candidates → 3.63 returned; 88.07% of the loss is `mmrToBudget`, while
the gate and MMR together cut under 0.7%. On this corpus the token budget, not the
gate, is the bottleneck.

### 6. Every artifact names its commit, dataset, settings and the models it can observe

`runMetadata` writes the git HEAD, dataset sha256 and size, reader/judge base and
model, embedding provider and dimension, the search settings (k, budget, threshold,
chunk, concurrency), the split and timestamps. The embedding block records provider
and dimension; the exact benchmark model is named in the command that produced the
artifact and in `docs/benchmarks.md`. The artifact is the unit of evidence: a table in
a document without one of these fields is a claim, not a measurement.

The Phase 0 baseline embedded with `nvidia/nemotron-3-embed-1b`, which is end of life
and returns HTTP 410; those numbers stay in the record as historical, not exactly
reproducible. Bench runs after that date set
`NIM_EMBED_MODEL=nvidia/nemotron-3.5-embed-1b` (2048 dims) in the environment. The
product's default embedder is unchanged — this is a bench setting, not a migration.

### 7. The full benches are manual; CI keeps the model-free ruler

Full LoCoMo and LongMemEval cost model calls and minutes; they run before a release and
on a schedule, not on every push. `tests/evidence-ruler.test.ts` is the PR gate: twelve
fixture questions over a decoy corpus, the shipped threshold/k/budget, floors on
evidence-in-context and monotone stage counts, no key and no network.

### 8. The holdout is private, rotated, and never tuned

Public data is for iteration. The release check additionally runs on a holdout that
lives outside this repository: the runners refuse a holdout path inside the repo and
write aggregate-only artifacts (rows, ids, questions, answers, prompts and paths are
redacted). The holdout is not re-run until a number improves, and it is replaced after
each release. The file layout and the leak rule are in `bench/holdout/README.md`; a
holdout artifact that leaks a row is a release blocker.

Null results are recorded in `bench/results/` with the same metadata as a win. An
experiment that measured nothing is still evidence, and the alternative — deleting it
and trying again on the same test set — is how a ruler stops being one.

## What was deliberately not done

- **A single composite score.** Four rulers answering four questions cannot be averaged
  without inventing weights. Each number is reported where it belongs; there is no
  "memory score".
- **A leaderboard submission.** The settings are this project's production calls (NIM
  embeddings, k=5, budget 800, threshold 0.35), not the datasets' leaderboard settings.
  Publishing a comparable number would mean running the leaderboard's protocol, which
  is a different task with a different reader.
- **Automatic regression gating on the model-dependent rulers.** A hosted model's
  variance is larger than most real regressions on 100 questions; a gate built on it
  would flap. Those runs inform a release decision, they do not block a merge.
- **A new holdout generator in this change.** The runners accept any dataset in the
  same shape, so the holdout is a file, not a code path. Rotation is an operator task
  with a documented rule.

## Verification

`npm run bench:selftest` — 25 harness checks and 15 LongMemEval checks, including the
pinned dataset sha256, the official prompt constants, the sampler's determinism and
stratification, and holdout redaction. `node bench/run-longmemeval.mjs --list` prints
the same `set_sha256` on repeated runs; a truncated dataset exits 1 with one line.
`node bench/run-longmemeval.mjs --verify` checks bytes and hash. The three runners were
run with `--split holdout` against an in-repo path and with `--split dev` against an
outside path: all six exit 1 with a one-line message and no stack.
`tests/evidence-ruler.test.ts` passes.