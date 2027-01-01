/**
 * 0.7.1 — where a path-kind operative value lands, as the permission gate
 * reads it (permission-integration#1). The end-to-end cases, through
 * runChatLoop, are in `permission-subject.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lchmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import { homedir, hostname, tmpdir } from "node:os";
import * as path from "node:path";
import {
  type PermissionRule,
  emptyRuleSet,
  evaluate,
  evaluateWithReason,
} from "@crewhaus/permission-engine";
import { operativeValuesOf } from "@crewhaus/tool-executor";
import { PATH_MAX, resolveContained } from "@crewhaus/tool-safety/fs";
import {
  MAX_PATH_CHARS,
  MOST_NAMES_OF_TEXTS,
  canonicalWorkspacePath,
  homeRootSpellings,
  placeRecordingCanonicalizer,
  textLandingReader,
  textReadingOptions,
  windowsSpelling,
  workspacePathCanonicalizer,
} from "./path-canonical";
import { linkToDirectoryOfLength } from "./test-helpers";

let ws: string;
beforeEach(() => {
  // realpath: on macOS the temp dir is itself behind a symlink (/var → /private/var).
  ws = realpathSync(mkdtempSync(path.join(tmpdir(), "perm-canonical-")));
  mkdirSync(path.join(ws, "src"));
  mkdirSync(path.join(ws, "build"));
  mkdirSync(path.join(ws, ".git", "hooks"), { recursive: true });
  writeFileSync(path.join(ws, "src", "app.ts"), "app");
  symlinkSync("../src", path.join(ws, "build", "link"));
});
afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
});

const values = (p: string) => canonicalWorkspacePath(p, ws);

/** What {@link canonicalWorkspacePath} adds for a path whose place cannot be told. */
const nowhere = (raw: string, asWritten: string) => ({
  kind: "path" as const,
  canonical: [],
  spellings: raw === asWritten ? [raw] : [raw, asWritten],
  outsideWorkspace: true,
  anywhere: true,
});

/**
 * `dir/deep`, a link to a directory whose own path is longer than the system names, reached
 * through links that are each short enough; and the directory's path.
 */
function linkTooDeep(dir: string): string {
  const names = Array.from({ length: Math.floor(MAX_PATH_CHARS / 500) }, () => "d".repeat(99));
  let through = dir;
  for (const link of ["deep", "further", "furthest"]) {
    mkdirSync(path.join(through, ...names), { recursive: true });
    symlinkSync(path.join(...names), path.join(through, link));
    through = path.join(through, link);
  }
  return path.join(dir, "deep", "further", "furthest");
}

/** Runs `fn` where `process.platform` reads `platform`. */
function onPlatform(platform: NodeJS.Platform, fn: () => void): void {
  const own = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
  Object.defineProperty(process, "platform", { ...own, value: platform });
  try {
    fn();
  } finally {
    Object.defineProperty(process, "platform", own);
  }
}

describe("canonicalWorkspacePath", () => {
  test("`..` is collapsed before a rule sees the path", () => {
    const [v] = values("build/../src/app.ts");
    expect(v?.canonical[0]).toBe("src/app.ts");
    expect(v?.spellings).toContain("build/../src/app.ts");
    expect(v?.outsideWorkspace).toBeUndefined();
  });

  test("a symlinked directory is followed to where the tool will act", () => {
    const [v] = values("build/link/app.ts");
    expect(v?.canonical[0]).toBe("src/app.ts");
    // The name the model used is still a spelling a deny can catch.
    expect(v?.spellings).toContain("build/link/app.ts");
  });

  test("a file that does not exist yet resolves through its existing ancestors", () => {
    const [v] = values("build/link/new/deep.ts");
    expect(v?.canonical[0]).toBe("src/new/deep.ts");
  });

  test("a symlink as the LAST component is two places: the link and its target", () => {
    // A tool that replaces the file acts on `src/hook`; one that opens it
    // acts on the hook. An allow must cover both; a deny fires on either.
    // Dangling on purpose: a missing target is still a door.
    symlinkSync("../.git/hooks/pre-commit", path.join(ws, "src", "hook"));
    expect(values("src/hook").map((v) => v.canonical[0])).toEqual([
      "src/hook",
      ".git/hooks/pre-commit",
    ]);
    const decide = (type: PermissionRule["type"], pattern: string) =>
      evaluate(
        {
          toolName: "WriteLike",
          input: { path: "src/hook" },
          operativeValues: values("src/hook"),
          readOnly: false,
          destructive: true,
        },
        "default",
        { ...emptyRuleSet, yaml: [{ type, pattern, source: "yaml" }] },
      );
    expect(decide("alwaysDeny", "WriteLike(.git/**)")).toBe("deny");
    // Not covered by src/** alone: default mode asks.
    expect(decide("alwaysAllow", "WriteLike(src/**)")).toBe("ask");
    // A leaf link pointing out of the workspace brings an outside value.
    symlinkSync(tmpdir(), path.join(ws, "src", "away"));
    expect(values("src/away").map((v) => v.outsideWorkspace === true)).toEqual([false, true]);
  });

  test("an outside value carries the place it lands, its links followed, as a spelling", () => {
    const away = realpathSync(mkdtempSync(path.join(tmpdir(), "perm-canonical-away-")));
    try {
      mkdirSync(path.join(away, "conf"));
      writeFileSync(path.join(away, "conf", "settings.json"), "{}");
      // A leaf link, a link to the directory above, and the place written out.
      symlinkSync(path.join(away, "conf", "settings.json"), path.join(ws, "x.json"));
      symlinkSync(path.join(away, "conf"), path.join(ws, "cfg"));
      const place = path.join(away, "conf", "settings.json");
      const leaf = values("x.json");
      expect(leaf.map((v) => v.outsideWorkspace === true)).toEqual([false, true]);
      expect(leaf[1]?.canonical).toEqual([]);
      expect(leaf[1]?.spellings).toContain(place);
      const parent = values("cfg/settings.json");
      expect(parent.map((v) => v.outsideWorkspace === true)).toEqual([true]);
      expect(parent[0]?.spellings).toContain(place);
      expect(parent[0]?.spellings).toContain("cfg/settings.json");
      // Written as a climb out of the workspace through the link: walked the way a tool walks it.
      const climbed = values(`../${path.basename(away)}/conf/../conf/settings.json`);
      expect(climbed.map((v) => v.outsideWorkspace === true)).toEqual([true]);
      if (path.dirname(away) === path.dirname(ws)) expect(climbed[0]?.spellings).toContain(place);
      // Each value has its own spellings: one outside value never takes another's place.
      expect(values("../elsewhere")[0]?.spellings).not.toContain(place);
    } finally {
      rmSync(away, { recursive: true, force: true });
    }
  });

  test("an absolute path inside the workspace becomes workspace-relative", () => {
    const [v] = values(path.join(ws, "src", "app.ts"));
    expect(v?.canonical).toEqual(["src/app.ts", "./src/app.ts", path.join(ws, "src", "app.ts")]);
  });

  test("escaping the workspace — lexically or through a symlink — is flagged", () => {
    expect(values("../elsewhere")[0]?.outsideWorkspace).toBe(true);
    expect(values("/etc/passwd")[0]?.outsideWorkspace).toBe(true);
    symlinkSync(tmpdir(), path.join(ws, "out"));
    expect(values("out/x")[0]?.outsideWorkspace).toBe(true);
    // Every path yields at least one value; only a symlinked leaf yields two.
    expect(values("src/app.ts")).toHaveLength(1);
    // Flagged values carry nothing canonical for an allow to match.
    expect(values("../elsewhere")[0]?.canonical).toEqual([]);
  });

  test("the workspace root itself is `.`", () => {
    expect(values(".")[0]?.canonical[0]).toBe(".");
    expect(values("")[0]?.canonical[0]).toBe(".");
  });

  test("a path naming an existing file, or a link to one, is marked notDirectory", () => {
    // A tool that walks a directory (RemovePath, Grep) finds nothing beneath
    // a file, so a deny naming something under the name cannot concern it
    // (final review, 0.7.1). Anything that is, or may become, a directory
    // stays unmarked.
    symlinkSync("app.ts", path.join(ws, "src", "to-file"));
    symlinkSync("../src", path.join(ws, "build", "to-dir"));
    symlinkSync("missing", path.join(ws, "src", "dangling"));
    const marked = (p: string) => values(p).map((v) => v.notDirectory === true);
    expect(marked("src/app.ts")).toEqual([true]);
    // The link and its target: both lead to the file.
    expect(marked("src/to-file")).toEqual([true, true]);
    expect(marked("src")).toEqual([false]);
    expect(marked(".")).toEqual([false]);
    expect(marked("build/to-dir")).toEqual([false, false]);
    expect(marked("src/not-yet")).toEqual([false]);
    expect(marked("src/dangling")).toEqual([false, false]);
  });
});

// The workspace can be reached through a symlinked spelling of its root —
// the shell's $PWD, or a top-level link like macOS's /tmp → /private/tmp —
// while the runtime's cwd is the physical path. A deny written through that
// spelling was dodged by a relative path (0.7.1 review).
describe("a rule that names the workspace through a symlinked spelling of its root", () => {
  const decide = (raw: string, type: PermissionRule["type"], pattern: string, sources = {}) =>
    evaluate(
      {
        toolName: "WriteLike",
        input: { path: raw },
        operativeValues: canonicalWorkspacePath(raw, ws, sources),
        readOnly: false,
        destructive: true,
      },
      "default",
      { ...emptyRuleSet, yaml: [{ type, pattern, source: "yaml" }] },
    );
  let away: string;
  beforeEach(() => {
    away = realpathSync(mkdtempSync(path.join(tmpdir(), "perm-canonical-alias-")));
  });
  afterEach(() => {
    rmSync(away, { recursive: true, force: true });
  });

  test("$PWD: a deny through the logical root fires on the relative spelling", () => {
    const logical = path.join(away, "ws-link");
    symlinkSync(ws, logical);
    const sources = { pwd: logical, topLevelLinks: [] };
    const deny = `WriteLike(${logical}/.crewhaus/**)`;
    expect(decide(".crewhaus/settings.json", "alwaysDeny", deny, sources)).toBe("deny");
    expect(decide("./.crewhaus/settings.json", "alwaysDeny", deny, sources)).toBe("deny");
    expect(decide("src/app.ts", "alwaysDeny", deny, sources)).toBe("ask");
    // A spelling, never a grant: an allow through the logical root still asks.
    expect(decide("src/app.ts", "alwaysAllow", `WriteLike(${logical}/src/**)`, sources)).toBe(
      "ask",
    );
    // Control: a $PWD that is not the workspace adds nothing.
    expect(
      decide(".crewhaus/settings.json", "alwaysDeny", deny, { pwd: away, topLevelLinks: [] }),
    ).toBe("ask");
  });

  test("a top-level link over the root's ancestor: the deny fires through it", () => {
    const top = "/crewhaus-alias-top";
    const sources = { pwd: undefined, topLevelLinks: [[top, path.dirname(ws)] as const] };
    const deny = `WriteLike(${top}/${path.basename(ws)}/.crewhaus/**)`;
    expect(decide(".crewhaus/settings.json", "alwaysDeny", deny, sources)).toBe("deny");
    expect(
      decide(".crewhaus/settings.json", "alwaysDeny", deny, { pwd: undefined, topLevelLinks: [] }),
    ).toBe("ask");
  });

  const logicalTmp = path.resolve(tmpdir());
  test.if(realpathSync(logicalTmp) !== logicalTmp)(
    "on this machine the temp dir is behind a real top-level link, and a deny through it fires",
    () => {
      const deny = `WriteLike(${path.join(logicalTmp, path.basename(ws))}/.crewhaus/**)`;
      expect(decide(".crewhaus/settings.json", "alwaysDeny", deny, { pwd: undefined })).toBe(
        "deny",
      );
    },
  );
});

describe("workspacePathCanonicalizer", () => {
  test("defaults to the working directory, the root the tools resolve against", () => {
    const cwd = process.cwd();
    try {
      process.chdir(ws);
      expect(workspacePathCanonicalizer()("build/link/app.ts")).toEqual(
        canonicalWorkspacePath("build/link/app.ts", ws),
      );
    } finally {
      process.chdir(cwd);
    }
    expect(workspacePathCanonicalizer(ws)("build/link/app.ts")[0]?.canonical[0]).toBe("src/app.ts");
  });
});

