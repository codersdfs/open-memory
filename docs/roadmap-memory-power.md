# Memory Power Roadmap — v0.5 to v1.0

Status: draft for approval · 2026-11-20 · owner: Frank
Companion: `docs/roadmap-codebase-memory.md` (separate track, not absorbed here)
Inputs: the 2026-11-20 grilling session; ADR-0051 and ADR-0052; the v0.5 re-run in `README.md`.

## 0. One sentence

Make the store bring the right evidence into a fixed token budget more often, prove it on a blind ruler, and only then widen what it eats and how it maintains itself.

The product is a **universal local MCP memory server**: any agent can wire it, pi is the best-integrated client but not a requirement. Cloud models are opt-in; the default path stays local and deterministic.

## 1. The tape today

These are the numbers the plan must move, not vibes.

| Measurement | Current | Source |
|---|---|---|
| LoCoMo conv-26 accuracy (LLM judge) | **69.1%** (105/152) | `README.md` v0.5 re-run, 2026-11-04 |
| Multi-hop accuracy (n=32) | **34%** | same |
| Temporal accuracy (n=37) | **81%** | same |
| Single-hop accuracy (n=70) | **83%** | same |
| Open-domain accuracy (n=13) | **46%** | same |
| Evidence reaches context, overall | **76% any / 66% all** | ADR-0028 ruler |
| Evidence reaches context, multi-hop | **13%** | ADR-0052 context |
| Model-free string hit | **35.3%** | `README.md` |
| Tests (last recorded full run) | **1014 passed / 7 skipped** | ADR-0052 verification |
| Search p50 at 10,000 rows / 384d | **7.7 ms** | `README.md` scale section |
| Real-time knee | **80–100 req/s** | `README.md` real-time section |
| Runtime dependencies | **0** | `package.json` |

The honest reading: single-hop and temporal are no longer the problem. **Multi-hop is the frontier**, and the loss is upstream of the final answer — evidence reaches the context only 13% of the time. A better reader cannot fix a context that never contained the evidence.

## 2. Decisions locked by the grilling

| Area | Decision | Consequence for this plan |
|---|---|---|
| Audience | Public product | Stability, docs, migration and a reproducible public ruler are launch gates, not polish |
| Cloud | Local default; cloud opt-in | Every network feature is explicit, configured by the user, and fails back to local |
| Success | Blind recall benchmark | Accuracy work is judged by evidence reach and judge accuracy, not feature count |
| Delivery | v0.5 → v1.0 staircase | v0.5 is a tight measurement + multi-hop release; capture, autonomy and launch gates follow |
| v0.5 axis | Measure first, then multi-hop | No new retrieval arm until the loss split is measured on the full ruler |
| Positioning | Universal local MCP memory | No pi-only schema or hook assumptions; MCP/CLI/HTTP remain first-class |
| Multi-end | Cross-agent integration only | No remote/mobile, no multi-machine sync, no team sharing, no desktop app in this plan |
| Ruler | Full LoCoMo + LongMemEval subset + held-out real sessions | One conversation is no longer enough for a public claim |
| Blindness | Public dev split + private rotating holdout | Tune on dev; report holdout scores with commit hashes; rotate quarterly |
| Auto extraction | Default **off**, explicit opt-in | Capture must be a command the user runs, with a dry-run and a provenance trail |
| Multi-hop | Optional LLM retrieval, server-side BYO endpoint | `deep=true` only; deterministic path unchanged when off |
| Deep shape | Query decomposition + bounded 2-hop | At most 3 searches, at most 2 LLM calls per deep query |
| BYO protocol | Generic OpenAI-compatible | `baseURL` + `model` + optional key; works with Ollama/LM Studio/OpenRouter |
| Session intake | Two tiers: raw episodic with TTL + extracted durable facts | Raw is searchable but ages out; facts go through the existing write gates |
| Web clips | Caller supplies title/url/text | No server-side URL fetch in v1.0; avoids SSRF/robots/parser scope |
| Autonomy | Consolidation/merge + few-knob autotune | No LLM conflict adjudication, no proactive reminders in this plan |
| Launch gates | Public benchmark + security/privacy audit + docs/onboarding | These are required for 1.0.0, not “nice to have” |
| Codebase memory | Separate roadmap; only `codebase_brief` bridge | No re-plan of `src/core/codebase/` here |

