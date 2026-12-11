import { spawn as nodeSpawn, spawnSync, type ChildProcess } from "node:child_process";

/**
 * `ai-memory run -- <agent command>` — the wrapper.
 *
 * The hook side reaches an agent only where the agent has a hook to write into (Claude
 * Code today). Every other client gets MCP and nothing else, so nothing would ever call
 * the extractor for it. The wrapper is the one shape that needs no cooperation from the
 * agent: it starts the process, so it also sees the process end.
 *
 * Three contracts, all inherited from the hook side:
 *  - **never change what the agent earned.** The child's exit code is the command's exit
 *    code; a failed capture degrades to a stderr note, never to a non-zero exit of its own;
 *  - **never break the terminal.** The child inherits stdin and its output is forwarded
 *    chunk by chunk, so colours and interactive prompts still work;
 *  - **keep the end of the turn.** A reply buries its conclusion at the end, so the buffer
 *    keeps the newest `maxChars` characters rather than the first.
 *
 * What it cannot do: an agent that paints a full-screen TUI writes escape codes into the
 * capture too. Those are stripped before extraction, and the extractor's shape gate
 * refuses what is left — a turn of redraws yields no rows, not junk rows.
 */

/** Where the captured turn goes: the store, or the daemon's `/extract`. */
export type ExtractTurn = (text: string) => Promise<{ stored: number; rejected: number }>;

export interface WrappedRunOptions {
  command: string;
  args?: string[];
  extract: ExtractTurn;
  cwd?: string;
  /** Characters of the two streams kept as the turn. Default 200_000. */
  maxChars?: number;
  /** Test seam; defaults to `node:child_process.spawn`. */
  spawn?: typeof nodeSpawn;
  /** Where the child's own output is forwarded. Defaults to the real streams. */
  out?: (s: string) => void;
  err?: (s: string) => void;
}

export interface WrappedRunResult {
  /** The child's exit code. 127 when the command never started. */
  code: number;
  signal: string | null;
  /** Characters of turn text the capture kept (escape codes stripped). */
  chars: number;
  stored: number;
  rejected: number;
  /** Present when `extract` threw. The child's code is still what is returned. */
  extractError?: string;
  /** Present when the command could not be started at all. */
  startError?: string;
}

const DEFAULT_MAX_CHARS = 200_000;

/**
 * Escape sequences, including colour and OSC titles. Kept in one expression so the test
 * can pin it: the captured bytes are a terminal recording, not prose.
 */
const ANSI = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/** Characters cmd.exe passes through untouched, so an argument needs no quotes. */
const CMD_SAFE = /^[A-Za-z0-9_./:+=@,^-]+$/;

