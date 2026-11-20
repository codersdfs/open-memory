import { describe, it, expect } from "vitest";
import { MemoryService } from "../src/core/memoryService.js";
import { InMemoryVectorStore } from "../src/core/store/memory.js";
import { HashEmbeddingProvider } from "../src/core/embedding/hash.js";
import { deriveFacets, deriveQueryFacets } from "../src/core/write/facets.js";
import { runPromotion, RULE_TAG } from "../src/core/lifecycle/promotion.js";
import { runTriage } from "../src/core/lifecycle/triage.js";
import { auditRetrieval } from "../src/core/stats.js";
import type { Memory, MemoryInput } from "../src/core/types.js";

/**
 * Improvement 3 (explicit usefulness feedback) and improvement 5 (merge), plus the
 * query-side facet widening from improvement 2. These are the behaviours `reinforce`
 * could not express: a row being *returned* is not a row being *useful*.
 */

const NS = "feedback:user";
const PROJECT = "proj";

async function makeSvc(): Promise<MemoryService> {
  const svc = new MemoryService({ store: new InMemoryVectorStore(), embedder: new HashEmbeddingProvider() });
  await svc.init();
  return svc;
}

async function put(
  svc: MemoryService,
  text: string,
  opts: Partial<MemoryInput> & { uses?: number } = {}
): Promise<Memory> {
  const embedding = await svc.embedder.embed(text, { inputType: "passage" });
  const memory = await svc.store.insert(
    {
      namespace: NS,
      project: opts.project === undefined ? PROJECT : opts.project,
      type: opts.type ?? "semantic",
      text,
      kind: opts.kind ?? "note",
      importance: opts.importance ?? 0.5,
      pin: opts.pin,
      tags: opts.tags,
      status: opts.status
    },
    embedding
  );
  for (let i = 0; i < (opts.uses ?? 0); i++) await svc.store.reinforce([memory.id]);
  return memory;
}

describe("explicit feedback", () => {
  it("moves strength and the use clock, and records the vote separately from retrieval count", async () => {
    const svc = await makeSvc();
    const row = await put(svc, "the deploy runs from the release branch", { uses: 1 });
    // The in-memory store hands back the live row object, so read the numbers, not
    // the object: holding `before` would show the vote's own mutation.
    const beforeStrength = (await svc.get(row.id))!.strength;
    const beforeUses = (await svc.get(row.id))!.useCount;

    const useful = await svc.feedback(row.id, "useful");
    expect(useful.verdict).toBe("useful");
    const afterUseful = (await svc.get(row.id))!;
    expect(afterUseful.strength).toBeGreaterThan(beforeStrength);
    expect(afterUseful.useCount).toBe(beforeUses + 1);

    const afterUsefulStrength = (await svc.get(row.id))!.strength;
    const unhelpful = await svc.feedback(row.id, "unhelpful");
    expect(unhelpful.strength).toBeLessThan(afterUsefulStrength);
    expect(unhelpful.strength).toBeGreaterThanOrEqual(0);

    const counts = await svc.store.feedbackCounts!([row.id]);
    expect(counts.get(row.id)).toEqual({ useful: 1, unhelpful: 1 });
    expect(await svc.feedbackTotals()).toEqual({ useful: 1, unhelpful: 1 });
  });

  it("refuses a deleted row instead of recording a vote nobody can act on", async () => {
    const svc = await makeSvc();
    const row = await put(svc, "a note that will be forgotten");
    await svc.delete(row.id);
    await expect(svc.feedback(row.id, "useful")).rejects.toThrow(/unknown or deleted/);
  });

  it("vetoes promotion when unhelpful votes outnumber useful ones", async () => {
    const svc = await makeSvc();
    const row = await put(svc, "the cache key includes the embedding provider", { uses: 4 });
    await svc.feedback(row.id, "unhelpful");
    await svc.feedback(row.id, "unhelpful");
    await svc.feedback(row.id, "useful");

    const report = await runPromotion(svc.store, { apply: false });
    expect(report.candidates.map((c) => c.id)).not.toContain(row.id);
    expect((await svc.get(row.id))!.tags ?? []).not.toContain(RULE_TAG);
  });

  it("lets one explicit useful vote count as evidence for a single-use note", async () => {
    const svc = await makeSvc();
    const row = await put(svc, "the retry budget is three attempts per batch", { uses: 1, importance: 0.5 });
    await svc.feedback(row.id, "useful");

    const report = await runPromotion(svc.store, { apply: false });
    const candidate = report.candidates.find((c) => c.id === row.id);
    expect(candidate).toBeDefined();
    expect(candidate!.useful).toBe(1);
    expect(candidate!.rule).toBeGreaterThan(0.25);
  });
});

