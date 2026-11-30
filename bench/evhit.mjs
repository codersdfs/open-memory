/**
 * Evidence-hit evaluation: the model-free retrieval ruler for the LoCoMo harness.
 *
 * Ingests one LoCoMo conversation into a FRESH store served by the CURRENT tree
 * (spawned here), then runs every QA question through the same retrieval call
 * run-locomo.mjs makes, and scores how many gold evidence turns ([Dx:y] markers)
 * are inside the retrieved blocks. No reader, no judge, no gateway — this isolates
 * the memory system from the LLM entirely, so ranking changes can be measured offline.
 *
 *   node bench/evhit.mjs --tag tree --conc 2
 *   node bench/evhit.mjs --split holdout --data D:/private/holdout.json --keep-db
 *
 * A dev run refuses a --data path outside the repository; holdout data must live
 * outside it and produces a redacted artifact (aggregates only, no rows or sample ids).
 *
 * Output: results/evhit-<tag>.json + a per-category table on stderr.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  BENCH_ROOT, REPO_ROOT, argValue, hasFlag, loadJson, mapPool, writeJson,
  chunkSession, loCoMoHeader, loCoMoLine, createOmClient,
  summarizeStages, runMetadata, assertPrivateHoldoutPath, redactRowsForHoldout,
} from "./lib/harness.mjs";

const RESULTS = path.join(BENCH_ROOT, "results");
const DEFAULT_DATA = path.join(BENCH_ROOT, "data", "locomo", "data", "locomo10.json");
const PORT = Number(process.env.EVHIT_PORT ?? 7433);
const BASE = `http://127.0.0.1:${PORT}`;

const argv = process.argv.slice(2);

/** One line on stderr, exit 1. */
function die(message) {
  process.stderr.write(message + "\n");
  process.exit(1);
}

/** `assertPrivateHoldoutPath` the other way round: true when the path is outside the repo. */
function isOutsideRepo(dataPath) {
  try { assertPrivateHoldoutPath(dataPath); return true; } catch { return false; }
}

const TAG = argValue(argv, "tag", "tree");
const SPLIT = argValue(argv, "split", "dev");
if (!["dev", "holdout"].includes(SPLIT)) die(`--split must be dev or holdout, got "${SPLIT}"`);
const SAMPLE = argValue(argv, "sample", "conv-26");
const DATA_ARG = argValue(argv, "data", null);
const DATA = DATA_ARG ?? DEFAULT_DATA;
if (SPLIT === "holdout") {
  if (DATA_ARG === null) die("--split holdout requires --data <path>");
  // Exits 1 when the holdout data sits inside the repository.
  try { assertPrivateHoldoutPath(DATA); } catch (e) { die(String(e?.message ?? e)); }
} else if (isOutsideRepo(DATA)) {
  die(`refusing a private --data path in dev (${DATA}): pass --split holdout so the artifact is redacted`);
}
const K = Number(argValue(argv, "k", "5"));
const BUDGET = Number(argValue(argv, "budget", "800"));
const THRESHOLD = Number(argValue(argv, "threshold", "0.35"));
const CONC = Number(argValue(argv, "conc", "4"));
const CHUNK_CHARS = Number(argValue(argv, "chunk", "1200"));
const KEEP = hasFlag(argv, "keep-db");
const STARTED_AT = new Date().toISOString();

// The NIM key the spawned daemon embeds with. Environment first; the operator's own
// auth file is a fallback, never a required path.
function nimKey() {
  if (process.env.NVIDIA_API_KEY) return process.env.NVIDIA_API_KEY;
  const file = process.env.NIM_AUTH_FILE ?? path.join(os.homedir(), ".pi", "agent", "auth.json");
  try { return loadJson(file).nvidia.key ?? ""; } catch { return ""; }
}

fs.mkdirSync(RESULTS, { recursive: true });

const dbFile = path.join(BENCH_ROOT, "tmp", `evhit-${TAG}.db`);
fs.mkdirSync(path.dirname(dbFile), { recursive: true });
for (const suf of ["", "-wal", "-shm"]) { try { fs.unlinkSync(dbFile + suf); } catch {} }

// P7 (ADR-0049): the spawned daemon binds a principal key from its memory home, so the
// bench points AI_MEMORY_HOME at its own tmp dir (never the operator's real home) and
// reads the token back from the key file the daemon writes there — the same file every
// other client reads.
const BENCH_HOME = path.join(BENCH_ROOT, "tmp", `evhit-${TAG}-home`);
fs.rmSync(BENCH_HOME, { recursive: true, force: true });
fs.mkdirSync(BENCH_HOME, { recursive: true });

