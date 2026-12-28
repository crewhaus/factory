/**
 * Where a harness's session root is, given the variables its environment files
 * set: the default, an override inside the harness, and every way an override can
 * escape it, which is ignored. A root, the default or an override, is contained
 * only when it lies inside the harness once every link is followed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  SESSION_DIR_ENV,
  containedSessionRoot,
  harnessSessionPlaces,
  harnessSessionRoots,
  resolveHarnessSessionRoot,
} from "./index";
import { removeTempRoots, tempRoot } from "./test-helpers";

afterAll(removeTempRoots);

/** A harness `<base>/a` with a sibling `<base>/ab` whose name it is a prefix of. */
function harness(): { readonly base: string; readonly dir: string; readonly sibling: string } {
  const base = realpathSync(tempRoot("crewhaus-session-root-"));
  const dir = join(base, "a");
  const sibling = join(base, "ab");
  mkdirSync(dir);
  mkdirSync(sibling);
  return { base, dir, sibling };
}

describe("resolveHarnessSessionRoot", () => {
  test("no override, or a blank one, is the default", () => {
    const { dir } = harness();
    const fallback = {
      root: join(dir, ".crewhaus", "sessions"),
      overrideActive: false,
      contained: true,
    };
    expect(resolveHarnessSessionRoot(dir, {})).toEqual({ ...fallback, overrideIgnored: false });
    expect(resolveHarnessSessionRoot(dir, { [SESSION_DIR_ENV]: "   " })).toEqual({
      ...fallback,
      overrideIgnored: false,
    });
  });

  test("an override inside the harness is honoured, trimmed, relative to the harness", () => {
    const { dir } = harness();
    mkdirSync(join(dir, "state"));
    expect(resolveHarnessSessionRoot(dir, { [SESSION_DIR_ENV]: " state " })).toEqual({
      root: join(dir, "state"),
      overrideActive: true,
      overrideIgnored: false,
      contained: true,
    });
    expect(resolveHarnessSessionRoot(dir, { [SESSION_DIR_ENV]: join(dir, "state") }).root).toBe(
      join(dir, "state"),
    );
  });

  test("an override whose directory does not exist yet, inside the harness, is honoured", () => {
    const { dir } = harness();
    expect(resolveHarnessSessionRoot(dir, { [SESSION_DIR_ENV]: "later/sessions" })).toEqual({
      root: join(dir, "later", "sessions"),
      overrideActive: true,
      overrideIgnored: false,
      contained: true,
    });
  });

  test("an override that escapes is ignored: .., absolute, and a sibling that shares a prefix", () => {
    const { base, dir, sibling } = harness();
    const ignored = {
      root: join(dir, ".crewhaus", "sessions"),
      overrideActive: false,
      overrideIgnored: true,
      contained: true,
    };
    for (const override of ["..", "../ab", join(base, "elsewhere"), sibling, join(sibling, "x")]) {
      expect({
        override,
        got: resolveHarnessSessionRoot(dir, { [SESSION_DIR_ENV]: override }),
      }).toEqual({ override, got: ignored });
    }
  });

  test("a link inside the harness that points out of it is ignored", () => {
    const { dir, sibling } = harness();
    symlinkSync(sibling, join(dir, "out"));
    expect(resolveHarnessSessionRoot(dir, { [SESSION_DIR_ENV]: "out" }).overrideIgnored).toBe(true);
    expect(
      resolveHarnessSessionRoot(dir, { [SESSION_DIR_ENV]: "out/sessions" }).overrideIgnored,
    ).toBe(true);
  });

  test("a harness directory that cannot be read ignores any override", () => {
    const { base } = harness();
    const gone = join(base, "gone");
    expect(resolveHarnessSessionRoot(gone, { [SESSION_DIR_ENV]: "state" })).toEqual({
      root: join(gone, ".crewhaus", "sessions"),
      overrideActive: false,
      overrideIgnored: true,
      contained: false,
    });
  });

  test.skipIf(process.platform === "win32")(
    "a default sessions folder linked outside the harness is not contained",
    () => {
      const { dir, sibling } = harness();
      mkdirSync(join(dir, ".crewhaus"));
      mkdirSync(join(sibling, "sessions"));
      symlinkSync(join(sibling, "sessions"), join(dir, ".crewhaus", "sessions"));
      expect(resolveHarnessSessionRoot(dir, {})).toEqual({
        root: join(dir, ".crewhaus", "sessions"),
        overrideActive: false,
        overrideIgnored: false,
        contained: false,
      });
      expect(containedSessionRoot(dir, {})).toBeUndefined();
    },
  );

  test.skipIf(process.platform === "win32")(
    "a default sessions folder linked to another place inside the harness is contained",
    () => {
      const { dir } = harness();
      mkdirSync(join(dir, ".crewhaus"));
      mkdirSync(join(dir, "state"));
      symlinkSync(join("..", "state"), join(dir, ".crewhaus", "sessions"));
      expect(resolveHarnessSessionRoot(dir, {}).contained).toBe(true);
      expect(containedSessionRoot(dir, {})).toBe(join(dir, ".crewhaus", "sessions"));
    },
  );

  test.skipIf(process.platform === "win32")(
    "a dangling link at the default sessions folder is not contained",
    () => {
      const { dir, sibling } = harness();
      mkdirSync(join(dir, ".crewhaus"));
      symlinkSync(join(sibling, "not-yet"), join(dir, ".crewhaus", "sessions"));
      expect(resolveHarnessSessionRoot(dir, {}).contained).toBe(false);
      expect(containedSessionRoot(dir, {})).toBeUndefined();
    },
  );

  test.skipIf(process.platform === "win32")(
    "a dangling link at a parent of the default sessions folder is not contained",
    () => {
      const { dir, sibling } = harness();
      symlinkSync(join(sibling, "not-yet"), join(dir, ".crewhaus"));
      expect(resolveHarnessSessionRoot(dir, {}).contained).toBe(false);
    },
  );

  test("a fresh harness with no .crewhaus folder yet has a contained default", () => {
    const { dir } = harness();
    expect(resolveHarnessSessionRoot(dir, {}).contained).toBe(true);
    expect(containedSessionRoot(dir, {})).toBe(join(dir, ".crewhaus", "sessions"));
  });

  test.skipIf(process.platform === "win32")(
    "an escaping override over an escaping default is ignored and not contained",
    () => {
      const { dir, sibling } = harness();
      mkdirSync(join(dir, ".crewhaus"));
      mkdirSync(join(sibling, "sessions"));
      symlinkSync(join(sibling, "sessions"), join(dir, ".crewhaus", "sessions"));
      expect(resolveHarnessSessionRoot(dir, { [SESSION_DIR_ENV]: "../ab" })).toEqual({
        root: join(dir, ".crewhaus", "sessions"),
        overrideActive: false,
        overrideIgnored: true,
        contained: false,
      });
      expect(containedSessionRoot(dir, { [SESSION_DIR_ENV]: "../ab" })).toBeUndefined();
    },
  );

  test("a contained override is answered by containedSessionRoot", () => {
    const { dir } = harness();
    mkdirSync(join(dir, "state"));
    expect(containedSessionRoot(dir, { [SESSION_DIR_ENV]: "state" })).toBe(join(dir, "state"));
  });
});

