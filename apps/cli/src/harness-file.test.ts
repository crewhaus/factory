/**
 * A file that holds what a harness learned is a regular file inside that harness, or in
 * the folder a person named: what is read is the whole of it, what is written lands there
 * or nowhere, and anything else at its name is refused with the reason and left as it is.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  HARNESS_FILE_MAX_BYTES,
  HarnessFileError,
  harnessFile,
  keepHarnessFile,
  makeHarnessFolder,
  readHarnessFile,
  requireHarnessFile,
  rewritePrivateFile,
  writeHarnessFile,
} from "./harness-file";

const noLinks = process.platform === "win32";
const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
}, 20_000);

/** A harness folder, and a folder beside it. */
function places(): { harness: string; outside: string } {
  const base = mkdtempSync(join(tmpdir(), "harness-file-"));
  made.push(base);
  const harness = join(base, "harness");
  const outside = join(base, "outside");
  mkdirSync(join(harness, ".crewhaus"), { recursive: true });
  mkdirSync(outside);
  return { harness, outside };
}

const modeOf = (path: string): number => statSync(path).mode & 0o777;
const refusedOf = (read: ReturnType<typeof readHarnessFile>): string =>
  read !== "absent" && "refused" in read ? read.refused : `not refused: ${JSON.stringify(read)}`;

describe("where a file is", () => {
  test("without a name of a person's it is the harness's own", () => {
    const { harness } = places();
    expect(harnessFile(harness, join(".crewhaus", "x.json"))).toEqual({
      root: harness,
      rel: join(".crewhaus", "x.json"),
      shown: join(harness, ".crewhaus", "x.json"),
    });
  });

  test("a name inside the harness keeps the harness as its root, `..notes` too", () => {
    const { harness } = places();
    for (const rel of ["..notes", join("..notes", "a.md"), join("deep", "er", "a.md")]) {
      expect(harnessFile(harness, "a.md", join(harness, rel))).toMatchObject({
        root: harness,
        rel,
      });
    }
    expect(harnessFile(harness, "a.md", { folder: harness })).toMatchObject({
      root: harness,
      rel: "a.md",
    });
    expect(harnessFile(harness, join("x", "a.md"), { folder: join(harness, "y") }).rel).toBe(
      join("y", "a.md"),
    );
  });

  test("a name elsewhere has the folder that holds it as its root", () => {
    const { harness, outside } = places();
    const out = join(outside, "mine.md");
    expect(harnessFile(harness, "a.md", out)).toEqual({
      root: outside,
      rel: "mine.md",
      shown: out,
    });
    expect(harnessFile(harness, join("x", "a.md"), { folder: outside })).toEqual({
      root: outside,
      rel: "a.md",
      shown: join(outside, "a.md"),
    });
    // The harness itself is no file in it.
    expect(harnessFile(harness, "a.md", harness).rel).toBe("harness");
    // What a person typed is what a message shows.
    const typed = `..${sep}lessons.md`;
    expect(harnessFile(process.cwd(), "a.md", typed).shown).toBe(typed);
  });
});

