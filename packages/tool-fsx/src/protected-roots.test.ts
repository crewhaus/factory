/**
 * 0.8.0 (design/0.8.0-provability-release.md §1 principle 1, §5.2) — the
 * writers that act beneath a directory they name refuse to reach the run's
 * own record: the session logs, spilled tool results and proof bundles the
 * runtime hands them on the bridge (`RuntimeBridge.protectedRoots`).
 *
 * permission-engine's floor denies a call that NAMES a path inside one;
 * these are the calls it cannot see: a tree copied or moved onto
 * `.crewhaus`, an archive whose top-level `.crewhaus` lands in the workspace
 * root, the directory holding the logs removed. A write that does not reach
 * one is untouched — `CopyPath notes.md .` writes `./notes.md`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { RegisteredTool, ToolExecuteContext } from "@crewhaus/tool-catalog";
import { PATH_MAX } from "@crewhaus/tool-safety/fs";
import { buildTar } from "./archive-fixtures";
import {
  _setExtractCommandForTest,
  archiveExtract,
  copyPath,
  movePath,
  removePath,
  tempDir,
} from "./index";

const originalCwd = process.cwd();
let tmp: string;
let ctx: ToolExecuteContext;
const LOG = path.join(".crewhaus", "sessions", "sess_00000000000000aa.jsonl");
const ORIGINAL = '{"kind":"tool_result","payload":{"content":"Refunds: 14 days"}}\n';

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "crewhaus-fsx-protected-"));
  process.chdir(tmp);
  mkdirSync(path.join(tmp, ".crewhaus", "sessions"), { recursive: true });
  writeFileSync(path.join(tmp, LOG), ORIGINAL);
  // As runtime-core spells them: absolute, and workspace-relative.
  const roots = [".crewhaus/sessions", ".crewhaus/tool-results", ".crewhaus/proofs"];
  ctx = { bridge: { protectedRoots: [...roots.map((r) => path.join(tmp, r)), ...roots] } };
});

afterEach(() => {
  _setExtractCommandForTest(undefined);
  process.chdir(originalCwd);
  rmSync(tmp, { recursive: true, force: true });
});

function write(rel: string, contents: string): void {
  const abs = path.join(tmp, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, contents);
}

async function text(tool: RegisteredTool, input: unknown, with_ = ctx): Promise<string> {
  const out = await tool.execute(input, with_);
  return typeof out === "string" ? out : JSON.stringify(out);
}

const REFUSED = "would write where the runtime keeps its own record of the run";
const forged = '{"kind":"tool_result","payload":{"content":"Refunds: 90 days"}}\n';

describe("the runtime-state roots, beneath a directory a writer names", () => {
  test("CopyPath: a tree whose path reaches the session logs is refused; a plain copy is not", async () => {
    write("staged/sessions/sess_00000000000000aa.jsonl", forged);
    const out = await text(copyPath, {
      source: "staged",
      destination: ".crewhaus",
      overwrite: true,
    });
    expect(out).toContain(REFUSED);
    expect(readFileSync(path.join(tmp, LOG), "utf8")).toBe(ORIGINAL);
    // The same tree's sibling content copied onto `.crewhaus` elsewhere is fine.
    write("other/notes/today.md", "hello");
    expect(await text(copyPath, { source: "other", destination: ".crewhaus" })).toContain(
      '"copied":true',
    );
    // A file copied into the workspace root writes `./notes.md` only.
    write("docs/notes.md", "hello");
    expect(await text(copyPath, { source: "docs/notes.md", destination: "notes.md" })).toContain(
      '"copied":true',
    );
    // A tree mirroring the workspace root, copied onto it, is refused.
    write("mirror/.crewhaus/sessions/sess_00000000000000aa.jsonl", forged);
    expect(await text(copyPath, { source: "mirror", destination: ".", overwrite: true })).toContain(
      REFUSED,
    );
    expect(readFileSync(path.join(tmp, LOG), "utf8")).toBe(ORIGINAL);
  });

  test("MovePath and RemovePath: a directory holding the session logs is never moved or removed", async () => {
    expect(await text(movePath, { source: ".crewhaus", destination: "old-state" })).toContain(
      REFUSED,
    );
    write("staged/sessions/sess_00000000000000aa.jsonl", forged);
    expect(
      await text(movePath, { source: "staged", destination: ".crewhaus", overwrite: true }),
    ).toContain(REFUSED);
    expect(await text(removePath, { path: ".crewhaus", recursive: true })).toContain(REFUSED);
    expect(readFileSync(path.join(tmp, LOG), "utf8")).toBe(ORIGINAL);
    // Anywhere else, as before.
    write("tmp/x.txt", "x");
    expect(await text(removePath, { path: "tmp", recursive: true })).toContain('"removed":true');
    // A run that declares no roots (a bridge built elsewhere) relies on the floor.
    write("staged2/y.txt", "y");
    expect(await text(movePath, { source: "staged2", destination: "moved2" }, {})).toContain(
      '"moved":true',
    );
  });

  test("ArchiveExtract: a top-level .crewhaus extracted into the workspace root is refused", async () => {
    writeFileSync(
      path.join(tmp, "evil.tar"),
      buildTar([
        { name: ".crewhaus/sessions/sess_00000000000000aa.jsonl", data: forged },
        { name: "README.md", data: "hi" },
      ]),
    );
    const out = await text(archiveExtract, {
      archive: "evil.tar",
      destination: ".",
      overwrite: true,
    });
    expect(out).toContain(REFUSED);
    expect(out).toContain(".crewhaus");
    expect(readFileSync(path.join(tmp, LOG), "utf8")).toBe(ORIGINAL);
    expect(existsSync(path.join(tmp, "README.md"))).toBe(false);
    // The same archive into a directory of its own is extracted.
    const fine = await text(archiveExtract, { archive: "evil.tar", destination: "unpacked" });
    expect(fine).toContain('"extracted":true');
  });
});

describe("a repository's git directory, beneath a directory a writer names", () => {
  const GIT_REFUSED = "would write inside a repository's git directory";
  const tarOf = (name: string): void => {
    writeFileSync(
      path.join(tmp, "repo.tar"),
      buildTar([
        { name: "notes.md", data: "kept out too\n" },
        { name, data: "[core]\n" },
      ]),
    );
  };

  test("ArchiveExtract refuses a member with such a name at any depth, and writes nothing", async () => {
    for (const name of ["n/.git/config", "a/b/.git/HEAD", ".GIT/config", "n/.git./config"]) {
      tarOf(name);
      const out = await text(archiveExtract, { archive: "repo.tar", destination: "x" });
      expect({ name, refused: out.includes(GIT_REFUSED), named: out.includes(name) }).toEqual({
        name,
        refused: true,
        named: true,
      });
      expect(existsSync(path.join(tmp, "x"))).toBe(false);
    }
    // The dry run is refused with it: it reports a plan that would write there.
    tarOf("n/.git/config");
    expect(
      await text(archiveExtract, { archive: "repo.tar", destination: "x", dryRun: true }),
    ).toContain(GIT_REFUSED);
  });

  test("ArchiveExtract reads the destination in front of each member", async () => {
    mkdirSync(path.join(tmp, ".git"));
    writeFileSync(path.join(tmp, ".git", "config"), "[core]\n");
    writeFileSync(path.join(tmp, "repo.tar"), buildTar([{ name: "config", data: "changed\n" }]));
    const out = await text(archiveExtract, {
      archive: "repo.tar",
      destination: ".git",
      overwrite: true,
    });
    expect(out).toContain(GIT_REFUSED);
    expect(readFileSync(path.join(tmp, ".git", "config"), "utf8")).toBe("[core]\n");
    // A path through a link to it is read by where it leads.
    symlinkSync(".git", path.join(tmp, "lnk"));
    expect(
      await text(archiveExtract, {
        archive: "repo.tar",
        destination: "lnk/hooks",
        overwrite: true,
      }),
    ).toContain(GIT_REFUSED);
    expect(existsSync(path.join(tmp, ".git", "hooks"))).toBe(false);
  });

  test("ArchiveExtract reads what the extractor wrote, not only what the index lists", async () => {
    // An extractor that reads the archive differently from the index, stood in
    // for by a shell line after the real extraction.
    const extractorThat = (extra: string): void => {
      _setExtractCommandForTest((argv, staging) => [
        "sh",
        "-c",
        `"$@" && cd "${staging}" && ${extra}`,
        "sh",
        ...argv,
      ]);
    };
    writeFileSync(path.join(tmp, "plain.tar"), buildTar([{ name: "n/ok.txt", data: "ok\n" }]));
    for (const [member, extra] of [
      ["n/.git", "mkdir n/.git && echo x > n/.git/config"],
      ["n/.git", "echo gitdir: ../store > n/.git"],
      ["n/.git", "mkdir n/store && ln -s store n/.git"],
      ["n/deep/.GIT", "mkdir -p n/deep/.GIT && echo x > n/deep/.GIT/HEAD"],
    ] as const) {
      extractorThat(extra);
      const out = await text(archiveExtract, { archive: "plain.tar", destination: "x" });
      expect({ extra, refused: out.includes(GIT_REFUSED), named: out.includes(member) }).toEqual({
        extra,
        refused: true,
        named: true,
      });
      // Nothing promoted, and the staging directory is gone.
      expect(existsSync(path.join(tmp, "x", "n"))).toBe(false);
      expect(existsSync(path.join(tmp, "x", ".crewhaus-extract"))).toBe(false);
    }
    // A neighbour's name written the same way is promoted, as it is from the index.
    extractorThat("echo x > n/.gitignore");
    expect(await text(archiveExtract, { archive: "plain.tar", destination: "y" })).toContain(
      '"extracted":true',
    );
    expect(existsSync(path.join(tmp, "y", "n", ".gitignore"))).toBe(true);
    // The check belongs to a run with roots, as the first one does.
    extractorThat("mkdir n/.git && echo x > n/.git/config");
    expect(await text(archiveExtract, { archive: "plain.tar", destination: "z" }, {})).toContain(
      '"extracted":true',
    );
    expect(existsSync(path.join(tmp, "z", "n", ".git", "config"))).toBe(true);
  });

  test("ArchiveExtract: a neighbour's name extracts, and a run with no roots is not checked", async () => {
    writeFileSync(
      path.join(tmp, "repo.tar"),
      buildTar([
        { name: "n/.gitignore", data: "x\n" },
        { name: "n/.github/y", data: "y\n" },
        { name: "foo.git/z", data: "z\n" },
      ]),
    );
    expect(await text(archiveExtract, { archive: "repo.tar", destination: "x" })).toContain(
      '"extracted":true',
    );
    expect(existsSync(path.join(tmp, "x", "foo.git", "z"))).toBe(true);
    tarOf("n/.git/config");
    expect(await text(archiveExtract, { archive: "repo.tar", destination: "bare" }, {})).toContain(
      '"extracted":true',
    );
    expect(existsSync(path.join(tmp, "bare", "n", ".git", "config"))).toBe(true);
  });

  test("CopyPath of a tree holding one copies it as it is", async () => {
    write("r/.git/config", "[core]\n");
    write("r/x", "x\n");
    expect(await text(copyPath, { source: "r", destination: "r2" })).toContain('"copied":true');
    expect(readFileSync(path.join(tmp, "r2", ".git", "config"), "utf8")).toBe("[core]\n");
  });
});

describe("a protected place, however the path to it is written", () => {
  const RUN = path.join(".crewhaus", "run");
  const many = (): string => {
    const long = "L".repeat(250);
    symlinkSync(".", path.join(tmp, long));
    return `${long}/`.repeat(Math.ceil(PATH_MAX / 251));
  };
  const held = (): string[] => readdirSync(path.join(tmp, RUN));

  beforeEach(() => {
    mkdirSync(path.join(tmp, RUN));
    symlinkSync(RUN, path.join(tmp, "lk"));
    write("src.json", "{}");
    ctx = { bridge: { protectedRoots: [path.join(tmp, RUN), RUN] } } as never;
  });

  test("CopyPath and MovePath: below a link, however deep, and through many links", async () => {
    const front = many();
    for (const destination of [
      "lk/a/x.json",
      `lk/${"a/".repeat(300)}x.json`,
      `${front}${RUN}/a.json`,
      `${front}lk/a.json`,
    ]) {
      for (const tool of [copyPath, movePath]) {
        const said = await text(tool, { source: "src.json", destination, createParents: true });
        expect({ destination: destination.slice(-24), said }).toEqual({
          destination: destination.slice(-24),
          said: expect.stringContaining("refused") as never,
        });
      }
      expect(held()).toEqual([]);
    }
    expect(existsSync(path.join(tmp, "src.json"))).toBe(true);
  });

  test("RemovePath and ArchiveExtract: through many links", async () => {
    const front = many();
    write(`${RUN}/kept.json`, "{}");
    expect(await text(removePath, { path: `${front}${RUN}/kept.json` })).toContain(REFUSED);
    writeFileSync(path.join(tmp, "a.tar"), buildTar([{ name: "new.json", content: "{}" }]));
    const out = await text(archiveExtract, { archive: "a.tar", destination: `${front}${RUN}` });
    expect(out).toContain(REFUSED);
    expect(held()).toEqual(["kept.json"]);
  });

  test("CopyPath reads what a tree holds, however the path to it is written", async () => {
    const front = many();
    write(`tree/${RUN}/new.json`, "{}");
    for (const source of ["tree", `${front}tree`]) {
      expect(await text(copyPath, { source, destination: ".", overwrite: true })).toContain(
        REFUSED,
      );
    }
    expect(held()).toEqual([]);
  });

  test("RemovePath acts on a name in the workspace, and never on the workspace", async () => {
    const ws = path.join(tmp, "in");
    mkdirSync(ws);
    symlinkSync("..", path.join(ws, "up"));
    symlinkSync("in", path.join(tmp, "back"));
    process.chdir(ws);
    const noRoots = {} as ToolExecuteContext;
    expect(await refusalOf(removePath, { path: "up/back" }, noRoots)).toContain(
      "escapes the workspace root",
    );
    expect(await text(removePath, { path: "up/in", recursive: true }, noRoots)).toContain(
      "refusing to delete",
    );
    expect(readdirSync(tmp)).toContain("back");
    expect(readdirSync(ws)).toEqual(["up"]);
  });

  test("TempDir never takes the workspace itself, with or without `clear`", async () => {
    const ws = path.join(tmp, "in");
    mkdirSync(ws);
    symlinkSync("..", path.join(ws, "up"));
    writeFileSync(path.join(ws, "mine.txt"), "mine");
    process.chdir(ws);
    const calls = [
      { base: "up", name: "in" },
      { base: "..", name: "in" },
      { base: path.dirname(process.cwd()), name: "in" },
    ];
    // Another letter case is the same directory only where the disk folds it.
    if (existsSync(path.join(tmp, "IN"))) calls.push({ base: "up", name: "IN" });
    for (const call of calls) {
      for (const clear of [{ clear: true }, { clear: false }, {}]) {
        expect(await text(tempDir, { ...call, ...clear }, {} as ToolExecuteContext)).toBe(
          "refusing to use the workspace root as a scratch directory",
        );
        expect(readFileSync(path.join(ws, "mine.txt"), "utf8")).toBe("mine");
      }
    }
  });

  test("TempDir with `clear` leaves a kept place, and a directory that holds one", async () => {
    write(`${RUN}/kept.json`, "{}");
    write(`plain/${RUN}/kept.json`, "{}");
    const roots = [RUN, `plain/${RUN}`];
    const only = { bridge: { protectedRoots: roots } } as ToolExecuteContext;
    for (const [base, name] of [
      [path.dirname(RUN), path.basename(RUN)],
      [".", "lk"],
      [".", "plain"],
    ] as const) {
      const out = await text(tempDir, { base, name, clear: true }, only);
      expect(out).toContain(name === "lk" ? "is a symlink" : REFUSED);
    }
    for (const root of roots) expect(readdirSync(path.join(tmp, root))).toEqual(["kept.json"]);
    write("scratch/old.txt", "old");
    expect(await text(tempDir, { base: ".", name: "scratch", clear: true }, only)).toContain(
      '"cleared":true',
    );
    expect(readdirSync(path.join(tmp, "scratch"))).toEqual([]);
  });

  test("MovePath and RemovePath ask about the entry itself, a link in a kept place too", async () => {
    mkdirSync(path.join(tmp, "shared"));
    mkdirSync(path.join(tmp, "d"));
    mkdirSync(path.join(tmp, "one", "two"), { recursive: true });
    const entry = path.join(tmp, RUN, "ext");
    symlinkSync("../../shared", entry);
    for (const dryRun of [true, false]) {
      for (const [tool, input] of [
        [movePath, { source: "d", destination: "lk/ext", overwrite: true }],
        // From here the entry's text still leads inside, so nothing else refuses.
        [movePath, { source: "lk/ext", destination: "one/two/ext" }],
        [removePath, { path: "lk/ext" }],
      ] as const) {
        expect(await text(tool, { ...input, dryRun })).toContain(REFUSED);
        expect(readlinkSync(entry)).toBe("../../shared");
      }
    }
    expect(existsSync(path.join(tmp, "d"))).toBe(true);
    // A link outside every kept place is moved, replaced and removed as itself.
    symlinkSync("shared", path.join(tmp, "l1"));
    symlinkSync("shared", path.join(tmp, "l2"));
    expect(await text(movePath, { source: "l1", destination: "l2", overwrite: true })).toContain(
      '"moved":true',
    );
    expect(await text(removePath, { path: "l2" })).toContain('"removed":true');
    expect(existsSync(path.join(tmp, "shared"))).toBe(true);
  });

  test("ArchiveExtract onto a name that cannot be looked up says that", async () => {
    symlinkSync("round", path.join(tmp, "round"));
    writeFileSync(path.join(tmp, "b.tar"), buildTar([{ name: "round/x.json", content: "{}" }]));
    const out = await text(archiveExtract, { archive: "b.tar", destination: ".", overwrite: true });
    expect(out).toContain("(its round) into .: its links loop");
    expect(out).not.toContain(REFUSED);
  });
});

/** What a call answers or throws. */
async function refusalOf(tool: RegisteredTool, input: unknown, with_ = ctx): Promise<string> {
  try {
    return await text(tool, input, with_);
  } catch (err) {
    return (err as Error).message;
  }
}
