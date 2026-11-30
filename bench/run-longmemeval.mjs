/**
 * LongMemEval runner: the long-horizon ruler.
 *
 * Samples a fixed 100-question slice (20 per ability, seed 20261120) from the
 * public cleaned split, ingests each question's haystack into a FRESH store
 * served by the CURRENT tree, retrieves with the production search call, then
 * answers with the official non-CoT reader prompt and judges with the official
 * yes/no protocol. Dev artefacts carry rows; holdout artefacts are aggregates
 * only and the runner refuses holdout data that lives inside the repository.
 *
 *   node bench/run-longmemeval.mjs --download
 *   node bench/run-longmemeval.mjs --list
 *   node bench/run-longmemeval.mjs --tag phase1 --limit 10
 *   node bench/run-longmemeval.mjs --retrieval-only
 *   node bench/run-longmemeval.mjs --split holdout --data D:/memory-holdout/lme.json
 *
 * Requires BENCH_BASE (default http://127.0.0.1:3425/v1) and a NIM key for the
 * default embedder. Never prints keys.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  BENCH_ROOT, REPO_ROOT, argValue, hasFlag, loadJson, writeJson, sha256File,
  parseIntArg, parseNumberArg, mapPool, createOmClient, chatCompletion,
  summarizeStages, runMetadata, assertRunDataPath, redactRowsForHoldout,
} from "./lib/harness.mjs";
import {
  LME_DATASET, LME_ABILITIES, LME_TYPES, LME_READER_SYSTEM, LME_JUDGE_SYSTEM,
  abilityOf, lmeTypeOf, selectSample, buildSessionChunks, buildReaderPrompt,
  judgePromptLongMemEval, parseYesNo, scoreEvidence, scoreAccuracy, sessionIdFromSource,
} from "./lib/longmemeval.mjs";

const RESULTS = path.join(BENCH_ROOT, "results");
const DEFAULT_DATA = path.join(BENCH_ROOT, "data", "longmemeval", LME_DATASET.file);
const BENCH_BASE = process.env.BENCH_BASE ?? "http://127.0.0.1:3425/v1";
const BENCH_KEY = process.env.BENCH_KEY ?? "magpie";
const BENCH_MODEL = process.env.BENCH_MODEL ?? "qwencloud-token-plan/deepseek-v4.1-flash-1017";

const HELP = `Usage: node bench/run-longmemeval.mjs [flags]

  --download          fetch the public cleaned split, verify bytes + sha256, exit
  --verify            verify --data (default: bytes + sha256 against the built-in hash)
  --list              select the sample and print its summary, no server
  --data <path>       dataset (default bench/data/longmemeval/${LME_DATASET.file})
  --split dev|holdout dev publishes rows; holdout needs --data outside the repo
  --tag <name>        artefact tag (default run)
  --seed <int>        sampling seed (default 20261120)
  --per-ability <n>   questions per ability (default 20 -> 100 total)
  --limit <n>         cap after sampling, 0 = no cap; a small cap round-robins
                      across the five abilities (default 0)
  --retrieval-only    skip reader/judge; report evidence and retrieval only
  --deep              pass deep:true to search
  --k <n>             search k (default 5)
  --budget <n>        search budgetTokens (default 800)
  --threshold <f>     search threshold (default 0.35)
  --chunk <n>         session chunk chars (default 1000)
  --concurrency <n>   parallel questions (default 8)
  --embedder nim|hash embedding provider (default nim)
  --port <n>          server port (default 7434)
  --json <path>       write the final report there too
  --keep-db           keep bench/tmp/longmemeval-<tag> after a successful run
  --help              this text, then exit

Environment: BENCH_BASE, BENCH_KEY, BENCH_MODEL, NVIDIA_API_KEY, NIM_AUTH_FILE.
Dataset: ${LME_DATASET.url}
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

const TAG = argValue(argv, "tag", "run");
const DATA_ARG = argValue(argv, "data", null);
const DATA = DATA_ARG ?? DEFAULT_DATA;
const SPLIT = argValue(argv, "split", "dev");
const LIST = hasFlag(argv, "list");
const DOWNLOAD = hasFlag(argv, "download");
const VERIFY = hasFlag(argv, "verify");
const KEEP_DB = hasFlag(argv, "keep-db");
const RETRIEVAL_ONLY = hasFlag(argv, "retrieval-only");
const DEEP = hasFlag(argv, "deep");
const JSON_OUT = argValue(argv, "json", null);
const EMBEDDER = argValue(argv, "embedder", "nim");
// Bench-only override: the product NIM default is EOL.
const NIM_BENCH_MODEL = process.env.NIM_EMBED_MODEL ?? "nvidia/nemotron-3.5-embed-1b";
let SEED, PER_ABILITY, LIMIT, K, BUDGET, THRESHOLD, CHUNK_CHARS, CONC, PORT;
try {
  SEED = parseIntArg(argv, "seed", 20261120, { min: 0 });
  PER_ABILITY = parseIntArg(argv, "per-ability", 20, { min: 1 });
  const limit = parseIntArg(argv, "limit", 0, { min: 0 });
  LIMIT = limit === 0 ? Infinity : limit;
  K = parseNumberArg(argv, "k", 5, { min: 1, max: 50, integer: true });
  BUDGET = parseNumberArg(argv, "budget", 800, { min: 1, max: 100_000, integer: true });
  THRESHOLD = parseNumberArg(argv, "threshold", 0.35, { min: 0, max: 1 });
  CHUNK_CHARS = parseNumberArg(argv, "chunk", 1000, { min: 100, max: 4000, integer: true });
  CONC = parseNumberArg(argv, "concurrency", 8, { min: 1, max: 64, integer: true });
  PORT = parseIntArg(argv, "port", 7434, { min: 1, max: 65535 });
} catch (e) {
  die(String(e?.message ?? e));
}
if (!["nim", "hash"].includes(EMBEDDER)) die(`--embedder must be nim or hash, got "${EMBEDDER}"`);
if (SPLIT !== "dev" && SPLIT !== "holdout") die(`--split must be dev or holdout, got "${SPLIT}"`);
if (SPLIT === "holdout" && (DOWNLOAD || VERIFY)) {
  die("--split holdout does not download or verify: the private holdout is fetched by the operator");
}

// ---------- data ----------
/** The NIM key the spawned daemon embeds with: env first, auth file as fallback. */
function nimKey() {
  if (process.env.NVIDIA_API_KEY) return process.env.NVIDIA_API_KEY;
  const file = process.env.NIM_AUTH_FILE ?? path.join(os.homedir(), ".pi", "agent", "auth.json");
  try { return loadJson(file).nvidia.key ?? ""; } catch { return ""; }
}