describe("reading and writing", () => {
  test("a new file is 0600 or has the mode it was given, and one that is there keeps its bits", () => {
    const { harness } = places();
    const own = harnessFile(harness, join("a", "b", "own.json"));
    const shared = harnessFile(harness, "shared.json");
    expect(readHarnessFile(own)).toBe("absent");
    expect(writeHarnessFile(own, "one")).toBeUndefined();
    expect(writeHarnessFile(shared, "two", 0o666)).toBeUndefined();
    expect(readHarnessFile(own)).toEqual({ text: "one" });
    if (noLinks) return;
    expect(modeOf(own.shown)).toBe(0o600);
    expect(modeOf(shared.shown)).toBe(0o666 & ~process.umask());
    chmodSync(own.shown, 0o640);
    expect(writeHarnessFile(own, "three")).toBeUndefined();
    expect([modeOf(own.shown), readFileSync(own.shown, "utf8")]).toEqual([0o640, "three"]);
  });

  test("a folder a person named that isn't there yet is made", () => {
    const { harness, outside } = places();
    const at = harnessFile(harness, "a.md", join(outside, "new", "er", "a.md"));
    expect(writeHarnessFile(at, "text")).toBeUndefined();
    expect(readFileSync(at.shown, "utf8")).toBe("text");
  });

  test("the folders it has to make get the mode a command asks for", () => {
    const { harness, outside } = places();
    for (const at of [
      harnessFile(harness, join("private", "in", "a.json")),
      harnessFile(harness, "a.json", join(outside, "private", "a.json")),
    ]) {
      expect(makeHarnessFolder(at, 0o700)).toBeUndefined();
      keepHarnessFile(at, "{}", { folderMode: 0o700 });
      if (!noLinks) expect(modeOf(join(at.shown, ".."))).toBe(0o700);
    }
  });

  test("a file one byte past the limit is refused, and one of just that size is read", () => {
    const { harness } = places();
    const at = harnessFile(harness, "big.jsonl");
    writeFileSync(at.shown, "");
    truncateSync(at.shown, HARNESS_FILE_MAX_BYTES);
    const whole = readHarnessFile(at);
    expect(whole !== "absent" && "text" in whole && whole.text.length).toBe(HARNESS_FILE_MAX_BYTES);
    truncateSync(at.shown, HARNESS_FILE_MAX_BYTES + 1);
    expect(refusedOf(readHarnessFile(at))).toBe('"big.jsonl" is larger than 8 MiB');
    expect(() => requireHarnessFile(at)).toThrow(HarnessFileError);
  });

  test("a folder at its name is refused", () => {
    const { harness } = places();
    const at = harnessFile(harness, "a.md");
    mkdirSync(at.shown);
    expect(refusedOf(readHarnessFile(at))).toContain("directory");
    expect(writeHarnessFile(at, "text")).toContain("directory");
  });
});

