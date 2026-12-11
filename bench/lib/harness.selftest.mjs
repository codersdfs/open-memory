/**
 * Dependency-free selftest for bench/lib/harness.mjs.
 *
 *   node bench/lib/harness.selftest.mjs
 *
 * No server, no network, no dataset — the invariants a refactor can break silently
 * (a lost turn, a NaN average, a holdout row that leaks) are asserted here instead.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BENCH_ROOT, REPO_ROOT, chunkSession, loCoMoHeader, loCoMoLine,
  summarizeStages, aggregateAccuracy, groupAggregates, parseScore,
  assertPrivateHoldoutPath, redactRowsForHoldout, sha256File, writeJson, loadJson,
  argValue, hasFlag, parseIntArg, parseNumberArg, pct, isFinalHttpStatus,
  isUnderRepoPath, assertRunDataPath,
} from "./harness.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-selftest-"));
let checks = 0;
const ok = (name) => { checks++; console.log("  ok " + name); };

try {
  // ---------- paths ----------
  assert.equal(path.basename(BENCH_ROOT), "bench");
  assert.equal(BENCH_ROOT, path.join(REPO_ROOT, "bench"));
  ok("REPO_ROOT/BENCH_ROOT resolve from import.meta.url");

  // ---------- args ----------
  const argv = ["--tag", "x", "--all", "--k", "5"];
  assert.equal(argValue(argv, "tag", "d"), "x");
  assert.equal(argValue(argv, "missing", "d"), "d");
  assert.equal(hasFlag(argv, "all"), true);
  assert.equal(hasFlag(argv, "deep"), false);
  assert.equal(parseIntArg(argv, "k", 3, { min: 1 }), 5);
  assert.throws(() => parseIntArg(["--k", "abc"], "k", 3), /must be an integer/);
  assert.throws(() => argValue(["--tag"], "tag", null), /requires a value/);
  ok("argv helpers read, default and reject");

  // ---------- sha256 ----------
  const hello = path.join(tmp, "hello.txt");
  fs.writeFileSync(hello, "hello world");
  assert.equal(sha256File(hello), "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9");
  ok("sha256File matches a known digest");

  const jsonPath = path.join(tmp, "nested", "out.json");
  writeJson(jsonPath, { a: 1 });
  assert.equal(fs.readFileSync(jsonPath, "utf8"), '{\n  "a": 1\n}\n');
  assert.deepEqual(loadJson(jsonPath), { a: 1 });
  ok("writeJson mkdirs and ends with a newline");

  // ---------- chunkSession ----------
  const turns = [
    { speaker: "Caroline", text: "I went to the art fair.", dia_id: "D1:1" },
    { speaker: "Melanie", text: "How was it?", dia_id: "D1:2" },
    { speaker: "Caroline", text: "Lovely, lots of pottery.", dia_id: "D1:3" },
  ];
  const header = loCoMoHeader(3, "8 May 2023");
  const chunks = chunkSession({ header, turns, chunkChars: 90, formatLine: loCoMoLine });
  assert.ok(chunks.length > 1, "expected the sample to split");
  const text = chunks.map((c) => c.text).join("\n");
  for (const t of turns) {
    assert.ok(text.includes(t.text), `lost turn: ${t.text}`);
    assert.ok(text.includes(`[${t.dia_id}]`), `lost marker: ${t.dia_id}`);
  }
  for (const c of chunks) assert.ok(c.text.startsWith(header + "\n"), "header must repeat on every chunk");
  assert.equal(chunks.reduce((n, c) => n + c.turns.length, 0), turns.length);
  assert.equal(chunks[0].text.split("\n")[1], "**Caroline**: I went to the art fair. [D1:1]");
  ok("chunkSession repeats the header, keeps every turn and the LoCoMo line shape");

  const longTurn = [{ speaker: "Caroline", text: "x".repeat(5000), dia_id: "D2:1" }];
  const longChunks = chunkSession({ header, turns: longTurn, chunkChars: 1000, formatLine: loCoMoLine });
  assert.equal(longChunks.length, 1);
  assert.ok(longChunks[0].text.includes("x".repeat(5000)));
  ok("a turn longer than chunkChars becomes its own chunk, not a hang");

  const empty = chunkSession({ header, turns: [], chunkChars: 100 });
  assert.deepEqual(empty, []);
  ok("no turns, no chunks");

  // ---------- summarizeStages ----------
  const stageRows = [
    { stages: { candidates: 40, relevant: 20, passedGate: 10, afterMmr: 8, afterBudget: 6, returned: 5 } },
    { stages: { candidates: 60, relevant: 30, passedGate: 12, afterMmr: 10, afterBudget: 8, returned: 4 } },
    { stages: null },
  ];
  const st = summarizeStages(stageRows);
  assert.equal(st.questions, 3);
  assert.equal(st.withStages, 2);
  assert.deepEqual(st.sums, { candidates: 100, relevant: 50, passedGate: 22, afterMmr: 18, afterBudget: 14, returned: 9 });
  assert.equal(st.avg.candidates, 50);
  assert.equal(st.loss.candidateToRelevant, 0.5);
  assert.equal(st.loss.relevantToGate, 0.56);
  assert.equal(st.stageOrderViolations.count, 0);
  ok("summarizeStages sums, averages and computes the loss funnel");

  const zero = summarizeStages([{ stages: { candidates: 0, relevant: 0, passedGate: 0, afterMmr: 0, afterBudget: 0, returned: 0 } }]);
  for (const v of Object.values(zero.loss)) assert.equal(v, 0);
  ok("zero denominators give 0 loss, not NaN");

  const broken = summarizeStages([{ stages: { candidates: 10, relevant: 12, passedGate: 5, afterMmr: 5, afterBudget: 5, returned: 5 } }]);
  assert.equal(broken.stageOrderViolations.count, 1);
  assert.equal(broken.stageOrderViolations.rows[0].from, "candidates");
  assert.equal(broken.stageOrderViolations.rows[0].to, "relevant");
  ok("a funnel that goes back up is reported, not smoothed");

  // ---------- accuracy ----------
  const emptyAgg = aggregateAccuracy([]);
  assert.deepEqual(emptyAgg, { n: 0, answered: 0, correct: 0, errors: 0, accuracy: 0, avgRetrievalMs: 0, avgBlocks: 0, avgSystemTokens: 0 });
  for (const v of Object.values(emptyAgg)) assert.ok(Number.isFinite(v));
  const agg = aggregateAccuracy([
    { correct: true, retrieval_ms: 10, retrieved_blocks: 5, system_tokens: 100 },
    { correct: false, error: "boom", retrieval_ms: 30, retrieved_blocks: 3, system_tokens: null },
  ]);
  assert.equal(agg.n, 2);
  assert.equal(agg.answered, 1, "an errored row is not an answered row");
  assert.equal(agg.correct, 1);
  assert.equal(agg.errors, 1);
  assert.equal(agg.accuracy, 1, "accuracy divides by answered rows, so an error is unknown, not wrong");
  assert.equal(agg.avgRetrievalMs, 20);
  assert.equal(agg.avgSystemTokens, 100, "a null token count must not count as 0");
  assert.ok(Number.isFinite(agg.accuracy));
  const byCat = groupAggregates([
    { category: "1", correct: true },
    { category: "1", correct: false },
    { category: "2", correct: false, error: "x" },
  ], (r) => r.category);
  assert.equal(byCat["1"].accuracy, 0.5);
  assert.equal(byCat["2"].errors, 1);
  assert.equal(byCat["2"].answered, 0);
  assert.equal(byCat["2"].accuracy, 0, "no answered rows must not become NaN");
  ok("aggregateAccuracy handles zero rows, errors and nulls without NaN");

  // ---------- parseScore ----------
  assert.equal(parseScore('{"score": 4, "reasoning": "yes"}'), 4);
  assert.equal(parseScore('{"score": 0, "reasoning": "no"}'), 0);
  assert.equal(parseScore("4"), 4);
  assert.equal(parseScore("not a score"), 0);
  assert.equal(parseScore('{"score": 3}'), 0);
  ok("parseScore keeps the 4/0 verdict");

  // ---------- holdout ----------
  assert.throws(() => assertPrivateHoldoutPath(path.join(REPO_ROOT, "bench", "holdout.json")), /outside the repository/);
  const outside = path.join(tmp, "private-holdout.json");
  assert.equal(assertPrivateHoldoutPath(outside), fs.realpathSync.native(tmp) + path.sep + "private-holdout.json");
  ok("assertPrivateHoldoutPath rejects the repo and accepts an outside path");

  // ---------- run data paths + numeric flags ----------
  const insideData = path.join(REPO_ROOT, "bench", "data", "locomo", "data", "locomo10.json");
  assert.equal(isUnderRepoPath(insideData), true);
  assert.equal(isUnderRepoPath(outside), false);
  ok("isUnderRepoPath is realpath-aware on both sides of the boundary");

  assert.equal(assertRunDataPath(insideData, "dev"), path.resolve(insideData));
  ok("assertRunDataPath accepts in-repo data in dev");

  assert.throws(() => assertRunDataPath(outside, "dev"), /refusing a private --data path in dev/);
  ok("assertRunDataPath refuses an outside path in dev (the artifact would be public)");

  assert.equal(assertRunDataPath(outside, "holdout"), fs.realpathSync.native(tmp) + path.sep + "private-holdout.json");
  ok("assertRunDataPath accepts an outside path in holdout");

  assert.throws(() => assertRunDataPath(insideData, "holdout"), /outside the repository/);
  assert.throws(() => assertRunDataPath(insideData, "hold"), /--split must be dev or holdout/);
  ok("assertRunDataPath refuses in-repo holdout data and an unknown split");

  assert.equal(parseNumberArg(["--x", "2.5"], "x", null), 2.5);
  assert.equal(parseNumberArg([], "x", 5), 5);
  assert.throws(() => parseNumberArg(["--x", "abc"], "x", null), /must be a number/);
  assert.throws(() => parseNumberArg(["--x", "2.5"], "x", null, { integer: true }), /must be an integer/);
  ok("parseNumberArg reads a finite number and rejects NaN and a fraction");

  assert.equal(parseNumberArg(["--x", "1"], "x", null, { min: 1, max: 50 }), 1);
  assert.throws(() => parseNumberArg(["--x", "0"], "x", null, { min: 1 }), /must be >= 1/);
  assert.throws(() => parseNumberArg(["--x", "51"], "x", null, { max: 50 }), /must be <= 50/);
  ok("parseNumberArg enforces its bounds");

  const report = {
    tag: "t",
    metadata: { commit: "abc", dataset: { path: outside, sha256: "f".repeat(64) } },
    systems: {
      om: { accuracy: 0.5, accuracy_by_category: { "1": { n: 2, accuracy: 0.5 } }, rows: [{ question: "q?" }] },
    },
    rows: [{ question: "q?", answer: "a" }],
  };
  const redacted = redactRowsForHoldout(report);
  assert.equal(redacted.redacted, true);
  assert.deepEqual(redacted.rows, []);
  assert.deepEqual(redacted.systems.om.rows, []);
  assert.equal(redacted.systems.om.accuracy, 0.5);
  assert.equal(redacted.systems.om.accuracy_by_category["1"].n, 2);
  assert.equal(redacted.metadata.dataset.sha256, "f".repeat(64));
  assert.equal(redacted.metadata.dataset.path, null);
  assert.equal(JSON.stringify(redacted).includes("q?"), false, "question text must not survive redaction");
  ok("redactRowsForHoldout drops rows and keeps aggregates");

  // A LongMemEval holdout row's identity rides in several keys, not just `rows`.
  const lmeReport = {
    rows: [{
      question_id: "q1", question_type: "multi-session", answer_session_ids: ["s1"],
      question_ids: ["q2"],
      sources: ["longmemeval:s1"], haystack_dates: ["d"], haystack_sessions: [["x"]],
      haystack_session_ids: ["s1"], session_id: "s1",
    }],
    summary: { evidence_summary: { withGold: 1, evAny: 1 }, sampling: { set_sha256: "a".repeat(64) } },
  };
  const lmeRedacted = redactRowsForHoldout(lmeReport);
  const lmeJson = JSON.stringify(lmeRedacted);
  for (const leak of ["q1", "q2", "multi-session", "answer_session_ids", "haystack_", "longmemeval:s1"]) {
    assert.equal(lmeJson.includes(leak), false, `holdout leak: ${leak}`);
  }
  assert.equal(lmeRedacted.summary.evidence_summary.evAny, 1, "aggregate evidence stays");
  assert.equal(lmeRedacted.summary.sampling.set_sha256, "a".repeat(64), "the set hash stays");
  ok("holdout redaction drops LongMemEval row identity keys, keeps aggregates");

  assert.equal(pct(1, 4), 0.25);
  assert.equal(pct(0, 0), 0);
  ok("pct is zero-safe");

  // ---------- 429 / 408 retry classification ----------
  assert.equal(isFinalHttpStatus(429), false, "429 is a rate refusal, not the answer");
  assert.equal(isFinalHttpStatus(408), false, "408 is a timeout refusal, not the answer");
  assert.equal(isFinalHttpStatus(400), true);
  assert.equal(isFinalHttpStatus(401), true);
  assert.equal(isFinalHttpStatus(404), true);
  assert.equal(isFinalHttpStatus(503), false);
  assert.equal(isFinalHttpStatus(200), false);
  ok("only a non-408/429 4xx is final, so 429/408 retry");

  // ---------- holdout: no per-sample leak ----------
  const holdoutReport = {
    tag: "t",
    split: "holdout",
    sample: "conv-26",
    systems: {
      om: {
        ingest: [{ sampleId: "conv-26", sec: 1 }],
        accuracy: 0.5,
        accuracy_by_category: { "1": { n: 2, accuracy: 0.5 } },
        accuracy_by_sample: { "conv-26": { n: 2, accuracy: 0.5 } },
        stages: {
          stageOrderViolations: {
            count: 1,
            rows: [{ index: 3, sample_id: "conv-26", from: "candidates", to: "relevant" }],
          },
        },
      },
    },
  };
  const holdout = redactRowsForHoldout(holdoutReport);
  const holdoutJson = JSON.stringify(holdout);
  assert.equal(holdoutJson.includes("conv-26"), false, "no sample id may survive redaction");
  assert.equal(holdoutJson.includes("accuracy_by_sample"), false, "per-sample accuracy must go");
  assert.equal(holdoutJson.includes("ingest"), false, "the ingest log must go");
  assert.equal(holdout.systems.om.accuracy_by_category["1"].accuracy, 0.5, "category aggregates stay");
  assert.equal(holdout.systems.om.stages.stageOrderViolations.count, 1, "the stage funnel stays");
  assert.equal(holdout.systems.om.stages.stageOrderViolations.rows.length, 1, "the violation record stays");
  assert.equal("sample_id" in holdout.systems.om.stages.stageOrderViolations.rows[0], false, "but not its sample id");
  ok("holdout redaction drops per-sample accuracy, ingest and every sample id");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`harness selftest: ok (${checks} checks)`);