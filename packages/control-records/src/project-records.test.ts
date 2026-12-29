/**
 * The project event log holds closed, content-free lines and one receipt's events once; the
 * usage file record keeps where the file is and when it was last read well.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { mintId } from "@crewhaus/control-contract";
import { append } from "./ledger";
import {
  type ProjectEvent,
  appendProjectEvents,
  connectProjectUsage,
  disconnectProjectUsage,
  projectEventOf,
  projectEventsLedger,
  projectUsageFileAt,
  projectUsageFileOf,
  readProjectUsage,
  recordProjectUsageRead,
} from "./project-records";
import { readPage } from "./tail";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function harness(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "control-records-project-")));
  dirs.push(dir);
  return dir;
}

const NOW = Date.parse("2026-11-26T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const now = () => NOW;
const con = mintId("con");
const lines = (dir: string) =>
  readPage(projectEventsLedger(dir), { limit: 100 })
    .items.map((i) => i.record)
    .reverse();

describe("the project event log", () => {
  test("each kind of event is one line of its own fields", async () => {
    const dir = harness();
    const events: ProjectEvent[] = [
      { type: "connection.bound", connection: con },
      { type: "connection.synced", connection: con, sync: "failed", state: "unreachable" },
      { type: "connection.unbound", connection: con },
      { type: "project.discovered", counts: { included: 3, omitted: 1, sources: 4 } },
      { type: "project.report", week: "2026-W48" },
    ];
    expect(await appendProjectEvents(dir, events, { now })).toEqual({ ok: true, appended: 5 });
    expect(lines(dir)).toEqual(events.map((e) => ({ v: 1, at: AT, ...e })));
    expect(lines(dir).map((l) => projectEventOf(l))).toEqual(lines(dir) as never);
  });

  test("a field it does not know is never written, and never read back", async () => {
    const dir = harness();
    const named = { type: "connection.bound", connection: con, name: "app", path: "/srv/app" };
    await appendProjectEvents(dir, [named as never], { now });
    expect(lines(dir)).toEqual([{ v: 1, at: AT, type: "connection.bound", connection: con }]);
    expect(projectEventOf({ v: 1, at: AT, ...named })).toEqual({
      v: 1,
      at: AT,
      type: "connection.bound",
      connection: con,
    });
  });

  test("a line that is not an event reads as none, and is refused as one", async () => {
    const dir = harness();
    for (const bad of [
      { type: "connection.added", connection: con },
      { type: "connection.bound" },
      { type: "connection.bound", connection: "con_x" },
      { type: "connection.synced", connection: con },
      { type: "project.discovered" },
      { type: "project.discovered", counts: { included: -1, omitted: 0, sources: 0 } },
      { type: "project.report", week: "2026-W99x" },
      { type: "unknown" },
    ]) {
      expect(projectEventOf({ v: 1, at: AT, ...bad })).toBeUndefined();
      expect((await appendProjectEvents(dir, [bad as never], { now })).ok).toBe(false);
    }
    expect(projectEventOf({ v: 2, at: AT, type: "project.report", week: "2026-W48" })).toBe(
      undefined,
    );
    expect(projectEventOf({ v: 1, at: "soon", type: "project.report", week: "2026-W48" })).toBe(
      undefined,
    );
    expect(existsSync(join(dir, projectEventsLedger(dir).records.dir as string))).toBe(false);
  });

  test("one receipt's events are written once, however often its effect runs", async () => {
    const dir = harness();
    const cmd = mintId("cmd");
    const unbound = [con, mintId("con")].map(
      (connection) => ({ type: "connection.unbound", connection }) as const,
    );
    expect(await appendProjectEvents(dir, unbound, { now, cmd })).toEqual({
      ok: true,
      appended: 2,
    });
    expect(await appendProjectEvents(dir, unbound, { now, cmd })).toEqual({
      ok: true,
      appended: 0,
    });
    expect(await appendProjectEvents(dir, unbound, { now, cmd: mintId("cmd") })).toEqual({
      ok: true,
      appended: 2,
    });
    expect(lines(dir).filter((l) => l["cmd"] === cmd)).toHaveLength(2);
  });

  test("a receipt's line is found though many others came after it", async () => {
    const dir = harness();
    const cmd = mintId("cmd");
    const report = [{ type: "project.report", week: "2026-W48" }] as const;
    await appendProjectEvents(dir, report, { now, cmd });
    const ledger = projectEventsLedger(dir);
    for (let i = 0; i < 1100; i += 1) {
      append(ledger, { v: 1, at: AT, type: "project.report", week: "2026-W48" });
    }
    expect(await appendProjectEvents(dir, report, { now, cmd })).toEqual({
      ok: true,
      appended: 0,
    });
  }, 20_000); // Over a thousand synced appends, slow on a loaded runner.

  test("a log that cannot be written is an answer, never a throw", async () => {
    const dir = harness();
    const at = join(dir, projectEventsLedger(dir).records.dir as string);
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, "a file where the log's directory goes");
    const answer = await appendProjectEvents(dir, [{ type: "project.report", week: "2026-W48" }]);
    expect(answer).toMatchObject({ ok: false, reason: expect.any(String) });
  });
});

describe("the usage file record", () => {
  const file = (over: Record<string, unknown> = {}) => ({
    path: "/srv/exports/usage.jsonl",
    format: "jsonl" as const,
    boundAt: AT,
    boundBy: mintId("prn"),
    cmd: mintId("cmd"),
    ...over,
  });
  const found = (over: Record<string, unknown> = {}) => ({
    at: AT,
    state: "ok" as const,
    events: 12,
    newest: "2026-11-25",
    omitted: [
      { of: "field" as const, reason: "private-field" as const, name: "user_id", count: 3 },
      { of: "file" as const, reason: "cap-reached" as const },
    ],
    ...over,
  });

  test("only an absolute path to a regular file of a known kind, outside the harness", () => {
    const root = harness();
    const outside = harness();
    const good = join(outside, "usage.ndjson");
    writeFileSync(good, "");
    expect(projectUsageFileAt(root, good)).toEqual({ ok: true, path: good, format: "jsonl" });
    const refused = (path: string): string => {
      const at = projectUsageFileAt(root, path);
      return at.ok ? "taken" : at.reason;
    };
    expect(refused("usage.csv")).toContain("whole path");
    writeFileSync(join(outside, "usage.txt"), "");
    expect(refused(join(outside, "usage.txt"))).toContain(".jsonl, .ndjson or .csv");
    expect(refused(join(outside, "missing.csv"))).toContain("no file");
    mkdirSync(join(outside, "dir.csv"));
    expect(refused(join(outside, "dir.csv"))).toContain("not a file");
    symlinkSync(good, join(outside, "link.jsonl"));
    expect(refused(join(outside, "link.jsonl"))).toContain("is a link");
    writeFileSync(join(root, "usage.csv"), "");
    expect(refused(join(root, "usage.csv"))).toContain("inside the harness");
    // The same place by another name is still inside.
    symlinkSync(root, join(outside, "door"));
    expect(refused(join(outside, "door", "usage.csv"))).toContain("inside the harness");
    // A file beside the harness whose name starts with two dots is outside it.
    const beside = join(root, "..", `..${basename(root)}.csv`);
    writeFileSync(beside, "");
    dirs.push(beside);
    expect(projectUsageFileAt(root, beside).ok).toBe(true);
    if (process.platform !== "win32") {
      const pipe = join(outside, "pipe.jsonl");
      expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
      expect(refused(pipe)).toContain("not a file");
    }
  });

  test("connect, read, and disconnect; only its owner can open it", async () => {
    const dir = harness();
    expect(readProjectUsage(dir)).toEqual({ state: "absent" });
    const of = file();
    expect(await connectProjectUsage(dir, of)).toEqual({ ok: true, changed: true });
    expect(readProjectUsage(dir)).toEqual({ state: "present", file: { v: 1, ...of } });
    if (process.platform !== "win32") {
      expect(statSync(join(dir, projectUsageFileOf(dir))).mode & 0o777).toBe(0o600);
    }
    expect(await recordProjectUsageRead(dir, of, found())).toEqual({ ok: true, changed: true });
    expect(readProjectUsage(dir)).toMatchObject({ file: { read: { ...found(), okAt: AT } } });
    // The same file again changes nothing and keeps what was read from it.
    expect(await connectProjectUsage(dir, file())).toEqual({ ok: true, changed: false });
    expect(readProjectUsage(dir)).toMatchObject({ file: { read: { events: 12 } } });
    expect(await connectProjectUsage(dir, file({ path: "/srv/other.jsonl" }))).toEqual({
      ok: true,
      changed: true,
    });
    const other = readProjectUsage(dir);
    expect(other.state === "present" && other.file.read).toBeUndefined();
    expect(await disconnectProjectUsage(dir)).toEqual({ ok: true, changed: true });
    expect(await disconnectProjectUsage(dir)).toEqual({ ok: true, changed: false });
    expect(readProjectUsage(dir)).toEqual({ state: "absent" });
  });

  test("a read that failed keeps when the last good one was", async () => {
    const dir = harness();
    const of = file();
    await connectProjectUsage(dir, of);
    const failed = found({
      state: "failed",
      why: "It moved",
      events: 0,
      newest: null,
      omitted: [],
    });
    await recordProjectUsageRead(dir, of, failed);
    expect(readProjectUsage(dir)).toMatchObject({ file: { read: { okAt: null } } });
    await recordProjectUsageRead(dir, of, found());
    const later = new Date(NOW + 1000).toISOString();
    await recordProjectUsageRead(dir, of, { ...failed, at: later });
    expect(readProjectUsage(dir)).toMatchObject({
      file: { read: { at: later, okAt: AT, state: "failed", why: "It moved" } },
    });
  });

  test("a read of a file that is no longer the one connected is dropped", async () => {
    const dir = harness();
    const of = file();
    await connectProjectUsage(dir, file({ path: "/srv/other.jsonl" }));
    expect(await recordProjectUsageRead(dir, of, found())).toEqual({ ok: true, changed: false });
    await disconnectProjectUsage(dir);
    expect(await recordProjectUsageRead(dir, of, found())).toEqual({ ok: true, changed: false });
    expect(readProjectUsage(dir)).toEqual({ state: "absent" });
  });

  test("a record that is not one is unreadable, names the field, and quotes nothing from it", async () => {
    const dir = harness();
    const at = join(dir, projectUsageFileOf(dir));
    mkdirSync(dirname(at), { recursive: true });
    for (const [bad, field] of [
      [{ v: 1, ...file({ path: "relative.csv" }) }, "path"],
      [{ v: 1, ...file({ format: "planted-value-9" }) }, "format"],
      [{ v: 1, ...file({ boundBy: "planted-value-9" }) }, "boundBy"],
      [{ v: 1, ...file(), read: { ...found(), okAt: AT, events: -1 } }, "read.events"],
      [
        {
          v: 1,
          ...file(),
          read: { ...found(), okAt: AT, omitted: [{ of: "row", reason: "x", count: 1 }] },
        },
        "read.omitted",
      ],
      [
        {
          v: 1,
          ...file(),
          read: { ...found(), okAt: AT, omitted: [{ of: "x", reason: "unreadable", count: 1 }] },
        },
        "read.omitted",
      ],
      [
        {
          v: 1,
          ...file(),
          read: {
            ...found(),
            okAt: AT,
            omitted: [{ of: "row", reason: "unreadable", count: "1" }],
          },
        },
        "read.omitted",
      ],
    ] as const) {
      writeFileSync(at, JSON.stringify(bad), { mode: 0o600 });
      chmodSync(at, 0o600);
      const read = readProjectUsage(dir);
      expect(read).toMatchObject({ state: "unreadable" });
      expect(read.state === "unreadable" && read.reason).toEndWith(field);
      expect(JSON.stringify(read)).not.toContain("planted-value-9");
    }
    expect(await connectProjectUsage(dir, file({ path: "relative.csv" }))).toMatchObject({
      ok: false,
    });
  });

  test("a change that could not be written says which it was, with no path and no process, and keeps the raw text for a log", async () => {
    const dir = harness();
    await connectProjectUsage(dir, file());
    const control = dirname(join(dir, projectUsageFileOf(dir)));
    const lock = join(control, "lock");
    const says = "The harness's usage file record";
    writeFileSync(lock, JSON.stringify({ pid: 424242 }));
    const held = await disconnectProjectUsage(dir);
    rmSync(lock);
    expect(held).toEqual({
      ok: false,
      reason: `${says} is in use. Try again.`,
      detail: expect.stringContaining("pid 424242"),
    });
    // Where the mode of a folder stops nobody, there is nothing to see.
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    chmodSync(control, 0o500);
    const closed = [
      await disconnectProjectUsage(dir),
      await connectProjectUsage(dir, file({ path: "/srv/b.jsonl" })),
    ];
    chmodSync(control, 0o700);
    for (const answer of closed) {
      expect(answer).toEqual({
        ok: false,
        reason: `${says} cannot be written (EACCES).`,
        detail: expect.stringContaining(dir),
      });
    }
  }, 20_000); // It waits its whole two seconds for the held lock.

  test("disconnecting never follows a link out of the harness", async () => {
    const dir = harness();
    const outside = join(harness(), "kept.json");
    writeFileSync(outside, "{}");
    const at = join(dir, projectUsageFileOf(dir));
    mkdirSync(dirname(at), { recursive: true });
    symlinkSync(outside, at);
    await disconnectProjectUsage(dir);
    expect(readFileSync(outside, "utf8")).toBe("{}");
  });
});
