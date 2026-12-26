/**
 * Every tool that takes a path asks one walk where the path lands:
 * `@crewhaus/tool-safety/fs`, which reads it as the system does, a name at a
 * time, each link followed where it sits.
 *
 * Three things are held here. Each module that exports a `resolveSafe`
 * answers one table of paths alike (the modules are found, never listed, so a
 * new tool package is in the table the day it is written). The table agrees
 * with the system wherever the system can be asked. And no source but the walk's
 * own and the permission check's looks for a path's place by stepping up to its
 * parent until a name exists, in a loop or by calling itself. What the guard
 * takes for such a step is listed at `PARENT` and `isStep`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import ts from "typescript";
import { PATH_MAX } from "../packages/tool-safety/src/fs";
import { _setPathOpsForTest } from "../packages/tool-safety/src/fs/resolve";
import { isTestOnly } from "./test-only";

const ROOT = path.dirname(import.meta.dir);
const POSIX = path.sep === "/";

/** Every shipped source under packages/ and apps/, ROOT-relative, slash-separated. */
function sources(): Array<{ readonly file: string; readonly text: string }> {
  const found: Array<{ file: string; text: string }> = [];
  const visit = (dir: string, pkg: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full, pkg);
      else if (/\.tsx?$/.test(entry.name) && !isTestOnly(path.relative(pkg, full))) {
        const file = path.relative(ROOT, full).split(path.sep).join("/");
        found.push({ file, text: readFileSync(full, "utf-8") });
      }
    }
  };
  for (const top of ["packages", "apps"]) {
    for (const name of readdirSync(path.join(ROOT, top)).sort()) {
      const src = path.join(ROOT, top, name, "src");
      if (statSync(src, { throwIfNoEntry: false })?.isDirectory()) {
        visit(src, path.join(ROOT, top, name));
      }
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// one table of paths, every package
// ---------------------------------------------------------------------------

/** Where a path lands below the workspace, or what its refusal says. */
type Answer = { readonly lands: string } | { readonly refused: "outside" | "no answer" };

type Row = {
  readonly what: string;
  readonly given: string;
  readonly want: Answer;
  /** The answer of a resolver in {@link KEEPS_SPELLING}, where it is another. */
  readonly written?: Answer;
};

/**
 * Resolvers that answer with a name as it was asked for, where the others spell
 * what is there as the disk does: these packages rename and restore entries, and
 * the letter case asked for is the one wanted.
 */
const KEEPS_SPELLING = /^packages\/tool-(?:fsx|hostfs)\//;

/** A link at `name` in `dir` with text no string holds: the one byte 0xFF, then `rest`. */
function linkOfBytes(dir: string, name: string, rest = ""): void {
  const made = Bun.spawnSync(["sh", "-c", `ln -s "$(printf '\\377')$2" "$1"`, "sh", name, rest], {
    cwd: dir,
  });
  expect(made.exitCode).toBe(0);
}

describe.skipIf(!POSIX)("every resolveSafe says where a path lands, and says it alike", () => {
  let base: string;
  let ws: string;
  let rows: Row[];
  /** False for root, who may search every directory. */
  let closed: boolean;
  let foldsCase: boolean;

  beforeAll(() => {
    base = realpathSync(mkdtempSync(path.join(tmpdir(), "one-walk-")));
    ws = path.join(base, "ws");
    const at = (...names: string[]) => path.join(ws, ...names);
    mkdirSync(at("dir", "sub"), { recursive: true });
    mkdirSync(at("far", "deep"), { recursive: true });
    mkdirSync(path.join(base, "beside"));
    writeFileSync(path.join(base, "beside", "notes.txt"), "beside\n");
    writeFileSync(at("in.txt"), "in\n");
    writeFileSync(at("dir", "in.txt"), "dir/in\n");
    symlinkSync(path.join(base, "beside"), at("out"));
    symlinkSync(path.join("..", "beside", "new.txt"), at("new-out"));
    symlinkSync(path.join("dir", "not-yet.txt"), at("new-in"));
    // Leads to nothing yet, with a `..` behind another link: `dir/t` is
    // `far/deep`, so the file the system makes through it is `far/made.txt`.
    symlinkSync(path.join("..", "far", "deep"), at("dir", "t"));
    symlinkSync("dir/t/../made.txt", at("made"));
    symlinkSync("loop", at("loop"));
    // The same three things no walk gets past, behind the link that leads out.
    symlinkSync("loop", path.join(base, "beside", "loop"));
    mkdirSync(path.join(base, "beside", "locked"));
    writeFileSync(path.join(base, "beside", "locked", "x.txt"), "x");
    chmodSync(path.join(base, "beside", "locked"), 0o000);
    // A link whose text is not UTF-8, and one that goes through it.
    linkOfBytes(ws, "bytes");
    symlinkSync(path.join("bytes", "x"), at("by-bytes"));
    foldsCase = existsSync(at("IN.TXT"));
    if (foldsCase) symlinkSync(path.join(ws.toUpperCase(), "in.txt"), at("respelled"));
    if (process.platform === "darwin") {
      const { dev, ino } = statSync(ws, { bigint: true });
      symlinkSync(`/.vol/${dev}/${ino}/out`, at("by-number"));
    }
    writeFileSync(at("a\\b"), "one name\n");
    writeFileSync(at("dir", "c\\d"), "one name\n");
    mkdirSync(at("a"));
    writeFileSync(at("a", "b"), "two names\n");
    mkdirSync(at("locked"));
    writeFileSync(at("locked", "x.txt"), "x");
    chmodSync(at("locked"), 0o000);
    closed = false;
    try {
      lstatSync(at("locked", "x.txt"));
    } catch {
      closed = true;
    }

    // A link to the directory it is in, under a long name, written many times over.
    const long = "L".repeat(250);
    symlinkSync(".", at(long));
    const many = `${long}/`.repeat(Math.ceil(PATH_MAX / (long.length + 1)));
    // The same with a last link that brings the written path to PATH_MAX bytes.
    const few = `${long}/`.repeat(Math.floor((PATH_MAX - ws.length - 20) / (long.length + 1)) - 1);
    // As many names as it takes for none to pass 250 bytes, however long the temp folder is.
    const spare = PATH_MAX - ws.length - 1 - few.length - "/in.txt".length;
    const count = Math.ceil((spare + 1) / 251);
    const letters = spare - (count - 1);
    const fill = Array.from({ length: count }, (_, i) =>
      "M".repeat(Math.floor((letters + i) / count)),
    );
    for (const name of new Set(fill)) {
      expect(name.length).toBeLessThanOrEqual(250);
      symlinkSync(".", at(name));
    }
    const exact = `${few}${fill.join("/")}/in.txt`;
    expect(Buffer.byteLength(path.join(ws, exact))).toBe(PATH_MAX);

    // A place whose own path has so many bytes: real directories, then a name.
    let deep = "deep";
    while (PATH_MAX - path.join(ws, deep).length > 240) deep += `/${"d".repeat(200)}`;
    mkdirSync(at(deep), { recursive: true });
    const placeOf = (bytes: number) =>
      `${deep}/${"n".repeat(bytes - path.join(ws, deep).length - 1)}`;

    const lands = (rel: string): Answer => ({ lands: rel });
    const outside: Answer = { refused: "outside" };
    const noAnswer: Answer = { refused: "no answer" };
    rows = [
      { what: "the workspace itself", given: ".", want: lands("") },
      { what: "a file", given: "in.txt", want: lands("in.txt") },
      { what: "a file by its absolute path", given: at("in.txt"), want: lands("in.txt") },
      { what: "a new file", given: "none/new/x.txt", want: lands("none/new/x.txt") },
      { what: "a new name that starts with dots", given: "..x/y", want: lands("..x/y") },
      { what: "a name below a file", given: "in.txt/x", want: lands("in.txt/x") },
      { what: "a link to a directory", given: "dir/t/x", want: lands("far/deep/x") },
      { what: "a `..` in the path", given: "dir/t/../in.txt", want: lands("dir/in.txt") },
      { what: "a link to nothing yet", given: "new-in", want: lands("dir/not-yet.txt") },
      { what: "a link's `..` behind another link", given: "made", want: lands("far/made.txt") },
      { what: "a backslash in a name", given: "a\\b", want: lands("a\\b") },
      { what: "a path of many links", given: `${many}in.txt`, want: lands("in.txt") },
      { what: "a new file at its end", given: `${many}dir/new`, want: lands("dir/new") },
      { what: "a link at its end", given: `${many}new-in`, want: lands("dir/not-yet.txt") },
      { what: "another link at its end", given: `${many}out/notes.txt`, want: outside },
      { what: "a new file behind that link", given: `${many}out/new.txt`, want: outside },
      { what: "a loop at its end", given: `${many}loop/x`, want: noAnswer },
      { what: "a written path of PATH_MAX bytes", given: exact, want: lands("in.txt") },
      {
        what: "a place one byte shorter than PATH_MAX",
        given: placeOf(PATH_MAX - 1),
        want: lands(placeOf(PATH_MAX - 1)),
      },
      { what: "a place of PATH_MAX bytes", given: placeOf(PATH_MAX), want: noAnswer },
      { what: "a name no disk holds", given: `dir/${"n".repeat(300)}`, want: noAnswer },
      { what: "a parent", given: "..", want: outside },
      { what: "a neighbour by its absolute path", given: `${ws}-2/x`, want: outside },
      { what: "a link to a neighbour", given: "out", want: outside },
      { what: "a file behind it", given: "out/notes.txt", want: outside },
      { what: "a new file behind it", given: "out/new.txt", want: outside },
      { what: "a link to nothing yet, beside", given: "new-out", want: outside },
      { what: "a loop of links", given: "loop", want: noAnswer },
      { what: "a name behind it", given: "loop/x", want: noAnswer },
      { what: "a loop beyond a link out", given: "out/loop/x", want: outside },
      { what: "a closed directory beyond it", given: "out/locked/x.txt", want: outside },
      { what: "a name no disk holds beyond it", given: `out/${"n".repeat(300)}`, want: outside },
      { what: "a link whose text is not UTF-8", given: "bytes", want: noAnswer },
      { what: "a name behind it", given: "bytes/x", want: noAnswer },
      { what: "a link that goes through it", given: "by-bytes", want: noAnswer },
      ...(foldsCase
        ? [
            {
              what: "a link that respells the workspace",
              given: "respelled",
              want: lands("in.txt"),
            },
            {
              what: "another letter case",
              given: "DIR/IN.txt",
              want: lands("dir/in.txt"),
              written: lands("DIR/IN.txt"),
            },
            {
              what: "a new name in a folder in another letter case",
              given: "DIR/New.txt",
              want: lands("dir/New.txt"),
              written: lands("DIR/New.txt"),
            },
            {
              what: "a backslash in a name, in such a folder",
              given: "DIR/c\\d",
              want: lands("dir/c\\d"),
              written: lands("DIR/c\\d"),
            },
          ]
        : []),
      ...(process.platform === "darwin"
        ? [
            {
              what: "a link through the system's own name for a directory",
              given: "by-number/notes.txt",
              want: outside,
            },
          ]
        : []),
      ...(closed
        ? [{ what: "a directory not to be searched", given: "locked/x.txt", want: noAnswer }]
        : []),
    ];
  });

  afterAll(() => {
    chmodSync(path.join(ws, "locked"), 0o755);
    chmodSync(path.join(base, "beside", "locked"), 0o755);
    rmSync(base, { recursive: true, force: true });
  });

  /** What a refusal says, in any package's words. */
  function refusal(message: string): Answer {
    if (/cannot be looked up/.test(message)) return { refused: "no answer" };
    if (/escapes the workspace root|(?:leads|resolves) outside the workspace root/.test(message)) {
      return { refused: "outside" };
    }
    throw new Error(`a refusal that says neither: ${message.slice(-200)}`);
  }

  /** A resolver's answer: a place (a string, or `real` or `path` of an object), or a refusal. */
  function answerOf(
    resolve: (tool: string, given: string, root: string) => unknown,
    given: string,
  ) {
    let out: unknown;
    try {
      out = resolve("Probe", given, ws);
    } catch (err) {
      expect((err as Error).name).toBe("ToolPermissionError");
      return refusal((err as Error).message);
    }
    const got = out as { ok?: boolean; message?: string; real?: string; path?: string };
    if (got.ok === false) return refusal(String(got.message));
    const real = typeof out === "string" ? out : (got.real ?? got.path ?? "");
    expect(path.isAbsolute(real)).toBe(true);
    return { lands: path.relative(ws, real) };
  }

  test("each package's, found by its export", async () => {
    const files = sources()
      .filter(({ text }) =>
        /^export (?:async )?(?:function|const) resolveSafe\b|^export \{[^}]*\bresolveSafe\b/m.test(
          text,
        ),
      )
      .map(({ file }) => file);
    // 39 packages with a paths.ts, and tool-proc's safe-path.ts.
    expect(files.length).toBeGreaterThanOrEqual(40);
    const wrong: unknown[] = [];
    for (const file of files) {
      const mod = (await import(path.join(ROOT, file))) as {
        resolveSafe: (tool: string, given: string, root: string) => unknown;
      };
      for (const { what, given, written, ...row } of rows) {
        const want = KEEPS_SPELLING.test(file) ? (written ?? row.want) : row.want;
        const got = answerOf(mod.resolveSafe, given);
        if (!Bun.deepEquals(got, want)) wrong.push({ file, what, want, got });
      }
    }
    expect(wrong).toEqual([]);
  }, 60_000);

  test("tool-git's, whose answer is a sentence", async () => {
    const { resolveInsideRoot } = await import("../packages/tool-git/src/git-run");
    const answers = rows.map(({ what, given }) => ({
      what,
      got: answerOf((tool, rel, root) => {
        const out = resolveInsideRoot(tool, rel, root);
        return out.ok ? out.value : out;
      }, given),
    }));
    expect(answers).toEqual(rows.map(({ what, want }) => ({ what, got: want })));
  });

  test("the table agrees with the system", () => {
    const statOf = (at: string) => {
      try {
        return statSync(at);
      } catch {
        return undefined;
      }
    };
    let asked = 0;
    for (const { what, given, want } of rows) {
      if (!("lands" in want)) continue;
      const place = path.join(ws, want.lands);
      const written = path.isAbsolute(given) ? given : `${ws}/${given}`;
      // What the system opens by the path as written is the file at the place.
      // A `..` in the written path is folded first, as every tool folds it.
      const opened = path.resolve(written);
      if (Buffer.byteLength(opened) >= PATH_MAX) continue;
      const there = statOf(opened);
      if (there !== undefined) {
        const { dev, ino } = statSync(place);
        expect({ what, dev: there.dev, ino: there.ino }).toEqual({ what, dev, ino });
        asked++;
      } else if (statOf(path.dirname(place))?.isDirectory() === true) {
        // A new file made by the path as written appears at the place.
        closeSync(openSync(opened, "w"));
        expect({ what, made: lstatSync(place).isFile() }).toEqual({ what, made: true });
        rmSync(place);
        asked++;
      }
    }
    expect(asked).toBeGreaterThanOrEqual(8);
  });
});

// ---------------------------------------------------------------------------
// one real tool of each kind
// ---------------------------------------------------------------------------

describe.skipIf(!POSIX)("a tool acts on the place its path leads to", () => {
  let base: string;
  let ws: string;
  let back: string;
  let many: string;

  beforeAll(async () => {
    back = process.cwd();
    base = realpathSync(mkdtempSync(path.join(tmpdir(), "one-walk-tools-")));
    ws = path.join(base, "ws");
    mkdirSync(path.join(ws, "copies"), { recursive: true });
    mkdirSync(path.join(base, "beside", "agent"), { recursive: true });
    for (const at of [ws, path.join(base, "beside")]) {
      writeFileSync(path.join(at, "report.txt"), "same words\n");
    }
    const spec = "name: probe\ntarget: cli\n";
    writeFileSync(path.join(base, "beside", "agent", "crewhaus.yaml"), spec);
    mkdirSync(path.join(ws, "fleet", "agent"), { recursive: true });
    writeFileSync(path.join(ws, "fleet", "agent", "crewhaus.yaml"), spec);
    symlinkSync(path.join(base, "beside"), path.join(ws, "out"));
    const long = "L".repeat(250);
    symlinkSync(".", path.join(ws, long));
    many = `${long}/`.repeat(Math.ceil(PATH_MAX / (long.length + 1)));
    writeFileSync(path.join(ws, "golden.txt"), "same words\n");
    process.chdir(ws);
    const { Database } = await import("bun:sqlite");
    const db = new Database(path.join(ws, "a.db"));
    db.run("CREATE TABLE t (a)");
    db.run("INSERT INTO t VALUES (7)");
    db.close();
  });

  afterAll(() => {
    process.chdir(back);
    rmSync(base, { recursive: true, force: true });
  });

  type Tool = { execute: (input: never, ctx: never) => Promise<unknown> };
  const run = async (tool: unknown, input: Record<string, unknown>): Promise<string> => {
    try {
      const ctx = { signal: new AbortController().signal };
      const out = await (tool as Tool).execute(input as never, ctx as never);
      return typeof out === "string" ? out : JSON.stringify(out);
    } catch (err) {
      return (err as Error).message;
    }
  };
  const OUTSIDE = /escapes the workspace root|resolves outside the workspace root/;

  test("a reader", async () => {
    const { goldenCompare } = await import("../packages/tool-verify/src/index");
    for (const front of ["", many]) {
      const read = await run(goldenCompare, {
        actualFile: `${front}report.txt`,
        golden: "golden.txt",
      });
      expect(JSON.parse(read)).toMatchObject({ match: true });
      expect(
        await run(goldenCompare, { actualFile: `${front}out/report.txt`, golden: "golden.txt" }),
      ).toMatch(OUTSIDE);
    }
  });

  test("a writer", async () => {
    const { databaseBackup } = await import("../packages/tool-sql/src/index");
    for (const [name, front] of [
      ["one.db", ""],
      ["two.db", many],
    ] as const) {
      const made = await run(databaseBackup, { database: "a.db", out: `${front}copies/${name}` });
      expect(made).toContain('"bytes"');
      expect(statSync(path.join(ws, "copies", name)).size).toBeGreaterThan(0);
      expect(await run(databaseBackup, { database: "a.db", out: `${front}out/${name}` })).toMatch(
        OUTSIDE,
      );
    }
    expect(readdirSync(path.join(base, "beside")).sort()).toEqual(["agent", "report.txt"]);
  });

  test("a link whose text is not UTF-8 is read by none", async () => {
    linkOfBytes(ws, "leaf.txt", "/report.txt");
    mkdirSync(path.join(ws, "state"));
    linkOfBytes(path.join(ws, "state"), "kv");
    const UNREAD = /text that is not UTF-8/;
    const { indexBuild, kvSet } = await import("../packages/tool-state/src/index");
    const built = JSON.parse(await run(indexBuild, { name: "words", paths: ["leaf.txt"] }));
    expect(built).toMatchObject({ documents: 0, skipped: [{ path: "leaf.txt" }] });
    expect(built.skipped[0].reason).toMatch(UNREAD);
    const kept = { stateDir: "state", namespace: "ns", key: "k", value: 1 };
    expect(await run(kvSet, kept)).toMatch(UNREAD);
    const { ciWorkflowAudit } = await import("../packages/tool-supplychain/src/index");
    mkdirSync(path.join(ws, "flows"));
    linkOfBytes(path.join(ws, "flows"), "ci.yml");
    expect(await run(ciWorkflowAudit, { path: "flows" })).toContain(
      "could not be looked up: flows/ci.yml",
    );
    const { createCrawler } = await import("../packages/crawler/src/index");
    const { createCitationTracker } = await import("../packages/citation-tracker/src/index");
    const crawler = createCrawler({
      tracker: createCitationTracker(),
      config: { allowedFileRoots: [ws] },
    });
    await expect(crawler.fetch(`file://${ws}/leaf.txt`)).rejects.toThrow(UNREAD);
    expect(readdirSync(path.join(base, "beside")).sort()).toEqual(["agent", "report.txt"]);
  });

  test("a call looks up the places it keeps out of once, however many names it writes", async () => {
    const { stateImport, kvSet } = await import("../packages/tool-state/src/index");
    const { gitApplyPatch } = await import("../packages/tool-git/src/index");
    const { copyPath, movePath, removePath } = await import("../packages/tool-fsx/src/index");
    const roots = Array.from({ length: 40 }, (_, i) => path.join("places", `r${i}`));
    for (const root of roots) mkdirSync(path.join(ws, root), { recursive: true });
    mkdirSync(path.join(ws, "work"));
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: path.join(ws, "work") }).exitCode).toBe(0);
    let turn = 0;
    /** The names the walk puts together during one call that keeps out of `held` places. */
    const joins = async (tool: unknown, held: number, input: unknown): Promise<number> => {
      let made = 0;
      _setPathOpsForTest({
        dirname: path.dirname,
        join: (...parts) => {
          made++;
          return path.join(...parts);
        },
      });
      try {
        const ctx = { bridge: { protectedRoots: roots.slice(0, held) } };
        const out = String(await (tool as Tool).execute(input as never, ctx as never));
        expect(out).toMatch(
          /"(?:written":[1-9]|stored":true|applied":true|copied":true|moved":true|removed":true)/,
        );
      } finally {
        _setPathOpsForTest(undefined);
      }
      return made;
    };
    const names = (count: number): string[] =>
      Array.from({ length: count }, (_, i) => `n${turn}-${i}.txt`);
    const document = (count: number) => ({
      version: 1,
      files: names(count).map((name) => ({
        path: `kv/ns/${name}`,
        encoding: "utf8",
        content: "x",
      })),
    });
    const patch = (count: number) =>
      names(count)
        .map(
          (name) =>
            `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+x\n`,
        )
        .join("");
    const file = (): string => {
      const name = `f${turn}.txt`;
      writeFileSync(path.join(ws, name), "x");
      return name;
    };
    const stateDir = "kept-state";
    const calls: Record<string, () => { tool: unknown; input: unknown }> = {
      "StateImport of one": () => ({
        tool: stateImport,
        input: { stateDir, document: document(1) },
      }),
      "StateImport of many": () => ({
        tool: stateImport,
        input: { stateDir, document: document(20) },
      }),
      KvSet: () => ({
        tool: kvSet,
        input: { stateDir, namespace: "n", key: `k${turn}`, value: 1 },
      }),
      "GitApplyPatch of one": () => ({
        tool: gitApplyPatch,
        input: { cwd: "work", patch: patch(1) },
      }),
      "GitApplyPatch of many": () => ({
        tool: gitApplyPatch,
        input: { cwd: "work", patch: patch(20) },
      }),
      CopyPath: () => ({ tool: copyPath, input: { source: file(), destination: `c${turn}.txt` } }),
      MovePath: () => ({ tool: movePath, input: { source: file(), destination: `m${turn}.txt` } }),
      RemovePath: () => ({ tool: removePath, input: { path: file() } }),
    };
    // Two names below the workspace for each place, walked from there.
    const once = (40 - 10) * 2;
    for (const [what, call] of Object.entries(calls)) {
      const cost: number[] = [];
      // The first makes the folders the others find.
      for (const held of [10, 40, 10]) {
        turn++;
        const { tool, input } = call();
        cost.push(await joins(tool, held, input));
      }
      expect({ what, more: (cost[1] as number) - (cost[2] as number) }).toEqual({
        what,
        more: once,
      });
    }
  }, 30_000); // git runs a dozen times

  test("a lister", async () => {
    const { harnessInventory } = await import("../packages/tool-crewhaus/src/index");
    for (const front of ["", many]) {
      expect(await run(harnessInventory, { root: `${front}fleet` })).toContain("agent");
      expect(await run(harnessInventory, { root: `${front}out` })).toMatch(OUTSIDE);
    }
  });
});

