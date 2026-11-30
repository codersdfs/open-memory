/**
 * Selftest for the LongMemEval helper layer. Synthetic rows only: no dataset,
 * no server. Pins the sampling reproducibility, the official prompt shapes and
 * the evidence arithmetic the runner relies on.
 */
import assert from "node:assert/strict";
import {
  LME_ABILITIES,
  LME_TYPES,
  LME_DATASET,
  LME_READER_SYSTEM,
  LME_JUDGE_SYSTEM,
  abilityOf,
  lmeTypeOf,
  selectSample,
  buildSessionChunks,
  buildReaderPrompt,
  judgePromptLongMemEval,
  parseYesNo,
  scoreEvidence,
  scoreAccuracy,
  sessionIdFromSource,
} from "./longmemeval.mjs";

let checks = 0;
function ok(label) {
  checks += 1;
  console.error(`ok ${checks} - ${label}`);
}

function row(id, type) {
  return {
    question_id: id,
    question_type: type,
    question: `question ${id}`,
    answer: [`answer ${id}`],
    question_date: "2023/05/01 (Mon) 00:00",
    haystack_dates: ["2023/01/01 (Sun) 00:00"],
    haystack_session_ids: ["s-1"],
    haystack_sessions: [[{ role: "user", content: "hello" }]],
    answer_session_ids: ["s-1"],
  };
}

// Four rows per type, plus abstention rows carrying an underlying type.
const fixture = [];
for (const type of LME_TYPES) {
  for (let i = 0; i < 4; i += 1) fixture.push(row(`q-${type}-${i}`, type));
}
for (let i = 0; i < 3; i += 1) fixture.push(row(`abs-${i}_abs`, "multi-session"));

// ---------- abilityOf ----------
assert.equal(abilityOf(row("a", "single-session-user")), "information-extraction");
assert.equal(abilityOf(row("b", "single-session-assistant")), "information-extraction");
assert.equal(abilityOf(row("c", "single-session-preference")), "information-extraction");
assert.equal(abilityOf(row("d", "multi-session")), "multi-session");
assert.equal(abilityOf(row("e", "knowledge-update")), "knowledge-update");
assert.equal(abilityOf(row("f", "temporal-reasoning")), "temporal-reasoning");
assert.equal(abilityOf(row("g_abs", "single-session-user")), "abstention", "_abs wins over the type");
assert.throws(() => abilityOf(row("h", "carry-over")), /unknown question_type "carry-over" for question h/);
assert.equal(lmeTypeOf(row("i_abs", "knowledge-update")), "knowledge-update");
ok("abilityOf maps five abilities, _abs wins, unknown type throws");

// ---------- selectSample ----------
const first = selectSample(fixture, { seed: 20261120, perAbility: 3 });
const again = selectSample(fixture, { seed: 20261120, perAbility: 3 });
assert.deepEqual(first.questions.map((q) => q.question_id), again.questions.map((q) => q.question_id));
assert.deepEqual(first, again);
assert.equal(first.selectedCount, 15);
assert.deepEqual(Object.keys(first.counts_by_ability).sort(), [...LME_ABILITIES].sort());
for (const ability of LME_ABILITIES) assert.equal(first.counts_by_ability[ability], 3, `${ability} filled`);
assert.deepEqual(Object.keys(first.counts_by_type).sort(), [...LME_TYPES].sort());
assert.match(first.set_sha256, /^[0-9a-f]{64}$/);
ok("selection is deterministic, fills every ability, and reports both count maps");

const ieTypes = first.questions.filter((q) => abilityOf(q) === "information-extraction").map((q) => q.question_type);
assert.deepEqual(ieTypes, [
  "single-session-user",
  "single-session-assistant",
  "single-session-preference",
], "the round-robin order survives selection");
ok("information extraction round-robins all three subtypes");

