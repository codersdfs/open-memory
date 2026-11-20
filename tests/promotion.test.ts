import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryService } from "../src/core/memoryService.js";
import { InMemoryVectorStore } from "../src/core/store/memory.js";
import { SqliteVectorStore } from "../src/core/store/sqlite.js";
import { HashEmbeddingProvider } from "../src/core/embedding/hash.js";
import {
  DEMOTED_RECALL_PENALTY,
  RULE_IMPORTANCE,
  RULE_RECALL_BOOST,
  RULE_TAG,
  isRule,
  readRules,
  renderPromotionReport,
  runPromotion,
} from "../src/core/lifecycle/promotion.js";
import type { Memory, MemoryInput } from "../src/core/types.js";
import type { VectorStore } from "../src/core/store/interface.js";

const NS = "rules:user";
const PROJECT = "proj";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* temp dir */ }
  }
});

async function makeSvc(): Promise<MemoryService> {
  const svc = new MemoryService({ store: new InMemoryVectorStore(), embedder: new HashEmbeddingProvider() });
  await svc.init();
  return svc;
}

/** Insert straight into the store: promotion is about evidence, not the write gates. */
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
      status: opts.status,
      knowledgeId: opts.knowledgeId,
      knowledgeSection: opts.knowledgeSection,
    },
    embedding
  );
  for (let i = 0; i < (opts.uses ?? 0); i++) await svc.store.reinforce([memory.id]);
  return memory;
}

describe("rules promotion (dry run)", () => {
  it("promotes proven use, not write-time wording alone, and writes nothing", async () => {
    const svc = await makeSvc();
    const usedNote = await put(svc, "the deploy checklist waits for the green build", { uses: 3 });
    const durableOnce = await put(svc, "we decided the parser budget is eight hundred tokens", { kind: "decision", importance: 0.75, uses: 1 });
    const pinned = await put(svc, "the release tag is cut by the maintainer", { pin: 1 });
    const oneUse = await put(svc, "the staging hostname is a private address", { uses: 1 });
    const never = await put(svc, "the compiler cache lives in the project root");
    const knowledge = await put(svc, "| a knowledge section | table |", { uses: 3, knowledgeId: "page", knowledgeSection: "sec" });
    const draft = await put(svc, "the draft release checklist waits for review", { uses: 3, status: "draft" });
    const dead = await put(svc, "the old deploy checklist is retired", { uses: 3 });
    await svc.store.deleteSoft(dead.id);

    const before = await Promise.all(
      [usedNote, durableOnce, pinned, oneUse, never, knowledge, draft, dead].map((m) => svc.store.getById(m.id))
    );

    const report = await runPromotion(svc.store, { namespaces: [NS] });

    expect(report.applied).toBe(false);
    expect(report.candidates.map((c) => c.id).sort()).toEqual(
      [usedNote.id, durableOnce.id, pinned.id].sort()
    );
    // The evidence, not the wording: a decision nobody read is not a rule yet...
    expect(report.candidates.map((c) => c.id)).not.toContain(oneUse.id);
    expect(report.candidates.map((c) => c.id)).not.toContain(never.id);
    // ...and protected populations stay out of the diff.
    for (const protectedId of [knowledge.id, draft.id, dead.id]) {
      expect(report.candidates.map((c) => c.id)).not.toContain(protectedId);
    }

    const after = await Promise.all(
      [usedNote, durableOnce, pinned, oneUse, never, knowledge, draft, dead].map((m) => svc.store.getById(m.id))
    );
    expect(after).toEqual(before);

    const text = renderPromotionReport(report);
    expect(text).toContain("dry run — nothing written");
    expect(text).toContain("would promote 3");
  });
});

