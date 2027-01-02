/**
 * The runtime-state roots a run hands its tools (`protectedRootsOf`), and
 * where a path stands against them: inside one (`protectedRootHolding`), or
 * above one (`protectedRootBeneath`, `protectedRootsBeneath`) — through a
 * link too, in either direction.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  credentialRootsOf,
  foldedName,
  gitDirectoryWriteRefusal,
  heldFileRefusal,
  heldInTree,
  isCredentialFileName,
  isHeldFile,
  keptPlaces,
  landsInGitDirectory,
  namesGitDirectory,
  protectedRootBeneath,
  protectedRootHolding,
  protectedRootLinkedInto,
  protectedRootsBeneath,
  protectedRootsOf,
  protectedWriteRefusal,
  rootsBesideStore,
  unplacedRefusal,
} from "./protected";
import { _setPathOpsForTest } from "./resolve";

let ws: string;
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "tool-safety-protected-"));
  mkdirSync(join(ws, ".crewhaus", "sessions"), { recursive: true });
});
afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
});

describe("protected roots", () => {
  test("read off the bridge; anything else is none", () => {
    expect(protectedRootsOf({ bridge: { protectedRoots: ["a", "", 3, "b"] } })).toEqual(["a", "b"]);
    for (const ctx of [undefined, {}, { bridge: null }, { bridge: { protectedRoots: "a" } }]) {
      expect(protectedRootsOf(ctx)).toEqual([]);
    }
  });

  test("inside, above, and neither — relative roots read against cwd", () => {
    const roots = [".crewhaus/sessions"];
    expect(protectedRootHolding(join(ws, ".crewhaus/sessions/x.jsonl"), roots, ws)).toBe(
      ".crewhaus/sessions",
    );
    expect(protectedRootHolding(join(ws, ".crewhaus"), roots, ws)).toBeUndefined();
    expect(protectedRootBeneath(join(ws, ".crewhaus"), roots, ws)).toBe(".crewhaus/sessions");
    expect(protectedRootBeneath(ws, roots, ws)).toBe(".crewhaus/sessions");
    expect(protectedRootBeneath(join(ws, "src"), roots, ws)).toBeUndefined();
    expect(protectedRootsBeneath(ws, roots, ws)).toEqual([
      { root: ".crewhaus/sessions", rel: join(".crewhaus", "sessions") },
    ]);
  });

  test("a link on the way neither hides a root nor invents one", () => {
    const real = realpathSync(ws);
    symlinkSync(join(ws, ".crewhaus"), join(ws, "state-link"));
    const roots = [join(real, ".crewhaus", "sessions")];
    // Through the link, the sessions directory is inside.
    expect(protectedRootHolding(join(ws, "state-link", "sessions", "x"), roots, ws)).toBe(roots[0]);
    // The link itself stands above it.
    expect(protectedRootBeneath(join(ws, "state-link"), roots, ws)).toBe(roots[0]);
    expect(protectedRootsBeneath(join(ws, "state-link"), roots, ws)).toEqual([
      { root: roots[0] as string, rel: "sessions" },
    ]);
  });

  test("an exact-file root holds that file and nothing it is a prefix of", () => {
    // The settings file is protected as one file: a directory root and a
    // file root are compared the same way, name by name, never as strings.
    const settings = join(".crewhaus", "settings.json");
    const roots = [settings, join(ws, settings)];
    expect(protectedRootHolding(join(ws, settings), roots, ws)).toBe(settings);
    expect(protectedRootHolding(settings, roots, ws)).toBe(settings);
    for (const neighbour of [
      join(".crewhaus", "settings.json.bak"),
      join(".crewhaus", "settings.jsonx"),
      join(".crewhaus", "notes.md"),
    ]) {
      expect({ neighbour, held: protectedRootHolding(neighbour, roots, ws) }).toEqual({
        neighbour,
        held: undefined,
      });
    }
    // The directory that holds it: removing or replacing `.crewhaus` removes it.
    expect(protectedRootBeneath(join(ws, ".crewhaus"), roots, ws)).toBe(settings);
    expect(protectedRootBeneath(".crewhaus", roots, ws)).toBe(settings);
    expect(protectedRootBeneath(join(ws, "src"), roots, ws)).toBeUndefined();
  });

  test("the refusal names the record and the files that control the run, and says nothing was written", () => {
    const text = protectedWriteRefusal("MovePath", "moving onto .crewhaus/settings.json");
    expect(text).toContain(
      "would write where the runtime keeps its own record of the run (session logs, spilled tool results, proof bundles)",
    );
    expect(text).toContain(
      "or the files that control it (the harness's run files, settings, gate records, environment files, compiled bundle and dependencies, Hangar's directory)",
    );
    expect(text).toContain("Nothing was written.");
    expect(
      text.startsWith("MovePath: refused — moving onto .crewhaus/settings.json would write"),
    ).toBe(true);
  });
});

describe("foldedName: a name as a filesystem that does not tell names apart compares it", () => {
  test("the folds, the code points HFS+ ignores, and what Windows trims", () => {
    for (const [name, folded] of [
      ["SETTINGS.JSON", "settings.json"],
      ["\u017Fettings.json", "settings.json"],
      ["se\u00DFions", "sessions"],
      ["SE\u1E9EIONS", "sessions"],
      ["\u212Aey", "key"],
      ["\uFB01x", "fix"],
      ["li\uFB05s", "lists"],
      ["li\uFB06s", "lists"],
      ["caf\u0065\u0301", "caf\u00E9"],
      ["\u03A3\u03A3", "\u03C3\u03C3"],
      ["a\u200Cb\uFEFF", "ab"],
      ["a\u00ADb\u034F\uFE0F\u{E0001}", "ab"],
      // Marks in another order, on a letter that brings one of its own.
      ["\u0386\u0301\u0345", "\u03AC\u0301\u03B9"],
      ["\u03AC\u0345\u0301", "\u03AC\u0301\u03B9"],
      // Marks that a code point nobody sees keeps apart stay in their order.
      ["\u03B1\u0345\u00AD\u0301", "\u03B1\u03AF"],
      ["\u03B1\u03B9\u00AD\u0301", "\u03B1\u03AF"],
      ["settings.json.", "settings.json"],
      ["settings.json .", "settings.json"],
      ["settings.json::$DATA", "settings.json"],
      ["run:$I30:$INDEX_ALLOCATION", "run"],
      // Composed after such a code point is left out.
      ["a\u0301\u00AD\u0323", "\u1EA1\u0301"],
      // Only dots and spaces, or a leading colon: nothing to trim to.
      ["..", ".."],
      ["...", "..."],
      [" ", " "],
      [":x", ":x"],
      // Would fold to nothing, `.` or `..`: still a name.
      ["\u200C", "\u200C"],
      [".\u200C", ".\u200C"],
      ["..\u200C", "..\u200C"],
    ] as const) {
      expect({ name, folded: foldedName(name) }).toEqual({ name, folded });
    }
  });

  test("a kept place is found by a name that holds a code point nobody sees", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tool-safety-unseen-")));
    try {
      for (const unseen of ["\u00AD", "\u034F", "\u200B", "\u2060", "\uFE0F"]) {
        const path = join(dir, `han${unseen}gar`, "x");
        const held = protectedRootHolding(path, [join(dir, "hangar")], dir);
        expect({ unseen, held }).toEqual({ unseen, held: join(dir, "hangar") });
      }
      expect(protectedRootHolding(join(dir, "han-gar"), [join(dir, "hangar")], dir)).toBe(
        undefined,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the fold is stable: folding twice changes nothing", () => {
    for (let cp = 0x80; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const once = foldedName(`x${String.fromCodePoint(cp)}y`);
      expect(foldedName(once)).toBe(once);
    }
  }, 20_000); // two folds per code point of the plane

  test("where the volume folds, it never reads a code point as a letter the fold does not", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tool-safety-fold-")));
    try {
      writeFileSync(join(dir, "probe"), "");
      let folds = false;
      try {
        lstatSync(join(dir, "PROBE"));
        folds = true;
      } catch {}
      // A volume that keeps case has nothing to compare with.
      if (!folds) return;
      const byInode = new Map<number, string>();
      for (const name of [
        ..."abcdefghijklmnopqrstuvwxyz",
        "ss",
        "st",
        "ff",
        "fi",
        "fl",
        "ffi",
        "ffl",
      ]) {
        const at = join(dir, `x${name}y`);
        writeFileSync(at, "");
        byInode.set(lstatSync(at).ino, `x${name}y`);
      }
      const missed: string[] = [];
      for (let cp = 0x80; cp <= 0xffff; cp++) {
        if (cp >= 0xd800 && cp <= 0xdfff) continue;
        const written = `x${String.fromCodePoint(cp)}y`;
        let stored: string | undefined;
        try {
          stored = byInode.get(lstatSync(join(dir, written)).ino);
        } catch {}
        if (stored !== undefined && foldedName(written) !== stored) {
          missed.push(`U+${cp.toString(16)} is ${stored} on this volume`);
        }
      }
      expect(missed).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000); // one lstat per code point of the plane
});

describe("a root under another spelling, the name not there yet", () => {
  const roots = () => [
    join(ws, ".crewhaus", "settings.json"),
    join(ws, ".crewhaus", "run"),
    join(ws, ".crewhaus", "sessions"),
  ];
  test("a path in one is held; a neighbour is not", () => {
    for (const rel of [
      join(".crewhaus", "SETTINGS.JSON"),
      join(".crewhaus", "\u017Fetting\u017F.json"),
      join(".crewhau\u017F", "run", "x"),
      join(".CREWHAUS", "RUN", "x"),
      join(".crewhaus", "settings.json."),
      join(".crewhaus", "settings.json::$DATA"),
      join(".crewhaus", "run", "..\u200C", "x"),
    ]) {
      expect({ rel, held: protectedRootHolding(join(ws, rel), roots()) !== undefined }).toEqual({
        rel,
        held: true,
      });
    }
    for (const rel of [
      join(".crewhaus", "settings.json.bak"),
      join(".crewhaus", "runbook", "x"),
      join(".crewhaus", "notes.md"),
    ]) {
      expect({ rel, held: protectedRootHolding(join(ws, rel), roots()) !== undefined }).toEqual({
        rel,
        held: false,
      });
    }
  });
  test("a directory above one is found, and the root's own names come back below it", () => {
    rmSync(join(ws, ".crewhaus"), { recursive: true, force: true });
    const dir = join(ws, ".crewhau\u017F");
    expect(protectedRootBeneath(dir, roots())).toBeDefined();
    expect(protectedRootsBeneath(dir, [join(ws, ".crewhaus", "run")])).toEqual([
      { root: join(ws, ".crewhaus", "run"), rel: "run" },
    ]);
    expect(protectedRootsBeneath(ws, [join(ws, ".crewhaus", "run")])).toEqual([
      { root: join(ws, ".crewhaus", "run"), rel: join(".crewhaus", "run") },
    ]);
    const cased = join(ws, "Home", "Hangar");
    expect(protectedRootsBeneath(ws, [cased])).toEqual([
      { root: cased, rel: join("Home", "Hangar") },
    ]);
    expect(protectedRootsBeneath(join(ws, "HOME"), [cased])).toEqual([
      { root: cased, rel: "Hangar" },
    ]);
  });
});

// What foldedName says of Windows, asked of Windows. Depending on the path form
// the runtime uses, the volume opens each of these spellings as the plain name
// or keeps it as written; foldedName reads the plain name either way, so the
// floor refuses both.
test.if(process.platform === "win32")(
  "Windows stores each of these as the plain name or as written, and foldedName reads the plain name",
  () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tool-safety-names-")));
    try {
      for (const written of ["probe.", "probe ", "probe. .", "probe::$DATA"]) {
        writeFileSync(join(dir, written), written);
        const stored = readdirSync(dir);
        const name = stored[0] ?? "";
        expect({
          written,
          stored: stored.length,
          plainOrWritten: name === "probe" || name === written,
        }).toEqual({
          written,
          stored: 1,
          plainOrWritten: true,
        });
        if (name === "probe") expect(readFileSync(join(dir, "probe"), "utf8")).toBe(written);
        expect(foldedName(written)).toBe("probe");
        rmSync(join(dir, name), { force: true });
      }
      // A directory spelling opens the plain directory or names one that does
      // not exist; the write never lands anywhere else.
      mkdirSync(join(dir, "held"));
      for (const [spelling, file] of [
        ["held::$INDEX_ALLOCATION", "x"],
        ["held.", "y"],
      ] as const) {
        let wrote = true;
        try {
          writeFileSync(join(dir, spelling, file), file);
        } catch {
          wrote = false;
        }
        if (wrote) expect(readFileSync(join(dir, "held", file), "utf8")).toBe(file);
        expect(readdirSync(dir)).toEqual(["held"]);
        expect(foldedName(spelling)).toBe("held");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

describe("protectedRootLinkedInto", () => {
  const roots = [".crewhaus/sessions", ".crewhaus/settings.json"];
  test("a path with no link on it is none of its business, inside a root or not", () => {
    const real = realpathSync(ws);
    for (const rel of ["notes/x", ".crewhaus/sessions/s.jsonl"]) {
      const abs = join(real, rel);
      expect({ rel, root: protectedRootLinkedInto(abs, abs, roots, real) }).toEqual({
        rel,
        root: undefined,
      });
    }
  });
  test("a link into a root names it, whether or not the target exists yet", () => {
    const real = realpathSync(ws);
    const named = join(real, "x", "s.jsonl");
    const landsAt = join(real, ".crewhaus", "settings.json");
    expect(protectedRootLinkedInto(named, landsAt, roots, real)).toBe(".crewhaus/settings.json");
  });
  test("a name inside one root that a link takes to another names the other", () => {
    const real = realpathSync(ws);
    const named = join(real, ".crewhaus", "sessions", "out.jsonl");
    const landsAt = join(real, ".crewhaus", "settings.json");
    expect(protectedRootLinkedInto(named, landsAt, roots, real)).toBe(".crewhaus/settings.json");
  });
  test("a name that stays in its root is not carried, when a link above holds the root", () => {
    const real = realpathSync(ws);
    mkdirSync(join(real, "data", "crew", "sessions"), { recursive: true });
    const linked = join(real, "harness");
    mkdirSync(linked);
    symlinkSync(join("..", "data", "crew"), join(linked, ".crewhaus"));
    const named = join(linked, ".crewhaus", "sessions", "s.jsonl");
    const landsAt = join(real, "data", "crew", "sessions", "s.jsonl");
    expect(protectedRootLinkedInto(named, landsAt, roots, linked)).toBe(undefined);
  });
  test("no roots, no answer", () => {
    expect(protectedRootLinkedInto("a", "b", [], realpathSync(ws))).toBe(undefined);
  });
});

describe("rootsBesideStore: the root a tool keeps its own store in, left out", () => {
  const STORE = ".crewhaus/datasets";
  test("the store's spellings go, every other root stays", () => {
    const real = realpathSync(ws);
    const roots = [
      join(real, STORE),
      join(".crewhaus", "datasets"),
      join(real, ".crewhaus", "run"),
      join(".crewhaus", "run"),
      join(real, ".crewhaus", "datasets.bak"),
    ];
    expect(rootsBesideStore(STORE, roots, real)).toEqual([
      join(real, ".crewhaus", "run"),
      join(".crewhaus", "run"),
      join(real, ".crewhaus", "datasets.bak"),
    ]);
  });
  test("a store that is no root changes nothing", () => {
    const real = realpathSync(ws);
    const roots = [join(real, ".crewhaus", "run"), join(".crewhaus", "run")];
    expect(rootsBesideStore(STORE, roots, real)).toEqual(roots);
  });
  test("a root that holds the store, and one inside it, stay", () => {
    const real = realpathSync(ws);
    const roots = [real, join(real, STORE, "inner")];
    expect(rootsBesideStore(STORE, roots, real)).toEqual(roots);
  });
  test("an operator's link above the store: the place it leads to goes with it", () => {
    const real = realpathSync(ws);
    mkdirSync(join(real, "data", "crew"), { recursive: true });
    const linked = join(real, "harness");
    mkdirSync(linked);
    symlinkSync(join("..", "data", "crew"), join(linked, ".crewhaus"));
    const roots = [
      join(linked, STORE),
      join(".crewhaus", "datasets"),
      join(real, "data", "crew", "datasets"),
      join(real, "data", "crew", "run"),
    ];
    expect(rootsBesideStore(STORE, roots, linked)).toEqual([join(real, "data", "crew", "run")]);
  });
  test("a working directory reached through a link: a root's relative name goes with it", () => {
    const real = realpathSync(ws);
    mkdirSync(join(real, "target", "harness", "data", "crew"), { recursive: true });
    symlinkSync(join(real, "target"), join(real, "via"));
    const cwd = join(real, "via", "harness");
    symlinkSync(join("data", "crew"), join(cwd, ".crewhaus"));
    const roots = [
      join(cwd, STORE),
      join(".crewhaus", "datasets"),
      join("data", "crew", "datasets"),
      join("data", "crew", "run"),
    ];
    expect(rootsBesideStore(STORE, roots, cwd)).toEqual([join("data", "crew", "run")]);
  });
  test("a link at the store itself keeps where it leads, so another root still holds it", () => {
    const real = realpathSync(ws);
    mkdirSync(join(real, ".crewhaus", "run"), { recursive: true });
    symlinkSync("run", join(real, ".crewhaus", "datasets"));
    const run = join(real, ".crewhaus", "run");
    const roots = [join(real, STORE), run];
    const beside = rootsBesideStore(STORE, roots, real);
    expect(beside).toEqual([run]);
    expect(protectedRootHolding(STORE, beside, real)).toBe(run);
  });
  test("no roots, no store's", () => {
    expect(rootsBesideStore(STORE, [], realpathSync(ws))).toEqual([]);
  });
});

describe("namesGitDirectory", () => {
  test("a name git treats as its own directory, in each spelling that opens it", () => {
    for (const path of [
      ".git",
      ".git/config",
      "n/.git",
      "n/.git/HEAD",
      "n\\.git\\config",
      ".GIT/config",
      ".Git/config",
      ".git./config",
      ".git /config",
      ".git::$INDEX_ALLOCATION/config",
      "git~1/config",
      "GIT~1",
    ]) {
      expect({ path, named: namesGitDirectory(path) }).toEqual({ path, named: true });
    }
  });

  test("a name that only starts or ends like one does not count", () => {
    for (const path of [
      ".gitignore",
      ".gitattributes",
      ".gitmodules",
      ".github/x",
      "foo.git/x",
      "git/config",
      "git~2/config",
      "",
      ".",
    ]) {
      expect({ path, named: namesGitDirectory(path) }).toEqual({ path, named: false });
    }
  });
});

describe("landsInGitDirectory", () => {
  test("reads a path as resolved and with its links followed, from the workspace", () => {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-safety-git-")));
    try {
      mkdirSync(join(ws, ".git"));
      mkdirSync(join(ws, "plain"));
      symlinkSync(".git", join(ws, "lnk"));
      symlinkSync("plain", join(ws, "other"));
      expect(landsInGitDirectory(join(ws, ".git", "config"), ws)).toBe(true);
      expect(landsInGitDirectory(join(ws, "n", ".git", "config"), ws)).toBe(true);
      expect(landsInGitDirectory("lnk/config", ws)).toBe(true);
      expect(landsInGitDirectory("lnk", ws)).toBe(true);
      expect(landsInGitDirectory("other/config", ws)).toBe(false);
      expect(landsInGitDirectory("plain/.gitignore", ws)).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("a link to nothing yet is read where it leads, and a loop may lead there", () => {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-safety-git-")));
    try {
      mkdirSync(join(ws, ".git", "hooks"), { recursive: true });
      symlinkSync(join(".git", "hooks", "post-checkout"), join(ws, "hook"));
      symlinkSync("made-later", join(ws, "plain"));
      symlinkSync("round", join(ws, "round"));
      expect(landsInGitDirectory("hook", ws)).toBe(true);
      expect(landsInGitDirectory("round", ws)).toBe(true);
      expect(landsInGitDirectory("plain", ws)).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("a workspace that itself sits under such a name is not inside one", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "crewhaus-safety-git-")));
    try {
      const ws = join(base, ".git", "ws");
      mkdirSync(ws, { recursive: true });
      expect(landsInGitDirectory("notes.md", ws)).toBe(false);
      expect(landsInGitDirectory(".git/config", ws)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("gitDirectoryWriteRefusal", () => {
  test("names the tool and what it refused, and says nothing was written", () => {
    const out = gitDirectoryWriteRefusal("StateImport", "importing n/.git/config");
    expect(out).toContain("StateImport: refused — importing n/.git/config");
    expect(out).toContain("a repository's git directory");
    expect(out).toContain("Nothing was written.");
  });
});

describe("credential files", () => {
  test("isHeldFile: by name, written or where a link leads, and inside a held root", () => {
    const cwd = realpathSync(ws);
    mkdirSync(join(cwd, "sub"), { recursive: true });
    mkdirSync(join(cwd, "kept"), { recursive: true });
    writeFileSync(join(cwd, "sub", ".env"), "x");
    writeFileSync(join(cwd, "kept", "file"), "x");
    writeFileSync(join(cwd, "notes.md"), "x");
    symlinkSync(join(cwd, "sub", ".env"), join(cwd, "linked"));
    const held = ["kept"];
    for (const path of ["sub/.env", ".ENV", ".env.", ".env.local", "linked", "kept/file", "kept"]) {
      expect([path, isHeldFile(path, held, cwd)]).toEqual([path, true]);
    }
    for (const path of ["notes.md", ".env.example", "kept2"]) {
      expect([path, isHeldFile(path, held, cwd)]).toEqual([path, false]);
    }
  });

  test("a place is read where the one walk finds it, and one it cannot find is held", () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tool-safety-placed-")));
    try {
      mkdirSync(join(cwd, "kept"));
      mkdirSync(join(cwd, "own"));
      symlinkSync(".env.local", join(cwd, "envl"));
      symlinkSync("round", join(cwd, "round"));
      symlinkSync("kept", join(cwd, "lk"));
      const long = "L".repeat(250);
      symlinkSync(".", join(cwd, long));
      const many = `${long}/`.repeat(20);
      expect(isHeldFile("envl", [], cwd)).toBe(true);
      expect(isHeldFile("round", [], cwd)).toBe(true);
      expect(isHeldFile("own/x", [], cwd)).toBe(false);
      for (const path of [`${many}kept/x`, `lk/${"a/".repeat(300)}x`, "round/x"]) {
        expect(protectedRootHolding(path, ["kept"], cwd)).toBe("kept");
      }
      expect(protectedRootHolding(`${many}own/x`, ["kept"], cwd)).toBeUndefined();
      expect(protectedRootBeneath(many, ["kept"], cwd)).toBe("kept");
      expect(protectedRootBeneath("round", ["kept"], cwd)).toBe("kept");
      expect(protectedRootBeneath(`${many}own`, ["kept"], cwd)).toBeUndefined();
      expect(protectedRootsBeneath(many, ["kept"], cwd)).toEqual([{ root: "kept", rel: "kept" }]);
      expect(protectedRootsBeneath("round", ["kept"], cwd)).toEqual([{ root: "kept", rel: "" }]);
      expect(protectedRootLinkedInto("own/x", join(cwd, "round"), ["kept"], cwd)).toBe("kept");
      // A root nothing can look up is known by its name, and holds nothing else.
      expect(protectedRootHolding("own/x", ["round"], cwd)).toBeUndefined();
      expect(rootsBesideStore("round/store", ["round/store", "kept"], cwd)).toEqual(["kept"]);
      // No root holds nothing, whatever can be looked up.
      expect(protectedRootHolding("round", [], cwd)).toBeUndefined();
      expect(protectedRootBeneath("round", [], cwd)).toBeUndefined();
      expect(protectedRootsBeneath("round", [], cwd)).toEqual([]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("a place is known by the system's own name for it too", () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tool-safety-named-")));
    try {
      mkdirSync(join(cwd, "kept"));
      mkdirSync(join(cwd, "own"));
      // macOS has a second way to a directory of the data volume, with no link in it.
      const second = join("/System/Volumes/Data", cwd);
      if (!existsSync(second) || realpathSync(second) !== cwd) return;
      expect(protectedRootHolding(join(second, "kept", "x"), ["kept"], cwd)).toBe("kept");
      expect(protectedRootHolding(join(second, "own", "x"), ["kept"], cwd)).toBeUndefined();
      expect(protectedRootBeneath(second, ["kept"], cwd)).toBe("kept");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("keptPlaces answers as each question by itself does, and looks each root up once", () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tool-safety-once-")));
    try {
      mkdirSync(join(cwd, "a", "kept"), { recursive: true });
      mkdirSync(join(cwd, ".git"));
      symlinkSync(join("a", "kept"), join(cwd, "lk"));
      symlinkSync("round", join(cwd, "round"));
      const roots = ["a/kept", join(cwd, "a", "kept"), "round/x", "a/none"];
      const kept = keptPlaces(roots, cwd);
      const paths = ["a", "a/kept/x", "lk/y", "round", ".git/config", "a/.env", "A/KEPT", "b", "."];
      for (const path of paths) {
        const at = kept.placed(path);
        for (const asked of [path, at]) {
          expect({
            path,
            holding: kept.holding(asked),
            beneath: kept.beneath(asked),
            all: kept.allBeneath(asked),
            into: kept.linkedInto(path, asked),
            file: kept.holdsFile(asked),
            git: kept.inGitDirectory(asked),
          }).toEqual({
            path,
            holding: protectedRootHolding(path, roots, cwd),
            beneath: protectedRootBeneath(path, roots, cwd),
            all: protectedRootsBeneath(path, roots, cwd),
            into: protectedRootLinkedInto(path, join(cwd, path), roots, cwd),
            file: isHeldFile(path, roots, cwd),
            git: landsInGitDirectory(path, cwd),
          });
        }
        expect(at.known).toBe(path !== "round");
      }

      // Counted: the names the walk puts together for one path, and for a hundred.
      const joins = (names: number, held: number): number => {
        let made = 0;
        _setPathOpsForTest({
          dirname,
          join: (...parts) => {
            made++;
            return join(...parts);
          },
        });
        try {
          const list = Array.from({ length: held }, (_, i) => `a/kept${i}`);
          const places = keptPlaces(list, cwd);
          for (let i = 0; i < names; i++) {
            expect(places.holding(`b/n${i}`)).toBeUndefined();
            expect(places.beneath(`b/n${i}`)).toBeUndefined();
            expect(places.linkedInto(`b/n${i}`, `b/n${i}`)).toBeUndefined();
          }
          return made;
        } finally {
          _setPathOpsForTest(undefined);
        }
      };
      const roots40 = joins(1, 40) - joins(1, 10);
      expect(roots40).toBeGreaterThan(0);
      expect(joins(100, 40) - joins(100, 10)).toBe(roots40);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("a refusal for a place that cannot be looked up says why, and names no place outside", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "tool-safety-lost-")));
    try {
      const cwd = join(base, "ws");
      mkdirSync(cwd);
      symlinkSync("round", join(cwd, "round"));
      symlinkSync("round", join(base, "round"));
      symlinkSync(base, join(cwd, "up"));
      const said = unplacedRefusal("T", "the name", "round/x", cwd);
      expect(said).toStartWith("T: refused — the name: its links loop");
      expect(said).toEndWith("Nothing was written.");
      expect(unplacedRefusal("T", "the name", "up/round", cwd)).toBe(
        "T: refused — the name: it leads outside the workspace. Nothing was written.",
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("heldInTree: a tree's files against the roots, by name and by place", () => {
    const cwd = realpathSync(ws);
    const held = ["a/secret.conf", "a/dir", "elsewhere/x"];
    const inA = heldInTree("a", held, cwd);
    for (const rel of ["secret.conf", "SECRET.CONF", "dir/one", "b/.env", ".npmrc"]) {
      expect([rel, inA(rel)]).toEqual([rel, true]);
    }
    for (const rel of ["secret.conf.bak", "dirt/one", "notes.md", ".env.example"]) {
      expect([rel, inA(rel)]).toEqual([rel, false]);
    }
    const atTop = heldInTree(".", held, cwd);
    expect(atTop("a/secret.conf")).toBe(true);
    expect(atTop("a/secret.conf.bak")).toBe(false);
    expect(atTop("elsewhere/x")).toBe(true);
    // Inside a root, all of it is held; with no roots, nothing is.
    expect(heldInTree("a/dir", held, cwd)("anything")).toBe(true);
    expect(heldInTree("a", [], cwd)(".env")).toBe(false);
  });

  test("the refusal says what was named and that nothing was written", () => {
    const text = heldFileRefusal("Tool", "importing x");
    expect(text).toContain("importing x names a credential file");
    expect(text).toContain("Nothing was written.");
  });

  test("the name table", () => {
    const named = (name: string): readonly [string, boolean] => [name, isCredentialFileName(name)];
    for (const name of [
      ".env",
      ".env.local",
      ".env.staging",
      ".env.production.local",
      ".env.example.local",
      ".env.a",
      ".npmrc",
      ".ENV",
      ".Env.Local",
      ".NPMRC",
    ]) {
      expect(named(name)).toEqual([name, true]);
    }
    for (const name of [
      "",
      "env",
      ".env.",
      ".env.example",
      ".env.sample",
      ".env.template",
      ".ENV.EXAMPLE",
      ".envrc",
      ".env-local",
      "notes.env",
      "my.npmrc",
      ".npmrc.bak",
      "sub/.env",
      "sub\\.env",
      ".env.a/b",
      ".env.a\\b",
    ]) {
      expect(named(name)).toEqual([name, false]);
    }
  });

  test("the roots are read off the bridge; anything else is none", () => {
    expect(credentialRootsOf({ bridge: { credentialRoots: ["a", "", 3, "b"] } })).toEqual([
      "a",
      "b",
    ]);
    for (const ctx of [
      undefined,
      {},
      { bridge: null },
      { bridge: {} },
      { bridge: { credentialRoots: "a" } },
      { bridge: { protectedRoots: ["a"] } },
    ]) {
      expect(credentialRootsOf(ctx)).toEqual([]);
    }
    // The two lists stay apart.
    expect(protectedRootsOf({ bridge: { credentialRoots: ["a"] } })).toEqual([]);
  });
});

describe("a harness's state directory, once a conversation used private notes", () => {
  const TREE = ".crewhaus/workspaces/app/wt/x";
  /** The roots of a call whose bridge keeps it out of `dirs` for the notes, beside `roots`. */
  const rootsOf = (dirs: readonly string[], roots: readonly string[] = []) =>
    protectedRootsOf({ bridge: { protectedRoots: roots, notesKeptOut: dirs } });

  test("comes last among the roots, and one that is a root of the run stays that", () => {
    expect([...rootsOf([".crewhaus"], ["a", "b"])]).toEqual(["a", "b", ".crewhaus"]);
    const both = rootsOf([".crewhaus"], [".crewhaus", "a"]);
    expect([[...both], both.notesKeptOut]).toEqual([[".crewhaus", "a"], undefined]);
    expect(protectedRootsOf({ bridge: { notesKeptOut: [] } })).toEqual([]);
    // By where it comes from, not by its name: a run that keeps its logs in it holds all of it.
    for (const roots of [both, [".crewhaus"]]) {
      expect(protectedRootHolding(`${TREE}/a`, roots, ws)).toBe(".crewhaus");
      expect(protectedRootLinkedInto(`${TREE}/a`, join(ws, TREE, "b"), roots, ws)).toBeUndefined();
      expect(protectedWriteRefusal("CopyPath", "x", ".crewhaus", roots)).toBe(
        protectedWriteRefusal("CopyPath", "x"),
      );
    }
    // A tool that leaves its own store out is told the same of the rest.
    const beside = rootsBesideStore("kv", rootsOf([".crewhaus"], ["kv"]), ws);
    expect([[...beside], beside.notesKeptOut]).toEqual([[".crewhaus"], [".crewhaus"]]);
    expect(protectedRootHolding(`${TREE}/a`, beside, ws)).toBeUndefined();
  });

  test("does not hold its worktrees, and holds all else in it", () => {
    for (const root of [".crewhaus", join(ws, ".crewhaus")]) {
      const held = (path: string) => protectedRootHolding(join(ws, path), rootsOf([root]), ws);
      for (const path of [TREE, `${TREE}/src/a.ts`, ".CREWHAUS/Workspaces/app/WT/x/a.ts"]) {
        expect([path, held(path)]).toEqual([path, undefined]);
      }
      for (const path of [
        ".crewhaus",
        ".crewhaus/skills/a.md",
        ".crewhaus/workspaces",
        ".crewhaus/workspaces/app",
        ".crewhaus/workspaces/app/wt",
        ".crewhaus/workspaces/app/wt-notes/x/a.md",
        ".crewhaus/workspaces/app/repo/x/a.md",
        `${TREE}/../../../../skills/a.md`,
        `${TREE}/.crewhaus/skills/a.md`,
      ]) {
        expect([path, held(path)]).toEqual([path, root]);
      }
    }
    // Any other root holds what has those names.
    expect(protectedRootHolding(join(ws, "kept/workspaces/app/wt/x"), ["kept"], ws)).toBe("kept");
  });

  test("each spelling is read: one that is a link, and a link in a worktree that leads out of it", () => {
    mkdirSync(join(ws, "data", "workspaces", "app", "wt", "x"), { recursive: true });
    mkdirSync(join(ws, "data", "skills"));
    rmSync(join(ws, ".crewhaus"), { recursive: true });
    symlinkSync("data", join(ws, ".crewhaus"));
    symlinkSync(join("..", "..", "..", "..", "skills"), join(ws, TREE, "link"));
    const kept = keptPlaces(rootsOf([".crewhaus"]), ws);
    for (const path of [`${TREE}/a.ts`, "data/workspaces/app/wt/x/a.ts"]) {
      expect([path, kept.holding(path)]).toEqual([path, undefined]);
    }
    for (const path of ["data/skills/a.md", ".crewhaus/skills/a.md", `${TREE}/link/a.md`]) {
      expect([path, kept.holding(path)]).toEqual([path, ".crewhaus"]);
    }
  });

  test("a link is told by the roots in it first", () => {
    for (const dir of ["run", "skills", "workspaces/app/wt/x"]) {
      mkdirSync(join(ws, ".crewhaus", dir), { recursive: true });
    }
    const roots = rootsOf([".crewhaus"], [".crewhaus/sessions", ".crewhaus/run"]);
    const into = (path: string, landsAt: string) =>
      protectedRootLinkedInto(path, join(ws, landsAt), roots, ws);
    const log = ".crewhaus/sessions/a.jsonl";
    expect(into(log, log)).toBeUndefined();
    expect(into(log, ".crewhaus/run/token")).toBe(".crewhaus/run");
    expect(into("notes.md", ".crewhaus/skills/a.md")).toBe(".crewhaus");
    expect(into("notes.md", `${TREE}/a.ts`)).toBeUndefined();
    // Named in it, and in no other root, it stays in it.
    expect(into(".crewhaus/a", ".crewhaus/skills/a.md")).toBeUndefined();
    // Named in a worktree it is not in it, so a link there that leads into it carries it in.
    expect(into(`${TREE}/link`, ".crewhaus/skills/a.md")).toBe(".crewhaus");
    expect(into(`${TREE}/link`, `${TREE}/.crewhaus/a.md`)).toBe(".crewhaus");
    expect(into(`${TREE}/link`, ".crewhaus/run/token")).toBe(".crewhaus/run");
    expect(into(`${TREE}/link`, `${TREE}/src/a.ts`)).toBeUndefined();
    expect(into(".crewhaus/a", `${TREE}/src/a.ts`)).toBeUndefined();
  });

  test("what removes or replaces it still counts, and so does a directory above it", () => {
    expect(protectedRootBeneath(ws, rootsOf([".crewhaus"]), ws)).toBe(".crewhaus");
    expect(protectedRootBeneath(join(ws, TREE), rootsOf([".crewhaus"]), ws)).toBeUndefined();
    expect(protectedRootsBeneath(ws, rootsOf([".crewhaus"]), ws)).toEqual([
      { root: ".crewhaus", rel: ".crewhaus" },
    ]);
  });

  test("its refusal says why, and where to save instead; any other root's is the general one", () => {
    const general = protectedWriteRefusal("CopyPath", "copying a onto b");
    expect(general).toContain("which no tool may change. Nothing was written.");
    expect(
      protectedWriteRefusal(
        "CopyPath",
        "copying a onto b",
        ".crewhaus/run",
        rootsOf([".crewhaus"]),
      ),
    ).toBe(general);
    for (const root of [".crewhaus", join(ws, ".crewhaus")]) {
      expect(protectedWriteRefusal("CopyPath", "copying a onto b", root, rootsOf([root]))).toBe(
        "`CopyPath` was not run: this conversation used private notes, and what it writes into the harness's own folder (.crewhaus) would end up in its backups. Save it somewhere else in the working folder. No rule can allow that.",
      );
    }
  });
});
