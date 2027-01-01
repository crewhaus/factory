/**
 * The v1 event streams over HTTP, on fixture harnesses with nothing spawned: a run's, a
 * harness's and Home's. Each resumes from `Last-Event-ID` or `?after=` with nothing
 * repeated, says what it missed, what was replaced and what it withheld, ends its
 * re-check when it ends, and closes when its caller loses access.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openAccess } from "@crewhaus/access-control";
import {
  EVENT_ID_RE,
  SEALED_CURSOR_RE,
  decodeCursor,
  encodeCursor,
  mintId,
  mintRunId,
} from "@crewhaus/control-contract";
import { makeSeal } from "@crewhaus/control-contract/http";
import { SCHEMAS } from "@crewhaus/control-contract/schemas";
import {
  _setEventIdTapForTest,
  _setIoTapForTest,
  _setRollBytesForTest,
  append,
  appendFleetChanges,
  controlPaths,
  decisionsLedger,
  deploymentsLedger,
  keepFleetSegments,
  readFleetState,
  runsLedger,
} from "@crewhaus/control-records";
import {
  READ_CAPS,
  RUNS_PROJECTION,
  RUN_MODEL_MAX,
  commandsLedgerOf,
  projectOnce,
  recordRunSensitivity,
} from "@crewhaus/control-service";
import {
  appendRunLedger,
  patchRunLedger,
  prunedRunsPath,
  runDir,
  runEventsPath,
} from "@crewhaus/harness-supervisor";
import { approvalsLedger } from "@crewhaus/session-store";
import { acceptInvite, bearer } from "../__test__/browser";
import { type V1Home, v1Home } from "../__test__/v1-home";
import { maskRawText } from "../inspect";
import { maskDeep } from "../mask";
import { LIVE_MARKS_REFRESH_MS } from "../people-marks";
import { _takeFleetSkipsForTest, fleetEnvelopeOf } from "./events";
import { RUN_LOOKUP_LINES } from "./runs";
import {
  type CursorSealer,
  cursorSealer,
  harnessStreamAad,
  readStreamCursorKey,
  runStreamAad,
} from "./stream-cursor";

let home: V1Home;

beforeAll(async () => {
  home = await v1Home({ streamTimings: { pollMs: 10, heartbeatMs: 60_000 } });
}, 60_000);

afterAll(async () => {
  await home?.t.stop();
});

/** Every event stream a test opened: each is closed after its test, passed or failed. */
const openFeeds = new Set<Feed>();

afterEach(async () => {
  _setRollBytesForTest(undefined);
  const feeds = [...openFeeds];
  openFeeds.clear();
  await Promise.all(feeds.map((feed) => feed.close()));
});

/** The sealer of one stream, under the test Home's key: what a test opens a frame id with. */
async function sealerOf(aad: string): Promise<CursorSealer> {
  const key = await readStreamCursorKey(home.t.hangarRoot);
  if (key === undefined) throw new Error("the test Home has no stream cursor key");
  return cursorSealer(key, aad);
}

const AT = "2026-11-14T00:00:00.000Z";

type Frame = { id: string; event: string; data: Record<string, unknown> };

type Feed = {
  readonly status: number;
  frames(): Frame[];
  /** Read until `predicate` holds or the stream ends; `false` on timeout. */
  until(predicate: (frames: Frame[]) => boolean, ms?: number): Promise<boolean>;
  ended(): boolean;
  close(): Promise<void>;
  body: () => Record<string, unknown>;
};

function parse(text: string): Frame[] {
  const out: Frame[] = [];
  for (const block of text.split("\n\n")) {
    let id = "";
    let event = "";
    let data: Record<string, unknown> | undefined;
    for (const line of block.split("\n")) {
      if (line.startsWith("id: ")) id = line.slice(4);
      else if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("data: ")) data = JSON.parse(line.slice(6));
    }
    if (event !== "" && data !== undefined) out.push({ id, event, data });
  }
  return out;
}

async function open(
  path: string,
  opts: { secret?: string; headers?: Record<string, string>; on?: V1Home } = {},
): Promise<Feed> {
  // Not `fetchRaw`, whose own timeout signal would keep the connection open past `close`.
  const controller = new AbortController();
  const res = await fetch(`${(opts.on ?? home).t.base}${path}`, {
    headers: { ...bearer(opts.secret ?? home.session), ...(opts.headers ?? {}) },
    signal: controller.signal,
  });
  let text = "";
  let ended = false;
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const body = await res.text();
    // Not an empty stream: a test that reads frames from a refusal fails with its reason.
    const noStream = (): never => {
      throw new Error(`answered ${res.status}, not a stream: ${body}`);
    };
    return {
      status: res.status,
      frames: noStream,
      until: async () => noStream(),
      ended: () => true,
      close: async () => undefined,
      body: () => JSON.parse(body) as Record<string, unknown>,
    };
  }
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  const feed: Feed = {
    status: res.status,
    frames: () => parse(text),
    ended: () => ended,
    body: () => ({}),
    async until(predicate, ms = 5000) {
      const deadline = Date.now() + ms;
      while (!predicate(parse(text))) {
        if (ended) return false;
        pending ??= reader.read();
        const timeout = new Promise<"timeout">((resolve) =>
          setTimeout(() => resolve("timeout"), Math.max(1, deadline - Date.now())),
        );
        const got = await Promise.race([pending, timeout]);
        if (got === "timeout") return false;
        pending = undefined;
        if (got.done) {
          ended = true;
          return predicate(parse(text));
        }
        text += decoder.decode(got.value, { stream: true });
      }
      return true;
    },
    async close() {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    },
  };
  openFeeds.add(feed);
  return feed;
}

const events = (frames: Frame[]) => frames.map((f) => f.event);
const states = (frames: Frame[]) =>
  frames
    .filter((f) => f.event.startsWith("run.") && f.event !== "run.trace")
    .map((f) => (f.data["payload"] as Record<string, unknown>)["state"]);

async function settled(predicate: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return true;
}

function row(dir: string, id: string, state: string, more: Record<string, unknown> = {}): void {
  const written = append(runsLedger(dir), { id, state, at: AT, trigger: { kind: "api" }, ...more });
  if (!written.ok) throw new Error(written.reason);
}

function traceLine(dir: string, execution: string, line: Record<string, unknown> | string): void {
  mkdirSync(join(runDir(dir), "logs"), { recursive: true });
  appendFileSync(
    runEventsPath(dir, execution),
    typeof line === "string" ? line : `${JSON.stringify(line)}\n`,
  );
}

function everyFrameParses(frames: Frame[]): void {
  for (const frame of frames) {
    const parsed = SCHEMAS.eventFrame.safeParse(frame);
    if (!parsed.success) throw new Error(`${frame.event}: ${parsed.error.message}`);
    expect(frame.data["id"]).toBe(frame.id);
  }
}

// ---------------------------------------------------------------------------

