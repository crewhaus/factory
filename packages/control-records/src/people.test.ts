import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import * as safeFs from "@crewhaus/tool-safety/fs";
import { IN_PROPORTION, growth } from "./__test__/work";
import { _setIoTapForTest } from "./io";
import { append } from "./ledger";
import { controlPaths, runsLedger } from "./paths";
import {
  PEOPLE_MARKER,
  appendCarriedRun,
  appendTouchedChildren,
  appendTouchedFrom,
  appendTouchedRow,
  holdsPeopleRecords,
  mayHaveLostRecords,
  readTouchedConversation,
  readTouchedSessions,
  runStartersIn,
  startedByNothing,
  starterFilesIn,
  subAgentsStartedBy,
  summaryRunsOf,
  touchedAnswerOf,
  touchedUndetermined,
} from "./people";
import { removeTempDirs, snapshotTree, tempDir, tempFileCount } from "./test-helpers";

// A test that writes thousands of files removes them itself, inside its own time limit.
afterAll(removeTempDirs);

const GRANT = mintId("pgr");
const OTHER_GRANT = mintId("pgr");
const S1 = "sess_00000000000000a1";
const S2 = "sess_00000000000000a2";
const CHILD = "sess_00000000000000c1";
const GRANDCHILD = "sess_00000000000000c2";
const UNTOUCHED = "sess_00000000000000ff";

function touched(root: string, lines: readonly string[]): void {
  const file = join(root, controlPaths(root).peopleTouchedFile);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => `${line}\n`).join(""));
}

const row = (session: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ v: 1, at: "2026-11-20T00:00:00.000Z", session, grant: GRANT, rev: 1, ...extra });

