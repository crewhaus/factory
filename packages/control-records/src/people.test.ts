import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { append } from "./ledger";
import { controlPaths, runsLedger } from "./paths";
import { readTouchedSessions, touchedUndetermined } from "./people";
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
