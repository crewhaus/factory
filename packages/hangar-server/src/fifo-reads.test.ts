/**
 * Home opens a harness's files without waiting, reads and writes only regular ones, and
 * reads no more of one than its limit. Each case runs in a child process
 * (`__test__/fifo-reads.ts`) that this test kills at its deadline, so an open that waited, or
 * a file read whole, fails the test instead of freezing the runner. No process ever has the
 * other end of the pipes.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const PROBE = join(import.meta.dir, "__test__", "fifo-reads.ts");
/** How long a child may take to boot a Home and answer, on a loaded runner. */
const CHILD_DEADLINE_MS = 25_000;
/** The same for a child that asks every view and every sweep many times over. */
const LONG_DEADLINE_MS = 240_000;

/** Run one scenario; its statuses, or `"timed out"` when it was killed at the deadline. */
async function probe(
  scenario: string,
  deadlineMs = CHILD_DEADLINE_MS,
): Promise<Record<string, number | string> | "timed out"> {
  const child = Bun.spawn([process.execPath, PROBE, scenario], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
  });
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    child.kill("SIGKILL");
  }, deadlineMs);
  try {
    const [out, err] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (killed) return "timed out";
    const line = out.trim().split("\n").at(-1) ?? "";
    if (child.exitCode !== 0 || line === "") {
      throw new Error(`probe ${scenario} exited ${child.exitCode}: ${err.slice(-2000)}`);
    }
    return JSON.parse(line) as Record<string, number | string>;
  } finally {
    clearTimeout(timer);
  }
}