describe("a run's stream", () => {
  test("its rows, then its trace, and it ends once the run has ended", async () => {
    const h = await home.harness("run-stream");
    const run = mintRunId();
    const execution = "run_00000000000000a1";
    row(h.dir, run, "queued");
    row(h.dir, run, "running", { execution });
    traceLine(h.dir, execution, { kind: "turn_start", runId: run, timestamp: AT });
    traceLine(h.dir, execution, { kind: "turn_start", runId: mintRunId(), timestamp: AT });
    row(h.dir, run, "succeeded", { execution });
    row(h.dir, mintRunId(), "running");
    const feed = await open(`/api/v1/runs/${run}/events`);
    expect(feed.status).toBe(200);
    await feed.until(() => false, 3000);
    expect(feed.ended()).toBe(true);
    const frames = feed.frames();
    expect(states(frames)).toEqual(["queued", "running", "succeeded"]);
    // The trace line of another run in the same file is read past.
    expect(frames.filter((f) => f.event === "run.trace")).toHaveLength(1);
    expect(frames.find((f) => f.event === "run.trace")?.data["payload"]).toEqual({
      traceKind: "turn_start",
    });
    everyFrameParses(frames);
  });

  test("resumed with Last-Event-ID, or ?after=, it sends the rest and nothing twice", async () => {
    const h = await home.harness("run-resume");
    const run = mintRunId();
    for (const state of ["queued", "preparing", "running"]) row(h.dir, run, state);
    const first = await open(`/api/v1/runs/${run}/events`);
    await first.until((f) => f.length >= 3);
    await first.close();
    const last = first.frames()[2]?.id as string;
    row(h.dir, run, "waiting-for-approval");
    row(h.dir, run, "failed");
    for (const how of ["header", "query"] as const) {
      const feed = await open(
        how === "header"
          ? `/api/v1/runs/${run}/events`
          : `/api/v1/runs/${run}/events?after=${last}`,
        how === "header" ? { headers: { "last-event-id": last } } : {},
      );
      await feed.until(() => false, 2000);
      expect([how, states(feed.frames())]).toEqual([how, ["waiting-for-approval", "failed"]]);
      expect(feed.ended()).toBe(true);
    }
  });

  test("a sensitivity mark after a run's last state ends its stream, from the start and resumed", async () => {
    const h = await home.harness("run-marked-late");
    const run = mintRunId();
    for (const state of ["running", "succeeded"]) row(h.dir, run, state);
    // Marks that no reader here is kept from, so the run's own frames are what is sent.
    const restrictedEvidence = [`${h.id}/run/${mintRunId()}`];
    expect(await recordRunSensitivity(h.dir, run, { restrictedEvidence })).toEqual({ ok: true });
    const whole = await open(`/api/v1/runs/${run}/events`);
    await whole.until(() => false, 2000);
    expect(whole.ended()).toBe(true);
    expect(events(whole.frames())).not.toContain("run.done");
    const last = whole.frames().at(-1)?.id as string;
    expect(last).toBeDefined();
    const resumed = await open(`/api/v1/runs/${run}/events`, {
      headers: { "last-event-id": last },
    });
    await resumed.until(() => false, 2000);
    expect(resumed.ended()).toBe(true);
    expect(states(resumed.frames())).toEqual([]);
  });

  test("a client gone after the 2nd frame of a 5-line batch resumes at the 3rd, each once", async () => {
    const h = await home.harness("run-mid-batch");
    const run = mintRunId();
    const five = ["queued", "preparing", "running", "waiting-for-input", "running"];
    for (const state of five) row(h.dir, run, state);
    const first = await open(`/api/v1/runs/${run}/events`);
    await first.until((f) => f.length >= 2);
    await first.close();
    const second = first.frames()[1]?.id as string;
    const resumed = await open(`/api/v1/runs/${run}/events`, {
      headers: { "last-event-id": second },
    });
    await resumed.until((f) => f.length >= 3);
    await resumed.close();
    expect(states(resumed.frames()).slice(0, 3)).toEqual(five.slice(2));
    expect(resumed.frames()).toHaveLength(3);
  });

  test("two cursors that differ, a garbage cursor, and one of another kind are 400 cursor", async () => {
    const h = await home.harness("run-cursor");
    const run = mintRunId();
    row(h.dir, run, "running");
    const sealer = await sealerOf(runStreamAad(h.id, run));
    const a = sealer.seal({ rows: [{ seg: 0, off: 0, tail: "" }] });
    const b = sealer.seal({ rows: [{ seg: 1, off: 0, tail: "" }] });
    const plain = encodeCursor({
      v: 1,
      kind: "vector",
      sources: { rows: [{ seg: 0, off: 0, tail: "" }] },
    });
    const fleet = encodeCursor({ v: 1, kind: "fleet", epoch: 1, seq: 1 });
    // One character flipped inside the sealed body.
    const flipAt = a.length - 10;
    const flipped = `${a.slice(0, flipAt)}${a[flipAt] === "a" ? "b" : "a"}${a.slice(flipAt + 1)}`;
    const other = (await sealerOf(runStreamAad(h.id, mintRunId()))).seal({
      rows: [{ seg: 0, off: 0, tail: "" }],
    });
    for (const [path, headers] of [
      [`/api/v1/runs/${run}/events?after=${a}`, { "last-event-id": b }],
      [`/api/v1/runs/${run}/events?after=garbage`, {}],
      [`/api/v1/runs/${run}/events?after=${fleet}`, {}],
      [`/api/v1/runs/${run}/events?after=${plain}`, {}],
      [`/api/v1/runs/${run}/events?after=${flipped}`, {}],
      [`/api/v1/runs/${run}/events?after=${other}`, {}],
      [`/api/v1/runs/${run}/events`, { "last-event-id": "nope" }],
    ] as const) {
      const res = await home.call("GET", path, { headers });
      expect([path, res.status]).toEqual([path, 400]);
      const error = res.body["error"] as Record<string, unknown>;
      expect(error["reason"]).toBe("cursor");
    }
    // The same cursor twice is one cursor.
    const same = await open(`/api/v1/runs/${run}/events?after=${a}`, {
      headers: { "last-event-id": a },
    });
    expect(same.status).toBe(200);
    await same.close();
  });

  test("a torn last line waits, and is sent once it is whole; a malformed one is a gap and the stream goes on", async () => {
    const h = await home.harness("run-torn");
    const run = mintRunId();
    row(h.dir, run, "queued");
    const seg = join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl");
    appendFileSync(seg, "not json\n");
    const whole = JSON.stringify({ id: run, state: "running", at: AT, trigger: { kind: "api" } });
    appendFileSync(seg, whole.slice(0, 20));
    const feed = await open(`/api/v1/runs/${run}/events`);
    await feed.until((f) => f.length >= 2);
    expect(events(feed.frames())).toEqual(["run.queued", "stream.gap"]);
    expect(feed.frames()[1]?.data["payload"]).toEqual({ reason: "unreadable", source: "rows" });
    appendFileSync(seg, `${whole.slice(20)}\n`);
    await feed.until((f) => f.length >= 3);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await feed.close();
    expect(events(feed.frames())).toEqual(["run.queued", "stream.gap", "run.started"]);
  });

  test("a file replaced under the cursor answers stream.reset diverged, with where it now starts", async () => {
    const h = await home.harness("run-reset");
    const run = mintRunId();
    row(h.dir, run, "queued");
    row(h.dir, run, "running");
    const first = await open(`/api/v1/runs/${run}/events`);
    await first.until((f) => f.length >= 2);
    await first.close();
    const seg = join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl");
    writeFileSync(seg, `${JSON.stringify({ id: run, state: "cancelled", at: AT })}\n`);
    const feed = await open(`/api/v1/runs/${run}/events`, {
      headers: { "last-event-id": first.frames()[1]?.id as string },
    });
    await feed.until(() => false, 2000);
    expect(events(feed.frames())).toEqual(["stream.reset", "run.cancelled"]);
    const payload = feed.frames()[0]?.data["payload"] as Record<string, unknown>;
    expect(payload["reason"]).toBe("diverged");
    const sealer = await sealerOf(runStreamAad(h.id, run));
    expect(sealer.open(String(payload["earliest"]))).toBeDefined();
    expect(decodeCursor(payload["earliest"]).ok).toBe(false);
    everyFrameParses(feed.frames());
  });

  test("a line landing in the previous segment after a roll is delivered", async () => {
    _setRollBytesForTest(1);
    const h = await home.harness("run-roll");
    const run = mintRunId();
    row(h.dir, run, "queued"); // segment 1
    row(h.dir, run, "preparing"); // segment 2
    const feed = await open(`/api/v1/runs/${run}/events`);
    await feed.until((f) => f.length >= 2);
    // A late appender still holds segment 1.
    appendFileSync(
      join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl"),
      `${JSON.stringify({ id: run, state: "running", at: AT })}\n`,
    );
    await feed.until((f) => f.length >= 3);
    await feed.close();
    expect(states(feed.frames())).toEqual(["queued", "preparing", "running"]);
  });

  test("an execution whose trace capture another process holds says so once, before any trace frame", async () => {
    const h = await home.harness("run-capture-held");
    const execution = "run_00000000000000d4";
    const held = mintRunId();
    appendRunLedger(h.dir, {
      runId: execution,
      kind: "daemon",
      argv: ["crewhaus", "daemon"],
      startedAt: AT,
      logFile: `logs/${execution}.log`,
    });
    patchRunLedger(h.dir, {
      runId: execution,
      traceCapture: "held-elsewhere",
      traceCaptureSince: AT,
    });
    row(h.dir, held, "running", { execution });
    traceLine(h.dir, execution, { kind: "turn_start", runId: held, timestamp: AT });
    row(h.dir, held, "succeeded");
    const feed = await open(`/api/v1/runs/${held}/events`);
    await feed.until(() => false, 2000);
    const frames = feed.frames();
    const gaps = frames.filter((f) => f.event === "stream.gap");
    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.data["payload"]).toEqual({
      reason: "unreadable",
      source: "trace",
      cause: "capture-held",
    });
    const gapAt = frames.findIndex((f) => f.event === "stream.gap");
    const traceAt = frames.findIndex((f) => f.event === "run.trace");
    expect(traceAt).toBeGreaterThan(-1);
    expect(gapAt).toBeLessThan(traceAt);
    everyFrameParses(frames);
    // Taken again by this manager: no gap.
    patchRunLedger(h.dir, { runId: execution, traceCapture: "captured" });
    const again = await open(`/api/v1/runs/${held}/events`);
    await again.until(() => false, 2000);
    expect(events(again.frames())).not.toContain("stream.gap");
  });

  test("a run with no trace and no session says so; a caller without content reads no trace", async () => {
    const h = await home.harness("run-no-trace");
    const bare = mintRunId();
    row(h.dir, bare, "running");
    const feed = await open(`/api/v1/runs/${bare}/events`);
    await feed.until((f) => f.length >= 1);
    await feed.close();
    expect(feed.frames()[0]?.data["payload"]).toEqual({ state: "running", trace: false });

    const traced = mintRunId();
    const execution = "run_00000000000000b2";
    row(h.dir, traced, "running", { execution });
    traceLine(h.dir, execution, { kind: "turn_start", runId: traced, timestamp: AT });
    row(h.dir, traced, "succeeded");
    const viewer = await home.service("reader-no-content", [h.id]);
    const plain = await open(`/api/v1/runs/${traced}/events`, { secret: viewer.secret });
    await plain.until(() => false, 2000);
    // The lifecycle view: it says first that it reads restricted frames past, then sends the
    // rows and the trace kinds that hold no free text.
    expect(events(plain.frames())).toEqual([
      "stream.gap",
      "run.started",
      "run.succeeded",
      "run.trace",
    ]);
    const reader = await home.service("reader-content", [h.id], { contentRead: true });
    const full = await open(`/api/v1/runs/${traced}/events`, { secret: reader.secret });
    await full.until(() => false, 2000);
    expect(events(full.frames())).toEqual(["run.started", "run.succeeded", "run.trace"]);
  });

  test("a row naming a person's records arrives as the withheld gap, with nothing of the row", async () => {
    const h = await home.harness("run-people");
    const run = mintRunId();
    row(h.dir, run, "running");
    row(h.dir, run, "succeeded", { peopleProjection: [`home/person/${mintId("psn")}`] });
    const feed = await open(`/api/v1/runs/${run}/events`);
    await feed.until(() => false, 2000);
    const frames = feed.frames();
    // The mark is the run's: every frame about it is withheld from a reader without people access.
    expect(events(frames)).toEqual(["stream.gap", "stream.gap"]);
    expect(frames[0]?.data["payload"]).toEqual({ reason: "withheld", hidden: ["people"] });
    expect(frames[1]?.data).toMatchObject({
      type: "stream.gap",
      sensitivity: "internal",
      payload: { reason: "withheld", hidden: ["people"] },
    });
    expect(frames[1]?.data["run"]).toBeUndefined();
    expect(frames[1]?.data["harness"]).toBeUndefined();
    everyFrameParses(frames);
  });

  test("a later row naming another execution pauses the stream; the reconnect reads that trace", async () => {
    const h = await home.harness("run-moves");
    const run = mintRunId();
    const one = "run_00000000000000c1";
    const two = "run_00000000000000c2";
    row(h.dir, run, "running", { execution: one });
    traceLine(h.dir, one, { kind: "a", runId: run, timestamp: AT });
    const feed = await open(`/api/v1/runs/${run}/events`);
    await feed.until((f) => f.length >= 2);
    row(h.dir, run, "running", { execution: two });
    traceLine(h.dir, two, { kind: "b", runId: run, timestamp: AT });
    await feed.until(() => false, 2000);
    const pause = feed.frames().at(-1);
    expect(pause?.event).toBe("stream.pause");
    const resumeFrom = (pause?.data["payload"] as Record<string, unknown>)["resumeFrom"] as string;
    expect((pause?.data["payload"] as Record<string, unknown>)["reason"]).toBe("execution");
    row(h.dir, run, "succeeded");
    const again = await open(`/api/v1/runs/${run}/events`, {
      headers: { "last-event-id": resumeFrom },
    });
    await again.until(() => false, 2000);
    const traces = again
      .frames()
      .filter((f) => f.event === "run.trace")
      .map((f) => (f.data["payload"] as Record<string, unknown>)["traceKind"]);
    expect(traces).toEqual(["b"]);
    expect(states(again.frames())).toEqual(["succeeded"]);
  });
});