const capped = selectSample(fixture, { perAbility: 3, limit: 4 });
assert.equal(capped.selectedCount, 4);
assert.deepEqual(
  capped.questions.map((q) => q.question_id),
  [first.questions[0], first.questions[3], first.questions[6], first.questions[9]].map((q) => q.question_id),
  "a short cap round-robins across abilities instead of taking a prefix",
);
assert.equal(new Set(capped.questions.map(abilityOf)).size, 4, "four different abilities under a cap of 4");
assert.notEqual(capped.set_sha256, first.set_sha256);
ok("limit caps round-robin across abilities, deterministically");

const wide = selectSample(fixture, { perAbility: 20 });
assert.equal(wide.deficits.length, LME_ABILITIES.length);
assert.equal(wide.deficits.find((d) => d.ability === "information-extraction").available, 12);
ok("a short bucket records a deficit instead of failing");

assert.throws(() => selectSample([row("dup", "multi-session"), row("dup", "multi-session")]), /duplicate question_id: dup/);
assert.throws(() => selectSample([]), /non-empty/);
ok("selection rejects an empty dataset and duplicate ids");

// ---------- chunks ----------
const turns = [
  { role: "user", content: "I moved to Berlin in May 2022." },
  { role: "assistant", content: "Noted." },
  { role: "user", content: "x".repeat(200) },
];
const chunks = buildSessionChunks({ sessionId: "lme-s1", date: "2022/05/03", turns, chunkChars: 80 });
assert.ok(chunks.length >= 2);
for (const chunk of chunks) assert.match(chunk, /^Session lme-s1 \(2022\/05\/03\)\n/);
const joined = chunks.join("\n");
for (const turn of turns) assert.ok(joined.includes(turn.content), `lost turn: ${turn.role}`);
assert.ok(chunks.some((chunk) => chunk.includes("x".repeat(200))), "the long turn is emitted");
ok("buildSessionChunks repeats the header, keeps every turn, emits the long turn");

const unknownDate = buildSessionChunks({ sessionId: "lme-s2", date: null, turns: [turns[0]], chunkChars: 1000 });
assert.match(unknownDate[0], /^Session lme-s2 \(unknown date\)/);
ok("buildSessionChunks falls back to unknown date");

// ---------- reader prompt ----------
const prompt = buildReaderPrompt({
  question: "Where did I move?",
  questionDate: "2023/05/01 (Mon) 00:00",
  retrieved: [
    { text: "chunk one text", source: "longmemeval:s-1", date: "2022/05/03" },
    { text: "chunk two text", source: "longmemeval:s-2", date: null },
  ],
});
const PREFIX = "I will give you several history chats between you and a user. Please answer the question based on the relevant chat history.\n\n\nHistory Chats:\n\n";
assert.ok(prompt.startsWith(PREFIX), "official prefix");
assert.ok(prompt.includes("Current Date: 2023/05/01 (Mon) 00:00"));
assert.ok(prompt.includes("Question: Where did I move?"));
assert.ok(prompt.includes("### Session 1:\nSession Date: 2022/05/03\nSession Content:\nchunk one text"));
assert.ok(prompt.includes("### Session 2:\nSession Date: unknown date\nSession Content:\nchunk two text"));
assert.ok(prompt.endsWith("Answer:"));
assert.equal(prompt.split("chunk one text").length - 1, 1, "each chunk appears once");
ok("buildReaderPrompt carries the official prefix, dates, question and every chunk once");

// ---------- judge prompts ----------
const base = { question: "When?", answer: ["2022", "May"], response: "May 2022" };
const generic = judgePromptLongMemEval({ ...base, questionType: "multi-session" });
assert.ok(generic.includes("subset of the information required by the answer"));
assert.ok(generic.includes("Correct Answer: 2022; May"));
assert.ok(generic.includes("Model Response: May 2022"));
assert.ok(generic.includes("Is the model response correct? Answer yes or no only."));

