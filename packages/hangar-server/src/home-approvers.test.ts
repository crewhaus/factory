/**
 * Home's approvers reader: a harness Home's access records govern answers from those
 * records whatever its own file holds, or lacks; any other harness answers from its file,
 * read fresh on every call. The hold is in place only while a governed harness's own file
 * is present and written from these records.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AccessHarness,
  ensureAccessSetUp,
  loadAccessSnapshot,
  openAccess,
} from "@crewhaus/access-control";
import { readApproverProjection } from "@crewhaus/control-records";
import { approverListInPlace, homeApproverReader } from "./home-approvers";

const T0 = Date.parse("2026-11-20T09:00:00.000Z");
const roots: string[] = [];
afterAll(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const listFile = (dir: string) => join(dir, ".crewhaus", "run", "control", "approvers.json");

function writeList(dir: string, body: Record<string, unknown>): void {
  mkdirSync(join(dir, ".crewhaus", "run", "control"), { recursive: true });
  writeFileSync(listFile(dir), `${JSON.stringify(body)}\n`, { mode: 0o600 });
}

/** A Home with an owner, a governed harness where Ana is an operator, and one nobody else covers. */
async function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "home-approvers-")));
  roots.push(base);
  const root = join(base, "hangar");
  mkdirSync(root);
  const token = ["0123456789abcdef", "fedcba9876543210"].join("").repeat(2);
  writeFileSync(join(root, "token"), `${token}\n`, { mode: 0o600 });
  const now = () => T0;
  const governed: AccessHarness = {
    id: "hrn_00000000000000a1",
    dir: join(base, "gov"),
    groups: [],
  };
  const plain: AccessHarness = { id: "hrn_00000000000000a2", dir: join(base, "plain"), groups: [] };
  for (const h of [governed, plain]) mkdirSync(h.dir);
  const harnesses = [governed, plain];
  const setUp = await ensureAccessSetUp(root, { localActor: "local:max@laptop", now });
  if (!setUp.ok) throw new Error(setUp.reason);
  const owner = setUp.result.owner;
  const access = openAccess(root, { now, harnesses: () => harnesses });
  const granted = await access.grant(
    { principal: owner },
    { member: "Ana", create: true, role: "operator", scope: `harness:${governed.id}` },
  );
  if (!granted.ok) throw new Error(granted.reason);
  const reader = homeApproverReader({
    hangarRoot: root,
    snapshot: () => loadAccessSnapshot(root),
    harnesses: () => harnesses,
    now,
  });
  return { base, root, owner, ana: granted.result.principal, governed, plain, reader, now };
}

describe("Home's approvers reader", () => {
  test("a list rewritten in a governed harness never raises who may decide", async () => {
    const f = await fixture();
    expect(existsSync(listFile(f.governed.dir))).toBe(true);
    const written = JSON.parse(readFileSync(listFile(f.governed.dir), "utf8"));
    writeList(f.governed.dir, {
      ...written,
      members: [{ principal: f.ana, decide: "owner" }],
    });
    const read = f.reader(f.governed.dir);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.projection.owner).toBe(f.owner);
    expect(read.projection.members).toEqual([{ principal: f.ana, decide: "operator" }]);
    expect(read.projection.accessRoot).toBe(realpathSync(f.root));
  });

  test("a list deleted from a governed harness still answers from Home's records, never as absent", async () => {
    const f = await fixture();
    rmSync(listFile(f.governed.dir));
    const read = f.reader(f.governed.dir);
    if (read.state !== "present") throw new Error(read.state);
    expect(read.projection.members).toEqual([{ principal: f.ana, decide: "operator" }]);
    // The same harness named through another path to it.
    const linked = join(f.base, "gov-link");
    const { symlinkSync } = await import("node:fs");
    symlinkSync(f.governed.dir, linked);
    expect(f.reader(linked).state).toBe("present");
  });

  test("records that cannot be read answer unreadable on a registered harness", async () => {
    const f = await fixture();
    const reader = homeApproverReader({
      hangarRoot: f.root,
      snapshot: () => ({ state: "unreadable", reason: "torn" }),
      harnesses: () => [f.governed, f.plain],
      now: f.now,
    });
    expect(reader(f.governed.dir)).toEqual({ state: "unreadable", reason: "torn" });
    const throwing = homeApproverReader({
      hangarRoot: f.root,
      snapshot: () => {
        throw new Error("boom");
      },
      harnesses: () => [f.governed],
      now: f.now,
    });
    expect(throwing(f.governed.dir).state).toBe("unreadable");
  });

  test("a harness Home does not govern answers its own file, read fresh on every call", async () => {
    const f = await fixture();
    expect(f.reader(f.plain.dir)).toEqual({ state: "absent" });
    const list = (owner: string) => ({
      v: 1,
      epoch: 1,
      generatedAt: new Date(T0).toISOString(),
      harness: f.plain.id,
      owner,
      governedSince: new Date(T0).toISOString(),
      members: [],
      links: [],
      accessRoot: realpathSync(f.root),
    });
    // Every clock held still: each call still reads the file as it is now.
    const clock = spyOn(Date, "now").mockImplementation(() => T0);
    try {
      writeList(f.plain.dir, list(f.owner));
      expect(readApproverProjection(f.plain.dir).state).toBe("present");
      const first = f.reader(f.plain.dir);
      if (first.state !== "present") throw new Error(first.state);
      expect(first.projection.owner).toBe(f.owner);
      writeList(f.plain.dir, list(f.ana));
      const second = f.reader(f.plain.dir);
      if (second.state !== "present") throw new Error(second.state);
      expect(second.projection.owner).toBe(f.ana);
      rmSync(listFile(f.plain.dir));
      expect(f.reader(f.plain.dir)).toEqual({ state: "absent" });
      // A directory that is no registered harness reads its file the same way.
      const stray = join(f.base, "stray");
      mkdirSync(stray);
      writeList(stray, { ...list(f.owner), harness: "hrn_00000000000000a3" });
      expect(f.reader(stray).state).toBe("present");
      rmSync(listFile(stray));
      expect(f.reader(stray)).toEqual({ state: "absent" });
    } finally {
      clock.mockRestore();
    }
  });
});

describe("the hold: a governed harness's own list is in place", () => {
  test("in place only while a governed harness's file is present and written from these records", async () => {
    const f = await fixture();
    const inPlace = (harness: AccessHarness) =>
      approverListInPlace({
        hangarRoot: f.root,
        snapshot: loadAccessSnapshot(f.root),
        harness,
        dir: harness.dir,
        now: f.now(),
      });
    expect(inPlace(f.governed)).toBe(true);
    expect(inPlace(f.plain)).toBe(true);
    const written = JSON.parse(readFileSync(listFile(f.governed.dir), "utf8"));
    // A list another Home wrote is not this Home's list.
    writeList(f.governed.dir, { ...written, accessRoot: join(f.base, "another-home") });
    expect(inPlace(f.governed)).toBe(false);
    rmSync(listFile(f.governed.dir));
    expect(inPlace(f.governed)).toBe(false);
    // A harness Home does not govern holds nothing, file or none.
    expect(existsSync(listFile(f.plain.dir))).toBe(false);
    expect(inPlace(f.plain)).toBe(true);
    // Records that cannot be read hold every harness.
    expect(
      approverListInPlace({
        hangarRoot: f.root,
        snapshot: { state: "unreadable", reason: "torn" },
        harness: f.plain,
        dir: f.plain.dir,
        now: f.now(),
      }),
    ).toBe(false);
  });
});