describe("readTouchedSessions", () => {
  test("rows, the conversations their runs started, and a bad line counted", () => {
    const root = tempDir();
    const parentRun = mintId("run");
    const childRun = mintId("run");
    const grandchildRun = mintId("run");
    const otherRun = mintId("run");
    touched(root, [
      row(S1, { run: parentRun }),
      row(S2, { grant: OTHER_GRANT }),
      row("sess_not-an-id"),
      "not json",
    ]);
    const runs = runsLedger(root);
    append(runs, { id: parentRun, state: "running", session: S1 });
    append(runs, { id: childRun, state: "running", session: CHILD, parent: parentRun });
    append(runs, { id: grandchildRun, state: "running", session: GRANDCHILD, parent: childRun });
    append(runs, { id: otherRun, state: "running", session: UNTOUCHED });
    const all = readTouchedSessions(root);
    expect(all.sessions).toEqual([S1, S2, CHILD, GRANDCHILD].sort());
    expect(all.runs).toEqual([parentRun, childRun, grandchildRun].sort());
    // No row of the ledger names S2.
    const at = Date.parse("2026-11-20T00:00:00.000Z");
    expect(all.rowless).toEqual([{ id: S2, used: at }]);
    expect(all.unread).toBe(2);
    expect(all.truncated).toBe(false);
    const one = readTouchedSessions(root, { grants: [OTHER_GRANT] });
    expect(one.sessions).toEqual([S2]);
    expect(one.runs).toEqual([]);
    const early = mintId("run");
    touched(root, [row(S1, { run: early })]);
    expect(readTouchedSessions(root).rowless.map(({ id }) => id)).toEqual([early]);
    // The first use is the earliest of its rows, whatever their order.
    const time = (day: number) => `2026-11-${day}T00:00:00.000Z`;
    const rows = [23, 21, 22].map((day) => row(S1, { run: early, at: time(day) }));
    touched(root, [...rows, row(S2, { grant: OTHER_GRANT, at: time(25) })]);
    const used = (grants?: string[]) =>
      readTouchedSessions(root, grants === undefined ? {} : { grants }).rowless;
    expect(used([GRANT])).toEqual([{ id: early, used: Date.parse(time(21)) }]);
    // One time that can't be read leaves it unsaid.
    touched(root, [...rows, row(S1, { run: early, at: "today" })]);
    expect(used()).toEqual([{ id: early }]);
  });

  test("an absent file is no touched conversation, and a read writes nothing", () => {
    const root = tempDir();
    const before = snapshotTree(root);
    expect(readTouchedSessions(root)).toEqual({
      sessions: [],
      runs: [],
      rowless: [],
      unread: 0,
      truncated: false,
      lastUsed: new Map(),
    });
    touched(root, [row(S1)]);
    const seeded = snapshotTree(root);
    readTouchedSessions(root);
    expect(snapshotTree(root)).toEqual(seeded);
    expect(before).not.toEqual(seeded);
  });

  test("a link at the file is not followed", () => {
    const root = tempDir();
    const outside = join(tempDir(), "touched.jsonl");
    writeFileSync(outside, `${row(S1)}\n`);
    const file = join(root, controlPaths(root).peopleTouchedFile);
    mkdirSync(dirname(file), { recursive: true });
    symlinkSync(outside, file);
    const read = readTouchedSessions(root);
    expect(read.sessions).toEqual([]);
    expect(read.unread).toBe(1);
  });

  test("a link at the file leaves which conversations are touched undetermined", () => {
    const root = tempDir();
    const outside = join(tempDir(), "touched.jsonl");
    writeFileSync(outside, `${row(S1)}\n`);
    const file = join(root, controlPaths(root).peopleTouchedFile);
    mkdirSync(dirname(file), { recursive: true });
    symlinkSync(outside, file);
    expect(touchedUndetermined(readTouchedSessions(root))).toBe(true);
    expect(touchedUndetermined({ unread: 0, truncated: true })).toBe(true);
    const plain = tempDir();
    touched(plain, [row(S1)]);
    expect(touchedUndetermined(readTouchedSessions(plain))).toBe(false);
  });

  test("what a sub-agent's run started, known from its row alone, is touched, and what that one's log names", () => {
    const root = tempDir();
    const sessions = join(root, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    const log = (session: string, kind: string, payload: Record<string, unknown>) =>
      writeFileSync(
        join(sessions, `${session}.jsonl`),
        `${JSON.stringify({ kind, ts: Date.parse("2026-11-20T01:00:00.000Z"), payload })}\n`,
      );
    const [childRun, thirdRun] = [mintId("run"), mintId("run")];
    touched(root, [row(S1)]);
    log(S1, "sub_agent_start", { childSessionId: CHILD });
    // The sub-agent's run has a stamp in its log and no row; the run it started has a row.
    log(CHILD, "run_stamp", { run: childRun });
    append(runsLedger(root), { id: thirdRun, state: "running", session: S2, parent: childRun });
    log(S2, "sub_agent_start", { childSessionId: GRANDCHILD });
    const read = readTouchedSessions(root);
    expect(read.sessions).toEqual([S1, S2, CHILD, GRANDCHILD].sort());
    expect(read.runs).toEqual([childRun, thirdRun].sort());
    expect(touchedUndetermined(read)).toBe(false);
  });

  test("the sub-agents a touched conversation started, and theirs, are touched; a bad id is not", () => {
    const root = tempDir();
    touched(root, [row(S1)]);
    const sessions = join(root, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    const start = (child: string) =>
      JSON.stringify({
        kind: "sub_agent_start",
        payload: { name: "helper", childSessionId: child },
      });
    writeFileSync(
      join(sessions, `${S1}.jsonl`),
      [
        JSON.stringify({ kind: "user_message", payload: { content: "sub_agent_start" } }),
        start(CHILD),
        start("sess_../../x"),
        "",
      ].join("\n"),
    );
    // The child's own sub-agent, on a final line with no newline yet but whole.
    writeFileSync(join(sessions, `${CHILD}.jsonl`), start(GRANDCHILD));
    writeFileSync(join(sessions, `${UNTOUCHED}.jsonl`), `${start("sess_00000000000000ee")}\n`);
    const read = readTouchedSessions(root);
    expect(read.sessions).toEqual([S1, CHILD, GRANDCHILD].sort());
    expect(read.unread).toBe(0);
    // A session root given explicitly is the one read.
    const moved = join(root, "data", "sessions");
    mkdirSync(moved, { recursive: true });
    writeFileSync(join(moved, `${S1}.jsonl`), `${start(UNTOUCHED)}\n`);
    expect(readTouchedSessions(root, { sessionRoot: moved }).sessions).toEqual(
      [S1, UNTOUCHED].sort(),
    );
  });
});

describe("the run a touched row names as its parent", () => {
  const input = {
    at: "2026-11-20T00:00:00.000Z",
    session: CHILD,
    grant: GRANT,
    rev: 1,
    slot: "asker",
    purpose: "mail",
    domains: [],
    claims: 0,
  };

  test("is written and read, for the conversation and its run, when each row names one", async () => {
    const root = tempDir();
    const [run, parent, other] = [mintId("run"), mintId("run"), mintId("run")];
    const parents = () =>
      readTouchedSessions(root).rowless.map(({ id, parents }) => [id, parents] as const);
    expect(
      await appendTouchedRow(
        root,
        { ...input, run, parent },
        { sessionRoot: join(root, ".crewhaus", "sessions") },
      ),
    ).toBe(true);
    const both = (by: readonly string[] | undefined) =>
      [CHILD, run].sort().map((id) => [id, by] as const);
    expect(parents()).toEqual(both([parent]));
    expect(
      await appendTouchedRow(
        root,
        { ...input, run, parent: other },
        { sessionRoot: join(root, ".crewhaus", "sessions") },
      ),
    ).toBe(true);
    expect(parents()).toEqual(both([parent, other].sort()));
    expect(
      await appendTouchedRow(
        root,
        { ...input, run },
        { sessionRoot: join(root, ".crewhaus", "sessions") },
      ),
    ).toBe(true);
    expect(parents()).toEqual(both(undefined));
  });

  test("is an id of a run, or the row is refused, and one on disk can't be used", async () => {
    const root = tempDir();
    for (const parent of ["", "../x", S1]) {
      expect(
        await appendTouchedRow(
          root,
          { ...input, parent },
          { sessionRoot: join(root, ".crewhaus", "sessions") },
        ),
      ).toBe(false);
      touched(root, [row(CHILD, { parent })]);
      const read = readTouchedSessions(root);
      expect([read.sessions, read.unread]).toEqual([[], 1]);
      rmSync(join(root, ".crewhaus"), { recursive: true });
    }
  });
});

describe("session logs in more than one folder", () => {
  const start = (childSessionId: string) =>
    JSON.stringify({ kind: "sub_agent_start", payload: { childSessionId } });

  test("are joined: a sub-agent's own is followed in either, and one that can't be read counts", () => {
    const root = tempDir();
    touched(root, [row(S1)]);
    const [old, now] = [tempDir(), tempDir()];
    writeFileSync(join(old, `${S1}.jsonl`), `${start(CHILD)}\n`);
    writeFileSync(join(now, `${CHILD}.jsonl`), `${start(GRANDCHILD)}\n`);
    writeFileSync(join(old, `${S2}.jsonl`), '{"kind":"people_projected","payload":{}}\n');
    const read = readTouchedSessions(root, { sessionRoot: [now, old, join(old, "absent")] });
    expect(read.sessions).toEqual([S1, S2, CHILD, GRANDCHILD].sort());
    expect(touchedUndetermined(read)).toBe(false);
    // S2 used a profile, and no row says when.
    const at = Date.parse("2026-11-20T00:00:00.000Z");
    expect(new Map(read.rowless.map(({ id, used }) => [id, used]))).toEqual(
      new Map([
        [S1, at],
        [S2, undefined],
        [CHILD, undefined],
        [GRANDCHILD, undefined],
      ]),
    );
    rmSync(join(old, `${S2}.jsonl`));
    const timed = readTouchedSessions(root, { sessionRoot: [now, old] }).rowless;
    expect(timed.map(({ id, used }) => [id, used])).toEqual(
      [S1, CHILD, GRANDCHILD].sort().map((id) => [id, at]),
    );
    const { starts, unread } = runStartersIn([now, old]);
    expect([...starts.keys()].sort()).toEqual([CHILD, GRANDCHILD].sort());
    expect(unread).toBe(0);
    writeFileSync(join(now, `${S2}.jsonl`), '{"kind":"sub_agent_start",\n{}\n');
    expect(runStartersIn([old, now]).unread).toBe(1);
    expect(readTouchedSessions(root, { sessionRoot: [] }).sessions).toEqual([S1]);
  });
});

describe("a use that only a conversation's log records", () => {
  const RUNS = ["a1", "a2", "a3"].map((end) => `run_00000000000000${end}`) as [
    string,
    string,
    string,
  ];
  const line = (kind: string, ts: unknown, payload: unknown) =>
    JSON.stringify({ ts, kind, payload });
  const stamp = (run: string) => line("run_stamp", 1, { run });
  const use = (ts: unknown, grant: string = GRANT) => line("people_projected", ts, { grant });
  const read = (lines: readonly string[], grants?: readonly string[]) => {
    const root = tempDir();
    touched(root, []);
    append(runsLedger(root), { id: RUNS[1], state: "running", session: S1 });
    mkdirSync(join(root, ".crewhaus", "sessions"), { recursive: true });
    const log = join(root, ".crewhaus", "sessions", `${S1}.jsonl`);
    writeFileSync(log, lines.map((each) => `${each}\n`).join(""));
    const { sessions, runs, rowless, unread } = readTouchedSessions(root, {
      ...(grants !== undefined ? { grants } : {}),
    });
    return { sessions, runs, rowless, unread };
  };

  test("is of the run of the nearest stamp above it, at its own time", () => {
    const [quiet, noted, other] = RUNS;
    const lines = [
      stamp(quiet),
      use(50),
      use(40),
      use(45),
      stamp(noted),
      use("1970-01-01T00:00:00.060Z"),
    ];
    expect(read([...lines, stamp(other), use(70, OTHER_GRANT)], [GRANT])).toEqual({
      sessions: [S1],
      // The last one carried it on: what it used is another grant's.
      runs: [quiet, noted, other],
      // The conversation is not one of them: a row names it, and each use has its run.
      rowless: [
        { id: quiet, used: 40 },
        { id: other, used: 40 },
      ],
      unread: 0,
    });
    // One time that can't be read leaves it unsaid.
    expect(read([stamp(quiet), use(50), use(undefined)]).rowless).toEqual([{ id: quiet }]);
  });

  test("leaves the conversation itself to be placed when no stamp says its run", () => {
    const [quiet, noted] = RUNS;
    for (const above of [
      [],
      [stamp("not a run")],
      [stamp(quiet), stamp("not a run")],
      [stamp(quiet), '{"kind":"run_stamp",'],
    ]) {
      expect([above, read([...above, use(50), stamp(noted)])]).toEqual([
        above,
        {
          sessions: [S1],
          runs: [noted],
          rowless: [{ id: S1, used: 50, unstamped: true }],
          unread: 0,
        },
      ]);
    }
    // A line that may be a use, and can't be read, is one that is missing.
    expect(read([stamp(noted), '{"kind":"people_projected",']).unread).toBe(1);
  });
});

describe("the runs that carried a touched conversation on", () => {
  const [FIRST, NOTED, LATER, LAST] = ["b1", "b2", "b3", "b4"].map(
    (end) => `run_00000000000000${end}`,
  ) as [string, string, string, string];
  const line = (kind: string, ts: unknown, payload: unknown) =>
    JSON.stringify({ ts, kind, payload });
  const stamp = (run: string, ts: unknown, parent?: string) =>
    line("run_stamp", ts, { run, ...(parent !== undefined ? { parent } : {}) });
  const use = (ts: number, more: Record<string, unknown> = { grant: GRANT, rev: 1 }) =>
    line("people_projected", ts, more);
  const at = (ms: number) => new Date(ms).toISOString();
  const DAMAGED = '{"kind":"run_stamp",';
  /** What is read of a harness with these touched rows and these logs, by conversation. */
  const read = (
    rows: readonly string[],
    logs: Readonly<Record<string, readonly string[]>>,
    ledger: readonly Readonly<Record<string, unknown>>[] = [],
  ) => {
    const root = tempDir();
    touched(root, rows);
    for (const each of ledger) append(runsLedger(root), { state: "running", ...each });
    mkdirSync(join(root, ".crewhaus", "sessions"), { recursive: true });
    for (const [session, lines] of Object.entries(logs)) {
      const log = join(root, ".crewhaus", "sessions", `${session}.jsonl`);
      writeFileSync(log, lines.map((each) => `${each}\n`).join(""));
    }
    const { runs, rowless, unread } = readTouchedSessions(root);
    expect(unread).toBe(0);
    return { runs, rowless };
  };
  const noted = row(S1, { run: NOTED, at: at(50) });
  const ledger = [{ id: NOTED, session: S1 }];

  test("are those its own log has a stamp of from its first use on, each from then", () => {
    const [before, own] = [stamp(FIRST, 10), stamp(NOTED, 40)];
    // By a row of its use, by a line of it, and with a time that can't be read.
    expect(
      read([noted], { [S1]: [before, own, stamp(LATER, 50), stamp(LAST, 90)] }, ledger),
    ).toEqual({
      runs: [NOTED, LATER, LAST],
      rowless: [
        { id: LATER, used: 50 },
        { id: LAST, used: 90 },
      ],
    });
    expect(read([], { [S1]: [before, own, use(50), stamp(LATER, 45)] }, ledger)).toEqual({
      runs: [NOTED, LATER],
      rowless: [{ id: LATER, used: 50 }],
    });
    expect(read([noted], { [S1]: [own, stamp(LATER, undefined)] }, ledger).rowless).toEqual([
      { id: LATER, used: 50 },
    ]);
    // Its stamps say what started it, unless one of them doesn't.
    const by = (...parents: (string | undefined)[]) =>
      read(
        [noted],
        { [S1]: [own, ...parents.map((parent) => stamp(LATER, 60, parent))] },
        ledger,
      ).rowless.map(({ parents }) => parents);
    expect([by(LAST, FIRST), by(LAST, undefined), by("not a run")]).toEqual([
      [[FIRST, LAST]],
      [undefined],
      [undefined],
    ]);
    // Its run has a row too: that says where it ran.
    const both = [...ledger, { id: LATER, session: S1 }];
    expect(read([noted], { [S1]: [own, stamp(LATER, 60)] }, both).rowless).toEqual([]);
  });

  test("a later stamp that can't be read leaves the conversation to be placed", () => {
    const own = stamp(NOTED, 40);
    const unplaced = [{ id: S1, used: 50, unstamped: true as const }];
    for (const lines of [
      [own, DAMAGED],
      [own, stamp("not a run", 60)],
      [own, use(50), DAMAGED],
    ]) {
      expect([lines, read([noted], { [S1]: lines }, ledger)]).toEqual([
        lines,
        { runs: [NOTED], rowless: unplaced },
      ]);
    }
    // One from before says nothing of who carried it on.
    expect(read([noted], { [S1]: [stamp("not a run", 10), own] }, ledger).rowless).toEqual([]);
  });

  test("in a conversation that was started from one that used a profile too", () => {
    const child = line("sub_agent_start", 55, { childSessionId: CHILD });
    const rowless = [{ id: LATER, used: 60 }];
    // By its parent's log, and by the run ledger.
    expect(
      read([noted], { [S1]: [stamp(NOTED, 40), child], [CHILD]: [stamp(LATER, 60)] }, ledger),
    ).toEqual({ runs: [NOTED, LATER], rowless: [...rowless, { id: CHILD, used: 50 }] });
    const started = { id: FIRST, session: CHILD, parent: NOTED };
    expect(read([noted], { [CHILD]: [stamp(LATER, 60)] }, [...ledger, started])).toEqual({
      runs: [FIRST, NOTED, LATER],
      rowless,
    });
    // One that used a profile itself later may hold its starter's from the first use on.
    const late = row(CHILD, { run: LAST, at: at(80) });
    const [held, both] = [
      { id: LAST, session: CHILD },
      { id: LATER, used: 60 },
    ];
    const logs = { [S1]: [stamp(NOTED, 40), child], [CHILD]: [stamp(LATER, 60), stamp(LAST, 70)] };
    expect(read([noted, late], logs, [...ledger, held]).rowless).toEqual([both]);
    const { [CHILD]: its } = logs;
    const alone = [{ [CHILD]: its }, [...ledger, held]] as const;
    expect(read([noted, late], ...alone).rowless).toEqual([]);
    const linked = [...ledger, { ...held, parent: NOTED }];
    expect(read([noted, late], { [CHILD]: its }, linked).rowless).toEqual([both]);
    // What such a run started is touched as well.
    const next = { id: LAST, session: GRANDCHILD, parent: LATER };
    expect(read([noted], { [S1]: [stamp(LATER, 60)] }, [...ledger, next]).runs).toEqual([
      NOTED,
      LATER,
      LAST,
    ]);
    expect(read([noted], { [CHILD]: [stamp(LATER, 60)] }, [...ledger, started, next]).runs).toEqual(
      [FIRST, NOTED, LATER, LAST],
    );
  });

  test("a use with no stamp above it is of the run its row names", () => {
    const told = { runs: [NOTED], rowless: [] };
    const unplaced = [{ id: S1, used: 50, unstamped: true as const }];
    const rev = { grant: GRANT, rev: 1 };
    const naming = (more: Record<string, unknown>) =>
      row(S1, { run: NOTED, at: at(50), ...rev, ...more });
    expect(read([naming({})], { [S1]: [use(50), use(80)] }, ledger)).toEqual(told);
    // Another revision or grant, a row from after it, and one with no time that can be read.
    for (const [rows, uses] of [
      [[naming({})], [use(60, { grant: GRANT, rev: 2 })]],
      [[naming({})], [use(60, { grant: OTHER_GRANT, rev: 1 })]],
      [[naming({})], [use(60, { rev: 1 })]],
      [[naming({}), naming({ rev: 2, at: at(70) })], [use(60, { grant: GRANT, rev: 2 })]],
    ] as const) {
      expect([uses, read(rows, { [S1]: uses }, ledger).rowless]).toEqual([uses, unplaced]);
    }
    const untimed = read([naming({ at: "today" })], { [S1]: [use(60)] }, ledger).rowless;
    expect(untimed).toEqual([{ id: S1, unstamped: true }]);
    // Nor one that names what started the conversation, and no run.
    const started = naming({ run: undefined, parent: LAST });
    expect(read([started], { [S1]: [use(60)] }, ledger).rowless).toEqual([
      { id: S1, used: 50, parents: [LAST], unstamped: true },
    ]);
    // A stamp above the line says the run, whatever the row names.
    const stamped = read([naming({})], { [S1]: [stamp(LATER, 40), use(60)] }, ledger);
    expect(stamped.rowless).toEqual([{ id: LATER, used: 60 }]);
    // Another conversation's row says nothing of it.
    const other = read([row(S2, { run: NOTED, at: at(50), ...rev })], { [S1]: [use(60)] }, ledger);
    expect(other.rowless.map(({ id }) => id)).toEqual([S1, S2]);
  });
});

test("the cap on logs read for sub-agents counts the logs that are there, each once, over the whole walk", () => {
  const ids = Array.from({ length: 4098 }, (_, n) => `sess_${n.toString(16).padStart(16, "0")}`);
  const [first, [found = "", ...theirs]] = [ids.slice(0, 2049), ids.slice(2049)];
  const root = tempDir();
  try {
    touched(
      root,
      first.map((each) => row(each)),
    );
    // The second folder is there and empty at first.
    const [now, old] = [tempDir(), tempDir()];
    const read = () => readTouchedSessions(root, { sessionRoot: [now, old] });
    const log = (session: string, lines: readonly unknown[] = [], dir = now) =>
      writeFileSync(
        join(dir, `${session}.jsonl`),
        lines.map((each) => `${JSON.stringify(each)}\n`).join(""),
      );
    for (const each of first) log(each);
    // One started a sub-agent, whose run started another conversation, which only a row tells:
    // it is found once the logs were asked, and its own log in a second round.
    const run = mintId("run");
    const ts = Date.parse("2026-11-20T01:00:00.000Z");
    const child = `sess_${"f".repeat(16)}`;
    log(ids[0] as string, [{ kind: "sub_agent_start", payload: { childSessionId: child } }]);
    log(child, [{ kind: "run_stamp", ts, payload: { run } }]);
    append(runsLedger(root), { id: mintId("run"), state: "running", session: found, parent: run });
    log(found);
    expect([read().sessions.length, read().truncated]).toEqual([2051, false]);
    log(
      found,
      theirs.map((childSessionId) => ({ kind: "sub_agent_start", payload: { childSessionId } })),
    );
    // In the other folder, so that neither holds more logs than the cap.
    for (const each of theirs) log(each, [], old);
    expect(read().truncated).toBe(true);
  } finally {
    removeTempDirs();
  }
}, 20_000); // writes and removes 4099 files

test("a use that no row tells of is not hidden by a later one that a row does tell of", () => {
  const root = tempDir();
  const run = mintId("run");
  touched(root, [row(S1, { run })]);
  append(runsLedger(root), { id: run, state: "running", session: S1 });
  const sessions = join(root, ".crewhaus", "sessions");
  mkdirSync(sessions, { recursive: true });
  const use = (grant: string, hour: number) =>
    JSON.stringify({
      kind: "people_projected",
      ts: Date.parse(`2026-11-20T0${hour}:00:00.000Z`),
      payload: { grant, rev: 1 },
    });
  const placed = (...lines: string[]) => {
    writeFileSync(join(sessions, `${S1}.jsonl`), lines.map((line) => `${line}\n`).join(""));
    return readTouchedSessions(root).rowless.map(({ id, unstamped }) => [id, unstamped]);
  };
  expect(placed(use(GRANT, 1))).toEqual([]);
  expect(placed(use(OTHER_GRANT, 1), use(GRANT, 2))).toEqual([[S1, true]]);
});

describe("startedByNothing", () => {
  const RUN = "run_00000000000000a1";
  const line = (kind: string, payload: unknown): string => JSON.stringify({ kind, payload });
  const stamp = (more: Record<string, unknown> = {}) => line("run_stamp", { run: RUN, ...more });
  const said = line("user_message", { content: "run_stamp" });
  const tools = line("toolset", {});

  test("only a transcript that begins with a run's stamp that names no parent", () => {
    const answers = (...folders: (readonly string[] | undefined)[]) => {
      const roots = folders.map((lines) => {
        const dir = tempDir();
        if (lines !== undefined) {
          writeFileSync(join(dir, `${S1}.jsonl`), lines.map((each) => `${each}\n`).join(""));
        }
        return dir;
      });
      return startedByNothing(roots, S1);
    };
    expect(answers([tools, "", stamp(), said])).toBe(true);
    // What comes after it is not asked.
    expect(answers([stamp(), "{", stamp({ parent: RUN })])).toBe(true);
    for (const lines of [
      undefined,
      [],
      [tools],
      [said, stamp()],
      [line("assistant_message", {}), stamp()],
      [stamp({ parent: "run_00000000000000a2" })],
      [stamp({ parent: null })],
      [stamp({ run: "x" })],
      ["{", stamp()],
    ]) {
      expect([lines, answers(lines)]).toEqual([lines, false]);
    }
    // In two folders, neither may say otherwise.
    expect(answers(undefined, [stamp()])).toBe(true);
    expect(answers([stamp()], [said])).toBe(false);
    expect(startedByNothing(tempDir(), "../x")).toBe(false);
  });

  test("or one whose stamp names a job's root run", () => {
    const [job, talk] = ["run_00000000000000a2", "run_00000000000000a3"];
    const isJob = (run: string) => run === job;
    for (const [parent, expected] of [
      [job, true],
      [talk, false],
      [null, false],
    ] as const) {
      const dir = tempDir();
      writeFileSync(join(dir, `${S1}.jsonl`), `${stamp({ parent })}\n`);
      expect([parent, startedByNothing(dir, S1, isJob)]).toEqual([parent, expected]);
    }
  });

  test("a link in the log's place is not followed", () => {
    const [dir, outside] = [tempDir(), join(tempDir(), "log.jsonl")];
    writeFileSync(outside, `${stamp()}\n`);
    symlinkSync(outside, join(dir, `${S1}.jsonl`));
    expect(startedByNothing(dir, S1)).toBe(false);
  });
});

describe("one touched rule", () => {
  const projected = (root: string, session: string, grant = GRANT): void => {
    const dir = join(root, ".crewhaus", "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${session}.jsonl`),
      `${JSON.stringify({ kind: "user_message", payload: { text: "hi" } })}\n${JSON.stringify({
        kind: "people_projected",
        payload: { projectionId: "p1", slot: "asker", grant, rev: 1, claimRefs: [] },
      })}\n`,
    );
  };

  const peopleDir = (root: string): void => {
    mkdirSync(join(root, ".crewhaus", "run", "control", "people"), { recursive: true });
  };

  test("a log with a people_projected line and no row is touched", () => {
    const root = tempDir();
    peopleDir(root);
    projected(root, S1);
    projected(root, S2, OTHER_GRANT);
    expect(readTouchedSessions(root).sessions).toEqual([S1, S2]);
    expect(readTouchedSessions(root, { grants: [OTHER_GRANT] }).sessions).toEqual([S2]);
  });

  test("a line that runs over many chunks is read back whole, and each of its pieces copied once", () => {
    const root = tempDir();
    peopleDir(root);
    projected(root, S1);
    const file = join(root, ".crewhaus", "sessions", `${S2}.jsonl`);
    const long = 9 * 1024 * 1024 + 7;
    const of = (grant: string): string =>
      JSON.stringify({ kind: "people_projected", payload: { grant, note: "n".repeat(long) } });
    // The first line ends inside a chunk, and the last one has no newline yet.
    writeFileSync(file, `${of(GRANT)}\n${of(OTHER_GRANT)}`);
    const joined: number[] = [];
    const concat = Buffer.concat.bind(Buffer);
    const spied = spyOn(Buffer, "concat").mockImplementation(((
      parts: readonly Uint8Array[],
      total?: number,
    ) => {
      const out = concat(parts, total);
      joined.push(out.length);
      return out;
    }) as typeof Buffer.concat);
    try {
      expect(readTouchedSessions(root, { grants: [OTHER_GRANT] })).toMatchObject({
        sessions: [S2],
        unread: 0,
        truncated: false,
      });
    } finally {
      spied.mockRestore();
    }
    // Two lines, each put together once, with room for one more reading of the log.
    expect(joined.reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(4 * (long + 1024));
  });

  test("a harness with no people records reads no log, past the log cap too, and is determined", () => {
    const root = tempDir();
    const dir = join(root, ".crewhaus", "sessions");
    mkdirSync(dir, { recursive: true });
    const line = `${JSON.stringify({ kind: "user_message", payload: { text: "hi" } })}\n`;
    try {
      for (let i = 0; i < 4097; i += 1) {
        writeFileSync(join(dir, `sess_${i.toString(16).padStart(16, "0")}.jsonl`), line);
      }
      // A line no harness without people records writes: were the logs read, it would count.
      projected(root, S1);
      const read = readTouchedSessions(root);
      expect(read).toEqual({
        sessions: [],
        runs: [],
        rowless: [],
        unread: 0,
        truncated: false,
        lastUsed: new Map(),
      });
      expect(touchedUndetermined(read)).toBe(false);
    } finally {
      removeTempDirs();
    }
  }, 20_000); // writes and removes 4097 files

  test("with people records, the same harness's logs are read", () => {
    const root = tempDir();
    peopleDir(root);
    projected(root, S1);
    expect(readTouchedSessions(root).sessions).toEqual([S1]);
  });

  test("a harness holds people records once its people directory is there as anything at all, in both layouts", () => {
    const root = tempDir();
    const people = dirname(controlPaths(root).peopleTouchedFile);
    const inState = people.replace(/^\.crewhaus[\\/]/, "");
    expect(inState).not.toBe(people);
    for (const [layout, rel] of [
      [undefined, people],
      ["harness", people],
      ["state", inState],
    ] as const) {
      for (const as of ["absent", "directory", "file"] as const) {
        const at = tempDir();
        if (as === "directory") mkdirSync(join(at, rel), { recursive: true });
        if (as === "file") {
          mkdirSync(dirname(join(at, rel)), { recursive: true });
          writeFileSync(join(at, rel), "");
        }
        const options = layout === undefined ? {} : { layout };
        const before = snapshotTree(at);
        expect([layout, as, holdsPeopleRecords(at, options)]).toEqual([
          layout,
          as,
          as !== "absent",
        ]);
        expect(snapshotTree(at)).toEqual(before);
      }
    }
    // A session folder that is not there says nothing.
    expect(holdsPeopleRecords(root, { sessionRoot: join(root, "logs") })).toBe(false);
  });

  test("a walk the depth cap ends while it still finds children is truncated", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    const chain = Array.from({ length: 10 }, () => mintId("run"));
    touched(root, [row(S1, { run: chain[0] })]);
    append(runs, { id: chain[0], state: "running", session: S1 });
    for (let i = 1; i < chain.length; i += 1) {
      append(runs, { id: chain[i], state: "running", parent: chain[i - 1] });
    }
    const read = readTouchedSessions(root);
    expect(read.truncated).toBe(true);
    expect(touchedUndetermined(read)).toBe(true);
  });

  test("each conversation is dated by the newest of its rows and its runs, in either order", () => {
    const [early, middle, late] = [18, 20, 25].map((day) => `2026-11-${day}T00:00:00.000Z`) as [
      string,
      string,
      string,
    ];
    // The ledger is read newest first, so each order of its rows is one of these.
    for (const [first, last, rows, newest] of [
      [middle, late, [early, middle], late],
      [late, middle, [middle, early], late],
      [early, middle, [late, early], late],
      [early, middle, [early, late], late],
    ] as const) {
      const root = tempDir();
      const [run, childRun] = [mintId("run"), mintId("run")];
      touched(root, [
        ...rows.map((at) => row(S1, { run, at })),
        row(S2, { at: late }),
        row(UNTOUCHED, { grant: OTHER_GRANT }),
      ]);
      const runs = runsLedger(root);
      append(runs, { id: run, state: "running", session: S1, at: first });
      // A run's last row does not name its conversation.
      append(runs, { id: run, state: "succeeded", at: last });
      append(runs, { id: childRun, state: "running", session: CHILD, parent: run, at: middle });
      const read = readTouchedSessions(root, { grants: [GRANT] });
      expect(read.sessions).toEqual([S1, S2, CHILD]);
      // One with a row alone has no time: a row is no sign that nothing came later.
      expect(read.lastUsed).toEqual(
        new Map([
          [S1, Date.parse(newest)],
          [CHILD, Date.parse(middle)],
        ]),
      );
    }
  });

  test("a sub-agent's conversation is dated by the newest line that starts it", () => {
    const root = tempDir();
    touched(root, [row(S1)]);
    const sessions = join(root, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    const start = (child: string, ts: unknown) =>
      `${JSON.stringify({ ts, kind: "sub_agent_start", payload: { childSessionId: child } })}\n`;
    writeFileSync(
      join(sessions, `${S1}.jsonl`),
      start(CHILD, 2000) + start(CHILD, 1000) + start(S2, "soon"),
    );
    writeFileSync(join(sessions, `${CHILD}.jsonl`), start(GRANDCHILD, 3000));
    const read = readTouchedSessions(root);
    expect(read.sessions).toEqual([S1, S2, CHILD, GRANDCHILD].sort());
    expect(read.lastUsed).toEqual(
      new Map([
        [CHILD, 2000],
        [GRANDCHILD, 3000],
      ]),
    );
  });

  test("what conversations known already started is found with them, and their runs", () => {
    const root = tempDir();
    const run = mintId("run");
    append(runsLedger(root), { id: run, state: "running", session: S1 });
    const sessions = join(root, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, `${S1}.jsonl`),
      `${JSON.stringify({ kind: "sub_agent_start", payload: { childSessionId: CHILD } })}\n`,
    );
    expect(readTouchedSessions(root, { grants: [GRANT] }).sessions).toEqual([]);
    const known = readTouchedSessions(root, { grants: [GRANT], sessions: [S1, "sess_../x"] });
    expect([known.sessions, known.runs]).toEqual([[S1, CHILD], [run]]);
  });

  test("a run only a stamp names is one of a conversation known already, and nothing dates its use", () => {
    const root = tempDir();
    touched(root, [row(S2, { run: mintId("run") })]);
    const [first, later] = [mintId("run"), mintId("run")];
    const sessions = join(root, ".crewhaus", "sessions");
    mkdirSync(sessions, { recursive: true });
    const stamp = (run: string, ts: number) =>
      `${JSON.stringify({ ts, kind: "run_stamp", payload: { run } })}\n`;
    writeFileSync(join(sessions, `${S1}.jsonl`), stamp(first, 1000) + stamp(later, 2000));
    const known = readTouchedSessions(root, { grants: [OTHER_GRANT], sessions: [S1] });
    expect([known.sessions, known.runs]).toEqual([[S1], [first, later].sort()]);
    expect(known.rowless.find(({ id }) => id === S1)).toEqual({ id: S1 });
  });

  test("a chain inside the cap is not truncated", () => {
    const root = tempDir();
    const runs = runsLedger(root);
    const chain = Array.from({ length: 3 }, () => mintId("run"));
    touched(root, [row(S1, { run: chain[0] })]);
    append(runs, { id: chain[0], state: "running", session: S1 });
    for (let i = 1; i < chain.length; i += 1) {
      append(runs, { id: chain[i], state: "running", parent: chain[i - 1] });
    }
    expect(readTouchedSessions(root).truncated).toBe(false);
  });

  test("the seam's row is the shape the reader parses", async () => {
    const root = tempDir();
    const run = mintId("run");
    expect(
      await appendTouchedRow(
        root,
        {
          at: "2026-12-01T00:00:00.000Z",
          session: S1,
          run,
          grant: GRANT,
          rev: 2,
          slot: "asker",
          purpose: "communication",
          domains: ["communication"],
          claims: 3,
          subjectRef: "ab".repeat(16),
        },
        { sessionRoot: join(root, ".crewhaus", "sessions") },
      ),
    ).toBe(true);
    const read = readTouchedSessions(root, { grants: [GRANT] });
    expect(read.sessions).toEqual([S1]);
    expect(read.unread).toBe(0);
    expect(
      await appendTouchedRow(
        root,
        {
          ...{ at: "x", session: "bad", grant: GRANT, rev: 1 },
          slot: "a",
          purpose: "b",
          domains: [],
          claims: 0,
        },
        { sessionRoot: join(root, ".crewhaus", "sessions") },
      ),
    ).toBe(false);
  });
});

describe("runStartersIn: who started each run and each child conversation", () => {
  const RUN = "run_00000000000000a1";
  const NEXT = "run_00000000000000a2";
  const KID = "run_00000000000000c1";
  const line = (kind: string, payload: unknown): string => JSON.stringify({ ts: 1, kind, payload });
  const stamp = (run: string, parent?: string): string =>
    line("run_stamp", { run, ...(parent !== undefined ? { parent } : {}) });
  const child = (childRunId: string, childSessionId: string): string =>
    line("sub_agent_start", { name: "helper", childRunId, childSessionId });
  /** A folder of session logs, each a list of lines. */
  function logs(of: Readonly<Record<string, readonly string[]>>): string {
    const dir = tempDir();
    for (const [session, lines] of Object.entries(of)) {
      writeFileSync(join(dir, `${session}.jsonl`), lines.map((each) => `${each}\n`).join(""));
    }
    return dir;
  }

  test("a stamp's parent, and a child line under the nearest stamp above it", () => {
    const found = runStartersIn(
      logs({
        [S1]: [stamp(RUN), stamp(NEXT), child(KID, CHILD)],
        [CHILD]: [stamp(KID, NEXT)],
      }),
    );
    // One start, recorded by both conversations.
    expect(found.starts.get(KID)).toEqual([
      { run: NEXT, session: S1 },
      { run: NEXT, session: CHILD },
    ]);
    expect(found.starts.get(CHILD)).toEqual([{ run: NEXT, session: S1 }]);
    expect(found.starts.has(RUN)).toBe(false);
    expect(found.stamps.get(RUN)).toEqual({ sessions: [S1], first: true });
    expect(found.stamps.get(KID)).toEqual({ sessions: [CHILD], first: false });
    expect([found.unread, found.truncated]).toEqual([0, false]);
  });

  test("a child line alone names its start, and one with no run above it the conversation", () => {
    const found = runStartersIn(
      logs({
        [S1]: [stamp(RUN), child(KID, CHILD)],
        [S2]: [child(NEXT, GRANDCHILD), stamp(RUN)],
      }),
    );
    expect(found.starts.get(KID)).toEqual([{ run: RUN, session: S1 }]);
    expect(found.stamps.has(KID)).toBe(false);
    expect(found.starts.get(NEXT)).toEqual([{ session: S2 }]);
    expect(found.stamps.get(RUN)?.sessions).toEqual([S1, S2]);
    // Such a line is the only word on where a run ran whose own log is gone.
    expect([...found.ranIn]).toEqual([
      [KID, [CHILD]],
      [NEXT, [GRANDCHILD]],
    ]);
  });

  test("what the lines repeat is said once, and costs what the lines are", async () => {
    const twice = runStartersIn(
      logs({
        [S1]: [stamp(RUN), child(KID, CHILD), stamp(RUN), child(KID, CHILD), child(KID, S2)],
      }),
    );
    expect(twice.starts.get(KID)).toEqual([{ run: RUN, session: S1 }]);
    expect(twice.stamps.get(RUN)?.sessions).toEqual([S1]);
    expect(twice.ranIn.get(KID)).toEqual([CHILD, S2]);
    // One conversation that a run of its own started each time.
    const grows = await growth((size) => {
      const each = Array.from(
        { length: size },
        (_, i) => `run_${i.toString(16).padStart(16, "0")}`,
      );
      const dir = logs({ [S1]: each.flatMap((run) => [stamp(run), child(KID, CHILD)]) });
      return () => expect(runStartersIn(dir).starts.get(CHILD)).toHaveLength(size);
    }, 100);
    expect(grows).toBeLessThan(IN_PROPORTION);
  }, 60_000);

  test("a child on a federated peer is left out, and so is an id of no shape", () => {
    const found = runStartersIn(
      logs({
        [S1]: [
          stamp(RUN),
          child("fedrun_abc1", "fedsess_abc1"),
          child("not a run", "../sessions"),
          stamp("not a run"),
          child(KID, CHILD),
          stamp(NEXT, "not a run"),
        ],
      }),
    );
    expect([...found.starts.keys()].sort()).toEqual([KID, CHILD].sort());
    // The stamp above names no run, so the conversation started it.
    expect(found.starts.get(KID)).toEqual([{ session: S1 }]);
    // A parent that is there and can't be read is not "nothing started it".
    expect(found.stamps.get(NEXT)).toEqual({ sessions: [S1], first: false });
  });

  test("a log that is a link is not opened; a damaged line counts; a torn last one waits", () => {
    const outside = join(tempDir(), "log.jsonl");
    writeFileSync(outside, `${stamp(RUN)}\n`);
    const dir = logs({ [S2]: [`${stamp(NEXT).slice(0, -2)}`, stamp(NEXT)] });
    symlinkSync(outside, join(dir, `${S1}.jsonl`));
    appendFileSync(join(dir, `${S2}.jsonl`), stamp(KID, NEXT).slice(0, -3));
    const found = runStartersIn(dir);
    expect([...found.stamps.keys()]).toEqual([NEXT]);
    expect(found.unread).toBe(2);
    expect(found.truncated).toBe(false);
  });

  test("no folder is no start, and past the log cap the answer says it is cut", () => {
    const none = runStartersIn(join(tempDir(), "absent"));
    expect([none.starts.size, none.stamps.size, none.unread, none.truncated]).toEqual([
      0,
      0,
      0,
      false,
    ]);
    const dir = tempDir();
    try {
      for (let i = 0; i < 4097; i += 1) {
        writeFileSync(join(dir, `sess_${i.toString(16).padStart(16, "0")}.jsonl`), "");
      }
      expect(runStartersIn(dir).truncated).toBe(true);
    } finally {
      removeTempDirs();
    }
  }, 20_000); // writes and removes 4097 files
});

describe("runStartersIn: a conversation whose log is gone, by its saved summary", () => {
  const RUN = "run_00000000000000a1";
  const KID = "run_00000000000000c1";
  /** A folder of saved summaries, each as given. */
  function saved(of: Readonly<Record<string, unknown>>): string {
    const dir = tempDir();
    for (const [session, summary] of Object.entries(of)) {
      const text = typeof summary === "string" ? summary : JSON.stringify(summary);
      writeFileSync(join(dir, `${session}.json`), text);
    }
    return dir;
  }
  const asLog = (session: string, stamps: readonly unknown[]): string => {
    const dir = tempDir();
    const lines = stamps.map((payload) => `${JSON.stringify({ kind: "run_stamp", payload })}\n`);
    writeFileSync(join(dir, `${session}.jsonl`), lines.join(""));
    return dir;
  };

  test("the files it is read from are the same until one is added, removed or changed, and none is opened", () => {
    const [logs, second, index] = [tempDir(), tempDir(), saved({ [CHILD]: { runs: [] } })];
    writeFileSync(join(logs, `${S1}.jsonl`), "{}\n");
    const opened: string[] = [];
    _setIoTapForTest({ open: (path) => opened.push(path) });
    try {
      const files = () => starterFilesIn([logs, second], { summaries: [index] });
      const seen = [files()];
      const changes: readonly (() => void)[] = [
        () => appendFileSync(join(logs, `${S1}.jsonl`), "{}\n"),
        () => writeFileSync(join(logs, `${CHILD}.jsonl`), ""),
        () => writeFileSync(join(second, `${S1}.jsonl`), ""),
        () => appendFileSync(join(index, `${CHILD}.json`), " "),
        () => writeFileSync(join(index, `${S1}.json`), "{}"),
        () => rmSync(join(index, `${CHILD}.json`)),
        () => rmSync(join(logs, `${S1}.jsonl`)),
        () => rmSync(second, { recursive: true }),
        // A file where a folder was can't be listed.
        () => writeFileSync(second, ""),
      ];
      for (const change of changes) {
        change();
        seen.push(files());
        expect(files()).toBe(seen.at(-1) as string);
      }
      // A file of another name is none of them.
      writeFileSync(join(logs, "notes.txt"), "");
      expect(files()).toBe(seen.at(-1) as string);
      expect([new Set(seen).size, opened]).toEqual([1 + changes.length, []]);
      expect(starterFilesIn([logs, second])).not.toBe(files());
    } finally {
      _setIoTapForTest(undefined);
    }
  });

  test("answers as the stamps of that log would", () => {
    const runs = [{ run: KID, parent: RUN }, { run: RUN }];
    const found = runStartersIn(tempDir(), { summaries: saved({ [CHILD]: { runs } }) });
    expect(found.starts.get(KID)).toEqual([{ run: RUN, session: CHILD }]);
    expect(found.stamps.get(KID)).toEqual({ sessions: [CHILD], first: false });
    expect(found.stamps.get(RUN)).toEqual({ sessions: [CHILD], first: true });
    expect(found).toEqual(runStartersIn(asLog(CHILD, runs)));
  });

  test("a start that names no run of this harness is no start, and not that nothing started it", () => {
    for (const parent of ["", "fedrun_abc1"]) {
      const runs = [{ run: KID, parent }];
      const found = runStartersIn(tempDir(), { summaries: saved({ [CHILD]: { runs } }) });
      expect([parent, found.starts.size, found.unread]).toEqual([parent, 0, 0]);
      expect(found.stamps.get(KID)).toEqual({ sessions: [CHILD], first: false });
      expect(found).toEqual(runStartersIn(asLog(CHILD, runs)));
    }
    const peer = saved({ [CHILD]: { runs: [{ run: "fedrun_abc1", parent: RUN }] } });
    expect(runStartersIn(tempDir(), { summaries: peer }).stamps.size).toBe(0);
  });

  test("a log that is there is asked itself, in whichever folder it is", () => {
    const summaries = saved({ [CHILD]: { runs: [{ run: KID, parent: RUN }] } });
    const here = asLog(CHILD, [{ run: KID }]);
    for (const roots of [here, [tempDir(), here]]) {
      const found = runStartersIn(roots, { summaries });
      expect([found.starts.size, found.stamps.get(KID)?.first]).toEqual([0, true]);
    }
  });

  test("a log that is there and says nothing of its runs leaves that to the summary", () => {
    const summaries = saved({ [CHILD]: { runs: [{ run: KID, parent: RUN }] } });
    const event = (kind: string, payload: unknown) => `${JSON.stringify({ kind, payload })}\n`;
    for (const text of [
      "",
      event("user_feedback", { rating: { thumbs: "up" } }),
      event("run_stamp", {}),
      event("run_stamp", { run: "fedrun_abc1" }),
    ]) {
      const dir = tempDir();
      writeFileSync(join(dir, `${CHILD}.jsonl`), text);
      const found = runStartersIn(dir, { summaries });
      expect([text, found.starts.get(KID)]).toEqual([text, [{ run: RUN, session: CHILD }]]);
    }
  });

  test("every folder of summaries is read, and what they say of one conversation is joined", () => {
    const [own, theirs] = [
      saved({ [CHILD]: { runs: [{ run: KID, parent: RUN }] } }),
      saved({
        [CHILD]: { runs: [{ run: KID, parent: "run_00000000000000a2" }] },
        [S1]: { runs: "x" },
      }),
    ];
    const summaries = [own, join(tempDir(), "absent"), theirs];
    const found = runStartersIn(tempDir(), { summaries });
    expect(found.starts.get(KID)?.map((start) => start.run)).toEqual([RUN, "run_00000000000000a2"]);
    expect([found.unread, found.truncated]).toEqual([1, false]);
  });

  test("past what they may hold together no more of them are read, and the answer says so", () => {
    const summaries = tempDir();
    try {
      const add = (i: number) => {
        const path = join(summaries, `sess_${i.toString(16).padStart(16, "0")}.json`);
        writeFileSync(path, "");
        truncateSync(path, 1024 * 1024);
      };
      const read = () => {
        // Each one read is one that holds no summary.
        const { unread, truncated } = runStartersIn(tempDir(), { summaries });
        return [unread, truncated];
      };
      for (let i = 0; i < 64; i += 1) add(i);
      expect(read()).toEqual([64, false]);
      for (let i = 64; i < 70; i += 1) add(i);
      expect(read()).toEqual([64, true]);
    } finally {
      removeTempDirs();
    }
  }, 60_000); // reads 64 MiB

  test("one that can't be read whole counts, and one that names no runs doesn't", () => {
    const outside = join(tempDir(), "summary.json");
    writeFileSync(outside, JSON.stringify({ runs: [{ run: KID, parent: RUN }] }));
    const summaries = saved({
      [S1]: { outcome: "an earlier release's" },
      [S2]: { runs: "x" },
      [UNTOUCHED]: "{",
      "not a session": { runs: "x" },
    });
    writeFileSync(join(summaries, `${CHILD}.json`), "");
    truncateSync(join(summaries, `${CHILD}.json`), 1024 * 1024 + 1);
    symlinkSync(outside, join(summaries, `${GRANDCHILD}.json`));
    const found = runStartersIn(tempDir(), { summaries });
    expect([found.unread, found.truncated, found.starts.size]).toEqual([4, false, 0]);
    const none = runStartersIn(tempDir(), { summaries: join(tempDir(), "absent") });
    expect([none.unread, none.truncated]).toEqual([0, false]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a folder of them that can't be listed counts",
    () => {
      const summaries = saved({ [CHILD]: { runs: [{ run: KID, parent: RUN }] } });
      chmodSync(summaries, 0o000);
      try {
        const found = runStartersIn(tempDir(), { summaries });
        expect([found.unread, found.starts.size]).toEqual([1, 0]);
      } finally {
        chmodSync(summaries, 0o700);
      }
    },
  );

  test("past its own cap the answer says it is cut, and one whose log has a stamp takes no place", () => {
    const summaries = tempDir();
    const [logs, held] = [tempDir(), "sess_ffffffffffffffff"];
    try {
      const stamp = { kind: "run_stamp", payload: { run: RUN } };
      writeFileSync(join(logs, `${held}.jsonl`), `${JSON.stringify(stamp)}\n`);
      writeFileSync(join(summaries, `${held}.json`), "{}");
      const name = (i: number) => `sess_${i.toString(16).padStart(16, "0")}.json`;
      for (let i = 0; i < 16_384; i += 1) writeFileSync(join(summaries, name(i)), "{}");
      expect(runStartersIn(logs, { summaries }).truncated).toBe(false);
      writeFileSync(join(summaries, name(16_384)), "{}");
      expect(runStartersIn(logs, { summaries }).truncated).toBe(true);
      // Which conversations used a profile is told however many summaries there are.
      const root = tempDir();
      touched(root, [row(S1)]);
      const read = readTouchedSessions(root, { summaries: () => [summaries] });
      expect([read.sessions, read.untold, touchedUndetermined(read)]).toEqual([
        [S1],
        undefined,
        false,
      ]);
    } finally {
      removeTempDirs();
    }
  }, 120_000); // writes, reads three times and removes 16,386 files
});

test("summaryRunsOf: what a summary says of its runs, and whether that is all of it", () => {
  const RUN = "run_00000000000000a1";
  expect(summaryRunsOf({ outcome: "x" })).toEqual({ runs: [], whole: true });
  expect(summaryRunsOf({ runs: [] })).toEqual({ runs: [], whole: true });
  const good = [{ run: RUN, parent: "" }, { run: RUN }];
  expect(summaryRunsOf({ runs: good })).toEqual({ runs: good, whole: true });
  for (const bad of [null, "x", 1, {}, { run: "nope" }, { run: RUN, parent: 7 }]) {
    expect(summaryRunsOf({ runs: [{ run: RUN }, bad] })).toEqual({
      runs: [{ run: RUN }],
      whole: false,
    });
  }
  for (const bad of ["x", null, {}]) expect(summaryRunsOf({ runs: bad }).whole).toBe(false);
  for (const bad of [undefined, null, [], "x"]) expect(summaryRunsOf(bad).whole).toBe(false);
});

/** One conversation's log under a harness's own session root. */
function log(root: string, session: string, events: readonly unknown[]): string {
  const sessions = join(root, ".crewhaus", "sessions");
  mkdirSync(sessions, { recursive: true });
  const file = join(sessions, `${session}.jsonl`);
  writeFileSync(file, events.map((event) => `${JSON.stringify(event)}\n`).join(""));
  return file;
}
const projected = (grant: string, over: Record<string, unknown> = {}) => ({
  kind: "people_projected",
  payload: { projectionId: "prj", grant, rev: 2, slot: "asker", purpose: "mail", ...over },
});
const started = (session: string, run?: string) => ({
  kind: "sub_agent_start",
  payload: {
    name: "helper",
    childSessionId: session,
    ...(run !== undefined ? { childRunId: run } : {}),
  },
});
const NOT_TOUCHED = { touched: false, undetermined: false, uses: [], notes: new Map() };

describe("readTouchedConversation", () => {
  test("its rows and its own log's lines, the newest of each grant", () => {
    const root = tempDir();
    touched(root, [
      row(S1, { slot: "asker", purpose: "mail", domains: ["communication"] }),
      row(S2, { grant: OTHER_GRANT }),
      row(S1, { rev: 3, claims: 4 }),
    ]);
    log(root, S1, [projected(GRANT), projected(OTHER_GRANT)]);
    expect(readTouchedConversation(root, S1)).toEqual({
      touched: true,
      undetermined: false,
      uses: [
        { grant: GRANT, rev: 3 },
        { grant: OTHER_GRANT, rev: 2, slot: "asker", purpose: "mail" },
      ],
      notes: expect.any(Map),
    });
    expect(readTouchedConversation(root, S2).uses).toEqual([{ grant: OTHER_GRANT, rev: 1 }]);
  });

  test("every note its lines name, by grant; none for a grant with no line, or with one that doesn't say", () => {
    const root = tempDir();
    const line = (grant: string, claimRefs: unknown) => ({
      kind: "people_projected",
      payload: { grant, claimRefs },
    });
    const third = mintId("pgr");
    touched(root, [row(S1), row(S1, { grant: OTHER_GRANT }), row(S1, { grant: third })]);
    log(root, S1, [
      line(GRANT, ["pcl_a", "pcl_b"]),
      line(GRANT, ["pcl_b", "pcl_c"]),
      line(OTHER_GRANT, ["pcl_d"]),
      line(OTHER_GRANT, "pcl_e"),
      line(OTHER_GRANT, ["pcl_f"]),
    ]);
    const { uses, notes } = readTouchedConversation(root, S1);
    expect(uses.map((use) => use.grant)).toEqual([GRANT, OTHER_GRANT, third]);
    expect(notes).toEqual(new Map([[GRANT, new Set(["pcl_a", "pcl_b", "pcl_c"])]]));
    log(root, S2, [line(GRANT, [])]);
    expect(readTouchedConversation(root, S2).notes).toEqual(new Map([[GRANT, new Set()]]));
  });

  test("a conversation neither names is not touched, a reply that says the word included", () => {
    const root = tempDir();
    touched(root, [row(S1)]);
    log(root, UNTOUCHED, [{ kind: "user_message", payload: { content: "people_projected" } }]);
    expect(readTouchedConversation(root, UNTOUCHED)).toEqual(NOT_TOUCHED);
    expect(readTouchedConversation(root, CHILD)).toEqual(NOT_TOUCHED);
    expect(readTouchedConversation(root, "../../etc/passwd")).toEqual(NOT_TOUCHED);
  });

  test("a row or a line that names no grant is a use of one that can't be told", () => {
    const root = tempDir();
    touched(root, [row(S1, { grant: undefined }), row(S2)]);
    expect(readTouchedConversation(root, S1)).toMatchObject({ touched: true, uses: [{ rev: 1 }] });
    log(root, S2, [projected("pgr_not-an-id")]);
    const uses = readTouchedConversation(root, S2).uses;
    expect(uses.map((use) => use.grant)).toEqual([GRANT, undefined]);
  });

  test("what can't be read whole counts as touched", () => {
    const undetermined = { touched: true, undetermined: true, uses: [], notes: new Map() };
    const file = (root: string) => join(root, controlPaths(root).peopleTouchedFile);
    const badLine = tempDir();
    touched(badLine, ["not a row"]);
    const linked = tempDir();
    touched(linked, []);
    rmSync(file(linked));
    symlinkSync(join(tempDir(), "elsewhere.jsonl"), file(linked));
    const folder = tempDir();
    mkdirSync(file(folder), { recursive: true });
    const ownLog = tempDir();
    touched(ownLog, [row(S2)]);
    writeFileSync(log(ownLog, S1, []), '{"kind":"people_projected",\n{}\n');
    for (const root of [badLine, linked, folder, ownLog]) {
      expect(readTouchedConversation(root, S1)).toEqual(undetermined);
    }
  });

  test("a harness that holds no people records has its logs left alone, a linked state folder's too", () => {
    const plain = tempDir();
    log(plain, S1, [projected(GRANT)]);
    const before = snapshotTree(plain);
    expect(readTouchedConversation(plain, S1)).toEqual(NOT_TOUCHED);
    expect(snapshotTree(plain)).toEqual(before);
    // `.crewhaus` on another disk.
    const outside = tempDir();
    log(outside, S1, [projected(GRANT)]);
    const linked = tempDir();
    symlinkSync(join(outside, ".crewhaus"), join(linked, ".crewhaus"));
    expect(readTouchedConversation(linked, S1)).toEqual(NOT_TOUCHED);
    // With people records in it, they can't be read through the link.
    touched(outside, [row(S2)]);
    const read = readTouchedConversation(linked, UNTOUCHED);
    expect([read.touched, read.undetermined]).toEqual([true, true]);
  });

  test("the session root is the harness's own when it moved", () => {
    const root = tempDir();
    touched(root, [row(S2)]);
    const moved = tempDir();
    writeFileSync(join(moved, `${S1}.jsonl`), `${JSON.stringify(projected(GRANT))}\n`);
    expect(readTouchedConversation(root, S1).touched).toBe(false);
    expect(readTouchedConversation(root, S1, { sessionRoot: moved }).touched).toBe(true);
  });
});

describe("subAgentsStartedBy", () => {
  test("each sub-agent below a conversation with the run its log names, and none that ran elsewhere", () => {
    const root = tempDir();
    const [run, grandchildRun] = [mintRunId(), mintRunId()];
    log(root, S1, [
      started(CHILD, run),
      started("fedsess_0011", "fedrun_0011"),
      started(S2, "../../x"),
    ]);
    log(root, CHILD, [started(GRANDCHILD, grandchildRun)]);
    const sessions = join(root, ".crewhaus", "sessions");
    expect(subAgentsStartedBy(sessions, S1)).toEqual({
      started: [
        { session: CHILD, run },
        { session: S2 },
        { session: GRANDCHILD, run: grandchildRun },
      ],
      unread: 0,
      truncated: false,
    });
    writeFileSync(join(sessions, `${CHILD}.jsonl`), '{"kind":"sub_agent_start",\n{}\n');
    expect(subAgentsStartedBy(sessions, S1).unread).toBe(1);
    expect(subAgentsStartedBy(join(root, "nowhere"), S1).started).toEqual([]);
  });

  test("each names the run that started it: the nearest stamp's above its line, or none", () => {
    const root = tempDir();
    const sessions = join(root, ".crewhaus", "sessions");
    const [first, second, run, below] = [mintRunId(), mintRunId(), mintRunId(), mintRunId()];
    const stamp = (of: unknown) => ({ kind: "run_stamp", payload: { run: of } });
    const parents = () =>
      new Map(subAgentsStartedBy(sessions, S1).started.map((each) => [each.session, each.parent]));
    log(root, S1, [stamp(first), stamp(second), started(CHILD, run), stamp(first)]);
    log(root, CHILD, [stamp(run), started(GRANDCHILD, below)]);
    expect(parents()).toEqual(
      new Map([
        [CHILD, second],
        [GRANDCHILD, run],
      ]),
    );
    // A stamp of no run of this harness is not the one above it, and hides no sub-agent.
    for (const other of ["../../x", "fedrun_0011", undefined]) {
      log(root, S1, [stamp(first), stamp(other), started(CHILD, run)]);
      expect([other, parents().get(CHILD)]).toEqual([other, undefined]);
    }
    const lines = [stamp(first), "torn", started(CHILD, run)].map((line) => JSON.stringify(line));
    writeFileSync(
      join(sessions, `${S1}.jsonl`),
      `${lines.join("\n").replace('"torn"', '{"kind":"run_stamp",')}\n`,
    );
    expect(parents()).toEqual(
      new Map([
        [CHILD, undefined],
        [GRANDCHILD, run],
      ]),
    );
    expect(subAgentsStartedBy(sessions, S1).unread).toBe(0);
    // Two lines that name one sub-agent and not the same start leave it unsaid.
    log(root, S1, [stamp(first), started(CHILD, run), stamp(second), started(CHILD, run)]);
    expect(subAgentsStartedBy(sessions, S1).started[0]).toEqual({ session: CHILD, run });
  });
});

describe("appendTouchedChildren", () => {
  const rowsIn = (root: string) =>
    readFileSync(join(root, controlPaths(root).peopleTouchedFile), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const use = { grant: GRANT, rev: 2, slot: "asker", purpose: "mail", domains: ["communication"] };

  test("one row for each sub-agent under each use, and the readers count each as touched", async () => {
    const root = tempDir();
    const run = mintRunId();
    const uses = [use, { grant: OTHER_GRANT }];
    const children = [{ session: CHILD, run }, { session: GRANDCHILD }];
    expect(
      await appendTouchedChildren(root, uses, children, {
        sessionRoot: join(root, ".crewhaus", "sessions"),
      }),
    ).toBe(true);
    const at = expect.any(String);
    expect(rowsIn(root)).toEqual([
      { v: 1, at, session: CHILD, run, ...use, claims: 0 },
      { v: 1, at, session: GRANDCHILD, ...use, claims: 0 },
      { v: 1, at, session: CHILD, run, grant: OTHER_GRANT, claims: 0 },
      { v: 1, at, session: GRANDCHILD, grant: OTHER_GRANT, claims: 0 },
    ]);
    const read = readTouchedSessions(root, { grants: [OTHER_GRANT] });
    expect([read.sessions, read.runs]).toEqual([[CHILD, GRANDCHILD].sort(), [run]]);
    expect(touchedUndetermined(read)).toBe(false);
  });

  test("a row names the run that started the sub-agent, and none when that is no run's id", async () => {
    const root = tempDir();
    const [run, parent] = [mintRunId(), mintRunId()];
    const children = [
      { session: CHILD, run, parent },
      { session: GRANDCHILD, parent: "run-1" },
      { session: S2, parent: "fedrun_0011" },
    ];
    expect(
      await appendTouchedChildren(root, [use, { grant: OTHER_GRANT }], children, {
        sessionRoot: join(root, ".crewhaus", "sessions"),
      }),
    ).toBe(true);
    expect(rowsIn(root).map((each) => [each["session"], each["parent"]])).toEqual([
      ...[1, 2].flatMap(() => [
        [CHILD, parent],
        [GRANDCHILD, undefined],
        [S2, undefined],
      ]),
    ]);
    const { rowless, unread } = readTouchedSessions(root);
    const byId = new Map(rowless.map((each) => [each.id, each.parents]));
    expect([CHILD, run, GRANDCHILD].map((id) => byId.get(id))).toEqual([
      [parent],
      [parent],
      undefined,
    ]);
    expect(unread).toBe(0);
  });

  test("a sub-agent the file names under the grant gets no second row", async () => {
    const root = tempDir();
    const run = mintRunId();
    const bytes = () => readFileSync(join(root, controlPaths(root).peopleTouchedFile), "utf8");
    expect(
      await appendTouchedChildren(root, [use], [{ session: CHILD, run }], {
        sessionRoot: join(root, ".crewhaus", "sessions"),
      }),
    ).toBe(true);
    const once = bytes();
    // Named twice in one call, and again under a later revision.
    const again = [
      { session: CHILD, run },
      { session: CHILD, run },
    ];
    expect(
      await appendTouchedChildren(root, [{ ...use, rev: 9 }], again, {
        sessionRoot: join(root, ".crewhaus", "sessions"),
      }),
    ).toBe(true);
    expect(bytes()).toBe(once);
    // Another grant, and a run the file does not name, are rows of their own.
    expect(
      await appendTouchedChildren(root, [{ grant: OTHER_GRANT }], again, {
        sessionRoot: join(root, ".crewhaus", "sessions"),
      }),
    ).toBe(true);
    expect(
      await appendTouchedChildren(root, [use], [{ session: CHILD, run: mintRunId() }], {
        sessionRoot: join(root, ".crewhaus", "sessions"),
      }),
    ).toBe(true);
    expect(rowsIn(root)).toHaveLength(3);
  });

  test("with no use known, the row names no grant and is still read", async () => {
    const root = tempDir();
    expect(
      await appendTouchedChildren(root, [], [{ session: CHILD }], {
        sessionRoot: join(root, ".crewhaus", "sessions"),
      }),
    ).toBe(true);
    expect(rowsIn(root)).toEqual([{ v: 1, at: expect.any(String), session: CHILD, claims: 0 }]);
    expect(readTouchedSessions(root).sessions).toEqual([CHILD]);
  });

  test("no sub-agent writes nothing", async () => {
    const root = tempDir();
    expect(
      await appendTouchedChildren(root, [use], [], {
        sessionRoot: join(root, ".crewhaus", "sessions"),
      }),
    ).toBe(true);
    expect(readdirSync(root)).toEqual([]);
  });

  test("an id of the wrong shape, a link at the file and a lock that can't be taken each answer false", async () => {
    const root = tempDir();
    const child = { session: CHILD, run: mintRunId() };
    expect(
      await appendTouchedChildren(root, [use], [child, { session: "fedsess_1" }], {
        sessionRoot: join(root, ".crewhaus", "sessions"),
      }),
    ).toBe(false);
    expect(
      await appendTouchedChildren(root, [use], [{ ...child, run: "../x" }], {
        sessionRoot: join(root, ".crewhaus", "sessions"),
      }),
    ).toBe(false);
    expect(
      await appendTouchedChildren(root, [{ grant: "pgr_x" }], [child], {
        sessionRoot: join(root, ".crewhaus", "sessions"),
      }),
    ).toBe(false);
    expect(readdirSync(root)).toEqual([]);

    const linked = tempDir();
    const outside = join(tempDir(), "touched.jsonl");
    writeFileSync(outside, "");
    touched(linked, []);
    rmSync(join(linked, controlPaths(linked).peopleTouchedFile));
    symlinkSync(outside, join(linked, controlPaths(linked).peopleTouchedFile));
    expect(
      await appendTouchedChildren(linked, [use], [child], {
        sessionRoot: join(linked, ".crewhaus", "sessions"),
      }),
    ).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe("");

    const held = tempDir();
    mkdirSync(join(held, controlPaths(held).lockFile), { recursive: true });
    expect(
      await appendTouchedChildren(held, [use], [child], {
        sessionRoot: join(held, ".crewhaus", "sessions"),
      }),
    ).toBe(false);
    expect(existsSync(join(held, controlPaths(held).peopleTouchedFile))).toBe(false);
  });
});

// Last in the file: the hook at the top has bun's five seconds for all that is left here.
describe("appendTouchedFrom", () => {
  const other = row(UNTOUCHED, { run: mintRunId() });
  const linesIn = (root: string): string[] =>
    readFileSync(join(root, controlPaths(root).peopleTouchedFile), "utf8")
      .trim()
      .split("\n");
  const sessionsOf = (root: string) => readTouchedSessions(root).sessions;

  test("adds each row that is not here, and a row for each it knows of without one, once", async () => {
    const [from, to] = [tempDir(), tempDir()];
    const mine = [row(S1, { run: mintRunId(), slot: "asker" }), other];
    touched(from, mine);
    // One started by it, and one whose use only its log says.
    log(from, S1, [started(CHILD)]);
    log(from, S2, [projected(GRANT)]);
    touched(to, [other]);
    for (const _ of [1, 2]) {
      expect(await appendTouchedFrom(to, join(from, ".crewhaus"))).toBe(true);
      expect(linesIn(to).slice(0, 2)).toEqual([other, mine[0] as string]);
      expect(
        linesIn(to)
          .slice(2)
          .map((line) => JSON.parse(line).session)
          .sort(),
      ).toEqual([CHILD, S2].sort());
      expect(sessionsOf(to)).toEqual([S1, S2, CHILD, UNTOUCHED].sort());
      expect(touchedUndetermined(readTouchedSessions(to))).toBe(false);
    }
    expect(linesIn(from)).toEqual(mine);
  });

  test("ties each run there to its conversation, by whatever record says it", async () => {
    const at = Date.parse("2026-11-20T01:00:00.000Z");
    const ids = Array.from({ length: 9 }, () => mintId("run"));
    const [root = "", mid = "", own = "", later = "", kid = ""] = ids;
    const [quiet = "", helper = "", saved = "", moved = ""] = ids.slice(5);
    const [GONE, MOVED] = ["sess_00000000000000d1", "sess_00000000000000d2"];
    const from = tempDir();
    touched(from, [row(S1, { run: own })]);
    const stamped = (run: string, parent?: string) => ({
      kind: "run_stamp",
      ts: at,
      payload: { run, parent },
    });
    // Two starts above the first run, a later one of the same conversation, and what that
    // started: one in a conversation of its own, one in none that is on record.
    for (const each of [
      { id: root },
      { id: mid, parent: root },
      { id: own, session: S1, parent: mid },
      { id: later, session: S1 },
      { id: kid, session: CHILD, parent: later },
      { id: quiet, parent: kid },
    ]) {
      append(runsLedger(from), { state: "running", ...each });
    }
    // Known by a line of its log, by a saved summary alone, and by a log in another folder.
    log(from, CHILD, [stamped(kid, later), started(GRANDCHILD, helper)]);
    const summaries = join(from, ".crewhaus", "sessions-index");
    mkdirSync(summaries);
    writeFileSync(
      join(summaries, `${GONE}.json`),
      JSON.stringify({ outcome: "x", runs: [{ run: saved, parent: kid }] }),
    );
    const elsewhere = join(from, ".crewhaus", "older", "logs");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, `${MOVED}.jsonl`), `${JSON.stringify(stamped(moved, kid))}\n`);
    // A file of the run ledger has the name of one that is here, so that one never comes in.
    const to = tempDir();
    append(runsLedger(to), { id: mintId("run"), state: "running", session: UNTOUCHED });
    for (const _ of [1, 2]) {
      expect(await appendTouchedFrom(to, join(from, ".crewhaus"))).toBe(true);
      const said = linesIn(to).map((line) => JSON.parse(line));
      const tied = said.map(({ session, run, parent }) => [session, run, parent]);
      expect(tied.slice(0, 1)).toEqual([[S1, own, undefined]]);
      const expected = [
        [S1, own, mid],
        [S1, own, root],
        [S1, later, undefined],
        [CHILD, kid, later],
        [CHILD, quiet, kid],
        [GRANDCHILD, helper, kid],
        [GONE, saved, kid],
        [MOVED, moved, kid],
      ];
      expect(tied.slice(1).sort()).toEqual(expected.sort());
      const read = readTouchedSessions(to);
      expect(read.sessions).toEqual([S1, CHILD, GRANDCHILD, GONE, MOVED].sort());
      expect(read.runs).toEqual([own, later, kid, quiet, helper, saved, moved].sort());
      expect(read.startedBy).toEqual([root, mid].sort());
      expect(touchedUndetermined(read)).toBe(false);
    }
  });

  test("names one there that can't be placed, and says when its rows are missing", async () => {
    const [from, to] = [tempDir(), tempDir()];
    touched(from, [row(S1)]);
    // A start that is no run's id: whoever it was may have used a profile.
    log(from, S2, [{ kind: "run_stamp", ts: 1, payload: { run: mintId("run"), parent: "?" } }]);
    // A use at a time no date has.
    log(from, CHILD, [{ ...projected(GRANT), ts: 1e20 }]);
    expect(await appendTouchedFrom(to, join(from, ".crewhaus"))).toBe(true);
    expect(sessionsOf(to)).toEqual([S1, S2, CHILD].sort());
    expect(touchedUndetermined(readTouchedSessions(to))).toBe(false);
    // Nothing there says that one did, and the caller knows better.
    const [silent, into] = [tempDir(), tempDir()];
    log(silent, S1, []);
    for (const _ of [1, 2]) {
      const state = join(silent, ".crewhaus");
      expect(await appendTouchedFrom(into, state, { isMissing: true })).toBe(true);
      expect(linesIn(into)).toHaveLength(1);
      expect(touchedUndetermined(readTouchedSessions(into))).toBe(true);
    }
  });

  test("has a row for a use that says no run, and one for a run that says no conversation", async () => {
    const [from, to] = [tempDir(), tempDir()];
    const [later, helper, known, above] = ["run", "run", "run", "run"].map((at) =>
      mintId(at as "run"),
    );
    // Its use is above the first stamp of its log, and a run of it is below.
    log(from, S2, [projected(GRANT), { kind: "run_stamp", ts: 1, payload: { run: later } }]);
    // A sub-agent's run in no conversation of its own, and nothing above it says a run.
    touched(from, [row(S1)]);
    log(from, S1, [{ kind: "sub_agent_start", payload: { childRunId: helper } }]);
    // A run that a row here names already, with what started it, is not said again.
    append(runsLedger(from), { id: known, state: "running", session: S1 });
    const mine = row(S1, { run: known, parent: above });
    touched(to, [mine]);
    for (const _ of [1, 2]) {
      expect(await appendTouchedFrom(to, join(from, ".crewhaus"))).toBe(true);
      const said = linesIn(to).map((line) => JSON.parse(line));
      expect(said.map(({ session, run }) => `${session} ${run}`).sort()).toEqual(
        [
          `${S1} ${known}`,
          `${S1} undefined`,
          `${S1} ${helper}`,
          `${S2} undefined`,
          `${S2} ${later}`,
        ].sort(),
      );
    }
  });

  test("makes it untold here where it is untold there, once, and writes nothing for a harness without", async () => {
    const [from, to, plain] = [tempDir(), tempDir(), tempDir()];
    touched(from, [row(S1), "not a row"]);
    for (const _ of [1, 2]) {
      expect(await appendTouchedFrom(to, join(from, ".crewhaus"))).toBe(true);
      expect(linesIn(to)).toHaveLength(2);
    }
    const read = readTouchedSessions(to);
    expect([read.sessions, touchedUndetermined(read)]).toEqual([[S1], true]);
    // The mark without the record: there were uses, and which is not said.
    const marked = tempDir();
    mkdirSync(join(marked, "sessions"));
    writeFileSync(join(marked, "sessions", PEOPLE_MARKER), "");
    touched(plain, [other]);
    expect(await appendTouchedFrom(plain, marked)).toBe(true);
    expect(touchedUndetermined(readTouchedSessions(plain))).toBe(true);
    const nobody = tempDir();
    log(nobody, S1, []);
    const into = tempDir();
    expect(await appendTouchedFrom(into, join(nobody, ".crewhaus"))).toBe(true);
    expect(readdirSync(into)).toEqual([]);
  });

  test.skipIf(process.platform === "win32")(
    "answers no where the record here is a link",
    async () => {
      const [from, to] = [tempDir(), tempDir()];
      touched(from, [row(S1)]);
      touched(to, [other]);
      const at = join(to, controlPaths(to).peopleTouchedFile);
      const away = join(tempDir(), "away.jsonl");
      renameSync(at, away);
      symlinkSync(away, at);
      expect(await appendTouchedFrom(to, join(from, ".crewhaus"))).toBe(false);
      expect(readFileSync(away, "utf8")).toBe(`${other}\n`);
    },
  );
});

describe("what a touched run started, by the logs that are left", () => {
  const [PARENT_RUN, CHILD_RUN, GRANDCHILD_RUN, OTHER_RUN, ROOT] = [
    "d1",
    "d2",
    "d3",
    "d4",
    "d5",
  ].map((end) => `run_00000000000000${end}`) as [string, string, string, string, string];
  const stamp = (run: string, parent?: string, ts = 60) => ({
    kind: "run_stamp",
    ts,
    payload: { run, ...(parent !== undefined ? { parent } : {}) },
  });
  const withLogs = (
    logs: Readonly<Record<string, readonly unknown[]>>,
    row1 = row(S1, { run: PARENT_RUN }),
  ) => {
    const root = tempDir();
    touched(root, [row1]);
    for (const [session, lines] of Object.entries(logs)) log(root, session, lines);
    return root;
  };

  test("a sub-agent's run is touched by the line that starts it, its own log there or not", () => {
    const logs = {
      [S1]: [stamp(PARENT_RUN), started(CHILD, CHILD_RUN)],
      [CHILD]: [stamp(CHILD_RUN, PARENT_RUN), started(GRANDCHILD, GRANDCHILD_RUN)],
    };
    const both = readTouchedSessions(withLogs(logs));
    expect(both.sessions).toEqual([S1, CHILD, GRANDCHILD].sort());
    expect(both.runs).toEqual([PARENT_RUN, CHILD_RUN, GRANDCHILD_RUN]);
    // The one that has no log is placed by the line that starts it.
    expect(both.rowless.find(({ id }) => id === GRANDCHILD_RUN)?.parents).toEqual([CHILD_RUN]);
    // A line that names no run leaves it to the sub-agent's own stamp, and a bad id is none.
    for (const run of [undefined, "../../x", "fedrun_0011"]) {
      const named = readTouchedSessions(withLogs({ ...logs, [S1]: [started(CHILD, run)] }));
      expect([run, named.runs]).toEqual([run, [PARENT_RUN, CHILD_RUN, GRANDCHILD_RUN]]);
      expect(readTouchedSessions(withLogs({ [S1]: [started(CHILD, run)] })).runs).toEqual([
        PARENT_RUN,
      ]);
    }
  });

  test("a conversation whose starter's log is gone is known by its own stamp, at any depth", () => {
    const logs = {
      [S1]: [stamp(PARENT_RUN), started(CHILD, CHILD_RUN)],
      [CHILD]: [stamp(CHILD_RUN, PARENT_RUN), started(GRANDCHILD, GRANDCHILD_RUN)],
      [GRANDCHILD]: [stamp(GRANDCHILD_RUN, CHILD_RUN, 70)],
      // Another run started this one, and nothing that run did is touched.
      [UNTOUCHED]: [stamp(OTHER_RUN, ROOT)],
    };
    for (const gone of [S1, CHILD]) {
      const { [gone]: _, ...left } = logs;
      const read = readTouchedSessions(withLogs(left));
      expect([gone, read.sessions]).toEqual([gone, [S1, CHILD, GRANDCHILD].sort()]);
      expect([gone, read.runs]).toEqual([gone, [PARENT_RUN, CHILD_RUN, GRANDCHILD_RUN]]);
      expect([read.unread, read.truncated]).toEqual([0, false]);
      expect(read.lastUsed.get(GRANDCHILD)).toBe(70);
    }
  });

  test("one job's other conversation is not touched, and its root run is named as what started them", () => {
    const logs = {
      [S1]: [stamp(PARENT_RUN, ROOT)],
      [UNTOUCHED]: [stamp(OTHER_RUN, ROOT)],
    };
    const read = readTouchedSessions(withLogs(logs));
    expect([read.sessions, read.runs, read.startedBy]).toEqual([[S1], [PARENT_RUN], [ROOT]]);
    // By a row of the run ledger, all the way back, and by the touched row.
    const [above, top] = [mintId("run"), mintId("run")];
    const ledger = withLogs({});
    append(runsLedger(ledger), { id: PARENT_RUN, state: "running", session: S1, parent: above });
    append(runsLedger(ledger), { id: above, state: "running", parent: top });
    expect(readTouchedSessions(ledger).startedBy).toEqual([above, top].sort());
    const byRow = withLogs({}, row(S1, { run: PARENT_RUN, parent: ROOT }));
    expect(readTouchedSessions(byRow).startedBy).toEqual([ROOT]);
    const noRun = withLogs({}, row(S1, { parent: ROOT }));
    expect(readTouchedSessions(noRun).startedBy).toEqual([ROOT]);
    // None is said by no field.
    expect(readTouchedSessions(withLogs({}))).not.toHaveProperty("startedBy");
  });

  test("a child run that has ended still names its conversation", () => {
    const root = withLogs({});
    const runs = runsLedger(root);
    append(runs, { id: PARENT_RUN, state: "running", session: S1 });
    append(runs, { id: CHILD_RUN, state: "running", session: CHILD, parent: PARENT_RUN });
    append(runs, { id: CHILD_RUN, state: "succeeded", parent: PARENT_RUN });
    expect(readTouchedSessions(root).sessions).toEqual([S1, CHILD].sort());
  });

  describe("who ran in such a conversation, by the line of whichever log started that run", () => {
    const [T, U] = [S2, UNTOUCHED];
    const [T_RUN, A, U_RUN, B, C] = [PARENT_RUN, CHILD_RUN, OTHER_RUN, GRANDCHILD_RUN, ROOT];
    const USED = Date.parse("2026-11-20T00:00:00.000Z");
    const [EARLIER, LATER] = [USED - 60_000, USED + 60_000];
    const start = (session: string, run: string, ts: unknown = LATER) => ({
      kind: "sub_agent_start",
      ts,
      payload: { name: "helper", childSessionId: session, childRunId: run },
    });
    /** One touched, which started S1. Another conversation carried S1 on, and that run started CHILD. */
    const logs = {
      [T]: [stamp(T_RUN, undefined, LATER), start(S1, A)],
      [U]: [stamp(U_RUN, undefined, LATER), start(S1, B)],
      [CHILD]: [stamp(C, B, LATER)],
    };
    const used = row(T, { run: T_RUN });
    const parentsOf = (root: string, run: string) =>
      readTouchedSessions(root).rowless.find(({ id }) => id === run)?.parents;

    test("with no log of its own; what that run started goes too, and who started it does not", () => {
      const root = withLogs(logs, used);
      const read = readTouchedSessions(root);
      expect(read.runs).toEqual([T_RUN, A, B, C].sort());
      expect(read.sessions).toEqual([S1, T, CHILD].sort());
      expect(read.startedBy).toEqual([U_RUN]);
      expect([read.unread, read.truncated, read.untold]).toEqual([0, false, undefined]);
      expect(parentsOf(root, B)).toEqual([U_RUN]);
      expect(read.lastUsed.get(CHILD)).toBe(LATER);
      // The same of a state folder by itself.
      const state = readTouchedSessions(join(root, ".crewhaus"), { layout: "state" });
      expect(state).toEqual(read);
    });

    test("said by the run's own stamp too, it is said once", () => {
      const own = { [S1]: [stamp(A, T_RUN, LATER), stamp(B, U_RUN, LATER)] };
      const root = withLogs({ ...logs, ...own }, used);
      expect(readTouchedSessions(root).runs).toEqual([T_RUN, A, B, C].sort());
      expect(parentsOf(root, B)).toEqual([U_RUN]);
      // And by its saved summary.
      const saved = tempDir();
      const runs = [{ run: B, parent: U_RUN }];
      writeFileSync(join(saved, `${S1}.json`), JSON.stringify({ runs }));
      const read = readTouchedSessions(withLogs(logs, used), { summaries: () => [saved] });
      expect(read.runs).toEqual([T_RUN, A, B, C].sort());
      expect(read.rowless.find(({ id }) => id === B)?.parents).toEqual([U_RUN]);
    });

    test("one with no run above it says the run, and takes no start from it that a record names", () => {
      const bare = { ...logs, [U]: [start(S1, B)] };
      expect(readTouchedSessions(withLogs(bare, used)).sessions).toEqual([S1, T, CHILD].sort());
      expect(parentsOf(withLogs(bare, used), B)).toBeUndefined();
      const root = withLogs({ ...logs, [T]: [start(S1, A)] }, used);
      touched(root, [used, row(S1, { run: A, parent: T_RUN })]);
      expect(parentsOf(root, A)).toEqual([T_RUN]);
      // Nor does one below a stamp that can't be read.
      writeFileSync(
        join(root, ".crewhaus", "sessions", `${T}.jsonl`),
        `${JSON.stringify(stamp(T_RUN))}\n{"kind":"run_stamp",\n${JSON.stringify(start(S1, A))}\n`,
      );
      expect(parentsOf(root, A)).toEqual([T_RUN]);
    });

    test("one from before the conversation's first use says nothing of it; one with no time does", () => {
      // S1 used a profile itself, and nothing touched started it.
      const only = (...lines: unknown[]) =>
        readTouchedSessions(withLogs({ [U]: [stamp(U_RUN), ...lines] }, row(S1, { run: A }))).runs;
      expect(only(start(S1, B, EARLIER))).toEqual([A]);
      for (const ts of [USED, LATER, undefined]) expect(only(start(S1, B, ts))).toEqual([A, B]);
      // The newest of its lines says when.
      expect(only(start(S1, B, LATER), start(S1, B, EARLIER))).toEqual([A, B]);
      expect(only(start(S1, B, undefined), start(S1, B, EARLIER))).toEqual([A, B]);
    });

    test("a damaged line counts in the log of a touched conversation alone", () => {
      const damaged = (session: string) => {
        const root = withLogs(logs, used);
        appendFileSync(
          join(root, ".crewhaus", "sessions", `${session}.jsonl`),
          '{"kind":"sub_agent_start","payl\n',
        );
        return readTouchedSessions(root).unread;
      };
      expect([damaged(T), damaged(U)]).toEqual([1, 0]);
    });

    test("goes with what another state directory brings in", async () => {
      const [from, to] = [withLogs(logs, used), tempDir()];
      expect(await appendTouchedFrom(to, join(from, ".crewhaus"))).toBe(true);
      const read = readTouchedSessions(to);
      expect(read.sessions).toEqual([S1, T, CHILD].sort());
      expect(read.runs).toEqual([T_RUN, A, B, C].sort());
      const rows = readFileSync(join(to, controlPaths(to).peopleTouchedFile), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(rows).toContainEqual(expect.objectContaining({ session: S1, run: B, parent: U_RUN }));
    });
  });

  test("each log is read once over the whole walk, also one a round comes back to", () => {
    const [A, B, C] = [PARENT_RUN, CHILD_RUN, OTHER_RUN];
    const root = withLogs(
      { [S1]: [started(CHILD, B)], [CHILD]: [stamp(B, A)], [GRANDCHILD]: [stamp(C, B)] },
      row(S1, { run: A }),
    );
    appendFileSync(
      join(root, ".crewhaus", "sessions", `${S1}.jsonl`),
      '{"kind":"sub_agent_start"\n',
    );
    append(runsLedger(root), { id: C, state: "running", session: GRANDCHILD, parent: B });
    const read = readTouchedSessions(root);
    expect(read.sessions).toEqual([S1, CHILD, GRANDCHILD].sort());
    expect(read.unread).toBe(1);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "opens only the logs that are there, in a folder that can be listed and not entered",
    () => {
      const root = withLogs({ [UNTOUCHED]: [stamp(OTHER_RUN)] });
      touched(root, [row(S1), row(S2)]);
      const folder = join(root, ".crewhaus", "sessions");
      chmodSync(folder, 0o444);
      try {
        expect(readTouchedSessions(root).unread).toBe(1);
      } finally {
        chmodSync(folder, 0o700);
      }
    },
  );

  test("a chain of stamps that is still growing at the depth cap is truncated", () => {
    const chain = Array.from({ length: 12 }, (_, n) => ({
      run: `run_00000000000001${n.toString(16).padStart(2, "0")}`,
      // Named so that each is found one pass after the one before it.
      session: `sess_00000000000002${(99 - n).toString()}`,
    }));
    const logs = Object.fromEntries(
      chain.map(({ run, session }, n) => [session, [stamp(run, chain[n - 1]?.run ?? PARENT_RUN)]]),
    );
    expect(readTouchedSessions(withLogs(logs)).truncated).toBe(true);
  });
});

/** The session logs a read opened, by id. */
function logsOpened(read: () => unknown): string[] {
  const opened: string[] = [];
  _setIoTapForTest({
    open: (given) => {
      const id = /(sess_[0-9a-f]{16})\.jsonl$/.exec(given)?.[1];
      if (id !== undefined) opened.push(id);
    },
  });
  try {
    read();
  } finally {
    _setIoTapForTest(undefined);
  }
  return opened.sort();
}

describe("a log is read once until it changes", () => {
  test("each log once for all of its questions, and none by a second read", () => {
    const root = tempDir();
    touched(root, [row(S1)]);
    const child = log(root, CHILD, [{ kind: "user_message", payload: {} }]);
    log(root, S1, [started(CHILD)]);
    expect(logsOpened(() => readTouchedSessions(root))).toEqual([S1, CHILD].sort());
    expect(logsOpened(() => readTouchedSessions(root))).toEqual([]);
    expect(logsOpened(() => runStartersIn(dirname(child)))).toEqual([]);
    // A line that lands is seen, and only its log is opened.
    appendFileSync(child, `${JSON.stringify(projected(OTHER_GRANT))}\n`);
    let read = readTouchedSessions(root, { grants: [OTHER_GRANT] });
    expect(read.sessions).toEqual([CHILD]);
    appendFileSync(child, "\n");
    expect(logsOpened(() => readTouchedSessions(root))).toEqual([CHILD]);
    // Two filters over what is kept answer each for its own grants.
    log(root, S2, [projected(GRANT)]);
    read = readTouchedSessions(root, { grants: [OTHER_GRANT] });
    expect(read.sessions).toEqual([CHILD]);
    expect(readTouchedSessions(root, { grants: [GRANT] }).sessions).toEqual([S1, S2, CHILD].sort());
  });

  test("nor is a log asked how it began, until it changes", () => {
    const root = tempDir();
    const run = mintRunId();
    const stamp = (parent?: string) => ({ kind: "run_stamp", payload: { run, parent } });
    const file = log(root, S1, [stamp()]);
    const asked = () => {
      let said: boolean | undefined;
      const opened = logsOpened(() => {
        said = startedByNothing(dirname(file), S1);
      });
      return [said, opened];
    };
    expect([asked(), asked(), asked()]).toEqual([
      [true, [S1]],
      [true, []],
      [true, []],
    ]);
    log(root, S1, [stamp(mintRunId())]);
    expect([asked(), asked()]).toEqual([
      [false, [S1]],
      [false, []],
    ]);
    // A line above the stamp that can't be read stays one.
    writeFileSync(file, `{\n${JSON.stringify(stamp())}\n`);
    expect([asked(), asked()]).toEqual([
      [false, [S1]],
      [false, []],
    ]);
  });

  test("another file at the name, and a change that kept its size and time, are read again", async () => {
    const root = tempDir();
    touched(root, [row(S2)]);
    const [plain, used] = [
      { kind: "user_message", payload: { text: "people_projected" } },
      projected(GRANT),
    ].map((line) => JSON.stringify(line)) as [string, string];
    const length = Math.max(plain.length, used.length);
    const at = new Date("2026-11-20T00:00:00.000Z");
    const file = log(root, S1, []);
    const put = async (path: string, line: string): Promise<void> => {
      writeFileSync(path, `${line.padEnd(length)}\n`);
      await utimes(path, at, at);
    };
    await put(file, plain);
    expect(readTouchedSessions(root).sessions).toEqual([S2]);
    await put(file, used);
    expect(readTouchedSessions(root).sessions).toEqual([S1, S2]);
    const next = join(root, "next");
    await put(next, plain);
    renameSync(next, file);
    expect(readTouchedSessions(root).sessions).toEqual([S2]);
  });

  test("a log that is a link, or could not be read to its end, is asked each time", () => {
    const root = tempDir();
    touched(root, [row(S2)]);
    const elsewhere = join(root, "elsewhere.jsonl");
    writeFileSync(elsewhere, `${JSON.stringify(projected(GRANT))}\n`);
    const file = log(root, S1, []);
    rmSync(file);
    symlinkSync(elsewhere, file);
    for (const _ of [1, 2]) {
      let unread: number | undefined;
      const opened = logsOpened(() => {
        unread = readTouchedSessions(root).unread;
      });
      expect([opened, unread]).toEqual([[S1], 1]);
    }
  });
});

test("a harness whose state folder is a link and holds no people records is determined", () => {
  const outside = tempDir();
  log(outside, S1, [projected(GRANT)]);
  const linked = tempDir();
  symlinkSync(join(outside, ".crewhaus"), join(linked, ".crewhaus"));
  expect(touchedUndetermined(readTouchedSessions(linked))).toBe(false);
  // With people records behind it, which it can't be read through, it can't be told.
  touched(outside, [row(S1)]);
  expect(touchedUndetermined(readTouchedSessions(linked))).toBe(true);
});

describe("the mark in a session folder", () => {
  const ROW = {
    at: "2026-11-20T00:00:00.000Z",
    session: S1,
    grant: GRANT,
    rev: 1,
    slot: "asker",
    purpose: "mail",
    domains: ["communication"],
    claims: 1,
  };
  const usual = (root: string) => join(root, ".crewhaus", "sessions");
  const people = (root: string) => dirname(join(root, controlPaths(root).peopleTouchedFile));

  test("is there before a row is, in the folder the log goes to and in the usual one", async () => {
    const root = tempDir();
    const elsewhere = join(tempDir(), "kept");
    expect(await appendTouchedRow(root, ROW, { sessionRoot: elsewhere })).toBe(true);
    for (const folder of [elsewhere, usual(root)]) {
      const stats = lstatSync(join(folder, PEOPLE_MARKER));
      expect([stats.isFile(), stats.size]).toEqual([true, 0]);
      if (process.platform !== "win32") {
        expect([stats.mode & 0o777, lstatSync(folder).mode & 0o777]).toEqual([0o600, 0o700]);
      }
    }
    // Something at the name already is fine, whatever it is.
    const other = tempDir();
    mkdirSync(join(usual(other), PEOPLE_MARKER), { recursive: true });
    expect(await appendTouchedRow(other, ROW, { sessionRoot: usual(other) })).toBe(true);
  });

  test("that can't be written leaves no row, also when there would be none to write", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".crewhaus"), { recursive: true });
    writeFileSync(usual(root), "a file in the folder's place");
    expect(await appendTouchedRow(root, ROW, { sessionRoot: usual(root) })).toBe(false);
    expect(readFileSync(join(root, controlPaths(root).peopleTouchedFile), "utf8")).toBe("");
    const written = tempDir();
    const child = [{ session: CHILD }];
    const places = { sessionRoot: usual(written) };
    expect(await appendTouchedChildren(written, [{ grant: GRANT }], child, places)).toBe(true);
    rmSync(join(usual(written), PEOPLE_MARKER));
    expect(await appendTouchedChildren(written, [{ grant: GRANT }], child, places)).toBe(true);
    expect(existsSync(join(usual(written), PEOPLE_MARKER))).toBe(true);
  });

  test("is not there when the people directory could not be made", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".crewhaus", "run"), { recursive: true });
    writeFileSync(join(root, ".crewhaus", "run", "control"), "a file in the folder's place");
    expect(await appendTouchedRow(root, ROW, { sessionRoot: usual(root) })).toBe(false);
    expect(existsSync(join(usual(root), PEOPLE_MARKER))).toBe(false);
  });

  test("without the people directory which conversations used a profile can't be told", async () => {
    const root = tempDir();
    log(root, S1, [projected(GRANT)]);
    log(root, UNTOUCHED, [{ kind: "user_message", payload: {} }]);
    expect(await appendTouchedRow(root, ROW, { sessionRoot: usual(root) })).toBe(true);
    expect(touchedUndetermined(readTouchedSessions(root))).toBe(false);
    rmSync(people(root), { recursive: true });
    // Those the logs still name are named.
    const { sessions, undetermined } = touchedAnswerOf(readTouchedSessions(root));
    expect([[...sessions], undetermined]).toEqual([[S1], true]);
    // Also when the folder with the mark is not one a caller asks of, and no log says a use.
    rmSync(join(usual(root), `${S1}.jsonl`));
    const answer = touchedAnswerOf(readTouchedSessions(root));
    expect([[...answer.sessions], answer.undetermined]).toEqual([[], true]);
    expect(readTouchedConversation(root, UNTOUCHED)).toMatchObject({
      touched: true,
      undetermined: true,
    });
  });

  test("stays untold once its rows were lost, whatever uses a profile next", async () => {
    for (const lost of [people, (root: string) => join(people(root), "touched.jsonl")]) {
      const root = tempDir();
      const places = { sessionRoot: usual(root) };
      const told = () => touchedAnswerOf(readTouchedSessions(root));
      const next = { ...ROW, session: S2 };
      expect(await appendTouchedRow(root, ROW, places)).toBe(true);
      // An ordinary harness counts no line as lost.
      expect(await appendTouchedRow(root, next, places)).toBe(true);
      expect([[...told().sessions], told().undetermined]).toEqual([[S1, S2], false]);
      rmSync(lost(root), { recursive: true });
      const gone = [told().undetermined, readTouchedConversation(root, S1).undetermined];
      expect(gone).toEqual([true, true]);
      for (let use = 0; use < 2; use += 1) {
        expect(await appendTouchedRow(root, next, places)).toBe(true);
        expect([[...told().sessions], told().undetermined]).toEqual([[S2], true]);
        expect(readTouchedConversation(root, S1)).toMatchObject({ touched: true });
      }
      const text = readFileSync(join(root, controlPaths(root).peopleTouchedFile), "utf8");
      expect(text.split("\n").filter((each) => each.includes("lost"))).toHaveLength(1);
      expect(text.split("\n")[0]).not.toContain("sess_");
    }
    // Also when all that uses it next is a sub-agent with nothing to write.
    const root = tempDir();
    const places = { sessionRoot: usual(root) };
    expect(await appendTouchedRow(root, ROW, places)).toBe(true);
    rmSync(people(root), { recursive: true });
    const child = [{ session: CHILD }];
    expect(await appendTouchedChildren(root, [{ grant: GRANT }], child, places)).toBe(true);
    expect(touchedUndetermined(readTouchedSessions(root))).toBe(true);
  });

  test.skipIf(process.platform === "win32")(
    "stays untold once its rows were lost where its usual session folder is kept elsewhere",
    async () => {
      const root = tempDir();
      const elsewhere = tempDir();
      mkdirSync(join(root, ".crewhaus"));
      symlinkSync(elsewhere, usual(root));
      const places = { sessionRoot: usual(root) };
      const told = () => touchedAnswerOf(readTouchedSessions(root)).undetermined;
      expect(await appendTouchedRow(root, ROW, places)).toBe(true);
      expect([existsSync(join(elsewhere, PEOPLE_MARKER)), told()]).toEqual([true, false]);
      rmSync(people(root), { recursive: true });
      expect(await appendTouchedRow(root, { ...ROW, session: S2 }, places)).toBe(true);
      expect(told()).toBe(true);
    },
  );

  test("stays untold when the folder with the mark was renamed before the next use", async () => {
    const root = tempDir();
    const places = { sessionRoot: usual(root) };
    expect(await appendTouchedRow(root, ROW, places)).toBe(true);
    renameSync(usual(root), join(root, ".crewhaus", "sessions-2026"));
    rmSync(people(root), { recursive: true });
    expect(await appendTouchedRow(root, { ...ROW, session: S2 }, places)).toBe(true);
    expect(touchedUndetermined(readTouchedSessions(root))).toBe(true);
    // The same for a folder of the harness's own beside its state.
    const beside = tempDir();
    const talks = { sessionRoot: join(beside, "talks") };
    expect(await appendTouchedRow(beside, ROW, talks)).toBe(true);
    rmSync(join(beside, ".crewhaus"), { recursive: true });
    expect(await appendTouchedRow(beside, { ...ROW, session: S2 }, talks)).toBe(true);
    expect(touchedUndetermined(readTouchedSessions(beside, talks))).toBe(true);
  });

  test("of another harness, in a folder both keep their logs in, says nothing of this one", async () => {
    const [one, two, shared] = [tempDir(), tempDir(), join(tempDir(), "logs")];
    const places = { sessionRoot: shared };
    expect(await appendTouchedRow(one, ROW, places)).toBe(true);
    expect(await appendTouchedRow(two, { ...ROW, session: S2 }, places)).toBe(true);
    for (const [root, session] of [
      [one, S1],
      [two, S2],
    ] as const) {
      const told = touchedAnswerOf(readTouchedSessions(root, places));
      expect([[...told.sessions], told.undetermined]).toEqual([[session], false]);
    }
    expect(readTouchedConversation(two, UNTOUCHED, places)).toMatchObject({
      touched: false,
      undetermined: false,
    });
  });

  test("that a first use makes while a reader looks is never taken for a loss", () => {
    const root = tempDir();
    mkdirSync(usual(root), { recursive: true });
    mkdirSync(people(root), { recursive: true });
    const file = join(root, controlPaths(root).peopleTouchedFile);
    const real = { ...safeFs }.lstatEntry;
    // The writer makes the file and then the mark, right after the reader found no file.
    const looked = spyOn(safeFs, "lstatEntry").mockImplementation((path) => {
      try {
        return real(path);
      } finally {
        if (path === file && !existsSync(file)) {
          writeFileSync(file, "");
          writeFileSync(join(usual(root), PEOPLE_MARKER), "");
        }
      }
    });
    try {
      expect(touchedUndetermined(readTouchedSessions(root))).toBe(false);
      expect(looked.mock.calls.length).toBeGreaterThan(0);
    } finally {
      looked.mockRestore();
    }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a first use is not on record while a folder of the state can't be looked in",
    async () => {
      const root = tempDir();
      const shut = join(root, ".crewhaus", "shut");
      mkdirSync(shut, { recursive: true });
      chmodSync(shut, 0o000);
      const places = { sessionRoot: usual(root) };
      try {
        expect(await appendTouchedRow(root, ROW, places)).toBe(false);
      } finally {
        chmodSync(shut, 0o700);
      }
      expect(await appendTouchedRow(root, ROW, places)).toBe(true);
      expect(touchedUndetermined(readTouchedSessions(root))).toBe(false);
    },
  );

  test("a folder of logs that is there and can't be listed can't be told", () => {
    const root = tempDir();
    touched(root, [row(S1)]);
    const nowhere = join(root, "nowhere");
    // One that is not there holds nothing.
    expect(readTouchedSessions(root, { sessionRoot: [usual(root), nowhere] }).unread).toBe(0);
    symlinkSync(join(root, "gone"), nowhere);
    const read = readTouchedSessions(root, { sessionRoot: [usual(root), nowhere] });
    expect([read.sessions, read.unread > 0]).toEqual([[S1], true]);
    expect(runStartersIn(nowhere).unread).toBe(1);
    expect(subAgentsStartedBy(nowhere, S1).unread).toBe(1);
  });

  test("a log whose first stamp can't be read leaves its conversation untold", () => {
    const root = tempDir();
    touched(root, [row(S1)]);
    const file = log(root, CHILD, []);
    const stamp = JSON.stringify({ kind: "run_stamp", ts: 1, payload: { run: mintId("run") } });
    writeFileSync(file, `${stamp.slice(0, -4)}\n`);
    const read = readTouchedSessions(root);
    expect([read.sessions, read.untold, read.unread]).toEqual([[S1], [CHILD], 0]);
    // A reader that goes by ids leaves out that one alone; any other goes without all of them.
    const answer = touchedAnswerOf(read);
    expect([[...answer.sessions], answer.undetermined]).toEqual([[S1, CHILD], false]);
    expect(touchedUndetermined(read)).toBe(true);
    // Where no conversation used a profile, none started it.
    touched(root, []);
    expect(readTouchedSessions(root).untold).toBeUndefined();
    touched(root, [row(S1)]);
    // A later one says who runs in it, not who started it.
    appendFileSync(file, `${stamp}\n`);
    expect(readTouchedSessions(root).untold).toEqual([CHILD]);
    // One that names no run at all is as one that can't be read.
    const unnamed = JSON.stringify({ kind: "run_stamp", ts: 1, payload: { run: "?" } });
    writeFileSync(file, `${unnamed}\n${stamp}\n`);
    expect(readTouchedSessions(root).untold).toEqual([CHILD]);
    // The first says who started it, whatever comes after.
    writeFileSync(file, `${stamp}\n${stamp.slice(0, -4)}\n${unnamed}\n`);
    expect(readTouchedSessions(root).untold).toBeUndefined();
    // Each of its logs has a first stamp of its own.
    const other = join(root, "other");
    mkdirSync(other);
    writeFileSync(join(other, `${CHILD}.jsonl`), `${stamp.slice(0, -4)}\n`);
    for (const sessionRoot of [
      [usual(root), other],
      [other, usual(root)],
    ]) {
      expect(readTouchedSessions(root, { sessionRoot }).untold).toEqual([CHILD]);
    }
  });

  test("a stamp that can't be read, wherever it is, leaves a conversation that used one untold", () => {
    const root = tempDir();
    touched(root, [row(S1)]);
    const stamp = JSON.stringify({ kind: "run_stamp", ts: 1, payload: { run: mintId("run") } });
    const file = log(root, S1, []);
    writeFileSync(file, `${stamp}\n`);
    expect(touchedUndetermined(readTouchedSessions(root))).toBe(false);
    appendFileSync(file, `${stamp.slice(0, -4)}\n`);
    const read = readTouchedSessions(root);
    expect([read.sessions, read.untold, read.unread]).toEqual([[S1], [S1], 0]);
    // A reader that goes by ids leaves the others as they are.
    const answer = touchedAnswerOf(read);
    expect([[...answer.sessions], answer.undetermined]).toEqual([[S1], false]);
    expect(touchedUndetermined(read)).toBe(true);
  });

  test("what a conversation that can't be placed may have started can't be placed either", () => {
    const root = tempDir();
    const [run, kidRun, plainRun, gone] = Array.from({ length: 4 }, () => mintId("run")) as [
      string,
      string,
      string,
      string,
    ];
    const line = (kind: string, payload: object) => ({ kind, ts: 1, payload });
    touched(root, [row(S1)]);
    log(root, S2, [
      line("run_stamp", { run, parent: "not a run" }),
      line("sub_agent_start", { childSessionId: CHILD }),
    ]);
    log(root, CHILD, []);
    log(root, GRANDCHILD, [line("run_stamp", { run: kidRun, parent: run })]);
    // One started by a run that no record names, and one that nothing started.
    const [far, plain] = ["sess_00000000000000d1", UNTOUCHED];
    log(root, far, [line("run_stamp", { run: mintId("run"), parent: gone })]);
    log(root, plain, [line("run_stamp", { run: plainRun })]);
    const named = [S2, CHILD, GRANDCHILD];
    expect(readTouchedSessions(root)).toMatchObject({ sessions: [S1], untold: named });
    // Beside one with a run that can't be read, that run may be the one that started it.
    const file = join(usual(root), `${S2}.jsonl`);
    writeFileSync(file, `{"kind":"run_stamp\n${readFileSync(file, "utf8")}`);
    expect(readTouchedSessions(root).untold).toEqual([...named, far]);
    log(root, S2, [line("sub_agent_start", { childSessionId: CHILD })]);
    appendFileSync(file, '{"kind":"run_stamp\n');
    expect(readTouchedSessions(root).untold).toEqual([...named, far]);
    // Told by a run of the harness, they are as any other.
    log(root, S2, [line("run_stamp", { run })]);
    expect(readTouchedSessions(root).untold).toBeUndefined();
  });

  test("a conversation whose log is gone is known by its saved summary, with its runs", () => {
    const root = tempDir();
    const [run, kidRun, deepRun, other] = Array.from({ length: 4 }, () => mintId("run")) as [
      string,
      string,
      string,
      string,
    ];
    const index = join(root, ".crewhaus", "sessions-index");
    mkdirSync(index, { recursive: true });
    const save = (session: string, runs: unknown): void =>
      writeFileSync(join(index, `${session}.json`), JSON.stringify({ outcome: "x", runs }));
    touched(root, [row(S1, { run })]);
    save(CHILD, [{ run: kidRun, parent: run }]);
    save(GRANDCHILD, [{ run: deepRun, parent: kidRun }]);
    save(UNTOUCHED, [{ run: other }]);
    save(S2, undefined);
    const read = () => readTouchedSessions(root, { summaries: () => [index] });
    const all = {
      sessions: [S1, CHILD, GRANDCHILD],
      runs: [run, kidRun, deepRun].sort(),
      unread: 0,
      truncated: false,
    };
    expect(read()).toMatchObject(all);
    expect(read().untold).toBeUndefined();
    // One whose log was begun again is asked by its summary all the same.
    const later = Date.parse("2026-11-21T00:00:00.000Z");
    log(root, CHILD, [{ kind: "run_stamp", ts: later, payload: { run: other } }]);
    save(UNTOUCHED, []);
    expect(read()).toMatchObject({ ...all, runs: [...all.runs, other].sort() });
    // A run from before a conversation's first use is no run of what it used, and a summary
    // that names it too doesn't make it one.
    const before = mintId("run");
    log(root, S1, [{ kind: "run_stamp", ts: 1, payload: { run: before } }]);
    save(S1, [{ run: before }]);
    expect(read().runs).not.toContain(before);
    // One that can't be read whole can't be placed, and the others are as they were.
    for (const runs of ["x", [{ run: other }, { run: "" }], [{ run: other, parent: "" }]]) {
      save(UNTOUCHED, runs);
      expect([runs, read().untold, read().unread]).toEqual([runs, [UNTOUCHED], 0]);
    }
    // Without people records no summary is asked for.
    rmSync(join(root, ".crewhaus", "run"), { recursive: true });
    const none = readTouchedSessions(root, {
      summaries: () => {
        throw new Error("asked");
      },
    });
    expect(none.sessions).toEqual([]);
  });

  describe("many saved summaries", () => {
    const RUN = "run_00000000000000a1";
    const ids = [1, 2, 3, 4, 5].map((n) => `sess_00000000000000d${n}`);
    /** A harness whose conversation `S1` used a profile, with a summary of each of `ids`. */
    const harness = () => {
      const root = tempDir();
      const index = join(root, ".crewhaus", "sessions-index");
      mkdirSync(index, { recursive: true });
      touched(root, [row(S1, { run: RUN })]);
      const save = (session: string, runs: unknown): void =>
        writeFileSync(join(index, `${session}.json`), JSON.stringify({ outcome: "x", runs }));
      ids.forEach((id, i) => save(id, [{ run: `run_00000000000000d${i}` }]));
      /** The answer, and the summaries that were opened for it. */
      const ask = (summariesMaxBytes?: number) => {
        const opened: string[] = [];
        _setIoTapForTest({
          open: (given) => {
            const id = /^(sess_[0-9a-f]{16})\.json$/.exec(given)?.[1];
            if (id !== undefined) opened.push(id);
          },
        });
        try {
          const read = readTouchedSessions(root, {
            summaries: () => [index],
            ...(summariesMaxBytes !== undefined ? { summariesMaxBytes } : {}),
          });
          return { read, opened };
        } finally {
          _setIoTapForTest(undefined);
        }
      };
      return { root, index, save, ask };
    };

    test("what each says is kept: only a new or a changed one is opened again", () => {
      const { index, save, ask } = harness();
      expect(ask().opened).toEqual(ids);
      const again = ask();
      expect([again.opened, again.read.sessions, again.read.untold]).toEqual([[], [S1], undefined]);
      const [first, , third] = ids as [string, string, string];
      save(CHILD, [{ run: "run_00000000000000c1", parent: RUN }]);
      save(third, [{ run: "run_00000000000000c3", parent: RUN }]);
      const more = ask();
      expect([more.opened, more.read.sessions]).toEqual([
        [CHILD, third],
        [S1, CHILD, third],
      ]);
      // One that is gone says nothing any more, and an empty one is kept as it is.
      rmSync(join(index, `${CHILD}.json`));
      writeFileSync(join(index, `${first}.json`), "");
      expect(ask()).toMatchObject({ opened: [first], read: { sessions: [S1, third] } });
      expect(ask()).toMatchObject({ opened: [], read: { untold: [first], unread: 0 } });
    });

    test("who started each run is told from what is kept of them too", () => {
      const { index, save } = harness();
      const logs = tempDir();
      const ask = () => {
        const opened: string[] = [];
        _setIoTapForTest({ open: (given) => opened.push(given) });
        try {
          const { stamps, unread } = runStartersIn(logs, { summaries: index });
          return { opened, runs: [...stamps.keys()].sort(), unread };
        } finally {
          _setIoTapForTest(undefined);
        }
      };
      const [first, second] = ids as [string, string];
      const all = [0, 1, 2, 3, 4].map((n) => `run_00000000000000d${n}`);
      const files = ids.map((id) => `${id}.json`);
      expect(ask()).toEqual({ opened: files, runs: all, unread: 0 });
      expect(ask()).toEqual({ opened: [], runs: all, unread: 0 });
      save(first, [{ run: "run_00000000000000d9" }]);
      writeFileSync(join(index, `${second}.json`), "");
      const runs = [...all.slice(2), "run_00000000000000d9"];
      expect(ask()).toEqual({ opened: files.slice(0, 2), runs, unread: 1 });
      expect(ask()).toEqual({ opened: [], runs, unread: 1 });
    });

    test("one that a question did not get to is untold by its id, and the next goes on there", () => {
      const { save, ask } = harness();
      const [, second, third, , fifth] = ids as [string, string, string, string, string];
      save(fifth, [{ run: "run_00000000000000c5", parent: RUN }]);
      const asked = [1, 1, 1, 1, 1, 1].map(() => ask(1));
      expect(asked.map(({ opened }) => opened)).toEqual([...ids.map((id) => [id]), []]);
      expect(asked.map(({ read }) => read.untold)).toEqual([
        ids.slice(1),
        ids.slice(2),
        ids.slice(3),
        ids.slice(4),
        undefined,
        undefined,
      ]);
      expect(asked.map(({ read }) => [read.unread, read.truncated])).toEqual(
        asked.map(() => [0, false]),
      );
      expect(asked.at(-1)?.read.sessions).toEqual([S1, fifth]);
      const { read } = asked[0] as (typeof asked)[number];
      expect(touchedAnswerOf(read)).toEqual({
        sessions: new Set([S1, ...ids.slice(1)]),
        undetermined: false,
        untold: ids.slice(1),
      });
      expect(mayHaveLostRecords(touchedAnswerOf(read))).toBe(true);
      // One that changed is not what it was.
      save(second, [{ run: "run_00000000000000d1" }]);
      save(third, [{ run: "run_00000000000000d2" }, { run: "run_00000000000000d6" }]);
      expect(ask(1)).toMatchObject({ opened: [second], read: { untold: [third] } });
    });

    test("all that one question is about stays kept, however much that is", () => {
      const { save, ask } = harness();
      // More runs together than are kept of summaries no question is about.
      for (const [i, id] of ids.entries()) {
        const run = (n: number) => `run_${(i * 25_000 + n).toString(16).padStart(16, "0")}`;
        save(
          id,
          Array.from({ length: 25_000 }, (_, n) => ({ run: run(n) })),
        );
      }
      expect(ask().opened).toEqual(ids);
      expect(ask().opened).toEqual([]);
    }, 20_000); // 125,000 runs, twice

    test("a folder of them that leads to nothing can't be told, and one that is not there is none", () => {
      const { index, ask } = harness();
      rmSync(index, { recursive: true });
      expect(ask().read.unread).toBe(0);
      symlinkSync(join(tempDir(), "gone"), index);
      expect(ask().read.unread).toBe(1);
      expect(runStartersIn(tempDir(), { summaries: index }).unread).toBe(1);
    });
  });

  test("says that the logs are to be read when the people directory is gone", async () => {
    const root = tempDir();
    log(root, S1, [projected(GRANT)]);
    expect(holdsPeopleRecords(root)).toBe(false);
    // With neither, no log is opened.
    expect(logsOpened(() => readTouchedSessions(root))).toEqual([]);
    expect(await appendTouchedRow(root, ROW, { sessionRoot: usual(root) })).toBe(true);
    rmSync(people(root), { recursive: true });
    expect(holdsPeopleRecords(root)).toBe(true);
    expect(holdsPeopleRecords(root, { sessionRoot: [] })).toBe(false);
    expect(holdsPeopleRecords(join(root, ".crewhaus"), { layout: "state" })).toBe(true);
    expect(readTouchedSessions(root).sessions).toEqual([S1]);
    expect(readTouchedConversation(root, S1).touched).toBe(true);
    // It is asked for in the folders the caller names.
    const moved = tempDir();
    expect(holdsPeopleRecords(root, { sessionRoot: moved })).toBe(false);
    writeFileSync(join(moved, PEOPLE_MARKER), "");
    expect(holdsPeopleRecords(root, { sessionRoot: [tempDir(), moved] })).toBe(true);
  });

  test("a folder where its path is the longest the system takes can't be told of it", () => {
    if (process.platform === "win32") return;
    const root = tempDir();
    const longest = (name: string) => safeFs.PATH_MAX - Buffer.byteLength(`/${name}`);
    let folder = root;
    while (longest(PEOPLE_MARKER) - folder.length > 201) folder = join(folder, "d".repeat(200));
    folder = join(folder, "d".repeat(longest(PEOPLE_MARKER) - folder.length - 1));
    mkdirSync(folder, { recursive: true });
    expect(join(folder, PEOPLE_MARKER)).toHaveLength(safeFs.PATH_MAX);
    expect(holdsPeopleRecords(root, { sessionRoot: folder })).toBe(true);
    expect(holdsPeopleRecords(root, { sessionRoot: dirname(folder) })).toBe(false);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a session folder that is there and can't be opened counts as holding it",
    () => {
      const root = tempDir();
      mkdirSync(usual(root), { recursive: true });
      expect(holdsPeopleRecords(root)).toBe(false);
      for (const mode of [0o000, 0o300, 0o600]) {
        chmodSync(usual(root), mode);
        try {
          expect([mode, holdsPeopleRecords(root)]).toEqual([mode, true]);
        } finally {
          chmodSync(usual(root), 0o700);
        }
      }
    },
  );
});

describe("appendCarriedRun", () => {
  const rowsIn = (root: string) =>
    readFileSync(join(root, controlPaths(root).peopleTouchedFile), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  test("one row under each use, once for a run, which is one of the conversation's then", async () => {
    const root = tempDir();
    const places = { sessionRoot: join(root, ".crewhaus", "sessions") };
    const [run, parent] = [mintRunId(), mintRunId()];
    const use = { grant: GRANT, rev: 2, slot: "asker", purpose: "mail" };
    const uses = [use, { grant: OTHER_GRANT }];
    const carried = { session: S1, run, parent };
    for (const _ of [1, 2]) {
      expect(await appendCarriedRun(root, uses, carried, places)).toBe(true);
    }
    const said = { v: 1, at: expect.any(String), session: S1, run, parent };
    expect(rowsIn(root)).toEqual([
      { ...said, ...use, claims: 0, carried: true },
      { ...said, grant: OTHER_GRANT, claims: 0, carried: true },
    ]);
    // Under each grant that a revocation or an erasure asks for.
    for (const grant of [GRANT, OTHER_GRANT]) {
      expect(readTouchedSessions(root, { grants: [grant] }).runs).toEqual([run]);
    }
    expect(await appendCarriedRun(root, uses, { session: S1, run: "not a run" }, places)).toBe(
      false,
    );
  });

  test("a conversation with no known use gets none", async () => {
    const root = tempDir();
    const before = snapshotTree(root);
    const places = { sessionRoot: join(root, ".crewhaus", "sessions") };
    const carried = { session: S1, run: mintRunId() };
    expect(await appendCarriedRun(root, [], carried, places)).toBe(true);
    expect(snapshotTree(root)).toEqual(before);
  });
});

test("touchedAnswerOf: the conversations, and whether that could be told", () => {
  const read = { sessions: [S1], unread: 0, truncated: false };
  expect(touchedAnswerOf(read)).toEqual({ sessions: new Set([S1]), undetermined: false });
  expect(mayHaveLostRecords(touchedAnswerOf(read))).toBe(false);
  expect(touchedAnswerOf({ ...read, unread: 1 }).undetermined).toBe(true);
  expect(touchedAnswerOf({ ...read, truncated: true }).undetermined).toBe(true);
});

test("the tests that write thousands of files leave none of them to the file's last hook", () => {
  expect(tempFileCount()).toBeLessThan(1_000);
});