describe("retrieval audit", () => {
  it("separates never-retrieved, hot, promoted and unvoted rows", () => {
    const base = {
      namespace: NS, project: PROJECT, type: "semantic", kind: "note",
      importance: 0.5, strength: 0.5, embedding: [], createdAt: 1, updatedAt: 1,
      lastUsedAt: null, useCount: 0, isDeleted: 0, status: "active", pin: 0,
      knowledgeId: null, knowledgeSection: null, supersedesId: null, validAt: null, tags: []
    } as unknown as Memory;
    const rows: Memory[] = [
      { ...base, id: "cold" },
      { ...base, id: "hot", useCount: 12, lastUsedAt: 2 },
      { ...base, id: "rule", useCount: 12, lastUsedAt: 2, tags: [RULE_TAG] }
    ];
    const audit = auditRetrieval(rows, { useful: 2, unhelpful: 1 }, new Set(["hot"]));
    expect(audit.rows).toBe(3);
    expect(audit.neverRetrieved).toBe(1);
    expect(audit.hot).toBe(2);
    expect(audit.rules).toBe(1);
    expect(audit.unvoted).toBe(1);
    expect(audit.explicitUseful).toBe(2);
    expect(audit.explicitUnhelpful).toBe(1);
  });
});

describe("triage merge", () => {
  it("lists duplicates without writing, then folds them into the oldest row under apply+merge", async () => {
    const svc = await makeSvc();
    const text = "RuntimeConfig lives in src/config.ts";
    const first = await put(svc, text, { tags: ["entity:runtimeconfig"] });
    const second = await put(svc, text, { tags: ["entity:runtimeconfig"] });

    const dry = await runTriage(svc.store, { apply: false });
    expect(dry.merges.some((g) => g.ids.includes(first.id) && g.ids.includes(second.id))).toBe(true);
    expect(dry.merged).toBe(0);
    expect((await svc.get(second.id))!.isDeleted).toBe(0);

    const merged = await runTriage(svc.store, { apply: true, merge: true });
    expect(merged.merged).toBe(1);
    // Same-millisecond inserts tie-break on id, so which twin is the keeper is not
    // the insertion order — assert the shape, not a guessed survivor.
    const rows = [(await svc.get(first.id))!, (await svc.get(second.id))!];
    const folded = rows.find((m) => m.isDeleted === 1)!;
    const keeper = rows.find((m) => m.isDeleted === 0)!;
    expect(folded.tags).toContain(`merged:${keeper.id}`);
    expect(folded).not.toBe(keeper);
  });

  it("never folds a pinned duplicate", async () => {
    const svc = await makeSvc();
    const text = "the release checklist is two pages";
    const pinned = await put(svc, text, { tags: ["entity:release"], pin: 1 });
    await put(svc, text, { tags: ["entity:release"] });

    const report = await runTriage(svc.store, { apply: true, merge: true });
    expect(report.merged).toBe(0);
    expect((await svc.get(pinned.id))!.isDeleted).toBe(0);
  });
});

describe("query-side facet derivation", () => {
  it("adds quoted and capitalized names the write path deliberately does not mint", () => {
    const text = 'what did "Memory Service" change in the Recall view';
    expect(deriveFacets(text)).not.toContain("entity:memory-service");
    const widened = deriveQueryFacets(text);
    expect(widened).toContain("entity:memory-service");
    expect(widened).toContain("entity:recall");
    // The strict vocabulary still comes first: widening never replaces it.
    expect(deriveQueryFacets("`sqlite` vec0")).toContain("entity:sqlite");
  });
});