// ---------------------------------------------------------------------------
// no second walk
// ---------------------------------------------------------------------------

/** Calls that ask whether a name is there. */
const ASKS = new Set([
  "lstatSync",
  "existsSync",
  "statSync",
  "accessSync",
  "realpathSync",
  "lstat",
  "stat",
  "access",
  "realpath",
]);
/** Calls that take a shorter path from a longer one. */
const PARENT = new Set(["dirname", "slice", "substring"]);
/** Calls that do so when a later argument is, or ends in, `..`. */
const JOINS = new Set(["join", "resolve", "normalize"]);
const UP = /(?:^|[\\/])\.\.[\\/]?$/;

/** The name a call goes by; `realpathSync.native(…)` goes by `realpathSync`. */
const calledName = (call: ts.CallExpression): string | undefined => {
  const nameOf = (e: ts.Expression): string | undefined => {
    if (ts.isIdentifier(e)) return e.text;
    if (!ts.isPropertyAccessExpression(e)) return undefined;
    return e.name.text === "native" ? nameOf(e.expression) : e.name.text;
  };
  return nameOf(call.expression);
};

/** Does `visit` answer true for `node` or anything below it? */
function some(node: ts.Node, visit: (n: ts.Node) => boolean): boolean {
  return visit(node) || ts.forEachChild(node, (child) => some(child, visit) || undefined) === true;
}