describe("placeRecordingCanonicalizer — the places a headless approval is bound to", () => {
  test("gives the rule the same values as the gate's canonicaliser", () => {
    const rec = placeRecordingCanonicalizer(ws);
    for (const p of ["build/link/app.ts", "src/app.ts", "../elsewhere", "."]) {
      expect(rec.canonicalizePath(p)).toEqual(canonicalWorkspacePath(p, ws));
    }
  });

  test("records each path once, ordered, with where it lands — every link followed", () => {
    symlinkSync("../.git/hooks/pre-commit", path.join(ws, "src", "hook"));
    symlinkSync(path.dirname(ws), path.join(ws, "up"));
    const rec = placeRecordingCanonicalizer(ws);
    for (const p of ["src/hook", "build/link/app.ts", "src/app.ts", "up/x", "build/link/app.ts"]) {
      rec.canonicalizePath(p);
    }
    expect(rec.places()).toEqual([
      { path: "build/link/app.ts", at: [`${ws}/src/app.ts`] },
      { path: "src/app.ts", at: [`${ws}/src/app.ts`] },
      // A link as the last component: the link itself, and its target.
      { path: "src/hook", at: [`${ws}/src/hook`, `${ws}/.git/hooks/pre-commit`] },
      // Outside the workspace the rule reads only a flag; the place is still where it is.
      { path: "up/x", at: [`${path.dirname(ws)}/x`] },
    ]);
  });

  test("a path that climbs out lexically is placed where it lands, links followed", () => {
    // ../<name>/x where <name> links back into the workspace: the rule sees
    // only "outside", but the place is the file it reaches.
    const sibling = `${ws}-sibling`;
    symlinkSync(path.join(ws, "src"), sibling);
    try {
      const rec = placeRecordingCanonicalizer(ws);
      expect(rec.canonicalizePath(`../${path.basename(sibling)}/app.ts`)[0]?.outsideWorkspace).toBe(
        true,
      );
      expect(rec.places()[0]?.at).toEqual([`${ws}/src/app.ts`]);
      expect(rec.allAsWritten()).toBe(false);
    } finally {
      rmSync(sibling, { force: true });
    }
  });

  test("a pattern whose directories cannot all be told may lie anywhere", () => {
    const rec = placeRecordingCanonicalizer(ws);
    for (const p of ["src/*.ts", "src/app.ts"]) rec.canonicalizePath(p);
    expect(rec.allAsWritten()).toBe(true);
    rec.canonicalizePath.leadsAnywhere?.("src/*.ts");
    expect(rec.places()).toEqual([
      { path: "src/*.ts", at: [`${ws}/src/*.ts`, "anywhere:"] },
      { path: "src/app.ts", at: [`${ws}/src/app.ts`] },
    ]);
    expect(rec.allAsWritten()).toBe(false);
  });

  test("a link chain that cannot be followed is placed as unresolved, by its written path", () => {
    symlinkSync("loop-b", path.join(ws, "loop-a"));
    symlinkSync("loop-a", path.join(ws, "loop-b"));
    const rec = placeRecordingCanonicalizer(ws);
    expect(rec.canonicalizePath("loop-a/x")[0]?.outsideWorkspace).toBe(true);
    expect(rec.places()).toEqual([{ path: "loop-a/x", at: [`unresolved:${ws}/loop-a/x`] }]);
  });

  describe("in a directory that can be searched but not read (mode 0300)", () => {
    // critic8: `realpath` fails there on macOS, and listing it fails
    // everywhere; no file tool cares, since opening a name needs only search
    // permission. The rule still reads the outside flag. The place was
    // `unresolved:<path>` (macOS) or the link alone, never where it led (Linux),
    // so it read the same wherever the link pointed, and a grant made for it
    // was spent after an allowed `ln` moved the link to secrets/.
    const d = () => path.join(ws, "d");
    beforeEach(() => {
      mkdirSync(d());
      mkdirSync(path.join(ws, "secrets"));
      symlinkSync("../src/app.ts", path.join(d(), "x.md"));
      chmodSync(d(), 0o300);
    });
    // Before the workspace is removed: removing it lists `d`.
    afterEach(() => chmodSync(d(), 0o755));
    const placesOf = (raw: string) => {
      const rec = placeRecordingCanonicalizer(ws);
      rec.canonicalizePath(raw);
      return rec.places();
    };
    /** Whether this process is refused a listing there (root is not). */
    const unlistable = (): boolean => {
      try {
        readdirSync(d());
        return false;
      } catch {
        return true;
      }
    };

    test("a link there is the link and where it leads, and moving it moves the place", () => {
      if (unlistable()) {
        const read = placeRecordingCanonicalizer(ws).canonicalizePath("d/x.md");
        expect(read).toEqual([expect.objectContaining({ outsideWorkspace: true })]);
        expect(read[0]?.spellings).toEqual(expect.arrayContaining([`${ws}/src/app.ts`]));
      }
      expect(placesOf("d/x.md")).toEqual([
        { path: "d/x.md", at: [`${ws}/d/x.md`, `${ws}/src/app.ts`] },
      ]);
      unlinkSync(path.join(d(), "x.md"));
      symlinkSync("../secrets/x.md", path.join(d(), "x.md"));
      expect(placesOf("d/x.md")).toEqual([
        { path: "d/x.md", at: [`${ws}/d/x.md`, `${ws}/secrets/x.md`] },
      ]);
    });

    test("a name not there yet is its own place; a link made there later is another", () => {
      expect(placesOf("d/new.md")).toEqual([{ path: "d/new.md", at: [`${ws}/d/new.md`] }]);
      symlinkSync("../secrets/x.md", path.join(d(), "new.md"));
      expect(placesOf("d/new.md")).toEqual([
        { path: "d/new.md", at: [`${ws}/d/new.md`, `${ws}/secrets/x.md`] },
      ]);
    });

    test("a link whose target runs through it is placed where it leads", () => {
      symlinkSync("../d/x.md", path.join(ws, "src", "via"));
      symlinkSync("../d", path.join(ws, "src", "to-d"));
      symlinkSync("../d/new.md", path.join(ws, "src", "to-new"));
      expect(placesOf("src/via")).toEqual([
        { path: "src/via", at: [`${ws}/src/via`, `${ws}/src/app.ts`] },
      ]);
      expect(placesOf("src/to-d")).toEqual([
        { path: "src/to-d", at: [`${ws}/src/to-d`, `${ws}/d`] },
      ]);
      expect(placesOf("src/to-new")).toEqual([
        { path: "src/to-new", at: [`${ws}/src/to-new`, `${ws}/d/new.md`] },
      ]);
      // Where `realpath` cannot say (macOS), an allow reads the link alone, and a deny both.
      let said = true;
      try {
        realpathSync(path.join(ws, "src", "to-d"));
      } catch {
        said = false;
      }
      const read = placeRecordingCanonicalizer(ws).canonicalizePath("src/to-d");
      expect(read.map((v) => v.canonical[0])).toEqual(["src/to-d", said ? "d" : undefined]);
      expect([...(read[1]?.canonical ?? []), ...(read[1]?.spellings ?? [])]).toContain(`${ws}/d`);
    });
  });

  test("allAsWritten: every path lands where it reads on its face, and only then", () => {
    const plain = placeRecordingCanonicalizer(ws);
    expect(plain.allAsWritten()).toBe(true); // nothing read
    plain.canonicalizePath("src/app.ts");
    plain.canonicalizePath("src/../src/new.ts");
    plain.canonicalizePath(".");
    plain.canonicalizePath(path.join(ws, "src", "app.ts"));
    expect(plain.allAsWritten()).toBe(true);
    const linked = placeRecordingCanonicalizer(ws);
    linked.canonicalizePath("src/app.ts");
    linked.canonicalizePath("build/link/app.ts");
    expect(linked.allAsWritten()).toBe(false);
    symlinkSync("app.ts", path.join(ws, "src", "alias"));
    const leaf = placeRecordingCanonicalizer(ws);
    leaf.canonicalizePath("src/alias");
    expect(leaf.allAsWritten()).toBe(false);
  });
});

/**
 * 0.7.1 review — on a filesystem that ignores case or Unicode normal form
 * (macOS APFS and Windows by default), `.ENV` opens `.env`. The last path
 * component was kept as written, so `alwaysDeny Read(**\/.env)` was dodged by
 * `Read(.ENV)`, and `alwaysDeny Write(.crewhaus/settings.json)` by
 * `.crewhaus/SETTINGS.JSON` — a standing-permission escalation, because
 * settings.json outranks the spec.
 *
 * Asked of the filesystem the tests run on, so a case-sensitive one (Linux
 * CI) skips the case tests cleanly instead of passing them vacuously, and a
 * case-insensitive one skips the one test that needs case to matter.
 */
