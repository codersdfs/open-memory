# Benchmarks

Four rulers measure four different things. Each one exists because the number it
produces cannot be guessed from another benchmark's.

| ruler | command | question it answers | needs a model | when it runs |
| --- | --- | --- | --- | --- |
| full LoCoMo | `node bench/run-locomo.mjs` | is the **answer** right, against a pinned reader and judge | yes | manual / scheduled |
| evidence ruler | `node bench/evhit.mjs` | does the **retrieved context** hold the gold evidence | no | PR gate via `tests/evidence-ruler.test.ts` |
| LongMemEval-100 | `node bench/run-longmemeval.mjs` | does it answer **long-horizon** questions, including abstention | yes | manual / per release |
| realtime | `node scripts/realtime-bench.mjs` | what does the service do **while it is being used** | no | manual / scheduled |

The model-dependent rulers are too slow and too expensive for every PR; the
model-free ones are the gate. `tests/evidence-ruler.test.ts` is the CI-sized
version of `bench/evhit.mjs` (twelve fixture questions, shipped settings, floors on
evidence-in-context and on monotone stage counts).

## Settings behind every number in this file

Phase 0 baseline, measured 2026-11-20 on `release/0.4.0-beta.2`:

| field | value |
| --- | --- |
| code commit | `31577b5` |
| artifact | `bench/results/phase0-baseline.json`, schema `phase0-baseline/1`, status `complete-with-errors` |
| artifact commit / tag | `ab97ed6` / `v0.5.0-alpha.0` |
| embeddings | NIM, 2048 dims, Phase 0 model `nvidia/nemotron-3-embed-1b` (historical — now EOL/HTTP 410, so this baseline is not exactly reproducible; later runs use `NIM_EMBED_MODEL=nvidia/nemotron-3.5-embed-1b`) |
| reader | `qwencloud-token-plan/deepseek-v4.1-flash-1017`, temperature 0, max 4000 tokens (8000 on an empty reply) |
| judge | same model, temperature 0, max 200 tokens |
| search | k = 5, budgetTokens = 800, threshold = 0.35 |
| chunk | 1000 chars (evidence ruler: 1200) |
| LoCoMo dataset | `locomo10.json`, sha256 `553cd5a15e25f2ceccc6ed185221eba645080c93e5b91087560a91aa5961f365` |