describe("a supervisor execution's stream", () => {
  function execution(dir: string): string {
    const runId = `run_${Math.random().toString(16).slice(2, 10).padEnd(16, "0")}`;
    appendRunLedger(dir, {
      runId,
      kind: "daemon",
      argv: ["crewhaus", "run", "--secret-flag"],
      startedAt: AT,
      logFile: `logs/${runId}.log`,
    });
    return runId;
  }

  test("its ledger lines are run.started and run.succeeded, with no argv or log path", async () => {
    const h = await home.harness("exec-stream");
    const id = execution(h.dir);
    patchRunLedger(h.dir, { runId: id, sessionId: "sess_00000000000000aa" });
    patchRunLedger(h.dir, { runId: id, endedAt: AT, exitCode: 0 });
    traceLine(h.dir, id, { kind: "turn_end", runId: id, timestamp: AT, ingestedAt: AT });
    const feed = await open(`/api/v1/runs/${id}/events`);
    await feed.until(() => false, 2000);
    expect(events(feed.frames())).toEqual(["run.started", "run.succeeded", "run.trace"]);
    expect(feed.frames()[1]?.data["payload"]).toEqual({ exitCode: 0 });
    expect(JSON.stringify(feed.frames())).not.toContain("secret-flag");
    expect(JSON.stringify(feed.frames())).not.toContain(".log");
    everyFrameParses(feed.frames());
  });

  test("one whose files retention removed says so once, before its rows", async () => {
    const h = await home.harness("exec-pruned");
    const id = execution(h.dir);
    patchRunLedger(h.dir, { runId: id, endedAt: AT, exitCode: 1 });
    writeFileSync(prunedRunsPath(h.dir), `${JSON.stringify({ v: 1, at: AT, runs: [id] })}\n`);
    const feed = await open(`/api/v1/runs/${id}/events`);
    await feed.until(() => false, 2000);
    expect(events(feed.frames())).toEqual(["stream.gap", "run.started", "run.failed"]);
    expect(feed.frames()[0]?.data["payload"]).toEqual({ reason: "evicted" });
  });

  test("an execution id reaches only the stream: the other run operations answer run_unknown", async () => {
    const h = await home.harness("exec-only-stream");
    const id = execution(h.dir);
    for (const [method, path] of [
      ["GET", `/api/v1/runs/${id}`],
      ["GET", `/api/v1/runs/${id}/result`],
      ["POST", `/api/v1/runs/${id}/cancel`],
    ] as const) {
      const res = await home.call(method, path, method === "POST" ? { body: {} } : {});
      expect([
        path,
        res.status,
        (res.body["error"] as Record<string, unknown>)?.["reason"],
      ]).toEqual([path, 404, "run_unknown"]);
    }
    const unknown = await home.call("GET", "/api/v1/runs/run_ffffffffffff0000/events");
    expect(unknown.status).toBe(404);
  });
});

describe("a harness's stream", () => {
  test("one frame per line, from all five core sources in one vector beside the work records', the inbox's, the budget's and the project's, from now", async () => {
    const h = await home.harness("harness-stream");
    row(h.dir, mintRunId(), "running"); // before the stream: not sent
    const feed = await open(`/api/v1/harnesses/${h.id}/events`);
    await feed.until(() => false, 300);
    expect(feed.frames()).toEqual([]);
    const run = mintRunId();
    row(h.dir, run, "queued");
    append(commandsLedgerOf(h.dir), {
      id: mintId("cmd"),
      v: 1,
      kind: "controls.pause",
      state: "accepted",
      acceptedAt: AT,
      target: `home/harness/${h.id}`,
    });
    append(deploymentsLedger(h.dir), { id: mintId("dep"), state: "prepared", at: AT });
    append(decisionsLedger(h.dir), { id: mintId("dec"), state: "pending", at: AT });
    mkdirSync(join(h.dir, ".crewhaus", "sessions"), { recursive: true });
    append(approvalsLedger(join(h.dir, ".crewhaus", "sessions")), {
      v: 1,
      at: AT,
      event: "park",
      decision: "appr_00000000000000aa",
      sessionId: "sess_00000000000000aa",
    });
    await feed.until((f) => f.length >= 5);
    await feed.close();
    const frames = feed.frames();
    expect(events(frames).sort()).toEqual(
      [
        "command.accepted",
        "decision.opened",
        "decision.opened",
        "deployment.prepared",
        "run.queued",
      ].sort(),
    );
    for (const frame of frames) expect(frame.data["harness"]).toBe(h.id);
    const last = (await sealerOf(harnessStreamAad(h.id))).open(String(frames.at(-1)?.id));
    expect(decodeCursor(frames.at(-1)?.id).ok).toBe(false);
    expect(last !== undefined && Object.keys(last).sort()).toEqual([
      "approvals",
      "attention",
      "budget",
      "commands",
      "decisions",
      "delegation-log",
      "delegations",
      "deployments",
      "outcomes",
      "project",
      "publish",
      "rehearsals",
      "runs",
      "work",
      "workspaces",
    ]);
    everyFrameParses(frames);
  });
});

describe("Home's stream", () => {
  async function change(harness: string, type = "harness.paused") {
    const done = await appendFleetChanges(home.t.hangarRoot, [
      { v: 1, type, at: AT, ingestedAt: AT, harness, sensitivity: "internal" },
    ]);
    if (!done.ok) throw new Error(done.reason);
    return done;
  }

  test("a frame about a harness the caller cannot read is not sent; a grant arriving mid-stream lets the next through", async () => {
    const x = await home.harness("fleet-x");
    const y = await home.harness("fleet-y");
    await change(x.id);
    const member = await home.member("Fern", "viewer", { scope: `harness:${y.id}` });
    const feed = await open("/api/v1/events", { secret: member.secret });
    expect(feed.status).toBe(200);
    await change(x.id, "harness.resumed");
    await change(y.id, "harness.disabled");
    await feed.until((f) => f.length >= 1);
    const granted = await openAccess(home.t.hangarRoot).grant(
      { principal: home.owner },
      { member: member.principal, role: "viewer", scope: `harness:${x.id}` },
    );
    if (!granted.ok) throw new Error(granted.reason);
    await change(x.id, "harness.enabled");
    await feed.until((f) => f.length >= 2);
    await feed.close();
    expect(feed.frames().map((f) => [f.event, f.data["harness"]])).toEqual([
      ["harness.disabled", y.id],
      ["harness.enabled", x.id],
    ]);
    everyFrameParses(feed.frames());
  });

  test("after cache/index is deleted, a reconnect answers stream.reset epoch and reads the new log", async () => {
    const h = await home.harness("fleet-epoch");
    const done = await change(h.id);
    const old = encodeCursor({ v: 1, kind: "fleet", epoch: done.epoch, seq: done.seq });
    rmSync(join(home.t.hangarRoot, "cache", "index"), { recursive: true, force: true });
    const feed = await open("/api/v1/events", { headers: { "last-event-id": old } });
    await change(h.id, "harness.resumed");
    await feed.until((f) => f.length >= 2);
    await feed.close();
    expect(events(feed.frames())).toEqual(["stream.reset", "harness.resumed"]);
    expect(feed.frames()[0]?.data["payload"]).toEqual({ reason: "epoch" });
  });

  test("a seq below what retention kept is a gap, then the oldest kept", async () => {
    _setRollBytesForTest(1);
    const h = await home.harness("fleet-evicted");
    rmSync(join(home.t.hangarRoot, "cache", "index"), { recursive: true, force: true });
    const first = await change(h.id);
    for (let i = 0; i < 4; i++) await change(h.id, "harness.resumed");
    const kept = await keepFleetSegments(home.t.hangarRoot, 2);
    expect(kept.ok).toBe(true);
    const from = encodeCursor({ v: 1, kind: "fleet", epoch: first.epoch, seq: 1 });
    const feed = await open("/api/v1/events", { headers: { "last-event-id": from } });
    await feed.until((f) => f.length >= 3);
    await feed.close();
    expect(events(feed.frames())).toEqual(["stream.gap", "harness.resumed", "harness.resumed"]);
    expect(feed.frames()[0]?.data["payload"]).toEqual({ reason: "evicted" });
    const seqs = feed
      .frames()
      .slice(1)
      .map((f) => {
        const c = decodeCursor(f.id);
        return c.ok && c.cursor.kind === "fleet" ? c.cursor.seq : -1;
      });
    expect(seqs).toEqual([4, 5]);
  });

  test("the projector's own pass feeds it", async () => {
    const h = await home.harness("fleet-projector");
    const harnesses = [{ id: h.id, dir: h.dir }];
    await projectOnce({ hangarRoot: home.t.hangarRoot, harnesses, now: Date.now() });
    const feed = await open("/api/v1/events");
    row(h.dir, mintRunId(), "running");
    await projectOnce({ hangarRoot: home.t.hangarRoot, harnesses, now: Date.now() });
    await feed.until((f) => f.some((frame) => frame.data["harness"] === h.id));
    await feed.close();
    const mine = feed.frames().filter((f) => f.data["harness"] === h.id);
    expect(events(mine)).toEqual(["run.started"]);
  });
});

