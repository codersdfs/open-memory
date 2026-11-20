import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import { buildServer } from "../src/api/server.js";
import { MemoryService } from "../src/core/memoryService.js";
import { InMemoryVectorStore } from "../src/core/store/memory.js";
import { HashEmbeddingProvider } from "../src/core/embedding/hash.js";
import { unwrapMemory } from "../src/cli/http.js";
import { resolveWriteKey } from "../src/core/scope.js";

describe("api", () => {
  let base = "";
  let close = () => {};

  beforeAll(async () => {
    const svc = new MemoryService({ store: new InMemoryVectorStore(), embedder: new HashEmbeddingProvider() });
    const { app } = await buildServer({ service: svc });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    close = () => new Promise<void>((r) => app.close(() => r()));
  });
  afterAll(async () => { await close(); });

  const post = (p: string, body: unknown) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("a scoped write lands in the caller's layer, not the legacy default", async () => {
    const expected = resolveWriteKey({ agent: "tester", scope: "shared" });
    const res = await post("/memories", { agent: "tester", scope: "shared", type: "semantic", text: "a scoped write stays in the shared layer" });
    const body = (await res.json()) as { namespace: string };
    expect(body.namespace).toBe(expected);
    // and it is not the legacy partition the route used to force
    expect(body.namespace).not.toBe("default:default");
  });

  it("a scoped read finds what a scoped write stored", async () => {
    const text = "the private note is readable back over the daemon";
    await post("/memories", { agent: "tester", scope: "private", type: "semantic", text });
    const qs = new URLSearchParams({ query: text, agent: "tester", scope: "private" });
    const res = await fetch(`${base}/memories/search?${qs.toString()}`);
    const body = (await res.json()) as { memories: { text: string }[] };
    expect(body.memories.map((m) => m.text)).toContain(text);
  });

  it("supersede over the daemon keeps the partition it replaces", async () => {
    const created = (await (await post("/memories", { namespace: "test:reg", type: "semantic", text: "the older note about partitions" })).json()) as { id: string };
    const res = await post(`/memories/${created.id}/supersede`, { type: "semantic", text: "the newer note about partitions" });
    expect(((await res.json()) as { namespace: string }).namespace).toBe("test:reg");
  });

  it("answers a write and a get with the bare memory, the shape the MCP client unwraps", async () => {
    const created = (await (await post("/memories", { namespace: "test:reg", type: "semantic", text: "shape check" })).json()) as Record<string, unknown>;
    expect(created.memory).toBeUndefined();
    expect(typeof created.id).toBe("string");
    const got = (await (await fetch(`${base}/memories/${String(created.id)}`)).json()) as Record<string, unknown>;
    expect(got.memory).toBeUndefined();
    expect(unwrapMemory<{ id: string }>(got).id).toBe(created.id);
  });

  it("POST /memories and POST /memories/search", async () => {
    const createRes = await post("/memories", { namespace: "test:1", type: "semantic", text: "user lives in Berlin", importance: 0.9 });
    expect(createRes.status).toBe(201);
    expect((await createRes.json() as { text: string }).text).toContain("Berlin");

    const list = await (await fetch(`${base}/memories?namespace=test:1`)).json() as { total: number };
    expect(list.total).toBe(1);

    const search = await (await post("/memories/search", { query: "where does user live?", namespace: "test:1", threshold: 0.1 })).json() as { memories: unknown[]; tokensUsed: number; truncated: boolean };
    expect(search.memories.length).toBeGreaterThan(0);
    expect(search.tokensUsed).toBeGreaterThan(0);
    expect(search).toHaveProperty("truncated");
  });

  // The CLI's daemon path searches with GET. The `/memories/:id` pattern also
  // matches "/memories/search", so when it was declared first every daemon-backed
  // search answered "fetch the memory whose id is search" and 404ed — while
  // POST search and the daemon-less CLI kept working, which is why the suite
  // stayed green.
  it("GET /memories/search returns results, not 'no memory with id search'", async () => {
    await post("/memories", { namespace: "test:get", type: "semantic", text: "the daemon path uses a GET", importance: 0.8 });

    const res = await fetch(`${base}/memories/search?query=daemon%20path&namespace=test:get&threshold=0`);
    expect(res.status).toBe(200);
    const body = await res.json() as { memories: { text: string }[] };
    expect(body.memories.length).toBeGreaterThan(0);
    expect(body.memories[0].text).toContain("daemon path");
  });

  it("GET /memories/search explains when asked, and not otherwise", async () => {
    const plain = await (await fetch(`${base}/memories/search?query=daemon&namespace=test:get&threshold=0`)).json() as { memories: Record<string, unknown>[] };
    expect(plain.memories[0]).not.toHaveProperty("explain");

    const asked = await (await fetch(`${base}/memories/search?query=daemon&namespace=test:get&threshold=0&explain=1`)).json() as { memories: { explain?: { final: number; weighted: Record<string, number> } }[] };
    expect(asked.memories[0].explain).toBeDefined();
  });

  it("rejects a memory with a bad type at the trust boundary", async () => {
    const res = await post("/memories", { namespace: "test:1", type: "nonsense", text: "hi" });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toMatch(/type/);
  });

  it("hard budget via API", async () => {
    for (let i = 0; i < 5; i++) {
      await post("/memories", { namespace: "budget:1", type: "semantic", text: `budget fact ${i} ${"word ".repeat(30)}` });
    }
    const j = await (await post("/memories/search", { query: "budget fact", namespace: "budget:1", k: 10, budgetTokens: 20, threshold: 0.1 })).json() as { truncated: boolean; summary: string | null };
    expect(j.truncated).toBe(true);
    expect(j.summary).toBeTruthy();
  });

  it("projects: init, list, rename and forget over one HTTP surface", async () => {
    // The marker row makes the project visible before any real write lands.
    const init = await post("/projects", { project: "web", note: "We decided to track web work in this store" });
    expect(init.status).toBe(201);
    const again = await post("/projects", { project: "web" });
    expect(again.status).toBe(200);

    const listed = (await (await fetch(`${base}/projects`)).json()) as { projects: { project: string | null; rows: number }[] };
    expect(listed.projects.map((p) => p.project)).toContain("web");

    const renamed = await post("/projects/web/rename", { to: "frontend" });
    expect(renamed.status).toBe(200);
    const after = (await (await fetch(`${base}/projects`)).json()) as { projects: { project: string | null }[] };
    expect(after.projects.map((p) => p.project)).toContain("frontend");

    const forgotten = await fetch(`${base}/projects/frontend`, { method: "DELETE" });
    expect(forgotten.status).toBe(200);
    expect(((await forgotten.json()) as { deleted: number }).deleted).toBe(1);
    // A slug with no live rows is not a project the API will pretend to forget.
    const unknown = await fetch(`${base}/projects/frontend`, { method: "DELETE" });
    expect(unknown.status).toBe(404);
  });

  it("serves the UI from the same origin", async () => {
    const res = await fetch(base + "/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
  });
});

/**
 * POST /triage (ADR-0040 amendment, 2026-11-09): the retroactive pass writes
 * INSIDE the daemon process, because the decoded partition snapshots are
 * invalidated per process (ADR-0034's changes log) — an apply that ran in the
 * caller's process would leave the daemon scoring archived rows as live until
 * restart. Same shape as POST /decay: `{apply?}` in the body, the report back.
 */
describe("POST /triage", () => {
  it("dry-run reports and writes nothing; apply archives in the daemon's own process; bare POST is the dry run", async () => {
    const svc = new MemoryService({ store: new InMemoryVectorStore(), embedder: new HashEmbeddingProvider() });
    const { app } = await buildServer({ service: svc });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    const local = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    const localPost = (p: string, body?: unknown) =>
      fetch(local + p, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    try {
      // Seeded straight into the store: the write gate refuses junk on every path now.
      const junk = await svc.store.insert(
        { namespace: "triage:t", type: "semantic", text: "| 网卡 | MediaTek Wi-Fi 6 | ✅ |", kind: "note", importance: 0.4 },
        [0.1, 0.2, 0.3]
      );

      const dry = await localPost("/triage", { apply: false });
      expect(dry.status).toBe(200);
      const dryBody = (await dry.json()) as { applied: boolean; archives: { id: string }[] };
      expect(dryBody.applied).toBe(false);
      expect(dryBody.archives.map((c) => c.id)).toContain(junk.id);
      expect((await svc.store.getById(junk.id))!.status).toBe("active");

      const applied = await localPost("/triage", { apply: true });
      const appliedBody = (await applied.json()) as { applied: boolean; archives: { id: string }[] };
      expect(appliedBody.applied).toBe(true);
      expect((await svc.store.getById(junk.id))!.status).toBe("archived");
      expect((await svc.store.getById(junk.id))!.isDeleted).toBe(0);

      // A body-less POST keeps the diff-first default.
      const bare = await localPost("/triage");
      const bareBody = (await bare.json()) as { applied: boolean; archives: unknown[] };
      expect(bareBody.applied).toBe(false);
      expect(bareBody.archives).toHaveLength(0);
    } finally {
      await new Promise<void>((r) => app.close(() => r()));
    }
  });
});

describe("/stats across partitions", () => {
  it("sums every partition a layered read covers, not just the caller's own", async () => {
    // Reproduces the shape the CLI hit: the caller's own partition is empty, while the
    // legacy bucket holds rows. Answering only the first name reported 0 memories for a
    // store that was not empty.
    const svc = new MemoryService({ store: new InMemoryVectorStore(), embedder: new HashEmbeddingProvider() });
    await svc.save({ namespace: "default:default", type: "semantic", text: "a legacy row one" });
    await svc.save({ namespace: "default:default", type: "semantic", text: "a legacy row two" });
    await svc.save({ namespace: "shared:t", type: "semantic", text: "a shared row" });
    const { app } = await buildServer({ service: svc });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    try {
      const one = (await (await fetch(`${url}/stats?namespace=default:t`)).json()) as { total: number };
      expect(one.total).toBe(0);

      const qs = new URLSearchParams({ namespaces: "default:t,shared:t,default:default" });
      const res = await fetch(`${url}/stats?${qs.toString()}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        total: number;
        namespace: string | null;
        namespaces: string[];
        perScope: Record<string, { total: number }>;
      };
      expect(body.namespaces).toEqual(["default:t", "shared:t", "default:default"]);
      // 0 + 1 shared + 2 legacy: the sum, not the first name.
      expect(body.total).toBe(3);
      expect(body.perScope["default:default"]!.total).toBe(2);
      // A summed answer has no single partition to name.
      expect(body.namespace).toBeNull();
    } finally {
      await new Promise<void>((r) => app.close(() => r()));
    }
  });

  it("refuses full=1 across several partitions instead of scanning the first", async () => {
    const svc = new MemoryService({ store: new InMemoryVectorStore(), embedder: new HashEmbeddingProvider() });
    const { app } = await buildServer({ service: svc });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    try {
      const qs = new URLSearchParams({ namespaces: "default:a,default:b", full: "1" });
      const res = await fetch(`${url}/stats?${qs.toString()}`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("invalid_params");
    } finally {
      await new Promise<void>((r) => app.close(() => r()));
    }
  });
});