/**
 * Does `n` step to a parent? A call in {@link PARENT}; `join(at, "..")` or
 * `resolve(at, "..")`; `parse(at).dir`; and a text put together with `/..` at
 * its end.
 */
function isStep(n: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(n)) {
    return (
      n.name.text === "dir" &&
      ts.isCallExpression(n.expression) &&
      calledName(n.expression) === "parse"
    );
  }
  if (ts.isTemplateExpression(n)) return UP.test(n.templateSpans.at(-1)?.literal.text ?? "");
  if (ts.isBinaryExpression(n)) {
    return (
      n.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      ts.isStringLiteralLike(n.right) &&
      UP.test(n.right.text)
    );
  }
  if (!ts.isCallExpression(n)) return false;
  const called = calledName(n) ?? "";
  return (
    PARENT.has(called) ||
    (JOINS.has(called) &&
      n.arguments.slice(1).some((arg) => ts.isStringLiteralLike(arg) && UP.test(arg.text)))
  );
}

type Steps = {
  /** Names set, after their declaration, to a shorter form of a path. */
  readonly stepped: ReadonlySet<string>;
  /** Does this expression give a shorter form of a path? */
  readonly isShorter: (value: ts.Node) => boolean;
};

/**
 * How `loop` shortens a path, in one step or by way of another name
 * (`const up = dirname(at); … at = up`).
 */
