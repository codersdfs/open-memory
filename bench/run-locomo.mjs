/**
 * LoCoMo benchmark: open-memory (this repo), optionally head-to-head with
 * OpenViking / mem0.
 *
 * Both systems get the same conversations, the same questions, the same reader
 * model and the same judge prompt. Only the memory system differs.
 *
 *   node bench/run-locomo.mjs                              # om, all 10 conversations
 *   node bench/run-locomo.mjs --systems ov,om --samples 0 --limit 30 --tag smoke
 *   node bench/run-locomo.mjs --split holdout --data D:/private/holdout.json --json D:/private/out.json
 *
 * Retrieval/generation/judging protocol is copied from OpenViking's own harness
 * (benchmark/RAG: src/adapters/locomo_adapter.py + src/core/judge_util.py) so the
 * numbers are comparable with the ones OpenViking publishes. The shared, runner-
 * agnostic half lives in bench/lib/harness.mjs; this file owns the dataset shape,
 * the prompt, and the comparator bridges.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  BENCH_ROOT, argValue, hasFlag, loadJson, writeJson, parseIntArg,
  chunkSession, loCoMoHeader, loCoMoLine, mapPool, createOmClient,
  chatCompletion, LOCOMO_JUDGE_SYSTEM, judgePromptLoCoMo, parseScore,
  summarizeStages, aggregateAccuracy, groupAggregates, runMetadata,
  assertRunDataPath, redactRowsForHoldout,
} from "./lib/harness.mjs";

const DOCS = path.join(BENCH_ROOT, "docs");
const RESULTS = path.join(BENCH_ROOT, "results");
const DEFAULT_DATA = path.join(BENCH_ROOT, "data", "locomo", "data", "locomo10.json");
const OV_PY = "C:/Users/frank/AppData/Roaming/uv/tools/openviking/Scripts/python.exe";
const MEM0_PY = path.join(BENCH_ROOT, ".venv-mem0", "Scripts", "python.exe");
const OM_BASE = process.env.OM_BASE ?? "http://127.0.0.1:7412";
const OV_URL = process.env.OPENVIKING_URL ?? "http://127.0.0.1:1933";
// Reader + judge. Defaults to the local omniroute gateway with the model the run is pinned to.
const BENCH_BASE = process.env.BENCH_BASE ?? "http://localhost:20128/v1";
const BENCH_KEY = process.env.BENCH_KEY ?? "omniroute";
const MODEL = process.env.BENCH_MODEL ?? "vyceai/deepseek-v4.1";
// P7 (ADR-0049): the daemon this harness talks to serves one principal; its token lives
// in the memory home's principal.key, the same file every other client reads.
const OM_HOME = process.env.AI_MEMORY_HOME ?? path.join(os.homedir(), ".ai-memory");

const HELP = `LoCoMo bench runner — open-memory, optionally vs OpenViking / mem0.

  --systems list      systems to run: om | ov | m0 | ov,om (default om)
  --samples 0,1       explicit conversation indices (default: every conversation)
  --all               select every conversation (the default when --samples is absent;
                      passing both --all and --samples is an error)
  --limit N           cap questions per system
  --data <path>       LoCoMo-format JSON (default ${DEFAULT_DATA})
  --split dev|holdout dev writes rows; holdout writes aggregates only and requires
                      --data outside this repo (default dev)
  --deep              forward deep:true in the OM search body (dormant until Phase 2)
  --json <path>       also write the final report to this path
  --tag <name>        output file tag (default run)
  --concurrency N     parallel questions (default 8)
  --reuse-ingest      skip ingest, reuse what the systems already hold
  --retry <file.json> re-run only the rows that errored in that result file
  --help              this text, then exit

Environment: OM_BASE, AI_MEMORY_HOME, OPENVIKING_URL, BENCH_BASE, BENCH_KEY, BENCH_MODEL.
`;

const argv = process.argv.slice(2);
if (hasFlag(argv, "help")) {
  process.stdout.write(HELP);
  process.exit(0);
}

/** One line on stderr, exit 1 — a bad flag must never reach a request body. */
function die(message) {
  process.stderr.write(message + "\n");
  process.exit(1);
}

const SYSTEMS_ARG = argValue(argv, "systems", "om");
const SYSTEMS = SYSTEMS_ARG === "both" ? ["ov", "om"] : SYSTEMS_ARG.split(",").map((s) => s.trim()).filter(Boolean);
const KNOWN_SYSTEMS = new Set(["ov", "om", "m0"]);
for (const s of SYSTEMS) if (!KNOWN_SYSTEMS.has(s)) throw new Error(`--systems: unknown system "${s}"`);