async function download() {
  if (DATA_ARG !== null) die("--download writes the default dataset; omit --data");
  fs.mkdirSync(path.dirname(DATA), { recursive: true });
  const part = DATA + ".part";
  fs.rmSync(part, { force: true });
  console.error(`[lme] downloading ${LME_DATASET.url}`);
  try {
    const res = await fetch(LME_DATASET.url);
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    const hash = crypto.createHash("sha256");
    let bytes = 0;
    let nextMark = 25 * 1024 * 1024;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        bytes += chunk.length;
        hash.update(chunk);
        if (bytes >= nextMark) {
          console.error(`[lme] ${(bytes / 1048576).toFixed(0)} MB`);
          nextMark += 25 * 1024 * 1024;
        }
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(part));
    const sha = hash.digest("hex");
    if (bytes !== LME_DATASET.bytes) throw new Error(`downloaded ${bytes} bytes, expected ${LME_DATASET.bytes}`);
    if (sha !== LME_DATASET.sha256) throw new Error(`downloaded sha256 ${sha}, expected ${LME_DATASET.sha256}`);
    fs.rmSync(DATA, { force: true });
    fs.renameSync(part, DATA);
    console.log(`ok ${DATA}\n  bytes ${bytes}\n  sha256 ${sha}`);
  } catch (e) {
    fs.rmSync(part, { force: true });
    die(`download failed: ${String(e?.message ?? e)}`);
  }
}