function stepsOf(loop: ts.Node): Steps {
  const sets: Array<{ readonly name: string; readonly value: ts.Node; readonly step: boolean }> =
    [];
  some(loop, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer !== undefined) {
      sets.push({ name: n.name.text, value: n.initializer, step: false });
    } else if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(n.left)
    ) {
      sets.push({ name: n.left.text, value: n.right, step: true });
    }
    return false;
  });
  const shorter = new Set<string>();
  const isShorter = (value: ts.Node): boolean =>
    some(value, (n) => isStep(n) || (ts.isIdentifier(n) && shorter.has(n.text)));
  for (let grown = true; grown; ) {
    grown = false;
    for (const { name, value } of sets) {
      if (shorter.has(name) || !isShorter(value)) continue;
      shorter.add(name);
      grown = true;
    }
  }
  const stepped = new Set(
    sets.filter(({ name, step }) => step && shorter.has(name)).map((s) => s.name),
  );
  return { stepped, isShorter };
}

/** Is `arg` the path of one of `names`, itself or passed through a call of its own (`resolve(at)`)? */
function isPathOf(arg: ts.Node, names: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(arg)) return names.has(arg.text);
  if (ts.isParenthesizedExpression(arg) || ts.isAsExpression(arg) || ts.isNonNullExpression(arg)) {
    return isPathOf(arg.expression, names);
  }
  // With a second argument it is another path: `join(dir, "package.json")`.
  const only =
    ts.isCallExpression(arg) && arg.arguments.length === 1 ? arg.arguments[0] : undefined;
  return only !== undefined && isPathOf(only, names);
}