describe("a session root inside another harness nested in this one", () => {
  /** A harness `p` holding a nested harness `p/b`, each with its own `.crewhaus` folder. */
  function nested(): { readonly p: string; readonly bSessions: string } {
    const { dir: p } = harness();
    mkdirSync(join(p, ".crewhaus"));
    const bSessions = join(p, "b", ".crewhaus", "sessions");
    mkdirSync(bSessions, { recursive: true });
    return { p, bSessions };
  }

  test.skipIf(process.platform === "win32")(
    "a sessions link into the nested harness's sessions is not contained",
    () => {
      const { p, bSessions } = nested();
      symlinkSync(bSessions, join(p, ".crewhaus", "sessions"));
      expect(resolveHarnessSessionRoot(p, {}).contained).toBe(false);
      expect(containedSessionRoot(p, {})).toBeUndefined();
    },
  );

  test("an override into the nested harness's sessions is ignored, and its sessions are never the root", () => {
    const { p, bSessions } = nested();
    for (const override of ["b/.crewhaus/sessions", bSessions, "b"]) {
      const answer = resolveHarnessSessionRoot(p, { [SESSION_DIR_ENV]: override });
      expect(`${override}: ${answer.overrideIgnored}`).toBe(`${override}: true`);
      expect(answer.root).toBe(join(p, ".crewhaus", "sessions"));
      expect(containedSessionRoot(p, { [SESSION_DIR_ENV]: override })).toBe(
        join(p, ".crewhaus", "sessions"),
      );
    }
  });

  test.skipIf(process.platform === "win32")(
    "a sessions link elsewhere inside the harness is contained",
    () => {
      const { p } = nested();
      mkdirSync(join(p, ".crewhaus", "state"));
      symlinkSync("../.crewhaus/state", join(p, ".crewhaus", "sessions"));
      // A relative link resolves against its own folder: `../.crewhaus/state` from
      // `.crewhaus` is `p/.crewhaus/state`.
      expect(resolveHarnessSessionRoot(p, {}).contained).toBe(true);
      expect(containedSessionRoot(p, {})).toBe(join(p, ".crewhaus", "sessions"));
    },
  );
});