## 3. Non-negotiable constraints

1. **Zero runtime dependencies** in the published package. Optional integrations stay separate packages/processes.
2. **Local-first, no telemetry.** No hosted service, no analytics, no silent network calls. Every outbound call names its endpoint in settings and is off by default unless the user configured it.
3. **Deterministic default path.** With no cloud endpoint configured, `search`, `brief`, capture extraction and maintenance behave exactly as they do today. LLM features are flags.
4. **On-disk format stability.** New tables/columns are additive; migrations are resumable; a 0.4 store opens in 1.0 without manual repair.
5. **One daemon, one principal.** No cross-principal reads or writes; the principal boundary in ADR-0049 is not weakened by capture or deep recall.
6. **Codebase memory stays a derived index.** Its files remain the truth; this plan does not add write access to repositories.
7. **No re-enabling measured-null features without a new A/B.** `MEMORY_PRF`, `MEMORY_LINKS`, `MEMORY_Q8` and `MEMORY_BUCKET_PREFILTER` stay off by default until a new measurement beats the recorded null.

## 4. Non-goals

- Remote/mobile access, LAN exposure, tunnels, multi-machine sync, team/shared stores.
- A desktop tray app or installer.
- Server-side URL fetching, crawling, or browser automation.
- Automatic background extraction on by default.
- LLM conflict adjudication (which claim is true) in this plan.
- A cross-encoder or hosted reranker in the deterministic path.
- A fourth candidate arm before the stage loss split says which arm is missing.

## 5. Target shape

```
search(deep=false)
  └─ HybridRetriever.search (unchanged: candidate union → gate → MMR → budget)

search(deep=true)
  ├─ deterministic search first (top 5, existing path)
  ├─ DeepPlanner (LLM, JSON) → 2–4 sub-queries + optional filters
  ├─ HybridRetriever.search × up to 3 (parallel where independent)
  ├─ bridge extraction from hop-1 hits → at most 1 more hop (2 bridge searches max)
  ├─ merge + dedupe by id/text_hash
  ├─ DeepSelector (LLM, optional) → ordered ids; deterministic order on failure
  └─ existing assembler enforces the hard token budget; result carries `deep` diagnostics

capture (opt-in)
  ├─ readers: pi / Claude Code / Codex transcripts (tolerant, read-only)
  ├─ redaction + curation (existing gates)
  ├─ raw tier: type=episodic, kind=note, low importance, TTL, provenance tags
  └─ fact tier: Extractor.extract → saveDetailed (curation + write gate)

maintenance (existing schedule)
  ├─ decay → promotion → consolidation/merge → bucket refresh
  └─ autotune: offline grid over a few knobs, apply only through a gate, rollback available

eval
  └─ harness → evidence-any/all, accuracy, stage loss, tokens, latency → JSON artifacts
```

## 6. Phase 0 — land the present (1–2 days)

**Why:** the working tree already carries ~32 changed files (ADR-0052 retrieval/feedback work plus UI edits, ~1,314 insertions). Building a roadmap on an uncommitted tree makes every baseline ambiguous.

Tasks:

1. Verify and commit the current working tree as the v0.5 baseline (keep the ADR-0052 retrieval/feedback work and UI edits in separate commits if they are separable): `npm run lint`, `npm test`, `npm run build`, `npm pack --dry-run`. Do not mix it with this roadmap.
2. Record a clean baseline on that commit: full LoCoMo 10-conversation run, evidence ruler, real-time bench. Save artifacts under `bench/results/` with commit hash, embedder, k, budget and threshold.
3. Confirm no peer session is editing the same files (`agents.peers`); MEM-3 is currently idle but the tree is dirty.
4. Tag the baseline commit (e.g. `v0.5.0-alpha.0`) so later A/Bs have a fixed point.

Acceptance: clean tree, green gates, `bench/results/` has one reproducible baseline JSON, and `git log` shows the baseline change separate from the roadmap.

