/**
 * LongMemEval helper layer: sampling, prompt shapes, evidence scoring.
 *
 * Pure functions only — no CLI, no I/O — so the selftest can pin the protocol
 * without a dataset or a server. The runner (bench/run-longmemeval.mjs) supplies
 * the files and the network. Prompts are the official LongMemEval non-CoT
 * templates; the judge parser is the official substring check, not an LLM.
 */
import crypto from "node:crypto";
import { chunkSession } from "./harness.mjs";

/** The public cleaned split. Hash and byte count are the identity of the ruler. */
export const LME_DATASET = {
  file: "longmemeval_s_cleaned.json",
  bytes: 277383467,
  sha256: "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442",
  url: "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json",
};

export const LME_ABILITIES = [
  "information-extraction",
  "multi-session",
  "knowledge-update",
  "temporal-reasoning",
  "abstention",
];

const IE_TYPES = ["single-session-user", "single-session-assistant", "single-session-preference"];

/** The six question types. Abstention rows keep one of these types in the data. */
export const LME_TYPES = [...IE_TYPES, "multi-session", "knowledge-update", "temporal-reasoning"];

export const LME_READER_SYSTEM = "You are a helpful assistant.";
export const LME_JUDGE_SYSTEM = "You are a strict evaluator. Answer yes or no only.";

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function isAbstention(q) {
  return String(q?.question_id ?? "").endsWith("_abs");
}

/**
 * The ability a question is scored under. `_abs` wins over the underlying
 * question type: an abstention is a different skill, not a fifth type.
 */
export function abilityOf(q) {
  const id = q?.question_id ?? "";
  if (isAbstention(q)) return "abstention";
  const type = q?.question_type;
  if (IE_TYPES.includes(type)) return "information-extraction";
  if (type === "multi-session") return "multi-session";
  if (type === "knowledge-update") return "knowledge-update";
  if (type === "temporal-reasoning") return "temporal-reasoning";
  throw new Error(`unknown question_type "${type}" for question ${id}`);
}

/** The underlying question type, used for per-type counts (six keys). */
export function lmeTypeOf(q) {
  return q?.question_type;
}

/**
 * Pick the fixed 100-question slice. Order inside an ability is a hash of
 * seed + question_id, so the set is reproducible without shipping the ids.
 * Information extraction is stratified: its three subtypes are interleaved
 * user -> assistant -> preference, so one subtype cannot fill the bucket.
 */
export function selectSample(questions, { seed = 20261120, perAbility = 20, limit = Infinity } = {}) {
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new Error("dataset must be a non-empty array of questions");
  }
  if (!Number.isInteger(seed)) throw new Error(`seed must be an integer, got ${seed}`);
  if (!Number.isInteger(perAbility) || perAbility < 1) {
    throw new Error(`perAbility must be an integer >= 1, got ${perAbility}`);
  }
  const cap = limit === Infinity ? Infinity : Number(limit);
  if (!(cap === Infinity || (Number.isInteger(cap) && cap >= 0))) {
    throw new Error(`limit must be a non-negative integer or Infinity, got ${limit}`);
  }
  const seen = new Set();
  for (const q of questions) {
    if (typeof q?.question_id !== "string" || !q.question_id) {
      throw new Error("every question needs a non-empty string question_id");
    }
    if (seen.has(q.question_id)) throw new Error(`duplicate question_id: ${q.question_id}`);
    seen.add(q.question_id);
  }

  const hashKey = (q) => sha256Hex(seed + ":" + q.question_id);
  const byHash = (a, b) => {
    const ha = hashKey(a);
    const hb = hashKey(b);
    if (ha !== hb) return ha < hb ? -1 : 1;
    return a.question_id < b.question_id ? -1 : 1;
  };

  const buckets = new Map(LME_ABILITIES.map((ability) => [ability, []]));
  const ieGroups = new Map();
  for (const q of questions) {
    const ability = abilityOf(q);
    if (ability === "information-extraction") {
      const type = lmeTypeOf(q);
      if (!ieGroups.has(type)) ieGroups.set(type, []);
      ieGroups.get(type).push(q);
    } else {
      buckets.get(ability).push(q);
    }
  }

  // Round-robin keeps the subtype mix even even when the counts are not.
  const ieRoundRobin = [];
  const groups = IE_TYPES.map((type) => {
    const list = (ieGroups.get(type) ?? []).slice().sort(byHash);
    return list;
  });
  for (let any = true; any; ) {
    any = false;
    for (const group of groups) {
      const next = group.shift();
      if (next) {
        ieRoundRobin.push(next);
        any = true;
      }
    }
  }
  buckets.set("information-extraction", ieRoundRobin);

  const deficits = [];
  const taken = [];
  for (const ability of LME_ABILITIES) {
    // IE is already in round-robin order (each subtype hash-sorted). Sorting the
    // interleaved list again would let one subtype fill the bucket.
    const pool = ability === "information-extraction"
      ? buckets.get(ability)
      : buckets.get(ability).slice().sort(byHash);
    const take = pool.slice(0, perAbility);
    if (take.length < perAbility) {
      deficits.push({ ability, requested: perAbility, available: take.length });
    }
    taken.push(take);
  }

  // A cap takes one per ability at a time: slicing the ability-ordered list would
  // hand a smoke run 4 information-extraction questions and nothing else.
  let selected = taken.flat();
  if (cap !== Infinity && cap < selected.length) {
    selected = [];
    for (let i = 0; selected.length < cap; i += 1) {
      const before = selected.length;
      for (const take of taken) {
        if (i < take.length && selected.length < cap) selected.push(take[i]);
      }
      if (selected.length === before) break;
    }
  }
  const counts_by_ability = {};
  for (const ability of LME_ABILITIES) counts_by_ability[ability] = 0;
  const counts_by_type = {};
  for (const type of LME_TYPES) counts_by_type[type] = 0;
  for (const q of selected) {
    counts_by_ability[abilityOf(q)] += 1;
    // An abstention row keeps its underlying type here; it is counted as its own
    // ability above, so the two maps are different populations, not a double count.
    const type = lmeTypeOf(q);
    if (type in counts_by_type) counts_by_type[type] += 1;
  }

  const ids = selected.map((q) => q.question_id).sort();
  return {
    questions: selected,
    requested: perAbility,
    selectedCount: selected.length,
    counts_by_ability,
    counts_by_type,
    set_sha256: sha256Hex(ids.join("\n")),
    deficits,
  };
}