function missingMessage() {
  if (DATA_ARG !== null) return `missing dataset ${DATA}`;
  return SPLIT === "dev"
    ? `missing dataset ${DATA}: run node bench/run-longmemeval.mjs --download`
    : `missing dataset ${DATA}`;
}

/** Verify the default against the built-in identity; a custom --data has no known hash. */
function verify() {
  if (!fs.existsSync(DATA)) die(missingMessage());
  const bytes = fs.statSync(DATA).size;
  const sha = sha256File(DATA);
  if (DATA_ARG === null) {
    if (bytes !== LME_DATASET.bytes) die(`dataset size ${bytes} != expected ${LME_DATASET.bytes} (${DATA})`);
    if (sha !== LME_DATASET.sha256) die(`dataset sha256 ${sha} != expected ${LME_DATASET.sha256} (${DATA})`);
    console.log(`ok ${DATA}\n  bytes ${bytes}\n  sha256 ${sha}`);
  } else {
    // A custom --data has no built-in hash, but it still has to be JSON we can read:
    // a truncated download must fail here, not halfway through a run.
    try { JSON.parse(fs.readFileSync(DATA, "utf8")); } catch (e) {
      die(`invalid dataset ${DATA}: ${String(e?.message ?? e).split("\n")[0]}`);
    }
    console.log(`ok ${DATA}\n  bytes ${bytes}\n  sha256 ${sha}\n  (custom --data: no built-in hash to compare)`);
  }
}

if (DOWNLOAD) {
  await download();
  process.exit(0);
}
if (VERIFY) {
  verify();
  process.exit(0);
}

// The split decides which side of the repo boundary the data may live on. Dev
// artefacts publish rows, so private data there would publish the questions.
try {
  assertRunDataPath(DATA, SPLIT);
} catch (e) {
  die(String(e?.message ?? e));
}
if (DATA_ARG === null) verify();
else if (!fs.existsSync(DATA)) die(missingMessage());

const raw = (() => {
  try {
    return loadJson(DATA);
  } catch (e) {
    die(`invalid dataset ${DATA}: ${String(e?.message ?? e).split("\n")[0]}`);
  }
})();
let sample;
try {
  sample = selectSample(raw, { seed: SEED, perAbility: PER_ABILITY, limit: LIMIT });
} catch (e) {
  die(String(e?.message ?? e).split("\n")[0]);
}
const selected = sample.questions;

// ---------- list ----------
if (LIST) {
  const out = {
    dataset: SPLIT === "dev" ? path.resolve(DATA) : null,
    split: SPLIT,
    seed: SEED,
    per_ability: PER_ABILITY,
    requested: sample.requested,
    selected_count: sample.selectedCount,
    counts_by_ability: sample.counts_by_ability,
    counts_by_type: sample.counts_by_type,
    set_sha256: sample.set_sha256,
    deficits: sample.deficits,
  };
  if (SPLIT === "dev") out.question_ids = selected.map((q) => q.question_id);
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

// ---------- server ----------
const RUN_DIR = path.join(BENCH_ROOT, "tmp", `longmemeval-${TAG}`);
fs.rmSync(RUN_DIR, { recursive: true, force: true });
fs.mkdirSync(RUN_DIR, { recursive: true });
const DB_FILE = path.join(RUN_DIR, "memory.db");
const HOME = path.join(RUN_DIR, "home");
fs.mkdirSync(HOME, { recursive: true });
const LOG_FILE = path.join(RUN_DIR, "server.log");
const BASE = `http://127.0.0.1:${PORT}`;
const STARTED_AT = new Date().toISOString();

let srv = null;
let srvStderr = "";

function startServer() {
  const env = {
    ...process.env, PORT: String(PORT), HOST: "127.0.0.1", MEMORY_DB_PATH: DB_FILE,
    AI_MEMORY_HOME: HOME, EMBEDDING_PROVIDER: EMBEDDER,
  };
  if (EMBEDDER === "nim") {
    env.NVIDIA_API_KEY = nimKey();
    env.NIM_EMBED_MODEL = NIM_BENCH_MODEL;
  }
  const child = spawn("npx", ["tsx", "src/api/server.ts"], {
    cwd: REPO_ROOT, shell: true, env, stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", () => {});
  child.stderr.on("data", (d) => {
    srvStderr = (srvStderr + d).slice(-8000);
  });
  return { child };
}

/** Kill the whole tree so port 7434 is not left occupied by a child tsx. */
function stopServer() {
  if (!srv) return;
  const { child } = srv;
  srv = null;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
  } catch {}
}
process.on("exit", stopServer);
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { stopServer(); process.exit(sig === "SIGINT" ? 130 : 143); });
}