type Named = { readonly name: string; readonly fn: ts.FunctionLikeDeclaration };

/** The function `n` declares, or binds to a name. */
function namedFunction(n: ts.Node): Named | undefined {
  if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name !== undefined) {
    return ts.isIdentifier(n.name) ? { name: n.name.text, fn: n } : undefined;
  }
  if (!ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name)) return undefined;
  const fn = n.initializer;
  return fn !== undefined && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))
    ? { name: n.name.text, fn }
    : undefined;
}

const paramsOf = (fn: ts.FunctionLikeDeclaration): Set<string> =>
  new Set(fn.parameters.flatMap((p) => (ts.isIdentifier(p.name) ? [p.name.text] : [])));

/** Does this function call itself with a shorter form of a path? */
function callsItselfAbove({ name, fn }: Named): boolean {
  if (fn.body === undefined) return false;
  const { isShorter } = stepsOf(fn.body);
  return some(
    fn.body,
    (n) => ts.isCallExpression(n) && calledName(n) === name && n.arguments.some(isShorter),
  );
}

/**
 * The lines of the loops in `text` that ask whether a path is there and then
 * step that same path to its parent, and of the functions that ask about a path
 * they are given and call themselves with its parent. One that looks for a file
 * by name in one directory after another asks about another path than it steps.
 */