// ---------- server ----------
function startServer() {
  const child = spawn("npx", ["tsx", "src/api/server.ts"], {
    cwd: REPO_ROOT, shell: true,
    env: { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", MEMORY_DB_PATH: dbFile,
      AI_MEMORY_HOME: BENCH_HOME,
      EMBEDDING_PROVIDER: "nim", NVIDIA_API_KEY: nimKey() },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let err = "";
  child.stderr.on("data", (d) => { err += d; if (err.length > 8000) err = err.slice(-4000); });
  child.stdout.on("data", () => {});
  return { child, stderr: () => err };
}
async function waitHealth(tries = 90) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(BASE + "/health", { signal: AbortSignal.timeout(2000) });
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error("server never answered /health");
}

// ---------- main ----------
const data = loadJson(DATA);
const conv = data.find((d) => d.sample_id === SAMPLE) ?? data[0];

console.error(`[evhit] starting server on :${PORT} (db ${dbFile})`);
const srv = startServer();
srv.child.on("close", (code, sig) => { console.error(`[evhit] server closed: ${code} ${sig ?? ""}`); });
const health = await waitHealth();
console.error(`[evhit] server up: ${JSON.stringify(health)}`);

const om = createOmClient({ baseUrl: BASE, home: BENCH_HOME });
console.error(`[evhit] principal token: ${om.hasToken ? "found" : "MISSING"}`);

// ingest — the same chunker and line shape run-locomo.mjs uses
const sessions = [];
for (let i = 1; `session_${i}` in conv.conversation; i++) {
  const date = conv.conversation[`session_${i}_date_time`] ?? "unknown date";
  for (const chunk of chunkSession({
    header: loCoMoHeader(i, date),
    turns: conv.conversation[`session_${i}`],
    chunkChars: CHUNK_CHARS,
    formatLine: loCoMoLine,
  })) {
    sessions.push({ n: i, text: chunk.text });
  }
}
// P7 (ADR-0049): name the agent layer, not an explicit namespace — the daemon pins the
// user segment from its principal, so this lands in `locomo:<principal-user>` instead of
// a partition a caller could claim under any name.
const ns = "locomo";
const refused = [];
let ok = 0;
const t0 = Date.now();
await mapPool(sessions, 2, async (s) => {
  const r = await om.save({ agent: ns, type: "episodic", text: s.text, importance: 0.6,
    tags: ["locomo", `session:${s.n}`], source: "chats:locomo10" }, { tries: 4 });
  if (r.ok) ok++;
  else refused.push({ status: r.status, session: s.n, verdict: r.json?.curation ?? String(r.error ?? "").slice(0, 200) });
});
const ingestSec = (Date.now() - t0) / 1000;
console.error(`[evhit] ingest: ${ok}/${sessions.length} stored, ${refused.length} refused, ${ingestSec.toFixed(1)}s`);
if (refused.length) {
  const byClass = {};
  for (const r of refused) { const c = r.verdict?.class ?? "unknown"; (byClass[c] ??= []).push(r.session); }
  for (const [c, ss] of Object.entries(byClass)) console.error(`  refused ${c}: sessions ${ss.join(",")}`);
}

// questions — explain:true so the stage funnel rides back with each result
const qas = conv.qa.filter((q) => String(q.category) !== "5");
console.error(`[evhit] ${qas.length} questions (k=${K}, budget=${BUDGET}, threshold=${THRESHOLD})`);
const rows = await mapPool(qas, CONC, async (qa) => {
  const golds = Array.isArray(qa.answer) ? qa.answer : [qa.answer ?? "Not mentioned"];
  const evidence = Array.isArray(qa.evidence) ? qa.evidence : (qa.evidence ? [qa.evidence] : []);
  const t = Date.now();
  const r = await om.search({ query: qa.question, agent: ns, k: K, budgetTokens: BUDGET, threshold: THRESHOLD, explain: true });
  const ms = Date.now() - t;
  if (!r.ok) throw new Error(r.error ?? `om-search HTTP ${r.status}`);
  const mems = r.json?.memories ?? [];
  const texts = mems.map((m) => String(m.text ?? ""));
  const hitIds = evidence.filter((e) => texts.some((t2) => t2.includes(`[${e}]`)));
  const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  const g = norm(golds[0]);
  return {
    question: qa.question, category: String(qa.category), golds, evidence,
    ev_total: evidence.length, ev_hit: hitIds.length, ev_all: evidence.length > 0 && hitIds.length === evidence.length,
    ev_any: hitIds.length > 0,
    blocks: mems.length, chars: texts.join("").length, ms,
    scores: mems.map((m) => Number(m.score?.toFixed?.(3) ?? m.score)),
    retrieved_sessions: [...new Set(mems.flatMap((m) => (String(m.text ?? "").match(/Session (\d+)/g) ?? []).map((s) => Number(s.slice(8)))))].sort((a, b) => a - b),
    string_hit: g.length > 2 && norm(mems.map((m) => m.text).join(" ")).includes(g),
    missed_ids: evidence.filter((e) => !hitIds.includes(e)),
    stages: r.json?.stages ?? null,
  };
});

const byCat = {};
for (const r of rows) {
  const c = (byCat[r.category] ??= { n: 0, evAll: 0, evAny: 0, evParts: 0, evTotal: 0, str: 0, blocks: 0 });
  c.n++; c.evAll += r.ev_all ? 1 : 0; c.evAny += r.ev_any ? 1 : 0;
  c.evParts += r.ev_hit; c.evTotal += r.ev_total; c.str += r.string_hit ? 1 : 0; c.blocks += r.blocks;
}
const pctS = (a, b) => Math.round(100 * (b > 0 ? a / b : 0)) + "%";
const table = (label, c, avgMs = null) =>
  console.error(` ${label}  | ${String(c.n).padStart(3)} | ${pctS(c.evAll, c.n).padStart(5)} | ${pctS(c.evAny, c.n).padStart(5)} | ${pctS(c.evParts, c.evTotal).padStart(7)} | ${pctS(c.str, c.n).padStart(7)} | ${(c.blocks / Math.max(1, c.n)).toFixed(2)}${avgMs === null ? "" : ` | ${Math.round(avgMs)}ms`}`);
console.error("\ncat |   n | evALL | evANY | ev-part | str-hit | avg blocks");
for (const k of Object.keys(byCat).sort()) table(` ${k}`, byCat[k]);
const tot = { n: rows.length, evAll: 0, evAny: 0, p: 0, t: 0, str: 0, blocks: 0, ms: 0 };
for (const r of rows) { tot.evAll += r.ev_all ? 1 : 0; tot.evAny += r.ev_any ? 1 : 0; tot.p += r.ev_hit; tot.t += r.ev_total; tot.str += r.string_hit ? 1 : 0; tot.blocks += r.blocks; tot.ms += r.ms; }
table("ALL", tot, tot.ms / Math.max(1, tot.n));

const stages = summarizeStages(rows);
if (stages.stageOrderViolations.count) {
  console.error(`[evhit] WARNING: ${stages.stageOrderViolations.count} row(s) with a non-monotone stage funnel`);
}
console.error(`[evhit] stage avg: ${Object.entries(stages.avg).map(([k, v]) => `${k}=${v.toFixed(1)}`).join(" ")}`);

const metadata = runMetadata({
  datasetPath: DATA,
  samples: 1,
  questions: qas.length,
  split: SPLIT,
  settings: { k: K, budgetTokens: BUDGET, threshold: THRESHOLD, chunkChars: CHUNK_CHARS },
  health,
  startedAt: STARTED_AT,
});
const out = { tag: TAG, sample: SAMPLE, k: K, budget: BUDGET, threshold: THRESHOLD, chunkChars: CHUNK_CHARS,
  // A holdout artifact must not name the private dataset, its basename or a local db path.
  ...(SPLIT === "dev" ? { data: path.basename(DATA) } : {}),
  metadata,
  stages,
  health, ingest: { sessions: sessions.length, stored: ok, refused, sec: ingestSec },
  summary: { byCategory: byCat, all: tot, stages }, rows, startedAt: STARTED_AT,
  ...(SPLIT === "dev" && KEEP ? { db: dbFile } : {}) };
const artifact = SPLIT === "holdout" ? redactRowsForHoldout(out) : out;
writeJson(path.join(RESULTS, `evhit-${TAG}.json`), artifact);
console.error(`[evhit] → results/evhit-${TAG}.json`);

srv.child.kill();
process.exit(0);