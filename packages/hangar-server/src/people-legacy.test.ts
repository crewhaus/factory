/**
 * A run's people mark on Home's session, transcript, raw file and run-detail routes: what
 * a run that read a person's records wrote reaches only a caller the people domain
 * releases it to, decided by the one check v1 makes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DomainChecker } from "@crewhaus/access-control";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { append, controlPaths, runsLedger } from "@crewhaus/control-records";
import {
  READ_CAPS,
  RUNS_PROJECTION,
  RUN_MODEL_MAX,
  projectOnce,
  recordRunSensitivity,
} from "@crewhaus/control-service";
import type { SupervisorEvent } from "@crewhaus/harness-supervisor";
import { bearer, signInFromBootLink } from "./__test__/browser";
import { logLine, makeFixtureHarness } from "./fixture";
import {
  LIVE_MARKS_REFRESH_MS,
  liveExecutionShown,
  peopleMarksOf,
  sessionWithheld,
  sessionsWithheldOf,
} from "./people-marks";
import { runEventStream } from "./runs";
import { type TestServer, bootTestServer } from "./testkit";

const AT = "2026-11-20T00:00:00.000Z";
const CANARY = "CANARY-NOTE-7731";
const SESSION = "sess_00000000000000c1";
const EVICTED = "sess_00000000000000c2";
const EXECUTION = "run_00000000000000c3";
const person = () => `home/person/${mintId("psn")}`;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function row(dir: string, id: string, state: string, more: Record<string, unknown> = {}): void {
  const written = append(runsLedger(dir), { id, state, at: AT, trigger: { kind: "api" }, ...more });
  if (!written.ok) throw new Error(written.reason);
}

async function register(t: TestServer, dir: string): Promise<string> {
  const res = await t.api("/api/harnesses", { method: "POST", body: JSON.stringify({ dir }) });
  return (res.body["entry"] as { id: string }).id;
}

/** A harness whose session, evicted summary and execution trace each hold the canary. */
function plantedHarness(t: TestServer, name: string): string {
  return makeFixtureHarness(join(t.harnessesRoot, name), {
    specName: name,
    sessions: [
      {
        id: SESSION,
        log: [
          logLine("user_message", { content: `tell me about ${CANARY}` }, AT),
          logLine("assistant_message", { content: [{ type: "text", text: CANARY }] }, AT),
        ],
      },
    ],
    sessionIndex: { [EVICTED]: { summarizedAt: AT, lastAnswer: CANARY } },
    runLogs: [
      {
        runId: EXECUTION,
        log: `${CANARY} in the prose\n`,
        events: [
          { kind: "tool_call_start", runId: "", timestamp: AT, note: CANARY },
          { kind: "turn_end", runId: EXECUTION, timestamp: AT, note: CANARY },
        ],
      },
    ],
  });
}

