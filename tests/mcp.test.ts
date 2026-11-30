import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpServer } from "../src/mcp/server.js";
import { callTool, MEMORY_TOOLS } from "../src/mcp/tools.js";
import { MemoryService } from "../src/core/memoryService.js";
import { InMemoryVectorStore } from "../src/core/store/memory.js";
import { resolveScopeKeys } from "../src/core/scope.js";
import { buildServer } from "../src/api/server.js";
import { HashEmbeddingProvider } from "../src/core/embedding/hash.js";
import type { AddressInfo } from "node:net";

/**
 * Protocol-level tests for the MCP surface (ADR-0007).
 *
 * These go through `handleLine` rather than a live process so the assertions can be
 * synchronous and exact. The one thing they cannot cover — stdout purity against a
 * stray `console.log` somewhere in the dependency graph — is covered by an
 * end-to-end spawn test.
 */

const ENV_KEYS = ["AI_MEMORY_USER", "AI_MEMORY_AGENT", "MEMORY_USER", "MEMORY_AGENT", "DSH_HOME", "DSH_SESSION_ID", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "CODEX_HOME", "PI_HOME"];

let svc: MemoryService;

beforeEach(async () => {
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.AI_MEMORY_USER = "mcpuser";
  process.env.AI_MEMORY_AGENT = "claude";
  svc = new MemoryService({ store: new InMemoryVectorStore(), dedupThreshold: 0.99 });
  await svc.init();
});

async function call(line: unknown): Promise<Record<string, unknown>> {
  const server = await createMcpServer({ service: svc, agent: "claude" });
  const out = await server.handleLine(JSON.stringify(line));
  expect(out).not.toBeNull();
  return JSON.parse(out!) as Record<string, unknown>;
}

describe("MCP handshake", () => {
  it("answers initialize with tools capability and the requested protocol version", async () => {
    const res = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    const result = res.result as Record<string, unknown>;
    expect(res.jsonrpc).toBe("2.0");
    expect(result.protocolVersion).toBe("2024-11-05");
    expect(result.capabilities).toEqual({ tools: { listChanged: false } });
    const info = result.serverInfo as Record<string, string>;
    expect(info.name).toBe("ai-memory");
    expect(String(result.instructions)).toMatch(/memory_search/);
  });

  it("falls back to the newest supported version for an unknown one", async () => {
    const res = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } });
    expect((res.result as Record<string, unknown>).protocolVersion).toBe("2025-06-18");
  });

  it("stays silent on notifications", async () => {
    const server = await createMcpServer({ service: svc, agent: "claude" });
    expect(await server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).toBeNull();
  });

  it("reports a parse error with a null id instead of throwing", async () => {
    const server = await createMcpServer({ service: svc, agent: "claude" });
    const res = JSON.parse((await server.handleLine("{not json"))!) as Record<string, unknown>;
    expect((res.error as Record<string, unknown>).code).toBe(-32700);
    expect(res.id).toBeNull();
  });

  it("rejects unknown methods with -32601", async () => {
    const res = await call({ jsonrpc: "2.0", id: 7, method: "tools/explode" });
    expect((res.error as Record<string, unknown>).code).toBe(-32601);
  });

  it("answers ping", async () => {
    const res = await call({ jsonrpc: "2.0", id: 2, method: "ping" });
    expect(res.result).toEqual({});
  });
});

