# Private holdout

The dev datasets in `bench/data/` are public: LoCoMo, and (after `--download`)
LongMemEval. A number measured on them can be tuned against. The holdout exists so
the release check is measured on data nobody iterated over.

## Where it lives

Outside the repository. Never commit it, never copy it under `C:/memory` — an
in-repo holdout is a published holdout.

```
D:/memory-holdout/locomo-2026-11.json      # LoCoMo-format
D:/memory-holdout/lme-2026-11.json         # LongMemEval-format
D:/memory-holdout/evhit-2026-11.json       # a slice shaped like LoCoMo for evhit
```

The runners only need `--data <path>`; no code change, no new format. Build the
questions from real sessions the store has not seen, rotate the file after each
release, and record its SHA-256.

## Commands

```bash
node bench/run-locomo.mjs --split holdout --data D:/memory-holdout/locomo-2026-11.json --tag holdout
node bench/evhit.mjs --split holdout --data D:/memory-holdout/evhit-2026-11.json --tag holdout
node bench/run-longmemeval.mjs --split holdout --data D:/memory-holdout/lme-2026-11.json --tag holdout
```

`--split holdout` changes two things: the runner refuses a `--data` path inside
this repository (one line on stderr, exit 1), and the artifact is redacted — rows,
sample ids, questions, answers, prompts and retrieved text are dropped before the
JSON is written. What remains is counts, aggregate scores, stage loss and hashes.

The gate runs the other way too: `--split dev` refuses a `--data` path outside the
repository, because a dev artifact publishes its rows.

## Temporary data

A LongMemEval run ingests each question's haystack into
`bench/tmp/longmemeval-<tag>/` — a store and a principal home that hold the private
question text. The directory is gitignored, and a successful run deletes it on exit.
`--keep-db` keeps it for debugging; use it only while debugging, then remove the
directory. A crashed or killed run leaves it behind — check `bench/tmp` after any
failed holdout run and delete the stale tag directory before leaving the machine.

## Tuning rule

- **Dev / public data** for iteration: prompts, k, budget, threshold, chunk size,
  retrieval changes.
- **Holdout** only for the release check. Do not tune a knob on it, do not re-run
  it until a number improves. A second holdout run after a change must be a new
  build, not a new attempt at the same one.
- Rotate the holdout after every release and record the file's SHA-256 in the
  release notes.

## What may be published

Commit hash, dataset SHA-256, split name, question counts, aggregate scores (overall
and per category/ability), stage loss, latency. That is the whole list.

Never publish questions, answers, gold session or turn ids, prompts, retrieved text,
row dumps, or the dataset path.

## If something leaks

A holdout run that writes a row, a question, an id or a dataset path into an
artifact is a release blocker: delete the artifact, fix the redaction, and re-run.
Check the JSON before it leaves the machine.