/**
 * A row keeps its id and its place while Home records GitHub access for it: what the reader
 * makes of Home's file, and what `upsert`, `remove` and `heldBy` do with the answer.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openHarnessRegistry as openWatchmeRegistry } from "@crewhaus/watchme-store";
import { HOME_ACCESS_REL, atHome, readRecordedAccess, unbindCommand } from "./github-access";
import { HARNESS_IDENTITY_REL } from "./identity";
import { HarnessHeldError, openHangarRegistry } from "./registry";

const A = "hrn_00000000000000aa";
const B = "hrn_00000000000000bb";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function world() {
  const root = mkdtempSync(join(tmpdir(), "crewhaus-access-"));
  roots.push(root);
  const warnings: string[] = [];
  const open = (hangar: string | undefined = join(root, "home"), env = {}) =>
    openHangarRegistry({
      root: join(root, "registry"),
      watchmeRoot: join(root, "watchme"),
      ...(hangar !== undefined ? { hangarRoot: hangar } : {}),
      env,
      onWarn: (message) => warnings.push(message),
    });
  return {
    root,
    warnings,
    open,
    reg: open(),
    harness(name: string, id?: string): string {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      if (id !== undefined) this.names(dir, id);
      return dir;
    },
    names(dir: string, id: string): void {
      const file = join(dir, HARNESS_IDENTITY_REL);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ v: 1, id, createdAt: "t" }));
    },
    /** What Home's file holds, as text; `undefined` takes it away. */
    record(text: string | undefined, home = "home"): void {
      const file = join(root, home, HOME_ACCESS_REL);
      mkdirSync(dirname(file), { recursive: true });
      if (text === undefined) rmSync(file, { force: true });
      else writeFileSync(file, text);
    },
  };
}
const access = (id: string, ...names: string[]): string =>
  JSON.stringify({
    v: 1,
    rev: 1,
    bindings: { [id]: Object.fromEntries(names.map((n) => [n, {}])) },
  });

describe("Home's record of GitHub access", () => {
  test("only a file that is not there, or does not name the id, is no", () => {
    const w = world();
    const said = () => readRecordedAccess(join(w.root, "home"), A).state;
    expect(said()).toBe("none");
    w.record(undefined);
    expect(said()).toBe("none");
    for (const [text, state] of [
      [access(B, "app"), "none"],
      [access(A), "none"],
      [access(A, "app"), "recorded"],
      ["", "unreadable"],
      ["{", "unreadable"],
      ["[]", "unreadable"],
      [JSON.stringify({ v: 2, bindings: {} }), "unreadable"],
      [JSON.stringify({ v: 1 }), "unreadable"],
      [JSON.stringify({ v: 1, bindings: { [B]: "app" } }), "unreadable"],
      [`${access(B, "app")}${" ".repeat(1024 * 1024)}`, "unreadable"],
    ] as const) {
      w.record(text);
      expect([text.slice(0, 60), said()]).toEqual([text.slice(0, 60), state]);
    }
  });

  test("something else in the file's place, or its directory's, is not no", () => {
    const w = world();
    const said = () => readRecordedAccess(join(w.root, "home"), A).state;
    const file = join(w.root, "home", HOME_ACCESS_REL);
    mkdirSync(file, { recursive: true });
    expect(said()).toBe("unreadable");
    rmSync(dirname(file), { recursive: true });
    writeFileSync(dirname(file), "");
    expect(said()).toBe("unreadable");
  });
});

