import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import { buildServer } from "../src/api/server.js";
import { MemoryService } from "../src/core/memoryService.js";
import { InMemoryVectorStore } from "../src/core/store/memory.js";
import { HashEmbeddingProvider } from "../src/core/embedding/hash.js";
import { RULE_TAG } from "../src/core/lifecycle/promotion.js";

/**
 * GET /rules and POST /rules/promote: the read side lists what earned promotion, the
 * write side is diff-first and defaults to every partition (a rule is project
 * knowledge, not a fact about the agent that asked). Same shape as POST /triage.
 */
describe("rules routes", () => {
  let base = "";
  let close = () => {};
  let svc: MemoryService;
  let ruleId = "";
  let plainId = "";

  beforeAll(async () => {
    svc = new MemoryService({ store: new InMemoryVectorStore(), embedder: new HashEmbeddingProvider() });
    const { app } = await buildServer({ service: svc });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    close = () => new Promise<void>((r) => app.close(() => r()));

    const rule = await svc.store.insert(
      { namespace: "rules:api", type: "semantic", text: "the deploy checklist waits for the green build", kind: "note", importance: 0.5 },
      [0.1, 0.2, 0.3]
    );
    await svc.store.reinforce([rule.id]);
    await svc.store.reinforce([rule.id]);
    ruleId = rule.id;

    const plain = await svc.store.insert(
      { namespace: "rules:api", type: "semantic", text: "the staging hostname is a private address", kind: "note", importance: 0.5 },
      [0.1, 0.2, 0.3]
    );
    plainId = plain.id;
  });

  afterAll(async () => { await close(); });

  const post = (path: string, body: unknown) =>
    fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("POST is a dry run by default, and apply writes inside the daemon", async () => {
    const dry = await post("/rules/promote", { apply: false });
    expect(dry.status).toBe(200);
    const dryBody = (await dry.json()) as { applied: boolean; candidates: { id: string }[] };
    expect(dryBody.applied).toBe(false);
    expect(dryBody.candidates.map((c) => c.id)).toEqual([ruleId]);
    expect((await svc.store.getById(ruleId))!.tags ?? []).not.toContain(RULE_TAG);

    const bare = await post("/rules/promote", {});
    expect(((await bare.json()) as { applied: boolean }).applied).toBe(false);

    const applied = await post("/rules/promote", { apply: true });
    const appliedBody = (await applied.json()) as { applied: boolean; candidates: { id: string }[] };
    expect(appliedBody.applied).toBe(true);
    expect(appliedBody.candidates.map((c) => c.id)).toEqual([ruleId]);
    expect((await svc.store.getById(ruleId))!.tags).toContain(RULE_TAG);

    // Idempotent: the second apply proposes nothing and says why.
    const again = (await (await post("/rules/promote", { apply: true })).json()) as {
      candidates: unknown[];
      alreadyRules: number;
    };
    expect(again.candidates).toHaveLength(0);
    expect(again.alreadyRules).toBe(1);
  });

  it("GET /rules lists promoted rows only, best evidence first", async () => {
    const res = await fetch(`${base}/rules?namespaces=rules:api`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rules: { id: string; rule: number }[] };
    expect(body.rules.map((r) => r.id)).toEqual([ruleId]);
    expect(body.rules[0]!.rule).toBeGreaterThan(0);

    // With no namespaces the route reads every partition, not a guessed default.
    const all = (await (await fetch(`${base}/rules`)).json()) as { rules: { id: string }[] };
    expect(all.rules.map((r) => r.id)).toContain(ruleId);
    expect(all.rules.map((r) => r.id)).not.toContain(plainId);
  });
});