/**
 * One session as ingestable chunks. The header carries session id and date so a
 * retrieved chunk is still attributable without the hidden row.
 */
export function buildSessionChunks({ sessionId, date, turns, chunkChars = 1000 }) {
  const header = `Session ${sessionId} (${date || "unknown date"})`;
  return chunkSession({
    header,
    turns: Array.isArray(turns) ? turns : [],
    chunkChars,
    formatLine: (turn) => `**${turn.role}**: ${turn.content}`,
  }).map((chunk) => chunk.text);
}

/** Official non-CoT reader prompt. Includes every retrieved chunk exactly once. */
export function buildReaderPrompt({ question, questionDate, retrieved = [] }) {
  const blocks = retrieved.map((entry, i) => {
    const date = entry.date || "unknown date";
    return "\n### Session " + (i + 1) + ":\nSession Date: " + date + "\nSession Content:\n" + entry.text + "\n";
  });
  return (
    "I will give you several history chats between you and a user. Please answer the question based on the relevant chat history.\n\n\nHistory Chats:\n\n" +
    blocks.join("") +
    "\nCurrent Date: " + questionDate +
    "\nQuestion: " + question +
    "\nAnswer:"
  );
}

const JUDGE_HEAD =
  "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes.";
const JUDGE_SUBSET =
  "If the response only contains a subset of the information required by the answer, answer no.";
const JUDGE_UPDATE =
  "If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.";
const JUDGE_OFF_BY_ONE =
  "In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct.";

/**
 * The official judge prompt for a type. Abstention has its own template; the
 * preference rubric is not a "correct answer"; temporal reasoning tolerates the
 * off-by-one the official protocol tolerates.
 */
export function judgePromptLongMemEval({ questionType, abstention = false, question, answer, response }) {
  const gold = Array.isArray(answer) ? answer.join("; ") : answer;
  if (abstention) {
    return (
      "I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\n" +
      "Question: " + question + "\n\nExplanation: " + gold + "\n\nModel Response: " + response +
      "\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only."
    );
  }
  if (questionType === "single-session-preference") {
    return (
      "I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\n" +
      "Question: " + question + "\n\nRubric: " + gold + "\n\nModel Response: " + response +
      "\n\nIs the model response correct? Answer yes or no only."
    );
  }
  const rules = questionType === "knowledge-update" ? JUDGE_UPDATE : JUDGE_SUBSET;
  const first = questionType === "temporal-reasoning"
    ? `${JUDGE_HEAD} ${rules} ${JUDGE_OFF_BY_ONE}`
    : `${JUDGE_HEAD} ${rules}`;
  return (
    first + "\n\nQuestion: " + question + "\n\nCorrect Answer: " + gold +
    "\n\nModel Response: " + response + "\n\nIs the model response correct? Answer yes or no only."
  );
}

/** The official parser: a "yes" anywhere in the lowercase judge text. */
export function parseYesNo(text) {
  return String(text ?? "").toLowerCase().includes("yes");
}

/** `longmemeval:<session_id>` -> `<session_id>`; anything else -> null. */
export function sessionIdFromSource(source) {
  const s = String(source ?? "");
  return s.startsWith("longmemeval:") ? s.slice("longmemeval:".length) : null;
}

/**
 * Two accuracy denominators: `accuracy` over n (an error is wrong, the Phase 0
 * convention) and `accuracy_answered` over the rows that produced a verdict.
 * A flaky gateway must not improve a score by refusing to answer.
 */
export function scoreAccuracy(rows) {
  const n = rows.length;
  const errors = rows.filter((r) => r.error).length;
  const answered = rows.filter((r) => !r.error && r.correct !== null && r.correct !== undefined);
  const correct = answered.filter((r) => r.correct === true).length;
  return {
    n,
    answered: answered.length,
    correct,
    errors,
    accuracy: n ? correct / n : null,
    accuracy_answered: answered.length ? correct / answered.length : null,
  };
}

/**
 * Session-level evidence. A row with no gold sessions is skipped rather than
 * counted wrong: there is nothing to retrieve, so recall is undefined there.
 */
export function scoreEvidence({ retrieved = [], goldSessionIds = [] }) {
  const gold = [...new Set(goldSessionIds)];
  if (gold.length === 0) {
    return { goldCount: 0, hitCount: 0, evAny: null, evAll: null, skipped: true, hit_ids: [], retrieved_sessions: retrieved.length };
  }
  const goldSet = new Set(gold);
  const hit = new Set();
  for (const entry of retrieved) {
    const id = sessionIdFromSource(entry?.source);
    if (id && goldSet.has(id)) hit.add(id);
  }
  return {
    goldCount: gold.length,
    hitCount: hit.size,
    evAny: hit.size > 0,
    evAll: hit.size === gold.length,
    skipped: false,
    hit_ids: [...hit],
    retrieved_sessions: retrieved.length,
  };
}