describe.skipIf(process.platform === "win32")("a named pipe in a harness", () => {
  test("a named pipe reads as no runfile, and a harness answers", async () => {
    expect(await probe("runfile")).toEqual({ harness: 200, capabilities: 200 });
  }, 40_000); // a child that boots a Home; bounded by CHILD_DEADLINE_MS

  test("a named pipe reads as no run records, and a harness answers", async () => {
    expect(await probe("ledger")).toEqual({ harness: 200, capabilities: 200 });
  }, 40_000); // a child that boots a Home; bounded by CHILD_DEADLINE_MS

  test("a named pipe reads as empty content in the wiki, continuity and settings routes", async () => {
    const answered = await probe("capped");
    expect(answered).not.toBe("timed out");
    const statuses = answered as Record<string, number | string>;
    expect(statuses["wiki"]).toBe(200);
    expect(statuses["continuity"]).toBe(200);
    // A settings file that is not a regular file is neither shown nor replaced.
    expect(statuses["settings"]).toBe(409);
  }, 40_000); // a child that boots a Home; bounded by CHILD_DEADLINE_MS

  test("eval results, memory documents and session metadata read only from regular files", async () => {
    expect(await probe("documents")).toEqual({ evalRun: 1, memory: 1, memoryOps: 1, session: 1 });
  }, 40_000); // a child process; bounded by CHILD_DEADLINE_MS

  test("a named pipe for a spec: the lists, the status line, the spend, the stream, one tick of every sweep, the spec, health, channel, privacy, wiki and Thredz views and a spec edit answer", async () => {
    expect(await probe("spec")).toEqual({
      harnesses: 200,
      status: 200,
      spend: 200,
      stream: 200,
      tick: 1,
      legacySpec: 200,
      legacyHealth: 200,
      channels: 200,
      pii: 200,
      wiki: 200,
      thredz: 200,
      thredzFleet: 200,
      afterTick: 200,
      edit: 200,
      editNotWritable: 1,
    });
  }, 40_000); // a child that boots a Home; bounded by CHILD_DEADLINE_MS

  test("a named pipe for an env file: the lists, the sweeps and the env views answer, and a write to it is refused", async () => {
    expect(await probe("env")).toEqual({
      harnesses: 200,
      status: 200,
      decisions: 200,
      spec: 200,
      health: 200,
      preflight: 200,
      preflightSaysWhy: 1,
      thredz: 200,
      credentials: 200,
      tick: 1,
      env: 200,
      envListed: 0,
      envUnread: 1,
      envSaysWhy: 1,
      write: 400,
      writeSaysWhy: 1,
    });
  }, 40_000); // a child that boots a Home; bounded by CHILD_DEADLINE_MS

  test("a named pipe for a spec an owner is asked about: the decisions, one decision and the sweep that finishes a granted one answer", async () => {
    expect(await probe("agreements")).toEqual({
      decisions: 200,
      pending: 200,
      granted: 200,
      keptByTick: 1,
      settledByTick: 1,
    });
  }, 40_000); // a child that boots a Home; bounded by CHILD_DEADLINE_MS

  test("a named pipe for the criteria history: the criteria reads answer", async () => {
    expect(await probe("quality-history")).toEqual({ criteria: 200, criterion: 200 });
  }, 40_000); // a child that boots a Home; bounded by CHILD_DEADLINE_MS

  test("a named pipe for the pinned baselines: the trends, the eval views and the quality overview answer", async () => {
    expect(await probe("quality-pins")).toEqual({ trends: 200, evals: 200, overview: 200 });
  }, 40_000); // a child that boots a Home; bounded by CHILD_DEADLINE_MS

  test("a named pipe beside the settings file never holds up a settings write", async () => {
    expect(await probe("settings-beside")).toEqual({ settings: 200 });
  }, 40_000); // a child that boots a Home; bounded by CHILD_DEADLINE_MS

  test("a named pipe for a record: each reader answers that it was not read", async () => {
    expect(await probe("records")).toEqual({
      scoreboard: "ENOTREG",
      shadowLane: "ENOTREG",
      promoteLanes: "ENOTREG",
      routeFreeze: 1,
      routingPriors: 1,
      reviewQueue: "ENOTREG",
      distillState: 1,
      retention: "ENOTREG",
      settingsRules: "PermissionConfigError",
      broadAllows: 1,
      datasetRecord: "ENOTREG",
      heldOut: 1,
      specManifest: "ENOTREG",
      specVersion: "ENOTREG",
      specChangelog: "ENOTREG",
      dreamState: 1,
      hookLog: 1,
      startLock: 1,
      bundleStamp: 1,
      runLog: 1,
      runEvents: 1,
      stdinFile: "ENOTREG",
      controlToken: "no_control_token",
      identity: 1,
      specDraft: 1,
      madeFile: 1,
      restored: 1,
      alternates: 1,
      starterFile: 1,
      revisionsBefore: 1,
      revisionSpec: "ENOTREG",
      buildManifest: 1,
      specWrittenOver: 1,
      specGranted: 1,
    });
  }, 40_000); // a child process; bounded by CHILD_DEADLINE_MS

  test("a named pipe, or a link to one, for every file of a harness: every request that only reads, every sweep, the end of a run and a start answer", async () => {
    expect(await probe("views", LONG_DEADLINE_MS)).toEqual({
      files: 1,
      asked: 1,
      unspoiled: 0,
      piped: 0,
      linked: 0,
      // A start is noted before anything is started, and here it can't be.
      start: 503,
    });
  }, 260_000); // a child that asks everything seven times; bounded by LONG_DEADLINE_MS

  test("a named pipe where Home writes: each request answers, names the file when it wrote nothing, and then did nothing else either", async () => {
    expect(await probe("writes")).toEqual({
      pin: 200,
      act: 409,
      dismissal: 409,
      reopening: 409,
      issue: 409,
      egress: 409,
      annotation: 409,
      feedback: 409,
      review: 409,
      approval: 409,
      spec: 200,
      specNotWritable: 1,
      start: 409,
      jobs: 0,
    });
  }, 40_000); // a child that boots a Home; bounded by CHILD_DEADLINE_MS
});

describe.skipIf(process.platform === "win32")("a file of a harness past every limit", () => {
  test("every request that only reads, every sweep and the end of a run answer, whichever records can still be read", async () => {
    const answers = { files: 1, lists: 11, failed: 0, evicted: 6 };
    expect(await probe("huge", LONG_DEADLINE_MS)).toEqual(answers);
  }, 260_000); // a child that reads up to every limit; bounded by LONG_DEADLINE_MS
});