function tempFsIgnoresCase(): boolean {
  const dir = mkdtempSync(path.join(tmpdir(), "perm-case-probe-"));
  try {
    writeFileSync(path.join(dir, "probe"), "x");
    return existsSync(path.join(dir, "PROBE"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const IGNORES_CASE = tempFsIgnoresCase();

describe("a name spelled another way the filesystem treats as the same", () => {
  const decide = (
    tool: string,
    raw: string,
    ...list: Array<[PermissionRule["type"], string]>
  ): string =>
    evaluate(
      {
        toolName: tool,
        input: { path: raw },
        operativeValues: values(raw),
        readOnly: false,
        destructive: true,
      },
      "default",
      {
        ...emptyRuleSet,
        yaml: list.map(([type, pattern]) => ({ type, pattern, source: "yaml" as const })),
      },
    );

  test.skipIf(!IGNORES_CASE)(
    "an existing file named in another case is written the way the directory stores it",
    () => {
      writeFileSync(path.join(ws, ".env"), "SECRET=x");
      for (const spelling of [".env", ".ENV", ".Env"]) {
        const [v] = values(spelling);
        expect({ spelling, canonical: v?.canonical[0] }).toEqual({ spelling, canonical: ".env" });
        expect(
          decide("Read", spelling, ["alwaysDeny", "Read(**/.env)"], ["alwaysAllow", "Read"]),
        ).toBe("deny");
      }
      // The name as written is still a spelling, and an allow for the file
      // covers every way of naming it.
      expect(values(".ENV")[0]?.spellings).toContain(".ENV");
      expect(decide("Read", ".ENV", ["alwaysAllow", "Read(.env)"])).toBe("allow");
    },
  );

  test.skipIf(!IGNORES_CASE)(
    "a deny on a file not created yet fires on another case of its name",
    () => {
      // Created as SETTINGS.JSON, it is what the loader opens as settings.json.
      mkdirSync(path.join(ws, ".crewhaus"));
      const guard: Array<[PermissionRule["type"], string]> = [
        ["alwaysDeny", "Write(.crewhaus/settings.json)"],
        ["alwaysAllow", "Write"],
      ];
      for (const spelling of [".crewhaus/SETTINGS.JSON", ".CREWHAUS/Settings.json"]) {
        expect({ spelling, decision: decide("Write", spelling, ...guard) }).toEqual({
          spelling,
          decision: "deny",
        });
      }
      // And the other way round: a deny written in another case than the file.
      writeFileSync(path.join(ws, ".env"), "SECRET=x");
      expect(decide("Read", ".env", ["alwaysDeny", "Read(.ENV)"], ["alwaysAllow", "Read"])).toBe(
        "deny",
      );
      // Case folding is for denies and asks only: an allow still needs the
      // name the file will have.
      expect(values("NEW.md")[0]?.caseInsensitive).toBe(true);
      expect(decide("Write", "NEW.md", ["alwaysAllow", "Write(new.md)"])).toBe("ask");
    },
  );

  test.skipIf(IGNORES_CASE)("where case matters, another case is another file", () => {
    writeFileSync(path.join(ws, ".env"), "SECRET=x");
    expect(values(".ENV")[0]?.canonical[0]).toBe(".ENV");
    expect(values(".ENV")[0]?.caseInsensitive).toBeUndefined();
    expect(decide("Read", ".ENV", ["alwaysDeny", "Read(**/.env)"], ["alwaysAllow", "Read"])).toBe(
      "allow",
    );
  });

  test("a deny fires on another Unicode normal form of the name, on every filesystem", () => {
    const nfc = "café.env";
    const nfd = "café.env";
    const guard: Array<[PermissionRule["type"], string]> = [
      ["alwaysDeny", `Read(${nfc})`],
      ["alwaysAllow", "Read"],
    ];
    // Not created yet: compared in normal form C.
    expect(decide("Read", nfd, ...guard)).toBe("deny");
    // Created: where the filesystem folds the forms, the stored name is canonical.
    writeFileSync(path.join(ws, nfc), "SECRET=x");
    expect(decide("Read", nfd, ...guard)).toBe("deny");
    if (existsSync(path.join(ws, nfd))) expect(values(nfd)[0]?.canonical[0]).toBe(nfc);
  });
});

/**
 * 0.7.1 review — a path no filesystem can hold is not walked.
 *
 * The walk to a path's deepest existing name took one name off per step and
 * handed the whole rest of the path to `path.dirname` and `path.basename`
 * each time — twice here (`resolveLocation`, then `ignoresCase`), on the
 * runtime's thread, before any rule was read: about 4·d² characters for d
 * missing names, a count the model picks (10⁹ at d = 16,384). The walk now
 * works by index, and a path past MAX_PATH_CHARS — twice the longest any
 * platform opens — is `outside` before it starts: every deny and ask fires,
 * no allow grants it. Nothing here is timed: the work is counted.
 */
describe("a path longer than any path can be is outside, and the walk is linear", () => {
  /** A path below `secrets/prod.db` whose absolute form is exactly `abs` characters. */
  const deepTo = (abs: number): string => {
    const prefix = "secrets/prod.db/";
    const tail = abs - (ws.length + 1 + prefix.length);
    const pairs = Math.floor((tail - 1) / 2);
    return `${prefix}${"a/".repeat(pairs)}${"b".repeat(tail - 2 * pairs)}`;
  };
  const decide = (
    raw: string,
    got: ReturnType<typeof values>,
    ...list: Array<[PermissionRule["type"], string]>
  ) =>
    evaluate(
      {
        toolName: "WriteLike",
        input: { path: raw },
        operativeValues: got,
        readOnly: false,
        destructive: true,
      },
      "default",
      {
        ...emptyRuleSet,
        yaml: list.map(([type, pattern]) => ({ type, pattern, source: "yaml" as const })),
      },
    );
  const seed = () => {
    mkdirSync(path.join(ws, "secrets"));
    writeFileSync(path.join(ws, "secrets", "prod.db"), "db");
  };

  test("the limit is twice the longest path the system takes", () => {
    expect(MAX_PATH_CHARS).toBe(2 * PATH_MAX);
  });

  test("at the limit the path is walked and named whole; one character more is outside", () => {
    seed();
    const at = deepTo(MAX_PATH_CHARS);
    expect(path.resolve(ws, at).length).toBe(MAX_PATH_CHARS);
    const [v, ...rest] = values(at);
    expect(rest).toEqual([]);
    expect(v?.outsideWorkspace).toBeUndefined();
    expect(v?.canonical[0] === at).toBe(true);
    expect(v?.canonical[2] === `${ws}/${at}`).toBe(true);
    expect(decide(at, values(at), ["alwaysAllow", "WriteLike(secrets/**)"])).toBe("allow");
    expect(
      decide(
        at,
        values(at),
        ["alwaysDeny", "WriteLike(elsewhere/**)"],
        ["alwaysAllow", "WriteLike"],
      ),
    ).toBe("allow");

    const over = `${at}b`;
    expect(path.resolve(ws, over).length).toBe(MAX_PATH_CHARS + 1);
    const got = values(over);
    expect(got.map((g) => ({ outside: g.outsideWorkspace, canonical: g.canonical }))).toEqual([
      { outside: true, canonical: [] },
    ]);
    // What the model sent is still a spelling a deny reads.
    expect(got[0]?.spellings[0] === over).toBe(true);
    expect(decide(over, got, ["alwaysAllow", "WriteLike(secrets/**)"])).toBe("ask");
    expect(decide(over, got, ["alwaysAllow", "WriteLike(**)"])).toBe("ask");
    // Outside: a deny fires whatever it names.
    expect(
      decide(over, got, ["alwaysDeny", "WriteLike(elsewhere/**)"], ["alwaysAllow", "WriteLike"]),
    ).toBe("deny");
  });

  test("65,535 to 65,537 names (where Bun's path.join wraps) are far past the limit: outside", () => {
    seed();
    for (const n of [65_535, 65_536, 65_537]) {
      const raw = `secrets/prod.db/${Array.from({ length: n }, () => "a").join("/")}`;
      const got = values(raw);
      expect({ n, outside: got.map((g) => g.outsideWorkspace) }).toEqual({ n, outside: [true] });
      expect({ n, allow: decide(raw, got, ["alwaysAllow", "WriteLike(secrets/**)"]) }).toEqual({
        n,
        allow: "ask",
      });
      expect({ n, deny: decide(raw, got, ["alwaysDeny", "WriteLike(secrets/prod.db)"]) }).toEqual({
        n,
        deny: "deny",
      });
    }
  });

  test("the walk's work is linear in the path, and a path past the limit is not walked at all", () => {
    // In a process of its own, so node:path and node:fs are wrapped before
    // the canonicaliser (or anything else) imports them: Bun's namespace
    // takes the export object's functions as they are at the first import.
    // The walk probes each name with lstat, so a path refused before the
    // walk makes no lstat call; one refused after it makes one per name.
    const script = path.join(ws, "count.ts");
    writeFileSync(
      script,
      `const req = require("node:path");
let chars = 0;
for (const k of Object.keys(req)) {
  const f = req[k];
  if (typeof f !== "function") continue;
  req[k] = (...a) => { for (const x of a) if (typeof x === "string") chars += x.length; return f(...a); };
}
const fs = require("node:fs");
let lstats = 0;
const lstat = fs.lstatSync;
fs.lstatSync = (...a) => { lstats++; return lstat(...a); };
const { canonicalWorkspacePath, MAX_PATH_CHARS } = await import(${JSON.stringify(path.join(import.meta.dir, "path-canonical.ts"))});
const root = fs.realpathSync(fs.mkdtempSync(require("node:os").tmpdir() + "/count-"));
fs.writeFileSync(root + "/f.db", "x");
const out = [];
const d = Math.floor((MAX_PATH_CHARS - root.length - 16) / 4);
const past = Math.floor((MAX_PATH_CHARS - root.length - 5) / 2) + 1;
for (const n of [d, 2 * d, past, 65_537]) {
  const raw = "f.db/" + Array.from({ length: n }, () => "a").join("/");
  chars = 0;
  lstats = 0;
  const got = canonicalWorkspacePath(raw, root, { pwd: undefined, topLevelLinks: [] });
  const abs = root.length + 1 + raw.length;
  out.push({ n, abs, over: abs > MAX_PATH_CHARS, chars, lstats, whole: got.length === 1 && got[0].canonical[0] === raw, outside: got.length === 1 && got[0].outsideWorkspace === true });
}
fs.rmSync(root, { recursive: true, force: true });
console.log(JSON.stringify(out));
`,
    );
    const run = Bun.spawnSync([process.execPath, script], { stderr: "pipe" });
    expect(run.stderr.toString()).toBe("");
    type Row = {
      n: number;
      abs: number;
      chars: number;
      lstats: number;
      whole: boolean;
      outside: boolean;
      over: boolean;
    };
    const [atD, at2D, ...past] = JSON.parse(run.stdout.toString()) as Row[];
    // Both resolve to the whole path, under the limit.
    expect([atD?.whole, at2D?.whole]).toEqual([true, true]);
    expect((at2D?.abs ?? 0) <= MAX_PATH_CHARS).toBe(true);
    // Linear: a bounded number of characters per character of path (the walk
    // that copied the rest of the path per name read ~900 per character at
    // d = 400, and ~4x as much at 2d).
    for (const r of [atD, at2D]) {
      expect({ n: r?.n, perChar: Math.ceil((r?.chars ?? 0) / (r?.abs ?? 1)) <= 40 }).toEqual({
        n: r?.n,
        perChar: true,
      });
    }
    expect((at2D?.chars ?? 0) / (atD?.chars ?? 1)).toBeLessThan(2.5);
    // Past the limit — one name past it, and 65,537 names — it is outside,
    // and refused before the walk: not one name was probed.
    expect(
      past.map((r) => ({
        n: r.n,
        over: r.over,
        outside: r.outside,
        lstats: r.lstats,
      })),
    ).toEqual(past.map((r) => ({ n: r.n, over: true, outside: true, lstats: 0 })));
    expect(past).toHaveLength(2);
  }, 30_000);
});

describe("a path with a `..` after a name is also read where the OS lands it", () => {
  let base: string;
  let root: string;
  beforeEach(() => {
    // base/{ws,inner}, with ws/lnk → base/inner, and links inside the workspace.
    base = realpathSync(mkdtempSync(path.join(tmpdir(), "perm-landing-")));
    root = path.join(base, "ws");
    mkdirSync(path.join(root, "src", "sub"), { recursive: true });
    mkdirSync(path.join(root, "a", "b"), { recursive: true });
    mkdirSync(path.join(root, "build"));
    mkdirSync(path.join(base, "inner"));
    symlinkSync(path.join(base, "inner"), path.join(root, "lnk"));
    symlinkSync(path.join("..", "a", "b"), path.join(root, "build", "in"));
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });
  // The raw strings are spelled whole: `path.join` would collapse the `..` in them.
  const at = (raw: string) => canonicalWorkspacePath(raw, root);
  const decide = (raw: string, pattern: string) =>
    evaluate(
      {
        toolName: "Write",
        input: { path: raw },
        operativeValues: at(raw),
        readOnly: false,
        destructive: true,
      },
      "auto",
      { ...emptyRuleSet, yaml: [{ type: "alwaysAllow", pattern, source: "yaml" }] },
    );

  test("through a link that leads out: the place outside is one more value", () => {
    for (const [raw, inside, outside] of [
      ["lnk/..", ".", base],
      [`${root}/lnk/..`, ".", base],
      ["lnk/../y", "y", `${base}/y`],
      // A name that is not there, taken back by the `..` after it.
      ["gone/../lnk/../y", "y", `${base}/y`],
      ["gone/./../lnk/../y", "y", `${base}/y`],
    ] as const) {
      const [collapsed, landed, ...rest] = at(raw);
      expect(collapsed?.canonical[0]).toBe(inside);
      expect(collapsed?.outsideWorkspace).toBeUndefined();
      expect({ raw, outside: landed?.outsideWorkspace, canonical: landed?.canonical }).toEqual({
        raw,
        outside: true,
        canonical: [],
      });
      expect(landed?.spellings).toContain(outside);
      expect(landed?.spellings).toContain(raw);
      expect(rest).toEqual([]);
    }
    // An allow has to cover both places.
    expect(decide("lnk/../y", "Write(**)")).toBe("ask");
    expect(decide("y", "Write(**)")).toBe("allow");
  });

  test("through a link that stays inside: both places are inside, and an allow names both", () => {
    const read = at("build/in/../x.ts");
    expect(read.map((v) => [v.canonical[0], v.outsideWorkspace])).toEqual([
      ["build/x.ts", undefined],
      ["a/x.ts", undefined],
    ]);
    expect(decide("build/in/../x.ts", "Write(build/**)")).toBe("ask");
    expect(decide("build/in/../x.ts", "Write(**)")).toBe("allow");
    // Also where neither place, nor the directory the link leads to, is there yet.
    symlinkSync("later/on", path.join(root, "soon"));
    expect(at("soon/../new/x.ts").map((v) => v.canonical[0])).toEqual([
      "new/x.ts",
      "later/new/x.ts",
    ]);
  });

  test("a last name that is a link is read as the link and its target, where the path lands", () => {
    writeFileSync(path.join(root, "a", "real.ts"), "x");
    symlinkSync("real.ts", path.join(root, "a", "alias.ts"));
    for (const platform of ["darwin", "linux"] as const) {
      onPlatform(platform, () => {
        expect(at("build/in/../alias.ts").map((v) => v.canonical[0])).toEqual([
          "build/alias.ts",
          "a/alias.ts",
          "a/real.ts",
        ]);
        // The top of the disk has no name to keep.
        const up = "../".repeat(root.split("/").length);
        expect(at(`lnk/${up}`).at(-1)?.spellings).toContain("/");
      });
    }
  });

  test("a path the two readings agree on keeps its values", () => {
    const one = (raw: string) => at(raw).map((v) => [v.canonical[0], v.outsideWorkspace]);
    expect(one("src/../x")).toEqual([["x", undefined]]);
    expect(one("nope/../x")).toEqual([["x", undefined]]);
    expect(one("src/sub/..")).toEqual([["src", undefined]]);
    // No `..` after a name: the link is followed, and adds no value.
    expect(one("lnk/x")).toEqual([[undefined, true]]);
    expect(one("../ws/src")).toEqual([["src", undefined]]);
    // Out of the workspace and back, through real directories alone.
    expect(one("src/../../ws/src/app.ts")).toEqual([["src/app.ts", undefined]]);
  });

  test.skipIf(!IGNORES_CASE)(
    "another letter case of a name is the same place where the volume ignores case",
    () => {
      mkdirSync(path.join(root, "src", "deep"));
      writeFileSync(path.join(root, "src", "n.ts"), "x");
      for (const raw of ["SRC/DEEP/../n.ts", "SRC/DEEP/../N.ts", "SRC/DEEP/../new.ts"]) {
        expect({ raw, values: at(raw).length }).toEqual({ raw, values: 1 });
      }
    },
  );

  test.skipIf(!IGNORES_CASE)(
    "one place is recorded once, also when its directory does not exist yet",
    () => {
      const raw = "src/../SRC/missing/x.ts";
      expect(at(raw)).toHaveLength(1);
      const rec = placeRecordingCanonicalizer(root);
      rec.canonicalizePath(raw);
      expect(rec.places()).toEqual([{ path: raw, at: [`${root}/src/missing/x.ts`] }]);
    },
  );

  test("two links that lead to one file record it once", () => {
    writeFileSync(path.join(root, "a", "real.ts"), "x");
    symlinkSync("real.ts", path.join(root, "a", "alias.ts"));
    symlinkSync(path.join("..", "a", "real.ts"), path.join(root, "build", "alias.ts"));
    const rec = placeRecordingCanonicalizer(root);
    expect(rec.canonicalizePath("build/in/../alias.ts").map((v) => v.canonical[0])).toEqual([
      "build/alias.ts",
      "a/real.ts",
      "a/alias.ts",
    ]);
    expect(rec.places()[0]?.at).toEqual(
      ["build/alias.ts", "a/real.ts", "a/alias.ts"].map((name) => `${root}/${name}`),
    );
  });

  test("a hard link elsewhere is another place, though it is the same file", () => {
    writeFileSync(path.join(root, "n.ts"), "x");
    linkSync(path.join(root, "n.ts"), path.join(base, "n.ts"));
    const [collapsed, landed] = at("lnk/../n.ts");
    expect(collapsed?.canonical[0]).toBe("n.ts");
    expect(landed?.outsideWorkspace).toBe(true);
    expect(landed?.spellings).toContain(`${base}/n.ts`);
  });

  test("where it lands cannot be told: one more value, which may lie anywhere and no allow covers", () => {
    symlinkSync("loop-b", path.join(root, "loop"));
    symlinkSync("loop", path.join(root, "loop-b"));
    const long = `${"a/../".repeat(Math.ceil(MAX_PATH_CHARS / 5) + 1)}x`;
    expect(long.length).toBeGreaterThan(MAX_PATH_CHARS);
    for (const raw of ["loop/../x", long]) {
      const [read, ...more] = at(raw);
      expect(read?.canonical).toEqual(["x", "./x", `${root}/x`]);
      expect(read?.outsideWorkspace).toBeUndefined();
      expect(more).toEqual([nowhere(raw, `${root}/x`)]);
      expect(decide(raw, "Write(**)")).toBe("ask");
    }
    // The place says why, once, also where the collapsed reading cannot be placed either.
    const rec = placeRecordingCanonicalizer(root);
    for (const raw of [long, "loop/../x", "src/../loop/x"]) rec.canonicalizePath(raw);
    expect(rec.places()).toEqual([
      { path: long, at: [`${root}/x`, `anywhere:${root}/x`] },
      { path: "loop/../x", at: [`${root}/x`, `unresolved:${root}/x`] },
      { path: "src/../loop/x", at: [`unresolved:${root}/loop/x`] },
    ]);
  });

  test("a path of many links is read where it lands", () => {
    // A link to the directory it is in, written many times over.
    const name = "L".repeat(250);
    symlinkSync(".", path.join(root, name));
    const front = `${name}/`.repeat(Math.ceil(PATH_MAX / name.length));
    for (const platform of ["darwin", "linux"] as const) {
      onPlatform(platform, () => {
        for (const [rest, place, decided] of [
          ["lnk", `${base}/inner`, "ask"],
          ["lnk/new.json", `${base}/inner/new.json`, "ask"],
          ["src/new.json", `${root}/src/new.json`, "allow"],
        ] as const) {
          const read = at(front + rest);
          const said = read
            .flatMap((v) => [...v.canonical, ...(v.spellings ?? [])])
            .includes(place);
          expect({ platform, rest, said }).toEqual({ platform, rest, said: true });
          expect({ rest, decided: decide(front + rest, "Write(**)") }).toEqual({ rest, decided });
        }
      });
    }
  });

  test("a path inside, longer than the system takes, may lie anywhere, and its place says so", () => {
    const long = `src/${"a/".repeat(Math.ceil(MAX_PATH_CHARS / 2))}x`;
    const asWritten = path.join(root, long);
    expect(asWritten.length).toBeGreaterThan(MAX_PATH_CHARS);
    const rec = placeRecordingCanonicalizer(root);
    expect(rec.canonicalizePath(long)).toEqual([nowhere(long, asWritten)]);
    expect(rec.places()).toEqual([{ path: long, at: [`anywhere:${asWritten}`] }]);
    expect(decide(long, "Write(**)")).toBe("ask");
  });

  test("a path nothing opens says so; one that may open somewhere this cannot tell may lie anywhere", () => {
    symlinkSync("loop", path.join(root, "loop"));
    const deep = path.relative(root, linkTooDeep(root));
    // The system names no path to it, and a tool opens a file in it all the same.
    writeFileSync(path.join(root, deep, "x"), "x");
    expect(statSync(path.join(root, deep, "x")).isFile()).toBe(true);
    symlinkSync(`${deep}/new.json`, path.join(root, "to-deep"));
    // A link the OS opens nothing by, and a tool that collapses its text does.
    symlinkSync("loop/../src/app.ts", path.join(root, "through-loop"));
    const closed = path.join(root, "closed");
    mkdirSync(path.join(closed, "in"), { recursive: true });
    chmodSync(closed, 0o000);
    let searched = true;
    try {
      lstatSync(path.join(closed, "in"));
    } catch {
      searched = false;
    }
    for (const platform of ["darwin", "linux"] as const) {
      onPlatform(platform, () => {
        const rec = placeRecordingCanonicalizer(root);
        for (const [raw, mark] of [
          // A directory this process may not search (root may).
          ...(searched ? [] : ([["closed/in/x", "unresolved:"]] as const)),
          ["through-loop", "unresolved:"],
          ["loop", "unresolved:"],
          ["loop/x", "unresolved:"],
          ["../ws/loop/x", "unresolved:"],
          // A name longer than any volume holds.
          [`../${"n".repeat(300)}`, "unresolved:"],
          [deep, "anywhere:"],
          [`${deep}/x`, "anywhere:"],
          [`${deep}/missing/new.json`, "anywhere:"],
          [`../ws/${deep}/x`, "anywhere:"],
          ["to-deep", "anywhere:"],
        ] as const) {
          const asWritten = path.resolve(root, raw);
          const read = rec.canonicalizePath(raw);
          const places = rec.places().find((place) => place.path === raw)?.at ?? [];
          expect({ raw, last: read.at(-1), place: places.at(-1) }).toEqual({
            raw,
            last: nowhere(raw, asWritten),
            place: `${mark}${asWritten}`,
          });
          expect({ raw, decided: decide(raw, "Write(**)") }).toEqual({ raw, decided: "ask" });
        }
      });
    }
    chmodSync(closed, 0o755);
  });

  test("a link whose own path is as long as the system's limit is followed, or may lead anywhere", () => {
    writeFileSync(path.join(base, "inner", "f"), "f");
    for (const more of [-2, -1, 0, 1, 2]) {
      const near = `né${more}`;
      linkToDirectoryOfLength(root, near, PATH_MAX + more - "/up".length);
      symlinkSync(path.join(base, "inner"), path.join(root, near, "up"));
      // By its short name every tool opens it.
      expect(readdirSync(path.join(root, near, "up"))).toEqual(["f"]);
      for (const platform of ["darwin", "linux"] as const) {
        onPlatform(platform, () => {
          for (const raw of [`${near}/up`, `${near}/up/f`, `${near}/up/new`]) {
            const read = at(raw);
            const anywhere = read.some((v) => v.anywhere === true);
            expect({ platform, raw, anywhere }).toEqual({ platform, raw, anywhere: more >= 0 });
            const spelled = read.flatMap((v) => v.spellings ?? []);
            const landed = spelled.some((p) => p.startsWith(`${base}/inner`));
            expect({ platform, raw, landed }).toEqual({ platform, raw, landed: more < 0 });
            expect({ platform, raw, decided: decide(raw, "Write(**)") }).toEqual({
              platform,
              raw,
              decided: "ask",
            });
          }
        });
      }
    }
  });

  test("a `..` from the workspace itself is read from the directory it really is, too", () => {
    const from = path.join(base, "a", "b", "c", "d");
    mkdirSync(from, { recursive: true });
    const opened = path.join(from, "opened");
    symlinkSync(root, opened);
    const places = (raw: string) => {
      const rec = placeRecordingCanonicalizer(opened);
      rec.canonicalizePath(raw);
      return rec.places()[0]?.at;
    };
    expect(places("../x.ts")).toEqual([`${from}/x.ts`, `${base}/x.ts`]);
    // After a link, collapsed from where the root lies, as the OS reads it, and collapsed there.
    mkdirSync(path.join(base, "far", "off", "on"), { recursive: true });
    symlinkSync(path.join(base, "far", "off", "on"), path.join(root, "away"));
    expect(places("away/../../x.ts")).toEqual([`${from}/x.ts`, `${base}/far/x.ts`, `${base}/x.ts`]);
    symlinkSync(path.join(base, "far", "off", "on"), path.join(base, "beside"));
    expect(places("../beside/../x.ts")).toEqual([
      `${from}/x.ts`,
      `${base}/far/off/x.ts`,
      `${base}/x.ts`,
    ]);
    // Enough of them for the top from there, and not from where the link lies.
    const up = "../".repeat(root.split("/").length - 1);
    const collapsed = path.resolve(opened, `${up}x.ts`);
    for (const platform of ["darwin", "linux"] as const) {
      onPlatform(platform, () => {
        expect(places(`${up}x.ts`)).toEqual([collapsed, "/x.ts"]);
        expect(places(up)).toEqual([path.resolve(opened, up), "/"]);
      });
    }
    onPlatform("darwin", () => {
      const raw = `${up}.vol/1/2`;
      const asWritten = path.resolve(opened, raw);
      expect(places(raw)).toEqual([asWritten, `anywhere:${asWritten}`]);
      expect(canonicalWorkspacePath(raw, opened).at(-1)).toEqual(nowhere(raw, asWritten));
    });
  });

  const DATA = "/System/Volumes/Data";
  /** One of the data volume's own directories the system gives no other name for, if this Mac has one. */
  const unnamed = [".DocumentRevisions-V100", ".TemporaryItems", ".Spotlight-V100", ".Trashes"]
    .map((name) => `${DATA}/${name}`)
    .find((at) => {
      try {
        lstatSync(at);
      } catch {
        return false;
      }
      try {
        realpathSync(at);
        return false;
      } catch {
        return true;
      }
    });
  test.skipIf(process.platform !== "darwin" || unnamed === undefined)(
    "a directory of the data volume that the system gives no other name for may lie anywhere",
    () => {
      const dir = unnamed as string;
      symlinkSync(`${dir}/x`, path.join(root, "to-unnamed"));
      for (const raw of [dir, `${dir}/x`, `${dir}/x/../y`, "to-unnamed", "to-unnamed/y"]) {
        const asWritten = path.resolve(root, raw);
        const rec = placeRecordingCanonicalizer(root);
        expect({ raw, last: rec.canonicalizePath(raw).at(-1) }).toEqual({
          raw,
          last: nowhere(raw, asWritten),
        });
        expect(rec.places()[0]?.at).toEqual([`anywhere:${asWritten}`]);
      }
      // A name that is not there keeps the name it is written with.
      expect(at(`${DATA}/no such directory/x`).some((v) => v.anywhere === true)).toBe(false);
    },
  );

  test("a workspace opened through a link reads its own files as inside", () => {
    const opened = path.join(base, "opened");
    symlinkSync(root, opened);
    expect(
      canonicalWorkspacePath("build/in/../x.ts", opened).map((v) => [
        v.canonical[0],
        v.outsideWorkspace,
      ]),
    ).toEqual([
      ["build/x.ts", undefined],
      ["a/x.ts", undefined],
    ]);
  });

  test("an approval is bound to both places, and moving the link moves them", () => {
    const record = () => {
      const rec = placeRecordingCanonicalizer(root);
      rec.canonicalizePath("lnk/..");
      return rec;
    };
    const before = record();
    expect(before.places()).toEqual([{ path: "lnk/..", at: [root, base] }]);
    expect(before.allAsWritten()).toBe(false);
    unlinkSync(path.join(root, "lnk"));
    mkdirSync(path.join(base, "other", "deep"), { recursive: true });
    symlinkSync(path.join(base, "other", "deep"), path.join(root, "lnk"));
    expect(record().places()).toEqual([{ path: "lnk/..", at: [root, path.join(base, "other")] }]);
    // Once it names a real directory, the path lands where it reads.
    unlinkSync(path.join(root, "lnk"));
    mkdirSync(path.join(root, "lnk"));
    expect(record().places()).toEqual([{ path: "lnk/..", at: [root] }]);
    expect(record().allAsWritten()).toBe(true);
  });

  test.skipIf(process.platform !== "darwin")(
    "an approval of a path under macOS's data volume is bound to where it lands",
    () => {
      const link = path.join(base, "tool");
      mkdirSync(path.join(base, "one"));
      mkdirSync(path.join(base, "two"));
      const raw = `/System/Volumes/Data${base}/tool/run.sh`;
      for (const to of ["one", "two"]) {
        symlinkSync(to, link);
        const rec = placeRecordingCanonicalizer(root);
        rec.canonicalizePath(raw);
        expect(rec.places()).toEqual([{ path: raw, at: [path.join(base, to, "run.sh")] }]);
        expect(rec.allAsWritten()).toBe(false);
        unlinkSync(link);
      }
      // One the system opens nothing at keeps the name it is written with.
      const nowhere = "/System/Volumes/Data/no such directory/run.sh";
      const rec = placeRecordingCanonicalizer(root);
      rec.canonicalizePath(nowhere);
      expect(rec.places()).toEqual([{ path: nowhere, at: [nowhere] }]);
    },
  );

  test("a path that comes to a dotted name of macOS's root may lie anywhere, and has no place", () => {
    const depth = root.split("/").length - 1;
    const up = (levels: number) => "../".repeat(levels);
    symlinkSync(`/.nofollow${base}`, path.join(root, "named"));
    symlinkSync(`${up(depth)}.vol/1/2`, path.join(root, "climbs"));
    symlinkSync(path.join(root, "named"), path.join(base, "far"));
    mkdirSync(path.join(base, "inner", "x", "y", "z"), { recursive: true });
    symlinkSync(path.join(base, "inner", "x", "y", "z"), path.join(root, "deep"));
    const written = [
      "/.vol/16777234/2/x",
      `/.nofollow${root}/src/app.ts`,
      `/.resolve/1${root}/src`,
      `/.resolve/0/../1${root}`,
      "/.nofollow",
      "/.resolve/1",
      // However the start of the path is spelled.
      "//.nofollow/",
      `//.resolve/1${root}`,
      `/./.resolve/1${root}`,
      `/usr/../.resolve/1${root}`,
      `${up(depth)}.vol/1/2`,
      `src/${up(depth + 1)}.vol/1/2`,
      // In a link's text: one that names it, one that climbs to it, one outside.
      "named",
      "named/x",
      "climbs",
      "climbs/new/x.ts",
      "../far/x",
    ];
    // Only one of the two readings of these comes to such a name: the one with the link
    // followed before the `..` after it, or the one with the `..` collapsed. The other is a
    // place like any.
    const halves: Array<[raw: string, told: string]> = [
      [`lnk/${up(depth)}.vol/1/2`, path.resolve(root, `${up(depth - 1)}.vol/1/2`)],
      [`deep/${up(depth + 1)}.vol/1/2`, path.resolve(base, `inner/x/y/z/${up(depth + 1)}.vol/1/2`)],
      ["named/../x", `${root}/x`],
      ["lnk/../far", `${root}/far`],
    ];
    onPlatform("darwin", () => {
      for (const [raw, ...told] of [...written.map((raw) => [raw] as const), ...halves]) {
        const rec = placeRecordingCanonicalizer(root);
        const asWritten = path.resolve(root, raw);
        const read = rec.canonicalizePath(raw);
        expect({ raw, last: read.at(-1), before: read.length - 1 }).toEqual({
          raw,
          last: nowhere(raw, asWritten),
          before: told.length,
        });
        const [place, ...more] = rec.places();
        expect(more).toEqual([]);
        expect({ raw, at: new Set(place?.at) }).toEqual({
          raw,
          at: new Set([...told, `anywhere:${asWritten}`]),
        });
        expect(rec.allAsWritten()).toBe(false);
      }
      // Below any other directory they are names like any other.
      for (const raw of [".vol/1/2", "src/.nofollow", `${root}/.resolve/1/x`, "/x/.nofollow/y"]) {
        expect({ raw, anywhere: at(raw).some((v) => v.anywhere === true) }).toEqual({
          raw,
          anywhere: false,
        });
      }
    });
    // So they are on any other system. Where these names are really there, one that is not
    // stands for them.
    const elsewhere =
      process.platform === "darwin"
        ? ["/.no-such-name", "//.no-such-name/x", `${up(depth)}.no-such-name/1/2`]
        : [...written, ...halves.map(([raw]) => raw)];
    onPlatform("darwin", () => {
      expect(at("/.no-such-name/x").at(-1)?.anywhere).toBe(true);
    });
    onPlatform("linux", () => {
      for (const raw of elsewhere) {
        const rec = placeRecordingCanonicalizer(root);
        expect({ raw, anywhere: rec.canonicalizePath(raw).some((v) => v.anywhere) }).toEqual({
          raw,
          anywhere: false,
        });
        const marks = rec.places().flatMap((place) => place.at.filter((p) => !p.startsWith("/")));
        expect({ raw, marks }).toEqual({ raw, marks: [] });
      }
    });
  });

  test("a link that leads to nothing yet is read where the OS opens it, and where its text reads", () => {
    symlinkSync("lnk/../store/new.json", path.join(root, "to-file"));
    symlinkSync("lnk/../store", path.join(root, "to-dir"));
    symlinkSync("to-file", path.join(root, "to-link"));
    symlinkSync("src/new.ts", path.join(root, "plain"));
    for (const platform of ["darwin", "linux"] as const) {
      onPlatform(platform, () => {
        const places = (raw: string) => {
          const rec = placeRecordingCanonicalizer(root);
          rec.canonicalizePath(raw);
          return rec.places()[0]?.at;
        };
        expect(places("to-file")).toEqual([
          `${root}/to-file`,
          `${root}/store/new.json`,
          `${base}/store/new.json`,
        ]);
        expect(places("to-dir/new.json")).toEqual([
          `${root}/store/new.json`,
          `${base}/store/new.json`,
        ]);
        expect(places("to-link")).toContain(`${base}/store/new.json`);
        expect(places("src/../to-file")).toContain(`${base}/store/new.json`);
        expect(at("to-file").map((v) => [v.canonical[0], v.outsideWorkspace])).toEqual([
          ["to-file", undefined],
          ["store/new.json", undefined],
          [undefined, true],
        ]);
        // An allow has to cover both.
        expect(decide("to-file", "Write(**)")).toBe("ask");
        // One whose text has no link before a `..` has one place.
        expect(places("plain")).toEqual([`${root}/plain`, `${root}/src/new.ts`]);
        expect(decide("plain", "Write(**)")).toBe("allow");
      });
    }
  });

  test("a link to a file with several names is read under the name it leads to", () => {
    mkdirSync(path.join(root, "other"));
    writeFileSync(path.join(root, "src", "one.ts"), "x");
    linkSync(path.join(root, "src", "one.ts"), path.join(root, "other", "two.ts"));
    symlinkSync("src/one.ts", path.join(root, "to-one"));
    // macOS gives the name the file was last found by.
    statSync(path.join(root, "other", "two.ts"));
    expect(at("to-one").map((v) => v.canonical[0])).toContain("src/one.ts");
  });

  test.skipIf(!IGNORES_CASE)(
    "a link that spells its directory in another letter case adds no place of its own",
    () => {
      symlinkSync("SRC", path.join(root, "up"));
      expect(at("up/missing/x.ts").map((v) => v.canonical[0])).toEqual(["src/missing/x.ts"]);
    },
  );

  test("a path past the limit is not walked a second time, and one outside is walked once", () => {
    // In a process of its own, so node:fs is wrapped before anything imports it: the walk
    // probes each name with lstat, so a path refused before the walk costs what its
    // collapsed text does.
    const script = path.join(base, "count.ts");
    writeFileSync(
      script,
      `const fs = require("node:fs");
let lstats = 0;
const lstat = fs.lstatSync;
fs.lstatSync = (...a) => { lstats++; return lstat(...a); };
const { canonicalWorkspacePath, MAX_PATH_CHARS, workspacePathCanonicalizer } = await import(${JSON.stringify(path.join(import.meta.dir, "path-canonical.ts"))});
const root = ${JSON.stringify(root)};
const count = (raw) => {
  lstats = 0;
  const values = canonicalWorkspacePath(raw, root, { pwd: undefined, topLevelLinks: [] }).length;
  return { values, lstats };
};
const lookUp = (raw) => {
  lstats = 0;
  return { there: workspacePathCanonicalizer(root).isThere(raw), lstats };
};
const climbs = Math.ceil(MAX_PATH_CHARS / 7);
console.log(JSON.stringify({
  plain: count("x"),
  past: count("src/../".repeat(climbs) + "x"),
  within: count("src/../".repeat(climbs - 20) + "x"),
  outside: count("../nope/" + "m/".repeat(300) + "x"),
  climbing: count("m/".repeat(300) + "../x/".repeat(200) + "y"),
  secondName: count("/System/Volumes/Data/nope/" + "m/".repeat(300) + "x"),
  lookedUp: lookUp("src/../".repeat(climbs) + "(x)"),
}));
`,
    );
    const run = Bun.spawnSync([process.execPath, script], { stderr: "pipe" });
    expect(run.stderr.toString()).toBe("");
    const { lookedUp, ...counts } = JSON.parse(run.stdout.toString()) as Record<
      "plain" | "past" | "within" | "outside" | "climbing" | "secondName",
      { values: number; lstats: number }
    > & { lookedUp: { there: boolean; lstats: number } };
    expect(counts.plain.values).toBe(1);
    expect(counts.past).toEqual({ values: 2, lstats: counts.plain.lstats });
    // Nor is a name at its end looked up: it may be there.
    expect(lookedUp).toEqual({ there: true, lstats: 0 });
    // Under the limit the path is walked, one probe per name written, and agrees.
    expect(counts.within.values).toBe(1);
    expect(counts.within.lstats).toBeGreaterThan(counts.plain.lstats + 100);
    // A path outside is walked once: its missing names are not probed one by one.
    expect(counts.outside.values).toBe(1);
    expect(counts.outside.lstats).toBeLessThan(100);
    // Nor are they probed again for each `..` after them.
    expect(counts.climbing.values).toBe(1);
    expect(counts.climbing.lstats).toBeLessThan(3_000);
    // Nor below macOS's second name for a directory.
    expect(counts.secondName.values).toBe(1);
    expect(counts.secondName.lstats).toBeLessThan(100);
  }, 30_000);
});

// critic8 (0.7.1): a command word that names a file — a program run by its
// path, a script handed to an interpreter — lands where the kernel takes it:
// each link followed BEFORE the `..` after it. And a headless grant is bound
// to where it lands, like a path.
describe("the names of a pattern, as the canonicaliser looks them up", () => {
  let base: string;
  let root: string;
  beforeEach(() => {
    // base/{ws,far/in}, with ws/lnk → base/far/in.
    base = realpathSync(mkdtempSync(path.join(tmpdir(), "perm-names-")));
    root = path.join(base, "ws");
    mkdirSync(path.join(root, "app", "(dir)", "[id]"), { recursive: true });
    mkdirSync(path.join(base, "far", "in"), { recursive: true });
    symlinkSync(path.join(base, "far", "in"), path.join(root, "lnk"));
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const there = (paths: string[], at = root) =>
    paths.filter((raw) => workspacePathCanonicalizer(at).isThere?.(raw));

  test("an entry of any kind is there, from the workspace or by its absolute path", () => {
    writeFileSync(path.join(root, "app", "[file]"), "x");
    symlinkSync("nowhere", path.join(root, "app", "(broken)"));
    const names = ["app/(dir)", "app/.//(dir)", "app/(dir)/[id]", "app/[file]", "app/(broken)"];
    expect(there(names)).toEqual(names);
    expect(there(names.map((name) => `${root}/${name}`))).toHaveLength(names.length);
    expect(there(["app/(none)", "none/(dir)", "(dir)", "app/[file]/(x)", "/(dir)"])).toEqual([]);
    expect(placeRecordingCanonicalizer(root).canonicalizePath.isThere?.("app/(dir)")).toBe(true);
  });

  test("a `..` is read where the OS climbs from, and collapsed from each spelling of the root", () => {
    mkdirSync(path.join(base, "far", "(opened)"));
    symlinkSync("nowhere", path.join(base, "far", "(broken)"));
    mkdirSync(path.join(root, "(collapsed)"));
    // Also out of a directory that is not there, which a tool's own walk leaves by its name.
    const names = [
      "lnk/../(opened)",
      "lnk/../(collapsed)",
      "lnk/../none/../(opened)",
      "lnk/../none/../(collapsed)",
      "lnk/../(broken)",
    ];
    expect(there([...names, "lnk/../(dir)", "lnk/../none/../(dir)"])).toEqual(names);
    expect(there(names.map((name) => `${root}/${name}`))).toHaveLength(names.length);
    // A root opened through a link has a directory above it where the link lies, and a real one.
    mkdirSync(path.join(base, "links", "(link)"), { recursive: true });
    mkdirSync(path.join(base, "far", "(real)"));
    symlinkSync(path.join(base, "far", "in"), path.join(base, "links", "opened"));
    mkdirSync(path.join(base, "far", "in", "sub"));
    symlinkSync(path.join(base, "ws", "app"), path.join(base, "far", "in", "app"));
    const above = ["../(link)", "../(real)", "app/../../(real)"];
    expect(there([...above, "../(dir)"], path.join(base, "links", "opened"))).toEqual(above);
  });

  test("nothing is there that nothing opens; what a text too long to look up ends in may be", () => {
    mkdirSync(path.join(root, "shut", "(a)"), { recursive: true });
    symlinkSync("loop", path.join(root, "loop"));
    const name = `(${"x".repeat(253)})`;
    mkdirSync(path.join(root, name));
    chmodSync(path.join(root, "shut"), 0);
    try {
      // Root may search a closed directory.
      const shut = existsSync(path.join(root, "shut", "(a)")) ? [] : ["shut/(a)"];
      expect(there([...shut, "loop/(a)", name, `${name}x`])).toEqual([name]);
    } finally {
      chmodSync(path.join(root, "shut"), 0o755);
    }
    // Longer than the OS takes, and around the longest text that is looked up.
    const long = [-6, -5, -4, -3, -2, -1, 0, 1, 2].map((more) => MAX_PATH_CHARS + more);
    for (const chars of [Math.ceil(MAX_PATH_CHARS * 0.6), ...long, 4 * MAX_PATH_CHARS]) {
      const front = `${"x".repeat((chars % 5) + 1)}/../${"a/../".repeat(Math.floor(chars / 5) - 1)}`;
      expect(front.length).toBe(chars);
      const texts = [`${front}(a)`, `${front}${name}`, `${front}(${"é".repeat(200)})`];
      const may = texts.filter((text) => text.length > MAX_PATH_CHARS || text.endsWith(name));
      expect({ chars, there: there(texts) }).toEqual({ chars, there: may });
      // No volume holds such a name, whatever stands in front of it.
      expect(there([`${front}${name}x`, `${front}${"é".repeat(MAX_PATH_CHARS / 2)}`])).toEqual([]);
    }
  });

  test("a name whose own path is as long as the system's limit, or longer, may be there", () => {
    for (const more of [-2, -1, 0, 1, 2]) {
      const near = `né${more}`;
      linkToDirectoryOfLength(root, near, PATH_MAX + more - "/(inside)".length);
      mkdirSync(path.join(root, near, "s"));
      mkdirSync(path.join(root, near, "(inside)"));
      const names = [`${near}/(inside)`, `${near}/s/../(inside)`, `none/../${near}/(inside)`];
      for (const platform of ["darwin", "linux"] as const) {
        onPlatform(platform, () => {
          expect(there(names)).toEqual(names);
          // One that is not there is told by a path the system takes.
          const absent = there([`${near}/(absent)`]).length === 0;
          expect({ platform, more, absent }).toEqual({ platform, more, absent: more < 0 });
        });
      }
    }
  });

  test("a name is there by each spelling its volume finds it by, a longer one too", () => {
    // macOS counts a name in characters, and finds it whichever way its accents are written.
    for (const letters of process.platform === "darwin" ? [3, 200] : [3]) {
      const name = `(${"é".repeat(letters)})`;
      const apart = name.normalize("NFD");
      mkdirSync(path.join(root, name));
      const found = existsSync(path.join(root, apart));
      if (process.platform === "darwin") expect(found).toBe(true);
      expect(there([name, apart])).toEqual(found ? [name, apart] : [name]);
    }
    // No entry has one of these by any spelling.
    expect(there([`(${"é".repeat(300)})`, `(${"é".normalize("NFD").repeat(199)})`])).toEqual([]);
  });

  test("the names in a directory are those it lists, each place it may be told together", () => {
    const { namesIn } = workspacePathCanonicalizer(root);
    const names = (raw: string) => namesIn?.(raw)?.sort();
    writeFileSync(path.join(root, "app", "it's"), "x");
    writeFileSync(path.join(root, "app", ".hidden"), "x");
    symlinkSync("app", path.join(root, "to-app"));
    symlinkSync("nowhere", path.join(root, "broken"));
    symlinkSync("loop", path.join(root, "loop"));
    const app = ["(dir)", ".hidden", "it's"];
    for (const raw of ["app/", "app", "./app/", "app/(dir)/../", "to-app/", `${root}/app/`]) {
      expect({ raw, names: names(raw) }).toEqual({ raw, names: app });
    }
    expect(names(".")).toEqual(["app", "broken", "lnk", "loop", "to-app"]);
    expect(names("/")).toEqual(readdirSync("/").sort());
    expect(placeRecordingCanonicalizer(root).canonicalizePath.namesIn?.("app/")).toHaveLength(3);
    // A `..` after a link has two places, and the names of both are given.
    writeFileSync(path.join(base, "far", "beside"), "x");
    expect(names("lnk/../")).toEqual(["app", "beside", "broken", "in", "lnk", "loop", "to-app"]);
    // Where there is no directory there is no name.
    for (const raw of ["none/", "app/none/", "app/it's/", "app/it's/x/", "broken/", "loop/"]) {
      expect({ raw, names: names(raw) }).toEqual({ raw, names: [] });
    }
  });

  test("the names in a directory that cannot be listed, or that nobody can place, are unknown", () => {
    const names = (raw: string) => workspacePathCanonicalizer(root).namesIn?.(raw);
    mkdirSync(path.join(root, "shut", "(a)"), { recursive: true });
    chmodSync(path.join(root, "shut"), 0o300);
    try {
      let lists = true;
      try {
        readdirSync(path.join(root, "shut"));
      } catch {
        lists = false;
      }
      // Root may list a closed directory.
      expect(names("shut/")).toEqual(lists ? ["(a)"] : undefined);
      expect(names("shut/(a)/")).toEqual([]);
    } finally {
      chmodSync(path.join(root, "shut"), 0o755);
    }
    expect(names(`${"src/../".repeat(MAX_PATH_CHARS / 7 + 1)}app/`)).toBeUndefined();
    for (const more of [-2, -1, 0, 1, 2]) {
      const near = `né${more}`;
      linkToDirectoryOfLength(root, near, PATH_MAX + more);
      mkdirSync(path.join(root, near, "(in)"));
      for (const platform of ["darwin", "linux"] as const) {
        onPlatform(platform, () => {
          const read = { platform, more, names: names(`${near}/`) };
          expect(read).toEqual({ platform, more, names: more < 0 ? ["(in)"] : undefined });
        });
      }
    }
  });

  test("a path that nothing opens has no names, and none of the working directory's either", () => {
    symlinkSync("loop", path.join(root, "loop"));
    mkdirSync(path.join(root, "unresolved:", "in"), { recursive: true });
    const { isThere, namesIn } = workspacePathCanonicalizer(root);
    const cwd = process.cwd();
    try {
      process.chdir(root);
      expect([isThere?.("loop/x"), namesIn?.("loop/x/")]).toEqual([false, []]);
    } finally {
      process.chdir(cwd);
    }
  });

  test("the workspace has each spelling of its root", () => {
    const opened = path.join(base, "opened");
    symlinkSync(root, opened);
    const roots = workspacePathCanonicalizer(opened).roots?.() ?? [];
    expect(roots).toContain(root);
    expect(roots).toContain(opened);
    // Every spelling a path in the workspace is read by.
    const [value] = canonicalWorkspacePath("app", opened);
    const spelled = new Set([...(value?.canonical ?? []), ...(value?.spellings ?? [])]);
    expect(roots.map((at) => `${at}/app`).sort()).toEqual(
      [...spelled].filter((p) => path.isAbsolute(p)).sort(),
    );
  });

  test("an approval of a pattern is bound to its one place, and through a link to each it is read from", () => {
    const out = path.join(base, "far");
    symlinkSync(out, path.join(root, "app", "(out)"));
    const placesOf = (pattern: string) => {
      const rec = placeRecordingCanonicalizer(root);
      operativeValuesOf(
        [{ field: "pattern", kind: "path", glob: true }],
        { pattern },
        { canonicalizePath: rec.canonicalizePath },
      );
      return rec.places();
    };
    for (const pattern of ["app/(dir)/[id]/*", "app/(none)/*", "app/{(dir),b}/*.ts"]) {
      for (const path of [pattern, `./${pattern}`, `${root}/${pattern}`]) {
        expect(placesOf(path)).toEqual([{ path, at: [`${root}/${pattern}`] }]);
      }
    }
    expect(placesOf("app/(out)/*")).toEqual([
      { path: "app/", at: [`${root}/app`] },
      { path: "app/(out)/", at: [`${root}/app/(out)`, out] },
      { path: "app/(out)/*", at: [`${out}/*`] },
      { path: "app/*", at: [`${root}/app/*`] },
    ]);
  });
});

describe("placeRecordingCanonicalizer — command words read where the kernel finds them", () => {
  beforeEach(() => {
    for (const d of ["secrets/deep", "safe", "bin", "loop"]) {
      mkdirSync(path.join(ws, d), { recursive: true });
    }
    for (const f of ["safe/run.sh", "secrets/run.sh", "run.sh"]) {
      writeFileSync(path.join(ws, f), "#!/bin/sh\n");
    }
    symlinkSync("secrets/deep", path.join(ws, "link"));
    symlinkSync("safe", path.join(ws, "tools"));
    symlinkSync("../safe/run.sh", path.join(ws, "bin", "tool"));
    symlinkSync("b", path.join(ws, "loop", "a"));
    symlinkSync("a", path.join(ws, "loop", "b"));
  });

  test("a `..` after a symlink climbs out of the link's target", () => {
    const view = placeRecordingCanonicalizer(ws);
    expect(view.readProgramPath("link/../run.sh", undefined)).toEqual({
      at: `${ws}/secrets/run.sh`,
      inWorkspace: "secrets/run.sh",
      asWritten: `${ws}/run.sh`,
      writtenInWorkspace: true,
    });
    // From a directory reached through the link, the same.
    expect(view.readProgramPath("../run.sh", "link")).toMatchObject({
      at: `${ws}/secrets/run.sh`,
      inWorkspace: "secrets/run.sh",
    });
    // A `..` with no link before it lands where the text says.
    expect(view.readProgramPath("./bin/../run.sh", undefined)).toMatchObject({
      at: `${ws}/run.sh`,
      asWritten: `${ws}/run.sh`,
    });
  });

  test("a symlinked directory is followed; the program's own link is kept, and where it leads is read too", () => {
    const view = placeRecordingCanonicalizer(ws);
    expect(view.readProgramPath("./tools/run.sh", undefined)).toEqual({
      at: `${ws}/safe/run.sh`,
      inWorkspace: "safe/run.sh",
      asWritten: `${ws}/tools/run.sh`,
      writtenInWorkspace: true,
    });
    expect(view.readProgramPath("./bin/tool", undefined)).toEqual({
      at: `${ws}/bin/tool`,
      inWorkspace: "bin/tool",
      asWritten: `${ws}/bin/tool`,
      writtenInWorkspace: true,
      target: { at: `${ws}/safe/run.sh`, inWorkspace: "safe/run.sh" },
    });
    // Climbing out of the workspace: absolute, and not inside it.
    const out = view.readProgramPath("../elsewhere/x", undefined);
    expect(out?.inWorkspace).toBeUndefined();
    expect(out?.writtenInWorkspace).toBe(false);
  });

  test("a loop of links is placed nowhere, and the place says so", () => {
    const view = placeRecordingCanonicalizer(ws);
    expect(view.readProgramPath("./loop/a/x", undefined)).toBeUndefined();
    expect(view.places()).toEqual([{ path: "./loop/a/x", at: [`unresolved:${ws}/loop/a/x`] }]);
    // Longer than any path can be: the kernel refuses to run it.
    expect(view.readProgramPath(`./${"a/".repeat(MAX_PATH_CHARS)}x`, undefined)).toBeUndefined();
  });

  test("a word the kernel may run, and nobody can place, says so, and so does its place", () => {
    symlinkSync(`/.nofollow${ws}/safe`, path.join(ws, "named"));
    symlinkSync(`/.nofollow${ws}/safe/run.sh`, path.join(ws, "named.sh"));
    const deep = path.relative(ws, linkTooDeep(ws));
    writeFileSync(path.join(ws, deep, "run.sh"), "#!/bin/sh\n");
    const argument = { argument: true } as const;
    const read = (word: string, runsIn?: string, opts?: { prefix?: string; argument?: true }) => {
      const view = placeRecordingCanonicalizer(ws);
      const reading = view.readProgramPath(word, runsIn, opts);
      const asWritten = path.resolve(ws, runsIn ?? ".", opts?.prefix ?? "", word);
      return {
        told: reading !== undefined && reading.anywhere !== true,
        anywhere: reading?.anywhere === true && reading.at === asWritten,
        places: view.places().map((place) => place.at.map((p) => p.replace(asWritten, ""))),
      };
    };
    const may = { told: false, anywhere: true, places: [["anywhere:"]] };
    onPlatform("darwin", () => {
      for (const [word, runsIn, opts] of [
        [`/.nofollow${ws}/safe/run.sh`],
        // Through a link: a directory on the way, the word itself, the directory it runs in,
        // and the one a wrapper moves it to.
        ["./named/run.sh"],
        ["./named.sh"],
        ["./run.sh", "named"],
        ["./run.sh", `/.nofollow${ws}/safe`],
        ["./run.sh", ".", { prefix: "named" }],
        // A program is one whether or not the name is there; a word handed on, where it is.
        ["/.no-such-name/run.sh"],
        ["named/run.sh", undefined, argument],
      ] as Array<Parameters<typeof read>>) {
        expect({ word, runsIn, read: read(word, runsIn, opts) }).toEqual({
          word,
          runsIn,
          read: may,
        });
      }
      // A pattern that only looks like such a path is read as its text.
      expect(read("/.no-such-name/x", undefined, argument)).toEqual({
        told: true,
        anywhere: false,
        places: [],
      });
    });
    for (const platform of ["darwin", "linux"] as const) {
      onPlatform(platform, () => {
        for (const [word, runsIn] of [[`${deep}/run.sh`], ["./run.sh", deep]] as const) {
          expect({ word, read: read(word, runsIn) }).toEqual({ word, read: may });
        }
      });
    }
  });

  test("a word whose own path is as long as the system's limit, or longer, may lead anywhere", () => {
    for (const more of [-2, -1, 0, 1, 2]) {
      const near = `né${more}`;
      linkToDirectoryOfLength(ws, near, PATH_MAX + more - "/tool".length);
      symlinkSync(path.join(ws, "secrets", "run.sh"), path.join(ws, near, "tool"));
      writeFileSync(path.join(ws, near, "file"), "#!/bin/sh\n");
      // By its short name the kernel runs it, whatever its own path is.
      expect(existsSync(path.join(ws, near, "tool"))).toBe(true);
      for (const platform of ["darwin", "linux"] as const) {
        onPlatform(platform, () => {
          for (const [word, runsIn, argument] of [
            [`./${near}/tool`, undefined],
            ["./tool", near],
            [`${near}/tool`, undefined, true],
            [`./${near}/file`, undefined],
          ] as const) {
            const view = placeRecordingCanonicalizer(ws);
            const reading = view.readProgramPath(word, runsIn, argument ? { argument } : {});
            const told = {
              anywhere: reading?.anywhere === true,
              leads: reading?.target?.inWorkspace,
              bound: view.places().flatMap((place) => place.at.map((at) => at.split(ws)[0])),
            };
            const leads = word.endsWith("tool") ? "secrets/run.sh" : undefined;
            expect({ platform, more, word, told }).toEqual({
              platform,
              more,
              word,
              told:
                more < 0
                  ? { anywhere: false, leads, bound: leads === undefined ? [""] : ["", ""] }
                  : { anywhere: true, leads: undefined, bound: ["anywhere:"] },
            });
          }
        });
      }
    }
  });

  test("a link on a command word's way that moves to such a place is no longer where it was approved", () => {
    const word = (to: string) => {
      symlinkSync(to, path.join(ws, "moved"));
      const view = placeRecordingCanonicalizer(ws);
      view.readProgramPath("./moved/run.sh", undefined);
      unlinkSync(path.join(ws, "moved"));
      return view.places();
    };
    onPlatform("darwin", () => {
      expect(word("safe")).toEqual([{ path: "./moved/run.sh", at: [`${ws}/safe/run.sh`] }]);
      expect(word(`/.nofollow${ws}/secrets`)).toEqual([
        { path: "./moved/run.sh", at: [`anywhere:${ws}/moved/run.sh`] },
      ]);
    });
  });

  test("each word is a place an approval is bound to, after the paths, keyed by where it runs", () => {
    const view = placeRecordingCanonicalizer(ws);
    view.canonicalizePath("src/app.ts");
    view.readProgramPath("./tools/run.sh", undefined);
    view.readProgramPath("../run.sh", "link/");
    view.readProgramPath("./bin/tool", undefined);
    expect(view.places()).toEqual([
      { path: "src/app.ts", at: [`${ws}/src/app.ts`] },
      { path: "./bin/tool", at: [`${ws}/bin/tool`, `${ws}/safe/run.sh`] },
      { path: "./tools/run.sh", at: [`${ws}/safe/run.sh`] },
      { path: "link/../run.sh", at: [`${ws}/secrets/run.sh`] },
    ]);
    // Through a link, a word does not land where it reads on its face, so a
    // grant written before approvals were bound does not cover it.
    expect(view.allAsWritten()).toBe(false);
    const plain = placeRecordingCanonicalizer(ws);
    plain.canonicalizePath("src/app.ts");
    plain.readProgramPath("./run.sh", undefined);
    expect(plain.allAsWritten()).toBe(true);
  });

  test("a bare word an interpreter is handed is a place only where it names an entry", () => {
    // `bun run build`, `python -m pytest`: a subcommand or a module is not a
    // file, and a card listing one would name a file that is not there.
    const view = placeRecordingCanonicalizer(ws);
    expect(view.readProgramPath("build", undefined)).toMatchObject({ at: `${ws}/build` });
    expect(view.readProgramPath("pytest", undefined)).toMatchObject({ at: `${ws}/pytest` });
    expect(view.readProgramPath("run.sh", ".")).toMatchObject({ at: `${ws}/run.sh` });
    expect(view.readProgramPath("run.sh", "safe/")).toMatchObject({ at: `${ws}/safe/run.sh` });
    expect(view.places()).toEqual([
      { path: "build", at: [`${ws}/build`] },
      { path: "run.sh", at: [`${ws}/run.sh`] },
      { path: "safe/run.sh", at: [`${ws}/safe/run.sh`] },
    ]);
  });

  test("an argument is a place only where it lands elsewhere than it reads, or is a link", () => {
    // `git add src/a.ts` names its files on their face: the card stays
    // short. `caffeinate ./tools/run.sh` does not: a grant is bound to it.
    const view = placeRecordingCanonicalizer(ws);
    const argument = { argument: true } as const;
    expect(view.readProgramPath("safe/run.sh", undefined, argument)).toMatchObject({
      at: `${ws}/safe/run.sh`,
    });
    expect(view.readProgramPath("./bin/../run.sh", undefined, argument)).toMatchObject({
      at: `${ws}/run.sh`,
    });
    expect(view.readProgramPath("./tools/run.sh", undefined, argument)).toMatchObject({
      at: `${ws}/safe/run.sh`,
    });
    expect(view.readProgramPath("./bin/tool", undefined, argument)).toMatchObject({
      target: { at: `${ws}/safe/run.sh` },
    });
    // Text no path can be (a long base64 word) is no file the call names.
    expect(view.readProgramPath(`a/${"b".repeat(MAX_PATH_CHARS)}`, undefined, argument)).toBe(
      undefined,
    );
    expect(view.places()).toEqual([
      { path: "./bin/tool", at: [`${ws}/bin/tool`, `${ws}/safe/run.sh`] },
      { path: "./tools/run.sh", at: [`${ws}/safe/run.sh`] },
    ]);
  });
});

// command-dotdot review (0.7.1): words read after a `cd` or an `env -C`
// are each walked from that directory. Walked again for every word, a deep
// directory and many words cost their product; it is walked once per call.
describe("placeRecordingCanonicalizer — a directory many words are read from is walked once", () => {
  test("each extra word costs the same few steps, however deep the directory", () => {
    const child = Bun.spawnSync(
      [process.execPath, path.join(import.meta.dir, "__test__", "program-dir-walk.ts")],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect({ exitCode: child.exitCode, stderr: child.stderr.toString().slice(-2_000) }).toEqual({
      exitCode: 0,
      stderr: expect.any(String),
    });
    type Reading = { depth: number; words: number; joins: number };
    const rows: Reading[] = child.stdout
      .toString()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Reading);
    expect(rows.map((r) => [r.depth, r.words])).toEqual([
      [64, 1],
      [64, 65],
      [128, 1],
      [128, 65],
    ]);
    const perWord = (depth: number) => {
      const one = rows.find((r) => r.depth === depth && r.words === 1) as Reading;
      const many = rows.find((r) => r.depth === depth && r.words === 65) as Reading;
      // Two readings per word: after a `cd`, and after an `env -C`.
      return (many.joins - one.joins) / (2 * 64);
    };
    // The directory is walked once: a word costs a step or two of its own,
    // not one per name of the directory.
    expect(perWord(64)).toBeLessThanOrEqual(4);
    expect(perWord(128)).toBe(perWord(64));
  }, 60_000);
});

describe("where a text from a tool that declares no paths lands", () => {
  let base: string;
  let root: string;
  beforeEach(() => {
    // base/{ws,inner,hangar/x}, and links in ws that lead up, out, to a file and to nothing.
    base = realpathSync(mkdtempSync(path.join(tmpdir(), "text-landing-")));
    root = path.join(base, "ws");
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(path.join(base, "inner"));
    mkdirSync(path.join(base, "hangar"));
    writeFileSync(path.join(base, "hangar", "x"), "x");
    writeFileSync(path.join(root, "src", "app.ts"), "app");
    for (const [link, to] of [
      ["up", ".."],
      ["lnk", path.join(base, "inner")],
      ["notes", path.join("src", "app.ts")],
      ["gone", path.join("..", "hangar", "later")],
      ["loop", "loop"],
      ["round", path.join("loop", "x")],
    ] as const) {
      symlinkSync(to, path.join(root, link));
    }
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const lands = (text: string, at = root) => textLandingReader(at)(text);
  const inBase = (...names: string[]) => names.map((name) => path.join(base, name));
  /** The entry at `at`, not followed; `undefined` where there is none. */
  const entryOf = (at: string) => {
    try {
      return lstatSync(at);
    } catch {
      return undefined;
    }
  };

  test("every link along it is followed, before the `..` after it, and `..` is collapsed too", () => {
    for (const [text, ...places] of [
      ["up/hangar/x", "hangar/x"],
      ["lnk/../hangar/x", "hangar/x", "ws/hangar/x"],
      [`${"src/../".repeat(50)}up//hangar/./x/`, "hangar/x"],
      ["../hangar/x", "hangar/x"],
      ["src/new/a.ts", "ws/src/new/a.ts"],
      ["missing/../up/hangar/x", "hangar/x"],
      [".", "ws"],
      ["src/..", "ws"],
      ["hello world", "ws/hello world"],
    ] as const) {
      expect({ text, places: lands(text) }).toEqual({ text, places: inBase(...places) });
      const absolute = `${root}/${text}`;
      expect({ absolute, places: new Set(lands(absolute)) }).toEqual({
        absolute,
        places: new Set(inBase(...places)),
      });
    }
    expect(lands("/")).toEqual(["/"]);
  });

  test("a link as its last name is a place, and so is where it leads", () => {
    expect(lands("up")).toEqual(inBase("ws/up", ""));
    expect(lands("up/")).toEqual(inBase("ws/up", ""));
    expect(lands("notes")).toEqual(inBase("ws/notes", "ws/src/app.ts"));
    expect(lands("gone")).toEqual(inBase("ws/gone", "hangar/later"));
    // So is each link it leads on to: whatever opens the text goes through it.
    symlinkSync("notes", path.join(root, "again"));
    expect(lands("up/ws/again")).toEqual(inBase("ws/again", "ws/notes", "ws/src/app.ts"));
  });

  test("a loop of links opens nothing", () => {
    expect(lands("loop/x")).toEqual([]);
    expect(lands("round/x")).toEqual([]);
    // The link that loops is an entry still: a tool may replace it.
    expect(lands("loop")).toEqual(inBase("ws/loop"));
  });

  /** What the engine decides of `input`, from a tool that declares no paths, with `kept` in `base`. */
  const decide = (input: unknown, readOnly: boolean, ...kept: string[]) =>
    evaluateWithReason(
      { toolName: "Remote", input, readOnly, destructive: false },
      "auto",
      { ...emptyRuleSet, yaml: [{ type: "alwaysAllow", pattern: "Remote", source: "yaml" }] },
      {
        [readOnly ? "credentialRoots" : "protectedRoots"]: inBase(...kept),
        ...textReadingOptions(root),
      },
    );
  /** Both kinds of call are refused, each for the kept place it names. */
  const refused = (input: unknown, ...kept: string[]): void => {
    for (const [readOnly, says] of [
      [true, "names a credential file"],
      [false, "names a path where"],
    ] as const) {
      const { decision, reason } = decide(input, readOnly, ...kept);
      expect({ input, readOnly, decision }).toEqual({ input, readOnly, decision: "deny" });
      expect(reason).toContain(says);
      expect(reason).toContain("no rule can allow that");
      expect(reason).not.toContain("cannot be told");
    }
  };

  test("a directory that may not be searched ends the walk at what was reached", () => {
    const locked = path.join(base, "hangar", "locked");
    mkdirSync(path.join(locked, "in"), { recursive: true });
    mkdirSync(path.join(base, "shut", "in"), { recursive: true });
    symlinkSync(path.join("..", "hangar", "locked"), path.join(root, "lk"));
    symlinkSync(path.join("..", "hangar"), path.join(root, "h"));
    // Links in the kept directory, and to one of them, that lead behind the other.
    symlinkSync(path.join("..", "shut", "in", "f"), path.join(base, "hangar", "out"));
    symlinkSync(path.join("..", "hangar", "out"), path.join(root, "far"));
    chmodSync(locked, 0o000);
    chmodSync(path.join(base, "shut"), 0o000);
    try {
      for (const platform of [process.platform, "win32"] as const) {
        onPlatform(platform, () => {
          expect(lands("lk/x/y")).toEqual(inBase("hangar/locked/x/y"));
          expect(lands("lk/x/../y")).toEqual(inBase("hangar/locked/y"));
          expect(lands("up/hangar/out")).toEqual(inBase("hangar/out", "shut/in/f"));
          expect(lands("far")).toEqual(inBase("ws/far", "hangar/out", "shut/in/f"));
          expect(lands("up/shut/a")).toEqual(inBase("shut/a"));
          for (const text of ["lk", "lk/x", "lk/x/y", "up/hangar/out", "h/out", "far"]) {
            refused({ text }, "hangar");
          }
          refused("up/hangar/out", "shut/in");
          expect(decide("up/shut/a", false, "hangar").decision).toBe("allow");
        });
      }
    } finally {
      chmodSync(locked, 0o700);
      chmodSync(path.join(base, "shut"), 0o700);
    }
  });

  test("where a link this process may not read leads cannot be told", () => {
    // Only macOS gives a link a mode of its own, and the superuser reads every one.
    if (process.platform !== "darwin" || process.getuid?.() === 0) return;
    symlinkSync(path.join("..", "hangar"), path.join(root, "closed"));
    symlinkSync("closed", path.join(root, "on"));
    lchmodSync(path.join(root, "closed"), 0o000);
    // The system goes through it.
    expect(existsSync(path.join(root, "closed", "x"))).toBe(true);
    for (const platform of ["darwin", "linux", "win32"] as const) {
      onPlatform(platform, () => {
        for (const text of ["closed", "closed/x", "closed/new/y", "on/x", "up/ws/closed/x"]) {
          expect({ platform, text, places: lands(text) }).toEqual({
            platform,
            text,
            places: undefined,
          });
          for (const readOnly of [true, false]) {
            const { decision, reason } = decide({ text }, readOnly, "hangar");
            expect({ text, decision }).toEqual({ text, decision: "deny" });
            expect(reason).toContain("where a path in the call leads cannot be told");
          }
        }
      });
    }
  });

  test("a name that holds a `\\` is one name, and a key further in may be a link's", () => {
    if (process.platform === "win32") return;
    const name = "a\\..\\..\\b";
    writeFileSync(path.join(base, "hangar", name), "b");
    symlinkSync(path.join("..", "hangar"), path.join(root, "h"));
    for (const at of [`h/${name}`, `up/hangar/${name}`, `${base}/hangar/${name}`]) {
      refused({ at }, "hangar");
    }
    refused("up/hangar/zz\\..\\..\\new", "hangar");
    refused({ files: { h: "v" } }, "hangar");
    for (const readOnly of [true, false]) {
      expect(decide({ h: "v" }, readOnly, "hangar").decision).toBe("allow");
    }
  });

  test("a link that leads through a file the credential check knows by name is refused", () => {
    mkdirSync(path.join(root, "pkg"));
    symlinkSync(path.join("..", "..", "vault"), path.join(root, "pkg", ".env"));
    symlinkSync(path.join("pkg", ".env"), path.join(root, "x"));
    for (const text of ["pkg/.env", "x"]) {
      const { decision, reason } = decide(text, true, "hangar");
      expect({ text, decision }).toEqual({ text, decision: "deny" });
      expect(reason).toContain("names a credential file");
    }
  });

  test("a `~`, and any name after it, is read from the home directory", () => {
    const kept = `no-such-${crypto.randomUUID()}.env`;
    for (const start of ["~", "~some-account", "~Some Full Name", "~some-account/.."]) {
      const { decision, reason } = evaluateWithReason(
        {
          toolName: "Remote",
          input: `${start}/${start.endsWith("..") ? `${path.basename(homedir())}/` : ""}${kept}`,
          readOnly: true,
          destructive: false,
        },
        "auto",
        emptyRuleSet,
        { credentialRoots: [path.join(homedir(), kept)], ...textReadingOptions(root) },
      );
      expect({ start, decision }).toEqual({ start, decision: "deny" });
      expect(reason).toContain("names a credential file");
    }
  });

  test("ordinary messages stay as they are written, whatever they hold and however long", () => {
    for (const text of [
      "hello world ".repeat(400),
      "x".repeat(5_000),
      Buffer.from("a message of many bytes ".repeat(500)).toString("base64"),
      JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: i, at: "a/b" }))),
      "é".repeat(300),
      "日本語の文章".repeat(40),
      "日本語の文章".repeat(400),
      "one\0two",
      "src/\0/app.ts",
      `src/${"n".repeat(256)}/x`,
      "/.well-known/acme",
      "/.well-known/../.other/x",
      "a/".repeat(100_000),
    ]) {
      const shown = { text: text.slice(0, 40), length: text.length };
      const written = text.startsWith("/") ? path.resolve(text) : path.join(root, text);
      const whole = written.endsWith("/") ? written.slice(0, -1) : written;
      expect({ ...shown, same: lands(text)?.map((at) => at === whole) }).toEqual({
        ...shown,
        same: [true],
      });
    }
  });

  test("on macOS, where a name right below `/` starts with a dot and is there, what follows it cannot be told", () => {
    expect(lands("/.well-known/acme")).toEqual(["/.well-known/acme"]);
    expect(lands("notes/.vol/x")).toEqual(inBase("ws/src/app.ts/.vol/x"));
    if (process.platform !== "darwin") {
      expect(lands("/.vol/1/2")).toEqual(["/.vol/1/2"]);
      return;
    }
    const dotted = readdirSync("/").filter((name) => name.startsWith("."));
    expect(dotted.length).toBeGreaterThan(0);
    for (const text of ["/.file/id=1.2", "/.VOL/1/2", ...dotted.map((name) => `/${name}/1/2`)]) {
      expect({ text, places: lands(text) }).toEqual({ text, places: undefined });
      expect(lands(`src/../../../${"../".repeat(40)}${text.slice(1)}`)).toBeUndefined();
      for (const input of [text, `file://${text}`]) {
        for (const readOnly of [true, false]) {
          const { decision, reason } = decide({ input }, readOnly, "hangar");
          expect({ input, decision }).toEqual({ input, decision: "deny" });
          expect(reason).toContain("where a path in the call leads cannot be told");
        }
      }
    }
    // With nothing behind it, it is the entry it is.
    expect(lands("/.file")).toEqual(["/.file"]);
    expect(decide("/.well-known/acme", false, "hangar").decision).toBe("allow");
  });

  test("a link the system keeps for a running program leads where it says", () => {
    if (process.platform !== "linux") return;
    const above = path.dirname(realpathSync(process.cwd()));
    expect(lands("/proc/self/cwd/../x")).toContain(path.join(above, "x"));
    expect(lands(`/proc/self/root${base}/hangar/x`)).toContain(path.join(base, "hangar", "x"));
    refused(`/proc/self/root${base}/hangar/x`, "hangar");
  });

  test("a Windows path to a share on another computer is a place as written, and nothing is looked up", () => {
    // Read with this system's names: the first of `base` stands for the other computer, so a
    // link along the path would be followed if anything were looked up.
    onPlatform("win32", () => {
      const share = `/${root}/up/hangar/x`;
      expect(lands(share)).toEqual([path.normalize(share)]);
      expect(lands(`/${root}/lnk/../x`)).toEqual([path.join(root, "x")]);
      // Any other path is followed.
      expect(lands(`${root}/up/hangar/x`)).toEqual(inBase("hangar/x"));
      expect(lands("again/../up")).toEqual(inBase("ws/up", ""));
    });
  });

  test("a share on the computer the workspace itself lies on is walked as any path is", () => {
    // As above, the first name of `base` stands for that computer.
    onPlatform("win32", () => {
      const share = `/${root}`;
      expect(lands(`${share}/up/hangar/x`, share)).toEqual(inBase("hangar/x"));
      const [first] = root.split("/").filter((name) => name !== "");
      expect(lands(`//${first}2/up/x`, share)).toEqual([`/${first}2/up/x`]);
    });
  });

  test("and so is a share on the computer the home directory lies on", () => {
    const share = `/${base}/hangar`;
    const homes = spyOn(os, "homedir").mockReturnValue(share);
    // This system takes one of the two `/` off; Windows keeps the share.
    const { resolve } = path;
    const kept = spyOn(path, "resolve").mockImplementation((...names) =>
      names[0]?.startsWith("//") ? names[0] : resolve(...names),
    );
    try {
      onPlatform("win32", () => {
        expect(lands(`/${root}/up/hangar/x`)).toEqual(inBase("hangar/x"));
      });
    } finally {
      kept.mockRestore();
      homes.mockRestore();
    }
  });

  test("a share that is a whole drive is that drive too, whatever name its computer has", () => {
    onPlatform("win32", () => {
      // Read with this system's names, `C:` is a name in the workspace.
      symlinkSync(base, path.join(root, "C:"));
      expect(lands("//other/C$/hangar/x")).toEqual(["/other/C$/hangar/x", ...inBase("hangar/x")]);
      expect(lands("\\\\other\\C$/hangar/x")).toContain(path.join(base, "hangar", "x"));
      expect(lands("//?/UNC/other/C$/hangar/x")).toContain(path.join(base, "hangar", "x"));
      for (const text of ["//other/C$x/hangar/x", "//other/docs/C$/hangar/x"]) {
        expect(lands(text)).toEqual([path.normalize(text)]);
      }
    });
  });

  test("on Windows a path is compared by the drive it is on, however it is spelled", () => {
    const none = new Set<string | undefined>();
    const from = (text: string, cwd = "C:\\base\\ws", hosts = none) => {
      const spelled = windowsSpelling(text, cwd, hosts);
      return spelled === undefined ? undefined : path.win32.resolve(cwd, spelled);
    };
    for (const [text, place] of [
      ["/Users/me/x", "C:\\Users\\me\\x"],
      ["\\Users\\me\\x", "C:\\Users\\me\\x"],
      ["C:notes\\x", "C:\\base\\ws\\notes\\x"],
      ["c:..\\x", "C:\\base\\x"],
      ["C:", "C:\\base\\ws"],
      ["E:x", "E:\\x"],
      ["\\\\?\\C:\\Users\\x", "C:\\Users\\x"],
      ["\\\\.\\C:\\Users\\x", "C:\\Users\\x"],
      ["\\??\\C:\\Users\\x", "C:\\Users\\x"],
      ["//?/C:/Users/x", "C:\\Users\\x"],
      ["\\\\?\\UNC\\host\\share\\x", "\\\\host\\share\\x"],
      ["\\\\localhost\\C$\\Users\\x", "C:\\Users\\x"],
      ["\\\\?\\UNC\\127.0.0.1\\c$", "c:\\"],
      [`//${hostname()}/C$/Users/x`, "C:\\Users\\x"],
      ["\\\\host\\C$\\x", "\\\\host\\C$\\x"],
      ["\\\\localhost\\share\\x", "\\\\localhost\\share\\x"],
      ["src/x.ts", "C:\\base\\ws\\src\\x.ts"],
      ["D:\\x", "D:\\x"],
      ["\\\\.\\pipe\\x", undefined],
      ["\\\\?\\Volume{0}\\Users\\x", undefined],
    ] as const) {
      expect({ text, place: from(text) }).toEqual({ text, place });
    }
    // The `..` stay: a link in front of one is followed first.
    expect(windowsSpelling("/lnk/../x", "C:\\ws", none)).toBe("C:/lnk/../x");
    expect(windowsSpelling("C:lnk/../x", "C:\\ws", none)).toBe("./lnk/../x");
    // A workspace on a share, whose places are spelled by it.
    const share = "\\\\localhost\\C$\\ws";
    expect(from("/x", share)).toBe("\\\\localhost\\C$\\x");
    const own = new Set<string | undefined>(["localhost"]);
    expect(from("\\\\localhost\\C$\\x", share, own)).toBe("\\\\localhost\\C$\\x");
    // The directory kept for another drive.
    process.env["=E:"] = "E:\\there";
    try {
      expect(from("E:x")).toBe("E:\\there\\x");
    } finally {
      Reflect.deleteProperty(process.env, "=E:");
    }
    onPlatform("win32", () => {
      expect(lands("//?/C:/x")).toEqual(inBase("ws/C:/x"));
      expect(lands("//./pipe/x")).toBeUndefined();
      expect(lands("//./pipe/a\0b")).toBeUndefined();
    });
  });

  test("a second name macOS keeps for a directory is no place of its own", () => {
    if (process.platform !== "darwin") return;
    expect(lands("/System/Volumes/Data/Users/no-such-user")).toEqual(["/Users/no-such-user"]);
  });

  test("below the longest path the system takes, an entry that is there cannot be told", () => {
    // `deep` is a directory with room for a name of one letter and no more.
    linkToDirectoryOfLength(root, "deep", PATH_MAX - 3);
    const deep = realpathSync(path.join(root, "deep"));
    writeFileSync(path.join(root, "deep", "a"), "a");
    writeFileSync(path.join(root, "deep", "bc"), "bc");
    expect(Buffer.byteLength(path.join(deep, "bc"))).toBe(PATH_MAX);
    expect(lands("deep/a")).toEqual([`${deep}/a`]);
    expect(lands("deep/bc")).toBeUndefined();
    expect(lands("deep/BC/x")).toBeUndefined();
    // One that is not there is where it is written, and so is a message of a tool that runs there.
    expect(lands("deep/de")).toEqual([`${deep}/de`]);
    expect(lands("deep/def/x")).toEqual([`${deep}/def/x`]);
    for (const text of ["日本語の文章".repeat(40), "é".repeat(300), "hello world"]) {
      expect(lands(text, path.join(root, "deep"))).toEqual([`${deep}/${text}`]);
    }
    linkToDirectoryOfLength(root, "past", PATH_MAX + 5);
    writeFileSync(path.join(root, "past", "a"), "a");
    expect(lands("past/a")).toBeUndefined();
    expect(lands("past/none")).toBeUndefined();
  });

  test("a workspace opened through a link is read from where it is named and from where it lies", () => {
    mkdirSync(path.join(base, "far"));
    const opened = path.join(base, "far", "opened");
    symlinkSync(root, opened);
    expect(new Set(lands("../hangar/x", opened))).toEqual(
      new Set(inBase("hangar/x", "far/hangar/x")),
    );
    // With its `..` collapsed, from both of them too.
    expect(new Set(lands("src/../../hangar/x", opened))).toEqual(
      new Set(inBase("hangar/x", "far/hangar/x")),
    );
    expect(lands("lnk/../../hangar/x", opened)).toContain(inBase("hangar/x")[0] as string);
    expect(lands("src/app.ts", opened)).toEqual(inBase("ws/src/app.ts"));
    expect(lands(`${opened}/up/hangar/x`, opened)).toEqual(inBase("hangar/x"));
  });

  test("each path is looked up once in a call, and nothing below a name that is not there", () => {
    const asked: string[] = [];
    const read = textLandingReader(root, (at) => {
      asked.push(at);
      return entryOf(at);
    });
    read("up/hangar/x");
    const first = [...asked];
    expect(new Set(first).size).toBe(first.length);
    read("up/hangar/x");
    read(`${root}/../ws/up/hangar/x`);
    read("src");
    const known = asked.length;
    // The one that is not there, and nothing of what is written below it.
    read(`none/${"a/".repeat(50_000)}`);
    expect(asked.slice(known)).toEqual([path.join(root, "none")]);
    read("none/other");
    read("src/../none");
    expect(asked.slice(known)).toEqual([path.join(root, "none")]);
    // A name no volume holds is not asked for at all.
    for (const name of ["n".repeat(256), "日本".repeat(3_000), "a\0b"]) read(`${name}/x`);
    expect(asked.slice(known)).toEqual([path.join(root, "none")]);
    expect(new Set(asked).size).toBe(asked.length);
  });

  test("a call asks for so many names, and where the texts after them land cannot be told", () => {
    let names = 0;
    const read = textLandingReader(root, (at) => {
      names += at.split("/").length - 1;
      return entryOf(at);
    });
    const each = path.join(root, "w").split("/").length - 1;
    const most = Math.floor(MOST_NAMES_OF_TEXTS / each);
    const texts = Array.from({ length: most + 10 }, (_, i) => `w${i}`);
    expect(texts.filter((text) => read(text) === undefined)).toEqual(texts.slice(most));
    expect(names).toBe(most * each);
    // What has been looked up is known, and a reader of another call starts anew.
    expect(read("w0/x")).toEqual([path.join(root, "w0", "x")]);
    expect(read("other")).toBeUndefined();
    expect(names).toBe(most * each);
    expect(lands("other")).toEqual(inBase("ws/other"));
    // Slow by construction: as many paths as one call may look up.
  }, 20_000);

  test("a call past what it may look up is refused with what to send in its place", () => {
    const words = Array.from({ length: MOST_NAMES_OF_TEXTS / 2 }, (_, i) => `w${i}`);
    const reading = {
      ...textReadingOptions(root),
      textLanding: textLandingReader(root, () => undefined),
    };
    const { decision, reason } = evaluateWithReason(
      { toolName: "Remote", input: { words }, readOnly: false, destructive: false },
      "auto",
      emptyRuleSet,
      { protectedRoots: inBase("hangar"), ...reading },
    );
    expect(decision).toBe("deny");
    expect(reason).toContain("where a path in the call leads cannot be told");
    expect(reason).toEndWith("or send the input in smaller parts");
    // Slow by construction: more paths than one call may look up.
  }, 20_000);

  test("wherever the system opens a text, the place it opened is among the answers", () => {
    const seed = Math.floor(Math.random() * 2 ** 31);
    let state = seed;
    const random = (below: number): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % below;
    };
    const oneOf = <T>(list: readonly T[]): T => list[random(list.length)] as T;
    const entry = (at: string) => {
      const { dev, ino } = statSync(at);
      return `${dev}:${ino}`;
    };
    let opened = 0;
    for (let round = 0; round < 40; round++) {
      const tree = path.join(base, `tree${round}`);
      const ws = path.join(tree, "a", "ws");
      mkdirSync(ws, { recursive: true });
      const NAMES = ["a", "b", "c", "ws", "l", "m"];
      const text = (): string => {
        const written = Array.from({ length: 1 + random(6) }, () => oneOf([...NAMES, "..", "."]));
        const relative = written.join(oneOf(["/", "/", "//"])) + oneOf(["", "", "/"]);
        return oneOf(["", "", `${tree}/`, `${ws}/`]) + relative;
      };
      const dirs = [tree, path.join(tree, "a"), ws];
      for (let i = 0; i < 24; i++) {
        const at = path.join(oneOf(dirs), oneOf(NAMES));
        if (entryOf(at) !== undefined) continue;
        const kind = random(3);
        if (kind === 0) {
          mkdirSync(at);
          dirs.push(at);
        } else if (kind === 1) writeFileSync(at, "");
        else symlinkSync(text(), at);
      }
      const read = textLandingReader(ws);
      for (let i = 0; i < 60; i++) {
        const written = text();
        const places = read(written);
        // By the text as the system is handed it, and by one a tool collapsed first.
        for (const at of [
          written.startsWith("/") ? written : `${ws}/${written}`,
          path.resolve(ws, written),
        ]) {
          let there: string;
          try {
            there = entry(at);
          } catch {
            continue;
          }
          opened++;
          const found = (places ?? []).some((place) => {
            const own = entryOf(place);
            return own !== undefined && !own.isSymbolicLink() && `${own.dev}:${own.ino}` === there;
          });
          expect({ seed, round, written, at, places, found }).toEqual({
            seed,
            round,
            written,
            at,
            places,
            found: true,
          });
        }
      }
    }
    expect({ seed, enough: opened > 200 }).toEqual({ seed, enough: true });
    // Slow by construction: forty directory trees.
  }, 20_000);

  test("what the engine places a text by: the workspace, the home directory, and a reader of its own", () => {
    const opened = path.join(base, "opened");
    symlinkSync(root, opened);
    const reading = textReadingOptions(opened);
    expect(reading.workspaceRoots).toEqual([opened, root]);
    expect(reading.homeRoots).toEqual(homeRootSpellings());
    // A link that leads elsewhere since is read again by the next evaluation.
    expect(reading.textLanding("up/x")).toEqual(inBase("x"));
    unlinkSync(path.join(root, "up"));
    symlinkSync(path.join("..", "inner"), path.join(root, "up"));
    expect(reading.textLanding("up/x")).toEqual(inBase("x"));
    expect(textReadingOptions(opened).textLanding("up/x")).toEqual(inBase("inner/x"));
  });

  test("the home directory by its absolute spellings, and by none where the system names no such one", () => {
    const home = path.join(base, "home");
    symlinkSync(path.join(base, "inner"), home);
    expect(homeRootSpellings(() => home)).toEqual([home, path.join(base, "inner")]);
    expect(homeRootSpellings(() => root)).toEqual([root]);
    for (const at of ["", "me", "./me"]) expect(homeRootSpellings(() => at)).toEqual([]);
    expect(
      homeRootSpellings(() => {
        throw new Error("no home directory");
      }),
    ).toEqual([]);
    expect(homeRootSpellings()[0]).toBe(path.resolve(homedir()));
  });
});
