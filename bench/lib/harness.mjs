/**
 * Shared harness for the bench runners (LoCoMo, evidence audit, later LongMemEval).
 *
 * Plain ESM, node builtins only. It holds the parts both runners must agree on —
 * chunking, the principal-key HTTP client, the reader/judge helpers, the stage
 * funnel and the run metadata — so a number from one ruler can be compared with
 * the other. It deliberately does not own the ov/m0 comparator bridges: those are
 * one runner's business.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BENCH_ROOT = path.dirname(HERE);
export const REPO_ROOT = path.dirname(BENCH_ROOT);

// ---------- args ----------
/** `--name value`, or `fallback` when the flag is absent. A flag with no value throws. */
export function argValue(argv, name, fallback = null) {
  const i = argv.indexOf("--" + name);
  if (i < 0) return fallback;
  const next = argv[i + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new Error(`--${name} requires a value`);
  }
  return next;
}

export function hasFlag(argv, name) {
  return argv.includes("--" + name);
}

/** Integer flag with a clear error, instead of `NaN` flowing into a request body. */
export function parseIntArg(argv, name, fallback = null, { min = null, max = null } = {}) {
  const raw = argValue(argv, name, null);
  if (raw === null) {
    if (fallback === null) throw new Error(`--${name} is required`);
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`--${name} must be an integer, got "${raw}"`);
  if (min !== null && n < min) throw new Error(`--${name} must be >= ${min}, got ${n}`);
  if (max !== null && n > max) throw new Error(`--${name} must be <= ${max}, got ${n}`);
  return n;
}

/**
 * A number flag: `--name 0.35`. `integer` refuses a fractional value, and an
 * out-of-range number is a one-line error instead of a request body the server
 * has to reject. Float flags accept a finite decimal (threshold, rates).
 */
export function parseNumberArg(argv, name, fallback = null, { min = null, max = null, integer = false } = {}) {
  const raw = argValue(argv, name, null);
  if (raw === null) {
    if (fallback === null) throw new Error(`--${name} is required`);
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`--${name} must be a number, got "${raw}"`);
  if (integer && !Number.isInteger(n)) throw new Error(`--${name} must be an integer, got "${raw}"`);
  if (min !== null && n < min) throw new Error(`--${name} must be >= ${min}, got ${n}`);
  if (max !== null && n > max) throw new Error(`--${name} must be <= ${max}, got ${n}`);
  return n;
}

// ---------- files ----------
export function loadJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function sha256File(file) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(file));
  return hash.digest("hex");
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

export function gitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

export function pct(n, d) {
  return d > 0 ? n / d : 0;
}

export function round(n, digits = 3) {
  if (!Number.isFinite(n)) return 0;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

// ---------- concurrency ----------
/** Run `fn` over `items` with at most `limit` in flight, preserving input order. */
export async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workers }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx], idx);
    }
  }));
  return out;
}

// ---------- chunking ----------
export function loCoMoHeader(n, date) {
  return `Session ${n} (${date})`;
}

/** `**speaker**: text [dia_id]` — the shape the Phase 0 baseline was ingested with. */
export function loCoMoLine(turn) {
  return `**${turn.speaker ?? "Unknown"}**: ${turn.text ?? ""}${turn.dia_id ? ` [${turn.dia_id}]` : ""}`;
}

/**
 * Split turns into text chunks, repeating `header` on every chunk so dates and
 * session ids survive retrieval.
 *
 * A turn is `{ role|speaker, text, marker? }`. `formatLine` renders one turn to one
 * line; the default is the LoCoMo shape, so `chunkSession({ header, turns })` with
 * LoCoMo turns reproduces the Phase 0 ingest byte for byte.
 *
 * A turn longer than `chunkChars` becomes its own chunk (it is never dropped and
 * the loop cannot re-examine it), so no input can hang the splitter.
 */
