import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { append } from "./ledger";
import { controlPaths, runsLedger } from "./paths";
import {
  appendTouchedRow,
  holdsPeopleRecords,
  readTouchedSessions,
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
