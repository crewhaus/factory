/**
 * A child-process probe: it makes a pseudo-terminal, puts a link to it at a harness's env
 * file and spec, has one reader (or the `.env` writer) open it, and then closes the
 * terminal. It prints one JSON line once the terminal is closed: whether this process led a
 * session and had no controlling terminal at the start (the state each case needs), and
 * whether it has one after the open.
 *
 * Usage: `bun terminal-reads.ts <env|env-writer|preflight|commit|head|tail|inventory>`,
 * started in a session of its own (`detached`).
 */
import { FFIType, dlopen } from "bun:ffi";
import { constants, closeSync, mkdtempSync, openSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { symbols: libc } = dlopen(
  process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
  {
    posix_openpt: { args: [FFIType.i32], returns: FFIType.i32 },
    grantpt: { args: [FFIType.i32], returns: FFIType.i32 },
    unlockpt: { args: [FFIType.i32], returns: FFIType.i32 },
    ptsname: { args: [FFIType.i32], returns: FFIType.cstring },
    getsid: { args: [FFIType.i32], returns: FFIType.i32 },
  },
);

/** Whether this process has a controlling terminal: `/dev/tty` opens only then. */
function hasTerminal(): boolean {
  try {
    closeSync(openSync("/dev/tty", constants.O_RDONLY | constants.O_NOCTTY));
    return true;
  } catch {
    return false;
  }
}

/** An error is an answer here: only how the process stands afterwards is asked. */
async function attempt(act: () => Promise<unknown>): Promise<void> {
  try {
    await act();
  } catch {
    // Refused: expected for what is not a regular file.
  }
}

const dir = mkdtempSync(join(tmpdir(), "hangar-terminal-"));
const spec = join(dir, "crewhaus.yaml");
const env = join(dir, ".env");
// Each reader loads only its own module, so a child starts quickly.
const readers: Record<string, () => Promise<unknown>> = {
  env: async () => (await import("@crewhaus/harness-supervisor")).loadEnvChain(dir),
  "env-writer": async () => {
    const at = new URL("../../../harness-supervisor/src/env-writer.ts", import.meta.url).href;
    (await import(at)).writeEnvFile(env, ["A=1"], "A");
  },
  preflight: async () =>
    (await import("@crewhaus/preflight")).runPreflight({ harnessDir: dir, env: {} }),
  commit: async () => (await import("@crewhaus/spec-patch/commit")).specFileRev(spec),
  head: async () => (await import("../jsonl")).readRegularHead(spec, 1024),
  tail: async () => (await import("../jsonl")).readTextTail(spec, 1024),
  inventory: async () =>
    (await import("@crewhaus/harness-inventory")).buildHarnessInventory(
      { dir, specPath: spec },
      { readManifest: async () => undefined, readEvalIndex: () => [] },
    ),
};

const read = readers[process.argv[2] ?? ""];
if (read === undefined) throw new Error(`unknown reader ${process.argv[2]}`);
const terminal = libc.posix_openpt(constants.O_RDWR | constants.O_NOCTTY);
if (terminal < 0 || libc.grantpt(terminal) !== 0 || libc.unlockpt(terminal) !== 0) {
  throw new Error("no pseudo-terminal");
}
const name = String(libc.ptsname(terminal));
// Held open, so the terminal stays one until its other end closes below.
const held = openSync(name, constants.O_RDWR | constants.O_NOCTTY);
symlinkSync(name, spec);
symlinkSync(name, env);
const ready = libc.getsid(0) === process.pid && !hasTerminal();
await attempt(read);
const after = hasTerminal();
rmSync(dir, { recursive: true, force: true });
closeSync(terminal);
await Bun.sleep(1); // a turn of the loop: the line is printed after the close is handled
closeSync(held);
process.stdout.write(`${JSON.stringify({ ready, after })}\n`);