async function waitHealth(tries = 120) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const r = await fetch(BASE + "/health", { signal: AbortSignal.timeout(2000) });
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error("server never answered /health");
}

console.error(`[lme] ${selected.length} questions (split=${SPLIT}, seed=${SEED}, per-ability=${PER_ABILITY})`);
console.error(`[lme] starting server on :${PORT} (db ${DB_FILE})`);
srv = startServer();
try {
  fs.writeFileSync(LOG_FILE, "");
} catch {}
let health;
try {
  health = await waitHealth();
} catch (e) {
  fs.writeFileSync(LOG_FILE, srvStderr);
  console.error(srvStderr.slice(-2000));
  die(`${String(e?.message ?? e)} (server log: ${LOG_FILE})`);
}
try { fs.writeFileSync(LOG_FILE, srvStderr); } catch {}
console.error(`[lme] server up: embedding=${health?.embedding?.name ?? health?.embedding ?? "?"} dim=${health?.dim ?? "?"}`);

const om = createOmClient({ baseUrl: BASE, home: HOME });
if (!om.hasToken) die(`no principal token in ${HOME} (the server should have written one)`);

// ---------- ingest ----------
const perQuestion = new Map();
let totalStored = 0;
let totalRefused = 0;
const ingestStart = Date.now();
await mapPool(selected, Math.min(CONC, 4), async (q) => {
  const agent = "lme-" + q.question_id;
  const ids = Array.isArray(q.haystack_session_ids) ? q.haystack_session_ids : [];
  const dates = Array.isArray(q.haystack_dates) ? q.haystack_dates : [];
  const sessions = Array.isArray(q.haystack_sessions) ? q.haystack_sessions : [];
  const dateOf = new Map();
  let stored = 0;
  let refused = 0;
  const refusedDetail = [];
  for (let i = 0; i < sessions.length; i += 1) {
    const sessionId = ids[i] ?? `${q.question_id}-s${i}`;
    const date = dates[i] || "unknown date";
    if (!dateOf.has(sessionId)) dateOf.set(sessionId, date);
    const chunks = buildSessionChunks({
      sessionId, date, turns: sessions[i], chunkChars: CHUNK_CHARS,
    });
    for (const text of chunks) {
      const r = await om.save({
        agent, type: "episodic", text, importance: 0.6,
        tags: ["longmemeval", `session:${sessionId}`],
        source: `longmemeval:${sessionId}`,
      }, { tries: 4 });
      if (r.ok) stored += 1;
      else {
        refused += 1;
        if (SPLIT === "dev") {
          refusedDetail.push({
            status: r.status,
            verdict: r.json?.curation ?? String(r.error ?? "").slice(0, 200),
          });
        }
      }
    }
  }
  totalStored += stored;
  totalRefused += refused;
  perQuestion.set(q.question_id, { agent, dateOf, stored, refused, refusedDetail, error: null });
});
const ingestSec = (Date.now() - ingestStart) / 1000;
console.error(`[lme] ingest: ${totalStored} stored, ${totalRefused} refused, ${ingestSec.toFixed(1)}s`);
if (totalStored === 0) {
  const model = EMBEDDER === "nim" ? ` ${NIM_BENCH_MODEL}` : "";
  die(`ingest stored 0 memories (${totalRefused} refused) with ${EMBEDDER}${model}; check the embedding model is live and the API key is valid`);
}

// ---------- retrieve + answer ----------
function goldSessionsOf(q) {
  return Array.isArray(q.answer_session_ids) ? q.answer_session_ids.filter(Boolean) : [];
}