Every artifact records these itself under `metadata` (see [Metadata](#metadata)).
Nothing here is a product target — the Phase 0 numbers are the floor a change must
not go under, not an aim.

## Full LoCoMo — 10 conversations, 1540 questions

The headline accuracy ruler. Each conversation is ingested into a fresh store, each
question is searched, the reader answers from the returned context only, and a judge
scores the answer against the gold one. Protocol is copied from OpenViking's harness,
so the reader, judge and prompts are the ones that comparison used.

| slice | correct / n | accuracy |
| --- | --- | --- |
| all questions | 1070 / 1540 | 69.48% |
| multi-hop | 118 / 282 | 41.84% |
| temporal | 221 / 321 | 68.85% |
| open-domain | 37 / 96 | 38.54% |
| single-hop | 694 / 841 | 82.52% |
| conv-26 alone | 106 / 152 | 69.74% |

Two questions errored, both in sample 9 (`conv-50`): `om-search` returned HTTP 500
`{"error":"fetch failed"}`. A fresh rerun of sample 9 had zero question errors but
four ingest failures (115/119 memories), so the complete-ingest original was kept and
the status is `complete-with-errors` rather than `complete`.

```bash
# terminal 1 — the daemon under test, fresh home and DB
PORT=7412 EMBEDDING_PROVIDER=nim NVIDIA_API_KEY=<key> \
  AI_MEMORY_HOME=<fresh dir> MEMORY_DB_PATH=<fresh db> npx tsx src/api/server.ts

# terminal 2 — the reader/judge gateway, then the run
OM_BASE=http://127.0.0.1:7412 \
BENCH_BASE=http://127.0.0.1:3425/v1 BENCH_KEY=<gateway key> \
BENCH_MODEL=qwencloud-token-plan/deepseek-v4.1-flash-1017 \
  node bench/run-locomo.mjs --tag phase0-full
```

Set the environment explicitly. The runner's own defaults (`OM_BASE`
`http://127.0.0.1:7412`, `BENCH_BASE` `http://localhost:20128/v1`, `BENCH_KEY`
`omniroute`, `BENCH_MODEL` `vyceai/deepseek-v4.1`) are the local omniroute setup,
not the pinned Phase 0 reader.

### Errors are reported, not scored as wrong

An errored row never reached the judge. The reader or the judge call failed (HTTP 402
daily quota, 429, a restart) and there is no answer to score. Counting it as a wrong
answer invents a product result: one run that hit the gateway's free-usage limit
answered 63 of 1540 rows and reported **2.6%** accuracy, because 1477 transport errors
sat in the denominator.

The aggregate now keeps the two apart. `aggregateAccuracy` in `bench/lib/harness.mjs`
returns:

| field | meaning |
| --- | --- |
| `n` | rows in the run |
| `answered` | rows with a score: `n - errors` |
| `errors` | rows that failed before the judge |
| `correct` | rows the judge scored 4 |
| `accuracy` | `correct / answered` |

`accuracy_by_category` and `accuracy_by_sample` use the same rule. The same run now
reads `[om] accuracy 63.5% over 63 answered row(s), 1477 error(s)`, and `answered` is
written into the summary JSON beside `errors`.

Two rules follow from this:

- **A run with errors is incomplete, not bad.** Report the error count with the
  accuracy. Below a few percent errors the number still stands; a run where most rows
  errored says nothing about retrieval.
- **Rerun only the failures.** `--retry <result.json>` keeps the answered rows, reruns
  the errored ones against the same store (`--reuse-ingest` skips a second ingest) and
  merges both sets, so a quota reset costs the failed rows only.

```bash
node bench/run-locomo.mjs --all --tag full --reuse-ingest \
  --retry bench/results/om-full.json
```

## Evidence ruler — conv-26

Model-free. One conversation is ingested, every question goes through the same
search call `run-locomo.mjs` makes, and each qa's gold `[Dx:y]` markers are checked
against the returned blocks. This isolates retrieval from the reader: an answer can
be wrong because the reader is bad or because the evidence never arrived, and only
this ruler tells them apart.

```bash
node bench/evhit.mjs --tag phase0-evhit --sample conv-26 \
  --k 5 --budget 800 --threshold 0.35 --conc 4 --chunk 1200
```

It spawns its own server on `EVHIT_PORT` (default 7433) with NIM embeddings.

| slice | n | all evidence | any evidence | string hit | avg blocks | avg ms |
| --- | --- | --- | --- | --- | --- | --- |
| all | 152 | 95 (62.5%) | 112 (73.7%) | 30 (19.7%) | 3.62 | 349 |
| multi-hop | 32 | 2 (6.25%) | 16 (50.0%) | 3 (9.4%) | 3.78 | — |
| temporal | 37 | 32 (86.5%) | 32 (86.5%) | 3 (8.1%) | 3.57 | — |
| open-domain | 13 | 3 (23.1%) | 6 (46.2%) | 0 | 3.85 | — |
| single-hop | 70 | 58 (82.9%) | 58 (82.9%) | 24 (34.3%) | 3.53 | — |

`all evidence` means every gold marker is in the context; `any evidence` means at
least one; `string hit` means the gold answer string appears (the weakest signal).
Multi-hop is the gap this ruler was built to expose: half of the questions have one
piece of evidence, only 6% have all of it.

## Stage loss — where retrieval loses the gold row

`evhit` runs with `explain: true`, so each row carries the search funnel. The stages
are cumulative counts of the same candidate set:

| stage | meaning |
| --- | --- |
| `candidates` | rows any retrieval arm produced, after fusion and dedup, before the relevance floor |
| `relevant` | candidates with any lexical or vector evidence (the hard floor) |
| `passedGate` | rows the relevance/coverage gate admitted (`threshold`, coverage floor, semantic top hit, pinned) |
| `afterMmr` | survivors of diversity selection |
| `afterBudget` | survivors of the hard token budget |
| `returned` | rows actually in the response (after k) |

Loss per step is `(from - to) / from`, named `candidateToRelevant`, `relevantToGate`,
`gateToMmr`, `mmrToBudget`, `budgetToReturned`. The split matters: a row missing from
`relevant` was **never reached** (a query/arm problem); a row in `relevant` but not
`returned` was **reached and cut** (a gate, MMR, budget or k problem). The two need
different fixes.

```bash
NIM_EMBED_MODEL=nvidia/nemotron-3.5-embed-1b \
  node bench/evhit.mjs --tag phase1-stage-35 --sample conv-26 \
  --k 5 --budget 800 --threshold 0.35 --conc 4 --chunk 1200
```

Measured 2026-11-30 on commit `2f9fbd4` (artifact
`bench/results/evhit-phase1-stage-35.json`): 152 questions, NIM
`nvidia/nemotron-3.5-embed-1b` (2048d), 70 chunks ingested, zero stage-order
violations.

| stage | average per question |
| --- | ---: |
| candidates | 30.92 |
| relevant | 30.81 |
| passedGate | 30.72 |
| afterMmr | 30.72 |
| afterBudget | 3.66 |
| returned | 3.63 |

The funnel is almost flat until the token budget: `candidateToRelevant` 0.36%,
`relevantToGate` 0.30%, `gateToMmr` 0%, then `mmrToBudget` **88.07%** and
`budgetToReturned` 0.90%. In this corpus the gate and MMR are not the bottleneck;
the 800-token budget is. The evidence result agrees: evAny 113/152 (74.3%), evAll
96/152 (63.2%), multi-hop evAny 16/32 (50%) and evAll 2/32 (6.2%). Compared with the
Phase 0 evidence run (evAny 112/152, evAll 95/152; multi-hop 50%/6.2%), no category
moves by more than 2 points; the only change is one extra single-hop hit. The
embedder differs (the Phase 0 model is EOL), so this is a no-regression check, not an
A/B of the two models.

## LongMemEval-100

The long-horizon ruler: five abilities, one haystack per question, an official
generation prompt and an official yes/no judge.

| field | value |
| --- | --- |
| dataset | `longmemeval_s_cleaned.json`, 277,383,467 bytes |
| sha256 | `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442` |
| sample | 100 questions: 20 per ability, seed `20261120` |
| abilities | information extraction, multi-session, knowledge update, temporal reasoning, abstention (`_abs` questions) |
| information extraction | stratified across its three subtypes: each subtype hash-sorted, then round-robin user → assistant → preference, so no subtype can fill the bucket |
| evidence | session-level: a returned block counts when its `source` names a gold `answer_session_ids` entry |
| reader | official non-CoT prompt, temperature 0, max 4000 (8000 on an empty reply) |
| judge | official yes/no prompt, temperature 0, max 200 |
| search | k = 5, budgetTokens = 800, threshold = 0.35, chunk 1000 |
| reader context | the retrieved blocks only, not the full haystack |
| embeddings | NIM 2048; `NIM_EMBED_MODEL=nvidia/nemotron-3.5-embed-1b` for new runs (the Phase 0 model is EOL and returns HTTP 410); `--embedder hash` for an offline run |

```bash
node bench/run-longmemeval.mjs --download          # fetch + verify bytes and sha256
node bench/run-longmemeval.mjs --verify            # verify the local file only
node bench/run-longmemeval.mjs --list              # the selected 100, no server
NIM_EMBED_MODEL=nvidia/nemotron-3.5-embed-1b \
  node bench/run-longmemeval.mjs --tag phase1      # full reader + judge
NIM_EMBED_MODEL=nvidia/nemotron-3.5-embed-1b \
  node bench/run-longmemeval.mjs --tag phase1-ret --retrieval-only
```

`--list` is deterministic: the same seed selects the same 100 questions and prints a
`set_sha256`, so two releases can be compared on the identical slice. `--retrieval-only`
skips reader and judge and reports evidence and retrieval cost, which is the part that
does not drift when a model changes.

**The reader is conditioned on the retrieved blocks only** — k 5, budget 800, about 3.5
blocks per question, not the haystack. Published LongMemEval numbers condition the
reader on the whole haystack. This ruler measures retrieval plus answer inside this
project's production window, so it is retrieval-bounded and **not leaderboard-comparable**:
a gap against a paper number can be a narrower window, not a worse memory.

Accuracy is reported two ways, both in the artifact. `accuracy` is correct / n, with an
error counted wrong — the Phase 0 convention. `accuracy_answered` is correct / answered,
over rows that produced a verdict. They diverge only when the reader, judge or gateway
fails; `errors` and `answered` sit beside them, and a run with errors should be read
from both.

`--limit` is a smoke-run cap applied after sampling. It takes one question per ability
round-robin, so `--limit 4` exercises four different abilities rather than four
information-extraction questions.

`counts_by_ability` and `counts_by_type` are different populations, not a double count.
An abstention question (`_abs`) counts under `abstention` in the first map and under its
underlying question type in the second, so per-type accuracy mixes "answer it" and
"abstain" rows while per-ability accuracy does not.

100 questions, not the full 500, because each question ingests its own haystack and
makes two model calls: the full set is a scheduled run, the 100-question slice is the
per-release one. It is **not** a leaderboard claim: the settings here are this
project's production calls, not the paper's, and a single run on 100 questions
carries several points of noise.

## Realtime — behavior under a live workload

Open-loop mixed traffic against the real stack on a throwaway DB; see
[realtime-bench.md](realtime-bench.md) for the method. Phase 0 canonical run:

| field | value |
| --- | --- |
| command | `node scripts/realtime-bench.mjs --duration 20 --rate 20 --workers 16 --embedder synthetic` |
| config | 400 facts, 300 queries, 4 projects, seed 7, k 5, budget 800, threshold 0.35 |

| metric | value |
| --- | --- |
| issued / completed / dropped / errors | 400 / 403 / 0 / 0 |
| throughput | 20.149 req/s |
| longest stall | 82 ms |
| search p50 / p95 / p99 | 27 / 37 / 41 ms |
| write p50 / p95 | 4 / 13 ms |
| recall@1 / recall@5 / MRR | 0.900 / 0.9889 / 0.9361 |
| truncated results / over budget | 138 / 0 |

The `synthetic` embedder is the canonical one: offline and deterministic, it is the
only embedder that makes semantic recall meaningful without a key. A `hash` run is
the documented expected-fail on the vector-path gate (the hash cosine carries no
semantics); its other gates still pass.

## Dev vs private holdout

Public datasets can be tuned against by accident. A release check is therefore run on
a private holdout that lives outside this repository:

```bash
node bench/run-locomo.mjs --split holdout --data D:/memory-holdout/locomo.json --tag holdout
node bench/evhit.mjs --split holdout --data D:/memory-holdout/evhit.json --tag holdout
node bench/run-longmemeval.mjs --split holdout --data D:/memory-holdout/lme.json --tag holdout
```

`--split holdout` refuses a `--data` path inside the repository and redacts the
artifact to aggregates; `--split dev` refuses a path outside it. The rule, the file
layout, what may be published and what counts as a leak are in
[bench/holdout/README.md](../bench/holdout/README.md).

## Metadata

Every artifact carries the same block, so a number can be reproduced or at least
dated:

- `commit` — `git rev-parse HEAD` at run time (the code that produced it)
- `dataset` — path, sha256, bytes, sample and question counts
- `reader`, `judge` — base URL and model (null in model-free runs)
- `embedding` — provider and dimension
- `settings` — k, budget, threshold, chunk, concurrency, flags
- `split` — `dev` or `holdout`
- `startedAt`, `finishedAt`

Holdout artifacts keep the same shape with rows, ids and paths removed.

## Limitations

- **Embedding model drift.** The Phase 0 baseline used NIM
  `nvidia/nemotron-3-embed-1b`; that model reached end of life on 2026-11-23 and
  returns HTTP 410, so the baseline is historical and not exactly reproducible. New
  bench runs set `NIM_EMBED_MODEL=nvidia/nemotron-3.5-embed-1b` (2048 dims) in the
  environment; the product's own default embedder is unchanged. Numbers from the two
  models are not comparable without re-baselining both sides.
- **Reader drift.** The reader and judge are a hosted model pinned by name, not by
  weights. A silent provider change moves every model-dependent number.
- **Small slices are noisy.** conv-26 is 152 questions; per-category cells are tens of
  questions and move by several points on a different sample.
- **One machine, one run.** Latency figures are from a single machine; the realtime
  bench reports its per-second series because an average hides a stall.
- **Null results are results.** Phase 0 changed nothing to hit a number. When an
  experiment measures null, the run is recorded in `bench/results/` as a miss and the
  test set is not tuned against — see ADR-0028 and ADR-0052 for the earlier ones.