function upwardWalks(fileName: string, text: string): number[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);

  // What steps a path first: few files have any.
  const loops: Array<{ readonly loop: ts.Node; readonly stepped: ReadonlySet<string> }> = [];
  const collect = (n: ts.Node): void => {
    if (
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n) ||
      ts.isForStatement(n) ||
      ts.isForOfStatement(n)
    ) {
      const { stepped } = stepsOf(n);
      if (stepped.size > 0) loops.push({ loop: n, stepped });
    }
    const fn = namedFunction(n);
    if (fn !== undefined && callsItselfAbove(fn)) {
      loops.push({ loop: n, stepped: paramsOf(fn.fn) });
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);
  if (loops.length === 0) return [];

  // Functions of this file that ask about one of their own parameters.
  const asks = new Set(ASKS);
  for (let grown = true; grown; ) {
    grown = false;
    const visit = (n: ts.Node): void => {
      const named = namedFunction(n);
      if (named !== undefined && !asks.has(named.name)) {
        const { body } = named.fn;
        const params = paramsOf(named.fn);
        if (body !== undefined && some(body, (m) => asksAbout(m, params))) {
          asks.add(named.name);
          grown = true;
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  function asksAbout(n: ts.Node, names: ReadonlySet<string>): boolean {
    if (!ts.isCallExpression(n)) return false;
    const called = calledName(n);
    const arg = n.arguments[0];
    return called !== undefined && asks.has(called) && arg !== undefined && isPathOf(arg, names);
  }

  const lines = loops
    .filter(({ loop, stepped }) => some(loop, (n) => asksAbout(n, stepped)))
    .map(({ loop }) => sf.getLineAndCharacterOfPosition(loop.getStart(sf)).line + 1);
  return [...new Set(lines)];
}

describe("no source keeps a walk of its own", () => {
  /** The permission check's own reading, the walk's double. */
  const HOME = "packages/runtime-core/src/path-canonical.ts";

  /** What a source needs to hold before it is worth parsing. */
  const STEP = new RegExp(`\\b(?:${[...PARENT].join("|")})\\b|\\)\\.dir\\b|\\.\\.[\\\\/]?["'\`]`);
  const ASK = new RegExp(`\\b(?:${[...ASKS].join("|")})\\b`);

  /** A loop or function of this shape that answers another question, and which. */
  const OTHER: Readonly<Record<string, string>> = {
    "packages/compiler/src/lower/landing.ts":
      "every place a path the spec names goes through on its way, not only where it lands",
    "packages/continuity-store/src/trash.ts":
      "whether each folder above a file is a folder, no link",
    "packages/control-service/src/decisions.ts": "which harness a session root belongs to",
    "packages/creation-engine/src/generation.ts": "the nearest folder a new harness can be made in",
    "packages/hangar-server/src/harness-paths.ts":
      "what the inspector may serve of a harness, and Home's own records",
    "packages/harness-supervisor/src/containment.ts":
      "a harness's own file or setting, where a link that leads to nothing is refused",
    "packages/people/src/vault/root.ts": "whether a vault's directory lies in a repository",
    "packages/runtime-core/src/state-roots.ts":
      "how the runtime spells a root it hands its tools, which read where it lands",
    "packages/session-store/src/approvals/root.ts":
      "a harness's session root, where a link that leads to nothing is refused",
    "packages/tool-safety/src/fs/copy.ts": "which directory each one above a copy is",
    "packages/tool-safety/src/fs/place.ts": "whether a directory above a place is a given one",
    "packages/tool-safety/src/fs/write.ts":
      "whether the nearest directory above a file to append to takes a new one",
    "packages/tool-fsx/src/index.ts": "which filesystem the nearest existing directory is on",
  };

  test("the guard knows the shape", () => {
    const by = (loop: string): number =>
      upwardWalks(
        "sample.ts",
        `function there(p) { try { lstatSync(p); return true; } catch { return false; } }\n${loop}`,
      ).length;
    // Up from a path until a name exists, in the forms it is written.
    for (const loop of [
      "while (!there(at)) { at = dirname(at); }",
      "while (!existsSync(at)) { const up = path.dirname(at); if (up === at) break; at = up; }",
      "for (;;) { if (fs.existsSync(at)) break; at = path.dirname(at); }",
      "for (;;) { try { return realpathSync(at); } catch { at = dirname(at); } }",
      'while (!there(probe)) { const up = probe.lastIndexOf("/"); probe = target.slice(0, up); }',
      "do { at = dirname(at); } while (!there(at));",
      "for (;;) { try { return realpathSync.native(at); } catch { at = dirname(at); } }",
      "for (;;) { if (lstatSync(path.resolve(at))) break; at = path.dirname(at); }",
      'while (!there(at)) at = join(at, "..");',
      'while (!existsSync(at)) { at = path.resolve(at, "../"); }',
      "while (!existsSync(at)) { at = path.parse(at).dir; }",
      "while (!existsSync(at)) at = normalize(`${at}/..`);",
      'while (!existsSync(at)) { at = resolve(at + "/.."); }',
      'function place(p) { return there(p) ? p : join(place(resolve(p, "..")), basename(p)); }',
      "function place(p) { try { return realpathSync(p); } catch { return join(place(dirname(p)), basename(p)); } }",
      "const place = (p, rest) => { if (!there(p)) return place(path.dirname(p), rest); return p; };",
      "function place(p) { if (there(p)) return p; const up = dirname(p); return join(place(up), basename(p)); }",
    ]) {
      expect({ loop, hits: by(loop) }).toEqual({ loop, hits: 1 });
    }
    // A file looked for by name in one directory after another, a free name,
    // and a list of paths: other questions.
    for (const loop of [
      'for (;;) { if (existsSync(join(dir, "package.json"))) return dir; dir = dirname(dir); }',
      "while (existsSync(name)) { n++; name = `${stem}-${n}`; }",
      "for (const p of paths) { if (existsSync(p)) seen.push(dirname(p)); }",
      'for (; ; at = up, up = resolve(at, "..")) { const next = resolve(at, name); if (existsSync(next)) return next; }',
      'function find(dir) { return existsSync(join(dir, "package.json")) ? dir : find(dirname(dir)); }',
      "function list(dir) { if (existsSync(dir)) for (const n of names(dir)) list(join(dir, n)); }",
    ]) {
      expect({ loop, hits: by(loop) }).toEqual({ loop, hits: 0 });
    }
  });

  test("none but the permission check's", () => {
    const seen: string[] = [];
    const hits: Record<string, number> = {};
    for (const { file, text } of sources()) {
      seen.push(file);
      if (!STEP.test(text) || !ASK.test(text)) continue;
      const lines = upwardWalks(file, text);
      if (lines.length > 0) hits[file] = lines.length;
    }
    expect(seen.length).toBeGreaterThan(1_000);
    // One that may is found, so the guard still sees what it looks for.
    expect(Object.keys(hits)).toContain(HOME);
    const { [HOME]: _home, ...rest } = hits;
    expect(Object.keys(rest).sort()).toEqual(Object.keys(OTHER).sort());
  }, 60_000);
});