const SAMPLES_ARG = argValue(argv, "samples", null);
if (SAMPLES_ARG !== null && hasFlag(argv, "all")) throw new Error("--all and --samples are mutually exclusive");
const SAMPLES = SAMPLES_ARG === null ? null : SAMPLES_ARG.split(",").map((s) => Number(s.trim()));
if (SAMPLES && SAMPLES.some((n) => !Number.isInteger(n) || n < 0)) throw new Error("--samples must be comma-separated indices");

const DATA_ARG = argValue(argv, "data", null);
const DATA = DATA_ARG ?? DEFAULT_DATA;
const SPLIT = argValue(argv, "split", "dev");
if (SPLIT === "holdout" && DATA_ARG === null) die("--split holdout requires --data <path>");
// The split decides which side of the repo boundary the data may live on: dev rows
// are published, so a private path there would publish the conversations. One line
// on stderr, never a stack trace, when the operator got it backwards.
let HOLDOUT_PATH = null;
try {
  const resolved = assertRunDataPath(DATA, SPLIT);
  if (SPLIT === "holdout") HOLDOUT_PATH = resolved;
} catch (e) {
  die(String(e?.message ?? e));
}

// Integer flags go through the harness parser: `NaN` must never become a request
// body, and `--limit 0` still means "no cap".
let LIMIT = Infinity;
let CONC = 8;
try {
  const limit = parseIntArg(argv, "limit", 0, { min: 0 });
  LIMIT = limit === 0 ? Infinity : limit;
  CONC = parseIntArg(argv, "concurrency", 8, { min: 1 });
} catch (e) {
  die(String(e?.message ?? e));
}
const TAG = argValue(argv, "tag", "run");
const DEEP = hasFlag(argv, "deep");
const JSON_OUT = argValue(argv, "json", null);
const RETRY_FILE = argValue(argv, "retry", null);
const REUSE_INGEST = hasFlag(argv, "reuse-ingest");

// --retry <result.json>: re-run only the rows that failed last time (rate limits,
// server restarts), then merge them back in. Errors are environmental, not memory
// behaviour, so they must not be counted as wrong answers. Read it here, before any
// network call, and say what is wrong when the file is a redacted holdout or a summary.
const prev = RETRY_FILE ? loadJson(RETRY_FILE) : null;
if (prev && !Array.isArray(prev.rows)) {
  die(`--retry ${RETRY_FILE}: no rows array (a redacted holdout or summary cannot be retried)`);
}

// Retrieval settings, pinned so a report names them (Phase 0 baseline values).
const K = 5;
const BUDGET_TOKENS = 800;
const THRESHOLD = 0.35;
/**
 * One memory per chat chunk (~1000 chars), never a whole session. The store caps text
 * at 5000 chars and its own doctrine is "one section is a memory"; every chunk repeats
 * the session header so temporal questions can still be dated.
 *
 * 1000 is measured, not guessed (bench/evhit.mjs, the model-free evidence audit over
 * all 152 conv-26 questions, NIM embeddings): evidence-any 68% → 76% and evidence-all
 * 57% → 66% against the same retrieval code, with 1200-char chunks at 57/68 and
 * 600-char chunks at 58/68. Under a fixed 800-token budget the whole-row rule fits four
 * ~1000-char chunks; smaller chunks fit five but flood the candidate pool, and the
 * multi-hop evidence share drops.
 */
const CHUNK_CHARS = 1000;

const om = createOmClient({ baseUrl: OM_BASE, home: OM_HOME });

const MISSING_RULE = "If no information is available to answer the question, write 'Not mentioned'.";
const CATEGORY_INSTRUCTIONS = {
  1: `Extract the exact factual answer from the conversation.
- Use the exact words from the context when possible
- If multiple items, separate with commas`,
  2: `Answer the time-related question.
- Pay close attention to DATE labels in the conversation
- Calculate relative time (e.g., "10 years ago") when needed
- Use the exact dates from the context`,
  3: `Reason and infer based on the conversation.
- Use ONLY the facts in the context
- State your conclusion clearly (e.g., "Likely yes", "Probably no")
- Do NOT explain your reasoning or provide any basis/justification
- Only output your final conclusion, nothing else
- Do NOT invent information`,
  4: `Understand the meaning and significance.
- Focus on what the speakers mean, not just what they say
- Identify symbolism or implied meaning
- Use wording from the context when possible`,
};
function buildPrompt(qa, contextBlocks) {
  const context = contextBlocks.join("\n\n");
  const instr = CATEGORY_INSTRUCTIONS[String(qa.category)] ?? "";
  const tail = instr
    ? `${instr}\n\nQuestion: ${qa.question}\n\nAnswer:`
    : `Based on the conversation above, answer the following question.\nUse ONLY the provided context. Do NOT invent any information.\n\nQuestion: ${qa.question}\n\nAnswer:`;
  return `${context}\n\n${MISSING_RULE}\n\n---\n${tail}`;
}

