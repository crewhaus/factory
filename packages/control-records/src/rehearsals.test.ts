import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { append, casAppend } from "./ledger";
import { controlPaths } from "./paths";
import {
  type RehearsalRow,
  readRehearsalEvidence,
  readRehearsals,
  rehearsalOf,
  rehearsalsLedger,
  standingRehearsal,
} from "./rehearsals";
import { jsonLine, plant, removeTempDirs, snapshotTree, tempDir } from "./test-helpers";

afterAll(removeTempDirs);

const RH = "rh_01aaaaaaaaaaaaaaaaaaaaaaaa";
const row = (over: Partial<Record<keyof RehearsalRow, unknown>> = {}): RehearsalRow =>
  ({
    id: RH,
    state: "running",
    deployment: "dep_01aaaaaaaaaaaaaaaaaaaaaaaa",
    artifactDigest: `sha256:${"a".repeat(64)}`,
    input: { kind: "case", ref: "rehearsal_01", inputDigest: `sha256:${"b".repeat(64)}` },
    effects: { captured: 0, local: 0 },
    asks: 0,
    code: "none",
    cost: { usdMicros: 0, unpriced: false },
    holder: { pid: 1, host: "here", startedAt: "2026-11-01T00:00:00.000Z", head: "cli" },
    startedAt: "2026-11-01T00:00:00.000Z",
    ...over,
  }) as RehearsalRow;

describe("the rehearsals of a harness", () => {
  test("a read makes nothing, and says absent from unreadable", () => {
    const root = tempDir();
    expect(readRehearsals(root)).toEqual({ state: "absent" });
    expect(snapshotTree(root).size).toBe(0);
    mkdirSync(join(root, controlPaths(root).rehearsalsFile), { recursive: true });
    expect(readRehearsals(root).state).toBe("unreadable");
  });

  test("one runs, and ends once", async () => {
    const root = tempDir();
    const ledger = rehearsalsLedger(root);
    expect(append(ledger, row() as never).ok).toBe(true);
    const done = row({ state: "completed", cost: { usdMicros: null, unpriced: true } });
    expect(await casAppend(ledger, RH, "running", done as never)).toMatchObject({ applied: true });
    // What it ended as stands.
    const again = row({ state: "failed", reason: "error" });
    expect(await casAppend(ledger, RH, "running", again as never)).toMatchObject({
      applied: false,
    });
    append(ledger, again as never);
    expect(readRehearsals(root)).toEqual({ state: "present", rows: [done], unread: 0 });
  });

  test("one whose process is provably gone was interrupted; any other row stands as it is", () => {
    const at = "2026-11-01T00:00:00.000Z";
    const probe = (alive: boolean | undefined, started?: number) => ({
      isAlive: () => alive,
      startTimeMs: () => started,
    });
    const stands = (state: string, p: ReturnType<typeof probe>, host = "here") => {
      const got = standingRehearsal(row({ state } as never), p, host);
      return [got.state, got.reason];
    };
    const interrupted = ["failed", "interrupted"];
    expect(stands("running", probe(false))).toEqual(interrupted);
    // Another process has its number by now.
    expect(stands("running", probe(true, Date.parse(at) + 60_000))).toEqual(interrupted);
    expect(stands("running", probe(true, Date.parse(at)))).toEqual(["running", undefined]);
    // Nobody can say so of another computer's process, or of one that can't be asked.
    expect(stands("running", probe(false), "elsewhere")).toEqual(["running", undefined]);
    expect(stands("running", probe(undefined))).toEqual(["running", undefined]);
    expect(stands("completed", probe(false))).toEqual(["completed", undefined]);
  });

  test("a row a reader cannot decide by is counted, and is no rehearsal", () => {
    const root = tempDir();
    const file = controlPaths(root).rehearsalsFile;
    const odd = row({ id: "rh_01bbbbbbbbbbbbbbbbbbbbbbbb", effects: { captured: -1, local: 0 } });
    plant(join(root, file), jsonLine({ ...row(), gen: 1 }) + jsonLine({ ...odd, gen: 1 }));
    expect(readRehearsals(root)).toEqual({ state: "present", rows: [row()], unread: 1 });
    for (const over of [
      { id: "dep_01aaaaaaaaaaaaaaaaaaaaaaaa" },
      { state: "passed" },
      { deployment: "nope" },
      { artifactDigest: "sha256:short" },
      { input: { kind: "other" } },
      { asks: 1.5 },
      { code: "anything" },
      { cost: { usdMicros: "free" } },
      { reason: "because" },
      { holder: undefined },
      { startedAt: 5 },
    ]) {
      expect([over, rehearsalOf(row(over) as never)]).toEqual([over, undefined]);
    }
  });
});

describe("what one rehearsal showed", () => {
  const at = (root: string, name: string) => join(root, controlPaths(root).rehearsalsDir, RH, name);

  test("each part is read as it was kept, and one that is not there is left out", () => {
    const root = tempDir();
    expect(readRehearsalEvidence(root, RH)).toEqual({ effects: [], asks: [] });
    plant(at(root, "result.json"), jsonLine({ v: 1, id: RH, answer: "Done." }));
    const effect = { tool: "ChatPost", preview: "to #garden", why: "external" };
    plant(
      at(root, "effects.jsonl"),
      `${jsonLine(effect)}not a line\n${jsonLine({ why: "asked" })}`,
    );
    expect(readRehearsalEvidence(root, RH)).toEqual({
      result: { v: 1, id: RH, answer: "Done." },
      effects: [effect],
      asks: [],
    });
    plant(at(root, "diff.patch"), "+tidy\n");
    expect(readRehearsalEvidence(root, RH).diff).toBe("+tidy\n");
  });

  test("nothing outside the harness's own rehearsals is read", () => {
    const [root, other] = [tempDir(), tempDir()];
    plant(join(other, "result.json"), jsonLine({ answer: "another's" }));
    plant(join(other, "diff.patch"), "+another's\n");
    expect(readRehearsalEvidence(root, "../../..")).toEqual({ effects: [], asks: [] });
    mkdirSync(join(root, controlPaths(root).rehearsalsDir), { recursive: true });
    // A folder that leads out of the harness holds nothing of it.
    if (process.platform !== "win32") symlinkSync(other, at(root, "."));
    expect(readRehearsalEvidence(root, RH)).toEqual({ effects: [], asks: [] });
  });
});