describe("harnessSessionRoots: every folder that holds a harness's session logs", () => {
  const MOVED = { [SESSION_DIR_ENV]: "state/sessions" };
  const usualOf = (dir: string) => join(dir, ".crewhaus", "sessions");
  const movedOf = (dir: string) => join(dir, "state", "sessions");
  const make = (path: string) => mkdirSync(path, { recursive: true });

  test("the one its environment files name and the usual one, each where something is", () => {
    const { dir } = harness();
    expect(harnessSessionRoots(dir, {})).toEqual([]);
    expect(harnessSessionRoots(dir, MOVED)).toEqual([]);
    make(usualOf(dir));
    expect(harnessSessionRoots(dir, {})).toEqual([usualOf(dir)]);
    expect(harnessSessionRoots(dir, MOVED)).toEqual([usualOf(dir)]);
    make(movedOf(dir));
    expect(harnessSessionRoots(dir, {})).toEqual([usualOf(dir)]);
    expect(harnessSessionRoots(dir, MOVED)).toEqual([movedOf(dir), usualOf(dir)]);
    // Whatever is there, these are the places.
    expect(harnessSessionPlaces(dir, MOVED)).toEqual([movedOf(dir), usualOf(dir)]);
    expect(harnessSessionPlaces(dir, {})).toEqual([usualOf(dir)]);
    // Two names of one folder are one.
    expect(
      harnessSessionRoots(dir, { [SESSION_DIR_ENV]: ".crewhaus/../.crewhaus/sessions/" }),
    ).toEqual([usualOf(dir)]);
    rmSync(movedOf(dir), { recursive: true });
    symlinkSync(usualOf(dir), movedOf(dir), "junction");
    expect(harnessSessionRoots(dir, MOVED)).toEqual([movedOf(dir)]);
  });

  test("one that is there and leads out, or is no folder, leaves the whole unsaid", () => {
    for (const at of [usualOf, movedOf]) {
      const { dir, sibling } = harness();
      make(usualOf(dir));
      make(movedOf(dir));
      expect(harnessSessionRoots(dir, MOVED)).toHaveLength(2);
      rmSync(at(dir), { recursive: true });
      expect(harnessSessionRoots(dir, MOVED)).toHaveLength(1);
      writeFileSync(at(dir), "");
      expect(harnessSessionRoots(dir, MOVED)).toBeUndefined();
      rmSync(at(dir));
      symlinkSync(sibling, at(dir), "junction");
      expect(harnessSessionRoots(dir, MOVED)).toBeUndefined();
      // Where it led is gone; what was written there is not known.
      renameSync(sibling, `${sibling}-away`);
      expect(harnessSessionRoots(dir, MOVED)).toBeUndefined();
    }
  });

  test("so does a folder named outside the harness, whether or not it is there", () => {
    const { dir, sibling } = harness();
    make(usualOf(dir));
    for (const override of [sibling, join(sibling, "nothing-here")]) {
      expect(harnessSessionRoots(dir, { [SESSION_DIR_ENV]: override })).toBeUndefined();
    }
  });

  test("and another harness's folder nested in this one", () => {
    const { dir } = harness();
    make(join(dir, "inner", ".crewhaus", "sessions"));
    const vars = { [SESSION_DIR_ENV]: "inner/.crewhaus/sessions" };
    expect(harnessSessionRoots(dir, vars)).toBeUndefined();
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "and one that can't be opened, or whose folder can't be",
    () => {
      for (const [closed, mode] of [
        [usualOf, 0o000],
        [usualOf, 0o600],
        [movedOf, 0o300],
        [(dir: string) => join(dir, ".crewhaus"), 0o000],
        [(dir: string) => join(dir, ".crewhaus"), 0o600],
        [(dir: string) => join(dir, "state"), 0o000],
      ] as const) {
        const { dir } = harness();
        make(usualOf(dir));
        make(movedOf(dir));
        chmodSync(closed(dir), mode);
        try {
          expect(harnessSessionRoots(dir, MOVED)).toBeUndefined();
        } finally {
          chmodSync(closed(dir), 0o700);
        }
        expect(harnessSessionRoots(dir, MOVED)).toHaveLength(2);
      }
    },
  );
});