// ---------- OpenViking document form (verbatim LocomoAdapter._convert_conversation_to_markdown) ----------
function buildDoc(sampleId, conv) {
  const md = [`# Chat History: ${sampleId}`];
  for (let i = 1; `session_${i}` in conv; i++) {
    md.push(`\n## Session ${i}`);
    if (conv[`session_${i}_date_time`]) md.push(`DATE: ${conv[`session_${i}_date_time`]}`);
    if (conv[`session_${i}_summary`]) md.push(`SUMMARY: ${conv[`session_${i}_summary`]}`);
    for (const turn of conv[`session_${i}`]) {
      md.push(loCoMoLine(turn));
    }
  }
  return md.join("\n");
}

// ---------- python bridges to the comparators (kept out of the shared harness) ----------
function ov(args, timeoutMs = 1_800_000, clientTimeoutSec = 3600) {
  return new Promise((resolve, reject) => {
    const p = spawn(OV_PY, ["ov_cli.py", ...args], { cwd: BENCH_ROOT, env: { ...process.env, OPENVIKING_URL: OV_URL, OV_TIMEOUT: String(clientTimeoutSec), PYTHONIOENCODING: "utf-8" } });
    let out = "", err = "";
    const timer = setTimeout(() => { p.kill(); reject(new Error("ov_cli timeout " + args[0])); }, timeoutMs);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`ov_cli ${args[0]} exit ${code}: ${err.slice(-400)}`));
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`ov_cli ${args[0]} bad json: ${out.slice(0, 200)}`)); }
    });
  });
}

function mem0(args, timeoutMs = 3_600_000) {
  return new Promise((resolve, reject) => {
    const p = spawn(MEM0_PY, ["mem0_cli.py", ...args], { cwd: BENCH_ROOT, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    let out = "", err = "";
    const timer = setTimeout(() => { p.kill(); reject(new Error("mem0_cli timeout " + args[0])); }, timeoutMs);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`mem0_cli ${args[0]} exit ${code}: ${err.slice(-300)}`));
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`mem0_cli ${args[0]} bad json: ${out.slice(0, 200)}`)); }
    });
  });
}

// ---------- ingest ----------
async function ingestOV(sampleId, mdPath) {
  const res = await ov(["ingest", mdPath], 3_600_000, 3600);
  try { await ov(["wait", "1200"], 1_250_000, 1300); } catch (e) { console.error("[ov] wait_processed:", String(e).slice(0, 120)); }
  const telemetry = res.result?.telemetry ?? res.result?.data?.telemetry ?? null;
  return { sec: res.sec, telemetry };
}

async function ingestM0(sampleId) {
  const res = await mem0(["ingest", sampleId, "all"]);
  return { sampleId, sec: res.sec, memories: res.memories, errors: res.errors?.length ?? 0, per_session: res.per_session };
}

/** Chunk every session with the shared splitter, then store one memory per chunk. */
function locomoChunks(conv) {
  const chunks = [];
  for (let i = 1; `session_${i}` in conv; i++) {
    const date = conv[`session_${i}_date_time`] ?? "unknown date";
    for (const chunk of chunkSession({
      header: loCoMoHeader(i, date),
      turns: conv[`session_${i}`],
      chunkChars: CHUNK_CHARS,
      formatLine: loCoMoLine,
    })) {
      chunks.push({ n: i, text: chunk.text, turns: chunk.turns.length });
    }
  }
  return chunks;
}

async function ingestOM(sampleId, conv) {
  const sessions = locomoChunks(conv);
  let ok = 0, failed = 0;
  const t0 = Date.now();
  await mapPool(sessions, Math.min(CONC, 2), async (s) => {
    // P7 (ADR-0049): the agent layer names the partition; the daemon pins the user
    // segment from its principal (`locomo-<sample>:<principal-user>`).
    const r = await om.save({
      agent: `locomo-${sampleId}`, type: "episodic", text: s.text, importance: 0.6,
      tags: ["locomo", `session:${s.n}`], source: "chats:locomo10",
    });
    if (r.ok) ok++;
    else { failed++; console.error("om save failed", String(r.error ?? r.status).slice(0, 160)); }
  });
  return { sec: (Date.now() - t0) / 1000, memories: ok, failed, sessions: sessions.length };
}

