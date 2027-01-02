/**
 * The M2 process layer, driven through the HTTP surface with a fake
 * `ProcessOps` + fake clock. Nothing here spawns a real daemon: the
 * supervisor's own suite already proves signals, OS start times, and
 * fd-redirected stdout against real fixture scripts, and a manager suite
 * that re-proved them would be the slowest, flakiest thing in the repo.
 *
 * What this file is for is the WIRING the supervisor cannot test for us:
 * that the gate's refusal reaches the client typed, that the daemon's boot
 * announcement becomes a recorded control port, that a drain marks the
 * imminent exit-0 as an operator stop, and that the live SSE feed carries
 * what the console renders.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import {
  acquireMutatingLease,
  append,
  appendTouchedRow,
  controlPaths,
  runsLedger,
} from "@crewhaus/control-records";
import { type HangarHarnessEntry, openHangarRegistry } from "@crewhaus/harness-registry";
import {
  type JobRecord,
  buildDigest,
  createProcessOps,
  runLogPath,
} from "@crewhaus/harness-supervisor";
import { PEOPLE_KEY_ENV, RESERVED_ENV_NAMES } from "@crewhaus/harness-supervisor/job-kinds";
import { v1Home } from "./__test__/v1-home";
import { makeFixtureHarness } from "./fixture";
import {
  JobArgumentError,
  LEASE_REF_ENV,
  type ProcessLayer,
  createProcessLayer,
  defaultJobRunner,
  jobArgv,
  leaseRefusal,
} from "./process";
import { DEV_JOB_KIND, MCP_JOB_KIND } from "./runtime-ops";
import {
  type TestServer,
  bootTestServer,
  createTestClock,
  createTestProcessOps,
  startStubControlPlane,
} from "./testkit";

const NOW = Date.parse("2026-08-03T00:00:00.000Z");

/** Never a realistic-shaped literal in a fixture: built from parts. */
const STUB_TOKEN = ["c0ntrol", "test", "bearer", "0123456789abcdef"].join("-");

async function register(t: TestServer, dir: string): Promise<string> {
  const res = await t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) });
  return (res.body["entry"] as { id: string }).id;
}

function daemonHarness(t: TestServer, name: string): string {
  return makeFixtureHarness(join(t.harnessesRoot, name), {
    specName: name,
    target: "channel",
    controlToken: STUB_TOKEN,
    bundle: { entry: "daemon.ts" },
  });
}

/**
 * THE OTHER HEAD: a second process layer over the same fake OS, the same
 * fake clock, and the same registry file — which is exactly what a terminal
 * `crewhaus daemon start` (or a launchd unit) is to a console that is
 * already running. Its daemon is a real, live, runfile-holding process that
 * the server's own layer has never seen.
 */
function terminalManager(t: TestServer): ProcessLayer {
  return createProcessLayer({
    registry: openHangarRegistry({
      root: t.registryRoot,
      env: { CREWHAUS_WATCHME_ROOT: join(t.workspace, "watchme") },
      now: () => NOW,
      onWarn: () => {},
    }),
    env: { CREWHAUS_WATCHME_ROOT: join(t.workspace, "watchme") },
    now: () => NOW,
    onWarn: () => {},
    hangarRoot: t.hangarRoot,
    managerVersion: "terminal",
    ...(t.ops !== undefined ? { ops: t.ops } : {}),
    ...(t.clock !== undefined ? { clock: t.clock } : {}),
    noPreflight: true,
    runJob: () => new Promise<{ exitCode?: number }>(() => {}),
  });
}

/** The registry row the terminal manager supervises, read from the same
 *  `harnesses.json` the server just wrote. */
function entryFor(t: TestServer, id: string): HangarHarnessEntry {
  const reg = openHangarRegistry({
    root: t.registryRoot,
    env: { CREWHAUS_WATCHME_ROOT: join(t.workspace, "watchme") },
    now: () => NOW,
    onWarn: () => {},
  });
  const entry = reg.get(id);
  if (entry === undefined) throw new Error(`no registry entry for ${id}`);
  return entry;
}

/** Start a daemon the way the OTHER head does, then let that manager go:
 *  `close()` releases its timers and subscriptions and deliberately leaves
 *  the child alone — a detached daemon outliving the process that spawned it
 *  is the whole point of the runfile. */
async function startFromTerminal(t: TestServer, id: string): Promise<number> {
  const terminal = terminalManager(t);
  try {
    const started = await terminal.get(entryFor(t, id)).supervisor.start();
    expect(started).toMatchObject({ ok: true });
    return t.ops?.last()?.pid as number;
  } finally {
    terminal.close();
  }
}

/** The daemon states its kernel-assigned control port on stdout — the only
 *  place it is ever stated — and the pump hands the manager that line. */
function announceControlPort(t: TestServer, port: number): void {
  t.ops
    ?.last()
    ?.writeLog(
      `[control] crewhaus.control.v1 listening on http://127.0.0.1:${port} (token: .crewhaus/run/control-token)\n`,
    );
  t.clock?.advance(300); // one pump tick
}

/**
 * Settle a request that is waiting on the FAKE clock. An adopted run's exit
 * is noticed on a pump tick — this manager never held its exit promise — so
 * a stop of an adopted daemon needs time to move before it can answer.
 */
async function settleWithClock<T>(t: TestServer, pending: Promise<T>): Promise<T> {
  let settled = false;
  const done = pending.finally(() => {
    settled = true;
  });
  for (let i = 0; i < 200 && !settled; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    t.clock?.advance(300);
  }
  return done;
}

type RunFeed = {
  /** Everything received so far. */
  text(): string;
  /** Read until the predicate holds (or the stream ends). */
  until(predicate: (text: string) => boolean): Promise<void>;
  close(): Promise<void>;
};

/** Open a run's SSE feed and read it incrementally. */
async function openRunFeed(t: TestServer, id: string, runId: string): Promise<RunFeed> {
  const res = await t.fetchRaw(`/api/h/${id}/runs/${runId}/events`, {
    headers: { authorization: `Bearer ${t.token}` },
  });
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let seen = "";
  return {
    text: () => seen,
    until: async (predicate) => {
      while (!predicate(seen)) {
        const { value, done } = await reader.read();
        if (done) return;
        seen += decoder.decode(value, { stream: true });
      }
    },
    close: () => reader.cancel(),
  };
}