describe("MCP tool listing", () => {
  it("advertises every memory tool with a JSON schema", async () => {
    const res = await call({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    const tools = (res.result as { tools: typeof MEMORY_TOOLS }).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["codebase_index", "codebase_search", "codebase_symbol", "memory_brief", "memory_drops", "memory_feedback", "memory_forget", "memory_get", "memory_knowledge", "memory_list", "memory_project", "memory_remember", "memory_search", "memory_stats"].sort()
    );
    for (const t of tools) {
      expect(t.description.length).toBeGreaterThan(20);
      expect(t.inputSchema.type).toBe("object");
      if (t.name.startsWith("codebase_")) continue; // project-scoped, not namespace-scoped
      // `memory_get` / `memory_forget` take only an id (a get is not layer-specific);
      // `memory_project` is store-wide by design — a project spans every partition
      // that wrote into it, so a layer knob would lie. Every other tool must expose
      // the private/shared decision to the model.
      if (t.name !== "memory_get" && t.name !== "memory_forget" && t.name !== "memory_project" && t.name !== "memory_feedback") {
        expect(t.inputSchema.properties).toHaveProperty("scope");
      }
    }
  });
});

/**
 * The daemon path, which the injected-service tests above cannot reach: when the extension
 * finds a live daemon it proxies over HTTP, and that is where both memory_remember and
 * memory_get used to read a wrapped `{ memory }` the route never sends — a TypeError for
 * the write, "no memory <id>" for every existing id.
 */
describe("memory_remember reports the reconcile decision", () => {
  it("names the superseded id, not just the new one", async () => {
    // Own service: the file-level one uses whatever embedder the machine's settings
    // name, and this test is about the wording, not the provider.
    const local = new MemoryService({ store: new InMemoryVectorStore(), embedder: new HashEmbeddingProvider(), dedupThreshold: 0.92 });
    await local.init();
    const server = await createMcpServer({ service: local, agent: "claude" });
    const line = async (l: unknown) => JSON.parse((await server.handleLine(JSON.stringify(l)))!) as Record<string, unknown>;
    const remember = async (text: string) =>
      ((await line({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_remember", arguments: { text } } })).result as {
        content: { text: string }[];
        structuredContent: { id: string; decision: { action: string; oldId?: string } };
      });

    const first = await remember("use pnpm not npm");
    const firstId = first.structuredContent.id;
    expect(first.content[0].text).toMatch(/^stored: /);

    const second = await remember("use pnpm not npm for every install");
    expect(second.content[0].text).toMatch(new RegExp(`^superseded ${firstId}: `));
    expect(second.structuredContent.decision).toMatchObject({ action: "supersede", oldId: firstId });

    // A superseded row is gone from the agent's view on purpose: memory_get answers an
    // agent, and a tombstone must not come back as context. Recovery is the CLI's
    // `restore`, which is exercised in tests/cli.test.ts.
    const tombstone = (await line({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_get", arguments: { id: firstId } } })).result as {
      isError?: boolean;
    };
    expect(tombstone.isError).toBe(true);
  });
});

describe("MCP over a live daemon", () => {
  it("runs tools without an HTTP mapping in-process against the daemon's own store", async () => {
    // memory_brief and seven other advertised tools never had a `callViaDaemon` case,
    // so with a daemon up — the normal state — every one of them answered
    // "unknown tool: <name>". The fallback now runs them in-process, and it must
    // open the db the daemon serves (from /health), not the ambient resolution:
    // a note written through the proxy has to come back through the fallback.
    const dir = mkdtempSync(join(tmpdir(), "ai-memory-mcp-fallback-"));
    const { app } = await buildServer({ dbPath: join(dir, "memory.db") });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    const server = await createMcpServer({ server: url, agent: "claude" });
    try {
      const line = async (l: unknown) => JSON.parse((await server.handleLine(JSON.stringify(l)))!) as Record<string, unknown>;
      const remembered = await line({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_remember", arguments: { text: "the fallback reads the daemon's store", type: "episodic", importance: 0.7 } } });
      expect((remembered.result as { isError?: boolean }).isError ?? false).toBe(false);
      const briefed = await line({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_brief", arguments: {} } });
      const r = briefed.result as { isError?: boolean; content: { text: string }[] };
      expect(r.isError ?? false).toBe(false);
      expect(r.content[0].text).toContain("the fallback reads the daemon's store");
    } finally {
      // The fallback opened its own SQLite connection on the same file; on Windows
      try { await server.close(); } catch {}
      await new Promise<void>((r) => app.close(() => r()));
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch { /* temp dir — vitest can hold the WAL open past both closes (Windows) */ }
    }
  });

  it("remembers and reads back through the daemon's bare response shape", async () => {
    const daemonService = new MemoryService({ store: new InMemoryVectorStore(), embedder: new HashEmbeddingProvider(), dedupThreshold: 0.99 });
    await daemonService.init();
    const { app } = await buildServer({ service: daemonService });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    try {
      const server = await createMcpServer({ server: url, agent: "claude" });
      const line = async (l: unknown) => JSON.parse((await server.handleLine(JSON.stringify(l)))!) as Record<string, unknown>;
      const remembered = await line({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_remember", arguments: { text: "the daemon keeps this note" } } });
      const writeResult = remembered.result as Record<string, unknown>;
      expect(writeResult.isError ?? false).toBe(false);
      const saved = writeResult.structuredContent as { id: string; namespace: string };
      expect(typeof saved.id).toBe("string");
      const got = await line({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_get", arguments: { id: saved.id } } });
      const readResult = got.result as Record<string, unknown>;
      expect(readResult.isError ?? false).toBe(false);
      expect((readResult.structuredContent as { text: string }).text).toBe("the daemon keeps this note");
    } finally {
      await new Promise<void>((r) => app.close(() => r()));
      try { daemonService.close(); } catch {}
    }
  });
});

describe("MCP tools/call", () => {
  it("remembers into the private layer by default and finds it again", async () => {
    const remember = await call({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "memory_remember", arguments: { text: "The staging database password rotates on the first Monday." } }
    });
    const structured = (remember.result as Record<string, unknown>).structuredContent as { id: string; namespace: string };
    expect((remember.result as { isError?: boolean }).isError ?? false).toBe(false);
    expect(structured.namespace).toBe("claude:mcpuser");

    const search = await call({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "memory_search", arguments: { query: "staging database password rotate" } }
    });
    const result = (search.result as Record<string, unknown>).structuredContent as { memories: { id: string }[]; scopes: string[] };
    expect(result.memories.map((m) => m.id)).toContain(structured.id);
    expect(result.scopes).toEqual(resolveScopeKeys({ agent: "claude", user: "mcpuser" }));
  });

  it("honours scope=shared for writes", async () => {
    const res = await call({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "memory_remember", arguments: { text: "Shared convention: run pnpm, never npm.", scope: "shared" } }
    });
    expect(((res.result as Record<string, unknown>).structuredContent as { namespace: string }).namespace).toBe("shared:mcpuser");
  });

  it("never returns embeddings to the model", async () => {
    await svc.save({ namespace: "claude:mcpuser", type: "semantic", text: "A fact about embeddings leaking." });
    const res = await call({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "memory_search", arguments: { query: "embeddings leaking" } }
    });
    const result = (res.result as Record<string, unknown>).structuredContent as { memories: Record<string, unknown>[] };
    expect(result.memories.length).toBeGreaterThan(0);
    for (const m of result.memories) expect(m).not.toHaveProperty("embedding");
  });

  it("returns an isError result (not a protocol error) for a bad call", async () => {
    const res = await call({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "memory_search", arguments: {} } });
    expect((res.result as { isError?: boolean }).isError).toBe(true);
    expect(String(((res.result as Record<string, unknown>).content as { text: string }[])[0]!.text)).toMatch(/query is required/);
  });

  it("rejects an unknown tool name at the protocol level", async () => {
    const res = await call({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "memory_delete_everything", arguments: {} } });
    expect((res.error as Record<string, unknown>).code).toBe(-32602);
  });

  it("forgets (soft) and then cannot get", async () => {
    const saved = await svc.save({ namespace: "claude:mcpuser", type: "semantic", text: "Temporary fact to forget." });
    const forget = await call({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "memory_forget", arguments: { id: saved.id } } });
    expect((forget.result as { isError?: boolean }).isError ?? false).toBe(false);
    const get = await call({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "memory_get", arguments: { id: saved.id } } });
    expect((get.result as { isError?: boolean }).isError).toBe(true);
  });

  it("stats counts both layers of the fan-out", async () => {
    await svc.save({ namespace: "claude:mcpuser", type: "semantic", text: "Private note for stats." });
    await svc.save({ namespace: "shared:mcpuser", type: "procedural", text: "Shared note for stats." });
    const res = await call({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "memory_stats", arguments: {} } });
    const stats = (res.result as Record<string, unknown>).structuredContent as { perScope: Record<string, { total: number }> };
    expect(stats.perScope["claude:mcpuser"]!.total).toBe(1);
    expect(stats.perScope["shared:mcpuser"]!.total).toBe(1);
  });

  it("memory_project initializes, lists and forgets a project", async () => {
    const init = await call({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "memory_project", arguments: { op: "init", project: "gamma" } } });
    expect((init.result as { isError?: boolean }).isError ?? false).toBe(false);

    const listed = await call({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "memory_project", arguments: { op: "list" } } });
    const structured = (listed.result as Record<string, unknown>).structuredContent as { projects: { project: string | null; rows: number }[] };
    expect(structured.projects.map((p) => p.project)).toContain("gamma");

    const forgotten = await call({ jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "memory_project", arguments: { op: "forget", project: "gamma" } } });
    expect((forgotten.result as { isError?: boolean }).isError ?? false).toBe(false);
    expect(String(((forgotten.result as Record<string, unknown>).content as { text: string }[])[0]!.text)).toMatch(/soft-deleted 1 row/);
  });
});

describe("callTool dispatch", () => {
  it("fails closed for an unknown tool", async () => {
    const res: any = await callTool({ service: svc, defaultAgent: "claude" }, "nope", {});
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/unknown tool/);
  });

  it("uses the server default scope when the call omits one", async () => {
    const res: any = await callTool({ service: svc, defaultAgent: "codex", defaultScope: "shared" }, "memory_remember", {
      text: "Codex writes shared by default here."
    });
    expect((res.structured as { namespace: string }).namespace).toBe("shared:mcpuser");
  });
});