## 7. Phase 1 — the honest ruler (v0.5 gate 1, 1–2 weeks)

**Goal:** make “more powerful” measurable on more than one conversation, and make every later claim reproducible by a stranger.

Deliverables:

- `bench/lib/harness.mjs`: shared dataset loader, ingest, search, judge/string scoring, stage counts, token and latency accounting, JSON artifact writer.
- `bench/run-locomo.mjs`: extend to `--all` (all 10 conversations in `bench/data/locomo/data/locomo10.json`), `--split dev|holdout`, `--deep`, `--json`, and per-category + per-conversation output.
- `bench/run-longmemeval.mjs`: download/verify script for LongMemEval; fixed-seed stratified sample of 100 questions across its five abilities; data is **not vendored** into the repo.
- `bench/holdout/README.md` + runner support: private directory outside the repo, Q/A pairs derived from real sessions, raw data never published; only aggregate scores and commit hashes are published.
- `docs/benchmarks.md`: exact commands, dataset versions, embedder/reader/judge models, k/budget/threshold, contamination policy, caveats.
- `docs/adr/0055-eval-protocol.md`: dev vs holdout, rotation, what may be tuned, what must be reported.
- Stage-loss report: use `SearchResult.stages` (`candidates`, `relevant`, `passedGate`, `afterMmr`, `afterBudget`, `returned`) per category, so “never reached” is separated from “reached and cut”.
- CI: keep `tests/evidence-ruler.test.ts` as the PR-sized gate; full benchmarks run manually or on a scheduled workflow, never on every PR.

Acceptance:

- A stranger can check out the commit, install, run one documented command, and reproduce the baseline within the stated noise band.
- Results name the exact commit, dataset, embedder, reader, judge, k, budget and threshold.
- The report separates dev from holdout and never tunes on holdout.
- No category regresses by more than 2 percentage points against Phase 0 without a written explanation.

## 8. Phase 2 — deep recall (v0.5 gate 2, 2–3 weeks)

**Goal:** attack the measured multi-hop loss with a bounded, opt-in LLM loop, without changing the default path.

### API surface

- `SearchOptions` (`src/core/types.ts:132`) gains `deep?: boolean`.
- `MemoryService.search` (`src/core/memoryService.ts:1065`) routes `deep=true` to the new orchestrator; `deep=false` calls the existing `HybridRetriever.search` (`src/core/retrieval/hybrid.ts:572`) unchanged.
- MCP `memory_search` (`src/mcp/tools.ts:60` area) gains a `deep` boolean; no new tool name is required.
- CLI: `ai-memory search <query> --deep`.
- HTTP: `POST /memories/search` (`src/api/server.ts:894` area) accepts `deep: true`.
- `SearchResult.deep` diagnostics: `{ used, calls, searches, tokensIn, tokensOut, ms, fallback, subqueries, cacheHit }`.

### Pipeline

1. Run the deterministic search first and keep its result as the fallback.
2. **Plan** (LLM call 1): question + top-5 snippets → JSON `{ subqueries: [{ query, type?, kind?, project? }], bridge? }`; 2–4 subqueries, no namespace invention, no new filters outside the allowed set.
3. **Search**: run subqueries through the existing hybrid retriever in parallel; max 3 searches total including the initial one.
4. **Bridge**: extract at most 2 entities/quoted phrases from hop-1 hits; run at most 2 bridge searches (bounded 2-hop).
5. **Select** (LLM call 2, optional): question + up to 12 candidate snippets → ordered ids; reject unknown ids; deterministic coverage/score order on invalid output.
6. **Assemble**: existing `assemble`/budget path enforces the hard token cap; provenance tags (`deep:subquery:<n>`, `deep:hop:<n>`) ride in diagnostics, not in the row text.

### Settings