describe("a row with GitHub access on record", () => {
  for (const [whose, id] of [
    ["the row's id", A],
    ["the id its harness's file names", B],
  ] as const) {
    test(`keeps its id where the access is under ${whose}, and the rest is refreshed`, () => {
      const w = world();
      const dir = w.harness("bot", A);
      expect(w.reg.upsert({ dir }).id).toBe(A);
      w.names(dir, B);
      for (const text of [access(id, "app"), "{"]) {
        w.record(text);
        w.warnings.length = 0;
        const kept = w.reg.upsert({ dir, specName: "renamed" });
        expect([kept.id, kept.specName]).toEqual([A, "renamed"]);
        expect(w.reg.list().map((e) => e.id)).toEqual([A]);
        expect(w.warnings).toHaveLength(1);
        expect(w.warnings[0]).toContain(`Harness ${A} keeps its id`);
        expect(w.warnings[0]).not.toContain("\n");
      }
      expect(existsSync(join(w.root, "home", "control", "id-map.jsonl"))).toBe(false);
      w.record(access(id));
      w.warnings.length = 0;
      expect(w.reg.upsert({ dir }).id).toBe(B);
      expect(w.warnings).toEqual([]);
    });
  }

  test("the warning names each binding and the command that ends it", () => {
    const w = world();
    const dir = w.harness("bot", A);
    w.reg.upsert({ dir });
    w.names(dir, B);
    w.record(access(A, "app"));
    w.reg.upsert({ dir });
    expect(w.warnings.at(-1)).toEndWith(
      `GitHub access on record for it (app). End it first: crewhaus repo unbind app --harness ${A}`,
    );
    w.record(access(A, "docs", "app"));
    w.reg.upsert({ dir });
    expect(w.warnings.at(-1)).toEndWith(
      `(app, docs). End each first: crewhaus repo unbind app --harness ${A}; crewhaus repo unbind docs --harness ${A}`,
    );
  });

  test("a link to its folder is the same harness, not a new row", () => {
    const w = world();
    const dir = w.harness("bot", A);
    w.reg.upsert({ dir });
    w.record(access(A, "app"));
    w.names(dir, B);
    const link = join(w.root, "link");
    symlinkSync(dir, link, "junction");
    expect(w.reg.upsert({ dir: link })).toMatchObject({ id: A, dir });
    expect(w.reg.get(link)?.id).toBe(A);
    expect(w.reg.list()).toHaveLength(1);
    const other = w.reg.upsert({ dir: w.harness("other") });
    expect(() => w.reg.relocate(other.id, link)).toThrow("already registered");
  });

  test("is not removed, by id or by folder, until the access ends", () => {
    const w = world();
    const dir = w.harness("bot", A);
    w.reg.upsert({ dir });
    const file = w.reg.path;
    const before = readFileSync(file, "utf8");
    for (const text of [access(A, "app"), "{"]) {
      w.record(text);
      for (const key of [A, dir]) expect(() => w.reg.remove(key)).toThrow(HarnessHeldError);
    }
    expect(readFileSync(file, "utf8")).toBe(before);
    w.record(access(B, "app"));
    expect(w.reg.remove(A)).toBe(true);
  });

  test("counts at the registry's own default Home too, whatever root a variable names", () => {
    const w = world();
    const dir = w.harness("bot", A);
    const reg = w.open(undefined, { CREWHAUS_HANGAR_ROOT: join(w.root, "elsewhere") });
    reg.upsert({ dir });
    w.record(access(A, "app"), join("registry", "hangar"));
    w.names(dir, B);
    expect(reg.upsert({ dir }).id).toBe(A);
    expect(() => reg.remove(A)).toThrow(HarnessHeldError);
  });

  test("counts at every Home the list was told of, whoever asks, and names that Home", () => {
    const w = world();
    const dir = w.harness("bot", A);
    const other = join(w.root, "other home");
    w.open(other).upsert({ dir });
    w.record(access(A, "app"), "other home");
    w.names(dir, B);
    const ends = `crewhaus repo unbind app --harness ${A}`;
    const plain = w.open(join(w.root, "registry", "hangar"));
    expect(plain.heldBy(dir)).toBeUndefined();
    w.open(other).noteHome(other);
    w.open(other).noteHome(other);
    expect(JSON.parse(readFileSync(plain.path, "utf8")).homeRoots).toEqual([other]);
    expect(plain.homes()).toEqual([join(w.root, "registry", "hangar"), other]);
    expect(plain.upsert({ dir }).id).toBe(A);
    expect(plain.heldBy(dir)).toEndWith(unbindCommand("app", A, other));
    expect(w.open(other).heldBy(dir)).toEndWith(`first: ${ends}`);
    // Said for one who does not manage Home, the refusal has no folder and no command in it.
    const refusal = (): HarnessHeldError => {
      try {
        plain.remove(A);
      } catch (err) {
        if (err instanceof HarnessHeldError) return err;
      }
      throw new Error("removed");
    };
    expect(refusal().message).toContain(other);
    expect(refusal().forAnyone).toBe(
      `Harness ${A} keeps its id and its place on Home's list: another Home that serves this list has GitHub access on record for it (app). Someone who manages that Home can end it.`,
    );
    expect(plain.heldBy(dir, { forAnyone: true })).toBe(refusal().forAnyone);
    expect(plain.heldBy(A, { forAnyone: true })).toBe(refusal().forAnyone);
    w.record("{", "other home");
    expect(refusal().forAnyone).toEndWith("Someone who manages that Home can repair it.");
    expect(refusal().forAnyone).not.toContain(w.root);
    expect(plain.heldBy(dir)).toContain(join(other, HOME_ACCESS_REL));
    rmSync(other, { recursive: true });
    expect(plain.upsert({ dir }).id).toBe(B);
  });

  test("the default Home is not written down, and what else is in its place is passed over", () => {
    const w = world();
    const reg = w.open(join(w.root, "registry", "hangar"));
    reg.noteHome(join(w.root, "registry", "hangar"));
    expect(existsSync(reg.path)).toBe(false);
    reg.upsert({ dir: w.harness("bot", A) });
    const doc = JSON.parse(readFileSync(reg.path, "utf8"));
    writeFileSync(reg.path, JSON.stringify({ ...doc, homeRoots: [7, "relative", null] }));
    expect(reg.homes()).toEqual([join(w.root, "registry", "hangar")]);
  });

  test("a list that cannot be read is left as it is, and said once with its path", () => {
    const w = world();
    const other = join(w.root, "other home");
    const reg = w.open(other);
    mkdirSync(dirname(reg.path), { recursive: true });
    for (const text of ["{", '{"schemaVersion": 2, "harnesses": [', "[]", ""]) {
      writeFileSync(reg.path, text);
      w.warnings.length = 0;
      reg.noteHome(other);
      expect(readFileSync(reg.path, "utf8")).toBe(text);
      expect(w.warnings.filter((line) => line.includes("left as it is"))).toEqual([
        expect.stringContaining(reg.path),
      ]);
    }
    // One that is not there is no damage: it is made.
    rmSync(reg.path);
    expect(reg.unreadable()).toBeUndefined();
    reg.noteHome(other);
    expect(JSON.parse(readFileSync(reg.path, "utf8")).homeRoots).toEqual([other]);
    expect(reg.unreadable()).toBeUndefined();
  });

  test("a list that is not one, or has a row that names no folder, is named, and no start writes over it", () => {
    const w = world();
    const other = join(w.root, "other home");
    const reg = w.open(other);
    const dir = w.harness("bot");
    const row = { id: A, dir, specName: "bot", registeredAt: "2026-01-01T00:00:00.000Z" };
    mkdirSync(dirname(reg.path), { recursive: true });
    for (const text of [
      JSON.stringify({ v: 2, harnesses: { [A]: row } }),
      JSON.stringify({ v: 2, harnesses: [row, { id: B, specName: "lost" }] }),
      JSON.stringify({ v: 2, harnesses: [row, "lost"] }),
      `{"v":2,"harnesses":[${JSON.stringify(row)}`,
    ]) {
      writeFileSync(reg.path, text);
      w.warnings.length = 0;
      expect(reg.unreadable()).toBe(reg.path);
      reg.noteHome(other);
      expect(w.warnings).toEqual([expect.stringContaining("left as it is")]);
      expect(readFileSync(reg.path, "utf8")).toBe(text);
    }
    // A link whose target is away is a list that is there: it stays a link, and nothing is
    // made behind it.
    rmSync(reg.path);
    symlinkSync(join(w.root, "away.json"), reg.path);
    w.warnings.length = 0;
    expect(reg.unreadable()).toBe(reg.path);
    reg.noteHome(other);
    expect(w.warnings).toHaveLength(1);
    expect(lstatSync(reg.path).isSymbolicLink()).toBe(true);
    expect(existsSync(join(w.root, "away.json"))).toBe(false);
    // Two rows for one folder are one harness: nothing of the list is lost.
    rmSync(reg.path);
    writeFileSync(reg.path, JSON.stringify({ v: 2, harnesses: [row, { ...row, id: B }] }));
    expect(reg.unreadable()).toBeUndefined();
  });

  test("reading a list with a row that names no folder answers the others and writes nothing", () => {
    const w = world();
    const reg = w.open();
    const row = (id: string, dir: string) => ({ id, dir, specName: "bot", missingSince: null });
    mkdirSync(dirname(reg.path), { recursive: true });
    const text = JSON.stringify({
      v: 2,
      harnesses: [row(A, join(w.root, "gone")), { id: B, specName: "lost" }, { dir: w.root }],
    });
    writeFileSync(reg.path, text);
    // One folder is gone and one row has no id yet: either is written down on a whole list.
    const rows = reg.list();
    expect(rows).toHaveLength(2);
    expect(rows.find((e) => e.id === A)?.missingSince).toBeString();
    expect(readFileSync(reg.path, "utf8")).toBe(text);
    writeFileSync(
      reg.path,
      JSON.stringify({ v: 2, harnesses: [row(A, join(w.root, "gone")), { dir: w.root }] }),
    );
    reg.list();
    const kept = JSON.parse(readFileSync(reg.path, "utf8")).harnesses;
    expect(kept.find((e: { id: string }) => e.id === A).missingSince).toBeString();
  });

  test("a row whose id is damaged answers under one stand-in, and no read or start writes it down", () => {
    const w = world();
    const other = join(w.root, "other home");
    const dir = w.harness("bot");
    const reg = w.open(other);
    mkdirSync(dirname(reg.path), { recursive: true });
    for (const id of [A.slice(0, -1), "", 7, null]) {
      const text = JSON.stringify({ v: 2, harnesses: [{ id, dir, specName: "bot" }] });
      writeFileSync(reg.path, text);
      expect(reg.unreadable()).toBe(reg.path);
      const [row] = reg.list();
      expect([row?.dir, row?.id]).toEqual([dir, expect.stringMatching(/^hrn_[0-9a-f]{16}$/)]);
      // Another process names it the same, so what is recorded under it is found again.
      expect(w.open(other).list()[0]?.id).toBe(row?.id as string);
      reg.noteHome(other);
      expect(reg.registerHook({ dir, originDetail: "run" }).ok).toBe(false);
      expect(readFileSync(reg.path, "utf8")).toBe(text);
    }
    // A row with no id at all is an old one: it gets its own, for good.
    writeFileSync(reg.path, JSON.stringify({ v: 2, harnesses: [{ dir, specName: "bot" }] }));
    expect(reg.unreadable()).toBeUndefined();
    const { id } = reg.list()[0] as { id: string };
    expect(JSON.parse(readFileSync(reg.path, "utf8")).harnesses[0].id).toBe(id);
  });

  test("a command that lists its own folder, and the watchme import, leave a damaged list as it is", () => {
    const w = world();
    const reg = w.open();
    const dir = w.harness("bot");
    const watched = w.harness("watched");
    openWatchmeRegistry(join(w.root, "watchme"), { now: () => 1_000 }).register({
      dir: watched,
      specName: "watched",
      target: "cli",
    });
    const row = { id: A, dir, specName: "bot", registeredAt: "2026-01-01T00:00:00.000Z" };
    mkdirSync(dirname(reg.path), { recursive: true });
    const hook = (at: string) => reg.registerHook({ dir: at, originDetail: "compile" });
    for (const text of [
      JSON.stringify({ v: 2, harnesses: [row, { id: B, specName: "lost" }] }).slice(0, -3),
      JSON.stringify({ v: 2, harnesses: [row, { id: B, specName: "lost" }] }),
    ]) {
      writeFileSync(reg.path, text);
      for (const unasked of [
        () => expect(hook(w.harness("third"))).toEqual({ ok: false, error: expect.any(String) }),
        () => expect(hook(dir).ok).toBe(false),
        () => expect(reg.seedFromWatchme()).toEqual({ imported: 0 }),
      ]) {
        w.warnings.length = 0;
        unasked();
        expect(w.warnings).toEqual([expect.stringContaining("left as it is")]);
        expect(readFileSync(reg.path, "utf8")).toBe(text);
        expect(reg.unreadable()).toBe(reg.path);
      }
    }
    // What a person asks for is written, and a whole list takes both.
    expect(reg.upsert({ dir }).id).toBe(A);
    expect(reg.unreadable()).toBeUndefined();
    expect(hook(w.harness("third")).ok).toBe(true);
    expect(reg.seedFromWatchme()).toEqual({ imported: 1 });
  });

  test("a command for another Home is written for the shell it is pasted in", () => {
    const run = "crewhaus repo list";
    expect(atHome(run, undefined)).toBe(run);
    expect(atHome(run, "/srv/home", "linux")).toBe(`CREWHAUS_HANGAR_ROOT=/srv/home ${run}`);
    expect(atHome(run, "/o'k home", "darwin")).toBe(`CREWHAUS_HANGAR_ROOT='/o'\\''k home' ${run}`);
    expect(atHome(run, "C:\\o'k", "win32")).toBe(`$env:CREWHAUS_HANGAR_ROOT='C:\\o''k'; ${run}`);
  });

  test("heldBy answers for a row, and for an unlisted folder by its own id unless a row has it", () => {
    const w = world();
    const dir = w.harness("bot", A);
    const copy = w.harness("copy", A);
    w.record(access(A, "app"));
    expect(w.reg.heldBy(dir)).toEndWith(`crewhaus repo unbind app --harness ${A}`);
    w.reg.upsert({ dir });
    for (const key of [A, dir]) expect(w.reg.heldBy(key)).toContain(`--harness ${A}`);
    // A copy's file names the listed harness, whose access is not the copy's.
    expect(w.reg.heldBy(copy)).toBeUndefined();
    expect(w.reg.heldBy(w.harness("new"))).toBeUndefined();
  });
});
