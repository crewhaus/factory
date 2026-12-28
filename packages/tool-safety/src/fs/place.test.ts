/**
 * What a walk says of a path it cannot place, and when two paths are one place.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import {
  PATH_MAX,
  type SafeFsCode,
  checkRelocatedLinks,
  copyTreeSafe,
  diskName,
  physicalPlace,
  placeKey,
  placesOverlap,
  probeKind,
  relativeToPlace,
  resolveAmong,
  resolveContained,
  samePlace,
  unresolvedReason,
  walkContained,
  writeFileSafe,
} from "./index";
import { sameName } from "./names";
import {
  type Overlay,
  type PlannedEntry,
  physicalFromIn,
  placeOnDisk,
  tooLongToAsk,
} from "./resolve";

let base: string;
let foldsCase: boolean;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "place-")));
  mkdirSync(join(base, "store", "deep"), { recursive: true });
  mkdirSync(join(base, "other"));
  writeFileSync(join(base, "store", "a.txt"), "a");
  writeFileSync(join(base, "other", "a.txt"), "a");
  linkSync(join(base, "store", "a.txt"), join(base, "other", "second-name.txt"));
  symlinkSync("store", join(base, "alias"));
  symlinkSync("round", join(base, "round"));
  foldsCase = existsSync(join(base, "STORE"));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("why a place could not be looked up", () => {
  const codeOf = (given: string): [SafeFsCode | "ok", string | undefined] => {
    const out = resolveContained(base, given);
    return out.ok ? ["ok", undefined] : [out.code, unresolvedReason(out)];
  };

  test("each refusal says its own, and names no path; a path outside has none", () => {
    expect(codeOf("store/new.txt")).toEqual(["ok", undefined]);
    expect(codeOf("../elsewhere")).toEqual(["escapes-root", undefined]);
    for (const [given, code, says] of [
      ["round", "is-symlink", "its links loop"],
      ["n".repeat(300), "path-too-long", "longer than the system takes"],
      ["a\u0000b", "invalid-path", "a NUL byte"],
    ] as const) {
      const [got, why] = codeOf(given);
      expect(got).toBe(code);
      expect(why).toContain(says);
      expect(why).not.toContain(given);
      expect(why).not.toContain(base);
    }
    const noRoot = resolveContained(join(base, "gone"), "x");
    expect(noRoot.ok ? undefined : unresolvedReason(noRoot)).toContain("the workspace root");
    const closed = { ok: false, code: "permission-denied", reason: "", path: "x" } as const;
    expect(unresolvedReason(closed)).toContain("may not be searched");
  });

  test("physicalPlace: the same walk with no root, and its error as a refusal", () => {
    expect(physicalPlace(join(base, "alias", "new.txt"))).toEqual({
      ok: true,
      real: join(base, "store", "new.txt"),
    });
    expect(physicalPlace(join(base, "round", "x"))).toMatchObject({
      ok: false,
      code: "is-symlink",
    });
    expect(physicalPlace(join(base, "n".repeat(300)))).toMatchObject({
      ok: false,
      code: "path-too-long",
    });
  });
});

describe("what is too long to ask about", () => {
  test("a write and a copy to such a name say so, as a read does", () => {
    const long = "n".repeat(300);
    const exact = "n".repeat(PATH_MAX - Buffer.byteLength(base) - 1);
    for (const name of [long, exact, `${long}/x`]) {
      for (const said of [
        writeFileSafe(base, name, "x", {}),
        writeFileSafe(base, name, "x", { createParents: true }),
        copyTreeSafe(base, "store/a.txt", base, name, { maxEntries: 10 }),
        checkRelocatedLinks(base, name, base, "moved"),
      ]) {
        expect(said).toMatchObject({ ok: false, code: "path-too-long" });
      }
    }
    expect(readdirSync(base).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("on Windows a name longer than a volume holds, each part of it by itself; elsewhere the one length", () => {
    const at = (name: string): string => `C:\\ws\\${name}`;
    for (const [p, tooLong] of [
      [at("n".repeat(255)), false],
      [at("n".repeat(256)), true],
      // Units of UTF-16, not bytes.
      [at("é".repeat(255)), false],
      [at("é".repeat(256)), true],
      // A stream is a second name behind the file's.
      [at(`${"n".repeat(255)}:${"s".repeat(255)}`), false],
      [at(`n:${"s".repeat(256)}`), true],
      [at(`${"d".repeat(200)}\\`.repeat(163).slice(0, 32_766 - at("").length)), false],
      [at(`${"d".repeat(200)}\\`.repeat(163).slice(0, 32_767 - at("").length)), true],
    ] as const) {
      expect([p.length, tooLongToAsk(p, "win32")]).toEqual([p.length, tooLong]);
    }
    if (process.platform === "win32") return;
    // The system itself refuses any other length, so it is asked.
    for (const more of [-1, 0, 1]) {
      expect(tooLongToAsk(`/${"n".repeat(PATH_MAX - 1 + more)}`)).toBe(more === 0);
    }
  });
});

describe("two paths, one place", () => {
  test("a link and a second name are the same entry; an equal neighbour is not", () => {
    const at = (...names: string[]) => join(base, ...names);
    expect(samePlace(at("store"), at("alias"))).toBe(true);
    expect(samePlace(at("store", "a.txt"), at("other", "second-name.txt"))).toBe(true);
    expect(samePlace(at("store", "a.txt"), at("other", "a.txt"))).toBe(false);
    expect(placeKey(at("store"))).toBe(placeKey(at("alias")));
    expect(placeKey(at("store"))).not.toBe(placeKey(at("other")));
  });

  test("what is not there is compared as text", () => {
    const gone = join(base, "gone");
    expect(samePlace(gone, gone)).toBe(true);
    expect(samePlace(gone, join(base, "gone-too"))).toBe(false);
    expect(placeKey(gone)).toBe(gone);
  });

  test("a path below a directory, whichever way the directory is spelled", () => {
    const store = join(base, "store");
    expect(relativeToPlace(store, store)).toBe("");
    expect(relativeToPlace(store, join(store, "deep", "new"))).toBe(join("deep", "new"));
    expect(relativeToPlace(store, join(base, "alias", "new", "x"))).toBe(join("new", "x"));
    expect(relativeToPlace(store, join(base, "store-2"))).toBeUndefined();
    expect(relativeToPlace(join(base, "gone"), join(base, "other"))).toBeUndefined();
    expect(placesOverlap(store, join(base, "alias", "deep"))).toBe(true);
    expect(placesOverlap(join(base, "alias", "deep"), store)).toBe(true);
    expect(placesOverlap(store, join(base, "other"))).toBe(false);
  });

  test("another letter case is the same place where the disk opens it, and only there", () => {
    const store = join(base, "store");
    const shouted = join(base, "STORE");
    expect(samePlace(store, shouted)).toBe(foldsCase);
    expect(relativeToPlace(store, join(shouted, "x"))).toBe(foldsCase ? "x" : undefined);
    expect(placesOverlap(store, join(shouted, "x"))).toBe(foldsCase);
  });
});

describe("the spelling of a place", () => {
  const real = (given: string, spelling?: "written" | "disk"): string => {
    const out = resolveContained(base, given, spelling === undefined ? {} : { spelling });
    if (!out.ok) throw new Error(out.reason);
    return out.real;
  };

  test("a file with a second name keeps the one it was asked by", () => {
    for (const given of ["store/a.txt", "other/second-name.txt"]) {
      expect(real(given, "disk")).toBe(join(base, given));
    }
  });

  test("what is there is spelled as the disk does when asked, and what is not as written", () => {
    if (!foldsCase) return;
    expect(real("STORE/A.txt")).toBe(join(base, "STORE", "A.txt"));
    expect(real("STORE/Deep/New/x", "disk")).toBe(join(base, "store", "deep", "New", "x"));
    // The second name's own spelling is not the system's to give; its folder's is.
    expect(real("OTHER/Second-Name.txt", "disk").startsWith(join(base, "other/"))).toBe(true);
    const link = resolveContained(base, "STORE/../ALIAS", { spelling: "disk", followLeaf: false });
    expect(link).toMatchObject({ ok: true, real: join(base, "ALIAS") });
  });

  test("each name the system calls another way stays as written, and those around it are spelled", () => {
    if (!foldsCase) return;
    // The system's name for `store` here is the link beside it, as Windows gives
    // the long name for a short one.
    const ws = basename(base);
    const native = nodeFs.realpathSync.native;
    const answers = spyOn(nodeFs.realpathSync, "native").mockImplementation(((p: string) =>
      native(p).replace(join(ws, "store"), join(ws, "alias"))) as typeof native);
    try {
      expect(real("STORE/Deep/New", "disk")).toBe(join(base, "STORE", "deep", "New"));
      expect(real("OTHER/A.txt", "disk")).toBe(join(base, "other", "a.txt"));
      expect(diskName(join(base, "STORE", "Deep"))?.endsWith(join(ws, "alias", "deep"))).toBe(true);
    } finally {
      answers.mockRestore();
    }
  });

  test("a file the system gives no name for is still in a folder spelled as the disk does", () => {
    if (!foldsCase) return;
    const native = nodeFs.realpathSync.native;
    const answers = spyOn(nodeFs.realpathSync, "native").mockImplementation(((p: string) => {
      if (/a\.txt$/i.test(p)) throw Object.assign(new Error("closed"), { code: "EACCES" });
      return native(p);
    }) as typeof native);
    try {
      expect(real("OTHER/A.txt", "disk")).toBe(join(base, "other", "A.txt"));
    } finally {
      answers.mockRestore();
    }
  });

  test("a place reached by another name of its volume is spelled below it", () => {
    // macOS has a second way to a directory of the data volume, with no link in it.
    const second = join("/System/Volumes/Data", base);
    if (!foldsCase || !existsSync(second) || realpathSync(second) !== base) return;
    expect(placeOnDisk(join(second, "STORE", "Deep", "New"))).toEqual({
      at: join(second, "store", "deep", "New"),
      named: join(base, "store", "deep", "New"),
    });
  });

  test("a directory already known keeps its own spelling", () => {
    if (!foldsCase) return;
    const at = join(base, "STORE");
    const known = { lexical: at, physical: at };
    expect(placeOnDisk(join(at, "Deep"), { known }).at).toBe(join(at, "deep"));
    expect(placeOnDisk(join(base, "OTHER"), { known }).at.endsWith(`${sep}other`)).toBe(true);
  });

  test("the system's own name for a place, and none for what is not there", () => {
    const written = join(base, foldsCase ? "OTHER" : "other", "a.txt");
    expect(diskName(written)?.endsWith(join("other", "a.txt"))).toBe(true);
    expect(diskName(join(base, "gone"))).toBeUndefined();
  });

  test("a name with a stream behind it is not the file's own name", () => {
    expect(sameName("Store", "store")).toBe(true);
    expect(sameName("a.txt:Notes", "a.txt:notes")).toBe(true);
    expect(sameName("a.txt:notes", "a.txt")).toBe(false);
    expect(sameName("a.txt", "b.txt")).toBe(false);
  });

  test("the name itself is never followed when it is asked about", () => {
    // A link beside the root that leads into it is still a name outside.
    const ws = join(base, "ws");
    mkdirSync(ws);
    symlinkSync(ws, join(base, "to-ws"));
    symlinkSync(base, join(ws, "up"));
    expect(resolveContained(ws, "up/to-ws", { followLeaf: false })).toMatchObject({
      ok: false,
      code: "escapes-root",
    });
    expect(resolveContained(ws, "up/to-ws")).toMatchObject({ ok: true, real: ws });
  });
});

describe("a place in one root of several", () => {
  test("any of them holds it, a file may be one, and beyond them the reason is not told", () => {
    const [store, other] = [join(base, "store"), join(base, "other")];
    symlinkSync(join(other, "a.txt"), join(store, "across"));
    symlinkSync(base, join(store, "up"));
    expect(resolveAmong([store, other], join(store, "across"))).toEqual({
      ok: true,
      real: join(other, "a.txt"),
    });
    expect(resolveAmong([store], join(store, "across"))).toMatchObject({ code: "escapes-root" });
    expect(resolveAmong([join(store, "a.txt")], join(store, "a.txt"))).toMatchObject({ ok: true });
    expect(resolveAmong([join(base, "gone")], store)).toMatchObject({ code: "escapes-root" });
    symlinkSync("own-round", join(store, "own-round"));
    expect(resolveAmong([store], join(store, "own-round"))).toMatchObject({ code: "is-symlink" });
    expect(resolveAmong([store], join(store, "up", "round"))).toMatchObject({
      code: "escapes-root",
    });
  });
});

describe("the operations keep a reason to what is inside", () => {
  test("a write, a copy and a move past a link that leads out say only that", () => {
    const beside = realpathSync(mkdtempSync(join(tmpdir(), "place-beside-")));
    try {
      symlinkSync("round", join(beside, "round"));
      symlinkSync(beside, join(base, "out"));
      symlinkSync(join("out", "round"), join(base, "store", "deep", "to-round"));
      const given = join("out", "round", "x.txt");
      for (const said of [
        writeFileSafe(base, given, "x", {}),
        writeFileSafe(base, given, "x", { createParents: true }),
        copyTreeSafe(base, "store/a.txt", base, given, { maxEntries: 10 }),
        checkRelocatedLinks(base, "store/a.txt", base, given),
        checkRelocatedLinks(base, "out/round/x", base, "store/x"),
      ]) {
        expect(said).toMatchObject({ ok: false, code: "escapes-root" });
      }
      expect(writeFileSafe(base, "round/x.txt", "x", {})).toMatchObject({ code: "is-symlink" });
    } finally {
      rmSync(beside, { recursive: true, force: true });
    }
  });

  test("a folder link that respells the root is inside for a write too", () => {
    if (!foldsCase) return;
    symlinkSync(join(base.toUpperCase(), "store"), join(base, "shouted"));
    expect(writeFileSafe(base, "shouted/one.txt", "1", {})).toMatchObject({ ok: true });
    expect(writeFileSafe(base, "shouted/n/two.txt", "2", { createParents: true })).toMatchObject({
      ok: true,
    });
    expect(existsSync(join(base, "store", "n", "two.txt"))).toBe(true);
  });
});

describe("a link that spells the root another way", () => {
  let ws: string;
  let other: string;
  beforeAll(() => {
    ws = join(base, "spelt");
    other = ws.toUpperCase();
    mkdirSync(join(ws, "tree"), { recursive: true });
    mkdirSync(join(ws, "dir"));
    writeFileSync(join(ws, "in.txt"), "in");
    if (!foldsCase) return;
    symlinkSync(join(other, "in.txt"), join(ws, "tree", "to-in"));
    symlinkSync(join(other, "dir"), join(ws, "to-dir"));
    symlinkSync(join(other, "in.txt"), join(ws, "leaf"));
  });

  test("a copy and a move keep it, and go through it to their destination", () => {
    if (!foldsCase) return;
    const copy = (from: string, to: string) =>
      copyTreeSafe(ws, from, ws, to, { maxEntries: 10, symlinks: "copy" });
    expect(copy("tree", "copied")).toMatchObject({ ok: true, symlinks: 1, outsideLinks: [] });
    expect(copy("in.txt", "to-dir/one.txt")).toMatchObject({ ok: true });
    expect(readdirSync(join(ws, "dir"))).toEqual(["one.txt"]);
    expect(checkRelocatedLinks(ws, "tree", ws, "moved")).toMatchObject({ ok: true, links: 1 });
    expect(checkRelocatedLinks(ws, "in.txt", ws, "to-dir/two.txt")).toMatchObject({ ok: true });
  });

  test("an overwrite through it writes the file, and a walk says it leads inside", () => {
    if (!foldsCase) return;
    const options = { overwrite: true, leafSymlink: "follow-contained" } as const;
    expect(writeFileSafe(ws, "leaf", "new", options)).toMatchObject({ ok: true });
    expect(readFileSync(join(ws, "in.txt"), "utf8")).toBe("new");
    const walked = walkContained(ws, ".", { maxEntries: 50, maxDepth: 4 });
    if (!walked.ok) throw new Error(walked.reason);
    const leaf = walked.entries.find(({ rel }) => rel === "leaf");
    expect(leaf?.link).toMatchObject({ inside: true, dangling: false });
  });

  test("a loop it leads to is inside, so the reason is told", () => {
    if (!foldsCase) return;
    symlinkSync("round", join(ws, "round"));
    symlinkSync(join(other, "round"), join(ws, "to-round"));
    expect(resolveContained(ws, "to-round/x")).toMatchObject({ code: "is-symlink" });
    expect(resolveAmong([ws], join(ws, "to-round"))).toMatchObject({ code: "is-symlink" });
  });

  test("a plan is asked by the root's own spelling, link after link", () => {
    if (!foldsCase) return;
    const plan = (entries: Record<string, string>): Overlay =>
      new Map<string, PlannedEntry>([
        [join(ws, "made"), { kind: "directory" }],
        ...Object.entries(entries).map(
          ([name, text]) => [join(ws, "made", name), { kind: "symlink", text }] as const,
        ),
      ]);
    const lands = (text: string, entries: Record<string, string>) =>
      physicalFromIn(ws, join(ws, "made"), text, { overlay: plan(entries) });
    const through = join(other, "made", "next", "x");
    expect(lands(through, { next: "../dir" })).toEqual({ at: join(ws, "dir", "x"), inside: true });
    expect(lands(through, { next: "../.." })).toEqual({ at: join(base, "x"), inside: false });
    expect(() => lands(through, { next: join(other, "made", "next") })).toThrow("symbolic links");
  });
});

describe.skipIf(process.platform !== "darwin")(
  "a link through the system's own name for a directory",
  () => {
    test("is refused by every operation, and nothing is made through it", () => {
      const ws = join(base, "numbered");
      const beside = join(base, "numbered-beside");
      mkdirSync(join(ws, "tree"), { recursive: true });
      mkdirSync(beside);
      writeFileSync(join(beside, "there.txt"), "x");
      writeFileSync(join(ws, "a.txt"), "a");
      symlinkSync(beside, join(ws, "next"));
      const { dev, ino } = statSync(ws, { bigint: true });
      const by = `/.vol/${dev}/${ino}`;
      symlinkSync(`${by}/next`, join(ws, "way"));
      symlinkSync(`${by}/next/new.txt`, join(ws, "leaf"));
      symlinkSync(`${by}/next`, join(ws, "tree", "way"));
      const follow = { overwrite: true, leafSymlink: "follow-contained" } as const;
      for (const [what, said] of Object.entries({
        resolve: resolveContained(ws, "way/new.txt"),
        "resolve, one of several roots": resolveAmong([ws], join(ws, "way", "there.txt")),
        write: writeFileSafe(ws, "way/new.txt", "x", {}),
        "write, with its folders": writeFileSafe(ws, "way/n/new.txt", "x", { createParents: true }),
        "write through the name": writeFileSafe(ws, "leaf", "x", follow),
        "copy to it": copyTreeSafe(ws, "a.txt", ws, "way/new.txt", {
          maxEntries: 10,
          symlinks: "copy",
        }),
        "copy it": copyTreeSafe(ws, "tree", ws, "copied", { maxEntries: 10, symlinks: "copy" }),
        "move to it": checkRelocatedLinks(ws, "a.txt", ws, "way/new.txt"),
        "move it": checkRelocatedLinks(ws, "tree", ws, "moved"),
      })) {
        expect({ what, said }).toMatchObject({ what, said: { ok: false, code: "escapes-root" } });
      }
      const walked = walkContained(ws, ".", { maxEntries: 50, maxDepth: 4 });
      if (!walked.ok) throw new Error(walked.reason);
      expect(walked.entries.find(({ rel }) => rel === "way")?.link?.inside).toBe(false);
      expect(relativeToPlace(ws, `${by}/next/new.txt`)).toBeUndefined();
      expect(readdirSync(beside)).toEqual(["there.txt"]);
      expect(existsSync(join(ws, "copied"))).toBe(false);
    });
  },
);

describe.skipIf(process.platform === "win32")("a link whose text is not UTF-8", () => {
  test("no place is given for it, and nothing copies or moves it as another link", () => {
    const dir = join(base, "bytes");
    mkdirSync(dir);
    const made = Bun.spawnSync(["sh", "-c", `ln -s "$(printf '\\377')" one`], { cwd: dir });
    expect(made.exitCode).toBe(0);
    const at = resolveContained(base, "bytes/one/x");
    expect(at).toMatchObject({ ok: false, code: "unreadable-link" });
    expect(at.ok ? undefined : unresolvedReason(at)).toContain("not UTF-8");
    expect(copyTreeSafe(base, "bytes", base, "copied", { maxEntries: 10 })).toMatchObject({
      ok: false,
      code: "unreadable-link",
    });
    expect(existsSync(join(base, "copied"))).toBe(false);
    expect(checkRelocatedLinks(base, "bytes", base, "moved")).toMatchObject({
      ok: false,
      code: "unreadable-link",
    });
  });
});

test("a path at the longest length is too long to every question, not absent", () => {
  const deep = join(base, "n".repeat(PATH_MAX - Buffer.byteLength(base) - 1));
  expect(probeKind(deep)).toMatchObject({ ok: false, code: "path-too-long" });
  expect(probeKind(`${deep}n`)).toMatchObject({ ok: false, code: "path-too-long" });
});