// ---------- retrieve ----------
async function retrieveOV(sampleId, question) {
  const t0 = Date.now();
  const res = await ov(["find", question, "5", `viking://resources/${sampleId}`], 300_000, 300);
  return { blocks: res.blocks.map((b) => b.text), uris: res.blocks.map((b) => b.uri), ms: Date.now() - t0, usedTokens: null, stages: null };
}

const M0_CACHE_FILE = process.env.M0_CACHE ?? null;
const M0_CACHE = M0_CACHE_FILE && fs.existsSync(M0_CACHE_FILE)
  ? new Map(loadJson(M0_CACHE_FILE).map((r) => [r.question, r]))
  : null;
async function retrieveM0(sampleId, question) {
  if (M0_CACHE) {
    const hit = M0_CACHE.get(question);
    if (!hit) throw new Error("no cached mem0 result for: " + question.slice(0, 60));
    if (hit.error) throw new Error("cached mem0 error: " + hit.error);
    return { blocks: hit.blocks.map((b) => b.text), uris: hit.blocks.map((b) => String(b.id)),
      ms: Math.round((hit.sec ?? 0) * 1000), usedTokens: null, scores: hit.blocks.map((b) => b.score), stages: null };
  }
  const t0 = Date.now();
  const res = await mem0(["search", sampleId, question, "5"], 300_000);
  // qdrant-local is single-process, so each call pays python startup; report the
  // search time the CLI measured, not the process spawn.
  return { blocks: res.blocks.map((b) => b.text), uris: res.blocks.map((b) => String(b.id)),
    ms: Math.round((res.sec ?? 0) * 1000), wallMs: Date.now() - t0, usedTokens: null,
    scores: res.blocks.map((b) => b.score), stages: null };
}

async function retrieveOM(sampleId, question) {
  const t0 = Date.now();
  // P7 (ADR-0049): the agent layer resolves the partition server-side, user segment
  // pinned to the daemon's principal.
  const r = await om.search({
    query: question, agent: `locomo-${sampleId}`, k: K, budgetTokens: BUDGET_TOKENS, threshold: THRESHOLD,
    explain: true,
    ...(DEEP ? { deep: true } : {}),
  });
  const ms = Date.now() - t0;
  if (!r.ok) throw new Error(r.error ?? `om-search HTTP ${r.status}`);
  const j = r.json ?? {};
  return { blocks: (j.memories ?? []).map((m) => m.text), uris: (j.memories ?? []).map((m) => m.id),
    ms, usedTokens: j.tokensUsed ?? 0, truncated: !!j.truncated,
    scores: (j.memories ?? []).map((m) => Number(m.score?.toFixed?.(3) ?? m.score)),
    stages: j.stages ?? null };
}

// ---------- main ----------
fs.mkdirSync(DOCS, { recursive: true });
fs.mkdirSync(RESULTS, { recursive: true });

const data = loadJson(DATA);
const picked = data.map((d, i) => ({ d, i })).filter(({ i }) => !SAMPLES || SAMPLES.includes(i));
if (!picked.length) throw new Error(`no conversations selected from ${DATA}`);
console.error(`[data] ${path.basename(DATA)} → ${picked.length} conversation(s), split=${SPLIT}${HOLDOUT_PATH ? " (aggregates only)" : ""}`);

const datasetQuestions = picked.reduce((n, { d }) => n + (d.qa ?? []).filter((q) => String(q.category) !== "5").length, 0);

// Build the task list once: it depends on the conversations and the cap, not on the
// system. A retry file that matches nothing is a typo or a stale summary — say so
// before spending an ingest on it.
const allTasks = [];
for (const { d } of picked) {
  for (const qa of d.qa ?? []) {
    if (String(qa.category) === "5") continue; // adversarial, excluded by the OV harness too
    if (allTasks.length >= LIMIT) break;
    allTasks.push({ sampleId: d.sample_id, qa });
  }
  if (allTasks.length >= LIMIT) break;
}
if (RETRY_FILE) {
  const matched = allTasks.some((t) => prev.rows.some((r) => SYSTEMS.includes(r.system) && r.question === t.qa.question && r.error));
  if (!matched) die(`--retry ${RETRY_FILE}: no rows to retry (nothing matched)`);
}