describe("a session or a run that read a person's records, on Home's own routes", () => {
  let allow = false;
  const people: DomainChecker = (request) =>
    allow && request.ref !== undefined
      ? { allow: true, grant: "test-people-rule" }
      : { allow: false, needs: request.permission, role: null };

  test("is refused, or left out, for a reader it is not released to, and served whole to one it is", async () => {
    const t = bootTestServer({ domains: { people } });
    try {
      const dir = plantedHarness(t, "people-legacy");
      const id = await register(t, dir);
      const [run, evictedRun] = [mintRunId(), mintRunId()];
      row(dir, run, "running", { session: SESSION, execution: EXECUTION });
      row(dir, evictedRun, "running", { session: EVICTED });
      for (const each of [run, evictedRun]) {
        expect(await recordRunSensitivity(dir, each, { peopleProjection: [person()] })).toEqual({
          ok: true,
        });
      }
      // The trace line its own run wrote carries that run's mark.
      appendFileSync(
        join(dir, ".crewhaus", "run", "logs", `${EXECUTION}.events.jsonl`),
        `${JSON.stringify({ kind: "tool_call_end", runId: run, timestamp: AT, note: CANARY })}\n`,
      );
      const owner = await signInFromBootLink(t.fetchRaw, t.server.bootPath as string);
      const get = async (path: string) => {
        const res = await t.fetchRaw(path, { headers: bearer(owner.session) });
        return { status: res.status, text: await res.text() };
      };
      const paths = {
        view: `/api/h/${id}/sessions/${SESSION}`,
        raw: `/api/h/${id}/sessions/${SESSION}?raw=1`,
        evicted: `/api/h/${id}/sessions/${EVICTED}`,
        list: `/api/h/${id}/sessions`,
        detail: `/api/h/${id}/runs/${EXECUTION}`,
        events: `/api/h/${id}/runs/${EXECUTION}/events`,
        file: `/api/h/${id}/inspect/raw?path=.crewhaus/sessions/${SESSION}.jsonl`,
        summary: `/api/h/${id}/inspect/raw?path=.crewhaus/sessions-index/${EVICTED}.json`,
      };

      allow = false;
      for (const path of [paths.view, paths.raw, paths.evicted, paths.file, paths.summary]) {
        const res = await get(path);
        expect([path, res.status]).toEqual([path, 403]);
        expect(JSON.parse(res.text)).toMatchObject({
          code: "forbidden",
          reason: "people_withheld",
          hidden: ["people"],
        });
        expect(res.text).not.toContain(CANARY);
      }
      for (const path of [paths.list, paths.detail, paths.events]) {
        const res = await get(path);
        expect([path, res.status]).toEqual([path, 200]);
        expect([path, res.text.includes(CANARY)]).toEqual([path, false]);
      }
      const list = JSON.parse((await get(paths.list)).text) as {
        sessions: Array<Record<string, unknown>>;
      };
      expect(list.sessions.find((s) => s["id"] === EVICTED)).toMatchObject({
        evicted: true,
        hidden: ["people"],
      });
      const detail = JSON.parse((await get(paths.detail)).text) as Record<string, unknown>;
      expect(detail["proseTail"]).toEqual([]);
      expect(detail["hidden"]).toEqual(["people"]);
      // Home's own key holds no people domain either.
      expect((await t.api(paths.view)).status).toBe(403);

      allow = true;
      for (const path of Object.values(paths)) {
        const res = await get(path);
        expect([path, res.status]).toEqual([path, 200]);
        expect([path, res.text.includes(CANARY)]).toEqual([path, true]);
      }
      const whole = JSON.parse((await get(paths.detail)).text) as Record<string, unknown>;
      expect((whole["events"] as unknown[]).length).toBe(3);
      expect(whole["hidden"]).toBeUndefined();
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a trace line of an unmarked run on a shared execution stays, and a marked run's goes", async () => {
    const t = bootTestServer();
    try {
      const dir = plantedHarness(t, "people-legacy-shared");
      const id = await register(t, dir);
      const [marked, plain] = [mintRunId(), mintRunId()];
      row(dir, plain, "running", { execution: EXECUTION });
      row(dir, marked, "running", { execution: EXECUTION });
      expect(await recordRunSensitivity(dir, marked, { peopleProjection: [person()] })).toEqual({
        ok: true,
      });
      appendFileSync(
        join(dir, ".crewhaus", "run", "logs", `${EXECUTION}.events.jsonl`),
        `${[
          { kind: "tool_call_end", runId: plain, timestamp: AT, note: "plain-line" },
          { kind: "tool_call_end", runId: marked, timestamp: AT, note: CANARY },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n")}\n`,
      );
      const res = await t.api(`/api/h/${id}/runs/${EXECUTION}`);
      expect(res.status).toBe(200);
      const notes = (res.body["events"] as Array<Record<string, unknown>>).map((e) => e["note"]);
      expect(notes).toEqual(["plain-line"]);
      expect(res.body["proseTail"]).toEqual([]);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a session of a run the run index cannot vouch for yet is refused as marked", async () => {
    const t = bootTestServer();
    try {
      const dir = plantedHarness(t, "people-legacy-unvouched");
      const id = await register(t, dir);
      row(dir, mintRunId(), "running", { session: SESSION });
      // More lines than a read folds without a saved projection, and no projection.
      const lines = Array.from({ length: READ_CAPS.maxLines + 1 }, () =>
        JSON.stringify({ id: mintRunId(), state: "succeeded", at: AT }),
      ).join("\n");
      appendFileSync(join(dir, controlPaths(dir).runsDir, "000001.jsonl"), `${lines}\n`);
      const res = await t.api(`/api/h/${id}/sessions/${SESSION}`);
      expect(res.status).toBe(403);
      expect(res.body["reason"]).toBe("people_withheld");
    } finally {
      await t.stop();
    }
  }, 20_000); // five thousand ledger lines folded; slow on a loaded runner

  test("a session no run of which read a person's records is served", async () => {
    const t = bootTestServer();
    try {
      const dir = plantedHarness(t, "people-legacy-plain");
      const id = await register(t, dir);
      row(dir, mintRunId(), "running", { session: SESSION });
      const res = await t.api(`/api/h/${id}/sessions/${SESSION}`);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).toContain(CANARY);
      expect(
        sessionWithheld({ hangarRoot: t.hangarRoot, now: Date.now }, undefined, id, dir, SESSION),
      ).toBe(false);
    } finally {
      await t.stop();
    }
  }, 20_000);
});

describe("every file and run a marked run's records reach", () => {
  let allow = false;
  const people: DomainChecker = (request) =>
    allow && request.ref !== undefined
      ? { allow: true, grant: "test-people-rule" }
      : { allow: false, needs: request.permission, role: null };
  const CHILD_SESSION = "sess_00000000000000c5";

  test("a sub-agent's conversation, a session's other files and a run's saved results are refused as its session is", async () => {
    const t = bootTestServer({ domains: { people } });
    try {
      const [parent, child] = [mintRunId(), mintRunId()];
      const dir = makeFixtureHarness(join(t.harnessesRoot, "people-legacy-files"), {
        specName: "people-legacy-files",
        sessions: [
          {
            id: SESSION,
            log: [
              logLine("run_stamp", { run: parent }, AT),
              logLine("user_message", { content: `tell me about ${CANARY}` }, AT),
            ],
          },
          {
            // A sub-agent's own conversation: its run has no rows, its stamp names its parent.
            id: CHILD_SESSION,
            log: [
              logLine("run_stamp", { run: child, parent }, AT),
              logLine("assistant_message", { content: [{ type: "text", text: CANARY }] }, AT),
            ],
          },
        ],
      });
      const id = await register(t, dir);
      row(dir, parent, "running", { session: SESSION });
      expect(await recordRunSensitivity(dir, parent, { peopleProjection: [person()] })).toEqual({
        ok: true,
      });
      const sessions = join(dir, ".crewhaus", "sessions");
      writeFileSync(join(sessions, `${SESSION}.events.jsonl`), `{"note":"${CANARY}"}\n`);
      const results = join(dir, ".crewhaus", "tool-results", parent);
      mkdirSync(results, { recursive: true });
      writeFileSync(join(results, "toolu_01.txt"), `${CANARY}\n`);
      symlinkSync(join("sessions", `${SESSION}.jsonl`), join(dir, ".crewhaus", "notes.txt"));
      const owner = await signInFromBootLink(t.fetchRaw, t.server.bootPath as string);
      const get = async (path: string) => {
        const res = await t.fetchRaw(path, { headers: bearer(owner.session) });
        return { status: res.status, text: await res.text() };
      };
      const raw = (path: string) => `/api/h/${id}/inspect/raw?path=${encodeURIComponent(path)}`;
      const paths = [
        `/api/h/${id}/sessions/${CHILD_SESSION}`,
        `/api/h/${id}/sessions/${CHILD_SESSION}?raw=1`,
        `/api/v1/harnesses/${id}/sessions/${CHILD_SESSION}/inspect`,
        raw(`.crewhaus/sessions/${CHILD_SESSION}.jsonl`),
        raw(`.crewhaus/sessions/${SESSION}.events.jsonl`),
        raw(`.crewhaus/tool-results/${parent}/toolu_01.txt`),
        raw(".crewhaus/notes.txt"),
      ];
      // A file system that folds case opens the same file under another spelling.
      const folds = existsSync(join(sessions, `${SESSION.toUpperCase()}.JSONL`));
      if (folds) {
        paths.push(
          raw(`.crewhaus/sessions/${SESSION}.JSONL`),
          raw(`.crewhaus/sessions/${SESSION.toUpperCase()}.jsonl`),
          raw(`.crewhaus/tool-results/${parent.toUpperCase()}/toolu_01.txt`),
        );
      }

      allow = false;
      for (const path of paths) {
        const res = await get(path);
        expect([path, res.status]).toEqual([path, 403]);
        expect(res.text).toContain("people_withheld");
        expect(res.text).not.toContain(CANARY);
      }
      allow = true;
      for (const path of paths) {
        const res = await get(path);
        expect([path, res.status]).toEqual([path, 200]);
        // The inspection explains a session; every other route serves its records.
        if (!path.startsWith("/api/v1/")) {
          expect([path, res.text.includes(CANARY)]).toEqual([path, true]);
        }
      }
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("a trace line naming a run that holds no rows of its execution carries the execution's mark", async () => {
    const t = bootTestServer();
    try {
      const dir = plantedHarness(t, "people-legacy-subagent");
      const id = await register(t, dir);
      const [marked, plain, subAgent] = [mintRunId(), mintRunId(), mintRunId()];
      row(dir, marked, "running", { execution: EXECUTION });
      row(dir, plain, "running", { execution: EXECUTION });
      expect(await recordRunSensitivity(dir, marked, { peopleProjection: [person()] })).toEqual({
        ok: true,
      });
      // A sub-agent's tool call on its own bus: a fresh run id, with no rows.
      appendFileSync(
        join(dir, ".crewhaus", "run", "logs", `${EXECUTION}.events.jsonl`),
        `${[
          { kind: "tool_call_start", runId: subAgent, timestamp: AT, note: CANARY },
          { kind: "tool_call_end", runId: plain, timestamp: AT, note: "plain-line" },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n")}\n`,
      );
      const res = await t.api(`/api/h/${id}/runs/${EXECUTION}`);
      expect(res.status).toBe(200);
      const notes = (res.body["events"] as Array<Record<string, unknown>>).map((e) => e["note"]);
      expect(notes).toEqual(["plain-line"]);
      const live = liveExecutionShown(
        { hangarRoot: t.hangarRoot, now: Date.now },
        undefined,
        id,
        dir,
        EXECUTION,
      );
      expect([
        live.event({ kind: "tool_call_start", runId: subAgent }),
        live.event({ kind: "tool_call_end", runId: plain }),
      ]).toEqual([false, true]);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("the sessions list and the session route decide a session shared with a run pushed out of the run index alike", async () => {
    const root = mkdtempSync(join(tmpdir(), "people-list-root-"));
    const harness = mkdtempSync(join(tmpdir(), "people-list-"));
    dirs.push(root, harness);
    const hrn = "hrn_0000000000000001";
    const t0 = Date.parse(AT);
    const [shared, plainOnly, pushedPlain] = [
      "sess_00000000000000d1",
      "sess_00000000000000d2",
      "sess_00000000000000d3",
    ];
    const [marked, unmarked] = [mintRunId({ now: t0 }), mintRunId({ now: t0 })];
    row(harness, marked, "running", { session: shared });
    expect(await recordRunSensitivity(harness, marked, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    row(harness, unmarked, "succeeded", { session: pushedPlain });
    const lines = Array.from({ length: RUN_MODEL_MAX + 1 }, () =>
      JSON.stringify({ id: mintRunId({ now: t0 + 1000 }), state: "succeeded", at: AT }),
    ).join("\n");
    appendFileSync(join(harness, controlPaths(harness).runsDir, "000001.jsonl"), `${lines}\n`);
    row(harness, mintRunId({ now: t0 + 2000 }), "succeeded", { session: shared });
    row(harness, mintRunId({ now: t0 + 2000 }), "succeeded", { session: plainOnly });
    await projectOnce({
      hangarRoot: root,
      harnesses: [{ id: hrn, dir: harness }],
      now: t0,
      projections: [RUNS_PROJECTION],
      caps: { maxLines: 50_000, maxBytes: 64 * 1024 * 1024 },
    });
    const deps = { hangarRoot: root, now: () => t0 };
    const listed = sessionsWithheldOf(deps, undefined, hrn, harness);
    // No transcript is left for any of them: each is decided as an evicted summary.
    expect([shared, plainOnly, pushedPlain].map((s) => listed(s, true))).toEqual([
      true,
      false,
      false,
    ]);
    expect(
      [shared, plainOnly, pushedPlain].map((s) =>
        sessionWithheld(deps, undefined, hrn, harness, s),
      ),
    ).toEqual([true, false, false]);
  }, 30_000); // twenty thousand ledger lines folded
});

describe("what a run that came from a marked run wrote", () => {
  test("a sub-agent's conversation goes by the run that started it, over a chain of any length", async () => {
    const t = bootTestServer();
    try {
      const [source, loop] = [mintRunId(), mintRunId()];
      const chain = Array.from({ length: 40 }, () => mintRunId());
      const dir = makeFixtureHarness(join(t.harnessesRoot, "people-legacy-chain"), {
        specName: "people-legacy-chain",
        sessions: [
          {
            id: SESSION,
            log: [
              ...chain.map((run, i) =>
                logLine("run_stamp", { run, parent: i === 0 ? loop : chain[i - 1] }, AT),
              ),
              logLine("assistant_message", { content: [{ type: "text", text: CANARY }] }, AT),
            ],
          },
        ],
      });
      const id = await register(t, dir);
      row(dir, source, "running");
      row(dir, loop, "running", { parent: source });
      const path = `/api/h/${id}/sessions/${SESSION}`;
      // Read by a chain of runs none of which reads people.
      const other = mintRunId();
      row(dir, other, "running");
      expect(await recordRunSensitivity(dir, other, { peopleProjection: [person()] })).toEqual({
        ok: true,
      });
      expect((await t.api(path)).status).toBe(200);
      expect(await recordRunSensitivity(dir, source, { peopleProjection: [person()] })).toEqual({
        ok: true,
      });
      const res = await t.api(path);
      expect([res.status, res.body["reason"]]).toEqual([403, "people_withheld"]);
      expect(JSON.stringify(res.body)).not.toContain(CANARY);
      const deps = { hangarRoot: t.hangarRoot, now: Date.now };
      const parents = new Map(chain.map((run, i) => [run, i === 0 ? loop : (chain[i - 1] ?? "")]));
      const { ownerOf } = peopleMarksOf(deps, undefined, id, dir);
      expect(ownerOf(chain.at(-1) as string, parents)).toBe(loop);
    } finally {
      await t.stop();
    }
  }, 20_000);

  test("the saved summary of a loop pushed out of the run index is withheld, in the list and on the route", async () => {
    const root = mkdtempSync(join(tmpdir(), "people-loop-root-"));
    const harness = mkdtempSync(join(tmpdir(), "people-loop-"));
    dirs.push(root, harness);
    const hrn = "hrn_0000000000000001";
    const t0 = Date.parse(AT);
    const [mine, plain] = ["sess_00000000000000e1", "sess_00000000000000e2"];
    const [source, loop, other] = [0, 1, 2].map((i) => mintRunId({ now: t0 + i })) as [
      string,
      string,
      string,
    ];
    row(harness, source, "running");
    expect(await recordRunSensitivity(harness, source, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    row(harness, loop, "succeeded", { parent: source, session: mine });
    row(harness, other, "succeeded", { session: plain });
    const lines = Array.from({ length: RUN_MODEL_MAX + 1 }, () =>
      JSON.stringify({ id: mintRunId({ now: t0 + 1000 }), state: "succeeded", at: AT }),
    ).join("\n");
    appendFileSync(join(harness, controlPaths(harness).runsDir, "000001.jsonl"), `${lines}\n`);
    await projectOnce({
      hangarRoot: root,
      harnesses: [{ id: hrn, dir: harness }],
      now: t0,
      projections: [RUNS_PROJECTION],
      caps: { maxLines: 50_000, maxBytes: 64 * 1024 * 1024 },
    });
    const deps = { hangarRoot: root, now: () => t0 };
    const listed = sessionsWithheldOf(deps, undefined, hrn, harness);
    expect([mine, plain].map((s) => listed(s, true))).toEqual([true, false]);
    expect([mine, plain].map((s) => sessionWithheld(deps, undefined, hrn, harness, s))).toEqual([
      true,
      false,
    ]);
  }, 30_000); // twenty thousand ledger lines folded
});

describe("a live run feed", () => {
  test("holds back a marked run's output, from the next read of the run index after its mark lands", async () => {
    const root = mkdtempSync(join(tmpdir(), "people-live-root-"));
    const harness = mkdtempSync(join(tmpdir(), "people-live-"));
    dirs.push(root, harness);
    const run = mintRunId();
    row(harness, run, "running", { execution: EXECUTION });
    let now = Date.parse(AT);
    const shown = liveExecutionShown(
      { hangarRoot: root, now: () => now },
      undefined,
      "hrn_0000000000000001",
      harness,
      EXECUTION,
    );
    let listener: ((event: SupervisorEvent) => void) | undefined;
    const response = runEventStream({
      harnessDir: harness,
      runId: EXECUTION,
      replay: {
        runId: EXECUTION,
        entry: null,
        live: true,
        events: [],
        eventsTruncated: false,
        proseTail: [],
      },
      live: true,
      subscribe: (fn) => {
        listener = fn;
        return () => undefined;
      },
      shown,
    });
    const output = (): void =>
      listener?.({
        type: "output",
        runId: EXECUTION,
        prose: CANARY,
        events: [
          { kind: "tool_call_start", runId: run, note: CANARY },
          { kind: "turn_end", runId: EXECUTION, note: CANARY },
        ],
      });
    output();
    expect(await recordRunSensitivity(harness, run, { peopleProjection: [person()] })).toEqual({
      ok: true,
    });
    // One read of the run index serves the frames inside its interval.
    output();
    now += LIVE_MARKS_REFRESH_MS;
    output();
    listener?.({
      type: "exit",
      runId: EXECUTION,
      classification: { disposition: "done", title: "exited" } as never,
    });
    const frames = (await response.text())
      .split("\n\n")
      .filter((block) => block.startsWith("event: output"))
      .map((block) => JSON.parse(block.split("\ndata: ")[1] as string) as Record<string, unknown>);
    expect(frames).toHaveLength(3);
    expect(frames.map((f) => [f["prose"] !== "", (f["events"] as unknown[]).length])).toEqual([
      [true, 2],
      [true, 2],
      [false, 0],
    ]);
    expect(frames[2]?.["hidden"]).toEqual(["people"]);
    expect(JSON.stringify(frames[2])).not.toContain(CANARY);
  });
});