const rows = await mapPool(selected, CONC, async (q) => {
  const info = perQuestion.get(q.question_id) ?? { agent: "lme-" + q.question_id, dateOf: new Map() };
  const row = {
    question_id: q.question_id,
    question_type: lmeTypeOf(q),
    ability: abilityOf(q),
    error: null,
  };
  const body = {
    query: q.question, agent: info.agent, k: K, budgetTokens: BUDGET, threshold: THRESHOLD, explain: true,
  };
  if (DEEP) body.deep = true;
  const t = Date.now();
  let r;
  try {
    r = await om.search(body);
  } catch (e) {
    row.error = String(e?.message ?? e);
    row.retrieval_ms = Date.now() - t;
    return row;
  }
  row.retrieval_ms = Date.now() - t;
  if (!r.ok) {
    row.error = String(r.error ?? `search HTTP ${r.status}`);
    return row;
  }
  const json = r.json ?? {};
  const memories = Array.isArray(json.memories) ? json.memories : [];
  const texts = memories.map((m) => String(m.text ?? ""));
  row.retrieved_blocks = memories.length;
  row.retrieved_chars = texts.join("").length;
  row.system_tokens = json.tokensUsed ?? null;
  row.truncated = json.truncated ?? null;
  row.stages = json.stages ?? null;
  row.sources = [...new Set(memories.map((m) => m.source).filter(Boolean))];

  const evidence = scoreEvidence({
    retrieved: memories.map((m) => ({ source: m.source })),
    goldSessionIds: goldSessionsOf(q),
  });
  row.ev_skipped = evidence.skipped;
  row.ev_gold_count = evidence.goldCount;
  row.ev_hit_count = evidence.hitCount;
  row.ev_any = evidence.evAny;
  row.ev_all = evidence.evAll;
  row.ev_hit_ids = evidence.hit_ids;

  if (RETRIEVAL_ONLY) {
    row.correct = null;
    return row;
  }

  try {
    const retrieved = memories.map((m) => {
      const id = sessionIdFromSource(m.source);
      return { text: String(m.text ?? ""), source: m.source, date: id ? info.dateOf.get(id) : null };
    });
    const prompt = buildReaderPrompt({
      question: q.question, questionDate: q.question_date, retrieved,
    });
    const reader = await chatCompletion({
      base: BENCH_BASE, key: BENCH_KEY, model: BENCH_MODEL,
      messages: [
        { role: "system", content: LME_READER_SYSTEM },
        { role: "user", content: prompt },
      ],
      maxTokens: 4000, fallbackMaxTokens: 8000, temperature: 0,
    });
    row.reader_answer = reader.text;
    const judgePrompt = judgePromptLongMemEval({
      questionType: q.question_type,
      abstention: String(q.question_id).endsWith("_abs"),
      question: q.question,
      answer: q.answer,
      response: reader.text,
    });
    const judge = await chatCompletion({
      base: BENCH_BASE, key: BENCH_KEY, model: BENCH_MODEL,
      messages: [
        { role: "system", content: LME_JUDGE_SYSTEM },
        { role: "user", content: judgePrompt },
      ],
      maxTokens: 200, temperature: 0,
    });
    row.judge = judge.text;
    row.correct = parseYesNo(judge.text);
  } catch (e) {
    row.error = String(e?.message ?? e).slice(0, 500);
    row.correct = null;
  }
  return row;
});

// ---------- aggregates ----------
function mean(rows2, key) {
  const vals = rows2.map((r) => Number(r[key])).filter((n) => Number.isFinite(n));
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
}

function evidenceSummary(rows2) {
  const withGold = rows2.filter((r) => r.ev_skipped === false);
  return {
    withGold: withGold.length,
    skipped: rows2.filter((r) => r.ev_skipped === true).length,
    evAny: withGold.length ? withGold.filter((r) => r.ev_any).length / withGold.length : null,
    evAll: withGold.length ? withGold.filter((r) => r.ev_all).length / withGold.length : null,
    avgGold: mean(withGold, "ev_gold_count"),
    avgHit: mean(withGold, "ev_hit_count"),
  };
}