const health = SYSTEMS.includes("om") ? (await om.health()).json : null;
if (SYSTEMS.includes("om")) {
  if (!om.hasToken) console.error("[om] no principal.key found in AI_MEMORY_HOME — the daemon will answer 401");
  else console.error(`[om] ${OM_BASE} embedding=${health?.embedding ?? "?"} dim=${health?.dim ?? "?"}`);
}
if (DEEP) console.error("[om] --deep forwarded in the search body; this tree's daemon may ignore it until Phase 2 (no fake deep result is recorded)");

const SETTINGS = {
  k: K, budgetTokens: BUDGET_TOKENS, threshold: THRESHOLD, chunkChars: CHUNK_CHARS,
  deep: DEEP, split: SPLIT, concurrency: CONC, limit: Number.isFinite(LIMIT) ? LIMIT : null,
};

const report = {
  tag: TAG,
  model: MODEL,
  split: SPLIT,
  settings: SETTINGS,
  systems: {},
  errors: 0,
  startedAt: new Date().toISOString(),
};

// Dev keeps its rows in `<sys>-<tag>.json`; they are written after the run so each
// artifact carries the same metadata block as the summary.
const artifacts = [];

for (const sys of SYSTEMS) {
  const ingest = [];
  for (const { d } of picked) {
    const sampleId = d.sample_id;
    if (REUSE_INGEST) { ingest.push({ sampleId, reused: true }); continue; }
    if (sys === "ov") {
      const mdPath = path.join(DOCS, `${sampleId}.md`).replace(/\\/g, "/");
      fs.writeFileSync(mdPath, buildDoc(sampleId, d.conversation), "utf8");
      console.error(`[ov] ingest ${sampleId}`);
      ingest.push({ sampleId, ...(await ingestOV(sampleId, mdPath)) });
    } else if (sys === "m0") {
      console.error(`[m0] ingest ${sampleId}`);
      ingest.push({ ...(await ingestM0(sampleId)) });
    } else {
      console.error(`[om] ingest ${sampleId}`);
      ingest.push({ sampleId, ...(await ingestOM(sampleId, d.conversation)) });
    }
  }

  const tasks = RETRY_FILE
    ? allTasks.filter((t) => prev.rows.some((r) => r.system === sys && r.question === t.qa.question && r.error))
    : allTasks;
  console.error(`[${sys}] ${tasks.length} to run (of ${allTasks.length})`);

  let done = 0;
  const rows = await mapPool(tasks, CONC, async (t) => {
    const golds = Array.isArray(t.qa.answer) ? t.qa.answer : [t.qa.answer ?? "Not mentioned"];
    const row = { system: sys, sample_id: t.sampleId, question: t.qa.question, golds, category: String(t.qa.category), evidence: t.qa.evidence ?? [] };
    try {
      const ret = sys === "ov" ? await retrieveOV(t.sampleId, t.qa.question)
        : sys === "m0" ? await retrieveM0(t.sampleId, t.qa.question)
        : await retrieveOM(t.sampleId, t.qa.question);
      row.uris = ret.uris;
      row.retrieval_ms = ret.ms;
      row.retrieved_blocks = ret.blocks.length;
      row.retrieved_chars = ret.blocks.join("").length;
      row.system_tokens = ret.usedTokens;
      row.block_scores = ret.scores ?? null;
      row.stages = ret.stages ?? null;
      const prompt = buildPrompt(t.qa, ret.blocks);
      row.prompt_tokens = prompt.length / 4;
      const ans = await chatCompletion({
        base: BENCH_BASE, key: BENCH_KEY, model: MODEL,
        messages: [{ role: "user", content: prompt }], maxTokens: 4000, fallbackMaxTokens: 8000,
        timeoutMs: 180_000, tries: 12,
      });
      row.answer = ans.text;
      row.answer_usage = ans.usage;
      const jg = await chatCompletion({
        base: BENCH_BASE, key: BENCH_KEY, model: MODEL,
        messages: [
          { role: "system", content: LOCOMO_JUDGE_SYSTEM },
          { role: "user", content: judgePromptLoCoMo(t.qa.question, golds.join(" | "), ans.text) },
        ],
        maxTokens: 4000, timeoutMs: 180_000, tries: 12,
      });
      row.score = parseScore(jg.text);
      row.correct = row.score === 4;
      row.judge_usage = jg.usage;
    } catch (e) {
      row.error = String(e).slice(0, 500);
      row.correct = false;
      row.score = 0;
    }
    if (++done % 10 === 0) console.error(`[${sys}] ${done}/${tasks.length}`);
    return row;
  });

  if (RETRY_FILE) rows.push(...prev.rows.filter((r) => r.system === sys && !r.error));

  const sum = (f) => rows.reduce((a, r) => a + (f(r) ?? 0), 0);
  const agg = aggregateAccuracy(rows);
  const accByCategory = groupAggregates(rows, (r) => r.category);
  const accBySample = groupAggregates(rows, (r) => r.sample_id);
  const stages = summarizeStages(rows);
  if (stages.stageOrderViolations.count) {
    console.error(`[${sys}] WARNING: ${stages.stageOrderViolations.count} row(s) with a non-monotone stage funnel`);
  }
  const stagesByCategory = Object.fromEntries(
    Object.entries(accByCategory).map(([cat]) => [cat, summarizeStages(rows.filter((r) => r.category === cat))]),
  );

  report.systems[sys] = {
    ingest,
    questions: agg.n,
    answered: agg.answered,
    errors: agg.errors,
    accuracy: agg.accuracy,
    accuracy_by_category: accByCategory,
    accuracy_by_sample: accBySample,
    stages,
    stages_by_category: stagesByCategory,
    avg_retrieved_chars: rows.length ? sum((r) => r.retrieved_chars) / rows.length : 0,
    avg_prompt_tokens_est: rows.length ? sum((r) => r.prompt_tokens) / rows.length : 0,
    avg_system_tokens: agg.avgSystemTokens,
    avg_blocks: agg.avgBlocks,
    avg_retrieval_ms: agg.avgRetrievalMs,
    llm_input_tokens: sum((r) => r.answer_usage?.prompt_tokens) + sum((r) => r.judge_usage?.prompt_tokens),
    llm_output_tokens: sum((r) => r.answer_usage?.completion_tokens) + sum((r) => r.judge_usage?.completion_tokens),
  };
  report.errors += agg.errors;

  if (SPLIT === "dev") {
    const outFile = path.join(RESULTS, `${sys}-${TAG}.json`);
    artifacts.push({ outFile, rows });
    console.error(`[${sys}] accuracy ${(report.systems[sys].accuracy * 100).toFixed(1)}% over ${agg.answered} answered row(s), ${agg.errors} error(s) → ${outFile}`);
  } else {
    console.error(`[${sys}] accuracy ${(report.systems[sys].accuracy * 100).toFixed(1)}% over ${agg.answered} answered row(s), ${agg.errors} error(s) (holdout: no rows written)`);
  }
}