const temporal = judgePromptLongMemEval({ ...base, questionType: "temporal-reasoning" });
assert.ok(temporal.includes("do not penalize off-by-one errors for the number of days"));
assert.ok(temporal.indexOf("off-by-one") < temporal.indexOf("Question:"), "sentence precedes the question block");

const updated = judgePromptLongMemEval({ ...base, questionType: "knowledge-update" });
assert.ok(updated.includes("previous information along with an updated answer"));
assert.ok(!updated.includes("subset of the information required"), "subset sentence replaced");

const preference = judgePromptLongMemEval({ ...base, questionType: "single-session-preference" });
assert.ok(preference.includes("rubric for desired personalized response"));
assert.ok(preference.includes("Rubric: 2022; May"));

const abstention = judgePromptLongMemEval({ ...base, questionType: "multi-session", abstention: true });
assert.ok(abstention.includes("unanswerable question"));
assert.ok(abstention.includes("Explanation: 2022; May"));
assert.ok(abstention.includes("Does the model correctly identify the question as unanswerable?"));
ok("judgePromptLongMemEval selects the official template for every type and abstention");

// ---------- parser + evidence ----------
assert.equal(parseYesNo("Yes"), true);
assert.equal(parseYesNo("yes, the response is correct"), true);
assert.equal(parseYesNo("No"), false);
assert.equal(parseYesNo(""), false);
assert.equal(parseYesNo(null), false);
ok("parseYesNo is the official lowercase substring check");

assert.equal(sessionIdFromSource("longmemeval:s-7"), "s-7");
assert.equal(sessionIdFromSource("other:s-7"), null);
ok("sessionIdFromSource strips only the longmemeval prefix");

const retrieved = [{ source: "longmemeval:s-1" }, { source: "longmemeval:s-9" }];
const partial = scoreEvidence({ retrieved, goldSessionIds: ["s-1", "s-2"] });
assert.equal(partial.goldCount, 2);
assert.equal(partial.hitCount, 1);
assert.equal(partial.evAny, true);
assert.equal(partial.evAll, false);
assert.deepEqual(partial.hit_ids, ["s-1"]);
assert.equal(partial.retrieved_sessions, 2);

const full = scoreEvidence({ retrieved, goldSessionIds: ["s-1"] });
assert.equal(full.evAny, true);
assert.equal(full.evAll, true);

const miss = scoreEvidence({ retrieved, goldSessionIds: ["s-3"] });
assert.equal(miss.evAny, false);
assert.equal(miss.evAll, false);

const skipped = scoreEvidence({ retrieved, goldSessionIds: [] });
assert.equal(skipped.skipped, true);
assert.equal(skipped.evAny, null);
assert.equal(skipped.evAll, null);
ok("scoreEvidence separates partial, full, miss and no-gold rows");

// ---------- accuracy denominators ----------
const scored = scoreAccuracy([
  { correct: true, error: null },
  { correct: false, error: null },
  { correct: null, error: "judge timeout" },
]);
assert.equal(scored.n, 3);
assert.equal(scored.answered, 2);
assert.equal(scored.correct, 1);
assert.equal(scored.errors, 1);
assert.equal(scored.accuracy, 1 / 3, "an error counts as wrong in accuracy");
assert.equal(scored.accuracy_answered, 1 / 2, "accuracy_answered excludes the error");
const emptyScore = scoreAccuracy([]);
assert.equal(emptyScore.accuracy, null);
assert.equal(emptyScore.accuracy_answered, null);
ok("scoreAccuracy counts errors wrong and reports both denominators");

// ---------- constants ----------
assert.match(LME_DATASET.sha256, /^[0-9a-f]{64}$/);
assert.equal(LME_DATASET.file, "longmemeval_s_cleaned.json");
assert.equal(LME_READER_SYSTEM, "You are a helpful assistant.");
assert.equal(LME_JUDGE_SYSTEM, "You are a strict evaluator. Answer yes or no only.");
ok("dataset identity and system strings are pinned");

console.error(`longmemeval selftest: ok (${checks} checks)`);