describe("a stream ends its re-check, and closes when its caller loses access", () => {
  test("each of the three streams, opened and closed, leaves no check; a later access change checks nothing for it", async () => {
    const h = await home.harness("checks");
    const run = mintRunId();
    row(h.dir, run, "running");
    for (const path of [
      `/api/v1/runs/${run}/events`,
      `/api/v1/harnesses/${h.id}/events`,
      "/api/v1/events",
    ]) {
      const before = home.t.server.openStreamChecks();
      const feed = await open(path);
      expect(feed.status).toBe(200);
      expect(await settled(() => home.t.server.openStreamChecks() === before + 1)).toBe(true);
      await feed.close();
      expect([path, await settled(() => home.t.server.openStreamChecks() === before)]).toEqual([
        path,
        true,
      ]);
      // An access-record change re-checks the open streams only.
      const moved = await openAccess(home.t.hangarRoot).grant(
        { principal: home.owner },
        { member: `Gus ${path.length}`, create: true, role: "viewer", scope: "home" },
      );
      if (!moved.ok) throw new Error(moved.reason);
      home.t.server.checkSessions();
      expect(home.t.server.openStreamChecks()).toBe(before);
    }
  });

  test("a run stream that ends on its own leaves no check either", async () => {
    const h = await home.harness("checks-end");
    const run = mintRunId();
    row(h.dir, run, "succeeded");
    const before = home.t.server.openStreamChecks();
    const feed = await open(`/api/v1/runs/${run}/events`);
    await feed.until(() => false, 2000);
    expect(feed.ended()).toBe(true);
    expect(await settled(() => home.t.server.openStreamChecks() === before)).toBe(true);
  });

  test("a member who loses h.read on the harness, and keeps it on another, is closed with auth.revoked", async () => {
    const x = await home.harness("revoke-x");
    const y = await home.harness("revoke-y");
    const member = await home.member("Hal", "viewer", { scope: `harness:${x.id}` });
    const access = openAccess(home.t.hangarRoot);
    const onY = await access.grant(
      { principal: home.owner },
      { member: member.principal, role: "viewer", scope: `harness:${y.id}` },
    );
    if (!onY.ok) throw new Error(onY.reason);
    const feed = await open(`/api/v1/harnesses/${x.id}/events`, { secret: member.secret });
    expect(feed.status).toBe(200);
    // A re-check with nothing moved closes nothing.
    home.t.server.checkSessions();
    await feed.until(() => false, 200);
    expect(feed.ended()).toBe(false);
    const read = (await import("@crewhaus/access-control")).loadAccessSnapshot(home.t.hangarRoot);
    if (read.state !== "present") throw new Error("no access records");
    const grant = read.snapshot.grants.find(
      (g) => g.principal === member.principal && g.scope === `harness:${x.id}`,
    );
    const revoked = await access.revoke({ principal: home.owner }, grant?.id as string);
    if (!revoked.ok) throw new Error(revoked.reason);
    home.t.server.checkSessions();
    await feed.until((f) => f.some((frame) => frame.event === "auth.revoked"));
    expect(events(feed.frames())).toEqual(["auth.revoked"]);
    await feed.until(() => false, 1000);
    expect(feed.ended()).toBe(true);
  });

  test("a member who loses h.read is closed with auth.revoked at the next batch, and is sent nothing written after", async () => {
    const x = await home.harness("batch-x");
    const member = await home.member("Bea", "viewer", { scope: `harness:${x.id}` });
    const feed = await open(`/api/v1/harnesses/${x.id}/events`, { secret: member.secret });
    expect(feed.status).toBe(200);
    expect(await settled(() => home.t.server.openStreamChecks() > 0)).toBe(true);
    const access = openAccess(home.t.hangarRoot);
    const read = (await import("@crewhaus/access-control")).loadAccessSnapshot(home.t.hangarRoot);
    if (read.state !== "present") throw new Error("no access records");
    const grant = read.snapshot.grants.find(
      (g) => g.principal === member.principal && g.scope === `harness:${x.id}`,
    );
    // Revoked through the library alone: no request reaches Home and no periodic check runs
    // before the stream's own next batch decides.
    const revoked = await access.revoke({ principal: home.owner }, grant?.id as string);
    if (!revoked.ok) throw new Error(revoked.reason);
    const run = mintRunId();
    row(x.dir, run, "queued");
    expect(await feed.until((f) => f.some((frame) => frame.event === "auth.revoked"))).toBe(true);
    await feed.until(() => false, 1000);
    expect(feed.ended()).toBe(true);
    expect(events(feed.frames())).toEqual(["auth.revoked"]);
    expect(JSON.stringify(feed.frames())).not.toContain(run);
  });

  test("a scoped token's run stream closes with auth.expired at the next batch past its end, and is sent nothing written after", async () => {
    let clock = Date.now();
    const own = await v1Home({
      now: () => clock,
      streamTimings: { pollMs: 10, heartbeatMs: 60_000 },
    });
    try {
      const h = await own.harness("scoped-expiry");
      const run = mintRunId();
      row(h.dir, run, "running");
      const service = await own.service("expiry-portal", [h.id], { contentRead: true });
      const pair = await makeSeal();
      const minted = await own.call("POST", "/api/v1/access/scoped-tokens", {
        body: {
          refs: [`${h.id}/run/${run}`],
          acts: ["run.events.read"],
          ttlSeconds: 300,
          seal: pair.seal,
        },
        secret: service.secret,
      });
      expect(minted.status).toBe(200);
      const token = await pair.open(minted.body["issued"], "access.scopedTokens.mint");
      const feed = await open(`/api/v1/runs/${run}/events`, { secret: token, on: own });
      expect(feed.status).toBe(200);
      expect(await feed.until((f) => f.some((frame) => frame.event === "run.started"))).toBe(true);
      clock += 600_000;
      row(h.dir, run, "succeeded");
      expect(await feed.until((f) => f.some((frame) => frame.event === "auth.expired"))).toBe(true);
      await feed.until(() => false, 1000);
      expect(feed.ended()).toBe(true);
      expect(events(feed.frames())).toEqual(["run.started", "auth.expired"]);
    } finally {
      await own.t.stop();
    }
  }, 30_000); // a Home of its own, a service token and a stream; slow on a loaded runner

  test("a session that signs out closes its open stream with auth.revoked", async () => {
    const h = await home.harness("revoke-session");
    const invite = await openAccess(home.t.hangarRoot).createInvite(
      { principal: home.owner },
      { role: "viewer", scope: `harness:${h.id}` },
    );
    if (!invite.ok) throw new Error(invite.reason);
    const member = await acceptInvite(home.t.fetchRaw, invite.result.code, "Jo");
    const feed = await open(`/api/v1/harnesses/${h.id}/events`, { secret: member.session });
    expect(feed.status).toBe(200);
    const out = await home.call("POST", "/api/v1/auth/sign-out", {
      body: {},
      secret: member.session,
    });
    expect(out.status).toBe(200);
    await feed.until((f) => f.some((frame) => frame.event === "auth.revoked"));
    expect(events(feed.frames())).toEqual(["auth.revoked"]);
    await feed.until(() => false, 1000);
    expect(feed.ended()).toBe(true);
  });

  test("a revoked token's open stream closes with auth.revoked", async () => {
    const h = await home.harness("revoke-token");
    const member = await home.member("Ivy", "viewer", { scope: `harness:${h.id}` });
    const feed = await open(`/api/v1/harnesses/${h.id}/events`, { secret: member.secret });
    expect(feed.status).toBe(200);
    const revoked = await openAccess(home.t.hangarRoot).revoke(
      { principal: home.owner },
      member.credential,
    );
    if (!revoked.ok) throw new Error(revoked.reason);
    home.t.server.checkSessions();
    await feed.until((f) => f.some((frame) => frame.event === "auth.revoked"));
    await feed.until(() => false, 1000);
    expect(feed.ended()).toBe(true);
  });
});

// ---------------------------------------------------------------------------

const traceKinds = (frames: Frame[]) =>
  frames
    .filter((f) => f.event === "run.trace")
    .map((f) => (f.data["payload"] as Record<string, unknown>)["traceKind"]);

const pauseOf = (frames: Frame[]): string => {
  const pause = frames.at(-1);
  expect(pause?.event).toBe("stream.pause");
  return (pause?.data["payload"] as Record<string, unknown>)["resumeFrom"] as string;
};

describe("a stream over a run that has ended ends wherever it resumes", () => {
  test("resumed from the terminal frame's id, a run's stream ends with nothing more", async () => {
    const h = await home.harness("ended-resume");
    const run = mintRunId();
    row(h.dir, run, "queued");
    row(h.dir, run, "succeeded");
    const first = await open(`/api/v1/runs/${run}/events`);
    await first.until(() => false, 2000);
    expect(first.ended()).toBe(true);
    const terminal = first.frames().find((f) => f.event === "run.succeeded")?.id as string;
    expect(terminal).toBeDefined();
    const again = await open(`/api/v1/runs/${run}/events`, {
      headers: { "last-event-id": terminal },
    });
    await again.until(() => false, 2000);
    expect(again.ended()).toBe(true);
    expect(again.frames()).toEqual([]);
  });

  test("resumed from an ended execution's terminal frame, it sends the trace left and ends", async () => {
    const h = await home.harness("ended-exec-resume");
    const id = `run_${"e".repeat(8)}${"0".repeat(7)}1`;
    appendRunLedger(h.dir, {
      runId: id,
      kind: "daemon",
      argv: ["crewhaus", "run"],
      startedAt: AT,
      logFile: `logs/${id}.log`,
    });
    patchRunLedger(h.dir, { runId: id, endedAt: AT, exitCode: 0 });
    traceLine(h.dir, id, { kind: "turn_end", runId: id, timestamp: AT, ingestedAt: AT });
    const first = await open(`/api/v1/runs/${id}/events`);
    await first.until(() => false, 2000);
    expect(first.ended()).toBe(true);
    const terminal = first.frames().find((f) => f.event === "run.succeeded")?.id as string;
    const again = await open(`/api/v1/runs/${id}/events`, {
      headers: { "last-event-id": terminal },
    });
    await again.until(() => false, 2000);
    expect(again.ended()).toBe(true);
    expect(events(again.frames())).toEqual(["run.trace"]);
  });

  test("an execution only the prune record names says what was removed, and ends", async () => {
    const h = await home.harness("pruned-only");
    const id = `run_${"f".repeat(8)}${"0".repeat(7)}2`;
    mkdirSync(runDir(h.dir), { recursive: true });
    writeFileSync(prunedRunsPath(h.dir), `${JSON.stringify({ v: 1, at: AT, runs: [id] })}\n`);
    const feed = await open(`/api/v1/runs/${id}/events`);
    expect(feed.status).toBe(200);
    await feed.until(() => false, 2000);
    expect(feed.ended()).toBe(true);
    expect(events(feed.frames())).toEqual(["stream.gap"]);
  });
});

describe("a run that moves to another execution", () => {
  test("the old trace's last lines are sent before the stream pauses for the new one", async () => {
    const h = await home.harness("move-drain");
    const run = mintRunId();
    const one = "run_00000000000000d1";
    const two = "run_00000000000000d2";
    row(h.dir, run, "running", { execution: one });
    traceLine(h.dir, one, { kind: "a", runId: run, timestamp: AT });
    const feed = await open(`/api/v1/runs/${run}/events`);
    await feed.until((f) => f.length >= 2);
    // The old execution's last line and the row naming the new one land together.
    traceLine(h.dir, one, { kind: "a-tail", runId: run, timestamp: AT });
    row(h.dir, run, "running", { execution: two });
    traceLine(h.dir, two, { kind: "b", runId: run, timestamp: AT });
    await feed.until(() => false, 2000);
    const resumeFrom = pauseOf(feed.frames());
    row(h.dir, run, "succeeded");
    const again = await open(`/api/v1/runs/${run}/events`, {
      headers: { "last-event-id": resumeFrom },
    });
    await again.until(() => false, 2000);
    expect(again.ended()).toBe(true);
    const all = [...feed.frames(), ...again.frames()];
    expect(traceKinds(all)).toEqual(["a", "a-tail", "b"]);
    expect(states(all)).toEqual(["running", "running", "succeeded"]);
    expect(events(all)).not.toContain("stream.gap");
    everyFrameParses(all.filter((f) => f.event !== "stream.pause"));
  });

  test("a client away while the run moved reads the old trace past its cursor, then the new one", async () => {
    const h = await home.harness("move-away");
    const run = mintRunId();
    const one = "run_00000000000000e1";
    const two = "run_00000000000000e2";
    row(h.dir, run, "running", { execution: one });
    traceLine(h.dir, one, { kind: "a1", runId: run, timestamp: AT });
    const first = await open(`/api/v1/runs/${run}/events`);
    await first.until((f) => f.length >= 2);
    await first.close();
    const last = first.frames().at(-1)?.id as string;
    // While it is away: one more line of the old trace, a park, and a resume elsewhere.
    traceLine(h.dir, one, { kind: "a2-missed", runId: run, timestamp: AT });
    row(h.dir, run, "waiting-for-approval");
    row(h.dir, run, "running", { execution: two });
    traceLine(h.dir, two, { kind: "b1", runId: run, timestamp: AT });
    row(h.dir, run, "succeeded");
    const back = await open(`/api/v1/runs/${run}/events`, { headers: { "last-event-id": last } });
    await back.until(() => false, 2000);
    const resumeFrom = pauseOf(back.frames());
    const again = await open(`/api/v1/runs/${run}/events`, {
      headers: { "last-event-id": resumeFrom },
    });
    await again.until(() => false, 2000);
    expect(again.ended()).toBe(true);
    const after = [...back.frames(), ...again.frames()];
    expect(traceKinds(after)).toEqual(["a2-missed", "b1"]);
    expect(states(after)).toEqual(["waiting-for-approval", "running", "succeeded"]);
    expect(events(after)).not.toContain("stream.gap");
  });
});

