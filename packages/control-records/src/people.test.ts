import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { mintId, mintRunId } from "@crewhaus/control-contract";
import { append } from "./ledger";
import { controlPaths, runsLedger } from "./paths";
import {
  appendTouchedChildren,
  appendTouchedRow,
  holdsPeopleRecords,
  readTouchedConversation,
  readTouchedSessions,
  subAgentsStartedBy,
  touchedUndetermined,
} from "./people";
import { removeTempDirs, snapshotTree, tempDir } from "./test-helpers";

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
    expect(all.unread).toBe(2);
    expect(all.truncated).toBe(false);
    const one = readTouchedSessions(root, { grants: [OTHER_GRANT] });
    expect(one.sessions).toEqual([S2]);
    expect(one.runs).toEqual([]);
  });

  test("an absent file is no touched conversation, and a read writes nothing", () => {
    const root = tempDir();
    const before = snapshotTree(root);
    expect(readTouchedSessions(root)).toEqual({
      sessions: [],
      runs: [],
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
    // Two lines, each put together once in each of the two walks over the log.
    expect(joined.reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(4 * (long + 1024));
  });

  test("a harness with no people records reads no log, past the log cap too, and is determined", () => {
    const root = tempDir();
    const dir = join(root, ".crewhaus", "sessions");
    mkdirSync(dir, { recursive: true });
    const line = `${JSON.stringify({ kind: "user_message", payload: { text: "hi" } })}\n`;
    for (let i = 0; i < 4097; i += 1) {
      writeFileSync(join(dir, `sess_${i.toString(16).padStart(16, "0")}.jsonl`), line);
    }
    // A line no harness without people records writes: were the logs read, it would count.
    projected(root, S1);
    const read = readTouchedSessions(root);
    expect(read).toEqual({
      sessions: [],
      runs: [],
      unread: 0,
      truncated: false,
      lastUsed: new Map(),
    });
    expect(touchedUndetermined(read)).toBe(false);
  }, 20_000); // writes 4097 files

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
    // Where the session logs are says nothing yet.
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
      await appendTouchedRow(root, {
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
      }),
    ).toBe(true);
    const read = readTouchedSessions(root, { grants: [GRANT] });
    expect(read.sessions).toEqual([S1]);
    expect(read.unread).toBe(0);
    expect(
      await appendTouchedRow(root, {
        ...{ at: "x", session: "bad", grant: GRANT, rev: 1 },
        slot: "a",
        purpose: "b",
        domains: [],
        claims: 0,
      }),
    ).toBe(false);
  });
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
    expect(await appendTouchedChildren(root, uses, children)).toBe(true);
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

  test("a sub-agent the file names under the grant gets no second row", async () => {
    const root = tempDir();
    const run = mintRunId();
    const bytes = () => readFileSync(join(root, controlPaths(root).peopleTouchedFile), "utf8");
    expect(await appendTouchedChildren(root, [use], [{ session: CHILD, run }])).toBe(true);
    const once = bytes();
    // Named twice in one call, and again under a later revision.
    const again = [
      { session: CHILD, run },
      { session: CHILD, run },
    ];
    expect(await appendTouchedChildren(root, [{ ...use, rev: 9 }], again)).toBe(true);
    expect(bytes()).toBe(once);
    // Another grant, and a run the file does not name, are rows of their own.
    expect(await appendTouchedChildren(root, [{ grant: OTHER_GRANT }], again)).toBe(true);
    expect(await appendTouchedChildren(root, [use], [{ session: CHILD, run: mintRunId() }])).toBe(
      true,
    );
    expect(rowsIn(root)).toHaveLength(3);
  });

  test("with no use known, the row names no grant and is still read", async () => {
    const root = tempDir();
    expect(await appendTouchedChildren(root, [], [{ session: CHILD }])).toBe(true);
    expect(rowsIn(root)).toEqual([{ v: 1, at: expect.any(String), session: CHILD, claims: 0 }]);
    expect(readTouchedSessions(root).sessions).toEqual([CHILD]);
  });

  test("no sub-agent writes nothing", async () => {
    const root = tempDir();
    expect(await appendTouchedChildren(root, [use], [])).toBe(true);
    expect(readdirSync(root)).toEqual([]);
  });

  test("an id of the wrong shape, a link at the file and a lock that can't be taken each answer false", async () => {
    const root = tempDir();
    const child = { session: CHILD, run: mintRunId() };
    expect(await appendTouchedChildren(root, [use], [child, { session: "fedsess_1" }])).toBe(false);
    expect(await appendTouchedChildren(root, [use], [{ ...child, run: "../x" }])).toBe(false);
    expect(await appendTouchedChildren(root, [{ grant: "pgr_x" }], [child])).toBe(false);
    expect(readdirSync(root)).toEqual([]);

    const linked = tempDir();
    const outside = join(tempDir(), "touched.jsonl");
    writeFileSync(outside, "");
    touched(linked, []);
    rmSync(join(linked, controlPaths(linked).peopleTouchedFile));
    symlinkSync(outside, join(linked, controlPaths(linked).peopleTouchedFile));
    expect(await appendTouchedChildren(linked, [use], [child])).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe("");

    const held = tempDir();
    mkdirSync(join(held, controlPaths(held).lockFile), { recursive: true });
    expect(await appendTouchedChildren(held, [use], [child])).toBe(false);
    expect(existsSync(join(held, controlPaths(held).peopleTouchedFile))).toBe(false);
  });
});