function aggregate(rows2) {
  const scored = scoreAccuracy(rows2);
  return {
    ...scored,
    accuracy: RETRIEVAL_ONLY ? null : scored.accuracy,
    accuracy_answered: RETRIEVAL_ONLY ? null : scored.accuracy_answered,
    evidence_summary: evidenceSummary(rows2),
    retrieval: {
      avgMs: Math.round(mean(rows2, "retrieval_ms")),
      avgBlocks: mean(rows2, "retrieved_blocks"),
      avgChars: mean(rows2, "retrieved_chars"),
      avgTokens: mean(rows2, "system_tokens"),
    },
    stage_summary: summarizeStages(rows2),
  };
}

const summary = {
  ...aggregate(rows),
  ingest: { seconds: ingestSec, stored: totalStored, refused: totalRefused, questions: selected.length },
  by_ability: Object.fromEntries(LME_ABILITIES.map((ability) => [ability, aggregate(rows.filter((r) => r.ability === ability))])),
  by_type: Object.fromEntries(LME_TYPES.map((type) => [type, aggregate(rows.filter((r) => r.question_type === type))])),
};

const report = {
  ruler: "longmemeval",
  split: SPLIT,
  sampling: {
    seed: SEED,
    per_ability: PER_ABILITY,
    requested: sample.requested,
    selected_count: sample.selectedCount,
    counts_by_ability: sample.counts_by_ability,
    counts_by_type: sample.counts_by_type,
    set_sha256: sample.set_sha256,
    deficits: sample.deficits,
  },
  summary,
  metadata: runMetadata({
    datasetPath: DATA,
    samples: selected.length,
    questions: selected.length,
    split: SPLIT,
    reader: { base: BENCH_BASE, model: BENCH_MODEL },
    judge: { base: BENCH_BASE, model: BENCH_MODEL },
    settings: {
      k: K, budgetTokens: BUDGET, threshold: THRESHOLD, chunkChars: CHUNK_CHARS,
      concurrency: CONC, deep: DEEP, retrievalOnly: RETRIEVAL_ONLY, embedder: EMBEDDER,
      seed: SEED, perAbility: PER_ABILITY, limit: LIMIT === Infinity ? null : LIMIT,
    },
    health,
    startedAt: STARTED_AT,
  }),
  rows,
};

fs.mkdirSync(RESULTS, { recursive: true });
const finalReport = SPLIT === "holdout" ? redactRowsForHoldout(report) : report;
writeJson(path.join(RESULTS, `lme-${TAG}.json`), finalReport);
writeJson(path.join(RESULTS, `summary-${TAG}-om.json`), finalReport);
if (JSON_OUT) writeJson(JSON_OUT, finalReport);

stopServer();
if (KEEP_DB) {
  console.error(`[lme] kept run dir ${RUN_DIR}`);
} else {
  try { fs.rmSync(RUN_DIR, { recursive: true, force: true }); } catch (e) {
    console.error(`[lme] could not remove ${RUN_DIR}: ${String(e?.message ?? e)}`);
  }
}

// ---------- table ----------
const pad = (s, n) => String(s).padEnd(n);
const pctText = (v) => (v === null || v === undefined ? "  n/a" : (v * 100).toFixed(1) + "%");
console.error("");
console.error(`  ${pad("ability", 24)}${pad("n", 4)}${pad("correct", 9)}${pad("errors", 8)}${pad("evAny", 8)}evAll`);
for (const ability of LME_ABILITIES) {
  const a = summary.by_ability[ability];
  console.error(
    `  ${pad(ability, 24)}${pad(a.n, 4)}${pad(a.correct, 9)}${pad(a.errors, 8)}` +
    `${pad(pctText(a.evidence_summary.evAny), 8)}${pctText(a.evidence_summary.evAll)}`,
  );
}
console.error(
  `  ${pad("all", 24)}${pad(summary.n, 4)}${pad(summary.correct, 9)}${pad(summary.errors, 8)}` +
  `${pad(pctText(summary.evidence_summary.evAny), 8)}${pctText(summary.evidence_summary.evAll)}`,
);
console.error(`[lme] results: ${path.join(RESULTS, `lme-${TAG}.json`)} (split=${SPLIT})`);