report.finishedAt = new Date().toISOString();
report.metadata = runMetadata({
  datasetPath: DATA,
  samples: picked.length,
  questions: datasetQuestions,
  split: SPLIT,
  reader: { base: BENCH_BASE, model: MODEL },
  judge: { base: BENCH_BASE, model: MODEL },
  settings: SETTINGS,
  health,
  startedAt: report.startedAt,
});
report.metadata.finishedAt = report.finishedAt;

for (const { outFile, rows } of artifacts) writeJson(outFile, { ...report, rows });

// The published artifact: dev keeps its rows, holdout carries aggregates and hashes only.
const finalReport = SPLIT === "holdout" ? redactRowsForHoldout(report) : report;
const summaryFile = path.join(RESULTS, `summary-${TAG}-${SYSTEMS.join("-")}.json`);
writeJson(summaryFile, finalReport);
if (JSON_OUT) writeJson(JSON_OUT, finalReport);

const printout = {
  tag: TAG,
  model: MODEL,
  split: SPLIT,
  redacted: finalReport.redacted ?? false,
  metadata: finalReport.metadata,
  summary: Object.fromEntries(Object.entries(finalReport.systems).map(([k, v]) => [k, {
    accuracy: v.accuracy,
    by_category: v.accuracy_by_category,
    by_sample: v.accuracy_by_sample,
    questions: v.questions,
    answered: v.answered,
    errors: v.errors,
    stages: v.stages,
    avg_retrieved_chars: v.avg_retrieved_chars,
    avg_system_tokens: v.avg_system_tokens,
    avg_retrieval_ms: v.avg_retrieval_ms,
    llm_input_tokens: v.llm_input_tokens,
    llm_output_tokens: v.llm_output_tokens,
    ingest: v.ingest,
  }])),
};
process.stdout.write(JSON.stringify(printout, null, 2) + "\n");