describe("a run that moves away from a trace that cannot be read", () => {
  test("says so once and pauses for the new execution, without waiting on it", async () => {
    const h = await home.harness("move-unreadable");
    const run = mintRunId();
    const one = "run_00000000000000d3";
    const two = "run_00000000000000d4";
    row(h.dir, run, "running", { execution: one });
    // A directory where the old trace file would be: it can never be opened.
    mkdirSync(runEventsPath(h.dir, one), { recursive: true });
    row(h.dir, run, "running", { execution: two });
    traceLine(h.dir, two, { kind: "b", runId: run, timestamp: AT });
    // A fresh open reads the newest execution: resume from the first row's frame instead.
    const first = await open(`/api/v1/runs/${run}/events`, {});
    await first.until((f) => f.length >= 1);
    await first.close();
    const sealer = await sealerOf(runStreamAad(h.id, run));
    const cursor = sealer.open(String(first.frames()[0]?.id));
    if (cursor === undefined) throw new Error("no vector cursor");
    const rowsOnly = sealer.seal({ rows: cursor.rows ?? [] });
    const back = await open(`/api/v1/runs/${run}/events`, {
      headers: { "last-event-id": rowsOnly },
    });
    expect(await back.until((f) => f.at(-1)?.event === "stream.pause", 2000)).toBe(true);
    const gaps = back.frames().filter((f) => f.event === "stream.gap");
    expect(gaps).toHaveLength(1);
    expect(states(back.frames())).toEqual(["running"]);
  });
});

describe("an execution's prune record is read contained and bounded", () => {
  test("a linked prune record names no execution: its stream answers run_unknown", async () => {
    const h = await home.harness("prune-link");
    const id = "run_00000000000000f3";
    const outside = join(home.t.harnessesRoot, "prune-link-elsewhere.jsonl");
    writeFileSync(outside, `${JSON.stringify({ v: 1, at: AT, runs: [id] })}\n`);
    mkdirSync(runDir(h.dir), { recursive: true });
    symlinkSync(outside, prunedRunsPath(h.dir));
    const res = await home.call("GET", `/api/v1/runs/${id}/events?harness=${h.id}`);
    expect([res.status, (res.body["error"] as Record<string, unknown>)?.["reason"]]).toEqual([
      404,
      "run_unknown",
    ]);
  });

  test("a prune older than the lines read names no execution", async () => {
    const h = await home.harness("prune-long");
    const id = "run_00000000000000f4";
    mkdirSync(runDir(h.dir), { recursive: true });
    const filler = `${JSON.stringify({ v: 1, at: AT, runs: [] })}\n`.repeat(1001);
    writeFileSync(
      prunedRunsPath(h.dir),
      `${JSON.stringify({ v: 1, at: AT, runs: [id] })}\n${filler}`,
    );
    const res = await home.call("GET", `/api/v1/runs/${id}/events`);
    expect([res.status, (res.body["error"] as Record<string, unknown>)?.["reason"]]).toEqual([
      404,
      "run_unknown",
    ]);
  });
});

describe("a {run} operation other than the stream is answered from canonical runs only", () => {
  test("a run ledger row named like another harness's execution reaches no one through it", async () => {
    const a = await home.harness("planted-a");
    const b = await home.harness("planted-b");
    const exec = "run_00000000deadbe01";
    appendRunLedger(a.dir, {
      runId: exec,
      kind: "daemon",
      argv: ["crewhaus", "run"],
      startedAt: AT,
      logFile: `logs/${exec}.log`,
    });
    row(b.dir, exec, "running", { session: "sess_00000000000000bb", execution: exec });
    const member = await home.member("Planted", "maintainer", { scope: `harness:${a.id}` });
    const ops = [
      ["GET", `/api/v1/runs/${exec}`],
      ["GET", `/api/v1/runs/${exec}/result`],
      ["POST", `/api/v1/runs/${exec}/cancel`],
      ["POST", `/api/v1/runs/${exec}/resume`],
    ] as const;
    for (const [method, path] of ops) {
      const asMember = await home.call(method, path, {
        secret: member.secret,
        ...(method === "POST" ? { body: {} } : {}),
      });
      // The member hears what it hears for any run this Home does not have.
      expect([path, asMember.status]).toEqual([path, 403]);
      expect(JSON.stringify(asMember.body)).not.toContain(b.id);
      const asOwner = await home.call(method, path, method === "POST" ? { body: {} } : {});
      expect([
        path,
        asOwner.status,
        (asOwner.body["error"] as Record<string, unknown>)?.["reason"],
      ]).toEqual([path, 404, "run_unknown"]);
    }
    // The stream itself is A's execution, decided and served on A.
    const feed = await open(`/api/v1/runs/${exec}/events`, { secret: member.secret });
    expect(feed.status).toBe(200);
    await feed.until((f) => f.length >= 1);
    await feed.close();
    expect(feed.frames()[0]?.data["harness"]).toBe(a.id);
  });
});