export function chunkSession({ header = "", turns = [], chunkChars = 1000, formatLine = defaultLine }) {
  const chunks = [];
  let cur = [];
  const flush = () => {
    if (!cur.length) return;
    chunks.push({ text: header + "\n" + cur.join("\n"), turns: cur.slice() });
    cur = [];
  };
  for (const turn of turns) {
    const line = formatLine(turn);
    // Length arithmetic kept as the Phase 0 splitter had it (the pending line's
    // separator is not counted) so the baseline ingest stays byte-identical.
    if (cur.length && (header + "\n" + cur.join("\n")).length + line.length > chunkChars) flush();
    cur.push(line);
  }
  flush();
  return chunks;
}

function defaultLine(turn) {
  const who = turn.speaker ?? turn.role ?? "Unknown";
  const marker = turn.marker ?? turn.dia_id;
  return `**${who}**: ${turn.text ?? ""}${marker ? ` [${marker}]` : ""}`;
}

// ---------- open-memory client ----------
/** Read the daemon's principal token from `<home>/principal.key`; null when absent. */
export function readPrincipalToken(home) {
  try {
    return loadJson(path.join(home, "principal.key")).token ?? null;
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

function parseMaybe(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

/**
 * A 4xx is the caller's answer, except 408 and 429: those are the server asking us to
 * come back later, so they retry like a 5xx instead of surfacing as a dead request.
 */
export function isFinalHttpStatus(status) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** JSON over HTTP with bounded retries; only a non-408/429 4xx is final. */
export async function fetchJson(url, init = {}, { timeoutMs = 120_000, tries = 6, label = "http" } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      const text = await r.text();
      if (!r.ok) {
        const err = new Error(`${label} HTTP ${r.status} ${text.slice(0, 160)}`);
        err.status = r.status;
        err.body = text;
        // A caller error is the answer, not a transient failure. Retrying it just
        // multiplies the wait and hides the status from the caller. A 429 (or 408) is
        // the opposite case: it is a rate/readiness refusal and must be retried.
        if (isFinalHttpStatus(r.status)) throw Object.assign(err, { final: true });
        throw err;
      }
      return JSON.parse(text);
    } catch (e) {
      lastErr = e;
      if (e.final) break;
      const rate = /429|504|502|503/.test(String(e));
      await sleep((rate ? 8000 : 2000) * (attempt + 1));
    }
  }
  throw lastErr;
}

/**
 * The daemon client: every route demands the principal token, and no method prints
 * one. `health` is a GET (retried freely); `save`/`search` retry transport/5xx and
 * 408/429, and treat any other 4xx as the answer.
 */
export function createOmClient({ baseUrl, home = null, token = null } = {}) {
  const base = String(baseUrl ?? "").replace(/\/+$/, "");
  const principal = token ?? (home ? readPrincipalToken(home) : null);
  const headers = (extra = {}) => (principal ? { ...extra, "x-ai-memory-principal": principal } : extra);

  const call = async (method, route, body, opts) => {
    const url = base + route;
    const init = { method, headers: headers(body === undefined ? {} : { "Content-Type": "application/json" }) };
    if (body !== undefined) init.body = JSON.stringify(body);
    try {
      const json = await fetchJson(url, init, { label: `om${route}`, ...opts });
      return { ok: true, status: 200, json };
    } catch (e) {
      return { ok: false, status: e.status ?? 0, json: parseMaybe(e.body), error: String(e).slice(0, 300) };
    }
  };

  return {
    baseUrl: base,
    hasToken: Boolean(principal),
    health: (opts = {}) => call("GET", "/health", undefined, { timeoutMs: 5000, tries: 3, ...opts }),
    save: (body, opts = {}) => call("POST", "/memories", body, { timeoutMs: 120_000, tries: 6, ...opts }),
    search: (body, opts = {}) => call("POST", "/memories/search", body, { timeoutMs: 120_000, tries: 6, ...opts }),
    rawPost: (route, body, opts = {}) => call("POST", route, body, { timeoutMs: 120_000, tries: 6, ...opts }),
  };
}

// ---------- reader + judge ----------
/**
 * POST to a chat-completions endpoint. `stream:false` is mandatory: the gateway
 * used for the baseline answers with SSE unless told otherwise, and an SSE body is
 * not JSON.
 */
export async function chatCompletion({
  base, key = null, model, messages, maxTokens = 4000, fallbackMaxTokens = null,
  temperature = 0, timeoutMs = 180_000, tries = 12,
}) {
  if (!base) throw new Error("chatCompletion: base is required");
  if (!model) throw new Error("chatCompletion: model is required");
  const once = async (limit) => {
    const j = await fetchJson(base.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      headers: { ...(key ? { Authorization: "Bearer " + key } : {}), "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, temperature, max_tokens: limit, stream: false }),
    }, { timeoutMs, tries, label: "bench-chat" });
    const msg = j.choices?.[0]?.message ?? {};
    return { text: (msg.content ?? "").trim(), usage: j.usage ?? {} };
  };
  const first = await once(maxTokens);
  // 4000 tokens can still be eaten by reasoning before any answer text appears.
  if (!first.text && fallbackMaxTokens) return once(fallbackMaxTokens);
  return first;
}

export const LOCOMO_JUDGE_SYSTEM =
  "You are an expert grader that determines if answers to questions match a gold standard answer";

/** Verbatim judge_util.llm_grader (Locomo branch): 4 correct, 0 wrong. */
export function judgePromptLoCoMo(question, gold, response) {
  return `Your task is to label an answer to a question by assigning a score of 4 or 0. You will be given the following data:
(1) a question (posed by one user to another user),
(2) a 'gold' (ground truth) answer,
(3) a generated answer

which you will score as 4 or 0.
The point of the question is to ask about something one user should know about the other user based on their prior conversations.
The gold answer will usually be a concise and short answer that includes the referenced topic, for example:
Question: Do you remember what I got the last time I went to Hawaii?
Gold answer: A shell necklace
The generated answer might be much longer, but you should be generous with your grading - as long as it touches on the same topic as the gold answer, it should be counted as correct.
For time related questions, the gold answer will be a specific date, month, year, etc. The generated answer might be much longer or use relative time references (like "last Tuesday" or "next month"), but you should be generous with your grading - as long as it refers to the same date or time period as the gold answer, it should be counted as correct. Even if the format differs (e.g., "May 7th" vs "7 May"), consider it correct if it's the same date.

Scoring rule:
- Output score 4 if the generated answer should be considered CORRECT.
- Output score 0 if the generated answer should be considered WRONG.

Now it's time for the real question:
Question: ${question}
Gold answer: ${gold}
Generated answer: ${response}

First, provide a short (one sentence) explanation of your reasoning.
Respond with JSON only: {"score": 4 or 0, "reasoning": "your explanation"}`;
}

export function parseScore(text) {
  let score = 0;
  try {
    // A bare `4` is valid JSON, so the number branch has to come before `.score`:
    // otherwise the parse succeeds and the score reads undefined.
    const parsed = JSON.parse(text);
    score = typeof parsed === "number" ? parsed : Number(parsed.score);
  } catch {
    const m = /"score"\s*:\s*([0-4])/.exec(text) ?? /\b([0-4])\b/.exec(text);
    score = m ? Number(m[1]) : 0;
  }
  return score === 4 ? 4 : 0;
}

// ---------- stage funnel ----------
const STAGE_NAMES = ["candidates", "relevant", "passedGate", "afterMmr", "afterBudget", "returned"];
const STAGE_STEPS = [
  ["candidateToRelevant", "candidates", "relevant"],
  ["relevantToGate", "relevant", "passedGate"],
  ["gateToMmr", "passedGate", "afterMmr"],
  ["mmrToBudget", "afterMmr", "afterBudget"],
  ["budgetToReturned", "afterBudget", "returned"],
];

/**
 * Aggregate `SearchResult.stages` across rows, so "never reached" and "reached and
 * cut" are separate numbers. Losses are the fraction dropped at a step against the
 * previous stage's total (0 when that total is 0). A row whose funnel goes back up
 * is counted in `stageOrderViolations` rather than smoothed away.
 */
export function summarizeStages(rows) {
  const sums = Object.fromEntries(STAGE_NAMES.map((k) => [k, 0]));
  const violations = [];
  let withStages = 0;
  rows.forEach((row, index) => {
    const s = row?.stages;
    if (!s) return;
    withStages++;
    for (const k of STAGE_NAMES) sums[k] += Number(s[k]) || 0;
    for (let i = 1; i < STAGE_NAMES.length; i++) {
      const from = STAGE_NAMES[i - 1];
      const to = STAGE_NAMES[i];
      if ((Number(s[to]) || 0) > (Number(s[from]) || 0)) {
        violations.push({ index, sample_id: row.sample_id ?? null, from, to, value: s[to], previous: s[from] });
      }
    }
  });
  const avg = Object.fromEntries(STAGE_NAMES.map((k) => [k, withStages ? sums[k] / withStages : 0]));
  const loss = {};
  for (const [name, from, to] of STAGE_STEPS) loss[name] = sums[from] > 0 ? (sums[from] - sums[to]) / sums[from] : 0;
  return {
    questions: rows.length,
    withStages,
    sums,
    avg,
    loss,
    stageOrderViolations: { count: violations.length, rows: violations },
  };
}

// ---------- accuracy ----------
function meanOf(rows, f) {
  const vals = rows.map(f).filter((v) => typeof v === "number" && Number.isFinite(v));
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
}
const num = (v) => (typeof v === "number" ? v : null);

/** Accuracy / error / cost totals. Zero rows is 0, never NaN. */
export function aggregateAccuracy(rows) {
  const n = rows.length;
  // An errored row (rate limit, restart) never reached the judge. It is unknown, not
  // wrong, so accuracy is correct / answered and `errors` is reported on its own.
  const errors = rows.filter((r) => r.error).length;
  const answered = n - errors;
  const correct = rows.filter((r) => r.correct === true).length;
  return {
    n,
    answered,
    correct,
    errors,
    accuracy: answered ? correct / answered : 0,
    avgRetrievalMs: meanOf(rows, (r) => num(r.retrieval_ms)),
    avgBlocks: meanOf(rows, (r) => num(r.retrieved_blocks)),
    avgSystemTokens: meanOf(rows, (r) => num(r.system_tokens)),
  };
}

export function groupBy(rows, keyFn) {
  const groups = {};
  for (const row of rows) {
    const key = keyFn(row);
    if (key === undefined || key === null) continue;
    (groups[key] ??= []).push(row);
  }
  return groups;
}

/** `{ key: aggregateAccuracy(rows) }` — per category, per conversation, whatever. */
export function groupAggregates(rows, keyFn) {
  const groups = groupBy(rows, keyFn);
  return Object.fromEntries(Object.keys(groups).sort().map((k) => [k, aggregateAccuracy(groups[k])]));
}

// ---------- metadata + holdout ----------
/**
 * The reproducible header of a run: which commit, which dataset bytes, which models.
 * Callers pass only non-secret settings; no key or principal token is accepted here.
 */
export function runMetadata({
  datasetPath = null, samples = 0, questions = 0, split = "dev",
  reader = null, judge = null, settings = {}, health = null, startedAt = null,
} = {}) {
  const dataset = datasetPath
    ? {
        path: path.resolve(datasetPath),
        sha256: sha256File(datasetPath),
        bytes: fs.statSync(datasetPath).size,
        samples,
        questions,
      }
    : { path: null, sha256: null, bytes: 0, samples, questions };
  return {
    commit: gitHead(),
    dataset,
    reader: reader ? { base: reader.base ?? null, model: reader.model ?? null } : null,
    judge: judge ? { base: judge.base ?? null, model: judge.model ?? null } : null,
    embedding: health ? { provider: health.embedding ?? null, dim: health.dim ?? null } : null,
    settings,
    split,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

function realish(p) {
  // realpath, falling back to the nearest existing ancestor so a holdout path that
  // does not exist yet is still judged by where it would live.
  let cur = path.resolve(p);
  const rest = [];
  while (true) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/** True when `p` resolves to the repository root or a path under it. */
export function isUnderRepoPath(p) {
  const target = realish(p);
  const root = realish(REPO_ROOT);
  const norm = (s) => s.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
  return norm(target) === norm(root) || norm(target).startsWith(norm(root) + "/");
}

/** A holdout dataset must live outside the repository; inside it, it is published. */
export function assertPrivateHoldoutPath(dataPath) {
  if (!dataPath) throw new Error("holdout requires --data <path>");
  const target = realish(dataPath);
  if (isUnderRepoPath(target)) {
    throw new Error(`holdout data must live outside the repository (${target} is under ${realish(REPO_ROOT)})`);
  }
  return target;
}

/**
 * The one `--data` gate both splits share. Dev may only read data that lives in the
 * repository (a private path in a dev artifact publishes the row identities); holdout
 * may only read data that does not. The split name itself is validated here so a
 * typo cannot silently pick dev.
 */
export function assertRunDataPath(dataPath, split = "dev") {
  if (split === "holdout") return assertPrivateHoldoutPath(dataPath);
  if (split !== "dev") throw new Error(`--split must be dev or holdout, got "${split}"`);
  if (!dataPath) throw new Error("dev requires --data <path>");
  if (isUnderRepoPath(dataPath)) return path.resolve(dataPath);
  throw new Error(
    `refusing a private --data path in dev (${path.resolve(dataPath)}): pass --split holdout so the artifact is redacted`,
  );
}

const REDACT_KEYS = new Set([
  "rows", "question", "questions_text", "answer", "answers", "golds", "evidence",
  "missed_ids", "prompt", "block_scores", "uris", "text", "snippet", "snippets",
  // A released holdout artifact is aggregate scores and hashes. Per-sample accuracy,
  // the ingest log and every sample id name the rows behind the number.
  "accuracy_by_sample", "ingest", "sample", "sample_id", "sampleId",
  // A LongMemEval row's identity is its question id, the sessions that answer it and
  // the session ids in its haystack. Any one of those names the private question.
  "question_id", "question_ids", "answer_session_ids", "sources", "session_id", "sessionId",
  "haystack_session_ids", "haystack_dates", "haystack_sessions", "question_type",
]);

/** Holdout output: aggregates and hashes only — no row, no question, no answer. */
export function redactRowsForHoldout(report) {
  const clone = JSON.parse(JSON.stringify(report));
  const walk = (node, parentKey = null) => {
    if (Array.isArray(node)) return node.forEach((n) => walk(n, parentKey));
    if (!node || typeof node !== "object") return;
    for (const key of Object.keys(node)) {
      // A stage-order violation row is a funnel diagnostic, not a result row: it stays
      // (its sample id does not), because "which step went backwards" is the number.
      const keep = key === "rows" && parentKey === "stageOrderViolations";
      if (REDACT_KEYS.has(key) && !keep) {
        delete node[key];
      } else {
        walk(node[key], key);
      }
    }
  };
  walk(clone);
  // The dataset's own path names the operator's machine; the hash is the identity.
  if (clone.metadata?.dataset) clone.metadata.dataset.path = null;
  clone.redacted = true;
  if (clone.systems && typeof clone.systems === "object") {
    for (const sys of Object.values(clone.systems)) {
      if (sys && typeof sys === "object") sys.rows = [];
    }
  }
  clone.rows = [];
  return clone;
}