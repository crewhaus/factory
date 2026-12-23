/**
 * §2.6 clearing: trash + undo, never hard-delete.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TrashError,
  listTrash,
  moveToTrash,
  parseTrashTimestamp,
  planRestore,
  purgeTrash,
  restoreBlockedBy,
  restoreFromTrash,
  restoredBy,
} from "./trash";

let tmp: string; // stands in for the .crewhaus dir

const fixedNow = (): Date => new Date("2026-07-13T19:04:12.000Z");

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "continuity-trash-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function seed(relPath: string, content: string): string {
  const full = join(tmp, relPath);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  return full;
}

describe("moveToTrash", () => {
  test("moves files into a timestamped snapshot preserving relative paths", async () => {
    const focus = seed("state/bot/focus.md", "focus");
    const plan = seed("state/bot/plans/plan-0001-x.md", "plan");
    const result = await moveToTrash([focus, plan], tmp, { now: fixedNow });
    expect(result.ts).toBe("2026-07-13T19-04-12");
    expect(result.moved).toEqual(["state/bot/focus.md", "state/bot/plans/plan-0001-x.md"]);
    expect(existsSync(focus)).toBe(false);
    expect(readFileSync(join(result.trashDir, "state/bot/focus.md"), "utf8")).toBe("focus");
  });

  test("moves whole directories in one rename", async () => {
    seed("state/bot/plans/plan-0001-x.md", "one");
    seed("state/bot/plans/plan-0002-y.md", "two");
    const result = await moveToTrash([join(tmp, "state/bot/plans")], tmp, { now: fixedNow });
    expect(result.moved).toEqual(["state/bot/plans"]);
    expect(existsSync(join(tmp, "state/bot/plans"))).toBe(false);
    expect(existsSync(join(result.trashDir, "state/bot/plans/plan-0002-y.md"))).toBe(true);
  });

  test("skips missing paths (clearing an empty store is a no-op)", async () => {
    const result = await moveToTrash([join(tmp, "state/bot/goals.yaml")], tmp, { now: fixedNow });
    expect(result.moved).toEqual([]);
  });

  test("collision-suffixes a second snapshot in the same second", async () => {
    seed("a.md", "1");
    seed("b.md", "2");
    const first = await moveToTrash([join(tmp, "a.md")], tmp, { now: fixedNow });
    const second = await moveToTrash([join(tmp, "b.md")], tmp, { now: fixedNow });
    expect(first.ts).toBe("2026-07-13T19-04-12");
    expect(second.ts).toBe("2026-07-13T19-04-12-2");
  });

  test("fails closed on a path outside the .crewhaus dir", async () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    try {
      writeFileSync(join(outside, "x.md"), "x");
      await expect(moveToTrash([join(outside, "x.md")], tmp, { now: fixedNow })).rejects.toThrow(
        TrashError,
      );
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("refuses to trash the trash", async () => {
    seed("trash/2026-01-01T00-00-00/x.md", "x");
    await expect(
      moveToTrash([join(tmp, "trash/2026-01-01T00-00-00")], tmp, { now: fixedNow }),
    ).rejects.toThrow(/refusing to trash the trash/);
  });
});

describe("listTrash + restoreFromTrash", () => {
  test("round-trip: clear → list → restore puts every file back", async () => {
    const focus = seed("state/bot/focus.md", "focus-body");
    seed("state/bot/plans/plan-0001-x.md", "plan-body");
    const { ts } = await moveToTrash([focus, join(tmp, "state/bot/plans")], tmp, { now: fixedNow });

    const snapshots = await listTrash(tmp);
    expect(snapshots.length).toBe(1);
    expect(snapshots[0]?.ts).toBe(ts);
    expect(snapshots[0]?.files).toEqual(["state/bot/focus.md", "state/bot/plans/plan-0001-x.md"]);

    const restored = await restoreFromTrash(ts, tmp);
    expect(restored.restored.sort()).toEqual([
      "state/bot/focus.md",
      "state/bot/plans/plan-0001-x.md",
    ]);
    expect(readFileSync(join(tmp, "state/bot/focus.md"), "utf8")).toBe("focus-body");
    expect(readFileSync(join(tmp, "state/bot/plans/plan-0001-x.md"), "utf8")).toBe("plan-body");
    // The emptied snapshot is gone.
    expect(await listTrash(tmp)).toEqual([]);
  });

  test("restore fails closed when a destination already exists (nothing moves)", async () => {
    const focus = seed("state/bot/focus.md", "v1");
    const { ts } = await moveToTrash([focus], tmp, { now: fixedNow });
    seed("state/bot/focus.md", "v2"); // new file written after the clear
    await expect(restoreFromTrash(ts, tmp)).rejects.toThrow(/would overwrite/);
    // The snapshot is intact and the newer file untouched.
    expect(readFileSync(join(tmp, "state/bot/focus.md"), "utf8")).toBe("v2");
    expect((await listTrash(tmp))[0]?.files).toEqual(["state/bot/focus.md"]);
  });

  test("restore validates the timestamp shape (no traversal)", async () => {
    await expect(restoreFromTrash("../../etc", tmp)).rejects.toThrow(TrashError);
  });

  test("restore of an unknown snapshot names the problem", async () => {
    await expect(restoreFromTrash("2020-01-01T00-00-00", tmp)).rejects.toThrow(/no trash snapshot/);
  });

  test("listTrash on a store with no trash returns []", async () => {
    expect(await listTrash(tmp)).toEqual([]);
  });
});

describe("what goes back, and where", () => {
  const TS = "2026-07-13T19-04-12";
  let outside: string;
  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), "continuity-elsewhere-"));
  });
  afterEach(() => {
    rmSync(outside, { recursive: true, force: true });
  });

  const reasonOf = async (): Promise<string> => {
    const planned = await planRestore(TS, tmp).then(
      () => "planned",
      (err: TrashError) => err.reason,
    );
    const restored = await restoreFromTrash(TS, tmp).then(
      () => "restored",
      (err: TrashError) => err.reason,
    );
    expect([planned, restored]).toEqual([planned, planned]);
    return planned;
  };
  const snapshotIn = (root: string, rel: string, content = "x"): string => {
    const file = join(root, TS, rel);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
    return file;
  };

  test("a trash that is a link is no trash: nothing is listed, restored or moved to it", async () => {
    const kept = snapshotIn(outside, "state/bot/focus.md");
    symlinkSync(outside, join(tmp, "trash"));
    expect(await listTrash(tmp)).toEqual([]);
    expect(await reasonOf()).toBe("unknown");
    expect(existsSync(kept)).toBe(true);
    const goals = seed("state/bot/goals.yaml", "goals");
    await expect(moveToTrash([goals], tmp, { now: fixedNow })).rejects.toThrow(TrashError);
    expect(existsSync(goals)).toBe(true);
  });

  test("a snapshot that is a link is none", async () => {
    const kept = snapshotIn(outside, "state/bot/focus.md");
    mkdirSync(join(tmp, "trash"));
    symlinkSync(join(outside, TS), join(tmp, "trash", TS));
    expect(await listTrash(tmp)).toEqual([]);
    expect(await reasonOf()).toBe("unknown");
    expect(existsSync(kept)).toBe(true);
  });

  test("only working memory goes back, and a snapshot goes back whole or not at all", async () => {
    const focus = snapshotIn(join(tmp, "trash"), "state/bot/focus.md");
    for (const rel of [
      "run/control/standing-rules.jsonl",
      "settings.json",
      "state/loose.md",
      "memories/bot/facts.jsonl",
    ]) {
      const other = snapshotIn(join(tmp, "trash"), rel);
      expect([rel, await reasonOf()]).toEqual([rel, "unsafe"]);
      expect([rel, existsSync(join(tmp, rel)), existsSync(focus)]).toEqual([rel, false, true]);
      rmSync(other);
    }
    expect((await restoreFromTrash(TS, tmp)).restored).toEqual(["state/bot/focus.md"]);
  });

  test("a link in a snapshot, or on the way to a file's place, refuses the restore", async () => {
    const focus = snapshotIn(join(tmp, "trash"), "state/bot/focus.md");
    const link = join(focus, "..", "goals.yaml");
    symlinkSync(join(outside, "goals.yaml"), link);
    expect(await reasonOf()).toBe("unsafe");
    rmSync(link);
    mkdirSync(join(tmp, "state"), { recursive: true });
    symlinkSync(outside, join(tmp, "state", "bot"));
    expect(await reasonOf()).toBe("unsafe");
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(focus)).toBe(true);
  });

  test("a link that leads nowhere is something in its place", async () => {
    snapshotIn(join(tmp, "trash"), "state/bot/focus.md");
    mkdirSync(join(tmp, "state", "bot"), { recursive: true });
    symlinkSync(join(outside, "gone"), join(tmp, "state", "bot", "focus.md"));
    expect(await reasonOf()).toBe("occupied");
  });
});

describe("what is cleared can be put back", () => {
  const TS = "2026-07-13T19-04-12";
  let outside: string;
  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), "continuity-elsewhere-"));
  });
  afterEach(() => {
    rmSync(outside, { recursive: true, force: true });
  });

  test("nothing behind a link, and no link, is moved: not even what was asked for before it", async () => {
    const focus = seed("state/bot/focus.md", "focus");
    const plans = join(tmp, "state/bot/plans");
    mkdirSync(plans);
    writeFileSync(join(outside, "plan-0001-x.md"), "theirs");
    symlinkSync(join(outside, "plan-0001-x.md"), join(plans, "plan-0001-x.md"));
    await expect(moveToTrash([focus, plans], tmp, { now: fixedNow })).rejects.toThrow(TrashError);
    expect([existsSync(focus), existsSync(join(tmp, "trash"))]).toEqual([true, false]);
    rmSync(join(tmp, "state"), { recursive: true });

    // The whole of working memory kept somewhere else.
    mkdirSync(join(outside, "bot"));
    writeFileSync(join(outside, "bot", "focus.md"), "kept");
    symlinkSync(outside, join(tmp, "state"));
    await expect(moveToTrash([focus], tmp, { now: fixedNow })).rejects.toThrow(/folder of its own/);
    expect(readFileSync(join(outside, "bot", "focus.md"), "utf8")).toBe("kept");
    expect(existsSync(join(tmp, "trash"))).toBe(false);
  });

  test("what an operating system leaves in a folder neither goes back nor stands in the way", async () => {
    const focus = seed("state/bot/focus.md", "focus");
    const { ts } = await moveToTrash([focus], tmp, { now: fixedNow });
    for (const rel of [".DS_Store", "state/.DS_Store", "state/bot/._focus.md", "Thumbs.db"]) {
      seed(join("trash", ts, rel), "x");
    }
    expect((await listTrash(tmp))[0]?.files).toEqual(["state/bot/focus.md"]);
    expect(await restoreBlockedBy(ts, tmp)).toBeUndefined();
    expect((await restoreFromTrash(ts, tmp)).restored).toEqual(["state/bot/focus.md"]);
    expect(existsSync(join(tmp, ".DS_Store"))).toBe(false);
    expect(readdirSync(join(tmp, "trash"))).toEqual([]);
  });

  test("a list learns what the restore would say, and what is in its way", async () => {
    const paths = ["state/bot/focus.md", "state/bot/goals.yaml"];
    const { ts } = await moveToTrash(
      paths.map((rel) => seed(rel, "x")),
      tmp,
      { now: fixedNow },
    );
    expect(await restoreBlockedBy(ts, tmp)).toBeUndefined();
    for (const rel of paths) seed(rel, "newer");
    expect(await restoreBlockedBy(ts, tmp)).toMatchObject({ reason: "occupied", paths });
    for (const rel of paths) rmSync(join(tmp, rel));
    seed(join("trash", ts, "notes.txt"), "x");
    expect(await restoreBlockedBy(ts, tmp)).toMatchObject({
      reason: "unsafe",
      paths: ["notes.txt"],
    });
    expect(await restoreBlockedBy("2020-01-01T00-00-00", tmp)).toMatchObject({ reason: "unknown" });
  });

  test("a restore is known by its command; a purge, or a restore by nobody, is not one", async () => {
    const cleared = async () =>
      (await moveToTrash([seed("state/bot/focus.md", "SECRETFOCUS")], tmp, { now: fixedNow })).ts;
    expect(await restoredBy("cmd_one", tmp)).toBe(false);
    await purgeTrash(tmp, { olderThanMs: 0, now: () => new Date("2027-01-01T00:00:00Z") });
    expect(await restoredBy("cmd_one", tmp)).toBe(false);
    await restoreFromTrash(await cleared(), tmp);
    expect(await restoredBy("cmd_one", tmp)).toBe(false);
    await restoreFromTrash(await cleared(), tmp, { cmd: "cmd_one", now: fixedNow });
    expect([await restoredBy("cmd_one", tmp), await restoredBy("cmd_two", tmp)]).toEqual([
      true,
      false,
    ]);
    const record = readFileSync(join(tmp, "trash", "restored.jsonl"), "utf8");
    expect(JSON.parse(record)).toEqual({
      v: 1,
      at: fixedNow().toISOString(),
      snapshot: TS,
      cmd: "cmd_one",
    });
    expect(await listTrash(tmp)).toEqual([]);

    // A link where the record goes is neither written through nor read.
    const theirs = join(outside, "theirs.jsonl");
    writeFileSync(theirs, '{"cmd":"cmd_three"}\n');
    rmSync(join(tmp, "trash", "restored.jsonl"));
    symlinkSync(theirs, join(tmp, "trash", "restored.jsonl"));
    rmSync(join(tmp, "state"), { recursive: true });
    await restoreFromTrash(await cleared(), tmp, { cmd: "cmd_four", now: fixedNow });
    expect(existsSync(join(tmp, "state", "bot", "focus.md"))).toBe(true);
    expect(readFileSync(theirs, "utf8")).toBe('{"cmd":"cmd_three"}\n');
    expect([await restoredBy("cmd_three", tmp), await restoredBy("cmd_four", tmp)]).toEqual([
      false,
      false,
    ]);
  });
});

describe("purgeTrash (v0.3.0 PR 14 — the dream's trash-purge step)", () => {
  const DAY = 24 * 60 * 60 * 1000;

  async function seedSnapshot(at: Date, relPath = "state/bot/focus.md"): Promise<string> {
    const file = seed(relPath, "x");
    const result = await moveToTrash([file], tmp, { now: () => at });
    return result.ts;
  }

  test("purges snapshots strictly older than 7 days; keeps the boundary", async () => {
    const now = new Date("2026-07-13T19:04:12.000Z");
    const old = await seedSnapshot(new Date(now.getTime() - 7 * DAY - 1000), "state/a/f.md");
    const boundary = await seedSnapshot(new Date(now.getTime() - 7 * DAY), "state/b/f.md");
    const fresh = await seedSnapshot(new Date(now.getTime() - 1 * DAY), "state/c/f.md");

    const result = await purgeTrash(tmp, { now: () => now });
    expect(result.purged).toEqual([old]);
    expect(result.kept).toBe(2);
    const remaining = (await listTrash(tmp)).map((s) => s.ts);
    // Exactly-7-days is KEPT — "purged after 7 days" is an inclusive undo
    // window, so a restore attempted at 7 days sharp still works.
    expect(remaining).toContain(boundary);
    expect(remaining).toContain(fresh);
    expect(remaining).not.toContain(old);
  });

  test("purge is idempotent and respects a custom window", async () => {
    const now = new Date("2026-07-13T19:04:12.000Z");
    const old = await seedSnapshot(new Date(now.getTime() - 3 * DAY), "state/a/f.md");
    const first = await purgeTrash(tmp, { olderThanMs: 2 * DAY, now: () => now });
    expect(first.purged).toEqual([old]);
    const second = await purgeTrash(tmp, { olderThanMs: 2 * DAY, now: () => now });
    expect(second.purged).toEqual([]);
    expect(second.kept).toBe(0);
  });

  test("parseTrashTimestamp round-trips snapshot names incl. collision suffixes", () => {
    expect(parseTrashTimestamp("2026-07-13T19-04-12")).toBe(Date.parse("2026-07-13T19:04:12Z"));
    expect(parseTrashTimestamp("2026-07-13T19-04-12-2")).toBe(Date.parse("2026-07-13T19:04:12Z"));
    expect(parseTrashTimestamp("not-a-snapshot")).toBeNull();
  });

  test("an empty trash purges nothing", async () => {
    const result = await purgeTrash(tmp);
    expect(result).toEqual({ purged: [], kept: 0 });
  });
});