describe.skipIf(noLinks)("links and special files", () => {
  test("a link at its name is refused for reading and writing, and what it names keeps its bytes", () => {
    const { harness, outside } = places();
    const kept = join(outside, "kept.md");
    writeFileSync(kept, "kept");
    writeFileSync(join(harness, "inside.md"), "kept");
    const cases = {
      "a link out": kept,
      "a link inside": "inside.md",
      "a dangling link": join(outside, "nothing.md"),
    };
    for (const [name, to] of Object.entries(cases)) {
      const at = harnessFile(harness, `${name}.md`);
      symlinkSync(to, at.shown);
      expect([name, refusedOf(readHarnessFile(at))]).toEqual([
        name,
        expect.stringMatching(/symbolic link|outside|link/),
      ]);
      expect([name, writeHarnessFile(at, "new")]).toEqual([name, expect.stringContaining("link")]);
      expect(lstatSync(at.shown).isSymbolicLink()).toBe(true);
    }
    expect(readFileSync(kept, "utf8")).toBe("kept");
    expect(readFileSync(join(harness, "inside.md"), "utf8")).toBe("kept");
    expect(existsSync(join(outside, "nothing.md"))).toBe(false);
  });

  test("so is a link at the name a person gave", () => {
    const { harness, outside } = places();
    const kept = join(outside, "kept.md");
    writeFileSync(kept, "kept");
    const named = join(outside, "named.md");
    symlinkSync(kept, named);
    const at = harnessFile(harness, "a.md", named);
    expect(refusedOf(readHarnessFile(at))).toContain("link");
    expect(writeHarnessFile(at, "new")).toContain("link");
    expect(readFileSync(kept, "utf8")).toBe("kept");
  });

  test("a folder link that leads out is refused, and one that stays inside is followed", () => {
    const { harness, outside } = places();
    writeFileSync(join(outside, "a.md"), "kept");
    symlinkSync(outside, join(harness, "out"));
    const out = harnessFile(harness, join("out", "a.md"));
    expect(refusedOf(readHarnessFile(out))).toContain("outside");
    expect(writeHarnessFile(out, "new")).toContain("outside");
    expect(refusedOf(readHarnessFile(harnessFile(harness, join("out", "none.md"))))).toContain(
      "outside",
    );
    expect(readFileSync(join(outside, "a.md"), "utf8")).toBe("kept");

    mkdirSync(join(harness, "real"));
    symlinkSync("real", join(harness, "in"));
    const inside = harnessFile(harness, join("in", "a.md"));
    expect(writeHarnessFile(inside, "new")).toBeUndefined();
    expect(readFileSync(join(harness, "real", "a.md"), "utf8")).toBe("new");
    expect(readHarnessFile(inside)).toEqual({ text: "new" });
  });

  test("the harness by another name of its folder is the harness, and a link behind it is judged", () => {
    const { harness, outside } = places();
    const alias = join(outside, "alias");
    symlinkSync(harness, alias);
    writeFileSync(join(outside, "priors.json"), "kept");
    symlinkSync(outside, join(harness, ".crewhaus", "routing"));
    symlinkSync(join(harness, ".crewhaus"), join(outside, "state"));
    const rel = join(".crewhaus", "routing", "priors.json");
    for (const [what, named] of [
      ["its own", join(harness, rel)],
      ["a link to it", join(alias, rel)],
      ["a link to a folder in it", join(outside, "state", "routing", "priors.json")],
      ["a place not there yet", join(alias, ".crewhaus", "routing", "new", "priors.json")],
    ] as const) {
      const at = harnessFile(harness, "priors.json", named);
      expect([what, at.root, at.shown]).toEqual([what, harness, named]);
      expect([what, at.rel.startsWith(join(".crewhaus", "routing"))]).toEqual([what, true]);
      expect([what, writeHarnessFile(at, "new")]).toEqual([
        what,
        expect.stringMatching(/outside|link|escapes/),
      ]);
    }
    expect(readFileSync(join(outside, "priors.json"), "utf8")).toBe("kept");
    expect(existsSync(join(outside, "new"))).toBe(false);
    // The harness is given by its other name, and the file by its own; and a plain one is written.
    expect(harnessFile(alias, "a", join(harness, "x", "a"))).toMatchObject({
      root: alias,
      rel: join("x", "a"),
    });
    const plain = harnessFile(harness, "a.md", join(alias, "deep", "a.md"));
    expect([plain.rel, writeHarnessFile(plain, "text")]).toEqual([join("deep", "a.md"), undefined]);
    expect(readFileSync(join(harness, "deep", "a.md"), "utf8")).toBe("text");
    // A folder elsewhere stays elsewhere.
    expect(harnessFile(harness, "a.md", join(outside, "a.md")).root).toBe(outside);
  });

  test("a private file that is rewritten ends private, whatever it was; what it links to is left", () => {
    const { harness, outside } = places();
    const at = harnessFile(harness, "facts.jsonl");
    for (const mode of [0o644, 0o600, 0o666]) {
      writeFileSync(at.shown, "old");
      chmodSync(at.shown, mode);
      expect(rewritePrivateFile(at, "new")).toBeUndefined();
      expect([mode, modeOf(at.shown), readFileSync(at.shown, "utf8")]).toEqual([
        mode,
        0o600,
        "new",
      ]);
    }
    const kept = join(outside, "kept");
    writeFileSync(kept, "kept");
    chmodSync(kept, 0o644);
    const linked = harnessFile(harness, "linked.jsonl");
    symlinkSync(kept, linked.shown);
    expect(rewritePrivateFile(linked, "new")).toContain("link");
    expect([modeOf(kept), readFileSync(kept, "utf8")]).toEqual([0o644, "kept"]);
  });

  test("a FIFO at its name is refused at once", async () => {
    const { harness } = places();
    const at = harnessFile(harness, "pipe.md");
    expect(await Bun.spawn(["mkfifo", at.shown]).exited).toBe(0);
    // Nobody writes to it: a reader that waited would end at this test's own limit.
    expect(refusedOf(readHarnessFile(at))).toMatch(/fifo|regular file/i);
    expect(writeHarnessFile(at, "new")).toMatch(/fifo|regular file/i);
    expect(lstatSync(at.shown).isFIFO()).toBe(true);
  });
});