/**
 * `memory_list` read across the scope fan-out (issue #1).
 *
 * The default read covers the private layer, the shared layer and the legacy
 * partition. Before the fix it called `list({limit})` once per layer and
 * concatenated the pages, so it returned up to `limit × layers` rows and every
 * private row sat ahead of every shared row regardless of age — the exact
 * opposite of the tool's promise, "list the most recent memories". Ages are pinned
 * by mutating `createdAt` after insert (the decay-test idiom) so ordering is tested
 * against the clock, not a sleep.
 */
describe("memory_list merges the scope fan-out into one recent-first page", () => {
  async function scoped(): Promise<{ store: InMemoryVectorStore; service: MemoryService }> {
    const store = new InMemoryVectorStore();
    const service = new MemoryService({ store, dedupThreshold: 0.99 });
    await service.init();
    return { store, service };
  }
  const put = async (store: InMemoryVectorStore, namespace: string, text: string, createdAt: number) => {
    const m = await store.insert({ namespace, type: "semantic", text, importance: 0.6 }, [0.1, 0.2, 0.3]);
    m.createdAt = createdAt;
    return m;
  };
  const ids = (res: any) => (res.structured.memories as { id: string }[]).map((m) => m.id);

  it("returns the shared row first when it is newer than every private row", async () => {
    const { store, service } = await scoped();
    const sharedNewest = await put(store, "shared:mcpuser", "shared newest", 3000);
    const privateOlder = await put(store, "claude:mcpuser", "private older", 2000);
    const privateOldest = await put(store, "claude:mcpuser", "private oldest", 1000);

    const res: any = await callTool({ service, defaultAgent: "claude" }, "memory_list", { limit: 3 });
    // Global recency across the fan-out, not page order. The pre-fix concatenation
    // put both `claude:` rows ahead of the newer `shared:` row.
    expect(ids(res)).toEqual([sharedNewest.id, privateOlder.id, privateOldest.id]);
    expect(res.structured.total).toBe(3); // sum of per-layer counts
  });

  it("caps the merged result at limit even though each layer is fetched at limit", async () => {
    const { store, service } = await scoped();
    for (let i = 0; i < 5; i++) await put(store, "claude:mcpuser", `p${i}`, 100 + i);
    for (let i = 0; i < 5; i++) await put(store, "shared:mcpuser", `s${i}`, 100 + i);

    const res: any = await callTool({ service, defaultAgent: "claude" }, "memory_list", { limit: 4 });
    expect(ids(res)).toHaveLength(4); // concatenation returned 4 + 4 = 8 (each populated layer at `limit`)
    expect(res.text).toMatch(/→ 4 of 10/); // capped shown against the true total
  });

  it("keeps a pinned row first across the merge, even when it sits in a later layer and is older", async () => {
    const { store, service } = await scoped();
    // The pinned row goes in the SHARED layer (second in the fan-out) and is the OLDEST row.
    const pinnedOld = await put(store, "shared:mcpuser", "pinned, oldest", 100);
    await store.updateMeta(pinnedOld.id, { pin: 1 });
    // A newer unpinned private row is exactly what the concatenation surfaced first — the
    // private layer leads the fan-out and this row leads its page — so this fixture fails
    // pre-fix and only passes once pin leads the cross-layer sort.
    await put(store, "claude:mcpuser", "unpinned private, newest", 9000);

    const res: any = await callTool({ service, defaultAgent: "claude" }, "memory_list", { limit: 5 });
    expect(ids(res)[0]).toBe(pinnedOld.id);
  });

  it("refuses a non-finite limit instead of failing open differently per backend", async () => {
    const { service } = await scoped();
    const res: any = await callTool({ service, defaultAgent: "claude" }, "memory_list", { limit: "abc" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/finite/);
  });

  it("clamps a negative limit to one row rather than silently dropping the oldest", async () => {
    const { store, service } = await scoped();
    await put(store, "claude:mcpuser", "older", 100);
    await put(store, "claude:mcpuser", "newer", 200);
    // `limit = -1` used to reach SQLite as `LIMIT -1` (unlimited) and then `.slice(0, -1)`
    // dropped the newest-merged row's tail; the clamp makes it exactly one — the newest.
    const res: any = await callTool({ service, defaultAgent: "claude" }, "memory_list", { limit: -1 });
    expect(ids(res)).toEqual([expect.any(String)]);
    expect(res.text).not.toMatch(/→ 0 of/);
  });
});

describe("codebase tools", () => {
  it("registers the three codebase tools", () => {
    const names = MEMORY_TOOLS.map((t) => t.name);
    for (const name of ["codebase_index", "codebase_search", "codebase_symbol"]) {
      expect(names).toContain(name);
    }
  });

  it("indexes a repository and reads symbols back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ai-memory-mcp-cb-"));
    try {
      writeFileSync(join(dir, "util.ts"), `export function utilHelper(s: string): string { return s; }\n`);
      const index = await call({
        jsonrpc: "2.0", id: 40, method: "tools/call",
        params: { name: "codebase_index", arguments: { dir, project: "cbmcp" } }
      });
      const indexResult = index.result as { isError?: boolean; structuredContent: { indexed: number; project: string } };
      expect(indexResult.isError ?? false).toBe(false);
      expect(indexResult.structuredContent.project).toBe("cbmcp");
      expect(indexResult.structuredContent.indexed).toBe(1);

      const search = await call({
        jsonrpc: "2.0", id: 41, method: "tools/call",
        params: { name: "codebase_search", arguments: { query: "utilHelper", project: "cbmcp" } }
      });
      const searchResult = search.result as { isError?: boolean; structuredContent: { symbols: { qualifiedName: string; score: number }[] } };
      expect(searchResult.isError ?? false).toBe(false);
      expect(searchResult.structuredContent.symbols[0]!.qualifiedName).toBe("utilHelper");
      expect(searchResult.structuredContent.symbols[0]!.score).toBe(1);

      const symbol = await call({
        jsonrpc: "2.0", id: 42, method: "tools/call",
        params: { name: "codebase_symbol", arguments: { name: "utilHelper", project: "cbmcp" } }
      });
      const symbolResult = symbol.result as { isError?: boolean; structuredContent: { symbol: { qualifiedName: string } } };
      expect(symbolResult.isError ?? false).toBe(false);
      expect(symbolResult.structuredContent.symbol.qualifiedName).toBe("utilHelper");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("answers missing arguments and unknown symbols as tool results", async () => {
    const noQuery: any = await callTool({ service: svc, defaultAgent: "claude" }, "codebase_search", {});
    expect(noQuery.isError).toBe(true);
    const noName: any = await callTool({ service: svc, defaultAgent: "claude" }, "codebase_symbol", {});
    expect(noName.isError).toBe(true);
    const unknown: any = await callTool({ service: svc, defaultAgent: "claude" }, "codebase_symbol", { name: "no-such-symbol", project: "cbmcp" });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/no symbol/);
  });
});