describe("a frame cap that lands on a run's terminal frame", () => {
  let capped: V1Home;
  beforeAll(async () => {
    capped = await v1Home({ streamTimings: { pollMs: 10, heartbeatMs: 60_000, maxFrames: 2 } });
  }, 60_000);
  afterAll(async () => {
    await capped?.t.stop();
  });

  test("pauses there, and the reconnect from it ends", async () => {
    const h = await capped.harness("cap-terminal");
    const run = mintRunId();
    row(h.dir, run, "queued");
    row(h.dir, run, "succeeded");
    const get = (path: string, headers: Record<string, string> = {}) =>
      fetch(`${capped.t.base}${path}`, { headers: { ...bearer(capped.session), ...headers } });
    const first = parse(await (await get(`/api/v1/runs/${run}/events`)).text());
    expect(events(first)).toEqual(["run.queued", "run.succeeded", "stream.pause"]);
    const resumeFrom = pauseOf(first);
    // Read whole: the body ends only when the stream does.
    const again = parse(
      await (await get(`/api/v1/runs/${run}/events`, { "last-event-id": resumeFrom })).text(),
    );
    expect(again).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")(
  "a run's session trace comes only from the harness's own sessions folder",
  () => {
    const SESS = "sess_00000000000000bb";

    /** A harness with a run whose rows name {@link SESS}, and that session's trace at `at`. */
    async function sessionRun(name: string, sessions: (dir: string) => string) {
      const h = await home.harness(name);
      const run = mintRunId();
      const folder = sessions(h.dir);
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        join(folder, `${SESS}.events.jsonl`),
        `${JSON.stringify({ kind: "turn_start", runId: run, timestamp: AT })}\n`,
      );
      row(h.dir, run, "running", { session: SESS });
      return { h, run };
    }

    async function framesOf(run: string): Promise<Frame[]> {
      const feed = await open(`/api/v1/runs/${run}/events`);
      expect(feed.status).toBe(200);
      // The run's row arrives first; the trace, or the word that it is unreadable, with it.
      await feed.until((f) => f.some((x) => x.event.startsWith("run.") && x.event !== "run.trace"));
      await feed.until(() => false, 300);
      await feed.close();
      return feed.frames();
    }

    /** Point `dir`'s sessions folder at `target`, and answer `target`. */
    function linkSessions(dir: string, target: string): string {
      const sessions = join(dir, ".crewhaus", "sessions");
      rmSync(sessions, { recursive: true, force: true });
      mkdirSync(target, { recursive: true });
      symlinkSync(target, sessions);
      return target;
    }

    test("its own folder's trace is streamed", async () => {
      const { run } = await sessionRun("session-own", (dir) => join(dir, ".crewhaus", "sessions"));
      const frames = await framesOf(run);
      expect(frames.filter((f) => f.event === "run.trace")).toHaveLength(1);
      expect(frames.some((f) => f.event === "stream.gap")).toBe(false);
    });

    for (const [label, where] of [
      [
        "a folder linked out of the harness",
        (dir: string) => join(dir, "..", "elsewhere-sessions"),
      ],
      [
        "a folder linked into a harness nested in it",
        (dir: string) => join(dir, "b", ".crewhaus", "sessions"),
      ],
    ] as const) {
      test(`${label} is never opened, and the stream says the trace is unreadable`, async () => {
        const { run } = await sessionRun(`session-${label.length}`, (dir) =>
          linkSessions(dir, where(dir)),
        );
        const frames = await framesOf(run);
        expect(frames.filter((f) => f.event === "run.trace")).toEqual([]);
        const gap = frames.find((f) => f.event === "stream.gap");
        expect(gap?.data["payload"]).toEqual({ reason: "unreadable", source: "session" });
        everyFrameParses(frames);
      });
    }
  },
);

// ---------------------------------------------------------------------------
// Event identity, views and what an envelope may carry
// ---------------------------------------------------------------------------

/** Home's stream from the start of the change log's current epoch. */
function fleetFromStart(): string {
  const state = readFleetState(home.t.hangarRoot);
  const epoch = state.state === "present" ? state.fleet.epoch : 1;
  return encodeCursor({ v: 1, kind: "fleet", epoch, seq: 0 });
}

describe("one event, one id", () => {
  test("a run.started has one eid on the run, harness and fleet streams, and after a rebuild", async () => {
    const h = await home.harness("eid-one");
    const root = home.t.hangarRoot;
    await projectOnce({ hangarRoot: root, harnesses: [h], now: Date.now() });
    const onHarness = await open(`/api/v1/harnesses/${h.id}/events`);
    const run = mintRunId();
    row(h.dir, run, "running");
    await onHarness.until((f) => f.some((x) => x.event === "run.started"));
    await onHarness.close();
    await projectOnce({ hangarRoot: root, harnesses: [h], now: Date.now() });
    const onFleet = await open(`/api/v1/events?after=${fleetFromStart()}`);
    await onFleet.until((f) => f.some((x) => x.data["run"] === run));
    await onFleet.close();
    const onRun = await open(`/api/v1/runs/${run}/events`);
    await onRun.until((f) => f.some((x) => x.event === "run.started"));
    await onRun.close();
    const eidOf = (frames: Frame[]) =>
      frames.find((f) => f.event === "run.started" && f.data["run"] === run)?.data["eid"];
    const eid = eidOf(onRun.frames());
    expect(EVENT_ID_RE.test(String(eid))).toBe(true);
    expect(eidOf(onHarness.frames())).toBe(eid);
    expect(eidOf(onFleet.frames())).toBe(eid);
    // The read models deleted and rebuilt: the same line has the same id everywhere.
    rmSync(join(root, "cache", "index"), { recursive: true, force: true });
    await projectOnce({ hangarRoot: root, harnesses: [h], now: Date.now() });
    const fromStart = (await sealerOf(harnessStreamAad(h.id))).seal({
      runs: [{ seg: 1, off: 0, tail: "" }],
    });
    const again = await open(`/api/v1/harnesses/${h.id}/events`, {
      headers: { "last-event-id": fromStart },
    });
    await again.until((f) => f.some((x) => x.event === "run.started"));
    await again.close();
    expect(eidOf(again.frames())).toBe(eid);
    // A line replaced at the same offset is another line: another id.
    const seg = join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl");
    writeFileSync(
      seg,
      `${JSON.stringify({ id: run, state: "running", at: "2026-11-15T00:00:00.000Z", trigger: { kind: "api" } })}\n`,
    );
    const replaced = await open(`/api/v1/runs/${run}/events`);
    await replaced.until((f) => f.some((x) => x.event === "run.started"));
    await replaced.close();
    expect(eidOf(replaced.frames())).not.toBe(eid);
    expect(EVENT_ID_RE.test(String(eidOf(replaced.frames())))).toBe(true);
    // An eid is 30 characters of one alphabet: the masker leaves it as it is.
    expect(maskDeep({ eid })).toEqual({ eid });
    expect(maskRawText(String(eid))).toBe(String(eid));
  });

  test("per batch, one digest per line read and one event id per frame sent", async () => {
    const h = await home.harness("eid-counts");
    const run = mintRunId();
    row(h.dir, run, "queued");
    row(h.dir, mintRunId(), "running");
    row(h.dir, run, "running");
    row(h.dir, mintRunId(), "running");
    row(h.dir, run, "succeeded");
    // The run's class is read from the saved run index, which has every line already.
    await projectOnce({ hangarRoot: home.t.hangarRoot, harnesses: [h], now: Date.now() });
    let digests = 0;
    let ids = 0;
    _setEventIdTapForTest({
      digest: () => {
        digests += 1;
      },
      eventId: () => {
        ids += 1;
      },
    });
    try {
      const feed = await open(`/api/v1/runs/${run}/events`);
      await feed.until(() => false, 1500);
      await feed.close();
      const sent = feed.frames().filter((f) => f.data["eid"] !== undefined);
      expect(sent).toHaveLength(3);
      expect(ids).toBe(3);
      expect(digests).toBe(5);
    } finally {
      _setEventIdTapForTest(undefined);
    }
  });

  test("resuming a run stream opens no key file, and no read model but the runs' own: its cursor is opened in memory", async () => {
    const h = await home.harness("eid-resume-opens");
    const run = mintRunId();
    row(h.dir, run, "running");
    await projectOnce({ hangarRoot: home.t.hangarRoot, harnesses: [h], now: Date.now() });
    const first = await open(`/api/v1/runs/${run}/events`);
    await first.until((f) => f.length >= 1);
    await first.close();
    const opened: string[] = [];
    _setIoTapForTest({ open: (given) => opened.push(given) });
    try {
      const again = await open(`/api/v1/runs/${run}/events`, {
        headers: { "last-event-id": String(first.frames()[0]?.id) },
      });
      row(h.dir, run, "succeeded");
      await again.until((f) => f.some((x) => x.event === "run.succeeded"));
      await again.close();
    } finally {
      _setIoTapForTest(undefined);
    }
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.filter((p) => /keys|stream-cursor/.test(p))).toEqual([]);
    // Whose records its class comes from is what the runs model says.
    const models = opened.filter((p) => /cache[\\/]index[\\/]hrn_/.test(p));
    expect([...new Set(models.map((p) => p.split(/[\\/]/).at(-1)))]).toEqual(["runs.json"]);
  });

  test("a frame a stream makes about itself carries no eid", async () => {
    const h = await home.harness("eid-stream-frames");
    const run = mintRunId();
    row(h.dir, run, "running");
    const viewer = await home.service("eid-viewer", [h.id]);
    const feed = await open(`/api/v1/runs/${run}/events`, { secret: viewer.secret });
    await feed.until((f) => f.length >= 2);
    await feed.close();
    const own = feed.frames().filter((f) => f.event.startsWith("stream."));
    expect(own.length).toBeGreaterThan(0);
    for (const frame of own) expect("eid" in frame.data).toBe(false);
  });
});

describe("a run stream's views", () => {
  test("a reader sees the lifecycle view: content-free trace kinds, and once, first, what it reads past", async () => {
    const h = await home.harness("views");
    const run = mintRunId();
    const execution = "run_00000000000000e1";
    row(h.dir, run, "running", { execution });
    traceLine(h.dir, execution, { kind: "tool_call_start", runId: run, timestamp: AT });
    traceLine(h.dir, execution, { kind: "judge_verdict", runId: run, timestamp: AT });
    row(h.dir, run, "succeeded", { execution });
    const viewer = await home.service("views-viewer", [h.id]);
    const feed = await open(`/api/v1/runs/${run}/events`, { secret: viewer.secret });
    await feed.until(() => false, 2000);
    const frames = feed.frames();
    expect(frames[0]?.event).toBe("stream.gap");
    expect(frames[0]?.data["payload"]).toEqual({ reason: "withheld", hidden: ["restricted"] });
    expect(frames[0]?.data["eid"]).toBeUndefined();
    expect(traceKinds(frames)).toEqual(["tool_call_start"]);
    expect(frames.filter((f) => f.event === "stream.gap")).toHaveLength(1);
    everyFrameParses(frames);
    const trace = await home.call("GET", `/api/v1/runs/${run}/events?view=trace`, {
      secret: viewer.secret,
    });
    expect([trace.status, errorReason(trace.body), needs(trace.body)]).toEqual([
      403,
      "permission",
      "h.read.content",
    ]);
    const nope = await home.call("GET", `/api/v1/runs/${run}/events?view=nope`);
    expect([nope.status, errorReason(nope.body)]).toEqual([400, "view"]);
    const full = await open(`/api/v1/runs/${run}/events`);
    await full.until(() => false, 2000);
    expect(events(full.frames())).not.toContain("stream.gap");
    expect(traceKinds(full.frames())).toEqual(["tool_call_start", "judge_verdict"]);
  });

  test("free text in a time or a kind never reaches a frame; a time is re-written as an ISO string", async () => {
    const h = await home.harness("free-text");
    const run = mintRunId();
    const execution = "run_00000000000000e2";
    row(h.dir, run, "running", { execution, failureClass: "rm -rf now" });
    traceLine(h.dir, execution, { kind: "rm -rf now", runId: run, ts: "next tuesday" });
    traceLine(h.dir, execution, { kind: "turn_start", runId: run, ts: "next tuesday" });
    traceLine(h.dir, execution, { kind: "turn_end", runId: run, ts: "2026-11-14T01:02:03Z" });
    row(h.dir, run, "failed", { execution, failureClass: "rm -rf now" });
    const feed = await open(`/api/v1/runs/${run}/events`);
    await feed.until(() => false, 2000);
    const text = JSON.stringify(feed.frames());
    expect(text).not.toContain("next tuesday");
    expect(text).not.toContain("rm -rf now");
    expect(traceKinds(feed.frames())).toEqual(["turn_start", "turn_end"]);
    const end = feed.frames().find((f) => traceKinds([f])[0] === "turn_end");
    expect(end?.data["at"]).toBe("2026-11-14T01:02:03.000Z");
  });

  test("a scoped token's frame ids are sealed: none decodes as a cursor", async () => {
    const h = await home.harness("scoped-ids");
    const run = mintRunId();
    row(h.dir, run, "running");
    row(h.dir, run, "succeeded");
    const svc = await home.service("scoped-ids-svc", [h.id], { contentRead: true });
    const pair = await makeSeal();
    const minted = await home.call("POST", "/api/v1/access/scoped-tokens", {
      body: { refs: [`${h.id}/run/${run}`], acts: ["run.events.read"], seal: pair.seal },
      secret: svc.secret,
    });
    expect(minted.status).toBe(200);
    const token = await pair.open(minted.body["issued"], "access.scopedTokens.mint");
    const feed = await open(`/api/v1/runs/${run}/events`, { secret: token });
    await feed.until(() => false, 1500);
    expect(feed.frames().length).toBeGreaterThan(0);
    for (const frame of feed.frames()) {
      expect(SEALED_CURSOR_RE.test(frame.id)).toBe(true);
      expect(decodeCursor(frame.id).ok).toBe(false);
    }
  });
});

describe("Home's stream sends envelopes only", () => {
  test("lines of an unknown type, a type holding a newline and a numeric harness send nothing", async () => {
    const h = await home.harness("fleet-planted");
    _takeFleetSkipsForTest();
    const feed = await open(`/api/v1/events?after=${fleetFromStart()}`);
    const done = await appendFleetChanges(home.t.hangarRoot, [
      { v: 1, type: "nope.made-up", at: AT, ingestedAt: AT, harness: h.id },
      { v: 1, type: "harness.paused\n", at: AT, ingestedAt: AT, harness: h.id },
      { v: 1, type: "harness.paused", at: AT, ingestedAt: AT, harness: 42 },
      { v: 1, type: "harness.resumed", at: AT, ingestedAt: AT, harness: h.id, extra: "x" },
    ]);
    if (!done.ok) throw new Error(done.reason);
    await feed.until((f) =>
      f.some((x) => x.event === "harness.resumed" && x.data["harness"] === h.id),
    );
    await feed.close();
    const mine = feed
      .frames()
      .filter((f) => f.data["harness"] === h.id || f.data["harness"] === 42);
    expect(events(mine)).toEqual(["harness.resumed"]);
    expect("extra" in (mine[0]?.data ?? {})).toBe(false);
    expect(EVENT_ID_RE.test(String(mine[0]?.data["eid"]))).toBe(true);
    expect(_takeFleetSkipsForTest()).toBe(3);
    expect(fleetEnvelopeOf({ type: "harness.paused", at: "next tuesday" })).toBeUndefined();
  });

  test("a people-marked run's state change reaches a reader without people access as the withheld gap", async () => {
    const h = await home.harness("fleet-people");
    const root = home.t.hangarRoot;
    const run = mintRunId();
    await projectOnce({ hangarRoot: root, harnesses: [h], now: Date.now() });
    row(h.dir, run, "running");
    expect(
      await recordRunSensitivity(h.dir, run, {
        peopleProjection: [`home/person/${mintId("psn")}`],
      }),
    ).toEqual({ ok: true });
    const state = readFleetState(root);
    const from = encodeCursor({
      v: 1,
      kind: "fleet",
      epoch: state.state === "present" ? state.fleet.epoch : 1,
      seq: state.state === "present" ? state.fleet.seq : 0,
    });
    await projectOnce({ hangarRoot: root, harnesses: [h], now: Date.now() });
    const feed = await open(`/api/v1/events?after=${from}`);
    await feed.until((f) => f.length >= 1);
    await feed.close();
    expect(feed.frames().some((f) => f.data["run"] === run)).toBe(false);
    expect(feed.frames()[0]?.data).toMatchObject({
      type: "stream.gap",
      payload: { reason: "withheld", hidden: ["people"] },
    });
  });
});

describe("a people mark holds a run's frames back on every stream", () => {
  const person = () => `home/person/${mintId("psn")}`;
  const withheld = (frames: Frame[]) =>
    frames.filter(
      (f) =>
        f.event === "stream.gap" &&
        (f.data["payload"] as Record<string, unknown>)?.["reason"] === "withheld",
    );

  /** A sealed harness-stream cursor at the ledger's end now, taken from a frame of another run. */
  async function harnessCursorNow(h: { id: string; dir: string }): Promise<string> {
    const feed = await open(`/api/v1/harnesses/${h.id}/events`);
    await feed.until(() => false, 100);
    const other = mintRunId();
    row(h.dir, other, "running");
    await feed.until((f) => f.some((x) => x.data["run"] === other));
    await feed.close();
    const frame = feed.frames().find((x) => x.data["run"] === other);
    if (frame === undefined) throw new Error("the harness stream sent no frame");
    return frame.id;
  }

  test("on the harness stream, a marked run's rows read after the mark arrive as the withheld gap", async () => {
    const h = await home.harness("people-harness-stream");
    const cursor = await harnessCursorNow(h);
    const run = mintRunId();
    row(h.dir, run, "running");
    expect(await recordRunSensitivity(h.dir, run, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    row(h.dir, run, "succeeded");
    const feed = await open(`/api/v1/harnesses/${h.id}/events`, {
      headers: { "last-event-id": cursor },
    });
    await feed.until((f) => withheld(f).length >= 2);
    await feed.close();
    expect(feed.frames().some((f) => f.data["run"] === run)).toBe(false);
    expect(withheld(feed.frames())).toHaveLength(2);
  });

  test("on the harness stream, a run no read model can vouch for is held back as marked", async () => {
    const h = await home.harness("people-harness-unvouched");
    row(h.dir, mintRunId(), "succeeded");
    // More lines than a read folds without a saved projection, and no projection.
    const lines = Array.from({ length: READ_CAPS.maxLines + 1 }, () =>
      JSON.stringify({ id: mintRunId(), state: "succeeded", at: AT }),
    ).join("\n");
    appendFileSync(join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl"), `${lines}\n`);
    // Another run's frame is held back too: the cursor is taken from its gap.
    const feed0 = await open(`/api/v1/harnesses/${h.id}/events`);
    await feed0.until(() => false, 100);
    row(h.dir, mintRunId(), "running");
    await feed0.until((f) => withheld(f).length >= 1);
    await feed0.close();
    expect(feed0.frames().some((f) => f.event.startsWith("run."))).toBe(false);
    const start = withheld(feed0.frames())[0]?.id;
    if (start === undefined) throw new Error("the harness stream sent no gap");
    const run = mintRunId();
    row(h.dir, run, "running");
    expect(await recordRunSensitivity(h.dir, run, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    row(h.dir, run, "succeeded");
    const feed = await open(`/api/v1/harnesses/${h.id}/events`, {
      headers: { "last-event-id": start },
    });
    await feed.until((f) => withheld(f).length >= 2);
    await feed.close();
    expect(feed.frames().some((f) => f.data["run"] === run)).toBe(false);
    expect(withheld(feed.frames())).toHaveLength(2);
  }, 20_000); // five thousand ledger lines folded per batch; slow on a loaded runner

  test("on the run stream, a mark older than the lines a run is looked up in holds back its first row", async () => {
    const h = await home.harness("people-run-stream-window");
    const run = mintRunId();
    row(h.dir, run, "running");
    expect(await recordRunSensitivity(h.dir, run, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    row(h.dir, run, "waiting-for-approval");
    const lines = Array.from({ length: RUN_LOOKUP_LINES + 1 }, () =>
      JSON.stringify({ id: mintRunId(), state: "succeeded", at: AT }),
    ).join("\n");
    appendFileSync(join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl"), `${lines}\n`);
    row(h.dir, run, "succeeded");
    const feed = await open(`/api/v1/runs/${run}/events`);
    await feed.until(() => false, 1500);
    await feed.close();
    expect(feed.frames().some((f) => f.event.startsWith("run."))).toBe(false);
    expect(withheld(feed.frames()).length).toBeGreaterThanOrEqual(3);
  }, 20_000); // a thousand ledger lines read by the stream; slow on a loaded runner

  test("a mark that lands on the run it came from holds back an open run stream's next frame", async () => {
    let clock = Date.now();
    const own = await v1Home({
      now: () => clock,
      streamTimings: { pollMs: 10, heartbeatMs: 60_000 },
    });
    try {
      const h = await own.harness("people-lineage-stream");
      const [root, loop] = [mintRunId(), mintRunId()];
      row(h.dir, root, "running");
      row(h.dir, loop, "running", { parent: root });
      const feed = await open(`/api/v1/runs/${loop}/events`, {
        secret: own.session,
        on: own,
      });
      expect(await feed.until((f) => f.some((x) => x.event === "run.started"))).toBe(true);
      expect(await recordRunSensitivity(h.dir, root, { peopleProjection: [person()] })).toEqual({
        ok: true,
      });
      clock += LIVE_MARKS_REFRESH_MS;
      row(h.dir, loop, "succeeded");
      expect(await feed.until((f) => withheld(f).length >= 1)).toBe(true);
      await feed.close();
      expect(states(feed.frames())).toEqual(["running"]);
      expect(withheld(feed.frames())).toHaveLength(1);
    } finally {
      await own.t.stop();
    }
  }, 30_000); // a Home of its own; slow on a loaded runner

  /** An open stream of an unmarked run on a Home of its own, whose clock the test moves. */
  async function openPlainRun(name: string, before?: (dir: string) => void) {
    let clock = Date.now();
    const own = await v1Home({
      now: () => clock,
      streamTimings: { pollMs: 10, heartbeatMs: 60_000 },
    });
    const h = await own.harness(name);
    const run = mintRunId();
    before?.(h.dir);
    row(h.dir, run, "queued");
    const feed = await open(`/api/v1/runs/${run}/events`, { secret: own.session, on: own });
    return {
      own,
      h,
      run,
      feed,
      later: () => {
        clock += LIVE_MARKS_REFRESH_MS;
      },
    };
  }

  test("a run stream goes on when another run's row lands while its mark is read, on a harness with no mark", async () => {
    const { own, h, run, feed, later } = await openPlainRun("people-stream-landing");
    const fold = RUNS_PROJECTION.fold;
    let landed = 0;
    const spy = spyOn(RUNS_PROJECTION, "fold").mockImplementation((...args) => {
      if (landed < 1) {
        landed += 1;
        row(h.dir, mintRunId(), "running");
      }
      return fold(...args);
    });
    try {
      expect(await feed.until((f) => states(f).includes("queued"))).toBe(true);
      landed = 0;
      later();
      row(h.dir, run, "running");
      expect(await feed.until((f) => states(f).includes("running"))).toBe(true);
      expect(landed).toBe(1);
      later();
      row(h.dir, run, "succeeded");
      expect(await feed.until((f) => states(f).includes("succeeded"))).toBe(true);
      expect(withheld(feed.frames())).toEqual([]);
    } finally {
      spy.mockRestore();
      await feed.close();
      await own.t.stop();
    }
  }, 30_000); // a Home of its own; slow on a loaded runner

  test("a run stream holds back what it is sent while the run's mark cannot be read, and goes on once it can", async () => {
    const { own, h, run, feed, later } = await openPlainRun("people-stream-unread");
    try {
      expect(await feed.until((f) => states(f).includes("queued"))).toBe(true);
      const spy = spyOn(RUNS_PROJECTION, "sources").mockImplementation(() => {
        throw new Error("not now");
      });
      try {
        later();
        row(h.dir, run, "running");
        expect(await feed.until((f) => withheld(f).length >= 1)).toBe(true);
      } finally {
        spy.mockRestore();
      }
      // The clock stands still: a class that could not be read is asked for again.
      row(h.dir, run, "succeeded");
      expect(await feed.until((f) => states(f).includes("succeeded"))).toBe(true);
      expect(states(feed.frames())).toEqual(["queued", "succeeded"]);
      expect(withheld(feed.frames())).toHaveLength(1);
    } finally {
      await feed.close();
      await own.t.stop();
    }
  }, 30_000); // a Home of its own; slow on a loaded runner

  test("a run stream opened while the run index is behind goes on once the index has caught up", async () => {
    const behind = (dir: string): void => {
      const lines = Array.from({ length: READ_CAPS.maxLines + 10 }, () =>
        JSON.stringify({ id: mintRunId(), state: "succeeded", at: AT }),
      ).join("\n");
      row(dir, mintRunId(), "queued");
      appendFileSync(join(dir, controlPaths(dir).runsDir, "000001.jsonl"), `${lines}\n`);
    };
    const { own, h, run, feed } = await openPlainRun("people-stream-behind", behind);
    try {
      row(h.dir, run, "running");
      expect(await feed.until((f) => withheld(f).length >= 1)).toBe(true);
      expect(states(feed.frames())).toEqual([]);
      const held = withheld(feed.frames()).length;
      await projectOnce({
        hangarRoot: own.t.hangarRoot,
        harnesses: [h],
        now: Date.now(),
        projections: [RUNS_PROJECTION],
      });
      // No wait for the next refresh: a class that could not be read is asked for again.
      row(h.dir, run, "waiting-for-approval");
      row(h.dir, run, "succeeded");
      expect(await feed.until((f) => states(f).includes("succeeded"))).toBe(true);
      expect(states(feed.frames())).toEqual(["waiting-for-approval", "succeeded"]);
      expect(withheld(feed.frames())).toHaveLength(held);
    } finally {
      await feed.close();
      await own.t.stop();
    }
  }, 30_000); // a Home of its own, and five thousand ledger lines folded

  test("the loop of a marked run is held back on the harness's, Home's and its execution's streams", async () => {
    const h = await home.harness("people-lineage-streams");
    const root = home.t.hangarRoot;
    const execution = "run_00000000000000ec";
    const [marked, loop, plain] = [mintRunId(), mintRunId(), mintRunId()];
    row(h.dir, marked, "running");
    expect(await recordRunSensitivity(h.dir, marked, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    await projectOnce({ hangarRoot: root, harnesses: [h], now: Date.now() });
    const cursor = await harnessCursorNow(h);
    const state = readFleetState(root);
    const from = encodeCursor({
      v: 1,
      kind: "fleet",
      epoch: state.state === "present" ? state.fleet.epoch : 1,
      seq: state.state === "present" ? state.fleet.seq : 0,
    });
    appendRunLedger(h.dir, { runId: execution, kind: "daemon", argv: ["crewhaus"], startedAt: AT });
    row(h.dir, loop, "running", { parent: marked, execution });
    row(h.dir, plain, "running", { execution });
    for (const run of [loop, plain]) {
      traceLine(h.dir, execution, { kind: "tool_call_start", runId: run, timestamp: AT });
    }
    patchRunLedger(h.dir, { runId: execution, endedAt: AT, exitCode: 0 });
    await projectOnce({ hangarRoot: root, harnesses: [h], now: Date.now() });
    for (const [name, path, headers] of [
      ["harness", `/api/v1/harnesses/${h.id}/events`, { "last-event-id": cursor }],
      ["Home", `/api/v1/events?after=${from}`, {}],
    ] as const) {
      const feed = await open(path, { headers });
      await feed.until((f) => f.some((x) => x.data["run"] === plain) && withheld(f).length >= 1);
      await feed.close();
      const about = feed.frames().map((f) => f.data["run"]);
      expect([name, about.includes(plain), about.includes(loop)]).toEqual([name, true, false]);
      expect([name, withheld(feed.frames()).length]).toEqual([name, 1]);
    }
    const byExecution = await open(`/api/v1/runs/${execution}/events`);
    await byExecution.until(() => false, 2000);
    await byExecution.close();
    const traced = byExecution.frames().filter((f) => f.event === "run.trace");
    expect(traced.map((f) => f.data["sensitivity"])).toEqual(["internal"]);
    // The execution's own two lines, and the loop's trace line.
    expect(withheld(byExecution.frames())).toHaveLength(3);
  }, 20_000); // four streams read

  test("a marked run's execution stream holds back the frames its run stream holds back", async () => {
    const h = await home.harness("people-execution");
    const execution = "run_00000000000000e7";
    const run = mintRunId();
    row(h.dir, run, "running", { execution });
    expect(await recordRunSensitivity(h.dir, run, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    appendRunLedger(h.dir, { runId: execution, kind: "daemon", argv: ["crewhaus"], startedAt: AT });
    patchRunLedger(h.dir, { runId: execution, endedAt: AT, exitCode: 0 });
    traceLine(h.dir, execution, {
      kind: "turn_end",
      runId: execution,
      timestamp: AT,
      ingestedAt: AT,
    });
    row(h.dir, run, "succeeded");
    const byExecution = await open(`/api/v1/runs/${execution}/events`);
    await byExecution.until((f) => withheld(f).length >= 3);
    await byExecution.close();
    expect(events(byExecution.frames())).toEqual(["stream.gap", "stream.gap", "stream.gap"]);
    expect(withheld(byExecution.frames())).toHaveLength(3);
    const byRun = await open(`/api/v1/runs/${run}/events`);
    await byRun.until((f) => withheld(f).length >= 3);
    await byRun.close();
    expect(byRun.frames().some((f) => f.event !== "stream.gap")).toBe(false);
  });

  test("a trace line on a shared execution carries its own run's mark, in either order", async () => {
    for (const order of ["marked-first", "marked-last"] as const) {
      const h = await home.harness(`people-shared-${order}`);
      const execution = order === "marked-first" ? "run_00000000000000e8" : "run_00000000000000e9";
      const [marked, plain] = [mintRunId(), mintRunId()];
      appendRunLedger(h.dir, {
        runId: execution,
        kind: "daemon",
        argv: ["crewhaus"],
        startedAt: AT,
      });
      const name = async (run: string) => {
        row(h.dir, run, "running", { execution });
        if (run === marked) {
          expect(await recordRunSensitivity(h.dir, run, { peopleProjection: [person()] })).toEqual({
            ok: true,
          });
        }
        traceLine(h.dir, execution, { kind: "tool_call_start", runId: run, timestamp: AT });
      };
      for (const run of order === "marked-first" ? [marked, plain] : [plain, marked]) {
        await name(run);
      }
      patchRunLedger(h.dir, { runId: execution, endedAt: AT, exitCode: 0 });
      const byExecution = await open(`/api/v1/runs/${execution}/events`);
      await byExecution.until(() => false, 2000);
      await byExecution.close();
      const traced = byExecution.frames().filter((f) => f.event === "run.trace");
      expect([order, traced.map((f) => f.data["sensitivity"])]).toEqual([order, ["internal"]]);
      // The execution's own lines, and the marked run's trace line, are the withheld gap.
      expect([order, withheld(byExecution.frames()).length]).toEqual([order, 3]);
      // The unmarked run's line is the same event on its own run's stream.
      const byPlain = await open(`/api/v1/runs/${plain}/events`);
      await byPlain.until((f) => f.some((x) => x.event === "run.trace"));
      await byPlain.close();
      const own = byPlain.frames().find((f) => f.event === "run.trace");
      expect(EVENT_ID_RE.test(String(own?.data["eid"]))).toBe(true);
      expect([order, traced[0]?.data["eid"]]).toEqual([order, own?.data["eid"]]);
      // The marked run's line is withheld on its own run's stream too.
      const byMarked = await open(`/api/v1/runs/${marked}/events`);
      await byMarked.until(() => false, 1000);
      await byMarked.close();
      expect(byMarked.frames().some((f) => f.event === "run.trace")).toBe(false);
    }
  }, 20_000); // six streams read to their end

  test("a trace line naming a run with no rows of its execution carries the execution's mark", async () => {
    const h = await home.harness("people-shared-subagent");
    const execution = "run_00000000000000ea";
    const [marked, plain, subAgent] = [mintRunId(), mintRunId(), mintRunId()];
    appendRunLedger(h.dir, { runId: execution, kind: "daemon", argv: ["crewhaus"], startedAt: AT });
    row(h.dir, marked, "running", { execution });
    row(h.dir, plain, "running", { execution });
    expect(await recordRunSensitivity(h.dir, marked, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    // A sub-agent's tool call on its own bus: a fresh run id, with no rows.
    traceLine(h.dir, execution, { kind: "tool_call_start", runId: subAgent, timestamp: AT });
    traceLine(h.dir, execution, { kind: "tool_call_start", runId: plain, timestamp: AT });
    patchRunLedger(h.dir, { runId: execution, endedAt: AT, exitCode: 0 });
    const byExecution = await open(`/api/v1/runs/${execution}/events`);
    await byExecution.until(() => false, 2000);
    await byExecution.close();
    const traced = byExecution.frames().filter((f) => f.event === "run.trace");
    expect(traced.map((f) => f.data["sensitivity"])).toEqual(["internal"]);
    // The execution's own lines and the sub-agent's line are the withheld gap.
    expect(withheld(byExecution.frames()).length).toBe(3);
  }, 20_000); // two streams read to their end

  test("past twenty thousand runs, a new unmarked run is served as internal everywhere", async () => {
    const h = await home.harness("people-vouched-past-cap");
    const t0 = Date.parse("2026-11-01T00:00:00.000Z");
    row(h.dir, mintRunId({ now: t0 }), "succeeded");
    const lines = Array.from({ length: RUN_MODEL_MAX + 1 }, () =>
      JSON.stringify({ id: mintRunId({ now: t0 + 1000 }), state: "succeeded", at: AT }),
    ).join("\n");
    appendFileSync(join(h.dir, controlPaths(h.dir).runsDir, "000001.jsonl"), `${lines}\n`);
    // The saved projection is what vouches here: a read past it folds only what is new.
    await projectOnce({
      hangarRoot: home.t.hangarRoot,
      harnesses: [h],
      now: Date.now(),
      projections: [RUNS_PROJECTION],
      caps: { maxLines: 50_000, maxBytes: 64 * 1024 * 1024 },
    });
    const feed = await open(`/api/v1/harnesses/${h.id}/events`);
    await feed.until(() => false, 100);
    const run = mintRunId({ now: t0 + 2000 });
    row(h.dir, run, "running", { session: "sess_00000000000000f1" });
    expect(
      await feed.until((f) => f.some((x) => x.event === "run.started" && x.data["run"] === run)),
    ).toBe(true);
    await feed.close();
    row(h.dir, run, "succeeded");
    const result = await home.call("GET", `/api/v1/runs/${run}/result?harness=${h.id}`);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      sensitivity: "internal",
      outputRef: `${h.id}/session/sess_00000000000000f1`,
    });
    const inspected = await home.call("GET", `/api/v1/runs/${run}/inspect?harness=${h.id}`);
    expect(inspected.status).toBe(200);
  }, 90_000); // twenty thousand ledger lines folded

  test("on Home's stream, a mark written after the run ended still holds back its logged frames", async () => {
    const h = await home.harness("people-fleet-late");
    const root = home.t.hangarRoot;
    const run = mintRunId();
    await projectOnce({ hangarRoot: root, harnesses: [h], now: Date.now() });
    const state = readFleetState(root);
    const from = encodeCursor({
      v: 1,
      kind: "fleet",
      epoch: state.state === "present" ? state.fleet.epoch : 1,
      seq: state.state === "present" ? state.fleet.seq : 0,
    });
    row(h.dir, run, "running");
    await projectOnce({ hangarRoot: root, harnesses: [h], now: Date.now() });
    row(h.dir, run, "succeeded");
    await projectOnce({ hangarRoot: root, harnesses: [h], now: Date.now() });
    // Logged before the mark, as internal.
    expect(await recordRunSensitivity(h.dir, run, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    await projectOnce({ hangarRoot: root, harnesses: [h], now: Date.now() });
    const feed = await open(`/api/v1/events?after=${from}`);
    await feed.until((f) => withheld(f).length >= 2);
    await feed.close();
    expect(feed.frames().some((f) => f.data["run"] === run)).toBe(false);
    expect(withheld(feed.frames()).length).toBeGreaterThanOrEqual(2);
  });
});

function errorReason(body: Record<string, unknown>): unknown {
  return (body["error"] as Record<string, unknown> | undefined)?.["reason"];
}

function needs(body: Record<string, unknown>): unknown {
  return (body["error"] as Record<string, unknown> | undefined)?.["needs"];
}
