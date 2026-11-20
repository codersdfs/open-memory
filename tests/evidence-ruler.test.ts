import { describe, it, expect } from "vitest";
import { MemoryService } from "../src/core/memoryService.js";
import { InMemoryVectorStore } from "../src/core/store/memory.js";
import { HashEmbeddingProvider } from "../src/core/embedding/hash.js";

/**
 * The CI evidence ruler (improvement 7).
 *
 * `bench/evhit.mjs` measures the real thing — LoCoMo, a real embedder, a real store —
 * but it needs a dataset and an API key, so it can never gate a pull request. This is
 * the same question at fixture size: for each question, is *any* gold row inside the
 * returned context? It pins the number that matters (evidence in context), not a
 * proxy like "search returned five rows".
 *
 * The corpus is deterministic and the embedder is the hash one, so the floor below is
 * a measurement of this tree, not a machine's. It is deliberately loose: the point is
 * to catch a ranking regression, not to fail on an honest refactor. When a change
 * moves the number up, raise the floor with it.
 */

const NS = "rulers:user";
const PROJECT = "bridge";
/**
 * Measured on 2026-11-19 after widening the query stopwords: 7/7 single-hop, 3/5
 * multi-hop, 10/12 evidence-any. The two multi-hop misses are genuine bridges (no
 * shared content word between question and answer row) — the LoCoMo 34% gap, not a
 * pipeline bug — so those floors sit just under the measurement rather than at 1.0.
 */
const EVIDENCE_ANY_FLOOR = 0.8;
const MULTI_HOP_FLOOR = 0.6;

interface Case {
  question: string;
  gold: string[];
  /** Two gold rows that share only a bridge entity — the LoCoMo multi-hop shape. */
  multiHop?: boolean;
}

const FILLER = [
  // Every filler sentence is a decoy for one of the questions below: same topic
  // noun, different value. A ruler whose noise shares no word with the question
  // would pass even when the gate admits nothing but stopword matches.
  "The payments service was renamed from billing-api last quarter.",
  "The payments service dashboard is on the shared Grafana instance.",
  "Staging logs are shipped to the shared bucket every hour.",
  "The parser rejects dates older than 1970 rather than clamping them.",
  "The daemon has a health endpoint that reports its version.",
  "The billing schema review happens quarterly, not per change.",
  "Archived memories stay restorable until someone prunes them.",
  "The standup moved to ten past nine because the Berlin team starts late.",
  "Postgres backups run nightly at 02:00 and are kept for fourteen days.",
  "The design review template lives in the wiki under Process.",
  "Dana prefers short pull requests and reviews them within a day.",
  "Redis is only used for rate limiting, never for primary storage.",
  "The staging cluster is rebuilt from Terraform every Monday morning.",
  "Errors from the ingest worker page the on-call engineer through PagerDuty.",
  "The CLI prints JSON when stdout is not a terminal.",
  "Feature flags are read once at boot, so flipping one needs a restart.",
  "The mobile client still targets the v2 search endpoint.",
  "Migrations are forward-only; rollbacks are a new migration.",
  "The office coffee machine is on the third floor next to the stairs.",
  "Load tests run against a copy of production with the data masked.",
  "Node 24 is the supported runtime because node:sqlite needs it.",
  "The console bundle is copied by the build, not compiled by tsc.",
  "Pino writes structured logs and never pretty-prints in production."
];