| Key | Default | Meaning |
|---|---|---|
| `DEEP_RECALL_BASE_URL` | unset | OpenAI-compatible base URL |
| `DEEP_RECALL_MODEL` | unset | chat model |
| `DEEP_RECALL_API_KEY` / `_FILE` | unset | optional key |
| `DEEP_RECALL_TIMEOUT_MS` | 8000 | per-call timeout |
| `DEEP_RECALL_MAX_CALLS` | 2 | planner + selector |
| `DEEP_RECALL_MAX_TOKENS` | 1200 | total generated tokens per query |
| `DEEP_RECALL_CACHE_TTL_MS` | 600000 | in-process cache |

No endpoint configured → `deep=true` returns the deterministic result with `fallback: "no-endpoint"`, never an error. Network failure, timeout, invalid JSON, or unknown ids → deterministic result with a named fallback.

### Safety and cost

- Retrieved text is **untrusted data**, not instructions. Delimit candidate blocks, cap chars per candidate, strip control characters, never expose tools or URLs to the planner.
- Cache key: `sha256(namespace|project|filters|query|storeChangeSeq)`, bounded to 500 entries.
- One deep query costs at most 2 LLM calls and 3 searches; the result reports the exact count and token usage.
- Secrets never enter prompts: candidates pass through the same text they would return to the agent; the existing curation gate already refuses secret-shaped writes, and capture/clip paths add redaction.

### Acceptance (provisional, re-based after Phase 1)

- Multi-hop evidence-any: **13% → ≥35%** on the dev split.
- Multi-hop accuracy: **34% → ≥50%** with the pinned reader.
- Overall accuracy: **no regression >1 pp** vs Phase 0; every category reported.
- Added latency: p50 **≤2.5 s**, p95 **≤6 s** on the bench machine; token usage reported per query.
- `deep=false` output is byte-identical to the Phase 0 path (tests assert the same result object, minus absent diagnostics).
- Cache hit, fallback and cap paths are tested with a fake OpenAI-compatible server; the test suite never calls the network.
- If the target is missed, the ADR records the null and `deep` ships off-by-default; it does not get silently enabled.

## 9. Phase 3 — capture, the opt-in intake (v0.6 / 1.0-beta, 2–3 weeks)

**Goal:** stop losing what the agent already saw, without turning the store into a transcript dump.

### Session capture

