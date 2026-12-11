/**
 * The acceptance check for zeroing the vector weight: an unrelated query must
 * not retrieve. Before the change, HashEmbeddingProvider gave any two memories
 * ~0.9 cosine, so "kubernetes ingress controller" scored 0.73 against
 * "user lives in Berlin" — above any usable threshold.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { HybridRetriever } from "../src/core/retrieval/hybrid.js";
import { HashEmbeddingProvider } from "../src/core/embedding/hash.js";
import { InMemoryVectorStore } from "../src/core/store/memory.js";

const NS = "test:1";
let store: InMemoryVectorStore;
let retriever: HybridRetriever;

describe("relevance under hash embeddings", () => {
  beforeEach(() => {
    store = new InMemoryVectorStore();
    retriever = new HybridRetriever(store, new HashEmbeddingProvider());
  });

  const put = async (text: string, importance = 0.6) => {
    await store.init();
    const { MemoryService } = await import("../src/core/memoryService.js");
    const svc = new MemoryService({ store, embedder: new HashEmbeddingProvider() });
    return svc.save({ namespace: NS, type: "semantic", text, importance });
  };

  it("does not retrieve for an unrelated query", async () => {
    await put("user lives in Berlin and prefers answers in German", 0.6);
    await put("frank 跟 agent 说话用中文, 他自己输入用英文", 0.6);
    // Threshold well below what recency+importance alone used to hand out (0.34):
    // relevance must gate on its own, not on the floor.
    for (const threshold of [0.05, 0.2, 0.35]) {
      const r = await retriever.search({ query: "kubernetes ingress controller", namespace: NS, threshold });
      expect(r.memories, `unrelated query must not clear ${threshold}`).toHaveLength(0);
    }
  });

  it("still retrieves on an exact word match", async () => {
    await put("user lives in Berlin and prefers answers in German", 0.6);
    const r = await retriever.search({ query: "Berlin", namespace: NS, threshold: 0.35 });
    expect(r.memories).toHaveLength(1);
  });

  it("retrieves a Chinese memory from a Chinese query", async () => {
    await put("frank 跟 agent 说话用中文, 他自己输入用英文", 0.7);
    const r = await retriever.search({ query: "中文", namespace: NS, threshold: 0.35 });
    expect(r.memories).toHaveLength(1);
  });

  // Every test above passes an explicit threshold, which is exactly why this bug
  // lived: the default 0.72 gate was never exercised. It gated the *total* score,
  // and the total carries the recency term, so an exact match aged out of reach —
  // 36 days was enough to drop a bm25 of 0.884 to 0.710 and hide the row.
  it("retrieves an exact match with default options, however old it is", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      await put("user is a TypeScript engineer who hates boilerplate", 0.7);
      vi.setSystemTime(new Date("2026-03-01T00:00:00Z")); // 59 days later
      const r = await retriever.search({ query: "TypeScript engineer", namespace: NS });
      expect(r.memories.map((m) => m.text)).toEqual(["user is a TypeScript engineer who hates boilerplate"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still refuses an unrelated query with default options", async () => {
    await put("user lives in Berlin and prefers answers in German", 0.6);
    const r = await retriever.search({ query: "kubernetes ingress controller", namespace: NS });
    expect(r.memories).toHaveLength(0);
  });

  // The gate compares `bm25Score`, and BM25 tokenizes the raw text — function words
  // included. Measured on a 14-row store: the hook floor (0.25) and the agent floor
  // (0.35) each returned four rows that shared not one content word with the query,
  // at 0.62-0.76, because they held "the". Coverage was 0 for all of them, and it
  // was only an extra way in. It is now a condition on the numeric ways in.
  it("does not retrieve a row that shares only function words with the query", async () => {
    const junk = await put("user asked what day the standup room is booked", 0.9);
    const real = await put("billing deploys run on the second Tuesday with pnpm run deploy:billing", 0.9);
    for (const threshold of [0.05, 0.2, 0.25, 0.35]) {
      const r = await retriever.search({ query: "when does the billing deploy run?", namespace: NS, threshold });
      const ids = r.memories.map((m) => m.id);
      expect(ids, `function-word overlap must not clear ${threshold}`).not.toContain(junk.id);
      expect(ids, "the real answer still comes back").toContain(real.id);
    }
  });

  it("excludes a zero-overlap memory entirely, not merely ranks it lower", async () => {
    const noise = await put("kubernetes ingress controller settings", 0.6);
    const hit = await put("user lives in Berlin", 0.6);
    const r = await retriever.search({ query: "Berlin", namespace: NS, threshold: 0, k: 10 });
    const ids = r.memories.map((m) => m.id);
    expect(ids).toContain(hit.id);
    expect(ids, "no lexical overlap and no vector signal means not a candidate at all").not.toContain(noise.id);
  });

  // The English cases above all passed while Chinese search was returning filler.
  // A Chinese question expands into unigrams and straddle bigrams of its own
  // function words, so nearly every row matched *something* and BM25's length
  // normalization — the denominator ADR-0027 fixed — then ranked a row that only
  // shared 「的」 above the row holding the marker. Bench numbers before the fix:
  // CJK recall@5 0.648 with 37% of queries answering with unrelated rows.
  it("ranks the row holding the marker above a row that only rhymes with the question", async () => {
    const gold = await put(
      "Convention in bench-project-0: the index for cli is zq1064, and it fails silently when the WAL is on a network drive.",
      0.6
    );
    // Same grammar, same project word, same 「配置」 topic — a different marker.
    const filler = await put("项目 bench-project-1 的约定：cli 的流程使用 zq1073，并且它 returns stale rows。", 0.6);
    const r = await retriever.search({ query: "bench-project-0 里的 zq1064 是怎么配置的", namespace: NS, k: 5, threshold: 0.35 });
    const ids = r.memories.map((m) => m.id);
    expect(ids).toContain(gold.id);
    expect(ids.indexOf(gold.id), "the marker outranks the grammar").toBeLessThan(ids.indexOf(filler.id));
  });

  it("still answers the same Chinese question with the partition's only useful row", async () => {
    await put("项目 bench-project-1 的约定：cli 的流程使用 zq1073，并且它 returns stale rows。", 0.6);
    const gold = await put(
      "Convention in bench-project-0: the index for cli is zq1064, and it fails silently when the WAL is on a network drive.",
      0.6
    );
    const r = await retriever.search({ query: "bench-project-0 里的 zq1064 是怎么配置的", namespace: NS, k: 5, threshold: 0.35 });
    expect(r.memories.map((m) => m.id)).toContain(gold.id);
  });
});