function quoteForCmd(arg: string): string {
  return CMD_SAFE.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`;
}

interface Launch {
  file: string;
  args: string[];
  /** true when the file is a batch shim and has to run through `cmd.exe`. */
  viaCmd: boolean;
  /** Full path this launcher resolved, for the "not found" message. */
  resolved?: string;
}

/**
 * Windows resolution, done before spawn so the outcome is deterministic and quoting
 * survives.
 *
 * Two facts decided this shape. Node 24 refuses to spawn a `.cmd` directly (`EINVAL`),
 * and spawning one *with* `shell: true` concatenates the arguments unescaped — so
 * `-- claude -p "fix the build"` loses the quotes on exactly the argument that matters.
 * A real `.exe` is spawned directly, where Node quotes each argument itself; only a batch
 * shim goes through `cmd.exe`, and there the command line is built here and passed
 * verbatim.
 */
function planLaunch(command: string, args: string[]): Launch | null {
  if (process.platform !== "win32") return { file: command, args, viaCmd: false };

  // An explicit path is the caller's own decision: spawn exactly that file.
  if (/[\\/]/.test(command) || /\.[A-Za-z0-9]+$/.test(command)) {
    return { file: command, args, viaCmd: /\.(cmd|bat)$/i.test(command) };
  }

  const probe = spawnSync("where", [command], { encoding: "utf8" });
  if (probe.status !== 0) return null;
  const hits = String(probe.stdout ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const exe = hits.find((p) => /\.(exe|com)$/i.test(p));
  if (exe) return { file: exe, args, viaCmd: false, resolved: exe };
  const shim = hits.find((p) => /\.(cmd|bat)$/i.test(p));
  if (shim) return { file: shim, args, viaCmd: true, resolved: shim };
  return null;
}

function spawnChild(
  spawnFn: typeof nodeSpawn,
  launch: Launch,
  opts: { cwd?: string; stdio: ["inherit", "pipe", "pipe"] }
): ChildProcess {
  if (!launch.viaCmd) {
    return spawnFn(launch.file, launch.args, { ...opts, windowsHide: false });
  }
  // cmd's `/s` strips the first and last quote of the string, so the whole line is
  // wrapped once more: `cmd /d /s /c ""npm.cmd" "run" "build""`.
  const line = [launch.file, ...launch.args].map(quoteForCmd).join(" ");
  return spawnFn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], {
    ...opts,
    windowsHide: false,
    windowsVerbatimArguments: true
  });
}

interface Exit {
  code: number;
  signal: string | null;
  startError?: string;
}

export async function runWrapped(opts: WrappedRunOptions): Promise<WrappedRunResult> {
  const spawnFn = opts.spawn ?? nodeSpawn;
  const out = opts.out ?? ((s: string) => void process.stdout.write(s));
  const err = opts.err ?? ((s: string) => void process.stderr.write(s));
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;

  const chunks: string[] = [];
  let kept = 0;
  const keep = (chunk: string): void => {
    if (!chunk) return;
    chunks.push(chunk);
    kept += chunk.length;
    // Trim from the front at twice the cap, so the common case never joins the array.
    while (kept > maxChars * 2 && chunks.length > 1) {
      kept -= chunks[0]!.length;
      chunks.shift();
    }
  };

  const launch = planLaunch(opts.command, opts.args ?? []);
  if (!launch) {
    const startError = `command not found: ${opts.command}`;
    err(`[ai-memory] run: ${startError}\n`);
    return { code: 127, signal: null, chars: 0, stored: 0, rejected: 0, startError };
  }

  let child: ChildProcess;
  try {
    child = spawnChild(spawnFn, launch, { cwd: opts.cwd, stdio: ["inherit", "pipe", "pipe"] });
  } catch (e) {
    const startError = (e as Error).message;
    err(`[ai-memory] run: could not start "${opts.command}": ${startError}\n`);
    return { code: 127, signal: null, chars: 0, stored: 0, rejected: 0, startError };
  }

  child.stdout?.on("data", (d: Buffer | string) => {
    const s = String(d);
    out(s);
    keep(s);
  });
  child.stderr?.on("data", (d: Buffer | string) => {
    const s = String(d);
    err(s);
    keep(s);
  });

  const exit = await new Promise<Exit>((resolve) => {
    // `error` fires instead of `close` when the command does not exist. Both are guarded
    // with `once`, so whichever lands first settles the promise and the other is ignored.
    child.once("error", (e: Error) => resolve({ code: 127, signal: null, startError: e.message }));
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) =>
      resolve({ code: code ?? 0, signal: signal ?? null })
    );
  });

  if (exit.startError) err(`[ai-memory] run: could not start "${opts.command}": ${exit.startError}\n`);

  const text = stripAnsi(chunks.join("")).trim();
  let stored = 0;
  let rejected = 0;
  let extractError: string | undefined;
  if (text.length > 0) {
    try {
      const result = await opts.extract(text);
      stored = result.stored;
      rejected = result.rejected;
    } catch (e) {
      // The agent already ran. A store that is down is a note, not a changed outcome.
      extractError = (e as Error).message;
      err(`[ai-memory] run: capture failed: ${extractError}\n`);
    }
  }

  return {
    code: exit.code,
    signal: exit.signal,
    chars: text.length,
    stored,
    rejected,
    ...(extractError ? { extractError } : {}),
    ...(exit.startError ? { startError: exit.startError } : {})
  };
}