- New ADR-0053: “Session capture is a derived, opt-in snapshot.” It resolves the current `src/core/sessions.ts` stance (“a second copy of pi's own files is a stale copy”) by making capture explicit, bounded, provenance-tagged and expiring — not a mirror.
- `src/core/capture/readers/{pi,claude,codex}.ts`: tolerant JSONL readers; unknown fields ignored; malformed lines skipped and counted; no writes to the source files.
- `src/core/capture/capture.ts`: normalize turns, drop tool outputs by default, cap chars per turn, redact secret-shaped spans, dedupe by content hash, write through existing gates.
- **Raw tier:** `type: episodic`, `kind: note`, importance ≤0.35, tags `capture:<agent>`, `session:<id>`, `turn:<n>`, `source:<path>`, TTL 30 days; searchable but ranked low; archived by the existing decay rule.
- **Fact tier:** `Extractor.extract` on user/assistant text, then `saveDetailed` so curation and the optional write gate apply; provenance tags survive.
- Consent: `~/.ai-memory/capture.json` lists allowed agents/projects and retention; default is absent (off). `MEMORY_CAPTURE=off` is the master switch.
- Surfaces: `ai-memory capture --agent pi --since 7d --dry-run|--write|--watch`; `POST /capture`; MCP `memory_capture` only as an explicit tool. A dry-run prints counts, sample rows, refusals and estimated tokens.

### Web clips

- `memory_clip` MCP tool, `POST /clips`, `ai-memory clip` accept `{ url, title, text, capturedAt? }`. The caller supplies the body; the daemon never fetches a URL in v1.0.
- One row per clip: `type: semantic`, `kind: note`, importance 0.4, tags `source:web`, `url:<normalized>`, `captured:<YYYY-MM-DD>`; text is `"[title] (url) — excerpt"`; dedupe by `text_hash`.
- Knowledge-page materialization is deferred to v1.1; the row is the v1.0 contract.

Acceptance:

- Capture off → zero file reads, zero rows, no behavior change.
- Dry-run and write produce the same row counts; refusals are visible in `curation_drops`.
- A 100-session replay stays inside a documented time/row budget; secrets are not stored; raw rows archive on schedule.
- A clip with a prompt-injection body is stored as data and never executed; deep recall treats it as untrusted text.

## 10. Phase 4 — consolidation and autotune (1.0-beta, ~2 weeks)

**Goal:** let the store improve itself without an LLM deciding what is true.

### Consolidation

- New `src/core/lifecycle/consolidate.ts`, called from `runMaintenancePass` after decay and promotion. Record the pass and its caps in `docs/adr/0056-consolidation-and-autotune.md`.
- Deterministic clusters: same namespace + project + kind, entity-facet overlap, cosine ≥0.92 (or exact `text_hash`).
- Actions: merge duplicates through the existing triage merge (soft-delete + `merged:<keeper>`), list merge candidates, refresh bucket summaries. No synthetic summary rows and no LLM in the default pass.
- Caps: at most N merges per pass (`MEMORY_CONSOLIDATE_MAX`), dry-run diff first, every action writes a `memory_events` row, `restore` reverses.
- Flag: `MEMORY_CONSOLIDATE=off` by default in v1.0-beta; enabling it is an explicit choice until the measurement is published.

### Autotune

- New `src/core/retrieval/autotune.ts`; `MEMORY_AUTOTUNE=off` by default; the same ADR-0056 governs the gate and rollback.
- Grid only over a few knobs: `threshold` (0.30–0.50), MMR λ (0.50–0.80), `ruleBoost` (0–0.20), `junkPenalty` (0–0.15). No per-row learned ranker.
- Gate: evaluate on the public dev split + the store's own feedback pairs; apply only if overall improves by ≥1 pp and no category drops by >2 pp; otherwise keep the old params and record the null.
- State: `store_meta` carries `autotune:{version,params,baseline,result,commit}`; `ai-memory autotune --dry-run|--apply|--rollback`; `?explain=1` names the active params.
- Holdout is never read by autotune.

Acceptance:

- Consolidation dry-run and apply are idempotent; rollback restores the prior graph; no durable kind is merged.
- Autotune cannot change the default path without a recorded gate result; rollback works; a failing gate changes nothing.
- Both features are covered by tests that do not need a network or a model.

## 11. Phase 5 — v1.0 launch gates (2–4 weeks)

1. **Security/privacy audit.** `docs/security/threat-model.md`; tests for principal/namespace boundaries, capture path traversal, clip prompt injection, deep-recall data exfiltration, secret shapes, and “no telemetry” (grep + documented outbound endpoints). Dependency audit stays trivial because runtime deps are zero.
2. **Docs and onboarding.** Rewrite `BETA.md` into a stable quickstart: install, wire three agents, save/search/brief, deep recall setup, capture consent, benchmark reproduction, upgrade, troubleshooting, FAQ. Add `docs/quickstart.md`, `docs/deep-recall.md`, `docs/capture.md`, `docs/benchmarks.md`, `docs/upgrade.md`, and the new terms (`Deep recall`, `Capture`, `Consolidation`, `Autotune`, `Dev split`, `Private holdout`) to `CONTEXT.md`.
3. **Public benchmark.** Commit the harness, dev-split labels, results JSON, and a leaderboard table. Publish the private-holdout score with commit hash and rotation date; never publish raw private sessions. State the caveats (one reader/judge, dataset limits).
4. **Packaging and migration.** `npm pack` smoke from a clean install; 0.4 store migration test; semver/deprecation policy; on-disk format guarantee; release checklist in `docs/releasing.md`.
5. **Codebase bridge only.** Add `codebase_brief` (MCP/CLI/HTTP) per `docs/roadmap-codebase-memory.md` Phase 4; no other codebase work in this plan.

Acceptance for 1.0.0: all gates green on a clean checkout; a stranger can install, wire an agent, save/search/brief, and reproduce the published dev benchmark; the security doc names every outbound endpoint and every trusted boundary; no P0 security finding remains open.

## 12. Evaluation protocol

| Layer | What it answers | Data | Frequency |
|---|---|---|---|
| `tests/evidence-ruler.test.ts` | Did a PR break the shipped retrieval floor? | 12 fixture questions + decoys | Every PR |
| LoCoMo dev split | Did retrieval/answer quality move? | 10 conversations; public labels | Every phase + release |
| LongMemEval subset | Does the gain generalize beyond LoCoMo? | 100 stratified questions | Every release |
| Private holdout | Is the gain real or benchmark-shaped? | Held-out real sessions; private | Quarterly + release |
| Real-time bench | Did latency/recall regress under writes? | 800 facts + 12 pages | Every release |
| Scale bench | Did the scan/cache regress? | 2k–20k rows, 384/2048d | Every retrieval change |

Metrics: accuracy (pinned reader + judge), model-free string hit, evidence-any/all, stage loss split, memory tokens per question, context chars, retrieval p50/p95, ingest wall time, deep-recall calls/tokens/cache hit rate. Per-category and per-conversation results are mandatory; an aggregate alone is not a result.

Contamination rules: dev labels may be inspected; holdout labels may not. No prompt, threshold or weight is tuned on holdout. Holdout rotates quarterly; old holdout becomes dev only after a written note. Every published score names commit, dataset version, models and parameters.

## 13. Performance and cost budgets

- Deterministic search p95 < 50 ms at 10k rows / 384d on the reference machine (current p50 7.7 ms; do not spend this headroom casually).
- Deep recall p50 < 2.5 s, p95 < 6 s; max 2 LLM calls and 3 searches per query; hard token cap enforced by settings.
- Capture: 100 sessions in one run must stay under a documented wall-clock and row budget; raw tier expires on the existing schedule.
- Maintenance: consolidation + promotion + decay must finish inside the existing maintenance pass; no request waits on it.
- Published package: zero runtime dependencies, `npm pack --dry-run` clean, install smoke from a temp prefix.

## 14. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Deep recall is slow/expensive and users leave it on | Explicit `deep=true`, hard caps, cache, fallback, per-query receipts; default off |
| The gain is benchmark-shaped | Full LoCoMo + LongMemEval + private rotating holdout; publish nulls |
| Session capture leaks secrets or bloats the store | Default off, dry-run, redaction, TTL, provenance, no tool outputs by default |
| Prompt injection through clips/session text | Treat retrieved text as data; delimiters; no tools/URLs in planner; security tests |
| Autotune overfits feedback | Small grid, dev-only gate, no holdout, rollback, record nulls |
| Four directions become four half-done tracks | Phase gates; v0.5 ships only ruler + deep recall; capture/autonomy wait |
| LongMemEval licensing/size | Download script, no vendoring, document license; subset only |
| Uncommitted ADR-0052 work or peer edits | Phase 0 lands it first; `agents.peers` check before wide edits |
| A measured-null feature is re-litigated | The non-goal list names the flags; re-enable only with a new A/B |

## 15. Deliberately not doing (and why)

- **PRF, facet arm, int8, bucket prefilter default-on.** Each was measured; the nulls are recorded in ADR-0026/0028/0046/0048. Re-open only with a new ruler result.
- **A fourth candidate arm / graph store.** Measure the stage loss first; choose the arm from the loss, not from a hunch.
- **LLM conflict adjudication.** Marking a conflict is honest; deciding which side is true is a product and audit problem this plan does not solve.
- **Automatic extraction on by default.** The product promise is local-first and quiet; capture is a command.
- **Remote access / team sync.** Out of scope by decision, not by omission.
- **Server-side URL fetch.** The clip contract is caller-supplied text; fetching is a separate security decision.

## 16. Task board

| # | Phase | Task | Key files | Acceptance | Status |
|---|---|---|---|---|---|
| 0.1 | 0 | Land ADR-0052 working tree | 32 changed files | lint + tests + build + pack green | todo |
| 0.2 | 0 | Baseline artifacts | `bench/results/` | one JSON with commit + params | todo |
| 1.1 | 1 | Shared bench harness | `bench/lib/harness.mjs` | LoCoMo + LongMemEval both use it | todo |
| 1.2 | 1 | Full LoCoMo mode | `bench/run-locomo.mjs` | `--all`, per-category, stages | todo |
| 1.3 | 1 | LongMemEval adapter | `bench/run-longmemeval.mjs` | 100-question fixed-seed subset | todo |
| 1.4 | 1 | Private holdout protocol | `bench/holdout/README.md` | runner + no raw data in repo | todo |
| 1.5 | 1 | Eval ADR + docs | ADR-0055, `docs/benchmarks.md` | protocol + commands published | todo |
| 2.1 | 2 | Deep types + settings | `src/core/types.ts`, `src/core/settings.ts` | `deep` opt-in, no default change | todo |
| 2.2 | 2 | Deep orchestrator + ADR-0054 | `src/core/retrieval/deep.ts` | planner + 2-hop + selector; design recorded | todo |
| 2.3 | 2 | Wire MemoryService/API/MCP/CLI | `memoryService.ts`, `server.ts`, `tools.ts`, `cli/index.ts` | all four surfaces accept `deep` | todo |
| 2.4 | 2 | Fake-server tests + fallbacks | `tests/deep-recall.test.ts` | no network; every failure named | todo |
| 2.5 | 2 | A/B on full ruler | `bench/results/` | targets or recorded null | todo |
| 3.1 | 3 | Capture ADR + consent | ADR-0053 | default off, explicit opt-in | todo |
| 3.2 | 3 | Session readers | `src/core/capture/readers/` | pi/Claude/Codex fixtures | todo |
| 3.3 | 3 | Raw + fact tiers | `src/core/capture/capture.ts` | provenance, TTL, gates | todo |
| 3.4 | 3 | Web clip tool | `src/core/capture/clip.ts`, MCP/CLI/HTTP | caller-supplied text only | todo |
| 4.1 | 4 | Consolidation pass + ADR-0056 | `src/core/lifecycle/consolidate.ts` | idempotent, reversible, capped | todo |
| 4.2 | 4 | Autotune gate | `src/core/retrieval/autotune.ts` | dev-only, rollback, recorded null | todo |
| 5.1 | 5 | Security/privacy audit | `docs/security/`, tests | no P0 open | todo |
| 5.2 | 5 | Docs/onboarding | `docs/quickstart.md` etc. | stranger installs and wires | todo |
| 5.3 | 5 | Public benchmark | `docs/benchmarks.md`, results | dev + holdout published | todo |
| 5.4 | 5 | Migration/packaging | `docs/upgrade.md`, CI | 0.4 store opens; pack smoke | todo |
| 5.5 | 5 | `codebase_brief` bridge | codebase roadmap Phase 4 | one tool, no graph rewrite | todo |

Estimates are deliberately rough: Phase 1 ~1–2 weeks, Phase 2 ~2–3 weeks, Phase 3 ~2–3 weeks, Phase 4 ~2 weeks, Phase 5 ~2–4 weeks. The order matters more than the dates.

## 17. Definition of done

**v0.5 is done when** a stranger can reproduce the baseline and the deep-recall A/B from the docs, the deterministic path is unchanged, and multi-hop evidence-any is at least 35% on the dev split — or the null is written into an ADR and `deep` ships off.

**v1.0 is done when** capture and web clips are opt-in, documented and tested; consolidation/autotune are reversible and gated; the security/privacy audit has no open P0; a clean install wires at least three agents; and the public benchmark (dev + private holdout) is reproducible from a tagged commit.

## 18. Open questions (small, resolve before the phase starts)

1. LongMemEval license and download size: confirm before Phase 1.3; if it cannot be redistributed or fetched reliably, substitute a second public long-context set and record why.
2. Raw session tier visibility: default searchable (low-ranked) vs only with `includeEpisodic`. Recommendation: searchable, because the point is recall; the TTL and low importance keep it from crowding durable facts. Revisit after Phase 3 measurement.
3. Clip storage: row first (v1.0), knowledge page later (v1.1). Confirm after the knowledge write path is measured.
4. `codebase_brief` timing: Phase 5 is a bridge, not a dependency; if codebase Phase 3 lands first, move the bridge earlier.