describe("process control", () => {
  test("start writes a runfile, stop clears it, and the ledger records both", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = daemonHarness(t, "proc-lifecycle");
      const id = await register(t, dir);

      const started = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      expect(started.status).toBe(200);
      const runId = started.body["runId"] as string;
      expect(runId).toMatch(/^run_[0-9a-f]{16}$/);
      // The runfile IS the singleton lock — a daemon start must write one.
      const runfile = JSON.parse(
        readFileSync(join(dir, ".crewhaus", "run", "daemon.json"), "utf8"),
      );
      expect(runfile.runId).toBe(runId);

      // A second start is refused by the lock, not turned into a second child.
      const again = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      expect(again.status).toBe(409);
      expect(again.body["reason"]).toBe("already-running");
      expect(t.ops?.children.length).toBe(1);

      const stopped = await t.api(`/api/h/${id}/proc/stop`, { method: "POST", body: "{}" });
      expect(stopped.body["stopped"]).toBe(true);
      expect(t.ops?.last()?.signals).toEqual(["SIGTERM"]);

      const runs = await t.api(`/api/h/${id}/runs`);
      const rows = runs.body["runs"] as Array<{ runId: string; endedAt?: string }>;
      expect(rows[0]?.runId).toBe(runId);
      expect(typeof rows[0]?.endedAt).toBe("string");
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("the daemon's control-plane announcement becomes a recorded control port", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = daemonHarness(t, "proc-controlport");
      const id = await register(t, dir);
      await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });

      // The manager stamps CREWHAUS_CONTROL_PORT=0, so the KERNEL picks the
      // port and this stdout line is the only place it is ever stated.
      expect(t.ops?.last()?.request.env["CREWHAUS_CONTROL_PORT"]).toBe("0");
      // …and the token is never in argv, where every process could read it.
      expect(t.ops?.last()?.request.argv.join(" ")).not.toContain("CONTROL_TOKEN");
      expect(t.ops?.last()?.request.env["CREWHAUS_CONTROL_TOKEN"]).toBeUndefined();

      t.ops
        ?.last()
        ?.writeLog(
          "[control] crewhaus.control.v1 listening on http://127.0.0.1:41234 (token: .crewhaus/run/control-token)\n",
        );
      t.clock?.advance(300); // one pump tick

      const proc = await t.api(`/api/h/${id}/proc`);
      expect((proc.body["control"] as { port: number }).port).toBe(41234);
      // Recorded in the runfile too, so a manager restart adopts wake/drain
      // instead of silently losing them.
      const runfile = JSON.parse(
        readFileSync(join(dir, ".crewhaus", "run", "daemon.json"), "utf8"),
      );
      expect(runfile.controlPort).toBe(41234);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a failure that names a touched run is left out, also where what was printed may be read", async () => {
    const t = bootTestServer({ now: () => NOW });
    const CANARY = ["CANARY", "NOTE", "7731"].join("-");
    try {
      const dir = daemonHarness(t, "proc-failure-elsewhere");
      const id = await register(t, dir);
      const started = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      const execution = started.body["runId"] as string;
      const at = new Date(NOW).toISOString();
      const trigger = { kind: "api" };
      const ledger = runsLedger(dir);
      const [plain, touched] = [mintRunId(), mintRunId()];
      const session = "sess_00000000000009a1";
      const rows = [
        { id: plain, state: "running", at, trigger, session: "sess_00000000000009b2", execution },
        { id: touched, state: "running", at, trigger, session, execution: mintRunId() },
      ];
      for (const row of rows) expect(append(ledger, row).ok).toBe(true);
      const use = { at, session, run: touched, grant: mintId("pgr"), rev: 1, slot: "asker" };
      const written = { ...use, purpose: "work", domains: [], claims: 0 };
      expect(
        await appendTouchedRow(dir, written, { sessionRoot: join(dir, ".crewhaus", "sessions") }),
      ).toBe(true);
      const failed = { kind: "run_failed", runId: touched, detail: CANARY };
      t.ops?.last()?.writeLog(`it stopped\n${JSON.stringify(failed)}\n`);
      t.ops?.last()?.exit(1, null);
      await new Promise<void>((resolve) => setTimeout(resolve, 0)); // the exit handler
      const { forensics } = (await t.api(`/api/h/${id}/proc`)).body as {
        forensics: Record<string, unknown>;
      };
      expect(JSON.stringify(forensics)).toContain("it stopped");
      expect(forensics["lastRunFailed"]).toBeUndefined();
      expect(forensics["hidden"]).toEqual(["people"]);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("what a failed run printed goes with its conversation, in the process view and its feed", async () => {
    const t = bootTestServer({ now: () => NOW });
    const CANARY = ["CANARY", "NOTE", "9918"].join("-");
    const TOKEN = ["ghp", "Ab1".repeat(12)].join("_");
    try {
      const seen: unknown[] = [];
      for (const touched of ["no", "yes", "late"] as const) {
        const dir = daemonHarness(t, `proc-forensics-${touched}`);
        const id = await register(t, dir);
        const started = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
        const execution = started.body["runId"] as string;
        const run = mintRunId();
        const at = new Date(NOW).toISOString();
        const session = "sess_00000000000009a1";
        const trigger = { kind: "api" };
        const row = { id: run, state: "running", at, trigger, session, execution };
        expect(append(runsLedger(dir), row).ok).toBe(true);
        const use = async (): Promise<void> => {
          const used = { at, session, run, grant: mintId("pgr"), rev: 1, slot: "asker" };
          const written = { ...used, purpose: "work", domains: [], claims: 0 };
          expect(
            await appendTouchedRow(dir, written, {
              sessionRoot: join(dir, ".crewhaus", "sessions"),
            }),
          ).toBe(true);
        };
        if (touched === "yes") await use();
        const failed = { kind: "run_failed", runId: run, detail: `${CANARY} ${TOKEN}` };
        t.ops?.last()?.writeLog(`${CANARY} in the prose, ${TOKEN}\n${JSON.stringify(failed)}\n`);
        t.ops?.last()?.exit(1, null);
        await new Promise<void>((resolve) => setTimeout(resolve, 0)); // the exit handler
        const { forensics } = (await t.api(`/api/h/${id}/proc`)).body as {
          forensics: Record<string, unknown>;
        };
        expect([forensics["runId"], forensics["exitCode"]]).toEqual([execution, 1]);
        // The run that follows it: its feed's state frames carry what was kept of the one before.
        const next = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
        const feed = await openRunFeed(t, id, next.body["runId"] as string);
        await feed.until((text) => text.includes("event: replay"));
        const before = feed.text().length;
        // A feed that is open goes by the records as they are when it sends.
        if (touched === "late") await use();
        await t.api(`/api/h/${id}/proc/drain`, { method: "POST", body: "{}" });
        await feed.until((text) => text.includes("event: done"));
        const sent = feed.text().slice(before);
        expect(sent).toContain('"forensics":{');
        // Nobody is shown a credential's text, in the view or in the feed.
        expect([JSON.stringify(forensics), feed.text()].filter((t) => t.includes(TOKEN))).toEqual(
          [],
        );
        seen.push([
          JSON.stringify(forensics).includes(CANARY),
          sent.includes(CANARY),
          forensics["hidden"],
        ]);
      }
      expect(seen).toEqual([
        [true, true, undefined],
        [false, false, ["people"]],
        [true, false, undefined],
      ]);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("what a failed run printed, and how it failed, are shown with content access", async () => {
    const home = await v1Home();
    const PRINTED = ["Hh7Jj8", "Kk9Mm1", "Nn2Pp3"].join("");
    try {
      const { t } = home;
      const dir = daemonHarness(t, "proc-content");
      const id = await register(t, dir);
      const blind = await home.service("blind", [id], { permissions: ["h.read"] });
      const reader = await home.service("reader", [id], {
        permissions: ["h.read"],
        contentRead: true,
      });
      const proc = async (secret?: string) => {
        const res = await home.call(
          "GET",
          `/api/h/${id}/proc`,
          secret === undefined ? {} : { secret },
        );
        expect(res.status).toBe(200);
        return res.body;
      };
      const started = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      const runId = started.body["runId"] as string;
      const failed = { kind: "run_failed", runId, detail: `${PRINTED} event` };
      t.ops?.last()?.writeLog(`${PRINTED} prose\n${JSON.stringify(failed)}\n`);
      t.ops?.last()?.exit(1, null);
      await new Promise<void>((resolve) => setTimeout(resolve, 0)); // the exit handler
      for (const secret of [undefined, reader.secret]) {
        const text = JSON.stringify((await proc(secret))["forensics"]);
        for (const part of ["prose", "event"]) expect(text).toContain(`${PRINTED} ${part}`);
        expect(text).not.toContain('"hidden"');
      }
      const body = await proc(blind.secret);
      expect(body["forensics"]).toEqual({ runId, exitCode: 1, tail: [], hidden: ["content"] });
      expect(JSON.stringify(body)).not.toContain(PRINTED);
      const { state } = await proc();
      expect([typeof state, body["state"]]).toEqual(["string", state]);
    } finally {
      await home.t.stop();
    }
  }, 20_000);

  test("which conversation a daemon runs goes with it, in the process view and its feed", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const seen: unknown[] = [];
      for (const touched of [false, true]) {
        const dir = daemonHarness(t, `proc-session-${touched}`);
        const id = await register(t, dir);
        const started = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
        const execution = started.body["runId"] as string;
        const [run, session] = [mintRunId(), "sess_00000000000009a2"];
        const at = new Date(NOW).toISOString();
        const row = { id: run, state: "running", at, trigger: { kind: "api" }, session, execution };
        expect(append(runsLedger(dir), row).ok).toBe(true);
        if (touched) {
          const used = { at, session, run, grant: mintId("pgr"), rev: 1, slot: "asker" };
          const written = { ...used, purpose: "work", domains: [], claims: 0 };
          expect(
            await appendTouchedRow(dir, written, {
              sessionRoot: join(dir, ".crewhaus", "sessions"),
            }),
          ).toBe(true);
        }
        const line = { kind: "turn_end", runId: run, sessionId: session };
        t.ops?.last()?.writeLog(`${JSON.stringify(line)}\n`);
        t.clock?.advance(300); // one pump tick
        const { body: view } = await t.api(`/api/h/${id}/proc`);
        expect([view["state"], view["runId"]]).toEqual(["running", execution]);
        const feed = await openRunFeed(t, id, execution);
        await feed.until((text) => text.includes("event: replay"));
        await t.api(`/api/h/${id}/proc/drain`, { method: "POST", body: "{}" });
        await feed.until((text) => text.includes("event: done"));
        const states = feed
          .text()
          .split("\n\n")
          .filter((each) => each.includes("event: state"));
        expect(states.length).toBeGreaterThan(0);
        seen.push([
          view["sessionId"],
          JSON.stringify(view).includes(session),
          states.some((each) => each.includes(session)),
          feed.text().includes(session),
        ]);
      }
      expect(seen).toEqual([
        ["sess_00000000000009a2", true, true, true],
        [null, false, false, false],
      ]);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a drain with no control plane degrades to the signal path and says so", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = daemonHarness(t, "proc-drain");
      const id = await register(t, dir);
      await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });

      const drained = await t.api(`/api/h/${id}/proc/drain`, { method: "POST", body: "{}" });
      expect(drained.body["stopped"]).toBe(true);
      // Honest: control.v1 was unreachable, so this was SIGTERM, not a drain.
      expect(drained.body["viaSignal"]).toBe(true);
      expect(t.ops?.last()?.signals).toEqual(["SIGTERM"]);
      const proc = await t.api(`/api/h/${id}/proc`);
      expect(proc.body["state"]).toBe("stopped");
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("the live SSE feed carries state/output frames and always terminates with done", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = daemonHarness(t, "proc-sse");
      const id = await register(t, dir);
      const started = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      const runId = started.body["runId"] as string;

      const res = await t.fetchRaw(`/api/h/${id}/runs/${runId}/events`, {
        headers: { authorization: `Bearer ${t.token}` },
      });
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let seen = "";
      const pump = async (until: (s: string) => boolean): Promise<void> => {
        while (!until(seen)) {
          const { value, done } = await reader.read();
          if (done) return;
          seen += decoder.decode(value, { stream: true });
        }
      };
      await pump((s) => s.includes("event: replay"));

      t.ops?.last()?.writeLog("hello from the daemon\n");
      t.clock?.advance(300);
      await pump((s) => s.includes("event: output"));
      expect(seen).toContain("hello from the daemon");

      // The exit closes the stream with a terminal frame — that is what lets
      // a client tell "finished" from "the connection dropped".
      t.ops?.last()?.exit(0, null);
      await pump((s) => s.includes("event: done"));
      expect(seen).toContain("event: exit");
      expect(seen).toContain("event: done");
      await reader.cancel();
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a preflight refusal answers 409 with the acknowledgeable/unforceable split", async () => {
    // A Slack channel bot with no credentials: the compiled daemon's own
    // boot gate exits 2 on exactly this set, so "start anyway" must NOT be
    // offered for it.
    const t = bootTestServer({ now: () => NOW, preflight: true, env: {} });
    try {
      const dir = makeFixtureHarness(join(t.harnessesRoot, "proc-preflight"), {
        specName: "proc-preflight",
        target: "channel",
        // A spec that COMPILES — otherwise the refusal would be a spec lint,
        // not the channel-secret boot gate this test is about.
        noSpec: true,
        bundle: { entry: "daemon.ts" },
      });
      writeFileSync(
        join(dir, "crewhaus.yaml"),
        [
          "name: proc-preflight",
          "target: channel",
          "agent:",
          "  model: anthropic/claude-sonnet-4",
          "  instructions: |",
          "    You are a fixture.",
          "routing:",
          "  sessionKey: channel",
          "channels:",
          "  slack:",
          "    botToken: $PREFLIGHT_SLACK_BOT_TOKEN",
          "    signingSecret: $PREFLIGHT_SLACK_SIGNING_SECRET",
          "",
        ].join("\n"),
      );
      const id = await register(t, dir);

      const refused = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      expect(refused.status).toBe(409);
      expect(refused.body["reason"]).toBe("preflight-blocked");
      const items = refused.body["refused"] as Array<{ area: string; acknowledgeable: boolean }>;
      expect(items.length).toBeGreaterThan(0);
      const channelItems = items.filter((i) => i.area === "channels");
      expect(channelItems.length).toBeGreaterThan(0);
      expect(channelItems.every((i) => i.acknowledgeable === false)).toBe(true);
      expect((refused.body["unforceable"] as string[]).length).toBeGreaterThan(0);
      // Nothing was spawned — the refusal replaced the spawn, not followed it.
      expect(t.ops?.children.length ?? 0).toBe(0);

      // …and `force` cannot clear it either.
      const forced = await t.api(`/api/h/${id}/proc/start`, {
        method: "POST",
        body: JSON.stringify({ force: true }),
      });
      expect(forced.status).toBe(409);
      expect((forced.body["unforceable"] as string[]).length).toBeGreaterThan(0);
      expect(t.ops?.children.length ?? 0).toBe(0);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a harness directory holding the home directory answers 409 with an acknowledgeable item", async () => {
    const home = mkdtempSync(join(tmpdir(), "hangar-holds-home-"));
    const t = bootTestServer({ now: () => NOW, preflight: true, env: { HOME: home } });
    try {
      makeFixtureHarness(home, {
        specName: "holds-home",
        target: "channel",
        bundle: { entry: "daemon.ts" },
      });
      const id = await register(t, home);

      const refused = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      expect(refused.status).toBe(409);
      expect(refused.body["reason"]).toBe("preflight-blocked");
      const items = refused.body["refused"] as Array<{ id: string; acknowledgeable: boolean }>;
      const item = items.find((i) => i.id === "workspace.holds-home");
      expect(item?.acknowledgeable).toBe(true);
      expect(t.ops?.children.length ?? 0).toBe(0);
    } finally {
      await t.stop();
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  test("Start anyway with the acknowledgement starts one child", async () => {
    const home = mkdtempSync(join(tmpdir(), "hangar-holds-home-ack-"));
    const t = bootTestServer({
      now: () => NOW,
      preflight: true,
      env: {
        HOME: home,
        ANTHROPIC_API_KEY: "present",
        HOLDS_HOME_SLACK_BOT_VALUE: "present",
        HOLDS_HOME_SLACK_SIGNING_VALUE: "present",
      },
    });
    try {
      makeFixtureHarness(home, {
        specName: "holds-home-ack",
        target: "channel",
        // A spec that COMPILES, so this finding is the only one standing.
        noSpec: true,
        bundle: { entry: "daemon.ts" },
      });
      writeFileSync(
        join(home, "crewhaus.yaml"),
        [
          "name: holds-home-ack",
          "target: channel",
          "agent:",
          "  model: anthropic/claude-sonnet-4",
          "  instructions: |",
          "    You are a fixture.",
          "routing:",
          "  sessionKey: channel",
          "channels:",
          "  slack:",
          "    botToken: $HOLDS_HOME_SLACK_BOT_VALUE",
          "    signingSecret: $HOLDS_HOME_SLACK_SIGNING_VALUE",
          "",
        ].join("\n"),
      );
      const id = await register(t, home);

      const refused = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      expect(refused.status).toBe(409);
      const items = refused.body["refused"] as Array<{ id: string }>;
      expect(items.map((i) => i.id)).toEqual(["workspace.holds-home"]);

      const started = await t.api(`/api/h/${id}/proc/start`, {
        method: "POST",
        body: JSON.stringify({ acknowledge: ["workspace.holds-home"] }),
      });
      expect(started.status).toBe(200);
      expect(t.ops?.children.length ?? 0).toBe(1);
    } finally {
      await t.stop();
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  test("a row with no spec of its own is gated at the directory the spawn runs in", async () => {
    const home = mkdtempSync(join(tmpdir(), "hangar-holds-home-row-"));
    const t = bootTestServer({ now: () => NOW, preflight: true, env: { HOME: home } });
    try {
      makeFixtureHarness(home, {
        specName: "holds-home-root",
        target: "channel",
        bundle: { entry: "daemon.ts" },
      });
      const row = makeFixtureHarness(join(home, "harnesses", "bot"), {
        specName: "bot",
        target: "channel",
      });
      const id = await register(t, row);
      rmSync(join(row, "crewhaus.yaml"));

      const refused = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      expect(refused.status).toBe(409);
      const items = refused.body["refused"] as Array<{ id: string; message: string }>;
      const item = items.find((i) => i.id === "workspace.holds-home");
      expect(item?.message).toContain(`(${home})`);
      expect(t.ops?.children.length ?? 0).toBe(0);

      const spec = await t.api(`/api/h/${id}/proc/start`, {
        method: "POST",
        body: JSON.stringify({ acknowledge: ["spec.missing"] }),
      });
      expect(spec.status).toBe(409);
      expect(t.ops?.children.length ?? 0).toBe(0);
    } finally {
      await t.stop();
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  test("a daemon this manager did not start shows running at once, and the next tick attaches it", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = daemonHarness(t, "proc-foreign");
      const id = await register(t, dir);
      // Boot adoption has already run and had nothing to adopt …
      await t.server.ready;
      // … and ONLY NOW does the other head start the daemon.
      const pid = await startFromTerminal(t, id);
      expect(t.ops?.isAlive(pid)).toBe(true);

      // The console must not report `stopped` over a live runfile: every
      // button it paints is decided by this payload. A read attaches nothing.
      const proc = await t.api(`/api/h/${id}/proc`);
      expect(proc.body["state"]).toBe("running");
      expect(proc.body["attached"]).toBe(false);
      expect(proc.body["adopted"]).toBe(false);
      expect(proc.body["pid"]).toBe(pid);
      expect(String(proc.body["note"])).toContain("running (not attached)");
      expect(t.server.processes.peek(dir)?.supervisor.liveChild()).toBeUndefined();

      // Home's tick attaches it.
      await t.server.scheduler.tick();
      const attached = await t.api(`/api/h/${id}/proc`);
      expect(attached.body["attached"]).toBe(true);
      expect(attached.body["adopted"]).toBe(true);
      expect(attached.body["pid"]).toBe(pid);

      // …and Stop must SIGNAL the daemon rather than answer 200 having done
      // nothing at all.
      const stopped = await settleWithClock(
        t,
        t.api(`/api/h/${id}/proc/stop`, { method: "POST", body: "{}" }),
      );
      expect(stopped.status).toBe(200);
      expect(stopped.body["stopped"]).toBe(true);
      expect(t.ops?.last()?.signals).toEqual(["SIGTERM"]);
      expect(t.ops?.isAlive(pid)).toBe(false);
      // The lock is released — not left for the next start to trip over.
      expect(existsSync(join(dir, ".crewhaus", "run", "daemon.json"))).toBe(false);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a stop that could not adopt the live daemon answers 409, never a false success", async () => {
    const t = bootTestServer({
      now: () => NOW,
      // Adoption itself fails (an unreadable run dir, a pid this user may
      // not signal). The honest answer is "I reached nothing" — the answer
      // that let a Restart delete a live daemon's lock is "stopped: true".
      wrapProcessLayer: (layer) => ({
        ...layer,
        get: (entry) => {
          const handle = layer.get(entry);
          return {
            ...handle,
            supervisor: {
              ...handle.supervisor,
              adoptIfRunfile: () => Promise.reject(new Error("simulated: EACCES on the run dir")),
            },
          };
        },
      }),
    });
    try {
      const dir = daemonHarness(t, "proc-unadoptable");
      const id = await register(t, dir);
      const pid = await startFromTerminal(t, id);

      const stopped = await t.api(`/api/h/${id}/proc/stop`, { method: "POST", body: "{}" });
      expect(stopped.status).toBe(409);
      expect(stopped.body["reason"]).toBe("not-adopted");
      expect((stopped.body["runfile"] as { pid: number }).pid).toBe(pid);

      const drained = await t.api(`/api/h/${id}/proc/drain`, { method: "POST", body: "{}" });
      expect(drained.status).toBe(409);
      expect(drained.body["reason"]).toBe("not-adopted");

      // Nothing was signalled and the lock is intact: the daemon is exactly
      // as it was, which is what the 409 claims.
      expect(t.ops?.last()?.signals).toEqual([]);
      expect(t.ops?.isAlive(pid)).toBe(true);
      expect(existsSync(join(dir, ".crewhaus", "run", "daemon.json"))).toBe(true);
      // The refused drain did NOT latch the flag that disables every process
      // verb in the console — only an exit clears that, and none is coming.
      expect((await t.api(`/api/h/${id}/proc`)).body["draining"]).toBe(false);
      // The adoption failure was reported, not swallowed.
      expect(t.warnings.some((w) => w.includes("adopt failed"))).toBe(true);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a control-plane drain is an operator stop — the daemon is not restarted underneath it", async () => {
    const stub = startStubControlPlane(STUB_TOKEN);
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = daemonHarness(t, "ctl-drain-restart");
      const id = await register(t, dir);
      await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      announceControlPort(t, stub.port);
      expect((await t.api(`/api/h/${id}/proc`)).body["control"]).toMatchObject({ port: stub.port });

      // The route waits for the daemon to go: start it, let the control call land, then
      // exit the child while the request is in flight.
      const pending = t.api(`/api/h/${id}/control/drain`, { method: "POST", body: "{}" });
      for (let i = 0; i < 200 && !stub.calls.some((c) => c.path.endsWith("/drain")); i++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      expect(stub.calls.some((c) => c.path.endsWith("/drain"))).toBe(true);

      // The drain contract: the daemon answers 202, finishes in flight work,
      // and exits 0 ON ITS OWN. An unflagged exit 0 from a long-running
      // shape reads as "exited cleanly (unexpected)" — restartable — so this
      // is the exit that used to resurrect what the operator just shut down.
      t.ops?.last()?.exit(0, null);
      const drained = await pending;
      expect(drained.body["ok"]).toBe(true);
      expect(drained.body["stopped"]).toBe(true);
      expect(drained.body["viaSignal"]).toBeUndefined();
      await t.api(`/api/h/${id}/proc`); // flush the exit handler
      t.clock?.advance(60_000); // …and run any backoff timer it armed

      const proc = await t.api(`/api/h/${id}/proc`);
      expect(proc.body["state"]).toBe("stopped");
      expect(proc.body["nextRestartAtMs"]).toBe(null);
      expect(proc.body["lastExit"]).toMatchObject({
        title: "stopped by the operator",
        restartable: false,
      });
      expect(t.ops?.children.length).toBe(1);
    } finally {
      await t.stop();
      await stub.stop();
    }
  }, 20_000);

  test("a refused control drain stops the daemon by signal", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = daemonHarness(t, "ctl-drain-refused");
      const id = await register(t, dir);
      await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });

      // No control port ⇒ `no_control_port`: the daemon was told nothing, so the
      // supervisor stops it by signal, and the answer says so beside the refusal.
      const refused = await t.api(`/api/h/${id}/control/drain`, { method: "POST", body: "{}" });
      expect(refused.body["ok"]).toBe(false);
      expect(refused.body["code"]).toBe("no_control_port");
      expect(refused.body["stopped"]).toBe(true);
      expect(refused.body["viaSignal"]).toBe(true);
      expect(t.ops?.last()?.signals).toEqual(["SIGTERM"]);

      const proc = await t.api(`/api/h/${id}/proc`);
      expect(proc.body["state"]).toBe("stopped");
      expect(proc.body["draining"]).toBe(false);
      // Stopped by its operator: it stays stopped after a reboot.
      const operator = JSON.parse(
        readFileSync(join(dir, ".crewhaus", "run", "control", "operator.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(operator["desired"]).toBe("stopped");
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a disabled harness is refused 409 disabled on start, and a restart keeps it running", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = daemonHarness(t, "proc-disabled");
      const id = await register(t, dir);
      const started = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      expect(started.status).toBe(200);
      const operatorFile = join(dir, ".crewhaus", "run", "control", "operator.json");
      // A person's start from Home is written down for the recovery after a reboot.
      expect(JSON.parse(readFileSync(operatorFile, "utf8"))["desired"]).toBe("running");
      writeFileSync(
        operatorFile,
        `${JSON.stringify({
          v: 1,
          rev: 2,
          intake: null,
          deployment: {
            disabled: true,
            since: new Date(NOW).toISOString(),
            by: "prn_a",
            cmd: "cmd_x",
          },
          desired: "running",
        })}\n`,
      );

      const restarted = await t.api(`/api/h/${id}/proc/restart`, { method: "POST", body: "{}" });
      expect(restarted.status).toBe(409);
      expect(restarted.body).toMatchObject({
        ok: false,
        reason: "disabled",
        verb: "crewhaus daemon enable",
        running: true,
      });
      expect(t.ops?.children.length).toBe(1);
      expect(t.ops?.last()?.signals).toEqual([]);

      await t.api(`/api/h/${id}/proc/stop`, { method: "POST", body: "{}" });
      const again = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ ok: false, reason: "disabled" });
      expect(again.body["running"]).toBeUndefined();
      expect(t.ops?.children.length).toBe(1);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a restart whose start Home would refuse keeps the daemon running and writes nothing", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = daemonHarness(t, "proc-restart-decided");
      const id = await register(t, dir);
      const started = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      expect(started.status).toBe(200);
      // No deployment record, and a digest key that cannot be read.
      const ledger = join(dir, controlPaths(dir).deploymentsFile);
      rmSync(ledger, { force: true });
      const keyFile = join(dir, controlPaths(dir).digestKeyFile);
      writeFileSync(keyFile, "this is not a digest key\n");
      const key = readFileSync(keyFile, "latin1");

      // Home's own process layer, so the restart reaches Home's admission.
      const home = terminalManager(t);
      try {
        const restarted = await home.get(entryFor(t, id)).supervisor.restart();
        expect(restarted).toMatchObject({
          ok: false,
          reason: "build-not-active",
          message: "the harness's digest key cannot be read; nothing was done",
          kept: true,
        });
      } finally {
        home.close();
      }
      expect(t.ops?.children.length).toBe(1);
      expect(t.ops?.last()?.signals).toEqual([]);
      expect(existsSync(ledger)).toBe(false);
      expect(readFileSync(keyFile, "latin1")).toBe(key);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("the live feed follows a DRAINING run instead of reporting it finished", async () => {
    const stub = startStubControlPlane(STUB_TOKEN);
    const t = bootTestServer({ now: () => NOW });
    // The drain is deliberately left in flight; keep a handle so a failing
    // assertion cannot leave it unsettled and drown the real failure in a
    // connection-reset from the teardown.
    let draining: Promise<unknown> = Promise.resolve();
    try {
      const dir = daemonHarness(t, "proc-draining-feed");
      const id = await register(t, dir);
      const started = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      const runId = started.body["runId"] as string;
      announceControlPort(t, stub.port);

      // Drain, but do NOT await it: the supervisor sits in `draining` until
      // the daemon exits, and that window — up to the whole stop grace — is
      // exactly when an operator clicks "watch the live run".
      draining = t.api(`/api/h/${id}/proc/drain`, { method: "POST", body: "{}" }).catch(() => ({
        status: 0,
        body: {},
      }));
      // Let the route reach supervisor.drain(): its receipt is written first.
      let state: unknown;
      for (let i = 0; i < 100 && state !== "draining"; i++) {
        state = (await t.api(`/api/h/${id}/proc`)).body["state"];
      }
      expect(state).toBe("draining");

      const feed = await openRunFeed(t, id, runId);
      await feed.until((s) => s.includes("event: replay"));
      // The bug: `live: false` sends replay and `done` in the same breath,
      // so the operator sees history and "stream closed" while the daemon is
      // still shutting down in front of them.
      expect(feed.text()).not.toContain("event: done");

      t.ops?.last()?.writeLog("draining: flushing in-flight turns\n");
      t.clock?.advance(300);
      await feed.until((s) => s.includes("event: output"));
      expect(feed.text()).toContain("flushing in-flight turns");

      t.ops?.last()?.exit(0, null);
      await feed.until((s) => s.includes("event: done"));
      expect(feed.text()).toContain("event: exit");
      await feed.close();
      expect(((await draining) as { body: Record<string, unknown> }).body["stopped"]).toBe(true);
    } finally {
      // Settle any in-flight drain before the socket goes away.
      t.ops?.last()?.exit(0, null);
      await draining;
      await t.stop();
      await stub.stop();
    }
  }, 20_000);

  test("a quiet live feed keeps its socket alive with heartbeat comment frames", async () => {
    // Bun severs an idle socket after 10 s by default, and a `heartbeat:
    // every 60s` daemon is silent for a minute at a time — the exact shape
    // this console exists to watch. The stream must speak even when the
    // daemon does not.
    const t = bootTestServer({ now: () => NOW, sseHeartbeatMs: 25 });
    try {
      const dir = daemonHarness(t, "proc-quiet-feed");
      const id = await register(t, dir);
      const started = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      const runId = started.body["runId"] as string;

      const feed = await openRunFeed(t, id, runId);
      // Not one byte of daemon output — only the keep-alive can arrive.
      await feed.until((s) => s.includes(": ping"));
      // A comment frame, so it never reaches the client's `onmessage`.
      expect(feed.text()).not.toContain("event: ping");
      await feed.close();

      // And the socket's own ceiling is raised above Bun's 10 s default, or
      // the ping would never get a chance to fire.
      expect(t.server.idleTimeoutSeconds).toBeGreaterThan(60);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a harness with no bundle answers plan-failed with the remedy the UI turns into a button", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = makeFixtureHarness(join(t.harnessesRoot, "proc-nobundle"), {
        specName: "proc-nobundle",
        target: "channel",
      });
      const id = await register(t, dir);
      const failed = await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      expect(failed.status).toBe(409);
      expect(failed.body["reason"]).toBe("plan-failed");
      expect(failed.body["remedy"]).toBe("compile");

      const proc = await t.api(`/api/h/${id}/proc`);
      expect((proc.body["bundle"] as { present: boolean }).present).toBe(false);
      expect((proc.body["launch"] as { error: { remedy: string } }).error.remedy).toBe("compile");
    } finally {
      await t.stop();
    }
  }, 20_000);
});

describe("job argv", () => {
  test("each M2 job kind maps to a fixed command line", () => {
    expect(jobArgv("doctor")).toEqual(["doctor"]);
    expect(jobArgv("compile")).toEqual(["compile", "crewhaus.yaml", "-o", "dist"]);
    expect(jobArgv("dream-run")).toEqual(["dream", "run", "crewhaus.yaml"]);
    expect(jobArgv("eval", { dataset: "smoke", graders: "graders.yaml" })).toEqual([
      "eval",
      "crewhaus.yaml",
      "--dataset",
      "smoke",
      "--graders",
      "graders.yaml",
    ]);
  });

  test("an HTTP body can never append a flag or escape the harness", () => {
    // This is the boundary where a request turns into a command line — the
    // one place a mistake becomes an injection.
    for (const bad of ["--write-back", "../../etc/passwd", "/abs/path", "a b", "a;b", ""]) {
      expect(() => jobArgv("eval", { dataset: bad })).toThrow(JobArgumentError);
    }
  });
});

describe("a creation session's job", () => {
  const CRS = "crs_01m76e6f05hp514w9j4v3qymka";
  const job = (over: Record<string, unknown> = {}): JobRecord =>
    ({
      jobId: "job_00000000000000d4",
      scope: "workspace",
      crs: CRS,
      kind: "creation-discover",
      // What a row says to run is never what runs.
      argv: ["run", "anything.yaml"],
      mutating: true,
      state: "running",
      enqueuedAt: new Date(NOW).toISOString(),
      ...over,
    }) as JobRecord;
  const context = { register: () => {}, isCancelled: () => false } as never;

  test("runs Home's own command in the session's empty folder, with no model key", async () => {
    const hangarRoot = mkdtempSync(join(tmpdir(), "hangar-creation-job-"));
    try {
      const session = join(hangarRoot, "creation", CRS);
      mkdirSync(session, { recursive: true });
      writeFileSync(join(session, "session.json"), "{}");
      const ops = createTestProcessOps(() => NOW);
      const held = ["not", "a", "key"].join("-");
      const runner = defaultJobRunner(
        ops,
        () => "/harness/crewhaus",
        {},
        {
          hangarRoot,
          bin: () => ["/home/crewhaus"],
          env: () => ({
            PATH: "/bin",
            ANTHROPIC_API_KEY: held,
            CREWHAUS_HANGAR_ROOT: "/elsewhere",
          }),
        },
      );
      const cmd = mintId("cmd");
      const running = runner(job({ commandId: cmd }), context);
      const child = ops.last();
      expect(child?.request.argv).toEqual(["/home/crewhaus", "create", "_job", "discover", CRS]);
      expect(child?.request.cwd).toBe(join(session, "work"));
      expect(readdirSync(join(session, "work"))).toEqual([]);
      expect(child?.request.env).toMatchObject({
        ANTHROPIC_API_KEY: "",
        CREWHAUS_HANGAR_ROOT: hangarRoot,
        // The receipt this job carries out, for the row its command leaves in the session.
        CREWHAUS_HOME_JOB_COMMAND: cmd,
      });
      child?.writeLog("reading\nthe step stopped\n");
      child?.exit(1);
      expect(await running).toEqual({ exitCode: 1, error: "the step stopped" });
      expect(readdirSync(join(session, "jobs"))).toEqual(["job_00000000000000d4.log"]);
    } finally {
      rmSync(hangarRoot, { recursive: true, force: true });
    }
  });

  test("one whose session is gone, or whose kind is not known, starts nothing", async () => {
    const hangarRoot = mkdtempSync(join(tmpdir(), "hangar-creation-job-"));
    try {
      const ops = createTestProcessOps(() => NOW);
      const runner = defaultJobRunner(
        ops,
        () => "/harness/crewhaus",
        {},
        {
          hangarRoot,
          bin: () => ["/home/crewhaus"],
          env: () => ({}),
        },
      );
      expect((await runner(job(), context)).error).toContain("not here any more");
      const session = join(hangarRoot, "creation", CRS);
      mkdirSync(session, { recursive: true });
      writeFileSync(join(session, "session.json"), "{}");
      expect((await runner(job({ kind: "eval" }), context)).error).toContain("not known");
      const hostless = defaultJobRunner(ops, () => "/harness/crewhaus");
      expect((await hostless(job(), context)).error).toContain("no `crewhaus` command");
      // One that was cancelled before its command started never starts it.
      const stopped = { register: () => {}, isCancelled: () => true } as never;
      expect(await runner(job(), stopped)).toEqual({ cancelled: true });
      expect(ops.children).toEqual([]);
    } finally {
      rmSync(hangarRoot, { recursive: true, force: true });
    }
  });
});

describe("a console-submitted job is cancellable (the seam, not just the ledger)", () => {
  test("the default job runner hands its child to the queue", async () => {
    // The queue can only signal a child the RUNNER handed it. Without the
    // `ctx.register` call the queue knows a job is "running" and holds
    // nothing: cancel() answers false and manager shutdown marks the ledger
    // row while the process keeps going — the orphan M4 exists to stop,
    // reintroduced through the console path.
    //
    // Tested against the REAL runner rather than through the server, whose
    // testkit injects a never-settling stub in its place.
    const clock = createTestClock(NOW);
    const ops = createTestProcessOps(() => clock.now());
    const dir = makeFixtureHarness(join(mkdtempSync(join(tmpdir(), "hangar-jobrun-")), "h"), {
      specName: "jobbed",
    });
    const runner = defaultJobRunner(ops, () => "/bin/crewhaus");

    const registered: Array<{ terminate: (signal: string) => void }> = [];
    const job = {
      jobId: "job_00000000000000a1",
      harnessDir: dir,
      kind: "doctor",
      argv: ["doctor"],
      mutating: false,
      state: "running",
      enqueuedAt: new Date(NOW).toISOString(),
    } as Parameters<typeof runner>[0];

    void runner(job, {
      register: (child) => registered.push(child as never),
      isCancelled: () => false,
    } as Parameters<typeof runner>[1]);
    await Promise.resolve();

    expect(ops.children.filter((c) => c.alive).length).toBe(1);
    expect(registered.length).toBe(1);

    // …and the thing it registered actually reaches the process.
    const pid = (ops.last() as NonNullable<ReturnType<typeof ops.last>>).pid;
    (registered[0] as { terminate: (s: string) => void }).terminate("SIGKILL");
    expect(ops.children.find((c) => c.pid === pid)?.alive).toBe(false);
  });

  test("the signal reaches the job's whole GROUP, not just the direct child", async () => {
    // A job is a TREE: `crewhaus eval` connects the spec's MCP servers and
    // the bash tool spawns `sh -c`. The kill ladder signals the process
    // GROUP (`kill(-pid)`), which only exists when the child was spawned
    // detached — attached, that call raises ESRCH and degrades to the bare
    // pid, so the manager kills `crewhaus eval` and leaves its children
    // running with the harness env (provider keys) in hand.
    //
    // Proven against the REAL process ops, with a real grandchild: a fake
    // cannot show group semantics, which is the entire defect.
    if (process.platform === "win32") return; // POSIX process groups
    const dir = makeFixtureHarness(join(mkdtempSync(join(tmpdir(), "hangar-jobtree-")), "h"), {
      specName: "job-tree",
    });
    const pidFile = join(dir, "grandchild.pid");
    const ops = createProcessOps();
    const runner = defaultJobRunner(ops, () => "/bin/sh");
    const job = {
      jobId: "job_00000000000000b2",
      harnessDir: dir,
      kind: "doctor",
      // A child that spawns its own long-lived child and then waits — the
      // shape of every job that talks to an stdio MCP server.
      argv: ["-c", `sleep 120 & echo $! > "${pidFile}"; wait`],
      mutating: false,
      state: "running",
      enqueuedAt: new Date(NOW).toISOString(),
    } as Parameters<typeof runner>[0];

    const registered: Array<{ terminate: () => void; forceKill: () => void }> = [];
    const finished = runner(job, {
      register: (child) => registered.push(child as never),
      isCancelled: () => false,
    } as Parameters<typeof runner>[1]);

    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    };
    const until = async (predicate: () => boolean): Promise<void> => {
      for (let i = 0; i < 200 && !predicate(); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };

    let grandchild = 0;
    try {
      await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
      grandchild = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(grandchild) && grandchild > 0).toBe(true);
      expect(alive(grandchild)).toBe(true);
      expect(registered).toHaveLength(1);

      // The ladder the queue runs on cancel AND on manager shutdown.
      (registered[0] as { terminate: () => void }).terminate();
      await finished;
      await until(() => !alive(grandchild));
      expect(alive(grandchild)).toBe(false);
    } finally {
      if (grandchild > 0 && alive(grandchild)) {
        try {
          process.kill(grandchild, "SIGKILL");
        } catch {
          // Already gone — nothing to clean up.
        }
      }
    }
  }, 20_000);

  test("a compile job runs the harness's postCompile hook, so console and CLI agree", async () => {
    // A manager-initiated compile REPLACES the bundle, which silently
    // discarded whatever the operator's post-compile step had patched into
    // it — the reason fleets had a "never use console compile jobs" rule.
    if (process.platform === "win32") return; // /bin/sh
    const dir = makeFixtureHarness(join(mkdtempSync(join(tmpdir(), "hangar-jobhook-")), "h"), {
      specName: "hooked",
    });
    const marker = join(dir, "patched.txt");
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({
        manager: { hooks: { postCompile: ["/bin/sh", "-c", `echo patched > "${marker}"`] } },
      }),
    );
    const ops = createProcessOps();
    const runner = defaultJobRunner(ops, () => "/bin/sh");
    const job = {
      jobId: "job_00000000000000c3",
      harnessDir: dir,
      kind: "compile",
      argv: ["-c", "true"],
      mutating: true,
      state: "running",
      enqueuedAt: new Date(NOW).toISOString(),
    } as Parameters<typeof runner>[0];
    const result = await runner(job, {
      register: () => {},
      isCancelled: () => false,
    } as Parameters<typeof runner>[1]);
    expect(result.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(true);
  }, 20_000);

  test("a compile whose postCompile hook FAILS is a failed job, not a green one", async () => {
    if (process.platform === "win32") return; // /bin/sh
    const dir = makeFixtureHarness(join(mkdtempSync(join(tmpdir(), "hangar-jobhookfail-")), "h"), {
      specName: "hooked-fail",
    });
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({
        manager: { hooks: { postCompile: ["/bin/sh", "-c", "echo nope >&2; exit 7"] } },
      }),
    );
    const runner = defaultJobRunner(createProcessOps(), () => "/bin/sh");
    const result = await runner(
      {
        jobId: "job_00000000000000c4",
        harnessDir: dir,
        kind: "compile",
        argv: ["-c", "true"],
        mutating: true,
        state: "running",
        enqueuedAt: new Date(NOW).toISOString(),
      } as Parameters<typeof runner>[0],
      { register: () => {}, isCancelled: () => false } as Parameters<typeof runner>[1],
    );
    // Reporting 0 here would leave a bundle nobody patched behind a green row.
    expect(result.exitCode).toBe(7);
    expect(result.error).toContain("nope");
  }, 20_000);
});

describe("ProcessLayer.held", () => {
  test("held() enumerates the handles this manager holds, and builds nothing", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = daemonHarness(t, "held-enumerated");
      const id = await register(t, dir);
      // Registration alone builds no supervisor: `held()` is the handles
      // map, not the registry.
      expect(t.server.processes.held().map((h) => h.harnessDir)).toEqual([]);

      await t.api(`/api/h/${id}/proc/start`, { method: "POST", body: "{}" });
      const held = t.server.processes.held();
      expect(held.map((h) => h.harnessDir)).toEqual([dir]);
      expect(held[0]?.harnessId).toBe(id);

      // …and enumerating is a READ: no second supervisor, no spawn, and no
      // adoption of the live daemon it just listed.
      const spawnedBefore = t.ops?.children.length ?? 0;
      expect(t.server.processes.held()).toHaveLength(1);
      expect(t.ops?.children.length ?? 0).toBe(spawnedBefore);
      // The same memoized handle, not a rebuilt one.
      expect(t.server.processes.held()[0] === held[0]).toBe(true);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("held() adopts nothing — a harness this manager never touched stays absent", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = daemonHarness(t, "held-foreign");
      const id = await register(t, dir);
      await t.server.ready;
      // The OTHER head starts the daemon: a live runfile this layer has
      // never seen. Enumerating must not pick it up — adoption is the
      // request path's job (`adoptIfRunfile`), and a side-effecting
      // enumeration would adopt during shutdown, when it is far too late.
      const pid = await startFromTerminal(t, id);
      expect(t.ops?.isAlive(pid)).toBe(true);
      expect(t.server.processes.held()).toEqual([]);

      // The next tick adopts it.
      await t.server.scheduler.tick();
      expect((await t.api(`/api/h/${id}/proc`)).body["adopted"]).toBe(true);
      expect(t.server.processes.held().map((h) => h.harnessDir)).toEqual([dir]);
    } finally {
      await t.stop();
    }
  }, 20_000);
});

describe("the jobs that make a harness ready to run", () => {
  /** Run one job of this kind through the real runner, and answer what it was started with. */
  async function ran(kind: string, exitCode: number, log = "") {
    const ops = createTestProcessOps(() => NOW);
    const dir = makeFixtureHarness(join(mkdtempSync(join(tmpdir(), "hangar-ready-")), "h"), {
      specName: "ready",
    });
    writeFileSync(join(dir, ".env"), `${PEOPLE_KEY_ENV}=from-the-file\n`);
    const job = {
      jobId: "job_00000000000000d1",
      harnessDir: dir,
      kind,
      argv: ["x"],
      mutating: false,
      state: "running",
      enqueuedAt: new Date(NOW).toISOString(),
    } as Parameters<ReturnType<typeof defaultJobRunner>>[0];
    const running = defaultJobRunner(ops, () => "/bin/crewhaus")(job, {
      register: () => undefined,
      isCancelled: () => false,
    } as unknown as Parameters<ReturnType<typeof defaultJobRunner>>[1]);
    for (let i = 0; i < 200 && ops.children.length === 0; i++) await Bun.sleep(1);
    const child = ops.last();
    if (log !== "") child?.writeLog(log);
    child?.exit(exitCode);
    return { env: child?.request.env ?? {}, said: await running };
  }

  test("a rehearsal is started without the key of people's records; another job keeps it", async () => {
    const before = process.env[PEOPLE_KEY_ENV];
    process.env[PEOPLE_KEY_ENV] = "from-home";
    try {
      expect((await ran("harness-rehearse", 0)).env[PEOPLE_KEY_ENV]).toBe("");
      for (const kind of ["harness-build", "eval"]) {
        expect((await ran(kind, 0)).env[PEOPLE_KEY_ENV]).toStartWith("from-");
      }
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, PEOPLE_KEY_ENV);
      else process.env[PEOPLE_KEY_ENV] = before;
    }
  });

  test("one that fails says why in its own last words, never in a hint below them", async () => {
    const log = "compiling\nThere is no tool called wriet.\n  try: crewhaus tools list\n\n";
    for (const kind of ["harness-build", "harness-rehearse", "harness-install"]) {
      const { said } = await ran(kind, 3, log);
      expect([kind, said]).toEqual([
        kind,
        { exitCode: 3, error: "There is no tool called wriet." },
      ]);
      expect((await ran(kind, 3)).said).toEqual({ exitCode: 3, error: "the job stopped early" });
    }
    expect((await ran("doctor", 3, log)).said).toEqual({ exitCode: 3 });
  });
});

describe("a mutating job holds the harness's mutating lease", () => {
  const leaseFile = (dir: string): string =>
    join(dir, ".crewhaus", "run", "control", "leases", "mutating.json");
  const jobFor = (dir: string, jobId: string) =>
    ({
      jobId,
      harnessDir: dir,
      kind: "eval",
      argv: ["eval"],
      mutating: true,
      state: "running",
      enqueuedAt: new Date(NOW).toISOString(),
    }) as Parameters<ReturnType<typeof defaultJobRunner>>[0];
  const ctx = {
    register: () => undefined,
    isCancelled: () => false,
  } as unknown as Parameters<ReturnType<typeof defaultJobRunner>>[1];

  test("the child runs under the lease and is told its ref; the lease is released after", async () => {
    const clock = createTestClock(NOW);
    const ops = createTestProcessOps(() => clock.now());
    const dir = makeFixtureHarness(join(mkdtempSync(join(tmpdir(), "hangar-lease-")), "h"), {
      specName: "leased",
    });
    const runner = defaultJobRunner(ops, () => "/bin/crewhaus");
    const finished = runner(jobFor(dir, "job_00000000000000c1"), ctx);
    for (let i = 0; i < 50 && ops.children.length === 0; i++) await Bun.sleep(1);
    const child = ops.last();
    const lease = JSON.parse(readFileSync(leaseFile(dir), "utf8")) as Record<string, unknown>;
    expect(lease["head"]).toBe("server");
    expect(lease["kind"]).toBe("eval");
    expect(child?.request.env["CREWHAUS_LEASE_REF"]).toBe(lease["leaseRef"] as string);
    child?.exit(0);
    expect(await finished).toEqual({ exitCode: 0 });
    expect(existsSync(leaseFile(dir))).toBe(false);
  });

  const CMD = mintId("cmd");
  const OTHER_CMD = mintId("cmd");

  /** A harness whose `.env` speaks for every name Home sets on a job. */
  const markedHarness = (prefix: string): string =>
    makeFixtureHarness(join(mkdtempSync(join(tmpdir(), prefix)), "h"), {
      specName: "marked",
      envLines: [
        "CREWHAUS_HOME_JOB_OWNER=1",
        "CREWHAUS_HOME_JOB_DECIDER=owner",
        `CREWHAUS_HOME_JOB_COMMAND=${OTHER_CMD}`,
        "CREWHAUS_HOME_JOB=",
        "CREWHAUS_LEASE_REF=from-the-file",
        "CREWHAUS_AGENT_TOOL=planted",
        "CREWHAUS_INTAKE_PAUSE_IGNORED=1",
        "CREWHAUS_SERVER=https://home.example",
        "FROM_FILE=read",
      ],
    });

  test("a job is told by Home alone whether it runs for Home, acts for the owner, at which class, and which lease it holds", async () => {
    const cases = [
      [undefined, undefined, "", ""],
      [["h.eval.run"], undefined, "", ""],
      [["h.spec.edit.security"], undefined, "1", ""],
      [undefined, "maintainer", "", "maintainer"],
    ] as const;
    const runAll = async (): Promise<void> => {
      for (const [needs, decider, owner, decided] of cases) {
        const clock = createTestClock(NOW);
        const ops = createTestProcessOps(() => clock.now());
        const dir = markedHarness("hangar-marked-");
        const runner = defaultJobRunner(ops, () => "/bin/crewhaus");
        const job = {
          ...jobFor(dir, "job_00000000000000c4"),
          ...(needs !== undefined ? { needs } : {}),
          ...(decider !== undefined ? { decider, commandId: CMD } : {}),
        };
        const finished = runner(job, ctx);
        for (let i = 0; i < 50 && ops.children.length === 0; i++) await Bun.sleep(1);
        const env = ops.last()?.request.env ?? {};
        const lease = JSON.parse(readFileSync(leaseFile(dir), "utf8")) as Record<string, unknown>;
        expect(env["CREWHAUS_HOME_JOB"]).toBe("1");
        expect("CREWHAUS_HOME_JOB_OWNER" in env).toBe(true);
        expect(env["CREWHAUS_HOME_JOB_OWNER"]).toBe(owner);
        expect("CREWHAUS_HOME_JOB_DECIDER" in env).toBe(true);
        expect(env["CREWHAUS_HOME_JOB_DECIDER"]).toBe(decided);
        // The receipt the job carries out, or none: never what a file or Home's shell says.
        expect(env["CREWHAUS_HOME_JOB_COMMAND"]).toBe(decider !== undefined ? CMD : "");
        expect(env["CREWHAUS_LEASE_REF"]).toBe(lease["leaseRef"] as string);
        // The lease records what Home decided of the job: its receipt and its class, or neither.
        expect([lease["cmd"], lease["decider"]]).toEqual(
          decider !== undefined ? [CMD, decider] : [undefined, undefined],
        );
        // Whether it carries the owner's part, exactly as the command is told.
        expect(lease["owner"]).toBe(owner === "1" ? true : undefined);
        ops.last()?.exit(0);
        expect(await finished).toEqual({ exitCode: 0 });
      }
    };
    await runAll();
    // Home's own environment does not speak for a job either.
    const names = [
      "CREWHAUS_HOME_JOB_OWNER",
      "CREWHAUS_HOME_JOB_DECIDER",
      "CREWHAUS_HOME_JOB_COMMAND",
    ] as const;
    const saved = names.map((name) => ({ name, was: process.env[name] }));
    process.env["CREWHAUS_HOME_JOB_OWNER"] = "1";
    process.env["CREWHAUS_HOME_JOB_DECIDER"] = "owner";
    process.env["CREWHAUS_HOME_JOB_COMMAND"] = OTHER_CMD;
    try {
      await runAll();
    } finally {
      for (const { name, was } of saved) {
        if (was !== undefined) process.env[name] = was;
        else Reflect.deleteProperty(process.env, name);
      }
    }
  });

  test("a job that holds no lease is told it holds none", async () => {
    const clock = createTestClock(NOW);
    const ops = createTestProcessOps(() => clock.now());
    const dir = markedHarness("hangar-unleased-");
    const runner = defaultJobRunner(ops, () => "/bin/crewhaus");
    const finished = runner({ ...jobFor(dir, "job_00000000000000c5"), mutating: false }, ctx);
    for (let i = 0; i < 50 && ops.children.length === 0; i++) await Bun.sleep(1);
    const env = ops.last()?.request.env ?? {};
    expect(existsSync(leaseFile(dir))).toBe(false);
    expect("CREWHAUS_LEASE_REF" in env).toBe(true);
    expect(env["CREWHAUS_LEASE_REF"]).toBe("");
    expect(env["CREWHAUS_HOME_JOB_OWNER"]).toBe("");
    ops.last()?.exit(0);
    expect(await finished).toEqual({ exitCode: 0 });
  });

  /** Every reserved name as Home sets it for a job with no class, receipt or lease. */
  const TOLD: Record<string, string> = Object.fromEntries(
    [...RESERVED_ENV_NAMES].map((name) => [name, name === "CREWHAUS_HOME_JOB" ? "1" : ""]),
  );

  /** Run `fn` with `CREWHAUS_AGENT_TOOL` in this process's environment as given. */
  const withAgentTool = async (value: string | undefined, fn: () => Promise<void>) => {
    const was = process.env["CREWHAUS_AGENT_TOOL"];
    const put = (v: string | undefined): void => {
      if (v !== undefined) process.env["CREWHAUS_AGENT_TOOL"] = v;
      else Reflect.deleteProperty(process.env, "CREWHAUS_AGENT_TOOL");
    };
    put(value);
    try {
      await fn();
    } finally {
      put(was);
    }
  };

  test("a real job's command reads Home's value for every reserved name, not its directory's env files", async () => {
    // Under `bun test` the child gets NODE_ENV=test, so Bun reads `.env` (never `.env.local`).
    const dir = markedHarness("hangar-real-marked-");
    const probeDir = mkdtempSync(join(tmpdir(), "hangar-probe-"));
    const probe = join(probeDir, "probe.ts");
    const names = [...RESERVED_ENV_NAMES, "FROM_FILE"];
    writeFileSync(
      probe,
      `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map((n) => [n, process.env[n] ?? null]))));\n`,
    );
    const runner = defaultJobRunner(createProcessOps(), () => [process.execPath, probe]);
    for (const [tool, jobId] of [
      [undefined, "00000000000000c6"],
      ["Bash", "00000000000000c8"],
    ] as const) {
      await withAgentTool(tool, async () => {
        const job = { ...jobFor(dir, `job_${jobId}`), argv: [], mutating: false };
        expect(await runner(job, ctx)).toEqual({ exitCode: 0 });
      });
      const line = readFileSync(runLogPath(dir, `run_${jobId}`), "utf8")
        .trim()
        .split("\n")
        .at(-1);
      expect(JSON.parse(line ?? "")).toEqual({
        ...TOLD,
        CREWHAUS_AGENT_TOOL: tool ?? "",
        FROM_FILE: "read",
      });
    }
  }, 20_000); // two real child processes

  test("a compile job's postCompile hook is told the same as the job", async () => {
    const clock = createTestClock(NOW);
    const ops = createTestProcessOps(() => clock.now());
    const dir = markedHarness("hangar-hook-marked-");
    mkdirSync(join(dir, ".crewhaus"), { recursive: true });
    writeFileSync(
      join(dir, ".crewhaus", "settings.json"),
      JSON.stringify({ manager: { hooks: { postCompile: ["/bin/true"] } } }),
    );
    const runner = defaultJobRunner(ops, () => "/bin/crewhaus");
    await withAgentTool(undefined, async () => {
      const finished = runner({ ...jobFor(dir, "job_00000000000000c7"), kind: "compile" }, ctx);
      for (let i = 0; i < 50 && ops.children.length === 0; i++) await Bun.sleep(1);
      const lease = JSON.parse(readFileSync(leaseFile(dir), "utf8")) as Record<string, unknown>;
      ops.last()?.exit(0);
      for (let i = 0; i < 200 && ops.children.length < 2; i++) await Bun.sleep(1);
      expect(ops.children).toHaveLength(2);
      const hook = ops.children[1];
      expect(hook?.request.argv).toEqual(["/bin/true"]);
      const told = { ...TOLD, CREWHAUS_LEASE_REF: lease["leaseRef"] as string };
      expect(ops.children[0]?.request.env).toMatchObject(told);
      expect(hook?.request.env).toMatchObject(told);
      hook?.exit(0);
      expect(await finished).toEqual({ exitCode: 0 });
    });
  });

  test("Home's lease name is one of the names an env file never sets", () => {
    expect(RESERVED_ENV_NAMES.has(LEASE_REF_ENV)).toBe(true);
  });

  test("a harness the CLI holds: the job fails naming the holder, and nothing is spawned", async () => {
    const clock = createTestClock(NOW);
    const ops = createTestProcessOps(() => clock.now());
    const dir = makeFixtureHarness(join(mkdtempSync(join(tmpdir(), "hangar-lease-")), "h"), {
      specName: "busy",
    });
    // A live holder: a process the fake OS knows.
    const holder = ops.spawn({
      argv: ["crewhaus", "optimize"],
      cwd: dir,
      env: {},
      stdio: { mode: "inherit" },
    } as never);
    mkdirSync(join(dir, ".crewhaus", "run", "control", "leases"), { recursive: true });
    writeFileSync(
      leaseFile(dir),
      `${JSON.stringify({
        v: 1,
        pid: holder.pid,
        host: hostname(),
        head: "cli",
        kind: "optimize",
        acquiredAt: "2026-08-02T23:00:00.000Z",
        leaseRef: "cli-ref",
      })}\n`,
    );
    const spawned = ops.children.length;
    const runner = defaultJobRunner(ops, () => "/bin/crewhaus", {
      waitMs: 0,
      sleep: async () => undefined,
    });
    const answer = await runner(jobFor(dir, "job_00000000000000c2"), ctx);
    expect(answer.error).toContain("`crewhaus optimize` from the CLI");
    expect(answer.error).toContain(`pid ${holder.pid}`);
    expect(ops.children.length).toBe(spawned);
  });

  for (const kind of [MCP_JOB_KIND, DEV_JOB_KIND]) {
    test(`a ${kind} job serves until stopped and takes no lease, so the CLI can take it meanwhile`, async () => {
      const clock = createTestClock(NOW);
      const ops = createTestProcessOps(() => clock.now());
      const dir = makeFixtureHarness(join(mkdtempSync(join(tmpdir(), "hangar-lease-")), "h"), {
        specName: "served",
      });
      const runner = defaultJobRunner(ops, () => "/bin/crewhaus");
      const finished = runner({ ...jobFor(dir, "job_00000000000000c3"), kind }, ctx);
      for (let i = 0; i < 50 && ops.children.length === 0; i++) await Bun.sleep(1);
      const child = ops.last();
      expect(child).toBeDefined();
      expect(existsSync(leaseFile(dir))).toBe(false);
      // Told it holds no lease.
      expect(child?.request.env["CREWHAUS_LEASE_REF"]).toBe("");
      const cli = await acquireMutatingLease(
        dir,
        { head: "cli", kind: "eval" },
        { probe: ops, waitMs: 0, sleep: async () => undefined },
      );
      expect(cli.ok).toBe(true);
      if (cli.ok) cli.release();
      child?.exit(0);
      expect(await finished).toEqual({ exitCode: 0 });
    });
  }

  test("a holder from Home is named as its job, never as a command it is not", () => {
    const since = "2026-08-02T23:00:00.000Z";
    const words = leaseRefusal({ head: "server", kind: "spec-pin", pid: 7, host: "h", since });
    expect(words).toContain("Home's spec-pin job (pid 7");
    expect(words).not.toContain("crewhaus spec-pin");
    expect(leaseRefusal({ head: "cli", kind: "eval", pid: 8, host: "h", since })).toContain(
      "`crewhaus eval` from the CLI (pid 8",
    );
  });
});

describe("a disabled harness at each of Home's entry points", () => {
  const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

  function disable(dir: string): void {
    const control = join(dir, ".crewhaus", "run", "control");
    mkdirSync(control, { recursive: true });
    writeFileSync(
      join(control, "operator.json"),
      `${JSON.stringify({
        v: 1,
        rev: 2,
        intake: null,
        deployment: { disabled: true, since: new Date(NOW).toISOString(), by: "prn_a" },
        desired: "running",
      })}\n`,
    );
  }

  test("a start of a harness disabled before it ever ran is refused 409 disabled and spawns nothing", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const dir = daemonHarness(t, "proc-disabled-cold");
      const id = await register(t, dir);
      disable(dir);
      const started = await t.api(`/api/h/${id}/proc/start`, post({}));
      expect(started.status).toBe(409);
      expect(started.body).toMatchObject({
        ok: false,
        reason: "disabled",
        verb: "crewhaus daemon enable",
      });
      expect(t.ops?.children.length).toBe(0);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a disabled harness is refused at a group start and restart and spawns nothing; the other member runs", async () => {
    const t = bootTestServer({ now: () => NOW });
    try {
      const on = daemonHarness(t, "group-enabled");
      const off = daemonHarness(t, "group-disabled");
      const onId = await register(t, on);
      const offId = await register(t, off);
      expect((await t.api("/api/registry/groups", post({ name: "g" }))).status).toBe(201);
      const registry = openHangarRegistry({ root: t.registryRoot, env: {} });
      for (const id of [onId, offId]) {
        await t.api(`/api/h/${id}/groups`, {
          method: "PUT",
          body: JSON.stringify({ groups: ["g"] }),
        });
        // Both members are adopted, so only the operator record can refuse one.
        expect(registry.adopt(id, "prn_test")).toBeDefined();
      }
      disable(off);
      const swept = await t.api("/api/registry/groups/g/proc/start", post({}));
      const members = (swept.body["result"] as { members: Array<Record<string, unknown>> }).members;
      const offRow = members.find((m) => m["id"] === offId);
      expect(offRow).toMatchObject({ ok: false, reason: "disabled" });
      expect(String(offRow?.["message"])).toContain("crewhaus daemon enable");
      expect(members.find((m) => m["id"] === onId)).toMatchObject({ ok: true });
      expect(t.ops?.children.map((c) => c.request.cwd)).toEqual([on]);

      // Enabled long enough to run, then disabled: a group restart keeps it running.
      rmSync(join(off, ".crewhaus", "run", "control", "operator.json"));
      expect((await t.api(`/api/h/${offId}/proc/start`, post({}))).status).toBe(200);
      const offChild = t.ops?.last();
      disable(off);
      const restarted = await t.api("/api/registry/groups/g/proc/restart", post({}));
      const again = (restarted.body["result"] as { members: Array<Record<string, unknown>> })
        .members;
      expect(again.find((m) => m["id"] === offId)).toMatchObject({
        ok: false,
        reason: "disabled",
        running: true,
      });
      expect(offChild?.signals).toEqual([]);
      expect(t.ops?.children.filter((c) => c.request.cwd === off)).toHaveLength(1);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("Home's boot starts nothing for a disabled harness whose active build autostarts", async () => {
    // Whatever path Home's boot takes to start a harness, it starts nothing for one its
    // operator disabled.
    let dir = "";
    const t = bootTestServer({
      now: () => NOW,
      prepare: ({ workspace }) => {
        dir = daemonHarnessAt(join(workspace, "harnesses", "boot-disabled"));
        const registry = openHangarRegistry({
          root: join(workspace, "registry"),
          env: { CREWHAUS_WATCHME_ROOT: join(workspace, "watchme") },
          now: () => NOW,
          onWarn: () => {},
        });
        registry.upsert({ dir, specName: "boot-disabled", target: "channel" });
        activateForBoot(dir);
        disable(dir);
      },
    });
    try {
      await t.server.ready;
      expect(existsSync(join(dir, ".crewhaus", "run", "daemon.json"))).toBe(false);
      expect(t.ops?.children.length).toBe(0);
    } finally {
      await t.stop();
    }
  }, 20_000);
});

/** A daemon harness at `dir`, as {@link daemonHarness} makes one. */
function daemonHarnessAt(dir: string): string {
  return makeFixtureHarness(dir, {
    specName: "boot-disabled",
    target: "channel",
    controlToken: STUB_TOKEN,
    bundle: { entry: "daemon.ts" },
  });
}

/** An active deployment of the build on disk that autostarts, written as activation does. */
function activateForBoot(dir: string): void {
  const taken = buildDigest(dir, { entry: "dist/daemon.ts" });
  if ("unreadable" in taken) throw new Error(taken.unreadable);
  const record = {
    id: "dep_01bootbootbootbootbootboot",
    artifact: {
      digest: taken.digest,
      shape: "channel",
      entry: "dist/daemon.ts",
      bootInputs: [],
    },
  };
  const file = join(dir, controlPaths(dir).deploymentsFile);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(
    file,
    `${JSON.stringify({ ...record, state: "prepared" })}\n${JSON.stringify({
      ...record,
      state: "active",
      activatedAt: new Date(NOW).toISOString(),
      autostart: true,
      gates: "not-run",
    })}\n`,
  );
}
