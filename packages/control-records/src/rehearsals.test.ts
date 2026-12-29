import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { append, casAppend } from "./ledger";
import { controlPaths } from "./paths";
import { type RehearsalRow, readRehearsals, rehearsalOf, rehearsalsLedger } from "./rehearsals";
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
