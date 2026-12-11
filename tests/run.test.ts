import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { runWrapped, stripAnsi } from "../src/cli/run.js";
import { MemoryService } from "../src/core/memoryService.js";
import { InMemoryVectorStore } from "../src/core/store/memory.js";

/**
 * The wrapper's contract: it starts an agent, keeps the turn, and sends it to the
 * extractor on exit — and it never changes what the agent earned. Every case below runs
 * a real child process, because the seam being tested is the process boundary itself.
 */

const NS = "claude:runuser";
const ENV_KEYS = ["AI_MEMORY_USER", "AI_MEMORY_AGENT", "MEMORY_USER", "MEMORY_AGENT", "MEMORY_PROJECT"];
let svc: MemoryService;
let errors: string[];

const TURN = "Deploy the billing worker with: pnpm run deploy:billing.";

/** A real turn through the real extractor: the same path a hook would take. */
async function extract(text: string): Promise<{ stored: number; rejected: number }> {
  const { memories, rejected } = await svc.extractAndSave(text, NS);
  return { stored: memories.length, rejected };
}

/** Runs a Node one-liner: no shell quoting, no dependency on the machine's PATH. */
function node(script: string): { command: string; args: string[] } {
  return { command: process.execPath, args: ["-e", script] };
}

beforeEach(async () => {
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.AI_MEMORY_USER = "runuser";
  process.env.AI_MEMORY_AGENT = "claude";
  errors = [];
  svc = new MemoryService({ store: new InMemoryVectorStore(), dedupThreshold: 0.99 });
  await svc.init();
});

afterEach(async () => {
  for (const k of ENV_KEYS) delete process.env[k];
  await svc.close();
});

describe("ai-memory run", () => {
  it("writes rows from a finished run", async () => {
    const { command, args } = node(`console.log(${JSON.stringify(TURN)})`);
    const result = await runWrapped({ command, args, extract, out: () => {}, err: (s) => errors.push(s) });

    expect(result.code).toBe(0);
    expect(result.extractError).toBeUndefined();
    expect(result.stored).toBeGreaterThan(0);
    expect(result.chars).toBeGreaterThanOrEqual(TURN.length);

    const found = await svc.search({ query: "billing worker deploy", namespace: NS, threshold: 0.2 });
    expect(found.memories.map((m) => m.text).join(" ")).toContain("billing worker");
  });

  it("breaks nothing when the run fails: a missing command is 127, no rows, no throw", async () => {
    let calls = 0;
    const result = await runWrapped({
      command: "ai-memory-no-such-agent-xyz",
      extract: async () => {
        calls += 1;
        return { stored: 0, rejected: 0 };
      },
      out: () => {},
      err: (s) => errors.push(s)
    });

    // `spawn` reports a missing command asynchronously, on the same path a crash uses.
    expect(result.code).toBe(127);
    expect(result.stored).toBe(0);
    expect(calls).toBe(0);
    expect(result.startError ?? errors.join("")).toMatch(/ai-memory-no-such-agent-xyz/);
  });

  it("keeps the agent's non-zero exit code and still captures the turn", async () => {
    const { command, args } = node(`console.log(${JSON.stringify(TURN)}); process.exit(3)`);
    const result = await runWrapped({ command, args, extract, out: () => {}, err: (s) => errors.push(s) });

    expect(result.code).toBe(3);
    expect(result.stored).toBeGreaterThan(0);
  });

  it("keeps the agent's exit code when the store is down", async () => {
    const { command, args } = node(`console.log(${JSON.stringify(TURN)})`);
    const result = await runWrapped({
      command,
      args,
      extract: async () => {
        throw new Error("store is closed");
      },
      out: () => {},
      err: (s) => errors.push(s)
    });

    expect(result.code).toBe(0);
    expect(result.stored).toBe(0);
    expect(result.extractError).toBe("store is closed");
    expect(errors.join("")).toContain("capture failed");
  });

  it("forwards the child's output unchanged", async () => {
    const { command, args } = node(`process.stdout.write("hello-from-child")`);
    const seen: string[] = [];
    await runWrapped({ command, args, extract: async () => ({ stored: 0, rejected: 0 }), out: (s) => seen.push(s), err: () => {} });
    expect(seen.join("")).toBe("hello-from-child");
  });

  it("strips terminal escape codes before extraction", () => {
    expect(stripAnsi("\u001b[31mred\u001b[0m plain")).toBe("red plain");
  });
});