const CASES: Case[] = [
  {
    question: "Where does Mira work and what does that company use for billing?",
    gold: ["Mira works at Northwind Traders.", "Northwind Traders bills customers through Stripe."],
    multiHop: true
  },
  {
    question: "Who owns the ingestion pipeline and which queue does that team run?",
    gold: ["The ingestion pipeline is owned by Priya.", "Priya's team runs the events queue on NATS."],
    multiHop: true
  },
  {
    question: "Which database backs the audit trail that Tomas designed?",
    gold: ["Tomas designed the audit trail.", "The audit trail is stored in ClickHouse."],
    multiHop: true
  },
  {
    question: "What release cadence does the platform group that Ines leads follow?",
    gold: ["Ines leads the platform group.", "The platform group ships every second Thursday."],
    multiHop: true
  },
  {
    question: "Where is the artifact cache that Kofi maintains hosted?",
    gold: ["Kofi maintains the artifact cache.", "The artifact cache is hosted in S3 with a CDN in front."],
    multiHop: true
  },
  // These questions reuse the memory's own content words, which is what a user
  // asking about something they stored does. Paraphrases are where the hash
  // embedder (the CI embedder) has no signal at all; measuring them here would
  // report the embedder, not the retrieval pipeline this ruler exists to guard.
  {
    question: "What is the deploy window for the payments service?",
    gold: ["The payments service deploys on Tuesdays within the deploy window 14:00-16:00 UTC."]
  },
  {
    question: "Which library does the parser use for dates?",
    gold: ["The parser uses the Temporal library for every date calculation."]
  },
  {
    question: "How long are staging logs retained?",
    gold: ["Staging logs are retained for three days, then deleted."]
  },
  {
    question: "What is the maximum upload size the API accepts?",
    gold: ["The API accepts a maximum upload size of 25 MB."]
  },
  {
    question: "Which port does the local daemon listen on by default?",
    gold: ["The local daemon listens on port 7077 by default unless AI_MEMORY_PORT is set."]
  },
  {
    question: "Who reviews changes to the billing schema?",
    gold: ["Every change to the billing schema is reviewed by the finance data owner."]
  },
  {
    question: "What happens to a memory that nobody retrieves for a year?",
    gold: ["A memory that nobody retrieves for a year is archived, never deleted."]
  }
];

async function corpus(): Promise<MemoryService> {
  const svc = new MemoryService({ store: new InMemoryVectorStore(), embedder: new HashEmbeddingProvider() });
  await svc.init();
  const texts = [...FILLER, ...CASES.flatMap((c) => c.gold)];
  for (const text of texts) {
    await svc.store.insert(
      { namespace: NS, project: PROJECT, type: "semantic", text, kind: "note", importance: 0.5 },
      await svc.embedder.embed(text, { inputType: "passage" })
    );
  }
  return svc;
}

function search(svc: MemoryService, question: string, explain = true) {
  return svc.search({ namespace: NS, query: question, k: 5, budgetTokens: 800, explain });
}

describe("evidence ruler", () => {
  it("keeps the gold row in context, and reports the stage split that explains a miss", async () => {
    const svc = await corpus();
    const singleHop: boolean[] = [];
    const multiHop: boolean[] = [];
    for (const c of CASES) {
      const result = await search(svc, c.question);
      const context = result.memories.map((m) => m.text).join("\n");
      const hit = c.gold.some((g) => context.includes(g));
      (c.multiHop ? multiHop : singleHop).push(hit);

      // Improvement 1: the trace is present exactly when asked for, and its numbers
      // are monotone — a trace that reported returned > afterBudget would be lying
      // about where the row was lost.
      expect(result.stages).toBeDefined();
      const s = result.stages!;
      expect(s.candidates).toBeGreaterThanOrEqual(s.relevant);
      expect(s.relevant).toBeGreaterThanOrEqual(s.passedGate);
      expect(s.passedGate).toBe(s.afterMmr);
      expect(s.afterMmr).toBeGreaterThanOrEqual(s.afterBudget);
      expect(s.afterBudget).toBeGreaterThanOrEqual(s.returned);
      expect(s.returned).toBe(result.memories.length);
    }

    const any = [...singleHop, ...multiHop];
    const evidenceAny = any.filter(Boolean).length / any.length;
    const multiRatio = multiHop.filter(Boolean).length / multiHop.length;
    expect(evidenceAny).toBeGreaterThanOrEqual(EVIDENCE_ANY_FLOOR);
    expect(multiRatio).toBeGreaterThanOrEqual(MULTI_HOP_FLOOR);

    // And no trace without `explain`: the happy path must not pay for diagnostics.
    const plain = await search(svc, CASES[0]!.question, false);
    expect(plain.stages).toBeUndefined();
  });
});