describe("rules promotion (apply)", () => {
  it("tags and prices the survivors, is idempotent, and keeps the read side honest", async () => {
    const svc = await makeSvc();
    const usedNote = await put(svc, "the deploy checklist waits for the green build", { uses: 3, importance: 0.4 });
    const durableOnce = await put(svc, "we decided the parser budget is eight hundred tokens", { kind: "decision", importance: 0.9, uses: 1 });
    const cold = await put(svc, "the staging hostname is a private address");

    const report = await runPromotion(svc.store, { apply: true, namespaces: [NS] });
    expect(report.applied).toBe(true);
    expect(report.candidates).toHaveLength(2);

    const promoted = (await svc.store.getById(usedNote.id))!;
    expect(isRule(promoted)).toBe(true);
    expect(promoted.tags).toContain(RULE_TAG);
    expect(promoted.importance).toBe(RULE_IMPORTANCE);
    // A decision already above the floor keeps its number; the tag is what changed.
    const alreadyHigh = (await svc.store.getById(durableOnce.id))!;
    expect(isRule(alreadyHigh)).toBe(true);
    expect(alreadyHigh.importance).toBe(0.9);
    expect(isRule((await svc.store.getById(cold.id))!)).toBe(false);

    const second = await runPromotion(svc.store, { apply: true, namespaces: [NS] });
    expect(second.candidates).toHaveLength(0);
    expect(second.alreadyRules).toBe(2);

    const rules = await readRules(svc.store, { namespaces: [NS] });
    expect(rules.map((r) => r.id).sort()).toEqual([usedNote.id, durableOnce.id].sort());
    // Best evidence first: the list orders by the rule score, and the uses are the
    // number behind the promoted row's score, not a second sort key.
    expect(rules[0]!.rule).toBeGreaterThanOrEqual(rules[1]!.rule);
    expect(rules.find((r) => r.id === usedNote.id)!.useCount).toBe(3);
    expect(rules.every((r) => r.project === PROJECT)).toBe(true);
  });

  it("keeps a promoted rule visible in the brief, whatever kind it was filed as", async () => {
    const svc = await makeSvc();
    const rule = await put(svc, "gamma build gate runs before the release", { uses: 3, importance: 0.4 });
    await runPromotion(svc.store, { apply: true, namespaces: [NS] });

    const brief = await svc.brief({ namespaces: [NS], project: PROJECT, now: Date.now() });
    const conventions = brief.sections.find((s) => s.name === "conventions")!;
    const item = conventions.items.find((i) => i.id === rule.id);
    expect(item).toBeDefined();
    expect(item!.rule).toBe(true);
    expect(brief.text).toContain("gamma build gate runs before the release");
    expect(brief.text).toContain("[rule]");
  });
});

describe("recall uses promotion without letting it gate", () => {
  it("orders a promoted rule above a plain row that holds the same query, and explains the lift", async () => {
    const svc = await makeSvc();
    const rule = await put(svc, "alpha deployment checklist for release", { uses: 3 });
    const plain = await put(svc, "alpha deployment checklist for build");
    await runPromotion(svc.store, { apply: true, namespaces: [NS] });

    const result = await svc.search({
      query: "alpha deployment checklist",
      namespaces: [NS],
      threshold: 0,
      k: 5,
      explain: true,
    });
    const byId = new Map(result.memories.map((m) => [m.id, m]));
    expect(byId.get(rule.id)!.explain!.ruleBoost).toBe(RULE_RECALL_BOOST);
    expect(byId.get(plain.id)!.explain!.ruleBoost).toBe(0);
    expect(byId.get(rule.id)!.score).toBeGreaterThan(byId.get(plain.id)!.score);
    expect(result.memories[0]!.id).toBe(rule.id);
  });

  it("sinks a row the write gates demoted, and never uses the penalty to admit anything", async () => {
    const svc = await makeSvc();
    const clean = await put(svc, "beta release checklist for staging");
    const demoted = await put(svc, "beta release checklist for production");
    await svc.store.updateMeta(demoted.id, { tags: [...(demoted.tags ?? []), "curation:progress"] });

    const result = await svc.search({
      query: "beta release checklist",
      namespaces: [NS],
      threshold: 0,
      k: 5,
      explain: true,
    });
    const byId = new Map(result.memories.map((m) => [m.id, m]));
    expect(byId.get(demoted.id)!.explain!.junkPenalty).toBe(DEMOTED_RECALL_PENALTY);
    expect(byId.get(clean.id)!.explain!.junkPenalty).toBe(0);
    expect(byId.get(clean.id)!.score).toBeGreaterThan(byId.get(demoted.id)!.score);
  });
});

describe("rules promotion on the sqlite store", () => {
  it("writes the tag and importance through updateMeta, so the partition snapshots expire", async () => {
    const dir = mkdtempSync(join(tmpdir(), "om-rules-"));
    dirs.push(dir);
    const store: VectorStore = new SqliteVectorStore(join(dir, "store.db"));
    await store.init();
    try {
      const memory = await store.insert(
        { namespace: NS, project: PROJECT, type: "semantic", text: "delta checklist runs before deploy", kind: "note", importance: 0.4 },
        [0.1, 0.2, 0.3]
      );
      await store.reinforce([memory.id]);
      await store.reinforce([memory.id]);

      const report = await runPromotion(store, { apply: true, namespaces: [NS] });
      expect(report.candidates.map((c) => c.id)).toEqual([memory.id]);

      const after = (await store.getById(memory.id))!;
      expect(after.tags).toContain(RULE_TAG);
      expect(after.importance).toBe(RULE_IMPORTANCE);
      expect((await readRules(store, { namespaces: [NS] })).map((r) => r.id)).toEqual([memory.id]);
    } finally {
      store.close();
    }
  });
});
